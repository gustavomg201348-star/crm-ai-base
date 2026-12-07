import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getSessionOrUnauthorized, requireCompanyAdmin } from "@/lib/permissions";
import { readVisualPublications } from "@/lib/chatbot-visual-publication";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store" };
const validId = (value: string) => /^[a-z0-9_-]{1,120}$/i.test(value);

export async function GET(request: NextRequest) {
  const { session, response } = await getSessionOrUnauthorized(request);
  if (response) return response;
  const denied = requireCompanyAdmin(session);
  if (denied) return denied;

  const params = request.nextUrl.searchParams;
  const scope = { draftId: params.get("draftId"), flowId: params.get("flowId") };
  const versionId = params.get("versionId");
  const before = params.get("before");
  if ((scope.draftId === null) === (scope.flowId === null) ||
      Object.values(scope).some(value => value !== null && !validId(value)) ||
      (versionId !== null && (!validId(versionId) || before !== null)) ||
      (before !== null && (!/^[1-9][0-9]{0,9}$/.test(before) || Number(before) > 2_147_483_647))) {
    return NextResponse.json({ error: "INVALID_VERSION_QUERY" }, { status: 400, headers });
  }
  try {
    const result = await readVisualPublications(prisma, session.companyId, {
      ...(scope.draftId ? { draftId: scope.draftId } : { flowId: scope.flowId! }),
      versionId: versionId ?? undefined, before: before ? Number(before) : undefined
    });
    return result ? NextResponse.json(result, { headers }) :
      NextResponse.json({ error: "VERSION_NOT_FOUND" }, { status: 404, headers });
  } catch {
    return NextResponse.json({ error: "PUBLICATION_UNAVAILABLE" }, { status: 500, headers });
  }
}
