"use client";

import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  CalendarDays,
  Copy,
  Edit3,
  Eye,
  History,
  MoreHorizontal,
  Trash2
} from "lucide-react";
import {
  proposalStatusLabels,
  type ProposalRow,
  type ProposalStatus
} from "@/lib/multicred-ui-contract";
import type { MulticredPagination } from "@/lib/multicred-pagination";
import { formatMulticredCivilDate } from "@/lib/multicred-civil-date";
import { formatMulticredGrossAmount } from "@/lib/multicred-presentation";

export function proposalDisplayValues(proposal: ProposalRow) {
  return {
    gross: proposal.grossAmount ?? null,
    net: proposal.releasedAmount ?? null,
    registeredAt: proposal.createdAt,
    endorsedAt: proposal.endorsementDate ?? null,
    attachments: null
  };
}

function currency(value: string | null) {
  if (value === null || !Number.isFinite(Number(value))) return "—";
  return Number(value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function Actions({
  onView,
  onEdit,
  onHistory,
  onEndorsement,
  onDelete,
  name
}: {
  name: string;
  onView: () => void;
  onEdit: () => void;
  onHistory: () => void;
  onEndorsement?: () => void;
  onDelete: () => void;
}) {
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!position) return;
    menu.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    const close = () => setPosition(null);
    const outside = (event: PointerEvent) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !trigger.current?.contains(event.target as Node)
      )
        close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
        trigger.current?.focus();
      }
      if (event.key === "Tab") close();
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        const buttons = Array.from(
          menu.current?.querySelectorAll<HTMLButtonElement>("button") ?? []
        );
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[
          (index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length
        ]?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [position]);
  const action = (callback: () => void) => () => {
    setPosition(null);
    trigger.current?.focus({ preventScroll: true });
    callback();
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        title="Ações da proposta"
        aria-label={`Ações da proposta de ${name}`}
        aria-haspopup="menu"
        aria-expanded={Boolean(position)}
        className="grid h-8 w-8 place-items-center rounded text-slate-600 hover:bg-blue-200/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand"
        onClick={() => {
          const rect = trigger.current!.getBoundingClientRect();
          setPosition(
            position
              ? null
              : {
                  top: Math.min(rect.bottom + 4, window.innerHeight - 230),
                  left: Math.max(8, Math.min(rect.right - 220, window.innerWidth - 228))
                }
          );
        }}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {position &&
        createPortal(
          <div
            ref={menu}
            role="menu"
            aria-label="Ações da proposta"
            style={position}
            className="fixed z-[70] w-[220px] rounded border border-slate-200 bg-white p-1 shadow-lg"
          >
            <button
              role="menuitem"
              type="button"
              onClick={action(onView)}
              className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm hover:bg-blue-50 focus:bg-blue-50"
            >
              <Eye className="h-4 w-4" />
              Ver detalhes
            </button>
            <button
              role="menuitem"
              type="button"
              onClick={action(onEdit)}
              className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm hover:bg-blue-50 focus:bg-blue-50"
            >
              <Edit3 className="h-4 w-4" />
              Editar proposta
            </button>
            {onEndorsement && <button role="menuitem" type="button" onClick={action(onEndorsement)}
              className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm hover:bg-blue-50 focus:bg-blue-50">
              <CalendarDays className="h-4 w-4" />
              Alterar data de averbação
            </button>}
            <button
              role="menuitem"
              type="button"
              onClick={action(onHistory)}
              className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm hover:bg-blue-50 focus:bg-blue-50"
            >
              <History className="h-4 w-4" />
              Histórico de alterações
            </button>
            <div className="my-1 border-t border-slate-100" />
            <button
              role="menuitem"
              type="button"
              onClick={action(onDelete)}
              className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm text-rose-700 hover:bg-rose-50 focus:bg-rose-50"
            >
              <Trash2 className="h-4 w-4" />
              Remover proposta
            </button>
          </div>,
          document.body
        )}
    </>
  );
}

export function MulticredProposalTable({
  loaded = true,
  proposals,
  loading,
  pagination,
  error,
  onPage,
  onPageSize,
  onView,
  onEdit,
  onEndorsement,
  onUpdate,
  onDelete
}: {
  loaded?: boolean;
  proposals: ProposalRow[];
  loading: boolean;
  error: boolean;
  pagination: MulticredPagination | null;
  onPage: (page: number) => void;
  onPageSize: (size: string) => void;
  onView: (proposal: ProposalRow, history?: boolean) => void;
  onEdit: (proposal: ProposalRow) => void;
  onEndorsement?: (proposal: ProposalRow) => void;
  onUpdate: (id: string, value: { status: ProposalStatus }) => Promise<boolean>;
  onDelete: (proposal: ProposalRow) => void;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const [mutationError, setMutationError] = useState("");
  const date = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" });
  const update = async (row: ProposalRow, status: ProposalStatus) => {
    setPending((current) => [...current, row.id]);
    setMutationError("");
    try {
      if (!(await onUpdate(row.id, { status })))
        setMutationError("Não foi possível confirmar a alteração de status.");
    } catch {
      setMutationError("Não foi possível confirmar a alteração de status.");
    } finally {
      setPending((current) => current.filter((id) => id !== row.id));
    }
  };
  return (
    <div className="mt-3 min-w-0">
      {error && (
        <p
          role="alert"
          className="mb-2 border-l-2 border-rose-500 bg-rose-50 px-3 py-2 text-sm text-rose-800"
        >
          Não foi possível atualizar. Os resultados anteriores foram mantidos.
        </p>
      )}
      {mutationError && (
        <p role="alert" className="mb-2 text-sm text-rose-700">
          {mutationError}
        </p>
      )}
      <span role="status" aria-live="polite" className="sr-only">
        {copyStatus}
      </span>
      <div className="overflow-x-auto rounded border border-blue-100" aria-busy={loading}>
        <table
          className="w-full min-w-[1100px] border-collapse text-left text-xs"
          aria-label="Propostas Multicred"
        >
          <thead className="bg-white text-[11px] font-semibold uppercase text-slate-500">
            <tr>
              {[
                "Cliente / CPF",
                "Banco / produto",
                "Valor bruto",
                "Valor líquido",
                "Cadastro",
                "Averbação",
                "Status",
                "Anexos",
                ""
              ].map((label, index) => (
                <th
                  scope="col"
                  key={index}
                  className={`whitespace-nowrap border-b border-blue-100 px-3 py-3 ${index === 0 ? "sticky left-0 z-20 bg-white" : ""} ${index === 2 || index === 3 ? "text-right" : ""}`}
                >
                  {label || <span className="sr-only">Ações</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="text-slate-700">
            {proposals.map((proposal) => {
              const name = proposal.multicredClient?.name ?? proposal.contact.name;
              const cpf = proposal.multicredClient?.cpf ?? proposal.contact.cpf;
              const displayCpf =
                cpf?.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4") ||
                "CPF não cadastrado";
              const values = proposalDisplayValues(proposal);
              return (
                <tr
                  key={proposal.id}
                  className="h-[52px] border-b border-blue-100/70 odd:bg-[#f5f9ff] even:bg-[#edf4ff] hover:bg-[#dceafe]"
                >
                  <td className="sticky left-0 z-10 min-w-[168px] bg-inherit px-3 py-1.5 md:min-w-[210px]">
                    <button
                      type="button"
                      className="block max-w-[145px] truncate text-left text-[13px] font-semibold leading-4 text-slate-900 hover:text-brand hover:underline md:max-w-[260px]"
                      title={name}
                      onClick={() => onView(proposal)}
                    >
                      {name}
                    </button>
                    <span className="mt-0.5 flex items-center gap-1 text-[11px] text-slate-500">
                      {displayCpf}
                      {cpf && (
                        <button
                          type="button"
                          title="Copiar CPF"
                          aria-label={`Copiar CPF de ${name}`}
                          className="grid h-5 w-5 place-items-center rounded hover:bg-blue-200"
                          onClick={() => {
                            void navigator.clipboard.writeText(cpf.replace(/\D/g, "")).then(
                              () => setCopyStatus("CPF copiado."),
                              () => setCopyStatus("Não foi possível copiar o CPF.")
                            );
                          }}
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      )}
                    </span>
                  </td>
                  <td className="max-w-[230px] px-3 py-1.5">
                    <span
                      className="block truncate font-semibold leading-[14px]"
                      title={proposal.bank}
                    >
                      {proposal.bank}
                    </span>
                    <span
                      className="block truncate text-[11px] leading-[13px] text-slate-500"
                      title={proposal.product}
                    >
                      {proposal.product}
                    </span>
                    {proposal.contractNumber && (
                      <span className="block truncate text-[10px] leading-[11px] text-slate-500">
                        Contrato {proposal.contractNumber}
                      </span>
                    )}
                  </td>
                  <td
                    className="whitespace-nowrap px-3 py-2 text-right tabular-nums"
                    title="Valor bruto informado na proposta"
                  >
                    {formatMulticredGrossAmount(values.gross)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right font-semibold tabular-nums">
                    {currency(values.net)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                    {Number.isFinite(Date.parse(values.registeredAt))
                      ? date.format(new Date(values.registeredAt))
                      : "—"}
                  </td>
                  <td
                    className="whitespace-nowrap px-3 py-2 tabular-nums"
                    title="Data civil de averbação"
                  >
                    {formatMulticredCivilDate(values.endorsedAt)}
                  </td>
                  <td className="px-3 py-2">
                    <select
                      aria-label={`Status da proposta de ${name}`}
                      disabled={pending.includes(proposal.id)}
                      value={proposal.status}
                      onChange={(event) => {
                        void update(proposal, event.target.value as ProposalStatus);
                      }}
                      className={`h-7 w-[138px] rounded border px-2 text-[11px] font-medium outline-none focus:border-brand disabled:opacity-50 ${["PAID", "APPROVED"].includes(proposal.status) ? "border-emerald-200 bg-emerald-50 text-emerald-800" : ["CANCELED", "REJECTED"].includes(proposal.status) ? "border-rose-200 bg-rose-50 text-rose-800" : ["PENDING", "ANALYSIS", "REWORK", "FORMALIZING"].includes(proposal.status) ? "border-amber-200 bg-amber-50 text-amber-900" : "border-blue-200 bg-white text-blue-800"}`}
                    >
                      {Object.entries(proposalStatusLabels).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td
                    className="px-3 py-2 text-center text-slate-400"
                    title="Anexos de propostas ainda não disponíveis"
                  >
                    —
                  </td>
                  <td className="px-2 py-2">
                    <Actions
                      name={name}
                      onView={() => onView(proposal)}
                      onEdit={() => onEdit(proposal)}
                      onHistory={() => onView(proposal, true)}
                      onEndorsement={onEndorsement ? () => onEndorsement(proposal) : undefined}
                      onDelete={() => onDelete(proposal)}
                    />
                  </td>
                </tr>
              );
            })}
            {!proposals.length && (
              <tr>
                <td colSpan={9} className="px-4 py-10 text-center text-sm text-slate-500">
                {loading || (!loaded && !error) ? "Carregando propostas..." : error && !loaded ? "Não foi possível carregar as propostas." : "Nenhuma proposta encontrada."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs text-slate-500">
        <span role="status">
        {loading || (!loaded && !error)
            ? "Atualizando..."
          : !loaded ? "Consulta indisponível"
            : pagination
              ? `${pagination.total ? (pagination.page - 1) * pagination.pageSize + 1 : 0}–${Math.min(pagination.total, pagination.page * pagination.pageSize)} de ${pagination.total} propostas`
              : `${proposals.length} registros recebidos`}
        </span>
        {pagination && (
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2">
              Por página
              <select
                aria-label="Propostas por página"
                disabled={loading}
                value={pagination.pageSize}
                onChange={(event) => onPageSize(event.target.value)}
                className="h-8 rounded border border-slate-200 bg-white px-2 text-slate-700"
              >
                {[25, 50, 100].map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>
            <span>
              {pagination.page} / {Math.max(1, Math.ceil(pagination.total / pagination.pageSize))}
            </span>
            <button
              type="button"
              title="Página anterior"
              aria-label="Página anterior de propostas"
              className="grid h-8 w-8 place-items-center rounded border border-slate-200 bg-white disabled:opacity-35"
              disabled={loading || error || pagination.page === 1}
              onClick={() => onPage(pagination.page - 1)}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              title="Próxima página"
              aria-label="Próxima página de propostas"
              className="grid h-8 w-8 place-items-center rounded border border-slate-200 bg-white disabled:opacity-35"
              disabled={loading || error || !pagination.hasMore}
              onClick={() => onPage(pagination.page + 1)}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
