CREATE TRIGGER IF NOT EXISTS generic_session_insert_guard BEFORE INSERT ON "ChatbotSession"
WHEN NOT ((NEW."runtimeAdapter" IS NULL AND NEW."semanticRevision" IS NULL) OR
  (NEW."runtimeAdapter" IS 'GENERIC_ISOLATED_V1' AND NEW."semanticRevision" IS NOT NULL AND NEW."semanticRevision" >= 0
    AND NEW."runtimeActorId" IS NULL AND NEW."campaignId" IS NULL AND NEW."campaignRecipientId" IS NULL
    AND EXISTS (SELECT 1 FROM "Channel" c WHERE c.id=NEW."channelId" AND c."companyId"=NEW."companyId" AND c.provider='sandbox')))
BEGIN SELECT RAISE(ABORT,'GENERIC_SESSION_SCOPE_REQUIRED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS generic_session_update_guard BEFORE UPDATE ON "ChatbotSession"
WHEN NEW."runtimeAdapter" IS NOT OLD."runtimeAdapter" OR
 (OLD."runtimeAdapter" IS NOT NULL AND (NEW.id IS NOT OLD.id OR NEW."companyId" IS NOT OLD."companyId"
  OR NEW."channelId" IS NOT OLD."channelId" OR NEW."contactId" IS NOT OLD."contactId"
  OR NEW."conversationId" IS NOT OLD."conversationId" OR NEW."flowId" IS NOT OLD."flowId"
  OR NEW."flowVersionId" IS NOT OLD."flowVersionId" OR NEW."semanticRevision" IS NULL OR NEW."semanticRevision" < 0
  OR NEW."runtimeActorId" IS NOT NULL OR NEW."campaignId" IS NOT NULL OR NEW."campaignRecipientId" IS NOT NULL))
 OR (NEW."runtimeAdapter" IS NULL AND NEW."semanticRevision" IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'GENERIC_SESSION_BINDING_IMMUTABLE'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS generic_outbound_insert_guard BEFORE INSERT ON "OutboundOperation"
WHEN NEW.origin='CHATBOT_GENERIC' AND (NEW."actorUserId" IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM "Channel" c WHERE c.id=NEW."channelId" AND c."companyId"=NEW."companyId" AND c.provider='sandbox'))
BEGIN SELECT RAISE(ABORT,'GENERIC_OUTBOUND_SANDBOX_REQUIRED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS generic_outbound_identity_guard BEFORE UPDATE ON "OutboundOperation"
WHEN (OLD.origin='CHATBOT_GENERIC' OR NEW.origin='CHATBOT_GENERIC') AND
 (NEW.id IS NOT OLD.id OR NEW.origin IS NOT OLD.origin OR NEW."companyId" IS NOT OLD."companyId"
  OR NEW."channelId" IS NOT OLD."channelId" OR NEW."conversationId" IS NOT OLD."conversationId"
  OR NEW."authorityId" IS NOT OLD."authorityId" OR NEW."actorUserId" IS NOT OLD."actorUserId"
  OR NEW."logicalKey" IS NOT OLD."logicalKey" OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.payload IS NOT OLD.payload OR NEW."authorityGeneration" IS NOT OLD."authorityGeneration")
BEGIN SELECT RAISE(ABORT,'OUTBOUND_INTENT_IMMUTABLE'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS generic_version_update_guard BEFORE UPDATE ON "ChatbotFlowVersion"
WHEN EXISTS (SELECT 1 FROM "ChatbotSession" s WHERE s."flowVersionId"=OLD.id AND s."runtimeAdapter"='GENERIC_ISOLATED_V1')
BEGIN SELECT RAISE(ABORT,'GENERIC_VERSION_IMMUTABLE'); END;

-- statement
CREATE TRIGGER IF NOT EXISTS generic_outbound_status_guard BEFORE UPDATE ON "OutboundOperation"
WHEN OLD.origin='CHATBOT_GENERIC' AND (
 OLD.status IN ('SENT','FAILED','CANCELED')
 OR (NEW.status IS NOT OLD.status AND NOT (
   (OLD.status='PREPARED' AND NEW.status IN ('RESERVED','CANCELED'))
   OR (OLD.status='RESERVED' AND NEW.status IN ('PREPARED','DISPATCHING','CANCELED'))
   OR (OLD.status='DISPATCHING' AND NEW.status IN ('SENT','FAILED','UNKNOWN'))
   OR (OLD.status='UNKNOWN' AND NEW.status='FAILED' AND EXISTS (
     SELECT 1 FROM "AuthorityEvent" e WHERE e."operationId"=OLD.id AND e.kind='RECONCILE_UNKNOWN'
       AND e."authorityId"=OLD."authorityId" AND e."companyId"=OLD."companyId"
       AND e."channelId"=OLD."channelId" AND e."conversationId"=OLD."conversationId"
   ))
 ))
)
BEGIN SELECT RAISE(ABORT,'GENERIC_OUTBOUND_INVALID_TRANSITION'); END;
