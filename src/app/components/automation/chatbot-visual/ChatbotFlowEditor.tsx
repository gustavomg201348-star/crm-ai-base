"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Background, BackgroundVariant, MarkerType, MiniMap, ReactFlow, ReactFlowProvider, useNodesInitialized, useNodesState, useReactFlow, type Connection } from "@xyflow/react";
import { BookOpen, CheckCircle2, Eye, FilePlus2, Focus, GitBranch, Info, LockKeyhole, Maximize2, Minimize2, Minus, Pencil, Play, Plus, Redo2, RotateCcw, Trash2, TriangleAlert, Undo2, X } from "lucide-react";
import { createEditorHistory, editorDocumentToGraph, editorIsDirty, reduceEditor, validateEditorDocument, type EditorCommand, type EditorHistory } from "@/lib/chatbot-visual-editor";
import { draftLimits } from "@/lib/chatbot-visual-draft-limits";
import { draftViewportIsDirty, draftViewportState, reduceDraftViewport, type DraftViewport } from "@/lib/chatbot-visual-draft-viewport";
import { createSimulationViewportWork } from "@/lib/chatbot-simulation-viewport";
import type { ChatbotStep } from "@/lib/chatbot-definition";
import { VISUAL_TRIGGER_ID } from "@/lib/chatbot-visual-graph";
import type { FlowEdge, FlowNode } from "@/lib/chatbot-visual-types";
import { EditorBlockPanel, Destinations } from "./EditorBlockPanel";
import { DraftRequestError, draftMutation, draftRequest, type VisualDraft } from "./draft-client";
import type { EditorDocument } from "@/lib/chatbot-visual-editor";
import { ChatbotPublicationHistory } from "./ChatbotPublicationHistory";
import { usePublicationHistory } from "./publication-client";
import type { VisualVersionSummary } from "@/lib/chatbot-visual-publication";
import { FlowDetailsPanel } from "./FlowDetailsPanel";
import { nodeTypes, stepPresentation } from "./FlowNodes";
import { replyToSimulation, restartSimulation, startSimulation, stopSimulation, type Simulation } from "@/lib/chatbot-visual-simulator";
import { SimulationPanel } from "./SimulationPanel";
import "@xyflow/react/dist/style.css";
import "./flow-viewer.css";
import "./flow-editor.css";
import "./flow-simulator.css";

type Props = { definition?: unknown; draft?: VisualDraft; simulateOnOpen?: boolean; flowName: string; versionLabel: string; triggerLabel: string; onClose: () => void; onSaved?: () => void; onPublished?: () => void; onCopyVersion?: (version: VisualVersionSummary) => void; onReload?: () => Promise<void> };
type State = { history: EditorHistory; error: string };
function reducer(state: State, command: EditorCommand | { kind: "saved"; document: EditorDocument }): State {
  if (command.kind === "saved") return { ...state, history: { ...state.history, original: command.document, group: undefined } };
  try { return { history: reduceEditor(state.history, command), error: "" }; }
  catch (error) { return { ...state, error: error instanceof Error ? error.message : "Alteracao local invalida." }; }
}

export default function ChatbotFlowEditor(props: Props) {
  const initial = useMemo(() => { try { return props.draft ? { original: props.draft.document, present: structuredClone(props.draft.document), past: [], future: [] } : createEditorHistory(props.definition); } catch { return null; } }, [props.definition, props.draft]);
  if (!initial) return <div className="q-flow-backdrop"><div className="q-flow-dialog" role="dialog" aria-modal="true" aria-label="Definição inválida">
    <button type="button" onClick={props.onClose} aria-label="Fechar editor"><X size={20} /></button><p className="q-flow-invalid" role="alert">A definição original não é válida para edição.</p>
  </div></div>;
  return <ReactFlowProvider><EditorCanvas {...props} initial={initial} /></ReactFlowProvider>;
}

function EditorCanvas({ initial, draft, simulateOnOpen, flowName, versionLabel, triggerLabel, onClose, onSaved, onPublished, onCopyVersion, onReload }: Props & { initial: EditorHistory }) {
  const [{ history, error }, dispatch] = useReducer(reducer, initial, history => ({ history, error: "" }));
  const [mode, setMode] = useState<"view" | "edit">("edit");
  const [simulation, setSimulation] = useState<{ session: Simulation; document: EditorDocument; viewport: DraftViewport | null;
    selectedId?: string; mobilePanel?: "library" | "inspector" | null } | null>(() => {
    if (!simulateOnOpen) return null;
    const definition = validateEditorDocument(initial.present).definition;
    return definition ? { session: startSimulation(definition), document: structuredClone(initial.present), viewport: null } : null;
  });
  const [simulationError, setSimulationError] = useState("");
  const [restoring, setRestoring] = useState(false);
  const simulating = simulation !== null;
  const [viewportWork] = useState(() => createSimulationViewportWork({ request: callback => requestAnimationFrame(callback), cancel: id => cancelAnimationFrame(id) }, simulating ? "simulation" : "editor"));
  const editing = mode === "edit" && !simulating;
  const [name, setName] = useState(flowName);
  const [savedName, setSavedName] = useState(flowName);
  const [revision, setRevision] = useState(draft?.revision ?? 0);
  const [savingDraft, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const saving = savingDraft || publishing;
  const [publicationHistoryOpen, setPublicationHistoryOpen] = useState(false);
  const [published, setPublished] = useState<VisualVersionSummary | null>(null);
  const publications = usePublicationHistory(draft?.id);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [conflict, setConflict] = useState(false);
  const mutationLock = useRef(false);
  const [viewport, dispatchViewport] = useReducer(reduceDraftViewport, draft?.viewport ?? null, draftViewportState);
  const isDraft = Boolean(draft);
  const viewportReady = !isDraft || viewport !== null;
  const documentDirty = useMemo(() => editorIsDirty(history), [history]);
  const dirty = documentDirty || name !== savedName || draftViewportIsDirty(viewport);
  const document = simulation?.document ?? (draft || mode === "edit" ? history.present : history.original);
  const validation = useMemo(() => validateEditorDocument(document), [document]);
  const graph = useMemo(() => {
    const projected = editorDocumentToGraph(document, editing, editing ? validation.issues : []);
    if (!simulation) return projected;
    return { ...projected, nodes: projected.nodes.map(node => ({ ...node, data: { ...node.data,
      simulationState: node.id === simulation.session.plan.state.stepId ? "current" as const : simulation.session.visited.includes(node.id) ? "visited" as const : undefined } })),
      edges: projected.edges.map(edge => simulation.session.links.some(link => link.source === edge.source && link.target === edge.target && link.kind === edge.data?.kind && link.index === edge.data.index) || edge.source === VISUAL_TRIGGER_ID
        ? { ...edge, style: { ...edge.style, stroke: "#059669", strokeWidth: 2.5 } } : edge) };
  }, [document, editing, validation.issues, simulation]);
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(graph.nodes);
  const [selectedId, setSelectedId] = useState<string | undefined>(document.entryId ?? undefined);
  const selectedRef = useRef(selectedId);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [mobilePanel, setMobilePanel] = useState<"library" | "inspector" | null>(null);
  const dialog = useRef<HTMLDivElement>(null), canvas = useRef<HTMLDivElement>(null), close = useRef<HTMLButtonElement>(null);
  const escapeAction = useRef<() => void>(() => {});
  const { fitView, zoomIn, zoomOut, screenToFlowPosition, getViewport, setViewport, viewportInitialized } = useReactFlow<FlowNode, FlowEdge>();
  const nodesInitialized = useNodesInitialized();
  const simulatedStep = simulation?.session.plan.state.stepId;
  const simulatedStepRef = useRef(simulatedStep); simulatedStepRef.current = simulatedStep;
  const initialFitDone = useRef(false);
  const lifetime = useRef({ active: false });
  const trackViewport = useCallback((current: DraftViewport) => {
    if (viewportWork.phase === "editor") dispatchViewport({ kind: "move", viewport: current });
  }, [viewportWork]);
  const center = useCallback(() => { void viewportWork.run(() => fitView({ padding: 0.16, maxZoom: 1, duration: viewportWork.phase === "simulation" ? 0 : 200 })); }, [fitView, viewportWork]);
  const afterCanvasLayout = useCallback((action: () => void) => viewportWork.schedule(action), [viewportWork]);
  useEffect(() => {
    const presence = lifetime.current; presence.active = true;
    return () => {
      presence.active = false;
      // Strict Mode replays effects in the same task; actual unmount still cancels before another frame.
      queueMicrotask(() => { if (!presence.active) viewportWork.dispose(); });
    };
  }, [viewportWork]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || window.document.querySelector("dialog[open]")) return;
      event.preventDefault(); event.stopImmediatePropagation(); escapeAction.current();
    };
    window.document.addEventListener("keydown", escape, true);
    return () => window.document.removeEventListener("keydown", escape, true);
  }, []);
  useEffect(() => {
    if (!graph.nodes.some(node => node.id === selectedRef.current)) { selectedRef.current = undefined; setSelectedId(undefined); }
    setNodes(graph.nodes.map(node => ({ ...node, selected: node.id === selectedRef.current })));
  }, [graph, setNodes]);
  useEffect(() => {
    const previous = window.document.activeElement as HTMLElement | null;
    const overflow = window.document.body.style.overflow;
    window.document.body.style.overflow = "hidden"; close.current?.focus();
    return () => { window.document.body.style.overflow = overflow; previous?.focus(); };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => {
    if (!canvas.current) return;
    let previous = canvas.current.getBoundingClientRect();
    const observer = new ResizeObserver(() => afterCanvasLayout(() => {
      const current = canvas.current?.getBoundingClientRect();
      if (!current) return;
      const resized = previous.width !== current.width || previous.height !== current.height;
      previous = current;
      const stepId = simulatedStepRef.current;
      if (viewportWork.phase === "simulation" && stepId) void viewportWork.run(() => fitView({ nodes: [{ id: stepId }], padding: 0.5, maxZoom: 0.9, duration: 0 }));
      else if (!isDraft && resized) center();
    })); observer.observe(canvas.current);
    return () => observer.disconnect();
  }, [center, afterCanvasLayout, isDraft, fitView, viewportWork]);
  useEffect(() => {
    if (!isDraft && !initialFitDone.current && nodesInitialized && viewportInitialized) {
      initialFitDone.current = true;
      if (viewportWork.phase === "editor") afterCanvasLayout(center);
    }
  }, [isDraft, nodesInitialized, viewportInitialized, viewportWork, afterCanvasLayout, center]);
  useEffect(() => {
    if (!isDraft || viewportReady || !nodesInitialized || !viewportInitialized) return;
    let active = true;
    const finish = () => {
      if (active && viewportWork.phase === "editor") dispatchViewport({ kind: "initialize", viewport: getViewport() });
    };
    // Fit only once for a draft without saved geometry. Its initial fit is the clean baseline.
    void viewportWork.run(() => fitView({ padding: 0.16, maxZoom: 1 })).then(finish, finish);
    return () => { active = false; };
  }, [isDraft, viewportReady, nodesInitialized, viewportInitialized, fitView, getViewport, viewportWork]);
  useEffect(() => {
    if (simulatedStep && nodesInitialized) afterCanvasLayout(() => {
      void viewportWork.run(() => fitView({ nodes: [{ id: simulatedStep }], padding: 0.5, maxZoom: 0.9, duration: 0 }));
    });
  }, [simulatedStep, nodesInitialized, fitView, afterCanvasLayout, viewportWork]);

  function testFlow() {
    if (viewportWork.phase !== "editor") return;
    const result = validateEditorDocument(document);
    if (!result.definition) {
      setSimulationError("Não é possível testar: corrija as pendências do fluxo.");
      setMode("edit");
      setMobilePanel("library");
      return;
    }
    try {
      const session = startSimulation(result.definition);
      const snapshot = { session, document: structuredClone(document), viewport: { ...getViewport() }, selectedId, mobilePanel };
      if (!viewportWork.beginSimulation()) return;
      setSimulation(snapshot);
      setSimulationError(""); setSelectedEdgeId(undefined);
    } catch { setSimulationError("Não foi possível iniciar a simulação isolada."); }
  }
  async function closeSimulation() {
    if (!simulation) return;
    const ticket = viewportWork.beginRestore();
    if (ticket === null) return;
    const target = simulation.viewport;
    setRestoring(true); setSimulation(null);
    selectedRef.current = simulation.selectedId; setSelectedId(simulation.selectedId); setSelectedEdgeId(undefined);
    setMobilePanel(simulation.mobilePanel ?? null);
    const restored = await viewportWork.restore(ticket, {
      readLayout: () => {
        const rect = canvas.current?.getBoundingClientRect();
        return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
      },
      apply: () => {
        setNodes(current => current.map(node => ({ ...node, selected: node.id === simulation.selectedId })));
        return target ? setViewport(target, { duration: 0 }) : fitView({ padding: 0.16, maxZoom: 1, duration: 0 });
      },
      readViewport: getViewport, target
    });
    if (!lifetime.current.active || viewportWork.phase === "disposed") return;
    if (restored) { setRestoring(false); setSimulationError(""); }
    else setSimulationError("Não foi possível restaurar o canvas. Feche e reabra o editor antes de continuar.");
  }

  async function saveDraft() {
    if (!draft || !viewportReady || mutationLock.current || conflict || viewportWork.phase !== "editor") return;
    if (!name.trim()) { setSaveError("Informe o nome do rascunho."); return; }
    mutationLock.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const snapshot = history.present;
      const viewportSnapshot = getViewport();
      const response = await draftRequest<{ revision: number }>(new URLSearchParams({ id: draft.id }),
        draftMutation("PATCH", { action: "save", revision, name, document: snapshot, viewport: viewportSnapshot }));
      dispatch({ kind: "saved", document: snapshot });
      dispatchViewport({ kind: "save", viewport: viewportSnapshot });
      setSavedName(name.trim());
      setName(current => current === name ? name.trim() : current);
      setSaved(true);
      setRevision(response.revision);
      onSaved?.();
    } catch (cause) {
      setConflict(cause instanceof DraftRequestError && cause.status === 409);
      setSaveError(cause instanceof Error ? cause.message : "Não foi possível salvar.");
    } finally {
      mutationLock.current = false;
      setSaving(false);
    }
  }

  async function publish() {
    if (!draft || !publications.history || dirty || !validation.definition || !viewportReady ||
        conflict || mutationLock.current || viewportWork.phase !== "editor") return;
    if (!window.confirm("Publicar a revisão salva como uma versão imutável? Publicar este fluxo não ativa o atendimento automático.")) return;
    mutationLock.current = true;
    setPublishing(true);
    setSaveError("");
    try {
      const response = await draftRequest<{ revision: number; version: VisualVersionSummary }>(new URLSearchParams({ id: draft.id }),
        draftMutation("PATCH", { action: "publish", revision, latestVersionId: publications.history.latestVersionId }));
      setRevision(response.revision);
      setPublished(response.version);
      publications.reload();
      onSaved?.();
      onPublished?.();
    } catch (cause) {
      if (cause instanceof DraftRequestError && cause.status === 409 && cause.code !== "ALREADY_PUBLISHED") {
        setConflict(true);
        publications.reload();
      }
      setSaveError(cause instanceof Error ? cause.message : "Não foi possível publicar.");
    } finally {
      mutationLock.current = false;
      setPublishing(false);
    }
  }

  async function reloadDraft() {
    if (!onReload || mutationLock.current || !window.confirm("Descartar a cópia local e carregar a revisão mais recente?")) return;
    mutationLock.current = true;
    setSaving(true);
    try { await onReload(); }
    catch { setSaveError("Não foi possível carregar a revisão mais recente. A cópia local foi preservada."); }
    finally { mutationLock.current = false; setSaving(false); }
  }

  function select(id?: string, focus = false) {
    if (viewportWork.phase === "restoring" || viewportWork.phase === "disposed") return;
    selectedRef.current = id; setSelectedId(id); setSelectedEdgeId(undefined);
    setNodes(previous => previous.map(node => ({ ...node, selected: node.id === id })));
    if (viewportWork.phase === "editor") dispatch({ kind: "endGroup" });
    if (id) setMobilePanel("inspector");
    if (focus && id) afterCanvasLayout(() => { void viewportWork.run(() => fitView({ nodes: [{ id }], padding: 0.4, maxZoom: 0.9, duration: viewportWork.phase === "simulation" ? 0 : 200 })); });
  }
  function discard(action: "close" | "empty" | "restore") {
    if (mutationLock.current) return;
    if (dirty && !window.confirm(action === "close" ? "Descartar as alterações locais e fechar?" : "Descartar a cópia local atual? Esta alteração pode ser desfeita enquanto o editor estiver aberto.")) return;
    if (action === "close") onClose();
    else {
      if (action === "restore") setName(savedName);
      dispatch({ kind: action });
      select(action === "restore" ? history.original.entryId ?? undefined : undefined);
      if (action === "restore" && viewport) void viewportWork.run(() => setViewport(viewport.baseline));
      else afterCanvasLayout(center);
    }
  }
  function add(type: ChatbotStep["type"]) {
    const bounds = canvas.current?.getBoundingClientRect();
    const command: EditorCommand = { kind: "add", type, position: bounds ? screenToFlowPosition({ x: bounds.left + bounds.width / 2 - 120, y: bounds.top + bounds.height / 2 - 80 }) : undefined };
    if (history.present.blocks.length >= draftLimits.blocks) return;
    addBlock(command);
  }
  function duplicate() {
    if (!selectedId || history.present.blocks.length >= draftLimits.blocks) return;
    const command: EditorCommand = { kind: "duplicate", id: selectedId };
    addBlock(command);
  }
  function addBlock(command: EditorCommand) {
    dispatch(command);
    try {
      const next = reduceEditor(history, command);
      select(next.present.blocks[next.present.blocks.length - 1].step.id, true);
    } catch {
      // The reducer reports the editing limit without modifying the document.
    }
  }
  function removeSelection() {
    if (!editing) return;
    if (selectedEdge?.sourceHandle) dispatch({ kind: "disconnect", source: selectedEdge.source, handle: selectedEdge.sourceHandle });
    else if (selectedId && selectedId !== VISUAL_TRIGGER_ID) { dispatch({ kind: "remove", id: selectedId }); select(); }
    setSelectedEdgeId(undefined);
  }
  function connect(connection: Connection) {
    if (editing && connection.sourceHandle && connection.targetHandle === "in") dispatch({ kind: "connect", source: connection.source, handle: connection.sourceHandle, target: connection.target });
  }
  const selected = graph.nodes.find(node => node.id === selectedId);
  const selectedBlock = document.blocks.find(block => block.step.id === selectedId);
  const selectedEdge = graph.edges.find(edge => edge.id === selectedEdgeId);
  const edges = useMemo(() => graph.edges.map(edge => ({ ...edge, zIndex: 0, label: undefined, reconnectable: editing, selected: edge.id === selectedEdgeId,
    ariaLabel: `${edge.source}: ${String(edge.label || "Proxima etapa")} para ${edge.target}`,
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: String(edge.style?.stroke ?? "#94a3b8") }
  })), [graph.edges, editing, selectedEdgeId]);
  const issueCount = validation.issues.length;
  escapeAction.current = () => { if (simulating) void closeSimulation(); else if (!restoring) discard("close"); };

  return <div className="q-flow-backdrop"><div ref={dialog} className={`q-flow-dialog q-editor-dialog${expanded ? " is-expanded" : ""}${simulating ? " is-simulation-active" : ""}`} role="dialog" aria-modal="true" aria-labelledby="q-editor-title" onKeyDown={event => {
    if (editing && !restoring && (event.ctrlKey || event.metaKey) && ["z", "y"].includes(event.key.toLowerCase())) {
      event.preventDefault(); dispatch({ kind: event.shiftKey || event.key.toLowerCase() === "y" ? "redo" : "undo" });
    }
    if (event.key !== "Tab") return;
    const elements = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex="0"]') ?? []).filter(item => item.getClientRects().length > 0);
    const first = elements[0], last = elements[elements.length - 1];
    if (event.shiftKey && window.document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && window.document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }}>
    <header className="q-flow-header q-editor-header">
      <div className="q-flow-title-group"><span className="q-flow-eyebrow">{simulating ? "Snapshot de teste" : draft ? "Rascunho" : editing ? "Cópia temporária" : "Definição original"} · {versionLabel}</span><h2 id="q-editor-title">{name || "Rascunho"}</h2></div>
      <div className="q-editor-modes" role="group" aria-label="Modo do fluxo">{(["view", "edit"] as const).map(value => <button key={value} type="button" disabled={simulating || restoring} aria-pressed={mode === value} onClick={() => {
        setMode(value); select((!draft && value === "view" ? history.original : history.present).entryId ?? undefined);
      }}>{value === "view" ? <Eye size={15} /> : <Pencil size={15} />}{value === "view" ? "Visualização" : "Edição"}</button>)}</div>
      <div className="q-flow-header-actions"><button type="button" disabled={restoring} title={expanded ? "Restaurar tamanho" : "Expandir editor"} aria-label={expanded ? "Restaurar tamanho" : "Expandir editor"} onClick={() => setExpanded(value => !value)}>{expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button>
        <button ref={close} type="button" title="Fechar editor" aria-label="Fechar editor" onClick={() => discard("close")}><X size={20} /></button></div>
    </header>
    <div className="q-editor-toolbar">
      <div className="q-editor-tool-group">
        <button type="button" title="Desfazer" aria-label="Desfazer" disabled={!editing || restoring || !history.past.length} onClick={() => dispatch({ kind: "undo" })}><Undo2 size={17} /></button>
        <button type="button" title="Refazer" aria-label="Refazer" disabled={!editing || restoring || !history.future.length} onClick={() => dispatch({ kind: "redo" })}><Redo2 size={17} /></button>
        <span className="q-editor-tool-divider" />
        <button type="button" title="Novo fluxo vazio" aria-label="Novo fluxo vazio" disabled={!editing || restoring} onClick={() => discard("empty")}><FilePlus2 size={17} /></button>
        <button type="button" title="Restaurar definição original" aria-label="Restaurar definição original" disabled={!editing || restoring || !dirty} onClick={() => discard("restore")}><RotateCcw size={17} /></button>
        <button type="button" title="Excluir seleção" aria-label="Excluir seleção" disabled={!editing || restoring || (!selectedEdge && (!selectedBlock || selectedId === VISUAL_TRIGGER_ID))} onClick={removeSelection}><Trash2 size={17} /></button>
        <button type="button" className="q-sim-launch" disabled={!viewportReady || simulating || restoring || saving} onClick={testFlow}><Play size={16} />Testar fluxo</button>
      </div>
      <div className="q-editor-status" aria-live="polite"><span className={issueCount ? "is-invalid" : "is-valid"}>{issueCount ? <TriangleAlert size={14} /> : <CheckCircle2 size={14} />}{restoring ? "Restaurando canvas…" : issueCount ? `${issueCount} pendência(s)` : "Fluxo válido"}</span>
        <span className={dirty ? "q-editor-dirty" : ""}>{dirty ? "Alterações não salvas" : saved ? "Salvo" : "Sem alterações locais"}</span></div>
      <div className="q-editor-mobile-tools"><button type="button" title="Biblioteca de blocos" aria-label="Biblioteca de blocos" disabled={!editing} aria-pressed={mobilePanel === "library"} onClick={() => setMobilePanel(value => value === "library" ? null : "library")}><BookOpen size={17} /></button>
        <button type="button" title="Configuração do bloco" aria-label="Configuração do bloco" aria-pressed={mobilePanel === "inspector"} onClick={() => setMobilePanel(value => value === "inspector" ? null : "inspector")}><Info size={17} /></button></div>
    </div>
    {draft && <div className="flex flex-wrap items-end gap-2 border-b border-slate-200 bg-white px-4 py-2">
      <label className="min-w-0 flex-1 text-xs font-semibold text-slate-700">Nome do rascunho
        <input maxLength={120} value={name} disabled={simulating || restoring} onChange={event => setName(event.target.value)}
          className="mt-1 block w-full rounded-lg border border-slate-300 px-2 py-1 text-sm" />
      </label>
      <button type="button" onClick={() => void saveDraft()} disabled={!viewportReady || saving || conflict || simulating || restoring}
        className="q-publication-button min-h-9 rounded-lg bg-brand px-3 hover:bg-brand/90 py-2 text-sm font-semibold text-white disabled:opacity-50">{savingDraft ? "Salvando…" : "Salvar rascunho"}</button>
      {conflict && <button type="button" disabled={saving || simulating || restoring} onClick={() => void reloadDraft()} className="q-publication-button min-h-9 rounded-lg border border-slate-300 px-3 hover:bg-slate-50 py-2 text-sm font-semibold">Carregar revisão atual</button>}
    </div>}
    {draft && !simulating && <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs">
      <div className="space-y-0.5">
        <p className="font-semibold text-slate-900">Publicar este fluxo não ativa o atendimento automático.</p>
        <p className="text-slate-600" aria-live="polite">
          {publications.history ? (publications.history.versions[0] ? "Última publicação · v" + publications.history.versions[0].number : "Sem versão publicada") :
            publications.error ? "Histórico indisponível" : "Consultando publicação…"}
          {dirty && " · Salve as alterações para publicar."}
        </p>
        {published && <p className="font-semibold text-emerald-800" role="status">Versão v{published.number} publicada.</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {publications.error && <button type="button" onClick={publications.reload}
          className="q-publication-button min-h-9 rounded-lg border border-slate-300 bg-white px-2.5 hover:bg-slate-50 py-1.5 font-semibold">Tentar novamente</button>}
        <button type="button" disabled={publishing || restoring} onClick={() => setPublicationHistoryOpen(true)}
          className="q-publication-button min-h-9 rounded-lg border border-slate-300 bg-white px-2.5 hover:bg-slate-50 py-1.5 font-semibold">Histórico de versões</button>
        <button type="button" onClick={() => void publish()}
          disabled={!publications.history || !validation.definition || !viewportReady || dirty || conflict || saving || restoring}
          className="q-publication-button min-h-9 rounded-lg bg-brand px-3 hover:bg-brand/90 py-1.5 font-semibold text-white disabled:opacity-50">{publishing ? "Publicando…" : "Publicar"}</button>
      </div>
    </div>}
    {draft && publicationHistoryOpen && <ChatbotPublicationHistory scope={{ draftId: draft.id }} flowName={name}
      onClose={() => setPublicationHistoryOpen(false)} onCopy={onCopyVersion && (version => {
        if (mutationLock.current || (dirty && !window.confirm("Descartar as alterações locais e criar um rascunho a partir desta versão?"))) return;
        onCopyVersion(version);
      })} />}
    {saveError && <p className="q-editor-error" role="alert">{conflict ? "Conflito de revisão. A cópia local foi preservada. " : ""}{saveError}</p>}
    {simulationError && <p className="q-editor-error" role="alert">{simulationError}</p>}
    {error && <p className="q-editor-error" role="alert">{error}</p>}
    <div inert={!viewportReady || restoring} aria-busy={restoring} className={`q-editor-workspace ${editing ? "is-editing" : "is-viewing"}${simulating ? " is-simulating" : ""}${mobilePanel ? ` panel-${mobilePanel}` : ""}`}>
      {editing && <aside className="q-editor-library" aria-label="Biblioteca de blocos"><h3>Blocos</h3><div className="q-editor-library-items">{(Object.keys(stepPresentation) as ChatbotStep["type"][]).map(type => {
        const { icon: Icon, title, color } = stepPresentation[type];
        return <button type="button" key={type} disabled={document.blocks.length >= draftLimits.blocks} aria-label={`Adicionar ${title}`} onClick={() => add(type)}><span style={{ color }}><Icon size={17} /></span><span>{title}</span><Plus size={13} /></button>;
      })}</div><div className="q-editor-validation"><h3>Pendências <span>{issueCount}</span></h3>
        {issueCount ? <ul>{validation.issues.map((issue, index) => <li key={`${issue.blockId}:${issue.code}:${index}`}><button type="button" disabled={!issue.blockId} onClick={() => select(issue.blockId, true)}>{issue.blockId && <code>{issue.blockId}</code>}<span>{issue.message}</span></button></li>)}</ul> : <p><CheckCircle2 size={15} />Contrato válido</p>}
      </div></aside>}
      <div ref={canvas} className="q-flow-canvas q-editor-canvas">
        <ReactFlow<FlowNode, FlowEdge> nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={changes => {
          changes.getByType("remove").forEach(change => changes.remove(change));
          onNodesChange(changes);
        }}
          nodesDraggable={!simulating && !restoring} nodesConnectable={editing && !restoring} edgesReconnectable={editing && !restoring} elevateEdgesOnSelect={false} deleteKeyCode={null} minZoom={0.1} maxZoom={1.8} defaultViewport={draft?.viewport ?? undefined} onViewportChange={isDraft ? trackViewport : undefined}
          onNodeClick={(_event, node) => select(node.id)} onEdgeClick={(_event, edge) => { selectedRef.current = undefined; setSelectedId(undefined); setSelectedEdgeId(edge.id); setMobilePanel("inspector"); }}
          onPaneClick={() => { select(); setSelectedEdgeId(undefined); }}
          onSelectionChange={({ nodes: selection, edges: selectedEdges }) => {
            if (viewportWork.phase !== "editor") return;
            if (selection[0]) { selectedRef.current = selection[0].id; setSelectedId(selection[0].id); setSelectedEdgeId(undefined); }
            else if (selectedEdges[0]) { selectedRef.current = undefined; setSelectedId(undefined); setSelectedEdgeId(selectedEdges[0].id); }
          }}
          onNodeDragStop={(_event, node) => { if (editing) dispatch({ kind: "move", id: node.id, position: node.position }); }}
          onConnect={connect} onReconnect={(edge, connection) => {
            if (editing && edge.sourceHandle && connection.sourceHandle && connection.targetHandle === "in") dispatch({ kind: "reconnect", previousSource: edge.source,
              previousHandle: edge.sourceHandle, source: connection.source, handle: connection.sourceHandle, target: connection.target });
          }}
          ariaLabelConfig={{ "node.a11yDescription.default": "Bloco do fluxo. Enter para selecionar.", "minimap.ariaLabel": "Mapa do fluxo" }}>
          <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#cbd5e1" /><MiniMap<FlowNode> pannable zoomable nodeColor={node => node.data.kind === "step" ? stepPresentation[node.data.step.type].color : "#64748b"} />
        </ReactFlow>
        {!document.blocks.length && <div className="q-editor-empty"><GitBranch size={28} /><strong>Fluxo vazio</strong></div>}
        <nav className="q-flow-toolbar" aria-label="Controles do canvas">{[
          { name: "Ampliar", Icon: Plus, action: () => void viewportWork.run(() => zoomIn({ duration: simulating ? 0 : 150 })) },
          { name: "Reduzir", Icon: Minus, action: () => void viewportWork.run(() => zoomOut({ duration: simulating ? 0 : 150 })) },
          { name: "Centralizar fluxo", Icon: Focus, action: center },
          { name: "Reorganizar blocos", Icon: RotateCcw, action: () => { if (editing) dispatch({ kind: "arrange" }); afterCanvasLayout(center); } }
        ].map(({ name, Icon, action }) => <button key={name} type="button" title={name} aria-label={name} disabled={restoring || (!editing && name === "Reorganizar blocos")} onClick={action}><Icon size={17} /></button>)}</nav>
      </div>
      <div className="q-editor-inspector-slot">
        {simulation ? <SimulationPanel simulation={simulation.session} onReply={reply => setSimulation(current => current ? { ...current, session: replyToSimulation(current.session, reply) } : null)}
          onRestart={() => setSimulation(current => current ? { ...current, session: restartSimulation(current.session) } : null)}
          onStop={() => setSimulation(current => current ? { ...current, session: stopSimulation(current.session) } : null)}
          onClose={closeSimulation} onLocate={id => select(id, true)} />
        : !editing ? <FlowDetailsPanel node={selected} triggerLabel={triggerLabel} /> : selectedBlock ? <EditorBlockPanel step={selectedBlock.step} document={document} issues={validation.issues}
          onChange={(step, group) => dispatch({ kind: "update", id: selectedBlock.step.id, step, group })} onEndGroup={() => dispatch({ kind: "endGroup" })}
          onDuplicate={duplicate} onRemove={removeSelection} onEntry={() => dispatch({ kind: "entry", id: selectedBlock.step.id })} />
        : selectedEdge ? <aside className="q-editor-inspector"><h3>Conexão selecionada</h3><p className="q-editor-fixed-value">{selectedEdge.source} · {String(selectedEdge.label || "Próxima etapa")}</p>
          <Destinations document={document} label="Destino da conexão" value={selectedEdge.target} onChange={target => dispatch(target ? { kind: "connect", source: selectedEdge.source, handle: selectedEdge.sourceHandle!, target }
            : { kind: "disconnect", source: selectedEdge.source, handle: selectedEdge.sourceHandle! })} />
          <button type="button" className="q-editor-text-button" onClick={removeSelection}><Trash2 size={15} />Remover conexão</button></aside>
        : <aside className="q-editor-inspector"><h3>{selectedId === VISUAL_TRIGGER_ID ? "Entrada do fluxo" : "Configuração do bloco"}</h3>
          <Destinations document={document} label="Etapa inicial" value={document.entryId ?? ""} onChange={target => dispatch(target ? { kind: "entry", id: target } : { kind: "disconnect", source: VISUAL_TRIGGER_ID, handle: "trigger:0" })} />
          <p className="q-flow-runtime-note">{triggerLabel}</p></aside>}
      </div>
    </div>
    <footer className="q-flow-footer"><span>{document.blocks.length}/{draftLimits.blocks} blocos · {graph.edges.length - (document.entryId ? 1 : 0)} conexões</span><span><LockKeyhole size={11} /> Sem publicação ou ativação</span></footer>
  </div></div>;
}
