import type { Message, Prisma } from "@prisma/client";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { readStoredCltCampaignTrigger } from "./chatbot-clt-campaign-binding-storage";
import { validateChatbotDefinition } from "./chatbot-definition";
import { templateTriggerOptions, triggerFingerprint, triggerRequire } from "./chatbot-trigger-contract";
import { triggerSnapshot } from "./chatbot-trigger-binding.service";
import { readReplySnapshot } from "./meta-reply-snapshot";
import { readActivationAuthorization } from "./chatbot-activation-policy";

const verified = "META_WEBHOOK_HMAC_SHA256_VERIFIED";
const windowMs = 24 * 60 * 60 * 1000;

type TemplateEvidence = {
  version: 1;
  origin: "CAMPAIGN";
  campaignId: string;
  campaignRecipientId: string;
  channelId: string;
  wabaId: string;
  templateName: string;
  templateLanguage: string;
  templateFingerprint: string;
  buttons: Array<{ index: number; payload: string }>;
};

export function prepareCommercialTemplateEvidence(input: {
  campaignId: string;
  campaignRecipientId: string;
  channelId: string;
  template: Parameters<typeof templateTriggerOptions>[0];
  buttonPayloads?: readonly string[];
}) {
  const { options, fingerprint } = templateTriggerOptions(input.template);
  const buttons = options.map(({ index, payload }) => ({ index, payload: input.buttonPayloads?.[index] ?? payload }));
  triggerRequire(buttons.every(button => button.payload.length > 0 && button.payload.length <= 256) &&
    new Set(buttons.map(button => button.payload)).size === buttons.length, "AMBIGUOUS_TRIGGER");
  const snapshot: TemplateEvidence = {
    version: 1, origin: "CAMPAIGN", campaignId: input.campaignId, campaignRecipientId: input.campaignRecipientId,
    channelId: input.channelId, wabaId: input.template.wabaId, templateName: input.template.name,
    templateLanguage: input.template.language, templateFingerprint: fingerprint, buttons
  };
  return { snapshot: canonicalChatbotValue(snapshot), fingerprint: triggerFingerprint(snapshot) };
}

type AdmissionInput = {
  message: Pick<Message, "id" | "conversationId" | "providerMessageId" | "metaReplySnapshot" | "metaReplyConflictSnapshot">;
  correlationId: string;
  now: Date;
};

const ignored = { outcome: "IGNORED" } as const;
const blocked = { outcome: "BLOCKED" } as const;

// Called with transaction-local facts. An eligible result by itself grants no authority.
export async function resolveCommercialChatbotAdmission(tx: Prisma.TransactionClient, input: AdmissionInput) {
  const { message, correlationId, now } = input;
  if (!message.metaReplySnapshot || message.metaReplyConflictSnapshot) return ignored;
  const reply = readReplySnapshot(message.metaReplySnapshot);
  const scope = { companyId: reply.companyId, channelId: reply.channelId, conversationId: reply.conversationId };
  if (reply.metadata.interactionType !== "TEMPLATE_BUTTON" || reply.metadata.optionIdentity !== "PROVIDER_ID" ||
      !reply.metadata.optionId || !reply.metadata.sourceTimestamp || !reply.contextProviderMessageId ||
      message.conversationId !== reply.conversationId || message.providerMessageId !== reply.providerMessageId) return ignored;

  const company = await tx.company.findUnique({ where: { id: reply.companyId }, select: {
    cltChatbotEnabled: true, genericChatbotCommercialEnabled: true, genericChatbotCommercialAuthorizedAt: true,
    genericChatbotCommercialAuthorizedByUserId: true
  } });
  if (!company?.cltChatbotEnabled || !company.genericChatbotCommercialEnabled ||
      !company.genericChatbotCommercialAuthorizedAt || !company.genericChatbotCommercialAuthorizedByUserId) return ignored;
  const authorizedAt = company.genericChatbotCommercialAuthorizedAt;
  const receipt = await tx.chatbotReplyCorrelation.findFirst({ where: {
    ...scope, id: correlationId, contactId: reply.contactId, inboundMessageId: message.id,
    providerMessageId: reply.providerMessageId, contextProviderMessageId: reply.contextProviderMessageId
  }, include: { sourceMessage: true, recipient: true, campaign: true } });
  if (!receipt?.campaignId) return ignored;
  const bindings = await tx.chatbotTriggerBinding.findMany({
    where: { companyId: reply.companyId, channelId: reply.channelId, campaignId: receipt.campaignId,
      optionPayload: reply.metadata.optionId, state: "CONFIGURED" },
    include: { version: { include: { flow: { select: { isActive: true } } } } }, take: 2
  });
  if (bindings.length === 0) return ignored;
  if (await readStoredCltCampaignTrigger(tx, { companyId: reply.companyId, channelId: reply.channelId, correlationId })) {
    return { outcome: "CLT_PRIORITY" } as const;
  }
  if (bindings.length !== 1 || receipt.status !== "CONFIRMED" || receipt.interactionType !== "TEMPLATE_BUTTON" ||
      receipt.optionIdentity !== "PROVIDER_ID" || receipt.optionId !== reply.metadata.optionId ||
      !receipt.sourceMessage || !receipt.recipient || !receipt.campaign) return blocked;
  const { version, ...binding } = bindings[0];
  if (version.status !== "PUBLISHED" || !version.publishedAt || version.flow.isActive ||
      !/^visual-[a-z0-9]{25}$/.test(version.flowId)) return blocked;

  const [inbound, event, channel] = await Promise.all([
    tx.conversationInboundEvent.findFirst({ where: { ...scope, messageId: message.id, contactId: reply.contactId,
      provenanceKind: verified, provenanceVersion: 1 } }),
    tx.chatbotTriggerBindingEvent.findUnique({ where: { companyId_bindingId_nextRevision: {
      companyId: reply.companyId, bindingId: binding.id, nextRevision: binding.revision
    } } }),
    tx.channel.findFirst({ where: { id: reply.channelId, companyId: reply.companyId, type: "whatsapp", provider: "meta",
      wabaId: binding.wabaId, status: { in: ["ACTIVE", "CONNECTED"] } } })
  ]);
  if (!inbound || !event || !channel || event.snapshot !== triggerSnapshot(binding)) return blocked;
  const actor = await tx.user.findFirst({ where: { id: company.genericChatbotCommercialAuthorizedByUserId, companyId: reply.companyId, role: "ADMIN" } });
  if (!actor) return blocked;

  const { sourceMessage: source, recipient, campaign } = receipt;
  const clicked = Date.parse(reply.metadata.sourceTimestamp);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs) || !Number.isFinite(clicked) || clicked > nowMs + 30_000 || clicked + windowMs <= nowMs ||
      campaign.messageType !== "TEMPLATE" || campaign.templateName !== binding.templateName ||
      campaign.templateLanguage !== binding.templateLanguage || !recipient.sentAt ||
      !["SENT", "DELIVERED", "READ"].includes(recipient.status) || recipient.contactId !== reply.contactId ||
      recipient.conversationId !== reply.conversationId || recipient.providerMessageId !== reply.contextProviderMessageId ||
      recipient.sentAt <= authorizedAt || recipient.sentAt <= event.createdAt ||
      Math.floor(clicked / 1000) < Math.floor(recipient.sentAt.getTime() / 1000) ||
      source.providerMessageId !== reply.contextProviderMessageId || source.genericTemplateCompanyId !== reply.companyId ||
      source.genericTemplateChannelId !== channel.id || source.genericTemplateWabaId !== binding.wabaId ||
      source.templateName !== binding.templateName || source.templateLanguage !== binding.templateLanguage ||
      !source.genericTemplateFingerprint || !source.genericTemplateOperationId ||
      !source.genericTemplateSnapshot) return blocked;

  let snapshot: TemplateEvidence;
  try {
    snapshot = JSON.parse(source.genericTemplateSnapshot);
    if (!snapshot || snapshot.version !== 1 || snapshot.origin !== "CAMPAIGN" ||
        snapshot.campaignId !== receipt.campaignId || snapshot.campaignRecipientId !== recipient.id ||
        snapshot.channelId !== channel.id || snapshot.wabaId !== binding.wabaId || snapshot.templateName !== binding.templateName ||
        snapshot.templateLanguage !== binding.templateLanguage || snapshot.templateFingerprint !== binding.templateFingerprint ||
        triggerFingerprint(snapshot) !== source.genericTemplateFingerprint ||
        !Array.isArray(snapshot.buttons) || snapshot.buttons.filter(button => button.payload === binding.optionPayload).length !== 1 ||
        !snapshot.buttons.some(button => button.index === binding.buttonIndex && button.payload === binding.optionPayload)) return blocked;
    validateChatbotDefinition(JSON.parse(version.definition));
  } catch { return blocked; }

  const template = await tx.metaTemplate.findUnique({ where: { companyId_wabaId_name_language: {
    companyId: reply.companyId, wabaId: binding.wabaId, name: binding.templateName, language: binding.templateLanguage
  } } });
  if (!template?.isActive || template.metaStatus !== "APPROVED" || template.operationalStatus !== "READY") return blocked;
  try {
    const current = templateTriggerOptions(template);
    if (current.fingerprint !== binding.templateFingerprint ||
        !current.options.some(button => button.index === binding.buttonIndex && button.payload === binding.optionPayload)) return blocked;
  } catch { return blocked; }

  const conversation = await tx.conversation.findFirst({
    where: { id: reply.conversationId, channelId: reply.channelId, contactId: reply.contactId,
      contact: { companyId: reply.companyId, archivedAt: null } }
  });
  if (!conversation || conversation.agentId || conversation.aiPaused || !["OPEN", "BOT", "PENDING"].includes(conversation.status)) return blocked;
  const [handoff, prequalification, authority] = await Promise.all([
    tx.openCreditWhatsappHandoff.findFirst({ where: { companyId: reply.companyId, channelId: reply.channelId,
      metaConversationId: reply.conversationId, state: { in: ["PREPARED", "DISPATCHING", "SENT", "UNKNOWN"] } }, select: { id: true } }),
    tx.openCreditCltPrequalification.findFirst({ where: { ...scope, state: { in: ["PENDING", "PROCESSING"] } }, select: { id: true } }),
    tx.conversationAuthority.findFirst({ where: scope })
  ]);
  if (handoff || prequalification) return blocked;
  if (authority && (!["HUMAN_QUEUE", "AI"].includes(authority.state) || authority.ownerUserId ||
      await tx.outboundOperation.findFirst({ where: { ...scope, activeSlot: authority.id } }))) return blocked;
  if (await tx.chatbotSession.findFirst({ where: { companyId: reply.companyId, channelId: reply.channelId,
    OR: [{ activeConversationId: reply.conversationId }, { commercialInboundEventId: inbound.id },
      { runtimeAdapter: "GENERIC_COMMERCIAL_V1", campaignId: binding.campaignId, campaignRecipientId: recipient.id }] } })) return blocked;

  const activation = await readActivationAuthorization(tx, "postgresql", { companyId: reply.companyId,
    flowId: version.flowId, bindingId: binding.id, bindingEventId: event.id });
  if (!activation.allowed || !activation.flow.authorizedAt || !activation.binding.authorizedAt ||
      recipient.sentAt <= activation.flow.authorizedAt || recipient.sentAt <= activation.binding.authorizedAt) return blocked;
  return { outcome: "ELIGIBLE", scope, contactId: reply.contactId, actorUserId: actor.id, authorizedAt,
    activationEventId: activation.eventId,
    campaignId: binding.campaignId, campaignRecipientId: recipient.id, bindingEventId: event.id, inboundEventId: inbound.id,
    flowId: version.flowId, flowVersionId: version.id, expiresAt: new Date(clicked + windowMs),
    templateEvidenceDigest: triggerFingerprint(snapshot) } as const;
}
