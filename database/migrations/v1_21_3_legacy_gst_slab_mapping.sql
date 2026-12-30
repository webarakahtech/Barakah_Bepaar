-- Barakah Bepaar v1.21.3 Migration: Confirmed Legacy GST Slab Mapping (T1 -> TAX-5, T4 -> TAX-18)
-- Safe & Idempotent:
--   1. Only maps legacy 'T1' -> 'TAX-5' when 'T1' is NOT in tax_slabs and 'TAX-5' exists as 5% TAXABLE.
--   2. Only maps legacy 'T4' -> 'TAX-18' when 'T4' is NOT in tax_slabs and 'TAX-18' exists as 18% TAXABLE.
--   3. Preserves all uncertain/unassigned slabs ('TAX-0', '', custom slabs) and all historical invoices/bill_items/bill_metadata untouched.
--   4. Nested Sub-Master variants inside products.extra_rates_json are additionally normalized atomically via PHP ensure_legacy_gst_slab_mappings() on first API boot.

UPDATE products
SET tax_slab_id = 'TAX-5'
WHERE UPPER(TRIM(COALESCE(tax_slab_id, ''))) = 'T1'
  AND NOT EXISTS (
    SELECT 1 FROM tax_slabs ts_legacy WHERE UPPER(TRIM(ts_legacy.id)) = 'T1'
  )
  AND EXISTS (
    SELECT 1 FROM tax_slabs ts_target
    WHERE UPPER(TRIM(ts_target.id)) = 'TAX-5'
      AND ABS((ts_target.cgst + ts_target.sgst + ts_target.cess) - 5.00) < 0.001
      AND UPPER(TRIM(ts_target.tax_classification)) = 'TAXABLE'
  );

UPDATE products
SET tax_slab_id = 'TAX-18'
WHERE UPPER(TRIM(COALESCE(tax_slab_id, ''))) = 'T4'
  AND NOT EXISTS (
    SELECT 1 FROM tax_slabs ts_legacy WHERE UPPER(TRIM(ts_legacy.id)) = 'T4'
  )
  AND EXISTS (
    SELECT 1 FROM tax_slabs ts_target
    WHERE UPPER(TRIM(ts_target.id)) = 'TAX-18'
      AND ABS((ts_target.cgst + ts_target.sgst + ts_target.cess) - 18.00) < 0.001
      AND UPPER(TRIM(ts_target.tax_classification)) = 'TAXABLE'
  );
