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
  const updates = [];
  const rows = new Map();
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
          function Workspace() {
          const [proposals,setProposals]=React.useState([]);
          const [filters,setFilters]=React.useState({search:"",status:"",product:"",bank:"",period:"",from:"",to:"",assignedUserId:"",sort:"createdAt",direction:"desc"});
          return <main className="min-h-screen p-4 md:p-8"><Multicred
            attendants={[]} contacts={[]} clients={[{
              id:"synthetic-client", companyId:"synthetic-company", name:"Synthetic Wizard Client",
              cpf:"70000000159", createdAt:"2026-01-01T00:00:00Z", updatedAt:"2026-01-01T00:00:00Z"
            }]} clientsLoading={false} clientSearch="" filters={filters}
            loading={false} metrics={{count:0,totalAmount:0,paidAmount:0,formalizingAmount:0,commissionForecast:0,commissionReceived:0,ticketAverage:0,totalProposals:0,analysisCount:0,pendingCount:0,approvedCount:0,paidCount:0,commissionAverage:0,conversionByProduct:[],conversionByBank:[],productionByOperator:[]}}
            products={[]} productsLoading={false} proposals={proposals} dataLoaded={true}
            pagination={{page:1,pageSize:25,total:proposals.length,hasMore:false}} pageError=""
            onClientSearchChange={noop} onCreateClient={async()=>null} onCreateProduct={async()=>false}
            onCreateProposal={async(payload)=>{
              const response=await fetch("/api/proposals",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
              if(!response.ok) return false;
              const {proposal}=await response.json();setProposals(current=>[proposal,...current]);return true;
            }} onDeleteProposal={async()=>false} onFiltersChange={async(next)=>{
              setFilters(next); const response=await fetch("/api/proposals?"+new URLSearchParams(next));
              setProposals((await response.json()).proposals);
            }} onLoadClientDetail={async()=>null}
            onRefreshClients={async()=>{}} onRefreshProducts={async()=>{}}
            onUpdateClient={async()=>null} onUpdateProposal={async(id,payload)=>{
              const response=await fetch("/api/proposals/"+id,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
              if(!response.ok) return false;
              const {proposal}=await response.json();setProposals(current=>current.map(row=>row.id===id?proposal:row));return true;
            }}
          /></main>;
          }
          createRoot(document.getElementById("root")).render(<Workspace />);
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
          const payload = JSON.parse(body);
          requests.push(payload);
          await new Promise(resolve => {
            release = resolve;
            server.emit("proposal");
          });
          res.writeHead(responseStatus, { "Content-Type": "application/json" });
          const row = { ...payload, id: "synthetic-proposal-"+requests.length,
            grossAmount: payload.grossAmount ? payload.grossAmount.replace(",", ".") : null,
            endorsementDate: payload.endorsementDate || null,
            releasedAmount: payload.releasedAmount.replace(",", "."),
            createdAt:"2026-01-01T12:00:00Z", history:[],
            contact:{id:"synthetic-contact",name:"Synthetic Wizard Client",phone:"SYNTHETIC",tags:[]},
            multicredClient:{id:"synthetic-client",name:"Synthetic Wizard Client",cpf:"70000000159"}
          };
          if(responseStatus === 200) rows.set(row.id,row);
          res.end(JSON.stringify(responseStatus === 200 ? { proposal: row } : { error: "Synthetic rejection" }));
        } else if (req.url.startsWith("/api/proposals/") && req.method === "PATCH") {
          let body=""; for await (const chunk of req) body+=chunk;
          const payload=JSON.parse(body);updates.push(payload);
          const id=req.url.split("/").at(-1), before=rows.get(id);
          assert(before);
          const row={...before,...payload,history:[...before.history]};
          for(const field of ["amount","financedAmount","releasedAmount","installmentAmount","commission","commissionReceived"]){
            if(field in payload)row[field]=payload[field] ? String(payload[field]).replace(",", ".") : null;
          }
          for(const field of ["grossAmount","endorsementDate"]){
            if(field in payload){
              row[field]=payload[field] ? String(payload[field]).replace(",", ".") : null;
              if(row[field]!==before[field])row.history.unshift({id:field+updates.length,createdAt:"2026-01-01T12:00:00Z",title:field==="grossAmount"?"Valores financeiros alterados":"Data de averbação alterada",detail:JSON.stringify({before:before[field],after:row[field]})});
            }
          }
          rows.set(id,row);res.setHeader("Content-Type","application/json");res.end(JSON.stringify({proposal:row}));
        } else if (req.url.startsWith("/api/proposals?") && req.method === "GET") {
          res.setHeader("Content-Type","application/json");res.end(JSON.stringify({proposals:[...rows.values()]}));
        } else if (req.url === "/app.js" || req.url === "/app.css") {
          res.setHeader("Content-Type", req.url.endsWith(".js") ? "text/javascript" : "text/css");
          res.end(await fs.readFile(path.join(dir, req.url.slice(1))));
        } else if (req.url === "/") {
          rows.clear();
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
      const page = await browser.newPage({ viewport, hasTouch: viewport.width < 500, timezoneId:failFirst?"America/Sao_Paulo":"UTC" });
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
      await form.getByPlaceholder("Valor bruto", { exact:true }).fill("2500,29");
      await form.getByLabel("Data de averbação", {exact:true}).fill("2026-01-01");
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
      assert.equal(await form.getByPlaceholder("Valor bruto",{exact:true}).inputValue(),"2500,29");
      assert.equal(await form.getByLabel("Data de averbação",{exact:true}).inputValue(),"2026-01-01");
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
      assert.equal(requests.at(-1).grossAmount,"2500,29");
      assert.equal(requests.at(-1).endorsementDate,"2026-01-01");
      release(); release = undefined;
      await form.waitFor({ state: "detached" });
      assert.equal(requests.length, before + (failFirst ? 2 : 1), "Exactly one POST per explicit save, including double-click protection");
      const table=page.getByRole("table",{name:"Propostas Multicred"});
      assert((await table.innerText()).includes("2.500,29"));
      assert((await table.innerText()).includes("01/01/2026"));
      const openMenu=async()=>{
        const trigger=table.getByRole("button",{name:/Ações da proposta de/});
        await trigger.scrollIntoViewIfNeeded();
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        await trigger.click();
        return page.getByRole("menu",{name:"Ações da proposta"});
      };
      await (await openMenu()).getByRole("menuitem",{name:"Ver detalhes",exact:true}).click();
      const details=page.getByRole("dialog",{name:"Detalhes da proposta"});
      assert((await details.innerText()).includes("2.500,29"));assert((await details.innerText()).includes("01/01/2026"));
      await details.getByRole("button",{name:"Fechar detalhes da proposta"}).click();
      await (await openMenu()).getByRole("menuitem",{name:"Editar proposta",exact:true}).click();
      const edit=page.getByRole("dialog",{name:"Editar proposta"});
      assert.equal(await edit.getByPlaceholder("Valor bruto",{exact:true}).inputValue(),"2500,29");
      await edit.getByPlaceholder("Valor bruto",{exact:true}).fill("2600,39");
      await edit.getByLabel("Data de averbação",{exact:true}).fill("2024-02-29");
      await edit.getByRole("button",{name:"Salvar alteracoes",exact:true}).click();
      await edit.waitFor({state:"detached"});
      assert.equal(updates.at(-1).grossAmount,"2600,39");
      assert.equal(updates.at(-1).endorsementDate,"2024-02-29");
      assert((await table.innerText()).includes("29/02/2024"));
      assert((await table.innerText()).includes("1.234,56"));
      await (await openMenu()).getByRole("menuitem",{name:"Alterar data de averbação",exact:true}).click();
      const dateDialog=page.getByRole("dialog",{name:"Alterar data de averbação"});
      await dateDialog.getByLabel("Data de averbação",{exact:true}).fill("2026-12-31");
      await dateDialog.getByRole("button",{name:"Salvar data",exact:true}).click();
      await dateDialog.waitFor({state:"detached"});
      assert.deepEqual(updates.at(-1),{endorsementDate:"2026-12-31"});
      assert((await table.innerText()).includes("31/12/2026"));
      await (await openMenu()).getByRole("menuitem",{name:"Alterar data de averbação",exact:true}).click();
      await dateDialog.getByRole("button",{name:"Limpar data",exact:true}).click();
      await dateDialog.getByRole("button",{name:"Salvar data",exact:true}).click();
      await dateDialog.waitFor({state:"detached"});
      assert.deepEqual(updates.at(-1),{endorsementDate:null});
      await (await openMenu()).getByRole("menuitem",{name:"Histórico de alterações",exact:true}).click();
      await details.getByText("Data de averbação alterada",{exact:true}).first().waitFor();
      assert((await details.innerText()).includes("Valores financeiros alterados"));
      await details.getByRole("button",{name:"Fechar detalhes da proposta"}).click();
      await page.locator("summary").filter({hasText:"Filtros"}).click();
      const filterRequest=page.waitForRequest(request=>request.method()==="GET"&&request.url().includes("endorsementFrom=2024-02-29"));
      await page.getByLabel("Averbação inicial",{exact:true}).fill("2024-02-29");
      const filterUrl=new URL((await filterRequest).url());
      assert.equal(filterUrl.searchParams.get("endorsementFrom"),"2024-02-29");
      assert.equal(requests.length,before+(failFirst?2:1),"Editing and filtering must not create another proposal");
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
