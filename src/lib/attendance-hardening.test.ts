import assert from "node:assert/strict";
import test from "node:test";
import { AttendanceMessageHistory, type HistoryPage } from "./attendance-message-history";
import { AttendanceInteractionScope, confirmsTextIntent, hasRecordedTextIntent, readScopedAttendanceResponse } from "./attendance-interaction-scope";
import { attendanceHistoryTimeoutMs, attendanceMetadataTimeoutMs, withAttendanceDeadline, type AttendanceTimer } from "./attendance-request-deadline";
import { ManualTextIntentController } from "./manual-text-intent-client";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function clock() {
  const timers = new Map<() => void, number>();
  const defer: AttendanceTimer = (callback, delay) => {
    timers.set(callback, delay);
    return () => { timers.delete(callback); };
  };
  function expire(delay: number) {
    const alarm = Array.from(timers).find(([, timeout]) => timeout === delay);
    assert(alarm, "expected pending bounded read");
    alarm[0]();
  }
  return { defer, expire, timers };
}
type Row = { id: string; createdAt: string };
function page(ids: string[], before?: string): HistoryPage<Row> {
  return { conversationId: "a", version: "message-history.v1", mode: "history",
    messages: ids.map(id => ({ id, createdAt: "2026-12-10T00:00:00.000Z" })),
    page: { hasMore: Boolean(before), nextBeforeCursor: before ?? null, nextAfterCursor: null, syncCursor: "first" } };
}

test("history deadline releases the older-page latch and retries the same cursor; late data is ignored", async () => {
  const timer = clock(), late = gate<HistoryPage<Row>>();
  const calls: Array<{ cursor: string | null; signal: AbortSignal }> = [];
  const history = new AttendanceMessageHistory<Row>(async (_, query, signal) => {
    calls.push({ cursor: query.get("before"), signal });
    if (calls.length === 1) return page(["new"], "before");
    return calls.length === 2 ? late.promise : page(["old"]);
  }, timer.defer);
  history.select("scope-a", "a");
  await history.load("initial");
  const pending = history.load("older");
  assert.equal(history.snapshot().busy, "older");
  timer.expire(attendanceHistoryTimeoutMs);
  await pending;
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(history.snapshot().busy, null);
  assert.equal(history.snapshot().error, "older");
  await history.load("older");
  assert.deepEqual(calls.map(call => call.cursor), [null, "before", "before"]);
  late.resolve(page(["stale"]));
  await Promise.resolve();
  assert.deepEqual(history.snapshot().messages.map(message => message.id), ["old", "new"]);
  assert.equal(timer.timers.size, 0);
});

test("metadata deadline includes decoding a body that never settles", async () => {
  const timer = clock(), parent = new AbortController(), body = gate<unknown>();
  let transport!: AbortSignal;
  const pending = withAttendanceDeadline(async signal => {
    transport = signal;
    return body.promise;
  }, parent.signal, attendanceMetadataTimeoutMs, timer.defer);
  timer.expire(attendanceMetadataTimeoutMs);
  await assert.rejects(pending, { name: "TimeoutError" });
  assert.equal(transport.aborted, true);
  assert.equal(timer.timers.size, 0);
  assert.deepEqual(await withAttendanceDeadline(async () => ({ fresh: true }),
    parent.signal, attendanceMetadataTimeoutMs, timer.defer), { fresh: true });
  body.resolve({ stale: true });
});

test("scope cancellation immediately releases a history read when the transport ignores abort", async () => {
  const timer = clock(), late = gate<HistoryPage<Row>>();
  let calls = 0;
  const history = new AttendanceMessageHistory<Row>(async () => ++calls === 1 ? late.promise : page(["fresh"]), timer.defer);
  history.select("user-one", "a");
  const old = history.load("initial");
  history.select("user-two", "a");
  await Promise.all([old, history.load("initial")]);
  late.resolve(page(["private-previous-user"]));
  assert.equal(history.snapshot().messages[0].id, "fresh");
  assert.equal(timer.timers.size, 0);
});

test("A-B-A and a new login discard stale mutation receipts before handling the parsed body", async () => {
  const scope = new AttendanceInteractionScope();
  const responseBody = gate<unknown>(), reading = gate<void>();
  scope.select("tenant:a", "a");
  const prior = scope.conversationSignal("a");
  const priorSession = scope.sessionSignal();
  const pending = readScopedAttendanceResponse(prior, async () => ({
    json: () => { reading.resolve(); return responseBody.promise; }
  }) as Response);
  await reading.promise;
  scope.select("tenant:b", "b");
  assert.equal(scope.conversationSignal("a").aborted, true);
  scope.select("tenant:a", "a");
  assert.equal(scope.conversationSignal("a").aborted, false);
  assert.equal(priorSession.aborted, false);
  const oldUser = readScopedAttendanceResponse(priorSession, async () => ({
    json: () => responseBody.promise
  }) as Response);
  scope.resetSession();
  scope.select("tenant:a", "a");
  responseBody.resolve({ conversation: "private", error: "stale" });
  assert.equal(await pending, null);
  assert.equal(await oldUser, null);
  let sends = 0;
  assert.equal(await readScopedAttendanceResponse(prior, async () => { sends++; return Response.json({}); }), null);
  assert.equal(sends, 0);
});

test("optimistic identity requires the actor-scoped persisted link or an exact completed receipt", () => {
  const draft = "intent-1";
  const messages = [
    { direction: "outbound", body: "same", manualTextIntentId: "intent-2" },
    { direction: "outbound", body: "same" },
    { direction: "inbound", body: "same", manualTextIntentId: draft }
  ];
  assert.equal(hasRecordedTextIntent(messages, draft), false);
  assert.equal(hasRecordedTextIntent([...messages, { direction: "outbound", manualTextIntentId: draft }], draft), true);
  assert.equal(confirmsTextIntent({ intentId: draft, state: "ACCEPTED" }, draft), false);
  assert.equal(confirmsTextIntent({ intentId: "intent-2", state: "COMPLETED" }, draft), false);
  assert.equal(confirmsTextIntent({ intentId: draft, state: "COMPLETED" }, draft), true);
});

test("signing out during dispatch preserves the opaque reference and does not issue a second POST", async () => {
  const scope = new AttendanceInteractionScope(), values = new Map<string, string>();
  const gotRequest = gate<void>();
  const transport = gate<Response>();
  const controller = new ManualTextIntentController("tenant:operator", () => ({
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); }
  }), () => "durable-intent");
  scope.select("tenant:operator:a", "a");
  const ticket = scope.conversationSignal("a");
  let calls = 0;
  const first = controller.run("a", async intentId => {
    const result = await readScopedAttendanceResponse<{ delivery: { intentId: string; state: string } }>(ticket,
      () => { calls++; gotRequest.resolve(); return transport.promise; });
    if (result?.response.ok && confirmsTextIntent(result.data?.delivery, intentId)) controller.complete("a");
    return Boolean(result);
  });
  await gotRequest.promise;
  scope.resetSession();
  scope.select("tenant:operator:a", "a");
  assert.equal(controller.run("a", async () => { calls++; return true; }), first);
  transport.resolve(Response.json({ delivery: { intentId: "durable-intent", state: "COMPLETED" } }));
  assert.equal(await first, false);
  assert.equal(controller.peek("a"), "durable-intent");
  assert.equal(calls, 1);
});
