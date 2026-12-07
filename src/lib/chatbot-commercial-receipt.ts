import type { PrismaClient } from "@prisma/client";
import { parseMetaWebhookStatuses } from "./meta-whatsapp";
import { resolveVerifiedMetaWebhookChannel } from "./webhook-channel-secrets";

const issuer = "qevora-chatbot-07c:";
const callback = /^qevora-chatbot-07c:([a-z0-9_-]{1,120}):([a-f0-9-]{36})$/i;
const statuses = ["sent", "delivered", "read", "failed"] as const;
type Status = typeof statuses[number];
type AuthenticStatus = Readonly<{ companyId: string; channelId: string; operationId: string; token: string;
  providerMessageId: string; recipientId: string; status: Status }>;
const issued = new WeakSet<AuthenticStatus>();

export function commercialMetaCallback(operationId: string, token: string) {
  const opaque = issuer + operationId + ":" + token;
  if (!callback.test(opaque)) throw new Error("INVALID_COMMERCIAL_CALLBACK");
  return opaque;
}

export async function authenticateCommercialMetaStatus(db: PrismaClient, input: {
  rawBody: string; signature: string | null; phoneNumberId: string; providerMessageId: string; opaque: string; status: string;
}) {
  const match = callback.exec(input.opaque);
  if (!match || !statuses.includes(input.status as Status)) return null;
  const verified = await resolveVerifiedMetaWebhookChannel({ db, ...input });
  if (!verified.ok) return null;
  let matches;
  try {
    matches = parseMetaWebhookStatuses(JSON.parse(input.rawBody)).filter(row => row.phoneNumberId === input.phoneNumberId &&
      row.messageId === input.providerMessageId && row.opaqueCallbackData === input.opaque && row.status === input.status);
  } catch { return null; }
  if (matches.length !== 1 || !matches[0].recipientId || !/^wamid\.[a-zA-Z0-9_+/=.:-]{1,240}$/.test(matches[0].messageId)) return null;
  const value: AuthenticStatus = Object.freeze({ companyId: verified.channel.companyId, channelId: verified.channel.id, operationId: match[1], token: match[2],
    recipientId: matches[0].recipientId, providerMessageId: matches[0].messageId, status: input.status as Status });
  issued.add(value);
  return value;
}

export function readCommercialMetaStatus(value: AuthenticStatus) {
  if (!issued.has(value)) throw new Error("AUTHENTICATED_COMMERCIAL_STATUS_REQUIRED");
  return value;
}

export type CommercialMetaStatus = AuthenticStatus;
