import { Prisma } from "@prisma/client";
import type { ConversationStatus } from "./conversations";
import { conversationResponseInclude } from "./conversations";
import { authorityStorage, type AuthorityDatabase } from "./conversation-authority-storage";
import { conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { authorityScope, requireReference } from "./conversation-authority-contract";
import { isConversationStatus } from "./conversation-status-contract";

export class ConversationStatusError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// The conversation lock is shared with inbound, human assignment and automatic AI dispatch.
export function updateConversationStatus(database: AuthorityDatabase, input: {
  companyId: string; conversationId: string; actorUserId: string;
  status?: ConversationStatus; summary?: string | null; compactResponse?: boolean;
}) {
  input = { ...input };
  for (const value of [input.companyId, input.conversationId, input.actorUserId]) requireReference(value);
  if (input.status !== undefined && !isConversationStatus(input.status) ||
      input.summary !== undefined && input.summary !== null && typeof input.summary !== "string") {
    throw new ConversationStatusError(400, "Atualizacao de conversa invalida.");
  }
  const storage = authorityStorage(database);
  const authority = conversationAuthorityTransactionCore(database);
  return storage.transaction(async tx => {
    if (database.provider === "postgresql") await tx.$queryRaw(Prisma.sql`SELECT c.id FROM "Conversation" c
      JOIN "Contact" p ON p.id = c."contactId"
      WHERE c.id = ${input.conversationId} AND p."companyId" = ${input.companyId} FOR UPDATE OF c`);
    const conversation = await tx.conversation.findFirst({ where: {
      id: input.conversationId, contact: { companyId: input.companyId }
    } });
    if (!conversation) throw new ConversationStatusError(404, "Conversa nao encontrada.");
    const actor = await storage.actor(tx, input.companyId, input.actorUserId);
    if (actor.role === "AGENT" && conversation.agentId && conversation.agentId !== actor.id) {
      throw new ConversationStatusError(403, "Conversa atribuida a outro atendente.");
    }
    if (input.status === undefined && input.summary === undefined) return tx.conversation.findUniqueOrThrow({
      where: { id: conversation.id }, include: conversationResponseInclude(input.compactResponse) });
    const closing = input.status === "RESOLVED";
    let pauseAutomation = closing;
    if (input.status !== undefined) {
      const sessions = closing ? await tx.chatbotSession.findMany({ where: { companyId: input.companyId,
        conversationId: conversation.id, status: { in: ["ACTIVE", "SUSPENDED"] } }, select: { id: true } }) : [];
      const row = await tx.conversationAuthority.findUnique({ where: { conversationId: conversation.id } });
      if (row) {
        const scope = authorityScope(row);
        if (scope.companyId !== input.companyId || scope.channelId !== conversation.channelId ||
            row.contactId !== conversation.contactId) throw new ConversationStatusError(409, "Escopo de autoridade divergente.");
        if (!closing && row.state === "CLOSED") pauseAutomation = true;
        if (closing && row.state !== "CLOSED" || !closing && row.state === "CLOSED") {
          const state = closing ? "CLOSED" : conversation.agentId ? "HUMAN" : "HUMAN_QUEUE";
          await authority.changeConversationStatus({ ...scope, actorUserId: actor.id, state,
            ownerUserId: state === "HUMAN" ? conversation.agentId : null,
            expectedGeneration: row.generation, logicalKey: `conversation-status:${row.id}:${row.generation}:${state}`,
            reason: closing ? "CONVERSATION_RESOLVED" : "CONVERSATION_REOPENED" })(tx);
        }
        if (closing) await tx.outboundOperation.updateMany({ where: {
          authorityId: row.id, status: { in: ["PREPARED", "RESERVED"] }
        }, data: { status: "CANCELED", activeSlot: null, reservationToken: null, leaseUntil: null } });
      }
      if (closing) {
        const ids = sessions.map(session => session.id);
        if (ids.length) {
          await tx.chatbotSession.updateMany({ where: { companyId: input.companyId, id: { in: ids },
            status: { in: ["ACTIVE", "SUSPENDED"] } }, data: { status: "CLOSED", authority: "HUMAN",
            closureReason: "CANCELED", activeConversationId: null, endedAt: await storage.now(tx), revision: { increment: 1 } } });
          await tx.chatbotEvent.updateMany({ where: { companyId: input.companyId, sessionId: { in: ids },
            status: { in: ["PENDING", "ERROR", "PROCESSING"] } },
          data: { status: "DEAD", errorCode: "CONVERSATION_RESOLVED", leaseToken: null, leaseUntil: null } });
          // Legacy PROCESSING/UNCERTAIN outbox entries may already have an external effect.
          await tx.chatbotOutbox.updateMany({ where: { companyId: input.companyId, sessionId: { in: ids },
            status: { in: ["PENDING", "RETRY"] } },
          data: { status: "CANCELED", leaseToken: null, leaseUntil: null } });
        }
      }
    }
    return tx.conversation.update({ where: { id: conversation.id }, data: {
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.summary !== undefined ? { summary: input.summary?.trim() || null } : {}),
      ...(pauseAutomation || input.status !== undefined && conversation.status === "RESOLVED" ? { aiPaused: true } : {})
    }, include: conversationResponseInclude(input.compactResponse) });
  });
}
