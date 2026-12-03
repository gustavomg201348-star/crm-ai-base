import { ArrowDown, ArrowUp, Copy, Plus, Star, Trash2 } from "lucide-react";
import type { ChatbotStep } from "@/lib/chatbot-definition";
import type { EditorDocument, EditorIssue } from "@/lib/chatbot-visual-editor";
import { draftLimits, isDraftCaptureLimit } from "@/lib/chatbot-visual-draft-limits";
import { runtimeNote, stepPresentation } from "./FlowNodes";

type Props = { step: ChatbotStep; document: EditorDocument; issues: EditorIssue[];
  onChange: (step: ChatbotStep, group?: string) => void; onEndGroup: () => void;
  onDuplicate: () => void; onRemove: () => void; onEntry: () => void };

function Destinations({ value, label, document, onChange }: { value: string; label: string; document: EditorDocument; onChange: (id: string) => void }) {
  return <label className="q-editor-field"><span>{label}</span><select aria-label={label} aria-invalid={!value} value={value} onChange={event => onChange(event.target.value)}>
    <option value="">Sem conexão</option>{document.blocks.map(block => <option key={block.step.id} value={block.step.id}>
      {stepPresentation[block.step.type].title} · {block.step.id}
    </option>)}
  </select></label>;
}
export { Destinations };

function MoveButtons({ index, count, onMove, onRemove }: { index: number; count: number; onMove: (to: number) => void; onRemove: () => void }) {
  return <div className="q-editor-row-actions">
    <button type="button" title="Mover para cima" aria-label="Mover para cima" disabled={index === 0} onClick={() => onMove(index - 1)}><ArrowUp size={14} /></button>
    <button type="button" title="Mover para baixo" aria-label="Mover para baixo" disabled={index === count - 1} onClick={() => onMove(index + 1)}><ArrowDown size={14} /></button>
    <button type="button" title="Excluir opção ou condição" aria-label="Excluir opção ou condição" onClick={onRemove}><Trash2 size={14} /></button>
  </div>;
}

export function EditorBlockPanel({ step, document, issues, onChange, onEndGroup, onDuplicate, onRemove, onEntry }: Props) {
  const change = (field: string, value: unknown, grouped = true) => onChange({ ...step, [field]: value } as ChatbotStep, grouped ? `${step.id}:${field}` : undefined);
  const blockIssues = issues.filter(issue => issue.blockId === step.id);
  return <aside className="q-editor-inspector" aria-label="Configuração do bloco" onBlur={event => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) onEndGroup();
  }}>
    <div className="q-editor-inspector-heading"><span className="q-flow-eyebrow">{step.type}</span><h3>{stepPresentation[step.type].title}</h3><code>{step.id}</code></div>
    <div className="q-editor-block-actions">
      <button type="button" title="Definir como início" aria-label="Definir como início" disabled={document.entryId === step.id} onClick={onEntry}><Star size={16} /></button>
      <button type="button" title="Duplicar bloco" aria-label="Duplicar bloco" disabled={document.blocks.length >= draftLimits.blocks} onClick={onDuplicate}><Copy size={16} /></button>
      <button type="button" title="Excluir bloco" aria-label="Excluir bloco" onClick={onRemove}><Trash2 size={16} /></button>
      {document.entryId === step.id && <span>Etapa inicial</span>}
    </div>
    {blockIssues.length > 0 && <ul className="q-editor-field-errors">{blockIssues.map((issue, index) => <li key={index}>{issue.message}</li>)}</ul>}
    {"text" in step && <label className="q-editor-field"><span>Mensagem</span><textarea aria-label="Mensagem" aria-invalid={!step.text.trim() || Array.from(step.text).length > 1024} rows={5} maxLength={draftLimits.message} value={step.text} onChange={event => change("text", event.target.value)} /></label>}
    {"variable" in step || step.type === "BUTTONS" ? <label className="q-editor-field"><span>{step.type === "BUTTONS" ? "Variável (opcional)" : "Variável"}</span>
      <input aria-label={step.type === "BUTTONS" ? "Variável (opcional)" : "Variável"} aria-invalid={step.type !== "BUTTONS" && !(step as { variable?: string }).variable?.trim()} value={(step as { variable?: string }).variable ?? ""} maxLength={draftLimits.variable} onChange={event => {
        if (step.type === "BUTTONS" && !event.target.value) { const next = { ...step }; delete next.variable; onChange(next, `${step.id}:variable`); }
        else change("variable", event.target.value);
      }} /></label> : null}
    {step.type === "INPUT" && <label className="q-editor-field"><span>Limite de caracteres</span><input aria-label="Limite de caracteres" type="number" min={1} max={2000} value={step.maxLength || ""} onChange={event => {
      const value = Number(event.target.value);
      if (isDraftCaptureLimit(value)) change("maxLength", value);
    }} /></label>}
    {step.type === "LIST" && <label className="q-editor-field"><span>Botão da lista</span><input aria-label="Botão da lista" value={step.buttonText} maxLength={draftLimits.listButton} onChange={event => change("buttonText", event.target.value)} /></label>}
    {"next" in step && <Destinations document={document} label="Próxima etapa" value={step.next} onChange={value => change("next", value, false)} />}
    {"options" in step && <section className="q-editor-options"><h4>{step.type === "BUTTONS" ? "Botões" : "Opções"} <span>{step.options.length}/{step.type === "BUTTONS" ? 3 : 10}</span></h4>
      {step.options.map((option, index) => <div className="q-editor-option" key={option.id}>
        <div className="q-editor-option-heading"><span>Opção {index + 1}</span><MoveButtons index={index} count={step.options.length} onRemove={() => change("options", step.options.filter((_, at) => at !== index), false)}
          onMove={to => { const options = [...step.options]; const [moved] = options.splice(index, 1); options.splice(to, 0, moved); change("options", options, false); }} /></div>
        <label className="q-editor-field"><span>Título da opção {index + 1}</span><input aria-label={`Título da opção ${index + 1}`} aria-invalid={!option.title.trim() || Array.from(option.title).length > (step.type === "BUTTONS" ? 20 : 24)} value={option.title} maxLength={draftLimits.optionTitle} onChange={event => onChange({ ...step, options: step.options.map((item, at) => at === index ? { ...item, title: event.target.value } : item) }, `${step.id}:option:${option.id}:title`)} /></label>
        {step.type === "LIST" && <label className="q-editor-field"><span>Descrição da opção {index + 1}</span><input aria-label={`Descrição da opção ${index + 1}`} value={option.description ?? ""} maxLength={draftLimits.optionDescription} onChange={event => {
          const options = step.options.map((item, at) => { if (at !== index) return item; const updated = { ...item }; if (event.target.value) updated.description = event.target.value; else delete updated.description; return updated; });
          onChange({ ...step, options }, `${step.id}:option:${option.id}:description`);
        }} /></label>}
        <Destinations document={document} value={option.next} label={`Destino da opção ${index + 1}`} onChange={value => change("options", step.options.map((item, at) => at === index ? { ...item, next: value } : item), false)} />
        <code>{option.id}</code>
      </div>)}
      <button type="button" className="q-editor-text-button" disabled={step.options.length >= draftLimits.choices} onClick={() => {
        let index = 1; while (step.options.some(option => option.id === `option_${index}`)) index++;
        change("options", [...step.options, { id: `option_${index}`, title: "", next: "" }], false);
      }}><Plus size={15} />{step.type === "BUTTONS" ? "Adicionar botão" : "Adicionar opção"}</button>
    </section>}
    {step.type === "CONDITION" && <section className="q-editor-options"><h4>Condições <span>{step.branches.length}/10</span></h4>
      {step.branches.map((branch, index) => <div className="q-editor-option" key={index}>
        <div className="q-editor-option-heading"><span>Condição {index + 1}</span><MoveButtons index={index} count={step.branches.length} onRemove={() => change("branches", step.branches.filter((_, at) => at !== index), false)}
          onMove={to => { const branches = [...step.branches]; const [moved] = branches.splice(index, 1); branches.splice(to, 0, moved); change("branches", branches, false); }} /></div>
        <label className="q-editor-field"><span>Igual a {index + 1}</span><input aria-label={`Igual a ${index + 1}`} aria-invalid={!branch.equals.trim() || Array.from(branch.equals).length > 200} value={branch.equals} maxLength={draftLimits.conditionValue} onChange={event => change("branches", step.branches.map((item, at) => at === index ? { ...item, equals: event.target.value } : item))} /></label>
        <Destinations document={document} value={branch.next} label={`Destino da condição ${index + 1}`} onChange={value => change("branches", step.branches.map((item, at) => at === index ? { ...item, next: value } : item), false)} />
      </div>)}
      <button type="button" className="q-editor-text-button" disabled={step.branches.length >= draftLimits.choices} onClick={() => change("branches", [...step.branches, { equals: "", next: "" }], false)}><Plus size={15} />Adicionar condição</button>
      <Destinations document={document} value={step.otherwise} label="Caso contrário" onChange={value => change("otherwise", value, false)} />
    </section>}
    {step.type === "HANDOFF" && <p className="q-editor-fixed-value">Fila humana padrão · sem atendente predefinido</p>}
    {step.type === "END" && <p className="q-editor-fixed-value">Encerramento da sessão</p>}
    <p className="q-flow-runtime-note">{runtimeNote(step)}</p>
  </aside>;
}
