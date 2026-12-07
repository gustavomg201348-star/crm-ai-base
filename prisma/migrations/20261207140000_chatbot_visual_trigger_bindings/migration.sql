CREATE TABLE "ChatbotTriggerBinding" (
  "id" TEXT NOT NULL PRIMARY KEY, "companyId" TEXT NOT NULL, "channelId" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL, "wabaId" TEXT NOT NULL, "templateName" TEXT NOT NULL,
  "templateLanguage" TEXT NOT NULL, "triggerType" TEXT NOT NULL DEFAULT 'CAMPAIGN_TEMPLATE_BUTTON',
  "buttonIndex" INTEGER NOT NULL, "optionPayload" TEXT NOT NULL, "templateFingerprint" TEXT NOT NULL,
  "flowId" TEXT NOT NULL, "flowVersionId" TEXT NOT NULL, "state" TEXT NOT NULL DEFAULT 'CONFIGURED',
  "revision" INTEGER NOT NULL DEFAULT 0, "createdByUserId" TEXT NOT NULL, "updatedByUserId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "TriggerBinding_values" CHECK ("state" IN ('CONFIGURED','ARCHIVED') AND "revision" >= 0
    AND "triggerType" = 'CAMPAIGN_TEMPLATE_BUTTON' AND "buttonIndex" BETWEEN 0 AND 9
    AND length("optionPayload") BETWEEN 1 AND 256 AND "templateFingerprint" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "TriggerBinding_company_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBinding_channel_fkey" FOREIGN KEY ("companyId","channelId") REFERENCES "Channel"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBinding_campaign_fkey" FOREIGN KEY ("companyId","channelId","campaignId") REFERENCES "Campaign"("companyId","channelId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBinding_version_fkey" FOREIGN KEY ("companyId","flowId","flowVersionId") REFERENCES "ChatbotFlowVersion"("companyId","flowId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBinding_creator_fkey" FOREIGN KEY ("companyId","createdByUserId") REFERENCES "User"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBinding_updater_fkey" FOREIGN KEY ("companyId","updatedByUserId") REFERENCES "User"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX "TriggerBinding_scope_key" ON "ChatbotTriggerBinding"("companyId","id");
CREATE INDEX "TriggerBinding_list_idx" ON "ChatbotTriggerBinding"("companyId","state","id");
CREATE UNIQUE INDEX "TriggerBinding_configured_key" ON "ChatbotTriggerBinding"("companyId","channelId","campaignId","triggerType","optionPayload") WHERE "state"='CONFIGURED';

CREATE TABLE "ChatbotTriggerBindingEvent" (
  "id" TEXT NOT NULL PRIMARY KEY, "companyId" TEXT NOT NULL, "bindingId" TEXT NOT NULL,
  "channelId" TEXT NOT NULL, "campaignId" TEXT NOT NULL, "flowId" TEXT NOT NULL, "flowVersionId" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL, "action" TEXT NOT NULL, "previousRevision" INTEGER, "nextRevision" INTEGER NOT NULL,
  "requestId" TEXT NOT NULL, "fingerprint" TEXT NOT NULL, "previousSnapshot" TEXT, "snapshot" TEXT NOT NULL,
  "auditTransactionId" TEXT NOT NULL DEFAULT '', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TriggerBindingEvent_values" CHECK ("fingerprint" ~ '^[a-f0-9]{64}$' AND length("requestId") BETWEEN 1 AND 120 AND
    (("action"='CREATE' AND "previousRevision" IS NULL AND "previousSnapshot" IS NULL AND "nextRevision"=0) OR
     ("action" IN ('EDIT','ARCHIVE') AND "previousRevision" IS NOT NULL AND "previousRevision" >= 0 AND "previousSnapshot" IS NOT NULL AND "nextRevision"::bigint="previousRevision"::bigint+1))),
  CONSTRAINT "TriggerBindingEvent_binding_fkey" FOREIGN KEY ("companyId","bindingId") REFERENCES "ChatbotTriggerBinding"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBindingEvent_campaign_fkey" FOREIGN KEY ("companyId","channelId","campaignId") REFERENCES "Campaign"("companyId","channelId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBindingEvent_version_fkey" FOREIGN KEY ("companyId","flowId","flowVersionId") REFERENCES "ChatbotFlowVersion"("companyId","flowId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "TriggerBindingEvent_actor_fkey" FOREIGN KEY ("companyId","actorUserId") REFERENCES "User"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX "TriggerBindingEvent_request_key" ON "ChatbotTriggerBindingEvent"("companyId","requestId");
CREATE UNIQUE INDEX "TriggerBindingEvent_revision_key" ON "ChatbotTriggerBindingEvent"("companyId","bindingId","nextRevision");
CREATE INDEX "TriggerBindingEvent_history_idx" ON "ChatbotTriggerBindingEvent"("companyId","bindingId","createdAt");

CREATE FUNCTION qevora_trigger_binding_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP='UPDATE' AND (NEW."companyId"<>OLD."companyId" OR NEW.id<>OLD.id OR
    NEW."createdByUserId"<>OLD."createdByUserId" OR NEW."createdAt"<>OLD."createdAt" OR
    OLD.state<>'CONFIGURED' OR NEW.revision::bigint<>OLD.revision::bigint+1) THEN
    RAISE EXCEPTION 'Invalid trigger binding transition' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' AND (NEW.revision<>0 OR NEW.state<>'CONFIGURED') THEN
    RAISE EXCEPTION 'Invalid trigger binding initialization' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "TriggerBinding_guard" BEFORE INSERT OR UPDATE ON "ChatbotTriggerBinding"
FOR EACH ROW EXECUTE FUNCTION qevora_trigger_binding_guard();

CREATE FUNCTION qevora_trigger_event_guard() RETURNS trigger AS $$
DECLARE b "ChatbotTriggerBinding"; previous "ChatbotTriggerBindingEvent";
BEGIN
  SELECT * INTO b FROM "ChatbotTriggerBinding" WHERE "companyId"=NEW."companyId" AND id=NEW."bindingId";
  IF NOT FOUND OR NEW."nextRevision"<>b.revision OR NEW."actorUserId"<>b."updatedByUserId" OR
    NEW."channelId"<>b."channelId" OR NEW."campaignId"<>b."campaignId" OR
    NEW."flowId"<>b."flowId" OR NEW."flowVersionId"<>b."flowVersionId" OR
    NEW.snapshot::jsonb<>(to_jsonb(b)-ARRAY['createdAt','updatedAt']) OR
    ((NEW.action='ARCHIVE') IS DISTINCT FROM (b.state='ARCHIVED')) THEN
    RAISE EXCEPTION 'Invalid trigger binding audit' USING ERRCODE='23514';
  END IF;
  IF NEW.action<>'CREATE' THEN
    SELECT * INTO previous FROM "ChatbotTriggerBindingEvent" WHERE "companyId"=NEW."companyId"
      AND "bindingId"=NEW."bindingId" AND "nextRevision"=NEW."previousRevision";
    IF NOT FOUND OR NEW."previousSnapshot"::jsonb<>previous.snapshot::jsonb THEN
      RAISE EXCEPTION 'Invalid trigger audit chain' USING ERRCODE='23514';
    END IF;
  END IF;
  NEW."auditTransactionId"=pg_current_xact_id()::text;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "TriggerBindingEvent_guard" BEFORE INSERT ON "ChatbotTriggerBindingEvent"
FOR EACH ROW EXECUTE FUNCTION qevora_trigger_event_guard();

CREATE FUNCTION qevora_trigger_binding_audited() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "ChatbotTriggerBindingEvent" e WHERE e."companyId"=NEW."companyId"
    AND e."bindingId"=NEW.id AND e."nextRevision"=NEW.revision AND e."auditTransactionId"=pg_current_xact_id()::text
    AND e.snapshot::jsonb=(to_jsonb(NEW)-ARRAY['createdAt','updatedAt'])
    AND (TG_OP='INSERT' OR e."previousSnapshot"::jsonb=(to_jsonb(OLD)-ARRAY['createdAt','updatedAt']))) THEN
    RAISE EXCEPTION 'Trigger binding audit required' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "TriggerBinding_audit_required" AFTER INSERT OR UPDATE ON "ChatbotTriggerBinding"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qevora_trigger_binding_audited();

CREATE FUNCTION qevora_trigger_history_protected() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Trigger binding history is immutable; archive instead' USING ERRCODE='23514'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER "TriggerBinding_no_delete" BEFORE DELETE ON "ChatbotTriggerBinding" FOR EACH ROW EXECUTE FUNCTION qevora_trigger_history_protected();
CREATE TRIGGER "TriggerBinding_no_truncate" BEFORE TRUNCATE ON "ChatbotTriggerBinding" FOR EACH STATEMENT EXECUTE FUNCTION qevora_trigger_history_protected();
CREATE TRIGGER "TriggerBindingEvent_immutable" BEFORE UPDATE OR DELETE ON "ChatbotTriggerBindingEvent" FOR EACH ROW EXECUTE FUNCTION qevora_trigger_history_protected();
CREATE TRIGGER "TriggerBindingEvent_no_truncate" BEFORE TRUNCATE ON "ChatbotTriggerBindingEvent" FOR EACH STATEMENT EXECUTE FUNCTION qevora_trigger_history_protected();
