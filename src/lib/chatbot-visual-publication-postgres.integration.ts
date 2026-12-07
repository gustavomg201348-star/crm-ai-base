import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { matchCltCampaignTrigger } from "./chatbot-clt-campaign-binding";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";
import type { ChatbotDefinition } from "./chatbot-definition";
import { createChatbotFoundation } from "./chatbot-foundation.service";
import { createEditorHistory, emptyEditorDocument } from "./chatbot-visual-editor";
import { visualDraftFlowId } from "./chatbot-visual-publication";
import { compareChatbotVersions } from "./chatbot-visual-version-comparison";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_visual_drafts_test");
assert.equal(url.search, "?schema=public");

const definition: ChatbotDefinition = { schemaVersion: 1, entryStepId: "text", steps: [
  { id: "end", type: "END" },
  { id: "text", type: "TEXT", text: "Mensagem sintética", next: "input" },
  { id: "input", type: "INPUT", text: "Informe a preferência", variable: "answer", maxLength: 30, next: "condition" },
  { id: "condition", type: "CONDITION", variable: "answer", branches: [{ equals: "sim", next: "buttons" }], otherwise: "list" },
  { id: "buttons", type: "BUTTONS", text: "Confirme", options: [{ id: "first", title: "Primeiro", next: "end" }, { id: "second", title: "Segundo", next: "human" }] },
  { id: "list", type: "LIST", text: "Escolha", buttonText: "Opções", options: [{ id: "last", title: "Atendimento", description: "Sintético", next: "human" }] },
  { id: "human", type: "HANDOFF", queue: "DEFAULT" }
] };

async function main() {
  const { prisma: db } = await import("./db");
  const { createSessionToken } = await import("./auth");
  const drafts = await import("../app/api/chatbot/drafts/route");
  const versions = await import("../app/api/chatbot/versions/route");
  after(() => db.$disconnect());

  test("publication validates seven blocks, records attribution and serializes writes without touching commercial state", async () => {
    const company = await db.company.create({ data: { name: "Visual publication", cltChatbotEnabled: true } });
    const foreign = await db.company.create({ data: { name: "Other publication tenant" } });
    async function actor(companyId: string, name: string, role: "ADMIN" | "SUPERVISOR" | "AGENT" = "ADMIN") {
      const user = await db.user.create({ data: { companyId, name, role, email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      return { ...user, token: createSessionToken({ ...user, role }, user.passwordHash) };
    }
    const [admin, another, outsider, supervisor, agent] = await Promise.all([
      actor(company.id, "Autora sintética"), actor(company.id, "Segunda administradora"), actor(foreign.id, "Outro tenant"),
      actor(company.id, "Supervisão", "SUPERVISOR"), actor(company.id, "Operação", "AGENT")
    ]);
    function request(method: string, path: string, token?: string, body?: object) {
      return new NextRequest("https://synthetic.invalid/api/chatbot/" + path, {
        method, headers: token ? { cookie: "crm_session=" + token, "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined
      });
    }
    async function create(name: string, sourceVersionId?: string) {
      const reply = await drafts.POST(request("POST", "drafts", admin.token, { name, sourceVersionId }));
      assert.equal(reply.status, 201);
      return (await reply.json()).draft;
    }
    const patch = (id: string, token: string | undefined, data: object) =>
      drafts.PATCH(request("PATCH", "drafts?id=" + id, token, data));
    const publish = (id: string, revision: number, latestVersionId: string | null, token = admin.token) =>
      patch(id, token, { action: "publish", revision, latestVersionId });
    const history = (query: string, token = admin.token) => versions.GET(request("GET", "versions?" + query, token));
    const save = (id: string, revision: number, document: unknown) =>
      patch(id, admin.token, { action: "save", revision, name: "Qualificação visual", document, viewport: { x: 10, y: 40, zoom: 0.8 } });

    const clt = buildCltQualificationDefinition();
    const foundation = createChatbotFoundation(db);
    const legacy = await foundation.createDraft({ companyId: company.id, name: "CLT", definition: clt });
    const cltVersion = await foundation.publishVersion({ companyId: company.id, flowId: legacy.flow.id, versionId: legacy.version.id, expectedRevision: 0 });
    const channel = await db.channel.create({ data: { companyId: company.id, name: "Sintético", provider: "meta" } });
    const contact = await db.contact.create({ data: { companyId: company.id, name: "Sintético", phone: "00000000000" } });
    const conversation = await db.conversation.create({ data: { contactId: contact.id, channelId: channel.id } });
    const campaign = await db.campaign.create({ data: { companyId: company.id, channelId: channel.id, name: "Campanha sintética",
      message: "Fixture", messageType: "TEMPLATE", templateName: "fixture", templateLanguage: "pt_BR" } });
    const binding = await db.cltChatbotCampaignBinding.create({ data: { companyId: company.id, channelId: channel.id, campaignId: campaign.id,
      templateName: "fixture", templateLanguage: "pt_BR", optionId: "CONFERIR", flowId: legacy.flow.id, flowVersionId: cltVersion.id,
      enabled: true, enabledAt: new Date(), activatedByUserId: admin.id } });
    const sessionInput = { companyId: company.id, channelId: channel.id, contactId: contact.id, conversationId: conversation.id,
      expiresAt: new Date(Date.now() + 60_000) };
    const session = await foundation.createSession({ ...sessionInput, flowId: legacy.flow.id, flowVersionId: cltVersion.id });
    const commerce = async () => db.$transaction([
      db.campaign.findMany({ where: { companyId: company.id } }),
      db.cltChatbotCampaignBinding.findMany({ where: { companyId: company.id } }),
      db.chatbotFlow.findUniqueOrThrow({ where: { id: legacy.flow.id } }),
      db.chatbotFlowVersion.findUniqueOrThrow({ where: { id: cltVersion.id } }),
      db.chatbotSession.findMany({ where: { companyId: company.id } }),
      db.chatbotEvent.count({ where: { companyId: company.id } }),
      db.chatbotOutbox.count({ where: { companyId: company.id } }),
      db.outboundOperation.count({ where: { companyId: company.id } }),
      db.conversationAuthority.count({ where: { companyId: company.id } }),
      db.message.count({ where: { conversationId: conversation.id } })
    ]);
    const before = await commerce();

    const draft = await create("Qualificação visual", cltVersion.id);
    const flowId = visualDraftFlowId(draft.id);
    assert.notEqual(flowId, legacy.flow.id);
    assert.equal((await drafts.PATCH(request("PATCH", "drafts?id=" + draft.id, undefined, { action: "publish", revision: 0, latestVersionId: null }))).status, 401);
    assert.equal((await versions.GET(request("GET", "versions?draftId=" + draft.id))).status, 401);
    for (const denied of [supervisor, agent]) {
      assert.equal((await publish(draft.id, 0, null, denied.token)).status, 403);
      assert.equal((await history("draftId=" + draft.id, denied.token)).status, 403);
    }
    assert.equal((await publish(draft.id, 0, null, outsider.token)).status, 404);
    assert.equal((await history("draftId=" + draft.id, outsider.token)).status, 404);

    assert.equal((await save(draft.id, 0, emptyEditorDocument())).status, 200);
    const incomplete = await publish(draft.id, 1, null);
    assert.equal(incomplete.status, 422);
    assert((await incomplete.json()).issues.some(({ code }: { code: string }) => code === "EMPTY"));

    const valid = createEditorHistory(definition).present;
    const invalid = structuredClone(valid);
    const first = invalid.blocks.find(({ step }) => step.id === "text")!.step;
    assert.equal(first.type, "TEXT");
    first.next = "text";
    assert.equal((await save(draft.id, 1, invalid)).status, 200);
    const cyclic = await publish(draft.id, 2, null);
    assert.equal(cyclic.status, 422);
    assert((await cyclic.json()).issues.some(({ code }: { code: string }) => code === "CYCLE"));
    assert.equal((await db.chatbotFlow.count({ where: { id: flowId } })), 0);

    assert.equal((await save(draft.id, 2, valid)).status, 200);
    assert.equal((await publish(draft.id, 2, null)).status, 409);
    const concurrent = await Promise.all([publish(draft.id, 3, null), publish(draft.id, 3, null, another.token)]);
    assert.deepEqual(concurrent.map(result => result.status).sort(), [201, 409]);
    const firstWinner = concurrent[0].status === 201 ? admin : another;
    const result = await concurrent.find(item => item.status === 201)!.json();
    const v1 = result.version;
    assert.equal(result.revision, 4);
    assert.equal(v1.number, 1);
    assert.equal(v1.actorId, firstWinner.id);
    assert.equal(v1.actorName, firstWinner.name);
    assert.equal(v1.draftRevision, 3);
    assert.equal(v1.fingerprint, createHash("sha256").update(canonicalChatbotValue(definition)).digest("hex"));
    const original = await db.chatbotFlowVersion.findUniqueOrThrow({ where: { id: v1.id } });
    assert.deepEqual(JSON.parse(original.definition), definition);
    assert.equal((await history("flowId=" + flowId + "&versionId=" + v1.id, outsider.token)).status, 404);
    assert.equal((await publish(draft.id, 4, null)).status, 409);
    assert.equal((await (await publish(draft.id, 4, v1.id)).json()).error, "ALREADY_PUBLISHED");

    const fork = await create("Segunda revisão", v1.id);
    assert.equal(visualDraftFlowId(fork.id), flowId);
    const altered = structuredClone(fork.document) as typeof valid;
    const message = altered.blocks.find(({ step }) => step.id === "text")!.step;
    assert.equal(message.type, "TEXT");
    message.text = "Mensagem revisada";
    assert.equal((await save(fork.id, 0, altered)).status, 200);
    const race = await Promise.all([publish(fork.id, 1, v1.id), save(fork.id, 1, valid)]);
    assert.deepEqual(race.map(item => item.status).sort(), race[0].status === 201 ? [201, 409] : [200, 409]);
    const next = race[0].status === 201 ? race[0] : await (async () => {
      assert.equal((await save(fork.id, 2, altered)).status, 200);
      return publish(fork.id, 3, v1.id);
    })();
    assert.equal(next.status, 201);
    const v2 = (await next.json()).version;
    assert.equal(v2.number, 2);
    assert.notEqual(v1.fingerprint, v2.fingerprint);
    const rows = await (await history("draftId=" + draft.id)).json();
    assert.equal(rows.latestVersionId, v2.id);
    assert.deepEqual(rows.versions.map(({ number }: { number: number }) => number), [2, 1]);
    const v1Definition = (await (await history("draftId=" + draft.id + "&versionId=" + v1.id)).json()).definition;
    const v2Definition = (await (await history("draftId=" + draft.id + "&versionId=" + v2.id)).json()).definition;
    assert.deepEqual(v1Definition, definition);
    assert.deepEqual(compareChatbotVersions(v1Definition, v2Definition).changed.map(change => change.after.id), ["text"]);
    assert.deepEqual(await db.chatbotFlowVersion.findUniqueOrThrow({ where: { id: v1.id } }), original);
    await assert.rejects(db.chatbotFlowVersion.update({ where: { id: v1.id }, data: { definition: "{}" } }), /immutable/i);
    await assert.rejects(db.chatbotFlowVersion.delete({ where: { id: v1.id } }), /immutable/i);
    const visualFlow = await db.chatbotFlow.findUniqueOrThrow({ where: { id: flowId } });
    assert.equal(visualFlow.isActive, false);
    assert.equal(visualFlow.publishedVersionId, v2.id);
    await assert.rejects(foundation.createSession({ ...sessionInput, flowId, flowVersionId: v2.id }), /INVALID_SESSION_REFERENCE/);

    const parallelDrafts = await Promise.all([create("Rascunho A", v2.id), create("Rascunho B", v2.id)]);
    await Promise.all(parallelDrafts.map(async (branch, index) => {
      const changed = structuredClone(valid);
      const intro = changed.blocks.find(({ step }) => step.id === "text")!.step;
      assert.equal(intro.type, "TEXT");
      intro.text = "Terceira proposta " + index;
      assert.equal((await save(branch.id, 0, changed)).status, 200);
    }));
    const branchRace = await Promise.all(parallelDrafts.map(branch => publish(branch.id, 1, v2.id)));
    assert.deepEqual(branchRace.map(response => response.status).sort(), [201, 409]);
    const v3 = (await branchRace.find(response => response.status === 201)!.json()).version;
    assert.equal(v3.number, 3);
    assert.equal(await db.chatbotFlowVersion.count({ where: { companyId: company.id, flowId } }), 3);

    assert.equal(session.flowVersionId, cltVersion.id);
    assert(matchCltCampaignTrigger({ binding, campaign,
      reply: { companyId: company.id, channelId: channel.id, campaignId: campaign.id, campaignRecipientId: "synthetic-recipient",
        templateName: "fixture", templateLanguage: "pt_BR", status: "CONFIRMED", interactionType: "TEMPLATE_BUTTON",
        optionIdentity: "PROVIDER_ID", optionId: "CONFERIR", sourceMessageId: "synthetic-source" },
      version: { ...cltVersion, definition: clt, flow: { isActive: true, publishedVersionId: cltVersion.id } }
    }).matched);
    assert.deepEqual(await commerce(), before);
  });
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
