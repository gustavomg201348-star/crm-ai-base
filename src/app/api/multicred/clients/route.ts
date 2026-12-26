import { NextResponse, type NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { getSessionFromRequest } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { publicErrorResponse } from "@/lib/http-error-response";
import {
  buildMulticredClientData,
  isValidCpf,
  mapMulticredClient,
  multicredClientInclude,
  normalizePhone,
  readString
} from "@/lib/multicred-clients";
import { isMulticredWriteConflict, MulticredIntegrityError, resolveMulticredContact } from "@/lib/multicred-integrity";
import { requireCompanyAdmin } from "@/lib/permissions";
import { safeLogError } from "@/lib/safe-logger";

function buildWhere(companyId: string, searchParams: NextRequest["nextUrl"]["searchParams"]) {
  const search = searchParams.get("search")?.trim();
  const digits = search?.replace(/\D/g, "") ?? "";

  return {
    companyId,
    ...(search
      ? {
          OR: [
            { name: { contains: search } },
            { cpf: { contains: digits || search } },
            { phone: { contains: normalizePhone(search) ?? digits } },
            { whatsapp: { contains: normalizePhone(search) ?? digits } },
            { email: { contains: search } }
          ]
        }
      : {})
  } satisfies Prisma.MulticredClientWhereInput;
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return publicErrorResponse({ code: "UNAUTHENTICATED", status: 401 });
    }
    const blocked = requireCompanyAdmin(session);
    if (blocked) return blocked;

    const clients = await prisma.multicredClient.findMany({
      where: buildWhere(session.companyId, request.nextUrl.searchParams),
      include: multicredClientInclude,
      orderBy: { updatedAt: "desc" },
      take: 100
    });

    return NextResponse.json({ clients: clients.map(mapMulticredClient) });
  } catch (error) {
    safeLogError("http-api", error, {
      route: "/api/multicred/clients",
      method: "GET",
      publicErrorCode: "MULTICRED_CLIENT_LIST_FAILED",
      status: 500
    });

    return publicErrorResponse({ code: "MULTICRED_CLIENT_LIST_FAILED", status: 500 });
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

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        (body.contactId !== undefined && body.contactId !== null && typeof body.contactId !== "string")) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }

    const data = buildMulticredClientData(body);
    const contactId = readString(body.contactId);

    if (!data.name) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }

    if (!isValidCpf(data.cpf)) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }

    const existing = await prisma.multicredClient.findUnique({
      where: { companyId_cpf: { companyId: session.companyId, cpf: data.cpf } }
    });

    if (existing) {
      return publicErrorResponse({ code: "CONFLICT", status: 409 });
    }

    const client = await prisma.$transaction(async (tx) => {
      const linkedContact = await resolveMulticredContact(tx, session.companyId, data, contactId);
      return tx.multicredClient.create({
        data: {
          ...data,
          companyId: session.companyId,
          createdById: session.id,
          contactId: linkedContact?.id ?? null
        },
        include: multicredClientInclude
      });
    }, { isolationLevel: "Serializable" });

    return NextResponse.json({ client: mapMulticredClient(client) }, { status: 201 });
  } catch (error) {
    if (error instanceof MulticredIntegrityError) {
      return publicErrorResponse({ code: error.status === 404 ? "CONTACT_NOT_FOUND" : "CONFLICT", status: error.status, message: error.message });
    }
    if (isMulticredWriteConflict(error)) return publicErrorResponse({ code: "CONFLICT", status: 409 });
    safeLogError("http-api", error, {
      route: "/api/multicred/clients",
      method: "POST",
      publicErrorCode: "MULTICRED_CLIENT_CREATE_FAILED",
      status: 500
    });

    return publicErrorResponse({ code: "MULTICRED_CLIENT_CREATE_FAILED", status: 500 });
  }
}
