import { isMaintenanceMode, MaintenanceModeError } from "../../scripts/maintenance-mode.mjs";
import { Prisma, type Conversation } from "@prisma/client";
import {
  LEGACY_WHATSAPP_CHANNEL
} from "@/lib/conversation-channel.service";
import { resolveReferencedInboundMessage } from "@/lib/inbound-message-resolution";
import {
  conversationInclude,
  mapConversation,
  type ConversationWithRelations
} from "@/lib/conversations";
import { findOrCreateConversationForChannel } from "@/lib/conversation-lifecycle.service";
import { prisma } from "@/lib/db";
import { maybeSendAutomaticAiReply } from "@/lib/ai-attendant.service";
import { maybeAutoAssignConversation } from "@/lib/lead-assignment";
import { publishInboundNotification } from "@/lib/notification-stream";
import { createInboundMessageNotification, mapNotification } from "@/lib/notifications";
import { createActivity } from "@/lib/activities";
import {
  formatContactDisplayName,
  findContactPhoneIdentityMatch,
  getAutomaticContactNameUpdate,
  getContactNormalizedPhone,
  logContactNameMutationAttempt,
  normalizeContactPhone
} from "@/lib/contacts";
import {
  isPrismaUniqueViolation,
  isPrismaUniqueViolationForTarget
} from "@/lib/prisma-errors";
import { safeLogError, safeLogWarn } from "@/lib/safe-logger";
import { buildInboundReplyFields } from "@/lib/message-reply";
import { persistInboundMessage, preserveReplyReplay, ReplyEvidencePersistenceError, validateAuthenticatedInboundReplay } from "./meta-reply-ingestion";
import type { MetaReplyMetadata } from "./meta-reply-metadata";
import { replyContentDigest } from "./meta-reply-snapshot";
type InboundContact = ConversationWithRelations["contact"];

async function readInboundContact(contactId: string): Promise<InboundContact | null> {
  return prisma.contact.findUnique({
    where: { id: contactId },
    include: conversationInclude.contact.include
  });
}

export async function processInboundMessage({
  companyId,
  channelId,
  name,
  phone,
  body,
  type,
  mediaId,
  fileName,
  mimeType,
  providerMessageId,
  contextProviderMessageId,
  replyMetadata,
  provenance
}: {
  companyId: string;
  channelId?: string | null;
  name?: string | null;
  phone: string;
  body: string;
  type?: string | null;
  mediaId?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  providerMessageId?: string | null;
  contextProviderMessageId?: string | null;
  replyMetadata?: MetaReplyMetadata;
  provenance?: unknown;
}) {
  const maintenance = isMaintenanceMode();
  if (maintenance && provenance === undefined) throw new MaintenanceModeError();
  const authenticatedInput = provenance === undefined ? undefined : {
    companyId, channelId: channelId as string, name, phone, body, type, mediaId, fileName, mimeType,
    providerMessageId: providerMessageId as string, contextProviderMessageId, replyMetadata: replyMetadata as MetaReplyMetadata,
  };
  if (authenticatedInput) {
    const captured = (await import("./meta-inbound-provenance")).assertMetaInboundCapability(provenance, authenticatedInput);
    // Use the private captured copy, never caller-owned objects/getters across awaits.
    replyMetadata = captured.replyMetadata;
    authenticatedInput.replyMetadata = replyMetadata!;
  }
  const normalizedPhone = normalizeContactPhone(phone);
  const contactNormalizedPhone = getContactNormalizedPhone(normalizedPhone);
  const messageBody = body.trim();

  if (!normalizedPhone || !messageBody) {
    throw new Error("Mensagem invalida.");
  }

  if (providerMessageId) {
    const existingMessage = await prisma.message.findFirst({
      where: {
        providerMessageId,
        conversation: { contact: { companyId } }
      },
      include: {
        conversation: { include: conversationInclude }
      }
    });

    if (existingMessage) {
      if (authenticatedInput) await validateAuthenticatedInboundReplay(prisma, existingMessage, authenticatedInput, provenance);
      else if (replyMetadata && channelId) await preserveReplyReplay(prisma, existingMessage, {
        companyId, channelId, conversationId: existingMessage.conversationId, contactId: existingMessage.conversation.contactId,
        providerMessageId, contextProviderMessageId, senderPhone: phone, metadata: replyMetadata,
        contentDigest: replyContentDigest({ body: messageBody, type, mediaId, fileName, mimeType })
      });
      return mapConversation(existingMessage.conversation);
    }
  }

  const referencedMessage = contextProviderMessageId
    ? await prisma.message.findFirst({
        where: {
          providerMessageId: contextProviderMessageId,
          direction: "outbound",
          conversation: { contact: { companyId } }
        },
        include: {
          conversation: { include: conversationInclude }
        }
      })
    : null;
  const referencedResolution = resolveReferencedInboundMessage({
    message: referencedMessage,
    channelId,
    incomingPhone: normalizedPhone
  });
  const referencedPhoneMatched = referencedResolution.phoneMatched;
  const referencedChannelMatched = referencedResolution.channelMatched;

  if (
    referencedResolution.shouldUseReferencedConversation &&
    !referencedPhoneMatched
  ) {
    safeLogWarn("whatsapp-inbound-audit", "referenced message used with phone mismatch", {
      conversationId: referencedMessage?.conversationId ?? null,
      referencedProviderMessageId: contextProviderMessageId ?? null,
      channelMatched: referencedChannelMatched,
      hasIncomingPhone: Boolean(normalizedPhone),
      hasStoredPhone: Boolean(referencedMessage?.conversation.contact.phone)
    });
  }

  const [origin, stage] = await Promise.all([
    prisma.origin.findFirst({
      where: { companyId, name: "WhatsApp" }
    }),
    prisma.pipelineStage.findFirst({
      where: { companyId },
      orderBy: { position: "asc" }
    })
  ]);

  let phoneIdentityMatchType = "none";
  let contact: InboundContact | null =
    referencedMessage && referencedResolution.shouldUseReferencedConversation
      ? referencedMessage.conversation.contact
      : null;

  if (!contact) {
    const phoneIdentity = await findContactPhoneIdentityMatch(prisma, {
          companyId,
          phone: normalizedPhone,
          archived: true,
          source: "webhook-inbound",
          allowBrazilianWhatsappAlternate: true
    });
    contact = phoneIdentity.contact
      ? await readInboundContact(phoneIdentity.contact.id)
      : null;
    phoneIdentityMatchType = phoneIdentity.matchType;
  }
  let contactCreated = false;

  safeLogWarn("whatsapp-inbound-audit", "inbound message contact resolution", {
    contactId: contact?.id ?? null,
    conversationId: referencedMessage?.conversationId ?? null,
    referencedProviderMessageId: contextProviderMessageId ?? null,
    referencedMessageFound: Boolean(referencedMessage),
    referencedPhoneMatched,
    hasExistingContact: Boolean(contact),
    hasIncomingWhatsappName: Boolean(name?.trim()),
    hadDocumentBefore: Boolean(contact?.cpf),
    messageType: type ?? "text",
    hasMedia: Boolean(mediaId),
    hasFileName: Boolean(fileName),
    hasMimeType: Boolean(mimeType)
  });

  if (!contact) {
    logContactNameMutationAttempt({
      origin: "webhook",
      file: "src/lib/inbound-message.ts",
      functionName: "processInboundMessage",
      contactId: null,
      phone: normalizedPhone,
      oldName: null,
      newName: name?.trim() || normalizedPhone,
      reason: "criacao de contato por mensagem inbound",
      allowed: true
    });

    try {
      const createdContact = await prisma.contact.create({
        data: {
          companyId,
          name: name?.trim().replace(/\s+/g, " ") || normalizedPhone,
          phone: normalizedPhone,
          normalizedPhone: contactNormalizedPhone,
          originId: origin?.id ?? null,
          stageId: stage?.id ?? null,
          temperature: "WARM",
          lastMessage: maintenance ? null : messageBody
        },
        select: { id: true }
      });
      contact = await readInboundContact(createdContact.id);
      if (!contact) {
        throw new Error("Contato criado nao encontrado.");
      }
      contactCreated = true;
    } catch (error) {
      if (
        isPrismaUniqueViolation(error) &&
        (isPrismaUniqueViolationForTarget(error, "normalizedPhone") ||
          isPrismaUniqueViolationForTarget(error, ["companyId", "normalizedPhone"]))
      ) {
        const phoneIdentity = await findContactPhoneIdentityMatch(prisma, {
          companyId,
          phone: normalizedPhone,
          archived: true,
          source: "webhook-inbound-conflict-recovery",
          allowBrazilianWhatsappAlternate: true
        });
        contact = phoneIdentity.contact
          ? await readInboundContact(phoneIdentity.contact.id)
          : null;
        phoneIdentityMatchType = phoneIdentity.matchType;
      }

      if (!contact) {
        throw error;
      }
    }
  }

  if (!contactCreated && !maintenance) {
    const nameUpdate =
      phoneIdentityMatchType === "alternate"
        ? null
        : getAutomaticContactNameUpdate({
            currentName: contact.name,
            incomingName: name,
            phone: normalizedPhone
          });

    logContactNameMutationAttempt({
      origin: "webhook",
      file: "src/lib/inbound-message.ts",
      functionName: "processInboundMessage",
      contactId: contact.id,
      phone: contact.phone,
      oldName: contact.name,
      newName: nameUpdate?.nextName ?? name?.trim() ?? contact.name,
      reason: nameUpdate
        ? "contato sem nome real recebeu nome do WhatsApp"
        : "nome automatico bloqueado porque contato ja possui nome salvo",
      allowed: Boolean(nameUpdate)
    });

    const updatedContact = await prisma.contact.update({
      where: { id: contact.id },
      data: {
        ...(nameUpdate ? { name: nameUpdate.nextName } : {}),
        lastMessage: messageBody,
        archivedAt: null
      },
      select: { id: true }
    });
    contact = await readInboundContact(updatedContact.id);
    if (!contact) {
      throw new Error("Contato atualizado nao encontrado.");
    }

    if (nameUpdate) {
      await createActivity(prisma, {
        contactId: contact.id,
        type: "CONTACT_NAME_AUTO_FILLED",
        title: "Nome preenchido automaticamente",
        detail: `Origem: webhook WhatsApp. Antes: ${nameUpdate.previousName ?? "(vazio)"}. Depois: ${nameUpdate.nextName}.`
      });
    }
  }

  let conversation: Conversation | null =
    referencedMessage && referencedResolution.shouldUseReferencedConversation
      ? referencedMessage.conversation
      : null;

  if (!maintenance && !conversation && authenticatedInput && channelId && !contextProviderMessageId) {
    const sessions = await prisma.chatbotSession.findMany({ where: { companyId, channelId, contactId: contact.id,
      status: "ACTIVE", runtimeActorId: { not: null }, conversation: { status: { in: ["OPEN", "PENDING", "BOT"] } } },
      select: { conversation: true }, take: 2 });
    if (sessions.length === 1) conversation = sessions[0].conversation;
  }

  if (!conversation && channelId) {
    const result = await findOrCreateConversationForChannel({
      db: prisma,
      companyId,
      contactId: contact.id,
      channelId,
      status: "PENDING",
      statuses: ["OPEN", "PENDING", "BOT", "SOLD"],
      orderBy: [
        { lastMessageAt: { sort: "desc", nulls: "last" } },
        { createdAt: "desc" }
      ],
      withCreated: true
    });
    conversation = result.conversation;
  }

  if (!conversation && !channelId) {
    conversation = await prisma.conversation.findFirst({
      where: {
        contactId: contact.id,
        status: { not: "RESOLVED" }
      },
      orderBy: [
        { lastMessageAt: { sort: "desc", nulls: "last" } },
        { createdAt: "desc" }
      ]
    });
  }

  if (!conversation && !channelId) {
    conversation = await prisma.conversation.create({
      data: {
        contactId: contact.id,
        status: "PENDING",
        channel: LEGACY_WHATSAPP_CHANNEL
      }
    });
  }

  if (!conversation) {
    throw new Error("Nao foi possivel resolver conversa inbound.");
  }

  const replyFields = buildInboundReplyFields({
    contextProviderMessageId,
    referencedMessage,
    companyId,
    conversationId: conversation.id,
    channelId
  });

  if (!authenticatedInput && !conversation.agentId) {
    await maybeAutoAssignConversation({
      companyId,
      conversationId: conversation.id
    });
  }

  let chatbotHandled = false;
  const inboundContact = contact;
  try {
    const persisted = await persistInboundMessage(prisma, {
        conversationId: conversation.id,
        direction: "inbound",
        senderType: "customer",
        body: messageBody,
        type: type ?? "text",
        mediaId: mediaId ?? null,
        fileName: fileName ?? null,
        mimeType: mimeType ?? null,
        providerMessageId: providerMessageId ?? null,
        ...replyFields
    }, replyMetadata && channelId ? { companyId, channelId, contactId: contact.id, senderPhone: phone, contextProviderMessageId, metadata: replyMetadata } : undefined, companyId, provenance,
    maintenance ? async (tx, message) => {
      // Commit the operational projection and notification with the evidence. A retry after
      // a failed projection must not see a committed message and skip these writes.
      const scope = { id: message.conversationId, contact: { companyId } };
      const projection = await tx.conversation.updateMany({
        where: { ...scope, OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: message.createdAt } }] },
        data: { lastMessageAt: message.createdAt, lastMessagePreview: message.body },
      });
      await tx.conversation.updateMany({
        where: { ...scope, OR: [{ lastInboundMessageAt: null }, { lastInboundMessageAt: { lte: message.createdAt } }] },
        data: { lastInboundMessageAt: message.createdAt },
      });
      await tx.conversation.updateMany({
        where: { ...scope, status: { in: ["OPEN", "PENDING", "BOT", "SOLD"] } },
        data: { status: "PENDING" },
      });
      await tx.contact.updateMany({
        where: { id: inboundContact.id, companyId },
        data: { archivedAt: null, ...(projection.count ? { lastMessage: message.body } : {}) },
      });
      const current = await tx.conversation.findFirstOrThrow({
        where: scope, select: { id: true, agentId: true, channelId: true, channel: true },
      });
      const channel = current.channelId ? await tx.channel.findFirst({
        where: { id: current.channelId, companyId }, select: { displayPhone: true, name: true },
      }) : null;
      await createInboundMessageNotification({
        companyId, userId: current.agentId, conversationId: current.id, contactId: inboundContact.id,
        channelId: current.channelId, customerName: formatContactDisplayName(inboundContact.name),
        phone: inboundContact.phone, message: message.body,
        channelLabel: channel?.displayPhone ?? channel?.name ?? current.channel,
      }, tx);
      return false;
    } : authenticatedInput ? (await import("./chatbot-clt-runtime")).ingestVerifiedChatbots : undefined);
    chatbotHandled = persisted.chatbotHandled;
  } catch (error) {
    if (providerMessageId && isProviderMessageIdUniqueViolation(error)) {
      const existingMessage = await prisma.message.findFirst({
        where: {
          providerMessageId,
          conversation: { contact: { companyId } }
        },
        include: {
          conversation: { include: conversationInclude }
        }
      });

      if (existingMessage) {
        if (authenticatedInput) await validateAuthenticatedInboundReplay(prisma, existingMessage, authenticatedInput, provenance);
        else if (replyMetadata && channelId) await preserveReplyReplay(prisma, existingMessage, {
          companyId, channelId, conversationId: existingMessage.conversationId, contactId: existingMessage.conversation.contactId,
          providerMessageId, contextProviderMessageId, senderPhone: phone, metadata: replyMetadata,
          contentDigest: replyContentDigest({ body: messageBody, type, mediaId, fileName, mimeType })
        });
        return mapConversation(existingMessage.conversation);
      }
    }

    if (authenticatedInput && error instanceof Prisma.PrismaClientKnownRequestError &&
        (["P2034", "P2028", "P1008"].includes(error.code) ||
          error.code === "P2010" && ["40001", "40P01", "55P03"].includes(String(error.meta?.code)))) {
      throw new ReplyEvidencePersistenceError();
    }
    throw error;
  }

  if (maintenance) {
    return mapConversation(await prisma.conversation.findFirstOrThrow({
      where: { id: conversation.id, contact: { companyId } }, include: conversationInclude,
    }));
  }

  if (authenticatedInput && !chatbotHandled && !conversation.agentId) {
    await maybeAutoAssignConversation({ companyId, conversationId: conversation.id });
  }

  const receivedAt = new Date();
  // Receipt metadata may finish after a human resolved the selected conversation.
  // Never reopen that row from an old inbound snapshot; normal selection/create stays unchanged.
  if (!chatbotHandled) await prisma.conversation.updateMany({
    where: { id: conversation.id, contact: { companyId }, status: { in: ["OPEN", "PENDING", "BOT", "SOLD"] } },
    data: { status: "PENDING" }
  });
  const updated = await prisma.conversation.update({
    where: { id: conversation.id },
    data: {
      lastMessageAt: receivedAt,
      lastMessagePreview: messageBody,
      lastInboundMessageAt: receivedAt,
      updatedAt: receivedAt
    },
    include: conversationInclude
  });

  safeLogWarn("whatsapp-inbound-audit-result", "inbound message persisted", {
    contactId: updated.contact.id,
    conversationId: updated.id,
    contactNameChanged: contact.name !== updated.contact.name,
    hasIncomingWhatsappName: Boolean(name?.trim()),
    hadDocumentBefore: Boolean(contact.cpf),
    hasDocumentAfter: Boolean(updated.contact.cpf),
    messageType: type ?? "text",
    status: updated.status,
    hasMedia: Boolean(mediaId),
    hasProviderMessageId: Boolean(providerMessageId)
  });

  const channel = channelId
    ? await prisma.channel.findFirst({
        where: { id: channelId, companyId },
        select: { displayPhone: true, name: true }
      })
    : null;

  const notification = await createInboundMessageNotification({
    companyId,
    userId: updated.agent?.id ?? null,
    conversationId: updated.id,
    contactId: updated.contact.id,
    channelId: channelId ?? null,
    customerName: formatContactDisplayName(updated.contact.name),
    phone: updated.contact.phone,
    message: messageBody,
    channelLabel: channel?.displayPhone ?? channel?.name ?? updated.channel
  });

  publishInboundNotification({
    companyId,
    userId: updated.agent?.id ?? null,
    notification: mapNotification(notification)
  });

  if (!chatbotHandled) void maybeSendAutomaticAiReply({
    companyId,
    conversationId: updated.id
  }).catch((error) => {
    safeLogError("whatsapp-inbound-audit", error, {
      operation: "automatic-ai-reply",
      companyId,
      conversationId: updated.id
    });
  });

  return mapConversation(updated);
}


function isProviderMessageIdUniqueViolation(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
    return false;
  }

  if (error.code !== "P2002") {
    return false;
  }

  const target = error.meta?.target;

  if (Array.isArray(target)) {
    return target.includes("providerMessageId");
  }

  return typeof target === "string" && target.includes("providerMessageId");
}
