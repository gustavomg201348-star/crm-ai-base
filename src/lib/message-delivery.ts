import { prisma } from "@/lib/db";
import { buildMessageDeliveryScope } from "@/lib/webhook-delivery-scope";
import type { PrismaClient } from "@prisma/client";
import { inboundEventTransaction } from "./conversation-inbound-event";
import { appendDeliveryFailure, nextDeliveryStatus, normalizeDeliveryStatus } from "./delivery-status-policy";
export { normalizeDeliveryStatus } from "./delivery-status-policy";

export type FailedOutboundMessageDb = {
  conversation: {
    findFirst(args: {
      where: { id: string; contact: { companyId: string } };
      select: { id: true; contactId: true };
    }): Promise<{ id: string; contactId: string } | null>;
  };
  $transaction<T>(
    callback: (tx: {
      message: { create(args: unknown): Promise<T> };
      conversation: { update(args: unknown): Promise<unknown> };
    }) => Promise<T>
  ): Promise<T>;
};

export async function updateMessageDeliveryStatus({
  companyId,
  channelId,
  providerMessageId,
  status,
  errorMessage,
  errorCode
}: {
  companyId: string;
  channelId: string;
  providerMessageId: string;
  status: string;
  errorMessage?: string | null;
  errorCode?: string | null;
}, db: PrismaClient = prisma, acknowledgeExisting = false) {
  const normalizedStatus = normalizeDeliveryStatus(status);
  const statusAt = new Date();
  const scopedWhere = buildMessageDeliveryScope({ companyId, channelId, providerMessageId });
  if (!["sent", "delivered", "read", "failed"].includes(normalizedStatus)) return 0;
  return inboundEventTransaction(db, async tx => {
    // Provider receipts concern outbound delivery, never the operator's inbox-read state.
    const messages: Array<{ id: string; status: string; readAt: Date | null; body?: string }> = await tx.message.findMany({
      where: { ...scopedWhere, direction: "outbound" },
      select: { id: true, status: true, readAt: true, body: normalizedStatus === "failed" } });
    let changed = 0;
    for (const message of messages) {
      const nextStatus = nextDeliveryStatus(message.status, status, message.readAt);
      const nextBody = message.body === undefined ? undefined : appendDeliveryFailure(message.body, status, errorCode, errorMessage);
      const firstRead = normalizedStatus === "read" && message.readAt === null;
      if (nextStatus === message.status && nextBody === message.body && !firstRead) continue;
      const updated = await tx.message.updateMany({ where: { ...scopedWhere, id: message.id, direction: "outbound",
        status: message.status, readAt: message.readAt, body: message.body }, data: {
        status: nextStatus, ...(nextBody !== message.body ? { body: nextBody } : {}), ...(firstRead ? { readAt: statusAt } : {})
      } });
      // A concurrent change cannot stand in for recording this receipt. Let Meta retry.
      if (acknowledgeExisting && updated.count !== 1) throw new Error("DELIVERY_RECEIPT_CONCURRENT_WRITE");
      changed += updated.count;
    }
    return acknowledgeExisting ? messages.length : changed;
  });
}

export async function saveFailedOutboundMessage({
  companyId,
  conversationId,
  body,
  type = "text",
  errorMessage,
  fileName,
  mimeType,
  templateName,
  templateLanguage
}: {
  companyId: string;
  conversationId: string;
  body: string;
  type?: string;
  errorMessage: string;
  fileName?: string | null;
  mimeType?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
}, db: FailedOutboundMessageDb = prisma as unknown as FailedOutboundMessageDb) {
  const conversation = await db.conversation.findFirst({
    where: { id: conversationId, contact: { companyId } },
    select: { id: true, contactId: true }
  });

  if (!conversation) return null;

  const detail = `${body}\n\nFalha: ${errorMessage}`.trim();
  const failedAt = new Date();

  return db.$transaction(async (tx) => {
    const message = await tx.message.create({
      data: {
        conversationId,
        direction: "outbound",
        senderType: "agent",
        body: detail,
        type,
        fileName,
        mimeType,
        templateName,
        templateLanguage,
        status: "failed"
      }
    });

    await tx.conversation.update({
      where: { id: conversationId },
      data: {
        lastMessageAt: failedAt,
        lastMessagePreview: detail,
        updatedAt: failedAt,
        contact: { update: { lastMessage: detail } }
      }
    });

    return message;
  });
}
