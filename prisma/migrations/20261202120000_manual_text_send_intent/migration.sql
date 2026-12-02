CREATE TABLE "ManualTextSendIntent" (
  "id" TEXT PRIMARY KEY, "companyId" TEXT NOT NULL, "actorUserId" TEXT NOT NULL,
  "intentId" TEXT NOT NULL, "channelId" TEXT NOT NULL, "conversationId" TEXT, "contactId" TEXT,
  "fingerprint" TEXT NOT NULL, "destinationDigest" TEXT NOT NULL, "body" TEXT NOT NULL, "replySnapshot" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PREPARED', "attempts" INTEGER NOT NULL DEFAULT 0,
  "dispatchToken" TEXT, "dispatchStartedAt" TIMESTAMP(3), "providerMessageId" TEXT,
  "messageId" TEXT, "lastErrorCode" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  FOREIGN KEY ("companyId","actorUserId") REFERENCES "User"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  FOREIGN KEY ("companyId","channelId") REFERENCES "Channel"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  FOREIGN KEY ("companyId","contactId") REFERENCES "Contact"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "ManualTextSendIntent_state_check" CHECK (
    "status" IN ('PREPARED','DISPATCHING','ACCEPTED','COMPLETED','UNKNOWN') AND "attempts" >= 0
    AND ("status" = 'PREPARED' OR ("conversationId" IS NOT NULL AND "contactId" IS NOT NULL AND "dispatchToken" IS NOT NULL))
    AND ("status" NOT IN ('ACCEPTED','COMPLETED') OR "providerMessageId" IS NOT NULL)
    AND ("status" <> 'COMPLETED' OR "messageId" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "ManualTextSendIntent_companyId_intentId_key" ON "ManualTextSendIntent"("companyId","intentId");
CREATE UNIQUE INDEX "ManualTextSendIntent_companyId_channelId_providerMessageId_key" ON "ManualTextSendIntent"("companyId","channelId","providerMessageId");
CREATE UNIQUE INDEX "ManualTextSendIntent_messageId_key" ON "ManualTextSendIntent"("messageId");
CREATE INDEX "ManualTextSendIntent_companyId_conversationId_status_idx" ON "ManualTextSendIntent"("companyId","conversationId","status");

CREATE FUNCTION manual_text_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW."companyId",NEW."actorUserId",NEW."intentId",NEW."channelId",NEW.fingerprint,NEW."destinationDigest",NEW.body)
       IS DISTINCT FROM (OLD."companyId",OLD."actorUserId",OLD."intentId",OLD."channelId",OLD.fingerprint,OLD."destinationDigest",OLD.body)
       OR (OLD."conversationId" IS NOT NULL AND (NEW."conversationId",NEW."contactId",NEW."replySnapshot") IS DISTINCT FROM (OLD."conversationId",OLD."contactId",OLD."replySnapshot"))
       OR (OLD."providerMessageId" IS NOT NULL AND NEW."providerMessageId" IS DISTINCT FROM OLD."providerMessageId")
       OR (OLD.status = 'COMPLETED' AND (NEW.status,NEW."messageId") IS DISTINCT FROM (OLD.status,OLD."messageId")) THEN
      RAISE EXCEPTION 'MANUAL_TEXT_INTENT_IMMUTABLE';
    END IF;
    IF NOT (NEW.status = OLD.status OR OLD.status = 'PREPARED' AND NEW.status = 'DISPATCHING'
      OR OLD.status = 'DISPATCHING' AND NEW.status IN ('PREPARED','ACCEPTED','UNKNOWN')
      OR OLD.status = 'UNKNOWN' AND NEW.status = 'ACCEPTED'
      OR OLD.status = 'ACCEPTED' AND NEW.status = 'COMPLETED') THEN
      RAISE EXCEPTION 'MANUAL_TEXT_INTENT_TRANSITION';
    END IF;
  END IF;
  IF NEW."conversationId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId"
    WHERE c.id=NEW."conversationId" AND c."contactId"=NEW."contactId" AND p."companyId"=NEW."companyId"
      AND (c."channelId" IS NULL OR c."channelId"=NEW."channelId")
  ) THEN RAISE EXCEPTION 'MANUAL_TEXT_INTENT_SCOPE'; END IF;
  IF NEW."messageId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Message" m WHERE m.id=NEW."messageId" AND m."conversationId"=NEW."conversationId"
      AND m.direction='outbound' AND m."providerMessageId"=NEW."providerMessageId"
  ) THEN RAISE EXCEPTION 'MANUAL_TEXT_INTENT_MESSAGE'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ManualTextSendIntent_guard" BEFORE INSERT OR UPDATE ON "ManualTextSendIntent"
FOR EACH ROW EXECUTE FUNCTION manual_text_intent_guard();
