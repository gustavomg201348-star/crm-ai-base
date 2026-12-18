"use client";

import React, { type ReactNode } from "react";
import {
  AlertTriangle,
  Banknote,
  Check,
  CheckCheck,
  CircleDollarSign,
  Clock3,
  FileText,
  TrendingUp
} from "lucide-react";
import type { ProposalMetrics } from "@/lib/multicred-ui-contract";

function currency(value: number) {
  return Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function MulticredDashboard({
  metrics,
  loaded,
  loading,
  error,
  filters
}: {
  metrics: ProposalMetrics;
  loaded: boolean;
  loading: boolean;
  error: boolean;
  filters: ReactNode;
}) {
  const stats = [
    { label: "Propostas", value: String(metrics.totalProposals ?? metrics.count), icon: FileText },
    { label: "Em análise", value: String(metrics.analysisCount ?? 0), icon: Clock3 },
    { label: "Pendentes", value: String(metrics.pendingCount ?? 0), icon: AlertTriangle },
    { label: "Aprovadas", value: String(metrics.approvedCount ?? 0), icon: Check },
    { label: "Pagas", value: String(metrics.paidCount ?? 0), icon: CheckCheck },
    { label: "Comissão prevista", value: currency(metrics.commissionForecast), icon: Banknote },
    {
      label: "Comissão recebida",
      value: currency(metrics.commissionReceived ?? 0),
      icon: CircleDollarSign
    },
    { label: "Ticket médio", value: currency(metrics.ticketAverage), icon: TrendingUp }
  ];
  return (
    <section
      role="tabpanel"
      id="multicred-dashboard-panel"
      aria-labelledby="multicred-dashboard-tab"
      className="min-w-0"
      aria-busy={loading}
    >
      <h3 className="text-sm font-semibold text-slate-900">Dashboard</h3>
      {filters}
      <p role="status" className="mt-3 text-xs text-slate-500">
        {loading
          ? "Atualizando indicadores..."
          : error && loaded
            ? "Indicadores da última consulta confirmada"
            : loaded
              ? "Indicadores do período e filtros selecionados"
              : "Indicadores indisponíveis"}
      </p>
      {error && (
        <p
          role="alert"
          className="mt-2 border-l-2 border-rose-500 bg-rose-50 px-3 py-2 text-sm text-rose-800"
        >
          Não foi possível atualizar. Os indicadores anteriores foram mantidos.
        </p>
      )}
      <dl
        aria-label="Indicadores Multicred"
        className="mt-3 grid min-w-0 grid-cols-2 border-l border-t border-blue-100 bg-white lg:grid-cols-4"
      >
        {stats.map(({ label, value, icon: Icon }) => (
          <div
            key={label}
            className="min-w-0 border-b border-r border-blue-100 px-3 py-4 sm:px-5 sm:py-5"
          >
            <dt className="flex min-h-8 items-start gap-2 text-xs font-medium text-slate-500">
              <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-brand" />
              <span>{label}</span>
            </dt>
            <dd className="mt-1 break-words text-lg font-semibold tabular-nums text-slate-900 sm:text-xl">
              {loaded ? value : "—"}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
