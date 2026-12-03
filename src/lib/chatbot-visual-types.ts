import type { Edge, Node } from "@xyflow/react";
import type { ChatbotStep } from "./chatbot-definition";

type EditorPresentation = { editable?: boolean; entry?: boolean; issues?: string[]; simulationState?: "current" | "visited" };
export type StepData = { kind: "step"; step: ChatbotStep; order: number } & EditorPresentation;
export type TriggerData = { kind: "trigger" } & EditorPresentation;
export type FlowNode = Node<StepData | TriggerData, "step" | "trigger">;
export type LinkData = { kind: "next" | "option" | "branch" | "otherwise" | "trigger"; index: number };
export type FlowEdge = Edge<LinkData>;
export type VisualGraph = { schemaVersion: 1; nodes: FlowNode[]; edges: FlowEdge[] };
