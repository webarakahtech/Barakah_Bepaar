-- Phase 0 / Release Closure (v1.20.5): Persist explicit taxClassification on tax_slabs (TAX-CLASS-01)
-- Safe & backward-compatible DDL for MariaDB / Hostinger production.

ALTER TABLE tax_slabs
  ADD COLUMN IF NOT EXISTS tax_classification VARCHAR(24) NOT NULL DEFAULT 'TAXABLE' AFTER cess;

UPDATE tax_slabs
SET tax_classification = CASE
  WHEN (cgst + sgst + cess) > 0 THEN 'TAXABLE'
  WHEN LOWER(name) LIKE '%non-gst%' OR LOWER(name) LIKE '%non gst%' THEN 'NON_GST'
  WHEN LOWER(name) LIKE '%nil%' THEN 'NIL_RATED'
  WHEN LOWER(name) LIKE '%zero%' THEN 'ZERO_RATED'
  ELSE 'EXEMPT'
END
WHERE (cgst + sgst + cess) <= 0 OR tax_classification = '' OR tax_classification IS NULL;
