-- Barakah Bepaar - MySQL / MariaDB Schema (Hostinger Production)
-- Charset: utf8mb4 for full English & Tamil (தமிழ்) Unicode support

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  level ENUM('Administrator', 'User') NOT NULL DEFAULT 'User',
  shop_id VARCHAR(64) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_permissions (
  username VARCHAR(64) PRIMARY KEY,
  permissions_json LONGTEXT NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_sessions (
  token CHAR(64) PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  level ENUM('Administrator', 'User') NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sessions_user (username),
  INDEX idx_sessions_exp (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(64) PRIMARY KEY,
  setting_value LONGTEXT NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shops (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(160) NOT NULL,
  location VARCHAR(160) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  gstin VARCHAR(40) NOT NULL DEFAULT '',
  cashier_username VARCHAR(64) NOT NULL DEFAULT '',
  status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS categories (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(120) NOT NULL,
  tamil_name VARCHAR(160) NOT NULL DEFAULT '',
  description VARCHAR(255) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tax_slabs (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  cgst DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  sgst DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  cess DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  tax_classification VARCHAR(24) NOT NULL DEFAULT 'UNCLASSIFIED'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS products (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(64) NOT NULL,
  name VARCHAR(180) NOT NULL,
  tamil_name VARCHAR(200) NOT NULL DEFAULT '',
  category VARCHAR(120) NOT NULL DEFAULT 'Groceries',
  unit VARCHAR(32) NOT NULL DEFAULT 'Nos',
  box_size DECIMAL(10,2) NOT NULL DEFAULT 1.00,
  purchase_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  mrp DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  rate DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  wholesale_rate DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  branch_rate DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  extra_rates_json LONGTEXT NULL,
  current_stock DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  low_stock_threshold DECIMAL(12,3) NOT NULL DEFAULT 10.000,
  central_stock DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  shop_stocks_json LONGTEXT NULL,
  barcode VARCHAR(64) NOT NULL DEFAULT '',
  tax_slab_id VARCHAR(64) NULL,
  last_sold_days_ago INT NOT NULL DEFAULT 0,
  INDEX idx_products_code (code),
  INDEX idx_products_barcode (barcode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customers (
  code VARCHAR(64) PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  tamil_name VARCHAR(180) NULL,
  phone1 VARCHAR(40) NOT NULL DEFAULT '',
  phone2 VARCHAR(40) NULL,
  balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  previous_purchase VARCHAR(32) NULL,
  points DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  customer_type ENUM('Retail', 'Wholesale') NOT NULL DEFAULT 'Retail',
  credit_limit DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_orders INT NOT NULL DEFAULT 0,
  total_spent DECIMAL(12,2) NOT NULL DEFAULT 0.00
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vendors (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(160) NOT NULL,
  phone VARCHAR(40) NOT NULL DEFAULT '',
  category VARCHAR(120) NOT NULL DEFAULT '',
  total_purchased DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  balance_due DECIMAL(12,2) NOT NULL DEFAULT 0.00
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bills (
  id VARCHAR(64) PRIMARY KEY,
  bill_no VARCHAR(64) NOT NULL,
  shop_id VARCHAR(64) NOT NULL,
  shop_name VARCHAR(160) NOT NULL,
  date VARCHAR(32) NOT NULL,
  time VARCHAR(32) NOT NULL,
  customer_code VARCHAR(64) NOT NULL,
  customer_name VARCHAR(160) NOT NULL,
  customer_phone VARCHAR(40) NULL,
  cashier VARCHAR(64) NOT NULL,
  items_count INT NOT NULL DEFAULT 0,
  total_qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  category_summary VARCHAR(200) NOT NULL DEFAULT '',
  gross_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  cost_total DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  net_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  pending_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  payment_mode VARCHAR(32) NOT NULL DEFAULT 'CASH',
  status VARCHAR(32) NOT NULL DEFAULT 'Completed',
  sale_type VARCHAR(32) NOT NULL DEFAULT 'Retail',
  sort_order INT NOT NULL DEFAULT 0,
  INDEX idx_bills_date (date),
  INDEX idx_bills_no (bill_no),
  INDEX idx_bills_shop_date (shop_id, date),
  INDEX idx_bills_customer (customer_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bill_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  bill_id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  code VARCHAR(64) NOT NULL,
  name VARCHAR(180) NOT NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  rate DECIMAL(16,6) NOT NULL DEFAULT 0.000000,
  cost DECIMAL(16,6) NOT NULL DEFAULT 0.000000,
  total DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  INDEX idx_bill_items_bill (bill_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bill_metadata (
  bill_id VARCHAR(64) PRIMARY KEY,
  meta_json LONGTEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchases (
  id VARCHAR(64) PRIMARY KEY,
  invoice_no VARCHAR(64) NOT NULL,
  date VARCHAR(32) NOT NULL,
  vendor_id VARCHAR(64) NOT NULL,
  vendor_name VARCHAR(160) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  product_name VARCHAR(180) NOT NULL,
  pack_type VARCHAR(32) NOT NULL DEFAULT 'Loose',
  selected_unit VARCHAR(40) NULL,
  pack_count DECIMAL(12,3) NOT NULL DEFAULT 1.000,
  units_per_pack DECIMAL(12,3) NOT NULL DEFAULT 1.000,
  total_units_added DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  cost_per_unit DECIMAL(16,6) NOT NULL DEFAULT 0.000000,
  selected_unit_cost DECIMAL(16,6) NULL,
  subtotal_amount DECIMAL(12,2) NULL,
  tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  other_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  payment_mode VARCHAR(32) NOT NULL DEFAULT 'CASH',
  payment_status VARCHAR(24) NOT NULL DEFAULT 'PAID',
  target_location VARCHAR(64) NOT NULL DEFAULT 'Central',
  lot_no VARCHAR(64) NULL,
  notes VARCHAR(255) NULL,
  created_by VARCHAR(64) NULL,
  source_screen VARCHAR(32) NULL,
  operation_id VARCHAR(64) NULL,
  INDEX idx_purchases_date (date),
  INDEX idx_purchases_vendor (vendor_id),
  INDEX ix_purchases_target_date (target_location, date),
  INDEX ix_purchases_product_date (product_id, date),
  INDEX ix_purchases_op (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_returns (
  id VARCHAR(64) PRIMARY KEY,
  return_no VARCHAR(64) NOT NULL,
  original_invoice_no VARCHAR(64) NOT NULL,
  date VARCHAR(32) NOT NULL,
  vendor_id VARCHAR(64) NOT NULL,
  vendor_name VARCHAR(160) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  product_name VARCHAR(180) NOT NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  reason VARCHAR(255) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vendor_payments (
  id VARCHAR(64) PRIMARY KEY,
  date VARCHAR(32) NOT NULL,
  vendor_id VARCHAR(64) NOT NULL,
  vendor_name VARCHAR(160) NOT NULL,
  purchase_id VARCHAR(64) NULL,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  method VARCHAR(32) NOT NULL DEFAULT 'CASH',
  payment_phase VARCHAR(16) NULL,
  balance_after DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_by VARCHAR(64) NULL,
  operation_id VARCHAR(64) NULL,
  INDEX idx_vpay_vendor (vendor_id),
  INDEX idx_vpay_date (date),
  INDEX ix_vpay_purchase (purchase_id),
  INDEX ix_vpay_op (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sales_returns (
  id VARCHAR(64) PRIMARY KEY,
  return_no VARCHAR(64) NOT NULL,
  original_bill_no VARCHAR(64) NOT NULL,
  date VARCHAR(32) NOT NULL,
  shop_id VARCHAR(64) NOT NULL,
  shop_name VARCHAR(160) NOT NULL,
  customer_name VARCHAR(160) NOT NULL,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  reason VARCHAR(255) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customer_payments (
  id VARCHAR(64) PRIMARY KEY,
  date VARCHAR(32) NOT NULL,
  time VARCHAR(32) NOT NULL,
  customer_code VARCHAR(64) NOT NULL,
  customer_name VARCHAR(160) NOT NULL,
  customer_phone VARCHAR(40) NOT NULL DEFAULT '',
  bill_no VARCHAR(160) NOT NULL DEFAULT '',
  shop_id VARCHAR(64) NULL,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  method VARCHAR(32) NOT NULL DEFAULT 'CASH',
  balance_after DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  note VARCHAR(255) NOT NULL DEFAULT '',
  receipt_phase VARCHAR(16) NULL,
  received_by VARCHAR(64) NULL,
  operation_id VARCHAR(64) NULL,
  INDEX idx_cpay_customer (customer_code),
  INDEX idx_cpay_date (date),
  INDEX ix_cpay_shop_date (shop_id, date),
  INDEX idx_cpay_bill_no (bill_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS expenses (
  id VARCHAR(64) PRIMARY KEY,
  date VARCHAR(32) NOT NULL,
  title VARCHAR(200) NOT NULL,
  category VARCHAR(100) NOT NULL DEFAULT '',
  shop_id VARCHAR(64) NOT NULL,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  status VARCHAR(24) NOT NULL DEFAULT 'Recognized',
  source_module VARCHAR(48) NULL,
  source_ref_id VARCHAR(96) NULL,
  payment_mode VARCHAR(24) NULL,
  notes VARCHAR(255) NULL,
  created_by VARCHAR(64) NULL,
  updated_by VARCHAR(64) NULL,
  updated_at VARCHAR(48) NULL,
  reversal_reason VARCHAR(255) NULL,
  operation_id VARCHAR(64) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stock_allocations (
  id VARCHAR(64) PRIMARY KEY,
  date VARCHAR(32) NOT NULL,
  from_location VARCHAR(120) NOT NULL,
  to_shop_id VARCHAR(64) NOT NULL,
  to_shop_name VARCHAR(160) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  product_name VARCHAR(180) NOT NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  unit_label VARCHAR(64) NOT NULL DEFAULT '',
  note VARCHAR(255) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shop_transfers (
  id VARCHAR(64) PRIMARY KEY,
  transfer_no VARCHAR(64) NOT NULL,
  date VARCHAR(32) NOT NULL,
  from_shop_id VARCHAR(64) NOT NULL,
  from_shop_name VARCHAR(160) NOT NULL,
  to_shop_id VARCHAR(64) NOT NULL,
  to_shop_name VARCHAR(160) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  product_name VARCHAR(180) NOT NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  unit_label VARCHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'Dispatched',
  reason VARCHAR(255) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shop_transfer_meta (
  transfer_id VARCHAR(64) PRIMARY KEY,
  meta_json LONGTEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS denomination_logs (
  id VARCHAR(64) PRIMARY KEY,
  date VARCHAR(32) NOT NULL,
  shop_id VARCHAR(64) NULL,
  cashier VARCHAR(64) NOT NULL,
  notes_total DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_in DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_out DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  closing_net DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  note VARCHAR(255) NOT NULL DEFAULT '',
  INDEX ix_denomination_shop_date (shop_id, date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shifts (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  shop_id VARCHAR(64) NULL,
  start_time VARCHAR(16) NOT NULL,
  end_time VARCHAR(16) NOT NULL,
  grace_minutes INT NOT NULL DEFAULT 15,
  half_day_minutes INT NOT NULL DEFAULT 240,
  overtime_multiplier DECIMAL(5,2) NOT NULL DEFAULT 1.50
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS staff (
  id VARCHAR(64) PRIMARY KEY,
  emp_code VARCHAR(32) NOT NULL,
  device_user_id VARCHAR(32) NOT NULL,
  name VARCHAR(160) NOT NULL,
  phone VARCHAR(40) NOT NULL DEFAULT '',
  shop_id VARCHAR(64) NOT NULL,
  role VARCHAR(40) NOT NULL,
  shift_id VARCHAR(64) NOT NULL,
  pay_type VARCHAR(24) NOT NULL DEFAULT 'Monthly',
  base_pay DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  finger_enrolled TINYINT(1) NOT NULL DEFAULT 0,
  enrolled_fingers INT NOT NULL DEFAULT 0,
  rfid_card_no VARCHAR(64) NULL,
  pin_fallback VARCHAR(32) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'Active',
  joined_date VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_logs (
  id VARCHAR(64) PRIMARY KEY,
  staff_id VARCHAR(64) NOT NULL,
  emp_code VARCHAR(32) NOT NULL,
  staff_name VARCHAR(160) NOT NULL,
  shop_id VARCHAR(64) NOT NULL,
  date VARCHAR(32) NOT NULL,
  check_in VARCHAR(16) NULL,
  check_out VARCHAR(16) NULL,
  method VARCHAR(40) NOT NULL,
  status VARCHAR(32) NOT NULL,
  late_minutes INT NOT NULL DEFAULT 0,
  overtime_minutes INT NOT NULL DEFAULT 0,
  note VARCHAR(255) NULL,
  INDEX idx_att_shop_date (shop_id, date),
  INDEX idx_att_staff (staff_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shop_stock_balances (
  shop_id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (shop_id, product_id),
  INDEX idx_ssb_product (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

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
  INDEX idx_sm_ref (reference_id),
  INDEX ix_sm_prod_date (product_id, movement_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id VARCHAR(64) PRIMARY KEY,
  entity_type VARCHAR(32) NOT NULL,
  entity_id VARCHAR(64) NOT NULL,
  action_type VARCHAR(32) NOT NULL,
  actor VARCHAR(64) NOT NULL DEFAULT 'SYSTEM',
  summary VARCHAR(255) NOT NULL DEFAULT '',
  old_value_json LONGTEXT NULL,
  new_value_json LONGTEXT NULL,
  created_at VARCHAR(40) NOT NULL,
  INDEX idx_aal_entity (entity_type, entity_id),
  INDEX idx_aal_action (action_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS staff_advances (
  id VARCHAR(64) PRIMARY KEY,
  date VARCHAR(32) NOT NULL,
  staff_id VARCHAR(64) NOT NULL,
  staff_name VARCHAR(160) NOT NULL,
  shop_id VARCHAR(64) NULL,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  method VARCHAR(16) NOT NULL DEFAULT 'CASH',
  note VARCHAR(255) NOT NULL DEFAULT '',
  expense_id VARCHAR(64) NULL,
  expense_posted TINYINT(1) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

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

SET FOREIGN_KEY_CHECKS = 1;
