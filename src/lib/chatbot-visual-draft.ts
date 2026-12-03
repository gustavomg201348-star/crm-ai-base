import type { ChatbotStep } from "./chatbot-definition";
import type { EditorDocument, Point } from "./chatbot-visual-editor";

export type DraftViewport = Point & { zoom: number };
export const maxDraftBytes = 512 * 1024;

type RecordValue = Record<string, unknown>;

function invalid(): never { throw new Error("INVALID_DRAFT"); }
export function draftRecord(value: unknown, keys: readonly string[]): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) invalid();
  return value as RecordValue;
}
function boundedString(value: unknown, max: number): string {
  if (typeof value !== "string" || Array.from(value).length > max) invalid();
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
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1_000_000) invalid();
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

function stepOf(value: unknown): ChatbotStep {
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
      return { id, type, text: boundedString(step.text, 1024), next: identifier(step.next, true) };
    case "INPUT": {
      const length = step.maxLength;
      if (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > 2000) invalid();
      return { id, type, text: boundedString(step.text, 1024), next: identifier(step.next, true),
        variable: boundedString(step.variable, 64), maxLength: length };
    }
    case "BUTTONS":
    case "LIST": {
      const options = list(step.options, type === "BUTTONS" ? 3 : 10).map(value => {
        const option = draftRecord(value, type === "LIST" ? ["id", "title", "next", "description"] : ["id", "title", "next"]);
        return { id: identifier(option.id), title: boundedString(option.title, type === "LIST" ? 24 : 20),
          next: identifier(option.next, true), ...(option.description === undefined ? {} : { description: boundedString(option.description, 72) }) };
      });
      if (new Set(options.map(option => option.id)).size !== options.length) invalid();
      const text = boundedString(step.text, 1024);
      return type === "LIST" ? { id, type, text, options, buttonText: boundedString(step.buttonText, 20) } :
        { id, type, text, options, ...(step.variable === undefined ? {} : { variable: boundedString(step.variable, 64) }) };
    }
    case "CONDITION":
      return { id, type, variable: boundedString(step.variable, 64), otherwise: identifier(step.otherwise, true),
        branches: list(step.branches, 10).map(value => {
          const branch = draftRecord(value, ["equals", "next"]);
          return { equals: boundedString(branch.equals, 200), next: identifier(branch.next, true) };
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
  const blocks = list(raw.blocks, 100).map(value => {
    const block = draftRecord(value, ["step", "position"]);
    return { step: stepOf(block.step), position: point(block.position) };
  });
  const ids = new Set(blocks.map(({ step }) => step.id));
  if (ids.size !== blocks.length || (entryId && !ids.has(entryId))) invalid();
  for (const { step } of blocks) {
    const destinations = "next" in step ? [step.next] : "options" in step ? step.options.map(option => option.next) :
      "branches" in step ? [...step.branches.map(branch => branch.next), step.otherwise] : [];
    if (destinations.some(target => target && !ids.has(target))) invalid();
  }
  const content = JSON.stringify({ entryId, steps: blocks.map(block => block.step) });
  const layout = JSON.stringify({
    triggerPosition: point(raw.triggerPosition), positions: blocks.map(block => block.position), viewport: viewportOf(viewport)
  });
  if (new TextEncoder().encode(content + layout).byteLength > maxDraftBytes) invalid();
  return { content, layout };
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
