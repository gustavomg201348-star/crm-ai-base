-- Audit-first SQLite transitions apply atomically in the event INSERT, with no deferred-trigger emulation.
CREATE TRIGGER IF NOT EXISTS chatbot_activation_company_initial BEFORE INSERT ON Company
WHEN NEW.chatbotControlRevision<>0 OR NEW.genericChatbotCommercialEpoch<>0 OR NEW.genericChatbotCommercialEnabled
BEGIN SELECT RAISE(ABORT,'ACTIVATION_INITIAL_STATE_REQUIRED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_company_audited BEFORE UPDATE OF cltChatbotEnabled,genericChatbotCommercialEnabled,genericChatbotCommercialAuthorizedAt,genericChatbotCommercialAuthorizedByUserId,chatbotControlRevision,genericChatbotCommercialEpoch ON Company
WHEN json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',OLD."genericChatbotCommercialAuthorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',OLD."genericChatbotCommercialAuthorizedByUserId",'commercial',json(CASE WHEN OLD."genericChatbotCommercialEnabled" THEN 'true' ELSE 'false' END),'epoch',CAST(OLD."genericChatbotCommercialEpoch" AS TEXT),'general',json(CASE WHEN OLD."cltChatbotEnabled" THEN 'true' ELSE 'false' END),'id',OLD."id",'revision',OLD."chatbotControlRevision")<>json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',NEW."genericChatbotCommercialAuthorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',NEW."genericChatbotCommercialAuthorizedByUserId",'commercial',json(CASE WHEN NEW."genericChatbotCommercialEnabled" THEN 'true' ELSE 'false' END),'epoch',CAST(NEW."genericChatbotCommercialEpoch" AS TEXT),'general',json(CASE WHEN NEW."cltChatbotEnabled" THEN 'true' ELSE 'false' END),'id',NEW."id",'revision',NEW."chatbotControlRevision")
BEGIN
 SELECT CASE WHEN OLD.chatbotControlRevision>=2147483647 OR NEW.chatbotControlRevision<>OLD.chatbotControlRevision+1
 OR (NEW.cltChatbotEnabled IS OLD.cltChatbotEnabled AND NEW.genericChatbotCommercialEnabled IS OLD.genericChatbotCommercialEnabled
   AND NEW.genericChatbotCommercialAuthorizedAt IS OLD.genericChatbotCommercialAuthorizedAt AND NEW.genericChatbotCommercialAuthorizedByUserId IS OLD.genericChatbotCommercialAuthorizedByUserId)
 OR typeof(NEW.genericChatbotCommercialEpoch)<>'integer' OR NEW.genericChatbotCommercialEpoch<0
 OR NEW.genericChatbotCommercialEpoch<>OLD.genericChatbotCommercialEpoch+
 (OLD.genericChatbotCommercialEnabled<>NEW.genericChatbotCommercialEnabled OR OLD.genericChatbotCommercialAuthorizedAt IS NOT NEW.genericChatbotCommercialAuthorizedAt OR OLD.genericChatbotCommercialAuthorizedByUserId IS NOT NEW.genericChatbotCommercialAuthorizedByUserId OR OLD.cltChatbotEnabled AND NOT NEW.cltChatbotEnabled)
 OR NEW.genericChatbotCommercialEnabled AND NOT NEW.cltChatbotEnabled
 OR NOT EXISTS(SELECT 1 FROM ChatbotActivationEvent e WHERE e.companyId=NEW.id AND e.controlId IS NULL AND e.kind='CHANGE' AND e.previousSnapshot=json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',OLD."genericChatbotCommercialAuthorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',OLD."genericChatbotCommercialAuthorizedByUserId",'commercial',json(CASE WHEN OLD."genericChatbotCommercialEnabled" THEN 'true' ELSE 'false' END),'epoch',CAST(OLD."genericChatbotCommercialEpoch" AS TEXT),'general',json(CASE WHEN OLD."cltChatbotEnabled" THEN 'true' ELSE 'false' END),'id',OLD."id",'revision',OLD."chatbotControlRevision") AND e.snapshot=json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',NEW."genericChatbotCommercialAuthorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',NEW."genericChatbotCommercialAuthorizedByUserId",'commercial',json(CASE WHEN NEW."genericChatbotCommercialEnabled" THEN 'true' ELSE 'false' END),'epoch',CAST(NEW."genericChatbotCommercialEpoch" AS TEXT),'general',json(CASE WHEN NEW."cltChatbotEnabled" THEN 'true' ELSE 'false' END),'id',NEW."id",'revision',NEW."chatbotControlRevision"))
 THEN RAISE(ABORT,'ACTIVATION_AUDIT_REQUIRED') END;
END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_control_initial BEFORE INSERT ON ChatbotActivationControl
BEGIN
 SELECT CASE WHEN NEW.enabled OR NEW.revision<>0 OR NEW.epoch<>0 OR NEW.authorizedAt IS NOT NULL OR NEW.authorizedByUserId IS NOT NULL
 OR NEW.companyEpoch IS NOT NULL OR NEW.flowEpoch IS NOT NULL OR NEW.bindingEventId IS NOT NULL
 OR NOT ((NEW.scope='FLOW' AND NEW.flowId IS NOT NULL AND NEW.bindingId IS NULL) OR (NEW.scope='BINDING' AND NEW.bindingId IS NOT NULL AND NEW.flowId IS NULL))
 THEN RAISE(ABORT,'ACTIVATION_INITIAL_STATE_REQUIRED') END;
END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_control_audited BEFORE UPDATE ON ChatbotActivationControl
BEGIN
 SELECT CASE WHEN NEW.id<>OLD.id OR NEW.companyId<>OLD.companyId OR NEW.scope<>OLD.scope OR NEW.flowId IS NOT OLD.flowId OR NEW.bindingId IS NOT OLD.bindingId OR NEW.createdAt<>OLD.createdAt
 OR OLD.revision>=2147483647 OR NEW.revision<>OLD.revision+1 OR typeof(NEW.epoch)<>'integer' OR NEW.epoch<0 OR NEW.epoch<>OLD.epoch+1
 OR (NEW.enabled IS OLD.enabled AND NEW.companyEpoch IS OLD.companyEpoch AND NEW.flowEpoch IS OLD.flowEpoch AND NEW.bindingEventId IS OLD.bindingEventId
   AND NEW.authorizedAt IS OLD.authorizedAt AND NEW.authorizedByUserId IS OLD.authorizedByUserId)
 OR NEW.enabled AND (NEW.authorizedAt IS NULL OR NEW.authorizedAt>CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
   OR OLD.authorizedAt IS NOT NULL AND NEW.authorizedAt<=OLD.authorizedAt)
 OR NEW.scope='FLOW' AND (NEW.flowEpoch IS NOT NULL OR NEW.bindingEventId IS NOT NULL)
 OR NOT EXISTS(SELECT 1 FROM ChatbotActivationEvent e WHERE e.companyId=NEW.companyId AND e.controlId=NEW.id AND e.kind='CHANGE' AND e.previousSnapshot=json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',OLD."authorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',OLD."authorizedByUserId",'bindingEventId',OLD."bindingEventId",'bindingId',OLD."bindingId",'companyEpoch',CAST(OLD."companyEpoch" AS TEXT),'companyId',OLD."companyId",'enabled',json(CASE WHEN OLD."enabled" THEN 'true' ELSE 'false' END),'epoch',CAST(OLD."epoch" AS TEXT),'flowEpoch',CAST(OLD."flowEpoch" AS TEXT),'flowId',OLD."flowId",'id',OLD."id",'revision',OLD."revision",'scope',OLD."scope") AND e.snapshot=json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',NEW."authorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',NEW."authorizedByUserId",'bindingEventId',NEW."bindingEventId",'bindingId',NEW."bindingId",'companyEpoch',CAST(NEW."companyEpoch" AS TEXT),'companyId',NEW."companyId",'enabled',json(CASE WHEN NEW."enabled" THEN 'true' ELSE 'false' END),'epoch',CAST(NEW."epoch" AS TEXT),'flowEpoch',CAST(NEW."flowEpoch" AS TEXT),'flowId',NEW."flowId",'id',NEW."id",'revision',NEW."revision",'scope',NEW."scope"))
 THEN RAISE(ABORT,'ACTIVATION_AUDIT_REQUIRED') END;
 SELECT CASE WHEN NEW.enabled AND NOT EXISTS(SELECT 1 FROM Company p JOIN User u ON u.companyId=p.id AND u.id=NEW.authorizedByUserId AND u.role='ADMIN'
 WHERE p.id=NEW.companyId AND p.cltChatbotEnabled AND p.genericChatbotCommercialEnabled AND p.genericChatbotCommercialEpoch=NEW.companyEpoch AND NEW.authorizedAt IS NOT NULL)
 THEN RAISE(ABORT,'ACTIVATION_PARENT_REQUIRED') END;
 SELECT CASE WHEN NEW.enabled AND NEW.scope='FLOW' AND NOT EXISTS(SELECT 1 FROM ChatbotFlow f JOIN ChatbotFlowVersion v ON v.id=f.publishedVersionId AND v.companyId=f.companyId
 WHERE f.id=NEW.flowId AND f.companyId=NEW.companyId AND NOT f.isActive AND f.id GLOB 'visual-*' AND v.status='PUBLISHED')
 THEN RAISE(ABORT,'ACTIVATION_VISUAL_FLOW_REQUIRED') END;
 SELECT CASE WHEN NEW.enabled AND NEW.scope='BINDING' AND NOT EXISTS(SELECT 1 FROM ChatbotTriggerBinding b JOIN ChatbotTriggerBindingEvent e ON e.companyId=b.companyId AND e.bindingId=b.id AND e.id=NEW.bindingEventId AND e.nextRevision=b.revision
 JOIN ChatbotActivationControl f ON f.companyId=b.companyId AND f.flowId=b.flowId AND f.scope='FLOW' AND f.enabled
 WHERE b.companyId=NEW.companyId AND b.id=NEW.bindingId AND b.state='CONFIGURED' AND f.companyEpoch=NEW.companyEpoch AND f.epoch=NEW.flowEpoch)
 THEN RAISE(ABORT,'ACTIVATION_BINDING_PARENT_REQUIRED') END;
END;
-- statement
CREATE UNIQUE INDEX IF NOT EXISTS chatbot_activation_company_revision ON ChatbotActivationEvent(companyId,nextRevision) WHERE controlId IS NULL AND kind='CHANGE';
-- statement
CREATE UNIQUE INDEX IF NOT EXISTS chatbot_activation_control_revision ON ChatbotActivationEvent(companyId,controlId,nextRevision) WHERE controlId IS NOT NULL AND kind='CHANGE';
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_event_insert BEFORE INSERT ON ChatbotActivationEvent
BEGIN
 SELECT CASE WHEN NEW.kind='CHANGE' AND NEW.desiredEnabled AND NEW.scope<>'GENERAL' AND json_extract(NEW.snapshot,'$.authorizedByUserId') IS NOT NEW.actorUserId
 OR NEW.controlId IS NULL AND NEW.kind='CHANGE' AND (
   NEW.scope='GENERAL' AND (
     NEW.desiredEnabled AND json_extract(NEW.snapshot,'$.commercial') IS NOT json_extract(NEW.previousSnapshot,'$.commercial')
     OR json_extract(NEW.snapshot,'$.authorizedAt') IS NOT json_extract(NEW.previousSnapshot,'$.authorizedAt')
     OR json_extract(NEW.snapshot,'$.authorizedByUserId') IS NOT json_extract(NEW.previousSnapshot,'$.authorizedByUserId'))
   OR NEW.scope='COMMERCIAL' AND json_extract(NEW.snapshot,'$.general') IS NOT json_extract(NEW.previousSnapshot,'$.general'))
 THEN RAISE(ABORT,'ACTIVATION_EVENT_SCOPE_MISMATCH') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM User WHERE id=NEW.actorUserId AND companyId=NEW.companyId AND role='ADMIN')
 OR NEW.scope NOT IN ('GENERAL','COMMERCIAL','FLOW','BINDING') OR NEW.kind NOT IN ('CHANGE','NOOP')
 OR (NEW.scope IN ('GENERAL','COMMERCIAL'))<>(NEW.controlId IS NULL)
 OR length(NEW.fingerprint)<>64 OR NEW.fingerprint GLOB '*[^a-f0-9]*' OR length(NEW.requestId) NOT BETWEEN 1 AND 120
 OR NEW.previousRevision<0 OR NEW.nextRevision>2147483647 OR NEW.previousEpoch<0 OR NEW.nextEpoch<0
 OR typeof(NEW.previousEpoch)<>'integer' OR typeof(NEW.nextEpoch)<>'integer'
 OR json_extract(NEW.previousSnapshot,'$.revision')<>NEW.previousRevision OR json_extract(NEW.snapshot,'$.revision')<>NEW.nextRevision
 OR CAST(json_extract(NEW.previousSnapshot,'$.epoch') AS INTEGER)<>NEW.previousEpoch OR CAST(json_extract(NEW.snapshot,'$.epoch') AS INTEGER)<>NEW.nextEpoch
 OR NOT ((NEW.kind='CHANGE' AND NEW.nextRevision=NEW.previousRevision+1 AND NEW.nextEpoch BETWEEN NEW.previousEpoch AND NEW.previousEpoch+1)
 OR (NEW.kind='NOOP' AND NEW.nextRevision=NEW.previousRevision AND NEW.nextEpoch=NEW.previousEpoch AND NEW.snapshot=NEW.previousSnapshot))
 THEN RAISE(ABORT,'ACTIVATION_INVALID_EVENT') END;
 SELECT CASE WHEN NEW.controlId IS NULL AND NOT EXISTS(SELECT 1 FROM Company p WHERE p.id=NEW.companyId
 AND NEW.previousSnapshot=json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',p."genericChatbotCommercialAuthorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',p."genericChatbotCommercialAuthorizedByUserId",'commercial',json(CASE WHEN p."genericChatbotCommercialEnabled" THEN 'true' ELSE 'false' END),'epoch',CAST(p."genericChatbotCommercialEpoch" AS TEXT),'general',json(CASE WHEN p."cltChatbotEnabled" THEN 'true' ELSE 'false' END),'id',p."id",'revision',p."chatbotControlRevision") AND json_extract(NEW.snapshot,CASE WHEN NEW.scope='GENERAL' THEN '$.general' ELSE '$.commercial' END)=NEW.desiredEnabled)
 OR NEW.controlId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ChatbotActivationControl p WHERE p.companyId=NEW.companyId AND p.id=NEW.controlId AND p.scope=NEW.scope
 AND NEW.previousSnapshot=json_object('authorizedAt',strftime('%Y-%m-%dT%H:%M:%fZ',p."authorizedAt"/1000.0,'unixepoch'),'authorizedByUserId',p."authorizedByUserId",'bindingEventId',p."bindingEventId",'bindingId',p."bindingId",'companyEpoch',CAST(p."companyEpoch" AS TEXT),'companyId',p."companyId",'enabled',json(CASE WHEN p."enabled" THEN 'true' ELSE 'false' END),'epoch',CAST(p."epoch" AS TEXT),'flowEpoch',CAST(p."flowEpoch" AS TEXT),'flowId',p."flowId",'id',p."id",'revision',p."revision",'scope',p."scope") AND json_extract(NEW.snapshot,'$.enabled')=NEW.desiredEnabled)
 THEN RAISE(ABORT,'ACTIVATION_EVENT_STATE_MISMATCH') END;
END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_apply_event AFTER INSERT ON ChatbotActivationEvent WHEN NEW.kind='CHANGE'
BEGIN
 UPDATE Company SET cltChatbotEnabled=json_extract(NEW.snapshot,'$.general'),genericChatbotCommercialEnabled=json_extract(NEW.snapshot,'$.commercial'),
 genericChatbotCommercialAuthorizedAt=CASE WHEN json_extract(NEW.snapshot,'$.authorizedAt') IS NULL THEN NULL ELSE unixepoch(json_extract(NEW.snapshot,'$.authorizedAt'))*1000+CAST(substr(json_extract(NEW.snapshot,'$.authorizedAt'),21,3) AS INTEGER) END,genericChatbotCommercialAuthorizedByUserId=json_extract(NEW.snapshot,'$.authorizedByUserId'),
 chatbotControlRevision=NEW.nextRevision,genericChatbotCommercialEpoch=NEW.nextEpoch WHERE NEW.controlId IS NULL AND id=NEW.companyId;
 UPDATE ChatbotActivationControl SET enabled=json_extract(NEW.snapshot,'$.enabled'),revision=NEW.nextRevision,epoch=NEW.nextEpoch,
 companyEpoch=CAST(json_extract(NEW.snapshot,'$.companyEpoch') AS INTEGER),flowEpoch=CAST(json_extract(NEW.snapshot,'$.flowEpoch') AS INTEGER),
 bindingEventId=json_extract(NEW.snapshot,'$.bindingEventId'),authorizedAt=CASE WHEN json_extract(NEW.snapshot,'$.authorizedAt') IS NULL THEN NULL ELSE unixepoch(json_extract(NEW.snapshot,'$.authorizedAt'))*1000+CAST(substr(json_extract(NEW.snapshot,'$.authorizedAt'),21,3) AS INTEGER) END,authorizedByUserId=json_extract(NEW.snapshot,'$.authorizedByUserId'),updatedAt=NEW.createdAt
 WHERE id=NEW.controlId AND companyId=NEW.companyId;
END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_event_no_update BEFORE UPDATE ON ChatbotActivationEvent BEGIN SELECT RAISE(ABORT,'ACTIVATION_HISTORY_RETAINED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_event_no_delete BEFORE DELETE ON ChatbotActivationEvent BEGIN SELECT RAISE(ABORT,'ACTIVATION_HISTORY_RETAINED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_control_no_delete BEFORE DELETE ON ChatbotActivationControl BEGIN SELECT RAISE(ABORT,'ACTIVATION_HISTORY_RETAINED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_session_guard BEFORE INSERT ON ChatbotSession WHEN NEW.runtimeAdapter='GENERIC_COMMERCIAL_V1' OR NEW.commercialActivationEventId IS NOT NULL BEGIN SELECT RAISE(ABORT,'ACTIVATION_EXECUTION_BLOCKED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_session_immutable BEFORE UPDATE OF commercialActivationEventId ON ChatbotSession WHEN NEW.commercialActivationEventId IS NOT OLD.commercialActivationEventId BEGIN SELECT RAISE(ABORT,'ACTIVATION_SESSION_EVIDENCE_IMMUTABLE'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_outbound_guard BEFORE INSERT ON OutboundOperation WHEN NEW.origin='CHATBOT_GENERIC_COMMERCIAL' BEGIN SELECT RAISE(ABORT,'ACTIVATION_EXECUTION_BLOCKED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_dispatch_guard BEFORE UPDATE OF status ON OutboundOperation WHEN NEW.origin='CHATBOT_GENERIC_COMMERCIAL' AND NEW.status IN ('PREPARED','RESERVED','DISPATCHING') BEGIN SELECT RAISE(ABORT,'ACTIVATION_EXECUTION_BLOCKED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_authority_insert BEFORE INSERT ON ConversationAuthority
WHEN NEW.state='CHATBOT' AND EXISTS(SELECT 1 FROM ChatbotSession s WHERE s.companyId=NEW.companyId AND s.channelId=NEW.channelId AND s.conversationId=NEW.conversationId AND s.activeConversationId=NEW.conversationId AND s.runtimeAdapter='GENERIC_COMMERCIAL_V1')
BEGIN SELECT RAISE(ABORT,'ACTIVATION_EXECUTION_BLOCKED'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS chatbot_activation_authority_update BEFORE UPDATE OF state,generation ON ConversationAuthority
WHEN NEW.state='CHATBOT' AND EXISTS(SELECT 1 FROM ChatbotSession s WHERE s.companyId=NEW.companyId AND s.channelId=NEW.channelId AND s.conversationId=NEW.conversationId AND s.activeConversationId=NEW.conversationId AND s.runtimeAdapter='GENERIC_COMMERCIAL_V1')
BEGIN SELECT RAISE(ABORT,'ACTIVATION_EXECUTION_BLOCKED'); END;
