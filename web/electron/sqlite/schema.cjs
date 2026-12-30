'use strict';

const crypto = require('node:crypto');

const SQLITE_SCHEMA_VERSION = 2;
const CONTRACT_VERSION = '1.0';

const MIGRATION_001_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_app_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const MIGRATION_002_SQL = `
CREATE TABLE IF NOT EXISTS local_products (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  tamil_name TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT 'Nos',
  base_unit_id TEXT NOT NULL DEFAULT '',
  box_size REAL NOT NULL DEFAULT 1,
  purchase_price_paise INTEGER NOT NULL DEFAULT 0,
  purchase_price_precision REAL NOT NULL DEFAULT 0,
  mrp_paise INTEGER NOT NULL DEFAULT 0,
  rate_paise INTEGER NOT NULL DEFAULT 0,
  rate_precision REAL NOT NULL DEFAULT 0,
  wholesale_rate_paise INTEGER NOT NULL DEFAULT 0,
  wholesale_rate_precision REAL NOT NULL DEFAULT 0,
  branch_rate_paise INTEGER NOT NULL DEFAULT 0,
  branch_rate_precision REAL NOT NULL DEFAULT 0,
  tax_slab_id TEXT NOT NULL DEFAULT '',
  hsn_code TEXT NOT NULL DEFAULT '',
  barcode TEXT NOT NULL DEFAULT '',
  low_stock_threshold_milli INTEGER NOT NULL DEFAULT 0,
  central_stock_milli INTEGER NOT NULL DEFAULT 0 CHECK (central_stock_milli >= 0),
  is_decimal INTEGER NOT NULL DEFAULT 0,
  is_rate_alter INTEGER NOT NULL DEFAULT 0,
  is_weighing_machine INTEGER NOT NULL DEFAULT 0,
  shop_rates_json TEXT NOT NULL DEFAULT '{}',
  extra_rates_json TEXT NOT NULL DEFAULT '[]',
  extra_barcodes_json TEXT NOT NULL DEFAULT '[]',
  server_revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_products_code ON local_products(code);
CREATE INDEX IF NOT EXISTS idx_local_products_barcode ON local_products(barcode);

CREATE TABLE IF NOT EXISTS local_product_variants (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES local_products(id) ON DELETE CASCADE,
  code TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL,
  tamil_label TEXT NOT NULL DEFAULT '',
  barcode TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT 'Nos',
  factor_to_base REAL NOT NULL DEFAULT 1,
  stock_mode TEXT NOT NULL DEFAULT 'master' CHECK (stock_mode IN ('master', 'independent')),
  archived INTEGER NOT NULL DEFAULT 0,
  mrp_paise INTEGER NOT NULL DEFAULT 0,
  rate_paise INTEGER NOT NULL DEFAULT 0,
  rate_precision REAL NOT NULL DEFAULT 0,
  wholesale_rate_paise INTEGER NOT NULL DEFAULT 0,
  wholesale_rate_precision REAL NOT NULL DEFAULT 0,
  branch_rate_paise INTEGER NOT NULL DEFAULT 0,
  branch_rate_precision REAL NOT NULL DEFAULT 0,
  tax_slab_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_variants_product ON local_product_variants(product_id);
CREATE INDEX IF NOT EXISTS idx_local_variants_code ON local_product_variants(code);
CREATE INDEX IF NOT EXISTS idx_local_variants_barcode ON local_product_variants(barcode);

CREATE TABLE IF NOT EXISTS local_customers (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tamil_name TEXT NOT NULL DEFAULT '',
  phone1 TEXT NOT NULL DEFAULT '',
  phone2 TEXT NOT NULL DEFAULT '',
  balance_paise INTEGER NOT NULL DEFAULT 0,
  points_centi INTEGER NOT NULL DEFAULT 0,
  credit_limit_paise INTEGER NOT NULL DEFAULT 0,
  customer_type TEXT NOT NULL DEFAULT 'Retail',
  total_orders INTEGER NOT NULL DEFAULT 0,
  total_spent_paise INTEGER NOT NULL DEFAULT 0,
  server_revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_customers_phone1 ON local_customers(phone1);

CREATE TABLE IF NOT EXISTS local_tax_slabs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cgst REAL NOT NULL DEFAULT 0,
  sgst REAL NOT NULL DEFAULT 0,
  cess REAL NOT NULL DEFAULT 0,
  tax_classification TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_base_units (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  semantic_type TEXT NOT NULL DEFAULT 'count',
  canonical_code TEXT NOT NULL DEFAULT '',
  is_default_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_shop_stock_balances (
  shop_id TEXT NOT NULL,
  product_id TEXT NOT NULL REFERENCES local_products(id) ON DELETE CASCADE,
  qty REAL NOT NULL DEFAULT 0,
  qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (qty_milli >= 0),
  central_stock_milli INTEGER NOT NULL DEFAULT 0 CHECK (central_stock_milli >= 0),
  server_revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (shop_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_local_stock_shop ON local_shop_stock_balances(shop_id);

CREATE TABLE IF NOT EXISTS local_bills (
  id TEXT PRIMARY KEY,
  bill_no TEXT NOT NULL,
  shop_id TEXT NOT NULL,
  shop_name TEXT NOT NULL DEFAULT '',
  bill_date TEXT NOT NULL,
  bill_time TEXT NOT NULL DEFAULT '',
  customer_code TEXT NOT NULL DEFAULT 'F1',
  customer_name TEXT NOT NULL DEFAULT 'Cash',
  customer_phone TEXT NOT NULL DEFAULT '',
  cashier TEXT NOT NULL,
  items_count INTEGER NOT NULL DEFAULT 0,
  total_qty_milli INTEGER NOT NULL DEFAULT 0,
  category_summary TEXT NOT NULL DEFAULT '',
  gross_amount_paise INTEGER NOT NULL DEFAULT 0,
  discount_amount_paise INTEGER NOT NULL DEFAULT 0,
  delivery_charge_paise INTEGER NOT NULL DEFAULT 0,
  misc_amount_paise INTEGER NOT NULL DEFAULT 0,
  card_surcharge_percent REAL NOT NULL DEFAULT 0,
  card_surcharge_amount_paise INTEGER NOT NULL DEFAULT 0,
  tax_amount_paise INTEGER NOT NULL DEFAULT 0,
  cess_amount_paise INTEGER NOT NULL DEFAULT 0,
  points_redeemed_paise INTEGER NOT NULL DEFAULT 0,
  is_gst_bill INTEGER NOT NULL DEFAULT 1,
  tax_classification TEXT NOT NULL DEFAULT 'TAXABLE',
  cost_total_paise INTEGER NOT NULL DEFAULT 0,
  round_off_paise INTEGER NOT NULL DEFAULT 0,
  net_amount_paise INTEGER NOT NULL DEFAULT 0,
  paid_amount_paise INTEGER NOT NULL DEFAULT 0,
  pending_amount_paise INTEGER NOT NULL DEFAULT 0,
  payment_mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Completed',
  sale_type TEXT NOT NULL DEFAULT 'Retail',
  sync_status TEXT NOT NULL DEFAULT 'local_pending'
    CHECK (sync_status IN ('local_pending', 'syncing', 'committed', 'rejected', 'outcome_unknown')),
  operation_id TEXT NOT NULL UNIQUE,
  owner_username TEXT NOT NULL,
  owner_role TEXT NOT NULL CHECK (owner_role IN ('Administrator', 'User')),
  owner_shop_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_bills_shop_date ON local_bills(shop_id, bill_date);
CREATE INDEX IF NOT EXISTS idx_local_bills_sync_status ON local_bills(sync_status);
CREATE INDEX IF NOT EXISTS idx_local_bills_owner ON local_bills(owner_username, owner_shop_id);

CREATE TABLE IF NOT EXISTS local_bill_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bill_id TEXT NOT NULL REFERENCES local_bills(id) ON DELETE CASCADE,
  line_index INTEGER NOT NULL,
  product_id TEXT NOT NULL REFERENCES local_products(id),
  base_product_id TEXT NOT NULL REFERENCES local_products(id),
  variant_id TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
  factor_to_base REAL NOT NULL DEFAULT 1,
  base_qty_deducted_milli INTEGER NOT NULL CHECK (base_qty_deducted_milli > 0),
  rate_paise INTEGER NOT NULL,
  rate_precision REAL NOT NULL,
  hq_base_rate_precision REAL NOT NULL DEFAULT 0,
  cost_paise INTEGER NOT NULL DEFAULT 0,
  cost_precision REAL NOT NULL DEFAULT 0,
  line_total_paise INTEGER NOT NULL,
  tax_slab_id TEXT NOT NULL DEFAULT '',
  tax_percent REAL NOT NULL DEFAULT 0,
  cgst_rate REAL NOT NULL DEFAULT 0,
  sgst_rate REAL NOT NULL DEFAULT 0,
  cess_rate REAL NOT NULL DEFAULT 0,
  tax_classification TEXT NOT NULL DEFAULT '',
  cgst_amount_paise INTEGER NOT NULL DEFAULT 0,
  sgst_amount_paise INTEGER NOT NULL DEFAULT 0,
  cess_amount_paise INTEGER NOT NULL DEFAULT 0,
  hsn_code TEXT NOT NULL DEFAULT '',
  promo_note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_local_bill_items_bill ON local_bill_items(bill_id);

CREATE TABLE IF NOT EXISTS local_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bill_id TEXT NOT NULL REFERENCES local_bills(id) ON DELETE CASCADE,
  shop_id TEXT NOT NULL,
  customer_code TEXT NOT NULL DEFAULT 'F1',
  payment_mode TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  upi_slot TEXT NOT NULL DEFAULT '',
  upi_label TEXT NOT NULL DEFAULT '',
  breakdown_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_payments_bill ON local_payments(bill_id);

CREATE TABLE IF NOT EXISTS local_stock_movements (
  id TEXT PRIMARY KEY,
  movement_type TEXT NOT NULL,
  shop_id TEXT NOT NULL,
  product_id TEXT NOT NULL REFERENCES local_products(id),
  from_location TEXT NOT NULL,
  to_location TEXT NOT NULL,
  qty_milli INTEGER NOT NULL,
  reference_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_stock_movements_prod ON local_stock_movements(product_id, shop_id);
CREATE INDEX IF NOT EXISTS idx_local_stock_movements_op ON local_stock_movements(operation_id);

CREATE TABLE IF NOT EXISTS local_outbox (
  local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL UNIQUE,
  op_type TEXT NOT NULL,
  actor_username TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('Administrator', 'User')),
  shop_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fingerprint_sha256 TEXT NOT NULL,
  contract_version TEXT NOT NULL DEFAULT '1.0',
  schema_version INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'syncing', 'committed', 'rejected', 'outcome_unknown')),
  base_revision INTEGER,
  server_revision INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_http_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_outbox_status_seq ON local_outbox(status, local_seq);
CREATE INDEX IF NOT EXISTS idx_local_outbox_actor_shop ON local_outbox(actor_username, shop_id, status);

CREATE TABLE IF NOT EXISTS local_sync_receipts (
  operation_id TEXT PRIMARY KEY,
  op_type TEXT NOT NULL,
  actor_username TEXT NOT NULL,
  shop_id TEXT NOT NULL,
  fingerprint_sha256 TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  server_revision INTEGER NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}',
  committed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_sync_receipts_shop ON local_sync_receipts(shop_id, actor_username);

CREATE TABLE IF NOT EXISTS local_sync_checkpoints (
  device_id TEXT NOT NULL,
  shop_id TEXT NOT NULL,
  actor_username TEXT NOT NULL,
  last_local_seq INTEGER NOT NULL DEFAULT 0,
  last_acked_revision INTEGER NOT NULL DEFAULT 0,
  last_pulled_revision INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, shop_id, actor_username)
);
`;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

const SQLITE_MIGRATIONS = Object.freeze([
  {
    version: 1,
    id: '001_phase4_local_data_layout',
    description: 'Initialize schema_migrations and local_app_settings baseline.',
    sql: MIGRATION_001_SQL,
    checksum: sha256Hex(MIGRATION_001_SQL)
  },
  {
    version: 2,
    id: '002_phase5_sqlite_core_tables',
    description: 'Create normalized Phase 5 POS catalog, billing, stock, outbox, receipts, and checkpoint tables.',
    sql: MIGRATION_002_SQL,
    checksum: sha256Hex(MIGRATION_002_SQL)
  }
]);

const EXPECTED_CORE_TABLES = Object.freeze([
  'schema_migrations',
  'local_app_settings',
  'local_products',
  'local_product_variants',
  'local_customers',
  'local_tax_slabs',
  'local_base_units',
  'local_shop_stock_balances',
  'local_bills',
  'local_bill_items',
  'local_payments',
  'local_stock_movements',
  'local_outbox',
  'local_sync_receipts',
  'local_sync_checkpoints'
]);

module.exports = {
  SQLITE_SCHEMA_VERSION,
  CONTRACT_VERSION,
  SQLITE_MIGRATIONS,
  EXPECTED_CORE_TABLES
};
