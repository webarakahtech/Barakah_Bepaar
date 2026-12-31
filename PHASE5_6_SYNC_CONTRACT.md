# Barakah Bepaar — Shared Phase 5 & Phase 6 Database and Hybrid Synchronization Contract (`v1.0`)

This contract locks the single shared data model, operation identity, state machine, revision checkpointing, and reconciliation semantics between:
- **Phase 5 (`feature/asik-phase5-local-database`):** Electron persistent local SQLite database & atomic transaction outbox (`web/electron/sqlite/`).
- **Phase 6 (`feature/asik-phase6-hybrid-sync`):** PHP + MariaDB/MySQL hybrid synchronization, incremental checkpoints & authoritative reconciliation (`api/db.php`, `api/sync.php`, `api/delta.php`, `api/pos_bill.php`).

---

## 1. Shared Operation Envelope & Canonical Identity

Every queued offline/hybrid mutation carries one immutable envelope reusing existing Phase 1–3 field names:

| Field | Type | Rules |
| :--- | :--- | :--- |
| `contractVersion` | `string` | `"1.0"` |
| `schemaVersion` | `number` | Local SQLite schema version (`3` in CR-03) |
| `operationId` | `string` | Immutable unique operation ID (`1..64` chars, e.g. `bill-...`, `delta-...`, `pur:...`), never regenerated on retry |
| `opType` | `string` | `"pos_bill"` \| `"purchase_inward"` \| `"allocate_stock"` \| `"return_to_hq"` \| `"shop_transfer"` \| `"collect_udhar"` \| `"cancel_return_bill"` \| `"vendor_payment"` \| `"record_pos_event"` \| `"upsert_customer"` \| `"upsert_product"` \| `"upsert_shop_rates"` \| `"stock_adjust"` \| `"upsert_staff_allocation"` \| `"upsert_eb_config"` \| `"record_eb_bill"` \| `"pay_eb_bill"` |
| `localSeq` | `number` | Positive strictly monotonic local sequence (`INTEGER PRIMARY KEY` / monotonic counter per database) |
| `deviceId` | `string` | Stable terminal/device identifier (`1..64` chars, `[A-Za-z0-9._:-]+`) |
| `ownerUsername` | `string` | Uppercase canonical authenticated username |
| `ownerLevel` | `"Administrator" \| "User"` | Authenticated user role |
| `ownerShopId` | `string` | Branch scope (`"shop-1"`, etc.; HQ Admin resolves `"Central"` or `"__hq__"` server scope) |
| `payload` | `object` | Original submitted immutable business payload |
| `fingerprint` | `string` | Lowercase hex SHA-256 of canonical `{ opType, payload }` sorted recursively by key, excluding volatile transport fields (`operationId`, `opId`, `syncGeneration`, `payloadHash`, `ownerUsername`, `ownerLevel`, `ownerShopId`, `localSeq`, `deviceId`, `contractVersion`) |
| `baseRevision` | `number \| null` | Known `storeRevision` on terminal when the operation was created |
| `createdAt` | `string` | ISO-8601 UTC timestamp |

---

## 2. Outbox Operation Lifecycle State Machine

| State | Meaning | Permitted Transitions |
| :--- | :--- | :--- |
| `pending` | Committed atomically in local SQLite (`local_outbox` + domain tables) and awaiting server upload | `-> syncing`, `-> rejected` (pre-validation) |
| `syncing` | Dispatched over authenticated HTTPS to server API (`pos_bill.php` / `sync.php` / `delta.php`) | `-> committed` (valid 200/201 + receipt), `-> rejected` (deterministic 4xx), `-> pending` (401/403 auth expired/revoked — queued op preserved untouched!), `-> outcome_unknown` (network drop / timeout / 5xx after dispatch) |
| `outcome_unknown` | Transport/timeout interruption occurred after request dispatch; **MUST NOT** be assumed un-committed or re-executed blindly | `-> committed` (authoritative receipt found via `?action=operation_receipt` or `reconcile_operations`), `-> pending` (only after authoritative `found: false` AND server confirmation safe to replay with identical `operationId` & `payload`) |
| `committed` | Confirmed persisted on server with authoritative `serverRevision` and `receipt` (`entityId`, `committedAt`) | Terminal |
| `rejected` | Deterministically rejected by server (4xx validation/floor/negative-stock/conflict/RBAC) | Audited/retained locally until explicit authorized resolution; never silently dropped |

---

## 3. Server API Extensions (Phase 6)

All existing endpoints (`api/pos_bill.php`, `api/sync.php` catalog/bills, `api/delta.php`, `api/store.php`) remain 100% backward compatible. Phase 6 adds:

1. **`POST /api/sync.php?action=push_operations`**
   - Body: `{ deviceId, contractVersion: "1.0", lastKnownRevision?, operations: [{ operationId, opType, localSeq, deviceId, baseRevision, fingerprint?, payload }] }`
   - Processes operations in ascending `localSeq` order under per-operation mutex + InnoDB `run_with_deadlock_retry()` and canonical receipt checks (`sync_operation_receipts`).
   - Returns `{ ok: true, storeRevision, serverTime, results: [{ operationId, localSeq, opType, status: "committed" | "duplicate" | "rejected" | "conflict", httpStatus, errorCode?, error?, receipt?: { operationId, operationType, entityId, storeRevision, committedAt, result } }] }`.
   - Failed individual operations roll back cleanly in their transaction (`committed` vs `rejected`/`conflict`) without leaking partial stock or financial mutations.

2. **`POST /api/sync.php?action=reconcile_operations`**
   - Body: `{ operationIds: string[] }` (capped, deduplicated)
   - Batch lookup on `sync_operation_receipts` strictly filtered by `resolve_authenticated_store_scope($auth)` (HQ Admin can pass optional `shopId`, branch `User` strictly scoped to assigned branch).
   - Returns `{ ok: true, storeRevision, receipts: { [operationId]: { found: true, operationId, operationType, entityId, storeRevision, committedAt, result } | { found: false, operationId } } }`.

3. **`GET /api/sync.php?action=pull_changes&sinceRevision=<N>&deviceId=<id>`**
   - Returns incremental server changes since `sinceRevision` using monotonic `sync_change_log` + per-device `sync_device_checkpoints`:
     `{ ok: true, fromRevision, storeRevision, resetRequired, changedEntities: string[], changes: { products?, shopStockBalances?, customers?, bills?, salesReturns?, transfers?, ... }, checkpoint, serverTime }`
   - If `sinceRevision` predates retention or history unavailable (`resetRequired: true`), client refreshes full catalog snapshot from `GET /api/sync.php?action=catalog` without overwriting unresolved local outbox items.
   - All payloads apply `scope_store_payload_for_auth()` and `redact_financial_costs_recursive()`.

4. **Stale Snapshot Protection (`api/store.php` + `api/sync.php`)**
   - Full-store snapshot replacement (`POST /api/store.php`) rejects stale `expectedRevision < currentRevision` with HTTP `409 REVISION_CONFLICT` and restricts non-admin bulk writes (`403`).

---

## 4. Offline Business Integrity & Conflict Policy

- **Integer Quantity & Money Precision:** Milligram/milli-unit integer math (`qty_milli = round(qty * 1000)`) and paise integer math (`amount_paise = round(amount * 100)`), matching `api/stock_rules.php` and `web/src/lib/posBillingHelpers.ts`.
- **Counted vs Weighted Stock:** Discrete count units (`Nos`, `PCS`, `Box`, etc.) reject fractional quantities locally and on server (`HTTP 422`); weighted units (`Kg`, `g`, `L`, `ml`) convert deterministically to base units.
- **No Unauthorized Negative Stock:** Local transactional commit checks local `shop_stock_balances`; server synchronization checks authoritative InnoDB `FOR UPDATE` balance in `shop_stock_balances` and rejects over-sold operations with `422 INSUFFICIENT_STOCK` (`rejected`, never silently deducting below zero).
- **Pricing Floors & Tax Classification:** Enforces `rate >= floor` and valid historical `taxSlabId` / `taxClassification` parity.
- **Single-Terminal Registration & Revision Checkpoints:** Server records `(device_id, shop_id, username, last_local_seq, last_acked_revision, updated_at)` in `sync_device_checkpoints`; Phase 5 stores matching local checkpoints in `local_sync_checkpoints`.
- **Expired / Revoked Auth:** Server returns `401` / `403`; client transitions `syncing -> pending` preserving every queued `operationId` and payload intact until re-authentication.
