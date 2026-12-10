import { ManualTextIntentController } from "./manual-text-intent-client";

/** Same single-flight/opaque-ID lifecycle as text, with a separate storage namespace. No files are persisted. */
export function createManualMediaIntentController(namespace: string, storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">,
  uuid = () => crypto.randomUUID()) {
  return new ManualTextIntentController(namespace, storage, uuid, "qevora:manual-media:");
}
