"use client";

import React, { type FormEvent, useEffect, useRef, useState } from "react";
import { MulticredProposalTable } from "./MulticredProposalTable";
import { MulticredFilters } from "./MulticredFilters";
import { MulticredDashboard } from "./MulticredDashboard";
import { MulticredContactPicker } from "./MulticredContactPicker";
import { proposalClientIdentity } from "@/lib/multicred-form-identity";
import { formatMulticredCivilDate } from "@/lib/multicred-civil-date";
import { useMulticredDialog } from "./useMulticredDialog";
import type { MulticredPagination } from "@/lib/multicred-pagination";
import { formatMulticredGrossAmount, multicredClientChoices, multicredMoneyInput } from "@/lib/multicred-presentation";
import clsx from "clsx";
import { Check, Edit3, FileText, Plus, Search, Trash2, X } from "lucide-react";
import { formatRelativeDate } from "@/lib/format-relative-date";
import {
  type ProposalStatus,
  type ProposalRow,
  type ProposalMetrics,
  type ProposalFilters,
  type MulticredClientRow,
  type MulticredClientForm,
  type MulticredProductShortcut,
  type MulticredProductForm,
  type MulticredProposalPayload,
  proposalStatusLabels,
  fallbackMulticredProducts
} from "@/lib/multicred-ui-contract";

function formatCurrency(value: number | string) {
  return Number(value || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL"
  });
}

function formatCpf(value?: string | null) {
  const digits = value?.replace(/\D/g, "") ?? "";
  if (digits.length !== 11) return value?.trim() ?? "";
  return digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4");
}

function ContactInput({
  value,
  onChange,
  ...props
}: {
  value: string;
  onChange: (value: string) => void;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange">) {
  return (
    <input
      className="h-10 rounded border border-line px-3 outline-none"
      aria-label={props["aria-label"] ?? props.placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      {...props}
    />
  );
}

function createEmptyMulticredClientForm(): MulticredClientForm {
  return {
    contactId: "",
    name: "",
    cpf: "",
    rg: "",
    birthDate: "",
    motherName: "",
    maritalStatus: "",
    phone: "",
    whatsapp: "",
    email: "",
    zipCode: "",
    street: "",
    number: "",
    complement: "",
    district: "",
    city: "",
    state: "",
    bank: "",
    agency: "",
    account: "",
    accountType: "",
    pixKey: "",
    notes: ""
  };
}

function multicredClientToForm(client: MulticredClientRow): MulticredClientForm {
  return {
    contactId: client.contactId ?? "",
    name: client.name ?? "",
    cpf: client.cpf ?? "",
    rg: client.rg ?? "",
    birthDate: client.birthDate ? client.birthDate.slice(0, 10) : "",
    motherName: client.motherName ?? "",
    maritalStatus: client.maritalStatus ?? "",
    phone: client.phone ?? "",
    whatsapp: client.whatsapp ?? "",
    email: client.email ?? "",
    zipCode: client.zipCode ?? "",
    street: client.street ?? "",
    number: client.number ?? "",
    complement: client.complement ?? "",
    district: client.district ?? "",
    city: client.city ?? "",
    state: client.state ?? "",
    bank: client.bank ?? "",
    agency: client.agency ?? "",
    account: client.account ?? "",
    accountType: client.accountType ?? "",
    pixKey: client.pixKey ?? "",
    notes: client.notes ?? ""
  };
}

function QuickSelectGroup({
  label,
  options,
  value,
  otherValue,
  onChange,
  onOtherChange
}: {
  label: string;
  options: string[];
  value: string;
  otherValue: string;
  onChange: (value: string) => void;
  onOtherChange: (value: string) => void;
}) {
  const isOther = value === "Outros" || (value && !options.includes(value));

  return (
    <div>
      <p className="text-sm font-bold">{label}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {options.map((option) => (
          <button
            key={option}
            className={clsx(
              "rounded-full border px-3 py-2 text-sm font-semibold transition",
              value === option || (option === "Outros" && isOther)
                ? "border-brand bg-blue-50 text-brand"
                : "border-line bg-white text-slate-600 hover:bg-slate-50"
            )}
            onClick={() => onChange(option)}
            type="button"
          >
            {option}
          </button>
        ))}
      </div>
      {isOther && (
        <input
          className="mt-3 h-10 w-full rounded border border-line px-3 text-sm outline-none"
          placeholder="Digite manualmente"
          value={otherValue}
          onChange={(event) => onOtherChange(event.target.value)}
        />
      )}
    </div>
  );
}

function ProductQuickSelect({
  options,
  value,
  onChange
}: {
  options: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  const isKnown = options.includes(value);
  return (
    <QuickSelectGroup
      label="Produto"
      options={options}
      value={isKnown ? value : value ? "Outros" : ""}
      otherValue={isKnown ? "" : value}
      onChange={(next) => onChange(next === "Outros" ? "" : next)}
      onOtherChange={onChange}
    />
  );
}

function BankQuickSelect({
  options,
  value,
  onChange,
  onSelect
}: {
  options: string[];
  value: string;
  onChange: (value: string) => void;
  onSelect: () => void;
}) {
  const isKnown = options.includes(value);
  return (
    <QuickSelectGroup
      label="Banco"
      options={options}
      value={isKnown ? value : value ? "Outros" : ""}
      otherValue={isKnown ? "" : value}
      onChange={(next) => {
        onChange(next === "Outros" ? "" : next);
        if (next !== "Outros") onSelect();
      }}
      onOtherChange={onChange}
    />
  );
}

export function Multicred({
  attendants,
  contacts,
  clients,
  clientsLoading,
  clientSearch,
  filters,
  loading,
  metrics,
  products,
  productsLoading,
  proposals,
  dataLoaded,
  pagination,
  pageError,
  onClientSearchChange,
  onCreateClient,
  onCreateProduct,
  onCreateProposal,
  onDeleteProposal,
  onFiltersChange,
  onLoadClientDetail,
  onRefreshClients,
  onRefreshProducts,
  onUpdateClient,
  onUpdateProposal
}: {
  attendants: Array<{ id: string; name: string }>;
  contacts: Array<{ id: string; name: string; phone: string }>;
  clients: MulticredClientRow[];
  clientsLoading: boolean;
  clientSearch: string;
  filters: ProposalFilters;
  loading: boolean;
  metrics: ProposalMetrics;
  products: MulticredProductShortcut[];
  productsLoading: boolean;
  proposals: ProposalRow[];
  dataLoaded: boolean;
  pagination: MulticredPagination | null;
  pageError: boolean;
  onClientSearchChange: (search: string) => void;
  onCreateClient: (payload: MulticredClientForm) => Promise<MulticredClientRow | null>;
  onCreateProduct: (payload: MulticredProductForm) => Promise<MulticredProductShortcut | null>;
  onCreateProposal: (payload: MulticredProposalPayload) => Promise<boolean>;
  onDeleteProposal: (id: string) => Promise<void>;
  onFiltersChange: (filters: ProposalFilters) => void;
  onLoadClientDetail: (id: string) => Promise<MulticredClientRow | null>;
  onRefreshClients: () => Promise<void>;
  onRefreshProducts: () => Promise<void>;
  onUpdateClient: (id: string, payload: MulticredClientForm) => Promise<MulticredClientRow | null>;
  onUpdateProposal: (
    id: string,
    payload: Partial<{
      bank: string;
      multicredClientId?: string | null;
      assignedUserId?: string | null;
      agreement: string;
      product: string;
      operation: string;
      proposalNumber: string;
      contractNumber: string;
      amount: string;
      grossAmount: string | null;
      endorsementDate: string | null;
      financedAmount: string;
      releasedAmount: string;
      installmentAmount: string;
      term: string;
      commission: string;
      commissionReceived: string;
      notes: string;
      status: ProposalStatus;
    }>
  ) => Promise<boolean>;
}) {
  const [activeTab, setActiveTab] = useState<"dashboard" | "proposals" | "clients">("proposals");
  const [showForm, setShowForm] = useState(false);
  const [proposalStep, setProposalStep] = useState<1 | 2 | 3 | 4>(1);
  const [endorsementProposal, setEndorsementProposal] = useState<ProposalRow | null>(null);
  const [endorsementDate, setEndorsementDate] = useState("");
  const [endorsementError, setEndorsementError] = useState("");
  const [quickClientOpen, setQuickClientOpen] = useState(false);
  const [clientSubmitError, setClientSubmitError] = useState("");
  const [selectedProposal, setSelectedProposal] = useState<ProposalRow | null>(null);
  const [historyRequested, setHistoryRequested] = useState(false);
  const historyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setSelectedProposal((current) =>
      current ? (proposals.find((proposal) => proposal.id === current.id) ?? current) : null
    );
  }, [proposals]);
  useEffect(() => {
    if (historyRequested && selectedProposal)
      historyRef.current?.scrollIntoView({ block: "start" });
  }, [historyRequested, selectedProposal]);
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedProposal(null);
        setEditingProposalId(null);
        setShowForm(false);
        setEndorsementProposal(null);
      }
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, []);
  const [showProductForm, setShowProductForm] = useState(false);
  const [showClientForm, setShowClientForm] = useState(false);
  const [clientFormTab, setClientFormTab] = useState<"personal" | "address" | "bank" | "notes">(
    "personal"
  );
  const [editingClientId, setEditingClientId] = useState<string | null>(null);
  const [selectedClientDetail, setSelectedClientDetail] = useState<MulticredClientRow | null>(null);
  const [clientDetailLoading, setClientDetailLoading] = useState(false);
  const [clientForm, setClientForm] = useState<MulticredClientForm>(createEmptyMulticredClientForm);
  const [editingProposalId, setEditingProposalId] = useState<string | null>(null);
  const editClientChoices = multicredClientChoices(
    clients,
    proposals.find((proposal) => proposal.id === editingProposalId)?.multicredClient
  );
  const [proposalFormError, setProposalFormError] = useState("");
  const proposalSavingRef = useRef(false);
  const [proposalSaving, setProposalSaving] = useState(false);
  const proposalDialogRef = useMulticredDialog(
    showForm
      ? "new"
      : editingProposalId
        ? `edit:${editingProposalId}`
        : selectedProposal
          ? `view:${selectedProposal.id}`
          : null
  );
  const endorsementDialogRef = useMulticredDialog(endorsementProposal?.id ?? null);
  const [form, setForm] = useState({
    contactId: "",
    multicredClientId: "",
    bank: "Banco Master",
    agreement: "FGTS",
    product: "Antecipacao FGTS",
    operation: "",
    proposalNumber: "",
    contractNumber: "",
    amount: "",
    grossAmount: "",
    endorsementDate: "",
    financedAmount: "",
    releasedAmount: "",
    installmentAmount: "",
    term: "",
    commission: "",
    commissionReceived: "",
    notes: "",
    assignedUserId: "",
    status: "NEW" as ProposalStatus
  });
  const [editForm, setEditForm] = useState({
    multicredClientId: "",
    bank: "",
    agreement: "",
    product: "",
    operation: "",
    proposalNumber: "",
    contractNumber: "",
    amount: "",
    grossAmount: "",
    endorsementDate: "",
    financedAmount: "",
    releasedAmount: "",
    installmentAmount: "",
    term: "",
    commission: "",
    commissionReceived: "",
    notes: "",
    assignedUserId: "",
    status: "NEW" as ProposalStatus
  });
  const [productForm, setProductForm] = useState<MulticredProductForm>({
    bankName: "",
    bankCode: "",
    bankColor: "blue",
    bankCategory: "",
    agreement: "",
    product: "",
    description: ""
  });
  const clientFormTabs = [
    { id: "personal", label: "Dados pessoais" },
    { id: "address", label: "Endereco" },
    { id: "bank", label: "Dados bancarios" },
    { id: "notes", label: "Observacoes" }
  ] as const;

  const selectedMulticredClient =
    clients.find((client) => client.id === form.multicredClientId) ?? null;
  const selectedContactId = form.contactId || selectedMulticredClient?.contactId || "";
  const visibleProducts = products.length > 0 ? products : fallbackMulticredProducts;
  const statusOptions = Object.entries(proposalStatusLabels) as Array<[ProposalStatus, string]>;
  const productColorOptions = ["blue", "emerald", "violet", "amber", "slate"] as const;
  const proposalSteps = [
    { id: 1, label: "Cliente" },
    { id: 2, label: "Produto" },
    { id: 3, label: "Banco" },
    { id: 4, label: "Dados" }
  ] as const;
  const quickProducts = [
    "FGTS",
    "CLT",
    "INSS",
    "Portabilidade",
    "Cartao",
    "Refin",
    "Saque",
    "Outros"
  ];
  const quickBanks = [
    "V8",
    "PAN",
    "C6",
    "BMG",
    "Mercantil",
    "Facta",
    "Caixa",
    "Daycoval",
    "Outros"
  ];
  const productFilters = ["FGTS", "CLT", "INSS", "Portabilidade", "Cartao", "Refin", "Saque"];
  const bankFilters = ["V8", "PAN", "C6", "BMG", "Mercantil", "Facta", "Caixa", "Daycoval"];
  const filterControls = (
    <MulticredFilters
      filters={filters}
      attendants={attendants}
      banks={[
        ...bankFilters,
        ...products.map((product) => product.bankName),
        ...metrics.conversionByBank.map((bank) => bank.name)
      ]}
      products={[
        ...productFilters,
        ...products.map((product) => product.product),
        ...metrics.conversionByProduct.map((product) => product.name)
      ]}
      onChange={onFiltersChange}
    />
  );

  async function handleSaveProposal(event: React.MouseEvent<HTMLButtonElement>) {
    if (
      proposalStep !== 4 ||
      proposalSavingRef.current ||
      (!selectedContactId && !form.multicredClientId) ||
      !event.currentTarget.form?.reportValidity()
    ) return;
    proposalSavingRef.current = true;
    setProposalSaving(true);
    try {
      const saved = await onCreateProposal({
        ...form,
        contactId: selectedContactId || undefined,
        amount: form.releasedAmount || form.amount || form.financedAmount,
        commission: form.commission || "0"
      });
      if (!saved) {
        setProposalFormError(
          "Não foi possível confirmar o salvamento. Confira a proposta antes de tentar novamente."
        );
        return;
      }
      setProposalFormError("");
      setForm((current) => ({
        ...current,
        proposalNumber: "",
        contractNumber: "",
        amount: "",
        grossAmount: "",
        endorsementDate: "",
        financedAmount: "",
        releasedAmount: "",
        installmentAmount: "",
        term: "",
        commission: "",
        commissionReceived: "",
        notes: "",
        multicredClientId: form.multicredClientId,
        contactId: selectedContactId,
        assignedUserId: form.assignedUserId
      }));
      setShowForm(false);
      setProposalStep(1);
    } finally {
      proposalSavingRef.current = false;
      setProposalSaving(false);
    }
  }

  function startEdit(proposal: ProposalRow) {
    setProposalFormError("");
    setEditingProposalId(proposal.id);
    setEditForm({
      multicredClientId: proposal.multicredClientId ?? "",
      bank: proposal.bank,
      agreement: proposal.agreement,
      product: proposal.product,
      operation: proposal.operation ?? "",
      proposalNumber: proposal.proposalNumber ?? "",
      contractNumber: proposal.contractNumber ?? "",
      amount: multicredMoneyInput(proposal.amount),
      grossAmount: multicredMoneyInput(proposal.grossAmount),
      endorsementDate: proposal.endorsementDate ?? "",
      financedAmount: multicredMoneyInput(proposal.financedAmount),
      releasedAmount: multicredMoneyInput(proposal.releasedAmount),
      installmentAmount: multicredMoneyInput(proposal.installmentAmount),
      term: proposal.term ? String(proposal.term) : "",
      commission: multicredMoneyInput(proposal.commission),
      commissionReceived: multicredMoneyInput(proposal.commissionReceived),
      notes: proposal.notes ?? "",
      assignedUserId: proposal.assignedUserId ?? "",
      status: proposal.status
    });
  }

  async function handleEditSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingProposalId || proposalSavingRef.current) return;
    proposalSavingRef.current = true;
    setProposalSaving(true);
    try {
      if (!(await onUpdateProposal(editingProposalId, editForm))) {
        setProposalFormError(
          "Não foi possível confirmar o salvamento. Confira a proposta antes de tentar novamente."
        );
        return;
      }
      setProposalFormError("");
      setEditingProposalId(null);
    } finally {
      proposalSavingRef.current = false;
      setProposalSaving(false);
    }
  }

  function updateClientForm(field: keyof MulticredClientForm, value: string) {
    setClientForm((current) => ({ ...current, [field]: value }));
  }

  async function handleEndorsementSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!endorsementProposal || proposalSavingRef.current) return;
    proposalSavingRef.current = true;
    setProposalSaving(true);
    setEndorsementError("");
    try {
      if (!(await onUpdateProposal(endorsementProposal.id, { endorsementDate: endorsementDate || null }))) {
        setEndorsementError("Não foi possível confirmar a alteração da averbação.");
        return;
      }
      setEndorsementProposal(null);
    } catch {
      setEndorsementError("Não foi possível confirmar a alteração da averbação.");
    } finally {
      proposalSavingRef.current = false;
      setProposalSaving(false);
    }
  }

  function startNewClient() {
    setQuickClientOpen(false);
    setClientSubmitError("");
    setEditingClientId(null);
    setClientForm(createEmptyMulticredClientForm());
    setClientFormTab("personal");
    setShowClientForm(true);
  }

  function startEditClient(client: MulticredClientRow) {
    setQuickClientOpen(false);
    setClientSubmitError("");
    setEditingClientId(client.id);
    setClientForm(multicredClientToForm(client));
    setClientFormTab("personal");
    setShowClientForm(true);
  }

  async function handleClientSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setClientSubmitError("");

    const saved = editingClientId
      ? await onUpdateClient(editingClientId, clientForm)
      : await onCreateClient(clientForm);

    if (!saved) {
      setClientSubmitError(
        "Confira o CPF e confirme explicitamente o contato do CRM quando necessário. Nenhum vínculo foi presumido pelo telefone."
      );
      return;
    }

    setShowClientForm(false);
    setEditingClientId(null);
    setClientForm(createEmptyMulticredClientForm());
    setSelectedClientDetail(saved);
    await onRefreshClients();
  }

  async function handleQuickClientSubmit() {
    setClientSubmitError("");
    const saved = await onCreateClient(clientForm);
    if (!saved) {
      setClientSubmitError(
        "Confira o CPF e confirme explicitamente o contato do CRM quando necessário. Nenhum vínculo foi presumido pelo telefone."
      );
      return;
    }

    setForm((current) => ({
      ...current,
      ...proposalClientIdentity(saved)
    }));
    setClientForm(createEmptyMulticredClientForm());
    setQuickClientOpen(false);
    await onRefreshClients();
  }

  async function openClientDetail(clientId: string) {
    setClientDetailLoading(true);
    const detail = await onLoadClientDetail(clientId);
    if (detail) setSelectedClientDetail(detail);
    setClientDetailLoading(false);
  }

  function applyBankShortcut(shortcut: MulticredProductShortcut) {
    setActiveTab("proposals");
    setShowForm(true);
    setForm((current) => ({
      ...current,
      bank: shortcut.bankName,
      agreement: shortcut.agreement,
      product: shortcut.product
    }));
  }

  async function handleProductSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const saved = await onCreateProduct(productForm);
    if (!saved) return;

    setProductForm({
      bankName: "",
      bankCode: "",
      bankColor: "blue",
      bankCategory: "",
      agreement: "",
      product: "",
      description: ""
    });
    setShowProductForm(false);
    await onRefreshProducts();
  }

  return (
    <div className="min-w-0 space-y-3">
      <div
        role="tablist"
        aria-label="Multicred"
        className="flex items-center gap-5 border-b border-slate-200"
      >
        {(
          [
            { id: "dashboard", label: "Dashboard" },
            { id: "proposals", label: "Propostas" },
            { id: "clients", label: "Clientes" }
          ] as const
        ).map((tab, index, tabs) => (
          <button
            key={tab.id}
            id={`multicred-${tab.id}-tab`}
            role="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`multicred-${tab.id}-panel`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            className={clsx(
              "border-b-2 px-1 py-2.5 text-sm font-semibold transition",
              activeTab === tab.id
                ? "border-brand text-brand"
                : "border-transparent text-slate-600 hover:text-brand"
            )}
            onClick={() => setActiveTab(tab.id)}
            type="button"
            onKeyDown={(event) => {
              const next =
                event.key === "ArrowRight"
                  ? (index + 1) % tabs.length
                  : event.key === "ArrowLeft"
                    ? (index + tabs.length - 1) % tabs.length
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? tabs.length - 1
                        : null;
              if (next === null) return;
              event.preventDefault();
              setActiveTab(tabs[next].id);
              event.currentTarget.parentElement
                ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                [next]?.focus();
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activeTab === "dashboard" && (
        <MulticredDashboard
          metrics={metrics}
          loaded={dataLoaded}
          loading={loading}
          error={pageError}
          filters={filterControls}
        />
      )}
      {activeTab === "clients" && (
        <section
          role="tabpanel"
          id="multicred-clients-panel"
          aria-labelledby="multicred-clients-tab"
          className="rounded border border-line bg-white p-5 shadow-soft"
        >
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div>
              <h3 className="text-lg font-bold">Clientes Multicred</h3>
              <p className="text-sm text-slate-500">
                Cadastro completo para propostas, bancos e operacao interna.
              </p>
            </div>
            <button
              className="flex h-10 items-center gap-2 rounded bg-brand px-3 text-sm font-semibold text-white"
              onClick={startNewClient}
              type="button"
            >
              <Plus className="h-4 w-4" />
              Novo cliente
            </button>
          </div>

          <div className="mt-5 flex h-10 items-center gap-2 rounded border border-line px-3">
            <Search className="h-4 w-4 text-slate-400" />
            <input
              className="w-full bg-transparent text-sm outline-none"
              placeholder="Buscar por nome, CPF ou telefone"
              value={clientSearch}
              onChange={(event) => onClientSearchChange(event.target.value)}
            />
          </div>

          {showClientForm && (
            <form
              aria-label="Cadastro completo Multicred"
              className="mt-5 rounded border border-line bg-slate-50 p-4"
              onSubmit={handleClientSubmit}
            >
              <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                <div>
                  <p className="text-sm font-bold">
                    {editingClientId ? "Editar cliente" : "Novo cliente"}
                  </p>
                  {clientSubmitError && (
                    <p role="alert" className="text-sm text-rose-700">
                      {clientSubmitError}
                    </p>
                  )}
                  <p className="text-xs text-slate-500">
                    Preencha os dados por etapa para manter o cadastro organizado.
                  </p>
                </div>
                <button
                  className="flex h-9 items-center justify-center gap-2 rounded border border-line bg-white px-3 text-sm font-semibold"
                  onClick={() => {
                    setShowClientForm(false);
                    setEditingClientId(null);
                  }}
                  type="button"
                >
                  <X className="h-4 w-4" />
                  Fechar
                </button>
              </div>

              <div className="mt-4 flex flex-wrap gap-2">
                {clientFormTabs.map((tab) => (
                  <button
                    key={tab.id}
                    className={clsx(
                      "rounded-full px-3 py-1.5 text-xs font-semibold transition",
                      clientFormTab === tab.id
                        ? "bg-brand text-white"
                        : "border border-line bg-white text-slate-600 hover:bg-slate-50"
                    )}
                    onClick={() => setClientFormTab(tab.id)}
                    type="button"
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <MulticredContactPicker
                key={editingClientId ?? "new-client"}
                value={clientForm.contactId}
                onChange={(id) => updateClientForm("contactId", id)}
                initialContact={
                  clients.find((client) => client.id === editingClientId)?.contact ??
                  contacts.find((contact) => contact.id === clientForm.contactId)
                }
              />
              <div className="mt-4 grid gap-3 md:grid-cols-3">
                {clientFormTab === "personal" && (
                  <>
                    <ContactInput
                      placeholder="Nome"
                      required
                      value={clientForm.name}
                      onChange={(value) => updateClientForm("name", value)}
                    />
                    <ContactInput
                      placeholder="CPF"
                      required
                      value={clientForm.cpf}
                      onChange={(value) => updateClientForm("cpf", value)}
                    />
                    <ContactInput
                      placeholder="RG"
                      value={clientForm.rg}
                      onChange={(value) => updateClientForm("rg", value)}
                    />
                    <input
                      className="h-10 rounded border border-line px-3 outline-none"
                      type="date"
                      value={clientForm.birthDate}
                      onChange={(event) => updateClientForm("birthDate", event.target.value)}
                    />
                    <ContactInput
                      placeholder="Nome da mae"
                      value={clientForm.motherName}
                      onChange={(value) => updateClientForm("motherName", value)}
                    />
                    <ContactInput
                      placeholder="Estado civil"
                      value={clientForm.maritalStatus}
                      onChange={(value) => updateClientForm("maritalStatus", value)}
                    />
                    <ContactInput
                      placeholder="Telefone"
                      value={clientForm.phone}
                      onChange={(value) => updateClientForm("phone", value)}
                    />
                    <ContactInput
                      placeholder="WhatsApp"
                      value={clientForm.whatsapp}
                      onChange={(value) => updateClientForm("whatsapp", value)}
                    />
                    <ContactInput
                      placeholder="Email"
                      type="email"
                      value={clientForm.email}
                      onChange={(value) => updateClientForm("email", value)}
                    />
                  </>
                )}

                {clientFormTab === "address" && (
                  <>
                    <ContactInput
                      placeholder="CEP"
                      value={clientForm.zipCode}
                      onChange={(value) => updateClientForm("zipCode", value)}
                    />
                    <ContactInput
                      placeholder="Rua"
                      value={clientForm.street}
                      onChange={(value) => updateClientForm("street", value)}
                    />
                    <ContactInput
                      placeholder="Numero"
                      value={clientForm.number}
                      onChange={(value) => updateClientForm("number", value)}
                    />
                    <ContactInput
                      placeholder="Complemento"
                      value={clientForm.complement}
                      onChange={(value) => updateClientForm("complement", value)}
                    />
                    <ContactInput
                      placeholder="Bairro"
                      value={clientForm.district}
                      onChange={(value) => updateClientForm("district", value)}
                    />
                    <ContactInput
                      placeholder="Cidade"
                      value={clientForm.city}
                      onChange={(value) => updateClientForm("city", value)}
                    />
                    <ContactInput
                      placeholder="UF"
                      maxLength={2}
                      value={clientForm.state}
                      onChange={(value) => updateClientForm("state", value.toUpperCase())}
                    />
                  </>
                )}

                {clientFormTab === "bank" && (
                  <>
                    <ContactInput
                      placeholder="Banco"
                      value={clientForm.bank}
                      onChange={(value) => updateClientForm("bank", value)}
                    />
                    <ContactInput
                      placeholder="Agencia"
                      value={clientForm.agency}
                      onChange={(value) => updateClientForm("agency", value)}
                    />
                    <ContactInput
                      placeholder="Conta"
                      value={clientForm.account}
                      onChange={(value) => updateClientForm("account", value)}
                    />
                    <ContactInput
                      placeholder="Tipo de conta"
                      value={clientForm.accountType}
                      onChange={(value) => updateClientForm("accountType", value)}
                    />
                    <ContactInput
                      placeholder="Chave Pix"
                      value={clientForm.pixKey}
                      onChange={(value) => updateClientForm("pixKey", value)}
                    />
                  </>
                )}

                {clientFormTab === "notes" && (
                  <textarea
                    className="min-h-28 rounded border border-line px-3 py-2 text-sm outline-none md:col-span-3"
                    placeholder="Observacoes"
                    value={clientForm.notes}
                    onChange={(event) => updateClientForm("notes", event.target.value)}
                  />
                )}
              </div>

              <button className="mt-4 h-10 rounded bg-brand px-4 text-sm font-semibold text-white">
                {editingClientId ? "Salvar alteracoes" : "Criar cliente"}
              </button>
            </form>
          )}

          <div className="mt-5 grid gap-4 lg:grid-cols-[1.1fr_0.9fr]">
            <div className="overflow-hidden rounded border border-line">
              <div className="hidden grid-cols-[1.3fr_0.8fr_0.9fr_0.7fr] bg-slate-50 px-4 py-3 text-xs font-semibold uppercase text-slate-500 md:grid">
                <span>Cliente</span>
                <span>CPF</span>
                <span>Contato</span>
                <span>Acoes</span>
              </div>
              <div className="divide-y divide-line">
                {clients.map((client) => (
                  <div
                    key={client.id}
                    className={clsx(
                      "grid gap-3 px-4 py-4 text-sm md:grid-cols-[1.3fr_0.8fr_0.9fr_0.7fr]",
                      selectedClientDetail?.id === client.id && "bg-blue-50"
                    )}
                  >
                    <div>
                      <p className="font-semibold">{client.name}</p>
                      <p className="text-xs text-slate-500">
                        {client.city || client.state
                          ? `${client.city ?? ""}${client.city && client.state ? " / " : ""}${client.state ?? ""}`
                          : "Cliente Multicred"}
                      </p>
                    </div>
                    <p className="text-slate-700">{formatCpf(client.cpf)}</p>
                    <div>
                      <p>{client.whatsapp ?? client.phone ?? "-"}</p>
                      <p className="text-xs text-slate-500">{client.email ?? "Sem email"}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        className="grid h-9 w-9 place-items-center rounded border border-line text-slate-600 hover:bg-slate-50"
                        onClick={() => void openClientDetail(client.id)}
                        title="Ver propostas"
                        type="button"
                      >
                        <FileText className="h-4 w-4" />
                      </button>
                      <button
                        className="grid h-9 w-9 place-items-center rounded border border-line text-slate-600 hover:bg-slate-50"
                        onClick={() => startEditClient(client)}
                        title="Editar cliente"
                        type="button"
                      >
                        <Edit3 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
                {!clientsLoading && clients.length === 0 && (
                  <div className="p-6 text-sm text-slate-500">
                    Nenhum cliente Multicred encontrado.
                  </div>
                )}
                {clientsLoading && (
                  <div className="p-6 text-sm text-slate-500">Carregando clientes Multicred...</div>
                )}
              </div>
            </div>

            <aside className="rounded border border-line bg-slate-50 p-4">
              <h4 className="font-bold">Detalhes do cliente</h4>
              {!selectedClientDetail && (
                <p className="mt-3 text-sm text-slate-500">
                  Selecione um cliente para visualizar dados e propostas vinculadas.
                </p>
              )}
              {clientDetailLoading && (
                <p className="mt-3 text-sm text-slate-500">Carregando detalhes...</p>
              )}
              {selectedClientDetail && !clientDetailLoading && (
                <div className="mt-3 space-y-4 text-sm">
                  <div>
                    <p className="font-semibold">{selectedClientDetail.name}</p>
                    <p className="text-slate-500">
                      CPF {formatCpf(selectedClientDetail.cpf)} ·{" "}
                      {selectedClientDetail.whatsapp ??
                        selectedClientDetail.phone ??
                        "sem telefone"}
                    </p>
                  </div>
                  <div className="rounded border border-line bg-white p-3">
                    <p className="text-xs font-semibold uppercase text-slate-500">
                      Propostas vinculadas
                    </p>
                    <div className="mt-2 space-y-2">
                      {(selectedClientDetail.proposals ?? []).map((proposal) => (
                        <div key={proposal.id} className="rounded bg-slate-50 p-2">
                          <p className="font-semibold">{proposal.product}</p>
                          <p className="text-xs text-slate-500">
                            {proposal.bank} · {formatCurrency(proposal.amount)} ·{" "}
                            {proposalStatusLabels[proposal.status]}
                          </p>
                        </div>
                      ))}
                      {(!selectedClientDetail.proposals ||
                        selectedClientDetail.proposals.length === 0) && (
                        <p className="text-xs text-slate-500">Nenhuma proposta vinculada ainda.</p>
                      )}
                    </div>
                  </div>
                  {selectedClientDetail.notes && (
                    <div className="rounded border border-line bg-white p-3">
                      <p className="text-xs font-semibold uppercase text-slate-500">Observacoes</p>
                      <p className="mt-2 text-slate-700">{selectedClientDetail.notes}</p>
                    </div>
                  )}
                </div>
              )}
            </aside>
          </div>
        </section>
      )}
      {activeTab === "proposals" && (
        <section
          role="tabpanel"
          id="multicred-proposals-panel"
          aria-labelledby="multicred-proposals-tab"
          className="min-w-0"
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">Propostas</h3>
              <p className="text-xs text-slate-500">
                {loading || (!dataLoaded && !pageError)
                  ? "Carregando propostas..."
                  : dataLoaded
                    ? `${metrics.count} proposta(s) ativa(s)`
                    : "Consulta indisponível"}
              </p>
            </div>
            <button
              className="flex h-9 items-center gap-2 rounded bg-brand px-3 text-xs font-semibold text-white"
              onClick={() => {
                setProposalStep(1);
                setProposalFormError("");
                setShowForm(true);
              }}
              type="button"
            >
              <Plus className="h-4 w-4" />
              Nova proposta
            </button>
          </div>

          <details className="mt-2 border-b border-slate-200 pb-2">
            <summary className="cursor-pointer py-1 text-xs font-medium text-slate-500">
              Bancos e produtos
            </summary>
            <div className="flex flex-col gap-1 md:flex-row md:items-center md:justify-between">
              <div>
                <p className="text-sm font-bold">Atalhos de bancos e produtos</p>
                <p className="text-xs text-slate-500">
                  Cadastre bancos e produtos para preencher propostas rapidamente.
                </p>
              </div>
              <button
                className="flex h-9 items-center gap-2 rounded border border-line bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                onClick={() => setShowProductForm((current) => !current)}
                type="button"
              >
                <Plus className="h-3.5 w-3.5" />
                Novo atalho
              </button>
            </div>
            {showProductForm && (
              <form
                className="mt-4 grid gap-3 rounded border border-line bg-white p-3 md:grid-cols-4"
                onSubmit={handleProductSubmit}
              >
                <ContactInput
                  placeholder="Banco"
                  required
                  value={productForm.bankName}
                  onChange={(value) =>
                    setProductForm((current) => ({ ...current, bankName: value }))
                  }
                />
                <ContactInput
                  placeholder="Convenio"
                  required
                  value={productForm.agreement}
                  onChange={(value) =>
                    setProductForm((current) => ({ ...current, agreement: value }))
                  }
                />
                <ContactInput
                  placeholder="Produto"
                  required
                  value={productForm.product}
                  onChange={(value) =>
                    setProductForm((current) => ({ ...current, product: value }))
                  }
                />
                <select
                  className="h-10 rounded border border-line px-3 text-sm outline-none"
                  value={productForm.bankColor}
                  onChange={(event) =>
                    setProductForm((current) => ({
                      ...current,
                      bankColor: event.target.value
                    }))
                  }
                >
                  {productColorOptions.map((color) => (
                    <option key={color} value={color}>
                      {color}
                    </option>
                  ))}
                </select>
                <ContactInput
                  placeholder="Codigo do banco"
                  value={productForm.bankCode}
                  onChange={(value) =>
                    setProductForm((current) => ({ ...current, bankCode: value }))
                  }
                />
                <ContactInput
                  placeholder="Categoria"
                  value={productForm.bankCategory}
                  onChange={(value) =>
                    setProductForm((current) => ({ ...current, bankCategory: value }))
                  }
                />
                <ContactInput
                  placeholder="Descricao curta"
                  value={productForm.description}
                  onChange={(value) =>
                    setProductForm((current) => ({ ...current, description: value }))
                  }
                />
                <button className="h-10 rounded bg-brand px-3 text-sm font-semibold text-white">
                  Salvar atalho
                </button>
              </form>
            )}
            <div className="mt-3 grid gap-2 md:grid-cols-5">
              {visibleProducts.map((shortcut) => (
                <button
                  key={shortcut.id}
                  className={clsx(
                    "rounded border bg-white p-3 text-left text-sm transition hover:-translate-y-0.5 hover:shadow-soft",
                    shortcut.bankColor === "blue" && "border-blue-100 hover:bg-blue-50",
                    shortcut.bankColor === "emerald" && "border-emerald-100 hover:bg-emerald-50",
                    shortcut.bankColor === "violet" && "border-violet-100 hover:bg-violet-50",
                    shortcut.bankColor === "amber" && "border-amber-100 hover:bg-amber-50",
                    shortcut.bankColor === "slate" && "border-slate-200 hover:bg-slate-50"
                  )}
                  onClick={() => applyBankShortcut(shortcut)}
                  type="button"
                >
                  <span className="block font-bold">{shortcut.bankName}</span>
                  <span className="mt-1 block text-xs font-semibold text-brand">
                    {shortcut.agreement}
                  </span>
                  <span className="mt-2 block text-xs text-slate-500">
                    {shortcut.description ?? shortcut.product}
                  </span>
                </button>
              ))}
              {productsLoading && (
                <div className="rounded border border-line bg-white p-3 text-sm text-slate-500">
                  Carregando atalhos...
                </div>
              )}
            </div>
          </details>

          {showForm && (
            <div
              ref={proposalDialogRef}
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4"
            >
              <form
                className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-line bg-white shadow-2xl"
                onSubmit={(event) => event.preventDefault()}
              >
                <div className="flex items-start justify-between border-b border-line p-5">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wide text-brand">
                      Multicred
                    </p>
                    <h3 className="text-xl font-bold">Nova proposta</h3>
                    <p className="text-sm text-slate-500">
                      Cadastre a proposta em etapas e vincule ao cliente Multicred.
                    </p>
                  </div>
                  <button
                    className="grid h-9 w-9 place-items-center rounded-full border border-line text-slate-500 hover:bg-slate-50"
                    onClick={() => setShowForm(false)}
                    type="button"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="border-b border-line px-5 py-3">
                  <div className="grid gap-2 md:grid-cols-4">
                    {proposalSteps.map((step) => (
                      <button
                        key={step.id}
                        className={clsx(
                          "rounded-full border px-3 py-2 text-sm font-semibold transition",
                          proposalStep === step.id
                            ? "border-brand bg-blue-50 text-brand"
                            : "border-line bg-white text-slate-500 hover:bg-slate-50"
                        )}
                        onClick={() => setProposalStep(step.id)}
                        type="button"
                      >
                        {step.id}. {step.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-5">
                  {proposalFormError && (
                    <p role="alert" className="mb-3 text-sm text-rose-700">
                      {proposalFormError}
                    </p>
                  )}
                  {proposalStep === 1 && (
                    <div className="space-y-4">
                      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                        <div>
                          <p className="font-bold">Cliente</p>
                          <p className="text-sm text-slate-500">
                            Busque por nome, CPF ou telefone e selecione o cliente.
                          </p>
                        </div>
                        <button
                          className="h-10 rounded border border-line px-3 text-sm font-semibold hover:bg-slate-50"
                          onClick={() => {
                            setEditingClientId(null);
                            setShowClientForm(false);
                            setClientSubmitError("");
                            setClientForm(createEmptyMulticredClientForm());
                            setQuickClientOpen((current) => !current);
                          }}
                          type="button"
                        >
                          Cadastrar novo cliente
                        </button>
                      </div>

                      <label className="flex h-11 items-center gap-2 rounded border border-line px-3">
                        <Search className="h-4 w-4 text-slate-400" />
                        <input
                          className="w-full bg-transparent text-sm outline-none"
                          placeholder="Buscar cliente Multicred"
                          value={clientSearch}
                          onChange={(event) => onClientSearchChange(event.target.value)}
                        />
                      </label>

                      {quickClientOpen && (
                        <div
                          role="group"
                          aria-label="Cadastro rápido Multicred"
                          className="rounded border border-blue-100 bg-blue-50 p-4"
                        >
                          <p className="text-sm font-bold">Cadastro rapido</p>
                          {clientSubmitError && (
                            <p role="alert" className="mt-2 text-sm text-rose-700">
                              {clientSubmitError}
                            </p>
                          )}
                          <div className="mt-3 grid gap-3 md:grid-cols-3">
                            <ContactInput
                              placeholder="Nome"
                              required
                              value={clientForm.name}
                              onChange={(value) => updateClientForm("name", value)}
                            />
                            <ContactInput
                              placeholder="CPF"
                              required
                              value={clientForm.cpf}
                              onChange={(value) => updateClientForm("cpf", value)}
                            />
                            <ContactInput
                              placeholder="WhatsApp"
                              required
                              value={clientForm.whatsapp}
                              onChange={(value) => updateClientForm("whatsapp", value)}
                            />
                          </div>
                          <MulticredContactPicker
                            value={clientForm.contactId}
                            onChange={(id) => updateClientForm("contactId", id)}
                          />
                          <button
                            className="mt-3 h-10 rounded bg-brand px-4 text-sm font-semibold text-white"
                            onClick={() => void handleQuickClientSubmit()}
                            type="button"
                          >
                            Salvar e selecionar
                          </button>
                        </div>
                      )}

                      <div className="grid gap-3 md:grid-cols-2">
                        {clients.map((client) => (
                          <button
                            key={client.id}
                            className={clsx(
                              "rounded border p-4 text-left transition hover:bg-slate-50",
                              form.multicredClientId === client.id
                                ? "border-brand bg-blue-50"
                                : "border-line bg-white"
                            )}
                            onClick={() =>
                              setForm((current) => ({
                                ...current,
                                ...proposalClientIdentity(client)
                              }))
                            }
                            type="button"
                          >
                            <p className="font-bold">{client.name}</p>
                            <p className="mt-1 text-sm text-slate-500">
                              CPF {formatCpf(client.cpf)} -{" "}
                              {client.whatsapp ?? client.phone ?? "sem telefone"}
                            </p>
                          </button>
                        ))}
                        {!clientsLoading && clients.length === 0 && (
                          <div className="rounded border border-dashed border-line p-4 text-sm text-slate-500 md:col-span-2">
                            Nenhum cliente encontrado. Cadastre rapidamente acima.
                          </div>
                        )}
                      </div>

                      <div className="rounded border border-line bg-slate-50 p-4">
                        <p className="text-xs font-semibold uppercase text-slate-500">
                          Compatibilidade com contatos antigos
                        </p>
                        <select
                          className="mt-2 h-10 w-full rounded border border-line bg-white px-3 text-sm outline-none"
                          value={form.contactId}
                          onChange={(event) =>
                            setForm((current) => ({ ...current, contactId: event.target.value }))
                          }
                        >
                          <option value="">Usar contato vinculado ao cliente</option>
                          {selectedMulticredClient?.contact && !contacts.some(contact => contact.id === selectedMulticredClient.contactId) && (
                            <option value={selectedMulticredClient.contact.id}>
                              {selectedMulticredClient.contact.name} - {selectedMulticredClient.contact.phone}
                            </option>
                          )}
                          {contacts.map((contact) => (
                            <option key={contact.id} value={contact.id}>
                              {contact.name} - {contact.phone}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  )}

                  {proposalStep === 2 && (
                    <ProductQuickSelect
                      options={quickProducts}
                      value={form.agreement}
                      onChange={(value) =>
                        setForm((current) => ({
                          ...current,
                          agreement: value,
                          product: value || current.product,
                          operation: value || current.operation
                        }))
                      }
                    />
                  )}

                  {proposalStep === 3 && (
                    <BankQuickSelect
                      options={quickBanks}
                      value={form.bank}
                      onChange={(value) => setForm((current) => ({ ...current, bank: value }))}
                      onSelect={() => setProposalStep(4)}
                    />
                  )}

                  {proposalStep === 4 && (
                    <div className="grid gap-3 md:grid-cols-3">
                      <ContactInput
                        placeholder="Valor bruto"
                        inputMode="decimal"
                        value={form.grossAmount}
                        onChange={(value) => setForm((current) => ({ ...current, grossAmount: value }))}
                      />
                      <label className="grid gap-1 text-xs text-slate-500">
                        Data de averbação
                        <input className="h-10 min-w-0 rounded border border-line px-3 text-sm" type="date"
                          min="0001-01-01" max="9999-12-31" aria-label="Data de averbação"
                          value={form.endorsementDate}
                          onChange={(event) => setForm((current) => ({ ...current, endorsementDate: event.target.value }))} />
                      </label>
                      <ContactInput
                        placeholder="Operacao"
                        value={form.operation}
                        onChange={(value) =>
                          setForm((current) => ({ ...current, operation: value }))
                        }
                      />
                      <ContactInput
                        placeholder="Numero da proposta"
                        value={form.proposalNumber}
                        onChange={(value) =>
                          setForm((current) => ({ ...current, proposalNumber: value }))
                        }
                      />
                      <ContactInput
                        placeholder="Numero do contrato"
                        value={form.contractNumber}
                        onChange={(value) =>
                          setForm((current) => ({ ...current, contractNumber: value }))
                        }
                      />
                      <ContactInput
                        placeholder="Valor financiado"
                        value={form.financedAmount}
                        onChange={(value) =>
                          setForm((current) => ({ ...current, financedAmount: value }))
                        }
                      />
                      <ContactInput
                        placeholder="Valor liberado"
                        value={form.releasedAmount}
                        onChange={(value) =>
                          setForm((current) => ({
                            ...current,
                            releasedAmount: value,
                            amount: value
                          }))
                        }
                      />
                      <ContactInput
                        placeholder="Valor parcela"
                        value={form.installmentAmount}
                        onChange={(value) =>
                          setForm((current) => ({ ...current, installmentAmount: value }))
                        }
                      />
                      <ContactInput
                        placeholder="Prazo"
                        value={form.term}
                        onChange={(value) => setForm((current) => ({ ...current, term: value }))}
                      />
                      <ContactInput
                        placeholder="Comissao prevista"
                        value={form.commission}
                        onChange={(value) =>
                          setForm((current) => ({ ...current, commission: value }))
                        }
                      />
                      <ContactInput
                        placeholder="Comissao recebida"
                        value={form.commissionReceived}
                        onChange={(value) =>
                          setForm((current) => ({ ...current, commissionReceived: value }))
                        }
                      />
                      <select
                        className="h-10 rounded border border-line px-3 text-sm outline-none"
                        value={form.status}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            status: event.target.value as ProposalStatus
                          }))
                        }
                      >
                        {statusOptions.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <select
                        className="h-10 rounded border border-line px-3 text-sm outline-none"
                        value={form.assignedUserId}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            assignedUserId: event.target.value
                          }))
                        }
                      >
                        <option value="">Sem responsavel</option>
                        {attendants.map((attendant) => (
                          <option key={attendant.id} value={attendant.id}>
                            {attendant.name}
                          </option>
                        ))}
                      </select>
                      <textarea
                        className="min-h-24 rounded border border-line px-3 py-2 text-sm outline-none md:col-span-3"
                        placeholder="Observacoes"
                        value={form.notes}
                        onChange={(event) =>
                          setForm((current) => ({ ...current, notes: event.target.value }))
                        }
                      />
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between border-t border-line bg-slate-50 p-4">
                  <button
                    className="h-10 rounded border border-line bg-white px-4 text-sm font-semibold disabled:opacity-40"
                    disabled={proposalStep === 1}
                    onClick={() =>
                      setProposalStep((current) => Math.max(1, current - 1) as 1 | 2 | 3 | 4)
                    }
                    type="button"
                  >
                    Voltar
                  </button>
                  {proposalStep < 4 ? (
                    <button
                      key="next-step"
                      className="h-10 rounded bg-brand px-4 text-sm font-semibold text-white"
                      onClick={() =>
                        setProposalStep((current) => Math.min(4, current + 1) as 1 | 2 | 3 | 4)
                      }
                      type="button"
                    >
                      Proximo
                    </button>
                  ) : (
                    <button
                      key="save-proposal"
                      className="h-10 rounded bg-brand px-4 text-sm font-semibold text-white disabled:opacity-50"
                      disabled={proposalSaving || (!selectedContactId && !form.multicredClientId)}
                      onClick={(event) => void handleSaveProposal(event)}
                      type="button"
                    >
                      Salvar proposta
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}

          {filterControls}

          {editingProposalId && (
            <div
              ref={proposalDialogRef}
              className="fixed inset-0 z-50 flex justify-end bg-slate-950/25"
              onClick={() => setEditingProposalId(null)}
            >
              <form
                role="dialog"
                aria-modal="true"
                aria-label="Editar proposta"
                className="grid h-full w-full max-w-xl content-start gap-3 overflow-y-auto bg-white p-5 shadow-xl sm:grid-cols-2"
                onClick={(event) => event.stopPropagation()}
                onSubmit={handleEditSubmit}
              >
                <div className="sm:col-span-2">
                  <p className="text-sm font-semibold text-brand">Editando proposta</p>
                  {proposalFormError && (
                    <p role="alert" className="mt-2 text-sm text-rose-700">
                      {proposalFormError}
                    </p>
                  )}
                </div>
                <select
                  aria-label="Cliente da proposta"
                  className="h-10 rounded border border-line px-3 text-sm outline-none sm:col-span-2"
                  value={editForm.multicredClientId}
                  onChange={(event) =>
                    setEditForm((current) => ({
                      ...current,
                      multicredClientId: event.target.value
                    }))
                  }
                >
                  <option value="">Sem cliente Multicred vinculado</option>
                  {editClientChoices.map((client) => (
                    <option key={client.id} value={client.id}>
                      {client.name} - {formatCpf(client.cpf)}
                    </option>
                  ))}
                </select>
                <ContactInput
                  placeholder="Banco"
                  required
                  value={editForm.bank}
                  onChange={(value) => setEditForm((current) => ({ ...current, bank: value }))}
                />
                <ContactInput
                  placeholder="Convenio"
                  required
                  value={editForm.agreement}
                  onChange={(value) => setEditForm((current) => ({ ...current, agreement: value }))}
                />
                <ContactInput
                  placeholder="Produto"
                  required
                  value={editForm.product}
                  onChange={(value) => setEditForm((current) => ({ ...current, product: value }))}
                />
                <ContactInput
                  placeholder="Valor da operação"
                  required
                  value={editForm.amount}
                  onChange={(value) => setEditForm((current) => ({ ...current, amount: value }))}
                />
                <ContactInput placeholder="Valor bruto" inputMode="decimal"
                  value={editForm.grossAmount}
                  onChange={(value) => setEditForm((current) => ({ ...current, grossAmount: value }))} />
                <label className="grid gap-1 text-xs text-slate-500">
                  Data de averbação
                  <input className="h-10 min-w-0 rounded border border-line px-3 text-sm" type="date"
                    min="0001-01-01" max="9999-12-31" aria-label="Data de averbação"
                    value={editForm.endorsementDate}
                    onChange={(event) => setEditForm((current) => ({ ...current, endorsementDate: event.target.value }))} />
                </label>
                <ContactInput
                  placeholder="Valor financiado"
                  aria-label="Valor financiado"
                  value={editForm.financedAmount}
                  onChange={(value) =>
                    setEditForm((current) => ({ ...current, financedAmount: value }))
                  }
                />
                <ContactInput
                  placeholder="Valor liberado"
                  aria-label="Valor liberado"
                  value={editForm.releasedAmount}
                  onChange={(value) =>
                    setEditForm((current) => ({ ...current, releasedAmount: value }))
                  }
                />
                <ContactInput
                  placeholder="Número da proposta"
                  value={editForm.proposalNumber}
                  onChange={(value) =>
                    setEditForm((current) => ({ ...current, proposalNumber: value }))
                  }
                />
                <ContactInput
                  placeholder="Número do contrato"
                  value={editForm.contractNumber}
                  onChange={(value) =>
                    setEditForm((current) => ({ ...current, contractNumber: value }))
                  }
                />
                <ContactInput
                  placeholder="Parcelas"
                  value={editForm.term}
                  onChange={(value) => setEditForm((current) => ({ ...current, term: value }))}
                />
                <ContactInput
                  placeholder="Valor da parcela"
                  value={editForm.installmentAmount}
                  onChange={(value) =>
                    setEditForm((current) => ({ ...current, installmentAmount: value }))
                  }
                />
                <ContactInput
                  placeholder="Comissao"
                  required
                  value={editForm.commission}
                  onChange={(value) =>
                    setEditForm((current) => ({ ...current, commission: value }))
                  }
                />
                <select
                  className="h-10 rounded border border-line px-3 text-sm outline-none"
                  value={editForm.status}
                  onChange={(event) =>
                    setEditForm((current) => ({
                      ...current,
                      status: event.target.value as ProposalStatus
                    }))
                  }
                >
                  {statusOptions.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <select
                  className="h-10 rounded border border-line px-3 text-sm outline-none"
                  value={editForm.assignedUserId}
                  onChange={(event) =>
                    setEditForm((current) => ({
                      ...current,
                      assignedUserId: event.target.value
                    }))
                  }
                >
                  <option value="">Sem responsavel</option>
                  {attendants.map((attendant) => (
                    <option key={attendant.id} value={attendant.id}>
                      {attendant.name}
                    </option>
                  ))}
                </select>
                <textarea
                  placeholder="Observações"
                  aria-label="Observações da proposta"
                  className="min-h-24 rounded border border-line p-3 text-sm sm:col-span-2"
                  value={editForm.notes}
                  onChange={(event) =>
                    setEditForm((current) => ({ ...current, notes: event.target.value }))
                  }
                />
                <button
                  disabled={proposalSaving}
                  className="flex h-10 items-center justify-center gap-2 rounded bg-brand px-4 text-sm font-semibold text-white disabled:opacity-50"
                >
                  <Check className="h-4 w-4" />
                  Salvar alteracoes
                </button>
                <button
                  className="flex h-10 items-center justify-center gap-2 rounded border border-line bg-white px-4 text-sm font-semibold"
                  onClick={() => setEditingProposalId(null)}
                  type="button"
                >
                  <X className="h-4 w-4" />
                  Cancelar edicao
                </button>
              </form>
            </div>
          )}

          <MulticredProposalTable
            loaded={dataLoaded}
            proposals={proposals}
            loading={loading}
            error={pageError}
            pagination={pagination}
            onPage={(page) => onFiltersChange({ ...filters, page: String(page) })}
            onPageSize={(pageSize) => onFiltersChange({ ...filters, page: "1", pageSize })}
            onView={(proposal, history = false) => {
              setHistoryRequested(history);
              setSelectedProposal(proposal);
            }}
            onEdit={(proposal) => {
              setSelectedProposal(null);
              startEdit(proposal);
            }}
            onEndorsement={(proposal) => {
              setEndorsementError("");
              setEndorsementDate(proposal.endorsementDate ?? "");
              setEndorsementProposal(proposal);
            }}
            onUpdate={onUpdateProposal}
            onDelete={(proposal) => {
              if (window.confirm("Remover esta proposta da esteira?"))
                void onDeleteProposal(proposal.id);
            }}
          />
        </section>
      )}
      {endorsementProposal && (
        <div ref={endorsementDialogRef} className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4">
          <form role="dialog" aria-modal="true" aria-label="Alterar data de averbação"
            className="w-full max-w-md space-y-4 rounded-lg border border-line bg-white p-5 shadow-xl"
            onSubmit={handleEndorsementSubmit}>
            <h3 className="text-lg font-bold">Data de averbação</h3>
            <label className="grid gap-1 text-sm">
              Data de averbação
              <input aria-label="Data de averbação" type="date" min="0001-01-01" max="9999-12-31"
                className="h-10 min-w-0 rounded border border-line px-3"
                value={endorsementDate} onChange={(event) => setEndorsementDate(event.target.value)} />
            </label>
            {endorsementError && <p role="alert" className="text-sm text-rose-700">{endorsementError}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="rounded border border-line px-3 py-2 text-sm"
                disabled={proposalSaving} onClick={() => setEndorsementProposal(null)}>Cancelar</button>
              <button type="button" className="rounded border border-line px-3 py-2 text-sm"
                disabled={proposalSaving || !endorsementDate} onClick={() => setEndorsementDate("")}>Limpar data</button>
              <button type="submit" className="rounded bg-brand px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
                disabled={proposalSaving}>Salvar data</button>
            </div>
          </form>
        </div>
      )}
      {selectedProposal && (
        <div
          ref={proposalDialogRef}
          className="fixed inset-0 z-40 bg-slate-950/20"
          onClick={() => setSelectedProposal(null)}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Detalhes da proposta"
            className="ml-auto flex h-full w-full max-w-xl flex-col bg-white shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="border-b border-line p-5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold uppercase text-brand">Detalhe da proposta</p>
                  <h3 className="mt-1 break-words text-xl font-bold">
                    {selectedProposal.multicredClient?.name ?? selectedProposal.contact.name}
                  </h3>
                  <p className="text-sm text-slate-500">
                    CPF{" "}
                    {formatCpf(
                      selectedProposal.multicredClient?.cpf ?? selectedProposal.contact.cpf ?? ""
                    )}{" "}
                    -{" "}
                    {selectedProposal.multicredClient?.whatsapp ??
                      selectedProposal.multicredClient?.phone ??
                      selectedProposal.contact.phone}
                  </p>
                </div>
                <button
                  aria-label="Fechar detalhes da proposta"
                  title="Fechar detalhes"
                  className="grid h-10 w-10 place-items-center rounded-full border border-line text-slate-500 hover:bg-slate-50"
                  onClick={() => setSelectedProposal(null)}
                  type="button"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded border border-line p-4">
                  <p className="text-xs uppercase text-slate-500">Valor bruto</p>
                  <p className="mt-1 font-bold">{formatMulticredGrossAmount(selectedProposal.grossAmount)}</p>
                </div>
                <div className="rounded border border-line p-4">
                  <p className="text-xs uppercase text-slate-500">Data de averbação</p>
                  <p className="mt-1 font-bold">{formatMulticredCivilDate(selectedProposal.endorsementDate)}</p>
                </div>
                <div className="rounded border border-line p-4">
                  <p className="text-xs uppercase text-slate-500">Produto</p>
                  <p className="mt-1 font-bold">{selectedProposal.product}</p>
                  <p className="text-sm text-slate-500">
                    {selectedProposal.operation || selectedProposal.agreement}
                  </p>
                </div>
                <div className="rounded border border-line p-4">
                  <p className="text-xs uppercase text-slate-500">Banco</p>
                  <p className="mt-1 font-bold">{selectedProposal.bank}</p>
                  <p className="text-sm text-slate-500">
                    Contrato {selectedProposal.contractNumber ?? "-"}
                  </p>
                </div>
                <div className="rounded border border-line p-4">
                  <p className="text-xs uppercase text-slate-500">Valor liberado</p>
                  <p className="mt-1 font-bold">
                    {selectedProposal.releasedAmount == null
                      ? "—"
                      : formatCurrency(selectedProposal.releasedAmount)}
                  </p>
                  <p className="text-sm text-slate-500">
                    Parcela{" "}
                    {selectedProposal.installmentAmount
                      ? formatCurrency(selectedProposal.installmentAmount)
                      : "-"}
                  </p>
                </div>
                <div className="rounded border border-line p-4">
                  <p className="text-xs uppercase text-slate-500">Status atual</p>
                  <p className="mt-1 font-bold">{proposalStatusLabels[selectedProposal.status]}</p>
                  <p className="text-sm text-slate-500">
                    Resp. {selectedProposal.assignedUser?.name ?? "Sem responsavel"}
                  </p>
                </div>
              </div>

              {selectedProposal.multicredClient && (
                <div className="rounded border border-line p-4">
                  <p className="font-bold">Dados bancarios do cliente</p>
                  <div className="mt-3 grid gap-2 text-sm text-slate-600 sm:grid-cols-2">
                    <span>Banco: {selectedProposal.multicredClient.bank ?? "-"}</span>
                    <span>Agencia: {selectedProposal.multicredClient.agency ?? "-"}</span>
                    <span>Conta: {selectedProposal.multicredClient.account ?? "-"}</span>
                    <span>Pix: {selectedProposal.multicredClient.pixKey ?? "-"}</span>
                  </div>
                </div>
              )}

              <div className="rounded border border-line p-4">
                <p className="font-bold">Observacoes</p>
                <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">
                  {selectedProposal.notes || "Nenhuma observacao registrada."}
                </p>
              </div>

              <div ref={historyRef} className="border-t border-slate-200 pt-4">
                <p className="font-bold">Histórico da proposta</p>
                <p className="mt-1 text-xs text-slate-500">
                  {selectedProposal.history?.length ?? 0} registros recentes
                </p>
                <div className="mt-4 space-y-4">
                  {(selectedProposal.history ?? []).length > 0 ? (
                    selectedProposal.history?.map((event) => (
                      <div key={event.id} className="border-l-2 border-brand pl-3">
                        <p className="text-xs text-slate-500">
                          {new Date(event.createdAt).toLocaleString("pt-BR")}
                          {event.user ? ` - ${event.user.name}` : ""}
                        </p>
                        <p className="font-semibold">{event.title}</p>
                        {event.detail && <p className="text-sm text-slate-600 [overflow-wrap:anywhere]">{event.detail}</p>}
                      </div>
                    ))
                  ) : (
                    <p className="text-sm text-slate-500">
                      Historico ainda nao registrado para esta proposta.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
