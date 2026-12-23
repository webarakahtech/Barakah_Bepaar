-- Phase 2 (v1.20.6): Financial Reconciliation branch & receipt-phase attribution columns
-- Safe & backward-compatible: adds nullable columns only; keeps historical records NULL (never guesses branch or phase).
-- Note: bill_items DECIMAL(16,6) was already applied in v1.20.4 (database/migrations/v1_20_4_bill_items_rate_cost_decimal16_6.sql) and is NOT repeated here.

ALTER TABLE denomination_logs
  ADD COLUMN IF NOT EXISTS shop_id VARCHAR(64) NULL AFTER date,
  ADD INDEX ix_denomination_shop_date (shop_id, date);

ALTER TABLE customer_payments
  ADD COLUMN IF NOT EXISTS shop_id VARCHAR(64) NULL AFTER bill_no,
  ADD COLUMN IF NOT EXISTS receipt_phase VARCHAR(16) NULL AFTER note,
  ADD COLUMN IF NOT EXISTS received_by VARCHAR(64) NULL AFTER receipt_phase,
  ADD COLUMN IF NOT EXISTS operation_id VARCHAR(64) NULL AFTER received_by,
  ADD INDEX ix_cpay_shop_date (shop_id, date);
