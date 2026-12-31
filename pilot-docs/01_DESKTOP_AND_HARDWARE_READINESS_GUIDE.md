# Barakah Bepaar v1.22.0 — Desktop & Hardware Readiness Guide

## 1. Windows Distribution Formats

| Format | Artifact Name | Behavior & Use Case |
| :--- | :--- | :--- |
| **NSIS Installer (Recommended for Counters)** | `Barakah-Bepaar-Setup-1.22.0-x64.exe` | Installs per-user binaries cleanly without mandatory external Node.js or npm; creates **Desktop** and **Start Menu (`Barakah Tech\Barakah Bepaar`)** shortcuts; preserves `barakah-data` across upgrades and uninstalls (`deleteAppDataOnUninstall: false`). |
| **Portable Executable** | `Barakah-Bepaar-1.22.0-Portable-x64.exe` | Single self-contained executable (`app.asar` + Chromium + `node:sqlite`) for rapid standby terminal launch or IT staging. Stores runtime data in `%APPDATA%\Barakah Bepaar\barakah-data` (or `BARAKAH_USER_DATA_DIR`). |

### Data Directory Layout (Isolated from Application Install Folder)
All store data lives strictly outside `%LOCALAPPDATA%\Programs\Barakah Bepaar`:
- `%APPDATA%\Barakah Bepaar\barakah-data\database\barakah.sqlite` (+ `-wal` / `-shm` + `recovery-watermark.json`)
- `%APPDATA%\Barakah Bepaar\barakah-data\config\backend.json` (`apiTarget` HTTPS URL)
- `%APPDATA%\Barakah Bepaar\barakah-data\backups\` (up to 5 rotated verified SQLite backups)
- `%APPDATA%\Barakah Bepaar\barakah-data\logs\hardware-events.jsonl` and `drawer-triggered.json`
- `%APPDATA%\Barakah Bepaar\barakah-data\snapshots\`

---

## 2. Clean Installation & Secure Backend Configuration

1. **Interactive Install:** Run `Barakah-Bepaar-Setup-1.22.0-x64.exe`, choose destination directory if needed, and finish installation. Launch from the Desktop shortcut (**Barakah Bepaar**).
2. **Unattended / Managed Provisioning:**
   ```cmd
   Barakah-Bepaar-Setup-1.22.0-x64.exe /S /BACKEND_URL=https://pos.yourstore.com /D=C:\BarakahBepaar
   ```
   - `/BACKEND_URL=` enforces `https://` and rejects embedded credentials (`@`), quotes, backslashes, or spaces.
   - Upgrades do **not** overwrite an existing `backend.json` unless `/OVERWRITE_BACKEND=1` is passed explicitly.
3. **First-Run GUI Configuration:**
   - Click **Server Setup** on the Login screen (or **Settings → Desktop Runtime & Local Bridge → Configure**).
   - Enter the production `https://` API origin (`http://` is blocked for all non-loopback targets).
   - Once saved, the status pill turns green (**Server Configured**). Switching to a different backend origin is blocked whenever unresolved offline operations exist in the outbox.
4. **Upgrade & Uninstall Behavior:**
   - Upgrades from `v1.21.1` or `v1.21.3` to `v1.22.0` preserve `barakah.sqlite` (automatically running SQLite migration v2 → v3 `003_cr03_client_customizations`), `local_outbox`, `backend.json`, and signed offline credentials, while clearing legacy PWA Service Worker/CacheStorage entries cleanly so new desktop chunks load immediately.
   - Uninstalling removes binaries and shortcuts cleanly while leaving `barakah-data` intact.

---

## 3. Windows Code-Signing Requirements & Release Packaging Process

### A. Authenticode Signing Readiness
Current test/verification artifacts use `"signAndEditExecutable": false` with `signtoolOptions` configured (`publisherName: ["Barakah Tech"]`, `signingHashAlgorithms: ["sha256"]`, `rfc3161TimeStampServer: "http://timestamp.digicert.com"`), and **remain unsigned** (`Status: NotSigned`) until release credentials are supplied. Never treat unsigned binaries as signed.

Before distributing installers to external client counters without SmartScreen warnings:
1. Obtain an **OV or EV Authenticode Certificate** (`.pfx` via `CSC_LINK` + `CSC_KEY_PASSWORD` / `WIN_CSC_LINK`, EV HSM token via `win.signtoolOptions.sign`, or Azure Trusted Signing).
2. Enable `"signAndEditExecutable": true` in [web/electron-builder.json](../web/electron-builder.json) during authorized release signing.
3. Verify signatures post-build on Windows:
   ```powershell
   Get-AuthenticodeSignature "web\release\Barakah-Bepaar-Setup-1.22.0-x64.exe"
   Get-AuthenticodeSignature "web\release\Barakah-Bepaar-1.22.0-Portable-x64.exe"
   ```
   Both must report `Status : Valid` with a timestamped Barakah Tech certificate chain before client distribution.

### B. Repeatable Release Artifact & Manifest Workflow
- Owner-authorized GitHub candidate workflow: `.github/workflows/build-production.yml` (preserved unchanged).
- Local repeatable release candidate manifest & checksum verification:
  ```bash
  node scripts/prepare-release-manifest.mjs --out ./release-candidate
  node scripts/verify-release-manifest.mjs --manifest ./release-candidate/release-manifest-1.22.0-<sha>.json --require-desktop
  ```
- Verifies exact Git commit SHA traceability, version match (`1.22.0`), clean backend archive (`10 PHP files, 0 QA hooks`, zero `api/config.php`), `SHA256SUMS.txt` parity, and explicit Authenticode status.

---

## 4. MariaDB 12.3 & OpenSSL Compatibility

- **Backend Database:** Verified continuously against **MariaDB 12.3** + **PHP 8.3** in GitHub Actions CI (`qa-verify.yml` including CR-03 migration `v1_22_0_cr03_client_customizations.sql` and 18-table read-only hosting preflight), reproducibly via `tests/mariadb-12.3-docker-compose.yml` + `scripts/run-mariadb-12.3-compat.sh` on Linux/Docker hosts.
- **OpenSSL ECDSA Prerequisite:** Production PHP 8.2/8.3 servers must enable `extension=openssl` (`prime256v1` P-256 curve) so `/api/auth.php` issues signed `offlineGrant` tokens (`PRODUCTION_OPENSSL_PREREQUISITES.md`).
- **Offline Sync Contract:** Supports all `17` canonical outbox `opType` mutations across desktop SQLite v3 and server `sync_operation_receipts` (`PHASE5_6_SYNC_CONTRACT.md`).

### Reference 10,000-SKU Performance Baselines (`web/electron/benchmark-10k-skus.mjs`, v1.21.3 reference)
- SQLite 10,000-SKU ingestion (`upsertCatalogSnapshot`): `217.74 ms`
- SQLite 10,000-SKU cashier-scoped read (`getLocalCatalogSnapshot`): `320.94 ms` p50 / `402.11 ms` p95
- Packaged `Barakah Bepaar.exe` window bootstrap + IPC snapshot read (`10,000` SKUs): `1791.52 ms` / `995.2 ms`
- Indexed 10,000-SKU search index build + 200 mixed lookups: `8.8 ms` build, `0.3 ms` p50 / `0.5 ms` p95 (`< 1 ms` max)

---

## 5. Hardware Setup Instructions & Physical Acceptance Checklist (`Settings → Settings and System Configuration`)

### A. Thermal Receipt Printer (`58mm` / `80mm`)
1. Install the manufacturer Windows driver and verify printer status is **Ready** in Windows **Printers & Scanners**.
2. In Barakah Bepaar, open **Settings**, scroll to **Thermal Printer & Cash Drawer**:
   - Click **Refresh** and choose your thermal queue under **Receipt Printer** (or keep **System Default Printer**).
   - Select **Paper Width**: `80mm Thermal` (`48` ESC/POS columns) or `58mm Thermal` (`32` columns).
   - Keep **Silent Print** checked for uninterrupted billing (`Alt+P` prints directly without an OS dialog while keeping the on-screen preview modal visible until closed).
   - Click **Test Print** to confirm alignment and cutter feed.

### B. Cash Drawer (RJ11 via Receipt Printer Kick Port)
1. Plug the drawer's **RJ11** cable into the **DK / Cash Drawer** port on the back of the thermal receipt printer (Windows `winspool.Drv` sends ESC/POS Pin 2 pulse bytes `1B 70 00 19 FA` in `RAW` mode; standalone USB-serial drawers without a printer queue are not supported).
2. In **Settings → Thermal Printer & Cash Drawer**, enable **Open on Cash Payment**.
3. Sign in online as an **Administrator** and click **Test Drawer** (`ADMIN_SETTINGS_TEST`) to verify mechanical pop.
4. **Security & Duplicate Protection:**
   - Drawer opens strictly for committed **`CASH`** or positive-cash **`SPLIT`** invoices (never `UPI`, `CARD`, `CREDIT`, cancelled bills, or `EST` estimates).
   - Once triggered for an invoice (`billId`, `billNo`, `operationId`), duplicate triggers are **blocked both within the session and across application restarts** via durable SQLite (`local_app_settings`) + `logs/drawer-triggered.json`.

### C. Barcode Scanner (`BCODE` Disabled by Default)
1. Plug in the **USB HID Keyboard Wedge** scanner and program it to send a **Carriage Return (`Enter` / `\r`)** suffix after every scan.
2. **Important Default Behavior:** **`BCODE` is UNCHECKED (disabled) by default** on every fresh counter terminal (`barakah_pos_bcode_enabled_v1` unset), keeping manual **Item Code** (`data-nav-order="100"`) active.
3. On counters equipped with a barcode scanner, check the **`BCODE`** box in the POS top toolbar:
   - Displays the yellow **Barcode** field (`data-nav-order="90"`), focuses it on `F1`, and matches primary product barcodes, variant barcodes, and `extraBarcodes`.
   - Uncheck **`BCODE`** at manual-entry counters to hide the barcode field and prevent stray scanner characters from querying barcodes.

### D. Hardware & Offline Quick Troubleshooting
| Symptom | Cause | Action |
| :--- | :--- | :--- |
| **`PRINTER_DISCONNECTED` / `PRINT_JOB_FAILED`** | USB/power loose, paper out, or wrong queue | Fix printer readiness, keep receipt modal open, click **Print (`Alt+P`)** again. |
| **`CASH_DRAWER_DUPLICATE_BLOCKED`** | Drawer already opened once for that invoice (including before app restart) | Expected anti-tamper guard; use physical key if manual reopen is required. |
| **`CASH_DRAWER_UNAUTHORIZED` on Test Drawer** | Cashier role (`User`) or offline login | Log in online as **Administrator** to run **Test Drawer**. |
| **Scanner doesn't match barcodes** | `BCODE` unchecked or scanner lacks `Enter` suffix | Check **`BCODE`** in the POS toolbar and configure scanner `CR` suffix. |
| **Loopback port collision (`41731`)** | Second instance or stale process holding port `41731` | Close lingering `Barakah Bepaar.exe` in Task Manager and relaunch. |

