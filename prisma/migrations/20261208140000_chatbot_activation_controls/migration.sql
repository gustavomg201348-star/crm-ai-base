BEGIN;
-- AlterTable
ALTER TABLE "ChatbotSession" ADD COLUMN     "commercialActivationEventId" TEXT;

-- AlterTable
ALTER TABLE "Company" ADD COLUMN     "chatbotControlRevision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "genericChatbotCommercialEpoch" BIGINT NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ChatbotActivationControl" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "flowId" TEXT,
    "bindingId" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "epoch" BIGINT NOT NULL DEFAULT 0,
    "companyEpoch" BIGINT,
    "flowEpoch" BIGINT,
    "bindingEventId" TEXT,
    "authorizedAt" TIMESTAMP(3),
    "authorizedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChatbotActivationControl_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatbotActivationEvent" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "controlId" TEXT,
    "scope" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "reason" TEXT,
    "desiredEnabled" BOOLEAN NOT NULL,
    "previousRevision" INTEGER NOT NULL,
    "nextRevision" INTEGER NOT NULL,
    "previousEpoch" BIGINT NOT NULL,
    "nextEpoch" BIGINT NOT NULL,
    "previousSnapshot" TEXT NOT NULL,
    "snapshot" TEXT NOT NULL,
    "auditTransactionId" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatbotActivationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ChatbotActivationControl_companyId_scope_enabled_idx" ON "ChatbotActivationControl"("companyId", "scope", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "ChatbotActivationControl_companyId_id_key" ON "ChatbotActivationControl"("companyId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ChatbotActivationControl_companyId_flowId_key" ON "ChatbotActivationControl"("companyId", "flowId");

-- CreateIndex
CREATE UNIQUE INDEX "ChatbotActivationControl_companyId_bindingId_key" ON "ChatbotActivationControl"("companyId", "bindingId");

-- CreateIndex
CREATE INDEX "ChatbotActivationEvent_companyId_controlId_createdAt_id_idx" ON "ChatbotActivationEvent"("companyId", "controlId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ChatbotActivationEvent_companyId_createdAt_id_idx" ON "ChatbotActivationEvent"("companyId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ChatbotActivationEvent_companyId_id_key" ON "ChatbotActivationEvent"("companyId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ChatbotActivationEvent_companyId_requestId_key" ON "ChatbotActivationEvent"("companyId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "ChatbotActivation_binding_event_key" ON "ChatbotTriggerBindingEvent"("companyId", "bindingId", "id");

-- CreateIndex
CREATE INDEX "ChatbotSession_companyId_commercialActivationEventId_idx" ON "ChatbotSession"("companyId", "commercialActivationEventId");
CREATE INDEX "ChatbotActivation_session_recovery_idx" ON "ChatbotSession"("runtimeAdapter",status,"updatedAt",id);

-- AddForeignKey
ALTER TABLE "ChatbotActivationControl" ADD CONSTRAINT "ChatbotActivationControl_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotActivationControl" ADD CONSTRAINT "ChatbotActivationControl_companyId_flowId_fkey" FOREIGN KEY ("companyId", "flowId") REFERENCES "ChatbotFlow"("companyId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotActivationControl" ADD CONSTRAINT "ChatbotActivationControl_companyId_bindingId_fkey" FOREIGN KEY ("companyId", "bindingId") REFERENCES "ChatbotTriggerBinding"("companyId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotActivationControl" ADD CONSTRAINT "ChatbotActivationControl_companyId_bindingId_bindingEventI_fkey" FOREIGN KEY ("companyId", "bindingId", "bindingEventId") REFERENCES "ChatbotTriggerBindingEvent"("companyId", "bindingId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotActivationControl" ADD CONSTRAINT "ChatbotActivationControl_companyId_authorizedByUserId_fkey" FOREIGN KEY ("companyId", "authorizedByUserId") REFERENCES "User"("companyId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotActivationEvent" ADD CONSTRAINT "ChatbotActivationEvent_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotActivationEvent" ADD CONSTRAINT "ChatbotActivationEvent_companyId_controlId_fkey" FOREIGN KEY ("companyId", "controlId") REFERENCES "ChatbotActivationControl"("companyId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotActivationEvent" ADD CONSTRAINT "ChatbotActivationEvent_companyId_actorUserId_fkey" FOREIGN KEY ("companyId", "actorUserId") REFERENCES "User"("companyId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChatbotSession" ADD CONSTRAINT "ChatbotSession_companyId_commercialActivationEventId_fkey" FOREIGN KEY ("companyId", "commercialActivationEventId") REFERENCES "ChatbotActivationEvent"("companyId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;



ALTER TABLE "Company" ADD CONSTRAINT "ChatbotActivation_company_counters" CHECK ("chatbotControlRevision">=0 AND "genericChatbotCommercialEpoch">=0);
ALTER TABLE "ChatbotActivationControl" ADD CONSTRAINT "ChatbotActivation_control_values" CHECK (
 revision>=0 AND epoch>=0 AND ("companyEpoch" IS NULL OR "companyEpoch">=0) AND ("flowEpoch" IS NULL OR "flowEpoch">=0)
 AND ((scope='FLOW' AND "flowId" IS NOT NULL AND "bindingId" IS NULL AND "bindingEventId" IS NULL AND "flowEpoch" IS NULL)
  OR (scope='BINDING' AND "bindingId" IS NOT NULL AND "flowId" IS NULL))
 AND (( "authorizedAt" IS NULL)=("authorizedByUserId" IS NULL))
 AND (NOT enabled OR ("authorizedAt" IS NOT NULL AND "companyEpoch" IS NOT NULL AND
   (scope='FLOW' OR ("flowEpoch" IS NOT NULL AND "bindingEventId" IS NOT NULL)))));
ALTER TABLE "ChatbotActivationEvent" ADD CONSTRAINT "ChatbotActivation_event_values" CHECK (
 scope IN ('GENERAL','COMMERCIAL','FLOW','BINDING') AND kind IN ('CHANGE','NOOP')
 AND ((scope IN ('GENERAL','COMMERCIAL'))=("controlId" IS NULL))
 AND "previousRevision">=0 AND "nextRevision">=0 AND "previousEpoch">=0 AND "nextEpoch">=0
 AND fingerprint ~ '^[a-f0-9]{64}$' AND length("requestId") BETWEEN 1 AND 120 AND (reason IS NULL OR length(reason)<=500)
 AND ((kind='CHANGE' AND "nextRevision"::bigint="previousRevision"::bigint+1 AND "nextEpoch"::numeric BETWEEN "previousEpoch" AND "previousEpoch"::numeric+1)
  OR (kind='NOOP' AND "nextRevision"="previousRevision" AND "nextEpoch"="previousEpoch" AND "snapshot"::jsonb="previousSnapshot"::jsonb)));
CREATE UNIQUE INDEX "ChatbotActivation_company_revision" ON "ChatbotActivationEvent"("companyId","nextRevision") WHERE "controlId" IS NULL AND kind='CHANGE';
CREATE UNIQUE INDEX "ChatbotActivation_control_revision" ON "ChatbotActivationEvent"("companyId","controlId","nextRevision") WHERE "controlId" IS NOT NULL AND kind='CHANGE';

CREATE FUNCTION qevora_chatbot_pilot_released() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;

CREATE FUNCTION qevora_activation_snapshot(s jsonb, company boolean) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE WHEN company THEN jsonb_build_object(
 'id',s->>'id','general',s->'cltChatbotEnabled','commercial',s->'genericChatbotCommercialEnabled',
 'authorizedAt',to_char((s->>'genericChatbotCommercialAuthorizedAt')::timestamp,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'authorizedByUserId',s->>'genericChatbotCommercialAuthorizedByUserId','revision',s->'chatbotControlRevision','epoch',s->>'genericChatbotCommercialEpoch')
 ELSE jsonb_build_object('id',s->>'id','companyId',s->>'companyId','scope',s->>'scope','flowId',s->>'flowId','bindingId',s->>'bindingId',
 'enabled',s->'enabled','revision',s->'revision','epoch',s->>'epoch','companyEpoch',s->>'companyEpoch','flowEpoch',s->>'flowEpoch',
 'bindingEventId',s->>'bindingEventId','authorizedAt',to_char((s->>'authorizedAt')::timestamp,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'authorizedByUserId',s->>'authorizedByUserId') END
$$;

CREATE FUNCTION qevora_activation_mutation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE before jsonb; after jsonb; epoch_change boolean;
BEGIN
 IF TG_TABLE_NAME='Company' THEN
   IF TG_OP='INSERT' THEN
    IF NEW."chatbotControlRevision"<>0 OR NEW."genericChatbotCommercialEpoch"<>0 OR NEW."genericChatbotCommercialEnabled"
    THEN RAISE EXCEPTION 'ACTIVATION_INITIAL_STATE_REQUIRED'; END IF;
    RETURN NEW;
   END IF;
   before=qevora_activation_snapshot(to_jsonb(OLD),true);after=qevora_activation_snapshot(to_jsonb(NEW),true);
   IF after=before THEN RETURN NEW; END IF;
   epoch_change=NEW."genericChatbotCommercialEnabled" IS DISTINCT FROM OLD."genericChatbotCommercialEnabled"
     OR NEW."genericChatbotCommercialAuthorizedAt" IS DISTINCT FROM OLD."genericChatbotCommercialAuthorizedAt"
     OR NEW."genericChatbotCommercialAuthorizedByUserId" IS DISTINCT FROM OLD."genericChatbotCommercialAuthorizedByUserId"
     OR (OLD."cltChatbotEnabled" AND NOT NEW."cltChatbotEnabled");
   IF NEW.id<>OLD.id OR OLD."chatbotControlRevision"=2147483647 OR NEW."chatbotControlRevision"::bigint<>OLD."chatbotControlRevision"::bigint+1
     OR (after-ARRAY['revision','epoch'])=(before-ARRAY['revision','epoch'])
     OR NEW."genericChatbotCommercialEpoch"::numeric<>OLD."genericChatbotCommercialEpoch"::numeric+(CASE WHEN epoch_change THEN 1 ELSE 0 END)
     OR (NEW."genericChatbotCommercialEnabled" AND NOT NEW."cltChatbotEnabled")
   THEN RAISE EXCEPTION 'ACTIVATION_INVALID_COMPANY_TRANSITION'; END IF;
   IF NEW."genericChatbotCommercialEnabled" AND epoch_change AND (
     NEW."genericChatbotCommercialAuthorizedAt"<date_trunc('milliseconds',transaction_timestamp() AT TIME ZONE 'UTC')
     OR NEW."genericChatbotCommercialAuthorizedAt">clock_timestamp() AT TIME ZONE 'UTC')
   THEN RAISE EXCEPTION 'ACTIVATION_AUTHORIZATION_TIMESTAMP'; END IF;
 ELSE
   IF TG_OP='INSERT' THEN
     IF NEW.enabled OR NEW.revision<>0 OR NEW.epoch<>0 OR NEW."companyEpoch" IS NOT NULL OR NEW."flowEpoch" IS NOT NULL
       OR NEW."bindingEventId" IS NOT NULL OR NEW."authorizedAt" IS NOT NULL OR NEW."authorizedByUserId" IS NOT NULL
     THEN RAISE EXCEPTION 'ACTIVATION_INITIAL_STATE_REQUIRED'; END IF;
     RETURN NEW;
   END IF;
   before=qevora_activation_snapshot(to_jsonb(OLD),false);after=qevora_activation_snapshot(to_jsonb(NEW),false);
   IF ROW(NEW.id,NEW."companyId",NEW.scope,NEW."flowId",NEW."bindingId",NEW."createdAt")
    IS DISTINCT FROM ROW(OLD.id,OLD."companyId",OLD.scope,OLD."flowId",OLD."bindingId",OLD."createdAt")
   THEN RAISE EXCEPTION 'ACTIVATION_TARGET_IMMUTABLE'; END IF;
   IF after=before THEN RETURN NEW; END IF;
   IF OLD.revision=2147483647 OR NEW.revision::bigint<>OLD.revision::bigint+1 OR NEW.epoch::numeric<>OLD.epoch::numeric+1
    OR (after-ARRAY['revision','epoch'])=(before-ARRAY['revision','epoch'])
   THEN RAISE EXCEPTION 'ACTIVATION_INVALID_TRANSITION'; END IF;
   IF NEW.enabled AND (NEW."authorizedAt"<date_trunc('milliseconds',transaction_timestamp() AT TIME ZONE 'UTC')
     OR NEW."authorizedAt">clock_timestamp() AT TIME ZONE 'UTC'
     OR (OLD."authorizedAt" IS NOT NULL AND NEW."authorizedAt"<=OLD."authorizedAt"))
   THEN RAISE EXCEPTION 'ACTIVATION_AUTHORIZATION_TIMESTAMP'; END IF;
   IF NEW.enabled AND NOT EXISTS (SELECT 1 FROM "Company" p JOIN "User" u ON u.id=NEW."authorizedByUserId" AND u."companyId"=p.id AND u.role='ADMIN'
     WHERE p.id=NEW."companyId" AND p."cltChatbotEnabled" AND p."genericChatbotCommercialEnabled" AND NEW."companyEpoch"=p."genericChatbotCommercialEpoch")
   THEN RAISE EXCEPTION 'ACTIVATION_PARENT_REQUIRED'; END IF;
   IF NEW.enabled AND NEW.scope='FLOW' AND NOT EXISTS (SELECT 1 FROM "ChatbotFlow" f JOIN "ChatbotFlowVersion" v ON v.id=f."publishedVersionId" AND v."companyId"=f."companyId"
     WHERE f.id=NEW."flowId" AND f."companyId"=NEW."companyId" AND NOT f."isActive" AND f.id ~ '^visual-[a-z0-9]{25}$' AND v.status='PUBLISHED')
   THEN RAISE EXCEPTION 'ACTIVATION_VISUAL_FLOW_REQUIRED'; END IF;
   IF NEW.enabled AND NEW.scope='BINDING' AND NOT EXISTS (
    SELECT 1 FROM "ChatbotTriggerBinding" b JOIN "ChatbotTriggerBindingEvent" e ON e.id=NEW."bindingEventId" AND e."companyId"=b."companyId" AND e."bindingId"=b.id AND e."nextRevision"=b.revision
    JOIN "ChatbotActivationControl" f ON f."companyId"=b."companyId" AND f."flowId"=b."flowId" AND f.scope='FLOW' AND f.enabled
    WHERE b.id=NEW."bindingId" AND b."companyId"=NEW."companyId" AND b.state='CONFIGURED' AND f."companyEpoch"=NEW."companyEpoch" AND f.epoch=NEW."flowEpoch")
   THEN RAISE EXCEPTION 'ACTIVATION_BINDING_PARENT_REQUIRED'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER zz_chatbot_activation_company_transition BEFORE UPDATE OF id,"cltChatbotEnabled","genericChatbotCommercialEnabled",
 "genericChatbotCommercialAuthorizedAt","genericChatbotCommercialAuthorizedByUserId","chatbotControlRevision","genericChatbotCommercialEpoch" ON "Company"
 FOR EACH ROW EXECUTE FUNCTION qevora_activation_mutation_guard();
CREATE TRIGGER zz_chatbot_activation_company_initial BEFORE INSERT ON "Company" FOR EACH ROW EXECUTE FUNCTION qevora_activation_mutation_guard();
CREATE TRIGGER chatbot_activation_control_transition BEFORE INSERT OR UPDATE ON "ChatbotActivationControl" FOR EACH ROW EXECUTE FUNCTION qevora_activation_mutation_guard();

CREATE FUNCTION qevora_activation_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actual jsonb; target_scope text;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM "User" WHERE id=NEW."actorUserId" AND "companyId"=NEW."companyId" AND role='ADMIN')
 THEN RAISE EXCEPTION 'ACTIVATION_ADMIN_REQUIRED'; END IF;
 IF NEW."controlId" IS NULL THEN
  SELECT qevora_activation_snapshot(to_jsonb(p),true) INTO actual FROM "Company" p WHERE p.id=NEW."companyId";
  IF (NEW.snapshot::jsonb->>(CASE WHEN NEW.scope='GENERAL' THEN 'general' ELSE 'commercial' END))::boolean IS DISTINCT FROM NEW."desiredEnabled"
  THEN RAISE EXCEPTION 'ACTIVATION_EVENT_STATE_MISMATCH'; END IF;
 ELSE
  SELECT qevora_activation_snapshot(to_jsonb(c),false),c.scope INTO actual,target_scope FROM "ChatbotActivationControl" c
   WHERE c.id=NEW."controlId" AND c."companyId"=NEW."companyId";
  IF NEW.scope<>target_scope OR (NEW.snapshot::jsonb->>'enabled')::boolean IS DISTINCT FROM NEW."desiredEnabled"
  THEN RAISE EXCEPTION 'ACTIVATION_EVENT_STATE_MISMATCH'; END IF;
 END IF;
 IF actual IS NULL OR NEW.snapshot::jsonb<>actual OR (actual->>'revision')::integer<>NEW."nextRevision"
  OR (actual->>'epoch')::bigint<>NEW."nextEpoch" OR (NEW."previousSnapshot"::jsonb->>'revision')::integer<>NEW."previousRevision"
  OR (NEW."previousSnapshot"::jsonb->>'epoch')::bigint<>NEW."previousEpoch"
 THEN RAISE EXCEPTION 'ACTIVATION_EVENT_STATE_MISMATCH'; END IF;
 IF NEW.kind='CHANGE' AND NEW."desiredEnabled" AND NEW.scope<>'GENERAL'
   AND actual->>'authorizedByUserId' IS DISTINCT FROM NEW."actorUserId"
 THEN RAISE EXCEPTION 'ACTIVATION_EVENT_ACTOR_MISMATCH'; END IF;
 IF NEW."controlId" IS NULL AND NEW.kind='CHANGE' AND (
   (NEW.scope='GENERAL' AND (
     (NEW."desiredEnabled" AND NEW.snapshot::jsonb->'commercial' IS DISTINCT FROM NEW."previousSnapshot"::jsonb->'commercial')
     OR NEW.snapshot::jsonb->'authorizedAt' IS DISTINCT FROM NEW."previousSnapshot"::jsonb->'authorizedAt'
     OR NEW.snapshot::jsonb->'authorizedByUserId' IS DISTINCT FROM NEW."previousSnapshot"::jsonb->'authorizedByUserId'))
   OR (NEW.scope='COMMERCIAL' AND NEW.snapshot::jsonb->'general' IS DISTINCT FROM NEW."previousSnapshot"::jsonb->'general'))
 THEN RAISE EXCEPTION 'ACTIVATION_EVENT_SCOPE_MISMATCH'; END IF;
 NEW."auditTransactionId"=pg_current_xact_id()::text;
 NEW."createdAt"=clock_timestamp() AT TIME ZONE 'UTC';
 RETURN NEW;
END $$;
CREATE TRIGGER chatbot_activation_event_insert BEFORE INSERT ON "ChatbotActivationEvent" FOR EACH ROW EXECUTE FUNCTION qevora_activation_event_guard();

CREATE FUNCTION qevora_activation_audited() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE before jsonb; after jsonb; cid text; is_company boolean;
BEGIN
 is_company=TG_TABLE_NAME='Company';
 IF is_company THEN cid=NEW.id; ELSE cid=NEW."companyId"; END IF;
 before=qevora_activation_snapshot(to_jsonb(OLD),is_company);after=qevora_activation_snapshot(to_jsonb(NEW),is_company);
 IF after=before THEN RETURN NULL; END IF;
 IF NOT EXISTS (SELECT 1 FROM "ChatbotActivationEvent" e WHERE e."companyId"=cid AND e.kind='CHANGE'
   AND e."controlId" IS NOT DISTINCT FROM (CASE WHEN is_company THEN NULL::text ELSE NEW.id END)
   AND e."auditTransactionId"=pg_current_xact_id()::text AND e."previousSnapshot"::jsonb=before AND e.snapshot::jsonb=after)
 THEN RAISE EXCEPTION 'ACTIVATION_AUDIT_REQUIRED'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER chatbot_activation_company_audited AFTER UPDATE ON "Company" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qevora_activation_audited();
CREATE CONSTRAINT TRIGGER chatbot_activation_control_audited AFTER UPDATE ON "ChatbotActivationControl" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qevora_activation_audited();

CREATE FUNCTION qevora_activation_history_retained() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ACTIVATION_HISTORY_RETAINED'; END $$;
CREATE TRIGGER chatbot_activation_event_immutable BEFORE UPDATE OR DELETE ON "ChatbotActivationEvent" FOR EACH ROW EXECUTE FUNCTION qevora_activation_history_retained();
CREATE TRIGGER chatbot_activation_event_no_truncate BEFORE TRUNCATE ON "ChatbotActivationEvent" FOR EACH STATEMENT EXECUTE FUNCTION qevora_activation_history_retained();
CREATE TRIGGER chatbot_activation_control_no_delete BEFORE DELETE ON "ChatbotActivationControl" FOR EACH ROW EXECUTE FUNCTION qevora_activation_history_retained();
CREATE TRIGGER chatbot_activation_control_no_truncate BEFORE TRUNCATE ON "ChatbotActivationControl" FOR EACH STATEMENT EXECUTE FUNCTION qevora_activation_history_retained();

CREATE FUNCTION qevora_chatbot_activation_allowed(s jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT qevora_chatbot_pilot_released() AND EXISTS (
  SELECT 1 FROM "Company" p
  JOIN "ChatbotTriggerBindingEvent" be ON be.id=s->>'commercialBindingEventId' AND be."companyId"=p.id AND be."flowId"=s->>'flowId'
  JOIN "ChatbotTriggerBinding" b ON b.id=be."bindingId" AND b."companyId"=p.id AND b.state='CONFIGURED' AND b.revision=be."nextRevision"
  JOIN "ChatbotActivationControl" f ON f."companyId"=p.id AND f.scope='FLOW' AND f."flowId"=s->>'flowId' AND f.enabled
  JOIN "ChatbotActivationControl" c ON c."companyId"=p.id AND c.scope='BINDING' AND c."bindingId"=b.id AND c.enabled AND c."bindingEventId"=be.id
  JOIN "ChatbotActivationEvent" e ON e.id=s->>'commercialActivationEventId' AND e."companyId"=p.id AND e."controlId"=c.id AND e.kind='CHANGE' AND e."desiredEnabled"
   AND e."nextRevision"=c.revision AND e."nextEpoch"=c.epoch AND e.snapshot::jsonb=qevora_activation_snapshot(to_jsonb(c),false)
  JOIN "ConversationInboundEvent" ie ON ie.id=s->>'commercialInboundEventId' AND ie."companyId"=p.id
  JOIN "ChatbotReplyCorrelation" r ON r."inboundMessageId"=ie."messageId" AND r."companyId"=p.id
  JOIN "Message" source ON source.id=r."sourceMessageId"
  WHERE p.id=s->>'companyId' AND p."cltChatbotEnabled" AND p."genericChatbotCommercialEnabled"
   AND p."genericChatbotCommercialAuthorizedAt"=(s->>'commercialAuthorizedAt')::timestamp
   AND f."companyEpoch"=p."genericChatbotCommercialEpoch" AND c."companyEpoch"=p."genericChatbotCommercialEpoch" AND c."flowEpoch"=f.epoch
   AND source."createdAt">f."authorizedAt" AND source."createdAt">c."authorizedAt"
 );
$$;
CREATE FUNCTION qevora_chatbot_activation_dispatch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s "ChatbotSession";
BEGIN
 IF TG_TABLE_NAME='ChatbotSession' THEN
  IF TG_OP='INSERT' AND NEW."runtimeAdapter"='GENERIC_COMMERCIAL_V1' THEN
   PERFORM 1 FROM "Company" WHERE id=NEW."companyId" FOR SHARE;
   PERFORM c.id FROM "ChatbotActivationControl" c JOIN "ChatbotTriggerBindingEvent" e ON e."companyId"=c."companyId"
    WHERE e.id=NEW."commercialBindingEventId" AND c."companyId"=NEW."companyId" AND (c."flowId"=NEW."flowId" OR c."bindingId"=e."bindingId")
    ORDER BY c.scope DESC,c.id FOR SHARE OF c;
  END IF;
  IF TG_OP='UPDATE' AND NEW."commercialActivationEventId" IS DISTINCT FROM OLD."commercialActivationEventId"
  THEN RAISE EXCEPTION 'ACTIVATION_SESSION_EVIDENCE_IMMUTABLE'; END IF;
  IF TG_OP='INSERT' AND NEW."runtimeAdapter"='GENERIC_COMMERCIAL_V1' AND NOT qevora_chatbot_activation_allowed(to_jsonb(NEW))
  THEN RAISE EXCEPTION 'ACTIVATION_EXECUTION_BLOCKED'; END IF;
  IF NEW."runtimeAdapter" IS DISTINCT FROM 'GENERIC_COMMERCIAL_V1' AND NEW."commercialActivationEventId" IS NOT NULL
  THEN RAISE EXCEPTION 'ACTIVATION_ADAPTER_SCOPE'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.origin<>'CHATBOT_GENERIC_COMMERCIAL' OR NEW.status NOT IN ('PREPARED','RESERVED','DISPATCHING') THEN RETURN NEW; END IF;
 SELECT * INTO s FROM "ChatbotSession" WHERE id=NEW.payload::jsonb->>'sessionId' AND "companyId"=NEW."companyId" AND "channelId"=NEW."channelId" AND "conversationId"=NEW."conversationId";
 PERFORM 1 FROM "Company" WHERE id=NEW."companyId" FOR SHARE;
 PERFORM c.id FROM "ChatbotActivationControl" c JOIN "ChatbotTriggerBindingEvent" e ON e."companyId"=c."companyId"
  WHERE e.id=s."commercialBindingEventId" AND c."companyId"=NEW."companyId" AND (c."flowId"=s."flowId" OR c."bindingId"=e."bindingId")
  ORDER BY c.scope DESC,c.id FOR SHARE OF c;
 IF s.id IS NULL OR NOT qevora_chatbot_activation_allowed(to_jsonb(s)) THEN RAISE EXCEPTION 'ACTIVATION_EXECUTION_BLOCKED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER zz_chatbot_activation_session_guard BEFORE INSERT OR UPDATE ON "ChatbotSession" FOR EACH ROW EXECUTE FUNCTION qevora_chatbot_activation_dispatch_guard();
CREATE TRIGGER chatbot_activation_dispatch_guard BEFORE INSERT OR UPDATE OF status ON "OutboundOperation" FOR EACH ROW EXECUTE FUNCTION qevora_chatbot_activation_dispatch_guard();

CREATE FUNCTION qevora_chatbot_activation_authority_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s "ChatbotSession";
BEGIN
 IF NEW.state<>'CHATBOT' THEN RETURN NEW; END IF;
 SELECT * INTO s FROM "ChatbotSession" WHERE "companyId"=NEW."companyId" AND "channelId"=NEW."channelId"
  AND "conversationId"=NEW."conversationId" AND "contactId"=NEW."contactId" AND "activeConversationId"=NEW."conversationId"
  AND status='ACTIVE' AND "runtimeAdapter"='GENERIC_COMMERCIAL_V1';
 IF s.id IS NULL THEN RETURN NEW; END IF;
 PERFORM 1 FROM "Company" WHERE id=NEW."companyId" FOR SHARE;
 IF NOT qevora_chatbot_activation_allowed(to_jsonb(s)) THEN RAISE EXCEPTION 'ACTIVATION_EXECUTION_BLOCKED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER zz_chatbot_activation_authority_guard BEFORE INSERT OR UPDATE OF state,generation ON "ConversationAuthority"
 FOR EACH ROW EXECUTE FUNCTION qevora_chatbot_activation_authority_guard();

COMMIT;
