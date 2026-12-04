import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { createIsolatedChatbotSessionStore } from "./chatbot-generic-session-store";

const databaseUrl = process.env.DATABASE_URL ?? "";
assert(databaseUrl.startsWith("file:"));
const file = resolve(databaseUrl.slice(5));
assert.equal(dirname(file).toLowerCase(), resolve(tmpdir()).toLowerCase());
assert(/^qevora-generic-chatbot-.*\.db$/.test(basename(file)));
const db = new PrismaClient();
after(() => db.$disconnect());

test("SQLite stores isolated receipts and retains legacy columns and binding guards", async () => {
  const sql = await readFile("prisma/sqlite/chatbot-generic-guards.sql", "utf8");
  for (const trigger of sql.trim().split(/\r?\n-- statement\r?\n/)) await db.$executeRawUnsafe(trigger);
  const company = await db.company.create({ data: { name: "Synthetic" } });
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Sandbox", provider: "sandbox" } });
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5500000000000" } });
  const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, status: "OPEN", aiPaused: false } });
  const flow = await db.chatbotFlow.create({ data: { companyId: company.id, name: "Synthetic" } });
  const version = await db.chatbotFlowVersion.create({ data: { companyId: company.id, flowId: flow.id, number: 1,
    status: "PUBLISHED", publishedAt: new Date(), definition: JSON.stringify({ schemaVersion: 1, entryStepId: "begin", steps: [
      { id: "begin", type: "TEXT", text: "Synthetic", next: "finish" }, { id: "finish", type: "END" }
    ] }) } });
  const ledger = { companyId: company.id, channelId: channel.id, conversationId: conversation.id };
  await db.conversationAuthority.create({ data: { ...ledger, contactId: contact.id, state: "HUMAN_QUEUE" } });
  const links = { ...ledger, contactId: contact.id, flowId: flow.id, flowVersionId: version.id };
  const legacy = await db.chatbotSession.create({ data: { ...links, currentStepId: "begin", status: "CLOSED",
    endedAt: new Date(), expiresAt: new Date() } });
  assert.equal(legacy.runtimeAdapter, null);
  assert.equal(legacy.semanticRevision, null);
  const scope = { ...links, sessionId: randomUUID() };
  const store = createIsolatedChatbotSessionStore({ db, provider: "sqlite" });
  await store.create(scope, new Date(Date.now() + 300000));
  await assert.rejects(db.chatbotSession.update({ where: { id: scope.sessionId }, data: { runtimeActorId: "forbidden" } }));
  await assert.rejects(db.chatbotFlowVersion.update({ where: { id: version.id }, data: { definition: "{}" } }));
  await store.submit(scope, 0, { kind: "START", id: "one", occurredAt: new Date().toISOString() });
  const claim = await store.claimSynthetic(scope);
  assert(claim);
  await store.finishSynthetic(scope, claim.operationId, claim.token, { status: "SENT", providerMessageId: "synthetic:sqlite" });
  await assert.rejects(db.outboundOperation.update({ where: { id: claim.operationId }, data: { status: "FAILED" } }));
  const recovered = await createIsolatedChatbotSessionStore({ db, provider: "sqlite" }).recover(scope);
  assert.equal(recovered.status, "CLOSED");
  assert.equal(recovered.semanticRevision, 1);
  assert.equal(recovered.administrativeRevision, 0);
  assert.equal(recovered.finalization?.kind, "END");
  assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: legacy.id } })).revision, 0);
});
