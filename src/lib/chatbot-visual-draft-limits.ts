import type { EditorDocument } from "./chatbot-visual-editor";

// These are editing limits. The executable contract remains in validateChatbotDefinition.
export const draftLimits = {
  blocks: 100,
  choices: 12,
  message: 4096,
  variable: 128,
  listButton: 80,
  optionTitle: 96,
  optionDescription: 200,
  conditionValue: 400,
  captureMagnitude: 1_000_000,
  coordinateMagnitude: 1_000_000,
  bytes: 512 * 1024
} as const;

// The request repeats document keys for each block and adds the name, revision and viewport.
export const maxDraftRequestBytes = draftLimits.bytes + 8 * 1024;

export function isDraftCaptureLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= draftLimits.captureMagnitude;
}

export function draftParts(document: EditorDocument) {
  return {
    content: JSON.stringify({ entryId: document.entryId, steps: document.blocks.map(block => block.step) }),
    geometry: { triggerPosition: document.triggerPosition, positions: document.blocks.map(block => block.position) }
  };
}

export function draftDocumentBytes({ content, geometry }: ReturnType<typeof draftParts>) {
  // A fixed allowance inside the request limit covers the separately bounded viewport.
  return new TextEncoder().encode(content + JSON.stringify({ ...geometry, viewport: null })).byteLength;
}
