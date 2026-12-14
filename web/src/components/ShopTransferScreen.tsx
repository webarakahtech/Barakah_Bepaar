import React, { useMemo, useState } from 'react';
import {
  AdminStoreData,
  ShopTransferRecord,
  dispatchShopTransferTicket,
  formatINR,
  loadAdminStore,
  receiveShopTransferTicket
} from '../lib/shopStore';
import { STORE_SYNCED_EVENT } from '../lib/offlineSync';
import '../styles/classicTheme.css';

interface ShopTransferScreenProps {
  onClose: () => void;
  isEnglish?: boolean;
  cashierUsername?: string;
  shopId?: string;
  isAdmin?: boolean;
}

interface DraftTransferRow {
  productId: string;
  code: string;
  productName: string;
  unitLabel: string;
  availQty: number;
  qty: number;
  unitRate: number;
}

export const ShopTransferScreen: React.FC<ShopTransferScreenProps> = ({
  onClose,
  isEnglish = true,
  cashierUsername = 'SHOP1',
  shopId,
  isAdmin = false
}) => {
  const [store, setStore] = useState<AdminStoreData>(() => loadAdminStore());
  const activeShop =
    (shopId ? store.shops.find(s => s.id === shopId) : undefined) ||
    store.shops.find(s => s.cashierUsername.toUpperCase() === cashierUsername.toUpperCase()) ||
    store.shops[0];
  const currentShopId = activeShop?.id || 'shop-1';

  const incomingPending = useMemo(
    () =>
      (store.shopTransfers || []).filter(
        t => t.status === 'Dispatched' && (isAdmin || t.toShopId === currentShopId)
      ),
    [store.shopTransfers, currentShopId, isAdmin]
  );

  const [tab, setTab] = useState<'send' | 'receive' | 'history'>(() =>
    incomingPending.length > 0 ? 'receive' : 'send'
  );

  // Send Ticket Form State
  const [fromShopId, setFromShopId] = useState(currentShopId);
  const [toShopId, setToShopId] = useState(
    () => store.shops.find(s => s.id !== currentShopId)?.id || currentShopId
  );
  const [selProdId, setSelProdId] = useState(() => store.products[0]?.id || '');
  const [entryQty, setEntryQty] = useState('1');
  const [entryRate, setEntryRate] = useState(() => {
    const p = store.products[0];
    return p ? String(p.branchRate || p.purchasePrice || p.rate) : '0';
  });
  const [reason, setReason] = useState('');
  const [draftItems, setDraftItems] = useState<DraftTransferRow[]>([]);

  // Receive Ticket State
  const [selectedTicketId, setSelectedTicketId] = useState<string>(() => incomingPending[0]?.id || '');
  const [receiveQtys, setReceiveQtys] = useState<Record<string, number>>({});
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const selectedProduct = store.products.find(p => p.id === selProdId);
  const availAtSource = selectedProduct
    ? (selectedProduct.shopStocks[fromShopId] ?? 0)
    : 0;

  const selectedTicket: ShopTransferRecord | undefined =
    incomingPending.find(t => t.id === selectedTicketId) || incomingPending[0];

  const handleProductChange = (prodId: string) => {
    setSelProdId(prodId);
    const p = store.products.find(x => x.id === prodId);
    if (p) {
      setEntryRate(String(p.branchRate || p.purchasePrice || p.rate || 0));
    }
  };

  const handleAddDraftItem = () => {
    setStatusMsg(null);
    if (!selectedProduct) return;
    const qty = Number(entryQty);
    const rate = Math.max(0, Number(entryRate) || 0);
    if (!qty || qty <= 0) {
      setStatusMsg({ type: 'err', text: 'Enter a valid quantity (> 0).' });
      return;
    }
    const existingQty = draftItems
      .filter(d => d.productId === selectedProduct.id)
      .reduce((s, d) => s + d.qty, 0);
    if (qty + existingQty > availAtSource) {
      setStatusMsg({
        type: 'err',
        text: `Insufficient stock at source shop (Available: ${availAtSource} ${selectedProduct.unit}).`
      });
      return;
    }
    setDraftItems(prev => {
      const idx = prev.findIndex(x => x.productId === selectedProduct.id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], qty: copy[idx].qty + qty, unitRate: rate };
        return copy;
      }
      return [
        ...prev,
        {
          productId: selectedProduct.id,
          code: selectedProduct.code,
          productName: selectedProduct.name,
          unitLabel: selectedProduct.unit,
          availQty: availAtSource,
          qty,
          unitRate: rate
        }
      ];
    });
    setEntryQty('1');
  };

  const handleDispatchTicket = () => {
    setStatusMsg(null);
    const res = dispatchShopTransferTicket({
      fromShopId,
      toShopId,
      items: draftItems.map(d => ({
        productId: d.productId,
        qty: d.qty,
        unitRate: d.unitRate
      })),
      reason,
      dispatchedBy: cashierUsername
    });
    if (!res.ok) {
      setStatusMsg({ type: 'err', text: res.error });
      return;
    }
    setStore(res.store);
    setDraftItems([]);
    setReason('');
    window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: res.store }));
    setStatusMsg({
      type: 'ok',
      text: `Ticket ${res.transfer.transferNo} dispatched to ${res.transfer.toShopName} (Value: ${formatINR(res.transfer.totalValue || 0)} recorded on inter-shop credit).`
    });
  };

  const handleConfirmReceive = () => {
    setStatusMsg(null);
    if (!selectedTicket) return;
    const ticketItems =
      selectedTicket.items && selectedTicket.items.length > 0
        ? selectedTicket.items
        : [
            {
              productId: selectedTicket.productId,
              code: '',
              productName: selectedTicket.productName,
              qty: selectedTicket.qty,
              unitLabel: selectedTicket.unitLabel,
              unitRate: 0,
              lineValue: selectedTicket.totalValue || 0
            }
          ];
    const finalQtys: Record<string, number> = {};
    ticketItems.forEach(it => {
      finalQtys[it.productId] =
        receiveQtys[it.productId] !== undefined ? receiveQtys[it.productId] : it.qty;
    });

    const res = receiveShopTransferTicket({
      transferId: selectedTicket.id,
      receivedBy: cashierUsername,
      receivedQuantities: finalQtys
    });
    if (!res.ok) {
      setStatusMsg({ type: 'err', text: res.error });
      return;
    }
    setStore(res.store);
    setReceiveQtys({});
    window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: res.store }));
    setStatusMsg({
      type: 'ok',
      text: `Ticket ${res.transfer.transferNo} received! Stock has been assigned to ${res.transfer.toShopName}.`
    });
  };

  const myHistory = useMemo(
    () =>
      (store.shopTransfers || []).filter(
        t => isAdmin || t.fromShopId === currentShopId || t.toShopId === currentShopId
      ),
    [store.shopTransfers, currentShopId, isAdmin]
  );

  return (
    <div className="win-child-window" style={{ width: 'min(920px, 96%)', height: 'min(620px, 94%)', margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>
          {isEnglish
            ? `Shop-to-Shop Stock Transfer (${activeShop?.code || 'POS'} · ${activeShop?.name || ''})`
            : 'கடைக்கு கடை சரக்கு மாற்றம்'}
        </span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose} title="Close (Esc)">✕</button>
      </div>

      <div style={{ padding: '8px 10px', background: '#ECE9D8', flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', gap: 8 }}>
        {/* Sub-Tabs */}
        <div className="win-tabs-container">
          <div className={`win-tab ${tab === 'send' ? 'active' : ''}`} onClick={() => { setTab('send'); setStatusMsg(null); }}>
            {isEnglish ? 'Send Stock (Create Ticket)' : 'சரக்கு அனுப்பு'}
          </div>
          <div className={`win-tab ${tab === 'receive' ? 'active' : ''}`} onClick={() => { setTab('receive'); setStatusMsg(null); }}>
            {isEnglish ? `Receive Incoming (${incomingPending.length})` : `பெற வேண்டியவை (${incomingPending.length})`}
          </div>
          <div className={`win-tab ${tab === 'history' ? 'active' : ''}`} onClick={() => { setTab('history'); setStatusMsg(null); }}>
            {isEnglish ? 'Transfer Tickets & Credit' : 'மாற்றப் பட்டியல்'}
          </div>
        </div>

        {statusMsg && (
          <div
            style={{
              padding: '6px 10px',
              fontSize: 11.5,
              fontWeight: 'bold',
              background: statusMsg.type === 'ok' ? '#DCFCE7' : '#FEE2E2',
              color: statusMsg.type === 'ok' ? '#14532D' : '#991B1B',
              border: `1px solid ${statusMsg.type === 'ok' ? '#16A34A' : '#DC2626'}`
            }}
          >
            {statusMsg.text}
          </div>
        )}

        {tab === 'send' && (
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
            {store.shops.length < 2 ? (
              <div style={{ padding: 14, background: '#FEF3C7', border: '1px solid #F59E0B', color: '#92400E', fontWeight: 'bold' }}>
                Add at least 2 shops in Admin HQ → Shops before creating inter-shop transfers.
              </div>
            ) : (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1.4fr', gap: 8, alignItems: 'end', background: '#FFFFFF', padding: 8, border: '1px solid #808080' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>From Shop</label>
                    <select
                      className="win-input-classic"
                      style={{ width: '100%' }}
                      value={fromShopId}
                      disabled={!isAdmin}
                      onChange={e => {
                        const nextFrom = e.target.value;
                        setFromShopId(nextFrom);
                        if (toShopId === nextFrom) {
                          const alt = store.shops.find(s => s.id !== nextFrom);
                          if (alt) setToShopId(alt.id);
                        }
                      }}
                    >
                      {store.shops.map(s => (
                        <option key={s.id} value={s.id}>{s.code} - {s.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>To Destination Shop *</label>
                    <select
                      className="win-input-classic"
                      style={{ width: '100%' }}
                      value={toShopId}
                      onChange={e => setToShopId(e.target.value)}
                    >
                      {store.shops
                        .filter(s => s.id !== fromShopId)
                        .map(s => (
                          <option key={s.id} value={s.id}>{s.code} - {s.name}</option>
                        ))}
                    </select>
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>Transfer Note / Reason</label>
                    <input
                      className="win-input-classic"
                      style={{ width: '100%' }}
                      value={reason}
                      onChange={e => setReason(e.target.value)}
                      placeholder="e.g. Urgent branch stock request"
                    />
                  </div>
                </div>

                {/* Add Product Row */}
                <div style={{ display: 'grid', gridTemplateColumns: '1.8fr 90px 85px 95px 110px', gap: 6, alignItems: 'end', background: '#FFFFFF', padding: 8, border: '1px solid #808080' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>
                      Product (Avail: <span style={{ color: '#15803D' }}>{availAtSource} {selectedProduct?.unit || ''}</span>)
                    </label>
                    <select
                      className="win-input-classic"
                      style={{ width: '100%' }}
                      value={selProdId}
                      onChange={e => handleProductChange(e.target.value)}
                    >
                      {store.products.map(p => (
                        <option key={p.id} value={p.id}>
                          #{p.code} · {p.name} ({p.shopStocks[fromShopId] ?? p.currentStock} {p.unit})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>Qty</label>
                    <input
                      type="number"
                      min="0.01"
                      step="any"
                      className="win-input-classic"
                      style={{ width: '100%', fontWeight: 'bold' }}
                      value={entryQty}
                      onChange={e => setEntryQty(e.target.value)}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>Unit</label>
                    <input className="win-input-classic" style={{ width: '100%' }} readOnly value={selectedProduct?.unit || ''} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>Credit Rate ₹</label>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      className="win-input-classic"
                      style={{ width: '100%' }}
                      value={entryRate}
                      onChange={e => setEntryRate(e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className="win-btn-classic"
                    style={{ height: 22, fontWeight: 'bold', background: '#DBEAFE' }}
                    onClick={handleAddDraftItem}
                  >
                    + Add Item
                  </button>
                </div>

                {/* Draft Ticket Items */}
                <div style={{ flex: 1, overflowY: 'auto', background: '#FFFFFF', border: '1px inset #808080' }}>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead>
                      <tr>
                        <th style={{ width: 65 }}>Code</th>
                        <th>Product</th>
                        <th style={{ width: 65 }}>Unit</th>
                        <th style={{ width: 80, textAlign: 'right' }}>Dispatch Qty</th>
                        <th style={{ width: 90, textAlign: 'right' }}>Credit Rate</th>
                        <th style={{ width: 100, textAlign: 'right' }}>Line Value</th>
                        <th style={{ width: 65, textAlign: 'center' }}>Remove</th>
                      </tr>
                    </thead>
                    <tbody>
                      {draftItems.length === 0 ? (
                        <tr>
                          <td colSpan={7} style={{ textAlign: 'center', color: '#64748B', padding: 14 }}>
                            Select products above and click "+ Add Item" to build this transfer ticket.
                          </td>
                        </tr>
                      ) : (
                        draftItems.map(row => (
                          <tr key={row.productId}>
                            <td style={{ fontWeight: 'bold' }}>{row.code}</td>
                            <td style={{ fontWeight: 'bold' }}>{row.productName}</td>
                            <td>{row.unitLabel}</td>
                            <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{row.qty}</td>
                            <td style={{ textAlign: 'right' }}>₹{row.unitRate.toFixed(2)}</td>
                            <td style={{ textAlign: 'right', fontWeight: 'bold' }}>₹{(row.qty * row.unitRate).toFixed(2)}</td>
                            <td style={{ textAlign: 'center' }}>
                              <button
                                type="button"
                                className="win-btn-classic"
                                style={{ color: '#B91C1C', padding: '0 6px' }}
                                onClick={() => setDraftItems(prev => prev.filter(x => x.productId !== row.productId))}
                              >
                                ✕
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#FFFFFF', padding: '6px 10px', border: '1px solid #808080' }}>
                  <span style={{ fontSize: 11.5, fontWeight: 'bold', color: '#000080' }}>
                    Items: {draftItems.length} · Total Inter-Shop Credit Value:{' '}
                    <span style={{ color: '#B45309' }}>
                      {formatINR(draftItems.reduce((s, d) => s + d.qty * d.unitRate, 0))}
                    </span>{' '}
                    (No cash mode at dispatch; tracked as Credit)
                  </span>
                  <button
                    type="button"
                    className="win-btn-classic"
                    disabled={draftItems.length === 0}
                    style={{
                      height: 'auto',
                      minHeight: 28,
                      padding: '4px 14px',
                      fontWeight: 'bold',
                      background: draftItems.length > 0 ? '#DCFCE7' : '#E2E8F0',
                      color: '#14532D'
                    }}
                    onClick={handleDispatchTicket}
                  >
                    Dispatch Transfer Ticket →
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {tab === 'receive' && (
          <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '260px 1fr', gap: 8, overflow: 'hidden' }}>
            {/* Incoming Ticket List */}
            <div style={{ background: '#FFFFFF', border: '1px inset #808080', overflowY: 'auto', padding: 6 }}>
              <div style={{ fontSize: 11, fontWeight: 'bold', color: '#000080', marginBottom: 6 }}>
                Pending Tickets to Receive ({incomingPending.length})
              </div>
              {incomingPending.length === 0 ? (
                <div style={{ fontSize: 11, color: '#64748B', padding: 8 }}>No incoming dispatched tickets right now.</div>
              ) : (
                incomingPending.map(t => (
                  <div
                    key={t.id}
                    onClick={() => { setSelectedTicketId(t.id); setReceiveQtys({}); }}
                    style={{
                      padding: '6px 8px',
                      marginBottom: 6,
                      cursor: 'pointer',
                      border: selectedTicket?.id === t.id ? '2px solid #000080' : '1px solid #CBD5E1',
                      background: selectedTicket?.id === t.id ? '#DBEAFE' : '#F8FAFC'
                    }}
                  >
                    <div style={{ fontWeight: 'bold', fontSize: 11.5, color: '#000080' }}>{t.transferNo}</div>
                    <div style={{ fontSize: 10.5 }}>From: <b>{t.fromShopName}</b></div>
                    <div style={{ fontSize: 10.5, color: '#475569' }}>
                      {t.date} · {t.items?.length || 1} item(s) · {formatINR(t.totalValue || 0)}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Selected Ticket Item Verification */}
            <div style={{ background: '#FFFFFF', border: '1px inset #808080', display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 8, gap: 8 }}>
              {!selectedTicket ? (
                <div style={{ color: '#64748B', fontSize: 12, padding: 16 }}>Select an incoming ticket on the left to inspect and receive products.</div>
              ) : (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #CBD5E1', paddingBottom: 6 }}>
                    <div>
                      <strong style={{ fontSize: 13, color: '#000080' }}>{selectedTicket.transferNo}</strong>{' '}
                      <span style={{ fontSize: 11 }}>({selectedTicket.fromShopName} → {selectedTicket.toShopName})</span>
                      <div style={{ fontSize: 11, color: '#64748B' }}>Note: {selectedTicket.reason}</div>
                    </div>
                    <div style={{ textAlign: 'right', fontSize: 11 }}>
                      Credit Value: <strong style={{ color: '#B45309' }}>{formatINR(selectedTicket.totalValue || 0)}</strong>
                    </div>
                  </div>

                  <div style={{ flex: 1, overflowY: 'auto' }}>
                    <table className="vanigam-grid vanigam-grid-white">
                      <thead>
                        <tr>
                          <th>Product</th>
                          <th style={{ width: 65 }}>Unit</th>
                          <th style={{ width: 85, textAlign: 'right' }}>Dispatched</th>
                          <th style={{ width: 95, textAlign: 'right' }}>Receive Qty</th>
                          <th style={{ width: 90, textAlign: 'right' }}>Credit Val</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(selectedTicket.items && selectedTicket.items.length > 0
                          ? selectedTicket.items
                          : [{
                              productId: selectedTicket.productId,
                              code: '',
                              productName: selectedTicket.productName,
                              qty: selectedTicket.qty,
                              unitLabel: selectedTicket.unitLabel,
                              unitRate: 0,
                              lineValue: selectedTicket.totalValue || 0
                            }]
                        ).map(it => {
                          const recVal = receiveQtys[it.productId] !== undefined ? receiveQtys[it.productId] : it.qty;
                          return (
                            <tr key={it.productId}>
                              <td style={{ fontWeight: 'bold' }}>{it.productName}</td>
                              <td>{it.unitLabel}</td>
                              <td style={{ textAlign: 'right' }}>{it.qty}</td>
                              <td style={{ padding: 2 }}>
                                <input
                                  type="number"
                                  min="0"
                                  max={it.qty}
                                  step="any"
                                  className="win-input-classic"
                                  style={{ width: '100%', textAlign: 'right', fontWeight: 'bold' }}
                                  value={recVal}
                                  onChange={e =>
                                    setReceiveQtys(prev => ({
                                      ...prev,
                                      [it.productId]: Math.max(0, Math.min(it.qty, Number(e.target.value) || 0))
                                    }))
                                  }
                                />
                              </td>
                              <td style={{ textAlign: 'right', fontWeight: 'bold' }}>
                                ₹{(recVal * (it.unitRate || 0)).toFixed(2)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: 10.5, color: '#475569' }}>
                      Confirming assigns checked quantities to {selectedTicket.toShopName} (any short qty returns to {selectedTicket.fromShopName}).
                    </span>
                    <button
                      type="button"
                      className="win-btn-classic"
                      style={{ height: 'auto', minHeight: 28, padding: '4px 14px', fontWeight: 'bold', background: '#DCFCE7', color: '#14532D' }}
                      onClick={handleConfirmReceive}
                    >
                      ✓ Confirm & Assign Stock to Shop
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {tab === 'history' && (
          <div style={{ flex: 1, overflowY: 'auto', background: '#FFFFFF', border: '1px inset #808080' }}>
            <table className="vanigam-grid vanigam-grid-white">
              <thead>
                <tr>
                  <th style={{ width: 80 }}>Ticket No</th>
                  <th style={{ width: 85 }}>Date</th>
                  <th>From → To</th>
                  <th>Products</th>
                  <th style={{ width: 85, textAlign: 'right' }}>Credit ₹</th>
                  <th style={{ width: 95 }}>Credit Status</th>
                  <th style={{ width: 85 }}>Transfer</th>
                </tr>
              </thead>
              <tbody>
                {myHistory.map(tr => (
                  <tr key={tr.id}>
                    <td style={{ fontWeight: 'bold', color: '#000080' }}>{tr.transferNo}</td>
                    <td>{tr.date}</td>
                    <td>{tr.fromShopName} → <b>{tr.toShopName}</b></td>
                    <td>
                      {tr.items && tr.items.length > 0
                        ? tr.items.map(it => `${it.receivedQty ?? it.qty} ${it.unitLabel} ${it.productName}`).join(', ')
                        : `${tr.qty} ${tr.unitLabel} ${tr.productName}`}
                    </td>
                    <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{formatINR(tr.totalValue || 0)}</td>
                    <td style={{ fontWeight: 'bold', color: tr.creditStatus === 'Settled' ? '#15803D' : '#B45309' }}>
                      {tr.creditStatus || 'Credit (Due)'}
                    </td>
                    <td style={{ fontWeight: 'bold', color: tr.status === 'Received' ? '#15803D' : '#0369A1' }}>
                      {tr.status === 'Dispatched' ? 'In Transit' : 'Received'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
