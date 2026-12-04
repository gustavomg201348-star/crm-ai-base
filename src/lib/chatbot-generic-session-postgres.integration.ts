import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { type ChatbotDefinition } from "./chatbot-definition";
import { createIsolatedChatbotSessionStore } from "./chatbot-generic-session-store";
import { createCltSessionRuntime } from "./chatbot-clt-session-runtime";
import { createOutboundOperationService } from "./outbound-operation.service";
import { createReplySnapshot, replyContentDigest } from "./meta-reply-snapshot";
import { createConversationAuthorityService } from "./conversation-authority.service";
import { updateConversationStatus } from "./conversation-status.service";
import { type EngineScope } from "./chatbot-execution-engine";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_generic_chatbot_test");
assert.equal(url.search, "?schema=public");
const db = new PrismaClient(), peer = new PrismaClient();
const database = { db, provider: "postgresql" as const };
const store = createIsolatedChatbotSessionStore(database);
const restart = createIsolatedChatbotSessionStore({ ...database, db: peer });
after(async () => { await db.$disconnect(); await peer.$disconnect(); await (await import("./db")).prisma.$disconnect(); });

const graph: ChatbotDefinition = { schemaVersion: 1, entryStepId: "first", steps: [
  { id: "first", type: "TEXT", text: "First", next: "buttons" },
  { id: "buttons", type: "BUTTONS", text: "Pick", variable: "choice", options: [{ id: "go", title: "Go", next: "list" }] },
  { id: "list", type: "LIST", text: "Options", buttonText: "See", options: [{ id: "pick", title: "Pick", next: "capture" }] },
  { id: "capture", type: "INPUT", maxLength: 200, variable: "text", text: "Type", next: "check" },
  { id: "check", type: "CONDITION", variable: "text", branches: [{ equals: "human", next: "handoff" }], otherwise: "end" },
  { id: "handoff", type: "HANDOFF", queue: "DEFAULT" },
  { id: "end", type: "END" }
] };
async function fixture(provider = "sandbox", definition = graph) {
  const company = await db.company.create({ data: { name: "Synthetic generic test" } });
  const admin = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Fixture",
    email: randomUUID() + "@invalid.test", passwordHash: "not-a-login" } });
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider } });
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Fixture", phone: "5500000000000" } });
  const conversation = await db.conversation.create({ data: { channelId: channel.id, contactId: contact.id, aiPaused: false } });
  const flow = await db.chatbotFlow.create({ data: { companyId: company.id, name: "Fixture" } });
  const version = await db.chatbotFlowVersion.create({ data: { companyId: company.id, flowId: flow.id, number: 1,
    status: "PUBLISHED", publishedAt: new Date(), definition: JSON.stringify(definition) } });
  const scope: EngineScope = { companyId: company.id, channelId: channel.id, conversationId: conversation.id,
    contactId: contact.id, flowId: flow.id, flowVersionId: version.id, sessionId: randomUUID() };
  const authority = await db.$transaction(async tx => {
    const row = await tx.conversationAuthority.create({ data: { companyId: company.id, channelId: channel.id,
      conversationId: conversation.id, contactId: contact.id, state: "HUMAN_QUEUE" } });
    await tx.authorityEvent.create({ data: { companyId: company.id, channelId: channel.id, conversationId: conversation.id,
      authorityId: row.id, actorUserId: admin.id, logicalKey: randomUUID(), fingerprint: "a".repeat(64), reason: "SYNTHETIC_ONLY",
      kind: "INITIALIZE", fromGeneration: BigInt(0), toGeneration: BigInt(0), toState: "HUMAN_QUEUE" } });
    return row;
  });
  return { scope, admin, authority };
}
const start = () => ({ kind: "START", id: randomUUID(), occurredAt: new Date(Date.now() - 1000).toISOString() } as const);
const expiry = () => new Date(Date.now() + 600_000);
async function send(scope: EngineScope, id: string) {
  const claim = await restart.claimSynthetic(scope);
  assert(claim);
  return restart.finishSynthetic(scope, claim.operationId, claim.token, { status: "SENT", providerMessageId: "synthetic:" + id });
}
async function reply(scope: EngineScope, body: string, interactionType: "TEXT" | "INTERACTIVE_BUTTON" | "INTERACTIVE_LIST",
  optionId: string | null, context?: string | null, timestamp?: Date) {
  const current = await restart.recover(scope);
  assert(current.committed?.delivery);
  const messageType = interactionType === "TEXT" ? "text" : "interactive";
  const snapshot = createReplySnapshot({ ...scope, providerMessageId: randomUUID(), senderPhone: "5500000000000",
    contextProviderMessageId: context === undefined ? current.committed.delivery.providerMessageId : context,
    contentDigest: replyContentDigest({ body, type: messageType }),
    metadata: { interactionType, optionId, optionTitle: optionId, optionIdentity: optionId ? "PROVIDER_ID" : "NOT_APPLICABLE",
      sourceTimestamp: timestamp ?? new Date(Math.max(Date.now(), Date.parse(current.committed.deliveredAt!))),
      timestampRaw: null, limitations: [] } });
  return { kind: "META_REPLY" as const, snapshot, body, messageType };
}

test("restart, CAS, causal order and durable Meta correlation through all seven block types", async () => {
  for (const body of ["human", "close"]) {
    const { scope, authority } = await fixture();
    await store.create(scope, expiry());
    const event = start();
    const [a, b] = await Promise.all([store.submit(scope, 0, event), restart.submit(scope, 0, event)]);
    assert.equal(a.sequenceId, b.sequenceId);
    assert.notEqual(a.duplicate, b.duplicate);
    const claims = await Promise.all([store.claimSynthetic(scope), restart.claimSynthetic(scope)]);
    const claim = claims.find(item => item !== null)!;
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await restart.claimSynthetic(scope), null);
    const result = { status: "SENT", providerMessageId: "synthetic:first:" + scope.sessionId } as const;
    await restart.finishSynthetic(scope, claim.operationId, claim.token, result);
    await store.finishSynthetic(scope, claim.operationId, claim.token, result);
    const partial = await restart.recover(scope);
    assert.deepEqual(partial.sequenceStatus, ["SENT", "PREPARED"]);
    assert.equal(partial.semanticRevision, 0);
    assert.equal(partial.committed, null);
    const blocked = await db.outboundOperation.findFirstOrThrow({ where: { conversationId: scope.conversationId, status: "PREPARED" } });
    const commercial = createOutboundOperationService(database);
    await assert.rejects(commercial.reserve({ ...scope, operationId: blocked.id, expectedGeneration: authority.generation }), /OPERATION_NOT_FOUND/);
    await assert.rejects(commercial.authorizeDispatch({ ...scope, operationId: blocked.id, token: claim.token, expectedGeneration: authority.generation }), /OPERATION_NOT_FOUND/);
    await assert.rejects(commercial.recover({ ...scope, operationId: blocked.id }), /OPERATION_NOT_FOUND/);
    await send(scope, "buttons:" + scope.sessionId);
    const button = await reply(scope, "Go", "INTERACTIVE_BUTTON", "go");
    await store.submit(scope, 1, button);
    await send(scope, "list:" + scope.sessionId);
    assert.equal((await restart.submit(scope, 1, button)).duplicate, true);
    await assert.rejects(store.submit(scope, 2, await reply(scope, "Pick", "INTERACTIVE_LIST", "pick", "synthetic:old")), /PROMPT_CORRELATION_MISMATCH/);
    await assert.rejects(store.submit(scope, 2, await reply(scope, "Pick", "INTERACTIVE_LIST", "pick", undefined, new Date(0))), /STALE_PROMPT_REPLY/);
    await store.submit(scope, 2, await reply(scope, "Pick", "INTERACTIVE_LIST", "pick"));
    await send(scope, "capture:" + scope.sessionId);
    await restart.submit(scope, 3, await reply(scope, body, "TEXT", null, null));
    const done = await store.recover(scope);
    assert.equal(done.semanticRevision, 4);
    assert.equal(done.administrativeRevision, 0);
    assert.equal(done.status, "CLOSED");
    assert.equal(done.finalization?.kind, body === "human" ? "HANDOFF" : "END");
    assert.deepEqual(done.committed?.state.variables, { choice: "Go", text: body });
    assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { id: authority.id } })).state, "HUMAN_QUEUE");
    assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: scope.conversationId } })).status, "OPEN");
  }
});

test("UNKNOWN is durable, fenced against commercial recovery and explicitly reconciled as failure", async () => {
  const { scope, admin } = await fixture();
  await store.create(scope, expiry());
  await store.submit(scope, 0, start());
  const claim = await store.claimSynthetic(scope);
  assert(claim);
  await restart.finishSynthetic(scope, claim.operationId, claim.token, { status: "UNKNOWN" });
  assert.deepEqual((await restart.recover(scope)).sequenceStatus, ["UNKNOWN", "PREPARED"]);
  assert.equal(await restart.claimSynthetic(scope), null);
  await assert.rejects(store.reconcileUnknownAsFailed(scope, { operationId: claim.operationId, actorUserId: admin.id,
    executorTerminated: true, idempotencyKey: "incident", evidenceReference: "" }), /RECONCILIATION_EVIDENCE_REQUIRED/);
  const resolution = { operationId: claim.operationId, actorUserId: admin.id,
    executorTerminated: true as const, idempotencyKey: "incident", evidenceReference: "fixture:audit" };
  await restart.reconcileUnknownAsFailed(scope, resolution);
  await store.reconcileUnknownAsFailed(scope, resolution);
  await assert.rejects(store.reconcileUnknownAsFailed(scope, { ...resolution, evidenceReference: "different" }), /RECONCILIATION_CONFLICT/);
  const failed = await restart.recover(scope);
  assert.deepEqual(failed.sequenceStatus, ["FAILED", "PREPARED"]);
  assert.equal(failed.semanticRevision, 0);
  assert.equal(failed.finalization, null);
  assert.equal(await restart.claimSynthetic(scope), null);
  assert.equal(await db.authorityEvent.count({ where: { operationId: claim.operationId, kind: "RECONCILE_UNKNOWN" } }), 1);
});

test("administrative closure fences the old turn and prevents resumed commands", async () => {
  const { scope, admin } = await fixture();
  await store.create(scope, expiry());
  await store.submit(scope, 0, start());
  const claim = await store.claimSynthetic(scope);
  assert(claim);
  await updateConversationStatus(database, { companyId: scope.companyId, conversationId: scope.conversationId,
    actorUserId: admin.id, status: "RESOLVED" });
  await store.finishSynthetic(scope, claim.operationId, claim.token, { status: "SENT", providerMessageId: "synthetic:late" });
  const closed = await restart.recover(scope);
  assert.equal(closed.status, "CLOSED");
  assert.equal(closed.administrativeRevision, 1);
  assert.equal(closed.semanticRevision, 0);
  assert.equal(closed.finalization, null);
  assert.equal(await restart.claimSynthetic(scope), null);
  assert.equal(await db.outboundOperation.count({ where: { conversationId: scope.conversationId, status: "CANCELED" } }), 1);
});

test("CLT drain ignores generic rows, version and tenant pins hold, and old rows stay compatible", async () => {
  const { scope } = await fixture();
  await store.create(scope, expiry());
  await store.submit(scope, 0, start());
  let calls = 0;
  const clt = createCltSessionRuntime(database, async () => { calls++; throw Error("unexpected transport"); });
  await clt.drain(error => { throw error; });
  assert.equal(calls, 0);
  assert.deepEqual((await restart.recover(scope)).sequenceStatus, ["PREPARED", "PREPARED"]);
  await assert.rejects(store.recover({ ...scope, companyId: randomUUID() }), /SANDBOX_SCOPE_REQUIRED/);
  const next = await db.chatbotFlowVersion.create({ data: { companyId: scope.companyId, flowId: scope.flowId,
    number: 2, status: "PUBLISHED", publishedAt: new Date(), definition: JSON.stringify(graph) } });
  await assert.rejects(store.recover({ ...scope, flowVersionId: next.id }), /GENERIC_SESSION_NOT_FOUND/);
  await assert.rejects(db.chatbotSession.update({ where: { id: scope.sessionId }, data: { flowVersionId: next.id } }), /GENERIC_SESSION_BINDING_IMMUTABLE/);
  const legacy = await fixture("meta");
  await assert.rejects(store.create(legacy.scope, expiry()), /SANDBOX_SCOPE_REQUIRED/);
  const { sessionId, ...links } = legacy.scope;
  const legacyRow = await db.chatbotSession.create({ data: { ...links, id: sessionId, activeConversationId: links.conversationId,
    currentStepId: "first", expiresAt: expiry() } });
  assert.equal(legacyRow.runtimeAdapter, null);
  assert.equal(legacyRow.semanticRevision, null);
  await assert.rejects(db.outboundOperation.create({ data: { companyId: links.companyId, channelId: links.channelId,
    conversationId: links.conversationId, authorityId: legacy.authority.id, authorityGeneration: BigInt(0),
    origin: "CHATBOT_GENERIC", logicalKey: randomUUID(), fingerprint: "b".repeat(64), payload: "{}" } }), /GENERIC_OUTBOUND_SANDBOX_REQUIRED/);
});

test("finalization is durable only after the final command and explicit closure preserves prior revision", async () => {
  const { scope } = await fixture("sandbox", { schemaVersion: 1, entryStepId: "first", steps: [
    { id: "first", type: "TEXT", text: "First", next: "second" },
    { id: "second", type: "TEXT", text: "Second", next: "finish" },
    { id: "finish", type: "HANDOFF", queue: "DEFAULT" }
  ] });
  await store.create(scope, expiry());
  const turn = await store.submit(scope, 0, start());
  await send(scope, "final-first");
  assert.equal((await restart.recover(scope)).finalization, null);
  await send(scope, "final-last");
  const complete = await restart.recover(scope);
  assert.equal(complete.finalizationId, turn.sequenceId);
  assert.equal(complete.finalization?.kind, "HANDOFF");
  assert.equal(complete.semanticRevision, 1);
  assert.deepEqual(await store.recover(scope), complete);
  await assert.rejects(store.submit(scope, 1, start()), /SESSION_NOT_ELIGIBLE/);
});

test("an expired synthetic dispatch recovers UNKNOWN and a human assignment prevents a new claim", async () => {
  const { scope } = await fixture();
  await store.create(scope, expiry());
  await store.submit(scope, 0, start());
  const claim = await store.claimSynthetic(scope);
  assert(claim);
  await db.outboundOperation.update({ where: { id: claim.operationId }, data: { dispatchDeadline: new Date(0) } });
  assert.deepEqual((await restart.recover(scope)).sequenceStatus, ["UNKNOWN", "PREPARED"]);
  await assert.rejects(store.finishSynthetic(scope, claim.operationId, claim.token, { status: "SENT", providerMessageId: "synthetic:expired" }),
    /COMMAND_RECEIPT_CONFLICT/);

  const human = await fixture();
  await store.create(human.scope, expiry());
  await store.submit(human.scope, 0, start());
  await db.conversation.update({ where: { id: human.scope.conversationId }, data: { agentId: human.admin.id } });
  assert.equal(await restart.claimSynthetic(human.scope), null);
  const closed = await restart.recover(human.scope);
  assert.equal(closed.administrativeRevision, 1);
  assert.equal(closed.semanticRevision, 0);
  assert.equal(closed.status, "CLOSED");

  const released = await fixture();
  await store.create(released.scope, expiry());
  await store.submit(released.scope, 0, start());
  const held = await store.claimSynthetic(released.scope);
  assert(held);
  const authorities = createConversationAuthorityService(database);
  const actorUserId = released.admin.id;
  await authorities.transition({ ...released.scope, actorUserId, ownerUserId: actorUserId,
    expectedGeneration: BigInt(0), state: "HUMAN", logicalKey: randomUUID(), reason: "TEST_TAKEOVER" });
  await authorities.transition({ ...released.scope, actorUserId, expectedGeneration: BigInt(1),
    state: "HUMAN_QUEUE", logicalKey: randomUUID(), reason: "TEST_RELEASE" });
  await store.finishSynthetic(released.scope, held.operationId, held.token, { status: "SENT", providerMessageId: "synthetic:released" });
  assert.equal((await restart.recover(released.scope)).semanticRevision, 0);
  assert.equal((await restart.recover(released.scope)).status, "CLOSED");
});
