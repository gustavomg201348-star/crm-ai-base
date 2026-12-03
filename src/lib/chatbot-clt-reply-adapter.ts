import { CLT_NO_OFFER_DETAILS, hasNoCltOfferDetails } from "./chatbot-clt-qualification";
import { planChatbotExecution } from "./chatbot-execution-engine";
import { decodeChatbotMetaReply, type MetaProjectionInput } from "./chatbot-meta-reply-projection";

export function projectCltMetaReply(input: MetaProjectionInput & { allowUnquotedText?: boolean }) {
  const event = decodeChatbotMetaReply(input, {
    acceptsList: false, matchPromptKind: false, acceptsUnquoted: () => input.allowUnquotedText === true
  });
  if (event.kind === "TEXT" && input.state.stepId === "competitor" && hasNoCltOfferDetails(event.text)) {
    event.text = CLT_NO_OFFER_DETAILS;
  }
  return planChatbotExecution({ scope: input.state.scope, version: input.version, state: input.state,
    expectedRevision: input.state.revision, event, promptDelivery: input.delivery });
}
