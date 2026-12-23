"use client";

import React from "react";

import { RotateCcw, Search, SlidersHorizontal } from "lucide-react";
import { proposalStatusLabels, type ProposalFilters } from "@/lib/multicred-ui-contract";

export function MulticredFilters({
  filters,
  attendants,
  banks,
  products,
  onChange
}: {
  filters: ProposalFilters;
  attendants: Array<{ id: string; name: string }>;
  banks: string[];
  products: string[];
  onChange: (value: ProposalFilters) => void;
}) {
  const set = (key: keyof ProposalFilters, value: string) => onChange({ ...filters, [key]: value });
  const active = [
    filters.status,
    filters.bank,
    filters.product,
    filters.assignedUserId,
    filters.period,
    filters.endorsementFrom,
    filters.endorsementTo
  ].filter(Boolean).length;
  const field =
    "h-9 min-w-0 rounded border border-slate-200 bg-white px-2 text-xs outline-none focus:border-brand";
  return (
    <div className="relative mt-3 border-b border-slate-200 pb-3">
      <div className="flex items-start gap-2">
        <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded border border-slate-200 bg-white px-3 focus-within:border-brand">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            aria-label="Pesquisar propostas"
            maxLength={160}
            value={filters.search}
            onChange={(event) => set("search", event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-sm outline-none"
            placeholder="Nome, CPF ou contrato"
          />
        </label>
        <details className="group max-w-full">
          <summary className="flex h-9 cursor-pointer list-none items-center gap-2 rounded border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-blue-50">
            <SlidersHorizontal className="h-4 w-4" />
            Filtros{active > 0 && <span className="text-brand">{active}</span>}
          </summary>
          <div className="absolute left-0 right-0 z-20 mt-2 grid gap-3 rounded border border-slate-200 bg-white p-4 shadow-lg sm:grid-cols-2 lg:grid-cols-4">
            <label className="grid gap-1 text-xs text-slate-500">
              Status
              <select
                aria-label="Filtrar status"
                className={field}
                value={filters.status}
                onChange={(event) => set("status", event.target.value)}
              >
                <option value="">Todos os status</option>
                {Object.entries(proposalStatusLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-xs text-slate-500">
              Banco
              <select
                aria-label="Filtrar banco"
                className={field}
                value={filters.bank}
                onChange={(event) => set("bank", event.target.value)}
              >
                <option value="">Todos os bancos</option>
                {Array.from(new Set([...banks, filters.bank].filter(Boolean))).map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-xs text-slate-500">
              Produto
              <select
                aria-label="Filtrar produto"
                className={field}
                value={filters.product}
                onChange={(event) => set("product", event.target.value)}
              >
                <option value="">Todos os produtos</option>
                {Array.from(new Set([...products, filters.product].filter(Boolean))).map(
                  (value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  )
                )}
              </select>
            </label>
            <label className="grid gap-1 text-xs text-slate-500">
              Responsável
              <select
                aria-label="Filtrar responsável"
                className={field}
                value={filters.assignedUserId}
                onChange={(event) => set("assignedUserId", event.target.value)}
              >
                <option value="">Todos os responsáveis</option>
                {attendants.map((value) => (
                  <option key={value.id} value={value.id}>
                    {value.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-xs text-slate-500">
              Período
              <select
                aria-label="Filtrar período"
                className={field}
                value={filters.period}
                onChange={(event) => set("period", event.target.value)}
              >
                {[
                  ["", "Todo o período"],
                  ["today", "Hoje"],
                  ["yesterday", "Ontem"],
                  ["7d", "7 dias"],
                  ["30d", "30 dias"],
                  ["custom", "Personalizado"]
                ].map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-xs text-slate-500">
              Ordenação
              <select
                aria-label="Ordenar propostas"
                className={field}
                value={`${filters.sort}:${filters.direction}`}
                onChange={(event) => {
                  const [sort, direction] = event.target.value.split(":");
                  onChange({ ...filters, sort, direction });
                }}
              >
                {[
                  ["date:desc", "Mais recentes"],
                  ["date:asc", "Mais antigas"],
                  ["value:desc", "Maior valor liberado"],
                  ["value:asc", "Menor valor liberado"],
                  ["bank:asc", "Banco A–Z"],
                  ["product:asc", "Produto A–Z"],
                  ["status:asc", "Status A–Z"]
                ].map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {filters.period === "custom" && (
              <>
                <label className="grid gap-1 text-xs text-slate-500">
                  De
                  <input
                    aria-label="Data inicial"
                    className={field}
                    type="date"
                    value={filters.from}
                    onChange={(event) => set("from", event.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-xs text-slate-500">
                  Até
                  <input
                    aria-label="Data final"
                    className={field}
                    type="date"
                    value={filters.to}
                    onChange={(event) => set("to", event.target.value)}
                  />
                </label>
              </>
            )}
            <label className="grid gap-1 text-xs text-slate-500">
              Averbação de
              <input aria-label="Averbação inicial" className={field} type="date"
                min="0001-01-01" max="9999-12-31" value={filters.endorsementFrom ?? ""}
                onChange={(event) => set("endorsementFrom", event.target.value)} />
            </label>
            <label className="grid gap-1 text-xs text-slate-500">
              Averbação até
              <input aria-label="Averbação final" className={field} type="date"
                min="0001-01-01" max="9999-12-31" value={filters.endorsementTo ?? ""}
                onChange={(event) => set("endorsementTo", event.target.value)} />
            </label>
            <button
              type="button"
              onClick={() =>
                onChange({
                  ...filters,
                  search: "",
                  status: "",
                  bank: "",
                  product: "",
                  assignedUserId: "",
                  period: "",
                  from: "",
                  to: "",
                  endorsementFrom: "",
                  endorsementTo: "",
                  sort: "date",
                  direction: "desc",
                  page: "1"
                })
              }
              className="flex h-9 items-center justify-center gap-2 self-end rounded border border-slate-200 text-xs text-slate-600 hover:bg-blue-50"
            >
              <RotateCcw className="h-3 w-3" />
              Limpar filtros
            </button>
          </div>
        </details>
      </div>
    </div>
  );
}
