import assert from "node:assert/strict";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { createChatbotFoundation } from "./chatbot-foundation.service";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.hostname, "127.0.0.1"); assert.equal(url.pathname, "/qevora_trigger_upgrade_test"); assert.equal(url.search, "?schema=public");
const db = new PrismaClient({ log: [] }); after(() => db.$disconnect());
test("additive trigger migration preserves populated CLT records and supports application rollback", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "qevora-trigger-upgrade-"));
  const migration = "20261207140000_chatbot_visual_trigger_bindings";
  const run = promisify(execFile);
  async function migrate(schema: string) {
    await run(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "migrate", "deploy", "--schema", schema], { maxBuffer: 4 * 1024 * 1024 });
  }
  try {
    await cp("prisma/schema.postgres.prisma", path.join(root, "schema.prisma"));
    for (const entry of await readdir("prisma/migrations")) {
      if (entry < migration || entry === "migration_lock.toml") await cp(path.join("prisma/migrations", entry), path.join(root, "migrations", entry), { recursive: true });
    }
    await migrate(path.join(root, "schema.prisma"));
    const company = { id: randomUUID() };
    await db.$executeRaw`INSERT INTO "Company" (id, name, "cltChatbotEnabled") VALUES (${company.id}, 'Legacy upgrade fixture', TRUE)`;
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Legacy", provider: "meta" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic", phone: "00000000000" } });
    const conversation = await db.conversation.create({ data: { channelId: channel.id, contactId: contact.id } });
    const campaign = await db.campaign.create({ data: { companyId: company.id, channelId: channel.id, name: "Legacy campaign", message: "fixture", messageType: "TEMPLATE", templateName: "fixture", templateLanguage: "pt_BR" } });
    const foundation = createChatbotFoundation(db);
    const draft = await foundation.createDraft({ companyId: company.id, name: "Legacy CLT", definition: buildCltQualificationDefinition() });
    const version = await foundation.publishVersion({ companyId: company.id, flowId: draft.flow.id, versionId: draft.version.id, expectedRevision: 0 });
    await db.cltChatbotCampaignBinding.create({ data: { companyId: company.id, channelId: channel.id, campaignId: campaign.id,
      templateName: "fixture", templateLanguage: "pt_BR", optionId: "CONFERIR", flowId: draft.flow.id, flowVersionId: version.id, enabled: false } });
    const sessionId = randomUUID();
    await db.$executeRaw`INSERT INTO "ChatbotSession" (id, "companyId", "channelId", "conversationId",
      "contactId", "flowId", "flowVersionId", "activeConversationId", "currentStepId", "expiresAt", "updatedAt")
      VALUES (${sessionId}, ${company.id}, ${channel.id}, ${conversation.id},
      ${contact.id}, ${draft.flow.id}, ${version.id}, ${conversation.id}, ${buildCltQualificationDefinition().entryStepId},
      CURRENT_TIMESTAMP + INTERVAL '1 hour', CURRENT_TIMESTAMP)`;
    // Compare the full legacy projection across both subsequent migrations. Prisma's current
    // default SELECT includes the new fields and is intentionally not used against the older schema.
    const legacy = () => Promise.all([
      db.$queryRaw`SELECT to_jsonb(c) - ARRAY['genericChatbotCommercialEnabled','genericChatbotCommercialAuthorizedAt','genericChatbotCommercialAuthorizedByUserId','chatbotControlRevision','genericChatbotCommercialEpoch'] AS row
        FROM "Company" c ORDER BY id`,
      db.campaign.findMany(), db.chatbotFlow.findMany(), db.chatbotFlowVersion.findMany(),
      db.cltChatbotCampaignBinding.findMany(),
      db.$queryRaw`SELECT to_jsonb(s) - ARRAY['commercialBindingEventId','commercialInboundEventId','commercialAuthorizedAt','commercialActivationEventId'] AS row
        FROM "ChatbotSession" s ORDER BY id`,
      db.chatbotEvent.findMany(), db.outboundOperation.findMany()
    ]);
    const before = await legacy();
    await migrate(path.resolve("prisma/schema.postgres.prisma"));
    assert.deepEqual(await legacy(), before);
    assert.equal((await db.company.findUniqueOrThrow({ where: { id: company.id } })).genericChatbotCommercialEnabled, false);
    const upgraded = await db.company.findUniqueOrThrow({ where: { id: company.id } });
    assert.equal(upgraded.chatbotControlRevision, 0);
    assert.equal(upgraded.genericChatbotCommercialEpoch, BigInt(0));
    assert.equal((await db.chatbotSession.findUniqueOrThrow({ where: { id: sessionId } })).commercialActivationEventId, null);
    assert.equal(await db.chatbotActivationControl.count(), 0);
    assert.equal(await db.chatbotActivationEvent.count(), 0);
    assert.equal(await db.chatbotTriggerBinding.count(), 0); assert.equal(await db.chatbotTriggerBindingEvent.count(), 0);
    // The pre-07B foundation API still reads the same published CLT version and session.
    assert.equal((await foundation.getPublishedVersion({ companyId: company.id, flowId: draft.flow.id }))?.id, version.id);
  } finally { await rm(root, { recursive: true, force: true }); }
});
