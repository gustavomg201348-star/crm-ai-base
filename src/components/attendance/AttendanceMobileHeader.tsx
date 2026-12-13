import { ArrowRight } from "lucide-react";

type AttendanceMobileHeaderProps = {
  name: string;
  phone: string;
  phoneLabel: string;
  statusLabel: string;
  channelLabel?: string | null;
  onBack: () => void;
  onCopyPhone: () => void;
  onOpenActions: () => void;
  onOpenDetails: () => void;
};

const actionClass = "inline-flex h-9 shrink-0 items-center rounded-full border border-line bg-white px-2.5 text-sm font-semibold text-slate-600 shadow-sm hover:border-blue-200 hover:bg-blue-50 hover:text-brand";

export function AttendanceMobileHeader({
  name, phone, phoneLabel, statusLabel, channelLabel, onBack, onCopyPhone, onOpenActions, onOpenDetails
}: AttendanceMobileHeaderProps) {
  return (
    <header className="flex shrink-0 flex-col gap-1 border-b border-line/70 px-3 py-2 xl:hidden">
      <div className="flex min-w-0 items-center gap-2">
        <button type="button" aria-label="Voltar" className={actionClass} onClick={onBack}>
          <ArrowRight aria-hidden="true" className="h-4 w-4 rotate-180" />
          <span className="ml-1 hidden sm:inline">Voltar</span>
        </button>
        <div className="relative grid h-9 w-9 shrink-0 place-items-center rounded-full bg-slate-50 text-sm font-black text-slate-700 shadow-sm ring-1 ring-slate-200">
          {name.slice(0, 1).toUpperCase() || "C"}
          <span className="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-white bg-emerald-500 ring-1 ring-emerald-100" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-sm font-black leading-5 text-slate-950">{name}</h3>
          {phone && (
            <button
              type="button"
              className="block max-w-full truncate rounded-sm text-left text-xs font-medium text-slate-500 hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-100"
              title="Clique para copiar"
              aria-label={"Copiar telefone " + phoneLabel}
              onClick={onCopyPhone}
            >
              {phone}
            </button>
          )}
        </div>
      </div>
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="shrink-0 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-600 shadow-sm">
          {statusLabel}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block w-fit max-w-full break-words rounded-xl border border-blue-100 bg-blue-50/70 px-2 py-0.5 text-[11px] font-semibold text-blue-700 shadow-sm" title={channelLabel ?? undefined}>
            {channelLabel}
          </span>
        </span>
        <button type="button" className={actionClass} onClick={onOpenActions}>Ações</button>
        <button type="button" className={actionClass} onClick={onOpenDetails}>Detalhes</button>
      </div>
    </header>
  );
}
