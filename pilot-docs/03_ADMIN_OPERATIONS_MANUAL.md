# Barakah Bepaar — Administrator Operations Manual

Role scope: `Administrator` (signed in via the **Admin** tab). Administrators manage HQ masters, branch inventory, purchases, staff permissions, Udhar collections, financial reconciliation, and sync audit resolution.

---

## 1. Navigation Overview (`AdminLayout`)
Left navigation sidebar tabs:
- **Dashboard:** Storewide sales KPIs, pending offline/sync notifications, branch activity overview.
- **Staff & Attendance:** User account creation, role/shop assignment (`Administrator` vs branch `User`), permission toggles, PIN/password resets, and attendance logs.
- **Masters:** Product Categories, Master Products, Sub-Master Variants, Unit/Tax Slabs, Suppliers, Ledgers, and Bulk Excel/CSV Product Importer.
- **Inventory:** Central HQ stock balances, per-shop stock levels, low-stock reorder alerts, and authorized stock adjustments (`stock_adjust`).
- **Purchase:** Supplier purchase inward invoices (with exact invoice-line historical cost tracking), purchase returns, and vendor payments.
- **Shops:** Branch management, **HQ Stock Allocation** (`allocate_stock`), branch-to-HQ returns (`return_to_hq`), and **Inter-Shop Transfers** (`shop_transfer`).
- **Orders:** Cross-branch invoice ledger, **Edited Bills** badge counter, bill cancellation/return audits, and sync status verification.
- **Customers & Udhar:** Customer directory, credit limits, FIFO multi-bill Udhar payment collections (`collect_udhar`), and loyalty points history.
- **Reporting:** Financial P&L (cost margins restricted exclusively to `Administrator`), GSTR-1 / GSTR-2 tax summaries, stock statements, counterwise & userwise sales, and deleted/altered-rate audits.
- **Settings:** Company profile, UPI accounts, thermal printer/drawer **Test Drawer** diagnostics, SQLite backup (**Backup Now**), and HTTPS desktop backend configuration.

---

## 2. Core Administrative Workflows

### A. Receiving Supplier Stock & Maintaining Purchase Costs
1. Open **Purchase → New Purchase Invoice**.
2. Select Supplier, enter supplier invoice number/date, add received items (matching Master Product or Sub-Master variant; CR-01 preserves exact invoice-line cost rates up to 6 decimals even when identical SKUs appear on separate invoice lines).
3. Save & post: Central HQ stock increases atomically and creates an immutable `purchase_inward` audit entry + server revision bump.
4. Record partial/full supplier remittances under **Vendor Payment** (`vendor_payment`).

### B. Allocating Stock from HQ to Branches
1. Open **Shops → Stock Allocation**.
2. Choose target branch (`shop-1`, `shop-2`, etc.), select products and quantities (cannot allocate more than available Central HQ stock).
3. Post allocation (`allocate_stock`): HQ pool decrements and destination branch stock increments atomically in MariaDB.

### C. Auditing Edits, Cancellations & Restricted Financial Data
- Open **Orders** to inspect `Edited` bills and compare original vs modified quantities/rates.
- Cashiers (`User`) never receive purchase cost (`purchasePrice`, `costTotal`) or supplier payable data from `/api/store.php`, `/api/sync.php`, or local SQLite snapshots; all margin/profit reports (`Daily Profit Report`, `Supplier Balance`) are Administrator-only.

### D. Resolving Rejected or Unknown-Outcome Sync Items
- If a counter PC displays **`Rejected (N)`** or **`Verify Sync (N)`**, click the pill to open **Rejected Sync Operations (Preserved Audit Queue)**:
  - **`outcome_unknown`:** Network dropped after request dispatch. Click **Verify / Retry Exact Operation** (`reconcile_operations`) — if already committed on server, Barakah Bepaar attaches the authoritative receipt without duplicating the bill or stock deduction.
  - **`rejected` (`409` / `422`):** For example, server stock was sold out or adjusted down while offline. Review exact reason, reconcile physical shelf stock/adjustment in HQ Inventory if needed, or export/record manually before dismissing with Administrator approval. Never wipe `barakah-data`.

### E. Release & Hosting Pre-Flight Diagnostics
- Use **Admin Dashboard → Settings** (or `GET /api/health.php` with an Administrator bearer token) to confirm DB health and entity counts.
- Verify offline grant readiness (`offlineGrantAvailable: true`) after any PHP/OpenSSL hosting maintenance before disconnecting branch counters.
- Record a manual **Settings → Backup Now** snapshot prior to Windows/app upgrades.

