import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";

function guard() {
  const url = new URL(process.env.DATABASE_URL ?? "invalid:");
  assert.equal(process.env.MULTICRED_UI_POSTGRES_TEST, "1");
  assert.equal(process.env.CI, "true");
  assert.equal(url.protocol, "postgresql:");
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert(["5432", "55432"].includes(url.port));
  assert.equal(url.pathname, "/qevora_multicred_ui_test");
  assert.equal(url.username, "qevora_ci");
  assert.equal(url.password, "qevora_ci_password");
  assert.equal(url.search, "?schema=public");
}
guard();

async function main() {
  const { prisma: db } = await import("./db");
  const { createSessionToken, hashPassword } = await import("./auth");
  const { GET } = await import("../app/api/proposals/route");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Error("EXTERNAL_TRANSPORT_FORBIDDEN");
  };
  after(async () => {
    globalThis.fetch = originalFetch;
    await db.$disconnect();
  });
  const company = await db.company.create({ data: { name: "Synthetic UI pagination" } });
  const foreign = await db.company.create({
    data: { name: "Synthetic other tenant UI pagination" }
  });
  const passwordHash = hashPassword("synthetic-ui-pagination-test-only");
  const user = (role: string, companyId = company.id) =>
    db.user.create({
      data: {
        companyId,
        role,
        name: "Synthetic " + role,
        passwordHash,
        email: randomUUID() + "@invalid.test"
      }
    });
  const admin = await user("ADMIN"),
    agent = await user("AGENT"),
    supervisor = await user("SUPERVISOR"),
    foreignAdmin = await user("ADMIN", foreign.id);
  const prefix = "ui-" + randomUUID();
  const contacts = Array.from({ length: 132 }, (_, i) => ({
    id: `${prefix}-contact-${String(i).padStart(3, "0")}`,
    companyId: company.id,
    name: `Cliente UI ${String(i).padStart(3, "0")}`,
    phone: "SYNTHETIC_NOT_A_PHONE_" + i,
    cpf: i === 0 ? "52998224725" : null
  }));
  await db.contact.createMany({ data: contacts });
  const client = await db.multicredClient.create({
    data: {
      companyId: company.id,
      name: "Cliente Multicred UI",
      cpf: "52998224725",
      contactId: contacts[0].id
    }
  });
  await db.proposal.createMany({
    data: contacts.map((contact, i) => ({
      id: `${prefix}-proposal-${String(i).padStart(3, "0")}`,
      companyId: company.id,
      contactId: contact.id,
      multicredClientId: i === 0 ? client.id : null,
      bank: i % 2 ? "Banco A" : "Banco B",
      product: i % 3 ? "Produto CLT" : "Produto FGTS",
      agreement: "Synthetic",
      contractNumber: `${prefix}-contract-${i}`,
      status: i % 2 ? "ANALYSIS" : "NEW",
      amount: "1250.50",
      releasedAmount: "1200.29",
      financedAmount: "1500.01",
      commission: "25.50",
      createdAt: new Date("2026-12-18T12:00:00Z")
    }))
  });
  const foreignContact = await db.contact.create({
    data: { companyId: foreign.id, name: "Foreign UI", phone: "SYNTHETIC_OTHER_TENANT" }
  });
  await db.proposal.createMany({
    data: Array.from({ length: 137 }, (_, i) => ({
      companyId: foreign.id,
      contactId: foreignContact.id,
      bank: "Banco A",
      product: "Produto CLT",
      agreement: "Synthetic",
      amount: "1",
      commission: 0,
      contractNumber: `${prefix}-foreign-${i}`
    }))
  });
  const actions: string[] = [];
  db.$use(async (params, next) => {
    actions.push(params.action);
    return next(params);
  });
  const req = (query = "", who: typeof admin | null = admin) =>
    new NextRequest("http://localhost:3000/api/proposals?" + query, {
      headers: who
        ? {
            cookie:
              "crm_session=" +
              createSessionToken({ ...who, role: who.role as "ADMIN" }, who.passwordHash)
          }
        : {}
    });
  const read = async (query = "", who = admin) => {
    const response = await GET(req(query, who));
    assert.equal(response.status, 200);
    return response.json();
  };

  test("legacy consumers keep 100 records and the same metrics without pagination metadata", async () => {
    const data = await read();
    assert.equal(data.proposals.length, 100);
    assert.equal(data.metrics.totalProposals, 132);
    assert(!("pagination" in data));
    assert.equal(data.proposals[0].amount, "1250.5");
    assert.equal(data.proposals[0].releasedAmount, "1200.29");
    assert.equal(data.proposals[0].financedAmount, "1500.01");
  });
  test("server pages reach all records beyond 100 without duplicates under tied timestamps", async () => {
    const ids: string[] = [];
    for (let page = 1; page <= 6; page++) {
      const data = await read(`page=${page}&pageSize=25`);
      assert.equal(data.pagination.page, page);
      assert.equal(data.pagination.total, 132);
      assert.equal(data.pagination.hasMore, page < 6);
      assert.equal(data.proposals.length, page < 6 ? 25 : 7);
      ids.push(...data.proposals.map((row: { id: string }) => row.id));
    }
    assert.equal(new Set(ids).size, 132);
    assert.deepEqual(ids, [...ids].sort().reverse());
  });
  test("25/50/100 are real server limits; out-of-range requests clamp and invalid inputs fail", async () => {
    for (const size of [25, 50, 100])
      assert.equal((await read(`page=1&pageSize=${size}`)).proposals.length, size);
    const last = await read("page=99999999&pageSize=50");
    assert.equal(last.pagination.page, 3);
    assert.equal(last.proposals.length, 32);
    assert.equal(last.pagination.hasMore, false);
    for (const query of ["page=0", "page=-1", "page=1.5", "pageSize=1000", "pageSize=0"])
      assert.equal((await GET(req(query))).status, 400);
  });
  test("existing financial indicators use the full filtered period independently of proposal pagination", async () => {
    const query = "status=ANALYSIS&bank=Banco%20A&period=custom&from=2026-12-18&to=2026-12-18";
    const full = await read(query);
    assert.equal(full.metrics.totalProposals, 66);
    assert.equal(full.metrics.analysisCount, 66);
    assert.equal(full.metrics.commissionForecast, 66 * 25.5);
    for (const page of ["page=1&pageSize=25", "page=2&pageSize=25", "page=1&pageSize=100"]) {
      const result = await read(`${query}&${page}`);
      assert.deepEqual(result.metrics, full.metrics);
    }
    const otherPeriod = await read("period=custom&from=2026-12-19&to=2026-12-19&page=1&pageSize=25");
    assert.equal(otherPeriod.metrics.totalProposals, 0);
    assert.equal(otherPeriod.metrics.commissionForecast, 0);
  });
  test("name, formatted CPF, contract and combined filters stay in company scope", async () => {
    for (const search of [
      "Cliente UI 131",
      "cliente ui 131",
      "529.982.247-25",
      `${prefix}-contract-130`
    ]) {
      const data = await read(
        new URLSearchParams({ search, page: "1", pageSize: "25" }).toString()
      );
      assert.equal(data.proposals.length, 1);
      assert.equal(data.pagination.total, 1);
    }
    const combined = await read("page=1&pageSize=50&status=ANALYSIS&bank=Banco%20A&product=CLT");
    assert(combined.proposals.length > 0);
    assert(
      combined.proposals.every(
        (row: { status: string; bank: string; product: string; id: string }) =>
          row.status === "ANALYSIS" &&
          row.bank === "Banco A" &&
          row.product.includes("CLT") &&
          row.id.startsWith(prefix)
      )
    );
    assert.equal(
      (
        await read(
          new URLSearchParams({ search: `${prefix}-foreign`, page: "1", pageSize: "25" }).toString()
        )
      ).proposals.length,
      0
    );
    assert.equal((await read("page=1&pageSize=25", foreignAdmin)).pagination.total, 137);
  });
  test("ADMIN-only permission is preserved and client-supplied company cannot expand scope", async () => {
    assert.equal((await GET(req("page=1", null))).status, 401);
    for (const who of [agent, supervisor])
      assert.equal((await GET(req("page=1", who))).status, 403);
    assert.equal((await read(`page=1&companyId=${foreign.id}`)).pagination.total, 132);
  });
  test("API reads perform no writes or outbound effects", async () => {
    assert(actions.length > 0);
    assert(actions.every((action) => ["findUnique", "findFirst", "findMany"].includes(action)));
    assert.equal(await db.conversation.count({ where: { contact: { companyId: company.id } } }), 0);
    assert.equal(await db.outboundOperation.count({ where: { companyId: company.id } }), 0);
  });
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
