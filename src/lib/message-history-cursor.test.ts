import assert from "node:assert/strict";
import test from "node:test";
import { encodeHistoryCursor, decodeHistoryCursor, parseHistoryParameters, messageHistoryScope, MessageHistoryError, type HistoryCursor } from "./message-history-cursor";
const scope = messageHistoryScope(["synthetic", "operator", "ADMIN", "conversation", "channel"]);
const sample = (): HistoryCursor => ({ v: 1, scope, mode: "before", head: { at: "2026-12-01T12:00:00.000Z", id: "manual-text:synthetic" },
  position: { at: "2026-12-01T11:00:00.000Z", id: "older" }, count: 150, limit: 50, expires: Date.now()+3600000 });
test("signed cursors preserve exact timestamps/IDs and bind actor/company/conversation/channel/mode/limit", () => {
  const c = sample(), encoded = encodeHistoryCursor(c); assert.deepEqual(decodeHistoryCursor(encoded, scope, 50, ["before"]), c);
  for (const bad of [encoded+"x", "wrong", "", "x".repeat(4097)]) assert.throws(() => decodeHistoryCursor(bad, scope, 50, ["before"]));
  for (const changed of [["other-company", "operator", "ADMIN", "conversation", "channel"], ["synthetic", "other-user", "ADMIN", "conversation", "channel"],
    ["synthetic", "operator", "AGENT", "conversation", "channel"], ["synthetic", "operator", "ADMIN", "other-conversation", "channel"], ["synthetic", "operator", "ADMIN", "conversation", "other-channel"]])
    assert.throws(() => decodeHistoryCursor(encoded, messageHistoryScope(changed), 50, ["before"]));
  assert.throws(() => decodeHistoryCursor(encoded, scope, 100, ["before"])); assert.throws(() => decodeHistoryCursor(encoded, scope, 50, ["sync", "after"]));
});
test("even correctly signed malformed/expired payloads fail closed", () => {
  for (const patch of [{ count: -1 }, { count: 1.5 }, { position: null }, { head: null }, { v: 2 },
    { head: { at: "2026-02-30T12:00:00.000Z", id: "bad" } }, { position: { at: sample().head!.at, id: " x " } }, { extra: "PRIVATE" }])
    assert.throws(() => decodeHistoryCursor(encodeHistoryCursor({ ...sample(), ...patch } as HistoryCursor), scope, 50, ["before"]));
  assert.throws(() => decodeHistoryCursor(encodeHistoryCursor({ ...sample(), expires: 1 }), scope, 50, ["before"]), e => e instanceof MessageHistoryError && e.status === 410);
});
test("parameters default to 50, cap 100, reject malformed/duplicate/mixed inputs; refresh is bounded", () => {
  assert.equal(parseHistoryParameters(new URLSearchParams()).limit, 50); assert.equal(parseHistoryParameters(new URLSearchParams("limit=100")).limit, 100);
  for (const q of ["limit=0", "limit=101", "limit=-1", "limit=1.2", "limit=", "limit=01", "limit=50&limit=50", "before=", "after=", "before=a&after=b", "before=a&before=b", "extra=x", "ids=", "ids=a&ids=a", "ids=a&limit=50", "ids=a&after=b"])
    assert.throws(() => parseHistoryParameters(new URLSearchParams(q)), q);
  const ids = new URLSearchParams(); for (let i=0;i<100;i++) ids.append("ids", "synthetic:"+i);
  assert.equal(parseHistoryParameters(ids).ids.length, 100); ids.append("ids", "overflow"); assert.throws(() => parseHistoryParameters(ids));
});
