import { Prisma, type PrismaClient } from "@prisma/client";
import type { SessionUser } from "./auth";
import { canAccessConversation } from "./permissions";
import { historyMessageSelect, historyQuoteSelect, mapConversationMessage } from "./conversation-message-projection";
import { MessageHistoryError, parseHistoryParameters, messageHistoryScope, decodeHistoryCursor, encodeHistoryCursor,
  validHistoryId, type HistoryPosition, type HistoryCursor } from "./message-history-cursor";
type Tx = Prisma.TransactionClient;
type HistoryMessage = ReturnType<typeof mapConversationMessage> & { manualTextIntentId?: string };
type Key = { id: string; createdAt: Date | bigint | number };
const pos = (row: Key): HistoryPosition => ({ id: row.id, at: new Date(typeof row.createdAt === "bigint" ? Number(row.createdAt) : row.createdAt).toISOString() });
const clock = (p: HistoryPosition) => /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "")
  ? Prisma.sql`CAST(${p.at.slice(0, -1)} AS timestamp)` : Prisma.sql`${Date.parse(p.at)}`;
const below = (p: HistoryPosition) => Prisma.sql`(m."createdAt",m.id) <= (${clock(p)},${p.id})`;
export function historyPageQuery(conversationId: string, head: HistoryPosition | null, cursor: HistoryPosition | null, forward: boolean, limit: number) {
  return Prisma.sql`SELECT m.id,m."createdAt" FROM "Message" m WHERE m."conversationId"=${conversationId}
    ${head ? Prisma.sql`AND ${below(head)}` : Prisma.empty}
    ${cursor ? forward ? Prisma.sql`AND (m."createdAt",m.id) > (${clock(cursor)},${cursor.id})`
      : Prisma.sql`AND (m."createdAt",m.id) < (${clock(cursor)},${cursor.id})` : Prisma.empty}
    ORDER BY ${forward ? Prisma.sql`m."createdAt" ASC,m.id ASC` : Prisma.sql`m."createdAt" DESC,m.id DESC`} LIMIT ${limit + 1}`;
}
async function headOf(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<Key[]>`SELECT m.id,m."createdAt" FROM "Message" m WHERE m."conversationId"=${id} ORDER BY m."createdAt" DESC,m.id DESC LIMIT 1`;
  return rows[0] ? pos(rows[0]) : null;
}
async function sizeOf(tx: Tx, id: string, head: HistoryPosition | null) {
  if (!head) return 0;
  const [row] = await tx.$queryRaw<Array<{ n: bigint | number }>>`SELECT count(*) AS n FROM "Message" m WHERE m."conversationId"=${id} AND ${below(head)}`;
  const n = Number(row.n); if (!Number.isSafeInteger(n)) throw new MessageHistoryError(503, "HISTORY_UNAVAILABLE"); return n;
}
async function hydrate(tx: Tx, id: string, keys: readonly { id: string }[], session: SessionUser) {
  if (!keys.length) return [];
  const rows = await tx.message.findMany({ where: { conversationId: id, id: { in: keys.map(k => k.id) } }, select: historyMessageSelect });
  const quoteIds = Array.from(new Set(rows.flatMap(r => r.replyToMessageId ? [r.replyToMessageId] : [])));
  // Batch references within the same conversation, even when outside this page. Never hydrate a foreign quote.
  const quotes = quoteIds.length ? await tx.message.findMany({ where: { conversationId: id, id: { in: quoteIds } }, select: historyQuoteSelect }) : [];
  const manualIds = rows.filter(row => row.direction === "outbound" && row.type === "text" && row.senderType === "agent").map(row => row.id);
  // Only the originating operator can see the opaque identity of a completed manual send.
  const intents = manualIds.length ? await tx.manualTextSendIntent.findMany({ where: {
    companyId: session.companyId, actorUserId: session.id, conversationId: id, status: "COMPLETED",
    messageId: { in: manualIds }
  }, select: { messageId: true, intentId: true } }) : [];
  const intentByMessage = new Map(intents.map(intent => [intent.messageId, intent.intentId]));
  const quoteMap = new Map(quotes.map(q => [q.id, q])), messages = new Map(rows.map(r => [r.id, r]));
  return keys.map<HistoryMessage>(k => { const row = messages.get(k.id); if (!row) throw new MessageHistoryError(409, "HISTORY_CHANGED");
    const message = mapConversationMessage({ ...row, replyTo: row.replyToMessageId ? quoteMap.get(row.replyToMessageId) ?? null : null });
    const manualTextIntentId = intentByMessage.get(k.id);
    return manualTextIntentId ? { ...message, manualTextIntentId } : message; });
}
export async function getMessageHistory(db: PrismaClient, session: SessionUser, conversationId: string, params: URLSearchParams) {
  const request = parseHistoryParameters(params);
  if (!validHistoryId(conversationId)) throw new MessageHistoryError(400, "HISTORY_INVALID_REQUEST");
  return db.$transaction(async tx => {
    if (/^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "")) {
      await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout='5000ms'`;
    }
    const [conversation] = await tx.$queryRaw<Array<{ id: string; agentId: string | null; channelId: string | null; channelCompanyId: string | null }>>`
      SELECT c.id,c."agentId",c."channelId",ch."companyId" AS "channelCompanyId" FROM "Conversation" c
      JOIN "Contact" p ON p.id=c."contactId" LEFT JOIN "Channel" ch ON ch.id=c."channelId"
      WHERE c.id=${conversationId} AND p."companyId"=${session.companyId}`;
    if (!conversation || conversation.channelId && conversation.channelCompanyId !== session.companyId) throw new MessageHistoryError(404, "HISTORY_NOT_FOUND");
    if (!canAccessConversation({ session, agentId: conversation.agentId })) throw new MessageHistoryError(403, "HISTORY_FORBIDDEN");
    const scope = messageHistoryScope([session.companyId, session.id, session.role, conversationId, conversation.channelId]);
    const base = { version: "message-history.v1" as const, conversationId };
    if (request.ids.length) {
      const keys = await tx.message.findMany({ where: { conversationId, id: { in: request.ids } }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      if (keys.length !== request.ids.length) throw new MessageHistoryError(404, "HISTORY_NOT_FOUND");
      return { ...base, mode: "refresh" as const, messages: await hydrate(tx, conversationId, keys, session),
        page: { limit: request.ids.length, hasMore: false, nextBeforeCursor: null, nextAfterCursor: null, syncCursor: null } };
    }
    let cursor: HistoryCursor | null = null;
    if (request.before) cursor = decodeHistoryCursor(request.before, scope, request.limit, ["before"]);
    if (request.after) cursor = decodeHistoryCursor(request.after, scope, request.limit, ["sync", "after"]);
    if (cursor && await sizeOf(tx, conversationId, cursor.head) !== cursor.count) throw new MessageHistoryError(409, "HISTORY_CHANGED");
    const forward = request.after !== null;
    let head = cursor?.head ?? null, count = cursor?.count ?? 0;
    if (!cursor || cursor.mode === "sync") { head = await headOf(tx, conversationId); count = await sizeOf(tx, conversationId, head); }
    const expires = cursor?.mode === "sync" || !cursor ? Date.now()+3600000 : cursor.expires;
    const state = { v: 1 as const, scope, head, count, limit: request.limit, expires };
    const keys = head ? await tx.$queryRaw<Key[]>(historyPageQuery(conversationId, head, cursor?.position ?? null, forward, request.limit)) : [];
    const hasMore = keys.length > request.limit, pageKeys = keys.slice(0, request.limit);
    const next = hasMore ? encodeHistoryCursor({ ...state, mode: forward ? "after" : "before", position: pos(pageKeys.at(-1)!) }) : null;
    const sync = !forward || !hasMore ? encodeHistoryCursor({ ...state, mode: "sync", position: head }) : null;
    return { ...base, mode: forward ? "after" as const : "history" as const,
      messages: await hydrate(tx, conversationId, forward ? pageKeys : pageKeys.reverse(), session),
      page: { limit: request.limit, hasMore, nextBeforeCursor: forward ? null : next, nextAfterCursor: forward ? next : null, syncCursor: sync } };
  }, { maxWait: 2000, timeout: 8000 });
}
