import type { FlowNode } from "@/lib/chatbot-visual-types";
import { runtimeNote, stepPresentation } from "./FlowNodes";

export function FlowDetailsPanel({ node, triggerLabel }: { node: FlowNode | undefined; triggerLabel: string }) {
  if (!node) return <aside className="q-flow-details"><h3>Detalhes do bloco</h3><p>Nenhum bloco selecionado.</p></aside>;
  if (node.data.kind === "trigger") return <aside className="q-flow-details">
    <span className="q-flow-eyebrow">Gatilho</span><h3>Origem do fluxo</h3><p>{triggerLabel}</p>
    <div className="q-flow-runtime-note">Elemento visual, fora da definição executável.</div>
  </aside>;
  const { step } = node.data;
  const presentation = stepPresentation[step.type];
  return <aside className="q-flow-details" aria-label="Detalhes do bloco">
    <span className="q-flow-eyebrow">{step.type}</span><h3>{presentation.title}</h3>
    <dl><dt>Identificador</dt><dd>{step.id}</dd>
      {"variable" in step && step.variable && <><dt>Variável</dt><dd>{step.variable}</dd></>}
      {step.type === "INPUT" && <><dt>Limite de caracteres</dt><dd>{step.maxLength}</dd></>}
      {step.type === "LIST" && <><dt>Botão da lista</dt><dd>{step.buttonText}</dd></>}
      {"text" in step && <><dt>Mensagem</dt><dd className="q-flow-full-text">{step.text}</dd></>}
      {"next" in step && <><dt>Próxima etapa</dt><dd>{step.next}</dd></>}
      {step.type === "HANDOFF" && <><dt>Destino</dt><dd>Fila humana padrão · sem atendente predefinido</dd></>}
    </dl>
    {"options" in step && <section><h4>Opções · {step.options.length}</h4><ol>{step.options.map(option => <li key={option.id}>
      <strong>{option.title}</strong><code>{option.id}</code>{option.description && <p>{option.description}</p>}<span>Destino: {option.next}</span>
    </li>)}</ol></section>}
    {step.type === "CONDITION" && <section><h4>Caminhos</h4><ol>{step.branches.map(branch => <li key={branch.equals}>
      <strong>Igual a: {branch.equals}</strong><span>Destino: {branch.next}</span>
    </li>)}<li><strong>Caso contrário</strong><span>Destino: {step.otherwise}</span></li></ol></section>}
    <div className="q-flow-runtime-note">{runtimeNote(step)}</div>
  </aside>;
}
