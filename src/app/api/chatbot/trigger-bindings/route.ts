import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getSessionOrUnauthorized, requireCompanyAdmin } from "@/lib/permissions";
import { campaignTriggerContext, diagnoseTriggerBinding, mutateTriggerBinding } from "@/lib/chatbot-trigger-binding.service";
import { triggerDatabase } from "@/lib/chatbot-trigger-database";
import { triggerReference, triggerRequire, TriggerBindingError } from "@/lib/chatbot-trigger-contract";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
function failure(error: unknown) {
  return NextResponse.json({ error: error instanceof TriggerBindingError ? error.code : "BINDING_UNAVAILABLE" },
    { status: error instanceof TriggerBindingError ? error.status : 500, headers });
}
async function authorized(request: NextRequest) {
  const auth = await getSessionOrUnauthorized(request);
  if (auth.response) return auth;
  const denied = requireCompanyAdmin(auth.session);
  return denied ? { session: null, response: denied } : auth;
}

export async function GET(request: NextRequest) {
  const { session, response } = await authorized(request);
  if (response) return response;
  const companyId = session.companyId;
  const params = request.nextUrl.searchParams;
  try {
    const view = params.get("view") ?? "bindings";
    const cursor = params.get("cursor");
    if (cursor !== null) triggerReference(cursor);
    await triggerDatabase(prisma);
    const page = { take: 21, orderBy: { id: "asc" as const } };
    const after = cursor ? { id: { gt: cursor } } : {};
    if (view === "options") {
      const id = params.get("campaignId"); triggerReference(id);
      const context = await campaignTriggerContext(prisma, companyId, id);
      return NextResponse.json({ templateName: context.campaign.templateName, templateLanguage: context.campaign.templateLanguage,
        channelId: context.campaign.channelId, options: context.options, fingerprint: context.fingerprint }, { headers });
    }
    if (view === "events") {
      const bindingId = params.get("bindingId"); triggerReference(bindingId);
      triggerRequire(await prisma.chatbotTriggerBinding.findFirst({ where: { companyId, id: bindingId }, select: { id: true } }), "BINDING_NOT_FOUND", 404);
      const rows = await prisma.chatbotTriggerBindingEvent.findMany({ where: { companyId, bindingId, ...after }, ...page,
        select: { id: true, action: true, previousRevision: true, nextRevision: true, createdAt: true,
          actor: { select: { name: true } }, fingerprint: true } });
      return NextResponse.json({ items: rows.slice(0, 20), next: rows.length > 20 ? rows[19].id : null }, { headers });
    }
    if (view === "campaigns") {
      const rows = await prisma.campaign.findMany({ where: { companyId, messageType: "TEMPLATE", ...after }, ...page,
        select: { id: true, name: true, channelId: true, status: true, templateName: true, templateLanguage: true,
          channel: { select: { name: true } } } });
      return NextResponse.json({ items: rows.slice(0, 20), next: rows.length > 20 ? rows[19].id : null }, { headers });
    }
    if (view === "flows") {
      const rows = await prisma.chatbotFlow.findMany({ where: { companyId, isActive: false, id: { startsWith: "visual-", ...(cursor ? { gt: cursor } : {}) }, publishedVersionId: { not: null } }, ...page,
        select: { id: true, name: true, publishedVersionId: true } });
      return NextResponse.json({ items: rows.slice(0, 20), next: rows.length > 20 ? rows[19].id : null }, { headers });
    }
    triggerRequire(view === "bindings", "INVALID_QUERY", 400);
    const rows = await prisma.chatbotTriggerBinding.findMany({ where: { companyId, ...after }, ...page, include: {
      campaign: { select: { name: true } }, channel: { select: { name: true } }, updatedBy: { select: { name: true } },
      version: { select: { number: true, flow: { select: { name: true, publishedVersion: { select: { number: true } } } } } }
    } });
    const items = await Promise.all(rows.slice(0, 20).map(async row => ({ ...row,
      diagnostic: await diagnoseTriggerBinding(prisma, row), executable: false as const })));
    return NextResponse.json({ items, next: rows.length > 20 ? rows[19].id : null }, { headers });
  } catch (error) { return failure(error); }
}

export async function POST(request: NextRequest) {
  const { session, response } = await authorized(request);
  if (response) return response;
  try {
    const reader = request.body?.getReader();
    triggerRequire(reader, "INVALID_REQUEST", 400);
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        bytes += part.value.length;
        if (bytes > 16_384) { await reader.cancel(); throw new TriggerBindingError("REQUEST_TOO_LARGE", 413); }
        chunks.push(part.value);
      }
    } finally { reader.releaseLock(); }
    let raw: unknown;
    try { raw = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new TriggerBindingError("INVALID_REQUEST", 400); }
    const result = await mutateTriggerBinding(await triggerDatabase(prisma), { companyId: session.companyId, actorUserId: session.id }, raw);
    return NextResponse.json({ ...result, executable: false }, { status: result.replay ? 200 : 201, headers });
  } catch (error) { return failure(error); }
}
