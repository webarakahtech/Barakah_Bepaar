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

## 3. Final Release Readiness Sign-Off Matrix

| Gate | Requirement | Status in Phase 9A |
| :--- | :--- | :--- |
| **Desktop Packaging & Launch** | NSIS Installer, Cross-version `1.21.1 → 1.21.3` Upgrade, and Portable EXE launch without external Node.js/npm | **VERIFIED** |
| **BCODE Default State** | `BCODE` disabled (`false`) by default; opt-in enables yellow barcode box & scanner lookup | **VERIFIED** |
| **Cash Drawer Guard Across Restarts** | Persisted in SQLite `local_app_settings` + `drawer-triggered.json`; blocks duplicate triggers after restart | **VERIFIED** |
| **Production Sim Lockout** | `app.isPackaged === true` locks out all hardware simulation flags unconditionally | **VERIFIED** |
| **Offline Billing & Reconciliation** | Atomic SQLite WAL commit, `SIGKILL` recovery, `outcome_unknown` receipt reconciliation, zero duplicates | **VERIFIED** |
| **CI (`mariadb:12.3` + PHP 8.3 + Playwright)** | Automated build, Vitest, PHP rules, MariaDB 12.3 HTTP/E2E, and clean prod artifact gates | **VERIFIED** |
| **Physical POS Hardware on Store Floor** | Live thermal printer roll, RJ11 cash drawer pulse, and USB scanner burst validation | **PENDING SITE EQUIPMENT** |
| **Windows Authenticode Certificate Signing** | Public SmartScreen-free signed `.exe` via EV/OV code-signing certificate | **PENDING RELEASE CERT** |

