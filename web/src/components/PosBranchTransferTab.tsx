import React, { useMemo, useRef, useState } from 'react';
import {
  dispatchShopTransferTicket,
  loadAdminStore,
  receiveShopTransferTicket,
  settleShopTransferCredit,
  ShopTransferRecord
} from '../lib/shopStore';
import { getCompatibleUnits, getUnitFactorToBase, roundStock3, validatePosSellingAndBaseQty } from '../lib/uom';
import { posAlert } from '../lib/posDialog';
import '../styles/classicTheme.css';

interface DraftTransferRow {
  rowKey: string;
  productId: string;
  code: string;
  productName: string;
  variantId?: string;
  variantLabel?: string;
  selectedUnit: string;
  factorToBase: number;
  qty: number;
  baseQty: number;
  baseUnit: string;
  unitRate: number;
  lineValue: number;
}

interface SelectableTransferOption {
  optionKey: string;
  productId: string;
  variantId?: string;
  variantLabel?: string;
  code: string;
  name: string;
  baseUnit: string;
  boxSize: number;
  baseUnitId?: string;
  defaultUnit: string;
  defaultFactor: number;
  defaultRate: number;
  shopStocks: Record<string, number>;
}

interface PosBranchTransferTabProps {
  shopId?: string;
  cashierUsername: string;
  isAdmin: boolean;
  isEnglishOnly: boolean;
  onTransferUpdated: () => void;
  onPrintSlip: (transfer: ShopTransferRecord) => void;
}

export const PosBranchTransferTab: React.FC<PosBranchTransferTabProps> = ({
  shopId,
  cashierUsername,
  isAdmin,
  isEnglishOnly,
  onTransferUpdated,
  onPrintSlip
}) => {
  const [storeTick, setStoreTick] = useState(0);
  const store = useMemo(() => loadAdminStore(), [storeTick]);
  const activeShops = useMemo(
    () => (store.shops || []).filter(s => s.status !== 'Inactive'),
    [store.shops]
  );

  const terminalShopId = shopId || activeShops[0]?.id || 'shop-1';
  const [selectedFromShopId, setSelectedFromShopId] = useState<string>(terminalShopId);
  const effectiveFromShopId = isAdmin ? selectedFromShopId : terminalShopId;

  const destinationShops = useMemo(
    () => activeShops.filter(s => s.id !== effectiveFromShopId),
    [activeShops, effectiveFromShopId]
  );
  const [selectedToShopId, setSelectedToShopId] = useState<string>(() => {
    const others = (store.shops || []).filter(s => s.status !== 'Inactive' && s.id !== terminalShopId);
    return others[0]?.id || '';
  });
  const effectiveToShopId = destinationShops.some(s => s.id === selectedToShopId)
    ? selectedToShopId
    : (destinationShops[0]?.id || '');

  const catalogOptions = useMemo<SelectableTransferOption[]>(() => {
    const opts: SelectableTransferOption[] = [];
    for (const p of store.products || []) {
      const variants = p.variants || [];
      if (variants.length > 0) {
        for (const v of variants) {
          if (v.archived) continue;
          const vUnit = v.label || v.unit || p.unit;
          const vFactor = Math.max(1e-6, Number(v.factorToBase || 1));
          const vRate = Number(v.branchRate || (p.branchRate ? p.branchRate * vFactor : 0) || (p.purchasePrice ? p.purchasePrice * vFactor : 0) || v.rate || 0);
          opts.push({
            optionKey: `${p.id}::${v.id}`,
            productId: p.id,
            variantId: v.id,
            variantLabel: vUnit,
            code: v.code || p.code,
            name: `${p.name} (${v.label})`,
            baseUnit: p.unit,
            boxSize: p.boxSize || 1,
            baseUnitId: p.baseUnitId,
            defaultUnit: vUnit,
            defaultFactor: vFactor,
            defaultRate: Number(vRate.toFixed(2)),
            shopStocks: p.shopStocks || {}
          });
        }
      } else {
        const dRate = Number(p.branchRate || p.purchasePrice || p.rate || 0);
        opts.push({
          optionKey: p.id,
          productId: p.id,
          code: p.code,
          name: p.name,
          baseUnit: p.unit,
          boxSize: p.boxSize || 1,
          baseUnitId: p.baseUnitId,
          defaultUnit: p.unit,
          defaultFactor: 1,
          defaultRate: Number(dRate.toFixed(2)),
          shopStocks: p.shopStocks || {}
        });
      }
    }
    return opts;
  }, [store.products]);

  const [itemSearch, setItemSearch] = useState('');
  const filteredOptions = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    if (!q) return catalogOptions;
    return catalogOptions.filter(o =>
      o.name.toLowerCase().includes(q) || o.code.toLowerCase().includes(q)
    );
  }, [catalogOptions, itemSearch]);

  const [selectedOptionKey, setSelectedOptionKey] = useState<string>('');
  const selectedOption = useMemo(
    () =>
      catalogOptions.find(o => o.optionKey === selectedOptionKey) ||
      filteredOptions[0] ||
      null,
    [catalogOptions, filteredOptions, selectedOptionKey]
  );

  const [selectedUnit, setSelectedUnit] = useState<string>('');
  const [entryQty, setEntryQty] = useState<string>('1');
  const [entryRate, setEntryRate] = useState<string>('');
  const [settlementStatus, setSettlementStatus] = useState<'Balance' | 'Paid'>('Balance');
  const [settlementMode, setSettlementMode] = useState<'BANK' | 'UPI' | 'CASH'>('BANK');
  const [reason, setReason] = useState<string>('');
  const [draftRows, setDraftRows] = useState<DraftTransferRow[]>([]);
  const [receiveQtyMap, setReceiveQtyMap] = useState<Record<string, Record<string, string>>>({});
  const [errorMsg, setErrorMsg] = useState<string>('');
  const dispatchLockRef = useRef(false);
  const receiveLockRef = useRef<Set<string>>(new Set());

  const activeUnit = selectedUnit || selectedOption?.defaultUnit || 'Nos';
  const activeFactor = useMemo(() => {
    if (!selectedOption) return 1;
    if (selectedOption.variantLabel && activeUnit.toLowerCase() === selectedOption.variantLabel.toLowerCase()) {
      return selectedOption.defaultFactor;
    }
    return getUnitFactorToBase(
      activeUnit,
      selectedOption.baseUnit,
      selectedOption.boxSize,
      store.baseUnits,
      selectedOption.baseUnitId
    );
  }, [selectedOption, activeUnit, store.baseUnits]);

  const activeRateNum = useMemo(() => {
    if (!selectedOption) return 0;
    if (entryRate.trim() !== '') return Math.max(0, parseFloat(entryRate) || 0);
    const ratio = activeFactor / Math.max(1e-6, selectedOption.defaultFactor);
    return Number((selectedOption.defaultRate * ratio).toFixed(2));
  }, [selectedOption, entryRate, activeFactor]);

  const sourceAvailBase = selectedOption ? roundStock3(selectedOption.shopStocks?.[effectiveFromShopId] ?? 0) : 0;
  const sourceAvailInUnit = selectedOption ? Number((sourceAvailBase / Math.max(1e-6, activeFactor)).toFixed(3)) : 0;

  const compatibleUnits = useMemo(() => {
    if (!selectedOption) return ['Nos'];
    const baseCompat = getCompatibleUnits(selectedOption.baseUnit, store.baseUnits, selectedOption.baseUnitId);
    if (selectedOption.variantLabel && !baseCompat.some(u => u.toLowerCase() === selectedOption.variantLabel!.toLowerCase())) {
      return [selectedOption.variantLabel, ...baseCompat];
    }
    return baseCompat;
  }, [selectedOption, store.baseUnits]);

  const handleSelectOption = (nextKey: string) => {
    setSelectedOptionKey(nextKey);
    const opt = catalogOptions.find(o => o.optionKey === nextKey);
    if (opt) {
      setSelectedUnit(opt.defaultUnit);
      setEntryRate(opt.defaultRate.toFixed(2));
    } else {
      setSelectedUnit('');
      setEntryRate('');
    }
    setErrorMsg('');
  };

  const handleUnitSelect = (newUnit: string) => {
    setSelectedUnit(newUnit);
    if (selectedOption) {
      const nextFactor =
        selectedOption.variantLabel && newUnit.toLowerCase() === selectedOption.variantLabel.toLowerCase()
          ? selectedOption.defaultFactor
          : getUnitFactorToBase(
              newUnit,
              selectedOption.baseUnit,
              selectedOption.boxSize,
              store.baseUnits,
              selectedOption.baseUnitId
            );
      const ratio = nextFactor / Math.max(1e-6, selectedOption.defaultFactor);
      setEntryRate((selectedOption.defaultRate * ratio).toFixed(2));
    }
    setErrorMsg('');
  };

  const buildDraftRowFromEntry = (): { row?: DraftTransferRow; error?: string } => {
    if (!selectedOption) {
      return { error: isEnglishOnly ? 'Select a product first.' : 'முதலில் ஒரு பொருளைத் தேர்ந்தெடுக்கவும்.' };
    }
    const q = parseFloat(entryQty);
    if (!Number.isFinite(q) || q <= 0) {
      return { error: isEnglishOnly ? 'Enter a valid quantity (> 0).' : 'சரியான அளவை உள்ளிடவும் (> 0).' };
    }
    const vCheck = validatePosSellingAndBaseQty(
      q,
      activeUnit,
      selectedOption.baseUnit,
      selectedOption.boxSize,
      selectedOption.variantLabel && activeUnit.toLowerCase() === selectedOption.variantLabel.toLowerCase()
        ? selectedOption.defaultFactor
        : undefined,
      store.baseUnits,
      selectedOption.baseUnitId
    );
    if (!vCheck.ok || vCheck.baseQty === undefined) {
      return { error: vCheck.error || 'Invalid transfer quantity.' };
    }
    const baseQty = vCheck.baseQty;
    const alreadyQueuedBase = draftRows
      .filter(r => r.productId === selectedOption.productId)
      .reduce((s, r) => s + r.baseQty, 0);
    if (roundStock3(alreadyQueuedBase + baseQty) > sourceAvailBase + 1e-6) {
      return {
        error: isEnglishOnly
          ? `Insufficient stock at branch (${sourceAvailBase} ${selectedOption.baseUnit} available).`
          : `கிளையில் இருப்பு போதாது (${sourceAvailBase} ${selectedOption.baseUnit} மட்டுமே உள்ளது).`
      };
    }
    const lineVal = Number((q * activeRateNum).toFixed(2));
    return {
      row: {
        rowKey: `${selectedOption.optionKey}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        productId: selectedOption.productId,
        code: selectedOption.code,
        productName: selectedOption.name,
        variantId: selectedOption.variantId,
        variantLabel: selectedOption.variantLabel,
        selectedUnit: activeUnit,
        factorToBase: roundStock3(baseQty / Math.max(1e-6, q)),
        qty: q,
        baseQty,
        baseUnit: selectedOption.baseUnit,
        unitRate: activeRateNum,
        lineValue: lineVal
      }
    };
  };

  const handleAddDraftRow = () => {
    setErrorMsg('');
    const res = buildDraftRowFromEntry();
    if (!res.row) {
      setErrorMsg(res.error || 'Unable to add item.');
      return;
    }
    setDraftRows(prev => [...prev, res.row!]);
    setEntryQty('1');
  };

  const totalDraftValue = useMemo(() => {
    if (draftRows.length > 0) {
      return Number(draftRows.reduce((s, r) => s + r.lineValue, 0).toFixed(2));
    }
    const q = Math.max(0, parseFloat(entryQty) || 0);
    return Number((q * activeRateNum).toFixed(2));
  }, [draftRows, entryQty, activeRateNum]);

  const handleSaveAndDispatch = async () => {
    if (dispatchLockRef.current) return;
    setErrorMsg('');
    if (!effectiveFromShopId || !effectiveToShopId) {
      setErrorMsg(isEnglishOnly ? 'Select a destination own branch.' : 'இலக்கு கிளையைத் தேர்ந்தெடுக்கவும்.');
      return;
    }

    let submitRows = draftRows;
    if (submitRows.length === 0) {
      const built = buildDraftRowFromEntry();
      if (!built.row) {
        setErrorMsg(built.error || 'Add at least one valid product row.');
        return;
      }
      submitRows = [built.row];
    }

    dispatchLockRef.current = true;
    try {
      const res = dispatchShopTransferTicket({
        fromShopId: effectiveFromShopId,
        toShopId: effectiveToShopId,
        items: submitRows.map(r => ({
          productId: r.productId,
          qty: r.qty,
          unitRate: r.unitRate,
          variantId: r.variantId,
          variantLabel: r.variantLabel,
          selectedUnit: r.selectedUnit,
          factorToBase: r.factorToBase
        })),
        reason: reason.trim() || undefined,
        dispatchedBy: cashierUsername,
        settlementStatus,
        settlementMode: settlementStatus === 'Paid' ? settlementMode : undefined
      });
      if (!res.ok) {
        setErrorMsg(res.error);
        return;
      }
      setDraftRows([]);
      setEntryQty('1');
      setReason('');
      setStoreTick(t => t + 1);
      onTransferUpdated();
      onPrintSlip(res.transfer);
    } finally {
      dispatchLockRef.current = false;
    }
  };

  const handleConfirmReceive = async (tr: ShopTransferRecord) => {
    if (receiveLockRef.current.has(tr.id)) return;
    if (!isAdmin && tr.toShopId !== terminalShopId) {
      await posAlert(
        isEnglishOnly
          ? `Only destination branch (${tr.toShopName}) can confirm receipt.`
          : `இலக்கு கிளை (${tr.toShopName}) மட்டுமே பெற முடியும்.`,
        { title: isEnglishOnly ? 'Branch Receipt Restricted' : 'அனுமதி இல்லை', tone: 'warning' }
      );
      return;
    }
    receiveLockRef.current.add(tr.id);
    try {
      const perTicketOverrides = receiveQtyMap[tr.id] || {};
      const receivedQuantities: Record<string, number> = {};
      for (const it of tr.items || []) {
        const raw = perTicketOverrides[it.productId];
        if (raw !== undefined && raw.trim() !== '') {
          const val = parseFloat(raw);
          if (!Number.isFinite(val) || val < 0 || val > it.qty) {
            await posAlert(`Invalid receive qty for ${it.productName}. Must be between 0 and ${it.qty}.`, {
              title: 'Invalid Receive Qty',
              tone: 'warning'
            });
            return;
          }
          receivedQuantities[it.productId] = val;
        }
      }
      const res = receiveShopTransferTicket({
        transferId: tr.id,
        receivedBy: cashierUsername,
        ...(Object.keys(receivedQuantities).length > 0 ? { receivedQuantities } : {})
      });
      if (!res.ok) {
        await posAlert(res.error, { title: 'Receive Error', tone: 'warning' });
        return;
      }
      setStoreTick(t => t + 1);
      onTransferUpdated();
    } finally {
      receiveLockRef.current.delete(tr.id);
    }
  };

  const handleSettleBalance = async (tr: ShopTransferRecord) => {
    const remaining = Math.max(0, Number(((tr.totalValue || 0) - (tr.paidAmount || 0)).toFixed(2)));
    if (remaining <= 0) return;
    const res = settleShopTransferCredit({
      transferId: tr.id,
      amount: remaining,
      mode: settlementMode,
      note: `Settled by ${cashierUsername}`
    });
    if (!res.ok) {
      await posAlert(res.error, { title: 'Settlement Error', tone: 'warning' });
      return;
    }
    setStoreTick(t => t + 1);
    onTransferUpdated();
  };

  const allTransfers = store.shopTransfers || [];
  const incomingDispatched = allTransfers.filter(
    t => t.status === 'Dispatched' && (isAdmin || t.toShopId === terminalShopId)
  );
  const relevantTransfers = isAdmin
    ? allTransfers
    : allTransfers.filter(t => t.fromShopId === terminalShopId || t.toShopId === terminalShopId);

  return (
    <div
      data-testid="pos-branch-transfer-tab"
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        background: '#ECE9D8',
        padding: '6px 8px',
        overflowY: 'auto',
        fontSize: 11.5
      }}
    >
      {/* Top Banner — Isolated Internal Transfer Notice & Quick Counts */}
      <div
        style={{
          background: '#EFF6FF',
          border: '1px solid #93C5FD',
          padding: '5px 10px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8
        }}
      >
        <div>
          <strong style={{ color: '#1E3A8A' }}>
            {isEnglishOnly
              ? 'Stock Transfer to Own Branches (CR-02-08)'
              : 'சொந்த கிளைகளுக்கு பங்கு மாற்றம்'}
          </strong>
          <span style={{ marginLeft: 8, color: '#334155', fontSize: 11 }}>
            {isEnglishOnly
              ? 'Internal branch movements & Paid/Balance settlement are isolated from POS Cash Drawer, Sales Revenue & Customer Udhaar.'
              : 'உள் கிளை பங்கு மாற்றம் மற்றும் செலுத்தல் வங்கி/கணக்கு POS ரொக்கம் மற்றும் விற்பனை வருவாயிலிருந்து தனித்தவை.'}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 10, fontSize: 11, fontWeight: 'bold' }}>
          <span style={{ color: incomingDispatched.length > 0 ? '#B45309' : '#475569' }}>
            {isEnglishOnly ? `Incoming To Receive: ${incomingDispatched.length}` : `வரவு காத்திருப்பு: ${incomingDispatched.length}`}
          </span>
          <span style={{ color: '#1E3A8A' }}>
            {isEnglishOnly ? `Records: ${relevantTransfers.length}` : `பதிவுகள்: ${relevantTransfers.length}`}
          </span>
        </div>
      </div>

      {/* Main Split Workspace: Left Dispatch Form | Right Incoming + History */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(360px, 1.05fr) minmax(380px, 1.25fr)', gap: 8, flex: 1, minHeight: 0 }}>
        {/* Dispatch Ticket Panel */}
        <fieldset
          style={{
            border: '1px solid #808080',
            background: '#F4F2E8',
            padding: '8px 10px',
            margin: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 8
          }}
        >
          <legend style={{ color: '#800000', fontWeight: 'bold', fontSize: 11.5 }}>
            {isEnglishOnly ? 'New Own-Branch Stock Transfer Dispatch' : 'புதிய கிளை பங்கு மாற்ற அனுப்புகை'}
          </legend>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                {isEnglishOnly ? 'Source Branch (From)' : 'அனுப்பும் கிளை'}
              </label>
              <select
                data-testid="transfer-from-shop"
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                disabled={!isAdmin}
                value={effectiveFromShopId}
                onChange={e => setSelectedFromShopId(e.target.value)}
              >
                {activeShops.map(s => (
                  <option key={s.id} value={s.id}>{s.code} — {s.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                {isEnglishOnly ? 'Destination Own Branch (To)' : 'பெறும் சொந்த கிளை'}
              </label>
              <select
                data-testid="transfer-to-shop"
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={effectiveToShopId}
                onChange={e => setSelectedToShopId(e.target.value)}
              >
                {destinationShops.length === 0 ? (
                  <option value="">No other active branch</option>
                ) : (
                  destinationShops.map(s => (
                    <option key={s.id} value={s.id}>{s.code} — {s.name}</option>
                  ))
                )}
              </select>
            </div>
          </div>

          {/* Product Search & Selector */}
          <div style={{ display: 'grid', gridTemplateColumns: '160px 1fr', gap: 6, alignItems: 'end' }}>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                {isEnglishOnly ? 'Filter Code / Name' : 'பொருள் தேடு'}
              </label>
              <input
                type="text"
                data-testid="transfer-product-search"
                className="win-input-classic"
                style={{ width: '100%' }}
                placeholder="Search item..."
                value={itemSearch}
                onChange={e => setItemSearch(e.target.value)}
              />
            </div>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
                <label style={{ fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>
                  {isEnglishOnly ? 'Product / Variant' : 'பொருள் / வகை'}
                </label>
                <span data-testid="transfer-avail-stock" style={{ fontSize: 11, fontWeight: 'bold', color: '#008000' }}>
                  Avail: {sourceAvailInUnit} {activeUnit} ({sourceAvailBase} {selectedOption?.baseUnit || ''})
                </span>
              </div>
              <select
                data-testid="transfer-product-select"
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={selectedOption?.optionKey || ''}
                onChange={e => handleSelectOption(e.target.value)}
              >
                {filteredOptions.map(opt => {
                  const st = roundStock3(opt.shopStocks?.[effectiveFromShopId] ?? 0);
                  return (
                    <option key={opt.optionKey} value={opt.optionKey}>
                      {opt.code} — {opt.name} [Stock: {st} {opt.baseUnit}]
                    </option>
                  );
                })}
              </select>
            </div>
          </div>

          {/* Quantity, Unit, Transfer Rate & Add Line */}
          <div style={{ display: 'grid', gridTemplateColumns: '85px 100px 105px 1fr auto', gap: 6, alignItems: 'end' }}>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                {isEnglishOnly ? 'Qty' : 'அளவு'}
              </label>
              <input
                type="number"
                step="any"
                min="0"
                data-testid="transfer-qty-input"
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={entryQty}
                onChange={e => { setEntryQty(e.target.value); setErrorMsg(''); }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                {isEnglishOnly ? 'Unit / Pack' : 'அலகு'}
              </label>
              <select
                data-testid="transfer-unit-select"
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={activeUnit}
                onChange={e => handleUnitSelect(e.target.value)}
              >
                {compatibleUnits.map(u => (
                  <option key={u} value={u}>{u}</option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                {isEnglishOnly ? 'Rate / Unit (₹)' : 'விலை (₹)'}
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                data-testid="transfer-rate-input"
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={entryRate}
                onChange={e => setEntryRate(e.target.value)}
                placeholder={activeRateNum.toFixed(2)}
              />
            </div>
            <div style={{ fontSize: 11, color: '#334155', paddingBottom: 3 }}>
              <div>Value: <strong style={{ color: '#0F172A' }}>₹{((parseFloat(entryQty) || 0) * activeRateNum).toFixed(2)}</strong></div>
              <div style={{ fontSize: 10 }}>
                Base Eq: {roundStock3((parseFloat(entryQty) || 0) * activeFactor)} {selectedOption?.baseUnit || ''}
              </div>
            </div>
            <button
              type="button"
              data-testid="transfer-add-line-btn"
              className="win-btn-classic"
              style={{ height: 24, padding: '0 10px', fontWeight: 'bold' }}
              onClick={handleAddDraftRow}
            >
              {isEnglishOnly ? '+ Add Line' : '+ வரி சேர்'}
            </button>
          </div>

          {/* Queued Multi-Item Draft Grid */}
          {draftRows.length > 0 && (
            <div style={{ background: '#FFFFFF', border: '1px solid #94A3B8', maxHeight: 130, overflowY: 'auto' }}>
              <table className="vanigam-grid" style={{ width: '100%', fontSize: 11 }}>
                <thead>
                  <tr>
                    <th>Item</th>
                    <th style={{ textAlign: 'right' }}>Qty</th>
                    <th style={{ textAlign: 'right' }}>Rate</th>
                    <th style={{ textAlign: 'right' }}>Value</th>
                    <th style={{ width: 44 }}></th>
                  </tr>
                </thead>
                <tbody>
                  {draftRows.map(r => (
                    <tr key={r.rowKey}>
                      <td>{r.code} {r.productName}</td>
                      <td style={{ textAlign: 'right' }}>{r.qty} {r.selectedUnit} ({r.baseQty} {r.baseUnit})</td>
                      <td style={{ textAlign: 'right' }}>₹{r.unitRate.toFixed(2)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>₹{r.lineValue.toFixed(2)}</td>
                      <td style={{ textAlign: 'center' }}>
                        <button
                          type="button"
                          className="win-btn-classic"
                          style={{ height: 18, padding: '0 5px', fontSize: 10 }}
                          onClick={() => setDraftRows(prev => prev.filter(x => x.rowKey !== r.rowKey))}
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Settlement Status (Paid / Balance) & Remarks */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, alignItems: 'end' }}>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 3 }}>
                {isEnglishOnly ? 'Internal Branch Settlement' : 'கிளை கணக்கு நிலை'}
              </label>
              <div style={{ display: 'flex', gap: 5 }}>
                <button
                  type="button"
                  data-testid="transfer-status-balance"
                  className="win-btn-classic"
                  onClick={() => setSettlementStatus('Balance')}
                  style={{
                    flex: 1,
                    height: 25,
                    fontWeight: 'bold',
                    background: settlementStatus === 'Balance' ? '#B45309' : '#ECE9D8',
                    color: settlementStatus === 'Balance' ? '#FFFFFF' : '#000000'
                  }}
                >
                  {isEnglishOnly ? 'Balance (Due)' : 'நிலுவை'}
                </button>
                <button
                  type="button"
                  data-testid="transfer-status-paid"
                  className="win-btn-classic"
                  onClick={() => setSettlementStatus('Paid')}
                  style={{
                    flex: 1,
                    height: 25,
                    fontWeight: 'bold',
                    background: settlementStatus === 'Paid' ? '#15803D' : '#ECE9D8',
                    color: settlementStatus === 'Paid' ? '#FFFFFF' : '#000000'
                  }}
                >
                  {isEnglishOnly ? 'Paid' : 'செலுத்தியது'}
                </button>
                {settlementStatus === 'Paid' && (
                  <select
                    data-testid="transfer-settlement-mode"
                    className="win-input-classic"
                    style={{ width: 74, height: 25, fontWeight: 'bold' }}
                    value={settlementMode}
                    onChange={e => setSettlementMode(e.target.value as 'BANK' | 'UPI' | 'CASH')}
                  >
                    <option value="BANK">BANK</option>
                    <option value="UPI">UPI</option>
                    <option value="CASH">CASH</option>
                  </select>
                )}
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080', marginBottom: 3 }}>
                {isEnglishOnly ? 'Transfer Note / Reference' : 'குறிப்பு'}
              </label>
              <input
                type="text"
                data-testid="transfer-reason-input"
                className="win-input-classic"
                style={{ width: '100%' }}
                placeholder={isEnglishOnly ? 'e.g. Branch stock replenishment' : 'கிளை இருப்பு மாற்றம்'}
                value={reason}
                onChange={e => setReason(e.target.value)}
              />
            </div>
          </div>

          {errorMsg && (
            <div
              data-testid="transfer-error-banner"
              style={{
                background: '#FEE2E2',
                border: '1px solid #DC2626',
                color: '#991B1B',
                padding: '5px 8px',
                fontWeight: 'bold',
                fontSize: 11
              }}
            >
              {errorMsg}
            </div>
          )}

          {/* Save & Dispatch Action Row */}
          <div
            style={{
              marginTop: 'auto',
              paddingTop: 6,
              borderTop: '1px solid #CBD5E1',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8
            }}
          >
            <div>
              <span style={{ fontSize: 11, color: '#475569' }}>
                {isEnglishOnly ? 'Transfer Valuation:' : 'மொத்த மதிப்பு:'}{' '}
              </span>
              <strong style={{ fontSize: 14, color: '#000080' }}>₹{totalDraftValue.toFixed(2)}</strong>
            </div>
            <button
              type="button"
              data-testid="transfer-save-dispatch-btn"
              className="win-btn-classic"
              style={{
                height: 28,
                padding: '0 16px',
                fontWeight: 'bold',
                background: '#000080',
                color: '#FFFFFF',
                border: '1px solid #000050'
              }}
              onClick={() => void handleSaveAndDispatch()}
            >
              {isEnglishOnly ? 'Save & Print Transfer Slip' : 'சேமி & மாற்ற ரசீது'}
            </button>
          </div>
        </fieldset>

        {/* Right Side: Incoming Receipts + History */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0 }}>
          {/* Pending Incoming Dispatched Transfers */}
          <fieldset
            style={{
              border: '1px solid #808080',
              background: '#FFFBEB',
              padding: '6px 8px',
              margin: 0
            }}
          >
            <legend style={{ color: '#92400E', fontWeight: 'bold', fontSize: 11.5 }}>
              {isEnglishOnly
                ? `Incoming Dispatched Transfers (${incomingDispatched.length})`
                : `பெற வேண்டிய கிளை பங்குகள் (${incomingDispatched.length})`}
            </legend>
            {incomingDispatched.length === 0 ? (
              <div style={{ fontSize: 11, color: '#64748B', padding: '4px 2px' }}>
                {isEnglishOnly
                  ? 'No in-transit stock transfers waiting to be received.'
                  : 'வரவேண்டிய பங்கு மாற்றங்கள் இல்லை.'}
              </div>
            ) : (
              <div style={{ maxHeight: 155, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 5 }}>
                {incomingDispatched.map(tr => {
                  const totalVal = Number(tr.totalValue || 0);
                  const bal = Math.max(0, Number((totalVal - (tr.paidAmount || 0)).toFixed(2)));
                  return (
                    <div
                      key={tr.id}
                      data-testid={`incoming-transfer-${tr.transferNo}`}
                      style={{
                        background: '#FFFFFF',
                        border: '1px solid #FCD34D',
                        padding: '5px 8px',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap'
                      }}
                    >
                      <div style={{ fontSize: 11 }}>
                        <div style={{ fontWeight: 'bold', color: '#0F172A' }}>
                          {tr.transferNo} · {tr.fromShopName} → {tr.toShopName}
                        </div>
                        <div style={{ color: '#334155' }}>
                          {tr.productName} · <strong>{tr.qty} {tr.unitLabel}</strong> · ₹{totalVal.toFixed(2)}{' '}
                          ({bal > 0 ? 'Balance' : 'Paid'})
                        </div>
                        {(tr.items || []).length === 1 && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
                            <span style={{ fontSize: 10, color: '#475569' }}>Recv Qty:</span>
                            <input
                              type="number"
                              step="any"
                              min="0"
                              max={tr.items![0].qty}
                              className="win-input-classic"
                              style={{ width: 65, height: 18, fontSize: 10.5 }}
                              placeholder={String(tr.items![0].qty)}
                              value={receiveQtyMap[tr.id]?.[tr.items![0].productId] ?? ''}
                              onChange={e => {
                                const val = e.target.value;
                                setReceiveQtyMap(prev => ({
                                  ...prev,
                                  [tr.id]: { ...(prev[tr.id] || {}), [tr.items![0].productId]: val }
                                }));
                              }}
                            />
                            <span style={{ fontSize: 10, color: '#475569' }}>/ {tr.items![0].qty} {tr.items![0].unitLabel}</span>
                          </div>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <button
                          type="button"
                          data-testid={`receive-transfer-${tr.transferNo}`}
                          className="win-btn-classic"
                          style={{
                            height: 24,
                            padding: '0 10px',
                            fontWeight: 'bold',
                            background: '#15803D',
                            color: '#FFFFFF',
                            border: '1px solid #14532D'
                          }}
                          onClick={() => void handleConfirmReceive(tr)}
                        >
                          {isEnglishOnly ? 'Confirm Receive' : 'பெற்றதை உறுதி'}
                        </button>
                        <button
                          type="button"
                          className="win-btn-classic"
                          style={{ height: 24, padding: '0 8px', fontWeight: 'bold' }}
                          onClick={() => onPrintSlip(tr)}
                        >
                          {isEnglishOnly ? 'Slip' : 'ரசீது'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </fieldset>

          {/* Transfer History & Slips Table */}
          <fieldset
            style={{
              border: '1px solid #808080',
              background: '#FFFFFF',
              padding: '6px 8px',
              margin: 0,
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              minHeight: 150
            }}
          >
            <legend style={{ color: '#000080', fontWeight: 'bold', fontSize: 11.5 }}>
              {isEnglishOnly ? 'Branch Transfer Ledger & Slips' : 'கிளை மாற்ற பதிவுகள் & ரசீதுகள்'}
            </legend>
            <div style={{ flex: 1, overflowY: 'auto' }}>
              <table className="vanigam-grid" data-testid="transfer-history-table" style={{ width: '100%', fontSize: 11 }}>
                <thead>
                  <tr>
                    <th>No / Date</th>
                    <th>Route</th>
                    <th>Items & Qty</th>
                    <th style={{ textAlign: 'right' }}>Value</th>
                    <th>Status / Settle</th>
                    <th style={{ textAlign: 'center' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {relevantTransfers.length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ textAlign: 'center', color: '#64748B', padding: 12 }}>
                        {isEnglishOnly ? 'No branch transfers recorded yet.' : 'கிளை மாற்ற பதிவுகள் இல்லை.'}
                      </td>
                    </tr>
                  ) : (
                    relevantTransfers.map(tr => {
                      const totalVal = Number(tr.totalValue || 0);
                      const bal = Math.max(0, Number((totalVal - (tr.paidAmount || 0)).toFixed(2)));
                      const isSettled = tr.creditStatus === 'Settled' || bal <= 0;
                      return (
                        <tr key={tr.id} data-testid={`transfer-row-${tr.transferNo}`}>
                          <td>
                            <div style={{ fontWeight: 'bold' }}>{tr.transferNo}</div>
                            <div style={{ fontSize: 10, color: '#64748B' }}>{tr.date}</div>
                          </td>
                          <td>
                            <div>{tr.fromShopName}</div>
                            <div style={{ fontSize: 10, color: '#1E3A8A' }}>→ {tr.toShopName}</div>
                          </td>
                          <td>
                            <div>{tr.productName}</div>
                            <div style={{ fontSize: 10, color: '#475569' }}>{tr.qty} {tr.unitLabel}</div>
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: 'bold' }}>₹{totalVal.toFixed(2)}</td>
                          <td>
                            <div style={{ fontWeight: 'bold', color: tr.status === 'Received' ? '#15803D' : '#B45309' }}>
                              {tr.status}
                            </div>
                            <div style={{ fontSize: 10, color: isSettled ? '#15803D' : '#B91C1C' }}>
                              {isSettled ? 'Paid' : `Bal: ₹${bal.toFixed(2)}`}
                            </div>
                          </td>
                          <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                            <button
                              type="button"
                              data-testid={`print-slip-${tr.transferNo}`}
                              className="win-btn-classic"
                              style={{ height: 21, padding: '0 7px', fontSize: 10.5, fontWeight: 'bold', marginRight: 4 }}
                              onClick={() => onPrintSlip(tr)}
                            >
                              {isEnglishOnly ? 'Transfer Slip' : 'ரசீது'}
                            </button>
                            {!isSettled && (
                              <button
                                type="button"
                                data-testid={`settle-transfer-${tr.transferNo}`}
                                className="win-btn-classic"
                                style={{ height: 21, padding: '0 6px', fontSize: 10.5, background: '#DCFCE7', color: '#14532D' }}
                                onClick={() => void handleSettleBalance(tr)}
                              >
                                {isEnglishOnly ? 'Mark Paid' : 'செலுத்து'}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </fieldset>
        </div>
      </div>
    </div>
  );
};
