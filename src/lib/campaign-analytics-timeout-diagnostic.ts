// Diagnostic-only module. Never imported by application code.
import assert from "node:assert/strict";
import { Prisma, type PrismaClient } from "@prisma/client";
import { assertOpenCreditCommercialOperationTestDatabase } from "./opencredit-commercial-operation-postgres.guard";

const TABLES = ["Company", "Contact", "Conversation", "Channel", "Campaign", "CampaignRecipient", "Message", "ConversationInboundEvent", "ChatbotReplyCorrelation"] as const;
const COLUMNS = ["companyId", "channelId", "campaignId", "contactId", "conversationId", "providerMessageId", "replyToProviderMessageId", "direction", "type", "sentAt", "createdAt"];
const PLAN_KEYS = [
  "Node Type", "Parent Relationship", "Subplan Name", "Relation Name", "Index Name", "Join Type",
  "Scan Direction", "Strategy", "Startup Cost", "Total Cost", "Plan Rows", "Plan Width",
  "Actual Startup Time", "Actual Total Time", "Actual Rows", "Actual Loops",
  "Rows Removed by Filter", "Rows Removed by Join Filter", "Shared Hit Blocks", "Shared Read Blocks",
  "Temp Read Blocks", "Temp Written Blocks", "Sort Method", "Sort Space Used", "Sort Space Type",
  "Hash Buckets", "Hash Batches", "Peak Memory Usage", "Workers Planned", "Workers Launched",
] as const;

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error("DIAGNOSTIC_INVALID_PLAN");
  return value as Record<string, unknown>;
}
function safePlan(value: unknown): Record<string, unknown> {
  const node = record(value);
  const out: Record<string, unknown> = {};
  for (const key of PLAN_KEYS) {
    const v = node[key];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[key] = v;
  }
  if (Array.isArray(node.Plans)) out.Plans = node.Plans.map(safePlan);
  return out;
}
function safeError(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const state = error.meta?.code;
    return { prismaCode: /^P[0-9]{4}$/.test(error.code) ? error.code : null,
      sqlState: typeof state === "string" && /^[0-9A-Z]{5}$/.test(state) ? state : null };
  }
  return { prismaCode: null, sqlState: null };
}
function emit(stage: string, data: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ event: "analytics_timeout_diagnostic", stage, ...data }) + "\n");
}
type TxOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };
function bound<T extends object>(target: T, property: PropertyKey) {
  const value = Reflect.get(target, property, target);
  return typeof value === "function" ? value.bind(target) : value;
}

export function campaignAnalyticsTimeoutDiagnostic(db: PrismaClient) {
  assertOpenCreditCommercialOperationTestDatabase(process.env);
  assert.equal(process.env.QEVORA_ANALYTICS_DIAGNOSTIC, "synthetic-only");
  let captured: Prisma.Sql | undefined;
  // Pass through the original dashboard transaction/query unchanged. Capture the
  // Prisma.Sql object only in memory; never print its SQL parameters.
  const client = new Proxy(db, {
    get(target, property) {
      if (property !== "$transaction") return bound(target, property);
      return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: TxOptions) =>
        target.$transaction(tx => callback(new Proxy(tx, {
          get(transaction, key) {
            if (key !== "$queryRaw") return bound(transaction, key);
            return (query: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) => {
              if (!Array.isArray(query) && typeof (query as Prisma.Sql).text === "string" &&
                (query as Prisma.Sql).text.trimStart().startsWith("WITH base AS")) {
                captured = query as Prisma.Sql;
              }
              return transaction.$queryRaw(query, ...values);
            };
          },
        })), options);
    },
  });

  async function stats(stage: string) {
    const tables = await db.$queryRaw(Prisma.sql`
      SELECT s.relname, n_live_tup::text, n_dead_tup::text, n_mod_since_analyze::text,
             last_analyze::text, last_autoanalyze::text, analyze_count::text, autoanalyze_count::text,
             pg_total_relation_size(relid)::text AS total_bytes, c.reltuples, c.relpages
      FROM pg_stat_user_tables s JOIN pg_class c ON c.oid=s.relid
      WHERE s.schemaname='public' AND s.relname IN (${Prisma.join([...TABLES])}) ORDER BY s.relname`);
    const columns = await db.$queryRaw(Prisma.sql`
      SELECT tablename, attname, null_frac, n_distinct, correlation
      FROM pg_stats WHERE schemaname='public' AND tablename IN (${Prisma.join([...TABLES])})
      AND attname IN (${Prisma.join(COLUMNS)}) ORDER BY tablename,attname`);
    const settings = await db.$queryRaw`SELECT name, setting, unit FROM pg_settings WHERE name IN
      ('server_version','work_mem','effective_cache_size','random_page_cost','seq_page_cost','enable_nestloop',
      'enable_hashjoin','enable_mergejoin','default_statistics_target','jit','max_parallel_workers_per_gather') ORDER BY name`;
    emit(stage, { tables, columns, settings });
  }

  async function explain(query: Prisma.Sql, stage: string, analyze: boolean) {
    const started = Date.now();
    try {
      const rows = await db.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
        await tx.$executeRaw`SET LOCAL statement_timeout='10000ms'`;
        return tx.$queryRaw<Array<{ "QUERY PLAN": unknown }>>(analyze
          ? Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`
          : Prisma.sql`EXPLAIN (FORMAT JSON) ${query}`);
      }, { maxWait: 2000, timeout: 20000 });
      const root = rows[0]?.["QUERY PLAN"];
      if (!Array.isArray(root) || root.length !== 1) throw Error("DIAGNOSTIC_INVALID_PLAN");
      const body = record(root[0]);
      emit(stage, { analyzed: analyze, ok: true, elapsedMs: Date.now() - started,
        planningMs: body["Planning Time"] ?? null, executionMs: body["Execution Time"] ?? null,
        plan: safePlan(body.Plan) });
    } catch (error) {
      const details = safeError(error);
      emit(stage, { analyzed: analyze, ok: false, elapsedMs: Date.now() - started, ...details });
      // An execution timeout is an observation. A missing/malformed estimated plan
      // or a different error is a failed diagnostic, not a successful run.
      if (!analyze || details.sqlState !== "57014") throw error;
    }
  }

  async function collect(primaryPassed: boolean) {
    emit("original-test", { primaryPassed, captured: Boolean(captured) });
    assert(captured, "DIAGNOSTIC_DASHBOARD_QUERY_NOT_CAPTURED");
    const query = captured;
    // These are post-primary observations, not a claim that the estimated plan
    // was necessarily the plan used by the original now-completed statement.
    await stats("after-original");
    await explain(query, "estimate-before-analyze", false);
    await explain(query, "actual-before-analyze", true);
    // Test-only ANALYZE after original outcome is recorded. No schema/data edits.
    for (const table of TABLES) {
      await db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL statement_timeout='10000ms'`;
        await tx.$executeRaw(Prisma.sql`ANALYZE ${Prisma.raw('"' + table + '"')}`);
      }, { maxWait: 2000, timeout: 20000 });
    }
    await stats("after-analyze");
    await explain(query, "estimate-after-analyze", false);
    await explain(query, "actual-after-analyze", true);
  }
  return { client, before: () => stats("before-original"), collect };
}
