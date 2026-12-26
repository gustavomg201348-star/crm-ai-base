const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qevora-wizard-"));
  const requests = [];
  const errors = [];
  let release;
  let responseStatus = 200;
  let browser;
  let server;
  try {
    await build({
      stdin: {
        resolveDir: process.cwd(), loader: "tsx",
        contents: `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { Multicred } from "./src/app/components/multicred/Multicred";
          const noop = () => {};
          createRoot(document.getElementById("root")).render(<main className="min-h-screen p-4 md:p-8"><Multicred
            attendants={[]} contacts={[]} clients={[{
              id:"synthetic-client", companyId:"synthetic-company", name:"Synthetic Wizard Client",
              cpf:"70000000159", createdAt:"2026-01-01T00:00:00Z", updatedAt:"2026-01-01T00:00:00Z"
            }]} clientsLoading={false} clientSearch="" filters={{search:"",status:"",product:"",bank:"",period:"",from:"",to:"",assignedUserId:"",sort:"createdAt",direction:"desc"}}
            loading={false} metrics={{count:0,totalAmount:0,paidAmount:0,formalizingAmount:0,commissionForecast:0,commissionReceived:0,ticketAverage:0,totalProposals:0,analysisCount:0,pendingCount:0,approvedCount:0,paidCount:0,commissionAverage:0,conversionByProduct:[],conversionByBank:[],productionByOperator:[]}}
            products={[]} productsLoading={false} proposals={[]} dataLoaded={true}
            pagination={{page:1,pageSize:25,total:0,totalPages:1}} pageError=""
            onClientSearchChange={noop} onCreateClient={async()=>null} onCreateProduct={async()=>false}
            onCreateProposal={async(payload)=>{
              const response=await fetch("/api/proposals",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
              return response.ok;
            }} onDeleteProposal={async()=>false} onFiltersChange={noop} onLoadClientDetail={async()=>null}
            onRefreshClients={async()=>{}} onRefreshProducts={async()=>{}}
            onUpdateClient={async()=>null} onUpdateProposal={async()=>false}
          /></main>);
        `
      },
      bundle: true, platform: "browser", outfile: path.join(dir, "app.js"),
      define: { "process.env.NODE_ENV": '"production"' }
    });
    // Real project styles; all generated files stay in the OS temporary directory.
    await fs.writeFile(path.join(dir, "input.css"), await fs.readFile("src/app/globals.css", "utf8"));
    execFileSync(process.execPath, [require.resolve("tailwindcss/lib/cli.js"), "-i", path.join(dir, "input.css"), "-o", path.join(dir, "app.css")], { stdio: "pipe" });
    server = http.createServer(async (req, res) => {
      try {
        if (req.url === "/api/proposals" && req.method === "POST") {
          let body = "";
          for await (const chunk of req) body += chunk;
          requests.push(JSON.parse(body));
          await new Promise(resolve => {
            release = resolve;
            server.emit("proposal");
          });
          res.writeHead(responseStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify(responseStatus === 200 ? { proposal: { id: "synthetic-proposal" } } : { error: "Synthetic rejection" }));
        } else if (req.url === "/app.js" || req.url === "/app.css") {
          res.setHeader("Content-Type", req.url.endsWith(".js") ? "text/javascript" : "text/css");
          res.end(await fs.readFile(path.join(dir, req.url.slice(1))));
        } else if (req.url === "/") {
          res.setHeader("Content-Type", "text/html");
          res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
        } else { res.writeHead(404); res.end(); }
      } catch (error) { errors.push(error.message); res.writeHead(500); res.end(); }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({
      headless: true,
      ...(process.env.MULTICRED_UI_BROWSER_CHANNEL ? { channel: process.env.MULTICRED_UI_BROWSER_CHANNEL } : {})
    });
    const scenarios = [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]
      .flatMap(viewport => [false, true].map(failFirst => ({ viewport, failFirst })));
    for (const { viewport, failFirst } of scenarios) {
      const page = await browser.newPage({ viewport, hasTouch: viewport.width < 500 });
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await page.goto(origin);
      const form = page.locator("form").filter({ has: page.getByRole("heading", { name: "Nova proposta", exact: true }) });
      const before = requests.length;
      const noCreation = async () => {
        // A fresh browser task observes any native submit caused by the prior action.
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(requests.length, before, "No proposal may be created before explicit final confirmation");
      };
      const implicitSubmit = async () => {
        await form.evaluate(element => {
          element.requestSubmit();
          element.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
        });
        await noCreation();
      };
      await page.getByRole("button", { name: "Nova proposta", exact: true }).click();
      assert.equal(await page.evaluate(() => innerWidth), viewport.width, "Responsive viewport must match the tested resolution");
      await form.getByRole("button", { name: "4. Dados", exact: true }).click();
      assert(await form.getByRole("button", { name: "Salvar proposta", exact: true }).isDisabled());
      await implicitSubmit();
      await form.getByRole("button", { name: "1. Cliente", exact: true }).click();
      await form.getByRole("button", { name: /Synthetic Wizard Client/ }).click();
      await form.getByPlaceholder("Buscar cliente Multicred").press("Enter");
      await implicitSubmit();
      await form.getByRole("button", { name: "Proximo", exact: true }).click();
      await form.getByRole("button", { name: "FGTS", exact: true }).click();
      await implicitSubmit();
      await form.getByRole("button", { name: "Proximo", exact: true }).click();
      await noCreation();
      await form.getByRole("button", { name: "V8", exact: true }).click();
      await form.getByPlaceholder("Valor liberado", { exact: true }).waitFor();
      await noCreation();
      await form.getByPlaceholder("Numero do contrato").fill("SYNTHETIC-WIZARD");
      await form.getByPlaceholder("Valor financiado").fill("1500,01");
      await form.getByPlaceholder("Valor liberado", { exact: true }).fill("1234,56");
      await form.getByPlaceholder("Prazo", { exact: true }).fill("12");
      await form.getByPlaceholder("Observacoes", { exact: true }).fill("Synthetic note");
      await form.getByPlaceholder("Valor liberado", { exact: true }).press("Enter");
      await implicitSubmit();
      await form.getByRole("button", { name: "Voltar", exact: true }).click();
      assert.match(await form.getByRole("button", { name: "V8", exact: true }).getAttribute("class"), /bg-blue-50/);
      // Covers the former Next-to-Save DOM reuse path as well as direct bank selection.
      await form.getByRole("button", { name: "Proximo", exact: true }).click();
      assert.equal(await form.getByPlaceholder("Valor liberado", { exact: true }).inputValue(), "1234,56");
      await form.getByRole("button", { name: "2. Produto", exact: true }).click();
      assert.match(await form.getByRole("button", { name: "FGTS", exact: true }).getAttribute("class"), /bg-blue-50/);
      await form.getByRole("button", { name: "1. Cliente", exact: true }).click();
      assert.match(await form.getByRole("button", { name: /Synthetic Wizard Client/ }).getAttribute("class"), /bg-blue-50/);
      await form.getByRole("button", { name: "4. Dados", exact: true }).click();
      for (const [field, value] of [["Numero do contrato", "SYNTHETIC-WIZARD"], ["Valor financiado", "1500,01"], ["Prazo", "12"], ["Observacoes", "Synthetic note"]]) {
        assert.equal(await form.getByPlaceholder(field, { exact: true }).inputValue(), value);
      }
      await noCreation();
      if (process.env.MULTICRED_WIZARD_EVIDENCE_DIR) {
        await fs.mkdir(process.env.MULTICRED_WIZARD_EVIDENCE_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.MULTICRED_WIZARD_EVIDENCE_DIR, `wizard-${viewport.width}.png`) });
      }
      const save = form.getByRole("button", { name: "Salvar proposta", exact: true });
      responseStatus = failFirst ? 503 : 200;
      const firstPost = once(server, "proposal", { signal: AbortSignal.timeout(10000) });
      await save.evaluate(button => { button.click(); button.click(); });
      await firstPost;
      assert.equal(requests.length, before + 1);
      assert(await save.isDisabled());
      if (failFirst) {
        const failed = page.waitForResponse(response => response.url().endsWith("/api/proposals"));
        release(); release = undefined;
        await failed;
        await form.getByRole("alert").waitFor();
        assert.equal(await form.getByPlaceholder("Valor liberado", { exact: true }).inputValue(), "1234,56");
        assert.equal(requests.length, before + 1, "Failure must not trigger automatic retry or close the form");
        responseStatus = 200;
        const sent = once(server, "proposal", { signal: AbortSignal.timeout(10000) });
        await save.click();
        await sent;
      }
      assert.equal(requests.at(-1).bank, "V8");
      assert.equal(requests.at(-1).agreement, "FGTS");
      assert.equal(requests.at(-1).multicredClientId, "synthetic-client");
      assert.equal(requests.at(-1).amount, "1234,56");
      release(); release = undefined;
      await form.waitFor({ state: "detached" });
      assert.equal(requests.length, before + (failFirst ? 2 : 1), "Exactly one POST per explicit save, including double-click protection");
      console.log(JSON.stringify({ viewport, result: "PASS", beforeConfirmation: 0, failedExplicitSave: failFirst ? 1 : 0, successfulExplicitSave: 1 }));
      await page.close();
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    if (browser && process.env.MULTICRED_WIZARD_EVIDENCE_DIR) {
      const page = browser.contexts().at(-1)?.pages().at(-1);
      if (page) {
        await fs.mkdir(process.env.MULTICRED_WIZARD_EVIDENCE_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.MULTICRED_WIZARD_EVIDENCE_DIR, "failure.png") });
        console.error(await page.evaluate(() => JSON.stringify({
          width: innerWidth, height: innerHeight, scrollX, scrollY,
          visual: { width: visualViewport.width, height: visualViewport.height, offsetTop: visualViewport.offsetTop },
          elements: Array.from(document.querySelectorAll("form, form > div")).map(e => ({rect:e.getBoundingClientRect().toJSON(), overflow:getComputedStyle(e).overflow}))
        })));
      }
    }
    throw error;
  } finally {
    release?.();
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
