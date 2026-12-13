import type { Prisma } from "@prisma/client";
import { createActivity } from "@/lib/activities";
import { resolveChannelAccessToken } from "@/lib/channel-secrets";
import { isOpenCreditConversation, openCreditChannelRef, OpenCreditTransportBlockedError, resolveConversationChannelId } from "@/lib/conversation-channel.service";
import { conversationResponseInclude, mapConversationResponse } from "@/lib/conversations";
import { prisma } from "@/lib/db";

export type ConversationIntegration = {
  conversation: Prisma.ConversationGetPayload<{
    include: { contact: true };
  }>;
  channel: {
    id: string;
    name: string;
    provider: string;
    phoneNumberId: string | null;
    wabaId: string | null;
    accessToken: string;
  };
};

export async function getConversationIntegration({
  conversationId,
  companyId
}: {
  conversationId: string;
  companyId: string;
}): Promise<ConversationIntegration> {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, contact: { companyId } },
    include: { contact: true, channelRef: openCreditChannelRef }
  });

  if (!conversation) throw new Error("Conversa nao encontrada.");
  if (isOpenCreditConversation(conversation)) throw new OpenCreditTransportBlockedError();

  const channelId = resolveConversationChannelId(conversation);

  const channel = channelId
    ? await prisma.channel.findFirst({
        where: { id: channelId, companyId, type: "whatsapp", provider: "meta" }
      })
    : await prisma.channel.findMany({
        where: {
          companyId,
          type: "whatsapp",
          provider: "meta",
          status: { in: ["ACTIVE", "CONNECTED"] }
        },
        take: 2
      });

  if (!channelId && Array.isArray(channel) && channel.length > 1) {
    throw new Error(
      "Esta conversa nao possui canal WhatsApp definido. Defina o canal antes de enviar."
    );
  }

  const resolvedChannel = Array.isArray(channel) ? channel[0] : channel;

  if (!channel) throw new Error("Integração WhatsApp nao encontrada para esta conversa.");
  if (!resolvedChannel) throw new Error("Integracao WhatsApp nao encontrada para esta conversa.");
  if (resolvedChannel.provider !== "meta") throw new Error("A conversa nao esta vinculada a um canal Meta.");
  const accessToken = resolveChannelAccessToken(resolvedChannel.accessToken, {
    channelId: resolvedChannel.id
  });

  if (!resolvedChannel.phoneNumberId || !accessToken) {
    throw new Error("Canal Meta sem Phone Number ID ou token.");
  }

  return { conversation, channel: { ...resolvedChannel, accessToken } };
}

export async function saveOutboundMessage({
  conversationId,
  userId,
  body,
  type = "text",
  mediaId,
  mediaUrl,
  fileName,
  mimeType,
  templateName,
  templateLanguage,
  templateVariables,
  providerMessageId,
  reply,
  status = "sent",
  senderType = "agent",
  compactResponse = false,
  assignAgent = true
}: {
  conversationId: string;
  userId?: string;
  body: string;
  type?: string;
  mediaId?: string | null;
  mediaUrl?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  templateVariables?: string | null;
  providerMessageId?: string | null;
  reply?: {
    replyToMessageId: string | null;
    replyToProviderMessageId: string | null;
    replyPreviewType: string | null;
    replyPreviewBody: string | null;
    replyPreviewFileName: string | null;
  } | null;
  status?: string;
  senderType?: string;
  assignAgent?: boolean;
  compactResponse?: boolean;
}) {
  const updated = await prisma.$transaction(async (tx) => {
    const conversation = await tx.conversation.findUniqueOrThrow({
      where: { id: conversationId },
      include: { contact: true }
    });

    await tx.message.create({
      data: {
        conversationId,
        direction: "outbound",
        senderType,
        body,
        type,
        mediaId,
        mediaUrl,
        fileName,
        mimeType,
        templateName,
        templateLanguage,
        templateVariables,
        providerMessageId,
        ...(reply ?? {}),
        status
      }
    });

    await createActivity(tx, {
      contactId: conversation.contactId,
      userId,
      type: "MESSAGE_SENT",
      title: "Mensagem enviada",
      detail: body
    });

    const sentAt = new Date();

    await tx.conversation.updateMany({ where: { id: conversationId, status: "PENDING" }, data: { status: "OPEN" } });
    return tx.conversation.update({
      where: { id: conversationId },
      data: {
        ...(assignAgent && userId && !conversation.agentId
          ? { agent: { connect: { id: userId } } }
          : {}),
        lastMessageAt: sentAt,
        lastMessagePreview: body,
        updatedAt: sentAt,
        contact: { update: { lastMessage: body } }
      },
      include: conversationResponseInclude(compactResponse)
    });
  });

  return mapConversationResponse(updated);
}
