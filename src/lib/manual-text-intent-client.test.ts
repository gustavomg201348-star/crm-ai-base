import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ManualTextIntentController } from "./manual-text-intent-client";

function fixture(namespace = "synthetic-company:synthetic-user", values = new Map<string, string>()) {
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  return { values, controller: new ManualTextIntentController(namespace, () => storage, randomUUID), storage };
}
test("double click is synchronously coalesced before React state updates", async () => {
  const { controller } = fixture(); let release!: () => void, calls = 0;
  const gate = new Promise<void>(done => { release = done; });
  const first = controller.run("c", async () => { calls++; await gate; return true; });
  const second = controller.run("c", async () => { calls++; return true; });
  assert.equal(first, second); await Promise.resolve(); assert.equal(calls, 1); release(); await first;
});
test("uncertain outcomes and browser reload preserve the same intention, storing only an opaque ID", async () => {
  const f = fixture(); let initial = "";
  await f.controller.run("c", async id => { initial = id; return false; });
  const reopened = fixture("synthetic-company:synthetic-user", f.values).controller;
  await reopened.run("c", async id => { assert.equal(id, initial); return true; });
  assert.equal(Array.from(f.values.values())[0], initial); assert.match(initial, /^[a-f0-9-]{36}$/);
});
test("two deliberate sends, including identical text, receive distinct intent IDs", async () => {
  const f = fixture(); const ids: string[] = [];
  await f.controller.run("c", async id => { ids.push(id); f.controller.complete("c"); return true; });
  await f.controller.run("c", async id => { ids.push(id); return true; }); assert.notEqual(ids[0], ids[1]);
});
test("failure releases only the in-flight latch, retaining the intention", async () => {
  const { controller } = fixture(); await assert.rejects(controller.run("c", async () => { throw Error("synthetic"); }));
  const original = controller.peek("c"); await controller.run("c", async id => { assert.equal(id, original); return false; });
});
test("changing tenant or operator cannot reuse the pending browser reference", async () => {
  const first = fixture(); await first.controller.run("c", async () => false);
  assert.equal(fixture("other-company:synthetic-user", first.values).controller.peek("c"), null);
  assert.equal(fixture("synthetic-company:other-user", first.values).controller.peek("c"), null);
});
test("explicit replacement never dispatches, and is blocked while a request is in flight", async () => {
  const { controller } = fixture(); let release!: () => void;
  const gate = new Promise<void>(done => { release = done; }); const pending = controller.run("c", async () => { await gate; return false; });
  assert.throws(() => controller.abandon("c")); release(); await pending;
  const old = controller.peek("c"); controller.abandon("c"); assert.equal(controller.peek("c"), null);
  await controller.run("c", async id => { assert.notEqual(id, old); return true; });
});
test("storage failure fails closed before work and cannot silently generate a replacement intention", async () => {
  const controller = new ManualTextIntentController("synthetic", () => { throw Error("blocked storage"); }); let calls = 0;
  await assert.rejects(controller.run("c", async () => { calls++; return true; })); assert.equal(calls, 0);
});
test("UI keeps an explicit non-sending reconciliation action and a confirmation for a new intention", () => {
  const source = readFileSync("src/app/page.tsx", "utf8");
  assert.match(source, /Verificar envio sem reenviar/); assert.match(source, /reconcileOnly: true/);
  assert.match(source, /window\.confirm\("A mensagem anterior pode ter sido aceita/);
  assert.match(source, /textIntents\.run\(conversationId/); assert.match(source, /textIntents\.complete\(conversationId\)/);
});
