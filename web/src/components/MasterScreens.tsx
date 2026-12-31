import React, { useState, useCallback, useEffect, useRef } from 'react';
import type { TaxClassification } from '../types';
import {
  AdminLedgerAccount,
  AdminLedgerGroup,
  DEFAULT_LEDGER_GROUPS,
  deleteCategoryInStore,
  deleteCustomerInStore,
  deleteLedgerAccountInStore,
  deleteLedgerGroupInStore,
  deletePaidInOutRecordFromStore,
  deleteProductInStore,
  deleteTaxSlabInStore,
  deleteVendorInStore,
  getAvailableBaseUnits,
  getBillPaymentTotals,
  getBillOriginalPaymentAttribution,
  computeDayEndCashReconciliation,
  getSharedCustomersForPos,
  getSharedProductsForPos,
  loadAdminStore,
  localTodayStr,
  recordPosDenominationToStore,
  upsertCategoryInStore,
  upsertCustomerInStore,
  upsertLedgerAccountInStore,
  upsertLedgerGroupInStore,
  upsertPaidInOutRecordToStore,
  upsertProductInStore,
  upsertTaxSlabInStore,
  upsertVendorInStore
} from '../lib/shopStore';
import { TamilKeyboardPopover } from './TamilKeyboardPopover';
import { extractTamilSegment, formatUnifiedProductName } from '../lib/tamilKeyboard';
import { STORE_SYNCED_EVENT } from '../lib/offlineSync';
import { generateCode39Bars, roundStock3 } from '../lib/uom';
import { posAlert, posConfirm } from '../lib/posDialog';
import '../styles/classicTheme.css';

interface MasterScreenProps {
  onClose: () => void;
  isEnglish: boolean;
  shopId?: string;
  cashierUsername?: string;
  isAdmin?: boolean;
}

/* ============================================================================
   1. CATEGORY INFORMATION (Slides 12-13)
   ============================================================================ */
export const CategoryMasterScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [categories, setCategories] = useState<{ code: string; name: string; points: number }[]>(() => {
    const st = loadAdminStore();
    return (st.categories || []).map(c => ({
      code: c.code,
      name: c.name,
      points: c.pointsPer100 ?? st.categoryPoints?.[c.code.toUpperCase()] ?? 0
    }));
  });
  const [code, setCode] = useState(() => loadAdminStore().categories?.[0]?.code || '');
  const [name, setName] = useState(() => loadAdminStore().categories?.[0]?.name || '');
  const [points, setPoints] = useState(() => {
    const st = loadAdminStore();
    const first = st.categories?.[0];
    return String(first?.pointsPer100 ?? (first ? st.categoryPoints?.[first.code.toUpperCase()] : undefined) ?? 0);
  });
  const [filterCode, setFilterCode] = useState('');
  const [filterName, setFilterName] = useState('');

  useEffect(() => {
    const refresh = () => {
      const st = loadAdminStore();
      setCategories(
        (st.categories || []).map(c => ({
          code: c.code,
          name: c.name,
          points: c.pointsPer100 ?? st.categoryPoints?.[c.code.toUpperCase()] ?? 0
        }))
      );
    };
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const handleNew = useCallback(() => {
    setCode('');
    setName('');
    setPoints('0');
    setTab('info');
  }, []);

  const handleSave = useCallback(() => {
    if (!code.trim() || !name.trim()) {
      void posAlert(isEnglish ? 'Please enter Category Code and Name.' : 'பிரிவு எண் மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Category Validation' : 'சரிபார்ப்பு', tone: 'warning' });
      return;
    }
    const cleanCode = code.trim().toUpperCase();
    const cleanName = name.trim();
    const pts = parseInt(points, 10) || 0;
    setCategories(prev => {
      const idx = prev.findIndex(c => c.code.toUpperCase() === cleanCode);
      const item = { code: cleanCode, name: cleanName, points: pts };
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = item;
        return next;
      }
      return [...prev, item];
    });
    const existingCat = (loadAdminStore().categories || []).find(
      c => c.code.toUpperCase() === cleanCode
    );
    upsertCategoryInStore({
      id: existingCat?.id || `cat-${cleanCode.toLowerCase()}`,
      code: cleanCode,
      name: cleanName,
      tamilName: existingCat?.tamilName || cleanName,
      description: existingCat?.description || `${cleanName} category`,
      pointsPer100: pts
    });
    void posAlert(isEnglish ? 'Category saved & synced!' : 'பிரிவு சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [code, name, points, isEnglish]);

  const handleDelete = useCallback(async () => {
    const clean = code.trim();
    if (!clean) return;
    if (!(await posConfirm(isEnglish ? `Delete category ${clean}?` : `பிரிவு ${clean} ஐ நீக்கவா?`, { title: isEnglish ? 'Delete Category' : 'பிரிவை நீக்குக', danger: true }))) return;
    setCategories(prev => prev.filter(c => c.code.toUpperCase() !== clean.toUpperCase()));
    deleteCategoryInStore(clean);
    handleNew();
  }, [code, isEnglish, handleNew]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); handleDelete(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNew, handleSave, handleDelete, onClose]);

  const filteredCategories = categories.filter(c =>
    (!filterCode.trim() || c.code.toLowerCase().includes(filterCode.trim().toLowerCase())) &&
    (!filterName.trim() || c.name.toLowerCase().includes(filterName.trim().toLowerCase()))
  );

  return (
    <div className="win-child-window" style={{ width: 640, height: 420, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'CATEGORY INFORMATION' : 'பொருள் பிரிவு விவரம்'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 10, background: '#ECE9D8', overflow: 'hidden' }}>
        {/* Header + 4 Toolbar Buttons */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <div style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>
            {isEnglish ? 'CATEGORY INFORMATION' : 'பொருள் பிரிவு விவரம்'}
          </div>
          <div className="action-buttons-box">
            <div className="action-btn" title="New Record (CTRL+N)" onClick={handleNew}>
              <span style={{ fontSize: 14 }}>📄</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'New' : 'சேர்ப்பு'}</span>
            </div>
            <div
              className="action-btn"
              title="Save Record (CTRL+S)"
              onClick={handleSave}
              style={{ opacity: tab === 'list' ? 0.55 : 1 }}
            >
              <span style={{ fontSize: 14 }}>💾</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Save' : 'பதிவு'}</span>
            </div>
            <div
              className="action-btn"
              title="Delete Record (CTRL+X)"
              onClick={() => void handleDelete()}
            >
              <span style={{ fontSize: 14, color: '#B91C1C' }}>🗑</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Delete' : 'நீக்கு'}</span>
            </div>
            <div
              className="action-btn"
              title="Print"
              onClick={() => window.print()}
              style={{ opacity: tab === 'info' ? 0.55 : 1 }}
            >
              <span style={{ fontSize: 14 }}>🖨</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Print' : 'அச்சிடு'}</span>
            </div>
            <div className="action-btn" title="Close (ESC)" onClick={onClose}>
              <span style={{ fontSize: 14, color: '#DC2626' }}>▲</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Close' : 'முற்றும்'}</span>
            </div>
          </div>
        </div>

        <div className="win-tabs-container">
          <div
            className={`win-tab ${tab === 'info' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'info' ? 'normal' : 'bold' }}
            onClick={() => setTab('info')}
          >
            {isEnglish ? 'Category Information' : 'பிரிவு விவரம்'}
          </div>
          <div
            className={`win-tab ${tab === 'list' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'list' ? 'normal' : 'bold' }}
            onClick={() => setTab('list')}
          >
            {isEnglish ? 'Category List' : 'பிரிவு பட்டியல்'}
          </div>
        </div>

        <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 14, background: '#ECE9D8', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
          {tab === 'info' ? (
            <div style={{ border: '1px solid #A0A0A0', padding: '24px 36px', background: '#ECE9D8', width: 430 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '115px 1fr', gap: 10, alignItems: 'center', fontSize: 11.5 }}>
                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Category Code' : 'பிரிவு எண்'}</label>
                <input type="text" className="win-input-classic" style={{ width: 95 }} value={code} onChange={e => setCode(e.target.value)} />

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Category Name' : 'பிரிவு பெயர்'}</label>
                <input type="text" className="win-input-classic" style={{ fontWeight: 'bold' }} value={name} onChange={e => setName(e.target.value)} />

                <label style={{ fontWeight: 'bold', color: '#000', textAlign: 'right' }}>{isEnglish ? 'Reward Points' : 'புள்ளிகள்'}</label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input type="text" className="win-input-classic" style={{ width: 95 }} value={points} onChange={e => setPoints(e.target.value)} />
                  <span style={{ fontWeight: 'bold' }}>Per 100Rs.</span>
                </div>
              </div>
            </div>
          ) : (
            <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
              {/* Filter Row matching Slide 13 (Image 3) */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '0 4px', fontSize: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <label style={{ fontWeight: 'bold', color: '#000080' }}>{isEnglish ? 'Code' : 'எண்'}</label>
                  <input
                    type="text"
                    className="win-input-classic"
                    style={{ width: 110 }}
                    value={filterCode}
                    onChange={e => setFilterCode(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}>
                  <label style={{ fontWeight: 'bold', color: '#000080' }}>{isEnglish ? 'Name' : 'பெயர்'}</label>
                  <input
                    type="text"
                    className="win-input-classic"
                    style={{ width: 220 }}
                    value={filterName}
                    onChange={e => setFilterName(e.target.value)}
                  />
                </div>
              </div>

              {/* Category DataGrid */}
              <div style={{ flex: 1, background: '#FFFFFF', border: '1px inset #808080', overflowY: 'auto' }}>
                <table className="vanigam-grid">
                  <thead>
                    <tr>
                      <th style={{ width: 70 }}>{isEnglish ? 'Code' : 'எண்'}</th>
                      <th>{isEnglish ? 'Category Name' : 'பிரிவு பெயர்'}</th>
                      <th style={{ width: 85, textAlign: 'right' }}>{isEnglish ? 'Points' : 'புள்ளிகள்'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredCategories.map(c => (
                      <tr key={c.code} onClick={() => { setCode(c.code); setName(c.name); setPoints(String(c.points)); setTab('info'); }} style={{ cursor: 'pointer' }}>
                        <td style={{ textAlign: 'right' }}><b>{c.code}</b></td>
                        <td style={{ fontWeight: 'bold' }}>{c.name}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{c.points}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div style={{ marginTop: 6, fontSize: 11, fontWeight: 'bold', color: '#000' }}>
          CTRL+N - New Record ; CTRL+S - Save Record ; CTRL+X - Delete Record; ESC - Exit
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   2. PRODUCT INFORMATION (Slides 14-17)
   ============================================================================ */
interface BarcodeBatch {
  barcode: string;
  prate: string;
  mrp: string;
  rate: string;
}

export const ProductMasterScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish, isAdmin = true, shopId }) => {
  const [tab, setTab] = useState<'details' | 'list'>('details');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [storeTick, setStoreTick] = useState(0);
  const [showTamilPalette, setShowTamilPalette] = useState(false);
  const [listFilterCode, setListFilterCode] = useState('');
  const [listFilterName, setListFilterName] = useState('');
  const barcodeInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const refresh = () => setStoreTick(t => t + 1);
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const currentStore = React.useMemo(() => loadAdminStore(), [selectedIdx, tab, storeTick]);
  const liveProducts = React.useMemo(
    () =>
      currentStore.products.map(p => ({
        id: p.id,
        code: p.code,
        name: p.name,
        tamilName: p.tamilName || p.name,
        mrp: p.mrp,
        rate: p.rate,
        wholesaleRate: p.wholesaleRate,
        branchRate: p.branchRate,
        unit: p.unit,
        boxSize: p.boxSize,
        isDecimal: Boolean(p.isDecimal),
        isRateAlter: Boolean(p.isRateAlter),
        isWeighingMachine: Boolean(p.isWeighingMachine),
        supplier: p.supplier,
        extraBarcodes: p.extraBarcodes,
        taxSlabId: p.taxSlabId || '',
        hsnCode: p.hsnCode,
        barcode: p.barcode,
        currentStock: roundStock3(p.shopStocks?.[shopId || currentStore.shops[0]?.id || 'shop-1'] ?? p.currentStock ?? 0)
      })),
    [currentStore, shopId]
  );
  const availableCategories = React.useMemo(() => {
    const names = (currentStore.categories || []).map(c => c.name).filter(Boolean);
    return names.length > 0 ? names : ['Groceries', 'Spices & Masala', 'Grains & Staples', 'Oils & Ghee', 'Personal Care & Health'];
  }, [currentStore.categories]);
  const availableUnits = React.useMemo(() => getAvailableBaseUnits(currentStore), [currentStore]);
  const availableTaxSlabs = React.useMemo(() => currentStore.taxSlabs || [], [currentStore.taxSlabs]);
  const availableVendors = React.useMemo(() => currentStore.vendors || [], [currentStore.vendors]);

  const prod = liveProducts[selectedIdx] || liveProducts[0] || {
    id: 'prod-new',
    code: '1',
    name: '',
    tamilName: '',
    mrp: 0,
    rate: 0,
    wholesaleRate: 0,
    unit: 'Nos',
    isDecimal: false,
    isWeighingMachine: false,
    taxSlabId: '',
    barcode: '',
    currentStock: 0
  };
  const initialAdminProd = currentStore.products.find(p => p.id === prod.id || p.code === prod.code);
  const initPrate = initialAdminProd?.purchasePrice ?? (prod.wholesaleRate || prod.rate);
  const initProfitPct = initPrate > 0 ? (((prod.rate - initPrate) / initPrate) * 100).toFixed(2) : '0.00';

  const [taxSlabId, setTaxSlabId] = useState<string>(prod.taxSlabId || availableTaxSlabs[0]?.id || '');
  const [purchaseTax, setPurchaseTax] = useState<string>(prod.taxSlabId || availableTaxSlabs[0]?.id || '');
  const [prodCode, setProdCode] = useState(prod.code);
  const [prodName, setProdName] = useState(() => formatUnifiedProductName(prod.name, prod.tamilName));
  const [category, setCategory] = useState(initialAdminProd?.category || availableCategories[0] || 'Groceries');
  const [unit, setUnit] = useState(prod.unit);
  const [openingStock, setOpeningStock] = useState(String(initialAdminProd?.centralStock ?? prod.currentStock));
  const [openingValue, setOpeningValue] = useState(((initialAdminProd?.centralStock ?? prod.currentStock) * initPrate).toFixed(2));
  const [purchaseRate, setPurchaseRate] = useState(initPrate.toFixed(4));
  const [mrp, setMrp] = useState(prod.mrp.toFixed(2));
  const [retailMargin, setRetailMargin] = useState(initProfitPct);
  const [rate, setRate] = useState(prod.rate.toFixed(2));
  const [wMargin, setWMargin] = useState('0');
  const [wRate, setWRate] = useState((prod.wholesaleRate || 0).toFixed(2));
  const [profitPct, setProfitPct] = useState(initProfitPct);
  const [discountPct, setDiscountPct] = useState('0.00');
  const [reorderLevel, setReorderLevel] = useState(String(initialAdminProd?.lowStockThreshold ?? 10));
  const [location, setLocation] = useState('HQ');

  const [isDec, setIsDec] = useState(prod.isDecimal);
  const [isRateAlter, setIsRateAlter] = useState(Boolean(initialAdminProd?.isRateAlter || prod.isRateAlter));
  const [isWm, setIsWm] = useState(prod.isWeighingMachine);
  const [freeText, setFreeText] = useState('');
  const [supplier, setSupplier] = useState(
    initialAdminProd?.supplier || prod.supplier || (availableVendors[0] ? `${availableVendors[0].name} - ${availableVendors[0].code}` : 'CASH - F1')
  );
  const [hsnCode, setHsnCode] = useState(prod.hsnCode || initialAdminProd?.hsnCode || '');

  const [newBarcode, setNewBarcode] = useState('');
  const [newPrate, setNewPrate] = useState('0.00');
  const [newMrp, setNewMrp] = useState('0.00');
  const [newRate, setNewRate] = useState('0.00');
  const [barcodeRows, setBarcodeRows] = useState<BarcodeBatch[]>(() =>
    initialAdminProd?.extraBarcodes && initialAdminProd.extraBarcodes.length > 0
      ? initialAdminProd.extraBarcodes
      : [
        {
          barcode: prod.barcode,
          prate: initPrate.toFixed(2),
          mrp: prod.mrp.toFixed(2),
          rate: prod.rate.toFixed(2)
        }
      ]
  );

  const recalcProfitFromRates = (pRateStr: string, rRateStr: string) => {
    const pVal = parseFloat(pRateStr) || 0;
    const rVal = parseFloat(rRateStr) || 0;
    const pct = pVal > 0 ? (((rVal - pVal) / pVal) * 100).toFixed(2) : '0.00';
    setProfitPct(pct);
    setRetailMargin(pct);
  };

  const loadProduct = useCallback((idx: number) => {
    const p = liveProducts[idx];
    if (!p) return;
    const st = loadAdminStore();
    const ap = st.products.find(x => x.id === p.id || x.code === p.code);
    const pCost = ap?.purchasePrice ?? (p.wholesaleRate || p.rate);
    const pPct = pCost > 0 ? (((p.rate - pCost) / pCost) * 100).toFixed(2) : '0.00';
    setSelectedIdx(idx);
    setProdCode(p.code);
    setProdName(formatUnifiedProductName(p.name, p.tamilName));
    if (ap?.category) setCategory(ap.category);
    setTaxSlabId(ap?.taxSlabId || p.taxSlabId || st.taxSlabs?.[0]?.id || '');
    setPurchaseTax(ap?.taxSlabId || p.taxSlabId || st.taxSlabs?.[0]?.id || '');
    setUnit(p.unit);
    const stockVal = ap?.centralStock ?? p.currentStock;
    setOpeningStock(String(stockVal));
    setOpeningValue((stockVal * pCost).toFixed(2));
    setPurchaseRate(pCost.toFixed(4));
    setMrp(p.mrp.toFixed(2));
    setRate(p.rate.toFixed(2));
    setWRate((p.wholesaleRate || 0).toFixed(2));
    setProfitPct(pPct);
    setRetailMargin(pPct);
    setReorderLevel(String(ap?.lowStockThreshold ?? 10));
    setHsnCode(ap?.hsnCode || p.hsnCode || '');
    setIsDec(ap?.isDecimal ?? p.isDecimal);
    setIsRateAlter(Boolean(ap?.isRateAlter ?? p.isRateAlter));
    setIsWm(ap?.isWeighingMachine ?? p.isWeighingMachine);
    setSupplier(ap?.supplier || p.supplier || (availableVendors[0] ? `${availableVendors[0].name} - ${availableVendors[0].code}` : 'CASH - F1'));
    setBarcodeRows(
      ap?.extraBarcodes && ap.extraBarcodes.length > 0
        ? ap.extraBarcodes
        : [
          {
            barcode: p.barcode,
            prate: pCost.toFixed(2),
            mrp: p.mrp.toFixed(2),
            rate: p.rate.toFixed(2)
          }
        ]
    );
  }, [liveProducts, availableVendors]);

  const handleNewProduct = useCallback(() => {
    setProdCode(String(10500 + liveProducts.length));
    setProdName('');
    setOpeningStock('0');
    setOpeningValue('0.00');
    setPurchaseRate('0.0000');
    setMrp('0.00');
    setRetailMargin('0.00');
    setRate('0.00');
    setWMargin('0');
    setWRate('0.00');
    setProfitPct('0.00');
    setDiscountPct('0.00');
    setReorderLevel('10');
    setLocation('HQ');
    setHsnCode('');
    setFreeText('');
    setIsDec(false);
    setIsRateAlter(false);
    setIsWm(false);
    setNewBarcode('');
    setNewPrate('0.00');
    setNewMrp('0.00');
    setNewRate('0.00');
    setBarcodeRows([]);
    setShowTamilPalette(false);
    setTab('details');
  }, [liveProducts.length]);

  const handleSaveProduct = useCallback(() => {
    if (!isAdmin) {
      void posAlert(
        isEnglish
          ? 'Only Administrator HQ can add or edit Master Products. Please ask Admin to update catalog items.'
          : 'முதன்மை பொருட்களை நிர்வாகி (Admin HQ) மட்டுமே சேர்க்க அல்லது திருத்த முடியும்.',
        { title: isEnglish ? 'Admin Only' : 'நிர்வாக அனுமதி தேவை', tone: 'warning' }
      );
      return;
    }
    if (!prodCode.trim() || !prodName.trim()) {
      void posAlert(isEnglish ? 'Please enter Product Code and Product Name.' : 'பொருள் குறியீடு மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Product Validation' : 'சரிபார்ப்பு', tone: 'warning' });
      return;
    }
    const store = loadAdminStore();
    const codeStr = prodCode.trim();
    const cleanUnifiedName = prodName.trim();
    const extractedTamil = extractTamilSegment(cleanUnifiedName);
    const existingIdx = store.products.findIndex(p => p.code.toLowerCase() === codeStr.toLowerCase());
    const primaryBarcode = barcodeRows[0]?.barcode || `89010000${codeStr}`;
    const rateNum = Number(rate) || 0;
    const mrpNum = Number(mrp) || rateNum;
    const prateNum = Number(purchaseRate) || Number((rateNum * 0.8).toFixed(2));
    const wrateNum = Number(wRate) || rateNum;
    const stockNum = Number(openingStock) || 0;
    const existing = existingIdx >= 0 ? store.products[existingIdx] : undefined;

    const subMasterCollision = store.products.find(
      p => p.id !== existing?.id && (p.variants || []).some(v => (v.code || '').toLowerCase() === codeStr.toLowerCase())
    );
    if (subMasterCollision) {
      void posAlert(
        isEnglish
          ? `Code #${codeStr} collides with a Sub-Master under "${subMasterCollision.name}". Please use a unique code.`
          : `குறியீடு #${codeStr} ஏற்கனவே பயன்பாட்டில் உள்ளது.`,
        { title: isEnglish ? 'Duplicate Code' : 'நகல் குறியீடு', tone: 'warning' }
      );
      return;
    }

    const baseUnitObj = (store.baseUnits || []).find(u => u.name.trim().toLowerCase() === unit.trim().toLowerCase());
    const productToSave = existing
      ? {
        ...existing,
        name: cleanUnifiedName,
        tamilName: extractedTamil || '',
        category,
        unit,
        baseUnitId: baseUnitObj?.id || existing.baseUnitId,
        purchasePrice: prateNum,
        mrp: mrpNum,
        rate: rateNum,
        wholesaleRate: wrateNum,
        barcode: primaryBarcode,
        taxSlabId: taxSlabId || existing.taxSlabId || '',
        lowStockThreshold: Number(reorderLevel) || existing.lowStockThreshold || 10,
        centralStock: stockNum,
        hsnCode: hsnCode.trim() || undefined,
        isDecimal: isDec,
        isRateAlter,
        isWeighingMachine: isWm,
        supplier,
        extraBarcodes: barcodeRows
      }
      : {
        id: `prod-${Date.now()}`,
        code: codeStr,
        name: cleanUnifiedName,
        tamilName: extractedTamil || '',
        category,
        unit,
        baseUnitId: baseUnitObj?.id,
        boxSize: 1,
        purchasePrice: prateNum,
        mrp: mrpNum,
        rate: rateNum,
        wholesaleRate: wrateNum,
        branchRate: rateNum,
        extraRates: [],
        currentStock: 0,
        lowStockThreshold: Number(reorderLevel) || 10,
        centralStock: stockNum,
        shopStocks: {},
        barcode: primaryBarcode,
        taxSlabId: taxSlabId || '',
        hsnCode: hsnCode.trim() || undefined,
        isDecimal: isDec,
        isRateAlter,
        isWeighingMachine: isWm,
        supplier,
        extraBarcodes: barcodeRows,
        lastSoldDaysAgo: 0
      };
    upsertProductInStore(productToSave);
    void posAlert(isEnglish ? 'Product saved & synced to cloud!' : 'பொருள் சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [prodCode, prodName, category, unit, purchaseRate, mrp, rate, wRate, openingStock, reorderLevel, taxSlabId, hsnCode, barcodeRows, isDec, isRateAlter, isWm, supplier, isEnglish]);

  const handleAddBarcodeRow = useCallback(() => {
    const codeVal = newBarcode.trim();
    if (!codeVal) return;
    setBarcodeRows(prev => [
      ...prev,
      {
        barcode: codeVal,
        prate: (parseFloat(newPrate) || 0).toFixed(2),
        mrp: (parseFloat(newMrp) || 0).toFixed(2),
        rate: (parseFloat(newRate) || 0).toFixed(2)
      }
    ]);
    setNewBarcode('');
    setNewPrate('0.00');
    setNewMrp('0.00');
    setNewRate('0.00');
  }, [newBarcode, newPrate, newMrp, newRate]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNewProduct(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSaveProduct(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        if (!isAdmin) {
          void posAlert(
            isEnglish
              ? 'Only Administrator HQ can delete Master Products.'
              : 'முதன்மை பொருட்களை நிர்வாகி (Admin HQ) மட்டுமே நீக்க முடியும்.',
            { title: isEnglish ? 'Admin Only' : 'நிர்வாக அனுமதி தேவை', tone: 'warning' }
          );
          return;
        }
        void posConfirm(isEnglish ? `Delete product ${prodCode}?` : `பொருள் ${prodCode} ஐ நீக்கவா?`, { title: isEnglish ? 'Delete Product' : 'பொருளை நீக்குக', danger: true }).then(ok => {
          if (ok) {
            deleteProductInStore(prodCode);
            handleNewProduct();
          }
        });
      }
      else if (e.key === 'F8') { e.preventDefault(); loadProduct(Math.max(0, selectedIdx - 1)); }
      else if (e.key === 'F7') { e.preventDefault(); loadProduct(Math.min(liveProducts.length - 1, selectedIdx + 1)); }
      else if (e.key === 'F2') {
        e.preventDefault();
        if (newBarcode.trim()) {
          handleAddBarcodeRow();
        } else {
          barcodeInputRef.current?.focus();
        }
      }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNewProduct, handleSaveProduct, loadProduct, handleAddBarcodeRow, selectedIdx, prodCode, newBarcode, isEnglish, onClose, liveProducts.length]);

  const filteredProducts = liveProducts.filter(p =>
    (!listFilterCode.trim() || p.code.toLowerCase().includes(listFilterCode.trim().toLowerCase())) &&
    (!listFilterName.trim() || p.name.toLowerCase().includes(listFilterName.trim().toLowerCase()))
  );

  return (
    <div className="win-child-window" style={{ position: 'relative' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'PRODUCT INFORMATION' : 'பொருள் விவரம்'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      {/* Unified In-App Tamil Keyboard Popover */}
      {showTamilPalette && (
        <div
          style={{
            position: 'absolute',
            left: 20,
            top: 84,
            zIndex: 550,
            width: 560,
            maxWidth: '94%'
          }}
        >
          <TamilKeyboardPopover
            value={prodName}
            onChange={setProdName}
            onClose={() => setShowTamilPalette(false)}
          />
        </div>
      )}

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '6px 10px', background: '#ECE9D8', overflow: 'hidden' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 28 }}>
            <span style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>
              {isEnglish ? 'PRODUCT INFORMATION' : 'பொருள் தகவல்'}
            </span>
            <span style={{ fontSize: 11, fontWeight: 'bold', color: '#800000' }}>F2-BARCODE</span>
          </div>

          <div className="action-buttons-box">
            <div className="action-btn" title="New Record (CTRL+N)" onClick={handleNewProduct}>
              <span style={{ fontSize: 13 }}>📄</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'New' : 'சேர்ப்பு'}</span>
            </div>
            <div className="action-btn" title="Save Record (CTRL+S)" onClick={handleSaveProduct} style={{ opacity: tab === 'list' ? 0.55 : 1 }}>
              <span style={{ fontSize: 13 }}>💾</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Save' : 'பதிவு'}</span>
            </div>
            <div
              className="action-btn"
              title="Delete Record (CTRL+X)"
              onClick={() => {
                void posConfirm(isEnglish ? `Delete product ${prodCode}?` : `பொருள் ${prodCode} ஐ நீக்கவா?`, { title: isEnglish ? 'Delete Product' : 'பொருளை நீக்குக', danger: true }).then(ok => {
                  if (ok) {
                    deleteProductInStore(prodCode);
                    handleNewProduct();
                  }
                });
              }}
            >
              <span style={{ fontSize: 13, color: '#B91C1C' }}>🗑</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Delete' : 'நீக்கு'}</span>
            </div>
            <div className="action-btn" title="Print" onClick={() => window.print()}>
              <span style={{ fontSize: 13 }}>🖨</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Print' : 'அச்சிடு'}</span>
            </div>
            <div className="action-btn" title="Close (ESC)" onClick={onClose}>
              <span style={{ fontSize: 13, color: '#DC2626' }}>▲</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Close' : 'முற்றும்'}</span>
            </div>
            <div className="action-btn" title="Tamil Letters Palette" onClick={() => setShowTamilPalette(prev => !prev)}>
              <span style={{ fontSize: 13 }}>🎨</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Letters' : 'எழுத்து'}</span>
            </div>
          </div>
        </div>

        <div className="win-tabs-container">
          <div
            className={`win-tab ${tab === 'details' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'details' ? 'normal' : 'bold' }}
            onClick={() => setTab('details')}
          >
            {isEnglish ? 'Product Details' : 'பொருள் விவரம்'}
          </div>
          <div
            className={`win-tab ${tab === 'list' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'list' ? 'normal' : 'bold' }}
            onClick={() => setTab('list')}
          >
            {isEnglish ? 'Product List' : 'பொருள் பட்டியல்'}
          </div>
        </div>

        {tab === 'details' ? (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: '6px 12px', background: '#ECE9D8', overflowY: 'auto' }}>
            {/* Nav arrows */}
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 4 }}>
              <div className="nav-btn-group">
                <div className="nav-btn-col"><button className="nav-btn" onClick={() => loadProduct(0)}>|&lt;</button></div>
                <div className="nav-btn-col"><button className="nav-btn" onClick={() => loadProduct(Math.max(0, selectedIdx - 1))}>&lt;&lt;</button><span className="nav-btn-subtext">F8</span></div>
                <div className="nav-btn-col"><button className="nav-btn" onClick={() => loadProduct(Math.min(liveProducts.length - 1, selectedIdx + 1))}>&gt;&gt;</button><span className="nav-btn-subtext">F7</span></div>
                <div className="nav-btn-col"><button className="nav-btn" onClick={() => loadProduct(liveProducts.length - 1)}>&gt;|</button></div>
              </div>
            </div>

            {/* Tax row */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20, marginBottom: 6, fontSize: 11 }}>
              <div>
                <div style={{ color: '#800000', fontWeight: 'bold', textAlign: 'center', marginBottom: 1 }}>
                  {isEnglish ? 'Sales Tax :' : 'விற்பனை வரி :'}
                </div>
                <select
                  className="win-input-classic"
                  style={{ width: '100%', fontWeight: 'bold' }}
                  value={taxSlabId}
                  onChange={e => setTaxSlabId(e.target.value)}
                >
                  {availableTaxSlabs.map(t => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <div style={{ color: '#800000', fontWeight: 'bold', textAlign: 'center', marginBottom: 1 }}>
                  {isEnglish ? 'Purchase Tax :' : 'கொள்முதல் வரி :'}
                </div>
                <select
                  className="win-input-classic"
                  style={{ width: '100%', fontWeight: 'bold' }}
                  value={purchaseTax}
                  onChange={e => setPurchaseTax(e.target.value)}
                >
                  {availableTaxSlabs.map(t => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* Main details 2-col (Image 4 layout) */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.15fr', gap: 10, fontSize: 11 }}>
              {/* Left Column: 14 fields matching Image 4 */}
              <div style={{ display: 'grid', gridTemplateColumns: '115px 1fr', alignItems: 'center', gap: '2.5px 6px' }}>
                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Product Code' : 'குறியீடு'}
                </label>
                <input type="text" className="win-input-classic" style={{ width: 140 }} value={prodCode} onChange={e => setProdCode(e.target.value)} />

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Product Name (EN/தமிழ்)' : 'பொருள் பெயர்'}
                </label>
                <div style={{ display: 'flex', gap: 4 }}>
                  <input
                    type="text"
                    className="win-input-classic"
                    style={{ flex: 1, fontWeight: 'bold', fontFamily: "'Noto Sans Tamil', var(--win-font)" }}
                    value={prodName}
                    onChange={e => setProdName(e.target.value)}
                  />
                  <button
                    type="button"
                    className="win-btn-classic"
                    style={{ height: 20, fontSize: 10, padding: '0 6px', fontWeight: 'bold', color: '#000080' }}
                    onClick={() => setShowTamilPalette(prev => !prev)}
                  >
                    ⌨ தமிழ்
                  </button>
                </div>

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Product Category' : 'பிரிவு'}
                </label>
                <select className="win-input-classic" style={{ fontWeight: 'bold' }} value={category} onChange={e => setCategory(e.target.value)}>
                  {Array.from(new Set([...availableCategories, ...(category ? [category] : [])])).map(c => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Product Unit' : 'அலகு'}
                </label>
                <select className="win-input-classic" style={{ width: 95, fontWeight: 'bold' }} value={unit} onChange={e => setUnit(e.target.value)}>
                  {Array.from(new Set([...availableUnits, ...(unit ? [unit] : [])])).map(u => (
                    <option key={u} value={u}>{u}</option>
                  ))}
                </select>

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'HQ Opening Stock' : 'தலைமை இருப்பு'}
                </label>
                <input
                  type="text"
                  className="win-input-classic"
                  style={{ width: 100, fontWeight: 'bold' }}
                  value={openingStock}
                  onChange={e => {
                    setOpeningStock(e.target.value);
                    setOpeningValue(((parseFloat(e.target.value) || 0) * (parseFloat(purchaseRate) || 0)).toFixed(2));
                  }}
                />

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Opening Value' : 'ஆரம்ப மதிப்பு'}
                </label>
                <input type="text" className="win-input-classic" style={{ width: 100, fontWeight: 'bold' }} value={openingValue} onChange={e => setOpeningValue(e.target.value)} />

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Purchase Rate' : 'கொள்முதல் விலை'}
                </label>
                <input
                  type="text"
                  className="win-input-classic"
                  style={{ width: 100, fontWeight: 'bold' }}
                  value={purchaseRate}
                  onChange={e => {
                    setPurchaseRate(e.target.value);
                    recalcProfitFromRates(e.target.value, rate);
                    setOpeningValue(((parseFloat(openingStock) || 0) * (parseFloat(e.target.value) || 0)).toFixed(2));
                  }}
                />

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>MRP</label>
                <input type="text" className="win-input-classic" style={{ width: 100, fontWeight: 'bold' }} value={mrp} onChange={e => setMrp(e.target.value)} />

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Retail Rate' : 'விற்பனை விலை'}
                </label>
                <div style={{ display: 'flex', gap: 3 }}>
                  <input type="text" className="win-input-classic" style={{ width: 46, fontWeight: 'bold' }} value={retailMargin} onChange={e => setRetailMargin(e.target.value)} />
                  <input
                    type="text"
                    className="win-input-classic"
                    style={{ width: 76, fontWeight: 'bold' }}
                    value={rate}
                    onChange={e => {
                      setRate(e.target.value);
                      recalcProfitFromRates(purchaseRate, e.target.value);
                    }}
                  />
                </div>

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'W Rate' : 'மொத்த விலை'}
                </label>
                <div style={{ display: 'flex', gap: 3 }}>
                  <input type="text" className="win-input-classic" style={{ width: 46, fontWeight: 'bold' }} value={wMargin} onChange={e => setWMargin(e.target.value)} />
                  <input type="text" className="win-input-classic" style={{ width: 76, fontWeight: 'bold' }} value={wRate} onChange={e => setWRate(e.target.value)} />
                </div>

                <label style={{ color: '#800000', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Profit % :' : 'லாபம் % :'}
                </label>
                <input type="text" className="win-input-classic" style={{ width: 100, fontWeight: 'bold' }} value={profitPct} onChange={e => setProfitPct(e.target.value)} />

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Discount Percent' : 'தள்ளுபடி %'}
                </label>
                <input type="text" className="win-input-classic" style={{ width: 100, fontWeight: 'bold' }} value={discountPct} onChange={e => setDiscountPct(e.target.value)} />

                <label style={{ color: '#000080', fontWeight: 'bold', textAlign: 'right' }}>
                  {isEnglish ? 'Reorder Level' : 'குறைந்த அளவு'}
                </label>
                <input type="text" className="win-input-classic" style={{ width: 100, fontWeight: 'bold' }} value={reorderLevel} onChange={e => setReorderLevel(e.target.value)} />

                <label style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'right' }}>LOCATION :</label>
                <input type="text" className="win-input-classic" style={{ width: 100, fontWeight: 'bold' }} value={location} onChange={e => setLocation(e.target.value)} />
              </div>

              {/* Right Column: Unified Tamil preview, flags, FREE, Supplier, HSN CODE, Barcode Entry + Subgrid */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <div style={{ padding: '4px 8px', background: '#F8FAFC', border: '1px solid #C0C0C0', fontSize: 11 }}>
                  <div style={{ color: '#800000', fontWeight: 'bold', marginBottom: 2 }}>
                    {isEnglish ? 'Unified Bilingual Preview (English / தமிழ்)' : 'தமிழ் & ஆங்கில பெயர்'}
                  </div>
                  <div style={{ fontFamily: "'Noto Sans Tamil', sans-serif", fontWeight: 'bold', color: '#000080', minHeight: 16 }}>
                    {prodName || (isEnglish ? '(Type English or click ⌨ தமிழ் above)' : '(பெயரை உள்ளிடவும்)')}
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'center', gap: 14, fontWeight: 'bold', marginTop: 4 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="checkbox" checked={isDec} onChange={e => setIsDec(e.target.checked)} /> DECIMAL
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="checkbox" checked={isRateAlter} onChange={e => setIsRateAlter(e.target.checked)} /> Rate Alter
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="checkbox" checked={isWm} onChange={e => setIsWm(e.target.checked)} /> WMACHINE
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '68px 1fr', alignItems: 'center', gap: '3px 6px', marginTop: 2 }}>
                  <label style={{ color: '#800000', fontWeight: 'bold', textAlign: 'right' }}>FREE:</label>
                  <input type="text" className="win-input-classic" value={freeText} onChange={e => setFreeText(e.target.value)} />

                  <label style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'right' }}>
                    {isEnglish ? 'Supplier :' : 'விநியோகஸ்தர் :'}
                  </label>
                  <select className="win-input-classic" style={{ fontWeight: 'bold' }} value={supplier} onChange={e => setSupplier(e.target.value)}>
                    <option value="CASH - F1">CASH - F1</option>
                    {availableVendors.map(v => (
                      <option key={v.id} value={`${v.name} - ${v.code}`}>{v.name} - {v.code}</option>
                    ))}
                  </select>

                  <label style={{ color: '#000000', fontWeight: 'bold', textAlign: 'right' }}>HSN CODE :</label>
                  <input type="text" className="win-input-classic" style={{ fontWeight: 'bold' }} value={hsnCode} onChange={e => setHsnCode(e.target.value)} />
                </div>

                {/* Barcode entry strip matching Image 1 */}
                <div style={{ border: '1px solid #C0C0C0', padding: '4px 6px', marginTop: 2, background: '#ECE9D8' }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1.7fr 1fr 1fr 1fr', gap: 4, fontSize: 10.5, fontWeight: 'bold', color: '#CC0000', marginBottom: 2 }}>
                    <span>BARCODE :</span>
                    <span>PRATE :</span>
                    <span>MRP :</span>
                    <span>RATE :</span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1.7fr 1fr 1fr 1fr', gap: 4 }}>
                    <input
                      ref={barcodeInputRef}
                      type="text"
                      className="win-input-classic"
                      value={newBarcode}
                      onChange={e => setNewBarcode(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') handleAddBarcodeRow(); }}
                    />
                    <input
                      type="text"
                      className="win-input-classic"
                      style={{ fontWeight: 'bold' }}
                      value={newPrate}
                      onChange={e => setNewPrate(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') handleAddBarcodeRow(); }}
                    />
                    <input
                      type="text"
                      className="win-input-classic"
                      style={{ fontWeight: 'bold' }}
                      value={newMrp}
                      onChange={e => setNewMrp(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') handleAddBarcodeRow(); }}
                    />
                    <input
                      type="text"
                      className="win-input-classic"
                      style={{ fontWeight: 'bold' }}
                      value={newRate}
                      onChange={e => setNewRate(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') handleAddBarcodeRow(); }}
                    />
                  </div>
                </div>

                {/* Multi-Barcode Subgrid matching Image 1 */}
                <div style={{ border: '1px inset #808080', background: '#808080', flex: 1, minHeight: 98, overflowY: 'auto' }}>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead>
                      <tr>
                        <th style={{ width: '42%' }}>BARCODE</th>
                        <th>PRATE</th>
                        <th>MRP</th>
                        <th>RATE</th>
                      </tr>
                    </thead>
                    <tbody>
                      {barcodeRows.map((row, rIdx) => (
                        <tr
                          key={`${row.barcode}-${rIdx}`}
                          title={isEnglish ? 'Double-click to remove row' : 'நீக்க இருமுறை கிளிக் செய்யவும்'}
                          onDoubleClick={() => setBarcodeRows(prev => prev.filter((_, idx) => idx !== rIdx))}
                          style={{ cursor: 'pointer' }}
                        >
                          <td><b>{row.barcode}</b></td>
                          <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{row.prate}</td>
                          <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{row.mrp}</td>
                          <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{row.rate}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 10, background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 11.5 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>{isEnglish ? 'Product code' : 'பொருள் எண்'}</label>
                <input type="text" className="win-input-classic" style={{ width: 120 }} value={listFilterCode} onChange={e => setListFilterCode(e.target.value)} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>{isEnglish ? 'Product Name' : 'பொருள் பெயர்'}</label>
                <input type="text" className="win-input-classic" style={{ width: 220 }} value={listFilterName} onChange={e => setListFilterName(e.target.value)} />
              </div>
            </div>
            <div style={{ flex: 1, border: '1px inset #808080', background: '#808080', overflowY: 'scroll' }}>
              <table className="vanigam-grid vanigam-grid-white" style={{ width: 'auto', minWidth: 530 }}>
                <thead>
                  <tr>
                    <th style={{ width: 72 }}>Code</th>
                    <th style={{ width: 250 }}>Product Name</th>
                    <th style={{ width: 95 }}>Sales Rate</th>
                    <th style={{ width: 105 }}>Opening Stock</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredProducts.map(p => {
                    const realIdx = liveProducts.findIndex(sp => sp.id === p.id);
                    return (
                      <tr key={p.id} onClick={() => { loadProduct(realIdx >= 0 ? realIdx : 0); setTab('details'); }} style={{ cursor: 'pointer' }}>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{p.code}</td>
                        <td style={{ fontWeight: 'bold' }}>{p.name}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{p.rate.toFixed(2)}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{p.currentStock}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 'bold' }}>
          CTRL+N - New Record ;CTRL+X-Delete Record; CTRL+S - Save Record ; ESC - Exit
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   3. CUSTOMER INFORMATION (Images 3 & 4 reference)
   ============================================================================ */
export const CustomerMasterScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [filterCode, setFilterCode] = useState('');
  const [filterName, setFilterName] = useState('');
  const [showCustTamilKb, setShowCustTamilKb] = useState(false);

  interface CustRec {
    code: string; name: string; tamilName: string;
    address1: string; address2: string; address3: string; area: string;
    tamilAddr1: string; tamilAddr2: string; tamilAddr3: string;
    pincode: string; phone1: string; phone2: string; phone3: string;
    faxNo: string; gstin: string; openingAmount: string;
    customerType: 'Debit' | 'Credit';
    maxCredit: string; creditDays: string; openingRewards: string;
    balance: number;
  }

  const makeRec = (c: ReturnType<typeof getSharedCustomersForPos>[0]): CustRec => {
    const adminC = loadAdminStore().customers.find(x => x.code.toUpperCase() === c.code.toUpperCase());
    const addrParts = (adminC?.address || '').split('|').map(s => s.trim());
    const taParts = (adminC?.tamilAddress || '').split('|').map(s => s.trim());
    return {
      code: c.code,
      name: c.name,
      tamilName: c.tamilName || '',
      address1: addrParts[0] || '',
      address2: addrParts[1] || '',
      address3: addrParts[2] || '',
      area: adminC?.area || 'Vadapalani',
      tamilAddr1: taParts[0] || '',
      tamilAddr2: taParts[1] || '',
      tamilAddr3: taParts[2] || '',
      pincode: adminC?.pincode || '',
      phone1: c.phone1,
      phone2: c.phone2 || '',
      phone3: '',
      faxNo: '',
      gstin: adminC?.gstin || '',
      openingAmount: c.balance.toFixed(2),
      customerType: adminC?.billingType || 'Debit',
      maxCredit: adminC?.creditLimit ? String(adminC.creditLimit) : '',
      creditDays: adminC?.creditDays ? String(adminC.creditDays) : '',
      openingRewards: String(c.points ?? 0),
      balance: c.balance
    };
  };

  const liveCusts = getSharedCustomersForPos();
  const [customerList, setCustomerList] = useState<CustRec[]>(() => liveCusts.map(makeRec));
  const [rec, setRec] = useState<CustRec>(() => makeRec(liveCusts[0] || { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 }));
  const setF = (k: keyof CustRec, v: string) => setRec(p => ({ ...p, [k]: v }));

  const refreshCustomers = useCallback(() => {
    setCustomerList(getSharedCustomersForPos().map(makeRec));
  }, []);

  useEffect(() => {
    window.addEventListener(STORE_SYNCED_EVENT, refreshCustomers);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refreshCustomers);
  }, [refreshCustomers]);

  const handleNew = useCallback(() => {
    setRec({
      code: '', name: '', tamilName: '', address1: '', address2: '', address3: '', area: 'Vadapalani',
      tamilAddr1: '', tamilAddr2: '', tamilAddr3: '',
      pincode: '', phone1: '', phone2: '', phone3: '', faxNo: '', gstin: '',
      openingAmount: '0.00', customerType: 'Debit', maxCredit: '', creditDays: '', openingRewards: '0', balance: 0
    });
    setTab('info');
  }, []);

  const handleSave = useCallback(() => {
    if (!rec.code.trim() || !rec.name.trim()) {
      void posAlert(isEnglish ? 'Enter Customer Code and Name.' : 'குறியீடு மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Customer Validation' : 'சரிபார்ப்பு', tone: 'warning' }); return;
    }
    const cleanCode = rec.code.trim().toUpperCase();
    const balNum = parseFloat(rec.openingAmount) || 0;
    const ptsNum = parseFloat(rec.openingRewards) || 0;
    setCustomerList(prev => {
      const idx = prev.findIndex(c => c.code.toUpperCase() === cleanCode);
      const nextRec = { ...rec, code: cleanCode, balance: balNum };
      if (idx >= 0) { const n = [...prev]; n[idx] = nextRec; return n; }
      return [...prev, nextRec];
    });
    const store = loadAdminStore();
    const existingCust = store.customers.find(c => c.code.toLowerCase() === cleanCode.toLowerCase());
    upsertCustomerInStore({
      ...(existingCust || {}),
      code: cleanCode,
      name: rec.name.trim(),
      tamilName: rec.tamilName.trim() || undefined,
      phone1: rec.phone1.trim(),
      phone2: rec.phone2.trim() || undefined,
      address: [rec.address1, rec.address2, rec.address3].map(s => s.trim()).filter(Boolean).join(' | ') || undefined,
      tamilAddress: [rec.tamilAddr1, rec.tamilAddr2, rec.tamilAddr3].map(s => s.trim()).filter(Boolean).join(' | ') || undefined,
      area: rec.area.trim() || undefined,
      pincode: rec.pincode.trim() || undefined,
      gstin: rec.gstin.trim().toUpperCase() || undefined,
      billingType: rec.customerType,
      creditLimit:
        rec.maxCredit.trim() === ''
          ? 0
          : Number.isFinite(parseFloat(rec.maxCredit))
            ? parseFloat(rec.maxCredit)
            : (existingCust?.creditLimit || 0),
      creditDays:
        rec.creditDays.trim() === ''
          ? 0
          : Number.isFinite(parseInt(rec.creditDays, 10))
            ? parseInt(rec.creditDays, 10)
            : (existingCust?.creditDays || 0),
      balance: balNum,
      points: ptsNum,
      customerType: existingCust?.customerType || 'Retail'
    });
    void posAlert(isEnglish ? 'Customer saved & synced to cloud!' : 'வாடிக்கையாளர் சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [rec, isEnglish]);

  const handleDelete = useCallback(async () => {
    const clean = rec.code.trim().toUpperCase();
    if (!clean) return;
    if (clean === 'F1') {
      void posAlert(isEnglish ? 'Default Walk-In (F1) customer cannot be deleted.' : 'முதன்மை F1 வாடிக்கையாளரை நீக்க முடியாது.', { title: isEnglish ? 'Protected Record' : 'பாதுகாக்கப்பட்டது', tone: 'warning' });
      return;
    }
    if (!(await posConfirm(isEnglish ? `Delete customer ${clean}?` : `${clean} நீக்கவா?`, { title: isEnglish ? 'Delete Customer' : 'வாடிக்கையாளர் நீக்கம்', danger: true }))) return;
    setCustomerList(prev => prev.filter(c => c.code.toUpperCase() !== clean));
    deleteCustomerInStore(clean);
    handleNew();
  }, [rec.code, isEnglish, handleNew]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); void handleDelete(); }
      else if (e.key === 'F1') { e.preventDefault(); handleNew(); }
      else if (e.key === 'F3') { e.preventDefault(); void handleDelete(); }
      else if (e.key === 'F5') { e.preventDefault(); refreshCustomers(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [handleNew, handleSave, handleDelete, refreshCustomers, onClose]);

  const filtered = customerList.filter(c =>
    (!filterCode.trim() || c.code.toLowerCase().includes(filterCode.toLowerCase())) &&
    (!filterName.trim() || c.name.toLowerCase().includes(filterName.toLowerCase()))
  );

  const lbl = (txt: string, color = '#000080') => (
    <label style={{ color, fontWeight: 'bold', textAlign: 'right' as const }}>{txt}</label>
  );

  return (
    <div className="win-child-window" style={{ width: 760, height: 560, margin: 'auto', position: 'relative' }}>
      <div className="win-child-titlebar">
        <span>CUSTOMER INFORMATION</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      {showCustTamilKb && (
        <div style={{ position: 'absolute', right: 14, top: 72, zIndex: 550, width: 520, maxWidth: '94%' }}>
          <TamilKeyboardPopover
            value={rec.tamilName}
            onChange={val => setF('tamilName', val)}
            onClose={() => setShowCustTamilKb(false)}
            title="Customer Tamil Name (தமிழ் பெயர்)"
          />
        </div>
      )}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '8px 10px', background: '#ECE9D8', overflow: 'hidden' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <div style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>CUSTOMER INFORMATION</div>
          <div className="action-buttons-box">
            <div className="action-btn" onClick={handleNew}><span style={{ fontSize: 13 }}>📄</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>New</span></div>
            <div className="action-btn" onClick={handleSave} style={{ opacity: tab === 'list' ? 0.55 : 1 }}><span style={{ fontSize: 13 }}>💾</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Save</span></div>
            <div className="action-btn" onClick={() => void handleDelete()} title="Delete Customer (CTRL+X)"><span style={{ fontSize: 13, color: '#B91C1C' }}>🗑</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Delete</span></div>
            <div className="action-btn" onClick={() => window.print()}><span style={{ fontSize: 13 }}>🖨</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Print</span></div>
            <div className="action-btn" onClick={() => setShowCustTamilKb(o => !o)} title="Tamil Keyboard"><span style={{ fontSize: 13 }}>🔤</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Letters</span></div>
            <div className="action-btn" onClick={onClose}><span style={{ fontSize: 13, color: '#B91C1C' }}>▲</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Close</span></div>
          </div>
        </div>
        {/* Tabs */}
        <div className="win-tabs-container">
          <div className={`win-tab ${tab === 'info' ? 'active' : ''}`} onClick={() => setTab('info')}>Information</div>
          <div className={`win-tab ${tab === 'list' ? 'active' : ''}`} onClick={() => setTab('list')}>List</div>
        </div>

        {tab === 'info' ? (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: '10px 14px', background: '#ECE9D8', overflowY: 'auto' }}>
            {/* Blue dashed box matching Image 3 */}
            <div style={{ border: '1.5px dashed #1D4ED8', borderRadius: 10, padding: '8px 12px', marginBottom: 10, display: 'grid', gridTemplateColumns: '100px 1.2fr 1fr', gap: '3px 6px', alignItems: 'center', fontSize: 11 }}>
              {/* Row 1: Customer Code + Tamil Details header */}
              {lbl('Customer Code')}
              <input type="text" className="win-input-classic" style={{ width: 135 }} value={rec.code} onChange={e => setF('code', e.target.value)} />
              <div style={{ textAlign: 'center', color: '#000080', fontWeight: 'bold' }}>Tamil Details</div>

              {/* Row 2: Customer Name + Tamil Name */}
              {lbl('Customer Name')}
              <input type="text" className="win-input-classic" style={{ fontWeight: 'bold' }} value={rec.name} onChange={e => setF('name', e.target.value)} />
              <input type="text" className="win-input-classic" style={{ fontFamily: "'Noto Sans Tamil', sans-serif" }} value={rec.tamilName} onChange={e => setF('tamilName', e.target.value)} />

              {/* Row 3: Address 1 + Tamil Addr 1 */}
              {lbl('Address')}
              <input type="text" className="win-input-classic" value={rec.address1} onChange={e => setF('address1', e.target.value)} />
              <input type="text" className="win-input-classic" style={{ fontFamily: "'Noto Sans Tamil', sans-serif" }} value={rec.tamilAddr1} onChange={e => setF('tamilAddr1', e.target.value)} />

              {/* Row 4: Address 2 + Tamil Addr 2 */}
              <span />
              <input type="text" className="win-input-classic" value={rec.address2} onChange={e => setF('address2', e.target.value)} />
              <input type="text" className="win-input-classic" style={{ fontFamily: "'Noto Sans Tamil', sans-serif" }} value={rec.tamilAddr2} onChange={e => setF('tamilAddr2', e.target.value)} />

              {/* Row 5: Address 3 + Tamil Addr 3 */}
              <span />
              <input type="text" className="win-input-classic" value={rec.address3} onChange={e => setF('address3', e.target.value)} />
              <input type="text" className="win-input-classic" style={{ fontFamily: "'Noto Sans Tamil', sans-serif" }} value={rec.tamilAddr3} onChange={e => setF('tamilAddr3', e.target.value)} />

              {/* Row 6: Area : (red) + dropdown + F1-New F3-Delete F5-Refresh */}
              {lbl('Area :', '#CC0000')}
              <select className="win-input-classic" value={rec.area} onChange={e => setF('area', e.target.value)}>
                <option>Vadapalani</option><option>Kodambakkam</option><option>T.Nagar</option><option>Mylapore</option><option>Other</option>
              </select>
              <div style={{ fontSize: 10.5, color: '#CC0000', fontWeight: 'bold', whiteSpace: 'nowrap', display: 'flex', gap: 6 }}>
                <span style={{ cursor: 'pointer', textDecoration: 'underline' }} onClick={handleNew}>F1-New</span>
                <span style={{ cursor: 'pointer', textDecoration: 'underline' }} onClick={() => void handleDelete()}>F3-Delete</span>
                <span style={{ cursor: 'pointer', textDecoration: 'underline' }} onClick={refreshCustomers}>F5-Refresh</span>
              </div>
            </div>

            {/* Fields below dashed box centered under column matching Image 3 */}
            <div style={{ paddingLeft: 76, display: 'grid', gridTemplateColumns: '115px 1fr', gap: '3px 6px', alignItems: 'center', fontSize: 11 }}>
              {lbl('Pincode')}
              <input type="text" className="win-input-classic" style={{ width: 155 }} value={rec.pincode} onChange={e => setF('pincode', e.target.value)} />
              {lbl('Phone No.')}
              <div style={{ display: 'flex', gap: 2 }}>
                <input type="text" className="win-input-classic" style={{ width: 105 }} value={rec.phone1} onChange={e => setF('phone1', e.target.value)} />
                <input type="text" className="win-input-classic" style={{ width: 105 }} value={rec.phone2} onChange={e => setF('phone2', e.target.value)} />
                <input type="text" className="win-input-classic" style={{ width: 105 }} value={rec.phone3} onChange={e => setF('phone3', e.target.value)} />
              </div>
              {lbl('Fax No.')}
              <input type="text" className="win-input-classic" style={{ width: 195 }} value={rec.faxNo} onChange={e => setF('faxNo', e.target.value)} />
              {lbl('GSTIN :')}
              <input type="text" className="win-input-classic" style={{ width: 195 }} value={rec.gstin} onChange={e => setF('gstin', e.target.value)} />
              {lbl('Opening Amount')}
              <input type="text" className="win-input-classic" style={{ width: 115, fontWeight: 'bold' }} value={rec.openingAmount} onChange={e => setF('openingAmount', e.target.value)} />
              {lbl('Customer Type')}
              <div style={{ display: 'flex', gap: 10, fontSize: 11, color: '#000080', fontWeight: 'bold' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                  <input type="radio" name="ctype_bb" checked={rec.customerType === 'Debit'} onChange={() => setF('customerType', 'Debit')} /> Debit
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                  <input type="radio" name="ctype_bb" checked={rec.customerType === 'Credit'} onChange={() => setF('customerType', 'Credit')} /> Credit
                </label>
              </div>
              {lbl('Maximum Credit :', '#CC0000')}
              <input type="text" className="win-input-classic" style={{ width: 115 }} value={rec.maxCredit} onChange={e => setF('maxCredit', e.target.value)} />
              {lbl('Credit Days :', '#CC0000')}
              <input type="text" className="win-input-classic" style={{ width: 115 }} value={rec.creditDays} onChange={e => setF('creditDays', e.target.value)} />
              {lbl('Opening Rewards :', '#CC0000')}
              <input type="text" className="win-input-classic" style={{ width: 115 }} value={rec.openingRewards} onChange={e => setF('openingRewards', e.target.value)} />
            </div>
          </div>
        ) : (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: '10px 14px', background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 18, fontSize: 11.5 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>Customer Code</label>
                <input type="text" className="win-input-classic" style={{ width: 115 }} value={filterCode} onChange={e => setFilterCode(e.target.value)} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>Customer Name</label>
                <input type="text" className="win-input-classic" style={{ width: 210 }} value={filterName} onChange={e => setFilterName(e.target.value)} />
              </div>
            </div>
            <div style={{ flex: 1, border: '1px inset #808080', background: '#808080', overflowY: 'auto' }}>
              <table className="vanigam-grid vanigam-grid-white" style={{ width: 'auto', minWidth: 590 }}>
                <thead>
                  <tr>
                    <th style={{ width: 55 }}>Code</th>
                    <th style={{ width: 185 }}>Name</th>
                    <th style={{ width: 195 }}>Address</th>
                    <th style={{ width: 80 }}>Credit</th>
                    <th style={{ width: 75 }}>Debit</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(c => (
                    <tr key={c.code} onClick={() => { setRec({ ...c }); setTab('info'); }} style={{ cursor: 'pointer' }}>
                      <td><b>{c.code}</b></td>
                      <td style={{ fontWeight: 'bold' }}>{c.name}</td>
                      <td style={{ fontWeight: 'bold' }}>{[c.address1, c.address2, c.address3].filter(Boolean).join(',')}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{c.balance < 0 ? Math.abs(c.balance).toFixed(2) : '0.00'}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{c.balance >= 0 && c.balance > 0 ? c.balance.toFixed(2) : '0.00'}</td>
                    </tr>
                  ))}
                  <tr style={{ background: '#ECE9D8', fontWeight: 'bold' }}>
                    <td></td>
                    <td>Total ({filtered.length})</td>
                    <td></td>
                    <td style={{ textAlign: 'right' }}>{filtered.reduce((s, c) => s + (c.balance < 0 ? Math.abs(c.balance) : 0), 0).toFixed(2)}</td>
                    <td style={{ textAlign: 'right' }}>{filtered.reduce((s, c) => s + (c.balance > 0 ? c.balance : 0), 0).toFixed(2)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        )}
        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 'bold' }}>
          CTRL+N - New Record ; CTRL+X- Delete Customer; CTRL+S - Save Record ; ESC - Exit
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   3b. SUPPLIER INFORMATION (Image 5 reference)
   ============================================================================ */
interface SupplierRecord {
  code: string; name: string;
  address1: string; address2: string; address3: string;
  pincode: string; phoneNo: string; phoneNo2: string; cellNo: string;
  faxNo: string; email: string; gstin: string; regNo2: string;
  openingAmount: string; supplierType: 'Credit' | 'Debit'; dueDays: string;
}

export const SupplierMasterScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [filterCode, setFilterCode] = useState('');
  const [filterName, setFilterName] = useState('');

  const blankRec = (): SupplierRecord => ({
    code: '', name: '', address1: '', address2: '', address3: '',
    pincode: '', phoneNo: '', phoneNo2: '', cellNo: '', faxNo: '', email: '',
    gstin: '', regNo2: '', openingAmount: '', supplierType: 'Credit', dueDays: ''
  });

  const [supplierList, setSupplierList] = useState<SupplierRecord[]>(() => {
    const vendors = loadAdminStore().vendors || [];
    if (vendors.length > 0) {
      return vendors.map(v => {
        const addrParts = (v.address || '').split('|').map(s => s.trim());
        return {
          ...blankRec(),
          code: v.code,
          name: v.name,
          address1: addrParts[0] || '',
          address2: addrParts[1] || '',
          address3: addrParts[2] || '',
          pincode: v.pincode || '',
          phoneNo: v.phone,
          email: v.email || '',
          gstin: v.gstin || '',
          supplierType: v.supplierType || 'Credit',
          dueDays: v.dueDays || '',
          openingAmount: v.balanceDue.toFixed(2)
        };
      });
    }
    return [blankRec()];
  });

  useEffect(() => {
    const refresh = () => {
      const vendors = loadAdminStore().vendors || [];
      setSupplierList(
        vendors.length > 0
          ? vendors.map(v => {
            const addrParts = (v.address || '').split('|').map(s => s.trim());
            return {
              ...blankRec(),
              code: v.code,
              name: v.name,
              address1: addrParts[0] || '',
              address2: addrParts[1] || '',
              address3: addrParts[2] || '',
              pincode: v.pincode || '',
              phoneNo: v.phone,
              email: v.email || '',
              gstin: v.gstin || '',
              supplierType: v.supplierType || 'Credit',
              dueDays: v.dueDays || '',
              openingAmount: v.balanceDue.toFixed(2)
            };
          })
          : [blankRec()]
      );
    };
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const [rec, setRec] = useState<SupplierRecord>(() => ({ ...supplierList[0] }));
  const setF = (k: keyof SupplierRecord, v: string) => setRec(p => ({ ...p, [k]: v }));

  const handleNew = useCallback(() => { setRec(blankRec()); setTab('info'); }, []);

  const handleSave = useCallback(() => {
    if (!rec.code.trim() || !rec.name.trim()) {
      void posAlert(isEnglish ? 'Enter Supplier Code and Name.' : 'குறியீடு மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Supplier Validation' : 'சரிபார்ப்பு', tone: 'warning' }); return;
    }
    const cleanCode = rec.code.trim().toUpperCase();
    setSupplierList(prev => {
      const idx = prev.findIndex(s => s.code.toUpperCase() === cleanCode);
      const nextRec = { ...rec, code: cleanCode };
      if (idx >= 0) { const n = [...prev]; n[idx] = nextRec; return n; }
      return [...prev, nextRec];
    });
    const existing = (loadAdminStore().vendors || []).find(v => v.code.toLowerCase() === cleanCode.toLowerCase());
    upsertVendorInStore({
      id: existing?.id || `ven-${cleanCode.toLowerCase()}-${Date.now()}`,
      code: cleanCode,
      name: rec.name.trim(),
      phone: rec.phoneNo.trim() || rec.cellNo.trim() || '',
      category: existing?.category || 'General',
      address: [rec.address1, rec.address2, rec.address3].map(s => s.trim()).filter(Boolean).join(' | ') || undefined,
      pincode: rec.pincode.trim() || undefined,
      email: rec.email.trim() || undefined,
      gstin: rec.gstin.trim().toUpperCase() || undefined,
      supplierType: rec.supplierType,
      dueDays: rec.dueDays.trim() || undefined,
      totalPurchased: existing?.totalPurchased || 0,
      totalPaid: existing?.totalPaid || 0,
      balanceDue: Number.isFinite(parseFloat(rec.openingAmount))
        ? Number(parseFloat(rec.openingAmount).toFixed(2))
        : existing?.balanceDue || 0
    });
    void posAlert(isEnglish ? 'Supplier saved & synced!' : 'விநியோகஸ்தர் சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [rec, isEnglish]);

  const handleDelete = useCallback(async () => {
    const clean = rec.code.trim();
    if (!clean) return;
    if (!(await posConfirm(isEnglish ? `Delete ${clean}?` : `${clean} நீக்கவா?`, { title: isEnglish ? 'Delete Supplier' : 'விநியோகஸ்தர் நீக்கம்', danger: true }))) return;
    setSupplierList(prev => prev.filter(s => s.code.toUpperCase() !== clean.toUpperCase()));
    deleteVendorInStore(clean);
    handleNew();
  }, [rec.code, isEnglish, handleNew]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); handleDelete(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [handleNew, handleSave, handleDelete, onClose]);

  const filtered = supplierList.filter(s =>
    (!filterCode.trim() || s.code.toLowerCase().includes(filterCode.toLowerCase())) &&
    (!filterName.trim() || s.name.toLowerCase().includes(filterName.toLowerCase()))
  );

  const lbl = (txt: string, color = '#000080') => (
    <label style={{ color, fontWeight: 'bold', textAlign: 'right' as const }}>{txt}</label>
  );

  return (
    <div className="win-child-window" style={{ width: 680, height: 520, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>SUPPLIER INFORMATION</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '8px 10px', background: '#ECE9D8', overflow: 'hidden' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <div style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>SUPPLIER INFORMATION</div>
          <div className="action-buttons-box">
            <div className="action-btn" onClick={handleNew}><span style={{ fontSize: 13 }}>📄</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>New</span></div>
            <div className="action-btn" onClick={handleSave} style={{ opacity: tab === 'list' ? 0.55 : 1 }}><span style={{ fontSize: 13 }}>💾</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Save</span></div>
            <div className="action-btn" onClick={() => void handleDelete()} title="Delete Supplier (CTRL+X)"><span style={{ fontSize: 13, color: '#B91C1C' }}>🗑</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Delete</span></div>
            <div className="action-btn" onClick={() => window.print()}><span style={{ fontSize: 13 }}>🖨</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Print</span></div>
            <div className="action-btn" onClick={onClose}><span style={{ fontSize: 13, color: '#B91C1C' }}>▲</span><span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>Close</span></div>
          </div>
        </div>
        {/* Tabs */}
        <div className="win-tabs-container">
          <div className={`win-tab ${tab === 'info' ? 'active' : ''}`} onClick={() => setTab('info')}>Supplier Information</div>
          <div className={`win-tab ${tab === 'list' ? 'active' : ''}`} onClick={() => setTab('list')}>Supplier List</div>
        </div>

        {tab === 'info' ? (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: '10px 16px', background: '#ECE9D8', overflowY: 'auto' }}>
            <div style={{ border: '1px solid #A0A0A0', padding: '12px 24px', background: '#ECE9D8' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '115px 1fr', gap: '3px 8px', alignItems: 'center', fontSize: 11 }}>
                {lbl('Supplier Code')}
                <input type="text" className="win-input-classic" style={{ width: 130 }} value={rec.code} onChange={e => setF('code', e.target.value)} />
                {lbl('Supplier Name')}
                <input type="text" className="win-input-classic" style={{ width: 270, fontWeight: 'bold' }} value={rec.name} onChange={e => setF('name', e.target.value)} />
                {lbl('Address')}
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.address1} onChange={e => setF('address1', e.target.value)} />
                <span />
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.address2} onChange={e => setF('address2', e.target.value)} />
                <span />
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.address3} onChange={e => setF('address3', e.target.value)} />
                {lbl('Pincode')}
                <input type="text" className="win-input-classic" style={{ width: 130 }} value={rec.pincode} onChange={e => setF('pincode', e.target.value)} />
                {lbl('Phone No.')}
                <div style={{ display: 'flex', gap: 4 }}>
                  <input type="text" className="win-input-classic" style={{ width: 133 }} value={rec.phoneNo} onChange={e => setF('phoneNo', e.target.value)} />
                  <input type="text" className="win-input-classic" style={{ width: 133 }} value={rec.phoneNo2} onChange={e => setF('phoneNo2', e.target.value)} />
                </div>
                {lbl('Cell No.')}
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.cellNo} onChange={e => setF('cellNo', e.target.value)} />
                {lbl('Fax No.')}
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.faxNo} onChange={e => setF('faxNo', e.target.value)} />
                {lbl('E-Mail')}
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.email} onChange={e => setF('email', e.target.value)} />
                {lbl('GSTIN:')}
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.gstin} onChange={e => setF('gstin', e.target.value)} />
                {lbl('Reg.No2')}
                <input type="text" className="win-input-classic" style={{ width: 270 }} value={rec.regNo2} onChange={e => setF('regNo2', e.target.value)} />
                {lbl('Opening Amount')}
                <input type="text" className="win-input-classic" style={{ width: 125 }} value={rec.openingAmount} onChange={e => setF('openingAmount', e.target.value)} />
                {lbl('Supplier Type')}
                <div style={{ display: 'flex', gap: 12, fontSize: 11, color: '#000080', fontWeight: 'bold' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="radio" name="stype_bb" checked={rec.supplierType === 'Credit'} onChange={() => setF('supplierType', 'Credit')} /> Credit
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="radio" name="stype_bb" checked={rec.supplierType === 'Debit'} onChange={() => setF('supplierType', 'Debit')} /> Debit
                  </label>
                </div>
                {lbl('Due Days')}
                <input type="text" className="win-input-classic" style={{ width: 125 }} value={rec.dueDays} onChange={e => setF('dueDays', e.target.value)} />
              </div>
            </div>
          </div>
        ) : (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 8, background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 6, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 11.5 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>Supplier Code</label>
                <input type="text" className="win-input-classic" style={{ width: 110 }} value={filterCode} onChange={e => setFilterCode(e.target.value)} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>Supplier Name</label>
                <input type="text" className="win-input-classic" style={{ width: 200 }} value={filterName} onChange={e => setFilterName(e.target.value)} />
              </div>
            </div>
            <div style={{ flex: 1, border: '1px inset #808080', background: '#808080', overflowY: 'auto' }}>
              <table className="vanigam-grid vanigam-grid-white" style={{ width: 'auto', minWidth: 610 }}>
                <thead>
                  <tr>
                    <th style={{ width: 60 }}>Code</th>
                    <th style={{ width: 185 }}>Name</th>
                    <th style={{ width: 205 }}>Address</th>
                    <th style={{ width: 85, textAlign: 'right' }}>Credit</th>
                    <th style={{ width: 80, textAlign: 'right' }}>Debit</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(s => {
                    const amt = parseFloat(s.openingAmount || '0') || 0;
                    const isCredit = s.supplierType !== 'Debit' && amt >= 0;
                    return (
                      <tr key={s.code} onClick={() => { setRec({ ...s }); setTab('info'); }} style={{ cursor: 'pointer' }}>
                        <td><b>{s.code}</b></td>
                        <td style={{ fontWeight: 'bold' }}>{s.name}</td>
                        <td>{[s.address1, s.address2, s.address3].filter(Boolean).join(', ')}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{isCredit ? amt.toFixed(2) : '0.00'}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{!isCredit ? Math.abs(amt).toFixed(2) : '0.00'}</td>
                      </tr>
                    );
                  })}
                  <tr style={{ background: '#ECE9D8', fontWeight: 'bold' }}>
                    <td></td>
                    <td>Total ({filtered.length})</td>
                    <td></td>
                    <td style={{ textAlign: 'right' }}>
                      {filtered.reduce((sum, s) => {
                        const a = parseFloat(s.openingAmount || '0') || 0;
                        return sum + (s.supplierType !== 'Debit' && a >= 0 ? a : 0);
                      }, 0).toFixed(2)}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {filtered.reduce((sum, s) => {
                        const a = parseFloat(s.openingAmount || '0') || 0;
                        return sum + (s.supplierType === 'Debit' || a < 0 ? Math.abs(a) : 0);
                      }, 0).toFixed(2)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        )}
        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 'bold' }}>
          CTRL+N - New Record ; CTRL+X -  Delete Supplier; CTRL+S - Save Record ; ESC - Exit
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   4. DENOMINATIONS (Slide 7 / image10.jpeg)
   Matches reference: small floating dialog, COUNT field yellow, denomination
   rows (2000,500,100,50,20,5,Coins), Save / Exit / Paid In/Outs buttons
   ============================================================================ */
interface DenomScreenProps extends MasterScreenProps {
  onOpenPaidInOut?: () => void;
}
export const DenominationScreen: React.FC<DenomScreenProps> = ({
  onClose,
  isEnglish,
  onOpenPaidInOut,
  shopId,
  cashierUsername
}) => {
  const DENOMS = [2000, 500, 100, 50, 20, 10, 5] as const;
  const [counts, setCounts] = useState<Record<number, number>>({
    2000: 1,
    500: 2,
    100: 20,
    50: 110,
    20: 0,
    10: 50,
    5: 0
  });
  const [coins, setCoins] = useState<string>('0.00');
  const [countVal, setCountVal] = useState<string>('2');

  const total =
    DENOMS.reduce((sum, d) => sum + d * (counts[d] || 0), 0) +
    (parseFloat(coins) || 0);

  const today = localTodayStr();
  const shiftSummary = React.useMemo(() => {
    const st = loadAdminStore();
    const rec = computeDayEndCashReconciliation(st, today, shopId || 'all');
    const variance = Number((total - rec.expectedNetCash).toFixed(2));
    return {
      cashSales: rec.todayCashSales,
      upiSales: rec.todayUpiSales,
      cardSales: rec.todayCardSales,
      expenses: rec.todayExpenses,
      returns: rec.todayCashRefunds,
      openingBalance: rec.openingBalance,
      cashUdhaarCollections: rec.todayCashUdhaarCollections,
      paidIn: rec.todayPaidIn,
      paidOut: rec.todayPaidOut,
      expectedCash: rec.expectedNetCash,
      variance,
      billCount: rec.todayBillCount
    };
  }, [today, total, shopId]);

  const handleSave = useCallback(() => {
    recordPosDenominationToStore({
      cashier: cashierUsername || 'SHOP1',
      shopId,
      notesTotal: total,
      paidIn: 0,
      paidOut: 0,
      closingNet: total,
      note: `POS Shift Z-Report (Expected ₹${shiftSummary.expectedCash.toFixed(2)}, Variance ${shiftSummary.variance >= 0 ? '+' : ''}₹${shiftSummary.variance.toFixed(2)})`
    });
    void posAlert(
      isEnglish
        ? `Shift Cash Tally Saved!\nCounted: ₹${total.toFixed(2)} | Expected: ₹${shiftSummary.expectedCash.toFixed(2)} | Variance: ${shiftSummary.variance >= 0 ? '+' : ''}₹${shiftSummary.variance.toFixed(2)}`
        : 'பண மதிப்பு & ஷிப்ட் கணக்கு சேமிக்கப்பட்டது!',
      { title: isEnglish ? 'Shift Z-Report Saved' : 'சேமிக்கப்பட்டது', tone: 'success' }
    );
  }, [isEnglish, total, shiftSummary, cashierUsername, shopId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const denomRow = (denom: number, value: number, onChange: (v: number) => void) => (
    <div
      key={denom}
      style={{
        display: 'grid',
        gridTemplateColumns: '64px 54px 14px 104px',
        alignItems: 'center',
        gap: 4,
        marginBottom: 4
      }}
    >
      <span style={{ textAlign: 'right', fontWeight: 'bold', color: '#CC0000', fontSize: 12 }}>
        {denom} &nbsp;x
      </span>
      <input
        type="number"
        className="win-input-classic"
        style={{ textAlign: 'left', fontWeight: 'bold', fontSize: 12, width: '100%' }}
        min={0}
        value={value}
        onChange={e => onChange(Math.max(0, parseInt(e.target.value) || 0))}
      />
      <span style={{ textAlign: 'center', fontWeight: 'bold', color: '#CC0000', fontSize: 12 }}>=</span>
      <input
        type="text"
        className="win-input-classic"
        style={{ textAlign: 'left', fontWeight: 'bold', fontSize: 12, width: '100%' }}
        readOnly
        value={(denom * value).toFixed(2)}
      />
    </div>
  );

  return (
    <div
      className="win-child-window"
      style={{
        width: 490,
        height: 'auto',
        margin: 'auto',
        display: 'flex',
        flexDirection: 'column'
      }}
    >
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'Denominations & Shift Z-Report' : 'பண மதிப்பு & ஷிப்ட் அறிக்கை'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      <div style={{ display: 'flex', flex: 1, padding: '12px 12px 14px 16px', background: '#FFFFFF', gap: 10 }}>
        {/* Left: COUNT + 7 denomination rows + Coins + Total */}
        <div style={{ flex: 1 }}>
          {/* COUNT row */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, paddingLeft: 66 }}>
            <b style={{ color: '#000000', fontSize: 12 }}>COUNT :</b>
            <input
              type="text"
              className="win-input-barcode-yellow"
              style={{ width: 104, fontSize: 12, fontWeight: 'bold', backgroundColor: '#FFFFC0' }}
              value={countVal}
              onChange={e => setCountVal(e.target.value)}
            />
          </div>

          {/* 2000, 500, 100, 50, 20, 10, 5 */}
          {DENOMS.map(d =>
            denomRow(d, counts[d] || 0, v => setCounts(p => ({ ...p, [d]: v })))
          )}

          {/* Coins row */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '64px 54px 14px 104px',
              alignItems: 'center',
              gap: 4,
              marginTop: 6,
              marginBottom: 8
            }}
          >
            <span style={{ gridColumn: '1 / 4', textAlign: 'right', fontSize: 12, fontWeight: 'bold', color: '#CC0000', paddingRight: 4 }}>
              Coins -
            </span>
            <input
              type="text"
              className="win-input-classic"
              style={{ textAlign: 'left', fontWeight: 'bold', fontSize: 12, width: '100%' }}
              value={coins}
              onChange={e => setCoins(e.target.value)}
            />
          </div>

          {/* Total row */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '64px 54px 14px 104px',
              alignItems: 'center',
              gap: 4,
              marginTop: 4
            }}
          >
            <span
              style={{
                gridColumn: '1 / 4',
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: 12.5,
                color: '#CC0000',
                paddingRight: 4
              }}
            >
              Total :
            </span>
            <input
              type="text"
              className="win-input-classic"
              style={{
                textAlign: 'left',
                fontWeight: 'bold',
                fontSize: 12,
                color: '#000000',
                width: '100%'
              }}
              readOnly
              value={total.toFixed(2)}
            />
          </div>
        </div>

        {/* Right: Save / Exit / Paid In/Outs buttons */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            paddingTop: 34,
            width: 82
          }}
        >
          <button
            className="win-btn-classic"
            style={{ height: 32, fontWeight: 'bold', width: '100%', background: '#FAD4D4', fontSize: 12 }}
            onClick={handleSave}
          >
            Save
          </button>
          <button
            className="win-btn-classic"
            style={{ height: 32, fontWeight: 'bold', width: '100%', background: '#FAD4D4', fontSize: 12 }}
            onClick={onClose}
          >
            Exit
          </button>
          <button
            className="win-btn-classic"
            style={{ height: 42, fontWeight: 'bold', width: '100%', background: '#FAD4D4', fontSize: 11.5, whiteSpace: 'normal', lineHeight: 1.25 }}
            onClick={() => {
              if (onOpenPaidInOut) {
                onOpenPaidInOut();
              }
            }}
          >
            Paid<br />In/Outs
          </button>
          <button
            className="win-btn-classic"
            style={{ height: 32, fontWeight: 'bold', width: '100%', background: '#DBEAFE', fontSize: 11.5 }}
            onClick={() => window.print()}
          >
            Print Z
          </button>
        </div>
      </div>

      {/* Live Shift Z-Report Reconciliation Summary */}
      <div style={{ background: '#F8FAFC', borderTop: '1px solid #94A3B8', padding: '8px 14px', fontSize: 11.5, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '4px 12px' }}>
        <div><b>Today Bills:</b> {shiftSummary.billCount}</div>
        <div><b>Cash Sales:</b> ₹{shiftSummary.cashSales.toFixed(2)}</div>
        <div><b>UPI / Card:</b> ₹{(shiftSummary.upiSales + shiftSummary.cardSales).toFixed(2)}</div>
        <div><b>Exp &amp; Returns:</b> ₹{(shiftSummary.expenses + shiftSummary.returns).toFixed(2)}</div>
        <div><b>Expected Cash:</b> ₹{shiftSummary.expectedCash.toFixed(2)}</div>
        <div style={{ fontWeight: 'bold', color: shiftSummary.variance === 0 ? '#15803D' : shiftSummary.variance > 0 ? '#0369A1' : '#B91C1C' }}>
          Variance: {shiftSummary.variance === 0 ? 'Balanced ₹0.00' : `${shiftSummary.variance > 0 ? '+' : ''}₹${shiftSummary.variance.toFixed(2)}`}
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   4b. PAID IN / PAID OUT (Slide 8 / image11.jpeg)
   ============================================================================ */
interface PaidInOutRecord {
  code: string;
  date: string;
  partyName: string;
  amount: string;
  type: 'PAID OUT' | 'PAID IN';
  info: string;
}

const today = () => {
  const d = new Date();
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
};

export const PaidInOutScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish, shopId }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');

  const hydrateRecordsFromStore = (): PaidInOutRecord[] => {
    const st = loadAdminStore();
    const out: PaidInOutRecord[] = [];
    for (const e of st.expenses || []) {
      if (shopId && e.shopId !== shopId) continue;
      if (e.id.startsWith('exp-pio-') || e.category === 'Paid Out') {
        const m = e.title.match(/^Paid Out \(([^)]+)\):\s*(.*?)(?:\s+-\s+(.*))?$/);
        const code = e.id.startsWith('exp-pio-') ? e.id.replace('exp-pio-', '') : m?.[1] || e.id;
        out.push({
          code,
          date: e.date.includes('-') ? e.date.split('-').reverse().join('/') : e.date,
          partyName: m?.[2] || e.title,
          amount: Number(e.amount || 0).toFixed(2),
          type: 'PAID OUT',
          info: m?.[3] || ''
        });
      }
    }
    for (const v of st.vouchers || []) {
      if (shopId && v.shopId !== shopId) continue;
      if (v.id.startsWith('vch-pio-')) {
        const code = v.id.replace('vch-pio-', '');
        out.push({
          code,
          date: v.date.includes('-') ? v.date.split('-').reverse().join('/') : v.date,
          partyName: v.creditLedger,
          amount: Number(v.amount || 0).toFixed(2),
          type: 'PAID IN',
          info: v.note || ''
        });
      }
    }
    return out.length > 0
      ? out
      : [{ code: 'S1', date: today(), partyName: '', amount: '0.00', type: 'PAID OUT', info: '' }];
  };

  const [records, setRecords] = useState<PaidInOutRecord[]>(hydrateRecordsFromStore);
  const [current, setCurrent] = useState<PaidInOutRecord>(() => ({ ...hydrateRecordsFromStore()[0] }));

  useEffect(() => {
    const sync = () => setRecords(hydrateRecordsFromStore());
    window.addEventListener(STORE_SYNCED_EVENT, sync);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, sync);
  }, []);

  const handleNew = useCallback(() => {
    const nextCode = `S${records.length + 1}`;
    const rec: PaidInOutRecord = {
      code: nextCode,
      date: today(),
      partyName: '',
      amount: '0.00',
      type: 'PAID OUT',
      info: ''
    };
    setCurrent(rec);
    setTab('info');
  }, [records.length]);

  const handleSave = useCallback(() => {
    if (!current.partyName.trim()) {
      void posAlert(isEnglish ? 'Please enter Party Name.' : 'தரப்பு பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Validation' : 'சரிபார்ப்பு', tone: 'warning' });
      return;
    }
    const cleanCode = current.code.trim().toUpperCase() || `S${records.length + 1}`;
    const savedRec: PaidInOutRecord = { ...current, code: cleanCode };
    setRecords(prev => {
      const idx = prev.findIndex(r => r.code.toUpperCase() === cleanCode);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = savedRec;
        return next;
      }
      return [...prev, savedRec];
    });
    const amt = parseFloat(current.amount) || 0;
    upsertPaidInOutRecordToStore({
      code: cleanCode,
      date: current.date,
      partyName: current.partyName,
      amount: amt,
      type: current.type,
      info: current.info,
      shopId
    });
    setCurrent(savedRec);
    void posAlert(isEnglish ? 'Saved & synced to Admin Ledger!' : 'சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [current, records.length, isEnglish, shopId]);

  const handleDelete = useCallback(async () => {
    if (!current.code) return;
    if (!(await posConfirm(isEnglish ? `Delete record ${current.code}?` : `${current.code} நீக்கவா?`, { title: isEnglish ? 'Delete Record' : 'பதிவு நீக்கம்', danger: true }))) return;
    deletePaidInOutRecordFromStore(current.code);
    setRecords(prev => prev.filter(r => r.code.toUpperCase() !== current.code.trim().toUpperCase()));
    handleNew();
  }, [current, isEnglish, handleNew]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); handleDelete(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNew, handleSave, handleDelete, onClose]);

  return (
    <div className="win-child-window" style={{ width: 560, height: 360, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'PAID IN - PAID OUT' : 'வரவு - செலவு'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '8px 12px', background: '#ECE9D8' }}>
        {/* Header: Title + New/Save/Delete buttons */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <span style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>
            {isEnglish ? 'PAID IN - PAID OUT' : 'வரவு - செலவு'}
          </span>
          <div className="action-buttons-box">
            <div className="action-btn" title="New (Ctrl+N)" onClick={handleNew}>
              <span style={{ fontSize: 13 }}>📄</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>
                {isEnglish ? 'New' : 'சேர்ப்பு'}
              </span>
            </div>
            <div className="action-btn" title="Save (Ctrl+S)" onClick={handleSave}>
              <span style={{ fontSize: 13 }}>💾</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>
                {isEnglish ? 'Save' : 'பதிவு'}
              </span>
            </div>
            <div className="action-btn" title="Delete (Ctrl+X)" onClick={handleDelete}>
              <span style={{ fontSize: 13, color: '#DC2626' }}>▲</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>
                {isEnglish ? 'Delete' : 'நீக்கு'}
              </span>
            </div>
          </div>
        </div>

        {/* Classic Tabs: Information | List */}
        <div className="win-tabs-container">
          <div
            className={`win-tab ${tab === 'info' ? 'active' : ''}`}
            style={{ color: '#800000', flex: 1, textAlign: 'center' }}
            onClick={() => setTab('info')}
          >
            {isEnglish ? 'Information' : 'விவரம்'}
          </div>
          <div
            className={`win-tab ${tab === 'list' ? 'active' : ''}`}
            style={{ color: '#800000', flex: 1, textAlign: 'center' }}
            onClick={() => setTab('list')}
          >
            {isEnglish ? 'List' : 'பட்டியல்'}
          </div>
        </div>

        {/* Tab content */}
        <div
          style={{
            flex: 1,
            border: '1px solid #808080',
            borderTop: 'none',
            padding: '12px 18px',
            background: '#ECE9D8',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden'
          }}
        >
          {tab === 'info' ? (
            <div style={{ width: '100%', border: '1px solid #A0A0A0', padding: '14px 20px', background: '#ECE9D8' }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '95px 1fr',
                  gap: '6px 8px',
                  alignItems: 'center',
                  fontSize: 12
                }}
              >
                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Code :</label>
                <input
                  className="win-input-classic"
                  style={{ width: 110 }}
                  value={current.code}
                  onChange={e => setCurrent(p => ({ ...p, code: e.target.value }))}
                />

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Date :</label>
                <input
                  className="win-input-classic"
                  style={{ width: 110 }}
                  value={current.date}
                  onChange={e => setCurrent(p => ({ ...p, date: e.target.value }))}
                />

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Party Name :</label>
                <input
                  className="win-input-classic"
                  style={{ fontWeight: 'bold' }}
                  value={current.partyName}
                  onChange={e => setCurrent(p => ({ ...p, partyName: e.target.value }))}
                />

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Amount :</label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <input
                    className="win-input-classic"
                    style={{ width: 110, textAlign: 'left', fontWeight: 'bold' }}
                    value={current.amount}
                    onChange={e => setCurrent(p => ({ ...p, amount: e.target.value }))}
                  />
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11.5, fontWeight: 'bold' }}>
                    <input
                      type="radio"
                      name="paidtype"
                      checked={current.type === 'PAID OUT'}
                      onChange={() => setCurrent(p => ({ ...p, type: 'PAID OUT' }))}
                    />
                    PAID OUT
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11.5, fontWeight: 'bold' }}>
                    <input
                      type="radio"
                      name="paidtype"
                      checked={current.type === 'PAID IN'}
                      onChange={() => setCurrent(p => ({ ...p, type: 'PAID IN' }))}
                    />
                    PAID IN
                  </label>
                </div>

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right', alignSelf: 'start', paddingTop: 3 }}>Info:</label>
                <textarea
                  className="win-input-classic"
                  rows={2}
                  style={{ height: 42, resize: 'none' }}
                  value={current.info}
                  onChange={e => setCurrent(p => ({ ...p, info: e.target.value }))}
                />
              </div>
            </div>
          ) : (
            <div style={{ width: '100%', height: '100%', background: '#FFFFFF', border: '1px inset #808080', overflowY: 'auto' }}>
              <table className="vanigam-grid">
                <thead>
                  <tr>
                    <th style={{ width: 55 }}>Code</th>
                    <th style={{ width: 90 }}>Date</th>
                    <th>Party Name</th>
                    <th style={{ width: 80, textAlign: 'right' }}>Amount</th>
                    <th style={{ width: 72 }}>Type</th>
                  </tr>
                </thead>
                <tbody>
                  {records.map(r => (
                    <tr
                      key={r.code}
                      style={{ cursor: 'pointer' }}
                      onClick={() => { setCurrent({ ...r }); setTab('info'); }}
                    >
                      <td><b>{r.code}</b></td>
                      <td>{r.date}</td>
                      <td>{r.partyName}</td>
                      <td style={{ textAlign: 'right' }}>{r.amount}</td>
                      <td>{r.type}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Bottom shortcut legend */}
        <div style={{ marginTop: 5, fontSize: 11, fontWeight: 'bold', color: '#6B21A8' }}>
          Ctrl + N - New Record &nbsp;&nbsp; Ctrl + S - Save Record &nbsp;&nbsp; Ctrl + X - Delete Record
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   5. DAY-END CASH REPORT RECEIPT (Slide 9)
   ============================================================================ */
export const DayEndReportScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish, shopId }) => {
  const store = loadAdminStore();
  const today = localTodayStr(0);
  const inShop = (sid?: string) => !shopId || sid === shopId;
  const activeShop = (shopId ? store.shops.find(s => s.id === shopId) : undefined) || store.shops[0];
  const todayBills = store.bills.filter(b => b.status !== 'Cancelled' && b.date === today && inShop(b.shopId));
  const creditBills = todayBills.filter(b => b.paymentMode === 'CREDIT' || b.pendingAmount > 0);
  const cardBills = todayBills.filter(b => b.paymentMode === 'CARD' || getBillOriginalPaymentAttribution(b).card > 0);
  const dayEnd = computeDayEndCashReconciliation(store, today, shopId || 'all');
  const cashSales = dayEnd.todayCashSales;
  const upiSales = dayEnd.todayUpiSales;
  const cardSales = dayEnd.todayCardSales;
  const creditSales = dayEnd.todayCreditOriginated;
  const totalSales = dayEnd.todayTotalSales;
  const cashReturns = dayEnd.todayCashRefunds;
  const todayExpenses = dayEnd.todayExpenses;
  const latestTally = dayEnd.todayTally;
  const cashOnHand = latestTally?.closingNet ?? 0;
  const expectedNetCash = dayEnd.expectedNetCash;
  const variance = cashOnHand - expectedNetCash;

  return (
    <div className="win-child-window" style={{ width: 410, height: '90%', margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'DAY END CASH REPORT' : 'நாள் இறுதி பண அறிக்கை'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', background: '#FFF', margin: 8, padding: 12, border: '1px solid #808080', fontFamily: "'Courier New', monospace", fontSize: 11.5, lineHeight: 1.35 }}>
        <div style={{ fontWeight: 'bold', fontSize: 14 }}>DAYEND Z-REPORT · {activeShop?.code || 'ALL'}</div>
        <div style={{ fontWeight: 'bold' }}>{activeShop?.name || store.company?.name || 'Barakah Store'} &nbsp; {new Date().toLocaleDateString('en-GB')}</div>

        <div style={{ textAlign: 'center', marginTop: 6, fontWeight: 'bold' }}>Credit Bills ({creditBills.length})</div>
        <div>--------------------------------------</div>
        {creditBills.length === 0 ? (
          <div>No credit bills today.</div>
        ) : (
          creditBills.map(b => (
            <div key={b.id} style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>{b.billNo} {b.customerName.slice(0, 14)}</span>
              <span>{b.pendingAmount.toFixed(2)}</span>
            </div>
          ))
        )}
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold', borderTop: '1px dashed #000', marginTop: 2 }}>
          <span>Total Credit Pending</span>
          <span>{creditSales.toFixed(2)}</span>
        </div>

        <div style={{ textAlign: 'center', marginTop: 6, fontWeight: 'bold' }}>Card Bills ({cardBills.length})</div>
        <div>--------------------------------------</div>
        {cardBills.length === 0 ? (
          <div>No card bills today.</div>
        ) : (
          cardBills.map(b => (
            <div key={b.id} style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>{b.billNo} {b.customerName.slice(0, 14)}</span>
              <span>{getBillOriginalPaymentAttribution(b).card.toFixed(2)}</span>
            </div>
          ))
        )}

        <div style={{ marginTop: 8, fontWeight: 'bold' }}>S A L E S &nbsp; S U M M A R Y ({todayBills.length} Bills)</div>
        <div>--------------------------------------</div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Cash Sales (+)</span><span>{cashSales.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>UPI / QR Sales</span><span>{upiSales.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Card Sales</span><span>{cardSales.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Credit Pending</span><span>{creditSales.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold', borderTop: '1px dashed #000', paddingTop: 2 }}>
          <span>Total Sales</span>
          <span>{totalSales.toFixed(2)}</span>
        </div>

        <div style={{ marginTop: 8, fontWeight: 'bold' }}>CASH RECONCILIATION</div>
        <div>--------------------------------------</div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span>{dayEnd.openingBalanceStatus === 'confirmed' ? `Opening (${dayEnd.openingBalanceDate})` : 'Opening Balance (Missing)'}</span>
          <span>{dayEnd.openingBalance.toFixed(2)}</span>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Cash Credit (Udhar) (+)</span><span>{dayEnd.todayCashUdhaarCollections.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Paid In (+)</span><span>{dayEnd.todayPaidIn.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Cash Returns (-)</span><span>{cashReturns.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Today Expenses (-)</span><span>{todayExpenses.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Paid Out (-)</span><span>{dayEnd.todayPaidOut.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold' }}><span>Expected Cash in Till</span><span>{expectedNetCash.toFixed(2)}</span></div>
        {dayEnd.unscopedLegacyCount > 0 && (
          <div style={{ fontSize: 10 }}>Notice: {dayEnd.unscopedLegacyCount} unscoped legacy record(s) excluded from branch view.</div>
        )}
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Last Tally Counted</span><span>{cashOnHand.toFixed(2)}</span></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold', borderTop: '1px dashed #000', paddingTop: 2 }}>
          <span>{variance >= 0 ? 'Excess Amount' : 'Shortage Amount'}</span>
          <span>{variance.toFixed(2)}</span>
        </div>
      </div>
      <div style={{ padding: 6, background: '#ECE9D8', display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
        <button className="win-btn-classic" style={{ width: 80, fontWeight: 'bold' }} onClick={() => window.print()}>
          {isEnglish ? 'Print' : 'அச்சிடு'}
        </button>
        <button className="win-btn-classic" style={{ width: 70 }} onClick={onClose}>
          {isEnglish ? 'Close' : 'மூடு'}
        </button>
      </div>
    </div>
  );
};

/* ============================================================================
   6. LEDGER INFORMATION (Image 3 reference)
   ============================================================================ */
interface LedgerRecord {
  code: string;
  name: string;
  groupName: string;
  openingValue: string;
  type: 'Debit' | 'Credit' | '';
}

export const LedgerMasterScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [filterCode, setFilterCode] = useState('');
  const [filterName, setFilterName] = useState('');
  const [groups, setGroups] = useState<AdminLedgerGroup[]>(
    () => loadAdminStore().ledgerGroups || DEFAULT_LEDGER_GROUPS
  );
  const [ledgers, setLedgers] = useState<LedgerRecord[]>(() => {
    const saved = loadAdminStore().ledgers || [];
    return saved.map(l => ({
      code: l.code,
      name: l.name,
      groupName: l.groupName,
      openingValue: Number(l.openingValue || 0).toFixed(2),
      type: l.type || ''
    }));
  });
  const [code, setCode] = useState(() => {
    const count = (loadAdminStore().ledgers || []).length;
    return `L${count + 1}`;
  });
  const [name, setName] = useState('');
  const [groupName, setGroupName] = useState(() => (loadAdminStore().ledgerGroups || DEFAULT_LEDGER_GROUPS)[0]?.name || 'SUNDRY DEBTORS');
  const [openingValue, setOpeningValue] = useState('0.00');
  const [ledgerType, setLedgerType] = useState<'Debit' | 'Credit' | ''>('Debit');

  useEffect(() => {
    const refresh = () => {
      const st = loadAdminStore();
      setGroups(st.ledgerGroups || DEFAULT_LEDGER_GROUPS);
      setLedgers(
        (st.ledgers || []).map(l => ({
          code: l.code,
          name: l.name,
          groupName: l.groupName,
          openingValue: Number(l.openingValue || 0).toFixed(2),
          type: l.type || ''
        }))
      );
    };
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const handleNew = useCallback(() => {
    setCode(`L${ledgers.length + 1}`);
    setName('');
    setGroupName(groups[0]?.name || 'SUNDRY DEBTORS');
    setOpeningValue('0.00');
    setLedgerType('Debit');
    setTab('info');
  }, [ledgers.length, groups]);

  const handleSave = useCallback(() => {
    if (!code.trim() || !name.trim()) {
      void posAlert(isEnglish ? 'Enter Ledger Code and Ledger Name.' : 'லெட்ஜர் எண் மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Ledger Validation' : 'சரிபார்ப்பு', tone: 'warning' });
      return;
    }
    const cleanCode = code.trim().toUpperCase();
    const openNum = parseFloat(openingValue) || 0;
    const accountToSave: AdminLedgerAccount = {
      id: `ldg-${cleanCode.toLowerCase()}`,
      code: cleanCode,
      name: name.trim(),
      groupName: groupName.trim() || groups[0]?.name || 'SUNDRY DEBTORS',
      openingValue: openNum,
      type: ledgerType
    };
    upsertLedgerAccountInStore(accountToSave);
    void posAlert(isEnglish ? 'Ledger saved & synced!' : 'லெட்ஜர் சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [code, name, groupName, openingValue, ledgerType, groups, isEnglish]);

  const handleDelete = useCallback(async () => {
    const clean = code.trim().toUpperCase();
    if (!clean) return;
    if (!(await posConfirm(isEnglish ? `Delete Ledger ${clean}?` : `லெட்ஜர் ${clean} ஐ நீக்கவா?`, { title: isEnglish ? 'Delete Ledger' : 'லெட்ஜர் நீக்கம்', danger: true }))) return;
    deleteLedgerAccountInStore(clean);
    handleNew();
  }, [code, isEnglish, handleNew]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); void handleDelete(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNew, handleSave, handleDelete, onClose]);

  const filtered = ledgers.filter(l =>
    (!filterCode.trim() || l.code.toLowerCase().includes(filterCode.trim().toLowerCase())) &&
    (!filterName.trim() || l.name.toLowerCase().includes(filterName.trim().toLowerCase()))
  );

  return (
    <div className="win-child-window" style={{ width: 640, height: 390, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'LEDGER INFORMATION' : 'லெட்ஜர் விவரம்'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '10px 14px', background: '#ECE9D8', overflow: 'hidden' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <div style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>
            {isEnglish ? 'LEDGER INFORMATION' : 'லெட்ஜர் விவரம்'}
          </div>
          <div className="action-buttons-box">
            <div className="action-btn" title="New Record (CTRL+N)" onClick={handleNew}>
              <span style={{ fontSize: 14 }}>📄</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'New' : 'சேர்ப்பு'}</span>
            </div>
            <div className="action-btn" title="Save Record (CTRL+S)" onClick={handleSave} style={{ opacity: tab === 'list' ? 0.55 : 1 }}>
              <span style={{ fontSize: 14 }}>💾</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Save' : 'பதிவு'}</span>
            </div>
            <div className="action-btn" title="Delete Record (CTRL+X)" onClick={() => void handleDelete()}>
              <span style={{ fontSize: 14, color: '#B91C1C' }}>🗑</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Delete' : 'நீக்கு'}</span>
            </div>
            <div className="action-btn" title="Print" onClick={() => window.print()} style={{ opacity: tab === 'info' ? 0.55 : 1 }}>
              <span style={{ fontSize: 14 }}>🖨</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Print' : 'அச்சிடு'}</span>
            </div>
            <div className="action-btn" title="Close (ESC)" onClick={onClose}>
              <span style={{ fontSize: 14, color: '#DC2626' }}>▲</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Close' : 'முற்றும்'}</span>
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div className="win-tabs-container">
          <div
            className={`win-tab ${tab === 'info' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'info' ? 'normal' : 'bold' }}
            onClick={() => setTab('info')}
          >
            {isEnglish ? 'Ledger Information' : 'லெட்ஜர் விவரம்'}
          </div>
          <div
            className={`win-tab ${tab === 'list' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'list' ? 'normal' : 'bold' }}
            onClick={() => setTab('list')}
          >
            {isEnglish ? 'Ledger List' : 'லெட்ஜர் பட்டியல்'}
          </div>
        </div>

        {/* Tab content */}
        <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 14, background: '#ECE9D8', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
          {tab === 'info' ? (
            <div style={{ border: '1px solid #A0A0A0', padding: '24px 36px', background: '#ECE9D8', width: 470 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '105px 1fr', gap: '6px 10px', alignItems: 'center', fontSize: 11.5 }}>
                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Ledger Code</label>
                <input type="text" className="win-input-classic" style={{ width: 120 }} value={code} onChange={e => setCode(e.target.value)} />

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Ledger Name</label>
                <input type="text" className="win-input-classic" style={{ width: 265, fontWeight: 'bold' }} value={name} onChange={e => setName(e.target.value)} />

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Group Name</label>
                <select className="win-input-classic" style={{ width: 265, fontWeight: 'bold' }} value={groupName} onChange={e => setGroupName(e.target.value)}>
                  {groups.map(g => (
                    <option key={g.id} value={g.name}>{g.code} - {g.name} ({g.nature})</option>
                  ))}
                  {groupName && !groups.some(g => g.name === groupName) && (
                    <option value={groupName}>{groupName}</option>
                  )}
                </select>

                <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Opening Value</label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <input type="text" className="win-input-classic" style={{ width: 85, fontWeight: 'bold' }} value={openingValue} onChange={e => setOpeningValue(e.target.value)} />
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer', color: '#000080', fontWeight: 'bold', fontSize: 11.5 }}>
                    <input type="radio" name="ltype" checked={ledgerType === 'Debit'} onChange={() => setLedgerType('Debit')} /> Debit
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer', color: '#000080', fontWeight: 'bold', fontSize: 11.5 }}>
                    <input type="radio" name="ltype" checked={ledgerType === 'Credit'} onChange={() => setLedgerType('Credit')} /> Credit
                  </label>
                </div>
              </div>
            </div>
          ) : (
            <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 11.5 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <label style={{ fontWeight: 'bold', color: '#000080' }}>Code</label>
                  <input type="text" className="win-input-classic" style={{ width: 110 }} value={filterCode} onChange={e => setFilterCode(e.target.value)} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <label style={{ fontWeight: 'bold', color: '#000080' }}>Name</label>
                  <input type="text" className="win-input-classic" style={{ width: 210 }} value={filterName} onChange={e => setFilterName(e.target.value)} />
                </div>
              </div>
              <div style={{ flex: 1, border: '1px inset #808080', background: '#808080', overflowY: 'auto' }}>
                <table className="vanigam-grid vanigam-grid-white">
                  <thead>
                    <tr>
                      <th style={{ width: 65 }}>Code</th>
                      <th>Ledger Name</th>
                      <th>Group Name</th>
                      <th style={{ width: 95, textAlign: 'right' }}>Opening Value</th>
                      <th style={{ width: 70 }}>Type</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map(l => (
                      <tr
                        key={l.code}
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setCode(l.code);
                          setName(l.name);
                          setGroupName(l.groupName);
                          setOpeningValue(l.openingValue);
                          setLedgerType(l.type);
                          setTab('info');
                        }}
                      >
                        <td><b>{l.code}</b></td>
                        <td style={{ fontWeight: 'bold' }}>{l.name}</td>
                        <td>{l.groupName}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{l.openingValue}</td>
                        <td>{l.type}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div style={{ marginTop: 6, fontSize: 11, fontWeight: 'bold', color: '#000' }}>
          CTRL+N - New Record ; CTRL+S - Save Record ; CTRL+X - Delete Record ; ESC - Exit
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   7. BAR CODE GENERATOR (Image 4 reference)
   ============================================================================ */
interface BarcodeLabelItem {
  code: string;
  barcode?: string;
  name: string;
  rate: string;
  qty: string;
  mrp: string;
  unit?: string;
}

export const BarcodeGeneratorScreen: React.FC<MasterScreenProps> = ({ onClose, isEnglish }) => {
  const [printer, setPrinter] = useState('');
  const [labelMode, setLabelMode] = useState<'sticker' | 'shelf'>('sticker');
  const [code, setCode] = useState('2611');
  const [barcodeVal, setBarcodeVal] = useState('890100002611');
  const [name, setName] = useState('SUGAR 2KG');
  const [mrp, setMrp] = useState('96.00');
  const [rate, setRate] = useState('90.00');
  const [labels, setLabels] = useState('4');
  const [expChecked, setExpChecked] = useState(false);
  const [expDate, setExpDate] = useState(localTodayStr(180));
  const [pkdChecked, setPkdChecked] = useState(false);

  const [queue, setQueue] = useState<BarcodeLabelItem[]>([
    { code: '1551', barcode: '890100001551', name: 'BADAM 200G', rate: '148.00', qty: '4', mrp: '180.00', unit: '200G' }
  ]);

  const handlePrintLabels = () => {
    if (queue.length === 0) return;
    document.body.classList.add('bb-printing-labels');
    const cleanup = () => document.body.classList.remove('bb-printing-labels');
    window.addEventListener('afterprint', cleanup, { once: true });
    setTimeout(() => {
      window.print();
      setTimeout(cleanup, 1200);
    }, 40);
  };

  const lookupProductByCode = (val: string) => {
    setCode(val);
    const match = getSharedProductsForPos().find(p => p.code.toLowerCase() === val.trim().toLowerCase());
    if (match) {
      setBarcodeVal(match.barcode);
      setName(match.name);
      setMrp(match.mrp.toFixed(2));
      setRate(match.rate.toFixed(2));
    }
  };

  const handleAdd = useCallback(() => {
    if (!code.trim() || !name.trim()) {
      void posAlert(isEnglish ? 'Enter Product Code and Name.' : 'குறியீடு மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Product Validation' : 'சரிபார்ப்பு', tone: 'warning' });
      return;
    }
    setQueue(prev => [
      ...prev,
      {
        code: code.trim(),
        barcode: barcodeVal.trim() || code.trim(),
        name: name.trim(),
        rate: (parseFloat(rate) || 0).toFixed(2),
        qty: String(parseInt(labels) || 1),
        mrp: (parseFloat(mrp) || 0).toFixed(2)
      }
    ]);
  }, [code, barcodeVal, name, rate, labels, mrp, isEnglish]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="win-child-window" style={{ width: 690, height: 'auto', margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>Bar Code Generator</span>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <button className="win-control-btn" onClick={onClose}>_</button>
          <button className="win-control-btn">□</button>
          <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
        </div>
      </div>

      <div style={{ padding: '10px 14px 12px 14px', background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* PRINTER row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <label style={{ color: '#CC0000', fontWeight: 'bold', fontSize: 11.5, minWidth: 62, textAlign: 'right' }}>PRINTER :</label>
          <select
            className="win-input-classic"
            style={{ flex: 1, fontWeight: 'bold' }}
            value={printer}
            onChange={e => setPrinter(e.target.value)}
          >
            <option value=""></option>
            <option value="TSC TTP-244 Pro">TSC TTP-244 Pro</option>
            <option value="Argox OS-214 Plus">Argox OS-214 Plus</option>
            <option value="Zebra GC420t">Zebra GC420t</option>
            <option value="Microsoft Print to PDF">Microsoft Print to PDF</option>
          </select>
          <select
            className="win-input-classic"
            style={{ width: 220, fontWeight: 'bold' }}
            value=""
            onChange={e => {
              if (e.target.value) lookupProductByCode(e.target.value);
            }}
          >
            <option value="">-- Pick Product / Sub-Master --</option>
            {getSharedProductsForPos().map(item => (
              <option key={item.id} value={item.code}>
                #{item.code} - {item.name} (₹{item.rate})
              </option>
            ))}
          </select>
        </div>

        {/* Main 2-column body: Left Inputs + Right Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: '232px 1fr', gap: 10, alignItems: 'start' }}>
          {/* Left Inputs Column */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '54px 1fr', gap: '5px 4px', alignItems: 'center', fontSize: 11.5 }}>
              <label style={{ fontWeight: 'bold', color: '#000000', textAlign: 'right' }}>Code :</label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  className="win-input-classic"
                  style={{ width: 68, fontWeight: 'bold' }}
                  value={code}
                  onChange={e => lookupProductByCode(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleAdd(); }}
                />
                <input
                  type="text"
                  className="win-input-classic"
                  style={{ flex: 1, backgroundColor: '#FFFF99', fontWeight: 'bold' }}
                  value={barcodeVal}
                  onChange={e => setBarcodeVal(e.target.value)}
                />
              </div>

              <label style={{ fontWeight: 'bold', color: '#000000', textAlign: 'right' }}>Name :</label>
              <input
                type="text"
                className="win-input-classic"
                style={{ fontWeight: 'bold' }}
                value={name}
                onChange={e => setName(e.target.value)}
              />

              <label style={{ fontWeight: 'bold', color: '#000000', textAlign: 'right' }}>MRP :</label>
              <input
                type="text"
                className="win-input-classic"
                style={{ width: 92, fontWeight: 'bold' }}
                value={mrp}
                onChange={e => setMrp(e.target.value)}
              />

              <label style={{ fontWeight: 'bold', color: '#000000', textAlign: 'right' }}>Rate :</label>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 40 }}>
                <input
                  type="text"
                  className="win-input-classic"
                  style={{ width: 92, fontWeight: 'bold' }}
                  value={rate}
                  onChange={e => setRate(e.target.value)}
                />
                <span style={{ color: '#CC0000', fontWeight: 'bold', fontSize: 11.5 }}>0</span>
              </div>

              <label style={{ fontWeight: 'bold', color: '#000000', textAlign: 'right' }}>Labels :</label>
              <input
                type="text"
                className="win-input-classic"
                style={{ width: 92, fontWeight: 'bold' }}
                value={labels}
                onChange={e => setLabels(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 4 }}>
              <button
                className="win-btn-classic"
                style={{ width: 78, height: 22, fontWeight: 'bold' }}
                onClick={handleAdd}
              >
                Add
              </button>
            </div>
          </div>

          {/* Right Column: Queue Grid + Bottom Controls */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ border: '1px inset #808080', background: '#808080', height: 142, overflowY: 'auto' }}>
              <table className="vanigam-grid vanigam-grid-white">
                <thead>
                  <tr>
                    <th style={{ width: 70 }}>Code</th>
                    <th>Name</th>
                    <th style={{ width: 64 }}>Rate</th>
                    <th style={{ width: 34 }}>Qty</th>
                    <th style={{ width: 60 }}></th>
                  </tr>
                </thead>
                <tbody>
                  {queue.map((item, idx) => (
                    <tr
                      key={`${item.code}-${idx}`}
                      title={isEnglish ? 'Double-click to remove row' : 'நீக்க இருமுறை கிளிக் செய்யவும்'}
                      onDoubleClick={() => setQueue(prev => prev.filter((_, i) => i !== idx))}
                      style={{ cursor: 'pointer' }}
                    >
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{item.code}</td>
                      <td style={{ fontWeight: 'bold' }}>{item.name}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{item.rate}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{item.qty}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{item.mrp}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Bottom Controls: Exp checkbox + date, Pkd checkbox, Print, Close */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, fontSize: 11.5 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 3, fontWeight: 'bold', cursor: 'pointer' }}>
                <input type="checkbox" checked={expChecked} onChange={e => setExpChecked(e.target.checked)} />
                Exp
              </label>
              <input
                type="text"
                className="win-input-classic"
                style={{ width: 88, fontWeight: 'bold' }}
                value={expDate}
                onChange={e => setExpDate(e.target.value)}
              />
              <label style={{ display: 'flex', alignItems: 'center', gap: 3, fontWeight: 'bold', cursor: 'pointer' }}>
                <input type="checkbox" checked={pkdChecked} onChange={e => setPkdChecked(e.target.checked)} />
                Pkd
              </label>
              <select
                className="win-input-classic"
                style={{ fontWeight: 'bold', height: 22 }}
                value={labelMode}
                onChange={e => setLabelMode(e.target.value as 'sticker' | 'shelf')}
              >
                <option value="sticker">50×25mm Sticker</option>
                <option value="shelf">Shelf Price Tag</option>
              </select>
              <button
                className="win-btn-classic"
                style={{ width: 64, height: 22, fontWeight: 'bold', marginLeft: 4 }}
                onClick={handlePrintLabels}
              >
                Print
              </button>
              <button
                className="win-btn-classic"
                style={{ width: 64, height: 22, fontWeight: 'bold' }}
                onClick={onClose}
              >
                Close
              </button>
            </div>

            {/* Live Printable 50x25mm SVG Barcode Stickers / Shelf Tags */}
            <div
              className="bb-print-labels-area"
              style={{
                border: '1px solid #94A3B8',
                background: '#FFFFFF',
                padding: 8,
                maxHeight: 150,
                overflowY: 'auto',
                display: 'flex',
                flexWrap: 'wrap',
                gap: 6
              }}
            >
              {queue.flatMap((item, qIdx) => {
                const count = Math.min(48, Math.max(1, parseInt(item.qty) || 1));
                const svgData = generateCode39Bars(item.barcode || item.code);
                return Array.from({ length: count }).map((_, copyIdx) => (
                  <div
                    key={`${item.code}-${qIdx}-${copyIdx}`}
                    style={{
                      width: labelMode === 'shelf' ? '75mm' : '50mm',
                      minHeight: labelMode === 'shelf' ? '32mm' : '25mm',
                      border: '1px dashed #64748B',
                      padding: '2mm 2.5mm',
                      boxSizing: 'border-box',
                      background: '#FFFFFF',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      fontFamily: 'Arial, sans-serif',
                      color: '#000000',
                      pageBreakInside: 'avoid'
                    }}
                  >
                    <div style={{ fontSize: labelMode === 'shelf' ? 11 : 9, fontWeight: 'bold', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {item.name}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: labelMode === 'shelf' ? 11 : 8.5 }}>
                      <span style={{ textDecoration: Number(item.mrp) > Number(item.rate) ? 'line-through' : 'none', color: '#475569' }}>
                        MRP ₹{item.mrp}
                      </span>
                      <span style={{ fontWeight: 'bold', fontSize: labelMode === 'shelf' ? 14 : 10.5 }}>
                        ₹{item.rate}
                      </span>
                    </div>
                    <svg
                      viewBox={`0 0 ${svgData.totalWidth} 24`}
                      style={{ width: '100%', height: labelMode === 'shelf' ? 24 : 18, display: 'block' }}
                      aria-label={`Barcode ${item.barcode || item.code}`}
                    >
                      {svgData.bars.map((b, bi) => (
                        <rect key={bi} x={b.x} y={0} width={b.w} height={24} fill="#000000" />
                      ))}
                    </svg>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 7.5, letterSpacing: 0.4 }}>
                      <span>{item.barcode || item.code}</span>
                      <span>
                        {pkdChecked ? `PKD:${localTodayStr().slice(2)} ` : ''}
                        {expChecked ? `EXP:${expDate}` : ''}
                      </span>
                    </div>
                  </div>
                ));
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   8. TAX INFORMATION & GROUP INFORMATION MASTERS (Slide 24 / Image 13-24)
   ============================================================================ */
export const GenericMasterUtilityScreen: React.FC<MasterScreenProps & { moduleId: string }> = ({ onClose, isEnglish, moduleId }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [storeTick, setStoreTick] = useState(0);

  useEffect(() => {
    const refresh = () => setStoreTick(t => t + 1);
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const currentStore = React.useMemo(() => loadAdminStore(), [storeTick]);
  const isTax = moduleId === 'tax_master';
  const taxSlabs = currentStore.taxSlabs || [];
  const ledgerGroups = currentStore.ledgerGroups || DEFAULT_LEDGER_GROUPS;

  // Tax Slab fields
  const [taxId, setTaxId] = useState<string>(() => (loadAdminStore().taxSlabs?.[0]?.id || ''));
  const [taxName, setTaxName] = useState<string>(() => (loadAdminStore().taxSlabs?.[0]?.name || ''));
  const [cgst, setCgst] = useState<string>(() => String(loadAdminStore().taxSlabs?.[0]?.cgst ?? 0));
  const [sgst, setSgst] = useState<string>(() => String(loadAdminStore().taxSlabs?.[0]?.sgst ?? 0));
  const [cess, setCess] = useState<string>(() => String(loadAdminStore().taxSlabs?.[0]?.cess ?? 0));
  const [taxClassification, setTaxClassification] = useState<TaxClassification>(() =>
    loadAdminStore().taxSlabs?.[0]?.taxClassification ||
    (((loadAdminStore().taxSlabs?.[0]?.cgst ?? 0) + (loadAdminStore().taxSlabs?.[0]?.sgst ?? 0)) > 0 ? 'TAXABLE' : 'UNCLASSIFIED')
  );

  // Group Master fields
  const [grpCode, setGrpCode] = useState<string>(() => (loadAdminStore().ledgerGroups?.[0]?.code || 'G1'));
  const [grpName, setGrpName] = useState<string>(() => (loadAdminStore().ledgerGroups?.[0]?.name || 'SUNDRY DEBTORS'));
  const [grpNature, setGrpNature] = useState<AdminLedgerGroup['nature']>(() => (loadAdminStore().ledgerGroups?.[0]?.nature || 'Assets'));

  const handleNew = useCallback(() => {
    if (isTax) {
      setTaxId(`TAX-${Date.now().toString().slice(-4)}`);
      setTaxName('');
      setCgst('0');
      setSgst('0');
      setCess('0');
      setTaxClassification('EXEMPT');
    } else {
      setGrpCode(`G${ledgerGroups.length + 1}`);
      setGrpName('');
      setGrpNature('Assets');
    }
    setTab('info');
  }, [isTax, ledgerGroups.length]);

  const handleSave = useCallback(() => {
    if (isTax) {
      if (!taxId.trim() || !taxName.trim()) {
        void posAlert(isEnglish ? 'Enter Tax ID and Slab Name.' : 'வரி குறியீடு மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Tax Validation' : 'சரிபார்ப்பு', tone: 'warning' });
        return;
      }
      const cVal = parseFloat(cgst) || 0;
      const sVal = parseFloat(sgst) || 0;
      const ceVal = parseFloat(cess) || 0;
      const totalRate = cVal + sVal + ceVal;
      if (totalRate <= 0.0001 && (taxClassification === 'TAXABLE' || taxClassification === 'UNCLASSIFIED')) {
        void posAlert(isEnglish ? 'Select an explicit zero-rate classification (EXEMPT, NIL_RATED, ZERO_RATED, or NON_GST).' : 'வரி வகையை தேர்ந்தெடுக்கவும்.', { title: isEnglish ? 'Classification Required' : 'வரி வகை தேவை', tone: 'warning' });
        return;
      }
      const resolvedCls: TaxClassification = totalRate > 0.0001
        ? 'TAXABLE'
        : taxClassification;
      upsertTaxSlabInStore({
        id: taxId.trim().toUpperCase(),
        name: taxName.trim(),
        cgst: cVal,
        sgst: sVal,
        cess: ceVal,
        taxClassification: resolvedCls
      });
      void posAlert(isEnglish ? 'GST Tax slab saved & synced!' : 'வரி விவரம் சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
    } else {
      if (!grpCode.trim() || !grpName.trim()) {
        void posAlert(isEnglish ? 'Enter Group Code and Group Name.' : 'குழு குறியீடு மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Group Validation' : 'சரிபார்ப்பு', tone: 'warning' });
        return;
      }
      const cleanCode = grpCode.trim().toUpperCase();
      upsertLedgerGroupInStore({
        id: `grp-${cleanCode.toLowerCase()}`,
        code: cleanCode,
        name: grpName.trim().toUpperCase(),
        nature: grpNature
      });
      void posAlert(isEnglish ? 'Group saved & synced!' : 'குழு விவரம் சேமிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
    }
  }, [isTax, taxId, taxName, cgst, sgst, cess, grpCode, grpName, grpNature, isEnglish]);

  const handleDelete = useCallback(async () => {
    if (isTax) {
      if (!taxId.trim()) return;
      if (!(await posConfirm(isEnglish ? `Delete Tax Slab ${taxId}?` : `${taxId} நீக்கவா?`, { title: isEnglish ? 'Delete Tax Slab' : 'வரி நீக்கம்', danger: true }))) return;
      deleteTaxSlabInStore(taxId.trim());
      handleNew();
    } else {
      if (!grpCode.trim()) return;
      if (!(await posConfirm(isEnglish ? `Delete Group ${grpCode}?` : `${grpCode} நீக்கவா?`, { title: isEnglish ? 'Delete Group' : 'குழு நீக்கம்', danger: true }))) return;
      deleteLedgerGroupInStore(grpCode.trim());
      handleNew();
    }
  }, [isTax, taxId, grpCode, isEnglish, handleNew]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); void handleDelete(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNew, handleSave, handleDelete, onClose]);

  const title = isTax
    ? (isEnglish ? 'TAX INFORMATION (GST SLABS)' : 'வரி விவரம் (GST)')
    : (isEnglish ? 'GROUP INFORMATION' : 'குழு விவரம்');

  return (
    <div className="win-child-window" style={{ width: 650, height: 430, margin: 'auto', display: 'flex', flexDirection: 'column' }}>
      <div className="win-child-titlebar">
        <span>{title}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 10, background: '#ECE9D8', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <span style={{ fontSize: 17, fontWeight: 'bold', color: '#CC0000' }}>{title}</span>
          <div className="action-buttons-box">
            <div className="action-btn" title="New (CTRL+N)" onClick={handleNew}>
              <span style={{ fontSize: 13 }}>📄</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'New' : 'சேர்ப்பு'}</span>
            </div>
            <div className="action-btn" title="Save (CTRL+S)" onClick={handleSave} style={{ opacity: tab === 'list' ? 0.55 : 1 }}>
              <span style={{ fontSize: 13 }}>💾</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Save' : 'பதிவு'}</span>
            </div>
            <div className="action-btn" title="Delete (CTRL+X)" onClick={() => void handleDelete()}>
              <span style={{ fontSize: 13, color: '#B91C1C' }}>🗑</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Delete' : 'நீக்கு'}</span>
            </div>
            <div className="action-btn" title="Print" onClick={() => window.print()}>
              <span style={{ fontSize: 13 }}>🖨</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Print' : 'அச்சிடு'}</span>
            </div>
            <div className="action-btn" title="Close (ESC)" onClick={onClose}>
              <span style={{ fontSize: 13, color: '#B91C1C' }}>▲</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Close' : 'முற்றும்'}</span>
            </div>
          </div>
        </div>

        <div className="win-tabs-container">
          <div className={`win-tab ${tab === 'info' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('info')}>
            {isTax ? (isEnglish ? 'Tax Details' : 'வரி விவரம்') : (isEnglish ? 'Group Details' : 'குழு விவரம்')}
          </div>
          <div className={`win-tab ${tab === 'list' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('list')}>
            {isTax ? (isEnglish ? `Tax List (${taxSlabs.length})` : `வரி பட்டியல் (${taxSlabs.length})`) : (isEnglish ? `Group List (${ledgerGroups.length})` : `குழு பட்டியல் (${ledgerGroups.length})`)}
          </div>
        </div>

        <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 14, background: '#ECE9D8', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {tab === 'info' ? (
            isTax ? (
              <div style={{ border: '1px solid #A0A0A0', padding: '18px 28px', margin: 'auto', width: 470, background: '#ECE9D8' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: '8px 10px', alignItems: 'center', fontSize: 11.5 }}>
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Tax Slab ID</label>
                  <input className="win-input-classic" style={{ width: 120, fontWeight: 'bold' }} value={taxId} onChange={e => setTaxId(e.target.value)} />
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Tax Slab Name</label>
                  <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={taxName} onChange={e => setTaxName(e.target.value)} />
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>CGST %</label>
                  <input type="number" step="0.5" className="win-input-classic" style={{ width: 95, fontWeight: 'bold' }} value={cgst} onChange={e => setCgst(e.target.value)} />
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>SGST %</label>
                  <input type="number" step="0.5" className="win-input-classic" style={{ width: 95, fontWeight: 'bold' }} value={sgst} onChange={e => setSgst(e.target.value)} />
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Cess %</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input type="number" step="0.5" className="win-input-classic" style={{ width: 95, fontWeight: 'bold' }} value={cess} onChange={e => setCess(e.target.value)} />
                    <span style={{ fontWeight: 'bold', color: '#059669' }}>
                      Total: {((parseFloat(cgst) || 0) + (parseFloat(sgst) || 0) + (parseFloat(cess) || 0)).toFixed(1)}%
                    </span>
                  </div>
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Classification</label>
                  {((parseFloat(cgst) || 0) + (parseFloat(sgst) || 0) + (parseFloat(cess) || 0)) > 0 ? (
                    <span style={{ fontWeight: 'bold', color: '#1F4E63' }}>TAXABLE</span>
                  ) : (
                    <select
                      className="win-input-classic"
                      style={{ width: 170, fontWeight: 'bold' }}
                      value={taxClassification === 'TAXABLE' ? 'UNCLASSIFIED' : taxClassification}
                      onChange={e => setTaxClassification(e.target.value as TaxClassification)}
                    >
                      <option value="UNCLASSIFIED">— Requires Review —</option>
                      <option value="EXEMPT">EXEMPT</option>
                      <option value="NIL_RATED">NIL_RATED</option>
                      <option value="ZERO_RATED">ZERO_RATED</option>
                      <option value="NON_GST">NON_GST</option>
                    </select>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ border: '1px solid #A0A0A0', padding: '22px 28px', margin: 'auto', width: 470, background: '#ECE9D8' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: '10px', alignItems: 'center', fontSize: 11.5 }}>
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Group Code</label>
                  <input className="win-input-classic" style={{ width: 120, fontWeight: 'bold' }} value={grpCode} onChange={e => setGrpCode(e.target.value)} />
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Group Name</label>
                  <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={grpName} onChange={e => setGrpName(e.target.value)} />
                  <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>Account Nature</label>
                  <select className="win-input-classic" style={{ width: 180, fontWeight: 'bold' }} value={grpNature} onChange={e => setGrpNature(e.target.value as AdminLedgerGroup['nature'])}>
                    <option value="Assets">Assets</option>
                    <option value="Liabilities">Liabilities</option>
                    <option value="Income">Income</option>
                    <option value="Expenses">Expenses</option>
                  </select>
                </div>
              </div>
            )
          ) : (
            <div style={{ flex: 1, border: '1px inset #808080', background: '#FFFFFF', overflowY: 'auto' }}>
              {isTax ? (
                <table className="vanigam-grid vanigam-grid-white">
                  <thead>
                    <tr>
                      <th style={{ width: 85 }}>ID</th>
                      <th>GST Slab Name</th>
                      <th style={{ width: 95 }}>Class</th>
                      <th style={{ width: 65, textAlign: 'right' }}>CGST%</th>
                      <th style={{ width: 65, textAlign: 'right' }}>SGST%</th>
                      <th style={{ width: 65, textAlign: 'right' }}>Cess%</th>
                      <th style={{ width: 70, textAlign: 'right' }}>Total%</th>
                    </tr>
                  </thead>
                  <tbody>
                    {taxSlabs.map(t => (
                      <tr
                        key={t.id}
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setTaxId(t.id);
                          setTaxName(t.name);
                          setCgst(String(t.cgst));
                          setSgst(String(t.sgst));
                          setCess(String(t.cess));
                          setTaxClassification(t.taxClassification || ((t.cgst + t.sgst + t.cess) > 0 ? 'TAXABLE' : 'UNCLASSIFIED'));
                          setTab('info');
                        }}
                      >
                        <td><b>{t.id}</b></td>
                        <td style={{ fontWeight: 'bold' }}>{t.name}</td>
                        <td>{t.taxClassification || ((t.cgst + t.sgst + t.cess) > 0 ? 'TAXABLE' : 'UNCLASSIFIED')}</td>
                        <td style={{ textAlign: 'right' }}>{t.cgst}</td>
                        <td style={{ textAlign: 'right' }}>{t.sgst}</td>
                        <td style={{ textAlign: 'right' }}>{t.cess}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', color: '#000080' }}>{(t.cgst + t.sgst + t.cess).toFixed(1)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <table className="vanigam-grid vanigam-grid-white">
                  <thead>
                    <tr>
                      <th style={{ width: 80 }}>Code</th>
                      <th>Group Name</th>
                      <th style={{ width: 130 }}>Account Nature</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerGroups.map(g => (
                      <tr
                        key={g.id}
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setGrpCode(g.code);
                          setGrpName(g.name);
                          setGrpNature(g.nature);
                          setTab('info');
                        }}
                      >
                        <td><b>{g.code}</b></td>
                        <td style={{ fontWeight: 'bold' }}>{g.name}</td>
                        <td>{g.nature}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>

        <div style={{ marginTop: 6, fontSize: 11, fontWeight: 'bold', color: '#000' }}>
          CTRL+N - New Record ; CTRL+S - Save Record ; CTRL+X - Delete Record ; ESC - Exit
        </div>
      </div>
    </div>
  );
};
