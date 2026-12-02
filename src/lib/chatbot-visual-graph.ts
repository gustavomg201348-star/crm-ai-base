import { validateChatbotDefinition, type ChatbotDefinition, type ChatbotStep } from "./chatbot-definition";
import type { FlowEdge, FlowNode, LinkData, VisualGraph } from "./chatbot-visual-types";

export const VISUAL_TRIGGER_ID = "__visual_trigger__";

export function stepConnections(step: ChatbotStep): Array<{ target: string; label: string; kind: LinkData["kind"]; index: number }> {
  if ("next" in step) return [{ target: step.next, label: "", kind: "next", index: 0 }];
  if ("options" in step) return step.options.map((option, index) => ({ target: option.next, label: option.title, kind: "option", index }));
  if (step.type === "CONDITION") return [
    ...step.branches.map((branch, index) => ({ target: branch.next, label: branch.equals, kind: "branch" as const, index })),
    { target: step.otherwise, label: "Caso contrario", kind: "otherwise", index: 0 }
  ];
  return [];
}

export function connectionHandle(kind: LinkData["kind"], index: number) { return `${kind}:${index}`; }

export function createVisualEdge(source: string, target: string, kind: LinkData["kind"], index: number, label: string): FlowEdge {
  return { id: JSON.stringify([source, kind, index]), source, target, sourceHandle: connectionHandle(kind, index),
    targetHandle: "in", data: { kind, index }, label, type: "smoothstep", reconnectable: false,
    style: { stroke: kind === "otherwise" ? "#64748b" : kind === "branch" ? "#a16207" : "#94a3b8", strokeWidth: 1.5 },
    labelStyle: { fill: "#334155", fontSize: 11 }, labelBgStyle: { fill: "#ffffff", fillOpacity: 0.96 },
    labelBgPadding: [6, 4], labelBgBorderRadius: 4 };
}

export function definitionToVisualGraph(input: unknown): VisualGraph {
  const definition = validateChatbotDefinition(input);
  return { schemaVersion: 1, nodes: [
    { id: VISUAL_TRIGGER_ID, type: "trigger", position: { x: 0, y: 0 }, draggable: true, data: { kind: "trigger" } },
    ...definition.steps.map((step, order): FlowNode => ({ id: step.id, type: "step", position: { x: 0, y: 0 }, data: { kind: "step", step, order } }))
  ], edges: [createVisualEdge(VISUAL_TRIGGER_ID, definition.entryStepId, "trigger", 0, "Inicio"),
    ...definition.steps.flatMap(step => stepConnections(step).map(link => createVisualEdge(step.id, link.target, link.kind, link.index, link.label)))] };
}

// Layout is never serialized into the executable contract. Edges, not cached next fields, determine destinations.
export function visualGraphToDefinition(graph: VisualGraph): ChatbotDefinition {
  const invalid = (): never => { throw new Error("INVALID_VISUAL_GRAPH"); };
  if (!graph || graph.schemaVersion !== 1 || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) ||
      graph.nodes.length < 2 || graph.nodes.length > 101 || graph.edges.length > 1101) invalid();
  const ids = new Set(graph.nodes.map(node => node.id));
  if (ids.size !== graph.nodes.length) invalid();
  const trigger = graph.nodes.filter(node => node.id === VISUAL_TRIGGER_ID);
  if (trigger.length !== 1 || trigger[0].type !== "trigger" || trigger[0].data.kind !== "trigger") invalid();
  const nodes = graph.nodes.filter(node => node.id !== VISUAL_TRIGGER_ID);
  const ordered = nodes.map(node => {
    if (node.type !== "step" || node.data.kind !== "step" || node.id !== node.data.step.id || !Number.isInteger(node.data.order)) return invalid();
    return node.data;
  }).sort((a, b) => a.order - b.order);
  if (ordered.some((data, index) => data.order !== index)) invalid();
  const edgeIds = new Set<string>();
  const links = new Map<string, FlowEdge>();
  for (const link of graph.edges) {
    const data = link.data;
    if (!data) return invalid();
    if (!ids.has(link.source) || !ids.has(link.target) || link.target === VISUAL_TRIGGER_ID ||
        link.targetHandle !== "in" || link.sourceHandle !== connectionHandle(data.kind, data.index) ||
        edgeIds.has(link.id)) invalid();
    edgeIds.add(link.id);
    const key = JSON.stringify([link.source, data.kind, data.index]);
    if (links.has(key)) invalid();
    links.set(key, link);
  }
  const take = (source: string, kind: LinkData["kind"], index: number) => {
    const key = JSON.stringify([source, kind, index]);
    const link = links.get(key);
    if (!link) return invalid();
    links.delete(key);
    return link.target;
  };
  const entryStepId = take(VISUAL_TRIGGER_ID, "trigger", 0);
  const steps = ordered.map(({ step }) => {
    const result: ChatbotStep = structuredClone(step);
    if ("next" in result) result.next = take(result.id, "next", 0);
    else if ("options" in result) result.options.forEach((option, index) => { option.next = take(result.id, "option", index); });
    else if (result.type === "CONDITION") {
      result.branches.forEach((branch, index) => { branch.next = take(result.id, "branch", index); });
      result.otherwise = take(result.id, "otherwise", 0);
    }
    return result;
  });
  if (links.size) invalid();
  return validateChatbotDefinition({ schemaVersion: 1, entryStepId, steps });
}
