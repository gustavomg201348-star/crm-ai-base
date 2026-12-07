import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { tmpdir } from "node:os";
import { dirname, resolve, basename } from "node:path";
import { createEditorHistory } from "./chatbot-visual-editor";
import { serializeDraft } from "./chatbot-visual-draft";
import { publishVisualDraft } from "./chatbot-visual-publication";
import { mutateTriggerBinding, campaignTriggerContext, diagnoseTriggerBinding } from "./chatbot-trigger-binding.service";
import { triggerDatabase } from "./chatbot-trigger-database";
import { requireUnreferencedTriggerCampaign } from "./chatbot-trigger-protected-delete";
import { createChatbotFoundation } from "./chatbot-foundation.service";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";

const url = process.env.DATABASE_URL ?? "";
if (url.startsWith("file:")) {
  assert.equal(dirname(resolve(url.slice(5))), resolve(tmpdir())); assert(/^qevora-trigger-.*\.db$/.test(basename(url.slice(5))));
} else {
  const parsed = new URL(url); assert.equal(parsed.hostname, "127.0.0.1");
  assert.equal(parsed.pathname, "/qevora_visual_drafts_test"); assert.equal(parsed.search, "?schema=public");
}
const db = new PrismaClient({ log: [] }); after(() => db.$disconnect());
test("trigger bindings remain administrative, scoped, immutable and serializable", async t => {
  const database = await triggerDatabase(db);
  const { createSessionToken } = await import("./auth");
  const api = await import("../app/api/chatbot/trigger-bindings/route");
  const company = await db.company.create({ data: { name: "Synthetic 07B", cltChatbotEnabled: true } });
  const foreign = await db.company.create({ data: { name: "Foreign 07B" } });
  async function actor(companyId: string, role: string) {
    const user = await db.user.create({ data: { companyId, name: "Synthetic " + role, role, email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    return { ...user, token: createSessionToken({ ...user, role: role as "ADMIN" }, user.passwordHash) };
  }
  const admin = await actor(company.id, "ADMIN"), other = await actor(foreign.id, "ADMIN"), agent = await actor(company.id, "AGENT"), supervisor = await actor(company.id, "SUPERVISOR");
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider: "meta", wabaId: "synthetic-waba" } });
  const foreignChannel = await db.channel.create({ data: { companyId: foreign.id, name: "Foreign", provider: "meta", wabaId: "foreign" } });
  const components = JSON.stringify([{ type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Conferir" }, { type: "QUICK_REPLY", text: "Verificar" }] }]);
  const template = await db.metaTemplate.create({ data: { companyId: company.id, wabaId: channel.wabaId!, name: "synthetic", language: "pt_BR", operationalStatus: "READY", metaStatus: "APPROVED", components } });
  async function campaign(channelId = channel.id, companyId = company.id) {
    return db.campaign.create({ data: { companyId, channelId, name: "Synthetic campaign", message: "fixture", messageType: "TEMPLATE", templateName: "synthetic", templateLanguage: "pt_BR", status: "DRAFT" } });
  }
  const c = await campaign(); const context = await campaignTriggerContext(db, company.id, c.id);
  const definition = { schemaVersion: 1, entryStepId: "text", steps: [{ id: "text", type: "TEXT", text: "Synthetic", next: "end" }, { id: "end", type: "END" }] };
  const document = createEditorHistory(definition).present;
  const draft = await db.chatbotVisualDraft.create({ data: { companyId: company.id, name: "Synthetic visual", ...serializeDraft(document, null) } });
  const published = await publishVisualDraft(db, { companyId: company.id, actorUserId: admin.id, draftId: draft.id, revision: 0, latestVersionId: null });
  assert.equal(published.status, "PUBLISHED"); if (published.status !== "PUBLISHED") throw Error("fixture");
  const v1 = await db.chatbotFlowVersion.findUniqueOrThrow({ where: { id: published.version.id } });
  const scope = { companyId: company.id, actorUserId: admin.id };
  const foundation = createChatbotFoundation(db);
  const legacyFlow = await foundation.createDraft({ companyId: company.id, name: "Existing CLT session", definition: buildCltQualificationDefinition() });
  const legacyVersion = await foundation.publishVersion({ companyId: company.id, flowId: legacyFlow.flow.id, versionId: legacyFlow.version.id, expectedRevision: 0 });
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic existing session", phone: "00000000000" } });
  const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id } });
  const existingSession = await foundation.createSession({ companyId: company.id, channelId: channel.id, contactId: contact.id,
    conversationId: conversation.id, flowId: legacyFlow.flow.id, flowVersionId: legacyVersion.id, expiresAt: new Date(Date.now() + 60_000) });
  const input = { action: "CREATE", requestId: randomUUID(), expectedRevision: 0, campaignId: c.id, flowId: v1.flowId, flowVersionId: v1.id, buttonIndex: 0, templateFingerprint: context.fingerprint };
  function request(method: string, token?: string, body?: object, query = "") {
    return new NextRequest("https://synthetic.invalid/api/chatbot/trigger-bindings" + query, { method,
      headers: token ? { cookie: "crm_session=" + token, "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  }
  const commercial = async () => Promise.all([db.chatbotSession.count(), db.chatbotEvent.count(), db.chatbotOutbox.count(), db.outboundOperation.count(), db.conversationAuthority.count(), db.message.count(), db.cltChatbotCampaignBinding.findMany(), db.campaign.findUnique({ where: { id: c.id } })]);
  const before = await commercial();
  const first = await mutateTriggerBinding(database, scope, input); const row = first.binding;
  await t.test("create, exact replay, conflicting replay and permissions", async () => {
    assert.equal(row.revision, 0); assert.equal(row.state, "CONFIGURED");
    assert.equal((await mutateTriggerBinding(database, scope, input)).replay, true);
    await assert.rejects(mutateTriggerBinding(database, scope, { ...input, buttonIndex: 1 }), /IDEMPOTENCY_CONFLICT/);
    for (const person of [undefined, agent, supervisor, other]) {
      const response = await api.POST(request("POST", person?.token, { ...input, requestId: randomUUID() }));
      assert([401,403,404].includes(response.status));
    }
    assert.equal((await api.GET(request("GET", other.token))).status, 200);
    assert.deepEqual((await (await api.GET(request("GET", other.token))).json()).items, []);
    await assert.rejects(mutateTriggerBinding(database, { companyId: undefined as unknown as string, actorUserId: admin.id }, input), /INVALID_REFERENCE/);
  });
  await t.test("scope FKs, duplicates, invalid references and drafts cannot be linked", async () => {
    await assert.rejects(mutateTriggerBinding(database, scope, { ...input, requestId: randomUUID() }), /BINDING_CONFLICT/);
    const bad = await campaign(foreignChannel.id, foreign.id);
    await assert.rejects(mutateTriggerBinding(database, scope, { ...input, campaignId: bad.id, requestId: randomUUID() }), /CAMPAIGN_NOT_FOUND/);
    await assert.rejects(db.chatbotTriggerBinding.update({ where: { id: row.id }, data: { channelId: foreignChannel.id, revision: 1 } }));
    await assert.rejects(mutateTriggerBinding(database, scope, { ...input, flowVersionId: draft.id, requestId: randomUUID(), buttonIndex: 1 }), /INVALID_VERSION/);
    await assert.rejects(mutateTriggerBinding(database, scope, { ...input, buttonIndex: 9, requestId: randomUUID() }), /INVALID_BUTTON/);
    await assert.rejects(db.chatbotTriggerBinding.create({ data: { ...row, id: randomUUID(), channelId: foreignChannel.id, campaignId: bad.id } }));
  });
  await t.test("audit persistence failure rolls back both the new binding and receipt", async () => {
    const target = await campaign();
    const fault = db.$extends({ query: { chatbotTriggerBindingEvent: { async create() { throw new Error("SYNTHETIC_AUDIT_FAILURE"); } } } });
    const requestId = randomUUID();
    await assert.rejects(mutateTriggerBinding({ db: fault as unknown as PrismaClient, provider: database.provider }, scope,
      { ...input, campaignId: target.id, requestId }), /SYNTHETIC_AUDIT_FAILURE/);
    assert.equal(await db.chatbotTriggerBinding.count({ where: { campaignId: target.id } }), 0);
    assert.equal(await db.chatbotTriggerBindingEvent.count({ where: { requestId } }), 0);
  });
  await t.test("concurrent edits use CAS, record exactly one audit and reject stale state", async () => {
    const edit = { ...input, action: "EDIT", bindingId: row.id, requestId: randomUUID() };
    const results = await Promise.allSettled([mutateTriggerBinding(database, scope, edit), mutateTriggerBinding(database, scope, { ...edit, requestId: randomUUID() })]);
    assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
    assert.equal((await db.chatbotTriggerBinding.findUniqueOrThrow({ where: { id: row.id } })).revision, 1);
    assert.equal(await db.chatbotTriggerBindingEvent.count({ where: { bindingId: row.id } }), 2);
    await assert.rejects(mutateTriggerBinding(database, scope, { ...edit, requestId: randomUUID() }), /REVISION_CONFLICT/);
  });
  await t.test("concurrent creation, idempotent replay and API confirmation never duplicate events", async () => {
    const target = await campaign();
    const duplicate = { ...input, campaignId: target.id, requestId: randomUUID() };
    const results = await Promise.allSettled([mutateTriggerBinding(database, scope, duplicate), mutateTriggerBinding(database, scope, duplicate)]);
    assert(results.some(item => item.status === "fulfilled"));
    assert.equal((await mutateTriggerBinding(database, scope, duplicate)).replay, true);
    assert.equal(await db.chatbotTriggerBinding.count({ where: { campaignId: target.id } }), 1);
    assert.equal(await db.chatbotTriggerBindingEvent.count({ where: { campaignId: target.id } }), 1);
    const apiTarget = await campaign(); const body = { ...input, campaignId: apiTarget.id, requestId: randomUUID() };
    const created = await api.POST(request("POST", admin.token, body)); assert.equal(created.status, 201);
    assert.equal((await created.json()).executable, false);
    assert.equal((await api.POST(request("POST", admin.token, body))).status, 200);
    const event = await db.chatbotTriggerBindingEvent.findFirstOrThrow({ where: { campaignId: apiTarget.id } });
    assert.equal((await api.GET(request("GET", admin.token, undefined, "?view=events&bindingId=" + event.bindingId))).status, 200);
    assert.equal((await api.GET(request("GET", other.token, undefined, "?view=events&bindingId=" + event.bindingId))).status, 404);
  });
  await t.test("new publications never replace pinned versions", async () => {
    (document.blocks[0].step as { text: string }).text = "New synthetic message";
    await db.chatbotVisualDraft.update({ where: { id: draft.id }, data: { ...serializeDraft(document, null), revision: { increment: 1 } } });
    const next = await publishVisualDraft(db, { companyId: company.id, actorUserId: admin.id, draftId: draft.id, revision: 2, latestVersionId: v1.id });
    assert.equal(next.status, "PUBLISHED");
    assert.equal((await db.chatbotTriggerBinding.findUniqueOrThrow({ where: { id: row.id } })).flowVersionId, v1.id);
  });
  await t.test("template changes, payload collisions and ended campaigns produce explicit diagnostics", async () => {
    await db.metaTemplate.update({ where: { id: template.id }, data: { components: components.replace("Verificar", "Outro") } });
    assert.equal(await diagnoseTriggerBinding(db, await db.chatbotTriggerBinding.findUniqueOrThrow({ where: { id: row.id } })), "TEMPLATE_CHANGED");
    await assert.rejects(mutateTriggerBinding(database, scope, { ...input, buttonIndex: 1, requestId: randomUUID() }), /TEMPLATE_CHANGED/);
    await db.metaTemplate.update({ where: { id: template.id }, data: { components: components.replace("Verificar", "CONFERIR") } });
    await assert.rejects(campaignTriggerContext(db, company.id, c.id), /AMBIGUOUS_TRIGGER/);
    await db.metaTemplate.update({ where: { id: template.id }, data: { components } });
    await db.campaign.update({ where: { id: c.id }, data: { status: "COMPLETED" } });
    assert.equal(await diagnoseTriggerBinding(db, await db.chatbotTriggerBinding.findUniqueOrThrow({ where: { id: row.id } })), "CAMPAIGN_ENDED");
    await db.campaign.update({ where: { id: c.id }, data: { status: "DRAFT", updatedAt: c.updatedAt } });
  });
  await t.test("CLT keeps priority and its legacy definition and pointers remain untouched", async () => {
    const foundation = createChatbotFoundation(db);
    const legacy = await foundation.createDraft({ companyId: company.id, name: "Legacy", definition: buildCltQualificationDefinition() });
    const version = await foundation.publishVersion({ companyId: company.id, flowId: legacy.flow.id, versionId: legacy.version.id, expectedRevision: 0 });
    const clt = await db.cltChatbotCampaignBinding.create({ data: { companyId: company.id, channelId: channel.id, campaignId: c.id,
      templateName: "synthetic", templateLanguage: "pt_BR", optionId: "VERIFICAR", flowId: legacy.flow.id, flowVersionId: version.id, enabled: false } });
    await assert.rejects(mutateTriggerBinding(database, scope, { ...input, requestId: randomUUID(), buttonIndex: 1 }), /CLT_CONFLICT/);
    assert.deepEqual(await db.cltChatbotCampaignBinding.findUniqueOrThrow({ where: { companyId_channelId_campaignId: { companyId: company.id, channelId: channel.id, campaignId: c.id } } }), clt);
  });
  await t.test("archive retains audit and references, frees the trigger and never executes", async () => {
    const archive = { action: "ARCHIVE", bindingId: row.id, expectedRevision: 1, requestId: randomUUID() };
    await mutateTriggerBinding(database, scope, archive);
    assert.equal((await mutateTriggerBinding(database, scope, archive)).replay, true);
    await mutateTriggerBinding(database, scope, { ...input, requestId: randomUUID() });
    await assert.rejects(requireUnreferencedTriggerCampaign(db, company.id, c.id), /CAMPAIGN_HAS_PROTECTED_CHATBOT_HISTORY/);
    for (const remove of [() => db.campaign.delete({ where: { id: c.id } }), () => db.channel.delete({ where: { id: channel.id } }),
      () => db.chatbotFlow.delete({ where: { id: v1.flowId } }), () => db.chatbotFlowVersion.delete({ where: { id: v1.id } }),
      () => db.user.delete({ where: { id: admin.id } }), () => db.company.delete({ where: { id: company.id } })]) await assert.rejects(remove());
    const plain = await campaign(); await requireUnreferencedTriggerCampaign(db, company.id, plain.id); await db.campaign.delete({ where: { id: plain.id } });
    const event = await db.chatbotTriggerBindingEvent.findFirstOrThrow({ where: { bindingId: row.id } });
    await assert.rejects(db.chatbotTriggerBindingEvent.update({ where: { id: event.id }, data: { action: "EDIT" } }));
    await assert.rejects(db.chatbotTriggerBindingEvent.delete({ where: { id: event.id } }));
    await assert.rejects(db.chatbotTriggerBinding.delete({ where: { id: row.id } }));
    if (database.provider === "postgresql") {
      await assert.rejects(db.$executeRawUnsafe('TRUNCATE "ChatbotTriggerBindingEvent"'));
      const active = await db.chatbotTriggerBinding.findFirstOrThrow({ where: { companyId: company.id, state: "CONFIGURED" } });
      await assert.rejects(db.$transaction(async tx => { await tx.chatbotTriggerBinding.update({ where: { id: active.id }, data: { revision: { increment: 1 } } }); await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`; }));
      assert.equal((await db.chatbotTriggerBinding.findUniqueOrThrow({ where: { id: active.id } })).revision, active.revision);
    }
    const after = await commercial();
    assert.deepEqual(after.slice(0,6), before.slice(0,6)); assert.deepEqual(after[7], before[7]);
    assert.equal((await api.GET(request("GET", admin.token))).status, 200);
    assert.deepEqual(await db.chatbotSession.findUniqueOrThrow({ where: { id: existingSession.id } }), existingSession);
  });
  await t.test("user deletion reports new protected history without changing unreferenced deletion", async () => {
    const member = await import("../app/api/settings/users/[id]/route");
    const reviewer = await actor(company.id, "ADMIN");
    const denied = await member.DELETE(request("DELETE", reviewer.token), { params: Promise.resolve({ id: admin.id }) });
    assert.equal(denied.status, 409); assert.equal((await denied.json()).error, "USER_HAS_PROTECTED_CHATBOT_HISTORY");
    const plain = await actor(company.id, "AGENT");
    assert.equal((await member.DELETE(request("DELETE", reviewer.token), { params: Promise.resolve({ id: plain.id }) })).status, 200);
  });
});
