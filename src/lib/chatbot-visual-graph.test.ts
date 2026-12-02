import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { definitionToVisualGraph, visualGraphToDefinition, VISUAL_TRIGGER_ID } from "./chatbot-visual-graph";
import { layoutVisualGraph } from "./chatbot-visual-layout";
import { validateChatbotDefinition, type ChatbotDefinition } from "./chatbot-definition";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";
import { canonicalChatbotValue } from "./chatbot-canonical";

const definition: ChatbotDefinition = {
  schemaVersion: 1, entryStepId: "intro", steps: [
    { id: "intro", type: "TEXT", text: "Synthetic message", next: "choices" },
    { id: "choices", type: "BUTTONS", text: "Choose", variable: "choice", options: [
      { id: "z", title: "Last first", next: "list" }, { id: "a", title: "First last", next: "input" }
    ] },
    { id: "list", type: "LIST", text: "List", buttonText: "View", options: [
      { id: "row_b", title: "B", description: "Synthetic description", next: "input" },
      { id: "row_a", title: "A", next: "condition" }
    ] },
    { id: "input", type: "INPUT", text: "Answer", variable: "answer", maxLength: 500, next: "condition" },
    { id: "condition", type: "CONDITION", variable: "answer", branches: [
      { equals: "z", next: "end" }, { equals: "a", next: "end" }
    ], otherwise: "handoff" },
    { id: "end", type: "END" }, { id: "handoff", type: "HANDOFF", queue: "DEFAULT" }
  ]
};

test("all seven types round trip without loss, including order, ids, descriptions and otherwise", () => {
  const graph = definitionToVisualGraph(definition);
  assert.deepEqual(visualGraphToDefinition(graph), definition);
  assert.deepEqual(graph.nodes.filter(n => n.data.kind === "step").map(n => n.id), definition.steps.map(s => s.id));
  assert.equal(graph.nodes.length, 8);
  assert.deepEqual(graph.edges.filter(e => e.source === "condition").map(e => [e.data?.kind, e.target, e.label]),
    [["branch", "end", "z"], ["branch", "end", "a"], ["otherwise", "handoff", "Caso contrario"]]);
  assert.equal(new Set(graph.edges.map(e => e.id)).size, graph.edges.length);
});

test("existing CLT definition survives conversion with identical canonical fingerprint input", () => {
  const clt = buildCltQualificationDefinition();
  assert.equal(canonicalChatbotValue(visualGraphToDefinition(layoutVisualGraph(definitionToVisualGraph(clt)))), canonicalChatbotValue(clt));
});

test("array order is independent of graph render order and geometry never enters definition", () => {
  const graph = layoutVisualGraph(definitionToVisualGraph(definition));
  graph.nodes.reverse(); graph.edges.reverse();
  for (const node of graph.nodes) { node.position = { x: 999, y: -999 }; node.selected = true; }
  assert.deepEqual(visualGraphToDefinition(graph), definition);
  assert.equal(JSON.stringify(visualGraphToDefinition(graph)).includes("position"), false);
  assert.equal(JSON.stringify(visualGraphToDefinition(graph)).includes(VISUAL_TRIGGER_ID), false);
});

test("inverse conversion uses edges and rejects changed connectivity that violates the contract", () => {
  const graph = definitionToVisualGraph(definition);
  const edge = graph.edges.find(e => e.source === "choices" && e.data?.index === 0)!;
  edge.target = "input";
  // list becomes unreachable, so a structurally plausible graph must still fail semantic validation.
  assert.throws(() => visualGraphToDefinition(graph));
  const valid = definitionToVisualGraph(definition);
  valid.edges.find(e => e.source === "condition" && e.data?.kind === "branch" && e.data.index === 0)!.target = "handoff";
  const round = visualGraphToDefinition(valid);
  assert.equal(round.steps.find(s => s.type === "CONDITION")?.branches[0].next, "handoff");
});

test("input and graph data are never aliased or mutated by conversion or layout", () => {
  const before = structuredClone(definition);
  const graph = definitionToVisualGraph(definition), saved = structuredClone(graph);
  layoutVisualGraph(graph);
  assert.deepEqual(graph, saved);
  const restored = visualGraphToDefinition(graph);
  const step = restored.steps[0]; if (step.type === "TEXT") step.text = "Changed only in result";
  assert.deepEqual(definition, before); assert.deepEqual(graph, saved);
});

test("layout is deterministic, finite and non-overlapping for each block pair", () => {
  const graph = definitionToVisualGraph(definition);
  const positioned = layoutVisualGraph(graph);
  assert.deepEqual(positioned, layoutVisualGraph(graph));
  for (const node of positioned.nodes) {
    assert(Number.isFinite(node.position.x) && Number.isFinite(node.position.y));
    for (const other of positioned.nodes) {
      if (node.id === other.id) continue;
      assert(node.position.x + node.width! <= other.position.x || other.position.x + other.width! <= node.position.x ||
        node.position.y + node.height! <= other.position.y || other.position.y + other.height! <= node.position.y);
    }
  }
});

test("maximum definition size in steps and a ten-option list retain every destination", () => {
  const steps: ChatbotDefinition["steps"] = Array.from({ length: 99 }, (_, index) => ({
    id: `step_${index}`, type: "TEXT" as const, text: "Synthetic", next: index === 98 ? "end" : `step_${index + 1}`
  }));
  steps.push({ id: "end", type: "END" });
  const maximum = { schemaVersion: 1, entryStepId: "step_0", steps };
  const graph = layoutVisualGraph(definitionToVisualGraph(maximum));
  assert.equal(graph.nodes.length, 101);
  assert.deepEqual(visualGraphToDefinition(graph), maximum);
  const list = { schemaVersion: 1, entryStepId: "menu", steps: [
    { id: "menu", type: "LIST", text: "Choose", buttonText: "View", options: Array.from({ length: 10 }, (_, index) => ({
      id: `option_${index}`, title: `Option ${index}`, next: "end"
    })) }, { id: "end", type: "END" }
  ] };
  const listGraph = definitionToVisualGraph(list);
  assert.equal(listGraph.edges.filter(edge => edge.source === "menu").length, 10);
  assert.deepEqual(visualGraphToDefinition(layoutVisualGraph(listGraph)), list);
});

for (const invalid of [null, {}, { ...definition, entryStepId: "missing" }, { ...definition, layout: {} },
  { ...definition, steps: [...definition.steps, definition.steps[0]] },
  { schemaVersion: 1, entryStepId: "loop", steps: [{ id: "loop", type: "TEXT", text: "Cycle", next: "loop" }] }]) {
  test("invalid definition is rejected: " + JSON.stringify(invalid).slice(0, 80), () => assert.throws(() => definitionToVisualGraph(invalid)));
}

for (const scenario of ["missing edge", "extra edge", "duplicate node", "duplicate slot", "wrong handle", "dangling", "cycle", "missing trigger", "wrong order"] as const) {
  test("unsafe visual graph is rejected: " + scenario, () => {
    const graph = definitionToVisualGraph(definition);
    if (scenario === "missing edge") graph.edges.pop();
    if (scenario === "extra edge") graph.edges.push({ ...graph.edges[0], id: "extra", source: "end" });
    if (scenario === "duplicate node") graph.nodes.push(graph.nodes[1]);
    if (scenario === "duplicate slot") graph.edges.push({ ...graph.edges[1], id: "another" });
    if (scenario === "wrong handle") graph.edges[1].sourceHandle = "other";
    if (scenario === "dangling") graph.edges[1].target = "absent";
    if (scenario === "cycle") graph.edges[1].target = "intro";
    if (scenario === "missing trigger") graph.nodes.shift();
    if (scenario === "wrong order" && graph.nodes[1].data.kind === "step") graph.nodes[1].data.order = 100;
    assert.throws(() => visualGraphToDefinition(graph));
  });
}

test("UTF-8 byte limit has browser-safe parity with Buffer, including surrogate replacement", () => {
  for (const text of ["ASCII", "\u00e7\u00e3", "\ud83d\ude00", "\ud800"]) {
    const json = JSON.stringify({ text });
    assert.equal(new TextEncoder().encode(json).byteLength, Buffer.byteLength(json));
  }
  validateChatbotDefinition(definition);
  assert.throws(() => validateChatbotDefinition({ ...definition, steps: [{ id: "intro", type: "TEXT", text: "a".repeat(65537), next: "end" }, { id: "end", type: "END" }] }));
});

test("viewer has no writes, execution imports, connectors, deletes or persistence", () => {
  const base = "src/app/components/automation/chatbot-visual/";
  const sources = ["ChatbotFlowViewer.tsx", "FlowNodes.tsx", "FlowDetailsPanel.tsx"].map(f => readFileSync(base + f, "utf8")).join("\n");
  assert.doesNotMatch(sources, /\bfetch\s*\(|localStorage|sessionStorage|chatbot-clt-runtime|execution-engine|foundation\.service|\/api\/|\bprisma\b/);
  assert.match(sources, /nodesConnectable=\{false\}/);
  assert.match(sources, /edgesReconnectable=\{false\}/);
  assert.match(sources, /deleteKeyCode=\{null\}/);
  assert.doesNotMatch(sources, /onConnect=|onEdgesChange=|onReconnect=/);
  assert.match(readFileSync("src/app/api/chatbot/center/route.ts", "utf8"), /requireCompanyAdmin\(session\)/);
  assert.match(readFileSync(".github/workflows/ci.yml", "utf8"), /chatbot-visual-graph\.test\.ts/);
});
