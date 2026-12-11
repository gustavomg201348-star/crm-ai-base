import { contactMutationKeys, metadataKeys, mutationHeader, mutationVersion, MutationContractError, readContactMutation, readCompactMutation, validMutationMetadata } from "./attendance-mutation-contract";
import { isOlderReadSnapshot } from "./conversation-read-state";

const snapshots = new WeakMap<object, () => boolean>();
export const isMutationSnapshot = (value: object) => snapshots.has(value);
export const isStaleMutationSnapshot = (value: object) => snapshots.get(value)?.() ?? false;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** One transport call, no mutation replay for negotiation. Each instance belongs to one authenticated UI scope. */
export class AttendanceMutationClient {
  private serial = 0;
  private latest = new Map<string, number>();
  constructor(private transport: typeof fetch = fetch, readonly scope = "") {}
  private remember(id: string, ticket: number) {
    this.latest.delete(id);this.latest.set(id, ticket);
    if (this.latest.size > 2048) this.latest.delete(this.latest.keys().next().value!);
  }
  beginRead() { return ++this.serial; }
  observeRead(id: string, ticket: number) { if ((this.latest.get(id) ?? 0) < ticket) this.remember(id, ticket); }
  invalidate(id: string) { this.remember(id, ++this.serial); }
  async fetch(url: string, init: RequestInit) {
    const ticket = ++this.serial;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const id = /^\/api\/conversations\/([^/]+)(?:\/|$)/.exec(url)?.[1] ?? (object(body) && typeof body.conversationId === "string" ? body.conversationId : null);
    const contactId = /^\/api\/contacts\/([^/]+)$/.exec(url)?.[1];
    const key = contactId ? "contact:" + contactId : id;
    if (key) this.remember(key, ticket);
    const headers = new Headers(init.headers);headers.set(mutationHeader, mutationVersion);
    const response = await this.transport.call(globalThis, url, { ...init, headers });
    if (!response.ok) return response;
    const raw: unknown = await response.json();
    if (contactId) {
      let contact: Record<string, unknown>;
      if (object(raw) && "contactMutation" in raw) contact = readContactMutation(raw).contact;
      else {
        if (!object(raw) || !object(raw.contact) || !Array.isArray(raw.contact.conversations)) throw new MutationContractError();
        contact = Object.fromEntries(contactMutationKeys.map(k => [k, (raw.contact as Record<string, unknown>)[k]]));
      }
      if (contact.id !== contactId) throw new MutationContractError();
      snapshots.set(contact, () => (this.latest.get(key!) ?? Infinity) > ticket);
      Object.defineProperty(response, "json", { value: async () => ({ contact }) });return response;
    }
    let data: Record<string, unknown>;
    if (object(raw) && "mutation" in raw) data = readCompactMutation(raw);
    else {
      // Rolling upgrade: accept a valid old server response, without issuing a second POST.
      if (!object(raw) || !object(raw.conversation) || !Array.isArray(raw.conversation.messages)) throw new MutationContractError();
      const metadata = Object.fromEntries(metadataKeys.map(k => [k, raw.conversation && (raw.conversation as Record<string, unknown>)[k]]));
      if (!validMutationMetadata(metadata)) throw new MutationContractError();
      data = { ...raw, conversation: metadata };
    }
    const metadata = data.conversation as { id: string };
    if (id && metadata.id !== id) throw new MutationContractError();
    if (!id && (this.latest.get(metadata.id) ?? 0) < ticket) this.remember(metadata.id, ticket);
    // Local metadata cache shape only; the wire contract explicitly says history=not_included.
    const conversation = { ...metadata, messages: [], lastMessage: null };
    snapshots.set(conversation, () => (this.latest.get(metadata.id) ?? Infinity) > ticket);
    const normalized = { ...data, conversation };
    // Existing scoped-response helper owns the response lifecycle and consumes JSON once.
    Object.defineProperty(response, "json", { value: async () => normalized });
    return response;
  }
}

type Snapshot = { id: string; updatedAt: string; inboundEventSequence?: string; lastReadAt?: string | null;
  unreadCount: number; messages: unknown[]; lastMessage: unknown };
/** Metadata never replaces the paginated timeline or rewinds read/assignment evidence. */
export function applyMutationMetadata<T extends Snapshot>(previous: T | null, next: T): T {
  if (!previous || previous.id !== next.id) return { ...next, messages: [], lastMessage: null };
  if (isStaleMutationSnapshot(next) || Date.parse(next.updatedAt) < Date.parse(previous.updatedAt)) return previous;
  const merged = { ...previous, ...next, messages: previous.messages, lastMessage: previous.lastMessage };
  return isOlderReadSnapshot(previous, next) ? { ...merged, inboundEventSequence: previous.inboundEventSequence,
    unreadCount: previous.unreadCount, lastReadAt: previous.lastReadAt } : merged;
}
