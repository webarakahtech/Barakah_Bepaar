-- TAX-CLASS-01-A Step 1 (Schema DDL Only)
-- Adds tax_classification with explicit unresolved default ('UNCLASSIFIED').
-- Safe to run independently; never guesses classifications from display names.

ALTER TABLE tax_slabs
  ADD COLUMN IF NOT EXISTS tax_classification VARCHAR(24) NOT NULL DEFAULT 'UNCLASSIFIED' AFTER cess;
