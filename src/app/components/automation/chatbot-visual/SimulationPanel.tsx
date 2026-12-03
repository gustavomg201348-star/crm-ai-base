"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, FlaskConical, RotateCcw, Send, Square, X } from "lucide-react";
import type { Simulation, SimulationReply } from "@/lib/chatbot-visual-simulator";

type Props = { simulation: Simulation; onReply: (reply: SimulationReply) => void; onRestart: () => void; onStop: () => void; onClose: () => void; onLocate: (id: string) => void };
const labels = { RUNNING: "Em teste", COMPLETED: "Fluxo concluído", HANDOFF: "Encaminhamento humano simulado", STOPPED: "Teste encerrado", BLOCKED: "Simulação bloqueada" };

export function SimulationPanel({ simulation, onReply, onRestart, onStop, onClose, onLocate }: Props) {
  const [text, setText] = useState("");
  const [option, setOption] = useState("");
  const transcript = useRef<HTMLDivElement>(null);
  const { state } = simulation.plan;
  const prompt = state.expectedPrompt;
  const step = simulation.snapshot.definition.steps.find(step => step.id === state.stepId)!;
  const running = simulation.status === "RUNNING";
  useEffect(() => { setText(""); setOption(""); }, [prompt?.id]);
  useEffect(() => {
    const element = transcript.current;
    if (!element) return;
    const bottom = () => element.scrollTo({ top: element.scrollHeight });
    bottom();
    const observer = new ResizeObserver(bottom); observer.observe(element);
    return () => observer.disconnect();
  }, [simulation.messages.length]);
  function choose(id: string) {
    if (!prompt || !(step.type === "BUTTONS" || step.type === "LIST")) return;
    const selected = step.options.find(item => item.id === id);
    if (selected) onReply({ kind: "OPTION", promptId: prompt.id, optionId: selected.id, title: selected.title });
  }
  return <aside className="q-simulator" aria-label="Simulador de atendimento">
    <header className="q-sim-header"><span className="q-sim-avatar"><Bot size={20} /></span><div><h3>Simulador</h3><span><FlaskConical size={12} />Ambiente de teste · sem envio real</span></div>
      <button type="button" title="Voltar ao editor" aria-label="Voltar ao editor" onClick={onClose}><X size={18} /></button></header>
    <div className="q-sim-state" data-state={simulation.status}><span>{simulation.status === "COMPLETED" && <CheckCircle2 size={14} />}{labels[simulation.status]}</span>
      <div><button type="button" title="Reiniciar simulação" aria-label="Reiniciar simulação" onClick={onRestart}><RotateCcw size={15} /></button>
        <button type="button" title="Encerrar simulação" aria-label="Encerrar simulação" disabled={!running} onClick={onStop}><Square size={14} /></button></div>
    </div>
    <button type="button" className="q-sim-current" title="Localizar etapa no canvas" onClick={() => onLocate(state.stepId)}>Etapa atual <code>{state.stepId}</code></button>
    <div ref={transcript} className="q-sim-transcript" role="log" aria-label="Conversa simulada" aria-live="polite">
      {simulation.messages.map(message => <div key={message.id} className={`q-sim-message is-${message.direction}`}>
        {message.direction === "user" ? <p>{message.text}</p> : <><p>{message.command.payload.text}</p>
          {"options" in message.command.payload && <ul>{message.command.payload.options.map(item => <li key={item.id}>{item.title}{item.description && <small>{item.description}</small>}</li>)}</ul>}
          <span className="q-sim-message-step">{message.command.payload.id}</span></>}
      </div>)}
      {simulation.status === "COMPLETED" && <p className="q-sim-terminal">Fim do fluxo</p>}
      {simulation.status === "HANDOFF" && <p className="q-sim-terminal">Fila humana padrão · nenhum atendente atribuído</p>}
      {simulation.notice && <p className="q-sim-notice" role="status">{simulation.notice}</p>}
    </div>
    {running && prompt && <div className="q-sim-responses">
      {step.type === "BUTTONS" && <div className="q-sim-choices" role="group" aria-label="Respostas disponíveis">{step.options.map(item => <button type="button" key={item.id} onClick={() => choose(item.id)}>{item.title}</button>)}</div>}
      {step.type === "LIST" && <div className="q-sim-list"><label><span>{step.buttonText}</span><select aria-label="Opção da lista" value={option} onChange={event => setOption(event.target.value)}>
        <option value="">Selecionar opção</option>{step.options.map(item => <option key={item.id} value={item.id}>{item.title}{item.description ? ` · ${item.description}` : ""}</option>)}</select></label>
        <button type="button" title="Confirmar opção" aria-label="Confirmar opção" disabled={!option} onClick={() => choose(option)}><Send size={16} /></button></div>}
      <form className="q-sim-compose" onSubmit={event => { event.preventDefault(); if (text.trim()) { onReply({ kind: "TEXT", text, promptId: prompt.id }); setText(""); } }}>
        <input aria-label="Resposta simulada" aria-invalid={Array.from(text).length > 2000} autoComplete="off" maxLength={4000} placeholder="Resposta de teste" value={text} onChange={event => setText(event.target.value)} />
        <button type="submit" title="Enviar resposta simulada" aria-label="Enviar resposta simulada" disabled={!text.trim()}><Send size={18} /></button>
      </form>
    </div>}
    <div className="q-sim-diagnostics">
      <details open><summary>Variáveis <span>{Object.keys(state.variables).length}</span></summary>
        {Object.keys(state.variables).length ? <dl>{Object.entries(state.variables).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl> : <p>Nenhuma variável capturada</p>}
      </details>
      <details><summary>Diagnóstico <span>{state.stepsExecuted} etapas · {state.revision} eventos</span></summary>
        <div className="q-sim-visited">{simulation.visited.map(id => <button type="button" key={id} onClick={() => onLocate(id)}>{id}</button>)}</div>
        {simulation.traces.map(trace => <div className="q-sim-trace" key={trace.revision}><strong>#{trace.revision} · {trace.outcome}</strong>
          {trace.conditions.map(condition => <p key={condition.stepId}>{condition.stepId}: {condition.variable} = {condition.value ?? "não definida"} → {condition.target ?? "sem destino"}</p>)}
          <pre>{JSON.stringify({ decisions: trace.decisions, commands: trace.commands }, null, 2)}</pre></div>)}
      </details>
      {(simulation.snapshot.definition.steps.some(item => item.type === "LIST" || item.type === "END")) && <p className="q-sim-warning">LIST e END: suporte no planner; execução genérica incompleta no runtime CLT.</p>}
      <p className="q-sim-boundary">Snapshot isolado · simular não publica nem autoriza execução comercial</p>
    </div>
  </aside>;
}
