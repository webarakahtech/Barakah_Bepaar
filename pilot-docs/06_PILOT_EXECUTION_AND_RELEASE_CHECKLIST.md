# Barakah Bepaar — Pilot Execution Checklist, Training Guide & Release Readiness

---

## 1. Pilot Execution Checklist (Pre-Phase 9B Authorization Gate)

### Infrastructure & Packaging Readiness
- [x] Integrated `origin/main` baseline (`94a0df9` -> `feature/asik-phase9-pilot-readiness`, `v1.21.3`) passes all unit, SQLite, Electron, Phase 8 hardware/recovery, and PHP rule tests.
- [ ] **Production Host Verified:** PHP 8.3 + `extension=openssl` (`prime256v1`) + `extension=pdo_mysql` running behind HTTPS TLS (`PRODUCTION_OPENSSL_PREREQUISITES.md` verified via `/api/auth.php?action=login` returning `"offlineGrantAvailable": true`).
- [ ] **MariaDB 12.3 Production Schema Verified:** Schema migrations applied cleanly (including `v1_21_3_legacy_gst_slab_mapping.sql` if upgrading legacy T1–T4 tax IDs). **Wait for explicit Phase 9B authorization before migrating or importing live client data.**
- [ ] **Windows Signing (If Public SmartScreen Clear Required):** Authenticode EV/OV certificate & timestamping run against `Barakah-Bepaar-Setup-1.21.3-x64.exe` and `Barakah-Bepaar-1.21.3-Portable-x64.exe` (`signAndEditExecutable: true`).

### Counter Terminal Readiness (Repeat Per Pilot Counter)
- [ ] Install `Barakah-Bepaar-Setup-1.21.3-x64.exe` (or verify `Barakah-Bepaar-1.21.3-Portable-x64.exe` standby unit); confirm zero external Node.js/npm required.
- [ ] Verify Desktop & Start Menu shortcuts launch cleanly and TCP port `127.0.0.1:41731` is unobstructed.
- [ ] Configure `https://` backend URL via **Server Setup** (or silent `/BACKEND_URL=https://...`).
- [ ] **Physical Peripheral Check (Mandatory at Pilot Store):**
  - [ ] USB/Serial **Thermal Printer** (`80mm` or `58mm`) passes **Settings → Test Print** with clean typography and cutter operation.
  - [ ] **RJ11 Cash Drawer** connected to printer kick port passes Admin **Settings → Test Drawer**, opens once on a test Cash sale, and stays closed on UPI/Card/Credit/Estimate tests.
  - [ ] Counters *with* **USB HID Barcode Scanner** (programmed with `CR`/`Enter` suffix) have **`BCODE`** checked and tested; manual counters keep **`BCODE` unchecked (default)**.

---

## 2. Client Training Curriculum (Admin & Cashiers)

### Session A — Store Admin & Manager Training (60 mins)
1. **Master & GST Governance:** Creating categories, master vs sub-master pack variants, GST slab selection, HSN codes, bulk Excel import validation, and customer credit limits.
2. **Inventory & Purchasing:** Purchase inward entry (historical cost precision), HQ stock allocation to branches, inter-branch transfers, and authorized stock adjustments.
3. **Audit & Reconciliation:** Reviewing `Orders (Edited)`, cashier permission isolation (verified hidden purchase costs), FIFO Udhar collections, Daily Profit / GSTR-1 / Stock reports, and **Rejected / Verify Sync** resolution.
4. **Hardware & Backups:** Online Admin **Test Drawer** diagnostics and manual **Settings → Backup Now**.

### Session B — Counter Cashier Training (45 mins)
1. **Shift Start & Sync Status:** Recognizing `Online · Synced`, `Offline (N queued)`, `Verify Sync`, `Rejected`, and `Auth Required` pills.
2. **Billing Speed Drills:** Item Code (`Enter` → `Qty` → `Enter`) vs `BCODE` scanner toggle, weighted items (`Kg`), `F5` Rate Type, `F6` Customer lookup, `F11`/`F12` Hold/Retrieve, `Ctrl+X` row delete.
3. **Payment Finalization & Printing:** Cash vs Credit vs GPay/UPI Wizard + `F2` Split tender; `Alt+P` thermal reprint; cash drawer rules.
4. **Offline & Shift Close:** Completing bills with unplugged Wi-Fi, reconnecting cleanly, Denomination cash tally against Day End Report.

---

## 3. Consolidated Final Release-Gate Checklist

| Gate | Requirement & Verification Command / Evidence | Status |
| :--- | :--- | :--- |
| **Release Artifact Traceability** | `prepare-release-manifest.mjs` + `verify-release-manifest.mjs --require-desktop`: links exact 40-char commit SHA, `v1.21.3`, `SHA256SUMS.txt`, clean backend archive (`10` PHP files, `0` QA hooks), NSIS, Portable & ASAR | **VERIFIED** |
| **Clean Backend + Desktop Compat** | `scripts/verify-desktop-backend-compat.mjs`: clean prod archive + PHP 8.3 + TLS + packaged `Barakah Bepaar.exe` offline billing & exact-once sync (`bills=1, receipts=1, stock=19`) | **VERIFIED** (CI: MariaDB 12.3; Local Win: MySQL 8.0.43 + reproducible `run-mariadb-12.3-compat.sh`) |
| **Windows Installer, Upgrade & Portable** | NSIS clean install, `v1.21.1 -> v1.21.3` upgrade, uninstall shortcut removal with `barakah-data` preservation, Portable `.exe` launch without Node/npm | **VERIFIED** |
| **Hosting Preflight Readiness** | `tests/check_hosting_prereqs.php` (PHP `8.3`, `pdo_mysql`, `mbstring`, `openssl` `prime256v1`, 12/12 tables read-only) & `scripts/check-hosting-readiness.mjs` | **VERIFIED ON ISOLATED TEST** (Prod server untouched until go-live) |
| **10,000-SKU Catalogue Performance** | `web/electron/benchmark-10k-skus.mjs`: `217.74 ms` SQLite ingest, `402.11 ms` p95 SQLite query, `8.8 ms` index build, `0.5 ms` p95 across 200 queries on packaged `Barakah Bepaar.exe` | **VERIFIED** |
| **BCODE Default & Hardware Security** | `BCODE` disabled (`false`) by default; cross-restart cash drawer duplicate protection via SQLite + `drawer-triggered.json`; production sim lockout (`app.isPackaged === true`) | **VERIFIED** |
| **Operational Recovery & Sync** | Atomic SQLite WAL commit, `SIGKILL` recovery, `outcome_unknown` receipt reconciliation, watermark backup guard | **VERIFIED** |
| **Windows Authenticode Code Signing** | `signtoolOptions` (`sha256` + RFC 3161) configured; current test builds report `Status: NotSigned` until EV/OV cert injected & `signAndEditExecutable: true` set | **PENDING RELEASE CERT** |
| **Physical POS Hardware Site Check** | `58mm`/`80mm` thermal print alignment/cutter test, live RJ11 ESC/POS drawer kick (`winspool.Drv`), and USB HID scanner `CR` suffix test on physical devices | **PENDING SITE EQUIPMENT** |

---

## 4. Final Physical Hardware Acceptance Sign-Off Template (On-Site / QA)

- [ ] **58mm / 80mm Thermal Printer:** Print test receipt + multi-line itemized invoice + Tamil Unicode product name; verify cutter, paper width margin, **Silent Print**, and `PRINTER_DISCONNECTED` recovery (receipt modal stays open for retry).
- [ ] **USB HID Barcode Scanner:** Confirm **`BCODE`** defaults unchecked on fresh launch; enable **`BCODE`**; scan primary barcode, variant barcode, and extra barcode rapidly with `CR` suffix; confirm unchecking **`BCODE`** blocks barcode lookup while keeping `Item Code` active.
- [ ] **RJ11 Cash Drawer:** Confirm Admin online **Settings → Test Drawer** pops drawer; confirm `CASH` and `SPLIT (cash > 0)` sales open drawer once; confirm replay across app restart returns `CASH_DRAWER_DUPLICATE_BLOCKED`; confirm `UPI`, `CARD`, `CREDIT`, and `EST` never pop drawer.

