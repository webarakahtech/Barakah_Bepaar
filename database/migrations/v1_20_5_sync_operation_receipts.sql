-- Phase 01 (v1.20.5): Durable server-side operation receipts for idempotent sync
-- Safe & backward-compatible: creates a new table only; does not alter existing business tables.

CREATE TABLE IF NOT EXISTS sync_operation_receipts (
  store_id VARCHAR(64) NOT NULL,
  operation_id VARCHAR(64) NOT NULL,
  operation_type VARCHAR(48) NOT NULL,
  request_fingerprint CHAR(64) NOT NULL,
  entity_id VARCHAR(96) NOT NULL,
  result_json LONGTEXT NULL,
  committed_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (store_id, operation_id),
  INDEX ix_sync_receipt_entity (store_id, operation_type, entity_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
