export type ProposalStatus =
  | "NEW"
  | "TYPED"
  | "ANALYSIS"
  | "PENDING"
  | "APPROVED"
  | "PAID"
  | "CANCELED"
  | "REJECTED"
  | "DRAFT"
  | "FORMALIZING"
  | "REWORK";

export type ProposalRow = {
  id: string;
  contactId: string;
  multicredClientId?: string | null;
  assignedUserId?: string | null;
  bank: string;
  agreement: string;
  product: string;
  operation?: string | null;
  proposalNumber?: string | null;
  contractNumber?: string | null;
  amount: string;
  grossAmount?: string | null;
  endorsementDate?: string | null;
  financedAmount?: string | null;
  releasedAmount?: string | null;
  installmentAmount?: string | null;
  term?: number | null;
  commission: string;
  commissionReceived?: string | null;
  notes?: string | null;
  status: ProposalStatus;
  createdAt: string;
  updatedAt?: string;
  assignedUser?: {
    id: string;
    name: string;
    email: string;
    role: "ADMIN" | "SUPERVISOR" | "AGENT";
  } | null;
  history?: Array<{
    id: string;
    action: string;
    title: string;
    detail?: string | null;
    createdAt: string;
    user?: { id: string; name: string; email: string } | null;
  }>;
  contact: {
    id: string;
    name: string;
    phone: string;
    email?: string | null;
    cpf?: string | null;
    origin: string;
    stage: string;
    temperature: string;
    owner: string;
    lastMessage?: string | null;
    tags: Array<{ id: string; name: string; color: string }>;
  };
  multicredClient?: {
    id: string;
    name: string;
    cpf: string;
    phone?: string | null;
    whatsapp?: string | null;
    bank?: string | null;
    agency?: string | null;
    account?: string | null;
    pixKey?: string | null;
  } | null;
};

export type ProposalMetrics = {
  count: number;
  totalAmount: number;
  paidAmount: number;
  formalizingAmount: number;
  commissionForecast: number;
  commissionReceived: number;
  ticketAverage: number;
  totalProposals: number;
  analysisCount: number;
  pendingCount: number;
  approvedCount: number;
  paidCount: number;
  commissionAverage: number;
  conversionByProduct: Array<{ name: string; total: number; paid: number; rate: number }>;
  conversionByBank: Array<{ name: string; total: number; paid: number; rate: number }>;
  productionByOperator: Array<{ userId: string; total: number; paid: number }>;
};

export type ProposalFilters = {
  page?: string;
  pageSize?: string;
  search: string;
  status: string;
  product: string;
  bank: string;
  period: string;
  endorsementFrom?: string;
  endorsementTo?: string;
  from: string;
  to: string;
  assignedUserId: string;
  sort: string;
  direction: string;
};

export type MulticredClientRow = {
  id: string;
  companyId: string;
  contactId?: string | null;
  name: string;
  cpf: string;
  rg?: string | null;
  birthDate?: string | null;
  motherName?: string | null;
  maritalStatus?: string | null;
  phone?: string | null;
  whatsapp?: string | null;
  email?: string | null;
  zipCode?: string | null;
  street?: string | null;
  number?: string | null;
  complement?: string | null;
  district?: string | null;
  city?: string | null;
  state?: string | null;
  bank?: string | null;
  agency?: string | null;
  account?: string | null;
  accountType?: string | null;
  pixKey?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy?: { id: string; name: string; email: string } | null;
  contact?: {
    id: string;
    name: string;
    phone: string;
    cpf?: string | null;
    email?: string | null;
  } | null;
  proposals?: Array<{
    id: string;
    bank: string;
    agreement: string;
    product: string;
    amount: string;
    commission: string;
    status: ProposalStatus;
    createdAt: string;
  }>;
};

export type MulticredClientForm = {
  contactId: string;
  name: string;
  cpf: string;
  rg: string;
  birthDate: string;
  motherName: string;
  maritalStatus: string;
  phone: string;
  whatsapp: string;
  email: string;
  zipCode: string;
  street: string;
  number: string;
  complement: string;
  district: string;
  city: string;
  state: string;
  bank: string;
  agency: string;
  account: string;
  accountType: string;
  pixKey: string;
  notes: string;
};

export type MulticredProductShortcut = {
  id: string;
  companyId?: string;
  bankId: string;
  bankName: string;
  bankCode?: string | null;
  bankColor: string;
  bankCategory?: string | null;
  agreement: string;
  product: string;
  description?: string | null;
  isActive: boolean;
  position: number;
  createdAt?: string;
  updatedAt?: string;
};

export type MulticredProductForm = {
  bankName: string;
  bankCode: string;
  bankColor: string;
  bankCategory: string;
  agreement: string;
  product: string;
  description: string;
};

export type MulticredProposalPayload = {
  contactId?: string;
  multicredClientId?: string;
  assignedUserId?: string;
  bank: string;
  agreement: string;
  product: string;
  operation?: string;
  proposalNumber?: string;
  contractNumber?: string;
  amount: string;
  grossAmount?: string | null;
  endorsementDate?: string | null;
  financedAmount?: string;
  releasedAmount?: string;
  installmentAmount?: string;
  term?: string;
  commission: string;
  commissionReceived?: string;
  notes?: string;
  status: ProposalStatus;
};

export const proposalStatusLabels: Record<ProposalStatus, string> = {
  NEW: "Novo",
  TYPED: "Digitado",
  ANALYSIS: "Em analise",
  PENDING: "Pendente",
  APPROVED: "Aprovado",
  DRAFT: "Rascunho",
  FORMALIZING: "Formalizacao",
  PAID: "Pago",
  CANCELED: "Cancelado",
  REJECTED: "Reprovado",
  REWORK: "Pendencia"
};

export const fallbackMulticredProducts: MulticredProductShortcut[] = [
  {
    id: "fallback-mercantil-inss",
    bankId: "fallback-mercantil",
    bankName: "Mercantil",
    agreement: "INSS",
    product: "Consignado INSS",
    bankColor: "blue",
    bankCategory: "INSS",
    description: "Aposentados e pensionistas.",
    isActive: true,
    position: 0
  },
  {
    id: "fallback-mercantil-fgts",
    bankId: "fallback-mercantil",
    bankName: "Mercantil",
    agreement: "FGTS",
    product: "Antecipacao FGTS",
    bankColor: "emerald",
    bankCategory: "FGTS",
    description: "Saque-aniversario e antecipacao.",
    isActive: true,
    position: 1
  },
  {
    id: "fallback-c6-clt",
    bankId: "fallback-c6",
    bankName: "C6 Ficsa",
    agreement: "CLT",
    product: "Credito do Trabalhador",
    bankColor: "violet",
    bankCategory: "CLT",
    description: "Operacao CLT.",
    isActive: true,
    position: 2
  },
  {
    id: "fallback-bmg-inss",
    bankId: "fallback-bmg",
    bankName: "BMG",
    agreement: "INSS",
    product: "Cartao Beneficio",
    bankColor: "amber",
    bankCategory: "INSS",
    description: "Beneficio e cartao.",
    isActive: true,
    position: 3
  },
  {
    id: "fallback-3rn-clt",
    bankId: "fallback-3rn",
    bankName: "3RN",
    agreement: "CLT",
    product: "Credito do Trabalhador",
    bankColor: "slate",
    bankCategory: "CLT",
    description: "Atalho CLT.",
    isActive: true,
    position: 4
  }
];
