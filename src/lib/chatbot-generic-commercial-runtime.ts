import { isMaintenanceMode } from "../../scripts/maintenance-mode.mjs";
import type { ChatbotSession, Message, OutboundOperation } from "@prisma/client";
import { authorityStorage, type AuthorityDatabase, type AuthorityTx } from "./conversation-authority-storage";
import { resolveCommercialChatbotAdmission } from "./chatbot-generic-commercial-admission";
import { commercialAdapter, commercialHandoffKind, commercialOutboundOrigin, createCommercialChatbotSessionStore } from "./chatbot-generic-session-store";
import { authenticateCommercialMetaStatus, commercialMetaCallback, readCommercialMetaStatus } from "./chatbot-commercial-receipt";
import { buildChatbotMetaButtonPayload, buildChatbotMetaListPayload } from "./chatbot-meta-interactive-payload";
import { buildMetaTextMessagePayload, sendMetaChatbotMessage } from "./meta-whatsapp";
import { ChatbotError } from "./chatbot-definition";
import { resolveChannelAccessToken } from "./channel-secrets";
import { createMetaReplyCorrelation } from "./meta-reply-correlation.service";
import { ReplyEvidencePersistenceError } from "./meta-reply-ingestion";
import { normalizeContactPhone } from "./contacts";
import { readReplySnapshot } from "./meta-reply-snapshot";
import { lockCltCompanyGate } from "./chatbot-clt-company-control";
import type { maybeAutoAssignConversation } from "./lead-assignment";

const activeSession = { runtimeAdapter: commercialAdapter, status: "ACTIVE" };
const ignoredReply = new Set(["STALE_PROMPT_REPLY", "PROMPT_DELIVERY_REQUIRED", "PROMPT_CORRELATION_REQUIRED", "PROMPT_CORRELATION_MISMATCH",
  "SESSION_NOT_ELIGIBLE", "COMMERCIAL_TARGET_REVOKED", "INVALID_REPLY_EVIDENCE", "INVALID_EVENT", "INVALID_PROMPT_DELIVERY", "UNSUPPORTED_CHATBOT_REPLY", "AMBIGUOUS_REPLY"]);
const scopeFor = (session: ChatbotSession) => ({
  companyId: session.companyId, channelId: session.channelId, conversationId: session.conversationId, contactId: session.contactId,
  flowId: session.flowId, flowVersionId: session.flowVersionId, sessionId: session.id
});
type Handoff = (scope: Required<Parameters<typeof maybeAutoAssignConversation>[0]>) => Promise<unknown>;

export function createCommercialChatbotRuntime(database: AuthorityDatabase, transport = sendMetaChatbotMessage, onHandoff?: Handoff) {
  const { db } = database;
  const storage = authorityStorage(database);
  const store = createCommercialChatbotSessionStore(database);
  const correlation = createMetaReplyCorrelation(db, { provider: database.provider });

  async function ingestVerified(tx: AuthorityTx, message: Message) {
    if (isMaintenanceMode()) return false;
    if (database.provider !== "postgresql" || !message.metaReplySnapshot || message.metaReplyConflictSnapshot) return false;
    const snapshot = readReplySnapshot(message.metaReplySnapshot);
    const scope = { companyId: snapshot.companyId, channelId: snapshot.channelId, conversationId: snapshot.conversationId };
    const current = await tx.chatbotSession.findFirst({ where: { ...scope, ...activeSession, activeConversationId: scope.conversationId } });
    if (current) {
      if (["TEXT", "INTERACTIVE_LIST", "INTERACTIVE_BUTTON"].includes(snapshot.metadata.interactionType)) {
        try { await store.receiveCommercialInTransaction(tx, scopeFor(current), message.id); }
        catch (error) {
          if (error instanceof ChatbotError && error.code === "PREVIOUS_SEQUENCE_INCOMPLETE") throw new ReplyEvidencePersistenceError();
          if (!(error instanceof ChatbotError && ignoredReply.has(error.code))) throw error;
        }
      }
      return true;
    }

    if (snapshot.metadata.interactionType !== "TEMPLATE_BUTTON" || !snapshot.contextProviderMessageId || !snapshot.metadata.optionId) return false;
    if (!await lockCltCompanyGate(tx, database.provider, scope.companyId)) return false;
    const company = await tx.company.findUnique({ where: { id: scope.companyId }, select: {
      cltChatbotEnabled: true, genericChatbotCommercialEnabled: true
    } });
    if (!company?.cltChatbotEnabled || !company.genericChatbotCommercialEnabled) return false;
    const candidate = await tx.chatbotTriggerBinding.findFirst({ where: { companyId: scope.companyId, channelId: scope.channelId,
      state: "CONFIGURED", optionPayload: snapshot.metadata.optionId,
      campaign: { recipients: { some: { contactId: snapshot.contactId } } } }, select: { id: true } });
    if (!candidate) return false;
    const receipt = await correlation.processInTransaction(tx, { ...scope, messageId: message.id });
    if (!receipt || receipt.status !== "CONFIRMED") {
      const timestamp = Date.parse(snapshot.metadata.sourceTimestamp ?? "");
      if ((!receipt || ["SOURCE_NOT_FOUND", "NO_CAMPAIGN"].includes(receipt.reason)) &&
          Number.isFinite(timestamp) && Math.abs((await storage.now(tx)).getTime() - timestamp) < 60_000) {
        const send = await tx.outboundOperation.findFirst({ where: { ...scope, origin: "CAMPAIGN", status: "DISPATCHING" },
          select: { payload: true } });
        if (send && typeof JSON.parse(send.payload).content?.genericTemplateSnapshot === "string") {
          throw new ReplyEvidencePersistenceError();
        }
      }
      return true;
    }
    const eligibility = await resolveCommercialChatbotAdmission(tx, { message, correlationId: receipt.id, now: await storage.now(tx) });
    if (eligibility.outcome === "ELIGIBLE") await store.admitCommercialInTransaction(tx, eligibility);
    return eligibility.outcome !== "IGNORED";
  }

  async function dispatch(session: ChatbotSession) {
    const scope = scopeFor(session);
    const recovery = await store.recover(scope);
    if (recovery.status !== "ACTIVE") return;
    const reserved = await store.reserve(scope);
    if (!reserved) return;
    let permitted;
    try {
      permitted = await store.authorize(scope, reserved.operationId, reserved.token);
    } catch (error) {
      if (error instanceof ChatbotError && error.code === "COMMERCIAL_TARGET_REVOKED") {
        await store.close(scope, recovery.administrativeRevision);
        return;
      }
      throw error;
    }
    if (!permitted.target || !permitted.commercialExecutionAllowed) throw new ChatbotError("COMMERCIAL_PERMIT_REQUIRED");
    const target = permitted.target;
    const step = permitted.command.payload;
    const base = step.type === "BUTTONS" ? buildChatbotMetaButtonPayload(target.to, step) :
      step.type === "LIST" ? buildChatbotMetaListPayload(target.to, step) :
        buildMetaTextMessagePayload({ to: target.to, body: step.text });
    const payload = { ...base, biz_opaque_callback_data: commercialMetaCallback(permitted.operationId, permitted.token) };
    let outcome: Awaited<ReturnType<typeof sendMetaChatbotMessage>>;
    try {
      const token = resolveChannelAccessToken(target.accessToken, { channelId: target.channelId });
      outcome = token ? await transport({ phoneNumberId: target.phoneNumberId, accessToken: token, payload }) : { status: "FAILED" };
    } catch { outcome = { status: "UNKNOWN" }; }
    await store.finishCommercial(scope, permitted.operationId, permitted.token, outcome);
  }

  async function oldSession(op: OutboundOperation) {
    const { sessionId } = JSON.parse(op.payload) as { sessionId: string };
    return db.chatbotSession.findFirst({ where: { id: sessionId, runtimeAdapter: commercialAdapter,
      companyId: op.companyId, channelId: op.channelId, conversationId: op.conversationId } });
  }

  async function reconcileVerifiedStatus(input: Parameters<typeof authenticateCommercialMetaStatus>[1]) {
    if (database.provider !== "postgresql") return;
    const evidence = await authenticateCommercialMetaStatus(db, input);
    if (!evidence) return;
    const fact = readCommercialMetaStatus(evidence);
    const op = await db.outboundOperation.findFirst({ where: {
      id: fact.operationId, companyId: fact.companyId, channelId: fact.channelId, origin: commercialOutboundOrigin
    } });
    const receiptOnly = isMaintenanceMode();
    const terminal = receiptOnly && (op?.status === "SENT" && op.providerMessageId === fact.providerMessageId && fact.status !== "failed" ||
      op?.status === "FAILED" && fact.status === "failed");
    if (!op || (!terminal && (!["DISPATCHING", "UNKNOWN"].includes(op.status) || op.reservationToken !== fact.token)) ||
        JSON.parse(op.payload).destination !== normalizeContactPhone(fact.recipientId)) return;
    const session = await oldSession(op);
    if (!session) return;
    await store.finishCommercial(scopeFor(session), fact.operationId, fact.token,
      fact.status === "failed" ? { status: "FAILED" } : { status: "SENT", providerMessageId: fact.providerMessageId }, evidence, receiptOnly);
    return true;
  }

  async function drain(reportError: (error: unknown) => void = () => {}) {
    if (isMaintenanceMode()) return;
    if (database.provider !== "postgresql") return;
    try {
      const { revokeInvalidChatbotSessions } = await import("./chatbot-activation-revocation");
      await revokeInvalidChatbotSessions(database);
    } catch (error) { reportError(error); }
    const now = new Date();
    const operations = await db.outboundOperation.findMany({ where: { origin: commercialOutboundOrigin, status: "DISPATCHING",
      dispatchDeadline: { lte: now } }, orderBy: { dispatchDeadline: "asc" }, take: 20 });
    for (const op of operations) {
      try { const session = await oldSession(op); if (session) await store.recover(scopeFor(session)); }
      catch (error) { reportError(error); }
    }
    const sessions = await db.chatbotSession.findMany({ where: { ...activeSession, OR: [
      { expiresAt: { lte: now } }, { commercialBindingEvent: { binding: { state: "ARCHIVED" } } }, { channel: { company: { genericChatbotCommercialEnabled: false } } },
      { events: { some: { kind: "GENERIC_TURN_V1", status: "PROCESSING" } } }
    ] }, orderBy: { updatedAt: "asc" }, take: 20 });
    for (const session of sessions) {
      try { await dispatch(session); } catch (error) { reportError(error); }
    }
    const stopped = await db.chatbotSession.findMany({ where: { runtimeAdapter: commercialAdapter,
      status: { in: ["CLOSED", "EXPIRED"] }, conversation: { authority: { state: "CHATBOT" },
        chatbotSessions: { none: { status: "ACTIVE" } } } }, orderBy: { updatedAt: "desc" }, take: 20 });
    for (const session of stopped) {
      try { await store.recover(scopeFor(session)); } catch (error) { reportError(error); }
    }
    if (!onHandoff) return;
    const finalizations = await db.chatbotEvent.findMany({ where: { kind: commercialHandoffKind, status: "PENDING",
      session: { runtimeAdapter: commercialAdapter, status: "CLOSED", closureReason: "HUMAN_HANDOFF" } },
      select: { id: true, companyId: true, channelId: true, sessionId: true, session: { select: { conversationId: true } } },
      orderBy: { createdAt: "asc" }, take: 20 });
    for (const event of finalizations) {
      try {
        await onHandoff({ companyId: event.companyId, conversationId: event.session.conversationId,
          handoff: { eventId: event.id, channelId: event.channelId, sessionId: event.sessionId } });
      } catch (error) { reportError(error); }
    }
  }

  return { ingestVerified, reconcileVerifiedStatus, drain };
}
