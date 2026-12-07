import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { canonicalChatbotValue } from "./chatbot-canonical";
import type { ChatbotDefinition } from "./chatbot-definition";
import { triggerFingerprint, templateTriggerOptions } from "./chatbot-trigger-contract";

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
  const { setCltCompanyEnabled } = await import("./chatbot-clt-company-control");
  const { createOutboundOperationService } = await import("./outbound-operation.service");
  const { assignConversationToUser, maybeAutoAssignConversation } = await import("./lead-assignment");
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
    if (enabled) await db.company.update({ where: { id: company.id }, data: { genericChatbotCommercialEnabled: true,
      genericChatbotCommercialAuthorizedAt: new Date(Date.now() - 120_000), genericChatbotCommercialAuthorizedByUserId: admin.id } });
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
    await mutateTriggerBinding(provider, { companyId: company.id, actorUserId: admin.id }, {
      action: "CREATE", requestId: randomUUID(), expectedRevision: 0, campaignId: campaign.id, flowId: flow.id, flowVersionId: version.id,
      buttonIndex: 0, templateFingerprint: templateTriggerOptions(template).fingerprint
    });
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

  async function drain(times = 1) {
    const runtime = createCommercialChatbotRuntime(provider, undefined, async scope => { distributed.push(scope.conversationId); });
    const failures: unknown[] = [];
    for (let i = 0; i < times; i++) await runtime.drain(error => failures.push(error));
    if (failures.length) throw failures[0];
  }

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
      else await f.reply("value", followup.id, "list");
      await drain(2);
      const terminal = await f.session();
      assert.equal(terminal?.status, "CLOSED");
      assert.equal(terminal?.closureReason, answer === "yes" ? "HUMAN_HANDOFF" : "COMPLETED");
      assert.equal((await db.conversationAuthority.findFirstOrThrow({ where: f.scope })).state, "HUMAN_QUEUE");
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.scope.conversationId } })).aiPaused, true);
      assert.equal(distributed.filter(id => id === f.scope.conversationId).length, answer === "yes" ? 1 : 0);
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
