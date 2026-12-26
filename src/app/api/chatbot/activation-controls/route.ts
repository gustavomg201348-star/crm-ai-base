import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getSessionOrUnauthorized, requireCompanyAdmin } from "@/lib/permissions";
import { activationDatabase } from "@/lib/chatbot-activation-database";
import { ChatbotActivationError } from "@/lib/chatbot-activation-contract";
import { mutateChatbotActivation, isActivationDatabaseConflict } from "@/lib/chatbot-activation.service";
import { readChatbotActivation } from "@/lib/chatbot-activation-read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
async function authorized(request: NextRequest) {
  const auth = await getSessionOrUnauthorized(request);
  if (auth.response) return auth;
  const denied = requireCompanyAdmin(auth.session);
  return denied ? { session: null, response: denied } : auth;
}
async function database() {
  return activationDatabase({ db: prisma, provider: process.env.DATABASE_URL?.startsWith("file:") ? "sqlite" : "postgresql" });
}
function failure(error: unknown) {
  const known = error instanceof ChatbotActivationError;
  return NextResponse.json({ error: known ? error.code : isActivationDatabaseConflict(error) ? "REVISION_CONFLICT" : "ACTIVATION_UNAVAILABLE" },
    { status: known ? error.status : isActivationDatabaseConflict(error) ? 409 : 503, headers });
}
export async function GET(request: NextRequest) {
  const { session, response } = await authorized(request);
  if (response) return response;
  try {
    const params = request.nextUrl.searchParams;
    const cursors = Object.fromEntries(["flow", "binding", "event", "campaignId"].flatMap(key =>
      params.has(key) ? [[key, params.get(key)!]] : []));
    return NextResponse.json(await readChatbotActivation(await database(), {
      companyId: session.companyId, actorUserId: session.id }, cursors), { headers });
  } catch (error) { return failure(error); }
}
export async function PATCH(request: NextRequest) {
  const { session, response } = await authorized(request);
  if (response) return response;
  try {
    const reader = request.body?.getReader();
    if (!reader) throw new ChatbotActivationError("INVALID_REQUEST", 400);
    let raw: unknown;
    try {
      const chunks: Uint8Array[] = []; let bytes = 0;
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        bytes += part.value.length;
        if (bytes > 8192) { await reader.cancel(); throw new ChatbotActivationError("REQUEST_TOO_LARGE", 413); }
        chunks.push(part.value);
      }
      try { raw = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw new ChatbotActivationError("INVALID_REQUEST", 400); }
    } finally { reader.releaseLock(); }
    return NextResponse.json(await mutateChatbotActivation(await database(), {
      companyId: session.companyId, actorUserId: session.id }, raw), { headers });
  } catch (error) { return failure(error); }
}
