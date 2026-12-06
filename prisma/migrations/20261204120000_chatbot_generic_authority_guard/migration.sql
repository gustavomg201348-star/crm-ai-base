BEGIN;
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
CREATE TRIGGER generic_authority_provider_pin BEFORE UPDATE OF provider ON "Channel"
  FOR EACH ROW EXECUTE FUNCTION qevora_authority_guard();
CREATE TRIGGER generic_session_provider_lock BEFORE INSERT ON "ChatbotSession"
  FOR EACH ROW EXECUTE FUNCTION qevora_authority_guard();
CREATE TRIGGER generic_operation_provider_lock BEFORE INSERT ON "OutboundOperation"
  FOR EACH ROW EXECUTE FUNCTION qevora_authority_guard();
COMMIT;
