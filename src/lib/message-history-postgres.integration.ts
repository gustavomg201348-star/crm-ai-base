import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "./auth";
const url = new URL(process.env.DATABASE_URL ?? "file:invalid");
assert.equal(process.env.MESSAGE_HISTORY_POSTGRES_TEST, "1"); assert.equal(url.protocol, "postgresql:"); assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_ci"); assert.equal(url.search, "?schema=public"); assert.equal(url.username, "qevora_ci"); assert.equal(url.password, "qevora_ci_password");
assert(["55432", "5432"].includes(url.port)); if (url.port === "5432") { assert.equal(process.env.CI, "true"); assert.equal(process.env.GITHUB_ACTIONS, "true"); }
const barrier = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };
test("read-only history pagination, compatibility, late arrivals and bounded projections on PostgreSQL", { timeout: 180000 }, async t => {
  const { PrismaClient } = await import("@prisma/client"), { prisma: db } = await import("./db"); const peer = new PrismaClient({ log: [] });
  const history = await import("../app/api/conversations/[id]/messages/history/route"), detail = await import("../app/api/conversations/[id]/route");
  const { createSessionToken } = await import("./auth"), { conversationInclude, mapConversation } = await import("./conversations");
  let after: ((p: Prisma.MiddlewareParams) => Promise<void>) | undefined;
  const selections: Prisma.MiddlewareParams[] = [];
  db.$use(async (p, next) => { if (p.model === "Message" && p.action === "findMany") selections.push(p); const r = await next(p); await after?.(p); return r; });
  const fetch = globalThis.fetch; globalThis.fetch = async () => { throw Error("REAL_PROVIDER_FORBIDDEN"); };
  async function fixture(n = 0) {
    const company = await db.company.create({ data: { name: "Synthetic history", aiMode: "OFF" } });
    const admin = await db.user.create({ data: { companyId: company.id, name: "Synthetic admin", email: randomUUID()+"@invalid.test", role: "ADMIN", passwordHash: "synthetic-hash" } });
    const agent = await db.user.create({ data: { companyId: company.id, name: "Synthetic agent", email: randomUUID()+"@invalid.test", role: "AGENT", passwordHash: "synthetic-hash" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "SYNTHETIC" } });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic Meta", provider: "meta", type: "whatsapp" } });
    const c = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, unreadCount: 7, lastReadAt: new Date(1) } });
    const prefix = randomUUID(), ids = Array.from({ length: n }, (_, i) => prefix+":"+String(i).padStart(6,"0"));
    if (n) await db.message.createMany({ data: ids.map((id,i) => ({ id, conversationId: c.id, direction: i%2 ? "outbound" : "inbound", body: "Synthetic message "+i,
      createdAt: new Date(1700000000000+Math.floor(i/10)*1000), status: i%3 ? "read" : "sent", senderType: i%2 ? "agent" : "customer", readAt: i%3 ? new Date(2) : null })) });
    return { company, admin, agent, contact, channel, c, ids };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const ctx = (f: Fixture) => ({ params: Promise.resolve({ id: f.c.id }) });
  const req = (f: Fixture, query = "", actor = f.admin) => new NextRequest("http://localhost/api/conversations/"+f.c.id+"/messages/history"+(query ? "?"+query : ""), {
    headers: { cookie: "crm_session="+createSessionToken(actor as SessionUser, actor.passwordHash) } });
  const read = async (f: Fixture, query = "", actor = f.admin) => { const r = await history.GET(req(f,query,actor), ctx(f)); assert.equal(r.status,200,await r.clone().text()); assert.equal(r.headers.get("cache-control"),"no-store"); return r.json(); };
  const q = (name: string, token: string, limit = 50) => new URLSearchParams({ [name]: token, limit: String(limit) }).toString();
  try {
    await t.test("resolved history is paginated for current assignee and revoked upon transfer", async () => {
      const f = await fixture(4), other = await fixture(1);
      await db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.agent.id } });
      const prior = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id, agentId: f.admin.id, status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const otherChannel = await db.channel.create({ data: { companyId: f.company.id, name: "Other synthetic", provider: "meta", type: "whatsapp" } });
      const different = await db.conversation.create({ data: { contactId: f.contact.id, channelId: otherChannel.id, status: "RESOLVED" } });
      const later = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id, status: "RESOLVED", createdAt: new Date("2100-01-01T00:00:00Z") } });
      const oldIds = Array.from({ length: 80 }, () => randomUUID());
      await db.message.createMany({ data: oldIds.map((id, index) => ({ id, conversationId: prior.id, direction: "inbound", body: "Synthetic prior", createdAt: new Date(1600000000000 + index) })) });
      await db.message.update({ where: { id: oldIds[0] }, data: { type: "template", mediaUrl: "https://private.invalid/synthetic" } });
      await db.message.update({ where: { id: oldIds[1] }, data: { type: "image", mediaId: "synthetic-media", mediaUrl: "https://private.invalid/synthetic" } });
      await db.message.create({ data: { conversationId: different.id, direction: "inbound", body: "EXCLUDED_CHANNEL_SYNTHETIC" } });
      await db.message.create({ data: { conversationId: later.id, direction: "inbound", body: "EXCLUDED_FUTURE_SYNTHETIC" } });
      const first = await read(f, "", f.agent); let page = first, all = [...first.messages];
      while (page.page.hasMore) { page = await read(f, q("before", page.page.nextBeforeCursor), f.agent); all = [...page.messages, ...all]; }
      assert.equal(all.length, 84); assert.equal(new Set(all.map((m: { id: string }) => m.id)).size, 84);
      assert.equal(all.filter((m: { historicalConversation?: boolean }) => m.historicalConversation).length, 80);
      assert.equal(new Set(all.filter((m: { historicalConversation?: boolean }) => m.historicalConversation).map((m: { historicalSegmentId: string }) => m.historicalSegmentId)).size, 1);
      assert.equal(all.find((m: { id: string }) => m.id === oldIds[0]).historicalSegmentId, prior.id);
      assert.equal(all.find((m: { id: string }) => m.id === oldIds[0]).historicalMediaUnavailable, true);
      assert.equal(all.find((m: { id: string }) => m.id === oldIds[1]).historicalMediaUnavailable, false);
      assert(!JSON.stringify(all).includes("private.invalid"));
      assert(!JSON.stringify(all).includes("EXCLUDED_CHANNEL_SYNTHETIC"));
      assert(!JSON.stringify(all).includes("EXCLUDED_FUTURE_SYNTHETIC"));
      assert.equal((await history.GET(req(f, "", other.admin), ctx(f))).status, 404);
      await db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.admin.id } });
      assert.equal((await history.GET(req(f, q("before", first.page.nextBeforeCursor), f.agent), ctx(f))).status, 403);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: prior.id } })).status, "RESOLVED");
    });
    await t.test("empty and one-message conversations; empty sync discovers the first message", async () => {
      const f=await fixture(), empty=await read(f); assert.deepEqual(empty.messages,[]); assert.equal(empty.page.hasMore,false); assert(empty.page.syncCursor);
      await peer.message.create({ data: { conversationId:f.c.id,direction:"inbound",body:"Synthetic first" } });
      const delta=await read(f,q("after",empty.page.syncCursor)); assert.equal(delta.messages.length,1); assert.equal(delta.page.hasMore,false);
      const repeated=await read(f,q("after",delta.page.syncCursor)); assert.deepEqual(repeated.messages,[]);
      const one=await read(f); assert.equal(one.messages.length,1); assert.equal(one.page.nextBeforeCursor,null);
    });
    await t.test("first/intermediate/last pages contain every ID exactly once with tied timestamps in chronological order", async () => {
      const f=await fixture(156), first=await read(f); assert.equal(first.messages.length,50); let page=first, all=first.messages;
      while(page.page.hasMore){page=await read(f,q("before",page.page.nextBeforeCursor)); all=[...page.messages,...all];}
      const expected=await db.message.findMany({where:{conversationId:f.c.id},orderBy:[{createdAt:"asc"},{id:"asc"}],select:{id:true}});
      assert.deepEqual(all.map((m:{id:string})=>m.id),expected.map(m=>m.id)); assert.equal(new Set(all.map((m:{id:string})=>m.id)).size,156); assert.equal(page.messages.length,6);
      const replay=await read(f,q("before",first.page.nextBeforeCursor)); assert.deepEqual(replay.messages,(await read(f,q("before",first.page.nextBeforeCursor))).messages);
    });
    await t.test("concurrent inbound/outbound after the frozen head do not disturb older pages and incremental drain is bounded", async () => {
      const f=await fixture(80), first=await read(f);
      await peer.message.createMany({data:Array.from({length:121},(_,i)=>({conversationId:f.c.id,id:randomUUID(),direction:i%2?"outbound":"inbound",body:"Synthetic live",createdAt:new Date(1800000000000+i)}))});
      assert.equal((await read(f,q("before",first.page.nextBeforeCursor))).messages.length,30);
      let delta=await read(f,q("after",first.page.syncCursor)), ids=delta.messages.map((m:{id:string})=>m.id); assert.equal(delta.page.syncCursor,null);
      while(delta.page.hasMore){delta=await read(f,q("after",delta.page.nextAfterCursor)); ids.push(...delta.messages.map((m:{id:string})=>m.id));}
      assert.equal(ids.length,121); assert.equal(new Set(ids).size,121); assert(delta.page.syncCursor); assert.equal((await read(f,q("after",delta.page.syncCursor))).messages.length,0);
    });
    await t.test("late backdated insertions trigger explicit 409/restart rather than a silent omission", async () => {
      const f=await fixture(120), first=await read(f);
      const late=await peer.message.create({data:{conversationId:f.c.id,direction:"inbound",body:"Synthetic late",createdAt:new Date(1700000000500)}});
      for(const [name,token] of [["before",first.page.nextBeforeCursor],["after",first.page.syncCursor]]){
        const r=await history.GET(req(f,q(name,token)),ctx(f)); assert.equal(r.status,409); assert.equal((await r.json()).error,"HISTORY_CHANGED");
      }
      let p=await read(f), ids=p.messages.map((m:{id:string})=>m.id); while(p.page.hasMore){p=await read(f,q("before",p.page.nextBeforeCursor));ids.push(...p.messages.map((m:{id:string})=>m.id));}
      assert.equal(ids.length,121); assert(ids.includes(late.id)); assert.equal(new Set(ids).size,121);
    });
    await t.test("one repeatable-read cut during concurrent insertion; the following page detects the changed range", async () => {
      const f=await fixture(70), entered=barrier(), release=barrier();
      after=async p=>{if(p.action==="queryRaw"&&JSON.stringify(p.args).includes("LIMIT 1")){after=undefined;entered.release();await release.promise;}};
      const reading=read(f); await entered.promise;
      try{await peer.message.create({data:{conversationId:f.c.id,direction:"outbound",body:"Synthetic late commit",createdAt:new Date(1700000000100)}});}finally{release.release();}
      const page=await reading; assert.equal(page.messages.length,50); assert.equal((await history.GET(req(f,q("before",page.page.nextBeforeCursor)),ctx(f))).status,409);
    });
    await t.test("quotes outside the page, media/templates/buttons, metadata and refresh preserve the legacy DTO", async () => {
      const f=await fixture(130); const types=["text","audio","image","video","document","template","interactive"];
      for(let i=0;i<types.length;i++)await db.message.update({where:{id:f.ids[120+i]},data:{type:types[i],mediaId:"synthetic-media",mediaUrl:"https://example.invalid/synthetic",
        fileName:"synthetic-file",mimeType:"synthetic/type",templateName:"synthetic_template",templateLanguage:"pt_BR",templateVariables:'["synthetic"]',
        replyToMessageId:f.ids[0],replyToProviderMessageId:"synthetic-provider",senderType:i%2?"ai":"agent"}});
      selections.length=0; const first=await read(f);
      const legacy=mapConversation(await db.conversation.findUniqueOrThrow({where:{id:f.c.id},include:conversationInclude}));
      for(const message of first.messages)assert.deepEqual(message,JSON.parse(JSON.stringify(legacy.messages.find(m=>m.id===message.id))));
      assert.equal(first.messages.find((m:{id:string})=>m.id===f.ids[120]).replyTo.id,f.ids[0]);
      for(const select of selections){assert(!select.args.select?.genericTemplateSnapshot);assert(!select.args.select?.metaReplySnapshot);assert.equal(select.args.where.conversationId,f.c.id);}
      await db.message.update({where:{id:f.ids[120]},data:{status:"read",readAt:new Date(10)}});
      const refreshed=await read(f,new URLSearchParams([['ids',f.ids[120]],['ids',f.ids[0]]]).toString()); assert.equal(refreshed.mode,"refresh"); assert.equal(refreshed.messages.at(-1).status,"read"); assert.equal(refreshed.page.syncCursor,null);
    });
    await t.test("foreign/cross-conversation quote content is never hydrated or returned", async () => {
      const f=await fixture(2), other=await fixture(1); await db.message.update({where:{id:other.ids[0]},data:{body:"FOREIGN_SECRET_SYNTHETIC"}});
      await db.message.update({where:{id:f.ids[1]},data:{replyToMessageId:other.ids[0],replyPreviewBody:"Own saved preview",replyPreviewType:"text"}});
      selections.length=0; const result=await read(f);assert(!JSON.stringify(result).includes("FOREIGN_SECRET_SYNTHETIC"));assert.equal(result.messages[1].replyTo.id,null);
      assert(selections.every(p=>p.args.where.conversationId===f.c.id));
    });
    await t.test("auth/company/agent/channel binding and cursor scope remain enforced on every request", async () => {
      const f=await fixture(70), other=await fixture(2), first=await read(f);
      assert.equal((await history.GET(new NextRequest("http://localhost/api/history"),ctx(f))).status,401);
      assert.equal((await history.GET(req(f,"",other.admin),ctx(f))).status,404);
      assert.equal((await history.GET(req(other,q("before",first.page.nextBeforeCursor)),ctx(other))).status,400);
      await db.conversation.update({where:{id:f.c.id},data:{agentId:f.admin.id}});
      assert.equal((await history.GET(req(f,"",f.agent),ctx(f))).status,403);
      await db.conversation.update({where:{id:f.c.id},data:{agentId:f.agent.id}}); assert.equal((await read(f,"",f.agent)).messages.length,50);
      const supervisor=await db.user.create({data:{companyId:f.company.id,role:"SUPERVISOR",name:"Synthetic",email:randomUUID()+"@invalid.test",passwordHash:"synthetic"}});
      assert.equal((await read(f,"",supervisor)).messages.length,50);
      assert.equal((await history.GET(req(f,q("before",first.page.nextBeforeCursor),f.agent),ctx(f))).status,400);
      await db.conversation.update({where:{id:f.c.id},data:{channelId:other.channel.id}}); assert.equal((await history.GET(req(f),ctx(f))).status,404);
    });
    await t.test("legacy detail remains complete; explicit metadata performs no Message hydration and reads never change unread state", async () => {
      const f=await fixture(150), before=await db.conversation.findUniqueOrThrow({where:{id:f.c.id}}), readAt=await db.message.findMany({where:{conversationId:f.c.id},select:{id:true,readAt:true}});
      const response=await detail.GET(req(f),ctx(f)); assert.equal((await response.json()).conversation.messages.length,150);
      selections.length=0; const metadata=await detail.GET(new NextRequest(req(f).url+"?history=none",{headers:req(f).headers}),ctx(f));
      const body=await metadata.json(); assert.deepEqual(body.conversation.messages,[]); assert.equal(body.messageHistory.version,"message-history.v1"); assert.equal(selections.length,0);
      await read(f); await read(f,new URLSearchParams({ids:f.ids[0]}).toString());
      assert.deepEqual(await db.conversation.findUniqueOrThrow({where:{id:f.c.id}}),before);assert.deepEqual(await db.message.findMany({where:{conversationId:f.c.id},select:{id:true,readAt:true}}),readAt);
    });
    await t.test("HTTP limits, malformed cursors, refresh scope and unavailable database fail closed", async () => {
      const f=await fixture(130), other=await fixture(1);
      assert.equal((await read(f,"limit=100")).messages.length,100);
      for(const query of ["limit=101","limit=0","before=invalid","after=invalid","limit=50&limit=50","ids=a&after=b"]){
        const response=await history.GET(req(f,query),ctx(f)); assert.equal(response.status,400);assert.equal(response.headers.get("cache-control"),"no-store");
      }
      assert.equal((await history.GET(req(f,new URLSearchParams({ids:other.ids[0]}).toString()),ctx(f))).status,404);
      const original=db.$transaction;
      db.$transaction=async ()=>{throw Error("SYNTHETIC_SQL_PII_MUST_NOT_LEAK");};
      try{const response=await history.GET(req(f),ctx(f));assert.equal(response.status,503);assert.deepEqual(await response.json(),{error:"HISTORY_UNAVAILABLE"});}
      finally{db.$transaction=original;}
    });
  }finally{after=undefined;globalThis.fetch=fetch;await peer.$disconnect();await db.$disconnect();}
});
