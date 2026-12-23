import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NextRequest, NextResponse } from "next/server";
import ts from "typescript";
import { canAccessHistoricalConversation } from "./historical-conversation-access";
import { canAccessConversation } from "./permissions";

test("historical media requires a live same-tenant, contact and channel binding", async () => {
  const session = { id: "agent", companyId: "company", role: "AGENT" };
  const previous = { id: "old", contactId: "contact", channelId: "channel", status: "RESOLVED", agentId: "other",
    createdAt: new Date("2020-01-01T00:00:00Z"), contact: { companyId: "company" }, channelRef: { provider: "meta" } };
  const current = { id: "current", contactId: "contact", channelId: "channel", status: "PENDING", agentId: "agent",
    createdAt: new Date("2021-01-01T00:00:00Z"), contact: { companyId: "company" } };
  let lookups = 0, revoke = false, revokeSession = false, online = true, expired = false;
  const db = { message: { findFirst: async () => ({ id: "message", mediaId: "synthetic", conversationId: previous.id,
    fileName: "synthetic.bin", mimeType: "application/octet-stream", conversation: previous }) },
    conversation: { findFirst: async ({ where }: { where: { id: string } }) => where.id === current.id ? current : previous },
    channel: { findFirst: async () => ({ id: "channel", accessToken: "synthetic" }) } };
  const dependencies: Record<string, unknown> = { "next/server": { NextResponse },
    "@/lib/auth": { getSessionFromRequest: async () => online ? session : null,
      sessionCookie: { name: "crm_session" }, validateSessionToken: async () => online ? { user: session } : null },
    "@/lib/channel-secrets": { resolveChannelAccessToken: () => "synthetic" },
    "@/lib/conversation-channel.service": { isOpenCreditConversation: () => false, openCreditChannelRef: {}, resolveConversationChannelId: () => "channel" },
    "@/lib/db": { prisma: db }, "@/lib/permissions": { canAccessConversation },
    "@/lib/historical-conversation-access": { canAccessHistoricalConversation },
    "@/lib/http-error-response": { publicErrorResponse: ({ status }: { status: number }) => NextResponse.json({ error: "FORBIDDEN" }, { status }) },
    "@/lib/safe-logger": { safeLogError: () => {} } };
  const compiled = ts.transpileModule(readFileSync("src/app/api/messages/[id]/media/route.ts", "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const loaded = { exports: {} as { GET(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<Response> } };
  new Function("require", "module", "exports", compiled)((name: string) => {
    assert.ok(Object.hasOwn(dependencies, name), "unexpected dependency"); return dependencies[name];
  }, loaded, loaded.exports);
  const original = globalThis.fetch;
  globalThis.fetch = async () => { lookups++; if (expired) return Response.json({}, { status: 404 }); if (lookups % 2) return Response.json({ url: "https://synthetic.invalid/file" });
    if (revoke) current.agentId = "other"; if (revokeSession) online = false; return new Response("synthetic"); };
  const request = () => new NextRequest("https://synthetic.invalid/api/messages/message/media?conversationId=current");
  const get = () => loaded.exports.GET(request(), { params: Promise.resolve({ id: "message" }) });
  try {
    const ok = await get(); assert.equal(ok.status, 200); assert.equal(ok.headers.get("cache-control"), "private, no-store");
    current.channelId = "foreign"; assert.equal((await get()).status, 403); assert.equal(lookups, 2); current.channelId = "channel";
    current.contactId = "foreign"; assert.equal((await get()).status, 403); current.contactId = "contact";
    current.contact.companyId = "foreign"; assert.equal((await get()).status, 403); current.contact.companyId = "company";
    revoke = true; assert.equal((await get()).status, 403); revoke = false; current.agentId = "agent";
    revokeSession = true; assert.equal((await get()).status, 403); revokeSession = false; online = true;
    expired = true; const unavailable = await get(); assert.equal(unavailable.status, 500); assert(!JSON.stringify(await unavailable.json()).includes("synthetic.invalid")); expired = false;
    online = false; assert.equal((await get()).status, 401);
  } finally { globalThis.fetch = original; }
});
