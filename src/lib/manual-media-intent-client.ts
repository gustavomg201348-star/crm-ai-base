import { ManualTextIntentController } from "./manual-text-intent-client";

export class PendingMediaFileError extends Error {
  constructor() { super("Existe uma m\u00eddia pendente diferente ou de uma sess\u00e3o anterior. Verifique o envio anterior ou escolha iniciar uma nova m\u00eddia."); }
}

export class ManualMediaIntentController extends ManualTextIntentController {
  private fingerprints = new Map<string, { intentId: string; fingerprint: string }>();
  runFile(conversationId: string, file: File, details: { caption?: string; recordedAudio: boolean; replyToMessageId?: string },
    work: (intentId: string) => Promise<boolean>) {
    if (!file.size || file.size > 16 * 1024 * 1024) return Promise.reject(new Error("Escolha um arquivo n\u00e3o vazio de at\u00e9 16 MB."));
    const previous = this.peek(conversationId);
    return this.run(conversationId, async intentId => {
      const bytes = await file.arrayBuffer();
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
      const fingerprint = JSON.stringify([hash, file.size, file.name, file.type, details.recordedAudio, details.caption ?? "", details.replyToMessageId ?? null]);
      const known = this.fingerprints.get(conversationId);
      if (previous && (!known || known.intentId !== intentId || known.fingerprint !== fingerprint)) throw new PendingMediaFileError();
      this.fingerprints.set(conversationId, { intentId, fingerprint });
      return work(intentId);
    });
  }
  override complete(conversationId: string) { super.complete(conversationId); this.fingerprints.delete(conversationId); }
}

/** Same single-flight/opaque-ID lifecycle as text, with a separate storage namespace. No files are persisted. */
export function createManualMediaIntentController(namespace: string, storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">,
  uuid = () => crypto.randomUUID()) {
  return new ManualMediaIntentController(namespace, storage, uuid, "qevora:manual-media:");
}
