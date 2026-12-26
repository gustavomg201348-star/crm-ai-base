import type { Prisma } from "@prisma/client";
import { mapQuotedReply } from "./message-reply";
export const historyMessageSelect = {
  id: true, conversationId: true, direction: true, body: true, createdAt: true, type: true,
  mediaUrl: true, mediaId: true, fileName: true, mimeType: true, templateName: true,
  templateLanguage: true, templateVariables: true, status: true, providerMessageId: true,
  replyToMessageId: true, replyToProviderMessageId: true, replyPreviewType: true,
  replyPreviewBody: true, replyPreviewFileName: true, readAt: true, senderType: true
} satisfies Prisma.MessageSelect;
export const historyQuoteSelect = { id: true, conversationId: true, direction: true,
  providerMessageId: true, type: true, body: true, fileName: true } satisfies Prisma.MessageSelect;
type Row = Prisma.MessageGetPayload<{ select: typeof historyMessageSelect }> & {
  replyTo?: Prisma.MessageGetPayload<{ select: typeof historyQuoteSelect }> | null;
};
/** Same public message DTO as the legacy detail; no internal payload/snapshot hydration. */
export function mapConversationMessage(message: Row, options?: { allowCrossConversation?: boolean }) {
  return { id: message.id, direction: message.direction, body: message.body, createdAt: message.createdAt,
    type: message.type, mediaUrl: message.mediaUrl, mediaId: message.mediaId, fileName: message.fileName,
    mimeType: message.mimeType, templateName: message.templateName, templateLanguage: message.templateLanguage,
    templateVariables: message.templateVariables, status: message.status, providerMessageId: message.providerMessageId,
    replyTo: mapQuotedReply(message, options), readAt: message.readAt, senderType: message.senderType };
}
