import assert from "node:assert/strict";
import test from "node:test";
import { hydrateDraft, serializeDraft } from "./chatbot-visual-draft";
import { draftDocumentBytes, draftLimits, draftParts } from "./chatbot-visual-draft-limits";
import { draftViewportIsDirty, draftViewportState, reduceDraftViewport } from "./chatbot-visual-draft-viewport";
import type { ChatbotStep } from "./chatbot-definition";
import { emptyEditorDocument, reduceEditor, validateEditorDocument, type EditorHistory } from "./chatbot-visual-editor";
import { validateChatbotDefinition } from "./chatbot-definition";

test("keeps incomplete semantics and layout separate and reopens the exact document", () => {
  const document = emptyEditorDocument();
  document.blocks.push({ step: { id: "text_1", type: "TEXT", text: "", next: "" }, position: { x: 36, y: 81 } });
  const viewport = { x: 24, y: 32, zoom: 0.75 };
  const { content, layout } = serializeDraft(document, viewport);
  assert.deepEqual(Object.keys(JSON.parse(content)), ["entryId", "steps"]);
  assert.deepEqual(Object.keys(JSON.parse(layout)), ["triggerPosition", "positions", "viewport"]);
  assert.deepEqual(hydrateDraft(content, layout), { document, viewport });
  assert.throws(() => validateChatbotDefinition(JSON.parse(content)));
});

test("rejects invalid references, duplicate blocks, unexpected fields and out-of-bounds layout", () => {
  const empty = emptyEditorDocument();
  const step = { id: "text_1", type: "TEXT", text: "", next: "" } as const;
  const block = { step, position: { x: 0, y: 0 } };
  for (const value of [
    { ...empty, tenant: "spoofed" }, { ...empty, entryId: "missing" },
    { ...empty, blocks: [block, block] }, { ...empty, blocks: [{ ...block, step: { ...step, next: "missing" } }] },
    { ...empty, blocks: [{ ...block, step: { ...step, text: "x".repeat(draftLimits.message + 1) } }] },
    { ...empty, blocks: Array.from({ length: 101 }, (_, i) => ({ ...block, step: { ...step, id: "text_" + i } })) },
    { ...empty, blocks: [{ ...block, position: { x: Infinity, y: 0 } }] }
  ]) assert.throws(() => serializeDraft(value, null), /INVALID_DRAFT/);
  assert.throws(() => serializeDraft(empty, { x: 0, y: 0, zoom: 100 }), /INVALID_DRAFT/);
});

test("keeps draft connections and distinct positions through serialization", () => {
  const document = { ...emptyEditorDocument(), entryId: "text_1", blocks: [
    { step: { id: "text_1", type: "TEXT", text: "Olá", next: "end_1" }, position: { x: 20, y: 40 } },
    { step: { id: "end_1", type: "END" }, position: { x: 30, y: 200 } }
  ] };
  const saved = serializeDraft(document, null);
  assert.deepEqual(hydrateDraft(saved.content, saved.layout), { document, viewport: null });
});

test("the editor and draft storage accept provisional field values at the same limits", () => {
  const document = emptyEditorDocument();
  let history: EditorHistory = { original: document, present: document, past: [], future: [] };
  const options = Array.from({ length: draftLimits.choices }, (_, i) => ({
    id: "option_" + i, title: "x".repeat(draftLimits.optionTitle), next: ""
  }));
  const text = "🚀".repeat(draftLimits.message / 2);
  const variable = "x".repeat(draftLimits.variable);
  const steps: ChatbotStep[] = [
    { id: "text_1", type: "TEXT", text, next: "" },
    { id: "input_1", type: "INPUT", text, variable, maxLength: -12.5, next: "" },
    { id: "buttons_1", type: "BUTTONS", text, variable, options },
    { id: "list_1", type: "LIST", text, buttonText: "x".repeat(draftLimits.listButton),
      options: options.map(option => ({ ...option, description: "x".repeat(draftLimits.optionDescription) })) },
    { id: "condition_1", type: "CONDITION", variable, otherwise: "",
      branches: options.map(() => ({ equals: "x".repeat(draftLimits.conditionValue), next: "" })) }
  ];
  for (const step of steps) {
    history = reduceEditor(history, { kind: "add", type: step.type });
    history = reduceEditor(history, { kind: "update", id: step.id, step });
  }
  const saved = serializeDraft(history.present, null);
  assert.deepEqual(hydrateDraft(saved.content, saved.layout).document, history.present);
  assert.equal(validateEditorDocument(history.present).definition, null);
  const tooLong = { id: "text_1", type: "TEXT", text: text + "x", next: "" } as const;
  assert.throws(() => reduceEditor(history, { kind: "update", id: tooLong.id, step: tooLong }), /limite/);
  assert.throws(() => validateChatbotDefinition({ schemaVersion: 1, entryStepId: "input_1", steps }));
  for (const value of [null, "10", Infinity, draftLimits.captureMagnitude + 1]) {
    const input = { id: "input_1", type: "INPUT", text, variable, next: "", maxLength: value };
    assert.throws(() => serializeDraft({ ...document, blocks: [{ step: input, position: { x: 0, y: 0 } }] }, null));
  }
});

test("the exact UTF-8 document budget agrees in editing and storage regardless of viewport", () => {
  const document = emptyEditorDocument();
  for (let i = 0; i < 63; i++) {
    document.blocks.push({ step: { id: "text_" + i, type: "TEXT", text: "á".repeat(draftLimits.message), next: "" },
      position: { x: i, y: 0 } });
  }
  const step = { id: "text_last", type: "TEXT", text: "", next: "" } as const;
  document.blocks.push({ step, position: { x: 0, y: 0 } });
  const remaining = draftLimits.bytes - draftDocumentBytes(draftParts(document));
  assert.ok(remaining > 0 && remaining < draftLimits.message);
  const history = { original: document, present: document, past: [], future: [] };
  const exact = reduceEditor(history, { kind: "update", id: step.id, step: { ...step, text: "x".repeat(remaining) } }).present;
  const viewport = { x: -999999.75, y: 999999.75, zoom: 1.8 };
  const saved = serializeDraft(exact, viewport);
  assert.deepEqual(hydrateDraft(saved.content, saved.layout), { document: exact, viewport });
  const tooBig = { ...step, text: "x".repeat(remaining + 1) };
  assert.throws(() => reduceEditor(history, { kind: "update", id: step.id, step: tooBig }), /Limite local/);
  assert.throws(() => serializeDraft({ ...document, blocks: [...document.blocks.slice(0, -1),
    { step: tooBig, position: { x: 0, y: 0 } }] }, viewport), /INVALID_DRAFT/);
});

test("initial fitting is clean, while pan or zoom alone is dirty", () => {
  const origin = { x: 40, y: 80, zoom: 0.9 };
  const automaticFit = reduceDraftViewport(draftViewportState(null), { kind: "move", viewport: origin });
  const initial = reduceDraftViewport(automaticFit, { kind: "initialize", viewport: origin });
  assert.equal(draftViewportIsDirty(initial), false);
  for (const change of [{ x: 41 }, { y: 81 }, { zoom: 0.8 }]) {
    const moved = reduceDraftViewport(initial, { kind: "move", viewport: { ...origin, ...change } });
    assert.equal(draftViewportIsDirty(moved), true);
    assert.equal(draftViewportIsDirty(reduceDraftViewport(moved, { kind: "move", viewport: origin })), false);
  }
});

test("saving the submitted viewport leaves subsequent movement local and reopening is clean", () => {
  const original = { x: 1, y: 2, zoom: 1 };
  const submitted = { x: 4, y: 5, zoom: 0.8 };
  const latest = { x: 6, y: 7, zoom: 0.7 };
  let state = draftViewportState(original);
  state = reduceDraftViewport(state, { kind: "move", viewport: submitted });
  state = reduceDraftViewport(state, { kind: "move", viewport: latest });
  state = reduceDraftViewport(state, { kind: "save", viewport: submitted });
  assert.deepEqual(state, { baseline: submitted, current: latest });
  assert.equal(draftViewportIsDirty(state), true);
  const committed = reduceDraftViewport(state, { kind: "save", viewport: latest });
  assert.equal(draftViewportIsDirty(committed), false);
  assert.deepEqual(draftViewportState(submitted), { baseline: submitted, current: submitted });
  assert.equal(draftViewportIsDirty(draftViewportState(submitted)), false);
});
