import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { mutateChatbotActivation } from "./chatbot-activation.service";
import { isChatbotPilotReleased } from "./chatbot-activation-policy";
import { readActivationAuthorization, companyActivationSnapshot } from "./chatbot-activation-policy";
import { mutateTriggerBinding } from "./chatbot-trigger-binding.service";
import { templateTriggerOptions } from "./chatbot-trigger-contract";
import { configureCltCampaign, setCltCampaignEnabled } from "./chatbot-clt-admin-config";
import { revokeInvalidChatbotSessions } from "./chatbot-activation-revocation";
import { createIsolatedChatbotSessionStore } from "./chatbot-generic-session-store";
import { setCltCompanyEnabled } from "./chatbot-clt-company-control";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_activation_test");
assert.equal(url.protocol, "postgresql:");
const db = new PrismaClient({ log: [] });
const database = { db, provider: "postgresql" as const };
after(() => db.$disconnect());
async function fixture() {
  const company = await db.company.create({ data: { name: "Synthetic activation" } });
  const actor = await db.user.create({ data: { companyId: company.id, role: "ADMIN",
    name: "Synthetic admin", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
  return { company, actor, scope: { companyId: company.id, actorUserId: actor.id } };
}

async function legacyFixture() {
  const f = await fixture();
  await mutateChatbotActivation(database, f.scope, { scope: "GENERAL", enabled: true,
    confirmed: true, expectedRevision: 0, requestId: randomUUID() });
  const channel = await db.channel.create({ data: { companyId: f.company.id, name: "Synthetic CLT",
    provider: "meta", type: "whatsapp", status: "ACTIVE", wabaId: randomUUID(), phoneNumberId: randomUUID() } });
  const campaign = await db.campaign.create({ data: { companyId: f.company.id, channelId: channel.id,
    createdById: f.actor.id, name: "Synthetic CLT", message: "Synthetic", messageType: "TEMPLATE",
    templateName: "synthetic_clt", templateLanguage: "pt_BR" } });
  await db.metaTemplate.create({ data: { companyId: f.company.id, wabaId: channel.wabaId!,
    name: campaign.templateName!, language: campaign.templateLanguage!, metaStatus: "APPROVED", operationalStatus: "READY",
    components: JSON.stringify([{ type: "BODY", text: "Synthetic" }, { type: "BUTTONS",
      buttons: [{ type: "QUICK_REPLY", text: "Conferir" }] }]) } });
  await configureCltCampaign(db, { ...f.scope, campaignId: campaign.id, buttonTitle: "Conferir" });
  await setCltCampaignEnabled(database, { ...f.scope, campaignId: campaign.id, enabled: true });
  const binding = await db.cltChatbotCampaignBinding.findFirstOrThrow({ where: { companyId: f.company.id, campaignId: campaign.id } });
  return { ...f, channel, campaign, binding };
}

function legacyBinding(f: Awaited<ReturnType<typeof legacyFixture>>) {
  return db.cltChatbotCampaignBinding.findUniqueOrThrow({ where: { companyId_channelId_campaignId: {
    companyId: f.company.id, channelId: f.channel.id, campaignId: f.campaign.id } } });
}

async function interruptedStop(f: Awaited<ReturnType<typeof legacyFixture>>) {
  const fault = db.$extends({ query: { cltChatbotCampaignBinding: { async updateMany({ args, query }) {
    if (args.where?.companyId === f.company.id) throw Error("SYNTHETIC_POST_GATE_FAILURE");
    return query(args);
  } } } });
  const receipt = await mutateChatbotActivation({ db: fault as unknown as PrismaClient, provider: "postgresql" }, f.scope,
    { scope: "GENERAL", enabled: false, expectedRevision: 1, requestId: randomUUID() });
  assert.equal(receipt.cleanupPending, true);
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).cltChatbotEnabled, false);
  assert.equal((await legacyBinding(f)).enabled, true);
  return receipt;
}

test("general restart cannot revive an enabled legacy binding after post-gate failure without sessions", async () => {
  const f = await legacyFixture();
  assert.equal(await db.chatbotSession.count({ where: { companyId: f.company.id } }), 0);
  await interruptedStop(f);
  await assert.rejects(mutateChatbotActivation(database, f.scope, { scope: "GENERAL", enabled: true,
    confirmed: true, expectedRevision: 2, requestId: randomUUID() }), /CLEANUP_PENDING/);
  await assert.rejects(setCltCompanyEnabled(database, { ...f.scope, enabled: true }), /CLEANUP_PENDING/);
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).cltChatbotEnabled, false);
  assert.equal(await db.chatbotActivationEvent.count({ where: { companyId: f.company.id } }), 2);
  await revokeInvalidChatbotSessions(database);
  await mutateChatbotActivation(database, f.scope, { scope: "GENERAL", enabled: true,
    confirmed: true, expectedRevision: 2, requestId: randomUUID() });
  assert.equal((await legacyBinding(f)).enabled, false);
  assert.equal(await db.message.count({ where: { conversation: { contact: { companyId: f.company.id } } } }), 0);
});

test("two concurrent general restarts both reject pending legacy revocation", async () => {
  const f = await legacyFixture();
  await interruptedStop(f);
  const results = await Promise.allSettled([0, 1].map(() => mutateChatbotActivation(database, f.scope, {
    scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 2, requestId: randomUUID() })));
  for (const result of results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") assert.match(String(result.reason), /CLEANUP_PENDING/);
  }
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).cltChatbotEnabled, false);
  await revokeInvalidChatbotSessions(database);
  assert.equal((await legacyBinding(f)).enabled, false);
});

test("legacy cleanup holds the Company fence against a concurrent general restart", async () => {
  const f = await legacyFixture(); await interruptedStop(f);
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const paused = db.$extends({ query: { cltChatbotCampaignBinding: { async updateMany({ args, query }) {
    if (args.where?.companyId === f.company.id) { entered(); await held; }
    return query(args);
  } } } });
  const peerUrl = new URL(url); const application = "activation-restart-" + randomUUID();
  peerUrl.searchParams.set("application_name", application);
  const peer = new PrismaClient({ datasources: { db: { url: peerUrl.href } }, log: [] });
  const cleanup = revokeInvalidChatbotSessions({ db: paused as unknown as PrismaClient, provider: "postgresql" }, { ...f.scope, scope: "GENERAL" });
  let restarting: Promise<unknown> | undefined;
  try {
    await Promise.race([ready, cleanup.then(() => { throw Error("Cleanup did not reach binding fence"); })]);
    restarting = mutateChatbotActivation({ db: peer, provider: "postgresql" }, f.scope, {
      scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 2, requestId: randomUUID() });
    // Observe rejection immediately too, rather than leaving a promise unhandled while polling.
    const outcome = restarting.then(value => ({ value, error: null }), error => ({ value: null, error }));
    let blocked = false;
    for (let i = 0; i < 200 && !blocked; i++) {
      const [row] = await db.$queryRaw<Array<{ blocked: boolean }>>`SELECT EXISTS(
        SELECT 1 FROM pg_stat_activity WHERE application_name=${application} AND wait_event_type='Lock') AS blocked`;
      blocked = row.blocked;
    }
    assert.equal(blocked, true, "restart must wait for cleanup's Company SHARE lock");
    release(); await cleanup;
    const result = await outcome;
    if (result.error) assert.match(String(result.error), /CLEANUP_PENDING|P2034|write conflict|deadlock/i);
    assert.equal((await legacyBinding(f)).enabled, false);
    assert.equal(await db.chatbotSession.count({ where: { companyId: f.company.id } }), 0);
  } finally {
    release(); await Promise.allSettled([cleanup, ...(restarting ? [restarting] : [])]); await peer.$disconnect();
  }
});

test("demoted shutdown actor cannot strand legacy bindings behind an isolated session; fresh ADMIN resumes audited cleanup", async () => {
  const f = await legacyFixture();
  const channel = await db.channel.create({ data: { companyId: f.company.id, name: "Synthetic sandbox", provider: "sandbox" } });
  const contact = await db.contact.create({ data: { companyId: f.company.id, name: "Synthetic sandbox", phone: "5500000000000" } });
  const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id } });
  const flow = await db.chatbotFlow.create({ data: { companyId: f.company.id, name: "Synthetic sandbox" } });
  const version = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id,
    number: 1, status: "PUBLISHED", publishedAt: new Date(), definition: JSON.stringify({ schemaVersion: 1,
      entryStepId: "end", steps: [{ id: "end", type: "END" }] }) } });
  const receipts = { authenticate() { throw Error("NO_TRANSPORT"); }, read() { throw Error("NO_TRANSPORT"); } };
  const store = createIsolatedChatbotSessionStore(database, { actorUserId: f.actor.id, receipts });
  const scope = { companyId: f.company.id, channelId: channel.id, contactId: contact.id,
    conversationId: conversation.id, flowId: flow.id, flowVersionId: version.id, sessionId: randomUUID() };
  await store.initialize(scope);
  await store.create(scope, new Date(Date.now() + 600000));
  await interruptedStop(f);
  await db.user.update({ where: { id: f.actor.id }, data: { role: "AGENT" } });
  assert.equal(await revokeInvalidChatbotSessions(database), true);
  assert.equal((await legacyBinding(f)).enabled, false);
  assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: scope.sessionId } })).status, "ACTIVE");
  assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: conversation.id } })).state, "CHATBOT");
  const replacement = await db.user.create({ data: { companyId: f.company.id, role: "ADMIN", name: "Synthetic recovery",
    email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
  const actor = { companyId: f.company.id, actorUserId: replacement.id };
  await assert.rejects(mutateChatbotActivation(database, actor, { scope: "GENERAL", enabled: true,
    confirmed: true, expectedRevision: 2, requestId: randomUUID() }), /CLEANUP_PENDING/);
  const recovery = await mutateChatbotActivation(database, actor, { scope: "GENERAL", enabled: false,
    expectedRevision: 2, requestId: randomUUID(), reason: "EXPLICIT_ADMIN_RECOVERY" });
  assert.equal(recovery.cleanupPending, false);
  const evidence = await db.chatbotActivationEvent.findUniqueOrThrow({ where: { id: recovery.eventId } });
  assert.equal(evidence.actorUserId, replacement.id); assert.equal(evidence.kind, "NOOP");
  assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: scope.sessionId } })).status, "CLOSED");
  const authority = await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: conversation.id } });
  assert.equal(authority.state, "HUMAN_QUEUE"); assert.equal(authority.generation, BigInt(2));
  await mutateChatbotActivation(database, actor, { scope: "GENERAL", enabled: true,
    confirmed: true, expectedRevision: 2, requestId: randomUUID() });
  assert.equal((await legacyBinding(f)).enabled, false);
});

for (const role of ["ADMIN", "SUPERVISOR", "AGENT"] as const) test(`restart recovery retains the real shutdown actor after role ${role}`, async () => {
  const f = await legacyFixture(), other = await legacyFixture();
  const contact = await db.contact.create({ data: { companyId: f.company.id, name: "Synthetic human", phone: "5547999999999" } });
  const human = await db.conversation.create({ data: { contactId: contact.id, channelId: f.channel.id,
    agentId: f.actor.id, status: "OPEN" } });
  const stop = await interruptedStop(f);
  await assert.rejects(db.user.delete({ where: { id: f.actor.id } }));
  await db.user.update({ where: { id: f.actor.id }, data: { role } });
  // A new invocation emulates restart: recovery discovers the durable stop, not an in-memory task.
  await revokeInvalidChatbotSessions(database);
  const binding = await legacyBinding(f);
  assert.equal(binding.enabled, false);
  assert.equal(binding.activatedByUserId, f.actor.id);
  assert.equal(binding.enabledAt?.getTime(), f.binding.enabledAt?.getTime());
  assert.equal((await db.chatbotActivationEvent.findUniqueOrThrow({ where: { id: stop.eventId } })).actorUserId, f.actor.id);
  assert.equal(await db.chatbotActivationEvent.count({ where: { companyId: f.company.id } }), 2);
  assert.deepEqual(await db.conversation.findUniqueOrThrow({ where: { id: human.id } }), human);
  assert.equal((await legacyBinding(other)).enabled, true);
  assert.deepEqual(await db.campaign.findUniqueOrThrow({ where: { id: f.campaign.id } }), f.campaign);
  const replacement = await db.user.create({ data: { companyId: f.company.id, role: "ADMIN", name: "Synthetic replacement",
    email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
  await mutateChatbotActivation(database, { companyId: f.company.id, actorUserId: replacement.id }, {
    scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 2, requestId: randomUUID() });
  assert.equal((await legacyBinding(f)).enabled, false);
});
test("pilot closed, explicit ADMIN, audited transitions and idempotence", async () => {
  assert.equal(await isChatbotPilotReleased(db, "postgresql"), false);
  const { company, scope } = await fixture();
  assert.equal(company.chatbotControlRevision, 0);
  assert.equal(company.genericChatbotCommercialEpoch, BigInt(0));
  const request = { scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 0, requestId: randomUUID() };
  const receipt = await mutateChatbotActivation(database, scope, request);
  const persisted = await db.company.findUniqueOrThrow({ where: { id: company.id } });
  assert.equal(persisted.cltChatbotEnabled, true);
  assert.equal(persisted.chatbotControlRevision, 1);
  assert.equal(await db.chatbotActivationEvent.count({ where: { companyId: company.id, id: receipt.eventId } }), 1);
  const replay = await mutateChatbotActivation(database, scope, request);
  assert.equal(replay.eventId, receipt.eventId);
  assert.equal(replay.replay, true);
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: company.id } })).chatbotControlRevision, 1);
  await assert.rejects(mutateChatbotActivation(database, scope, { ...request, enabled: false }), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(mutateChatbotActivation(database, scope, { ...request, requestId: randomUUID() }), /REVISION_CONFLICT/);
  await assert.rejects(db.chatbotActivationEvent.delete({ where: { id: receipt.eventId } }));
  await assert.rejects(db.chatbotActivationEvent.update({ where: { id: receipt.eventId }, data: { reason: "tampered" } }));
  await assert.rejects(db.$executeRaw`TRUNCATE "ChatbotActivationEvent" CASCADE`);
});
test("raw changes without matching same-transaction evidence cannot persist", async () => {
  const { company } = await fixture();
  await assert.rejects(db.$transaction(async tx => {
    await tx.company.update({ where: { id: company.id }, data: { cltChatbotEnabled: true, chatbotControlRevision: 1 } });
    await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
  }));
  const row = await db.company.findUniqueOrThrow({ where: { id: company.id } });
  assert.equal(row.cltChatbotEnabled, false);
  assert.equal(row.chatbotControlRevision, 0);
});

async function configuredFixture(existing?: Awaited<ReturnType<typeof fixture>>) {
  const f = existing ?? await fixture();
  const request = (scope: string, enabled: boolean, expectedRevision: number, targetId?: string) =>
    mutateChatbotActivation(database, f.scope, { scope, enabled, expectedRevision, confirmed: enabled,
      requestId: randomUUID(), ...(targetId ? { targetId } : {}) });
  if (!existing) { await request("GENERAL", true, 0); await request("COMMERCIAL", true, 1); }
  const flow = await db.chatbotFlow.create({ data: { companyId: f.company.id,
    id: "visual-" + randomUUID().replaceAll("-", "").slice(0, 25), name: "Synthetic visual", isActive: false } });
  const version = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id, number: 1,
    status: "PUBLISHED", publishedAt: new Date(), definition: JSON.stringify({
      schemaVersion: 1, entryStepId: "done", steps: [{ id: "done", type: "END" }] }) } });
  await db.chatbotFlow.update({ where: { id: flow.id }, data: { publishedVersionId: version.id } });
  const channel = await db.channel.create({ data: { companyId: f.company.id, name: "Synthetic", provider: "meta",
    type: "whatsapp", wabaId: randomUUID(), status: "ACTIVE" } });
  const campaign = await db.campaign.create({ data: { companyId: f.company.id, createdById: f.actor.id,
    channelId: channel.id, name: "Synthetic campaign", message: "Synthetic", messageType: "TEMPLATE",
    templateName: "synthetic", templateLanguage: "pt_BR" } });
  const template = await db.metaTemplate.create({ data: { companyId: f.company.id, wabaId: channel.wabaId!,
    name: "synthetic", language: "pt_BR", metaStatus: "APPROVED", operationalStatus: "READY",
    components: JSON.stringify([{ type: "BODY", text: "Synthetic" }, {
      type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Synthetic option" }] }]) } });
  const configured = await mutateTriggerBinding(database, f.scope, { action: "CREATE", requestId: randomUUID(),
    expectedRevision: 0, campaignId: campaign.id, flowId: flow.id, flowVersionId: version.id, buttonIndex: 0,
    templateFingerprint: templateTriggerOptions(template).fingerprint });
  const binding = configured.binding;
  const evidence = await db.chatbotTriggerBindingEvent.findUniqueOrThrow({ where: {
    companyId_bindingId_nextRevision: { companyId: f.company.id, bindingId: binding.id, nextRevision: binding.revision } } });
  const decision = () => db.$transaction(tx => readActivationAuthorization(tx, "postgresql", {
    companyId: f.company.id, flowId: flow.id, bindingId: binding.id, bindingEventId: evidence.id }));
  return { ...f, request, flow, version, channel, campaign, binding, evidence, decision };
}
test("four approvals still cannot enable the pilot; parent epochs never revive descendants", async () => {
  const f = await configuredFixture();
  assert.equal((await f.decision()).reason, "FLOW_DISABLED");
  await f.request("FLOW", true, 0, f.flow.id);
  assert.equal((await f.decision()).reason, "BINDING_DISABLED");
  await f.request("BINDING", true, 0, f.binding.id);
  assert.equal((await f.decision()).reason, "PILOT_NOT_RELEASED");
  assert.equal(await db.chatbotSession.count({ where: { companyId: f.company.id } }), 0);
  assert.equal(await db.outboundOperation.count({ where: { companyId: f.company.id } }), 0);
  await f.request("FLOW", false, 1, f.flow.id);
  await f.request("FLOW", true, 2, f.flow.id);
  assert.equal((await f.decision()).reason, "BINDING_AUTHORIZATION_REVOKED");
  await f.request("BINDING", true, 1, f.binding.id);
  assert.equal((await f.decision()).reason, "PILOT_NOT_RELEASED");
  await f.request("COMMERCIAL", false, 2);
  await f.request("COMMERCIAL", true, 3);
  assert.equal((await f.decision()).reason, "FLOW_AUTHORIZATION_REVOKED");
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).cltChatbotEnabled, true);
  assert.equal((await db.chatbotFlow.findUniqueOrThrow({ where: { id: f.flow.id } })).isActive, false);
});
test("binding editing and archival require fresh approval, never alter the pinned version", async () => {
  const f = await configuredFixture();
  await f.request("FLOW", true, 0, f.flow.id); await f.request("BINDING", true, 0, f.binding.id);
  await mutateTriggerBinding(database, f.scope, { action: "EDIT", bindingId: f.binding.id,
    expectedRevision: f.binding.revision, requestId: randomUUID(), campaignId: f.campaign.id,
    flowId: f.flow.id, flowVersionId: f.version.id, buttonIndex: 0, templateFingerprint: f.binding.templateFingerprint });
  const current = await db.chatbotTriggerBindingEvent.findUniqueOrThrow({ where: {
    companyId_bindingId_nextRevision: { companyId: f.company.id, bindingId: f.binding.id, nextRevision: 1 } } });
  const decision = await db.$transaction(tx => readActivationAuthorization(tx, "postgresql", {
    companyId: f.company.id, flowId: f.flow.id, bindingId: f.binding.id, bindingEventId: current.id }));
  assert.equal(decision.reason, "BINDING_CONFIGURATION_CHANGED");
  await f.request("BINDING", true, 1, f.binding.id);
  assert.equal((await db.chatbotTriggerBinding.findUniqueOrThrow({ where: { id: f.binding.id } })).flowVersionId, f.version.id);
  await mutateTriggerBinding(database, f.scope, { action: "ARCHIVE", bindingId: f.binding.id,
    expectedRevision: 1, requestId: randomUUID() });
  await assert.rejects(f.request("BINDING", true, 2, f.binding.id), /BINDING_INCOMPATIBLE/);
});
test("independent flows and bindings share no approval; publication never swaps pinned versions",async()=>{
  const a=await configuredFixture(), b=await configuredFixture(a);
  for(const f of [a,b]) {await f.request("FLOW",true,0,f.flow.id);await f.request("BINDING",true,0,f.binding.id);}
  await a.request("BINDING",false,1,a.binding.id);
  assert.equal((await a.decision()).reason,"BINDING_DISABLED");
  assert.equal((await b.decision()).reason,"PILOT_NOT_RELEASED");
  await a.request("FLOW",false,1,a.flow.id);
  assert.equal((await b.decision()).reason,"PILOT_NOT_RELEASED");
  const version=await db.chatbotFlowVersion.create({data:{companyId:b.company.id,flowId:b.flow.id,number:2,
    status:"PUBLISHED",publishedAt:new Date(),definition:b.version.definition}});
  await db.chatbotFlow.update({where:{id:b.flow.id},data:{publishedVersionId:version.id}});
  assert.equal((await db.chatbotTriggerBinding.findUniqueOrThrow({where:{id:b.binding.id}})).flowVersionId,b.version.id);
  assert.equal((await b.decision()).reason,"PILOT_NOT_RELEASED");
});
test("the service cannot return success for a transaction missing its deferred audit",async()=>{
  const f=await fixture();
  const faulty=db.$extends({query:{chatbotActivationEvent:{async create(){
    return {id:"synthetic-not-persisted"} as never;
  }}}});
  await assert.rejects(mutateChatbotActivation({db:faulty as unknown as PrismaClient,provider:"postgresql"},f.scope,{
    scope:"GENERAL",enabled:true,confirmed:true,expectedRevision:0,requestId:randomUUID()}),/ACTIVATION_AUDIT_REQUIRED/);
  assert.equal((await db.company.findUniqueOrThrow({where:{id:f.company.id}})).cltChatbotEnabled,false);
  assert.equal(await db.chatbotActivationEvent.count({where:{companyId:f.company.id}}),0);
});
test("ADMIN scope and company isolation are enforced before any mutation", async () => {
  const f = await fixture(), other = await fixture();
  const request = { scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 0, requestId: randomUUID() };
  await assert.rejects(mutateChatbotActivation(database, { companyId: f.company.id, actorUserId: other.actor.id }, request), /FORBIDDEN/);
  await db.user.update({ where: { id: f.actor.id }, data: { role: "AGENT" } });
  await assert.rejects(mutateChatbotActivation(database, f.scope, request), /FORBIDDEN/);
  assert.equal(await db.chatbotActivationEvent.count({ where: { companyId: f.company.id } }), 0);
});
test("CAS concurrency has one winner and neither lost updates nor duplicate audit", async () => {
  const f = await fixture();
  const values = await Promise.allSettled([0, 1].map(() => mutateChatbotActivation(database, f.scope,
    { scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 0, requestId: randomUUID() })));
  assert.equal(values.filter(value => value.status === "fulfilled").length, 1);
  assert.equal(values.filter(value => value.status === "rejected").length, 1);
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).chatbotControlRevision, 1);
  assert.equal(await db.chatbotActivationEvent.count({ where: { companyId: f.company.id } }), 1);
});
test("audit recognizes genuine savepoints, rejects rollback and old evidence", async () => {
  const f = await fixture();
  await db.$transaction(async tx => {
    const before = await tx.company.findUniqueOrThrow({ where: { id: f.company.id } });
    const next = await tx.company.update({ where: { id: before.id }, data: { cltChatbotEnabled: true, chatbotControlRevision: 1 } });
    await tx.$executeRawUnsafe("SAVEPOINT activation_event");
    await tx.chatbotActivationEvent.create({ data: { companyId: before.id, scope: "GENERAL", kind: "CHANGE",
      actorUserId: f.actor.id, requestId: randomUUID(), fingerprint: "a".repeat(64), desiredEnabled: true,
      previousRevision: 0, nextRevision: 1, previousEpoch: BigInt(0), nextEpoch: BigInt(0),
      auditTransactionId:"forged",previousSnapshot: companyActivationSnapshot(before), snapshot: companyActivationSnapshot(next) } });
    await tx.$executeRawUnsafe("RELEASE SAVEPOINT activation_event");
    await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
  });
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).cltChatbotEnabled, true);
  await assert.rejects(db.$transaction(async tx => {
    await tx.company.update({ where: { id: f.company.id }, data: { cltChatbotEnabled: false,
      chatbotControlRevision: 2, genericChatbotCommercialEpoch: BigInt(1) } });
    await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
  }));
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: f.company.id } })).cltChatbotEnabled, true);
  assert.notEqual((await db.chatbotActivationEvent.findFirstOrThrow({where:{companyId:f.company.id}})).auditTransactionId,"forged");
  await assert.rejects(db.$transaction(async tx=>{
    const before=await tx.company.findUniqueOrThrow({where:{id:f.company.id}});
    const next=await tx.company.update({where:{id:f.company.id},data:{cltChatbotEnabled:false,chatbotControlRevision:2,genericChatbotCommercialEpoch:BigInt(1)}});
    await tx.$executeRawUnsafe("SAVEPOINT discarded_audit");
    await tx.chatbotActivationEvent.create({data:{companyId:f.company.id,scope:"GENERAL",kind:"CHANGE",
      actorUserId:f.actor.id,requestId:randomUUID(),fingerprint:"b".repeat(64),desiredEnabled:false,
      previousRevision:1,nextRevision:2,previousEpoch:BigInt(0),nextEpoch:BigInt(1),
      previousSnapshot:companyActivationSnapshot(before),snapshot:companyActivationSnapshot(next)}});
    await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT discarded_audit");
    await tx.$executeRawUnsafe("RELEASE SAVEPOINT discarded_audit");
    await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
  }),/ACTIVATION_AUDIT_REQUIRED/);
  assert.equal((await db.company.findUniqueOrThrow({where:{id:f.company.id}})).chatbotControlRevision,1);
});

test("authenticated API derives company and actor from session, not from client", async () => {
  const { createSessionToken } = await import("./auth");
  const api = await import("../app/api/chatbot/activation-controls/route");
  const { NextRequest } = await import("next/server");
  const f = await fixture(), foreign = await fixture();
  const agent = await db.user.create({ data: { companyId: f.company.id, role: "AGENT",
    name: "Synthetic agent", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
  const token = (user: typeof f.actor) => createSessionToken({ ...user, role: user.role as "ADMIN" }, user.passwordHash);
  const request = (method: string, user?: typeof f.actor, body?: unknown) => new NextRequest(
    "https://synthetic.invalid/api/chatbot/activation-controls", { method,
      headers: user ? { cookie: "crm_session=" + token(user), "Content-Type": "application/json" } : {},
      ...(body ? { body: JSON.stringify(body) } : {}) });
  const input = { scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 0, requestId: randomUUID() };
  assert.equal((await api.PATCH(request("PATCH", undefined, input))).status, 401);
  assert.equal((await api.PATCH(request("PATCH", agent, input))).status, 403);
  assert.equal((await api.PATCH(request("PATCH", f.actor, { ...input, companyId: foreign.company.id }))).status, 400);
  const response = await api.PATCH(request("PATCH", f.actor, input));
  assert.equal(response.status, 200);
  assert.equal((await db.company.findUniqueOrThrow({ where: { id: foreign.company.id } })).cltChatbotEnabled, false);
  const state = await api.GET(request("GET", f.actor));
  assert.equal(state.status, 200);
  assert.match(state.headers.get("Cache-Control") ?? "", /no-store/);
  const view = await state.json();
  assert.equal(view.company.general, true);
  assert.equal(view.pilotReleased, false);
  assert.equal(view.events.length, 1);
  assert.equal((await (await api.GET(request("GET", foreign.actor))).json()).events.length, 0);
  const sharedDb = (await import("./db")).prisma;
  await sharedDb.$disconnect();
});
