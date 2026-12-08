import {
  authorityFingerprint, authorityScope, nextGeneration, requireAuthority, requireAuthorityState,
  requireGeneration, requireReference, type AuthorityScope, type AuthorityState
} from "./conversation-authority-contract";
import { authorityStorage, type AuthorityDatabase, type AuthorityTx } from "./conversation-authority-storage";
import { lockCltCompanyGate } from "./chatbot-clt-company-control";

export type AuthorityCommand = AuthorityScope & { actorUserId: string; logicalKey: string; reason: string };
type Command = AuthorityCommand;
type Transition = Command & { expectedGeneration: bigint; state: AuthorityState; ownerUserId?: string | null };

function command(input: Command) {
  const scope = authorityScope(input);
  requireReference(input.actorUserId); requireReference(input.logicalKey); requireReference(input.reason);
  requireAuthority(/^[A-Z][A-Z0-9_]*$/.test(input.reason), "INVALID_REASON");
  return { ...scope, actorUserId: input.actorUserId, logicalKey: input.logicalKey, reason: input.reason };
}

// Internal transaction-scoped core. It never starts or commits a transaction.
// Public wrappers below and the passive human adapter share these exact rules.
export function conversationAuthorityTransactionCore(database: AuthorityDatabase) {
  const storage = authorityStorage(database);
  async function replay(tx: AuthorityTx, input: Command, fingerprint: string) {
    const event = await tx.authorityEvent.findUnique({ where: { companyId_channelId_logicalKey: {
      companyId: input.companyId, channelId: input.channelId, logicalKey: input.logicalKey
    } } });
    if (event) requireAuthority(event.fingerprint === fingerprint && event.conversationId === input.conversationId, "IDEMPOTENCY_CONFLICT");
    return event;
  }
  function initialize(input: Command & { state: AuthorityState; ownerUserId?: string | null }, administrative = true, sandbox = false) {
      input = { ...input };
      const cmd = command(input); requireAuthorityState(input.state);
      requireAuthority(input.state !== "AI", "EXPLICIT_AI_TRANSITION_REQUIRED");
      const ownerUserId = input.ownerUserId ?? null;
      requireAuthority((input.state === "HUMAN") === (ownerUserId !== null), "INVALID_OWNER");
      if (ownerUserId !== null) requireReference(ownerUserId);
      const fingerprint = authorityFingerprint({ ...cmd, kind: "INITIALIZE", state: input.state, ownerUserId });
      return async (tx: AuthorityTx) => {
        const actor = await storage.actor(tx, cmd.companyId, cmd.actorUserId, administrative);
        if (sandbox) requireAuthority(actor.role === "ADMIN" && input.state === "HUMAN_QUEUE", "FORBIDDEN");
        const existing = await replay(tx, cmd, fingerprint); if (existing) return existing;
        const conversation = await tx.conversation.findFirst({ where: {
          id: cmd.conversationId, channelId: cmd.channelId, contact: { companyId: cmd.companyId, archivedAt: null },
          channelRef: { companyId: cmd.companyId, provider: sandbox ? "sandbox" : "meta", type: "whatsapp" }
        } });
        requireAuthority(conversation, "INVALID_CONVERSATION_SCOPE");
        if (ownerUserId) await storage.actor(tx, cmd.companyId, ownerUserId);
        requireAuthority(!await tx.conversationAuthority.findUnique({ where: { conversationId: cmd.conversationId } }), "AUTHORITY_ALREADY_INITIALIZED");
        const row = await tx.conversationAuthority.create({ data: {
          ...authorityScope(cmd), contactId: conversation.contactId, state: input.state, ownerUserId
        } });
        return tx.authorityEvent.create({ data: { ...cmd, authorityId: row.id, fingerprint, kind: "INITIALIZE",
          toState: row.state, fromGeneration: BigInt("0"), toGeneration: BigInt("0"), toOwnerUserId: ownerUserId } });
      };
    }
  function transition(input: Transition, humanIntentFingerprint?: string, admitChatbot: boolean | string | { commercialSessionId: string } = false, statusIntent = false) {
    input = { ...input };
    const cmd = command(input); requireGeneration(input.expectedGeneration); if (!admitChatbot) requireAuthorityState(input.state);
    const ownerUserId = input.ownerUserId ?? null;
    requireAuthority((input.state === "HUMAN") === (ownerUserId !== null), "INVALID_OWNER");
    if (ownerUserId !== null) requireReference(ownerUserId);
    if (humanIntentFingerprint !== undefined) requireAuthority(/^[0-9a-f]{64}$/.test(humanIntentFingerprint), "INVALID_PAYLOAD");
    const fingerprint = humanIntentFingerprint ?? authorityFingerprint({ ...cmd, kind: "TRANSITION", expectedGeneration: input.expectedGeneration.toString(), state: input.state, ownerUserId,
      ...(typeof admitChatbot === "string" ? { sessionId: admitChatbot } : typeof admitChatbot === "object" ? admitChatbot : {}) });
    return async (tx: AuthorityTx) => {
      // Generic finalization and direct human takeover use the same conversation -> authority order.
      if (database.provider === "postgresql" && typeof admitChatbot !== "string") {
        await tx.$queryRaw`SELECT c.id FROM "Conversation" c WHERE c.id=${cmd.conversationId} AND c."channelId"=${cmd.channelId}
          AND EXISTS (SELECT 1 FROM "ChatbotSession" s WHERE s."conversationId"=c.id AND s."companyId"=${cmd.companyId}
            AND s."channelId"=${cmd.channelId} AND s."runtimeAdapter" IN ('GENERIC_ISOLATED_V1','GENERIC_COMMERCIAL_V1')) FOR UPDATE OF c`;
      }
      if (typeof admitChatbot === "string") {
        requireAuthority(await lockCltCompanyGate(tx, database.provider, cmd.companyId), "CHATBOT_DISABLED");
        if (database.provider === "postgresql") {
          await tx.$queryRaw`SELECT id FROM "Channel" WHERE id=${cmd.channelId} AND "companyId"=${cmd.companyId} AND provider='sandbox' FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id=${cmd.conversationId} AND "channelId"=${cmd.channelId} FOR UPDATE`;
        }
        requireAuthority(await tx.conversation.findFirst({ where: { id: cmd.conversationId, channelId: cmd.channelId,
          contact: { companyId: cmd.companyId, archivedAt: null }, channelRef: { companyId: cmd.companyId, provider: "sandbox" },
          status: { in: ["OPEN", "PENDING", "BOT"] }, agentId: null, aiPaused: false } }), "AUTHORITY_DENIED");
      }
      const row = await storage.lock(tx, cmd);
      const actor = await storage.actor(tx, cmd.companyId, cmd.actorUserId);
      const existing = await replay(tx, cmd, fingerprint); if (existing) return existing;
      requireAuthority(row.generation === input.expectedGeneration, "GENERATION_CONFLICT");
      const administrative = ["ADMIN", "SUPERVISOR"].includes(actor.role);
      if (statusIntent) {
        const conversation = await tx.conversation.findFirst({ where: { id: cmd.conversationId, channelId: cmd.channelId,
          contact: { companyId: cmd.companyId } } });
        requireAuthority(conversation && (administrative || !conversation.agentId || conversation.agentId === actor.id), "FORBIDDEN");
        requireAuthority(input.state === "CLOSED" || row.state === "CLOSED" &&
          (input.state === "HUMAN_QUEUE" && conversation.agentId === null ||
            input.state === "HUMAN" && ownerUserId === conversation.agentId), "INVALID_TRANSITION");
      }
      if (typeof admitChatbot === "string") {
        const now = await storage.now(tx);
        requireAuthority(actor.role === "ADMIN" && row.state === "HUMAN_QUEUE" && row.ownerUserId === null &&
          !await tx.outboundOperation.findFirst({ where: { activeSlot: row.id }, select: { id: true } }) &&
          await tx.chatbotSession.findFirst({ where: { id: admitChatbot, ...authorityScope(cmd), contactId: row.contactId,
            activeConversationId: cmd.conversationId, runtimeAdapter: "GENERIC_ISOLATED_V1", runtimeActorId: null,
            campaignId: null, campaignRecipientId: null, semanticRevision: { gte: 0, lte: 100 }, status: "ACTIVE", expiresAt: { gt: now },
            channel: { companyId: cmd.companyId, provider: "sandbox" },
            version: { companyId: cmd.companyId, status: "PUBLISHED", publishedAt: { not: null } }
          }, select: { id: true } }), "AUTHORITY_DENIED");
      } else if (typeof admitChatbot === "object") {
        const now = await storage.now(tx);
        requireAuthority(database.provider === "postgresql" && actor.role === "ADMIN" &&
          row.state === "HUMAN_QUEUE" && row.ownerUserId === null &&
          !await tx.outboundOperation.findFirst({ where: { activeSlot: row.id }, select: { id: true } }) &&
          await tx.chatbotSession.findFirst({ where: { id: admitChatbot.commercialSessionId, ...authorityScope(cmd),
            contactId: row.contactId, activeConversationId: cmd.conversationId, runtimeAdapter: "GENERIC_COMMERCIAL_V1",
            status: "ACTIVE", expiresAt: { gt: now }, channel: { provider: "meta", type: "whatsapp" },
            conversation: { agentId: null, aiPaused: false, status: { in: ["OPEN", "PENDING", "BOT"] } },
            version: { status: "PUBLISHED", publishedAt: { not: null } }
          }, select: { id: true } }), "AUTHORITY_DENIED");
      } else if (admitChatbot) {
        requireAuthority(administrative && row.state === "HUMAN_QUEUE" && row.ownerUserId === null &&
          await tx.chatbotSession.findFirst({ where: { ...authorityScope(cmd), activeConversationId: cmd.conversationId,
            status: "ACTIVE", runtimeActorId: actor.id, campaignId: { not: null } }, select: { id: true } }), "AUTHORITY_DENIED");
      }
      const releaseChatbot = row.state === "CHATBOT" && input.state === "HUMAN_QUEUE" &&
        await tx.chatbotSession.findFirst({ where: { ...authorityScope(cmd), activeConversationId: cmd.conversationId,
          runtimeActorId: actor.id }, select: { id: true } });
      if (!administrative && !releaseChatbot && !statusIntent) {
        const conversation = await tx.conversation.findFirst({ where: { id: cmd.conversationId, contact: { companyId: cmd.companyId },
          OR: [{ agentId: null }, { agentId: actor.id }] } });
        requireAuthority(conversation && input.state === "HUMAN" && ownerUserId === actor.id &&
          (row.state !== "HUMAN" || row.ownerUserId === actor.id), "FORBIDDEN");
      }
      if (ownerUserId) await storage.actor(tx, cmd.companyId, ownerUserId);
      const allowed: Record<string, string[]> = {
        HUMAN_QUEUE: ["HUMAN_QUEUE", "HUMAN", "AI", "CLOSED"], HUMAN: ["HUMAN", "HUMAN_QUEUE", "AI", "CLOSED"],
        AI: ["AI", "HUMAN", "HUMAN_QUEUE", "CLOSED"], CHATBOT: ["HUMAN", "HUMAN_QUEUE", "CLOSED"], CLOSED: ["CLOSED", "HUMAN_QUEUE", "HUMAN"]
      };
      requireAuthority(admitChatbot || allowed[row.state]?.includes(input.state), "INVALID_TRANSITION");
      const changed = row.state !== input.state || row.ownerUserId !== ownerUserId;
      const generation = changed ? nextGeneration(row.generation) : row.generation;
      if (changed) {
        const updated = await tx.conversationAuthority.updateMany({ where: { ...authorityScope(cmd), id: row.id, generation: row.generation },
          data: { state: input.state, ownerUserId, generation } });
        requireAuthority(updated.count === 1, "GENERATION_CONFLICT");
        await tx.outboundOperation.updateMany({ where: { authorityId: row.id, status: { in: ["PREPARED", "RESERVED"] } },
          data: { status: "CANCELED", activeSlot: null, reservationToken: null, leaseUntil: null } });
        if (row.state === "CHATBOT") {
          const session = await tx.chatbotSession.findFirst({ where: { ...authorityScope(cmd), activeConversationId: cmd.conversationId,
            OR: [{ runtimeActorId: { not: null } }, { runtimeAdapter: { in: ["GENERIC_ISOLATED_V1", "GENERIC_COMMERCIAL_V1"] } }] } });
          if (session) {
            await tx.chatbotSession.update({ where: { id: session.id }, data: { status: "CLOSED", authority: "HUMAN",
              closureReason: input.state === "HUMAN" || ["CLT_HANDOFF", "GENERIC_COMMERCIAL_HANDOFF"].includes(input.reason) ? "HUMAN_HANDOFF" : "CANCELED",
              activeConversationId: null, endedAt: await storage.now(tx), revision: { increment: 1 } } });
            await tx.chatbotEvent.updateMany({ where: { sessionId: session.id, status: { in: ["PENDING", "ERROR", "PROCESSING"] } },
              data: { status: "DEAD", errorCode: "SESSION_CLOSED", leaseToken: null, leaseUntil: null } });
            if (session.runtimeAdapter !== null) {
              await tx.conversation.updateMany({ where: { id: cmd.conversationId }, data: { aiPaused: true } });
            } else {
              await tx.conversation.updateMany({ where: { id: cmd.conversationId, status: "BOT" }, data: { status: "PENDING", aiPaused: true } });
            }
          }
        }
      }
      return tx.authorityEvent.create({ data: { ...cmd, authorityId: row.id, fingerprint, kind: "TRANSITION",
        fromState: row.state, toState: input.state, fromGeneration: row.generation, toGeneration: generation,
        fromOwnerUserId: row.ownerUserId, toOwnerUserId: ownerUserId } });
    };
  }
  return {
    initialize: (input: Command & { state: AuthorityState; ownerUserId?: string | null }) => initialize(input),
    initializeSandboxQueue: (input: Command) => initialize({ ...input, state: "HUMAN_QUEUE", ownerUserId: null }, true, true),
    // Narrow internal exception: an agent can adopt only an open queue or their
    // own legacy assignment, as part of CLAIM_SELF. No caller-selected state.
    adoptSelfClaim(input: Command) {
      const cmd = command(input);
      return async (tx: AuthorityTx) => {
        await storage.actor(tx, cmd.companyId, cmd.actorUserId);
        const conversation = await storage.lockConversation(tx, cmd.companyId, cmd.conversationId);
        requireAuthority(conversation.channelId === cmd.channelId, "INVALID_CONVERSATION_SCOPE");
        requireAuthority(["OPEN", "PENDING", "BOT", "SOLD"].includes(conversation.status), "INVALID_TRANSITION");
        requireAuthority(!conversation.agentId || conversation.agentId === cmd.actorUserId, "OWNERSHIP_CONFLICT");
        return initialize({ ...cmd, state: conversation.agentId ? "HUMAN" : "HUMAN_QUEUE",
          ownerUserId: conversation.agentId }, false)(tx);
      };
    },
    async get(input: AuthorityScope) {
      const scope = authorityScope(input);
      return database.db.conversationAuthority.findFirst({ where: scope });
    },
    transition: (input: Transition, humanIntentFingerprint?: string) => transition(input, humanIntentFingerprint),
    // Internal, ACL-checked exception for resolving/reopening, never automation activation.
    changeConversationStatus: (input: Transition) => transition(input, undefined, false, true),
    admitVerifiedChatbot(input: Command & { expectedGeneration: bigint }) {
      return transition({ ...input, state: "CHATBOT", ownerUserId: null }, undefined, true);
    },
    // Transaction-local commercial admission also passes the PostgreSQL evidence guard.
    admitCommercialChatbot(input: Command & { expectedGeneration: bigint; sessionId: string }) {
      requireReference(input.sessionId);
      return transition({ ...input, state: "CHATBOT", ownerUserId: null }, undefined, { commercialSessionId: input.sessionId });
    },
    // Internal sandbox exception; never exposed by the public service or an HTTP route.
    admitSandboxChatbot(input: Command & { expectedGeneration: bigint; sessionId: string }) {
      requireReference(input.sessionId);
      return transition({ ...input, state: "CHATBOT", ownerUserId: null }, undefined, input.sessionId);
    },
  };
}

export function createConversationAuthorityService(database: AuthorityDatabase) {
  const core = conversationAuthorityTransactionCore(database);
  const storage = authorityStorage(database);
  return {
    async initialize(input: Command & { state: AuthorityState; ownerUserId?: string | null }) {
      return storage.transaction(core.initialize(input));
    },
    get: core.get,
    async transition(input: Transition) {
      return storage.transaction(core.transition(input));
    }
  };
}
