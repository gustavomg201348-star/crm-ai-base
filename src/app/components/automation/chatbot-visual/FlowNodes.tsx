"use client";

import { memo, useEffect, type CSSProperties } from "react";
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from "@xyflow/react";
import { ArrowRightLeft, CircleStop, GitBranch, List, MessageSquare, MousePointer2, TextCursorInput, TriangleAlert, Zap, type LucideIcon } from "lucide-react";
import type { ChatbotStep } from "@/lib/chatbot-definition";
import type { FlowNode } from "@/lib/chatbot-visual-types";
import { connectionHandle, stepConnections } from "@/lib/chatbot-visual-graph";

export const stepPresentation: Record<ChatbotStep["type"], { title: string; icon: LucideIcon; color: string }> = {
  TEXT: { title: "Mensagem", icon: MessageSquare, color: "#2563eb" },
  BUTTONS: { title: "Botões interativos", icon: MousePointer2, color: "#0891b2" },
  LIST: { title: "Lista de opções", icon: List, color: "#4f46e5" },
  INPUT: { title: "Captura de resposta", icon: TextCursorInput, color: "#059669" },
  CONDITION: { title: "Condição", icon: GitBranch, color: "#a16207" },
  HANDOFF: { title: "Atendimento humano", icon: ArrowRightLeft, color: "#be185d" },
  END: { title: "Encerramento", icon: CircleStop, color: "#475569" }
};

export function runtimeNote(step: ChatbotStep) {
  return step.type === "LIST" ? "Planner: disponível. Runtime CLT: envio e resposta não implementados."
    : step.type === "END" ? "Planner: disponível. Runtime CLT: conclusão genérica ainda não implementada."
    : "Tipo utilizado pelo runtime CLT. Isso não autoriza executar um fluxo personalizado.";
}

const Port = ({ id, editable = false }: { id: string; editable?: boolean }) => <Handle type="source" position={Position.Right} id={id} isConnectable={editable} />;

export const StepNode = memo(function StepNode({ id, data, selected }: NodeProps<FlowNode>) {
  const updateNodeInternals = useUpdateNodeInternals();
  const handleCount = data.kind === "step" ? stepConnections(data.step).length : 0;
  useEffect(() => { updateNodeInternals(id); }, [id, handleCount, updateNodeInternals]);
  if (data.kind !== "step") return null;
  const { step } = data;
  const { title, icon: Icon, color } = stepPresentation[step.type];
  const partial = step.type === "LIST" || step.type === "END";
  const paths = stepConnections(step);
  return (
    <div className={`q-flow-node${selected ? " is-selected" : ""}${data.issues?.length ? " has-issues" : ""}${data.simulationState ? ` is-sim-${data.simulationState}` : ""}`} style={{ "--block-color": color } as CSSProperties}>
      <Handle type="target" position={Position.Left} id="in" isConnectable={data.editable ?? false} />
      <div className="q-flow-node-heading"><span className="q-flow-icon"><Icon size={16} /></span><strong>{title}</strong>
        {data.entry && <span className="q-editor-entry">Início</span>}
        {!!data.issues?.length && <span className="q-editor-node-alert" title={data.issues.join("\n")} aria-label="Bloco com pendências"><TriangleAlert size={14} /></span>}
      </div>
      <div className="q-flow-node-body">
        <span className="q-flow-step-id" title={step.id}>{step.id}</span>
        {"text" in step && <p className="q-flow-preview">{step.text}</p>}
        {step.type === "CONDITION" && <p className="q-flow-preview">{step.variable}</p>}
        {step.type === "HANDOFF" && <p className="q-flow-preview">Fila humana padrão</p>}
        {step.type === "END" && <p className="q-flow-preview">Fim da sessão</p>}
      </div>
      {paths.filter(link => link.kind !== "next").map(link => (
        <div className={`q-flow-port-row${link.kind === "otherwise" ? " is-otherwise" : ""}`} key={connectionHandle(link.kind, link.index)} title={link.label}>
          <span>{link.label || "Sem título"}</span><Port id={connectionHandle(link.kind, link.index)} editable={data.editable} />
        </div>
      ))}
      {paths.some(link => link.kind === "next") && <Port id="next:0" editable={data.editable} />}
      {partial && <div className="q-flow-partial" title={runtimeNote(step)}>Execução CLT incompleta</div>}
    </div>
  );
});

export const TriggerNode = memo(function TriggerNode({ selected, data }: NodeProps<FlowNode>) {
  return <div className={`q-flow-node q-flow-trigger${selected ? " is-selected" : ""}`}>
    <div className="q-flow-node-heading"><span className="q-flow-icon"><Zap size={16} /></span><strong>Gatilho</strong></div>
    <p>Entrada do fluxo</p><span className="q-flow-step-id">Representação visual</span>
    <Port id="trigger:0" editable={data.editable} />
  </div>;
});

export const nodeTypes = { step: StepNode, trigger: TriggerNode };
