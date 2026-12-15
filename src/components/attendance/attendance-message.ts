export type ConversationMessageRow = {
  id: string;
  historicalConversation?: boolean;
  historicalSegmentId?: string;
  historicalMediaUnavailable?: boolean;
  direction: string;
  body: string;
  createdAt: string;
  type?: string;
  mediaUrl?: string | null;
  mediaId?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  templateVariables?: string | null;
  status?: string;
  providerMessageId?: string | null;
  manualTextIntentId?: string;
  replyTo?: {
    id: string | null;
    providerMessageId: string | null;
    direction?: string | null;
    type: string | null;
    body: string | null;
    fileName: string | null;
  } | null;
  readAt?: string | null;
  senderType?: string | null;
};

export function getRetryableFailedTextBody(message: ConversationMessageRow) {
  const type = message.type?.trim().toLowerCase() ?? "text";
  const status = message.status?.trim().toLowerCase();

  if (message.direction !== "outbound" || status !== "failed" || type !== "text") {
    return null;
  }

  const failureSuffixIndex = message.body.lastIndexOf("\n\nFalha:");
  const originalBody =
    failureSuffixIndex >= 0 ? message.body.slice(0, failureSuffixIndex) : message.body;
  const trimmedBody = originalBody.trim();

  return trimmedBody || null;
}
