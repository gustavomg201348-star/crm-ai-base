import { canonicalChatbotValue } from "./chatbot-canonical";
import { chatbotSha256 } from "./chatbot-sha256";

export const activationScopes = ["GENERAL", "COMMERCIAL", "FLOW", "BINDING"] as const;
export type ActivationScope = typeof activationScopes[number];
export class ChatbotActivationError extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); this.name = "ChatbotActivationError"; }
}
export function activationRequire(value: unknown, code: string, status = 409): asserts value {
  if (!value) throw new ChatbotActivationError(code,status);
}
export const activationFingerprint = (value: unknown) => chatbotSha256(canonicalChatbotValue(value));
export type ActivationMutation = { scope: ActivationScope; targetId?: string; enabled: boolean;
  expectedRevision: number; requestId: string; confirmed: boolean; reason: string | null };
export function parseActivationMutation(raw: unknown): ActivationMutation {
  activationRequire(raw && typeof raw === "object" && !Array.isArray(raw),"INVALID_REQUEST",400);
  const value = { ...raw } as Record<string,unknown>;
  activationRequire(Object.keys(value).every(key => ["scope","targetId","enabled","expectedRevision","requestId","confirmed","reason"].includes(key)),"INVALID_REQUEST",400);
  activationRequire(activationScopes.includes(value.scope as ActivationScope) && typeof value.enabled === "boolean","INVALID_REQUEST",400);
  activationRequire(typeof value.requestId === "string" && /^[a-z0-9_-]{1,120}$/i.test(value.requestId),"INVALID_REQUEST",400);
  activationRequire(Number.isSafeInteger(value.expectedRevision) && Number(value.expectedRevision)>=0 && Number(value.expectedRevision)<=2147483647,"INVALID_REVISION",400);
  const targeted = value.scope === "FLOW" || value.scope === "BINDING";
  activationRequire(targeted ? typeof value.targetId === "string" && /^[a-z0-9_-]{1,120}$/i.test(value.targetId) : value.targetId === undefined,"INVALID_TARGET",400);
  activationRequire(!value.enabled || value.confirmed === true,"EXPLICIT_CONFIRMATION_REQUIRED",400);
  activationRequire(value.reason == null || typeof value.reason === "string" && value.reason.length<=500 && !/[\u0000-\u001f]/.test(value.reason),"INVALID_REASON",400);
  return { scope:value.scope as ActivationScope, ...(targeted?{targetId:value.targetId as string}:{}), enabled:value.enabled,
    expectedRevision:Number(value.expectedRevision),requestId:value.requestId,confirmed:value.confirmed===true,reason:typeof value.reason==="string"?value.reason.trim()||null:null };
}
export function nextActivationEpoch(value: bigint) {
  activationRequire(value>=BigInt(0) && value<BigInt("9223372036854775807"),"EPOCH_EXHAUSTED");
  return value+BigInt(1);
}
export function nextActivationRevision(value: number) {
  activationRequire(Number.isSafeInteger(value) && value>=0 && value<2147483647,"REVISION_EXHAUSTED");
  return value+1;
}
