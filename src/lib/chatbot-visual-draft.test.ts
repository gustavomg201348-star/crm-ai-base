import assert from "node:assert/strict";
import test from "node:test";
import { hydrateDraft, serializeDraft } from "./chatbot-visual-draft";
import { emptyEditorDocument } from "./chatbot-visual-editor";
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
    { ...empty, blocks: [{ ...block, step: { ...step, text: "x".repeat(1025) } }] },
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
