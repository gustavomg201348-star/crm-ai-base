import assert from "node:assert/strict";
import { test } from "node:test";
import { createAttendanceReconciliation } from "./attendance-reconciliation";
import { AttendanceMessageHistory, HistoryRequestError, type HistoryPage } from "./attendance-message-history";

const row = (id: string, status = "sent") => ({ id, createdAt: "2026-12-09T12:00:00.000Z", status });
type Row = ReturnType<typeof row>;
const page = (mode: HistoryPage<Row>["mode"], ids: string[], cursors: Partial<HistoryPage<Row>["page"]> = {}, conversationId = "a"): HistoryPage<Row> => ({
  version: "message-history.v1", conversationId, mode, messages: ids.map(id => row(id)),
  page: { hasMore: false, nextBeforeCursor: null, nextAfterCursor: null, syncCursor: null, ...cursors }
});

function fixture() {
  const responses: Array<HistoryPage<Row> | Error> = [];
  const calls: Array<{ id: string; query: URLSearchParams }> = [];
  const store = new AttendanceMessageHistory<Row>(async (id, query) => {
    calls.push({ id, query });
    const value = responses.shift();
    assert.ok(value, "unexpected history GET");
    if (value instanceof Error) throw value;
    return value;
  });
  store.select("company:agent:a", "a");
  const ids = () => store.snapshot().messages.map(item => item.id);
  return { store, responses, calls, ids };
}

test("newest page, explicit older pages and a separate incremental cursor preserve server order", async () => {
  const { store, responses, calls, ids } = fixture();
  responses.push(page("history", ["m4", "m5"], { hasMore: true, nextBeforeCursor: "older-1", syncCursor: "sync-1" }));
  await store.load("initial");
  assert.deepEqual(ids(), ["m4", "m5"]);
  assert.equal(calls[0].query.toString(), "limit=50");
  responses.push(page("history", ["m1", "m2", "m3"], { syncCursor: "never-use-older-page-cursor" }));
  await store.load("older");
  assert.deepEqual(ids(), ["m1", "m2", "m3", "m4", "m5"]);
  assert.equal(calls[1].query.get("before"), "older-1");
  assert.equal(store.snapshot().hasOlder, false);
  responses.push(page("after", ["m5", "m6"], { hasMore: true, nextAfterCursor: "after-2" }),
    page("after", ["m7"], { syncCursor: "sync-2" }));
  await store.load();
  assert.equal(calls[2].query.get("after"), "sync-1");
  assert.equal(calls[3].query.get("after"), "after-2");
  assert.deepEqual(ids(), ["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
  assert.equal(store.snapshot().error, null);
});

test("same-key concurrent sync is coalesced and a partial export resumes without committing a final cursor", async () => {
  const { store, responses, calls, ids } = fixture();
  responses.push(page("history", ["m0"], { syncCursor: "sync-0" }));
  await store.load("initial");
  for (let n = 1; n <= 5; n++) responses.push(page("after", [`m${n}`], { hasMore: true, nextAfterCursor: `part-${n}` }));
  const first = store.load();
  assert.equal(store.load(), first);
  await first;
  assert.deepEqual(ids(), ["m0"]);
  assert.equal(store.snapshot().completedSync, 1);
  responses.push(page("after", ["m6"], { syncCursor: "sync-6" }));
  await store.load();
  assert.equal(calls.at(-1)?.query.get("after"), "part-5");
  assert.deepEqual(ids(), ["m0", "m1", "m2", "m3", "m4", "m5", "m6"]);
});

test("409/410 rebuild the loaded range including retroactive inserts without clearing messages on errors", async () => {
  for (const code of [409, 410]) {
    const { store, responses, calls, ids } = fixture();
    responses.push(page("history", ["m2", "m3"], { hasMore: true, nextBeforeCursor: "old-1", syncCursor: "sync-1" }),
      page("history", ["m0", "m1"], { syncCursor: "sync-old" }));
    await store.load("initial");
    await store.load("older");
    responses.push(new HistoryRequestError(code), new HistoryRequestError(503));
    await store.load();
    assert.deepEqual(ids(), ["m0", "m1", "m2", "m3"]);
    assert.equal(store.snapshot().error, "sync");
    assert.equal(calls.length, 4);
    responses.push(page("history", ["m3", "m4"], { hasMore: true, nextBeforeCursor: "new-1", syncCursor: "new-sync" }),
      page("history", ["m0", "m1", "retro", "m2"], { syncCursor: "backward-only" }));
    await store.load();
    assert.deepEqual(ids(), ["m0", "m1", "retro", "m2", "m3", "m4"]);
    responses.push(page("after", [], { syncCursor: "newer-sync" }));
    await store.load();
    assert.equal(calls.at(-1)?.query.get("after"), "new-sync");
  }
});

test("status refresh uses at most 100 persisted IDs and does not replace either pagination cursor", async () => {
  const { store, responses, calls } = fixture();
  const ids = Array.from({ length: 150 }, (_, n) => `m${n}`);
  responses.push(page("history", ids.slice(100), { hasMore: true, nextBeforeCursor: "b1", syncCursor: "s1" }),
    page("history", ids.slice(50, 100), { hasMore: true, nextBeforeCursor: "b2", syncCursor: "not-s1" }),
    page("history", ids.slice(0, 50), { hasMore: true, nextBeforeCursor: "b3", syncCursor: "not-s1" }));
  await store.load("initial");
  await store.load("older");
  await store.load("older");
  for (let n = 2; n <= 4; n++) {
    responses.push(page("after", [], { syncCursor: `s${n}` }));
    if (n === 4) responses.push({ ...page("refresh", []), messages: [row("m149", "read"), row("m4", "delivered")] });
    await store.load();
  }
  const refresh = calls.at(-1)!.query;
  assert.equal(refresh.getAll("ids").length, 100);
  assert.equal(new Set(refresh.getAll("ids")).size, 100);
  assert.equal(Array.from(refresh.keys()).every(key => key === "ids"), true);
  assert.equal(store.snapshot().messages.at(-1)?.status, "read");
  assert.equal(store.snapshot().messages[4].status, "delivered");
  responses.push(page("history", [], { syncCursor: "ignored" }), page("after", [], { syncCursor: "s5" }));
  await store.load("older");
  await store.load();
  assert.equal(calls.at(-2)?.query.get("before"), "b3");
  assert.equal(calls.at(-1)?.query.get("after"), "s4");
});

test("account, conversation, and A-B-A selection reject stale responses even if fetch ignores abort", async () => {
  let finish!: (result: HistoryPage<Row>) => void;
  let signal!: AbortSignal;
  let first = true;
  const store = new AttendanceMessageHistory<Row>(async (id, _, requestSignal) => {
    if (!first) return page("history", [id], { syncCursor: id }, id);
    first = false;
    signal = requestSignal;
    return new Promise(resolve => { finish = resolve; });
  });
  store.select("one:a", "a");
  const pending = store.load("initial");
  store.select("two:b", "b");
  assert(signal.aborted);
  await store.load("initial");
  store.select("two:a", "a");
  await store.load("initial");
  finish(page("history", ["stale"], { syncCursor: "wrong" }));
  await pending;
  assert.deepEqual(store.snapshot().messages.map(m => m.id), ["a"]);
  assert.equal(store.snapshot().busy, null);
});

for (const transition of ["transfer", "closure", "unassigned", "logout", "company-switch"]) test(`${transition} discards an in-flight historical response`, async () => {
  let finish!: (result: HistoryPage<Row>) => void;
  const store = new AttendanceMessageHistory<Row>(async () => new Promise(resolve => { finish = resolve; }));
  store.select("company:user:assigned:open", "a");
  const pending = store.load("initial");
  store.select(transition, transition === "logout" ? null : "a");
  finish(page("history", ["stale-private"], { syncCursor: "old" }));
  await pending;
  assert.deepEqual(store.snapshot().messages, []);
  assert.equal(store.snapshot().busy, null);
});

test("access revoked clears rendered history and server failures remain retryable", async () => {
  const { store, responses, ids, calls } = fixture();
  responses.push(new HistoryRequestError(503));
  await store.load("initial");
  assert.equal(store.snapshot().error, "initial");
  responses.push(page("history", ["real"], { syncCursor: "s" }));
  await store.load();
  assert.deepEqual(ids(), ["real"]);
  assert.equal(store.snapshot().error, null);
  responses.push(new HistoryRequestError(403));
  await store.load();
  assert.deepEqual(ids(), []);
  assert.equal(store.snapshot().denied, true);
  await store.load();
  assert.equal(calls.length, 3);
});

test("changed cursor scope clears previously displayed history before rebuilding", async () => {
  const { store, responses, ids } = fixture();
  responses.push(page("history", ["old-private"], { syncCursor: "old-scope" }));
  await store.load("initial");
  responses.push(new HistoryRequestError(400));
  responses.push(page("history", ["current-only"], { syncCursor: "new-scope" }));
  await store.load("sync");
  assert.deepEqual(ids(), ["current-only"]);
});

test("scope loss clears the previous history while the replacement request is pending", async () => {
  let release!: (result: HistoryPage<Row>) => void;
  let call = 0;
  const store = new AttendanceMessageHistory<Row>(async () => {
    call++;
    if (call === 1) return page("history", ["prior-secret"], { syncCursor: "old" });
    if (call === 2) throw new HistoryRequestError(400);
    return new Promise(resolve => { release = resolve; });
  });
  store.select("scope", "a"); await store.load("initial");
  const pending = store.load("sync");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(store.snapshot().messages, []);
  release(page("history", ["current"], { syncCursor: "new" })); await pending;
  assert.deepEqual(store.snapshot().messages.map(message => message.id), ["current"]);
});

test("reconciliation coalesces signals, backs off, pauses while unavailable and resumes", async () => {
  let now = 10_000;
  let available = true;
  let succeeds = false;
  let calls = 0;
  let task: (() => void) | null = null;
  let deadline = 0;
  const scheduler = createAttendanceReconciliation({
    available: () => available, now: () => now,
    reconcile: async () => { calls++; return succeeds; },
    defer: (callback, delay) => {
      task = callback;
      deadline = now + delay;
      return () => { task = null; };
    }
  });
  const fire = async () => {
    const next = task;
    assert(next);
    task = null;
    now = deadline;
    next();
    await Promise.resolve();
  };
  scheduler.start();
  assert.equal(deadline, now + 15_000);
  scheduler.signal();
  scheduler.signal();
  assert.equal(deadline, now + 250);
  await fire();
  assert.equal(calls, 1);
  assert.equal(deadline, now + 2000);
  scheduler.signal();
  assert.equal(deadline, now + 2000);
  await fire();
  assert.equal(deadline, now + 4000);
  available = false;
  scheduler.pause();
  scheduler.signal();
  assert.equal(task, null);
  available = true;
  succeeds = true;
  scheduler.signal();
  await fire();
  assert.equal(calls, 3);
  assert.equal(deadline, now + 15_000);
  scheduler.close();
  assert.equal(task, null);
});

test("an empty conversation drains 123 messages after offline catch-up", async () => {
  const { store, responses, calls, ids } = fixture();
  responses.push(page("history", [], { syncCursor: "empty-sync" }));
  await store.load("initial");
  assert.deepEqual(ids(), []);
  assert.equal(store.snapshot().ready, true);
  const incoming = Array.from({ length: 123 }, (_, n) => `new-${n}`);
  responses.push(page("after", incoming.slice(0, 50), { hasMore: true, nextAfterCursor: "a1" }),
    page("after", incoming.slice(50, 100), { hasMore: true, nextAfterCursor: "a2" }),
    page("after", incoming.slice(100), { syncCursor: "final" }));
  await store.load();
  assert.deepEqual(calls.slice(1).map(call => call.query.get("after")), ["empty-sync", "a1", "a2"]);
  assert.deepEqual(ids(), incoming);
});

test("messages received during older paging are appended from the independent sync cursor", async () => {
  let completeOlder!: (result: HistoryPage<Row>) => void;
  const store = new AttendanceMessageHistory<Row>(async (_, query) => {
    if (query.has("before")) return new Promise(resolve => { completeOlder = resolve; });
    if (query.has("after")) {
      assert.equal(query.get("after"), "s1");
      return page("after", ["m3"], { syncCursor: "s2" });
    }
    return page("history", ["m2"], { syncCursor: "s1", hasMore: true, nextBeforeCursor: "older" });
  });
  store.select("scope", "a");
  await store.load("initial");
  const older = store.load("older");
  assert.equal(store.load(), older);
  completeOlder(page("history", ["m1"], { syncCursor: "not-the-live-cursor" }));
  await older;
  await store.load();
  assert.deepEqual(store.snapshot().messages.map(message => message.id), ["m1", "m2", "m3"]);
});
