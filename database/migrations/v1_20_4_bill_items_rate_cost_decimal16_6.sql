-- ============================================================================
-- Barakah Bepaar v1.20.4 Migration (DB-01): bill_items.rate & cost -> DECIMAL(16,6)
-- Purpose: Aligns legacy DECIMAL(12,2) / DECIMAL(12,6) bill_items columns with
--          10-digit integer + 6-decimal precision (max 9,999,999,999.999999).
-- Safety:  Idempotent via INFORMATION_SCHEMA check. Does NOT overwrite historical
--          values from bill_metadata. Run during a low-traffic window on Hostinger.
-- ============================================================================

SET @db_name := DATABASE();

SET @needs_alter := (
  SELECT COUNT(*)
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db_name
    AND TABLE_NAME = 'bill_items'
    AND COLUMN_NAME IN ('rate', 'cost')
    AND (NUMERIC_PRECISION < 16 OR NUMERIC_SCALE < 6)
);

SET @sql := IF(
  @needs_alter > 0,
  'ALTER TABLE bill_items MODIFY COLUMN rate DECIMAL(16,6) NOT NULL DEFAULT 0.000000, MODIFY COLUMN cost DECIMAL(16,6) NOT NULL DEFAULT 0.000000',
  'SELECT "bill_items.rate and bill_items.cost already DECIMAL(16,6) or wider" AS migration_status'
);

PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
