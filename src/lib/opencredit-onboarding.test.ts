import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import Module from "node:module";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { Prisma, type OpenCreditIntegration, type PrismaClient } from "@prisma/client";
import type { SessionUser } from "./auth";
import { createOpenCreditWebhookSecret, prepareOpenCreditWebhookSecret, resolveOpenCreditWebhookSecret } from "./opencredit-secrets";
import { verifyOpenCreditSignature } from "./opencredit-webhook-contract";
let createOpenCreditIntegrationService: typeof import("./opencredit-integration.service").createOpenCreditIntegrationService;
let mapOpenCreditIntegration: typeof import("./opencredit-integration.service").mapOpenCreditIntegration;
let createOpenCreditManagementHandlers: typeof import("./opencredit-management-handler").createOpenCreditManagementHandlers;
const originalFetch = globalThis.fetch;
before(async () => {
  globalThis.fetch = async () => { throw new Error("REAL_HTTP_FORBIDDEN"); };
  const loader = Module as typeof Module & { _load(s: string, ...args: unknown[]): unknown }, original = loader._load;
  loader._load = (s, ...args) => s === "server-only" ? {} : original.call(loader, s, ...args);
  try {
    ({ createOpenCreditIntegrationService, mapOpenCreditIntegration } = await import("./opencredit-integration.service"));
    ({ createOpenCreditManagementHandlers } = await import("./opencredit-management-handler"));
  } finally { loader._load = original; }
});
after(() => { globalThis.fetch = originalFetch; });

const encryption = { activeKeyId: "v1", keys: { v1: Buffer.alloc(32, 7) } };
const admin: SessionUser = { id: "synthetic-admin", companyId: "synthetic-company-a", name: "Synthetic", email: "admin@example.test", role: "ADMIN" };
function fixture(options: typeof encryption | null = encryption, session: SessionUser | null = admin) {
  const rows: OpenCreditIntegration[] = [];
  const leads: Array<{ companyId: string; integrationId: string; held: boolean }> = [];
  const calls: Array<{ method: string; args: unknown }> = [];
  const sessions: Array<{ id: string; conversationId: string; state: string; deadlineAt: Date }> = [];
  let counter = 0;
  let conflict = false;
  let createError: string | null = null;
  let beforeUpdate: (() => void) | undefined;
  type Args = { where?: Record<string, unknown>; data?: Record<string, unknown>; orderBy?: unknown };
  const matches = (row: OpenCreditIntegration, where: Record<string, unknown> = {}) => Object.entries(where).every(([key, value]) => {
    const actual = row[key as keyof OpenCreditIntegration];
    return actual instanceof Date && value instanceof Date ? actual.getTime() === value.getTime() : actual === value;
  });
  const openCreditIntegration = {
    async findMany(args: Args) { calls.push({ method: "findMany", args }); return rows.filter(row => matches(row, args.where)).map(row => ({ ...row })); },
    async findFirst(args: Args) { calls.push({ method: "findFirst", args }); const row = rows.find(row => matches(row, args.where)); return row ? { ...row } : null; },
    async create(args: Args) {
      if (createError) throw new Error(createError);
      calls.push({ method: "create", args });
      const row = { materializationEnabled: false, ...args.data, id: `integration-${++counter}`, createdAt: new Date(counter), updatedAt: new Date(counter) } as OpenCreditIntegration;
      rows.push(row); return { ...row };
    },
    async update(args: Args) {
      calls.push({ method: "update", args });
      beforeUpdate?.();
      const row = rows.find(row => matches(row, args.where));
      if (conflict || !row) throw new Prisma.PrismaClientKnownRequestError("synthetic conflict", { code: "P2025", clientVersion: "5.22.0" });
      Object.assign(row, args.data, { updatedAt: new Date(++counter) });
      return { ...row };
    }
  };
  const openCreditLead = {
    async updateMany({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) {
      calls.push({ method: "lead.updateMany", args: { where, data } });
      let count = 0;
      for (const lead of leads) {
        if (Object.entries(where).every(([key, value]) => lead[key as keyof typeof lead] === value)) {
          Object.assign(lead, data); count++;
        }
      }
      return { count };
    }
  };
  const db = {
    openCreditIntegration, openCreditLead,
    openCreditAiSimulation: { findMany: async (args: unknown) => { calls.push({ method: "sessions.findMany", args }); return sessions.slice(0, 21); } },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({ openCreditIntegration, openCreditLead })
  } as unknown as Pick<PrismaClient, "$transaction" | "openCreditIntegration" | "openCreditLead" | "openCreditAiSimulation">;
  const service = createOpenCreditIntegrationService(db, options);
  const handlers = createOpenCreditManagementHandlers({ getSession: async () => session, service });
  return { rows, leads, calls, sessions, db, service, handlers, conflict: () => { conflict = true; },
    failCreate: (marker: string) => { createError = marker; },
    onUpdate: (run: () => void) => { beforeUpdate = run; } };
}
function request(method: string, body?: unknown) {
  return new NextRequest("http://localhost/api/integrations/opencredit", {
    method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  });
}
const context = (id: string) => ({ params: Promise.resolve({ id }) });
function assertNoStore(response: Response) { assert.equal(response.headers.get("Cache-Control"), "no-store"); }

test("management rejects legacy activation and pause while materialization owns the integration", async () => {
  const f = fixture();
  const { integration } = await f.service.create(admin.companyId);
  f.rows[0].materializationEnabled = true;
  const before = { ...f.rows[0] };
  f.calls.length = 0;
  for (const input of [{ status: "ACTIVE" }, { status: "PAUSED" }, { enabled: true }]) {
    const response = await f.handlers.PATCH(request("PATCH", input), context(integration.id));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, "CONFLICT");
    assertNoStore(response);
    assert.deepEqual(f.rows[0], before);
  }
  assert.ok(f.calls.every(call => call.method === "findFirst"));
  assert.equal((await f.handlers.PATCH(request("PATCH", { status: "DISABLED" }), context(integration.id))).status, 200);
  assert.equal(f.rows[0].materializationEnabled, true);
});

test("management cannot enable legacy after its read loses a concurrent mode change", async () => {
  const f = fixture();
  const { integration } = await f.service.create(admin.companyId);
  f.onUpdate(() => { f.rows[0].materializationEnabled = true; });
  const response = await f.handlers.PATCH(request("PATCH", { enabled: true }), context(integration.id));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "CONFLICT");
  assert.equal(f.rows[0].enabled, false);
  assert.equal(f.rows[0].materializationEnabled, true);
  assert.ok(!f.calls.some(call => call.method === "lead.updateMany"));
});

test("server secrets use 32 random bytes, hex encoding and distinct CSPRNG samples", () => {
  const samples = Array.from({ length: 100 }, () => createOpenCreditWebhookSecret());
  assert.ok(samples.every(secret => /^[a-f0-9]{64}$/.test(secret) && Buffer.from(secret, "hex").length === 32));
  assert.equal(new Set(samples).size, 100);
});
test("create encrypts at rest, returns secret once, uses session tenant and starts disabled", async () => {
  const f = fixture(); const response = await f.handlers.POST(request("POST", {}));
  assert.equal(response.status, 201); assertNoStore(response);
  const data = await response.json();
  assert.equal(f.rows.length, 1); assert.equal(f.rows[0].companyId, admin.companyId);
  assert.equal(f.rows[0].enabled, false); assert.equal(f.rows[0].paused, false); assert.equal(f.rows[0].passiveInboundEnabled, false);
  assert.equal(data.integration.enabled, false); assert.equal(data.integration.status, "DISABLED");
  assert.ok(f.rows[0].webhookSecret.startsWith("enc:v1:"));
  assert.ok(f.rows[0].webhookSecret !== data.setupSecret);
  assert.ok(resolveOpenCreditWebhookSecret(f.rows[0].webhookSecret, encryption) === data.setupSecret);
});
test("GET is tenant scoped/read only and never returns plaintext or ciphertext", async () => {
  const f = fixture(); const a = await f.service.create(admin.companyId); await f.service.create("synthetic-company-b");
  f.calls.length = 0;
  const response = await f.handlers.GET(request("GET")); assertNoStore(response);
  const text = await response.text(); const data = JSON.parse(text);
  assert.equal(data.integrations.length, 1); assert.equal(data.integrations[0].id, a.integration.id);
  assert.ok(!text.includes(a.setupSecret) && !text.includes("enc:v1:") && !text.includes('"webhookSecret"'));
  assert.deepEqual(f.calls.map(call => call.method), ["findMany"]);
  assert.deepEqual(f.calls[0].args, { where: { companyId: admin.companyId }, orderBy: { createdAt: "desc" } });
});
test("mapper uses an exact whitelist, including legacy dates and secret-presence boolean", async () => {
  const f = fixture(); await f.service.create(admin.companyId);
  assert.deepEqual(Object.keys(mapOpenCreditIntegration(f.rows[0])).sort(),
    ["id", "companyId", "materializationEnabled", "publicWebhookId", "enabled", "status", "createdAt", "updatedAt", "hasWebhookSecret", "webhookPath", "passiveInboundEnabled", "passiveInboundPath"].sort());
  const mapped = mapOpenCreditIntegration({ ...f.rows[0], webhookSecret: "" });
  assert.equal(mapped.hasWebhookSecret, false);
  assert.equal(mapped.webhookPath, `/api/integrations/opencredit/webhooks/${mapped.publicWebhookId}`);
  assert.equal(mapped.passiveInboundPath, `/api/integrations/opencredit/inbound/${mapped.publicWebhookId}`);
  assert.equal(mapped.passiveInboundEnabled, false);
});
test("multiple integrations per company remain independent", async () => {
  const f = fixture(); const a = await f.service.create(admin.companyId); const b = await f.service.create(admin.companyId);
  assert.equal((await f.service.list(admin.companyId)).length, 2);
  assert.ok(a.integration.publicWebhookId !== b.integration.publicWebhookId && a.setupSecret !== b.setupSecret);
});
for (const role of ["AGENT", "SUPERVISOR"] as const) {
  for (const action of ["GET", "IMPACT", "POST", "PATCH", "ROTATE"] as const) {
    test(`${role} cannot perform configuration ${action}`, async () => {
      const f = fixture(encryption, { ...admin, role });
      const response = await f.handlers[action](request(action === "GET" ? "GET" : action === "PATCH" ? "PATCH" : "POST", action === "GET" ? undefined : {}), context("integration-b"));
      assert.equal(response.status, 403); assertNoStore(response); assert.equal(f.calls.length, 0);
    });
  }
}
for (const action of ["GET", "IMPACT", "POST", "PATCH", "ROTATE"] as const) {
  test(`unauthenticated configuration ${action} rejects before DB access`, async () => {
    const f = fixture(encryption, null);
    const response = await f.handlers[action](request(action === "GET" ? "GET" : "POST"), context("integration-b"));
    assert.equal(response.status, 401); assertNoStore(response); assert.equal(f.calls.length, 0);
  });
}
for (const enabled of [true, false]) {
  test(`tenant A cannot set tenant B enabled=${enabled}`, async () => {
    const f = fixture(); const b = await f.service.create("synthetic-company-b"); f.calls.length = 0;
    const before = { ...f.rows[0] };
    const response = await f.handlers.PATCH(request("PATCH", { enabled }), context(b.integration.id));
    assert.equal(response.status, 404); assertNoStore(response); assert.deepEqual(f.rows[0], before);
    assert.deepEqual(f.calls.map(call => call.method), ["findFirst"]);
    assert.deepEqual(f.calls[0].args, { where: { id: b.integration.id, companyId: admin.companyId } });
  });
}
test("tenant A cannot rotate tenant B secret", async () => {
  const f = fixture(); const b = await f.service.create("synthetic-company-b"); f.calls.length = 0;
  const before = { ...f.rows[0] };
  const response = await f.handlers.ROTATE(request("POST", {}), context(b.integration.id));
  assert.equal(response.status, 404); assert.deepEqual(f.rows[0], before);
  assert.deepEqual(f.calls.map(call => call.method), ["findFirst"]);
});
for (const body of [{}, { enabled: "true" }, { status: "UNKNOWN" }, { paused: true }, { enabled: true, companyId: "other" },
  { enabled: true, webhookSecret: "synthetic-secret" }, { enabled: true, publicWebhookId: "other" },
  { enabled: true, createdAt: "other" }, { status: "PAUSED", enabled: true }, { passiveInboundEnabled: true }, [], null]) {
  test(`PATCH rejects non-whitelisted body ${JSON.stringify(Object.keys(body ?? {}))}`, async () => {
    const f = fixture(); const response = await f.handlers.PATCH(request("PATCH", body), context("integration-a"));
    assert.equal(response.status, 400); assert.equal(f.calls.length, 0);
  });
}
for (const action of ["POST", "ROTATE"] as const) {
  test(`${action} rejects client companyId, enabled or secret`, async () => {
    for (const body of [{ companyId: "other" }, { enabled: true }, { setupSecret: "synthetic" }]) {
      const f = fixture(); const response = await f.handlers[action](request("POST", body), context("integration-a"));
      assert.equal(response.status, 400); assert.equal(f.calls.length, 0);
    }
  });
}
test("PATCH only changes enabled and never returns setupSecret", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId);
  for (const enabled of [true, false]) {
    const response = await f.handlers.PATCH(request("PATCH", { enabled }), context(created.integration.id));
    assert.equal(response.status, 200); assertNoStore(response);
    const text = await response.text();
    assert.ok(!text.includes("setupSecret") && !text.includes("webhookSecret") && !text.includes("enc:v1:") && !text.includes(created.setupSecret));
    assert.equal(f.rows[0].enabled, enabled);
    const write = f.calls.filter(call => call.method === "update").at(-1)!.args as { where: { companyId: string }; data: unknown };
    assert.equal(write.where.companyId, admin.companyId); assert.deepEqual(write.data, { enabled, paused: false });
  }
});
test("ACTIVE, PAUSED and DISABLED retain and release only local leads", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId);
  let response = await f.handlers.PATCH(request("PATCH", { status: "PAUSED" }), context(created.integration.id));
  assert.equal(response.status, 200);
  let data = await response.json();
  assert.equal(data.integration.status, "PAUSED");
  assert.equal(f.rows[0].enabled, true); assert.equal(f.rows[0].paused, true);
  f.leads.push(
    { companyId: admin.companyId, integrationId: created.integration.id, held: true },
    { companyId: "synthetic-company-b", integrationId: created.integration.id, held: true }
  );
  response = await f.handlers.PATCH(request("PATCH", { status: "ACTIVE" }), context(created.integration.id));
  assert.equal(response.status, 200);
  data = await response.json();
  assert.equal(data.integration.status, "ACTIVE");
  assert.equal(f.leads[0].held, false);
  assert.equal(f.leads[1].held, true);
  response = await f.handlers.PATCH(request("PATCH", { status: "DISABLED" }), context(created.integration.id));
  assert.equal(response.status, 200);
  data = await response.json();
  assert.equal(data.integration.status, "DISABLED");
  assert.equal(f.rows[0].enabled, false); assert.equal(f.rows[0].paused, false);
});
test("rotation changes encrypted secret and disables atomically; old signature fails and public ID is stable", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId);
  await f.service.setEnabled(admin.companyId, created.integration.id, true);
  f.rows[0].passiveInboundEnabled = true; // Explicit synthetic provisioning, never inferred from legacy status.
  const oldCiphertext = f.rows[0].webhookSecret;
  const response = await f.handlers.ROTATE(request("POST", {}), context(created.integration.id));
  assert.equal(response.status, 200); assertNoStore(response);
  const data = await response.json();
  assert.ok(data.setupSecret !== created.setupSecret && f.rows[0].webhookSecret !== oldCiphertext);
  assert.equal(data.integration.enabled, false); assert.equal(f.rows[0].enabled, false);
  assert.equal(data.integration.passiveInboundEnabled, false); assert.equal(f.rows[0].passiveInboundEnabled, false);
  assert.equal(data.integration.publicWebhookId, created.integration.publicWebhookId);
  const resolved = resolveOpenCreditWebhookSecret(f.rows[0].webhookSecret, encryption);
  assert.ok(resolved === data.setupSecret && resolved !== created.setupSecret);
  const raw = Buffer.from("synthetic payload");
  const signature = (secret: string) => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal(verifyOpenCreditSignature(raw, signature(created.setupSecret), resolved), false);
  assert.equal(verifyOpenCreditSignature(raw, signature(data.setupSecret), resolved), true);
  const write = f.calls.filter(call => call.method === "update").at(-1)!.args as { where: { companyId: string }; data: Record<string, unknown> };
  assert.equal(write.where.companyId, admin.companyId);
  assert.deepEqual(Object.keys(write.data).sort(), ["enabled", "passiveInboundEnabled", "paused", "webhookSecret"]);
  assert.equal(write.data.enabled, false); assert.equal(write.data.paused, false);
});
test("missing encryption fails create and rotation closed without writes", async () => {
  const f = fixture(null);
  await assert.rejects(() => f.service.create(admin.companyId)); assert.equal(f.calls.length, 0);
  f.rows.push({ id: "existing", companyId: admin.companyId, providerScope: null, publicWebhookId: "a".repeat(48), enabled: true, paused: false, passiveInboundEnabled: false,
    materializationEnabled: false,
    webhookSecret: prepareOpenCreditWebhookSecret("synthetic", encryption), createdAt: new Date(), updatedAt: new Date() });
  await assert.rejects(() => f.service.rotate(admin.companyId, "existing"));
  assert.equal(f.rows[0].enabled, true); assert.equal(f.calls.filter(call => call.method === "update").length, 0);
});
test("enable fails closed if the stored encrypted secret cannot be resolved", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId); f.rows[0].webhookSecret = "invalid-envelope";
  await assert.rejects(() => f.service.setEnabled(admin.companyId, created.integration.id, true));
  assert.equal(f.rows[0].enabled, false); assert.equal(f.calls.filter(call => call.method === "update").length, 0);
});
test("concurrent configuration conflict does not retry or return a setupSecret", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId); f.conflict();
  const response = await f.handlers.ROTATE(request("POST", {}), context(created.integration.id));
  assert.equal(response.status, 409); assertNoStore(response);
  assert.ok(!(await response.text()).includes("setupSecret"));
  assert.equal(f.calls.filter(call => call.method === "update").length, 1);
});
test("unexpected DB errors never appear in the public response or safe logs", async () => {
  const f = fixture(); const marker = "synthetic-do-not-log-credential";
  f.failCreate(marker);
  const output: unknown[] = []; const original = console.error;
  console.error = (...args) => { output.push(args); };
  try {
    const response = await f.handlers.POST(request("POST", {})); assert.equal(response.status, 500); assertNoStore(response);
    assert.ok(!(await response.text()).includes(marker)); assert.ok(!JSON.stringify(output).includes(marker));
  } finally { console.error = original; }
});
test("routes use the official session resolver and UI keeps one-time secret only in React state", () => {
  const wiring = readFileSync("src/lib/opencredit-management.ts", "utf8");
  assert.ok(wiring.includes("getSession: getSessionFromRequest"));
  const ui = readFileSync("src/app/components/integrations/OpenCreditSettingsCard.tsx", "utf8");
  assert.ok(ui.includes("setSetup(null)") && ui.includes("window.location.origin"));
  assert.ok(ui.includes("Webhook legado:") && ui.includes("OpenCreditPassiveInboundSettings"));
  assert.ok(ui.includes("row.passiveInboundPath") && ui.includes("Copiar URL legada") && ui.includes("Copiar URL passiva"));
  assert.doesNotMatch(ui, /\{\s*passiveInboundEnabled\s*:/);
  assert.ok(!/localStorage|sessionStorage|document\.cookie|console\./.test(ui));
  for (const path of ["src/app/api/integrations/opencredit/route.ts", "src/app/api/integrations/opencredit/[id]/route.ts",
    "src/app/api/integrations/opencredit/[id]/rotate-secret/route.ts"]) {
    assert.ok(!readFileSync(path, "utf8").includes("export const DELETE"));
  }
});

test("legacy status changes preserve passive enablement in both directions", async () => {
  for (const passiveInboundEnabled of [false, true]) {
    const f = fixture(); const created = await f.service.create(admin.companyId);
    f.rows[0].passiveInboundEnabled = passiveInboundEnabled;
    for (const status of ["ACTIVE", "PAUSED", "DISABLED"] as const) {
      const result = await f.service.setStatus(admin.companyId, created.integration.id, status);
      assert.equal(result.integration.passiveInboundEnabled, passiveInboundEnabled);
      assert.equal(f.rows[0].passiveInboundEnabled, passiveInboundEnabled);
    }
  }
});

test("passive control persists both directions, is idempotent and changes only its flag", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId);
  f.rows[0].providerScope = "synthetic-scope";
  f.rows[0].materializationEnabled = true; // Independent gate: never cascade a change into materialization.
  const original = { ...f.rows[0] };
  for (const passiveInboundEnabled of [true, true, false, false, true]) {
    const before = { ...f.rows[0] }, count = f.calls.filter(c => c.method === "update").length;
    const response = await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled, expectedUpdatedAt: before.updatedAt.toISOString() }), context(created.integration.id));
    assert.equal(response.status, 200); assertNoStore(response);
    const result = await response.json();
    assert.equal(result.integration.passiveInboundEnabled, passiveInboundEnabled);
    assert.deepEqual(f.rows[0], { ...original, passiveInboundEnabled, updatedAt: f.rows[0].updatedAt });
    assert.equal(f.calls.filter(c => c.method === "update").length, count + Number(before.passiveInboundEnabled !== passiveInboundEnabled));
    assert.ok(!JSON.stringify(result).includes(created.setupSecret));
    assert.ok(!JSON.stringify(result).includes(original.webhookSecret));
  }
  const writes = f.calls.filter(c => c.method === "update").map(c => c.args as { where: Record<string, unknown>; data: unknown });
  for (const write of writes) {
    assert.deepEqual(Object.keys(write.data as object), ["passiveInboundEnabled"]);
    for (const key of ["companyId", "providerScope", "materializationEnabled", "enabled", "paused", "webhookSecret", "updatedAt", "passiveInboundEnabled"]) assert.ok(key in write.where);
  }
  assert.equal(f.calls.some(c => c.method === "lead.updateMany"), false);
});

test("passive control rejects stale reads and concurrent gate, scope or secret changes", async () => {
  for (const field of ["enabled", "paused", "materializationEnabled", "providerScope", "webhookSecret", "passiveInboundEnabled", "updatedAt"] as const) {
    const f = fixture(); const created = await f.service.create(admin.companyId); f.rows[0].providerScope = "synthetic-scope";
    f.onUpdate(() => { Object.assign(f.rows[0], { [field]: field === "updatedAt" ? new Date(999) : typeof f.rows[0][field] === "boolean" ? !f.rows[0][field] : "changed" }); });
    const response = await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: true, expectedUpdatedAt: created.integration.updatedAt }), context(created.integration.id));
    assert.equal(response.status, 409, field);
  }
  const f = fixture(); const created = await f.service.create(admin.companyId);
  const response = await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: false, expectedUpdatedAt: new Date(0).toISOString() }), context(created.integration.id));
  assert.equal(response.status, 409); assert.equal(f.calls.some(c => c.method === "update"), false);
});

test("passive enable fails closed for invalid binding or legacy mode; disable works without decrypting", async () => {
  for (const override of [{ providerScope: null }, { providerScope: "INVALID/SCOPE" }, { enabled: true }, { paused: true }, { webhookSecret: "" }]) {
    const f = fixture(); const created = await f.service.create(admin.companyId);
    Object.assign(f.rows[0], { providerScope: "synthetic-scope" }, override);
    assert.equal((await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: true, expectedUpdatedAt: created.integration.updatedAt }), context(created.integration.id))).status, 409);
    assert.equal(f.calls.some(c => c.method === "update"), false);
  }
  const f = fixture(null);
  f.rows.push({ id: "existing", companyId: admin.companyId, providerScope: "synthetic-scope", publicWebhookId: "a".repeat(48),
    enabled: false, paused: false, passiveInboundEnabled: true, materializationEnabled: true,
    webhookSecret: prepareOpenCreditWebhookSecret("synthetic-secret", encryption), createdAt: new Date(1), updatedAt: new Date(1) });
  assert.equal((await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: true, expectedUpdatedAt: new Date(1).toISOString() }), context("existing"))).status, 409);
  assert.equal((await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: false, expectedUpdatedAt: new Date(1).toISOString() }), context("existing"))).status, 200);
  assert.equal(f.rows[0].materializationEnabled, true);
});

test("passive commands are admin-only and never accept a caller-supplied tenant or other settings", async () => {
  for (const session of [null, { ...admin, role: "AGENT" as const }, { ...admin, role: "SUPERVISOR" as const }]) {
    const f = fixture(encryption, session);
    assert.equal((await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: false, expectedUpdatedAt: new Date(1).toISOString() }), context("existing"))).status, session ? 403 : 401);
    assert.equal(f.calls.length, 0);
  }
  for (const extra of [{ companyId: "other" }, { providerScope: "other" }, { enabled: false }, { materializationEnabled: false }, { autoStartEnabled: false }]) {
    const f = fixture();
    assert.equal((await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: false, expectedUpdatedAt: new Date(1).toISOString(), ...extra }), context("existing"))).status, 400);
    assert.equal(f.calls.length, 0);
  }
  for (const expectedUpdatedAt of ["bad", "2026-01-01", null, 1]) {
    const f = fixture();
    assert.equal((await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: false, expectedUpdatedAt }), context("existing"))).status, 400);
  }
  const f = fixture(); const other = await f.service.create("other-company"); f.calls.length = 0;
  for (const response of [await f.handlers.IMPACT(request("GET"), context(other.integration.id)),
    await f.handlers.PATCH(request("PATCH", { passiveInboundEnabled: false, expectedUpdatedAt: other.integration.updatedAt }), context(other.integration.id))]) assert.equal(response.status, 404);
  assert.equal(f.calls.some(c => c.method !== "findFirst"), false);
});

test("impact read is tenant/scope/handoff-bound, read-only, bounded and projects only technical sessions", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId); f.rows[0].providerScope = "synthetic-scope";
  for (let i = 0; i < 22; i++) f.sessions.push({ id: "session-" + i, conversationId: "conversation-" + i, state: "PENDING", deadlineAt: new Date(123) });
  f.calls.length = 0;
  const response = await f.handlers.IMPACT(request("GET"), context(created.integration.id));
  assert.equal(response.status, 200); assertNoStore(response);
  const result = await response.json();
  assert.equal(result.sessions.items.length, 20); assert.equal(result.sessions.hasMore, true);
  const read = f.calls.find(c => c.method === "sessions.findMany")!.args as { where: Record<string, unknown>; select: unknown; take: number };
  assert.equal(read.where.companyId, admin.companyId); assert.equal(read.where.providerScope, "synthetic-scope");
  assert.deepEqual(read.where.conversation, { openCreditWhatsappMetas: { some: { companyId: admin.companyId, integrationId: created.integration.id, providerScope: "synthetic-scope", state: "SENT" } } });
  assert.deepEqual(read.select, { id: true, conversationId: true, state: true, deadlineAt: true });
  assert.equal(read.take, 21); assert.ok(JSON.stringify(read.where.OR).includes("UNKNOWN"));
  const alternatives = read.where.OR as Array<{ state: unknown; deadlineAt?: unknown }>;
  assert.equal(alternatives[0].deadlineAt, undefined); // Unresolved sessions remain visible after their deadline.
  assert.equal(alternatives[1].state, "COMPLETED"); assert.ok(alternatives[1].deadlineAt);
  assert.ok(f.calls.every(c => ["findFirst", "sessions.findMany"].includes(c.method)));
  for (const forbidden of ["protectedFacts", "cpf", "phone", "tokenHash", "authorizationId", created.setupSecret, f.rows[0].webhookSecret]) assert.ok(!JSON.stringify(result).includes(forbidden));
});

test("impact never broadens scope when integration has no provider binding", async () => {
  const f = fixture(); const created = await f.service.create(admin.companyId); f.calls.length = 0;
  assert.deepEqual((await f.service.passiveInboundImpact(admin.companyId, created.integration.id)).sessions, { items: [], hasMore: false });
  assert.deepEqual(f.calls.map(c => c.method), ["findFirst"]);
});
