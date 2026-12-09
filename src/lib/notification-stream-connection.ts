import type { SessionUser } from "./auth";
import { registerNotificationClient } from "./notification-stream";

export const NOTIFICATION_REVALIDATION_MS = 25_000;
export const NOTIFICATION_AUTH_VALIDITY_MS = 30_000;
export const NOTIFICATION_AUTH_TIMEOUT_MS = 5_000;
export const NOTIFICATION_MAX_QUEUED_EVENTS = 32;

type Cancel = () => void;
export type NotificationStreamScheduler = {
  now: () => number;
  delay: (fn: () => void, ms: number) => Cancel;
  repeat: (fn: () => void, ms: number) => Cancel;
};
const runtimeScheduler: NotificationStreamScheduler = {
  now: () => performance.now(),
  delay: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
  repeat: (fn, ms) => { const timer = setInterval(fn, ms); return () => clearInterval(timer); }
};

// Never use a request-scoped cached authentication result for a live stream.
function authenticateWithinDeadline(authenticate: () => Promise<SessionUser | null>, signal: AbortSignal,
  scheduler: NotificationStreamScheduler): Promise<SessionUser | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (user: SessionUser | null, failed = false) => {
      if (settled) return;
      settled = true; cancelTimeout(); signal.removeEventListener("abort", abort);
      if (failed) reject(new Error("NOTIFICATION_AUTH_UNAVAILABLE")); else resolve(user);
    };
    const abort = () => finish(null, true);
    const cancelTimeout = scheduler.delay(abort, NOTIFICATION_AUTH_TIMEOUT_MS);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    void Promise.resolve().then(authenticate).then(user => finish(user), () => finish(null, true));
  });
}

export async function openNotificationStream({ signal, authenticate, scheduler = runtimeScheduler }: {
  signal: AbortSignal;
  authenticate: () => Promise<SessionUser | null>;
  scheduler?: NotificationStreamScheduler;
}) {
  const checkedAt = scheduler.now();
  let session: SessionUser | null;
  try { session = await authenticateWithinDeadline(authenticate, signal, scheduler); }
  catch {
    return new Response(signal.aborted ? null : JSON.stringify({ error: "Servico temporariamente indisponivel." }),
      { status: signal.aborted ? 204 : 503, headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } });
  }
  if (!session) return Response.json({ error: "Nao autenticado." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  const initial = session;
  let authorizedUntil = checkedAt + NOTIFICATION_AUTH_VALIDITY_MS;
  let closed = false, refreshing = false;
  let unregister: Cancel | undefined, cancelHeartbeat: Cancel | undefined, cancelExpiry: Cancel | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const pendingAuth = new AbortController();
  const encoder = new TextEncoder();
  const close = () => {
    if (closed) return;
    closed = true;
    unregister?.(); cancelHeartbeat?.(); cancelExpiry?.();
    signal.removeEventListener("abort", close); pendingAuth.abort();
    try { controller?.close(); } catch { /* cancelled/errored stream is already closed */ }
  };
  const send = (event: string, payload: unknown) => {
    // Also enforce the absolute bound when timer callbacks are delayed.
    if (closed) return;
    if (signal.aborted || scheduler.now() >= authorizedUntil || (controller.desiredSize ?? 0) <= 0) { close(); return; }
    try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)); }
    catch { close(); }
  };
  const armExpiry = () => {
    cancelExpiry?.();
    cancelExpiry = scheduler.delay(close, Math.max(0, authorizedUntil - scheduler.now()));
  };
  const refresh = async () => {
    if (closed || refreshing) return;
    if (scheduler.now() >= authorizedUntil) { close(); return; }
    refreshing = true;
    const startedAt = scheduler.now();
    try {
      const current = await authenticateWithinDeadline(authenticate, pendingAuth.signal, scheduler);
      if (closed) return;
      if (scheduler.now() >= authorizedUntil || !current || current.id !== initial.id ||
        current.companyId !== initial.companyId || current.role !== initial.role) { close(); return; }
      // Time spent waiting for authentication never extends the authorization lease.
      authorizedUntil = startedAt + NOTIFICATION_AUTH_VALIDITY_MS;
      armExpiry(); send("heartbeat", { timestamp: new Date().toISOString() });
    } catch { close(); }
    finally { refreshing = false; }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted || scheduler.now() >= authorizedUntil) { close(); return; }
      unregister = registerNotificationClient({ session: initial, send, onError: close });
      armExpiry(); cancelHeartbeat = scheduler.repeat(() => { void refresh(); }, NOTIFICATION_REVALIDATION_MS);
      send("connected", { ok: true, timestamp: new Date().toISOString() });
    },
    cancel: close
  }, { highWaterMark: NOTIFICATION_MAX_QUEUED_EVENTS });
  return new Response(stream, { headers: {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive"
  } });
}
