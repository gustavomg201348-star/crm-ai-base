CREATE UNIQUE INDEX IF NOT EXISTS TriggerBinding_configured_key ON ChatbotTriggerBinding(companyId,channelId,campaignId,triggerType,optionPayload) WHERE state='CONFIGURED';
-- statement
CREATE TRIGGER IF NOT EXISTS TriggerBinding_no_delete BEFORE DELETE ON ChatbotTriggerBinding BEGIN SELECT RAISE(ABORT,'Trigger binding history is immutable; archive instead'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS TriggerBindingEvent_no_delete BEFORE DELETE ON ChatbotTriggerBindingEvent BEGIN SELECT RAISE(ABORT,'Trigger binding audit is immutable'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS TriggerBindingEvent_no_update BEFORE UPDATE ON ChatbotTriggerBindingEvent BEGIN SELECT RAISE(ABORT,'Trigger binding audit is immutable'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS TriggerBinding_insert_guard BEFORE INSERT ON ChatbotTriggerBinding
WHEN NEW.revision<>0 OR NEW.state<>'CONFIGURED' OR NEW.triggerType<>'CAMPAIGN_TEMPLATE_BUTTON' OR NEW.buttonIndex NOT BETWEEN 0 AND 9 OR length(NEW.optionPayload) NOT BETWEEN 1 AND 256 OR length(NEW.templateFingerprint)<>64 OR NEW.templateFingerprint GLOB '*[^a-f0-9]*'
BEGIN SELECT RAISE(ABORT,'Invalid trigger binding'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS TriggerBinding_update_guard BEFORE UPDATE ON ChatbotTriggerBinding
WHEN NEW.companyId<>OLD.companyId OR NEW.id<>OLD.id OR NEW.createdByUserId<>OLD.createdByUserId OR NEW.createdAt<>OLD.createdAt OR OLD.state<>'CONFIGURED' OR NEW.revision<>OLD.revision+1 OR NEW.revision>2147483647 OR NEW.state NOT IN ('CONFIGURED','ARCHIVED') OR NEW.triggerType<>'CAMPAIGN_TEMPLATE_BUTTON' OR NEW.buttonIndex NOT BETWEEN 0 AND 9 OR length(NEW.optionPayload) NOT BETWEEN 1 AND 256 OR length(NEW.templateFingerprint)<>64 OR NEW.templateFingerprint GLOB '*[^a-f0-9]*'
BEGIN SELECT RAISE(ABORT,'Invalid trigger binding transition'); END;
-- statement
CREATE TRIGGER IF NOT EXISTS TriggerBindingEvent_insert_guard BEFORE INSERT ON ChatbotTriggerBindingEvent
WHEN NOT EXISTS (SELECT 1 FROM ChatbotTriggerBinding b WHERE b.id=NEW.bindingId AND b.companyId=NEW.companyId AND b.revision=NEW.nextRevision AND b.updatedByUserId=NEW.actorUserId AND b.channelId=NEW.channelId AND b.campaignId=NEW.campaignId AND b.flowId=NEW.flowId AND b.flowVersionId=NEW.flowVersionId
AND json(NEW.snapshot)=json_object('buttonIndex',b.buttonIndex,'campaignId',b.campaignId,'channelId',b.channelId,'companyId',b.companyId,'createdByUserId',b.createdByUserId,'flowId',b.flowId,'flowVersionId',b.flowVersionId,'id',b.id,'optionPayload',b.optionPayload,'revision',b.revision,'state',b.state,'templateFingerprint',b.templateFingerprint,'templateLanguage',b.templateLanguage,'templateName',b.templateName,'triggerType',b.triggerType,'updatedByUserId',b.updatedByUserId,'wabaId',b.wabaId)
AND (NEW.action='ARCHIVE')=(b.state='ARCHIVED'))
OR length(NEW.fingerprint)<>64 OR NEW.fingerprint GLOB '*[^a-f0-9]*' OR NOT (
 (NEW.action='CREATE' AND NEW.previousRevision IS NULL AND NEW.previousSnapshot IS NULL AND NEW.nextRevision=0)
 OR (NEW.action IN ('EDIT','ARCHIVE') AND NEW.previousRevision IS NOT NULL AND NEW.previousRevision>=0 AND NEW.nextRevision=NEW.previousRevision+1 AND EXISTS (SELECT 1 FROM ChatbotTriggerBindingEvent e WHERE e.companyId=NEW.companyId AND e.bindingId=NEW.bindingId AND e.nextRevision=NEW.previousRevision AND e.snapshot=NEW.previousSnapshot)))
BEGIN SELECT RAISE(ABORT,'Invalid trigger binding audit'); END;
