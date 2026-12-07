"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Archive, Copy, FilePlus2, Pencil, RotateCcw } from "lucide-react";
import { ChatbotPublicationHistory } from "./ChatbotPublicationHistory";
import type { VisualVersionSummary } from "@/lib/chatbot-visual-publication";
import { draftMutation, draftRequest, type DraftRow, type VisualDraft } from "./draft-client";

const Editor = dynamic(() => import("./ChatbotFlowEditor"), {
  ssr: false, loading: () => <div role="status" className="fixed inset-0 z-[100] grid place-items-center bg-white/95">Carregando editor…</div>
});
const button = "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-line bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50";
const field = "min-h-10 w-full rounded-lg border border-line bg-white px-3 py-2 text-sm text-slate-900";
const date = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });
type Published = { id: string; label: string };
type Creation = { name: string; sourceDraftId?: string; sourceVersionId?: string; sourceLabel?: string };
type DraftList = { drafts: DraftRow[]; next: string | null };

export function ChatbotDraftManager({ published, onPublished }: { published: Published[]; onPublished: () => void }) {
  const [archived, setArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<DraftList | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [creation, setCreation] = useState<Creation | null>(null);
  const [history, setHistory] = useState<DraftRow | null>(null);
  const [editor, setEditor] = useState<VisualDraft | null>(null);
  const [editorKey, setEditorKey] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setListError("");
    void draftRequest<DraftList>(new URLSearchParams({ q: query, archived: archived ? "1" : "0" }), { signal: abort.signal })
      .then(result => { if (!abort.signal.aborted) setData(result); })
      .catch(() => { if (!abort.signal.aborted) { setData(null); setListError("Não foi possível carregar os rascunhos."); } })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [query, archived, refresh]);

  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Operação indisponível."); }
    finally { lock.current = false; setBusy(false); }
  }

  async function open(id: string) {
    const { draft } = await draftRequest<{ draft: VisualDraft }>(new URLSearchParams({ id }));
    if (draft.archivedAt) throw new Error("O rascunho está arquivado. Restaure-o antes de editar.");
    setEditor(draft);
    setEditorKey(key => key + 1);
  }

  function copyVersion(name: string, version: VisualVersionSummary) {
    const label = name + " · v" + version.number;
    setEditor(null);
    setHistory(null);
    setCreation({ name, sourceVersionId: version.id, sourceLabel: label });
  }

  function saveNew(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!creation) return;
    void run(async () => {
      const { name, sourceDraftId, sourceVersionId } = creation;
      const { draft } = await draftRequest<{ draft: VisualDraft }>(new URLSearchParams(), draftMutation("POST", { name, sourceDraftId, sourceVersionId }));
      setCreation(null);
      setArchived(false);
      setSearch("");
      setRefresh(value => value + 1);
      setEditor(draft);
      setEditorKey(key => key + 1);
    });
  }

  function archive(row: DraftRow) {
    if (!row.archivedAt && !window.confirm("Arquivar este rascunho? Você poderá restaurá-lo depois.")) return;
    void run(async () => {
      try {
        await draftRequest(new URLSearchParams({ id: row.id }),
          draftMutation("PATCH", { action: row.archivedAt ? "restore" : "archive", revision: row.revision }));
      } finally {
        setRefresh(value => value + 1);
      }
    });
  }

  function more() {
    if (!data?.next) return;
    void run(async () => {
      const next = await draftRequest<DraftList>(new URLSearchParams({ q: query, archived: archived ? "1" : "0", after: data.next! }));
      setData(current => current === data ? { drafts: [...current.drafts, ...next.drafts], next: next.next } : current);
    });
  }

  return <section className="rounded-2xl border border-line bg-white p-4 shadow-soft sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h3 className="text-lg font-bold text-slate-950">Rascunhos de fluxos</h3><p className="mt-1 text-sm text-slate-600">Crie documentos visuais ou copie uma versão publicada para editar.</p></div>
      <button type="button" className={button + " text-brand"} disabled={busy} onClick={() => setCreation({ name: "" })}><FilePlus2 size={16} /> Novo fluxo</button>
    </div>
    {creation && <form onSubmit={saveNew} className="mt-4 flex flex-wrap items-end gap-2 rounded-xl bg-slate-50 p-3">
      <label className="min-w-[12rem] flex-1 text-xs font-semibold">Nome do novo rascunho
        <input className={field + " mt-1"} required maxLength={120} disabled={busy} value={creation.name} onChange={event => setCreation({ ...creation, name: event.target.value })} />
      </label>
      {!creation.sourceDraftId && <label className="min-w-[12rem] flex-1 text-xs font-semibold">Origem
        <select className={field + " mt-1"} disabled={busy} value={creation.sourceVersionId ?? ""} onChange={event => setCreation({ ...creation, sourceVersionId: event.target.value || undefined, sourceLabel: undefined })}>
          <option value="">Fluxo vazio</option>
          {creation.sourceVersionId && creation.sourceLabel && !published.some(item => item.id === creation.sourceVersionId) && <option value={creation.sourceVersionId}>{creation.sourceLabel}</option>}
          {published.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>}
      <button className={button} disabled={busy} type="button" onClick={() => setCreation(null)}>Cancelar</button>
      <button className={button + " text-brand"} disabled={busy} type="submit">{busy ? "Processando…" : "Criar rascunho"}</button>
    </form>}
    <div className="mt-4 flex flex-wrap items-end gap-2">
      <label className="min-w-[12rem] flex-1 text-xs font-semibold text-slate-700">Pesquisar por nome
        <input type="search" className={field + " mt-1"} maxLength={120} value={search} onChange={event => setSearch(event.target.value)} />
      </label>
      <div className="flex gap-1" role="group" aria-label="Estado dos rascunhos">
        <button type="button" className={button} aria-pressed={!archived} onClick={() => setArchived(false)}>Rascunhos</button>
        <button type="button" className={button} aria-pressed={archived} onClick={() => setArchived(true)}>Arquivados</button>
      </div>
    </div>
    {error && <p className="mt-2 text-sm text-rose-700" role="alert">{error}</p>}
    {loading && <p className="mt-2 text-sm text-slate-600" role="status">Carregando rascunhos…</p>}
    {listError && <div className="mt-2"><p role="alert" className="text-sm text-rose-700">{listError}</p><button type="button" className={button} onClick={() => setRefresh(value => value + 1)}>Tentar novamente</button></div>}
    {!loading && data && (data.drafts.length ? <ul className="mt-2 divide-y divide-slate-200">
      {data.drafts.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
        <div className="min-w-0">
          <p className="break-words text-sm font-semibold text-slate-900">{row.name}</p>
          <p className="text-xs text-slate-600">{row.archivedAt ? "Arquivado" : "Rascunho"} · Criado em {date.format(new Date(row.createdAt))} · Alterado em {date.format(new Date(row.updatedAt))}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {!row.archivedAt && <button type="button" disabled={busy} className={button} onClick={() => void run(() => open(row.id))}><Pencil size={15} /> Abrir</button>}
          {row.archivedAt && <button type="button" disabled={busy} className={button} onClick={() => setHistory(row)}>Histórico de versões</button>}
          <button type="button" disabled={busy} className={button} onClick={() => setCreation({ name: ("Cópia de " + row.name).slice(0, 120), sourceDraftId: row.id })}><Copy size={15} /> Duplicar</button>
          <button type="button" disabled={busy} className={button} onClick={() => archive(row)}>{row.archivedAt ? <RotateCcw size={15} /> : <Archive size={15} />}{row.archivedAt ? "Restaurar" : "Arquivar"}</button>
        </div>
      </li>)}
    </ul> : <p className="mt-3 text-sm text-slate-600">{archived ? "Nenhum rascunho arquivado." : "Nenhum rascunho encontrado."}</p>)}
    {!loading && data?.next && <button type="button" className={button} disabled={busy} onClick={more}>Carregar mais</button>}
    {history && <ChatbotPublicationHistory scope={{ draftId: history.id }} flowName={history.name}
      onClose={() => setHistory(null)} onCopy={version => copyVersion(history.name, version)} />}
    {editor && <Editor key={editorKey} draft={editor} flowName={editor.name} versionLabel="Editor visual"
      triggerLabel="Configure as conexões do rascunho no canvas."
      onClose={() => setEditor(null)} onSaved={() => setRefresh(value => value + 1)} onPublished={onPublished}
      onCopyVersion={version => copyVersion(editor.name, version)} onReload={() => open(editor.id)} />}
  </section>;
}
