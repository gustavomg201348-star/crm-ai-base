/** Epochs rather than string comparison prevent A → B → A and same-user re-login races. */
export class AttendanceInteractionScope {
  private session = new AbortController();
  private view = new AbortController();
  private key = "";
  private conversationId: string | null = null;

  resetSession() {
    this.session.abort();
    this.session = new AbortController();
    this.select("", null, true);
  }

  select(key: string, conversationId: string | null, reset = false) {
    if (key === this.key && conversationId === this.conversationId && !reset) return;
    this.view.abort();
    this.view = new AbortController();
    this.key = key;
    this.conversationId = conversationId;
  }

  sessionSignal() { return this.session.signal; }
  viewSignal() { return this.view.signal; }

  conversationSignal(id: string) {
    return this.conversationId === id ? this.view.signal : AbortSignal.abort();
  }
}

export type RecordedAttendanceMessage = { direction: string; manualTextIntentId?: string | null };

export function hasRecordedTextIntent(messages: readonly RecordedAttendanceMessage[], intentId: string | undefined) {
  return Boolean(intentId && messages.some(message => message.direction === "outbound" && message.manualTextIntentId === intentId));
}

export async function readScopedAttendanceResponse<T>(
  signal: AbortSignal, request: () => Promise<Response>
): Promise<{ response: Response; data: T | null } | null> {
  if (signal.aborted) return null;
  try {
    const response = await request();
    if (signal.aborted) return null;
    const data = await response.json().catch(() => null) as T | null;
    return signal.aborted ? null : { response, data };
  } catch (error) {
    if (signal.aborted) return null;
    throw error;
  }
}

export function confirmsTextIntent(delivery: { intentId?: unknown; state?: unknown } | undefined, intentId: string) {
  return delivery?.intentId === intentId && delivery.state === "COMPLETED";
}
