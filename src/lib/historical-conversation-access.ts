import type { SessionUser } from "./auth";
import { isAdmin } from "./permissions";
import type { Prisma } from "@prisma/client";
import { buildReplySnapshot } from "./message-reply";
import { InvalidMessageReplyError, type OutboundReplyContext } from "./outbound-message-reply";

type ConversationBinding = {
  id: string;
  contactId: string;
  channelId: string | null;
  companyId: string;
  status: string;
  agentId: string | null;
  createdAt: Date;
};

export function canAccessHistoricalConversation(
  session: SessionUser,
  current: ConversationBinding,
  previous: ConversationBinding,
): boolean {
  return Boolean(current.id !== previous.id && current.companyId === session.companyId &&
    previous.companyId === session.companyId && current.channelId &&
    current.channelId === previous.channelId && current.contactId === previous.contactId &&
    ["OPEN", "PENDING", "BOT", "SOLD"].includes(current.status) &&
    (isAdmin(session) || current.agentId === session.id) && previous.status === "RESOLVED" &&
    previous.createdAt.getTime() <= current.createdAt.getTime());
}

export async function resolveHistoricalReply(tx: Prisma.TransactionClient, session: SessionUser,
  current: ConversationBinding, messageId: string): Promise<OutboundReplyContext> {
  const source = await tx.message.findFirst({ where: { id: messageId, conversation: { contact: { companyId: session.companyId } } },
    include: { conversation: { include: { contact: { select: { companyId: true } } } } } });
  if (!source || !source.providerMessageId?.trim() || !canAccessHistoricalConversation(session, current,
    { ...source.conversation, companyId: source.conversation.contact.companyId })) throw new InvalidMessageReplyError();
  return { historical: true, contextMessageId: source.providerMessageId.trim(), fields: { replyToMessageId: source.id,
    replyToProviderMessageId: source.providerMessageId.trim(), ...buildReplySnapshot(source) } };
}
