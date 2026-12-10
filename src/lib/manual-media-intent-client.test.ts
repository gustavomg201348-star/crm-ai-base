import assert from "node:assert/strict";
import test from "node:test";
import { createManualMediaIntentController } from "./manual-media-intent-client";
import { ManualTextIntentController } from "./manual-text-intent-client";

function storage() { const map = new Map<string, string>(); return { map,
  getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); },
  removeItem: (key: string) => { map.delete(key); } }; }
test("media reuses single-flight, retains uncertain IDs on reload, and never persists file/caption values", async () => {
  const store = storage(), c = createManualMediaIntentController("tenant:actor", () => store, () => "opaque-id");
  let done!: (value: boolean) => void, sends = 0;
  const first = c.run("conversation", async () => { sends++; return new Promise<boolean>(resolve => { done = resolve; }); });
  const second = c.run("conversation", async () => { sends++; return true; });
  assert.equal(first, second);await Promise.resolve();assert.equal(sends, 1);
  assert.throws(() => c.abandon("conversation"));done(false);assert.equal(await first, false);
  assert.equal(c.peek("conversation"), "opaque-id");
  const reload = createManualMediaIntentController("tenant:actor", () => store);
  assert.equal(reload.peek("conversation"), "opaque-id");
  assert.deepEqual(Array.from(store.map.values()), ["opaque-id"]);
});
test("text, media, companies, operators and conversations have separate intent namespaces", async () => {
  const store = storage(), text = new ManualTextIntentController("a:u", () => store, () => "text");
  const media = createManualMediaIntentController("a:u", () => store, () => "media");
  await text.run("c", async () => false);await media.run("c", async () => false);
  assert.equal(text.peek("c"), "text");assert.equal(media.peek("c"), "media");
  assert.equal(media.peek("other"), null);assert.equal(createManualMediaIntentController("b:u", () => store).peek("c"), null);
  assert.equal(createManualMediaIntentController("a:v", () => store).peek("c"), null);
  assert(store.map.has("qevora:manual-text:a:u:c"));assert(store.map.has("qevora:manual-media:a:u:c"));
});
test("new identical media requires a new explicit intent after an uncertain result; a completed intent can be replaced", async () => {
  const store = storage();let sequence = 0;
  const c = createManualMediaIntentController("a:u", () => store, () => String(++sequence));
  await c.run("c", async () => false);await c.run("c", async id => { assert.equal(id, "1");return false; });
  c.abandon("c");await c.run("c", async id => { assert.equal(id, "2");return true; });c.complete("c");
  await c.run("c", async id => { assert.equal(id, "3");return true; });
});
test("storage failure fails closed before any media request", async () => {
  let calls = 0;const c = createManualMediaIntentController("a:u", () => { throw Error("synthetic storage failure"); });
  await assert.rejects(c.run("c", async () => { calls++;return true; }));assert.equal(calls, 0);
});
