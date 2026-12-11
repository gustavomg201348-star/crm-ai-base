// Synthetic local/CI harness only; never imported by runtime code.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";

export async function compactHarness() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.protocol, "postgresql:");assert.equal(url.hostname, "127.0.0.1");
  assert(["5432", "55432"].includes(url.port));assert.equal(url.pathname, "/qevora_compact_mutation_test");
  assert.equal(url.search, "?schema=public");assert(process.env.AUTH_SECRET?.startsWith("synthetic-"));
  const db = new PrismaClient({ log: [{ level: "query", emit: "event" }] }), peer = new PrismaClient();
  (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
  let queries = 0, hydrated = 0, hold: ((params: { model?: string; action: string; args: Record<string, unknown> }, result: unknown) => Promise<void>) | null = null;
  db.$on("query", () => { queries++; });
  const count = (v: unknown): number => {
    if (Array.isArray(v)) return v.reduce((sum, item) => sum + count(item), 0);
    if (!v || typeof v !== "object") return 0;
    return Object.entries(v).reduce((sum, [k, item]) => sum + (k === "messages" && Array.isArray(item) ? item.length : count(item)), 0);
  };
  let failHistoryFor: string | null = null;
  db.$use(async (params, next) => {
    if (failHistoryFor && params.model === "Message" && params.action === "create" && params.args.data.conversationId === failHistoryFor) throw Error("SYNTHETIC_HISTORY_FAILURE");
    const result = await next(params);hydrated += count(result);await hold?.(params, result);return result;
  });
  const oldFetch = globalThis.fetch, transports = { text: 0, media: 0, upload: 0, template: 0 };
  let sendMode: "ok" | "unknown" = "ok";
  globalThis.fetch = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    assert.equal(u.hostname, "graph.facebook.com", "all external transport must be simulated");
    if (u.pathname.endsWith("/media")) {transports.upload++;return Response.json({ id: "synthetic-upload-" + randomUUID() });}
    assert(u.pathname.endsWith("/messages"));const payload = JSON.parse(String(init?.body));
    if (payload.type === "text") transports.text++;else if (payload.type === "template") transports.template++;else transports.media++;
    if (sendMode === "unknown") throw Error("SYNTHETIC_LOST_META_RESPONSE");
    return Response.json({ messages: [{ id: "synthetic-wamid-" + randomUUID() }] });
  };
  const { createSessionToken, sessionCookie } = await import("../src/lib/auth");
  const routes = {
    status: (await import("../src/app/api/conversations/[id]/route")).PATCH,
    detail: (await import("../src/app/api/conversations/[id]/route")).GET,
    text: (await import("../src/app/api/conversations/[id]/messages/route")).POST,
    direct: (await import("../src/app/api/channels/[id]/messages/route")).POST,
    media: (await import("../src/app/api/conversations/[id]/messages/media/route")).POST,
    template: (await import("../src/app/api/conversations/[id]/messages/template/route")).POST,
    tags: (await import("../src/app/api/conversations/[id]/tags/route")).POST,
    removeTag: (await import("../src/app/api/conversations/[id]/tags/[tagId]/route")).DELETE,
    assign: (await import("../src/app/api/conversations/[id]/assign/route")).PATCH,
    unassign: (await import("../src/app/api/conversations/[id]/unassign/route")).PATCH,
    transfer: (await import("../src/app/api/conversations/[id]/transfer/route")).PATCH,
    ai: (await import("../src/app/api/conversations/[id]/ai-mode/route")).PATCH,
    create: (await import("../src/app/api/conversations/route")).POST,
    read: (await import("../src/app/api/conversations/[id]/read/route")).POST,
    contact: (await import("../src/app/api/contacts/[id]/route")).PATCH
  };
  async function fixture(messages = 3) {
    const company = await db.company.create({ data: { name: "Synthetic compact", aiMode: "OFF" } });
    const actor = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Synthetic", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    const other = await db.user.create({ data: { companyId: company.id, role: "AGENT", name: "Synthetic other", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", type: "whatsapp", provider: "meta", status: "ACTIVE", accessToken: "synthetic", phoneNumberId: randomUUID(), wabaId: randomUUID() } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5547999999999", normalizedPhone: "5547999999999" } });
    const c = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, channel: "whatsapp:" + channel.id, status: "OPEN", aiPaused: true } });
    const tag = await db.tag.create({ data: { companyId: company.id, name: "Synthetic compact", color: "#111111" } });
    await db.metaTemplate.create({ data: { companyId: company.id, wabaId: channel.wabaId!, name: "synthetic_compact", language: "pt_BR", category: "UTILITY",
      metaStatus: "APPROVED", operationalStatus: "READY", components: JSON.stringify([{ type: "BODY", text: "Synthetic template" }]) } });
    for (let base = 0; base < messages; base += 1000) await db.message.createMany({ data: Array.from({ length: Math.min(1000, messages - base) }, (_, i) => ({
      id: "synthetic-history:" + c.id + ":" + (base + i), conversationId: c.id, direction: "inbound", body: "SYNTHETIC_HISTORY " + (base + i) + " " + "x".repeat(250),
      type: "text", status: "read", readAt: new Date(1700000000000 + base + i), createdAt: new Date(1700000000000 + base + i) })) });
    return { company, actor, other, channel, contact, c, tag };
  }
  type Route = keyof typeof routes;
  async function call(kind: Route, f: Awaited<ReturnType<typeof fixture>>, data: object | FormData = {}, compact = true,
    actor = f.actor, version = compact ? "compact-v1" : null) {
    const headers = new Headers({ Cookie: sessionCookie.name + "=" + createSessionToken(actor as SessionUser, actor.passwordHash) });
    if (version !== null) headers.set("X-Qevora-Mutation", version);
    if (kind === "read" && compact) headers.set("X-Qevora-Read-Ack", "compact-v1");
    const multipart = data instanceof FormData;if (!multipart) headers.set("content-type", "application/json");
    const method = kind === "detail" ? "GET" : ["status", "assign", "unassign", "transfer", "ai", "contact"].includes(kind) ? "PATCH" : kind === "removeTag" ? "DELETE" : "POST";
    const request = new NextRequest("http://127.0.0.1/api/synthetic", { method, headers, ...(method === "GET" ? {} : { body: multipart ? data : JSON.stringify(data) }) });
    queries = hydrated = 0;const beforeHeap = process.memoryUsage().heapUsed, start = performance.now();
    const response = await routes[kind](request, { params: Promise.resolve({ id: kind === "direct" ? f.channel.id : kind === "contact" ? f.contact.id : f.c.id, tagId: f.tag.id }) });
    const serialized = performance.now();const body = await response.text();const ended = performance.now();
    const metrics = { totalMs: ended - start, responseMs: serialized - start,
      bodyReadMs: ended - serialized, bytes: Buffer.byteLength(body), queries, hydrated, heapDelta: process.memoryUsage().heapUsed - beforeHeap };
    return { response, body: JSON.parse(body), metrics };
  }
  function media(intentId = randomUUID(), reconcileOnly = false) {
    const form = new FormData();form.set("intentId", intentId);
    if (reconcileOnly) form.set("reconcileOnly", "true");else {form.set("file", new File(["%PDF-1.7 SYNTHETIC"], "synthetic.pdf", { type: "application/pdf" }));form.set("caption", "Synthetic caption");}
    return form;
  }
  async function projection(f: Awaited<ReturnType<typeof fixture>>, compact: boolean) {
    const { conversationResponseInclude, mapConversationResponse } = await import("../src/lib/conversations");
    const { conversationMutationResponse } = await import("../src/lib/conversation-mutation-response");
    queries = hydrated = 0;const start = performance.now();
    const row = await db.conversation.findFirstOrThrow({ where: { id: f.c.id, contact: { companyId: f.company.id } }, include: conversationResponseInclude(compact) });
    const queryEnd = performance.now(), conversation = mapConversationResponse(row), mapEnd = performance.now();
    const response = conversationMutationResponse({ conversation }, compact), serializationEnd = performance.now();
    const body = await response.text();
    return { queryMs: queryEnd - start, mapMs: mapEnd - queryEnd, serializationMs: serializationEnd - mapEnd, bytes: Buffer.byteLength(body), queries, hydrated };
  }
  async function sync(f: Awaited<ReturnType<typeof fixture>>) {
    const { getMessageHistory } = await import("../src/lib/message-history.service");queries = hydrated = 0;const start = performance.now();
    const page = await getMessageHistory(db, f.actor as SessionUser, f.c.id, new URLSearchParams());
    const bytes = Buffer.byteLength(JSON.stringify(page));return { totalMs: performance.now() - start, queries, hydrated: page.messages.length, bytes };
  }
  return { db, peer, fixture, call, media, projection, sync, transports, setSendMode(mode: typeof sendMode) { sendMode = mode; },
    setHold(fn: typeof hold) { hold = fn; }, failHistory(id: string | null) { failHistoryFor = id; },
    async close() {globalThis.fetch = oldFetch;await peer.$disconnect();await db.$disconnect();} };
}
