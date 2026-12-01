"use client";

import { useEffect, useState } from "react";
import type { SafeOpenCreditIntegration } from "@/lib/opencredit-integration.service";

type Impact = { integration: SafeOpenCreditIntegration; sessions: {
  items: { id: string; conversationId: string; state: string; deadlineAt: string }[]; hasMore: boolean;
} };
const button = "rounded-xl border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50";

export function OpenCreditPassiveInboundSettings({ integration, onChanged }: {
  integration: SafeOpenCreditIntegration; onChanged(row: SafeOpenCreditIntegration): void;
}) {
  const [impact, setImpact] = useState<Impact | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const path = `/api/integrations/opencredit/${encodeURIComponent(integration.id)}`;

  useEffect(() => {
    const abort = new AbortController();
    setImpact(null);
    void fetch(path, { cache: "no-store", signal: abort.signal }).then(async response => {
      if (!response.ok) throw new Error("READ_FAILED");
      const result = await response.json() as Impact;
      if (!abort.signal.aborted) { setImpact(result); setError(""); }
    }).catch(() => { if (!abort.signal.aborted) setError("Não foi possível verificar a configuração e as sessões. Recarregue antes de alterar."); });
    return () => abort.abort();
  }, [path, integration.updatedAt, revision]);

  async function toggle() {
    if (busy || !impact) return;
    const enabled = !impact.integration.passiveInboundEnabled;
    if (!window.confirm(enabled
      ? "Ativar o recebimento de novos leads? AutoStart, materialização, worker e legado não serão alterados."
      : "Desativar o recebimento? Webhooks e reentregas serão recusados com HTTP 403. Jobs e envios em andamento não serão cancelados. Sessões financeiras de IA vinculadas à captação podem ser bloqueadas; conclua ou encaminhe esses atendimentos antes da desativação definitiva. O simulador comercial direto não será alterado.")) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(path, { method: "PATCH", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          passiveInboundEnabled: enabled, expectedUpdatedAt: impact.integration.updatedAt,
        }) });
      if (!response.ok) throw new Error("SAVE_FAILED");
      const result = await response.json() as { integration: SafeOpenCreditIntegration };
      onChanged(result.integration);
      setImpact(null); setRevision(v => v + 1);
      setNotice(enabled ? "Recebimento de leads ativado. Demais controles preservados." : "Recebimento de leads desativado. Simulador comercial direto preservado.");
    } catch {
      // No blind retry: a lost response can follow a successful write.
      setImpact(null);
      setError("Não foi possível confirmar a alteração. Recarregue para reconciliar o estado antes de tentar novamente. A ativação exige legado desativado, sem pausa, scope e secret válidos.");
    } finally { setBusy(false); }
  }

  return <section aria-label="Recebimento de leads OpenCredit" className="space-y-3 rounded-xl border border-line p-3">
    <h3 className="text-sm font-semibold">Recebimento de leads (inbox passiva)</h3>
    <p className="text-sm">Inbox passiva: {(impact?.integration ?? integration).passiveInboundEnabled ? "Habilitada" : "Desabilitada"}</p>
    <p className="text-xs text-slate-500">Controle exclusivo da captação. Não altera AutoStart, materialização, worker, webhook legado, credenciais ou simulador comercial direto.</p>
    <p className="text-xs text-slate-500">Ao desativar, novas entregas e reentregas recebem HTTP 403. Jobs e envios em andamento permanecem. Desligue AutoStart e planeje a parada do worker separadamente.</p>
    <p className="text-xs text-amber-800">Sessões financeiras de IA originadas pela captação ainda dependem dos gates. Conclua ou encaminhe ao humano antes da desativação definitiva. Esta leitura é indicativa e não impede que novas sessões apareçam.</p>
    {impact && <details className="text-sm">
      <summary>Sessões financeiras vinculadas que exigem avaliação: {impact.sessions.items.length}{impact.sessions.hasMore ? "+ (lista limitada a 20)" : ""}</summary>
      <p className="text-xs text-slate-500">Inclui sessões não finalizadas mesmo com prazo vencido, resultados UNKNOWN e concluídas ainda no prazo. Sem dados pessoais; use o ID da conversa no atendimento autorizado.</p>
      <ul className="space-y-2 break-all">{impact.sessions.items.map(s => <li key={s.id}>
        Sessão {s.id} · conversa {s.conversationId} · {s.state} · prazo {new Date(s.deadlineAt).toLocaleString("pt-BR")}
      </li>)}</ul>
    </details>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={button} disabled={busy || !impact}
        onClick={() => void toggle()}>{busy ? "Salvando..." : (impact?.integration ?? integration).passiveInboundEnabled ? "Desativar recebimento de leads" : "Ativar recebimento de leads"}</button>
      <button type="button" className={button} disabled={busy} onClick={() => setRevision(v => v + 1)}>Recarregar recebimento e sessões</button>
    </div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="text-sm text-teal-700">{notice}</p>}
  </section>;
}
