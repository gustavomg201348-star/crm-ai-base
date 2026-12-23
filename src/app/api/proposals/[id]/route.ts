import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { publicErrorResponse } from "@/lib/http-error-response";
import { requireCompanyAdmin } from "@/lib/permissions";
import { isPrismaKnownRequestError } from "@/lib/prisma-errors";
import { isProposalStatus, mapProposal, proposalInclude } from "@/lib/proposals";
import { safeLogError } from "@/lib/safe-logger";
import { parseMulticredCivilDate } from "@/lib/multicred-civil-date";
import { assertProposalIdentityHistory, isMulticredWriteConflict, MulticredIntegrityError, parseMulticredMoney as toMoney, parseMulticredTerm as toPositiveInt, resolveProposalContact } from "@/lib/multicred-integrity";

function readString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function readOptionalString(value: unknown) {
  const text = readString(value);
  return text || null;
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return publicErrorResponse({ code: "UNAUTHENTICATED", status: 401 });
    }
    const blocked = requireCompanyAdmin(session);
    if (blocked) return blocked;

    const { id } = await params;
    const current = await prisma.proposal.findFirst({
      where: { id, companyId: session.companyId }
    });

    if (!current) {
      return publicErrorResponse({ code: "PROPOSAL_NOT_FOUND", status: 404 });
    }

    const body = (await request.json().catch(() => null)) as
        | {
          multicredClientId?: string | null;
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
          status?: string;
        }
      | null;

    if (!body || typeof body !== "object" || Array.isArray(body) ||
        [body.bank, body.agreement, body.product, body.multicredClientId, body.assignedUserId]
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

    if (body?.status !== undefined && !isProposalStatus(body.status)) {
      return publicErrorResponse({ code: "PROPOSAL_INVALID_STATE", status: 409 });
    }

    const bank = body?.bank?.trim();
    const agreement = body?.agreement?.trim();
    const product = body?.product?.trim();
    const shouldUpdateMulticredClient = body && "multicredClientId" in body;
    const multicredClientId =
      typeof body?.multicredClientId === "string" ? body.multicredClientId.trim() : "";
    const shouldUpdateAssignedUser = body && "assignedUserId" in body;
    const assignedUserId =
      typeof body?.assignedUserId === "string" ? body.assignedUserId.trim() : "";

    if (
      (body?.bank !== undefined && !bank) ||
      (body?.agreement !== undefined && !agreement) ||
      (body?.product !== undefined && !product)
    ) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }

    const multicredClient = multicredClientId
      ? await prisma.multicredClient.findFirst({
          where: { id: multicredClientId, companyId: session.companyId }
        })
      : null;

    if (multicredClientId && !multicredClient) {
      return publicErrorResponse({ code: "NOT_FOUND", status: 404 });
    }

    const assignedUser = assignedUserId
      ? await prisma.user.findFirst({
          where: { id: assignedUserId, companyId: session.companyId }
        })
      : null;

    if (assignedUserId && !assignedUser) {
      return publicErrorResponse({ code: "USER_NOT_FOUND", status: 404 });
    }

    const proposal = await prisma.$transaction(async (tx) => {
      const current = await tx.proposal.findFirstOrThrow({ where: { id, companyId: session.companyId } });
      const effectiveClientId = shouldUpdateMulticredClient ? multicredClient?.id : current.multicredClientId;
      if (effectiveClientId) await assertProposalIdentityHistory(tx, session.companyId, id, effectiveClientId);
      await resolveProposalContact(tx, session.companyId, effectiveClientId || undefined, current.contactId);
      const updated = await tx.proposal.update({
        where: { id },
        data: {
          ...(shouldUpdateMulticredClient
            ? { multicredClientId: multicredClient?.id ?? null }
            : {}),
          ...(shouldUpdateAssignedUser
            ? { assignedUserId: assignedUser?.id ?? null }
            : {}),
          ...(bank !== undefined ? { bank } : {}),
          ...(agreement !== undefined ? { agreement } : {}),
          ...(product !== undefined ? { product } : {}),
          ...(body?.operation !== undefined
            ? { operation: readOptionalString(body.operation) }
            : {}),
          ...(body?.proposalNumber !== undefined
            ? { proposalNumber: readOptionalString(body.proposalNumber) }
            : {}),
          ...(body?.contractNumber !== undefined
            ? { contractNumber: readOptionalString(body.contractNumber) }
            : {}),
          ...(amount !== undefined ? { amount } : {}),
          ...(grossAmount !== undefined ? { grossAmount } : {}),
          ...(endorsementDate !== undefined ? { endorsementDate } : {}),
          ...(financedAmount !== undefined ? { financedAmount } : {}),
          ...(releasedAmount !== undefined ? { releasedAmount } : {}),
          ...(installmentAmount !== undefined ? { installmentAmount } : {}),
          ...(term !== undefined ? { term } : {}),
          ...(commission !== undefined ? { commission } : {}),
          ...(commissionReceived !== undefined ? { commissionReceived } : {}),
          ...(body?.notes !== undefined ? { notes: readOptionalString(body.notes) } : {}),
          ...(body?.status !== undefined ? { status: body.status } : {})
        },
        include: proposalInclude
      });

      const historyEvents = [];

      const financialFields = ["amount", "grossAmount", "financedAmount", "releasedAmount", "installmentAmount", "commission", "commissionReceived", "term"] as const;
      const changes = Object.fromEntries(financialFields.flatMap((field) => {
        const before = current[field]?.toString() ?? null;
        const after = updated[field]?.toString() ?? null;
        return before === after ? [] : [[field, { before, after }]];
      }));
      if (Object.keys(changes).length) historyEvents.push({
        companyId: session.companyId, proposalId: id, userId: session.id,
        action: "FINANCIAL_CHANGED", title: "Valores financeiros alterados", detail: JSON.stringify(changes)
      });
      if (current.endorsementDate !== updated.endorsementDate) historyEvents.push({
        companyId: session.companyId, proposalId: id, userId: session.id,
        action: "ENDORSEMENT_DATE_CHANGED", title: "Data de averbação alterada",
        detail: JSON.stringify({ before: current.endorsementDate, after: updated.endorsementDate })
      });
      if (current.multicredClientId !== updated.multicredClientId) historyEvents.push({
        companyId: session.companyId, proposalId: id, userId: session.id,
        action: "CLIENT_CHANGED", title: "Vinculo do cliente alterado",
        detail: JSON.stringify({ before: current.multicredClientId, after: updated.multicredClientId })
      });

      if (body?.status !== undefined && body.status !== current.status) {
        historyEvents.push({
          companyId: session.companyId,
          proposalId: id,
          userId: session.id,
          action: "STATUS_CHANGED",
          title: "Status alterado",
          detail: `${current.status} -> ${body.status}`
        });
      }

      if (shouldUpdateAssignedUser && assignedUser?.id !== current.assignedUserId) {
        historyEvents.push({
          companyId: session.companyId,
          proposalId: id,
          userId: session.id,
          action: "ASSIGNED",
          title: assignedUser ? "Responsavel atribuido" : "Responsavel removido",
          detail: assignedUser?.name ?? "Sem responsavel"
        });
      }

      if (bank !== undefined && bank !== current.bank) {
        historyEvents.push({
          companyId: session.companyId,
          proposalId: id,
          userId: session.id,
          action: "BANK_CHANGED",
          title: "Banco alterado",
          detail: `${current.bank} -> ${bank}`
        });
      }

      if (product !== undefined && product !== current.product) {
        historyEvents.push({
          companyId: session.companyId,
          proposalId: id,
          userId: session.id,
          action: "PRODUCT_CHANGED",
          title: "Produto alterado",
          detail: `${current.product} -> ${product}`
        });
      }

      if (historyEvents.length > 0) {
        await tx.proposalHistory.createMany({ data: historyEvents });
      }

      return tx.proposal.findUniqueOrThrow({ where: { id }, include: proposalInclude });
    }, { isolationLevel: "Serializable" });

    return NextResponse.json({ proposal: mapProposal(proposal) });
  } catch (error) {
    if (error instanceof MulticredIntegrityError) return publicErrorResponse({
      code: error.status === 404 ? "NOT_FOUND" : "CONFLICT", status: error.status, message: error.message
    });
    if (isMulticredWriteConflict(error)) return publicErrorResponse({ code: "CONFLICT", status: 409 });
    const session = await getSessionFromRequest(request);
    const { id } = await params;

    if (isPrismaKnownRequestError(error, "P2025")) {
      return publicErrorResponse({ code: "PROPOSAL_NOT_FOUND", status: 404 });
    }

    safeLogError("http-api", error, {
      route: "/api/proposals/[id]",
      method: "PATCH",
      companyId: session?.companyId,
      currentUserId: session?.id,
      proposalId: id,
      publicErrorCode: "PROPOSAL_UPDATE_FAILED",
      status: 500
    });

    return publicErrorResponse({ code: "PROPOSAL_UPDATE_FAILED", status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return publicErrorResponse({ code: "UNAUTHENTICATED", status: 401 });
    }
    const blocked = requireCompanyAdmin(session);
    if (blocked) return blocked;

    const { id } = await params;
    const current = await prisma.proposal.findFirst({
      where: { id, companyId: session.companyId }
    });

    if (!current) {
      return publicErrorResponse({ code: "PROPOSAL_NOT_FOUND", status: 404 });
    }

    await prisma.proposal.delete({ where: { id } });

    return NextResponse.json({ ok: true });
  } catch (error) {
    const session = await getSessionFromRequest(request);
    const { id } = await params;

    if (isPrismaKnownRequestError(error, "P2025")) {
      return publicErrorResponse({ code: "PROPOSAL_NOT_FOUND", status: 404 });
    }

    safeLogError("http-api", error, {
      route: "/api/proposals/[id]",
      method: "DELETE",
      companyId: session?.companyId,
      currentUserId: session?.id,
      proposalId: id,
      publicErrorCode: "PROPOSAL_DELETE_FAILED",
      status: 500
    });

    return publicErrorResponse({ code: "PROPOSAL_DELETE_FAILED", status: 500 });
  }
}
