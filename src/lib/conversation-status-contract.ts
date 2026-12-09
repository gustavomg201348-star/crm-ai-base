/** Conversation lane/status, not authority, session or message delivery state. */
export const conversationStatuses = Object.freeze(["OPEN", "PENDING", "BOT", "SOLD", "RESOLVED"] as const);
export type ConversationStatus = (typeof conversationStatuses)[number];
export const isConversationStatus = (value: unknown): value is ConversationStatus =>
  typeof value === "string" && conversationStatuses.some(status => status === value);

export class InvalidConversationStatusInput extends Error {
  constructor() { super("Atualizacao de conversa invalida."); }
}
export function parseConversationStatusPatch(value: unknown): { status?: ConversationStatus; summary?: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidConversationStatusInput();
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => key !== "status" && key !== "summary")
    || Object.hasOwn(body, "status") && !isConversationStatus(body.status)
    || Object.hasOwn(body, "summary") && body.summary !== null && typeof body.summary !== "string") throw new InvalidConversationStatusInput();
  return { ...(Object.hasOwn(body, "status") ? { status: body.status as ConversationStatus } : {}),
    ...(Object.hasOwn(body, "summary") ? { summary: body.summary as string | null } : {}) };
}
