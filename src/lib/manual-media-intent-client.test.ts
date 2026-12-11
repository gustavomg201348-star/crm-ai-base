import assert from "node:assert/strict";
import test from "node:test";
import { createManualMediaIntentController, PendingMediaFileError } from "./manual-media-intent-client";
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

test("a different recording needs deliberate new intent; bytes and file names are never persisted", async () => {
  const store = storage();let sequence = 0, calls = 0;
  const c = createManualMediaIntentController("tenant:actor", () => store, () => String(++sequence));
  const a = new File(["synthetic-audio-A"], "recording.webm", { type: "audio/webm" });
  const b = new File(["synthetic-audio-B"], "recording.webm", { type: "audio/webm" });
  const work = async () => { calls++;return false; };
  await c.runFile("c", a, { recordedAudio: true }, work);
  await c.runFile("c", a, { recordedAudio: true }, work);
  await assert.rejects(c.runFile("c", b, { recordedAudio: true }, work), PendingMediaFileError);
  assert.equal(calls, 2);assert.equal(c.peek("c"), "1");
  assert.deepEqual(Array.from(store.map.values()), ["1"]);
  c.abandon("c");await c.runFile("c", b, { recordedAudio: true }, work);
  assert.equal(c.peek("c"), "2");assert.equal(calls, 3);
});

test("two tabs/reload without file evidence require verification or an explicit new intention", async () => {
  const store = storage(), first = createManualMediaIntentController("tenant:actor", () => store, () => "first");
  const file = new File(["synthetic"], "audio.ogg", { type: "audio/ogg" });
  await first.runFile("c", file, { recordedAudio: true }, async () => false);
  const second = createManualMediaIntentController("tenant:actor", () => store, () => "second");let sends = 0;
  await assert.rejects(second.runFile("c", file, { recordedAudio: true }, async () => { sends++;return true; }), PendingMediaFileError);
  await second.run("c", async id => { assert.equal(id, "first");return false; });
  assert.equal(sends, 0);
});
