import { randomUUID } from "node:crypto";
import { Prisma, type ChatbotEvent, type ChatbotSession, type OutboundOperation } from "@prisma/client";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { ChatbotError, validateChatbotDefinition } from "./chatbot-definition";
import { type EngineScope, type EngineState, type PromptDelivery } from "./chatbot-execution-engine";
import { IsolatedChatbotTurn, type Finalization, type OrderedChatbotCommand, type TurnInput } from "./chatbot-generic-execution-core";
import { chatbotSha256 } from "./chatbot-sha256";
import { authorityStorage, type AuthorityDatabase, type AuthorityTx } from "./conversation-authority-storage";
import { readReplySnapshot } from "./meta-reply-snapshot";
import { conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { lockCltCompanyGate } from "./chatbot-clt-company-control";
import type { AuthenticatedSandboxReceipt, SandboxReceiptVerifier } from "./chatbot-sandbox-receipt";

const adapter = "GENERIC_ISOLATED_V1";
const origin = "CHATBOT_GENERIC";
const kind = "GENERIC_TURN_V1";
const leaseMs = 30_000;
const hash = (value: unknown) => chatbotSha256(canonicalChatbotValue(value));
type Start = Extract<TurnInput["inbound"], { kind: "START" }>;
type Reply = Omit<Extract<TurnInput["inbound"], { kind: "META_REPLY" }>, "delivery" | "unquotedInputEvidence">;
type Inbound = Start | Reply;
type Committed = { state: EngineState; delivery: PromptDelivery | null; deliveredAt: string | null };
type SessionCheckpoint = { wire: 1; generation: string; committed: Committed | null; sharedAuthority?: true };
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
function checkpoint(session: ChatbotSession): SessionCheckpoint {
  const saved = session.runtimeState ? JSON.parse(session.runtimeState) as SessionCheckpoint : null;
  requireState(saved?.wire === 1 && typeof saved.generation === "string", "INVALID_SESSION_CHECKPOINT");
  return saved;
}
function snapshot(session: ChatbotSession) {
  return checkpoint(session).committed;
}

// Internal, pull-based sandbox store. No transport or scheduler; shared authority is explicitly opt-in.
export function createIsolatedChatbotSessionStore(database: AuthorityDatabase,
  shared?: { actorUserId: string; receipts: SandboxReceiptVerifier }) {
  shared = shared ? { ...shared } : undefined;
  const storage = authorityStorage(database);
  const authorityCore = conversationAuthorityTransactionCore(database);

  async function release(tx: AuthorityTx, scope: EngineScope, session: ChatbotSession, reason: string) {
    if (!shared) return;
    const row = await storage.lock(tx, ledgerScope(scope));
    if (row.state !== "CHATBOT" || row.generation.toString() !== checkpoint(session).generation) return;
    await authorityCore.transition({ ...ledgerScope(scope), actorUserId: shared.actorUserId,
      expectedGeneration: row.generation, state: "HUMAN_QUEUE", reason,
      logicalKey: "generic-release:" + hash([scope.sessionId, row.generation.toString()]) })(tx);
    await tx.conversation.update({ where: { id: scope.conversationId }, data: { aiPaused: true } });
  }

  async function locked(tx: AuthorityTx, scope: EngineScope) {
    for (const value of Object.values(scopeWhere(scope))) {
      requireState(typeof value === "string" && value.trim() && value.length <= 256, "INVALID_SCOPE");
    }
    const key = ledgerScope(scope);
    let enabled = true;
    if (shared) {
      const actor = await storage.actor(tx, scope.companyId, shared.actorUserId, true);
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
      contact: { companyId: scope.companyId, archivedAt: null }, channelRef: { companyId: scope.companyId, provider: "sandbox" }
    } });
    requireState(conversation, "SANDBOX_SCOPE_REQUIRED");
    const authority = await storage.lock(tx, key);
    requireState(authority.contactId === scope.contactId, "INVALID_SCOPE");
    return { conversation, authority, enabled };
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
    return gate.enabled && session.status === "ACTIVE" && session.expiresAt > now && gate.authority.state === (shared ? "CHATBOT" : "HUMAN_QUEUE") &&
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
    if (terminal) await release(tx, scope, session, committed.finalization?.kind === "HANDOFF" ? "GENERIC_HANDOFF" : "GENERIC_END");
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

  return {
    initialize(scope: EngineScope) {
      requireState(shared, "SHARED_AUTHORITY_REQUIRED");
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
        return authorityCore.initializeSandboxQueue({ ...ledgerScope(scope), actorUserId: shared.actorUserId,
          logicalKey: "generic-initialize:" + hash(scope.conversationId), reason: "GENERIC_SANDBOX_INITIALIZE" })(tx);
      });
    },
    create(scope: EngineScope, expiresAt: Date) {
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
        if (shared) {
          const admitted = await authorityCore.admitSandboxChatbot({ ...ledgerScope(scope), actorUserId: shared.actorUserId,
            expectedGeneration: gate.authority.generation, sessionId: scope.sessionId, reason: "GENERIC_ADMISSION",
            logicalKey: "generic-admit:" + hash(scope.sessionId) })(tx);
          await tx.chatbotSession.update({ where: { id: row.id }, data: {
            runtimeState: canonicalChatbotValue({ wire: 1, generation: admitted.toGeneration.toString(), committed: null, sharedAuthority: true }) } });
        }
        return { id: row.id, commercialExecutionAllowed: false as const };
      });
    },
    submit(scope: EngineScope, expectedRevision: number, event: Inbound) {
      scope = { ...scope };
      return storage.transaction(async tx => {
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
        const { turn, pending } = plan(scope, await versionOf(tx, scope), session, event);
        const progress = turn.inspect();
        requireState(!progress.duplicate, "EVENT_REPLAY_CONFLICT");
        const record: TurnRecord = { wire: 1, event, pending, sequenceId: progress.sequenceId,
          keys: progress.commands.map(command => command.idempotencyKey), finalization: null };
        const row = await tx.chatbotEvent.create({ data: { ...eventWhere(scope), idempotencyKey, fingerprint,
          sessionRevision: pending.revision, payload: canonicalChatbotValue(record),
          occurredAt: new Date(event.kind === "START" ? event.occurredAt : meta!.metadata.sourceTimestamp!), status: "PROCESSING" } });
        const rows = [];
        for (const command of progress.commands) {
          const payload = canonicalChatbotValue({ eventId: row.id, sessionId: scope.sessionId, command });
          rows.push(await tx.outboundOperation.create({ data: { ...ledgerScope(scope), authorityId: gate.authority.id,
            authorityGeneration: gate.authority.generation, logicalKey: command.idempotencyKey, fingerprint: hash(payload), payload, origin } }));
        }
        if (!rows.length) await project(tx, scope, session, row, record, rows);
        return { sequenceId: progress.sequenceId, duplicate: false };
      });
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
        const authorizedAt = await storage.now(tx);
        requireState(next && next.id === operationId && next.status === "RESERVED" && next.activeSlot === gate.authority.id &&
          next.reservationToken === token && next.leaseUntil && next.leaseUntil > authorizedAt && active(session, gate, authorizedAt) &&
          next.authorityGeneration === gate.authority.generation, "COMMAND_AUTHORIZATION_DENIED");
        await tx.outboundOperation.update({ where: { id: next.id }, data: { status: "DISPATCHING", leaseUntil: null,
          dispatchDeadline: new Date(authorizedAt.getTime() + leaseMs), updatedAt: authorizedAt } });
        return { operationId: next.id, command: (JSON.parse(next.payload) as { command: OrderedChatbotCommand }).command,
          token, payloadFingerprint: next.fingerprint, generation: next.authorityGeneration.toString(),
          authorizedAt: authorizedAt.toISOString(), commercialExecutionAllowed: false as const };
      });
    },
    finish(scope: EngineScope, capability: AuthenticatedSandboxReceipt,
      reconciliation?: { idempotencyKey: string; executorTerminated: true }) {
      requireState(shared, "AUTHENTICATED_DISPATCH_REQUIRED");
      scope = { ...scope };
      const { value: receipt, digest } = shared.receipts.read(capability);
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
            actorUserId: shared.actorUserId, kind: "RECONCILE_UNKNOWN", operationId: row.id,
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
          status: "RESERVED", leaseUntil: { lte: now } }, data: { status: "CANCELED", activeSlot: null, reservationToken: null, leaseUntil: null } });
        if (session.status === "ACTIVE" && !active(session, gate, now)) await end(tx, scope, session, now, session.expiresAt <= now);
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
