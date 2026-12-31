# Barakah Bepaar — Cashier Counter Operations Manual

Role scope: `User` (signed in via the **Shop / Staff** tab with assigned branch counter ID).

---

## 1. Signing In (Online & Verified Offline Mode)
1. Launch **Barakah Bepaar** from the Desktop shortcut (`Barakah Bepaar`).
2. Select **Shop / Staff**, enter your **Shop Counter ID** (e.g., `QASHOP1`) and password, and click **Start Shop Counter**.
3. Check the top-right status pill before starting your shift:
   - **Online · Synced (Green):** Connected to HQ server; catalog, stock balances, and receipts are up to date.
   - **Offline (`N queued`) (Red):** Counter is running securely on local SQLite within your signed offline authorization TTL. Bills are saved locally and sync automatically when internet returns.
   - **Auth Required (Amber):** Offline authorization expired or server requires fresh password verification — click pill or enter password in **Online Re-Authentication Required** to resume sync without losing queued bills.

---

## 2. Fast Keyboard-Driven Billing (`Classic Sales Terminal`)

### Adding Items
- **Standard / Manual Counter (`BCODE` unchecked — verified default on clean terminals):**
  1. Type product **Code** in **`Item Code...`** (`data-nav-order="100"`) or product name prefix in **Name** popup (indexed search responds in `< 1 ms` across 10,000+ SKUs), then press **`Enter`**.
  2. Focus jumps to **`Qty`** (`data-nav-order="140"`). Enter quantity: whole integers are enforced for discrete items (`Nos`, `PCS`, `Box`, `Dozen`), while weighted/volume units (`Kg`, `g`, `L`, `ml`) and fractional sub-unit conversions (e.g. `500 ml` sold from `1 Can = 5 L` = `0.100 Can`) accept three-decimal precision and press **`Enter`**.
  3. Repeat for all cart items.
- **Barcode Scanner Counter (`BCODE` checked manually per scanner counter):**
  1. Check **`BCODE`** once to reveal the yellow **Barcode** field (`Scan Barcode / Code...`, `data-nav-order="90"`).
  2. Scan barcode with USB HID scanner (with `Enter` suffix) — item adds cleanly and focus returns ready for the next scan.

### Essential Counter Shortcuts
| Shortcut | Action |
| :--- | :--- |
| **`Ctrl+N`** | Clear and start a **New Bill** |
| **`Enter`** (on empty code box / save button) | Start / advance **Save Bill Wizard** (`Cash` / `Credit` / `UPI / Split`) |
| **`F2`** | Open full **UPI / Split / Card** payment dialog directly |
| **`F1`** | Jump focus back to Product / Barcode entry |
| **`F5`** | Cycle **Rate Type** (`1 RRate` Retail / `2 SRate` Special / `3 WRate` Wholesale) — if permitted |
| **`F6`** | Search & select registered **Customer** (for Credit / Udhar or Loyalty points; default is `F1 CASH`) |
| **`Ctrl+X`** | Delete selected cart line |
| **`F11` / `F12`** | **Hold Bill** (park current cart) / **Retrieve Hold** |
| **`F8` / `F7`** | Navigate **Last Bill** / **Next Bill** (`|<`, `<<`, `>>`, `>|` arrows at bottom-right) |
| **`Alt+P`** | **Print Slip** (opens thermal receipt modal or sends silent print) |
| **`Esc`** | Close modal / clear dialog |

### Completing Payment & Printing
1. Click **Save** (or press `Enter` on empty item entry):
   - Follow the sequential **Credit Confirmation** (`No` for Cash/UPI, `Yes` for Credit if registered customer selected) and **GPay / UPI Confirmation** dialogs, or press **`F2`** for Split/Card/Cash tender with change calculation.
2. When the bill commits to server or local SQLite WAL:
   - **Thermal Receipt** opens cleanly on screen; with **Silent Print** enabled in Settings, receipt prints to the configured thermal printer.
   - If payment was **`CASH`** (or **`SPLIT`** with `cash > 0`) and cash drawer is enabled, the **RJ11 cash drawer** pops automatically **once** per invoice (`EST` estimates and `UPI`/`CARD`/`CREDIT` bills never open the drawer).

---

## 3. Branch Stock Transfers, Hold/Retrieve & End-of-Shift Tasks
- **Stock Transfer to Own Branches:** Switch to the **`Stock Transfer to Own Branches`** tab (CR-02) inside the Sales Terminal to initiate/track authorized inter-branch stock moves when enabled.
- **Shop Manager Console (`Transactions → Shop Staff, Shifts, Salary & Expenses` or top navbar):** Visible **only** to `Administrator` or branch managers explicitly granted CR-03 manager permissions (`viewShopStaff`, `manageShopShifts`, `viewShopSalary`, `manageShopExpenses`, `viewShopRent`, `viewShopProfit`), and completely hidden from standard Cashiers. Provides branch-scoped (`shopId`-locked) management of shift allocations (`1st Shift` / `2nd Shift`), EB tariff/bill entry, permitted branch expenses, and read-only Rent/Profit view (monthly Shop Rent approval remains HQ Admin-only).
- **Branch Customer Sync:** Adding a customer from POS (`F6` / **Customer Info**) synchronizes cleanly into the HQ Admin **Customers & Udhar** ledger, while `Bill <billNo>` maintains direct receipt-to-stock-movement audit links.
- **Paid In / Paid Out & Denomination (`Transactions` / `Day End Report`):** Count drawer cash notes/coins at shift close in **Denomination**, match total cash collected + Paid In/Out vs **Day End Report** (single-day Z-Report scope `REP-01`), and confirm **Online · Synced** (`0 queued`, `0 rejected`) before logging off (**Exit**).

