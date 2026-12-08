import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { activationDatabase } from "./chatbot-activation-database";
import { mutateChatbotActivation } from "./chatbot-activation.service";
import { isChatbotPilotReleased } from "./chatbot-activation-policy";
import { configureCltCampaign, setCltCampaignEnabled } from "./chatbot-clt-admin-config";
import { revokeInvalidChatbotSessions } from "./chatbot-activation-revocation";

const url = process.env.DATABASE_URL ?? "";
assert(url.startsWith("file:"));
const file = resolve(url.slice(5));
assert.equal(dirname(file), resolve(tmpdir()));
assert.match(basename(file), /^qevora-activation-.*\.db$/);
const db = new PrismaClient({ log: [] });
const database = { db, provider: "sqlite" as const };
after(() => db.$disconnect());
test("SQLite requires guards, applies audited transitions atomically and never releases pilot", async () => {
  const company = await db.company.create({ data: { name: "Synthetic SQLite activation" } });
  const actor = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Synthetic admin",
    email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
  const scope = { companyId: company.id, actorUserId: actor.id };
  const input = { scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 0, requestId: randomUUID() };
  await assert.rejects(mutateChatbotActivation(database, scope, input), /ACTIVATION_GUARDS_REQUIRED/);
  await db.$executeRawUnsafe("CREATE TRIGGER chatbot_activation_company_audited BEFORE UPDATE ON Company BEGIN SELECT 1; END");
  await assert.rejects(mutateChatbotActivation(database, scope, input), /ACTIVATION_GUARDS_REQUIRED/);
  assert.equal(await db.chatbotActivationEvent.count({where:{companyId:company.id}}),0);
  await db.$executeRawUnsafe("DROP TRIGGER chatbot_activation_company_audited");
  await activationDatabase(database);
  assert.equal(await isChatbotPilotReleased(db, "sqlite"), false);
  const receipt = await mutateChatbotActivation(database, scope, input);
  let row = await db.company.findUniqueOrThrow({ where: { id: company.id } });
  assert.equal(row.cltChatbotEnabled, true); assert.equal(row.chatbotControlRevision, 1);
  assert.equal((await mutateChatbotActivation(database, scope, input)).eventId, receipt.eventId);
  await mutateChatbotActivation(database, scope, { ...input, scope: "COMMERCIAL", expectedRevision: 1, requestId: randomUUID() });
  row = await db.company.findUniqueOrThrow({ where: { id: company.id } });
  assert.equal(row.genericChatbotCommercialEnabled, true); assert.equal(row.genericChatbotCommercialEpoch, BigInt(1));
  await assert.rejects(db.company.update({ where: { id: company.id }, data: { cltChatbotEnabled: false } }));
  await assert.rejects(db.chatbotActivationEvent.delete({ where: { id: receipt.eventId } }));
  await assert.rejects(db.chatbotActivationEvent.update({ where: { id: receipt.eventId }, data: { reason: "tampered" } }));
  await mutateChatbotActivation(database, scope, { ...input, enabled: false, expectedRevision: 2, requestId: randomUUID() });
  row = await db.company.findUniqueOrThrow({ where: { id: company.id } });
  assert.equal(row.cltChatbotEnabled, false); assert.equal(row.genericChatbotCommercialEnabled, false);
  assert.equal(row.genericChatbotCommercialEpoch, BigInt(2));
  assert.equal(await db.chatbotActivationEvent.count({ where: { companyId: company.id } }), 3);
});
test("SQLite child controls retain exact snapshots, epochs and append-only audit",async()=>{
  await activationDatabase(database);
  const company=await db.company.create({data:{name:"Synthetic SQLite flow"}});
  const actor=await db.user.create({data:{companyId:company.id,role:"ADMIN",name:"Synthetic",
    email:randomUUID()+"@invalid.test",passwordHash:"synthetic"}});
  const scope={companyId:company.id,actorUserId:actor.id};
  const mutate=(kind:string,enabled:boolean,revision:number,targetId?:string)=>mutateChatbotActivation(database,scope,{
    scope:kind,enabled,confirmed:enabled,expectedRevision:revision,requestId:randomUUID(),...(targetId?{targetId}:{})});
  await mutate("GENERAL",true,0);await mutate("COMMERCIAL",true,1);
  const flow=await db.chatbotFlow.create({data:{companyId:company.id,isActive:false,name:"Synthetic visual",
    id:"visual-"+randomUUID().replaceAll("-","").slice(0,25)}});
  const version=await db.chatbotFlowVersion.create({data:{companyId:company.id,flowId:flow.id,number:1,status:"PUBLISHED",
    publishedAt:new Date(),definition:JSON.stringify({schemaVersion:1,entryStepId:"end",steps:[{id:"end",type:"END"}]})}});
  await db.chatbotFlow.update({where:{id:flow.id},data:{publishedVersionId:version.id}});
  await mutate("FLOW",true,0,flow.id);
  const initial=await db.chatbotActivationControl.findUniqueOrThrow({where:{companyId_flowId:{companyId:company.id,flowId:flow.id}}});
  assert.equal(initial.enabled,true);assert.equal(initial.epoch,BigInt(1));assert.equal(initial.companyEpoch,BigInt(1));
  await assert.rejects(db.chatbotActivationControl.update({where:{id:initial.id},data:{enabled:false,revision:2,epoch:BigInt(2)}}));
  await assert.rejects(db.chatbotActivationControl.delete({where:{id:initial.id}}));
  await mutate("FLOW",false,1,flow.id);
  const closed=await db.chatbotActivationControl.findUniqueOrThrow({where:{id:initial.id}});
  assert.equal(closed.enabled,false);assert.equal(closed.epoch,BigInt(2));assert.equal(closed.revision,2);
  await mutate("FLOW",true,2,flow.id);
  const renewed=await db.chatbotActivationControl.findUniqueOrThrow({where:{id:initial.id}});
  assert.equal(renewed.epoch,BigInt(3));
  assert.equal(await db.chatbotActivationEvent.count({where:{companyId:company.id,controlId:initial.id}}),3);
});

test("SQLite cannot reenable the general gate before legacy bindings are revoked", async () => {
  await activationDatabase(database);
  const company = await db.company.create({ data: { name: "Synthetic SQLite CLT", cltChatbotEnabled: true } });
  const actor = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Synthetic",
    email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
  const scope = { companyId: company.id, actorUserId: actor.id };
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider: "meta",
    type: "whatsapp", status: "ACTIVE", phoneNumberId: randomUUID(), wabaId: randomUUID() } });
  const campaign = await db.campaign.create({ data: { companyId: company.id, channelId: channel.id, createdById: actor.id,
    name: "Synthetic", message: "Synthetic", messageType: "TEMPLATE", templateName: "synthetic", templateLanguage: "pt_BR" } });
  await db.metaTemplate.create({ data: { companyId: company.id, wabaId: channel.wabaId!, name: "synthetic", language: "pt_BR",
    metaStatus: "APPROVED", operationalStatus: "READY", components: JSON.stringify([{ type: "BUTTONS",
      buttons: [{ type: "QUICK_REPLY", text: "Conferir" }] }]) } });
  await configureCltCampaign(db, { ...scope, campaignId: campaign.id, buttonTitle: "Conferir" });
  await setCltCampaignEnabled(database, { ...scope, campaignId: campaign.id, enabled: true });
  const fault = db.$extends({ query: { cltChatbotCampaignBinding: { async updateMany() { throw Error("SYNTHETIC_CLEANUP_FAILURE"); } } } });
  const stop = await mutateChatbotActivation({ db: fault as unknown as PrismaClient, provider: "sqlite" }, scope, {
    scope: "GENERAL", enabled: false, expectedRevision: 0, requestId: randomUUID() });
  assert.equal(stop.cleanupPending, true);
  await assert.rejects(mutateChatbotActivation(database, scope, { scope: "GENERAL", enabled: true,
    confirmed: true, expectedRevision: 1, requestId: randomUUID() }), /CLEANUP_PENDING/);
  await revokeInvalidChatbotSessions(database, { ...scope, scope: "GENERAL" });
  await mutateChatbotActivation(database, scope, { scope: "GENERAL", enabled: true,
    confirmed: true, expectedRevision: 1, requestId: randomUUID() });
  assert.equal((await db.cltChatbotCampaignBinding.findFirstOrThrow({ where: { companyId: company.id, campaignId: campaign.id } })).enabled, false);
});
