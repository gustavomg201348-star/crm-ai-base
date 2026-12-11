// Synthetic local/CI harness. Never imported by operational code.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { performance } from "node:perf_hooks";
import type { CampaignAnalyticsFilters } from "../src/lib/campaign-analytics-policy";

export async function analyticsHarness() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(process.env.CAMPAIGN_ANALYTICS_BENCHMARK, "synthetic-only");
  assert.equal(url.protocol, "postgresql:");assert.equal(url.hostname, "127.0.0.1");
  assert(["5432", "55432"].includes(url.port));assert(["/qevora_analytics_stability_test", "/qevora_analytics_benchmark"].includes(url.pathname));
  assert.equal(url.search, "?schema=public");assert(process.env.AUTH_SECRET?.startsWith("synthetic-"));
  const client = new PrismaClient({ log: [{ level: "query", emit: "event" }] }), peer = new PrismaClient();
  let transactionTimes: number[] = [];
  const db = new Proxy(client, { get(target, key, receiver) {
    if (key !== "$transaction") return Reflect.get(target, key, receiver);
    return async (...args: unknown[]) => {
      const start = performance.now();
      try { return await Reflect.apply(target.$transaction, target, args); }
      finally { transactionTimes.push(performance.now() - start); }
    };
  } });
  (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
  let queries: Array<{ query: string; params: string; duration: number }> = [];
  client.$on("query", e => { queries.push({ query: e.query, params: e.params, duration: e.duration }); });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Error("REAL_PROVIDER_TRANSPORT_FORBIDDEN"); };
  const now = new Date("2026-12-11T15:00:00.000Z");
  const { analyticsFilters } = await import("../src/lib/campaign-analytics-policy");
  const { campaignAnalytics } = await import("../src/lib/campaign-analytics.service");
  async function fixture(size: number, interactions = true) {
    assert(Number.isSafeInteger(size) && size > 0 && size <= 100_000);
    const prefix = "analytics-synthetic-" + randomUUID();
    const company = await db.company.create({ data: { name: "Synthetic analytics", aiMode: "OFF", cltChatbotEnabled: false } });
    const user = await db.user.create({ data: { companyId: company.id, name: "Synthetic analytics operator", role: "ADMIN",
      email: prefix + "@invalid.test", passwordHash: "synthetic-analytics" } });
    const channels = await Promise.all((interactions ? [0, 1] : [0]).map(i => db.channel.create({ data: { id: prefix + "-channel-" + i, companyId: company.id,
      name: "Synthetic channel " + i, type: "whatsapp", provider: "meta", status: "ACTIVE", phoneNumberId: prefix + i } })));
    const campaigns = await Promise.all((interactions ? [0, 1, 2, 3] : [0]).map(i => db.campaign.create({ data: { id: prefix + "-campaign-" + i, companyId: company.id,
      channelId: channels[i % channels.length].id, name: "Synthetic campaign " + i, message: "Synthetic template", messageType: "TEMPLATE",
      templateName: "synthetic_shared_" + i % 2, status: i % 2 ? "RUNNING" : "PAUSED", createdAt: new Date(now.getTime() - i * 1000) } })));
    const perCampaign = Math.ceil(size / campaigns.length), contactId = (i: number) => prefix + "-contact-" + i;
    const conversationId = (i: number, channel: number) => prefix + "-conversation-" + i + "-" + channel;
    for (let start = 0; start < perCampaign; start += 500) {
      const indices = Array.from({ length: Math.min(500, perCampaign - start) }, (_, i) => start + i);
      await db.contact.createMany({ data: indices.map(i => ({ id: contactId(i), companyId: company.id,
        name: "Synthetic contact " + i, phone: "55000" + String(i).padStart(8, "0") })) });
      await db.conversation.createMany({ data: indices.flatMap(i => channels.map((channel, j) => ({ id: conversationId(i, j),
        contactId: contactId(i), channelId: channel.id, status: "PENDING", aiPaused: true, inboundEventSequence: BigInt(size + 1) }))) });
    }
    for (let start = 0; start < size; start += 500) {
      const indices = Array.from({ length: Math.min(500, size - start) }, (_, i) => start + i);
      const rows = indices.map(i => {
        const campaignIndex = Math.floor(i / perCampaign), local = i % perCampaign, channelIndex = campaignIndex % channels.length;
        const at = new Date(now.getTime() - (interactions ? (i % 6) * 86400_000 + 600_000 : 60_000));
        const sent = !interactions || i % 10 >= 3, read = sent && i % (interactions ? 4 : 3) === 0;
        const delivered = interactions && (read || sent && i % 3 === 0);
        return { i, campaign: campaigns[campaignIndex], channel: channels[channelIndex], contact: contactId(local),
          conversation: conversationId(local, channelIndex), at, sent, read, delivered,
          providerId: sent ? prefix + "-outbound-" + i : null,
          status: !sent ? ["PENDING", "FAILED", "CANCELED"][i % 10] : delivered ? "DELIVERED" : "SENT" };
      });
      await db.campaignRecipient.createMany({ data: rows.map(r => ({ id: prefix + "-recipient-" + r.i, campaignId: r.campaign.id,
        contactId: r.contact, conversationId: r.conversation, phone: "synthetic-not-routable", status: r.status,
        providerMessageId: r.providerId, sentAt: r.sent ? r.at : null, deliveredAt: r.delivered ? r.at : null,
        failedAt: r.status === "FAILED" ? r.at : null, createdAt: r.at })) });
      await db.message.createMany({ data: rows.filter(r => r.sent).map(r => ({ id: prefix + "-source-" + r.i,
        conversationId: r.conversation, direction: "outbound", senderType: "agent", type: "template", body: "Synthetic template",
        templateName: r.campaign.templateName, templateVariables: JSON.stringify({ buttons: [{ type: "QUICK_REPLY", text: "Synthetic option" }] }),
        status: interactions && r.read ? "read" : r.delivered ? "delivered" : "sent", providerMessageId: r.providerId,
        readAt: r.read ? new Date(r.at.getTime() + 1000) : null, createdAt: r.at })) });
      const replies = interactions ? rows.filter(r => r.sent && r.i % 3 === 0) : [];
      if (replies.length) {
        await db.message.createMany({ data: replies.map(r => {
          const inboundId = prefix + "-inbound-" + r.i, button = r.i % 2 === 0;
          return { id: inboundId, conversationId: r.conversation, direction: "inbound", senderType: "customer",
            type: button ? "button" : "text", body: "Synthetic interaction", providerMessageId: inboundId,
            replyToProviderMessageId: r.providerId, createdAt: new Date(r.at.getTime() + 5000),
            metaReplySnapshot: JSON.stringify({ version: 1, companyId: company.id, channelId: r.channel.id,
              conversationId: r.conversation, contactId: r.contact, providerMessageId: inboundId, contextProviderMessageId: r.providerId,
              contentDigest: createHash("sha256").update(inboundId).digest("hex"), metadata: { interactionType: button ? "TEMPLATE_BUTTON" : "TEXT",
                ...(button ? { optionId: "synthetic-option", optionTitle: "Synthetic option" } : {}) } }) };
        }) });
        await db.conversationInboundEvent.createMany({ data: replies.map(r => ({ id: prefix + "-event-" + r.i,
          companyId: company.id, contactId: r.contact, channelId: r.channel.id, conversationId: r.conversation,
          messageId: prefix + "-inbound-" + r.i, sequence: BigInt(r.i + 1), createdAt: new Date(r.at.getTime() + 5000),
          provenanceKind: "META_WEBHOOK_HMAC_SHA256_VERIFIED", provenanceVersion: 1 })) });
      }
    }
    return { size, company, user, channels, campaigns, prefix };
  }
  const filters = (extra: Record<string, string> = {}) => analyticsFilters(new URLSearchParams({ period: "7d", ...extra }), now);
  function failure(error: unknown) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) return { errorClass: "PRISMA", prismaCode: error.code,
      sqlState: error.meta?.code === "57014" ? "57014" : null };
    return { errorClass: error instanceof Error && error.message === "EXPORT_LIMIT" ? "EXPORT_LIMIT" : "INTERNAL", prismaCode: null, sqlState: null };
  }
  async function measured(run: () => Promise<unknown>) {
    queries = [];transactionTimes = [];const heap = process.memoryUsage().heapUsed, start = performance.now();
    try {const data = await run();const queryElapsedMs = performance.now() - start, json = JSON.stringify(data);
      return { data, metrics: { ok: true as const, queryElapsedMs, transactionMs: transactionTimes.reduce((a, b) => a + b, 0), totalMs: performance.now() - start, bytes: Buffer.byteLength(json),
        heapDelta: process.memoryUsage().heapUsed - heap, queryCount: queries.length, queries: queries.map(q => ({ durationMs: q.duration })) }, sql: [...queries] };
    } catch (error) {return { data: null, metrics: { ok: false as const, totalMs: performance.now() - start, transactionMs: transactionTimes.reduce((a, b) => a + b, 0),
      queryCount: queries.length, heapDelta: process.memoryUsage().heapUsed - heap,
      queries: queries.map(q => ({ durationMs: q.duration })), ...failure(error) }, sql: [...queries] };}
  }
  async function explain(query: Prisma.Sql) {
    return db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout='10000ms'`;
      return tx.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
    }, { maxWait: 2000, timeout: 20000 });
  }
  return { db, peer, fixture, filters, now, campaignAnalytics, measured, explain, failure,
    async analyze() { for (const table of ["Company", "Contact", "Conversation", "Channel", "Campaign", "CampaignRecipient", "Message", "ConversationInboundEvent", "ChatbotReplyCorrelation"])
      await db.$executeRawUnsafe(`ANALYZE "${table}"`); },
    async close() {globalThis.fetch = originalFetch;await peer.$disconnect();await db.$disconnect();} };
}

type FixtureIdentity = { prefix: string; channels: Array<{ id: string }>; campaigns: Array<{ id: string }> };
/** Only test identities are normalized; all fields, values, array order and dates are compared. */
export function analyticsGoldenDigest(data: unknown, f: FixtureIdentity) {
  const aliases = [...f.channels.map((c, i) => [c.id, "channel-" + i]), ...f.campaigns.map((c, i) => [c.id, "campaign-" + i])];
  function canonical(value: unknown): unknown {
    if (typeof value === "string") {
      for (const [id, alias] of aliases) value = (value as string).replaceAll(id, alias);
      return (value as string).replaceAll(f.prefix, "synthetic");
    }
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
    return value;
  }
  return createHash("sha256").update(JSON.stringify(canonical(JSON.parse(JSON.stringify(data))))).digest("hex");
}

export function analyticsEquivalenceCases(f: FixtureIdentity) {
  const cases: Array<{ name: string; query: Record<string, string> }> = [];
  for (const period of ["today", "7d", "30d"]) {
    for (const status of ["ALL", "SENT", "DELIVERED", "READ", "FAILED", "PENDING", "CANCELED", "NO_RECEIPT"])
      cases.push({ name: period + "/status/" + status, query: { period, status } });
    for (const interaction of ["CLICKED", "TEXT_REPLY", "INTERACTED", "NO_INTERACTION", "IDENTIFIED", "ADDITIONAL_READ"])
      cases.push({ name: period + "/interaction/" + interaction, query: { period, interaction } });
  }
  for (const [i, campaign] of Array.from(f.campaigns.entries())) cases.push({ name: "campaign/" + i, query: { campaignId: campaign.id } });
  for (const [i, channel] of Array.from(f.channels.entries())) cases.push({ name: "channel/" + i, query: { channelId: channel.id } });
  for (const templateName of ["synthetic_shared_0", "synthetic_shared_1"]) cases.push({ name: "template/" + templateName, query: { templateName } });
  cases.push({ name: "combined", query: { period: "30d", channelId: f.channels[0].id, templateName: "synthetic_shared_0", status: "SENT", interaction: "INTERACTED" } },
    { name: "search", query: { search: "Synthetic contact 1" } }, { name: "empty-search", query: { search: "%_literal" } },
    { name: "next-pages", query: { page: "1", groupPage: "1" } });
  return cases;
}
