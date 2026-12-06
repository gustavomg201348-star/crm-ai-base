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
   OR (OLD.status='UNKNOWN' AND NEW.status IN ('SENT','FAILED') AND EXISTS (
     SELECT 1 FROM "AuthorityEvent" e WHERE e."operationId"=OLD.id AND e.kind='RECONCILE_UNKNOWN'
       AND e."authorityId"=OLD."authorityId" AND e."companyId"=OLD."companyId"
       AND e."channelId"=OLD."channelId" AND e."conversationId"=OLD."conversationId"
       AND e.fingerprint=NEW."resultFingerprint"
   ))
 ))
)
BEGIN SELECT RAISE(ABORT,'GENERIC_OUTBOUND_INVALID_TRANSITION'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS generic_channel_provider_guard BEFORE UPDATE OF provider ON "Channel"
WHEN NEW.provider IS NOT OLD.provider AND (
 EXISTS (SELECT 1 FROM "ChatbotSession" WHERE "channelId"=OLD.id AND "runtimeAdapter"='GENERIC_ISOLATED_V1') OR
 EXISTS (SELECT 1 FROM "OutboundOperation" WHERE "channelId"=OLD.id AND origin='CHATBOT_GENERIC'))
BEGIN SELECT RAISE(ABORT,'GENERIC_CHANNEL_PROVIDER_IMMUTABLE'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS generic_authority_admission_guard BEFORE UPDATE ON "ConversationAuthority"
WHEN NEW.state='CHATBOT' AND NOT EXISTS (
 SELECT 1 FROM "ChatbotSession" s WHERE s."companyId"=NEW."companyId" AND s."channelId"=NEW."channelId"
 AND s."activeConversationId"=NEW."conversationId" AND s."runtimeActorId" IS NOT NULL AND s.status='ACTIVE'
) AND NOT EXISTS (
 SELECT 1 FROM "ChatbotSession" s JOIN "Channel" c ON c.id=s."channelId" AND c."companyId"=s."companyId"
 JOIN "ChatbotFlowVersion" v ON v.id=s."flowVersionId" AND v."companyId"=s."companyId" AND v."flowId"=s."flowId"
 JOIN "Conversation" x ON x.id=s."conversationId" AND x."channelId"=s."channelId" AND x."contactId"=s."contactId"
 JOIN "Contact" p ON p.id=s."contactId" AND p."companyId"=s."companyId"
 WHERE s."companyId"=NEW."companyId" AND s."channelId"=NEW."channelId" AND s."contactId"=NEW."contactId"
 AND s."conversationId"=NEW."conversationId" AND s."activeConversationId"=NEW."conversationId"
 AND c.provider='sandbox' AND s."runtimeAdapter"='GENERIC_ISOLATED_V1' AND s."runtimeActorId" IS NULL
 AND s."campaignId" IS NULL AND s."campaignRecipientId" IS NULL AND s."semanticRevision" BETWEEN 0 AND 100
 AND s.status='ACTIVE' AND s."expiresAt">CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
 AND v.status='PUBLISHED' AND v."publishedAt" IS NOT NULL
)
BEGIN SELECT RAISE(ABORT,'AUTHORITY_CHATBOT_SESSION_REQUIRED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS generic_authority_transition_guard BEFORE UPDATE ON "ConversationAuthority"
WHEN EXISTS (SELECT 1 FROM "ChatbotSession" s WHERE s."conversationId"=OLD."conversationId" AND s."runtimeAdapter"='GENERIC_ISOLATED_V1') AND (
 NEW.id IS NOT OLD.id OR NEW."companyId" IS NOT OLD."companyId" OR NEW."channelId" IS NOT OLD."channelId"
 OR NEW."conversationId" IS NOT OLD."conversationId" OR NEW."contactId" IS NOT OLD."contactId"
 OR NEW."createdAt" IS NOT OLD."createdAt" OR NEW."policyVersion" IS NOT OLD."policyVersion"
 OR NOT (CASE OLD.state
   WHEN 'HUMAN_QUEUE' THEN NEW.state IN ('HUMAN_QUEUE','HUMAN','AI','CLOSED','CHATBOT')
   WHEN 'CHATBOT' THEN NEW.state IN ('HUMAN','HUMAN_QUEUE','CLOSED')
   WHEN 'HUMAN' THEN NEW.state IN ('HUMAN','HUMAN_QUEUE','AI','CLOSED')
   WHEN 'AI' THEN NEW.state IN ('AI','HUMAN','HUMAN_QUEUE','CLOSED')
   WHEN 'CLOSED' THEN NEW.state IN ('CLOSED','HUMAN_QUEUE','HUMAN') ELSE 0 END)
 OR (CASE WHEN NEW.state IS NOT OLD.state OR NEW."ownerUserId" IS NOT OLD."ownerUserId"
   THEN OLD.generation=9223372036854775807 OR NEW.generation!=OLD.generation+1
   ELSE NEW.generation!=OLD.generation END)
)
BEGIN SELECT RAISE(ABORT,'AUTHORITY_INVALID_TRANSITION'); END;
