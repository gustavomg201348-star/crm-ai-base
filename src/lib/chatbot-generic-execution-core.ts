import { canonicalChatbotValue } from "./chatbot-canonical";
import { ChatbotError, validateChatbotDefinition } from "./chatbot-definition";
import { planChatbotExecution, type EngineEvent, type EnginePlan, type EngineScope, type EngineState, type PromptDelivery } from "./chatbot-execution-engine";
import { projectChatbotMetaReply, type MetaProjectionInput, type UnquotedInputEvidence } from "./chatbot-meta-reply-projection";
import { chatbotSha256 } from "./chatbot-sha256";

export type ImmutableChatbotVersion = Readonly<{
  source: "IMMUTABLE_VERSION";
  companyId: string;
  flowId: string;
  id: string;
  status: "PUBLISHED";
  definition: unknown;
  fingerprint: string;
}>;

type PlannerCommand = EnginePlan["commands"][number];
export type OrderedChatbotCommand = PlannerCommand & {
  sequenceId: string;
  position: number;
  dependsOn: string | null;
  lastRequired: boolean;
};
export type CommandResult = { sequenceId: string; idempotencyKey: string } & (
  | { status: "SENT"; providerMessageId: string }
  | { status: "FAILED" | "UNKNOWN" }
);
export type Finalization =
  | { kind: "HANDOFF"; authority: "TRANSFER_TO_HUMAN"; queue: "DEFAULT"; conversation: "KEEP_STATUS" }
  | { kind: "END"; authority: "RELEASE_CHATBOT"; conversation: "KEEP_STATUS" };

type Continuation = { kind: "NEW" } | { kind: "LEGACY_COMMITTED"; state: EngineState } |
  { kind: "TURN"; turn: IsolatedChatbotTurn };
export type TurnInput = {
  scope: EngineScope;
  version: ImmutableChatbotVersion;
  from: Continuation;
  expectedRevision: number;
  inbound: Extract<EngineEvent, { kind: "START" }> |
    ({ kind: "META_REPLY"; unquotedInputEvidence?: UnquotedInputEvidence } & Omit<MetaProjectionInput, "version" | "state">);
};

export type IsolatedChatbotProgress = {
  commercialExecutionAllowed: false;
  sequenceId: string;
  outcome: EnginePlan["outcome"];
  duplicate: boolean;
  status: "PENDING" | "PARTIAL" | "COMPLETE" | "FAILED" | "UNKNOWN";
  commands: OrderedChatbotCommand[];
  receipts: CommandResult[];
  nextCommand: OrderedChatbotCommand | null;
  committed: { state: EngineState; promptDelivery: PromptDelivery | null; finalization: Finalization | null } | null;
};

function scopeParts(scope: EngineScope) {
  return [scope.companyId, scope.channelId, scope.conversationId, scope.contactId, scope.flowId, scope.flowVersionId, scope.sessionId];
}

function samePrompt(a: PromptDelivery, b: PromptDelivery) {
  const expectedScope = scopeParts(b.scope);
  return a.promptId === b.promptId && a.providerMessageId === b.providerMessageId &&
    scopeParts(a.scope).every((id, index) => id === expectedScope[index]);
}

function pinnedVersion(version: ImmutableChatbotVersion) {
  if (version.source !== "IMMUTABLE_VERSION" || version.status !== "PUBLISHED") throw new ChatbotError("IMMUTABLE_VERSION_REQUIRED");
  canonicalChatbotValue(version.definition);
  const definition = validateChatbotDefinition(version.definition);
  if (chatbotSha256(canonicalChatbotValue(definition)) !== version.fingerprint) {
    throw new ChatbotError("VERSION_CHANGED");
  }
  return { ...version, definition };
}

function finalizationOf(plan: EnginePlan): Finalization | null {
  if (plan.duplicate) return null;
  if (plan.handoff) return { kind: "HANDOFF", authority: "TRANSFER_TO_HUMAN", queue: plan.handoff.queue, conversation: "KEEP_STATUS" };
  if (plan.outcome === "COMPLETED") return { kind: "END", authority: "RELEASE_CHATBOT", conversation: "KEEP_STATUS" };
  return null;
}

export type IsolatedChatbotTurn = {
  inspect(): IsolatedChatbotProgress;
  record(result: CommandResult): IsolatedChatbotTurn;
};

// Detached orchestration. No transport, persistence, worker or shared authority is available here.
function prepare(input: TurnInput, stage?: (pending: EngineState) => void): IsolatedChatbotTurn {
  const { scope, from, inbound, expectedRevision } = input;
  const version = pinnedVersion(input.version);
  const previous = from.kind === "TURN" ? from.turn.inspect().committed : null;
  if (from.kind === "TURN" && !previous) throw new ChatbotError("PREVIOUS_SEQUENCE_INCOMPLETE");
  const state = from.kind === "LEGACY_COMMITTED" ? from.state : previous?.state ?? null;
  const previousDelivery = previous?.promptDelivery ?? null;

  let plan: EnginePlan;
  if (inbound.kind === "START") {
    plan = planChatbotExecution({ scope, version, state, expectedRevision, event: inbound });
  } else {
    if (!state) throw new ChatbotError("PROMPT_CORRELATION_REQUIRED");
    const stateScope = scopeParts(state.scope);
    if (scopeParts(scope).some((id, index) => id !== stateScope[index])) {
      throw new ChatbotError("STATE_SCOPE_MISMATCH");
    }
    if (previousDelivery && !samePrompt(previousDelivery, inbound.delivery)) {
      throw new ChatbotError("PROMPT_CORRELATION_MISMATCH");
    }
    plan = projectChatbotMetaReply({ ...inbound, version, state }, expectedRevision);
  }
  const sequenceId = chatbotSha256(canonicalChatbotValue([
    "chatbot-command-sequence-v1", scopeParts(scope), plan.state.definitionFingerprint, plan.state.revision,
    plan.duplicate, plan.state.receipts.at(-1) ?? null, plan.commands.map(command => command.idempotencyKey)
  ]));
  const commands = plan.commands.map((command, position) => ({
    ...command, sequenceId, position, dependsOn: plan.commands[position - 1]?.idempotencyKey ?? null,
    lastRequired: position === plan.commands.length - 1
  }));
  const delivery = inbound.kind === "META_REPLY" ? inbound.delivery : previousDelivery;
  stage?.(structuredClone(plan.state));
  return createTurn(plan, sequenceId, commands, [], structuredClone(delivery));
}

export const IsolatedChatbotTurn = { prepare };

function createTurn(plan: EnginePlan, sequenceId: string, commands: OrderedChatbotCommand[],
  receipts: CommandResult[], previousDelivery: PromptDelivery | null): IsolatedChatbotTurn {
  const turn: IsolatedChatbotTurn = {
    inspect(): IsolatedChatbotProgress {
      const last = receipts.at(-1);
      const blocked = last?.status === "FAILED" || last?.status === "UNKNOWN";
      const complete = !blocked && receipts.length === commands.length;
      const status = blocked ? last.status : complete ? "COMPLETE" : last ? "PARTIAL" : "PENDING";
      const command = last && commands[receipts.length - 1];
      const promptDelivery = last?.status === "SENT" && command && command.prompt
        ? { scope: plan.state.scope, promptId: command.prompt.id, providerMessageId: last.providerMessageId }
        : previousDelivery?.promptId === plan.state.expectedPrompt?.id ? previousDelivery : null;
      return structuredClone({
        commercialExecutionAllowed: false, sequenceId: sequenceId, outcome: plan.outcome, duplicate: plan.duplicate,
        status, commands: commands, receipts: receipts,
        nextCommand: blocked || complete ? null : commands[receipts.length],
        committed: complete ? { state: plan.state, promptDelivery, finalization: finalizationOf(plan) } : null
      });
    },

    record(result: CommandResult): IsolatedChatbotTurn {
      if (result.sequenceId !== sequenceId) throw new ChatbotError("COMMAND_SEQUENCE_MISMATCH");
      const status = result.status;
      if (status !== "SENT" && status !== "FAILED" && status !== "UNKNOWN") throw new ChatbotError("INVALID_COMMAND_RESULT");
      if (status === "SENT" && (typeof result.providerMessageId !== "string" || !result.providerMessageId.trim() ||
          result.providerMessageId.length > 2048)) throw new ChatbotError("INVALID_COMMAND_RESULT");
      const receipt: CommandResult = status === "SENT"
        ? { sequenceId: result.sequenceId, idempotencyKey: result.idempotencyKey, status, providerMessageId: result.providerMessageId }
        : { sequenceId: result.sequenceId, idempotencyKey: result.idempotencyKey, status };
      const existing = receipts.find(value => value.idempotencyKey === result.idempotencyKey);
      if (existing) {
        if (canonicalChatbotValue(existing) !== canonicalChatbotValue(receipt)) throw new ChatbotError("COMMAND_RESULT_CONFLICT");
        return turn;
      }
      const last = receipts.at(-1);
      if (last && last.status !== "SENT") throw new ChatbotError("COMMAND_SEQUENCE_BLOCKED");
      const next = commands[receipts.length];
      if (!next || next.idempotencyKey !== result.idempotencyKey) throw new ChatbotError("COMMAND_ORDER_VIOLATION");
      return createTurn(plan, sequenceId, commands, [...receipts, receipt], previousDelivery);
    }
  };
  return turn;
}
