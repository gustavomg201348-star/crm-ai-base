import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { NextRequest } from "next/server";
import { createSessionToken, validateSessionToken, sessionCookie, type SessionUser, type SessionSecurityUser } from "./auth";
import { openNotificationStream, NOTIFICATION_MAX_QUEUED_EVENTS, type NotificationStreamScheduler } from "./notification-stream-connection";
import { publishInboundNotification } from "./notification-stream";

const user: SessionSecurityUser = { id: "synthetic-user", companyId: "synthetic-company", name: "Synthetic", email: "synthetic@invalid.test", role: "ADMIN", passwordHash: "synthetic-password-hash" };
const notification = { id: "synthetic-notification" } as Parameters<typeof publishInboundNotification>[0]["notification"];
const publish = (companyId = user.companyId, userId: string | undefined = user.id) => publishInboundNotification({ companyId, userId, notification });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function clock() {
  let time = 0, id = 0;
  const timers = new Map<number, { fn: () => void; at: number; interval?: number }>();
  const add = (fn: () => void, ms: number, interval?: number) => { const key = ++id; timers.set(key, { fn, at: time + ms, interval }); return () => { timers.delete(key); }; };
  const scheduler: NotificationStreamScheduler = { now: () => time, delay: (fn, ms) => add(fn, ms), repeat: (fn, ms) => add(fn, ms, ms) };
  return { scheduler, get time() { return time; }, get pending() { return timers.size; }, jump(ms: number) { time += ms; },
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        const next = Array.from(timers.entries()).filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        time = next[1].at;
        if (next[1].interval) next[1].at += next[1].interval; else timers.delete(next[0]);
        next[1].fn(); await flush();
      }
      time = end; await flush();
    }
  };
}
async function fixture() {
  const timer = clock(), abort = new AbortController();
  let current: SessionUser | null = user, calls = 0;
  let read = async () => current;
  const response = await openNotificationStream({ signal: abort.signal, scheduler: timer.scheduler, authenticate: () => { calls++; return read(); } });
  assert.equal(response.status, 200); const reader = response.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: connected/);
  return { timer, abort, reader, response, get calls() { return calls; }, set current(value: SessionUser | null) { current = value; },
    set read(value: () => Promise<SessionUser | null>) { read = value; } };
}
function loadRoute(timer: ReturnType<typeof clock>, findUser: () => Promise<SessionSecurityUser | null>) {
  const filename = resolve("src/app/api/notifications/stream/route.ts");
  const compiled = ts.transpileModule(readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const route = new Module(filename) as Module & { _compile: (source: string, filename: string) => void };
  route.require = (name: string) => {
    if (name === "@/lib/auth") return { sessionCookie, validateSessionToken: (token: string) => validateSessionToken(token, findUser) };
    if (name === "@/lib/notification-stream-connection") return { openNotificationStream: (input: Parameters<typeof openNotificationStream>[0]) => openNotificationStream({ ...input, scheduler: timer.scheduler }) };
    throw Error("UNEXPECTED_ROUTE_DEPENDENCY");
  };
  route._compile(compiled, filename);
  return route.exports as { GET: (request: NextRequest) => Promise<Response> };
}

test("legitimate connection, heartbeat and many notifications do not authenticate per publication", async () => {
  const f = await fixture();
  try {
    assert.equal(f.response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    for (let i = 0; i < 30; i++) { publish(); assert.match(new TextDecoder().decode((await f.reader.read()).value), /new_inbound_message/); }
    assert.equal(f.calls, 1); await f.timer.advance(25_000);
    assert.match(new TextDecoder().decode((await f.reader.read()).value), /event: heartbeat/); assert.equal(f.calls, 2);
  } finally { f.abort.abort(); }
  assert.equal(f.timer.pending, 0); assert.equal(getEventListeners(f.abort.signal, "abort").length, 0);
});

for (const change of ["revoked", "role", "tenant", "operator"] as const) test(`active subscription closes after ${change} change`, async () => {
  const f = await fixture();
  f.current = change === "revoked" ? null : { ...user, ...(change === "role" ? { role: "AGENT" } : change === "tenant" ? { companyId: "other-company" } : { id: "other-user" }) };
  await f.timer.advance(25_000); assert.equal((await f.reader.read()).done, true);
  assert.equal(f.timer.pending, 0); assert.equal(getEventListeners(f.abort.signal, "abort").length, 0);
  publish(); assert.equal(f.calls, 2);
});

for (const change of ["password", "role", "company", "email", "deleted", "expired"] as const) test(`real route and REST token validator reject the same ${change} session`, async t => {
  const timer = clock(), abort = new AbortController(), epoch = Date.now();
  t.mock.method(Date, "now", () => epoch + timer.time);
  let current: SessionSecurityUser | null = { ...user }, reads = 0;
  const lookup = async () => { reads++; return current; };
  const token = createSessionToken(user, user.passwordHash, epoch + (change === "expired" ? 10_000 : 100_000));
  const route = loadRoute(timer, lookup);
  const request = new NextRequest("http://localhost/api/notifications/stream", { headers: { cookie: sessionCookie.name + "=" + token }, signal: abort.signal });
  const response = await route.GET(request); assert.equal(response.status, 200);
  const reader = response.body!.getReader(); await reader.read();
  if (change === "deleted") current = null;
  else if (change !== "expired") current = { ...user, ...(change === "password" ? { passwordHash: "synthetic-revoked" } : change === "role" ? { role: "AGENT" } : change === "company" ? { companyId: "other-company" } : { email: "changed@invalid.test" }) };
  if (change !== "expired") assert.equal(await validateSessionToken(token, lookup), null);
  await timer.advance(25_000);
  assert.equal(await validateSessionToken(token, lookup), null);
  assert.equal((await reader.read()).done, true); assert.equal(timer.pending, 0);
  assert(reads <= 4); abort.abort();
});

test("invalid and expired tokens never register a live connection", async () => {
  for (const token of [undefined, "invalid", createSessionToken(user, user.passwordHash, Date.now() - 1)]) {
    const timer = clock(), abort = new AbortController(); let reads = 0;
    const response = await openNotificationStream({ signal: abort.signal, scheduler: timer.scheduler,
      authenticate: async () => (await validateSessionToken(token, async () => { reads++; return user; }))?.user ?? null });
    assert.equal(response.status, 401); assert.equal(reads, 0); assert.equal(timer.pending, 0);
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  }
});

test("transient authentication failure closes safely, then a fresh connection can reconnect", async () => {
  const f = await fixture(); f.read = async () => { throw Error("SYNTHETIC_DATABASE_FAILURE"); };
  await f.timer.advance(25_000); assert.equal((await f.reader.read()).done, true); assert.equal(f.timer.pending, 0);
  const next = await fixture(); publish(); assert.match(new TextDecoder().decode((await next.reader.read()).value), /new_inbound_message/);
  next.abort.abort(); assert.equal(next.timer.pending, 0);
});

test("hung revalidation cannot extend the 30-second bound and late success cannot resurrect a subscription", async () => {
  const f = await fixture(); let release!: (session: SessionUser) => void;
  f.read = () => new Promise(done => { release = done; });
  await f.timer.advance(25_000); assert.equal(f.calls, 2);
  await f.timer.advance(5_000); assert.equal((await f.reader.read()).done, true); assert.equal(f.timer.pending, 0);
  release(user); await flush(); publish(); await f.timer.advance(60_000); assert.equal(f.calls, 2);
});

test("absolute authorization deadline also blocks notifications when timers have not run", async () => {
  const f = await fixture(); f.timer.jump(30_000); publish();
  assert.equal((await f.reader.read()).done, true); assert.equal(f.timer.pending, 0);
});

for (const abort of [false, true]) test(`${abort ? "abort" : "reader cancellation"} cleans timers/listeners during pending authentication`, async () => {
  const f = await fixture(); f.read = () => new Promise(() => {}); await f.timer.advance(25_000);
  if (abort) f.abort.abort(); else await f.reader.cancel();
  await flush(); assert.equal(f.timer.pending, 0); assert.equal(getEventListeners(f.abort.signal, "abort").length, 0);
  await f.timer.advance(60_000); assert.equal(f.calls, 2);
});

test("initial authentication error, timeout and aborted request never leak a subscription or diagnostics", async () => {
  for (const kind of ["error", "timeout", "abort"]) {
    const timer = clock(), abort = new AbortController();
    const pending = openNotificationStream({ signal: abort.signal, scheduler: timer.scheduler,
      authenticate: async () => { if (kind === "error") throw Error("SYNTHETIC_SENSITIVE_DIAGNOSTIC"); return new Promise(() => {}); } });
    await flush(); if (kind === "abort") abort.abort(); else await timer.advance(5_000);
    const response = await pending; assert.equal(response.status, kind === "abort" ? 204 : 503);
    assert.doesNotMatch(await response.text(), /SYNTHETIC_SENSITIVE_DIAGNOSTIC|stack|password|token/);
    assert.equal(timer.pending, 0); assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  }
});

test("a slow connection cannot grow an unbounded queue or interrupt another live reader", async () => {
  const slow = await fixture(), healthy = await fixture();
  for (let i = 0; i <= NOTIFICATION_MAX_QUEUED_EVENTS; i++) {
    publish(); assert.match(new TextDecoder().decode((await healthy.reader.read()).value), /new_inbound_message/);
  }
  assert.equal(slow.timer.pending, 0); assert.equal(getEventListeners(slow.abort.signal, "abort").length, 0);
  for (let i = 0; i < NOTIFICATION_MAX_QUEUED_EVENTS; i++) assert.equal((await slow.reader.read()).done, false);
  assert.equal((await slow.reader.read()).done, true); healthy.abort.abort();
});

test("a normal notification burst is buffered without disconnecting or extra authentication", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 16; i++) publish();
    for (let i = 0; i < 16; i++) assert.match(new TextDecoder().decode((await f.reader.read()).value), /new_inbound_message/);
    assert.equal(f.calls, 1); assert.equal(f.timer.pending, 2);
  } finally { f.abort.abort(); }
});

test("multiple connections retain isolation and bounded validation frequency, then release all resources", async () => {
  const connections = await Promise.all(Array.from({ length: 40 }, () => fixture()));
  try {
    publish("other-company"); publish(user.companyId, "other-user");
    for (const f of connections) { await f.timer.advance(25_000); assert.match(new TextDecoder().decode((await f.reader.read()).value), /heartbeat/); }
    publish(); for (const f of connections) assert.match(new TextDecoder().decode((await f.reader.read()).value), /new_inbound_message/);
    assert.equal(connections.reduce((sum, f) => sum + f.calls, 0), 80);
  } finally { for (const f of connections) f.abort.abort(); }
  for (const f of connections) { assert.equal(f.timer.pending, 0); assert.equal(getEventListeners(f.abort.signal, "abort").length, 0); }
});

test("scope, public event names, browser reconnect and Socket.IO implementation remain untouched", () => {
  const route = readFileSync("src/app/api/notifications/stream/route.ts", "utf8");
  assert.match(route, /validateSessionToken\(token\)/); assert.doesNotMatch(route, /getSessionFromRequest|console\./);
  const stream = readFileSync("src/lib/notification-stream-connection.ts", "utf8");
  assert.doesNotMatch(stream, /console\.|safeLog|prisma\.|socket\.io/);
  const page = readFileSync("src/app/page.tsx", "utf8");
  assert.match(page, /new EventSource\("\/api\/notifications\/stream"\)/); assert.match(page, /return \(\) => events.close\(\)/);
});
