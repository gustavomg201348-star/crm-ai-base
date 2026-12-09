import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "./auth";
import { conversationStatuses } from "./conversation-status-contract";
const url = new URL(process.env.DATABASE_URL ?? "file:invalid");
assert.equal(process.env.CONVERSATION_STATE_POSTGRES_TEST, "1"); assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1"); assert.equal(url.pathname, "/qevora_ci"); assert.equal(url.search, "?schema=public");
assert.equal(url.username, "qevora_ci"); assert.equal(url.password, "qevora_ci_password"); assert(["55432", "5432"].includes(url.port));
if (url.port === "5432") { assert.equal(process.env.CI, "true"); assert.equal(process.env.GITHUB_ACTIONS, "true"); }
const barrier = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };
test("conversation state boundaries and lifecycle on disposable PostgreSQL", { timeout: 180000 }, async t => {
  const { PrismaClient } = await import("@prisma/client");
  const { prisma: db } = await import("./db"), peer = new PrismaClient({ log: [] }), observer = new PrismaClient({ log: [] });
  const route = await import("../app/api/conversations/[id]/route"), collection = await import("../app/api/conversations/route");
  const { updateConversationStatus } = await import("./conversation-status.service");
  const { createSessionToken } = await import("./auth");
  const { createConversationAuthorityService } = await import("./conversation-authority.service");
  const { assignConversationToUser, unassignConversation } = await import("./lead-assignment");
  const { getConversationList } = await import("./conversation-list.service");
  const { legacyHumanAuthorityState } = await import("./human-conversation-authority.service");
  const { processInboundMessage } = await import("./inbound-message");
  let before: ((p: Prisma.MiddlewareParams) => Promise<void>) | undefined;
  db.$use(async (p, next) => { await before?.(p); return next(p); });
  const originalFetch = globalThis.fetch; globalThis.fetch = async () => { throw Error("EXTERNAL_PROVIDER_FORBIDDEN"); };
  const database = { db, provider: "postgresql" as const }, other = { db: peer, provider: "postgresql" as const };
  async function fixture(status = "OPEN") {
    const company = await db.company.create({ data: { name: "Synthetic state test", aiMode: "OFF", cltChatbotEnabled: false, cltCheckAutoReplyEnabled: false } });
    const admin = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Synthetic admin", email: randomUUID()+"@invalid.test", passwordHash: "synthetic-hash" } });
    const agent = await db.user.create({ data: { companyId: company.id, role: "AGENT", name: "Synthetic agent", email: randomUUID()+"@invalid.test", passwordHash: "synthetic-hash" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic customer", phone: "5511999999000", normalizedPhone: "5511999999000" } });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic Meta", provider: "meta", type: "whatsapp", status: "ACTIVE", phoneNumberId: randomUUID() } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, channel: "whatsapp:"+channel.id, status } });
    const scope = { companyId: company.id, conversationId: conversation.id, channelId: channel.id };
    return { company, admin, agent, contact, channel, conversation, scope };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const request = (actor: Fixture["admin"], body: unknown, raw?: string) => new NextRequest("http://localhost/api/conversations/synthetic", {
    method: "PATCH", headers: { cookie: "crm_session="+createSessionToken(actor as SessionUser, actor.passwordHash), "content-type": "application/json" }, body: raw ?? JSON.stringify(body) });
  const context = (id: string) => ({ params: Promise.resolve({ id }) });
  const change = (f: Fixture, status: (typeof conversationStatuses)[number], client = database) => updateConversationStatus(client, { ...f.scope, actorUserId: f.admin.id, status });
  const current = (f: Fixture) => db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
  async function native(f: Fixture) {
    const service = createConversationAuthorityService(database);
    await service.initialize({ ...f.scope, actorUserId: f.admin.id, logicalKey: randomUUID(), reason: "SYNTHETIC", state: "HUMAN_QUEUE" });
    return service;
  }
  try {
    await t.test("unknown/null/empty/types and malformed/protected PATCH bodies return 400 without mutations", async () => {
      const f = await fixture(), previous = await current(f);
      for (const status of ["ARBITRARY", "", "CLOSED", "open", "OPEN ", null, false, 0, {}, []]) assert.equal((await route.PATCH(request(f.admin, { status, summary: "must not persist" }), context(f.conversation.id))).status, 400);
      for (const body of [null, false, [], 0, "OPEN", { status: "OPEN", agentId: f.agent.id }, { aiPaused: false }, { status: "BOT", authority: "CHATBOT" }, { summary: [] }]) assert.equal((await route.PATCH(request(f.admin, body), context(f.conversation.id))).status, 400);
      assert.equal((await route.PATCH(request(f.admin, null, "{"), context(f.conversation.id))).status, 400);
      assert.deepEqual(await current(f), previous); assert.equal(await db.conversationAuthority.count({ where: f.scope }), 0);
    });
    await t.test("summary-only and empty PATCH preserve status, authority and no-op updatedAt", async () => {
      const f = await fixture("BOT"), authority = await native(f), initial = await current(f), a = await authority.get(f.scope);
      assert.equal((await route.PATCH(request(f.admin, {}), context(f.conversation.id))).status, 200); assert.deepEqual(await current(f), initial);
      assert.equal((await route.PATCH(request(f.admin, { summary: " synthetic summary " }), context(f.conversation.id))).status, 200);
      assert.equal((await current(f)).summary, "synthetic summary"); assert.equal((await current(f)).status, "BOT");
      assert.deepEqual(await authority.get(f.scope), a);
      assert.equal((await route.PATCH(request(f.admin, { summary: null }), context(f.conversation.id))).status, 200); assert.equal((await current(f)).summary, null);
    });
    await t.test("all 25 existing legacy lane transitions remain legitimate", async () => {
      for (const from of conversationStatuses) for (const to of conversationStatuses) {
        const f = await fixture(from), response = await route.PATCH(request(f.admin, { status: to }), context(f.conversation.id));
        assert.equal(response.status, 200, `${from} -> ${to}`); assert.equal((await current(f)).status, to);
        assert.equal(await db.conversationAuthority.count({ where: f.scope }), 0);
        if (from === "RESOLVED" || to === "RESOLVED") assert.equal((await current(f)).aiPaused, true);
      }
    });
    await t.test("POST rejects invalid status before any Contact/Conversation write, including when a reusable conversation exists", async () => {
      const f = await fixture(); const people = await db.contact.count({ where: { companyId: f.company.id } });
      for (const status of ["UNKNOWN", "", null, [], {}, true, 10]) {
        const req = request(f.admin, { contactId: f.contact.id, channelId: f.channel.id, status });
        assert.equal((await collection.POST(req)).status, 400);
      }
      const req = request(f.admin, { name: "Synthetic new", phone: "5511999999888", channelId: f.channel.id, status: "WRONG" });
      assert.equal((await collection.POST(req)).status, 400); assert.equal(await db.contact.count({ where: { companyId: f.company.id } }), people);
      assert.equal(await db.conversation.count({ where: { contact: { companyId: f.company.id } } }), 1);
    });
    await t.test("POST supports all existing states/default OPEN and preserves find-or-reuse semantics", async () => {
      const f = await fixture();
      for (const status of [...conversationStatuses, undefined]) {
        const contact = await db.contact.create({ data: { companyId: f.company.id, name: "Synthetic new", phone: "5511999999888" } });
        const response = await collection.POST(request(f.admin, { contactId: contact.id, channelId: f.channel.id, ...(status ? { status } : {}) }));
        assert.equal(response.status, 201); assert.equal((await response.json()).conversation.status, status ?? "OPEN");
      }
      const reused = await collection.POST(request(f.admin, { contactId: f.contact.id, channelId: f.channel.id, status: "PENDING" }));
      assert.equal(reused.status, 200); assert.equal((await reused.json()).conversation.status, "OPEN");
    });
    await t.test("runtime service rejects unknown state and preserves company/agent permissions", async () => {
      const f = await fixture(), foreign = await fixture();
      assert.throws(() => change(f, "UNKNOWN" as never), e => !!e && typeof e === "object" && "status" in e && e.status === 400);
      assert.equal((await route.PATCH(new NextRequest("http://localhost/api/conversations/c", { method: "PATCH", body: '{}' }), context(f.conversation.id))).status, 401);
      assert.equal((await route.PATCH(request(foreign.admin, { status: "OPEN" }), context(f.conversation.id))).status, 404);
      await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.admin.id } });
      assert.equal((await route.PATCH(request(f.agent, { status: "RESOLVED" }), context(f.conversation.id))).status, 403);
      await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.agent.id } });
      assert.equal((await route.PATCH(request(f.agent, { status: "OPEN" }), context(f.conversation.id))).status, 200);
      const supervisor = await db.user.create({ data: { companyId: f.company.id, role: "SUPERVISOR", name: "Synthetic", email: randomUUID()+"@invalid.test", passwordHash: "synthetic" } });
      assert.equal((await route.PATCH(request(supervisor, { status: "PENDING" }), context(f.conversation.id))).status, 200);
    });
    await t.test("BOT is a lane, not an authority grant; transfer and return preserve status and native authority", async () => {
      const f = await fixture(), authority = await native(f), initial = await authority.get(f.scope);
      await change(f, "BOT"); assert.deepEqual(await authority.get(f.scope), initial);
      await assignConversationToUser({ ...f.scope, assignedToUserId: f.agent.id, assignedByUserId: f.admin.id });
      assert.equal((await authority.get(f.scope))!.state, "HUMAN"); assert.equal((await current(f)).status, "BOT");
      await unassignConversation({ ...f.scope, assignedByUserId: f.admin.id }); assert.equal((await authority.get(f.scope))!.state, "HUMAN_QUEUE");
      assert.equal((await current(f)).status, "BOT"); assert.equal(await db.chatbotSession.count({ where: f.scope }), 0);
    });
    await t.test("concurrent close and explicit reopen serialize without closed authority/status drift", async () => {
      const f = await fixture(), authority = await native(f), held = barrier(), release = barrier();
      before = async p => { if (p.model === "Conversation" && p.action === "update" && p.args.data.status === "RESOLVED") { before = undefined; held.release(); await release.promise; } };
      const closing = change(f, "RESOLVED"); await held.promise;
      const reopening = change(f, "PENDING", other);
      try {
        let waiting = false;
        for (let i = 0; i < 80; i++) {
          const [r] = await observer.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%Conversation%' AND query LIKE '%FOR UPDATE%') AS waiting`;
          if (r.waiting) { waiting = true; break; } await pause(5);
        }
        assert(waiting, "explicit status transitions must serialize on the conversation row");
      } finally { release.release(); }
      await closing; await reopening; assert.equal((await current(f)).status, "PENDING"); assert.equal((await current(f)).aiPaused, true);
      assert.equal((await authority.get(f.scope))!.state, "HUMAN_QUEUE");
    });
    await t.test("inbound selected before closure cannot restore PENDING; a subsequent new inbound follows normal new-conversation policy", async () => {
      const f = await fixture(), authority = await native(f), held = barrier(), release = barrier();
      before = async p => { if (p.model === "Conversation" && p.action === "updateMany" && p.args.where.id === f.conversation.id && p.args.data.status === "PENDING") { before = undefined; held.release(); await release.promise; } };
      const receiving = processInboundMessage({ companyId: f.company.id, channelId: f.channel.id, phone: f.contact.phone, body: "Synthetic inbound", providerMessageId: randomUUID() });
      await held.promise;
      try { await change(f, "RESOLVED", other); } finally { release.release(); }
      await receiving; assert.equal((await current(f)).status, "RESOLVED"); assert.equal((await authority.get(f.scope))!.state, "CLOSED");
      assert.equal(await db.message.count({ where: { conversationId: f.conversation.id } }), 1);
      const next = await processInboundMessage({ companyId: f.company.id, channelId: f.channel.id, phone: f.contact.phone, body: "Synthetic later inbound", providerMessageId: randomUUID() });
      assert.notEqual(next.id, f.conversation.id); assert.equal(next.status, "PENDING"); assert.equal((await authority.get(f.scope))!.state, "CLOSED");
    });
    await t.test("invalid historical rows are not normalized by reads; known filters/counts remain scoped and explicit repair is per record", async () => {
      const f = await fixture("HISTORICAL_INVALID"), previous = await current(f);
      assert.throws(() => legacyHumanAuthorityState(previous), /INVALID_LEGACY_STATUS/);
      for (const status of conversationStatuses) {
        const response = await getConversationList(db, f.admin as SessionUser, new URLSearchParams({ status })); assert.equal(response.conversations.length, 0);
        assert.deepEqual(Object.keys(response.statusCounts).sort(), [...conversationStatuses].sort());
      }
      const all = await getConversationList(db, f.admin as SessionUser, new URLSearchParams({ status: "ALL" }));
      assert.equal(all.conversations[0].status, "HISTORICAL_INVALID"); assert.deepEqual(await current(f), previous);
      await change(f, "PENDING"); assert.equal((await current(f)).status, "PENDING");
      assert.equal((await getConversationList(db, f.admin as SessionUser, new URLSearchParams({ status: "PENDING" }))).statusCounts.PENDING, 1);
    });
  } finally { before = undefined; globalThis.fetch = originalFetch; await peer.$disconnect(); await observer.$disconnect(); await db.$disconnect(); }
});
