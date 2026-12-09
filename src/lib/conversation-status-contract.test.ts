import assert from "node:assert/strict";
import test from "node:test";
import { conversationStatuses, isConversationStatus, parseConversationStatusPatch } from "./conversation-status-contract";
import { findOrCreateConversationForChannel } from "./conversation-lifecycle.service";

test("exactly the five existing conversation states are recognized; CLOSED belongs to authority only", () => {
  assert.deepEqual(conversationStatuses, ["OPEN", "PENDING", "BOT", "SOLD", "RESOLVED"]);
  assert(Object.isFrozen(conversationStatuses));
  for (const status of conversationStatuses) assert.deepEqual(parseConversationStatusPatch({ status }), { status });
  for (const status of [null, undefined, "", "open", "OPEN ", "CLOSED", "UNKNOWN", 0, true, [], {}, "constructor", "__proto__"]) {
    assert(!isConversationStatus(status)); assert.throws(() => parseConversationStatusPatch({ status }));
  }
});
test("PATCH accepts summary-only/empty object but rejects malformed roots, summary types and protected fields", () => {
  assert.deepEqual(parseConversationStatusPatch({}), {});
  assert.deepEqual(parseConversationStatusPatch({ summary: null }), { summary: null });
  assert.deepEqual(parseConversationStatusPatch({ summary: " synthetic " }), { summary: " synthetic " });
  for (const body of [null, undefined, true, "OPEN", 1, [], { summary: 0 }, { summary: [] }, { summary: undefined },
    { status: "OPEN", aiPaused: false }, { status: "BOT", authority: "AI" }, { agentId: "other" }, { companyId: "other" },
    JSON.parse('{"__proto__":{"status":"OPEN"}}')]) assert.throws(() => parseConversationStatusPatch(body));
});
test("creation helper rejects an invalid runtime status before looking up or reusing a conversation", async () => {
  let reads = 0;
  const db = { conversation: { findFirst: async () => { reads++; return { id: "existing" }; } } };
  for (const status of ["UNKNOWN", null, 1, []]) await assert.rejects(findOrCreateConversationForChannel({
    db: db as never, companyId: "synthetic", contactId: "contact", channelId: "channel", status: status as never }));
  assert.equal(reads, 0);
});
