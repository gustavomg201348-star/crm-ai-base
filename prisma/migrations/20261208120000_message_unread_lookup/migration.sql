-- Additive access path for explicit reads/counts of the unread subset; no historical DML.
CREATE INDEX CONCURRENTLY "Message_conversationId_direction_readAt_idx" ON "Message"("conversationId", "direction", "readAt");
