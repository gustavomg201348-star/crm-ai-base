import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { after, before, test } from "node:test";
import { PrismaClient, type Prisma } from "@prisma/client";
import { createIsolatedChatbotSessionStore } from "./chatbot-generic-session-store";
import { createSandboxReceiptVerifier, type SandboxReceipt } from "./chatbot-sandbox-receipt";
import { createConversationAuthorityService } from "./conversation-authority.service";
import { setCltCompanyEnabled } from "./chatbot-clt-company-control";
import { conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { authorityStorage } from "./conversation-authority-storage";
import type { EngineScope } from "./chatbot-execution-engine";

const url = process.env.DATABASE_URL ?? "";
const provider: "sqlite" | "postgresql" = url.startsWith("file:") ? "sqlite" : "postgresql";
if (provider === "sqlite") {
  const file = resolve(url.slice(5));
  assert.equal(dirname(file).toLowerCase(), resolve(tmpdir()).toLowerCase());
  assert(/^qevora-generic-chatbot-.*\.db$/.test(basename(file)));
} else {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, "127.0.0.1");
  assert.equal(parsed.pathname, "/qevora_generic_authority_test");
  assert.equal(parsed.search, "?schema=public");
}
const db = new PrismaClient(), peer = new PrismaClient(), database = { db, provider };
const secret = Buffer.alloc(32, 75), verifier = createSandboxReceiptVerifier(secret);
before(async () => {
  if (provider === "sqlite") for (const file of ["conversation-authority-guards.sql", "chatbot-generic-guards.sql"]) {
    const sql = await readFile("prisma/sqlite/" + file, "utf8");
    for (const statement of sql.trim().split(/\r?\n-- statement\r?\n/)) await db.$executeRawUnsafe(statement);
  }
});
after(async () => { await db.$disconnect(); await peer.$disconnect(); });

async function fixture(terminal: "END" | "HANDOFF" = "END", channelProvider = "sandbox") {
  const company = await db.company.create({ data: { name: "Synthetic sandbox authority", cltChatbotEnabled: true } });
  const actor = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Fixture",
    email: randomUUID() + "@invalid.test", passwordHash: "not-a-login" } });
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider: channelProvider } });
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Fixture", phone: "5500000000000" } });
  const conversation = await db.conversation.create({ data: { channelId: channel.id, contactId: contact.id, status: "OPEN", aiPaused: false } });
  const flow = await db.chatbotFlow.create({ data: { companyId: company.id, name: "Fixture" } });
  const definition = { schemaVersion: 1, entryStepId: "first", steps: [
    { id: "first", type: "TEXT", text: "Synthetic one", next: "second" },
    { id: "second", type: "TEXT", text: "Synthetic two", next: "end" },
    terminal === "END" ? { id: "end", type: "END" } : { id: "end", type: "HANDOFF", queue: "DEFAULT" }
  ] };
  const version = await db.chatbotFlowVersion.create({ data: { companyId: company.id, flowId: flow.id, number: 1,
    status: "PUBLISHED", publishedAt: new Date(), definition: JSON.stringify(definition) } });
  const scope: EngineScope = { companyId: company.id, channelId: channel.id, conversationId: conversation.id,
    contactId: contact.id, flowId: flow.id, flowVersionId: version.id, sessionId: randomUUID() };
  const options = { actorUserId: actor.id, receipts: verifier };
  const store = createIsolatedChatbotSessionStore(database, options);
  const other = createIsolatedChatbotSessionStore({ db: peer, provider }, options);
  if (channelProvider === "sandbox") await store.initialize(scope);
  return { scope, actor, store, other, channel, version, company };
}
const expiry = () => new Date(Date.now() + 600000);
const start = () => ({ kind: "START" as const, id: randomUUID(), occurredAt: new Date().toISOString() });
async function begin(f: Awaited<ReturnType<typeof fixture>>) {
  await f.store.create(f.scope, expiry());
  await f.store.submit(f.scope, 0, start());
}
async function signed(scope: EngineScope, operationId: string, token: string, overrides: Partial<SandboxReceipt> = {}) {
  const op = await db.outboundOperation.findUniqueOrThrow({ where: { id: operationId } });
  const envelope = JSON.parse(op.payload) as { command: { sequenceId: string } };
  const receipt = { issuer: "SANDBOX_TEST_ADAPTER_V1", evidenceId: randomUUID(), ...scope,
    operationId, sequenceId: envelope.command.sequenceId, logicalKey: op.logicalKey, payloadFingerprint: op.fingerprint,
    generation: op.authorityGeneration.toString(), token, observedAt: new Date().toISOString(),
    status: "SENT", providerMessageId: "synthetic:" + operationId, ...overrides };
  // The wire contract deliberately excludes graph/contact fields.
  const { contactId: _contact, flowId: _flow, flowVersionId: _version, ...wire } = receipt;
  void _contact; void _flow; void _version;
  const raw = JSON.stringify(wire);
  return verifier.authenticate(raw, createHmac("sha256", secret).update(raw).digest("hex"));
}
async function send(f: Awaited<ReturnType<typeof fixture>>) {
  const claim = await f.store.reserve(f.scope); assert(claim);
  await f.other.authorize(f.scope, claim.operationId, claim.token);
  const proof = await signed(f.scope, claim.operationId, claim.token);
  assert.equal(await f.store.finish(f.scope, proof), "SENT");
  assert.equal(await f.other.finish(f.scope, proof), "SENT");
  return claim;
}

test("sandbox admission uses real ADMIN, no campaign/actor, generation and exclusive session", async () => {
  const f = await fixture(); await f.store.create(f.scope, expiry());
  const authority = await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } });
  const session = await db.chatbotSession.findUniqueOrThrow({ where: { id: f.scope.sessionId } });
  assert.equal(authority.state, "CHATBOT"); assert.equal(authority.generation, BigInt(1));
  assert.equal(session.runtimeActorId, null); assert.equal(session.campaignId, null); assert.equal(session.semanticRevision, 0);
  await assert.rejects(f.store.create({ ...f.scope, sessionId: randomUUID() }, expiry()));
  const old = createIsolatedChatbotSessionStore(database);
  await assert.rejects(old.recover(f.scope), /SESSION_PROTOCOL_MISMATCH/);
  assert.throws(() => f.store.claimSynthetic(f.scope), /AUTHENTICATED_DISPATCH_REQUIRED/);
});
for (const terminal of ["END", "HANDOFF"] as const) test(terminal + " is transactional, idempotent, keeps status and unassigned human queue", async () => {
  const f = await fixture(terminal); await begin(f);
  await send(f);
  assert.equal((await f.store.recover(f.scope)).semanticRevision, 0);
  await send(f);
  const state = await f.store.recover(f.scope), replay = await f.other.recover(f.scope);
  assert.equal(state.status, "CLOSED"); assert.equal(state.finalization?.kind, terminal); assert.deepEqual(state, replay);
  const conversation = await db.conversation.findUniqueOrThrow({ where: { id: f.scope.conversationId } });
  const authority = await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } });
  assert.equal(conversation.status, "OPEN"); assert.equal(conversation.agentId, null); assert.equal(conversation.aiPaused, true);
  assert.equal(authority.state, "HUMAN_QUEUE"); assert.equal(authority.ownerUserId, null); assert.equal(authority.generation, BigInt(2));
  assert.equal(await db.authorityEvent.count({ where: { authorityId: authority.id, kind: "TRANSITION" } }), 2);
});
test("human takeover revokes reservations and stale generation, never continues old session", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim);
  await createConversationAuthorityService(database).transition({ ...f.scope, actorUserId: f.actor.id, logicalKey: randomUUID(),
    reason: "HUMAN_TAKEOVER", expectedGeneration: BigInt(1), state: "HUMAN", ownerUserId: f.actor.id });
  await assert.rejects(f.store.authorize(f.scope, claim.operationId, claim.token));
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } })).status, "CANCELED");
  assert.equal((await f.store.recover(f.scope)).status, "CLOSED");
});
test("dispatch already initiated survives human takeover, late receipt is ledger-only", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim);
  await f.store.authorize(f.scope, claim.operationId, claim.token);
  await createConversationAuthorityService(database).transition({ ...f.scope, actorUserId: f.actor.id, logicalKey: randomUUID(),
    reason: "HUMAN_TAKEOVER", expectedGeneration: BigInt(1), state: "HUMAN", ownerUserId: f.actor.id });
  await f.other.finish(f.scope, await signed(f.scope, claim.operationId, claim.token));
  const state = await f.store.recover(f.scope);
  assert.equal(state.semanticRevision, 0); assert.equal(state.committed, null);
  assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } })).state, "HUMAN");
});
test("global disable cancels only future commands, re-enable never revives session", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim);
  await setCltCompanyEnabled(database, { companyId: f.scope.companyId, actorUserId: f.actor.id, enabled: false });
  await assert.rejects(f.store.authorize(f.scope, claim.operationId, claim.token));
  await setCltCompanyEnabled(database, { companyId: f.scope.companyId, actorUserId: f.actor.id, enabled: true });
  assert.equal((await f.store.recover(f.scope)).status, "CLOSED");
  await assert.rejects(f.store.reserve(f.scope));
});
test("UNKNOWN retains slot; authenticated evidence resolves once without resend", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim);
  await f.store.authorize(f.scope, claim.operationId, claim.token);
  const proof = await signed(f.scope, claim.operationId, claim.token);
  await db.outboundOperation.update({ where: { id: claim.operationId }, data: { dispatchDeadline: new Date(Date.now() - 1000) } });
  await f.store.recover(f.scope);
  const unknown = await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } });
  assert.equal(unknown.status, "UNKNOWN"); assert(unknown.activeSlot);
  assert.equal(await f.store.reserve(f.scope), null);
  await assert.rejects(f.store.finish(f.scope, proof));
  const reconciliation = { idempotencyKey: "authenticated-one", executorTerminated: true as const };
  assert.equal(await f.store.finish(f.scope, proof, reconciliation), "SENT");
  assert.equal(await f.other.finish(f.scope, proof, reconciliation), "SENT");
  assert.equal(await db.authorityEvent.count({ where: { operationId: claim.operationId, kind: "RECONCILE_UNKNOWN" } }), 1);
  assert.equal((await f.store.recover(f.scope)).semanticRevision, 0);
  await send(f);
  assert.equal((await f.store.recover(f.scope)).status, "CLOSED");
});
test("forged capabilities, foreign verifier, invalid signature, token and scope fail closed", async () => {
  const f = await fixture(); await begin(f); const claim = await f.store.reserve(f.scope); assert(claim);
  await f.store.authorize(f.scope, claim.operationId, claim.token);
  assert.throws(() => verifier.authenticate("{}", "0".repeat(64)), /INVALID_RECEIPT_SIGNATURE/);
  assert.throws(() => f.store.finish(f.scope, { evidenceId: "forged" }), /AUTHENTICATED_SANDBOX_RECEIPT_REQUIRED/);
  const proof = await signed(f.scope, claim.operationId, claim.token);
  assert.throws(() => createSandboxReceiptVerifier(secret).read(proof), /AUTHENTICATED_SANDBOX_RECEIPT_REQUIRED/);
  for (const overrides of [{ companyId: randomUUID() }, { token: "wrong" }, { generation: "2" }, { payloadFingerprint: "0".repeat(64) }]) {
    await assert.rejects(f.store.finish(f.scope, await signed(f.scope, claim.operationId, claim.token, overrides)));
  }
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } })).status, "DISPATCHING");
});
test("commercial channel, expired scope, invalid version, cross-company and non-ADMIN reject admission", async () => {
  const commercial = await fixture("END", "meta"); await assert.rejects(commercial.store.initialize(commercial.scope));
  const f = await fixture();
  await assert.rejects(f.store.create(f.scope, new Date(0)));
  await assert.rejects(f.store.create({ ...f.scope, companyId: randomUUID() }, expiry()));
  const draft = await db.chatbotFlowVersion.create({ data: { companyId: f.scope.companyId, flowId: f.scope.flowId,
    number: 2, status: "DRAFT", definition: f.version.definition } });
  await assert.rejects(f.store.create({ ...f.scope, flowVersionId: draft.id }, expiry()));
  await db.user.update({ where: { id: f.actor.id }, data: { role: "SUPERVISOR" } });
  await assert.rejects(f.store.create(f.scope, expiry()));
});
test("provider cannot change after generic binding, including terminal sessions", async () => {
  const f = await fixture(); await f.store.create(f.scope, expiry());
  await assert.rejects(db.channel.update({ where: { id: f.channel.id }, data: { provider: "meta" } }));
  await f.store.close(f.scope, 0);
  await assert.rejects(db.channel.update({ where: { id: f.channel.id }, data: { provider: "meta" } }));
});
test("parallel clients reserve once and human priority fences subsequent authorization", async () => {
  const f = await fixture(); await begin(f);
  const results = await Promise.allSettled([f.store.reserve(f.scope), f.other.reserve(f.scope)]);
  const claims = results.flatMap(row => row.status === "fulfilled" && row.value ? [row.value] : []);
  assert.equal(claims.length, 1);
  const claim = claims[0];
  await createConversationAuthorityService(database).transition({ ...f.scope, actorUserId: f.actor.id, logicalKey: randomUUID(),
    reason: "HUMAN_TAKEOVER", expectedGeneration: BigInt(1), state: "HUMAN", ownerUserId: f.actor.id });
  await assert.rejects(f.other.authorize(f.scope, claim.operationId, claim.token));
});
test("reservation expiry cancels without sending; expiration closes and releases generation", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim);
  await db.outboundOperation.update({ where: { id: claim.operationId }, data: { leaseUntil: new Date(0) } });
  await assert.rejects(f.store.authorize(f.scope, claim.operationId, claim.token));
  await f.store.recover(f.scope);
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } })).status, "CANCELED");
  await db.chatbotSession.update({ where: { id: f.scope.sessionId }, data: { expiresAt: new Date(0) } });
  assert.equal((await f.store.recover(f.scope)).status, "EXPIRED");
  assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } })).state, "HUMAN_QUEUE");
});
test("shutdown retains DISPATCHING/UNKNOWN; receipts after re-enable cannot commit old turn", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim); await f.store.authorize(f.scope, claim.operationId, claim.token);
  await db.outboundOperation.update({ where: { id: claim.operationId }, data: { dispatchDeadline: new Date(0) } });
  await setCltCompanyEnabled(database, { companyId: f.scope.companyId, actorUserId: f.actor.id, enabled: false });
  await f.store.recover(f.scope);
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } })).status, "UNKNOWN");
  await setCltCompanyEnabled(database, { companyId: f.scope.companyId, actorUserId: f.actor.id, enabled: true });
  await f.store.finish(f.scope, await signed(f.scope, claim.operationId, claim.token), { executorTerminated: true, idempotencyKey: "late" });
  assert.equal((await f.store.recover(f.scope)).semanticRevision, 0);
  assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } })).state, "HUMAN_QUEUE");
});
test("closed conversation blocks reservation and reopening cannot reactivate old session", async () => {
  const f = await fixture(); await begin(f);
  await db.conversation.update({ where: { id: f.scope.conversationId }, data: { status: "RESOLVED" } });
  await assert.rejects(f.store.reserve(f.scope));
  await f.store.recover(f.scope);
  await db.conversation.update({ where: { id: f.scope.conversationId }, data: { status: "OPEN", aiPaused: false } });
  await assert.rejects(f.store.reserve(f.scope));
  assert.equal((await f.store.recover(f.scope)).status, "CLOSED");
});
test("internal generic admission cannot skip global gate, actor, scope or active session checks", async () => {
  const f = await fixture();
  await createIsolatedChatbotSessionStore(database).create(f.scope, expiry());
  const core = conversationAuthorityTransactionCore(database), storage = authorityStorage(database);
  const input = { ...f.scope, actorUserId: f.actor.id, logicalKey: randomUUID(), reason: "GENERIC_ADMISSION", expectedGeneration: BigInt(0) };
  await setCltCompanyEnabled(database, { companyId: f.scope.companyId, actorUserId: f.actor.id, enabled: false });
  await assert.rejects(storage.transaction(core.admitSandboxChatbot(input)));
  await setCltCompanyEnabled(database, { companyId: f.scope.companyId, actorUserId: f.actor.id, enabled: true });
  // Disable closed the previous session. A caller cannot resurrect it by replaying admission.
  await assert.rejects(storage.transaction(core.admitSandboxChatbot(input)));
  assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } })).generation, BigInt(0));
});
test("session bindings reject unknown adapters, fabricated actor/campaign and semantic revision", async () => {
  const f = await fixture(); await f.store.create(f.scope, expiry());
  for (const data of [{ runtimeAdapter: "UNKNOWN" }, { runtimeActorId: f.actor.id }, { semanticRevision: -1 }, { channelId: randomUUID() }]) {
    await assert.rejects(db.chatbotSession.update({ where: { id: f.scope.sessionId }, data }));
  }
  await assert.rejects(createConversationAuthorityService(database).transition({ ...f.scope, actorUserId: f.actor.id,
    logicalKey: randomUUID(), reason: "INVALID_TRANSITION", expectedGeneration: BigInt(1), state: "AI" }));
  await assert.rejects(createConversationAuthorityService(database).transition({ ...f.scope, actorUserId: f.actor.id,
    logicalKey: randomUUID(), reason: "STALE_GENERATION", expectedGeneration: BigInt(0), state: "HUMAN", ownerUserId: f.actor.id }));
});
test("concurrent provider change cannot leave generic authority on a commercial channel", async () => {
  const f = await fixture();
  const results = await Promise.allSettled([f.store.create(f.scope, expiry()),
    peer.channel.update({ where: { id: f.channel.id }, data: { provider: "meta" } })]);
  assert(results.some(result => result.status === "rejected"));
  const channel = await db.channel.findUniqueOrThrow({ where: { id: f.channel.id } });
  const session = await db.chatbotSession.findUnique({ where: { id: f.scope.sessionId } });
  assert(!session || channel.provider === "sandbox");
  const authority = await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } });
  assert(authority.state !== "CHATBOT" || channel.provider === "sandbox");
});
test("concurrent human transition and authorization serialize; no authorization survives a prior takeover", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim);
  const results = await Promise.allSettled([
    f.store.authorize(f.scope, claim.operationId, claim.token),
    createConversationAuthorityService({ db: peer, provider }).transition({ ...f.scope, actorUserId: f.actor.id,
      logicalKey: randomUUID(), reason: "HUMAN_TAKEOVER", expectedGeneration: BigInt(1), state: "HUMAN", ownerUserId: f.actor.id })
  ]);
  assert.equal(results[1].status, "fulfilled");
  const op = await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } });
  assert(["CANCELED", "DISPATCHING"].includes(op.status));
  if (results[0].status === "fulfilled") assert.equal(op.status, "DISPATCHING");
  await assert.rejects(f.other.authorize(f.scope, claim.operationId, claim.token));
});
test("authenticated FAILED clears the slot but never commits or retries the causal sequence", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim); await f.store.authorize(f.scope, claim.operationId, claim.token);
  const evidence = await signed(f.scope, claim.operationId, claim.token, { status: "FAILED", providerMessageId: null });
  assert.equal(await f.store.finish(f.scope, evidence), "FAILED");
  assert.equal(await f.other.finish(f.scope, evidence), "FAILED");
  assert.equal(await f.store.reserve(f.scope), null);
  assert.equal((await f.store.recover(f.scope)).semanticRevision, 0);
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } })).activeSlot, null);
});
test("database admission guard independently rejects expired and terminal generic sessions", async () => {
  for (const terminal of [false, true]) {
    const f = await fixture();
    await createIsolatedChatbotSessionStore(database).create(f.scope, expiry());
    await db.chatbotSession.update({ where: { id: f.scope.sessionId }, data: terminal ?
      { status: "CLOSED", activeConversationId: null, endedAt: new Date(), closureReason: "CANCELED" } : { expiresAt: new Date(0) } });
    await assert.rejects(db.conversationAuthority.updateMany({ where: { conversationId: f.scope.conversationId },
      data: { state: "CHATBOT", generation: BigInt(1) } }));
    assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.scope.conversationId } })).state, "HUMAN_QUEUE");
  }
});
test("a lease expiring during version validation never becomes DISPATCHING", async () => {
  const f = await fixture(); await begin(f);
  const claim = await f.store.reserve(f.scope); assert(claim);
  await db.outboundOperation.update({ where: { id: claim.operationId }, data: { leaseUntil: new Date(Date.now() + 300) } });
  const delayed = new Proxy(db, { get(target, key, receiver) {
    if (key !== "$transaction") return Reflect.get(target, key, receiver);
    return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options: Parameters<typeof db.$transaction>[1]) =>
      target.$transaction(tx => callback(new Proxy(tx, { get(current, property, currentReceiver) {
        if (property !== "chatbotFlowVersion") return Reflect.get(current, property, currentReceiver);
        return new Proxy(current.chatbotFlowVersion, { get(versions, method, versionReceiver) {
          if (method !== "findFirst") return Reflect.get(versions, method, versionReceiver);
          return async (query: Prisma.ChatbotFlowVersionFindFirstArgs) => {
            const row = await versions.findFirst(query);
            await new Promise(resolve => setTimeout(resolve, 600));
            return row;
          };
        } });
      } })), options);
  } });
  const slow = createIsolatedChatbotSessionStore({ db: delayed, provider }, { actorUserId: f.actor.id, receipts: verifier });
  await assert.rejects(slow.authorize(f.scope, claim.operationId, claim.token), /COMMAND_AUTHORIZATION_DENIED/);
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: claim.operationId } })).status, "RESERVED");
});
