# Barakah Bepaar — Administrator Operations Manual

Role scope: `Administrator` (signed in via the **Admin** tab). Administrators manage HQ masters, branch inventory, purchases, staff permissions, Udhar collections, financial reconciliation, and sync audit resolution.

---

## 1. Navigation Overview (`AdminLayout`)
Left navigation sidebar tabs:
- **Dashboard:** Storewide & **Shop Profitability Matrix** (`Gross Margin - Recognized Expenses = Net Profit`), pending offline/sync notifications, branch activity overview.
- **Staff & Attendance:** User account creation, role/shop assignment (`Administrator` vs Shop Manager / Cashier `User`), granular permission toggles (including the 6 Shop Manager CR-03 permissions), **Shift Definitions (`1st Shift` / `2nd Shift`)**, **Shop-Wise Staff Allocation** rosters (overlap-protected), PIN/password resets, salary advances, monthly salary settlements, and attendance logs.
- **Masters (`Add Product / Receive Stock`):** Product Categories, Master Products, **Universal UOM & Packaging Content** (`Bag = 10 Kg`, `Box = 60 Pcs`, `Can = 5 L`, `Tin = 15 Kg`, **Pack & Loose Pair**, unit-appropriate Sub-Master presets), Tax Slabs, Suppliers, Ledgers, and Bulk Excel/CSV Product Importer.
- **Inventory:** Central HQ stock balances, per-shop stock levels, low-stock reorder alerts, `OPEN-...` opening stock lots (`INV-01`), and authorized stock adjustments (`stock_adjust`).
- **Expenses, Rent & EB:** Unified **Recognized / Reversed** Expense Ledger with immutable reversal (`reverse_expense`), HQ Admin **Shop Rent Window** (duplicate-month guarded), customizable Flat/Slab **Electricity (EB) Tariff & Bill Calculator**, and branch-filtered expense tracking.
- **Purchase:** Supplier purchase inward invoices (with exact invoice-line historical cost tracking), purchase returns, and vendor payments.
- **Shops:** Branch management, **HQ Stock Allocation** (`allocate_stock`), branch-to-HQ returns (`return_to_hq`), and **Inter-Shop Transfers** (`shop_transfer`).
- **Orders:** Cross-branch invoice ledger, **`Credit (Udhar)`** tab (`UX-01`), **Edited Bills** badge counter, bill cancellation/return audits, `Bill <billNo>` stock movement audit references (`AUD-01`), and sync status verification.
- **Customers & Udhar:** Shared customer directory (including customers added directly from Shop POS counters), credit limits, FIFO multi-bill Udhar payment collections (`collect_udhar`), and loyalty points history.
- **Reporting:** Financial P&L & **Shop Profitability Matrix** (`Gross Margin - Recognized Expenses = Net Profit`, restricted to `Administrator` and authorized `viewShopProfit` Managers for own branch), explicit single-day **Z-Report Date Scope (`REP-01`)**, GSTR-1 / GSTR-2 tax summaries, stock statements, counterwise & userwise sales, and deleted/altered-rate audits.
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

### C. Auditing Edits, Stock Movements, Financial Permissions & Shop Expenses (CR-03)
- Open **Orders** to inspect `Edited` bills and filter unpaid credit invoices via **`Credit (Udhar)`** (`UX-01`); every POS deduction in **Stock Movements** links cleanly to `Bill <billNo>` (`AUD-01`).
- Standard Cashiers (`User` without `viewShopProfit`) never receive purchase cost (`purchasePrice`, `costTotal`) or supplier payable data from `/api/store.php`, `/api/sync.php`, or local SQLite snapshots; HQ `purchasePrice` and Supplier Balances remain exclusively `Administrator`-only even when a branch Manager holds `viewShopProfit` (which reveals own-shop COGS and net profitability only).
- **Shop Rent, EB Calculator, Salary Settlement & Expense Reversal:**
  - Approve monthly **Shop Rent** from HQ Admin (**Expenses, Rent & EB → Shop Rent**); `pay_shop_rent` enforces Admin-only approval and rejects duplicate payments for the same shop and billing month.
  - Configure customizable Flat/Slab **Electricity (EB)** tariffs per shop and post **Paid** EB bills into the expense ledger cleanly.
  - Settle monthly staff salaries (**Staff & Attendance → Salary Settlement**); settled runs automatically deduct already-expensed salary advances (`staff_advances`) so incremental expense postings never double-count advances.
  - To correct a mistaken rent, EB, salary, or manual expense without losing ledger history, click **Reverse** (`reverse_expense`, HQ Admin): the expense status becomes **`Reversed`** (excluded from P&L/Profitability Matrix) and linked EB bills/rent status revert cleanly.

### D. Resolving Rejected or Unknown-Outcome Sync Items
- If a counter PC displays **`Rejected (N)`** or **`Verify Sync (N)`**, click the pill to open **Rejected Sync Operations (Preserved Audit Queue)**:
  - **`outcome_unknown`:** Network dropped after request dispatch. Click **Verify / Retry Exact Operation** (`reconcile_operations`) — if already committed on server, Barakah Bepaar attaches the authoritative receipt without duplicating the bill or stock deduction.
  - **`rejected` (`409` / `422`):** For example, server stock was sold out or adjusted down while offline. Review exact reason, reconcile physical shelf stock/adjustment in HQ Inventory if needed, or export/record manually before dismissing with Administrator approval. Never wipe `barakah-data`.

### E. Release & Hosting Pre-Flight Diagnostics
- Use **Admin Dashboard → Settings** (or `GET /api/health.php` with an Administrator bearer token) to confirm DB health and entity counts.
- Verify offline grant readiness (`offlineGrantAvailable: true`) after any PHP/OpenSSL hosting maintenance before disconnecting branch counters.
- Record a manual **Settings → Backup Now** snapshot prior to Windows/app upgrades.

