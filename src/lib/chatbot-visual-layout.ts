import { graphlib, layout } from "@dagrejs/dagre";
import type { FlowNode, VisualGraph } from "./chatbot-visual-types";
import { stepConnections } from "./chatbot-visual-graph";

export const FLOW_NODE_WIDTH = 288;
export function flowNodeHeight(node: FlowNode) {
  if (node.data.kind === "trigger") return 120;
  const step = node.data.step;
  const rows = stepConnections(step).filter(link => link.kind !== "next").length;
  return 150 + rows * 36 + (step.type === "LIST" || step.type === "END" ? 36 : 0);
}

export function layoutVisualGraph(input: VisualGraph): VisualGraph {
  const graph = new graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: "LR", nodesep: 64, ranksep: 160, marginx: 40, marginy: 40 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of input.nodes) graph.setNode(node.id, { width: FLOW_NODE_WIDTH, height: flowNodeHeight(node) });
  for (const edge of input.edges) graph.setEdge(edge.source, edge.target, {}, edge.id);
  layout(graph);
  return { ...input, edges: input.edges.map(edge => ({ ...edge })), nodes: input.nodes.map(node => {
    const position = graph.node(node.id);
    const height = flowNodeHeight(node);
    return { ...node, width: FLOW_NODE_WIDTH, height, style: { width: FLOW_NODE_WIDTH, height },
      position: { x: position.x - FLOW_NODE_WIDTH / 2, y: position.y - height / 2 } };
  }) };
}
