-- TAX-CLASS-01-A Step 2 (Deterministic Idempotent Backfill Only)
-- Safe to re-run after manual classification edits or after interrupted DDL recovery:
--   1. Only unresolved/empty/NULL rows with (cgst + sgst + cess) > 0 become 'TAXABLE'.
--   2. Zero-rate (<= 0%) rows NEVER overwrite existing valid classifications (EXEMPT, NIL_RATED, ZERO_RATED, NON_GST).
--   3. Zero-rate rows missing/unresolved or left in invalid legacy 'TAXABLE' default become 'UNCLASSIFIED' (Requires Review).
--   4. Zero display-name guessing (LOWER(name) LIKE ... is forbidden).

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
