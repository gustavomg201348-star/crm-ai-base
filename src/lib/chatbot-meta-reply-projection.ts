import { ChatbotError } from "./chatbot-definition";
import { planChatbotExecution, type EngineEvent, type EngineState, type EngineVersion, type PromptDelivery } from "./chatbot-execution-engine";
import { readReplySnapshot, replyContentDigest, type ReplySnapshot } from "./meta-reply-snapshot";

export type MetaProjectionInput = {
  state: EngineState; version: EngineVersion; delivery: PromptDelivery;
  snapshot: string; body: string; messageType: string;
};

export type UnquotedInputEvidence = PromptDelivery & { deliveredAt: string };

// Both adapters verify the scope and digest of the original message before interpreting its body.
export function decodeChatbotMetaReply(input: MetaProjectionInput, policy: {
  acceptsUnquoted: (snapshot: ReplySnapshot) => boolean;
  acceptsList: boolean;
  matchPromptKind: boolean;
}): EngineEvent {
  const snapshot = readReplySnapshot(input.snapshot);
  const scope = input.state.scope;
  if (snapshot.companyId !== scope.companyId || snapshot.channelId !== scope.channelId ||
      snapshot.conversationId !== scope.conversationId || snapshot.contactId !== scope.contactId) {
    throw new ChatbotError("REPLY_SCOPE_MISMATCH");
  }
  const prompt = input.state.expectedPrompt;
  const text = snapshot.metadata.interactionType === "TEXT" && input.messageType === "text";
  const unquotedInput = prompt?.kind === "INPUT" && text && policy.acceptsUnquoted(snapshot);
  if ((!snapshot.contextProviderMessageId && !unquotedInput) || !snapshot.metadata.sourceTimestamp || !prompt) {
    throw new ChatbotError("PROMPT_CORRELATION_REQUIRED");
  }
  if (snapshot.contentDigest !== replyContentDigest({ body: input.body, type: input.messageType })) {
    throw new ChatbotError("REPLY_CONTENT_MISMATCH");
  }
  const evidence = {
    id: snapshot.providerMessageId, occurredAt: snapshot.metadata.sourceTimestamp,
    reply: { promptId: prompt.id, inboundProviderMessageId: snapshot.providerMessageId,
      contextProviderMessageId: snapshot.contextProviderMessageId }
  };
  const button = snapshot.metadata.interactionType === "INTERACTIVE_BUTTON" &&
    (!policy.matchPromptKind || prompt.kind === "BUTTONS");
  const list = policy.acceptsList && snapshot.metadata.interactionType === "INTERACTIVE_LIST" && prompt.kind === "LIST";
  if ((button || list) && input.messageType === "interactive" && snapshot.metadata.optionIdentity === "PROVIDER_ID" && snapshot.metadata.optionId) {
    return { ...evidence, kind: "OPTION", optionId: snapshot.metadata.optionId, title: snapshot.metadata.optionTitle };
  }
  if (text) return { ...evidence, kind: "TEXT", text: input.body };
  throw new ChatbotError("UNSUPPORTED_CHATBOT_REPLY");
}

// Evidence is an input to this pure projection. The commercial caller must prove provenance and authority independently.
export function projectChatbotMetaReply(input: MetaProjectionInput & { unquotedInputEvidence?: UnquotedInputEvidence }, expectedRevision = input.state.revision) {
  const event = decodeChatbotMetaReply(input, {
    acceptsList: true, matchPromptKind: true,
    acceptsUnquoted(snapshot) {
      const proof = input.unquotedInputEvidence;
      const delivery = input.delivery;
      const deliveredAt = Date.parse(proof?.deliveredAt ?? "");
      return Boolean(proof && proof.promptId === delivery.promptId && proof.providerMessageId === delivery.providerMessageId &&
        Object.keys(input.state.scope).every(field =>
          proof.scope[field as keyof PromptDelivery["scope"]] === delivery.scope[field as keyof PromptDelivery["scope"]]) &&
        snapshot.metadata.sourceTimestamp && Number.isFinite(deliveredAt) &&
        new Date(deliveredAt).toISOString() === proof.deliveredAt && Date.parse(snapshot.metadata.sourceTimestamp) >= deliveredAt);
    }
  });
  return planChatbotExecution({ scope: input.state.scope, version: input.version, state: input.state,
    expectedRevision, event, promptDelivery: input.delivery });
}
