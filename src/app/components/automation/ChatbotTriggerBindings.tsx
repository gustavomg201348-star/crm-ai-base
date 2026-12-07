"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Archive, History, Link2, Pencil, Plus, RefreshCw, X } from "lucide-react";
import type { TriggerMutation } from "@/lib/chatbot-trigger-contract";

const endpoint = "/api/chatbot/trigger-bindings";
const button = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50";
const field = "mt-1 block min-h-10 w-full min-w-0 rounded-md border border-slate-300 bg-white px-2 text-sm font-normal text-slate-900";
type Campaign = { id: string; name: string; channel: { name: string }; status: string };
type Flow = { id: string; name: string };
type Version = { id: string; number: number };
type Page<T> = { items: T[]; next: string | null };
type Options = { templateName: string; templateLanguage: string; fingerprint: string; options: { index: number; title: string; payload: string }[] };
type Binding = { id: string; campaignId: string; flowId: string; flowVersionId: string; buttonIndex: number; optionPayload: string;
  templateName: string; templateLanguage: string; state: string; revision: number; diagnostic: string; updatedAt: string;
  campaign: { name: string }; channel: { name: string }; updatedBy: { name: string };
  version: { number: number; flow: { name: string; publishedVersion: { number: number } | null } } };
type Audit = { id: string; action: string; nextRevision: number; actor: { name: string }; createdAt: string };
const labels: Record<string, string> = {
  VALID_CONFIGURATION: "Configuração válida · sem ativação", ARCHIVED: "Arquivado", CLT_CONFLICT: "Conflito com CLT · legado preservado",
  TEMPLATE_CHANGED: "Template alterado · revise o vínculo", INVALID_TEMPLATE: "Template indisponível", INVALID_VERSION: "Versão incompatível",
  INVALID_CAMPAIGN: "Campanha ou canal incompatível", CAMPAIGN_ENDED: "Campanha encerrada", CAMPAIGN_NOT_FOUND: "Campanha indisponível",
  AMBIGUOUS_TRIGGER: "Payloads de botão ambíguos", BINDING_CONFLICT: "Gatilho já vinculado ou alteração concorrente",
  REVISION_CONFLICT: "Outra pessoa alterou este vínculo. Atualize a lista antes de tentar novamente.",
  IDEMPOTENCY_CONFLICT: "A identificação desta operação já foi utilizada com outro conteúdo."
};
async function read<T>(params: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(endpoint + "?" + new URLSearchParams(params), { cache: "no-store", signal });
  const data = await response.json();
  if (!response.ok) throw new Error(labels[data.error] ?? "Não foi possível consultar os vínculos.");
  return data;
}
function useChoices<T>(view: string) {
  const [page, setPage] = useState<Page<T>>({ items: [], next: null });
  const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const lock = useRef(false);
  useEffect(() => {
    const abort = new AbortController();
    void read<Page<T>>({ view }, abort.signal).then(value => { if (!abort.signal.aborted) setPage(value); })
      .catch(() => { if (!abort.signal.aborted) setError("Lista indisponível. Reabra a configuração para consultar."); });
    return () => abort.abort();
  }, [view]);
  async function more() {
    if (!page.next || lock.current) return;
    lock.current = true; setBusy(true);
    try { const next = await read<Page<T>>({ view, cursor: page.next }); setPage({ ...next, items: [...page.items, ...next.items] }); }
    catch (error) { setError(error instanceof Error ? error.message : "Lista indisponível."); }
    finally { lock.current = false; setBusy(false); }
  }
  return { ...page, more, busy, error };
}

export default function ChatbotTriggerBindings({ initialCampaignId = "" }: { initialCampaignId?: string }) {
  const campaigns = useChoices<Campaign>("campaigns"), flows = useChoices<Flow>("flows");
  const [page, setPage] = useState<Page<Binding>>({ items: [], next: null });
  const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const lock = useRef(false);
  const [form, setForm] = useState(false); const [editing, setEditing] = useState<Binding | null>(null);
  const [campaignId, setCampaignId] = useState(initialCampaignId), [flowId, setFlowId] = useState("");
  const [versionId, setVersionId] = useState(""); const [versions, setVersions] = useState<{ versions: Version[]; next: number | null }>({ versions: [], next: null });
  const [options, setOptions] = useState<Options | null>(null), [buttonIndex, setButtonIndex] = useState("");
  const [audit, setAudit] = useState<{ id: string; page: Page<Audit> } | null>(null);
  const intent = useRef<{ body: string; requestId: string } | undefined>(undefined);
  const reload = useCallback(async () => { const result = await read<Page<Binding>>({ view: "bindings" }); setPage(result); }, []);
  useEffect(() => { const abort = new AbortController(); void read<Page<Binding>>({ view: "bindings" }, abort.signal)
    .then(value => { if (!abort.signal.aborted) setPage(value); }).catch(cause => { if (!abort.signal.aborted) setError(cause.message); }); return () => abort.abort(); }, []);
  useEffect(() => {
    setOptions(null); if (!form || !campaignId) return;
    const abort = new AbortController();
    void read<Options>({ view: "options", campaignId }, abort.signal).then(value => { if (!abort.signal.aborted) setOptions(value); })
      .catch(cause => { if (!abort.signal.aborted) setError(cause.message); }); return () => abort.abort();
  }, [form, campaignId]);
  useEffect(() => {
    setVersions({ versions: [], next: null }); if (!form || !flowId) return;
    const abort = new AbortController();
    void fetch("/api/chatbot/versions?" + new URLSearchParams({ flowId }), { cache: "no-store", signal: abort.signal })
      .then(async response => { if (!response.ok) throw new Error("Versões indisponíveis."); return response.json(); })
      .then(value => { if (!abort.signal.aborted) setVersions(value); }).catch(cause => { if (!abort.signal.aborted) setError(cause.message); });
    return () => abort.abort();
  }, [form, flowId]);
  async function run(work: () => Promise<void>) {
    if (lock.current) return; lock.current = true; setBusy(true); setError("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Operação indisponível."); }
    finally { lock.current = false; setBusy(false); }
  }
  async function mutate(input: Omit<TriggerMutation, "requestId">) {
    const body = JSON.stringify(input);
    if (intent.current?.body !== body) intent.current = { body, requestId: crypto.randomUUID() };
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...input, requestId: intent.current.requestId }) });
    const data = await response.json();
    if (!response.ok) throw new Error(labels[data.error] ?? "Não foi possível confirmar a alteração. Atualize antes de tentar novamente.");
    intent.current = undefined; setForm(false); setAudit(null); await reload();
  }
  function open(row: Binding | null) {
    setEditing(row); setCampaignId(row?.campaignId ?? initialCampaignId); setFlowId(row?.flowId ?? ""); setVersionId(row?.flowVersionId ?? "");
    setButtonIndex(row ? String(row.buttonIndex) : ""); setError(""); setForm(true);
  }
  function save(event: FormEvent) {
    event.preventDefault(); if (!options || buttonIndex === "") return;
    void run(() => mutate({ action: editing ? "EDIT" : "CREATE", bindingId: editing?.id, expectedRevision: editing?.revision ?? 0,
      campaignId, flowId, flowVersionId: versionId, buttonIndex: Number(buttonIndex), templateFingerprint: options.fingerprint }));
  }
  function history(row: Binding) { void run(async () => setAudit({ id: row.id, page: await read({ view: "events", bindingId: row.id }) })); }
  return <section className="border-y border-slate-200 bg-white px-4 py-5 sm:px-5" aria-label="Vinculações de fluxos visuais">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h3 className="flex items-center gap-2 text-base font-bold text-slate-950"><Link2 size={18} /> Gatilhos de fluxos visuais</h3>
      <div className="flex gap-2"><button className={button} disabled={busy} onClick={() => void run(reload)} title="Atualizar vínculos" aria-label="Atualizar vínculos"><RefreshCw size={16} /></button>
        <button className={button} disabled={busy} onClick={() => open(null)}><Plus size={16} /> Vincular versão</button></div>
    </header>
    <p className="mt-2 text-sm font-semibold text-blue-800">Salvar esta vinculação não ativa o atendimento automático.</p>
    {(error || campaigns.error || flows.error) && <p role="alert" className="mt-3 text-sm font-semibold text-rose-700">{error || campaigns.error || flows.error}</p>}
    {form && <form onSubmit={save} className="mt-4 border-y border-slate-200 py-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="min-w-0 text-xs font-semibold">Campanha<select className={field} required value={campaignId} disabled={busy} onChange={e => { setCampaignId(e.target.value); setButtonIndex(""); }}><option value="">Selecione a campanha</option>
          {editing && !campaigns.items.some(item => item.id === editing.campaignId) && <option value={editing.campaignId}>{editing.campaign.name}</option>}
          {campaigns.items.map(item => <option key={item.id} value={item.id}>{item.name} · {item.channel.name} · {item.status}</option>)}</select></label>
        <label className="min-w-0 text-xs font-semibold">Template<select className={field} disabled value={options?.templateName ?? ""}><option value={options?.templateName ?? ""}>{options ? `${options.templateName} · ${options.templateLanguage}` : "Selecione uma campanha compatível"}</option></select></label>
        <label className="min-w-0 text-xs font-semibold">Botão do template<select className={field} required value={buttonIndex} disabled={busy || !options} onChange={e => setButtonIndex(e.target.value)}><option value="">Selecione o botão</option>
          {options?.options.map(item => <option key={item.index} value={item.index}>{item.title} · {item.payload} · índice {item.index}</option>)}</select></label>
        <label className="min-w-0 text-xs font-semibold">Fluxo publicado<select className={field} required value={flowId} disabled={busy} onChange={e => { setFlowId(e.target.value); setVersionId(""); }}><option value="">Selecione o fluxo</option>
          {editing && !flows.items.some(item => item.id === editing.flowId) && <option value={editing.flowId}>{editing.version.flow.name}</option>}
          {flows.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label className="min-w-0 text-xs font-semibold">Versão fixada<select className={field} required value={versionId} disabled={busy || !flowId} onChange={e => setVersionId(e.target.value)}><option value="">Selecione explicitamente a versão</option>
          {editing && flowId === editing.flowId && !versions.versions.some(item => item.id === editing.flowVersionId) && <option value={editing.flowVersionId}>Vinculada v{editing.version.number}</option>}
          {versions.versions.map(item => <option key={item.id} value={item.id}>v{item.number}</option>)}</select></label>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {campaigns.next && <button type="button" className={button} disabled={campaigns.busy} onClick={() => void campaigns.more()}>Mais campanhas</button>}
        {flows.next && <button type="button" className={button} disabled={flows.busy} onClick={() => void flows.more()}>Mais fluxos</button>}
        {versions.next && <button type="button" className={button} disabled={busy} onClick={() => void run(async () => {
          const response = await fetch("/api/chatbot/versions?" + new URLSearchParams({ flowId, before: String(versions.next) }), { cache: "no-store" });
          if (!response.ok) throw new Error("Versões indisponíveis."); const next = await response.json(); setVersions({ ...next, versions: [...versions.versions, ...next.versions] });
        })}>Versões anteriores</button>}
        <button className={button + " !bg-brand !text-white"} disabled={busy || !options || !flowId || !versionId || buttonIndex === ""}>Salvar vinculação</button>
        <button type="button" className={button} disabled={busy} onClick={() => { if (window.confirm("Descartar esta configuração não salva?")) setForm(false); }}>Cancelar</button>
      </div>
    </form>}
    <ul className="mt-3 divide-y divide-slate-200">{page.items.map(row => <li key={row.id} className="flex flex-wrap items-start justify-between gap-3 py-4">
      <div className="min-w-0 flex-1"><p className="break-words text-sm font-bold">{row.campaign.name} · {row.channel.name}</p>
        <p className="mt-1 break-words text-xs text-slate-600">{row.templateName} · {row.templateLanguage} · {row.optionPayload} · índice {row.buttonIndex}</p>
        <p className="mt-1 break-words text-sm">{row.version.flow.name} · vinculada v{row.version.number} · última publicada v{row.version.flow.publishedVersion?.number ?? "—"}</p>
        <p className="mt-1 text-xs font-semibold text-slate-700">{labels[row.diagnostic] ?? row.diagnostic} · revisão {row.revision}</p>
        <p className="mt-1 break-words text-xs text-slate-500">{row.updatedBy.name} · {new Date(row.updatedAt).toLocaleString("pt-BR")}</p></div>
      <div className="flex gap-1">
        <button className={button} disabled={busy} title="Histórico administrativo" aria-label="Histórico administrativo" onClick={() => history(row)}><History size={16} /></button>
        {row.state === "CONFIGURED" && <><button className={button} disabled={busy} title="Editar vinculação" aria-label="Editar vinculação" onClick={() => open(row)}><Pencil size={16} /></button>
          <button className={button} disabled={busy} title="Arquivar vinculação" aria-label="Arquivar vinculação" onClick={() => {
            if (window.confirm("Arquivar o vínculo, preservando todo o histórico?")) void run(() => mutate({ action: "ARCHIVE", bindingId: row.id, expectedRevision: row.revision }));
          }}><Archive size={16} /></button></>}
      </div>
    </li>)}</ul>
    {!page.items.length && <p className="mt-4 text-sm text-slate-500">Nenhuma vinculação visual cadastrada.</p>}
    {page.next && <button className={button} disabled={busy} onClick={() => void run(async () => {
      const next = await read<Page<Binding>>({ view: "bindings", cursor: page.next! }); setPage({ ...next, items: [...page.items, ...next.items] });
    })}>Carregar mais vínculos</button>}
    {audit && <div className="mt-3 border-t border-slate-200 pt-3"><div className="flex items-center justify-between"><h4 className="text-sm font-bold">Histórico administrativo</h4>
      <button className={button} title="Fechar histórico" aria-label="Fechar histórico" onClick={() => setAudit(null)}><X size={16} /></button></div>
      <ol className="divide-y divide-slate-100">{audit.page.items.map(item => <li key={item.id} className="py-2 text-xs">{item.action} · revisão {item.nextRevision} · {item.actor.name} · {new Date(item.createdAt).toLocaleString("pt-BR")}</li>)}</ol>
      {audit.page.next && <button className={button} disabled={busy} onClick={() => void run(async () => {
        const next = await read<Page<Audit>>({ view: "events", bindingId: audit.id, cursor: audit.page.next! }); setAudit({ id: audit.id, page: { ...next, items: [...audit.page.items, ...next.items] } });
      })}>Mais eventos</button>}
    </div>}
  </section>;
}
