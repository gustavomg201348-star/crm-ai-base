import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getSessionOrUnauthorized, requireCompanyAdmin } from "@/lib/permissions";
import { createEditorHistory, emptyEditorDocument } from "@/lib/chatbot-visual-editor";
import { draftRecord, hydrateDraft, serializeDraft } from "@/lib/chatbot-visual-draft";

import { draftIdFromVisualVersion, publishVisualDraft } from "@/lib/chatbot-visual-publication";
import { maxDraftRequestBytes } from "@/lib/chatbot-visual-draft-limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const summary = { id: true, name: true, revision: true, archivedAt: true, createdAt: true, updatedAt: true } as const;
const headers = { "Cache-Control": "private, no-store" };

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers });
}
function nameOf(value: unknown) {
  return typeof value === "string" && value.trim() && Array.from(value.trim()).length <= 120 ? value.trim() : null;
}
function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_-]{1,120}$/i.test(value);
}
async function bodyOf(request: NextRequest) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("INVALID_DRAFT");
  const decode = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > maxDraftRequestBytes) {
        await reader.cancel();
        throw new Error("INVALID_DRAFT");
      }
      text += decode.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decode.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}
async function authorize(request: NextRequest) {
  const { session, response } = await getSessionOrUnauthorized(request);
  if (response) return { response, companyId: null, actorUserId: null } as const;
  const denied = requireCompanyAdmin(session);
  return denied ? { response: denied, companyId: null, actorUserId: null } as const : { response: null, companyId: session.companyId, actorUserId: session.id } as const;
}

export async function GET(request: NextRequest) {
  const { response, companyId } = await authorize(request);
  if (response) return response;
  const params = request.nextUrl.searchParams;
  const id = params.get("id");
  try {
    if (id !== null) {
      if (!validId(id)) return fail(400, "INVALID_DRAFT");
      const draft = await prisma.chatbotVisualDraft.findFirst({ where: { companyId, id } });
      if (!draft) return fail(404, "DRAFT_NOT_FOUND");
      const { name, revision, archivedAt, createdAt, updatedAt, content, layout } = draft;
      return NextResponse.json({ draft: { id, name, revision, archivedAt, createdAt, updatedAt,
        ...hydrateDraft(content, layout) } }, { headers });
    }

    const search = params.get("q")?.trim() ?? "";
    const after = params.get("after");
    if (search.length > 120 || (after !== null && !validId(after))) return fail(400, "INVALID_DRAFT");
    const insensitive = /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? { mode: "insensitive" as const } : {};
    const rows = await prisma.chatbotVisualDraft.findMany({
      where: { companyId, archivedAt: params.get("archived") === "1" ? { not: null } : null,
        ...(after ? { id: { lt: after } } : {}), ...(search ? { name: { contains: search, ...insensitive } } : {}) },
      select: summary, orderBy: { id: "desc" }, take: 31
    });
    return NextResponse.json({ drafts: rows.slice(0, 30), next: rows.length > 30 ? rows[29].id : null }, { headers });
  } catch {
    return fail(500, "DRAFT_UNAVAILABLE");
  }
}

export async function POST(request: NextRequest) {
  const { response, companyId } = await authorize(request);
  if (response) return response;
  let body: Record<string, unknown>;
  try { body = draftRecord(await bodyOf(request), ["name", "sourceDraftId", "sourceVersionId"]); }
  catch { return fail(400, "INVALID_DRAFT"); }
  const name = nameOf(body.name);
  if (!name || (body.sourceDraftId !== undefined && !validId(body.sourceDraftId)) ||
      (body.sourceVersionId !== undefined && !validId(body.sourceVersionId)) ||
      (body.sourceDraftId !== undefined && body.sourceVersionId !== undefined)) return fail(400, "INVALID_DRAFT");
  try {
    let draftId: string | undefined;
    let document = emptyEditorDocument();
    let viewport = null as ReturnType<typeof hydrateDraft>["viewport"];
    if (typeof body.sourceDraftId === "string") {
      const source = await prisma.chatbotVisualDraft.findFirst({
        where: { companyId, id: body.sourceDraftId }, select: { content: true, layout: true }
      });
      if (!source) return fail(404, "DRAFT_NOT_FOUND");
      ({ document, viewport } = hydrateDraft(source.content, source.layout));
    } else if (typeof body.sourceVersionId === "string") {
      const source = await prisma.chatbotFlowVersion.findFirst({
        where: { companyId, id: body.sourceVersionId, status: "PUBLISHED" }, select: { id: true, flowId: true, definition: true }
      });
      if (!source) return fail(404, "VERSION_NOT_FOUND");
      document = createEditorHistory(JSON.parse(source.definition)).present;
      draftId = draftIdFromVisualVersion(source.flowId, source.id);
    }
    const draft = await prisma.chatbotVisualDraft.create({
      data: { id: draftId, companyId, name, ...serializeDraft(document, viewport) }, select: summary
    });
    return NextResponse.json({ draft: { ...draft, document, viewport } }, { status: 201, headers });
  } catch {
    return fail(500, "DRAFT_UNAVAILABLE");
  }
}

export async function PATCH(request: NextRequest) {
  const { response, companyId, actorUserId } = await authorize(request);
  if (response) return response;
  const id = request.nextUrl.searchParams.get("id");
  if (!validId(id)) return fail(400, "INVALID_DRAFT");

  let operation: Record<string, unknown>;
  let payload: { name?: string; content?: string; layout?: string; archivedAt?: Date | null };
  try {
    operation = draftRecord(await bodyOf(request), ["revision", "action", "name", "document", "viewport", "latestVersionId"]);
    if (typeof operation.revision !== "number" || !Number.isSafeInteger(operation.revision) ||
        operation.revision < 0 || operation.revision >= 2_147_483_647) return fail(400, "INVALID_DRAFT");
    if (operation.action === "publish") {
      if (!actorUserId || Object.keys(operation).length !== 3 ||
          (operation.latestVersionId !== null && !validId(operation.latestVersionId))) return fail(400, "INVALID_DRAFT");
      try {
        const result = await publishVisualDraft(prisma, {
          companyId, actorUserId, draftId: id, revision: operation.revision, latestVersionId: operation.latestVersionId
        });
        switch (result.status) {
          case "PUBLISHED": return NextResponse.json(result, { status: 201, headers });
          case "INVALID_DEFINITION": return NextResponse.json(result, { status: 422, headers });
          case "FORBIDDEN": return fail(403, result.status);
          case "DRAFT_NOT_FOUND": return fail(404, result.status);
          case "CONFLICT": return fail(409, result.status);
          case "ALREADY_PUBLISHED": return fail(409, result.status);
        }
      } catch {
        return fail(500, "PUBLICATION_UNAVAILABLE");
      }
    }
    if (operation.latestVersionId !== undefined) return fail(400, "INVALID_DRAFT");
    if (operation.action === "save") {
      const name = nameOf(operation.name);
      if (!name) return fail(400, "INVALID_DRAFT");
      payload = { name, ...serializeDraft(operation.document, operation.viewport) };
    } else if ((operation.action === "archive" || operation.action === "restore") && Object.keys(operation).length === 2) {
      payload = { archivedAt: operation.action === "archive" ? new Date() : null };
    } else return fail(400, "INVALID_DRAFT");
  } catch { return fail(400, "INVALID_DRAFT"); }
  try {
    const changed = await prisma.chatbotVisualDraft.updateMany({
      where: { id, companyId, revision: operation.revision as number,
        archivedAt: operation.action === "restore" ? { not: null } : null },
      data: { ...payload, revision: { increment: 1 } }
    });
    if (!changed.count) {
      const exists = await prisma.chatbotVisualDraft.findFirst({ where: { id, companyId }, select: { id: true } });
      return exists ? fail(409, "DRAFT_CONFLICT") : fail(404, "DRAFT_NOT_FOUND");
    }
    // Echo the revision this operation wrote, even when another administrator writes again immediately.
    return NextResponse.json({ revision: (operation.revision as number) + 1 }, { headers });
  } catch {
    return fail(500, "DRAFT_UNAVAILABLE");
  }
}
