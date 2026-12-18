const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function main() {
  assert.equal(process.env.MULTICRED_UI_BROWSER_TEST, "1");
  const base = new URL(process.env.MULTICRED_UI_BASE_URL || "http://127.0.0.1:3109");
  assert.equal(base.origin, "http://127.0.0.1:3109");
  const password = process.env.MULTICRED_UI_TEST_PASSWORD;
  assert(password, "Explicit synthetic fixture password required");
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
  const browser = await chromium.launch({
    ...(process.env.MULTICRED_UI_BROWSER_CHANNEL
      ? { channel: process.env.MULTICRED_UI_BROWSER_CHANNEL }
      : {}),
    headless: true
  });
  const checks = [],
    errors = [];
  const check = (name) => {
    checks.push(name);
    console.log(JSON.stringify({ check: name, result: "PASS" }));
  };
  const folder = path.resolve("docs/images");
  fs.mkdirSync(folder, { recursive: true });
  let original,
    success = false,
    apiCookie = "";
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo"
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort()
  );
  const table = page.getByRole("table", { name: "Propostas Multicred" });
  const rows = () => table.locator("tbody tr");
  const waitRows = (count) =>
    page.waitForFunction(
      (count) =>
        document.querySelectorAll('table[aria-label="Propostas Multicred"] tbody tr').length ===
        count,
      count
    );
  const scrollTop = () =>
    page.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelectorAll("main").forEach((e) => (e.scrollTop = 0));
    });
  const list = async (query) => {
    const response = await page.request.get(base.origin + "/api/proposals?" + query, {
      headers: { cookie: apiCookie }
    });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const menu = async () => {
    await rows()
      .first()
      .getByRole("button", { name: /Ações da proposta de/ })
      .click();
    return page.getByRole("menu", { name: "Ações da proposta" });
  };
  try {
    const login = await page.request.post(base.origin + "/api/auth/login", {
      data: { email: "multicred-ui@invalid.test", password }
    });
    assert.equal(login.status(), 200);
    const cookie = (await context.cookies()).find((cookie) => cookie.name === "crm_session");
    assert(cookie);
    apiCookie = cookie.name + "=" + cookie.value;
    // APIRequestContext does not apply Chromium's localhost exception for Secure cookies.
    const session = await (
      await page.request.get(base.origin + "/api/auth/session", { headers: { cookie: apiCookie } })
    ).json();
    assert.equal(session.company.id, "synthetic-multicred-ui-company");
    assert.equal(session.user.email, "multicred-ui@invalid.test");
    await page.goto(base.origin);
    await page.getByRole("button", { name: "Produtos Financeiros", exact: true }).waitFor();
    if (!(await page.getByRole("button", { name: "Multicred", exact: true }).isVisible()))
      await page.getByRole("button", { name: "Produtos Financeiros", exact: true }).click();
    await page.getByRole("button", { name: "Multicred", exact: true }).click();
    await waitRows(25);
    await scrollTop();
    const visible = await rows().evaluateAll(
      (items) =>
        items.filter((e) => {
          const r = e.getBoundingClientRect();
          return r.top < innerHeight && r.bottom > 0;
        }).length
    );
    assert(visible > 11, "More visible rows than Stage 03 at the same 1440x1000 resolution");
    assert.equal(
      await page.getByRole("tab", { name: "Propostas", exact: true }).getAttribute("aria-selected"),
      "true"
    );
    assert.equal(await page.locator('dl[aria-label="Indicadores Multicred"]').count(), 0);
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    await page.screenshot({
      animations: "disabled",
      path: path.join(folder, "multicred-03b-proposals-desktop.png")
    });
    check("desktop table density and no outer horizontal overflow");
    await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
    const dashboard = page.getByRole("tabpanel", { name: "Dashboard", exact: true });
    const indicator = (label) =>
      dashboard
        .locator("dl > div")
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator("dd");
    assert.equal(await indicator("Propostas").innerText(), "155");
    assert.equal(await table.count(), 0);
    await page.screenshot({
      animations: "disabled",
      path: path.join(folder, "multicred-03b-dashboard-desktop.png")
    });
    await page.getByRole("tab", { name: "Clientes", exact: true }).click();
    await page.getByRole("heading", { name: "Clientes Multicred", exact: true }).waitFor();
    assert.equal(await page.locator('dl[aria-label="Indicadores Multicred"]').count(), 0);
    await page.screenshot({
      animations: "disabled",
      path: path.join(folder, "multicred-03b-clients-desktop.png")
    });
    await page.getByRole("tab", { name: "Propostas", exact: true }).click();
    await waitRows(25);
    check(
      "three tabs, proposals default, indicators exclusively in Dashboard and preserved navigation"
    );
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (value) => {
            window.__multicredCopied = value;
          }
        }
      })
    );
    await rows()
      .first()
      .getByRole("button", { name: /Copiar CPF de/ })
      .click();
    assert.match(await page.evaluate(() => window.__multicredCopied), /^\d{11}$/);
    check("CPF copy callback without reading or modifying the system clipboard");
    await page.getByLabel("Propostas por página", { exact: true }).selectOption("50");
    await waitRows(50);
    await page.getByRole("button", { name: "Próxima página de propostas", exact: true }).click();
    await page.getByText("51–100 de 155 propostas", { exact: true }).waitFor();
    await page.getByLabel("Propostas por página", { exact: true }).selectOption("100");
    await waitRows(100);
    await page.getByText("1–100 de 155 propostas", { exact: true }).waitFor();
    check("real 25/50/100 server pagination and page reset on size change");
    await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
    assert.equal(await indicator("Propostas").innerText(), "155");
    await dashboard.locator("summary").filter({ hasText: "Filtros" }).click();
    await dashboard.getByLabel("Filtrar status", { exact: true }).selectOption("APPROVED");
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("dl > div")).some(
        (e) =>
          e.querySelector("dt")?.textContent === "Propostas" &&
          e.querySelector("dd")?.textContent === "22"
      )
    );
    const filtered = await list("page=1&pageSize=25&status=APPROVED&period=30d");
    for (const [label, key] of [
      ["Comissão prevista", "commissionForecast"],
      ["Comissão recebida", "commissionReceived"],
      ["Ticket médio", "ticketAverage"]
    ])
      assert.equal(
        await indicator(label).innerText(),
        Number(filtered.metrics[key]).toLocaleString("pt-BR", {
          style: "currency",
          currency: "BRL"
        })
      );
    await page.getByRole("tab", { name: "Propostas", exact: true }).click();
    await page.getByText("1–22 de 22 propostas", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
    await dashboard.locator("summary").filter({ hasText: "Filtros" }).click();
    await dashboard.getByLabel("Filtrar período", { exact: true }).selectOption("custom");
    await dashboard.getByLabel("Data inicial", { exact: true }).fill("2000-01-01");
    await dashboard.getByLabel("Data final", { exact: true }).fill("2000-01-01");
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("dl > div")).some(
        (e) =>
          e.querySelector("dt")?.textContent === "Propostas" &&
          e.querySelector("dd")?.textContent === "0"
      )
    );
    assert.equal(
      await indicator("Comissão prevista").innerText(),
      Number(0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })
    );
    await dashboard.getByRole("button", { name: "Limpar filtros", exact: true }).click();
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("dl > div")).some(
        (e) =>
          e.querySelector("dt")?.textContent === "Propostas" &&
          e.querySelector("dd")?.textContent === "155"
      )
    );
    await page.getByRole("tab", { name: "Propostas", exact: true }).click();
    await waitRows(100);
    check(
      "Dashboard and proposals share filters; all-period totals remain independent of page size"
    );
    const search = page.getByRole("textbox", { name: "Pesquisar propostas", exact: true });
    await search.fill("MC-2026-0155");
    await waitRows(1);
    assert.match(await rows().first().innerText(), /Cliente Exemplo 155/);
    await search.fill("MC-2026-0001");
    await waitRows(1);
    await table.getByRole("button", { name: "Cliente Exemplo 001", exact: true }).waitFor();
    await (await menu()).getByRole("menuitem", { name: "Editar proposta", exact: true }).click();
    assert.match(
      await page
        .getByRole("dialog")
        .getByLabel("Cliente da proposta", { exact: true })
        .locator("option:checked")
        .innerText(),
      /Cliente Exemplo 001/
    );
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Cancelar edicao", exact: true })
      .click();
    check("original client remains visible when it is outside the loaded client page");
    await search.fill("");
    await waitRows(100);
    await page.locator("summary").filter({ hasText: "Filtros" }).click();
    await page.getByLabel("Filtrar status", { exact: true }).selectOption("APPROVED");
    await page.getByText("1–22 de 22 propostas", { exact: true }).waitFor();
    assert.deepEqual(
      await table
        .locator("tbody select")
        .evaluateAll((items) => [...new Set(items.map((e) => e.value))]),
      ["APPROVED"]
    );
    await page.getByRole("button", { name: "Limpar filtros", exact: true }).click();
    await waitRows(100);
    await page.locator("summary").filter({ hasText: "Filtros" }).click();
    await page.getByLabel("Propostas por página", { exact: true }).selectOption("25");
    await waitRows(25);
    check("contract search, advanced filters, clearing and first-page reset");
    original = (await list("page=1&pageSize=25")).proposals[0];
    const status = original.status === "PENDING" ? "ANALYSIS" : "PENDING";
    const statusRequest = page.waitForResponse(
      (r) =>
        r.request().method() === "PATCH" &&
        new URL(r.url()).pathname === "/api/proposals/" + original.id
    );
    await rows().first().locator("select").selectOption(status);
    assert.equal((await statusRequest).status(), 200);
    await page.waitForFunction(
      (status) => document.querySelector("table tbody select")?.value === status,
      status
    );
    const afterStatus = (await list("page=1&pageSize=25")).proposals[0];
    assert.equal(afterStatus.status, status);
    assert.equal(afterStatus.amount, original.amount);
    check("inline status uses existing PATCH and preserves money");
    await (await menu()).getByRole("menuitem", { name: "Ver detalhes", exact: true }).click();
    await page.getByRole("dialog", { name: "Detalhes da proposta", exact: true }).waitFor();
    await page.keyboard.press("Tab");
    assert(
      await page.getByRole("dialog").evaluate((dialog) => dialog.contains(document.activeElement))
    );
    await page.screenshot({
      animations: "disabled",
      path: path.join(folder, "multicred-03b-details-desktop.png")
    });
    await page.keyboard.press("Escape");
    await (await menu())
      .getByRole("menuitem", { name: "Histórico de alterações", exact: true })
      .click();
    await page.getByRole("dialog").getByText("Histórico da proposta", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    check("details, history, menu and Escape navigation");
    await (await menu()).getByRole("menuitem", { name: "Editar proposta", exact: true }).click();
    let dialog = page.getByRole("dialog", { name: "Editar proposta", exact: true });
    await dialog.getByPlaceholder("Banco", { exact: true }).fill("Banco Exemplo Revisado");
    const editRequest = page.waitForResponse(
      (r) =>
        r.request().method() === "PATCH" &&
        new URL(r.url()).pathname === "/api/proposals/" + original.id
    );
    await dialog.getByRole("button", { name: "Salvar alteracoes", exact: true }).click();
    assert.equal((await editRequest).status(), 200);
    await dialog.waitFor({ state: "hidden" });
    const afterEdit = (await list("page=1&pageSize=25")).proposals[0];
    assert.equal(afterEdit.bank, "Banco Exemplo Revisado");
    for (const field of [
      "amount",
      "financedAmount",
      "releasedAmount",
      "installmentAmount",
      "commission",
      "commissionReceived",
      "term"
    ])
      assert.equal(afterEdit[field], original[field], field);
    check("edit confirmation without changing untouched financial values");
    await context.route("**/api/proposals/*", (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "Falha sintetica controlada" })
          })
        : route.continue()
    );
    await (await menu()).getByRole("menuitem", { name: "Editar proposta", exact: true }).click();
    dialog = page.getByRole("dialog", { name: "Editar proposta", exact: true });
    await dialog.getByPlaceholder("Banco", { exact: true }).fill("NAO DEVE PERSISTIR");
    await dialog.getByRole("button", { name: "Salvar alteracoes", exact: true }).click();
    await dialog.getByRole("alert").waitFor();
    assert(await dialog.isVisible());
    assert.equal((await list("page=1&pageSize=25")).proposals[0].bank, "Banco Exemplo Revisado");
    await context.unroute("**/api/proposals/*");
    await dialog.getByRole("button", { name: "Cancelar edicao", exact: true }).click();
    check("failed save keeps form and values, without false success or automatic retry");
    await context.route("**/api/proposals?**", (route) =>
      route.fulfill({ status: 503, contentType: "application/json", body: "{}" })
    );
    await search.fill("consulta com falha");
    await page
      .getByText("Não foi possível atualizar. Os resultados anteriores foram mantidos.", {
        exact: true
      })
      .waitFor();
    assert.equal(await rows().count(), 25);
    assert(
      await page
        .getByRole("button", { name: "Próxima página de propostas", exact: true })
        .isDisabled()
    );
    await context.unroute("**/api/proposals?**");
    await search.fill("");
    await page.getByText("1–25 de 155 propostas", { exact: true }).waitFor();
    check("failed refresh preserves loaded rows and does not navigate stale pagination");
    for (const viewport of [
      { width: 834, height: 1112 },
      { width: 390, height: 844 }
    ]) {
      await page.setViewportSize(viewport);
      await scrollTop();
      await table.evaluate((e) => (e.parentElement.scrollLeft = 0));
      assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
      await page.screenshot({
        animations: "disabled",
        path: path.join(
          folder,
          viewport.width === 390
            ? "multicred-03b-proposals-mobile.png"
            : "multicred-03b-proposals-tablet.png"
        )
      });
      await table.evaluate((e) => (e.parentElement.scrollLeft = e.parentElement.scrollWidth));
      await (await menu()).getByRole("menuitem", { name: "Ver detalhes", exact: true }).click();
      assert(
        await page.getByRole("dialog", { name: "Detalhes da proposta", exact: true }).isVisible()
      );
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
      assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
      if (viewport.width === 390)
        await page.screenshot({
          animations: "disabled",
          path: path.join(folder, "multicred-03b-dashboard-mobile.png")
        });
      await page.getByRole("tab", { name: "Clientes", exact: true }).click();
      assert(
        await page.getByRole("heading", { name: "Clientes Multicred", exact: true }).isVisible()
      );
      await page.getByRole("tab", { name: "Propostas", exact: true }).click();
    }
    check("tablet/mobile bounded width, horizontal table navigation and details");
    await page.setViewportSize({ width: 1440, height: 1000 });
    let delayedRoute, delayedResponse;
    let observed;
    const captured = new Promise((resolve) => {
      observed = resolve;
    });
    await context.route("**/api/proposals?**", async (route) => {
      if (
        !delayedRoute &&
        new URL(route.request().url()).searchParams.get("search") === "Cliente Exemplo"
      ) {
        delayedRoute = route;
        delayedResponse = await route.fetch();
        observed();
      } else await route.continue();
    });
    await search.fill("Cliente Exemplo");
    await captured;
    await page.getByRole("button", { name: "Sair", exact: true }).click();
    await page.getByLabel("E-mail", { exact: true }).fill("multicred-ui-other@invalid.test");
    await page.getByLabel("Senha", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await page.getByRole("table", { name: "Propostas Multicred" }).waitFor();
    await page.getByText("0–0 de 0 propostas", { exact: true }).waitFor();
    await delayedRoute.fulfill({ response: delayedResponse });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert(!(await table.getByText("Cliente Exemplo 155", { exact: true }).count()));
    assert(await table.getByText("Nenhuma proposta encontrada.", { exact: true }).isVisible());
    await context.unroute("**/api/proposals?**");
    check("late previous-tenant response cannot restore rows or totals after a real logout/login");
    assert.deepEqual(errors, []);
    success = true;
    console.log(
      JSON.stringify({
        result: "PASS",
        checks: checks.length,
        visibleDesktopRows: visible,
        baselineVisibleRows: 11,
        requests: "localhost only",
        pageErrors: 0,
        realMessages: 0
      })
    );
  } finally {
    try {
      if (success && original)
        assert.equal(
          (
            await page.request.patch(base.origin + "/api/proposals/" + original.id, {
              headers: { cookie: apiCookie },
              data: { bank: original.bank, status: original.status }
            })
          ).status(),
          200
        );
    } finally {
      await browser.close();
    }
  }
}
main().catch((error) => {
  console.error(error.stack);
  process.exitCode = 1;
});
