import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { compactHarness } from "../../scripts/attendance-compact-test-support";
import { readContactMutation, readCompactMutation } from "./attendance-mutation-contract";
import { createInboundMessageWithDurableEvent, inboundEventTransaction } from "./conversation-inbound-event";

test("compact attendance mutations on disposable PostgreSQL with simulated Meta", { timeout: 120_000 }, async t => {
  const h = await compactHarness();
  try {
    for (const compact of [false, true]) {
      for (const kind of ["tags", "removeTag", "assign", "unassign", "transfer", "status", "ai", "create", "template", "contact"] as const) {
        await t.test(`${kind}: ${compact ? "compact without history hydration" : "legacy full history"}`, async () => {
          const f = await h.fixture(12);
          await h.db.conversationTag.create({ data: { conversationId: f.c.id, companyId: f.company.id, tagId: f.tag.id } });
          const inputs = { tags: { tagIds: [f.tag.id] }, removeTag: {}, assign: {}, unassign: {}, transfer: { userId: f.other.id },
            status: { status: "PENDING" }, ai: { mode: "OFF", paused: true }, create: { contactId: f.contact.id, channelId: f.channel.id },
            template: { templateName: "synthetic_compact", language: "pt_BR", variables: [] }, contact: { internalNote: "Synthetic compact note" } };
          const result = await h.call(kind, f, inputs[kind], compact);
          assert(result.response.ok, JSON.stringify({ kind, status: result.response.status, body: result.body }));
          if (compact) {
            assert.equal(result.metrics.hydrated, 0);
            if (kind === "contact") {assert.equal(readContactMutation(result.body).contact.id, f.contact.id);assert(!("conversations" in result.body.contactMutation.contact));}
            else {assert.equal(readCompactMutation(result.body).conversation.id, f.c.id);assert(!("messages" in result.body.mutation.conversation));}
            assert(!result.body?.conversation);
            assert(!JSON.stringify(result.body).includes("SYNTHETIC_HISTORY"));
            assert(!JSON.stringify(result.body).includes("passwordHash"));assert(!JSON.stringify(result.body).includes("accessToken"));
          } else {if (kind === "contact") assert(result.body.contact.conversations[0].messages.length >= 12);else assert(result.body.conversation.messages.length >= 12);assert(result.metrics.hydrated >= 12);}
        });
      }
      for (const kind of ["text", "direct", "media"] as const) await t.test(`${kind}: receipt/reconciliation/replay ${compact ? "compact" : "legacy"}`, async () => {
        const f = await h.fixture(9), intentId = randomUUID(), before = { ...h.transports };
        const input = { intentId, body: "Synthetic outbound", to: f.contact.phone, conversationId: f.c.id };
        const result = await h.call(kind, f, kind === "media" ? h.media(intentId) : input, compact);
        assert.equal(result.response.status, 200, JSON.stringify(result.body));assert.equal(result.body.delivery.state, "COMPLETED");
        const row = kind === "media" ? await h.db.manualMediaSendIntent.findUniqueOrThrow({ where: { companyId_intentId: { companyId: f.company.id, intentId } } }) :
          await h.db.manualTextSendIntent.findUniqueOrThrow({ where: { companyId_intentId: { companyId: f.company.id, intentId } } });
        assert.equal(row.status, "COMPLETED");assert.equal(row.attempts, 1);
        if (compact) {assert.equal(result.metrics.hydrated, 0);assert.equal(result.body.message.id, row.messageId);readCompactMutation(result.body);}
        else assert.equal(result.body.conversation.messages.length, 10);
        const replay = await h.call(kind, f, kind === "media" ? h.media(intentId, true) : { intentId, conversationId: f.c.id, reconcileOnly: true }, compact);
        assert.equal(replay.response.status, 200, JSON.stringify(replay.body));assert.equal(replay.body.delivery.intentId, intentId);
        assert.equal(await h.db.message.count({ where: { id: row.messageId! } }), 1);
        const category = kind === "media" ? "media" : "text";assert.equal(h.transports[category] - before[category], 1);
        if (compact) {assert.equal(replay.metrics.hydrated, 0);assert.equal(replay.body.message.id, row.messageId);}
      });
    }
    for (const kind of ["text", "media"] as const) for (const initialCompact of [false, true]) await t.test(`${kind}: reconcile across contract versions from ${initialCompact ? "compact" : "legacy"}`, async () => {
      const f = await h.fixture(), intentId = randomUUID(), before = h.transports[kind];
      const first = await h.call(kind, f, kind === "media" ? h.media(intentId) : { intentId, body: "Synthetic cross-version" }, initialCompact);
      assert.equal(first.response.status, 200);
      const second = await h.call(kind, f, kind === "media" ? h.media(intentId, true) : { intentId, reconcileOnly: true }, !initialCompact);
      assert.equal(second.response.status, 200);assert.equal(h.transports[kind] - before, 1);
      if (!initialCompact) {readCompactMutation(second.body);assert.equal(second.metrics.hydrated, 0);}
      else assert(second.body.conversation.messages.length >= 1);
    });
    for (const kind of ["text", "media"] as const) await t.test(`${kind}: accepted but history failure is reconciled, never sent again`, async () => {
      const f = await h.fixture(), intentId = randomUUID(), before = h.transports[kind];h.failHistory(f.c.id);
      const first = await h.call(kind, f, kind === "media" ? h.media(intentId) : { intentId, body: "Synthetic" });
      assert.equal(first.response.status, 503);assert(!first.body.mutation);assert.notEqual(first.body.delivery.state, "COMPLETED");
      h.failHistory(null);
      const second = await h.call(kind, f, kind === "media" ? h.media(intentId, true) : { intentId, reconcileOnly: true });
      assert.equal(second.response.status, 200, JSON.stringify(second.body));readCompactMutation(second.body);
      assert.equal(second.metrics.hydrated, 0);assert.equal(h.transports[kind] - before, 1);
    });
    for (const kind of ["text", "media"] as const) await t.test(`${kind}: unknown outcome remains unknown after compact verification`, async () => {
      const f = await h.fixture(), intentId = randomUUID(), before = h.transports[kind];h.setSendMode("unknown");
      const first = await h.call(kind, f, kind === "media" ? h.media(intentId) : { intentId, body: "Synthetic" });h.setSendMode("ok");
      assert(first.response.status >= 400);assert(!first.body.mutation);
      const second = await h.call(kind, f, kind === "media" ? h.media(intentId, true) : { intentId, reconcileOnly: true });
      assert(second.response.status >= 400);assert(!second.body.mutation);assert.equal(h.transports[kind] - before, 1);
    });
    await t.test("unsupported negotiation is rejected before any side effect", async () => {
      const f = await h.fixture(), before = { ...h.transports };
      const result = await h.call("text", f, { intentId: randomUUID(), body: "Synthetic" }, true, f.actor, "compact-v99");
      assert.equal(result.response.status, 400);assert.deepEqual(h.transports, before);
      assert.equal(await h.db.manualTextSendIntent.count({ where: { companyId: f.company.id } }), 0);
    });
    await t.test("new empty conversation is explicitly metadata-only, not a fake empty history", async () => {
      const f = await h.fixture();
      const contact = await h.db.contact.create({ data: { companyId: f.company.id, name: "Synthetic new", phone: "5547888888888" } });
      const result = await h.call("create", f, { contactId: contact.id, channelId: f.channel.id });
      assert.equal(result.response.status, 201);const value = readCompactMutation(result.body);
      assert.notEqual(value.conversation.id, f.c.id);assert.equal(result.body.mutation.history, "not_included");assert.equal(result.metrics.hydrated, 0);
      assert.equal(await h.db.message.count({ where: { conversationId: value.conversation.id } }), 0);
    });
    await t.test("assigned agent can edit allowed contact fields, but cannot widen permissions", async () => {
      const f = await h.fixture();await h.db.conversation.update({ where: { id: f.c.id }, data: { agentId: f.other.id } });
      const allowed = await h.call("contact", f, { internalNote: "Synthetic agent edit" }, true, f.other);
      assert.equal(allowed.response.status, 200);readContactMutation(allowed.body);assert.equal(allowed.metrics.hydrated, 0);
      assert.equal((await h.call("contact", f, { phone: "5547777777777" }, true, f.other)).response.status, 403);
    });
    await t.test("supervisor retains same-company operational permissions", async () => {
      const f = await h.fixture();const actor = await h.db.user.create({ data: { companyId: f.company.id, name: "Synthetic supervisor",
        email: randomUUID() + "@invalid.test", role: "SUPERVISOR", passwordHash: "synthetic" } });
      const transfer = await h.call("transfer", f, { userId: f.other.id }, true, actor);
      assert.equal(transfer.response.status, 200);assert.equal(readCompactMutation(transfer.body).conversation.id, f.c.id);
      const contact = await h.call("contact", f, { internalNote: "Synthetic supervisor" }, true, actor);
      assert.equal(contact.response.status, 200);assert.equal(contact.metrics.hydrated, 0);
    });
    await t.test("tenant/assignment permissions and session revocation remain fail closed", async () => {
      const a = await h.fixture(), b = await h.fixture();
      const foreign = await h.call("status", a, { status: "RESOLVED" }, true, b.actor);assert.equal(foreign.response.status, 404);assert.equal(foreign.metrics.hydrated, 0);
      await h.db.conversation.update({ where: { id: a.c.id }, data: { agentId: a.actor.id } });
      const denied = await h.call("tags", a, { tagIds: [a.tag.id] }, true, a.other);assert.equal(denied.response.status, 403);assert.equal(denied.metrics.hydrated, 0);
      await h.db.user.update({ where: { id: a.actor.id }, data: { passwordHash: "synthetic-revoked" } });
      assert.equal((await h.call("status", a, { status: "RESOLVED" })).response.status, 401);
    });
    await t.test("compact read ack and all valid status transitions preserve their existing contracts", async () => {
      const f = await h.fixture();
      const read = await h.call("read", f);assert.equal(read.response.status, 200);assert(read.body.readAck);assert.equal(read.metrics.hydrated, 0);
      for (const status of ["PENDING", "BOT", "SOLD", "RESOLVED", "OPEN"] as const) {
        const result = await h.call("status", f, { status });assert.equal(result.response.status, 200);assert.equal(readCompactMutation(result.body).conversation.status, status);assert.equal(result.metrics.hydrated, 0);
      }
      const bad = await h.call("status", f, { status: "UNKNOWN" });assert.equal(bad.response.status, 400);assert.equal((await h.db.conversation.findUniqueOrThrow({ where: { id: f.c.id } })).status, "OPEN");
    });
    await t.test("concurrent inbound survives a metadata mutation snapshot", async () => {
      const f = await h.fixture();let reached!: () => void, release!: () => void;
      const entered = new Promise<void>(done => { reached = done; }), proceed = new Promise<void>(done => { release = done; });
      let held = false;
      h.setHold(async (params, result) => { if (!held && params.model === "Conversation" && params.action === "update" && result && typeof result === "object" && "tags" in result) {held = true;reached();await proceed;} });
      const mutation = h.call("status", f, { summary: "Synthetic concurrent" });await entered;
      const inbound = inboundEventTransaction(h.peer, async tx => {await createInboundMessageWithDurableEvent(tx, f.company.id,
        { conversationId: f.c.id, direction: "inbound", senderType: "customer", type: "text", status: "sent", body: "Synthetic concurrent inbound" });});
      release();const result = await mutation;await inbound;h.setHold(null);
      assert.equal(result.response.status, 200);assert.equal(result.metrics.hydrated, 0);
      const current = await h.db.conversation.findUniqueOrThrow({ where: { id: f.c.id } });
      assert.equal(current.unreadCount, 1);assert.equal(current.inboundEventSequence, BigInt(1));
      assert.equal(await h.db.message.count({ where: { conversationId: f.c.id } }), 4);
    });
    await t.test("two simultaneous reconciliations expose one persisted message identity", async () => {
      const f = await h.fixture(), intentId = randomUUID();await h.call("text", f, { intentId, body: "Synthetic" });const before = h.transports.text;
      const results = await Promise.all([h.call("text", f, { intentId, reconcileOnly: true }), h.call("text", f, { intentId, reconcileOnly: true })]);
      for (const r of results) {assert.equal(r.response.status, 200);readCompactMutation(r.body);}
      assert.equal(results[0].body.message.id, results[1].body.message.id);assert.equal(h.transports.text, before);
    });
  } finally { h.failHistory(null);h.setHold(null);await h.close(); }
});
