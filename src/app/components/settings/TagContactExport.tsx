"use client";

import { useEffect, useState } from "react";
import { Download, X } from "lucide-react";
import type { SettingsTagRow } from "./settings-types";

export function TagContactExport({ tags, loading, onRefresh }: { tags: SettingsTagRow[]; loading: boolean; onRefresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [count, setCount] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (!open || !selected.length) return;
    const controller = new AbortController();
    fetch("/api/settings/tags/export", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "count", tagIds: selected }), signal: controller.signal
    }).then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (!controller.signal.aborted) setCount(data.count);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Não foi possível contar os clientes. Confira as tags e tente novamente.");
    });
    return () => controller.abort();
  }, [open, selected]);

  function toggle(id: string) {
    setCount(null);
    setError("");
    setSelected((previous) => previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id]);
  }

  function close() {
    setOpen(false);
    setSelected([]);
    setCount(null);
    setError("");
  }

  async function download() {
    setExporting(true);
    setError("");
    try {
      const response = await fetch("/api/settings/tags/export", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "export", tagIds: selected })
      });
      if (!response.ok) throw new Error("Export failed");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `clientes-por-tags-${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setError("Não foi possível exportar clientes. Tente novamente.");
    } finally {
      setExporting(false);
    }
  }

  return <>
    <button type="button" onClick={() => { setOpen(true); void onRefresh().catch(() => setError("Não foi possível atualizar as tags.")); }} disabled={loading}
      className="inline-flex h-10 items-center justify-center gap-2 rounded-full border border-line bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
      <Download className="h-4 w-4" /> Exportar clientes
    </button>
    {open && <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="tag-export-title" className="w-full max-w-lg rounded-2xl bg-white p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <h3 id="tag-export-title" className="text-xl font-bold text-slate-950">Exportar clientes</h3>
          <button type="button" aria-label="Fechar" disabled={exporting} onClick={close}><X className="h-5 w-5" /></button>
        </div>
        <p className="mt-2 text-sm text-slate-600">Selecione as tags. Clientes com pelo menos uma delas serão incluídos uma única vez.</p>
        <fieldset disabled={exporting || loading} className="mt-4 max-h-64 space-y-2 overflow-y-auto rounded-xl border border-line p-3">
          <legend className="px-1 text-sm font-semibold">Tags da empresa</legend>
          {!tags.length && <p className="text-sm text-slate-500">Nenhuma tag cadastrada.</p>}
          {tags.map((tag) => <label key={tag.id} className="flex items-center gap-2 rounded-lg p-2 text-sm hover:bg-slate-50">
            <input type="checkbox" checked={selected.includes(tag.id)} onChange={() => toggle(tag.id)} />
            <span>{tag.name}</span>
            {!tag.isActive && <span className="text-xs text-slate-500">(inativa)</span>}
          </label>)}
        </fieldset>
        <p role="status" className="mt-4 text-sm font-semibold text-slate-800">
          {!selected.length ? "0 clientes selecionados" : count === null ? (error ? "Contagem indisponível" : "Contando clientes…") : `${count.toLocaleString("pt-BR")} clientes selecionados`}
        </p>
        {error && <p role="alert" className="mt-2 text-sm text-rose-700">{error}</p>}
        <div className="mt-5 flex justify-end gap-3">
          <button type="button" disabled={exporting} onClick={close} className="rounded-full border border-line px-4 py-2 text-sm font-semibold">Cancelar</button>
          <button type="button" disabled={exporting || count === null || count === 0} onClick={download}
            className="rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {exporting ? "Exportando…" : "Baixar Excel (.xlsx)"}
          </button>
        </div>
      </div>
    </div>}
  </>;
}
