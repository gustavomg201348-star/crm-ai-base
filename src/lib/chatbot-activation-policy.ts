import type { ChatbotActivationControl, ChatbotSession, Company, Prisma } from "@prisma/client";
import type { AuthorityDatabase } from "./conversation-authority-storage";
import { canonicalChatbotValue } from "./chatbot-canonical";

export function companyActivationSnapshot(company: Pick<Company,"id"|"cltChatbotEnabled"|"genericChatbotCommercialEnabled"|"genericChatbotCommercialAuthorizedAt"|"genericChatbotCommercialAuthorizedByUserId"|"chatbotControlRevision"|"genericChatbotCommercialEpoch">) {
  return canonicalChatbotValue({ id:company.id, general:company.cltChatbotEnabled,commercial:company.genericChatbotCommercialEnabled,
    authorizedAt:company.genericChatbotCommercialAuthorizedAt?.toISOString()??null,authorizedByUserId:company.genericChatbotCommercialAuthorizedByUserId,
    revision:company.chatbotControlRevision,epoch:company.genericChatbotCommercialEpoch.toString() });
}
export function controlActivationSnapshot(control: ChatbotActivationControl) {
  return canonicalChatbotValue({ id:control.id,companyId:control.companyId,scope:control.scope,flowId:control.flowId,bindingId:control.bindingId,
    enabled:control.enabled,revision:control.revision,epoch:control.epoch.toString(),companyEpoch:control.companyEpoch?.toString()??null,
    flowEpoch:control.flowEpoch?.toString()??null,bindingEventId:control.bindingEventId,
    authorizedAt:control.authorizedAt?.toISOString()??null,authorizedByUserId:control.authorizedByUserId });
}

// A sealed database function, not an environment toggle or an administrative switch.
// 07E must explicitly authorize its future replacement. SQLite never dispatches commercial Meta.
export async function isChatbotPilotReleased(tx: Prisma.TransactionClient, provider: AuthorityDatabase["provider"]) {
  if(provider!=="postgresql") return false;
  const [result]=await tx.$queryRaw<Array<{ released:boolean }>>`SELECT qevora_chatbot_pilot_released() AS released`;
  return result?.released===true;
}
export async function readActivationAuthorization(tx: Prisma.TransactionClient, provider: AuthorityDatabase["provider"],
  input:{companyId:string;flowId:string;bindingId:string;bindingEventId:string}, proofEventId?: string|null) {
  return activationDecision(tx,provider,input,proofEventId,true);
}
// Display-only reads must not hold locks that could delay the emergency switch.
export async function observeActivationAuthorization(tx: Prisma.TransactionClient, provider: AuthorityDatabase["provider"],
  input:{companyId:string;flowId:string;bindingId:string;bindingEventId:string}) {
  return activationDecision(tx,provider,input,undefined,false);
}
async function activationDecision(tx: Prisma.TransactionClient, provider: AuthorityDatabase["provider"],
  input:{companyId:string;flowId:string;bindingId:string;bindingEventId:string}, proofEventId:string|null|undefined, lock:boolean) {
  const company=await tx.company.findUnique({where:{id:input.companyId}});
  if(!company?.cltChatbotEnabled) return {allowed:false,reason:"GENERAL_DISABLED"} as const;
  if(!company.genericChatbotCommercialEnabled || !company.genericChatbotCommercialAuthorizedAt ||
    !await tx.user.findFirst({where:{id:company.genericChatbotCommercialAuthorizedByUserId??"",companyId:input.companyId,role:"ADMIN"},select:{id:true}})) return {allowed:false,reason:"COMMERCIAL_DISABLED"} as const;
  const flow=await tx.chatbotActivationControl.findUnique({where:{companyId_flowId:{companyId:input.companyId,flowId:input.flowId}}});
  const binding=await tx.chatbotActivationControl.findUnique({where:{companyId_bindingId:{companyId:input.companyId,bindingId:input.bindingId}}});
  if(!flow?.enabled) return {allowed:false,reason:"FLOW_DISABLED"} as const;
  if(flow.companyEpoch!==company.genericChatbotCommercialEpoch) return {allowed:false,reason:"FLOW_AUTHORIZATION_REVOKED"} as const;
  if(!binding?.enabled) return {allowed:false,reason:"BINDING_DISABLED"} as const;
  if(binding.companyEpoch!==company.genericChatbotCommercialEpoch || binding.flowEpoch!==flow.epoch) return {allowed:false,reason:"BINDING_AUTHORIZATION_REVOKED"} as const;
  if(binding.bindingEventId!==input.bindingEventId) return {allowed:false,reason:"BINDING_CONFIGURATION_CHANGED"} as const;
  const configuration=await tx.chatbotTriggerBindingEvent.findFirst({where:{id:input.bindingEventId,
    companyId:input.companyId,bindingId:input.bindingId,flowId:input.flowId,
    binding:{companyId:input.companyId,id:input.bindingId,flowId:input.flowId,state:"CONFIGURED"}},
    select:{nextRevision:true,binding:{select:{revision:true}}}});
  if(!configuration || configuration.nextRevision!==configuration.binding.revision)
    return {allowed:false,reason:"BINDING_CONFIGURATION_CHANGED"} as const;
  const event=await tx.chatbotActivationEvent.findFirst({where:{companyId:input.companyId,controlId:binding.id,kind:"CHANGE",
    nextRevision:binding.revision,nextEpoch:binding.epoch,desiredEnabled:true}});
  if(!event || proofEventId!==undefined && event.id!==proofEventId || event.snapshot!==controlActivationSnapshot(binding)) return {allowed:false,reason:"AUTHORIZATION_EVIDENCE_MISSING"} as const;
  if(provider==="postgresql" && lock) {
    // Lock only after the Company fence, in the same order for admission and authorization.
    await tx.$queryRaw`SELECT id FROM "ChatbotActivationControl" WHERE "companyId"=${input.companyId} AND id=${flow.id} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "ChatbotActivationControl" WHERE "companyId"=${input.companyId} AND id=${binding.id} FOR SHARE`;
  }
  if(!await isChatbotPilotReleased(tx,provider)) return {allowed:false,reason:"PILOT_NOT_RELEASED"} as const;
  return {allowed:true,reason:null,eventId:event.id,flow,binding,company} as const;
}
export async function sessionActivationAllowed(tx:Prisma.TransactionClient,provider:AuthorityDatabase["provider"],
  session:Pick<ChatbotSession,"companyId"|"flowId"|"commercialBindingEventId"|"commercialActivationEventId">) {
  if(!session.commercialBindingEventId || !session.commercialActivationEventId) return false;
  const evidence=await tx.chatbotTriggerBindingEvent.findFirst({where:{id:session.commercialBindingEventId,companyId:session.companyId,flowId:session.flowId},select:{bindingId:true}});
  return Boolean(evidence && (await readActivationAuthorization(tx,provider,{companyId:session.companyId,flowId:session.flowId,
    bindingId:evidence.bindingId,bindingEventId:session.commercialBindingEventId},session.commercialActivationEventId)).allowed);
}
