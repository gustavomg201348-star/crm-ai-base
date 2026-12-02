import assert from "node:assert/strict";
import test from "node:test";
import type { SessionUser } from "./auth";
import { publishInboundNotification, registerNotificationClient } from "./notification-stream";

const session = (companyId = "synthetic-company", id = "synthetic-user") => ({ companyId, id, role: "AGENT", name: "Synthetic", email: "synthetic@invalid.test" }) as SessionUser;
const notification = { id: "synthetic-notification" } as Parameters<typeof publishInboundNotification>[0]["notification"];
const publish = (companyId = "synthetic-company", userId?: string) => publishInboundNotification({ companyId, userId, notification });
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test("company isolation, directed notifications and company-wide notifications are preserved", () => {
  const events: string[] = [];
  const cleanups = [
    registerNotificationClient({ session: session(), send: event => { events.push("first:" + event); } }),
    registerNotificationClient({ session: session("synthetic-company", "other-user"), send: () => { events.push("second"); } }),
    registerNotificationClient({ session: session("other-company"), send: () => { events.push("other-company"); } })
  ];
  try {
    publish("synthetic-company", "synthetic-user"); assert.deepEqual(events, ["first:new_inbound_message"]);
    events.length = 0; publish(); assert.deepEqual(events, ["first:new_inbound_message", "second"]);
  } finally { cleanups.forEach(fn => fn()); }
});

for (const asyncFailure of [false, true]) test(`subscriber ${asyncFailure ? "rejection" : "exception"} cannot stop the following subscriber`, async () => {
  let attempts = 0, healthy = 0, cleanup = 0;
  const removeFailed = registerNotificationClient({ session: session(), send: () => {
    attempts++; if (asyncFailure) return Promise.reject(Error("SYNTHETIC_SEND_FAILURE")); throw Error("SYNTHETIC_SEND_FAILURE");
  }, onError: () => { cleanup++; if (asyncFailure) return Promise.reject(Error("SYNTHETIC_CLEANUP_FAILURE")); throw Error("SYNTHETIC_CLEANUP_FAILURE"); } });
  const removeHealthy = registerNotificationClient({ session: session(), send: () => { healthy++; } });
  try {
    assert.doesNotThrow(() => publish()); await flush(); publish(); await flush();
    assert.equal(attempts, 1); assert.equal(cleanup, 1); assert.equal(healthy, 2);
  } finally { removeFailed(); removeHealthy(); }
});

test("unregistered subscriptions are skipped even in an already-created publication snapshot", () => {
  let delivered = 0;
  const first = registerNotificationClient({ session: session(), send: () => removeSecond() });
  const removeSecond = registerNotificationClient({ session: session(), send: () => { delivered++; } });
  try { publish(); assert.equal(delivered, 0); } finally { first(); removeSecond(); }
});

test("unsubscribe is idempotent and reconnect uses an independent subscription", () => {
  let calls = 0;
  const first = registerNotificationClient({ session: session(), send: () => { calls++; } });
  first(); first(); publish(); assert.equal(calls, 0);
  const second = registerNotificationClient({ session: session(), send: () => { calls++; } });
  try { publish(); assert.equal(calls, 1); } finally { second(); }
});
