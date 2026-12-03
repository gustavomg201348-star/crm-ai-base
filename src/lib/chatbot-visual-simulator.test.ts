import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { chatbotSha256 } from "./chatbot-sha256";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { validateChatbotDefinition } from "./chatbot-definition";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";
import { planChatbotExecution, type EngineEvent, type EngineScope, type EngineState, type EngineVersion } from "./chatbot-execution-engine";
import { createSimulationViewportWork } from "./chatbot-simulation-viewport";
import { draftViewportIsDirty, draftViewportState, reduceDraftViewport, type DraftViewport } from "./chatbot-visual-draft-viewport";
import { replyToSimulation, restartSimulation, SIMULATION_LIMITS, startSimulation, stopSimulation, type Simulation } from "./chatbot-visual-simulator";

const allTypes = () => validateChatbotDefinition({ schemaVersion: 1, entryStepId: "hello", steps: [
  { id: "hello", type: "TEXT", text: "Synthetic welcome", next: "buttons" },
  { id: "buttons", type: "BUTTONS", text: "Choose", variable: "choice", options: [{ id: "go", title: "Continue", next: "list" }, { id: "human", title: "Human", next: "handoff" }] },
  { id: "list", type: "LIST", text: "A list", buttonText: "Options", options: [{ id: "item", title: "Item", description: "Description", next: "input" }] },
  { id: "input", type: "INPUT", text: "Value?", variable: "answer", maxLength: 20, next: "condition" },
  { id: "condition", type: "CONDITION", variable: "answer", branches: [{ equals: "yes", next: "end" }], otherwise: "handoff" },
  { id: "end", type: "END" }, { id: "handoff", type: "HANDOFF", queue: "DEFAULT" }
] });
function option(simulation: Simulation, optionId: string | null, title: string | null = null) {
  return replyToSimulation(simulation, { kind: "OPTION", optionId, title, promptId: simulation.plan.state.expectedPrompt!.id });
}
function text(simulation: Simulation, value: string) {
  return replyToSimulation(simulation, { kind: "TEXT", text: value, promptId: simulation.plan.state.expectedPrompt!.id });
}
const inputStage = () => option(option(startSimulation(allTypes(), "all-types"), "go"), "item");

test("portable SHA-256 has exact Node UTF-8 parity including long text and lone surrogates", () => {
  for (const value of ["", "abc", "Olá 👋", "\ud800", "\udc00", "a".repeat(65536), canonicalChatbotValue(allTypes())]) {
    assert.equal(chatbotSha256(value), createHash("sha256").update(value).digest("hex"));
  }
});

test("fingerprints, prompt identities, receipts and command keys preserve the previous Node contract", () => {
  const sim = startSimulation(allTypes(), "hash-parity"), state = sim.plan.state;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const scope = state.scope;
  const key = JSON.stringify([scope.companyId, scope.channelId, scope.conversationId, scope.contactId, scope.flowId, scope.flowVersionId, scope.sessionId]);
  const definitionHash = hash(canonicalChatbotValue(sim.snapshot.definition));
  const fingerprint = hash(canonicalChatbotValue(["START", new Date(1).toISOString(), [], null, null]));
  assert.equal(state.definitionFingerprint, definitionHash);
  assert.equal(state.expectedPrompt!.id, hash(canonicalChatbotValue([key, definitionHash, "buttons", 1])));
  assert.equal(state.receipts[0].fingerprint, fingerprint);
  for (const command of sim.plan.commands) assert.equal(command.idempotencyKey, hash(JSON.stringify([key, state.receipts[0].id, fingerprint, command.payload.id])));
});

function legacyNodeFixture() {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const scope: EngineScope = { companyId: "legacy-synthetic-company", channelId: "legacy-synthetic-channel", conversationId: "legacy-synthetic-conversation",
    contactId: "legacy-synthetic-contact", flowId: "legacy-synthetic-flow", flowVersionId: "legacy-synthetic-version", sessionId: "legacy-synthetic-session" };
  const definition = validateChatbotDefinition({ schemaVersion: 1, entryStepId: "choice", steps: [
    { id: "choice", type: "BUTTONS", text: "Escolha sintética 🧪", variable: "selected", options: [{ id: "yes", title: "Opção 😀", next: "input" }] },
    { id: "input", type: "INPUT", text: "Resposta sintética?", variable: "answer", maxLength: 100, next: "end" }, { id: "end", type: "END" }
  ] });
  const version: EngineVersion = { companyId: scope.companyId, flowId: scope.flowId, id: scope.flowVersionId, status: "PUBLISHED", definition };
  const key = JSON.stringify([scope.companyId, scope.channelId, scope.conversationId, scope.contactId, scope.flowId, scope.flowVersionId, scope.sessionId]);
  const definitionFingerprint = hash(canonicalChatbotValue(definition));
  const at = "2026-12-03T12:00:00.000Z";
  // Construct the legacy state independently with Node, never with the new planner/hash helper.
  const state: EngineState = { scope, definitionFingerprint, stepId: "choice", waiting: true, revision: 1, status: "ACTIVE", authority: "CHATBOT",
    closureReason: null, variables: {}, lastOccurredAt: at, stepsExecuted: 1,
    expectedPrompt: { id: hash(canonicalChatbotValue([key, definitionFingerprint, "choice", 1])), stepId: "choice", issuedRevision: 1, kind: "BUTTONS" },
    receipts: [{ id: "legacy-start", inboundProviderMessageId: null, fingerprint: hash(canonicalChatbotValue(["START", at, [], null, null])) }] };
  const promptDelivery = { scope, promptId: state.expectedPrompt!.id, providerMessageId: "legacy-synthetic-out" };
  const event: EngineEvent = { id: "legacy-option", kind: "OPTION", optionId: "yes", title: "Opção 😀", occurredAt: "2026-12-03T12:00:01.000Z",
    reply: { promptId: state.expectedPrompt!.id, inboundProviderMessageId: "legacy-synthetic-in", contextProviderMessageId: promptDelivery.providerMessageId } };
  const fingerprint = hash(canonicalChatbotValue([event.kind, event.occurredAt, [event.optionId, event.title], event.reply, promptDelivery]));
  return { input: { scope, version, state, expectedRevision: 1, event, promptDelivery }, expected: { definitionFingerprint, receipt: fingerprint,
    prompt: hash(canonicalChatbotValue([key, definitionFingerprint, "input", 2])), command: hash(JSON.stringify([key, event.id, fingerprint, "input"])) } };
}

test("legacy Node session state resumes without changing fingerprints, prompt or operation identity", () => {
  const { input, expected } = legacyNodeFixture(), before = structuredClone(input);
  const result = planChatbotExecution(input);
  assert.deepEqual(input, before);
  assert.equal(result.state.definitionFingerprint, expected.definitionFingerprint);
  assert.deepEqual(result.state.receipts[0], input.state.receipts[0]);
  assert.equal(result.state.receipts[1].fingerprint, expected.receipt);
  assert.equal(result.state.expectedPrompt!.id, expected.prompt);
  assert.equal(result.commands[0].idempotencyKey, expected.command);
  assert.equal(result.state.variables.selected, "Opção 😀");
  const replay = planChatbotExecution({ ...input, state: result.state, expectedRevision: 2 });
  assert.equal(replay.duplicate, true); assert.deepEqual(replay.commands, []); assert.deepEqual(replay.state, result.state);
});

test("browser planner resumes independently constructed Node session identities without Node capabilities", async () => {
  const { input, expected } = legacyNodeFixture();
  const output = await build({ stdin: { contents: `import {planChatbotExecution} from './src/lib/chatbot-execution-engine';
    const plan=planChatbotExecution(${JSON.stringify(input)});globalThis.result={definitionFingerprint:plan.state.definitionFingerprint,
    receipt:plan.state.receipts[1].fingerprint,prompt:plan.state.expectedPrompt.id,command:plan.commands[0].idempotencyKey};`, resolveDir: process.cwd() },
    platform: "browser", bundle: true, write: false, format: "iife", logLevel: "silent" });
  const context = { TextEncoder, result: null };
  runInNewContext(output.outputFiles[0].text, context, { timeout: 2000 });
  assert.deepEqual(JSON.parse(JSON.stringify(context.result)), expected);
});

test("all seven types are projected through the planner, capturing variables and completing END", () => {
  let sim = startSimulation(allTypes(), "seven");
  assert.equal(sim.plan.executable, false);
  assert.deepEqual(sim.messages.filter(message => message.direction === "bot").map(message => message.command.payload.type), ["TEXT", "BUTTONS"]);
  sim = option(sim, "go"); assert.equal(sim.plan.state.stepId, "list");
  sim = option(sim, "item"); assert.equal(sim.plan.state.stepId, "input");
  sim = text(sim, "yes");
  assert.equal(sim.status, "COMPLETED");
  assert.deepEqual(sim.plan.state.variables, { choice: "Continue", answer: "yes" });
  assert.deepEqual(sim.visited, ["hello", "buttons", "list", "input", "condition", "end"]);
  assert.deepEqual(sim.traces.at(-1)!.conditions, [{ stepId: "condition", variable: "answer", value: "yes", target: "end" }]);
  assert(sim.links.some(link => link.source === "condition" && link.target === "end"));
  assert.equal(sim.plan.state.revision, sim.plan.state.receipts.length);
});

test("otherwise and direct HUMAN paths produce only passive DEFAULT handoff plans", () => {
  const paths = [text(inputStage(), "not equal"), option(startSimulation(allTypes(), "human"), "human")];
  for (const sim of paths) {
    assert.equal(sim.status, "HANDOFF");
    assert.deepEqual(sim.plan.handoff, { queue: "DEFAULT", assignTo: null, executionAllowed: false });
    assert.equal(sim.plan.executable, false);
  }
  assert.equal(paths[0].traces.at(-1)!.conditions[0].target, "handoff");
});

test("shared destinations highlight only the accepted option and actual condition port", () => {
  const definition = { schemaVersion: 1, entryStepId: "choice", steps: [
    { id: "choice", type: "BUTTONS", text: "Choose", variable: "value", options: [
      { id: "a", title: "A", next: "condition" }, { id: "b", title: "B", next: "condition" }
    ] },
    { id: "condition", type: "CONDITION", variable: "value", branches: [{ equals: "A", next: "end" }], otherwise: "end" },
    { id: "end", type: "END" }
  ] };
  const first = startSimulation(definition, "ports");
  assert.deepEqual(option(first, "a").links, [
    { source: "choice", target: "condition", kind: "option", index: 0 }, { source: "condition", target: "end", kind: "branch", index: 0 }
  ]);
  assert.deepEqual(option(first, "b").links, [
    { source: "choice", target: "condition", kind: "option", index: 1 }, { source: "condition", target: "end", kind: "otherwise", index: 0 }
  ]);
  assert.deepEqual(text(first, "invalid").links, []);
});

test("all existing CLT qualification paths are simulated without business-specific interpretation", () => {
  const begin = () => startSimulation(buildCltQualificationDefinition(), "clt");
  assert.equal(option(begin(), "clt_human").status, "HANDOFF");
  let received = text(option(begin(), "clt_received"), "nao lembro");
  assert.equal(received.plan.state.stepId, "priority");
  received = option(received, "clt_priority_amount"); assert.equal(received.status, "HANDOFF");
  assert.equal(received.plan.state.variables.priority, "Maior valor");
  assert.equal(text(option(begin(), "clt_received"), "synthetic alternative").status, "HANDOFF");
  const needed = option(begin(), "clt_not_received");
  assert.equal(option(needed, "clt_max_amount").status, "HANDOFF");
  const amount = text(option(needed, "clt_specific_amount"), "synthetic value");
  assert.equal(amount.status, "HANDOFF"); assert.equal(amount.plan.state.variables.desired_amount, "synthetic value");
});

test("missing condition variables never project inherited object properties into diagnostics", () => {
  const sim = startSimulation({ schemaVersion: 1, entryStepId: "condition", steps: [
    { id: "condition", type: "CONDITION", variable: "constructor", branches: [{ equals: "value", next: "human" }], otherwise: "end" },
    { id: "human", type: "HANDOFF", queue: "DEFAULT" }, { id: "end", type: "END" }
  ] }, "missing-variable");
  assert.equal(sim.status, "COMPLETED");
  assert.equal(sim.traces[0].conditions[0].value, null);
  assert.deepEqual(sim.links, [{ source: "condition", target: "end", kind: "otherwise", index: 0 }]);
});

test("invalid text, unknown technical options and excessive INPUT preserve the prompt and cannot invent commands", () => {
  const sim = startSimulation(allTypes(), "invalid");
  for (const bad of [text(sim, "not an option"), option(sim, "missing", "Continue")]) {
    assert.equal(bad.plan.outcome, "INVALID_REPLY"); assert.equal(bad.plan.state.stepId, "buttons");
    assert.equal(bad.plan.commands.length, 0); assert.equal(bad.commandCount, sim.commandCount);
    assert.equal(bad.plan.state.expectedPrompt!.id, sim.plan.state.expectedPrompt!.id);
  }
  const input = inputStage(), bad = text(input, "x".repeat(21));
  assert.equal(bad.plan.outcome, "INVALID_REPLY"); assert.equal(bad.plan.state.variables.answer, undefined);
  assert.equal(text(sim, " ").plan.state.revision, sim.plan.state.revision);
  assert.equal(text(sim, "x".repeat(2001)).plan.state.revision, sim.plan.state.revision);
});

test("title-only ambiguous replies are not guessed and valid technical identity remains authoritative", () => {
  const definition = allTypes();
  const step = definition.steps.find(item => item.type === "BUTTONS")!;
  if (step.type !== "BUTTONS") throw new Error();
  step.options[1].title = step.options[0].title;
  const sim = startSimulation(definition, "ambiguous");
  assert.equal(option(sim, null, "Continue").plan.outcome, "AMBIGUOUS_REPLY");
  assert.equal(option(sim, "human", "Continue").status, "HANDOFF");
});

test("a stale UI response cannot answer a later prompt even with an identical option ID", () => {
  const definition = { schemaVersion: 1, entryStepId: "first", steps: [
    { id: "first", type: "BUTTONS", text: "One", options: [{ id: "yes", title: "Yes", next: "second" }] },
    { id: "second", type: "BUTTONS", text: "Two", options: [{ id: "yes", title: "Yes", next: "end" }] }, { id: "end", type: "END" }
  ] };
  const first = startSimulation(definition, "stale"), second = option(first, "yes");
  const ignored = replyToSimulation(second, { kind: "OPTION", optionId: "yes", title: null, promptId: first.plan.state.expectedPrompt!.id });
  assert.deepEqual(ignored.plan, second.plan); assert.deepEqual(ignored.messages, second.messages);
  assert.equal(option(second, "yes").status, "COMPLETED");
});

test("snapshot is deeply immutable, source edits cannot change the run, and restart clears state", () => {
  const definition = allTypes(), sim = option(startSimulation(definition, "snapshot"), "go");
  definition.steps[0].id = "changed";
  assert.equal(sim.snapshot.definition.steps[0].id, "hello");
  assert.throws(() => { sim.snapshot.definition.steps[0].id = "tampered"; });
  assert.throws(() => { sim.plan.state.variables.new_value = "tampered"; });
  const restarted = restartSimulation(sim, "restart");
  assert.deepEqual(restarted.plan.state.variables, {}); assert.equal(restarted.plan.state.revision, 1);
  assert.equal(restarted.snapshot.definition.steps[0].id, "hello");
  assert.notEqual(restarted.plan.state.scope.sessionId, sim.plan.state.scope.sessionId);
  assert.equal(sim.plan.state.variables.choice, "Continue");
});

test("simulations have disjoint synthetic scopes, receipts and captured values", () => {
  const a = inputStage(), b = startSimulation(allTypes(), "another");
  assert.notEqual(a.plan.state.scope.companyId, b.plan.state.scope.companyId);
  assert.notEqual(a.plan.state.expectedPrompt!.id, b.plan.state.expectedPrompt!.id);
  assert.deepEqual(b.plan.state.variables, {});
  assert(Object.values(a.plan.state.scope).every(value => value.startsWith("simulation-only:")));
  assert(a.plan.state.receipts.filter(receipt => receipt.inboundProviderMessageId).every(receipt => receipt.inboundProviderMessageId!.startsWith("simulation-only:")));
});

test("stop, END and HANDOFF never accept additional responses or consume receipts", () => {
  const initial = startSimulation(allTypes(), "terminal");
  for (const sim of [stopSimulation(initial), option(initial, "human"), text(inputStage(), "yes")]) {
    assert.equal(replyToSimulation(sim, { kind: "TEXT", text: "ignored", promptId: "old" }), sim);
  }
  assert.equal(stopSimulation(initial).messages.length, initial.messages.length);
  assert.equal(initial.status, "RUNNING");
});

test("invalid and incomplete definitions, cycles and unsafe IDs fail closed", () => {
  for (const value of [null, {}, { schemaVersion: 1, entryStepId: "empty", steps: [] },
    { schemaVersion: 1, entryStepId: "loop", steps: [{ id: "loop", type: "TEXT", text: "Loop", next: "loop" }] },
    { schemaVersion: 1, entryStepId: "bad", steps: [{ id: "bad", type: "INPUT", text: "", variable: "v", maxLength: 2, next: "end" }, { id: "end", type: "END" }] }
  ]) assert.throws(() => startSimulation(value, "bad"));
  assert.throws(() => startSimulation(allTypes(), "x".repeat(81)));
  assert.throws(() => startSimulation(allTypes(), ""));
  const oversized = allTypes();
  const buttons = oversized.steps.find(step => step.type === "BUTTONS")!;
  if (buttons.type !== "BUTTONS") throw new Error();
  buttons.options.push({ id: "third", title: "Third", next: "end" }, { id: "fourth", title: "Fourth", next: "end" });
  assert.throws(() => startSimulation(oversized, "too-many-buttons"));
  assert.throws(() => startSimulation({ schemaVersion: 1, entryStepId: "large", steps: [
    { id: "large", type: "TEXT", text: "x".repeat(65536), next: "end" }, { id: "end", type: "END" }
  ] }, "too-many-bytes"));
});

test("100-event budget is enforced without dropping receipts or reauthorizing a blocked run", () => {
  let sim = startSimulation(allTypes(), "events");
  for (let i = 1; i < 100; i++) sim = text(sim, "invalid");
  assert.equal(sim.plan.state.revision, 100); assert.equal(sim.plan.state.receipts.length, 100);
  const blocked = text(sim, "invalid again");
  assert.equal(blocked.status, "BLOCKED"); assert.equal(blocked.notice, "EVENT_LIMIT");
  assert.equal(blocked.plan.state.revision, 100); assert.equal(blocked.messages.length, sim.messages.length);
});

test("history bytes are bounded before committing an additional projected result", () => {
  let sim = startSimulation(allTypes(), "bytes"), attempts = 0;
  while (sim.status === "RUNNING" && attempts++ < 100) sim = text(sim, "😀".repeat(2000));
  assert.equal(sim.status, "BLOCKED"); assert.equal(sim.notice, "SIMULATION_HISTORY_LIMIT");
  assert(new TextEncoder().encode(JSON.stringify({ messages: sim.messages, traces: sim.traces })).byteLength <= SIMULATION_LIMITS.historyBytes);
});

test("100-step acyclic chain drains through the existing planner and is bounded", () => {
  const steps = Array.from({ length: 99 }, (_, i) => ({ id: "step_" + i, type: "TEXT", text: "Synthetic", next: i === 98 ? "end" : "step_" + (i + 1) }));
  const sim = startSimulation({ schemaVersion: 1, entryStepId: "step_0", steps: [...steps, { id: "end", type: "END" }] }, "steps");
  assert.equal(sim.status, "COMPLETED"); assert.equal(sim.plan.state.stepsExecuted, 100); assert.equal(sim.commandCount, 99);
});

test("browser bundle contains the real planner and runs without Node, network or storage capabilities", async () => {
  const output = await build({ stdin: { contents: `import {startSimulation,replyToSimulation} from './src/lib/chatbot-visual-simulator';
    const first=startSimulation(${JSON.stringify(allTypes())},'browser');
    const next=replyToSimulation(first,{kind:'OPTION',promptId:first.plan.state.expectedPrompt.id,optionId:'human',title:null});
    globalThis.result={status:next.status,executable:next.plan.executable,revision:next.plan.state.revision};`, resolveDir: process.cwd() },
    platform: "browser", bundle: true, write: false, format: "iife", logLevel: "silent" });
  const context = { TextEncoder, result: null };
  // JSON-contract fixtures must be cloned in the sandbox realm, just as browser structuredClone does.
  runInNewContext("globalThis.structuredClone = value => JSON.parse(JSON.stringify(value));\n" + output.outputFiles[0].text, context, { timeout: 2000 });
  assert.equal(JSON.stringify(context.result), JSON.stringify({ status: "HANDOFF", executable: false, revision: 2 }));
});

test("simulation modules are passive; UI keeps draft saving as a separate explicit action", () => {
  const core = readFileSync("src/lib/chatbot-visual-simulator.ts", "utf8");
  const panel = readFileSync("src/app/components/automation/chatbot-visual/SimulationPanel.tsx", "utf8");
  for (const source of [core, panel]) assert(!/fetch\(|localStorage|sessionStorage|prisma|console\.|setInterval|setTimeout|authority\.service|meta-whatsapp|chatbot-clt-runtime|chatbot-foundation\.service/.test(source));
  assert.equal((core.match(/planChatbotExecution\(/g) ?? []).length, 2);
  const editor = readFileSync("src/app/components/automation/chatbot-visual/ChatbotFlowEditor.tsx", "utf8");
  assert(editor.includes('disabled={!viewportReady || saving || conflict || simulating || restoring}'));
  assert(editor.includes("document: structuredClone(document)"));
  assert(editor.includes("nodesDraggable={!simulating && !restoring}"));
  assert(editor.includes("viewportWork.beginRestore()"));
  assert(editor.includes("await viewportWork.restore(ticket"));
  assert(editor.includes('if (viewportWork.phase === "editor") dispatchViewport'));
  assert(!editor.includes("fitView={!isDraft}"));
  const center = readFileSync("src/app/components/automation/ChatbotCenter.tsx", "utf8");
  assert(center.includes("definition={definition} simulateOnOpen"));
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert(workflow.includes("--test src/lib/chatbot-visual-simulator.test.ts"));
});

function viewportFrames() {
  let id = 0;
  const callbacks = new Map<number, () => void>();
  const scheduler = { request: (callback: () => void) => { callbacks.set(++id, callback); return id; }, cancel: (key: number) => { callbacks.delete(key); } };
  async function tick() {
    const batch = Array.from(callbacks.values()); callbacks.clear(); batch.forEach(callback => callback());
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
  }
  async function settle(promise: Promise<boolean>) {
    let finished = false, result = false;
    void promise.then(value => { finished = true; result = value; });
    for (let frame = 0; frame < 90 && !finished; frame++) await tick();
    assert(finished, "bounded viewport work must settle without a real timer");
    return result;
  }
  return { scheduler, callbacks, tick, settle };
}

test("viewport scheduling cancels callbacks from previous editor and simulation generations", async () => {
  const frame = viewportFrames(), work = createSimulationViewportWork(frame.scheduler);
  let calls = 0;
  work.schedule(() => calls++);
  const deliveredLate = Array.from(frame.callbacks.values())[0];
  assert(work.beginSimulation()); deliveredLate(); await frame.tick();
  assert.equal(calls, 0);
  work.schedule(() => calls++); await frame.tick();
  assert.notEqual(work.beginRestore(), null); await frame.tick();
  work.schedule(() => calls++); assert.equal(await work.run(async () => { calls++; return true; }), false);
  assert.equal(calls, 0); work.dispose(); assert.equal(frame.callbacks.size, 0);
});

test("queued fitView settles before restored editor layout, preserving saved and unsaved viewport truth", async () => {
  for (const target of [{ x: 120, y: 80, zoom: 0.6 }, { x: 187, y: -31, zoom: 0.72 }]) {
    const frame = viewportFrames(), work = createSimulationViewportWork(frame.scheduler);
    let tracked = reduceDraftViewport(draftViewportState({ x: 120, y: 80, zoom: 0.6 }), { kind: "move", viewport: target });
    const before = structuredClone(tracked), dirty = draftViewportIsDirty(tracked);
    let actual: DraftViewport = { ...target }, width = 420, writes = 0, release!: () => void;
    const changed = () => { if (work.phase === "editor") tracked = reduceDraftViewport(tracked, { kind: "move", viewport: actual }); };
    assert(work.beginSimulation());
    const queued = new Promise<boolean>(resolve => { release = () => { actual = { x: -14, y: 280, zoom: 0.39 }; changed(); resolve(true); }; });
    void work.run(() => queued);
    const ticket = work.beginRestore()!;
    const restoring = work.restore(ticket, { target, readLayout: () => ({ x: 0, y: 0, width, height: 600 }), readViewport: () => actual,
      apply: async () => { assert.equal(width, 1000); writes++; actual = { ...target }; changed(); return true; } });
    for (let index = 0; index < 4; index++) await frame.tick();
    assert.equal(writes, 0); assert.equal(work.phase, "restoring");
    release(); await frame.tick(); width = 700; await frame.tick(); width = 1000;
    assert(await frame.settle(restoring)); assert.equal(writes, 1); assert.deepEqual(actual, target);
    assert.deepEqual(tracked, before); assert.equal(draftViewportIsDirty(tracked), dirty);
    actual = { ...target, x: target.x + 50 }; changed();
    assert(draftViewportIsDirty(tracked), "real edits after restoration must still be tracked");
    assert.deepEqual(tracked!.baseline, before!.baseline); work.dispose();
  }
});

test("a superseded frame cannot centralize later even when delivered after cancellation in the same phase", async () => {
  const frame = viewportFrames(), work = createSimulationViewportWork(frame.scheduler);
  const calls: string[] = [];
  work.schedule(() => calls.push("stale"));
  const delivered = Array.from(frame.callbacks.values())[0];
  work.schedule(() => calls.push("latest"));
  delivered(); await frame.tick(); await frame.tick();
  assert.deepEqual(calls, ["latest"]); assert.equal(frame.callbacks.size, 0); work.dispose();
});

test("viewport restoration rejects mismatches and failed writes instead of hiding dirty state", async () => {
  for (const mode of ["mismatch", "false", "throw"] as const) {
    const frame = viewportFrames(), work = createSimulationViewportWork(frame.scheduler);
    work.beginSimulation(); const ticket = work.beginRestore()!; let writes = 0;
    const result = await frame.settle(work.restore(ticket, { target: { x: 120, y: 80, zoom: 0.6 },
      readLayout: () => ({ x: 0, y: 0, width: 500, height: 600 }), readViewport: () => ({ x: 0, y: 0, zoom: 1 }),
      apply: async () => { writes++; if (mode === "throw") throw new Error("synthetic failure"); return mode !== "false"; } }));
    assert.equal(result, false); assert.equal(writes, 1); assert.equal(work.phase, "restoring"); work.dispose();
  }
});

test("unmount releases pending restoration and cancels all layout callbacks", async () => {
  const frame = viewportFrames(), work = createSimulationViewportWork(frame.scheduler);
  work.beginSimulation(); let writes = 0;
  void work.run(() => new Promise<boolean>(() => {}));
  const ticket = work.beginRestore()!;
  const result = work.restore(ticket, { target: null, readLayout: () => null, readViewport: () => ({ x: 0, y: 0, zoom: 1 }), apply: async () => { writes++; return true; } });
  work.dispose(); assert.equal(await frame.settle(result), false);
  assert.equal(writes, 0); assert.equal(work.phase, "disposed"); assert.equal(frame.callbacks.size, 0);
});

test("permanently unstable layout is bounded and never writes a false restored viewport", async () => {
  const frame = viewportFrames(), work = createSimulationViewportWork(frame.scheduler);
  work.beginSimulation(); const ticket = work.beginRestore()!; let changes = 0, writes = 0;
  const result = await frame.settle(work.restore(ticket, { target: null,
    readLayout: () => ({ x: 0, y: 0, width: 500 + ++changes, height: 600 }), readViewport: () => ({ x: 0, y: 0, zoom: 1 }), apply: async () => { writes++; return true; } }));
  assert.equal(result, false); assert.equal(writes, 0); assert.equal(changes, 60); assert.equal(work.phase, "restoring");
  work.dispose(); assert.equal(frame.callbacks.size, 0);
});

test("repeated simulation and restoration cycles do not leak work or lose the exact viewport", async () => {
  const frame = viewportFrames(), work = createSimulationViewportWork(frame.scheduler);
  let actual = { x: 120, y: 80, zoom: 0.6 };
  for (let cycle = 0; cycle < 20; cycle++) {
    const target = { ...actual }; assert(work.beginSimulation());
    await work.run(async () => { actual = { x: cycle, y: -cycle, zoom: 0.25 }; return true; });
    const ticket = work.beginRestore()!;
    assert(await frame.settle(work.restore(ticket, { target,
      readLayout: () => ({ x: 0, y: 0, width: 390, height: 500 }), readViewport: () => actual,
      apply: async () => { actual = { ...target }; return true; } })));
    assert.deepEqual(actual, target); assert.equal(work.phase, "editor"); assert.equal(frame.callbacks.size, 0);
  }
  work.dispose();
});
