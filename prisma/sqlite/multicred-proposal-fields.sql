-- Apply once to an existing SQLite database, before the new application.
-- New databases can use the matching Prisma schema; this file also adds checks.
ALTER TABLE "Proposal" ADD COLUMN "grossAmount" DECIMAL CHECK (
  "grossAmount" IS NULL OR "grossAmount" BETWEEN 0 AND 90071992547409.91
);
ALTER TABLE "Proposal" ADD COLUMN "endorsementDate" TEXT CHECK (
  "endorsementDate" IS NULL OR (
    length("endorsementDate") = 10
    AND "endorsementDate" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND substr("endorsementDate", 1, 4) BETWEEN '0001' AND '9999'
    AND CAST(substr("endorsementDate", 6, 2) AS INTEGER) BETWEEN 1 AND 12
    AND CAST(substr("endorsementDate", 9, 2) AS INTEGER) BETWEEN 1 AND CASE
      WHEN CAST(substr("endorsementDate", 6, 2) AS INTEGER) IN (4,6,9,11) THEN 30
      WHEN substr("endorsementDate", 6, 2) = '02' THEN CASE
        WHEN CAST(substr("endorsementDate", 1, 4) AS INTEGER) % 4 = 0
          AND (CAST(substr("endorsementDate", 1, 4) AS INTEGER) % 100 <> 0
            OR CAST(substr("endorsementDate", 1, 4) AS INTEGER) % 400 = 0) THEN 29 ELSE 28 END
      ELSE 31 END
  )
);
CREATE INDEX "Proposal_companyId_endorsementDate_idx" ON "Proposal"("companyId", "endorsementDate");
