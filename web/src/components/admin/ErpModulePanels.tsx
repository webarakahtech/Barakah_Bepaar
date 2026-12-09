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
   1. PURCHASE ORDERS & GOODS RECEIPT (Supplier Order -> Receive Stock -> Bill Check)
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

    onUpdateStore({ ...store, purchaseOrders: [newPo, ...orders] });
    setPoNote('');
    onNotify?.({
      type: 'success',
      title: isEnglish ? `Purchase Order ${poNumber} Created` : `கொள்முதல் ஆணை ${poNumber} உருவாக்கப்பட்டது`,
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
      note: `Move received stock from ${grnPo.poNumber} to ${grnBinCode}`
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
      title: `Stock Received (${grnNo})`,
      message: `Added ${recQty} ${prod.unit} ${prod.name}. Batch ${newBatch.batchNo} & shelf putaway task created.`
    });
  };

  const handleVerifyInvoice = (po: PurchaseOrderRecord) => {
    const nextOrders = orders.map(o =>
      o.id === po.id
        ? { ...o, status: 'Invoiced' as const, invoiceRef: `BILL-${po.poNumber.replace('PO-', '')}` }
        : o
    );
    onUpdateStore({ ...store, purchaseOrders: nextOrders });
    onNotify?.({
      type: 'success',
      title: `Supplier Bill Verified (${po.poNumber})`,
      message: `Order, received stock, and supplier bill matched successfully.`
    });
  };

  const openProductIds = new Set(
    orders.filter(o => o.status === 'Ordered' || o.status === 'Partial GRN').map(o => o.productId)
  );
  const lowStockReorderItems = store.products.filter(
    p => p.currentStock <= p.lowStockThreshold && !openProductIds.has(p.id)
  );

  const handleAutoReorderLowStock = () => {
    if (lowStockReorderItems.length === 0) {
      onNotify?.({
        type: 'info',
        title: isEnglish ? 'No New Reorders Needed' : 'புதிய ஆர்டர் தேவையில்லை',
        message: isEnglish
          ? 'Every low-stock item already has an open Purchase Order or healthy stock.'
          : 'குறைந்த இருப்பு பொருட்களுக்கு ஏற்கனவே ஆர்டர் உள்ளது.'
      });
      return;
    }

    const baseSeq = orders.length + 1;
    const todayIso = new Date().toISOString().slice(0, 10);
    const createdPos: PurchaseOrderRecord[] = lowStockReorderItems.map((prod, idx) => {
      const matchedVendor =
        store.vendors.find(v => v.category.toLowerCase() === prod.category.toLowerCase()) || store.vendors[0];
      const vendorNameVal = matchedVendor?.name || 'Direct Wholesale';
      const vendorIdVal = matchedVendor?.id || 'v-auto';
      const qty = Math.max(prod.boxSize || 10, prod.lowStockThreshold * 2 - prod.currentStock);
      const cost = prod.purchasePrice || Math.round(prod.rate * 0.75);
      const total = Number((qty * cost * 1.05).toFixed(2));
      const poNumber = `PO-${new Date().getFullYear()}-${String(baseSeq + idx).padStart(3, '0')}`;
      return {
        id: `po-auto-${Date.now()}-${idx}`,
        poNumber,
        date: todayIso,
        expectedDate,
        vendorId: vendorIdVal,
        vendorName: vendorNameVal,
        productId: prod.id,
        productName: prod.name,
        orderedQty: qty,
        receivedQty: 0,
        unit: prod.unit,
        unitCost: cost,
        taxRatePct: 5,
        totalAmount: total,
        targetLocation: 'Central',
        costCenterCode: 'CC-HQ-MM',
        status: 'Ordered',
        note: `Auto-reordered (Stock ${prod.currentStock} <= ${prod.lowStockThreshold})`
      };
    });

    onUpdateStore({ ...store, purchaseOrders: [...createdPos, ...orders] });
    onNotify?.({
      type: 'success',
      title: isEnglish
        ? `Created ${createdPos.length} Low-Stock Purchase Order(s)`
        : `${createdPos.length} குறைந்த இருப்பு ஆர்டர்கள் உருவாக்கப்பட்டன`,
      message: `Queued ${createdPos.map(p => p.productName).slice(0, 3).join(', ')}${createdPos.length > 3 ? '...' : ''}.`
    });
  };

  return (
    <div className="bb-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
            {isEnglish ? 'Purchase Orders & Goods Receipt (Order → Receive → Bill Check)' : 'கொள்முதல் ஆணை & சரக்கு வரவு (ஆணை → வரவு → பில் சரிபார்ப்பு)'}
          </h3>
          <div style={{ fontSize: 12, color: '#64748B', marginTop: 2 }}>
            {isEnglish ? 'Track supplier orders before stock arrives, record batch expiry on receipt, and verify bills.' : 'சரக்கு வருவதற்கு முன் ஆர்டர்களைப் பதிவு செய்து, பேட்ச் மற்றும் காலாவதி தேதியுடன் சரக்கைப் பெறவும்.'}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="bb-btn-primary"
            style={{ fontSize: 12, padding: '6px 12px' }}
            onClick={handleAutoReorderLowStock}
          >
            <Plus size={13} />{' '}
            {isEnglish
              ? `Auto-Create Low-Stock Orders (${lowStockReorderItems.length})`
              : `குறைந்த இருப்பு ஆர்டர் (${lowStockReorderItems.length})`}
          </button>
          <span style={{ fontSize: 12, color: '#475569', background: '#F1F5F9', padding: '4px 10px', borderRadius: 99, fontWeight: 600 }}>
            {orders.filter(o => o.status === 'Ordered' || o.status === 'Partial GRN').length} {isEnglish ? 'Open Orders' : 'திறந்த ஆர்டர்கள்'}
          </span>
        </div>
      </div>

      {/* Create Purchase Order Form */}
      <form onSubmit={handleCreatePo} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 16, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)' }}>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Supplier' : 'சப்ளையர்'}</label>
          <select value={vendorId} onChange={e => setVendorId(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }}>
            {store.vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Product' : 'பொருள்'}</label>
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
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Cost / Unit (₹)' : 'அலகு விலை (₹)'}</label>
          <input type="number" min="1" step="0.01" value={unitCost} onChange={e => setUnitCost(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }} />
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'GST %' : 'வரி %'}</label>
          <input type="number" min="0" value={taxRatePct} onChange={e => setTaxRatePct(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }} />
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Store Stock At' : 'பெறும் இடம்'}</label>
          <select value={targetLoc} onChange={e => setTargetLoc(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }}>
            <option value="Central">{isEnglish ? 'HQ Central Warehouse' : 'தலைமை கிடங்கு'}</option>
            {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Expected Date' : 'எதிர்பார்க்கும் தேதி'}</label>
          <input type="date" value={expectedDate} onChange={e => setExpectedDate(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3, fontSize: 12.5 }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button type="submit" className="bb-btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
            <Plus size={14} /> {isEnglish ? 'Create Order' : 'ஆணை உருவாக்கு'}
          </button>
        </div>
      </form>

      {/* PO Queue Table */}
      <div style={{ overflowX: 'auto' }}>
        <table className="bb-table">
          <thead>
            <tr>
              <th>{isEnglish ? 'Order No' : 'ஆணை எண்'}</th>
              <th>{isEnglish ? 'Supplier' : 'சப்ளையர்'}</th>
              <th>{isEnglish ? 'Product' : 'பொருள்'}</th>
              <th>{isEnglish ? 'Ordered / Recvd' : 'ஆர்டர் / வந்தது'}</th>
              <th>{isEnglish ? 'Total (incl. GST)' : 'மொத்தம்'}</th>
              <th>{isEnglish ? 'Status' : 'நிலை'}</th>
              <th>{isEnglish ? 'Next Action' : 'அடுத்த நிலை'}</th>
            </tr>
          </thead>
          <tbody>
            {orders.map(po => {
              const friendlyStatus =
                po.status === 'Invoiced'
                  ? (isEnglish ? 'Bill Checked' : 'பில் சரிபார்க்கப்பட்டது')
                  : po.status === 'GRN Completed'
                    ? (isEnglish ? 'Goods Received' : 'சரக்கு பெறப்பட்டது')
                    : po.status === 'Partial GRN'
                      ? (isEnglish ? 'Part Received' : 'பகுதி பெறப்பட்டது')
                      : (isEnglish ? 'Ordered' : 'ஆர்டர் செய்யப்பட்டது');
              return (
              <tr key={po.id}>
                <td style={{ fontWeight: 700, color: '#1F4E63' }}>
                  {po.poNumber}
                  <div style={{ fontSize: 11, color: '#64748B', fontWeight: 400 }}>{po.date} · {isEnglish ? 'Due' : 'வரவு'}: {po.expectedDate}</div>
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
                    {friendlyStatus}
                  </span>
                </td>
                <td>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {(po.status === 'Ordered' || po.status === 'Partial GRN') && (
                      <button className="bb-btn-primary" style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => openGrnModal(po)}>
                        <PackageCheck size={13} /> {isEnglish ? 'Receive Stock' : 'சரக்கு பெறு'}
                      </button>
                    )}
                    {po.status === 'GRN Completed' && (
                      <button className="bb-btn-outline" style={{ padding: '4px 10px', fontSize: 11.5, color: '#15803D', borderColor: '#86EFAC' }} onClick={() => handleVerifyInvoice(po)}>
                        <CheckCircle2 size={13} /> {isEnglish ? 'Mark Bill Checked' : 'பில் சரிபார்'}
                      </button>
                    )}
                    {po.status === 'Invoiced' && (
                      <span style={{ fontSize: 11.5, color: '#15803D', fontWeight: 600 }}>✓ {po.grnNumber || 'Completed'}</span>
                    )}
                  </div>
                </td>
              </tr>
            );})}
          </tbody>
        </table>
      </div>

      {/* Receive Stock Modal */}
      {grnPo && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 80 }} onClick={() => setGrnPo(null)}>
          <form className="bb-card" style={{ width: 'min(480px, 94vw)', display: 'flex', flexDirection: 'column', gap: 10 }} onClick={e => e.stopPropagation()} onSubmit={handleConfirmGrn}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{isEnglish ? 'Receive Stock Against Order' : 'சரக்கு வரவு பதிவு'} — {grnPo.poNumber}</h3>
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
                <label style={{ fontSize: 12, fontWeight: 600 }}>Batch / Lot No</label>
                <input value={grnBatchNo} onChange={e => setGrnBatchNo(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Expiry Date</label>
                <input type="date" value={grnExpiry} onChange={e => setGrnExpiry(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Store in Rack / Shelf</label>
                <select value={grnBinCode} onChange={e => setGrnBinCode(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {bins.map(b => <option key={b.id} value={b.binCode}>{b.binCode} — {b.description}</option>)}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              <button type="button" className="bb-btn-outline" onClick={() => setGrnPo(null)}>Cancel</button>
              <button type="submit" className="bb-btn-primary">Save Receipt & Add Stock</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

/* ============================================================================
   2. WAREHOUSE TASKS, EXPIRY TRACKER (FEFO) & PHYSICAL STOCK COUNT
   ============================================================================ */
export const EwmWarehousePanel: React.FC<PanelProps> = ({
  store,
  onUpdateStore,
  onNotify,
  isEnglish = true
}) => {
  const [ewmTab, setEwmTab] = useState<'batches' | 'tasks' | 'bins' | 'cycle'>('batches');
  const [newBinCode, setNewBinCode] = useState('');
  const [newBinZone, setNewBinZone] = useState<WarehouseBin['zone']>('Bulk Rack');
  const [newBinLoc, setNewBinLoc] = useState('Central');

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
      title: `Warehouse Task ${target.taskNo} Done`,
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
      note: `Expiry/Damage write-off (${batch.batchNo})`
    };

    onUpdateStore({
      ...store,
      products: nextProducts,
      stockBatches: nextBatches,
      warehouseTasks: [woTask, ...tasks]
    });
    onNotify?.({
      type: 'warning',
      title: `Batch ${batch.batchNo} Written Off`,
      message: `Recorded ${formatINR(lossVal)} wastage/expiry loss and removed expired stock.`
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
      description: `${newBinZone} at ${newBinLoc === 'Central' ? 'HQ Central Warehouse' : newBinLoc}`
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
      onNotify?.({ type: 'success', title: 'Stock Audit Matched', message: 'System stock matches physical count.' });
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
      referenceDoc: `AUDIT-${new Date().toISOString().slice(0, 10)}`,
      varianceQty: diff,
      varianceValue,
      status: 'Completed',
      completedAt: new Date().toISOString(),
      note: `Physical stock count: System ${bookStockForCycle} → Counted ${counted}`
    };

    onUpdateStore({
      ...store,
      products: nextProducts,
      warehouseTasks: [ccTask, ...tasks]
    });
    setCountedQty('');
    onNotify?.({
      type: diff < 0 ? 'warning' : 'success',
      title: `Stock Count Updated (${diff > 0 ? `+${diff}` : diff} ${selectedCycleProd.unit})`,
      message: `Stock updated cleanly; difference value: ${formatINR(varianceValue)}.`
    });
  };

  return (
    <div className="bb-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
            {isEnglish ? 'Expiry Tracker, Warehouse Tasks & Physical Stock Count' : 'காலாவதி கண்காணிப்பு, கிடங்கு பணிகள் & சரக்கு தணிக்கை'}
          </h3>
          <div style={{ fontSize: 12, color: '#64748B', marginTop: 2 }}>
            {isEnglish ? 'Prioritize oldest expiry stock first, track shelf putaway/picking, and log audit differences.' : 'விரைவில் காலாவதியாகும் பொருட்களை முதலில் விற்கவும், கிடங்கு பணிகள் மற்றும் இருப்பை சரிபார்க்கவும்.'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {([
            ['batches', isEnglish ? `Expiry & Batches (${batches.length})` : 'காலாவதி & பேட்ச்'],
            ['tasks', isEnglish ? `Warehouse Tasks (${tasks.filter(t => t.status === 'Pending').length} Open)` : 'கிடங்கு பணிகள்'],
            ['bins', isEnglish ? `Racks & Shelves (${bins.length})` : 'அடுக்குகள்'],
            ['cycle', isEnglish ? 'Physical Stock Count' : 'பொருள் எண்ணிக்கை']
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

      {ewmTab === 'batches' && (
        <div style={{ overflowX: 'auto' }}>
          <table className="bb-table">
            <thead>
              <tr>
                <th>Batch / Lot (Earliest Expiry First)</th>
                <th>Product</th>
                <th>Rack / Location</th>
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
                      {b.expiryDate || 'No Expiry'}{daysLeft < 60 && b.status !== 'Written Off' ? ` (${daysLeft}d left)` : ''}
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
                          <Trash2 size={12} /> Write Off Loss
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

      {ewmTab === 'tasks' && (
        <div style={{ overflowX: 'auto' }}>
          <table className="bb-table">
            <thead>
              <tr>
                <th>Task No</th>
                <th>Type</th>
                <th>Product & Qty</th>
                <th>Move (From → To)</th>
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
                        Mark Done
                      </button>
                    ) : (
                      <span style={{ fontSize: 11.5, color: '#15803D' }}>{t.varianceValue ? `Diff ${formatINR(t.varianceValue)}` : '✓ Done'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {ewmTab === 'bins' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <form onSubmit={handleAddBin} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input value={newBinCode} onChange={e => setNewBinCode(e.target.value)} placeholder="New Rack/Shelf Code (e.g. C2-COLD)" style={{ padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 12.5 }} />
            <select value={newBinZone} onChange={e => setNewBinZone(e.target.value as WarehouseBin['zone'])} style={{ padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 12.5 }}>
              <option value="Bulk Rack">Bulk Rack</option>
              <option value="Picking Shelf">Shop Shelf</option>
              <option value="Chiller/Cold">Chiller / Cold Storage</option>
              <option value="Receiving">Receiving Dock</option>
              <option value="Dispatch Dock">Dispatch Area</option>
            </select>
            <select value={newBinLoc} onChange={e => setNewBinLoc(e.target.value)} style={{ padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 12.5 }}>
              <option value="Central">HQ Central Warehouse</option>
              {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
            </select>
            <button type="submit" className="bb-btn-primary"><MapPin size={13} /> Add Rack</button>
          </form>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 10 }}>
            {bins.map(bin => (
              <div key={bin.id} style={{ padding: 10, borderRadius: 10, border: '1px solid var(--bb-border-soft)', background: 'var(--bb-surface-soft)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 13.5, color: '#1F4E63' }}>{bin.binCode}</strong>
                  <span style={{ fontSize: 10.5, padding: '1px 7px', borderRadius: 99, background: '#E0F2FE', color: '#0369A1', fontWeight: 700 }}>{bin.zone}</span>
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
            <label style={{ fontSize: 12, fontWeight: 600 }}>System Stock</label>
            <div style={{ padding: '7px 10px', fontWeight: 700, fontSize: 14, color: '#1F4E63' }}>
              {bookStockForCycle} {selectedCycleProd?.unit}
            </div>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>Actual Counted Stock</label>
            <input type="number" step="0.01" min="0" value={countedQty} onChange={e => setCountedQty(e.target.value)} placeholder={String(bookStockForCycle)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button type="submit" className="bb-btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
              <ClipboardList size={14} /> Update Stock Count
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

/* ============================================================================
   3. WHOLESALE & DELIVERY ORDERS (Order -> Pack -> Bill & Dispatch)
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
      note: 'Wholesale / Delivery Order'
    };

    onUpdateStore({ ...store, salesOrders: [newSo, ...salesOrders] });
    onNotify?.({
      type: 'success',
      title: `Delivery Order ${soNo} Added`,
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
      note: `Pack order for ${so.customerName}`
    };

    onUpdateStore({
      ...store,
      salesOrders: salesOrders.map(s => s.id === so.id ? { ...s, status: 'Picked (EWM)' } : s),
      warehouseTasks: [pickTask, ...(store.warehouseTasks || [])]
    });
    onNotify?.({
      type: 'info',
      title: `Packing Task ${pickTask.taskNo} Created`,
      message: `Order ${so.orderNo} sent to warehouse packing.`
    });
  };

  const handleInvoicePgi = (so: SalesOrderRecord) => {
    if (so.status === 'Invoiced (PGI)') return;
    const billNo = `BILL-${String(store.bills.length + 101)}`;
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
      cashier: 'ADMIN-DISPATCH',
      itemsCount: so.items.length,
      totalQty,
      categorySummary: 'Wholesale / Delivery',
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
      title: `Bill ${billNo} Created & Dispatched`,
      message: `${so.orderNo} billed for ${formatINR(so.totalAmount)}. Stock & customer balance updated.`
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <form onSubmit={handleCreateSo} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)' }}>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Dispatch Store</label>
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
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Qty</label>
          <input type="number" min="1" value={qty} onChange={e => setQty(e.target.value)} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }} />
        </div>
        <div>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>Payment Mode</label>
          <select value={payMode} onChange={e => setPayMode(e.target.value as 'CASH' | 'UPI' | 'CARD' | 'CREDIT')} style={{ width: '100%', padding: 7, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 3 }}>
            <option value="CREDIT">Credit / Udhaar</option>
            <option value="UPI">UPI</option>
            <option value="CASH">Cash</option>
            <option value="CARD">Bank / Card</option>
          </select>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button type="submit" className="bb-btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
            <ShoppingBag size={14} /> {isEnglish ? 'Add Order' : 'ஆர்டர் சேர்'}
          </button>
        </div>
      </form>

      <div style={{ overflowX: 'auto' }}>
        <table className="bb-table">
          <thead>
            <tr>
              <th>Order No</th>
              <th>Customer & Store</th>
              <th>Items</th>
              <th>Order Value</th>
              <th>Status</th>
              <th>Next Step</th>
            </tr>
          </thead>
          <tbody>
            {salesOrders.map(so => {
              const friendlyStatus =
                so.status === 'Invoiced (PGI)'
                  ? (isEnglish ? 'Billed' : 'பில் இடப்பட்டது')
                  : so.status === 'Picked (EWM)'
                    ? (isEnglish ? 'Packing' : 'பேக்கிங்')
                    : (isEnglish ? 'Open' : 'திறந்த');
              return (
              <tr key={so.id}>
                <td style={{ fontWeight: 700, color: '#1F4E63' }}>
                  {so.orderNo}
                  <div style={{ fontSize: 11, color: '#64748B', fontWeight: 400 }}>{so.date}</div>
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
                  }}>{friendlyStatus}</span>
                </td>
                <td>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {so.status === 'Open' && (
                      <button className="bb-btn-outline" style={{ padding: '4px 9px', fontSize: 11.5 }} onClick={() => handleCreatePickTask(so)}>
                        <Layers size={12} /> Send to Packing
                      </button>
                    )}
                    {(so.status === 'Open' || so.status === 'Picked (EWM)') && (
                      <button className="bb-btn-primary" style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => handleInvoicePgi(so)}>
                        <CheckCircle2 size={12} /> Create Bill & Dispatch
                      </button>
                    )}
                    {so.status === 'Invoiced (PGI)' && (
                      <span style={{ fontSize: 11.5, fontWeight: 700, color: '#15803D' }}>✓ Bill {so.invoiceNo}</span>
                    )}
                  </div>
                </td>
              </tr>
            );})}
          </tbody>
        </table>
      </div>
    </div>
  );
};
