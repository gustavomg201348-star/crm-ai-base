type IntentStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Persists only an opaque ID, never text, recipient, reply content or credentials. */
export class ManualTextIntentController {
  private flights = new Map<string, Promise<boolean>>();
  constructor(private namespace: string, private storage: () => IntentStorage, private uuid = () => crypto.randomUUID(),
    private prefix = "qevora:manual-text:") {}
  private key(conversationId: string) { return this.prefix + this.namespace + ":" + conversationId; }
  peek(conversationId: string) { return this.storage().getItem(this.key(conversationId)); }
  run(conversationId: string, work: (intentId: string) => Promise<boolean>) {
    const existing = this.flights.get(conversationId);
    if (existing) return existing;
    let intentId: string;
    try { intentId = this.peek(conversationId) ?? this.uuid(); this.storage().setItem(this.key(conversationId), intentId); }
    catch { return Promise.reject(new Error("Não foi possível preservar a intenção de envio nesta sessão.")); }
    const running = Promise.resolve().then(() => work(intentId));
    this.flights.set(conversationId, running);
    void running.then(() => this.flights.delete(conversationId), () => this.flights.delete(conversationId));
    return running;
  }
  complete(conversationId: string) { this.storage().removeItem(this.key(conversationId)); }
  abandon(conversationId: string) {
    if (this.flights.has(conversationId)) throw Error("Aguarde a solicitação em andamento.");
    this.complete(conversationId);
  }
}
