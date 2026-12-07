import { canonicalChatbotValue } from "./chatbot-canonical";
import { chatbotSha256 } from "./chatbot-sha256";
import { normalizeButtonPayload } from "./meta-whatsapp";

export class TriggerBindingError extends Error {
  constructor(readonly code: string, readonly status = 422) { super(code); }
}
export function triggerRequire(value: unknown, code: string, status = 422): asserts value {
  if (!value) throw new TriggerBindingError(code, status);
}
export function triggerReference(value: unknown): asserts value is string {
  triggerRequire(typeof value === "string" && /^[a-z0-9_-]{1,120}$/i.test(value), "INVALID_REFERENCE", 400);
}
export function triggerFingerprint(value: unknown) { return chatbotSha256(canonicalChatbotValue(value)); }

export function templateTriggerOptions(template: {
  wabaId: string; name: string; language: string; metaTemplateId: string | null; components: string;
}) {
  let components: unknown;
  try { components = JSON.parse(template.components); } catch { throw new TriggerBindingError("INVALID_TEMPLATE"); }
  triggerRequire(Array.isArray(components), "INVALID_TEMPLATE");
  const groups = components.filter(item => item && item.type === "BUTTONS");
  triggerRequire(groups.length === 1 && Array.isArray(groups[0].buttons), "INVALID_TEMPLATE");
  const buttons = groups[0].buttons as Array<{ type?: unknown; text?: unknown }>;
  triggerRequire(buttons.length > 0 && buttons.length <= 10, "INVALID_TEMPLATE");
  const options = buttons.flatMap((button, index) => {
    if (button?.type !== "QUICK_REPLY") return [];
    triggerRequire(typeof button.text === "string" && button.text.trim() && button.text.length <= 256, "INVALID_TEMPLATE");
    return [{ index, title: button.text, payload: normalizeButtonPayload(button.text, index) }];
  });
  triggerRequire(options.length && new Set(options.map(option => option.payload)).size === options.length, "AMBIGUOUS_TRIGGER");
  const fingerprint = triggerFingerprint({ wabaId: template.wabaId, name: template.name, language: template.language,
    metaTemplateId: template.metaTemplateId, components });
  return { options, fingerprint };
}

export type TriggerMutation = {
  action: "CREATE" | "EDIT" | "ARCHIVE"; requestId: string; expectedRevision: number; bindingId?: string;
  campaignId?: string; flowId?: string; flowVersionId?: string; buttonIndex?: number; templateFingerprint?: string;
};
export function parseTriggerMutation(raw: unknown): TriggerMutation {
  triggerRequire(raw && typeof raw === "object" && !Array.isArray(raw), "INVALID_REQUEST", 400);
  const value = { ...raw } as Record<string, unknown>;
  const common = ["action", "requestId", "expectedRevision", "bindingId"];
  const keys = value.action === "ARCHIVE" ? common : [...common, "campaignId", "flowId", "flowVersionId", "buttonIndex", "templateFingerprint"];
  triggerRequire(Object.keys(value).every(key => keys.includes(key)), "INVALID_REQUEST", 400);
  triggerRequire(["CREATE", "EDIT", "ARCHIVE"].includes(String(value.action)), "INVALID_ACTION", 400);
  triggerReference(value.requestId);
  triggerRequire(Number.isSafeInteger(value.expectedRevision) && Number(value.expectedRevision) >= 0 &&
    Number(value.expectedRevision) < 2_147_483_647, "INVALID_REVISION", 400);
  if (value.action === "CREATE") triggerRequire(value.bindingId === undefined && value.expectedRevision === 0, "INVALID_REQUEST", 400);
  else triggerReference(value.bindingId);
  if (value.action !== "ARCHIVE") {
    for (const field of ["campaignId", "flowId", "flowVersionId"]) triggerReference(value[field]);
    triggerRequire(Number.isInteger(value.buttonIndex) && Number(value.buttonIndex) >= 0 && Number(value.buttonIndex) <= 9, "INVALID_BUTTON", 400);
    triggerRequire(typeof value.templateFingerprint === "string" && /^[a-f0-9]{64}$/.test(value.templateFingerprint), "INVALID_FINGERPRINT", 400);
  }
  return value as TriggerMutation;
}
