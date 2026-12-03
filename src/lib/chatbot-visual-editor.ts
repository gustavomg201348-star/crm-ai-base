import { validateChatbotDefinition, type ChatbotDefinition, type ChatbotStep } from "./chatbot-definition";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { connectionHandle, createVisualEdge, definitionToVisualGraph, stepConnections, VISUAL_TRIGGER_ID } from "./chatbot-visual-graph";
import { flowNodeHeight, FLOW_NODE_WIDTH, layoutVisualGraph } from "./chatbot-visual-layout";
import { validateDraftStep } from "./chatbot-visual-draft";
import { draftDocumentBytes, draftLimits, draftParts } from "./chatbot-visual-draft-limits";
import type { FlowNode, VisualGraph } from "./chatbot-visual-types";

export type Point = { x: number; y: number };
export type EditorBlock = { step: ChatbotStep; position: Point };
// Incomplete strings/connections belong only to this document, never to a published definition.
export type EditorDocument = { entryId: string | null; blocks: EditorBlock[]; triggerPosition: Point };
export type EditorIssue = { blockId?: string; code: string; message: string };
export type EditorHistory = { original: EditorDocument; present: EditorDocument; past: EditorDocument[]; future: EditorDocument[]; group?: string };
export type EditorCommand =
  | { kind: "add"; type: ChatbotStep["type"]; position?: Point }
  | { kind: "remove" | "duplicate"; id: string }
  | { kind: "update"; id: string; step: ChatbotStep; group?: string }
  | { kind: "move"; id: string; position: Point }
  | { kind: "entry"; id: string }
  | { kind: "connect"; source: string; handle: string; target: string }
  | { kind: "disconnect"; source: string; handle: string }
  | { kind: "reconnect"; source: string; handle: string; target: string; previousSource: string; previousHandle: string }
  | { kind: "undo" | "redo" | "restore" | "empty" | "arrange" | "endGroup" };

const HISTORY_LIMIT = 60;
const clone = <T,>(value: T): T => structuredClone(value);
const documentKey = (value: unknown) => canonicalChatbotValue(JSON.parse(JSON.stringify(value)));
const equal = (a: unknown, b: unknown) => documentKey(a) === documentKey(b);
function requireEditor(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
function checkedPosition(position: Point) {
  requireEditor(Number.isFinite(position.x) && Number.isFinite(position.y) && Math.abs(position.x) <= draftLimits.coordinateMagnitude && Math.abs(position.y) <= draftLimits.coordinateMagnitude, "Posição inválida.");
  return { ...position };
}

export function emptyEditorDocument(): EditorDocument { return { entryId: null, blocks: [], triggerPosition: { x: 40, y: 120 } }; }

export function createEditorHistory(definition: unknown): EditorHistory {
  const originalDefinition = validateChatbotDefinition(definition);
  const graph = layoutVisualGraph(definitionToVisualGraph(originalDefinition));
  const original: EditorDocument = { entryId: originalDefinition.entryStepId,
    triggerPosition: { ...graph.nodes.find(node => node.id === VISUAL_TRIGGER_ID)!.position },
    blocks: graph.nodes.flatMap(node => node.data.kind === "step" ? [{ step: clone(node.data.step), position: { ...node.position } }] : []) };
  return { original, present: clone(original), past: [], future: [] };
}

export function editorIsDirty(history: EditorHistory) { return !equal(history.original, history.present); }

function nextBlockId(document: EditorDocument, type: ChatbotStep["type"]) {
  const ids = new Set(document.blocks.map(block => block.step.id));
  let index = 1;
  while (ids.has(`${type.toLowerCase()}_${index}`)) index++;
  return `${type.toLowerCase()}_${index}`;
}

function defaultStep(type: ChatbotStep["type"], id: string): ChatbotStep {
  switch (type) {
    case "TEXT": return { id, type, text: "", next: "" };
    case "BUTTONS": return { id, type, text: "", options: [{ id: "option_1", title: "", next: "" }] };
    case "LIST": return { id, type, text: "", buttonText: "Ver opções", options: [{ id: "option_1", title: "", next: "" }] };
    case "INPUT": return { id, type, text: "", variable: "", maxLength: 500, next: "" };
    case "CONDITION": return { id, type, variable: "", branches: [{ equals: "", next: "" }], otherwise: "" };
    case "END": return { id, type };
    case "HANDOFF": return { id, type, queue: "DEFAULT" };
    default: throw new Error("Tipo de bloco inválido.");
  }
}

function freePosition(document: EditorDocument, step: ChatbotStep, preferred: Point): Point {
  const heightOf = (value: ChatbotStep) => flowNodeHeight({ id: value.id, type: "step", position: { x: 0, y: 0 }, data: { kind: "step", step: value, order: 0 } });
  const height = heightOf(step);
  const occupied = [{ position: document.triggerPosition, height: 120 }, ...document.blocks.map(block => ({ position: block.position, height: heightOf(block.step) }))];
  for (let index = 0; index <= 400; index++) {
    const point = { x: preferred.x + (index % 4) * (FLOW_NODE_WIDTH + 48), y: preferred.y + Math.floor(index / 4) * (height + 48) };
    const overlaps = occupied.some(block => point.x < block.position.x + FLOW_NODE_WIDTH + 24 && point.x + FLOW_NODE_WIDTH + 24 > block.position.x &&
      point.y < block.position.y + block.height + 24 && point.y + height + 24 > block.position.y);
    if (!overlaps) return checkedPosition(point);
  }
  throw new Error("Não foi possível encontrar uma posição livre.");
}

function setConnection(document: EditorDocument, source: string, handle: string, target: string) {
  requireEditor(!target || document.blocks.some(block => block.step.id === target), "Destino inexistente.");
  if (source === VISUAL_TRIGGER_ID) {
    requireEditor(handle === "trigger:0", "Conexão de início inválida.");
    document.entryId = target || null;
    return;
  }
  const step = document.blocks.find(block => block.step.id === source)?.step;
  requireEditor(step, "Bloco de origem inexistente.");
  const port = stepConnections(step).find(link => connectionHandle(link.kind, link.index) === handle);
  requireEditor(port, "Saída inexistente.");
  if ("next" in step && port.kind === "next") step.next = target;
  else if ("options" in step && port.kind === "option") step.options[port.index].next = target;
  else if (step.type === "CONDITION" && port.kind === "branch") step.branches[port.index].next = target;
  else if (step.type === "CONDITION" && port.kind === "otherwise") step.otherwise = target;
  else throw new Error("Saída inválida.");
}

export function reduceEditor(history: EditorHistory, command: EditorCommand): EditorHistory {
  if (command.kind === "endGroup") return { ...history, group: undefined };
  if (command.kind === "undo") {
    if (!history.past.length) return history;
    return { ...history, present: clone(history.past[history.past.length - 1]), past: history.past.slice(0, -1),
      future: [clone(history.present), ...history.future].slice(0, HISTORY_LIMIT), group: undefined };
  }
  if (command.kind === "redo") {
    if (!history.future.length) return history;
    return { ...history, present: clone(history.future[0]), future: history.future.slice(1),
      past: [...history.past, clone(history.present)].slice(-HISTORY_LIMIT), group: undefined };
  }
  let next = clone(history.present);
  if (command.kind === "restore") next = clone(history.original);
  else if (command.kind === "empty") next = emptyEditorDocument();
  else if (command.kind === "arrange") {
    const graph = layoutVisualGraph(editorDocumentToGraph(next));
    next.triggerPosition = { ...graph.nodes.find(node => node.id === VISUAL_TRIGGER_ID)!.position };
    next.blocks.forEach(block => { block.position = { ...graph.nodes.find(node => node.id === block.step.id)!.position }; });
  } else if (command.kind === "add" || command.kind === "duplicate") {
    requireEditor(next.blocks.length < draftLimits.blocks, "Limite de 100 blocos atingido.");
    const previous = command.kind === "duplicate" ? next.blocks.find(block => block.step.id === command.id) : undefined;
    if (command.kind === "duplicate") requireEditor(previous, "Bloco inexistente.");
    const type = command.kind === "add" ? command.type : previous!.step.type;
    const id = nextBlockId(next, type);
    const step = previous ? { ...clone(previous.step), id } : defaultStep(type, id);
    const preferred = previous ? { x: previous.position.x + FLOW_NODE_WIDTH + 48, y: previous.position.y }
      : command.kind === "add" && command.position ? checkedPosition(command.position) : { x: 440, y: 80 };
    const position = freePosition(next, step, preferred);
    next.blocks.push({ step, position });
    if (next.blocks.length === 1) next.entryId = id;
  } else if (command.kind === "remove") {
    next.blocks = next.blocks.filter(block => block.step.id !== command.id);
    if (next.entryId === command.id) next.entryId = null;
    for (const block of next.blocks) for (const link of stepConnections(block.step)) {
      if (link.target === command.id) setConnection(next, block.step.id, connectionHandle(link.kind, link.index), "");
    }
  } else if (command.kind === "update") {
    const block = next.blocks.find(item => item.step.id === command.id);
    requireEditor(block && command.step.id === block.step.id && command.step.type === block.step.type, "Bloco inválido.");
    try { block.step = validateDraftStep(command.step); }
    catch { throw new Error("Campo inválido ou fora do limite de edição do rascunho."); }
  } else if (command.kind === "move") {
    if (command.id === VISUAL_TRIGGER_ID) next.triggerPosition = checkedPosition(command.position);
    else { const block = next.blocks.find(item => item.step.id === command.id); requireEditor(block, "Bloco inexistente."); block.position = checkedPosition(command.position); }
  } else if (command.kind === "entry") {
    requireEditor(next.blocks.some(block => block.step.id === command.id), "Etapa inicial inexistente.");
    next.entryId = command.id;
  } else if (command.kind === "connect") setConnection(next, command.source, command.handle, command.target);
  else if (command.kind === "disconnect") setConnection(next, command.source, command.handle, "");
  else if (command.kind === "reconnect") {
    setConnection(next, command.previousSource, command.previousHandle, "");
    setConnection(next, command.source, command.handle, command.target);
  }
  if (equal(history.present, next)) return history;
  requireEditor(draftDocumentBytes(draftParts(next)) <= draftLimits.bytes, "Limite local do documento atingido. Reduza o conteúdo antes de continuar.");
  const group = command.kind === "update" ? command.group : undefined;
  return { ...history, present: next, past: group && group === history.group ? history.past
    : [...history.past, clone(history.present)].slice(-HISTORY_LIMIT), future: [], group };
}

export function editorDocumentToGraph(document: EditorDocument, editable = false, issues: EditorIssue[] = []): VisualGraph {
  const ids = new Set(document.blocks.map(block => block.step.id));
  const nodes: FlowNode[] = [{ id: VISUAL_TRIGGER_ID, type: "trigger", position: { ...document.triggerPosition }, data: { kind: "trigger", editable } },
    ...document.blocks.map(({ step, position }, order): FlowNode => ({ id: step.id, type: "step", position: { ...position },
      data: { kind: "step", step: clone(step), order, editable, entry: document.entryId === step.id,
        issues: issues.filter(issue => issue.blockId === step.id).map(issue => issue.message) } }))];
  const edges = document.blocks.flatMap(block => stepConnections(block.step).filter(link => ids.has(link.target)).map(link =>
    createVisualEdge(block.step.id, link.target, link.kind, link.index, link.label)));
  if (document.entryId && ids.has(document.entryId)) edges.unshift(createVisualEdge(VISUAL_TRIGGER_ID, document.entryId, "trigger", 0, "Inicio"));
  return { schemaVersion: 1, nodes: nodes.map(node => {
    const height = flowNodeHeight(node);
    return { ...node, zIndex: 10, width: FLOW_NODE_WIDTH, height, style: { width: FLOW_NODE_WIDTH, height } };
  }), edges };
}

export function validateEditorDocument(document: EditorDocument): { issues: EditorIssue[]; definition: ChatbotDefinition | null } {
  const issues: EditorIssue[] = [];
  const add = (code: string, message: string, blockId?: string) => { issues.push({ code, message, blockId }); };
  const ids = new Set(document.blocks.map(block => block.step.id));
  const edges = new Map(document.blocks.map(block => [block.step.id, stepConnections(block.step).map(link => link.target).filter(target => ids.has(target))]));
  if (!document.blocks.length) add("EMPTY", "O fluxo não possui blocos.");
  if (!document.entryId || !ids.has(document.entryId)) add("ENTRY", "Etapa inicial não definida.");
  const required = (value: string, label: string, maximum: number, id: string) => {
    if (!value.trim()) add("REQUIRED", `${label}: preenchimento obrigatório.`, id);
    else if (Array.from(value).length > maximum) add("LENGTH", `${label}: limite de ${maximum} caracteres.`, id);
  };
  for (const { step } of document.blocks) {
    if ("text" in step) required(step.text, "Mensagem", 1024, step.id);
    if ("variable" in step && (step.type !== "BUTTONS" || step.variable)) {
      required(step.variable ?? "", "Variável", 64, step.id);
      if (step.variable && !/^[a-z][a-z0-9_-]{0,63}$/.test(step.variable)) add("VARIABLE", "Nome de variável inválido.", step.id);
    }
    if (step.type === "INPUT" && (!Number.isInteger(step.maxLength) || step.maxLength < 1 || step.maxLength > 2000)) add("LENGTH", "Limite da resposta: de 1 a 2000 caracteres.", step.id);
    if (step.type === "LIST") required(step.buttonText, "Botão da lista", 20, step.id);
    if ("options" in step) {
      const maximum = step.type === "BUTTONS" ? 3 : 10;
      if (!step.options.length || step.options.length > maximum) add("OPTIONS", `Quantidade de opções: de 1 a ${maximum}.`, step.id);
      step.options.forEach(option => {
        required(option.title, "Título da opção", step.type === "BUTTONS" ? 20 : 24, step.id);
        if (option.description !== undefined) required(option.description, "Descrição", 72, step.id);
      });
    }
    if (step.type === "CONDITION") {
      if (!step.branches.length || step.branches.length > 10) add("BRANCHES", "Quantidade de condições: de 1 a 10.", step.id);
      step.branches.forEach(branch => required(branch.equals, "Valor da condição", 200, step.id));
      if (new Set(step.branches.map(branch => branch.equals)).size !== step.branches.length) add("DUPLICATE", "Condições com valores repetidos.", step.id);
    }
    for (const link of stepConnections(step)) if (!ids.has(link.target)) add("CONNECTION", `Conexão ausente: ${link.label || "próxima etapa"}.`, step.id);
  }
  const reachable = new Set<string>();
  const visitReachable = (id: string) => { if (reachable.has(id) || !ids.has(id)) return; reachable.add(id); edges.get(id)?.forEach(visitReachable); };
  if (document.entryId) visitReachable(document.entryId);
  ids.forEach(id => { if (!reachable.has(id)) {
    const connected = Array.from(edges.values()).some(destinations => destinations.includes(id));
    add("UNREACHABLE", connected ? "Etapa inalcançável a partir do início." : "Bloco desconectado do início.", id);
  } });
  const visited = new Set<string>(), path: string[] = [], cycles = new Set<string>();
  const visitCycle = (id: string) => {
    const index = path.indexOf(id);
    if (index >= 0) { path.slice(index).forEach(item => cycles.add(item)); return; }
    if (visited.has(id)) return;
    visited.add(id); path.push(id); edges.get(id)?.forEach(visitCycle); path.pop();
  };
  ids.forEach(visitCycle);
  cycles.forEach(id => add("CYCLE", "Ciclo inválido neste caminho.", id));
  if (!document.blocks.some(block => reachable.has(block.step.id) && ["END", "HANDOFF"].includes(block.step.type))) add("TERMINAL", "Nenhum encerramento ou atendimento humano alcançável.");
  let definition: ChatbotDefinition | null = null;
  try { definition = validateChatbotDefinition({ schemaVersion: 1, entryStepId: document.entryId ?? "", steps: document.blocks.map(block => clone(block.step)) }); }
  catch { if (!issues.length) add("CONTRACT", "Definição incompatível com o contrato: revise limites e campos."); }
  return { issues, definition: issues.length ? null : definition };
}
