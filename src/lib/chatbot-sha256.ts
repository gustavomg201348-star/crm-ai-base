import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Same UTF-8 / hexadecimal contract as Node createHash, usable by the pure planner in a browser.
export function chatbotSha256(value: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(value)));
}
