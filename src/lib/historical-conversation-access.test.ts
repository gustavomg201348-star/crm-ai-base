import assert from "node:assert/strict";
import test from "node:test";
import type { SessionUser } from "./auth";
import type { Prisma } from "@prisma/client";
import { canAccessHistoricalConversation, resolveHistoricalReply } from "./historical-conversation-access";

test("historical access follows the current assigned conversation and exact binding", () => {
  const session = { id: "agent", role: "AGENT", companyId: "company" } as SessionUser;
  const current = { id: "current", companyId: "company", contactId: "contact", channelId: "channel",
    status: "PENDING", agentId: "agent", createdAt: new Date("2026-01-02T00:00:00Z") };
  const previous = { ...current, id: "previous", status: "RESOLVED", agentId: "other", createdAt: new Date("2026-01-01T00:00:00Z") };
  assert.equal(canAccessHistoricalConversation(session, current, previous), true);
  for (const patch of [{ companyId: "other" }, { contactId: "other" }, { channelId: "other" },
    { status: "PENDING" }, { id: "current" }, { createdAt: new Date("2026-01-03T00:00:00Z") }])
    assert.equal(canAccessHistoricalConversation(session, current, { ...previous, ...patch }), false);
  for (const patch of [{ agentId: "other" }, { agentId: null }, { channelId: null }, { status: "RESOLVED" }])
    assert.equal(canAccessHistoricalConversation(session, { ...current, ...patch }, previous), false);
});

test("historical reply keeps the original identity and rejects cross-tenant or transferred access", async () => {
  const session = { id: "agent", role: "AGENT", companyId: "company" } as SessionUser;
  const current = { id: "current", companyId: "company", contactId: "contact", channelId: "channel",
    status: "PENDING", agentId: "agent", createdAt: new Date("2026-01-02T00:00:00Z") };
  const previous = { ...current, id: "previous", status: "RESOLVED", agentId: "other", createdAt: new Date("2026-01-01T00:00:00Z"), contact: { companyId: "company" } };
  const tx = { message: { findFirst: async () => ({ id: "old-message", providerMessageId: "synthetic-provider", body: "Synthetic", type: "text", conversation: previous }) } } as unknown as Prisma.TransactionClient;
  const reply = await resolveHistoricalReply(tx, session, current, "old-message");
  assert.equal(reply.contextMessageId, "synthetic-provider");
  assert.equal(reply.fields.replyToMessageId, "old-message");
  await assert.rejects(resolveHistoricalReply(tx, session, { ...current, agentId: "other" }, "old-message"));
  await assert.rejects(resolveHistoricalReply(tx, session, { ...current, channelId: "other" }, "old-message"));
  await assert.rejects(resolveHistoricalReply(tx, { ...session, companyId: "other" }, current, "old-message"));
});
