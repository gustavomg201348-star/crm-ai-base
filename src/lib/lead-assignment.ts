import type { UserAvailability } from "@prisma/client";
import { conversationInclude, mapConversation } from "@/lib/conversations";
import { prisma } from "@/lib/db";
import { randomUUID } from "node:crypto";
import { authorityStorage, type AuthorityTx } from "./conversation-authority-storage";
import { conversationAuthorityTransactionCore } from "./conversation-authority.service";
import { AuthorityError, requireAuthority } from "./conversation-authority-contract";
import { commercialAdapter, commercialHandoffKind, matchesCommercialHandoff } from "./chatbot-generic-session-store";

const assignmentDatabase = () => ({ db: prisma, provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" as const : "sqlite" as const });
async function synchronizeAssignmentAuthority(tx: AuthorityTx, companyId: string, conversationId: string,
  ownerUserId: string | null, actorUserId: string | null | undefined, logicalKey: string, expectedGeneration?: bigint) {
  // Legacy conversations stay legacy: assignment never creates an authority.
  const existing = await tx.conversationAuthority.findUnique({ where: { conversationId } });
  if (!existing) return;
  const database = assignmentDatabase(), storage = authorityStorage(database);
  const conversation = await storage.lockConversation(tx, companyId, conversationId);
  requireAuthority(existing.companyId === companyId && existing.channelId === conversation.channelId
    && existing.contactId === conversation.contactId, "INVALID_CONVERSATION_SCOPE");
  const scope = { companyId, conversationId, channelId: conversation.channelId! };
  const authority = await storage.lock(tx, scope);
  requireAuthority(conversation.agentId === authority.ownerUserId, "AUTHORITY_PROJECTION_DRIFT");
  requireAuthority(actorUserId, "FORBIDDEN");
  await conversationAuthorityTransactionCore(database).transition({ ...scope, actorUserId, logicalKey,
    reason: ownerUserId === null ? "ASSIGNMENT_RETURN_TO_QUEUE" : "ASSIGNMENT_HUMAN_HANDOFF",
    expectedGeneration: expectedGeneration ?? authority.generation, state: ownerUserId === null ? "HUMAN_QUEUE" : "HUMAN", ownerUserId })(tx);
}

export type AssignmentMode = "CLAIM_FIRST" | "ROUND_ROBIN" | "ADMIN_MANUAL";
export type AvailabilityStatus = "ONLINE" | "BUSY" | "OFFLINE" | "PAUSED";

export const defaultLeadAssignmentSettings = {
  mode: "CLAIM_FIRST" as AssignmentMode,
  onlineOnly: true,
  maxOpenPerAttendant: null as number | null,
  allowAttendantClaim: true,
  redistributeWhenOffline: false
};

const globalForLeadAssignment = globalThis as typeof globalThis & {
  crmLeadAssignmentSettings?: Map<string, LeadAssignmentSettings>;
  crmUserAvailability?: Map<string, {
    userId: string;
    companyId: string;
    status: AvailabilityStatus;
    lastSeenAt: Date;
    updatedAt: Date;
  }>;
};

const memorySettings =
  globalForLeadAssignment.crmLeadAssignmentSettings ??
  new Map<string, LeadAssignmentSettings>();
const memoryAvailability =
  globalForLeadAssignment.crmUserAvailability ??
  new Map<string, {
    userId: string;
    companyId: string;
    status: AvailabilityStatus;
    lastSeenAt: Date;
    updatedAt: Date;
  }>();

globalForLeadAssignment.crmLeadAssignmentSettings = memorySettings;
globalForLeadAssignment.crmUserAvailability = memoryAvailability;

type LeadAssignmentSettings = typeof defaultLeadAssignmentSettings;

export function normalizeAvailabilityStatus(value?: string | null): AvailabilityStatus {
  return value === "ONLINE" || value === "BUSY" || value === "PAUSED" || value === "OFFLINE"
    ? value
    : "OFFLINE";
}

export function normalizeAssignmentMode(value?: string | null): AssignmentMode {
  return value === "ROUND_ROBIN" || value === "ADMIN_MANUAL" || value === "CLAIM_FIRST"
    ? value
    : "CLAIM_FIRST";
}

export async function getLeadAssignmentSettings(companyId: string) {
  try {
    const setting = await prisma.leadAssignmentSetting.upsert({
      where: { companyId },
      update: {},
      create: {
        companyId,
        ...defaultLeadAssignmentSettings
      }
    });

    return {
      mode: normalizeAssignmentMode(setting.mode),
      onlineOnly: setting.onlineOnly,
      maxOpenPerAttendant: setting.maxOpenPerAttendant,
      allowAttendantClaim: setting.allowAttendantClaim,
      redistributeWhenOffline: setting.redistributeWhenOffline,
      fallback: false
    };
  } catch {
    return {
      ...(memorySettings.get(companyId) ?? defaultLeadAssignmentSettings),
      fallback: true
    };
  }
}

export async function updateLeadAssignmentSettings({
  companyId,
  data
}: {
  companyId: string;
  data: Partial<typeof defaultLeadAssignmentSettings>;
}) {
  try {
    const setting = await prisma.leadAssignmentSetting.upsert({
      where: { companyId },
      update: {
        ...(data.mode ? { mode: normalizeAssignmentMode(data.mode) } : {}),
        ...(data.onlineOnly !== undefined ? { onlineOnly: data.onlineOnly } : {}),
        ...(data.maxOpenPerAttendant !== undefined
          ? { maxOpenPerAttendant: data.maxOpenPerAttendant }
          : {}),
        ...(data.allowAttendantClaim !== undefined
          ? { allowAttendantClaim: data.allowAttendantClaim }
          : {}),
        ...(data.redistributeWhenOffline !== undefined
          ? { redistributeWhenOffline: data.redistributeWhenOffline }
          : {})
      },
      create: {
        companyId,
        mode: normalizeAssignmentMode(data.mode),
        onlineOnly: data.onlineOnly ?? defaultLeadAssignmentSettings.onlineOnly,
        maxOpenPerAttendant:
          data.maxOpenPerAttendant ?? defaultLeadAssignmentSettings.maxOpenPerAttendant,
        allowAttendantClaim:
          data.allowAttendantClaim ?? defaultLeadAssignmentSettings.allowAttendantClaim,
        redistributeWhenOffline:
          data.redistributeWhenOffline ??
          defaultLeadAssignmentSettings.redistributeWhenOffline
      }
    });

    return {
      mode: normalizeAssignmentMode(setting.mode),
      onlineOnly: setting.onlineOnly,
      maxOpenPerAttendant: setting.maxOpenPerAttendant,
      allowAttendantClaim: setting.allowAttendantClaim,
      redistributeWhenOffline: setting.redistributeWhenOffline,
      fallback: false
    };
  } catch {
    const current = memorySettings.get(companyId) ?? defaultLeadAssignmentSettings;
    const next = {
      mode: normalizeAssignmentMode(data.mode ?? current.mode),
      onlineOnly: data.onlineOnly ?? current.onlineOnly,
      maxOpenPerAttendant:
        data.maxOpenPerAttendant === undefined
          ? current.maxOpenPerAttendant
          : data.maxOpenPerAttendant,
      allowAttendantClaim:
        data.allowAttendantClaim ?? current.allowAttendantClaim,
      redistributeWhenOffline:
        data.redistributeWhenOffline ?? current.redistributeWhenOffline
    };
    memorySettings.set(companyId, next);
    return { ...next, fallback: true };
  }
}

async function getAvailabilityMap(companyId: string, database: Pick<AuthorityTx, "userAvailability"> = prisma) {
  try {
    const rows = await database.userAvailability.findMany({ where: { companyId } });
    return new Map(rows.map((row) => [row.userId, row]));
  } catch (error) {
    if (database !== prisma) throw error; // Never assign from stale in-memory presence after a database failure.
    return new Map(
      Array.from(memoryAvailability.values())
        .filter((row) => row.companyId === companyId)
        .map((row) => [row.userId, row as unknown as UserAvailability])
    );
  }
}

export async function listAttendants(companyId: string, database: Pick<AuthorityTx, "user" | "userAvailability" | "conversation"> = prisma) {
  const [users, availabilityMap, workloads] = await Promise.all([
    database.user.findMany({
      where: { companyId, role: { in: ["ADMIN", "SUPERVISOR", "AGENT"] } },
      orderBy: { name: "asc" },
      select: { id: true, name: true, email: true, role: true }
    }),
    getAvailabilityMap(companyId, database),
    database.conversation.groupBy({
      by: ["agentId"],
      where: {
        contact: { companyId },
        agentId: { not: null },
        status: { in: ["OPEN", "PENDING", "BOT"] }
      },
      _count: { _all: true }
    })
  ]);

  const workloadMap = new Map(workloads.map((item) => [item.agentId, item._count._all]));

  return users.map((user) => {
    const availability = availabilityMap.get(user.id);
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      availabilityStatus: normalizeAvailabilityStatus(availability?.status),
      lastSeenAt: availability?.lastSeenAt ?? null,
      openConversations: workloadMap.get(user.id) ?? 0
    };
  });
}

export async function setAttendantStatus({
  companyId,
  userId,
  status
}: {
  companyId: string;
  userId: string;
  status: AvailabilityStatus;
}) {
  const normalized = normalizeAvailabilityStatus(status);

  try {
    const availability = await prisma.userAvailability.upsert({
      where: { userId },
      update: { status: normalized, lastSeenAt: new Date() },
      create: { userId, companyId, status: normalized, lastSeenAt: new Date() }
    });

    return {
      userId,
      availabilityStatus: normalizeAvailabilityStatus(availability.status),
      lastSeenAt: availability.lastSeenAt,
      fallback: false
    };
  } catch {
    const now = new Date();
    memoryAvailability.set(userId, {
      userId,
      companyId,
      status: normalized,
      lastSeenAt: now,
      updatedAt: now
    });

    return {
      userId,
      availabilityStatus: normalized,
      lastSeenAt: now,
      fallback: true
    };
  }
}

async function createAssignmentHistory(
  data: {
    companyId: string;
    conversationId: string;
    assignedToUserId?: string | null;
    assignedByUserId?: string | null;
    mode: string;
    action?: string;
  }
) {
  try {
    await prisma.leadAssignmentHistory.create({
      data: {
        companyId: data.companyId,
        conversationId: data.conversationId,
        assignedToUserId: data.assignedToUserId ?? null,
        assignedByUserId: data.assignedByUserId ?? null,
        mode: data.mode,
        action: data.action ?? "ASSIGNED"
      }
    });
  } catch {
    // Historico e auxiliar; nunca deve bloquear atendimento.
  }
}

export async function assignConversationToUser({
  companyId,
  conversationId,
  assignedToUserId,
  assignedByUserId,
  mode = "MANUAL",
  force = false
}: {
  companyId: string;
  conversationId: string;
  assignedToUserId: string;
  assignedByUserId?: string | null;
  mode?: string;
  force?: boolean;
}) {
  const logicalKey = "lead-assignment:" + randomUUID();
  const updated = await authorityStorage(assignmentDatabase()).transaction(async (tx) => {
    const conversation = await tx.conversation.findFirst({
      where: { id: conversationId, contact: { companyId } },
      select: { id: true, agentId: true }
    });

    if (!conversation) {
      throw new Error("Conversa nao encontrada.");
    }

    if (!force && conversation.agentId && conversation.agentId !== assignedToUserId) {
      throw new Error("Esse lead ja foi assumido por outro atendente.");
    }

    await synchronizeAssignmentAuthority(tx, companyId, conversation.id, assignedToUserId, assignedByUserId ?? assignedToUserId, logicalKey);
    const updated = await tx.conversation.update({
      where: { id: conversation.id },
      data: { agentId: assignedToUserId, updatedAt: new Date() },
      include: conversationInclude
    });

    return mapConversation(updated);
  });

  await createAssignmentHistory({
    companyId,
    conversationId,
    assignedToUserId,
    assignedByUserId,
    mode,
    action: "ASSIGNED"
  });

  return updated;
}

export async function unassignConversation({
  companyId,
  conversationId,
  assignedByUserId
}: {
  companyId: string;
  conversationId: string;
  assignedByUserId?: string | null;
}) {
  const logicalKey = "lead-assignment:" + randomUUID();
  const updated = await authorityStorage(assignmentDatabase()).transaction(async (tx) => {
    const conversation = await tx.conversation.findFirst({
      where: { id: conversationId, contact: { companyId } },
      select: { id: true }
    });

    if (!conversation) {
      throw new Error("Conversa nao encontrada.");
    }

    await synchronizeAssignmentAuthority(tx, companyId, conversation.id, null, assignedByUserId, logicalKey);
    const updated = await tx.conversation.update({
      where: { id: conversation.id },
      data: { agentId: null, updatedAt: new Date() },
      include: conversationInclude
    });

    return mapConversation(updated);
  });

  await createAssignmentHistory({
    companyId,
    conversationId,
    assignedToUserId: null,
    assignedByUserId,
    mode: "UNASSIGN",
    action: "UNASSIGNED"
  });

  return updated;
}

export async function maybeAutoAssignConversation({
  companyId,
  conversationId,
  handoff
}: {
  companyId: string;
  conversationId: string;
  handoff?: { eventId: string; channelId: string; sessionId: string };
}) {
  if (!handoff && (await getLeadAssignmentSettings(companyId)).mode !== "ROUND_ROBIN") return null;

  const database = assignmentDatabase();
  const storage = authorityStorage(database);
  const conflict = new Error("AUTO_ASSIGNMENT_CONFLICT");
  const assign = async (tx: AuthorityTx, expectedGeneration?: bigint) => {
    // Re-read mode, presence and capacity in the same serializable transaction as the assignment.
    const current = await tx.leadAssignmentSetting.findUnique({ where: { companyId } });
    if (current?.mode !== "ROUND_ROBIN") return null;
    const existing = await tx.conversation.findFirst({
      where: { id: conversationId, contact: { companyId }, status: { in: ["OPEN", "PENDING", "BOT"] } },
      select: { id: true, agentId: true }
    });
    if (!existing || existing.agentId || await tx.conversationAuthority.findFirst({
      where: { companyId, conversationId, state: "CHATBOT" }, select: { id: true }
    })) return null;

    const attendants = await listAttendants(companyId, tx);
    const next = attendants
      .filter(attendant => ["ADMIN", "SUPERVISOR", "AGENT"].includes(attendant.role))
      // Explicit opt-out states never receive automatic work, even when onlineOnly is disabled.
      .filter(attendant => !["PAUSED", "OFFLINE", "BUSY"].includes(attendant.availabilityStatus))
      .filter(attendant => !current.onlineOnly || attendant.availabilityStatus === "ONLINE")
      .filter(attendant => current.maxOpenPerAttendant === null || attendant.openConversations < current.maxOpenPerAttendant)
      .sort((a, b) => a.openConversations - b.openConversations || a.name.localeCompare(b.name))[0];
    if (!next) return null;
    if (database.provider === "postgresql") {
      await tx.$queryRaw`SELECT "userId" FROM "UserAvailability" WHERE "userId" = ${next.id} AND "companyId" = ${companyId} FOR SHARE`;
    }
    const presence = await tx.userAvailability.findFirst({ where: { companyId, userId: next.id, status: "ONLINE" }, select: { userId: true } });
    if (!presence) return null;

    await synchronizeAssignmentAuthority(tx, companyId, existing.id, next.id, next.id, "auto-assignment:" + randomUUID(), expectedGeneration);
    const changed = await tx.conversation.updateMany({
      where: { id: existing.id, contact: { companyId }, agentId: null },
      data: { agentId: next.id, updatedAt: new Date() }
    });
    if (changed.count !== 1) throw conflict; // Roll back authority too if another owner won.
    return mapConversation(await tx.conversation.findFirstOrThrow({
      where: { id: existing.id, contact: { companyId } }, include: conversationInclude
    }));
  };
  let assigned: ReturnType<typeof mapConversation> | null;
  try {
    assigned = await storage.transaction(async tx => {
      if (!handoff) return assign(tx);
      // Company shutdown and generic HANDOFF share a fence before conversation/authority locks.
      if (database.provider === "postgresql") await tx.$queryRaw`SELECT id FROM "Company" WHERE id=${companyId} FOR SHARE`;
      const { eventId, channelId, sessionId } = handoff;
      const event = await tx.chatbotEvent.findFirst({ where: { id: eventId, companyId, channelId, sessionId,
        kind: commercialHandoffKind, status: "PENDING", session: {
          conversationId, runtimeAdapter: commercialAdapter, status: "CLOSED", closureReason: "HUMAN_HANDOFF"
        } } });
      if (!event) return null;
      const scope = { companyId, channelId, conversationId };
      // Match the conversation and authority lock order used by human commands and admission.
      const conversation = await storage.lockConversation(tx, companyId, conversationId).catch(error => {
        if (error instanceof AuthorityError && error.code === "INVALID_CONVERSATION_SCOPE") return null;
        throw error;
      });
      const authority = conversation?.channelId === channelId &&
        await tx.conversationAuthority.findFirst({ where: scope, select: { id: true } }) ?
        await storage.lock(tx, scope) : null;
      if (!authority || conversation?.agentId || !await matchesCommercialHandoff(tx, event, authority)) {
        await tx.chatbotEvent.update({ where: { id: event.id },
          data: { status: "DEAD", errorCode: "STALE_HANDOFF", processedAt: await storage.now(tx) } });
        return null;
      }
      const result = await assign(tx, authority.generation);
      if (result) await tx.leadAssignmentHistory.create({ data: { companyId, conversationId,
        assignedToUserId: result.agent!.id, mode: "ROUND_ROBIN", action: "ASSIGNED" } });
      await tx.chatbotEvent.update({ where: { id: event.id }, data: { status: "PROCESSED", processedAt: await storage.now(tx) } });
      return result;
    });
  } catch (error) {
    if (error === conflict) return null;
    throw error;
  }
  if (assigned && !handoff) await createAssignmentHistory({ companyId, conversationId, assignedToUserId: assigned.agent!.id,
    mode: "ROUND_ROBIN", action: "ASSIGNED" });
  return assigned;
}
