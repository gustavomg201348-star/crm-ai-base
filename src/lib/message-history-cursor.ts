import { createHash, createHmac, timingSafeEqual } from "node:crypto";
export type HistoryPosition = { at: string; id: string };
export type HistoryCursor = { v: 1; scope: string; mode: "before" | "after" | "sync";
  head: HistoryPosition | null; position: HistoryPosition | null; count: number; limit: number; expires: number };
export class MessageHistoryError extends Error {
  constructor(readonly status: number, readonly code: "HISTORY_INVALID_REQUEST" | "HISTORY_FORBIDDEN" | "HISTORY_NOT_FOUND" | "HISTORY_CHANGED" | "HISTORY_CURSOR_EXPIRED" | "HISTORY_UNAVAILABLE") { super(code); }
}
export const invalidHistoryRequest = (): never => { throw new MessageHistoryError(400, "HISTORY_INVALID_REQUEST"); };
export const validHistoryId = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 200 && s.trim() === s && !/[\u0000-\u001f\u007f]/.test(s);
const position = (p: unknown): p is HistoryPosition => !!p && typeof p === "object" && Object.keys(p).sort().join() === "at,id"
  && validHistoryId((p as HistoryPosition).id) && typeof (p as HistoryPosition).at === "string"
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test((p as HistoryPosition).at)
  && Number.isFinite(Date.parse((p as HistoryPosition).at)) && new Date((p as HistoryPosition).at).toISOString() === (p as HistoryPosition).at;
function key() {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  if (process.env.NODE_ENV === "production") throw new MessageHistoryError(503, "HISTORY_UNAVAILABLE");
  return "dev-message-history-cursor";
}
const signature = (value: string) => createHmac("sha256", key()).update("message-history-v1\0"+value).digest();
export const messageHistoryScope = (input: readonly (string | null)[]) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
export function encodeHistoryCursor(value: HistoryCursor) {
  const data = Buffer.from(JSON.stringify(value)).toString("base64url");
  const result = data+"."+signature(data).toString("base64url");
  if (result.length > 4096) throw new MessageHistoryError(503, "HISTORY_UNAVAILABLE");
  return result;
}
export function decodeHistoryCursor(cursor: string, scope: string, limit: number, allowed: HistoryCursor["mode"][]): HistoryCursor {
  if (cursor.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor)) return invalidHistoryRequest();
  const [data, encoded] = cursor.split("."), expected = signature(data), actual = Buffer.from(encoded, "base64url");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return invalidHistoryRequest();
  let value: HistoryCursor;
  try { value = JSON.parse(Buffer.from(data, "base64url").toString("utf8")); } catch { return invalidHistoryRequest(); }
  if (!value || typeof value !== "object" || Object.keys(value).sort().join() !== "count,expires,head,limit,mode,position,scope,v"
    || value.v !== 1 || value.scope !== scope || value.limit !== limit || !allowed.includes(value.mode)
    || !Number.isSafeInteger(value.count) || value.count < 0 || !Number.isSafeInteger(value.expires)
    || (value.head === null ? value.count !== 0 || value.position !== null || value.mode !== "sync" : !position(value.head) || !position(value.position))) return invalidHistoryRequest();
  if (value.expires <= Date.now()) throw new MessageHistoryError(410, "HISTORY_CURSOR_EXPIRED");
  return value;
}
export function parseHistoryParameters(params: URLSearchParams) {
  for (const name of Array.from(params.keys())) if (!["limit", "before", "after", "ids"].includes(name)) return invalidHistoryRequest();
  for (const name of ["limit", "before", "after"]) if (params.getAll(name).length > 1) return invalidHistoryRequest();
  const value = params.get("limit");
  if (value !== null && (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > 100)) return invalidHistoryRequest();
  const limit = value === null ? 50 : Number(value), before = params.get("before"), after = params.get("after"), ids = params.getAll("ids");
  if ((before !== null && (!before || after !== null)) || after === "") return invalidHistoryRequest();
  if (ids.length && (ids.length > 100 || new Set(ids).size !== ids.length || !ids.every(validHistoryId) || before !== null || after !== null || value !== null)) return invalidHistoryRequest();
  return { limit, before, after, ids };
}
