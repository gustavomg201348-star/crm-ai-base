"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { GitCompareArrows, History, X } from "lucide-react";
import type { ChatbotDefinition } from "@/lib/chatbot-definition";
import type { VisualVersionSummary } from "@/lib/chatbot-visual-publication";
import { compareChatbotVersions } from "@/lib/chatbot-visual-version-comparison";
import { publishedDefinition, readVersionData, type PublicationHistory, type PublicationScope } from "./publication-client";

const Viewer = dynamic(() => import("./ChatbotFlowViewer"), { ssr: false });
const button = "q-publication-button inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50";
const date = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });

type Props = { scope: PublicationScope; flowName: string; onClose: () => void; onCopy?: (version: VisualVersionSummary) => void };

export function ChatbotPublicationHistory({ scope, flowName, onClose, onCopy }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const [history, setHistory] = useState<PublicationHistory | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<{ version: VisualVersionSummary; definition: ChatbotDefinition } | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [comparison, setComparison] = useState<{ before: ChatbotDefinition; after: ChatbotDefinition } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const scopeKey = "draftId" in scope ? "draftId" : "flowId";
  const scopeId = "draftId" in scope ? scope.draftId : scope.flowId;

  useEffect(() => {
    modal.current?.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void readVersionData<PublicationHistory>(scopeKey === "draftId" ? { draftId: scopeId } : { flowId: scopeId }, undefined, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return;
        setHistory(value);
        setFrom(value.versions[1]?.id ?? "");
        setTo(value.versions[0]?.id ?? "");
      })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [scopeKey, scopeId, refresh]);

  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Operação indisponível."); }
    finally { lock.current = false; setBusy(false); }
  }

  function open(version: VisualVersionSummary) {
    void run(async () => setViewing({ version, ...await publishedDefinition(scope, version.id) }));
  }

  function compare() {
    void run(async () => {
      const [before, after] = await Promise.all([publishedDefinition(scope, from), publishedDefinition(scope, to)]);
      setComparison({ before: before.definition, after: after.definition });
    });
  }

  function more() {
    if (!history?.next) return;
    const cursor = String(history.next);
    void run(async () => {
      const page = await readVersionData<PublicationHistory>(scope, { before: cursor });
      setHistory({ ...page, versions: [...history.versions, ...page.versions] });
    });
  }

  return <dialog ref={modal} aria-labelledby="q-publication-history-title" onCancel={event => {
    event.preventDefault();
    if (viewing) setViewing(null);
    else onClose();
  }} onKeyDown={event => event.stopPropagation()}
  className="m-auto max-h-[90dvh] w-[min(94vw,48rem)] overflow-auto rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl backdrop:bg-slate-950/50">
    <div className="sticky top-0 flex items-center justify-between gap-3 border-b border-slate-200 bg-white p-4">
      <div className="min-w-0">
        <h2 id="q-publication-history-title" className="flex items-center gap-2 text-base font-bold"><History size={17} /> Histórico de versões</h2>
        <p className="truncate text-sm text-slate-600">{history?.flowName ?? flowName}</p>
      </div>
      <button type="button" className={button} onClick={onClose} aria-label="Fechar histórico"><X size={17} /></button>
    </div>
    <div className="space-y-3 p-4">
      {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
      {!history && (error ? <button type="button" className={button} onClick={() => { setError(""); setRefresh(value => value + 1); }}>Tentar novamente</button> :
        <p role="status" className="text-sm text-slate-600">Carregando versões…</p>)}
      {history?.versions.length === 0 && <p className="text-sm text-slate-600">Nenhuma versão publicada.</p>}
      {history && history.versions.length > 0 && <ul className="divide-y divide-slate-200">
        {history.versions.map(version => <li key={version.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div className="min-w-0">
            <p className="text-sm font-bold">v{version.number}{version.id === history.latestVersionId && <span className="ml-2 rounded-full bg-blue-50 px-2 py-1 text-xs text-blue-800">Mais recente</span>}</p>
            <p className="mt-1 break-words text-xs text-slate-600">{version.actorName ?? version.actorId ?? "Responsável não registrado"}
              {version.publishedAt && <> · {date.format(new Date(version.publishedAt))}</>}</p>
            <p className="mt-0.5 break-all font-mono text-[11px] text-slate-600" title={version.fingerprint}>SHA-256 {version.fingerprint}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={busy} onClick={() => open(version)}>Visualizar v{version.number}</button>
            {onCopy && <button type="button" className={button} disabled={busy} onClick={() => onCopy(version)}>Criar rascunho</button>}
          </div>
        </li>)}
      </ul>}
      {history?.next && <button type="button" className={button} disabled={busy} onClick={more}>Carregar versões anteriores</button>}
      {history && history.versions.length > 1 && <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
        <h3 className="flex items-center gap-2 text-sm font-bold"><GitCompareArrows size={16} /> Comparar versões</h3>
        <div className="flex flex-wrap items-end gap-2">
          {([{ label: "Versão de origem", value: from, update: setFrom },
            { label: "Versão de destino", value: to, update: setTo }]).map(({ label, value, update }) =>
            <label key={label} className="min-w-32 flex-1 text-xs font-semibold">{label}
              <select value={value} disabled={busy} onChange={event => { update(event.target.value); setComparison(null); }}
                className="mt-1 block min-h-9 w-full rounded-lg border border-slate-300 bg-white px-2 text-sm">
                {history.versions.map(version => <option value={version.id} key={version.id}>v{version.number}</option>)}
              </select>
            </label>)}
          <button type="button" className={button} disabled={busy || !from || !to || from === to} onClick={compare}>Comparar</button>
        </div>
        {comparison && <VersionDiff {...comparison} />}
      </div>}
    </div>
    {viewing && <Viewer definition={viewing.definition} flowName={history?.flowName ?? flowName}
      versionLabel={"Publicada v" + viewing.version.number} triggerLabel="Entrada da definição publicada."
      onClose={() => setViewing(null)} />}
  </dialog>;
}

function VersionDiff({ before, after }: { before: ChatbotDefinition; after: ChatbotDefinition }) {
  const { added, removed, changed, entryChanged, orderChanged } = compareChatbotVersions(before, after);
  return <div aria-live="polite" className="space-y-2 text-sm">
    <p>{added.length} adicionado(s) · {removed.length} removido(s) · {changed.length} alterado(s)</p>
    {entryChanged && <p>Etapa inicial · {before.entryStepId} → {after.entryStepId}</p>}
    {orderChanged && <p>Ordem dos blocos alterada.</p>}
    {added.map(step => <p key={step.id}>Adicionado · {step.id}</p>)}
    {removed.map(step => <p key={step.id}>Removido · {step.id}</p>)}
    {changed.map(step => <details key={step.after.id} className="rounded-lg border border-slate-200 bg-white p-2">
      <summary className="cursor-pointer font-semibold">Alterado · {step.after.id}</summary>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {[["Antes", step.before], ["Depois", step.after]].map(([label, value]) => <div key={String(label)} className="min-w-0">
          <p className="text-xs font-semibold">{String(label)}</p>
          <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(value, null, 2)}</pre>
        </div>)}
      </div>
    </details>)}
  </div>;
}
