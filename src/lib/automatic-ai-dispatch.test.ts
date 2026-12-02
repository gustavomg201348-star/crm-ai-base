import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { prepareAutomaticAiDispatch } from "./automatic-ai-dispatch";
import { shouldAutoReply } from "./ai-attendant.service";

function fixture() {
  const scope = { companyId: "synthetic-company", channelId: "synthetic-channel", conversationId: "synthetic-conversation" };
  const c = { id: scope.conversationId, channelId: scope.channelId, contactId: "synthetic-contact", status: "OPEN",
    aiMode: null as string | null, aiPaused: false, agentId: null as string | null, chatbotSessions: [], openCreditWhatsappMetas: [] };
  const state = { authority: null as null | { id: string; state: string; generation: bigint; ownerUserId: string | null },
    companyMode: "AUTO", sends: 0, transactions: 0, commitFailure: false, inTransaction: false, sqliteReserved: false };
  const channel = { id: scope.channelId, companyId: scope.companyId, phoneNumberId: "synthetic-phone-id", wabaId: null };
  const tx = { $queryRaw: async () => [], $executeRaw: async () => { state.sqliteReserved = true; return 1; },
    conversation: { findFirst: async () => ({ ...c }) },
    conversationAuthority: { findFirst: async () => state.authority ? { ...state.authority } : null },
    company: { findUnique: async () => ({ aiMode: state.companyMode }) },
    contact: { findFirst: async () => ({ phone: "5500000000000" }) }, channel: { findFirst: async () => channel,
      findMany: async () => [channel] },
    campaignRecipient: { findFirst: async () => null } };
  const db = { ...tx, $transaction: async (work: (input: typeof tx) => Promise<unknown>) => {
    state.transactions++; state.inTransaction = true;
    try { const value = await work(tx); if (state.commitFailure) throw new Error("SYNTHETIC_COMMIT_FAILURE"); return value; }
    finally { state.inTransaction = false; }
  } } as unknown as PrismaClient;
  return { c, state, scope, db, channel, prepare: () => prepareAutomaticAiDispatch({ db, provider: "postgresql" }, scope),
    input: { channel, policy: shouldAutoReply, send: () => { assert(state.inTransaction); state.sends++; return Promise.resolve("synthetic-result"); } } };
}

test("legacy AUTO assignment alone is not human authority; valid dispatch starts under the lock", async () => {
  const f = fixture(); f.c.agentId = "synthetic-agent";
  assert.deepEqual(await (await f.prepare()).dispatch(f.input), { value: "synthetic-result" }); assert.equal(f.state.sends, 1);
});

test("all four modes preserve conversation overrides and HYBRID eligibility", async () => {
  for (const mode of ["OFF", "COPILOT", "AUTO", "HYBRID"]) {
    const f = fixture(); f.state.companyMode = mode;
    const result = await (await f.prepare()).dispatch(f.input);
    assert.equal(result !== null, mode === "AUTO" || mode === "HYBRID");
  }
  const f = fixture(); f.state.companyMode = "OFF"; f.c.aiMode = "AUTO";
  assert(await (await f.prepare()).dispatch(f.input));
});

test("one prepared dispatch cannot be invoked twice, including after ambiguous failure", async () => {
  const f = fixture(), prepared = await f.prepare(); f.state.commitFailure = true;
  await assert.rejects(prepared.dispatch(f.input));
  assert.equal(await prepared.dispatch(f.input), null);
  assert.equal(f.state.sends, 1); assert.equal(f.state.transactions, 1);
});

test("SQLite reserves its writer before checking the policy or initiating transport", async () => {
  const f = fixture();
  const prepared = await prepareAutomaticAiDispatch({ db: f.db, provider: "sqlite" }, f.scope);
  assert(await prepared.dispatch({ ...f.input, policy: input => { assert(f.state.sqliteReserved); return shouldAutoReply(input); } }));
  assert(f.state.sqliteReserved); assert.equal(f.state.sends, 1);
});

for (const state of ["HUMAN", "CHATBOT", "CLOSED"]) test(`${state} authority denies automatic dispatch`, async () => {
  const f = fixture(); const prepared = await f.prepare();
  f.state.authority = { id: "synthetic-authority", state, generation: BigInt(1), ownerUserId: state === "HUMAN" ? "synthetic-agent" : null };
  assert.equal(await prepared.dispatch(f.input), null); assert.equal(f.state.sends, 0);
});

for (const mode of ["OFF", "COPILOT", "HYBRID"]) test(`effective ${mode} policy is reevaluated at dispatch`, async () => {
  const f = fixture(); const prepared = await f.prepare(); f.state.companyMode = mode; f.c.agentId = "synthetic-agent";
  assert.equal(await prepared.dispatch(f.input), null); assert.equal(f.state.sends, 0);
});

test("pause, terminal conversation, channel mismatch and validator denial fail closed", async t => {
  for (const kind of ["pause", "terminal", "channel", "validator"]) await t.test(kind, async () => {
    const f = fixture(); const prepared = await f.prepare();
    if (kind === "pause") f.c.aiPaused = true;
    if (kind === "terminal") f.c.status = "RESOLVED";
    const input = { ...f.input, ...(kind === "channel" ? { channel: { ...f.channel, id: "other-channel" } } : {}),
      ...(kind === "validator" ? { validate: async () => false } : {}) };
    assert.equal(await prepared.dispatch(input), null); assert.equal(f.state.sends, 0);
  });
});

test("authority generation prevents handoff/return ABA from reviving the prepared reply", async () => {
  const f = fixture(); f.state.authority = { id: "a", state: "AI", generation: BigInt(1), ownerUserId: null };
  const prepared = await f.prepare(); f.state.authority.generation = BigInt(3);
  assert.equal(await prepared.dispatch(f.input), null); assert.equal(f.state.sends, 0);
});

test("authorization failure does not dispatch; transport and ambiguous commit failures never retry", async t => {
  await t.test("authorization", async () => {
    const f = fixture(); await assert.rejects((await f.prepare()).dispatch({ ...f.input, validate: async () => { throw Error("synthetic"); } }));
    assert.equal(f.state.sends, 0); assert.equal(f.state.transactions, 1);
  });
  for (const commitFailure of [false, true]) await t.test(commitFailure ? "ambiguous commit" : "transport rejection", async () => {
    const f = fixture(); f.state.commitFailure = commitFailure;
    await assert.rejects((await f.prepare()).dispatch({ ...f.input, send: () => { f.state.sends++; return Promise.reject(Error("synthetic")); } }));
    assert.equal(f.state.sends, 1); assert.equal(f.state.transactions, 1);
  });
});
