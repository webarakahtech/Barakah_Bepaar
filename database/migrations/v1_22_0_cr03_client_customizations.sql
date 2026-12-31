-- Barakah Bepaar v1.22.0 — CR-03 Client Customizations Migration
-- Additive, idempotent MariaDB 10.6+ / MySQL 8+ migration.
-- Preserves all historical financial records, stock quantities, and conversion factors.

-- 1. Extend expenses for audit-safe recognition / reversal tracking
ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS status VARCHAR(24) NOT NULL DEFAULT 'Recognized',
  ADD COLUMN IF NOT EXISTS source_module VARCHAR(48) NULL,
  ADD COLUMN IF NOT EXISTS source_ref_id VARCHAR(96) NULL,
  ADD COLUMN IF NOT EXISTS payment_mode VARCHAR(24) NULL,
  ADD COLUMN IF NOT EXISTS notes VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS updated_by VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS updated_at VARCHAR(48) NULL,
  ADD COLUMN IF NOT EXISTS reversal_reason VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS operation_id VARCHAR(64) NULL;

-- 2. Extend shifts for optional per-shop scope
ALTER TABLE shifts
  ADD COLUMN IF NOT EXISTS shop_id VARCHAR(64) NULL;

-- 3. Extend staff_advances for linked single-expense settlement reconciliation
ALTER TABLE staff_advances
  ADD COLUMN IF NOT EXISTS shop_id VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS expense_id VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS expense_posted TINYINT(1) NOT NULL DEFAULT 0;

-- 4. Shop Rent Agreements & Monthly Payment Register
CREATE TABLE IF NOT EXISTS shop_rent_configs (
  id VARCHAR(64) PRIMARY KEY,
  shop_id VARCHAR(64) NOT NULL,
  landlord_name VARCHAR(160) NOT NULL,
  landlord_phone VARCHAR(40) NULL,
  monthly_rent DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  due_day INT NOT NULL DEFAULT 5,
  security_deposit DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  agreement_start_date VARCHAR(32) NULL,
  notes VARCHAR(255) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'Active',
  updated_by VARCHAR(64) NULL,
  updated_at VARCHAR(48) NULL,
  UNIQUE KEY uk_rent_cfg_shop (shop_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shop_rent_payments (
  id VARCHAR(64) PRIMARY KEY,
  shop_id VARCHAR(64) NOT NULL,
  rent_config_id VARCHAR(64) NULL,
  billing_month VARCHAR(16) NOT NULL,
  due_date VARCHAR(32) NOT NULL,
  due_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_date VARCHAR(32) NULL,
  payment_method VARCHAR(24) NULL,
  reference_no VARCHAR(96) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'Pending',
  approved_by VARCHAR(64) NULL,
  expense_id VARCHAR(64) NULL,
  operation_id VARCHAR(64) NULL,
  notes VARCHAR(255) NULL,
  created_at VARCHAR(48) NOT NULL,
  INDEX ix_rent_pay_shop_month (shop_id, billing_month),
  INDEX ix_rent_pay_op (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Configurable Shop Electricity / EB Tariff & Bills
CREATE TABLE IF NOT EXISTS shop_eb_configs (
  id VARCHAR(64) PRIMARY KEY,
  shop_id VARCHAR(64) NOT NULL,
  tariff_name VARCHAR(160) NOT NULL,
  meter_number VARCHAR(64) NULL,
  tariff_type VARCHAR(16) NOT NULL DEFAULT 'Flat',
  flat_rate_per_unit DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
  slabs_json LONGTEXT NULL,
  fixed_monthly_charge DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  duty_percent DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  additional_surcharge DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  updated_by VARCHAR(64) NULL,
  updated_at VARCHAR(48) NULL,
  UNIQUE KEY uk_eb_cfg_shop (shop_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shop_eb_bills (
  id VARCHAR(64) PRIMARY KEY,
  shop_id VARCHAR(64) NOT NULL,
  config_id VARCHAR(64) NULL,
  billing_month VARCHAR(16) NOT NULL,
  bill_number VARCHAR(64) NULL,
  reading_date VARCHAR(32) NOT NULL,
  due_date VARCHAR(32) NULL,
  previous_reading DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  current_reading DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  units_consumed DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  energy_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  fixed_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  duty_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  additional_surcharge DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_bill_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  slab_breakdown_json LONGTEXT NULL,
  payment_status VARCHAR(24) NOT NULL DEFAULT 'Pending',
  paid_date VARCHAR(32) NULL,
  payment_method VARCHAR(24) NULL,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  expense_id VARCHAR(64) NULL,
  approved_by VARCHAR(64) NULL,
  operation_id VARCHAR(64) NULL,
  notes VARCHAR(255) NULL,
  created_at VARCHAR(48) NOT NULL,
  INDEX ix_eb_bill_shop_month (shop_id, billing_month),
  INDEX ix_eb_bill_op (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Date-Wise & Weekly Staff Shop/Shift Allocations
CREATE TABLE IF NOT EXISTS staff_allocations (
  id VARCHAR(64) PRIMARY KEY,
  staff_id VARCHAR(64) NOT NULL,
  staff_name VARCHAR(160) NULL,
  shop_id VARCHAR(64) NOT NULL,
  shift_id VARCHAR(64) NOT NULL,
  shift_name VARCHAR(120) NULL,
  allocation_type VARCHAR(24) NOT NULL DEFAULT 'Permanent',
  effective_from VARCHAR(32) NOT NULL,
  effective_to VARCHAR(32) NULL,
  weekdays_json VARCHAR(64) NULL,
  role_at_shop VARCHAR(64) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'Active',
  notes VARCHAR(255) NULL,
  created_by VARCHAR(64) NULL,
  updated_at VARCHAR(48) NULL,
  operation_id VARCHAR(64) NULL,
  INDEX ix_salloc_staff_status (staff_id, status),
  INDEX ix_salloc_shop_dates (shop_id, effective_from, effective_to)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Monthly Staff Salary Settlements (prevents advance double-counting)
CREATE TABLE IF NOT EXISTS staff_salary_settlements (
  id VARCHAR(64) PRIMARY KEY,
  staff_id VARCHAR(64) NOT NULL,
  staff_name VARCHAR(160) NOT NULL,
  shop_id VARCHAR(64) NOT NULL,
  billing_month VARCHAR(16) NOT NULL,
  days_present DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  overtime_minutes INT NOT NULL DEFAULT 0,
  gross_earned DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  advances_deducted DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  advances_already_expensed DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  net_payable_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  expense_posted_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  payment_method VARCHAR(24) NOT NULL DEFAULT 'BANK',
  paid_date VARCHAR(32) NOT NULL,
  approved_by VARCHAR(64) NOT NULL,
  expense_id VARCHAR(64) NULL,
  operation_id VARCHAR(64) NULL,
  notes VARCHAR(255) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'Settled',
  created_at VARCHAR(48) NOT NULL,
  INDEX ix_sal_staff_month (staff_id, billing_month),
  INDEX ix_sal_shop_month (shop_id, billing_month),
  INDEX ix_sal_op (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
