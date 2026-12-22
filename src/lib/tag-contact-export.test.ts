import assert from "node:assert/strict";
import { test } from "node:test";
import * as XLSX from "xlsx";
import { createTagContactWorkbook, exportContactPhone } from "./tag-contact-export";

test("normalizes valid Brazilian fixed and mobile phone numbers only", () => {
  for (const [input, expected] of [
    ["(31) 98765-4321", "5531987654321"],
    ["+55 (11) 2345-6789", "551123456789"],
    ["5531987654321", "5531987654321"],
    ["", ""], ["0012345", "0012345"], ["00987654321", "00987654321"],
    ["(30) 98765-4321", "(30) 98765-4321"], ["+1 202 555 0123", "+1 202 555 0123"],
    ["31 12345-6789", "31 12345-6789"], ["abc31987654321", "abc31987654321"]
  ]) assert.equal(exportContactPhone(input), expected);
});

test("Excel retains literal text, leading zeros, empty fields and deduplicates tags", () => {
  const tag = { id: "tag-1", name: "Renomeada" };
  const bytes = createTagContactWorkbook([{
    name: "=1+1", cpf: "00123456789", phone: "000123",
    tags: [{ tag }], conversations: [{ tags: [{ tag }, { tag: { id: "tag-2", name: "Nova" } }] }]
  }, { name: "Sem dados", cpf: null, phone: "", tags: [], conversations: [] }]);
  const sheet = XLSX.read(bytes, { type: "array" }).Sheets.Clientes;
  assert.deepEqual(XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true }), [
    ["Nome", "CPF", "Telefone", "Tags"],
    ["=1+1", "00123456789", "000123", "Nova | Renomeada"],
    ["Sem dados", "", "", ""]
  ]);
  for (const address of ["A2", "B2", "C2"]) {
    assert.equal(sheet[address].t, "s");
    assert.equal(sheet[address].f, undefined);
  }
});
