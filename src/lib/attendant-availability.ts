import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { authorityStorage } from "./conversation-authority-storage";
import { isAvailabilityStatus, type AvailabilityStatus, type AvailabilitySnapshot } from "./availability-contract";

export class AvailabilityError extends Error {
  constructor(readonly code: "NOT_FOUND" | "CONFLICT" | "UNAVAILABLE") { super("AVAILABILITY_" + code); }
}
const snapshot = (userId: string, row: { status: string; lastSeenAt: Date; updatedAt: Date } | null): AvailabilitySnapshot => {
  if (row && !isAvailabilityStatus(row.status)) throw new AvailabilityError("UNAVAILABLE");
  return { userId, availabilityStatus: row ? row.status as AvailabilityStatus : "OFFLINE",
    lastSeenAt: row?.lastSeenAt.toISOString() ?? null, updatedAt: row?.updatedAt.toISOString() ?? null, fallback: false };
};
export async function getAttendantStatus(companyId: string, userId: string, db: PrismaClient = prisma) {
  const user = await db.user.findFirst({ where: { id: userId, companyId }, select: { id: true } });
  if (!user) throw new AvailabilityError("NOT_FOUND");
  const row = await db.userAvailability.findUnique({ where: { userId } });
  if (row && row.companyId !== companyId) throw new AvailabilityError("UNAVAILABLE");
  return snapshot(userId, row);
}
/** Internal callers may omit the version; every HTTP writer must provide its last confirmed version. */
export async function setAttendantStatus(input: {
  companyId: string; userId: string; status: AvailabilityStatus; expectedUpdatedAt?: string | null;
}, db: PrismaClient = prisma) {
  const { companyId, userId, status, expectedUpdatedAt } = input;
  if (!isAvailabilityStatus(status)) throw new AvailabilityError("UNAVAILABLE");
  return authorityStorage({ db, provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" : "sqlite" }).transaction(async tx => {
    const user = await tx.user.findFirst({ where: { id: userId, companyId }, select: { id: true } });
    if (!user) throw new AvailabilityError("NOT_FOUND");
    const current = await tx.userAvailability.findUnique({ where: { userId } });
    if (current && current.companyId !== companyId) throw new AvailabilityError("UNAVAILABLE");
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== (current?.updatedAt.toISOString() ?? null)) throw new AvailabilityError("CONFLICT");
    // Strictly increasing milliseconds make the existing timestamp a stable optimistic version.
    const at = new Date(Math.max(Date.now(), current ? current.updatedAt.getTime() + 1 : 0));
    if (current) {
      const result = await tx.userAvailability.updateMany({ where: { userId, companyId, updatedAt: current.updatedAt },
        data: { status, lastSeenAt: at, updatedAt: at } });
      if (result.count !== 1) throw new AvailabilityError("CONFLICT");
    } else await tx.userAvailability.create({ data: { userId, companyId, status, lastSeenAt: at, updatedAt: at } });
    return snapshot(userId, await tx.userAvailability.findUniqueOrThrow({ where: { userId } }));
  });
}
