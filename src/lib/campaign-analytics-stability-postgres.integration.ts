import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";
import { analyticsEquivalenceCases, analyticsGoldenDigest, analyticsHarness } from "../../scripts/campaign-analytics-test-support";

test("analytics equivalence, bounded projections, snapshot and repeated PostgreSQL volume", async t => {
  const h = await analyticsHarness();
  try {
    const f = await h.fixture(100);
    await t.test("108 complete legacy results agree, including filters, timestamps, array order and export", async () => {
      const golden = JSON.parse(readFileSync("src/lib/fixtures/campaign-analytics-golden.json", "utf8")) as {
        base: string; cases: Array<{ name: string; mode: "dashboard" | "export"; digest: string }>
      };
      assert.equal(golden.base, "25064aeb2057dd114c07604ebc20d6a76f618614");assert.equal(golden.cases.length, 108);
      for (const c of analyticsEquivalenceCases(f)) for (const mode of ["dashboard", "export"] as const) {
        const expected = golden.cases.find(g => g.name === c.name && g.mode === mode);assert(expected);
        const actual = await h.campaignAnalytics(h.db, f.company.id, h.filters(c.query), mode, "postgresql");
        assert.equal(analyticsGoldenDigest(actual, f), expected.digest, c.name + "/" + mode);
      }
    });
    await t.test("one shared graph and bounded rows, not six scans or ORM cohort hydration", async () => {
      const result = await h.measured(() => h.campaignAnalytics(h.db, f.company.id, h.filters(), "dashboard", "postgresql"));
      assert(result.metrics.ok);assert(result.data);
      assert.equal(result.sql.filter(q => q.query.trimStart().startsWith("WITH base")).length, 1);
      assert(result.sql.some(q => q.query.includes("REPEATABLE READ, READ ONLY")));
      assert(result.sql.some(q => q.query.includes("statement_timeout='10000ms'")));
      assert(result.metrics.transactionMs < 20000);assert(result.metrics.bytes < 100000);
      const dashboard = result.data as Awaited<ReturnType<typeof h.campaignAnalytics>>;
      assert((dashboard.logs?.length ?? 0) <= 50);assert((dashboard.buttons?.length ?? 0) <= 50);
      assert((dashboard.campaigns?.length ?? 0) <= 50);assert((dashboard.interactions?.length ?? 0) <= 20);
    });
    await t.test("window consistency equals COUNT DISTINCT, including mixed/null digests and conflicts", async () => {
      const rows = await h.db.$queryRaw<Array<{ id: string; old: boolean; current: boolean | null }>>(Prisma.sql`
        WITH candidates(part,id,recipient,kind,option,title,digest) AS (VALUES
          (1,'a','r','TEXT',NULL::text,NULL::text,'digest'::text),(1,'b','r','TEXT','','','digest'),
          (2,'a','r','TEXT','','',NULL),(2,'b','r','TEXT','','',NULL),
          (3,'a','r','TEXT','','',NULL),(3,'b','r','TEXT','','','digest'),
          (4,'a','r','TEXT','','','digest'),(4,'b','other','TEXT','','','digest'),
          (5,'a','r','TEXT','','','digest'),(5,'b','r','TEMPLATE_BUTTON','','','digest'),
          (6,'a','r','TEXT','a','','digest'),(6,'b','r','TEXT','b','','digest'),
          (7,'a','r','TEXT','','a','digest'),(7,'b','r','TEXT','','b','digest'),
          (8,'a','r','TEXT','','','first'),(8,'b','r','TEXT','','','second')),
        old AS (SELECT part,COUNT(DISTINCT recipient)=1 AND COUNT(DISTINCT kind)=1 AND COUNT(DISTINCT COALESCE(option,''))=1
          AND COUNT(DISTINCT COALESCE(title,''))=1 AND COUNT(DISTINCT digest)=1 AS valid FROM candidates GROUP BY part),
        current AS (SELECT part,id,MIN(recipient) OVER w=MAX(recipient) OVER w AND MIN(kind) OVER w=MAX(kind) OVER w
          AND MIN(COALESCE(option,'')) OVER w=MAX(COALESCE(option,'')) OVER w
          AND MIN(COALESCE(title,'')) OVER w=MAX(COALESCE(title,'')) OVER w
          AND MIN(digest) OVER w=MAX(digest) OVER w AS valid FROM candidates WINDOW w AS (PARTITION BY part))
        SELECT c.part::text||c.id AS id,o.valid AS old,c.valid AS current FROM current c JOIN old o ON o.part=c.part ORDER BY c.part,c.id`);
      assert.equal(rows.length, 16);for (const row of rows) assert.equal(Boolean(row.current), row.old, row.id);
    });
    await t.test("a real update between graph and selectors cannot split the repeatable-read snapshot", async () => {
      const isolated = await h.fixture(4, false);
      let reached!: () => void, release!: () => void;
      const ready = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
      let armed = true;
      h.db.$use(async (params, next) => { const result = await next(params);
        if (armed && params.action === "queryRaw") {armed = false;reached();await gate;}return result; });
      const reading = h.campaignAnalytics(h.db, isolated.company.id, h.filters(), "dashboard", "postgresql");
      try {
        await Promise.race([ready, reading.then(() => { throw Error("SNAPSHOT_BARRIER_NOT_REACHED"); })]);
        await h.peer.message.update({ where: { id: isolated.prefix + "-source-1" }, data: { readAt: new Date(h.now.getTime() - 1000) } });
        await h.peer.campaignRecipient.update({ where: { id: isolated.prefix + "-recipient-2" }, data: { status: "FAILED", failedAt: new Date(h.now.getTime() - 1000) } });
        await h.peer.campaign.create({ data: { companyId: isolated.company.id, channelId: isolated.channels[0].id,
          name: "Synthetic campaign created during read", message: "Synthetic", messageType: "TEMPLATE", templateName: "synthetic_later" } });
      } finally { armed = false;release(); }
      const previous = await reading;
      assert.equal(previous.metrics?.read, 2);assert.equal(previous.metrics?.failed, 0);assert.equal(previous.options?.campaigns.length, 1);
      const current = await h.campaignAnalytics(h.db, isolated.company.id, h.filters(), "dashboard", "postgresql");
      assert.equal(current.metrics?.read, 3);assert.equal(current.metrics?.failed, 1);assert.equal(current.options?.campaigns.length, 2);
    });
    await t.test("latest button ignores later text, preserves null titles and uses the original timestamp/id ordering", async () => {
      const rows = await h.db.$queryRaw<Array<{ recipient: string; old: string | null; current: string | null }>>(Prisma.sql`
        WITH recipients(id) AS (VALUES ('first'),('second'),('empty')),
        events(recipient,id,kind,title,at) AS (VALUES
          ('first','1','TEMPLATE_BUTTON','Earlier'::text,1),('first','2','TEMPLATE_BUTTON',NULL,2),('first','3','TEXT','Must not win',3),
          ('second','1','TEMPLATE_BUTTON','First',1),('second','2','TEMPLATE_BUTTON','Second',1),('second','3','TEXT','Must not win',99)),
        input AS (SELECT id AS recipient,NULL AS id,NULL AS kind,NULL AS title,NULL AS at FROM recipients UNION ALL SELECT * FROM events),
        enriched AS (SELECT *,FIRST_VALUE(CASE WHEN kind='TEMPLATE_BUTTON' THEN title ELSE NULL END)
          OVER (PARTITION BY recipient ORDER BY CASE WHEN kind='TEMPLATE_BUTTON' THEN 1 ELSE 0 END DESC,at DESC,id DESC) AS latest FROM input)
        SELECT r.id AS recipient,(SELECT title FROM events e WHERE e.recipient=r.id AND kind='TEMPLATE_BUTTON' ORDER BY at DESC,id DESC LIMIT 1) AS old,
          (SELECT latest FROM enriched e WHERE e.recipient=r.id AND e.id IS NULL) AS current FROM recipients r ORDER BY r.id`);
      assert.equal(rows.length, 3);for (const row of rows) assert.equal(row.current, row.old, row.recipient);
      assert.equal(rows.find(r => r.recipient === "second")?.current, "Second");
      assert.equal(rows.find(r => r.recipient === "first")?.current, null);
    });
    await t.test("recent interactions never move an old send into a new cohort", async () => {
      const old = await h.fixture(4);
      await h.db.campaign.update({ where: { id: old.campaigns[3].id }, data: { createdAt: new Date("2026-08-01T12:00:00Z") } });
      await h.db.campaignRecipient.update({ where: { id: old.prefix + "-recipient-3" }, data: { sentAt: new Date("2026-09-01T12:00:00Z") } });
      for (const period of ["today", "7d", "30d"]) {
        const data = await h.campaignAnalytics(h.db, old.company.id, h.filters({ period, campaignId: old.campaigns[3].id }), "dashboard", "postgresql");
        assert.equal(data.metrics?.selected, 0);assert.equal(data.metrics?.clickEvents, 0);assert.equal(data.metrics?.textEvents, 0);
      }
    });
    await t.test("concurrent operators and another tenant retain exact independent scopes", async () => {
      const other = await h.fixture(40);
      const results = await Promise.all([f, other, f, other].map(scope => h.campaignAnalytics(h.db, scope.company.id, h.filters(), "dashboard", "postgresql")));
      for (const [i, data] of Array.from(results.entries())) {
        const scope = i % 2 ? other : f;assert.equal(data.metrics?.selected, scope.size);
        assert(data.campaigns?.every(c => scope.campaigns.some(expected => expected.id === c.id)));
      }
      const exports = await Promise.all([f, other].map(scope => h.campaignAnalytics(h.db, scope.company.id, h.filters(), "export", "postgresql")));
      for (const [i, data] of Array.from(exports.entries())) {
        const scope = i ? other : f;assert.equal(data.rows?.length, scope.size);
        assert(data.rows?.every(row => scope.campaigns.some(expected => expected.id === row.campaignId)));
      }
    });
    await t.test("3000-recipient original volume repeats ten times on independent connections within original limits", async () => {
      const volume = await h.fixture(3000, false);
      for (let iteration = 1; iteration <= 10; iteration++) {
        const client = new PrismaClient(), start = performance.now();
        try {
          const data = await h.campaignAnalytics(client, volume.company.id, h.filters(), "dashboard", "postgresql");
          const elapsedMs = performance.now() - start;
          assert.equal(data.metrics?.selected, 3000);assert.equal(data.metrics?.sent, 3000);assert.equal(data.metrics?.read, 1000);
          assert.equal(data.logs?.length, 50);assert(data.pagination?.hasMore);assert(elapsedMs < 18000);
          console.info(JSON.stringify({ event: "campaign_analytics_3000_regression", iteration, elapsedMs }));
        } finally { await client.$disconnect(); }
      }
    });
    await t.test("export still rejects more than 10000 rows instead of returning a partial CSV", async () => {
      const volume = await h.fixture(10004, false);
      await assert.rejects(h.campaignAnalytics(h.db, volume.company.id, h.filters(), "export", "postgresql"), { message: "EXPORT_LIMIT" });
    });
  } finally { await h.close(); }
});
