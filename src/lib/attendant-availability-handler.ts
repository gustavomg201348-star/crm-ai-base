import { NextResponse, type NextRequest } from "next/server";
import { getSessionOrUnauthorized, requireAdmin } from "./permissions";
import { publicErrorResponse } from "./http-error-response";
import { AvailabilityError, getAttendantStatus, setAttendantStatus } from "./attendant-availability";
import { isAvailabilityStatus, isAvailabilityVersion } from "./availability-contract";
import { safeLogError } from "./safe-logger";

/** Same self/admin authorization for reads and writes; no browser-supplied company scope. */
export async function attendantAvailabilityRequest(request: NextRequest, targetId?: string) {
  try {
    const { session, response } = await getSessionOrUnauthorized(request);
    if (!session) return response;
    if (targetId !== undefined) { const denied = requireAdmin(session); if (denied) return denied; }
    const userId = targetId ?? session.id;
    if (request.method === "GET") return NextResponse.json({ status: await getAttendantStatus(session.companyId, userId) }, { headers: { "Cache-Control": "no-store" } });
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    const b = body as Record<string, unknown>;
    if (Object.keys(b).some(key => !["status", "expectedUpdatedAt"].includes(key)) || !isAvailabilityStatus(b.status) || !isAvailabilityVersion(b.expectedUpdatedAt)) {
      return publicErrorResponse({ code: "INVALID_REQUEST", status: 400, message: "Atualize a disponibilidade antes de tentar novamente." });
    }
    const result = await setAttendantStatus({ companyId: session.companyId, userId, status: b.status, expectedUpdatedAt: b.expectedUpdatedAt });
    return NextResponse.json({ status: result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AvailabilityError && error.code === "NOT_FOUND") return publicErrorResponse({ code: "USER_NOT_FOUND", status: 404 });
    if (error instanceof AvailabilityError && error.code === "CONFLICT") return publicErrorResponse({ code: "CONFLICT", status: 409,
      message: "A disponibilidade foi alterada em outra sessão. Atualize antes de tentar novamente." });
    try { safeLogError("http-api", error, { route: targetId === undefined ? "/api/users/me/status" : "/api/users/[id]/status",
      method: request.method, publicErrorCode: "USER_SETTINGS_UPDATE_FAILED", status: 503 }); } catch { /* Logging cannot change the response. */ }
    // A lost COMMIT response is not proof of rollback. Return failure, never a requested status.
    return publicErrorResponse({ code: "USER_SETTINGS_UPDATE_FAILED", status: 503,
      message: "Não foi possível confirmar a disponibilidade. Consulte o estado salvo antes de tentar novamente." });
  }
}
