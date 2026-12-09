import type { Conversation, Prisma, PrismaClient } from "@prisma/client";
import {
  buildConversationChannelWhere,
  formatConversationChannel
} from "@/lib/conversation-channel.service";
import { prisma } from "@/lib/db";
import { isConversationStatus, InvalidConversationStatusInput, type ConversationStatus } from "./conversation-status-contract";

type DbClient = PrismaClient | Prisma.TransactionClient;
type FindOrCreateConversationForChannelOptions = {
  db?: DbClient;
  companyId: string;
  contactId: string;
  channelId: string;
  agentId?: string | null;
  status?: ConversationStatus;
  summary?: string | null;
  statuses?: string[];
  include?: Prisma.ConversationInclude;
  orderBy?: Prisma.ConversationOrderByWithRelationInput[];
  withCreated?: false;
};
type FindOrCreateConversationForChannelWithCreatedOptions =
  Omit<FindOrCreateConversationForChannelOptions, "withCreated"> & {
    withCreated: true;
  };

export async function findOpenConversationForContactChannel({
  db = prisma,
  companyId,
  contactId,
  channelId,
  statuses = ["OPEN", "PENDING", "BOT"],
  include,
  orderBy
}: {
  db?: DbClient;
  companyId: string;
  contactId: string;
  channelId: string;
  statuses?: string[];
  include?: Prisma.ConversationInclude;
  orderBy?: Prisma.ConversationOrderByWithRelationInput[];
}) {
  return db.conversation.findFirst({
    where: {
      contactId,
      contact: { companyId },
      ...buildConversationChannelWhere(channelId),
      status: { in: statuses }
    },
    ...(include ? { include } : {}),
    ...(orderBy ? { orderBy } : {})
  });
}

export async function findOrCreateConversationForChannel(
  options: FindOrCreateConversationForChannelWithCreatedOptions
): Promise<{ conversation: Conversation; created: boolean }>;
export async function findOrCreateConversationForChannel(
  options: FindOrCreateConversationForChannelOptions
): Promise<Conversation>;
export async function findOrCreateConversationForChannel({
  db = prisma,
  companyId,
  contactId,
  channelId,
  agentId,
  status = "OPEN",
  summary,
  statuses,
  include,
  orderBy,
  withCreated = false
}: FindOrCreateConversationForChannelOptions | FindOrCreateConversationForChannelWithCreatedOptions) {
  if (!isConversationStatus(status)) throw new InvalidConversationStatusInput();
  const existing = await findOpenConversationForContactChannel({
    db,
    companyId,
    contactId,
    channelId,
    statuses,
    include,
    orderBy
  });

  if (existing) {
    return withCreated ? { conversation: existing, created: false } : existing;
  }

  const created = await db.conversation.create({
    data: {
      contactId,
      agentId,
      channelId,
      status,
      channel: formatConversationChannel(channelId),
      summary
    },
    ...(include ? { include } : {})
  });

  return withCreated ? { conversation: created, created: true } : created;
}
