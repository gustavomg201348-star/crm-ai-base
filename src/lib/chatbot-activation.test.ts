import assert from "node:assert/strict";
import { test } from "node:test";
import { activationFingerprint, nextActivationEpoch, nextActivationRevision, parseActivationMutation } from "./chatbot-activation-contract";

const input = { scope: "GENERAL", enabled: true, confirmed: true, expectedRevision: 0, requestId: "test-1" };
test("strict contract takes no actor or company from untrusted payload", () => {
  for (const extra of [{ companyId: "other" }, { actorUserId: "other" }, { enabled: "true" },
    { confirmed: false }, { expectedRevision: -1 }, { expectedRevision: 0.5 }, { expectedRevision: Infinity },
    { expectedRevision: 2147483648 }, { scope: "OTHER" }, { targetId: "other" }])
    assert.throws(() => parseActivationMutation({ ...input, ...extra }));
  assert.doesNotThrow(() => activationFingerprint(parseActivationMutation(input)));
  assert.equal(parseActivationMutation({ ...input, enabled: false, confirmed: false }).enabled, false);
});
test("all counter boundaries are checked before incrementing", () => {
  assert.equal(nextActivationRevision(2147483646), 2147483647);
  for (const value of [-1, 0.5, Infinity, 2147483647, Number.MAX_SAFE_INTEGER])
    assert.throws(() => nextActivationRevision(value));
  assert.equal(nextActivationEpoch(BigInt("9223372036854775806")), BigInt("9223372036854775807"));
  assert.throws(() => nextActivationEpoch(BigInt(-1)));
  assert.throws(() => nextActivationEpoch(BigInt("9223372036854775807")));
});
