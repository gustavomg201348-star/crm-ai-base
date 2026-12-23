import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { NextRequest } from "next/server";
import * as XLSX from "xlsx";
import { assertOpenCreditCommercialOperationTestDatabase } from "./opencredit-commercial-operation-postgres.guard";

assertOpenCreditCommercialOperationTestDatabase(process.env);

test("authenticated dynamic export, >1000 contacts, union, tenant isolation and no mutations", async () => {
  const { prisma: db } = await import("./db");
  const { createSessionToken, hashPassword } = await import("./auth");
  const { POST } = await import("../app/api/settings/tags/export/route");
  const { GET } = await import("../app/api/settings/tags/route");
  try {
    const company = await db.company.create({ data: { name: "Synthetic export company" } });
    const other = await db.company.create({ data: { name: "Synthetic foreign company" } });
    const actor = (role: string, companyId = company.id) => db.user.create({ data: {
      companyId, name: role, role, email: randomUUID() + "@invalid.test", passwordHash: hashPassword("synthetic-export-password")
    } });
    const admin = await actor("ADMIN");
    const supervisor = await actor("SUPERVISOR");
    const agent = await actor("AGENT");
    const foreign = await actor("ADMIN", other.id);
    const req = (user: typeof admin | null, body?: unknown) => new NextRequest("http://localhost:3000/api/settings/tags/export", {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(user ? { cookie: "crm_session=" + createSessionToken({ ...user, role: user.role as "ADMIN" }, user.passwordHash) } : {}),
        "Content-Type": "application/json"
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const makeTag = (name: string, companyId = company.id) => db.tag.create({ data: { companyId, name, color: "#111111" } });
    const first = await makeTag("Existente");
    const outside = await makeTag("Externa", other.id);
    const selected = { mode: "count", tagIds: [first.id] };
    assert.equal((await POST(req(null, selected))).status, 401);
    for (const user of [supervisor, agent]) assert.equal((await POST(req(user, selected))).status, 403);
    assert.equal((await POST(req(foreign, selected))).status, 400);
    assert.equal((await POST(req(admin, { mode: "count", tagIds: [] }))).status, 400);
    const contacts = Array.from({ length: 1005 }, (_, i) => ({
      id: randomUUID(), companyId: company.id, name: "Cliente " + i.toString().padStart(4, "0"),
      cpf: i.toString().padStart(11, "0"), phone: "(31) 98765-4321"
    }));
    await db.contact.createMany({ data: contacts });
    await db.contactTag.createMany({ data: contacts.map((contact) => ({ contactId: contact.id, tagId: first.id })) });
    const otherContact = await db.contact.create({ data: { companyId: other.id, name: "Externo", phone: "" } });
    await db.contactTag.create({ data: { contactId: otherContact.id, tagId: outside.id } });
    const second = await makeTag("Nova");
    await db.tag.update({ where: { id: first.id }, data: { name: "Renomeada" } });
    const conversationOnly = await db.contact.create({ data: { companyId: company.id, name: "Só conversa", phone: "00123", cpf: "00001234567" } });
    const conversation = await db.conversation.create({ data: { contactId: conversationOnly.id } });
    const anotherConversation = await db.conversation.create({ data: { contactId: contacts[0].id } });
    await db.conversationTag.createMany({ data: [
      { companyId: company.id, conversationId: conversation.id, tagId: second.id },
      { companyId: company.id, conversationId: anotherConversation.id, tagId: second.id }
    ] });
    await db.contactTag.create({ data: { contactId: contacts[0].id, tagId: second.id } });
    const tags = await (await GET(req(admin))).json();
    assert.deepEqual(new Set(tags.tags.map((tag: { name: string }) => tag.name)), new Set(["Renomeada", "Nova"]));
    assert.equal((await POST(req(admin, { mode: "count", tagIds: [first.id, outside.id] }))).status, 400);
    const matching = [first.id, second.id, first.id];
    const snapshot = async () => Promise.all([
      db.contact.findMany({ where: { companyId: company.id }, orderBy: { id: "asc" } }),
      db.tag.findMany({ where: { companyId: company.id }, orderBy: { id: "asc" } }),
      db.contactTag.findMany({ where: { contact: { companyId: company.id } }, orderBy: [{ contactId: "asc" }, { tagId: "asc" }] }),
      db.conversationTag.findMany({ where: { companyId: company.id }, orderBy: { id: "asc" } }),
      db.conversation.findMany({ where: { contact: { companyId: company.id } }, orderBy: { id: "asc" } })
    ]);
    const before = await snapshot();
    const count = async (tagIds: string[]) => (await (await POST(req(admin, { mode: "count", tagIds }))).json()).count;
    assert.equal(await count([first.id]), 1005);
    assert.equal(await count([second.id]), 2);
    assert.equal(await count(matching), 1006);
    const response = await POST(req(admin, { mode: "export", tagIds: matching }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-disposition") ?? "", /\.xlsx/);
    const sheet = XLSX.read(await response.arrayBuffer(), { type: "array" }).Sheets.Clientes;
    const rows = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: true });
    assert.equal(rows.length, 1007);
    assert.equal(new Set(rows.slice(1).map((row) => row[0])).size, 1006);
    assert.deepEqual(rows.find((row) => row[0] === "Cliente 0000"), ["Cliente 0000", "00000000000", "5531987654321", "Nova | Renomeada"]);
    assert.deepEqual(rows.find((row) => row[0] === "Só conversa"), ["Só conversa", "00001234567", "00123", "Nova"]);
    assert.ok(!rows.some((row) => row.includes("Externo") || row.includes("Externa")));
    assert.deepEqual(await snapshot(), before);
  } finally { await db.$disconnect(); }
});
