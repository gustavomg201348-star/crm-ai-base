import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/lib/auth";

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? "invalid:");
  assert.equal(process.env.MULTICRED_FUNCTIONAL_FIXTURE, "1");
  assert.equal(url.hostname, "127.0.0.1"); assert.equal(url.port, "55432");
  assert.equal(url.pathname, "/qevora_multicred_test");
  assert.equal(url.username, "qevora_ci"); assert.equal(url.password, "qevora_ci_password");
  const run = process.env.MULTICRED_FUNCTIONAL_RUN ?? "";
  assert(/^[a-z0-9-]{1,30}$/.test(run));
  const password = process.env.MULTICRED_FUNCTIONAL_PASSWORD ?? "";
  assert(password.length >= 16);
  const companyId = `synthetic-multicred-295-${run}`;
  const cpf = (seed: number) => {
    const digits = String(seed).padStart(9, "0").split("").map(Number);
    for (const length of [9, 10]) {
      const remainder = digits.reduce((sum, digit, i) => sum + digit * (length + 1 - i), 0) % 11;
      digits.push(remainder < 2 ? 0 : 11 - remainder);
    }
    return digits.join("");
  };
  const db = new PrismaClient({ log: [] });
  try {
    if (process.env.MULTICRED_FUNCTIONAL_VERIFY === "1") {
      const clients = await db.multicredClient.findMany({ where: { companyId } });
      assert.equal(clients.length, 8);
      const originalA = clients.find(row => row.name === "Synthetic Selection A");
      assert(originalA); assert.equal(originalA.cpf, "70000000744");
      const proposals = await db.proposal.findMany({ where: { companyId }, include: { history: true } });
      assert.equal(proposals.length, 5);
      const first = proposals.find(row => row.contractNumber === "SYNTHETIC-295-QUICK-NEW-1")!;
      assert(first); assert.equal(first.amount.toString(), "1300.99");
      assert.equal(first.releasedAmount?.toString(), "1299.29");
      assert.equal(first.financedAmount?.toString(), "1500.01");
      assert.equal(first.installmentAmount?.toString(), "120.29");
      assert.equal(first.commission.toString(), "0.29"); assert.equal(first.term, 12);
      const event = first.history.filter(row => row.action === "FINANCIAL_CHANGED");
      assert.equal(event.length, 1);
      assert.deepEqual(JSON.parse(event[0].detail!), { amount: { before: "1234.56", after: "1300.99" }, releasedAmount: { before: "1234.56", after: "1299.29" } });
      assert.equal(proposals.filter(row => row.multicredClientId === first.multicredClientId).length, 2);
      for (const label of ["Quick With CPF", "Quick No CPF", "Full With CPF", "Full No CPF"]) {
        const client = clients.find(row => row.name === `Synthetic ${label}`)!;
        const contacts = await db.contact.findMany({ where: { companyId, phone: client.whatsapp || client.phone || "" } });
        assert.equal(contacts.length, 1); assert.equal(client.contactId, contacts[0].id);
        if (label.includes("No CPF")) assert.equal(contacts[0].cpf, null);
      }
      const fullNew = clients.find(row => row.name === "Synthetic Full New")!;
      assert.equal(fullNew.street, "Rua Sintetica"); assert.equal(fullNew.bank, "Banco Sintetico");
      for (const proposal of proposals) {
        const client = clients.find(row => row.id === proposal.multicredClientId)!;
        assert(client);
        const contact = await db.contact.findFirstOrThrow({ where: { id: proposal.contactId, companyId } });
        assert(!contact.cpf || contact.cpf === client.cpf);
        if (client.contactId) assert.equal(proposal.contactId, client.contactId);
      }
      assert.equal(await db.conversation.count({ where: { contact: { companyId } } }), 0);
      assert.equal(await db.outboundOperation.count({ where: { companyId } }), 0);
      console.log(JSON.stringify({ result: "FUNCTIONAL_PERSISTENCE_PASS", clients: 8, proposals: 5, financialChanges: 1, duplicateContacts: 0, externalMessages: 0 }));
      return;
    }
    assert.equal(await db.company.count({ where: { id: companyId } }), 0, "Use a new explicit run; do not reset financial fixtures");
    await db.company.create({ data: { id: companyId, name: "Synthetic Multicred Functional 295" } });
    await db.user.create({ data: { companyId, name: "Synthetic Admin", role: "ADMIN", email: `multicred295-${run}@invalid.test`, passwordHash: hashPassword(password) } });
    const cases = ["Quick New", "Quick With CPF", "Quick No CPF", "Full New", "Full With CPF", "Full No CPF", "Selection A", "Selection B"];
    for (const [i, label] of Array.from(cases.entries())) {
      const identity = { name: `Synthetic ${label}`, cpf: cpf(700000001 + i), phone: `55110000000${String(i + 1).padStart(2, "0")}` };
      const existing = label.includes("With CPF") || label.includes("No CPF") || label === "Selection A";
      const contact = existing ? await db.contact.create({ data: { companyId, name: identity.name, phone: identity.phone, normalizedPhone: identity.phone, cpf: label.includes("No CPF") ? null : identity.cpf } }) : null;
      if (label.startsWith("Selection")) await db.multicredClient.create({ data: { ...identity, companyId, contactId: contact?.id ?? null } });
      console.log(JSON.stringify({ syntheticCase: label, cpf: identity.cpf, phone: identity.phone }));
    }
    console.log(JSON.stringify({ result: "FIXTURE_READY", syntheticEmail: `multicred295-${run}@invalid.test` }));
  } finally { await db.$disconnect(); }
}
main().catch(() => { console.error("Synthetic fixture initialization failed; no production connection is allowed."); process.exitCode = 1; });
