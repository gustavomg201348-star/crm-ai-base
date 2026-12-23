import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MulticredContactPicker } from "../app/components/multicred/MulticredContactPicker";
import { proposalClientIdentity, readMulticredContacts } from "./multicred-form-identity";

test("selecting or saving another client never inherits the previous contact", () => {
  const previous = { amount: "12.34", ...proposalClientIdentity({ id: "A", contactId: "contact-A" }) };
  for (const contactId of [undefined, null, ""]) {
    const next = { ...previous, ...proposalClientIdentity({ id: "B", contactId }) };
    assert.equal(next.contactId, ""); assert.equal(next.multicredClientId, "B");
    assert.equal(next.amount, "12.34"); assert.equal(previous.contactId, "contact-A");
  }
  assert.equal(proposalClientIdentity({ id: "C", contactId: "contact-C" }).contactId, "contact-C");
  const source = readFileSync("src/app/page.tsx", "utf8");
  assert(source.includes("...proposalClientIdentity(saved)"));
  assert(source.includes("...proposalClientIdentity(client)"));
  assert.doesNotMatch(source, /(?:saved|client)\.contactId\s*\?\?\s*current\.contactId/);
});

test("contact search projects only identity fields and rejects malformed responses", () => {
  assert.deepEqual(readMulticredContacts({ contacts: [{ id: "A", name: "Synthetic", phone: "synthetic", cpf: null, lastMessage: "NOT_PROJECTED" }] }), [{ id: "A", name: "Synthetic", phone: "synthetic", cpf: null }]);
  for (const value of [null, {}, { contacts: [null] }, { contacts: [{ id: 1 }] }, { contacts: Array(101).fill({}) }]) assert.throws(() => readMulticredContacts(value));
});

test("financial edit fields preserve distinct amount and releasedAmount meanings", () => {
  const source = readFileSync("src/app/page.tsx", "utf8");
  assert.match(source, /placeholder="Valor da operacao"\s+required\s+value=\{editForm.amount\}/);
  assert.match(source, /placeholder="Valor liberado"\s+value=\{editForm.releasedAmount\}/);
});

test("rendering explicit contact selection performs no read, write, or automatic phone association", () => {
  let calls = 0;
  const html = renderToStaticMarkup(createElement(MulticredContactPicker, { value: "", onChange: () => { calls++; } }));
  assert(html.includes("Buscar contato do CRM"));
  assert(html.includes("Contato do CRM (opcional)"));
  assert.equal(calls, 0);
  assert(!html.includes("<option"));
});
