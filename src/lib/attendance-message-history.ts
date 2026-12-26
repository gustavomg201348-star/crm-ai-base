import { attendanceHistoryTimeoutMs, withAttendanceDeadline, type AttendanceTimer } from "./attendance-request-deadline";

const limit = 50;
const pagesPerSync = 5;

type Message = { id: string; createdAt: string };
type Mode = "history" | "after" | "refresh";
export type HistoryPage<T> = {
  version: "message-history.v1";
  conversationId: string;
  mode: Mode;
  messages: T[];
  page: { hasMore: boolean; nextBeforeCursor: string | null; nextAfterCursor: string | null; syncCursor: string | null };
};
type Transport<T> = (id: string, params: URLSearchParams, signal: AbortSignal) => Promise<HistoryPage<T>>;
type Action = "initial" | "older" | "sync";

export class HistoryRequestError extends Error {
  constructor(readonly status: number) { super("ATTENDANCE_HISTORY_REQUEST_FAILED"); }
}

function join<T extends Message>(previous: T[], page: T[], prepend = false) {
  if (!page.length) return previous;
  if (!previous.length) return page;
  const latest = new Map(page.map(message => [message.id, message]));
  const order = prepend ? [...page, ...previous] : [...previous, ...page];
  return Array.from(new Map(order.map(message => [message.id, latest.get(message.id) ?? message])).values());
}

const empty = { key: "", messages: [] as never[], hasOlder: false, ready: false,
  busy: null as Action | null, error: null as Action | null, denied: false, rebuilding: false, completedSync: 0 };

type Snapshot<T> = Omit<typeof empty, "messages"> & { messages: T[] };
type Batch<T> = { before: string | null; sync: string; oldest: T; messages: T[] };

export class AttendanceMessageHistory<T extends Message> {
  private scope: { id: string; controller: AbortController } | null = null;
  private listeners = new Set<() => void>();
  private state: Snapshot<T> = empty;
  private before: string | null = null;
  private cursor: string | null = null;
  private forward: { cursor: string; messages: T[] } | null = null;
  private recovery: Batch<T> | null = null;
  private refreshOffset = 0;
  private pending: Promise<void> | null = null;

  constructor(private readonly fetchPage: Transport<T>, private readonly defer?: AttendanceTimer) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<Snapshot<T>>) {
    this.state = { ...this.state, ...patch };
    for (const listener of Array.from(this.listeners)) listener();
  }

  select(key: string, id: string | null) {
    this.scope?.controller.abort();
    this.scope = id ? { id, controller: new AbortController() } : null;
    this.before = this.cursor = null;
    this.pending = this.forward = this.recovery = null;
    this.refreshOffset = 0;
    this.update({ ...empty, key });
  }

  private async read(scope: NonNullable<AttendanceMessageHistory<T>["scope"]>, params: URLSearchParams, mode: Mode) {
    const result = await withAttendanceDeadline(signal => this.fetchPage(scope.id, params, signal),
      scope.controller.signal, attendanceHistoryTimeoutMs, this.defer);
    if (scope !== this.scope) throw new Error("STALE_ATTENDANCE_HISTORY");
    if (result.version !== "message-history.v1" || result.conversationId !== scope.id || result.mode !== mode ||
        !Array.isArray(result.messages) || !result.page) throw new Error("INVALID_ATTENDANCE_HISTORY");
    return result;
  }

  private async backward(scope: NonNullable<AttendanceMessageHistory<T>["scope"]>, before?: string) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (before) params.set("before", before);
    const result = await this.read(scope, params, "history");
    if (result.page.hasMore !== Boolean(result.page.nextBeforeCursor) ||
        (before && result.page.nextBeforeCursor === before)) throw new Error("INVALID_ATTENDANCE_HISTORY_CURSOR");
    return result;
  }

  private finishSnapshot(batch: Omit<Batch<T>, "oldest">) {
    this.before = batch.before;
    this.cursor = batch.sync;
    this.forward = this.recovery = null;
    this.refreshOffset = 0;
    this.update({ messages: batch.messages, hasOlder: Boolean(this.before), ready: true, rebuilding: false,
      completedSync: this.state.completedSync + 1 });
  }

  private async rebuild(scope: NonNullable<AttendanceMessageHistory<T>["scope"]>) {
    if (!this.recovery) {
      const first = await this.backward(scope);
      const oldest = this.state.messages[0];
      if (!first.page.syncCursor) throw new Error("MISSING_ATTENDANCE_SYNC_CURSOR");
      const batch = { before: first.page.nextBeforeCursor, sync: first.page.syncCursor, messages: first.messages };
      if (!oldest) { this.finishSnapshot(batch); return; }
      this.recovery = { ...batch, oldest };
    }
    const batch = this.recovery;
    for (let index = 0; index < pagesPerSync; index++) {
      const earliest = batch.messages[0];
      // Preserve at least the range already read. A whole boundary page handles timestamp ties.
      if (!batch.before || batch.messages.some(row => row.id === batch.oldest.id) ||
          (earliest && earliest.createdAt < batch.oldest.createdAt)) {
        this.finishSnapshot(batch);
        return;
      }
      const next = await this.backward(scope, batch.before);
      batch.messages = join(batch.messages, next.messages, true);
      batch.before = next.page.nextBeforeCursor;
    }
  }

  private async append(scope: NonNullable<AttendanceMessageHistory<T>["scope"]>, cursor: string) {
    const drain = this.forward ??= { cursor, messages: [] };
    for (let index = 0; index < pagesPerSync; index++) {
      const page = await this.read(scope, new URLSearchParams({ limit: String(limit), after: drain.cursor }), "after");
      if (!page.page.hasMore) {
        if (!page.page.syncCursor) throw new Error("MISSING_ATTENDANCE_SYNC_CURSOR");
        this.cursor = page.page.syncCursor;
        this.forward = null;
        this.update({ messages: join(this.state.messages, join(drain.messages, page.messages)),
          completedSync: this.state.completedSync + 1 });
        return;
      }
      if (!page.page.nextAfterCursor || page.page.nextAfterCursor === drain.cursor || page.page.syncCursor) {
        throw new Error("INVALID_ATTENDANCE_HISTORY_CURSOR");
      }
      drain.messages = join(drain.messages, page.messages);
      drain.cursor = page.page.nextAfterCursor;
    }
  }

  private async refreshKnown(scope: NonNullable<AttendanceMessageHistory<T>["scope"]>) {
    const rows = this.state.messages;
    if (!rows.length) return;
    const recentStart = Math.max(0, rows.length - limit);
    const recent = rows.slice(recentStart);
    const from = this.refreshOffset < recentStart ? this.refreshOffset : 0;
    const older = rows.slice(from, Math.min(from + limit, recentStart));
    const params = new URLSearchParams();
    for (const row of [...recent, ...older]) params.append("ids", row.id);
    const page = await this.read(scope, params, "refresh");
    const changed = new Map(page.messages.map(row => [row.id, row]));
    this.refreshOffset = from + older.length;
    this.update({ messages: rows.map(row => changed.get(row.id) ?? row) });
  }

  load(action: Action = "sync"): Promise<void> {
    if (this.pending) return this.pending;
    const scope = this.scope;
    if (!scope || this.state.denied || (action === "older" && !this.before && this.cursor && !this.recovery)) return Promise.resolve();
    const retrying = this.state.error === action;
    this.update({ busy: action, ...(this.state.error === action ? { error: null } : {}) });
    let refreshingIds = false;
    const run = async () => {
      try {
        if (!this.cursor || this.recovery) await this.rebuild(scope);
        else if (action === "older") {
          const page = await this.backward(scope, this.before!);
          this.before = page.page.nextBeforeCursor;
          this.update({ messages: join(this.state.messages, page.messages, true), hasOlder: Boolean(this.before) });
        } else {
          await this.append(scope, this.cursor);
          if (!this.forward && (retrying || this.state.completedSync % 4 === 0)) {
            refreshingIds = true;
            await this.refreshKnown(scope);
          }
        }
      } catch (error) {
        if (scope !== this.scope) return;
        const status = error instanceof HistoryRequestError ? error.status : 0;
        if (status !== 400 && status !== 409 && status !== 410 && !(refreshingIds && status === 404)) throw error;
        this.before = this.cursor = null;
        this.forward = this.recovery = null;
        this.update({ ...(status === 400 ? { messages: [], ready: false } : {}), hasOlder: false, rebuilding: true });
        // A failed snapshot receives a single restart in this operation.
        await this.rebuild(scope);
      }
      if (scope === this.scope && (this.state.error === action || action === "sync" && this.state.error === "initial")) {
        this.update({ error: null });
      }
    };
    this.pending = run().catch(error => {
      if (scope !== this.scope) return;
      if (error instanceof HistoryRequestError && [401, 403, 404].includes(error.status)) {
        this.before = this.cursor = null;
        this.forward = this.recovery = null;
        this.update({ ...empty, key: this.state.key, denied: true });
      } else this.update({ error: action });
    }).finally(() => {
      if (scope !== this.scope) return;
      this.pending = null;
      this.update({ busy: null });
    });
    return this.pending;
  }
}
