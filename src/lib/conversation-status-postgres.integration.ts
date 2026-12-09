import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { updateConversationStatus } from "./conversation-status.service";
import { createConversationAuthorityService, conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { createOutboundOperationService } from "./outbound-operation.service";
import { authorityStorage } from "./conversation-authority-storage";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";
import { canonicalChatbotValue } from "./chatbot-canonical";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_authority_test");
assert(!url.searchParams.has("host"));
const db = new PrismaClient(), peer = new PrismaClient();
const database = { db, provider: "postgresql" as const }, other = { db: peer, provider: "postgresql" as const };
const storage = authorityStorage(database), core = conversationAuthorityTransactionCore(database);
const authority = createConversationAuthorityService(database), outbound = createOutboundOperationService(database);
const key = () => randomUUID();
const code = (expected: string[]) => (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && expected.includes(String(error.code)));
after(async () => {
  await db.$disconnect(); await peer.$disconnect();
  await (await import("./db")).prisma.$disconnect();
});

async function fixture(state: "CHATBOT" | "AI" | "HUMAN" = "CHATBOT") {
  const company = await db.company.create({ data: { name: "Synthetic closure" } });
  const admin = await db.user.create({ data: { companyId: company.id, name: "Synthetic admin", email: key() + "@invalid.test", passwordHash: "not-a-login", role: "ADMIN" } });
  const agent = await db.user.create({ data: { companyId: company.id, name: "Synthetic agent", email: key() + "@invalid.test", passwordHash: "not-a-login", role: "AGENT" } });
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic channel", provider: "meta", type: "whatsapp", status: "ACTIVE" } });
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5531000000000" } });
  const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id,
    status: "BOT", agentId: state === "HUMAN" ? agent.id : null } });
  const scope = { companyId: company.id, channelId: channel.id, conversationId: conversation.id };
  await authority.initialize({ ...scope, actorUserId: admin.id, logicalKey: key(), reason: "SYNTHETIC_TEST", state: "HUMAN_QUEUE" });
  const flow = await db.chatbotFlow.create({ data: { companyId: company.id, name: "Synthetic flow" } });
  const version = await db.chatbotFlowVersion.create({ data: { companyId: company.id, flowId: flow.id,
    number: 1, status: "PUBLISHED", publishedAt: new Date(), definition: canonicalChatbotValue(buildCltQualificationDefinition()) } });
  const campaign = await db.campaign.create({ data: { companyId: company.id, channelId: channel.id, name: "Synthetic campaign", message: "Not sent" } });
  const recipient = await db.campaignRecipient.create({ data: { campaignId: campaign.id, contactId: contact.id, conversationId: conversation.id, phone: contact.phone } });
  const session = await db.chatbotSession.create({ data: { ...scope, contactId: contact.id, flowId: flow.id, flowVersionId: version.id,
    activeConversationId: conversation.id, currentStepId: "proposal", runtimeActorId: admin.id,
    campaignId: campaign.id, campaignRecipientId: recipient.id, expiresAt: new Date(Date.now() + 3600000) } });
  if (state === "CHATBOT") await storage.transaction(core.admitVerifiedChatbot({ ...scope, actorUserId: admin.id,
    expectedGeneration: BigInt(0), logicalKey: key(), reason: "SYNTHETIC_TEST" }));
  else await authority.transition({ ...scope, actorUserId: admin.id, expectedGeneration: BigInt(0), logicalKey: key(), reason: "SYNTHETIC_TEST",
    state, ...(state === "HUMAN" ? { ownerUserId: agent.id } : {}) });
  const event = await db.chatbotEvent.create({ data: { companyId: company.id, channelId: channel.id, sessionId: session.id,
    idempotencyKey: key(), fingerprint: "a".repeat(64), kind: "INBOUND_TEXT", payload: "{}", occurredAt: new Date() } });
  const command = await db.chatbotOutbox.create({ data: { companyId: company.id, channelId: channel.id, sessionId: session.id, eventId: event.id,
    idempotencyKey: key(), payload: "{}" } });
  const close = (client = database) => updateConversationStatus(client, { companyId: company.id, conversationId: conversation.id, actorUserId: admin.id, status: "RESOLVED" });
  const prepare = async (origin: "AI" | "CHATBOT" | "HUMAN" | "CAMPAIGN" = state === "CHATBOT" ? "CHATBOT" : state === "AI" ? "AI" : "HUMAN") => {
    const input = { ...scope, expectedGeneration: (await authority.get(scope))!.generation, logicalKey: key(), payload: { synthetic: true },
      ...(origin === "HUMAN" ? { actorUserId: agent.id } : origin === "CAMPAIGN" ? { actorUserId: admin.id } : {}) };
    return origin === "CHATBOT" ? storage.transaction(tx => outbound.prepareChatbotInTransaction(tx, input)) : outbound.prepare({ ...input, origin });
  };
  return { company, admin, agent, channel, contact, conversation, scope, session, event, command, close, prepare };
}

test("closure cancels future work, closes sessions/outbox, pauses AI and is idempotent", async () => {
  for (const state of ["CHATBOT", "AI"] as const) {
    const f = await fixture(state), op = await f.prepare();
    const generation = (await authority.get(f.scope))!.generation;
    await f.close();
    const row = (await authority.get(f.scope))!;
    assert.equal(row.state, "CLOSED"); assert.equal(row.generation, generation + BigInt(1));
    const session = await db.chatbotSession.findUniqueOrThrow({ where: { id: f.session.id } });
    assert.equal(session.status, "CLOSED"); assert.equal(session.activeConversationId, null); assert(session.endedAt);
    assert.equal((await db.chatbotEvent.findUniqueOrThrow({ where: { id: f.event.id } })).status, "DEAD");
    assert.equal((await db.chatbotOutbox.findUniqueOrThrow({ where: { id: f.command.id } })).status, "CANCELED");
    assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } })).status, "CANCELED");
    assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).aiPaused, true);
    const before = await db.authorityEvent.count({ where: { authorityId: row.id } });
    await f.close();
    assert.equal((await authority.get(f.scope))!.generation, row.generation);
    assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: session.id } })).revision, session.revision);
    assert.equal(await db.authorityEvent.count({ where: { authorityId: row.id } }), before);
    await assert.rejects(f.prepare(), code(["AUTHORITY_CLOSED", "CONVERSATION_NOT_ACTIVE"]));
  }
});

test("RESOLVED legacy drift cannot prepare or authorize AI/chatbot; humans and campaigns preserve eligibility", async () => {
  for (const state of ["CHATBOT", "AI"] as const) {
    const f = await fixture(state), op = await f.prepare(), generation = op.authorityGeneration;
    const reserved = await outbound.reserve({ ...f.scope, operationId: op.id, expectedGeneration: generation });
    await db.conversation.update({ where: { id: f.conversation.id }, data: { status: "RESOLVED" } });
    await assert.rejects(f.prepare(), code(["CONVERSATION_NOT_ACTIVE"]));
    await assert.rejects(outbound.authorizeDispatch({ ...f.scope, operationId: op.id, expectedGeneration: generation, token: reserved!.reservationToken! }), code(["CONVERSATION_NOT_ACTIVE"]));
  }
  const f = await fixture("HUMAN");
  await db.conversation.update({ where: { id: f.conversation.id }, data: { status: "RESOLVED" } });
  assert.equal((await f.prepare("HUMAN")).status, "PREPARED");
  assert.equal((await f.prepare("CAMPAIGN")).status, "PREPARED");
});

test("RESERVED is revoked; DISPATCHING and UNKNOWN retain permits/slots and late completion never restores authority", async () => {
  for (const status of ["RESERVED", "DISPATCHING", "UNKNOWN"] as const) {
    const f = await fixture(), op = await f.prepare(), input = { ...f.scope, operationId: op.id, expectedGeneration: op.authorityGeneration };
    const reserved = await outbound.reserve(input), token = reserved!.reservationToken!;
    if (status !== "RESERVED") await outbound.authorizeDispatch({ ...input, token });
    if (status === "UNKNOWN") await outbound.finish({ ...input, token, status: "UNKNOWN" });
    const before = await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } });
    await f.close();
    const after = await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } });
    if (status === "RESERVED") {
      assert.equal(after.status, "CANCELED"); assert.equal(after.activeSlot, null);
      await assert.rejects(outbound.authorizeDispatch({ ...input, token }));
    } else {
      assert.deepEqual(after, before);
      if (status === "DISPATCHING") await outbound.finish({ ...input, token, status: "SENT", providerMessageId: "synthetic-" + key() });
      else {
        await assert.rejects(outbound.reserve({ ...input, expectedGeneration: (await authority.get(f.scope))!.generation }));
        await outbound.reconcileUnknown({ ...input, actorUserId: f.admin.id, logicalKey: key(), evidenceReference: "SYNTHETIC_VERIFIED_FAILURE",
          executorTerminated: true, resolution: "FAILED" });
        const reconciled = await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } });
        assert.equal(reconciled.status, "FAILED"); assert.equal(reconciled.activeSlot, null);
      }
      assert.equal((await authority.get(f.scope))!.state, "CLOSED");
    }
  }
});

test("reopen never revives sessions, old generations or automatic AI", async () => {
  const f = await fixture(), op = await f.prepare();
  await f.close();
  await updateConversationStatus(database, { companyId: f.company.id, conversationId: f.conversation.id, actorUserId: f.admin.id, status: "OPEN" });
  assert.equal((await authority.get(f.scope))!.state, "HUMAN_QUEUE");
  const c = await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
  assert.equal(c.status, "OPEN"); assert.equal(c.aiPaused, true);
  assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: f.session.id } })).status, "CLOSED");
  await assert.rejects(outbound.reserve({ ...f.scope, operationId: op.id, expectedGeneration: op.authorityGeneration }), code(["GENERATION_CONFLICT"]));
  const { prepareAutomaticAiDispatch } = await import("./automatic-ai-dispatch");
  const attempt = await prepareAutomaticAiDispatch(database, f.scope);
  let calls = 0;
  assert.equal(await attempt.dispatch({ channel: { ...f.channel }, policy: ({ aiPaused }) => !aiPaused, send: async () => { calls++; } }), null);
  assert.equal(calls, 0);
});

test("all existing non-resolved lanes reopen only human authority, never a closed chatbot session", async () => {
  const f = await fixture(); await f.close();
  const closed = await db.chatbotSession.findUniqueOrThrow({ where: { id: f.session.id } });
  for (const status of ["OPEN", "PENDING", "BOT", "SOLD"] as const) {
    await updateConversationStatus(database, { companyId: f.company.id, conversationId: f.conversation.id, actorUserId: f.admin.id, status });
    assert.equal((await authority.get(f.scope))!.state, "HUMAN_QUEUE");
    const conversation = await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
    assert.equal(conversation.status, status); assert.equal(conversation.aiPaused, true);
    assert.deepEqual(await db.chatbotSession.findUniqueOrThrow({ where: { id: closed.id } }), closed);
    await f.close();
  }
});

test("an AI reply prepared before closure cannot dispatch after closure/reopen even with permissive policy", async () => {
  const f = await fixture("AI");
  const { prepareAutomaticAiDispatch } = await import("./automatic-ai-dispatch");
  const prepared = await prepareAutomaticAiDispatch(other, f.scope);
  await f.close();
  await updateConversationStatus(database, { companyId: f.company.id, conversationId: f.conversation.id,
    actorUserId: f.admin.id, status: "OPEN" });
  let sends = 0;
  assert.equal(await prepared.dispatch({ channel: { ...f.channel }, policy: () => true,
    send: async () => { sends++; } }), null);
  assert.equal(sends, 0);
  assert.equal((await authority.get(f.scope))!.state, "HUMAN_QUEUE");
});

test("authorization wins before closure only as an irreversible permit, never a new send after closure wins", async () => {
  for (const winner of ["dispatch", "closure"] as const) {
    const f = await fixture(), op = await f.prepare(), input = { ...f.scope, operationId: op.id, expectedGeneration: op.authorityGeneration };
    const reserved = await outbound.reserve(input), token = reserved!.reservationToken!;
    let signal!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { signal = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    if (winner === "dispatch") {
      const dispatch = outbound.authorizeDispatch({ ...input, token, validate: async () => { signal(); await gate; } });
      await entered;
      const closing = f.close(other); release();
      await dispatch; await closing;
      assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } })).status, "DISPATCHING");
    } else {
      const instrumented = db.$extends({ query: { conversation: { async update({ args, query }) { signal(); await gate; return query(args); } } } }) as unknown as PrismaClient;
      const closing = f.close({ db: instrumented, provider: "postgresql" });
      await entered;
      const dispatch = createOutboundOperationService(other).authorizeDispatch({ ...input, token });
      const rejected = assert.rejects(dispatch, code(["GENERATION_CONFLICT", "RESERVATION_CONFLICT"]));
      release(); await closing; await rejected;
      assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } })).status, "CANCELED");
    }
    assert.equal((await authority.get(f.scope))!.state, "CLOSED");
  }
});

test("company/agent ACL is checked inside the transaction; explicit human sends remain possible", async () => {
  const f = await fixture("HUMAN"), foreign = await fixture();
  await assert.rejects(updateConversationStatus(database, { companyId: foreign.company.id, conversationId: f.conversation.id, actorUserId: foreign.admin.id, status: "RESOLVED" }));
  await assert.rejects(updateConversationStatus(database, { companyId: f.company.id, conversationId: f.conversation.id, actorUserId: foreign.admin.id, status: "RESOLVED" }));
  const otherAgent = await db.user.create({ data: { companyId: f.company.id, name: "Other synthetic agent",
    email: key() + "@invalid.test", passwordHash: "not-a-login", role: "AGENT" } });
  await assert.rejects(updateConversationStatus(database, { companyId: f.company.id, conversationId: f.conversation.id,
    actorUserId: otherAgent.id, status: "RESOLVED" }), error => Boolean(error && typeof error === "object" && "status" in error && error.status === 403));
  const future = await f.prepare("HUMAN");
  await updateConversationStatus(database, { companyId: f.company.id, conversationId: f.conversation.id, actorUserId: f.agent.id, status: "RESOLVED" });
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: future.id } })).status, "CANCELED");
  const { withCltHumanSend } = await import("./chatbot-clt-outbound-policy");
  let sends = 0;
  await withCltHumanSend(db, f.scope, f.agent.id, async () => { sends++; return { messages: [{ id: "synthetic-" + key() }] }; });
  assert.equal(sends, 1); assert.equal((await authority.get(f.scope))!.state, "HUMAN");
  assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: f.session.id } })).status, "CLOSED");
});

test("legacy internal conversations resolve/reopen without acquiring WhatsApp authority", async () => {
  const f = await fixture();
  const channel = await db.channel.create({ data: { companyId: f.company.id, name: "Synthetic internal",
    type: "OPEN_CREDIT", provider: "internal" } });
  const internal = await db.conversation.create({ data: { contactId: f.contact.id, channelId: channel.id, channel: "OPEN_CREDIT", status: "OPEN" } });
  await updateConversationStatus(database, { companyId: f.company.id, conversationId: internal.id, actorUserId: f.admin.id, status: "RESOLVED" });
  const reopened = await updateConversationStatus(database, { companyId: f.company.id, conversationId: internal.id,
    actorUserId: f.admin.id, status: "OPEN", summary: "Synthetic summary" });
  assert.equal(reopened.status, "OPEN"); assert.equal(reopened.aiPaused, true);
  assert.equal(await db.conversationAuthority.findUnique({ where: { conversationId: internal.id } }), null);
});

test("late accepted-message history cannot overwrite a resolution committed after its initial read", async () => {
  const f = await fixture();
  const { prisma } = await import("./db");
  const { saveOutboundMessage } = await import("./conversation-message.service");
  let signal!: () => void, release!: () => void, armed = true;
  const entered = new Promise<void>(resolve => { signal = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  prisma.$use(async (params, next) => {
    const result = await next(params);
    if (armed && params.model === "Conversation" && params.action === "findUniqueOrThrow" &&
        params.args?.where?.id === f.conversation.id) { armed = false; signal(); await gate; }
    return result;
  });
  const recording = saveOutboundMessage({ conversationId: f.conversation.id, userId: f.admin.id, body: "Synthetic already accepted",
    providerMessageId: "synthetic-" + key(), assignAgent: false });
  try {
    await Promise.race([entered, recording.then(() => { throw new Error("history read barrier not reached"); })]);
    await f.close(other);
  } finally { release(); }
  await recording;
  assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).status, "RESOLVED");
  assert.equal((await authority.get(f.scope))!.state, "CLOSED");
  assert.equal(await db.message.count({ where: { conversationId: f.conversation.id } }), 1);
});

test("actual PATCH uses the same transaction and preserves HTTP/auth/company contracts", async () => {
  const f = await fixture();
  const { createSessionToken } = await import("./auth");
  const route = await import("../app/api/conversations/[id]/route");
  const request = (actor: typeof f.admin, status: string) => new NextRequest("https://synthetic.invalid/api/conversations/" + f.conversation.id, {
    method: "PATCH", headers: { cookie: "crm_session=" + createSessionToken({ id: actor.id, companyId: actor.companyId,
      name: actor.name, email: actor.email, role: actor.role as "ADMIN" | "SUPERVISOR" | "AGENT" }, actor.passwordHash),
      "content-type": "application/json" }, body: JSON.stringify({ status })
  });
  const response = await route.PATCH(request(f.admin, "RESOLVED"), { params: Promise.resolve({ id: f.conversation.id }) });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).conversation.status, "RESOLVED");
  assert.equal((await authority.get(f.scope))!.state, "CLOSED");
  assert.equal((await route.PATCH(request(f.admin, "INVALID"), { params: Promise.resolve({ id: f.conversation.id }) })).status, 400);
  assert.equal((await route.PATCH(new NextRequest("https://synthetic.invalid", { method: "PATCH" }), {
    params: Promise.resolve({ id: f.conversation.id }) })).status, 401);
  const foreign = await fixture();
  assert.equal((await route.PATCH(request(foreign.admin, "RESOLVED"), { params: Promise.resolve({ id: f.conversation.id }) })).status, 404);
});

test("preparation racing closure is canceled atomically, and audit failure rolls closure back", async () => {
  const f = await fixture();
  let signal!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { signal = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const instrumented = db.$extends({ query: { outboundOperation: { async create({ args, query }) { signal(); await gate; return query(args); } } } }) as unknown as PrismaClient;
  const database = { db: instrumented, provider: "postgresql" as const };
  const service = createOutboundOperationService(database);
  const preparing = authorityStorage(database).transaction(tx => service.prepareChatbotInTransaction(tx, {
    ...f.scope, expectedGeneration: BigInt(1), logicalKey: key(), payload: { synthetic: true } }));
  await entered;
  const closing = f.close(other); release();
  const op = await preparing; await closing;
  assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } })).status, "CANCELED");
  const rollback = await fixture();
  const before = await authority.get(rollback.scope);
  const broken = db.$extends({ query: { authorityEvent: { async create() { throw new Error("SYNTHETIC_AUDIT_FAILURE"); } } } }) as unknown as PrismaClient;
  await assert.rejects(rollback.close({ db: broken, provider: "postgresql" }), /SYNTHETIC_AUDIT_FAILURE/);
  assert.deepEqual(await authority.get(rollback.scope), before);
  assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: rollback.conversation.id } })).status, "BOT");
  assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: rollback.session.id } })).status, "ACTIVE");
});
