export const mutationHeader = "X-Qevora-Mutation";
export const mutationVersion = "compact-v1";
export const mutationContract = "conversation-mutation.v1";
export const contactMutationKeys = ["id", "name", "phone", "email", "cpf", "internalNote", "temperature", "lastMessage", "archivedAt",
  "createdAt", "updatedAt", "owner", "origin", "stage", "ownerId", "originId", "stageId", "tags"];
export const metadataKeys = ["id", "status", "channelId", "channel", "summary", "aiMode", "aiProfile", "aiPaused",
  "aiLastSuggestion", "unreadCount", "inboundEventSequence", "lastMessageAt", "lastMessagePreview", "lastInboundMessageAt",
  "lastReadAt", "createdAt", "updatedAt", "agent", "assignmentStatus", "contact", "tags"] as const;
export type MutationMetadata = { id: string; status: string; updatedAt: string; createdAt: string;
  inboundEventSequence: string; unreadCount: number; [key: string]: unknown };
export class MutationContractError extends Error { constructor() { super("ATTENDANCE_MUTATION_CONTRACT_INVALID"); } }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
const pick = (v: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.map(k => [k, v[k]]));
const contactKeys = ["id", "name", "phone", "email", "cpf", "internalNote", "origin", "stage", "temperature", "owner", "lastMessage", "tags"];
const tagKeys = ["id", "name", "color", "textColor", "category", "isActive"];
export function publicMutationMetadata(v: Record<string, unknown>) {
  const result = pick(v, metadataKeys);
  result.agent = object(v.agent) ? pick(v.agent, ["id", "name", "email", "role"]) : null;
  result.tags = Array.isArray(v.tags) ? v.tags.map(t => pick(t, tagKeys)) : [];
  if (object(v.contact)) result.contact = { ...pick(v.contact, contactKeys), tags: Array.isArray(v.contact.tags)
    ? v.contact.tags.map(t => pick(t, ["id", "name", "color"])) : [] };
  return result;
}
export function validMutationMetadata(v: unknown, complete = false): v is MutationMetadata {
  if (!object(v) || Object.keys(v).some(k => !(metadataKeys as readonly string[]).includes(k)) ||
    complete && metadataKeys.some(k => !Object.hasOwn(v, k)) ||
    typeof v.id !== "string" || !v.id || !["OPEN", "PENDING", "BOT", "SOLD", "RESOLVED"].includes(String(v.status)) ||
    !date(v.updatedAt) || !date(v.createdAt) || typeof v.inboundEventSequence !== "string" || !/^\d{1,20}$/.test(v.inboundEventSequence) ||
    !Number.isSafeInteger(v.unreadCount) || Number(v.unreadCount) < 0 || !object(v.contact) || typeof v.contact.id !== "string" ||
    !Array.isArray(v.tags) || typeof v.aiPaused !== "boolean") return false;
  const contact = ["id", "name", "phone", "email", "cpf", "internalNote", "origin", "stage", "temperature", "owner", "lastMessage", "tags"];
  if (Object.keys(v.contact).some(k => !contact.includes(k)) || !Array.isArray(v.contact.tags)) return false;
  if (complete && (contact.some(k => !Object.hasOwn(v.contact as object, k)) || typeof v.contact.name !== "string" || typeof v.contact.phone !== "string" ||
    typeof v.channel !== "string" || v.channelId !== null && typeof v.channelId !== "string" ||
    !["ASSIGNED", "UNASSIGNED"].includes(String(v.assignmentStatus)) ||
    ["summary", "aiMode", "aiProfile", "aiLastSuggestion", "lastMessagePreview"].some(k => v[k] !== null && typeof v[k] !== "string") ||
    ["lastMessageAt", "lastInboundMessageAt", "lastReadAt"].some(k => v[k] !== null && !date(v[k])))) return false;
  if (v.agent !== null && (!object(v.agent) || Object.keys(v.agent).some(k => !["id", "name", "email", "role"].includes(k)) || typeof v.agent.id !== "string")) return false;
  return v.tags.every(t => object(t) && typeof t.id === "string" && Object.keys(t).every(k => ["id", "name", "color", "textColor", "category", "isActive"].includes(k)));
}
export function readCompactMutation(value: unknown) {
  if (!object(value) || !object(value.mutation)) throw new MutationContractError();
  const m = value.mutation;
  if ("conversation" in value || m.version !== mutationContract || m.kind !== "metadata_snapshot" || m.history !== "not_included" ||
    Object.keys(m).some(k => !["version", "kind", "history", "conversation"].includes(k)) || !validMutationMetadata(m.conversation, true)) throw new MutationContractError();
  if (value.delivery !== undefined) {
    if (!object(value.delivery) || value.delivery.state !== "COMPLETED" || typeof value.delivery.intentId !== "string" ||
      !object(value.message) || typeof value.message.id !== "string" || !value.message.id || value.message.conversationId !== m.conversation.id) throw new MutationContractError();
  }
  return { ...value, conversation: m.conversation };
}

export function readContactMutation(value: unknown) {
  if (!object(value) || !object(value.contactMutation) || "contact" in value) throw new MutationContractError();
  const m = value.contactMutation, c = m.contact;
  if (m.version !== "contact-mutation.v1" || m.kind !== "metadata_snapshot" || m.history !== "not_included" ||
    Object.keys(m).some(k => !["version", "kind", "history", "contact"].includes(k)) || !object(c) ||
    Object.keys(c).some(k => !contactMutationKeys.includes(k)) || typeof c.id !== "string" || !c.id || typeof c.name !== "string" ||
    !date(c.updatedAt) || !Array.isArray(c.tags)) throw new MutationContractError();
  return { contact: c };
}
