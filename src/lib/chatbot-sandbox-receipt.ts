import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { ChatbotError } from "./chatbot-definition";
import { chatbotSha256 } from "./chatbot-sha256";

export type SandboxReceipt = {
  issuer: "SANDBOX_TEST_ADAPTER_V1"; evidenceId: string;
  companyId: string; channelId: string; conversationId: string; sessionId: string;
  operationId: string; sequenceId: string; logicalKey: string; payloadFingerprint: string;
  generation: string; token: string; observedAt: string;
} & ({ status: "SENT"; providerMessageId: string } | { status: "FAILED"; providerMessageId: null });
export type AuthenticatedSandboxReceipt = Readonly<{ evidenceId: string }>;
export type SandboxReceiptVerifier = ReturnType<typeof createSandboxReceiptVerifier>;

// No environment fallback or Meta issuer. Each verifier owns its non-serializable capabilities.
export function createSandboxReceiptVerifier(secret: Uint8Array) {
  if (typeof window !== "undefined" || !(secret instanceof Uint8Array) || secret.length < 32 || secret.length > 256) {
    throw new ChatbotError("INVALID_SANDBOX_RECEIPT_KEY");
  }
  const key = Buffer.from(secret), issued = new WeakMap<object, SandboxReceipt>();
  return {
    authenticate(raw: string, signature: string): AuthenticatedSandboxReceipt {
      if (typeof raw !== "string" || Buffer.byteLength(raw) > 8192 || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) throw new ChatbotError("INVALID_RECEIPT_SIGNATURE");
      const expected = createHmac("sha256", key).update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw new ChatbotError("INVALID_RECEIPT_SIGNATURE");
      let value: SandboxReceipt;
      try { value = JSON.parse(raw) as SandboxReceipt; } catch { throw new ChatbotError("INVALID_RECEIPT"); }
      const fields = ["issuer", "evidenceId", "companyId", "channelId", "conversationId", "sessionId", "operationId", "sequenceId", "logicalKey", "payloadFingerprint", "generation", "token", "observedAt", "status", "providerMessageId"];
      if (!value || typeof value !== "object" || Object.keys(value).length !== fields.length || !fields.every(f => Object.hasOwn(value, f)) ||
        fields.filter(f => f !== "providerMessageId").some(f => typeof value[f as keyof SandboxReceipt] !== "string" || !String(value[f as keyof SandboxReceipt]).trim() || String(value[f as keyof SandboxReceipt]).length > 256) ||
        value.issuer !== "SANDBOX_TEST_ADAPTER_V1" || !/^[a-f0-9]{64}$/.test(value.payloadFingerprint) ||
        !/^(0|[1-9][0-9]{0,18})$/.test(value.generation) || BigInt(value.generation) > BigInt("9223372036854775807") ||
        !Number.isFinite(Date.parse(value.observedAt)) || new Date(value.observedAt).toISOString() !== value.observedAt ||
        !(value.status === "SENT" && typeof value.providerMessageId === "string" && /^synthetic:[a-zA-Z0-9_.:-]{1,128}$/.test(value.providerMessageId) ||
          value.status === "FAILED" && value.providerMessageId === null)) throw new ChatbotError("INVALID_RECEIPT");
      canonicalChatbotValue(value);
      const capability = Object.freeze({ evidenceId: value.evidenceId });
      issued.set(capability, structuredClone(value));
      return capability;
    },
    read(capability: AuthenticatedSandboxReceipt) {
      const receipt = capability && issued.get(capability);
      if (!receipt) throw new ChatbotError("AUTHENTICATED_SANDBOX_RECEIPT_REQUIRED");
      return { value: structuredClone(receipt), digest: chatbotSha256(canonicalChatbotValue(receipt)) };
    }
  };
}
