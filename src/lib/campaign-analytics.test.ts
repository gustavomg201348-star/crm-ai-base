import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Prisma } from "@prisma/client";
import { recordAnalyticsDiagnostic } from "./campaign-analytics-telemetry";
import { analyticsFilters, analyticsRatio } from "./campaign-analytics-policy";
import { analyticsCte } from "./campaign-analytics-query";
import {
  campaignMetrics,
  analyticsTimestamp,
} from "./campaign-analytics.service";

const now = new Date("2026-11-27T02:59:59Z");
test("cohort begins at Sao Paulo midnight with inclusive presets", () => {
  assert.equal(
    analyticsFilters(
      new URLSearchParams("period=today"),
      now,
    ).from.toISOString(),
    "2026-11-26T03:00:00.000Z",
  );
  assert.equal(
    analyticsFilters(new URLSearchParams("period=7d"), now).from.toISOString(),
    "2026-11-20T03:00:00.000Z",
  );
  assert.equal(
    analyticsFilters(new URLSearchParams("period=30d"), now).from.toISOString(),
    "2026-10-28T03:00:00.000Z",
  );
});
test("filters and page bounds are closed", () => {
  for (const q of [
    "period=year",
    "status=OTHER",
    "interaction=TEXT",
    "page=-1",
    "page=1.1",
    "groupPage=10001",
    "search=" + "a".repeat(101),
  ])
    assert.throws(() => analyticsFilters(new URLSearchParams(q), now));
});
test("ratios are finite and bounded including no eligible sends", () => {
  assert.equal(analyticsRatio(1, 0), 0);
  assert.equal(analyticsRatio(2, 3), 66.7);
  assert.equal(analyticsRatio(2, 1), 100);
  assert.equal(analyticsRatio(-1, 2), 0);
});
test("send and unique recipient denominators remain separate", () => {
  const m = campaignMetrics({
    sent: 4,
    read: 1,
    identifiedReads: 3,
    eligibleRecipients: 2,
    clicks: 1,
    interactedRecipients: 2,
  });
  assert.equal(m.readRate, 25);
  assert.equal(m.identifiedReadRate, 75);
  assert.equal(m.clickRate, 50);
  assert.equal(m.interactionRate, 100);
});
test("scope/search values remain SQL parameters in both database dialects", () => {
  for (const provider of ["postgresql", "sqlite"] as const) {
    const cte = analyticsCte(
      "tenant-'unsafe",
      analyticsFilters(new URLSearchParams("search=%25_%27"), now),
      provider,
    ).sql;
    assert(!cte.sql.includes("tenant-'unsafe"));
    assert(cte.values.includes("tenant-'unsafe"));
    assert(cte.sql.includes('"ConversationInboundEvent"'));
    assert(
      cte.values.includes("$.contextProviderMessageId") ||
        cte.values.includes("{contextProviderMessageId}"),
    );
  }
});
test("analytics only reads, never dispatches, updates receipts or starts automation", () => {
  const source =
    readFileSync("src/lib/campaign-analytics.service.ts", "utf8") +
    readFileSync("src/lib/campaign-analytics-query.ts", "utf8");
  assert(
    !/\.(create|update|delete|upsert|createMany|updateMany)\(/.test(source),
  );
  assert(
    !/from ["'][^"']*(chatbot|inbound-message|campaigns|whatsapp)["']/.test(
      source,
    ),
  );
  assert(source.includes("READ ONLY"));
  assert(source.includes("ROW_NUMBER()"));
  assert(source.includes('b."readAt" IS NOT NULL'));
});
test("legacy operational CSV and official read writer remain outside analytics", () => {
  const page = readFileSync("src/app/page.tsx", "utf8");
  assert(page.includes("downloadCampaignReport"));
  const route = readFileSync(
    "src/app/api/campaigns/analytics/route.ts",
    "utf8",
  );
  assert(route.includes("requireCompanyAdmin"));
  const exporter = readFileSync(
    "src/app/api/campaigns/analytics/export/route.ts",
    "utf8",
  );
  assert(exporter.includes("serializeCsvCell"));
  assert(exporter.includes("campaign-analytics-v1.csv"));
});
test("background refresh preserves the dashboard and filter changes hide stale metrics", () => {
  const source = readFileSync(
    "src/app/components/campaigns/CampaignAnalyticsDashboard.tsx",
    "utf8",
  );
  assert(source.includes("setLoadedParams(params)"));
  assert(source.includes("!data || loadedParams !== params"));
  assert(source.includes("loading && data && loadedParams === params"));
  assert(source.includes("controller.signal.aborted"));
});
test("timestamps preserve PostgreSQL Dates and SQLite numeric/text aggregate dates", () => {
  const date = new Date("2026-11-27T14:00:00Z");
  for (const value of [
    date,
    date.getTime(),
    String(date.getTime()),
    BigInt(date.getTime()),
    date.toISOString(),
    "2026-11-27 14:00:00",
    "2026-11-27T14:00:00.000",
  ])
    assert.equal(analyticsTimestamp(value), date.toISOString());
  assert.equal(analyticsTimestamp(null), null);
});

test("analytics diagnostics distinguish typed failures without any free-form or sensitive fields", async () => {
  const emitted: unknown[] = [], logger = (event: unknown) => { emitted.push(event); };
  const secret = "SYNTHETIC_PRIVATE_ERROR_CONTENT";
  for (const [code, sqlState, outcome] of [["P2010", "57014", "QUERY_CANCELED"], ["P2010", "55P03", "LOCK_UNAVAILABLE"],
    ["P2010", "40P01", "TRANSACTION_CONFLICT"], ["P2028", "", "TRANSACTION_API_ERROR"], ["P1001", "", "CONNECTION_ERROR"]]) {
    recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 123,
      error: new Prisma.PrismaClientKnownRequestError(secret, { code, clientVersion: "synthetic", meta: { code: sqlState, query: secret, message: secret } }) }, logger);
    assert.equal((emitted.at(-1) as { outcome: string }).outcome, outcome);
  }
  recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 10000,
    error: new Prisma.PrismaClientKnownRequestError(secret, { code: "P2010", clientVersion: "synthetic", meta: {
      code: "57014", message: "ERROR: canceling statement due to statement timeout", query: secret } }) }, logger);
  assert.equal((emitted.at(-1) as { outcome: string }).outcome, "STATEMENT_TIMEOUT");
  recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 21000,
    error: new Prisma.PrismaClientKnownRequestError(secret, { code: "P2028", clientVersion: "synthetic", meta: {
      error: "The timeout for this transaction was 20000 ms, however 21000 ms passed since the start of the transaction." } }) }, logger);
  assert.equal((emitted.at(-1) as { outcome: string }).outcome, "TRANSACTION_TIMEOUT");
  recordAnalyticsDiagnostic({ mode: "export", elapsedMs: 1, error: Error("EXPORT_LIMIT") }, logger);
  recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 1, error: Error(secret), scopeDenied: true }, logger);
  recordAnalyticsDiagnostic({ mode: secret, elapsedMs: 1, error: Error(secret) }, logger);
  recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 6000 }, logger);
  recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 1, error: undefined }, logger);
  assert.equal(emitted.length, 12);assert.equal((emitted.at(-1) as { outcome: string }).outcome, "INTERNAL");
  assert(!JSON.stringify(emitted).includes(secret));
  for (const event of emitted) assert(Object.keys(event as object).every(k => ["event", "mode", "outcome", "elapsedMs", "prismaCode", "sqlState"].includes(k)));
  recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 10 }, () => { throw Error("FAST_SUCCESS_MUST_NOT_EMIT"); });
  assert.doesNotThrow(() => recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 6000 }, () => { throw Error(secret); }));
  recordAnalyticsDiagnostic({ mode: "dashboard", elapsedMs: 6000 }, () => Promise.reject(Error(secret)));
  await new Promise<void>(resolve => setImmediate(resolve));
});
