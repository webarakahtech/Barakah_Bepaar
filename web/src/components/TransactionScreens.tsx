import React, { useState, useEffect, useCallback, useRef } from 'react';
import { GridNumericInput } from './GridCellInput';
import {
  getSharedCustomersForPos,
  getSharedProductsForPos,
  loadAdminStore,
  recordPosExpenseToStore,
  recordPosPurchaseToStore,
  recordPosReceiptToStore,
  recordPosSalesReturnToStore,
  recordPosStockAdjustToStore,
  upsertCustomerInStore
} from '../lib/shopStore';
import { posAlert, posConfirm, posPrompt } from '../lib/posDialog';
import '../styles/classicTheme.css';

interface ScreenProps {
  onClose: () => void;
  isEnglish: boolean;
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

export const SalesReturnScreen: React.FC<ScreenProps> = ({ onClose, isEnglish }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [returnNo, setReturnNo] = useState('SR1');
  const [returnDate, setReturnDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [custCode, setCustCode] = useState(() => getSharedCustomersForPos()[1]?.code || getSharedCustomersForPos()[0]?.code || 'F1');
  const [custName, setCustName] = useState(() => getSharedCustomersForPos()[1]?.name || getSharedCustomersForPos()[0]?.name || 'CASH');
  const [balance, setBalance] = useState('0.00');
  const [barcode, setBarcode] = useState('');
  const [rows, setRows] = useState<SalesReturnRow[]>([]);
  const [savedReturns, setSavedReturns] = useState<SavedSalesReturnRecord[]>([]);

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
    setReturnNo(`SR${savedReturns.length + 2}`);
    setTab('info');
  }, [rows.length, savedReturns.length, isEnglish]);

  const handleSaveReturn = useCallback(() => {
    const rec: SavedSalesReturnRecord = { returnNo, returnDate, custCode, custName, balance, rows: [...rows], net };
    setSavedReturns(prev => {
      const idx = prev.findIndex(x => x.returnNo === returnNo);
      if (idx >= 0) { const n = [...prev]; n[idx] = rec; return n; }
      return [rec, ...prev];
    });
    recordPosSalesReturnToStore({
      returnNo,
      customerName: custName,
      amount: net,
      reason: 'POS Sales Return'
    });
    window.barakahFs?.appendTransaction({ type: 'SALES_RETURN', returnNo, custCode, net });
    void posAlert(isEnglish ? `Sales Return ${returnNo} saved!` : `விற்பனை திரும்பல் ${returnNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [returnNo, returnDate, custCode, custName, balance, rows, net, isEnglish]);

  const handleDeleteReturnRow = useCallback(async () => {
    if (rows.length === 0) return;
    if (!(await posConfirm(isEnglish ? 'Remove the last item from Sales Return?' : 'கடைசிப் பொருளை நீக்கவா?', { title: isEnglish ? 'Remove Item' : 'பொருள் நீக்கம்', danger: true }))) return;
    setRows(r => r.slice(0, -1));
  }, [rows.length, isEnglish]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNewReturn(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSaveReturn(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'x') { e.preventDefault(); handleDeleteReturnRow(); }
      else if (e.key === 'Escape') { handleCloseSafe(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleNewReturn, handleSaveReturn, handleDeleteReturnRow, handleCloseSafe]);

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
    const liveProds = getSharedProductsForPos();
    const prod = liveProds.find(p => p.code === barcode || p.barcode === barcode) || liveProds[0];
    if (!prod) return;
    setRows(prev => [...prev, {
      code: prod.code, name: prod.name, rate: prod.rate, qty: 1,
      mrp: prod.mrp, tamil: prod.tamilName, tax: 0, taxP: 5, val: prod.rate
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
              <div className="nav-btn-col"><button className="nav-btn">|&lt;</button></div>
              <div className="nav-btn-col"><button className="nav-btn">&lt;&lt;</button><span className="nav-btn-subtext">F8</span></div>
              <div className="nav-btn-col"><button className="nav-btn">&gt;&gt;</button><span className="nav-btn-subtext">F7</span></div>
              <div className="nav-btn-col"><button className="nav-btn">&gt;|</button></div>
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
        </div>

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
              {rows.map((r, i) => (
                <tr key={i}>
                  <td style={{ padding: 0 }}><input type="text" data-grid-cell="true" data-row={i} data-col={0} className="vanigam-grid-cell-input" value={r.code} onChange={e => updateReturnCell(i, 'code', e.target.value)} /></td>
                  <td style={{ padding: 0 }}><input type="text" data-grid-cell="true" data-row={i} data-col={1} className="vanigam-grid-cell-input" value={r.name} onChange={e => updateReturnCell(i, 'name', e.target.value)} /></td>
                  <td style={{ padding: 0 }}><GridNumericInput value={r.rate} decimals={2} dataRow={i} dataCol={2} onCommit={v => updateReturnCell(i, 'rate', v)} /></td>
                  <td style={{ padding: 0 }}><GridNumericInput value={r.qty} dataRow={i} dataCol={3} onCommit={v => updateReturnCell(i, 'qty', v)} /></td>
                  <td style={{ padding: 0 }}><GridNumericInput value={r.mrp} decimals={2} dataRow={i} dataCol={4} onCommit={v => updateReturnCell(i, 'mrp', v)} /></td>
                  <td style={{ padding: 0 }}><input type="text" data-grid-cell="true" data-row={i} data-col={5} className="vanigam-grid-cell-input" style={{ fontFamily: "'Noto Sans Tamil', sans-serif" }} value={r.tamil} onChange={e => updateReturnCell(i, 'tamil', e.target.value)} /></td>
                  <td style={{ textAlign: 'right' }}>{r.tax.toFixed(2)}</td>
                  <td style={{ padding: 0 }}><GridNumericInput value={r.taxP} decimals={2} dataRow={i} dataCol={7} onCommit={v => updateReturnCell(i, 'taxP', v)} /></td>
                  <td style={{ textAlign: 'right', fontWeight: 'bold', color: '#CC0000' }}>{r.val.toFixed(2)}</td>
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

export const PurchaseInvoiceScreen: React.FC<ScreenProps & { isReturn?: boolean }> = ({ onClose, isEnglish, isReturn = false }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [refNo, setRefNo] = useState(isReturn ? 'PR1' : 'PI2');
  const [invDate, setInvDate] = useState(isReturn ? new Date().toLocaleDateString('en-GB') : '05/05/2018');
  const [invNo, setInvNo] = useState(isReturn ? '' : '123');
  const [supplierCode, setSupplierCode] = useState('');
  const [supplierName, setSupplierName] = useState('');
  const [addr1, setAddr1] = useState('');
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

  // Saved invoices for Invoice List tab (Image 5)
  const [savedList, setSavedList] = useState<SavedPurchaseInvoice[]>([
    {
      refNo: 'PI2',
      invNo: '',
      invDate: '05/05/2018',
      supplierCode: 'S1',
      supplierName: 'VANIGAM',
      addr1: '',
      addr2: '',
      addr3: '',
      items: [{
        code: '1', name: 'MANJAL', qty: 1, free: 0, prate: 787.50, value: 787.50,
        disc: 0, tax: 0, srate: 820.00, mrp: 850.00, scheme: 0, nrate: 787.50, nvalue: 787.50
      }],
      nettAmount: 787.50,
      paidAmount: 0.00
    }
  ]);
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
    const rec: SavedPurchaseInvoice = {
      refNo,
      invNo,
      invDate,
      supplierCode,
      supplierName: supplierName || 'VANIGAM',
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
      return [...prev, rec];
    });
    recordPosPurchaseToStore({
      refNo,
      supplierName: supplierName || 'VANIGAM',
      totalAmount: nettAmt,
      paidAmount: parseFloat(paidAmt) || 0,
      isReturn
    });
    window.barakahFs?.appendTransaction({ type: isReturn ? 'PURCHASE_RETURN' : 'PURCHASE', refNo, nett: nettAmt });
    void posAlert(isEnglish ? `${refNo} saved!` : `${refNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [refNo, invNo, invDate, supplierCode, supplierName, addr1, addr2, addr3, items, nettAmt, paidAmt, isReturn, isEnglish]);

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
        if (showDropdown) { setShowDropdown(false); }
        else { onClose(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleNewInvoice, handleSaveInvoice, handleDeleteInvoice, tab, listFilterDate, showDropdown, onClose]);

  const filteredInvoices = savedList.filter(inv =>
    (!listFilterRef.trim() || inv.refNo.toLowerCase().includes(listFilterRef.trim().toLowerCase())) &&
    (!listFilterSupplier.trim() || inv.supplierName.toLowerCase().includes(listFilterSupplier.trim().toLowerCase())) &&
    (!listFilterDate.trim() || inv.invDate.includes(listFilterDate.trim()))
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
            <ToolbarButton icon="▲" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#DC2626" onClick={onClose} />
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
                <b style={{ color: '#000080', textAlign: 'right' }}>{isReturn ? 'Refernce :' : 'Invoice No:'}</b>
                <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={invNo} onChange={e => setInvNo(e.target.value)} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Supplier Code :</b>
                <input
                  className="win-input-classic"
                  value={supplierCode}
                  onChange={e => {
                    setSupplierCode(e.target.value);
                    if (e.target.value.toUpperCase() === 'S1') setSupplierName('VANIGAM');
                  }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '2px 0 22px 0' }}>
                <div style={{ textAlign: 'right', fontWeight: 'bold', color: '#CC0000', fontSize: 11.5 }}>{nettAmt.toFixed(2)}</div>
                <div style={{ color: '#CC0000', fontWeight: 'bold', fontSize: 11 }}>STOCK</div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '100px 1fr', gap: '2px 6px', alignItems: 'center' }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>Supplier Name</b>
                <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={supplierName} onChange={e => setSupplierName(e.target.value)} />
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
                    <input className="win-input-classic" style={{ width: '44%', fontWeight: 'bold' }} value={billDiscPct} onChange={e => setBillDiscPct(e.target.value)} />
                    <input className="win-input-classic" style={{ width: '56%', fontWeight: 'bold' }} value={billDiscAmt} onChange={e => setBillDiscAmt(e.target.value)} />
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

export const VoucherEntryScreen: React.FC<ScreenProps> = ({ onClose, isEnglish }) => {
  const [tab, setTab] = useState<'info' | 'list'>('info');
  const [vouchers, setVouchers] = useState<VoucherRecord[]>([
    { voucherNo: 'V1', date: new Date().toLocaleDateString('en-GB'), type: 'Payment', ledgerName: 'CASH', amount: '500.00', narration: '' }
  ]);
  const [rec, setRec] = useState<VoucherRecord>({ ...vouchers[0] });

  const handleNew = useCallback(() => {
    setRec({
      voucherNo: `V${vouchers.length + 1}`,
      date: new Date().toLocaleDateString('en-GB'),
      type: 'Payment',
      ledgerName: '',
      amount: '0.00',
      narration: ''
    });
    setTab('info');
  }, [vouchers.length]);

  const handleSave = useCallback(() => {
    if (!rec.voucherNo.trim() || !rec.ledgerName.trim()) {
      void posAlert(isEnglish ? 'Enter Voucher No and Ledger Name.' : 'வவுச்சர் எண் மற்றும் பெயரை உள்ளிடவும்.', { title: isEnglish ? 'Missing Fields' : 'தகவல் தேவை', tone: 'warning' });
      return;
    }
    setVouchers(prev => {
      const idx = prev.findIndex(v => v.voucherNo === rec.voucherNo);
      if (idx >= 0) { const n = [...prev]; n[idx] = { ...rec }; return n; }
      return [...prev, { ...rec }];
    });
    const amt = parseFloat(rec.amount) || 0;
    if (amt > 0) {
      recordPosExpenseToStore({
        title: `${rec.voucherNo}: ${rec.ledgerName}${rec.narration ? ` (${rec.narration})` : ''}`,
        category: rec.type || 'Voucher',
        amount: amt
      });
    }
    window.barakahFs?.appendTransaction({ txnType: 'VOUCHER', ...rec });
    void posAlert(isEnglish ? `Voucher ${rec.voucherNo} saved!` : `வவுச்சர் ${rec.voucherNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
  }, [rec, isEnglish]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); handleNew(); }
      else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); handleSave(); }
      else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleNew, handleSave, onClose]);

  return (
    <div className="win-child-window" style={{ width: 620, height: 420, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'VOUCHER ENTRY' : 'வவுச்சர் பதிவு'}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '10px 14px', background: '#ECE9D8', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <span style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>{isEnglish ? 'VOUCHER ENTRY' : 'வவுச்சர் பதிவு'}</span>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={handleNew} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={handleSave} disabled={tab === 'list'} />
            <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
            <ToolbarButton icon="▲" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#DC2626" onClick={onClose} />
          </div>
        </div>
        <div className="win-tabs-container">
          <div className={`win-tab ${tab === 'info' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('info')}>Voucher Details</div>
          <div className={`win-tab ${tab === 'list' ? 'active' : ''}`} style={{ color: '#000080' }} onClick={() => setTab('list')}>Voucher List</div>
        </div>
        <div style={{ flex: 1, border: '1px solid #808080', borderTop: 'none', padding: 14, background: '#ECE9D8', overflowY: 'auto' }}>
          {tab === 'info' ? (
            <div style={{ border: '1px solid #A0A0A0', padding: '18px 26px', background: '#ECE9D8' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '115px 1fr', gap: '8px 10px', alignItems: 'center', fontSize: 11.5 }}>
                <b style={{ color: '#000080', textAlign: 'right' }}>Voucher No :</b>
                <input className="win-input-classic" style={{ width: 120 }} value={rec.voucherNo} onChange={e => setRec(p => ({ ...p, voucherNo: e.target.value }))} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Voucher Date :</b>
                <input className="win-input-classic" style={{ width: 120 }} value={rec.date} onChange={e => setRec(p => ({ ...p, date: e.target.value }))} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Voucher Type :</b>
                <select className="win-input-classic" style={{ width: 160 }} value={rec.type} onChange={e => setRec(p => ({ ...p, type: e.target.value as VoucherRecord['type'] }))}>
                  <option>Payment</option><option>Receipt</option><option>Contra</option><option>Journal</option>
                </select>
                <b style={{ color: '#000080', textAlign: 'right' }}>Ledger Name :</b>
                <input className="win-input-classic" style={{ fontWeight: 'bold' }} value={rec.ledgerName} onChange={e => setRec(p => ({ ...p, ledgerName: e.target.value }))} />
                <b style={{ color: '#000080', textAlign: 'right' }}>Amount :</b>
                <input className="win-input-classic" style={{ width: 120, fontWeight: 'bold' }} value={rec.amount} onChange={e => setRec(p => ({ ...p, amount: e.target.value }))} />
                <b style={{ color: '#000080', textAlign: 'right', alignSelf: 'start', paddingTop: 3 }}>Narration :</b>
                <textarea className="win-input-classic" style={{ height: 46, resize: 'none' }} value={rec.narration} onChange={e => setRec(p => ({ ...p, narration: e.target.value }))} />
              </div>
            </div>
          ) : (
            <div style={{ height: '100%', border: '1px inset #808080', background: '#808080', overflowY: 'auto' }}>
              <table className="vanigam-grid vanigam-grid-white">
                <thead>
                  <tr><th style={{ width: 70 }}>No</th><th style={{ width: 85 }}>Date</th><th style={{ width: 80 }}>Type</th><th>Ledger Name</th><th style={{ width: 90, textAlign: 'right' }}>Amount</th></tr>
                </thead>
                <tbody>
                  {vouchers.map(v => (
                    <tr key={v.voucherNo} style={{ cursor: 'pointer' }} onClick={() => { setRec({ ...v }); setTab('info'); }}>
                      <td><b>{v.voucherNo}</b></td><td>{v.date}</td><td>{v.type}</td><td>{v.ledgerName}</td><td style={{ textAlign: 'right', fontWeight: 'bold' }}>{v.amount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 'bold' }}>CTRL+N - New Record ; CTRL+S - Save Record ; ESC - Exit</div>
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
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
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
export const ReceiptPaymentScreen: React.FC<ScreenProps & { mode: 'receipt' | 'payment' }> = ({ onClose, isEnglish, mode }) => {
  const isRec = mode === 'receipt';
  const liveCusts = getSharedCustomersForPos();
  const defCust = liveCusts[1] || liveCusts[0] || { code: 'F1', name: 'CASH' };
  const [docNo, setDocNo] = useState(isRec ? 'R2' : 'P1');
  const [partyCode, setPartyCode] = useState(isRec ? defCust.code : (loadAdminStore().vendors[0]?.code || 'V1'));
  const [partyName, setPartyName] = useState(isRec ? defCust.name : (loadAdminStore().vendors[0]?.name || 'Supplier'));
  const [amount, setAmount] = useState('0.00');
  const [payMode, setPayMode] = useState('CASH');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="win-child-window" style={{ width: 700, height: 470, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isRec ? (isEnglish ? 'RECEIPT ENTRY' : 'ரசீது பதிவு') : (isEnglish ? 'PAYMENT INFORMATION' : 'பணம் செலுத்தல்')}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 10, background: '#ECE9D8' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <div style={{ fontSize: 18, fontWeight: 'bold', color: '#CC0000' }}>
            {isRec
              ? (isEnglish ? 'RECEIPT INFORMATION' : 'ரசீது தகவல்')
              : (isEnglish ? 'PAYMENT INFORMATION' : 'பணம் செலுத்தல் விவரம்')}
          </div>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={async () => {
              if (parseFloat(amount) > 0 && !(await posConfirm(isEnglish ? 'Clear current amount and start new entry?' : 'தற்போதைய தொகையை அழித்து புதிய பதிவு தொடங்கவா?', { title: isEnglish ? 'New Entry' : 'புதிய பதிவு', danger: true }))) return;
              setAmount('0.00');
            }} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={() => {
              const numAmt = parseFloat(amount) || 0;
              if (isRec && numAmt > 0) {
                recordPosReceiptToStore({
                  customerCode: partyCode,
                  amount: numAmt,
                  method: payMode === 'CARD' ? 'CARD' : 'CASH',
                  note: `${docNo} · POS Receipt`
                });
              } else if (!isRec && numAmt > 0) {
                recordPosExpenseToStore({
                  title: `${docNo}: Supplier Payment (${partyName})`,
                  category: 'Supplier Payment',
                  amount: numAmt
                });
              }
              window.barakahFs?.appendTransaction({ type: mode.toUpperCase(), docNo, partyCode, amount });
              void posAlert(isEnglish ? `${docNo} saved!` : `${docNo} சேமிக்கப்பட்டது!`, { title: isEnglish ? 'Saved' : 'சேமிக்கப்பட்டது', tone: 'success' });
            }} />
            <ToolbarButton icon="▲" en="Delete" ta="ரத்து" isEnglish={isEnglish} color="#DC2626" onClick={async () => {
              if (!(await posConfirm(isEnglish ? `Cancel/delete voucher ${docNo}?` : `வவுச்சர் ${docNo} ஐ ரத்து செய்யவா?`, { title: isEnglish ? 'Delete Voucher' : 'வவுச்சர் ரத்து', danger: true }))) return;
              setAmount('0.00');
            }} />
            <ToolbarButton icon="🖨" en="Print" ta="அச்சிடு" isEnglish={isEnglish} onClick={() => window.print()} />
            <ToolbarButton icon="🛑" en="Close" ta="முற்றும்" isEnglish={isEnglish} color="#B91C1C" onClick={onClose} />
          </div>
        </div>

        <div style={{ flex: 1, border: '1px solid #808080', padding: 14, display: 'grid', gridTemplateColumns: isRec ? '1fr' : '1fr 230px', gap: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '125px 1fr', gap: 6, fontSize: 11.5, alignItems: 'center', alignContent: 'start' }}>
            <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Total Balance' : 'மொத்த பாக்கி'}</b>
            <span style={{ fontSize: 18, fontWeight: 'bold', color: isRec ? '#000' : '#CC0000' }}>{amount}</span>

            <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? (isEnglish ? 'Receipt No' : 'ரசீது எண்') : (isEnglish ? 'Payment No' : 'வவுச்சர் எண்')}</b>
            <input className="win-input-classic" style={{ width: 120 }} value={docNo} onChange={e => setDocNo(e.target.value)} />

            <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Date' : 'தேதி'}</b>
            <input className="win-input-classic" style={{ width: 120 }} defaultValue={new Date().toLocaleDateString('en-GB')} />

            <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? (isEnglish ? 'Customer Code' : 'வாடிக்கையாளர் எண்') : (isEnglish ? 'Supplier Code' : 'விநியோகஸ்தர் எண்')}</b>
            <input className="win-input-classic" style={{ width: 120 }} value={partyCode} onChange={e => setPartyCode(e.target.value)} />

            <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Name' : 'பெயர்'}</b>
            <input className="win-input-classic" value={partyName} onChange={e => setPartyName(e.target.value)} />

            <b style={{ color: '#000080', textAlign: 'right' }}>{isEnglish ? 'Mode' : 'முறை'}</b>
            <select className="win-input-classic" value={payMode} onChange={e => setPayMode(e.target.value)}>
              <option>CASH</option><option>CARD</option><option>CHEQUE / NEFT</option>
            </select>

            <b style={{ color: '#000080', textAlign: 'right' }}>{isRec ? (isEnglish ? 'Received Amount' : 'பெற்ற தொகை') : (isEnglish ? 'Amount Paid' : 'செலுத்திய தொகை')}</b>
            <input className="win-input-barcode-yellow" style={{ width: 130 }} value={amount} onChange={e => setAmount(e.target.value)} />

            <b style={{ color: '#800000', textAlign: 'right' }}>{isEnglish ? 'Information' : 'குறிப்பு'}</b>
            <textarea className="win-input-classic" style={{ height: 48 }} />
          </div>

          {!isRec && (
            <div style={{ border: '1px inset #808080', background: '#808080', height: 150 }}>
              <table className="vanigam-grid">
                <thead>
                  <tr><th>No.</th><th>Date</th><th style={{ textAlign: 'right' }}>Balance</th></tr>
                </thead>
                <tbody>
                  <tr className="selected"><td>PI3</td><td>14/08/18</td><td style={{ textAlign: 'right' }}>{amount}</td></tr>
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   4. STOCK CONVERSION & STOCK UPDATE (Slides 48-49 / image49 & image50)
   ============================================================================ */
export const StockUtilityScreen: React.FC<ScreenProps & { mode: 'conversion' | 'update' }> = ({ onClose, isEnglish, mode }) => {
  const isConv = mode === 'conversion';
  const liveProducts = getSharedProductsForPos();
  const [prod, setProd] = useState(() => liveProducts[0]);
  const [stock, setStock] = useState(() => String(liveProducts[0]?.currentStock ?? 0));
  const [retailRate, setRetailRate] = useState(() => (liveProducts[0]?.rate ?? 0).toFixed(2));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const totalVal = (parseFloat(stock) || 0) * (parseFloat(retailRate) || 0);

  return (
    <div className="win-child-window" style={{ width: 560, height: 400, margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>{isConv ? (isEnglish ? 'STOCK TRANSFER' : 'சரக்கு மாற்றம்') : (isEnglish ? 'Stock Update' : 'சரக்கு புதுப்பிப்பு')}</span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 12, background: '#ECE9D8' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <span style={{ fontSize: 18, fontWeight: 'bold', color: isConv ? '#000' : '#CC0000' }}>
            {isConv ? (isEnglish ? 'STOCK TRANSFER' : 'சரக்கு மாற்றம்') : (isEnglish ? 'Stock Update' : 'சரக்கு புதுப்பிப்பு')}
          </span>
          <div className="action-buttons-box">
            <ToolbarButton icon="📄" en="New" ta="சேர்ப்பு" isEnglish={isEnglish} onClick={async () => {
              if (!(await posConfirm(isEnglish ? 'Reset stock quantity to 0?' : 'இருப்பு எண்ணிக்கையை 0 ஆக மாற்றவா?', { title: isEnglish ? 'Reset Stock' : 'இருப்பு மீட்டமைப்பு', danger: true }))) return;
              setStock('0');
            }} />
            <ToolbarButton icon="💾" en="Save" ta="பதிவு" isEnglish={isEnglish} onClick={() => {
              recordPosStockAdjustToStore({
                productId: prod.id,
                newStock: parseFloat(stock) || 0,
                newRate: parseFloat(retailRate) || prod.rate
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
export const ReportsScreen: React.FC<ScreenProps & { reportType: string }> = ({ onClose, isEnglish, reportType }) => {
  const [fromDate, setFromDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [toDate, setToDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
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
  const reportRows: { id: string; code: string; name: string; qty: number; rate: number; amount: number }[] = (() => {
    if (reportType === 'sales_reports' || reportType === 'profit_reports') {
      return store.bills
        .filter(b => b.status !== 'Cancelled')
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
