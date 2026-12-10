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
  Gift
} from 'lucide-react';
import {
  AdminStoreData,
  AdminProduct,
  AdminCategory,
  AdminVendor,
  AdminTaxSlab,
  ProductVariant,
  RetailSchemeRule,
  formatINR
} from '../../lib/shopStore';
import { ALL_BASE_UNITS, getCompatibleUnits, getPresetVariantsForBaseUnit } from '../../lib/uom';
import { AdminNotifyFn, AdminConfirmFn } from './AdminNotifications';
import { AdminDeltaAction } from '../../lib/apiClient';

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
  const [subTab, setSubTab] = useState<'products' | 'categories' | 'suppliers' | 'taxes' | 'schemes'>('products');

  // Product CRUD modal state
  const [prodModalOpen, setProdModalOpen] = useState(false);
  const [editingProdId, setEditingProdId] = useState<string | null>(null);
  const [pCode, setPCode] = useState('');
  const [pName, setPName] = useState('');
  const [pTamilName, setPTamilName] = useState('');
  const [pCategory, setPCategory] = useState(store.categories?.[0]?.name || 'Spices & Masala');
  const [pUnit, setPUnit] = useState('Kg');
  const [pBoxSize, setPBoxSize] = useState('50');
  const [pPurchasePrice, setPPurchasePrice] = useState('100');
  const [pMrp, setPMrp] = useState('150');
  const [pRate, setPRate] = useState('135');
  const [pWholesaleRate, setPWholesaleRate] = useState('125');
  const [pBranchRate, setPBranchRate] = useState('120');
  const [pCentralStock, setPCentralStock] = useState('100');
  const [pShopStock, setPShopStock] = useState('40');
  const [pLowThresh, setPLowThresh] = useState('15');
  const [pBarcode, setPBarcode] = useState('');
  const [pHsnCode, setPHsnCode] = useState('');
  const [pTaxSlabId, setPTaxSlabId] = useState('TAX-5');
  const [pVariants, setPVariants] = useState<ProductVariant[]>([]);
  const [pVariantStockMode, setPVariantStockMode] = useState<'master' | 'independent'>('master');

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

  // Category CRUD state
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [catName, setCatName] = useState('');
  const [catTamil, setCatTamil] = useState('');
  const [catDesc, setCatDesc] = useState('');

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
  const taxSlabs = store.taxSlabs || [];

  const filteredProducts = store.products.filter(
    p =>
      !searchQuery.trim() ||
      p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.code.toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.category.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const openNewProductModal = () => {
    const nextNum = 502 + store.products.length;
    setEditingProdId(null);
    setPCode(String(nextNum));
    setPName('');
    setPTamilName('');
    setPCategory(categories[0]?.name || 'Groceries');
    setPUnit('Kg');
    setPBoxSize('25');
    setPPurchasePrice('80');
    setPMrp('120');
    setPRate('110');
    setPWholesaleRate('102');
    setPBranchRate('96');
    setPCentralStock('100');
    setPShopStock('25');
    setPLowThresh('12');
    setPBarcode(`890100000${nextNum}`);
    setPHsnCode('');
    setPTaxSlabId(taxSlabs[1]?.id || taxSlabs[0]?.id || 'TAX-5');
    setPVariants([]);
    setPVariantStockMode('master');
    setProdModalOpen(true);
  };

  const openEditProductModal = (p: AdminProduct) => {
    setEditingProdId(p.id);
    setPCode(p.code);
    setPName(p.name);
    setPTamilName(p.tamilName);
    setPCategory(p.category);
    setPUnit(p.unit);
    setPBoxSize(String(p.boxSize));
    setPPurchasePrice(String(p.purchasePrice));
    setPMrp(String(p.mrp));
    setPRate(String(p.rate));
    setPWholesaleRate(String(p.wholesaleRate));
    setPBranchRate(String(p.branchRate));
    setPCentralStock(String(p.centralStock));
    setPShopStock(String(p.currentStock));
    setPLowThresh(String(p.lowStockThreshold));
    setPBarcode(p.barcode);
    setPHsnCode(p.hsnCode || '');
    setPTaxSlabId(p.taxSlabId || 'TAX-5');
    setPVariants(p.variants ? p.variants.map(v => ({ ...v })) : []);
    setPVariantStockMode(p.variants?.[0]?.stockMode || 'master');
    setProdModalOpen(true);
  };

  const handleSaveProduct = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pName.trim() || !pCode.trim()) {
      onNotify({ type: 'error', title: 'Missing Product Details', message: 'Product Code and Name are required.' });
      return;
    }

    const rateVal = Number(pRate) || 0;
    const wsVal = Number(pWholesaleRate) || Number((rateVal * 0.94).toFixed(2));
    const brVal = Number(pBranchRate) || Number((rateVal * 0.9).toFixed(2));
    const shopId = store.shops[0]?.id || 'shop-1';
    const shopStockVal = Number(pShopStock) || 0;

    if (editingProdId) {
      let updatedProd: AdminProduct | undefined;
      const nextProducts = store.products.map(p => {
        if (p.id !== editingProdId) return p;
        updatedProd = {
          ...p,
          code: pCode.trim(),
          name: pName.trim().toUpperCase(),
          tamilName: pTamilName.trim() || pName.trim(),
          category: pCategory,
          unit: pUnit,
          boxSize: Number(pBoxSize) || 1,
          purchasePrice: Number(pPurchasePrice) || 0,
          mrp: Number(pMrp) || rateVal,
          rate: rateVal,
          wholesaleRate: wsVal,
          branchRate: brVal,
          centralStock: Number(pCentralStock) || 0,
          currentStock: shopStockVal,
          lowStockThreshold: Number(pLowThresh) || 10,
          barcode: pBarcode.trim() || p.barcode,
          hsnCode: pHsnCode.trim() || undefined,
          taxSlabId: pTaxSlabId,
          shopStocks: { ...p.shopStocks, [shopId]: shopStockVal },
          variants: pVariants.map(v => ({ ...v, stockMode: v.stockMode || pVariantStockMode })),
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
        message: `${pName.trim().toUpperCase()} (#${pCode.trim()}) synced to HQ & Shop POS.`
      });
    } else {
      const newProd: AdminProduct = {
        id: `prod-${Date.now()}`,
        code: pCode.trim(),
        name: pName.trim().toUpperCase(),
        tamilName: pTamilName.trim() || pName.trim(),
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
        currentStock: shopStockVal,
        lowStockThreshold: Number(pLowThresh) || 10,
        centralStock: Number(pCentralStock) || 0,
        shopStocks: { [shopId]: shopStockVal },
        barcode: pBarcode.trim() || `89010000${pCode.trim()}`,
        hsnCode: pHsnCode.trim() || undefined,
        taxSlabId: pTaxSlabId,
        variants: pVariants.map(v => ({ ...v, stockMode: v.stockMode || pVariantStockMode })),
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
        title: 'New Product Created',
        message: `${newProd.name} added to Master Catalog and synced with Shop POS.`
      });
    }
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
            <div style={{ fontSize: 12.5, color: '#64748B' }}>
              {isEnglish ? 'All changes made here sync directly to Shop POS terminals (`SHOP1`)' : 'இங்கு செய்யப்படும் மாற்றங்கள் நேரடியாக கடை POS-க்கு ஒத்திசைக்கும் (`SHOP1`)'}
            </div>
          </div>
          {subTab === 'products' && (
            <button className="bb-btn-primary" onClick={openNewProductModal}>
              <Plus size={15} /> {isEnglish ? 'Add New Product' : 'புதிய பொருள் சேர்'}
            </button>
          )}
        </div>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {[
            { id: 'products', label: isEnglish ? `Products & Barcodes (${store.products.length})` : `பொருட்கள் & பார்கோடு (${store.products.length})`, icon: <PackagePlus size={14} /> },
            { id: 'categories', label: isEnglish ? `Categories (${categories.length})` : `பிரிவுகள் (${categories.length})`, icon: <Tags size={14} /> },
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
                <th>{isEnglish ? 'Product (English / Tamil)' : 'பொருள் (ஆங்கிலம் / தமிழ்)'}</th>
                <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
                <th>{isEnglish ? 'Purchase Cost' : 'கொள்முதல் விலை'}</th>
                <th>{isEnglish ? 'MRP / Retail' : 'MRP / சில்லறை'}</th>
                <th>{isEnglish ? 'Wholesale / Branch' : 'மொத்தம் / கிளை'}</th>
                <th>{isEnglish ? 'Shop Stock' : 'கடை இருப்பு'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {filteredProducts.map(p => (
                <tr key={p.id}>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>#{p.code}</td>
                  <td>
                    <div style={{ fontWeight: 700 }}>{p.name}</div>
                    <div style={{ fontSize: 11.5, color: '#64748B' }}>{p.tamilName} · {p.barcode}</div>
                  </td>
                  <td>{p.category}</td>
                  <td>{formatINR(p.purchasePrice)}</td>
                  <td>
                    <span style={{ color: '#64748B', fontSize: 11.5 }}>MRP {formatINR(p.mrp)} · </span>
                    <strong>{formatINR(p.rate)}</strong>
                  </td>
                  <td style={{ fontSize: 12 }}>
                    WS: {formatINR(p.wholesaleRate)} · BR: {formatINR(p.branchRate)}
                  </td>
                  <td style={{ fontWeight: 700 }}>
                    {p.currentStock} {p.unit}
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
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5, color: '#B91C1C', borderColor: '#FCA5A5' }}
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
              ))}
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
              style={{ flex: 1.5, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13 }}
            />
            <input
              value={catTamil}
              onChange={e => setCatTamil(e.target.value)}
              placeholder={isEnglish ? 'Tamil Name (எண்ணெய் & நெய்)' : 'தமிழ் பெயர்'}
              style={{ flex: 1.5, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13 }}
            />
            <input
              value={catDesc}
              onChange={e => setCatDesc(e.target.value)}
              placeholder={isEnglish ? 'Description' : 'விளக்கம்'}
              style={{ flex: 2, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13 }}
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
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5, color: '#B91C1C', borderColor: '#FCA5A5' }}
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

      {/* TAB 3: SUPPLIERS / VENDORS */}
      {subTab === 'suppliers' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Supplier / Vendor Master' : 'சப்ளையர் / விற்பனையாளர் பட்டியல்'}</h3>
          <form onSubmit={handleAddSupplier} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={supName}
              onChange={e => setSupName(e.target.value)}
              placeholder={isEnglish ? 'Supplier Business Name' : 'சப்ளையர் வணிகப் பெயர்'}
              style={{ flex: 2, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13 }}
            />
            <input
              value={supPhone}
              onChange={e => setSupPhone(e.target.value)}
              placeholder={isEnglish ? 'Phone Number' : 'தொலைபேசி எண்'}
              style={{ flex: 1, minWidth: 140, padding: '8px 10px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13 }}
            />
            <select
              value={supCategory}
              onChange={e => setSupCategory(e.target.value)}
              style={{ flex: 1, minWidth: 160, padding: '8px 10px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13 }}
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
                  <td style={{ fontWeight: 700, color: v.balanceDue > 0 ? '#B91C1C' : '#15803D' }}>{formatINR(v.balanceDue)}</td>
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
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5, color: '#B91C1C', borderColor: '#FCA5A5' }}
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
              style={{ flex: 2, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13 }}
            />
            <input type="number" step="0.5" value={taxCgst} onChange={e => setTaxCgst(e.target.value)} placeholder="CGST %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid #CBD5E1' }} />
            <input type="number" step="0.5" value={taxSgst} onChange={e => setTaxSgst(e.target.value)} placeholder="SGST %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid #CBD5E1' }} />
            <input type="number" step="0.5" value={taxCess} onChange={e => setTaxCess(e.target.value)} placeholder="Cess %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid #CBD5E1' }} />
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
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5, color: '#B91C1C', borderColor: '#FCA5A5' }}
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
          <div style={{ fontSize: 12.5, color: '#64748B', marginBottom: 14 }}>
            {isEnglish
              ? 'Active offers apply automatically when cashiers add matching items on POS billing counters.'
              : 'செயலில் உள்ள சலுகைகள் POS பில்லிங்கில் தானாகவே பொருந்தும்.'}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: 12, borderRadius: 10, background: '#F8FAFC', border: '1px solid #E2E8F0', marginBottom: 16 }}>
            <span style={{ fontSize: 13, fontWeight: 700 }}>{isEnglish ? 'Customer Loyalty Rate:' : 'புள்ளிகள் விகிதம்:'}</span>
            <input
              type="number"
              min="0"
              step="0.5"
              value={loyaltyEarnInput}
              onChange={e => setLoyaltyEarnInput(e.target.value)}
              style={{ width: 80, padding: '6px 8px', borderRadius: 8, border: '1px solid #CBD5E1' }}
            />
            <span style={{ fontSize: 12.5, color: '#475569' }}>{isEnglish ? 'point(s) earned per ₹100 billed (Cash / UPI / Card)' : 'புள்ளி(கள்) ₹100 பில்லுக்கு'}</span>
            <button type="button" className="bb-btn-primary" onClick={handleSaveLoyaltySetting}>
              {isEnglish ? 'Save Loyalty Rule' : 'சேமி'}
            </button>
          </div>

          <form onSubmit={handleAddScheme} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: 16, padding: 12, borderRadius: 10, border: '1px solid #E2E8F0' }}>
            <div>
              <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Offer Title *' : 'சலுகை பெயர் *'}</label>
              <input value={schemeName} onChange={e => setSchemeName(e.target.value)} placeholder="e.g. Buy 2 Get 1 Free" style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
            </div>
            <div>
              <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Offer Type' : 'வகை'}</label>
              <select value={schemeType} onChange={e => setSchemeType(e.target.value as RetailSchemeRule['type'])} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                <option value="BUY_X_GET_Y">Buy X Get Y Free</option>
                <option value="MIN_QTY_DISCOUNT">Bulk Qty % Discount</option>
                <option value="CATEGORY_PCT">Category % Discount</option>
              </select>
            </div>
            {schemeType === 'CATEGORY_PCT' ? (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                <select value={schemeCategory} onChange={e => setSchemeCategory(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
            ) : (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Product Code' : 'பொருள் குறியீடு'}</label>
                <select value={schemeProductCode} onChange={e => setSchemeProductCode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {store.products.map(p => <option key={p.id} value={p.code}>{p.code} - {p.name}</option>)}
                </select>
              </div>
            )}
            {schemeType !== 'CATEGORY_PCT' && (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Min / Buy Qty' : 'வாங்கும் அளவு'}</label>
                <input type="number" min="1" value={schemeBuyQty} onChange={e => setSchemeBuyQty(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
            )}
            {schemeType === 'BUY_X_GET_Y' ? (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Free Qty' : 'இலவச அளவு'}</label>
                <input type="number" min="1" value={schemeFreeQty} onChange={e => setSchemeFreeQty(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
            ) : (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Discount %' : 'தள்ளுபடி %'}</label>
                <input type="number" min="0.5" step="0.5" value={schemeDiscountPct} onChange={e => setSchemeDiscountPct(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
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
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5, color: '#B91C1C', borderColor: '#FCA5A5' }}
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
          <div className="bb-card" style={{ width: 'min(740px, 95vw)', maxHeight: '90vh', overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>
                {editingProdId ? (isEnglish ? 'Edit Product Master' : 'பொருள் விவரம் திருத்து') : (isEnglish ? 'Add New Product to Master Catalog' : 'புதிய பொருளை முதன்மை பட்டியலில் சேர்')}
              </h3>
              <button onClick={() => setProdModalOpen(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer' }}><X size={18} /></button>
            </div>
            <form onSubmit={handleSaveProduct} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Product Code *' : 'பொருள் எண் *'}</label>
                <input value={pCode} onChange={e => setPCode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Barcode *' : 'பார்கோடு *'}</label>
                <input value={pBarcode} onChange={e => setPBarcode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'HSN / SAC Code (GST)' : 'HSN / SAC குறியீடு'}</label>
                <input value={pHsnCode} onChange={e => setPHsnCode(e.target.value)} placeholder="e.g. 0904 / 2106" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'English Name *' : 'ஆங்கிலப் பெயர் *'}</label>
                <input value={pName} onChange={e => setPName(e.target.value)} placeholder="e.g. CARDAMOM 100G" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Tamil Name' : 'தமிழ் பெயர்'}</label>
                <input value={pTamilName} onChange={e => setPTamilName(e.target.value)} placeholder="ஏலக்காய்" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                <select value={pCategory} onChange={e => setPCategory(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Base Unit & Box Size' : 'அலகு & பெட்டி அளவு'}</label>
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  <select value={pUnit} onChange={e => setPUnit(e.target.value)} style={{ flex: 1, minWidth: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1' }}>
                    {ALL_BASE_UNITS.map(u => (
                      <option key={u} value={u}>{u}</option>
                    ))}
                  </select>
                  <input type="number" value={pBoxSize} onChange={e => setPBoxSize(e.target.value)} placeholder="Pack" style={{ width: 68, flexShrink: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1' }} />
                </div>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Purchase Cost (₹)' : 'கொள்முதல் விலை (₹)'}</label>
                <input type="number" step="0.5" value={pPurchasePrice} onChange={e => setPPurchasePrice(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>MRP (₹)</label>
                <input type="number" step="0.5" value={pMrp} onChange={e => setPMrp(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Retail Selling Rate (₹)' : 'சில்லறை விலை (₹)'}</label>
                <input type="number" step="0.5" value={pRate} onChange={e => setPRate(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Wholesale Rate (₹)' : 'மொத்த விலை (₹)'}</label>
                <input type="number" step="0.5" value={pWholesaleRate} onChange={e => setPWholesaleRate(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Branch Rate (₹)' : 'கிளை விலை (₹)'}</label>
                <input type="number" step="0.5" value={pBranchRate} onChange={e => setPBranchRate(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Central / Shop Stock' : 'கிடங்கு / கடை இருப்பு'}</label>
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  <input type="number" value={pCentralStock} onChange={e => setPCentralStock(e.target.value)} title="Central Warehouse" style={{ flex: 1, minWidth: 0, width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1' }} />
                  <input type="number" value={pShopStock} onChange={e => setPShopStock(e.target.value)} title="Main Shop Stock" style={{ flex: 1, minWidth: 0, width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1' }} />
                </div>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Low Stock Threshold' : 'குறைந்த இருப்பு எச்சரிக்கை'}</label>
                <input type="number" value={pLowThresh} onChange={e => setPLowThresh(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'GST Tax Slab' : 'GST வரி பிரிவு'}</label>
                <select value={pTaxSlabId} onChange={e => setPTaxSlabId(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {taxSlabs.map(t => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
                </select>
              </div>

              {/* UNIT VARIANTS / PACK DESCRIPTIONS (Master Pool OR Independent Stock) */}
              <div style={{ gridColumn: '1 / -1', border: '1px solid #CBD5E1', borderRadius: 10, padding: 12, background: 'var(--bb-surface-soft)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>
                      {isEnglish ? 'Quick-Sell Pack Descriptions / Price Variants (Optional)' : 'விரைவு விற்பனை வகைகள் / பேக் விவரங்கள்'}
                    </div>
                    <div style={{ fontSize: 11, color: '#64748B' }}>
                      {isEnglish
                        ? 'Create pack weights (250g, 500g, 1Kg) sharing Master Stock OR independent price batches (₹10, ₹20, ₹30).'
                        : 'முதன்மை இருப்பில் இருந்து கழியும் பேக்குகள் அல்லது தனித்தனி இருப்பு வகைகளை உருவாக்கவும்.'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <select
                      value={pVariantStockMode}
                      onChange={e => {
                        const mode = e.target.value as 'master' | 'independent';
                        setPVariantStockMode(mode);
                        setPVariants(prev => prev.map(v => ({ ...v, stockMode: mode })));
                      }}
                      style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: 11.5, fontWeight: 600 }}
                    >
                      <option value="master">{isEnglish ? 'Shared Master Pool (Wheat/Loose)' : 'பகிர்ந்த முதன்மை இருப்பு'}</option>
                      <option value="independent">{isEnglish ? 'Independent Variant Stock (₹10/₹20)' : 'தனித்தனி வகை இருப்பு'}</option>
                    </select>
                    <button
                      type="button"
                      className="bb-btn-outline"
                      style={{ padding: '5px 9px', fontSize: 11.5 }}
                      onClick={() => {
                        const baseR = Number(pRate) || 100;
                        const baseM = Number(pMrp) || baseR;
                        const baseW = Number(pWholesaleRate) || baseR;
                        const baseB = Number(pBranchRate) || baseR;
                        const box = Number(pBoxSize) || 25;
                        const presets = getPresetVariantsForBaseUnit(pUnit, box).map((pr, idx) => ({
                          id: `var-${Date.now()}-${idx}`,
                          label: pr.label,
                          tamilLabel: pr.tamilLabel,
                          unit: pr.unit,
                          factorToBase: pr.factorToBase,
                          stockMode: pVariantStockMode,
                          mrp: Number((baseM * pr.rateMultiplier).toFixed(2)),
                          rate: Number((baseR * pr.rateMultiplier).toFixed(2)),
                          wholesaleRate: Number((baseW * pr.rateMultiplier).toFixed(2)),
                          branchRate: Number((baseB * pr.rateMultiplier).toFixed(2)),
                          taxSlabId: pTaxSlabId,
                          centralStock: pVariantStockMode === 'independent' ? 20 : undefined,
                          shopStocks: pVariantStockMode === 'independent' ? { [store.shops[0]?.id || 'shop-1']: 20 } : undefined
                        }));
                        setPVariants(presets);
                      }}
                    >
                      + {isEnglish ? 'Quick Presets' : 'விரைவு வகைகள்'}
                    </button>
                    <button
                      type="button"
                      className="bb-btn-primary"
                      style={{ padding: '5px 9px', fontSize: 11.5 }}
                      onClick={() => {
                        const baseR = Number(pRate) || 0;
                        setPVariants(prev => [
                          ...prev,
                          {
                            id: `var-${Date.now()}-${prev.length}`,
                            label: pVariantStockMode === 'independent' ? `₹${baseR || 10} Pack` : `1 ${pUnit}`,
                            tamilLabel: '',
                            barcode: '',
                            unit: pUnit,
                            factorToBase: 1,
                            stockMode: pVariantStockMode,
                            mrp: Number(pMrp) || baseR,
                            rate: baseR,
                            wholesaleRate: Number(pWholesaleRate) || baseR,
                            branchRate: Number(pBranchRate) || baseR,
                            taxSlabId: pTaxSlabId,
                            centralStock: pVariantStockMode === 'independent' ? 10 : undefined,
                            shopStocks: pVariantStockMode === 'independent' ? { [store.shops[0]?.id || 'shop-1']: 10 } : undefined
                          }
                        ]);
                      }}
                    >
                      <Plus size={12} /> {isEnglish ? 'Add Variant' : 'வகை சேர்'}
                    </button>
                  </div>
                </div>

                {pVariants.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {pVariants.map((v, idx) => (
                      <div
                        key={v.id}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '1.2fr 0.8fr 0.7fr 0.75fr 0.75fr 0.75fr 0.9fr auto',
                          gap: 6,
                          alignItems: 'center',
                          background: '#FFFFFF',
                          padding: 6,
                          borderRadius: 6,
                          border: '1px solid #E2E8F0'
                        }}
                      >
                        <input
                          value={v.label}
                          onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, label: e.target.value } : x))}
                          placeholder={isEnglish ? 'Label (e.g. 250g)' : 'பெயர்'}
                          title="Variant / Pack Description"
                          style={{ padding: '5px 7px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11.5 }}
                        />
                        <select
                          value={v.unit}
                          onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, unit: e.target.value } : x))}
                          style={{ padding: '5px 6px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11.5 }}
                        >
                          {Array.from(new Set([...getCompatibleUnits(pUnit), ...ALL_BASE_UNITS])).map(u => (
                            <option key={u} value={u}>{u}</option>
                          ))}
                        </select>
                        {v.stockMode === 'master' ? (
                          <input
                            type="number"
                            step="0.001"
                            value={v.factorToBase}
                            onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, factorToBase: Number(e.target.value) || 0 } : x))}
                            title={`Deduct factor in ${pUnit} (e.g. 0.25 for 250g)`}
                            placeholder={`× ${pUnit}`}
                            style={{ padding: '5px 6px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11.5 }}
                          />
                        ) : (
                          <input
                            type="number"
                            value={v.shopStocks?.[store.shops[0]?.id || 'shop-1'] ?? 0}
                            onChange={e => {
                              const qty = Number(e.target.value) || 0;
                              const sId = store.shops[0]?.id || 'shop-1';
                              setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, centralStock: qty, shopStocks: { ...(x.shopStocks || {}), [sId]: qty } } : x));
                            }}
                            title="Independent Stock Qty"
                            placeholder="Stock"
                            style={{ padding: '5px 6px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11.5 }}
                          />
                        )}
                        <input
                          type="number"
                          step="0.5"
                          value={v.mrp}
                          onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, mrp: Number(e.target.value) || 0 } : x))}
                          title="Variant MRP (₹)"
                          placeholder="MRP"
                          style={{ padding: '5px 6px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11.5 }}
                        />
                        <input
                          type="number"
                          step="0.5"
                          value={v.rate}
                          onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, rate: Number(e.target.value) || 0 } : x))}
                          title="Retail Selling Rate (₹)"
                          placeholder="Retail"
                          style={{ padding: '5px 6px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11.5 }}
                        />
                        <input
                          type="number"
                          step="0.5"
                          value={v.wholesaleRate ?? v.rate}
                          onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, wholesaleRate: Number(e.target.value) || 0 } : x))}
                          title="Wholesale Rate (₹)"
                          placeholder="WS Rate"
                          style={{ padding: '5px 6px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11.5 }}
                        />
                        <select
                          value={v.taxSlabId || pTaxSlabId}
                          onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, taxSlabId: e.target.value } : x))}
                          title="GST Slab for Variant"
                          style={{ padding: '5px 4px', borderRadius: 5, border: '1px solid #CBD5E1', fontSize: 11 }}
                        >
                          {taxSlabs.map(t => (
                            <option key={t.id} value={t.id}>{t.name.split(' ')[0]} {t.cgst + t.sgst}%</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => setPVariants(prev => prev.filter((_, i) => i !== idx))}
                          style={{ border: 'none', background: 'transparent', color: '#DC2626', cursor: 'pointer', padding: 4 }}
                          title="Remove variant"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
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
                <input type="number" min="1" max="24" value={labelQty} onChange={e => setLabelQty(e.target.value)} style={{ width: 60, padding: '5px 8px', borderRadius: 6, border: '1px solid #CBD5E1' }} />
                <button className="bb-btn-primary" onClick={() => window.print()}><Printer size={14} /> {isEnglish ? 'Print Labels' : 'அச்சிடு'}</button>
                <button className="bb-btn-outline" onClick={() => setBarcodeProd(null)}><X size={14} /></button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
              {Array.from({ length: Math.min(24, Math.max(1, Number(labelQty) || 1)) }, (_, idx) => (
                <div key={idx} style={{ border: '1px dashed #94A3B8', borderRadius: 6, padding: 10, textAlign: 'center', background: '#FFFFFF' }}>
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
    </div>
  );
};
