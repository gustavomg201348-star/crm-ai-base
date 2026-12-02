import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";
import { validateChatbotDefinition, type ChatbotStep } from "./chatbot-definition";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { visualGraphToDefinition, VISUAL_TRIGGER_ID } from "./chatbot-visual-graph";
import { createEditorHistory, editorDocumentToGraph, editorIsDirty, reduceEditor, validateEditorDocument } from "./chatbot-visual-editor";

const base = () => ({ schemaVersion: 1, entryStepId: "hello", steps: [
  { id: "hello", type: "TEXT", text: "Synthetic", next: "end" }, { id: "end", type: "END" }
] });
const copy = () => createEditorHistory(base());

test("every allowed block is created independently with unique IDs and no original mutation", () => {
  const source = base(), before = structuredClone(source);
  let state = reduceEditor(createEditorHistory(source), { kind: "empty" });
  for (const type of ["TEXT", "BUTTONS", "LIST", "INPUT", "CONDITION", "HANDOFF", "END"] as const) {
    state = reduceEditor(state, { kind: "add", type });
    assert.equal(state.present.blocks[state.present.blocks.length - 1].step.type, type);
  }
  assert.equal(state.present.blocks.length, 7);
  assert.equal(new Set(state.present.blocks.map(b => b.step.id)).size, 7);
  assert.deepEqual(source, before);
  assert.deepEqual(state.original, copy().original);
  assert.throws(() => reduceEditor(state, { kind: "add", type: "AI" as never }));
});

test("duplication preserves content/options but generates a new block ID without incoming links", () => {
  let state = createEditorHistory(buildCltQualificationDefinition());
  const original = structuredClone(state.present.blocks[0].step);
  for (let i = 0; i < 5; i++) state = reduceEditor(state, { kind: "duplicate", id: original.id });
  const duplicate = state.present.blocks[state.present.blocks.length - 1].step;
  assert.notEqual(duplicate.id, original.id);
  assert.deepEqual({ ...duplicate, id: original.id }, original);
  assert.equal(new Set(state.present.blocks.map(b => b.step.id)).size, state.present.blocks.length);
  assert(validateEditorDocument(state.present).issues.some(issue => issue.blockId === duplicate.id && issue.code === "UNREACHABLE"));
});

test("deletion clears incoming destinations and entry without deleting options or other fields", () => {
  let state = createEditorHistory(buildCltQualificationDefinition());
  const before = state.present.blocks[0].step;
  state = reduceEditor(state, { kind: "remove", id: "competitor" });
  const after = state.present.blocks[0].step;
  assert(before.type === "BUTTONS" && after.type === "BUTTONS");
  assert.deepEqual(after.options.map(o => o.id), before.options.map(o => o.id));
  assert.equal(after.options[0].next, "");
  assert.equal(after.options[1].next, before.options[1].next);
  state = reduceEditor(state, { kind: "remove", id: "proposal" });
  assert.equal(state.present.entryId, null);
  assert.equal(editorDocumentToGraph(state.present).edges.some(e => e.target === "competitor" || e.target === "proposal"), false);
});

test("connect, disconnect, reconnect and initial step are atomic and undoable", () => {
  let state = copy();
  state = reduceEditor(state, { kind: "disconnect", source: "hello", handle: "next:0" });
  assert(validateEditorDocument(state.present).issues.some(i => i.code === "CONNECTION"));
  state = reduceEditor(state, { kind: "connect", source: "hello", handle: "next:0", target: "end" });
  assert(validateEditorDocument(state.present).definition);
  const before = structuredClone(state);
  assert.throws(() => reduceEditor(state, { kind: "reconnect", previousSource: "hello", previousHandle: "next:0", source: "hello", handle: "next:0", target: "missing" }));
  assert.deepEqual(state, before);
  state = reduceEditor(state, { kind: "reconnect", previousSource: "hello", previousHandle: "next:0", source: "hello", handle: "next:0", target: "hello" });
  assert(validateEditorDocument(state.present).issues.some(i => i.code === "CYCLE"));
  state = reduceEditor(state, { kind: "undo" });
  assert(validateEditorDocument(state.present).definition);
  state = reduceEditor(state, { kind: "connect", source: VISUAL_TRIGGER_ID, handle: "trigger:0", target: "end" });
  assert.equal(state.present.entryId, "end");
  state = reduceEditor(state, { kind: "disconnect", source: VISUAL_TRIGGER_ID, handle: "trigger:0" });
  assert.equal(state.present.entryId, null);
  assert.throws(() => reduceEditor(state, { kind: "connect", source: "end", handle: "next:0", target: "hello" }));
});

test("editing options, descriptions, branches and order keeps each destination attached", () => {
  let state = createEditorHistory({ schemaVersion: 1, entryStepId: "list", steps: [
    { id: "list", type: "LIST", text: "Synthetic", buttonText: "Choose", options: [
      { id: "b", title: "B", description: "Details", next: "condition" }, { id: "a", title: "A", next: "end" }
    ] },
    { id: "condition", type: "CONDITION", variable: "answer", branches: [{ equals: "z", next: "end" }, { equals: "a", next: "end" }], otherwise: "end" },
    { id: "end", type: "END" }
  ] });
  const list = state.present.blocks[0].step; assert(list.type === "LIST");
  state = reduceEditor(state, { kind: "update", id: list.id, step: { ...list, options: [...list.options].reverse() } });
  const condition = state.present.blocks[1].step; assert(condition.type === "CONDITION");
  state = reduceEditor(state, { kind: "update", id: condition.id, step: { ...condition, branches: [...condition.branches].reverse() } });
  const definition = validateEditorDocument(state.present).definition!;
  assert(definition);
  assert.deepEqual(visualGraphToDefinition(editorDocumentToGraph(state.present)), definition);
  const result = definition.steps[0]; assert(result.type === "LIST");
  assert.deepEqual(result.options, [...list.options].reverse());
  const branch = definition.steps[1]; assert(branch.type === "CONDITION");
  assert.deepEqual(branch.branches, [...condition.branches].reverse());
  assert.equal(branch.otherwise, condition.otherwise);
});

test("undo/redo includes text, geometry, duplication, deletion, empty and restore", () => {
  let state = copy();
  const initial = structuredClone(state.present);
  const step = state.present.blocks[0].step;
  assert(step.type === "TEXT");
  state = reduceEditor(state, { kind: "update", id: "hello", step: { ...step, text: "Changed" } });
  state = reduceEditor(state, { kind: "move", id: "hello", position: { x: 20, y: 30 } });
  state = reduceEditor(state, { kind: "duplicate", id: "hello" });
  state = reduceEditor(state, { kind: "remove", id: "end" });
  state = reduceEditor(state, { kind: "empty" });
  const empty = structuredClone(state.present);
  for (let i = 0; i < 5; i++) state = reduceEditor(state, { kind: "undo" });
  assert.deepEqual(state.present, initial);
  assert.equal(editorIsDirty(state), false);
  for (let i = 0; i < 5; i++) state = reduceEditor(state, { kind: "redo" });
  assert.deepEqual(state.present, empty);
  assert.equal(editorIsDirty(state), true);
  state = reduceEditor(state, { kind: "restore" });
  assert.deepEqual(state.present, initial);
  state = reduceEditor(state, { kind: "undo" });
  assert.deepEqual(state.present, empty);
});

test("field coalescing is bounded and a new edit clears redo", () => {
  let state = copy();
  for (let i = 0; i < 50; i++) {
    const step = state.present.blocks[0].step; assert(step.type === "TEXT");
    state = reduceEditor(state, { kind: "update", id: "hello", step: { ...step, text: `Value ${i}` }, group: "hello:text" });
  }
  assert.equal(state.past.length, 1);
  state = reduceEditor(state, { kind: "undo" });
  assert.deepEqual(state.present, copy().present);
  state = reduceEditor(state, { kind: "add", type: "END" });
  assert.equal(state.future.length, 0);
  for (let i = 0; i < 90; i++) state = reduceEditor(state, { kind: "move", id: "hello", position: { x: i, y: i } });
  assert.equal(state.past.length, 60);
  assert.throws(() => reduceEditor(state, { kind: "move", id: "hello", position: { x: Infinity, y: 0 } }));
});

test("an incomplete document is renderable but never an executable definition", () => {
  let state = reduceEditor(copy(), { kind: "empty" });
  assert.equal(editorDocumentToGraph(state.present).nodes.length, 1);
  assert.equal(validateEditorDocument(state.present).definition, null);
  for (const code of ["EMPTY", "ENTRY", "TERMINAL"]) assert(validateEditorDocument(state.present).issues.some(issue => issue.code === code));
  state = reduceEditor(state, { kind: "add", type: "INPUT" });
  for (const code of ["REQUIRED", "CONNECTION", "TERMINAL"]) assert(validateEditorDocument(state.present).issues.some(issue => issue.code === code));
  const graph = editorDocumentToGraph(state.present, true, validateEditorDocument(state.present).issues);
  assert.equal(graph.nodes[1].data.kind, "step");
  assert(graph.nodes[1].data.issues?.length);
  assert.throws(() => visualGraphToDefinition(graph));
});

test("unreachable nodes and cycles are diagnosed while the original stays valid", () => {
  let state = reduceEditor(copy(), { kind: "add", type: "END" });
  assert(validateEditorDocument(state.present).issues.some(issue => issue.code === "UNREACHABLE"));
  state = reduceEditor(state, { kind: "connect", source: "hello", handle: "next:0", target: "hello" });
  assert(validateEditorDocument(state.present).issues.some(issue => issue.blockId === "hello" && issue.code === "CYCLE"));
  assert(validateEditorDocument(state.original).definition);
});

test("too many buttons/options/conditions and empty fields remain invalid under the original validator", () => {
  for (const type of ["BUTTONS", "LIST", "CONDITION"] as const) {
    let state = reduceEditor(copy(), { kind: "add", type });
    const step = state.present.blocks[state.present.blocks.length - 1].step;
    const invalid = step.type === "CONDITION" ? { ...step, branches: Array.from({ length: 11 }, (_, i) => ({ equals: String(i), next: "end" })) }
      : "options" in step ? { ...step, options: Array.from({ length: type === "BUTTONS" ? 4 : 11 }, (_, i) => ({ id: `option_${i}`, title: String(i), next: "end" })) } : step;
    state = reduceEditor(state, { kind: "update", id: step.id, step: invalid });
    const result = validateEditorDocument(state.present);
    assert.equal(result.definition, null);
    assert(result.issues.some(issue => ["OPTIONS", "BRANCHES"].includes(issue.code)));
  }
});

test("final semantic authority catches constraints beyond detailed visual diagnostics", () => {
  const state = copy();
  const malformed = structuredClone(state.present);
  malformed.blocks[0].step = { ...malformed.blocks[0].step, unexpected: "unknown field" } as unknown as ChatbotStep;
  assert.equal(validateEditorDocument(malformed).definition, null);
  assert(validateEditorDocument(malformed).issues.some(issue => issue.code === "CONTRACT"));
});

test("CLT definition keeps exact canonical identity through edits, undo, layout and conversion", () => {
  const source = buildCltQualificationDefinition(), before = canonicalChatbotValue(source);
  let state = createEditorHistory(source);
  state = reduceEditor(state, { kind: "move", id: "proposal", position: { x: 2, y: 3 } });
  state = reduceEditor(state, { kind: "arrange" });
  assert.equal(canonicalChatbotValue(validateEditorDocument(state.present).definition), before);
  assert.equal(canonicalChatbotValue(visualGraphToDefinition(editorDocumentToGraph(state.present))), before);
  assert.equal(canonicalChatbotValue(source), before);
  assert.equal(canonicalChatbotValue(validateEditorDocument(state.original).definition), before);
  validateChatbotDefinition(source);
});

test("a complete seven-type flow can be constructed from an empty local document", () => {
  let state = reduceEditor(copy(), { kind: "empty" });
  for (const type of ["TEXT", "INPUT", "CONDITION", "BUTTONS", "LIST", "HANDOFF", "END"] as const) state = reduceEditor(state, { kind: "add", type });
  const content: Record<string, Record<string, unknown>> = {
    text_1: { text: "Synthetic welcome" }, input_1: { text: "Answer", variable: "answer" },
    condition_1: { variable: "answer", branches: [{ equals: "a", next: "" }, { equals: "b", next: "" }] },
    buttons_1: { text: "Choose", options: [{ id: "option_1", title: "Continue", next: "" }] },
    list_1: { text: "List", buttonText: "View", options: [{ id: "option_1", title: "Continue", next: "" }] }
  };
  for (const block of [...state.present.blocks]) {
    const patch = content[block.step.id];
    if (patch) state = reduceEditor(state, { kind: "update", id: block.step.id, step: { ...block.step, ...patch } as ChatbotStep });
  }
  for (const [source, handle, target] of [
    ["text_1", "next:0", "input_1"], ["input_1", "next:0", "condition_1"],
    ["condition_1", "branch:0", "buttons_1"], ["condition_1", "branch:1", "end_1"], ["condition_1", "otherwise:0", "handoff_1"],
    ["buttons_1", "option:0", "list_1"], ["list_1", "option:0", "handoff_1"]
  ]) state = reduceEditor(state, { kind: "connect", source, handle, target });
  const result = validateEditorDocument(state.present);
  assert.deepEqual(result.issues, []);
  assert(result.definition);
  assert.deepEqual(visualGraphToDefinition(editorDocumentToGraph(state.present)), result.definition);
  assert.equal(result.definition.steps.length, 7);
  assert.deepEqual(state.original, copy().original);
});

test("new and duplicate blocks choose non-overlapping positions and the hard block limit is bounded", () => {
  let state = reduceEditor(copy(), { kind: "empty" });
  for (let index = 0; index < 10; index++) state = reduceEditor(state, { kind: "add", type: "TEXT", position: { x: 440, y: 80 } });
  state = reduceEditor(state, { kind: "duplicate", id: "text_1" });
  const nodes = editorDocumentToGraph(state.present).nodes.filter(node => node.id !== VISUAL_TRIGGER_ID);
  for (const node of nodes) for (const other of nodes) {
    if (node.id === other.id) continue;
    assert(node.position.x + node.width! <= other.position.x || other.position.x + other.width! <= node.position.x ||
      node.position.y + node.height! <= other.position.y || other.position.y + other.height! <= node.position.y);
  }
  while (state.present.blocks.length < 100) state = reduceEditor(state, { kind: "add", type: "END" });
  assert.throws(() => reduceEditor(state, { kind: "add", type: "END" }));
  assert.throws(() => reduceEditor(state, { kind: "duplicate", id: "text_1" }));
});

test("editor modules have no persistence, transport, execution or API writes", () => {
  const files = ["src/lib/chatbot-visual-editor.ts", "src/app/components/automation/chatbot-visual/ChatbotFlowEditor.tsx", "src/app/components/automation/chatbot-visual/EditorBlockPanel.tsx"];
  const source = files.map(path => readFileSync(path, "utf8")).join("\n");
  assert.doesNotMatch(source, /\bfetch\s*\(|localStorage|sessionStorage|\/api\/|chatbot-clt-runtime|execution-engine|foundation\.service|\bprisma\b|indexedDB/);
  assert.match(source, /window\.confirm/);
  assert.match(source, /beforeunload/);
  assert.match(readFileSync(".github/workflows/ci.yml", "utf8"), /chatbot-visual-editor\.test\.ts/);
  assert.match(readFileSync("src/app/api/chatbot/center/route.ts", "utf8"), /requireCompanyAdmin\(session\)/);
});

test("oversized local documents fail before recording history and leave the original intact", () => {
  const state = copy(), before = structuredClone(state);
  const step = state.present.blocks[0].step; assert(step.type === "TEXT");
  assert.throws(() => reduceEditor(state, { kind: "update", id: "hello", step: { ...step, text: "x".repeat(600_000) } }));
  assert.deepEqual(state, before);
});

test("object property order alone is not an unsaved edit; array order and geometry remain meaningful", () => {
  const state = copy();
  const step = state.present.blocks[0].step; assert(step.type === "TEXT");
  const result = reduceEditor(state, { kind: "update", id: step.id, step: { next: step.next, text: step.text, type: step.type, id: step.id } });
  assert.equal(result, state);
  assert.equal(editorIsDirty(result), false);
  assert.equal(editorIsDirty(reduceEditor(result, { kind: "move", id: step.id, position: { x: 0, y: 0 } })), true);
});
