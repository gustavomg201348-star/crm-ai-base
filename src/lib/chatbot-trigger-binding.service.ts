import { Prisma, type ChatbotTriggerBinding, type PrismaClient } from "@prisma/client";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { validateChatbotDefinition } from "./chatbot-definition";
import { createEditorHistory, validateEditorDocument } from "./chatbot-visual-editor";
import { templateTriggerOptions, triggerFingerprint, triggerReference, triggerRequire, TriggerBindingError,
  parseTriggerMutation } from "./chatbot-trigger-contract";

export type TriggerDatabase = { db: PrismaClient; provider: "postgresql" | "sqlite" };
export function triggerSnapshot(row: ChatbotTriggerBinding) {
  const { createdAt: _created, updatedAt: _updated, ...snapshot } = row;
  return canonicalChatbotValue(snapshot);
}
export async function campaignTriggerContext(tx: Prisma.TransactionClient, companyId: string, campaignId: string) {
  triggerReference(companyId); triggerReference(campaignId);
  const campaign = await tx.campaign.findFirst({ where: { id: campaignId, companyId }, include: {
    channel: { select: { id: true, name: true, companyId: true, provider: true, type: true, wabaId: true, status: true } }
  } });
  triggerRequire(campaign && campaign.channel.companyId === companyId, "CAMPAIGN_NOT_FOUND", 404);
  triggerRequire(!["COMPLETED", "CANCELED", "CANCELLED", "FAILED"].includes(campaign.status), "CAMPAIGN_ENDED");
  triggerRequire(campaign.messageType === "TEMPLATE" && campaign.templateName && campaign.templateLanguage &&
    campaign.channel.provider === "meta" && campaign.channel.type === "whatsapp" && campaign.channel.wabaId &&
    ["ACTIVE", "CONNECTED"].includes(campaign.channel.status), "INVALID_CAMPAIGN");
  const template = await tx.metaTemplate.findUnique({ where: { companyId_wabaId_name_language: {
    companyId, wabaId: campaign.channel.wabaId, name: campaign.templateName, language: campaign.templateLanguage
  } } });
  triggerRequire(template && template.isActive && template.metaStatus === "APPROVED" && template.operationalStatus === "READY", "INVALID_TEMPLATE");
  return { campaign, ...templateTriggerOptions(template) };
}

async function versionOf(tx: Prisma.TransactionClient, companyId: string, flowId: string, flowVersionId: string) {
  const version = await tx.chatbotFlowVersion.findFirst({ where: { companyId, flowId, id: flowVersionId, status: "PUBLISHED" }, include: { flow: true } });
  triggerRequire(version && version.flow.companyId === companyId && !version.flow.isActive && /^visual-[a-z0-9]{25}$/.test(flowId), "INVALID_VERSION");
  try {
    const definition = validateChatbotDefinition(JSON.parse(version.definition));
    triggerRequire(validateEditorDocument(createEditorHistory(definition).present).definition, "INVALID_VERSION");
  } catch { throw new TriggerBindingError("INVALID_VERSION"); }
  return version;
}

export async function diagnoseTriggerBinding(tx: Prisma.TransactionClient, row: ChatbotTriggerBinding) {
  if (row.state === "ARCHIVED") return "ARCHIVED";
  try {
    const context = await campaignTriggerContext(tx, row.companyId, row.campaignId);
    if (context.campaign.channelId !== row.channelId || context.campaign.channel.wabaId !== row.wabaId ||
      context.campaign.templateName !== row.templateName || context.campaign.templateLanguage !== row.templateLanguage ||
      context.fingerprint !== row.templateFingerprint || !context.options.some(option => option.index === row.buttonIndex && option.payload === row.optionPayload)) return "TEMPLATE_CHANGED";
    await versionOf(tx, row.companyId, row.flowId, row.flowVersionId);
    if (await tx.cltChatbotCampaignBinding.findFirst({ where: { companyId: row.companyId, channelId: row.channelId,
      campaignId: row.campaignId, optionId: row.optionPayload } })) return "CLT_CONFLICT";
    return "VALID_CONFIGURATION";
  } catch (error) {
    if (error instanceof TriggerBindingError) return error.code;
    throw error;
  }
}

export async function mutateTriggerBinding(database: TriggerDatabase, scope: { companyId: string; actorUserId: string }, raw: unknown) {
  const { db, provider } = database;
  triggerRequire(db && ["postgresql", "sqlite"].includes(provider), "INVALID_DATABASE", 500);
  const { companyId, actorUserId } = scope;
  triggerReference(companyId); triggerReference(actorUserId);
  const input = parseTriggerMutation(raw);
  const fingerprint = triggerFingerprint({ companyId, actorUserId, input });
  try {
    return await db.$transaction(async tx => {
      if (provider === "postgresql") await tx.$queryRaw`SELECT id FROM "Company" WHERE id=${companyId} FOR SHARE`;
      triggerRequire(await tx.user.findFirst({ where: { companyId, id: actorUserId, role: "ADMIN" }, select: { id: true } }), "FORBIDDEN", 403);
      const prior = await tx.chatbotTriggerBindingEvent.findUnique({ where: { companyId_requestId: { companyId, requestId: input.requestId } } });
      if (prior) {
        triggerRequire(prior.fingerprint === fingerprint, "IDEMPOTENCY_CONFLICT", 409);
        return { binding: JSON.parse(prior.snapshot) as Omit<ChatbotTriggerBinding, "createdAt" | "updatedAt">, replay: true };
      }
      const previous = input.bindingId ? await tx.chatbotTriggerBinding.findFirst({ where: { companyId, id: input.bindingId } }) : null;
      if (input.action !== "CREATE") triggerRequire(previous, "BINDING_NOT_FOUND", 404);
      triggerRequire(!previous || (previous.revision === input.expectedRevision && previous.state === "CONFIGURED"), "REVISION_CONFLICT", 409);
      let target;
      if (input.action !== "ARCHIVE") {
        const context = await campaignTriggerContext(tx, companyId, input.campaignId!);
        triggerRequire(context.fingerprint === input.templateFingerprint, "TEMPLATE_CHANGED", 409);
        const option = context.options.find(option => option.index === input.buttonIndex);
        triggerRequire(option, "INVALID_BUTTON");
        await versionOf(tx, companyId, input.flowId!, input.flowVersionId!);
        triggerRequire(!await tx.cltChatbotCampaignBinding.findFirst({ where: { companyId, channelId: context.campaign.channelId,
          campaignId: context.campaign.id, optionId: option.payload } }), "CLT_CONFLICT", 409);
        target = { channelId: context.campaign.channelId, campaignId: context.campaign.id, wabaId: context.campaign.channel.wabaId!,
          templateName: context.campaign.templateName!, templateLanguage: context.campaign.templateLanguage!,
          triggerType: "CAMPAIGN_TEMPLATE_BUTTON", buttonIndex: option.index, optionPayload: option.payload,
          templateFingerprint: context.fingerprint, flowId: input.flowId!, flowVersionId: input.flowVersionId! };
      }
      let binding: ChatbotTriggerBinding;
      if (!previous) {
        binding = await tx.chatbotTriggerBinding.create({ data: { ...target!, companyId, createdByUserId: actorUserId, updatedByUserId: actorUserId } });
      } else {
        const changed = await tx.chatbotTriggerBinding.updateMany({ where: { companyId, id: previous.id, revision: input.expectedRevision, state: "CONFIGURED" },
          data: { ...target, state: input.action === "ARCHIVE" ? "ARCHIVED" : "CONFIGURED", revision: { increment: 1 }, updatedByUserId: actorUserId } });
        triggerRequire(changed.count === 1, "REVISION_CONFLICT", 409);
        binding = await tx.chatbotTriggerBinding.findUniqueOrThrow({ where: { companyId_id: { companyId, id: previous.id } } });
      }
      await tx.chatbotTriggerBindingEvent.create({ data: { companyId, bindingId: binding.id, channelId: binding.channelId,
        campaignId: binding.campaignId, flowId: binding.flowId, flowVersionId: binding.flowVersionId, actorUserId,
        action: input.action, previousRevision: previous?.revision ?? null, nextRevision: binding.revision,
        requestId: input.requestId, fingerprint, previousSnapshot: previous ? triggerSnapshot(previous) : null, snapshot: triggerSnapshot(binding) } });
      // Surface deferred guard failures through the query path, before Prisma handles COMMIT.
      if (provider === "postgresql") await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
      return { binding, replay: false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034", "P1008"].includes(error.code)) {
      // A racing identical request may have won; never repeat a mutation implicitly.
      const winner = await db.chatbotTriggerBindingEvent.findUnique({ where: { companyId_requestId: { companyId, requestId: input.requestId } } });
      if (winner && winner.fingerprint === fingerprint) return {
        binding: JSON.parse(winner.snapshot) as Omit<ChatbotTriggerBinding, "createdAt" | "updatedAt">, replay: true
      };
      throw new TriggerBindingError(winner ? "IDEMPOTENCY_CONFLICT" : "BINDING_CONFLICT", 409);
    }
    throw error;
  }
}
