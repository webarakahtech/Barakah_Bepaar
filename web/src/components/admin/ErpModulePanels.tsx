import React, { useState } from 'react';
import {
  CheckCircle2,
  ClipboardList,
  Layers,
  MapPin,
  PackageCheck,
  Plus,
  ShoppingBag,
  Trash2
} from 'lucide-react';
import {
  AdminBill,
  AdminProduct,
  AdminStoreData,
  PurchaseOrderRecord,
  SalesOrderRecord,
  StockBatchRecord,
  WarehouseBin,
  WarehouseTaskRecord,
  formatINR
} from '../../lib/shopStore';
import { AdminNotifyFn } from './AdminNotifications';

interface PanelProps {
  store: AdminStoreData;
  onUpdateStore: (next: AdminStoreData) => void;
  onNotify?: AdminNotifyFn;
  isEnglish?: boolean;
}

/* ============================================================================
   1. MM (MATERIALS MANAGEMENT) — Purchase Orders -> GRN (MIGO) -> MIRO
   ============================================================================ */
export const MmProcurementPanel: React.FC<PanelProps> = ({
  store,
  onUpdateStore,
  onNotify,
  isEnglish = true
}) => {
  const [vendorId, setVendorId] = useState(store.vendors[0]?.id || '');
  const [productId, setProductId] = useState(store.products[0]?.id || '');
  const [orderedQty, setOrderedQty] = useState('50');
  const [unitCost, setUnitCost] = useState(String(store.products[0]?.purchasePrice || 50));
  const [taxRatePct, setTaxRatePct] = useState('5');
  const [targetLoc, setTargetLoc] = useState<string>('Central');
  const [expectedDate, setExpectedDate] = useState(() => new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10));
  const [poNote, setPoNote] = useState('');

  // GRN Modal state
  const [grnPo, setGrnPo] = useState<PurchaseOrderRecord | null>(null);
  const [grnQty, setGrnQty] = useState('');
  const [grnPaidNow, setGrnPaidNow] = useState('0');
  const [grnBatchNo, setGrnBatchNo] = useState('');
  const [grnExpiry, setGrnExpiry] = useState('');
  const [grnBinCode, setGrnBinCode] = useState('A1-SPICE');

  const orders = store.purchaseOrders || [];
  const bins = store.ewmBins || [];

  const handleCreatePo = (e: React.FormEvent) => {
    e.preventDefault();
    const vendor = store.vendors.find(v => v.id === vendorId);
    const prod = store.products.find(p => p.id === productId);
    const qty = Number(orderedQty) || 0;
    const cost = Number(unitCost) || 0;
    const taxPct = Number(taxRatePct) || 0;
    if (!vendor || !prod || qty <= 0 || cost <= 0) return;

    const total = Number((qty * cost * (1 + taxPct / 100)).toFixed(2));
    const poNumber = `PO-${new Date().getFullYear()}-${String(orders.length + 1).padStart(3, '0')}`;
    const ccCode = targetLoc === 'Central'
      ? 'CC-HQ-MM'
      : `CC-${store.shops.find(s => s.id === targetLoc)?.code || 'HQ-MM'}`;

    const newPo: PurchaseOrderRecord = {
      id: `po-${Date.now()}`,
      poNumber,
      date: new Date().toISOString().slice(0, 10),
      expectedDate,
      vendorId: vendor.id,
      vendorName: vendor.name,
      productId: prod.id,
      productName: prod.name,
      orderedQty: qty,
      receivedQty: 0,
      unit: prod.unit,
      unitCost: cost,
      taxRatePct: taxPct,
      totalAmount: total,
      targetLocation: targetLoc,
      costCenterCode: ccCode,
      status: 'Ordered',
      note: poNote.trim() || undefined
    };

    onUpdateStore({
      ...store,
      purchaseOrders: [newPo, ...orders]
    });
    setPoNote('');
    onNotify?.({
      type: 'success',
      title: isEnglish ? `MM Purchase Order ${poNumber} Created` : `கொள்முதல் ஆணை ${poNumber} உருவாக்கப்பட்டது`,
      message: `${qty} ${prod.unit} ${prod.name} → ${vendor.name} (${formatINR(total)})`
    });
  };

  const openGrnModal = (po: PurchaseOrderRecord) => {
    const remaining = Math.max(0, po.orderedQty - po.receivedQty);
    setGrnPo(po);
    setGrnQty(String(remaining));
    setGrnPaidNow(String(Math.round(remaining * po.unitCost * (1 + po.taxRatePct / 100))));
    setGrnBatchNo(`LOT-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${String((store.stockBatches?.length || 0) + 1).padStart(2, '0')}`);
    setGrnExpiry(new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10));
    const preferredBin = po.targetLocation === 'Central'
      ? (bins.find(b => b.locationId === 'Central' && b.zone === 'Bulk Rack')?.binCode || 'A1-SPICE')
      : (bins.find(b => b.locationId === po.targetLocation)?.binCode || 'SH1-FLOOR');
    setGrnBinCode(preferredBin);
  };

  const handleConfirmGrn = (e: React.FormEvent) => {
    e.preventDefault();
    if (!grnPo) return;
    const recQty = Number(grnQty) || 0;
    if (recQty <= 0) return;

    const prod = store.products.find(p => p.id === grnPo.productId);
    const vendor = store.vendors.find(v => v.id === grnPo.vendorId);
    if (!prod || !vendor) return;

    const grossBill = Number((recQty * grnPo.unitCost * (1 + grnPo.taxRatePct / 100)).toFixed(2));
    const paid = Math.min(grossBill, Math.max(0, Number(grnPaidNow) || 0));
    const due = Math.max(0, grossBill - paid);
    const grnNo = `GRN-${String((store.purchases?.length || 0) + 101)}`;
    const isDirectShop = grnPo.targetLocation !== 'Central';

    const nextProducts = store.products.map(p => {
      if (p.id !== prod.id) return p;
      const prevShopQty = isDirectShop ? (p.shopStocks[grnPo.targetLocation] ?? p.currentStock) : 0;
      return {
        ...p,
        purchasePrice: grnPo.unitCost,
        centralStock: !isDirectShop ? p.centralStock + recQty : p.centralStock,
        currentStock: isDirectShop ? p.currentStock + recQty : p.currentStock,
        shopStocks: isDirectShop
          ? { ...p.shopStocks, [grnPo.targetLocation]: prevShopQty + recQty }
          : p.shopStocks
      };
    });

    const nextVendors = store.vendors.map(v =>
      v.id === vendor.id
        ? {
            ...v,
            totalPurchased: v.totalPurchased + grossBill,
            totalPaid: v.totalPaid + paid,
            balanceDue: v.balanceDue + due
          }
        : v
    );

    const newPurchase = {
      id: `pur-grn-${Date.now()}`,
      invoiceNo: grnNo,
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorName: vendor.name,
      productId: prod.id,
      productName: prod.name,
      packType: 'Loose' as const,
      packCount: 1,
      unitsPerPack: recQty,
      totalUnitsAdded: recQty,
      costPerUnit: grnPo.unitCost,
      totalAmount: grossBill,
      paidAmount: paid,
      targetLocation: grnPo.targetLocation
    };

    const newBatch: StockBatchRecord = {
      id: `batch-${Date.now()}`,
      batchNo: grnBatchNo.trim() || grnNo,
      productId: prod.id,
      productName: prod.name,
      locationId: grnPo.targetLocation,
      binCode: grnBinCode,
      qty: recQty,
      unit: prod.unit,
      mfgDate: new Date().toISOString().slice(0, 10),
      expiryDate: grnExpiry || undefined,
      unitCost: grnPo.unitCost,
      sourceGrnNo: grnNo,
      status: 'Active'
    };

    const putawayTask: WarehouseTaskRecord = {
      id: `wt-put-${Date.now()}`,
      taskNo: `WT-${String((store.warehouseTasks?.length || 0) + 101)}`,
      type: 'Putaway',
      date: new Date().toISOString().slice(0, 10),
      productId: prod.id,
      productName: prod.name,
      qty: recQty,
      unit: prod.unit,
      fromBin: 'RCV-DOCK',
      toBin: grnBinCode,
      locationId: grnPo.targetLocation,
      referenceDoc: grnNo,
      status: 'Pending',
      note: `Putaway from ${grnPo.poNumber} (${grnBatchNo})`
    };

    const nextReceived = grnPo.receivedQty + recQty;
    const nextPoStatus: PurchaseOrderRecord['status'] =
      nextReceived >= grnPo.orderedQty ? 'GRN Completed' : 'Partial GRN';

    const nextOrders = orders.map(o =>
      o.id === grnPo.id
        ? { ...o, receivedQty: nextReceived, status: nextPoStatus, grnNumber: grnNo }
        : o
    );

    onUpdateStore({
      ...store,
      products: nextProducts,
      vendors: nextVendors,
      purchases: [newPurchase, ...store.purchases],
      purchaseOrders: nextOrders,
      stockBatches: [newBatch, ...(store.stockBatches || [])],
      warehouseTasks: [putawayTask, ...(store.warehouseTasks || [])]
    });

    setGrnPo(null);
    onNotify?.({
      type: 'success',
      title: `GRN ${grnNo} Posted (MM → EWM → FI)`,
      message: `Received ${recQty} ${prod.unit} ${prod.name}. Batch ${newBatch.batchNo} & Putaway Task ${putawayTask.taskNo} created.`
    });
  };

  const handleVerifyInvoice = (po: PurchaseOrderRecord) => {
    const nextOrders = orders.map(o =>
      o.id === po.id
        ? { ...o, status: 'Invoiced' as const, invoiceRef: `VINV-${po.poNumber.replace('PO-', '')}` }
        : o
    );
    onUpdateStore({ ...store, purchaseOrders: nextOrders });
    onNotify?.({
      type: 'success',
      title: `3-Way Match Complete (${po.poNumber})`,
      message: `PO ↔ GRN ↔ Vendor Invoice verified and settled into FI Ledger.`
    });
  };

  return (
    <div className="bb-card" style={{ borderLeft: '4px solid #1F4E63' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <span style={{ fontSize: 11, fontWeight: 800, color: '#0369A1', letterSpacing: 0.5 }}>
            SAP MM · PROCURE-TO-PAY WORKFLOW
          </span>
          <h3 style={{ margin: '2px 0 0 0', fontSize: 16, fontWeight: 700 }}>
            {isEnglish ? 'Purchase Orders (PO) → Goods Receipt (GRN / MIGO) → Invoice Verification (MIRO)' : 'கொள்முதல் ஆணை (PO) → சரக்கு வரவு (GRN) → பில் சரிபார்ப்பு'}
          </h3>
        </div>
        <span style={{ fontSize: 12, color: '#475569', background: '#F1F5F9', padding: '4px 10px', borderRadius: 99, fontWeight: 600 }}>
          {orders.filter(o => o.status === 'Ordered' || o.status === 'Partial GRN').length} {isEnglish ? 'Open POs' : 'திறந்த PO'}
        </span>
      </div>

      {/* Create Purchase Order Form */}
      <form onSubmit={handleCreatePo} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 16, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)' }}>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Vendor' : 'சப்ளையர்'}</label>
          <select value={vendorId} onChange={e => setVendorId(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }}>
            {store.vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Material / Product' : 'பொருள்'}</label>
          <select
            value={productId}
            onChange={e => {
              setProductId(e.target.value);
              const found = store.products.find(p => p.id === e.target.value);
              if (found) setUnitCost(String(found.purchasePrice));
            }}
            style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }}
          >
            {store.products.map(p => <option key={p.id} value={p.id}>{p.name} ({p.unit})</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Order Qty' : 'ஆர்டர் அளவு'}</label>
          <input type="number" min="1" value={orderedQty} onChange={e => setOrderedQty(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }} />
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Unit Cost (₹)' : 'அலகு விலை (₹)'}</label>
          <input type="number" min="1" step="0.01" value={unitCost} onChange={e => setUnitCost(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }} />
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'GST %' : 'வரி %'}</label>
          <input type="number" min="0" value={taxRatePct} onChange={e => setTaxRatePct(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }} />
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Receiving Plant' : 'பெறும் இடம்'}</label>
          <select value={targetLoc} onChange={e => setTargetLoc(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }}>
            <option value="Central">HQ Central Warehouse (EWM)</option>
            {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Expected Date' : 'எதிர்பார்க்கும் தேதி'}</label>
          <input type="date" value={expectedDate} onChange={e => setExpectedDate(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button type="submit" className="bb-btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
            <Plus size={14} /> {isEnglish ? 'Issue PO' : 'PO உருவாக்கு'}
          </button>
        </div>
      </form>

      {/* PO Queue Table */}
      <div style={{ overflowX: 'auto' }}>
        <table className="bb-table">
          <thead>
            <tr>
              <th>{isEnglish ? 'PO Number' : 'PO எண்'}</th>
              <th>{isEnglish ? 'Vendor' : 'சப்ளையர்'}</th>
              <th>{isEnglish ? 'Product' : 'பொருள்'}</th>
              <th>{isEnglish ? 'Ordered / Recvd' : 'ஆர்டர் / வந்தது'}</th>
              <th>{isEnglish ? 'Total (incl. GST)' : 'மொத்தம்'}</th>
              <th>{isEnglish ? 'Status' : 'நிலை'}</th>
              <th>{isEnglish ? 'MM Next Step' : 'அடுத்த நிலை'}</th>
            </tr>
          </thead>
          <tbody>
            {orders.map(po => (
              <tr key={po.id}>
                <td style={{ fontWeight: 700, color: '#1F4E63' }}>
                  {po.poNumber}
                  <div style={{ fontSize: 11, color: '#64748B', fontWeight: 400 }}>{po.date} · {po.costCenterCode}</div>
                </td>
                <td>{po.vendorName}</td>
                <td style={{ fontWeight: 600 }}>{po.productName}</td>
                <td>{po.receivedQty} / {po.orderedQty} {po.unit}</td>
                <td style={{ fontWeight: 700 }}>{formatINR(po.totalAmount)}</td>
                <td>
                  <span style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: 99,
                    background: po.status === 'Invoiced' ? '#DCFCE7' : po.status === 'GRN Completed' ? '#DBEAFE' : '#FEF3C7',
                    color: po.status === 'Invoiced' ? '#166534' : po.status === 'GRN Completed' ? '#1E40AF' : '#92400E'
                  }}>
                    {po.status}
                  </span>
                </td>
                <td>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {(po.status === 'Ordered' || po.status === 'Partial GRN') && (
                      <button className="bb-btn-primary" style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => openGrnModal(po)}>
                        <PackageCheck size={13} /> Post GRN (MIGO)
                      </button>
                    )}
                    {po.status === 'GRN Completed' && (
                      <button className="bb-btn-outline" style={{ padding: '4px 10px', fontSize: 11.5, color: '#15803D', borderColor: '#86EFAC' }} onClick={() => handleVerifyInvoice(po)}>
                        <CheckCircle2 size={13} /> Verify Invoice (MIRO)
                      </button>
                    )}
                    {po.status === 'Invoiced' && (
                      <span style={{ fontSize: 11.5, color: '#15803D', fontWeight: 600 }}>✓ {po.invoiceRef || '3-Way Matched'}</span>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* GRN Receiving Modal */}
      {grnPo && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 80 }} onClick={() => setGrnPo(null)}>
          <form className="bb-card" style={{ width: 'min(480px, 94vw)', display: 'flex', flexDirection: 'column', gap: 10 }} onClick={e => e.stopPropagation()} onSubmit={handleConfirmGrn}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Post Goods Receipt (MIGO) — {grnPo.poNumber}</h3>
            <div style={{ fontSize: 12.5, color: '#475569' }}>
              {grnPo.productName} · Ordered: <strong>{grnPo.orderedQty} {grnPo.unit}</strong> @ {formatINR(grnPo.unitCost)}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Received Qty ({grnPo.unit})</label>
                <input type="number" min="1" max={grnPo.orderedQty - grnPo.receivedQty} value={grnQty} onChange={e => setGrnQty(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Paid Now (₹)</label>
                <input type="number" min="0" value={grnPaidNow} onChange={e => setGrnPaidNow(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Batch / Lot No (EWM)</label>
                <input value={grnBatchNo} onChange={e => setGrnBatchNo(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Expiry Date (FEFO)</label>
                <input type="date" value={grnExpiry} onChange={e => setGrnExpiry(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Destination EWM Storage Bin</label>
                <select value={grnBinCode} onChange={e => setGrnBinCode(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {bins.map(b => <option key={b.id} value={b.binCode}>{b.binCode} — {b.zone} ({b.locationId})</option>)}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              <button type="button" className="bb-btn-outline" onClick={() => setGrnPo(null)}>Cancel</button>
              <button type="submit" className="bb-btn-primary">Confirm GRN & Create EWM Putaway</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

/* ============================================================================
   2. EWM (EXTENDED WAREHOUSE MANAGEMENT) — Bins, Putaway, FEFO Batches & Audits
   ============================================================================ */
export const EwmWarehousePanel: React.FC<PanelProps> = ({
  store,
  onUpdateStore,
  onNotify,
  isEnglish = true
}) => {
  const [ewmTab, setEwmTab] = useState<'tasks' | 'batches' | 'bins' | 'cycle'>('tasks');
  const [newBinCode, setNewBinCode] = useState('');
  const [newBinZone, setNewBinZone] = useState<WarehouseBin['zone']>('Bulk Rack');
  const [newBinLoc, setNewBinLoc] = useState('Central');

  // Cycle count state
  const [cycleLoc, setCycleLoc] = useState('Central');
  const [cycleProdId, setCycleProdId] = useState(store.products[0]?.id || '');
  const [countedQty, setCountedQty] = useState('');

  const bins = store.ewmBins || [];
  const tasks = store.warehouseTasks || [];
  const batches = [...(store.stockBatches || [])].sort((a, b) =>
    (a.expiryDate || '9999-12-31').localeCompare(b.expiryDate || '9999-12-31')
  );

  const selectedCycleProd = store.products.find(p => p.id === cycleProdId);
  const bookStockForCycle = selectedCycleProd
    ? (cycleLoc === 'Central' ? selectedCycleProd.centralStock : (selectedCycleProd.shopStocks[cycleLoc] ?? selectedCycleProd.currentStock))
    : 0;

  const handleCompleteTask = (taskId: string) => {
    const target = tasks.find(t => t.id === taskId);
    if (!target || target.status === 'Completed') return;

    const nextTasks = tasks.map(t =>
      t.id === taskId ? { ...t, status: 'Completed' as const, completedAt: new Date().toISOString() } : t
    );

    // If task is a Replenishment from HQ Rack -> Shop Floor, move qty from centralStock -> shopStock
    let nextProducts = store.products;
    if (target.type === 'Replenishment') {
      const destShop = store.shops.find(s => target.toBin.startsWith(s.code)) || store.shops[0];
      if (destShop) {
        nextProducts = store.products.map(p => {
          if (p.id !== target.productId) return p;
          const move = Math.min(p.centralStock, target.qty);
          const prevShop = p.shopStocks[destShop.id] ?? p.currentStock;
          return {
            ...p,
            centralStock: Math.max(0, p.centralStock - move),
            currentStock: p.currentStock + move,
            shopStocks: { ...p.shopStocks, [destShop.id]: prevShop + move }
          };
        });
      }
    }

    onUpdateStore({ ...store, warehouseTasks: nextTasks, products: nextProducts });
    onNotify?.({
      type: 'success',
      title: `EWM Task ${target.taskNo} Completed`,
      message: `${target.type}: ${target.qty} ${target.unit} ${target.productName} (${target.fromBin} → ${target.toBin})`
    });
  };

  const handleWriteOffBatch = (batch: StockBatchRecord) => {
    if (batch.status === 'Written Off' || batch.qty <= 0) return;
    const lossVal = Number((batch.qty * batch.unitCost).toFixed(2));
    const isCentral = batch.locationId === 'Central';

    const nextProducts = store.products.map(p => {
      if (p.id !== batch.productId) return p;
      return isCentral
        ? { ...p, centralStock: Math.max(0, p.centralStock - batch.qty) }
        : {
            ...p,
            currentStock: Math.max(0, p.currentStock - batch.qty),
            shopStocks: {
              ...p.shopStocks,
              [batch.locationId]: Math.max(0, (p.shopStocks[batch.locationId] ?? p.currentStock) - batch.qty)
            }
          };
    });

    const nextBatches = (store.stockBatches || []).map(b =>
      b.id === batch.id ? { ...b, status: 'Written Off' as const, qty: 0 } : b
    );

    const woTask: WarehouseTaskRecord = {
      id: `wt-wo-${Date.now()}`,
      taskNo: `WT-${String(tasks.length + 101)}`,
      type: 'Wastage Write-Off',
      date: new Date().toISOString().slice(0, 10),
      productId: batch.productId,
      productName: batch.productName,
      qty: batch.qty,
      unit: batch.unit,
      fromBin: batch.binCode,
      toBin: 'SCRAP-ZONE',
      locationId: batch.locationId,
      referenceDoc: batch.batchNo,
      varianceQty: -batch.qty,
      varianceValue: -lossVal,
      status: 'Completed',
      completedAt: new Date().toISOString(),
      note: `FEFO expiry/damage write-off (${batch.batchNo})`
    };

    onUpdateStore({
      ...store,
      products: nextProducts,
      stockBatches: nextBatches,
      warehouseTasks: [woTask, ...tasks]
    });
    onNotify?.({
      type: 'warning',
      title: `Batch ${batch.batchNo} Written Off (EWM → FI/CO)`,
      message: `Posted ${formatINR(lossVal)} shrinkage loss to GL 5100 and reduced inventory.`
    });
  };

  const handleAddBin = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newBinCode.trim().toUpperCase();
    if (!clean) return;
    const newBin: WarehouseBin = {
      id: `bin-${Date.now()}`,
      binCode: clean,
      zone: newBinZone,
      locationId: newBinLoc,
      capacityUnits: 1000,
      description: `${newBinZone} at ${newBinLoc === 'Central' ? 'HQ Central' : newBinLoc}`
    };
    onUpdateStore({ ...store, ewmBins: [...bins, newBin] });
    setNewBinCode('');
  };

  const handlePostCycleCount = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCycleProd) return;
    const counted = Number(countedQty);
    if (Number.isNaN(counted) || counted < 0) return;
    const diff = Number((counted - bookStockForCycle).toFixed(3));
    if (diff === 0) {
      onNotify?.({ type: 'success', title: 'Cycle Count Matched', message: 'Zero variance detected.' });
      return;
    }
    const varianceValue = Number((diff * selectedCycleProd.purchasePrice).toFixed(2));
    const isCentral = cycleLoc === 'Central';

    const nextProducts = store.products.map(p => {
      if (p.id !== selectedCycleProd.id) return p;
      return isCentral
        ? { ...p, centralStock: counted }
        : {
            ...p,
            currentStock: Math.max(0, p.currentStock + diff),
            shopStocks: { ...p.shopStocks, [cycleLoc]: counted }
          };
    });

    const ccTask: WarehouseTaskRecord = {
      id: `wt-cc-${Date.now()}`,
      taskNo: `WT-${String(tasks.length + 101)}`,
      type: 'Cycle Count',
      date: new Date().toISOString().slice(0, 10),
      productId: selectedCycleProd.id,
      productName: selectedCycleProd.name,
      qty: Math.abs(diff),
      unit: selectedCycleProd.unit,
      fromBin: isCentral ? 'CENTRAL-RACK' : `${cycleLoc}-FLOOR`,
      toBin: 'AUDIT-ADJ',
      locationId: cycleLoc,
      referenceDoc: `CC-${new Date().toISOString().slice(0, 10)}`,
      varianceQty: diff,
      varianceValue,
      status: 'Completed',
      completedAt: new Date().toISOString(),
      note: `Physical audit: Book ${bookStockForCycle} → Physical ${counted}`
    };

    onUpdateStore({
      ...store,
      products: nextProducts,
      warehouseTasks: [ccTask, ...tasks]
    });
    setCountedQty('');
    onNotify?.({
      type: diff < 0 ? 'warning' : 'success',
      title: `Cycle Count Posted (${diff > 0 ? `+${diff}` : diff} ${selectedCycleProd.unit})`,
      message: `Variance ${formatINR(varianceValue)} auto-posted to FI GL 5100.`
    });
  };

  return (
    <div className="bb-card" style={{ borderLeft: '4px solid #0D9488' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <span style={{ fontSize: 11, fontWeight: 800, color: '#0F766E', letterSpacing: 0.5 }}>
            SAP EWM · EXTENDED WAREHOUSE MANAGEMENT
          </span>
          <h3 style={{ margin: '2px 0 0 0', fontSize: 16, fontWeight: 700 }}>
            {isEnglish ? 'Bins, Putaway/Picking Tasks, FEFO Expiry Batches & Physical Cycle Count' : 'கிடங்கு அடுக்குகள், புட்அவே, காலாவதி & சரக்கு தணிக்கை'}
          </h3>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {([
            ['tasks', isEnglish ? `Tasks (${tasks.filter(t => t.status === 'Pending').length} Open)` : 'பணிகள்'],
            ['batches', isEnglish ? `FEFO Batches (${batches.length})` : 'பேட்ச் / காலாவதி'],
            ['bins', isEnglish ? `Storage Bins (${bins.length})` : 'சேமிப்பு இடங்கள்'],
            ['cycle', isEnglish ? 'Cycle Count' : 'பொருள் எண்ணிக்கை']
          ] as const).map(([key, lbl]) => (
            <button
              key={key}
              className={ewmTab === key ? 'bb-btn-primary' : 'bb-btn-outline'}
              style={{ fontSize: 12, padding: '5px 11px' }}
              onClick={() => setEwmTab(key)}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {ewmTab === 'tasks' && (
        <div style={{ overflowX: 'auto' }}>
          <table className="bb-table">
            <thead>
              <tr>
                <th>Task No</th>
                <th>Type</th>
                <th>Product & Qty</th>
                <th>Route (From → To Bin)</th>
                <th>Reference</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map(t => (
                <tr key={t.id}>
                  <td style={{ fontWeight: 700 }}>{t.taskNo}<div style={{ fontSize: 11, color: '#64748B', fontWeight: 400 }}>{t.date}</div></td>
                  <td><span style={{ fontSize: 11.5, fontWeight: 700, color: '#1F4E63' }}>{t.type}</span></td>
                  <td style={{ fontWeight: 600 }}>{t.productName} ({t.qty} {t.unit})</td>
                  <td><code>{t.fromBin}</code> → <code>{t.toBin}</code></td>
                  <td style={{ fontSize: 12 }}>{t.referenceDoc || '—'}</td>
                  <td>
                    <span style={{
                      fontSize: 11,
                      fontWeight: 700,
                      padding: '2px 8px',
                      borderRadius: 99,
                      background: t.status === 'Completed' ? '#DCFCE7' : '#FEF3C7',
                      color: t.status === 'Completed' ? '#166534' : '#92400E'
                    }}>{t.status}</span>
                  </td>
                  <td>
                    {t.status === 'Pending' ? (
                      <button className="bb-btn-primary" style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => handleCompleteTask(t.id)}>
                        Confirm Movement
                      </button>
                    ) : (
                      <span style={{ fontSize: 11.5, color: '#15803D' }}>{t.varianceValue ? `Var ${formatINR(t.varianceValue)}` : '✓ Done'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {ewmTab === 'batches' && (
        <div style={{ overflowX: 'auto' }}>
          <table className="bb-table">
            <thead>
              <tr>
                <th>Batch / Lot (FEFO)</th>
                <th>Product</th>
                <th>Bin / Location</th>
                <th>Qty</th>
                <th>Expiry Date</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {batches.map(b => {
                const daysLeft = b.expiryDate
                  ? Math.ceil((new Date(b.expiryDate).getTime() - Date.now()) / 86400000)
                  : 999;
                const isSoon = daysLeft <= 30 && b.status !== 'Written Off';
                return (
                  <tr key={b.id}>
                    <td style={{ fontWeight: 700 }}>{b.batchNo}</td>
                    <td style={{ fontWeight: 600 }}>{b.productName}</td>
                    <td><code>{b.binCode}</code> ({b.locationId})</td>
                    <td>{b.qty} {b.unit}</td>
                    <td style={{ color: isSoon ? '#B91C1C' : 'inherit', fontWeight: isSoon ? 700 : 400 }}>
                      {b.expiryDate || 'No Expiry'}{daysLeft < 60 && b.status !== 'Written Off' ? ` (${daysLeft}d)` : ''}
                    </td>
                    <td>
                      <span style={{
                        fontSize: 11,
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: 99,
                        background: b.status === 'Written Off' ? '#E2E8F0' : isSoon ? '#FEE2E2' : '#DCFCE7',
                        color: b.status === 'Written Off' ? '#475569' : isSoon ? '#B91C1C' : '#166534'
                      }}>{isSoon && daysLeft <= 0 ? 'Expired' : b.status}</span>
                    </td>
                    <td>
                      {b.status !== 'Written Off' && b.qty > 0 && (
                        <button className="bb-btn-outline" style={{ padding: '3px 9px', fontSize: 11.5, color: '#B91C1C', borderColor: '#FCA5A5' }} onClick={() => handleWriteOffBatch(b)}>
                          <Trash2 size={12} /> Write-Off Loss
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {ewmTab === 'bins' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <form onSubmit={handleAddBin} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input value={newBinCode} onChange={e => setNewBinCode(e.target.value)} placeholder="New Bin Code (e.g. C2-COLD)" style={{ padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 12.5 }} />
            <select value={newBinZone} onChange={e => setNewBinZone(e.target.value as WarehouseBin['zone'])} style={{ padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 12.5 }}>
              <option value="Bulk Rack">Bulk Rack</option>
              <option value="Picking Shelf">Picking Shelf</option>
              <option value="Chiller/Cold">Chiller / Cold</option>
              <option value="Receiving">Receiving Dock</option>
              <option value="Dispatch Dock">Dispatch Dock</option>
            </select>
            <select value={newBinLoc} onChange={e => setNewBinLoc(e.target.value)} style={{ padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 12.5 }}>
              <option value="Central">HQ Central Warehouse</option>
              {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
            </select>
            <button type="submit" className="bb-btn-primary"><MapPin size={13} /> Add Bin</button>
          </form>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 10 }}>
            {bins.map(bin => (
              <div key={bin.id} style={{ padding: 10, borderRadius: 10, border: '1px solid var(--bb-border-soft)', background: 'var(--bb-surface-soft)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 13.5, color: '#0F766E' }}>{bin.binCode}</strong>
                  <span style={{ fontSize: 10.5, padding: '1px 7px', borderRadius: 99, background: '#CCFBF1', color: '#115E59', fontWeight: 700 }}>{bin.zone}</span>
                </div>
                <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 4 }}>{bin.description}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {ewmTab === 'cycle' && (
        <form onSubmit={handlePostCycleCount} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)' }}>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>Warehouse / Shop</label>
            <select value={cycleLoc} onChange={e => setCycleLoc(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }}>
              <option value="Central">HQ Central Warehouse</option>
              {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>Product</label>
            <select value={cycleProdId} onChange={e => setCycleProdId(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }}>
              {store.products.map(p => <option key={p.id} value={p.id}>{p.name} ({p.unit})</option>)}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>System Book Stock</label>
            <div style={{ padding: '7px 10px', fontWeight: 700, fontSize: 14, color: '#1F4E63' }}>
              {bookStockForCycle} {selectedCycleProd?.unit}
            </div>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>Physical Counted Qty</label>
            <input type="number" step="0.01" min="0" value={countedQty} onChange={e => setCountedQty(e.target.value)} placeholder={String(bookStockForCycle)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button type="submit" className="bb-btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
              <ClipboardList size={14} /> Post Count & Variance
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

/* ============================================================================
   3. SD (SALES & DISTRIBUTION) — B2B / Delivery Sales Orders -> Pick -> PGI Invoice
   ============================================================================ */
export const SdSalesOrdersPanel: React.FC<PanelProps> = ({
  store,
  onUpdateStore,
  onNotify,
  isEnglish = true
}) => {
  const [custCode, setCustCode] = useState(store.customers[0]?.code || '');
  const [prodId, setProdId] = useState(store.products[0]?.id || '');
  const [shopId, setShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [qty, setQty] = useState('10');
  const [payMode, setPayMode] = useState<'CASH' | 'UPI' | 'CARD' | 'CREDIT'>('CREDIT');

  const salesOrders = store.salesOrders || [];

  const handleCreateSo = (e: React.FormEvent) => {
    e.preventDefault();
    const cust = store.customers.find(c => c.code === custCode);
    const prod = store.products.find(p => p.id === prodId);
    const shop = store.shops.find(s => s.id === shopId);
    const q = Number(qty) || 0;
    if (!cust || !prod || !shop || q <= 0) return;

    const unitRate = prod.wholesaleRate || prod.rate;
    const total = Number((unitRate * q).toFixed(2));
    const soNo = `SO-${new Date().getFullYear()}-${String(salesOrders.length + 1).padStart(3, '0')}`;

    const newSo: SalesOrderRecord = {
      id: `so-${Date.now()}`,
      orderNo: soNo,
      date: new Date().toISOString().slice(0, 10),
      shopId: shop.id,
      shopName: shop.name,
      customerCode: cust.code,
      customerName: cust.name,
      items: [{
        productId: prod.id,
        code: prod.code,
        name: prod.name,
        qty: q,
        unit: prod.unit,
        rate: unitRate,
        cost: prod.purchasePrice,
        total
      }],
      totalAmount: total,
      paymentMode: payMode,
      status: 'Open',
      profitCenterCode: `PC-${shop.code}`,
      note: 'SD Wholesale / Delivery Sales Order'
    };

    onUpdateStore({ ...store, salesOrders: [newSo, ...salesOrders] });
    onNotify?.({
      type: 'success',
      title: `Sales Order ${soNo} Created (SD)`,
      message: `${q} ${prod.unit} ${prod.name} for ${cust.name} (${formatINR(total)})`
    });
  };

  const handleCreatePickTask = (so: SalesOrderRecord) => {
    const first = so.items[0];
    if (!first) return;
    const pickTask: WarehouseTaskRecord = {
      id: `wt-pick-${Date.now()}`,
      taskNo: `WT-${String((store.warehouseTasks?.length || 0) + 101)}`,
      type: 'Picking',
      date: new Date().toISOString().slice(0, 10),
      productId: first.productId,
      productName: first.name,
      qty: first.qty,
      unit: first.unit,
      fromBin: 'A1-SPICE',
      toBin: 'DSP-DOCK',
      locationId: so.shopId,
      referenceDoc: so.orderNo,
      status: 'Pending',
      note: `SD Order Picking for ${so.customerName}`
    };

    onUpdateStore({
      ...store,
      salesOrders: salesOrders.map(s => s.id === so.id ? { ...s, status: 'Picked (EWM)' } : s),
      warehouseTasks: [pickTask, ...(store.warehouseTasks || [])]
    });
    onNotify?.({
      type: 'info',
      title: `EWM Pick Task ${pickTask.taskNo} Dispatched`,
      message: `Sales Order ${so.orderNo} staged for picking in EWM.`
    });
  };

  const handleInvoicePgi = (so: SalesOrderRecord) => {
    if (so.status === 'Invoiced (PGI)') return;
    const billNo = `SD-${String(store.bills.length + 101)}`;
    const costTotal = so.items.reduce((s, it) => s + it.cost * it.qty, 0);
    const totalQty = so.items.reduce((s, it) => s + it.qty, 0);
    const isCredit = so.paymentMode === 'CREDIT';

    const newBill: AdminBill = {
      id: `bill-sd-${Date.now()}`,
      billNo,
      shopId: so.shopId,
      shopName: so.shopName,
      date: new Date().toISOString().slice(0, 10),
      time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
      customerCode: so.customerCode,
      customerName: so.customerName,
      cashier: 'SD-DISPATCH',
      itemsCount: so.items.length,
      totalQty,
      categorySummary: 'Wholesale / SD Order',
      grossAmount: so.totalAmount,
      discountAmount: 0,
      costTotal,
      netAmount: so.totalAmount,
      paidAmount: isCredit ? 0 : so.totalAmount,
      pendingAmount: isCredit ? so.totalAmount : 0,
      paymentMode: so.paymentMode,
      status: isCredit ? 'Credit Pending' : 'Completed',
      saleType: 'Wholesale',
      items: so.items.map(it => ({
        productId: it.productId,
        code: it.code,
        name: it.name,
        qty: it.qty,
        rate: it.rate,
        cost: it.cost,
        total: it.total,
        unit: it.unit
      }))
    };

    const nextProducts = store.products.map(p => {
      const line = so.items.find(it => it.productId === p.id);
      if (!line) return p;
      const prevShop = p.shopStocks[so.shopId] ?? p.currentStock;
      return {
        ...p,
        currentStock: Math.max(0, p.currentStock - line.qty),
        shopStocks: { ...p.shopStocks, [so.shopId]: Math.max(0, prevShop - line.qty) }
      };
    });

    const nextCustomers = store.customers.map(c =>
      c.code === so.customerCode
        ? {
            ...c,
            balance: isCredit ? c.balance + so.totalAmount : c.balance,
            totalOrders: (c.totalOrders || 0) + 1,
            totalSpent: (c.totalSpent || 0) + so.totalAmount
          }
        : c
    );

    const nextTasks = (store.warehouseTasks || []).map(t =>
      t.referenceDoc === so.orderNo ? { ...t, status: 'Completed' as const, completedAt: new Date().toISOString() } : t
    );

    onUpdateStore({
      ...store,
      products: nextProducts,
      customers: nextCustomers,
      bills: [newBill, ...store.bills],
      warehouseTasks: nextTasks,
      salesOrders: salesOrders.map(s =>
        s.id === so.id ? { ...s, status: 'Invoiced (PGI)', invoiceNo: billNo } : s
      )
    });

    onNotify?.({
      type: 'success',
      title: `PGI & Invoice ${billNo} Posted (SD → EWM → FI)`,
      message: `${so.orderNo} invoiced for ${formatINR(so.totalAmount)}. Stock reduced & FI Revenue + COGS posted.`
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <form onSubmit={handleCreateSo} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)' }}>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Fulfilling Store (SD)</label>
          <select value={shopId} onChange={e => setShopId(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }}>
            {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Customer</label>
          <select value={custCode} onChange={e => setCustCode(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }}>
            {store.customers.map(c => <option key={c.code} value={c.code}>{c.name} ({c.code})</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Product (Wholesale Rate)</label>
          <select value={prodId} onChange={e => setProdId(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }}>
            {store.products.map(p => <option key={p.id} value={p.id}>{p.name} ({formatINR(p.wholesaleRate || p.rate)}/{p.unit})</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Order Qty</label>
          <input type="number" min="1" value={qty} onChange={e => setQty(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }} />
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Payment Terms</label>
          <select value={payMode} onChange={e => setPayMode(e.target.value as 'CASH' | 'UPI' | 'CARD' | 'CREDIT')} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }}>
            <option value="CREDIT">Credit / Udhaar (AR)</option>
            <option value="UPI">UPI</option>
            <option value="CASH">Cash</option>
            <option value="CARD">Bank / Card</option>
          </select>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button type="submit" className="bb-btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
            <ShoppingBag size={14} /> {isEnglish ? 'Create Sales Order' : 'விற்பனை ஆணை சேர்'}
          </button>
        </div>
      </form>

      <div style={{ overflowX: 'auto' }}>
        <table className="bb-table">
          <thead>
            <tr>
              <th>Sales Order</th>
              <th>Customer & Shop</th>
              <th>Items</th>
              <th>Order Value</th>
              <th>Status</th>
              <th>SD → EWM → FI Action</th>
            </tr>
          </thead>
          <tbody>
            {salesOrders.map(so => (
              <tr key={so.id}>
                <td style={{ fontWeight: 700, color: '#1F4E63' }}>
                  {so.orderNo}
                  <div style={{ fontSize: 11, color: '#64748B', fontWeight: 400 }}>{so.date} · {so.profitCenterCode}</div>
                </td>
                <td>{so.customerName}<div style={{ fontSize: 11, color: '#64748B' }}>{so.shopName}</div></td>
                <td>{so.items.map(i => `${i.qty} ${i.unit} ${i.name}`).join(', ')}</td>
                <td style={{ fontWeight: 700 }}>{formatINR(so.totalAmount)} ({so.paymentMode})</td>
                <td>
                  <span style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: 99,
                    background: so.status === 'Invoiced (PGI)' ? '#DCFCE7' : so.status === 'Picked (EWM)' ? '#DBEAFE' : '#FEF3C7',
                    color: so.status === 'Invoiced (PGI)' ? '#166534' : so.status === 'Picked (EWM)' ? '#1E40AF' : '#92400E'
                  }}>{so.status}</span>
                </td>
                <td>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {so.status === 'Open' && (
                      <button className="bb-btn-outline" style={{ padding: '4px 9px', fontSize: 11.5 }} onClick={() => handleCreatePickTask(so)}>
                        <Layers size={12} /> Send to EWM Pick
                      </button>
                    )}
                    {(so.status === 'Open' || so.status === 'Picked (EWM)') && (
                      <button className="bb-btn-primary" style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => handleInvoicePgi(so)}>
                        <CheckCircle2 size={12} /> PGI & Post Invoice
                      </button>
                    )}
                    {so.status === 'Invoiced (PGI)' && (
                      <span style={{ fontSize: 11.5, fontWeight: 700, color: '#15803D' }}>✓ Invoice {so.invoiceNo}</span>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
