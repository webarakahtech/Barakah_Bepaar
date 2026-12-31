# Barakah Bepaar — Operational Runbook & Disaster Recovery

Standard Operating Procedures (SOPs) for daily store operations, financial reconciliation, network/power failures, and technical support.

---

## 1. Daily Shift & Store Routine
1. **Shift Open (Counter Startup):**
   - Power on thermal printer and POS PC; launch **Barakah Bepaar**.
   - Verify status pill reads **`Online · Synced`** (or verify fresh online sign-in so today's server catalog, prices, and stock balances are mirrored into `barakah.sqlite` and an updated ECDSA offline grant is cached).
   - Verify float cash matches opening **Denomination**.
2. **During Shift (Billing, Purchases, Allocations, Transfers, Credit & Returns):**
   - **Billing:** Retail & weighted sales deduct shop inventory immediately (server-confirmed online, local SQLite WAL offline). Settlement rounds to nearest rupee `>= ₹1` and two decimals `< ₹1`.
   - **Credit Sales & Udhar Collections:** Always attach the registered customer (`F6`) before finalizing a Credit/partial sale. Record subsequent collections in **Admin → Customers & Udhar** (or **Transactions → Receipt Details**), applying FIFO settlement cleanly with exact `shopId` attribution.
   - **Sales / Purchase Returns & Expense Reversals:** Issue returns through **Transactions → Sales Return** / **Purchase Return** against valid source bills so restock and GST reversal reconcile identically. Wrongly posted EB/Rent/Salary/manual expenses must be reversed by an HQ Administrator (`reverse_expense`), marking the row `Reversed` without erasing historical audit trails.
3. **Shift Close (End of Day Reconciliation):**
   - Ensure internet connectivity is restored and **`Online · Synced`** shows `0` pending/rejected items (`17` hybrid opTypes including bills, stock adjustments, transfers, allocations, and CR-03 EB/shift operations).
   - Run **Day End Report** (single-day Z-Report `REP-01`) + **Shop Profitability Matrix** (`Gross Margin - Recognized Expenses = Net Profit`) + **Counterwise Sales** + **Cash Book / Bank Book / Trial Balance** (`Admin → Reporting`) and verify cash + UPI + card + credit equals net sales minus returns/paid-outs.
   - Optionally trigger **Settings → Backup Now** (`createVerifiedSqliteBackup`) and close the app cleanly via **Exit** / window close (clean shutdown writes a verified backup automatically).

---

## 2. Outage, Power Failure & Recovery Playbooks

### Playbook A: Internet Outage During Peak Billing
1. Continue billing normally in **Classic Sales Terminal** (`Offline (N queued)` pill). Every finalized bill is committed atomically into `barakah.sqlite` (WAL + `FULL` sync) alongside local stock deduction and payment records.
2. **Do NOT reinstall, clear browser data, switch server origins, or delete `%APPDATA%\Barakah Bepaar\barakah-data`.**
3. **If Offline Authorization Expires Mid-Outage (> grant TTL):**
   - New saves pause and show **`Online Re-Authentication Required`** (`Auth Required`). Already-queued transactions remain **100% preserved** in `local_outbox`. Once connectivity returns, enter cashier password to revalidate and auto-sync in strict `localSeq` order.

### Playbook B: Unexpected Power Loss / Crash Mid-Transaction or Mid-Sync
1. Relaunch **Barakah Bepaar**.
2. On boot, `initializeSqliteWithRecovery` automatically:
   - Verifies SQLite integrity (`PRAGMA quick_check`). Uncommitted partial transactions at power loss roll back cleanly via SQLite WAL; committed offline bills remain intact.
   - Transitions any outbox operation interrupted mid-HTTP-POST (`status = 'syncing'`) to **`outcome_unknown`** (`Verify Sync (N)` pill) so it is **never blind-replayed twice**.
3. When online, `reconcile_operations` checks `sync_operation_receipts` on the server:
   - If server already committed the operation before power/network dropped -> marks SQLite `committed` with zero duplicate bill/stock deduction.
   - If server never received it -> safely retries once with identical immutable `operationId` & `payload`.

### Playbook C: Data Conflict / Rejected Operation (`Rejected (N)`)
- **Cause:** Server stock fell below offline sale quantity (`409` / `422`) or price/UOM policy conflicted while offline.
- **Action:** Open **Rejected Sync Operations** dialog from the red pill. Review error message and `operationId`, coordinate with **Administrator** to audit physical inventory/bill entry, and resolve before dismissing.

### Playbook D: Corrupt Local Database, Upgrades (v2 → v3 / MariaDB 12.3) & Watermark Guard
- **Version Upgrades (`v1.21.3 -> v1.22.0`):** On first boot, desktop SQLite automatically runs atomic schema migration `003_cr03_client_customizations` (v2 → v3) preserving all existing catalog, stock balances, invoices, and pending `local_outbox` operations. Backend hosts apply `database/migrations/v1_22_0_cr03_client_customizations.sql` idempotently while preserving historical rows.
- If power/disk corruption triggers `PRAGMA quick_check` failure on `barakah.sqlite`, startup automatically quarantines the corrupt file (`.corrupt-<timestamp>`) and inspects up to `5` rotated verified backups in `backups/` against `database/recovery-watermark.json` (`maxOutboxSeq`, `billCount`, `committedCount`, `receiptCount`, `unresolvedOperationIds`).
- If restoring an older backup would lose committed transactions (`ERR_INCOMPLETE_RECOVERY_UNSAFE`), Barakah **halts intentionally** to protect financial records. Do not force-overwrite backups; escalate immediately to Technical Support with `barakah-data\database\` and `barakah-data\backups\`.

---

## 3. Hosting Update & Technical Support Escalation Packet
- **Configuration Preservation on Server Updates:** Deployment archives exclude `api/config.php` (`build-prod-artifact.mjs`). Verify `api/config.php` remains untouched before/after uploads and run `php tests/check_hosting_prereqs.php` (`18/18` required tables including CR-03 tables) + `node scripts/check-hosting-readiness.mjs --base-url <url> --require-https` non-destructively after maintenance.
- **Incident Escalation Packet (collect without exposing client PII publicly):**
1. App version (`Title bar` / `Settings → Desktop Runtime`), OS build, release manifest SHA (`release-manifest-*.json`), and `Settings → SQLite Integrity` line.
2. Recent lines from `%APPDATA%\Barakah Bepaar\barakah-data\logs\hardware-events.jsonl`, `logs/drawer-triggered.json`, and `database/schema-meta.json`.
3. Screenshot of status pill / `Rejected Sync Operations` modal showing exact `operationId` and HTTP error code.

