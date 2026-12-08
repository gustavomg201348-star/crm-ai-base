import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { SessionUser } from "./auth";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(process.env.DELIVERY_UNREAD_POSTGRES_TEST, "1");
assert.equal(url.protocol, "postgresql:"); assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_delivery_unread_test"); assert.equal(url.search, "?schema=public");
assert.equal(url.username, "qevora_ci"); assert.equal(url.password, "qevora_ci_password");
assert(["55432", "5432"].includes(url.port));
if (url.port === "5432") { assert.equal(process.env.CI, "true"); assert.equal(process.env.GITHUB_ACTIONS, "true"); }
function barrier() { let release!: () => void; const promise = new Promise<void>(done => { release = done; }); return { promise, release }; }

test("delivery and unread consistency on isolated PostgreSQL with real transaction barriers", { timeout: 180_000 }, async t => {
  const { PrismaClient } = await import("@prisma/client");
  const { prisma: db } = await import("./db");
  const peer = new PrismaClient({ log: [] }), observer = new PrismaClient({ log: [] });
  const { updateMessageDeliveryStatus } = await import("./message-delivery");
  const { updateCampaignDeliveryStatus, processCampaign } = await import("./campaigns");
  const { markConversationRead } = await import("./conversation-read.service");
  const { createInboundMessageWithDurableEvent, inboundEventTransaction } = await import("./conversation-inbound-event");
  const { createSessionToken } = await import("./auth");
  const { createManualTextDelivery } = await import("./manual-text-delivery");
  const { saveOutboundMessage } = await import("./conversation-message.service");
  const readRoute = await import("../app/api/conversations/[id]/read/route");
  const webhook = await import("../app/api/webhooks/whatsapp/route");
  let hook: ((params: Prisma.MiddlewareParams, value: unknown) => Promise<void>) | undefined;
  db.$use(async (params, next) => { const value = await next(params); await hook?.(params, value); return value; });
  const originalFetch = globalThis.fetch; let providerCalls = 0;
  globalThis.fetch = async () => { providerCalls++; throw Error("REAL_PROVIDER_FORBIDDEN"); };
  const appSecret = "synthetic-delivery-webhook-secret";
  async function fixture() {
    const company = await db.company.create({ data: { name: "Synthetic consistency", aiMode: "OFF", cltChatbotEnabled: false, cltCheckAutoReplyEnabled: false } });
    const user = await db.user.create({ data: { companyId: company.id, name: "Synthetic", email: randomUUID() + "@invalid.test", passwordHash: "synthetic-password-hash", role: "ADMIN" } });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", type: "whatsapp", provider: "meta", status: "ACTIVE", phoneNumberId: randomUUID(), accessToken: "synthetic-token", appSecret } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5547999999999", normalizedPhone: "5547999999999" } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, status: "PENDING" } });
    const session = user as SessionUser;
    return { company, user, channel, contact, conversation, session };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const scope = (f: Fixture, providerMessageId: string, status: string) => ({ companyId: f.company.id, channelId: f.channel.id, providerMessageId, status });
  const outbound = (f: Fixture, providerMessageId = randomUUID()) => db.message.create({ data: {
    conversationId: f.conversation.id, direction: "outbound", body: "Synthetic outbound", status: "sent", providerMessageId } });
  const inbound = (f: Fixture, client: PrismaClient = db, createdAt = new Date()) => inboundEventTransaction(client, tx =>
    createInboundMessageWithDurableEvent(tx, f.company.id, { conversationId: f.conversation.id, direction: "inbound", body: "Synthetic inbound", providerMessageId: randomUUID(), createdAt }));
  const boundary = async (f: Fixture) => ({ sequence: (await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).inboundEventSequence, at: new Date() });
  const mark = (f: Fixture, value: Awaited<ReturnType<typeof boundary>>, client = db) => markConversationRead(client, { session: f.session, conversationId: f.conversation.id, boundary: value });
  const readRequest = (f: Fixture) => new NextRequest("http://localhost/api/conversations/synthetic/read", { method: "POST", headers: { cookie: "crm_session=" + createSessionToken(f.session, f.user.passwordHash) } });
  async function assertCount(f: Fixture, expected: number) {
    const actual = await db.message.count({ where: { conversationId: f.conversation.id, direction: "inbound", readAt: null } });
    const conversation = await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
    assert.equal(actual, expected); assert.equal(conversation.unreadCount, expected); assert(conversation.unreadCount >= 0);
  }
  async function campaign(f: Fixture, status = "SENDING", messageType = "TEMPLATE") {
    const record = await db.campaign.create({ data: { companyId: f.company.id, channelId: f.channel.id, createdById: f.user.id, name: "Synthetic campaign", message: "Synthetic template", messageType, templateName: messageType === "TEMPLATE" ? "synthetic_template" : null, status } });
    const source = await db.message.create({ data: { conversationId: f.conversation.id, direction: "outbound",
      body: "Synthetic campaign history", type: messageType.toLowerCase(), templateName: record.templateName,
      status: "sent", providerMessageId: randomUUID() } });
    const recipient = await db.campaignRecipient.create({ data: { campaignId: record.id, contactId: f.contact.id, conversationId: f.conversation.id, phone: f.contact.phone, status: "SENT", providerMessageId: source.providerMessageId, sentAt: new Date() } });
    return { record, recipient, source };
  }
  async function signedStatus(f: Fixture, id: string, status: string, valid = true) {
    const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: f.channel.phoneNumberId }, statuses: [{ id, status }] } }] }] });
    return webhook.POST(new NextRequest("http://localhost/api/webhooks/whatsapp", { method: "POST", body,
      headers: { "content-type": "application/json", "x-hub-signature-256": valid ? "sha256=" + createHmac("sha256", appSecret).update(body).digest("hex") : "sha256=invalid" } }));
  }
  try {
    await t.test("normal delivery progression, reversed receipts and duplicate reads retain the first readAt", async () => {
      const f = await fixture(), m = await outbound(f);
      await updateMessageDeliveryStatus(scope(f, m.providerMessageId!, "delivered"), db);
      await updateMessageDeliveryStatus(scope(f, m.providerMessageId!, "read"), db);
      const first = await db.message.findUniqueOrThrow({ where: { id: m.id } }); assert(first.readAt);
      for (const status of ["delivered", "sent", "read", "queued"]) await updateMessageDeliveryStatus(scope(f, m.providerMessageId!, status), db);
      const final = await db.message.findUniqueOrThrow({ where: { id: m.id } });
      assert.equal(final.status, "read"); assert.deepEqual(final.readAt, first.readAt); await assertCount(f, 0);
    });
    await t.test("all failure kinds retain diagnostics without erasing delivery/read evidence", async () => {
      const f = await fixture(), m = await outbound(f);
      await updateMessageDeliveryStatus(scope(f, m.providerMessageId!, "read"), db);
      const at = (await db.message.findUniqueOrThrow({ where: { id: m.id } })).readAt;
      for (const status of ["failed", "deleted", "warning"]) {
        const input = { ...scope(f, m.providerMessageId!, status), errorCode: "SYNTHETIC", errorMessage: "Synthetic error" };
        assert.equal(await updateMessageDeliveryStatus(input, db), 1); assert.equal(await updateMessageDeliveryStatus(input, db), 0);
      }
      const final = await db.message.findUniqueOrThrow({ where: { id: m.id } });
      assert.equal(final.status, "read"); assert.deepEqual(final.readAt, at); assert.equal((final.body.match(/Falha \[/g) ?? []).length, 3);
      const failed = await outbound(f); await updateMessageDeliveryStatus(scope(f, failed.providerMessageId!, "failed"), db);
      await updateMessageDeliveryStatus(scope(f, failed.providerMessageId!, "sent"), db);
      assert.equal((await db.message.findUniqueOrThrow({ where: { id: failed.id } })).status, "failed");
      await updateMessageDeliveryStatus(scope(f, failed.providerMessageId!, "delivered"), db);
      const recovered = await db.message.findUniqueOrThrow({ where: { id: failed.id } }); assert.equal(recovered.status, "delivered"); assert.equal(recovered.readAt, null); assert.match(recovered.body, /Falha \[failed\]/);
    });
    await t.test("concurrent stale sent and read are serialized and cannot regress", async () => {
      const f = await fixture(), m = await outbound(f), captured = barrier(), release = barrier();
      hook = async params => { if (params.model === "Message" && params.action === "findMany" && params.args.where.providerMessageId === m.providerMessageId) { hook = undefined; captured.release(); await release.promise; } };
      const stale = updateMessageDeliveryStatus(scope(f, m.providerMessageId!, "delivered"), db); await captured.promise;
      try { await updateMessageDeliveryStatus(scope(f, m.providerMessageId!, "read"), peer); } finally { release.release(); }
      await stale; assert.equal((await db.message.findUniqueOrThrow({ where: { id: m.id } })).status, "read");
    });
    await t.test("delivery updates cannot cross tenant/channel or mark an inbound message read", async () => {
      const f = await fixture(), other = await fixture(), id = randomUUID(), target = await outbound(f, id), foreign = await outbound(other);
      const otherChannel = await db.channel.create({ data: { companyId: f.company.id, name: "Other", provider: "meta", type: "whatsapp" } });
      const otherConversation = await db.conversation.create({ data: { contactId: f.contact.id, channelId: otherChannel.id } });
      const sameTenant = await db.message.create({ data: { conversationId: otherConversation.id, direction: "outbound", body: "Synthetic", providerMessageId: randomUUID() } });
      const received = await inbound(f);
      assert.equal(await updateMessageDeliveryStatus({ ...scope(f, id, "read"), companyId: other.company.id }, db), 0);
      assert.equal(await updateMessageDeliveryStatus({ ...scope(f, id, "read"), channelId: otherChannel.id }, db), 0);
      await updateMessageDeliveryStatus(scope(f, id, "read"), db);
      assert.equal((await db.message.findUniqueOrThrow({ where: { id: target.id } })).status, "read");
      for (const message of [foreign, sameTenant]) assert.equal((await db.message.findUniqueOrThrow({ where: { id: message.id } })).readAt, null);
      assert.equal(await updateMessageDeliveryStatus(scope(f, received.providerMessageId!, "read"), db), 0); await assertCount(f, 1);
    });
    await t.test("signed read followed by delivered/sent preserves campaign metrics; invalid signature cannot infer read", async () => {
      const f = await fixture(), c = await campaign(f);
      assert.equal((await signedStatus(f, c.source.providerMessageId!, "read", false)).status, 403);
      assert.equal((await db.message.findUniqueOrThrow({ where: { id: c.source.id } })).readAt, null);
      for (const status of ["read", "delivered", "sent", "read"]) assert.equal((await signedStatus(f, c.source.providerMessageId!, status)).status, 200);
      const recipient = await db.campaignRecipient.findUniqueOrThrow({ where: { id: c.recipient.id } }); assert.equal(recipient.status, "DELIVERED"); assert(recipient.deliveredAt);
      const { campaignAnalytics } = await import("./campaign-analytics.service"); const { analyticsFilters } = await import("./campaign-analytics-policy");
      const analytics = await campaignAnalytics(db, f.company.id, analyticsFilters(new URLSearchParams({ period: "7d", campaignId: c.record.id })), "dashboard", "postgresql");
      assert(analytics.metrics); assert.equal(analytics.metrics.read, 1); assert.equal(analytics.metrics.delivered, 1);
      const prior = await db.campaign.findUniqueOrThrow({ where: { id: c.record.id } }); assert.equal(prior.delivered, 1); assert.equal(prior.failed, 0);
      await updateCampaignDeliveryStatus({ ...scope(f, c.source.providerMessageId!, "failed"), errorCode: "SYNTHETIC", errorMessage: "Synthetic failure after delivery" }, db);
      const final = await db.campaignRecipient.findUniqueOrThrow({ where: { id: c.recipient.id } }); assert.equal(final.status, "DELIVERED"); assert.deepEqual(final.deliveredAt, recipient.deliveredAt); assert(final.failedAt); assert.match(final.errorMessage!, /Synthetic failure/);
      assert.deepEqual((await db.campaign.findUniqueOrThrow({ where: { id: c.record.id } })).finishedAt, prior.finishedAt);
    });
    await t.test("concurrent campaign recipients keep aggregate counts exact and paused campaigns stay paused", async () => {
      const f = await fixture(), c = await campaign(f);
      const contact = await db.contact.create({ data: { companyId: f.company.id, name: "Other synthetic", phone: "5548999999999" } });
      const second = await db.campaignRecipient.create({ data: { campaignId: c.record.id, contactId: contact.id, phone: contact.phone, status: "SENT", providerMessageId: randomUUID() } });
      await Promise.all([updateCampaignDeliveryStatus(scope(f, c.source.providerMessageId!, "delivered"), db), updateCampaignDeliveryStatus(scope(f, second.providerMessageId!, "failed"), peer)]);
      const final = await db.campaign.findUniqueOrThrow({ where: { id: c.record.id } }); assert.equal(final.total, 2); assert.equal(final.delivered, 1); assert.equal(final.failed, 1); assert.equal(final.sent, 1);
      await db.campaign.update({ where: { id: c.record.id }, data: { status: "PAUSED" } });
      await updateCampaignDeliveryStatus(scope(f, second.providerMessageId!, "read"), db);
      const paused = await db.campaign.findUniqueOrThrow({ where: { id: c.record.id } });
      assert.equal(paused.status, "PAUSED"); assert.equal(paused.delivered, 2); assert.equal(paused.failed, 0);
    });
    await t.test("compact read acknowledgment never hydrates message history", async () => {
      const f = await fixture(); await inbound(f); let hydrated = false;
      hook = async params => { if (params.model === "Message" && params.action === "findMany") hydrated = true; };
      try {
        const request = readRequest(f); request.headers.set("X-Qevora-Read-Ack", "compact-v1");
        const response = await readRoute.POST(request, { params: Promise.resolve({ id: f.conversation.id }) });
        assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
        const body = await response.json(); assert.deepEqual(Object.keys(body), ["readAck"]);
        assert.deepEqual(Object.keys(body.readAck).sort(), ["id", "inboundEventSequence", "lastReadAt", "unreadCount"]);
        assert.equal(body.readAck.unreadCount, 0); assert.equal(hydrated, false);
      } finally { hook = undefined; }
    });
    await t.test("authenticated read captures one boundary; multiple later messages with old timestamps remain unread", async () => {
      const f = await fixture(), old = await inbound(f), captured = barrier(), release = barrier();
      hook = async params => { if (params.model === "Conversation" && params.action === "findFirst" && params.args.where.id === f.conversation.id && params.args.select?.inboundEventSequence) { hook = undefined; captured.release(); await release.promise; } };
      const reading = readRoute.POST(readRequest(f), { params: Promise.resolve({ id: f.conversation.id }) }); await captured.promise;
      try { await inbound(f, peer, old.createdAt); await inbound(f, peer, new Date(0)); } finally { release.release(); }
      const response = await reading; assert.equal(response.status, 200); assert.equal((await response.json()).unreadCount, 2); await assertCount(f, 2);
      assert((await db.message.findUniqueOrThrow({ where: { id: old.id } })).readAt);
    });
    await t.test("inbound waits on the read row lock and commits its unread count after the read", async () => {
      const f = await fixture(); await inbound(f); const limit = await boundary(f), held = barrier(), release = barrier(), writerStarted = barrier();
      hook = async params => { if (params.model === "Message" && params.action === "updateMany" && params.args.where.conversationId === f.conversation.id) { hook = undefined; held.release(); await release.promise; } };
      const reading = mark(f, limit); await held.promise;
      let writerPid = 0;
      const writing = inboundEventTransaction(peer, async tx => {
        const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; writerPid = row.pid; writerStarted.release();
        return createInboundMessageWithDurableEvent(tx, f.company.id, { conversationId: f.conversation.id, direction: "inbound", body: "Synthetic concurrent", providerMessageId: randomUUID() });
      });
      try {
        await writerStarted.promise;
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const [row] = await observer.$queryRaw<Array<{ blocked: boolean }>>`SELECT cardinality(pg_blocking_pids(${writerPid}::int)) > 0 AS blocked`;
          if (row.blocked) { blocked = true; break; } await pause(10);
        }
        assert(blocked, "inbound must wait on the same conversation row, not race the count");
      } finally { release.release(); }
      await Promise.all([reading, writing]); await assertCount(f, 1);
    });
    await t.test("two operators, stale boundaries and repeated reads preserve timestamps and nonnegative counts", async () => {
      const f = await fixture(); const message = await inbound(f), limit = await boundary(f);
      const second = await db.user.create({ data: { companyId: f.company.id, role: "SUPERVISOR", name: "Second", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      await Promise.all([mark(f, limit), markConversationRead(peer, { session: second as SessionUser, conversationId: f.conversation.id, boundary: limit })]);
      const firstRead = (await db.message.findUniqueOrThrow({ where: { id: message.id } })).readAt;
      await inbound(f); const newest = await boundary(f); const newestAck = await mark(f, newest); const replayRead = await mark(f, limit); await assertCount(f, 0);
      assert(replayRead.lastReadAt > newestAck.lastReadAt);
      assert.deepEqual((await db.message.findUniqueOrThrow({ where: { id: message.id } })).readAt, firstRead);
      assert((await db.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).lastReadAt! >= newest.at);
    });
    await t.test("permissions and company scope are revalidated inside the locked read transaction", async () => {
      const f = await fixture(), other = await fixture(), limit = await boundary(f);
      assert.equal((await readRoute.POST(new NextRequest("http://localhost/api/synthetic/read", { method: "POST" }), { params: Promise.resolve({ id: f.conversation.id }) })).status, 401);
      assert.equal((await readRoute.POST(readRequest(other), { params: Promise.resolve({ id: f.conversation.id }) })).status, 404);
      await assert.rejects(markConversationRead(db, { session: other.session, conversationId: f.conversation.id, boundary: limit }), /NOT_FOUND/);
      const agent = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Agent", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      await db.conversation.update({ where: { id: f.conversation.id }, data: { agentId: f.user.id } });
      await assert.rejects(markConversationRead(db, { session: agent as SessionUser, conversationId: f.conversation.id, boundary: limit }), /FORBIDDEN/);
      assert.equal((await readRoute.POST(readRequest({ ...f, user: agent, session: agent as SessionUser }), { params: Promise.resolve({ id: f.conversation.id }) })).status, 403);
    });
    await t.test("explicit read does not acquire, revoke or transfer native human authority", async () => {
      const f = await fixture();
      const { createConversationAuthorityService } = await import("./conversation-authority.service");
      const authority = createConversationAuthorityService({ db, provider: "postgresql" });
      const s = { companyId: f.company.id, channelId: f.channel.id, conversationId: f.conversation.id };
      await authority.initialize({ ...s, actorUserId: f.user.id, state: "HUMAN", ownerUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_READ_TEST" });
      await inbound(f); const before = await authority.get(s);
      await mark(f, await boundary(f)); await assertCount(f, 0);
      const after = await authority.get(s); assert.deepEqual(after, before);
    });
    await t.test("reading one channel cannot consume unread messages from another conversation of the same contact", async () => {
      const f = await fixture();
      const channel = await db.channel.create({ data: { companyId: f.company.id, name: "Other channel", type: "whatsapp", provider: "meta" } });
      const conversation = await db.conversation.create({ data: { contactId: f.contact.id, channelId: channel.id } });
      const other = { ...f, channel, conversation };
      await inbound(f); await inbound(other); await mark(f, await boundary(f));
      await assertCount(f, 0); await assertCount(other, 1);
    });
    await t.test("PR265 manual delivery does not clear inbound counts while waiting for provider acceptance", async () => {
      const f = await fixture(); await inbound(f); const entered = barrier(), release = barrier(); let sends = 0;
      const input = { session: f.session, channelId: f.channel.id, conversationId: f.conversation.id, intentId: randomUUID(), body: "Synthetic manual" };
      const delivery = createManualTextDelivery({ db, provider: "postgresql" }, async () => { sends++; entered.release(); await release.promise; return { messages: [{ id: randomUUID() }] }; });
      const sending = delivery.send(input); await entered.promise;
      try { await inbound(f, peer); } finally { release.release(); }
      await sending; await delivery.send(input); await assertCount(f, 2); assert.equal(sends, 1);
    });
    await t.test("legacy media/template persistence cannot clear a concurrent inbound", async () => {
      const f = await fixture(); await inbound(f); const entered = barrier(), release = barrier();
      hook = async params => { if (params.model === "Conversation" && params.action === "findUniqueOrThrow" && params.args.where.id === f.conversation.id && params.args.include?.contact) { hook = undefined; entered.release(); await release.promise; } };
      const sending = saveOutboundMessage({ conversationId: f.conversation.id, userId: f.user.id, body: "Synthetic media history", type: "image", providerMessageId: randomUUID() }); await entered.promise;
      try { await inbound(f, peer); } finally { release.release(); }
      await sending; await assertCount(f, 2);
    });
    await t.test("campaign transport waiting for acceptance does not acknowledge the operator inbox", async () => {
      const f = await fixture(); await inbound(f);
      const record = await db.campaign.create({ data: { companyId: f.company.id, channelId: f.channel.id, createdById: f.user.id,
        name: "Synthetic outbound campaign", message: "Synthetic text", messageType: "TEXT", status: "PENDING" } });
      await db.campaignRecipient.create({ data: { campaignId: record.id, contactId: f.contact.id, phone: f.contact.phone } });
      const entered = barrier(), release = barrier(); let sends = 0;
      const priorInterval = process.env.CAMPAIGN_DISPATCH_INTERVAL_SECONDS; process.env.CAMPAIGN_DISPATCH_INTERVAL_SECONDS = "0";
      const forbiddenFetch = globalThis.fetch;
      globalThis.fetch = async request => { assert(String(request).startsWith("https://graph.facebook.com/")); sends++; entered.release(); await release.promise;
        return Response.json({ messages: [{ id: randomUUID() }] }); };
      try {
        const sending = processCampaign(record.id); await entered.promise;
        try { await inbound(f, peer); } finally { release.release(); }
        await sending; await assertCount(f, 2); assert.equal(sends, 1);
        assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: record.id } })).status, "COMPLETED");
      } finally { globalThis.fetch = forbiddenFetch; if (priorInterval === undefined) delete process.env.CAMPAIGN_DISPATCH_INTERVAL_SECONDS; else process.env.CAMPAIGN_DISPATCH_INTERVAL_SECONDS = priorInterval; }
    });
    await t.test("atomic inbound count rolls back with the event and duplicate replay does not increment", async () => {
      const f = await fixture(), id = randomUUID();
      await assert.rejects(inboundEventTransaction(db, async tx => { await createInboundMessageWithDurableEvent(tx, f.company.id, { conversationId: f.conversation.id, direction: "inbound", body: "Synthetic", providerMessageId: id }); throw Error("SYNTHETIC_CHATBOT_ROLLBACK"); }));
      await assertCount(f, 0); const first = await inbound(f);
      await assert.rejects(inboundEventTransaction(db, tx => createInboundMessageWithDurableEvent(tx, f.company.id, { conversationId: f.conversation.id, direction: "inbound", body: "Synthetic", providerMessageId: first.providerMessageId })));
      await assertCount(f, 1);
    });
    await t.test("pre-read inbound does not add unread and explicit reading repairs only the target's negative counter", async () => {
      const f = await fixture();
      await inboundEventTransaction(db, tx => createInboundMessageWithDurableEvent(tx, f.company.id, {
        conversationId: f.conversation.id, direction: "inbound", body: "Synthetic pre-read", readAt: new Date(0), providerMessageId: randomUUID() }));
      await assertCount(f, 0);
      await db.conversation.update({ where: { id: f.conversation.id }, data: { unreadCount: -2 } });
      await mark(f, await boundary(f)); await assertCount(f, 0);
    });
    await t.test("legacy history is handled only by explicit reads and the unread lookup has a bounded index path", async () => {
      const f = await fixture();
      await db.message.createMany({ data: Array.from({ length: 2000 }, (_, index) => ({ conversationId: f.conversation.id, direction: "inbound", body: "Synthetic old history", readAt: new Date(0), createdAt: new Date(index) })) });
      await db.message.create({ data: { conversationId: f.conversation.id, direction: "inbound", body: "Synthetic legacy unread", createdAt: new Date(0) } });
      const indexes = await db.$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE tablename='Message' AND indexname='Message_conversationId_direction_readAt_idx'`;
      assert.equal(indexes.length, 1); assert.match(indexes[0].indexdef, /"conversationId", direction, "readAt"/);
      await db.$executeRawUnsafe('ANALYZE "Message"');
      const plan = await db.$queryRawUnsafe('EXPLAIN (FORMAT JSON) SELECT count(*) FROM "Message" WHERE "conversationId"=$1 AND direction=\'inbound\' AND "readAt" IS NULL', f.conversation.id);
      assert.match(JSON.stringify(plan), /Message_conversationId_direction_readAt_idx/);
      await mark(f, await boundary(f)); await assertCount(f, 0);
    });
    assert.equal(providerCalls, 0);
  } finally { hook = undefined; globalThis.fetch = originalFetch; await peer.$disconnect(); await observer.$disconnect(); await db.$disconnect(); }
});
