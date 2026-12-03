import type { ChatbotStep } from "./chatbot-definition";
import type { EditorDocument, Point } from "./chatbot-visual-editor";
import { draftDocumentBytes, draftLimits, draftParts, isDraftCaptureLimit } from "./chatbot-visual-draft-limits";
import type { DraftViewport } from "./chatbot-visual-draft-viewport";

type RecordValue = Record<string, unknown>;

function invalid(): never { throw new Error("INVALID_DRAFT"); }
export function draftRecord(value: unknown, keys: readonly string[]): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) invalid();
  return value as RecordValue;
}
function boundedString(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max) invalid();
  return value;
}
function identifier(value: unknown, allowEmpty = false): string {
  if (allowEmpty && value === "") return "";
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value) || /\d{7}/.test(value)) invalid();
  return value;
}
function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  return value;
}
function coordinate(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > draftLimits.coordinateMagnitude) invalid();
  return value;
}
function point(value: unknown): Point {
  const p = draftRecord(value, ["x", "y"]);
  return { x: coordinate(p.x), y: coordinate(p.y) };
}
function viewportOf(value: unknown): DraftViewport | null {
  if (value === null) return null;
  const view = draftRecord(value, ["x", "y", "zoom"]);
  if (typeof view.zoom !== "number" || !Number.isFinite(view.zoom) || view.zoom < 0.1 || view.zoom > 1.8) invalid();
  return { x: coordinate(view.x), y: coordinate(view.y), zoom: view.zoom };
}

export function validateDraftStep(value: unknown): ChatbotStep {
  const fields: Record<string, string[]> = {
    TEXT: ["text", "next"], INPUT: ["text", "next", "variable", "maxLength"],
    BUTTONS: ["text", "variable", "options"], LIST: ["text", "buttonText", "options"],
    CONDITION: ["variable", "branches", "otherwise"], END: [], HANDOFF: ["queue"]
  };
  const type = (value as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || !Object.prototype.hasOwnProperty.call(fields, type)) invalid();
  const step = draftRecord(value, ["id", "type", ...fields[type]]);
  const id = identifier(step.id);
  switch (type) {
    case "TEXT":
      return { id, type, text: boundedString(step.text, draftLimits.message), next: identifier(step.next, true) };
    case "INPUT": {
      const length = step.maxLength;
      if (!isDraftCaptureLimit(length)) invalid();
      return { id, type, text: boundedString(step.text, draftLimits.message), next: identifier(step.next, true),
        variable: boundedString(step.variable, draftLimits.variable), maxLength: length };
    }
    case "BUTTONS":
    case "LIST": {
      const options = list(step.options, draftLimits.choices).map(value => {
        const option = draftRecord(value, type === "LIST" ? ["id", "title", "next", "description"] : ["id", "title", "next"]);
        return { id: identifier(option.id), title: boundedString(option.title, draftLimits.optionTitle),
          next: identifier(option.next, true), ...(option.description === undefined ? {} : { description: boundedString(option.description, draftLimits.optionDescription) }) };
      });
      if (new Set(options.map(option => option.id)).size !== options.length) invalid();
      const text = boundedString(step.text, draftLimits.message);
      return type === "LIST" ? { id, type, text, options, buttonText: boundedString(step.buttonText, draftLimits.listButton) } :
        { id, type, text, options, ...(step.variable === undefined ? {} : { variable: boundedString(step.variable, draftLimits.variable) }) };
    }
    case "CONDITION":
      return { id, type, variable: boundedString(step.variable, draftLimits.variable), otherwise: identifier(step.otherwise, true),
        branches: list(step.branches, draftLimits.choices).map(value => {
          const branch = draftRecord(value, ["equals", "next"]);
          return { equals: boundedString(branch.equals, draftLimits.conditionValue), next: identifier(branch.next, true) };
        }) };
    case "HANDOFF":
      if (step.queue !== "DEFAULT") invalid();
      return { id, type, queue: "DEFAULT" };
    case "END":
      return { id, type };
    default:
      return invalid();
  }
}

export function serializeDraft(document: unknown, viewport: unknown) {
  const raw = draftRecord(document, ["entryId", "triggerPosition", "blocks"]);
  const entryId = raw.entryId === null ? null : identifier(raw.entryId);
  const blocks = list(raw.blocks, draftLimits.blocks).map(value => {
    const block = draftRecord(value, ["step", "position"]);
    return { step: validateDraftStep(block.step), position: point(block.position) };
  });
  const ids = new Set(blocks.map(({ step }) => step.id));
  if (ids.size !== blocks.length || (entryId && !ids.has(entryId))) invalid();
  for (const { step } of blocks) {
    const destinations = "next" in step ? [step.next] : "options" in step ? step.options.map(option => option.next) :
      "branches" in step ? [...step.branches.map(branch => branch.next), step.otherwise] : [];
    if (destinations.some(target => target && !ids.has(target))) invalid();
  }
  const parts = draftParts({ entryId, blocks, triggerPosition: point(raw.triggerPosition) });
  if (draftDocumentBytes(parts) > draftLimits.bytes) invalid();
  return { content: parts.content, layout: JSON.stringify({ ...parts.geometry, viewport: viewportOf(viewport) }) };
}

export function hydrateDraft(content: string, layout: string) {
  const semantic = JSON.parse(content);
  const visual = JSON.parse(layout);
  if (!Array.isArray(semantic.steps) || !Array.isArray(visual.positions) || semantic.steps.length !== visual.positions.length) invalid();
  const document: EditorDocument = {
    entryId: semantic.entryId, triggerPosition: visual.triggerPosition,
    blocks: semantic.steps.map((step: ChatbotStep, index: number) => ({ step, position: visual.positions[index] }))
  };
  const viewport: DraftViewport | null = visual.viewport;
  serializeDraft(document, viewport);
  return { document, viewport };
}
