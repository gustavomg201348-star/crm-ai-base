import assert from "node:assert/strict";

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? "invalid:");
  assert.equal(process.env.MULTICRED_UI_FIXTURE, "1");
  assert.equal(url.protocol, "postgresql:");
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert(["5432", "55432"].includes(url.port));
  assert.equal(url.pathname, "/qevora_multicred_test");
  assert.equal(url.username, "qevora_ci");
  assert.equal(url.password, "qevora_ci_password");
  assert.equal(url.search, "?schema=public");
  const { PrismaClient } = await import("@prisma/client");
  const { hashPassword } = await import("../src/lib/auth");
  const db = new PrismaClient({ log: [] });
  try {
    const password = process.env.MULTICRED_UI_TEST_PASSWORD;
    assert(password && password.length >= 16, "An explicit synthetic test password is required");
    const otherId = "synthetic-multicred-ui-other-company";
    if (!await db.company.findUnique({ where: { id: otherId } })) {
      await db.$transaction(async tx => {
        await tx.company.create({ data: { id: otherId, name: "Outra empresa sintetica UI" } });
        await tx.user.create({ data: { id: "synthetic-multicred-ui-other-admin", companyId: otherId, name: "Outro administrador sintetico", email: "multicred-ui-other@invalid.test", passwordHash: hashPassword(password), role: "ADMIN" } });
      });
    }
    const companyId = "synthetic-multicred-ui-company";
    if (await db.company.findUnique({ where: { id: companyId } })) {
      console.log("Primary synthetic fixture preserved; isolated second tenant available.");
      return;
    }
    await db.$transaction(async (tx) => {
      await tx.company.create({ data: { id: companyId, name: "Qevora demonstracao sintetica" } });
      const admin = await tx.user.create({
        data: {
          id: "synthetic-multicred-ui-admin",
          companyId,
          name: "Administrador Exemplo",
          email: "multicred-ui@invalid.test",
          passwordHash: hashPassword(password),
          role: "ADMIN"
        }
      });
      function cpf(index: number) {
        let value = String(index).padStart(9, "0");
        for (let k = 0; k < 2; k++) {
          let sum = 0;
          for (let i = 0; i < value.length; i++) sum += Number(value[i]) * (value.length + 1 - i);
          const digit = (sum * 10) % 11;
          value += digit === 10 ? "0" : String(digit);
        }
        return value;
      }
      for (let n = 1; n <= 155; n++) {
        const contactId = "synthetic-ui-contact-" + n;
        const name = "Cliente Exemplo " + String(n).padStart(3, "0");
        const phone = "5511000" + String(n).padStart(6, "0");
        await tx.contact.create({
          data: { id: contactId, companyId, name, phone, cpf: cpf(n), ownerId: admin.id }
        });
        const client = await tx.multicredClient.create({
          data: { companyId, contactId, name, cpf: cpf(n), phone }
        });
        const proposal = await tx.proposal.create({
          data: {
            companyId,
            contactId,
            multicredClientId: client.id,
            assignedUserId: admin.id,
            bank: ["Banco Exemplo A", "Banco Exemplo B", "Banco Exemplo C"][n % 3],
            agreement: ["FGTS", "CLT", "INSS"][n % 3],
            product: ["Antecipacao FGTS", "Credito CLT", "Consignado INSS"][n % 3],
            contractNumber: "MC-2026-" + String(n).padStart(4, "0"),
            proposalNumber: "P-" + n,
            amount: "1250.50",
            financedAmount: "1500.00",
            releasedAmount: n % 7 === 0 ? null : "1250.50",
            commission: "25.50",
            term: 12,
            status: ["ANALYSIS", "NEW", "FORMALIZING", "APPROVED", "PAID", "PENDING", "REWORK"][
              n % 7
            ]
          }
        });
        await tx.proposalHistory.create({
          data: {
            companyId,
            proposalId: proposal.id,
            userId: admin.id,
            action: "CREATED",
            title: "Proposta sintetica criada",
            detail: "Fixture de validacao local"
          }
        });
      }
    });
    console.log(
      "Synthetic fixture created: one tenant/admin and 155 contacts, clients and proposals; no transport or conversations."
    );
  } finally {
    await db.$disconnect();
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.name : "FixtureError");
  process.exitCode = 1;
});
