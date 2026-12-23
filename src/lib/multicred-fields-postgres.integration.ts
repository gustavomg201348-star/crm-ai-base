import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";

const url = new URL(process.env.DATABASE_URL ?? "invalid:");
assert.equal(process.env.MULTICRED_FIELDS_POSTGRES_TEST, "1");
assert.equal(process.env.CI, "true");
assert.equal(url.protocol, "postgresql:");
assert(["127.0.0.1", "localhost"].includes(url.hostname));
assert(["5432", "55432"].includes(url.port));
assert.equal(url.pathname, "/qevora_multicred_fields_test");
assert.equal(url.username, "qevora_ci");
assert.equal(url.password, "qevora_ci_password");
assert.equal(url.search, "?schema=public");

async function main() {
  const { prisma: db } = await import("./db");
  const { createSessionToken, hashPassword } = await import("./auth");
  const { GET, POST } = await import("../app/api/proposals/route");
  const { PATCH } = await import("../app/api/proposals/[id]/route");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Error("EXTERNAL_TRANSPORT_FORBIDDEN"); };
  after(async () => { globalThis.fetch = originalFetch; await db.$disconnect(); });
  const company = await db.company.create({ data: { name: "Synthetic financial fields" } });
  const foreign = await db.company.create({ data: { name: "Synthetic foreign fields" } });
  const passwordHash = hashPassword("synthetic-fields-only");
  const user = (companyId: string, role: string) => db.user.create({ data: { companyId, role,
    name: "Synthetic operator", email: randomUUID() + "@invalid.test", passwordHash } });
  const admin = await user(company.id, "ADMIN"), agent = await user(company.id, "AGENT"), other = await user(foreign.id, "ADMIN");
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic fields client", phone: "SYNTHETIC_FIELDS", cpf: "70000000159" } });
  const client = await db.multicredClient.create({ data: { companyId: company.id, name: contact.name, cpf: contact.cpf!, contactId: contact.id } });
  const req = (path: string, body?: object, who: typeof admin | null = admin) => new NextRequest("http://localhost:3000" + path, {
    method: body === undefined ? "GET" : "POST", headers: {
      "Content-Type": "application/json",
      ...(who ? { cookie: "crm_session=" + createSessionToken({ ...who, role: who.role as "ADMIN" }, who.passwordHash) } : {})
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const create = (body: object = {}, who = admin) => POST(req("/api/proposals", { bank: "Synthetic bank", agreement: "FGTS", product: "FGTS", multicredClientId: client.id,
    amount: "100,01", financedAmount: "200,02", releasedAmount: "90,03", commission: "1,04", ...body }, who));
  const patch = (id: string, body: object, who = admin) => PATCH(req("/api/proposals/" + id, body, who), { params: Promise.resolve({ id }) });
  let id = "";
  let failAudit = false;
  db.$use(async (params, next) => {
    if (failAudit && params.model === "ProposalHistory" && params.action === "createMany") throw Error("SYNTHETIC_AUDIT_FAILURE");
    return next(params);
  });

  await test("legacy and omitted fields stay null without deriving gross from other values", async () => {
    const response = await create();
    assert.equal(response.status, 201);
    const row = (await response.json()).proposal;
    id = row.id;
    assert.equal(row.grossAmount, null);
    assert.equal(row.endorsementDate, null);
    assert.equal(row.amount, "100.01"); assert.equal(row.financedAmount, "200.02"); assert.equal(row.releasedAmount, "90.03");
  });
  await test("FGTS, CLT and INSS portabilidade preserve independent values and date-only output", async () => {
    for (const [agreement, product] of [["FGTS", "Antecipacao FGTS"], ["CLT", "Credito CLT"], ["INSS", "Portabilidade INSS"]]) {
      const response = await create({ agreement, product, grossAmount: "1.234,56", endorsementDate: "2024-02-29" });
      assert.equal(response.status, 201);
      const row = (await response.json()).proposal;
      assert.equal(row.grossAmount, "1234.56"); assert.equal(row.endorsementDate, "2024-02-29");
      assert.equal(row.amount, "100.01"); assert.equal(row.financedAmount, "200.02"); assert.equal(row.releasedAmount, "90.03");
      assert.equal(row.commission, "1.04");
      assert.equal(await db.proposal.count({ where: { companyId: company.id, multicredClientId: client.id, id: row.id } }), 1);
    }
    assert.equal(await db.proposal.count({ where: { companyId: company.id, multicredClientId: client.id } }), 4);
  });
  await test("invalid gross and invalid civil dates reject create and edit without partial effects", async () => {
    const before = await db.proposal.findUniqueOrThrow({ where: { id } });
    const count = await db.proposal.count({ where: { companyId: company.id } });
    const auditCount = await db.proposalHistory.count({ where: { proposalId: id } });
    for (const body of [
      ...[-1, "1.001", "1.000", "1e3", false, {}, " ", "90071992547409.92"].map(grossAmount => ({ grossAmount })),
      ...["2026-02-30", "1900-02-29", "2026-01-01T00:00:00Z", "0000-01-01", "2026-1-01", 123, {}].map(endorsementDate => ({ endorsementDate }))
    ]) {
      assert.equal((await create(body)).status, 400);
      assert.equal((await patch(id, body)).status, 400);
    }
    assert.equal(await db.proposal.count({ where: { companyId: company.id } }), count);
    assert.equal(await db.proposalHistory.count({ where: { proposalId: id } }), auditCount);
    assert.deepEqual(await db.proposal.findUniqueOrThrow({ where: { id } }), before);
  });
  await test("zero, explicit null and the maximum accepted cents round-trip independently", async () => {
    for (const [grossAmount, endorsementDate, expected] of [
      [0, "0001-01-01", "0"], ["90071992547409.91", "9999-12-31", "90071992547409.91"], [null, null, null]
    ] as const) {
      const response = await create({ grossAmount, endorsementDate });
      assert.equal(response.status, 201);
      const row = (await response.json()).proposal;
      assert.equal(row.grossAmount, expected); assert.equal(row.endorsementDate, endorsementDate);
      assert.equal(row.amount, "100.01"); assert.equal(row.releasedAmount, "90.03");
    }
  });
  await test("editing, clearing and no-op preserve cents, old fields and transactional history", async () => {
    const response = await patch(id, { grossAmount: "0,29", endorsementDate: "2018-11-04" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).proposal.endorsementDate, "2018-11-04");
    const financial = await db.proposalHistory.findFirstOrThrow({ where: { proposalId: id, action: "FINANCIAL_CHANGED" } });
    assert.deepEqual(JSON.parse(financial.detail!), { grossAmount: { before: null, after: "0.29" } });
    const dateEvent = await db.proposalHistory.findFirstOrThrow({ where: { proposalId: id, action: "ENDORSEMENT_DATE_CHANGED" } });
    assert.deepEqual(JSON.parse(dateEvent.detail!), { before: null, after: "2018-11-04" });
    assert.equal(dateEvent.companyId, company.id); assert.equal(dateEvent.userId, admin.id);
    const count = await db.proposalHistory.count({ where: { proposalId: id } });
    assert.equal((await patch(id, { grossAmount: "0.29", endorsementDate: "2018-11-04" })).status, 200);
    assert.equal(await db.proposalHistory.count({ where: { proposalId: id } }), count);
    assert.equal((await patch(id, { status: "ANALYSIS" })).status, 200);
    let row = await db.proposal.findUniqueOrThrow({ where: { id } });
    assert.equal(row.grossAmount?.toString(), "0.29"); assert.equal(row.endorsementDate, "2018-11-04");
    assert.equal((await patch(id, { grossAmount: "", endorsementDate: null })).status, 200);
    row = await db.proposal.findUniqueOrThrow({ where: { id } });
    assert.equal(row.grossAmount, null); assert.equal(row.endorsementDate, null);
    assert.equal(row.amount.toString(), "100.01"); assert.equal(row.financedAmount?.toString(), "200.02"); assert.equal(row.releasedAmount?.toString(), "90.03");
    const removed = await db.proposalHistory.findMany({ where: { proposalId: id, action: "ENDORSEMENT_DATE_CHANGED" } });
    assert(removed.some(event => JSON.stringify(JSON.parse(event.detail!)) === JSON.stringify({ before: "2018-11-04", after: null })));
  });
  await test("history failure rolls back the field mutation, never reports false success", async () => {
    const before = await db.proposal.findUniqueOrThrow({ where: { id } });
    failAudit = true;
    try { assert.equal((await patch(id, { grossAmount: "400,29", endorsementDate: "2026-01-01" })).status, 500); }
    finally { failAudit = false; }
    assert.deepEqual(await db.proposal.findUniqueOrThrow({ where: { id } }), before);
  });
  await test("ADMIN authorization and company isolation apply to values, date changes and filtering", async () => {
    assert.equal((await create({ grossAmount: "1" }, agent)).status, 403);
    assert.equal((await patch(id, { endorsementDate: "2026-01-01" }, agent)).status, 403);
    assert.equal((await patch(id, { endorsementDate: "2026-01-01" }, other)).status, 404);
    assert.equal((await GET(req("/api/proposals?endorsementFrom=2024-01-01", undefined, null))).status, 401);
    assert.equal((await GET(req("/api/proposals?endorsementFrom=2024-01-01", undefined, agent))).status, 403);
    assert.equal((await GET(req("/api/proposals?endorsementFrom=2024-01-01", undefined, other))).status, 200);
    assert.equal((await (await GET(req("/api/proposals", undefined, other))).json()).proposals.length, 0);
  });
  await test("inclusive endorsement and creation ranges combine without changing existing metric formulas", async () => {
    const query = "/api/proposals?page=1&pageSize=25&period=custom&from=2026-01-01&to=2026-01-01&endorsementFrom=2024-02-29&endorsementTo=2024-02-29";
    await db.proposal.updateMany({ where: { companyId: company.id }, data: { createdAt: new Date("2026-01-01T12:00:00Z") } });
    const data = await (await GET(req(query))).json();
    assert.equal(data.proposals.length, 3); assert.equal(data.pagination.total, 3);
    assert.equal(data.metrics.totalAmount, 90.03 * 3);
    assert(data.proposals.every((row: { endorsementDate: string; companyId?: string }) => row.endorsementDate === "2024-02-29"));
    const before = await (await GET(req(query))).json();
    assert.equal((await patch(data.proposals[0].id, { grossAmount: "9999,99" })).status, 200);
    // The existing aggregate query has no orderBy; compare every value by group key.
    const normalizeMetrics = (metrics: {
      conversionByProduct: Array<{ name: string }>;
      conversionByBank: Array<{ name: string }>;
      productionByOperator: Array<{ userId: string }>;
    }) => ({
      ...metrics,
      conversionByProduct: [...metrics.conversionByProduct].sort((a, b) => a.name.localeCompare(b.name)),
      conversionByBank: [...metrics.conversionByBank].sort((a, b) => a.name.localeCompare(b.name)),
      productionByOperator: [...metrics.productionByOperator].sort((a, b) => a.userId.localeCompare(b.userId))
    });
    assert.deepEqual(normalizeMetrics((await (await GET(req(query))).json()).metrics), normalizeMetrics(before.metrics));
    const inverted = await GET(req(query.replace("endorsementTo=2024-02-29", "endorsementTo=2024-02-28")));
    assert.equal(inverted.status, 400);
    assert.equal((await inverted.json()).error, "INVALID_REQUEST");
    assert.equal((await GET(req("/api/proposals?endorsementFrom=2026-02-30"))).status, 400);
    assert.equal((await GET(req(query.replace("to=2026-01-01", "to=2025-12-31")))).status, 200);
  });
  await test("database checks reject impossible dates and negative gross on direct writes", async () => {
    for (const endorsementDate of ["2026-02-30", "2026-01-01T00:00:00Z", "0000-01-01"]) {
      await assert.rejects(db.proposal.update({ where: { id }, data: { endorsementDate } }));
    }
    await assert.rejects(db.proposal.update({ where: { id }, data: { grossAmount: "-0.01" } }));
  });
  await test("concurrent financial/date edits commit whole audited transitions or return conflict", async () => {
    const before = await db.proposalHistory.count({ where: { proposalId: id } });
    const responses = await Promise.all([patch(id, { grossAmount: "222.29" }), patch(id, { endorsementDate: "2026-12-31" })]);
    assert(responses.every(response => [200, 409].includes(response.status)));
    assert(responses.some(response => response.status === 200));
    const row = await db.proposal.findUniqueOrThrow({ where: { id } });
    assert.equal(row.grossAmount?.toString() ?? null, responses[0].status === 200 ? "222.29" : null);
    assert.equal(row.endorsementDate, responses[1].status === 200 ? "2026-12-31" : null);
    assert.equal(await db.proposalHistory.count({ where: { proposalId: id } }), before + responses.filter(response => response.status === 200).length);
  });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
