-- Measured keyset access path, including equal-timestamp tie-breaking. No history DML.
CREATE INDEX CONCURRENTLY "Message_history_order_idx" ON "Message"("conversationId", "createdAt", "id");
