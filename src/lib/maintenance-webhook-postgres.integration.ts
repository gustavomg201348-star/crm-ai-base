import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { assertMaintenanceTestDatabase } from "../../scripts/maintenance-webhook-fixture";
import { readMaintenanceDrain } from "./maintenance-drain";
import { processCampaign } from "./campaigns";
import { createManualTextDelivery } from "./manual-text-delivery";
import { createManualMediaDelivery } from "./manual-media-delivery";
import { maybeSendAutomaticAiReply } from "./ai-attendant.service";

assertMaintenanceTestDatabase();
const db = new PrismaClient();
const secret = "synthetic-maintenance-app-secret";
const fixtureProcess = (cwd = process.cwd()) => fork(resolve(cwd, "scripts/maintenance-webhook-fixture.ts"), [], {
  cwd,
  execArgv: ["--conditions=react-server", "--unhandled-rejections=strict", "--import", "tsx"],
  stdio: ["ignore", "ignore", "inherit", "ipc"],
});
type Worker = ReturnType<typeof fixtureProcess>;
async function request(worker: Worker, raw: string, { invalid = false, loseResponse = false } = {}) {
  const signature = "sha256=" + createHmac("sha256", invalid ? "fixture-other-secret" : secret).update(raw).digest("hex");
  const controller = new AbortController();
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
    const result = Promise.race([once(worker, "message", { signal }), once(worker, "exit", { signal })]);
    worker.send({ raw, signature, loseResponse });
    return (await result)[0];
  } finally {
    controller.abort();
  }
}
function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test("maintenance preserves signed identifiers, retries, receipts and protected writer state across webhook processes", { timeout: 120_000 }, async () => {
  const transitionCwd = process.env.QEVORA_TRANSITION_FIXTURE_CWD ?? process.cwd();
  const workers = [fixtureProcess(transitionCwd), fixtureProcess(transitionCwd)];
  try {
    // A combined Prisma client adds model defaults to INSERT even with a narrow select.
    // Seed only stable columns so the same rehearsal starts before or after 07D.
    const company = { id: randomUUID() };
    const other = { id: randomUUID() };
    await db.$executeRaw`INSERT INTO "Company" (id, name)
      VALUES (${company.id}, 'Synthetic maintenance'), (${other.id}, 'Synthetic second tenant')`;
    const source = await db.channel.create({ data: { companyId: company.id, name: "Synthetic Meta", type: "whatsapp",
      provider: "meta", status: "ACTIVE", appSecret: secret, phoneNumberId: randomUUID() } });
    const otherSource = await db.channel.create({ data: { companyId: other.id, name: "Other Meta", type: "whatsapp",
      provider: "meta", status: "ACTIVE", appSecret: "fixture-other-secret", phoneNumberId: randomUUID() } });
    const phone = "5547999999999";
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic contact", phone, normalizedPhone: phone } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: source.id, status: "PENDING" } });
    const actor = await db.user.create({ data: { companyId: company.id, name: "Synthetic",
      email: randomUUID() + "@invalid.test", passwordHash: "synthetic", role: "ADMIN" } });
    const unknown = { companyId: company.id, channelId: source.id, actorUserId: actor.id, contactId: contact.id,
      conversationId: conversation.id, fingerprint: "fixture", destinationDigest: "fixture", status: "UNKNOWN",
      dispatchStartedAt: new Date(), attempts: 1 };
    await db.manualTextSendIntent.createMany({ data: Array.from({ length: 2 }, () => ({
      ...unknown, intentId: randomUUID(), body: "Synthetic", dispatchToken: randomUUID(),
    })) });
    await db.manualMediaSendIntent.createMany({ data: Array.from({ length: 3 }, () => ({
      ...unknown, intentId: randomUUID(), dispatchToken: randomUUID(), contentDigest: "fixture", channelDigest: "fixture",
      fileName: "fixture.png", mimeType: "image/png", byteSize: 10, caption: "", snapshot: "{}",
      mediaId: "fixture", uploadedAt: new Date(), preparedFileName: "fixture.png", preparedMimeType: "image/png", mediaType: "image",
    })) });
    const recipients = Array.from({ length: 130 }, (_, i) => {
      const phone = `554799999${String(i).padStart(4, "0")}`;
      return { id: randomUUID(), companyId: company.id, name: "Synthetic recipient", phone, normalizedPhone: phone };
    });
    await db.contact.createMany({ data: recipients });
    for (const group of [recipients.slice(0, 45), recipients.slice(45, 90), recipients.slice(90)]) {
      await db.campaign.create({ data: { companyId: company.id, channelId: source.id, status: "SENDING", name: "Synthetic",
        message: "Synthetic", total: group.length, recipients: { createMany: { data: group.map(p => ({ contactId: p.id, phone: p.phone })) } } } });
    }
    const inventory = () => Promise.all([
      db.manualTextSendIntent.findMany({ where: { companyId: company.id }, orderBy: { id: "asc" } }),
      db.manualMediaSendIntent.findMany({ where: { companyId: company.id }, orderBy: { id: "asc" } }),
      db.campaignRecipient.findMany({ where: { campaign: { companyId: company.id } }, orderBy: { id: "asc" } }),
    ]);
    const protectedBefore = await inventory();
    const database = { db, provider: "postgresql" as const };
    const session = { id: actor.id, companyId: company.id, name: actor.name, email: actor.email, role: "ADMIN" as const };
    const input = { session, conversationId: conversation.id, intentId: randomUUID() };
    const forbidden = { name: "MaintenanceModeError", message: "MAINTENANCE_MODE" };
    await Promise.all([
      assert.rejects(processCampaign(protectedBefore[2][0].campaignId), forbidden),
      assert.rejects(createManualTextDelivery(database).send({ ...input, channelId: source.id, body: "Synthetic" }), forbidden),
      assert.rejects(createManualMediaDelivery(database).send({ ...input, file: {
        fileName: "fixture.png", mimeType: "image/png", bytes: Buffer.from("synthetic fixture"),
      } }), forbidden),
      maybeSendAutomaticAiReply({ companyId: company.id, conversationId: conversation.id }).then(value => assert.equal(value, null)),
    ]);
    const envelope = ({ ids = [], statuses = [] as { id: string; status: string; recipient_id: string }[], phoneId = source.phoneNumberId }:
      { ids?: string[]; statuses?: { id: string; status: string; recipient_id: string }[]; phoneId?: string | null }) =>
      JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneId },
        messages: ids.map(id => ({ id, from: phone, timestamp: String(1792238400 - Number.parseInt(id.slice(-4), 16)),
          type: "text", text: { body: id } })), statuses } }] }] });
    const inbound = (id: string) => envelope({ ids: [id] });
    const ids = Array.from({ length: 7 }, () => "wamid." + randomUUID());
    assert.equal(await request(workers[0], inbound(ids[0]), { invalid: true }), 403);
    assert.equal(await request(workers[0], inbound(ids[0])), 200);
    const duplicateResults = await Promise.all([request(workers[0], inbound(ids[1])), request(workers[1], inbound(ids[1]))]);
    assert.deepEqual(duplicateResults, [200, 200]);

    const statusId = "wamid." + randomUUID();
    const outbound = await db.message.create({ data: { conversationId: conversation.id, direction: "outbound",
      body: "Synthetic outgoing history", status: "sent", providerMessageId: statusId } });
    const receipt = (status: string, id = statusId) => ({ id, status, recipient_id: phone });
    assert.equal(await request(workers[0], envelope({ ids: [ids[2]], statuses: [receipt("read")] })), 200);
    assert.equal(await request(workers[1], envelope({ statuses: [receipt("sent")] })), 200);
    assert.equal(await request(workers[1], envelope({ statuses: [receipt("delivered")], phoneId: otherSource.phoneNumberId }), { invalid: true }), 503);
    assert.equal(await request(workers[1], envelope({ statuses: [receipt("read", "wamid.unmatched")] })), 503);
    const read = await db.message.findUniqueOrThrow({ where: { id: outbound.id } });
    assert.equal(read.status, "read");
    assert.ok(read.readAt);

    const locked = latch(), unlock = latch();
    const block = db.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE "Notification" IN ACCESS EXCLUSIVE MODE`;
      locked.release();
      await unlock.ready;
    }, { timeout: 45_000 });
    await locked.ready;
    try {
      assert.ok(Number(await request(workers[0], inbound(ids[3]))) >= 500);
    } finally {
      unlock.release();
      await block;
    }
    assert.equal(await db.message.count({ where: { providerMessageId: ids[3] } }), 0);
    await db.$executeRaw`CREATE FUNCTION qevora_test_reject_notification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic notification persistence failure'; END $$`;
    await db.$executeRaw`CREATE TRIGGER qevora_test_reject_notification BEFORE INSERT ON "Notification"
      FOR EACH ROW EXECUTE FUNCTION qevora_test_reject_notification()`;
    try {
      assert.equal(await request(workers[0], inbound(ids[3])), 503);
      assert.equal(await db.message.count({ where: { providerMessageId: ids[3] } }), 0);
    } finally {
      await db.$executeRaw`DROP TRIGGER qevora_test_reject_notification ON "Notification"`;
      await db.$executeRaw`DROP FUNCTION qevora_test_reject_notification()`;
    }
    assert.equal(await request(workers[0], inbound(ids[3])), 200);

    assert.equal(await request(workers[0], inbound(ids[4]), { loseResponse: true }), 27);
    workers[0] = fixtureProcess(transitionCwd);
    assert.equal(await request(workers[0], inbound(ids[4])), 200);

    const migrationSchema = process.env.QEVORA_07D_MIGRATION_SCHEMA;
    if (migrationSchema) {
      const held = latch(), releaseMigration = latch();
      const holdMigration = db.$transaction(async tx => {
        await tx.$executeRaw`LOCK TABLE "ChatbotSession" IN SHARE MODE`;
        held.release();
        await releaseMigration.ready;
      }, { timeout: 40_000 });
      await held.ready;
      const prisma = spawn(process.execPath, [resolve("node_modules/prisma/build/index.js"), "migrate", "deploy", "--schema", migrationSchema], { stdio: "inherit" });
      const exit = once(prisma, "exit");
      try {
        let migrationWaiting = false;
        for (let i = 0; i < 60 && !migrationWaiting; i++) {
          const [row] = await db.$queryRaw<{ found: boolean }[]>`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
            AND query LIKE '%ALTER TABLE "ChatbotSession" ADD COLUMN%') AS found`;
          migrationWaiting = row.found;
          if (!migrationWaiting) await delay(200);
        }
        assert.equal(migrationWaiting, true, "07D DDL must overlap webhook receipt");
        assert.equal(await request(workers[0], inbound(ids[5])), 200);
      } finally {
        releaseMigration.release();
        await holdMigration;
        assert.equal((await exit)[0], 0);
      }
      const [state] = await db.$queryRaw<{ applied: bigint; enabled: boolean; armed: bigint }[]>`SELECT
        (SELECT count(*) FROM "_prisma_migrations" WHERE migration_name='20261208140000_chatbot_activation_controls'
         AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied,
        "genericChatbotCommercialEnabled" AS enabled,
        (SELECT count(*) FROM "ChatbotActivationControl" WHERE enabled) AS armed
        FROM "Company" WHERE id=${company.id}`;
      assert.deepEqual(state, { applied: BigInt(1), enabled: false, armed: BigInt(0) });
    } else {
      assert.equal(await request(workers[0], inbound(ids[5])), 200);
    }
    workers.push(fixtureProcess());
    assert.equal(await request(workers[2], envelope({ ids: [ids[6], ids[0]] })), 200);
    assert.equal(await request(workers[1], inbound(ids[6])), 200);

    const rows = await db.message.findMany({ where: { conversationId: conversation.id, direction: "inbound" },
      select: { id: true, providerMessageId: true } });
    assert.deepEqual(rows.map(r => r.providerMessageId).sort(), [...ids].sort());
    const evidence = await db.conversationInboundEvent.findMany({ where: { conversationId: conversation.id }, select: { messageId: true } });
    assert.deepEqual(evidence.map(e => e.messageId).sort(), rows.map(m => m.id).sort());
    assert.equal(await db.notification.count({ where: { conversationId: conversation.id } }), ids.length);
    assert.equal(await db.message.count({ where: { conversationId: conversation.id, direction: "outbound" } }), 1);
    const drain = await readMaintenanceDrain(db, company.id);
    assert.equal(drain.pendingCampaignRecipients, 130);
    assert.deepEqual(drain.manualText, [{ status: "UNKNOWN", _count: 2 }]);
    assert.deepEqual(drain.manualMedia, [{ status: "UNKNOWN", _count: 3 }]);
    assert.deepEqual(await inventory(), protectedBefore);
  } finally {
    for (const worker of workers) worker.kill();
    await db.$disconnect();
  }
});
