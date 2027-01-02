import React, { useEffect, useState, useMemo, useRef } from 'react';
import {
  Plus,
  Store,
  Edit3,
  ArrowRightLeft,
  Download,
  MessageCircle,
  Search,
  CheckCircle2,
  X,
  Calendar,
  Monitor,
  RefreshCw,
  Tag,
  Printer,
  RotateCcw,
  FileText,
  Clock,
  Trash2,
  Upload,
  Globe,
  Layers,
  Lock
} from 'lucide-react';
import {
  applyPurchaseReceivingToStore,
  computePurchaseReceivingPreview,
  createFreshPurchaseIntent,
  getReceivingUnitOptions,
  loadPurchaseIntent,
  markPurchaseIntentCommitted,
  preparePurchaseIntentForEdit,
  PURCHASE_INTENT_CHANGED_EVENT,
  type PurchaseIntentRecord,
  savePurchaseIntent,
  savePurchaseIntentLocked,
  startSeparatePurchaseFromQueuedIntent
} from '../../lib/cr01Workflow';
import {
  hasTrackedPendingDeltaOp,
  reconcileOrRetryDeltaOp,
  supersedeQueuedDeltaOp,
  verifyDeltaOpReceipt
} from '../../lib/offlineSync';
import {
  buildStockReportData,
  DEFAULT_STOCK_REPORT_THRESHOLDS,
  exportStockReportXlsx,
  type StockReportFilters,
  type StockVelocityFilter
} from '../../lib/stockReport';
import {
  AdminStoreData,
  AdminProduct,
  AdminBill,
  CompanyProfile,
  ShopProfile,
  MAX_STANDARD_SHOPS,
  formatINR,
  exportRowsToCSV,
  buildDailyClosingWhatsAppMessage,
  getConfiguredUpiAccounts,
  UpiAccountConfig,
  dispatchShopTransferTicket,
  getAvailableBaseUnits,
  getDefaultCountUnitName,
  receiveShopTransferTicket,
  settleShopTransferCredit,
  getBillPaymentTotals,
  getBillOriginalPaymentAttribution,
  computeUnifiedFinancialReconciliationSummary,
  isBillEditPendingReview,
  summarizeUdharCollections,
  computeDayEndCashReconciliation,
  localTodayStr,
  applyShopToHqReturn,
  computeSoldPriceAnalytics,
  resolveShopSubMasterRate,
  validateShopRateOverride,
  collectCustomerUdharPayment,
  hydrateAdminStoreDefaults,
  resolveCustomerPaymentShopId,
  validateExactSettlementAmount
} from '../../lib/shopStore';
import {
  addStock3,
  isPackContainerUnit,
  resolveDefaultPackContentUnit,
  roundStock3,
  sumShopStocks,
  toMilliUnits
} from '../../lib/uom';
import { formatPackAndPiecesBreakdown, matchesNormalizedProductQuery } from '../../lib/masterHelpers';
import { buildGstr1ExportData, buildGstr1ReconciliationRows } from '../../lib/posBillingHelpers';
import { isDecimalUnit, parseAllocationQtyToSafeMilli } from '../../lib/hqAllocation';
import { computeShopProfitabilityMatrix } from '../../lib/cr03ExpensesAndProfit';
import {
  CASHIER_PRESET_PERMISSIONS,
  createAllPermissions,
  getPermissionsForUser,
  hasAnyShopManagerPermission,
  inferPosRolePreset,
  loadUsers,
  savePermissionsForUser,
  saveUsers,
  SHOP_MANAGER_PRESET_PERMISSIONS,
  UserAccount,
  UserPermissions
} from '../../lib/userStore';
import {
  MmProcurementPanel,
  EwmWarehousePanel,
  SdSalesOrdersPanel
} from './ErpModulePanels';
import {
  computeFinancialStatements,
  getAllJournalEntries
} from '../../lib/erpEngine';
import {
  createUserInApi,
  deleteUserInApi,
  fetchUsersFromApi,
  getApiToken,
  saveUserPermissionsInApi,
  updateUserPasswordInApi
} from '../../lib/apiClient';
import { TurnoverSplineChart, AccuracyGaugeChart } from './AdminCharts';
import { AdminNotifyFn, AdminConfirmFn, AdminDeltaResult, DispatchSlipData } from './AdminNotifications';
import { InventoryProductDialog } from './InventoryProductDialog';
import { AdminDeltaAction } from '../../lib/apiClient';

/* ============================================================================
   1. SHOPS & BRANCH ALLOCATION VIEW (1 Pre-seeded Shop, Max 5 Shops)
   ============================================================================ */
export const AdminShopsView: React.FC<{
  store: AdminStoreData;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => void | Promise<AdminDeltaResult>;
  onNotify?: AdminNotifyFn;
  onOpenDispatchSlip?: (slip: DispatchSlipData) => void;
  onNavigate?: (tab: string) => void;
  isEnglish?: boolean;
}> = ({ store, onUpdateStore, onDeltaUpdate, onNotify, onOpenDispatchSlip, onNavigate, isEnglish = true }) => {
  const [inspectShopId, setInspectShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [inlinePriceDrafts, setInlinePriceDrafts] = useState<Record<string, string>>({});

  // Shop -> HQ Return state
  const [retProductId, setRetProductId] = useState(store.products[0]?.id || '');
  const [retShopId, setRetShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [retQty, setRetQty] = useState('5');
  const [retNote, setRetNote] = useState('Surplus stock returned to HQ Warehouse');
  const [isReturningHq, setIsReturningHq] = useState(false);
  const returnLockRef = useRef(false);

  // Shop-to-Shop Transfer (IST) state
  const [trProductId, setTrProductId] = useState(store.products[0]?.id || '');
  const [trFromShopId, setTrFromShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [trToShopId, setTrToShopId] = useState(store.shops[1]?.id || store.shops[0]?.id || 'shop-1');
  const [trQty, setTrQty] = useState('10');
  const [trReason, setTrReason] = useState('Inter-branch stock balancing');
  const [settleTargetId, setSettleTargetId] = useState<string | null>(null);
  const [settleAmt, setSettleAmt] = useState('');
  const [settleMode, setSettleMode] = useState<'CASH' | 'UPI' | 'BANK'>('UPI');
  const [settleNote, setSettleNote] = useState('');

  // Keep branch & product dropdown selections valid after cloud store hydration
  useEffect(() => {
    const firstShop = store.shops[0]?.id || '';
    const secondShop = store.shops[1]?.id || firstShop;
    if (firstShop) {
      if (!store.shops.some(s => s.id === inspectShopId)) setInspectShopId(firstShop);
      if (!store.shops.some(s => s.id === retShopId)) setRetShopId(firstShop);
      if (!store.shops.some(s => s.id === trFromShopId)) setTrFromShopId(firstShop);
      if (!store.shops.some(s => s.id === trToShopId)) setTrToShopId(secondShop);
    }
    const firstProd = store.products[0]?.id || '';
    if (firstProd) {
      if (!store.products.some(p => p.id === retProductId)) setRetProductId(firstProd);
      if (!store.products.some(p => p.id === trProductId)) setTrProductId(firstProd);
    }
  }, [store.shops, store.products, inspectShopId, retShopId, trFromShopId, trToShopId, retProductId, trProductId]);

  const handleReturnToHq = async (e: React.FormEvent) => {
    e.preventDefault();
    if (returnLockRef.current || isReturningHq) return;
    const prod = store.products.find(p => p.id === retProductId);
    if (!prod) {
      onNotify?.({ type: 'error', title: 'Return Blocked', message: 'Selected product was not found.' });
      return;
    }
    const parsedQty = parseAllocationQtyToSafeMilli({
      rawInput: retQty,
      unit: prod.unit,
      decimalAllowed: isDecimalUnit(prod.unit),
      usePack: false,
      boxSize: 1,
      hqMilli: toMilliUnits(Number(prod.centralStock) || 0)
    });
    if (!parsedQty.ok) {
      onNotify?.({ type: 'error', title: 'Return Blocked', message: parsedQty.error });
      return;
    }
    const safeQtyNum = parsedQty.totalMilli / 1000;
    const res = applyShopToHqReturn(store, {
      productId: retProductId,
      shopId: retShopId,
      qty: safeQtyNum,
      note: retNote
    });
    if (!res.ok) {
      onNotify?.({ type: 'error', title: 'Return Blocked', message: res.error });
      return;
    }
    returnLockRef.current = true;
    setIsReturningHq(true);
    try {
      if (onDeltaUpdate) {
        const outcome = await onDeltaUpdate(res.store, 'return_to_hq', {
          id: `ret-hq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          productId: retProductId,
          shopId: retShopId,
          qty: safeQtyNum,
          note: retNote
        });
        if (outcome && !outcome.ok) return;
      } else {
        onUpdateStore(res.store);
      }
      onNotify?.({
        type: 'success',
        title: 'Stock Returned to HQ',
        message: `${safeQtyNum} ${res.updatedProduct.unit} of ${res.updatedProduct.name} credited back to HQ Warehouse (${res.updatedProduct.centralStock} ${res.updatedProduct.unit}).`
      });
    } finally {
      returnLockRef.current = false;
      setIsReturningHq(false);
    }
  };

  const handleShopToShopTransfer = (e: React.FormEvent) => {
    e.preventDefault();
    const qty = Number(trQty);
    const res = dispatchShopTransferTicket({
      fromShopId: trFromShopId,
      toShopId: trToShopId,
      items: [{ productId: trProductId, qty }],
      reason: trReason,
      dispatchedBy: 'ADMIN'
    });
    if (!res.ok) {
      onNotify?.({
        type: 'error',
        title: 'Transfer Dispatch Failed',
        message: res.error
      });
      return;
    }

    const slip: DispatchSlipData = {
      refNo: res.transfer.transferNo,
      date: res.transfer.date,
      fromLocation: res.transfer.fromShopName,
      toLocation: res.transfer.toShopName,
      productName: res.transfer.productName,
      qty: res.transfer.qty,
      unit: res.transfer.unitLabel,
      note: res.transfer.reason
    };

    onNotify?.({
      type: 'success',
      title: `Transfer ${res.transfer.transferNo} Dispatched`,
      message: `${res.transfer.qty} ${res.transfer.unitLabel} ${res.transfer.productName}: ${res.transfer.fromShopName} → ${res.transfer.toShopName}`,
      meta: `In-Transit until ${res.transfer.toShopName} confirms receipt · Credit Value: ${formatINR(res.transfer.totalValue || 0)}`,
      action: onOpenDispatchSlip
        ? { label: 'Print Transfer Slip', icon: 'print', onClick: () => onOpenDispatchSlip(slip) }
        : undefined
    });
  };

  const handleMarkTransferReceived = (trId: string) => {
    const res = receiveShopTransferTicket({ transferId: trId, receivedBy: 'ADMIN' });
    if (!res.ok) {
      onNotify?.({ type: 'error', title: 'Receive Failed', message: res.error });
      return;
    }
    onNotify?.({
      type: 'success',
      title: `Ticket ${res.transfer.transferNo} Received`,
      message: `Stock assigned to ${res.transfer.toShopName}.`
    });
  };

  const handleSettleCreditSubmit = (trId: string) => {
    const res = settleShopTransferCredit({
      transferId: trId,
      amount: Number(settleAmt) || 0,
      mode: settleMode,
      note: settleNote
    });
    if (!res.ok) {
      onNotify?.({ type: 'error', title: 'Settlement Failed', message: res.error });
      return;
    }
    setSettleTargetId(null);
    setSettleAmt('');
    setSettleNote('');
    onNotify?.({
      type: 'success',
      title: `Credit Updated · ${res.transfer.transferNo}`,
      message: `${res.transfer.creditStatus} (${formatINR(res.transfer.paidAmount || 0)} / ${formatINR(res.transfer.totalValue || 0)})`
    });
  };

  const soldAnalytics = useMemo(() => computeSoldPriceAnalytics(store), [store]);
  void onNavigate;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Shop-to-Shop Stock Transfer (IST) at Top of Shops View */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>
            {isEnglish ? 'Shop-to-Shop Stock Transfer (IST Records)' : 'கடைக்குக் கடை சரக்கு மாற்றம் (IST பதிவுகள்)'}
          </h3>
          <span style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
            {store.shops.length < 2
              ? (isEnglish ? 'Add a 2nd branch in Settings to dispatch live between shops' : 'கடைகளுக்கு இடையே அனுப்ப Settings-இல் 2வது கிளையைச் சேர்க்கவும்')
              : (isEnglish ? `${store.shops.length} Branches ready for inter-shop transfer` : `${store.shops.length} கிளைகள் சரக்கு மாற்றத்திற்கு தயார்`)}
          </span>
        </div>

        <form onSubmit={handleShopToShopTransfer} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
          <select
            value={trFromShopId}
            onChange={e => setTrFromShopId(e.target.value)}
            style={{ flex: 1, minWidth: 150, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          >
            {store.shops.map(s => (
              <option key={s.id} value={s.id}>{isEnglish ? 'From:' : 'இருந்து:'} {s.code} - {s.name}</option>
            ))}
          </select>
          <select
            value={trToShopId}
            onChange={e => setTrToShopId(e.target.value)}
            style={{ flex: 1, minWidth: 150, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          >
            {store.shops.map(s => (
              <option key={s.id} value={s.id}>{isEnglish ? 'To:' : 'பெறுபவர்:'} {s.code} - {s.name}</option>
            ))}
          </select>
          <select
            value={trProductId}
            onChange={e => setTrProductId(e.target.value)}
            style={{ flex: 1.4, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          >
            {store.products.map(p => (
              <option key={p.id} value={p.id}>{p.name} ({p.unit})</option>
            ))}
          </select>
          <input
            type="number"
            step="0.001"
            min="0.001"
            value={trQty}
            onChange={e => setTrQty(e.target.value)}
            placeholder={isEnglish ? 'Qty' : 'அளவு'}
            style={{ width: 80, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          />
          <input
            value={trReason}
            onChange={e => setTrReason(e.target.value)}
            placeholder={isEnglish ? 'Transfer note / reason' : 'மாற்றக் குறிப்பு / காரணம்'}
            style={{ flex: 1.2, minWidth: 160, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          />
          <button type="submit" className="bb-btn-primary">
            <ArrowRightLeft size={14} /> {isEnglish ? 'Dispatch Transfer' : 'மாற்றத்தை அனுப்பு'}
          </button>
        </form>

        <div className="bb-banner-amber" style={{ display: 'flex', gap: 14, flexWrap: 'wrap', padding: '10px 14px', borderRadius: 10, marginBottom: 14, fontSize: 12.5 }}>
          <div>
            In-Transit Tickets:{' '}
            <strong style={{ color: 'var(--bb-accent-link)' }}>
              {(store.shopTransfers || []).filter(t => t.status === 'Dispatched').length}
            </strong>
          </div>
          <div>
            Inter-Shop Credit Outstanding:{' '}
            <strong style={{ color: 'var(--bb-status-amber)' }}>
              {formatINR((store.shopTransfers || []).reduce((s, t) => s + Math.max(0, (t.totalValue || 0) - (t.paidAmount || 0)), 0))}
            </strong>
          </div>
          <div style={{ color: 'var(--bb-text-muted)' }}>
            Stock deducts from source on Dispatch and assigns to destination only on Receipt confirmation.
          </div>
        </div>

        <table className="bb-table">
          <thead>
            <tr>
              <th>{isEnglish ? 'Ticket No' : 'மாற்ற எண்'}</th>
              <th>{isEnglish ? 'Date' : 'தேதி'}</th>
              <th>{isEnglish ? 'Route (From → To)' : 'பாதை (இருந்து → பெறுபவர்)'}</th>
              <th>{isEnglish ? 'Products' : 'பொருள்'}</th>
              <th>{isEnglish ? 'Inter-Shop Credit' : 'கடன் மதிப்பு'}</th>
              <th>{isEnglish ? 'Status & Actions' : 'நிலை'}</th>
            </tr>
          </thead>
          <tbody>
            {(store.shopTransfers || []).map(tr => {
              const totalVal = Number(tr.totalValue || 0);
              const paidVal = Number(tr.paidAmount || 0);
              const dueVal = Math.max(0, Number((totalVal - paidVal).toFixed(2)));
              return (
                <React.Fragment key={tr.id}>
                  <tr>
                    <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{tr.transferNo}</td>
                    <td>{tr.date}</td>
                    <td>
                      <div>{tr.fromShopName} → <strong>{tr.toShopName}</strong></div>
                      <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{tr.reason}</div>
                    </td>
                    <td>
                      {tr.items && tr.items.length > 0 ? (
                        <div style={{ fontSize: 12 }}>
                          {tr.items.map((it, idx) => (
                            <div key={idx}>
                              <strong>{it.receivedQty ?? it.qty} {it.unitLabel}</strong> {it.productName}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <strong>{tr.qty} {tr.unitLabel} {tr.productName}</strong>
                      )}
                    </td>
                    <td>
                      <div style={{ fontWeight: 700 }}>{formatINR(totalVal)}</div>
                      {totalVal > 0 && (
                        <div style={{ fontSize: 11, color: dueVal > 0 ? 'var(--bb-status-amber)' : 'var(--bb-status-green)', fontWeight: 600 }}>
                          {dueVal > 0 ? `Due: ${formatINR(dueVal)}` : `Settled (${tr.settlementMode || 'PAID'})`}
                        </div>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        {tr.status === 'Received' ? (
                          <span style={{ color: 'var(--bb-status-green)', fontWeight: 700, fontSize: 12 }}>✓ Received</span>
                        ) : (
                          <button
                            className="bb-btn-outline bb-btn-info-outline"
                            style={{ padding: '3px 9px', fontSize: 11.5 }}
                            onClick={() => handleMarkTransferReceived(tr.id)}
                          >
                            In Transit · Mark Received
                          </button>
                        )}
                        {dueVal > 0 && (
                          <button
                            className="bb-btn-outline bb-btn-amber-outline"
                            style={{ padding: '3px 9px', fontSize: 11.5 }}
                            onClick={() => {
                              setSettleTargetId(prev => (prev === tr.id ? null : tr.id));
                              setSettleAmt(String(dueVal));
                            }}
                          >
                            Settle Credit
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {settleTargetId === tr.id && (
                    <tr className="bb-row-edited">
                      <td colSpan={6} style={{ padding: '8px 12px' }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
                          <strong>Collect {tr.toShopName} → {tr.fromShopName}:</strong>
                          <input
                            type="number"
                            min="1"
                            max={dueVal}
                            value={settleAmt}
                            onChange={e => setSettleAmt(e.target.value)}
                            style={{ width: 100, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)' }}
                          />
                          <select
                            value={settleMode}
                            onChange={e => setSettleMode(e.target.value as 'CASH' | 'UPI' | 'BANK')}
                            style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)' }}
                          >
                            <option value="UPI">UPI</option>
                            <option value="CASH">Cash</option>
                            <option value="BANK">Bank Transfer</option>
                          </select>
                          <input
                            value={settleNote}
                            onChange={e => setSettleNote(e.target.value)}
                            placeholder="Settlement note / ref"
                            style={{ flex: 1, minWidth: 160, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)' }}
                          />
                          <button className="bb-btn-primary" style={{ padding: '5px 12px', fontSize: 12 }} onClick={() => handleSettleCreditSubmit(tr.id)}>
                            Save Settlement
                          </button>
                          <button className="bb-btn-outline" style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => setSettleTargetId(null)}>
                            Cancel
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Shop Inventory, Custom Pricing (HQ Price vs Shop Price) & Sold Price Audit */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
              {isEnglish ? 'Shop Stock, Shop Pricing & Sold Price Audit' : 'கடை இருப்பு, விலை & விற்பனை விலை தணிக்கை'}
            </h2>
            <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
              {isEnglish
                ? 'Inspect branch-assigned stock, override shop prices (>= HQ Base Price), and track avg/min/max sold prices. Manage/add branches under Settings.'
                : 'கடை வாரியான இருப்பு மற்றும் விலைகளை நிர்வகிக்கவும் (புதிய கடை சேர்க்க Settings-க்கு செல்லவும்).'}
            </div>
          </div>
          <select
            value={inspectShopId}
            onChange={e => setInspectShopId(e.target.value)}
            style={{ padding: '7px 12px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13, fontWeight: 700 }}
          >
            {store.shops.map(sh => (
              <option key={sh.id} value={sh.id}>{sh.code} — {sh.name}</option>
            ))}
          </select>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Product / Sub-Master' : 'பொருள் / துணைப் பெயர்'}</th>
                <th>{isEnglish ? 'HQ Stock' : 'தலைமை இருப்பு'}</th>
                <th>{isEnglish ? 'Shop Assigned Stock' : 'கடை இருப்பு'}</th>
                <th>{isEnglish ? 'HQ Price' : 'தலைமை விலை'}</th>
                <th>{isEnglish ? 'Shop Price (₹)' : 'கடை விலை (₹)'}</th>
                <th>{isEnglish ? 'Sold Qty & Price (Avg / Min-Max)' : 'விற்ற அளவு & விலை'}</th>
              </tr>
            </thead>
            <tbody>
              {store.products.flatMap(p => {
                const shopStock = roundStock3(p.shopStocks?.[inspectShopId] ?? 0);
                const activeSubs = (p.variants || []).filter(v => !v.archived);
                const subRows: { subId: string; code: string; label: string; hqRate: number }[] =
                  activeSubs.length > 0
                    ? activeSubs.map(v => ({
                      subId: v.id,
                      code: v.code || p.code,
                      label: `${p.name} → ${v.label}`,
                      hqRate: v.rate
                    }))
                    : [{ subId: '__base__', code: p.code, label: `${p.name} (Legacy Direct ${p.unit})`, hqRate: p.rate }];
                return subRows.map((sr, srIdx) => {
                  const key = `${inspectShopId}::${p.id}::${sr.subId}::${sr.hqRate}`;
                  const activeShopPrice = resolveShopSubMasterRate(p, inspectShopId, sr.subId);
                  const draft = inlinePriceDrafts[key] ?? String(activeShopPrice);
                  const stat = soldAnalytics.find(
                    a => a.shopId === inspectShopId && a.productId === p.id && a.subMasterId === sr.subId
                  );
                  const isPriceOverridden = activeShopPrice > sr.hqRate;
                  return (
                    <tr key={key}>
                      <td>
                        <div style={{ fontWeight: srIdx === 0 ? 700 : 500 }}>
                          <span style={{ color: 'var(--bb-accent-link)', fontFamily: 'monospace', marginRight: 6 }}>#{sr.code}</span>
                          {sr.label}
                        </div>
                      </td>
                      <td style={{ color: 'var(--bb-text-muted)' }}>
                        {srIdx === 0 ? (() => {
                          const fmt = formatPackAndPiecesBreakdown(p.centralStock, p.unit, p.boxSize);
                          return (
                            <>
                              <div>{fmt.primary}</div>
                              {fmt.breakdown && <div style={{ fontSize: 10.5 }}>{fmt.breakdown}</div>}
                            </>
                          );
                        })() : 'Shared HQ Pool'}
                      </td>
                      <td style={{ fontWeight: 700, color: shopStock <= 0 ? 'var(--bb-status-red)' : 'var(--bb-status-teal)' }}>
                        {srIdx === 0 ? (() => {
                          const fmt = formatPackAndPiecesBreakdown(shopStock, p.unit, p.boxSize);
                          return (
                            <>
                              <div>{fmt.primary}</div>
                              {fmt.breakdown && <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--bb-text-muted)' }}>{fmt.breakdown}</div>}
                            </>
                          );
                        })() : 'From Shop Pool'}
                      </td>
                      <td style={{ fontWeight: 600 }}>{formatINR(sr.hqRate)}</td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <input
                            type="number"
                            step="0.5"
                            min={sr.hqRate}
                            value={draft}
                            onChange={e => setInlinePriceDrafts(prev => ({ ...prev, [key]: e.target.value }))}
                            style={{ width: 78, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--bb-border)', fontWeight: 700 }}
                          />
                          <button
                            type="button"
                            className="bb-btn-outline"
                            style={{ padding: '4px 8px', fontSize: 11 }}
                            onClick={async () => {
                              const chk = validateShopRateOverride(p, inspectShopId, sr.subId, Number(draft));
                              if (!chk.ok) {
                                onNotify?.({ type: 'error', title: 'Minimum Price Floor', message: chk.error });
                                setInlinePriceDrafts(prev => ({ ...prev, [key]: String(sr.hqRate) }));
                                return;
                              }
                              const nextRates = {
                                ...(p.shopRates || {}),
                                [inspectShopId]: {
                                  ...(p.shopRates?.[inspectShopId] || {}),
                                  [sr.subId]: chk.rate
                                }
                              };
                              const nextStore = {
                                ...store,
                                products: store.products.map(pr => (pr.id === p.id ? { ...pr, shopRates: nextRates } : pr))
                              };
                              if (onDeltaUpdate) {
                                const outcome = await onDeltaUpdate(nextStore, 'upsert_shop_rates', {
                                  productId: p.id,
                                  shopRates: { [inspectShopId]: { [sr.subId]: chk.rate } }
                                });
                                if (outcome && !outcome.ok) return;
                              } else {
                                onUpdateStore(nextStore);
                              }
                              onNotify?.({
                                type: 'success',
                                title: 'Shop Price Updated',
                                message: `${sr.label} at ${store.shops.find(s => s.id === inspectShopId)?.code || inspectShopId}: ${formatINR(chk.rate)}`
                              });
                            }}
                          >
                            Save
                          </button>
                          {isPriceOverridden && (
                            <span className="bb-badge bb-badge-amber" style={{ fontSize: 10, whiteSpace: 'nowrap' }}>
                              Shop Price ↑
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {stat ? (
                          <div>
                            <strong>{stat.qtySold}</strong> sold · Avg <strong>{formatINR(stat.avgSoldPrice)}</strong>{' '}
                            <span style={{ color: 'var(--bb-text-muted)' }}>({formatINR(stat.minSoldPrice)}–{formatINR(stat.maxSoldPrice)})</span>
                            {stat.soldAboveHq && (
                              <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--bb-status-amber)' }}>
                                {stat.shopCode} sold at {formatINR(stat.maxSoldPrice)} vs HQ {formatINR(stat.hqPrice)}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: 'var(--bb-text-muted)' }}>No sales yet</span>
                        )}
                      </td>
                    </tr>
                  );
                });
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Shop -> HQ Return */}
      <div className="bb-card">
        <h4 style={{ margin: '0 0 8px', fontSize: 14, fontWeight: 700 }}>
          {isEnglish ? 'Return Shop Surplus Stock → HQ Warehouse' : 'கடை அதிகப்படியான சரக்கை தலைமை கிடங்கிற்குத் திருப்பு'}
        </h4>
        <form onSubmit={handleReturnToHq} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            value={retShopId}
            onChange={e => setRetShopId(e.target.value)}
            style={{ minWidth: 160, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          >
            {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} - {s.name}</option>)}
          </select>
          <select
            value={retProductId}
            onChange={e => setRetProductId(e.target.value)}
            style={{ flex: 2, minWidth: 210, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          >
            {store.products.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} (Shop: {roundStock3(p.shopStocks?.[retShopId] ?? 0)} {p.unit} | HQ: {roundStock3(p.centralStock)} {p.unit})
              </option>
            ))}
          </select>
          <input
            type="text"
            inputMode="decimal"
            value={retQty}
            onChange={e => setRetQty(e.target.value)}
            style={{ width: 90, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          />
          <input
            value={retNote}
            onChange={e => setRetNote(e.target.value)}
            placeholder="Reason"
            style={{ flex: 1, minWidth: 150, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          />
          <button type="submit" className="bb-btn-outline" disabled={isReturningHq}>
            <RotateCcw size={13} /> {isReturningHq ? (isEnglish ? 'Returning...' : 'திரும்புகிறது...') : (isEnglish ? 'Return to HQ' : 'தலைமைக்கு திருப்பு')}
          </button>
        </form>
      </div>
    </div>
  );
};

/* ============================================================================
   2. INVENTORY VIEW (HQ Hub: click a product -> details + Send to Shop)
   ============================================================================ */
export const AdminInventoryView: React.FC<{
  store: AdminStoreData;
  searchQuery: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => void | Promise<AdminDeltaResult>;
  onNotify?: AdminNotifyFn;
  onOpenDispatchSlip?: (slip: DispatchSlipData) => void;
  onNavigate?: (tab: string) => void;
  isEnglish?: boolean;
}> = ({ store, searchQuery, onUpdateStore, onDeltaUpdate, onNotify, onOpenDispatchSlip, onNavigate, isEnglish = true }) => {
  const [shopFilter, setShopFilter] = useState<string>('all');
  const [lowStockOnly, setLowStockOnly] = useState<boolean>(false);
  const [detailProductId, setDetailProductId] = useState<string | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const detailProduct = detailProductId ? store.products.find(p => p.id === detailProductId) || null : null;

  const totalStockValue = store.products.reduce((s, p) => s + p.rate * p.currentStock, 0);
  const totalProfitEstimate = Math.round(
    store.products.reduce((s, p) => s + Math.max(0, p.rate - p.purchasePrice) * p.currentStock, 0)
  );

  const healthyCount = store.products.filter(p => p.currentStock > p.lowStockThreshold).length;
  const accuracyPct = Math.round((healthyCount / Math.max(store.products.length, 1)) * 100);
  const hqStockValue = store.products.reduce((s, p) => s + Math.max(0, Number(p.rate || 0)) * Math.max(0, Number(p.centralStock || 0)), 0);
  const shopStockValue = store.products.reduce((s, p) => s + Math.max(0, Number(p.rate || 0)) * Math.max(0, sumShopStocks(p.shopStocks)), 0);
  const totalCombinedValue = hqStockValue + shopStockValue;
  const hqSharePct = totalCombinedValue > 0 ? Math.min(100, Math.max(0, Math.round((hqStockValue / totalCombinedValue) * 100))) : 0;

  const monthNamesShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const turnoverData = Array.from({ length: 6 }, (_, idx) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - (5 - idx));
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const cogsVal = store.bills
      .filter(b => b.status !== 'Cancelled' && (b.date || '').startsWith(ym))
      .reduce((s, b) => s + b.costTotal, 0);
    const purVal = store.purchases
      .filter(p => (p.date || '').startsWith(ym))
      .reduce((s, p) => s + p.totalAmount, 0);
    return {
      label: monthNamesShort[d.getMonth()],
      value: Math.round(cogsVal + purVal)
    };
  });

  const filteredProducts = store.products.filter(p => {
    const qtyForShop = shopFilter === 'all' ? sumShopStocks(p.shopStocks) : roundStock3(p.shopStocks?.[shopFilter] ?? 0);
    if (lowStockOnly && qtyForShop > p.lowStockThreshold) return false;
    return (
      !searchQuery.trim() ||
      matchesNormalizedProductQuery(
        searchQuery,
        p.name,
        p.tamilName,
        p.code,
        p.barcode,
        p.category,
        ...(p.variants || []).flatMap(v => [v.label, v.code, v.barcode])
      )
    );
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Top Row matching Screenshot 2 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2.2fr) minmax(240px, 0.9fr)', gap: 18 }}>
        {/* Left: Inventory Turnover Rate Spline Chart */}
        <div className="bb-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{isEnglish ? 'Inventory Turnover Rate' : 'சரக்கு விற்றுமுடல் வீதம்'}</h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Estimated Margin Pool' : 'மதிப்பிடப்பட்ட மார்ஜின் தொகை'}</div>
                <div style={{ fontSize: 15.5, fontWeight: 800 }}>{formatINR(totalProfitEstimate)}</div>
              </div>
              <span
                style={{
                  border: '1px solid var(--bb-border)',
                  borderRadius: 999,
                  padding: '4px 12px',
                  fontSize: 12,
                  fontWeight: 600
                }}
              >
                {isEnglish ? 'Months ▾' : 'மாதங்கள் ▾'}
              </span>
            </div>
          </div>
          <TurnoverSplineChart data={turnoverData} />
        </div>

        {/* Right: Headquarters Unassigned Stock Share + Inventory Accuracy Gauge */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div className="bb-card">
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Headquarters' : 'தலைமையகம் (HQ)'}</h3>
            <div style={{ textAlign: 'center', fontSize: 24, fontWeight: 700 }}>{hqSharePct}%</div>
            <div style={{ textAlign: 'center', fontSize: 12, color: 'var(--bb-text-muted)', marginBottom: 10 }}>
              {isEnglish ? '% of Inventory Value in HQ' : 'மொத்த சரக்கு மதிப்பில் HQ பங்கு'}
            </div>
            <div style={{ height: 7, background: 'var(--bb-surface-track)', borderRadius: 99, overflow: 'hidden' }}>
              <div className="bb-bar-grow" style={{ width: `${hqSharePct}%`, height: '100%', background: 'var(--bb-accent-link)' }} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--bb-text-muted)', marginTop: 6, gap: 6 }}>
              <span>HQ: {formatINR(hqStockValue)}</span>
              <span>Shops: {formatINR(shopStockValue)}</span>
            </div>
          </div>

          <div className="bb-card">
            <h3 style={{ margin: '0 0 6px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Inventory Accuracy' : 'சரக்கு துல்லியம்'}</h3>
            <AccuracyGaugeChart percent={accuracyPct} />
          </div>
        </div>
      </div>

      {/* Bottom Table matching Screenshot 2 "Sales Performance by store" */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
              {isEnglish ? 'HQ Warehouse & Shop Stock' : 'தலைமை கிடங்கு & கடை இருப்பு'}
            </h3>
            <span style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
              {isEnglish ? 'Click any product to view its stock and send it from HQ to a shop' : 'எந்தப் பொருளையும் கிளிக் செய்து இருப்பைப் பார்த்து கடைக்கு அனுப்பவும்'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <select
              value={shopFilter}
              onChange={e => setShopFilter(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}
            >
              <option value="all">{isEnglish ? 'All Shops Combined' : 'அனைத்து கடைகளும்'}</option>
              {store.shops.map(s => (
                <option key={s.id} value={s.id}>{s.code} — {s.name}</option>
              ))}
            </select>
            <button
              className={lowStockOnly ? 'bb-btn-primary' : 'bb-btn-outline'}
              onClick={() => setLowStockOnly(v => !v)}
              style={{ fontSize: 12 }}
            >
              {lowStockOnly ? (isEnglish ? 'Showing Low Stock Only' : 'குறைந்த இருப்பு மட்டும்') : (isEnglish ? 'Low Stock Alerts Filter' : 'குறைந்த இருப்பு வடிகட்டி')}
            </button>
            <button
              className="bb-btn-outline"
              style={{ fontSize: 12 }}
              onClick={() => {
                exportRowsToCSV(
                  `Barakah_Stock_${localTodayStr(0)}.csv`,
                  ['Code', 'Product', 'Category', 'Unit', 'Box Size', 'Shop Stock', 'HQ Central Stock', 'Retail Rate', 'Wholesale Rate', 'Stock Value'],
                  filteredProducts.map(p => {
                    const qty = shopFilter === 'all' ? p.currentStock : p.shopStocks[shopFilter] ?? 0;
                    return [p.code, p.name, p.category, p.unit, p.boxSize, qty, p.centralStock, p.rate, p.wholesaleRate, Math.round(qty * p.rate)];
                  })
                );
                onNotify?.({ type: 'success', title: isEnglish ? 'Stock CSV Exported' : 'சரக்கு CSV ஏற்றுமதி செய்யப்பட்டது', message: isEnglish ? `Exported ${filteredProducts.length} SKUs.` : `${filteredProducts.length} பொருட்கள் ஏற்றுமதி செய்யப்பட்டன.` });
              }}
            >
              <Download size={13} /> {isEnglish ? 'Export CSV' : 'CSV ஏற்றுமதி'}
            </button>
          </div>
        </div>

        <table className="bb-table">
          <thead>
            <tr>
              <th>{isEnglish ? 'S No' : 'வ.எண்'}</th>
              <th>{isEnglish ? 'Product Name' : 'பொருள் பெயர்'}</th>
              <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
              <th>{isEnglish ? 'Pack / Box Size' : 'பேக் / பெட்டி அளவு'}</th>
              <th>{isEnglish ? 'HQ Warehouse Stock' : 'தலைமை கிடங்கு இருப்பு'}</th>
              <th>{isEnglish ? 'Shop Stock (By Branch)' : 'கடை இருப்பு (கிளை வாரியாக)'}</th>
              <th>{isEnglish ? 'Stock Value' : 'இருப்பு மதிப்பு'}</th>
              <th>{isEnglish ? 'Action' : 'நடவடிக்கை'}</th>
            </tr>
          </thead>
          <tbody>
            {filteredProducts.map((p, idx) => {
              const displayQty = shopFilter === 'all' ? sumShopStocks(p.shopStocks) : roundStock3(p.shopStocks?.[shopFilter] ?? 0);
              return (
                <tr
                  key={p.id}
                  tabIndex={0}
                  role="button"
                  aria-label={isEnglish ? `Open ${p.name} stock details` : `${p.name} விவரங்கள்`}
                  style={{ cursor: 'pointer' }}
                  onClick={e => {
                    lastTriggerRef.current = e.currentTarget;
                    setDetailProductId(p.id);
                  }}
                  onKeyDown={e => {
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      lastTriggerRef.current = e.currentTarget;
                      setDetailProductId(p.id);
                    }
                  }}
                >
                  <td>{idx + 1}</td>
                  <td>
                    <div style={{ fontWeight: 600, color: 'var(--bb-accent-link)' }}>{p.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{p.tamilName} · #{p.code}</div>
                  </td>
                  <td>{p.category}</td>
                  <td>
                    {p.boxSize > 1
                      ? ['box', 'bag', 'pack', 'dozen'].includes(p.unit.trim().toLowerCase())
                        ? (isEnglish ? `1 ${p.unit} = ${p.boxSize} Nos` : `1 ${p.unit} = ${p.boxSize} எண்`)
                        : (isEnglish
                          ? `1 ${isDecimalUnit(p.unit) ? 'Bag' : 'Box'} = ${p.boxSize} ${p.unit}`
                          : `1 ${isDecimalUnit(p.unit) ? 'பை' : 'பெட்டி'} = ${p.boxSize} ${p.unit}`)
                      : (isEnglish ? `Loose (${p.unit})` : `சில்லறை (${p.unit})`)}
                  </td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>
                    {(() => {
                      const fmt = formatPackAndPiecesBreakdown(p.centralStock, p.unit, p.boxSize);
                      return (
                        <>
                          <div>{fmt.primary}</div>
                          {fmt.breakdown && <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--bb-text-muted)' }}>{fmt.breakdown}</div>}
                        </>
                      );
                    })()}
                  </td>
                  <td style={{ fontWeight: 700, color: displayQty <= p.lowStockThreshold ? 'var(--bb-status-red)' : 'var(--bb-text-primary)' }}>
                    {(() => {
                      const fmt = formatPackAndPiecesBreakdown(displayQty, p.unit, p.boxSize);
                      return (
                        <>
                          <div>
                            {fmt.primary}
                            {displayQty <= p.lowStockThreshold && (
                              <span className="bb-badge bb-badge-red" style={{ marginLeft: 6, fontSize: 10.5, padding: '1px 6px' }}>
                                {displayQty <= 0 ? (isEnglish ? 'OUT' : 'இல்லை') : (isEnglish ? 'LOW' : 'குறைவு')}
                              </span>
                            )}
                          </div>
                          {fmt.breakdown && (
                            <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--bb-text-muted)' }}>
                              {fmt.breakdown}
                            </div>
                          )}
                        </>
                      );
                    })()}
                    <div style={{ fontSize: 11, color: 'var(--bb-text-muted)', fontWeight: 400, marginTop: 2 }}>
                      {store.shops.map(sh => `${sh.code}: ${roundStock3(p.shopStocks?.[sh.id] ?? 0)}`).join(' · ')}
                    </div>
                  </td>
                  <td style={{ fontWeight: 600 }}>{formatINR((displayQty + (shopFilter === 'all' ? p.centralStock : 0)) * p.rate)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        className="bb-btn-primary"
                        style={{ padding: '5px 11px', fontSize: 12, whiteSpace: 'nowrap' }}
                        onClick={e => {
                          e.stopPropagation();
                          lastTriggerRef.current = e.currentTarget;
                          setDetailProductId(p.id);
                        }}
                      >
                        <ArrowRightLeft size={12} /> {isEnglish ? 'Send to Shop · Transfer' : 'கடைக்கு அனுப்பு'}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* EWM Warehouse Bins, FEFO Batches, Putaway Tasks & Physical Cycle Count */}
      <EwmWarehousePanel
        store={store}
        onUpdateStore={onUpdateStore}
        onDeltaUpdate={onDeltaUpdate}
        onNotify={onNotify}
        isEnglish={isEnglish}
      />

      {detailProduct && (
        <InventoryProductDialog
          key={detailProduct.id}
          store={store}
          product={detailProduct}
          triggerElement={lastTriggerRef.current}
          onClose={() => setDetailProductId(null)}
          onDeltaUpdate={onDeltaUpdate}
          onUpdateStore={onUpdateStore}
          onNotify={onNotify}
          onOpenDispatchSlip={onOpenDispatchSlip}
          onOpenMasters={onNavigate ? () => { setDetailProductId(null); onNavigate('masters'); } : undefined}
          isEnglish={isEnglish}
        />
      )}
    </div>
  );
};

/* ============================================================================
   3. ORDERS / BILLS VIEW (Exact Screenshots 3 & 4 + Bill-No Udhaar Pending Lookup)
   ============================================================================ */
export const AdminOrdersView: React.FC<{
  store: AdminStoreData;
  searchQuery: string;
  initialBillLookup?: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => void;
  onNotify?: AdminNotifyFn;
  onConfirm?: AdminConfirmFn;
  isEnglish?: boolean;
}> = ({ store, searchQuery, initialBillLookup, onUpdateStore, onDeltaUpdate, onNotify, onConfirm, isEnglish = true }) => {
  const [activeTab, setActiveTab] = useState<'all' | 'edited' | 'sales_orders' | 'summary' | 'completed' | 'credit' | 'cancelled'>('all');
  const [billLookupInput, setBillLookupInput] = useState(initialBillLookup || '');
  const [payAmountInput, setPayAmountInput] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);
  const [printBill, setPrintBill] = useState<AdminBill | null>(null);
  const [printMode, setPrintMode] = useState<'A4' | 'Thermal'>('A4');
  const pageSize = 7;

  useEffect(() => {
    if (initialBillLookup) {
      setBillLookupInput(initialBillLookup);
    }
  }, [initialBillLookup]);

  useEffect(() => {
    setPage(1);
  }, [activeTab, fromDate, toDate, searchQuery]);

  const matchedBill = useMemo(() => {
    const q = billLookupInput.trim().toLowerCase();
    if (!q) return null;
    return store.bills.find(b => b.billNo.toLowerCase() === q) || null;
  }, [billLookupInput, store.bills]);

  const filteredBills = useMemo(() => {
    return store.bills.filter(b => {
      if (activeTab === 'edited' && !b.isEdited) return false;
      if (activeTab === 'completed' && b.status !== 'Completed') return false;
      if (activeTab === 'credit' && b.status !== 'Credit Pending') return false;
      if (activeTab === 'cancelled' && b.status !== 'Cancelled') return false;
      if (fromDate && b.date < fromDate) return false;
      if (toDate && b.date > toDate) return false;
      if (
        searchQuery &&
        !b.billNo.toLowerCase().includes(searchQuery.toLowerCase()) &&
        !b.customerName.toLowerCase().includes(searchQuery.toLowerCase())
      ) {
        return false;
      }
      return true;
    });
  }, [store.bills, activeTab, fromDate, toDate, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredBills.length / pageSize));
  const pagedBills = filteredBills.slice((page - 1) * pageSize, page * pageSize);

  const handleApproveBillEdit = async (billId: string) => {
    const target = store.bills.find(b => b.id === billId);
    if (!target || !target.isEdited) return;
    const approvedEditCount = Math.max(1, Number(target.editCount || 1));
    const editApprovedAt = new Date().toISOString();
    const nextStore: AdminStoreData = {
      ...store,
      bills: store.bills.map(b =>
        b.id === billId ? { ...b, approvedEditCount, editApprovedAt } : b
      )
    };
    if (onDeltaUpdate) {
      const outcome: unknown = await onDeltaUpdate(nextStore, 'approve_bill_edit', {
        billId,
        approvedEditCount,
        editApprovedAt
      });
      if (outcome && typeof outcome === 'object' && 'ok' in outcome && (outcome as { ok?: boolean }).ok === false) return;
    } else {
      onUpdateStore(nextStore);
    }
    onNotify?.({
      type: 'success',
      title: isEnglish ? 'Edit Approved' : 'திருத்தம் அங்கீகரிக்கப்பட்டது',
      message: `${target.billNo} edit review marked checked.`
    });
  };

  const handleSettleBillPayment = (billId: string, payAmt: number) => {
    const targetBill = store.bills.find(b => b.id === billId);
    if (!targetBill) return;
    const matchedCust = store.customers.find(c => c.code.toUpperCase() === (targetBill.customerCode || '').toUpperCase());
    const maxAllowed = matchedCust ? Math.min(targetBill.pendingAmount, matchedCust.balance) : targetBill.pendingAmount;
    const check = validateExactSettlementAmount(payAmt, maxAllowed);
    if (!check.ok) {
      onNotify?.({
        type: 'warning',
        title: isEnglish ? 'Overpayment Rejected' : 'அதிகப்படியான தொகை நிராகரிக்கப்பட்டது',
        message: check.error
      });
      return;
    }
    if (matchedCust && onDeltaUpdate) {
      const nextStore = collectCustomerUdharPayment(store, {
        customerCode: matchedCust.code,
        amount: payAmt,
        method: 'CASH',
        specificBillNo: targetBill.billNo,
        shopId: targetBill.shopId,
        note: `Settled from Orders (${targetBill.billNo})`
      });
      const updatedCust = nextStore.customers.find(c => c.code.toUpperCase() === matchedCust.code.toUpperCase());
      const updatedBill = nextStore.bills.find(b => b.id === billId);
      const payment = (nextStore.customerPayments || [])[0];
      if (updatedCust && updatedBill && payment) {
        onDeltaUpdate(nextStore, 'collect_udhar', {
          customerCode: matchedCust.code,
          shopId: targetBill.shopId,
          balance: updatedCust.balance,
          billUpdates: [{
            id: updatedBill.id,
            paidAmount: updatedBill.paidAmount,
            pendingAmount: updatedBill.pendingAmount,
            status: updatedBill.status
          }],
          payment
        });
        setPayAmountInput('');
        return;
      }
    }

    const nextBills = store.bills.map(b => {
      if (b.id !== billId) return b;
      const applied = Math.min(payAmt, b.pendingAmount);
      const nextPaid = b.paidAmount + applied;
      const nextPending = Math.max(0, Number((b.netAmount - nextPaid).toFixed(2)));
      return {
        ...b,
        paidAmount: nextPaid,
        pendingAmount: nextPending,
        status: nextPending === 0 ? ('Completed' as const) : ('Credit Pending' as const)
      };
    });
    const walkInPayment = {
      id: `cpay-${Date.now()}`,
      date: new Date().toISOString().slice(0, 10),
      time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
      customerCode: targetBill.customerCode || 'F1',
      customerName: targetBill.customerName || 'CASH',
      customerPhone: targetBill.customerPhone || '',
      billNo: targetBill.billNo,
      amount: Math.min(payAmt, targetBill.pendingAmount),
      method: 'CASH' as const,
      balanceAfter: 0,
      note: `Settled from Orders (${targetBill.billNo})`
    };
    const nextStore: AdminStoreData = {
      ...store,
      bills: nextBills,
      customerPayments: [walkInPayment, ...(store.customerPayments || [])]
    };
    if (onDeltaUpdate) {
      const updatedBill = nextBills.find(b => b.id === billId);
      onDeltaUpdate(nextStore, 'collect_udhar', {
        customerCode: targetBill.customerCode || 'F1',
        billUpdates: updatedBill ? [{
          id: updatedBill.id,
          paidAmount: updatedBill.paidAmount,
          pendingAmount: updatedBill.pendingAmount,
          status: updatedBill.status
        }] : [],
        payment: walkInPayment
      });
    } else {
      onUpdateStore(nextStore);
    }
    setPayAmountInput('');
  };

  const handleWhatsAppBillReminder = (bill: typeof store.bills[0]) => {
    const statusLine =
      bill.pendingAmount > 0
        ? `*Pending Udhaar Balance: ${formatINR(bill.pendingAmount)}*`
        : `Status: PAID (${bill.paymentMode})`;
    const msg = encodeURIComponent(
      `*Barakah Bepaar Digital Invoice*\nBill No: ${bill.billNo} (${bill.shopName})\nDate: ${bill.date} ${bill.time}\nCustomer: ${bill.customerName}\nBill Total: ${formatINR(bill.netAmount)}\nPaid: ${formatINR(bill.paidAmount)}\n${statusLine}\nThank you for shopping with us!`
    );
    const ph = (bill.customerPhone || '').replace(/\D/g, '');
    window.open(ph ? `https://wa.me/91${ph}?text=${msg}` : `https://wa.me/?text=${msg}`, '_blank');
  };

  const handleRecordSalesReturn = (bill: AdminBill) => {
    if (bill.status === 'Cancelled') return;
    const executeReturn = () => {
      const retEntry = {
        id: `sr-${Date.now()}`,
        returnNo: `SR-${String((store.salesReturns?.length || 0) + 1).padStart(3, '0')}`,
        originalBillNo: bill.billNo,
        date: localTodayStr(0),
        shopId: bill.shopId,
        shopName: bill.shopName,
        customerName: bill.customerName,
        amount: bill.netAmount,
        reason: 'Sales Return recorded from HQ Orders'
      };
      const changedProducts: { id: string; currentStock: number; shopStocks: Record<string, number> }[] = [];
      const nextProducts =
        bill.items && bill.items.length > 0
          ? store.products.map(p => {
            const returnedQty = roundStock3(
              bill.items!
                .filter(it => it.productId === p.id || it.code === p.code)
                .reduce((s, it) => s + Number(it.baseQtyDeducted ?? it.qty), 0)
            );
            if (returnedQty <= 0) return p;
            const prevShopQty = p.shopStocks[bill.shopId] ?? 0;
            const nextShops = {
              ...p.shopStocks,
              [bill.shopId]: addStock3(prevShopQty, returnedQty)
            };
            const nextCur = sumShopStocks(nextShops);
            changedProducts.push({ id: p.id, currentStock: nextCur, shopStocks: nextShops });
            return {
              ...p,
              currentStock: nextCur,
              shopStocks: nextShops
            };
          })
          : store.products;

      // Also adjust customer pending balance if bill had unpaid Udhaar
      let updatedCustBal: number | undefined;
      const nextCustomers =
        bill.pendingAmount > 0 && bill.customerCode && bill.customerCode !== 'F1'
          ? store.customers.map(c => {
            if (c.code !== bill.customerCode) return c;
            updatedCustBal = Number(Math.max(0, c.balance - bill.pendingAmount).toFixed(2));
            return { ...c, balance: updatedCustBal };
          })
          : store.customers;

      const nextStore: AdminStoreData = {
        ...store,
        products: nextProducts,
        customers: nextCustomers,
        bills: store.bills.map(b =>
          b.id === bill.id ? { ...b, status: 'Cancelled' as const, pendingAmount: 0 } : b
        ),
        salesReturns: [retEntry, ...(store.salesReturns || [])]
      };

      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'cancel_return_bill', {
          billId: bill.id,
          salesReturn: retEntry,
          productUpdates: changedProducts,
          customerCode: updatedCustBal !== undefined ? bill.customerCode : undefined,
          customerBalance: updatedCustBal
        });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify?.({
        type: 'warning',
        title: `Sales Return ${retEntry.returnNo} Processed`,
        message: `Bill ${bill.billNo} (${formatINR(bill.netAmount)}) returned, Udhaar cleared & stock restored.`
      });
    };

    if (onConfirm) {
      onConfirm({
        title: 'Confirm Sales Return',
        message: `Process Sales Return & Cancel for Bill ${bill.billNo} (${formatINR(bill.netAmount)})?`,
        confirmLabel: 'Process Return',
        danger: true,
        onConfirm: executeReturn
      });
    } else {
      executeReturn();
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Dedicated Bill-Number Pending Udhaar Lookup Bar (Client Requirement) */}
      <div className="bb-card" style={{ padding: '14px 18px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--bb-accent-link)' }}>
              {isEnglish ? 'Accounts Ledger — Enter Bill Number to Check Pending Credit (Udhar)' : 'கணக்கு பேரேடு — நிலுவை கடன் (உதார்) பார்க்க பில் எண்ணை உள்ளிடவும்'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
              {isEnglish ? 'Try e.g.' : 'உதாரணம்:'} <code>SH1-0117</code> {isEnglish ? 'or' : 'அல்லது'} <code>SH1-0114</code> {isEnglish ? 'to view paid & pending amounts or record part-payment' : 'செலுத்திய & நிலுவை தொகையை பார்க்க அல்லது பகுதி கட்டணம் பதிவு செய்ய'}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              value={billLookupInput}
              onChange={e => setBillLookupInput(e.target.value)}
              placeholder={isEnglish ? 'Enter Bill No (e.g. SH1-0117)' : 'பில் எண் (எ.கா. SH1-0117)'}
              style={{ padding: '7px 12px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13, width: 210 }}
            />
            {billLookupInput && (
              <button className="bb-btn-outline" onClick={() => setBillLookupInput('')}>
                {isEnglish ? 'Clear' : 'அழி'}
              </button>
            )}
          </div>
        </div>

        {matchedBill && (
          <div
            className={matchedBill.pendingAmount > 0 ? 'bb-udhaar-row' : 'bb-highlight-green'}
            style={{
              marginTop: 12,
              padding: '12px 14px',
              borderRadius: 10,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 12
            }}
          >
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>{matchedBill.billNo} — {matchedBill.customerName} ({matchedBill.saleType})</span>
                {matchedBill.isEdited && (
                  <span className="bb-badge bb-badge-amber" style={{ fontSize: 11, fontWeight: 800 }}>
                    EDITED{matchedBill.editCount && matchedBill.editCount > 1 ? ` ×${matchedBill.editCount}` : ''}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--bb-text-secondary)', marginTop: 2 }}>
                {isEnglish ? 'Bill Total:' : 'மொத்த பில்:'} <strong>{formatINR(matchedBill.netAmount)}</strong> · {isEnglish ? 'Paid:' : 'செலுத்தியது:'}{' '}
                <strong style={{ color: 'var(--bb-status-green)' }}>{formatINR(matchedBill.paidAmount)}</strong> · {isEnglish ? 'Pending Balance:' : 'நிலுவை:'}{' '}
                <strong style={{ color: matchedBill.pendingAmount > 0 ? 'var(--bb-status-red)' : 'var(--bb-status-green)' }}>
                  {formatINR(matchedBill.pendingAmount)}
                </strong>
                {' · '}Mode: <strong>{matchedBill.paymentMode}{matchedBill.upiLabel ? ` (${matchedBill.upiLabel})` : ''}</strong>
              </div>
              {matchedBill.paymentBreakdown && (
                <div style={{ fontSize: 11.5, color: 'var(--bb-accent-link)', marginTop: 3, fontWeight: 600 }}>
                  Split Breakdown: Cash {formatINR(matchedBill.paymentBreakdown.cashAmount)} ·{' '}
                  {matchedBill.paymentBreakdown.upiLabel || 'UPI'} {formatINR(matchedBill.paymentBreakdown.upiAmount)} ·{' '}
                  Card {formatINR(matchedBill.paymentBreakdown.cardAmount)}
                  {matchedBill.paymentBreakdown.creditAmount > 0 ? ` · Credit ${formatINR(matchedBill.paymentBreakdown.creditAmount)}` : ''}
                </div>
              )}
              {matchedBill.isEdited && matchedBill.editHistory && matchedBill.editHistory.length > 0 && (
                <div className="bb-banner-amber" style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, fontSize: 11.5 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                    <span style={{ fontWeight: 800, color: 'var(--bb-status-amber)' }}>
                      {isEnglish ? 'POS Bill Edit Audit Log' : 'பில் திருத்த பதிவுகள்'}
                    </span>
                    {isBillEditPendingReview(matchedBill) ? (
                      <button
                        type="button"
                        className="bb-btn-primary"
                        style={{ padding: '3px 10px', fontSize: 11 }}
                        onClick={() => handleApproveBillEdit(matchedBill.id)}
                      >
                        <CheckCircle2 size={12} /> {isEnglish ? 'Approve / Mark Checked' : 'அங்கீகரி'}
                      </button>
                    ) : (
                      <span className="bb-badge bb-badge-green" style={{ fontSize: 10.5, fontWeight: 700 }}>
                        ✓ {isEnglish ? 'Approved' : 'அங்கீகரிக்கப்பட்டது'}
                      </span>
                    )}
                  </div>
                  {matchedBill.editHistory.map((eh, i) => (
                    <div key={i} style={{ color: 'var(--bb-text-secondary)', marginBottom: 2 }}>
                      <strong>{eh.editedBy}</strong> ({new Date(eh.editedAt).toLocaleString()}): {eh.summary}
                    </div>
                  ))}
                </div>
              )}
              {matchedBill.items && matchedBill.items.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--bb-text-secondary)' }}>
                  <strong>Items ({matchedBill.items.length}):</strong>{' '}
                  {matchedBill.items.map(it => `${it.qty} ${it.unit || ''} ${it.name} (₹${it.total})`).join(' · ')}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                className="bb-btn-outline"
                onClick={() => {
                  setPrintMode('Thermal');
                  setPrintBill(matchedBill);
                }}
              >
                <Printer size={14} /> {isEnglish ? 'Thermal 80mm' : '80mm தெர்மல்'}
              </button>
              <button
                className="bb-btn-outline"
                onClick={() => {
                  setPrintMode('A4');
                  setPrintBill(matchedBill);
                }}
              >
                <FileText size={14} /> {isEnglish ? 'A4 Tax Invoice' : 'A4 வரி ரசீது'}
              </button>
              <button className="bb-btn-outline" onClick={() => handleWhatsAppBillReminder(matchedBill)}>
                <MessageCircle size={14} color="#16A34A" /> {isEnglish ? 'WhatsApp Bill' : 'வாட்ஸ்அப் பில்'}
              </button>
              {matchedBill.status !== 'Cancelled' && (
                <button
                  className="bb-btn-outline bb-btn-danger-outline"
                  onClick={() => handleRecordSalesReturn(matchedBill)}
                >
                  <RotateCcw size={14} /> {isEnglish ? 'Sales Return' : 'விற்பனை திரும்பல்'}
                </button>
              )}
              {matchedBill.pendingAmount > 0 && (
                <>
                  <input
                    type="number"
                    placeholder={`${isEnglish ? 'Max' : 'அதிகபட்சம்'} ${matchedBill.pendingAmount}`}
                    value={payAmountInput}
                    onChange={e => setPayAmountInput(e.target.value)}
                    style={{ width: 110, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}
                  />
                  <button
                    className="bb-btn-primary"
                    onClick={() => handleSettleBillPayment(matchedBill.id, Number(payAmountInput) || matchedBill.pendingAmount)}
                  >
                    <CheckCircle2 size={14} /> {isEnglish ? 'Receive Payment' : 'கட்டணம் பெறு'}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Main Order History Card matching Screenshots 3 & 4 */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: '0 0 10px 0', fontSize: 17, fontWeight: 700 }}>{isEnglish ? 'Order & Bill History' : 'ஆர்டர் & பில் வரலாறு'}</h2>
            <div style={{ display: 'flex', gap: 22 }}>
              {[
                { key: 'all', label: isEnglish ? 'All Orders' : 'அனைத்து ஆர்டர்கள்' },
                {
                  key: 'edited',
                  label: isEnglish
                    ? (store.bills.filter(isBillEditPendingReview).length > 0
                      ? `Edited (${store.bills.filter(isBillEditPendingReview).length})`
                      : `Edited (${store.bills.filter(b => b.isEdited).length})`)
                    : `திருத்தப்பட்டவை (${store.bills.filter(isBillEditPendingReview).length || store.bills.filter(b => b.isEdited).length})`
                },
                {
                  key: 'sales_orders',
                  label: isEnglish
                    ? `Wholesale / Delivery (${(store.salesOrders || []).length})`
                    : `மொத்த / டெலிவரி (${(store.salesOrders || []).length})`
                },
                { key: 'summary', label: isEnglish ? 'Summary' : 'சுருக்கம்' },
                { key: 'completed', label: isEnglish ? 'Completed' : 'முடிந்தது' },
                { key: 'credit', label: isEnglish ? 'Credit (Udhar)' : 'கடன் (உதார்)' },
                { key: 'cancelled', label: isEnglish ? 'Cancelled' : 'ரத்து செய்யப்பட்டது' }
              ].map(t => (
                <button
                  key={t.key}
                  className={`bb-tab-btn ${activeTab === t.key ? 'active' : ''}`}
                  onClick={() => {
                    setActiveTab(t.key as typeof activeTab);
                    setPage(1);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* Date Range Pills matching Screenshots 3 & 4 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                border: '1px solid var(--bb-border)',
                borderRadius: 999,
                padding: '4px 12px',
                fontSize: 12.5,
                background: 'var(--bb-surface-soft)'
              }}
            >
              <Calendar size={14} color="var(--bb-accent-link)" />
              <input
                type="date"
                className="bb-date-pill-input"
                value={fromDate}
                onChange={e => setFromDate(e.target.value)}
                style={{ fontSize: 12 }}
              />
            </div>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>{isEnglish ? 'To' : 'வரை'}</span>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                border: '1px solid var(--bb-border)',
                borderRadius: 999,
                padding: '4px 12px',
                fontSize: 12.5,
                background: 'var(--bb-surface-soft)'
              }}
            >
              <Calendar size={14} color="var(--bb-accent-link)" />
              <input
                type="date"
                className="bb-date-pill-input"
                value={toDate}
                onChange={e => setToDate(e.target.value)}
                style={{ fontSize: 12 }}
              />
            </div>
          </div>
        </div>

        {activeTab === 'sales_orders' ? (
          <SdSalesOrdersPanel
            store={store}
            onUpdateStore={onUpdateStore}
            onDeltaUpdate={onDeltaUpdate}
            onNotify={onNotify}
            isEnglish={isEnglish}
          />
        ) : activeTab === 'summary' ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 14, padding: '10px 0' }}>
            <div className="bb-kpi-tile">
              <div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Total Active Bills' : 'மொத்த செயலில் உள்ள பில்கள்'}</div>
                <div style={{ fontSize: 20, fontWeight: 800 }}>{store.bills.filter(b => b.status !== 'Cancelled').length}</div>
              </div>
            </div>
            <div className="bb-kpi-tile">
              <div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Total Billed Value' : 'மொத்த பில் மதிப்பு'}</div>
                <div style={{ fontSize: 20, fontWeight: 800 }}>
                  {formatINR(store.bills.filter(b => b.status !== 'Cancelled').reduce((s, b) => s + b.netAmount, 0))}
                </div>
              </div>
            </div>
            <div className="bb-kpi-tile">
              <div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Wholesale Bills' : 'மொத்த விற்பனை பில்கள்'}</div>
                <div style={{ fontSize: 20, fontWeight: 800 }}>
                  {store.bills.filter(b => b.status !== 'Cancelled' && b.saleType === 'Wholesale').length}
                </div>
              </div>
            </div>
            <div className="bb-kpi-tile">
              <div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Total Pending Credit (Udhar)' : 'மொத்த நிலுவை கடன் (உதார்)'}</div>
                <div style={{ fontSize: 20, fontWeight: 800, color: 'var(--bb-status-amber)' }}>
                  {formatINR(store.bills.filter(b => b.status !== 'Cancelled').reduce((s, b) => s + b.pendingAmount, 0))}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'S No' : 'வ.எண்'}</th>
                <th>{isEnglish ? 'Order / Bill ID' : 'ஆர்டர் / பில் எண்'}</th>
                <th>{isEnglish ? 'Customer / Category' : 'வாடிக்கையாளர் / வகை'}</th>
                <th>{isEnglish ? 'Bill Value' : 'பில் தொகை'}</th>
                <th>{isEnglish ? 'Pending ₹' : 'நிலுவை ₹'}</th>
                <th>{isEnglish ? 'Quantity' : 'அளவு'}</th>
                <th>{isEnglish ? 'Status' : 'நிலை'}</th>
              </tr>
            </thead>
            <tbody>
              {pagedBills.map((b, idx) => (
                <tr
                  key={b.id}
                  className={b.isEdited ? 'bb-row-edited' : undefined}
                  style={{ cursor: 'pointer' }}
                  onClick={() => setBillLookupInput(b.billNo)}
                  title={isEnglish ? 'Click to inspect items, edit log / settle bill' : 'பில் விவரம் பார்க்க / செலுத்த கிளிக் செய்யவும்'}
                >
                  <td>{(page - 1) * pageSize + idx + 1}</td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span>{b.billNo}</span>
                      {b.isEdited && (
                        isBillEditPendingReview(b) ? (
                          <>
                            <span className="bb-badge bb-badge-amber" style={{ fontSize: 10, padding: '1px 6px', fontWeight: 800 }}>
                              EDITED{b.editCount && b.editCount > 1 ? ` ×${b.editCount}` : ''}
                            </span>
                            <button
                              type="button"
                              className="bb-btn-outline"
                              style={{ padding: '1px 7px', fontSize: 10.5 }}
                              onClick={e => {
                                e.stopPropagation();
                                void handleApproveBillEdit(b.id);
                              }}
                            >
                              {isEnglish ? 'Approve' : 'அங்கீகரி'}
                            </button>
                          </>
                        ) : (
                          <span className="bb-badge bb-badge-green" style={{ fontSize: 10, padding: '1px 6px', fontWeight: 700 }}>
                            ✓ EDITED APPROVED
                          </span>
                        )
                      )}
                    </div>
                    {b.isEdited && b.editHistory?.[0] && (
                      <div style={{ fontSize: 10.5, color: 'var(--bb-status-amber)', fontWeight: 600, marginTop: 2 }}>
                        {b.editHistory[0].summary}
                      </div>
                    )}
                  </td>
                  <td>
                    <div>{b.customerName}</div>
                    <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>
                      {b.date} · {b.paymentMode}
                      {b.upiLabel ? ` (${b.upiLabel})` : ''} ({b.saleType})
                    </div>
                  </td>
                  <td style={{ fontWeight: 600 }}>{formatINR(b.netAmount)}</td>
                  <td style={{ fontWeight: 700, color: b.pendingAmount > 0 ? 'var(--bb-status-amber)' : 'var(--bb-text-muted)' }}>
                    {b.pendingAmount > 0 ? formatINR(b.pendingAmount) : '—'}
                  </td>
                  <td>{b.totalQty}</td>
                  <td>
                    <span
                      style={{
                        fontWeight: 700,
                        color:
                          b.status === 'Completed'
                            ? 'var(--bb-status-green)'
                            : b.status === 'Credit Pending'
                              ? 'var(--bb-status-amber)'
                              : 'var(--bb-status-red)'
                      }}
                    >
                      {b.status === 'Completed'
                        ? (isEnglish ? 'Delivered / Paid' : 'செலுத்தப்பட்டது')
                        : b.status === 'Credit Pending'
                          ? (isEnglish ? 'Credit Pending' : 'கடன் நிலுவை')
                          : (isEnglish ? 'Cancelled' : 'ரத்து')}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* Pagination Bar matching Screenshots 3 & 4 */}
        {activeTab !== 'sales_orders' && activeTab !== 'summary' && (
          <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 10, marginTop: 18 }}>
            <button
              className="bb-btn-outline"
              style={{ borderRadius: '50%', width: 28, height: 28, padding: 0, justifyContent: 'center' }}
              disabled={page <= 1}
              onClick={() => setPage(p => Math.max(1, p - 1))}
            >
              ‹
            </button>
            {Array.from({ length: totalPages }, (_, i) => i + 1).map(num => (
              <button
                key={num}
                onClick={() => setPage(num)}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: '50%',
                  border: 'none',
                  background: page === num ? '#1F4E63' : 'transparent',
                  color: page === num ? '#FFFFFF' : 'var(--bb-text-secondary)',
                  fontWeight: 700,
                  cursor: 'pointer'
                }}
              >
                {num}
              </button>
            ))}
            <button
              className="bb-btn-outline"
              style={{ borderRadius: '50%', width: 28, height: 28, padding: 0, justifyContent: 'center' }}
              disabled={page >= totalPages}
              onClick={() => setPage(p => Math.min(totalPages, p + 1))}
            >
              ›
            </button>
          </div>
        )}
      </div>

      {/* Thermal 80mm / A4 GST Tax Invoice Printable Modal */}
      {printBill && (
        <div
          className="bb-print-only-modal"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 85,
            padding: 16
          }}
          onClick={() => setPrintBill(null)}
        >
          <div
            className="bb-card"
            style={{
              width: printMode === 'Thermal' ? 340 : 'min(740px, 95vw)',
              maxHeight: '90vh',
              overflowY: 'auto',
              fontFamily: printMode === 'Thermal' ? "'Courier New', monospace" : 'inherit'
            }}
            onClick={e => e.stopPropagation()}
          >
            <div className="bb-no-print" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, paddingBottom: 10, borderBottom: '1px solid var(--bb-border-soft)' }}>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className={printMode === 'A4' ? 'bb-btn-primary' : 'bb-btn-outline'} onClick={() => setPrintMode('A4')}>
                  {isEnglish ? 'A4 Tax Invoice' : 'A4 வரி ரசீது'}
                </button>
                <button className={printMode === 'Thermal' ? 'bb-btn-primary' : 'bb-btn-outline'} onClick={() => setPrintMode('Thermal')}>
                  {isEnglish ? '80mm Thermal' : '80mm தெர்மல்'}
                </button>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="bb-btn-primary" onClick={() => window.print()}>
                  <Printer size={14} /> {isEnglish ? 'Print / Save PDF' : 'அச்சிடு / PDF சேமி'}
                </button>
                <button className="bb-btn-outline" onClick={() => setPrintBill(null)}>
                  <X size={14} />
                </button>
              </div>
            </div>

            <div style={{ border: '1px solid #CBD5E1', padding: printMode === 'Thermal' ? 12 : 22, borderRadius: 6, background: '#FFFFFF', color: '#0F172A' }}>
              <div style={{ textAlign: 'center', borderBottom: '1px dashed #94A3B8', paddingBottom: 10, marginBottom: 12 }}>
                <div style={{ fontSize: printMode === 'Thermal' ? 16 : 20, fontWeight: 800 }}>
                  {(store.company?.name || 'BARAKAH BEPAAR').toUpperCase()} — {printBill.shopName}
                </div>
                {store.company?.address && (
                  <div style={{ fontSize: 11, color: '#475569', marginTop: 2 }}>
                    {store.company.address} {store.company.phone ? `· ${isEnglish ? 'Ph' : 'தொ.பே'}: ${store.company.phone}` : ''}
                  </div>
                )}
                <div style={{ fontSize: 11.5, color: '#475569', marginTop: 2 }}>
                  {printMode === 'A4'
                    ? `${isEnglish ? 'TAX INVOICE (GST VERSION)' : 'வரி விலைப்பட்டி (GST)'} · GSTIN: ${store.company?.gstin || '33AAACB1234F1Z5'}`
                    : (isEnglish ? 'CASH / CREDIT BILL' : 'பண / கடன் பில்')}
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <div><strong>{isEnglish ? 'Bill No:' : 'பில் எண்:'}</strong> {printBill.billNo}</div>
                  <div><strong>{isEnglish ? 'Customer:' : 'வாடிக்கையாளர்:'}</strong> {printBill.customerName} ({printBill.saleType})</div>
                </div>
                <div style={{ textAlign: printMode === 'Thermal' ? 'left' : 'right' }}>
                  <div><strong>{isEnglish ? 'Date:' : 'தேதி:'}</strong> {printBill.date} {printBill.time}</div>
                  <div><strong>{isEnglish ? 'Cashier:' : 'காசாளர்:'}</strong> {printBill.cashier} · {printBill.paymentMode}</div>
                </div>
              </div>

              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, marginBottom: 12 }}>
                <thead>
                  <tr style={{ borderTop: '1px solid #94A3B8', borderBottom: '1px solid #94A3B8' }}>
                    <th style={{ textAlign: 'left', padding: '6px 4px' }}>{isEnglish ? 'Item / Category' : 'பொருள் / வகை'}</th>
                    <th style={{ textAlign: 'right', padding: '6px 4px' }}>{isEnglish ? 'Qty' : 'அளவு'}</th>
                    <th style={{ textAlign: 'right', padding: '6px 4px' }}>{isEnglish ? 'Rate' : 'விலை'}</th>
                    <th style={{ textAlign: 'right', padding: '6px 4px' }}>{isEnglish ? 'Total' : 'மொத்தம்'}</th>
                  </tr>
                </thead>
                <tbody>
                  {(printBill.items && printBill.items.length > 0
                    ? printBill.items
                    : [{ code: 'SKU', name: printBill.categorySummary, qty: printBill.totalQty, rate: Math.round(printBill.grossAmount / Math.max(printBill.totalQty, 1)), total: printBill.grossAmount }]
                  ).map((it, idx) => (
                    <tr key={idx} style={{ borderBottom: '1px dashed #E2E8F0' }}>
                      <td style={{ padding: '6px 4px' }}>{it.name}</td>
                      <td style={{ textAlign: 'right', padding: '6px 4px' }}>{it.qty}</td>
                      <td style={{ textAlign: 'right', padding: '6px 4px' }}>{formatINR(it.rate)}</td>
                      <td style={{ textAlign: 'right', padding: '6px 4px' }}>{formatINR(it.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div style={{ borderTop: '1px dashed #94A3B8', paddingTop: 10, fontSize: 12.5, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>{isEnglish ? 'Gross Amount:' : 'மொத்த தொகை:'}</span><span>{formatINR(printBill.grossAmount)}</span></div>
                {printBill.discountAmount > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>{isEnglish ? 'Discount:' : 'தள்ளுபடி:'}</span><span>-{formatINR(printBill.discountAmount)}</span></div>
                )}
                {printMode === 'A4' && printBill.isGstBill !== false && (() => {
                  const computedTax =
                    typeof printBill.taxAmount === 'number'
                      ? printBill.taxAmount
                      : Number(
                        (printBill.items || [])
                          .reduce((s, it) => s + Number(it.cgstAmount || 0) + Number(it.sgstAmount || 0) + Number(it.cessAmount || 0), 0)
                          .toFixed(2)
                      );
                  if (computedTax <= 0) return null;
                  const halfTax = (computedTax / 2).toFixed(2);
                  return (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#64748B', fontSize: 11.5 }}>
                      <span>{isEnglish ? `Included GST (CGST ₹${halfTax} + SGST ₹${halfTax}):` : `உள்ளடக்கிய GST (CGST ₹${halfTax} + SGST ₹${halfTax}):`}</span>
                      <span>{formatINR(computedTax)}</span>
                    </div>
                  );
                })()}
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15, fontWeight: 800, borderTop: '1px solid #94A3B8', paddingTop: 6, marginTop: 4 }}>
                  <span>{isEnglish ? 'Net Total:' : 'நிகர மொத்தம்:'}</span><span>{formatINR(printBill.netAmount)}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', color: '#15803D' }}>
                  <span>{isEnglish ? 'Paid Amount:' : 'செலுத்திய தொகை:'}</span><span>{formatINR(printBill.paidAmount)}</span>
                </div>
                {printBill.pendingAmount > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#B91C1C', fontWeight: 700 }}>
                    <span>{isEnglish ? 'Pending Credit (Udhar) Balance:' : 'நிலுவை கடன் (உதார்):'}</span><span>{formatINR(printBill.pendingAmount)}</span>
                  </div>
                )}
              </div>
              <div style={{ textAlign: 'center', fontSize: 11, color: '#64748B', marginTop: 14 }}>
                {store.company?.receiptFooter || `Thank you for shopping at ${printBill.shopName} · நன்றி! மீண்டும் வருக!`}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/* ============================================================================
   4. PURCHASE INWARD & VENDOR LEDGER VIEW
   ============================================================================ */
export const AdminPurchaseView: React.FC<{
  store: AdminStoreData;
  initialProductId?: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => void | Promise<AdminDeltaResult>;
  onNotify?: AdminNotifyFn;
  isEnglish?: boolean;
}> = ({ store, initialProductId, onUpdateStore, onDeltaUpdate, onNotify, isEnglish = true }) => {
  const [vendorId, setVendorId] = useState(store.vendors[0]?.id || '');
  const [productId, setProductId] = useState(initialProductId || store.products[0]?.id || '');
  const [packType, setPackType] = useState<string>('Box');
  const initialPurProd = store.products.find(p => p.id === (initialProductId || store.products[0]?.id));
  const [selectedUnit, setSelectedUnit] = useState<string>(initialPurProd?.unit || 'Nos');
  const [variantId, setVariantId] = useState<string>('');
  const [packCount, setPackCount] = useState('2');
  const [costPerUnit, setCostPerUnit] = useState(String(initialPurProd?.purchasePrice || 0));
  const [taxAmount, setTaxAmount] = useState('0');
  const [otherCharges, setOtherCharges] = useState('0');
  const [paidAmount, setPaidAmount] = useState('0');
  const [paymentMode, setPaymentMode] = useState<'CASH' | 'UPI' | 'BANK' | 'CREDIT'>('CASH');
  const [invoiceNo, setInvoiceNo] = useState(() => `PINV-${100 + (store.purchases?.length || 0) + 1}`);
  const [purDate, setPurDate] = useState(() => localTodayStr(0));
  const [lotNo, setLotNo] = useState('');
  const [notes, setNotes] = useState('');
  const [targetLoc, setTargetLoc] = useState<'Central' | string>('Central');
  const [purIntent, setPurIntent] = useState<PurchaseIntentRecord>(() =>
    loadPurchaseIntent('purchase_module') || createFreshPurchaseIntent('purchase_module', 'Purchase', initialPurProd?.id || '')
  );
  const [purSubmitting, setPurSubmitting] = useState(false);
  const skipNextProdResetRef = useRef(false);

  // Hydrate unresolved or queued draft fields after reload / reauth
  useEffect(() => {
    const saved = loadPurchaseIntent('purchase_module');
    if (saved && (saved.state === 'outcome_unknown' || saved.state === 'queued' || saved.state === 'submitting' || saved.state === 'rejected')) {
      setPurIntent(saved);
      skipNextProdResetRef.current = true;
      const df = saved.draftFields || {};
      if (typeof df.productId === 'string' && df.productId !== productId) {
        setProductId(df.productId);
      }
      if (typeof df.vendorId === 'string') setVendorId(df.vendorId);
      if (typeof df.selectedUnit === 'string') setSelectedUnit(df.selectedUnit);
      if (typeof df.variantId === 'string') setVariantId(df.variantId);
      if (typeof df.packCount === 'string') setPackCount(df.packCount);
      if (typeof df.costPerUnit === 'string') setCostPerUnit(df.costPerUnit);
      if (typeof df.taxAmount === 'string') setTaxAmount(df.taxAmount);
      if (typeof df.otherCharges === 'string') setOtherCharges(df.otherCharges);
      if (typeof df.paidAmount === 'string') setPaidAmount(df.paidAmount);
      if (df.paymentMode === 'CASH' || df.paymentMode === 'UPI' || df.paymentMode === 'BANK' || df.paymentMode === 'CREDIT') setPaymentMode(df.paymentMode);
      if (typeof df.invoiceNo === 'string') setInvoiceNo(df.invoiceNo);
      if (typeof df.purDate === 'string') setPurDate(df.purDate);
      if (typeof df.lotNo === 'string') setLotNo(df.lotNo);
      if (typeof df.notes === 'string') setNotes(df.notes);
      if (typeof df.targetLoc === 'string') setTargetLoc(df.targetLoc);
    } else if (saved && saved.state === 'draft' && saved.productId) {
      // keep existing initial selection cleanly
    }
  }, []);

  useEffect(() => {
    if (initialProductId && store.products.some(p => p.id === initialProductId)) {
      setProductId(initialProductId);
    }
  }, [initialProductId, store.products]);

  useEffect(() => {
    if (purIntent.state === 'queued' || purIntent.state === 'outcome_unknown' || purIntent.state === 'submitting') {
      return;
    }
    if (skipNextProdResetRef.current) {
      skipNextProdResetRef.current = false;
      return;
    }
    const selected = store.products.find(p => p.id === productId);
    if (!selected) return;
    if (selected.defaultVendorId && store.vendors.some(v => v.id === selected.defaultVendorId)) {
      setVendorId(selected.defaultVendorId);
    }
    const unitOpts = getReceivingUnitOptions(selected, store.baseUnits);
    const chosenOpt = unitOpts[0];
    setPackType(chosenOpt?.packType || 'Loose');
    setSelectedUnit(chosenOpt?.unit || selected.unit);
    setVariantId(chosenOpt?.variantId || '');
    const factor = chosenOpt?.factorToBase || 1;
    const selCost = Number(((selected.purchasePrice || 0) * factor).toFixed(2));
    const count = Number(packCount) || 1;
    setCostPerUnit(String(selCost));
    setPaidAmount(String(Number((count * selCost).toFixed(2))));
  }, [productId]);

  // Supplier Partial Payment Modal
  const [payVendorId, setPayVendorId] = useState<string | null>(null);
  const [payVendorAmt, setPayVendorAmt] = useState('');
  const [payVendorMethod, setPayVendorMethod] = useState<'CASH' | 'UPI' | 'BANK'>('BANK');

  // Purchase Return form state
  const [pretVendorId, setPretVendorId] = useState(store.vendors[0]?.id || '');
  const [pretProdId, setPretProdId] = useState(store.products[0]?.id || '');
  const [pretQty, setPretQty] = useState('5');
  const [pretReason, setPretReason] = useState('Damaged pack returned to supplier');

  // Daily Shop Expense entry state
  const [expTitle, setExpTitle] = useState('');
  const [expCategory, setExpCategory] = useState('Logistics');
  const [expShopId, setExpShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [expAmount, setExpAmount] = useState('');

  // Quick Create Product & Category inline modal
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [qcName, setQcName] = useState('');
  const [qcTamilName, setQcTamilName] = useState('');
  const [qcCategoryMode, setQcCategoryMode] = useState<'existing' | 'new'>('existing');
  const [qcCategory, setQcCategory] = useState(store.categories?.[0]?.name || 'Spices & Masala');
  const [qcNewCatName, setQcNewCatName] = useState('');
  const [qcNewCatTamil, setQcNewCatTamil] = useState('');
  const [qcUnit, setQcUnit] = useState<string>(() => getAvailableBaseUnits(store)[0] || getDefaultCountUnitName(store));
  const [qcBoxSize, setQcBoxSize] = useState('25');
  const [qcPurchasePrice, setQcPurchasePrice] = useState('80');
  const [qcMrp, setQcMrp] = useState('120');
  const [qcRate, setQcRate] = useState('110');
  const [qcWholesaleRate, setQcWholesaleRate] = useState('102');
  const [qcTaxSlabId, setQcTaxSlabId] = useState('');

  const openQuickCreate = () => {
    setQcName('');
    setQcTamilName('');
    setQcCategoryMode((store.categories?.length || 0) > 0 ? 'existing' : 'new');
    setQcCategory(store.categories?.[0]?.name || 'Spices & Masala');
    setQcNewCatName('');
    setQcNewCatTamil('');
    setQcUnit(getAvailableBaseUnits(store)[0] || getDefaultCountUnitName(store));
    setQcBoxSize('25');
    setQcPurchasePrice('80');
    setQcMrp('120');
    setQcRate('110');
    setQcWholesaleRate('102');
    setQcTaxSlabId('');
    setQuickCreateOpen(true);
  };

  const handleSaveQuickProduct = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = qcName.trim();
    if (!trimmedName) {
      onNotify?.({ type: 'warning', title: 'Product Name Required', message: 'Please enter the new product name.' });
      return;
    }

    const nextCategories = [...(store.categories || [])];
    let resolvedCategory = qcCategory;
    if (qcCategoryMode === 'new') {
      const trimmedCat = qcNewCatName.trim();
      if (!trimmedCat) {
        onNotify?.({ type: 'warning', title: 'Category Required', message: 'Enter a new category name or select an existing one.' });
        return;
      }
      resolvedCategory = trimmedCat;
      const exists = nextCategories.some(c => c.name.toLowerCase() === trimmedCat.toLowerCase());
      if (!exists) {
        nextCategories.push({
          id: `cat-${Date.now()}`,
          code: `CAT-${String(nextCategories.length + 1).padStart(2, '0')}`,
          name: trimmedCat,
          tamilName: qcNewCatTamil.trim(),
          description: 'Added inline during Purchase Inward'
        });
      }
    }

    const usedAllCodes = new Set(
      store.products.flatMap(p => [
        p.code.trim().toUpperCase(),
        ...(p.variants || []).map(v => (v.code || '').trim().toUpperCase())
      ])
    );
    let nextNum = 500 + store.products.length;
    while (usedAllCodes.has(String(nextNum))) nextNum += 1;
    const codeStr = String(nextNum);
    const newProdId = `prod-${Date.now()}`;
    const purchasePriceNum = Math.max(0, Number(qcPurchasePrice) || 0);
    const mrpNum = Math.max(0, Number(qcMrp) || 0);
    const rateNum = Math.max(0, Number(qcRate) || 0);
    const wholesaleNum = Math.max(0, Number(qcWholesaleRate) || 0);
    const boxSizeNum = Math.max(1, Number(qcBoxSize) || 1);
    const matchedBaseUnit = (store.baseUnits || []).find(
      u => u.name.trim().toLowerCase() === qcUnit.trim().toLowerCase()
    );
    const resolvedContentUnit = isPackContainerUnit(qcUnit, store.baseUnits, matchedBaseUnit?.id)
      ? resolveDefaultPackContentUnit(qcUnit, matchedBaseUnit?.defaultContentUnit, store.baseUnits, matchedBaseUnit?.id)
      : undefined;

    const newProduct: AdminProduct = {
      id: newProdId,
      code: codeStr,
      name: trimmedName.toUpperCase(),
      tamilName: qcTamilName.trim(),
      category: resolvedCategory,
      unit: qcUnit,
      baseUnitId: matchedBaseUnit?.id,
      boxSize: boxSizeNum,
      ...(boxSizeNum > 1 ? { packContentQty: boxSizeNum } : {}),
      ...(resolvedContentUnit ? { packContentUnit: resolvedContentUnit } : {}),
      purchasePrice: purchasePriceNum,
      mrp: mrpNum,
      rate: rateNum,
      wholesaleRate: wholesaleNum,
      branchRate: Math.round(wholesaleNum * 0.95),
      extraRates: [],
      currentStock: 0,
      lowStockThreshold: 10,
      centralStock: 0,
      shopStocks: {},
      barcode: `89010000${codeStr}`,
      taxSlabId: qcTaxSlabId || undefined,
      lastSoldDaysAgo: 0
    };

    const nextStore: AdminStoreData = {
      ...store,
      categories: nextCategories,
      products: [newProduct, ...store.products]
    };
    if (onDeltaUpdate) {
      void onDeltaUpdate(nextStore, 'bulk_upsert_products', {
        products: [newProduct],
        categories: nextCategories
      });
    } else {
      onUpdateStore(nextStore);
    }

    setProductId(newProdId);
    setSelectedUnit(qcUnit);
    setVariantId('');
    if (purchasePriceNum > 0) setCostPerUnit(String(purchasePriceNum));
    setQuickCreateOpen(false);

    onNotify?.({
      type: 'success',
      title: 'Product Added to Catalog',
      message: `${newProduct.name} (${resolvedCategory}) created and selected for Purchase.`
    });
  };

  const selectedPurProd = store.products.find(p => p.id === productId) || null;
  const selectedPurVendor = store.vendors.find(v => v.id === vendorId) || null;
  const purUnitOptions = selectedPurProd ? getReceivingUnitOptions(selectedPurProd, store.baseUnits) : [];
  const purchasePreview = selectedPurProd
    ? computePurchaseReceivingPreview({
        product: selectedPurProd,
        vendor: selectedPurVendor,
        shops: store.shops,
        baseUnits: store.baseUnits,
        targetLocation: targetLoc,
        qtyInput: packCount,
        selectedUnit: selectedUnit || selectedPurProd.unit,
        variantId,
        costPerSelectedUnitInput: costPerUnit === '' ? 0 : costPerUnit,
        taxAmountInput: taxAmount,
        otherChargesInput: otherCharges,
        paidAmountInput: paidAmount === '' ? 0 : paidAmount
      })
    : null;

  const purDraftSig = JSON.stringify({
    vendorId,
    productId,
    selectedUnit,
    variantId,
    packCount,
    costPerUnit,
    taxAmount,
    otherCharges,
    paidAmount,
    paymentMode,
    invoiceNo,
    purDate,
    lotNo,
    notes,
    targetLoc
  });

  useEffect(() => {
    if (purIntent.state === 'rejected' && purIntent.draftFields?.payloadSig && purIntent.draftFields.payloadSig !== purDraftSig) {
      const prep = preparePurchaseIntentForEdit(purIntent);
      if (prep.allowed) {
        if (prep.supersededOperationId) void supersedeQueuedDeltaOp(prep.supersededOperationId);
        const updated: PurchaseIntentRecord = {
          ...prep.intent,
          draftFields: { ...(prep.intent.draftFields || {}), payloadSig: purDraftSig }
        };
        savePurchaseIntent(updated);
        setPurIntent(updated);
      }
    }
  }, [purDraftSig, purIntent.state]);

  useEffect(() => {
    const syncTabIntent = () => {
      const latest = loadPurchaseIntent('purchase_module');
      if (latest) {
        setPurIntent(prev => {
          if (prev.intentInstanceId === latest.intentInstanceId && prev.generation === latest.generation && prev.state === latest.state) {
            return prev;
          }
          return latest;
        });
      } else {
        setPurIntent(prev => {
          if (prev.state === 'queued' || prev.state === 'outcome_unknown' || prev.state === 'submitting') {
            setInvoiceNo(`PINV-${100 + store.purchases.length + 1}`);
            setLotNo('');
            setNotes('');
            return createFreshPurchaseIntent('purchase_module', 'Purchase', productId);
          }
          return prev;
        });
      }
    };
    window.addEventListener('storage', syncTabIntent);
    window.addEventListener(PURCHASE_INTENT_CHANGED_EVENT, syncTabIntent);
    return () => {
      window.removeEventListener('storage', syncTabIntent);
      window.removeEventListener(PURCHASE_INTENT_CHANGED_EVENT, syncTabIntent);
    };
  }, [store.purchases.length, productId]);

  const handleReconcilePurchase = async (action: 'verify_only' | 'verify_and_retry') => {
    if (purSubmitting) return;
    setPurSubmitting(true);
    try {
      if (action === 'verify_only') {
        try {
          const rec = await verifyDeltaOpReceipt(purIntent.operationId);
          if (rec.found) {
            markPurchaseIntentCommitted('purchase_module', purIntent.intentInstanceId);
            const fresh = createFreshPurchaseIntent('purchase_module', 'Purchase', productId);
            savePurchaseIntent(fresh);
            setPurIntent(fresh);
            setInvoiceNo(`PINV-${100 + store.purchases.length + 2}`);
            setLotNo('');
            setNotes('');
            onNotify?.({ type: 'success', title: 'Server Receipt Confirmed', message: 'Pending purchase was already committed by server and synced.' });
          } else {
            const stayQueued =
              purIntent.state === 'queued' &&
              hasTrackedPendingDeltaOp(purIntent.operationId) &&
              typeof navigator !== 'undefined' &&
              !navigator.onLine;
            const msg = rec.error || (stayQueued ? 'Device is still offline; purchase remains queued in outbox.' : 'Missing server receipt does not confirm rejection. Retry the exact operation safely or verify again.');
            const next: PurchaseIntentRecord = { ...purIntent, state: stayQueued ? 'queued' : 'outcome_unknown', lastError: msg };
            savePurchaseIntent(next);
            setPurIntent(next);
            onNotify?.({
              type: 'warning',
              title: rec.error ? 'Session Verification Required' : stayQueued ? 'Still Queued Offline' : 'No Server Receipt Found',
              message: rec.error || (stayQueued ? 'Connect to internet to verify or sync this purchase.' : 'Missing receipt does not mean rejected. Retry the exact operation safely.')
            });
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Receipt lookup failed';
          const stayQueued =
            purIntent.state === 'queued' &&
            hasTrackedPendingDeltaOp(purIntent.operationId) &&
            typeof navigator !== 'undefined' &&
            !navigator.onLine;
          const next: PurchaseIntentRecord = {
            ...purIntent,
            state: stayQueued ? 'queued' : 'outcome_unknown',
            lastError: stayQueued ? `Offline: ${errMsg}. Original purchase remains safely queued.` : `Receipt lookup failed: ${errMsg}. Uncertainty preserved.`
          };
          savePurchaseIntent(next);
          setPurIntent(next);
          onNotify?.({ type: 'warning', title: stayQueued ? 'Still Queued Offline' : 'Receipt Lookup Failed', message: `${errMsg}. Original purchase intent remains locked.` });
        }
        return;
      }
      const outcome = await reconcileOrRetryDeltaOp(purIntent.operationId);
      if (outcome.ok) {
        markPurchaseIntentCommitted('purchase_module', purIntent.intentInstanceId);
        const fresh = createFreshPurchaseIntent('purchase_module', 'Purchase', productId);
        savePurchaseIntent(fresh);
        setPurIntent(fresh);
        setInvoiceNo(`PINV-${100 + store.purchases.length + 2}`);
        setLotNo('');
        setNotes('');
        onNotify?.({
          type: 'success',
          title: outcome.recoveredFromReceipt ? 'Server Commit Verified' : 'Purchase Reconciled & Committed',
          message: outcome.recoveredFromReceipt
            ? 'Previous submission already existed on server and was reconciled without duplicate.'
            : 'Exact pending purchase committed.'
        });
      } else if (outcome.status === 'rejected') {
        const next: PurchaseIntentRecord = { ...purIntent, state: 'rejected', lastError: outcome.error };
        savePurchaseIntent(next);
        setPurIntent(next);
        onNotify?.({ type: 'error', title: 'Server Rejected Purchase', message: outcome.error || 'Adjust values and retry.' });
      } else if (outcome.status === 'auth_required') {
        const stayQueued = purIntent.state === 'queued' && hasTrackedPendingDeltaOp(purIntent.operationId);
        const next: PurchaseIntentRecord = { ...purIntent, state: stayQueued ? 'queued' : 'outcome_unknown', lastError: outcome.error };
        savePurchaseIntent(next);
        setPurIntent(next);
        onNotify?.({ type: 'warning', title: 'Session Verification Required', message: outcome.error || 'Sign in with the owning account/shop session.' });
      } else {
        const stayQueued =
          outcome.status === 'queued' ||
          (purIntent.state === 'queued' &&
            hasTrackedPendingDeltaOp(purIntent.operationId) &&
            typeof navigator !== 'undefined' &&
            !navigator.onLine);
        const next: PurchaseIntentRecord = { ...purIntent, state: stayQueued ? 'queued' : 'outcome_unknown', lastError: outcome.error };
        savePurchaseIntent(next);
        setPurIntent(next);
        onNotify?.({ type: 'warning', title: stayQueued ? 'Still Queued Offline' : 'Still Pending Confirmation', message: outcome.error || 'Server still unreachable.' });
      }
    } finally {
      setPurSubmitting(false);
    }
  };

  const handleStartSeparatePurchase = async () => {
    if (purSubmitting) return;
    const res = await startSeparatePurchaseFromQueuedIntent(
      'purchase_module',
      'Purchase',
      hasTrackedPendingDeltaOp,
      productId
    );
    if (!res.ok || !res.intent) {
      onNotify?.({ type: 'warning', title: 'Cannot Unlock Form', message: res.error || 'Original queued purchase is not safely tracked.' });
      return;
    }
    setPurIntent(res.intent);
    setInvoiceNo(`PINV-${100 + store.purchases.length + 2}`);
    setLotNo('');
    setNotes('');
    onNotify?.({
      type: 'info',
      title: 'Started Separate Purchase',
      message: 'Previous offline purchase remains safely queued for sync; new purchase identity allocated.'
    });
  };

  const handleRecordPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (purSubmitting || purIntent.state === 'submitting') return;
    if (purIntent.state === 'queued' || purIntent.state === 'outcome_unknown') {
      onNotify?.({
        type: 'warning',
        title: purIntent.state === 'queued' ? 'Purchase Queued Offline' : 'Pending Server Confirmation',
        message: 'Verify / sync the existing pending purchase or start an explicit separate purchase before submitting again.'
      });
      return;
    }
    if (!selectedPurProd || !selectedPurVendor || !purchasePreview) return;
    if (!purchasePreview.ok) {
      onNotify?.({
        type: 'warning',
        title: isEnglish ? 'Invalid Purchase Entry' : 'தவறான கொள்முதல் விவரம்',
        message: purchasePreview.error || 'Please check quantity, unit, cost, and paid amount.'
      });
      return;
    }

    let activeIntent = purIntent;
    if (activeIntent.state !== 'draft') {
      const prep = preparePurchaseIntentForEdit(activeIntent);
      if (!prep.allowed) {
        onNotify?.({ type: 'warning', title: 'Pending Verification', message: prep.reason || 'Verify existing submission first.' });
        return;
      }
      if (prep.supersededOperationId) void supersedeQueuedDeltaOp(prep.supersededOperationId);
      activeIntent = prep.intent;
    }
    const draftFields = {
      vendorId,
      productId,
      selectedUnit,
      variantId,
      packCount,
      costPerUnit,
      taxAmount,
      otherCharges,
      paidAmount,
      paymentMode,
      invoiceNo,
      purDate,
      lotNo,
      notes,
      targetLoc,
      payloadSig: purDraftSig
    };
    const submittingIntent: PurchaseIntentRecord = {
      ...activeIntent,
      productId: selectedPurProd.id,
      createProduct: false,
      state: 'submitting',
      draftFields
    };
    const lockPurSave = await savePurchaseIntentLocked(submittingIntent, {
      expectedGeneration: activeIntent.generation,
      expectedInstanceId: activeIntent.intentInstanceId
    });
    if (!lockPurSave.ok || !lockPurSave.intent) {
      const refreshed = loadPurchaseIntent('purchase_module');
      if (refreshed && lockPurSave.conflict) {
        setPurIntent(refreshed);
      } else {
        setPurIntent({
          ...submittingIntent,
          state: lockPurSave.conflict ? 'outcome_unknown' : 'storage_failed',
          lastError: lockPurSave.error || 'Browser local storage is full or unavailable.'
        });
      }
      onNotify?.({ type: 'error', title: lockPurSave.conflict ? 'Multi-Tab Sync Conflict' : 'Local Storage Error', message: lockPurSave.error || 'Unable to save purchase intent safely before submitting.' });
      return;
    }
      const lockedPur = lockPurSave.intent;
      setPurIntent(lockedPur);
      setPurSubmitting(true);
      try {
        const { nextStore, deltaAction, deltaPayload, purchase } = applyPurchaseReceivingToStore(store, {
          createProduct: false,
          product: selectedPurProd,
          vendor: selectedPurVendor,
          preview: purchasePreview,
          invoiceNo: invoiceNo || `PINV-${100 + store.purchases.length + 1}`,
          date: purDate || localTodayStr(0),
          lotNo,
          paymentMode,
          notes,
          sourceScreen: 'Purchase',
          purchaseId: activeIntent.purchaseId,
          operationId: activeIntent.operationId
        });

        if (onDeltaUpdate) {
          const outcome = await onDeltaUpdate(nextStore, deltaAction, deltaPayload);
          if (outcome?.status === 'outcome_unknown' || outcome?.status === 'auth_required') {
            const nextI: PurchaseIntentRecord = { ...lockedPur, state: 'outcome_unknown', lastError: outcome.error };
            savePurchaseIntent(nextI);
            setPurIntent(loadPurchaseIntent('purchase_module') || nextI);
            return;
          }
          if (outcome?.status === 'rejected') {
            const nextI: PurchaseIntentRecord = { ...lockedPur, state: 'rejected', lastError: outcome.error };
            savePurchaseIntent(nextI);
            setPurIntent(loadPurchaseIntent('purchase_module') || nextI);
            return;
          }
          if (outcome?.status === 'storage_failed') {
            setPurIntent({ ...lockedPur, state: 'storage_failed', lastError: outcome.error });
            return;
          }
          if (outcome && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false) {
            return;
          }
          if (outcome?.status === 'queued') {
            const queuedRec: PurchaseIntentRecord = { ...lockedPur, state: 'queued', lastError: undefined };
            const qLock = await savePurchaseIntentLocked(queuedRec, {
              expectedGeneration: lockedPur.generation,
              expectedInstanceId: lockedPur.intentInstanceId
            });
            setPurIntent(qLock.ok && qLock.intent ? qLock.intent : loadPurchaseIntent('purchase_module') || queuedRec);
            onNotify?.({
              type: 'info',
              title: 'Purchase Queued Offline (Locked Until Sync)',
              message: `Queued +${purchase.totalUnitsAdded} ${selectedPurProd.unit} (${purchase.id}) under ${lockedPur.operationId}; original identity preserved until server reconciliation.`
            });
            return;
          }
        } else {
          onUpdateStore(nextStore);
        }
        markPurchaseIntentCommitted('purchase_module', lockedPur.intentInstanceId);
        const fresh = createFreshPurchaseIntent('purchase_module', 'Purchase', productId);
        savePurchaseIntent(fresh);
        setPurIntent(loadPurchaseIntent('purchase_module') || fresh);
      setInvoiceNo(`PINV-${100 + store.purchases.length + 2}`);
      setLotNo('');
      setNotes('');
      onNotify?.({
        type: 'success',
        title: 'Purchase Inward Recorded',
        message: `Inwarded +${purchase.totalUnitsAdded} ${selectedPurProd.unit} of ${selectedPurProd.name} (${formatINR(purchase.totalAmount)}).`
      });
    } finally {
      setPurSubmitting(false);
    }
  };

  const handleConfirmVendorPayment = (e: React.FormEvent) => {
    e.preventDefault();
    const vendor = store.vendors.find(v => v.id === payVendorId);
    if (!vendor) return;
    const rawAmt = Number(payVendorAmt);
    const check = validateExactSettlementAmount(rawAmt, vendor.balanceDue);
    if (!check.ok) {
      onNotify?.({
        type: 'warning',
        title: isEnglish ? 'Invalid Vendor Payment' : 'தவறான தொகை',
        message: check.error
      });
      return;
    }
    const amt = Number((check.amountPaise / 100).toFixed(2));
    const newDue = Number(((check.maxPaise - check.amountPaise) / 100).toFixed(2));
    const paymentRecord = {
      id: `vpay-${Date.now()}`,
      date: localTodayStr(0),
      vendorId: vendor.id,
      vendorName: vendor.name,
      amount: amt,
      method: payVendorMethod,
      balanceAfter: newDue,
      note: `Vendor payment voucher (${payVendorMethod})`
    };
    const nextStore: AdminStoreData = {
      ...store,
      vendors: store.vendors.map(v =>
        v.id === vendor.id ? { ...v, totalPaid: v.totalPaid + amt, balanceDue: newDue } : v
      ),
      vendorPayments: [paymentRecord, ...(store.vendorPayments || [])]
    };
    if (onDeltaUpdate) {
      void onDeltaUpdate(nextStore, 'vendor_payment', { payment: paymentRecord });
    } else {
      onUpdateStore(nextStore);
    }
    setPayVendorId(null);
    onNotify?.({
      type: 'success',
      title: 'Supplier Payment Voucher Saved',
      message: `Paid ${formatINR(amt)} to ${vendor.name} via ${payVendorMethod}. Remaining due: ${formatINR(newDue)}.`
    });
  };

  const handleRecordPurchaseReturn = (e: React.FormEvent) => {
    e.preventDefault();
    const vendor = store.vendors.find(v => v.id === pretVendorId);
    const prod = store.products.find(p => p.id === pretProdId);
    const qty = Number(pretQty) || 0;
    if (!vendor || !prod || qty <= 0) return;
    if (qty > (prod.centralStock || 0)) {
      onNotify?.({
        type: 'error',
        title: 'Insufficient HQ Stock',
        message: `Cannot return ${qty} ${prod.unit} from HQ Warehouse — available HQ stock is ${prod.centralStock} ${prod.unit}.`
      });
      return;
    }
    const returnAmt = Math.round(qty * prod.purchasePrice);
    const prRecord = {
      id: `pret-${Date.now()}`,
      returnNo: `PR-${String((store.purchaseReturns?.length || 0) + 1).padStart(3, '0')}`,
      originalInvoiceNo: `PINV-${100 + store.purchases.length - 1}`,
      date: localTodayStr(0),
      vendorId: vendor.id,
      vendorName: vendor.name,
      productId: prod.id,
      productName: prod.name,
      qty,
      amount: returnAmt,
      reason: pretReason.trim() || 'Supplier return'
    };
    const nextStore: AdminStoreData = {
      ...store,
      products: store.products.map(p =>
        p.id === prod.id ? { ...p, centralStock: Math.max(0, p.centralStock - qty) } : p
      ),
      vendors: store.vendors.map(v =>
        v.id === vendor.id ? { ...v, balanceDue: Math.max(0, v.balanceDue - returnAmt) } : v
      ),
      purchaseReturns: [prRecord, ...(store.purchaseReturns || [])]
    };
    if (onDeltaUpdate) {
      void onDeltaUpdate(nextStore, 'purchase_return', {
        purchaseReturn: prRecord,
        shopId: 'Central',
        items: [{ productId: prod.id, qty }]
      });
    } else {
      onUpdateStore(nextStore);
    }
    onNotify?.({
      type: 'warning',
      title: `Purchase Return ${prRecord.returnNo} Saved`,
      message: `Returned ${qty} ${prod.unit} ${prod.name} (${formatINR(returnAmt)}) to ${vendor.name}.`
    });
  };

  const handleAddExpense = (e: React.FormEvent) => {
    e.preventDefault();
    const amt = Number(expAmount);
    if (!expTitle.trim() || !amt || amt <= 0) return;
    const newExp = {
      id: `exp-${Date.now()}`,
      date: localTodayStr(0),
      title: expTitle.trim(),
      category: expCategory,
      shopId: expShopId,
      amount: amt
    };
    const nextStore: AdminStoreData = {
      ...store,
      expenses: [newExp, ...store.expenses]
    };
    if (onDeltaUpdate) {
      void onDeltaUpdate(nextStore, 'record_pos_event', { type: 'expense', data: newExp });
    } else {
      onUpdateStore(nextStore);
    }
    setExpTitle('');
    setExpAmount('');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <MmProcurementPanel
        store={store}
        onUpdateStore={onUpdateStore}
        onDeltaUpdate={onDeltaUpdate as any}
        onNotify={onNotify}
        isEnglish={isEnglish}
      />

      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
          <h2 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>
            {isEnglish ? 'Wholesale Purchase Inward (Box / Bag → Base Units & Margin)' : 'மொத்த கொள்முதல் உள்வரவு (பெட்டி / மூட்டை → அலகுகள்)'}
          </h2>
          <button
            className="bb-btn-outline"
            style={{ fontSize: 12 }}
            onClick={() => {
              exportRowsToCSV(
                `Barakah_Purchases_${localTodayStr(0)}.csv`,
                ['Invoice No', 'Date', 'Supplier', 'Product', 'Pack Type', 'Packs', 'Units Added', 'Cost/Unit', 'Total', 'Paid', 'Destination'],
                store.purchases.map(p => [p.invoiceNo, p.date, p.vendorName, p.productName, p.packType, p.packCount, p.totalUnitsAdded, p.costPerUnit, p.totalAmount, p.paidAmount, p.targetLocation])
              );
              onNotify?.({ type: 'success', title: isEnglish ? 'Purchases CSV Exported' : 'கொள்முதல் CSV ஏற்றுமதி', message: isEnglish ? `Exported ${store.purchases.length} inward records.` : `${store.purchases.length} பதிவுகள் ஏற்றுமதி செய்யப்பட்டன.` });
            }}
          >
            <Download size={13} /> {isEnglish ? 'Export Purchases CSV' : 'கொள்முதல் CSV ஏற்றுமதி'}
          </button>
        </div>

        {(purIntent.state === 'outcome_unknown' || purIntent.state === 'queued' || purIntent.state === 'rejected' || purIntent.state === 'storage_failed') && (
          <div
            style={{
              marginBottom: 12,
              padding: '10px 12px',
              borderRadius: 10,
              border: `1px solid ${(purIntent.state === 'outcome_unknown' || purIntent.state === 'queued') ? 'var(--bb-status-amber)' : 'var(--bb-status-red)'}`,
              background: 'var(--bb-surface-soft)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8
            }}
          >
            <div style={{ fontWeight: 700, fontSize: 12.5, color: (purIntent.state === 'outcome_unknown' || purIntent.state === 'queued') ? 'var(--bb-status-amber)' : 'var(--bb-status-red)' }}>
              {purIntent.state === 'queued'
                ? `Queued Offline (Pending Sync) · Purchase ${purIntent.purchaseId} (${purIntent.operationId})`
                : purIntent.state === 'outcome_unknown'
                  ? `Pending Server Confirmation · Purchase ${purIntent.purchaseId} (${purIntent.operationId})`
                  : `Submission ${purIntent.state === 'rejected' ? 'Rejected' : 'Not Saved'} · ${purIntent.lastError || 'Check inputs and retry.'}`}
            </div>
            {purIntent.lastError && (purIntent.state === 'outcome_unknown' || purIntent.state === 'queued') && (
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{purIntent.lastError}</div>
            )}
            {(purIntent.state === 'outcome_unknown' || purIntent.state === 'queued') && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="bb-btn-primary" disabled={purSubmitting} onClick={() => { void handleReconcilePurchase('verify_and_retry'); }}>
                  {purSubmitting ? 'Checking...' : (purIntent.state === 'queued' ? 'Verify / Sync Existing Purchase' : 'Verify / Retry Existing Purchase')}
                </button>
                <button type="button" className="bb-btn-outline" disabled={purSubmitting} onClick={() => { void handleReconcilePurchase('verify_only'); }}>
                  Check Server Receipt Only
                </button>
                {purIntent.state === 'queued' && hasTrackedPendingDeltaOp(purIntent.operationId) && (
                  <button type="button" className="bb-btn-outline" disabled={purSubmitting} onClick={() => { void handleStartSeparatePurchase(); }}>
                    Start Separate New Purchase
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <form onSubmit={handleRecordPurchase} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12 }}>
          <fieldset disabled={purSubmitting || purIntent.state === 'submitting' || purIntent.state === 'queued' || purIntent.state === 'outcome_unknown'} style={{ border: 'none', padding: 0, margin: 0, display: 'contents' }}>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Supplier' : 'சப்ளையர்'}</label>
            <select value={vendorId} onChange={e => setVendorId(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
              {store.vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Product' : 'பொருள்'}</label>
            <select
              value={productId}
              onChange={e => {
                if (e.target.value === '__new__') {
                  openQuickCreate();
                } else {
                  setProductId(e.target.value);
                }
              }}
              style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
            >
              {store.products.map(p => <option key={p.id} value={p.id}>{p.name} ({p.unit})</option>)}
              <option value="__new__">{isEnglish ? '+ Quick Add New Product' : '+ புதிய பொருள் சேர்'}</option>
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Unit / Pack' : 'அலகு / பேக்'}</label>
            <select
              value={variantId ? `var:${variantId}` : selectedUnit}
              onChange={e => {
                const val = e.target.value;
                const opt = purUnitOptions.find(o => (val.startsWith('var:') ? o.key === val : o.unit === val || o.key === val));
                setSelectedUnit(opt?.unit || val);
                setVariantId(opt?.variantId || '');
                if (opt) {
                  setPackType(opt.packType);
                  if (selectedPurProd) {
                    setCostPerUnit(String(Number(((selectedPurProd.purchasePrice || 0) * opt.factorToBase).toFixed(2))));
                  }
                }
              }}
              style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
            >
              {purUnitOptions.map(opt => (
                <option key={opt.key} value={opt.variantId ? opt.key : opt.unit}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Qty (${selectedUnit})` : `அளவு (${selectedUnit})`}</label>
            <input type="number" step="0.001" min="0.001" value={packCount} onChange={e => setPackCount(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Price / ${selectedUnit} (₹)` : `விலை / ${selectedUnit} (₹)`}</label>
            <input type="number" step="0.01" min="0" value={costPerUnit} onChange={e => setCostPerUnit(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Tax (₹)' : 'வரி (₹)'}</label>
            <input type="number" step="0.01" min="0" value={taxAmount} onChange={e => setTaxAmount(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Other Charges (₹)' : 'இதர செலவு (₹)'}</label>
            <input type="number" step="0.01" min="0" value={otherCharges} onChange={e => setOtherCharges(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Paid Now (₹)' : 'இப்போது செலுத்தியது (₹)'}</label>
            <input type="number" step="0.01" min="0" value={paidAmount} onChange={e => setPaidAmount(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Payment Mode' : 'கட்டண முறை'}</label>
            <select value={paymentMode} onChange={e => setPaymentMode(e.target.value as 'CASH' | 'UPI' | 'BANK' | 'CREDIT')} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
              <option value="CASH">Cash</option>
              <option value="UPI">UPI</option>
              <option value="BANK">Bank Transfer</option>
              <option value="CREDIT">Supplier Credit</option>
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Destination' : 'இருப்பிடம்'}</label>
            <select value={targetLoc} onChange={e => setTargetLoc(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
              <option value="Central">{isEnglish ? 'HQ Central Warehouse' : 'தலைமை கிடங்கு'}</option>
              {store.shops.filter(s => s.status === 'Active').map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Supplier Invoice Ref' : 'சப்ளையர் பில் எண்'}</label>
            <input value={invoiceNo} onChange={e => setInvoiceNo(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Receipt Date' : 'தேதி'}</label>
            <input type="date" value={purDate} onChange={e => setPurDate(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Lot / Batch Ref' : 'பேட்ச் எண்'}</label>
            <input value={lotNo} onChange={e => setLotNo(e.target.value)} placeholder="Optional" style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Notes' : 'குறிப்பு'}</label>
            <input value={notes} onChange={e => setNotes(e.target.value)} placeholder="Optional" style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>

          </fieldset>
          <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', borderRadius: 8, background: 'var(--bb-surface-soft)', border: `1px solid ${purchasePreview?.ok ? 'var(--bb-border-soft)' : 'var(--bb-status-red)'}`, flexWrap: 'wrap', gap: 10 }}>
            {purchasePreview?.ok ? (
              <div style={{ fontSize: 12.5, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                <span>Added: <strong>+{purchasePreview.totalUnitsAdded} {selectedPurProd?.unit}</strong></span>
                <span>Base Cost: <strong>₹{purchasePreview.normalizedBaseCost}/{selectedPurProd?.unit}</strong></span>
                <span>Total: <strong>{formatINR(purchasePreview.totalAmount)}</strong></span>
                <span>Paid: <strong style={{ color: 'var(--bb-status-green)' }}>{formatINR(purchasePreview.paidAmount)}</strong></span>
                <span>Due: <strong style={{ color: purchasePreview.dueAmount > 0 ? 'var(--bb-status-amber)' : 'var(--bb-status-green)' }}>{formatINR(purchasePreview.dueAmount)}</strong></span>
                <span>Stock: <strong>{purchasePreview.destStockBefore} → {purchasePreview.destStockAfter} {selectedPurProd?.unit}</strong></span>
              </div>
            ) : (
              <div style={{ fontSize: 12.5, color: 'var(--bb-status-red)', fontWeight: 600 }}>
                {purchasePreview?.error || 'Select a product and supplier.'}
              </div>
            )}
            <button type="submit" className="bb-btn-primary" disabled={!purchasePreview?.ok || purSubmitting || purIntent.state === 'submitting' || purIntent.state === 'queued' || purIntent.state === 'outcome_unknown'}>
              {purSubmitting
                ? (isEnglish ? 'Saving...' : 'சேமிக்கிறது...')
                : (isEnglish ? 'Save Purchase Inward' : 'கொள்முதல் சேமி')}
            </button>
          </div>
        </form>
      </div>

      {/* Vendor Payable Ledger */}
      <div className="bb-card">
        <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Vendor Payables Ledger' : 'சப்ளையர் நிலுவை பேரேடு'}</h3>
        <table className="bb-table">
          <thead>
            <tr>
              <th>{isEnglish ? 'Vendor Code' : 'குறியீடு'}</th>
              <th>{isEnglish ? 'Supplier Name' : 'சப்ளையர் பெயர்'}</th>
              <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
              <th>{isEnglish ? 'Total Purchased' : 'மொத்த கொள்முதல்'}</th>
              <th>{isEnglish ? 'Paid' : 'செலுத்தியது'}</th>
              <th>{isEnglish ? 'Balance Due' : 'நிலுவை'}</th>
              <th>{isEnglish ? 'Action' : 'நடவடிக்கை'}</th>
            </tr>
          </thead>
          <tbody>
            {store.vendors.map(v => (
              <tr key={v.id}>
                <td>{v.code}</td>
                <td style={{ fontWeight: 600 }}>{v.name}</td>
                <td>{v.category}</td>
                <td>{formatINR(v.totalPurchased)}</td>
                <td>{formatINR(v.totalPaid)}</td>
                <td style={{ fontWeight: 700, color: v.balanceDue > 0 ? 'var(--bb-status-red)' : 'var(--bb-status-green)' }}>{formatINR(v.balanceDue)}</td>
                <td>
                  {v.balanceDue > 0 ? (
                    <button
                      className="bb-btn-primary"
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => {
                        setPayVendorId(v.id);
                        setPayVendorAmt(String(v.balanceDue));
                      }}
                    >
                      {isEnglish ? 'Pay / Voucher' : 'செலுத்து / வவுச்சர்'}
                    </button>
                  ) : (
                    <span style={{ color: 'var(--bb-status-green)', fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Cleared' : 'தீர்வு'}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Supplier Payment Vouchers Audit Log */}
      <div className="bb-card">
        <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Supplier Payment Vouchers Log' : 'சப்ளையர் கட்டண வவுச்சர்கள்'}</h3>
        {(store.vendorPayments || []).length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'No supplier payment vouchers recorded yet.' : 'சப்ளையர் கட்டண வவுச்சர்கள் எதுவும் இல்லை.'}</div>
        ) : (
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Date' : 'தேதி'}</th>
                <th>{isEnglish ? 'Supplier' : 'சப்ளையர்'}</th>
                <th>{isEnglish ? 'Method' : 'முறை'}</th>
                <th>{isEnglish ? 'Amount Paid' : 'செலுத்திய தொகை'}</th>
                <th>{isEnglish ? 'Balance After' : 'மீதி நிலுவை'}</th>
                <th>{isEnglish ? 'Note' : 'குறிப்பு'}</th>
              </tr>
            </thead>
            <tbody>
              {(store.vendorPayments || []).map(vp => (
                <tr key={vp.id}>
                  <td>{vp.date}</td>
                  <td style={{ fontWeight: 600 }}>{vp.vendorName}</td>
                  <td>
                    <code style={{ background: 'var(--bb-surface-soft)', padding: '2px 7px', borderRadius: 4, fontSize: 11.5 }}>
                      {vp.method}
                    </code>
                  </td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(vp.amount)}</td>
                  <td style={{ fontWeight: 600 }}>{formatINR(vp.balanceAfter)}</td>
                  <td style={{ color: 'var(--bb-text-muted)', fontSize: 12 }}>{vp.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Purchase Return Entry & Log */}
      <div className="bb-card">
        <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Purchase Returns to Supplier' : 'சப்ளையருக்கு கொள்முதல் திரும்பல்'}</h3>
        <form onSubmit={handleRecordPurchaseReturn} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <select value={pretVendorId} onChange={e => setPretVendorId(e.target.value)} style={{ flex: 1.4, minWidth: 160, padding: '7px 8px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}>
            {store.vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
          <select value={pretProdId} onChange={e => setPretProdId(e.target.value)} style={{ flex: 1.4, minWidth: 160, padding: '7px 8px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}>
            {store.products.map(p => <option key={p.id} value={p.id}>{p.name} ({p.unit})</option>)}
          </select>
          <input type="number" min="1" value={pretQty} onChange={e => setPretQty(e.target.value)} placeholder={isEnglish ? 'Qty' : 'அளவு'} style={{ width: 75, padding: '7px 8px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }} />
          <input value={pretReason} onChange={e => setPretReason(e.target.value)} placeholder={isEnglish ? 'Return reason' : 'திரும்பல் காரணம்'} style={{ flex: 1.5, minWidth: 160, padding: '7px 8px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }} />
          <button type="submit" className="bb-btn-outline bb-btn-amber-outline">
            <RotateCcw size={13} /> {isEnglish ? 'Record Purchase Return' : 'கொள்முதல் திரும்பல் பதிவு'}
          </button>
        </form>
        <table className="bb-table">
          <thead>
            <tr>
              <th>{isEnglish ? 'Return No' : 'திரும்பல் எண்'}</th>
              <th>{isEnglish ? 'Date' : 'தேதி'}</th>
              <th>{isEnglish ? 'Supplier' : 'சப்ளையர்'}</th>
              <th>{isEnglish ? 'Product' : 'பொருள்'}</th>
              <th>{isEnglish ? 'Qty' : 'அளவு'}</th>
              <th>{isEnglish ? 'Credit Note ₹' : 'கிரெடிட் ₹'}</th>
              <th>{isEnglish ? 'Reason' : 'காரணம்'}</th>
            </tr>
          </thead>
          <tbody>
            {(store.purchaseReturns || []).map(pr => (
              <tr key={pr.id}>
                <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{pr.returnNo}</td>
                <td>{pr.date}</td>
                <td>{pr.vendorName}</td>
                <td>{pr.productName}</td>
                <td>{pr.qty}</td>
                <td style={{ fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(pr.amount)}</td>
                <td style={{ color: 'var(--bb-text-muted)' }}>{pr.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Quick Create Product & Category Modal */}
      {quickCreateOpen && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 90, padding: 16 }}
          onClick={() => setQuickCreateOpen(false)}
        >
          <div className="bb-card" style={{ width: 'min(680px, 95vw)', maxHeight: '90vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>{isEnglish ? 'Quick Add Product & Category' : 'புதிய பொருள் & பிரிவு சேர்'}</h3>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  {isEnglish ? 'Saves directly to Master Catalog and selects it for this Purchase Inward' : 'முதன்மை பட்டியலில் சேமித்து இந்த கொள்முதலுக்குத் தேர்ந்தெடுக்கும்'}
                </div>
              </div>
              <button type="button" onClick={() => setQuickCreateOpen(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}><X size={18} /></button>
            </div>

            <form onSubmit={handleSaveQuickProduct} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Category Selection / Inline Creation */}
              <div style={{ padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border-soft)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
                  <label style={{ fontSize: 12.5, fontWeight: 700 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className={qcCategoryMode === 'existing' ? 'bb-btn-primary' : 'bb-btn-outline'}
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      onClick={() => setQcCategoryMode('existing')}
                    >
                      {isEnglish ? 'Existing Category' : 'உள்ள பிரிவு'}
                    </button>
                    <button
                      type="button"
                      className={qcCategoryMode === 'new' ? 'bb-btn-primary' : 'bb-btn-outline'}
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      onClick={() => setQcCategoryMode('new')}
                    >
                      {isEnglish ? '+ Create New Category' : '+ புதிய பிரிவு சேர்'}
                    </button>
                  </div>
                </div>

                {qcCategoryMode === 'existing' ? (
                  <select
                    value={qcCategory}
                    onChange={e => setQcCategory(e.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }}
                  >
                    {(store.categories || []).map(c => (
                      <option key={c.id} value={c.name}>{c.name}{c.tamilName ? ` (${c.tamilName})` : ''}</option>
                    ))}
                  </select>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                    <div style={{ minWidth: 0 }}>
                      <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'New Category Name *' : 'புதிய பிரிவு பெயர் *'}</label>
                      <input
                        value={qcNewCatName}
                        onChange={e => setQcNewCatName(e.target.value)}
                        placeholder="e.g. Dry Fruits & Nuts"
                        style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                      />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Tamil Name (optional)' : 'தமிழ் பெயர் (விருப்பம்)'}</label>
                      <input
                        value={qcNewCatTamil}
                        onChange={e => setQcNewCatTamil(e.target.value)}
                        placeholder="உலர் பழங்கள்"
                        style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Product Details */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Product Name *' : 'பொருள் பெயர் *'}</label>
                  <input
                    value={qcName}
                    onChange={e => setQcName(e.target.value)}
                    placeholder="e.g. CASHEW W320 1KG"
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Tamil Name (optional)' : 'தமிழ் பெயர் (விருப்பம்)'}</label>
                  <input
                    value={qcTamilName}
                    onChange={e => setQcTamilName(e.target.value)}
                    placeholder="முந்திரி"
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Base Unit & Box Size' : 'அலகு & பெட்டி அளவு'}</label>
                  <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                    <select
                      value={qcUnit}
                      onChange={e => setQcUnit(e.target.value)}
                      style={{ flex: 1, minWidth: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }}
                    >
                      {getAvailableBaseUnits(store).map(u => (
                        <option key={u} value={u}>{u}</option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min="1"
                      value={qcBoxSize}
                      onChange={e => setQcBoxSize(e.target.value)}
                      placeholder="Pack"
                      style={{ width: 68, flexShrink: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }}
                    />
                  </div>
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Purchase Price (₹)' : 'கொள்முதல் விலை (₹)'}</label>
                  <input
                    type="number"
                    step="0.5"
                    value={qcPurchasePrice}
                    onChange={e => setQcPurchasePrice(e.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>MRP (₹)</label>
                  <input
                    type="number"
                    step="0.5"
                    value={qcMrp}
                    onChange={e => setQcMrp(e.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Retail Selling Rate (₹)' : 'சில்லறை விலை (₹)'}</label>
                  <input
                    type="number"
                    step="0.5"
                    value={qcRate}
                    onChange={e => setQcRate(e.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Wholesale Rate (₹)' : 'மொத்த விலை (₹)'}</label>
                  <input
                    type="number"
                    step="0.5"
                    value={qcWholesaleRate}
                    onChange={e => setQcWholesaleRate(e.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'GST Tax Slab' : 'GST வரி பிரிவு'}</label>
                  <select
                    value={qcTaxSlabId}
                    onChange={e => setQcTaxSlabId(e.target.value)}
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                  >
                    <option value="">{isEnglish ? '— Select Tax Slab —' : '— வரி பிரிவை தேர்ந்தெடுக்கவும் —'}</option>
                    {(store.taxSlabs || []).map(t => (
                      <option key={t.id} value={t.id}>{t.name}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 4 }}>
                <button type="button" className="bb-btn-outline" onClick={() => setQuickCreateOpen(false)}>{isEnglish ? 'Cancel' : 'ரத்து'}</button>
                <button type="submit" className="bb-btn-primary">{isEnglish ? 'Save & Select Product' : 'சேமி & தேர்ந்தெடு'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Partial Vendor Payment Voucher Modal */}
      {payVendorId && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 80 }} onClick={() => setPayVendorId(null)}>
          <div className="bb-card" style={{ width: 'min(420px, 92vw)' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Supplier Payment Voucher' : 'சப்ளையர் கட்டண வவுச்சர்'}</h3>
              <button onClick={() => setPayVendorId(null)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}><X size={17} /></button>
            </div>
            <form onSubmit={handleConfirmVendorPayment} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Payment Amount (₹)' : 'கட்டணத் தொகை (₹)'}</label>
                <input type="number" min="1" value={payVendorAmt} onChange={e => setPayVendorAmt(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Method' : 'முறை'}</label>
                <select value={payVendorMethod} onChange={e => setPayVendorMethod(e.target.value as 'CASH' | 'UPI' | 'BANK')} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  <option value="BANK">{isEnglish ? 'Bank Transfer / NEFT' : 'வங்கி பரிமாற்றம் / NEFT'}</option>
                  <option value="UPI">UPI</option>
                  <option value="CASH">{isEnglish ? 'Cash Counter' : 'பணம்'}</option>
                </select>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="bb-btn-outline" onClick={() => setPayVendorId(null)}>{isEnglish ? 'Cancel' : 'ரத்து'}</button>
                <button type="submit" className="bb-btn-primary">{isEnglish ? 'Confirm Payment' : 'கட்டணம் உறுதிசெய்'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Daily Shop Expenses & Sales Return Records */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 18 }}>
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Daily Shop Expenses (Cash Outflow)' : 'தினசரி கடை செலவுகள்'}</h3>
          <form onSubmit={handleAddExpense} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={expTitle}
              onChange={e => setExpTitle(e.target.value)}
              placeholder={isEnglish ? 'Expense (e.g. Auto Freight / Tea)' : 'செலவு (எ.கா. வண்டி வாடகை / தேநீர்)'}
              style={{ flex: 2, minWidth: 160, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}
            />
            <select value={expCategory} onChange={e => setExpCategory(e.target.value)} style={{ padding: '7px 8px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}>
              <option value="Logistics">{isEnglish ? 'Logistics' : 'போக்குவரத்து'}</option>
              <option value="Utilities">{isEnglish ? 'Utilities / EB' : 'மின்சாரம் / பயன்பாடு'}</option>
              <option value="Welfare">{isEnglish ? 'Staff Tea & Welfare' : 'ஊழியர் தேநீர்'}</option>
              <option value="Supplies">{isEnglish ? 'Packing & Supplies' : 'பேக்கிங் & பொருட்கள்'}</option>
            </select>
            <select value={expShopId} onChange={e => setExpShopId(e.target.value)} style={{ padding: '7px 8px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}>
              {store.shops.map(s => <option key={s.id} value={s.id}>{s.code}</option>)}
            </select>
            <input
              type="number"
              min="1"
              value={expAmount}
              onChange={e => setExpAmount(e.target.value)}
              placeholder={isEnglish ? '₹ Amt' : '₹ தொகை'}
              style={{ width: 85, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}
            />
            <button type="submit" className="bb-btn-primary">{isEnglish ? 'Add Expense' : 'செலவு சேர்'}</button>
          </form>
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Date' : 'தேதி'}</th>
                <th>{isEnglish ? 'Expense' : 'செலவு'}</th>
                <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
                <th>{isEnglish ? 'Amount' : 'தொகை'}</th>
              </tr>
            </thead>
            <tbody>
              {store.expenses.slice(0, 6).map(exp => (
                <tr key={exp.id}>
                  <td>{exp.date}</td>
                  <td style={{ fontWeight: 600 }}>{exp.title}</td>
                  <td>{exp.category}</td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-status-red)' }}>{formatINR(exp.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Sales Returns Log' : 'விற்பனை திரும்பல் பதிவு'}</h3>
          <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginBottom: 10 }}>
            {isEnglish ? 'Returns can also be initiated directly inside Orders → Bill Lookup → Sales Return.' : 'ஆர்டர்கள் → பில் தேடல் → விற்பனை திரும்பல் மூலமும் பதிவு செய்யலாம்.'}
          </div>
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Return No' : 'திரும்பல் எண்'}</th>
                <th>{isEnglish ? 'Bill No' : 'பில் எண்'}</th>
                <th>{isEnglish ? 'Customer' : 'வாடிக்கையாளர்'}</th>
                <th>{isEnglish ? 'Refunded' : 'திருப்பியது'}</th>
                <th>{isEnglish ? 'Reason' : 'காரணம்'}</th>
              </tr>
            </thead>
            <tbody>
              {(store.salesReturns || []).map(sr => (
                <tr key={sr.id}>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{sr.returnNo}</td>
                  <td>{sr.originalBillNo}</td>
                  <td>{sr.customerName}</td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-status-amber)' }}>{formatINR(sr.amount)}</td>
                  <td style={{ color: 'var(--bb-text-muted)' }}>{sr.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   5. REPORTING & SKYWALK ANALYTICS / CSV + PDF EXPORT VIEW
   ============================================================================ */
export const AdminReportingView: React.FC<{
  store: AdminStoreData;
  isEnglish?: boolean;
  canViewFinancialCosts?: boolean;
}> = ({ store, isEnglish = true, canViewFinancialCosts = true }) => {
  // ── Date range filter ──────────────────────────────────────────────────────
  type PeriodMode = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';
  const [periodMode, setPeriodMode] = useState<PeriodMode>('monthly');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [selectedShopId, setSelectedShopId] = useState<string>('all');
  // ── Report tab ──────────────────────────────────────────────────────────────
  type ReportTab = 'overview' | 'products' | 'stock' | 'customers' | 'payments';
  const [reportTab, setReportTab] = useState<ReportTab>('overview');

  // ── CR-01 Stock Report Sub-Filters ─────────────────────────────────────────
  const [stockLocationId, setStockLocationId] = useState<'all' | 'Central' | string>('all');
  const [stockSearch, setStockSearch] = useState('');
  const [stockCategory, setStockCategory] = useState('all');
  const [stockLotFilter, setStockLotFilter] = useState('');
  const [stockMinCost, setStockMinCost] = useState('');
  const [stockMaxCost, setStockMaxCost] = useState('');
  const [stockMinPrice, setStockMinPrice] = useState('');
  const [stockMaxPrice, setStockMaxPrice] = useState('');
  const [stockVelocityFilter, setStockVelocityFilter] = useState<StockVelocityFilter>('all');
  const [fastThresholdQty, setFastThresholdQty] = useState(String(DEFAULT_STOCK_REPORT_THRESHOLDS.fastMinSoldQty));
  const [stockSubView, setStockSubView] = useState<'product' | 'movements' | 'lots'>('product');
  const [zReportDate, setZReportDate] = useState<string>('');

  // Compute date bounds for the selected period
  const todayIso = localTodayStr(0);
  const periodBounds = useMemo(() => {
    const now = new Date();
    if (periodMode === 'daily') return { from: todayIso, to: todayIso };
    if (periodMode === 'weekly') {
      const offsetToMon = now.getDay() === 0 ? -6 : 1 - now.getDay();
      return { from: localTodayStr(offsetToMon), to: todayIso };
    }
    if (periodMode === 'monthly') return { from: `${todayIso.slice(0, 7)}-01`, to: todayIso };
    if (periodMode === 'yearly') return { from: `${todayIso.slice(0, 4)}-01-01`, to: todayIso };
    return { from: customFrom || todayIso, to: customTo || todayIso };
  }, [periodMode, customFrom, customTo, todayIso]);

  const periodLabel = useMemo(() => {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    if (periodMode === 'daily') return `Today · ${todayIso}`;
    if (periodMode === 'weekly') return `This Week · ${periodBounds.from} – ${periodBounds.to}`;
    if (periodMode === 'monthly') {
      const [yr, mo] = todayIso.split('-');
      return `${months[Number(mo) - 1]} ${yr} · ${periodBounds.from} – ${periodBounds.to}`;
    }
    if (periodMode === 'yearly') return `Year ${todayIso.slice(0, 4)} · Jan – ${todayIso}`;
    return `${periodBounds.from} – ${periodBounds.to}`;
  }, [periodMode, periodBounds, todayIso]);

  // Filter bills by period + shop
  const periodBills = useMemo(() =>
    store.bills.filter(b =>
      b.status !== 'Cancelled' &&
      b.date >= periodBounds.from && b.date <= periodBounds.to &&
      (selectedShopId === 'all' || b.shopId === selectedShopId)
    ), [store.bills, periodBounds, selectedShopId]);

  // All-time bills for Z-report reference
  const activeBills = store.bills.filter(
    b => b.status !== 'Cancelled' && (selectedShopId === 'all' || b.shopId === selectedShopId)
  );

  // ── KPI & Unified Attribution (REP-03 / REP-04) ───────────────────────────
  const unifiedSummary = useMemo(
    () => computeUnifiedFinancialReconciliationSummary(store, periodBounds.from, periodBounds.to, selectedShopId),
    [store, periodBounds, selectedShopId]
  );
  const grossSales = unifiedSummary.grossSales;
  const discounts = unifiedSummary.discounts;
  const netSales = unifiedSummary.netSales;
  const cogs = unifiedSummary.cogs;
  const grossProfit = unifiedSummary.grossProfit;
  const totalExpenses = unifiedSummary.expenses;
  const netProfit = unifiedSummary.netProfit;
  const marginPct = netSales > 0 ? ((netProfit / netSales) * 100).toFixed(1) : '0.0';
  const totalOrders = unifiedSummary.billCount;
  const avgOrderVal = totalOrders > 0 ? Math.round(netSales / totalOrders) : 0;
  const totalCustomers = new Set(
    periodBills
      .map(b => b.customerName)
      .filter(n => {
        const norm = (n || '').trim().toUpperCase();
        return norm && norm !== 'WALK-IN' && norm !== 'CASH WALK-IN' && norm !== 'CASH';
      })
  ).size;

  // Original POS Sales Revenue Attribution (REP-01 / REP-03): Cash + UPI + Card + Credit Originated = netSales
  const cashCollected = unifiedSummary.attribution.cash;
  const upiCollected = unifiedSummary.attribution.upi;
  const cardCollected = unifiedSummary.attribution.card;
  const creditOriginated = unifiedSummary.attribution.creditOriginated;
  const unattributedPaid = unifiedSummary.attribution.unattributedPaid;
  const outstandingReceivables = unifiedSummary.outstandingReceivables;
  const creditPending = outstandingReceivables;
  const udharCollections = unifiedSummary.collections;

  const parseHour24 = (timeStr: string): number => {
    const upper = (timeStr || '').toUpperCase();
    const m = upper.match(/(\d{1,2})/);
    if (!m) return 12;
    let h = parseInt(m[1], 10);
    if (upper.includes('PM') && h < 12) h += 12;
    if (upper.includes('AM') && h === 12) h = 0;
    return Math.max(0, Math.min(23, h));
  };

  // ── Revenue trend sparkline (actual billed amounts only) ──
  const trendPoints = useMemo(() => {
    if (periodMode === 'daily') {
      const slots = [
        { label: '08-10', min: 8, max: 10 },
        { label: '10-12', min: 10, max: 12 },
        { label: '12-14', min: 12, max: 14 },
        { label: '14-16', min: 14, max: 16 },
        { label: '16-18', min: 16, max: 18 },
        { label: '18-22', min: 18, max: 24 }
      ];
      return slots.map(slot => ({
        label: slot.label,
        value: Math.round(
          periodBills
            .filter(b => {
              const hr = parseHour24(b.time);
              return hr >= slot.min && hr < slot.max;
            })
            .reduce((s, b) => s + b.netAmount, 0)
        )
      }));
    }
    if (periodMode === 'yearly') {
      const yr = todayIso.slice(0, 4);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      return months.map((mLabel, mIdx) => {
        const prefix = `${yr}-${String(mIdx + 1).padStart(2, '0')}`;
        const val = periodBills
          .filter(b => b.date.startsWith(prefix))
          .reduce((s, b) => s + b.netAmount, 0);
        return { label: mLabel, value: Math.round(val) };
      });
    }
    const points: { label: string; value: number }[] = [];
    const startMs = new Date(`${periodBounds.from}T00:00:00`).getTime();
    const endMs = new Date(`${periodBounds.to}T00:00:00`).getTime();
    const spanDays = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? Math.min(31, Math.round((endMs - startMs) / 86400000) + 1)
      : 7;
    const baseEnd = Number.isFinite(endMs) ? new Date(endMs) : new Date();
    for (let i = spanDays - 1; i >= 0; i--) {
      const dt = new Date(baseEnd);
      dt.setDate(dt.getDate() - i);
      const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      const val = periodBills
        .filter(b => b.date === iso)
        .reduce((s, b) => s + b.netAmount, 0);
      points.push({ label: iso.slice(5), value: Math.round(val) });
    }
    return points;
  }, [periodMode, periodBills, periodBounds, todayIso]);

  const maxTrend = Math.max(...trendPoints.map(p => p.value), 1);
  const sparkW = 560; const sparkH = 110;
  const sparkPts = trendPoints.map((p, i) => {
    const x = (i / Math.max(trendPoints.length - 1, 1)) * (sparkW - 32) + 16;
    const y = sparkH - 24 - ((p.value / maxTrend) * (sparkH - 36));
    return { x, y, ...p };
  });
  const polyline = sparkPts.map(p => `${p.x},${p.y}`).join(' ');
  const fillPath = sparkPts.length > 0
    ? `M${sparkPts[0].x},${sparkH - 24} ` + sparkPts.map(p => `L${p.x},${p.y}`).join(' ') + ` L${sparkPts[sparkPts.length - 1].x},${sparkH - 24} Z`
    : '';

  // ── Shop matrix (using original attribution consistently with Payments tab) ──
  const shopSummaryRows = store.shops.map(shop => {
    const sSummary = computeUnifiedFinancialReconciliationSummary(store, periodBounds.from, periodBounds.to, shop.id);
    return {
      shop,
      billsCount: sSummary.billCount,
      sales: sSummary.netSales,
      profit: sSummary.netProfit,
      cash: sSummary.attribution.cash,
      upi: sSummary.attribution.upi,
      card: sSummary.attribution.card,
      credit: sSummary.attribution.creditOriginated,
      pending: sSummary.outstandingReceivables
    };
  });

  // ── Product analytics (real billed items) ───────────────────────────────────
  const periodDaysCount = Math.max(
    1,
    Math.round((new Date(periodBounds.to).getTime() - new Date(periodBounds.from).getTime()) / 86400000) + 1
  );
  const prodStatsMap = new Map<string, { qty: number; rev: number; cost: number; byShop: Map<string, number> }>();
  periodBills.forEach(b => {
    (b.items || []).forEach(it => {
      const cur = prodStatsMap.get(it.productId) || { qty: 0, rev: 0, cost: 0, byShop: new Map<string, number>() };
      cur.qty += Number(it.qty) || 0;
      cur.rev += Number(it.total) || 0;
      cur.cost += (Number(it.cost) || 0) * (Number(it.qty) || 1);
      cur.byShop.set(b.shopName, (cur.byShop.get(b.shopName) || 0) + (Number(it.total) || 0));
      prodStatsMap.set(it.productId, cur);
    });
  });

  const productAnalytics = [...store.products]
    .map(p => {
      const st = prodStatsMap.get(p.id);
      const estUnitsSold = st ? Number(st.qty.toFixed(2)) : 0;
      const revenue = st ? Math.round(st.rev) : 0;
      const totalCost = st ? Math.round(st.cost) : 0;
      const profit = revenue - totalCost;
      const margin = revenue > 0 ? ((profit / revenue) * 100).toFixed(1) : '0.0';
      let bestShop = store.shops[0]?.name || '—';
      if (st && st.byShop.size > 0) {
        bestShop = Array.from(st.byShop.entries()).sort((a, b) => b[1] - a[1])[0][0];
      }
      const dailyVelocity = estUnitsSold > 0 ? Number((estUnitsSold / periodDaysCount).toFixed(2)) : 0;
      const daysLeft = dailyVelocity > 0 ? Math.round(p.currentStock / dailyVelocity) : 999;
      const reorderSuggestedQty = p.currentStock <= p.lowStockThreshold ? Math.max(p.boxSize, p.lowStockThreshold * 2) : 0;
      return { product: p, estUnitsSold, revenue, profit, margin, bestShop, daysLeft, reorderSuggestedQty };
    })
    .sort((a, b) => b.revenue - a.revenue);

  const deadAndSlowStock = productAnalytics.filter(
    x => x.product.lastSoldDaysAgo >= 7 || x.product.currentStock <= x.product.lowStockThreshold
  );

  // ── Busiest hours (strictly from real bills) ────────────────────────────────
  const hourlyBuckets = [
    { hour: '08-10 AM', min: 8, max: 10 },
    { hour: '10-12 PM', min: 10, max: 12 },
    { hour: '12-02 PM', min: 12, max: 14 },
    { hour: '02-04 PM', min: 14, max: 16 },
    { hour: '04-06 PM', min: 16, max: 18 },
    { hour: '06-09 PM', min: 18, max: 24 }
  ].map(slot => {
    const matched = periodBills.filter(b => {
      const hr = parseHour24(b.time);
      return hr >= slot.min && hr < slot.max;
    });
    return {
      hour: slot.hour,
      bills: matched.length,
      sales: Math.round(matched.reduce((s, b) => s + b.netAmount, 0))
    };
  });
  const maxHourlyBills = Math.max(...hourlyBuckets.map(h => h.bills), 1);

  // ── Z-Report numbers (REP-01 / REP-02) ─────────────────────────────────────
  const effectiveZReportDate = zReportDate || periodBounds.to || todayIso;
  const dayEndRec = computeDayEndCashReconciliation(store, effectiveZReportDate, selectedShopId);
  const profitMatrix = useMemo(
    () =>
      computeShopProfitabilityMatrix(
        store,
        periodBounds.from,
        periodBounds.to,
        selectedShopId === 'all' ? undefined : selectedShopId
      ),
    [store, periodBounds, selectedShopId]
  );
  const todayBillsCount = dayEndRec.todayBillCount;
  const todayTotalSales = dayEndRec.todayTotalSales;
  const todayCashIn = dayEndRec.todayCashSales;
  const todayUpiIn = dayEndRec.todayUpiSales;
  const todayCardIn = dayEndRec.todayCardSales;
  const todayCreditOriginated = dayEndRec.todayCreditOriginated;
  const todayExpensesTotal = dayEndRec.todayExpenses;
  const expectedNetCash = dayEndRec.expectedNetCash;
  const latestTally = dayEndRec.todayTally;

  // ── Staff billing performance ───────────────────────────────────────────────
  const staffMap: Record<string, { bills: number; total: number }> = {};
  periodBills.forEach(b => {
    if (!staffMap[b.cashier]) staffMap[b.cashier] = { bills: 0, total: 0 };
    staffMap[b.cashier].bills += 1;
    staffMap[b.cashier].total += b.netAmount;
  });

  // ── Customer analytics ──────────────────────────────────────────────────────
  const customerMap: Record<string, { bills: number; total: number; last: string }> = {};
  periodBills.forEach(b => {
    const key = b.customerName || 'Walk-in';
    if (!customerMap[key]) customerMap[key] = { bills: 0, total: 0, last: b.date };
    customerMap[key].bills += 1;
    customerMap[key].total += b.netAmount;
    if (b.date > customerMap[key].last) customerMap[key].last = b.date;
  });
  const topCustomers = Object.entries(customerMap)
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 10);

  const handleExportCSV = () => {
    exportRowsToCSV(
      `Barakah_Report_${periodBounds.from}_to_${periodBounds.to}.csv`,
      ['Bill No', 'Date', 'Shop', 'Customer', 'Sale Type', 'Cashier', 'Payment Mode', 'Net Amount', 'Paid', 'Pending', 'Status'],
      periodBills.map(b => [b.billNo, b.date, b.shopName, b.customerName, b.saleType, b.cashier, b.paymentMode, b.netAmount, b.paidAmount, b.pendingAmount, b.status])
    );
  };

  const periodSalesReturns = useMemo(() =>
    (store.salesReturns || []).filter(sr =>
      sr.date >= periodBounds.from &&
      sr.date <= periodBounds.to &&
      (selectedShopId === 'all' || sr.shopId === selectedShopId)
    ), [store.salesReturns, periodBounds, selectedShopId]);

  const buildGstr1Rows = () => buildGstr1ReconciliationRows(store, periodBills, periodSalesReturns);

  const handleExportGstr1Csv = () => {
    const { csvHeaders, csvRows } = buildGstr1ExportData(store, periodBills, periodBounds.from, periodSalesReturns);
    exportRowsToCSV(
      `Barakah_GSTR1_${periodBounds.from}_to_${periodBounds.to}.csv`,
      csvHeaders,
      csvRows
    );
  };

  const handleExportGstr1Json = () => {
    const { jsonPayload } = buildGstr1ExportData(store, periodBills, periodBounds.from, periodSalesReturns);
    const blob = new Blob([JSON.stringify(jsonPayload, null, 2)], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Barakah_GSTR1_${periodBounds.from}_to_${periodBounds.to}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ── Shared pill style ───────────────────────────────────────────────────────
  const pillActive = { background: '#1F4E63', color: '#FFFFFF', border: 'none', borderRadius: 8, padding: '5px 14px', cursor: 'pointer', fontSize: 12.5, fontWeight: 700 };
  const pillIdle = { background: 'transparent', color: 'var(--bb-text-secondary)', border: '1px solid var(--bb-border-soft)', borderRadius: 8, padding: '5px 14px', cursor: 'pointer', fontSize: 12.5, fontWeight: 500 };
  const tabActive = { background: 'var(--bb-surface)', color: 'var(--bb-accent-link)', border: '1px solid var(--bb-border)', borderRadius: 8, padding: '6px 16px', cursor: 'pointer', fontSize: 12.5, fontWeight: 700, boxShadow: '0 1px 4px rgba(0,0,0,0.08)' };
  const tabIdle = { background: 'transparent', color: 'var(--bb-text-muted)', border: '1px solid transparent', borderRadius: 8, padding: '6px 16px', cursor: 'pointer', fontSize: 12.5, fontWeight: 500 };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>

      {/* ── HEADER BAR ── */}
      <div className="bb-card" style={{ padding: '16px 20px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>{isEnglish ? 'Reports' : 'அறிக்கைகள்'}</h2>
            <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>{isEnglish ? 'Analyze your business performance.' : 'உங்கள் வணிக செயல்திறனை பகுப்பாய்வு செய்யுங்கள்.'}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }} className="bb-no-print">
            <select
              value={selectedShopId}
              onChange={e => setSelectedShopId(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12, fontWeight: 600 }}
            >
              <option value="all">{isEnglish ? 'All Shops' : 'அனைத்து கடைகளும்'}</option>
              {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
            </select>
            <button className="bb-btn-outline" style={{ fontSize: 12 }}
              onClick={() => { const text = encodeURIComponent(buildDailyClosingWhatsAppMessage(store)); window.open(`https://wa.me/?text=${text}`, '_blank'); }}>
              <MessageCircle size={13} color="#16A34A" /> {isEnglish ? 'WhatsApp' : 'வாட்ஸ்அப்'}
            </button>
            <button className="bb-btn-outline" style={{ fontSize: 12 }} onClick={handleExportCSV}>
              <Download size={13} /> CSV
            </button>
            <button className="bb-btn-outline" style={{ fontSize: 12 }} onClick={handleExportGstr1Csv}>
              <Download size={13} /> GSTR-1 CSV
            </button>
            <button className="bb-btn-outline" style={{ fontSize: 12 }} onClick={handleExportGstr1Json}>
              <FileText size={13} /> GSTR-1 JSON
            </button>
            <button className="bb-btn-outline" style={{ fontSize: 12 }} onClick={() => window.print()}>
              <Printer size={13} /> PDF
            </button>
          </div>
        </div>

        {/* Period pills */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {(['daily', 'weekly', 'monthly', 'yearly'] as PeriodMode[]).map(m => {
            const labels: Record<string, string> = isEnglish
              ? { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' }
              : { daily: 'தினசரி', weekly: 'வாராந்திர', monthly: 'மாதாந்திர', yearly: 'ஆண்டு' };
            return (
              <button key={m} style={periodMode === m ? pillActive : pillIdle} onClick={() => setPeriodMode(m)}>
                {labels[m]}
              </button>
            );
          })}
          <button style={periodMode === 'custom' ? pillActive : pillIdle} onClick={() => setPeriodMode('custom')}>
            <Calendar size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{isEnglish ? 'Custom Range' : 'தனிப்பயன்'}
          </button>
          {periodMode === 'custom' && (
            <>
              <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
                style={{ padding: '4px 8px', borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }} />
              <span style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'to' : 'வரை'}</span>
              <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
                style={{ padding: '4px 8px', borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }} />
            </>
          )}
        </div>

        {/* Showing data label */}
        <div style={{ marginTop: 10, padding: '8px 12px', background: 'var(--bb-surface-soft)', borderRadius: 8, fontSize: 12.5, color: 'var(--bb-text-secondary)', display: 'flex', alignItems: 'center', gap: 8 }}>
          <Calendar size={13} color="var(--bb-accent-link)" />
          <span>{isEnglish ? 'Showing data for' : 'காட்டப்படும் தரவு:'} <strong>{periodLabel}</strong></span>
        </div>
      </div>

      {/* ── KPI CARDS ── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 14 }}>
        {[
          { label: isEnglish ? 'Revenue' : 'வருவாய்', value: formatINR(netSales), sub: `${isEnglish ? 'Today:' : 'இன்று:'} ${formatINR(todayTotalSales)}`, color: 'var(--bb-accent-link)' },
          { label: isEnglish ? 'Orders' : 'ஆர்டர்கள்', value: String(totalOrders), sub: `${isEnglish ? 'Avg:' : 'சராசரி:'} ${formatINR(avgOrderVal)}`, color: 'var(--bb-status-teal)' },
          { label: isEnglish ? 'Customers' : 'வாடிக்கையாளர்கள்', value: String(totalCustomers), sub: `${isEnglish ? 'Credit pending:' : 'நிலுவை கடன்:'} ${formatINR(creditPending)}`, color: 'var(--bb-status-purple)' },
          { label: isEnglish ? `${periodLabel.split('·')[0].trim()} Revenue` : `${periodLabel.split('·')[0].trim()} வருவாய்`, value: formatINR(netSales), sub: `${totalOrders} ${isEnglish ? 'orders' : 'ஆர்டர்கள்'}`, color: 'var(--bb-status-amber)' }
        ].map((kpi, i) => (
          <div key={i} className="bb-card" style={{ padding: '14px 18px', borderLeft: `4px solid ${kpi.color}` }}>
            <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--bb-text-muted)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>{kpi.label}</div>
            <div style={{ fontSize: 22, fontWeight: 800, color: kpi.color, lineHeight: 1.2 }}>{kpi.value}</div>
            <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', marginTop: 4 }}>{kpi.sub}</div>
          </div>
        ))}
      </div>

      {/* ── REVENUE TREND CHART ── */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div>
            <div style={{ fontSize: 15, fontWeight: 700 }}>{isEnglish ? 'Revenue & Orders Trend' : 'வருவாய் & ஆர்டர்கள் போக்கு'}</div>
            <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>{periodLabel}</div>
          </div>
          <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--bb-accent-link)' }}>{formatINR(netSales)} {isEnglish ? 'total' : 'மொத்தம்'}</div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <svg viewBox={`0 0 ${sparkW} ${sparkH}`} style={{ width: '100%', minWidth: 320, height: sparkH, display: 'block' }}>
            {/* Grid lines */}
            {[0, 1, 2, 3].map(i => (
              <line key={i} x1={16} x2={sparkW - 16}
                y1={sparkH - 24 - (i / 3) * (sparkH - 36)}
                y2={sparkH - 24 - (i / 3) * (sparkH - 36)}
                stroke="var(--bb-border-soft)" strokeDasharray="4 4" strokeWidth={0.8} />
            ))}
            {/* Fill area */}
            <path d={fillPath} fill="var(--bb-chart-teal)" opacity="0.14" />
            {/* Line */}
            <polyline points={polyline} fill="none" stroke="var(--bb-chart-teal)" strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />
            {/* Dots + labels */}
            {sparkPts.map((p, i) => (
              <g key={i}>
                <circle cx={p.x} cy={p.y} r={4} fill="var(--bb-chart-teal)" />
                <text x={p.x} y={sparkH - 6} textAnchor="middle" fontSize={9.5} fill="var(--bb-text-muted)">{p.label}</text>
              </g>
            ))}
          </svg>
        </div>
      </div>

      {/* ── REPORT TABS ── */}
      <div className="bb-card" style={{ padding: '14px 20px' }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 18 }}>
          {(['overview', 'products', 'stock', 'customers', 'payments'] as ReportTab[]).map(t => {
            const tLabel: Record<string, string> = isEnglish
              ? { overview: 'Overview', products: 'Products', stock: 'Stock Report', customers: 'Customers', payments: 'Payments' }
              : { overview: 'மேலோட்டம்', products: 'பொருட்கள்', stock: 'சரக்கு அறிக்கை', customers: 'வாடிக்கையாளர்கள்', payments: 'கட்டணங்கள்' };
            return (
              <button key={t} style={reportTab === t ? tabActive : tabIdle} onClick={() => setReportTab(t)}>
                {t === 'overview' && <RefreshCw size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />}
                {t === 'products' && <Tag size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />}
                {t === 'stock' && <Layers size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />}
                {t === 'customers' && <Store size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />}
                {t === 'payments' && <FileText size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />}
                {tLabel[t]}
              </button>
            );
          })}
        </div>

        {/* ── OVERVIEW TAB ── */}
        {reportTab === 'overview' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {/* Shop-Wise Margin - Expenses = Net Profit Matrix (CR-03 Stage 4) */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <strong style={{ fontSize: 14.5 }}>
                  {isEnglish ? 'Shop-Wise Margin − Expenses = Profit Matrix' : 'கடை வாரியான லாப-செலவு அட்டவணை'}
                </strong>
                <span style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>
                  {profitMatrix.expenseRecognitionBasis}
                </span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>{isEnglish ? 'Shop' : 'கடை'}</th>
                      <th>{isEnglish ? 'Net Sales' : 'நிகர விற்பனை'}</th>
                      <th>{isEnglish ? 'COGS' : 'அடக்க விலை'}</th>
                      <th>{isEnglish ? 'Gross Margin' : 'மொத்த லாபம்'}</th>
                      <th>{isEnglish ? 'Rent' : 'வாடகை'}</th>
                      <th>{isEnglish ? 'EB / Power' : 'மின்சாரம்'}</th>
                      <th>{isEnglish ? 'Salary & Adv.' : 'சம்பளம்'}</th>
                      <th>{isEnglish ? 'Other Exp.' : 'மற்ற செலவு'}</th>
                      <th>{isEnglish ? 'Total Exp.' : 'மொத்த செலவு'}</th>
                      <th>{isEnglish ? 'Net Operating Profit' : 'நிகர செயல்பாட்டு லாபம்'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profitMatrix.rows.map(r => (
                      <tr key={r.shopId}>
                        <td style={{ fontWeight: 700 }}>{r.shopCode} — {r.shopName}</td>
                        <td>{formatINR(r.netSales)}</td>
                        <td style={{ color: 'var(--bb-text-muted)' }}>{formatINR(r.cogs)}</td>
                        <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>
                          {formatINR(r.grossMargin)}
                          <div style={{ fontSize: 10.5, color: 'var(--bb-text-muted)' }}>{r.grossMarginPercent.toFixed(1)}%</div>
                        </td>
                        <td>{formatINR(r.rentExpense)}</td>
                        <td>{formatINR(r.electricityExpense)}</td>
                        <td>{formatINR(r.salaryAndAdvancesExpense)}</td>
                        <td>{formatINR(r.otherExpenses)}</td>
                        <td style={{ fontWeight: 700, color: 'var(--bb-status-red)' }}>{formatINR(r.totalRecognizedExpenses)}</td>
                        <td style={{ fontWeight: 800, color: r.netOperatingProfit >= 0 ? 'var(--bb-status-green)' : 'var(--bb-status-red)' }}>
                          {formatINR(r.netOperatingProfit)}
                          <div style={{ fontSize: 10.5, color: 'var(--bb-text-muted)' }}>{r.operatingMarginPercent.toFixed(1)}%</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr style={{ fontWeight: 800, background: 'var(--bb-surface-soft)' }}>
                      <td>{profitMatrix.totals.shopName}</td>
                      <td>{formatINR(profitMatrix.totals.netSales)}</td>
                      <td>{formatINR(profitMatrix.totals.cogs)}</td>
                      <td style={{ color: 'var(--bb-accent-link)' }}>
                        {formatINR(profitMatrix.totals.grossMargin)} ({profitMatrix.totals.grossMarginPercent.toFixed(1)}%)
                      </td>
                      <td>{formatINR(profitMatrix.totals.rentExpense)}</td>
                      <td>{formatINR(profitMatrix.totals.electricityExpense)}</td>
                      <td>{formatINR(profitMatrix.totals.salaryAndAdvancesExpense)}</td>
                      <td>{formatINR(profitMatrix.totals.otherExpenses)}</td>
                      <td style={{ color: 'var(--bb-status-red)' }}>{formatINR(profitMatrix.totals.totalRecognizedExpenses)}</td>
                      <td style={{ color: profitMatrix.totals.netOperatingProfit >= 0 ? 'var(--bb-status-green)' : 'var(--bb-status-red)' }}>
                        {formatINR(profitMatrix.totals.netOperatingProfit)} ({profitMatrix.totals.operatingMarginPercent.toFixed(1)}%)
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              {(profitMatrix.totals.pendingRentLiability > 0 || profitMatrix.totals.pendingEbLiability > 0) && (
                <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--bb-status-amber)' }}>
                  {isEnglish ? 'Unpaid Pending Liabilities (excluded from Recognized Expenses above):' : 'நிலுவை கட்டணங்கள்:'}{' '}
                  Rent: <strong>{formatINR(profitMatrix.totals.pendingRentLiability)}</strong> · EB:{' '}
                  <strong>{formatINR(profitMatrix.totals.pendingEbLiability)}</strong>
                </div>
              )}
            </div>

            {/* Shop matrix */}
            <div>
              <strong style={{ fontSize: 14.5, display: 'block', marginBottom: 8 }}>{isEnglish ? 'Shop-Wise Sales & Payment Mix' : 'கடை வாரியான விற்பனை / கட்டண விவரம்'}</strong>
              <div style={{ overflowX: 'auto' }}>
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>{isEnglish ? 'Shop' : 'கடை'}</th>
                      <th>{isEnglish ? 'Bills' : 'பில்கள்'}</th>
                      <th>{isEnglish ? 'Net Sales' : 'நிகர விற்பனை'}</th>
                      <th>{isEnglish ? 'Cash' : 'பணம்'}</th>
                      <th>UPI</th>
                      <th>{isEnglish ? 'Card' : 'கார்டு'}</th>
                      <th>{isEnglish ? 'Credit Orig.' : 'கடன் விற்பனை'}</th>
                      <th>{isEnglish ? 'Est. Profit' : 'மதிப்பிடப்பட்ட லாபம்'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shopSummaryRows.map(r => (
                      <tr key={r.shop.id}>
                        <td style={{ fontWeight: 700 }}>{r.shop.code} — {r.shop.name}</td>
                        <td>{r.billsCount}</td>
                        <td style={{ fontWeight: 700 }}>{formatINR(r.sales)}</td>
                        <td>{formatINR(r.cash)}</td>
                        <td>{formatINR(r.upi)}</td>
                        <td>{formatINR(r.card)}</td>
                        <td style={{ color: 'var(--bb-status-amber)', fontWeight: 600 }}>
                          {formatINR(r.credit)}
                          {Math.abs(r.credit - r.pending) > 0.01 && (
                            <div style={{ fontSize: 10.5, color: 'var(--bb-text-muted)' }}>
                              {isEnglish ? 'Pending:' : 'நிலுவை:'} {formatINR(r.pending)}
                            </div>
                          )}
                        </td>
                        <td style={{ color: r.profit >= 0 ? 'var(--bb-status-green)' : 'var(--bb-status-red)', fontWeight: 700 }}>{formatINR(r.profit)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 18 }}>
              {/* P&L Waterfall */}
              <div style={{ border: '1px solid var(--bb-border-soft)', borderRadius: 10, padding: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 10 }}>
                  <strong style={{ fontSize: 14.5 }}>{isEnglish ? 'Profit Breakdown' : 'லாப விவரம்'}</strong>
                  <span className="bb-badge bb-badge-green">
                    {isEnglish ? 'Margin:' : 'மார்ஜின்:'} {marginPct}%
                  </span>
                </div>
                {[
                  [isEnglish ? 'Gross Sales' : 'மொத்த விற்பனை', formatINR(grossSales), 'var(--bb-text-primary)'],
                  [isEnglish ? '(-) Discounts' : '(-) தள்ளுபடி', `-${formatINR(discounts)}`, 'var(--bb-status-amber)'],
                  [isEnglish ? 'Net Revenue' : 'நிகர வருவாய்', formatINR(netSales), 'var(--bb-accent-link)'],
                  [isEnglish ? '(-) COGS' : '(-) பொருள் செலவு', `-${formatINR(cogs)}`, 'var(--bb-text-muted)'],
                  [isEnglish ? 'Gross Profit' : 'மொத்த லாபம்', formatINR(grossProfit), 'var(--bb-status-green)'],
                  [isEnglish ? '(-) Expenses' : '(-) செலவுகள்', `-${formatINR(totalExpenses)}`, 'var(--bb-status-red)'],
                  [isEnglish ? 'Net Profit' : 'நிகர லாபம்', formatINR(netProfit), netProfit >= 0 ? 'var(--bb-status-green)' : 'var(--bb-status-red)']
                ].map(([lbl, val, col], idx) => (
                  <div key={idx} style={{
                    display: 'flex', justifyContent: 'space-between', padding: '6px 0',
                    borderTop: idx === 6 ? '2px solid var(--bb-border-soft)' : '1px dashed var(--bb-border-soft)',
                    fontWeight: idx === 6 || idx === 4 ? 700 : 500, fontSize: 13
                  }}>
                    <span>{lbl}</span>
                    <span style={{ color: col }}>{val}</span>
                  </div>
                ))}
                {(() => {
                  const billShopMap = new Map<string, string>();
                  (store.bills || []).forEach(b => {
                    if (b.billNo && b.shopId) billShopMap.set(b.billNo.trim().toUpperCase(), b.shopId);
                  });
                  const scopedBillsWithCancelled = (store.bills || []).filter(
                    b => b.date >= periodBounds.from && b.date <= periodBounds.to && (selectedShopId === 'all' || b.shopId === selectedShopId)
                  );
                  const scopedStore: AdminStoreData = {
                    ...store,
                    bills: scopedBillsWithCancelled,
                    salesReturns: periodSalesReturns,
                    expenses: (store.expenses || []).filter(
                      e => e.date >= periodBounds.from && e.date <= periodBounds.to && (selectedShopId === 'all' || e.shopId === selectedShopId)
                    ),
                    purchases: (store.purchases || []).filter(
                      p => p.date >= periodBounds.from && p.date <= periodBounds.to && (selectedShopId === 'all' || p.targetLocation === selectedShopId)
                    ),
                    customerPayments: (store.customerPayments || []).filter(
                      cp => cp.date >= periodBounds.from && cp.date <= periodBounds.to && (selectedShopId === 'all' || resolveCustomerPaymentShopId(cp, billShopMap) === selectedShopId)
                    ),
                    vendorPayments: selectedShopId === 'all'
                      ? (store.vendorPayments || []).filter(vp => vp.date >= periodBounds.from && vp.date <= periodBounds.to)
                      : [],
                    purchaseReturns: selectedShopId === 'all'
                      ? (store.purchaseReturns || []).filter(pr => pr.date >= periodBounds.from && pr.date <= periodBounds.to)
                      : [],
                    shopTransfers: (store.shopTransfers || []).filter(
                      st => st.date >= periodBounds.from && st.date <= periodBounds.to && (selectedShopId === 'all' || st.fromShopId === selectedShopId || st.toShopId === selectedShopId)
                    ),
                    staffAdvances: selectedShopId === 'all'
                      ? (store.staffAdvances || []).filter(sa => sa.date >= periodBounds.from && sa.date <= periodBounds.to)
                      : []
                  };
                  const entries = getAllJournalEntries(scopedStore);
                  const fin = computeFinancialStatements(scopedStore, entries);
                  return (
                    <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--bb-border-soft)', fontSize: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                        <span style={{ color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Output GST (Sales) vs Input GST (Purchases)' : 'விற்பனை vs கொள்முதல் GST'}</span>
                        <strong>{formatINR(fin.gst.outputGst)} / -{formatINR(fin.gst.inputGst)}</strong>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                        <span style={{ color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Net GST Payable · Expiry/Audit Loss' : 'நிகர GST · கழிவு/காலாவதி நஷ்டம்'}</span>
                        <strong>{formatINR(fin.gst.netGstPayable)} · {formatINR(fin.pnl.shrinkageLoss)}</strong>
                      </div>
                      <button
                        type="button"
                        className="bb-btn-outline"
                        style={{ width: '100%', justifyContent: 'center', fontSize: 11.5 }}
                        onClick={() => {
                          exportRowsToCSV(
                            `Barakah_CA_Accounting_Ledger_${localTodayStr(0)}.csv`,
                            ['Doc No', 'Date', 'Source', 'Ref', 'Debit Account', 'Credit Account', 'Amount', 'Shop/Branch', 'Details'],
                            entries.map(j => [
                              j.docNo, j.date, j.module, j.referenceDoc,
                              `${j.debitAccountCode} ${j.debitAccountName}`,
                              `${j.creditAccountCode} ${j.creditAccountName}`,
                              j.amount, j.profitCenterCode, j.narration
                            ])
                          );
                        }}
                      >
                        <Download size={12} /> {isEnglish ? 'Download Accounting CSV (for CA / Auditor)' : 'CA / தணிக்கை கணக்கு CSV பதிவிறக்கம்'}
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* Busiest Hours */}
              <div style={{ border: '1px solid var(--bb-border-soft)', borderRadius: 10, padding: 14 }}>
                <strong style={{ fontSize: 14.5, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                  <Clock size={15} color="var(--bb-accent-link)" /> {isEnglish ? 'Busiest Hours (Peak Rush)' : 'அதிக நெரிசல் நேரம்'}
                </strong>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {hourlyBuckets.map(h => {
                    const pct = Math.round((h.bills / maxHourlyBills) * 100);
                    return (
                      <div key={h.hour} style={{ display: 'grid', gridTemplateColumns: '76px 1fr 56px', alignItems: 'center', gap: 8, fontSize: 12 }}>
                        <span style={{ fontWeight: 600, color: 'var(--bb-text-secondary)' }}>{h.hour}</span>
                        <div style={{ height: 10, background: 'var(--bb-surface-soft)', borderRadius: 99, overflow: 'hidden' }}>
                          <div className="bb-bar-grow" style={{ width: `${pct}%`, height: '100%', background: pct > 80 ? 'var(--bb-chart-teal)' : '#5B7B8B', borderRadius: 99 }} />
                        </div>
                        <span style={{ textAlign: 'right', fontWeight: 700 }}>{h.bills} {isEnglish ? 'bills' : 'பில்கள்'}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Staff-Wise Performance */}
              <div style={{ border: '1px solid var(--bb-border-soft)', borderRadius: 10, padding: 14 }}>
                <strong style={{ fontSize: 14.5, display: 'block', marginBottom: 10 }}>{isEnglish ? 'Staff-Wise Billing Performance' : 'ஊழியர் வாரியான பில்லிங்'}</strong>
                <table className="bb-table">
                  <thead><tr><th>{isEnglish ? 'Staff' : 'ஊழியர்'}</th><th>{isEnglish ? 'Bills' : 'பில்கள்'}</th><th>{isEnglish ? 'Revenue' : 'வருவாய்'}</th></tr></thead>
                  <tbody>
                    {Object.entries(staffMap).map(([staff, stat]) => (
                      <tr key={staff}>
                        <td style={{ fontWeight: 700 }}>{staff}</td>
                        <td>{stat.bills}</td>
                        <td style={{ fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(stat.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ── PRODUCTS TAB ── */}
        {reportTab === 'products' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <div>
              <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>{isEnglish ? 'Top 10 Products — Revenue & Profit' : 'சிறந்த 10 பொருட்கள் — வருவாய் & லாபம்'}</h3>
              <div style={{ overflowX: 'auto' }}>
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>{isEnglish ? 'Product' : 'பொருள்'}</th>
                      <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
                      <th>{isEnglish ? 'Best Shop' : 'சிறந்த கடை'}</th>
                      <th>{canViewFinancialCosts ? (isEnglish ? 'Cost / Price' : 'அடக்கம் / விலை') : (isEnglish ? 'Selling Price' : 'விலை')}</th>
                      <th>{isEnglish ? 'Est. Units' : 'அளவு'}</th>
                      <th>{isEnglish ? 'Revenue' : 'வருவாய்'}</th>
                      {canViewFinancialCosts && <th>{isEnglish ? 'Profit & Margin' : 'லாபம் & மார்ஜின்'}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {productAnalytics.slice(0, 10).map((item, idx) => (
                      <tr key={item.product.id}>
                        <td style={{ fontWeight: 700, color: idx < 3 ? 'var(--bb-status-amber)' : 'inherit' }}>{idx + 1}</td>
                        <td style={{ fontWeight: 600 }}>{item.product.name}<br /><span style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{item.product.tamilName}</span></td>
                        <td>{item.product.category}</td>
                        <td>{item.bestShop}</td>
                        <td>{canViewFinancialCosts ? <>{formatINR(item.product.purchasePrice || 0)} / <strong>{formatINR(item.product.rate)}</strong></> : <strong>{formatINR(item.product.rate)}</strong>}</td>
                        <td>{item.estUnitsSold} {item.product.unit}</td>
                        <td style={{ fontWeight: 600 }}>{formatINR(item.revenue)}</td>
                        {canViewFinancialCosts && <td style={{ fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(item.profit)} <span style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>({item.margin}%)</span></td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div>
              <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>{isEnglish ? 'Dead Stock, Slow Movers & Reorder Suggestions' : 'விற்காத சரக்கு & மறு ஆர்டர் பரிந்துரைகள்'}</h3>
              {deadAndSlowStock.length === 0 ? (
                <div style={{ fontSize: 13, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'All inventory velocities are healthy. ✓' : 'அனைத்து சரக்குகளும் சீராக உள்ளன. ✓'}</div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table className="bb-table">
                    <thead>
                      <tr>
                        <th>{isEnglish ? 'Product' : 'பொருள்'}</th>
                        <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
                        <th>{isEnglish ? 'Stock' : 'இருப்பு'}</th>
                        <th>{isEnglish ? 'Est. Days Left' : 'மீதி நாட்கள்'}</th>
                        <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                        <th>{isEnglish ? 'Suggested Reorder' : 'பரிந்துரை'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {deadAndSlowStock.map(item => {
                        const isDead = item.product.lastSoldDaysAgo >= 30;
                        const isLow = item.product.currentStock <= item.product.lowStockThreshold;
                        return (
                          <tr key={item.product.id}>
                            <td style={{ fontWeight: 600 }}>{item.product.name}</td>
                            <td>{item.product.category}</td>
                            <td>{item.product.currentStock} {item.product.unit}</td>
                            <td>{item.daysLeft}d</td>
                            <td><span style={{ fontWeight: 700, color: isLow ? 'var(--bb-status-red)' : 'var(--bb-status-amber)' }}>
                              {isDead ? (isEnglish ? `Dead (${item.product.lastSoldDaysAgo}d idle)` : `விற்காதது (${item.product.lastSoldDaysAgo} நா.)`) : isLow ? (isEnglish ? 'Reorder Urgent' : 'அவசர ஆர்டர்') : (isEnglish ? 'Slow Mover' : 'மெதுவான விற்பனை')}
                            </span></td>
                            <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>
                              {item.reorderSuggestedQty > 0 ? `+${item.reorderSuggestedQty} ${item.product.unit}` : (isEnglish ? 'Hold / Discount' : 'நிறுத்து / தள்ளுபடி')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Per-Shop Sold Price vs HQ Price Audit */}
            <div>
              <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>
                {isEnglish ? 'Per-Shop Sold Price vs. HQ Price Audit (Products & Sub-Masters)' : 'கடை வாரியான விற்பனை விலை vs தலைமை விலை'}
              </h3>
              <div style={{ overflowX: 'auto' }}>
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>{isEnglish ? 'Shop' : 'கடை'}</th>
                      <th>{isEnglish ? 'Product / Sub-Master' : 'பொருள் / துணைப் பெயர்'}</th>
                      <th>{isEnglish ? 'HQ Price' : 'தலைமை விலை'}</th>
                      <th>{isEnglish ? 'Shop Price' : 'கடை விலை'}</th>
                      <th>{isEnglish ? 'Qty Sold' : 'விற்ற அளவு'}</th>
                      <th>{isEnglish ? 'Avg Sold Price' : 'சராசரி விலை'}</th>
                      <th>{isEnglish ? 'Min – Max Sold' : 'குறைந்த – அதிக விலை'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {computeSoldPriceAnalytics(store)
                      .filter(r => selectedShopId === 'all' || r.shopId === selectedShopId)
                      .map((r, i) => (
                        <tr key={`${r.shopId}-${r.productId}-${r.subMasterId}-${i}`}>
                          <td style={{ fontWeight: 700 }}>{r.shopCode}</td>
                          <td>
                            <div style={{ fontWeight: 600 }}>{r.productName}</div>
                            <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>#{r.subMasterCode} · {r.subMasterName}</div>
                          </td>
                          <td>{formatINR(r.hqPrice)}</td>
                          <td style={{ fontWeight: 700, color: r.shopPrice > r.hqPrice ? 'var(--bb-status-amber)' : 'inherit' }}>
                            {formatINR(r.shopPrice)}
                          </td>
                          <td style={{ fontWeight: 700 }}>{r.qtySold}</td>
                          <td style={{ fontWeight: 700, color: r.soldAboveHq ? 'var(--bb-status-amber)' : 'var(--bb-status-green)' }}>
                            {formatINR(r.avgSoldPrice)}
                            {r.soldAboveHq && (
                              <span className="bb-badge bb-badge-amber" style={{ marginLeft: 6, fontSize: 10 }}>
                                {r.shopCode} sold at {formatINR(r.maxSoldPrice)} vs HQ {formatINR(r.hqPrice)}
                              </span>
                            )}
                          </td>
                          <td style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                            {formatINR(r.minSoldPrice)} – {formatINR(r.maxSoldPrice)}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ── STOCK REPORT TAB (CR-01) ── */}
        {reportTab === 'stock' && (() => {
          const parsedFastMin = Math.max(0.001, Number(fastThresholdQty) || DEFAULT_STOCK_REPORT_THRESHOLDS.fastMinSoldQty);
          const stockFilters: StockReportFilters = {
            locationId: stockLocationId,
            search: stockSearch,
            category: stockCategory,
            dateFrom: periodBounds.from,
            dateTo: periodBounds.to,
            lotNo: stockLotFilter,
            minCost: stockMinCost.trim() !== '' ? Number(stockMinCost) : null,
            maxCost: stockMaxCost.trim() !== '' ? Number(stockMaxCost) : null,
            minPrice: stockMinPrice.trim() !== '' ? Number(stockMinPrice) : null,
            maxPrice: stockMaxPrice.trim() !== '' ? Number(stockMaxPrice) : null,
            movementStatus: stockVelocityFilter,
            thresholds: { fastMinSoldQty: parsedFastMin }
          };
          const stockReport = buildStockReportData(store, stockFilters, {
            canViewFinancialCosts,
            baseUnits: store.baseUnits
          });
          const stockCategories = Array.from(new Set(store.products.map(p => p.category).filter(Boolean))).sort();
          const unitSummaryText = stockReport.summary.stockByUnit.length > 0
            ? stockReport.summary.stockByUnit.map(x => `${roundStock3(x.qty)} ${x.unit}`).join(' · ')
            : '0';
          const statusBadgeClass = (status: string) => {
            if (status === 'Out of Stock') return 'bb-badge bb-badge-red';
            if (status === 'Low Stock') return 'bb-badge bb-badge-amber';
            if (status === 'Fast Moving') return 'bb-badge bb-badge-green';
            if (status === 'Slow Moving') return 'bb-badge bb-badge-blue';
            return 'bb-badge bb-badge-neutral';
          };

          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {/* Header + Export Excel (.xlsx) */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <strong style={{ fontSize: 15 }}>{isEnglish ? 'Unified Stock Report (HQ + Shops)' : 'ஒருங்கிணைந்த சரக்கு அறிக்கை'}</strong>
                  <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                    {isEnglish
                      ? `Period: ${periodBounds.from} to ${periodBounds.to} · Unit-safe stock reconciliation & Batch/Lot tracking`
                      : `காலம்: ${periodBounds.from} – ${periodBounds.to}`}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }} className="bb-no-print">
                  {!canViewFinancialCosts && (
                    <span className="bb-badge bb-badge-neutral" title="Purchase cost columns require financial permission">
                      <Lock size={11} /> Cost Columns Restricted
                    </span>
                  )}
                  <button
                    type="button"
                    className="bb-btn-primary"
                    onClick={() => exportStockReportXlsx(stockReport, stockFilters, { canViewFinancialCosts, companyName: store.company?.name })}
                  >
                    <Download size={14} /> {isEnglish ? 'Export Excel (.xlsx)' : 'Excel பதிவிறக்கம் (.xlsx)'}
                  </button>
                </div>
              </div>

              {/* Filters Grid */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border-soft)' }} className="bb-no-print">
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Location' : 'இடம்'}</label>
                  <select value={stockLocationId} onChange={e => setStockLocationId(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', marginTop: 3, fontSize: 12.5 }}>
                    <option value="all">{isEnglish ? 'All Locations (HQ + Shops)' : 'அனைத்தும் (HQ + கடைகள்)'}</option>
                    <option value="Central">{isEnglish ? 'HQ Warehouse' : 'தலைமை கிடங்கு'}</option>
                    {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Search Item / Code / Barcode' : 'தேடுக'}</label>
                  <input value={stockSearch} onChange={e => setStockSearch(e.target.value)} placeholder="Name, Tamil, Code..." style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', marginTop: 3, fontSize: 12.5 }} />
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                  <select value={stockCategory} onChange={e => setStockCategory(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', marginTop: 3, fontSize: 12.5 }}>
                    <option value="all">{isEnglish ? 'All Categories' : 'அனைத்தும்'}</option>
                    {stockCategories.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Lot / Batch No' : 'பேட்ச் எண்'}</label>
                  <input value={stockLotFilter} onChange={e => setStockLotFilter(e.target.value)} placeholder="e.g. LOT-01" style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', marginTop: 3, fontSize: 12.5 }} />
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Movement Status' : 'நகர்வு நிலை'}</label>
                  <select value={stockVelocityFilter} onChange={e => setStockVelocityFilter(e.target.value as StockVelocityFilter)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', marginTop: 3, fontSize: 12.5 }}>
                    <option value="all">{isEnglish ? 'All Statuses' : 'அனைத்தும்'}</option>
                    <option value="Fast Moving">Fast Moving</option>
                    <option value="Slow Moving">Slow Moving</option>
                    <option value="Non Moving">Non Moving</option>
                    <option value="Low Stock">Low Stock</option>
                    <option value="Out of Stock">Out of Stock</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Fast Min Sold Qty' : 'வேக விற்பனை அளவு'}</label>
                  <input type="number" min="0.1" step="1" value={fastThresholdQty} onChange={e => setFastThresholdQty(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', marginTop: 3, fontSize: 12.5 }} />
                </div>
                {canViewFinancialCosts && (
                  <div>
                    <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Purchase Cost (Min–Max ₹)' : 'அடக்க விலை (₹)'}</label>
                    <div style={{ display: 'flex', gap: 4, marginTop: 3 }}>
                      <input type="number" min="0" value={stockMinCost} onChange={e => setStockMinCost(e.target.value)} placeholder="Min" style={{ width: '50%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }} />
                      <input type="number" min="0" value={stockMaxCost} onChange={e => setStockMaxCost(e.target.value)} placeholder="Max" style={{ width: '50%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }} />
                    </div>
                  </div>
                )}
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Selling Price (Min–Max ₹)' : 'விற்பனை விலை (₹)'}</label>
                  <div style={{ display: 'flex', gap: 4, marginTop: 3 }}>
                    <input type="number" min="0" value={stockMinPrice} onChange={e => setStockMinPrice(e.target.value)} placeholder="Min" style={{ width: '50%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }} />
                    <input type="number" min="0" value={stockMaxPrice} onChange={e => setStockMaxPrice(e.target.value)} placeholder="Max" style={{ width: '50%', boxSizing: 'border-box', padding: 7, borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }} />
                  </div>
                </div>
              </div>

              {/* KPI Summary Cards */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: 10 }}>
                <div className="bb-kpi-tile bb-kpi-tile--stack">
                  <div className="bb-kpi-tile-label">{isEnglish ? 'Matching SKUs' : 'பொருட்கள்'}</div>
                  <div className="bb-kpi-tile-value">{stockReport.summary.totalSkus}</div>
                  <div className="bb-kpi-tile-sub">{unitSummaryText}</div>
                </div>
                {canViewFinancialCosts && (
                  <div className="bb-kpi-tile bb-kpi-tile--stack">
                    <div className="bb-kpi-tile-label">{isEnglish ? 'Stock Cost Value' : 'அடக்க மதிப்பு'}</div>
                    <div className="bb-kpi-tile-value" style={{ color: 'var(--bb-accent-link)' }}>{formatINR(stockReport.summary.totalCostValuation ?? 0)}</div>
                    <div className="bb-kpi-tile-sub">{isEnglish ? 'At base purchase cost' : 'கொள்முதல் விலையில்'}</div>
                  </div>
                )}
                <div className="bb-kpi-tile bb-kpi-tile--stack">
                  <div className="bb-kpi-tile-label">{isEnglish ? 'Selling Valuation' : 'விற்பனை மதிப்பு'}</div>
                  <div className="bb-kpi-tile-value" style={{ color: 'var(--bb-status-green)' }}>{formatINR(stockReport.summary.totalSellingValuation)}</div>
                  <div className="bb-kpi-tile-sub">{isEnglish ? 'At HQ retail rate' : 'சில்லறை விலையில்'}</div>
                </div>
                <div className="bb-kpi-tile bb-kpi-tile--stack">
                  <div className="bb-kpi-tile-label">{isEnglish ? 'Alerts & Velocity' : 'எச்சரிக்கை & வேகம்'}</div>
                  <div className="bb-kpi-tile-value" style={{ fontSize: 14 }}>
                    <span style={{ color: 'var(--bb-status-red)' }}>{stockReport.summary.outOfStockSkus} Out</span> ·{' '}
                    <span style={{ color: 'var(--bb-status-amber)' }}>{stockReport.summary.lowStockSkus} Low</span>
                  </div>
                  <div className="bb-kpi-tile-sub">
                    {stockReport.summary.fastMovingSkus} Fast · {stockReport.summary.slowMovingSkus} Slow · {stockReport.summary.nonMovingSkus} Non-Moving
                  </div>
                </div>
              </div>

              {/* 3 Stock Report Sub-Tabs */}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {[
                  { id: 'product', label: isEnglish ? `Product-Wise Stock (${stockReport.productRows.length})` : `பொருள் இருப்பு (${stockReport.productRows.length})` },
                  { id: 'movements', label: isEnglish ? `Date-Wise Movements (${stockReport.movementRows.length})` : `தேதி நகர்வுகள் (${stockReport.movementRows.length})` },
                  { id: 'lots', label: isEnglish ? `Lot / Batch Balances (${stockReport.lotRows.length})` : `பேட்ச் இருப்பு (${stockReport.lotRows.length})` }
                ].map(st => (
                  <button
                    key={st.id}
                    type="button"
                    className={stockSubView === st.id ? 'bb-btn-primary' : 'bb-btn-outline'}
                    style={{ fontSize: 12.5, padding: '6px 12px' }}
                    onClick={() => setStockSubView(st.id as typeof stockSubView)}
                  >
                    {st.label}
                  </button>
                ))}
              </div>

              {/* Sub-View 1: Product-Wise Stock */}
              {stockSubView === 'product' && (
                <div style={{ overflowX: 'auto' }}>
                  <table className="bb-table">
                    <thead>
                      <tr>
                        <th>Code</th>
                        <th>{isEnglish ? 'Product' : 'பொருள்'}</th>
                        <th>{isEnglish ? 'Opening' : 'ஆரம்பம்'}</th>
                        <th>{isEnglish ? 'Inward' : 'உள்வரவு'}</th>
                        <th>{isEnglish ? 'Transfers (In/Out)' : 'மாற்றம்'}</th>
                        <th>{isEnglish ? 'Sold' : 'விற்பனை'}</th>
                        <th>{isEnglish ? 'As-Of Close' : 'இறுதி'}</th>
                        <th>{isEnglish ? 'Current Stock' : 'தற்போது'}</th>
                        {canViewFinancialCosts && <th>{isEnglish ? 'Cost / Val' : 'அடக்கம்'}</th>}
                        <th>{isEnglish ? 'Rate / Sell Val' : 'விற்பனை மதிப்பு'}</th>
                        <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stockReport.productRows.map(r => (
                        <tr key={r.product.id}>
                          <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>#{r.product.code}</td>
                          <td>
                            <div style={{ fontWeight: 600 }}>{r.product.name}</div>
                            <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>
                              {r.product.category} · {r.lotsLabel}
                            </div>
                          </td>
                          <td>{r.openingStock} {r.product.unit}</td>
                          <td style={{ color: 'var(--bb-status-green)', fontWeight: 600 }}>+{r.inwardQty}</td>
                          <td style={{ fontSize: 12 }}>+{r.transferInQty} / -{r.transferOutQty}</td>
                          <td style={{ color: 'var(--bb-status-amber)', fontWeight: 600 }}>{r.soldQty}</td>
                          <td style={{ fontWeight: 600 }}>{r.stockAsOfDateTo} {r.product.unit}</td>
                          <td>
                            <strong>{r.currentStock} {r.product.unit}</strong>
                            {stockLocationId === 'all' && (
                              <div style={{ fontSize: 10.5, color: 'var(--bb-text-muted)' }}>
                                HQ: {r.hqStock} · Shops: {r.shopStock}
                              </div>
                            )}
                          </td>
                          {canViewFinancialCosts && (
                            <td>
                              <div>{formatINR(r.unitCost ?? 0)}</div>
                              <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{formatINR(r.costValuation ?? 0)}</div>
                            </td>
                          )}
                          <td>
                            <div>{formatINR(r.sellingPrice)}</div>
                            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--bb-status-green)' }}>{formatINR(r.sellingValuation)}</div>
                          </td>
                          <td>
                            <span className={statusBadgeClass(r.movementStatus)}>{r.movementStatus}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Sub-View 2: Date-Wise Stock Movements */}
              {stockSubView === 'movements' && (
                <div style={{ overflowX: 'auto' }}>
                  <table className="bb-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Product</th>
                        <th>Type</th>
                        <th>From → To</th>
                        <th>Qty</th>
                        <th>Lot / Batch</th>
                        <th>Ref / Note</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stockReport.movementRows.length === 0 ? (
                        <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--bb-text-muted)', padding: 18 }}>No stock movements match the selected filters.</td></tr>
                      ) : stockReport.movementRows.map(m => (
                        <tr key={m.id}>
                          <td>{m.date}</td>
                          <td>
                            <strong>#{m.productCode}</strong> · {m.productName}
                          </td>
                          <td><span className="bb-badge">{m.movementType}</span></td>
                          <td>{m.fromLocation} → <strong>{m.toLocation}</strong></td>
                          <td style={{ fontWeight: 700 }}>{m.qty} {m.unit}</td>
                          <td style={{ fontSize: 12, color: m.lotNo === 'Unattributed Legacy Stock' ? 'var(--bb-text-muted)' : 'var(--bb-accent-link)' }}>{m.lotNo}</td>
                          <td style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                            {m.referenceId && m.referenceId !== '—' && (
                              <strong style={{ color: 'var(--bb-accent-link)', marginRight: 6 }}>{m.referenceId}</strong>
                            )}
                            <span>{m.note || (m.referenceId && m.referenceId !== '—' ? m.movementType : '—')}</span>{' '}
                            <span>({m.actor})</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Sub-View 3: Lot / Batch-Wise Balance */}
              {stockSubView === 'lots' && (
                <div style={{ overflowX: 'auto' }}>
                  <table className="bb-table">
                    <thead>
                      <tr>
                        <th>Lot / Batch No</th>
                        <th>Product</th>
                        <th>Location</th>
                        <th>Qty</th>
                        {canViewFinancialCosts && <th>Unit Cost / Val</th>}
                        <th>Selling Val</th>
                        <th>Source / Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stockReport.lotRows.length === 0 ? (
                        <tr><td colSpan={canViewFinancialCosts ? 7 : 6} style={{ textAlign: 'center', color: 'var(--bb-text-muted)', padding: 18 }}>No lot or stock balances match the selected filters.</td></tr>
                      ) : stockReport.lotRows.map(l => (
                        <tr key={l.id}>
                          <td style={{ fontWeight: 700, color: l.isUnattributed ? 'var(--bb-text-muted)' : 'var(--bb-accent-link)' }}>
                            {l.batchNo}
                          </td>
                          <td><strong>#{l.productCode}</strong> · {l.productName}</td>
                          <td>{l.locationLabel} <span style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>({l.binCode})</span></td>
                          <td style={{ fontWeight: 700 }}>{l.qty} {l.unit}</td>
                          {canViewFinancialCosts && (
                            <td>{formatINR(l.unitCost ?? 0)} ({formatINR(l.costValuation ?? 0)})</td>
                          )}
                          <td style={{ color: 'var(--bb-status-green)', fontWeight: 600 }}>{formatINR(l.sellingValuation)}</td>
                          <td style={{ fontSize: 12 }}>{l.sourceGrnNo} · <span className="bb-badge">{l.status}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── CUSTOMERS TAB ── */}
        {reportTab === 'customers' && (
          <div>
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>{isEnglish ? 'Top 10 Customers by Revenue' : 'அதிகம் வாங்கிய 10 வாடிக்கையாளர்கள்'}</h3>
            <div style={{ overflowX: 'auto' }}>
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>{isEnglish ? 'Customer' : 'வாடிக்கையாளர்'}</th>
                    <th>{isEnglish ? 'Bills' : 'பில்கள்'}</th>
                    <th>{isEnglish ? 'Total Spent' : 'மொத்த தொகை'}</th>
                    <th>{isEnglish ? 'Avg Bill' : 'சராசரி பில்'}</th>
                    <th>{isEnglish ? 'Last Visit' : 'கடைசி வருகை'}</th>
                  </tr>
                </thead>
                <tbody>
                  {topCustomers.map(([name, stat], idx) => (
                    <tr key={name}>
                      <td style={{ fontWeight: 700, color: idx < 3 ? 'var(--bb-status-amber)' : 'inherit' }}>{idx + 1}</td>
                      <td style={{ fontWeight: 600 }}>{name}</td>
                      <td>{stat.bills}</td>
                      <td style={{ fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(stat.total)}</td>
                      <td>{formatINR(Math.round(stat.total / stat.bills))}</td>
                      <td style={{ color: 'var(--bb-text-muted)' }}>{stat.last}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginTop: 16 }}>
              {[
                { label: isEnglish ? 'Unique Customers' : 'மொத்த வாடிக்கையாளர்கள்', value: totalCustomers, color: 'var(--bb-status-purple)' },
                { label: isEnglish ? 'Total Credit (Udhar) Pending' : 'மொத்த நிலுவை கடன் (உதார்)', value: formatINR(creditPending), color: 'var(--bb-status-amber)' },
                { label: isEnglish ? 'Avg Spend / Customer' : 'சராசரி செலவு', value: totalCustomers > 0 ? formatINR(Math.round(netSales / totalCustomers)) : '₹0', color: 'var(--bb-status-green)' }
              ].map((s, i) => (
                <div key={i} className="bb-kpi-tile" style={{ borderLeft: `4px solid ${s.color}` }}>
                  <div style={{ fontSize: 11, color: 'var(--bb-text-muted)', fontWeight: 600, textTransform: 'uppercase', marginBottom: 4 }}>{s.label}</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: s.color }}>{s.value}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ── PAYMENTS TAB ── */}
        {reportTab === 'payments' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* Original Sales Revenue Attribution (REP-01) */}
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--bb-text-muted)', textTransform: 'uppercase', marginBottom: 8 }}>
                {isEnglish ? 'Original Sales Revenue Attribution' : 'அசல் விற்பனை வருவாய் பிரிவு'} · {formatINR(netSales)}
              </div>
              <div className="bb-payments-mode-grid">
                {[
                  { label: isEnglish ? 'Cash' : 'பணம்', value: cashCollected, color: 'var(--bb-status-green)', pct: netSales > 0 ? Math.round((cashCollected / netSales) * 100) : 0 },
                  { label: 'UPI', value: upiCollected, color: 'var(--bb-status-purple)', pct: netSales > 0 ? Math.round((upiCollected / netSales) * 100) : 0 },
                  { label: isEnglish ? 'Card' : 'கார்டு', value: cardCollected, color: 'var(--bb-status-teal)', pct: netSales > 0 ? Math.round((cardCollected / netSales) * 100) : 0 },
                  { label: isEnglish ? 'Credit Originated' : 'கடன் விற்பனை', value: creditOriginated, color: 'var(--bb-status-amber)', pct: netSales > 0 ? Math.round((creditOriginated / netSales) * 100) : 0 },
                  ...(unattributedPaid > 0
                    ? [{ label: isEnglish ? 'Unattributed Legacy' : 'பழைய பதிவு', value: unattributedPaid, color: 'var(--bb-text-muted)', pct: netSales > 0 ? Math.round((unattributedPaid / netSales) * 100) : 0 }]
                    : [])
                ].map((pm, i) => (
                  <div key={i} className="bb-kpi-tile bb-kpi-tile--stack" style={{ borderLeft: `4px solid ${pm.color}` }}>
                    <div className="bb-kpi-tile-label">{pm.label}</div>
                    <div className="bb-kpi-tile-value" style={{ color: pm.color }}>{formatINR(pm.value)}</div>
                    <div className="bb-progress-track">
                      <div className="bb-progress-fill" style={{ width: `${Math.min(100, Math.max(0, pm.pct))}%`, background: pm.color }} />
                    </div>
                    <div className="bb-kpi-tile-sub">{pm.pct}% {isEnglish ? 'of revenue' : 'வருவாயில்'}</div>
                  </div>
                ))}
              </div>
            </div>

            {/* Subsequent Credit (Udhar) Collections & Outstanding Receivables (kept separate from Sales Revenue) */}
            <div style={{ padding: '12px 14px', borderRadius: 10, border: '1px solid var(--bb-border-soft)', background: 'var(--bb-surface-soft)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
              <div>
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--bb-text-primary)' }}>
                  {isEnglish ? 'Subsequent Credit (Udhar) Collections (Not Double-Counted as Revenue)' : 'பின்னர் வசூலிக்கப்பட்ட கடன் (உதார்) தொகை'}
                </div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  Cash: <strong>{formatINR(udharCollections.cash)}</strong> · UPI: <strong>{formatINR(udharCollections.upi)}</strong> · Card: <strong>{formatINR(udharCollections.card)}</strong> · {isEnglish ? 'Total Collected' : 'மொத்த வசூல்'}: <strong>{formatINR(udharCollections.total)}</strong> ({udharCollections.count})
                </div>
                {(udharCollections.unscopedSkippedCount > 0 || unifiedSummary.unsettledCreditWithoutReceiptAmount > 0.01) && (
                  <div style={{ fontSize: 11, color: 'var(--bb-status-amber)', marginTop: 4 }}>
                    {udharCollections.unscopedSkippedCount > 0 && (
                      <span>{udharCollections.unscopedSkippedCount} legacy/unscoped receipt(s) excluded from branch filter · </span>
                    )}
                    {unifiedSummary.unsettledCreditWithoutReceiptAmount > 0.01 && (
                      <span>{formatINR(unifiedSummary.unsettledCreditWithoutReceiptAmount)} settled credit without linked receipt channel ({unifiedSummary.unsettledCreditWithoutReceiptBills.join(', ')})</span>
                    )}
                  </div>
                )}
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--bb-text-muted)', textTransform: 'uppercase' }}>
                  {isEnglish ? 'Outstanding Customer Receivables' : 'நிலுவை வாடிக்கையாளர் கடன்'}
                </div>
                <div style={{ fontSize: 16, fontWeight: 800, color: 'var(--bb-status-amber)' }}>{formatINR(outstandingReceivables)}</div>
              </div>
            </div>

            {/* Z-Report Day-End (REP-01 / REP-02) */}
            <div style={{ padding: '14px 16px', borderRadius: 10, border: '1px solid var(--bb-border-soft)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 700 }}>
                    {isEnglish ? 'Single-Day Z-Report' : 'ஒற்றை நாள் Z-அறிக்கை'} · {effectiveZReportDate}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                    {store.company?.name || 'Barakah Bepaar'} · {isEnglish ? 'Cash Drawer Reconciliation' : 'பணப் பெட்டி கணக்கு'}
                    {periodBounds.from !== periodBounds.to && (
                      <span style={{ marginLeft: 8, color: 'var(--bb-accent-link)' }}>
                        (Period Totals Above: {periodBounds.from} → {periodBounds.to})
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
                    <span>{isEnglish ? 'Z-Report Date:' : 'Z-அறிக்கை தேதி:'}</span>
                    <input
                      type="date"
                      value={effectiveZReportDate}
                      max={todayIso}
                      onChange={e => setZReportDate(e.target.value)}
                      style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--bb-border)', fontSize: 12 }}
                    />
                  </label>
                  <button className="bb-btn-outline" style={{ fontSize: 12 }}
                    onClick={() => { const text = encodeURIComponent(buildDailyClosingWhatsAppMessage(store)); const ph = (store.ownerWhatsapp || '').replace(/\D/g, ''); window.open(ph ? `https://wa.me/91${ph}?text=${text}` : `https://wa.me/?text=${text}`, '_blank'); }}>
                    <MessageCircle size={13} color="#16A34A" /> {isEnglish ? 'WhatsApp' : 'வாட்ஸ்அப்'}
                  </button>
                  <button className="bb-btn-primary" style={{ fontSize: 12 }} onClick={() => window.print()}>
                    <Printer size={13} /> {isEnglish ? 'Print Z-Report' : 'Z-அறிக்கை அச்சிடு'}
                  </button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 10 }}>
                {[
                  {
                    label: dayEndRec.openingBalanceStatus === 'confirmed'
                      ? (isEnglish ? `Opening Balance (${dayEndRec.openingBalanceDate})` : `தொடக்க இருப்பு`)
                      : (isEnglish ? 'Opening Balance (Missing)' : 'தொடக்க இருப்பு (இல்லை)'),
                    value: formatINR(dayEndRec.openingBalance),
                    color: dayEndRec.openingBalanceStatus === 'confirmed' ? 'var(--bb-accent-link)' : 'var(--bb-text-muted)'
                  },
                  { label: isEnglish ? `Z-Report Day Sales (${todayBillsCount} bills)` : `தின விற்பனை (${todayBillsCount})`, value: formatINR(todayTotalSales), color: 'var(--bb-accent-link)' },
                  { label: isEnglish ? 'Cash Sales In' : 'உள்வந்த ரொக்க விற்பனை', value: formatINR(todayCashIn), color: 'var(--bb-status-green)' },
                  { label: isEnglish ? 'Cash Credit (Udhar) Collected' : 'ரொக்க கடன் (உதார்) வசூல்', value: formatINR(dayEndRec.todayCashUdhaarCollections), color: 'var(--bb-status-green)' },
                  { label: isEnglish ? 'UPI + Card' : 'UPI + கார்டு', value: formatINR(todayUpiIn + todayCardIn), color: 'var(--bb-status-teal)' },
                  { label: isEnglish ? 'Credit Originated' : 'புதிய கடன்', value: formatINR(todayCreditOriginated), color: 'var(--bb-status-amber)' },
                  { label: isEnglish ? 'Cash Refunds' : 'திரும்பல் பணம்', value: formatINR(dayEndRec.todayCashRefunds), color: 'var(--bb-status-red)' },
                  { label: isEnglish ? 'Expenses Outflow' : 'செலவு', value: formatINR(todayExpensesTotal), color: 'var(--bb-status-red)' },
                  { label: isEnglish ? 'Net Expected Cash' : 'இருப்பு பணம்', value: formatINR(expectedNetCash), color: expectedNetCash < 0 ? 'var(--bb-status-red)' : 'var(--bb-status-green)' }
                ].map((s, i) => (
                  <div key={i} className="bb-kpi-tile bb-kpi-tile--stack">
                    <div className="bb-kpi-tile-label" style={{ marginBottom: 4 }}>{s.label}</div>
                    <div style={{ fontSize: 16, fontWeight: 800, color: s.color }}>{s.value}</div>
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 8, background: 'var(--bb-surface-soft)', fontSize: 12, display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <span>
                  <strong>{isEnglish ? 'Formula:' : 'சூத்திரம்:'}</strong>{' '}
                  Opening ({formatINR(dayEndRec.openingBalance)}) + Cash Sales ({formatINR(todayCashIn)}) + Cash Credit (Udhar) ({formatINR(dayEndRec.todayCashUdhaarCollections)}) - Refunds ({formatINR(dayEndRec.todayCashRefunds)}) - Expenses ({formatINR(todayExpensesTotal)}) + Paid-In ({formatINR(dayEndRec.todayPaidIn)}) - Paid-Out ({formatINR(dayEndRec.todayPaidOut)}) = <strong>{formatINR(expectedNetCash)}</strong>
                  {dayEndRec.unscopedLegacyCount > 0 ? ` · ${dayEndRec.unscopedLegacyCount} unscoped legacy tally excluded for branch view` : ''}
                </span>
                {latestTally && (
                  <span style={{ fontWeight: 800, color: 'var(--bb-accent-link)' }}>
                    {isEnglish ? `Counted (${latestTally.date}):` : 'எண்ணிக்கை:'} {formatINR(latestTally.closingNet)}
                  </span>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
   6. SETTINGS, USER ACCESS & DEMO TOOLS VIEW
   ============================================================================ */
export const AdminSettingsView: React.FC<{
  store: AdminStoreData;
  onUpdateStore: (next: AdminStoreData, options?: { explicitFullReplace?: boolean }) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => Promise<AdminDeltaResult>;
  onResetDemoData: () => void;
  onPreviewClassicPos: () => void;
  onNotify?: AdminNotifyFn;
  onConfirm?: AdminConfirmFn;
  isEnglish?: boolean;
  onToggleLanguage?: (isEnglish: boolean) => void;
}> = ({ store, onUpdateStore, onDeltaUpdate, onResetDemoData, onPreviewClassicPos, onNotify, onConfirm, isEnglish = true, onToggleLanguage }) => {
  const [users, setUsers] = useState<UserAccount[]>(() => loadUsers());
  const [newUser, setNewUser] = useState('');
  const [newPass, setNewPass] = useState('');
  const [newLevel, setNewLevel] = useState<'User' | 'Administrator'>('User');
  const [newRolePreset, setNewRolePreset] = useState<'cashier' | 'manager'>('cashier');
  const [newShopId, setNewShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [whatsappNo, setWhatsappNo] = useState(store.ownerWhatsapp || '');
  const [companyName, setCompanyName] = useState(store.company?.name || 'Barakah Bepaar Retail & Wholesale');
  const [companyAddr, setCompanyAddr] = useState(store.company?.address || '');
  const [companyGstin, setCompanyGstin] = useState(store.company?.gstin || '');
  const [companyPhone, setCompanyPhone] = useState(store.company?.phone || '');
  const [receiptFooter, setReceiptFooter] = useState(store.company?.receiptFooter || 'Thank you! Visit Again.');
  const [upiAccounts, setUpiAccounts] = useState<UpiAccountConfig[]>(() => getConfiguredUpiAccounts(store));
  const [rbacUser, setRbacUser] = useState<UserAccount | null>(null);
  const [rbacPerms, setRbacPerms] = useState<UserPermissions | null>(null);
  const [editingPassUser, setEditingPassUser] = useState<string | null>(null);
  const [editingPassVal, setEditingPassVal] = useState('');
  const [newShopName, setNewShopName] = useState('');
  const [newShopLocation, setNewShopLocation] = useState('');
  const [editingShopId, setEditingShopId] = useState<string | null>(null);
  const [editShopNameVal, setEditShopNameVal] = useState('');
  const restoreInputRef = React.useRef<HTMLInputElement | null>(null);
  const canAddMoreShops = store.shops.length < MAX_STANDARD_SHOPS;

  React.useEffect(() => {
    setWhatsappNo(store.ownerWhatsapp || '');
    setCompanyName(store.company?.name || 'Barakah Bepaar Retail & Wholesale');
    setCompanyAddr(store.company?.address || '');
    setCompanyGstin(store.company?.gstin || '');
    setCompanyPhone(store.company?.phone || '');
    setReceiptFooter(store.company?.receiptFooter || 'Thank you! Visit Again.');
    setUpiAccounts(getConfiguredUpiAccounts(store));
  }, [store.company, store.ownerWhatsapp]);

  const handleAddShopInSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canAddMoreShops || !newShopName.trim()) return;
    const seq = store.shops.length + 1;
    const shopId = `shop-${Date.now()}`;
    const cashierUsername = `SHOP${seq}`;
    const defaultCashierPass = `shop${seq}`;
    const shop: ShopProfile = {
      id: shopId,
      code: `SH${seq}`,
      name: newShopName.trim(),
      location: newShopLocation.trim() || 'Branch Location',
      phone: '98400 0000' + seq,
      gstin: '33AAACB1234F1Z' + seq,
      cashierUsername,
      status: 'Active',
      createdAt: localTodayStr(0)
    };
    const nextCostCenters = [
      ...(store.costCenters || []),
      {
        id: `cc-${shopId}`,
        code: `CC-${shop.code}`,
        name: `${shop.name} Branch Profit Center`,
        department: 'Retail Store (SD)' as const,
        shopId,
        profitCenterCode: `PC-${shop.code}`,
        budgetMonthly: 200000
      }
    ];
    const nextEwmBins = [
      ...(store.ewmBins || []),
      {
        id: `bin-${shopId}`,
        binCode: `${shop.code}-FLOOR-01`,
        zone: 'Picking Shelf' as const,
        locationId: shopId,
        capacityUnits: 1500,
        description: `${shop.name} Shop Floor Shelf`
      }
    ];
    const nextStore: AdminStoreData = {
      ...store,
      shops: [...store.shops, shop],
      costCenters: nextCostCenters,
      ewmBins: nextEwmBins
    };
    if (onDeltaUpdate) {
      await onDeltaUpdate(nextStore, 'upsert_shop', { shop });
      await onDeltaUpdate(nextStore, 'save_erp_state', {
        erpState: { costCenters: nextCostCenters, ewmBins: nextEwmBins }
      });
    } else {
      onUpdateStore(nextStore);
    }

    // Provision Shop Cashier account locally & in DB if authenticated
    const defaultPerms = createAllPermissions(true);
    savePermissionsForUser(cashierUsername, defaultPerms);
    if (!users.some(u => u.username.toUpperCase() === cashierUsername)) {
      const updatedUsers = [...users, { username: cashierUsername, password: defaultCashierPass, level: 'User' as const }];
      saveUsers(updatedUsers);
      setUsers(updatedUsers);
    }
    if (getApiToken() && navigator.onLine) {
      void createUserInApi({
        username: cashierUsername,
        password: defaultCashierPass,
        level: 'User',
        shopId
      })
        .then(res => {
          if (res.permissions) savePermissionsForUser(cashierUsername, res.permissions);
        })
        .catch(() => { /* offline / duplicate safe */ });
    }

    setNewShopName('');
    setNewShopLocation('');
    onNotify?.({
      type: 'success',
      title: 'New Branch & Cashier Provisioned',
      message: `${shop.code} — ${shop.name} added with Cashier "${cashierUsername}" (Password: ${defaultCashierPass}), Cost Center, and Floor Bin.`
    });
  };

  const handleRenameShopInSettings = (id: string) => {
    if (!editShopNameVal.trim()) return;
    const targetShop = store.shops.find(s => s.id === id);
    if (!targetShop) return;
    const updatedShop = { ...targetShop, name: editShopNameVal.trim() };
    const nextStore = {
      ...store,
      shops: store.shops.map(s => (s.id === id ? updatedShop : s))
    };
    if (onDeltaUpdate) {
      void onDeltaUpdate(nextStore, 'upsert_shop', { shop: updatedShop });
    } else {
      onUpdateStore(nextStore);
    }
    setEditingShopId(null);
  };

  useEffect(() => {
    if (!getApiToken()) return;
    let cancelled = false;
    fetchUsersFromApi()
      .then((res) => {
        if (cancelled) return;
        const mapped: UserAccount[] = res.users.map(u => ({
          username: u.username,
          password: '••••••',
          level: u.level
        }));
        setUsers(mapped);
        Object.entries(res.permissions || {}).forEach(([uname, perms]) => {
          savePermissionsForUser(uname, perms);
        });
      })
      .catch(() => {
        // Retain local list if API fetch temporarily fails
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRestoreJsonBackup = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '')) as AdminStoreData;
        if (!parsed || !Array.isArray(parsed.shops) || !Array.isArray(parsed.products) || !Array.isArray(parsed.bills)) {
          onNotify?.({ type: 'error', title: 'Invalid Backup File', message: 'Selected JSON is not a valid Barakah Bepaar backup.' });
          return;
        }
        const applyRestore = () => {
          const hydrated = hydrateAdminStoreDefaults(parsed);
          onUpdateStore(hydrated, { explicitFullReplace: true });
          onNotify?.({
            type: 'success',
            title: 'Backup Restored Successfully',
            message: `Loaded ${hydrated.shops.length} shop(s), ${hydrated.products.length} products, and ${hydrated.bills.length} bills.`
          });
        };
        if (onConfirm) {
          onConfirm({
            title: 'Restore Store From JSON Backup?',
            message: `Replace current data with snapshot "${file.name}" (${parsed.products.length} products, ${parsed.bills.length} bills)?`,
            confirmLabel: 'Restore Backup',
            danger: true,
            onConfirm: applyRestore
          });
        } else {
          applyRestore();
        }
      } catch {
        onNotify?.({ type: 'error', title: 'JSON Parse Failed', message: 'Could not read the selected backup file.' });
      }
    };
    reader.readAsText(file);
  };

  const handleAddShopLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const uname = newUser.trim().toUpperCase();
    const pass = newPass.trim();
    if (!uname || !pass) return;
    if (users.some(u => u.username.toUpperCase() === uname)) {
      onNotify?.({ type: 'error', title: 'Duplicate Username', message: `Account "${uname}" already exists.` });
      return;
    }

    const presetPerms: UserPermissions =
      newLevel === 'Administrator'
        ? createAllPermissions(true)
        : newRolePreset === 'manager'
          ? { ...SHOP_MANAGER_PRESET_PERMISSIONS }
          : { ...CASHIER_PRESET_PERMISSIONS };

    if (getApiToken()) {
      try {
        const res = await createUserInApi({
          username: uname,
          password: pass,
          level: newLevel,
          shopId: newLevel === 'User' ? newShopId : undefined
        });
        let effectivePerms = res.permissions;
        if (newLevel === 'User' && newRolePreset === 'manager') {
          effectivePerms = presetPerms;
          await saveUserPermissionsInApi(uname, presetPerms);
        }
        savePermissionsForUser(uname, effectivePerms);
        setUsers(prev => [...prev, { username: uname, password: '••••••', level: newLevel }]);
        setNewUser('');
        setNewPass('');
        onNotify?.({
          type: 'success',
          title: 'User Account Created',
          message: `${uname} created as ${newLevel === 'Administrator' ? 'Admin (Modern HQ)' : newRolePreset === 'manager' ? 'Shop Manager (Classic POS)' : 'Shop Cashier (Classic POS)'}.`
        });
      } catch (err) {
        onNotify?.({
          type: 'error',
          title: 'Create User Failed',
          message: err instanceof Error ? err.message : 'Unable to save user in database.'
        });
      }
      return;
    }

    const next = [...users, { username: uname, password: pass, level: newLevel }];
    saveUsers(next);
    savePermissionsForUser(uname, presetPerms);
    setUsers(next);
    setNewUser('');
    setNewPass('');
    onNotify?.({
      type: 'success',
      title: 'User Account Created',
      message: `${uname} created as ${newLevel === 'Administrator' ? 'Admin (Modern HQ)' : newRolePreset === 'manager' ? 'Shop Manager (Classic POS)' : 'Shop Cashier (Classic POS)'}.`
    });
  };

  const openRbacModal = (u: UserAccount) => {
    setRbacUser(u);
    setRbacPerms(getPermissionsForUser(u.username, u.level));
  };

  const handleSaveRbac = async () => {
    if (!rbacUser || !rbacPerms) return;
    savePermissionsForUser(rbacUser.username, rbacPerms);
    if (getApiToken()) {
      try {
        await saveUserPermissionsInApi(rbacUser.username, rbacPerms);
      } catch (err) {
        onNotify?.({
          type: 'error',
          title: 'RBAC Save Failed',
          message: err instanceof Error ? err.message : 'Failed to update database permissions.'
        });
        return;
      }
    }
    onNotify?.({
      type: 'success',
      title: 'RBAC Permissions Saved',
      message: `Updated module access matrix for ${rbacUser.username}.`
    });
    setRbacUser(null);
  };

  const handleDownloadJsonBackup = () => {
    const blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `barakah_backup_${localTodayStr(0)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify?.({ type: 'success', title: 'JSON Backup Downloaded', message: 'Full HQ & multi-shop snapshot exported.' });
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 18, alignItems: 'start' }}>
      {/* Shop Creation & Branch Management (Relocated from Shops tab) */}
      <div className="bb-card" style={{ gridColumn: '1 / -1' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
              {isEnglish ? 'Shop Management & Branches' : 'கடை நிர்வாகம் & கிளைகள்'}
            </h3>
            <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>
              {isEnglish ? 'Plan Limit:' : 'வரம்பு:'} <strong>{store.shops.length} / {MAX_STANDARD_SHOPS} {isEnglish ? 'Shops' : 'கடைகள்'}</strong> · {isEnglish ? 'Add or rename shops here' : 'புதிய கடைகளை இங்கே சேர்க்கலாம்'}
            </div>
          </div>
          <span className={`bb-badge ${canAddMoreShops ? 'bb-badge-green' : 'bb-badge-amber'}`}>
            {canAddMoreShops ? `${MAX_STANDARD_SHOPS - store.shops.length} ${isEnglish ? 'Shop Slots Available' : 'கடை இடங்கள் உள்ளன'}` : (isEnglish ? 'Standard 5-Shop Limit Reached' : '5 கடை வரம்பு நிரம்பியது')}
          </span>
        </div>

        <form onSubmit={handleAddShopInSettings} style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
          <input
            value={newShopName}
            onChange={e => setNewShopName(e.target.value)}
            placeholder={isEnglish ? 'New Shop Name (e.g. Barakah Branch 2)' : 'புதிய கடை பெயர்'}
            disabled={!canAddMoreShops}
            style={{ flex: 2, minWidth: 220, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          />
          <input
            value={newShopLocation}
            onChange={e => setNewShopLocation(e.target.value)}
            placeholder={isEnglish ? 'Area / Location' : 'பகுதி / இடம்'}
            disabled={!canAddMoreShops}
            style={{ flex: 1, minWidth: 160, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
          />
          <button type="submit" className="bb-btn-primary" disabled={!canAddMoreShops}>
            <Plus size={15} /> {isEnglish ? 'Add Shop' : 'கடை சேர்'}
          </button>
        </form>

        <div style={{ overflowX: 'auto' }}>
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Shop Name' : 'கடை பெயர்'}</th>
                <th>{isEnglish ? 'Location' : 'இடம்'}</th>
                <th>{isEnglish ? 'POS Login' : 'POS உள்நுழைவு'}</th>
                <th>{isEnglish ? 'Bills' : 'பில்கள்'}</th>
                <th>{isEnglish ? 'Sales Volume' : 'விற்பனை'}</th>
                <th>{isEnglish ? 'Action' : 'செயல்'}</th>
              </tr>
            </thead>
            <tbody>
              {store.shops.map(shop => {
                const shopBills = store.bills.filter(b => b.shopId === shop.id && b.status !== 'Cancelled');
                const salesVol = shopBills.reduce((s, b) => s + b.netAmount, 0);
                return (
                  <tr key={shop.id}>
                    <td style={{ fontWeight: 700 }}>{shop.code}</td>
                    <td>
                      {editingShopId === shop.id ? (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <input
                            value={editShopNameVal}
                            onChange={e => setEditShopNameVal(e.target.value)}
                            style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--bb-accent-link)', fontSize: 12.5 }}
                          />
                          <button className="bb-btn-primary" style={{ padding: '4px 10px' }} onClick={() => handleRenameShopInSettings(shop.id)}>
                            {isEnglish ? 'Save' : 'சேமி'}
                          </button>
                        </div>
                      ) : (
                        <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Store size={14} color="var(--bb-accent-link)" />
                          {shop.name}
                        </div>
                      )}
                    </td>
                    <td>{shop.location}</td>
                    <td><code style={{ background: 'var(--bb-surface-soft)', padding: '2px 7px', borderRadius: 4, fontSize: 12 }}>{shop.cashierUsername}</code></td>
                    <td>{shopBills.length}</td>
                    <td style={{ fontWeight: 700 }}>{formatINR(salesVol)}</td>
                    <td>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 9px', fontSize: 12 }}
                        onClick={() => {
                          setEditingShopId(shop.id);
                          setEditShopNameVal(shop.name);
                        }}
                      >
                        <Edit3 size={12} /> {isEnglish ? 'Rename' : 'மறுபெயர்'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Company Information & Receipt Header */}
      <div className="bb-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
          {isEnglish ? 'Company Information & GST Profile' : 'நிறுவன தகவல் & GST விவரம்'}
        </h3>
        <div>
          <label style={{ fontSize: 12, fontWeight: 600 }}>
            {isEnglish ? 'Company / Store Legal Name' : 'நிறுவனம் / கடையின் பெயர்'}
          </label>
          <input value={companyName} onChange={e => setCompanyName(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
        </div>
        <div>
          <label style={{ fontSize: 12, fontWeight: 600 }}>
            {isEnglish ? 'Address' : 'முகவரி'}
          </label>
          <input value={companyAddr} onChange={e => setCompanyAddr(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 10 }}>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>GSTIN</label>
            <input value={companyGstin} onChange={e => setCompanyGstin(e.target.value)} style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>
              {isEnglish ? 'Phone' : 'தொலைபேசி'}
            </label>
            <input value={companyPhone} onChange={e => setCompanyPhone(e.target.value)} style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
          </div>
        </div>
        <div>
          <label style={{ fontSize: 12, fontWeight: 600 }}>
            {isEnglish ? 'Thermal / A4 Receipt Footer Note' : 'ரசீது அடிக்குறிப்பு'}
          </label>
          <input value={receiptFooter} onChange={e => setReceiptFooter(e.target.value)} style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
        </div>
        <div style={{ padding: 10, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border-soft)', overflow: 'hidden' }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>
            {isEnglish ? 'POS Payment UPI Accounts (UPI 1 / 2 / 3 stands)' : 'POS UPI கணக்குகள் (UPI 1 / 2 / 3)'}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {upiAccounts.map((acc, idx) => (
              <div key={acc.id} style={{ display: 'grid', gridTemplateColumns: '52px minmax(0, 1fr) minmax(0, 1fr)', gap: 6, alignItems: 'center' }}>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--bb-accent-link)', whiteSpace: 'nowrap' }}>{acc.id.replace('_', ' ')}</span>
                <input
                  value={acc.label}
                  onChange={e => {
                    const next = [...upiAccounts];
                    next[idx] = { ...acc, label: e.target.value };
                    setUpiAccounts(next);
                  }}
                  placeholder={`Label (e.g. UPI ${idx + 1} GPay)`}
                  style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--bb-border)', fontSize: 12 }}
                />
                <input
                  value={acc.upiId || ''}
                  onChange={e => {
                    const next = [...upiAccounts];
                    next[idx] = { ...acc, upiId: e.target.value };
                    setUpiAccounts(next);
                  }}
                  placeholder="UPI ID (optional)"
                  style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--bb-border)', fontSize: 12 }}
                />
              </div>
            ))}
          </div>
        </div>
        <button
          className="bb-btn-primary"
          style={{ justifyContent: 'center', marginTop: 4 }}
          onClick={() => {
            const updatedCompany: CompanyProfile = {
              name: companyName,
              address: companyAddr,
              gstin: companyGstin,
              phone: companyPhone,
              receiptFooter: receiptFooter.trim() || 'Thank you! Visit Again.',
              upiAccounts
            };
            const nextStore = { ...store, company: updatedCompany };
            if (onDeltaUpdate) {
              void onDeltaUpdate(nextStore, 'save_company_profile', { company: updatedCompany });
            } else {
              onUpdateStore(nextStore);
            }
            onNotify?.({
              type: 'success',
              title: isEnglish ? 'Company & UPI Settings Saved' : 'நிறுவன & UPI விவரம் சேமிக்கப்பட்டது',
              message: isEnglish ? 'Updated GST header and POS UPI 1/2/3 payment labels.' : 'A4 ரசீது & POS UPI 1/2/3 கணக்குகள் புதுப்பிக்கப்பட்டன.'
            });
          }}
        >
          {isEnglish ? 'Save Company Details' : 'நிறுவன விவரங்களைச் சேமி'}
        </button>
      </div>

      {/* Language, WhatsApp & Backup Controls */}
      <div className="bb-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
          {isEnglish ? 'Language, WhatsApp & Demo Tools' : 'மொழி, வாட்ஸ்அப் & டெமோ கருவிகள்'}
        </h3>

        {/* Display Language Toggle (Syncs with Classic POS) */}
        <div style={{ padding: 10, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border-soft)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                <Globe size={14} />
                {isEnglish ? 'Interface Language (Admin & Shop POS)' : 'மென்பொருள் மொழி (நிர்வாகம் & POS)'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                {isEnglish ? 'Switch display language between English and Tamil' : 'ஆங்கிலம் மற்றும் தமிழ் மொழிகளுக்கு இடையே மாற்றவும்'}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={isEnglish ? 'bb-btn-primary' : 'bb-btn-outline'}
                style={{ padding: '5px 12px', fontSize: 12 }}
                onClick={() => {
                  onToggleLanguage?.(true);
                  onNotify?.({ type: 'info', title: 'Language: English', message: 'Switched interface language to English.' });
                }}
              >
                English
              </button>
              <button
                type="button"
                className={!isEnglish ? 'bb-btn-primary' : 'bb-btn-outline'}
                style={{ padding: '5px 12px', fontSize: 12 }}
                onClick={() => {
                  onToggleLanguage?.(false);
                  onNotify?.({ type: 'info', title: 'மொழி: தமிழ்', message: 'மென்பொருள் மொழி தமிழாக மாற்றப்பட்டது.' });
                }}
              >
                தமிழ் (Tamil)
              </button>
            </div>
          </div>
        </div>

        <div>
          <label style={{ fontSize: 12.5, fontWeight: 600 }}>
            {isEnglish ? 'Owner WhatsApp Number (for Daily Reports)' : 'உரிமையாளர் வாட்ஸ்அப் எண் (தினசரி அறிக்கைக்கு)'}
          </label>
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <input
              value={whatsappNo}
              onChange={e => setWhatsappNo(e.target.value)}
              placeholder={isEnglish ? '10-digit WhatsApp number' : '10-இலக்க வாட்ஸ்அப் எண்'}
              style={{ flex: 1, minWidth: 0, padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <button
              className="bb-btn-primary"
              onClick={() => {
                const nextStore = { ...store, ownerWhatsapp: whatsappNo };
                if (onDeltaUpdate) {
                  void onDeltaUpdate(nextStore, 'save_company_profile', { ownerWhatsapp: whatsappNo });
                } else {
                  onUpdateStore(nextStore);
                }
                onNotify?.({
                  type: 'success',
                  title: isEnglish ? 'Owner WhatsApp Saved' : 'உரிமையாளர் வாட்ஸ்அப் சேமிக்கப்பட்டது',
                  message: isEnglish ? `Daily closing reports linked to ${whatsappNo}.` : `தினசரி அறிக்கைகள் ${whatsappNo} உடன் இணைக்கப்பட்டன.`
                });
              }}
            >
              {isEnglish ? 'Save' : 'சேமி'}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 10, borderTop: '1px dashed var(--bb-border-soft)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <button className="bb-btn-outline" style={{ justifyContent: 'center', whiteSpace: 'nowrap' }} onClick={handleDownloadJsonBackup}>
              <Download size={14} /> {isEnglish ? 'Backup JSON' : 'JSON காப்பு'}
            </button>
            <button
              className="bb-btn-outline"
              style={{ justifyContent: 'center', whiteSpace: 'nowrap' }}
              onClick={() => restoreInputRef.current?.click()}
            >
              <Upload size={14} /> {isEnglish ? 'Restore JSON' : 'JSON மீட்டெடு'}
            </button>
            <input
              ref={restoreInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={handleRestoreJsonBackup}
            />
          </div>
          <button
            className="bb-btn-outline bb-btn-danger-outline"
            style={{ justifyContent: 'center' }}
            onClick={() => {
              if (onConfirm) {
                onConfirm({
                  title: isEnglish ? 'Factory Reset Store Data' : 'கடை தரவை மீட்டமை',
                  message: isEnglish
                    ? 'Restore all HQ Admin shops, inventory, Udhar bills, and master records back to initial seeded demo state?'
                    : 'அனைத்து கடைகள், சரக்கு, கடன் பில்கள் மற்றும் முதன்மைப் பதிவுகளை ஆரம்ப டெமோ நிலைக்கு மீட்டமைக்கவா?',
                  confirmLabel: isEnglish ? 'Reset Demo Data' : 'தரவை மீட்டமை',
                  danger: true,
                  onConfirm: () => {
                    onResetDemoData();
                    onNotify?.({
                      type: 'info',
                      title: isEnglish ? 'Demo Data Reset' : 'டெமோ தரவு மீட்டமைக்கப்பட்டது',
                      message: isEnglish ? 'Restored initial seeded Barakah Bepaar dataset.' : 'ஆரம்ப டெமோ தரவுத்தொகுப்பு மீட்டமைக்கப்பட்டது.'
                    });
                  }
                });
              } else {
                onResetDemoData();
              }
            }}
          >
            <RefreshCw size={15} /> {isEnglish ? 'Factory Reset Store Data' : 'கடை தரவை மீட்டமை'}
          </button>
          <button className="bb-btn-outline" style={{ justifyContent: 'center', fontSize: 12, color: 'var(--bb-text-muted)' }} onClick={onPreviewClassicPos}>
            <Monitor size={14} /> {isEnglish ? 'Switch to Shop Classic POS Terminal' : 'கடை கிளாசிக் POS திரையைத் திற'}
          </button>
        </div>

        <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', background: 'var(--bb-surface-soft)', padding: 10, borderRadius: 8 }}>
          <strong>{isEnglish ? 'Sync Mode:' : 'ஒத்திசைவு நிலை:'}</strong>{' '}
          {isEnglish
            ? <>All shops, billing, stock transfers, and staff biometrics sync automatically with Hostinger PHP/MySQL with offline queue protection.</>
            : <>அனைத்து கடைகள், பில்கள், சரக்கு மாற்றம் மற்றும் ஊழியர் வருகை ஆகியவை Hostinger PHP/MySQL உடன் தானாக ஒத்திசைக்கப்படுகின்றன.</>}
        </div>
      </div>

      {/* Shop Staff Logins + RBAC (Full Width Card so Configure & Actions never clip) */}
      <div className="bb-card" style={{ gridColumn: '1 / -1' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
              {isEnglish ? 'Shop & Admin Logins (RBAC)' : 'கடை & நிர்வாக உள்நுழைவுகள் (RBAC)'}
            </h3>
            <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>
              {isEnglish
                ? 'Admin accounts open Modern HQ UI · Shop accounts open Classic Vanigam POS UI · Click any password to edit'
                : 'நிர்வாக கணக்குகள் நவீன HQ திரையைத் திறக்கும் · கடை கணக்குகள் கிளாசிக் வணிகம் POS திரையைத் திறக்கும்'}
            </div>
          </div>

          <form onSubmit={handleAddShopLogin} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <input value={newUser} onChange={e => setNewUser(e.target.value)} placeholder={isEnglish ? 'Username (e.g. SHOP2)' : 'பயனர் பெயர் (எ.கா. SHOP2)'} style={{ width: 155, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }} />
            <input value={newPass} onChange={e => setNewPass(e.target.value)} placeholder={isEnglish ? 'Password' : 'கடவுச்சொல்'} style={{ width: 130, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }} />
            <select value={newLevel} onChange={e => setNewLevel(e.target.value as 'User' | 'Administrator')} style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}>
              <option value="User">{isEnglish ? 'Shop POS' : 'கடை POS'}</option>
              <option value="Administrator">{isEnglish ? 'HQ Admin' : 'HQ நிர்வாகம்'}</option>
            </select>
            {newLevel === 'User' && (
              <>
                <select value={newRolePreset} onChange={e => setNewRolePreset(e.target.value as 'cashier' | 'manager')} style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }} title="POS Role Preset">
                  <option value="cashier">{isEnglish ? 'Preset: Shop Cashier' : 'பாத்திரம்: காசாளர்'}</option>
                  <option value="manager">{isEnglish ? 'Preset: Shop Manager' : 'பாத்திரம்: கடை மேலாளர்'}</option>
                </select>
                <select value={newShopId} onChange={e => setNewShopId(e.target.value)} style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}>
                  {store.shops.map(s => (
                    <option key={s.id} value={s.id}>{s.code} - {s.name}</option>
                  ))}
                </select>
              </>
            )}
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {isEnglish ? 'Add User' : 'பயனர் சேர்'}
            </button>
          </form>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Username' : 'பயனர் பெயர்'}</th>
                <th>{isEnglish ? 'Password' : 'கடவுச்சொல்'}</th>
                <th>{isEnglish ? 'Role / UI' : 'பங்கு / திரை'}</th>
                <th style={{ textAlign: 'right' }}>{isEnglish ? 'Actions' : 'செயல்கள்'}</th>
              </tr>
            </thead>
            <tbody>
              {users.map(u => (
                <tr key={u.username}>
                  <td style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{u.username}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {editingPassUser === u.username ? (
                      <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                        <input
                          value={editingPassVal}
                          onChange={e => setEditingPassVal(e.target.value)}
                          style={{ width: 100, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--bb-border)', fontSize: 12 }}
                        />
                        <button
                          className="bb-btn-primary"
                          style={{ padding: '4px 10px', fontSize: 11.5 }}
                          onClick={async () => {
                            const nextPass = editingPassVal.trim();
                            if (!nextPass) return;
                            if (getApiToken()) {
                              try {
                                await updateUserPasswordInApi(u.username, nextPass);
                                setUsers(users.map(x => (x.username === u.username ? { ...x, password: '••••••' } : x)));
                                setEditingPassUser(null);
                                onNotify?.({
                                  type: 'success',
                                  title: isEnglish ? 'Password Updated' : 'கடவுச்சொல் புதுப்பிக்கப்பட்டது',
                                  message: isEnglish ? `Password changed for ${u.username}.` : `${u.username} கடவுச்சொல் மாற்றப்பட்டது.`
                                });
                              } catch (err) {
                                onNotify?.({
                                  type: 'error',
                                  title: isEnglish ? 'Update Failed' : 'புதுப்பிப்பு தோல்வி',
                                  message: err instanceof Error ? err.message : 'Unable to update password.'
                                });
                              }
                              return;
                            }
                            const next = users.map(x =>
                              x.username === u.username ? { ...x, password: nextPass } : x
                            );
                            saveUsers(next);
                            setUsers(next);
                            setEditingPassUser(null);
                            onNotify?.({
                              type: 'success',
                              title: isEnglish ? 'Password Updated' : 'கடவுச்சொல் புதுப்பிக்கப்பட்டது',
                              message: isEnglish ? `Password changed for ${u.username}.` : `${u.username} கடவுச்சொல் மாற்றப்பட்டது.`
                            });
                          }}
                        >
                          {isEnglish ? 'Save' : 'சேமி'}
                        </button>
                        <button
                          className="bb-btn-outline"
                          style={{ padding: '4px 8px', fontSize: 11.5 }}
                          onClick={() => setEditingPassUser(null)}
                        >
                          {isEnglish ? 'Cancel' : 'ரத்து'}
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <code style={{ background: 'var(--bb-surface-soft)', padding: '2px 8px', borderRadius: 5, fontSize: 12 }}>
                          {u.password}
                        </code>
                        <button
                          type="button"
                          className="bb-btn-outline"
                          style={{ padding: '2px 7px', fontSize: 11 }}
                          title={isEnglish ? 'Change Password' : 'கடவுச்சொல் மாற்று'}
                          onClick={() => {
                            setEditingPassUser(u.username);
                            setEditingPassVal(u.password === '••••••' ? '' : u.password);
                          }}
                        >
                          <Edit3 size={11} />
                        </button>
                      </div>
                    )}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span
                      className={u.level === 'Administrator' ? 'bb-status-badge-green' : undefined}
                      style={
                        u.level === 'Administrator'
                          ? undefined
                          : {
                            background: 'var(--bb-surface-soft)',
                            color: 'var(--bb-text-secondary)',
                            border: '1px solid var(--bb-border-soft)',
                            fontSize: 11.5,
                            fontWeight: 600,
                            padding: '3px 10px',
                            borderRadius: 999
                          }
                      }
                    >
                      {u.level === 'Administrator'
                        ? (isEnglish ? 'Admin (Modern HQ)' : 'நிர்வாகம் (நவீன HQ)')
                        : hasAnyShopManagerPermission(getPermissionsForUser(u.username, u.level))
                          ? (isEnglish ? 'Shop Manager (Classic POS)' : 'கடை மேலாளர் (கிளாசிக் POS)')
                          : (isEnglish ? 'Shop Cashier (Classic POS)' : 'கடை காசாளர் (கிளாசிக் POS)')}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'inline-flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end' }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '5px 12px', fontSize: 12, whiteSpace: 'nowrap' }}
                        onClick={() => openRbacModal(u)}
                      >
                        {isEnglish ? 'Configure' : 'அமை'}
                      </button>
                      {u.username !== 'ADMIN' && (
                        <button
                          className="bb-btn-outline bb-btn-danger-outline"
                          style={{ padding: '5px 9px', fontSize: 12 }}
                          title={isEnglish ? `Delete user ${u.username}` : `${u.username} பயனரை நீக்கு`}
                          onClick={() => {
                            const removeUser = async () => {
                              if (getApiToken()) {
                                try {
                                  await deleteUserInApi(u.username);
                                } catch (err) {
                                  onNotify?.({
                                    type: 'error',
                                    title: isEnglish ? 'Delete Failed' : 'நீக்கம் தோல்வி',
                                    message: err instanceof Error ? err.message : 'Unable to delete user.'
                                  });
                                  return;
                                }
                              }
                              const next = users.filter(x => x.username !== u.username);
                              if (!getApiToken()) saveUsers(next);
                              setUsers(next);
                              onNotify?.({
                                type: 'info',
                                title: isEnglish ? 'User Removed' : 'பயனர் நீக்கப்பட்டார்',
                                message: isEnglish ? `Login "${u.username}" deleted.` : `"${u.username}" உள்நுழைவு நீக்கப்பட்டது.`
                              });
                            };
                            if (onConfirm) {
                              onConfirm({
                                title: isEnglish ? `Delete Login "${u.username}"?` : `"${u.username}" உள்நுழைவை நீக்கவா?`,
                                message: isEnglish ? `Revoke POS / Admin access for "${u.username}"?` : `"${u.username}" க்கான POS / நிர்வாக அணுகலை ரத்து செய்யவா?`,
                                confirmLabel: isEnglish ? 'Delete User' : 'பயனரை நீக்கு',
                                danger: true,
                                onConfirm: removeUser
                              });
                            } else {
                              removeUser();
                            }
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* RBAC Permissions Matrix Modal */}
      {rbacUser && rbacPerms && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 90, padding: 16 }} onClick={() => setRbacUser(null)}>
          <div className="bb-card" style={{ width: 'min(600px, 95vw)', maxHeight: '88vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                  {isEnglish ? 'Role Permissions:' : 'பங்கு அனுமதிகள்:'} {rbacUser.username}
                </h3>
                <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  Active preset: <strong>{inferPosRolePreset(rbacPerms)}</strong> · Existing legacy accounts retain configured flags until explicitly updated.
                </div>
              </div>
              <button onClick={() => setRbacUser(null)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}><X size={18} /></button>
            </div>
            {rbacUser.level !== 'Administrator' && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12, padding: 8, borderRadius: 8, background: 'var(--bb-surface-soft)', alignItems: 'center' }}>
                <span style={{ fontSize: 11.5, fontWeight: 700 }}>{isEnglish ? 'Quick Presets:' : 'விரைவு பாத்திரம்:'}</span>
                <button
                  type="button"
                  className="bb-btn-outline"
                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                  onClick={() => setRbacPerms({ ...CASHIER_PRESET_PERMISSIONS })}
                >
                  {isEnglish ? 'Apply Cashier Preset' : 'காசாளர் அமைப்பு'}
                </button>
                <button
                  type="button"
                  className="bb-btn-outline"
                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                  onClick={() => setRbacPerms({ ...SHOP_MANAGER_PRESET_PERMISSIONS })}
                >
                  {isEnglish ? 'Apply Shop Manager Preset' : 'மேலாளர் அமைப்பு'}
                </button>
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 14 }}>
              {(Object.keys(rbacPerms) as (keyof UserPermissions)[]).map(key => {
                const isMgrFlag = ['viewShopStaff', 'manageShopShifts', 'viewShopSalary', 'manageShopExpenses', 'viewShopRent', 'viewShopProfit'].includes(String(key));
                return (
                <label
                  key={key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 12.5,
                    padding: '5px 8px',
                    borderRadius: 6,
                    background: isMgrFlag ? 'rgba(13, 148, 136, 0.08)' : 'var(--bb-surface-soft)',
                    border: isMgrFlag ? '1px solid rgba(13, 148, 136, 0.25)' : '1px solid transparent',
                    cursor: 'pointer'
                  }}
                >
                  <input
                    type="checkbox"
                    checked={rbacPerms[key]}
                    onChange={e => setRbacPerms({ ...rbacPerms, [key]: e.target.checked })}
                  />
                  <span>{key.replace(/([A-Z])/g, ' $1').replace(/^./, s => s.toUpperCase())}</span>
                </label>
                );
              })}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="bb-btn-outline" onClick={() => setRbacUser(null)}>
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
              <button className="bb-btn-primary" onClick={handleSaveRbac}>
                {isEnglish ? 'Save Permissions' : 'அனுமதிகளைச் சேமி'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
