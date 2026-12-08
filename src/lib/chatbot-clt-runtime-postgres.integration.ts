import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient } from "@prisma/client";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_chatbot_test");
assert(!url.searchParams.has("host"));

async function main() {
  const { prisma: db } = await import("./db");
  const { createCltSessionRuntime } = await import("./chatbot-clt-session-runtime");
  const { configureCltCampaign, setCltCampaignEnabled } = await import("./chatbot-clt-admin-config");
  const { setCltCompanyEnabled } = await import("./chatbot-clt-company-control");
  const { mutateChatbotActivation } = await import("./chatbot-activation.service");
  const { revokeInvalidChatbotSessions } = await import("./chatbot-activation-revocation");
  const { cltBlocksAiSend, requireCltHumanSend, CltPilotSendConflict } = await import("./chatbot-clt-outbound-policy");
  const { assignConversationToUser, maybeAutoAssignConversation } = await import("./lead-assignment");
  const { createConversationAuthorityService } = await import("./conversation-authority.service");
  const { createOutboundOperationService } = await import("./outbound-operation.service");
  const { processCampaign } = await import("./campaigns");
  const { beginCltCampaignSend, finishCltCampaignSend } = await import("./chatbot-clt-campaign-send");
  // Match the existing provenance harness under Node 20 and tsx so the
  // webhook and lazy persistence use the same private capability issuer.
  await import("./meta-inbound-provenance");
  await import("./inbound-message");
  const webhook = await import("../app/api/webhooks/whatsapp/route");
  const reconcile = await import("../app/api/campaigns/clt-chatbot/reconcile/route");
  const { createSessionToken } = await import("./auth");
  const chatbotCenter = await import("../app/api/chatbot/center/route");
  const aiSettings = await import("../app/api/settings/ai/route");
  const companySettings = await import("../app/api/campaigns/clt-chatbot/company/route");
  const campaignSettings = await import("../app/api/campaigns/clt-chatbot/route");
  const originalFetch = globalThis.fetch;
  const database = { db, provider: "postgresql" as const };
  const secret = "synthetic-clt-webhook-secret";
  const requests: Array<{ phoneId: string; id: string; payload: { type: string; to: string; text?: { body: string };
    interactive?: { action: { buttons: { reply: { id: string; title: string } }[] } } } }> = [];
  let transportBarrier: (() => Promise<void>) | undefined;
  let uncertain = false;
  process.env.CAMPAIGN_DISPATCH_INTERVAL_SECONDS = "0";
  globalThis.fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(target.origin, "https://graph.facebook.com");
    assert.match(target.pathname, /^\/v[\d.]+\/clt-synthetic-[a-f0-9-]+\/messages$/);
    assert.equal(init?.method, "POST");
    const payload = JSON.parse(String(init?.body));
    const id = "wamid.synthetic." + randomUUID();
    requests.push({ phoneId: target.pathname.split("/")[2], id, payload });
    await transportBarrier?.();
    if (uncertain) throw new Error("Simulated timeout");
    return Response.json({ messages: [{ id }] });
  };
  after(async () => { globalThis.fetch = originalFetch; await db.$disconnect(); });

  async function fixture(title: "Conferir" | "Verificar" = "Conferir", options: { disabled?: boolean; realCampaign?: boolean; pendingCampaign?: boolean } = {}) {
    const company = await db.company.create({ data: { name: "Synthetic CLT company", aiMode: "OFF" } });
    const user = await db.user.create({ data: { name: "Synthetic admin", email: randomUUID() + "@invalid.test",
      companyId: company.id, passwordHash: "synthetic-password", role: "ADMIN" } });
    const agent = await db.user.create({ data: { name: "Synthetic attendant", email: randomUUID() + "@invalid.test",
      companyId: company.id, passwordHash: "synthetic-password", role: "AGENT" } });
    const phone = "5547999999999";
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone, normalizedPhone: phone } });
    const channel = await db.channel.create({ data: { companyId: company.id, provider: "meta", type: "whatsapp",
      status: "ACTIVE", name: "Synthetic", appSecret: secret, accessToken: "synthetic-meta-token",
      phoneNumberId: "clt-synthetic-" + randomUUID(), wabaId: randomUUID() } });
    const campaign = await db.campaign.create({ data: { companyId: company.id, channelId: channel.id, createdById: user.id,
      name: "Synthetic CLT campaign", message: "Synthetic", messageType: "TEMPLATE", templateName: "synthetic_clt",
      templateLanguage: "pt_BR", total: 1 } });
    await db.metaTemplate.create({ data: { companyId: company.id, wabaId: channel.wabaId!, name: campaign.templateName!,
      language: campaign.templateLanguage!, metaStatus: "APPROVED", operationalStatus: "READY",
      components: JSON.stringify([{ type: "BODY", text: "Synthetic" }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: title }] }]) } });
    const admin = { companyId: company.id, actorUserId: user.id, campaignId: campaign.id };
    await setCltCompanyEnabled(database, { ...admin, enabled: true });
    const configured = await configureCltCampaign(db, { ...admin, buttonTitle: title });
    assert.equal(configured.enabled, false);
    const setEnabled = (enabled: boolean) => setCltCampaignEnabled(database, { ...admin, enabled });
    if (!options.disabled) await setEnabled(true);

    let recipient = await db.campaignRecipient.create({ data: { campaignId: campaign.id, contactId: contact.id, phone } });
    if (options.realCampaign) {
      if (options.disabled) await processCampaign(campaign.id);
      else await Promise.all([processCampaign(campaign.id), processCampaign(campaign.id)]);
      recipient = await db.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } });
      assert.equal(recipient.status, "SENT", recipient.errorMessage ?? "campaign must be sent");
      assert(recipient.providerMessageId);
    } else {
      const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id } });
      if (options.pendingCampaign) {
        recipient = await db.campaignRecipient.update({ where: { id: recipient.id }, data: { conversationId: conversation.id } });
      } else {
        const providerMessageId = "wamid.synthetic.source." + randomUUID();
        await db.message.create({ data: { conversationId: conversation.id, direction: "outbound", type: "template",
          body: "Synthetic template", providerMessageId, templateName: campaign.templateName, templateLanguage: campaign.templateLanguage } });
        recipient = await db.campaignRecipient.update({ where: { id: recipient.id },
          data: { conversationId: conversation.id, providerMessageId, status: "SENT", sentAt: new Date() } });
      }
    }
    const scope = { companyId: company.id, channelId: channel.id, conversationId: recipient.conversationId! };
    const dto = () => db.chatbotSession.findFirst({ where: scope });
    const owner = () => db.conversationAuthority.findFirst({ where: scope });
    const thread = () => db.conversation.findUniqueOrThrow({ where: { id: scope.conversationId } });
    const sent = () => requests.filter(row => row.phoneId === channel.phoneNumberId);
    const send = async (input: Record<string, unknown>, expected = 200, sign = true, via = channel.phoneNumberId) => {
      const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages",
        value: { metadata: { phone_number_id: via }, messages: [{ id: "wamid.in." + randomUUID(), from: phone,
          timestamp: String(Math.floor(Date.now() / 1000)), ...input }] } }] }] });
      const signature = sign ? "sha256=" + createHmac("sha256", secret).update(raw).digest("hex") : "sha256=invalid";
      const result = await webhook.POST(new NextRequest("https://synthetic.invalid/api/webhooks/whatsapp", {
        method: "POST", body: raw, headers: { "Content-Type": "application/json", "x-hub-signature-256": signature }
      }));
      assert.equal(result.status, expected, await result.text());
    };
    const start = (overrides: Record<string, unknown> = {}, expected = 200, sign = true) => send({
      type: "button", context: { id: recipient.providerMessageId }, button: { payload: title.toUpperCase(), text: title }, ...overrides
    }, expected, sign);
    const option = (id: string, context = sent().at(-1)?.id, timestamp?: string) => send({ type: "interactive",
      context: { id: context }, interactive: { type: "button_reply", button_reply: { id, title: id } },
      ...(timestamp ? { timestamp } : {}) });
    const text = (body: string, timestamp?: string) => send({ type: "text", text: { body }, ...(timestamp ? { timestamp } : {}) });
    const drain = async (times = 2) => {
      // Construct a fresh runtime to prove the queue and session survive restart.
      const worker = createCltSessionRuntime(database);
      const errors: unknown[] = [];
      for (let i = 0; i < times; i++) await worker.drain(error => errors.push(error));
      if (errors.length) throw errors[0];
    };
    return { company, user, agent, contact, channel, campaign, recipient, scope, dto, owner, thread, sent, start, option, text, drain, setEnabled };
  }

  function sessionRequest(path: string, actor: Awaited<ReturnType<typeof fixture>>["user"], method = "GET", body?: object) {
    const cookie = "crm_session=" + createSessionToken({
      id: actor.id, companyId: actor.companyId, name: actor.name, email: actor.email,
      role: actor.role as "ADMIN" | "SUPERVISOR" | "AGENT"
    }, actor.passwordHash);
    return new NextRequest("https://synthetic.invalid" + path, {
      method, headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
  }

  test("automation centers enforce roles, scope and persistence using the existing controls", async () => {
    const f = await fixture("Verificar", { disabled: true });
    const other = await fixture();
    const supervisor = await db.user.create({ data: { companyId: f.company.id, name: "Supervisor",
      email: randomUUID() + "@invalid.test", role: "SUPERVISOR", passwordHash: "synthetic" } });
    const centerPath = "/api/chatbot/center";
    const aiPath = "/api/settings/ai";
    const generalPath = "/api/campaigns/clt-chatbot/company";
    const campaignPath = "/api/campaigns/clt-chatbot";
    const read = async () => {
      const response = await chatbotCenter.GET(sessionRequest(centerPath, f.user));
      assert.equal(response.status, 200);
      return response.json();
    };

    assert.equal((await chatbotCenter.GET(new NextRequest("https://synthetic.invalid" + centerPath))).status, 401);
    for (const actor of [f.agent, supervisor]) {
      assert.equal((await chatbotCenter.GET(sessionRequest(centerPath, actor))).status, 403);
      assert.equal((await aiSettings.PATCH(sessionRequest(aiPath, actor, "PATCH", { mode: "AUTO" }))).status, 403);
      const allowed = await aiSettings.GET(sessionRequest(aiPath, actor));
      assert.deepEqual(await allowed.json(), { settings: { mode: "OFF" } });
    }

    const legacy = process.env.CLT_CHECK_AUTO_REPLY_ENABLED;
    process.env.CLT_CHECK_AUTO_REPLY_ENABLED = "true";
    try {
      const initial = await aiSettings.GET(sessionRequest(aiPath, f.user));
      assert.equal(initial.status, 200);
      assert.equal((await initial.json()).settings.checkAutoReplyEnabled, true);
      const changed = await aiSettings.PATCH(sessionRequest(aiPath, f.user, "PATCH", {
        mode: "HYBRID", instructions: "Instrução sintética", checkAutoReplyOverride: false
      }));
      assert.equal(changed.status, 200);
      const persisted = await aiSettings.GET(sessionRequest(aiPath, f.user));
      assert.deepEqual((await persisted.json()).settings, {
        mode: "HYBRID", instructions: "Instrução sintética", checkAutoReplyOverride: false,
        checkAutoReplyEnabled: false, providerConfigured: Boolean(process.env.OPENAI_API_KEY)
      });
      const foreign = await aiSettings.GET(sessionRequest(aiPath, other.user));
      assert.equal((await foreign.json()).settings.checkAutoReplyEnabled, true);
      assert.equal((await aiSettings.PATCH(sessionRequest(aiPath, f.user, "PATCH", { companyId: other.company.id, checkAutoReplyOverride: false }))).status, 400);
    } finally {
      if (legacy === undefined) delete process.env.CLT_CHECK_AUTO_REPLY_ENABLED;
      else process.env.CLT_CHECK_AUTO_REPLY_ENABLED = legacy;
    }

    let data = await read();
    assert.deepEqual(data.campaigns.map((row: { campaignId: string }) => row.campaignId), [f.campaign.id]);
    assert.equal(data.campaigns[0].optionId, "VERIFICAR");
    assert.equal(data.campaigns[0].enabled, false);
    assert.equal(data.flows[0].version, 1);
    assert.equal(data.cltDefinition.entryStepId, "proposal");
    assert.equal(data.metrics.total, 0);
    assert.equal((await campaignSettings.PATCH(sessionRequest(campaignPath, other.user, "PATCH", { campaignId: f.campaign.id, enabled: true }))).status, 404);
    assert.equal((await campaignSettings.PATCH(sessionRequest(campaignPath, f.user, "PATCH", { campaignId: f.campaign.id, enabled: true }))).status, 200);
    data = await read();
    assert.equal(data.campaigns[0].enabled, true);

    assert.equal((await companySettings.PATCH(sessionRequest(generalPath, f.user, "PATCH", { enabled: false }))).status, 200);
    data = await read();
    assert.equal(data.enabled, false);
    assert.equal(data.campaigns[0].enabled, false);
    assert.equal((await companySettings.PATCH(sessionRequest(generalPath, f.user, "PATCH", { enabled: true }))).status, 200);
    assert.equal((await read()).campaigns[0].enabled, false);
    assert.equal((await db.cltChatbotCampaignBinding.findFirstOrThrow({ where: { campaignId: other.campaign.id } })).enabled, true);
  });

  test("the fixed CHECK reply observes the saved override even in OFF mode and honors conversation pause", async () => {
    const f = await fixture("Conferir", { disabled: true });
    const { maybeSendAutomaticAiReply } = await import("./ai-attendant.service");
    const inbound = await db.message.create({ data: {
      conversationId: f.scope.conversationId, direction: "inbound", type: "button", body: "Verificar",
      providerMessageId: "wamid.synthetic.check." + randomUUID(), metaReplySnapshot: "{}"
    } });
    await db.conversation.update({
      where: { id: f.scope.conversationId }, data: { inboundEventSequence: BigInt(1), lastInboundMessageAt: new Date() }
    });
    await db.conversationInboundEvent.create({ data: {
      ...f.scope, contactId: f.contact.id, messageId: inbound.id, sequence: BigInt(1),
      provenanceKind: "META_WEBHOOK_HMAC_SHA256_VERIFIED", provenanceVersion: 1
    } });
    const setOverride = (checkAutoReplyOverride: boolean) => aiSettings.PATCH(
      sessionRequest("/api/settings/ai", f.user, "PATCH", { checkAutoReplyOverride })
    );

    assert.equal((await setOverride(false)).status, 200);
    assert.equal(await maybeSendAutomaticAiReply(f.scope), null);
    assert.equal(f.sent().length, 0);
    assert.equal((await setOverride(true)).status, 200);
    await db.conversation.update({ where: { id: f.scope.conversationId }, data: { aiPaused: true } });
    assert.equal(await maybeSendAutomaticAiReply(f.scope), null);
    assert.equal(f.sent().length, 0);
    await db.conversation.update({ where: { id: f.scope.conversationId }, data: { aiPaused: false } });
    await maybeSendAutomaticAiReply(f.scope);
    assert.equal(f.sent().length, 1);
    assert.match(f.sent()[0].payload.text?.body ?? "", /^Perfeito! Vamos verificar/);
  });


  test("real campaign path sends once, starts unassigned, and a signed Conferir leads to agent with competitor offer", async () => {
    const f = await fixture("Conferir", { realCampaign: true });
    assert.equal(f.sent().length, 1);
    assert.equal((await f.thread()).agentId, null);
    await f.start({}, 403, false);
    assert.equal(await f.dto(), null);
    const duplicate = { id: "wamid.synthetic.duplicate." + randomUUID() };
    await Promise.all([f.start(duplicate), f.start(duplicate)]);
    assert.equal((await f.owner())?.state, "CHATBOT");
    await f.drain(1);
    await Promise.all([f.drain(1), f.drain(1)]);
    assert.deepEqual(f.sent().at(-1)?.payload.interactive?.action.buttons.map(button => button.reply.title),
      ["Já recebi", "Ainda não recebi", "Falar com atendente"]);
    assert.equal(f.sent().length, 2);
    await f.option("clt_received");
    await f.drain();
    await f.text("R$ 3.000 em 12 parcelas de R$ 290");
    await f.drain();
    assert.equal(JSON.parse((await f.dto())!.runtimeState!).variables.competitor_offer, "R$ 3.000 em 12 parcelas de R$ 290");
    assert.match(f.sent().at(-1)?.payload.text?.body ?? "", /nossa equipe.*😊/);
    assert.equal((await f.dto())?.closureReason, "HUMAN_HANDOFF");
    const center = await chatbotCenter.GET(sessionRequest("/api/chatbot/center", f.user));
    const overview = await center.json();
    assert.deepEqual(overview.metrics, { total: 1, active: 0, handoff: 1 });
    assert.equal(overview.sessions[0].closureReason, "HUMAN_HANDOFF");
    assert(!("runtimeState" in overview.sessions[0]));
    assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
    assert.equal((await f.thread()).status, "PENDING");
    assert.equal((await f.thread()).aiPaused, true);
    await f.start();
    await f.drain();
    assert.equal(f.sent().length, 4);
  });

  function barrier() {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    return { ready, release };
  }
  async function waitForBarrier(promise: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("LOCK_TEST_BARRIER_NOT_REACHED")), 3000); })]); }
    finally { clearTimeout(timer); }
  }

  for (const order of ["begin-first", "finish-first"] as const) {
    test("campaign lock order " + order + " preserves one receipt/history without a circular wait", async () => {
      const f = await fixture("Conferir", { pendingCampaign: true });
      await db.campaign.update({ where: { id: f.campaign.id }, data: { status: "SENDING" } });
      const input = { companyId: f.company.id, channelId: f.channel.id, campaignId: f.campaign.id,
        recipientId: f.recipient.id, contactId: f.contact.id, destination: f.contact.phone };
      const permit = await beginCltCampaignSend(input); assert(permit);
      const held = barrier(), resumeBegin = barrier(), finishEntered = barrier(), resumeFinish = barrier();
      const original = db.$transaction;
      let intercepted = false;
      // Delay only database work, never the simulated provider. The hook accepts
      // both the old combined transaction and the split creation phase.
      db.$transaction = ((callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options: Parameters<typeof original>[1]) =>
        original.call(db, tx => callback(new Proxy(tx, { get(target, property, receiver) {
          if (property !== "$queryRaw") return Reflect.get(target, property, receiver);
          return async (query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
            const result = await target.$queryRaw(query, ...values);
            const sql = "sql" in query ? query.sql : Array.from(query).join("");
            if (!intercepted && sql.includes('SELECT id FROM "Contact"')) {
              intercepted = true; held.release(); await resumeBegin.ready;
            }
            return result;
          };
        } })), options)) as typeof db.$transaction;
      const providerId = "wamid.synthetic.lock." + randomUUID();
      const persist = async (tx: Prisma.TransactionClient) => {
        finishEntered.release(); await resumeFinish.ready;
        await tx.message.create({ data: { conversationId: f.scope.conversationId, direction: "outbound", type: "template",
          body: "Synthetic template", providerMessageId: providerId, templateName: f.campaign.templateName,
          templateLanguage: f.campaign.templateLanguage } });
        const update = tx.contact.update({ where: { id: f.contact.id }, data: { lastMessage: "Synthetic template" } });
        resumeBegin.release();
        await update;
        await tx.campaignRecipient.update({ where: { id: f.recipient.id }, data: { status: "SENT", sentAt: new Date(),
          providerMessageId: providerId, conversationId: f.scope.conversationId } });
      };
      let begin: ReturnType<typeof beginCltCampaignSend> | undefined;
      let finish: ReturnType<typeof finishCltCampaignSend> | undefined;
      // Attach handlers immediately: a controlled pre-fix timeout must not create
      // an unhandled rejection while the other transaction is completing.
      const outcomes: Promise<PromiseSettledResult<unknown>>[] = [];
      const track = (promise: Promise<unknown>) => outcomes.push(promise.then(
        value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason })));
      try {
        if (order === "begin-first") {
          begin = beginCltCampaignSend(input); track(begin); await waitForBarrier(held.ready);
          finish = finishCltCampaignSend(permit, providerId, persist); track(finish); await waitForBarrier(finishEntered.ready);
        } else {
          finish = finishCltCampaignSend(permit, providerId, persist); track(finish); await waitForBarrier(finishEntered.ready);
          begin = beginCltCampaignSend(input); track(begin); await waitForBarrier(held.ready);
        }
        resumeFinish.release();
        const results = await Promise.all(outcomes);
        const failed = results.find(row => row.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
        assert.equal(await begin, undefined);
        await finish;
        await finishCltCampaignSend(permit, providerId, persist); // idempotent: persist is not called again.
        const operation = await db.outboundOperation.findUniqueOrThrow({ where: { id: permit.operationId } });
        assert.equal(operation.status, "SENT"); assert.equal(operation.providerMessageId, providerId);
        assert.equal(await db.message.count({ where: { conversationId: f.scope.conversationId, providerMessageId: providerId } }), 1);
        assert.equal(await db.conversation.count({ where: { contactId: f.contact.id, channelId: f.channel.id } }), 1);
        assert.equal((await db.campaignRecipient.findUniqueOrThrow({ where: { id: f.recipient.id } })).status, "SENT");
        assert.equal(f.sent().length, 0); // helpers have no transport; the original real-campaign test covers sending.
      } finally {
        resumeBegin.release(); resumeFinish.release();
        await Promise.all(outcomes);
        db.$transaction = original;
      }
    });
  }

  for (const change of ["closure", "disable"] as const) test("campaign preparation rechecks " + change + " after creation commit", async () => {
    const f = await fixture("Conferir", { pendingCampaign: true });
    await db.campaign.update({ where: { id: f.campaign.id }, data: { status: "SENDING" } });
    const committed = barrier(), resume = barrier(), original = db.$transaction;
    let paused = false;
    db.$transaction = ((callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options: Parameters<typeof original>[1]) =>
      original.call(db, callback, options).then(async result => {
        if (!paused) { paused = true; committed.release(); await resume.ready; }
        return result;
      })) as typeof db.$transaction;
    const starting = beginCltCampaignSend({ companyId: f.company.id, channelId: f.channel.id, campaignId: f.campaign.id,
      recipientId: f.recipient.id, contactId: f.contact.id, destination: f.contact.phone });
    const settled = starting.catch(() => undefined);
    try {
      await waitForBarrier(committed.ready);
      if (change === "closure") {
        const { updateConversationStatus } = await import("./conversation-status.service");
        await updateConversationStatus(database, { ...f.scope, actorUserId: f.user.id, status: "RESOLVED" });
      } else await f.setEnabled(false);
      resume.release();
      await assert.rejects(starting, error => error instanceof CltPilotSendConflict);
      assert.equal(await db.outboundOperation.count({ where: f.scope }), 0);
      assert.equal(f.sent().length, 0);
      assert.equal(await db.message.count({ where: { conversationId: f.scope.conversationId } }), 0);
    } finally { resume.release(); await settled; db.$transaction = original; }
  });

  test("signed CLT inbound arriving before campaign receipt is replayed without a second provider send", async () => {
    const f = await fixture("Conferir", { pendingCampaign: true });
    const entered = barrier(), release = barrier();
    transportBarrier = async () => { entered.release(); await release.ready; };
    const sending = processCampaign(f.campaign.id);
    try {
      await waitForBarrier(entered.ready);
      const [connections] = await db.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname=current_database() AND state='idle in transaction' AND pid<>pg_backend_pid()`;
      assert.equal(connections.count, 0, "the simulated provider response must not hold an open transaction");
      const context = { id: f.sent().at(-1)!.id }, id = "wamid.synthetic.early." + randomUUID();
      const inbound = { id, context, timestamp: String(Math.floor(Date.now() / 1000)) };
      // No history/receipt exists while the simulated Meta response is pending.
      await f.start(inbound, 503);
      assert.equal(await f.dto(), null);
      release.release(); await sending;
      transportBarrier = undefined;
      await f.start(inbound);
      await f.start(inbound);
      assert.equal(f.sent().length, 1);
      assert.equal(await db.message.count({ where: { conversationId: f.scope.conversationId, providerMessageId: context.id } }), 1);
      assert.equal(await db.chatbotSession.count({ where: f.scope }), 1);
      assert.equal((await f.owner())?.state, "CHATBOT");
    } finally {
      release.release(); transportBarrier = undefined; await sending;
      // drain() is intentionally global: do not leave this fixture's pending
      // CLT_START for a later test's worker to consume.
      const { updateConversationStatus } = await import("./conversation-status.service");
      await updateConversationStatus(database, { ...f.scope, actorUserId: f.user.id, status: "RESOLVED" });
    }
  });

  for (const [optionId, title] of [["clt_priority_amount", "Maior valor"], ["clt_priority_installment", "Menor parcela"],
    ["clt_priority_term", "Menor prazo"]]) {
    test("Verificar, no-memory answer and priority " + title, async () => {
      const f = await fixture("Verificar");
      await f.start(); await f.drain();
      const original = f.sent().at(-1)!.id;
      await f.option("clt_received"); await f.drain();
      await f.text("Não me lembro.");
      await f.drain();
      assert.deepEqual(f.sent().at(-1)?.payload.interactive?.action.buttons.map(button => button.reply.title),
        ["Maior valor", "Menor parcela", "Menor prazo"]);
      await f.option(optionId, original); // An old context cannot advance the new prompt.
      await f.drain();
      assert.equal((await f.dto())?.currentStepId, "priority");
      await f.option(optionId); await f.drain();
      assert.equal(JSON.parse((await f.dto())!.runtimeState!).variables.priority, title);
      assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
    });
  }

  for (const outcome of ["amount", "max", "human-first", "human-second"] as const) {
    test("commercial branch " + outcome, async () => {
      const f = await fixture();
      await f.start(); await f.drain();
      if (outcome === "human-first") {
        await f.option("clt_human"); await f.drain();
      } else {
        await f.option("clt_not_received"); await f.drain();
        await f.option(outcome === "amount" ? "clt_specific_amount" : outcome === "max" ? "clt_max_amount" : "clt_human_need");
        await f.drain();
        if (outcome === "amount") {
          await f.text("R$ 4000", String(Math.floor(Date.now() / 1000) - 60)); await f.drain();
          assert.equal((await f.dto())?.currentStepId, "amount");
          await f.text("R$ 5000"); await f.drain();
          assert.equal(JSON.parse((await f.dto())!.runtimeState!).variables.desired_amount, "R$ 5000");
        }
      }
      assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
      assert.match(f.sent().at(-1)?.payload.text?.body ?? "", /direcionar seu atendimento/);
    });
  }

  test("campaign with disabled CLT binding follows the legacy sender", async () => {
    const f = await fixture("Conferir", { disabled: true, realCampaign: true });
    assert.equal((await f.thread()).agentId, f.user.id);
    assert.equal(await f.owner(), null);
    assert.equal(f.sent().length, 1);
  });

  test("disabled binding, old click, cross-tenant source and admin boundary", async () => {
    const disabled = await fixture("Conferir", { disabled: true });
    const active = await fixture();
    await disabled.start(); await disabled.drain();
    assert.equal(await disabled.dto(), null);
    await active.start({ timestamp: String(Math.floor(Date.now() / 1000) - 600) });
    await active.start({ context: { id: disabled.recipient.providerMessageId } });
    await active.drain();
    assert.equal(await active.dto(), null);
    assert.equal(active.sent().length, 0);
    await assert.rejects(setCltCampaignEnabled(database, { companyId: disabled.company.id, actorUserId: disabled.user.id,
      campaignId: active.campaign.id, enabled: false }), /BINDING_NOT_FOUND/);
    await assert.rejects(setCltCampaignEnabled(database, { companyId: active.company.id, actorUserId: active.agent.id,
      campaignId: active.campaign.id, enabled: false }), /FORBIDDEN/);
  });

  test("company emergency stop fences pending messages, isolates tenants and requires explicit campaign reactivation", async () => {
    const f = await fixture();
    const other = await fixture();
    await f.start(); await f.drain(1);
    await assert.rejects(setCltCompanyEnabled(database, { companyId: f.company.id, actorUserId: other.user.id, enabled: false }), /FORBIDDEN/);
    await setCltCompanyEnabled(database, { companyId: f.company.id, actorUserId: f.user.id, enabled: false });
    await assert.rejects(f.setEnabled(true), /COMPANY_CHATBOT_DISABLED/);
    await f.drain();
    assert.equal(f.sent().length, 0);
    assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
    await setCltCompanyEnabled(database, { companyId: f.company.id, actorUserId: f.user.id, enabled: true });
    assert.equal((await db.cltChatbotCampaignBinding.findFirstOrThrow({ where: { campaignId: f.campaign.id } })).enabled, false);
    await other.start(); await other.drain();
    assert.equal(other.sent().length, 1);
  });

  test("legacy shutdown recovery closes an active session after the audited ADMIN becomes AGENT", async () => {
    const f = await fixture(); await f.start();
    assert.equal((await f.dto())?.status, "ACTIVE");
    const before = f.sent().length;
    const fault = db.$extends({ query: { cltChatbotCampaignBinding: { async updateMany({ args, query }) {
      if (args.where?.companyId === f.company.id) throw Error("SYNTHETIC_STOP_AFTER_GATE");
      return query(args);
    } } } });
    const actor = { companyId: f.company.id, actorUserId: f.user.id };
    const stop = await mutateChatbotActivation({ db: fault as unknown as PrismaClient, provider: "postgresql" }, actor, {
      scope: "GENERAL", enabled: false, expectedRevision: 1, requestId: randomUUID() });
    assert.equal(stop.cleanupPending, true);
    await db.user.update({ where: { id: f.user.id }, data: { role: "AGENT" } });
    assert.equal(await revokeInvalidChatbotSessions(database, { ...actor, scope: "GENERAL" }), false);
    assert.equal((await f.dto())?.status, "CLOSED");
    assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
    assert.equal((await f.thread()).agentId, null);
    assert.equal((await db.chatbotActivationEvent.findUniqueOrThrow({ where: { id: stop.eventId } })).actorUserId, f.user.id);
    assert.equal((await db.cltChatbotCampaignBinding.findFirstOrThrow({ where: { companyId: f.company.id, campaignId: f.campaign.id } })).enabled, false);
    await f.drain(); assert.equal(f.sent().length, before);
  });

  test("pause cancels pending jobs before network dispatch and hands off", async () => {
    const f = await fixture();
    await f.start(); await f.drain(1);
    await f.setEnabled(false);
    await f.drain();
    assert.equal(f.sent().length, 0);
    assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
    const operation = await db.outboundOperation.findFirstOrThrow({ where: { ...f.scope, origin: "CHATBOT" } });
    assert.equal(operation.status, "CANCELED");
  });

  test("takeover during provider call changes authority and fences human, AI, round robin and AutoStart", async () => {
    const f = await fixture();
    const { maybeSendAutomaticAiReply } = await import("./ai-attendant.service");
    const activated = await aiSettings.PATCH(sessionRequest("/api/settings/ai", f.user, "PATCH", { checkAutoReplyOverride: true }));
    assert.equal(activated.status, 200);
    await f.start(); await f.drain(1);
    assert.equal(await maybeSendAutomaticAiReply(f.scope), null);
    await db.leadAssignmentSetting.create({ data: { companyId: f.company.id, mode: "ROUND_ROBIN" } });
    assert.equal(await maybeAutoAssignConversation(f.scope), null);
    assert.equal(await cltBlocksAiSend(db, f.scope), true);
    await assert.rejects(requireCltHumanSend(db, f.scope, f.agent.id), /Atendimento CLT/);
    const authority = (await f.owner())!;
    const operations = createOutboundOperationService(database);
    await assert.rejects(operations.prepare({ ...f.scope, origin: "CAMPAIGN", actorUserId: f.user.id,
      expectedGeneration: authority.generation, logicalKey: randomUUID(), payload: {} }), /AUTHORITY_DENIED/);
    await assert.rejects(operations.prepare({ ...f.scope, origin: "AI", expectedGeneration: authority.generation,
      logicalKey: randomUUID(), payload: {} }), /AUTHORITY_DENIED/);
    let entered!: () => void;
    let free!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { free = resolve; });
    transportBarrier = () => { entered(); return held; };
    const send = f.drain(1);
    try {
      await Promise.race([waiting, send.then(() => { throw new Error("dispatch was never reached"); })]);
      await assignConversationToUser({ ...f.scope, assignedToUserId: f.agent.id, assignedByUserId: f.agent.id });
      assert.equal((await f.owner())?.state, "HUMAN");
      assert.equal((await f.dto())?.status, "CLOSED");
      await assert.rejects(requireCltHumanSend(db, f.scope, f.agent.id), /Atendimento CLT/);
    } finally {
      free();
      transportBarrier = undefined;
      await send;
    }
    await requireCltHumanSend(db, f.scope, f.agent.id);
    await f.text("Depois da transferência");
    await f.drain();
    assert.equal(f.sent().length, 1);
  });

  test("closure during final provider call preserves receipt without resurrecting handoff after reopen", async () => {
    const f = await fixture();
    const { updateConversationStatus } = await import("./conversation-status.service");
    await f.start(); await f.drain();
    await f.option("clt_human"); await f.drain(1);
    let entered!: () => void, free!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { free = resolve; });
    transportBarrier = () => { entered(); return held; };
    const send = f.drain(1);
    try {
      await Promise.race([waiting, send.then(() => { throw new Error("dispatch was never reached"); })]);
      await updateConversationStatus(database, { ...f.scope, actorUserId: f.user.id, status: "RESOLVED" });
      const inFlight = await db.outboundOperation.findFirstOrThrow({ where: { ...f.scope, status: "DISPATCHING" } });
      assert(inFlight.activeSlot); assert(inFlight.reservationToken);
      await updateConversationStatus(database, { ...f.scope, actorUserId: f.user.id, status: "OPEN" });
      await db.leadAssignmentSetting.create({ data: { companyId: f.company.id, mode: "ROUND_ROBIN" } });
      await db.userAvailability.upsert({ where: { userId: f.agent.id }, create: { userId: f.agent.id,
        companyId: f.company.id, status: "ONLINE" }, update: { status: "ONLINE" } });
    } finally {
      free(); transportBarrier = undefined; await send;
    }
    assert.equal((await f.dto())?.status, "CLOSED");
    assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
    assert.equal((await f.thread()).agentId, null);
    assert.equal((await f.thread()).aiPaused, true);
    const recorded = await db.outboundOperation.findMany({ where: { ...f.scope, origin: "CHATBOT" } });
    assert(recorded.every(operation => operation.status === "SENT"));
    await f.drain();
    assert.equal(f.sent().length, 2);
  });

  test("existing AI authority prevents admission", async () => {
    const f = await fixture();
    const service = createConversationAuthorityService(database);
    const command = { ...f.scope, actorUserId: f.user.id, reason: "CLT_TEST", logicalKey: randomUUID() };
    await service.initialize({ ...command, state: "HUMAN_QUEUE" });
    await service.transition({ ...command, logicalKey: randomUUID(), state: "AI", expectedGeneration: BigInt(0) });
    await f.start(); await f.drain();
    assert.equal(await f.dto(), null);
    assert.equal((await f.owner())?.state, "AI");
    assert.equal(f.sent().length, 0);
  });

  test("ambiguous transport releases the queue, reconciles with audit and never resends", async () => {
    const f = await fixture();
    await f.start(); await f.drain(1);
    uncertain = true;
    try { await f.drain(); } finally { uncertain = false; }
    await f.drain();
    assert.equal(f.sent().length, 1);
    assert.equal((await f.owner())?.state, "HUMAN_QUEUE");
    const operation = await db.outboundOperation.findFirstOrThrow({ where: { ...f.scope, origin: "CHATBOT" } });
    assert.equal(operation.status, "UNKNOWN");
    const cookie = "crm_session=" + createSessionToken({ id: f.user.id, companyId: f.company.id, name: f.user.name,
      email: f.user.email, role: "ADMIN" }, f.user.passwordHash);
    const base = "https://synthetic.invalid/api/campaigns/clt-chatbot/reconcile";
    const listed = await reconcile.GET(new NextRequest(base + "?campaignId=" + f.campaign.id, { headers: { cookie } }));
    assert.equal(listed.status, 200);
    assert.deepEqual((await listed.json()).operations.map((row: { id: string }) => row.id), [operation.id]);
    const settle = () => reconcile.POST(new NextRequest(base, { method: "POST", headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ campaignId: f.campaign.id, operationId: operation.id, resolution: "FAILED",
        executorTerminated: true, logicalKey: "audit-result", evidenceReference: "SYNTHETIC_EVIDENCE" }) }));
    const first = await settle();
    assert.equal(first.status, 200);
    assert.deepEqual(await (await settle()).json(), await first.json());
    assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: operation.id } })).status, "FAILED");
    await f.drain();
    assert.equal(f.sent().length, 1);
  });
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
