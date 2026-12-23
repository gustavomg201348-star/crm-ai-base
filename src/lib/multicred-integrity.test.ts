import assert from "node:assert/strict";
import test from "node:test";
import { buildMulticredClientData, buildMulticredClientPatchData, isValidCpf, normalizeCpf, mapMulticredClientDetail } from "./multicred-clients";
import { parseMulticredMoney, parseMulticredTerm } from "./multicred-integrity";

for (const [input, expected] of [
  [0, "0.00"], [0.29, "0.29"], [1234.56, "1234.56"], ["1234.56", "1234.56"],
  ["1234,56", "1234.56"], ["1.234,56", "1234.56"], ["1.234,5", "1234.50"],
  ["0012", "12.00"], [" 12,50 ", "12.50"], ["0,01", "0.01"],
  ["90071992547409.91", "90071992547409.91"]
] as const) test(`money accepts ${JSON.stringify(input)} without losing cents`, () => {
  assert.equal(parseMulticredMoney(input), expected);
});

for (const input of [-1, "-1", "1.234", "1,234", "1,234.56", "R$ 1,00", "1e2", "1 234,56",
  NaN, Infinity, {}, [], true, " ", "1.234,567", "1,2,3", 0.001, "90071992547409.92", "9".repeat(500)]) {
  test(`money rejects ambiguous, negative or unsafe input ${JSON.stringify(input)}`, () => {
    assert.equal(parseMulticredMoney(input), null);
  });
}

test("missing amounts preserve existing create fallbacks and patch omission", () => {
  for (const value of [undefined, null, ""]) assert.equal(parseMulticredMoney(value), undefined);
});

test("term accepts only nonnegative Int32 integers, never strips punctuation or sign", () => {
  for (const value of [0, 12, "12", "0012", "2147483647"]) assert.notEqual(parseMulticredTerm(value), null);
  for (const value of [-12, "-12", "1.5", 1.5, "1,5", Infinity, false, {}, [], "2147483648", "1e2"])
    assert.equal(parseMulticredTerm(value), null);
  for (const value of [undefined, null, ""]) assert.equal(parseMulticredTerm(value), undefined);
});

test("CPF validates original full input, checksum and formatting on create and patch", () => {
  for (const value of ["52998224725", "529.982.247-25"]) {
    assert.equal(normalizeCpf(value), "52998224725");
    assert(isValidCpf(value));
    assert.equal(buildMulticredClientData({ cpf: value }).cpf, "52998224725");
  }
  for (const value of ["5299822472599", "X52998224725", "52998224725X", "11111111111", "52998224726", "529.982.247-2599", ""]) {
    assert(!isValidCpf(value));
    assert(!isValidCpf(buildMulticredClientData({ cpf: value }).cpf));
    assert(!isValidCpf(String(buildMulticredClientPatchData({ cpf: value }).cpf)));
  }
});

test("client history depends on direct client link, never shared contact or legacy unlinked proposals", () => {
  const proposal = { id: "own", companyId: "company", multicredClientId: "client", bank: "Synthetic", agreement: "Synthetic",
    product: "Synthetic", amount: { toString: () => "12.34" }, commission: { toString: () => "0" }, status: "DRAFT", createdAt: new Date(0) };
  const client = { id: "client", companyId: "company", contact: null,
    proposals: [proposal, { ...proposal, id: "other", multicredClientId: "other" },
      { ...proposal, id: "foreign", companyId: "foreign" }, { ...proposal, id: "legacy", multicredClientId: null }] };
  const result = mapMulticredClientDetail(client as never);
  assert.deepEqual(result.proposals.map((p) => p.id), ["own"]);
  assert.equal(result.proposals[0].amount, "12.34");
});
