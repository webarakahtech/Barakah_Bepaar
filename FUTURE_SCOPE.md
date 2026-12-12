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
