import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MulticredContactPicker } from "../app/components/multicred/MulticredContactPicker";
import { proposalClientIdentity, readMulticredContacts } from "./multicred-form-identity";

test("selecting or saving another client never inherits the previous contact", () => {
  const previous = {
    amount: "12.34",
    ...proposalClientIdentity({ id: "A", contactId: "contact-A" })
  };
  for (const contactId of [undefined, null, ""]) {
    const next = { ...previous, ...proposalClientIdentity({ id: "B", contactId }) };
    assert.equal(next.contactId, "");
    assert.equal(next.multicredClientId, "B");
    assert.equal(next.amount, "12.34");
    assert.equal(previous.contactId, "contact-A");
  }
  assert.equal(proposalClientIdentity({ id: "C", contactId: "contact-C" }).contactId, "contact-C");
  const source = readFileSync("src/app/components/multicred/Multicred.tsx", "utf8");
  assert(source.includes("...proposalClientIdentity(saved)"));
  assert(source.includes("...proposalClientIdentity(client)"));
  assert.doesNotMatch(source, /(?:saved|client)\.contactId\s*\?\?\s*current\.contactId/);
});

test("contact search projects only identity fields and rejects malformed responses", () => {
  assert.deepEqual(
    readMulticredContacts({
      contacts: [
        { id: "A", name: "Synthetic", phone: "synthetic", cpf: null, lastMessage: "NOT_PROJECTED" }
      ]
    }),
    [{ id: "A", name: "Synthetic", phone: "synthetic", cpf: null }]
  );
  for (const value of [
    null,
    {},
    { contacts: [null] },
    { contacts: [{ id: 1 }] },
    { contacts: Array(101).fill({}) }
  ])
    assert.throws(() => readMulticredContacts(value));
});

test("financial edit fields preserve distinct amount and releasedAmount meanings", () => {
  const source = readFileSync("src/app/components/multicred/Multicred.tsx", "utf8");
  assert.match(source, /placeholder="Valor da operação"\s+required\s+value=\{editForm.amount\}/);
  assert.match(
    source,
    /placeholder="Valor liberado"\s+aria-label="Valor liberado"\s+value=\{editForm.releasedAmount\}/
  );
});

test("quick registration clears the previous full-editor target before sharing form fields", () => {
  const source = readFileSync("src/app/components/multicred/Multicred.tsx", "utf8");
  const ast = ts.createSourceFile(
    "Multicred.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let verified = 0;
  function walk(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "setQuickClientOpen" &&
      node.arguments[0] &&
      ts.isArrowFunction(node.arguments[0])
    ) {
      let parent: ts.Node | undefined = node.parent;
      while (parent && !ts.isArrowFunction(parent)) parent = parent.parent;
      assert(parent && ts.isArrowFunction(parent));
      const handler = parent.body.getText(ast);
      assert(handler.includes("setEditingClientId(null)"));
      assert(handler.includes("setShowClientForm(false)"));
      verified++;
    }
    ts.forEachChild(node, walk);
  }
  walk(ast);
  assert.equal(verified, 1);
  for (const name of ["startNewClient", "startEditClient"]) {
    const bodies: string[] = [];
    const find = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === name)
        bodies.push(node.body!.getText(ast));
      ts.forEachChild(node, find);
    };
    find(ast);
    assert.equal(bodies.length, 1);
    assert(bodies[0].includes("setQuickClientOpen(false)"));
  }
});

test("rendering explicit contact selection performs no read, write, or automatic phone association", () => {
  let calls = 0;
  const html = renderToStaticMarkup(
    createElement(MulticredContactPicker, {
      value: "",
      onChange: () => {
        calls++;
      }
    })
  );
  assert(html.includes("Buscar contato do CRM"));
  assert(html.includes("Contato do CRM (opcional)"));
  assert.equal(calls, 0);
  assert(!html.includes("<option"));
});
