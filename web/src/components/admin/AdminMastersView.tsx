import React, { useState } from 'react';
import {
  PackagePlus,
  Tags,
  Truck,
  Percent,
  Plus,
  Edit3,
  Printer,
  Trash2,
  X,
  Barcode,
  Gift,
  Scale,
  Keyboard,
  FileSpreadsheet,
  Upload,
  Download,
  AlertTriangle,
  CheckCircle2
} from 'lucide-react';
import {
  AdminStoreData,
  AdminProduct,
  AdminCategory,
  AdminBaseUnit,
  AdminVendor,
  AdminTaxSlab,
  ProductVariant,
  RetailSchemeRule,
  formatINR,
  getAvailableBaseUnits,
  getHqBaseRateForSubMaster,
  resolveShopSubMasterRate,
  validateShopRateOverride
} from '../../lib/shopStore';
import {
  ALL_BASE_UNITS,
  generateSubMasterBarcode,
  generateUniqueSubMasterCode,
  getCompatibleUnits,
  getPresetVariantsForBaseUnit,
  getUnitFactorToBase,
  roundStock3,
  sumShopStocks
} from '../../lib/uom';
import { AdminNotifyFn, AdminConfirmFn } from './AdminNotifications';
import { AdminDeltaAction } from '../../lib/apiClient';
import { TamilKeyboardPopover } from '../TamilKeyboardPopover';
import { extractTamilSegment, formatUnifiedProductName } from '../../lib/tamilKeyboard';
import {
  applyImportedProductsToStore,
  downloadProductImportTemplate,
  ParsedExcelImportResult,
  parseProductImportWorkbook
} from '../../lib/excelProductImport';

interface AdminMastersViewProps {
  store: AdminStoreData;
  searchQuery: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => void;
  onNotify: AdminNotifyFn;
  onConfirm?: AdminConfirmFn;
  isEnglish?: boolean;
}

export const AdminMastersView: React.FC<AdminMastersViewProps> = ({
  store,
  searchQuery,
  onUpdateStore,
  onDeltaUpdate,
  onNotify,
  onConfirm,
  isEnglish = true
}) => {
  const [subTab, setSubTab] = useState<'products' | 'shop_pricing' | 'categories' | 'base_units' | 'suppliers' | 'taxes' | 'schemes'>('products');

  // Product CRUD modal state
  const [prodModalOpen, setProdModalOpen] = useState(false);
  const [editingProdId, setEditingProdId] = useState<string | null>(null);
  const [pCode, setPCode] = useState('');
  const [pName, setPName] = useState('');
  const [tamilKbOpen, setTamilKbOpen] = useState(false);
  const [pCategory, setPCategory] = useState(store.categories?.[0]?.name || 'Spices & Masala');
  const [pUnit, setPUnit] = useState('Kg');
  const [pBoxSize, setPBoxSize] = useState('50');
  const [pPurchasePrice, setPPurchasePrice] = useState('100');
  const [pMrp, setPMrp] = useState('150');
  const [pRate, setPRate] = useState('135');
  const [pWholesaleRate, setPWholesaleRate] = useState('125');
  const [pBranchRate, setPBranchRate] = useState('120');
  const [pCentralStock, setPCentralStock] = useState('100');
  const [pLowThresh, setPLowThresh] = useState('15');
  const [pBarcode, setPBarcode] = useState('');
  const [pHsnCode, setPHsnCode] = useState('');
  const [pTaxSlabId, setPTaxSlabId] = useState('TAX-5');
  const [pVariants, setPVariants] = useState<ProductVariant[]>([]);
  const [sizeDrafts, setSizeDrafts] = useState<Record<string, string>>({});
  const [expandedSubRates, setExpandedSubRates] = useState<Record<string, boolean>>({});
  const [showArchivedSubs, setShowArchivedSubs] = useState(false);
  const [pricingShopId, setPricingShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [shopPriceDrafts, setShopPriceDrafts] = useState<Record<string, string>>({});

  // Offers, Schemes & Loyalty state
  const [schemeName, setSchemeName] = useState('');
  const [schemeType, setSchemeType] = useState<RetailSchemeRule['type']>('BUY_X_GET_Y');
  const [schemeProductCode, setSchemeProductCode] = useState(store.products?.[0]?.code || '');
  const [schemeCategory, setSchemeCategory] = useState(store.categories?.[0]?.name || 'Spices & Masala');
  const [schemeBuyQty, setSchemeBuyQty] = useState('2');
  const [schemeFreeQty, setSchemeFreeQty] = useState('1');
  const [schemeDiscountPct, setSchemeDiscountPct] = useState('5');
  const [loyaltyEarnInput, setLoyaltyEarnInput] = useState(String(store.loyaltyEarnPer100 ?? 1));

  // Barcode sticker modal
  const [barcodeProd, setBarcodeProd] = useState<AdminProduct | null>(null);
  const [labelQty, setLabelQty] = useState('6');

  // Excel / CSV Bulk Importer modal
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importParsed, setImportParsed] = useState<ParsedExcelImportResult | null>(null);
  const [importFileName, setImportFileName] = useState('');
  const [importDupMode, setImportDupMode] = useState<'skip' | 'update'>('skip');
  const [importFilter, setImportFilter] = useState<'all' | 'issues'>('all');
  const importFileRef = React.useRef<HTMLInputElement | null>(null);

  const handleImportFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const parsed = parseProductImportWorkbook(new Uint8Array(buf), store);
      setImportFileName(file.name);
      setImportParsed(parsed);
      setImportFilter('all');
    } catch (err) {
      onNotify({
        type: 'error',
        title: 'Import Parse Failed',
        message: err instanceof Error ? err.message : 'Unable to read Excel/CSV file.'
      });
    }
  };

  const handleConfirmExcelImport = () => {
    if (!importParsed || importParsed.products.length === 0) return;
    const { nextStore, addedCount, updatedCount, skippedCount } = applyImportedProductsToStore(
      store,
      importParsed,
      importDupMode
    );
    onUpdateStore(nextStore);
    onNotify({
      type: 'success',
      title: 'Bulk Product Import Complete',
      message: `Added ${addedCount}, Updated ${updatedCount}, Skipped ${skippedCount} existing.`
    });
    setImportModalOpen(false);
    setImportParsed(null);
    setImportFileName('');
  };

  // Category CRUD state
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [catName, setCatName] = useState('');
  const [catTamil, setCatTamil] = useState('');
  const [catDesc, setCatDesc] = useState('');

  // Base Unit CRUD state
  const [editingUnitId, setEditingUnitId] = useState<string | null>(null);
  const [unitName, setUnitName] = useState('');
  const [unitDesc, setUnitDesc] = useState('');

  // Supplier CRUD state
  const [editingSupId, setEditingSupId] = useState<string | null>(null);
  const [supName, setSupName] = useState('');
  const [supPhone, setSupPhone] = useState('');
  const [supCategory, setSupCategory] = useState(store.categories?.[0]?.name || 'Groceries');

  // Tax Slab CRUD state
  const [editingTaxId, setEditingTaxId] = useState<string | null>(null);
  const [taxName, setTaxName] = useState('');
  const [taxCgst, setTaxCgst] = useState('2.5');
  const [taxSgst, setTaxSgst] = useState('2.5');
  const [taxCess, setTaxCess] = useState('0');

  const categories = store.categories || [];
  const baseUnits = store.baseUnits || [];
  const availableBaseUnits = getAvailableBaseUnits(store);
  const taxSlabs = store.taxSlabs || [];

  const filteredProducts = store.products.filter(
    p =>
      !searchQuery.trim() ||
      p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (p.tamilName || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.code.toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.category.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const openNewProductModal = () => {
    const used = new Set(
      store.products.flatMap(p => [
        p.code.trim().toUpperCase(),
        ...(p.variants || []).map(v => (v.code || '').trim().toUpperCase())
      ])
    );
    let nextNum = 502 + store.products.length;
    while (used.has(String(nextNum))) nextNum += 1;
    setEditingProdId(null);
    setPCode(String(nextNum));
    setPName('');
    setTamilKbOpen(false);
    setPCategory(categories[0]?.name || 'Groceries');
    setPUnit('Kg');
    setPBoxSize('25');
    setPPurchasePrice('80');
    setPMrp('120');
    setPRate('110');
    setPWholesaleRate('102');
    setPBranchRate('96');
    setPCentralStock('100');
    setPLowThresh('12');
    setPBarcode(`890100000${nextNum}`);
    setPHsnCode('');
    setPTaxSlabId(taxSlabs[1]?.id || taxSlabs[0]?.id || 'TAX-5');
    setPVariants([]);
    setExpandedSubRates({});
    setShowArchivedSubs(false);
    setProdModalOpen(true);
  };

  const openEditProductModal = (p: AdminProduct) => {
    setEditingProdId(p.id);
    setPCode(p.code);
    setPName(formatUnifiedProductName(p.name, p.tamilName));
    setTamilKbOpen(false);
    setPCategory(p.category);
    setPUnit(p.unit);
    setPBoxSize(String(p.boxSize));
    setPPurchasePrice(String(p.purchasePrice));
    setPMrp(String(p.mrp));
    setPRate(String(p.rate));
    setPWholesaleRate(String(p.wholesaleRate));
    setPBranchRate(String(p.branchRate));
    setPCentralStock(String(p.centralStock));
    setPLowThresh(String(p.lowStockThreshold));
    setPBarcode(p.barcode);
    setPHsnCode(p.hsnCode || '');
    setPTaxSlabId(p.taxSlabId || 'TAX-5');
    setPVariants(p.variants ? p.variants.map(v => ({ ...v })) : []);
    setExpandedSubRates({});
    setShowArchivedSubs(false);
    setProdModalOpen(true);
  };

  const collectCatalogCodesAndBarcodes = (excludeProductId: string | null) => {
    const usedCodes = new Set<string>();
    const usedBarcodes = new Set<string>();
    for (const prod of store.products) {
      if (prod.id === excludeProductId) continue;
      if (prod.code) usedCodes.add(prod.code.trim().toUpperCase());
      if (prod.barcode) usedBarcodes.add(prod.barcode.trim());
      for (const sv of prod.variants || []) {
        if (sv.code) usedCodes.add(sv.code.trim().toUpperCase());
        if (sv.barcode) usedBarcodes.add(sv.barcode.trim());
      }
    }
    return { usedCodes, usedBarcodes };
  };

  const finalizeSubMastersForSave = (list: ProductVariant[], parentCode: string): ProductVariant[] => {
    const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
    usedCodes.add(parentCode.trim().toUpperCase());
    if (pBarcode.trim()) usedBarcodes.add(pBarcode.trim());
    return list.map(v => {
      const codeUpper = (v.code || '').trim().toUpperCase();
      let finalCode = (v.code || '').trim();
      if (!finalCode || usedCodes.has(codeUpper)) {
        finalCode = generateUniqueSubMasterCode(usedCodes, parentCode);
      } else {
        usedCodes.add(codeUpper);
      }
      const rawBc = (v.barcode || '').trim();
      let finalBc = rawBc;
      if (!finalBc || usedBarcodes.has(finalBc)) {
        finalBc = generateSubMasterBarcode(usedBarcodes, parentCode, finalCode);
      } else {
        usedBarcodes.add(finalBc);
      }
      return {
        ...v,
        id: v.id.startsWith('var-new-') ? `var-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` : v.id,
        code: finalCode,
        barcode: finalBc,
        stockMode: 'master',
        archived: Boolean(v.archived),
        factorToBase: roundStock3(Math.max(0.001, Number(v.factorToBase) || 1))
      };
    });
  };

  const handleSaveProduct = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pName.trim() || !pCode.trim()) {
      onNotify({ type: 'error', title: 'Missing Product Details', message: 'Product Code and Name are required.' });
      return;
    }

    const trimmedCode = pCode.trim();
    const codeUpper = trimmedCode.toUpperCase();
    const cleanName = pName.trim();
    const derivedTamil = extractTamilSegment(cleanName) || cleanName;
    const rateVal = Number(pRate) || 0;
    const wsVal = Number(pWholesaleRate) || Number((rateVal * 0.94).toFixed(2));
    const brVal = Number(pBranchRate) || Number((rateVal * 0.9).toFixed(2));
    const hqQty = Math.max(0, roundStock3(Number(pCentralStock) || 0));
    const cleanVariants = finalizeSubMastersForSave(pVariants, trimmedCode);

    // Duplicate Master & Sub-Master Code enforcement across catalog
    const collidingOwner = store.products.find(p => {
      if (editingProdId && p.id === editingProdId) return false;
      if (p.code.trim().toUpperCase() === codeUpper) return true;
      return (p.variants || []).some(v => (v.code || '').trim().toUpperCase() === codeUpper);
    });
    if (collidingOwner) {
      onNotify({
        type: 'error',
        title: 'Duplicate Product Code',
        message: `Code #${trimmedCode} is already used by ${collidingOwner.name}.`
      });
      return;
    }
    const seenVariantCodes = new Set<string>([codeUpper]);
    for (const v of cleanVariants) {
      const vc = (v.code || '').trim().toUpperCase();
      if (!vc) continue;
      if (seenVariantCodes.has(vc)) {
        onNotify({
          type: 'error',
          title: 'Duplicate Sub-Master Code',
          message: `Sub-Master "${v.label}" code #${v.code} collides with another code in this product.`
        });
        return;
      }
      seenVariantCodes.add(vc);
      const extCollision = store.products.find(p => {
        if (editingProdId && p.id === editingProdId) return false;
        return (
          p.code.trim().toUpperCase() === vc ||
          (p.variants || []).some(ov => (ov.code || '').trim().toUpperCase() === vc)
        );
      });
      if (extCollision) {
        onNotify({
          type: 'error',
          title: 'Duplicate Sub-Master Code',
          message: `Sub-Master code #${v.code} is already used by ${extCollision.name}.`
        });
        return;
      }
    }

    if (editingProdId) {
      let updatedProd: AdminProduct | undefined;
      let floorAdjustedCount = 0;
      const nextProducts = store.products.map(p => {
        if (p.id !== editingProdId) return p;
        const keptShopStocks = { ...(p.shopStocks || {}) };
        const nextShopRates: Record<string, Record<string, number>> = {};
        for (const [sid, subMap] of Object.entries(p.shopRates || {})) {
          const cleanSubMap: Record<string, number> = {};
          for (const [subKey, overridePrice] of Object.entries(subMap || {})) {
            const minFloor =
              subKey === '__base__'
                ? rateVal
                : (cleanVariants.find(v => v.id === subKey)?.rate ?? rateVal);
            if (overridePrice > 0 && overridePrice < minFloor) {
              cleanSubMap[subKey] = minFloor;
              floorAdjustedCount++;
            } else if (overridePrice > 0) {
              cleanSubMap[subKey] = overridePrice;
            }
          }
          if (Object.keys(cleanSubMap).length > 0) {
            nextShopRates[sid] = cleanSubMap;
          }
        }
        updatedProd = {
          ...p,
          code: trimmedCode,
          name: cleanName,
          tamilName: derivedTamil,
          category: pCategory,
          unit: pUnit,
          boxSize: Number(pBoxSize) || 1,
          purchasePrice: Number(pPurchasePrice) || 0,
          mrp: Number(pMrp) || rateVal,
          rate: rateVal,
          wholesaleRate: wsVal,
          branchRate: brVal,
          centralStock: hqQty,
          currentStock: sumShopStocks(keptShopStocks),
          lowStockThreshold: Number(pLowThresh) || 10,
          barcode: pBarcode.trim() || p.barcode,
          hsnCode: pHsnCode.trim() || undefined,
          taxSlabId: pTaxSlabId,
          shopStocks: keptShopStocks,
          shopRates: nextShopRates,
          variants: cleanVariants,
          extraRates: [
            { id: 'r1', label: 'Retail Rate', rate: rateVal, unitNote: `Per ${pUnit}` },
            { id: 'r2', label: 'Wholesale Rate', rate: wsVal, unitNote: 'Wholesale Buyer' },
            { id: 'r3', label: 'Branch / Bulk', rate: brVal, unitNote: 'Bulk Pack' },
            ...p.extraRates.filter(r => !['r1', 'r2', 'r3'].includes(r.id))
          ]
        };
        return updatedProd;
      });
      const nextStore = { ...store, products: nextProducts };
      if (onDeltaUpdate && updatedProd) {
        onDeltaUpdate(nextStore, 'upsert_product', { product: updatedProd });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({
        type: 'success',
        title: 'Product Master Updated',
        message: `${cleanName} (#${trimmedCode}) HQ Stock & Sub-Masters synced to Shop POS.${floorAdjustedCount > 0 ? ` Raised ${floorAdjustedCount} lower shop rate override(s) to HQ floor.` : ''}`
      });
    } else {
      const newProd: AdminProduct = {
        id: `prod-${Date.now()}`,
        code: pCode.trim(),
        name: cleanName,
        tamilName: derivedTamil,
        category: pCategory,
        unit: pUnit,
        boxSize: Number(pBoxSize) || 1,
        purchasePrice: Number(pPurchasePrice) || 0,
        mrp: Number(pMrp) || rateVal,
        rate: rateVal,
        wholesaleRate: wsVal,
        branchRate: brVal,
        extraRates: [
          { id: 'r1', label: 'Retail Rate', rate: rateVal, unitNote: `Per ${pUnit}` },
          { id: 'r2', label: 'Wholesale Rate', rate: wsVal, unitNote: 'Wholesale Buyer' },
          { id: 'r3', label: 'Branch / Bulk', rate: brVal, unitNote: 'Bulk Pack' }
        ],
        currentStock: 0,
        lowStockThreshold: Number(pLowThresh) || 10,
        centralStock: hqQty,
        shopStocks: {},
        shopRates: {},
        barcode: pBarcode.trim() || `89010000${pCode.trim()}`,
        hsnCode: pHsnCode.trim() || undefined,
        taxSlabId: pTaxSlabId,
        variants: cleanVariants,
        lastSoldDaysAgo: 0
      };
      const nextStore = { ...store, products: [newProd, ...store.products] };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'upsert_product', { product: newProd });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({
        type: 'success',
        title: 'New Product Added to HQ',
        message: `${newProd.name} created with ${hqQty} ${newProd.unit} in HQ Warehouse (0 in shops until allocated).`
      });
    }
    setSizeDrafts({});
    setProdModalOpen(false);
  };

  const handleAddCategory = (e: React.FormEvent) => {
    e.preventDefault();
    if (!catName.trim()) return;
    if (editingCatId) {
      onUpdateStore({
        ...store,
        categories: categories.map(c =>
          c.id === editingCatId
            ? { ...c, name: catName.trim(), tamilName: catTamil.trim() || catName.trim(), description: catDesc.trim() || c.description }
            : c
        )
      });
      onNotify({ type: 'success', title: 'Category Updated', message: `${catName.trim()} saved.` });
      setEditingCatId(null);
    } else {
      const created: AdminCategory = {
        id: `cat-${Date.now()}`,
        code: `CAT-${String(categories.length + 1).padStart(2, '0')}`,
        name: catName.trim(),
        tamilName: catTamil.trim() || catName.trim(),
        description: catDesc.trim() || 'Custom product category'
      };
      onUpdateStore({ ...store, categories: [created, ...categories] });
      onNotify({ type: 'success', title: 'Category Added', message: `${created.name} is now available for products.` });
    }
    setCatName('');
    setCatTamil('');
    setCatDesc('');
  };

  const handleAddBaseUnit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = unitName.trim();
    if (!clean) return;
    if (
      baseUnits.some(
        u => u.name.toLowerCase() === clean.toLowerCase() && u.id !== editingUnitId
      )
    ) {
      onNotify({ type: 'error', title: 'Duplicate Base Unit', message: `"${clean}" already exists.` });
      return;
    }
    if (editingUnitId) {
      const targetUnit = baseUnits.find(u => u.id === editingUnitId);
      const oldName = targetUnit?.name;
      onUpdateStore({
        ...store,
        baseUnits: baseUnits.map(u =>
          u.id === editingUnitId
            ? { ...u, name: clean, description: unitDesc.trim() || u.description }
            : u
        ),
        products: oldName && oldName !== clean
          ? store.products.map(p => (p.unit === oldName ? { ...p, unit: clean } : p))
          : store.products
      });
      onNotify({ type: 'success', title: 'Base Unit Updated', message: `"${clean}" updated.` });
      setEditingUnitId(null);
    } else {
      const created: AdminBaseUnit = {
        id: `unit-${Date.now()}`,
        code: `U-${String(baseUnits.length + 1).padStart(2, '0')}`,
        name: clean,
        description: unitDesc.trim() || 'Custom product unit'
      };
      onUpdateStore({ ...store, baseUnits: [...baseUnits, created] });
      onNotify({ type: 'success', title: 'Base Unit Added', message: `"${clean}" is now available in the Base Unit dropdown.` });
    }
    setUnitName('');
    setUnitDesc('');
  };

  const handleAddSupplier = (e: React.FormEvent) => {
    e.preventDefault();
    if (!supName.trim() || !supPhone.trim()) {
      onNotify({ type: 'error', title: 'Missing Supplier Info', message: 'Enter both Supplier Name and Phone Number.' });
      return;
    }
    if (editingSupId) {
      onUpdateStore({
        ...store,
        vendors: store.vendors.map(v =>
          v.id === editingSupId
            ? { ...v, name: supName.trim(), phone: supPhone.trim(), category: supCategory }
            : v
        )
      });
      onNotify({ type: 'success', title: 'Supplier Updated', message: `${supName.trim()} details saved.` });
      setEditingSupId(null);
    } else {
      const created: AdminVendor = {
        id: `v-${Date.now()}`,
        code: `SUP-${String(store.vendors.length + 1).padStart(2, '0')}`,
        name: supName.trim(),
        phone: supPhone.trim(),
        category: supCategory,
        totalPurchased: 0,
        totalPaid: 0,
        balanceDue: 0
      };
      onUpdateStore({ ...store, vendors: [created, ...store.vendors] });
      onNotify({ type: 'success', title: 'Supplier Added', message: `${created.name} (${created.code}) added to Vendor Ledger.` });
    }
    setSupName('');
    setSupPhone('');
  };

  const handleAddTaxSlab = (e: React.FormEvent) => {
    e.preventDefault();
    if (!taxName.trim()) return;
    if (editingTaxId) {
      onUpdateStore({
        ...store,
        taxSlabs: taxSlabs.map(t =>
          t.id === editingTaxId
            ? { ...t, name: taxName.trim(), cgst: Number(taxCgst) || 0, sgst: Number(taxSgst) || 0, cess: Number(taxCess) || 0 }
            : t
        )
      });
      onNotify({ type: 'success', title: 'GST Tax Slab Updated', message: `${taxName.trim()} saved.` });
      setEditingTaxId(null);
    } else {
      const created: AdminTaxSlab = {
        id: `TAX-${Date.now()}`,
        name: taxName.trim(),
        cgst: Number(taxCgst) || 0,
        sgst: Number(taxSgst) || 0,
        cess: Number(taxCess) || 0
      };
      onUpdateStore({ ...store, taxSlabs: [...taxSlabs, created] });
      onNotify({ type: 'success', title: 'GST Tax Slab Saved', message: `${created.name} added.` });
    }
    setTaxName('');
  };

  const persistErpSchemesUpdate = (nextStore: AdminStoreData) => {
    if (onDeltaUpdate) {
      onDeltaUpdate(nextStore, 'save_erp_state', {
        erpState: {
          purchaseOrders: nextStore.purchaseOrders || [],
          ewmBins: nextStore.ewmBins || [],
          stockBatches: nextStore.stockBatches || [],
          warehouseTasks: nextStore.warehouseTasks || [],
          salesOrders: nextStore.salesOrders || [],
          costCenters: nextStore.costCenters || [],
          journalEntries: nextStore.journalEntries || [],
          schemes: nextStore.schemes || [],
          loyaltyEarnPer100: nextStore.loyaltyEarnPer100 ?? 1
        }
      });
    } else {
      onUpdateStore(nextStore);
    }
  };

  const handleAddScheme = (e: React.FormEvent) => {
    e.preventDefault();
    if (!schemeName.trim()) {
      onNotify({ type: 'error', title: 'Offer Name Required', message: 'Enter a clear name for this supermarket offer.' });
      return;
    }
    const created: RetailSchemeRule = {
      id: `sch-${Date.now()}`,
      name: schemeName.trim(),
      type: schemeType,
      productCode: schemeType !== 'CATEGORY_PCT' ? schemeProductCode.trim() : undefined,
      category: schemeType === 'CATEGORY_PCT' ? schemeCategory : undefined,
      buyQty: schemeType === 'CATEGORY_PCT' ? undefined : Math.max(1, Number(schemeBuyQty) || 2),
      freeQty: schemeType === 'BUY_X_GET_Y' ? Math.max(1, Number(schemeFreeQty) || 1) : undefined,
      discountPct: schemeType !== 'BUY_X_GET_Y' ? Math.max(0.5, Number(schemeDiscountPct) || 5) : undefined,
      active: true
    };
    persistErpSchemesUpdate({
      ...store,
      schemes: [created, ...(store.schemes || [])]
    });
    setSchemeName('');
    onNotify({ type: 'success', title: 'Offer Activated', message: `"${created.name}" is now live on Shop POS counters.` });
  };

  const handleSaveLoyaltySetting = () => {
    const rate = Math.max(0, Number(loyaltyEarnInput) || 0);
    persistErpSchemesUpdate({ ...store, loyaltyEarnPer100: rate });
    onNotify({ type: 'success', title: 'Loyalty Rule Updated', message: `Customers will earn ${rate} point(s) per ₹100 spent.` });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Sub-Navigation Card */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{isEnglish ? 'Masters Administration' : 'முதன்மை நிர்வாகம்'}</h2>
            <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)' }}>
              {isEnglish ? 'All changes made here sync directly to Shop POS terminals (`SHOP1`)' : 'இங்கு செய்யப்படும் மாற்றங்கள் நேரடியாக கடை POS-க்கு ஒத்திசைக்கும் (`SHOP1`)'}
            </div>
          </div>
          {subTab === 'products' && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => setImportModalOpen(true)}
              >
                <FileSpreadsheet size={15} /> {isEnglish ? 'Import Excel / CSV' : 'Excel / CSV இறக்குமதி'}
              </button>
              <button className="bb-btn-primary" onClick={openNewProductModal}>
                <Plus size={15} /> {isEnglish ? 'Add New Product' : 'புதிய பொருள் சேர்'}
              </button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {[
            { id: 'products', label: isEnglish ? `Products & Sub-Masters (${store.products.length})` : `பொருட்கள் & துணை-பட்டியல் (${store.products.length})`, icon: <PackagePlus size={14} /> },
            { id: 'shop_pricing', label: isEnglish ? 'Shop-Wise Pricing' : 'கடை வாரியான விலை', icon: <Edit3 size={14} /> },
            { id: 'categories', label: isEnglish ? `Categories (${categories.length})` : `பிரிவுகள் (${categories.length})`, icon: <Tags size={14} /> },
            { id: 'base_units', label: isEnglish ? `Base Units (${baseUnits.length})` : `அலகுகள் (${baseUnits.length})`, icon: <Scale size={14} /> },
            { id: 'suppliers', label: isEnglish ? `Suppliers (${store.vendors.length})` : `சப்ளையர்கள் (${store.vendors.length})`, icon: <Truck size={14} /> },
            { id: 'taxes', label: isEnglish ? `GST Tax Slabs (${taxSlabs.length})` : `GST வரி பிரிவுகள் (${taxSlabs.length})`, icon: <Percent size={14} /> },
            { id: 'schemes', label: isEnglish ? `Offers & Loyalty (${(store.schemes || []).length})` : `சலுகைகள் & புள்ளிகள் (${(store.schemes || []).length})`, icon: <Gift size={14} /> }
          ].map(t => (
            <button
              key={t.id}
              className={subTab === t.id ? 'bb-btn-primary' : 'bb-btn-outline'}
              onClick={() => setSubTab(t.id as typeof subTab)}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: PRODUCTS MASTER & BARCODE STICKERS */}
      {subTab === 'products' && (
        <div className="bb-card">
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Product Name' : 'பொருள் பெயர்'}</th>
                <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
                <th>{isEnglish ? 'Purchase Cost' : 'கொள்முதல் விலை'}</th>
                <th>{isEnglish ? 'MRP / Retail' : 'MRP / சில்லறை'}</th>
                <th>{isEnglish ? 'HQ Stock' : 'தலைமை இருப்பு'}</th>
                <th>{isEnglish ? 'All Shop Stock' : 'அனைத்து கடை இருப்பு'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {filteredProducts.map(p => {
                const allShopQty = sumShopStocks(p.shopStocks);
                const activeSubCount = (p.variants || []).filter(v => !v.archived).length;
                return (
                <tr key={p.id}>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>#{p.code}</td>
                  <td>
                    <div style={{ fontWeight: 700, fontFamily: "'Noto Sans Tamil', sans-serif" }}>
                      {formatUnifiedProductName(p.name, p.tamilName)}
                      {activeSubCount > 0 && (
                        <span className="bb-badge bb-badge-info" style={{ marginLeft: 6, fontSize: 10.5, padding: '1px 6px' }}>
                          {activeSubCount} sub
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{p.barcode}</div>
                  </td>
                  <td>{p.category}</td>
                  <td>{formatINR(p.purchasePrice)}</td>
                  <td>
                    <span style={{ color: 'var(--bb-text-muted)', fontSize: 11.5 }}>MRP {formatINR(p.mrp)} · </span>
                    <strong>{formatINR(p.rate)}</strong>
                  </td>
                  <td style={{ fontWeight: 700, color: p.centralStock <= p.lowStockThreshold ? 'var(--bb-status-amber)' : 'var(--bb-text-primary)' }}>
                    {roundStock3(p.centralStock)} {p.unit}
                  </td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-status-teal)' }}>
                    {allShopQty} {p.unit}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 9px', fontSize: 11.5 }}
                        onClick={() => openEditProductModal(p)}
                      >
                        <Edit3 size={12} /> {isEnglish ? 'Edit' : 'திருத்து'}
                      </button>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 9px', fontSize: 11.5 }}
                        onClick={() => setBarcodeProd(p)}
                      >
                        <Barcode size={12} /> {isEnglish ? 'Label' : 'லேபல்'}
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        title="Delete product"
                        onClick={() => {
                          const removeProd = () => {
                            onUpdateStore({ ...store, products: store.products.filter(x => x.id !== p.id) });
                            onNotify({ type: 'info', title: 'Product Removed', message: `${p.name} (#${p.code}) deleted from catalog.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Delete Product "${p.name}"?`,
                              message: `Remove #${p.code} (${p.name}) from Master Catalog and Shop POS?`,
                              confirmLabel: 'Delete Product',
                              danger: true,
                              onConfirm: removeProd
                            });
                          } else {
                            removeProd();
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 1B: SHOP-WISE PER-SUB-MASTER PRICING */}
      {subTab === 'shop_pricing' && (
        <div className="bb-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
            <div>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                {isEnglish ? 'Shop-Wise Custom Pricing (Per Product & Sub-Master)' : 'கடை வாரியான விலை நிர்ணயம்'}
              </h3>
              <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                {isEnglish
                  ? 'Shop selling prices default to HQ Master Rate and cannot be set lower than HQ Master Base Price.'
                  : 'கடை விற்பனை விலை தலைமை விலையை விட குறைவாக இருக்கக் கூடாது.'}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 700 }}>{isEnglish ? 'Select Shop:' : 'கடை:'}</span>
              <select
                value={pricingShopId}
                onChange={e => setPricingShopId(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13, fontWeight: 600 }}
              >
                {store.shops.map(sh => (
                  <option key={sh.id} value={sh.id}>{sh.code} — {sh.name}</option>
                ))}
              </select>
            </div>
          </div>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Product / Sub-Master Name' : 'பொருள் / துணைப் பெயர்'}</th>
                <th>{isEnglish ? 'Shop Stock' : 'கடை இருப்பு'}</th>
                <th>{isEnglish ? 'HQ Base Price' : 'தலைமை விலை'}</th>
                <th>{isEnglish ? 'Active Shop Price (₹)' : 'கடை விலை (₹)'}</th>
                <th>{isEnglish ? 'Save' : 'சேமி'}</th>
              </tr>
            </thead>
            <tbody>
              {filteredProducts.flatMap(p => {
                const shopQty = roundStock3(p.shopStocks?.[pricingShopId] ?? 0);
                const entries: { keyId: string; code: string; title: string; hqRate: number }[] = [
                  { keyId: '__base__', code: p.code, title: `${p.name} (Base ${p.unit})`, hqRate: p.rate },
                  ...(p.variants || [])
                    .filter(v => !v.archived)
                    .map(v => ({
                      keyId: v.id,
                      code: v.code || p.code,
                      title: `${p.name} → ${v.label} (${v.unit})`,
                      hqRate: v.rate
                    }))
                ];
                return entries.map(item => {
                  const draftKey = `${pricingShopId}::${p.id}::${item.keyId}`;
                  const activeShopRate = resolveShopSubMasterRate(p, pricingShopId, item.keyId);
                  const draftVal = shopPriceDrafts[draftKey] ?? String(activeShopRate);
                  const isCustom = activeShopRate > item.hqRate;
                  return (
                    <tr key={draftKey}>
                      <td style={{ fontWeight: 700, color: item.keyId === '__base__' ? 'var(--bb-accent-link)' : 'var(--bb-status-teal)' }}>
                        #{item.code}
                      </td>
                      <td style={{ fontWeight: item.keyId === '__base__' ? 700 : 500 }}>{item.title}</td>
                      <td>{shopQty} {p.unit}</td>
                      <td style={{ fontWeight: 700 }}>{formatINR(item.hqRate)}</td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="number"
                            step="0.5"
                            min={item.hqRate}
                            value={draftVal}
                            onChange={e => setShopPriceDrafts(prev => ({ ...prev, [draftKey]: e.target.value }))}
                            style={{ width: 96, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)', fontWeight: 700 }}
                          />
                          {isCustom && (
                            <span className="bb-badge bb-badge-amber" style={{ fontSize: 10.5 }}>
                              +{formatINR(activeShopRate - item.hqRate)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="bb-btn-primary"
                          style={{ padding: '5px 10px', fontSize: 12 }}
                          onClick={() => {
                            const check = validateShopRateOverride(p, pricingShopId, item.keyId, Number(draftVal));
                            if (!check.ok) {
                              onNotify({ type: 'error', title: 'Minimum Price Floor', message: check.error });
                              setShopPriceDrafts(prev => ({ ...prev, [draftKey]: String(item.hqRate) }));
                              return;
                            }
                            const nextShopRates = {
                              ...(p.shopRates || {}),
                              [pricingShopId]: {
                                ...(p.shopRates?.[pricingShopId] || {}),
                                [item.keyId]: check.rate
                              }
                            };
                            const updatedProd = { ...p, shopRates: nextShopRates };
                            const nextStore = {
                              ...store,
                              products: store.products.map(pr => (pr.id === p.id ? updatedProd : pr))
                            };
                            if (onDeltaUpdate) {
                              onDeltaUpdate(nextStore, 'upsert_shop_rates', {
                                productId: p.id,
                                shopRates: { [pricingShopId]: { [item.keyId]: check.rate } }
                              });
                            } else {
                              onUpdateStore(nextStore);
                            }
                            onNotify({
                              type: 'success',
                              title: 'Shop Price Saved',
                              message: `${item.title} set to ${formatINR(check.rate)} (HQ Base: ${formatINR(item.hqRate)}).`
                            });
                          }}
                        >
                          {isEnglish ? 'Save' : 'சேமி'}
                        </button>
                      </td>
                    </tr>
                  );
                });
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 2: PRODUCT CATEGORIES */}
      {subTab === 'categories' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Product Category Master' : 'பொருள் பிரிவு பட்டியல்'}</h3>
          <form onSubmit={handleAddCategory} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={catName}
              onChange={e => setCatName(e.target.value)}
              placeholder={isEnglish ? 'Category Name (e.g. Oils & Ghee)' : 'பிரிவு பெயர் (எ.கா. எண்ணெய் & நெய்)'}
              style={{ flex: 1.5, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              value={catTamil}
              onChange={e => setCatTamil(e.target.value)}
              placeholder={isEnglish ? 'Tamil Name (எண்ணெய் & நெய்)' : 'தமிழ் பெயர்'}
              style={{ flex: 1.5, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              value={catDesc}
              onChange={e => setCatDesc(e.target.value)}
              placeholder={isEnglish ? 'Description' : 'விளக்கம்'}
              style={{ flex: 2, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingCatId ? (isEnglish ? 'Update Category' : 'பிரிவைப் புதுப்பி') : (isEnglish ? 'Add Category' : 'பிரிவு சேர்')}
            </button>
            {editingCatId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingCatId(null);
                  setCatName('');
                  setCatTamil('');
                  setCatDesc('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Category Name' : 'பிரிவு பெயர்'}</th>
                <th>{isEnglish ? 'Tamil Name' : 'தமிழ் பெயர்'}</th>
                <th>{isEnglish ? 'Description' : 'விளக்கம்'}</th>
                <th>{isEnglish ? 'Action' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {categories.map(c => (
                <tr key={c.id}>
                  <td style={{ fontWeight: 700 }}>{c.code}</td>
                  <td style={{ fontWeight: 600 }}>{c.name}</td>
                  <td>{c.tamilName}</td>
                  <td style={{ color: 'var(--bb-text-muted)' }}>{c.description}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingCatId(c.id);
                          setCatName(c.name);
                          setCatTamil(c.tamilName);
                          setCatDesc(c.description);
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          const removeCat = () => {
                            onUpdateStore({ ...store, categories: categories.filter(x => x.id !== c.id) });
                            onNotify({ type: 'info', title: 'Category Removed', message: `${c.name} (${c.code}) was removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Remove Category "${c.name}"?`,
                              message: 'Products currently assigned to this category will keep their text label, but the category will no longer appear in dropdowns.',
                              confirmLabel: 'Remove Category',
                              danger: true,
                              onConfirm: removeCat
                            });
                          } else {
                            removeCat();
                          }
                        }}
                      >
                        <Trash2 size={12} /> Remove
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 2B: BASE UNIT MASTER */}
      {subTab === 'base_units' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>
            {isEnglish ? 'Base Unit (UOM) Master' : 'அடிப்படை அலகு (UOM) பட்டியல்'}
          </h3>
          <form onSubmit={handleAddBaseUnit} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={unitName}
              onChange={e => setUnitName(e.target.value)}
              placeholder={isEnglish ? 'Unit Name / Symbol (e.g. Tin, Tray, Carton, Kg)' : 'அலகு பெயர் (எ.கா. Tin, Tray, Kg)'}
              style={{ flex: 1.5, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              value={unitDesc}
              onChange={e => setUnitDesc(e.target.value)}
              placeholder={isEnglish ? 'Description (e.g. 15 Kg Oil Tin)' : 'விளக்கம்'}
              style={{ flex: 2, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingUnitId ? (isEnglish ? 'Update Base Unit' : 'அலகைப் புதுப்பி') : (isEnglish ? 'Add Base Unit' : 'அலகு சேர்')}
            </button>
            {editingUnitId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingUnitId(null);
                  setUnitName('');
                  setUnitDesc('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Base Unit Name' : 'அலகு பெயர்'}</th>
                <th>{isEnglish ? 'Description' : 'விளக்கம்'}</th>
                <th>{isEnglish ? 'Action' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {baseUnits.map(u => (
                <tr key={u.id}>
                  <td style={{ fontWeight: 700 }}>{u.code}</td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{u.name}</td>
                  <td style={{ color: 'var(--bb-text-muted)' }}>{u.description}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingUnitId(u.id);
                          setUnitName(u.name);
                          setUnitDesc(u.description);
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          if (baseUnits.length <= 1) {
                            onNotify({ type: 'error', title: 'Cannot Remove Last Unit', message: 'At least one base unit is required.' });
                            return;
                          }
                          const removeUnit = () => {
                            onUpdateStore({ ...store, baseUnits: baseUnits.filter(x => x.id !== u.id) });
                            onNotify({ type: 'info', title: 'Base Unit Removed', message: `"${u.name}" (${u.code}) was removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Remove Base Unit "${u.name}"?`,
                              message: 'Existing products keep their current unit text, but this unit will no longer appear in the dropdown.',
                              confirmLabel: 'Remove Unit',
                              danger: true,
                              onConfirm: removeUnit
                            });
                          } else {
                            removeUnit();
                          }
                        }}
                      >
                        <Trash2 size={12} /> Remove
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 3: SUPPLIERS / VENDORS */}
      {subTab === 'suppliers' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Supplier / Vendor Master' : 'சப்ளையர் / விற்பனையாளர் பட்டியல்'}</h3>
          <form onSubmit={handleAddSupplier} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={supName}
              onChange={e => setSupName(e.target.value)}
              placeholder={isEnglish ? 'Supplier Business Name' : 'சப்ளையர் வணிகப் பெயர்'}
              style={{ flex: 2, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              value={supPhone}
              onChange={e => setSupPhone(e.target.value)}
              placeholder={isEnglish ? 'Phone Number' : 'தொலைபேசி எண்'}
              style={{ flex: 1, minWidth: 140, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <select
              value={supCategory}
              onChange={e => setSupCategory(e.target.value)}
              style={{ flex: 1, minWidth: 160, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            >
              {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingSupId ? (isEnglish ? 'Update Supplier' : 'சப்ளையரைப் புதுப்பி') : (isEnglish ? 'Add Supplier' : 'சப்ளையர் சேர்')}
            </button>
            {editingSupId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingSupId(null);
                  setSupName('');
                  setSupPhone('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Supplier Name' : 'சப்ளையர் பெயர்'}</th>
                <th>{isEnglish ? 'Phone' : 'தொலைபேசி'}</th>
                <th>{isEnglish ? 'Supply Category' : 'பிரிவு'}</th>
                <th>{isEnglish ? 'Purchased' : 'கொள்முதல்'}</th>
                <th>{isEnglish ? 'Balance Due' : 'நிலுவை'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {store.vendors.map(v => (
                <tr key={v.id}>
                  <td style={{ fontWeight: 700 }}>{v.code}</td>
                  <td style={{ fontWeight: 600 }}>{v.name}</td>
                  <td>{v.phone}</td>
                  <td>{v.category}</td>
                  <td>{formatINR(v.totalPurchased)}</td>
                  <td style={{ fontWeight: 700, color: v.balanceDue > 0 ? 'var(--bb-status-red)' : 'var(--bb-status-green)' }}>{formatINR(v.balanceDue)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingSupId(v.id);
                          setSupName(v.name);
                          setSupPhone(v.phone);
                          setSupCategory(v.category);
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          const removeSup = () => {
                            onUpdateStore({ ...store, vendors: store.vendors.filter(x => x.id !== v.id) });
                            onNotify({ type: 'info', title: 'Supplier Removed', message: `${v.name} removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Delete Supplier "${v.name}"?`,
                              message: v.balanceDue > 0
                                ? `Warning: ${v.name} still has ${formatINR(v.balanceDue)} balance due. Delete anyway?`
                                : `Remove ${v.name} (${v.code}) from Supplier Master?`,
                              confirmLabel: 'Delete Supplier',
                              danger: true,
                              onConfirm: removeSup
                            });
                          } else {
                            removeSup();
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 4: GST TAX SLABS */}
      {subTab === 'taxes' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'GST Tax Slabs & Cess Configuration' : 'GST வரி பிரிவுகள் & செஸ் அமைப்பு'}</h3>
          <form onSubmit={handleAddTaxSlab} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={taxName}
              onChange={e => setTaxName(e.target.value)}
              placeholder={isEnglish ? 'Slab Name (e.g. GST 5% Food)' : 'வரி பெயர் (எ.கா. GST 5% உணவு)'}
              style={{ flex: 2, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input type="number" step="0.5" value={taxCgst} onChange={e => setTaxCgst(e.target.value)} placeholder="CGST %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }} />
            <input type="number" step="0.5" value={taxSgst} onChange={e => setTaxSgst(e.target.value)} placeholder="SGST %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }} />
            <input type="number" step="0.5" value={taxCess} onChange={e => setTaxCess(e.target.value)} placeholder="Cess %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }} />
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingTaxId ? (isEnglish ? 'Update Tax Slab' : 'வரிப் பிரிவைப் புதுப்பி') : (isEnglish ? 'Add Tax Slab' : 'வரிப் பிரிவு சேர்')}
            </button>
            {editingTaxId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingTaxId(null);
                  setTaxName('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Tax Slab' : 'வரிப் பிரிவு'}</th>
                <th>CGST %</th>
                <th>SGST %</th>
                <th>{isEnglish ? 'Total GST %' : 'மொத்த GST %'}</th>
                <th>{isEnglish ? 'Cess %' : 'செஸ் %'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {taxSlabs.map(t => (
                <tr key={t.id}>
                  <td style={{ fontWeight: 700 }}>{t.name}</td>
                  <td>{t.cgst}%</td>
                  <td>{t.sgst}%</td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{t.cgst + t.sgst}%</td>
                  <td>{t.cess}%</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingTaxId(t.id);
                          setTaxName(t.name);
                          setTaxCgst(String(t.cgst));
                          setTaxSgst(String(t.sgst));
                          setTaxCess(String(t.cess));
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          const removeTax = () => {
                            onUpdateStore({ ...store, taxSlabs: taxSlabs.filter(x => x.id !== t.id) });
                            onNotify({ type: 'info', title: 'GST Slab Deleted', message: `${t.name} removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Delete Tax Slab "${t.name}"?`,
                              message: 'Are you sure you want to remove this GST tax slab?',
                              confirmLabel: 'Delete Slab',
                              danger: true,
                              onConfirm: removeTax
                            });
                          } else {
                            removeTax();
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 5: OFFERS, SCHEMES & LOYALTY POINTS */}
      {subTab === 'schemes' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 700 }}>
            {isEnglish ? 'Supermarket Offers & Customer Loyalty Points' : 'சூப்பர்மார்க்கெட் சலுகைகள் & வாடிக்கையாளர் புள்ளிகள்'}
          </h3>
          <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginBottom: 14 }}>
            {isEnglish
              ? 'Active offers apply automatically when cashiers add matching items on POS billing counters.'
              : 'செயலில் உள்ள சலுகைகள் POS பில்லிங்கில் தானாகவே பொருந்தும்.'}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border-soft)', marginBottom: 16 }}>
            <span style={{ fontSize: 13, fontWeight: 700 }}>{isEnglish ? 'Customer Loyalty Rate:' : 'புள்ளிகள் விகிதம்:'}</span>
            <input
              type="number"
              min="0"
              step="0.5"
              value={loyaltyEarnInput}
              onChange={e => setLoyaltyEarnInput(e.target.value)}
              style={{ width: 80, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--bb-border)' }}
            />
            <span style={{ fontSize: 12.5, color: 'var(--bb-text-secondary)' }}>{isEnglish ? 'point(s) earned per ₹100 billed (Cash / UPI / Card)' : 'புள்ளி(கள்) ₹100 பில்லுக்கு'}</span>
            <button type="button" className="bb-btn-primary" onClick={handleSaveLoyaltySetting}>
              {isEnglish ? 'Save Loyalty Rule' : 'சேமி'}
            </button>
          </div>

          <form onSubmit={handleAddScheme} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: 16, padding: 12, borderRadius: 10, border: '1px solid var(--bb-border-soft)' }}>
            <div>
              <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Offer Title *' : 'சலுகை பெயர் *'}</label>
              <input value={schemeName} onChange={e => setSchemeName(e.target.value)} placeholder="e.g. Buy 2 Get 1 Free" style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
            </div>
            <div>
              <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Offer Type' : 'வகை'}</label>
              <select value={schemeType} onChange={e => setSchemeType(e.target.value as RetailSchemeRule['type'])} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                <option value="BUY_X_GET_Y">Buy X Get Y Free</option>
                <option value="MIN_QTY_DISCOUNT">Bulk Qty % Discount</option>
                <option value="CATEGORY_PCT">Category % Discount</option>
              </select>
            </div>
            {schemeType === 'CATEGORY_PCT' ? (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                <select value={schemeCategory} onChange={e => setSchemeCategory(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
            ) : (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Product Code' : 'பொருள் குறியீடு'}</label>
                <select value={schemeProductCode} onChange={e => setSchemeProductCode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {store.products.map(p => <option key={p.id} value={p.code}>{p.code} - {p.name}</option>)}
                </select>
              </div>
            )}
            {schemeType !== 'CATEGORY_PCT' && (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Min / Buy Qty' : 'வாங்கும் அளவு'}</label>
                <input type="number" min="1" value={schemeBuyQty} onChange={e => setSchemeBuyQty(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
            )}
            {schemeType === 'BUY_X_GET_Y' ? (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Free Qty' : 'இலவச அளவு'}</label>
                <input type="number" min="1" value={schemeFreeQty} onChange={e => setSchemeFreeQty(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
            ) : (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Discount %' : 'தள்ளுபடி %'}</label>
                <input type="number" min="0.5" step="0.5" value={schemeDiscountPct} onChange={e => setSchemeDiscountPct(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
            )}
            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <button type="submit" className="bb-btn-primary" style={{ width: '100%' }}>
                <Plus size={14} /> {isEnglish ? 'Add Offer' : 'சலுகை சேர்'}
              </button>
            </div>
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Offer Name' : 'சலுகை'}</th>
                <th>{isEnglish ? 'Rule' : 'விதி'}</th>
                <th>{isEnglish ? 'Applies To' : 'பொருந்துவது'}</th>
                <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                <th>{isEnglish ? 'Actions' : 'செயல்'}</th>
              </tr>
            </thead>
            <tbody>
              {(store.schemes || []).map(s => (
                <tr key={s.id}>
                  <td style={{ fontWeight: 700 }}>{s.name}</td>
                  <td>
                    {s.type === 'BUY_X_GET_Y' && `Buy ${s.buyQty || 2} Get ${s.freeQty || 1} Free`}
                    {s.type === 'MIN_QTY_DISCOUNT' && `Qty ≥ ${s.buyQty || 2}: ${s.discountPct || 5}% Off`}
                    {s.type === 'CATEGORY_PCT' && `${s.discountPct || 5}% Off Category`}
                  </td>
                  <td>{s.type === 'CATEGORY_PCT' ? s.category : `Code #${s.productCode}`}</td>
                  <td>
                    <span className={`bb-badge ${s.active ? 'bb-badge-green' : 'bb-badge-amber'}`}>
                      {s.active ? 'ACTIVE' : 'PAUSED'}
                    </span>
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="bb-btn-outline"
                        style={{ padding: '4px 9px', fontSize: 11.5 }}
                        onClick={() => persistErpSchemesUpdate({
                          ...store,
                          schemes: (store.schemes || []).map(x => x.id === s.id ? { ...x, active: !x.active } : x)
                        })}
                      >
                        {s.active ? (isEnglish ? 'Pause' : 'நிறுத்து') : (isEnglish ? 'Enable' : 'இயக்கு')}
                      </button>
                      <button
                        type="button"
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => persistErpSchemesUpdate({
                          ...store,
                          schemes: (store.schemes || []).filter(x => x.id !== s.id)
                        })}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ADD / EDIT PRODUCT MODAL */}
      {prodModalOpen && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 90, padding: 16 }}
          onClick={() => setProdModalOpen(false)}
        >
          <div className="bb-card" style={{ width: 'min(980px, 95vw)', maxHeight: '92vh', overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
                {editingProdId ? (isEnglish ? 'Edit Product Master & Sub-Masters' : 'பொருள் விவரம் திருத்து') : (isEnglish ? 'Add New Product to HQ Warehouse' : 'புதிய பொருளை தலைமை கிடங்கில் சேர்')}
              </h3>
              <button onClick={() => setProdModalOpen(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}><X size={18} /></button>
            </div>
            <form onSubmit={handleSaveProduct} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Product Code *' : 'பொருள் எண் *'}</label>
                <input value={pCode} onChange={e => setPCode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Barcode *' : 'பார்கோடு *'}</label>
                <input value={pBarcode} onChange={e => setPBarcode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'HSN / SAC Code (GST)' : 'HSN / SAC குறியீடு'}</label>
                <input value={pHsnCode} onChange={e => setPHsnCode(e.target.value)} placeholder="e.g. 0904 / 2106" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ gridColumn: '1 / -1', minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  {isEnglish ? 'Product Name (English / தமிழ்) *' : 'பொருள் பெயர் (English / தமிழ்) *'}
                </label>
                <div style={{ display: 'flex', gap: 8, marginTop: 4, alignItems: 'center' }}>
                  <input
                    value={pName}
                    onChange={e => setPName(e.target.value)}
                    placeholder="e.g. MANJAL / மஞ்சள்"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      boxSizing: 'border-box',
                      padding: 8,
                      borderRadius: 8,
                      border: '1px solid var(--bb-border)',
                      fontFamily: "'Noto Sans Tamil', sans-serif"
                    }}
                  />
                  <button
                    type="button"
                    className={tamilKbOpen ? 'bb-btn-primary' : 'bb-btn-outline'}
                    style={{ padding: '8px 12px', whiteSpace: 'nowrap', flexShrink: 0 }}
                    onClick={() => setTamilKbOpen(o => !o)}
                    title={isEnglish ? 'Open On-Screen Tamil Keyboard' : 'தமிழ் விசைப்பலகையைத் திற'}
                  >
                    <Keyboard size={15} /> {isEnglish ? 'Tamil Keyboard' : 'தமிழ் விசைப்பலகை'}
                  </button>
                </div>
                {tamilKbOpen && (
                  <TamilKeyboardPopover
                    value={pName}
                    onChange={setPName}
                    onClose={() => setTamilKbOpen(false)}
                  />
                )}
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                <select value={pCategory} onChange={e => setPCategory(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Base Unit & Pack/Box Size' : 'அடிப்படை அலகு & பெட்டி அளவு'}</label>
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  <select value={pUnit} onChange={e => setPUnit(e.target.value)} style={{ flex: 1, minWidth: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }}>
                    {Array.from(new Set([...availableBaseUnits, ...(pUnit ? [pUnit] : [])])).map(u => (
                      <option key={u} value={u}>{u}</option>
                    ))}
                  </select>
                  <input type="number" value={pBoxSize} onChange={e => setPBoxSize(e.target.value)} title="Pack/Box Size" placeholder="Pack Size" style={{ width: 82, flexShrink: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }} />
                </div>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'HQ Stock (Warehouse)' : 'தலைமை கிடங்கு இருப்பு'}</label>
                <input
                  type="number"
                  step="0.001"
                  value={pCentralStock}
                  onChange={e => setPCentralStock(e.target.value)}
                  title="Stock kept strictly in HQ Warehouse before allocating to shops"
                  style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Purchase Cost (₹)' : 'கொள்முதல் விலை (₹)'}</label>
                <input type="number" step="0.5" value={pPurchasePrice} onChange={e => setPPurchasePrice(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>MRP (₹)</label>
                <input type="number" step="0.5" value={pMrp} onChange={e => setPMrp(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'HQ Retail Price (₹) [Floor]' : 'தலைமை சில்லறை விலை (₹)'}</label>
                <input type="number" step="0.5" value={pRate} onChange={e => setPRate(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Wholesale Rate (₹)' : 'மொத்த விலை (₹)'}</label>
                <input type="number" step="0.5" value={pWholesaleRate} onChange={e => setPWholesaleRate(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Branch Rate (₹)' : 'கிளை விலை (₹)'}</label>
                <input type="number" step="0.5" value={pBranchRate} onChange={e => setPBranchRate(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Low Stock Threshold' : 'குறைந்த இருப்பு எச்சரிக்கை'}</label>
                <input type="number" value={pLowThresh} onChange={e => setPLowThresh(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'GST Tax Slab' : 'GST வரி பிரிவு'}</label>
                <select value={pTaxSlabId} onChange={e => setPTaxSlabId(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {taxSlabs.map(t => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
                </select>
              </div>

              {/* SUB-MASTERS (Clean, un-clipped, always deduct from Master HQ/Shop Stock) */}
              <div style={{ gridColumn: '1 / -1', border: '1px solid var(--bb-border)', borderRadius: 10, padding: 14, background: 'var(--bb-surface-soft)', boxSizing: 'border-box' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 700 }}>
                      {isEnglish ? 'Product Sub-Masters (Synced to all Shop POS Counters)' : 'துணை-பட்டியல் வகைகள் (அனைத்து கடை POS-லும் தெரியும்)'}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>
                      {isEnglish
                        ? 'Give each pack a searchable Sub-Master Name, Size & Unit, MRP, and Retail Price. Click + for optional Wholesale/Branch rates.'
                        : 'ஒவ்வொரு பேக்கிற்கும் பெயர், அளவு, MRP மற்றும் விலை அளிக்கவும்.'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {pVariants.some(v => v.archived) && (
                      <button
                        type="button"
                        className="bb-btn-outline"
                        style={{ padding: '5px 9px', fontSize: 11.5 }}
                        onClick={() => setShowArchivedSubs(s => !s)}
                      >
                        {showArchivedSubs ? 'Hide Archived' : `Archived (${pVariants.filter(v => v.archived).length})`}
                      </button>
                    )}
                    <button
                      type="button"
                      className="bb-btn-outline"
                      style={{ padding: '5px 10px', fontSize: 11.5 }}
                      onClick={() => {
                        const baseR = Number(pRate) || 100;
                        const baseM = Number(pMrp) || baseR;
                        const baseW = Number(pWholesaleRate) || baseR;
                        const baseB = Number(pBranchRate) || baseR;
                        const box = Number(pBoxSize) || 25;
                        const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
                        usedCodes.add(pCode.trim().toUpperCase());
                        for (const existing of pVariants) {
                          if (existing.code) usedCodes.add(existing.code.toUpperCase());
                          if (existing.barcode) usedBarcodes.add(existing.barcode);
                        }
                        const shortName = pName.trim() || 'ITEM';
                        const presets: ProductVariant[] = getPresetVariantsForBaseUnit(pUnit, box).map((pr, idx) => {
                          const sCode = generateUniqueSubMasterCode(usedCodes, pCode.trim());
                          return {
                            id: `var-new-${Date.now()}-${idx}`,
                            code: sCode,
                            barcode: generateSubMasterBarcode(usedBarcodes, pCode.trim(), sCode),
                            label: `${pr.label} ${shortName}`.trim(),
                            tamilLabel: pr.tamilLabel,
                            unit: pr.unit,
                            factorToBase: roundStock3(pr.factorToBase),
                            stockMode: 'master',
                            archived: false,
                            mrp: Number((baseM * pr.rateMultiplier).toFixed(2)),
                            rate: Number((baseR * pr.rateMultiplier).toFixed(2)),
                            wholesaleRate: Number((baseW * pr.rateMultiplier).toFixed(2)),
                            branchRate: Number((baseB * pr.rateMultiplier).toFixed(2)),
                            taxSlabId: pTaxSlabId
                          };
                        });
                        setPVariants(prev => [...prev, ...presets]);
                      }}
                    >
                      + {isEnglish ? 'Quick Presets' : 'விரைவு வகைகள்'}
                    </button>
                    <button
                      type="button"
                      className="bb-btn-primary"
                      style={{ padding: '5px 10px', fontSize: 11.5 }}
                      onClick={() => {
                        const baseR = Number(pRate) || 0;
                        const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
                        usedCodes.add(pCode.trim().toUpperCase());
                        for (const existing of pVariants) {
                          if (existing.code) usedCodes.add(existing.code.toUpperCase());
                          if (existing.barcode) usedBarcodes.add(existing.barcode);
                        }
                        const sCode = generateUniqueSubMasterCode(usedCodes, pCode.trim());
                        setPVariants(prev => [
                          ...prev,
                          {
                            id: `var-new-${Date.now()}-${prev.length}`,
                            code: sCode,
                            barcode: generateSubMasterBarcode(usedBarcodes, pCode.trim(), sCode),
                            label: `${pName.trim() || 'Item'} ${pUnit}`.trim(),
                            tamilLabel: '',
                            unit: pUnit,
                            factorToBase: 1,
                            stockMode: 'master',
                            archived: false,
                            mrp: Number(pMrp) || baseR,
                            rate: baseR,
                            wholesaleRate: Number(pWholesaleRate) || baseR,
                            branchRate: Number(pBranchRate) || baseR,
                            taxSlabId: pTaxSlabId
                          }
                        ]);
                      }}
                    >
                      <Plus size={12} /> {isEnglish ? 'Add Sub-Master' : 'துணை வகை சேர்'}
                    </button>
                  </div>
                </div>

                {pVariants.filter(v => showArchivedSubs || !v.archived).length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '92px minmax(170px, 1.4fr) 150px 92px 96px 76px',
                        gap: 8,
                        fontSize: 11,
                        fontWeight: 700,
                        color: 'var(--bb-text-secondary)',
                        padding: '0 8px'
                      }}
                    >
                      <span>Code</span>
                      <span>Sub-Master Name (POS Search)</span>
                      <span>Size &amp; Unit</span>
                      <span>MRP (₹)</span>
                      <span>Retail (₹)</span>
                      <span style={{ textAlign: 'right' }}>Actions</span>
                    </div>
                    {pVariants.map((v, idx) => {
                      if (v.archived && !showArchivedSubs) return null;
                      const unitFactor = Math.max(0.0001, getUnitFactorToBase(v.unit, pUnit, Number(pBoxSize) || 1));
                      const displaySize = roundStock3((v.factorToBase || 1) / unitFactor);
                      const isExpanded = Boolean(expandedSubRates[v.id]);
                      return (
                        <div
                          key={v.id}
                          style={{
                            background: v.archived ? 'var(--bb-surface-track)' : 'var(--bb-surface-card)',
                            opacity: v.archived ? 0.72 : 1,
                            padding: 8,
                            borderRadius: 8,
                            border: '1px solid var(--bb-border-soft)'
                          }}
                        >
                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: '92px minmax(170px, 1.4fr) 150px 92px 96px 76px',
                              gap: 8,
                              alignItems: 'center'
                            }}
                          >
                            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--bb-accent-link)', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis' }} title={v.barcode || ''}>
                              #{v.code || `S${idx + 1}`}
                            </div>
                            <input
                              value={v.label}
                              disabled={v.archived}
                              onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, label: e.target.value } : x))}
                              placeholder="e.g. 250g Manjal"
                              style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '5px 7px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 12 }}
                            />
                            <div style={{ display: 'flex', gap: 4, minWidth: 0 }}>
                              <input
                                type="number"
                                step="0.001"
                                min="0.001"
                                disabled={v.archived}
                                value={sizeDrafts[v.id] !== undefined ? sizeDrafts[v.id] : String(displaySize)}
                                onChange={e => {
                                  const raw = e.target.value;
                                  setSizeDrafts(prev => ({ ...prev, [v.id]: raw }));
                                  const parsed = parseFloat(raw);
                                  if (Number.isFinite(parsed) && parsed > 0) {
                                    const f = roundStock3(parsed * getUnitFactorToBase(v.unit, pUnit, Number(pBoxSize) || 1));
                                    setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, factorToBase: f } : x));
                                  }
                                }}
                                onBlur={() => {
                                  const raw = sizeDrafts[v.id];
                                  if (raw !== undefined) {
                                    const parsed = parseFloat(raw);
                                    if (!Number.isFinite(parsed) || parsed <= 0) {
                                      const f = roundStock3(1 * getUnitFactorToBase(v.unit, pUnit, Number(pBoxSize) || 1));
                                      setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, factorToBase: f } : x));
                                    }
                                    setSizeDrafts(prev => {
                                      const next = { ...prev };
                                      delete next[v.id];
                                      return next;
                                    });
                                  }
                                }}
                                style={{ width: 68, minWidth: 0, boxSizing: 'border-box', padding: '5px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 12 }}
                              />
                              <select
                                value={v.unit}
                                disabled={v.archived}
                                onChange={e => {
                                  const nextUnit = e.target.value;
                                  setSizeDrafts(prev => {
                                    const next = { ...prev };
                                    delete next[v.id];
                                    return next;
                                  });
                                  const f = roundStock3(displaySize * getUnitFactorToBase(nextUnit, pUnit, Number(pBoxSize) || 1));
                                  setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, unit: nextUnit, factorToBase: f } : x));
                                }}
                                style={{ flex: 1, minWidth: 0, boxSizing: 'border-box', padding: '5px 4px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 11.5 }}
                              >
                                {Array.from(new Set([...getCompatibleUnits(pUnit), ...availableBaseUnits, ...ALL_BASE_UNITS, ...(v.unit ? [v.unit] : [])])).map(u => (
                                  <option key={u} value={u}>{u}</option>
                                ))}
                              </select>
                            </div>
                            <input
                              type="number"
                              step="0.5"
                              disabled={v.archived}
                              value={v.mrp}
                              onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, mrp: Number(e.target.value) || 0 } : x))}
                              style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '5px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 12 }}
                            />
                            <input
                              type="number"
                              step="0.5"
                              disabled={v.archived}
                              value={v.rate}
                              onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, rate: Number(e.target.value) || 0 } : x))}
                              style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '5px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 12, fontWeight: 700 }}
                            />
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
                              <button
                                type="button"
                                className="bb-btn-outline"
                                style={{ padding: '4px 7px', fontSize: 11.5, fontWeight: 700 }}
                                title={isEnglish ? 'Toggle Wholesale / Branch Rates & Barcode' : 'மொத்த / கிளை விலை & பார்கோடு'}
                                onClick={() => setExpandedSubRates(prev => ({ ...prev, [v.id]: !isExpanded }))}
                              >
                                {isExpanded ? '−' : '+'}
                              </button>
                              {v.archived ? (
                                <button
                                  type="button"
                                  className="bb-btn-outline"
                                  style={{ padding: '4px 7px', fontSize: 10.5 }}
                                  onClick={() => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, archived: false } : x))}
                                >
                                  Restore
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="bb-btn-outline bb-btn-danger-outline"
                                  onClick={() => {
                                    if (v.id.startsWith('var-new-')) {
                                      setPVariants(prev => prev.filter((_, i) => i !== idx));
                                    } else {
                                      setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, archived: true } : x));
                                      onNotify({
                                        type: 'info',
                                        title: 'Sub-Master Archived',
                                        message: `"${v.label}" hidden from new POS billing while keeping past sales history intact.`
                                      });
                                    }
                                  }}
                                  style={{ padding: '4px 7px' }}
                                  title="Archive / Remove Sub-Master"
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                            </div>
                          </div>
                          {isExpanded && !v.archived && (
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8, marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--bb-border-soft)', fontSize: 11.5 }}>
                              <div>
                                <span style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Deducts from Master:</span>
                                <div style={{ fontWeight: 700, marginTop: 3 }}>{roundStock3(v.factorToBase)} {pUnit}</div>
                              </div>
                              <div>
                                <label style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Wholesale Rate (F5) ₹</label>
                                <input
                                  type="number"
                                  step="0.5"
                                  value={v.wholesaleRate ?? v.rate}
                                  onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, wholesaleRate: Number(e.target.value) || 0 } : x))}
                                  style={{ width: '100%', boxSizing: 'border-box', padding: '4px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', marginTop: 2 }}
                                />
                              </div>
                              <div>
                                <label style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Branch Rate (F5) ₹</label>
                                <input
                                  type="number"
                                  step="0.5"
                                  value={v.branchRate ?? v.rate}
                                  onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, branchRate: Number(e.target.value) || 0 } : x))}
                                  style={{ width: '100%', boxSizing: 'border-box', padding: '4px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', marginTop: 2 }}
                                />
                              </div>
                              <div>
                                <label style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Sub-Master Barcode</label>
                                <input
                                  value={v.barcode || ''}
                                  onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, barcode: e.target.value } : x))}
                                  style={{ width: '100%', boxSizing: 'border-box', padding: '4px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', marginTop: 2, fontFamily: 'monospace' }}
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 8 }}>
                <button type="button" className="bb-btn-outline" onClick={() => setProdModalOpen(false)}>{isEnglish ? 'Cancel' : 'ரத்து'}</button>
                <button type="submit" className="bb-btn-primary">{editingProdId ? (isEnglish ? 'Update Product' : 'பொருளைப் புதுப்பி') : (isEnglish ? 'Save New Product' : 'புதிய பொருள் சேமி')}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* BARCODE STICKER GENERATOR MODAL */}
      {barcodeProd && (
        <div
          className="bb-print-only-modal"
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 95, padding: 16 }}
          onClick={() => setBarcodeProd(null)}
        >
          <div className="bb-card" style={{ width: 'min(540px, 94vw)', maxHeight: '88vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div className="bb-no-print" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <strong style={{ fontSize: 15.5, color: 'var(--bb-accent-link)' }}>{isEnglish ? 'Barcode Sticker Print:' : 'பார்கோடு லேபல் அச்சு:'} {barcodeProd.name}</strong>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input type="number" min="1" max="24" value={labelQty} onChange={e => setLabelQty(e.target.value)} style={{ width: 60, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)' }} />
                <button className="bb-btn-primary" onClick={() => window.print()}><Printer size={14} /> {isEnglish ? 'Print Labels' : 'அச்சிடு'}</button>
                <button className="bb-btn-outline" onClick={() => setBarcodeProd(null)}><X size={14} /></button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
              {Array.from({ length: Math.min(24, Math.max(1, Number(labelQty) || 1)) }, (_, idx) => (
                <div key={idx} style={{ border: '1px dashed #94A3B8', borderRadius: 6, padding: 10, textAlign: 'center', background: '#FFFFFF', color: '#0F172A' }}>
                  <div style={{ fontSize: 10, fontWeight: 700 }}>BARAKAH BEPAAR</div>
                  <div style={{ fontSize: 11.5, fontWeight: 700, marginTop: 2 }}>{barcodeProd.name}</div>
                  <div style={{ fontSize: 10, color: '#475569' }}>{barcodeProd.tamilName}</div>
                  <div
                    style={{
                      margin: '6px auto',
                      height: 28,
                      width: '88%',
                      background: 'repeating-linear-gradient(90deg, #0F172A 0 2px, #FFF 2px 4px, #0F172A 4px 7px, #FFF 7px 9px)'
                    }}
                  />
                  <div style={{ fontSize: 10, fontFamily: 'monospace' }}>{barcodeProd.barcode}</div>
                  <div style={{ fontSize: 12.5, fontWeight: 800, marginTop: 2 }}>
                    MRP {formatINR(barcodeProd.mrp)} · Rate {formatINR(barcodeProd.rate)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* EXCEL / CSV BULK PRODUCT IMPORTER MODAL */}
      {importModalOpen && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 95, padding: 16 }}
          onClick={() => setImportModalOpen(false)}
        >
          <div
            className="bb-card"
            style={{ width: 'min(1040px, 96vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column', gap: 14, overflow: 'hidden' }}
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <FileSpreadsheet size={18} color="var(--bb-accent-link)" />
                  {isEnglish ? 'Bulk Import Products & Sub-Masters (Excel / CSV)' : 'பொருட்களை மொத்தமாக இறக்குமதி செய் (Excel / CSV)'}
                </h3>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  Supports Barakah 3-sheet template (Products, SubMasters, ShopOpeningStock) or Client Draft format with validation highlights.
                </div>
              </div>
              <button type="button" className="bb-btn-outline" onClick={() => setImportModalOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px dashed var(--bb-border)' }}>
              <input
                ref={importFileRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                style={{ display: 'none' }}
                onChange={handleImportFileSelected}
              />
              <button type="button" className="bb-btn-primary" onClick={() => importFileRef.current?.click()}>
                <Upload size={14} /> {importFileName ? 'Choose Another File' : 'Upload Excel / CSV'}
              </button>
              <button type="button" className="bb-btn-outline" onClick={downloadProductImportTemplate}>
                <Download size={14} /> Download Sample Template (.xlsx)
              </button>
              {importFileName && (
                <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--bb-accent-link)' }}>
                  Loaded: {importFileName}
                </span>
              )}
            </div>

            {importParsed && (
              <>
                {/* Validation Summary Pills */}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span className="bb-badge bb-badge-green">
                      <CheckCircle2 size={12} style={{ marginRight: 4 }} />
                      {importParsed.okCount} Clean
                    </span>
                    <span className="bb-badge bb-badge-amber">
                      <AlertTriangle size={12} style={{ marginRight: 4 }} />
                      {importParsed.warningCount} Warnings (Purchase=0 / Retail&lt;Purchase / Duplicates)
                    </span>
                    {importParsed.errorCount > 0 && (
                      <span className="bb-badge bb-badge-red">
                        {importParsed.errorCount} Errors (Skipped)
                      </span>
                    )}
                    <span style={{ fontSize: 12, color: 'var(--bb-text-secondary)' }}>
                      {importParsed.products.length} Ready Masters · Format: <strong>{importParsed.formatDetected === 'client_draft' ? 'Client Draft (Grouped)' : 'Standard Template'}</strong>
                    </span>
                  </div>

                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      value={importFilter}
                      onChange={e => setImportFilter(e.target.value as 'all' | 'issues')}
                      style={{ padding: '5px 9px', borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }}
                    >
                      <option value="all">Show All ({importParsed.previewRows.length})</option>
                      <option value="issues">Issues Only ({importParsed.warningCount + importParsed.errorCount})</option>
                    </select>
                    <select
                      value={importDupMode}
                      onChange={e => setImportDupMode(e.target.value as 'skip' | 'update')}
                      style={{ padding: '5px 9px', borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }}
                    >
                      <option value="skip">Existing Codes: Skip ({importParsed.existingDuplicateCount})</option>
                      <option value="update">Existing Codes: Update Existing</option>
                    </select>
                  </div>
                </div>

                {(importParsed.newCategories.length > 0 || importParsed.newBaseUnits.length > 0) && (
                  <div style={{ fontSize: 12, color: 'var(--bb-status-teal)', background: 'var(--bb-info-bg)', padding: '7px 11px', borderRadius: 8, border: '1px solid var(--bb-info-border)' }}>
                    {importParsed.newCategories.length > 0 && (
                      <span><strong>Auto-add Categories:</strong> {importParsed.newCategories.join(', ')} &nbsp; </span>
                    )}
                    {importParsed.newBaseUnits.length > 0 && (
                      <span><strong>Auto-add Base Units:</strong> {importParsed.newBaseUnits.join(', ')}</span>
                    )}
                  </div>
                )}

                {/* Preview Table */}
                <div style={{ flex: 1, overflow: 'auto', border: '1px solid var(--bb-border-soft)', borderRadius: 8 }}>
                  <table className="bb-table" style={{ fontSize: 12 }}>
                    <thead>
                      <tr>
                        <th>Row</th>
                        <th>Code</th>
                        <th>Product Name</th>
                        <th>Unit</th>
                        <th>Sub-Masters</th>
                        <th>Purchase</th>
                        <th>MRP</th>
                        <th>Retail</th>
                        <th>Validation Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importParsed.previewRows
                        .filter(r => importFilter === 'all' || r.severity !== 'ok')
                        .map((r, i) => {
                          const rowClass =
                            r.severity === 'error'
                              ? 'bb-import-row-error'
                              : r.severity === 'warning'
                                ? 'bb-import-row-warn'
                                : 'bb-import-row-ok';
                          return (
                            <tr key={`${r.sourceRow}-${i}`} className={rowClass}>
                              <td>{r.sourceRow}</td>
                              <td style={{ fontWeight: 700 }}>#{r.code || '—'}</td>
                              <td style={{ fontFamily: "'Noto Sans Tamil', sans-serif", fontWeight: 600 }}>{r.name || '—'}</td>
                              <td>{r.unit}</td>
                              <td>{r.subMastersCount > 0 ? `${r.subMastersCount} sub` : '—'}</td>
                              <td style={{ color: r.purchasePrice === 0 ? 'var(--bb-status-amber)' : 'inherit', fontWeight: r.purchasePrice === 0 ? 700 : 400 }}>
                                {formatINR(r.purchasePrice)}
                              </td>
                              <td>{formatINR(r.mrp)}</td>
                              <td style={{ color: r.purchasePrice > 0 && r.rate < r.purchasePrice ? 'var(--bb-status-red)' : 'inherit', fontWeight: 700 }}>
                                {formatINR(r.rate)}
                              </td>
                              <td>
                                {r.messages.length === 0 ? (
                                  <span className="bb-badge bb-badge-green">OK</span>
                                ) : (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                    {r.messages.map((m, mi) => (
                                      <span
                                        key={mi}
                                        style={{
                                          fontSize: 11,
                                          fontWeight: 600,
                                          color: r.severity === 'error' ? 'var(--bb-status-red)' : 'var(--bb-status-amber)'
                                        }}
                                      >
                                        • {m}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                  <button type="button" className="bb-btn-outline" onClick={() => setImportModalOpen(false)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="bb-btn-primary"
                    disabled={importParsed.products.length === 0}
                    onClick={handleConfirmExcelImport}
                  >
                    <CheckCircle2 size={14} /> Import {importParsed.products.length} Valid Products
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
