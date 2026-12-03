import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { emptyEditorDocument } from "./chatbot-visual-editor";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/qevora_visual_drafts_test");
assert.equal(url.search, "?schema=public");

async function main() {
  const { prisma } = await import("./db");
  const { createSessionToken } = await import("./auth");
  const api = await import("../app/api/chatbot/drafts/route");
  after(() => prisma.$disconnect());

  test("authenticated draft lifecycle preserves publication, tenant scope and concurrent changes", async () => {
    const [company, other] = await Promise.all([
      prisma.company.create({ data: { name: "Draft test" } }), prisma.company.create({ data: { name: "Other tenant" } })
    ]);
    async function token(companyId: string, role: "ADMIN" | "SUPERVISOR" | "AGENT") {
      const user = await prisma.user.create({ data: { companyId, name: role, role,
        email: randomUUID() + "@invalid.test", passwordHash: "synthetic" } });
      return createSessionToken({ ...user, role }, user.passwordHash);
    }
    const [admin, secondAdmin, foreign, supervisor, agent] = await Promise.all([
      token(company.id, "ADMIN"), token(company.id, "ADMIN"), token(other.id, "ADMIN"), token(company.id, "SUPERVISOR"), token(company.id, "AGENT")
    ]);
    const request = (method: string, auth?: string, search = "", body?: object) => new NextRequest("https://synthetic.invalid/api/chatbot/drafts" + search, {
      method, headers: auth ? { cookie: "crm_session=" + auth, "Content-Type": "application/json" } : {}, body: JSON.stringify(body)
    });
    assert.equal((await api.GET(request("GET"))).status, 401);
    for (const denied of [supervisor, agent]) {
      assert.equal((await api.GET(request("GET", denied))).status, 403);
      assert.equal((await api.POST(request("POST", denied, "", { name: "Proibido" }))).status, 403);
      assert.equal((await api.PATCH(request("PATCH", denied))).status, 403);
    }
    const empty = await api.POST(request("POST", admin, "", { name: "Vazio" }));
    assert.equal(empty.status, 201);
    assert.deepEqual((await empty.json()).draft.document, emptyEditorDocument());
    const flow = await prisma.chatbotFlow.create({ data: { companyId: company.id, name: "Fixado" } });
    const version = await prisma.chatbotFlowVersion.create({ data: {
      companyId: company.id, flowId: flow.id, number: 1, status: "PUBLISHED", publishedAt: new Date(),
      definition: JSON.stringify({ schemaVersion: 1, entryStepId: "end", steps: [{ type: "END", id: "end" }] })
    } });
    await prisma.chatbotFlow.update({ where: { id: flow.id }, data: { publishedVersionId: version.id } });
    const publishedBefore = await prisma.chatbotFlow.findUnique({ where: { id: flow.id } });

    assert.equal((await api.POST(request("POST", foreign, "", { name: "Cópia", sourceVersionId: version.id }))).status, 404);
    const created = await api.POST(request("POST", admin, "", { name: "Fluxo sintético", sourceVersionId: version.id }));
    assert.equal(created.status, 201);
    const { draft } = await created.json();
    assert.equal(draft.document.blocks[0].step.id, "end");
    const id = "?id=" + draft.id;
    assert.equal((await api.GET(request("GET", foreign, id))).status, 404);
    assert.equal((await api.PATCH(request("PATCH", foreign, id, { revision: 0, action: "archive" }))).status, 404);
    assert.equal((await api.POST(request("POST", foreign, "", { name: "Cópia", sourceDraftId: draft.id }))).status, 404);
    assert.deepEqual((await (await api.GET(request("GET", foreign))).json()).drafts, []);

    const document = { ...emptyEditorDocument(), blocks: [{ step: { id: "text", type: "TEXT", text: "", next: "" }, position: { x: 22, y: 66 } }] };
    const viewport = { x: 10, y: 40, zoom: 0.8 };
    const payload = { action: "save", name: "Renomeado", revision: 0, document, viewport };
    assert.equal((await api.PATCH(request("PATCH", admin, id, { ...payload, companyId: other.id }))).status, 400);
    const saves = await Promise.all([api.PATCH(request("PATCH", admin, id, payload)), api.PATCH(request("PATCH", secondAdmin, id, payload))]);
    assert.deepEqual(saves.map(response => response.status).sort(), [200, 409]);
    const reopened = (await (await api.GET(request("GET", admin, id))).json()).draft;
    assert.equal(reopened.name, "Renomeado");
    assert.deepEqual(reopened.document, document);
    assert.deepEqual(reopened.viewport, viewport);
    assert.equal(reopened.revision, 1);

    const duplicate = (await (await api.POST(request("POST", admin, "", { sourceDraftId: draft.id, name: "Duplicado" }))).json()).draft;
    assert.notEqual(duplicate.id, draft.id);
    assert.deepEqual(duplicate.document, document);
    assert.deepEqual(duplicate.viewport, viewport);
    assert.equal((await (await api.GET(request("GET", admin, "?q=Renomeado"))).json()).drafts.length, 1);

    assert.equal((await api.PATCH(request("PATCH", admin, id, { revision: 1, action: "archive" }))).status, 200);
    assert.equal((await api.PATCH(request("PATCH", admin, id, { ...payload, revision: 2 }))).status, 409);
    assert.equal((await (await api.GET(request("GET", admin, "?archived=1"))).json()).drafts[0].id, draft.id);
    assert.equal((await api.PATCH(request("PATCH", admin, id, { revision: 2, action: "restore" }))).status, 200);
    assert.equal((await (await api.GET(request("GET", admin, id))).json()).draft.archivedAt, null);

    assert.equal(await prisma.chatbotFlow.count({ where: { companyId: company.id } }), 1);
    assert.equal(await prisma.chatbotFlowVersion.count({ where: { companyId: company.id } }), 1);
    assert.deepEqual(await prisma.chatbotFlow.findUnique({ where: { id: flow.id } }), publishedBefore);
    assert.deepEqual(await prisma.chatbotFlowVersion.findUnique({ where: { id: version.id } }), version);
  });
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
