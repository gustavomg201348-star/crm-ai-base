import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { analyticsEquivalenceCases, analyticsGoldenDigest, analyticsHarness } from "./campaign-analytics-test-support";
import { serializeCsvCell } from "../src/lib/csv-export";

async function main() {
  const output = resolve(process.env.CAMPAIGN_ANALYTICS_BENCHMARK_OUTPUT ?? ""), rel = relative(resolve(tmpdir()), output);
  assert(rel && !rel.startsWith("..") && !isAbsolute(rel), "OUTPUT_MUST_BE_TEMPORARY");
  const base = resolve(process.env.CAMPAIGN_ANALYTICS_BASELINE_ROOT ?? "");
  assert.equal(execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), "25064aeb2057dd114c07604ebc20d6a76f618614");
  assert.equal(execFileSync("git", ["-C", base, "diff", "--name-only"], { encoding: "utf8" }).trim(), "");
  const { campaignAnalytics: baseline } = await import(pathToFileURL(join(base, "src/lib/campaign-analytics.service.ts")).href) as typeof import("../src/lib/campaign-analytics.service");
  const h = await analyticsHarness();
  try {
    if (process.argv.includes("--golden")) {
      const f = await h.fixture(100), cases = [];
      for (const c of analyticsEquivalenceCases(f)) for (const mode of ["dashboard", "export"] as const) {
        const before = await baseline(h.db, f.company.id, h.filters(c.query), mode, "postgresql");
        const after = await h.campaignAnalytics(h.db, f.company.id, h.filters(c.query), mode, "postgresql");
        const digest = analyticsGoldenDigest(before, f);
        assert.equal(analyticsGoldenDigest(after, f), digest, c.name + "/" + mode);
        cases.push({ name: c.name, mode, digest });
      }
      writeFileSync(output, JSON.stringify({ base: "25064aeb2057dd114c07604ebc20d6a76f618614", fixtureSize: 100,
        now: h.now.toISOString(), normalization: "Only synthetic fixture IDs are aliased; object keys sorted. Arrays, values and UTC timestamps preserved.", cases }, null, 2) + "\n");
      console.log(JSON.stringify({ event: "ANALYTICS_EQUIVALENCE_PASS", cases: cases.length }));return;
    }
    const samples: Array<Record<string, unknown>> = [], warmups: Array<Record<string, unknown>> = [], plans: Array<Record<string, unknown>> = [], fixtures: Array<Record<string, unknown>> = [];
    const save = () => writeFileSync(output, JSON.stringify({ base: "25064aeb2057dd114c07604ebc20d6a76f618614", samples, warmups, plans, fixtures,
      method: "Five recorded samples after warm-up; alternating baseline/patch; same fixture and original 10s statement/20s transaction limits; analyzed statistics; simulated data only. Failures censored, export cap reported separately. Heap observational, GC-sensitive. Plan rows are node visits, not unique records." }, null, 2));
    const fields = ["campaignName", "contactName", "phone", "channelName", "templateName", "status", "sentAt", "deliveredAt", "readAt",
      "officialRead", "identifiedRead", "clickEvents", "textEvents", "lastButton", "lastInteractionAt"];
    for (const size of [100, 1000, 3000, 5000, 10000, 50000, 100000]) {
      const f = await h.fixture(size), background = await h.fixture(Math.max(100, Math.ceil(size / 10)));
      fixtures.push({ size, backgroundSize: background.size, companyId: f.company.id, userId: f.user.id, prefix: f.prefix,
        campaignIds: f.campaigns.map(c => c.id), channelIds: f.channels.map(c => c.id) });save();
      await h.analyze();
      for (let iteration = -1; iteration < 5; iteration++) for (const mode of ["dashboard", "export"] as const) {
        let referenceDigest: string | null = null;
        for (const variant of iteration % 2 === 0 ? ["patch", "baseline"] : ["baseline", "patch"]) {
          globalThis.gc?.();const service = variant === "patch" ? h.campaignAnalytics : baseline;
          let comparisonData: unknown;
          const result = await h.measured(async () => {
            const data = await service(h.db, f.company.id, h.filters(), mode, "postgresql");
            comparisonData = data;
            if (mode === "export") {
              assert(data.rows);const rows = [fields, ...data.rows.map(row => fields.map(key => String(row[key] ?? "")))];
              const csv = "\uFEFF" + rows.map(row => row.map(cell => serializeCsvCell(cell, { delimiter: ";" })).join(";")).join("\r\n");
              return { csvBytes: Buffer.byteLength(csv), exportedRows: data.rows.length };
            }
            assert.equal(data.metrics?.selected, size);assert((data.logs?.length ?? 0) <= 50);assert((data.interactions?.length ?? 0) <= 20);
            return data;
          });
          const digest = result.metrics.ok ? analyticsGoldenDigest(comparisonData, f) : null;
          comparisonData = null;
          if (digest && referenceDigest) assert.equal(digest, referenceDigest, "FULL_BENCHMARK_EQUIVALENCE_FAILED");
          if (digest) referenceDigest = digest;
          if (!result.metrics.ok && result.metrics.errorClass !== "EXPORT_LIMIT" && result.metrics.sqlState !== "57014" && result.metrics.prismaCode !== "P2028")
            throw Error("UNEXPECTED_BENCHMARK_FAILURE");
          if (size === 3000 && variant === "patch" && mode === "dashboard") assert(result.metrics.ok, "REQUIRED_3000_SCENARIO_FAILED");
          const exportStats = mode === "export" && result.data && typeof result.data === "object" ? result.data : {};
          (iteration >= 0 ? samples : warmups).push({ size, mode, variant, iteration, digest, ...result.metrics, ...exportStats });save();
          if (iteration === 0) for (const [index, sql] of Array.from(result.sql.filter(q => q.query.trimStart().startsWith("WITH base")).entries())) {
            // Event parameters lose Date tags. Restore only ISO date parameters for an equivalent prepared plan.
            const values = (JSON.parse(sql.params) as unknown[]).map(value => typeof value === "string" &&
              /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z| UTC| GMT|[+-]\d\d:?\d\d)$/.test(value) ? new Date(value) : value);
            try {
              const plan = await h.db.$transaction(async tx => {
                await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
                await tx.$executeRaw`SET LOCAL statement_timeout='10000ms'`;
                return tx.$queryRawUnsafe("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql.query, ...values);
              }, { maxWait: 2000, timeout: 20000 });
              plans.push({ size, mode, variant, index, analyzed: true, plan });
            } catch (error) {
              const failure = h.failure(error);
              if (failure.sqlState !== "57014" && failure.prismaCode !== "P2028") throw error;
              const estimatedPlan = await h.db.$transaction(async tx => {
                await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
                await tx.$executeRaw`SET LOCAL statement_timeout='10000ms'`;
                return tx.$queryRawUnsafe("EXPLAIN (FORMAT JSON) " + sql.query, ...values);
              }, { maxWait: 2000, timeout: 20000 });
              plans.push({ size, mode, variant, index, analyzed: false, ...failure, estimatedPlan });
            }
            save();
          }
        }
      }
      console.log(JSON.stringify({ event: "ANALYTICS_BENCHMARK_SIZE_RECORDED", size, samples: samples.filter(s => s.size === size).length }));
    }
  } finally { await h.close(); }
}
main().catch(error => { console.error(JSON.stringify({ event: "ANALYTICS_BENCHMARK_FAILED", errorClass: error?.name,
  prismaCode: error?.code, sqlState: typeof error?.meta?.code === "string" && /^[0-9A-Z]{5}$/.test(error.meta.code) ? error.meta.code : null }));process.exitCode = 1; });
