import { requireWriterMode } from "../../scripts/maintenance-mode.mjs";
import { createHash, randomUUID } from "node:crypto";
import type { ManualTextSendIntent, Prisma } from "@prisma/client";
import type { SessionUser } from "./auth";
import { authorityStorage, type AuthorityDatabase } from "./conversation-authority-storage";
import { canAccessConversation } from "./permissions";
import { findContactByNormalizedPhone, getContactNormalizedPhone, normalizeContactPhone } from "./contacts";
import { findOrCreateConversationForChannel } from "./conversation-lifecycle.service";
import { isOpenCreditConversation, openCreditChannelRef } from "./conversation-channel.service";
import { CltPilotSendConflict, readCltEnrollment, requireCltHumanSend, withCltHumanSend } from "./chatbot-clt-outbound-policy";
import { resolveChannelAccessToken } from "./channel-secrets";
import { readMetaMessageId, sendMetaTextMessage } from "./meta-whatsapp";
import { InvalidMessageReplyError, resolveOutboundReplyContext, type OutboundReplyContext } from "./outbound-message-reply";
import { createActivity } from "./activities";
import { conversationResponseInclude, mapConversationResponse } from "./conversations";
import { createOutboundOperationService } from "./outbound-operation.service";
import { resolveHistoricalReply } from "./historical-conversation-access";

export const MANUAL_TEXT_TIMEOUT_MS = 15_000;
export const validSendIntentId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const channelBinding = (channel: { id: string; phoneNumberId: string | null; wabaId: string | null }) =>
  digest(JSON.stringify([channel.id, channel.phoneNumberId, channel.wabaId]));
type Input = { compactResponse?: boolean; session: SessionUser; channelId: string; conversationId?: string; to?: string;
  body?: string; replyToMessageId?: string; intentId: unknown; reconcileOnly?: boolean; assignAgent?: boolean;
  signal?: AbortSignal; authorize?: (tx: Prisma.TransactionClient) => Promise<boolean> };
type Snapshot = { reply: OutboundReplyContext | null; assignAgent: boolean; channelBinding?: string };
export class ManualTextDeliveryError extends Error {
  constructor(public code: string, public status: number, public delivery?: { intentId: string; state: string; canRetry: boolean }) { super(code); }
}
function deny(code: string, status: number): never { throw new ManualTextDeliveryError(code, status); }
const state = (row: ManualTextSendIntent) => ({ intentId: row.intentId, state: row.status, canRetry: row.status === "PREPARED" });

export function createManualTextDelivery(database: AuthorityDatabase, transport = sendMetaTextMessage,
  observe?: (scope: { companyId: string; channelId: string; conversationId: string; actorUserId: string; assignedUserId: string | null; intentId: string }) => void) {
  const { db } = database, storage = authorityStorage(database);
  async function access(tx: Prisma.TransactionClient, input: Input, row: ManualTextSendIntent) {
    if (row.companyId !== input.session.companyId || row.actorUserId !== input.session.id || row.channelId !== input.channelId ||
      input.conversationId && row.conversationId !== input.conversationId) deny("SEND_INTENT_CONFLICT", 409);
    const c = await tx.conversation.findFirst({ where: { id: row.conversationId!, contactId: row.contactId!, contact: { companyId: row.companyId } },
      include: { contact: true, channelRef: openCreditChannelRef } });
    if (!c || isOpenCreditConversation(c) || c.channelId && c.channelId !== row.channelId) deny("FORBIDDEN", 403);
    if (!canAccessConversation({ session: input.session, agentId: c.agentId })) deny("FORBIDDEN", 403);
    return c;
  }
  async function prepare(input: Input) {
    return storage.transaction(async tx => {
      const existing = await tx.manualTextSendIntent.findUnique({ where: { companyId_intentId: { companyId: input.session.companyId, intentId: input.intentId as string } } });
      let c = input.conversationId ? await tx.conversation.findFirst({ where: { id: input.conversationId, contact: { companyId: input.session.companyId } }, include: { contact: true } }) : null;
      if (input.conversationId && !c) deny("NOT_FOUND", 404);
      const destinationDigest = input.to ? digest(normalizeContactPhone(input.to)) : existing?.destinationDigest ?? digest(normalizeContactPhone(c?.contact.phone));
      const requestFingerprint = digest(JSON.stringify([input.session.id, input.channelId, input.conversationId ?? null,
        destinationDigest, input.body?.trim(), input.replyToMessageId ?? null]));
      if (existing) {
        await access(tx, input, existing);
        if (!input.reconcileOnly && existing.fingerprint !== requestFingerprint) deny("SEND_INTENT_CONFLICT", 409);
        return existing;
      }
      if (input.reconcileOnly) deny("SEND_INTENT_NOT_FOUND", 404);
      if (typeof input.body !== "string" || !input.body.trim() || input.body.length > 65536) deny("INVALID_REQUEST", 400);
      const channel = await tx.channel.findFirst({ where: { id: input.channelId, companyId: input.session.companyId, provider: "meta", type: "whatsapp" } });
      if (!channel) deny("CHANNEL_NOT_FOUND", 404);
      const intent = await tx.manualTextSendIntent.create({ data: { companyId: input.session.companyId, actorUserId: input.session.id,
        intentId: input.intentId as string, channelId: channel.id, fingerprint: requestFingerprint, destinationDigest, body: input.body.trim() } });
      if (!c) {
        const phone = normalizeContactPhone(input.to); if (!phone) deny("INVALID_REQUEST", 400);
        let contact = await findContactByNormalizedPhone(tx, { companyId: input.session.companyId, phone, source: "manual-text-prepare", allowBrazilianWhatsappAlternate: true });
        if (contact && (await readCltEnrollment(tx, { companyId: input.session.companyId, channelId: channel.id, contactId: contact.id }) ||
          await tx.chatbotSession.findFirst({ where: { companyId: input.session.companyId, channelId: channel.id, contactId: contact.id, runtimeActorId: { not: null } } }))) throw new CltPilotSendConflict();
        if (!contact) {
          const [origin, stage] = await Promise.all([tx.origin.findFirst({ where: { companyId: input.session.companyId }, orderBy: { name: "asc" } }),
            tx.pipelineStage.findFirst({ where: { companyId: input.session.companyId }, orderBy: { position: "asc" } })]);
          contact = await tx.contact.create({ data: { companyId: input.session.companyId, ownerId: input.session.id, name: phone, phone,
            normalizedPhone: getContactNormalizedPhone(phone), originId: origin?.id, stageId: stage?.id, temperature: "WARM" } });
        }
        c = await findOrCreateConversationForChannel({ db: tx, companyId: input.session.companyId, contactId: contact.id, channelId: channel.id,
          agentId: input.session.id, status: "OPEN", include: { contact: true } }) as NonNullable<typeof c>;
      }
      if (input.conversationId && input.to && normalizeContactPhone(input.to) !== normalizeContactPhone(c.contact.phone)) deny("INVALID_REQUEST", 400);
      if (c.channelId && c.channelId !== channel.id || !canAccessConversation({ session: input.session, agentId: c.agentId })) deny("FORBIDDEN", 403);
      let reply: OutboundReplyContext | null;
      try { reply = await resolveOutboundReplyContext({ replyToMessageId: input.replyToMessageId, companyId: input.session.companyId,
        conversationId: c.id, channelId: c.channelId, findSource: ({ messageId, companyId, conversationId, channelId }) => tx.message.findFirst({
          where: { id: messageId, conversationId, conversation: { channelId, contact: { companyId } } },
          include: { conversation: { include: { contact: true } } } }) }); }
      catch (error) {
        if (!(error instanceof InvalidMessageReplyError) || !input.replyToMessageId) throw error;
        reply = await resolveHistoricalReply(tx, input.session, { ...c, companyId: c.contact.companyId }, input.replyToMessageId);
      }
      return tx.manualTextSendIntent.update({ where: { id: intent.id }, data: { conversationId: c.id, contactId: c.contactId,
        replySnapshot: JSON.stringify({ reply, assignAgent: input.assignAgent !== false,
          ...(reply?.historical ? { channelBinding: channelBinding(channel) } : {}) } satisfies Snapshot) } });
    });
  }
  async function acknowledge(row: ManualTextSendIntent, token: string, providerMessageId: string) {
    const updated = await db.manualTextSendIntent.updateMany({ where: { id: row.id, companyId: row.companyId, dispatchToken: token,
      status: { in: ["DISPATCHING", "UNKNOWN", "ACCEPTED"] }, OR: [{ providerMessageId: null }, { providerMessageId }] },
      data: { status: "ACCEPTED", providerMessageId, lastErrorCode: null } });
    if (!updated.count) {
      const current = await db.manualTextSendIntent.findUniqueOrThrow({ where: { id: row.id } });
      if (current.status !== "COMPLETED" || current.providerMessageId !== providerMessageId) deny("MESSAGE_SEND_UNCERTAIN", 409);
    }
  }
  async function complete(row: ManualTextSendIntent, input: Input) {
    const native = await db.outboundOperation.findUnique({ where: { companyId_channelId_logicalKey: { companyId: row.companyId,
      channelId: row.channelId, logicalKey: "manual-text:" + row.id + ":" + row.attempts } } });
    if (native?.status === "DISPATCHING" && native.origin === "HUMAN" && native.actorUserId === row.actorUserId &&
      native.conversationId === row.conversationId && native.reservationToken && row.providerMessageId) {
      await createOutboundOperationService(database).finish({ companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId!,
        operationId: native.id, token: native.reservationToken, status: "SENT", providerMessageId: row.providerMessageId });
    }
    if (native?.status === "UNKNOWN") throw new ManualTextDeliveryError("MESSAGE_ACCEPTED_PENDING", 503, state(row));
    const result = await storage.transaction(async tx => {
      if (database.provider === "postgresql") await tx.$queryRaw`SELECT id FROM "ManualTextSendIntent" WHERE id=${row.id} FOR UPDATE`;
      else await tx.$executeRaw`UPDATE "ManualTextSendIntent" SET id=id WHERE id=${row.id}`;
      const current = await tx.manualTextSendIntent.findUniqueOrThrow({ where: { id: row.id } });
      const c = await access(tx, input, current);
      if (current.status !== "ACCEPTED" && current.status !== "COMPLETED") throw new ManualTextDeliveryError("MESSAGE_SEND_UNCERTAIN", 409, state(current));
      if (current.status === "ACCEPTED") {
        const snapshot = JSON.parse(current.replySnapshot!) as Snapshot;
        const reply = snapshot.reply;
        if (reply?.fields.replyToMessageId && !await tx.message.findFirst({ where: { id: reply.fields.replyToMessageId, conversation: { contactId: c.contactId, channelId: c.channelId, contact: { companyId: current.companyId }, OR: [{ id: c.id }, { status: "RESOLVED", createdAt: { lte: c.createdAt } }] } } })) reply.fields.replyToMessageId = null;
        const message = await tx.message.create({ data: { id: "manual-text:" + current.id, conversationId: c.id, direction: "outbound", senderType: "agent",
          type: "text", body: current.body, providerMessageId: current.providerMessageId, status: "sent",
          createdAt: current.dispatchStartedAt ?? current.createdAt, ...(reply?.fields ?? {}) } });
        await createActivity(tx, { contactId: c.contactId, userId: current.actorUserId, type: "MESSAGE_SENT", title: "Mensagem enviada", detail: current.body });
        const sentAt = current.dispatchStartedAt ?? current.createdAt;
        // A delayed reconciliation records history without rewinding newer attendance activity.
        if (!c.lastMessageAt || c.lastMessageAt <= sentAt) {
          await tx.conversation.updateMany({ where: { id: c.id, status: "PENDING" }, data: { status: "OPEN" } });
          await tx.conversation.update({ where: { id: c.id }, data: {
          ...(c.agentId || !snapshot.assignAgent || c.updatedAt > sentAt ? {} : { agent: { connect: { id: current.actorUserId } } }),
          lastMessageAt: sentAt,
          lastMessagePreview: current.body, contact: { update: { lastMessage: current.body } } } });
        }
        await tx.manualTextSendIntent.update({ where: { id: current.id }, data: { status: "COMPLETED", messageId: message.id, lastErrorCode: null } });
      }
      return tx.conversation.findUniqueOrThrow({ where: { id: c.id }, include: conversationResponseInclude(input.compactResponse) });
    });
    return { conversation: mapConversationResponse(result), delivery: { intentId: row.intentId, state: "COMPLETED", canRetry: false },
      meta: { accepted: true, providerMessageId: row.providerMessageId },
      ...(input.compactResponse ? { message: { id: "manual-text:" + row.id, conversationId: row.conversationId! } } : {}) };
  }
  return { async send(input: Input) {
    requireWriterMode();
    if (!validSendIntentId(input.intentId)) deny("SEND_INTENT_REQUIRED", 400);
    input = { ...input, intentId: input.intentId.toLowerCase() };
    if (!input.reconcileOnly && (typeof input.body !== "string" || !input.body.trim())) deny("INVALID_REQUEST", 400);
    if (input.replyToMessageId !== undefined && typeof input.replyToMessageId !== "string") deny("INVALID_REQUEST", 400);
    if (input.to !== undefined && typeof input.to !== "string" || input.conversationId !== undefined && typeof input.conversationId !== "string") deny("INVALID_REQUEST", 400);
    let row: ManualTextSendIntent;
    try { row = await prepare(input); }
    catch (error) {
      if (error instanceof ManualTextDeliveryError || error instanceof CltPilotSendConflict || error instanceof InvalidMessageReplyError) throw error;
      throw new ManualTextDeliveryError("MESSAGE_SEND_UNCERTAIN", 503,
        { intentId: input.intentId as string, state: "UNKNOWN", canRetry: false });
    }
    if ((row.status === "DISPATCHING" || row.status === "UNKNOWN") && row.dispatchToken) {
      const native = await db.outboundOperation.findUnique({ where: { companyId_channelId_logicalKey: { companyId: row.companyId,
        channelId: row.channelId, logicalKey: "manual-text:" + row.id + ":" + row.attempts } } });
      if (native?.status === "SENT" && native.origin === "HUMAN" && native.actorUserId === row.actorUserId &&
        native.conversationId === row.conversationId && native.providerMessageId) {
        await acknowledge(row, row.dispatchToken, native.providerMessageId);
        row = await db.manualTextSendIntent.findUniqueOrThrow({ where: { id: row.id } });
      }
    }
    if (row.status === "ACCEPTED" || row.status === "COMPLETED") {
      try { return await complete(row, input); }
      catch (error) { if (error instanceof ManualTextDeliveryError) throw error; throw new ManualTextDeliveryError("MESSAGE_ACCEPTED_PENDING", 503, state(row)); }
    }
    if (input.reconcileOnly || row.status !== "PREPARED") throw new ManualTextDeliveryError(
      row.status === "PREPARED" ? "MESSAGE_NOT_DISPATCHED" : "MESSAGE_SEND_UNCERTAIN", row.status === "PREPARED" ? 503 : 409, state(row));
    const token = randomUUID();
    const claim = await db.manualTextSendIntent.updateMany({ where: { id: row.id, companyId: row.companyId, status: "PREPARED" },
      data: { status: "DISPATCHING", dispatchToken: token, dispatchStartedAt: new Date(), attempts: { increment: 1 }, lastErrorCode: null } });
    if (!claim.count) throw new ManualTextDeliveryError("MESSAGE_SEND_UNCERTAIN", 409, { ...state(row), state: "DISPATCHING", canRetry: false });
    row = await db.manualTextSendIntent.findUniqueOrThrow({ where: { id: row.id } });
    let invoked = false, accepted: string | null = null;
    try {
      const c = await db.$transaction(tx => access(tx, input, row));
      const snapshot = row.replySnapshot ? JSON.parse(row.replySnapshot) as Snapshot : null;
      const reply = snapshot?.reply ?? null;
      const beforeAuthority = reply?.historical ? await db.conversationAuthority.findUnique({ where: { conversationId: row.conversationId! } }) : null;
      const channel = await db.channel.findFirstOrThrow({ where: { id: row.channelId, companyId: row.companyId, provider: "meta", type: "whatsapp" } });
      if (reply?.historical && (!snapshot?.channelBinding || snapshot.channelBinding !== channelBinding(channel))) deny("FORBIDDEN", 403);
      const accessToken = resolveChannelAccessToken(channel.accessToken, { channelId: channel.id });
      const destination = normalizeContactPhone(input.to ?? c.contact.phone);
      if (!channel.phoneNumberId || !accessToken || digest(destination) !== row.destinationDigest) throw Error("PRE_DISPATCH_CONFIGURATION_CHANGED");
      await withCltHumanSend(db, { companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId! }, row.actorUserId, async () => {
        observe?.({ companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId!, actorUserId: row.actorUserId,
          assignedUserId: c.agentId, intentId: row.intentId });
        const dispatch = async () => {
          invoked = true;
          return await transport({ phoneNumberId: channel.phoneNumberId!, accessToken, to: destination, body: row.body,
            contextMessageId: reply?.contextMessageId, signal: AbortSignal.timeout(MANUAL_TEXT_TIMEOUT_MS) });
        };
        let response: Awaited<ReturnType<typeof transport>>;
        if (reply?.historical) {
          const admitted = await db.$transaction(async tx => {
            if (database.provider === "postgresql") {
              await tx.$queryRaw`SELECT set_config('lock_timeout','1000ms',true),set_config('statement_timeout','2000ms',true)`;
              await tx.$queryRaw`SELECT c.id FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId" WHERE c.id=${row.conversationId} AND p."companyId"=${row.companyId} FOR UPDATE OF c`;
              await tx.$queryRaw`SELECT id FROM "User" WHERE id=${row.actorUserId} AND "companyId"=${row.companyId} FOR SHARE`;
              await tx.$queryRaw`SELECT id FROM "Contact" WHERE id=${row.contactId} AND "companyId"=${row.companyId} FOR SHARE`;
              await tx.$queryRaw`SELECT id FROM "Channel" WHERE id=${row.channelId} AND "companyId"=${row.companyId} FOR SHARE`;
              await tx.$queryRaw`SELECT id FROM "ConversationAuthority" WHERE "companyId"=${row.companyId} AND "channelId"=${row.channelId} AND "conversationId"=${row.conversationId} FOR UPDATE`;
              await tx.$queryRaw`SELECT m.id FROM "Message" m JOIN "Conversation" c ON c.id=m."conversationId" JOIN "Contact" p ON p.id=c."contactId" WHERE m.id=${reply.fields.replyToMessageId} AND p."companyId"=${row.companyId} FOR SHARE OF m,c`;
            } else await tx.$executeRaw`UPDATE "Conversation" SET id=id WHERE id=${row.conversationId}`;
            const current = await access(tx, input, row);
            const freshChannel = await tx.channel.findFirst({ where: { id: row.channelId, companyId: row.companyId, provider: "meta", type: "whatsapp" } });
            if (!freshChannel || freshChannel.phoneNumberId !== channel.phoneNumberId || freshChannel.wabaId !== channel.wabaId ||
              freshChannel.accessToken !== channel.accessToken || channelBinding(freshChannel) !== snapshot?.channelBinding || normalizeContactPhone(current.contact.phone) !== destination ||
              digest(normalizeContactPhone(current.contact.phone)) !== row.destinationDigest) deny("FORBIDDEN", 403);
            await requireCltHumanSend(tx, { companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId! }, row.actorUserId);
            const authority = await tx.conversationAuthority.findUnique({ where: { conversationId: row.conversationId! } });
            const native = await tx.outboundOperation.findUnique({ where: { companyId_channelId_logicalKey: { companyId: row.companyId,
              channelId: row.channelId, logicalKey: "manual-text:" + row.id + ":" + row.attempts } } });
            if (authority?.state === "CHATBOT" || native && (native.status !== "DISPATCHING" || native.origin !== "HUMAN" ||
              native.actorUserId !== row.actorUserId || native.authorityGeneration !== authority?.generation || authority?.state !== "HUMAN" || authority.ownerUserId !== row.actorUserId) ||
              !native && (beforeAuthority?.id !== authority?.id || beforeAuthority?.generation !== authority?.generation)) deny("FORBIDDEN", 403);
            if (!input.authorize || input.signal?.aborted || !await input.authorize(tx)) deny("FORBIDDEN", 403);
            const refreshed = await resolveHistoricalReply(tx, input.session, { ...current, companyId: current.contact.companyId }, reply.fields.replyToMessageId!);
            if (refreshed.contextMessageId !== reply.contextMessageId || input.signal?.aborted) deny("FORBIDDEN", 403);
            const pending = dispatch();
            void pending.catch(() => {});
            return { pending };
          }, { isolationLevel: "Serializable", maxWait: 2000, timeout: 5000 });
          response = await admitted.pending;
        } else response = await dispatch();
        accepted = readMetaMessageId(response);
        if (accepted) await acknowledge(row, token, accepted).catch(() => {});
        return response;
      }, { logicalKey: "manual-text:" + row.id + ":" + row.attempts });
      if (!accepted) throw Error("PROVIDER_ACCEPTANCE_UNKNOWN");
      await acknowledge(row, token, accepted);
      row = await db.manualTextSendIntent.findUniqueOrThrow({ where: { id: row.id } });
      return await complete(row, input);
    } catch (error) {
      if (accepted) {
        try { await acknowledge(row, token, accepted); return await complete({ ...row, providerMessageId: accepted, status: "ACCEPTED" }, input); } catch { /* durable receipt, if stored, is reconciled on replay */ }
        throw new ManualTextDeliveryError("MESSAGE_ACCEPTED_PENDING", 503, { ...state(row), state: "ACCEPTED", canRetry: false });
      }
      const reset = await db.manualTextSendIntent.updateMany({ where: { id: row.id, status: "DISPATCHING", dispatchToken: token },
        data: invoked ? { status: "UNKNOWN", lastErrorCode: "PROVIDER_RESULT_UNKNOWN" }
          : { status: "PREPARED", dispatchToken: null, dispatchStartedAt: null, lastErrorCode: "PRE_DISPATCH_FAILURE" } }).catch(() => null);
      if (!invoked && reset?.count !== 1) throw new ManualTextDeliveryError("MESSAGE_SEND_UNCERTAIN", 503,
        { ...state(row), state: "DISPATCHING", canRetry: false });
      if (!invoked && error instanceof CltPilotSendConflict) throw new ManualTextDeliveryError("CONFLICT", 409,
        { ...state(row), state: "PREPARED", canRetry: true });
      throw new ManualTextDeliveryError(invoked ? "MESSAGE_SEND_UNCERTAIN" : "MESSAGE_NOT_DISPATCHED", invoked ? 409 : 503,
        { ...state(row), state: invoked ? "UNKNOWN" : "PREPARED", canRetry: !invoked });
    }
  } };
}
