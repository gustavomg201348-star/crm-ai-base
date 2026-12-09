import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "./auth";
const url = new URL(process.env.DATABASE_URL ?? "file:invalid");
assert.equal(process.env.AVAILABILITY_POSTGRES_TEST, "1"); assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1"); assert.equal(url.pathname, "/qevora_ci"); assert.equal(url.search, "?schema=public");
assert.equal(url.username, "qevora_ci"); assert.equal(url.password, "qevora_ci_password"); assert(["55432", "5432"].includes(url.port));
if (url.port === "5432") { assert.equal(process.env.CI, "true"); assert.equal(process.env.GITHUB_ACTIONS, "true"); }
const barrier = () => { let release!: () => void; const promise = new Promise<void>(done => { release = done; }); return { promise, release }; };

test("persisted availability, authenticated CAS and distribution on disposable PostgreSQL", { timeout: 180000 }, async t => {
  const { PrismaClient } = await import("@prisma/client");
  const { prisma: db } = await import("./db");
  const peer = new PrismaClient({ log: [] }), observer = new PrismaClient({ log: [] });
  const { getAttendantStatus, setAttendantStatus, AvailabilityError } = await import("./attendant-availability");
  const assignment = await import("./lead-assignment");
  const self = await import("../app/api/users/me/status/route");
  const admin = await import("../app/api/users/[id]/status/route");
  const attendants = await import("../app/api/users/attendants/route");
  const team = await import("../app/api/settings/users/route");
  const { readDistributionMonitor, readAutomationMonitor } = await import("./automation-monitor.service");
  const { createSessionToken } = await import("./auth");
  const { createAvailabilityClient } = await import("./availability-client");
  let before: ((p: Prisma.MiddlewareParams) => Promise<void>) | undefined;
  let after: ((p: Prisma.MiddlewareParams) => Promise<void>) | undefined;
  let peerAfter: ((p: Prisma.MiddlewareParams) => Promise<void>) | undefined;
  db.$use(async (p, next) => { await before?.(p); const result = await next(p); await after?.(p); return result; });
  peer.$use(async (p, next) => { const result = await next(p); await peerAfter?.(p); return result; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Error("EXTERNAL_NETWORK_FORBIDDEN"); };
  async function fixture() {
    const company = await db.company.create({ data: { name: "Synthetic availability" } });
    const user = await db.user.create({ data: { companyId: company.id, name: "Synthetic operator", email: randomUUID()+"@invalid.test", passwordHash: "synthetic-password-hash", role: "AGENT" } });
    const manager = await db.user.create({ data: { companyId: company.id, name: "Synthetic manager", email: randomUUID()+"@invalid.test", passwordHash: "synthetic-password-hash", role: "ADMIN" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic contact", phone: "SYNTHETIC_NOT_A_PHONE" } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id } });
    await db.leadAssignmentSetting.create({ data: { companyId: company.id, mode: "ROUND_ROBIN", onlineOnly: true, maxOpenPerAttendant: 1 } });
    return { company, user, manager, contact, conversation, input: { companyId: company.id, userId: user.id } };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Actor = Fixture["user"];
  const req = (actor: Actor | Fixture["manager"], method: string, body?: unknown) => new NextRequest("http://localhost/api/users/me/status", {
    method, headers: { cookie: "crm_session="+createSessionToken(actor as SessionUser, actor.passwordHash), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const get = (f: Fixture, client = db) => getAttendantStatus(f.company.id, f.user.id, client);
  const set = (f: Fixture, status: "ONLINE" | "PAUSED" | "OFFLINE" | "BUSY", expectedUpdatedAt?: string | null, client = db) => setAttendantStatus({ ...f.input, status, expectedUpdatedAt }, client);
  async function waitForPresenceWaiter() {
    for (let i = 0; i < 80; i++) {
      const [r] = await observer.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%UserAvailability%' AND query LIKE '%FOR SHARE%') AS waiting`;
      if (r.waiting) return;
      await pause(5);
    }
    assert.fail("expected observable presence row lock contention");
  }
  try {
    await t.test("missing availability reads OFFLINE; successful HTTP write returns the exact persisted version", async () => {
      const f = await fixture(), initial = await get(f); assert.equal(initial.availabilityStatus, "OFFLINE"); assert.equal(initial.updatedAt, null);
      const result = await self.PATCH(req(f.user, "PATCH", { status: "ONLINE", expectedUpdatedAt: null }));
      assert.equal(result.status, 200); assert.equal(result.headers.get("cache-control"), "no-store");
      const body = await result.json(); assert.deepEqual(body.status, await get(f)); assert.equal(body.status.fallback, false);
      assert.equal((await assignment.listAttendants(f.company.id)).find(u => u.id === f.user.id)?.availabilityUpdatedAt, body.status.updatedAt);
    });
    await t.test("failed persistence returns 503 without requested status; rolled back DB state remains the source of truth", async () => {
      const f = await fixture(); const original = await set(f, "PAUSED");
      after = async p => { if (p.model === "UserAvailability" && p.action === "updateMany") throw Error("SYNTHETIC_WRITE_FAILURE"); };
      let response: Response;
      try { response = await self.PATCH(req(f.user, "PATCH", { status: "ONLINE", expectedUpdatedAt: original.updatedAt })); } finally { after = undefined; }
      assert.equal(response.status, 503); const body = await response.json(); assert(!("status" in body)); assert(!JSON.stringify(body).includes("SYNTHETIC_WRITE_FAILURE"));
      assert.deepEqual(await get(f), original); assert.equal((await assignment.listAttendants(f.company.id)).find(u => u.id === f.user.id)?.availabilityStatus, "PAUSED");
    });
    await t.test("temporary database/read failure never falls back to cached ONLINE and recovers by GET", async () => {
      const f = await fixture(); await set(f, "ONLINE");
      before = async p => { if (p.model === "UserAvailability") throw Error("SYNTHETIC_DATABASE_UNAVAILABLE"); };
      try {
        assert.equal((await self.GET(req(f.user, "GET"))).status, 503);
        assert.equal((await attendants.GET(req(f.user, "GET"))).status, 503);
        assert.equal((await self.PATCH(req(f.user, "PATCH", { status: "PAUSED", expectedUpdatedAt: null }))).status, 503);
      } finally { before = undefined; }
      assert.equal((await get(f)).availabilityStatus, "ONLINE"); assert.equal((await self.GET(req(f.user, "GET"))).status, 200);
    });
    await t.test("actual committed HTTP update with lost response is reconciled by the client without a second write", async () => {
      const f = await fixture(); let writes = 0, observed: string | null = null;
      const client = createAvailabilityClient({ userId: f.user.id, endpoint: "/api/users/me/status", initial: await get(f),
        onState: s => { observed = s.snapshot?.availabilityStatus ?? null; }, fetch: async (_url, init) => {
          if (init?.method === "PATCH") { writes++; assert.equal((await self.PATCH(req(f.user, "PATCH", JSON.parse(String(init.body))))).status, 200); throw Error("SYNTHETIC_LOST_RESPONSE"); }
          return self.GET(req(f.user, "GET"));
        } });
      await client.change("ONLINE"); assert.equal(writes, 1); assert.equal(observed, "ONLINE"); assert.equal((await get(f)).availabilityStatus, "ONLINE"); client.dispose();
    });
    await t.test("two tabs based on one version cannot both commit; stale retry returns CONFLICT", async () => {
      const f = await fixture(), original = await set(f, "OFFLINE"), held = barrier(), release = barrier();
      after = async p => { if (p.model === "UserAvailability" && p.action === "findUnique" && p.args.where.userId === f.user.id) { after = undefined; held.release(); await release.promise; } };
      const older = self.PATCH(req(f.user, "PATCH", { status: "ONLINE", expectedUpdatedAt: original.updatedAt })); await held.promise;
      try { await set(f, "PAUSED", original.updatedAt, peer); } finally { release.release(); }
      assert.equal((await older).status, 409); assert.equal((await get(f)).availabilityStatus, "PAUSED");
      await assert.rejects(set(f, "ONLINE", original.updatedAt), e => e instanceof AvailabilityError && e.code === "CONFLICT");
    });
    await t.test("concurrent creation with null version admits only one observed write", async () => {
      const f = await fixture();
      const results = await Promise.allSettled([set(f, "ONLINE", null), set(f, "PAUSED", null, peer)]);
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1); assert.equal(await db.userAvailability.count({ where: f.input }), 1);
    });
    await t.test("same-millisecond edits have strictly increasing versions", async () => {
      const f = await fixture(), initial = await set(f, "ONLINE"), now = Date.now; Date.now = () => Date.parse(initial.updatedAt!);
      try { const a = await set(f, "PAUSED", initial.updatedAt), b = await set(f, "BUSY", a.updatedAt); assert(a.updatedAt! > initial.updatedAt!); assert(b.updatedAt! > a.updatedAt!); }
      finally { Date.now = now; }
    });
    await t.test("HTTP rejects missing/malformed concurrency versions and invalid statuses without writes", async () => {
      const f = await fixture();
      for (const body of [{ status: "ONLINE" }, { status: "ALIEN", expectedUpdatedAt: null }, { status: "ONLINE", expectedUpdatedAt: "bad" }, { status: "ONLINE", expectedUpdatedAt: null, companyId: "other" }]) assert.equal((await self.PATCH(req(f.user, "PATCH", body))).status, 400);
      assert.equal(await db.userAvailability.count({ where: f.input }), 0);
    });
    await t.test("self, administrator and supervisor permissions remain tenant-scoped", async () => {
      const f = await fixture(), foreign = await fixture();
      assert.equal((await self.GET(new NextRequest("http://localhost/api/users/me/status"))).status, 401);
      assert.equal((await admin.PATCH(req(f.user, "PATCH", { status: "ONLINE", expectedUpdatedAt: null }), ctx(f.manager.id))).status, 403);
      assert.equal((await admin.GET(req(f.user, "GET"), ctx(f.manager.id))).status, 403);
      assert.equal((await admin.PATCH(req(f.manager, "PATCH", { status: "ONLINE", expectedUpdatedAt: null }), ctx(foreign.user.id))).status, 404);
      const supervisor = await db.user.create({ data: { companyId: f.company.id, name: "Synthetic supervisor", email: randomUUID()+"@invalid.test", passwordHash: "synthetic", role: "SUPERVISOR" } });
      assert.equal((await admin.PATCH(req(supervisor, "PATCH", { status: "ONLINE", expectedUpdatedAt: null }), ctx(f.user.id))).status, 200);
      const saved = await get(f); assert.equal((await admin.PATCH(req(f.manager, "PATCH", { status: "PAUSED", expectedUpdatedAt: saved.updatedAt }), ctx(f.user.id))).status, 200);
      await assert.rejects(setAttendantStatus({ companyId: foreign.company.id, userId: f.user.id, status: "ONLINE" }), /NOT_FOUND/);
    });
    await t.test("corrupted cross-company binding is rejected rather than overwritten", async () => {
      const f = await fixture(), other = await fixture();
      await db.userAvailability.create({ data: { userId: f.user.id, companyId: other.company.id, status: "PAUSED" } });
      await assert.rejects(set(f, "ONLINE"), /UNAVAILABLE/); await assert.rejects(get(f), /UNAVAILABLE/);
      assert.equal((await db.userAvailability.findUniqueOrThrow({ where: { userId: f.user.id } })).status, "PAUSED");
    });
    await t.test("distribution cannot use uncommitted ONLINE; committed ONLINE enables the unchanged capacity gate", async () => {
      const f = await fixture(), original = await set(f, "PAUSED"), held = barrier(), release = barrier();
      peerAfter = async p => { if (p.model === "UserAvailability" && p.action === "updateMany") { peerAfter = undefined; held.release(); await release.promise; } };
      const writing = set(f, "ONLINE", original.updatedAt, peer); await held.promise;
      try { assert.equal(await assignment.maybeAutoAssignConversation({ companyId: f.company.id, conversationId: f.conversation.id }), null); } finally { release.release(); }
      await writing; assert.equal((await assignment.maybeAutoAssignConversation({ companyId: f.company.id, conversationId: f.conversation.id }))?.agent?.id, f.user.id);
    });
    await t.test("pause racing final assignment presence lock commits before any later assignment can use stale ONLINE", async () => {
      const f = await fixture(), original = await set(f, "ONLINE"), held = barrier(), release = barrier();
      peerAfter = async p => { if (p.model === "UserAvailability" && p.action === "updateMany") { peerAfter = undefined; held.release(); await release.promise; } };
      const pausing = set(f, "PAUSED", original.updatedAt, peer); await held.promise;
      const assigning = assignment.maybeAutoAssignConversation({ companyId: f.company.id, conversationId: f.conversation.id });
      try { await waitForPresenceWaiter(); } finally { release.release(); }
      await pausing; assert.equal(await assigning, null); assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).agentId, null);
    });
    await t.test("team, attendant list and control-center snapshots agree with persisted availability/capacity", async () => {
      const f = await fixture(); await set(f, "ONLINE");
      const people = await (await attendants.GET(req(f.user, "GET"))).json(), settings = await (await team.GET(req(f.manager, "GET"))).json();
      const monitor = await readDistributionMonitor(db, f.company.id);
      assert.equal(people.attendants.find((u: { id: string }) => u.id === f.user.id).availabilityStatus, "ONLINE");
      assert.equal(settings.users.find((u: { id: string }) => u.id === f.user.id).availabilityStatus, "ONLINE");
      assert.equal(monitor.metrics.online, 1); assert.equal(monitor.capacity.remaining, 1);
      await set(f, "PAUSED"); const paused = await readDistributionMonitor(db, f.company.id); assert.equal(paused.metrics.online, 0); assert.equal(paused.capacity.remaining, 0);
      const overview = await readAutomationMonitor(db, f.company.id); assert.equal(overview.distribution.metrics.online, 0);
    });
    await t.test("an already-authorized assignment finishes before pause commits; pause preserves that owner and prevents later assignments", async () => {
      const f = await fixture(), original = await set(f, "ONLINE"), held = barrier(), release = barrier();
      after = async p => { if (p.action === "queryRaw" && JSON.stringify(p.args).includes("FOR SHARE")) { after = undefined; held.release(); await release.promise; } };
      const assigning = assignment.maybeAutoAssignConversation({ companyId: f.company.id, conversationId: f.conversation.id }); await held.promise;
      const pausing = set(f, "PAUSED", original.updatedAt, peer);
      try {
        let blocked = false;
        for (let i = 0; i < 80; i++) {
          const [r] = await observer.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%UPDATE%UserAvailability%') AS waiting`;
          if (r.waiting) { blocked = true; break; } await pause(5);
        }
        assert(blocked, "pause must coordinate with the assignment presence lock");
      } finally { release.release(); }
      assert.equal((await assigning)?.agent?.id, f.user.id); await pausing;
      const next = await db.conversation.create({ data: { contactId: f.contact.id } });
      assert.equal(await assignment.maybeAutoAssignConversation({ companyId: f.company.id, conversationId: next.id }), null);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).agentId, f.user.id);
      assert.equal((await get(f)).availabilityStatus, "PAUSED");
    });
  } finally { before = undefined; after = undefined; peerAfter = undefined; globalThis.fetch = realFetch; await peer.$disconnect(); await observer.$disconnect(); await db.$disconnect(); }
});
