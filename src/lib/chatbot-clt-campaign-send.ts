import { prisma } from "@/lib/db";
import { findOrCreateConversationForChannel } from "./conversation-lifecycle.service";
import { authorityStorage, type AuthorityTx } from "./conversation-authority-storage";
import { conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { createOutboundOperationService } from "./outbound-operation.service";
import { normalizeContactPhone } from "./contacts";
import { CltPilotSendConflict } from "./chatbot-clt-outbound-policy";
import { AuthorityError, type AuthorityScope } from "./conversation-authority-contract";
import { prepareCommercialTemplateEvidence } from "./chatbot-generic-commercial-admission";
import { TriggerBindingError } from "./chatbot-trigger-contract";

const database = { db: prisma,
  provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" as const : "sqlite" as const };
const storage = authorityStorage(database);
const authority = conversationAuthorityTransactionCore(database);
const outbound = createOutboundOperationService(database);

type PreparedTemplate = Parameters<typeof prepareCommercialTemplateEvidence>[0]["template"];
type CommercialTemplateEvidence = { genericTemplateSnapshot: string; genericTemplateFingerprint: string; wabaId: string };
export type CltCampaignPermit = AuthorityScope & { operationId: string; token: string; dispatchedAt: Date;
  commercialTemplate?: CommercialTemplateEvidence };

export async function beginCltCampaignSend(input: { companyId: string; channelId: string; campaignId: string;
  recipientId: string; contactId: string; destination: string; preparedTemplate?: PreparedTemplate }): Promise<CltCampaignPermit | null | undefined> {
  const { companyId, channelId, campaignId, recipientId, contactId, destination } = input;
  const enrolled = await prisma.campaignRecipient.findMany({ where: { contactId, campaign: {
    companyId, channelId, cltChatbotBinding: { enabled: true, enabledAt: { not: null } }
  } }, select: { id: true, campaignId: true }, take: 2 });
  async function commercialCandidate(tx: Pick<AuthorityTx, "company" | "chatbotTriggerBinding">) {
    const template = input.preparedTemplate;
    if (!template) return null;
    const company = await tx.company.findUnique({ where: { id: companyId }, select: {
      cltChatbotEnabled: true, genericChatbotCommercialEnabled: true,
      genericChatbotCommercialAuthorizedByUserId: true
    } });
    if (!company?.cltChatbotEnabled || !company.genericChatbotCommercialEnabled ||
        !company.genericChatbotCommercialAuthorizedByUserId) return null;
    const configured = await tx.chatbotTriggerBinding.findFirst({ where: { companyId, channelId, campaignId,
      wabaId: template.wabaId, templateName: template.name, templateLanguage: template.language, state: "CONFIGURED" } });
    if (!configured) return null;

    // Keep the actual prepared technical snapshot in the same durable intent as the campaign send.
    try {
      const evidence = prepareCommercialTemplateEvidence({ campaignId, campaignRecipientId: recipientId, channelId, template });
      return { actorUserId: company.genericChatbotCommercialAuthorizedByUserId,
        commercialTemplate: { genericTemplateSnapshot: evidence.snapshot, genericTemplateFingerprint: evidence.fingerprint, wabaId: template.wabaId } };
    } catch (error) {
      if (error instanceof TriggerBindingError) return null;
      throw error;
    }
  }

  const genericKey = "generic:campaign:" + recipientId;
  const priorCommercial = await prisma.outboundOperation.findUnique({ where: {
    companyId_channelId_logicalKey: { companyId, channelId, logicalKey: genericKey } }, select: { status: true } });
  if (priorCommercial && !["PREPARED", "RESERVED"].includes(priorCommercial.status)) return undefined;
  const optedIn = await commercialCandidate(prisma);
  if (!enrolled.length && !optedIn) {
    if (priorCommercial) return undefined;
    const previous = await prisma.chatbotSession.findMany({ where: { companyId, channelId, contactId,
      OR: [{ runtimeActorId: { not: null } }, { runtimeAdapter: "GENERIC_COMMERCIAL_V1" }] }, select: { conversationId: true, status: true } });
    if (previous.some(session => session.status === "ACTIVE") || previous.length > 0 &&
        await prisma.outboundOperation.findFirst({ where: { companyId, channelId, origin: { in: ["CHATBOT", "CHATBOT_GENERIC_COMMERCIAL"] },
          conversationId: { in: previous.map(session => session.conversationId) }, status: { in: ["UNKNOWN", "DISPATCHING"] } },
        select: { id: true } })) throw new CltPilotSendConflict();
    return null;
  }
  if (enrolled.length && (enrolled.length !== 1 || enrolled[0].id !== recipientId)) throw new CltPilotSendConflict();

  async function candidate(tx: AuthorityTx) {
    const binding = await tx.cltChatbotCampaignBinding.findFirst({ where: { companyId, channelId, campaignId, enabled: true } });
    const prepared = await commercialCandidate(tx);
    if (enrolled.length && !binding?.activatedByUserId) throw new CltPilotSendConflict();
    const actorUserId = binding?.activatedByUserId ?? prepared?.actorUserId;
    if (!actorUserId) return null;
    const contact = await tx.contact.findFirst({ where: { companyId, id: contactId, archivedAt: null } });
    if (!contact || normalizeContactPhone(contact.phone) !== destination) throw new CltPilotSendConflict();
    const recipient = await tx.campaignRecipient.findFirst({ where: { id: recipientId, campaignId, contactId, status: "PENDING" } });
    return recipient ? { actorUserId, commercialTemplate: prepared?.commercialTemplate } : null;
  }

  // Preserve Contact serialization for conversation creation, but release it
  // before waiting for an existing Conversation/Authority owned by a finalizer.
  const selected = await storage.transaction(async tx => {
    if (database.provider === "postgresql") {
      await tx.$queryRaw`SELECT id FROM "Contact" WHERE id = ${contactId} AND "companyId" = ${companyId} FOR UPDATE`;
    }
    if (!await candidate(tx)) return null;
    return findOrCreateConversationForChannel({ db: tx, companyId, channelId, contactId, agentId: null });
  });
  if (!selected) return undefined;

  const prepared = await storage.transaction(async tx => {
    const conversation = await storage.lockConversation(tx, companyId, selected.id);
    if (conversation.channelId !== channelId || conversation.contactId !== contactId ||
        !["OPEN", "PENDING", "BOT"].includes(conversation.status)) throw new CltPilotSendConflict();
    const currentCandidate = await candidate(tx);
    if (!currentCandidate) return null;
    const scope = { companyId, channelId, conversationId: conversation.id };
    let current = await tx.conversationAuthority.findFirst({ where: scope });
    const actorUserId = currentCandidate.actorUserId;
    const logicalKey = enrolled.length ? "clt:campaign:" + recipientId : genericKey;
    if (!current) {
      await authority.initialize({ ...scope, actorUserId, logicalKey: logicalKey + ":queue", reason: "CLT_CAMPAIGN_SEND",
        state: conversation.agentId ? "HUMAN" : "HUMAN_QUEUE", ownerUserId: conversation.agentId })(tx);
      current = await storage.lock(tx, scope);
    }
    const existing = await tx.outboundOperation.findUnique({ where: { companyId_channelId_logicalKey: { companyId, channelId, logicalKey } } });
    if (existing && !["PREPARED", "RESERVED"].includes(existing.status)) return null;
    const metadata = currentCandidate.commercialTemplate;
    if (existing) {
      const { content } = JSON.parse(existing.payload);
      if (content.genericTemplateFingerprint !== metadata?.genericTemplateFingerprint) return null;
      return { operation: existing, metadata };
    }
    return { operation: await outbound.prepareCampaignInTransaction(tx, { ...scope, logicalKey, actorUserId,
      expectedGeneration: current.generation, payload: { campaignId, recipientId,
        ...(metadata ? { genericTemplateSnapshot: metadata.genericTemplateSnapshot, genericTemplateFingerprint: metadata.genericTemplateFingerprint } : {}) } }), metadata };
  });
  if (!prepared) return undefined;
  const { operation, metadata } = prepared;
  const scope = { companyId, channelId, conversationId: operation.conversationId, operationId: operation.id,
    expectedGeneration: operation.authorityGeneration };
  const reserved = await outbound.reserve(scope).catch(error => {
    if (error instanceof AuthorityError && ["INVALID_OPERATION_STATE", "RESERVATION_CONFLICT", "GENERATION_CONFLICT"].includes(error.code)) return null;
    throw error;
  });
  if (!reserved?.reservationToken) return undefined;
  const token = reserved.reservationToken;
  try {
    const permitted = await outbound.authorizeDispatch({ ...scope, token, validate: async tx => {
      const binding = await tx.cltChatbotCampaignBinding.findFirst({ where: { companyId, channelId, campaignId, enabled: true,
        campaign: { status: "SENDING" } } });
      if (enrolled.length && !binding) throw new CltPilotSendConflict();
      if (!enrolled.length && !await tx.campaign.findFirst({ where: { companyId, channelId, id: campaignId, status: "SENDING" } })) {
        throw new CltPilotSendConflict();
      }
      if (!enrolled.length && (await commercialCandidate(tx))?.commercialTemplate.genericTemplateFingerprint !== metadata?.genericTemplateFingerprint) {
        throw new CltPilotSendConflict();
      }
    } });
    return { ...scope, token, dispatchedAt: permitted.updatedAt, commercialTemplate: metadata };
  } catch (error) {
    await outbound.cancelBeforeDispatch({ ...scope, token });
    throw error;
  }
}

export function finishCltCampaignSend(permit: CltCampaignPermit, providerMessageId?: string, persist?: (tx: AuthorityTx) => Promise<void>) {
  return outbound.finish({ ...permit, ...(providerMessageId ? { status: "SENT", providerMessageId } : { status: "UNKNOWN" }) }, persist);
}
