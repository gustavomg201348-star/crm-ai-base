CREATE TABLE "ChatbotVisualDraft" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "layout" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "archivedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ChatbotVisualDraft_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ChatbotVisualDraft_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "ChatbotVisualDraft_companyId_archivedAt_id_idx" ON "ChatbotVisualDraft"("companyId", "archivedAt", "id");
