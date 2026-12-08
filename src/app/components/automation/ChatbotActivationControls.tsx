"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Power, RefreshCw, ShieldAlert } from "lucide-react";
import type { ChatbotActivationView } from "@/lib/chatbot-activation-read";
import type { ActivationScope } from "@/lib/chatbot-activation-contract";

const endpoint = "/api/chatbot/activation-controls";
const changedEvent = "qevora:chatbot-activation-changed";
const reasons: Record<string, string> = {
  GENERAL_DISABLED: "Controle geral desligado", COMMERCIAL_DISABLED: "Comercial genérico desligado",
  FLOW_DISABLED: "Fluxo não autorizado", BINDING_DISABLED: "Vinculação não autorizada",
  FLOW_AUTHORIZATION_REVOKED: "Fluxo exige nova autorização", BINDING_AUTHORIZATION_REVOKED: "Vinculação exige nova autorização",
  BINDING_CONFIGURATION_CHANGED: "Configuração alterada; autorize novamente", PILOT_NOT_RELEASED: "Piloto comercial não liberado",
  ARCHIVED: "Vinculação arquivada", AUTHORIZATION_EVIDENCE_MISSING: "Evidência de autorização ausente",
  BINDING_AUTHORIZATION_REQUIRED: "Depende de cada vinculação"
};
const button = "inline-flex items-center gap-1.5 rounded border border-slate-300 px-3 py-1.5 text-xs font-semibold disabled:opacity-50";
export default function ChatbotActivationControls({ campaignId }: { campaignId?: string }) {
  const [data, setData] = useState<ChatbotActivationView | null>(null);
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [cursors, setCursors] = useState<{ flow?: string; binding?: string; event?: string }>({});
  const requestSequence = useRef(0);
  const read = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++requestSequence.current;
    const params = new URLSearchParams({ ...cursors, ...(campaignId ? { campaignId } : {}) });
    const response = await fetch(endpoint + "?" + params.toString(), { cache: "no-store", signal });
    if (!response.ok) throw new Error("Não foi possível confirmar os controles no servidor.");
    const value = await response.json() as ChatbotActivationView;
    if (!value.company || !Array.isArray(value.flows) || !Array.isArray(value.bindings) || !Array.isArray(value.events))
      throw new Error("Resposta inválida ao consultar controles.");
    if (!signal?.aborted && sequence === requestSequence.current) setData(value);
  }, [campaignId, cursors]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void read(controller.signal).catch(error => {
      if (!controller.signal.aborted) setError(error.message);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    const refresh = () => { void read(controller.signal).catch(error => {
      if (!controller.signal.aborted) setError(error.message);
    }); };
    window.addEventListener(changedEvent, refresh);
    window.addEventListener("focus", refresh);
    return () => { controller.abort(); window.removeEventListener(changedEvent, refresh); window.removeEventListener("focus", refresh); };
  }, [read]);
  async function change(scope: ActivationScope, enabled: boolean, revision: number, targetId?: string) {
    if (enabled && !window.confirm("Confirmar esta autorização administrativa? O piloto comercial continuará bloqueado.")) return;
    setBusy(true); setError(""); setNotice("");
    let confirmed = false;
    try {
      const response = await fetch(endpoint, { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, enabled, expectedRevision: revision, requestId: crypto.randomUUID(),
          confirmed: enabled, ...(targetId ? { targetId } : {}) }) });
      const result = await response.json();
      if (!response.ok || typeof result.eventId !== "string") throw new Error(
        response.status === 409 ? "Conflito de revisão. Atualize os controles e confira o estado antes de tentar novamente." :
          enabled ? "Autorização não confirmada." : "Desligamento não confirmado pelo servidor.");
      confirmed = true;
      setNotice(enabled ? "Autorização administrativa confirmada. Piloto não liberado." :
        result.cleanupPending ? "Desligamento confirmado. Novos despachos bloqueados; limpeza pendente." : "Desligamento confirmado.");
      await read();
      window.dispatchEvent(new Event(changedEvent));
    } catch (error) {
      setError(confirmed ? "Operação confirmada, mas a consulta do estado falhou. Atualize antes de continuar." :
        error instanceof Error ? error.message : "Operação não confirmada.");
    } finally { setBusy(false); }
  }
  const toggle = (label: string, scope: ActivationScope, enabled: boolean, revision: number, targetId?: string) => (
    <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-800">
      <input type="checkbox" checked={enabled} disabled={busy || loading} aria-label={label}
        onChange={event => void change(scope, event.target.checked, revision, targetId)} className="h-4 w-4 accent-blue-600" />
      {label}
    </label>
  );
  return <section className="border-y border-slate-200 bg-white py-4" aria-label="Controles de ativação do chatbot">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 className="flex items-center gap-2 text-base font-semibold text-slate-950"><ShieldAlert size={18} /> Autorizações do chatbot</h3>
      <div className="flex gap-2">
        <button type="button" className={button} title="Atualizar controles" disabled={busy}
          onClick={() => { setError(""); void read().catch(error => setError(error.message)); }}><RefreshCw size={14} /> Atualizar</button>
        <button type="button" className={button + " border-red-300 text-red-700"} disabled={busy || !data}
          onClick={() => data && void change("GENERAL", false, data.company.revision)}><Power size={14} /> Desligar todos</button>
      </div>
    </div>
    {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="mt-3 text-sm text-slate-700">{notice}</p>}
    {!data ? <p role="status" className="mt-3 text-sm text-slate-500">{loading ? "Consultando controles..." : "Estado não confirmado."}</p> : <>
      <div className="mt-4 flex flex-wrap gap-x-6 gap-y-3">
        {toggle("Controle geral", "GENERAL", data.company.general, data.company.revision)}
        {toggle("Comercial genérico", "COMMERCIAL", data.company.commercial, data.company.revision)}
        <span className="text-sm font-medium text-amber-800">{data.pilotReleased ? "Piloto liberado" : "Piloto comercial bloqueado"}</span>
      </div>
      <div className="mt-5 grid gap-5 xl:grid-cols-2">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-950">Fluxos publicados</h4>
          {data.flows.length === 0 && <p className="mt-2 text-sm text-slate-500">Nenhum fluxo visual nesta página.</p>}
          <ul className="mt-2 divide-y divide-slate-100">{data.flows.map(flow => <li key={flow.id} className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words text-sm text-slate-800">{flow.name} · {flow.publishedVersion ? "v" + flow.publishedVersion : "Sem publicação"}</span>
              {toggle("Autorizar fluxo", "FLOW", flow.configured, flow.revision, flow.id)}
            </div>
            <p className="mt-1 text-xs text-slate-500">Efetivo: bloqueado · {reasons[flow.reason] ?? flow.reason}</p>
          </li>)}</ul>
          {data.next.flow && <button type="button" disabled={busy} className={button} onClick={() => setCursors(c => ({ ...c, flow: data.next.flow! }))}>Próxima página de fluxos</button>}
        </div>
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-950">Vinculações de campanhas</h4>
          {data.bindings.length === 0 && <p className="mt-2 text-sm text-slate-500">Nenhuma vinculação nesta página.</p>}
          <ul className="mt-2 divide-y divide-slate-100">{data.bindings.map(binding => <li key={binding.id} className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words text-sm text-slate-800">{binding.name} · vinculada v{binding.version}</span>
              {toggle("Autorizar vinculação", "BINDING", binding.configured, binding.revision, binding.id)}
            </div>
            <p className="mt-1 text-xs text-slate-500">Efetivo: {binding.effective ? "elegível" : "bloqueado"}{binding.reason ? " · " + (reasons[binding.reason] ?? binding.reason) : ""}</p>
          </li>)}</ul>
          {data.next.binding && <button type="button" disabled={busy} className={button} onClick={() => setCursors(c => ({ ...c, binding: data.next.binding! }))}>Próxima página de vínculos</button>}
        </div>
      </div>
      <details className="mt-4 border-t border-slate-200 pt-3">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Histórico administrativo</summary>
        <ul className="mt-2 divide-y divide-slate-100">{data.events.map(event => <li key={event.id} className="flex flex-wrap justify-between gap-2 py-2 text-xs text-slate-600">
          <span>{event.actor.name} · {event.scope} · {event.desiredEnabled ? "Autorizado" : "Desligado"} · revisão {event.nextRevision}</span>
          <time>{new Date(event.createdAt).toLocaleString("pt-BR")}</time>
        </li>)}</ul>
        {data.next.event && <button type="button" disabled={busy} className={button} onClick={() => setCursors(c => ({ ...c, event: data.next.event! }))}>Eventos anteriores</button>}
      </details>
      {Object.keys(cursors).length > 0 && <button type="button" className={button + " mt-3"} onClick={() => setCursors({})}>Voltar ao início</button>}
    </>}
  </section>;
}
