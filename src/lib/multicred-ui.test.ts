import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MulticredDashboard } from "../app/components/multicred/MulticredDashboard";
import ts from "typescript";
import { readMulticredPage, multicredPagination } from "./multicred-pagination";
import {
  emptyMulticredMetrics,
  MulticredPageLoader,
  readMulticredResponse
} from "./multicred-page-loader";
import { multicredClientChoices, multicredMoneyInput } from "./multicred-presentation";
import type { ProposalFilters, ProposalRow } from "./multicred-ui-contract";
import {
  MulticredProposalTable,
  proposalDisplayValues
} from "../app/components/multicred/MulticredProposalTable";

const filters: ProposalFilters = {
  search: "",
  status: "",
  bank: "",
  product: "",
  assignedUserId: "",
  period: "",
  from: "",
  to: "",
  sort: "date",
  direction: "desc",
  page: "1",
  pageSize: "25"
};
const row = {
  id: "synthetic",
  bank: "Banco Exemplo",
  product: "Produto Exemplo",
  amount: "9876.54",
  financedAmount: "9999.99",
  releasedAmount: null,
  createdAt: "2026-12-18T12:00:00Z",
  status: "NEW",
  contact: { name: "Cliente Exemplo", cpf: "52998224725" }
} as ProposalRow;
const payload = () => ({
  proposals: [row],
  metrics: { totalProposals: 1 },
  pagination: { page: 1, pageSize: 25, total: 1, hasMore: false }
});

test("new tenant metrics have no retained values or shared mutable arrays", () => {
  const previous = emptyMulticredMetrics();
  previous.totalProposals = 155;
  previous.conversionByBank.push({
    name: "Synthetic previous tenant",
    total: 155,
    paid: 0,
    rate: 0
  });
  const next = emptyMulticredMetrics();
  assert.equal(next.totalProposals, 0);
  assert.deepEqual(next.conversionByBank, []);
  assert.notEqual(next.conversionByBank, previous.conversionByBank);
});

test("pagination is opt-in; accepts only 25/50/100 and bounded positive pages", () => {
  assert.equal(readMulticredPage(new URLSearchParams()), null);
  assert.deepEqual(readMulticredPage(new URLSearchParams("page=1")), { page: 1, pageSize: 25 });
  for (const pageSize of [25, 50, 100])
    assert.equal(
      readMulticredPage(new URLSearchParams({ pageSize: String(pageSize) }))!.pageSize,
      pageSize
    );
  for (const query of [
    "page=0",
    "page=-1",
    "page=1.5",
    "page=",
    "page=1e3",
    "page=9999999999",
    "pageSize=1000",
    "pageSize=1",
    "pageSize=25.0"
  ])
    assert.throws(() => readMulticredPage(new URLSearchParams(query)));
  assert.deepEqual(multicredPagination({ page: 99999999, pageSize: 25 }, 132), {
    page: 6,
    pageSize: 25,
    total: 132,
    hasMore: false
  });
  assert.deepEqual(multicredPagination({ page: 1, pageSize: 25 }, 0), {
    page: 1,
    pageSize: 25,
    total: 0,
    hasMore: false
  });
});

test("bruto, averbação and attachments are never invented from existing fields", () => {
  assert.deepEqual(proposalDisplayValues(row), {
    gross: null,
    net: null,
    registeredAt: row.createdAt,
    endorsedAt: null,
    attachments: null
  });
  assert.equal(proposalDisplayValues({ ...row, releasedAmount: "0" }).net, "0");
  assert.equal(proposalDisplayValues({ ...row, releasedAmount: "12.34" }).net, "12.34");
});

test("persisted Decimal strings are displayed as unambiguous input without changing their values", () => {
  for (const [value, expected] of [
    ["1234.56", "1234,56"],
    ["0.29", "0,29"],
    ["0", "0"],
    [null, ""],
    [undefined, ""]
  ])
    assert.equal(multicredMoneyInput(value), expected);
});

test("editing preserves the original client outside the first 100 loaded clients, without duplicating options", () => {
  const clients = Array.from({ length: 100 }, (_, index) => ({
    id: "client-" + index,
    name: "Synthetic " + index,
    cpf: "52998224725"
  }));
  const original = { id: "older-client", name: "Synthetic original", cpf: "11144477735" };
  const options = multicredClientChoices(clients, original);
  assert.equal(options.length, 101);
  assert.equal(options[0], original);
  assert.equal(clients.length, 100);
  assert.equal(multicredClientChoices(clients, clients[5]), clients);
  assert.equal(multicredClientChoices(clients, null), clients);
});

test("actual table is compact, accessible, readonly when rendering and has no unsupported action controls", () => {
  let mutations = 0;
  const html = renderToStaticMarkup(
    createElement(MulticredProposalTable, {
      proposals: [row],
      loading: false,
      error: false,
      pagination: payload().pagination as never,
      onPage: () => {
        mutations++;
      },
      onPageSize: () => {
        mutations++;
      },
      onView: () => {
        mutations++;
      },
      onEdit: () => {
        mutations++;
      },
      onUpdate: async () => {
        mutations++;
        return true;
      },
      onDelete: () => {
        mutations++;
      }
    })
  );
  assert.equal(mutations, 0);
  assert(html.includes("Propostas Multicred"));
  assert(html.includes("Copiar CPF"));
  assert(html.includes("529.982.247-25"));
  assert(html.includes('value="25"'));
  assert(html.includes('value="50"'));
  assert(html.includes('value="100"'));
  assert(!html.includes("9.876"));
  assert(!html.includes("9.999"));
  assert(!html.includes("Alterar data de averbação"));
  assert(!html.includes("Documentos e prints"));
  assert(html.includes("overflow-x-auto"));
  assert(html.includes("h-[52px]"));
  assert(html.includes("odd:bg-[#f5f9ff]"));
});

test("legacy payload keeps received rows and explicitly lacks pagination metadata", () => {
  const { pagination: _, ...legacy } = payload();
  assert.equal(readMulticredResponse(legacy).pagination, null);
  assert.equal(readMulticredResponse(legacy).proposals.length, 1);
  for (const bad of [
    null,
    {},
    { proposals: [], metrics: {} },
    { ...payload(), proposals: [null] },
    { ...payload(), pagination: { ...payload().pagination, hasMore: true } }
  ])
    assert.throws(() => readMulticredResponse(bad));
});

test("latest request wins; stale completion and failures never replace newer results", async () => {
  let release!: (value: Response) => void;
  const slow = new Promise<Response>((done) => {
    release = done;
  });
  let calls = 0;
  const loader = new MulticredPageLoader(async () =>
    ++calls === 1 ? slow : Response.json(payload())
  );
  const first = loader.load({ ...filters, search: "antigo" });
  assert.equal((await loader.load({ ...filters, search: "atual" }))?.ok, true);
  release(Response.json({ ...payload(), proposals: [{ ...row, id: "old" }] }));
  assert.equal(await first, null);
  assert.equal(calls, 2);
});

test("network/error/invalid responses preserve caller state; invalidation fences logout and tenant changes", async () => {
  for (const request of [
    async () => {
      throw Error("network");
    },
    async () => Response.json({}, { status: 503 }),
    async () => Response.json({})
  ]) {
    const loader = new MulticredPageLoader(request);
    let current = readMulticredResponse(payload());
    const before = current;
    const result = await loader.load(filters);
    if (result?.ok) current = result.data;
    assert.equal(current, before);
    assert.equal(result?.ok, false);
  }
  let release!: (value: Response) => void;
  const loader = new MulticredPageLoader(
    () =>
      new Promise((done) => {
        release = done;
      })
  );
  const pending = loader.load(filters);
  loader.invalidate();
  release(Response.json(payload()));
  assert.equal(await pending, null);
});

test("dashboard renders only the eight existing indicators, not page counts or invented values", () => {
  const metrics = {
    ...emptyMulticredMetrics(),
    totalProposals: 155,
    analysisCount: 44,
    pendingCount: 43,
    approvedCount: 22,
    paidCount: 21,
    commissionForecast: 3952.5,
    commissionReceived: 1200.29,
    ticketAverage: 1250.5
  };
  const render = (loaded: boolean, loading = false, error = false) =>
    renderToStaticMarkup(
      createElement(MulticredDashboard, {
        metrics,
        loaded,
        loading,
        error,
        filters: createElement("span", null, "Shared filters")
      })
    );
  const html = render(true);
  assert.equal((html.match(/<dt /g) ?? []).length, 8);
  for (const value of [155, 44, 43, 22, 21]) assert(html.includes(`>${value}</dd>`));
  for (const value of [3952.5, 1200.29, 1250.5])
    assert(html.includes(value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })));
  assert(html.includes("Shared filters"));
  assert(!render(false).includes(">155</dd>"));
  assert(render(true, true).includes("Atualizando indicadores"));
  assert(render(true, false, true).includes("Os indicadores anteriores foram mantidos"));
});

test("pagination GET remains a read-only route; UI has no privileged database imports", () => {
  const source = readFileSync("src/app/api/proposals/route.ts", "utf8");
  const ast = ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true);
  const get = ast.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "GET"
  )!;
  function walk(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression))
      assert(
        ![
          "create",
          "createMany",
          "update",
          "updateMany",
          "delete",
          "deleteMany",
          "upsert",
          "$executeRaw"
        ].includes(node.expression.name.text)
      );
    ts.forEachChild(node, walk);
  }
  walk(get);
  for (const name of [
    "Multicred",
    "MulticredFilters",
    "MulticredProposalTable",
    "MulticredDashboard"
  ]) {
    const component = readFileSync(`src/app/components/multicred/${name}.tsx`, "utf8");
    assert.doesNotMatch(
      component,
      /@prisma|lib\/db|localStorage|sessionStorage|meta-whatsapp|chatbot.*runtime/
    );
  }
});
