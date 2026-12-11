import { Prisma } from "@prisma/client";

type Diagnostic = {
  event: "campaign_analytics_diagnostic";
  mode: "dashboard" | "export" | "unknown";
  outcome: "SLOW_READ" | "STATEMENT_TIMEOUT" | "QUERY_CANCELED" | "TRANSACTION_TIMEOUT" | "TRANSACTION_API_ERROR" | "CONNECTION_ERROR" |
    "LOCK_UNAVAILABLE" | "TRANSACTION_CONFLICT" | "QUERY_ERROR" | "EXPORT_LIMIT" | "SCOPE_NOT_FOUND" | "INTERNAL";
  elapsedMs: number;
  prismaCode?: string;
  sqlState?: "57014" | "55P03" | "40P01" | "40001";
};

/** Fixed technical fields only; never emit SQL, messages, payload or meta objects. */
export function recordAnalyticsDiagnostic(input: { mode: string; elapsedMs: number; error?: unknown; scopeDenied?: boolean },
  logger: (event: Diagnostic) => unknown = event => console.warn(JSON.stringify(event))) {
  const elapsedMs = Number.isFinite(input.elapsedMs) ? Math.max(0, Math.round(input.elapsedMs)) : 0;
  const failed = Object.hasOwn(input, "error");
  if (!failed && elapsedMs < 5000) return;
  const event: Diagnostic = { event: "campaign_analytics_diagnostic",
    mode: input.mode === "dashboard" || input.mode === "export" ? input.mode : "unknown",
    elapsedMs, outcome: failed ? "INTERNAL" : "SLOW_READ" };
  if (input.scopeDenied) event.outcome = "SCOPE_NOT_FOUND";
  else if (input.error instanceof Error && input.error.message === "EXPORT_LIMIT") event.outcome = "EXPORT_LIMIT";
  else if (input.error instanceof Prisma.PrismaClientKnownRequestError) {
    const code = input.error.code;
    if (["P2010", "P2028", "P1001", "P1002", "P1017", "P2034"].includes(code)) event.prismaCode = code;
    if (code === "P2010") {
      event.outcome = "QUERY_ERROR";
      const state = input.error.meta?.code;
      if (state === "57014" || state === "55P03" || state === "40P01" || state === "40001") {
        event.sqlState = state;
        event.outcome = state === "57014" ? "QUERY_CANCELED" : state === "55P03" ? "LOCK_UNAVAILABLE" : "TRANSACTION_CONFLICT";
        if (state === "57014" && typeof input.error.meta?.message === "string" &&
          input.error.meta.message.includes("canceling statement due to statement timeout")) event.outcome = "STATEMENT_TIMEOUT";
      }
    } else if (code === "P2028") {
      event.outcome = "TRANSACTION_API_ERROR";
      if (typeof input.error.meta?.error === "string" && /timeout for this transaction was \d+ ms.*passed since the start of the transaction/.test(input.error.meta.error))
        event.outcome = "TRANSACTION_TIMEOUT";
    }
    else if (["P1001", "P1002", "P1017"].includes(code)) event.outcome = "CONNECTION_ERROR";
    else if (code === "P2034") event.outcome = "TRANSACTION_CONFLICT";
  } else if (input.error instanceof Prisma.PrismaClientInitializationError &&
    ["P1001", "P1002", "P1017"].includes(input.error.errorCode ?? "")) {
    event.prismaCode = input.error.errorCode;event.outcome = "CONNECTION_ERROR";
  }
  try { void Promise.resolve(logger(Object.freeze(event))).catch(() => {}); } catch { /* Best effort; preserve the result/error. */ }
}
