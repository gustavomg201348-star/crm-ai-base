import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

type Element = { type: unknown; props: Record<string, unknown> };
const code = ts.transpileModule(readFileSync("src/app/components/integrations/OpenCreditPassiveInboundSettings.tsx", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
function fixture(options: { denied?: boolean; conflict?: boolean; confirm?: boolean } = {}) {
  let cursor = 0;
  const integration = { id: "synthetic-integration", updatedAt: new Date(1).toISOString(), passiveInboundEnabled: true };
  const slots: unknown[] = [], effects: Array<() => void> = [], calls: { method: string; body?: object }[] = [], changes: object[] = [], confirmations: string[] = [];
  const react = {
    useState(initial: unknown) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (v: unknown) => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; },
    useEffect(effect: () => void, deps: unknown[]) { const i = cursor++; if (!(i in slots) || JSON.stringify(slots[i]) !== JSON.stringify(deps)) { slots[i] = deps; effects.push(effect); } },
  };
  const exports = {} as { OpenCreditPassiveInboundSettings(props: object): Element };
  runInNewContext(code, { exports, AbortController, window: { confirm: (message: string) => { confirmations.push(message); return options.confirm !== false; } },
    require(name: string) { if (name === "react") return react; assert.equal(name, "react/jsx-runtime"); return { jsx: (type: unknown, props: object) => ({ type, props }), jsxs: (type: unknown, props: object) => ({ type, props }) }; },
    fetch: async (url: string, init: { method?: string; body?: string; cache: string }) => {
      assert.equal(url, "/api/integrations/opencredit/synthetic-integration"); assert.equal(init.cache, "no-store");
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method: init.method ?? "GET", ...(body ? { body } : {}) });
      if (options.denied || init.method === "PATCH" && options.conflict) return { ok: false };
      if (body) { integration.passiveInboundEnabled = body.passiveInboundEnabled; integration.updatedAt = new Date(2).toISOString(); }
      return { ok: true, json: async () => ({ integration: { ...integration }, sessions: { items: [{ id: "technical-session", conversationId: "technical-conversation", state: "PENDING", deadlineAt: new Date(100).toISOString() }], hasMore: false } }) };
    },
  });
  const render = () => { cursor = 0; const tree = exports.OpenCreditPassiveInboundSettings({ integration, onChanged: (v: object) => changes.push(v) }); effects.splice(0).forEach(effect => effect()); return tree; };
  const nodes = (v: unknown): Element[] => !v || typeof v !== "object" ? [] : Array.isArray(v) ? v.flatMap(nodes) : [v as Element, ...nodes((v as Element).props?.children)];
  const text = (v: unknown): string => v == null || typeof v === "boolean" ? "" : Array.isArray(v) ? v.map(text).join("") : typeof v === "object" ? text((v as Element).props?.children) : String(v);
  return { render, text, calls, changes, confirmations, flush: async () => { await new Promise(r => setImmediate(r)); },
    button: (tree: Element, label: string) => nodes(tree).find(n => n.type === "button" && text(n).includes(label))! };
}

test("passive UI requires impact read, shows technical sessions, confirms consequences and writes only its gate plus revision", async () => {
  const f = fixture(); let tree = f.render();
  assert.equal(f.button(tree, "Desativar recebimento").props.disabled, true);
  await f.flush(); tree = f.render();
  assert(f.text(tree).includes("technical-conversation")); assert(f.text(tree).includes("simulador comercial direto"));
  (f.button(tree, "Desativar recebimento").props.onClick as () => void)(); await f.flush();
  assert.deepEqual(f.calls[1], { method: "PATCH", body: { passiveInboundEnabled: false, expectedUpdatedAt: new Date(1).toISOString() } });
  assert.equal(f.changes.length, 1);
  assert.match(f.confirmations[0], /HTTP 403/); assert.match(f.confirmations[0], /Sessões financeiras/);
  f.render(); await f.flush(); tree = f.render(); assert(f.text(tree).includes("Desabilitada"));
});

test("denied read disables mutation, cancelled confirmation never writes, failed write requires explicit reconciliation", async () => {
  const denied = fixture({ denied: true }); denied.render(); await denied.flush();
  assert.equal(denied.button(denied.render(), "Desativar recebimento").props.disabled, true);
  assert.deepEqual(denied.calls.map(c => c.method), ["GET"]);
  const cancelled = fixture({ confirm: false }); cancelled.render(); await cancelled.flush();
  (cancelled.button(cancelled.render(), "Desativar recebimento").props.onClick as () => void)(); await cancelled.flush();
  assert.deepEqual(cancelled.calls.map(c => c.method), ["GET"]);
  const conflict = fixture({ conflict: true }); conflict.render(); await conflict.flush();
  (conflict.button(conflict.render(), "Desativar recebimento").props.onClick as () => void)(); await conflict.flush();
  const tree = conflict.render(); assert.equal(conflict.button(tree, "Desativar recebimento").props.disabled, true);
  assert.equal(conflict.changes.length, 0); assert.match(conflict.text(tree), /Recarregue para reconciliar/);
  assert.deepEqual(conflict.calls.map(c => c.method), ["GET", "PATCH"]);
});
