import { createHmac } from "node:crypto";
import { ChatbotError } from "./chatbot-definition";
import type { EngineScope } from "./chatbot-execution-engine";
import { createIsolatedChatbotSessionStore } from "./chatbot-generic-session-store";
import { createSandboxReceiptVerifier, type SandboxReceipt } from "./chatbot-sandbox-receipt";
import type { AuthorityDatabase } from "./conversation-authority-storage";
import { createReplySnapshot, replyContentDigest } from "./meta-reply-snapshot";

type SyntheticReply = {
  id: string;
  occurredAt: Date;
  contextProviderMessageId: string | null;
} & ({ kind: "TEXT"; text: string } | { kind: "BUTTON" | "LIST"; optionId: string; title: string });
type ReceiptWire = Readonly<{ raw: string; signature: string }>;
type Reservation = { operationId: string; token: string };
const syntheticId = /^synthetic:[a-zA-Z0-9_.:-]{1,128}$/;

// Explicit test harness. The only transport is the in-process receipt signer below.
export function createControlledChatbotSandbox(database: AuthorityDatabase, options: {
  actorUserId: string; receiptSecret: Uint8Array;
}) {
  const receipts = createSandboxReceiptVerifier(options.receiptSecret);
  const key = Buffer.from(options.receiptSecret);
  const store = createIsolatedChatbotSessionStore(database, { actorUserId: options.actorUserId, receipts });

  async function authorizeAndSimulate(scope: EngineScope, reservation: Reservation, result: "SENT" | "FAILED" = "SENT") {
    if (result !== "SENT" && result !== "FAILED") throw new ChatbotError("INVALID_SIMULATED_OUTCOME");
    scope = { ...scope };
    const permit = await store.authorize(scope, reservation.operationId, reservation.token);
    const receipt: SandboxReceipt = {
      issuer: "SANDBOX_TEST_ADAPTER_V1", evidenceId: "sandbox:" + permit.operationId,
      companyId: scope.companyId, channelId: scope.channelId, conversationId: scope.conversationId,
      sessionId: scope.sessionId, operationId: permit.operationId, sequenceId: permit.command.sequenceId,
      logicalKey: permit.command.idempotencyKey, payloadFingerprint: permit.payloadFingerprint,
      generation: permit.generation, token: permit.token, observedAt: permit.authorizedAt,
      ...(result === "SENT" ? { status: "SENT", providerMessageId: "synthetic:" + permit.operationId } :
        { status: "FAILED", providerMessageId: null })
    };
    const raw = JSON.stringify(receipt);
    return { operationId: permit.operationId, command: permit.command,
      wire: { raw, signature: createHmac("sha256", key).update(raw).digest("hex") } };
  }

  function acceptReceipt(scope: EngineScope, wire: ReceiptWire,
    reconciliation?: { idempotencyKey: string; executorTerminated: true }) {
    return store.finish(scope, receipts.authenticate(wire.raw, wire.signature), reconciliation);
  }

  return {
    initialize: store.initialize,
    admit: store.create,
    recover: store.recover,
    close: store.close,
    reserveNext: store.reserve,
    start(scope: EngineScope, id: string, occurredAt: Date) {
      if (!syntheticId.test(id)) throw new ChatbotError("SYNTHETIC_EVENT_REQUIRED");
      return store.submit(scope, 0, { kind: "START", id, occurredAt: occurredAt.toISOString() });
    },
    receive(scope: EngineScope, expectedRevision: number, reply: SyntheticReply) {
      if (!syntheticId.test(reply.id) || (reply.contextProviderMessageId !== null && !syntheticId.test(reply.contextProviderMessageId))) {
        throw new ChatbotError("SYNTHETIC_EVENT_REQUIRED");
      }
      const text = reply.kind === "TEXT";
      const body = text ? reply.text : reply.title;
      const messageType = text ? "text" : "interactive";
      const snapshot = createReplySnapshot({
        ...scope, providerMessageId: reply.id, contextProviderMessageId: reply.contextProviderMessageId,
        senderPhone: "5500000000000", contentDigest: replyContentDigest({ body, type: messageType }),
        metadata: { interactionType: text ? "TEXT" : reply.kind === "LIST" ? "INTERACTIVE_LIST" : "INTERACTIVE_BUTTON",
          optionId: text ? null : reply.optionId, optionTitle: text ? null : reply.title,
          optionIdentity: text ? "NOT_APPLICABLE" : "PROVIDER_ID", sourceTimestamp: reply.occurredAt,
          timestampRaw: null, limitations: [] }
      });
      return store.submit(scope, expectedRevision, { kind: "META_REPLY", snapshot, body, messageType });
    },
    authorizeAndSimulate,
    acceptReceipt,
    async dispatchNext(scope: EngineScope, result?: "SENT" | "FAILED") {
      if (result !== undefined && result !== "SENT" && result !== "FAILED") throw new ChatbotError("INVALID_SIMULATED_OUTCOME");
      scope = { ...scope };
      const reservation = await store.reserve(scope);
      if (!reservation) return null;
      const simulated = await authorizeAndSimulate(scope, reservation, result);
      const status = await acceptReceipt(scope, simulated.wire);
      return { operationId: simulated.operationId, command: simulated.command, status };
    }
  };
}
