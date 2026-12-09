export type AvailabilityStatus = "ONLINE" | "BUSY" | "OFFLINE" | "PAUSED";
export type AvailabilitySnapshot = {
  userId: string;
  availabilityStatus: AvailabilityStatus;
  updatedAt: string | null;
  lastSeenAt: string | null;
  fallback: false;
};
export const isAvailabilityStatus = (value: unknown): value is AvailabilityStatus =>
  typeof value === "string" && ["ONLINE", "BUSY", "OFFLINE", "PAUSED"].includes(value);
export const isAvailabilityVersion = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
export function isAvailabilitySnapshot(value: unknown, userId: string): value is AvailabilitySnapshot {
  if (!value || typeof value !== "object") return false;
  const v = value as AvailabilitySnapshot;
  return v.userId === userId && isAvailabilityStatus(v.availabilityStatus) && v.fallback === false
    && isAvailabilityVersion(v.updatedAt) && isAvailabilityVersion(v.lastSeenAt)
    && (v.updatedAt !== null || (v.availabilityStatus === "OFFLINE" && v.lastSeenAt === null));
}
