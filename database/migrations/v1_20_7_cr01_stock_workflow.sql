-- CR-01 (v1.20.7): Shared Product Masters, Location-Wise Stock Receiving, Transfers & Stock Reporting
-- Safe & re-runnable additive migration (MariaDB 10.1.4+ / Hostinger compatible).
-- Preserves all historical purchase cost, payment, and stock movement records without mutating historical balances.

-- 1. Losslessly widen purchases.cost_per_unit to DECIMAL(16,6) for normalized base-unit costs
--    and record explicit selected pack/unit cost, GST/charges breakdown, lot reference, and idempotent payment tracking.
ALTER TABLE purchases
  MODIFY COLUMN cost_per_unit DECIMAL(16,6) NOT NULL DEFAULT 0.000000,
  ADD COLUMN IF NOT EXISTS selected_unit VARCHAR(40) NULL AFTER pack_type,
  ADD COLUMN IF NOT EXISTS selected_unit_cost DECIMAL(16,6) NULL AFTER cost_per_unit,
  ADD COLUMN IF NOT EXISTS subtotal_amount DECIMAL(12,2) NULL AFTER selected_unit_cost,
  ADD COLUMN IF NOT EXISTS tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER subtotal_amount,
  ADD COLUMN IF NOT EXISTS other_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER tax_amount,
  ADD COLUMN IF NOT EXISTS payment_mode VARCHAR(32) NOT NULL DEFAULT 'CASH' AFTER paid_amount,
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(24) NOT NULL DEFAULT 'PAID' AFTER payment_mode,
  ADD COLUMN IF NOT EXISTS lot_no VARCHAR(64) NULL AFTER target_location,
  ADD COLUMN IF NOT EXISTS notes VARCHAR(255) NULL AFTER lot_no,
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(64) NULL AFTER notes,
  ADD COLUMN IF NOT EXISTS source_screen VARCHAR(32) NULL AFTER created_by,
  ADD COLUMN IF NOT EXISTS operation_id VARCHAR(64) NULL AFTER source_screen,
  ADD INDEX IF NOT EXISTS ix_purchases_target_date (target_location, date),
  ADD INDEX IF NOT EXISTS ix_purchases_product_date (product_id, date),
  ADD INDEX IF NOT EXISTS ix_purchases_op (operation_id);

-- 2. Link vendor payment ledger rows to purchases, payment phase (UPFRONT vs SETTLEMENT), actor & operationId.
--    Note: Historical vendor_payments remain untouched (NULL payment_phase treated as standalone AP settlement).
ALTER TABLE vendor_payments
  ADD COLUMN IF NOT EXISTS purchase_id VARCHAR(64) NULL AFTER vendor_name,
  ADD COLUMN IF NOT EXISTS payment_phase VARCHAR(16) NULL AFTER method,
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(64) NULL AFTER note,
  ADD COLUMN IF NOT EXISTS operation_id VARCHAR(64) NULL AFTER created_by,
  ADD INDEX IF NOT EXISTS ix_vpay_purchase (purchase_id),
  ADD INDEX IF NOT EXISTS ix_vpay_op (operation_id);

-- 3. Ensure stock_movements exists cleanly for fresh databases and supports optional lot_no & business movement_date.
CREATE TABLE IF NOT EXISTS stock_movements (
  id VARCHAR(64) PRIMARY KEY,
  movement_type VARCHAR(32) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  from_location VARCHAR(64) NOT NULL,
  to_location VARCHAR(64) NOT NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  reference_id VARCHAR(64) NULL,
  lot_no VARCHAR(64) NULL,
  actor VARCHAR(64) NOT NULL DEFAULT 'SYSTEM',
  note VARCHAR(255) NOT NULL DEFAULT '',
  movement_date VARCHAR(32) NULL,
  created_at VARCHAR(40) NOT NULL,
  INDEX idx_sm_product (product_id),
  INDEX idx_sm_type (movement_type),
  INDEX idx_sm_ref (reference_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE stock_movements
  ADD COLUMN IF NOT EXISTS lot_no VARCHAR(64) NULL AFTER reference_id,
  ADD COLUMN IF NOT EXISTS movement_date VARCHAR(32) NULL AFTER note,
  ADD INDEX IF NOT EXISTS ix_sm_prod_date (product_id, movement_date);
