import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "./auth";
import { canAccessConversation } from "./permissions";
import { inboundEventTransaction } from "./conversation-inbound-event";

export class ConversationReadError extends Error {
  constructor(readonly code: "NOT_FOUND" | "FORBIDDEN" | "INVALID_BOUNDARY") { super(code); }
}

/** The boundary is captured by the server before this transaction, never supplied by the browser. */
export function markConversationRead(db: PrismaClient, input: {
  session: SessionUser; conversationId: string; boundary: { sequence: bigint; at: Date };
}) {
  const { session, conversationId } = input;
  const boundary = { sequence: input.boundary.sequence, at: new Date(input.boundary.at) };
  if (boundary.sequence < BigInt(0) || !Number.isFinite(boundary.at.getTime())) throw new ConversationReadError("INVALID_BOUNDARY");
  return inboundEventTransaction(db, async tx => {
    // Same row lock used by inbound sequence allocation; no table lock or timestamp mutation.
    const rows = await tx.$queryRaw<Array<{ id: string }>>`UPDATE "Conversation" SET id=id
      WHERE id=${conversationId} AND EXISTS (SELECT 1 FROM "Contact" p
        WHERE p.id="Conversation"."contactId" AND p."companyId"=${session.companyId}) RETURNING id`;
    if (!rows.length) throw new ConversationReadError("NOT_FOUND");
    const current = await tx.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: { agentId: true, inboundEventSequence: true, lastReadAt: true } });
    if (!canAccessConversation({ session, agentId: current.agentId })) throw new ConversationReadError("FORBIDDEN");
    if (boundary.sequence > current.inboundEventSequence) throw new ConversationReadError("INVALID_BOUNDARY");
    // A monotonic acknowledgment clock also orders concurrent responses within the same millisecond.
    const readAt = new Date(Math.max(Date.now(), boundary.at.getTime(), current.lastReadAt ? current.lastReadAt.getTime() + 1 : 0));
    await tx.message.updateMany({ where: { conversationId, direction: "inbound", readAt: null, OR: [
      { inboundEvent: { is: { companyId: session.companyId, sequence: { lte: boundary.sequence } } } },
      // Pre-sequencing history only; all current ingress adapters allocate an event atomically.
      { inboundEvent: { is: null }, createdAt: { lte: boundary.at } }
    ] }, data: { readAt } });
    // Indexed unread subset, not history hydration. Also reconciles drift for this explicit read only.
    const remaining = await tx.message.count({ where: { conversationId, direction: "inbound", readAt: null } });
    await tx.$executeRaw`UPDATE "Conversation" SET "unreadCount"=${remaining}, "lastReadAt"=${readAt} WHERE id=${conversationId}`;
    return { id: conversationId, unreadCount: remaining, lastReadAt: readAt, inboundEventSequence: current.inboundEventSequence };
  });
}
