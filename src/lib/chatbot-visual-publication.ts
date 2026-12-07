import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { chatbotSha256 } from "./chatbot-sha256";
import { validateChatbotDefinition } from "./chatbot-definition";
import { hydrateDraft } from "./chatbot-visual-draft";
import { validateEditorDocument } from "./chatbot-visual-editor";

const visualFlowPrefix = "visual-";
const draftCopy = /^based-([a-z0-9]{25})-[0-9a-f-]{36}$/;
const visualFlow = /^visual-([a-z0-9]{25})$/;
// The existing PostgreSQL immutability trigger protects this receipt together with the version.
// Keep attribution and consumed revision out of the executable definition and CLT fingerprint.
const receiptId = /^vp1-([0-9]+)-[0-9a-f-]{36}-([a-z0-9_-]{1,64})$/i;

export function visualDraftFlowId(draftId: string) {
  return visualFlowPrefix + (draftCopy.exec(draftId)?.[1] ?? draftId);
}

export function draftIdFromVisualVersion(flowId: string, versionId: string) {
  const root = receiptId.test(versionId) && visualFlow.exec(flowId)?.[1];
  return root ? "based-" + root + "-" + randomUUID() : undefined;
}

type Scope = { companyId: string; actorUserId: string };
type Publish = Scope & { draftId: string; revision: number; latestVersionId: string | null };
const versionFields = { id: true, number: true, definition: true, publishedAt: true } as const;

export async function publishVisualDraft(db: PrismaClient, input: Publish) {
  const { companyId, actorUserId, draftId, revision, latestVersionId } = input;
  try {
    return await db.$transaction(async tx => {
      const actor = await tx.user.findFirst({ where: { id: actorUserId, companyId, role: "ADMIN" }, select: { id: true, name: true } });
      if (!actor || !/^[a-z0-9_-]{1,64}$/i.test(actor.id)) return { status: "FORBIDDEN" } as const;

      const draft = await tx.chatbotVisualDraft.findFirst({ where: { id: draftId, companyId } });
      if (!draft) return { status: "DRAFT_NOT_FOUND" } as const;
      if (draft.archivedAt || draft.revision !== revision) return { status: "CONFLICT" } as const;
      const validation = validateEditorDocument(hydrateDraft(draft.content, draft.layout).document);
      if (!validation.definition) return { status: "INVALID_DEFINITION", issues: validation.issues } as const;

      const flowId = visualDraftFlowId(draft.id);
      if (!visualFlow.test(flowId)) return { status: "CONFLICT" } as const;
      const flow = await tx.chatbotFlow.findFirst({ where: { id: flowId, companyId }, include: {
        publishedVersion: { select: { id: true, status: true, definition: true } }
      } });
      if (flow && (flow.isActive || flow.publishedVersion?.status !== "PUBLISHED" || !receiptId.test(flow.publishedVersion.id) ||
          await tx.cltChatbotCampaignBinding.findFirst({ where: { companyId, flowId }, select: { flowId: true } }))) {
        return { status: "CONFLICT" } as const;
      }
      if ((flow?.publishedVersionId ?? null) !== latestVersionId) return { status: "CONFLICT" } as const;
      const definition = canonicalChatbotValue(validation.definition);
      if (flow?.publishedVersion?.definition === definition) return { status: "ALREADY_PUBLISHED" } as const;

      const changed = await tx.chatbotVisualDraft.updateMany({
        where: { id: draftId, companyId, revision, archivedAt: null }, data: { revision: { increment: 1 } }
      });
      if (changed.count !== 1) return { status: "CONFLICT" } as const;

      if (!flow) await tx.chatbotFlow.create({ data: { id: flowId, companyId, name: draft.name, isActive: false } });
      const number = (flow?.versionCounter ?? 0) + 1;
      const version = await tx.chatbotFlowVersion.create({
        data: { id: "vp1-" + revision + "-" + randomUUID() + "-" + actor.id,
          companyId, flowId, number, status: "PUBLISHED", publishedAt: new Date(), definition },
        select: versionFields
      });
      await tx.chatbotFlow.update({
        where: { companyId_id: { companyId, id: flowId } },
        data: { name: draft.name, publishedVersionId: version.id, versionCounter: number, revision: { increment: 1 } }
      });
      return { status: "PUBLISHED", revision: revision + 1, version: describeVersion(version, new Map([[actor.id, actor.name]])) } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) {
      return { status: "CONFLICT" } as const;
    }
    throw error;
  }
}

type VersionRow = Prisma.ChatbotFlowVersionGetPayload<{ select: typeof versionFields }>;

function describeVersion(row: VersionRow, authors: Map<string, string>) {
  const receipt = receiptId.exec(row.id);
  const actorId = receipt?.[2] ?? null;
  return {
    id: row.id, number: row.number, publishedAt: row.publishedAt?.toISOString() ?? null,
    fingerprint: chatbotSha256(canonicalChatbotValue(validateChatbotDefinition(JSON.parse(row.definition)))),
    actorId, actorName: actorId ? authors.get(actorId) ?? null : null, draftRevision: receipt ? Number(receipt[1]) : null
  };
}

export type VisualVersionSummary = ReturnType<typeof describeVersion>;

export async function readVisualPublications(db: PrismaClient, companyId: string, input:
  ({ draftId: string } | { flowId: string }) & { before?: number; versionId?: string }) {
  if ("draftId" in input && !await db.chatbotVisualDraft.findFirst({ where: { companyId, id: input.draftId }, select: { id: true } })) return null;
  const id = "draftId" in input ? visualDraftFlowId(input.draftId) : input.flowId;
  return db.$transaction(async tx => {
    const flow = await tx.chatbotFlow.findFirst({
      where: { companyId, id }, select: { name: true, publishedVersionId: true }
    });
    if (!flow) return "draftId" in input && !input.versionId ? { flowName: null, latestVersionId: null, versions: [], next: null, definition: null } : null;

    const where = { companyId, flowId: id, status: "PUBLISHED" };
    if (input.versionId) {
      const row = await tx.chatbotFlowVersion.findFirst({ where: { ...where, id: input.versionId }, select: { definition: true } });
      return row ? { definition: validateChatbotDefinition(JSON.parse(row.definition)) } : null;
    }
    const pageSize = 20;
    const rows = await tx.chatbotFlowVersion.findMany({
      where: { ...where, ...(input.before ? { number: { lt: input.before } } : {}) },
      orderBy: { number: "desc" }, take: pageSize + 1, select: versionFields
    });
    const page = rows.slice(0, pageSize);
    const ids = Array.from(new Set(page.flatMap(row => receiptId.exec(row.id)?.[2] ?? [])));
    const users = ids.length ? await tx.user.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map(({ id, name }) => [id, name]));
    return { flowName: flow.name, latestVersionId: flow.publishedVersionId,
      versions: page.map(row => describeVersion(row, names)), next: rows.length > pageSize ? page[page.length - 1].number : null };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
