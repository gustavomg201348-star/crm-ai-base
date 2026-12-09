type ReadSnapshot = { id: string; inboundEventSequence?: string; lastReadAt?: string | null };
export type ConversationReadAck = { id: string; inboundEventSequence: string; lastReadAt: string; unreadCount: number };
const sequence = (value?: string) => typeof value === "string" && /^\d{1,20}$/.test(value) ? BigInt(value) : null;
/** Ignore delayed HTTP snapshots; never hide inbound activity/read evidence already observed. */
export function isOlderReadSnapshot(previous: ReadSnapshot, next: ReadSnapshot) {
  if (previous.id !== next.id) return false;
  const currentSequence = sequence(previous.inboundEventSequence), nextSequence = sequence(next.inboundEventSequence);
  if (currentSequence !== null && nextSequence !== null && nextSequence < currentSequence) return true;
  const currentRead = previous.lastReadAt ? Date.parse(previous.lastReadAt) : NaN;
  const nextRead = next.lastReadAt ? Date.parse(next.lastReadAt) : NaN;
  if (Number.isFinite(currentRead) && (!Number.isFinite(nextRead) || nextRead < currentRead)) return true;
  return false;
}

/** Apply only read metadata, preserving history, assignment and contact changes made meanwhile. */
export function applyConversationReadAck<T extends ReadSnapshot & { unreadCount?: number }>(current: T, ack: ConversationReadAck): T {
  if (current.id !== ack.id || !Number.isSafeInteger(ack.unreadCount) || ack.unreadCount < 0 || sequence(ack.inboundEventSequence) === null || !Number.isFinite(Date.parse(ack.lastReadAt)) || isOlderReadSnapshot(current, ack)) return current;
  return { ...current, unreadCount: ack.unreadCount, lastReadAt: ack.lastReadAt, inboundEventSequence: ack.inboundEventSequence };
}
