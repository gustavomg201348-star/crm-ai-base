import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { NextRequest } from "next/server";

function guard() {
  const url = new URL(process.env.DATABASE_URL ?? "invalid:");
  assert.equal(process.env.MULTICRED_POSTGRES_TEST, "1");
  assert.equal(process.env.CI, "true");
  assert.equal(url.protocol, "postgresql:");
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert(["5432", "55432"].includes(url.port));
  assert.equal(url.pathname, "/qevora_multicred_test");
  assert.equal(url.username, "qevora_ci");
  assert.equal(url.password, "qevora_ci_password");
  assert.equal(url.search, "?schema=public");
}
guard();

async function main() {
  const { prisma: db } = await import("./db");
  const { createSessionToken, hashPassword } = await import("./auth");
  const clients = await import("../app/api/multicred/clients/route");
  const clientDetail = await import("../app/api/multicred/clients/[id]/route");
  const proposals = await import("../app/api/proposals/route");
  const proposalDetail = await import("../app/api/proposals/[id]/route");
  const { resolveProposalContact } = await import("./multicred-integrity");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("EXTERNAL_TRANSPORT_FORBIDDEN"); };
  after(async () => { globalThis.fetch = originalFetch; await db.$disconnect(); });
  const company = await db.company.create({ data: { name: "Synthetic Multicred" } });
  const foreign = await db.company.create({ data: { name: "Synthetic foreign Multicred" } });
  const passwordHash = hashPassword("synthetic-only-multicred-password");
  const user = (role: string, companyId = company.id) => db.user.create({ data: {
    companyId, role, name: "Synthetic " + role, email: randomUUID() + "@invalid.test", passwordHash
  } });
  const admin = await user("ADMIN"), agent = await user("AGENT"), supervisor = await user("SUPERVISOR"), foreignAdmin = await user("ADMIN", foreign.id);
  const contact = await db.contact.create({ data: { companyId: company.id, name: "Synthetic person", phone: "5511000000001", cpf: "52998224725" } });
  const otherContact = await db.contact.create({ data: { companyId: company.id, name: "Other synthetic", phone: "5511000000002", cpf: "11144477735" } });
  const foreignContact = await db.contact.create({ data: { companyId: foreign.id, name: "Foreign synthetic", phone: "5511000000003", cpf: "52998224725" } });
  function req(path: string, body?: unknown, who: typeof admin | null = admin) {
    return new NextRequest("http://localhost:3000" + path, {
      method: body === undefined ? "GET" : "POST", headers: {
        ...(who ? { cookie: "crm_session=" + createSessionToken({ ...who, role: who.role as "ADMIN" }, who.passwordHash) } : {}),
        "Content-Type": "application/json"
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  }
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const register = (body: object, who = admin) => clients.POST(req("/api/multicred/clients", body, who));
  const create = (body: object, who = admin) => proposals.POST(req("/api/proposals", { bank: "Synthetic", agreement: "Synthetic", product: "Synthetic", ...body }, who));
  const patch = (id: string, body: object, who = admin) => proposalDetail.PATCH(req("/api/proposals/" + id, body, who), ctx(id));
  const editClient = (id: string, body: object) => clientDetail.PATCH(req("/api/multicred/clients/" + id, body), ctx(id));
  let clientId = "", proposalId = "";

  test("ADMIN-only permissions remain unchanged and authentication is mandatory", async () => {
    for (const who of [agent, supervisor]) {
      assert.equal((await register({ name: "Denied", cpf: "52998224725" }, who)).status, 403);
      assert.equal((await create({ contactId: contact.id, amount: "1,00" }, who)).status, 403);
      assert.equal((await clients.GET(req("/api/multicred/clients", undefined, who))).status, 403);
    }
    assert.equal((await clients.POST(req("/api/multicred/clients", {}, null))).status, 401);
  });
  test("CPF overflow and invalid checksums cannot create a truncated identity", async () => {
    for (const cpf of ["5299822472599", "11111111111", "52998224726", "X52998224725"]) {
      assert.equal((await register({ name: "Invalid", cpf })).status, 400);
    }
    assert.equal(await db.multicredClient.count({ where: { companyId: company.id } }), 0);
  });
  test("registration is tenant-scoped and never merges people by phone", async () => {
    assert.equal((await register({ name: "Mismatch", cpf: "52998224725", contactId: otherContact.id })).status, 409);
    assert.equal((await register({ name: "Foreign", cpf: "52998224725", contactId: foreignContact.id })).status, 404);
    const phoneOnly = await db.contact.create({ data: { companyId: company.id, name: "Unverified identity", phone: "5511000000010" } });
    assert.equal((await register({ name: "No merge", cpf: "12345678909", phone: phoneOnly.phone })).status, 409);
    const response = await register({ name: "Synthetic customer", cpf: "529.982.247-25", contactId: contact.id });
    assert.equal(response.status, 201); clientId = (await response.json()).client.id;
    assert.equal((await register({ name: "Duplicate", cpf: "52998224725" })).status, 409);
    assert.equal((await register({ name: "Other tenant", cpf: "52998224725", contactId: foreignContact.id }, foreignAdmin)).status, 201);
  });
  test("multiple CPF contacts require explicit selection rather than arbitrary findFirst", async () => {
    await db.contact.createMany({ data: [1, 2].map((n) => ({ companyId: company.id, name: "Ambiguous synthetic", phone: "551100000002" + n, cpf: "39053344705" })) });
    assert.equal((await register({ name: "Ambiguous", cpf: "39053344705" })).status, 409);
  });
  test("concurrent registrations preserve company/CPF uniqueness and return an explicit conflict", async () => {
    const body = { name: "Concurrent synthetic", cpf: "12345678909" };
    const results = await Promise.all([register(body), register(body)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal(await db.multicredClient.count({ where: { companyId: company.id, cpf: body.cpf } }), 1);
  });
  test("proposal failure rolls back newly created contact and proposal together", async () => {
    const unlinked = await db.multicredClient.findUniqueOrThrow({ where: { companyId_cpf: { companyId: company.id, cpf: "12345678909" } } });
    await db.multicredClient.update({ where: { id: unlinked.id }, data: { phone: "5511000000030" } });
    const contactsBefore = await db.contact.count({ where: { companyId: company.id } });
    await assert.rejects(db.$transaction(async (tx) => {
      const { contact: createdContact } = await resolveProposalContact(tx, company.id, unlinked.id);
      const proposal = await tx.proposal.create({ data: { companyId: company.id, contactId: createdContact.id,
        multicredClientId: unlinked.id, bank: "Synthetic", agreement: "Synthetic", product: "Synthetic", amount: "0.29", commission: 0 } });
      await tx.proposalHistory.create({ data: { companyId: company.id, proposalId: proposal.id,
        userId: "SYNTHETIC_MISSING_ACTOR", action: "CREATED", title: "Must roll back" } });
    }, { isolationLevel: "Serializable" }));
    assert.equal(await db.contact.count({ where: { companyId: company.id } }), contactsBefore);
    assert.equal(await db.proposal.count({ where: { multicredClientId: unlinked.id } }), 0);
  });
  test("proposal creation rejects identity mismatches before any contact/activity effects", async () => {
    const count = await db.contactActivity.count({ where: { contactId: contact.id } });
    assert.equal((await create({ multicredClientId: clientId, contactId: otherContact.id, amount: "1,00" })).status, 409);
    assert.equal((await create({ multicredClientId: clientId, contactId: foreignContact.id, amount: "1,00" })).status, 409);
    assert.equal(await db.proposal.count({ where: { companyId: company.id } }), 0);
    assert.equal(await db.contactActivity.count({ where: { contactId: contact.id } }), count);
  });
  test("creation preserves exact cents and the existing three amount-field meanings", async () => {
    const response = await create({ multicredClientId: clientId, amount: "1234.56", financedAmount: "2.345,67", releasedAmount: "1200,29", term: "12", commission: "0,29" });
    assert.equal(response.status, 201);
    const proposal = (await response.json()).proposal; proposalId = proposal.id;
    assert.equal(proposal.amount, "1234.56"); assert.equal(proposal.financedAmount, "2345.67");
    assert.equal(proposal.releasedAmount, "1200.29"); assert.equal(proposal.commission, "0.29"); assert.equal(proposal.term, 12);
    assert.equal(proposal.contactId, contact.id);
    const fallback = await create({ multicredClientId: clientId, financedAmount: "100,01" });
    assert.equal(fallback.status, 201); const f = (await fallback.json()).proposal;
    assert.equal(f.amount, "100.01"); assert.equal(f.releasedAmount, null);
  });
  test("POST and PATCH reject the same invalid financial inputs without writes", async () => {
    const before = await db.proposal.findUniqueOrThrow({ where: { id: proposalId } });
    const history = await db.proposalHistory.count({ where: { proposalId } });
    for (const field of ["amount", "financedAmount", "releasedAmount", "installmentAmount", "commission", "commissionReceived"]) {
      for (const value of [-1, "-1", "1.234", "1,234", "1e3", "0.001", {}, []]) {
        assert.equal((await create({ multicredClientId: clientId, [field]: value })).status, 400);
        assert.equal((await patch(proposalId, { [field]: value })).status, 400);
      }
    }
    for (const term of ["-12", -12, "1.5", 1.5, "1,5", "2147483648"]) {
      assert.equal((await create({ multicredClientId: clientId, term })).status, 400);
      assert.equal((await patch(proposalId, { term })).status, 400);
    }
    assert.deepEqual(await db.proposal.findUniqueOrThrow({ where: { id: proposalId } }), before);
    assert.equal(await db.proposalHistory.count({ where: { proposalId } }), history);
  });
  test("financial edits record exact before/after in the same transaction and response", async () => {
    const response = await patch(proposalId, { amount: "1300,99", term: 24 }); assert.equal(response.status, 200);
    const result = (await response.json()).proposal;
    const event = result.history.find((e: { action: string }) => e.action === "FINANCIAL_CHANGED");
    assert(event); assert.deepEqual(JSON.parse(event.detail), {
      amount: { before: "1234.56", after: "1300.99" }, term: { before: "12", after: "24" }
    });
    assert.equal(result.financedAmount, "2345.67"); assert.equal(result.releasedAmount, "1200.29");
    assert.equal((await patch(proposalId, { amount: "1300.99", term: "24" })).status, 200);
    assert.equal(await db.proposalHistory.count({ where: { proposalId, action: "FINANCIAL_CHANGED" } }), 1);
  });
  test("client identity and proposal association cannot be reassigned inconsistently", async () => {
    const other = await db.multicredClient.create({ data: { companyId: company.id, name: "Other client", cpf: "11144477735", contactId: otherContact.id } });
    assert.equal((await patch(proposalId, { multicredClientId: other.id })).status, 409);
    assert.equal((await editClient(clientId, { contactId: otherContact.id })).status, 409);
    assert.equal((await editClient(clientId, { cpf: "39053344705" })).status, 409);
    assert.equal((await editClient(clientId, { cpf: "5299822472599" })).status, 400);
    assert.equal((await patch(proposalId, { amount: "1,00" }, foreignAdmin)).status, 404);
  });
  test("direct client history preserves multiple proposals and excludes legacy/shared-contact/foreign records", async () => {
    const base = { companyId: company.id, contactId: contact.id, bank: "Synthetic", agreement: "Synthetic", product: "Synthetic", amount: "5.01", commission: 0 };
    const legacy = await db.proposal.create({ data: base });
    const other = await db.multicredClient.findUniqueOrThrow({ where: { companyId_cpf: { companyId: company.id, cpf: "11144477735" } } });
    const unrelated = await db.proposal.create({ data: { ...base, multicredClientId: other.id } });
    const badCompany = await db.proposal.create({ data: { ...base, companyId: foreign.id, multicredClientId: clientId } });
    const response = await clientDetail.GET(req("/api/multicred/clients/" + clientId), ctx(clientId));
    assert.equal(response.status, 200); const rows = (await response.json()).client.proposals;
    assert.equal(rows.length, 2);
    assert(rows.some((p: { id: string }) => p.id === proposalId));
    for (const excluded of [legacy, unrelated, badCompany]) assert(!rows.some((p: { id: string }) => p.id === excluded.id));
    assert.equal((await clientDetail.GET(req("/api/multicred/clients/" + clientId, undefined, foreignAdmin), ctx(clientId))).status, 404);
    const detached = await db.multicredClient.create({ data: { companyId: company.id, name: "Detached synthetic", cpf: "39053344705" } });
    const direct = await db.proposal.create({ data: { ...base, multicredClientId: detached.id } });
    const detachedResult = await (await clientDetail.GET(req("/api/multicred/clients/" + detached.id), ctx(detached.id))).json();
    assert.deepEqual(detachedResult.client.proposals.map((p: { id: string }) => p.id), [direct.id]);
    await db.proposal.deleteMany({ where: { id: { in: [legacy.id, unrelated.id, badCompany.id, direct.id] } } });
  });
  test("concurrent financial writes preserve a coherent audit chain without automatic retries", async () => {
    const outcomes = await Promise.all([patch(proposalId, { amount: "1400,01" }), patch(proposalId, { amount: "1500,02" })]);
    assert(outcomes.some((r) => r.status === 200)); assert(outcomes.every((r) => r.status === 200 || r.status === 409));
    const row = await db.proposal.findUniqueOrThrow({ where: { id: proposalId } });
    const events = await db.proposalHistory.findMany({ where: { proposalId, action: "FINANCIAL_CHANGED" }, orderBy: { createdAt: "asc" } });
    let amount = "1234.56";
    for (const event of events) { const change = JSON.parse(event.detail!).amount; if (change) { assert.equal(change.before, amount); amount = change.after; } }
    assert.equal(amount, row.amount.toString());
  });
  async function detachedFixture(seed: number) {
    const cpf = (value: number) => {
      const digits = String(value).padStart(9, "0").split("").map(Number);
      for (const length of [9, 10]) {
        const remainder = digits.reduce((sum, digit, i) => sum + digit * (length + 1 - i), 0) % 11;
        digits.push(remainder < 2 ? 0 : 11 - remainder);
      }
      return digits.join("");
    };
    const c = await db.contact.create({ data: { companyId: company.id, name: "Synthetic without CPF", phone: "SYNTHETIC_" + seed } });
    const registered = await register({ name: "Synthetic detached identity", cpf: cpf(seed), contactId: c.id });
    assert.equal(registered.status, 201);
    const client = (await registered.json()).client;
    const created = await create({ multicredClientId: client.id, amount: "10.01" });
    assert.equal(created.status, 201);
    const proposal = (await created.json()).proposal;
    assert.equal((await patch(proposal.id, { multicredClientId: null })).status, 200);
    assert.equal((await editClient(client.id, { contactId: null })).status, 200);
    return { client, proposal, contact: c, otherCpf: cpf(seed + 1) };
  }
  test("existing contacts with and without CPF are reused only through verified CPF or explicit confirmation", async () => {
    const withCpf = await db.contact.create({ data: { companyId: company.id, name: "Synthetic known CPF", phone: "5511000000081", cpf: "70000000230" } });
    const withoutCpf = await db.contact.create({ data: { companyId: company.id, name: "Synthetic missing CPF", phone: "5511000000082" } });
    const before = await db.contact.count({ where: { companyId: company.id } });
    const automatic = await register({ name: "Synthetic known CPF", cpf: withCpf.cpf, phone: withCpf.phone });
    assert.equal(automatic.status, 201);
    assert.equal((await automatic.json()).client.contactId, withCpf.id);
    const body = { name: "Synthetic missing CPF", cpf: "70000000310", phone: withoutCpf.phone };
    assert.equal((await register(body)).status, 409);
    const confirmed = await register({ ...body, contactId: withoutCpf.id });
    assert.equal(confirmed.status, 201);
    const client = (await confirmed.json()).client;
    assert.equal(client.contactId, withoutCpf.id);
    for (let i = 0; i < 2; i++) {
      const response = await create({ multicredClientId: client.id, amount: "12.29" });
      assert.equal(response.status, 201);
      assert.equal((await response.json()).proposal.contactId, withoutCpf.id);
    }
    assert.equal(await db.contact.count({ where: { companyId: company.id } }), before);
    assert.equal((await db.contact.findUniqueOrThrow({ where: { id: withoutCpf.id } })).cpf, null);
  });
  test("detaching a proposal and contact does not erase the client's financial identity history", async () => {
    const { client, otherCpf } = await detachedFixture(800000001);
    assert.equal((await editClient(client.id, { cpf: otherCpf })).status, 409);
    assert.equal((await db.multicredClient.findUniqueOrThrow({ where: { id: client.id } })).cpf, client.cpf);
  });
  test("a detached proposal cannot be reassociated with another person through a CPF-less contact", async () => {
    const { client, proposal, otherCpf } = await detachedFixture(800000011);
    const registered = await register({ name: "Different synthetic person", cpf: otherCpf });
    assert.equal(registered.status, 201);
    const other = (await registered.json()).client;
    assert.equal((await patch(proposal.id, { multicredClientId: other.id })).status, 409);
    assert.equal((await patch(proposal.id, { multicredClientId: client.id })).status, 200);
    assert.equal((await db.proposal.findUniqueOrThrow({ where: { id: proposal.id } })).multicredClientId, client.id);
  });
  test("no conversation, message, authority or outbound side effects are introduced", async () => {
    assert.equal(await db.conversation.count({ where: { contact: { companyId: company.id } } }), 0);
    assert.equal(await db.message.count({ where: { conversation: { contact: { companyId: company.id } } } }), 0);
    assert.equal(await db.conversationAuthority.count({ where: { companyId: company.id } }), 0);
    assert.equal(await db.outboundOperation.count({ where: { companyId: company.id } }), 0);
    assert.equal(await db.chatbotSession.count({ where: { companyId: company.id } }), 0);
    assert.equal(await db.contactActivity.count({ where: { contactId: contact.id, type: "PROPOSAL_CREATED" } }), 2);
    assert.equal(await db.contact.count({ where: { companyId: company.id, cpf: "52998224725" } }), 1);
  });
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
