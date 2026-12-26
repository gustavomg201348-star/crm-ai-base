import { randomUUID } from "node:crypto";
import { Prisma, type ChatbotEvent, type ChatbotSession, type ConversationAuthority, type OutboundOperation } from "@prisma/client";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { ChatbotError, validateChatbotDefinition } from "./chatbot-definition";
import { type EngineScope, type EngineState, type PromptDelivery } from "./chatbot-execution-engine";
import { IsolatedChatbotTurn, type Finalization, type OrderedChatbotCommand, type TurnInput } from "./chatbot-generic-execution-core";
import { chatbotSha256 } from "./chatbot-sha256";
import { readStoredCltCampaignTrigger } from "./chatbot-clt-campaign-binding-storage";
import { templateTriggerOptions } from "./chatbot-trigger-contract";
import { normalizeContactPhone } from "./contacts";
import { readCommercialMetaStatus, type CommercialMetaStatus } from "./chatbot-commercial-receipt";
import { authorityStorage, type AuthorityDatabase, type AuthorityTx } from "./conversation-authority-storage";
import { readReplySnapshot } from "./meta-reply-snapshot";
import { conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { lockCltCompanyGate } from "./chatbot-clt-company-control";
import type { resolveCommercialChatbotAdmission } from "./chatbot-generic-commercial-admission";
import type { AuthenticatedSandboxReceipt, SandboxReceiptVerifier } from "./chatbot-sandbox-receipt";
import { readActivationAuthorization, sessionActivationAllowed } from "./chatbot-activation-policy";

const sandboxAdapter = "GENERIC_ISOLATED_V1";
const sandboxOrigin = "CHATBOT_GENERIC";
const kind = "GENERIC_TURN_V1";
const leaseMs = 30_000;
export const commercialHandoffKind = "GENERIC_COMMERCIAL_HANDOFF_V1";
export const commercialOutboundOrigin = "CHATBOT_GENERIC_COMMERCIAL";
export const commercialAdapter = "GENERIC_COMMERCIAL_V1";
const providerMessageIdPattern = /^wamid\.[a-zA-Z0-9_+/=.:-]{1,240}$/;
const hash = (value: unknown) => chatbotSha256(canonicalChatbotValue(value));
const releaseKey = (sessionId: string, generation: bigint) => "generic-release:" + hash([sessionId, generation.toString()]);
type Start = Extract<TurnInput["inbound"], { kind: "START" }>;
type Reply = Omit<Extract<TurnInput["inbound"], { kind: "META_REPLY" }>, "delivery" | "unquotedInputEvidence">;
type Inbound = Start | Reply;
type Committed = { state: EngineState; delivery: PromptDelivery | null; deliveredAt: string | null };
type SessionCheckpoint = { wire: 1; generation: string; committed: Committed | null; sharedAuthority?: true; commercialActorUserId?: string };
type TurnRecord = {
  wire: 1; event: Inbound; sequenceId: string; pending: EngineState;
  keys: string[]; finalization: Finalization | null;
};

function requireState(value: unknown, code: string): asserts value {
  if (!value) throw new ChatbotError(code);
}
function scopeWhere(scope: EngineScope) {
  return { companyId: scope.companyId, channelId: scope.channelId, conversationId: scope.conversationId,
    contactId: scope.contactId, flowId: scope.flowId, flowVersionId: scope.flowVersionId, id: scope.sessionId };
}
function ledgerScope(scope: EngineScope) {
  return { companyId: scope.companyId, channelId: scope.channelId, conversationId: scope.conversationId };
}
function eventWhere(scope: EngineScope) {
  return { companyId: scope.companyId, channelId: scope.channelId, sessionId: scope.sessionId, kind };
}
function recordOf(event: ChatbotEvent): TurnRecord {
  const record = JSON.parse(event.payload) as TurnRecord;
  requireState(record.wire === 1 && Array.isArray(record.keys), "INVALID_STORED_TURN");
  return record;
}
export async function matchesCommercialHandoff(tx: AuthorityTx, event: ChatbotEvent, authority: ConversationAuthority) {
  const { companyId, channelId, sessionId } = event;
  const { conversationId, generation } = authority;
  if (authority.state !== "HUMAN_QUEUE" || authority.ownerUserId || hash(event.payload) !== event.fingerprint) return false;
  const session = await tx.chatbotSession.findFirst({ where: { id: sessionId, companyId, channelId, conversationId } });
  if (!session || !await sessionActivationAllowed(tx, "postgresql", session)) return false;
  const intent = JSON.parse(event.payload) as {
    conversationId: string; sequenceId: string; turnEventId: string; releaseEventId: string; generation: string;
  } | null;
  if (!intent || intent.conversationId !== conversationId || intent.generation !== generation.toString() ||
      !intent.turnEventId || !intent.releaseEventId || !intent.sequenceId) return false;
  const turn = await tx.chatbotEvent.findFirst({ where: { companyId, channelId, sessionId,
    id: intent.turnEventId, kind, status: "PROCESSED" } });
  if (!turn) return false;
  const record = recordOf(turn);
  return record.sequenceId === intent.sequenceId && record.finalization?.kind === "HANDOFF" &&
    Boolean(await tx.authorityEvent.findFirst({ where: { companyId, channelId, conversationId, authorityId: authority.id,
      id: intent.releaseEventId, logicalKey: releaseKey(sessionId, generation - BigInt(1)), kind: "TRANSITION", reason: "GENERIC_HANDOFF", fromState: "CHATBOT",
      toState: "HUMAN_QUEUE", toOwnerUserId: null, toGeneration: generation }, select: { id: true } }));
}
function checkpoint(session: ChatbotSession): SessionCheckpoint {
  const saved = session.runtimeState ? JSON.parse(session.runtimeState) as SessionCheckpoint : null;
  requireState(saved?.wire === 1 && typeof saved.generation === "string", "INVALID_SESSION_CHECKPOINT");
  return saved;
}
function snapshot(session: ChatbotSession) {
  return checkpoint(session).committed;
}

// Pull-based session and receipt store. Transport and scheduling remain outside this boundary.
function createChatbotSessionStore(database: AuthorityDatabase,
  shared?: { actorUserId: string; receipts: SandboxReceiptVerifier } | { commercial: true }) {
  const sandbox = shared && "receipts" in shared ? { ...shared } : undefined;
  const commercial = shared && "commercial" in shared;
  const adapter = commercial ? commercialAdapter : sandboxAdapter;
  const origin = commercial ? commercialOutboundOrigin : sandboxOrigin;
  const storage = authorityStorage(database);
  const authorityCore = conversationAuthorityTransactionCore(database);

  async function release(tx: AuthorityTx, scope: EngineScope, session: ChatbotSession, reason: string) {
    if (!shared) return;
    const row = await storage.lock(tx, ledgerScope(scope));
    if (row.state !== "CHATBOT" || row.generation.toString() !== checkpoint(session).generation) return;
    const actorUserId = commercial ? checkpoint(session).commercialActorUserId : sandbox?.actorUserId;
    requireState(actorUserId, "ACTOR_REQUIRED");
    const event = await authorityCore.transition({ ...ledgerScope(scope), actorUserId,
      expectedGeneration: row.generation, state: "HUMAN_QUEUE", reason,
      logicalKey: releaseKey(scope.sessionId, row.generation) })(tx);
    await tx.conversation.update({ where: { id: scope.conversationId }, data: { aiPaused: true } });
    return event;
  }

  async function locked(tx: AuthorityTx, scope: EngineScope) {
    for (const value of Object.values(scopeWhere(scope))) {
      requireState(typeof value === "string" && value.trim() && value.length <= 256, "INVALID_SCOPE");
    }
    const key = ledgerScope(scope);
    let enabled = true;
    let commercialAuthorizedAt: Date | null = null;
    if (commercial) {
      requireState(database.provider === "postgresql", "COMMERCIAL_PROVIDER_REQUIRED");
      const globalEnabled = await lockCltCompanyGate(tx, database.provider, scope.companyId);
      const company = await tx.company.findUnique({ where: { id: scope.companyId }, select: {
        genericChatbotCommercialEnabled: true, genericChatbotCommercialAuthorizedAt: true, genericChatbotCommercialAuthorizedByUserId: true
      } });
      const authorizedBy = company?.genericChatbotCommercialAuthorizedByUserId;
      enabled = globalEnabled && company?.genericChatbotCommercialEnabled === true && Boolean(authorizedBy &&
        await tx.user.findFirst({ where: { companyId: scope.companyId, id: authorizedBy, role: "ADMIN" }, select: { id: true } }));
      commercialAuthorizedAt = company?.genericChatbotCommercialAuthorizedAt ?? null;
      const session = await tx.chatbotSession.findFirst({ where: { ...scopeWhere(scope), runtimeAdapter: adapter } });
      if (session) enabled = enabled && await sessionActivationAllowed(tx, database.provider, session);
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Channel"
        WHERE id=${scope.channelId} AND "companyId"=${scope.companyId} AND provider='meta' FOR SHARE`);
    } else if (sandbox) {
      const actor = await storage.actor(tx, scope.companyId, sandbox.actorUserId, true);
      requireState(actor.role === "ADMIN", "FORBIDDEN");
      enabled = await lockCltCompanyGate(tx, database.provider, scope.companyId);
      if (database.provider === "postgresql") await tx.$queryRaw`SELECT id FROM "Channel"
        WHERE id=${scope.channelId} AND "companyId"=${scope.companyId} AND provider='sandbox' FOR SHARE`;
    }
    if (database.provider === "postgresql") {
      await tx.$queryRaw(Prisma.sql`SELECT c.id FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId"
        WHERE c.id=${scope.conversationId} AND p."companyId"=${scope.companyId}
        AND c."contactId"=${scope.contactId} AND c."channelId"=${scope.channelId} FOR UPDATE OF c`);
    }
    const conversation = await tx.conversation.findFirst({ where: {
      id: scope.conversationId, contactId: scope.contactId, channelId: scope.channelId,
      contact: { companyId: scope.companyId, archivedAt: null }, channelRef: { companyId: scope.companyId, provider: commercial ? "meta" : "sandbox", ...(commercial ? { type: "whatsapp" } : {}) }
    } });
    requireState(conversation, commercial ? "COMMERCIAL_SCOPE_REQUIRED" : "SANDBOX_SCOPE_REQUIRED");
    const authority = await storage.lock(tx, key);
    requireState(authority.contactId === scope.contactId, "INVALID_SCOPE");
    return { conversation, authority, enabled, commercialAuthorizedAt };
  }

  async function versionOf(tx: AuthorityTx, scope: EngineScope) {
    const row = await tx.chatbotFlowVersion.findFirst({ where: { id: scope.flowVersionId,
      companyId: scope.companyId, flowId: scope.flowId, status: "PUBLISHED", publishedAt: { not: null } } });
    requireState(row, "IMMUTABLE_VERSION_REQUIRED");
    const definition = validateChatbotDefinition(JSON.parse(row.definition));
    return { source: "IMMUTABLE_VERSION", companyId: row.companyId, flowId: row.flowId, id: row.id,
      status: "PUBLISHED", definition, fingerprint: hash(definition) } as const;
  }

  async function sessionOf(tx: AuthorityTx, scope: EngineScope) {
    const row = await tx.chatbotSession.findFirst({ where: { ...scopeWhere(scope), runtimeAdapter: adapter } });
    requireState(row && row.semanticRevision !== null, "GENERIC_SESSION_NOT_FOUND");
    requireState(Boolean(checkpoint(row).sharedAuthority) === Boolean(shared), "SESSION_PROTOCOL_MISMATCH");
    return row;
  }

  function active(session: ChatbotSession, gate: Awaited<ReturnType<typeof locked>>, now: Date) {
    return gate.enabled && (!commercial || session.commercialAuthorizedAt?.getTime() === gate.commercialAuthorizedAt?.getTime()) && session.status === "ACTIVE" && session.expiresAt > now && gate.authority.state === (shared ? "CHATBOT" : "HUMAN_QUEUE") &&
      gate.authority.generation.toString() === checkpoint(session).generation &&
      !gate.conversation.agentId && !gate.conversation.aiPaused && ["OPEN", "PENDING", "BOT"].includes(gate.conversation.status);
  }

  function plan(scope: EngineScope, version: Awaited<ReturnType<typeof versionOf>>, session: ChatbotSession, event: Inbound) {
    const saved = snapshot(session);
    let inbound: TurnInput["inbound"];
    if (event.kind === "META_REPLY") {
      requireState(saved?.delivery && saved.deliveredAt, "PROMPT_DELIVERY_REQUIRED");
      const metadata = readReplySnapshot(event.snapshot).metadata;
      requireState(metadata.sourceTimestamp && metadata.sourceTimestamp >= saved.deliveredAt, "STALE_PROMPT_REPLY");
      inbound = { ...event, delivery: saved.delivery,
        unquotedInputEvidence: { ...saved.delivery, deliveredAt: saved.deliveredAt } };
    } else inbound = event;
    let pending: EngineState | undefined;
    const turn = IsolatedChatbotTurn.prepare({ scope, version,
      from: saved ? { kind: "LEGACY_COMMITTED", state: saved.state } : { kind: "NEW" },
      expectedRevision: session.semanticRevision!, inbound }, state => { pending = state; });
    requireState(pending, "MISSING_PLANNER_STATE");
    return { turn, pending };
  }

  async function pendingOf(tx: AuthorityTx, scope: EngineScope) {
    return tx.chatbotEvent.findFirst({ where: { ...eventWhere(scope), status: "PROCESSING" } });
  }

  async function rowsFor(tx: AuthorityTx, scope: EngineScope, record: TurnRecord) {
    const rows = await tx.outboundOperation.findMany({ where: { ...ledgerScope(scope), origin, logicalKey: { in: record.keys } } });
    return record.keys.map((key, position) => {
      const row = rows.find(item => item.logicalKey === key);
      requireState(row, "COMMAND_LEDGER_MISSING");
      const envelope = JSON.parse(row.payload) as { sessionId: string; command: OrderedChatbotCommand };
      const command = envelope.command;
      requireState(envelope.sessionId === scope.sessionId && hash(row.payload) === row.fingerprint &&
        command?.sequenceId === record.sequenceId && command.idempotencyKey === key && command.position === position &&
        command.dependsOn === (record.keys[position - 1] ?? null) &&
        command.lastRequired === (position === record.keys.length - 1), "COMMAND_LEDGER_MISMATCH");
      return row;
    });
  }

  async function project(tx: AuthorityTx, scope: EngineScope, session: ChatbotSession, event: ChatbotEvent,
    record: TurnRecord, rows: OutboundOperation[]) {
    let { turn, pending } = plan(scope, await versionOf(tx, scope), session, record.event);
    const initial = turn.inspect();
    requireState(initial.sequenceId === record.sequenceId && hash(pending) === hash(record.pending) &&
      hash(initial.commands.map(command => command.idempotencyKey)) === hash(record.keys), "STORED_TURN_MISMATCH");
    for (const row of rows) {
      if (row.status === "SENT") {
        requireState(row.providerMessageId, "COMMAND_RECEIPT_MISSING");
        turn = turn.record({ sequenceId: record.sequenceId, idempotencyKey: row.logicalKey,
          status: "SENT", providerMessageId: row.providerMessageId });
      } else if (row.status === "FAILED" || row.status === "UNKNOWN") {
        turn = turn.record({ sequenceId: record.sequenceId, idempotencyKey: row.logicalKey, status: row.status });
        break;
      } else break;
    }
    const { committed, status } = turn.inspect();
    if (!committed) return status;
    const last = rows.at(-1);
    const previous = snapshot(session);
    const deliveredAt = committed.promptDelivery ?
      (last ? last.updatedAt.toISOString() : previous?.deliveredAt ?? null) : null;
    const next: Committed = { state: committed.state, delivery: committed.promptDelivery, deliveredAt };
    const now = await storage.now(tx);
    const terminal = committed.finalization !== null;
    const changed = await tx.chatbotSession.updateMany({ where: {
      ...scopeWhere(scope), runtimeAdapter: adapter, status: "ACTIVE", revision: session.revision,
      semanticRevision: session.semanticRevision, expiresAt: { gt: now }
    }, data: { runtimeState: canonicalChatbotValue({ ...checkpoint(session), committed: next }), semanticRevision: committed.state.revision,
      currentStepId: committed.state.stepId, lastPromptKey: committed.promptDelivery?.promptId ?? null,
      ...(terminal ? { status: "CLOSED", activeConversationId: null, endedAt: now, closureReason: committed.state.closureReason } : {}) } });
    requireState(changed.count === 1, "SESSION_CAS_CONFLICT");
    await tx.chatbotEvent.update({ where: { id: event.id }, data: { status: "PROCESSED", processedAt: now,
      payload: canonicalChatbotValue({ ...record, finalization: committed.finalization }) } });
    if (terminal) {
      const handoff = committed.finalization?.kind === "HANDOFF";
      const released = await release(tx, scope, session, handoff ? "GENERIC_HANDOFF" : "GENERIC_END");
      if (commercial && handoff && released) {
        const payload = canonicalChatbotValue({ conversationId: scope.conversationId, sequenceId: record.sequenceId,
          turnEventId: event.id, releaseEventId: released.id, generation: released.toGeneration.toString() });
        await tx.chatbotEvent.create({ data: { companyId: scope.companyId, channelId: scope.channelId, sessionId: scope.sessionId,
          kind: commercialHandoffKind, idempotencyKey: "generic:handoff:" + hash(scope.sessionId),
          fingerprint: hash(payload), payload, occurredAt: now } });
      }
    }
    return status;
  }

  async function end(tx: AuthorityTx, scope: EngineScope, session: ChatbotSession, now: Date, expire: boolean) {
    const changed = await tx.chatbotSession.updateMany({ where: { ...scopeWhere(scope), runtimeAdapter: adapter,
      status: "ACTIVE", revision: session.revision }, data: { status: expire ? "EXPIRED" : "CLOSED",
      closureReason: expire ? "EXPIRED" : "CANCELED", endedAt: now, activeConversationId: null, revision: { increment: 1 } } });
    requireState(changed.count === 1, "SESSION_CAS_CONFLICT");
    await tx.chatbotEvent.updateMany({ where: { ...eventWhere(scope), status: "PROCESSING" },
      data: { status: "DEAD", errorCode: expire ? "SESSION_EXPIRED" : "SESSION_CLOSED" } });
    const events = await tx.chatbotEvent.findMany({ where: eventWhere(scope), select: { payload: true } });
    const keys = events.flatMap(row => (JSON.parse(row.payload) as TurnRecord).keys);
    await tx.outboundOperation.updateMany({ where: { ...ledgerScope(scope), origin, logicalKey: { in: keys },
      status: { in: ["PREPARED", "RESERVED"] } }, data: { status: "CANCELED", activeSlot: null, reservationToken: null, leaseUntil: null } });
    await release(tx, scope, session, expire ? "GENERIC_EXPIRED" : "GENERIC_CLOSED");
  }

  async function commercialTarget(tx: AuthorityTx, scope: EngineScope, session: ChatbotSession) {
    if (!commercial || !session.commercialBindingEventId) return null;
    const evidence = await tx.chatbotTriggerBindingEvent.findFirst({ where: {
      id: session.commercialBindingEventId, companyId: scope.companyId, channelId: scope.channelId,
      campaignId: session.campaignId!, flowId: scope.flowId, flowVersionId: scope.flowVersionId
    }, include: { binding: true } });
    const binding = evidence?.binding;
    if (binding) await tx.$queryRaw(Prisma.sql`SELECT id FROM "ChatbotTriggerBinding"
      WHERE id=${binding.id} AND "companyId"=${scope.companyId} FOR SHARE`);
    if (!evidence || !binding || binding.state !== "CONFIGURED" || binding.revision !== evidence.nextRevision ||
        binding.flowVersionId !== scope.flowVersionId) return null;
    const [channel, contact, template, evidenceRow, handoff, prequalification] = await Promise.all([
      tx.channel.findFirst({ where: { id: scope.channelId, companyId: scope.companyId, provider: "meta", type: "whatsapp",
        wabaId: binding.wabaId, status: { in: ["ACTIVE", "CONNECTED"] } } }),
      tx.contact.findFirst({ where: { id: scope.contactId, companyId: scope.companyId, archivedAt: null }, select: { phone: true } }),
      tx.metaTemplate.findUnique({ where: { companyId_wabaId_name_language: { companyId: scope.companyId,
        wabaId: binding.wabaId, name: binding.templateName, language: binding.templateLanguage } } }),
      tx.conversationInboundEvent.findFirst({ where: { ...ledgerScope(scope), id: session.commercialInboundEventId!,
        provenanceKind: "META_WEBHOOK_HMAC_SHA256_VERIFIED", provenanceVersion: 1,
        message: { metaReplyConflictSnapshot: null } }, select: { messageId: true } }),
      tx.openCreditWhatsappHandoff.findFirst({ where: { companyId: scope.companyId, channelId: scope.channelId,
        metaConversationId: scope.conversationId, state: { in: ["PREPARED", "DISPATCHING", "SENT", "UNKNOWN"] } }, select: { id: true } }),
      tx.openCreditCltPrequalification.findFirst({ where: { ...ledgerScope(scope), state: { in: ["PENDING", "PROCESSING"] } }, select: { id: true } })
    ]);
    if (!channel?.phoneNumberId || !channel.accessToken || !contact || !template?.isActive ||
        template.metaStatus !== "APPROVED" || template.operationalStatus !== "READY" || !evidenceRow || handoff || prequalification) return null;
    try {
      if (templateTriggerOptions(template).fingerprint !== binding.templateFingerprint) return null;
    } catch { return null; }
    const correlation = await tx.chatbotReplyCorrelation.findFirst({ where: { ...ledgerScope(scope),
      inboundMessageId: evidenceRow.messageId, status: "CONFIRMED" }, select: { id: true } });
    if (!correlation || await readStoredCltCampaignTrigger(tx, { companyId: scope.companyId,
      channelId: scope.channelId, correlationId: correlation.id })) return null;
    const to = normalizeContactPhone(contact.phone);
    if (!/^[1-9][0-9]{7,14}$/.test(to)) return null;
    return { to, channelId: channel.id, phoneNumberId: channel.phoneNumberId, accessToken: channel.accessToken };
  }

  async function submitInTransaction(tx: AuthorityTx, scope: EngineScope, expectedRevision: number, event: Inbound) {
    const gate = await locked(tx, scope), session = await sessionOf(tx, scope), now = await storage.now(tx);
    const meta = event.kind === "META_REPLY" ? readReplySnapshot(event.snapshot) : null;
    const id = event.kind === "START" ? event.id : meta!.providerMessageId;
    const idempotencyKey = "generic:" + hash([scope.sessionId, id]);
    const fingerprint = hash(event);
    const existing = await tx.chatbotEvent.findFirst({ where: { ...eventWhere(scope), idempotencyKey } });
    if (existing) {
      requireState(existing.fingerprint === fingerprint, "EVENT_REPLAY_CONFLICT");
      return { sequenceId: recordOf(existing).sequenceId, duplicate: true };
    }
    requireState(active(session, gate, now), "SESSION_NOT_ELIGIBLE");
    requireState(session.semanticRevision === expectedRevision, "REVISION_CONFLICT");
    requireState(!await pendingOf(tx, scope), "PREVIOUS_SEQUENCE_INCOMPLETE");
    const target = commercial ? await commercialTarget(tx, scope, session) : null;
    requireState(!commercial || target, "COMMERCIAL_TARGET_REVOKED");
    const { turn, pending } = plan(scope, await versionOf(tx, scope), session, event);
    const progress = turn.inspect();
    requireState(!progress.duplicate, "EVENT_REPLAY_CONFLICT");
    const record: TurnRecord = { wire: 1, event, pending, sequenceId: progress.sequenceId,
      keys: progress.commands.map(command => command.idempotencyKey), finalization: null };
    const row = await tx.chatbotEvent.create({ data: { ...eventWhere(scope), idempotencyKey, fingerprint,
      sessionRevision: pending.revision, payload: canonicalChatbotValue(record),
      occurredAt: new Date(event.kind === "START" ? event.occurredAt : meta!.metadata.sourceTimestamp!), status: "PROCESSING" } });
    const rows = [];
    const destination = target?.to;
    for (const command of progress.commands) {
      const payload = canonicalChatbotValue({ eventId: row.id, sessionId: scope.sessionId, command, ...(destination ? { destination } : {}) });
      rows.push(await tx.outboundOperation.create({ data: { ...ledgerScope(scope), authorityId: gate.authority.id,
        authorityGeneration: gate.authority.generation, logicalKey: command.idempotencyKey, fingerprint: hash(payload), payload, origin } }));
    }
    if (!rows.length) await project(tx, scope, session, row, record, rows);
    return { sequenceId: progress.sequenceId, duplicate: false };
  }

  return {
    initialize(scope: EngineScope) {
      requireState(sandbox, "SHARED_AUTHORITY_REQUIRED");
      scope = { ...scope };
      for (const value of Object.values(scopeWhere(scope))) requireState(typeof value === "string" && value.trim(), "INVALID_SCOPE");
      return storage.transaction(async tx => {
        if (database.provider === "postgresql") {
          await tx.$queryRaw`SELECT id FROM "Channel" WHERE id=${scope.channelId} AND "companyId"=${scope.companyId} AND provider='sandbox' FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id=${scope.conversationId} AND "channelId"=${scope.channelId} AND "contactId"=${scope.contactId} FOR UPDATE`;
        }
        const conversation = await tx.conversation.findFirst({ where: { id: scope.conversationId, contactId: scope.contactId,
          channelId: scope.channelId, contact: { companyId: scope.companyId }, channelRef: { provider: "sandbox", companyId: scope.companyId } } });
        requireState(conversation && !conversation.agentId && ["OPEN", "PENDING", "BOT"].includes(conversation.status), "SESSION_NOT_ELIGIBLE");
        return authorityCore.initializeSandboxQueue({ ...ledgerScope(scope), actorUserId: sandbox.actorUserId,
          logicalKey: "generic-initialize:" + hash(scope.conversationId), reason: "GENERIC_SANDBOX_INITIALIZE" })(tx);
      });
    },
    create(scope: EngineScope, expiresAt: Date) {
      requireState(!commercial, "AUTHENTICATED_COMMERCIAL_ADMISSION_REQUIRED");
      scope = { ...scope };
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), now = await storage.now(tx);
        requireState(gate.enabled && expiresAt > now && gate.authority.state === "HUMAN_QUEUE" && !gate.conversation.agentId &&
          !gate.conversation.aiPaused && ["OPEN", "PENDING", "BOT"].includes(gate.conversation.status), "SESSION_NOT_ELIGIBLE");
        if (shared) requireState(!await tx.outboundOperation.findFirst({ where: { activeSlot: gate.authority.id } }), "AUTHORITY_BUSY");
        const version = await versionOf(tx, scope);
        const row = await tx.chatbotSession.create({ data: { ...scopeWhere(scope), runtimeAdapter: adapter,
          runtimeState: canonicalChatbotValue({ wire: 1, generation: gate.authority.generation.toString(), committed: null,
            ...(shared ? { sharedAuthority: true } : {}) }),
          semanticRevision: 0, activeConversationId: scope.conversationId, currentStepId: version.definition.entryStepId, expiresAt } });
        if (sandbox) {
          const admitted = await authorityCore.admitSandboxChatbot({ ...ledgerScope(scope), actorUserId: sandbox.actorUserId,
            expectedGeneration: gate.authority.generation, sessionId: scope.sessionId, reason: "GENERIC_ADMISSION",
            logicalKey: "generic-admit:" + hash(scope.sessionId) })(tx);
          await tx.chatbotSession.update({ where: { id: row.id }, data: {
            runtimeState: canonicalChatbotValue({ wire: 1, generation: admitted.toGeneration.toString(), committed: null, sharedAuthority: true }) } });
        }
        return { id: row.id, commercialExecutionAllowed: false as const };
      });
    },
    submit(scope: EngineScope, expectedRevision: number, event: Inbound) {
      requireState(!commercial, "AUTHENTICATED_COMMERCIAL_EVENT_REQUIRED");
      scope = { ...scope };
      return storage.transaction(tx => submitInTransaction(tx, scope, expectedRevision, event));
    },
    async admitCommercialInTransaction(tx: AuthorityTx,
      admission: Extract<Awaited<ReturnType<typeof resolveCommercialChatbotAdmission>>, { outcome: "ELIGIBLE" }>) {
      requireState(commercial && database.provider === "postgresql", "COMMERCIAL_PROVIDER_REQUIRED");
      const scope: EngineScope = { ...admission.scope, contactId: admission.contactId, flowId: admission.flowId,
        flowVersionId: admission.flowVersionId, sessionId: randomUUID() };
      const key = ledgerScope(scope);
      // Same company -> conversation -> authority lock order used by dispatch and takeover.
      await lockCltCompanyGate(tx, database.provider, scope.companyId);
      const approval = await tx.chatbotTriggerBindingEvent.findFirst({ where: {
        companyId: scope.companyId, id: admission.bindingEventId, flowId: scope.flowId } });
      requireState(approval && (await readActivationAuthorization(tx, database.provider, {
        companyId: scope.companyId, flowId: scope.flowId, bindingId: approval.bindingId,
        bindingEventId: approval.id }, admission.activationEventId)).allowed, "SESSION_NOT_ELIGIBLE");
      await storage.lockConversation(tx, scope.companyId, scope.conversationId);
      const intent = { ...key, actorUserId: admission.actorUserId, reason: "GENERIC_COMMERCIAL_ADMISSION",
        logicalKey: "generic:admit:" + hash(admission.inboundEventId) };
      if (!await tx.conversationAuthority.findFirst({ where: key })) {
        await authorityCore.initialize({ ...intent, logicalKey: intent.logicalKey + ":queue", state: "HUMAN_QUEUE" })(tx);
      }
      const gate = await locked(tx, scope);
      const now = await storage.now(tx);
      requireState(gate.enabled && gate.commercialAuthorizedAt?.getTime() === admission.authorizedAt.getTime() &&
        admission.expiresAt > now && !gate.conversation.agentId && !gate.conversation.aiPaused &&
        ["OPEN", "PENDING", "BOT"].includes(gate.conversation.status) &&
        ["HUMAN_QUEUE", "AI"].includes(gate.authority.state) && !gate.authority.ownerUserId &&
        !await tx.outboundOperation.findFirst({ where: { activeSlot: gate.authority.id } }), "SESSION_NOT_ELIGIBLE");
      let generation = gate.authority.generation;
      if (gate.authority.state === "AI") {
        const released = await authorityCore.transition({ ...intent, logicalKey: intent.logicalKey + ":ai",
          state: "HUMAN_QUEUE", expectedGeneration: generation })(tx);
        generation = released.toGeneration;
      }
      const version = await versionOf(tx, scope);
      const input = await tx.conversationInboundEvent.findFirst({ where: { id: admission.inboundEventId, ...key,
        contactId: scope.contactId, provenanceKind: "META_WEBHOOK_HMAC_SHA256_VERIFIED", provenanceVersion: 1 },
        include: { message: { select: { metaReplySnapshot: true, metaReplyConflictSnapshot: true } } } });
      requireState(input?.message.metaReplySnapshot && !input.message.metaReplyConflictSnapshot, "ADMISSION_EVIDENCE_MISSING");
      const timestamp = readReplySnapshot(input.message.metaReplySnapshot).metadata.sourceTimestamp;
      requireState(timestamp, "ADMISSION_EVIDENCE_MISSING");
      const initial: SessionCheckpoint = { wire: 1, generation: generation.toString(), committed: null,
        sharedAuthority: true, commercialActorUserId: admission.actorUserId };
      await tx.chatbotSession.create({ data: { ...scopeWhere(scope), runtimeAdapter: adapter,
        activeConversationId: scope.conversationId, semanticRevision: 0, currentStepId: version.definition.entryStepId,
        runtimeState: canonicalChatbotValue(initial), expiresAt: admission.expiresAt, campaignId: admission.campaignId,
        campaignRecipientId: admission.campaignRecipientId, commercialBindingEventId: admission.bindingEventId,
        commercialInboundEventId: admission.inboundEventId, commercialAuthorizedAt: admission.authorizedAt,
        commercialActivationEventId: admission.activationEventId } });
      const admitted = await authorityCore.admitCommercialChatbot({ ...intent, expectedGeneration: generation, sessionId: scope.sessionId })(tx);
      await tx.chatbotSession.update({ where: { id: scope.sessionId },
        data: { runtimeState: canonicalChatbotValue({ ...initial, generation: admitted.toGeneration.toString() }) } });
      await submitInTransaction(tx, scope, 0, { kind: "START", id: admission.inboundEventId, occurredAt: timestamp });
      return scope;
    },
    async receiveCommercialInTransaction(tx: AuthorityTx, scope: EngineScope, messageId: string) {
      requireState(commercial, "COMMERCIAL_PROVIDER_REQUIRED");
      const input = await tx.conversationInboundEvent.findFirst({ where: { ...ledgerScope(scope), messageId,
        contactId: scope.contactId, provenanceKind: "META_WEBHOOK_HMAC_SHA256_VERIFIED", provenanceVersion: 1 },
        include: { message: { select: { metaReplySnapshot: true, metaReplyConflictSnapshot: true, body: true, type: true } } } });
      if (!input?.message.metaReplySnapshot || input.message.metaReplyConflictSnapshot) return;
      const session = await sessionOf(tx, scope);
      const timestamp = readReplySnapshot(input.message.metaReplySnapshot).metadata.sourceTimestamp;
      if (!timestamp || Date.parse(timestamp) > (await storage.now(tx)).getTime() + 30_000) return;
      const gate = await locked(tx, scope);
      if (active(session, gate, await storage.now(tx)) && !await commercialTarget(tx, scope, session)) {
        await end(tx, scope, session, await storage.now(tx), false);
        return;
      }
      const result = await submitInTransaction(tx, scope, session.semanticRevision!, {
        kind: "META_REPLY", snapshot: input.message.metaReplySnapshot, body: input.message.body, messageType: input.message.type
      });
      if (!result.duplicate) await tx.chatbotSession.updateMany({ where: { ...scopeWhere(scope), status: "ACTIVE",
        expiresAt: { lt: new Date(Date.parse(timestamp) + 86_400_000) } }, data: { expiresAt: new Date(Date.parse(timestamp) + 86_400_000) } });
    },
    reserve(scope: EngineScope) {
      requireState(shared, "SHARED_AUTHORITY_REQUIRED");
      scope = { ...scope };
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), session = await sessionOf(tx, scope), now = await storage.now(tx);
        requireState(active(session, gate, now), "SESSION_NOT_ELIGIBLE");
        await versionOf(tx, scope);
        const event = await pendingOf(tx, scope);
        if (!event) return null;
        const next = (await rowsFor(tx, scope, recordOf(event))).find(row => row.status !== "SENT");
        if (!next || next.status !== "PREPARED" || next.authorityGeneration !== gate.authority.generation ||
          await tx.outboundOperation.findFirst({ where: { activeSlot: gate.authority.id } })) return null;
        const reservedAt = await storage.now(tx);
        requireState(active(session, gate, reservedAt), "SESSION_NOT_ELIGIBLE");
        const token = randomUUID();
        await tx.outboundOperation.update({ where: { id: next.id }, data: { status: "RESERVED", activeSlot: gate.authority.id,
          reservationToken: token, leaseUntil: new Date(reservedAt.getTime() + leaseMs) } });
        return { operationId: next.id, token, commercialExecutionAllowed: false as const };
      });
    },
    authorize(scope: EngineScope, operationId: string, token: string) {
      requireState(shared, "SHARED_AUTHORITY_REQUIRED");
      scope = { ...scope };
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), session = await sessionOf(tx, scope), now = await storage.now(tx);
        requireState(active(session, gate, now), "SESSION_NOT_ELIGIBLE");
        await versionOf(tx, scope);
        const event = await pendingOf(tx, scope);
        requireState(event, "COMMAND_SEQUENCE_MISSING");
        const next = (await rowsFor(tx, scope, recordOf(event))).find(row => row.status !== "SENT");
        const target = commercial ? await commercialTarget(tx, scope, session) : null;
        requireState(!commercial || target && next && JSON.parse(next.payload).destination === target.to, "COMMERCIAL_TARGET_REVOKED");
        const authorizedAt = await storage.now(tx);
        requireState(next && next.id === operationId && next.status === "RESERVED" && next.activeSlot === gate.authority.id &&
          next.reservationToken === token && next.leaseUntil && next.leaseUntil > authorizedAt && active(session, gate, authorizedAt) &&
          next.authorityGeneration === gate.authority.generation, "COMMAND_AUTHORIZATION_DENIED");
        await tx.outboundOperation.update({ where: { id: next.id }, data: { status: "DISPATCHING", leaseUntil: null,
          dispatchDeadline: new Date(authorizedAt.getTime() + leaseMs), updatedAt: authorizedAt } });
        return { operationId: next.id, command: (JSON.parse(next.payload) as { command: OrderedChatbotCommand }).command,
          token, payloadFingerprint: next.fingerprint, generation: next.authorityGeneration.toString(),
          authorizedAt: authorizedAt.toISOString(), commercialExecutionAllowed: Boolean(commercial), target };
      });
    },
    finishCommercial(scope: EngineScope, operationId: string, token: string, result: {
      status: "SENT" | "FAILED" | "UNKNOWN"; providerMessageId?: string
    }, evidence?: CommercialMetaStatus, receiptOnly = false) {
      requireState(commercial && (result.status === "SENT" ? providerMessageIdPattern.test(result.providerMessageId ?? "") :
        result.providerMessageId === undefined), "COMMERCIAL_RECEIPT_REQUIRED");
      scope = { ...scope };
      const observed = evidence ? readCommercialMetaStatus(evidence) : null;
      requireState(!observed || (observed.companyId === scope.companyId && observed.channelId === scope.channelId &&
        observed.operationId === operationId && observed.token === token &&
        (observed.status === "failed" ? result.status === "FAILED" : result.status === "SENT" && result.providerMessageId === observed.providerMessageId)),
        "RECEIPT_SCOPE_MISMATCH");
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), session = await sessionOf(tx, scope), now = await storage.now(tx);
        const row = await tx.outboundOperation.findFirst({ where: { ...ledgerScope(scope), origin, id: operationId } });
        requireState(row, "OPERATION_NOT_FOUND");
        const envelope = JSON.parse(row.payload) as { sessionId: string; command: OrderedChatbotCommand; destination?: string };
        requireState(envelope.sessionId === scope.sessionId && hash(row.payload) === row.fingerprint, "RECEIPT_SCOPE_MISMATCH");
        requireState(!observed || normalizeContactPhone(observed.recipientId) === envelope.destination, "RECEIPT_DESTINATION_MISMATCH");
        if (row.status === "SENT" || row.status === "FAILED") {
          requireState((row.status === "SENT" && row.providerMessageId === result.providerMessageId) ||
            (row.status === "FAILED" && result.status === "FAILED" &&
              (!receiptOnly || row.resultFingerprint === hash([token, "FAILED", null, observed?.status]))), "RECEIPT_BINDING_MISMATCH");
          return row.status;
        }
        requireState(row.reservationToken === token && (row.status === "DISPATCHING" ||
          (row.status === "UNKNOWN" && observed?.status)), "RECEIPT_BINDING_MISMATCH");
        const status = !observed?.status && (!row.dispatchDeadline || row.dispatchDeadline <= now) ? "UNKNOWN" : result.status;
        const messageId = status === "SENT" ? result.providerMessageId! : null;
        const receiptFingerprint = hash([token, status, messageId, observed?.status ?? "acceptance"]);
        if (row.status === "UNKNOWN") {
          const actorUserId = checkpoint(session).commercialActorUserId;
          requireState(observed && actorUserId, "RECONCILIATION_EVIDENCE_REQUIRED");
          await tx.authorityEvent.create({ data: { ...ledgerScope(scope), authorityId: gate.authority.id,
            actorUserId, kind: "RECONCILE_UNKNOWN", operationId: row.id,
            logicalKey: "generic:commercial-status:" + hash([row.id, observed.providerMessageId]),
            fingerprint: receiptFingerprint, fromState: gate.authority.state, toState: gate.authority.state,
            fromGeneration: gate.authority.generation, toGeneration: gate.authority.generation,
            fromOwnerUserId: gate.authority.ownerUserId, toOwnerUserId: gate.authority.ownerUserId,
            reason: "AUTHENTICATED_META_STATUS" } });
        }
        const messageStatus = observed?.status === "read" || observed?.status === "delivered" ? observed?.status : "sent";
        await tx.outboundOperation.update({ where: { id: row.id }, data: {
          status, providerMessageId: messageId, dispatchDeadline: null, updatedAt: now,
          resultFingerprint: receiptFingerprint,
          ...(status === "UNKNOWN" ? {} : { activeSlot: null, reservationToken: null })
        } });
        if (messageId) await tx.message.create({ data: {
          conversationId: scope.conversationId, direction: "outbound", senderType: "automation",
          type: ["LIST", "BUTTONS"].includes(envelope.command.payload.type) ? "interactive" : "text",
          status: messageStatus, providerMessageId: messageId, body: envelope.command.payload.text, createdAt: now,
          ...(messageStatus === "read" ? { readAt: now } : {})
        } });
        const event = !receiptOnly && active(session, gate, now) ? await pendingOf(tx, scope) : null;
        if (event) {
          const record = recordOf(event);
          requireState(record.keys.includes(row.logicalKey), "COMMAND_SEQUENCE_MISMATCH");
          if (status === "FAILED" || !await commercialTarget(tx, scope, session)) await end(tx, scope, session, now, false);
          else await project(tx, scope, session, event, record, await rowsFor(tx, scope, record));
        }
        return status;
      });
    },
    finish(scope: EngineScope, capability: AuthenticatedSandboxReceipt,
      reconciliation?: { idempotencyKey: string; executorTerminated: true }) {
      requireState(sandbox, "AUTHENTICATED_DISPATCH_REQUIRED");
      scope = { ...scope };
      const { value: receipt, digest } = sandbox.receipts.read(capability);
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), session = await sessionOf(tx, scope), now = await storage.now(tx);
        const row = await tx.outboundOperation.findFirst({ where: { ...ledgerScope(scope), origin, id: receipt.operationId } });
        requireState(row, "OPERATION_NOT_FOUND");
        const envelope = JSON.parse(row.payload) as { sessionId: string; command: OrderedChatbotCommand };
        requireState(receipt.companyId === scope.companyId && receipt.channelId === scope.channelId &&
          receipt.conversationId === scope.conversationId && receipt.sessionId === scope.sessionId && envelope.sessionId === scope.sessionId &&
          receipt.logicalKey === row.logicalKey && receipt.sequenceId === envelope.command.sequenceId &&
          receipt.payloadFingerprint === row.fingerprint && receipt.generation === row.authorityGeneration.toString(), "RECEIPT_SCOPE_MISMATCH");
        if (row.resultFingerprint === digest) return row.status;
        requireState(receipt.token === row.reservationToken && Date.parse(receipt.observedAt) >= row.createdAt.getTime() &&
          Date.parse(receipt.observedAt) <= now.getTime(), "RECEIPT_BINDING_MISMATCH");
        if (reconciliation) {
          requireState(row.status === "UNKNOWN" && reconciliation.executorTerminated === true &&
            typeof reconciliation.idempotencyKey === "string" && reconciliation.idempotencyKey.trim() &&
            reconciliation.idempotencyKey.length <= 128, "RECONCILIATION_EVIDENCE_REQUIRED");
          await tx.authorityEvent.create({ data: { ...ledgerScope(scope), authorityId: gate.authority.id,
            actorUserId: sandbox.actorUserId, kind: "RECONCILE_UNKNOWN", operationId: row.id,
            logicalKey: "generic-evidence:" + hash([scope.sessionId, reconciliation.idempotencyKey]), fingerprint: digest,
            fromState: gate.authority.state, toState: gate.authority.state, fromGeneration: gate.authority.generation,
            toGeneration: gate.authority.generation, fromOwnerUserId: gate.authority.ownerUserId,
            toOwnerUserId: gate.authority.ownerUserId, reason: "AUTHENTICATED_SANDBOX_EVIDENCE" } });
        } else requireState(row.status === "DISPATCHING" && row.dispatchDeadline && row.dispatchDeadline > now, "COMMAND_LEASE_EXPIRED");
        await tx.outboundOperation.update({ where: { id: row.id }, data: { status: receipt.status,
          providerMessageId: receipt.providerMessageId, resultFingerprint: digest, dispatchDeadline: null,
          activeSlot: null, reservationToken: null, updatedAt: now } });
        if (active(session, gate, now)) {
          const event = await pendingOf(tx, scope);
          if (event) {
            const record = recordOf(event);
            requireState(record.keys.includes(row.logicalKey), "COMMAND_SEQUENCE_MISMATCH");
            await project(tx, scope, session, event, record, await rowsFor(tx, scope, record));
          }
        }
        return receipt.status;
      });
    },
    claimSynthetic(scope: EngineScope) {
      requireState(!shared, "AUTHENTICATED_DISPATCH_REQUIRED");
      scope = { ...scope };
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), session = await sessionOf(tx, scope), now = await storage.now(tx);
        if (!active(session, gate, now)) return null;
        const event = await pendingOf(tx, scope);
        if (!event) return null;
        const rows = await rowsFor(tx, scope, recordOf(event));
        const next = rows.find(row => row.status !== "SENT");
        if (!next || next.status !== "PREPARED" || next.authorityGeneration !== gate.authority.generation ||
            await tx.outboundOperation.findFirst({ where: { activeSlot: gate.authority.id }, select: { id: true } })) return null;
        const token = randomUUID(), deadline = new Date(now.getTime() + leaseMs);
        const reserved = await tx.outboundOperation.updateMany({ where: { id: next.id, origin, status: "PREPARED" },
          data: { status: "RESERVED", activeSlot: gate.authority.id, reservationToken: token, leaseUntil: deadline } });
        requireState(reserved.count === 1, "COMMAND_CAS_CONFLICT");
        await tx.outboundOperation.update({ where: { id: next.id }, data: { status: "DISPATCHING", leaseUntil: null, dispatchDeadline: deadline } });
        return { operationId: next.id, token, command: (JSON.parse(next.payload) as { command: unknown }).command,
          commercialExecutionAllowed: false as const };
      });
    },
    finishSynthetic(scope: EngineScope, operationId: string, token: string, result:
      { status: "SENT"; providerMessageId: string } | { status: "FAILED" | "UNKNOWN" }) {
      requireState(!shared, "AUTHENTICATED_DISPATCH_REQUIRED");
      scope = { ...scope };
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), session = await sessionOf(tx, scope);
        const row = await tx.outboundOperation.findFirst({ where: { id: operationId, ...ledgerScope(scope), origin } });
        requireState(row && (JSON.parse(row.payload) as { sessionId: string }).sessionId === scope.sessionId, "OPERATION_NOT_FOUND");
        const providerMessageId = result.status === "SENT" ? result.providerMessageId : null;
        requireState(["SENT", "FAILED", "UNKNOWN"].includes(result.status) &&
          (result.status !== "SENT" || /^synthetic:[a-zA-Z0-9_.:-]{1,128}$/.test(providerMessageId!)), "SYNTHETIC_RECEIPT_REQUIRED");
        const resultFingerprint = hash([token, result.status, providerMessageId]);
        if (row.resultFingerprint === resultFingerprint) return row.status;
        requireState(row.status === "DISPATCHING" && row.reservationToken === token, "COMMAND_RECEIPT_CONFLICT");
        const now = await storage.now(tx);
        requireState(row.dispatchDeadline && row.dispatchDeadline > now, "COMMAND_LEASE_EXPIRED");
        await tx.outboundOperation.update({ where: { id: row.id }, data: { status: result.status, providerMessageId, resultFingerprint,
          dispatchDeadline: null, updatedAt: now, ...(result.status === "UNKNOWN" ? {} : { activeSlot: null, reservationToken: null }) } });
        const event = active(session, gate, now) ? await pendingOf(tx, scope) : null;
        if (event) {
          const record = recordOf(event);
          requireState(record.keys.includes(row.logicalKey), "COMMAND_SEQUENCE_MISMATCH");
          await project(tx, scope, session, event, record, await rowsFor(tx, scope, record));
        }
        return result.status;
      });
    },
    recover(scope: EngineScope) {
      scope = { ...scope };
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope), session = await sessionOf(tx, scope), now = await storage.now(tx);
        const events = await tx.chatbotEvent.findMany({ where: eventWhere(scope), select: { payload: true } });
        const keys = events.flatMap(row => (JSON.parse(row.payload) as TurnRecord).keys);
        await tx.outboundOperation.updateMany({ where: { ...ledgerScope(scope), origin, logicalKey: { in: keys },
          status: "DISPATCHING", dispatchDeadline: { lte: now } }, data: { status: "UNKNOWN", dispatchDeadline: null } });
        if (shared) await tx.outboundOperation.updateMany({ where: { ...ledgerScope(scope), origin, logicalKey: { in: keys },
          status: "RESERVED", leaseUntil: { lte: now } }, data: { status: commercial && active(session, gate, now) ? "PREPARED" : "CANCELED", activeSlot: null, reservationToken: null, leaseUntil: null } });
        if (session.status === "ACTIVE" && (!active(session, gate, now) || commercial && !await commercialTarget(tx, scope, session))) {
          await end(tx, scope, session, now, session.expiresAt <= now);
        }
        const pending = await pendingOf(tx, scope);
        const record = pending ? recordOf(pending) : null;
        const rows = record ? await rowsFor(tx, scope, record) : [];
        if (pending && record && active(session, gate, now) && rows.every(row => row.status === "SENT")) {
          await project(tx, scope, session, pending, record, rows);
        }
        const current = await sessionOf(tx, scope);
        if (shared && current.status !== "ACTIVE") await release(tx, scope, current, "GENERIC_RECOVERY");
        const finalized = await tx.chatbotEvent.findMany({ where: { ...eventWhere(scope), status: "PROCESSED" },
          orderBy: { sessionRevision: "desc" }, take: 1 });
        const last = finalized.length ? recordOf(finalized[0]) : null;
        return { status: current.status, semanticRevision: current.semanticRevision, administrativeRevision: current.revision,
          committed: snapshot(current), sequenceStatus: rows.map(row => row.status),
          finalization: last?.finalization ?? null, finalizationId: last?.finalization ? last.sequenceId : null,
          commercialExecutionAllowed: false as const };
      });
    },
    close(scope: EngineScope, expectedAdministrativeRevision: number) {
      scope = { ...scope };
      return storage.transaction(async tx => {
        await locked(tx, scope);
        const session = await sessionOf(tx, scope);
        requireState(session.revision === expectedAdministrativeRevision, "REVISION_CONFLICT");
        if (session.status === "ACTIVE") await end(tx, scope, session, await storage.now(tx), false);
        else await release(tx, scope, session, "GENERIC_CLOSED");
      });
    },
    reconcileUnknownAsFailed(scope: EngineScope, input: { operationId: string; actorUserId: string;
      evidenceReference: string; idempotencyKey: string; executorTerminated: true }) {
      requireState(!shared, "AUTHENTICATED_DISPATCH_REQUIRED");
      scope = { ...scope };
      return storage.transaction(async tx => {
        const gate = await locked(tx, scope);
        await sessionOf(tx, scope);
        await storage.actor(tx, scope.companyId, input.actorUserId, true);
        requireState(input.executorTerminated === true && input.evidenceReference.trim() &&
          input.evidenceReference.length <= 256 && input.idempotencyKey.trim() && input.idempotencyKey.length <= 128, "RECONCILIATION_EVIDENCE_REQUIRED");
        const row = await tx.outboundOperation.findFirst({ where: { id: input.operationId, ...ledgerScope(scope), origin } });
        requireState(row && (JSON.parse(row.payload) as { sessionId: string }).sessionId === scope.sessionId, "OPERATION_NOT_FOUND");
        const logicalKey = "generic-reconcile:" + hash([scope.sessionId, input.idempotencyKey]);
        const fingerprint = hash([row.id, input.actorUserId, input.evidenceReference, "FAILED"]);
        const keys = { companyId: scope.companyId, channelId: scope.channelId, logicalKey };
        const previous = await tx.authorityEvent.findFirst({ where: keys });
        if (previous) {
          requireState(previous.fingerprint === fingerprint, "RECONCILIATION_CONFLICT");
          return { status: "FAILED" as const };
        }
        requireState(row.status === "UNKNOWN" && row.activeSlot === gate.authority.id, "INVALID_OPERATION_STATE");
        await tx.authorityEvent.create({ data: { ...keys, conversationId: scope.conversationId, authorityId: gate.authority.id,
          actorUserId: input.actorUserId, fingerprint, kind: "RECONCILE_UNKNOWN", operationId: row.id,
          fromState: gate.authority.state, toState: gate.authority.state, fromGeneration: gate.authority.generation,
          toGeneration: gate.authority.generation, fromOwnerUserId: gate.authority.ownerUserId,
          toOwnerUserId: gate.authority.ownerUserId, reason: input.evidenceReference } });
        await tx.outboundOperation.update({ where: { id: row.id }, data: { status: "FAILED", activeSlot: null,
          reservationToken: null, resultFingerprint: fingerprint } });
        return { status: "FAILED" as const };
      });
    }
  };
}

export function createIsolatedChatbotSessionStore(database: AuthorityDatabase,
  shared?: { actorUserId: string; receipts: SandboxReceiptVerifier }) {
  return createChatbotSessionStore(database, shared);
}

export function createCommercialChatbotSessionStore(database: AuthorityDatabase) {
  return createChatbotSessionStore(database, { commercial: true });
}

// Administrative cleanup has no receipt capability and cannot dispatch or authenticate outcomes.
export async function closeDisabledIsolatedSession(database: AuthorityDatabase, session: ChatbotSession, actorUserId: string) {
  const deniedReceipts: SandboxReceiptVerifier = {
    authenticate() { throw new ChatbotError("ADMINISTRATIVE_CLEANUP_ONLY"); },
    read() { throw new ChatbotError("ADMINISTRATIVE_CLEANUP_ONLY"); }
  };
  const store = createChatbotSessionStore(database, checkpoint(session).sharedAuthority ?
    { actorUserId, receipts: deniedReceipts } : undefined);
  await store.close({ companyId: session.companyId, channelId: session.channelId, conversationId: session.conversationId,
    contactId: session.contactId, flowId: session.flowId, flowVersionId: session.flowVersionId, sessionId: session.id }, session.revision);
}
