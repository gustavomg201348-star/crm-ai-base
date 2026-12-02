"use client";

import { memo, type CSSProperties } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { ArrowRightLeft, CircleStop, GitBranch, List, MessageSquare, MousePointer2, TextCursorInput, Zap, type LucideIcon } from "lucide-react";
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

const Port = ({ id }: { id: string }) => <Handle type="source" position={Position.Right} id={id} isConnectable={false} />;

export const StepNode = memo(function StepNode({ data, selected }: NodeProps<FlowNode>) {
  if (data.kind !== "step") return null;
  const { step } = data;
  const { title, icon: Icon, color } = stepPresentation[step.type];
  const partial = step.type === "LIST" || step.type === "END";
  const paths = stepConnections(step);
  return (
    <div className={`q-flow-node${selected ? " is-selected" : ""}`} style={{ "--block-color": color } as CSSProperties}>
      <Handle type="target" position={Position.Left} id="in" isConnectable={false} />
      <div className="q-flow-node-heading"><span className="q-flow-icon"><Icon size={16} /></span><strong>{title}</strong></div>
      <div className="q-flow-node-body">
        <span className="q-flow-step-id" title={step.id}>{step.id}</span>
        {"text" in step && <p className="q-flow-preview">{step.text}</p>}
        {step.type === "CONDITION" && <p className="q-flow-preview">{step.variable}</p>}
        {step.type === "HANDOFF" && <p className="q-flow-preview">Fila humana padrão</p>}
        {step.type === "END" && <p className="q-flow-preview">Fim da sessão</p>}
      </div>
      {paths.filter(link => link.kind !== "next").map(link => (
        <div className={`q-flow-port-row${link.kind === "otherwise" ? " is-otherwise" : ""}`} key={connectionHandle(link.kind, link.index)} title={link.label}>
          <span>{link.label}</span><Port id={connectionHandle(link.kind, link.index)} />
        </div>
      ))}
      {paths.some(link => link.kind === "next") && <Port id="next:0" />}
      {partial && <div className="q-flow-partial" title={runtimeNote(step)}>Execução CLT incompleta</div>}
    </div>
  );
});

export const TriggerNode = memo(function TriggerNode({ selected }: NodeProps<FlowNode>) {
  return <div className={`q-flow-node q-flow-trigger${selected ? " is-selected" : ""}`}>
    <div className="q-flow-node-heading"><span className="q-flow-icon"><Zap size={16} /></span><strong>Gatilho</strong></div>
    <p>Entrada do fluxo</p><span className="q-flow-step-id">Representação visual</span>
    <Port id="trigger:0" />
  </div>;
});

export const nodeTypes = { step: StepNode, trigger: TriggerNode };
