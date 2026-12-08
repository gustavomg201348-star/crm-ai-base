import type { Prisma, PrismaClient } from "@prisma/client";
import { beginCltCampaignSend, finishCltCampaignSend, type CltCampaignPermit } from "@/lib/chatbot-clt-campaign-send";
import { createActivity } from "@/lib/activities";
import { resolveChannelAccessToken } from "@/lib/channel-secrets";
import { findOrCreateConversationForChannel } from "@/lib/conversation-lifecycle.service";
import { renderCampaignMessage } from "@/lib/contact-import.service";
import { prisma } from "@/lib/db";
import { buildCampaignDeliveryScope } from "@/lib/webhook-delivery-scope";
import {
  readMetaMessageId,
  MetaMediaUploadError,
  sendMetaImageMessage,
  sendMetaTemplateMessage,
  sendMetaTextMessage,
  uploadMetaMedia,
  type MetaTemplateHeaderMedia,
  type MetaTemplate
} from "@/lib/meta-whatsapp";
import {
  extractTemplateButtons,
  findReadyLocalMetaTemplate,
  resolveAndUploadLocalTemplateHeaderImageMedia,
  renderTemplateHistoryBody,
  templateHasHeaderImage,
} from "@/lib/whatsapp-template.service";
import { digitsOnlyPhone } from "@/lib/phone-normalization.service";
import {
  deserializeResolvedTemplateVariablesV1,
  extractTemplateBodyVariableIndexes
} from "@/lib/template-parameters";
import { TemplateMediaStorageError } from "@/lib/template-media-storage";

type DbClient = PrismaClient | Prisma.TransactionClient;

export const CAMPAIGN_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const CAMPAIGN_IMAGE_TYPES = ["image/jpeg", "image/png"];

export const campaignInclude = {
  channel: true,
  recipients: {
    include: {
      contact: {
        select: {
          id: true,
          name: true,
          phone: true
        }
      }
    },
    orderBy: { createdAt: "asc" }
  }
} satisfies Prisma.CampaignInclude;

export type CampaignWithRelations = Prisma.CampaignGetPayload<{
  include: typeof campaignInclude;
}>;

export function buildCampaignChannelWhere({
  channelId,
  companyId
}: {
  channelId: string;
  companyId: string;
}) {
  return {
    id: channelId,
    companyId,
    type: "whatsapp",
    provider: "meta",
    status: { in: ["ACTIVE", "CONNECTED"] }
  };
}

export function buildCampaignChannelSnapshot(channel: {
  name: string;
  displayPhone: string | null;
}) {
  return {
    channelNameSnapshot: channel.name,
    channelDisplayPhoneSnapshot: channel.displayPhone
  };
}

export function resolveCampaignChannelIdentity(campaign: {
  channelNameSnapshot: string | null;
  channelDisplayPhoneSnapshot: string | null;
  channel: {
    name: string;
    displayPhone: string | null;
  };
}) {
  const hasSnapshot = campaign.channelNameSnapshot !== null;

  return {
    name: campaign.channelNameSnapshot ?? campaign.channel.name,
    displayPhone: hasSnapshot
      ? campaign.channelDisplayPhoneSnapshot
      : campaign.channel.displayPhone
  };
}

export function mapCampaign(campaign: CampaignWithRelations) {
  const channelIdentity = resolveCampaignChannelIdentity(campaign);

  return {
    id: campaign.id,
    name: campaign.name,
    message: campaign.message,
    messageType: campaign.messageType,
    aiProfile: campaign.aiProfile,
    templateName: campaign.templateName,
    templateLanguage: campaign.templateLanguage,
    templateVariables: campaign.templateVariables,
    status: campaign.status,
    total: campaign.total,
    sent: campaign.sent,
    delivered: campaign.delivered,
    failed: campaign.failed,
    imageName: campaign.imageName,
    imageMime: campaign.imageMime,
    imageSize: campaign.imageSize,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
    startedAt: campaign.startedAt,
    finishedAt: campaign.finishedAt,
    channel: {
      id: campaign.channel.id,
      name: channelIdentity.name,
      provider: campaign.channel.provider,
      displayPhone: channelIdentity.displayPhone
    },
    recipients: campaign.recipients.map((recipient) => ({
      id: recipient.id,
      contactId: recipient.contactId,
      contactName: recipient.contact.name,
      phone: recipient.phone,
      status: recipient.status,
      errorCode: recipient.errorCode,
      errorMessage: recipient.errorMessage,
      sentAt: recipient.sentAt,
      deliveredAt: recipient.deliveredAt,
      failedAt: recipient.failedAt
    }))
  };
}

function normalizePhone(phone: string) {
  return digitsOnlyPhone(phone);
}

function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function readTemplateVariables(value?: string | null) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function getTemplateBodyText(template?: MetaTemplate | null) {
  const body = template?.components?.find((component) => component.type === "BODY");
  return typeof body?.text === "string" ? body.text : "";
}

function getTemplateBodyVariableCount(template?: MetaTemplate | null) {
  return extractTemplateBodyVariableIndexes(getTemplateBodyText(template)).length;
}

export function buildCampaignPreparationFailureMessage(error: unknown) {
  if (error instanceof TemplateMediaStorageError) {
    return `Falha antes do processamento dos destinatarios: leitura da midia do template falhou (${error.code}).`;
  }

  if (error instanceof MetaMediaUploadError) {
    return "Falha antes do processamento dos destinatarios: upload da midia para a Meta falhou.";
  }

  const message = error instanceof Error ? error.message : "Falha desconhecida.";
  return `Falha antes do processamento dos destinatarios: ${message}`;
}

type MarkCampaignPreparationFailedDeps = {
  markPendingRecipientsFailed: (input: {
    campaignId: string;
    failedAt: Date;
    errorCode: string;
    errorMessage: string;
  }) => Promise<unknown>;
  refreshCounters: (campaignId: string) => Promise<unknown>;
};

export async function markCampaignPreparationFailed(
  campaignId: string,
  error: unknown,
  deps: MarkCampaignPreparationFailedDeps = {
    markPendingRecipientsFailed: ({ campaignId: id, failedAt, errorCode, errorMessage }) =>
      prisma.campaignRecipient.updateMany({
        where: { campaignId: id, status: "PENDING" },
        data: {
          status: "FAILED",
          failedAt,
          errorCode,
          errorMessage
        }
      }),
    refreshCounters: refreshCampaignCounters
  }
) {
  const failedAt = new Date();
  const errorCode = "CAMPAIGN_PREPARATION_FAILED";
  const errorMessage = buildCampaignPreparationFailureMessage(error);

  await deps.markPendingRecipientsFailed({
    campaignId,
    failedAt,
    errorCode,
    errorMessage
  });
  await deps.refreshCounters(campaignId);

  return { errorMessage };
}

type ResolveCampaignTemplateHeaderMediaInput =
  Parameters<typeof resolveAndUploadLocalTemplateHeaderImageMedia>[0];

type ResolveCampaignTemplateHeaderMediaDeps = {
  resolveAndUploadHeaderImageMedia?: typeof resolveAndUploadLocalTemplateHeaderImageMedia;
};

export async function resolveCampaignTemplateHeaderMedia(
  {
    companyId,
    phoneNumberId,
    accessToken,
    localTemplate,
    template
  }: ResolveCampaignTemplateHeaderMediaInput,
  deps: ResolveCampaignTemplateHeaderMediaDeps = {}
) {
  if (!templateHasHeaderImage(template)) {
    return {
      headerMedia: null,
      historyMediaUrl: null,
      mimeType: null
    };
  }

  const resolveAndUploadHeaderImageMedia =
    deps.resolveAndUploadHeaderImageMedia ?? resolveAndUploadLocalTemplateHeaderImageMedia;

  return resolveAndUploadHeaderImageMedia({
    companyId,
    phoneNumberId,
    accessToken,
    localTemplate,
    template
  });
}

async function findOrCreateCampaignConversation({
  db,
  companyId,
  userId,
  channelId,
  contactId
}: {
  db: DbClient;
  companyId: string;
  userId: string;
  channelId: string;
  contactId: string;
}) {
  return findOrCreateConversationForChannel({
    db,
    companyId,
    contactId,
    channelId,
    agentId: userId,
    status: "OPEN"
  });
}

async function refreshCampaignCounters(campaignId: string) {
  const [sent, delivered, failed, total] = await Promise.all([
    prisma.campaignRecipient.count({
      where: { campaignId, status: { in: ["SENT", "DELIVERED"] } }
    }),
    prisma.campaignRecipient.count({ where: { campaignId, status: "DELIVERED" } }),
    prisma.campaignRecipient.count({ where: { campaignId, status: "FAILED" } }),
    prisma.campaignRecipient.count({ where: { campaignId } })
  ]);

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { status: true }
  });
  if (campaign?.status === "PAUSED" || campaign?.status === "CANCELED") return;

  const completed = sent + failed >= total;
  const status = completed
    ? failed === total
      ? "FAILED"
      : failed
        ? "PARTIAL"
        : "COMPLETED"
    : "SENDING";

  await prisma.campaign.update({
    where: { id: campaignId },
    data: {
      sent,
      delivered,
      failed,
      total,
      status,
      ...(completed ? { finishedAt: new Date() } : {})
    }
  });
}

export async function processCampaign(campaignId: string) {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: {
      channel: true,
      recipients: {
        where: { status: "PENDING" },
        include: { contact: true },
        orderBy: { createdAt: "asc" }
      }
    }
  });

  if (!campaign) throw new Error("Disparo nao encontrado.");
  if (campaign.channel.type !== "whatsapp" || campaign.channel.provider !== "meta" ||
      campaign.channel.companyId !== campaign.companyId) {
    throw new Error("Disparo real exige canal WhatsApp Meta.");
  }
  const accessToken = resolveChannelAccessToken(campaign.channel.accessToken, {
    channelId: campaign.channel.id
  });

  if (!campaign.channel.phoneNumberId || !accessToken) {
    throw new Error("Canal Meta sem Phone Number ID ou token.");
  }

  await prisma.campaign.update({
    where: { id: campaign.id },
    data: { status: "SENDING", startedAt: campaign.startedAt ?? new Date() }
  });

  let mediaId: string | null = null;
  let campaignTemplate: MetaTemplate | null = null;
  let preparedTriggerTemplate: Parameters<typeof beginCltCampaignSend>[0]["preparedTemplate"];
  let campaignTemplateHeaderMedia: MetaTemplateHeaderMedia | null = null;
  let campaignTemplateHistoryMediaUrl: string | null = null;
  let campaignTemplateHeaderMimeType: string | null = null;

  try {
    if (campaign.imagePath && campaign.imageMime && campaign.imageName) {
      const { readFile } = await import("node:fs/promises");
      const bytes = await readFile(campaign.imagePath);
      const uploaded = await uploadMetaMedia({
        phoneNumberId: campaign.channel.phoneNumberId,
        accessToken,
        fileName: campaign.imageName,
        mimeType: campaign.imageMime,
        bytes
      });
      mediaId = uploaded.id;
    }

    if (
      campaign.messageType === "TEMPLATE" &&
      campaign.templateName &&
      campaign.templateLanguage
    ) {
      if (!campaign.channel.wabaId) throw new Error("Canal Meta sem WABA ID.");

      const localTemplateContext = await findReadyLocalMetaTemplate({
        companyId: campaign.companyId,
        wabaId: campaign.channel.wabaId,
        templateName: campaign.templateName,
        language: campaign.templateLanguage
      });

      if (!localTemplateContext) {
        throw new Error("Template aprovado nao encontrado para o disparo.");
      }

      campaignTemplate = localTemplateContext.template;
      preparedTriggerTemplate = { ...localTemplateContext.localTemplate, components: JSON.stringify(campaignTemplate.components) };
      // Imagem anexada na campanha continua exclusiva do envio de imagem;
      // templates usam primeiro a midia padrao local do proprio template.
      const headerImage = await resolveCampaignTemplateHeaderMedia({
        companyId: campaign.companyId,
        phoneNumberId: campaign.channel.phoneNumberId,
        accessToken,
        localTemplate: localTemplateContext.localTemplate,
        template: localTemplateContext.template
      });
      campaignTemplateHeaderMedia = headerImage.headerMedia;
      campaignTemplateHistoryMediaUrl = headerImage.historyMediaUrl;
      campaignTemplateHeaderMimeType = headerImage.mimeType;
    }
  } catch (error) {
    await markCampaignPreparationFailed(campaign.id, error);

    return prisma.campaign.findUniqueOrThrow({
      where: { id: campaign.id },
      include: campaignInclude
    });
  }

  const campaignTemplateBodyVariableCount = campaignTemplate
    ? getTemplateBodyVariableCount(campaignTemplate)
    : 0;

  for (const recipient of campaign.recipients) {
    const currentCampaign = await prisma.campaign.findUnique({
      where: { id: campaign.id },
      select: { status: true }
    });
    if (currentCampaign?.status === "PAUSED") break;
    if (currentCampaign?.status === "CANCELED") {
      await prisma.campaignRecipient.updateMany({
        where: { campaignId: campaign.id, status: "PENDING" },
        data: {
          status: "CANCELED",
          failedAt: new Date(),
          errorMessage: "Campanha cancelada antes do envio."
        }
      });
      break;
    }

    let permit: CltCampaignPermit | null | undefined;
    try {
      const to = normalizePhone(recipient.phone);
      const personalizedMessage = renderCampaignMessage(campaign.message, {
        name: recipient.contact.name,
        cpf: recipient.contact.cpf,
        phone: recipient.contact.phone
      });
      const recipientResolvedVariables = deserializeResolvedTemplateVariablesV1(
        recipient.resolvedTemplateVariables,
        campaignTemplateBodyVariableCount
      );
      const templateVariables = recipientResolvedVariables
        ? recipientResolvedVariables.body.map((value) =>
            renderCampaignMessage(value, {
              name: recipient.contact.name,
              cpf: recipient.contact.cpf,
              phone: recipient.contact.phone
            })
          )
        : readTemplateVariables(campaign.templateVariables).map((value) =>
            renderCampaignMessage(value, {
              name: recipient.contact.name,
              cpf: recipient.contact.cpf,
              phone: recipient.contact.phone
            })
          );
      if (
        campaignTemplate &&
        templateVariables.length !== campaignTemplateBodyVariableCount
      ) {
        throw new Error("Quantidade de variaveis do template invalida para o destinatario.");
      }
      const templateHeaderImageUrl = campaignTemplate
        ? campaignTemplateHistoryMediaUrl
        : null;
      permit = await beginCltCampaignSend({ companyId: campaign.companyId, channelId: campaign.channelId,
        campaignId: campaign.id, recipientId: recipient.id, contactId: recipient.contactId, destination: to, preparedTemplate: preparedTriggerTemplate });
      if (permit === undefined) continue; // Another worker is handling this campaign recipient.
      const metaResponse =
        campaign.messageType === "TEMPLATE" &&
        campaign.templateName &&
        campaign.templateLanguage
          ? await sendMetaTemplateMessage({
              phoneNumberId: campaign.channel.phoneNumberId,
              accessToken,
              to,
              name: campaign.templateName,
              language: campaign.templateLanguage,
              variables: templateVariables,
              template: campaignTemplate,
              headerMedia: campaignTemplateHeaderMedia,
              headerImageUrl: null
            })
          : mediaId
            ? await sendMetaImageMessage({
                phoneNumberId: campaign.channel.phoneNumberId,
                accessToken,
                to,
                mediaId,
                caption: personalizedMessage
              })
            : await sendMetaTextMessage({
                phoneNumberId: campaign.channel.phoneNumberId,
                accessToken,
                to,
                body: personalizedMessage
              });
      const providerMessageId = readMetaMessageId(metaResponse);
      if (permit && !providerMessageId) throw new Error("A Meta não confirmou o envio da campanha.");
      const historyBody = campaignTemplate
        ? renderTemplateHistoryBody({
            template: campaignTemplate,
            variables: templateVariables
          })
        : campaign.imageName
          ? `[Imagem: ${campaign.imageName}] ${personalizedMessage}`.trim()
          : personalizedMessage;

      const recordSent = async (tx: Prisma.TransactionClient) => {
        const sentAt = permit?.dispatchedAt ?? new Date();
        const conversation = permit ? await tx.conversation.findUniqueOrThrow({ where: { id: permit.conversationId } }) : await findOrCreateCampaignConversation({
          db: tx,
          companyId: campaign.companyId,
          userId: campaign.createdById ?? "",
          channelId: campaign.channelId,
          contactId: recipient.contactId
        });

        await tx.message.create({
          data: {
            conversationId: conversation.id,
            direction: "outbound",
            body: historyBody,
            type: campaign.messageType === "TEMPLATE" ? "template" : "text",
            mediaUrl: templateHeaderImageUrl,
            mimeType: campaignTemplateHeaderMimeType,
            templateName: campaign.templateName,
            templateLanguage: campaign.templateLanguage,
            templateVariables: campaignTemplate
              ? JSON.stringify({
                  variables: templateVariables,
                  buttons: extractTemplateButtons(campaignTemplate)
                })
              : campaign.templateVariables,
            providerMessageId,
            ...(permit?.commercialTemplate ? {
              genericTemplateCompanyId: permit.companyId, genericTemplateChannelId: permit.channelId,
              genericTemplateOperationId: permit.operationId, genericTemplateWabaId: permit.commercialTemplate.wabaId,
              genericTemplateSnapshot: permit.commercialTemplate.genericTemplateSnapshot,
              genericTemplateFingerprint: permit.commercialTemplate.genericTemplateFingerprint
            } : {})
          }
        });

        await tx.contact.update({
          where: { id: recipient.contactId },
          data: { lastMessage: historyBody }
        });

        await tx.conversation.updateMany({ where: { id: conversation.id, status: "PENDING" }, data: { status: "OPEN" } });
        await tx.conversation.update({
          where: { id: conversation.id },
          data: {
            unreadCount: 0,
            lastReadAt: sentAt,
            lastMessageAt: sentAt,
            lastMessagePreview: historyBody,
            updatedAt: sentAt
          }
        });

        await createActivity(tx, {
          contactId: recipient.contactId,
          userId: campaign.createdById,
          type: "CAMPAIGN_SENT",
          title: "Disparo enviado",
          detail: campaign.name
        });

        await tx.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            conversationId: conversation.id,
            status: "SENT",
            providerMessageId,
            sentAt,
            errorCode: null,
            errorMessage: null
          }
        });
      };
      if (permit && providerMessageId) await finishCltCampaignSend(permit, providerMessageId, recordSent);
      else await prisma.$transaction(recordSent);
    } catch (error) {
      if (permit) await finishCltCampaignSend(permit).catch(() => {});
      await prisma.$transaction(async (tx) => {
        await tx.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: "FAILED",
            failedAt: new Date(),
            errorMessage:
              error instanceof Error ? error.message : "Falha desconhecida no envio."
          }
        });

        await createActivity(tx, {
          contactId: recipient.contactId,
          userId: campaign.createdById,
          type: "CAMPAIGN_FAILED",
          title: "Falha no disparo",
          detail: error instanceof Error ? error.message : campaign.name
        });
      });
    }

    const delaySeconds = Number(process.env.CAMPAIGN_DISPATCH_INTERVAL_SECONDS ?? "1");
    if (delaySeconds > 0) {
      await sleep(Math.min(delaySeconds, 30) * 1000);
    }
  }

  await refreshCampaignCounters(campaign.id);

  return prisma.campaign.findUniqueOrThrow({
    where: { id: campaign.id },
    include: campaignInclude
  });
}

export async function updateCampaignDeliveryStatus({
  companyId,
  channelId,
  providerMessageId,
  status,
  errorCode,
  errorMessage
}: {
  companyId: string;
  channelId: string;
  providerMessageId: string;
  status: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}) {
  const mappedStatus =
    status === "delivered" || status === "read"
      ? "DELIVERED"
      : status === "failed"
        ? "FAILED"
        : status === "sent"
          ? "SENT"
          : null;

  if (!mappedStatus) return null;

  const recipient = await prisma.campaignRecipient.findFirst({
    where: buildCampaignDeliveryScope({ companyId, channelId, providerMessageId })
  });

  if (!recipient) return null;

  if (recipient.status === mappedStatus) return null;

  const updated = await prisma.campaignRecipient.update({
    where: { id: recipient.id },
    data: {
      status: mappedStatus,
      errorCode,
      errorMessage,
      ...(mappedStatus === "DELIVERED" ? { deliveredAt: new Date() } : {}),
      ...(mappedStatus === "FAILED" ? { failedAt: new Date() } : {})
    }
  });

  await refreshCampaignCounters(updated.campaignId);
  return updated;
}
