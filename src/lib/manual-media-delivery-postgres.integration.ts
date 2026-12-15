import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { createManualMediaDelivery, ManualMediaDeliveryError, MEDIA_UPLOAD_REUSE_MS, MEDIA_DISPATCH_TIMEOUT_MS, type ManualMediaInput, type ManualMediaTransport } from "./manual-media-delivery";
import { prisma as db } from "./db";
import type { SessionUser } from "./auth";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_manual_media_test");assert(!url.searchParams.has("host"));
const peer = new PrismaClient({ log: [] });
const barrier = () => { let resolve!: () => void;const promise = new Promise<void>(done => { resolve = done; });return { promise, resolve }; };
const errorCode = (code: string) => (error: unknown) => error instanceof ManualMediaDeliveryError && error.code === code;
test("durable manual media on disposable real PostgreSQL", { timeout: 120000 }, async t => {
  let failMessage: string | null = null, failReceipt: string | null = null;
  let finalAuthorityChange: (() => Promise<void>) | null = null, dispatchArmed = false;
  db.$use(async (params, next) => {
    if (failMessage && params.model === "Message" && params.action === "create" && params.args.data.conversationId === failMessage) throw Error("SYNTHETIC_POST_ACCEPTANCE_WRITE_FAILURE");
    if (failReceipt && params.model === "ManualMediaSendIntent" && params.action === "updateMany" && params.args.where.id === failReceipt && params.args.data.status === "ACCEPTED") throw Error("SYNTHETIC_RECEIPT_FAILURE");
    const result = await next(params);
    if (finalAuthorityChange && params.model === "ManualMediaSendIntent" && params.action === "updateMany" && params.args.data.status === "DISPATCHING") dispatchArmed = true;
    if (finalAuthorityChange && dispatchArmed && params.model === "ConversationAuthority" && params.action === "findUnique") {
      const change = finalAuthorityChange; finalAuthorityChange = null; dispatchArmed = false; await change();
    }
    return result;
  });
  async function fixture() {
    const company = await db.company.create({ data: { name: "Synthetic media", aiMode: "OFF" } });
    const user = await db.user.create({ data: { companyId: company.id, role: "ADMIN", name: "Synthetic", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "5547999999999", normalizedPhone: "5547999999999" } });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Synthetic", provider: "meta", type: "whatsapp", status: "ACTIVE", phoneNumberId: randomUUID(), accessToken: "synthetic" } });
    const c = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id, status: "PENDING" } });
    const input: ManualMediaInput = { session: user as SessionUser, conversationId: c.id, intentId: randomUUID(), caption: "Synthetic caption",
      file: { fileName: "synthetic.jpg", mimeType: "image/jpeg", bytes: Buffer.from("synthetic image") } };
    return { company, user, contact, channel, c, input };
  }
  function transport(options: { upload?: () => Promise<void>; send?: () => Promise<void>; prepare?: () => Promise<void>; missingReceipt?: boolean } = {}) {
    let uploads = 0, sends = 0;
    const fake: ManualMediaTransport = {
      prepare: async file => { await options.prepare?.();return { ...file, mimeType: file.recordedAudio ? "audio/ogg" : file.mimeType, fileName: file.recordedAudio ? "recording.ogg" : file.fileName }; },
      upload: async () => { uploads++;await options.upload?.();return { id: "synthetic-upload-" + uploads }; },
      send: async () => { sends++;await options.send?.();return options.missingReceipt ? {} : { messages: [{ id: "synthetic-wamid-" + randomUUID() }] }; }
    };
    return { fake, counts: () => ({ uploads, sends }) };
  }
  async function enableNative(f: Awaited<ReturnType<typeof fixture>>) {
    await db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.user.id } });
    const flow = await db.chatbotFlow.create({ data: { companyId: f.company.id, name: "Synthetic native receipt" } });
    const version = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id, number: 1, definition: "{}" } });
    await db.chatbotSession.create({ data: { companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id, contactId: f.contact.id,
      flowId: flow.id, flowVersionId: version.id, currentStepId: "done", status: "CLOSED", authority: "HUMAN", runtimeActorId: f.user.id, expiresAt: new Date(), endedAt: new Date() } });
    const { createConversationAuthorityService } = await import("./conversation-authority.service");
    await createConversationAuthorityService({ db, provider: "postgresql" }).initialize({ companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id,
      actorUserId: f.user.id, state: "HUMAN", ownerUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_RECEIPT" });
  }
  const database = { db, provider: "postgresql" as const }, oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Error("REAL_NETWORK_FORBIDDEN"); };
  const ledger = (input: ManualMediaInput) => db.manualMediaSendIntent.findUniqueOrThrow({ where: { companyId_intentId: { companyId: input.session.companyId, intentId: input.intentId as string } } });
  try {
    await t.test("historical media reply keeps its source without a second dispatch", async () => {
      const f = await fixture();
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic prior", providerMessageId: "synthetic-old-" + randomUUID() } });
      const previousBefore = await db.conversation.findUniqueOrThrow({ where: { id: previous.id } });
      const previousAuthorityBefore = await db.conversationAuthority.findUnique({ where: { conversationId: previous.id } });
      const tr = transport(); const service = createManualMediaDelivery(database, tr.fake);
      const input = { ...f.input, replyToMessageId: source.id, authorize: async () => true };
      await service.send(input); await service.send({ ...input, reconcileOnly: true });
      assert.equal(tr.counts().sends, 1);
      const message = await db.message.findFirstOrThrow({ where: { conversationId: f.c.id, direction: "outbound" } });
      assert.equal(message.replyToMessageId, source.id); assert.equal(message.replyToProviderMessageId, source.providerMessageId);
      assert.deepEqual(await db.conversation.findUniqueOrThrow({ where: { id: previous.id } }), previousBefore);
      assert.deepEqual(await db.conversationAuthority.findUnique({ where: { conversationId: previous.id } }), previousAuthorityBefore);
    });
    for (const change of ["destination", "channel", "previous-channel", "current-closed", "transfer"] as const) await t.test(`historical media reply rejects ${change} before final dispatch`, async () => {
      const f = await fixture();
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic prior", providerMessageId: "synthetic-old-" + randomUUID() } });
      const tr = transport({ upload: async () => {
        if (change === "destination") await peer.contact.update({ where: { id: f.contact.id }, data: { phone: "5548999999999" } });
        if (change === "channel") await peer.channel.update({ where: { id: f.channel.id }, data: { phoneNumberId: randomUUID() } });
        if (change === "previous-channel") { const other = await peer.channel.create({ data: { companyId: f.company.id, name: "Synthetic", provider: "meta", type: "whatsapp" } });
          await peer.conversation.update({ where: { id: previous.id }, data: { channelId: other.id } }); }
        if (change === "current-closed") await peer.conversation.update({ where: { id: f.c.id }, data: { status: "RESOLVED" } });
        if (change === "transfer") { const other = await peer.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic", email: randomUUID()+"@invalid.test", passwordHash: "synthetic" } });
          await peer.conversation.update({ where: { id: f.c.id }, data: { agentId: other.id } }); }
      } });
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send({ ...f.input, replyToMessageId: source.id, authorize: async () => true }));
      assert.equal(tr.counts().sends, 0);
    });
    await t.test("historical media reply cannot dispatch after a concurrent authority change", async () => {
      const f = await fixture(), tr = transport(); let transitionCommitted = false;
      const previous = await db.conversation.create({ data: { contactId: f.contact.id, channelId: f.channel.id,
        status: "RESOLVED", createdAt: new Date("2020-01-01T00:00:00Z") } });
      const source = await db.message.create({ data: { conversationId: previous.id, direction: "inbound", body: "Synthetic prior", providerMessageId: "synthetic-old-" + randomUUID() } });
      const { createConversationAuthorityService } = await import("./conversation-authority.service");
      const authority = createConversationAuthorityService({ db: peer, provider: "postgresql" });
      const scope = { companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id, actorUserId: f.user.id };
      await authority.initialize({ ...scope, state: "HUMAN_QUEUE", logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" });
      finalAuthorityChange = async () => { await authority.transition({ ...scope, state: "HUMAN", ownerUserId: f.user.id,
        expectedGeneration: BigInt(0), logicalKey: randomUUID(), reason: "SYNTHETIC_TEST" }); transitionCommitted = true; };
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send({ ...f.input, replyToMessageId: source.id, authorize: async () => true }));
      assert.equal(transitionCommitted, false);
      assert.equal(tr.counts().sends, 0);
    });
    for (const role of ["ADMIN", "AGENT"] as const) await t.test("live completion preserves the authorized legacy assignment and opening: " + role, async () => {
      const f = await fixture(), tr = transport();
      await db.user.update({ where: { id: f.user.id }, data: { role } });
      await createManualMediaDelivery(database, tr.fake).send({ ...f.input, session: { ...f.user, role } as SessionUser });
      const c = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
      assert.equal(c.agentId, f.user.id);
      assert.equal(c.status, "OPEN");
      assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
    });
    await t.test("unrelated channel/contact telemetry cannot suppress a still-authorized live assignment", async () => {
      const f = await fixture(), tr = transport({ send: async () => {
        await peer.channel.update({ where: { id: f.channel.id }, data: { lastWebhookReceivedAt: new Date() } });
        await peer.contact.update({ where: { id: f.contact.id }, data: { lastMessage: "Synthetic other-channel preview" } });
      } });
      await createManualMediaDelivery(database, tr.fake).send(f.input);
      const c = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
      assert.equal(c.agentId, f.user.id);assert.equal(c.status, "OPEN");
      assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
    });
    for (const change of ["transfer", "unassign", "pending-ABA", "assignment-ABA", "close", "password", "role", "authority", "channel-binding", "contact-binding", "cancel", "session"] as const) {
      await t.test("live receipt cannot undo post-dispatch " + change, async () => {
        const f = await fixture(), entered = barrier(), release = barrier(), abort = new AbortController();
        const { assignConversationToUser, unassignConversation } = await import("./lead-assignment");
        const successor = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic successor", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
        const tr = transport({ send: async () => { entered.resolve();await release.promise; } });
        let authorized = true;
        const pending = createManualMediaDelivery(database, tr.fake).send({ ...f.input, signal: abort.signal, authorize: async () => authorized });
        // Admission commits without awaiting the simulated provider; the next write
        // must acquire the real Conversation lock before the receipt is released.
        const settled = Promise.allSettled([pending]);
        await entered.promise;
        if (change === "transfer" || change === "assignment-ABA") await assignConversationToUser({ companyId: f.company.id, conversationId: f.c.id, assignedToUserId: successor.id, assignedByUserId: f.user.id, force: true });
        if (change === "unassign" || change === "assignment-ABA") await unassignConversation({ companyId: f.company.id, conversationId: f.c.id, assignedByUserId: f.user.id });
        if (change === "pending-ABA") {
          await peer.conversation.update({ where: { id: f.c.id }, data: { status: "OPEN", updatedAt: f.c.updatedAt } });
          await peer.conversation.update({ where: { id: f.c.id }, data: { status: "PENDING", updatedAt: f.c.updatedAt } });
        }
        if (change === "close") { const { updateConversationStatus } = await import("./conversation-status.service");await updateConversationStatus({ db: peer, provider: "postgresql" }, { companyId: f.company.id, conversationId: f.c.id, actorUserId: f.user.id, status: "RESOLVED" }); }
        if (change === "password") await peer.user.update({ where: { id: f.user.id }, data: { passwordHash: "synthetic-revoked" } });
        if (change === "role") await peer.user.update({ where: { id: f.user.id }, data: { role: "AGENT" } });
        if (change === "channel-binding") await peer.channel.update({ where: { id: f.channel.id }, data: { accessToken: "synthetic-rotated" } });
        if (change === "contact-binding") await peer.contact.update({ where: { id: f.contact.id }, data: { phone: "5548999999999" } });
        if (change === "authority") { const { createConversationAuthorityService } = await import("./conversation-authority.service");await createConversationAuthorityService({ db: peer, provider: "postgresql" }).initialize({ companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id, actorUserId: f.user.id, state: "HUMAN_QUEUE", logicalKey: randomUUID(), reason: "SYNTHETIC_POST_DISPATCH" }); }
        if (change === "cancel") abort.abort();
        if (change === "session") authorized = false;
        const before = await peer.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
        release.resolve();await settled;
        const after = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
        assert.equal(after.agentId, before.agentId);assert.equal(after.status, before.status);
        assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
        assert.equal(after.lastMessageAt?.getTime(), before.lastMessageAt?.getTime());
        assert.equal((await ledger(f.input)).status, "COMPLETED");
        assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
        assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
      });
    }
    for (const [mimeType, fileName, recordedAudio] of [["image/jpeg", "image.jpg", false], ["video/mp4", "video.mp4", false], ["application/pdf", "file.pdf", false],
      ["audio/mpeg", "audio.mp3", false], ["audio/webm", "recording.webm", true]] as const) await t.test("normal/replay/reconcile " + mimeType, async () => {
      const f = await fixture(), tr = transport(), service = createManualMediaDelivery(database, tr.fake);
      const input = { ...f.input, file: { ...f.input.file!, mimeType, fileName, recordedAudio } };
      assert.equal((await service.send(input)).delivery.state, "COMPLETED");
      await service.send(input);await createManualMediaDelivery({ db: peer, provider: "postgresql" }, tr.fake).send({ ...input, file: undefined, reconcileOnly: true });
      assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
      assert.equal((await ledger(input)).status, "COMPLETED");
    });
    await t.test("audit counterexample fixed: accepted send + persistence failure cannot dispatch twice", async () => {
      const f = await fixture(), tr = transport(), service = createManualMediaDelivery(database, tr.fake);failMessage = f.c.id;
      try { await assert.rejects(service.send(f.input), errorCode("MEDIA_ACCEPTED_PENDING")); } finally { failMessage = null; }
      assert.equal((await ledger(f.input)).status, "ACCEPTED");
      await service.send({ ...f.input, file: undefined, reconcileOnly: true });
      assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
      const c = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
      assert.equal(c.agentId, null);assert.equal(c.status, "PENDING");
    });
    for (const moment of ["during", "after-acceptance"] as const) await t.test("HTTP cancellation " + moment + " dispatch retains receipt and one Message", async () => {
      const f = await fixture(), abort = new AbortController(), entered = barrier(), release = barrier(), tr = transport();
      const original = tr.fake.send;
      tr.fake.send = async input => {
        assert.notEqual(input.signal, abort.signal);entered.resolve();
        if (moment === "during") await release.promise;
        abort.abort();assert.equal(input.signal?.aborted, false);
        return original(input);
      };
      const pending = createManualMediaDelivery(database, tr.fake).send({ ...f.input, signal: abort.signal });
      await entered.promise;abort.abort();release.resolve();
      assert.equal((await pending).delivery.state, "COMPLETED");
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
      assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
    });
    await t.test("accepted receipt records history after transfer without exposing it to the former AGENT", async () => {
      const f = await fixture();
      await db.user.update({ where: { id: f.user.id }, data: { role: "AGENT" } });
      await db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.user.id } });
      const successor = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic successor", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      const tr = transport({ send: async () => { await db.conversation.update({ where: { id: f.c.id }, data: { agentId: successor.id } }); } });
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send({ ...f.input, session: { ...f.user, role: "AGENT" } as SessionUser }));
      assert.equal((await ledger(f.input)).status, "COMPLETED");
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } })).agentId, successor.id);
      assert.equal(tr.counts().sends, 1);
    });

    const unknownFixture = async (native = false) => {
      const f = await fixture(), secret = "synthetic-media-webhook-secret", tr = transport();
      await db.channel.update({ where: { id: f.channel.id }, data: { appSecret: secret } });
      if (native) await enableNative(f);
      let opaque = "", sends = 0;
      tr.fake.send = async input => { sends++;opaque = input.opaqueCallbackData!;throw Error("SYNTHETIC_LOST_RESPONSE"); };
      const service = createManualMediaDelivery(database, tr.fake);
      await assert.rejects(service.send(f.input), errorCode("MEDIA_SEND_UNCERTAIN"));
      const providerMessageId = "wamid.synthetic-" + randomUUID();
      function proof(status = "read", patch: { opaque?: string; recipient?: string; providerMessageId?: string; secret?: string; phoneNumberId?: string } = {}) {
        const phoneNumberId = patch.phoneNumberId ?? f.channel.phoneNumberId!;
        const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: {
          metadata: { phone_number_id: phoneNumberId }, statuses: [{ id: patch.providerMessageId ?? providerMessageId,
            status, recipient_id: patch.recipient ?? f.contact.phone, biz_opaque_callback_data: patch.opaque ?? opaque }]
        } }] }] });
        return { rawBody, signature: "sha256=" + createHmac("sha256", patch.secret ?? secret).update(rawBody).digest("hex"),
          phoneNumberId, providerMessageId: patch.providerMessageId ?? providerMessageId, opaque: patch.opaque ?? opaque, status };
      }
      return { ...f, service, proof, count: () => sends };
    };
    for (const status of ["delivered", "failed"]) await t.test("historical " + status + " receipt cannot reopen a later pending conversation", async () => {
      const f = await unknownFixture();
      await peer.conversation.update({ where: { id: f.c.id }, data: { status: "OPEN" } });
      await peer.conversation.update({ where: { id: f.c.id }, data: { status: "PENDING" } });
      assert.equal(await f.service.reconcileVerifiedStatus(f.proof(status)), true);
      const c = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
      assert.equal(c.status, "PENDING");assert.equal(c.agentId, null);
      assert.equal(await db.message.count({ where: { conversationId: c.id, status } }), 1);
      assert.equal(f.count(), 1);
    });
    await t.test("signed late webhook recovers UNKNOWN, survives duplicates/out-of-order and preserves transferred owner", async () => {
      const f = await unknownFixture(), other = await fixture();
      await db.conversation.update({ where: { id: f.c.id }, data: { status: "RESOLVED", unreadCount: 7 } });
      await Promise.all([f.service.reconcileVerifiedStatus(f.proof()), f.service.reconcileVerifiedStatus(f.proof())]);
      assert.equal(await f.service.reconcileVerifiedStatus(f.proof("sent")), true);
      const message = await db.message.findFirstOrThrow({ where: { conversationId: f.c.id } });
      assert.equal(message.status, "read");assert(message.readAt);assert.equal(f.count(), 1);
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
      const c = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
      assert.equal(c.status, "RESOLVED");assert.equal(c.unreadCount, 7);assert.equal(c.agentId, null);
      assert.equal(await f.service.reconcileVerifiedStatus(f.proof("read", { phoneNumberId: other.channel.phoneNumberId! })), false);
      assert.equal((await ledger(f.input)).status, "COMPLETED");
    });
    await t.test("invalid signature/token/recipient/message binding cannot recover UNKNOWN", async () => {
      const f = await unknownFixture();
      for (const patch of [{ secret: "synthetic-wrong" }, { recipient: "5548999999999" }, { opaque: "qevora-media-v1:missing:" + randomUUID() }, { providerMessageId: "not-a-wamid" }]) {
        assert.equal(await f.service.reconcileVerifiedStatus(f.proof("read", patch)), false);
      }
      const valid = f.proof();assert.equal(await f.service.reconcileVerifiedStatus({ ...valid, status: "delivered" }), false);
      assert.equal((await ledger(f.input)).status, "UNKNOWN");assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 0);
      assert.equal(f.count(), 1);
    });
    await t.test("native UNKNOWN releases its slot only with audited authentic proof, without restoring old authority", async () => {
      const f = await unknownFixture(true);
      const op = await db.outboundOperation.findFirstOrThrow({ where: { conversationId: f.c.id } });
      assert.equal(op.status, "UNKNOWN");assert(op.activeSlot);
      const scope = { companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id };
      const { createConversationAuthorityService } = await import("./conversation-authority.service");
      const authorities = createConversationAuthorityService(database), before = await authorities.get(scope);
      await authorities.transition({ ...scope, actorUserId: f.user.id, state: "HUMAN_QUEUE", ownerUserId: null,
        expectedGeneration: before!.generation, logicalKey: randomUUID(), reason: "SYNTHETIC_LATE_RECEIPT" });
      const generation = (await authorities.get(scope))!.generation;
      await db.user.update({ where: { id: f.user.id }, data: { role: "AGENT" } });
      await f.service.reconcileVerifiedStatus(f.proof());
      const after = await db.outboundOperation.findUniqueOrThrow({ where: { id: op.id } });
      assert.equal(after.status, "SENT");assert.equal(after.activeSlot, null);
      assert.equal(await db.authorityEvent.count({ where: { operationId: op.id, kind: "RECONCILE_UNKNOWN" } }), 1);
      assert.equal((await authorities.get(scope))!.state, "HUMAN_QUEUE");assert.equal((await authorities.get(scope))!.generation, generation);
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);assert.equal(f.count(), 1);
    });
    await t.test("own transport deadline preserves UNKNOWN with no automatic retry", async context => {
      const f = await fixture(), tr = transport();let sends = 0, reason = "";
      // A real provider socket keeps the event loop alive; AbortSignal.timeout intentionally does not.
      const activeConnection = setInterval(() => {}, 1000);
      context.after(() => clearInterval(activeConnection));
      tr.fake.send = input => { sends++;return new Promise((_, reject) => input.signal!.addEventListener("abort", () => {
        reason = input.signal!.reason.name;reject(input.signal!.reason);
      }, { once: true })); };
      const started = performance.now();
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send(f.input), errorCode("MEDIA_SEND_UNCERTAIN"));
      assert.equal(reason, "TimeoutError");assert(performance.now() - started >= MEDIA_DISPATCH_TIMEOUT_MS);
      assert.equal((await ledger(f.input)).status, "UNKNOWN");assert.equal(sends, 1);
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 0);
    });
    await t.test("receipt is durable when history fails; later verified replay persists exactly once", async () => {
      const f = await unknownFixture();failMessage = f.c.id;
      try { await assert.rejects(f.service.reconcileVerifiedStatus(f.proof("delivered"))); } finally { failMessage = null; }
      assert.equal((await ledger(f.input)).status, "ACCEPTED");assert((await ledger(f.input)).providerMessageId);
      await f.service.reconcileVerifiedStatus(f.proof("delivered"));
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);assert.equal(f.count(), 1);
    });
    await t.test("failed receipt is a failed history entry, never delivered; stronger late evidence cannot be downgraded", async () => {
      const f = await unknownFixture();
      await f.service.reconcileVerifiedStatus(f.proof("failed"));
      assert.equal((await f.service.send({ ...f.input, file: undefined, reconcileOnly: true })).delivery.providerStatus, "failed");
      await f.service.reconcileVerifiedStatus(f.proof("read"));
      await f.service.reconcileVerifiedStatus(f.proof("sent"));
      assert.equal((await db.message.findFirstOrThrow({ where: { conversationId: f.c.id } })).status, "read");
      assert.equal(await f.service.reconcileVerifiedStatus(f.proof("read", { providerMessageId: "wamid.different" })), false);
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);assert.equal(f.count(), 1);
    });
    await t.test("signed receipts update exact media history on legacy conversations without channelId", async () => {
      const f = await unknownFixture();
      await db.conversation.update({ where: { id: f.c.id }, data: { channelId: null, channel: "whatsapp" } });
      await f.service.reconcileVerifiedStatus(f.proof("sent"));
      await f.service.reconcileVerifiedStatus(f.proof("read"));
      await f.service.reconcileVerifiedStatus(f.proof("failed"));
      const message = await db.message.findFirstOrThrow({ where: { conversationId: f.c.id } });
      assert.equal(message.status, "read");assert(message.readAt);assert.equal(f.count(), 1);
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
    });
    await t.test("webhook before HTTP receipt persistence wins safely without a second dispatch", async () => {
      const f = await fixture(), secret = "synthetic-race-secret", tr = transport(), service = createManualMediaDelivery(database, tr.fake);
      await db.channel.update({ where: { id: f.channel.id }, data: { appSecret: secret } });
      let sends = 0;
      tr.fake.send = async input => {
        sends++;const providerMessageId = "wamid.synthetic-" + randomUUID();
        const rawBody = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: f.channel.phoneNumberId },
          statuses: [{ id: providerMessageId, status: "delivered", recipient_id: f.contact.phone, biz_opaque_callback_data: input.opaqueCallbackData }] } }] }] });
        assert.equal(await service.reconcileVerifiedStatus({ rawBody, signature: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
          phoneNumberId: f.channel.phoneNumberId!, providerMessageId, opaque: input.opaqueCallbackData!, status: "delivered" }), true);
        return { messages: [{ id: providerMessageId }] };
      };
      await service.send(f.input);assert.equal(sends, 1);
      assert.equal(await db.message.count({ where: { conversationId: f.c.id } }), 1);
      assert.equal((await db.message.findFirstOrThrow({ where: { conversationId: f.c.id } })).status, "delivered");
      const c = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
      assert.equal(c.agentId, f.user.id);assert.equal(c.status, "OPEN");
    });
    for (const order of ["HTTP-first", "webhook-first", "HTTP-lost", "close", "transfer", "unassign", "failed"] as const) {
      await t.test("native HTTP/webhook/finish reconciliation remains causal: " + order, async () => {
        const f = await fixture();await enableNative(f);
        const secret = "synthetic-native-race-secret", entered = barrier(), release = barrier();
        await db.channel.update({ where: { id: f.channel.id }, data: { appSecret: secret } });
        const tr = transport(), service = createManualMediaDelivery(database, tr.fake);
        const remote = createManualMediaDelivery({ db: peer, provider: "postgresql" }, tr.fake);
        const providerMessageId = "wamid.synthetic-" + randomUUID();let opaque = "", sends = 0;
        function proof() {
          const status = order === "failed" ? "failed" : "delivered";
          const rawBody = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: f.channel.phoneNumberId }, statuses: [{ id: providerMessageId, status, recipient_id: f.contact.phone, biz_opaque_callback_data: opaque }] } }] }] });
          return { rawBody, signature: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"), phoneNumberId: f.channel.phoneNumberId!, providerMessageId, opaque, status };
        }
        tr.fake.send = async input => {
          sends++;opaque = input.opaqueCallbackData!;entered.resolve();await release.promise;
          if (order === "HTTP-lost") throw Error("SYNTHETIC_LOST_AFTER_VERIFIED_RECEIPT");
          return { messages: [{ id: providerMessageId }] };
        };
        const pending = service.send(f.input), settled = Promise.allSettled([pending]);
        await entered.promise;
        const native = await peer.outboundOperation.findFirstOrThrow({ where: { conversationId: f.c.id } });
        assert.equal(native.status, "DISPATCHING");assert(native.reservationToken);
        if (order === "close") { const { updateConversationStatus } = await import("./conversation-status.service");await updateConversationStatus({ db: peer, provider: "postgresql" }, { companyId: f.company.id, conversationId: f.c.id, actorUserId: f.user.id, status: "RESOLVED" }); }
        if (order === "transfer") { const { assignConversationToUser } = await import("./lead-assignment");const other = await peer.user.create({ data: { companyId: f.company.id, name: "Synthetic next", role: "AGENT", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });await assignConversationToUser({ companyId: f.company.id, conversationId: f.c.id, assignedToUserId: other.id, assignedByUserId: f.user.id, force: true }); }
        if (order === "unassign") { const { unassignConversation } = await import("./lead-assignment");await unassignConversation({ companyId: f.company.id, conversationId: f.c.id, assignedByUserId: f.user.id }); }
        const before = await peer.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
        const authority = await peer.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.c.id } });
        if (order !== "HTTP-first") await Promise.all([remote.reconcileVerifiedStatus(proof()), service.reconcileVerifiedStatus(proof())]);
        release.resolve();const result = (await settled)[0];
        assert.equal(result.status, "fulfilled");
        if (order === "HTTP-first") await Promise.all([remote.reconcileVerifiedStatus(proof()), service.reconcileVerifiedStatus(proof())]);
        const { authorityFingerprint } = await import("./conversation-authority-contract");
        const op = await db.outboundOperation.findUniqueOrThrow({ where: { id: native.id } });
        assert.equal(op.resultFingerprint, authorityFingerprint({ status: "SENT", providerMessageId, token: native.reservationToken }));
        assert.equal(op.status, "SENT");assert.equal(op.activeSlot, null);
        const afterAuthority = await db.conversationAuthority.findUniqueOrThrow({ where: { id: authority.id } });
        assert.equal(afterAuthority.generation, authority.generation);assert.equal(afterAuthority.state, authority.state);assert.equal(afterAuthority.ownerUserId, authority.ownerUserId);
        const after = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
        assert.equal(after.agentId, before.agentId);
        assert.equal(after.status, ["HTTP-first", "webhook-first", "HTTP-lost"].includes(order) ? "OPEN" : before.status);
        assert.equal(await db.message.count({ where: { conversationId: f.c.id, providerMessageId, status: order === "failed" ? "failed" : "delivered" } }), 1);
        assert.equal(await db.contactActivity.count({ where: { contactId: f.contact.id, type: "MESSAGE_SENT" } }), 1);
        assert.equal((await ledger(f.input)).status, "COMPLETED");assert.equal(sends, 1);
      });
    }
    await t.test("independent concurrent callers share one upload and one dispatch", async () => {
      const f = await fixture(), entered = barrier(), release = barrier(), tr = transport({ upload: async () => { entered.resolve();await release.promise; } });
      const first = createManualMediaDelivery(database, tr.fake).send(f.input);await entered.promise;
      await assert.rejects(createManualMediaDelivery({ db: peer, provider: "postgresql" }, tr.fake).send(f.input));
      release.resolve();await first;assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
    });
    await t.test("identical files with independent intentions remain legitimate", async () => {
      const f = await fixture(), tr = transport(), service = createManualMediaDelivery(database, tr.fake);
      await service.send(f.input);await service.send({ ...f.input, intentId: randomUUID() });assert.equal(tr.counts().sends, 2);
    });
    await t.test("upload failure/lost upload response permits explicit safe upload retry, never implies message sent", async () => {
      const f = await fixture();let fail = true;const tr = transport({ upload: async () => { if (fail) throw Error("SYNTHETIC_UPLOAD_LOST_RESPONSE"); } });
      const service = createManualMediaDelivery(database, tr.fake);await assert.rejects(service.send(f.input), errorCode("MEDIA_UPLOAD_UNCONFIRMED"));
      assert.equal(tr.counts().sends, 0);assert.equal((await ledger(f.input)).status, "PREPARED");fail = false;await service.send(f.input);
      assert.deepEqual(tr.counts(), { uploads: 2, sends: 1 });
    });
    await t.test("preparation failure remains retryable and starts no upload", async () => {
      const f = await fixture(), tr = transport({ prepare: async () => { throw Error("SYNTHETIC_PREPARATION_FAILURE"); } });
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send(f.input), errorCode("MEDIA_PREPARATION_FAILED"));
      assert.deepEqual(tr.counts(), { uploads: 0, sends: 0 });assert.equal((await ledger(f.input)).status, "PREPARED");
    });
    for (const missingReceipt of [false, true]) await t.test(missingReceipt ? "missing message receipt is UNKNOWN for every media" : "timeout/lost send response remains UNKNOWN across restart", async () => {
      const f = await fixture(), tr = transport({ missingReceipt, ...(!missingReceipt ? { send: async () => { throw Error("SYNTHETIC_SEND_TIMEOUT"); } } : {}) });
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send(f.input), errorCode("MEDIA_SEND_UNCERTAIN"));
      assert.equal((await ledger(f.input)).status, "UNKNOWN");
      const fresh = createManualMediaDelivery({ db: peer, provider: "postgresql" }, tr.fake);
      await assert.rejects(fresh.send(f.input), errorCode("MEDIA_SEND_UNCERTAIN"));await assert.rejects(fresh.send({ ...f.input, file: undefined, reconcileOnly: true }));
      assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
    });
    await t.test("all receipt persistence failing leaves a durable fence and never resends", async () => {
      const f = await fixture();const tr = transport({ send: async () => { failReceipt = (await ledger(f.input)).id; } });
      try { await assert.rejects(createManualMediaDelivery(database, tr.fake).send(f.input), errorCode("MEDIA_ACCEPTED_PENDING")); } finally { failReceipt = null; }
      const row = await ledger(f.input);assert.equal(row.status, "DISPATCHING");assert.equal(row.providerMessageId, null);
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send(f.input));assert.equal(tr.counts().sends, 1);
    });
    await t.test("authorization loss before dispatch allows safe same-intent retry and cached upload reuse", async () => {
      const f = await fixture(), tr = transport(), service = createManualMediaDelivery(database, tr.fake);
      await assert.rejects(service.send({ ...f.input, authorize: async () => false }), errorCode("FORBIDDEN"));
      assert.equal((await ledger(f.input)).status, "UPLOADED");assert.equal(tr.counts().sends, 0);
      await service.send({ ...f.input, authorize: async () => true });assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
    });
    for (const change of ["transfer", "close", "identity", "channel", "authority"] as const) await t.test(change + " during upload fails closed before message dispatch", async () => {
      const f = await fixture();const tr = transport({ upload: async () => {
        if (change === "close") await peer.conversation.update({ where: { id: f.c.id }, data: { status: "RESOLVED" } });
        if (change === "transfer") { const other = await peer.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic other", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });await peer.conversation.update({ where: { id: f.c.id }, data: { agentId: other.id } }); }
        if (change === "identity") await peer.contact.update({ where: { id: f.contact.id }, data: { phone: "5548999999999" } });
        if (change === "channel") await peer.channel.update({ where: { id: f.channel.id }, data: { phoneNumberId: randomUUID() } });
        if (change === "authority") { const { createConversationAuthorityService } = await import("./conversation-authority.service");await createConversationAuthorityService({ db: peer, provider: "postgresql" }).initialize({ companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id, actorUserId: f.user.id, state: "HUMAN_QUEUE", logicalKey: randomUUID(), reason: "SYNTHETIC_CHANGE" }); }
      } });
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send(f.input));assert.equal(tr.counts().sends, 0);assert.equal((await ledger(f.input)).status, "UPLOADED");
    });
    await t.test("changed content, filename, caption or actor conflicts; tenant and AGENT boundaries remain", async () => {
      const f = await fixture(), foreign = await fixture(), tr = transport(), service = createManualMediaDelivery(database, tr.fake);
      await service.send(f.input);
      for (const patch of [{ caption: "changed" }, { file: { ...f.input.file!, bytes: Buffer.from("changed") } }, { file: { ...f.input.file!, fileName: "other.jpg" } }]) await assert.rejects(service.send({ ...f.input, ...patch }), errorCode("MEDIA_INTENT_CONFLICT"));
      await assert.rejects(service.send({ ...f.input, session: foreign.user as SessionUser }));
      const agent = await db.user.create({ data: { companyId: f.company.id, role: "AGENT", name: "Synthetic", email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      await db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.user.id } });
      await assert.rejects(service.send({ ...f.input, session: agent as SessionUser, intentId: randomUUID() }), errorCode("FORBIDDEN"));assert.equal(tr.counts().sends, 1);
    });
    await t.test("concurrent reconciliation writes exactly one message and preserves closure/unread", async () => {
      const f = await fixture(), tr = transport(), service = createManualMediaDelivery(database, tr.fake);failMessage = f.c.id;
      try { await assert.rejects(service.send(f.input)); } finally { failMessage = null; }
      await db.conversation.update({ where: { id: f.c.id }, data: { status: "RESOLVED", unreadCount: 2 } });
      await Promise.all([service.send({ ...f.input, file: undefined, reconcileOnly: true }), createManualMediaDelivery({ db: peer, provider: "postgresql" }, tr.fake).send({ ...f.input, file: undefined, reconcileOnly: true })]);
      const c = await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });assert.equal(c.status, "RESOLVED");assert.equal(c.unreadCount, 2);
      assert.equal(await db.message.count({ where: { conversationId: c.id } }), 1);assert.equal(tr.counts().sends, 1);
    });
    await t.test("quotes and older history remain accessible after durable media persistence", async () => {
      const f = await fixture(), tr = transport();const quote = await db.message.create({ data: { conversationId: f.c.id, direction: "inbound", type: "text", body: "Synthetic quote", providerMessageId: "synthetic-quote-" + randomUUID() } });
      const result = await createManualMediaDelivery(database, tr.fake).send({ ...f.input, replyToMessageId: quote.id });assert.equal(result.conversation.messages.at(-1)?.replyTo?.id, quote.id);
      const { getMessageHistory } = await import("./message-history.service");const page = await getMessageHistory(db, f.user as SessionUser, f.c.id, new URLSearchParams());assert.equal(page.messages.at(-1)?.replyTo?.id, quote.id);
    });
    await t.test("PostgreSQL refuses immutable payload and unsafe state reopening", async () => {
      const f = await fixture(), tr = transport();await createManualMediaDelivery(database, tr.fake).send(f.input);const row = await ledger(f.input);
      await assert.rejects(db.manualMediaSendIntent.update({ where: { id: row.id }, data: { caption: "tampered" } }));
      await assert.rejects(db.manualMediaSendIntent.update({ where: { id: row.id }, data: { status: "PREPARED" } }));
    });
    await t.test("expired local upload cache reuploads only before any dispatch", async () => {
      const f = await fixture(), tr = transport(), service = createManualMediaDelivery(database, tr.fake);
      await assert.rejects(service.send({ ...f.input, authorize: async () => false }));const row = await ledger(f.input);
      await db.manualMediaSendIntent.update({ where: { id: row.id }, data: { uploadedAt: new Date(Date.now() - MEDIA_UPLOAD_REUSE_MS - 1) } });
      await service.send(f.input);assert.deepEqual(tr.counts(), { uploads: 2, sends: 1 });
    });
    await t.test("authenticated HTTP requires intent and supports no-file reconciliation without new transport", async () => {
      const f = await fixture(), tr = transport();await createManualMediaDelivery(database, tr.fake).send(f.input);
      const { createSessionToken } = await import("./auth"), { POST } = await import("../app/api/conversations/[id]/messages/media/route");
      const form = new FormData();form.set("intentId", f.input.intentId as string);form.set("reconcileOnly", "true");
      const request = new NextRequest("http://localhost/api/synthetic", { method: "POST", headers: { cookie: "crm_session=" + createSessionToken(f.user as SessionUser, f.user.passwordHash) }, body: form });
      const result = await POST(request, { params: Promise.resolve({ id: f.c.id }) });assert.equal(result.status, 200);assert.equal(result.headers.get("Cache-Control"), "no-store");
      assert.equal((await result.json()).delivery.state, "COMPLETED");assert.equal(tr.counts().sends, 1);
    });
    await t.test("native human authority uses one OutboundOperation and preserves its budget/guards", async () => {
      const f = await fixture();await db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.user.id } });
      const flow = await db.chatbotFlow.create({ data: { companyId: f.company.id, name: "Synthetic" } });
      const version = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id, number: 1, definition: "{}" } });
      await db.chatbotSession.create({ data: { companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id, contactId: f.contact.id,
        flowId: flow.id, flowVersionId: version.id, currentStepId: "done", status: "CLOSED", authority: "HUMAN", runtimeActorId: f.user.id, expiresAt: new Date(), endedAt: new Date() } });
      const { createConversationAuthorityService } = await import("./conversation-authority.service");
      await createConversationAuthorityService(database).initialize({ companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id,
        actorUserId: f.user.id, state: "HUMAN", ownerUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_MEDIA" });
      const tr = transport({ send: async () => { failReceipt = (await ledger(f.input)).id; } }), service = createManualMediaDelivery(database, tr.fake);
      try { await assert.rejects(service.send(f.input), errorCode("MEDIA_ACCEPTED_PENDING")); } finally { failReceipt = null; }
      assert.equal((await ledger(f.input)).status, "DISPATCHING");
      await service.send({ ...f.input, file: undefined, reconcileOnly: true });await service.send(f.input);
      assert.equal(tr.counts().sends, 1);assert.equal(await db.outboundOperation.count({ where: { conversationId: f.c.id, status: "SENT", origin: "HUMAN" } }), 1);
    });
    await t.test("real HTTP session revocation during upload rejects dispatch, not just a stale UI response", async () => {
      const f = await fixture(), { createSessionToken } = await import("./auth"), { POST } = await import("../app/api/conversations/[id]/messages/media/route");
      const token = createSessionToken(f.user as SessionUser, f.user.passwordHash);let uploads = 0, sends = 0;
      globalThis.fetch = async input => {
        const path = String(input);assert(path.startsWith("https://graph.facebook.com/"));
        if (path.endsWith("/media")) { uploads++;await db.user.update({ where: { id: f.user.id }, data: { passwordHash: "synthetic-revoked" } });return Response.json({ id: "synthetic-upload-http" }); }
        sends++;return Response.json({ messages: [{ id: "synthetic-should-not-send" }] });
      };
      try {
        const form = new FormData();form.set("file", new File([new Uint8Array([1, 2, 3])], "synthetic.jpg", { type: "image/jpeg" }));form.set("intentId", f.input.intentId as string);
        const request = new NextRequest("http://localhost/api/synthetic", { method: "POST", headers: { cookie: "crm_session=" + token }, body: form });
        assert.equal((await POST(request, { params: Promise.resolve({ id: f.c.id }) })).status, 403);assert.equal(uploads, 1);assert.equal(sends, 0);
      } finally { globalThis.fetch = async () => { throw Error("REAL_NETWORK_FORBIDDEN"); }; }
    });
    await t.test("native closure during upload cannot be implicitly resumed by an old media intention", async () => {
      const f = await fixture();await db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.user.id } });
      const flow = await db.chatbotFlow.create({ data: { companyId: f.company.id, name: "Synthetic" } });
      const version = await db.chatbotFlowVersion.create({ data: { companyId: f.company.id, flowId: flow.id, number: 1, definition: "{}" } });
      await db.chatbotSession.create({ data: { companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id, contactId: f.contact.id,
        flowId: flow.id, flowVersionId: version.id, currentStepId: "done", status: "CLOSED", authority: "HUMAN", runtimeActorId: f.user.id, expiresAt: new Date(), endedAt: new Date() } });
      const { createConversationAuthorityService } = await import("./conversation-authority.service"), { updateConversationStatus } = await import("./conversation-status.service");
      await createConversationAuthorityService(database).initialize({ companyId: f.company.id, channelId: f.channel.id, conversationId: f.c.id,
        actorUserId: f.user.id, state: "HUMAN", ownerUserId: f.user.id, logicalKey: randomUUID(), reason: "SYNTHETIC_MEDIA" });
      const tr = transport({ upload: async () => { await updateConversationStatus({ db: peer, provider: "postgresql" }, {
        companyId: f.company.id, conversationId: f.c.id, actorUserId: f.user.id, status: "RESOLVED" }); } });
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send(f.input));assert.equal(tr.counts().sends, 0);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } })).status, "RESOLVED");
      assert.equal((await db.conversationAuthority.findUniqueOrThrow({ where: { conversationId: f.c.id } })).state, "CLOSED");
      assert.equal(await db.outboundOperation.count({ where: { conversationId: f.c.id } }), 0);
    });
    await t.test("ordinary inbound status progress during upload does not block a legitimate manual send", async () => {
      const f = await fixture(), tr = transport({ upload: async () => { await peer.conversation.update({ where: { id: f.c.id }, data: { status: "OPEN", unreadCount: 1 } }); } });
      await createManualMediaDelivery(database, tr.fake).send(f.input);assert.equal(tr.counts().sends, 1);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } })).unreadCount, 1);
    });
    await t.test("request aborted during upload never starts message transport", async () => {
      const f = await fixture(), abort = new AbortController(), tr = transport({ upload: async () => { abort.abort(); } });
      await assert.rejects(createManualMediaDelivery(database, tr.fake).send({ ...f.input, signal: abort.signal }));assert.equal(tr.counts().sends, 0);
    });
    for (const legacy of ["bound", "ambiguous", "changed"] as const) await t.test("legacy channel resolution remains safe: " + legacy, async () => {
      const f = await fixture();
      const other = await db.channel.create({ data: { companyId: f.company.id, name: "Second synthetic", provider: "meta", type: "whatsapp", status: "ACTIVE", phoneNumberId: randomUUID(), accessToken: "synthetic" } });
      await db.conversation.update({ where: { id: f.c.id }, data: { channelId: null, channel: legacy === "ambiguous" ? "whatsapp" : "whatsapp:" + f.channel.id } });
      const tr = transport({ upload: async () => { if (legacy === "changed") await db.conversation.update({ where: { id: f.c.id }, data: { channel: "whatsapp:" + other.id } }); } });
      const pending = createManualMediaDelivery(database, tr.fake).send(f.input);
      if (legacy === "bound") { await pending;assert.equal((await ledger(f.input)).channelId, f.channel.id);assert.equal(tr.counts().sends, 1); }
      else { await assert.rejects(pending);assert.equal(tr.counts().sends, 0);if (legacy === "ambiguous") assert.equal(tr.counts().uploads, 0); }
    });
    for (const crashAt of ["upload", "send"] as const) await t.test("OS process restart at " + crashAt + " never removes the durable fence", async () => {
      const f = await fixture(), directory = mkdtempSync(join(tmpdir(), "qevora-media-crash-")), effect = join(directory, "synthetic-effects.txt");
      const code = `(async()=>{const assert=require('node:assert/strict');assert.equal(new URL(process.env.DATABASE_URL).pathname,'/qevora_manual_media_test');
        const {PrismaClient}=require('@prisma/client');const {createManualMediaDelivery}=require('./src/lib/manual-media-delivery.ts');const db=new PrismaClient({log:[]});
        const actor=await db.user.findUniqueOrThrow({where:{id:${JSON.stringify(f.user.id)}}});
        const input={session:actor,conversationId:${JSON.stringify(f.c.id)},intentId:${JSON.stringify(f.input.intentId)},caption:'Synthetic caption',file:{fileName:'synthetic.jpg',mimeType:'image/jpeg',bytes:Buffer.from('synthetic image')}};
        await createManualMediaDelivery({db,provider:'postgresql'},{prepare:async x=>x,upload:async()=>{${crashAt === "upload" ? "process.exit(74);" : ""}return {id:'synthetic-crash-upload'}},send:async()=>{require('node:fs').appendFileSync(${JSON.stringify(effect)},'accepted');process.exit(73)}}).send(input);
        process.exit(99)})().catch(()=>process.exit(98));`;
      const child = spawnSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "-e", code], { cwd: process.cwd(), env: process.env, timeout: 30000, encoding: "utf8", windowsHide: true });
      assert.equal(child.error, undefined);assert.equal(child.status, crashAt === "upload" ? 74 : 73);
      const row = await ledger(f.input);assert.equal(row.status, crashAt === "upload" ? "UPLOADING" : "DISPATCHING");
      const tr = transport(), service = createManualMediaDelivery(database, tr.fake);
      await assert.rejects(service.send(f.input));assert.deepEqual(tr.counts(), { uploads: 0, sends: 0 });
      if (crashAt === "send") { assert.equal(readFileSync(effect, "utf8"), "accepted");assert.equal(row.attempts, 1);await assert.rejects(service.send({ ...f.input, file: undefined, reconcileOnly: true })); }
      else {
        await db.manualMediaSendIntent.update({ where: { id: row.id }, data: { uploadLeaseUntil: new Date(0) } });
        await assert.rejects(service.send(f.input));
        await service.send({ ...f.input, retryUpload: true });assert.deepEqual(tr.counts(), { uploads: 1, sends: 1 });
      }
    });
  } finally { failMessage = failReceipt = null;globalThis.fetch = oldFetch;await peer.$disconnect();await db.$disconnect(); }
});
