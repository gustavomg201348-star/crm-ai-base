import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalChatbotValue } from "./chatbot-canonical";
import { buildCltQualificationDefinition } from "./chatbot-clt-qualification";
import { projectCltMetaReply } from "./chatbot-clt-reply-adapter";
import { type ChatbotDefinition } from "./chatbot-definition";
import { assessChatbotActivation, planChatbotExecution, type EngineState } from "./chatbot-execution-engine";
import { IsolatedChatbotTurn, type ImmutableChatbotVersion, type OrderedChatbotCommand } from "./chatbot-generic-execution-core";
import { projectChatbotMetaReply } from "./chatbot-meta-reply-projection";
import { chatbotSha256 } from "./chatbot-sha256";
import { createReplySnapshot, replyContentDigest } from "./meta-reply-snapshot";

const scope = { companyId: "c", channelId: "channel", conversationId: "conversation", contactId: "contact", flowId: "flow", flowVersionId: "v1", sessionId: "s1" };
const start = { id: "start", kind: "START", occurredAt: "2026-11-25T12:00:00.000Z" } as const;
const time = "2026-11-25T12:00:02.000Z";
const workflow: ChatbotDefinition = { schemaVersion: 1, entryStepId: "first", steps: [
  { id: "first", type: "TEXT", text: "Primeira", next: "second" },
  { id: "second", type: "TEXT", text: "Segunda", next: "buttons" },
  { id: "buttons", type: "BUTTONS", variable: "answer", text: "Escolha", options: [{ id: "go", title: "Ir", next: "check" }] },
  { id: "check", type: "CONDITION", variable: "answer", branches: [{ equals: "Ir", next: "list" }], otherwise: "end" },
  { id: "list", type: "LIST", text: "Lista", buttonText: "Abrir", options: [
    { id: "capture", title: "Mesmo título", description: "Descrição sintética", next: "competitor" },
    { id: "skip", title: "Mesmo título", next: "end" }
  ] },
  { id: "competitor", type: "INPUT", text: "Digite uma resposta", maxLength: 500, variable: "response", next: "final_one" },
  { id: "final_one", type: "TEXT", text: "Final 1", next: "final_two" },
  { id: "final_two", type: "TEXT", text: "Final 2", next: "handoff" },
  { id: "handoff", type: "HANDOFF", queue: "DEFAULT" },
  { id: "end", type: "END" }
] };
function pin(definition: ChatbotDefinition): ImmutableChatbotVersion {
  return { source: "IMMUTABLE_VERSION", companyId: scope.companyId, flowId: scope.flowId, id: scope.flowVersionId,
    status: "PUBLISHED", definition, fingerprint: chatbotSha256(canonicalChatbotValue(definition)) };
}
const version = pin(workflow);
function begin(candidate = version) {
  return IsolatedChatbotTurn.prepare({ scope, version: candidate, from: { kind: "NEW" }, expectedRevision: 0, inbound: start });
}
function sent(command: OrderedChatbotCommand) {
  return { sequenceId: command.sequenceId, idempotencyKey: command.idempotencyKey, status: "SENT" as const, providerMessageId: "sent-" + command.idempotencyKey };
}
function finish(turn: IsolatedChatbotTurn) {
  for (const command of turn.inspect().commands) turn = turn.record(sent(command));
  return turn;
}
function meta(state: EngineState, id: string, body: string, interactionType: "INTERACTIVE_BUTTON" | "INTERACTIVE_LIST" | "TEXT",
  optionId: string | null, providerMessageId: string, options: { context?: string | null; at?: string; companyId?: string; title?: string } = {}) {
  const messageType = interactionType === "TEXT" ? "text" : "interactive";
  const context = options.context === undefined ? providerMessageId : options.context;
  const snapshot = createReplySnapshot({ ...state.scope, companyId: options.companyId ?? state.scope.companyId,
    providerMessageId: id, contextProviderMessageId: context, senderPhone: "5531999999999",
    metadata: { interactionType, optionId, optionTitle: options.title ?? (optionId ? "Mesmo título" : null),
      optionIdentity: optionId ? "PROVIDER_ID" : options.title ? "TITLE_ONLY" : "NOT_APPLICABLE",
      sourceTimestamp: new Date(options.at ?? time), timestampRaw: null, limitations: [] },
    contentDigest: replyContentDigest({ body, type: messageType }) });
  return { kind: "META_REPLY" as const, body, messageType, snapshot,
    delivery: { scope: state.scope, promptId: state.expectedPrompt!.id, providerMessageId } };
}
function reply(turn: IsolatedChatbotTurn, id: string, body: string, interaction: Parameters<typeof meta>[3],
  optionId: string | null, options?: Parameters<typeof meta>[6]) {
  const { state, promptDelivery } = turn.inspect().committed!;
  const inbound = meta(state, id, body, interaction, optionId, promptDelivery!.providerMessageId, options);
  return IsolatedChatbotTurn.prepare({ scope, version, from: { kind: "TURN", turn }, expectedRevision: state.revision, inbound });
}
const waitingForList = () => finish(reply(finish(begin()), "button", "Ir", "INTERACTIVE_BUTTON", "go"));

test("seven blocks use the planner and preserve command, prompt, receipt and legacy identities", () => {
  let turn = begin();
  const progress = turn.inspect();
  const original = planChatbotExecution({ scope, version, state: null, expectedRevision: 0, event: start });
  assert.equal(progress.sequenceId, begin().inspect().sequenceId);
  assert.deepEqual(progress.commands.map(({ idempotencyKey, payload, prompt }) => ({ idempotencyKey, payload, prompt })), original.commands);
  assert.deepEqual(progress.commands.map(command => command.position), [0, 1, 2]);
  assert.deepEqual(progress.commands.map(command => command.dependsOn), [null, progress.commands[0].idempotencyKey, progress.commands[1].idempotencyKey]);
  assert.deepEqual(progress.commands.map(command => command.lastRequired), [false, false, true]);
  assert.equal(progress.commercialExecutionAllowed, false);
  turn = finish(turn);
  assert.deepEqual(turn.inspect().committed?.state, original.state);

  const list = waitingForList();
  const payload = list.inspect().commands[0].payload;
  assert.equal(payload.type, "LIST");
  assert.equal(payload.options[0].description, "Descrição sintética");
  assert.equal(payload.buttonText, "Abrir");
  const capture = finish(reply(list, "list", "Mesmo título", "INTERACTIVE_LIST", "capture"));
  assert.equal(capture.inspect().commands[0].prompt?.kind, "INPUT");
  assert.deepEqual(Object.keys(capture.inspect().committed!.state.variables), ["answer"]);
  const final = reply(capture, "free", "Não me lembro!", "TEXT", null);
  assert.equal(final.inspect().outcome, "HANDOFF");
  assert.equal(final.inspect().committed, null);
  const done = finish(final).inspect().committed!;
  assert.equal(done.state.variables.response, "Não me lembro!");
  assert.equal(done.state.definitionFingerprint, version.fingerprint);
  assert.deepEqual(done.finalization, { kind: "HANDOFF", authority: "TRANSFER_TO_HUMAN", queue: "DEFAULT", conversation: "KEEP_STATUS" });

  const { state, promptDelivery } = capture.inspect().committed!;
  const inbound = meta(state, "free", "Não me lembro!", "TEXT", null, promptDelivery!.providerMessageId);
  const legacy = IsolatedChatbotTurn.prepare({ scope, version, from: { kind: "LEGACY_COMMITTED", state: JSON.parse(JSON.stringify(state)) },
    expectedRevision: state.revision, inbound });
  assert.deepEqual(legacy.inspect(), final.inspect());
});

test("LIST identity, temporal evidence and scope fail closed", () => {
  const list = waitingForList();
  assert.equal(reply(list, "invalid", "Mesmo título", "INTERACTIVE_LIST", "third").inspect().outcome, "INVALID_REPLY");
  assert.throws(() => reply(list, "missing", "Mesmo título", "INTERACTIVE_LIST", null, { title: "Mesmo título" }), /UNSUPPORTED_CHATBOT_REPLY/);
  assert.throws(() => reply(list, "wrong-type", "Mesmo título", "INTERACTIVE_BUTTON", "capture"), /UNSUPPORTED_CHATBOT_REPLY/);
  assert.throws(() => reply(list, "old", "Mesmo título", "INTERACTIVE_LIST", "capture", { context: "old-prompt" }), /PROMPT_CORRELATION_MISMATCH/);
  assert.throws(() => reply(list, "late", "Mesmo título", "INTERACTIVE_LIST", "capture", { at: start.occurredAt }), /EVENT_OUT_OF_ORDER/);
  assert.throws(() => reply(list, "other", "Mesmo título", "INTERACTIVE_LIST", "capture", { companyId: "foreign" }), /REPLY_SCOPE_MISMATCH/);

  const capture = finish(reply(list, "list", "Mesmo título", "INTERACTIVE_LIST", "capture"));
  const { state, promptDelivery } = capture.inspect().committed!;
  const inbound = meta(state, "free", "Texto livre", "TEXT", null, promptDelivery!.providerMessageId, { context: null });
  assert.throws(() => projectChatbotMetaReply({ ...inbound, version, state }), /PROMPT_CORRELATION_REQUIRED/);
  for (const proof of [{ ...inbound.delivery, deliveredAt: "2026-11-25T12:00:03.000Z" },
    { ...inbound.delivery, deliveredAt: time, scope: { ...scope, contactId: "foreign" } }]) {
    assert.throws(() => projectChatbotMetaReply({ ...inbound, version, state, unquotedInputEvidence: proof }), /PROMPT_CORRELATION_REQUIRED/);
  }
  const result = projectChatbotMetaReply({ ...inbound, version, state, unquotedInputEvidence: { ...inbound.delivery, deliveredAt: time } });
  assert.equal(result.state.variables.response, "Texto livre");
  const end = reply(list, "skip", "Mesmo título", "INTERACTIVE_LIST", "skip");
  assert.equal(end.inspect().committed?.finalization?.kind, "END");
  const invalid = reply(list, "invalid", "Mesmo título", "INTERACTIVE_LIST", "third");
  assert.deepEqual(invalid.inspect().committed?.promptDelivery, list.inspect().committed?.promptDelivery);
  assert.equal(reply(invalid, "retry", "Mesmo título", "INTERACTIVE_LIST", "skip").inspect().outcome, "COMPLETED");
});

test("HANDOFF and END wait for all causal receipts, and failed or unknown prefixes block progression", () => {
  for (const type of ["END", "HANDOFF"] as const) {
    const candidate = pin({ schemaVersion: 1, entryStepId: "first", steps: [
      workflow.steps[0],
      { id: "second", type: "TEXT", text: "Segunda", next: "done" },
      type === "END" ? { id: "done", type } : { id: "done", type, queue: "DEFAULT" }
    ] });
    const turn = begin(candidate);
    const [first, last] = turn.inspect().commands;
    assert.equal(turn.inspect().committed, null);
    assert.throws(() => turn.record(sent(last)), /COMMAND_ORDER_VIOLATION/);
    assert.throws(() => turn.record({ ...sent(first), sequenceId: "other" }), /COMMAND_SEQUENCE_MISMATCH/);
    const partial = turn.record(sent(first));
    assert.equal(partial.record(sent(first)), partial);
    assert.equal(partial.inspect().status, "PARTIAL");
    assert.equal(partial.inspect().committed, null);
    assert.equal(partial.inspect().nextCommand?.idempotencyKey, last.idempotencyKey);
    const done = partial.record(sent(last)).inspect().committed!;
    assert.equal(done.finalization?.kind, type);
    assert.equal(done.finalization?.authority, type === "END" ? "RELEASE_CHATBOT" : "TRANSFER_TO_HUMAN");
    assert.equal(done.finalization?.conversation, "KEEP_STATUS");

    for (const status of ["FAILED", "UNKNOWN"] as const) {
      const blocked = partial.record({ sequenceId: last.sequenceId, idempotencyKey: last.idempotencyKey, status });
      assert.equal(blocked.inspect().status, status);
      assert.equal(blocked.inspect().committed, null);
      assert.equal(blocked.inspect().nextCommand, null);
      assert.deepEqual(blocked.inspect().receipts.map(row => row.status), ["SENT", status]);
      assert.throws(() => blocked.record(sent(last)), /COMMAND_RESULT_CONFLICT/);
      assert.throws(() => IsolatedChatbotTurn.prepare({ scope, version: candidate, expectedRevision: 1,
        from: { kind: "TURN", turn: blocked }, inbound: start }), /PREVIOUS_SEQUENCE_INCOMPLETE/);
      const blockedFirst = turn.record({ sequenceId: first.sequenceId, idempotencyKey: first.idempotencyKey, status });
      assert.throws(() => blockedFirst.record(sent(last)), /COMMAND_SEQUENCE_BLOCKED/);
    }
  }
});

test("pins an immutable version to the scope and commercial activation is unavailable", () => {
  assert.throws(() => begin({ ...version, source: "SIMULATOR" } as unknown as ImmutableChatbotVersion), /IMMUTABLE_VERSION_REQUIRED/);
  assert.throws(() => begin({ ...version, status: "DRAFT" } as unknown as ImmutableChatbotVersion), /IMMUTABLE_VERSION_REQUIRED/);
  assert.throws(() => begin({ ...version, fingerprint: "changed" }), /VERSION_CHANGED/);
  assert.throws(() => begin({ ...version, companyId: "foreign" }), /VERSION_SCOPE_MISMATCH/);
  const allowed = assessChatbotActivation({ scope, correlationScope: scope, correlationStatus: "CONFIRMED",
    explicitBindingVerified: true, inboundValid: true, humanActive: false, existingAiHasAuthority: false, metaWindowOpen: true });
  assert.equal(allowed.allowed, false);
  const finished = finish(begin());
  const duplicate = IsolatedChatbotTurn.prepare({ scope, version, from: { kind: "TURN", turn: finished }, expectedRevision: 1, inbound: start }).inspect();
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(duplicate.commands, []);
  assert.equal(duplicate.committed?.finalization, null);
});

test("CLT matches the legacy planner inputs and complete results for every commercial branch", () => {
  const clt = pin(buildCltQualificationDefinition());
  const paths = [
    [["clt_received", ""], [null, "R$ 8000"]],
    ...["clt_priority_amount", "clt_priority_installment", "clt_priority_term"].map(option => [["clt_received", ""], [null, "Não me lembro!"], [option, ""]]),
    [["clt_not_received", ""], ["clt_specific_amount", ""], [null, "R$ 5000"]],
    [["clt_not_received", ""], ["clt_human_need", ""]],
    [["clt_not_received", ""], ["clt_max_amount", ""]],
    [["clt_human", ""]]
  ] as Array<Array<[string | null, string]>>;
  for (const path of paths) {
    let state = planChatbotExecution({ scope, version: clt, state: null, expectedRevision: 0, event: start }).state;
    for (let index = 0; index < path.length; index++) {
      const [optionId, text] = path[index];
      const id = "clt-" + index;
      const body = optionId ? "Resposta interativa" : text;
      const context = optionId ? "sent-" + index : null;
      const inbound = meta(state, id, body, optionId ? "INTERACTIVE_BUTTON" : "TEXT", optionId, "sent-" + index, { context });
      const reply = { promptId: state.expectedPrompt!.id, inboundProviderMessageId: id, contextProviderMessageId: context };
      const expected = planChatbotExecution({ scope, version: clt, state, expectedRevision: state.revision,
        promptDelivery: inbound.delivery, event: optionId ? { kind: "OPTION", id, occurredAt: time, optionId, title: "Mesmo título", reply } :
          { kind: "TEXT", id, occurredAt: time, text: text === "Não me lembro!" ? "nao lembro" : text, reply } });
      const actual = projectCltMetaReply({ ...inbound, version: clt, state, allowUnquotedText: true });
      assert.deepEqual(actual, expected);
      state = actual.state;
    }
    assert.equal(state.closureReason, "HUMAN_HANDOFF");
  }
});
