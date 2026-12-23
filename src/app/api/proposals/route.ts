import { NextResponse, type NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { getSessionFromRequest } from "@/lib/auth";
import { createActivity } from "@/lib/activities";
import { prisma } from "@/lib/db";
import { publicErrorResponse } from "@/lib/http-error-response";
import { requireCompanyAdmin } from "@/lib/permissions";
import { isMulticredWriteConflict, MulticredIntegrityError, parseMulticredMoney as toMoney, parseMulticredTerm as toPositiveInt, resolveProposalContact } from "@/lib/multicred-integrity";
import { safeLogError } from "@/lib/safe-logger";
import { readMulticredPage, multicredPagination } from "@/lib/multicred-pagination";
import { multicredEndorsementRange, parseMulticredCivilDate } from "@/lib/multicred-civil-date";
import {
  isProposalStatus,
  mapProposal,
  proposalInclude,
  type ProposalStatus
} from "@/lib/proposals";

function readString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function readOptionalString(value: unknown) {
  const text = readString(value);
  return text || null;
}

function parsePeriodRange(period?: string | null, from?: string | null, to?: string | null) {
  const now = new Date();
  const startOfDay = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const endOfDay = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);

  if (period === "today") {
    return { gte: startOfDay(now), lte: endOfDay(now) };
  }

  if (period === "yesterday") {
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    return { gte: startOfDay(yesterday), lte: endOfDay(yesterday) };
  }

  if (period === "7d" || period === "30d") {
    const start = startOfDay(now);
    start.setDate(now.getDate() - (period === "7d" ? 6 : 29));
    return { gte: start, lte: endOfDay(now) };
  }

  if (period === "custom") {
    // Date inputs represent local calendar days, not UTC instants.
    const calendarDate = (value: string) =>
      new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
    const fromDate = from ? calendarDate(from) : null;
    const toDate = to ? calendarDate(to) : null;
    return {
      ...(fromDate && !Number.isNaN(fromDate.getTime()) ? { gte: startOfDay(fromDate) } : {}),
      ...(toDate && !Number.isNaN(toDate.getTime()) ? { lte: endOfDay(toDate) } : {})
    };
  }

  return undefined;
}

function buildOrderBy(
  searchParams: NextRequest["nextUrl"]["searchParams"]
): Prisma.ProposalOrderByWithRelationInput {
  const sort = searchParams.get("sort") ?? "date";
  const direction = searchParams.get("direction") === "asc" ? "asc" : "desc";

  if (sort === "value") return { releasedAmount: direction };
  if (sort === "bank") return { bank: direction };
  if (sort === "product") return { product: direction };
  if (sort === "status") return { status: direction };
  return { createdAt: direction };
}

function buildProposalWhere(
  companyId: string,
  searchParams: NextRequest["nextUrl"]["searchParams"]
): Prisma.ProposalWhereInput {
  const search = searchParams.get("search")?.trim();
  const cpfSearch = search && /^\d[\d.\-\s]*$/.test(search) ? search.replace(/\D/g, "") : search;
  const searchText = (value: string | undefined) => ({
    contains: value,
    ...(process.env.DATABASE_URL?.startsWith("postgres") ? { mode: "insensitive" as const } : {})
  });
  const status = searchParams.get("status")?.trim();
  const product = searchParams.get("product")?.trim();
  const bank = searchParams.get("bank")?.trim();
  const assignedUserId = searchParams.get("assignedUserId")?.trim();
  const createdAt = parsePeriodRange(
    searchParams.get("period"),
    searchParams.get("from"),
    searchParams.get("to")
  );
  const endorsementDate = multicredEndorsementRange(searchParams);

  return {
    companyId,
    ...(status && isProposalStatus(status) ? { status } : {}),
    ...(product ? { product: { contains: product } } : {}),
    ...(bank ? { bank: { contains: bank } } : {}),
    ...(assignedUserId ? { assignedUserId } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(endorsementDate ? { endorsementDate } : {}),
    ...(search
      ? {
          OR: [
            { bank: searchText(search) },
            { agreement: searchText(search) },
            { product: searchText(search) },
            { contractNumber: searchText(search) },
            { proposalNumber: searchText(search) },
            {
              multicredClient: {
                OR: [
                  { name: searchText(search) },
                  { cpf: { contains: cpfSearch } },
                  { phone: { contains: search } },
                  { whatsapp: { contains: search } }
                ]
              }
            },
            {
              contact: {
                OR: [
                  { name: searchText(search) },
                  { phone: { contains: search } },
                  { cpf: { contains: cpfSearch } }
                ]
              }
            }
          ]
        }
      : {})
  };
}

function buildMetrics(
  proposals: Array<{
    amount: Prisma.Decimal;
    releasedAmount: Prisma.Decimal | null;
    commission: Prisma.Decimal;
    commissionReceived: Prisma.Decimal | null;
    status: string;
    bank: string;
    product: string;
    assignedUserId: string | null;
  }>
) {
  const activeProposals = proposals.filter((proposal) => proposal.status !== "CANCELED");
  const paidProposals = proposals.filter((proposal) => proposal.status === "PAID");
  const analysisProposals = proposals.filter((proposal) =>
    ["ANALYSIS", "FORMALIZING"].includes(proposal.status)
  );
  const pendingProposals = proposals.filter((proposal) =>
    ["PENDING", "REWORK"].includes(proposal.status)
  );
  const approvedProposals = proposals.filter((proposal) => proposal.status === "APPROVED");
  const totalAmount = activeProposals.reduce(
    (sum, proposal) =>
      sum + (proposal.releasedAmount ?? proposal.amount).toNumber(),
    0
  );
  const commissionForecast = activeProposals.reduce(
    (sum, proposal) => sum + proposal.commission.toNumber(),
    0
  );
  const commissionReceived = proposals.reduce(
    (sum, proposal) => sum + (proposal.commissionReceived?.toNumber() ?? 0),
    0
  );
  const conversionByProduct = new Map<string, { total: number; paid: number }>();
  const conversionByBank = new Map<string, { total: number; paid: number }>();
  const productionByOperator = new Map<string, { total: number; paid: number }>();

  proposals.forEach((proposal) => {
    const product = conversionByProduct.get(proposal.product) ?? { total: 0, paid: 0 };
    product.total += 1;
    if (proposal.status === "PAID") product.paid += 1;
    conversionByProduct.set(proposal.product, product);

    const bank = conversionByBank.get(proposal.bank) ?? { total: 0, paid: 0 };
    bank.total += 1;
    if (proposal.status === "PAID") bank.paid += 1;
    conversionByBank.set(proposal.bank, bank);

    const operatorKey = proposal.assignedUserId ?? "unassigned";
    const operator = productionByOperator.get(operatorKey) ?? { total: 0, paid: 0 };
    operator.total += 1;
    if (proposal.status === "PAID") operator.paid += 1;
    productionByOperator.set(operatorKey, operator);
  });

  return {
    count: activeProposals.length,
    totalAmount,
    paidAmount: paidProposals.reduce(
      (sum, proposal) => sum + (proposal.releasedAmount ?? proposal.amount).toNumber(),
      0
    ),
    formalizingAmount: analysisProposals.reduce(
      (sum, proposal) => sum + (proposal.releasedAmount ?? proposal.amount).toNumber(),
      0
    ),
    totalProposals: proposals.length,
    analysisCount: analysisProposals.length,
    pendingCount: pendingProposals.length,
    approvedCount: approvedProposals.length,
    paidCount: paidProposals.length,
    commissionForecast,
    commissionReceived,
    ticketAverage: activeProposals.length ? totalAmount / activeProposals.length : 0,
    commissionAverage: activeProposals.length ? commissionForecast / activeProposals.length : 0,
    conversionByProduct: Array.from(conversionByProduct.entries()).map(([name, data]) => ({
      name,
      total: data.total,
      paid: data.paid,
      rate: data.total ? Math.round((data.paid / data.total) * 100) : 0
    })),
    conversionByBank: Array.from(conversionByBank.entries()).map(([name, data]) => ({
      name,
      total: data.total,
      paid: data.paid,
      rate: data.total ? Math.round((data.paid / data.total) * 100) : 0
    })),
    productionByOperator: Array.from(productionByOperator.entries()).map(([userId, data]) => ({
      userId,
      total: data.total,
      paid: data.paid
    }))
  };
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return publicErrorResponse({ code: "UNAUTHENTICATED", status: 401 });
    }
    const blocked = requireCompanyAdmin(session);
    if (blocked) return blocked;

    let pageRequest: ReturnType<typeof readMulticredPage>;
    try {
      pageRequest = readMulticredPage(request.nextUrl.searchParams);
      multicredEndorsementRange(request.nextUrl.searchParams);
    }
    catch { return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 }); }
    const where = buildProposalWhere(session.companyId, request.nextUrl.searchParams);
    const orderBy = buildOrderBy(request.nextUrl.searchParams);

    const metricRows = await prisma.proposal.findMany({
      where,
      select: {
        amount: true,
        releasedAmount: true,
        commission: true,
        commissionReceived: true,
        status: true,
        bank: true,
        product: true,
        assignedUserId: true
      }
    });

    const pagination = pageRequest ? multicredPagination(pageRequest, metricRows.length) : null;
    const proposals = await prisma.proposal.findMany({
      where, include: proposalInclude, orderBy: [orderBy, { id: "desc" }],
      take: pagination?.pageSize ?? 100,
      ...(pagination ? { skip: (pagination.page - 1) * pagination.pageSize } : {})
    });

    return NextResponse.json({
      proposals: proposals.map(mapProposal),
      metrics: buildMetrics(metricRows),
      ...(pagination ? { pagination } : {})
    });
  } catch (error) {
    const session = await getSessionFromRequest(request);

    safeLogError("http-api", error, {
      route: "/api/proposals",
      method: "GET",
      companyId: session?.companyId,
      currentUserId: session?.id,
      publicErrorCode: "INTERNAL_ERROR",
      status: 500
    });

    return publicErrorResponse({ code: "INTERNAL_ERROR", status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return publicErrorResponse({ code: "UNAUTHENTICATED", status: 401 });
    }
    const blocked = requireCompanyAdmin(session);
    if (blocked) return blocked;

    const body = (await request.json().catch(() => null)) as
        | {
          contactId?: string;
          multicredClientId?: string;
          assignedUserId?: string | null;
          bank?: string;
          agreement?: string;
          product?: string;
          operation?: string;
          proposalNumber?: string;
          contractNumber?: string;
          amount?: string | number;
          grossAmount?: string | number | null;
          endorsementDate?: string | null;
          financedAmount?: string | number;
          releasedAmount?: string | number;
          installmentAmount?: string | number;
          term?: string | number;
          commission?: string | number;
          commissionReceived?: string | number;
          notes?: string;
          status?: ProposalStatus;
        }
      | null;

    if (!body || typeof body !== "object" || Array.isArray(body) ||
        [body.bank, body.agreement, body.product, body.contactId, body.multicredClientId, body.assignedUserId]
          .some((value) => value !== undefined && value !== null && typeof value !== "string")) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }

    const amount = toMoney(body?.amount);
    const grossAmount = body.grossAmount === null || body.grossAmount === "" ? null : toMoney(body.grossAmount);
    let endorsementDate: string | null | undefined;
    try { endorsementDate = parseMulticredCivilDate(body.endorsementDate); }
    catch { return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 }); }
    const financedAmount = toMoney(body?.financedAmount);
    const releasedAmount = toMoney(body?.releasedAmount);
    const installmentAmount = toMoney(body?.installmentAmount);
    const commission = toMoney(body?.commission);
    const commissionReceived = toMoney(body?.commissionReceived);
    const term = toPositiveInt(body?.term);
    const bank = body?.bank?.trim();
    const agreement = body?.agreement?.trim();
    const product = body?.product?.trim();
    const multicredClientId = body?.multicredClientId?.trim();
    const assignedUserId =
      typeof body?.assignedUserId === "string" ? body.assignedUserId.trim() : "";

    if ((!body?.contactId && !multicredClientId) || !bank || !agreement || !product) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }

    if (
      amount === null ||
      (grossAmount === null && body.grossAmount !== null && body.grossAmount !== "") ||
      financedAmount === null ||
      releasedAmount === null ||
      installmentAmount === null ||
      commission === null ||
      commissionReceived === null ||
      term === null
    ) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }

    const assignedUser = assignedUserId
      ? await prisma.user.findFirst({
          where: { id: assignedUserId, companyId: session.companyId }
        })
      : null;

    if (assignedUserId && !assignedUser) {
      return publicErrorResponse({ code: "USER_NOT_FOUND", status: 404 });
    }

    const proposalStage = await prisma.pipelineStage.findFirst({
      where: { companyId: session.companyId, name: { contains: "Proposta" } },
      orderBy: { position: "asc" }
    });

    const proposal = await prisma.$transaction(async (tx) => {
      const { client: multicredClient, contact } = await resolveProposalContact(
        tx, session.companyId, multicredClientId, body.contactId
      );
      const created = await tx.proposal.create({
        data: {
          companyId: session.companyId,
          contactId: contact.id,
          multicredClientId: multicredClient?.id ?? null,
          assignedUserId: assignedUser?.id ?? null,
          bank,
          agreement,
          product,
          operation: readOptionalString(body.operation),
          proposalNumber: readOptionalString(body.proposalNumber),
          contractNumber: readOptionalString(body.contractNumber),
          amount: amount ?? releasedAmount ?? financedAmount ?? 0,
          grossAmount,
          endorsementDate,
          financedAmount,
          releasedAmount: releasedAmount ?? amount,
          installmentAmount,
          term,
          commission: commission ?? 0,
          commissionReceived,
          notes: readOptionalString(body.notes),
          status: isProposalStatus(body.status) ? body.status : "DRAFT"
        },
        include: proposalInclude
      });

      await tx.contact.update({
        where: { id: contact.id },
        data: {
          stageId: proposalStage?.id ?? contact.stageId,
          lastMessage: `Proposta ${created.product} criada no ${created.bank}.`
        }
      });

      await createActivity(tx, {
        contactId: contact.id,
        userId: session.id,
        type: "PROPOSAL_CREATED",
        title: "Proposta criada",
        detail: `${created.product} no ${created.bank} - ${created.amount.toString()}.`
      });

      await tx.proposalHistory.create({
        data: {
          companyId: session.companyId,
          proposalId: created.id,
          userId: session.id,
          action: "CREATED",
          title: "Proposta criada",
          detail: `${created.product} no ${created.bank}` +
            (grossAmount != null || endorsementDate != null
              ? ` ${JSON.stringify({ grossAmount: created.grossAmount?.toString() ?? null, endorsementDate: created.endorsementDate })}` : "")
        }
      });

      if (assignedUser) {
        await tx.proposalHistory.create({
          data: {
            companyId: session.companyId,
            proposalId: created.id,
            userId: session.id,
            action: "ASSIGNED",
            title: "Responsavel atribuido",
            detail: assignedUser.name
          }
        });
      }

      return tx.proposal.findUniqueOrThrow({
        where: { id: created.id },
        include: proposalInclude
      });
    }, { isolationLevel: "Serializable" });

    return NextResponse.json({ proposal: mapProposal(proposal) }, { status: 201 });
  } catch (error) {
    if (error instanceof MulticredIntegrityError) return publicErrorResponse({
      code: error.status === 404 ? "NOT_FOUND" : "CONFLICT", status: error.status, message: error.message
    });
    if (isMulticredWriteConflict(error)) return publicErrorResponse({ code: "CONFLICT", status: 409 });
    const session = await getSessionFromRequest(request);

    safeLogError("http-api", error, {
      route: "/api/proposals",
      method: "POST",
      companyId: session?.companyId,
      currentUserId: session?.id,
      publicErrorCode: "PROPOSAL_CREATE_FAILED",
      status: 500
    });

    return publicErrorResponse({ code: "PROPOSAL_CREATE_FAILED", status: 500 });
  }
}
