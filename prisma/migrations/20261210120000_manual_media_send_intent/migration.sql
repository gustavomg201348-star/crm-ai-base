CREATE TABLE "ManualMediaSendIntent" (
 "id" TEXT PRIMARY KEY, "companyId" TEXT NOT NULL, "actorUserId" TEXT NOT NULL, "intentId" TEXT NOT NULL,
 "channelId" TEXT NOT NULL, "conversationId" TEXT NOT NULL, "contactId" TEXT NOT NULL,
 "fingerprint" TEXT NOT NULL, "contentDigest" TEXT NOT NULL, "destinationDigest" TEXT NOT NULL, "channelDigest" TEXT NOT NULL,
 "fileName" TEXT NOT NULL, "mimeType" TEXT NOT NULL, "byteSize" INTEGER NOT NULL, "recordedAudio" BOOLEAN NOT NULL DEFAULT false,
 "caption" TEXT NOT NULL, "snapshot" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'PREPARED',
 "uploadAttempts" INTEGER NOT NULL DEFAULT 0, "uploadToken" TEXT, "uploadLeaseUntil" TIMESTAMP(3),
 "mediaId" TEXT, "uploadedAt" TIMESTAMP(3), "preparedFileName" TEXT, "preparedMimeType" TEXT, "mediaType" TEXT,
 "attempts" INTEGER NOT NULL DEFAULT 0, "dispatchToken" TEXT, "dispatchStartedAt" TIMESTAMP(3),
 "providerMessageId" TEXT, "messageId" TEXT, "lastErrorCode" TEXT,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
 FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
 FOREIGN KEY ("companyId","actorUserId") REFERENCES "User"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
 FOREIGN KEY ("companyId","channelId") REFERENCES "Channel"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
 FOREIGN KEY ("companyId","contactId") REFERENCES "Contact"("companyId","id") ON DELETE RESTRICT ON UPDATE NO ACTION,
 FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
 FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
 CONSTRAINT "ManualMediaSendIntent_state_check" CHECK (
  "status" IN ('PREPARED','UPLOADING','UPLOADED','DISPATCHING','UNKNOWN','ACCEPTED','COMPLETED')
  AND "byteSize" BETWEEN 1 AND 16777216 AND "attempts" >= 0 AND "uploadAttempts" >= 0
  AND ("status" <> 'UPLOADING' OR ("uploadToken" IS NOT NULL AND "uploadLeaseUntil" IS NOT NULL))
  AND ("status" NOT IN ('UPLOADED','DISPATCHING','UNKNOWN','ACCEPTED','COMPLETED') OR
   ("mediaId" IS NOT NULL AND "uploadedAt" IS NOT NULL AND "preparedFileName" IS NOT NULL AND "preparedMimeType" IS NOT NULL AND "mediaType" IS NOT NULL))
  AND ("status" NOT IN ('DISPATCHING','UNKNOWN','ACCEPTED','COMPLETED') OR ("dispatchToken" IS NOT NULL AND "dispatchStartedAt" IS NOT NULL AND "attempts" > 0))
  AND ("status" NOT IN ('ACCEPTED','COMPLETED') OR "providerMessageId" IS NOT NULL)
  AND ("providerMessageId" IS NULL OR "status" IN ('ACCEPTED','COMPLETED'))
  AND ("messageId" IS NULL OR "status" = 'COMPLETED')
  AND ("status" <> 'COMPLETED' OR "messageId" IS NOT NULL))
);
CREATE UNIQUE INDEX "ManualMediaSendIntent_companyId_intentId_key" ON "ManualMediaSendIntent"("companyId","intentId");
CREATE UNIQUE INDEX "ManualMediaSendIntent_companyId_channelId_providerMessageId_key" ON "ManualMediaSendIntent"("companyId","channelId","providerMessageId");
CREATE UNIQUE INDEX "ManualMediaSendIntent_messageId_key" ON "ManualMediaSendIntent"("messageId");
CREATE INDEX "ManualMediaSendIntent_companyId_conversationId_status_idx" ON "ManualMediaSendIntent"("companyId","conversationId","status");
CREATE FUNCTION manual_media_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF (NEW."companyId",NEW."actorUserId",NEW."intentId",NEW."channelId",NEW."conversationId",NEW."contactId",NEW.fingerprint,NEW."contentDigest",NEW."destinationDigest",NEW."channelDigest",NEW."fileName",NEW."mimeType",NEW."byteSize",NEW."recordedAudio",NEW.caption,NEW.snapshot)
   IS DISTINCT FROM (OLD."companyId",OLD."actorUserId",OLD."intentId",OLD."channelId",OLD."conversationId",OLD."contactId",OLD.fingerprint,OLD."contentDigest",OLD."destinationDigest",OLD."channelDigest",OLD."fileName",OLD."mimeType",OLD."byteSize",OLD."recordedAudio",OLD.caption,OLD.snapshot)
   OR (OLD."providerMessageId" IS NOT NULL AND NEW."providerMessageId" IS DISTINCT FROM OLD."providerMessageId")
   OR (OLD.status IN ('DISPATCHING','UNKNOWN','ACCEPTED','COMPLETED') AND (NEW."mediaId",NEW."preparedFileName",NEW."preparedMimeType",NEW."mediaType") IS DISTINCT FROM (OLD."mediaId",OLD."preparedFileName",OLD."preparedMimeType",OLD."mediaType"))
   OR (OLD.status = 'COMPLETED' AND (NEW.status,NEW."messageId") IS DISTINCT FROM (OLD.status,OLD."messageId"))
   OR (OLD.status IN ('DISPATCHING','UNKNOWN','ACCEPTED','COMPLETED') AND NEW.status <> 'UPLOADED' AND NEW."dispatchToken" IS DISTINCT FROM OLD."dispatchToken")
   THEN RAISE EXCEPTION 'MANUAL_MEDIA_INTENT_IMMUTABLE'; END IF;
  IF NOT (NEW.status = OLD.status OR OLD.status = 'PREPARED' AND NEW.status = 'UPLOADING'
   OR OLD.status = 'UPLOADING' AND NEW.status IN ('PREPARED','UPLOADED')
   OR OLD.status = 'UPLOADED' AND NEW.status IN ('UPLOADING','DISPATCHING')
   OR OLD.status = 'DISPATCHING' AND NEW.status IN ('UPLOADED','UNKNOWN','ACCEPTED')
   OR OLD.status = 'UNKNOWN' AND NEW.status = 'ACCEPTED' OR OLD.status = 'ACCEPTED' AND NEW.status = 'COMPLETED')
   THEN RAISE EXCEPTION 'MANUAL_MEDIA_INTENT_TRANSITION'; END IF;
  IF OLD.status = 'UPLOADING' AND NEW.status = 'UPLOADING' AND NEW."uploadToken" IS DISTINCT FROM OLD."uploadToken" AND OLD."uploadLeaseUntil" > clock_timestamp()
   THEN RAISE EXCEPTION 'MANUAL_MEDIA_UPLOAD_ACTIVE'; END IF;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM "Conversation" c JOIN "Contact" p ON p.id=c."contactId"
  WHERE c.id=NEW."conversationId" AND c."contactId"=NEW."contactId" AND p."companyId"=NEW."companyId" AND (c."channelId" IS NULL OR c."channelId"=NEW."channelId"))
  THEN RAISE EXCEPTION 'MANUAL_MEDIA_INTENT_SCOPE'; END IF;
 IF NEW."messageId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Message" m WHERE m.id=NEW."messageId" AND m."conversationId"=NEW."conversationId" AND m.direction='outbound' AND m."providerMessageId"=NEW."providerMessageId")
  THEN RAISE EXCEPTION 'MANUAL_MEDIA_INTENT_MESSAGE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "ManualMediaSendIntent_guard" BEFORE INSERT OR UPDATE ON "ManualMediaSendIntent" FOR EACH ROW EXECUTE FUNCTION manual_media_intent_guard();
