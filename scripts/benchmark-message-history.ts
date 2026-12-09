// Opt-in synthetic benchmark. Never targets a CRM database or contacts a provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Prisma, PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { conversationInclude, mapConversation } from "../src/lib/conversations";
import { getMessageHistory, historyPageQuery } from "../src/lib/message-history.service";

const url = new URL(process.env.DATABASE_URL ?? "file:invalid");
assert.equal(process.env.MESSAGE_HISTORY_BENCHMARK, "1");
assert.equal(url.protocol, "postgresql:"); assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_history_benchmark"); assert.equal(url.search, "?schema=public");
assert.equal(url.username, "qevora_ci"); assert.equal(url.password, "qevora_ci_password");
assert(["55432", "5432"].includes(url.port));
if (url.port === "5432") { assert.equal(process.env.CI, "true"); assert.equal(process.env.GITHUB_ACTIONS, "true"); }
assert.equal(typeof global.gc, "function", "Use --expose-gc for sampled memory deltas");
const db = new PrismaClient({ log: [{ level: "query", emit: "event" }] });
let queries = 0;
let stage = "fixtures";
db.$on("query", () => { queries++; }); // Count only: never emit SQL/parameters/message contents.
const percentile = (values: number[], p: number) => [...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];
const summary = (values: number[]) => ({ median: percentile(values,0.5), p95: percentile(values,0.95) });
type Sample = { ms: number; bytes: number; queries: number; heapDeltaBytes: number; rssDeltaBytes: number };
async function measure(operation: () => Promise<unknown>): Promise<Sample> {
  global.gc!(); const memory = process.memoryUsage(), initialQueries = queries, start = performance.now();
  const result = await operation(), json = JSON.stringify(result);
  const ms = performance.now()-start, bytes = Buffer.byteLength(json), after = process.memoryUsage();
  return { ms, bytes, queries: queries-initialQueries, heapDeltaBytes: after.heapUsed-memory.heapUsed, rssDeltaBytes: after.rss-memory.rss };
}
async function main() {
  const company = await db.company.create({ data: { name: "Synthetic benchmark", aiMode: "OFF" } });
  const user = await db.user.create({ data: { companyId:company.id, name:"Synthetic", role:"ADMIN", email:randomUUID()+"@invalid.test", passwordHash:"synthetic" } });
  const channel = await db.channel.create({ data: { companyId:company.id, name:"Synthetic", provider:"meta", type:"whatsapp" } });
  const actor = user as SessionUser, cases = [];
  for (const n of [100,1000,5000,10000,50000]) {
    const contact = await db.contact.create({ data: { companyId:company.id, phone:"SYNTHETIC:"+n, name:"Synthetic" } });
    const c = await db.conversation.create({ data: { contactId:contact.id, channelId:channel.id } }), prefix = randomUUID();
    for (let base=0; base<n; base+=1000) await db.message.createMany({ data:Array.from({length:Math.min(1000,n-base)},(_,offset)=>{
      const i=base+offset; return { id:prefix+":"+String(i).padStart(6,"0"), conversationId:c.id, direction:i%2?"outbound":"inbound",
        body:"SYNTHETIC BENCHMARK "+"x".repeat(180), createdAt:new Date(1700000000000+Math.floor(i/10)*1000),
        status:i%3?"read":"sent", senderType:i%2?"agent":"customer" };
    }) });
    cases.push({n,id:c.id});
  }
  stage = "vacuum";
  await db.$executeRawUnsafe('VACUUM (ANALYZE) "Message"'); // Dedicated disposable database only.
  const results = [];
  for (const {n,id} of cases) {
    stage = "measure_"+n;
    const legacy = async () => ({conversation:mapConversation(await db.conversation.findFirstOrThrow({where:{id,contact:{companyId:company.id}},include:conversationInclude}))});
    const paginated = () => getMessageHistory(db,actor,id,new URLSearchParams());
    const modes = {legacy:[] as Sample[],paginated:[] as Sample[]};
    for (let run=0; run<22; run++) { // Two warmups, twenty measured, alternating first runner.
      for (const mode of run%2 ? ["paginated","legacy"] as const : ["legacy","paginated"] as const) {
        const sample = await measure(mode==="legacy"?legacy:paginated); if(run>=2)modes[mode].push(sample);
      }
    }
    stage = "plans_"+n;
    const head = await db.message.findFirstOrThrow({where:{conversationId:id},orderBy:[{createdAt:"desc"},{id:"desc"}],select:{id:true,createdAt:true}});
    const position = {id:head.id,at:head.createdAt.toISOString()}, query = historyPageQuery(id,position,null,false,50);
    const pagePlan = await db.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
    const countPlan = await db.$queryRaw`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*) FROM "Message" WHERE "conversationId"=${id} AND ("createdAt",id) <= (CAST(${position.at.slice(0,-1)} AS timestamp),${position.id})`;
    const baselinePlan = await db.$queryRaw`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM "Message" WHERE "conversationId"=${id} ORDER BY "createdAt" ASC`;
    results.push({n,legacy:{latencyMs:summary(modes.legacy.map(s=>s.ms)),bytes:modes.legacy[0].bytes,queries:summary(modes.legacy.map(s=>s.queries)),
      messagesHydrated:n,heapDeltaBytes:summary(modes.legacy.map(s=>s.heapDeltaBytes)),rssDeltaBytes:summary(modes.legacy.map(s=>s.rssDeltaBytes))},
    paginated:{latencyMs:summary(modes.paginated.map(s=>s.ms)),bytes:modes.paginated[0].bytes,queries:summary(modes.paginated.map(s=>s.queries)),
      messagesHydrated:50,keyRowsAtMost:51,countRangeRows:n,heapDeltaBytes:summary(modes.paginated.map(s=>s.heapDeltaBytes)),rssDeltaBytes:summary(modes.paginated.map(s=>s.rssDeltaBytes))},
    plans:{page:pagePlan,count:countPlan,baseline:baselinePlan}});
    console.error(JSON.stringify({event:"SYNTHETIC_HISTORY_BENCHMARK_CASE_COMPLETE",n}));
  }
  console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,repetitions:20,warmups:2,
    timing:"in-process Prisma + DTO + JSON serialization; excludes auth and HTTP/network",
    memory:"sampled heap/RSS delta after GC, not peak, same process; RSS allocator retention can produce zero/negative deltas",
    dataset:"synthetic text, 10 messages per timestamp, no quoted replies; quote hydration adds at most one batched query and 100 rows",
    tableRows:await db.message.count(),results},null,2));
}
main().catch(error=>{console.error(JSON.stringify({event:"SYNTHETIC_HISTORY_BENCHMARK_FAILED",stage,
  code:error instanceof Prisma.PrismaClientKnownRequestError?error.code:"INTERNAL"}));process.exitCode=1;}).finally(()=>db.$disconnect());
