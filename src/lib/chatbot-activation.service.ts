import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { authorityStorage, type AuthorityDatabase } from "./conversation-authority-storage";
import { activationFingerprint, activationRequire, ChatbotActivationError, nextActivationEpoch, nextActivationRevision,
  parseActivationMutation, type ActivationMutation } from "./chatbot-activation-contract";
import { companyActivationSnapshot, controlActivationSnapshot } from "./chatbot-activation-policy";
import { diagnoseTriggerBinding } from "./chatbot-trigger-binding.service";
import { sqliteActivationGuards } from "./chatbot-activation-database";

export async function mutateChatbotActivation(database:AuthorityDatabase, actor:{companyId:string;actorUserId:string},raw:unknown) {
  const input=parseActivationMutation(raw);
  return changeActivation(database,actor,input);
}
async function changeActivation(database:AuthorityDatabase,actor:{companyId:string;actorUserId:string},input:ActivationMutation,legacyGeneral=false) {
  const {companyId,actorUserId}={...actor};
  activationRequire([companyId,actorUserId].every(id=>typeof id==="string" && /^[a-z0-9_-]{1,120}$/i.test(id)),"INVALID_SCOPE",400);
  const storage=authorityStorage(database), fingerprint=activationFingerprint({companyId,actorUserId,input});
  const receipt=await storage.transaction(async tx=>{
    activationRequire(await tx.user.findFirst({where:{id:actorUserId,companyId,role:"ADMIN"},select:{id:true}}),"FORBIDDEN",403);
    if(database.provider==="postgresql") await tx.$queryRaw`SELECT id FROM "Company" WHERE id=${companyId} FOR UPDATE`;
    else {
      const guards=await tx.$queryRaw<Array<{name:string}>>`SELECT name FROM sqlite_master WHERE type IN ('trigger','index')
        AND name IN (${Prisma.join(sqliteActivationGuards)})`;
      activationRequire(guards.length===sqliteActivationGuards.length,"ACTIVATION_GUARDS_REQUIRED",503);
    }
    const prior=await tx.chatbotActivationEvent.findUnique({where:{companyId_requestId:{companyId,requestId:input.requestId}}});
    if(prior) {activationRequire(prior.fingerprint===fingerprint,"IDEMPOTENCY_CONFLICT");return {eventId:prior.id,replay:true,changed:false};}
    const company=await tx.company.findUniqueOrThrow({where:{id:companyId}});
    const now=await storage.now(tx);
    const companyScope=input.scope==="GENERAL" || input.scope==="COMMERCIAL";
    if(companyScope) {
      activationRequire(legacyGeneral || company.chatbotControlRevision===input.expectedRevision,"REVISION_CONFLICT");
      if(input.scope==="GENERAL" && input.enabled && !company.cltChatbotEnabled) {
        activationRequire(!await tx.cltChatbotCampaignBinding.findFirst({where:{companyId,enabled:true},
          select:{campaignId:true}}),"CLEANUP_PENDING");
        activationRequire(!await tx.chatbotSession.findFirst({where:{companyId,status:"ACTIVE",
          OR:[{runtimeAdapter:"GENERIC_ISOLATED_V1"},{runtimeAdapter:null,runtimeActorId:{not:null}}]},select:{id:true}}),"CLEANUP_PENDING");
      }
      if(input.scope==="COMMERCIAL" && input.enabled) activationRequire(company.cltChatbotEnabled,"GENERAL_DISABLED");
      const current=input.scope==="GENERAL"?company.cltChatbotEnabled:company.genericChatbotCommercialEnabled;
      const changed=current!==input.enabled || input.scope==="GENERAL" && !input.enabled && company.genericChatbotCommercialEnabled;
      const epochChanged=changed && (input.scope==="COMMERCIAL" || !input.enabled);
      const revision=changed?nextActivationRevision(company.chatbotControlRevision):company.chatbotControlRevision;
      const epoch=epochChanged?nextActivationEpoch(company.genericChatbotCommercialEpoch):company.genericChatbotCommercialEpoch;
      if(input.scope==="COMMERCIAL" && input.enabled && changed) activationRequire(!company.genericChatbotCommercialAuthorizedAt || now>company.genericChatbotCommercialAuthorizedAt,"AUTHORIZATION_CLOCK_NOT_ADVANCED");
      const data={
        chatbotControlRevision:revision,genericChatbotCommercialEpoch:epoch,
        ...(input.scope==="GENERAL"?{cltChatbotEnabled:input.enabled,...(!input.enabled?{genericChatbotCommercialEnabled:false}:{})}:
          {genericChatbotCommercialEnabled:input.enabled,...(input.enabled?{genericChatbotCommercialAuthorizedAt:now,genericChatbotCommercialAuthorizedByUserId:actorUserId}:{})})
      };
      const next=changed?(database.provider==="sqlite"?{...company,...data}:await tx.company.update({
        where:{id:companyId,chatbotControlRevision:company.chatbotControlRevision},data})):company;
      const event=await tx.chatbotActivationEvent.create({data:{companyId,scope:input.scope,kind:changed?"CHANGE":"NOOP",actorUserId,
        requestId:input.requestId,fingerprint,reason:input.reason,desiredEnabled:input.enabled,previousRevision:company.chatbotControlRevision,
        nextRevision:revision,previousEpoch:company.genericChatbotCommercialEpoch,nextEpoch:epoch,
        previousSnapshot:companyActivationSnapshot(company),snapshot:companyActivationSnapshot(next)}});
      if(database.provider==="sqlite") activationRequire(companyActivationSnapshot(await tx.company.findUniqueOrThrow({
        where:{id:companyId}}))===companyActivationSnapshot(next),"ACTIVATION_STATE_NOT_PERSISTED",503);
      return {eventId:event.id,replay:false,changed};
    }
    let flowId:string|null=null,bindingId:string|null=null,bindingEventId:string|null=null,flowEpoch:bigint|null=null;
    if(input.scope==="FLOW") {
      const flow=await tx.chatbotFlow.findFirst({where:{id:input.targetId!,companyId,isActive:false},include:{publishedVersion:true}});
      activationRequire(flow && /^visual-[a-z0-9]{25}$/.test(flow.id),"FLOW_NOT_FOUND",404);
      if(input.enabled) activationRequire(flow.publishedVersion?.status==="PUBLISHED","PUBLISHED_VERSION_REQUIRED");
      flowId=flow.id;
    } else {
      const binding=await tx.chatbotTriggerBinding.findFirst({where:{id:input.targetId!,companyId}});
      activationRequire(binding,"BINDING_NOT_FOUND",404);bindingId=binding.id;
      if(database.provider==="postgresql") await tx.$queryRaw`SELECT id FROM "ChatbotTriggerBinding" WHERE id=${binding.id} AND "companyId"=${companyId} FOR SHARE`;
      if(input.enabled) {
        activationRequire(await diagnoseTriggerBinding(tx,binding)==="VALID_CONFIGURATION","BINDING_INCOMPATIBLE");
        const flow=await tx.chatbotActivationControl.findUnique({where:{companyId_flowId:{companyId,flowId:binding.flowId}}});
        activationRequire(flow?.enabled && flow.companyEpoch===company.genericChatbotCommercialEpoch,"FLOW_DISABLED");
        flowEpoch=flow.epoch;
        const event=await tx.chatbotTriggerBindingEvent.findUnique({where:{companyId_bindingId_nextRevision:{companyId,bindingId:binding.id,nextRevision:binding.revision}}});
        activationRequire(event && event.action!=="ARCHIVE","BINDING_EVIDENCE_REQUIRED");bindingEventId=event.id;
      }
    }
    if(input.enabled) activationRequire(company.cltChatbotEnabled && company.genericChatbotCommercialEnabled &&
      company.genericChatbotCommercialAuthorizedAt && company.genericChatbotCommercialAuthorizedByUserId &&
      await tx.user.findFirst({where:{id:company.genericChatbotCommercialAuthorizedByUserId,companyId,role:"ADMIN"},select:{id:true}}),"COMMERCIAL_DISABLED");
    let control=await tx.chatbotActivationControl.findFirst({where:{companyId,scope:input.scope,...(flowId?{flowId}:{bindingId})}});
    if(!control) control=await tx.chatbotActivationControl.create({data:{companyId,scope:input.scope,flowId,bindingId}});
    activationRequire(control.revision===input.expectedRevision,"REVISION_CONFLICT");
    const changed=control.enabled!==input.enabled || input.enabled &&
      (control.companyEpoch!==company.genericChatbotCommercialEpoch || control.flowEpoch!==flowEpoch || control.bindingEventId!==bindingEventId);
    const epoch=changed?nextActivationEpoch(control.epoch):control.epoch;
    const revision=changed?nextActivationRevision(control.revision):control.revision;
    if(changed && input.enabled) activationRequire(!control.authorizedAt || now>control.authorizedAt,"AUTHORIZATION_CLOCK_NOT_ADVANCED");
    const data={enabled:input.enabled,epoch,revision,
      ...(input.enabled?{companyEpoch:company.genericChatbotCommercialEpoch,flowEpoch,bindingEventId,authorizedAt:now,authorizedByUserId:actorUserId}:{})};
    const next=changed?(database.provider==="sqlite"?{...control,...data}:await tx.chatbotActivationControl.update({
      where:{id:control.id,revision:control.revision},data})):control;
    const event=await tx.chatbotActivationEvent.create({data:{companyId,controlId:control.id,scope:input.scope,kind:changed?"CHANGE":"NOOP",
      actorUserId,requestId:input.requestId,fingerprint,reason:input.reason,desiredEnabled:input.enabled,
      previousRevision:control.revision,nextRevision:revision,previousEpoch:control.epoch,nextEpoch:epoch,
      previousSnapshot:controlActivationSnapshot(control),snapshot:controlActivationSnapshot(next)}});
    if(database.provider==="sqlite") activationRequire(controlActivationSnapshot(await tx.chatbotActivationControl.findUniqueOrThrow({
      where:{id:control.id}}))===controlActivationSnapshot(next),"ACTIVATION_STATE_NOT_PERSISTED",503);
    return {eventId:event.id,replay:false,changed};
  });
  // The durable epoch fence commits first. Cleanup never holds that exclusive Company lock.
  const {revokeInvalidChatbotSessions}=await import("./chatbot-activation-revocation");
  let cleanupPending=false;
  try {cleanupPending=await revokeInvalidChatbotSessions(database,{companyId,actorUserId,scope:input.scope,targetId:input.targetId});}
  catch {cleanupPending=true;}
  return {...receipt,cleanupPending};
}

// Compatibility for the existing ADMIN-only general CLT switch. It cannot grant commercial authorization.
export function setGeneralChatbotActivation(database:AuthorityDatabase,input:{companyId:string;actorUserId:string;enabled:boolean}) {
  activationRequire(typeof input.enabled==="boolean","INVALID_REQUEST",400);
  return changeActivation(database,input,{scope:"GENERAL",enabled:input.enabled,expectedRevision:0,requestId:randomUUID(),
    confirmed:input.enabled,reason:"LEGACY_GENERAL_CONTROL"},true).then(()=>({enabled:input.enabled}));
}

export function isActivationDatabaseConflict(error:unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && ["P2002","P2034","P1008"].includes(error.code);
}
