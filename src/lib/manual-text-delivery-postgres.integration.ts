import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { createManualTextDelivery, ManualTextDeliveryError } from "./manual-text-delivery";
import { createConversationAuthorityService } from "./conversation-authority.service";
import type { SessionUser } from "./auth";
import { prisma as db } from "./db";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:"); assert.equal(url.hostname, "127.0.0.1");
assert.match(url.pathname, /^\/qevora_manual_text_test(?:_[a-f0-9]+)?$/); assert(!url.searchParams.has("host"));
const peer = new PrismaClient({ log: [] });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
const code = (value: string) => (error: unknown) => error instanceof ManualTextDeliveryError && error.code === value;

test("durable manual text delivery on real disposable PostgreSQL", { timeout: 120_000 }, async t => {
  let failHistory: string | null = null, failReceipts = false, failReset = false, allWritesAfterDispatch = false;
  let dispatchGate: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | null = null;
  let finalChannelGate: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | null = null;
  let channelGateArmed = false;
  let gateArmed = false;
  db.$use(async (params, next) => {
    if (dispatchGate && params.model === "ManualTextSendIntent" && params.action === "findUniqueOrThrow") {
      gateArmed = true;
    }
    if (finalChannelGate && params.model === "ManualTextSendIntent" && params.action === "findUniqueOrThrow") channelGateArmed = true;
    if (finalChannelGate && channelGateArmed && params.model === "Channel" && params.action === "findFirstOrThrow") {
      const result = await next(params), gate = finalChannelGate; finalChannelGate = null; channelGateArmed = false;
      gate.entered.resolve(); await gate.release.promise; return result;
    }
    if (dispatchGate && gateArmed && params.model === "Conversation" && params.action === "findFirst") {
      const result = await next(params), gate = dispatchGate; dispatchGate = null; gateArmed = false;
      gate.entered.resolve(); await gate.release.promise; return result;
    }
    if (failHistory && params.model === "Message" && params.action === "create" && params.args.data.conversationId === failHistory && params.args.data.direction === "outbound") throw Error("SYNTHETIC_HISTORY_FAILURE");
    if (failReceipts && params.model === "ManualTextSendIntent" && params.action === "updateMany" && params.args.data.status === "ACCEPTED") throw Error("SYNTHETIC_RECEIPT_FAILURE");
    if (failReset && params.model === "ManualTextSendIntent" && params.action === "updateMany" && params.args.data.status === "PREPARED") throw Error("SYNTHETIC_RESET_FAILURE");
    if (allWritesAfterDispatch && ["create", "update", "updateMany"].includes(params.action)) throw Error("SYNTHETIC_DATABASE_OUTAGE");
    return next(params);
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Error("REAL_NETWORK_FORBIDDEN"); };
  async function fixture() {
    const company = await db.company.create({ data: { name: "Synthetic delivery", aiMode: "AUTO" } });
    const user = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Synthetic", email: randomUUID() + "@invalid.test", passwordHash: "not-a-login" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5547999999999", normalizedPhone: "5547999999999" } });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider: "meta", type: "whatsapp", status: "ACTIVE", phoneNumberId: randomUUID(), accessToken: "synthetic-token" } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, status: "PENDING" } });
    const input = { session: user as SessionUser, channelId: channel.id, conversationId: conversation.id, body: "Synthetic manual text", intentId: randomUUID() };
    return { company, user, contact, channel, conversation, input };
  }
  const database = { db, provider: "postgresql" as const };
  const receipt = () => ({ messages: [{ id: "wamid.synthetic." + randomUUID() }] });
  try {
    await t.test("historical reply preserves the source and deduplicates the durable intent", async () => {
      const f = await fixture(); let sent = 0; let context: string | undefined;
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic prior", providerMessageId: "synthetic-old-" + randomUUID() } });
      const previousBefore = await db.conversation.findUniqueOrThrow({ where: { id: previous.id } });
      const previousAuthorityBefore = await db.conversationAuthority.findUnique({ where: { conversationId: previous.id } });
      const delivery = createManualTextDelivery(database, async input => { sent++; context = input.contextMessageId ?? undefined; return receipt(); });
      const input = { ...f.input, replyToMessageId: source.id, authorize: async () => true };
      await delivery.send(input); await delivery.send(input);
      assert.equal(sent, 1); assert.equal(context, source.providerMessageId);
      const message = await db.message.findFirstOrThrow({ where: { conversationId: f.conversation.id, direction: "outbound" } });
      assert.equal(message.replyToMessageId, source.id); assert.equal(message.replyToProviderMessageId, source.providerMessageId);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: previous.id } })).status, "RESOLVED");
      assert.deepEqual(await db.conversation.findUniqueOrThrow({ where: { id: previous.id } }), previousBefore);
      assert.deepEqual(await db.conversationAuthority.findUnique({ where: { conversationId: previous.id } }), previousAuthorityBefore);
    });
    await t.test("reload preserves authorized historical quote identity outside the loaded page", async () => {
      const f = await fixture();
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic old quote",
        createdAt: new Date("2020-01-02T00:00:00Z"), providerMessageId: "synthetic-old-" + randomUUID() } });
      const delivery = createManualTextDelivery(database, async () => receipt());
      await delivery.send({ ...f.input, replyToMessageId: source.id, authorize: async () => true });
      const { getMessageHistory } = await import("./message-history.service");
      const page = await getMessageHistory(db, f.input.session, f.conversation.id, new URLSearchParams({ limit: "1" }));
      assert.equal(page.messages.length, 1);
      assert.equal(page.messages[0].replyTo?.id, source.id);
      assert.equal(page.messages[0].replyTo?.body, "Synthetic old quote");
    });
    await t.test("losing expanded history access suppresses the historical quote snapshot", async () => {
      const f = await fixture();
      const agent = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic", email: randomUUID() + "@invalid.test", passwordHash: "not-a-login" } });
      await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: agent.id } });
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "SYNTHETIC_HISTORY_PRIVATE",
        createdAt: new Date("2020-01-02T00:00:00Z"), providerMessageId: "synthetic-old-" + randomUUID() } });
      const delivery = createManualTextDelivery(database, async () => receipt());
      await delivery.send({ ...f.input, session: agent as SessionUser, replyToMessageId: source.id, authorize: async () => true });
      await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: null } });
      const { getMessageHistory } = await import("./message-history.service");
      const page = await getMessageHistory(db, agent as SessionUser, f.conversation.id, new URLSearchParams({ limit: "1" }));
      assert(!JSON.stringify(page).includes("SYNTHETIC_HISTORY_PRIVATE"));
      assert.equal(page.messages[0].replyTo?.id, null);
    });
    await t.test("historical text is not dispatched if the destination changes before final admission", async () => {
      const f = await fixture(); let sent = 0;
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic",
        providerMessageId: "synthetic-old-" + randomUUID() } });
      const gate = { entered: deferred(), release: deferred() }; dispatchGate = gate;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      const pending = delivery.send({ ...f.input, replyToMessageId: source.id, authorize: async () => true });
      await gate.entered.promise;
      try { await peer.contact.update({ where: { id: f.contact.id }, data: { phone: "5547888888888", normalizedPhone: "5547888888888" } }); }
      finally { gate.release.resolve(); }
      await assert.rejects(pending);
      assert.equal(sent, 0);
    });
    await t.test("historical text is not dispatched if the channel changes before final admission", async () => {
      const f = await fixture(); let sent = 0;
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic",
        providerMessageId: "synthetic-old-" + randomUUID() } });
      const gate = { entered: deferred(), release: deferred() }; finalChannelGate = gate;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      const pending = delivery.send({ ...f.input, replyToMessageId: source.id, authorize: async () => true });
      await gate.entered.promise;
      try { await peer.channel.update({ where: { id: f.channel.id }, data: { phoneNumberId: randomUUID() } }); }
      finally { gate.release.resolve(); }
      await assert.rejects(pending);
      assert.equal(sent, 0);
    });
    await t.test("historical text rejects a channel rebound after preparing the intent", async () => {
      const f = await fixture(); let sent = 0;
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic",
        providerMessageId: "synthetic-old-" + randomUUID() } });
      const gate = { entered: deferred(), release: deferred() }; dispatchGate = gate;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      const pending = delivery.send({ ...f.input, replyToMessageId: source.id, authorize: async () => true });
      await gate.entered.promise;
      try { await peer.channel.update({ where: { id: f.channel.id }, data: { phoneNumberId: randomUUID() } }); }
      finally { gate.release.resolve(); }
      await assert.rejects(pending);
      assert.equal(sent, 0);
    });
    await t.test("historical text is not dispatched after authority changes before final admission", async () => {
      const f = await fixture(); let sent = 0;
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic",
        providerMessageId: "synthetic-old-" + randomUUID() } });
      const authority = createConversationAuthorityService({ db: peer, provider: "postgresql" });
      const scope = { companyId: f.company.id, channelId: f.channel.id, conversationId: f.conversation.id, actorUserId: f.user.id };
      await authority.initialize({ ...scope, state: "HUMAN_QUEUE", logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" });
      const gate = { entered: deferred(), release: deferred() }; finalChannelGate = gate;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      const pending = delivery.send({ ...f.input, replyToMessageId: source.id, authorize: async () => true });
      await gate.entered.promise;
      try { await authority.transition({ ...scope, state: "HUMAN", ownerUserId: f.user.id, expectedGeneration: BigInt(0), logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" }); }
      finally { gate.release.resolve(); }
      await assert.rejects(pending);
      assert.equal(sent, 0);
    });
    await t.test("historical reply cannot dispatch after session revocation", async () => {
      const f = await fixture(); let sent = 0;
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic", providerMessageId: "synthetic-" + randomUUID() } });
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      await assert.rejects(delivery.send({ ...f.input, replyToMessageId: source.id, authorize: async () => false }), code("MESSAGE_NOT_DISPATCHED"));
      assert.equal(sent, 0);
    });
    await t.test("transfer before final admission prevents a historical reply", async () => {
      const f = await fixture(); let sent = 0;
      const agent = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic", email: randomUUID() + "@invalid.test", passwordHash: "not-a-login" } });
      await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: agent.id } });
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic", providerMessageId: "synthetic-" + randomUUID() } });
      const gate = { entered: deferred(), release: deferred() }; dispatchGate = gate;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      const pending = delivery.send({ ...f.input, session: agent as SessionUser, replyToMessageId: source.id, authorize: async () => true });
      await gate.entered.promise;
      try { await peer.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.user.id } }); }
      finally { gate.release.resolve(); }
      await assert.rejects(pending, code("MESSAGE_NOT_DISPATCHED"));
      assert.equal(sent, 0);
    });
    await t.test("normal send, replay and identical text with distinct intentions", async () => {
      const f = await fixture(); let sent = 0;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      const a = await delivery.send(f.input); const b = await delivery.send(f.input);
      assert.equal(a.conversation.id, b.conversation.id); assert.equal(sent, 1);
      await delivery.send({ ...f.input, intentId: f.input.intentId.toUpperCase() }); assert.equal(sent, 1);
      await delivery.send({ ...f.input, intentId: randomUUID() }); assert.equal(sent, 2);
      assert.equal(await db.message.count({ where: { conversationId: f.conversation.id, direction: "outbound" } }), 2);
      assert.equal(await db.conversationAuthority.count({ where: { conversationId: f.conversation.id } }), 0);
      assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).aiMode, "AUTO");
    });
    await t.test("independent callers cannot dispatch the same intention concurrently", async () => {
      const f = await fixture(), entered = deferred(), release = deferred(); let sent = 0;
      const delivery = createManualTextDelivery(database, async () => { sent++; entered.resolve(); await release.promise; return receipt(); });
      const first = delivery.send(f.input); await entered.promise;
      try {
        await assert.rejects(createManualTextDelivery({ db: peer, provider: "postgresql" }, async () => { sent++; return receipt(); }).send(f.input), code("MESSAGE_SEND_UNCERTAIN"));
      } finally { release.resolve(); }
      await first; assert.equal(sent, 1);
      assert.equal((await db.manualTextSendIntent.findUniqueOrThrow({ where: { companyId_intentId: { companyId: f.company.id, intentId: f.input.intentId } } })).attempts, 1);
    });
    await t.test("proven pre-dispatch failure permits a safe retry of the same intention", async () => {
      const f = await fixture(); let sent = 0; const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      await db.channel.update({ where: { id: f.channel.id }, data: { accessToken: null } });
      await assert.rejects(delivery.send(f.input), code("MESSAGE_NOT_DISPATCHED")); assert.equal(sent, 0);
      await db.channel.update({ where: { id: f.channel.id }, data: { accessToken: "synthetic-restored" } });
      await delivery.send(f.input); assert.equal(sent, 1);
    });
    await t.test("provider acceptance survives history rollback and concurrent reconciliation without transport", async () => {
      const f = await fixture(); let sent = 0; const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      failHistory = f.conversation.id;
      try { await assert.rejects(delivery.send(f.input), code("MESSAGE_ACCEPTED_PENDING")); } finally { failHistory = null; }
      assert.equal(await db.message.count({ where: { conversationId: f.conversation.id } }), 0);
      const never = createManualTextDelivery(database, async () => { throw Error("RECONCILIATION_MUST_NOT_SEND"); });
      await Promise.all([never.send({ ...f.input, body: undefined, reconcileOnly: true }), never.send({ ...f.input, body: undefined, reconcileOnly: true })]);
      assert.equal(sent, 1); assert.equal(await db.message.count({ where: { conversationId: f.conversation.id } }), 1);
      assert.equal(await db.contactActivity.count({ where: { contactId: f.contact.id, type: "MESSAGE_SENT" } }), 1);
    });
    await t.test("a failed pre-dispatch reset never advertises retry capacity", async () => {
      const f = await fixture(); let sent = 0;
      await db.channel.update({ where: { id: f.channel.id }, data: { accessToken: null } });
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); }); failReset = true;
      try { await assert.rejects(delivery.send(f.input), error => error instanceof ManualTextDeliveryError &&
        error.code === "MESSAGE_SEND_UNCERTAIN" && error.delivery?.canRetry === false); } finally { failReset = false; }
      await db.channel.update({ where: { id: f.channel.id }, data: { accessToken: "synthetic-restored" } });
      await assert.rejects(delivery.send(f.input), code("MESSAGE_SEND_UNCERTAIN")); assert.equal(sent, 0);
    });
    for (const failure of ["response-lost", "timeout", "missing-receipt"]) await t.test(`${failure}: uncertain results are never redispatched`, async () => {
      const f = await fixture(); let sent = 0;
      const delivery = createManualTextDelivery(database, async ({ signal }) => {
        assert(signal); sent++;
        if (failure === "missing-receipt") return {};
        throw Error(failure === "timeout" ? "SYNTHETIC_TIMEOUT" : "SYNTHETIC_ACCEPTED_RESPONSE_LOST");
      });
      await assert.rejects(delivery.send(f.input), code("MESSAGE_SEND_UNCERTAIN"));
      await assert.rejects(delivery.send(f.input), code("MESSAGE_SEND_UNCERTAIN")); assert.equal(sent, 1);
      assert.equal(await db.message.count({ where: { conversationId: f.conversation.id } }), 0);
    });
    await t.test("delayed reconciliation cannot rewind newer unread activity or assignment", async () => {
      const f = await fixture(); let sent = 0;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); }); failHistory = f.conversation.id;
      try { await assert.rejects(delivery.send(f.input), code("MESSAGE_ACCEPTED_PENDING")); } finally { failHistory = null; }
      const later = new Date(Date.now() + 1000);
      await db.message.create({ data: { conversationId: f.conversation.id, direction: "inbound", body: "Newer synthetic inbound", createdAt: later } });
      await db.conversation.update({ where: { id: f.conversation.id }, data: { unreadCount: 1, lastMessageAt: later,
        lastMessagePreview: "Newer synthetic inbound", status: "PENDING" } });
      await delivery.send({ ...f.input, reconcileOnly: true });
      const current = await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
      assert.equal(current.unreadCount, 1); assert.equal(current.status, "PENDING"); assert.equal(current.agentId, null);
      assert.equal(current.lastMessagePreview, "Newer synthetic inbound"); assert.equal(sent, 1);
    });
    await t.test("database outage after dispatch cannot reopen capacity even without a durable receipt", async () => {
      const f = await fixture(); let sent = 0;
      const delivery = createManualTextDelivery(database, async () => { sent++; allWritesAfterDispatch = true; return receipt(); });
      try { await assert.rejects(delivery.send(f.input), code("MESSAGE_ACCEPTED_PENDING")); } finally { allWritesAfterDispatch = false; }
      await assert.rejects(delivery.send(f.input), code("MESSAGE_SEND_UNCERTAIN")); assert.equal(sent, 1);
    });
    await t.test("no dispatch is allowed on identity, content, tenant or actor conflicts", async () => {
      const f = await fixture(), other = await fixture(); let sent = 0;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      await delivery.send(f.input);
      await assert.rejects(delivery.send({ ...f.input, body: "Different synthetic text" }), code("SEND_INTENT_CONFLICT"));
      await assert.rejects(delivery.send({ ...f.input, channelId: other.channel.id }), code("SEND_INTENT_CONFLICT"));
      await assert.rejects(delivery.send({ ...f.input, session: other.user as SessionUser, intentId: randomUUID() }), code("NOT_FOUND"));
      const actor = await db.user.create({ data: { companyId: f.company.id, role: "ADMIN", name: "Other", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      await assert.rejects(delivery.send({ ...f.input, session: actor as SessionUser }), code("SEND_INTENT_CONFLICT"));
      await delivery.send({ ...other.input, intentId: f.input.intentId }); assert.equal(sent, 2);
    });
    await t.test("agent assignment and quoted reply boundaries are preserved", async () => {
      const f = await fixture(); let sent = 0;
      const agent = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Agent", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.user.id } });
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      await assert.rejects(delivery.send({ ...f.input, session: agent as SessionUser }), code("FORBIDDEN")); assert.equal(sent, 0);
      const quoted = await db.message.create({ data: { conversationId: f.conversation.id, direction: "inbound", type: "text", body: "Synthetic quoted", providerMessageId: "wamid.quote." + randomUUID() } });
      let context: string | undefined | null;
      const replying = createManualTextDelivery(database, async input => { context = input.contextMessageId; return receipt(); });
      await replying.send({ ...f.input, replyToMessageId: quoted.id }); assert.equal(context, quoted.providerMessageId);
      const message = await db.message.findFirstOrThrow({ where: { conversationId: f.conversation.id, direction: "outbound" } });
      assert.equal(message.replyToMessageId, quoted.id); assert.equal(message.replyPreviewBody, quoted.body);
    });
    await t.test("native human OutboundOperation retains its guards and one stable operation", async () => {
      const f = await fixture(); await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.user.id } });
      const flow = await db.chatbotFlow.create({ data: { companyId: f.company.id, name: "Synthetic" } });
      const version = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id, number: 1, definition: "{}" } });
      await db.chatbotSession.create({ data: { companyId: f.company.id, channelId: f.channel.id, conversationId: f.conversation.id, contactId: f.contact.id,
        flowId: flow.id, flowVersionId: version.id, currentStepId: "done", status: "CLOSED", authority: "HUMAN", runtimeActorId: f.user.id, expiresAt: new Date(), endedAt: new Date() } });
      await createConversationAuthorityService(database).initialize({ companyId: f.company.id, channelId: f.channel.id, conversationId: f.conversation.id,
        actorUserId: f.user.id, state: "HUMAN", ownerUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" });
      let sent = 0; const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      failHistory = f.conversation.id;
      try { await assert.rejects(delivery.send(f.input), code("MESSAGE_ACCEPTED_PENDING")); } finally { failHistory = null; }
      await delivery.send(f.input); assert.equal(sent, 1);
      assert.equal(await db.outboundOperation.count({ where: { conversationId: f.conversation.id, status: "SENT" } }), 1);
      const next = { ...f.input, intentId: randomUUID() }; failReceipts = true;
      try { await assert.rejects(delivery.send(next), code("MESSAGE_ACCEPTED_PENDING")); } finally { failReceipts = false; }
      await delivery.send(next); assert.equal(sent, 2);
      assert.equal(await db.outboundOperation.count({ where: { conversationId: f.conversation.id, status: "SENT" } }), 2);
    });
    await t.test("historical reply retains a valid native human dispatch", async () => {
      const f = await fixture(); await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.user.id } });
      const flow = await db.chatbotFlow.create({ data: { companyId: f.company.id, name: "Synthetic" } });
      const version = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id, number: 1, definition: "{}" } });
      await db.chatbotSession.create({ data: { companyId: f.company.id, channelId: f.channel.id, conversationId: f.conversation.id, contactId: f.contact.id,
        flowId: flow.id, flowVersionId: version.id, currentStepId: "done", status: "CLOSED", authority: "HUMAN", runtimeActorId: f.user.id, expiresAt: new Date(), endedAt: new Date() } });
      await createConversationAuthorityService(database).initialize({ companyId: f.company.id, channelId: f.channel.id, conversationId: f.conversation.id,
        actorUserId: f.user.id, state: "HUMAN", ownerUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" });
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id, status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic prior", providerMessageId: "synthetic-old-" + randomUUID() } });
      let sent = 0; const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      await delivery.send({ ...f.input, replyToMessageId: source.id, authorize: async () => true });
      assert.equal(sent, 1); assert.equal(await db.outboundOperation.count({ where: { conversationId: f.conversation.id, status: "SENT" } }), 1);
    });
    await t.test("invalid or missing intention fails before any transport", async () => {
      const f = await fixture(); const delivery = createManualTextDelivery(database, async () => { throw Error("MUST_NOT_SEND"); });
      for (const intentId of [undefined, "", "not-a-uuid"]) await assert.rejects(delivery.send({ ...f.input, intentId }), code("SEND_INTENT_REQUIRED"));
    });
    await t.test("database constraints prevent reopening an uncertain intention or changing its payload", async () => {
      const f = await fixture(); const delivery = createManualTextDelivery(database, async () => { throw Error("SYNTHETIC_LOST_RESPONSE"); });
      await assert.rejects(delivery.send(f.input), code("MESSAGE_SEND_UNCERTAIN"));
      const row = await db.manualTextSendIntent.findUniqueOrThrow({ where: { companyId_intentId: { companyId: f.company.id, intentId: f.input.intentId } } });
      await assert.rejects(db.manualTextSendIntent.update({ where: { id: row.id }, data: { status: "PREPARED" } }));
      await assert.rejects(db.manualTextSendIntent.update({ where: { id: row.id }, data: { body: "Changed synthetic payload" } }));
    });
    await t.test("legacy delivery does not acquire or wait for native authority", async () => {
      const f = await fixture(), entered = deferred(), release = deferred();
      const hold = peer.$transaction(async tx => { await tx.$executeRawUnsafe('LOCK TABLE "ConversationAuthority" IN ACCESS EXCLUSIVE MODE'); entered.resolve(); await release.promise; }, { timeout: 15000 });
      await entered.promise;
      try { await createManualTextDelivery(database, async () => receipt()).send(f.input); }
      finally { release.resolve(); await hold; }
    });
    await t.test("both authenticated HTTP text routes share the same durable intent", async () => {
      const f = await fixture(); const { createSessionToken } = await import("./auth");
      const conversations = await import("../app/api/conversations/[id]/messages/route");
      const channels = await import("../app/api/channels/[id]/messages/route");
      let sends = 0;
      globalThis.fetch = async input => { assert(String(input).startsWith("https://graph.facebook.com/")); sends++; return Response.json(receipt()); };
      const request = (payload: object, authorized = true) => new NextRequest("http://localhost/api/synthetic", { method: "POST",
        headers: { "content-type": "application/json", ...(authorized ? { cookie: "crm_session=" + createSessionToken(f.input.session, f.user.passwordHash) } : {}) }, body: JSON.stringify(payload) });
      const payload = { body: f.input.body, intentId: f.input.intentId, conversationId: f.conversation.id, to: f.contact.phone };
      assert.equal((await channels.POST(request(payload), { params: Promise.resolve({ id: f.channel.id }) })).status, 200);
      assert.equal((await conversations.POST(request(payload), { params: Promise.resolve({ id: f.conversation.id }) })).status, 200);
      assert.equal(sends, 1);
      assert.equal((await conversations.POST(request(payload, false), { params: Promise.resolve({ id: f.conversation.id }) })).status, 401);
    });
    await t.test("standalone channel initiation is serialized before creating domain records", async () => {
      const f = await fixture(); let sent = 0;
      const delivery = createManualTextDelivery(database, async () => { sent++; return receipt(); });
      const input = { ...f.input, conversationId: undefined, to: "5548999999999" };
      const outcomes = await Promise.allSettled([delivery.send(input), delivery.send(input)]);
      assert(outcomes.some(value => value.status === "fulfilled")); assert.equal(sent, 1);
      assert.equal(await db.contact.count({ where: { companyId: f.company.id, phone: input.to } }), 1);
      const row = await db.manualTextSendIntent.findUniqueOrThrow({ where: { companyId_intentId: { companyId: f.company.id, intentId: input.intentId } } });
      assert.equal(await db.message.count({ where: { conversationId: row.conversationId! } }), 1);
    });
  } finally { failHistory = null; failReceipts = false; failReset = false; allWritesAfterDispatch = false; globalThis.fetch = originalFetch; await peer.$disconnect(); await db.$disconnect(); }
});
