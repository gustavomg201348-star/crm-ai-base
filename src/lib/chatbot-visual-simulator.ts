import { ChatbotError, validateChatbotDefinition, type ChatbotDefinition } from "./chatbot-definition";
import { planChatbotExecution, type EngineEvent, type EnginePlan, type EngineScope, type EngineVersion } from "./chatbot-execution-engine";

export const SIMULATION_LIMITS = Object.freeze({ events: 100, steps: 100, commands: 100, messages: 200, historyBytes: 512 * 1024 });
type Command = EnginePlan["commands"][number];
export type SimulatedMessage = { id: string; direction: "bot"; command: Command } | { id: string; direction: "user"; text: string };
export type SimulationTrace = { revision: number; outcome: EnginePlan["outcome"]; stepId: string;
  decisions: EnginePlan["decisions"]; commands: Command[];
  conditions: Array<{ stepId: string; variable: string; value: string | null; target: string | null }> };
type SimulatedLink = { source: string; target: string; kind: "next" | "option" | "branch" | "otherwise"; index: number };
export type Simulation = {
  snapshot: { runId: string; definition: ChatbotDefinition };
  plan: EnginePlan; messages: SimulatedMessage[]; traces: SimulationTrace[];
  visited: string[]; links: SimulatedLink[];
  status: "RUNNING" | "COMPLETED" | "HANDOFF" | "STOPPED" | "BLOCKED";
  notice: string | null; commandCount: number;
};
export type SimulationReply = { promptId: string } & ({ kind: "TEXT"; text: string } | { kind: "OPTION"; optionId: string | null; title: string | null });

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze); Object.freeze(value);
  }
  return value;
}
function scopeFor(runId: string): EngineScope {
  const ref = (kind: string) => `simulation-only:${runId}:${kind}`;
  return { companyId: ref("company"), channelId: ref("channel"), conversationId: ref("conversation"), contactId: ref("contact"),
    flowId: ref("flow"), flowVersionId: ref("version"), sessionId: ref("session") };
}
function versionFor(runId: string, definition: ChatbotDefinition): EngineVersion {
  const scope = scopeFor(runId);
  // PUBLISHED is only a synthetic planner projection, never a persisted version or activation.
  return { companyId: scope.companyId, flowId: scope.flowId, id: scope.flowVersionId, status: "PUBLISHED", definition };
}
function eventBase(runId: string, revision: number) {
  return { id: `simulation-only:${runId}:event:${revision}`, occurredAt: new Date(revision).toISOString() };
}
function projectedLink(definition: ChatbotDefinition, plan: EnginePlan, source: string, target: string, reply?: SimulationReply): SimulatedLink | null {
  const step = definition.steps.find(step => step.id === source);
  if (!step) return null;
  // Match a visual port to an already returned path; this metadata never determines execution.
  if ("next" in step && step.next === target) return { source, target, kind: "next", index: 0 };
  if ((step.type === "BUTTONS" || step.type === "LIST") && reply?.kind === "OPTION" &&
    plan.decisions.some(decision => decision.stepId === source && decision.code === "REPLY_ACCEPTED")) {
    const index = step.options.findIndex(option => reply.optionId !== null ? option.id === reply.optionId : option.title === reply.title);
    if (index >= 0 && step.options[index].next === target) return { source, target, kind: "option", index };
  }
  if (step.type === "CONDITION") {
    const value = Object.hasOwn(plan.state.variables, step.variable) ? plan.state.variables[step.variable] : undefined;
    const index = step.branches.findIndex(branch => branch.equals === value);
    if (index >= 0 && step.branches[index].next === target) return { source, target, kind: "branch", index };
    if (index < 0 && step.otherwise === target) return { source, target, kind: "otherwise", index: 0 };
  }
  return null;
}
function project(previous: Simulation | null, runId: string, definition: ChatbotDefinition, plan: EnginePlan, user?: string, reply?: SimulationReply): Simulation {
  const revision = plan.state.revision;
  const incoming: SimulatedMessage[] = user === undefined ? [] : [{ id: `user:${revision}`, direction: "user", text: user }];
  incoming.push(...plan.commands.map((command): SimulatedMessage => ({ id: command.idempotencyKey, direction: "bot", command })));
  const messages = [...(previous?.messages ?? []), ...incoming];
  const commandCount = (previous?.commandCount ?? 0) + plan.commands.length;
  const visited = [...(previous?.visited ?? [])];
  const links = [...(previous?.links ?? [])];
  // The path comes from planner decisions, not from a second evaluation of conditions or replies.
  const path = plan.decisions.filter(item => definition.steps.some(step => step.id === item.stepId && step.type === item.code)).map(item => item.stepId);
  for (const id of path) {
    const source = visited[visited.length - 1];
    if (source && source !== id) {
      const link = projectedLink(definition, plan, source, id, reply);
      if (link && !links.some(item => item.source === source && item.kind === link.kind && item.index === link.index)) links.push(link);
    }
    if (source !== id) visited.push(id);
  }
  const conditions = plan.decisions.flatMap((decision, index) => {
    const step = definition.steps.find(step => step.id === decision.stepId);
    return decision.code === "CONDITION" && step?.type === "CONDITION" ? [{ stepId: step.id, variable: step.variable,
      value: Object.hasOwn(plan.state.variables, step.variable) ? plan.state.variables[step.variable] : null, target: plan.decisions[index + 1]?.stepId ?? null }] : [];
  });
  const traces = [...(previous?.traces ?? []), { revision, outcome: plan.outcome, stepId: plan.state.stepId, decisions: plan.decisions, commands: plan.commands, conditions }];
  if (messages.length > SIMULATION_LIMITS.messages || commandCount > SIMULATION_LIMITS.commands || traces.length > SIMULATION_LIMITS.events ||
    new TextEncoder().encode(JSON.stringify({ messages, traces })).byteLength > SIMULATION_LIMITS.historyBytes) throw new ChatbotError("SIMULATION_HISTORY_LIMIT");
  const status = plan.outcome === "HANDOFF" ? "HANDOFF" : plan.outcome === "COMPLETED" ? "COMPLETED" : "RUNNING";
  return freeze({ snapshot: previous?.snapshot ?? { runId, definition }, plan, messages, traces, visited, links, status, commandCount,
    notice: plan.outcome === "INVALID_REPLY" ? "Resposta não reconhecida. A etapa não avançou." : plan.outcome === "AMBIGUOUS_REPLY" ? "Resposta ambígua. Selecione uma opção inequívoca." : null });
}

export function startSimulation(source: unknown, runId = globalThis.crypto.randomUUID()): Simulation {
  if (typeof runId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(runId)) throw new ChatbotError("INVALID_SIMULATION_ID");
  const definition = freeze(structuredClone(validateChatbotDefinition(source)));
  const plan = planChatbotExecution({ scope: scopeFor(runId), version: versionFor(runId, definition), state: null, expectedRevision: 0,
    event: { ...eventBase(runId, 1), kind: "START" }, maxSteps: SIMULATION_LIMITS.steps });
  return project(null, runId, definition, plan);
}

export function replyToSimulation(simulation: Simulation, reply: SimulationReply): Simulation {
  if (simulation.status !== "RUNNING") return simulation;
  const prompt = simulation.plan.state.expectedPrompt;
  if (!prompt || reply.promptId !== prompt.id) return freeze({ ...simulation, notice: "Esta resposta pertence a uma etapa anterior e foi ignorada." });
  if (reply.kind === "TEXT" && (!reply.text.trim() || Array.from(reply.text).length > 2000)) return freeze({ ...simulation, notice: "Informe uma resposta com até 2000 caracteres." });
  const { runId, definition } = simulation.snapshot;
  const revision = simulation.plan.state.revision + 1;
  const scope = scopeFor(runId);
  const outboundId = `simulation-only:${runId}:out:${prompt.id}`;
  const base = eventBase(runId, revision);
  const content = reply.kind === "TEXT" ? { kind: reply.kind, text: reply.text } : { kind: reply.kind, optionId: reply.optionId, title: reply.title };
  const event: EngineEvent = { ...base, ...content, reply: { promptId: prompt.id,
    inboundProviderMessageId: `simulation-only:${runId}:in:${revision}`, contextProviderMessageId: outboundId } };
  try {
    const plan = planChatbotExecution({ scope, version: versionFor(runId, definition), state: simulation.plan.state,
      expectedRevision: simulation.plan.state.revision, event, maxSteps: SIMULATION_LIMITS.steps,
      promptDelivery: { scope, promptId: prompt.id, providerMessageId: outboundId } });
    return project(simulation, runId, definition, plan, reply.kind === "TEXT" ? reply.text : reply.title ?? reply.optionId ?? "Opção inválida", reply);
  } catch (error) {
    return freeze({ ...simulation, status: "BLOCKED", notice: error instanceof ChatbotError ? error.code : "SIMULATION_FAILED" });
  }
}

export function stopSimulation(simulation: Simulation): Simulation { return freeze({ ...simulation, status: "STOPPED", notice: "Simulação encerrada localmente." }); }
export function restartSimulation(simulation: Simulation, runId?: string): Simulation { return startSimulation(simulation.snapshot.definition, runId); }
