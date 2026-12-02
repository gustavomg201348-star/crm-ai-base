"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Background, BackgroundVariant, MarkerType, MiniMap, ReactFlow, ReactFlowProvider, useNodesState, useReactFlow } from "@xyflow/react";
import { Focus, Info, LockKeyhole, Maximize2, Minimize2, Minus, Plus, RotateCcw, X } from "lucide-react";
import { definitionToVisualGraph } from "@/lib/chatbot-visual-graph";
import { layoutVisualGraph } from "@/lib/chatbot-visual-layout";
import type { FlowEdge, FlowNode, VisualGraph } from "@/lib/chatbot-visual-types";
import { FlowDetailsPanel } from "./FlowDetailsPanel";
import { nodeTypes, stepPresentation } from "./FlowNodes";
import "@xyflow/react/dist/style.css";
import "./flow-viewer.css";

type Props = { definition: unknown; flowName: string; versionLabel: string; triggerLabel: string; onClose: () => void };

export default function ChatbotFlowViewer(props: Props) {
  const graph = useMemo(() => {
    try { return layoutVisualGraph(definitionToVisualGraph(props.definition)); }
    catch { return null; }
  }, [props.definition]);
  return <ReactFlowProvider><ViewerCanvas {...props} graph={graph} /></ReactFlowProvider>;
}

function ViewerCanvas({ graph, flowName, versionLabel, triggerLabel, onClose }: Props & { graph: VisualGraph | null }) {
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(graph?.nodes ?? []);
  const [selectedId, setSelectedId] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const { fitView, zoomIn, zoomOut } = useReactFlow<FlowNode, FlowEdge>();
  useEffect(() => { setNodes(graph?.nodes ?? []); setSelectedId(undefined); setDetailsOpen(false); }, [graph, setNodes]);
  const center = useCallback(() => { void fitView({ padding: 0.16, duration: 250, maxZoom: 1 }); }, [fitView]);
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    close.current?.focus();
    return () => { document.body.style.overflow = overflow; previousFocus?.focus(); };
  }, []);
  useEffect(() => {
    if (!canvas.current) return;
    const observer = new ResizeObserver(() => center());
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, [center, graph]);
  const selected = nodes.find(node => node.id === selectedId);
  // Branch labels live on their source ports; repeating them mid-edge can obscure other blocks.
  const edges = useMemo(() => graph?.edges.map(edge => ({ ...edge, label: undefined,
    ariaLabel: `${edge.source}: ${String(edge.label || "Proxima etapa")} para ${edge.target}`,
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: String(edge.style?.stroke ?? "#94a3b8") }
  })) ?? [], [graph]);
  const tools = [
    { name: "Ampliar", icon: Plus, action: () => void zoomIn({ duration: 150 }) },
    { name: "Reduzir", icon: Minus, action: () => void zoomOut({ duration: 150 }) },
    { name: "Centralizar fluxo", icon: Focus, action: center },
    { name: "Reorganizar blocos", icon: RotateCcw, action: () => { if (graph) setNodes(graph.nodes.map(node => ({ ...node, selected: node.id === selectedId }))); center(); } }
  ];
  return <div className="q-flow-backdrop">
    <div ref={dialog} className={`q-flow-dialog${expanded ? " is-expanded" : ""}`} role="dialog" aria-modal="true" aria-labelledby="q-flow-title"
      onKeyDown={event => {
        if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        if (event.key !== "Tab") return;
        const elements = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]') ?? [])
          .filter(element => element.getClientRects().length > 0);
        const first = elements[0], last = elements[elements.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}>
      <header className="q-flow-header">
        <div className="q-flow-title-group"><span className="q-flow-eyebrow">Fluxo do chatbot · {versionLabel}</span><h2 id="q-flow-title">{flowName}</h2></div>
        <span className="q-flow-readonly"><LockKeyhole size={13} /> Somente leitura</span>
        <div className="q-flow-header-actions">
          <button type="button" title="Detalhes do bloco" aria-label="Detalhes do bloco" aria-pressed={detailsOpen} onClick={() => setDetailsOpen(open => !open)}><Info size={18} /></button>
          <button type="button" title={expanded ? "Restaurar tamanho" : "Expandir visualizador"} aria-label={expanded ? "Restaurar tamanho" : "Expandir visualizador"} onClick={() => setExpanded(value => !value)}>{expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button>
          <button ref={close} type="button" title="Fechar visualizador" aria-label="Fechar visualizador" onClick={onClose}><X size={20} /></button>
        </div>
      </header>
      {graph ? <>
        <div className={`q-flow-workspace${detailsOpen ? " show-details" : ""}`}>
          <div ref={canvas} className="q-flow-canvas">
            <ReactFlow<FlowNode, FlowEdge> nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
              nodesConnectable={false} edgesReconnectable={false} deleteKeyCode={null} nodesDraggable elementsSelectable
              minZoom={0.1} maxZoom={1.8} fitView fitViewOptions={{ padding: 0.16, maxZoom: 1 }}
              onNodeClick={(_event, node) => { setSelectedId(node.id); setDetailsOpen(true); }}
              onSelectionChange={({ nodes: selection }) => { if (selection[0]) { setSelectedId(selection[0].id); setDetailsOpen(true); } }}
              onPaneClick={() => { setSelectedId(undefined); setDetailsOpen(false); }}
              ariaLabelConfig={{ "node.a11yDescription.default": "Bloco do fluxo. Enter para selecionar.", "minimap.ariaLabel": "Mapa do fluxo" }}>
              <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#cbd5e1" />
              <MiniMap<FlowNode> pannable zoomable nodeColor={node => node.data.kind === "step" ? stepPresentation[node.data.step.type].color : "#64748b"} />
            </ReactFlow>
            <nav className="q-flow-toolbar" aria-label="Controles do canvas">{tools.map(({ name, icon: Icon, action }) => <button key={name} type="button" title={name} aria-label={name} onClick={action}><Icon size={18} /></button>)}</nav>
          </div>
          {detailsOpen && <FlowDetailsPanel node={selected} triggerLabel={triggerLabel} />}
        </div>
        <footer className="q-flow-footer"><span>{graph.nodes.length - 1} blocos · {graph.edges.length - 1} conexões</span>
          {graph.nodes.some(node => node.data.kind === "step" && ["LIST", "END"].includes(node.data.step.type)) && <span className="q-flow-legend"><i /> Blocos marcados: execução CLT incompleta</span>}
        </footer>
      </> : <div className="q-flow-invalid" role="alert"><strong>Fluxo indisponível</strong><p>A definição recebida não é válida para visualização.</p></div>}
    </div>
  </div>;
}
