import React, { useState, useEffect, useCallback, useRef } from 'react';
import { GridNumericInput } from './GridCellInput';
import {
  DEFAULT_LEDGER_GROUPS,
  PosVoucherRecord,
  deletePosVoucherFromStore,
  getSharedCustomersForPos,
  getSharedProductsForPos,
  loadAdminStore,
  localTodayStr,
  recordPosExpenseToStore,
  recordPosPurchaseToStore,
  recordPosReceiptToStore,
  recordPosSalesReturnToStore,
  recordPosStockAdjustToStore,
  recordPosStockConversionToStore,
  recordPosVendorPaymentToStore,
  upsertCustomerInStore,
  upsertPosVoucherToStore,
  validateExactSettlementAmount
} from '../lib/shopStore';
import { STORE_SYNCED_EVENT } from '../lib/offlineSync';
import { computePosTaxBreakdown } from '../lib/posBillingHelpers';
import { validatePosSellingAndBaseQty } from '../lib/uom';
import { posAlert, posConfirm, posPrompt } from '../lib/posDialog';
import '../styles/classicTheme.css';

interface ScreenProps {
  onClose: () => void;
  isEnglish: boolean;
  shopId?: string;
}

const ToolbarButton: React.FC<{
  icon: string;
  en: string;
  ta: string;
  isEnglish: boolean;
  onClick: () => void;
  color?: string;
  disabled?: boolean;
}> = ({ icon, en, ta, isEnglish, onClick, color, disabled }) => (
  <div className="action-btn" onClick={onClick} style={{ opacity: disabled ? 0.5 : 1 }}>
    <span style={{ fontSize: 13, color }}>{icon}</span>
    <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>
      {isEnglish ? en : ta}
    </span>
  </div>
);

/* ============================================================================
   1. SALES RETURN (Slide 42 / image43.jpeg)
   ============================================================================ */
interface SalesReturnRow {
  productId?: string;
  factorToBase?: number;
  unit?: string;
  originalQty?: number;
  originalBaseQtyDeducted?: number;
  code: string;
  name: string;
  rate: number;
  qty: number;
  mrp: number;
  tamil: string;
  tax: number;
  taxP: number;
  val: number;
}

interface SavedSalesReturnRecord {
  returnNo: string;
  returnDate: string;
  custCode: string;
  custName: string;
  balance: string;
  rows: SalesReturnRow[];
  net: number;
}

export const SalesReturnScreen: React.FC<ScreenProps> = ({ onClose, isEnglish, shopId }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [returnNo, setReturnNo] = useState(() => `SR${(loadAdminStore().salesReturns || []).length + 1}`);
  const [originalBillNo, setOriginalBillNo] = useState('');
  const [returnDate, setReturnDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [custCode, setCustCode] = useState(() => getSharedCustomersForPos()[1]?.code || getSharedCustomersForPos()[0]?.code || 'F1');
  const [custName, setCustName] = useState(() => getSharedCustomersForPos()[1]?.name || getSharedCustomersForPos()[0]?.name || 'CASH');
  const [balance, setBalance] = useState('0.00');
  const [barcode, setBarcode] = useState('');
  const [rows, setRows] = useState<SalesReturnRow[]>([]);
  const [showBillLookup, setShowBillLookup] = useState(false);
  const [billSearch, setBillSearch] = useState('');
  const [savedReturns, setSavedReturns] = useState<SavedSalesReturnRecord[]>(() =>
    (loadAdminStore().salesReturns || []).map(sr => ({
      returnNo: sr.returnNo,
      returnDate: sr.date,
      custCode: sr.originalBillNo || 'CASH',
      custName: sr.customerName,
      balance: '0.00',
      rows: [],
      net: sr.amount
    }))
  );
  const [returnHistIdx, setReturnHistIdx] = useState<number | null>(null);

  useEffect(() => {
    const refresh = () => {
      setSavedReturns(prev =>
        (loadAdminStore().salesReturns || []).map(sr => ({
          returnNo: sr.returnNo,
          returnDate: sr.date,
          custCode: sr.originalBillNo || 'CASH',
          custName: sr.customerName,
          balance: '0.00',
          rows: prev.find(p => p.returnNo === sr.returnNo)?.rows || [],
          net: sr.amount
        }))
      );
    };
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const handleCloseSafe = React.useCallback(async () => {
    if (rows.length > 0 && !(await posConfirm(isEnglish ? 'Close Sales Return? Any unsaved items will be lost.' : 'விற்பனை திரும்பல் திரையை மூடவா? சேமிக்காதவை அழியும்.', { title: isEnglish ? 'Close Sales Return' : 'விற்பனை திரும்பல்', danger: true }))) {
      return;
    }
    onClose();
  }, [rows.length, isEnglish, onClose]);

  const gross = rows.reduce((s, r) => s + r.val, 0);
  const net = Math.round(gross * 2) / 2;
  const rOff = net - gross;

  const handleNewReturn = useCallback(async () => {
    if (rows.length > 0 && !(await posConfirm(isEnglish ? 'Start a new Sales Return? Current items will be cleared.' : 'புதிய விற்பனை திரும்பல் தொடங்கவா?', { title: isEnglish ? 'New Sales Return' : 'புதிய விற்பனை திரும்பல்', danger: true }))) return;
    setRows([]);
    setOriginalBillNo('');
    setReturnNo(`SR${savedReturns.length + 2}`);
    setTab('info');
  }, [rows.length, savedReturns.length, isEnglish]);

  const handleSaveReturn = useCallback(() => {
    if (rows.length === 0) {
      void posAlert(isEnglish ? 'Add at least 1 returned item.' : 'குறைந்தது 1 பொருளைச் சேர்க்கவும்.', { title: isEnglish ? 'Empty Return' : 'காலி திரும்பல்', tone: 'warning' });
      return;
    }
    const cleanRetNo = returnNo.trim().toUpperCase();
    if (savedReturns.some(x => x.returnNo.toUpperCase() === cleanRetNo && (loadAdminStore().salesReturns || []).some(sr => sr.returnNo.toUpperCase() === cleanRetNo))) {
      void posAlert(isEnglish ? `${cleanRetNo} is already saved. Click New to record another return.` : `${cleanRetNo} ஏற்கனவே சேமிக்கப்பட்டது.`, { title: isEnglish ? 'Duplicate Return' : 'நகல் திரும்பல்', tone: 'info' });
      return;
    }
    const adminStore = loadAdminStore();
    const adminProds = adminStore.products;
    for (const r of rows) {
      const isHistorical =
        r.originalBaseQtyDeducted !== undefined &&
        r.originalQty !== undefined &&
        Math.abs(r.qty - r.originalQty) < 1e-6;
      if (isHistorical) continue;
      const prod = adminProds.find(p => p.id === r.productId || p.code.toUpperCase() === r.code.trim().toUpperCase());
      const baseUnit = prod?.unit || r.unit || 'Nos';
      const sellUnit = r.unit || baseUnit;
      const boxSize = prod?.boxSize || 1;
      const qCheck = validatePosSellingAndBaseQty(
        r.qty,
        sellUnit,
        baseUnit,
        boxSize,
        r.factorToBase,
        adminStore.baseUnits,
        prod?.baseUnitId
      );
      if (!qCheck.ok) {
        void posAlert(
          qCheck.error || (isEnglish ? `Invalid return quantity for ${r.name}.` : `${r.name} திரும்பல் அளவு தவறானது.`),
          { title: isEnglish ? 'Invalid Return Quantity' : 'தவறான திரும்பல் அளவு', tone: 'warning' }
        );
        return;
      }
    }
    const rec: SavedSalesReturnRecord = { returnNo: cleanRetNo, returnDate, custCode, custName, balance, rows: [...rows], net };
    setSavedReturns(prev => {
      const idx = prev.findIndex(x => x.returnNo.toUpperCase() === cleanRetNo);
      if (idx >= 0) { const n = [...prev]; n[idx] = rec; return n; }
      return [rec, ...prev];
    });
    recordPosSalesReturnToStore({
      returnNo: cleanRetNo,
      originalBillNo: originalBillNo || 'POS-RETURN',
      customerCode: custCode,
      customerName: custName,
      amount: net,
      reason: originalBillNo ? `Return against ${originalBillNo}` : 'POS Sales Return',
      shopId,
      items: rows.map(r => {
        const isHistorical =
          r.originalBaseQtyDeducted !== undefined &&
          r.originalQty !== undefined &&
          Math.abs(r.qty - r.originalQty) < 1e-6;
        return {
          code: r.code,
          name: r.name,
          qty: r.qty,
          unit: r.unit,
          factorToBase: r.factorToBase,
          productId: r.productId,
          baseQtyOverride: isHistorical ? r.originalBaseQtyDeducted : undefined,
          isHistoricalReversal: isHistorical
        };
      })
    });
    window.barakahFs?.appendTransaction({ type: 'SALES_RETURN', returnNo: cleanRetNo, custCode, net });
    void posAlert(isEnglish ? `Sales Return ${cleanRetNo} saved & restocked!` : `விற்பனை திரும்பல் ${cleanRetNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [returnNo, originalBillNo, returnDate, custCode, custName, balance, rows, net, shopId, isEnglish, savedReturns]);

  const handleDeleteReturnRow = useCallback(async () => {
    if (rows.length === 0) return;
    if (!(await posConfirm(isEnglish ? 'Remove the last item from Sales Return?' : 'கடைசிப் பொருளை நீக்கவா?', { title: isEnglish ? 'Remove Item' : 'பொருள் நீக்கம்', danger: true }))) return;
    setRows(r => r.slice(0, -1));
  }, [rows.length, isEnglish]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); void handleNewReturn(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSaveReturn(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); void handleDeleteReturnRow(); }
      else if (e.key === 'F6') { e.preventDefault(); setShowBillLookup(b => !b); }
      else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (showBillLookup) setShowBillLookup(false);
        else void handleCloseSafe();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleNewReturn, handleSaveReturn, handleDeleteReturnRow, handleCloseSafe, showBillLookup]);

  const updateReturnCell = (
    rowIdx: number,
    field: 'code' | 'name' | 'rate' | 'qty' | 'mrp' | 'tamil' | 'taxP',
    raw: string
  ) => {
    setRows(prev =>
      prev.map((row, idx) => {
        if (idx !== rowIdx) return row;
        if (field === 'code' || field === 'name' || field === 'tamil') {
          return { ...row, [field]: raw };
        }
        const num = Math.max(0, parseFloat(raw) || 0);
        const rate = field === 'rate' ? num : row.rate;
        const qty = field === 'qty' ? num : row.qty;
        const mrp = field === 'mrp' ? num : row.mrp;
        const taxP = field === 'taxP' ? num : row.taxP;
        const val = rate * qty;
        const tax = taxP > 0 ? val - val / (1 + taxP / 100) : 0;
        return { ...row, rate, qty, mrp, taxP, tax, val };
      })
    );
  };

  const addSample = () => {
    const clean = barcode.trim().toLowerCase();
    if (!clean) return;
    const liveProds = getSharedProductsForPos(shopId);
    const prod = liveProds.find(p => p.code.toLowerCase() === clean || p.barcode.toLowerCase() === clean);
    if (!prod) {
      void posAlert(isEnglish ? `Product "${barcode.trim()}" not found.` : `"${barcode.trim()}" பொருள் காணப்படவில்லை.`, {
        title: isEnglish ? 'Not Found' : 'இல்லை',
        tone: 'warning'
      });
      return;
    }
    const taxStore = loadAdminStore();
    const masterProd = taxStore.products.find(p => p.id === (prod.baseProductId || prod.id));
    const taxRes = computePosTaxBreakdown(prod.rate, prod.taxSlabId || masterProd?.taxSlabId, taxStore.taxSlabs, true);
    if (!taxRes.valid) {
      void posAlert(taxRes.error || 'Missing or invalid GST tax slab on product.', {
        title: isEnglish ? 'Invalid GST Configuration' : 'தவறான GST அமைப்பு',
        tone: 'warning'
      });
      return;
    }
    const taxP = taxRes.taxRate;
    const taxAmt = taxRes.totalTaxAmount;
    setRows(prev => [...prev, {
      productId: prod.baseProductId || prod.id,
      factorToBase: prod.factorToBase || 1,
      unit: prod.unit,
      code: prod.code, name: prod.name, rate: prod.rate, qty: 1,
      mrp: prod.mrp, tamil: prod.tamilName, tax: taxAmt, taxP, val: prod.rate
    }]);
    setBarcode('');
  };

  return (
    <div className="win-child-window maximized">
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'Sales Return' : 'விற்பனை திரும்பல்'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={handleCloseSafe}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '4px 8px', background: '#ECE9D8', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
            <span style={{ fontSize: 20, fontWeight: 'bold', color: '#800000' }}>
              {isEnglish ? 'SALES RETURN' : 'விற்பனை திரும்பல்'}
            </span>
            <span style={{ fontSize: 14, fontWeight: 'bold', color: '#000' }}>Stock - 0</span>
          </div>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={handleNewReturn} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={handleSaveReturn} />
            <ToolbarButton icon="▲" en="Delete" ta="ரத்து" isEnglish={isEnglish} color="#DC2626" onClick={handleDeleteReturnRow} />
            <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
            <ToolbarButton icon="🛑" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#B91C1C" onClick={handleCloseSafe} />
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: 2 }}>
          <div className="win-tabs-container" style={{ flex: 1 }}>
            <div tabIndex={0} className={`win-tab ${tab === 'info' ? 'active' : ''}`} onClick={() => setTab('info')}>{isEnglish ? 'Sales Info' : 'விவரம்'}</div>
            <div tabIndex={0} className={`win-tab ${tab === 'list' ? 'active' : ''}`} onClick={() => setTab('list')}>{isEnglish ? 'Sales List' : 'பட்டியல்'}</div>
          </div>
          <div style={{ display: 'flex', gap: 10, fontSize: 11, paddingBottom: 3 }}>
            <label><input type="checkbox" defaultChecked /> BCODE</label>
            <label><input type="checkbox" checked={isEnglish} readOnly /> ENG</label>
            <label><input type="checkbox" /> NAME</label>
          </div>
        </div>

        {tab === 'list' ? (
          <div style={{ flex: 1, overflowY: 'auto', background: '#808080', border: '1px inset #808080', marginTop: 4 }}>
            <table className="vanigam-grid vanigam-grid-white">
              <thead>
                <tr>
                  <th style={{ width: 90 }}>Return No</th>
                  <th style={{ width: 100 }}>Date</th>
                  <th style={{ width: 90 }}>Cust Code</th>
                  <th>Customer Name</th>
                  <th style={{ width: 70, textAlign: 'right' }}>Items</th>
                  <th style={{ width: 110, textAlign: 'right' }}>Nett Amt</th>
                </tr>
              </thead>
              <tbody>
                {(savedReturns.length > 0 ? savedReturns : [{ returnNo, returnDate, custCode, custName, balance, rows, net }]).map(rec => (
                  <tr
                    key={rec.returnNo}
                    style={{ cursor: 'pointer' }}
                    onClick={() => {
                      setReturnNo(rec.returnNo);
                      setReturnDate(rec.returnDate);
                      setCustCode(rec.custCode);
                      setCustName(rec.custName);
                      setBalance(rec.balance);
                      setRows(rec.rows);
                      setTab('info');
                    }}
                  >
                    <td><b>{rec.returnNo}</b></td>
                    <td>{rec.returnDate}</td>
                    <td>{rec.custCode}</td>
                    <td><b>{rec.custName}</b></td>
                    <td style={{ textAlign: 'right' }}>{rec.rows.length}</td>
                    <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{rec.net.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '210px 150px 1fr', gap: 10, padding: '6px 4px', borderBottom: '1px solid #808080', alignItems: 'center' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '85px 1fr', gap: 3, fontSize: 11, alignItems: 'center' }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Invoice No' : 'பில் எண்'}</b>
                <input className="win-input-classic" value={returnNo} onChange={e => setReturnNo(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Invoice Date' : 'தேதி'}</b>
                <input className="win-input-classic" value={returnDate} onChange={e => setReturnDate(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Customer Code' : 'எண்'}</b>
                <input className="win-input-classic" value={custCode} onChange={e => setCustCode(e.target.value)} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                <div className="nav-btn-group">
                  <div className="nav-btn-col"><button type="button" className="nav-btn" onClick={() => {
                    if (savedReturns.length > 0) {
                      const idx = savedReturns.length - 1;
                      const r = savedReturns[idx];
                      setReturnHistIdx(idx); setReturnNo(r.returnNo); setReturnDate(r.returnDate); setCustCode(r.custCode); setCustName(r.custName); if (r.rows.length > 0) setRows(r.rows);
                    }
                  }}>|&lt;</button></div>
                  <div className="nav-btn-col"><button type="button" className="nav-btn" onClick={() => {
                    if (savedReturns.length > 0) {
                      const idx = returnHistIdx === null ? 0 : Math.min(savedReturns.length - 1, returnHistIdx + 1);
                      const r = savedReturns[idx];
                      setReturnHistIdx(idx); setReturnNo(r.returnNo); setReturnDate(r.returnDate); setCustCode(r.custCode); setCustName(r.custName); if (r.rows.length > 0) setRows(r.rows);
                    }
                  }}>&lt;&lt;</button><span className="nav-btn-subtext">F8</span></div>
                  <div className="nav-btn-col"><button type="button" className="nav-btn" onClick={() => {
                    if (returnHistIdx !== null && returnHistIdx > 0) {
                      const idx = returnHistIdx - 1;
                      const r = savedReturns[idx];
                      setReturnHistIdx(idx); setReturnNo(r.returnNo); setReturnDate(r.returnDate); setCustCode(r.custCode); setCustName(r.custName); if (r.rows.length > 0) setRows(r.rows);
                    } else {
                      void handleNewReturn();
                      setReturnHistIdx(null);
                    }
                  }}>&gt;&gt;</button><span className="nav-btn-subtext">F7</span></div>
                  <div className="nav-btn-col"><button type="button" className="nav-btn" onClick={() => {
                    if (savedReturns.length > 0) {
                      const r = savedReturns[0];
                      setReturnHistIdx(0); setReturnNo(r.returnNo); setReturnDate(r.returnDate); setCustCode(r.custCode); setCustName(r.custName); if (r.rows.length > 0) setRows(r.rows);
                    }
                  }}>&gt;|</button></div>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '100px 1fr', gap: 3, fontSize: 11, alignItems: 'center' }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Customer Name' : 'வாடிக்கையாளர்'}</b>
                <input className="win-input-classic" value={custName} onChange={e => setCustName(e.target.value)} />
                <b style={{ color: '#800000', textAlign: 'right' }}>{isEnglish ? 'Balance' : 'பாக்கி'}</b>
                <input className="win-input-classic" style={{ width: 120, color: '#000080' }} value={balance} onChange={e => setBalance(e.target.value)} />
              </div>
            </div>

            <div style={{ padding: '4px', display: 'flex', alignItems: 'center', gap: 8 }}>
              <b style={{ color: '#800000' }}>{isEnglish ? 'Barcode :' : 'பார்கோடு :'}</b>
              <input
                className="win-input-barcode-yellow"
                style={{ width: 200 }}
                value={barcode}
                onChange={e => setBarcode(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') addSample(); }}
                placeholder={isEnglish ? 'Scan or Enter...' : 'ஸ்கேன் செய்யவும்...'}
              />
              <button className="win-btn-classic" onClick={addSample}>{isEnglish ? '+ Add Return Item' : '+ சேர்'}</button>
              <button className="win-btn-classic" style={{ fontWeight: 'bold', color: '#000080' }} onClick={() => setShowBillLookup(b => !b)}>
                {isEnglish ? 'F6 — Load Old Bill' : 'F6 — பழைய பில்'}
              </button>
              {originalBillNo && <span style={{ fontSize: 11, fontWeight: 'bold', color: '#059669' }}>Ref: {originalBillNo}</span>}
            </div>
            {showBillLookup && (
              <div className="bevel-raised" style={{ padding: 8, background: '#EFF6FF', marginBottom: 4, display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 165 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong style={{ color: '#000080', fontSize: 11 }}>{isEnglish ? 'Select Original Sales Bill (F6)' : 'பழைய விற்பனை பில்லைத் தேர்ந்தெடுக்கவும்'}</strong>
                  <input
                    className="win-input-classic"
                    placeholder="Search Bill No / Customer..."
                    value={billSearch}
                    onChange={e => setBillSearch(e.target.value)}
                    style={{ width: 200 }}
                  />
                  <button className="win-btn-classic" onClick={() => setShowBillLookup(false)}>✕</button>
                </div>
                <div className="bevel-sunken" style={{ flex: 1, overflowY: 'auto', background: '#FFF' }}>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead>
                      <tr><th>Bill No</th><th>Date</th><th>Customer</th><th style={{ textAlign: 'right' }}>Items</th><th style={{ textAlign: 'right' }}>Net Amt</th></tr>
                    </thead>
                    <tbody>
                      {(loadAdminStore().bills || [])
                        .filter(b => b.status !== 'Cancelled' && (!shopId || b.shopId === shopId) && (!billSearch.trim() || b.billNo.toLowerCase().includes(billSearch.toLowerCase()) || b.customerName.toLowerCase().includes(billSearch.toLowerCase())))
                        .slice(0, 25)
                        .map(b => (
                          <tr
                            key={b.id}
                            style={{ cursor: 'pointer' }}
                            onClick={() => {
                              setOriginalBillNo(b.billNo);
                              setCustCode(b.customerCode || 'F1');
                              setCustName(b.customerName || 'CASH');
                              setBalance(b.pendingAmount.toFixed(2));
                              const prods = loadAdminStore().products;
                              const loadedRows: SalesReturnRow[] = (b.items || []).map(it => {
                                const prod = prods.find(p => p.id === it.productId || p.code === it.code);
                                const variant = it.variantId ? prod?.variants?.find(v => v.id === it.variantId) : undefined;
                                const taxP = b.isGstBill === false
                                  ? 0
                                  : Number(it.taxRate ?? ((it.taxPercent || 0) + (it.cessPercent || 0)));
                                const val = it.rate * it.qty;
                                const tax = (typeof it.cgstAmount === 'number' || typeof it.sgstAmount === 'number' || typeof it.cessAmount === 'number')
                                  ? Number(((it.cgstAmount || 0) + (it.sgstAmount || 0) + (it.cessAmount || 0)).toFixed(2))
                                  : (taxP > 0 ? val - val / (1 + taxP / 100) : 0);
                                return {
                                  productId: prod?.id || it.productId,
                                  factorToBase: it.factorToBase ?? variant?.factorToBase ?? 1,
                                  code: it.code,
                                  name: it.name,
                                  rate: it.rate,
                                  qty: it.qty,
                                  mrp: variant?.mrp ?? prod?.mrp ?? it.rate,
                                  tamil: prod?.tamilName || '',
                                  tax,
                                  taxP,
                                  val
                                };
                              });
                              setRows(loadedRows);
                              setShowBillLookup(false);
                            }}
                          >
                            <td><b>{b.billNo}</b></td>
                            <td>{b.date}</td>
                            <td>{b.customerName}</td>
                            <td style={{ textAlign: 'right' }}>{b.itemsCount}</td>
                            <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{b.netAmount.toFixed(2)}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div style={{ flex: 1, overflowY: 'auto', background: '#808080', border: '1px inset #808080' }}>
              <table className="vanigam-grid">
                <thead>
                  <tr>
                    <th style={{ width: 65 }}>{isEnglish ? 'Code' : 'எண்'}</th>
                    <th>{isEnglish ? 'Product Name' : 'பொருள் பெயர்'}</th>
                    <th style={{ width: 80, textAlign: 'right' }}>{isEnglish ? 'Rate' : 'விலை'}</th>
                    <th style={{ width: 55, textAlign: 'right' }}>{isEnglish ? 'Qty' : 'அளவு'}</th>
                    <th style={{ width: 70, textAlign: 'right' }}>Mrp</th>
                    <th>{isEnglish ? 'Tamil Name' : 'பொருட்பெயர்'}</th>
                    <th style={{ width: 65, textAlign: 'right' }}>{isEnglish ? 'Tax' : 'வரி'}</th>
                    <th style={{ width: 55, textAlign: 'right' }}>Tax%</th>
                    <th style={{ width: 85, textAlign: 'right' }}>{isEnglish ? 'Value' : 'தொகை'}</th>
                  </tr>
                </thead>
                <tbody>
                  {(loadAdminStore().bills || [])
                    .filter(b => b.status !== 'Cancelled' && (!shopId || b.shopId === shopId) && (!billSearch.trim() || b.billNo.toLowerCase().includes(billSearch.toLowerCase()) || b.customerName.toLowerCase().includes(billSearch.toLowerCase())))
                    .slice(0, 25)
                    .map(b => (
                      <tr
                        key={b.id}
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setOriginalBillNo(b.billNo);
                          setCustCode(b.customerCode || 'F1');
                          setCustName(b.customerName || 'CASH');
                          setBalance(b.pendingAmount.toFixed(2));
                          const prods = loadAdminStore().products;
                          const loadedRows: SalesReturnRow[] = (b.items || []).map(it => {
                            const prod = prods.find(p => p.id === it.productId || p.code === it.code);
                            const variant = it.variantId ? prod?.variants?.find(v => v.id === it.variantId) : undefined;
                            const taxP = b.isGstBill === false
                              ? 0
                              : Number(it.taxRate ?? ((it.taxPercent || 0) + (it.cessPercent || 0)));
                            const val = it.rate * it.qty;
                            const tax = (typeof it.cgstAmount === 'number' || typeof it.sgstAmount === 'number' || typeof it.cessAmount === 'number')
                              ? Number(((it.cgstAmount || 0) + (it.sgstAmount || 0) + (it.cessAmount || 0)).toFixed(2))
                              : (taxP > 0 ? val - val / (1 + taxP / 100) : 0);
                            return {
                              productId: prod?.id || it.productId,
                              factorToBase: (it.baseQtyDeducted && it.qty > 0)
                                ? Number((it.baseQtyDeducted / it.qty).toFixed(6))
                                : (variant?.factorToBase ?? 1),
                              unit: it.unit || variant?.unit || prod?.unit || 'Nos',
                              originalQty: it.qty,
                              originalBaseQtyDeducted: it.baseQtyDeducted,
                              code: it.code,
                              name: it.name,
                              rate: it.rate,
                              qty: it.qty,
                              mrp: variant?.mrp ?? prod?.mrp ?? it.rate,
                              tamil: prod?.tamilName || '',
                              tax,
                              taxP,
                              val
                            };
                          });
                          setRows(loadedRows);
                          setShowBillLookup(false);
                        }}
                      >
                        <td><b>{b.billNo}</b></td>
                        <td>{b.date}</td>
                        <td>{b.customerName}</td>
                        <td style={{ textAlign: 'right' }}>{b.itemsCount}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{b.netAmount.toFixed(2)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', gap: 6, padding: '4px 0', alignItems: 'flex-end' }}>
              <div className="pos-summary-cell" style={{ width: 50 }}><span className="pos-summary-label">{isEnglish ? 'Items' : 'எண்'}</span><div className="pos-summary-value">{rows.length}</div></div>
              <div className="pos-summary-cell" style={{ width: 80 }}><span className="pos-summary-label">{isEnglish ? 'Gross Amt' : 'மொ.தொகை'}</span><div className="pos-summary-value">{gross.toFixed(2)}</div></div>
              <div className="pos-summary-cell" style={{ width: 60 }}><span className="pos-summary-label">{isEnglish ? 'ROff' : 'ரவுண்ட்'}</span><div className="pos-summary-value">{rOff.toFixed(2)}</div></div>
              <div className="pos-summary-cell" style={{ width: 85 }}><span className="pos-summary-label">{isEnglish ? 'Nett Amt' : 'நிகர தொகை'}</span><div className="pos-summary-value">{net.toFixed(2)}</div></div>
              <div className="pos-summary-cell" style={{ width: 85 }}><span className="pos-summary-label" style={{ color: '#CC0000' }}>{isEnglish ? 'Paid Amt' : 'செலுத்தியது'}</span><div className="pos-summary-value" style={{ color: '#CC0000' }}>{net.toFixed(2)}</div></div>
            </div>
          </>
        )}
        <div style={{ fontSize: 10.5, fontWeight: 'bold', color: '#CC0000' }}>
          {isEnglish ? 'CTRL+N - New ; CTRL+S - Save ; CTRL+X - Delete ; ESC - Exit ; F6-Old Bill' : 'CTRL+N - சேர்ப்பு ; CTRL+S - பதிவு ; CTRL+X - ரத்து ; ESC - முற்றும் ; F6-பழைய பில்'}
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   2. PURCHASE INFORMATION & RETURN (Images 3, 4, 5 reference)
   ============================================================================ */
interface PurchaseLineItem {
  code: string;
  name: string;
  qty: number;
  free: number;
  prate: number;
  value: number;
  disc: number;
  tax: number;
  srate: number;
  mrp: number;
  scheme: number;
  nrate: number;
  nvalue: number;
}

interface SavedPurchaseInvoice {
  refNo: string;
  invNo: string;
  invDate: string;
  supplierCode: string;
  supplierName: string;
  addr1: string;
  addr2: string;
  addr3: string;
  items: PurchaseLineItem[];
  nettAmount: number;
  paidAmount: number;
}

export const PurchaseInvoiceScreen: React.FC<ScreenProps & { isReturn?: boolean }> = ({ onClose, isEnglish, isReturn = false, shopId }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [storeVendors, setStoreVendors] = useState(() => loadAdminStore().vendors || []);
  const [refNo, setRefNo] = useState(() => {
    const st = loadAdminStore();
    return isReturn ? `PR${(st.purchaseReturns || []).length + 1}` : `PI${(st.purchases || []).length + 1}`;
  });
  const [invDate, setInvDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [invNo, setInvNo] = useState('');
  const [supplierCode, setSupplierCode] = useState(() => loadAdminStore().vendors[0]?.code || '');
  const [supplierName, setSupplierName] = useState(() => loadAdminStore().vendors[0]?.name || '');
  const [addr1, setAddr1] = useState(() => loadAdminStore().vendors[0]?.address || '');
  const [addr2, setAddr2] = useState('');
  const [addr3, setAddr3] = useState('');

  // Product entry bar fields (Image 3)
  const [barcode, setBarcode] = useState('');
  const [entryCode, setEntryCode] = useState('');
  const [entryName, setEntryName] = useState('');
  const [entryStock, setEntryStock] = useState('0');
  const [entryQty, setEntryQty] = useState('1');
  const [entryFree, setEntryFree] = useState('0');
  const [entryTStock, setEntryTStock] = useState('0');
  const [entryCartage, setEntryCartage] = useState('0.00');
  const [entryPRate, setEntryPRate] = useState('0.0000');
  const [entryDiscPct, setEntryDiscPct] = useState('0');
  const [entryDiscAmt, setEntryDiscAmt] = useState('0.00');
  const [entryScheme1, setEntryScheme1] = useState('0.00');
  const [entryScheme2, setEntryScheme2] = useState('0.00');
  const [entryAmount, setEntryAmount] = useState('0.00');
  const [entrySPct, setEntrySPct] = useState('0');
  const [entrySRate, setEntrySRate] = useState('0.00');
  const [entryMrp, setEntryMrp] = useState('0.00');
  const [entryWPct, setEntryWPct] = useState('0');
  const [entryWRate, setEntryWRate] = useState('0.00');
  const [entryTaxPct, setEntryTaxPct] = useState('');
  const [entryTaxAmt, setEntryTaxAmt] = useState('');
  const [entryNRate, setEntryNRate] = useState('0.00');

  // Product autocomplete (Image 4)
  const [showDropdown, setShowDropdown] = useState(false);
  const [dropdownIdx, setDropdownIdx] = useState(0);
  const qtyInputRef = useRef<HTMLInputElement>(null);

  const [items, setItems] = useState<PurchaseLineItem[]>([]);
  const [billDiscPct, setBillDiscPct] = useState('0.00');
  const [billDiscAmt, setBillDiscAmt] = useState('0.00');
  const [cartageTotal, setCartageTotal] = useState('0.00');
  const [paidAmt, setPaidAmt] = useState('0.00');

  // Saved invoices / returns hydrated from live store
  const buildSavedListFromStore = useCallback((): SavedPurchaseInvoice[] => {
    const st = loadAdminStore();
    if (isReturn) {
      return (st.purchaseReturns || []).map(pr => ({
        refNo: pr.returnNo,
        invNo: pr.originalInvoiceNo || '',
        invDate: pr.date,
        supplierCode: st.vendors.find(v => v.id === pr.vendorId)?.code || '',
        supplierName: pr.vendorName,
        addr1: '',
        addr2: '',
        addr3: '',
        items: [{
          code: st.products.find(p => p.id === pr.productId)?.code || '',
          name: pr.productName,
          qty: pr.qty,
          free: 0,
          prate: pr.qty > 0 ? pr.amount / pr.qty : pr.amount,
          value: pr.amount,
          disc: 0,
          tax: 0,
          srate: 0,
          mrp: 0,
          scheme: 0,
          nrate: pr.qty > 0 ? pr.amount / pr.qty : pr.amount,
          nvalue: pr.amount
        }],
        nettAmount: pr.amount,
        paidAmount: 0
      }));
    }
    return (st.purchases || []).map(p => ({
      refNo: p.invoiceNo || p.id.slice(-6),
      invNo: p.invoiceNo,
      invDate: p.date,
      supplierCode: st.vendors.find(v => v.id === p.vendorId)?.code || '',
      supplierName: p.vendorName,
      addr1: '',
      addr2: '',
      addr3: '',
      items: [{
        code: st.products.find(pr => pr.id === p.productId)?.code || '',
        name: p.productName,
        qty: p.totalUnitsAdded,
        free: 0,
        prate: p.costPerUnit,
        value: p.totalAmount,
        disc: 0,
        tax: 0,
        srate: 0,
        mrp: 0,
        scheme: 0,
        nrate: p.costPerUnit,
        nvalue: p.totalAmount
      }],
      nettAmount: p.totalAmount,
      paidAmount: p.paidAmount
    }));
  }, [isReturn]);

  const [savedList, setSavedList] = useState<SavedPurchaseInvoice[]>(() => buildSavedListFromStore());
  useEffect(() => {
    const refresh = () => {
      setStoreVendors(loadAdminStore().vendors || []);
      setSavedList(buildSavedListFromStore());
    };
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, [buildSavedListFromStore]);
  const [listFilterRef, setListFilterRef] = useState('');
  const [listFilterSupplier, setListFilterSupplier] = useState('');
  const [listFilterDate, setListFilterDate] = useState('');

  const livePurchaseProducts = getSharedProductsForPos();
  const matchingProducts = entryName.trim()
    ? livePurchaseProducts.filter(p =>
      p.name.toLowerCase().includes(entryName.trim().toLowerCase()) ||
      p.code.toLowerCase().includes(entryName.trim().toLowerCase())
    )
    : [];

  const selectProductIntoEntry = (p: typeof livePurchaseProducts[0]) => {
    const qty = parseFloat(entryQty) || 1;
    const pr = p.wholesaleRate || p.rate;
    setEntryCode(p.code);
    setEntryName(p.name);
    setBarcode(p.barcode);
    setEntryStock(String(p.currentStock));
    setEntryTStock(String(p.currentStock + qty));
    setEntryPRate(pr.toFixed(4));
    setEntrySRate(p.rate.toFixed(2));
    setEntryMrp(p.mrp.toFixed(2));
    setEntryWRate((p.wholesaleRate || 0).toFixed(2));
    const st = loadAdminStore();
    const slab = (st.taxSlabs || []).find(t => t.id === p.taxSlabId);
    const gstPct = slab ? Number(slab.cgst || 0) + Number(slab.sgst || 0) + Number(slab.cess || 0) : 0;
    const baseSub = pr * qty;
    const taxAmt = (baseSub * gstPct) / 100;
    const nRate = pr * (1 + gstPct / 100);
    setEntryTaxPct(gstPct > 0 ? gstPct.toFixed(1) : '0');
    setEntryTaxAmt(taxAmt.toFixed(2));
    setEntryNRate(nRate.toFixed(2));
    setEntryAmount((baseSub + taxAmt).toFixed(2));
    setShowDropdown(false);
    setTimeout(() => qtyInputRef.current?.focus(), 0);
  };

  const handleAddLineItem = useCallback(() => {
    if (!entryName.trim()) return;
    const qty = parseFloat(entryQty) || 1;
    const free = parseFloat(entryFree) || 0;
    const prate = parseFloat(entryPRate) || 0;
    const disc = parseFloat(entryDiscAmt) || 0;
    const scheme = parseFloat(entryScheme1) || 0;
    const tax = parseFloat(entryTaxAmt) || 0;
    const srate = parseFloat(entrySRate) || 0;
    const mrp = parseFloat(entryMrp) || 0;
    const val = prate * qty;
    const nval = val - disc - scheme + tax;
    const nrate = qty > 0 ? nval / qty : prate;

    setItems(prev => [
      ...prev,
      {
        code: entryCode,
        name: entryName.trim(),
        qty,
        free,
        prate,
        value: val,
        disc,
        tax,
        srate,
        mrp,
        scheme,
        nrate,
        nvalue: nval
      }
    ]);
    setBarcode('');
    setEntryCode('');
    setEntryName('');
    setEntryStock('0');
    setEntryQty('1');
    setEntryFree('0');
    setEntryTStock('0');
    setEntryPRate('0.0000');
    setEntryAmount('0.00');
    setEntrySRate('0.00');
    setEntryMrp('0.00');
    setEntryWRate('0.00');
    setEntryNRate('0.00');
    setShowDropdown(false);
  }, [entryCode, entryName, entryQty, entryFree, entryPRate, entryDiscAmt, entryScheme1, entryTaxAmt, entrySRate, entryMrp]);

  const grossAmt = items.reduce((s, it) => s + it.value, 0);
  const pDiscTotal = items.reduce((s, it) => s + it.disc, 0);
  const schemeTotal = items.reduce((s, it) => s + it.scheme, 0);
  const taxTotal = items.reduce((s, it) => s + it.tax, 0);
  const rawNett = grossAmt - pDiscTotal - schemeTotal - (parseFloat(billDiscAmt) || 0) + taxTotal + (parseFloat(cartageTotal) || 0);
  const nettAmt = Math.round(rawNett * 100) / 100;
  const roff = nettAmt - rawNett;

  const handleNewInvoice = useCallback(() => {
    setRefNo(`${isReturn ? 'PR' : 'PI'}${savedList.length + 2}`);
    setInvNo('');
    setSupplierCode('');
    setSupplierName('');
    setAddr1('');
    setAddr2('');
    setAddr3('');
    setItems([]);
    setTab('info');
  }, [isReturn, savedList.length]);

  const handleSaveInvoice = useCallback(() => {
    if (items.length === 0) {
      void posAlert(isEnglish ? 'Add at least 1 product line item.' : 'குறைந்தது 1 பொருளைச் சேர்க்கவும்.', { title: isEnglish ? 'Validation' : 'சரிபார்ப்பு', tone: 'warning' });
      return;
    }
    const cleanKey = (invNo || refNo).trim().toUpperCase();
    const stNow = loadAdminStore();
    const alreadySavedInStore = isReturn
      ? (stNow.purchaseReturns || []).some(pr => pr.returnNo.toUpperCase() === refNo.trim().toUpperCase())
      : stNow.purchases.some(p => p.invoiceNo.toUpperCase() === cleanKey);
    if (alreadySavedInStore) {
      void posAlert(isEnglish ? `${refNo} is already posted to stock. Click New to record another entry.` : `${refNo} ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது.`, { title: isEnglish ? 'Already Saved' : 'ஏற்கனவே உள்ளது', tone: 'info' });
      return;
    }
    const rec: SavedPurchaseInvoice = {
      refNo,
      invNo,
      invDate,
      supplierCode,
      supplierName: supplierName || 'CASH SUPPLIER',
      addr1,
      addr2,
      addr3,
      items: [...items],
      nettAmount: nettAmt,
      paidAmount: parseFloat(paidAmt) || 0
    };
    setSavedList(prev => {
      const idx = prev.findIndex(x => x.refNo === rec.refNo);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = rec;
        return next;
      }
      return [rec, ...prev];
    });
    recordPosPurchaseToStore({
      refNo,
      invoiceNo: invNo || refNo,
      supplierCode,
      supplierName: supplierName || 'CASH SUPPLIER',
      totalAmount: nettAmt,
      paidAmount: parseFloat(paidAmt) || 0,
      isReturn,
      shopId,
      items: items.map(it => ({
        code: it.code,
        name: it.name,
        qty: it.qty,
        free: it.free,
        prate: it.prate,
        nvalue: it.nvalue
      }))
    });
    window.barakahFs?.appendTransaction({ type: isReturn ? 'PURCHASE_RETURN' : 'PURCHASE', refNo, nett: nettAmt });
    void posAlert(isEnglish ? `${refNo} saved & stock synced!` : `${refNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [refNo, invNo, invDate, supplierCode, supplierName, addr1, addr2, addr3, items, nettAmt, paidAmt, isReturn, shopId, isEnglish]);

  const handleDeleteInvoice = useCallback(() => {
    if (items.length > 0) {
      setItems(p => p.slice(0, -1));
    }
  }, [items.length]);

  const handleClosePurchase = React.useCallback(async () => {
    if (items.length > 0 && !(await posConfirm(isEnglish ? 'Close Purchase screen? Unsaved lines will be lost.' : 'கொள்முதல் திரையை மூடவா? சேமிக்காதவை அழியும்.', { title: isEnglish ? 'Close Purchase Screen' : 'கொள்முதல் திரை', danger: true }))) {
      return;
    }
    onClose();
  }, [items.length, isEnglish, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNewInvoice(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSaveInvoice(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); handleDeleteInvoice(); }
      else if (e.key === 'F4' && tab === 'list') {
        e.preventDefault();
        void posPrompt('Enter Date Filter (DD/MM/YYYY) or leave blank:', listFilterDate, { title: 'Date Filter', placeholder: 'DD/MM/YYYY' }).then(d => {
          if (d !== null) setListFilterDate(d.trim());
        });
      }
      else if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (showDropdown) { setShowDropdown(false); }
        else { void handleClosePurchase(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleNewInvoice, handleSaveInvoice, handleDeleteInvoice, handleClosePurchase, tab, listFilterDate, showDropdown]);

  const normalizeDateForMatch = (s: string) => {
    const dmy = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (dmy) return `${dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    return s.trim();
  };
  const normFilterDate = normalizeDateForMatch(listFilterDate);

  const filteredInvoices = savedList.filter(inv =>
    (!listFilterRef.trim() || inv.refNo.toLowerCase().includes(listFilterRef.trim().toLowerCase())) &&
    (!listFilterSupplier.trim() || inv.supplierName.toLowerCase().includes(listFilterSupplier.trim().toLowerCase())) &&
    (!normFilterDate || inv.invDate.includes(normFilterDate) || inv.invDate.includes(listFilterDate.trim()))
  );

  return (
    <div className="win-child-window maximized">
      <div className="win-child-titlebar">
        <span>{isReturn ? (isEnglish ? 'PURCHASE RETURN' : 'கொள்முதல் திரும்பல்') : (isEnglish ? 'PURCHASE INFORMATION' : 'கொள்முதல் விவரம்')}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={handleClosePurchase}>✕</button>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '4px 10px', background: '#ECE9D8', overflow: 'hidden' }}>
        {/* Header & Toolbar */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
          <span style={{ fontSize: 19, fontWeight: 'bold', color: '#CC0000' }}>
            {isReturn
              ? (isEnglish ? 'PURCHASE RETURN' : 'கொள்முதல் திரும்பல்')
              : (isEnglish ? 'PURCHASE INFORMATION' : 'கொள்முதல் விவரம்')}
          </span>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={handleNewInvoice} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={handleSaveInvoice} disabled={tab === 'list'} />
            <ToolbarButton icon="▲" en="Delete" ta="ரத்து" isEnglish={isEnglish} onClick={handleDeleteInvoice} disabled={items.length === 0 || tab === 'list'} />
            <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
            <ToolbarButton icon="▲" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#DC2626" onClick={handleClosePurchase} />
          </div>
        </div>

        {/* Tabs */}
        <div className="win-tabs-container">
          <div
            className={`win-tab ${tab === 'info' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'info' ? 'normal' : 'bold' }}
            onClick={() => setTab('info')}
          >
            {isEnglish ? 'Invoice Information' : 'பில் விவரம்'}
          </div>
          <div
            className={`win-tab ${tab === 'list' ? 'active' : ''}`}
            style={{ color: '#000080', fontWeight: tab === 'list' ? 'normal' : 'bold' }}
            onClick={() => setTab('list')}
          >
            {isEnglish ? 'Invoice List' : 'பட்டியல்'}
          </div>
        </div>

        {tab === 'info' ? (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: '6px 8px', background: '#ECE9D8', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {/* Top Header Info (Image 3) */}
            <div style={{ display: 'grid', gridTemplateColumns: '215px 150px 1fr', gap: 10, fontSize: 11, marginBottom: 4 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '88px 1fr', gap: '2px 4px', alignItems: 'center' }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>{isReturn ? 'Return No :' : 'Reference No:'}</b>
                <input className="win-input-classic" value={refNo} onChange={e => setRefNo(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Invoice Date :</b>
                <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={invDate} onChange={e => setInvDate(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>{isReturn ? 'Reference :' : 'Invoice No:'}</b>
                <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={invNo} onChange={e => setInvNo(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Supplier Code :</b>
                <input
                  className="win-input-classic"
                  value={supplierCode}
                  onChange={e => {
                    const vCode = e.target.value;
                    setSupplierCode(vCode);
                    const matched = storeVendors.find(v => v.code.toLowerCase() === vCode.trim().toLowerCase());
                    if (matched) {
                      setSupplierName(matched.name);
                      const parts = (matched.address || '').split('|').map(s => s.trim());
                      setAddr1(parts[0] || '');
                      setAddr2(parts[1] || '');
                      setAddr3(parts[2] || matched.phone || '');
                    }
                  }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '2px 0 22px 0' }}>
                <div style={{ textAlign: 'right', fontWeight: 'bold', color: '#CC0000', fontSize: 11.5 }}>{nettAmt.toFixed(2)}</div>
                <div style={{ color: '#CC0000', fontWeight: 'bold', fontSize: 11 }}>STOCK</div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '100px 1fr', gap: '2px 6px', alignItems: 'center' }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>Supplier Name</b>
                <div style={{ display: 'flex', gap: 4 }}>
                  <input className="win-input-classic" style={{ flex: 1, fontWeight: 'bold' }} value={supplierName} onChange={e => setSupplierName(e.target.value)} />
                  <select
                    className="win-input-classic"
                    style={{ width: 145 }}
                    value=""
                    onChange={e => {
                      const matched = storeVendors.find(v => v.code === e.target.value);
                      if (matched) {
                        setSupplierCode(matched.code);
                        setSupplierName(matched.name);
                        const parts = (matched.address || '').split('|').map(s => s.trim());
                        setAddr1(parts[0] || '');
                        setAddr2(parts[1] || '');
                        setAddr3(parts[2] || matched.phone || '');
                      }
                    }}
                  >
                    <option value="">Pick Supplier...</option>
                    {storeVendors.map(v => <option key={v.id} value={v.code}>{v.code} - {v.name}</option>)}
                  </select>
                </div>
                <b style={{ color: '#000080', textAlign: 'right' }}>Supplier Address</b>
                <input className="win-input-classic" value={addr1} onChange={e => setAddr1(e.target.value)} />
                <span />
                <input className="win-input-classic" value={addr2} onChange={e => setAddr2(e.target.value)} />
                <span />
                <input className="win-input-classic" value={addr3} onChange={e => setAddr3(e.target.value)} />
              </div>
            </div>

            {/* Product Group Box (Images 3 & 4) */}
            <fieldset style={{ flex: 1, border: '1px solid #A0A0A0', margin: 0, padding: '2px 6px 6px 6px', display: 'flex', flexDirection: 'column', position: 'relative', minHeight: 0 }}>
              <legend style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '0 4px', fontSize: 11.5 }}>
                <span style={{ color: '#CC0000', fontWeight: 'bold' }}>Product</span>
                <span style={{ color: '#000', fontWeight: 'bold' }}>Barcode :</span>
                <input
                  className="win-input-barcode-yellow"
                  style={{ width: 210, height: 19 }}
                  value={barcode}
                  onChange={e => setBarcode(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      const found = livePurchaseProducts.find(p => p.barcode === barcode.trim() || p.code === barcode.trim());
                      if (found) selectProductIntoEntry(found);
                    }
                  }}
                />
              </legend>

              {/* Entry Row 1 */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: isReturn
                    ? '72px 2.3fr 58px 48px 50px 58px 68px 104px'
                    : '68px 2.3fr 52px 46px 46px 56px 68px 72px 86px',
                  gap: 2,
                  fontSize: 10.5,
                  alignItems: 'end',
                  marginBottom: 2
                }}
              >
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Code</div>
                  <input
                    className="win-input-classic"
                    style={{ width: '100%' }}
                    value={entryCode}
                    onChange={e => setEntryCode(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        const found = livePurchaseProducts.find(p => p.code.toLowerCase() === entryCode.trim().toLowerCase());
                        if (found) selectProductIntoEntry(found);
                      }
                    }}
                  />
                </div>
                <div style={{ position: 'relative' }}>
                  <div style={{ color: '#000080', fontWeight: 'bold', paddingLeft: 14 }}>Name</div>
                  <input
                    className="win-input-classic"
                    style={{ width: '100%', fontWeight: 'bold' }}
                    value={entryName}
                    onChange={e => {
                      setEntryName(e.target.value);
                      setShowDropdown(e.target.value.trim().length > 0);
                      setDropdownIdx(0);
                    }}
                    onKeyDown={e => {
                      if (showDropdown && matchingProducts.length > 0) {
                        if (e.key === 'ArrowDown') { e.preventDefault(); setDropdownIdx(i => Math.min(matchingProducts.length - 1, i + 1)); }
                        else if (e.key === 'ArrowUp') { e.preventDefault(); setDropdownIdx(i => Math.max(0, i - 1)); }
                        else if (e.key === 'Enter') { e.preventDefault(); selectProductIntoEntry(matchingProducts[dropdownIdx]); }
                      } else if (e.key === 'Enter') {
                        handleAddLineItem();
                      }
                    }}
                  />
                </div>
                <div>
                  <div style={{ color: '#000', fontWeight: 'bold', textAlign: 'center' }}>STOCK</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryStock} onChange={e => setEntryStock(e.target.value)} />
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>QTY</div>
                  <input
                    ref={qtyInputRef}
                    className="win-input-classic"
                    style={{ width: '100%', fontWeight: 'bold' }}
                    value={entryQty}
                    onChange={e => setEntryQty(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleAddLineItem(); }}
                  />
                </div>
                <div>
                  <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>FREE</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryFree} onChange={e => setEntryFree(e.target.value)} />
                </div>
                <div>
                  <div style={{ color: '#000', fontWeight: 'bold', textAlign: 'center' }}>T.STOCK</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryTStock} onChange={e => setEntryTStock(e.target.value)} />
                </div>
                {!isReturn && (
                  <div>
                    <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>CARTAGE</div>
                    <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryCartage} onChange={e => setEntryCartage(e.target.value)} />
                  </div>
                )}
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>P.Rate</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryPRate} onChange={e => setEntryPRate(e.target.value)} />
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Discount Info</div>
                  <div style={{ display: 'flex', gap: 2 }}>
                    <input className="win-input-classic" style={{ width: '38%', fontWeight: 'bold' }} value={entryDiscPct} onChange={e => setEntryDiscPct(e.target.value)} />
                    <input className="win-input-classic" style={{ width: '62%', fontWeight: 'bold' }} value={entryDiscAmt} onChange={e => setEntryDiscAmt(e.target.value)} />
                  </div>
                </div>
              </div>

              {/* Entry Row 2 + Autocomplete Popup Anchor */}
              <div style={{ position: 'relative', marginBottom: 4 }}>
                {isReturn ? (
                  <div style={{ display: 'grid', gridTemplateColumns: '122px 96px 78px 124px 1fr', gap: 2, fontSize: 10.5, alignItems: 'end' }}>
                    <div>
                      <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Scheme Info</div>
                      <div style={{ display: 'flex', gap: 2 }}>
                        <input className="win-input-classic" style={{ width: '50%', fontWeight: 'bold' }} value={entryScheme1} onChange={e => setEntryScheme1(e.target.value)} />
                        <input className="win-input-classic" style={{ width: '50%', fontWeight: 'bold' }} value={entryScheme2} onChange={e => setEntryScheme2(e.target.value)} />
                      </div>
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>Amount</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryAmount} onChange={e => setEntryAmount(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>MRP</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryMrp} onChange={e => setEntryMrp(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>Tax Info</div>
                      <div style={{ display: 'flex', gap: 2 }}>
                        <input className="win-input-classic" style={{ width: '40%', fontWeight: 'bold' }} value={entryTaxPct} onChange={e => setEntryTaxPct(e.target.value)} />
                        <input className="win-input-classic" style={{ width: '60%', fontWeight: 'bold' }} value={entryTaxAmt} onChange={e => setEntryTaxAmt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') handleAddLineItem(); }} />
                      </div>
                    </div>
                    <div />
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: '1.35fr 1.25fr 0.55fr 0.95fr 0.95fr 0.55fr 0.95fr 1.1fr 0.85fr', gap: 2, fontSize: 10.5, alignItems: 'end' }}>
                    <div>
                      <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Scheme Info</div>
                      <div style={{ display: 'flex', gap: 2 }}>
                        <input className="win-input-classic" style={{ width: '50%', fontWeight: 'bold' }} value={entryScheme1} onChange={e => setEntryScheme1(e.target.value)} />
                        <input className="win-input-classic" style={{ width: '50%', fontWeight: 'bold' }} value={entryScheme2} onChange={e => setEntryScheme2(e.target.value)} />
                      </div>
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>Amount</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryAmount} onChange={e => setEntryAmount(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>S%</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entrySPct} onChange={e => setEntrySPct(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>S.Rate</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entrySRate} onChange={e => setEntrySRate(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>MRP</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryMrp} onChange={e => setEntryMrp(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>W%</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryWPct} onChange={e => setEntryWPct(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>W.Rate</div>
                      <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={entryWRate} onChange={e => setEntryWRate(e.target.value)} />
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>Tax Info</div>
                      <div style={{ display: 'flex', gap: 2 }}>
                        <input className="win-input-classic" style={{ width: '40%', fontWeight: 'bold' }} value={entryTaxPct} onChange={e => setEntryTaxPct(e.target.value)} />
                        <input className="win-input-classic" style={{ width: '60%', fontWeight: 'bold' }} value={entryTaxAmt} onChange={e => setEntryTaxAmt(e.target.value)} />
                      </div>
                    </div>
                    <div>
                      <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>NRate:</div>
                      <input
                        className="win-input-classic"
                        style={{ width: '100%', fontWeight: 'bold' }}
                        value={entryNRate}
                        onChange={e => setEntryNRate(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleAddLineItem(); }}
                      />
                    </div>
                  </div>
                )}

                {/* Product Autocomplete Overlay matching Image 4 (cyan rows, gray backdrop) */}
                {showDropdown && matchingProducts.length > 0 && (
                  <div
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      right: 0,
                      height: 195,
                      zIndex: 500,
                      background: '#808080',
                      border: '1px solid #404040',
                      overflowY: 'scroll'
                    }}
                  >
                    <table className="vanigam-grid" style={{ fontSize: 11 }}>
                      <thead>
                        <tr>
                          <th style={{ width: 65 }}>Code</th>
                          <th>Name</th>
                          <th style={{ width: 70 }}>MRP</th>
                          <th style={{ width: 70 }}>PRATE</th>
                          <th style={{ width: 70 }}>SRATE</th>
                          <th style={{ width: 55 }}>Stock</th>
                          <th style={{ width: 45 }}>Tax%</th>
                          <th style={{ width: 48 }}>Unit</th>
                        </tr>
                      </thead>
                      <tbody>
                        {matchingProducts.map((p, idx) => (
                          <tr
                            key={p.id}
                            onClick={() => selectProductIntoEntry(p)}
                            style={{ cursor: 'pointer' }}
                          >
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', textAlign: 'right', fontWeight: 'bold' }}>{p.code}</td>
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', fontWeight: 'bold' }}>{p.name}</td>
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', textAlign: 'right', fontWeight: 'bold' }}>{p.mrp.toFixed(2)}</td>
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', textAlign: 'right', fontWeight: 'bold' }}>{(p.wholesaleRate || p.rate).toFixed(2)}</td>
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', textAlign: 'right', fontWeight: 'bold' }}>{p.rate.toFixed(2)}</td>
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', textAlign: 'right', fontWeight: 'bold' }}>{p.currentStock}</td>
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', textAlign: 'right', fontWeight: 'bold' }}>0</td>
                            <td style={{ background: idx === dropdownIdx ? '#316AC5' : '#CCFFFF', color: idx === dropdownIdx ? '#FFF' : '#000', fontWeight: 'bold' }}>{p.unit}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Main 12-column Purchase Items Grid (Image 3) */}
              <div style={{ flex: 1, overflowY: 'auto', background: '#808080', border: '1px inset #808080' }}>
                <table className="vanigam-grid vanigam-grid-white">
                  <thead>
                    <tr>
                      <th style={{ width: '21%' }}>Product Name</th>
                      <th>Qty</th>
                      <th>Free</th>
                      <th>P.Rate</th>
                      <th>Value</th>
                      <th>Disc</th>
                      <th>Tax</th>
                      <th>S.Rate</th>
                      <th>MRP</th>
                      <th>Scheme</th>
                      <th>NRate</th>
                      {!isReturn && <th>NValue</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((it, i) => {
                      const updatePurchaseCell = (
                        field: 'name' | 'qty' | 'free' | 'prate' | 'disc' | 'tax' | 'srate' | 'mrp' | 'scheme',
                        raw: string
                      ) => {
                        setItems(prev =>
                          prev.map((row, idx) => {
                            if (idx !== i) return row;
                            if (field === 'name') return { ...row, name: raw };
                            const num = Math.max(0, parseFloat(raw) || 0);
                            const next = { ...row, [field]: num };
                            const value = next.prate * next.qty;
                            const nvalue = value - next.disc - next.scheme + next.tax;
                            const nrate = next.qty > 0 ? nvalue / next.qty : next.prate;
                            return { ...next, value, nvalue, nrate };
                          })
                        );
                      };
                      return (
                        <tr key={i}>
                          <td style={{ padding: 0 }}><input type="text" data-grid-cell="true" data-row={i} data-col={0} className="vanigam-grid-cell-input" value={it.name} onChange={e => updatePurchaseCell('name', e.target.value)} /></td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.qty} dataRow={i} dataCol={1} onCommit={v => updatePurchaseCell('qty', v)} /></td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.free} dataRow={i} dataCol={2} onCommit={v => updatePurchaseCell('free', v)} /></td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.prate} decimals={2} dataRow={i} dataCol={3} onCommit={v => updatePurchaseCell('prate', v)} /></td>
                          <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{it.value.toFixed(2)}</td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.disc} decimals={2} dataRow={i} dataCol={5} onCommit={v => updatePurchaseCell('disc', v)} /></td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.tax} decimals={2} dataRow={i} dataCol={6} onCommit={v => updatePurchaseCell('tax', v)} /></td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.srate} decimals={2} dataRow={i} dataCol={7} onCommit={v => updatePurchaseCell('srate', v)} /></td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.mrp} decimals={2} dataRow={i} dataCol={8} onCommit={v => updatePurchaseCell('mrp', v)} /></td>
                          <td style={{ padding: 0 }}><GridNumericInput value={it.scheme} decimals={2} dataRow={i} dataCol={9} onCommit={v => updatePurchaseCell('scheme', v)} /></td>
                          <td style={{ textAlign: 'right' }}>{it.nrate.toFixed(2)}</td>
                          {!isReturn && <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{it.nvalue.toFixed(2)}</td>}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Bottom Summary Strip (Image 3) */}
              <div style={{ display: 'grid', gridTemplateColumns: '64px 1fr 0.9fr 0.85fr 1.25fr 0.85fr 0.85fr 0.75fr 0.95fr 0.95fr', gap: 3, marginTop: 4, fontSize: 10.5 }}>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Products</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={items.length || ''} />
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Gross Amt</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={grossAmt.toFixed(2)} />
                </div>
                <div>
                  <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>P.Disc</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={pDiscTotal.toFixed(2)} />
                </div>
                <div>
                  <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>Scheme</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={schemeTotal.toFixed(2)} />
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Bill Discount</div>
                  <div style={{ display: 'flex', gap: 2 }}>
                    <input
                      className="win-input-classic"
                      style={{ width: '44%', fontWeight: 'bold' }}
                      value={billDiscPct}
                      onChange={e => {
                        const val = e.target.value;
                        setBillDiscPct(val);
                        const pct = parseFloat(val) || 0;
                        setBillDiscAmt(((grossAmt * pct) / 100).toFixed(2));
                      }}
                    />
                    <input
                      className="win-input-classic"
                      style={{ width: '56%', fontWeight: 'bold' }}
                      value={billDiscAmt}
                      onChange={e => {
                        setBillDiscPct('0');
                        setBillDiscAmt(e.target.value);
                      }}
                    />
                  </div>
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Tax Amt</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={taxTotal.toFixed(2)} />
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Cartage</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={cartageTotal} onChange={e => setCartageTotal(e.target.value)} />
                </div>
                <div>
                  <div style={{ color: '#CC0000', fontWeight: 'bold', textAlign: 'center' }}>ROFF</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={roff.toFixed(2)} />
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Nett Amt</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={nettAmt.toFixed(2)} />
                </div>
                <div>
                  <div style={{ color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>Paid Amt</div>
                  <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} value={paidAmt} onChange={e => setPaidAmt(e.target.value)} />
                </div>
              </div>
            </fieldset>
          </div>
        ) : (
          /* Invoice List tab matching Image 5 */
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 10, background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>Ref No:</label>
                <input type="text" className="win-input-classic" style={{ width: 95 }} value={listFilterRef} onChange={e => setListFilterRef(e.target.value)} />
              </div>
              <span
                style={{ fontWeight: 'bold', color: '#CC0000', cursor: 'pointer' }}
                onClick={async () => {
                  const d = await posPrompt('Enter Date Filter (DD/MM/YYYY) or leave blank:', listFilterDate, { title: 'Date Filter', placeholder: 'DD/MM/YYYY' });
                  if (d !== null) setListFilterDate(d.trim());
                }}
              >
                Press F4 for Date Selection{listFilterDate ? ` (${listFilterDate})` : ''}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontWeight: 'bold', color: '#000080' }}>Supplier Name :</label>
                <input type="text" className="win-input-classic" style={{ width: 175 }} value={listFilterSupplier} onChange={e => setListFilterSupplier(e.target.value)} />
              </div>
            </div>

            <div style={{ flex: 1, border: '1px inset #808080', background: '#808080', overflowY: 'auto' }}>
              <table className="vanigam-grid vanigam-grid-white" style={{ width: 'auto', minWidth: 660 }}>
                <thead>
                  <tr>
                    <th style={{ width: 75 }}>Ref No</th>
                    <th style={{ width: 70 }}>Inv No</th>
                    <th style={{ width: 85 }}>Inv Date</th>
                    <th style={{ width: 195 }}>Supplier Name</th>
                    <th style={{ width: 65 }}>Items</th>
                    <th style={{ width: 95 }}>Nett Amount</th>
                    <th style={{ width: 90 }}>Paid Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredInvoices.map(inv => (
                    <tr
                      key={inv.refNo}
                      style={{ cursor: 'pointer' }}
                      onClick={() => {
                        setRefNo(inv.refNo);
                        setInvNo(inv.invNo);
                        setInvDate(inv.invDate);
                        setSupplierCode(inv.supplierCode);
                        setSupplierName(inv.supplierName);
                        setAddr1(inv.addr1);
                        setAddr2(inv.addr2);
                        setAddr3(inv.addr3);
                        setItems([...inv.items]);
                        setPaidAmt(inv.paidAmount.toFixed(2));
                        setTab('info');
                      }}
                    >
                      <td style={{ fontWeight: 'bold' }}>{inv.refNo}</td>
                      <td>{inv.invNo}</td>
                      <td style={{ fontWeight: 'bold' }}>{inv.invDate}</td>
                      <td style={{ fontWeight: 'bold' }}>{inv.supplierName}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{inv.items.length}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{inv.nettAmount.toFixed(2)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{inv.paidAmount.toFixed(2)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td>&nbsp;</td><td></td><td></td><td></td><td></td><td></td><td></td>
                  </tr>
                  <tr>
                    <td></td>
                    <td></td>
                    <td></td>
                    <td style={{ fontWeight: 'bold' }}>Total</td>
                    <td></td>
                    <td style={{ textAlign: 'right', fontWeight: 'bold' }}>
                      {filteredInvoices.reduce((s, x) => s + x.nettAmount, 0).toFixed(2)}
                    </td>
                    <td style={{ textAlign: 'right', fontWeight: 'bold' }}>
                      {filteredInvoices.reduce((s, x) => s + x.paidAmount, 0).toFixed(2)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Footer legend */}
        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 'bold', color: '#000' }}>
          CTRL+N - New Record ; CTRL+S - Save Record ; CTRL+X - Delete Record ; ESC - Exit
          {!isReturn && <>&nbsp;&nbsp; ALT+P - New Product ;</>}
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   2b. VOUCHER ENTRY (Transactions -> Voucher Entry)
   ============================================================================ */
interface VoucherRecord {
  voucherNo: string;
  date: string;
  type: 'Payment' | 'Receipt' | 'Contra' | 'Journal';
  ledgerName: string;
  amount: string;
  narration: string;
}

export const VoucherEntryScreen: React.FC<ScreenProps & { onOpenLedger?: () => void }> = ({
  onClose,
  isEnglish,
  shopId,
  onOpenLedger
}) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const buildLedgerNames = () => {
    const st = loadAdminStore();
    const custom = (st.ledgers || []).map(l => l.name).filter(Boolean);
    const groups = (st.ledgerGroups || DEFAULT_LEDGER_GROUPS).map(g => g.name);
    return Array.from(new Set(['CASH', 'BANK ACCOUNT', 'RENT', 'SALARY', 'ELECTRICITY', 'TRANSPORT', 'SALES ACCOUNT', 'PURCHASE ACCOUNT', ...custom, ...groups]));
  };
  const [ledgerNames, setLedgerNames] = useState<string[]>(buildLedgerNames);
  const [vouchers, setVouchers] = useState<PosVoucherRecord[]>(() => loadAdminStore().vouchers || []);
  const [voucherNo, setVoucherNo] = useState(() => `V${(loadAdminStore().vouchers || []).length + 1}`);
  const [vDate, setVDate] = useState(() => localTodayStr());
  const [vType, setVType] = useState<PosVoucherRecord['type']>('Payment');
  const [debitLedger, setDebitLedger] = useState('CASH');
  const [creditLedger, setCreditLedger] = useState('RENT');
  const [amount, setAmount] = useState('0.00');
  const [chequeNo, setChequeNo] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => {
    const refresh = () => {
      setLedgerNames(buildLedgerNames());
      setVouchers(loadAdminStore().vouchers || []);
    };
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const handleNew = useCallback(() => {
    setVoucherNo(`V${vouchers.length + 1}`);
    setVDate(localTodayStr());
    setVType('Payment');
    setDebitLedger('CASH');
    setCreditLedger('RENT');
    setAmount('0.00');
    setChequeNo('');
    setNote('');
    setTab('info');
  }, [vouchers.length]);

  const handleSave = useCallback(() => {
    const amt = parseFloat(amount) || 0;
    if (!voucherNo.trim() || !debitLedger.trim() || !creditLedger.trim() || amt <= 0) {
      void posAlert(isEnglish ? 'Enter Voucher Code, Debit/Credit ledgers, and valid Amount.' : 'வவுச்சர் எண், பற்று/வரவு மற்றும் தொகையை உள்ளிடவும்.', { title: isEnglish ? 'Missing Fields' : 'தகவல் தேவை', tone: 'warning' });
      return;
    }
    const vRec: PosVoucherRecord = {
      id: `vch-${voucherNo.trim().toUpperCase()}`,
      voucherNo: voucherNo.trim().toUpperCase(),
      date: vDate,
      type: vType,
      debitLedger: debitLedger.trim(),
      creditLedger: creditLedger.trim(),
      amount: amt,
      chequeNo: chequeNo.trim() || undefined,
      note: note.trim() || undefined
    };
    upsertPosVoucherToStore(vRec, shopId);
    window.barakahFs?.appendTransaction({ txnType: 'VOUCHER', ...vRec });
    void posAlert(isEnglish ? `Voucher ${vRec.voucherNo} saved & synced!` : `வவுச்சர் ${vRec.voucherNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [voucherNo, vDate, vType, debitLedger, creditLedger, amount, chequeNo, note, shopId, isEnglish]);

  const handleDelete = useCallback(async () => {
    const clean = voucherNo.trim().toUpperCase();
    if (!clean) return;
    if (!(await posConfirm(isEnglish ? `Delete Voucher ${clean}?` : `வவுச்சர் ${clean} ஐ நீக்கவா?`, { title: isEnglish ? 'Delete Voucher' : 'வவுச்சர் நீக்கம்', danger: true }))) return;
    deletePosVoucherFromStore(clean);
    handleNew();
  }, [voucherNo, isEnglish, handleNew]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); void handleDelete(); }
      else if (e.altKey && e.key.toLowerCase() === 'l' && onOpenLedger) { e.preventDefault(); onOpenLedger(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleNew, handleSave, handleDelete, onOpenLedger, onClose]);

  return (
    <div className="win-child-window" style={{ width: 650, height: 450, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'Voucher Information' : 'வவுச்சர் விவரம்'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '10px 14px', background: '#ECE9D8', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <span style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>{isEnglish ? 'VOUCHER DETAILS' : 'வவுச்சர் விவரம்'}</span>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={handleNew} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={handleSave} disabled={tab === 'list'} />
            <ToolbarButton icon="🗑" en="Delete" ta="நீக்கு" isEnglish={isEnglish} color="#DC2626" onClick={() => void handleDelete()} />
            <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
            <ToolbarButton icon="▲" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#DC2626" onClick={onClose} />
          </div>
        </div>
        <div className="win-tabs-container">
          <div className={`win-tab ${tab === 'info' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('info')}>Voucher Details</div>
          <div className={`win-tab ${tab === 'list' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('list')}>Voucher List ({vouchers.length})</div>
        </div>
        <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 14, background: '#ECE9D8', overflowY: 'auto' }}>
          {tab === 'info' ? (
            <div style={{ border: '1px solid #A0A0A0', padding: '16px 26px', background: '#ECE9D8' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '115px 1fr', gap: '7px 10px', alignItems: 'center', fontSize: 11.5 }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>Voucher Code</b>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <input className="win-input-classic" style={{ width: 110, fontWeight: 'bold' }} value={voucherNo} onChange={e => setVoucherNo(e.target.value)} />
                  <b style={{ color: '#000080' }}>Type</b>
                  <select className="win-input-classic" style={{ width: 120 }} value={vType} onChange={e => setVType(e.target.value as PosVoucherRecord['type'])}>
                    <option value="Payment">Payment</option>
                    <option value="Receipt">Receipt</option>
                    <option value="Contra">Contra</option>
                    <option value="Journal">Journal</option>
                  </select>
                </div>
                <b style={{ color: '#000080', textAlign: 'right' }}>Date</b>
                <input type="date" className="win-input-classic" style={{ width: 140, fontWeight: 'bold' }} value={vDate} onChange={e => setVDate(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Debit</b>
                <select className="win-input-classic" style={{ fontWeight: 'bold' }} value={debitLedger} onChange={e => setDebitLedger(e.target.value)}>
                  {ledgerNames.map(n => <option key={`dr-${n}`} value={n}>{n}</option>)}
                </select>
                <b style={{ color: '#000080', textAlign: 'right' }}>Credit</b>
                <select className="win-input-classic" style={{ fontWeight: 'bold' }} value={creditLedger} onChange={e => setCreditLedger(e.target.value)}>
                  {ledgerNames.map(n => <option key={`cr-${n}`} value={n}>{n}</option>)}
                </select>
                <b style={{ color: '#000080', textAlign: 'right' }}>Amount</b>
                <input className="win-input-barcode-yellow" style={{ width: 130, fontWeight: 'bold' }} value={amount} onChange={e => setAmount(e.target.value)} />
                <b style={{ color: '#CC0000', textAlign: 'right' }}>Chk/Ref No:</b>
                <input className="win-input-classic" style={{ width: 170 }} value={chequeNo} onChange={e => setChequeNo(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right', alignSelf: 'start', paddingTop: 3 }}>Note</b>
                <textarea className="win-input-classic" style={{ height: 48, resize: 'none' }} value={note} onChange={e => setNote(e.target.value)} />
              </div>
            </div>
          ) : (
            <div style={{ height: '100%', border: '1px inset #808080', background: '#FFFFFF', overflowY: 'auto' }}>
              <table className="vanigam-grid vanigam-grid-white">
                <thead>
                  <tr><th style={{ width: 70 }}>No</th><th style={{ width: 90 }}>Date</th><th style={{ width: 75 }}>Type</th><th>Debit</th><th>Credit</th><th style={{ width: 95, textAlign: 'right' }}>Amount</th></tr>
                </thead>
                <tbody>
                  {vouchers.map(v => (
                    <tr
                      key={v.voucherNo}
                      style={{ cursor: 'pointer' }}
                      onClick={() => {
                        setVoucherNo(v.voucherNo);
                        setVDate(v.date);
                        setVType(v.type);
                        setDebitLedger(v.debitLedger);
                        setCreditLedger(v.creditLedger);
                        setAmount(v.amount.toFixed(2));
                        setChequeNo(v.chequeNo || '');
                        setNote(v.note || '');
                        setTab('info');
                      }}
                    >
                      <td><b>{v.voucherNo}</b></td><td>{v.date}</td><td>{v.type}</td><td>{v.debitLedger}</td><td>{v.creditLedger}</td><td style={{ textAlign: 'right', fontWeight: 'bold' }}>{v.amount.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 'bold', display: 'flex', gap: 14 }}>
          <span>CTRL+N - New Record ; CTRL+S - Save Record ; CTRL+X - Delete Record ; ESC - Exit</span>
          {onOpenLedger && (
            <span style={{ color: '#000080', cursor: 'pointer', textDecoration: 'underline' }} onClick={onOpenLedger}>
              ALT+L - New Ledger
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   2c. REDEEM POINTS (Transactions -> Redeem Points)
   ============================================================================ */
export const RedeemPointsScreen: React.FC<ScreenProps> = ({ onClose, isEnglish }) => {
  const liveCustomers = getSharedCustomersForPos();
  const defaultCust = liveCustomers[1] || liveCustomers[0] || { code: 'F1', name: 'CASH', points: 0, balance: 0, phone1: '' };
  const [redeemNo, setRedeemNo] = useState('RP1');
  const [date, setDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [custCode, setCustCode] = useState(defaultCust.code);
  const [custName, setCustName] = useState(defaultCust.name);
  const [availPoints, setAvailPoints] = useState(String(defaultCust.points || 0));
  const [redeemPts, setRedeemPts] = useState('0');
  const [remarks, setRemarks] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const avail = parseFloat(availPoints) || 0;
  const rPts = parseFloat(redeemPts) || 0;
  const balancePts = Math.max(0, avail - rPts);

  const handleSave = () => {
    if (rPts <= 0 || rPts > avail) {
      void posAlert(isEnglish ? 'Enter valid points to redeem.' : 'செல்லுபடியாகும் புள்ளிகளை உள்ளிடவும்.', { title: isEnglish ? 'Invalid Points' : 'தவறான புள்ளிகள்', tone: 'warning' });
      return;
    }
    const existing = loadAdminStore().customers.find(c => c.code.toUpperCase() === custCode.toUpperCase());
    if (existing) {
      upsertCustomerInStore({ ...existing, points: balancePts });
    } else {
      const seedCust = getSharedCustomersForPos().find(c => c.code.toUpperCase() === custCode.toUpperCase());
      if (seedCust) {
        upsertCustomerInStore({ ...seedCust, points: balancePts });
      }
    }
    setAvailPoints(String(balancePts));
    setRedeemPts('0');
    window.barakahFs?.appendTransaction({ type: 'REDEEM_POINTS', redeemNo, custCode, points: rPts });
    void posAlert(isEnglish ? `Redeemed ${rPts} points for ${custName}!` : `${rPts} புள்ளிகள் மீட்கப்பட்டன!`, { title: isEnglish ? 'Points Redeemed' : 'புள்ளிகள் மீட்கப்பட்டன', tone: 'success' });
  };

  return (
    <div className="win-child-window" style={{ width: 580, height: 390, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'REDEEM POINTS' : 'புள்ளிகள் மீட்பு'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '10px 14px', background: '#ECE9D8' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <span style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>{isEnglish ? 'REDEEM POINTS' : 'புள்ளிகள் மீட்பு'}</span>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={() => { setRedeemPts('0'); setRemarks(''); }} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={handleSave} />
            <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
            <ToolbarButton icon="▲" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#DC2626" onClick={onClose} />
          </div>
        </div>
        <div style={{ flex: 1, border: '1px solid #A0A0A0', padding: '18px 28px', background: '#ECE9D8' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '130px 1fr', gap: '7px 10px', alignItems: 'center', fontSize: 11.5 }}>
            <b style={{ color: '#000080', textAlign: 'right' }}>Redeem No :</b>
            <input className="win-input-classic" style={{ width: 115 }} value={redeemNo} onChange={e => setRedeemNo(e.target.value)} />
            <b style={{ color: '#000080', textAlign: 'right' }}>Date :</b>
            <input className="win-input-classic" style={{ width: 115 }} value={date} onChange={e => setDate(e.target.value)} />
            <b style={{ color: '#000080', textAlign: 'right' }}>Customer Code :</b>
            <select
              className="win-input-classic"
              style={{ width: 140 }}
              value={custCode}
              onChange={e => {
                const c = liveCustomers.find(x => x.code === e.target.value);
                setCustCode(e.target.value);
                if (c) { setCustName(c.name); setAvailPoints(String(c.points || 0)); }
              }}
            >
              {liveCustomers.map(c => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
            <b style={{ color: '#000080', textAlign: 'right' }}>Customer Name :</b>
            <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={custName} onChange={e => setCustName(e.target.value)} />
            <b style={{ color: '#000080', textAlign: 'right' }}>Available Points :</b>
            <input className="win-input-classic" style={{ width: 115, fontWeight: 'bold' }} readOnly value={availPoints} />
            <b style={{ color: '#CC0000', textAlign: 'right' }}>Redeem Points :</b>
            <input className="win-input-barcode-yellow" style={{ width: 115 }} value={redeemPts} onChange={e => setRedeemPts(e.target.value)} />
            <b style={{ color: '#000080', textAlign: 'right' }}>Balance Points :</b>
            <input className="win-input-classic" style={{ width: 115, fontWeight: 'bold' }} readOnly value={balancePts.toFixed(0)} />
            <b style={{ color: '#000080', textAlign: 'right' }}>Remarks :</b>
            <input className="win-input-classic" value={remarks} onChange={e => setRemarks(e.target.value)} />
          </div>
        </div>
        <div style={{ marginTop: 6, fontSize: 11, fontWeight: 'bold' }}>ESC - Exit</div>
      </div>
    </div>
  );
};

/* ============================================================================
   3. RECEIPT & PAYMENT INFORMATION (Slides 43 & 45 / image44 & image46)
   ============================================================================ */
export const ReceiptPaymentScreen: React.FC<ScreenProps & { mode: 'receipt' | 'payment' }> = ({ onClose, isEnglish, mode, shopId }) => {
  const isRec = mode === 'receipt';
  const [tab, setTab] = useState<'details' | 'list'>('details');
  const [storeTick, setStoreTick] = useState(0);

  useEffect(() => {
    const refresh = () => setStoreTick(t => t + 1);
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const currentStore = React.useMemo(() => loadAdminStore(), [storeTick]);
  const liveCusts = getSharedCustomersForPos();
  const liveVendors = currentStore.vendors || [];
  const defCust = liveCusts[1] || liveCusts[0] || { code: 'F1', name: 'CASH', balance: 0 };
  const [docNo, setDocNo] = useState(() =>
    isRec ? `R${(loadAdminStore().customerPayments || []).length + 1}` : `P${(loadAdminStore().vendorPayments || []).length + 1}`
  );
  const [payDate, setPayDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [partyCode, setPartyCode] = useState(isRec ? defCust.code : (liveVendors[0]?.code || 'S1'));
  const [partyName, setPartyName] = useState(isRec ? defCust.name : (liveVendors[0]?.name || 'Supplier'));
  const [partyAddr, setPartyAddr] = useState(isRec ? '' : (liveVendors[0]?.address || ''));
  const [amount, setAmount] = useState('0.00');
  const [payMode, setPayMode] = useState<'CASH' | 'UPI' | 'CARD' | 'BANK'>('CASH');
  const [chequeNo, setChequeNo] = useState('');
  const [infoNote, setInfoNote] = useState('');

  const partyBalance = React.useMemo(() => {
    if (isRec) {
      const c = liveCusts.find(x => x.code.toUpperCase() === partyCode.trim().toUpperCase());
      return c ? c.balance : 0;
    }
    const v = liveVendors.find(x => x.code.toUpperCase() === partyCode.trim().toUpperCase());
    return v ? v.balanceDue : 0;
  }, [isRec, liveCusts, liveVendors, partyCode]);

  const unpaidPurchases = React.useMemo(() => {
    if (isRec) return [];
    const matchedV = liveVendors.find(v => v.code.toUpperCase() === partyCode.trim().toUpperCase());
    return (currentStore.purchases || [])
      .filter(p => !matchedV || p.vendorId === matchedV.id || p.vendorName.toLowerCase() === matchedV.name.toLowerCase())
      .map(p => ({
        no: p.invoiceNo,
        date: p.date,
        total: p.totalAmount,
        balance: Math.max(0, p.totalAmount - p.paidAmount)
      }))
      .slice(0, 15);
  }, [isRec, currentStore.purchases, liveVendors, partyCode]);

  const selectPartyByCode = (codeVal: string) => {
    setPartyCode(codeVal);
    if (isRec) {
      const c = liveCusts.find(x => x.code.toUpperCase() === codeVal.trim().toUpperCase());
      if (c) {
        setPartyName(c.name);
        if (c.balance > 0) setAmount(c.balance.toFixed(2));
      }
    } else {
      const v = liveVendors.find(x => x.code.toUpperCase() === codeVal.trim().toUpperCase());
      if (v) {
        setPartyName(v.name);
        setPartyAddr(v.address || '');
        if (v.balanceDue > 0) setAmount(v.balanceDue.toFixed(2));
      }
    }
  };

  const handleSave = useCallback(() => {
    const numAmt = parseFloat(amount) || 0;
    if (numAmt <= 0 || !partyCode.trim()) {
      void posAlert(isEnglish ? 'Enter Party Code and valid Amount (> 0).' : 'குறியீடு மற்றும் தொகையை உள்ளிடவும்.', { title: isEnglish ? 'Validation' : 'சரிபார்ப்பு', tone: 'warning' });
      return;
    }
    if (isRec) {
      const cust = liveCusts.find(c => c.code.toUpperCase() === partyCode.trim().toUpperCase());
      if (cust) {
        const check = validateExactSettlementAmount(numAmt, cust.balance);
        if (!check.ok) {
          void posAlert(check.error, { title: isEnglish ? 'Overpayment Rejected' : 'அதிகப்படியான தொகை', tone: 'warning' });
          return;
        }
      }
      const res = recordPosReceiptToStore({
        customerCode: partyCode.trim().toUpperCase(),
        amount: numAmt,
        method: payMode === 'CARD' ? 'CARD' : payMode === 'UPI' || payMode === 'BANK' ? 'UPI' : 'CASH',
        shopId,
        note: `${docNo}${chequeNo ? ` · Ref:${chequeNo}` : ''}${infoNote ? ` · ${infoNote}` : ''}`
      });
      if (!res.ok) {
        void posAlert(res.error, { title: isEnglish ? 'Receipt Rejected' : 'ரசீது நிராகரிக்கப்பட்டது', tone: 'warning' });
        return;
      }
    } else {
      const vend = liveVendors.find(v => v.code.toUpperCase() === partyCode.trim().toUpperCase());
      if (vend) {
        const vCheck = validateExactSettlementAmount(numAmt, vend.balanceDue);
        if (!vCheck.ok) {
          void posAlert(vCheck.error, { title: isEnglish ? 'Overpayment Rejected' : 'அதிகப்படியான தொகை', tone: 'warning' });
          return;
        }
      }
      const vRes = recordPosVendorPaymentToStore({
        paymentNo: docNo.trim().toUpperCase(),
        vendorCode: partyCode.trim().toUpperCase(),
        vendorName: partyName.trim(),
        amount: numAmt,
        method: payMode === 'BANK' || payMode === 'CARD' ? 'BANK' : payMode === 'UPI' ? 'UPI' : 'CASH',
        note: `${docNo}${chequeNo ? ` · Chq:${chequeNo}` : ''}${infoNote ? ` · ${infoNote}` : ''}`
      });
      if (!vRes.ok) {
        void posAlert(vRes.error, { title: isEnglish ? 'Payment Rejected' : 'கட்டணம் நிராகரிக்கப்பட்டது', tone: 'warning' });
        return;
      }
    }
    window.barakahFs?.appendTransaction({ type: mode.toUpperCase(), docNo, partyCode, amount: numAmt });
    void posAlert(isEnglish ? `${docNo} saved & synced!` : `${docNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [amount, partyCode, partyName, isRec, payMode, docNo, chequeNo, infoNote, mode, isEnglish, shopId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'p') { e.preventDefault(); window.print(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleSave, onClose]);

  return (
    <div className="win-child-window" style={{ width: 740, height: 500, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isRec ? (isEnglish ? 'RECEIPT INFORMATION' : 'ரசீது தகவல்') : (isEnglish ? 'PAYMENT INFORMATION' : 'பணம் செலுத்தல்')}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 10, background: '#ECE9D8', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <div style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>
            {isRec ? (isEnglish ? 'RECEIPT DETAILS' : 'ரசீது விவரம்') : (isEnglish ? 'PAYMENT INFORMATION' : 'பணம் செலுத்தல் விவரம்')}
          </div>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={() => { setAmount('0.00'); setChequeNo(''); setInfoNote(''); setTab('details'); }} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={handleSave} disabled={tab === 'list'} />
            <ToolbarButton icon="▲" en="Delete" ta="ரத்து" isEnglish={isEnglish} color="#DC2626" onClick={() => setAmount('0.00')} />
            <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
            <ToolbarButton icon="🛑" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#B91C1C" onClick={onClose} />
          </div>
        </div>

        <div className="win-tabs-container">
          <div className={`win-tab ${tab === 'details' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('details')}>
            {isRec ? 'Receipt Details' : 'Payment Details'}
          </div>
          <div className={`win-tab ${tab === 'list' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('list')}>
            {isRec ? `Receipt List (${(currentStore.customerPayments || []).length})` : `Payment List (${(currentStore.vendorPayments || []).length})`}
          </div>
        </div>

        {tab === 'details' ? (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 12, display: 'grid', gridTemplateColumns: isRec ? '1fr' : '1fr 270px', gap: 12, overflowY: 'auto' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '125px 1fr', gap: 5, fontSize: 11.5, alignItems: 'center', alignContent: 'start' }}>
              <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Total Balance' : 'மொத்த பாக்கி'}</b>
              <span style={{ fontSize: 20, fontWeight: 'bold', color: '#CC0000' }}>{partyBalance.toFixed(2)}</span>

              <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? 'Receipt No' : 'Payment No'}</b>
              <input className="win-input-classic" style={{ width: 120 }} value={docNo} onChange={e => setDocNo(e.target.value)} />

              <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? 'Customer Code' : 'Supplier Code'}</b>
              <div style={{ display: 'flex', gap: 4 }}>
                <input className="win-input-classic" style={{ width: 90 }} value={partyCode} onChange={e => selectPartyByCode(e.target.value)} />
                <select className="win-input-classic" style={{ flex: 1 }} value={partyCode} onChange={e => selectPartyByCode(e.target.value)}>
                  {isRec
                    ? liveCusts.map(c => <option key={c.code} value={c.code}>{c.code} - {c.name} (₹{c.balance.toFixed(2)})</option>)
                    : liveVendors.map(v => <option key={v.id} value={v.code}>{v.code} - {v.name} (₹{v.balanceDue.toFixed(2)})</option>)}
                </select>
              </div>

              <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? 'Customer Address' : 'Supplier Address'}</b>
              <input className="win-input-classic" value={partyAddr ? `${partyName} (${partyAddr})` : partyName} onChange={e => setPartyName(e.target.value)} />

              <b style={{ color: '#000080', textAlign: 'right' }}>Payment Mode</b>
              <select className="win-input-classic" value={payMode} onChange={e => setPayMode(e.target.value as 'CASH' | 'UPI' | 'CARD' | 'BANK')}>
                <option value="CASH">CASH</option>
                <option value="UPI">UPI</option>
                <option value="CARD">CARD</option>
                <option value="BANK">CHEQUE / NEFT</option>
              </select>

              <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? 'Received Amount' : 'Amount Paid'}</b>
              <input className="win-input-barcode-yellow" style={{ width: 130, fontWeight: 'bold' }} value={amount} onChange={e => setAmount(e.target.value)} />

              <b style={{ color: '#000080', textAlign: 'right' }}>Information</b>
              <textarea className="win-input-classic" style={{ height: 42 }} value={infoNote} onChange={e => setInfoNote(e.target.value)} />

              <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? 'Receipt Date' : 'Payment Date'}</b>
              <input className="win-input-classic" style={{ width: 120 }} value={payDate} onChange={e => setPayDate(e.target.value)} />

              <b style={{ color: '#000080', textAlign: 'right' }}>Cheque No :</b>
              <input className="win-input-classic" style={{ width: 150 }} value={chequeNo} onChange={e => setChequeNo(e.target.value)} />
            </div>

            {!isRec && (
              <div style={{ border: '1px inset #808080', background: '#808080', height: 210, overflowY: 'auto' }}>
                <table className="vanigam-grid vanigam-grid-white">
                  <thead>
                    <tr><th>No.</th><th>Date</th><th style={{ textAlign: 'right' }}>Total</th><th style={{ textAlign: 'right' }}>Balance</th></tr>
                  </thead>
                  <tbody>
                    {unpaidPurchases.length === 0 ? (
                      <tr><td colSpan={4} style={{ textAlign: 'center', color: '#6B7280', padding: 12 }}>No purchase bills</td></tr>
                    ) : (
                      unpaidPurchases.map((p, idx) => (
                        <tr key={idx} style={{ cursor: 'pointer' }} onClick={() => setAmount(p.balance > 0 ? p.balance.toFixed(2) : p.total.toFixed(2))}>
                          <td><b>{p.no}</b></td>
                          <td>{p.date}</td>
                          <td style={{ textAlign: 'right' }}>{p.total.toFixed(2)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{p.balance.toFixed(2)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
          <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', background: '#FFFFFF', overflowY: 'auto' }}>
            <table className="vanigam-grid vanigam-grid-white">
              <thead>
                <tr><th>Date</th><th>Party</th><th>Method</th><th>Note</th><th style={{ textAlign: 'right' }}>Amount</th><th style={{ textAlign: 'right' }}>Balance After</th></tr>
              </thead>
              <tbody>
                {(isRec
                  ? (currentStore.customerPayments || []).map(p => ({ id: p.id, date: p.date, party: p.customerName, method: p.method, note: p.note, amt: p.amount, bal: p.balanceAfter }))
                  : (currentStore.vendorPayments || []).map(v => ({ id: v.id, date: v.date, party: v.vendorName, method: v.method, note: v.note, amt: v.amount, bal: v.balanceAfter }))
                ).map(row => (
                  <tr key={row.id}>
                    <td>{row.date}</td>
                    <td><b>{row.party}</b></td>
                    <td>{row.method}</td>
                    <td>{row.note}</td>
                    <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{row.amt.toFixed(2)}</td>
                    <td style={{ textAlign: 'right' }}>{row.bal.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 'bold' }}>
          CTRL+N - New Record ; CTRL+S - Save Record ; CTRL+X - Delete Record ; ESC - Exit ; Ctrl+P-Print
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   4. STOCK CONVERSION & STOCK UPDATE (Slides 48-49 / image49 & image50)
   ============================================================================ */
export const StockUtilityScreen: React.FC<ScreenProps & { mode: 'conversion' | 'update' }> = ({ onClose, isEnglish, mode, shopId }) => {
  const isConv = mode === 'conversion';
  const [storeTick, setStoreTick] = useState(0);

  useEffect(() => {
    const refresh = () => setStoreTick(t => t + 1);
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  const liveProducts = React.useMemo(() => getSharedProductsForPos(shopId).filter(p => !p.variantId), [shopId, storeTick]);
  const [convTab, setConvTab] = useState<'info' | 'list'>('info');
  const [convCode, setConvCode] = useState(() => `PC${(loadAdminStore().stockConversions || []).length + 1}`);
  const [convDate, setConvDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [fromProd, setFromProd] = useState(() => liveProducts[0]);
  const [toProd, setToProd] = useState(() => liveProducts[1] || liveProducts[0]);
  const [convertQty, setConvertQty] = useState('1');
  const [targetQty, setTargetQty] = useState('1');

  // Stock Update mode state
  const [prod, setProd] = useState(() => liveProducts[0]);
  const [stock, setStock] = useState(() => String(liveProducts[0]?.currentStock ?? 0));
  const [retailRate, setRetailRate] = useState(() => (liveProducts[0]?.rate ?? 0).toFixed(2));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (isConv) {
    const fQty = Math.max(0, parseFloat(convertQty) || 0);
    const tQty = Math.max(0, parseFloat(targetQty) || 0);
    const convHistory = loadAdminStore().stockConversions || [];

    const handleSaveConv = () => {
      if (!fromProd || !toProd || fQty <= 0 || tQty <= 0) {
        void posAlert(isEnglish ? 'Select Source/Target products and valid conversion quantities.' : 'சரியான பொருட்கள் மற்றும் அளவுகளை உள்ளிடவும்.', { title: 'Validation', tone: 'warning' });
        return;
      }
      if (fromProd.id === toProd.id) {
        void posAlert(isEnglish ? 'Source and Target product must be different.' : 'இரண்டும் வெவ்வேறு பொருட்களாக இருக்க வேண்டும்.', { title: 'Validation', tone: 'warning' });
        return;
      }
      recordPosStockConversionToStore({
        code: convCode,
        fromProductId: fromProd.id,
        toProductId: toProd.id,
        fromQty: fQty,
        toQty: tQty,
        shopId
      });
      void posAlert(isEnglish ? `Stock conversion ${convCode} saved & synced!` : `சரக்கு மாற்றம் ${convCode} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Converted' : 'சேமிக்கப்பட்டது', tone: 'success' });
    };

    return (
      <div className="win-child-window" style={{ width: 640, height: 420, margin: 'auto' }}>
        <div className="win-child-titlebar">
          <span>{isEnglish ? 'STOCK TRANSFER / CONVERSION' : 'சரக்கு மாற்றம்'}</span>
          <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
        </div>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 12, background: '#ECE9D8', overflow: 'hidden' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span style={{ fontSize: 18, fontWeight: 'bold', color: '#000' }}>STOCK CONVERSION</span>
            <div className="action-buttons-box">
              <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={() => { setConvCode(`PC${convHistory.length + 2}`); setConvertQty('1'); setTargetQty('1'); setConvTab('info'); }} />
              <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={handleSaveConv} disabled={convTab === 'list'} />
              <ToolbarButton icon="🛑" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#B91C1C" onClick={onClose} />
            </div>
          </div>

          <div className="win-tabs-container">
            <div className={`win-tab ${convTab === 'info' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setConvTab('info')}>INFORMATION</div>
            <div className={`win-tab ${convTab === 'list' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setConvTab('list')}>LIST ({convHistory.length})</div>
          </div>

          {convTab === 'info' ? (
            <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: '14px 20px', background: '#ECE9D8', overflowY: 'auto' }}>
              <div style={{ border: '1px solid #A0A0A0', padding: '14px 20px', display: 'grid', gridTemplateColumns: '110px 1fr 70px 1fr', gap: '8px 8px', alignItems: 'center', fontSize: 11.5 }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>Code :</b>
                <input className="win-input-classic" value={convCode} onChange={e => setConvCode(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Date :</b>
                <input className="win-input-classic" value={convDate} onChange={e => setConvDate(e.target.value)} />

                <b style={{ color: '#000080', textAlign: 'right' }}>Source Code :</b>
                <select
                  className="win-input-classic"
                  value={fromProd?.id || ''}
                  onChange={e => setFromProd(liveProducts.find(x => x.id === e.target.value) || liveProducts[0])}
                >
                  {liveProducts.map(p => <option key={p.id} value={p.id}>{p.code} - {p.name}</option>)}
                </select>
                <b style={{ color: '#000080', textAlign: 'right' }}>Deduct :</b>
                <input type="number" step="0.001" className="win-input-barcode-yellow" value={convertQty} onChange={e => setConvertQty(e.target.value)} />

                <b style={{ color: '#000080', textAlign: 'right' }}>Stock :</b>
                <input className="win-input-classic" readOnly value={fromProd?.currentStock ?? 0} />
                <b style={{ color: '#CC0000', textAlign: 'right' }}>C.Stock :</b>
                <input className="win-input-classic" style={{ color: '#CC0000', fontWeight: 'bold' }} readOnly value={Math.max(0, (fromProd?.currentStock ?? 0) - fQty).toFixed(3)} />

                <b style={{ color: '#CC0000', textAlign: 'right' }}>Target Code :</b>
                <select
                  className="win-input-classic"
                  value={toProd?.id || ''}
                  onChange={e => setToProd(liveProducts.find(x => x.id === e.target.value) || liveProducts[0])}
                >
                  {liveProducts.map(p => <option key={p.id} value={p.id}>{p.code} - {p.name}</option>)}
                </select>
                <b style={{ color: '#CC0000', textAlign: 'right' }}>Add Qty :</b>
                <input type="number" step="0.001" className="win-input-barcode-yellow" value={targetQty} onChange={e => setTargetQty(e.target.value)} />

                <b style={{ color: '#CC0000', textAlign: 'right' }}>Stock :</b>
                <input className="win-input-classic" readOnly value={toProd?.currentStock ?? 0} />
                <b style={{ color: '#CC0000', textAlign: 'right' }}>C.Stock :</b>
                <input className="win-input-classic" style={{ color: '#059669', fontWeight: 'bold' }} readOnly value={((toProd?.currentStock ?? 0) + tQty).toFixed(3)} />
              </div>
            </div>
          ) : (
            <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', background: '#FFFFFF', overflowY: 'auto' }}>
              <table className="vanigam-grid vanigam-grid-white">
                <thead>
                  <tr><th>Code</th><th>Date</th><th>From Product</th><th style={{ textAlign: 'right' }}>Deducted</th><th>To Product</th><th style={{ textAlign: 'right' }}>Added</th></tr>
                </thead>
                <tbody>
                  {convHistory.map(c => (
                    <tr key={c.id}>
                      <td><b>{c.code}</b></td>
                      <td>{c.date}</td>
                      <td>{c.fromCode} - {c.fromName}</td>
                      <td style={{ textAlign: 'right', color: '#B91C1C' }}>-{c.fromQty}</td>
                      <td>{c.toCode} - {c.toName}</td>
                      <td style={{ textAlign: 'right', color: '#059669', fontWeight: 'bold' }}>+{c.toQty}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    );
  }

  const totalVal = (parseFloat(stock) || 0) * (parseFloat(retailRate) || 0);

  return (
    <div className="win-child-window" style={{ width: 560, height: 400, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'Stock Update' : 'சரக்கு புதுப்பிப்பு'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 12, background: '#ECE9D8' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <span style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>
            {isEnglish ? 'Stock Update' : 'சரக்கு புதுப்பிப்பு'}
          </span>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={async () => {
              if (!(await posConfirm(isEnglish ? 'Reset stock quantity to 0?' : 'இருப்பு எண்ணிக்கையை 0 ஆக மாற்றவா?', { title: isEnglish ? 'Reset Stock' : 'இருப்பு மீட்டமைப்பு', danger: true }))) return;
              setStock('0');
            }} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={() => {
              recordPosStockAdjustToStore({
                productId: prod.baseProductId || prod.id,
                newStock: parseFloat(stock) || 0,
                newRate: parseFloat(retailRate) || prod.rate,
                shopId
              });
              void posAlert(isEnglish ? 'Stock updated!' : 'சரக்கு புதுப்பிக்கப்பட்டது!', { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
            }} />
            <ToolbarButton icon="🛑" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#B91C1C" onClick={onClose} />
          </div>
        </div>

        <div style={{ flex: 1, border: '1px solid #808080', padding: 14, display: 'grid', gridTemplateColumns: '125px 1fr', gap: 6, fontSize: 11.5, alignItems: 'center', alignContent: 'start' }}>
          <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Product Code :' : 'பொருள் எண் :'}</b>
          <div style={{ display: 'flex', gap: 6 }}>
            <select className="win-input-classic" style={{ width: 90 }} value={prod?.code || ''} onChange={e => {
              const p = liveProducts.find(x => x.code === e.target.value) || liveProducts[0];
              if (!p) return;
              setProd(p); setStock(String(p.currentStock)); setRetailRate(p.rate.toFixed(2));
            }}>
              {liveProducts.map(p => <option key={p.id} value={p.code}>{p.code}</option>)}
            </select>
            <input className="win-input-barcode-yellow" style={{ flex: 1 }} readOnly value={prod.barcode} />
          </div>

          <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Product Name :' : 'பொருள் பெயர் :'}</b>
          <input className="win-input-classic" readOnly value={isEnglish ? prod.name : prod.tamilName} />

          <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Stock :' : 'இருப்பு :'}</b>
          <input className="win-input-classic" style={{ width: 110, fontWeight: 'bold' }} value={stock} onChange={e => setStock(e.target.value)} />

          <b style={{ color: '#000080', textAlign: 'right' }}>MRP :</b>
          <input className="win-input-classic" style={{ width: 110 }} readOnly value={prod.mrp.toFixed(2)} />

          <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Retail Rate :' : 'விற்பனை விலை :'}</b>
          <input className="win-input-classic" style={{ width: 110 }} value={retailRate} onChange={e => setRetailRate(e.target.value)} />

          <b style={{ color: '#CC0000', textAlign: 'right' }}>{isEnglish ? 'Value :' : 'மொத்த மதிப்பு :'}</b>
          <input className="win-input-barcode-yellow" style={{ width: 110 }} readOnly value={totalVal.toFixed(2)} />
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   5. REPORTS SCREEN (Slides 53-72 / image61.jpeg)
   ============================================================================ */
export const ReportsScreen: React.FC<ScreenProps & { reportType: string; currentUser?: { role?: string; shopId?: string } }> = ({ onClose, isEnglish, reportType, shopId, currentUser }) => {
  const [fromDate, setFromDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [toDate, setToDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [selectedIdx, setSelectedIdx] = useState(0);

  const normalizeIsoDate = (raw: string): string => {
    const t = raw.trim();
    const dmy = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (dmy) {
      const yr = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
      return `${yr}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
    return t.slice(0, 10);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const titles: Record<string, { en: string; ta: string }> = {
    sales_reports: { en: 'SALES DETAILS - BRIEF', ta: 'விற்பனை அறிக்கை - சுருக்கம்' },
    stock_reports: { en: 'TOTAL STOCK VALUE REPORT', ta: 'மொத்த சரக்கு இருப்பு அறிக்கை' },
    customer_reports: { en: 'CUSTOMER BALANCE REPORT', ta: 'வாடிக்கையாளர் பாக்கி அறிக்கை' },
    supplier_reports: { en: 'SUPPLIER BALANCE REPORT', ta: 'விநியோகஸ்தர் பாக்கி அறிக்கை' },
    profit_reports: { en: 'PROFIT DETAILS - BRIEF', ta: 'லாப விவர அறிக்கை' }
  };

  const title = titles[reportType] || titles.sales_reports;
  const store = loadAdminStore();
  const activeBranchScope = shopId || (currentUser?.role !== 'Administrator' ? currentUser?.shopId : undefined);
  const fromIso = normalizeIsoDate(fromDate);
  const toIso = normalizeIsoDate(toDate);
  const reportRows: { id: string; code: string; name: string; qty: number; rate: number; amount: number }[] = (() => {
    if (reportType === 'sales_reports' || reportType === 'profit_reports') {
      return store.bills
        .filter(
          b =>
            b.status !== 'Cancelled' &&
            (!fromIso || b.date >= fromIso) &&
            (!toIso || b.date <= toIso) &&
            (!activeBranchScope || b.shopId === activeBranchScope)
        )
        .map(b => ({
          id: b.id,
          code: b.billNo,
          name: `${b.date} · ${b.customerName} (${b.paymentMode})`,
          qty: b.totalQty,
          rate: b.netAmount,
          amount: reportType === 'profit_reports' ? Number((b.netAmount - b.costTotal).toFixed(2)) : b.netAmount
        }));
    }
    if (reportType === 'customer_reports') {
      return store.customers.map(c => ({
        id: c.code,
        code: c.code,
        name: `${c.name}${c.phone1 ? ` (${c.phone1})` : ''}`,
        qty: c.totalOrders || 0,
        rate: c.totalSpent || 0,
        amount: c.balance
      }));
    }
    if (reportType === 'supplier_reports') {
      return store.vendors.map(v => ({
        id: v.id,
        code: v.code,
        name: v.name,
        qty: Math.round(v.totalPurchased),
        rate: v.totalPaid,
        amount: v.balanceDue
      }));
    }
    return store.products.map(p => ({
      id: p.id,
      code: p.code,
      name: isEnglish ? p.name : (p.tamilName || p.name),
      qty: p.currentStock,
      rate: p.rate,
      amount: Number((p.currentStock * p.rate).toFixed(2))
    }));
  })();

  const exportCsv = () => {
    const csv = 'Code,Name,Qty,Rate,Amount\n' + reportRows.map(r => `${r.code},"${r.name}",${r.qty},${r.rate},${r.amount.toFixed(2)}`).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${reportType}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="win-child-window maximized">
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'REPORT PRINTING INFORMATION' : 'அறிக்கை தகவல்'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '6px 8px', background: '#ECE9D8', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>{isEnglish ? title.en : title.ta}</div>
            <div style={{ fontSize: 11, fontWeight: 'bold', color: '#800000' }}>CTRL + R - REPORT SETTINGS</div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ border: '1px solid #808080', padding: '4px 8px', display: 'flex', gap: 8, fontSize: 11, alignItems: 'center' }}>
              <div><b style={{ color: '#000080' }}>{isEnglish ? 'Start Date' : 'தொடக்க தேதி'}</b><br /><input className="win-input-classic" style={{ width: 85 }} value={fromDate} onChange={e => setFromDate(e.target.value)} /></div>
              <div><b style={{ color: '#000080' }}>{isEnglish ? 'End Date' : 'முடிவு தேதி'}</b><br /><input className="win-input-classic" style={{ width: 85 }} value={toDate} onChange={e => setToDate(e.target.value)} /></div>
            </div>
            <div className="action-buttons-box">
              <ToolbarButton icon="👁" en="View" ta="பார்" isEnglish={isEnglish} onClick={() => setSelectedIdx(0)} />
              <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
              <ToolbarButton icon="🛑" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#B91C1C" onClick={onClose} />
              <ToolbarButton icon="📊" en="Excel" ta="எக்செல்" isEnglish={isEnglish} color="#15803D" onClick={exportCsv} />
            </div>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', background: '#808080', border: '1px inset #808080' }}>
          <table className="vanigam-grid">
            <thead>
              <tr>
                <th style={{ width: 70 }}>{isEnglish ? 'CODE' : 'குறியீடு'}</th>
                <th>{isEnglish ? 'PARTICULARS / NAME' : 'விவரம் / பெயர்'}</th>
                <th style={{ width: 90, textAlign: 'right' }}>{isEnglish ? 'STOCK / QTY' : 'இருப்பு'}</th>
                <th style={{ width: 90, textAlign: 'right' }}>{isEnglish ? 'RATE' : 'விலை'}</th>
                <th style={{ width: 110, textAlign: 'right' }}>{isEnglish ? 'AMOUNT' : 'மொத்தம்'}</th>
              </tr>
              <tr style={{ background: '#FFFF00' }}>
                <th><input type="checkbox" defaultChecked /></th>
                <th><input type="checkbox" defaultChecked /></th>
                <th><input type="checkbox" defaultChecked /></th>
                <th><input type="checkbox" defaultChecked /></th>
                <th><input type="checkbox" defaultChecked /></th>
              </tr>
            </thead>
            <tbody>
              {reportRows.map((r, idx) => (
                <tr key={r.id} className={idx === selectedIdx ? 'selected' : ''} onClick={() => setSelectedIdx(idx)} style={{ cursor: 'pointer' }}>
                  <td><b>{r.code}</b></td>
                  <td>{r.name}</td>
                  <td style={{ textAlign: 'right' }}>{r.qty.toFixed(2)}</td>
                  <td style={{ textAlign: 'right' }}>{r.rate.toFixed(2)}</td>
                  <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{r.amount.toFixed(2)}</td>
                </tr>
              ))}
              <tr style={{ fontWeight: 'bold', background: '#ECE9D8' }}>
                <td></td>
                <td>{isEnglish ? 'Total' : 'மொத்தம்'}</td>
                <td></td>
                <td></td>
                <td style={{ textAlign: 'right' }}>
                  {reportRows.reduce((s, r) => s + r.amount, 0).toFixed(2)}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
