import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { prepareAutomaticAiDispatch } from "./automatic-ai-dispatch";
import { createHumanConversationAuthorityService } from "./human-conversation-authority.service";
import { createConversationAuthorityService, conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { authorityStorage } from "./conversation-authority-storage";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("automatic AI dispatch is fenced against real PostgreSQL authority/configuration transitions", { timeout: 120_000 }, async t => {
  assert.equal(process.env.AUTHORITY_POSTGRES_TEST, "1");
  const url = new URL(process.env.AUTHORITY_TEST_DATABASE_URL!);
  assert.equal(url.protocol, "postgresql:"); assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.equal(url.pathname, "/qevora_authority_test"); assert(!url.searchParams.has("host"));
  const adminUrl = new URL(url); adminUrl.pathname = "/postgres";
  const admin = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } }, log: [] });
  const name = "qevora_authority_dispatch_test_" + randomUUID().replaceAll("-", "");
  await admin.$executeRawUnsafe(`CREATE DATABASE "${name}" TEMPLATE qevora_authority_test`);
  url.pathname = "/" + name;
  const oldEnv = { DATABASE_URL: process.env.DATABASE_URL, OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENCREDIT_CLT_AI_ENABLED: process.env.OPENCREDIT_CLT_AI_ENABLED, CLT_CHECK_AUTO_REPLY_ENABLED: process.env.CLT_CHECK_AUTO_REPLY_ENABLED };
  process.env.DATABASE_URL = url.toString(); process.env.OPENAI_API_KEY = "synthetic-only";
  process.env.OPENCREDIT_CLT_AI_ENABLED = "false"; process.env.CLT_CHECK_AUTO_REPLY_ENABLED = "false";
  const { prisma: db } = await import("./db");
  const { maybeSendAutomaticAiReply, updateConversationAiMode, shouldAutoReply } = await import("./ai-attendant.service");
  const database = { db, provider: "postgresql" as const };
  const peerUrl = new URL(url); peerUrl.searchParams.set("application_name", name);
  const peer = new PrismaClient({ datasources: { db: { url: peerUrl.toString() } }, log: [] });
  const originalFetch = globalThis.fetch;
  let openai = async () => {}, meta = async () => {}, sends = 0;
  globalThis.fetch = async input => {
    const endpoint = String(input);
    if (endpoint === "https://api.openai.com/v1/responses") {
      await openai();
      return Response.json({ output_text: JSON.stringify({ summary: "Synthetic", temperature: "WARM", nextAction: "Synthetic",
        suggestedReply: "Synthetic safe reply", confidence: 90, shouldTransferToHuman: false, tags: [] }) });
    }
    if (endpoint.startsWith("https://graph.facebook.com/")) {
      sends++; await meta(); return Response.json({ messages: [{ id: "wamid.synthetic." + randomUUID() }] });
    }
    throw Error("REAL_NETWORK_FORBIDDEN");
  };
  async function fixture() {
    const company = await db.company.create({ data: { name: "Synthetic dispatch", aiMode: "AUTO", cltChatbotEnabled: false } });
    const user = await db.user.create({ data: { companyId: company.id, name: "Synthetic", role: "ADMIN",
      email: randomUUID() + "@invalid.test", passwordHash: "not-a-login" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5547999999999", normalizedPhone: "5547999999999" } });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider: "meta", type: "whatsapp", status: "ACTIVE",
      phoneNumberId: randomUUID(), accessToken: "synthetic", appSecret: "synthetic-hmac" } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, lastInboundMessageAt: new Date() } });
    await db.message.create({ data: { conversationId: conversation.id, direction: "inbound", body: "Synthetic", type: "text" } });
    const scope = { companyId: company.id, channelId: channel.id, conversationId: conversation.id };
    return { company, user, contact, channel, conversation, scope };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function take(f: Fixture) {
    await createHumanConversationAuthorityService(database).execute({ kind: "CLAIM_SELF", companyId: f.company.id,
      conversationId: f.conversation.id, actorUserId: f.user.id, logicalKey: randomUUID(), expectation: { kind: "ABSENT" } });
  }
  async function chatbot(f: Fixture) {
    const storage = authorityStorage(database), core = conversationAuthorityTransactionCore(database);
    await storage.transaction(async tx => {
      await storage.lockConversation(tx, f.company.id, f.conversation.id);
      const cmd = { ...f.scope, actorUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" };
      await core.initialize({ ...cmd, state: "HUMAN_QUEUE" })(tx);
      const flow = await tx.chatbotFlow.create({ data: { companyId: f.company.id, name: "Synthetic" } });
      const version = await tx.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id, number: 1, definition: "{}" } });
      const campaign = await tx.campaign.create({ data: { companyId: f.company.id, channelId: f.channel.id,
        createdById: f.user.id, name: "Synthetic", message: "Synthetic" } });
      const recipient = await tx.campaignRecipient.create({ data: { campaignId: campaign.id, contactId: f.contact.id,
        conversationId: f.conversation.id, phone: f.contact.phone } });
      await tx.chatbotSession.create({ data: { ...f.scope, contactId: f.contact.id, flowId: flow.id, flowVersionId: version.id,
        campaignId: campaign.id, campaignRecipientId: recipient.id, activeConversationId: f.conversation.id, currentStepId: "proposal", runtimeActorId: f.user.id,
        expiresAt: new Date(Date.now() + 60_000) } });
      await core.admitVerifiedChatbot({ ...cmd, logicalKey: randomUUID(), expectedGeneration: BigInt(0) })(tx);
    });
  }
  async function button(f: Fixture, text: string) {
    const { authenticateMetaInboundBatch } = await import("./meta-inbound-provenance");
    const { persistInboundMessage } = await import("./meta-reply-ingestion");
    const rawBody = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: f.channel.phoneNumberId },
      messages: [{ id: "wamid.synthetic." + randomUUID(), from: f.contact.phone, type: "text", text: { body: text }, timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }] });
    const [item] = await authenticateMetaInboundBatch({ db, rawBody,
      signature: "sha256=" + createHmac("sha256", "synthetic-hmac").update(rawBody).digest("hex") });
    const { input, capability } = item;
    await persistInboundMessage(db, { conversationId: f.conversation.id, direction: "inbound", senderType: "customer", body: input.body,
      type: "text", providerMessageId: input.providerMessageId }, { ...f.scope, contactId: f.contact.id,
      senderPhone: input.phone, metadata: input.replyMetadata }, f.company.id, capability);
  }
  try {
    for (const change of ["human", "human-and-pause", "pause", "company-mode", "conversation-mode", "chatbot", "resolved"]) {
      await t.test(`${change} during real AI preparation discards the prepared reply`, async () => {
        const f = await fixture(), entered = deferred(), release = deferred(); const before = sends;
        openai = async () => { entered.resolve(); await release.promise; };
        const reply = maybeSendAutomaticAiReply(f.scope);
        try {
          await Promise.race([entered.promise, reply.then(() => { throw Error("SYNTHETIC_PREPARATION_NOT_REACHED"); })]);
          if (change === "human" || change === "human-and-pause") await take(f);
          if (change === "human-and-pause") await updateConversationAiMode({ ...f.scope, paused: true });
          if (change === "pause") await updateConversationAiMode({ ...f.scope, paused: true });
          if (change === "company-mode") await db.company.update({ where: { id: f.company.id }, data: { aiMode: "OFF" } });
          if (change === "conversation-mode") await updateConversationAiMode({ ...f.scope, mode: "COPILOT" });
          if (change === "chatbot") await chatbot(f);
          if (change === "resolved") await db.conversation.update({ where: { id: f.conversation.id }, data: { status: "RESOLVED" } });
        } finally { release.resolve(); await reply; }
        assert.equal(await reply, null); assert.equal(sends, before); openai = async () => {};
      });
    }
    await t.test("normal AUTO and assigned AUTO remain legitimate; human manual sending remains available", async () => {
      const f = await fixture(); await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.user.id } });
      const before = sends; assert(await maybeSendAutomaticAiReply(f.scope)); assert.equal(sends, before + 1);
      await take(f);
      const { withCltHumanSend } = await import("./chatbot-clt-outbound-policy");
      let manual = 0; await withCltHumanSend(db, f.scope, f.user.id, async () => { manual++; }); assert.equal(manual, 1);
    });
    for (const text of ["Conferir", "Verificar", "Bloquear"]) await t.test(`${text}: fixed response preserves company OFF exception and individual pause`, async () => {
      const f = await fixture(); await button(f, text);
      await db.company.update({ where: { id: f.company.id }, data: { aiMode: "OFF", cltCheckAutoReplyEnabled: true } });
      const before = sends; assert(await maybeSendAutomaticAiReply(f.scope)); assert.equal(sends, before + 1);
      await updateConversationAiMode({ ...f.scope, paused: true }); assert.equal(await maybeSendAutomaticAiReply(f.scope), null);
      await updateConversationAiMode({ ...f.scope, paused: false, mode: "OFF" }); assert.equal(await maybeSendAutomaticAiReply(f.scope), null);
      if (text !== "Bloquear") {
        await updateConversationAiMode({ ...f.scope, mode: null });
        await db.company.update({ where: { id: f.company.id }, data: { cltCheckAutoReplyEnabled: false } });
        assert.equal(await maybeSendAutomaticAiReply(f.scope), null);
      }
      assert.equal(sends, before + 1);
    });
    for (const transition of ["legacy-human", "native-human", "pause", "company-mode"]) await t.test(`${transition}: request initiation is serialized; network response does not hold the lock`, async () => {
      const f = await fixture(), entered = deferred(), release = deferred(), requestStarted = deferred(), providerResponse = deferred();
      const command = { ...f.scope, actorUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" };
      if (transition === "native-human") {
        const authority = createConversationAuthorityService(database);
        await authority.initialize({ ...command, state: "HUMAN_QUEUE" });
        await authority.transition({ ...command, logicalKey: randomUUID(), expectedGeneration: BigInt(0), state: "AI" });
      }
      const prepared = await prepareAutomaticAiDispatch(database, f.scope);
      const sending = prepared.dispatch({ channel: f.channel, policy: shouldAutoReply,
        validate: async () => { entered.resolve(); await release.promise; return true; },
        send: () => { requestStarted.resolve(); return providerResponse.promise; } });
      await entered.promise;
      const takeover = transition === "pause" ? peer.conversation.update({ where: { id: f.conversation.id }, data: { aiPaused: true } })
        : transition === "company-mode" ? peer.company.update({ where: { id: f.company.id }, data: { aiMode: "OFF" } })
        : transition === "native-human" ? createConversationAuthorityService({ db: peer, provider: "postgresql" }).transition({
          ...command, logicalKey: randomUUID(), expectedGeneration: BigInt(1), state: "HUMAN", ownerUserId: f.user.id })
        : createHumanConversationAuthorityService({ db: peer, provider: "postgresql" }).execute({ kind: "CLAIM_SELF",
        companyId: f.company.id, conversationId: f.conversation.id, actorUserId: f.user.id, logicalKey: randomUUID(), expectation: { kind: "ABSENT" } });
      // PrismaPromise is lazy; attach now so even direct updates actually compete for the lock.
      const concurrent = Promise.resolve(takeover);
      void concurrent.catch(() => {});
      try {
        // Synchronize on PostgreSQL's observable lock wait, not on a guessed delay.
        const deadline = Date.now() + 2000; let waiting = false;
        while (!waiting && Date.now() < deadline) {
          const [row] = await admin.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE application_name = ${name} AND wait_event_type = 'Lock') AS waiting`;
          waiting = row.waiting;
        }
        assert(waiting, "human transition must wait for the guarded request initiation");
        release.resolve(); await requestStarted.promise; await concurrent;
        if (transition === "pause") assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).aiPaused, true);
        else if (transition === "company-mode") assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).aiMode, "OFF");
        else assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.conversation.id } })).state, "HUMAN");
      } finally { release.resolve(); providerResponse.resolve(); }
      assert(await sending);
    });
    await t.test("cross-company scope and channel substitution cannot send", async () => {
      const f = await fixture(), other = await fixture(); let sent = false;
      const wrong = await prepareAutomaticAiDispatch(database, { ...f.scope, companyId: other.company.id });
      assert.equal(await wrong.dispatch({ channel: f.channel, policy: shouldAutoReply, send: async () => { sent = true; } }), null);
      const prepared = await prepareAutomaticAiDispatch(database, f.scope);
      assert.equal(await prepared.dispatch({ channel: other.channel, policy: shouldAutoReply, send: async () => { sent = true; } }), null);
      assert.equal(sent, false);
    });
    await t.test("unbound legacy conversation keeps the existing single-channel fallback", async () => {
      const f = await fixture(); await db.conversation.update({ where: { id: f.conversation.id }, data: { channelId: null } });
      const before = sends; assert(await maybeSendAutomaticAiReply(f.scope)); assert.equal(sends, before + 1);
      await db.channel.create({ data: { companyId: f.company.id, name: "Synthetic alternative", provider: "meta", type: "whatsapp", status: "ACTIVE" } });
      await assert.rejects(maybeSendAutomaticAiReply(f.scope)); assert.equal(sends, before + 1);
    });
    await t.test("provider failure is attempted once and never replayed", async () => {
      const f = await fixture(), before = sends; meta = async () => { throw Error("SYNTHETIC_AMBIGUOUS_PROVIDER_RESULT"); };
      try { await assert.rejects(maybeSendAutomaticAiReply(f.scope)); assert.equal(sends, before + 1); }
      finally { meta = async () => {}; }
    });
  } finally {
    globalThis.fetch = originalFetch;
    await peer.$disconnect(); await db.$disconnect();
    for (const [key, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await admin.$executeRawUnsafe(`DROP DATABASE "${name}"`); await admin.$disconnect();
  }
});
