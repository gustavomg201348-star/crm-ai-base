BEGIN;
ALTER TABLE "ChatbotSession" ADD COLUMN "runtimeAdapter" TEXT, ADD COLUMN "semanticRevision" INTEGER;
ALTER TABLE "ChatbotSession" ADD CONSTRAINT "chatbot_session_adapter_check" CHECK (
  ("runtimeAdapter" IS NULL AND "semanticRevision" IS NULL) OR
  ("runtimeAdapter" IS NOT NULL AND "runtimeAdapter" = 'GENERIC_ISOLATED_V1' AND
   "semanticRevision" IS NOT NULL AND "semanticRevision" >= 0 AND
   "runtimeActorId" IS NULL AND "campaignId" IS NULL AND "campaignRecipientId" IS NULL)
);

-- Preserve the previous origin/actor rules and add one isolated origin.
ALTER TABLE "OutboundOperation" DROP CONSTRAINT "outbound_origin_check";
ALTER TABLE "OutboundOperation" ADD CONSTRAINT "outbound_origin_check" CHECK (
  ("origin" IN ('HUMAN','AI','CAMPAIGN','CHATBOT')
    AND (("origin" IN ('AI','CHATBOT')) = ("actorUserId" IS NULL)))
  OR ("origin" = 'CHATBOT_GENERIC' AND "actorUserId" IS NULL)
);
CREATE FUNCTION qevora_generic_outbound_sandbox_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."origin" = 'CHATBOT_GENERIC' AND NOT EXISTS (
    SELECT 1 FROM "Channel" c WHERE c.id = NEW."channelId" AND c."companyId" = NEW."companyId"
      AND c.provider = 'sandbox'
  ) THEN RAISE EXCEPTION 'GENERIC_OUTBOUND_SANDBOX_REQUIRED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generic_outbound_sandbox BEFORE INSERT ON "OutboundOperation"
  FOR EACH ROW EXECUTE FUNCTION qevora_generic_outbound_sandbox_guard();
CREATE FUNCTION qevora_generic_session_sandbox_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."runtimeAdapter" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Channel" c WHERE c.id = NEW."channelId" AND c."companyId" = NEW."companyId"
      AND c.provider = 'sandbox'
  ) THEN RAISE EXCEPTION 'GENERIC_SESSION_SANDBOX_REQUIRED'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."runtimeAdapter" IS DISTINCT FROM OLD."runtimeAdapter" OR
      (OLD."runtimeAdapter" IS NOT NULL AND ROW(NEW."id",NEW."companyId",NEW."channelId",NEW."conversationId",NEW."contactId",NEW."flowId",NEW."flowVersionId")
        IS DISTINCT FROM ROW(OLD."id",OLD."companyId",OLD."channelId",OLD."conversationId",OLD."contactId",OLD."flowId",OLD."flowVersionId"))
    THEN RAISE EXCEPTION 'GENERIC_SESSION_BINDING_IMMUTABLE'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generic_session_sandbox BEFORE INSERT OR UPDATE OF "runtimeAdapter", "companyId", "channelId",
  "conversationId", "contactId", "flowId", "flowVersionId", "id" ON "ChatbotSession"
  FOR EACH ROW EXECUTE FUNCTION qevora_generic_session_sandbox_guard();
COMMIT;
