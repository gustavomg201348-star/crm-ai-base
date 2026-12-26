// Synthetic, opt-in benchmark; never use a production database or call a provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { Prisma, PrismaClient, type Conversation } from "@prisma/client";
import { getMessageHistory, historyPageQuery } from "../src/lib/message-history.service";
import type { SessionUser } from "../src/lib/auth";

const url = new URL(process.env.DATABASE_URL ?? "file:invalid");
assert.equal(process.env.MESSAGE_HISTORY_BENCHMARK, "1");
assert.equal(url.protocol, "postgresql:"); assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.port, "55432"); assert.equal(url.pathname, "/qevora_history_benchmark");
assert.equal(url.username, "qevora_ci"); assert.equal(url.password, "qevora_ci_password");
assert.equal(url.search, "?schema=public"); assert.equal(typeof global.gc, "function");
const source = execFileSync("git", ["show", "origin/main:src/lib/message-history.service.ts"], { encoding: "utf8" });
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const baseline = { exports: {} as { getMessageHistory: typeof getMessageHistory } };
new Function("require", "module", "exports", compiled)(createRequire(process.cwd() + "/src/lib/message-history.service.ts"), baseline, baseline.exports);
const db = new PrismaClient({ log: [{ level: "query", emit: "event" }] });
let queryCount = 0; db.$on("query", () => { queryCount++; });
async function measure(operation: () => Promise<unknown>) {
  global.gc!(); const before = process.memoryUsage(), q = queryCount, start = performance.now();
  const result = await operation(), bytes = Buffer.byteLength(JSON.stringify(result)), ms = performance.now() - start, after = process.memoryUsage();
  return { result, ms: Number(ms.toFixed(2)), bytes, queries: queryCount - q, heapDelta: after.heapUsed - before.heapUsed, rssDelta: after.rss - before.rss };
}
function summary(samples: Awaited<ReturnType<typeof measure>>[]) {
  const median = (values: number[]) => values.sort((a,b) => a-b)[Math.floor(values.length/2)];
  return { ms: median(samples.map(x=>x.ms)), bytes: samples[0].bytes, queries: samples[0].queries,
    heapDelta: median(samples.map(x=>x.heapDelta)), rssDelta: median(samples.map(x=>x.rssDelta)) };
}
async function main() {
  const company = await db.company.create({ data: { name: "Synthetic", aiMode: "OFF" } });
  const user = await db.user.create({ data: { companyId: company.id, name: "Synthetic", role: "ADMIN", email: randomUUID()+"@invalid.test", passwordHash: "synthetic" } });
  const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider: "meta", type: "whatsapp" } });
  const cases = [];
  for (const count of [1000, 10000, 50000]) {
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "SYNTHETIC:"+count } });
    const segments: Conversation[] = [];
    for (let i=0;i<4;i++) segments.push(await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id,
      status: i===3 ? "OPEN" : "RESOLVED", createdAt: new Date(1600000000000+i*86400000) } }));
    const prefix = randomUUID();
    for (let start=0;start<count;start+=1000) await db.message.createMany({ data: Array.from({ length: Math.min(1000,count-start) },(_,offset)=>{
      const i=start+offset, segment=Math.min(3,Math.floor(i*4/count)); return { id: prefix+":"+String(i).padStart(6,"0"),
        conversationId: segments[segment].id, direction: i%2 ? "outbound" : "inbound", body: "SYNTHETIC "+"x".repeat(120),
        createdAt: new Date(1600000000000+segment*86400000+(i%Math.ceil(count/4))*1000), senderType: i%2 ? "agent" : "customer" };
    }) });
    cases.push({ count, contact, segments });
  }
  await db.$executeRawUnsafe('VACUUM (ANALYZE) "Message"');
  const results = [];
  for (const { count, contact, segments } of cases) {
    const current = segments[3], actor = user as SessionUser;
    const modes = { main: baseline.exports.getMessageHistory, branch: getMessageHistory };
    const timings: Record<string, unknown> = {};
    for (const [name, fn] of Object.entries(modes)) {
      const initial = [], older = [], sync = [];
      for (let i=0;i<6;i++) {
        const first = await measure(()=>fn(db,actor,current.id,new URLSearchParams()));
        const page = first.result as Awaited<ReturnType<typeof getMessageHistory>>;
        assert(page.messages.length <= 50 && page.page.nextBeforeCursor && page.page.syncCursor);
        const back = await measure(()=>fn(db,actor,current.id,new URLSearchParams({ before: page.page.nextBeforeCursor! })));
        const forward = await measure(()=>fn(db,actor,current.id,new URLSearchParams({ after: page.page.syncCursor! })));
        if(i) { initial.push(first); older.push(back); sync.push(forward); }
      }
      timings[name] = { initial: summary(initial), older: summary(older), incremental: summary(sync), currentConversationOnly: name === "main" };
    }
    const mainHead = await modes.main(db,actor,current.id,new URLSearchParams());
    const branchHead = await modes.branch(db,actor,current.id,new URLSearchParams());
    assert(mainHead.page.syncCursor && branchHead.page.syncCursor);
    const arrived = await db.message.create({ data: { conversationId: current.id, direction: "inbound", body: "Synthetic incremental arrival",
      createdAt: new Date(1900000000000) } });
    const arrivalMain = await measure(()=>modes.main(db,actor,current.id,new URLSearchParams({ after: mainHead.page.syncCursor! })));
    const arrivalBranch = await measure(()=>modes.branch(db,actor,current.id,new URLSearchParams({ after: branchHead.page.syncCursor! })));
    for (const sample of [arrivalMain, arrivalBranch]) {
      const page = sample.result as Awaited<ReturnType<typeof getMessageHistory>>;
      assert.equal(page.messages.length, 1); assert.equal(page.messages[0].id, arrived.id);
    }
    const incrementalArrival = { main: summary([arrivalMain]), branch: summary([arrivalBranch]), messages: 1 };
    const head = { id: arrived.id, at: arrived.createdAt.toISOString() };
    const scope = { conversationId: current.id, companyId: company.id, contactId: contact.id, channelId: channel.id, currentCreatedAt: current.createdAt, extended: true };
    const pageQuery = historyPageQuery(scope,head,null,false,50);
    const plan = await db.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${pageQuery}`);
    const countPlan = await db.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*) FROM "Message" m WHERE m."conversationId" IN (SELECT c.id FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId" WHERE p."companyId"=${company.id} AND c."contactId"=${contact.id} AND c."channelId"=${channel.id} AND (c.id=${current.id} OR (c.status='RESOLVED' AND c."createdAt"<=${current.createdAt}))) AND (m."createdAt",m.id) <= (CAST(${head.at.slice(0,-1)} AS timestamp),${head.id})`);
    const baselinePlan = await db.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT m.id,m."createdAt" FROM "Message" m WHERE m."conversationId"=${current.id} ORDER BY m."createdAt" DESC,m.id DESC LIMIT 51`);
    results.push({ count, segmentCount: 4, timings, incrementalArrival, plan, countPlan, baselinePlan });
  }
  console.log(JSON.stringify({ baselineSha: execFileSync("git", ["rev-parse", "origin/main"], { encoding:"utf8" }).trim(), samples: 5,
    units: "in-process ms/bytes/query-count; memory is sampled delta after GC, not peak", results }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode=1; }).finally(()=>db.$disconnect());
