# Barakah Bepaar — Future Scope & Pending Roadmap

A living checklist of deferred enhancements and enterprise upgrades planned for upcoming releases.

---

## 1. Desktop Auto-Updation (`electron-updater`)
- **Status:** Pending *(defer until core structure is ~90% finalized)*
- **Details & Checklist:** See [PENDING_AUTO_UPDATER.md](./PENDING_AUTO_UPDATER.md)
- Configure `electron-updater` in `web/electron/main.cjs`, `web/electron-builder.json`, `web/package.desktop.json`, and `SettingsModal.tsx` with GitHub Releases or Hostinger generic feed.

---

## 2. Enterprise Product Master Upgrades (Supermarket & Hypermarket Standard)
- [ ] **Live Margin % & Guardrail Warnings:** Auto-calculate `Margin % = (Retail - Purchase) / Retail` in Add/Edit Product Master and warn inline if `Retail < Purchase` or `Retail > MRP`.
- [ ] **Tax Inclusive vs. Tax Exclusive Pricing Toggle:** Support per-product `Incl. GST` / `Excl. GST` toggle for Retail & Purchase rates.
- [ ] **Weighing Scale (`PLU`) Toggle & Rack/Shelf Location:** Expose `isWeighingMachine` (PLU) and default `Shelf / Rack / Aisle` fields directly inside Edit Product Master and shelf label prints.
- [ ] **Multiple / Alias Barcodes per SKU:** Allow linking multiple manufacturer EAN/UPC barcodes to one Master product (for MRP batch changes without duplicate SKUs).
- [ ] **Active / Inactive SKU Toggle & Brand Master:** Soft-deactivate seasonal/discontinued SKUs (hidden from POS while keeping historical reports intact) and add a dedicated Brand filter/master.
- [ ] **Custom UOM Family & Conversion Factor in Base Units Master:** Allow defining `Weight` / `Volume` / `Count` family and default pack conversion multiplier directly inside **Masters → Base Units**.

---

## 3. Deferred Inventory & Branch Stock Features *(Build Only When Client Requests)*
- [ ] **Damaged / Expired Goods Write-Off Inside a Shop:** Dedicated shop-level damage/expiry workflow (requiring reason + owner approval) with loss reporting, rather than handling damaged shop items as a Return/Exchange to HQ.
- [ ] **Dedicated HQ Stock Adjustment Modal with Reason Codes:** Dedicated physical cycle-count adjustment screen for HQ (for now, wrong HQ counts are corrected via **Masters → Edit → HQ Stock**, logged silently in `stock_movements`).
- [ ] **Owner Audit Log Viewer UI (`admin_audit_logs`):** Read-only Admin Owner UI to browse silent `HQ_CORRECTION` and `PRICE_CHANGE` trails (data is already captured automatically on the server starting in `v1.20.0`).
