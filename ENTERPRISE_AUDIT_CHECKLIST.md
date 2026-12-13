# Barakah Bepaar — Enterprise Production Audit & Verification Checklist

**Audit Date:** 2026-12-13  
**Audited Version:** `v1.13.0`  
**Scope:** Full-Stack Frontend (`web/src/`), Hostinger PHP APIs (`api/*.php`), and MySQL Schema (`database/schema.sql`)

---

## Summary Verdict

- **Admin Portal & Core POS Billing / Transfers / Attendance:** Wired to Hostinger PHP + MySQL (`api/store.php`, `api/sync.php`, `api/pos_bill.php`, `api/delta.php`, `api/users.php`, `api/auth.php`) with transactional locks (`FOR UPDATE`) and offline outbox sync.
- **Action Items Found:**
  1. **Security & Hardcoded Defaults** (6 items — including restoring the blank-password login rule in `LoginScreen.tsx`).
  2. **Backend DB & Delta Sync Gaps** (8 items — relational `shop_stock_balances` / `stock_movements` sync on `purchase_inward`, `cancel_return_bill`, `stock_adjust`, `store.php` reset, plus RBAC checks on several `delta.php` / `sync.php` / `store.php` routes).
  3. **Shop Classic POS Screens** (Teammate's pending screens + 5 Master/Utility screens that currently read from store but write only to local React state).

---

## 1. Security, Hardcoded Defaults & Auth Checklist

- [ ] **Restore Blank Login & Remove Demo Hints (`web/src/components/LoginScreen.tsx`):**
  - Lines `68-73`, `105-112`: Pre-fills `'admin'` / `'admin'` and `'SHOP1'` / `'shop1'` on mode toggle.
  - Lines `146-148`: Hardcoded `'admin@barakahbepaar.in'` → `'ADMIN'` alias (also in `api/auth.php:18-20`).
  - Lines `184-186`, `508`, `518`: Exposes `(Demo: admin / admin)` and `Demo: SHOP1 / shop1` hints in UI.
  - *Required fix:* Keep password blank on load/switch and remove demo credential hints before client handover.
- [ ] **Disable/Gate Default User Seeding in Production (`api/db.php:726-747`):**
  - `ensure_default_users_seeded()` auto-seeds `ADMIN/admin`, `SHOP1/shop1`, `USER/user` whenever `users` is empty and runs on every request (`health.php`, `auth.php`, `store.php`, etc.).
- [ ] **Add RBAC Checks on Store Dump & POS Catalog Endpoints:**
  - `api/store.php:21-337` (`GET`): Allows any authenticated `User` (not just `Administrator`) to dump full DB including `staff.pin_fallback` in plaintext and `purchasePrice`.
  - `api/store.php:347-350` (`POST`): If `shops` is empty, any authenticated `User` can trigger a full 23-table wipe & overwrite.
  - `api/sync.php:13-137` (`GET ?action=catalog`): Allows any authenticated `User` to read all shops' `staff` pay/biometrics, `vendors.balanceDue`, and `purchasePrice`.
- [ ] **Strip Plaintext `pin_fallback` & Hash Session Tokens Strictly:**
  - `api/delta.php:266` (`poll_live`) and `api/store.php:277`: Include plaintext `staff.pin_fallback` in API JSON responses (`fetch_all_staff_with_biometrics($pdo, true)`). Should never be sent back to clients (verify via `verify_staff_pin` only).
  - `api/db.php:811-818` (`require_auth`) & `api/auth.php:110-111`: Remove legacy raw-token `OR s.token = ?` fallback once all active tokens are SHA-256 hashed.
- [ ] **Protect `api/health.php` Details:**
  - `api/health.php:1-22`: Currently unauthenticated and returns table row counts (`users`, `shops`, `products`). Restrict to simple `{ ok: true }` unless authenticated.

---

## 2. Backend Endpoints & Hostinger MySQL Database Audit

### Fully Wired Endpoints (Verified)
- `api/auth.php`: `login` (rate-limited, 24h DB sessions in `user_sessions`), `me`, `logout`.
- `api/users.php`: `GET`, `POST` (create user + `user_permissions`), `POST ?action=update_password`, `POST ?action=save_permissions`, `DELETE`.
- `api/pos_bill.php`: Transactional bill save/edit + `bill_metadata` + `shop_stock_balances` & `stock_movements` (`FOR UPDATE`) + server-side HQ price floor check (`validate_pos_line_rate`).
- `api/delta.php`:
  - `poll_live` (Admin 20s live sync including `baseUnits` & `ownerWhatsapp`)
  - `allocate_stock` (row-locked HQ check + `shop_stock_balances` + `stock_movements`)
  - `return_to_hq` (Shop → HQ stock return + `stock_movements`)
  - `upsert_product`, `upsert_shop_rates` (Admin-only + HQ price floor validation)
  - `shop_transfer`, `staff_attendance`, `staff_advance`, `verify_staff_pin`, `upsert_shift`, `collect_udhar`, `save_erp_state`.

### Database & Endpoint Gaps to Fix
- [ ] **Sync `shop_stock_balances` & `stock_movements` across ALL Stock Writers (`api/delta.php` & `api/store.php`):**
  - `delta.php:692-751` (`purchase_inward`): Updates `products.shop_stocks_json` without calling `sync_relational_shop_balance` or `record_stock_movement`.
  - `delta.php:881-938` (`cancel_return_bill`): Updates `products` stock JSON without `sync_relational_shop_balance` or `record_stock_movement`.
  - `delta.php:1143-1191` (`stock_adjust`): Overwrites `products.current_stock` without relational balance/movement ledger update (and should restrict non-Admin arbitrary stock overwrite).
  - `store.php:356-361` (`POST` full reset): `$tablesToReset` omits `shop_stock_balances` and `stock_movements`, leaving orphan rows on restore/reset. Also return `shop_stock_balances` / `stock_movements` in `store.php` `GET` or rebuild them on `POST`.
- [ ] **Missing `require_permission` & Transaction Guards in `api/delta.php` & `api/users.php`:**
  - `delta.php:347-376` (`record_pos_event` for `expense` and `denomination`): Add permission checks (`voucherInformation` / `salesInformation`) and update `bills.status` / stock when `sales_return` is recorded via event.
  - `delta.php:801` (`shop_transfer`), `940` (`staff_attendance`), `972` (`upsert_staff`), `1059` (`update_shop_biometric`): Add explicit `require_permission` / Admin guards so regular cashiers cannot alter another employee's `basePay` or role.
  - `delta.php:1193` (`upsert_customer`): Prevent non-Admin cashiers from overwriting `balance`, `points`, or `credit_limit` directly.
  - `delta.php:1282` (`vendor_payment`): Add idempotency check on `vendor_payments.id` before deducting `vendors.balance_due` (prevents double-deduction on offline queue retry).
  - `api/users.php:39-52, 114-123`: Wrap `update_password` and `DELETE` user queries inside `$pdo->beginTransaction()` / `commit()`. Also add user `is_active` toggle & shop assignment update support.
- [ ] **Sync `customers.points` & Missing Delta Actions:**
  - `db.php:514-701` (`upsert_pos_bill_record`): Persist earned/redeemed `customers.points` in MySQL and include `date`, `time`, `cashier` in `ON DUPLICATE KEY UPDATE`.
  - Add `delta.php` actions for `upsert_shop` / `upsert_tax_slab` / `purchase_return` so those edits don't depend solely on full `store.php` `POST`.
  - `api/sync.php:118-127`: Return full `erp_state` keys if needed by POS (`purchaseOrders`, `ewmBins`, `warehouseTasks`, `salesOrders`).

---

## 3. Admin Portal Audit (`web/src/components/admin/`)

- [x] **Dashboard (`AdminDashboard.tsx`):** Live KPIs, payment mix, low/out stock alerts, top products, and expense vs profit chart all compute dynamically from MySQL-synced `store`.
- [x] **Staff & Attendance (`AdminStaffView.tsx`):** Shifts, staff roster, biometric enrollment, live punches, salary/advances wired to `upsert_staff`, `delete_staff`, `upsert_shift`, `staff_attendance`, `staff_advance`.
- [x] **Masters (`AdminMastersView.tsx`):** Products & Sub-Masters, Shop-Wise Pricing, Categories, Base Units, Suppliers, GST Slabs, Offers & Loyalty, and Excel/CSV Bulk Importer all wired to `store` + MySQL.
- [x] **Inventory (`AdminViews.tsx` + `ErpModulePanels.tsx`):** HQ stock, warehouse bins, batches/FEFO expiry, warehouse tasks, stock allocations (`allocate_stock`), and Shop → HQ return (`return_to_hq`) wired.
- [x] **Purchase (`AdminViews.tsx` + `ErpModulePanels.tsx`):** Purchase Orders, GRN inward (`purchase_inward`), Purchase Returns, Vendor Payments (`vendor_payment`) wired.
- [x] **Shops (`AdminViews.tsx`):** Per-shop stock, custom shop pricing (`upsert_shop_rates`), shop-to-shop stock transfers (`shop_transfer`), and Sold Price vs HQ audit wired.
- [x] **Orders (`AdminViews.tsx`):** Bill history, edited bill filter/audit trail, wholesale Sales Orders, and Udhaar collection (`collect_udhar`) wired.
- [x] **Customers & Udhar (`AdminCustomersView.tsx`):** Customer CRUD (`upsert_customer`, `delete_customer`), credit limits, and Udhaar settlement wired.
- [x] **Reporting (`AdminViews.tsx`):** Sales, Product Sold-Price Audit, Customers, Payments/Z-Report, and GSTR-1 CSV/JSON export wired.
- [x] **Settings (`AdminViews.tsx`):** Shop creation/rename, Company/GST/UPI 1-2-3/Receipt footer, Language, WhatsApp, JSON Backup/Restore, and User/RBAC management wired.
- [ ] **Minor Admin Cleanup (`AdminViews.tsx` / `AdminCustomersView.tsx`):** Update remaining UI copy mentioning `"Demo Store Data"` (`Reset Demo Store Data` → `Reset Store Data`) and make `store.php` clear `erp_state` / `staff_biometrics` cleanly when reset.

---

## 4. Shop Classic POS Screens Checklist (Including Teammate Pending Work)

### A. Completed & Wired to Database (`store` + PHP/MySQL)
- [x] **POS Sales Billing Terminal (`PosBillingScreen.tsx`):** Live product/sub-master search, UOM deduction, upward-only floor enforcement (`pos_bill.php`), multi-UPI/Split/Card/Credit payment, bill edit history, thermal print, offline queue.
- [x] **Shop-to-Shop Transfer (`ShopTransferScreen.tsx`):** Ticket dispatch/receive + credit tracking wired via `shop_transfer`.
- [x] **Staff Biometric Attendance (`PosAttendanceScreen.tsx`):** RD Service / SecuGen / eSSL / Windows Hello / PIN fallback (`verify_staff_pin`, `staff_attendance`).
- [x] **Customer Master (`MasterScreens.tsx:928`):** Reads & saves via `upsertCustomerInStore` + `upsert_customer`.
- [x] **Cash Denomination & Paid In/Out (`MasterScreens.tsx:1371, 1645`):** Wired via `recordPosDenominationToStore` / `recordPosExpenseToStore` + `record_pos_event`.
- [x] **Sales Return (`TransactionScreens.tsx:64`):** Wired via `recordPosSalesReturnToStore` + `record_pos_event`.
- [x] **Purchase Invoice & Purchase Return (`TransactionScreens.tsx:358`):** Wired via `recordPosPurchaseToStore` + `purchase_inward`. *(See §2 for relational stock table sync fix.)*
- [x] **Voucher Entry (`TransactionScreens.tsx:1135`) & Receipt/Payment Entry (`TransactionScreens.tsx:1344`):** Wired via `recordPosExpenseToStore` / `recordPosReceiptToStore` + `record_pos_event`.
- [x] **Stock Conversion & Stock Update (`TransactionScreens.tsx:1456`):** Wired via `recordPosStockAdjustToStore` + `stock_adjust`. *(See §2 for relational stock table sync fix.)*
- [x] **Redeem Points (`TransactionScreens.tsx:1252`):** Updates customer points via `upsertCustomerInStore`. *(See §2 for `customers.points` DB persistence.)*
- [x] **Day-End Report (`MasterScreens.tsx:1896`), Barcode Generator (`MasterScreens.tsx:2209`), Reports (`TransactionScreens.tsx:1535`):** Read live from `loadAdminStore()` / `getSharedProductsForPos()`.
- [x] **User Master & RBAC Configuration (`UserScreens.tsx:29, 380`):** Wired to `users.php` (`createUserInApi`, `updateUserPasswordInApi`, `deleteUserInApi`, `saveUserPermissionsInApi`).

### B. Pending / Local-Only Classic POS Screens (For Teammate + Final Wiring)
- [ ] **Category Master (`MasterScreens.tsx:28`, `CategoryMasterScreen`):** Reads initial categories from `loadAdminStore()`, **but saves/deletes only in local React state** — wire to `onUpdateStore` / `upsert_category`.
- [ ] **Product Master (`MasterScreens.tsx:270`, `ProductMasterScreen`):** Reads initial products from `getSharedProductsForPos()`, **but saves/deletes only in local React state** — wire to `upsert_product` + unified `Product Name` + Sub-Masters.
- [ ] **Supplier Master (`MasterScreens.tsx:1170`, `SupplierMasterScreen`):** Reads initial vendors from `loadAdminStore()`, **but saves/deletes only in local React state** — wire to `upsert_vendor`.
- [ ] **Ledger Master (`MasterScreens.tsx:1999`, `LedgerMasterScreen`):** Purely local React state — needs MySQL `ledgers` / `erp_state` persistence.
- [ ] **Group Master & Tax Master (`MasterScreens.tsx:2543`, `GenericMasterUtilityScreen`):** Purely local React state — wire Tax Master to `store.taxSlabs` and persist Group Master to `erp_state` / MySQL.
- [ ] **Hardware & Scale Settings (`SettingsModal.tsx`):** Saves only in React state (`App.tsx`, lost on refresh) and lists `'Virtual / Mock Emulated Scale'` (`SettingsModal.tsx:146`) — persist per-terminal config to `localStorage` / `app_settings` and remove mock scale option if hardware-only.

---

## 5. Manual QA Verification Checklist (Ready for Client Testing)

- [ ] **Auth & Session:** Login as `ADMIN` and `SHOP1`, reload page (`F5`), confirm session & active Admin tab persist; click `Logout` and confirm session clears.
- [ ] **Masters & Excel Import:** Add/Edit Product with unified `English / தமிழ்` name + Tamil Keyboard (`Insert Tamil`), create custom Base Unit, test **Import Excel / CSV** validation highlights (`Purchase = 0`, `Retail < Purchase`, duplicates).
- [ ] **HQ vs. Shop Stock & Pricing:** Allocate stock from HQ → `SHOP1`, attempt allocation `> HQ Stock` (must block), return surplus via **Shop → HQ Return**, set `SHOP1` price `>= HQ Base` (accept) and `< HQ Base` (reject).
- [ ] **POS Billing & Floor:** Bill a `250g` Sub-Master at `SHOP1`, verify only `SHOP1` deducts (`0.250 Kg`) and HQ + `SHOP2` remain unchanged; attempt downward cashier rate edit (must reject unless active Admin offer applies).
- [ ] **Shop Transfers, Udhaar & Biometrics:** Dispatch & receive shop-to-shop transfer ticket, settle partial Udhaar payment, test staff punch + `Staff & Attendance` sync.
