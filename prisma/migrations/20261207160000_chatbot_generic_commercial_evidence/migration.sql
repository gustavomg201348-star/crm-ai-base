BEGIN;

ALTER TABLE "Company"
  ADD COLUMN "genericChatbotCommercialEnabled" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN "genericChatbotCommercialAuthorizedAt" TIMESTAMP(3),
  ADD COLUMN "genericChatbotCommercialAuthorizedByUserId" TEXT,
  ADD CONSTRAINT "GenericCommercial_company_authorizer_fkey"
    FOREIGN KEY ("id", "genericChatbotCommercialAuthorizedByUserId")
    REFERENCES "User" ("companyId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "GenericCommercial_company_authorization_check" CHECK (
    ("genericChatbotCommercialAuthorizedAt" IS NULL) = ("genericChatbotCommercialAuthorizedByUserId" IS NULL)
    AND (NOT "genericChatbotCommercialEnabled" OR "genericChatbotCommercialAuthorizedAt" IS NOT NULL)
  );
CREATE INDEX "GenericCommercial_company_authorizer_idx" ON "Company" ("id", "genericChatbotCommercialAuthorizedByUserId");

CREATE UNIQUE INDEX "GenericCommercial_inbound_scope_key" ON "ConversationInboundEvent"
  ("companyId", "channelId", "conversationId", "contactId", "id");
CREATE UNIQUE INDEX "GenericCommercial_binding_event_scope_key" ON "ChatbotTriggerBindingEvent"
  ("companyId", "channelId", "campaignId", "flowId", "flowVersionId", "id");

ALTER TABLE "Message"
  ADD COLUMN "genericTemplateCompanyId" TEXT,
  ADD COLUMN "genericTemplateChannelId" TEXT,
  ADD COLUMN "genericTemplateWabaId" TEXT,
  ADD COLUMN "genericTemplateOperationId" TEXT,
  ADD COLUMN "genericTemplateFingerprint" TEXT,
  ADD COLUMN "genericTemplateSnapshot" TEXT,
  ADD CONSTRAINT "GenericCommercial_template_operation_fkey"
    FOREIGN KEY ("genericTemplateCompanyId", "genericTemplateChannelId", "conversationId", "genericTemplateOperationId")
    REFERENCES "OutboundOperation" ("companyId", "channelId", "conversationId", "id")
    ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "GenericCommercial_template_check" CHECK (
    (num_nonnulls("genericTemplateCompanyId", "genericTemplateChannelId", "genericTemplateWabaId",
      "genericTemplateOperationId", "genericTemplateFingerprint", "genericTemplateSnapshot") = 0)
    OR (num_nonnulls("genericTemplateCompanyId", "genericTemplateChannelId", "genericTemplateWabaId",
      "genericTemplateOperationId", "genericTemplateFingerprint", "genericTemplateSnapshot") = 6
      AND direction = 'outbound' AND type = 'template' AND "templateName" IS NOT NULL AND "templateLanguage" IS NOT NULL
      AND "providerMessageId" IS NOT NULL AND "genericTemplateFingerprint" ~ '^[0-9a-f]{64}$'
      AND octet_length("genericTemplateSnapshot") BETWEEN 2 AND 16384)
  );
CREATE UNIQUE INDEX "GenericCommercial_template_operation_key" ON "Message" ("genericTemplateOperationId");

ALTER TABLE "ChatbotSession"
  ADD COLUMN "commercialBindingEventId" TEXT,
  ADD COLUMN "commercialInboundEventId" TEXT,
  ADD COLUMN "commercialAuthorizedAt" TIMESTAMP(3),
  ADD CONSTRAINT "GenericCommercial_session_binding_fkey"
    FOREIGN KEY ("companyId", "channelId", "campaignId", "flowId", "flowVersionId", "commercialBindingEventId")
    REFERENCES "ChatbotTriggerBindingEvent" ("companyId", "channelId", "campaignId", "flowId", "flowVersionId", "id")
    ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "GenericCommercial_session_inbound_fkey"
    FOREIGN KEY ("companyId", "channelId", "conversationId", "contactId", "commercialInboundEventId")
    REFERENCES "ConversationInboundEvent" ("companyId", "channelId", "conversationId", "contactId", "id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
CREATE INDEX "GenericCommercial_runtime_scan_idx" ON "ChatbotSession" ("runtimeAdapter", status, "expiresAt");
CREATE UNIQUE INDEX "GenericCommercial_admission_once_key" ON "ChatbotSession" ("commercialInboundEventId");
CREATE INDEX "GenericCommercial_session_binding_idx" ON "ChatbotSession"
  ("companyId", "channelId", "campaignId", "flowId", "flowVersionId", "commercialBindingEventId");

ALTER TABLE "ChatbotSession" DROP CONSTRAINT "chatbot_session_adapter_check";
ALTER TABLE "ChatbotSession" ADD CONSTRAINT "chatbot_session_adapter_check" CHECK (
  (("runtimeAdapter" IS NULL AND "semanticRevision" IS NULL
    OR ("runtimeAdapter" IS NOT NULL AND "runtimeAdapter" = 'GENERIC_ISOLATED_V1'
      AND "semanticRevision" IS NOT NULL AND "semanticRevision" >= 0
      AND "runtimeActorId" IS NULL AND "campaignId" IS NULL AND "campaignRecipientId" IS NULL))
    AND num_nonnulls("commercialBindingEventId", "commercialInboundEventId", "commercialAuthorizedAt") = 0)
  OR ("runtimeAdapter" IS NOT NULL AND "runtimeAdapter" = 'GENERIC_COMMERCIAL_V1'
    AND "semanticRevision" IS NOT NULL AND "semanticRevision" BETWEEN 0 AND 100
    AND "runtimeActorId" IS NULL AND "campaignId" IS NOT NULL AND "campaignRecipientId" IS NOT NULL
    AND num_nonnulls("commercialBindingEventId", "commercialInboundEventId", "commercialAuthorizedAt") = 3)
);

CREATE FUNCTION qevora_generic_commercial_company_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."genericChatbotCommercialEnabled" AND
    (TG_OP = 'INSERT' OR NOT OLD."genericChatbotCommercialEnabled"
      OR NEW."genericChatbotCommercialAuthorizedAt" IS DISTINCT FROM OLD."genericChatbotCommercialAuthorizedAt"
      OR NEW."genericChatbotCommercialAuthorizedByUserId" IS DISTINCT FROM OLD."genericChatbotCommercialAuthorizedByUserId")
  THEN
    IF NEW."genericChatbotCommercialAuthorizedAt" > (clock_timestamp() AT TIME ZONE 'UTC')
       OR (TG_OP = 'UPDATE' AND OLD."genericChatbotCommercialAuthorizedAt" IS NOT NULL
         AND NEW."genericChatbotCommercialAuthorizedAt" <= OLD."genericChatbotCommercialAuthorizedAt")
       OR NOT EXISTS (SELECT 1 FROM "User" u WHERE u."companyId" = NEW.id
         AND u.id = NEW."genericChatbotCommercialAuthorizedByUserId" AND u.role = 'ADMIN')
    THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_INVALID_AUTHORIZATION'; END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."genericChatbotCommercialAuthorizedAt" IS NOT NULL
    AND (NEW."genericChatbotCommercialAuthorizedAt" IS NULL
      OR NEW."genericChatbotCommercialAuthorizedAt" < OLD."genericChatbotCommercialAuthorizedAt")
  THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_AUTHORIZATION_EPOCH'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generic_commercial_company_guard BEFORE INSERT OR UPDATE OF
  "genericChatbotCommercialEnabled", "genericChatbotCommercialAuthorizedAt", "genericChatbotCommercialAuthorizedByUserId"
  ON "Company" FOR EACH ROW EXECUTE FUNCTION qevora_generic_commercial_company_guard();

CREATE FUNCTION qevora_generic_commercial_template_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(NEW."genericTemplateCompanyId", NEW."genericTemplateChannelId", NEW."genericTemplateWabaId",
    NEW."genericTemplateOperationId", NEW."genericTemplateFingerprint", NEW."genericTemplateSnapshot") IS DISTINCT FROM
    ROW(OLD."genericTemplateCompanyId", OLD."genericTemplateChannelId", OLD."genericTemplateWabaId",
    OLD."genericTemplateOperationId", OLD."genericTemplateFingerprint", OLD."genericTemplateSnapshot")
  THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_TEMPLATE_IMMUTABLE'; END IF;
  IF TG_OP = 'UPDATE' AND OLD."genericTemplateOperationId" IS NOT NULL
    AND ROW(NEW.id, NEW."conversationId", NEW.direction, NEW.type, NEW."templateName", NEW."templateLanguage", NEW."providerMessageId", NEW."createdAt")
    IS DISTINCT FROM ROW(OLD.id, OLD."conversationId", OLD.direction, OLD.type, OLD."templateName", OLD."templateLanguage", OLD."providerMessageId", OLD."createdAt")
  THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_TEMPLATE_IMMUTABLE'; END IF;
  IF TG_OP = 'INSERT' AND NEW."genericTemplateOperationId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "OutboundOperation" o JOIN "Channel" c ON c.id=o."channelId" AND c."companyId"=o."companyId"
    WHERE o.id=NEW."genericTemplateOperationId" AND o."companyId"=NEW."genericTemplateCompanyId"
      AND o."channelId"=NEW."genericTemplateChannelId" AND o."conversationId"=NEW."conversationId"
      AND o.origin='CAMPAIGN' AND o.status='SENT' AND o."providerMessageId"=NEW."providerMessageId"
      AND o.payload::jsonb #>> '{content,genericTemplateSnapshot}' = NEW."genericTemplateSnapshot"
      AND o.payload::jsonb #>> '{content,genericTemplateFingerprint}' = NEW."genericTemplateFingerprint"
      AND c.provider='meta' AND c."wabaId"=NEW."genericTemplateWabaId"
  ) THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_TEMPLATE_OPERATION_REQUIRED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generic_commercial_template_guard BEFORE INSERT OR UPDATE ON "Message"
  FOR EACH ROW EXECUTE FUNCTION qevora_generic_commercial_template_guard();

-- Keep the legacy/sandbox guard in place and extend it only for the new discriminator.
CREATE OR REPLACE FUNCTION qevora_generic_session_sandbox_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."runtimeAdapter" = 'GENERIC_ISOLATED_V1' AND NOT EXISTS (
    SELECT 1 FROM "Channel" c WHERE c.id = NEW."channelId" AND c."companyId" = NEW."companyId" AND c.provider = 'sandbox'
  ) THEN RAISE EXCEPTION 'GENERIC_SESSION_SANDBOX_REQUIRED'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."runtimeAdapter" IS DISTINCT FROM OLD."runtimeAdapter" OR
      (OLD."runtimeAdapter" IS NOT NULL AND ROW(NEW."id",NEW."companyId",NEW."channelId",NEW."conversationId",NEW."contactId",NEW."flowId",NEW."flowVersionId")
        IS DISTINCT FROM ROW(OLD."id",OLD."companyId",OLD."channelId",OLD."conversationId",OLD."contactId",OLD."flowId",OLD."flowVersionId"))
    THEN RAISE EXCEPTION 'GENERIC_SESSION_BINDING_IMMUTABLE'; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION qevora_generic_commercial_session_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."runtimeAdapter"='GENERIC_COMMERCIAL_V1' AND ROW(NEW."campaignId",NEW."campaignRecipientId",
      NEW."commercialBindingEventId",NEW."commercialInboundEventId",NEW."commercialAuthorizedAt")
      IS DISTINCT FROM ROW(OLD."campaignId",OLD."campaignRecipientId",
      OLD."commercialBindingEventId",OLD."commercialInboundEventId",OLD."commercialAuthorizedAt")
    THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_ADMISSION_IMMUTABLE'; END IF;
    RETURN NEW;
  END IF;
  IF NEW."runtimeAdapter" IS DISTINCT FROM 'GENERIC_COMMERCIAL_V1' THEN RETURN NEW; END IF;
  PERFORM 1 FROM "Company" p WHERE p.id=NEW."companyId" AND p."cltChatbotEnabled"
    AND p."genericChatbotCommercialEnabled" AND p."genericChatbotCommercialAuthorizedAt"=NEW."commercialAuthorizedAt" FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_GATE_CLOSED'; END IF;
  PERFORM 1 FROM "Channel" c WHERE c.id=NEW."channelId" AND c."companyId"=NEW."companyId"
    AND c.provider='meta' AND c.type='whatsapp' AND c.status IN ('ACTIVE','CONNECTED') FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_CHANNEL_REQUIRED'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "ConversationInboundEvent" e
    JOIN "ChatbotReplyCorrelation" r ON r."inboundMessageId"=e."messageId" AND r."companyId"=e."companyId"
      AND r."channelId"=e."channelId" AND r."conversationId"=e."conversationId" AND r."contactId"=e."contactId"
    JOIN "Message" m ON m.id=r."sourceMessageId" AND m."conversationId"=r."conversationId"
    JOIN "ChatbotTriggerBindingEvent" b ON b.id=NEW."commercialBindingEventId" AND b."companyId"=e."companyId"
    JOIN "ChatbotTriggerBinding" t ON t.id=b."bindingId" AND t."companyId"=b."companyId"
      AND t."revision"=b."nextRevision" AND t.state='CONFIGURED'
    JOIN "ChatbotFlowVersion" v ON v.id=NEW."flowVersionId" AND v."companyId"=NEW."companyId" AND v."flowId"=NEW."flowId"
    WHERE e.id=NEW."commercialInboundEventId" AND e."companyId"=NEW."companyId" AND e."channelId"=NEW."channelId"
      AND e."conversationId"=NEW."conversationId" AND e."contactId"=NEW."contactId"
      AND e."provenanceKind"='META_WEBHOOK_HMAC_SHA256_VERIFIED' AND e."provenanceVersion"=1
      AND r.status='CONFIRMED' AND r."interactionType"='TEMPLATE_BUTTON' AND r."optionIdentity"='PROVIDER_ID'
      AND r."campaignId"=NEW."campaignId" AND r."campaignRecipientId"=NEW."campaignRecipientId"
      AND r."optionId"=t."optionPayload" AND m."genericTemplateSnapshot"::jsonb ->> 'templateFingerprint' = t."templateFingerprint"
      AND m."genericTemplateCompanyId"=NEW."companyId" AND m."createdAt">NEW."commercialAuthorizedAt"
      AND m."genericTemplateChannelId"=t."channelId" AND m."genericTemplateWabaId"=t."wabaId"
      AND m."templateName"=t."templateName" AND m."templateLanguage"=t."templateLanguage"
      AND v.status='PUBLISHED' AND v."publishedAt" IS NOT NULL
  ) THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_AUTHENTICATED_ADMISSION_REQUIRED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generic_commercial_session_guard BEFORE INSERT OR UPDATE ON "ChatbotSession"
  FOR EACH ROW EXECUTE FUNCTION qevora_generic_commercial_session_guard();

ALTER TABLE "OutboundOperation" DROP CONSTRAINT "outbound_origin_check";
ALTER TABLE "OutboundOperation" ADD CONSTRAINT "outbound_origin_check" CHECK (
  ("origin" IN ('HUMAN','AI','CAMPAIGN','CHATBOT')
    AND (("origin" IN ('AI','CHATBOT')) = ("actorUserId" IS NULL)))
  OR ("origin" IN ('CHATBOT_GENERIC','CHATBOT_GENERIC_COMMERCIAL') AND "actorUserId" IS NULL)
);
CREATE OR REPLACE FUNCTION qevora_authority_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Pin the sandbox provider before creating bindings; a concurrent provider UPDATE must wait.
  IF TG_TABLE_NAME = 'ChatbotSession' THEN
    IF NEW."runtimeAdapter" = 'GENERIC_ISOLATED_V1' THEN
      PERFORM 1 FROM "Channel" WHERE id=NEW."channelId" AND "companyId"=NEW."companyId" AND provider='sandbox' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'GENERIC_SESSION_SANDBOX_REQUIRED'; END IF;
    END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'OutboundOperation' THEN
    IF NEW.origin = 'CHATBOT_GENERIC_COMMERCIAL' THEN
      PERFORM 1 FROM "Channel" c WHERE c.id=NEW."channelId" AND c."companyId"=NEW."companyId"
        AND c.provider='meta' AND c.type='whatsapp' FOR SHARE;
      IF NOT FOUND OR NOT EXISTS (
        SELECT 1 FROM "ChatbotSession" s JOIN "Company" p ON p.id=s."companyId"
        JOIN "ConversationAuthority" a ON a.id=NEW."authorityId" AND a."companyId"=s."companyId"
          AND a."channelId"=s."channelId" AND a."conversationId"=s."conversationId"
        WHERE s.id=(NEW.payload::jsonb ->> 'sessionId') AND s."companyId"=NEW."companyId"
          AND s."channelId"=NEW."channelId" AND s."activeConversationId"=NEW."conversationId"
          AND s."runtimeAdapter"='GENERIC_COMMERCIAL_V1' AND s.status='ACTIVE'
          AND s."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND a.state='CHATBOT' AND a.generation=NEW."authorityGeneration"
          AND p."cltChatbotEnabled" AND p."genericChatbotCommercialEnabled"
          AND p."genericChatbotCommercialAuthorizedAt"=s."commercialAuthorizedAt"
      ) THEN RAISE EXCEPTION 'GENERIC_COMMERCIAL_OUTBOUND_SESSION_REQUIRED'; END IF;
    END IF;
    IF NEW.origin = 'CHATBOT_GENERIC' THEN
      PERFORM 1 FROM "Channel" WHERE id=NEW."channelId" AND "companyId"=NEW."companyId" AND provider='sandbox' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'GENERIC_OUTBOUND_SANDBOX_REQUIRED'; END IF;
    END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'Channel' THEN
    IF NEW.provider IS DISTINCT FROM OLD.provider AND (
      EXISTS (SELECT 1 FROM "ChatbotSession" WHERE "channelId"=OLD.id AND "runtimeAdapter"='GENERIC_ISOLATED_V1') OR
      EXISTS (SELECT 1 FROM "OutboundOperation" WHERE "channelId"=OLD.id AND origin='CHATBOT_GENERIC')
    ) THEN RAISE EXCEPTION 'GENERIC_CHANNEL_PROVIDER_IMMUTABLE'; END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW."id",NEW."companyId",NEW."channelId",NEW."conversationId",NEW."contactId",NEW."createdAt",NEW."policyVersion")
     IS DISTINCT FROM ROW(OLD."id",OLD."companyId",OLD."channelId",OLD."conversationId",OLD."contactId",OLD."createdAt",OLD."policyVersion") THEN
    RAISE EXCEPTION 'AUTHORITY_SCOPE_IMMUTABLE'; END IF;
  IF NOT (CASE OLD."state"
    WHEN 'HUMAN_QUEUE' THEN NEW."state" IN ('HUMAN_QUEUE','HUMAN','AI','CLOSED','CHATBOT')
    WHEN 'CHATBOT' THEN NEW."state" IN ('HUMAN','HUMAN_QUEUE','CLOSED')
    WHEN 'HUMAN' THEN NEW."state" IN ('HUMAN','HUMAN_QUEUE','AI','CLOSED')
    WHEN 'AI' THEN NEW."state" IN ('AI','HUMAN','HUMAN_QUEUE','CLOSED')
    WHEN 'CLOSED' THEN NEW."state" IN ('CLOSED','HUMAN_QUEUE','HUMAN')
    ELSE FALSE END) THEN RAISE EXCEPTION 'AUTHORITY_INVALID_TRANSITION'; END IF;
  IF NEW."state" = 'CHATBOT' AND NOT EXISTS (
    -- Legacy CLT branch is deliberately unchanged.
    SELECT 1 FROM "ChatbotSession" s WHERE s."companyId" = NEW."companyId" AND s."channelId" = NEW."channelId"
      AND s."activeConversationId" = NEW."conversationId" AND s."runtimeActorId" IS NOT NULL AND s."status" = 'ACTIVE'
  ) AND NOT EXISTS (
    SELECT 1 FROM "ChatbotSession" s JOIN "Company" p ON p.id=s."companyId"
    JOIN "Channel" c ON c.id=s."channelId" AND c."companyId"=s."companyId"
    WHERE s."companyId"=NEW."companyId" AND s."channelId"=NEW."channelId" AND s."contactId"=NEW."contactId"
      AND s."activeConversationId"=NEW."conversationId" AND s.status='ACTIVE'
      AND s."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND s."runtimeAdapter"='GENERIC_COMMERCIAL_V1'
      AND p."cltChatbotEnabled" AND p."genericChatbotCommercialEnabled"
      AND p."genericChatbotCommercialAuthorizedAt"=s."commercialAuthorizedAt"
      AND c.provider='meta' AND c.type='whatsapp' AND c.status IN ('ACTIVE','CONNECTED')
  ) THEN
    PERFORM 1 FROM "Channel" WHERE id=NEW."channelId" AND "companyId"=NEW."companyId" AND provider='sandbox' FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (
      SELECT 1 FROM "ChatbotSession" s JOIN "ChatbotFlowVersion" v ON v.id=s."flowVersionId"
        AND v."companyId"=s."companyId" AND v."flowId"=s."flowId"
      JOIN "Conversation" c ON c.id=s."conversationId" AND c."channelId"=s."channelId" AND c."contactId"=s."contactId"
      JOIN "Contact" p ON p.id=s."contactId" AND p."companyId"=s."companyId"
      WHERE s."companyId"=NEW."companyId" AND s."channelId"=NEW."channelId" AND s."contactId"=NEW."contactId"
        AND s."conversationId"=NEW."conversationId" AND s."activeConversationId"=NEW."conversationId"
        AND s."runtimeAdapter"='GENERIC_ISOLATED_V1' AND s."runtimeActorId" IS NULL
        AND s."campaignId" IS NULL AND s."campaignRecipientId" IS NULL
        AND s."semanticRevision" BETWEEN 0 AND 100 AND s.status='ACTIVE' AND s."expiresAt">clock_timestamp()
        AND v.status='PUBLISHED' AND v."publishedAt" IS NOT NULL
    ) THEN RAISE EXCEPTION 'AUTHORITY_CHATBOT_SESSION_REQUIRED'; END IF;
  END IF;
  IF ROW(NEW."state",NEW."ownerUserId",NEW."policyVersion") IS DISTINCT FROM ROW(OLD."state",OLD."ownerUserId",OLD."policyVersion") THEN
    IF OLD."generation" = 9223372036854775807 OR NEW."generation" <> OLD."generation" + 1 THEN
      RAISE EXCEPTION 'AUTHORITY_GENERATION_CONFLICT'; END IF;
  ELSIF NEW."generation" <> OLD."generation" THEN RAISE EXCEPTION 'AUTHORITY_GENERATION_CONFLICT'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generic_commercial_operation_authorization BEFORE UPDATE OF status ON "OutboundOperation"
FOR EACH ROW WHEN (NEW.origin = 'CHATBOT_GENERIC_COMMERCIAL' AND NEW.status IN ('RESERVED','DISPATCHING'))
EXECUTE FUNCTION qevora_authority_guard();
COMMIT;
