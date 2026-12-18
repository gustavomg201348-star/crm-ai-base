import type { ProposalFilters, ProposalMetrics, ProposalRow } from "./multicred-ui-contract";
import type { MulticredPagination } from "./multicred-pagination";

export function emptyMulticredFilters(): ProposalFilters {
  return { page: "1", pageSize: "25", search: "", status: "", product: "", bank: "", period: "30d", from: "", to: "", assignedUserId: "", sort: "date", direction: "desc" };
}

export function emptyMulticredMetrics(): ProposalMetrics {
  return { count: 0, totalAmount: 0, paidAmount: 0, formalizingAmount: 0, commissionForecast: 0,
    commissionReceived: 0, ticketAverage: 0, totalProposals: 0, analysisCount: 0, pendingCount: 0,
    approvedCount: 0, paidCount: 0, commissionAverage: 0, conversionByProduct: [], conversionByBank: [], productionByOperator: [] };
}

export function readMulticredResponse(value: unknown) {
  if (!value || typeof value !== "object") throw Error("INVALID_RESPONSE");
  const data = value as {
    proposals?: ProposalRow[];
    metrics?: ProposalMetrics;
    pagination?: MulticredPagination;
  };
  if (
    !Array.isArray(data.proposals) ||
    !data.metrics ||
    !Number.isSafeInteger(data.metrics.totalProposals) ||
    data.metrics.totalProposals < 0 ||
    !data.proposals.every(
      (row) =>
        row &&
        typeof row.id === "string" &&
        typeof row.bank === "string" &&
        typeof row.product === "string" &&
        typeof row.createdAt === "string" &&
        row.contact &&
        typeof row.contact.name === "string"
    )
  )
    throw Error("INVALID_RESPONSE");
  const page = data.pagination;
  if (
    page &&
    (!Number.isSafeInteger(page.page) ||
      page.page < 1 ||
      ![25, 50, 100].includes(page.pageSize) ||
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      page.hasMore !== page.page * page.pageSize < page.total)
  )
    throw Error("INVALID_RESPONSE");
  return { proposals: data.proposals, metrics: data.metrics, pagination: page ?? null };
}

export class MulticredPageLoader {
  private sequence = 0;
  constructor(private readonly request: typeof fetch) {}
  invalidate() {
    this.sequence++;
  }
  async load(filters: ProposalFilters) {
    const sequence = ++this.sequence;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
    try {
      const response = await this.request(`/api/proposals?${params}`);
      if (!response.ok) throw Error("LOAD_FAILED");
      const data = readMulticredResponse(await response.json());
      return sequence === this.sequence ? { ok: true as const, data } : null;
    } catch {
      return sequence === this.sequence ? { ok: false as const } : null;
    }
  }
}
