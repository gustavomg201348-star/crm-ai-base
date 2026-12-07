import assert from "node:assert/strict";
import test from "node:test";
import { normalizeButtonPayload } from "./meta-whatsapp";
import { parseTriggerMutation, templateTriggerOptions } from "./chatbot-trigger-contract";

const template = { wabaId: "synthetic", name: "fixture", language: "pt_BR", metaTemplateId: "synthetic-template",
  components: JSON.stringify([{ type: "BUTTONS", buttons: [{ type: "URL", text: "Site" },
    { type: "QUICK_REPLY", text: "Conferir" }, { type: "QUICK_REPLY", text: "Verificar" }, { type: "QUICK_REPLY", text: "Outra opção" }] }]) };
test("technical identities match the current sender and preserve physical button indices", () => {
  const result = templateTriggerOptions(template);
  assert.deepEqual(result.options.map(item => [item.index, item.payload]), [[1, "CONFERIR"], [2, "VERIFICAR"], [3, "OUTRA_OPCAO"]]);
  result.options.forEach(option => assert.equal(option.payload, normalizeButtonPayload(option.title, option.index)));
  assert.equal(templateTriggerOptions({ ...template, components: JSON.stringify(JSON.parse(template.components), null, 2) }).fingerprint, result.fingerprint);
  assert.notEqual(templateTriggerOptions({ ...template, metaTemplateId: "changed" }).fingerprint, result.fingerprint);
});
test("payload collisions, malformed and unsupported templates fail closed", () => {
  for (const components of ["null", "{}", "[]", "broken", JSON.stringify([{ type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Á" }, { type: "QUICK_REPLY", text: "A" }] }]),
    JSON.stringify([{ type: "BUTTONS", buttons: [{ type: "URL", text: "Link" }] }])]) assert.throws(() => templateTriggerOptions({ ...template, components }));
});
test("mutation parsing snapshots values and rejects missing scope references, overflow and executable fields", () => {
  const valid = { action: "CREATE", requestId: "request", expectedRevision: 0, campaignId: "campaign", flowId: "flow", flowVersionId: "version", buttonIndex: 1, templateFingerprint: "a".repeat(64) };
  assert.deepEqual(parseTriggerMutation(valid), valid);
  for (const patch of [{ enabled: true }, { action: "ACTIVATE" }, { companyId: "foreign" }, { expectedRevision: -1 }, { expectedRevision: 2_147_483_647 }, { flowVersionId: null },
    { campaignId: undefined }, { buttonIndex: 10 }, { templateFingerprint: "fake" }]) assert.throws(() => parseTriggerMutation({ ...valid, ...patch }));
  assert.throws(() => parseTriggerMutation({ action: "ARCHIVE", requestId: "request", expectedRevision: 0 }));
});
