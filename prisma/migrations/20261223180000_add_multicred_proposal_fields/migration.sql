-- Nullable, independent fields. No defaults, data updates or legacy backfill.
ALTER TABLE "Proposal"
  ADD COLUMN "grossAmount" DECIMAL(18,2),
  ADD COLUMN "endorsementDate" TEXT,
  ADD CONSTRAINT "Proposal_grossAmount_check" CHECK (
    "grossAmount" IS NULL OR "grossAmount" BETWEEN 0 AND 90071992547409.91
  ),
  ADD CONSTRAINT "Proposal_endorsementDate_check" CHECK (
    "endorsementDate" IS NULL OR (
      "endorsementDate" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND substring("endorsementDate", 1, 4) BETWEEN '0001' AND '9999'
      AND to_char("endorsementDate"::date, 'YYYY-MM-DD') = "endorsementDate"
    )
  );

CREATE INDEX "Proposal_companyId_endorsementDate_idx" ON "Proposal"("companyId", "endorsementDate");
