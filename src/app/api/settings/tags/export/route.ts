import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { requireCompanyAdmin } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { createTagContactWorkbook, taggedContactsWhere, taggedContactSelect } from "@/lib/tag-contact-export";
import { safeLogError } from "@/lib/safe-logger";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

export async function POST(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);
    if (!session) return NextResponse.json({ error: "Não autenticado." }, { status: 401, headers });
    const blocked = requireCompanyAdmin(session);
    if (blocked) return blocked;

    const body = await request.json().catch(() => null);
    if (!Array.isArray(body?.tagIds) || !body.tagIds.length ||
        !body.tagIds.every((id: unknown) => typeof id === "string" && id.trim().length > 0) ||
        !["count", "export"].includes(body.mode)) {
      return NextResponse.json({ error: "Selecione pelo menos uma tag válida." }, { status: 400, headers });
    }
    const tagIds = Array.from(new Set<string>(body.tagIds));
    const companyId = session.companyId;
    const where = taggedContactsWhere(companyId, tagIds);

    const result = await prisma.$transaction(async (tx) => {
      const valid = await tx.tag.count({ where: { companyId, id: { in: tagIds } } });
      if (valid !== tagIds.length) return null;
      if (body.mode === "count") return { mode: "count" as const, count: await tx.contact.count({ where }) };
      return { mode: "export" as const, contacts: await tx.contact.findMany({
        where,
        select: taggedContactSelect(companyId),
        orderBy: [{ name: "asc" }, { id: "asc" }]
      }) };
    }, { timeout: 60_000 });
    if (!result) return NextResponse.json({ error: "Uma ou mais tags não estão disponíveis." }, { status: 400, headers });
    if (result.mode === "count") return NextResponse.json({ count: result.count }, { headers });
    const bytes = createTagContactWorkbook(result.contacts);
    return new NextResponse(new Uint8Array(bytes), { headers: {
      ...headers,
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="clientes-por-tags-${new Date().toISOString().slice(0, 10)}.xlsx"`
    } });
  } catch (error) {
    safeLogError("http-api", error, { operation: "tag-contact-export", route: "/api/settings/tags/export", publicErrorCode: "CONTACT_EXPORT_FAILED", status: 500 });
    return NextResponse.json({ error: "Não foi possível consultar ou exportar clientes." }, { status: 500, headers });
  }
}
