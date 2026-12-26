import { requireWriterMode } from "../../scripts/maintenance-mode.mjs";
import { createHash, randomUUID } from "node:crypto";
import { Prisma, type ManualMediaSendIntent } from "@prisma/client";
import type { SessionUser } from "./auth";
import { authorityStorage, type AuthorityDatabase } from "./conversation-authority-storage";
import { canAccessConversation } from "./permissions";
import { normalizeContactPhone } from "./contacts";
import { isOpenCreditConversation, openCreditChannelRef, resolveConversationChannelId } from "./conversation-channel.service";
import { requireCltHumanSend, withCltHumanSend } from "./chatbot-clt-outbound-policy";
import { resolveChannelAccessToken } from "./channel-secrets";
import { readMetaMessageId, sendMetaMediaMessage, uploadMetaMedia, type MetaMediaType } from "./meta-whatsapp";
import { allowedMediaTypes, maxMediaSize, normalizeMimeType, prepareMediaForMeta, resolveMetaMediaType } from "./whatsapp-media.service";
import { validSendIntentId } from "./manual-text-delivery";
import { InvalidMessageReplyError, resolveOutboundReplyContext, type OutboundReplyContext } from "./outbound-message-reply";
import { resolveHistoricalReply } from "./historical-conversation-access";
import { createActivity } from "./activities";
import { conversationResponseInclude, mapConversationResponse } from "./conversations";
import { createOutboundOperationService } from "./outbound-operation.service";
import { authenticateManualMediaStatus, manualMediaCallback, type ManualMediaStatusInput } from "./manual-media-receipt";
import { nextDeliveryStatus } from "./delivery-status-policy";
import { authorityFingerprint } from "./conversation-authority-contract";

export const MEDIA_UPLOAD_LEASE_MS = 180_000;
export const MEDIA_UPLOAD_REUSE_MS = 15 * 60_000; // Local conservative cache, not a claim of Meta validity.
export const MEDIA_DISPATCH_TIMEOUT_MS = 15_000;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
type Snapshot = { receiptProtocol?: 1; status: string; agentId: string | null; authority: { id: string; generation: string } | null; reply: OutboundReplyContext | null };
export type ManualMediaInput = { compactResponse?: boolean; session: SessionUser; conversationId: string; intentId: unknown;
  file?: { fileName: string; mimeType: string; bytes: Buffer; recordedAudio?: boolean };
  caption?: string; replyToMessageId?: string; reconcileOnly?: boolean; retryUpload?: boolean;
  signal?: AbortSignal; authorize?: (tx: Prisma.TransactionClient) => Promise<boolean> };
export type MediaDeliveryState = { intentId: string; state: string; canRetry: boolean; canRetryUpload: boolean; providerStatus?: string };
export class ManualMediaDeliveryError extends Error {
  constructor(readonly code: string, readonly status: number, readonly delivery?: MediaDeliveryState) { super(code); }
}
const deliveryState = (row: ManualMediaSendIntent): MediaDeliveryState => ({ intentId: row.intentId, state: row.status,
  canRetry: ["PREPARED", "UPLOADED"].includes(row.status),
  canRetryUpload: row.status === "UPLOADING" && !!row.uploadLeaseUntil && row.uploadLeaseUntil.getTime() <= Date.now() });
function deny(code: string, status = 409): never { throw new ManualMediaDeliveryError(code, status); }
const channelDigest = (channel: { id: string; phoneNumberId: string | null; wabaId: string | null }) => digest(JSON.stringify([channel.id, channel.phoneNumberId, channel.wabaId]));

/** Only this ledger owns manual-media retries. Binary data lives in request memory, never in the ledger. */
export type ManualMediaTransport = { prepare: typeof prepareMediaForMeta;
  upload: (input: Parameters<typeof uploadMetaMedia>[0]) => Promise<{ id: string }>;
  send: (input: Parameters<typeof sendMetaMediaMessage>[0]) => Promise<unknown> };
export function createManualMediaDelivery(database: AuthorityDatabase, transport: ManualMediaTransport = {
  prepare: prepareMediaForMeta, upload: uploadMetaMedia, send: sendMetaMediaMessage
}) {
  const { db } = database, storage = authorityStorage(database);
  const nativeKey = (row: ManualMediaSendIntent) => "manual-media:" + row.id + ":" + row.attempts;
  async function access(tx: Prisma.TransactionClient, input: ManualMediaInput, row: ManualMediaSendIntent) {
    if (row.companyId !== input.session.companyId || row.actorUserId !== input.session.id || row.conversationId !== input.conversationId) deny("MEDIA_INTENT_CONFLICT");
    const actor = await storage.actor(tx, row.companyId, row.actorUserId);
    const c = await tx.conversation.findFirst({ where: { id: row.conversationId, contactId: row.contactId,
      contact: { companyId: row.companyId, archivedAt: null } }, include: { contact: true, channelRef: openCreditChannelRef } });
    if (!c || isOpenCreditConversation(c) || resolveConversationChannelId(c) && resolveConversationChannelId(c) !== row.channelId) deny("FORBIDDEN", 403);
    if (!canAccessConversation({ session: actor as SessionUser, agentId: c.agentId })) deny("FORBIDDEN", 403);
    return c;
  }
  const fingerprint = (input: ManualMediaInput, destination: string, channel: string) => digest(JSON.stringify([
    input.session.id, input.conversationId, destination, channel, digest(input.file!.bytes), input.file!.bytes.length,
    input.file!.fileName, input.file!.mimeType, !!input.file!.recordedAudio, input.caption ?? "", input.replyToMessageId ?? null
  ]));
  async function prepare(input: ManualMediaInput) {
    return storage.transaction(async tx => {
      const existing = await tx.manualMediaSendIntent.findUnique({ where: { companyId_intentId: { companyId: input.session.companyId, intentId: input.intentId as string } } });
      if (existing) {
        await access(tx, input, existing);
        if (!input.reconcileOnly && existing.fingerprint !== fingerprint(input, existing.destinationDigest, existing.channelDigest)) deny("MEDIA_INTENT_CONFLICT");
        return existing;
      }
      if (input.reconcileOnly) deny("MEDIA_INTENT_NOT_FOUND", 404);
      const actor = await storage.actor(tx, input.session.companyId, input.session.id);
      const c = await tx.conversation.findFirst({ where: { id: input.conversationId, contact: { companyId: input.session.companyId, archivedAt: null } },
        include: { contact: true, channelRef: openCreditChannelRef } });
      if (!c) deny("NOT_FOUND", 404);
      if (isOpenCreditConversation(c) || !canAccessConversation({ session: actor as SessionUser, agentId: c.agentId })) deny("FORBIDDEN", 403);
      const resolvedChannelId = resolveConversationChannelId(c);
      const channels = await tx.channel.findMany({ where: { companyId: input.session.companyId, provider: "meta", type: "whatsapp",
        ...(resolvedChannelId ? { id: resolvedChannelId } : { status: { in: ["ACTIVE", "CONNECTED"] } }) }, take: 2 });
      if (channels.length !== 1 || !channels[0].phoneNumberId) deny("MEDIA_CHANNEL_UNAVAILABLE", 409);
      const channel = channels[0], destination = normalizeContactPhone(c.contact.phone);
      if (!destination) deny("INVALID_REQUEST", 400);
      await requireCltHumanSend(tx, { companyId: c.contact.companyId, channelId: channel.id, conversationId: c.id }, actor.id);
      const authority = await tx.conversationAuthority.findUnique({ where: { conversationId: c.id } });
      if (authority?.state === "CHATBOT") deny("CONFLICT");
      let reply: OutboundReplyContext | null;
      try { reply = await resolveOutboundReplyContext({ replyToMessageId: input.replyToMessageId, companyId: input.session.companyId,
        conversationId: c.id, channelId: c.channelId, findSource: ({ messageId, companyId, conversationId, channelId }) => tx.message.findFirst({
          where: { id: messageId, conversationId, conversation: { channelId, contact: { companyId } } }, include: { conversation: { include: { contact: true } } } }) }); }
      catch (error) {
        if (!(error instanceof InvalidMessageReplyError) || !input.replyToMessageId) throw error;
        reply = await resolveHistoricalReply(tx, actor as SessionUser, { ...c, companyId: c.contact.companyId }, input.replyToMessageId);
      }
      const snapshot: Snapshot = { receiptProtocol: 1, status: c.status, agentId: c.agentId, authority: authority ? { id: authority.id, generation: String(authority.generation) } : null, reply };
      const target = digest(destination), binding = channelDigest(channel);
      return tx.manualMediaSendIntent.create({ data: { companyId: input.session.companyId, actorUserId: actor.id, intentId: input.intentId as string,
        channelId: channel.id, conversationId: c.id, contactId: c.contactId, destinationDigest: target, channelDigest: binding,
        fingerprint: fingerprint(input, target, binding), contentDigest: digest(input.file!.bytes), byteSize: input.file!.bytes.length,
        fileName: input.file!.fileName, mimeType: input.file!.mimeType, recordedAudio: !!input.file!.recordedAudio,
        caption: input.caption ?? "", snapshot: JSON.stringify(snapshot) } });
    });
  }
  async function acknowledge(row: ManualMediaSendIntent, providerMessageId: string) {
    const ack = await db.manualMediaSendIntent.updateMany({ where: { id: row.id, companyId: row.companyId,
      dispatchToken: row.dispatchToken, status: { in: ["DISPATCHING", "UNKNOWN", "ACCEPTED"] },
      OR: [{ providerMessageId: null }, { providerMessageId }] }, data: { status: "ACCEPTED", providerMessageId } });
    if (!ack.count) {
      const current = await db.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } });
      if (current.status !== "COMPLETED" || current.providerMessageId !== providerMessageId) deny("MEDIA_SEND_UNCERTAIN");
    }
  }
  async function nativeReceipt(row: ManualMediaSendIntent) {
    return db.outboundOperation.findUnique({ where: { companyId_channelId_logicalKey: {
      companyId: row.companyId, channelId: row.channelId, logicalKey: nativeKey(row) } } });
  }
  async function operationalWitness(tx: Prisma.TransactionClient, row: ManualMediaSendIntent) {
    // A live, process-local capability, never reconstructed from a receipt or retry.
    // xmin also fences ABA changes (including writes that preserve updatedAt).
    if (database.provider === "postgresql") {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${row.actorUserId} AND "companyId"=${row.companyId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM "Contact" WHERE id=${row.contactId} AND "companyId"=${row.companyId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM "Channel" WHERE id=${row.channelId} AND "companyId"=${row.companyId} FOR SHARE`;
      const rows = await tx.$queryRaw<Array<{ conversation: string; actor: string; contact: Prisma.JsonValue; channel: Prisma.JsonValue }>>`
        SELECT c.xmin::text AS conversation, u.xmin::text AS actor,
          jsonb_build_array(p."companyId",p.phone,p."archivedAt") AS contact,
          jsonb_build_array(ch."companyId",ch.provider,ch.type,ch.status,ch."phoneNumberId",ch."wabaId",ch."accessToken") AS channel
        FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId"
        JOIN "User" u ON u.id=${row.actorUserId} AND u."companyId"=p."companyId"
        JOIN "Channel" ch ON ch.id=${row.channelId} AND ch."companyId"=p."companyId"
        WHERE c.id=${row.conversationId} AND p.id=${row.contactId} AND p."companyId"=${row.companyId}`;
      if (!rows[0]) return null;
      const authority = await tx.conversationAuthority.findUnique({ where: { conversationId: row.conversationId } });
      return digest(JSON.stringify([rows[0], authority?.id, authority?.generation.toString(), authority?.state, authority?.ownerUserId]));
    }
    const conversation = await tx.conversation.findUnique({ where: { id: row.conversationId }, select: {
      id: true, contactId: true, channelId: true, channel: true, agentId: true, status: true,
      aiMode: true, aiPaused: true, updatedAt: true, lastMessageAt: true
    } });
    const actor = await tx.user.findFirst({ where: { id: row.actorUserId, companyId: row.companyId },
      select: { id: true, companyId: true, role: true, passwordHash: true } });
    const contact = await tx.contact.findFirst({ where: { id: row.contactId, companyId: row.companyId },
      select: { companyId: true, phone: true, archivedAt: true } });
    const channel = await tx.channel.findFirst({ where: { id: row.channelId, companyId: row.companyId },
      select: { companyId: true, provider: true, type: true, status: true, phoneNumberId: true, wabaId: true, accessToken: true } });
    const authority = await tx.conversationAuthority.findUnique({ where: { conversationId: row.conversationId } });
    if (!conversation || !actor || !contact || !channel) return null;
    // SQLite's local-development adapter retains the existing timestamp fence;
    // PostgreSQL above additionally detects same-timestamp/ABA row replacements.
    return digest(JSON.stringify([conversation, actor, contact, channel,
      authority?.id, authority?.generation.toString(), authority?.state, authority?.ownerUserId]));
  }
  async function complete(row: ManualMediaSendIntent, input: ManualMediaInput | null, witness?: string | null) {
    const native = await nativeReceipt(row);
    if (native?.status === "DISPATCHING" && native.origin === "HUMAN" && native.actorUserId === row.actorUserId &&
      native.conversationId === row.conversationId && native.reservationToken && row.providerMessageId) {
      await createOutboundOperationService(database).finish({ companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId,
        operationId: native.id, token: native.reservationToken, status: "SENT", providerMessageId: row.providerMessageId });
    }
    if (native?.status === "UNKNOWN") throw new ManualMediaDeliveryError("MEDIA_ACCEPTED_PENDING", 503, deliveryState(row));
    const result = await storage.transaction(async tx => {
      // Same order as closure/transfer: Conversation -> Authority (when present) -> intent.
      if (database.provider === "postgresql") await tx.$queryRaw`SELECT c.id FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId" WHERE c.id=${row.conversationId} AND p."companyId"=${row.companyId} FOR UPDATE OF c`;
      if (witness && await tx.conversationAuthority.findFirst({ where: { conversationId: row.conversationId } })) {
        await storage.lock(tx, { companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId });
      }
      const live = !!(input && witness && !input.signal?.aborted && witness === await operationalWitness(tx, row) &&
        (!input.authorize || await input.authorize(tx)) && !input.signal?.aborted);
      if (database.provider === "postgresql") await tx.$queryRaw`SELECT id FROM "ManualMediaSendIntent" WHERE id=${row.id} FOR UPDATE`;
      else await tx.$executeRaw`UPDATE "ManualMediaSendIntent" SET id=id WHERE id=${row.id}`;
      const current = await tx.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } });
      // A verified late receipt records the original send; it does not impersonate a current operator.
      const c = input ? await access(tx, input, current) : await tx.conversation.findFirstOrThrow({ where: {
        id: current.conversationId, contactId: current.contactId, contact: { companyId: current.companyId }
      } });
      if (!["ACCEPTED", "COMPLETED"].includes(current.status)) deny("MEDIA_SEND_UNCERTAIN");
      if (current.status === "ACCEPTED") {
        const snapshot = JSON.parse(current.snapshot) as Snapshot, reply = snapshot.reply;
        if (reply?.fields.replyToMessageId && !await tx.message.findFirst({ where: { id: reply.fields.replyToMessageId, conversation: { contactId: c.contactId, channelId: c.channelId, contact: { companyId: current.companyId }, OR: [{ id: c.id }, { status: "RESOLVED", createdAt: { lte: c.createdAt } }] } } })) reply.fields.replyToMessageId = null;
        const labels: Record<string, string> = { audio: "Audio", image: "Imagem", video: "Video", document: "Arquivo" };
        const label = labels[current.mediaType!] ?? "Arquivo";
        const body = current.caption || `[${label}: ${current.preparedFileName}]`, sentAt = current.dispatchStartedAt!;
        const observed = current.lastErrorCode?.startsWith("META_RECEIPT_") ? current.lastErrorCode.slice(13).toLowerCase() : "sent";
        const message = await tx.message.create({ data: { id: "manual-media:" + current.id, conversationId: c.id,
          direction: "outbound", senderType: "agent", type: current.mediaType!, body, mediaId: current.mediaId,
          mimeType: current.preparedMimeType, fileName: current.preparedFileName, providerMessageId: current.providerMessageId,
          status: observed, ...(observed === "read" ? { readAt: new Date() } : {}), createdAt: sentAt, ...(reply?.fields ?? {}) } });
        await createActivity(tx, { contactId: c.contactId, userId: current.actorUserId, type: "MESSAGE_SENT", title: "Mensagem enviada", detail: body });
        await tx.manualMediaSendIntent.update({ where: { id: current.id }, data: { status: "COMPLETED", messageId: message.id, lastErrorCode: null } });
      }
      const message = await tx.message.findFirstOrThrow({ where: { id: "manual-media:" + current.id, conversationId: c.id }, select: { status: true, body: true, createdAt: true } });
      // History can win the race with HTTP. Only the original live capability may
      // apply legacy operational effects, even if the ledger is already completed.
      if (live && message.status !== "failed" && (!c.lastMessageAt || c.lastMessageAt <= message.createdAt)) {
        await tx.conversation.update({ where: { id: c.id }, data: {
          ...(c.status === "PENDING" ? { status: "OPEN" } : {}),
          ...(!c.agentId ? { agent: { connect: { id: current.actorUserId } } } : {}),
          lastMessageAt: message.createdAt, lastMessagePreview: message.body, contact: { update: { lastMessage: message.body } }
        } });
      }
      const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: c.id }, include: conversationResponseInclude(input === null ? true : input.compactResponse) });
      return { conversation, providerStatus: message.status };
    });
    return { conversation: mapConversationResponse(result.conversation), delivery: { ...deliveryState(row), state: "COMPLETED", canRetry: false, canRetryUpload: false, providerStatus: result.providerStatus },
      ...(input?.compactResponse ? { message: { id: "manual-media:" + row.id, conversationId: row.conversationId } } : {}) };
  }
  async function upload(row: ManualMediaSendIntent, input: ManualMediaInput) {
    if (row.status === "UPLOADED" && row.uploadedAt && Date.now() - row.uploadedAt.getTime() < MEDIA_UPLOAD_REUSE_MS) return row;
    const retrying = input.retryUpload && row.status === "UPLOADING" && row.uploadLeaseUntil && row.uploadLeaseUntil.getTime() <= Date.now();
    if (row.status !== "PREPARED" && row.status !== "UPLOADED" && !retrying) throw new ManualMediaDeliveryError("MEDIA_UPLOAD_PENDING", 409, deliveryState(row));
    const token = randomUUID();
    const claimed = await db.manualMediaSendIntent.updateMany({ where: { id: row.id, status: row.status,
      ...(retrying ? { uploadToken: row.uploadToken, uploadLeaseUntil: { lte: new Date() } } : {}) },
      data: { status: "UPLOADING", uploadToken: token, uploadLeaseUntil: new Date(Date.now() + MEDIA_UPLOAD_LEASE_MS), uploadAttempts: { increment: 1 } } });
    if (!claimed.count) throw new ManualMediaDeliveryError("MEDIA_UPLOAD_PENDING", 409,
      deliveryState(await db.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } })));
    let uploading = false;
    try {
      const prepared = await transport.prepare({ ...input.file!, recordedAudio: !!input.file!.recordedAudio });
      if (!allowedMediaTypes.has(prepared.mimeType) || !prepared.bytes.length || prepared.bytes.length > maxMediaSize) deny("INVALID_MEDIA", 400);
      const channel = await db.channel.findFirstOrThrow({ where: { id: row.channelId, companyId: row.companyId, provider: "meta", type: "whatsapp" } });
      const accessToken = resolveChannelAccessToken(channel.accessToken, { channelId: channel.id });
      if (!channel.phoneNumberId || !accessToken || channelDigest(channel) !== row.channelDigest) deny("MEDIA_BINDING_CHANGED");
      uploading = true;
      const uploaded = await transport.upload({ phoneNumberId: channel.phoneNumberId, accessToken,
        ...prepared, signal: AbortSignal.timeout(30_000) });
      if (!uploaded.id) throw Error("UPLOAD_NOT_CONFIRMED");
      const saved = await db.manualMediaSendIntent.updateMany({ where: { id: row.id, status: "UPLOADING", uploadToken: token }, data: {
        status: "UPLOADED", mediaId: uploaded.id, uploadedAt: new Date(), preparedFileName: prepared.fileName,
        preparedMimeType: prepared.mimeType, mediaType: resolveMetaMediaType(prepared.mimeType), uploadLeaseUntil: null, lastErrorCode: null } });
      if (!saved.count) deny("MEDIA_UPLOAD_PENDING");
      return await db.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } });
    } catch {
      // Upload cannot deliver a message. An explicit retry may leave an orphan upload, never duplicate a send.
      const reset = await db.manualMediaSendIntent.updateMany({ where: { id: row.id, status: "UPLOADING", uploadToken: token },
        data: { status: "PREPARED", uploadLeaseUntil: null, lastErrorCode: uploading ? "UPLOAD_RESULT_UNKNOWN" : "PREPARATION_FAILED" } }).catch(() => null);
      throw new ManualMediaDeliveryError(uploading ? "MEDIA_UPLOAD_UNCONFIRMED" : "MEDIA_PREPARATION_FAILED", 503,
        { ...deliveryState(row), state: reset?.count ? "PREPARED" : "UPLOADING", canRetry: !!reset?.count, canRetryUpload: false });
    }
  }
  return {
    async reconcileVerifiedStatus(input: ManualMediaStatusInput) {
      const evidence = await authenticateManualMediaStatus(db, input);
      if (!evidence) return false;
      const row = await storage.transaction(async tx => {
        const initial = await tx.manualMediaSendIntent.findFirst({ where: { id: evidence.intentRowId,
          companyId: evidence.companyId, channelId: evidence.channelId } });
        if (!initial) return null;
        if (database.provider === "postgresql") await tx.$queryRaw`SELECT c.id FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId" WHERE c.id=${initial.conversationId} AND p."companyId"=${initial.companyId} FOR UPDATE OF c`;
        let authority = await tx.conversationAuthority.findFirst({ where: { companyId: initial.companyId, channelId: initial.channelId, conversationId: initial.conversationId } });
        if (authority) authority = await storage.lock(tx, { companyId: initial.companyId, channelId: initial.channelId, conversationId: initial.conversationId });
        if (database.provider === "postgresql") await tx.$queryRaw`SELECT id FROM "ManualMediaSendIntent" WHERE id=${initial.id} FOR UPDATE`;
        else await tx.$executeRaw`UPDATE "ManualMediaSendIntent" SET id=id WHERE id=${initial.id}`;
        const current = await tx.manualMediaSendIntent.findUniqueOrThrow({ where: { id: initial.id } });
        const channel = await tx.channel.findFirst({ where: { id: current.channelId, companyId: current.companyId, provider: "meta", type: "whatsapp" } });
        if (!channel || channelDigest(channel) !== current.channelDigest || JSON.parse(current.snapshot).receiptProtocol !== 1 ||
          current.dispatchToken !== evidence.token || digest(normalizeContactPhone(evidence.recipientId)) !== current.destinationDigest ||
          !["DISPATCHING", "UNKNOWN", "ACCEPTED", "COMPLETED"].includes(current.status) ||
          current.providerMessageId && current.providerMessageId !== evidence.providerMessageId) return null;
        const native = await tx.outboundOperation.findUnique({ where: { companyId_channelId_logicalKey: {
          companyId: current.companyId, channelId: current.channelId, logicalKey: nativeKey(current) } } });
        if (native) {
          if (!authority || native.origin !== "HUMAN" || native.actorUserId !== current.actorUserId || native.conversationId !== current.conversationId ||
            native.providerMessageId && native.providerMessageId !== evidence.providerMessageId ||
            !["DISPATCHING", "UNKNOWN", "SENT"].includes(native.status)) return null;
          if (native.status !== "SENT") {
            const fingerprint = authorityFingerprint({ status: "SENT", providerMessageId: evidence.providerMessageId, token: native.reservationToken });
            if (native.status === "UNKNOWN") await tx.authorityEvent.create({ data: {
              companyId: current.companyId, channelId: current.channelId, conversationId: current.conversationId,
              authorityId: native.authorityId, actorUserId: current.actorUserId, operationId: native.id, kind: "RECONCILE_UNKNOWN",
              logicalKey: "manual-media:receipt:" + current.id, fingerprint, reason: "AUTHENTICATED_META_STATUS",
              fromState: authority.state, toState: authority.state, fromGeneration: authority.generation, toGeneration: authority.generation,
              fromOwnerUserId: authority.ownerUserId, toOwnerUserId: authority.ownerUserId
            } });
            // SENT is dispatch acceptance, not a claim of delivery. Do not change authority or generation.
            await tx.outboundOperation.update({ where: { id: native.id }, data: { status: "SENT", providerMessageId: evidence.providerMessageId,
              activeSlot: null, reservationToken: null, dispatchDeadline: null, resultFingerprint: fingerprint } });
          }
        }
        if (current.status === "COMPLETED") {
          if (!current.messageId) deny("MEDIA_SEND_UNCERTAIN");
          // The immutable ledger binds this exact message to the verified channel, including legacy conversations.
          const where = { id: current.messageId, conversationId: current.conversationId, direction: "outbound",
            providerMessageId: evidence.providerMessageId, conversation: { contact: { companyId: current.companyId } } };
          const message = await tx.message.findFirstOrThrow({ where, select: { status: true, readAt: true } });
          const status = nextDeliveryStatus(message.status, evidence.status, message.readAt);
          if (status !== message.status || evidence.status === "read" && !message.readAt) await tx.message.updateMany({
            where: { ...where, status: message.status, readAt: message.readAt },
            data: { status, ...(evidence.status === "read" && !message.readAt ? { readAt: new Date() } : {}) }
          });
          return current;
        }
        const previous = current.lastErrorCode?.startsWith("META_RECEIPT_") ? current.lastErrorCode.slice(13).toLowerCase() : "sent";
        const status = nextDeliveryStatus(previous, evidence.status, null);
        return tx.manualMediaSendIntent.update({ where: { id: current.id }, data: {
          status: "ACCEPTED", providerMessageId: evidence.providerMessageId, lastErrorCode: "META_RECEIPT_" + status.toUpperCase()
        } });
      });
      if (!row) return false;
      await complete(row, null);
      return true;
    },
    async send(input: ManualMediaInput) {
    requireWriterMode();
    if (!validSendIntentId(input.intentId)) deny("MEDIA_INTENT_REQUIRED", 400);
    if (typeof input.conversationId !== "string" || input.caption !== undefined && typeof input.caption !== "string") deny("INVALID_REQUEST", 400);
    input = { ...input, intentId: input.intentId.toLowerCase(), caption: input.caption?.trim() ?? "" };
    if (!input.reconcileOnly && (!input.file || !Buffer.isBuffer(input.file.bytes) || !input.file.bytes.length || input.file.bytes.length > maxMediaSize ||
      !allowedMediaTypes.has(normalizeMimeType(input.file.mimeType)) || input.file.fileName.length > 512 || input.file.mimeType.length > 128)) deny("INVALID_MEDIA", 400);
    if (input.caption!.length > 65536 || input.replyToMessageId !== undefined && typeof input.replyToMessageId !== "string") deny("INVALID_REQUEST", 400);
    let row = await prepare(input);
    if (["DISPATCHING", "UNKNOWN"].includes(row.status)) {
      const native = await nativeReceipt(row);
      if (native?.status === "SENT" && native.origin === "HUMAN" && native.actorUserId === row.actorUserId && native.conversationId === row.conversationId && native.providerMessageId) {
        await acknowledge(row, native.providerMessageId); row = await db.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } });
      }
    }
    if (["ACCEPTED", "COMPLETED"].includes(row.status)) {
      try { return await complete(row, input); }
      catch (error) { if (error instanceof ManualMediaDeliveryError) throw error; throw new ManualMediaDeliveryError("MEDIA_ACCEPTED_PENDING", 503, deliveryState(row)); }
    }
    if (input.reconcileOnly) throw new ManualMediaDeliveryError("MEDIA_NOT_COMPLETED", 409, deliveryState(row));
    if (["DISPATCHING", "UNKNOWN"].includes(row.status)) throw new ManualMediaDeliveryError("MEDIA_SEND_UNCERTAIN", 409, deliveryState(row));
    row = await upload(row, input);
    const token = randomUUID();
    const claimed = await db.manualMediaSendIntent.updateMany({ where: { id: row.id, status: "UPLOADED" }, data: {
      status: "DISPATCHING", dispatchToken: token, dispatchStartedAt: new Date(), attempts: { increment: 1 } } });
    if (!claimed.count) throw new ManualMediaDeliveryError("MEDIA_SEND_UNCERTAIN", 409,
      { ...deliveryState(await db.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } })), canRetry: false });
    row = await db.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } });
    let invoked = false, accepted: string | null = null, witness: string | null = null;
    try {
      await withCltHumanSend(db, { companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId }, row.actorUserId, async () => {
        // Never use the retrying storage.transaction helper around transport initiation.
        const dispatched = await db.$transaction(async tx => {
          if (database.provider === "postgresql") {
            await tx.$queryRaw`SELECT set_config('lock_timeout','1000ms',true),set_config('statement_timeout','2000ms',true)`;
            await tx.$queryRaw`SELECT c.id FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId" WHERE c.id=${row.conversationId} AND p."companyId"=${row.companyId} FOR UPDATE OF c`;
            await tx.$queryRaw`SELECT id FROM "User" WHERE id=${row.actorUserId} AND "companyId"=${row.companyId} FOR SHARE`;
            await tx.$queryRaw`SELECT id FROM "Contact" WHERE id=${row.contactId} AND "companyId"=${row.companyId} FOR SHARE`;
            await tx.$queryRaw`SELECT id FROM "Channel" WHERE id=${row.channelId} AND "companyId"=${row.companyId} FOR SHARE`;
          } else await tx.$executeRaw`UPDATE "Conversation" SET id=id WHERE id=${row.conversationId}`;
          const c = await access(tx, input, row), snapshot = JSON.parse(row.snapshot) as Snapshot;
          if (c.status === "RESOLVED" && snapshot.status !== "RESOLVED" || c.agentId !== snapshot.agentId || digest(normalizeContactPhone(c.contact.phone)) !== row.destinationDigest) deny("MEDIA_AUTHORIZATION_CHANGED");
          const channel = await tx.channel.findFirstOrThrow({ where: { id: row.channelId, companyId: row.companyId, provider: "meta", type: "whatsapp" } });
          if (channelDigest(channel) !== row.channelDigest || !channel.phoneNumberId) deny("MEDIA_BINDING_CHANGED");
          if (!resolveConversationChannelId(c) && await tx.channel.count({ where: { companyId: row.companyId, provider: "meta", type: "whatsapp", status: { in: ["ACTIVE", "CONNECTED"] } } }) !== 1) deny("MEDIA_BINDING_CHANGED");
          if (snapshot.reply?.historical && database.provider === "postgresql") await tx.$queryRaw`SELECT id FROM "ConversationAuthority" WHERE "companyId"=${row.companyId} AND "channelId"=${row.channelId} AND "conversationId"=${row.conversationId} FOR UPDATE`;
          await requireCltHumanSend(tx, { companyId: row.companyId, channelId: row.channelId, conversationId: row.conversationId }, row.actorUserId);
          const authority = await tx.conversationAuthority.findUnique({ where: { conversationId: row.conversationId } });
          const native = await tx.outboundOperation.findUnique({ where: { companyId_channelId_logicalKey: { companyId: row.companyId, channelId: row.channelId, logicalKey: nativeKey(row) } } });
          if (authority?.state === "CHATBOT" || native && (native.status !== "DISPATCHING" || native.authorityGeneration !== authority?.generation || authority?.state !== "HUMAN" || authority.ownerUserId !== row.actorUserId) ||
            !native && (snapshot.authority?.id !== authority?.id || snapshot.authority?.generation !== authority?.generation.toString())) deny("MEDIA_AUTHORIZATION_CHANGED");
          const accessToken = resolveChannelAccessToken(channel.accessToken, { channelId: channel.id });
          if (!accessToken) deny("MEDIA_BINDING_CHANGED");
          if (input.signal?.aborted || input.authorize && !await input.authorize(tx)) deny("FORBIDDEN", 403);
          if (snapshot.reply?.historical) {
            if (!input.authorize || !snapshot.reply.fields.replyToMessageId) deny("FORBIDDEN", 403);
            if (database.provider === "postgresql") await tx.$queryRaw`SELECT m.id FROM "Message" m JOIN "Conversation" c ON c.id=m."conversationId" JOIN "Contact" p ON p.id=c."contactId" WHERE m.id=${snapshot.reply.fields.replyToMessageId} AND p."companyId"=${row.companyId} FOR SHARE OF m,c`;
            const refreshed = await resolveHistoricalReply(tx, input.session, { ...c, companyId: c.contact.companyId }, snapshot.reply.fields.replyToMessageId);
            if (refreshed.contextMessageId !== snapshot.reply.contextMessageId) deny("FORBIDDEN", 403);
          }
          if (input.signal?.aborted) deny("FORBIDDEN", 403);
          const admittedWitness = await operationalWitness(tx, row);
          invoked = true;
          const pending = transport.send({ phoneNumberId: channel.phoneNumberId, accessToken, to: normalizeContactPhone(c.contact.phone),
            mediaId: row.mediaId!, mediaType: row.mediaType as MetaMediaType, fileName: row.preparedFileName!, caption: row.caption,
            contextMessageId: snapshot.reply?.contextMessageId,
            opaqueCallbackData: JSON.parse(row.snapshot).receiptProtocol === 1 ? manualMediaCallback(row.id, token) : undefined,
            // Browser cancellation still fences admission above, never receipt capture after initiation.
            signal: AbortSignal.timeout(MEDIA_DISPATCH_TIMEOUT_MS)
          }).then(async response => {
            const receipt = readMetaMessageId(response);
            if (receipt) {
              accepted = receipt;
              await acknowledge(row, receipt).catch(() => {});
              // Receipt capture/history survive loss of the initiating operator's UI/assignment.
              // The response below still uses access() before exposing any conversation metadata.
              await complete({ ...row, providerMessageId: receipt }, null).catch(() => {});
            }
            return response;
          });
          void pending.catch(() => {});
          return { pending, admittedWitness };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 2000, timeout: 5000 });
        // Never grant operational effects if the admission transaction rolled back.
        witness = dispatched.admittedWitness;
        const response = await dispatched.pending; accepted = readMetaMessageId(response);
        if (accepted) await acknowledge(row, accepted).catch(() => {});
        return response;
      }, { logicalKey: nativeKey(row), beforeAuthority: async tx => {
        // Fence stale media before the existing helper may adopt/resume native human authority.
        const c = await access(tx, input, row), snapshot = JSON.parse(row.snapshot) as Snapshot;
        const authority = await tx.conversationAuthority.findUnique({ where: { conversationId: row.conversationId } });
        if (c.status === "RESOLVED" && snapshot.status !== "RESOLVED" || c.agentId !== snapshot.agentId ||
          snapshot.authority?.id !== authority?.id || snapshot.authority?.generation !== authority?.generation.toString()) deny("MEDIA_AUTHORIZATION_CHANGED");
      } });
      if (!accepted) throw Error("PROVIDER_RESULT_UNKNOWN");
      await acknowledge(row, accepted);
      return await complete(await db.manualMediaSendIntent.findUniqueOrThrow({ where: { id: row.id } }), input, witness);
    } catch (error) {
      const persisted = await db.manualMediaSendIntent.findUnique({ where: { id: row.id } }).catch(() => null);
      if (persisted?.providerMessageId && ["ACCEPTED", "COMPLETED"].includes(persisted.status)) {
        try { return await complete(persisted, input, witness); } catch { /* Preserve the durable receipt for reconciliation. */ }
      }
      if (accepted) {
        try { await acknowledge(row, accepted); return await complete({ ...row, status: "ACCEPTED", providerMessageId: accepted }, input, witness); } catch { /* Never replay the transport. */ }
        throw new ManualMediaDeliveryError("MEDIA_ACCEPTED_PENDING", 503, { ...deliveryState(row), state: "ACCEPTED", canRetry: false });
      }
      const reset = await db.manualMediaSendIntent.updateMany({ where: { id: row.id, status: "DISPATCHING", dispatchToken: token }, data: {
        status: invoked ? "UNKNOWN" : "UPLOADED", lastErrorCode: invoked ? "PROVIDER_RESULT_UNKNOWN" : "PRE_DISPATCH_FAILURE" } }).catch(() => null);
      if (!invoked && error instanceof ManualMediaDeliveryError && reset?.count) throw new ManualMediaDeliveryError(error.code, error.status, { ...deliveryState(row), state: "UPLOADED", canRetry: true });
      throw new ManualMediaDeliveryError(invoked ? "MEDIA_SEND_UNCERTAIN" : "MEDIA_NOT_DISPATCHED", invoked ? 409 : 503,
        { ...deliveryState(row), state: invoked ? "UNKNOWN" : reset?.count ? "UPLOADED" : "DISPATCHING", canRetry: !invoked && !!reset?.count });
    }
  } };
}
