# Barakah Bepaar v1.21.3 — Desktop & Hardware Readiness Guide

## 1. Windows Distribution Formats

| Format | Artifact Name | Behavior & Use Case |
| :--- | :--- | :--- |
| **NSIS Installer (Recommended for Counters)** | `Barakah-Bepaar-Setup-1.21.3-x64.exe` | Installs per-user binaries cleanly without mandatory external Node.js or npm; creates **Desktop** and **Start Menu (`Barakah Tech\Barakah Bepaar`)** shortcuts; preserves `barakah-data` across upgrades and uninstalls (`deleteAppDataOnUninstall: false`). |
| **Portable Executable** | `Barakah-Bepaar-1.21.3-Portable-x64.exe` | Single self-contained executable (`app.asar` + Chromium + `node:sqlite`) for rapid standby terminal launch or IT staging. Stores runtime data in `%APPDATA%\Barakah Bepaar\barakah-data` (or `BARAKAH_USER_DATA_DIR`). |

### Data Directory Layout (Isolated from Application Install Folder)
All store data lives strictly outside `%LOCALAPPDATA%\Programs\Barakah Bepaar`:
- `%APPDATA%\Barakah Bepaar\barakah-data\database\barakah.sqlite` (+ `-wal` / `-shm` + `recovery-watermark.json`)
- `%APPDATA%\Barakah Bepaar\barakah-data\config\backend.json` (`apiTarget` HTTPS URL)
- `%APPDATA%\Barakah Bepaar\barakah-data\backups\` (up to 5 rotated verified SQLite backups)
- `%APPDATA%\Barakah Bepaar\barakah-data\logs\hardware-events.jsonl` and `drawer-triggered.json`
- `%APPDATA%\Barakah Bepaar\barakah-data\snapshots\`

---

## 2. Clean Installation & Secure Backend Configuration

1. **Interactive Install:** Run `Barakah-Bepaar-Setup-1.21.3-x64.exe`, choose destination directory if needed, and finish installation. Launch from the Desktop shortcut (**Barakah Bepaar**).
2. **Unattended / Managed Provisioning:**
   ```cmd
   Barakah-Bepaar-Setup-1.21.3-x64.exe /S /BACKEND_URL=https://pos.yourstore.com /D=C:\BarakahBepaar
   ```
   - `/BACKEND_URL=` enforces `https://` and rejects embedded credentials (`@`), quotes, backslashes, or spaces.
   - Upgrades do **not** overwrite an existing `backend.json` unless `/OVERWRITE_BACKEND=1` is passed explicitly.
3. **First-Run GUI Configuration:**
   - Click **Server Setup** on the Login screen (or **Settings → Desktop Runtime & Local Bridge → Configure**).
   - Enter the production `https://` API origin (`http://` is blocked for all non-loopback targets).
   - Once saved, the status pill turns green (**Server Configured**). Switching to a different backend origin is blocked whenever unresolved offline operations exist in the outbox.
4. **Upgrade & Uninstall Behavior:**
   - Upgrades from `v1.21.1` to `v1.21.3` preserve `barakah.sqlite`, `local_outbox`, `backend.json`, and signed offline credentials, while clearing legacy PWA Service Worker/CacheStorage entries cleanly so new desktop chunks load immediately.
   - Uninstalling removes binaries and shortcuts cleanly while leaving `barakah-data` intact.

---

## 3. Windows Code-Signing Requirements (Pre-Public Distribution)

Current build artifacts are compiled with `"signAndEditExecutable": false` and unsigned PE headers (`cscInfo=null`). Before distributing binaries to live client counters without Windows SmartScreen warnings:
1. Obtain a **Code Signing Certificate** (EV Authenticode USB/HSM token, Azure Trusted Signing, or OV `.pfx`).
2. Configure signing credentials in the release pipeline (`CSC_LINK` / `CSC_KEY_PASSWORD` or `win.signtoolOptions.sign` custom HSM script) with an **RFC 3161 timestamp server**.
3. Set `"signAndEditExecutable": true` in `web/electron-builder.json` so `Barakah Bepaar.exe`, `__uninstaller-nsis-*.exe`, `Barakah-Bepaar-Setup-*.exe`, and `Barakah-Bepaar-*-Portable-*.exe` carry embedded PE metadata and valid Authenticode signatures.

---

## 4. MariaDB 12.3 & OpenSSL Compatibility

- **Backend Database:** Tested continuously against **MariaDB 12.3** + **PHP 8.3** in CI (`qa-verify.yml`) and locally against **MySQL 8.0.43** + **PHP 8.3.37** over HTTPS TLS.
- **OpenSSL ECDSA Prerequisite:** Production PHP 8.2/8.3 servers must enable `extension=openssl` (`prime256v1` P-256 curve) so `/api/auth.php` issues signed `offlineGrant` tokens (`PRODUCTION_OPENSSL_PREREQUISITES.md`).

---

## 5. Hardware Setup Instructions (`Settings → Settings and System Configuration`)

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

