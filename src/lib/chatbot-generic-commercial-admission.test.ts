import assert from "node:assert/strict";
import { test } from "node:test";
import type { Prisma } from "@prisma/client";
import { prepareCommercialTemplateEvidence, resolveCommercialChatbotAdmission } from "./chatbot-generic-commercial-admission";
import { templateTriggerOptions } from "./chatbot-trigger-contract";
import { createReplySnapshot, replyContentDigest } from "./meta-reply-snapshot";

const template = { wabaId: "waba", name: "offer", language: "pt_BR", metaTemplateId: "meta_template",
  components: JSON.stringify([{ type: "BUTTONS", buttons: [
    { type: "QUICK_REPLY", text: "Conferir" }, { type: "URL", text: "Site", url: "https://synthetic.invalid" },
    { type: "QUICK_REPLY", text: "Verificar" }
  ] }]) };
const input = { campaignId: "campaign", campaignRecipientId: "recipient", channelId: "channel", template };

test("technical snapshot keeps original button indices and the 07B configuration fingerprint", () => {
  const standard = prepareCommercialTemplateEvidence(input);
  assert.equal(JSON.parse(standard.snapshot).templateFingerprint, templateTriggerOptions(template).fingerprint);
  assert.deepEqual(JSON.parse(standard.snapshot).buttons, [{ index: 0, payload: "CONFERIR" }, { index: 2, payload: "VERIFICAR" }]);
  assert.equal(JSON.parse(standard.snapshot).campaignRecipientId, "recipient");
  const overridden = prepareCommercialTemplateEvidence({ ...input, buttonPayloads: ["actual_offer", "", "actual_verify"] });
  assert.notEqual(overridden.fingerprint, standard.fingerprint);
  assert.deepEqual(JSON.parse(overridden.snapshot).buttons, [{ index: 0, payload: "actual_offer" }, { index: 2, payload: "actual_verify" }]);
  assert.throws(() => prepareCommercialTemplateEvidence({ ...input, buttonPayloads: ["duplicate", "", "duplicate"] }), /AMBIGUOUS_TRIGGER/);
});

test("the default gate leaves authenticated clicks untouched before any binding or authority work", async () => {
  const evidence = createReplySnapshot({ companyId: "company", channelId: "channel", conversationId: "conversation", contactId: "contact",
    providerMessageId: "synthetic-inbound", contextProviderMessageId: "synthetic-original", senderPhone: "5500000000000",
    contentDigest: replyContentDigest({ body: "Conferir", type: "button" }),
    metadata: { interactionType: "TEMPLATE_BUTTON", optionIdentity: "PROVIDER_ID", optionId: "CONFERIR", optionTitle: "Conferir",
      sourceTimestamp: new Date(), timestampRaw: null, limitations: [] } });
  const tx = new Proxy({ company: { findUnique: async () => ({ cltChatbotEnabled: true, genericChatbotCommercialEnabled: false }) } }, {
    get(target, key) {
      if (key !== "company") throw new Error("Unexpected database access: " + String(key));
      return target.company;
    }
  }) as unknown as Prisma.TransactionClient;
  assert.deepEqual(await resolveCommercialChatbotAdmission(tx, { correlationId: "correlation", now: new Date(), message: {
    id: "message", conversationId: "conversation", providerMessageId: "synthetic-inbound",
    metaReplySnapshot: evidence, metaReplyConflictSnapshot: null
  } }), { outcome: "IGNORED" });
});
