import type { PrismaClient } from "@prisma/client";
import { parseMetaWebhookStatuses } from "./meta-whatsapp";
import { resolveVerifiedMetaWebhookChannel } from "./webhook-channel-secrets";

export const manualMediaCallbackPrefix = "qevora-media-v1:";
const pattern = /^qevora-media-v1:([a-z0-9_-]{1,120}):([a-f0-9-]{36})$/i;

export function manualMediaCallback(id: string, token: string) {
  const value = manualMediaCallbackPrefix + id + ":" + token;
  if (!pattern.test(value)) throw new Error("INVALID_MEDIA_CALLBACK");
  return value;
}

export type ManualMediaStatusInput = {
  rawBody: string; signature: string | null; phoneNumberId: string;
  providerMessageId: string; opaque: string; status: string;
};

/** Reparse the signed bytes: never trust a caller's projection of a verified webhook. */
export async function authenticateManualMediaStatus(db: PrismaClient, input: ManualMediaStatusInput) {
  const match = pattern.exec(input.opaque);
  if (!match || !["sent", "delivered", "read", "failed"].includes(input.status)) return null;
  const verified = await resolveVerifiedMetaWebhookChannel({ db, ...input });
  if (!verified.ok) return null;
  let statuses;
  try {
    statuses = parseMetaWebhookStatuses(JSON.parse(input.rawBody)).filter(s => s.phoneNumberId === input.phoneNumberId &&
      s.messageId === input.providerMessageId && s.opaqueCallbackData === input.opaque && s.status === input.status);
  } catch { return null; }
  if (statuses.length !== 1 || typeof statuses[0].recipientId !== "string" || !/^\d{8,15}$/.test(statuses[0].recipientId) ||
    !/^wamid\.[a-zA-Z0-9_+/=.:-]{1,240}$/.test(input.providerMessageId)) return null;
  return { companyId: verified.channel.companyId, channelId: verified.channel.id, intentRowId: match[1], token: match[2], recipientId: statuses[0].recipientId,
    providerMessageId: input.providerMessageId, status: input.status };
}
