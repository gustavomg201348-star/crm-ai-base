import { canonicalChatbotValue } from "./chatbot-canonical";
import type { ChatbotDefinition } from "./chatbot-definition";

export function compareChatbotVersions(before: ChatbotDefinition, after: ChatbotDefinition) {
  const old = new Map(before.steps.map(step => [step.id, step]));
  const current = new Map(after.steps.map(step => [step.id, step]));
  const removed = before.steps.filter(step => !current.has(step.id));
  const added = after.steps.filter(step => !old.has(step.id));
  const changed = after.steps.flatMap(step => {
    const previous = old.get(step.id);
    return previous && canonicalChatbotValue(previous) !== canonicalChatbotValue(step) ? [{ before: previous, after: step }] : [];
  });
  const oldOrder = before.steps.filter(step => current.has(step.id)).map(step => step.id);
  const newOrder = after.steps.filter(step => old.has(step.id)).map(step => step.id);
  return { removed, added, changed, entryChanged: before.entryStepId !== after.entryStepId,
    orderChanged: oldOrder.some((id, index) => id !== newOrder[index]) };
}
