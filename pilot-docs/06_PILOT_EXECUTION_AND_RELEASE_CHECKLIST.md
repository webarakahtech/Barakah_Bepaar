# Barakah Bepaar — Pilot Execution Checklist, Training Guide & Release Readiness

---

## 1. Pilot Execution Checklist (Pre-Phase 9B Authorization Gate)

### Infrastructure & Packaging Readiness
- [x] Integrated **`v1.22.0`** (`integration/v1.22.0-final-release`, CR-01/CR-02/CR-03 + Phases 0–9A) passes unit, SQLite v2→v3, Electron, Phase 8 hardware/recovery, CR-03 UOM/RBAC/Profitability, and PHP rule tests.
- [ ] **Production Host Verified:** PHP 8.3 + `extension=openssl` (`prime256v1`) + `extension=pdo_mysql` running behind HTTPS TLS (`PRODUCTION_OPENSSL_PREREQUISITES.md` verified via `/api/auth.php?action=login` returning `"offlineGrantAvailable": true`, plus `18/18` tables via `tests/check_hosting_prereqs.php`).
- [ ] **MariaDB 12.3 Production Schema Verified:** Schema migrations applied cleanly (including `v1_21_3_legacy_gst_slab_mapping.sql` if upgrading legacy T1–T4 tax IDs, and `v1_22_0_cr03_client_customizations.sql` for CR-03). **Wait for explicit Phase 9B authorization before migrating or importing live client data.**
- [ ] **Windows Signing (If Public SmartScreen Clear Required):** Authenticode EV/OV certificate & timestamping run against `Barakah-Bepaar-Setup-1.22.0-x64.exe` and `Barakah-Bepaar-1.22.0-Portable-x64.exe` (`signAndEditExecutable: true`).

### Counter Terminal Readiness (Repeat Per Pilot Counter)
- [ ] Install `Barakah-Bepaar-Setup-1.22.0-x64.exe` (or verify `Barakah-Bepaar-1.22.0-Portable-x64.exe` standby unit); confirm zero external Node.js/npm required.
- [ ] Verify Desktop & Start Menu shortcuts launch cleanly and TCP port `127.0.0.1:41731` is unobstructed.
- [ ] Configure `https://` backend URL via **Server Setup** (or silent `/BACKEND_URL=https://...`).
- [ ] **Physical Peripheral Check (Mandatory at Pilot Store):**
  - [ ] USB/Serial **Thermal Printer** (`80mm` or `58mm`) passes **Settings → Test Print** with clean typography and cutter operation.
  - [ ] **RJ11 Cash Drawer** connected to printer kick port passes Admin **Settings → Test Drawer**, opens once on a test Cash sale, and stays closed on UPI/Card/Credit/Estimate tests.
  - [ ] Counters *with* **USB HID Barcode Scanner** (programmed with `CR`/`Enter` suffix) have **`BCODE`** checked and tested; manual counters keep **`BCODE` unchecked (default)**.

---

## 2. Client Training Curriculum (Admin & Cashiers)

### Session A — Store Admin & Manager Training (60 mins)
1. **Master, Universal UOM & GST Governance:** Creating categories, **Add Product / Receive Stock** (`Bag = 10 Kg`, `Box = 60 Pcs`, `Can = 5 L`, **Pack & Loose Pair**), GST slab selection, HSN codes, bulk Excel import validation, legacy ambiguous-UOM review, and customer credit limits.
2. **Inventory, Purchasing & Branches:** Purchase inward entry (6-decimal historical cost precision), `OPEN-...` opening stock lots (`INV-01`), HQ stock allocation to branches, inter-branch transfers, and authorized stock adjustments.
3. **Rent, EB Tariffs, Shifts & Salaries:** Monthly Shop Rent approval (HQ Admin), customizable Flat/Slab EB tariff calculator, `1st Shift` / `2nd Shift` / Weekly / Temporary shop staff allocations, salary settlements deducting advances, and expense reversals (`reverse_expense`).
4. **Audit & Reconciliation:** Reviewing `Orders (Edited)`, **`Credit (Udhar)`** filter (`UX-01`), `Bill <billNo>` stock movements (`AUD-01`), Shop Manager RBAC boundaries (own-shop COGS vs hidden `purchasePrice`), FIFO Udhar collections, **Shop Profitability Matrix**, single-day **Z-Report (`REP-01`)**, and **Rejected / Verify Sync** resolution.
5. **Hardware & Backups:** Online Admin **Test Drawer** diagnostics and manual **Settings → Backup Now**.

### Session B — Counter Cashier & Shop Manager Training (45 mins)
1. **Shift Start & Sync Status:** Recognizing `Online · Synced`, `Offline (N queued)`, `Verify Sync`, `Rejected`, and `Auth Required` pills.
2. **Billing Speed Drills:** Item Code (`Enter` → `Qty` → `Enter`) vs `BCODE` scanner toggle, Universal UOM / Pack & Loose / weighted billing (`Can = 5 L` -> `500 ml`), whole-number discrete enforcement, `F5` Rate Type, `F6` Customer lookup (including shop-added customer sync), `F11`/`F12` Hold/Retrieve, `Ctrl+X` row delete.
3. **Shop Manager Console (Authorized Managers Only):** Opening **Shop Staff, Shifts, Salary & Expenses** for own-branch rosters, EB readings, expenses, and Profitability view (verified hidden from standard Cashiers).
4. **Payment Finalization & Printing:** Cash vs Credit vs GPay/UPI Wizard + `F2` Split tender; `Alt+P` thermal reprint; cash drawer rules.
5. **Offline & Shift Close:** Completing bills with unplugged Wi-Fi, reconnecting cleanly, Denomination cash tally against single-day Day End Z-Report (`REP-01`).

---

## 3. Consolidated Final Release-Gate Checklist

| Gate | Requirement & Verification Command / Evidence | Status |
| :--- | :--- | :--- |
| **Release Artifact Traceability** | `prepare-release-manifest.mjs` + `verify-release-manifest.mjs --require-desktop`: links exact 40-char commit SHA, `v1.22.0`, `SHA256SUMS.txt`, clean backend archive (`10` PHP files, `0` QA hooks), NSIS, Portable & ASAR | **VERIFIED** |
| **Clean Backend + Desktop Compat** | Clean prod archive + PHP 8.3 + MariaDB 12.3 (CI) & packaged `Barakah Bepaar.exe` offline billing & exact-once sync | **VERIFIED** (MariaDB 12.3 in CI; packaged `.exe` verified locally on Windows) |
| **Windows Installer, Upgrade & Portable** | NSIS clean install, `v1.21.3 -> v1.22.0` upgrade, uninstall shortcut removal with `barakah-data` & SQLite v2→v3 preservation, Portable `.exe` launch without Node/npm | **VERIFIED** |
| **CR-03 UOM, Finance, Shifts & RBAC** | Universal UOM (`Can=5 L`, `Bag=10 Kg`, integer discrete), `REP-01`/`INV-01`/`AUD-01`/`UX-01`, Rent duplicate guard, custom Flat/Slab EB calculator, advance-deducted salary settlement, Expense Reversal, Profitability Matrix, Shop Manager vs Cashier RBAC | **VERIFIED** |
| **Hosting Preflight Readiness** | `tests/check_hosting_prereqs.php` (PHP `8.3`, `pdo_mysql`, `mbstring`, `openssl` `prime256v1`, `18/18` tables read-only) & `scripts/check-hosting-readiness.mjs` | **VERIFIED ON ISOLATED TEST** (Prod server untouched until go-live) |
| **10,000-SKU Catalogue Performance** | `web/electron/benchmark-10k-skus.mjs` on packaged `Barakah Bepaar.exe` (`< 5s` ingest, `< 3s` p95 query, `< 20ms` p95 200-query indexed lookup) | **VERIFIED** |
| **BCODE Default & Hardware Security** | `BCODE` disabled (`false`) by default; cross-restart cash drawer duplicate protection via SQLite + `drawer-triggered.json`; production sim lockout (`app.isPackaged === true`) | **VERIFIED** |
| **Operational Recovery & Sync** | SQLite v2→v3 migration, atomic WAL commit, `SIGKILL` recovery, `outcome_unknown` receipt reconciliation across `17` opTypes, watermark backup guard | **VERIFIED** |
| **Windows Authenticode Code Signing** | `signtoolOptions` (`sha256` + RFC 3161) configured; current test builds report `Status: NotSigned` until EV/OV cert injected & `signAndEditExecutable: true` set | **PENDING RELEASE CERT** |
| **Physical POS Hardware Site Check** | `58mm`/`80mm` thermal print alignment/cutter test, live RJ11 ESC/POS drawer kick (`winspool.Drv`), and USB HID scanner `CR` suffix test on physical devices | **PENDING SITE EQUIPMENT** |

---

## 4. Final Physical Hardware Acceptance Sign-Off Template (On-Site / QA)

- [ ] **58mm / 80mm Thermal Printer:** Print test receipt + multi-line itemized invoice + Tamil Unicode product name; verify cutter, paper width margin, **Silent Print**, and `PRINTER_DISCONNECTED` recovery (receipt modal stays open for retry).
- [ ] **USB HID Barcode Scanner:** Confirm **`BCODE`** defaults unchecked on fresh launch; enable **`BCODE`**; scan primary barcode, variant barcode, and extra barcode rapidly with `CR` suffix; confirm unchecking **`BCODE`** blocks barcode lookup while keeping `Item Code` active.
- [ ] **RJ11 Cash Drawer:** Confirm Admin online **Settings → Test Drawer** pops drawer; confirm `CASH` and `SPLIT (cash > 0)` sales open drawer once; confirm replay across app restart returns `CASH_DRAWER_DUPLICATE_BLOCKED`; confirm `UPI`, `CARD`, `CREDIT`, and `EST` never pop drawer.

