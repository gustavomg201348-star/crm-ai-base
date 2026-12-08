import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { canonicalChatbotValue } from "./chatbot-canonical";
import type { ChatbotDefinition } from "./chatbot-definition";
import { triggerFingerprint, templateTriggerOptions } from "./chatbot-trigger-contract";
import type { PrismaClient } from "@prisma/client";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_generic_commercial_test");
assert.equal(url.search, "?schema=public");

const definition: ChatbotDefinition = { schemaVersion: 1, entryStepId: "hello", steps: [
  { id: "hello", type: "TEXT", text: "Bem-vindo", next: "choice" },
  { id: "choice", type: "BUTTONS", text: "Possui proposta?", variable: "response", options: [
    { id: "yes", title: "Sim", next: "branch" }, { id: "no", title: "Não", next: "branch" }
  ] },
  { id: "branch", type: "CONDITION", variable: "response", branches: [{ equals: "Sim", next: "ask" }], otherwise: "list" },
  { id: "ask", type: "INPUT", text: "Qual valor?", variable: "amount", maxLength: 30, next: "human" },
  { id: "list", type: "LIST", text: "Escolha", buttonText: "Opções", options: [
    { id: "value", title: "Maior valor", next: "end" }
  ] },
  { id: "human", type: "HANDOFF", queue: "DEFAULT" },
  { id: "end", type: "END" }
] };

async function main() {
  const { prisma: db } = await import("./db");
  const { processCampaign } = await import("./campaigns");
  const { configureCltCampaign, setCltCampaignEnabled } = await import("./chatbot-clt-admin-config");
  const { mutateTriggerBinding } = await import("./chatbot-trigger-binding.service");
  const { createCommercialChatbotRuntime } = await import("./chatbot-generic-commercial-runtime");
  const { createCommercialChatbotSessionStore } = await import("./chatbot-generic-session-store");
  const { commercialMetaCallback } = await import("./chatbot-commercial-receipt");
  const { createSandboxReceiptVerifier } = await import("./chatbot-sandbox-receipt");
  const { setCltCompanyEnabled } = await import("./chatbot-clt-company-control");
  const { mutateChatbotActivation } = await import("./chatbot-activation.service");
  // This database is guarded above and disposable. Production has no API/env release path.
  assert.equal((await db.$queryRaw<Array<{released:boolean}>>`SELECT qevora_chatbot_pilot_released() AS released`)[0].released, false);
  await db.$executeRawUnsafe("CREATE OR REPLACE FUNCTION qevora_chatbot_pilot_released() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$");
  const { createOutboundOperationService } = await import("./outbound-operation.service");
  const { assignConversationToUser, maybeAutoAssignConversation, unassignConversation } = await import("./lead-assignment");
  const { updateConversationStatus } = await import("./conversation-status.service");
  const { cltBlocksAiSend, requireCltHumanSend } = await import("./chatbot-clt-outbound-policy");
  // Prime both imports as in the production-route CLT harness. Node 20/tsx
  // must share the private HMAC capability issuer with lazy persistence.
  await import("./meta-inbound-provenance");
  await import("./inbound-message");
  const webhook = await import("../app/api/webhooks/whatsapp/route");
  const provider = { db, provider: "postgresql" as const };
  const secret = "synthetic-07c-webhook-signing-only";
  const oldFetch = globalThis.fetch;
  const sent: Array<{ phoneNumberId: string; id: string; payload: { to: string; type: string; biz_opaque_callback_data?: string } }> = [];
  let unknown = false;
  let inFlight: (() => Promise<void>) | undefined;
  const distributed: string[] = [];
  globalThis.fetch = async (resource, init) => {
    const requestUrl = new URL(String(resource));
    assert.equal(requestUrl.origin, "https://graph.facebook.com");
    assert.match(requestUrl.pathname, /^\/v[\d.]+\/generic-test-[a-f0-9-]+\/messages$/);
    assert.equal(init?.method, "POST");
    const payload = JSON.parse(String(init?.body));
    const id = "wamid.fixture." + randomUUID();
    sent.push({ id, phoneNumberId: requestUrl.pathname.split("/")[2], payload });
    if (payload.biz_opaque_callback_data) await inFlight?.();
    if (unknown && payload.biz_opaque_callback_data) throw new Error("Simulated response loss after acceptance");
    return Response.json({ messages: [{ id }] });
  };
  process.env.CAMPAIGN_DISPATCH_INTERVAL_SECONDS = "0";
  after(async () => { globalThis.fetch = oldFetch; await db.$disconnect(); });

  async function fixture(title: "Conferir" | "Verificar", enabled = true, legacyConflict = false) {
    const company = await db.company.create({ data: { name: "Synthetic generic chatbot", aiMode: "OFF", cltChatbotEnabled: true } });
    assert.equal(company.genericChatbotCommercialEnabled, false);
    const admin = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Synthetic admin",
      email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    if (enabled) await mutateChatbotActivation(provider, { companyId:company.id, actorUserId:admin.id }, {
      scope:"COMMERCIAL", enabled:true, confirmed:true, expectedRevision:0, requestId:randomUUID() });
    const phone = "5547999999999";
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone, normalizedPhone: phone } });
    const channel = await db.channel.create({ data: { companyId: company.id, provider: "meta", type: "whatsapp", name: "Synthetic",
      status: "ACTIVE", appSecret: secret, accessToken: "synthetic-only", phoneNumberId: "generic-test-" + randomUUID(), wabaId: randomUUID() } });
    const campaign = await db.campaign.create({ data: { companyId: company.id, channelId: channel.id, createdById: admin.id,
      name: "Synthetic campaign", message: "Synthetic", messageType: "TEMPLATE", templateName: "synthetic_generic", templateLanguage: "pt_BR", total: 1 } });
    const template = await db.metaTemplate.create({ data: { companyId: company.id, wabaId: channel.wabaId!,
      name: campaign.templateName!, language: campaign.templateLanguage!, metaStatus: "APPROVED", operationalStatus: "READY",
      components: JSON.stringify([{ type: "BODY", text: "Synthetic" }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: title }] }]) } });
    const flow = await db.chatbotFlow.create({ data: { id: "visual-" + randomUUID().replaceAll("-", "").slice(0, 25),
      companyId: company.id, name: "Synthetic flow", isActive: false } });
    const version = await db.chatbotFlowVersion.create({ data: { companyId: company.id, flowId: flow.id, status: "PUBLISHED",
      definition: canonicalChatbotValue(definition), publishedAt: new Date(), number: 1 } });
    await db.chatbotFlow.update({ where:{id:flow.id}, data:{publishedVersionId:version.id} });
    await mutateTriggerBinding(provider, { companyId: company.id, actorUserId: admin.id }, {
      action: "CREATE", requestId: randomUUID(), expectedRevision: 0, campaignId: campaign.id, flowId: flow.id, flowVersionId: version.id,
      buttonIndex: 0, templateFingerprint: templateTriggerOptions(template).fingerprint
    });
    if (enabled) {
      const actor={companyId:company.id,actorUserId:admin.id};
      await mutateChatbotActivation(provider,actor,{scope:"FLOW",targetId:flow.id,enabled:true,confirmed:true,expectedRevision:0,requestId:randomUUID()});
      const binding=await db.chatbotTriggerBinding.findFirstOrThrow({where:{companyId:company.id,campaignId:campaign.id}});
      await mutateChatbotActivation(provider,actor,{scope:"BINDING",targetId:binding.id,enabled:true,confirmed:true,expectedRevision:0,requestId:randomUUID()});
    }
    if (legacyConflict) {
      const scope = { companyId: company.id, actorUserId: admin.id, campaignId: campaign.id };
      await configureCltCampaign(db, { ...scope, buttonTitle: title });
      await setCltCampaignEnabled(provider, { ...scope, enabled: true });
    }
    const seed = await db.campaignRecipient.create({ data: { campaignId: campaign.id, contactId: contact.id, phone } });
    await processCampaign(campaign.id);
    const recipient = await db.campaignRecipient.findUniqueOrThrow({ where: { id: seed.id } });
    assert.equal(recipient.status, "SENT", recipient.errorMessage ?? undefined);
    assert(recipient.conversationId && recipient.providerMessageId);
    const scope = { companyId: company.id, channelId: channel.id, conversationId: recipient.conversationId };

    async function post(value: object, expected = 200, signed = true) {
      const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages",
        value: { metadata: { phone_number_id: channel.phoneNumberId }, ...value } }] }] });
      const signature = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
      const response = await webhook.POST(new NextRequest("https://synthetic.invalid/api/webhooks/whatsapp", {
        method: "POST", body: raw, headers: { "Content-Type": "application/json", "x-hub-signature-256": signed ? signature : "sha256=invalid" }
      }));
      assert.equal(response.status, expected, await response.text());
    }
    const inbound = (message: object, id = "wamid.in." + randomUUID(), advance = 0) => post({ messages: [
      { id, from: phone, timestamp: String(Math.floor(Date.now() / 1000) + advance), ...message }
    ] });
    const clickTimestamp = String(Math.floor(Date.now() / 1000));
    const click = (id?: string, timestamp = clickTimestamp) => inbound({ type: "button", timestamp, context: { id: recipient.providerMessageId },
      button: { payload: title.toUpperCase(), text: title } }, id);
    const reply = (id: string, context: string, kind: "button" | "list") => inbound({ type: "interactive",
      context: { id: context }, interactive: { type: kind + "_reply", [kind + "_reply"]: { id, title: id } } }, undefined, 1);
    const text = (body: string) => inbound({ type: "text", text: { body } }, undefined, 2);
    const outgoing = () => sent.filter(row => row.phoneNumberId === channel.phoneNumberId);
    const operations = () => db.outboundOperation.findMany({ where: { ...scope, origin: "CHATBOT_GENERIC_COMMERCIAL" }, orderBy: { createdAt: "asc" } });
    const session = () => db.chatbotSession.findFirst({ where: { ...scope, runtimeAdapter: "GENERIC_COMMERCIAL_V1" } });
    return { company, admin, scope, contact, version, recipient, template, campaign, phone, post, click, reply, text, outgoing, operations, session };
  }

  type Handoff = Parameters<typeof maybeAutoAssignConversation>[0];
  const distributionWorker = (assign: (intent: Handoff) => Promise<unknown> = maybeAutoAssignConversation) =>
    createCommercialChatbotRuntime(provider, undefined, assign);
  const processDistribution = (assign?: (intent: Handoff) => Promise<unknown>) =>
    distributionWorker(assign).drain(error => { throw error; });

  async function drain(times = 1) {
    const runtime = distributionWorker(async scope => {
      distributed.push(scope.conversationId);
      return maybeAutoAssignConversation(scope);
    });
    const failures: unknown[] = [];
    for (let i = 0; i < times; i++) await runtime.drain(error => failures.push(error));
    if (failures.length) throw failures[0];
  }

  async function pendingHandoff() {
    const f = await fixture("Conferir");
    await f.click();
    await drain(2);
    await f.reply("yes", f.outgoing().at(-1)!.id, "button");
    await drain();
    await f.text("1200");
    const session = await f.session();
    assert.equal(session?.closureReason, "HUMAN_HANDOFF");
    const event = await db.chatbotEvent.findFirstOrThrow({ where: { sessionId: session!.id, kind: "GENERIC_COMMERCIAL_HANDOFF_V1" } });
    assert.equal(event.status, "PENDING");
    await db.leadAssignmentSetting.create({ data: { companyId: f.company.id, mode: "ROUND_ROBIN" } });
    await db.userAvailability.create({ data: { companyId: f.company.id, userId: f.admin.id, status: "ONLINE" } });
    const conversation = () => db.conversation.findUniqueOrThrow({ where: { id: f.scope.conversationId } });
    const authority = () => db.conversationAuthority.findFirstOrThrow({ where: f.scope });
    const intent = () => db.chatbotEvent.findUniqueOrThrow({ where: { id: event.id } });
    const autoAssignments = () => db.leadAssignmentHistory.count({ where: { companyId: f.company.id,
      conversationId: f.scope.conversationId, mode: "ROUND_ROBIN", action: "ASSIGNED" } });
    return { ...f, conversation, authority, intent, autoAssignments };
  }

  for (const action of ["EDIT", "ARCHIVE"] as const) test(`pending handoff cannot survive binding ${action}`, async () => {
    const f = await pendingHandoff();
    const binding = await db.chatbotTriggerBinding.findFirstOrThrow({ where: { companyId: f.company.id, campaignId: f.campaign.id } });
    await db.campaign.update({ where: { id: f.campaign.id }, data: { status: "SENDING" } });
    await mutateTriggerBinding(provider, { companyId: f.company.id, actorUserId: f.admin.id }, {
      action, requestId: randomUUID(), bindingId: binding.id, expectedRevision: binding.revision,
      ...(action === "EDIT" ? { campaignId: f.campaign.id, flowId: f.version.flowId, flowVersionId: f.version.id,
        buttonIndex: 0, templateFingerprint: templateTriggerOptions(f.template).fingerprint } : {})
    });
    await processDistribution();
    assert.equal((await f.conversation()).agentId, null, "changed binding must invalidate a pending HANDOFF");
    assert.equal(await f.autoAssignments(), 0);
    assert.equal((await f.intent()).status, "DEAD");
  });

  test("handoff intent cannot assign a conversation reopened at a later generation", async () => {
    const f = await pendingHandoff();
    const released = await f.authority();
    await assignConversationToUser({ ...f.scope, assignedToUserId: f.admin.id, assignedByUserId: f.admin.id });
    // Reopening keeps any existing owner. Return the lead to the queue before closing.
    await unassignConversation({ ...f.scope, assignedByUserId: f.admin.id });
    await updateConversationStatus(provider, { ...f.scope, actorUserId: f.admin.id, status: "RESOLVED" });
    await updateConversationStatus(provider, { ...f.scope, actorUserId: f.admin.id, status: "OPEN" });
    assert.equal((await f.conversation()).agentId, null);
    assert.equal((await f.authority()).state, "HUMAN_QUEUE");
    assert((await f.authority()).generation > released.generation);
    await processDistribution();
    assert.equal((await f.conversation()).agentId, null, "old HANDOFF must not assign a reopened conversation");
    assert.equal(await f.autoAssignments(), 0);
    assert.equal((await f.intent()).status, "DEAD");
    assert.equal((await f.intent()).errorCode, "STALE_HANDOFF");
  });

  function barrier() {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    return { entered, enter, wait: () => { enter(); return held; }, release };
  }

  test("handoff is recovered after restart and two workers consume it with one assignment", async () => {
    const f = await pendingHandoff();
    const event = await f.intent();
    const before = await f.authority();
    const payload = JSON.parse(event.payload);
    assert.equal(event.companyId, f.company.id);
    assert.equal(event.channelId, f.scope.channelId);
    assert.equal(event.sessionId, (await f.session())?.id);
    assert.equal(payload.conversationId, f.scope.conversationId);
    assert.equal(payload.generation, before.generation.toString());
    assert.equal(payload.sequenceId, JSON.parse((await db.chatbotEvent.findUniqueOrThrow({
      where: { id: payload.turnEventId }
    })).payload).sequenceId);
    const gate = barrier();
    let queued = 0;
    const assign = async (intent: Handoff) => {
      if (intent.conversationId === f.scope.conversationId) {
        queued++;
        if (queued === 2) gate.release();
        await gate.wait();
      }
      return maybeAutoAssignConversation(intent);
    };
    await Promise.all([processDistribution(assign), processDistribution(assign)]);
    assert.equal(queued, 2);
    assert.equal((await f.conversation()).agentId, f.admin.id);
    assert.equal((await f.authority()).generation, before.generation + BigInt(1));
    assert.equal((await f.intent()).status, "PROCESSED");
    assert.equal(await f.autoAssignments(), 1);
    // A fresh worker sees the committed result and has no assignment to repeat.
    await processDistribution();
    assert.equal(await f.autoAssignments(), 1);
  });

  test("handoff yields to human takeover committed while distribution is in its transaction", async () => {
    const f = await pendingHandoff();
    const event = await f.intent();
    const human = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic human",
      email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    const gate = barrier();
    let pending = true;
    db.$use(async (params, next) => {
      const result = await next(params);
      if (pending && params.model === "ChatbotEvent" && params.action === "findFirst" && params.args.where?.id === event.id) {
        pending = false;
        await gate.wait();
      }
      return result;
    });
    const draining = processDistribution();
    try {
      await Promise.race([gate.entered, draining.then(() => { throw Error("Distribution transaction did not reach the barrier"); })]);
      await assignConversationToUser({ ...f.scope, assignedToUserId: human.id, assignedByUserId: human.id });
    } finally {
      gate.release();
      await draining;
    }
    assert.equal((await f.conversation()).agentId, human.id);
    assert.equal((await f.intent()).errorCode, "STALE_HANDOFF");
    assert.equal(await f.autoAssignments(), 0);
  });

  test("legacy handoff intent without the release generation is retired", async () => {
    const f = await pendingHandoff();
    const event = await f.intent();
    const sequence = JSON.parse(event.payload).sequenceId;
    await db.chatbotEvent.update({ where: { id: event.id },
      data: { payload: canonicalChatbotValue({ sequenceId: sequence }), fingerprint: triggerFingerprint(sequence) } });
    await processDistribution();
    assert.equal((await f.intent()).errorCode, "STALE_HANDOFF");
    assert.equal((await f.conversation()).agentId, null);
    assert.equal(await f.autoAssignments(), 0);
  });

  test("new commercial session invalidates an older pending handoff", async () => {
    const f = await pendingHandoff();
    const before = await f.authority();
    await db.conversation.update({ where: { id: f.scope.conversationId }, data: { aiPaused: false } });
    const nextCampaign = await db.campaign.create({ data: { companyId: f.company.id, channelId: f.scope.channelId,
      createdById: f.admin.id, name: "Synthetic new campaign", message: "Synthetic", messageType: "TEMPLATE",
      templateName: f.campaign.templateName, templateLanguage: f.campaign.templateLanguage, total: 1 } });
    await mutateTriggerBinding(provider, { companyId: f.company.id, actorUserId: f.admin.id }, { action: "CREATE",
      requestId: randomUUID(), expectedRevision: 0, campaignId: nextCampaign.id, flowId: f.version.flowId, flowVersionId: f.version.id,
      buttonIndex: 0, templateFingerprint: templateTriggerOptions(f.template).fingerprint });
    const nextBinding = await db.chatbotTriggerBinding.findFirstOrThrow({ where: { companyId:f.company.id,campaignId:nextCampaign.id } });
    await mutateChatbotActivation(provider,{companyId:f.company.id,actorUserId:f.admin.id},{
      scope:"BINDING",targetId:nextBinding.id,enabled:true,confirmed:true,expectedRevision:0,requestId:randomUUID()});
    const recipient = await db.campaignRecipient.create({ data: { campaignId: nextCampaign.id, contactId: f.contact.id, phone: f.phone } });
    await processCampaign(nextCampaign.id);
    const origin = await db.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } });
    assert.equal(origin.conversationId, f.scope.conversationId);
    assert(origin.providerMessageId);
    await f.post({ messages: [{ id: "wamid.in." + randomUUID(), from: f.phone, timestamp: String(Math.floor(Date.now() / 1000)),
      type: "button", context: { id: origin.providerMessageId }, button: { payload: "CONFERIR", text: "Conferir" } }] });
    const next = await db.chatbotSession.findFirstOrThrow({ where: { ...f.scope, campaignId: nextCampaign.id, status: "ACTIVE" } });
    await processDistribution();
    assert.equal((await f.authority()).state, "CHATBOT");
    assert((await f.authority()).generation > before.generation);
    assert.equal((await f.intent()).errorCode, "STALE_HANDOFF");
    assert.equal((await f.conversation()).agentId, null);
    assert.equal(await f.autoAssignments(), 0);
    assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: next.id } })).status, "ACTIVE");
  });

  const store = createCommercialChatbotSessionStore(provider);
  async function dispatchFixture() {
    const f = await fixture("Conferir");
    await f.click();
    const session = (await f.session())!;
    assert.equal(session.status, "ACTIVE");
    return { ...f, engine: { ...f.scope, contactId: f.contact.id, flowId: session.flowId,
      flowVersionId: session.flowVersionId, sessionId: session.id },
      toggle: (enabled: boolean) => setCltCompanyEnabled(provider, { companyId: f.company.id, actorUserId: f.admin.id, enabled }) };
  }

  async function control(f: Awaited<ReturnType<typeof dispatchFixture>>, scope: "COMMERCIAL" | "FLOW" | "BINDING", enabled: boolean) {
    const binding = await db.chatbotTriggerBinding.findFirstOrThrow({ where:{ companyId:f.company.id,campaignId:f.campaign.id } });
    const targetId = scope==="FLOW" ? f.version.flowId : scope==="BINDING" ? binding.id : undefined;
    const revision = scope==="COMMERCIAL" ? (await db.company.findUniqueOrThrow({where:{id:f.company.id}})).chatbotControlRevision :
      (await db.chatbotActivationControl.findFirstOrThrow({where:{companyId:f.company.id,scope,
        ...(scope==="FLOW"?{flowId:targetId}:{bindingId:targetId})}})).revision;
    return mutateChatbotActivation(provider,{companyId:f.company.id,actorUserId:f.admin.id},{
      scope,enabled,confirmed:enabled,expectedRevision:revision,requestId:randomUUID(),...(targetId?{targetId}:{})});
  }
  test("the sealed pilot independently denies authority writes and new dispatch",async()=>{
    const f=await fixture("Conferir");
    await db.conversation.update({where:{id:f.scope.conversationId},data:{aiPaused:true}});
    await f.click();
    assert.equal(await f.session(),null);
    await db.conversation.update({where:{id:f.scope.conversationId},data:{aiPaused:false}});
    const inbound=await db.conversationInboundEvent.findFirstOrThrow({where:f.scope,include:{message:true}});
    const correlation=await db.chatbotReplyCorrelation.findFirstOrThrow({where:{...f.scope,inboundMessageId:inbound.messageId}});
    const {authorityStorage}=await import("./conversation-authority-storage");
    const {resolveCommercialChatbotAdmission}=await import("./chatbot-generic-commercial-admission");
    const {PrismaClient}=await import("@prisma/client");
    const peer=new PrismaClient({log:[]});
    let armed=true,checked=false;
    db.$use(async(params,next)=>{
      if(armed && params.model==="ConversationAuthority" && params.action==="updateMany" &&
        params.args.where?.companyId===f.company.id && params.args.data?.state==="CHATBOT") {
        armed=false;checked=true;
        await peer.$executeRawUnsafe("CREATE OR REPLACE FUNCTION qevora_chatbot_pilot_released() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$");
      }
      return next(params);
    });
    try {
      await assert.rejects(authorityStorage(provider).transaction(async tx=>{
        const admission=await resolveCommercialChatbotAdmission(tx,{message:inbound.message,correlationId:correlation.id,now:new Date()});
        assert.equal(admission.outcome,"ELIGIBLE");
        if(admission.outcome!=="ELIGIBLE") throw Error("Admission fixture invalid");
        await store.admitCommercialInTransaction(tx,admission);
      }),/ACTIVATION_EXECUTION_BLOCKED/);
      assert.equal(checked,true);
      assert.equal(await f.session(),null);
      assert.equal((await f.operations()).length,0);
      assert.equal(f.outgoing().length,1);
    } finally {
      armed=false;
      await db.$executeRawUnsafe("CREATE OR REPLACE FUNCTION qevora_chatbot_pilot_released() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$");
      await peer.$disconnect();
    }
  });
  for (const scope of ["COMMERCIAL","FLOW","BINDING"] as const) test(scope+" revocation fences a reservation, retains scope and never revives session",async()=>{
    const f=await dispatchFixture(), other=await dispatchFixture();
    const claim=await store.reserve(f.engine);assert(claim);
    await control(f,scope,false);
    await assert.rejects(store.authorize(f.engine,claim.operationId,claim.token),/SESSION_NOT_ELIGIBLE/);
    assert.equal((await f.session())?.status,"CLOSED");
    assert.equal((await db.conversationAuthority.findUniqueOrThrow({where:{conversationId:f.scope.conversationId}})).state,"HUMAN_QUEUE");
    assert((await f.operations()).every(row=>row.status==="CANCELED" && !row.activeSlot));
    assert.equal((await other.session())?.status,"ACTIVE");
    const otherClaim=await store.reserve(other.engine);assert(otherClaim);
    await db.campaign.update({where:{id:f.campaign.id},data:{status:"SENDING"}});
    await control(f,scope,true);
    assert.equal((await store.recover(f.engine)).status,"CLOSED");
    assert.equal(f.outgoing().length,1);
    // Retire the unaffected synthetic session after proving isolation; later drains share this database.
    await store.close(other.engine,(await other.session())!.revision);
  });
  test("flow revocation keeps UNKNOWN and its slot; authenticated late receipt is ledger-only",async()=>{
    const f=await dispatchFixture();
    const claim=await store.reserve(f.engine);assert(claim);
    await store.authorize(f.engine,claim.operationId,claim.token);
    await store.finishCommercial(f.engine,claim.operationId,claim.token,{status:"UNKNOWN"});
    await control(f,"FLOW",false);
    const uncertain=await db.outboundOperation.findUniqueOrThrow({where:{id:claim.operationId}});
    assert.equal(uncertain.status,"UNKNOWN");assert(uncertain.activeSlot);
    assert.equal((await f.session())?.status,"CLOSED");
    await f.post({statuses:[{id:"wamid.fixture."+randomUUID(),status:"delivered",recipient_id:f.phone,
      biz_opaque_callback_data:commercialMetaCallback(claim.operationId,claim.token)}]});
    const reconciled=await db.outboundOperation.findUniqueOrThrow({where:{id:claim.operationId}});
    assert.equal(reconciled.status,"SENT");assert.equal(reconciled.activeSlot,null);
    assert.equal((await f.session())?.status,"CLOSED");
    assert.equal((await f.session())?.semanticRevision,0);
    assert.equal(f.outgoing().length,1);
  });
  test("revoked activation retires pending HANDOFF without automatic distribution",async()=>{
    const f=await pendingHandoff();
    const flow=await db.chatbotActivationControl.findUniqueOrThrow({where:{companyId_flowId:{
      companyId:f.company.id,flowId:f.version.flowId}}});
    await mutateChatbotActivation(provider,{companyId:f.company.id,actorUserId:f.admin.id},{
      scope:"FLOW",targetId:flow.flowId,enabled:false,expectedRevision:flow.revision,requestId:randomUUID()});
    await processDistribution();
    assert.equal((await f.conversation()).agentId,null);
    assert.equal((await f.intent()).status,"DEAD");
    assert.equal(await f.autoAssignments(),0);
  });
  test("a crash after the durable fence is recovered by the existing drain, without new sends",async()=>{
    const f=await dispatchFixture();
    const claim=await store.reserve(f.engine);assert(claim);
    let injected=false;
    const fault=db.$extends({query:{$queryRaw:async({args,query})=>{
      if(JSON.stringify(args).includes("qevora_chatbot_activation_allowed")) {
        injected=true;throw new Error("SYNTHETIC_POST_FENCE_CLEANUP_FAILURE");
      }
      return query(args);
    }}});
    const flow=await db.chatbotActivationControl.findUniqueOrThrow({where:{companyId_flowId:{
      companyId:f.company.id,flowId:f.version.flowId}}});
    const receipt=await mutateChatbotActivation({db:fault as unknown as PrismaClient,provider:"postgresql"},
      {companyId:f.company.id,actorUserId:f.admin.id},{scope:"FLOW",targetId:flow.flowId,enabled:false,
        expectedRevision:flow.revision,requestId:randomUUID()});
    assert.equal(injected,true);assert.equal(receipt.cleanupPending,true);
    assert.equal((await f.session())?.status,"ACTIVE");
    await assert.rejects(store.authorize(f.engine,claim.operationId,claim.token),/SESSION_NOT_ELIGIBLE/);
    await drain(1);
    assert.equal((await f.session())?.status,"CLOSED");
    assert((await f.operations()).every(row=>row.status==="CANCELED" && !row.activeSlot));
    assert.equal(f.outgoing().length,1);
  });
  test("a shutdown committed before HANDOFF prevents distribution at its Company fence",async()=>{
    const f=await pendingHandoff(), gate=barrier();
    let pending=true;
    db.$use(async(params,next)=>{
      const result=await next(params);
      if(pending && params.model==="Company" && params.action==="update" && params.args.where?.id===f.company.id &&
          params.args.data?.cltChatbotEnabled===false) {pending=false;await gate.wait();}
      return result;
    });
    const shutdown=setCltCompanyEnabled(provider,{companyId:f.company.id,actorUserId:f.admin.id,enabled:false});
    await Promise.race([gate.entered,shutdown.then(()=>{throw Error("Shutdown did not reach the barrier");})]);
    const distribution=processDistribution();
    gate.release();
    await Promise.all([shutdown,distribution]);
    assert.equal((await f.conversation()).agentId,null);
    assert.equal(await f.autoAssignments(),0);
    assert.equal((await f.intent()).status,"DEAD");
  });
  test("HANDOFF admitted before shutdown completes first; later shutdown preserves the human owner",async()=>{
    const f=await pendingHandoff(), event=await f.intent(), gate=barrier();
    let pending=true;
    db.$use(async(params,next)=>{
      const result=await next(params);
      if(pending && params.model==="ChatbotEvent" && params.action==="findFirst" && params.args.where?.id===event.id) {
        pending=false;await gate.wait();
      }
      return result;
    });
    const distribution=processDistribution();
    await Promise.race([gate.entered,distribution.then(()=>{throw Error("HANDOFF did not reach the barrier");})]);
    const {PrismaClient}=await import("@prisma/client");
    const peerUrl=new URL(url);peerUrl.searchParams.set("application_name","qevora-activation-shutdown-fixture");
    const peer=new PrismaClient({datasources:{db:{url:peerUrl.toString()}},log:[]});
    const shutdown=setCltCompanyEnabled({db:peer,provider:"postgresql"},{companyId:f.company.id,actorUserId:f.admin.id,enabled:false});
    try {
      const deadline=Date.now()+750;
      let blocked=false;
      while(Date.now()<deadline && !blocked) {
        const rows=await db.$queryRaw<Array<{count:bigint}>>`SELECT count(*) FROM pg_stat_activity
          WHERE application_name='qevora-activation-shutdown-fixture' AND wait_event_type='Lock'`;
        blocked=rows[0].count>BigInt(0);
        if(!blocked) await new Promise(resolve=>setTimeout(resolve,5));
      }
      assert.equal(blocked,true,"shutdown must wait for the admitted HANDOFF transaction");
    } finally {gate.release();await Promise.all([distribution,shutdown]);await peer.$disconnect();}
    assert.equal((await f.conversation()).agentId,f.admin.id);
    assert.equal((await f.authority()).state,"HUMAN");
    assert.equal(await f.autoAssignments(),1);
  });

  test("general stop before reservation cancels prepared commercial commands", async () => {
    const f = await dispatchFixture();
    assert((await f.operations()).every(row => row.status === "PREPARED"));
    await f.toggle(false);
    await assert.rejects(store.reserve(f.engine), /SESSION_NOT_ELIGIBLE/);
    await f.toggle(true);
    await assert.rejects(store.reserve(f.engine), /SESSION_NOT_ELIGIBLE/);
    await drain(2);
    assert((await f.operations()).every(row => row.status === "CANCELED" && !row.activeSlot));
    assert.equal((await f.session())?.closureReason, "CANCELED");
    assert.equal(f.outgoing().length, 1);
    assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).genericChatbotCommercialEnabled, false);
  });

  test("general stop after reservation revokes the token before authorization", async () => {
    const f = await dispatchFixture();
    const reserved = await store.reserve(f.engine);
    assert(reserved);
    assert.equal((await f.operations()).find(row => row.id === reserved.operationId)?.status, "RESERVED");
    await f.toggle(false);
    await assert.rejects(store.authorize(f.engine, reserved.operationId, reserved.token), /SESSION_NOT_ELIGIBLE/);
    const canceled = (await f.operations()).find(row => row.id === reserved.operationId)!;
    assert.equal(canceled.status, "CANCELED");
    assert.equal(canceled.reservationToken, null);
    assert.equal(canceled.dispatchDeadline, null);
    assert.equal(f.outgoing().length, 1);
  });

  test("general stop holding the company lock fences concurrent authorization", async () => {
    const f = await dispatchFixture();
    const reserved = await store.reserve(f.engine);
    assert(reserved);
    const gate = barrier();
    let blocked = false;
    db.$use(async (params, next) => {
      const result = await next(params);
      if (!blocked && params.model === "Company" && params.action === "update" &&
          params.args.where?.id === f.company.id && params.args.data?.cltChatbotEnabled === false) {
        blocked = true;
        await gate.wait();
      }
      return result;
    });
    const stopping = f.toggle(false);
    let authorization: Promise<void> | undefined;
    try {
      await Promise.race([gate.entered, stopping.then(() => { throw Error("Disable transaction did not reach the barrier"); })]);
      authorization = assert.rejects(store.authorize(f.engine, reserved.operationId, reserved.token), /SESSION_NOT_ELIGIBLE/);
    } finally {
      gate.release();
      await stopping;
      await authorization;
    }
    assert((await f.operations()).every(row => row.status === "CANCELED"));
    assert.equal(f.outgoing().length, 1);
  });

  test("general stop after authorization retains UNKNOWN for signed reconciliation without restarting automation", async () => {
    const f = await dispatchFixture();
    const reserved = await store.reserve(f.engine);
    assert(reserved);
    const permit = await store.authorize(f.engine, reserved.operationId, reserved.token);
    assert.equal(permit.commercialExecutionAllowed, true);
    const authorized = (await f.operations()).find(row => row.id === permit.operationId)!;
    assert.equal(authorized.status, "DISPATCHING");
    await f.toggle(false);
    assert.deepEqual((await f.operations()).find(row => row.id === permit.operationId), authorized);
    await store.finishCommercial(f.engine, permit.operationId, permit.token, { status: "UNKNOWN" });
    const providerMessageId = "wamid.synthetic." + randomUUID();
    await assert.rejects(store.finishCommercial(f.engine, permit.operationId, permit.token,
      { status: "SENT", providerMessageId }), /RECEIPT_BINDING_MISMATCH/);
    await f.post({ statuses: [{ id: providerMessageId, status: "read", recipient_id: f.phone,
      biz_opaque_callback_data: commercialMetaCallback(permit.operationId, permit.token) }] });
    await f.toggle(true);
    await drain(2);
    assert.deepEqual((await f.operations()).map(row => row.status).sort(), ["CANCELED", "SENT"]);
    const receipt = await db.message.findFirstOrThrow({ where: { conversationId: f.scope.conversationId, providerMessageId } });
    assert.equal(receipt.status, "read");
    assert.equal((await f.session())?.status, "CLOSED");
    assert.equal(f.outgoing().length, 1);
  });

  test("general stop during simulated transport keeps the committed permit and accepts only the late receipt", async () => {
    const f = await dispatchFixture();
    const gate = barrier();
    inFlight = gate.wait;
    const sending = drain();
    try {
      await Promise.race([gate.entered, sending.then(() => { throw Error("Transport did not reach the barrier"); })]);
      const committed = (await f.operations()).find(row => row.status === "DISPATCHING")!;
      assert(committed.reservationToken && committed.dispatchDeadline);
      await f.toggle(false);
      assert.deepEqual((await f.operations()).find(row => row.id === committed.id), committed);
      await assert.rejects(store.reserve(f.engine), /SESSION_NOT_ELIGIBLE/);
      await f.toggle(true);
    } finally {
      inFlight = undefined;
      gate.release();
      await sending;
    }
    await drain(2);
    assert.equal(f.outgoing().length, 2);
    assert.deepEqual((await f.operations()).map(row => row.status).sort(), ["CANCELED", "SENT"]);
    assert.equal((await f.session())?.status, "CLOSED");
    assert.equal((await db.conversationAuthority.findFirstOrThrow({ where: f.scope })).state, "HUMAN_QUEUE");
  });

  test("commercial migration rejects invalid tenant, channel, epoch, discriminators, version and evidence", async () => {
    const f = await dispatchFixture();
    const session = (await f.session())!;
    const other = await fixture("Verificar");
    const otherCompany = await db.company.findUniqueOrThrow({ where: { id: other.company.id } });
    const sandbox = await db.channel.create({ data: { companyId: f.company.id, name: "Synthetic sandbox", provider: "sandbox" } });
    const insert = (overrides: Partial<typeof session> = {}) => db.chatbotSession.create({ data: { ...session,
      id: randomUUID(), ...overrides } });
    await assert.rejects(db.company.update({ where: { id: f.company.id }, data: {
      genericChatbotCommercialAuthorizedAt: new Date(), genericChatbotCommercialAuthorizedByUserId: other.admin.id
    } }), /GENERIC_COMMERCIAL_INVALID_AUTHORIZATION/);
    await assert.rejects(insert({ companyId: other.company.id, commercialAuthorizedAt: otherCompany.genericChatbotCommercialAuthorizedAt }),
      /GENERIC_COMMERCIAL_CHANNEL_REQUIRED/);
    await assert.rejects(insert({ channelId: sandbox.id }), /GENERIC_COMMERCIAL_CHANNEL_REQUIRED/);
    await assert.rejects(insert({ commercialAuthorizedAt: new Date(session.commercialAuthorizedAt!.getTime() - 1) }),
      /GENERIC_COMMERCIAL_GATE_CLOSED/);
    for (const discriminator of [null, "GENERIC_ISOLATED_V1"]) {
      await assert.rejects(db.chatbotSession.update({ where: { id: session.id }, data: { runtimeAdapter: discriminator } }),
        /GENERIC_SESSION_(?:BINDING_IMMUTABLE|SANDBOX_REQUIRED)/);
    }
    const sandboxConversation = await db.conversation.create({ data: { channelId: sandbox.id, contactId: f.contact.id,
      channel: "sandbox:" + sandbox.id } });
    for (const discriminator of [null, "GENERIC_ISOLATED_V1"]) {
      const existing = await insert({ conversationId: sandboxConversation.id, channelId: sandbox.id, runtimeAdapter: discriminator,
        status: "CLOSED", closureReason: "CANCELED", endedAt: new Date(), semanticRevision: discriminator ? 0 : null,
        campaignId: null, campaignRecipientId: null, activeConversationId: null, commercialBindingEventId: null,
        commercialInboundEventId: null, commercialAuthorizedAt: null, commercialActivationEventId: null });
      await assert.rejects(db.chatbotSession.update({ where: { id: existing.id }, data: { runtimeAdapter: "GENERIC_COMMERCIAL_V1" } }),
        /GENERIC_SESSION_BINDING_IMMUTABLE/);
    }
    const draft = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: session.flowId,
      number: 2, definition: f.version.definition, status: "DRAFT" } });
    await assert.rejects(insert({ flowVersionId: draft.id }), /GENERIC_COMMERCIAL_AUTHENTICATED_ADMISSION_REQUIRED/);
    // Keep the authenticated click unused so the binding FK is tested before any admission uniqueness conflict.
    const candidate = await fixture("Conferir");
    await db.conversation.update({ where: { id: candidate.scope.conversationId }, data: { aiPaused: true } });
    await candidate.click();
    assert.equal(await candidate.session(), null);
    const inbound = await db.conversationInboundEvent.findFirstOrThrow({ where: candidate.scope });
    const bindingEvent = await db.chatbotTriggerBindingEvent.findFirstOrThrow({ where: { companyId: candidate.company.id,
      channelId: candidate.scope.channelId, campaignId: candidate.campaign.id } });
    const authorizedCompany = await db.company.findUniqueOrThrow({ where: { id: candidate.company.id } });
    const approvedActivation = await db.chatbotActivationEvent.findFirstOrThrow({where:{
      companyId:candidate.company.id,scope:"BINDING",kind:"CHANGE",desiredEnabled:true}});
    const incompatible = await db.chatbotFlowVersion.create({ data: { companyId: candidate.company.id, flowId: candidate.version.flowId,
      number: 2, definition: candidate.version.definition, status: "PUBLISHED", publishedAt: new Date() } });
    const evidence = { ...candidate.scope, contactId: candidate.contact.id, flowId: candidate.version.flowId,
      campaignId: candidate.campaign.id, campaignRecipientId: candidate.recipient.id,
      commercialBindingEventId: bindingEvent.id, commercialInboundEventId: inbound.id,
      commercialActivationEventId: approvedActivation.id,
      commercialAuthorizedAt: authorizedCompany.genericChatbotCommercialAuthorizedAt, activeConversationId: candidate.scope.conversationId };
    await assert.rejects(insert({ ...evidence, flowVersionId: incompatible.id }),
      error => error instanceof Error && error.message.includes("GenericCommercial_session_binding_fkey"));
    await candidate.text("authenticated non-template evidence");
    const textEvidence = await db.conversationInboundEvent.findFirstOrThrow({ where: { ...candidate.scope,
      message: { body: "authenticated non-template evidence" } } });
    await assert.rejects(insert({ ...evidence, flowVersionId: candidate.version.id, commercialInboundEventId: textEvidence.id }), /GENERIC_COMMERCIAL_AUTHENTICATED_ADMISSION_REQUIRED/);
    await assert.rejects(db.chatbotSession.update({ where: { id: session.id },
      data: { commercialInboundEventId: textEvidence.id } }), /GENERIC_COMMERCIAL_ADMISSION_IMMUTABLE/);
    const source = await db.message.findFirstOrThrow({ where: { conversationId: f.scope.conversationId, type: "template" } });
    await assert.rejects(db.message.create({ data: { ...source, id: randomUUID(), genericTemplateSnapshot: "{}" } }),
      /GENERIC_COMMERCIAL_TEMPLATE_OPERATION_REQUIRED/);
    await f.toggle(false);
    await assert.rejects(insert(), /GENERIC_COMMERCIAL_GATE_CLOSED/);
  });

  test("commercial outbound guard rejects wrong generation, closed sessions and synthetic receipts", async () => {
    const f = await dispatchFixture();
    const prepared = (await f.operations())[0];
    assert(prepared);
    const insert = () => db.outboundOperation.create({ data: { ...prepared, id: randomUUID(), logicalKey: "probe:" + randomUUID() } });
    await assert.rejects(db.outboundOperation.create({ data: { ...prepared, id: randomUUID(), logicalKey: "probe:" + randomUUID(),
      authorityGeneration: prepared.authorityGeneration + BigInt(1) } }), /GENERIC_COMMERCIAL_OUTBOUND_SESSION_REQUIRED/);
    const reserved = await store.reserve(f.engine);
    assert(reserved);
    await store.authorize(f.engine, reserved.operationId, reserved.token);
    const envelope = JSON.parse(prepared.payload);
    const key = Buffer.alloc(32, 9);
    const verifier = createSandboxReceiptVerifier(key);
    const synthetic = canonicalChatbotValue({ ...f.scope, issuer: "SANDBOX_TEST_ADAPTER_V1", evidenceId: randomUUID(),
      operationId: reserved.operationId, sessionId: f.engine.sessionId, sequenceId: envelope.command.sequenceId,
      logicalKey: prepared.logicalKey, generation: prepared.authorityGeneration.toString(), token: reserved.token,
      payloadFingerprint: prepared.fingerprint, observedAt: new Date().toISOString(),
      status: "SENT", providerMessageId: "synthetic:07c" });
    const proof = verifier.authenticate(synthetic, createHmac("sha256", key).update(synthetic).digest("hex"));
    await assert.rejects(async () => store.finishCommercial(f.engine, reserved.operationId, reserved.token,
      { status: "SENT", providerMessageId: "wamid.synthetic.rejected" }, proof as never), /AUTHENTICATED_COMMERCIAL_STATUS_REQUIRED/);
    assert.throws(() => store.finishCommercial(f.engine, reserved.operationId, reserved.token,
      { status: "SENT", providerMessageId: "synthetic:07c" }), /COMMERCIAL_RECEIPT_REQUIRED/);
    await store.finishCommercial(f.engine, reserved.operationId, reserved.token, { status: "FAILED" });
    assert.equal((await f.session())?.status, "CLOSED");
    await assert.rejects(insert(), /GENERIC_COMMERCIAL_OUTBOUND_SESSION_REQUIRED/);
  });

  test("gate default and legacy source leave commercial automation inert", async () => {
    const f = await fixture("Conferir", false);
    await f.click();
    await drain();
    assert.equal(await f.session(), null);
    assert.equal((await f.operations()).length, 0);
    assert.equal(f.outgoing().length, 1);
    assert.equal(await db.message.findFirst({ where: { ...{ conversationId: f.scope.conversationId },
      direction: "outbound", genericTemplateOperationId: { not: null } } }), null);
  });

  for (const [title, answer] of [["Conferir", "yes"], ["Verificar", "no"]] as const) {
    test(title + " uses authenticated evidence, seven-block planner and durable causal order", async () => {
      const f = await fixture(title);
      const inputId = "wamid.in." + randomUUID();
      await f.click(inputId);
      await f.click(inputId);
      const opened = await f.session();
      assert(opened?.commercialBindingEventId && opened.commercialInboundEventId);
      assert.equal(opened.flowVersionId, f.version.id);
      assert.equal(await db.chatbotSession.count({ where: f.scope }), 1);
      const source = await db.message.findFirstOrThrow({ where: { conversationId: f.scope.conversationId, direction: "outbound", type: "template" } });
      assert(source.genericTemplateOperationId && source.genericTemplateSnapshot);
      assert.equal(source.genericTemplateFingerprint, triggerFingerprint(JSON.parse(source.genericTemplateSnapshot)));
      await assert.rejects(db.message.update({ where: { id: source.id }, data: { genericTemplateSnapshot: "{}" } }), /IMMUTABLE/i);

      await drain(2);
      assert.deepEqual(f.outgoing().map(message => message.payload.type), ["template", "text", "interactive"]);
      const buttonPrompt = f.outgoing().at(-1)!;
      await f.reply(answer, buttonPrompt.id, "button");
      await drain();
      const followup = f.outgoing().at(-1)!;
      if (answer === "yes") await f.text("1200");
      else {
        await db.leadAssignmentSetting.create({ data: { companyId: f.company.id, mode: "ROUND_ROBIN" } });
        await db.userAvailability.create({ data: { companyId: f.company.id, userId: f.admin.id, status: "ONLINE" } });
        await f.reply("value", followup.id, "list");
      }
      await drain(2);
      const terminal = await f.session();
      assert.equal(terminal?.status, "CLOSED");
      assert.equal(terminal?.closureReason, answer === "yes" ? "HUMAN_HANDOFF" : "COMPLETED");
      assert.equal((await db.conversationAuthority.findFirstOrThrow({ where: f.scope })).state, "HUMAN_QUEUE");
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.scope.conversationId } })).aiPaused, true);
      assert.equal(distributed.filter(id => id === f.scope.conversationId).length, answer === "yes" ? 1 : 0);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.scope.conversationId } })).agentId, null);
      if (answer === "no") assert.equal(await db.chatbotEvent.count({ where: { sessionId: terminal!.id,
        kind: "GENERIC_COMMERCIAL_HANDOFF_V1" } }), 0);
    });
  }

  test("UNKNOWN is held without resend and only a matching, authenticated Meta status resolves it", async () => {
    const f = await fixture("Conferir");
    await f.click();
    unknown = true;
    try { await drain(2); } finally { unknown = false; }
    const send = f.outgoing().at(-1)!;
    const op = (await f.operations()).find(row => row.status === "UNKNOWN");
    assert(send.payload.biz_opaque_callback_data && op);
    const previous = f.outgoing().length;
    await drain(2);
    assert.equal(f.outgoing().length, previous);
    const status = { statuses: [{ id: send.id, status: "delivered", recipient_id: f.phone,
      biz_opaque_callback_data: send.payload.biz_opaque_callback_data }] };
    const other = await fixture("Conferir", false);
    await other.post(status);
    await f.post({ statuses: [{ ...status.statuses[0], recipient_id: "5500000000000" }] });
    await f.post(status, 403, false);
    assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } })).status, "UNKNOWN");
    await assert.rejects(createOutboundOperationService(provider).reserve({ ...f.scope, operationId: op.id,
      expectedGeneration: op.authorityGeneration }), /OPERATION_NOT_FOUND/);
    await f.post(status);
    await f.post(status);
    assert.equal((await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } })).status, "SENT");
    assert.equal(await db.message.count({ where: { conversationId: f.scope.conversationId, providerMessageId: send.id } }), 1);
    assert.equal(await db.authorityEvent.count({ where: { ...f.scope, operationId: op.id, kind: "RECONCILE_UNKNOWN" } }), 1);
    await setCltCompanyEnabled(provider, { companyId: f.company.id, actorUserId: f.admin.id, enabled: false });
    await setCltCompanyEnabled(provider, { companyId: f.company.id, actorUserId: f.admin.id, enabled: true });
    await drain(2);
    assert.equal((await f.session())?.status, "CLOSED");
    assert.equal(f.outgoing().length, previous);
  });

  test("old prompts, archived bindings and template edits cannot release new sends", async () => {
    const f = await fixture("Verificar");
    await f.click();
    await drain(2);
    const button = f.outgoing().at(-1)!;
    await f.reply("no", button.id, "button");
    await drain();
    const list = f.outgoing().at(-1)!;
    await f.reply("value", button.id, "list");
    assert.equal((await f.session())?.status, "ACTIVE");
    await f.reply("value", list.id, "list");
    assert.equal((await f.session())?.closureReason, "COMPLETED");

    const archived = await fixture("Conferir");
    await archived.click();
    const binding = await db.chatbotTriggerBinding.findFirstOrThrow({ where: { campaignId: archived.campaign.id } });
    await mutateTriggerBinding(provider, { companyId: archived.company.id, actorUserId: archived.admin.id }, {
      action: "ARCHIVE", requestId: randomUUID(), bindingId: binding.id, expectedRevision: binding.revision
    });
    await drain(2);
    assert.equal(archived.outgoing().length, 1);
    assert.equal((await archived.session())?.flowVersionId, archived.version.id);
    assert.equal((await archived.session())?.status, "CLOSED");

    const changed = await fixture("Conferir");
    await changed.click();
    await db.metaTemplate.update({ where: { id: changed.template.id }, data: { components:
      JSON.stringify([{ type: "BODY", text: "Template changed" }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Conferir" }] }]) } });
    await drain(2);
    assert.equal(changed.outgoing().length, 1);
    assert.equal((await changed.session())?.status, "CLOSED");
  });

  test("an old click is refused and rebinding keeps the pinned version of a revoked session", async () => {
    const old = await fixture("Verificar");
    await old.click(undefined, String(Math.floor(Date.now() / 1000) - 86_401));
    assert.equal(await old.session(), null);
    assert.equal(old.outgoing().length, 1);

    const f = await fixture("Conferir");
    await f.click();
    const binding = await db.chatbotTriggerBinding.findFirstOrThrow({ where: { campaignId: f.campaign.id } });
    const next = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: f.version.flowId, number: 2,
      status: "PUBLISHED", definition: f.version.definition, publishedAt: new Date() } });
    // The 07B edit API is intentionally unavailable on completed campaigns.
    await db.campaign.update({ where: { id: f.campaign.id }, data: { status: "SENDING" } });
    await mutateTriggerBinding(provider, { companyId: f.company.id, actorUserId: f.admin.id }, {
      action: "EDIT", requestId: randomUUID(), bindingId: binding.id, expectedRevision: binding.revision,
      campaignId: f.campaign.id, flowId: f.version.flowId, flowVersionId: next.id, buttonIndex: 0,
      templateFingerprint: templateTriggerOptions(f.template).fingerprint
    });
    await drain(2);
    assert.equal(f.outgoing().length, 1);
    assert.equal((await f.session())?.flowVersionId, f.version.id);
    assert.equal((await f.session())?.status, "CLOSED");
  });

  test("canonical CLT wins a conflicting generic binding", async () => {
    const f = await fixture("Conferir", true, true);
    await f.click();
    await drain();
    const occupied = await db.chatbotSession.findFirstOrThrow({ where: f.scope });
    assert.equal(occupied.runtimeAdapter, null);
    assert.equal(occupied.runtimeActorId, f.admin.id);
    assert.equal(await f.session(), null);
    assert.equal((await f.operations()).length, 0);
  });

  test("concurrent drains authorize a causal command once even when the provider call is still open", async () => {
    const f = await fixture("Verificar");
    await f.click();
    let entered!: () => void;
    let release!: () => void;
    const starting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    inFlight = () => { entered(); return held; };
    const first = drain();
    try {
      await Promise.race([starting, first.then(() => { throw new Error("Provider was never entered"); })]);
      await drain();
      assert.equal(f.outgoing().length, 2);
      assert.equal((await f.operations()).filter(op => op.status === "DISPATCHING").length, 1);
    } finally {
      inFlight = undefined;
      release();
      await first;
    }
    await drain(2);
    assert.equal(f.outgoing().length, 3);
  });

  test("human takeover during transport wins and a late response only updates the ledger", async () => {
    const f = await fixture("Conferir");
    const human = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic human",
      email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    await f.click();
    assert.equal(await cltBlocksAiSend(db, f.scope), true);
    assert.equal(await maybeAutoAssignConversation(f.scope), null);
    await assert.rejects(requireCltHumanSend(db, f.scope, human.id), /Assuma a conversa/);
    inFlight = async () => {
      inFlight = undefined;
      await assignConversationToUser({ ...f.scope, assignedToUserId: human.id, assignedByUserId: human.id });
    };
    try { await drain(3); } finally { inFlight = undefined; }
    assert.equal((await f.session())?.status, "CLOSED");
    assert.equal((await f.session())?.authority, "HUMAN");
    assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.scope.conversationId } })).agentId, human.id);
    assert.equal(f.outgoing().length, 2);
    assert.equal((await f.operations()).filter(op => op.status === "SENT").length, 1);
    assert.equal((await f.operations()).filter(op => op.status === "CANCELED").length, 1);
  });
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
