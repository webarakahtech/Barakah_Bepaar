# Barakah Bepaar — Client Onboarding Procedures

Complete setup order for bringing a new client store and its branches online cleanly on **v1.22.0**. Do **not** import live client data into staging/QA environments; execute these steps on the target store environment during authorized onboarding.

---

## Step 0: Pre-Onboarding Hosting & Release Verification (Non-Destructive)
Before onboarding any store account or master data on an authorized server:
1. Verify deployed archive traceability against `SHA256SUMS.txt` and `release-manifest-1.22.0-<sha>.json` (`scripts/verify-release-manifest.mjs`), confirming `api/config.php` is preserved intact on the host and never overwritten by deployment archives.
2. Run the read-only PHP/DB & OpenSSL ECDSA preflight check:
   - On server CLI (if permitted): `php tests/check_hosting_prereqs.php` (verifies PHP `8.2/8.3`, `pdo_mysql`, `mbstring`, `json`, `openssl` `prime256v1`, database connectivity, and `18/18` required tables including CR-03 tables without writing rows).
   - Over HTTPS from admin workstation: `node scripts/check-hosting-readiness.mjs --base-url https://pos.yourstore.com --require-https` (verifies TLS, `/api/health.php`, and `401` unauthenticated gates).

---

## Step 1: Business & Branch Configuration
1. Sign in via the **Admin** tab (`Administrator` credentials) over HTTPS (`Server Configured`).
2. **Company Profile (`Dashboard → Settings → Company Information` / POS `File → Company Info`):**
   - Set exact legal **Company Name**, **Address**, **Phone**, and **15-character GSTIN** (displayed on thermal receipts, GST reports, and invoices).
   - Set custom **Receipt Footer** note (`Thank you!`).
3. **Shops & Branches (`Admin → Shops`):**
   - Define **Headquarters (HQ / Central)** inventory pool and each physical retail counter/branch (`shop-1`, `shop-2`, etc.) with branch name, code, and active flag.
   - Verify invoice prefix conventions (e.g. `SI` / branch prefix `SH1-...`) and ensure one registered terminal is paired per offline-capable counter.

## Step 2: Administrator, Shop Manager & Cashier Accounts (`Admin → Staff & Attendance`)
1. Create dedicated **Administrator** accounts for owners/executives (`level: Administrator`) with strong passwords (never share default credentials).
2. Change or rotate the bootstrap Admin password immediately after initial setup (`api/users.php` enforces bcrypt hashing cleanly across concurrent logins).
3. Create branch **Shop Manager** and **Cashier / Staff** accounts (`level: User`) bound explicitly to each counter's assigned `shopId`:
   - Enforce strong PIN/password rules and configure granular permissions (`salesInformation`, `addCustomer`, `receiptInformation`, etc.) plus optional CR-03 **Shop Manager** permissions (`viewShopStaff`, `manageShopShifts`, `viewShopSalary`, `manageShopExpenses`, `viewShopRent`, `viewShopProfit`).
   - Standard **Cashiers** remain strictly blocked from financial purchase cost (`purchasePrice`, `costTotal`) and Shop Manager consoles; granting `viewShopProfit` to a branch Manager exposes own-shop COGS & Profitability Matrix only without revealing HQ supplier `purchasePrice`.
   - Confirm each branch account logs in cleanly on the **Shop / Staff** tab and receives an ECDSA-signed offline grant (`Offline Grant Verified`) while connected over HTTPS.
4. Configure **Shifts & Shop-Wise Staff Allocations (`1st Shift` / `2nd Shift` / Weekly / Temporary / Effective):**
   - Set shift timings (e.g., `1st Shift`, `2nd Shift`), grace periods, and assign active staff schedules per branch (`upsert_staff_allocation` blocks overlapping active branch allocations cleanly).

## Step 3: GST Tax Configuration & Universal Units of Measurement (`Masters → Tax Information` / `Admin → Masters`)
1. Review pre-configured GST tax slabs matching product categories:
   - `TAX-0` (`GST 0% Exempt`), `TAX-NIL` (`Nil Rated 0%`), `TAX-ZERO` (`Zero Rated 0%`), `TAX-NONGST` (`Non-GST 0%`)
   - `TAX-5` (`2.5% CGST + 2.5% SGST`), `TAX-12` (`6% + 6%`), `TAX-18` (`9% + 9%`), `TAX-28` (`14% + 14%`) + optional CESS %.
2. Confirm legacy tax mappings if migrating prior T1–T4 catalogues (`v1_21_3_legacy_gst_slab_mapping.sql`), and apply `v1_22_0_cr03_client_customizations.sql` on upgraded MariaDB/MySQL hosts before enabling CR-03 workflows.
3. Configure **Universal UOM & Packaging Conversions (CR-03):**
   - Verify semantic classes across **Count** (`Nos`, `PCS`, `Dozen`), **Weight** (`Kg`, `g`), **Volume** (`L`, `ml`), and **Packaging Containers** (`Bag`, `Box`, `Can`, `Tin`, custom units) with explicit packaging content rules (e.g., `1 Bag = 10 Kg`, `1 Box = 60 Pcs`, `1 Can = 5 L`, `1 Tin = 15 Kg`).
   - Explicit configured `semanticType` governs conversion math cleanly even when containers/labels are customized; weight/volume inventory retains 3-decimal canonical precision while discrete items enforce whole-integer selling quantities.
   - Review any legacy products flagged in the **Ambiguous UOM Review** notice before modifying their historical conversion factors.

## Step 4: Categories, Products & Sub-Masters (`Admin → Masters → Add Product / Receive Stock`)
1. Create product categories (`CAT-01` etc.) with English and optional Tamil category names.
2. Create **Base / Master Products** (`Code`, `Name`, optional `Tamil Name`, `Category`, `Base Unit`, explicit `Pack Content Qty & Unit`, `HSN Code`, `Tax Slab`, `Purchase Rate` [admin-only], `MRP`, `Retail Rate` (`RRate`), `Wholesale Rate` (`WRate`), `Special/Branch Rate` (`SRate`), `Primary Barcode`).
3. **Sub-Masters / Pack & Loose Pair (CR-01 / CR-03):**
   - Use **+ Pack & Loose Pair** or unit-appropriate quick presets (`Kg/g`, `L/ml`, `Box/Pcs`, `Bag/Kg`, `Can/L`) to attach sellable variants (`factorToBase`, unique code/barcode, branch `shopRates`) deducting accurately from the shared Master Product pool.

## Step 5: Bulk Product Onboarding (`Admin → Masters → Bulk Excel/CSV Import`)
1. Click **Download Template** (`downloadProductImportTemplate`) inside **Masters → Products** to obtain the exact column schema.
2. Populate SKU rows (item codes, names, Tamil labels, HSN, tax slab IDs, units, packaging content, barcodes, MRP, rates, and **never** use formulas with errors or invalid fractional units for discrete count items).
3. Upload the `.xlsx`/`.csv` file (`parseProductImportWorkbook`), inspect the **validation preview table** (duplicates, invalid HSN/tax/rate warnings), resolve any highlighted rows, and click **Apply Import** (`delta` synced to PHP/MariaDB).

## Step 6: Suppliers, Customers, Opening Stock, Rent & EB Tariffs
1. **Suppliers (`Admin → Masters` / `POS → Masters → Supplier Information`):** Enter supplier name, GSTIN, phone, address, and opening payable balance.
2. **Customers (`Admin → Customers & Udhar` / `POS → Masters → Customer Information`):**
   - Keep default walk-in customer **`F1` (`CASH`)** active for rapid counter billing.
   - Add regular/credit/loyalty customers (`upsert_customer`); customers added directly from Shop POS counters synchronize into **Admin → Customers & Udhar**.
3. **Opening Stock (`Admin → Inventory` / `Add Product / Receive Stock`):**
   - Record initial HQ or shop stock cleanly via **Opening Stock** (generating distinct `OPEN-...` lots/movements, `INV-01`) or **New Purchase Invoice** (preserving batch cost rates), then allocate counter quantities to branches via **HQ Allocation / Stock Transfer**.
4. **Shop Rent & Electricity (EB) Configuration (`Admin → Expenses, Rent & EB`):**
   - Configure monthly **Shop Rent** templates per branch (`monthlyRent`, `dueDay`, landlord details; HQ Admin approves/posts payments cleanly).
   - Configure branch **EB Tariff Rules** (`Flat` per-unit rate or custom multi-tier `Slab` schedule + fixed charge + duty % + surcharge — zero hardcoded statutory rates).

## Step 7: Payment Methods & Terminal Peripheral Configuration
1. **UPI Slots (`Admin → Settings` / `POS Payment Setup`):** Configure store UPI handles (`UPI Slot 1 / 2 / GPay` labels and QR references) so cashiers select valid payment channels cleanly.
2. **Per-Counter Terminal Setup:** On every counter PC running `Barakah Bepaar.exe`:
   - Configure `backend.json` HTTPS server URL via **Server Setup**.
   - Open **Settings → Settings and System Configuration**: choose display language (**English** or **தமிழ்**), select **Receipt Printer** (`80mm`/`58mm`), enable **Silent Print**, enable **Open on Cash Payment** for RJ11 counters, configure Serial Weighing Scale (`COM` + `9600 8-N-1`) if attached, and check **`BCODE`** on the POS toolbar *only* on counters with barcode scanners.

