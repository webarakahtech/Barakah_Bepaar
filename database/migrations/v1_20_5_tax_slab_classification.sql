-- Combined v1.20.5 migration (separated DDL + deterministic idempotent backfill)
-- Prefer running _schema.sql then _backfill.sql separately in production maintenance windows;
-- running this combined file twice or after crash-between-steps preserves all valid manual classifications.

-- Step 1: Schema DDL
ALTER TABLE tax_slabs
  ADD COLUMN IF NOT EXISTS tax_classification VARCHAR(24) NOT NULL DEFAULT 'UNCLASSIFIED' AFTER cess;

-- Step 2: Deterministic Idempotent Backfill (never infers from display names; never overwrites valid zero-rate rows)
UPDATE tax_slabs
SET tax_classification = CASE
  WHEN (cgst + sgst + cess) > 0 THEN 'TAXABLE'
  ELSE 'UNCLASSIFIED'
END
WHERE tax_classification IS NULL
   OR TRIM(tax_classification) = ''
   OR UPPER(TRIM(tax_classification)) IN ('UNCLASSIFIED', 'REQUIRES_REVIEW');

UPDATE tax_slabs
SET tax_classification = 'UNCLASSIFIED'
WHERE (cgst + sgst + cess) <= 0
  AND UPPER(TRIM(tax_classification)) = 'TAXABLE';
