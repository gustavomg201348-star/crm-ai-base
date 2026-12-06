import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { createControlledChatbotSandbox } from "./chatbot-controlled-sandbox";
import { createConversationAuthorityService } from "./conversation-authority.service";
import { updateConversationStatus } from "./conversation-status.service";
import { setCltCompanyEnabled } from "./chatbot-clt-company-control";
import type { ChatbotDefinition } from "./chatbot-definition";
import type { EngineScope } from "./chatbot-execution-engine";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_generic_authority_test");
assert.equal(url.search, "?schema=public");
const db = new PrismaClient(), peer = new PrismaClient();
after(async () => { await db.$disconnect(); await peer.$disconnect(); await (await import("./db")).prisma.$disconnect(); });
const database = { db, provider: "postgresql" as const };
const synthetic = () => "synthetic:" + randomUUID();
const expiry = () => new Date(Date.now() + 300000);
const graph: ChatbotDefinition = { schemaVersion: 1, entryStepId: "one", steps: [
  { type: "TEXT", id: "one", text: "Olá", next: "two" },
  { type: "TEXT", id: "two", text: "Como podemos ajudar?", next: "button" },
  { type: "BUTTONS", id: "button", text: "Abra o menu", options: [{ id: "menu", title: "Menu", next: "list" }] },
  { type: "LIST", id: "list", text: "Opções", buttonText: "Abrir", options: [{ id: "contact", title: "Contato", next: "input" }] },
  { type: "INPUT", id: "input", text: "Informe a preferência", variable: "preference", maxLength: 100, next: "check" },
  { type: "CONDITION", id: "check", variable: "preference", branches: [{ equals: "humano", next: "handoff" }], otherwise: "end" },
  { type: "HANDOFF", id: "handoff", queue: "DEFAULT" }, { type: "END", id: "end" }
] };
const cltFixture: ChatbotDefinition = { schemaVersion: 1, entryStepId: "proposal", steps: [
  { type: "BUTTONS", id: "proposal", text: "Recebeu outra proposta?", options: [
    { id: "yes", title: "Sim", next: "competitor" }, { id: "no", title: "Não", next: "desired" }
  ] },
  { type: "INPUT", id: "competitor", text: "Qual a melhor proposta?", variable: "offer", maxLength: 100, next: "handoff" },
  { type: "INPUT", id: "desired", text: "Qual o valor desejado?", variable: "amount", maxLength: 100, next: "handoff" },
  { type: "HANDOFF", id: "handoff", queue: "DEFAULT" }
] };

async function fixture(definition = graph, provider = "sandbox") {
  const company = await db.company.create({ data: { name: "Synthetic controlled integration", cltChatbotEnabled: true } });
  const actor = await db.user.create({ data: { companyId: company.id, name: "Synthetic ADMIN", role: "ADMIN",
    email: randomUUID() + "@invalid.test", passwordHash: "fixture-only" } });
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider } });
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5500000000000" } });
  const conversation = await db.conversation.create({ data: { channelId: channel.id, contactId: contact.id, aiPaused: false, status: "OPEN" } });
  const flow = await db.chatbotFlow.create({ data: { companyId: company.id, name: "Synthetic flow" } });
  const version = await db.chatbotFlowVersion.create({ data: { companyId: company.id, flowId: flow.id, number: 1,
    status: "PUBLISHED", publishedAt: new Date(), definition: JSON.stringify(definition) } });
  const scope: EngineScope = { companyId: company.id, channelId: channel.id, conversationId: conversation.id,
    contactId: contact.id, flowId: flow.id, flowVersionId: version.id, sessionId: randomUUID() };
  const options = { actorUserId: actor.id, receiptSecret: Buffer.alloc(32, 75) };
  const sandbox = createControlledChatbotSandbox(database, options);
  const restart = createControlledChatbotSandbox({ ...database, db: peer }, options);
  return { sandbox, restart, actor, scope };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function begin(f: Fixture) {
  await f.sandbox.initialize(f.scope);
  await f.sandbox.admit(f.scope, expiry());
  const event = { id: synthetic(), time: new Date() };
  const start = await f.restart.start(f.scope, event.id, event.time);
  assert.equal((await f.sandbox.start(f.scope, event.id, event.time)).sequenceId, start.sequenceId);
}
async function prompt(f: Fixture) {
  const observed = await f.restart.recover(f.scope);
  assert(observed.committed?.delivery && observed.semanticRevision !== null);
  return { revision: observed.semanticRevision, contextProviderMessageId: observed.committed.delivery.providerMessageId,
    occurredAt: new Date(Math.max(Date.now(), Date.parse(observed.committed.deliveredAt!))), id: synthetic() };
}
async function assertTerminal(f: Fixture, kind: "HANDOFF" | "END") {
  const state = await f.restart.recover(f.scope);
  assert.equal(state.finalization?.kind, kind);
  assert.deepEqual(await f.sandbox.recover(f.scope), state);
  assert.equal(state.status, "CLOSED");
  const c = await db.conversation.findUniqueOrThrow({ where: { id: f.scope.conversationId } });
  const authority = await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: c.id } });
  assert.equal(c.status, "OPEN"); assert.equal(c.agentId, null); assert.equal(c.aiPaused, true);
  assert.equal(authority.state, "HUMAN_QUEUE"); assert.equal(authority.generation, BigInt(2));
  assert.equal(await db.message.count({ where: { conversationId: c.id } }), 0);
  return state;
}

for (const value of ["humano", "fim"]) test("menu, multiple commands, all seven blocks: " + value, async () => {
  const f = await fixture();
  await begin(f);
  const kinds = ["TEXT", "TEXT", "BUTTONS"] as const;
  for (let index = 0; index < kinds.length; index++) {
    assert.equal((await f.restart.recover(f.scope)).semanticRevision, 0);
    const dispatched = await f.sandbox.dispatchNext(f.scope);
    assert.equal(dispatched?.command.position, index);
    assert.equal(dispatched?.command.payload.type, kinds[index]);
  }
  const buttons = await prompt(f);
  const r = { ...buttons, kind: "BUTTON" as const, optionId: "menu", title: "Menu" };
  const first = await f.sandbox.receive(f.scope, buttons.revision, r);
  assert.equal((await f.restart.receive(f.scope, buttons.revision, r)).sequenceId, first.sequenceId);
  assert.equal((await f.restart.dispatchNext(f.scope))?.command.payload.type, "LIST");
  const list = await prompt(f);
  const choice = { ...list, kind: "LIST" as const, optionId: "contact", title: "Contato" };
  await assert.rejects(f.sandbox.receive(f.scope, list.revision, { ...choice, contextProviderMessageId: buttons.contextProviderMessageId }), /PROMPT_CORRELATION_MISMATCH/);
  await assert.rejects(f.sandbox.receive(f.scope, list.revision - 1, choice), /REVISION_CONFLICT/);
  await assert.rejects(f.sandbox.receive(f.scope, list.revision, { ...choice, occurredAt: new Date(0) }), /STALE_PROMPT_REPLY/);
  await f.sandbox.receive(f.scope, list.revision, choice);
  assert.equal((await f.restart.dispatchNext(f.scope))?.command.payload.type, "INPUT");
  const input = await prompt(f);
  await f.sandbox.receive(f.scope, input.revision, { ...input, kind: "TEXT", text: value, contextProviderMessageId: null });
  const done = await assertTerminal(f, value === "humano" ? "HANDOFF" : "END");
  assert.deepEqual(done.committed?.state.variables, { preference: value });
});

for (const id of ["yes", "no"]) test("synthetic CLT proposal branch: " + id, async () => {
  const f = await fixture(cltFixture); await begin(f);
  await f.sandbox.dispatchNext(f.scope);
  const buttons = await prompt(f);
  await f.restart.receive(f.scope, buttons.revision, { ...buttons, kind: "BUTTON", optionId: id, title: id === "yes" ? "Sim" : "Não" });
  assert.equal((await f.sandbox.dispatchNext(f.scope))?.command.payload.id, id === "yes" ? "competitor" : "desired");
  const input = await prompt(f);
  await f.restart.receive(f.scope, input.revision, { ...input, kind: "TEXT", text: "5000" });
  const done = await assertTerminal(f, "HANDOFF");
  assert.deepEqual(done.committed?.state.variables, id === "yes" ? { offer: "5000" } : { amount: "5000" });
});

test("restart, exclusive reservation, lost callback, authenticated reconciliation and partial recovery", async () => {
  const f = await fixture(); await begin(f);
  const contenders = await Promise.all([f.sandbox.reserveNext(f.scope), f.restart.reserveNext(f.scope)]);
  assert.equal(contenders.filter(Boolean).length, 1);
  const reserved = contenders.find(Boolean)!;
  await assert.rejects(f.restart.authorizeAndSimulate(f.scope, { ...reserved, token: randomUUID() }), /COMMAND_AUTHORIZATION_DENIED/);
  const delivery = await f.restart.authorizeAndSimulate(f.scope, reserved);
  await assert.rejects(f.sandbox.authorizeAndSimulate(f.scope, reserved), /COMMAND_AUTHORIZATION_DENIED/);
  await assert.rejects(async () => f.sandbox.acceptReceipt(f.scope, { ...delivery.wire, raw: delivery.wire.raw + " " }), /INVALID_RECEIPT_SIGNATURE/);
  await db.outboundOperation.update({ where: { id: reserved.operationId }, data: { dispatchDeadline: new Date(0) } });
  assert.deepEqual((await f.sandbox.recover(f.scope)).sequenceStatus, ["UNKNOWN", "PREPARED", "PREPARED"]);
  assert.equal(await f.restart.dispatchNext(f.scope), null);
  await assert.rejects(f.restart.acceptReceipt(f.scope, delivery.wire), /COMMAND_LEASE_EXPIRED/);
  const reconciliation = { idempotencyKey: "synthetic-review", executorTerminated: true as const };
  assert.equal(await f.restart.acceptReceipt(f.scope, delivery.wire, reconciliation), "SENT");
  assert.equal(await f.sandbox.acceptReceipt(f.scope, delivery.wire, reconciliation), "SENT");
  assert.equal(await db.authorityEvent.count({ where: { operationId: reserved.operationId, kind: "RECONCILE_UNKNOWN" } }), 1);
  assert.equal((await f.restart.dispatchNext(f.scope, "FAILED"))?.status, "FAILED");
  assert.deepEqual((await f.sandbox.recover(f.scope)).sequenceStatus, ["SENT", "FAILED", "PREPARED"]);
  assert.equal(await f.restart.dispatchNext(f.scope), null);
});

test("different tenants progress independently; Meta and cross-scope admissions are blocked", async () => {
  const a = await fixture(), b = await fixture(), meta = await fixture(graph, "meta");
  await assert.rejects(meta.sandbox.initialize(meta.scope), /SESSION_NOT_ELIGIBLE/);
  await Promise.all([begin(a), begin(b)]);
  await assert.rejects(a.sandbox.admit({ ...a.scope, sessionId: randomUUID() }, expiry()), /SESSION_NOT_ELIGIBLE/);
  await assert.rejects(a.sandbox.recover(b.scope));
  const [x, y] = await Promise.all([a.sandbox.dispatchNext(a.scope), b.sandbox.dispatchNext(b.scope)]);
  assert(x && y); assert.notEqual(x.operationId, y.operationId);
  assert.notEqual(x.command.sequenceId, y.command.sequenceId);
});

test("shutdown revokes reservations; human takeover fences late receipts through reopen", async () => {
  const paused = await fixture(); await begin(paused);
  const reserved = await paused.sandbox.reserveNext(paused.scope); assert(reserved);
  const control = { companyId: paused.scope.companyId, actorUserId: paused.actor.id };
  await setCltCompanyEnabled(database, { ...control, enabled: false });
  await setCltCompanyEnabled(database, { ...control, enabled: true });
  await assert.rejects(paused.restart.authorizeAndSimulate(paused.scope, reserved), /SESSION_NOT_ELIGIBLE/);
  assert.equal((await paused.restart.recover(paused.scope)).status, "CLOSED");

  const f = await fixture(); await begin(f);
  const held = await f.sandbox.reserveNext(f.scope); assert(held);
  const delivery = await f.sandbox.authorizeAndSimulate(f.scope, held);
  await createConversationAuthorityService(database).transition({ ...f.scope, actorUserId: f.actor.id,
    expectedGeneration: BigInt(1), logicalKey: randomUUID(), reason: "HUMAN_TAKEOVER", state: "HUMAN", ownerUserId: f.actor.id });
  assert.equal(await f.restart.acceptReceipt(f.scope, delivery.wire), "SENT");
  for (const status of ["RESOLVED", "OPEN"] as const) await updateConversationStatus(database,
    { companyId: f.scope.companyId, conversationId: f.scope.conversationId, actorUserId: f.actor.id, status });
  const final = await f.restart.recover(f.scope);
  assert.equal(final.status, "CLOSED"); assert.equal(final.semanticRevision, 0); assert.equal(final.finalization, null);
  await assert.rejects(f.restart.dispatchNext(f.scope), /SESSION_NOT_ELIGIBLE/);
});
