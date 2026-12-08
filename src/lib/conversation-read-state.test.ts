import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { applyConversationReadAck, isOlderReadSnapshot } from "./conversation-read-state";

test("a late read/send response cannot hide a newer inbound, even with identical timestamps", () => {
  const current = { id: "synthetic", inboundEventSequence: "102", lastReadAt: "2026-12-08T12:00:00.000Z" };
  assert(isOlderReadSnapshot(current, { ...current, inboundEventSequence: "101" }));
  assert(!isOlderReadSnapshot(current, { ...current, inboundEventSequence: "103" }));
  assert(!isOlderReadSnapshot(current, { ...current, id: "another-conversation", inboundEventSequence: "1" }));
});
test("two read responses cannot rewind the latest read acknowledgment", () => {
  const current = { id: "synthetic", inboundEventSequence: "10", lastReadAt: "2026-12-08T12:00:01.000Z" };
  assert(isOlderReadSnapshot(current, { ...current, lastReadAt: "2026-12-08T12:00:00.000Z" }));
  assert(isOlderReadSnapshot(current, { ...current, lastReadAt: null }));
  assert(isOlderReadSnapshot(current, { ...current, lastReadAt: "invalid" }));
  assert(!isOlderReadSnapshot(current, { ...current, lastReadAt: "2026-12-08T12:00:02.000Z" }));
});
test("bigint sequences retain exact ordering beyond Number safe integer precision", () => {
  assert(isOlderReadSnapshot({ id: "c", inboundEventSequence: "9007199254740993" }, { id: "c", inboundEventSequence: "9007199254740992" }));
  assert(!isOlderReadSnapshot({ id: "c" }, { id: "c", inboundEventSequence: "1" }));
});
test("UI shares snapshot protection and manual optimistic sending cannot acknowledge inbound reading", () => {
  const page = readFileSync("src/app/page.tsx", "utf8");
  assert.match(page, /if \(previous && isOlderReadSnapshot\(previous, next\)\) return previous/);
  const optimistic = page.slice(page.indexOf("const optimisticConversation: ConversationRow"), page.indexOf('mergeConversation(optimisticConversation'));
  assert.doesNotMatch(optimistic, /unreadCount:\s*0|lastReadAt:\s*now/);
});

test("compact acknowledgment changes only read metadata and rejects stale or malformed acknowledgments", () => {
  const current = { id: "c", inboundEventSequence: "2", unreadCount: 2, messages: [], agentId: "current-agent", contact: {} };
  const ack = { id: "c", inboundEventSequence: "2", unreadCount: 0, lastReadAt: "2026-12-08T12:00:00.000Z" };
  const next = applyConversationReadAck(current, ack);
  assert.equal(next.unreadCount, 0); assert.equal(next.messages, current.messages); assert.equal(next.contact, current.contact); assert.equal(next.agentId, current.agentId);
  for (const invalid of [{ ...ack, id: "other" }, { ...ack, inboundEventSequence: "1" }, { ...ack, unreadCount: -1 }, { ...ack, lastReadAt: "invalid" }]) assert.equal(applyConversationReadAck(current, invalid), current);
});
