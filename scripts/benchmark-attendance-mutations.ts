import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { compactHarness } from "./attendance-compact-test-support";

assert.equal(process.env.QEVORA_COMPACT_BENCHMARK, "synthetic-only");
const output = resolve(process.env.QEVORA_COMPACT_BENCHMARK_OUTPUT ?? "");
const withinTemp = relative(resolve(tmpdir()), output);assert(withinTemp && !withinTemp.startsWith("..") && !isAbsolute(withinTemp));
async function main() {
const h = await compactHarness();
const samples: Array<{ size: number; operation: string; compact: boolean; httpStatus: number; metrics: Record<string, number>;
  projection: Record<string, number>; sync: Record<string, number> }> = [];
try {
  for (const size of [100, 1000, 5000, 10000, 50000]) {
    const f = await h.fixture(size);
    for (let sample = -1; sample < 5; sample++) {
      // Isolate quota per synthetic actor without changing/clearing limiter state or limits.
      const actor = await h.db.user.create({ data: { companyId: f.company.id, role: "ADMIN", name: "Synthetic benchmark", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      const context = { ...f, actor }, textIntent = randomUUID(), mediaIntent = randomUUID();
      assert((await h.call("text", context, { intentId: textIntent, body: "Synthetic reconciliation seed" })).response.ok);
      assert((await h.call("media", context, h.media(mediaIntent))).response.ok);
      for (const operation of ["text_send", "text_reconcile", "media_send", "media_reconcile", "tags", "transfer", "status"]) {
        // Alternate execution order to reduce cache/order bias; both modes use the same persisted fixture.
        for (const compact of sample % 2 === 0 ? [true, false] : [false, true]) {
          globalThis.gc?.();
          const result = operation === "text_send" ? await h.call("text", context, { intentId: randomUUID(), body: "Synthetic benchmark text" }, compact) :
            operation === "text_reconcile" ? await h.call("text", context, { intentId: textIntent, reconcileOnly: true }, compact) :
            operation === "media_send" ? await h.call("media", context, h.media(), compact) :
            operation === "media_reconcile" ? await h.call("media", context, h.media(mediaIntent, true), compact) :
            operation === "tags" ? await h.call("tags", context, { tagIds: [f.tag.id] }, compact) :
            operation === "transfer" ? await h.call("transfer", context, { userId: f.other.id }, compact) :
            await h.call("status", context, { status: "PENDING" }, compact);
          if (compact) { assert(result.response.ok, JSON.stringify({ operation, status: result.response.status, body: result.body }));assert.equal(result.metrics.hydrated, 0);assert(result.metrics.bytes < 12000); }
          else if (result.response.ok) assert(result.metrics.hydrated >= size);
          else assert(result.response.status >= 500, "record legacy projection failures, never hide quota/access errors");
          if (sample >= 0) {
            const projection = await h.projection(context, compact), sync = await h.sync(context);
            assert.equal(projection.hydrated === 0, compact);assert(sync.hydrated <= 50);
            samples.push({ size, operation, compact, httpStatus: result.response.status, metrics: result.metrics, projection, sync });
            writeFileSync(output, JSON.stringify({ samples, note: "Synthetic only; five samples after one warm-up. P95 is maximum observed. HTTP total includes real route mutation/projection/serialization; projection-only and bounded sync measured separately. Heap delta excludes JSON parsing, is observational and GC-sensitive. Same fixture grows by a bounded number of synthetic sent messages during sampling." }, null, 2));
          }
        }
      }
    }
    console.log(JSON.stringify({ event: "COMPACT_BENCHMARK_SIZE_PASS", size, samples: samples.filter(s => s.size === size).length }));
  }
} finally { await h.close(); }
}
main().catch(error => { console.error(error);process.exitCode = 1; });
