import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, resolve, sep } from "node:path";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { getMessageHistory } from "./message-history.service";
import type { SessionUser } from "./auth";
assert.equal(process.env.MESSAGE_HISTORY_SQLITE_TEST,"1");
assert(process.env.DATABASE_URL?.startsWith("file:"));
const file=resolve(process.env.DATABASE_URL!.slice(5));
assert(file.startsWith(resolve(tmpdir())+sep)); assert.match(basename(file),/^qevora_message_history_test.*\.db$/);

test("SQLite development history preserves keyset ties, incremental arrival and late-insert detection",async()=>{
  const db=new PrismaClient({log:[]});
  try{
    const company=await db.company.create({data:{name:"Synthetic SQLite",aiMode:"OFF"}});
    const actor=await db.user.create({data:{companyId:company.id,name:"Synthetic",role:"ADMIN",email:randomUUID()+"@invalid.test",passwordHash:"synthetic"}});
    const contact=await db.contact.create({data:{companyId:company.id,phone:"SYNTHETIC",name:"Synthetic"}});
    const conversation=await db.conversation.create({data:{contactId:contact.id,unreadCount:3}});
    const prefix=randomUUID();
    for(let i=0;i<120;i++)await db.message.create({data:{id:prefix+":"+String(i).padStart(4,"0"),conversationId:conversation.id,direction:"inbound",body:"Synthetic",createdAt:new Date(1700000000000+Math.floor(i/10))}});
    const read=(params=new URLSearchParams())=>getMessageHistory(db,actor as SessionUser,conversation.id,params);
    const first=await read(); assert.equal(first.messages.length,50);
    let page=first, all=first.messages;
    while(page.page.hasMore){page=await read(new URLSearchParams({before:page.page.nextBeforeCursor!}));all=[...page.messages,...all];}
    assert.equal(all.length,120);assert.equal(new Set(all.map(m=>m.id)).size,120);
    await db.message.create({data:{conversationId:conversation.id,direction:"outbound",body:"Synthetic new",createdAt:new Date(1800000000000)}});
    assert.equal((await read(new URLSearchParams({after:first.page.syncCursor!}))).messages.length,1);
    await db.message.create({data:{conversationId:conversation.id,direction:"inbound",body:"Synthetic late",createdAt:new Date(1700000000001)}});
    await assert.rejects(read(new URLSearchParams({before:first.page.nextBeforeCursor!})),{message:"HISTORY_CHANGED"});
    assert.equal((await db.conversation.findUniqueOrThrow({where:{id:conversation.id}})).unreadCount,3);
  }finally{await db.$disconnect();}
});

test("history links a completed text intent only for its originating operator", async () => {
  const db = new PrismaClient({ log: [] });
  try {
    const company = await db.company.create({ data: { name: "Synthetic identity" } });
    const createAdmin = () =>
      db.user.create({ data: { companyId: company.id, name: "Synthetic", role: "ADMIN",
        email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    const [actor, other] = await Promise.all([createAdmin(), createAdmin()]);
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic" } });
    const contact = await db.contact.create({ data: { companyId: company.id, phone: "SYNTHETIC", name: "Synthetic" } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id } });
    const read = (viewer = actor, params = new URLSearchParams()) => getMessageHistory(db, viewer as SessionUser, conversation.id, params);
    const initial = await read();
    const body = "Identical synthetic text";
    const unrelated = await db.message.create({ data: { conversationId: conversation.id, body, type: "text", senderType: "agent", direction: "outbound" } });
    const linked = await db.message.create({ data: { conversationId: conversation.id, body, type: "text", senderType: "agent", direction: "outbound" } });
    const intentId = randomUUID();
    await db.manualTextSendIntent.create({ data: { intentId, companyId: company.id, channelId: channel.id,
      actorUserId: actor.id, contactId: contact.id, conversationId: conversation.id, messageId: linked.id, status: "COMPLETED",
      body, fingerprint: "synthetic-secret-fingerprint", destinationDigest: "synthetic-secret-destination" } });
    const delta = await read(actor, new URLSearchParams({ after: initial.page.syncCursor! }));
    assert.equal(delta.messages.find(message => message.id === linked.id)?.manualTextIntentId, intentId);
    assert.equal(delta.messages.find(message => message.id === unrelated.id)?.manualTextIntentId, undefined);
    const refreshed = await read(actor, new URLSearchParams({ ids: linked.id }));
    assert.equal(refreshed.messages[0].manualTextIntentId, intentId);
    const otherView = await read(other);
    assert.equal(otherView.messages.length, 2);
    assert(otherView.messages.every(message => !Object.hasOwn(message, "manualTextIntentId")));
    assert(!JSON.stringify(delta).includes("synthetic-secret"));
  } finally { await db.$disconnect(); }
});
