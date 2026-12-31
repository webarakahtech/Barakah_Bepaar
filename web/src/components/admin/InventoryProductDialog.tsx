import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Layers, PackageCheck, X, ExternalLink, AlertCircle, Info } from 'lucide-react';
import { AdminProduct, AdminStoreData, formatINR, getDefaultCountUnitName, localTodayStr } from '../../lib/shopStore';
import { formatPackAndPiecesBreakdown } from '../../lib/masterHelpers';
import {
  ALL_SHOPS_TARGET,
  AllocationInputMode,
  applyAllocationPlanToStore,
  computeAllocationPlan,
  isDecimalUnit,
  supportsPackMode
} from '../../lib/hqAllocation';
import { getUomFamily, isPackContainerUnit, resolveDefaultPackContentUnit, roundStock3, toMilliUnits } from '../../lib/uom';
import { applyUnifiedTransferToStore, computeUnifiedTransferPlan } from '../../lib/cr01Workflow';
import { AdminDeltaAction } from '../../lib/apiClient';
import { AdminDeltaResult, AdminNotifyFn, DispatchSlipData } from './AdminNotifications';

export interface InventoryProductDialogProps {
  store: AdminStoreData;
  product: AdminProduct;
  onClose: () => void;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (
    next: AdminStoreData,
    action: AdminDeltaAction,
    data: Record<string, unknown>
  ) => void | Promise<AdminDeltaResult>;
  onNotify?: AdminNotifyFn;
  onOpenDispatchSlip?: (slip: DispatchSlipData) => void;
  onOpenMasters?: () => void;
  triggerElement?: HTMLElement | null;
  isEnglish?: boolean;
}

const FOCUSABLE_IN_DIALOG_SELECTOR = [
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'a[href]',
  '[tabindex]:not([tabindex="-1"]):not(:disabled)'
].join(',');

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_IN_DIALOG_SELECTOR));
  return candidates.filter(el => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return true;
  });
}

export const InventoryProductDialog: React.FC<InventoryProductDialogProps> = ({
  store,
  product,
  onClose,
  onUpdateStore,
  onDeltaUpdate,
  onNotify,
  onOpenDispatchSlip,
  onOpenMasters,
  triggerElement,
  isEnglish = true
}) => {
  const activeShops = useMemo(() => {
    return store.shops.filter(s => String(s.status || '').trim().toLowerCase() === 'active');
  }, [store.shops]);

  const packAvailable = supportsPackMode(product, store.baseUnits);
  const isNativePackUnit = isPackContainerUnit(product.unit, store.baseUnits, product.baseUnitId);
  const packContentLabel = resolveDefaultPackContentUnit(
    product.unit,
    product.packContentUnit,
    store.baseUnits,
    product.baseUnitId
  );
  const baseFam = getUomFamily(product.unit, store.baseUnits, product.baseUnitId, product.unit);
  const packUnitLabel = isNativePackUnit
    ? product.unit
    : baseFam === 'weight'
      ? 'Bag'
      : baseFam === 'volume'
        ? 'Can'
        : 'Box';
  const packConversionText = useMemo(() => {
    if (product.boxSize <= 1) {
      return `${isEnglish ? 'Base Unit:' : 'அடிப்படை அலகு:'} ${product.unit}`;
    }
    if (isNativePackUnit) {
      return isEnglish
        ? `1 ${product.unit} = ${product.boxSize} ${packContentLabel}`
        : `1 ${product.unit} = ${product.boxSize} ${packContentLabel}`;
    }
    const labelEn = packUnitLabel;
    const labelTa = baseFam === 'weight' ? 'பை' : baseFam === 'volume' ? 'கேன்' : 'பெட்டி';
    return isEnglish ? `1 ${labelEn} = ${product.boxSize} ${product.unit}` : `1 ${labelTa} = ${product.boxSize} ${product.unit}`;
  }, [product.boxSize, product.unit, isNativePackUnit, packContentLabel, packUnitLabel, baseFam, isEnglish]);

  const [activeTab, setActiveTab] = useState<'send' | 'details'>('send');
  const [fromLocation, setFromLocation] = useState<'Central' | string>('Central');
  const [targetShopId, setTargetShopId] = useState<string>(activeShops[0]?.id || 'shop-1');
  const [selectedLotNo, setSelectedLotNo] = useState<string>('');
  const [inputMode, setInputMode] = useState<AllocationInputMode>(packAvailable ? 'PACK' : 'BASE');
  const [qtyInput, setQtyInput] = useState<string>('1');
  const [noteInput, setNoteInput] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitLockRef = useRef(false);
  const wasSubmittingRef = useRef(false);
  const skipRestoreOnUnmountRef = useRef(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const capturedTriggerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Keep focus inside the dialog cleanly when async submission completes and inputs re-enable
  useEffect(() => {
    if (isSubmitting) {
      wasSubmittingRef.current = true;
      return;
    }
    if (!wasSubmittingRef.current) return;
    wasSubmittingRef.current = false;
    const qtyEl = document.getElementById('inv-alloc-qty') as HTMLInputElement | null;
    if (qtyEl && !qtyEl.disabled && dialogRef.current?.contains(qtyEl)) {
      qtyEl.focus({ preventScroll: true });
    } else if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      closeBtnRef.current?.focus({ preventScroll: true });
    }
  }, [isSubmitting]);

  // Capture triggering control synchronously on first render
  if (capturedTriggerRef.current === null && typeof document !== 'undefined') {
    capturedTriggerRef.current =
      triggerElement ||
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }

  // Guard pack/base toggle if a background poll changes product unit or boxSize while mounted
  useEffect(() => {
    if (!packAvailable && inputMode === 'PACK') {
      setInputMode('BASE');
    }
  }, [packAvailable, inputMode]);

  // Keep targetShopId pointed at a valid distinct destination when shops or fromLocation change
  useEffect(() => {
    if (fromLocation === 'Central') {
      if (targetShopId === ALL_SHOPS_TARGET) {
        if (activeShops.length === 1) {
          setTargetShopId(activeShops[0].id);
        }
        return;
      }
      const stillActive = activeShops.some(s => s.id === targetShopId && targetShopId !== 'Central');
      if (!stillActive && activeShops[0]) {
        setTargetShopId(activeShops[0].id);
      }
      return;
    }
    if (targetShopId === ALL_SHOPS_TARGET || targetShopId === fromLocation) {
      const alt = activeShops.find(s => s.id !== fromLocation)?.id || 'Central';
      setTargetShopId(alt);
    }
  }, [activeShops, targetShopId, fromLocation]);

  // Accessible modal containment: initial focus, Tab/Shift+Tab trap, Escape handling, background inert, focus restoration
  useEffect(() => {
    const adminRoot = document.querySelector<HTMLElement>('.bb-admin-root');
    const bgRegions: Array<{
      el: HTMLElement;
      hadInert: boolean;
      prevAriaHidden: string | null;
    }> = [];

    if (adminRoot) {
      for (const selector of ['aside.bb-sidebar', 'div.bb-main-area']) {
        const region = adminRoot.querySelector<HTMLElement>(selector);
        if (region && !region.contains(dialogRef.current)) {
          bgRegions.push({
            el: region,
            hadInert: region.hasAttribute('inert'),
            prevAriaHidden: region.getAttribute('aria-hidden')
          });
          region.setAttribute('inert', '');
          region.setAttribute('aria-hidden', 'true');
        }
      }
    }

    // Move focus immediately inside the dialog without triggering form submission
    closeBtnRef.current?.focus();

    const isHigherModalOpen = (): boolean =>
      Boolean(document.querySelector('[data-bb-top-modal="confirm"], [data-bb-top-modal="dispatch"]'));

    const onKeyDown = (e: KeyboardEvent) => {
      if (isHigherModalOpen()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!submitLockRef.current) {
          onCloseRef.current();
        }
        return;
      }
      if (e.key === 'Tab') {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) {
          e.preventDefault();
          dialogRef.current?.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        if (!active || !dialogRef.current?.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      if (isHigherModalOpen()) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target) return;
      if (dialogRef.current?.contains(target)) return;
      if (target.closest('.bb-toast-viewport')) return;
      const focusables = getFocusableElements(dialogRef.current);
      if (focusables[0]) {
        focusables[0].focus();
      } else {
        dialogRef.current?.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);

    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      for (const item of bgRegions) {
        if (!item.hadInert) {
          item.el.removeAttribute('inert');
        }
        if (item.prevAriaHidden === null) {
          item.el.removeAttribute('aria-hidden');
        } else {
          item.el.setAttribute('aria-hidden', item.prevAriaHidden);
        }
      }
    const scheduleRestore =
        typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame
          : (cb: FrameRequestCallback) => window.setTimeout(cb, 0);
      if (skipRestoreOnUnmountRef.current) {
        return;
      }
      const triggerEl = capturedTriggerRef.current;
      scheduleRestore(() => {
        if (triggerEl && triggerEl.isConnected && !triggerEl.hasAttribute('disabled')) {
          triggerEl.focus({ preventScroll: true });
          return;
        }
        const fallback =
          document.querySelector<HTMLElement>('.bb-table tbody tr[tabindex="0"]') ||
          document.querySelector<HTMLElement>('.bb-search-pill input');
        fallback?.focus({ preventScroll: true });
      });
    };
  }, []);

  const hqFmt = formatPackAndPiecesBreakdown(product.centralStock, product.unit, product.boxSize, packUnitLabel, packContentLabel);
  const activeVariants = (product.variants || []).filter(v => !v.archived);

  const availableLotsAtSource = useMemo(() => {
    return (store.stockBatches || []).filter(
      b =>
        b.productId === product.id &&
        b.locationId === fromLocation &&
        b.status !== 'Written Off' &&
        toMilliUnits(b.qty) > 0
    );
  }, [store.stockBatches, product.id, fromLocation]);

  useEffect(() => {
    if (selectedLotNo && !availableLotsAtSource.some(b => b.batchNo === selectedLotNo)) {
      setSelectedLotNo('');
    }
  }, [availableLotsAtSource, selectedLotNo]);

  const isHqToShopMode = fromLocation === 'Central';

  const plan = useMemo(
    () =>
      computeAllocationPlan({
        product,
        shops: store.shops,
        targetShopId,
        qtyInput,
        inputMode
      }),
    [product, store.shops, targetShopId, qtyInput, inputMode]
  );

  const unifiedPlan = useMemo(
    () =>
      isHqToShopMode
        ? null
        : computeUnifiedTransferPlan({
            product,
            shops: store.shops,
            baseUnits: store.baseUnits,
            batches: store.stockBatches,
            fromLocation,
            toLocation: targetShopId,
            qtyInput,
            inputMode: packAvailable && inputMode === 'PACK' ? 'PACK' : 'BASE',
            lotNo: selectedLotNo || undefined
          }),
    [isHqToShopMode, product, store.shops, store.baseUnits, store.stockBatches, fromLocation, targetShopId, qtyInput, packAvailable, inputMode, selectedLotNo]
  );

  const canConfirmTransfer = isHqToShopMode
    ? plan.ok && (!selectedLotNo || availableLotsAtSource.some(b => b.batchNo === selectedLotNo && toMilliUnits(b.qty) >= toMilliUnits(plan.totalBaseQty)))
    : Boolean(unifiedPlan?.ok);

  const recentMovements = useMemo(() => {
    const allocRows = store.allocations
      .filter(a => a.productId === product.id)
      .map(a => ({
        id: a.id,
        date: a.date,
        route: `${a.fromLocation} → ${a.toShopName}`,
        qtyText: `${roundStock3(a.qty)} ${a.unitLabel}`,
        note: a.note || 'HQ Allocation'
      }));
    const istRows = (store.shopTransfers || [])
      .filter(tr => tr.productId === product.id || (tr.items || []).some(it => it.productId === product.id))
      .map(tr => {
        const matchedItem = (tr.items || []).find(it => it.productId === product.id);
        const qtyVal = matchedItem ? matchedItem.qty : tr.qty;
        const unitVal = matchedItem ? matchedItem.unitLabel : tr.unitLabel;
        return {
          id: tr.id,
          date: tr.date,
          route: `${tr.fromShopName} → ${tr.toShopName}`,
          qtyText: `${roundStock3(qtyVal)} ${unitVal} (${tr.status})`,
          note: `${tr.transferNo}${tr.reason ? ` · ${tr.reason}` : ''}`
        };
      });
    return [...allocRows, ...istRows]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 10);
  }, [store.allocations, store.shopTransfers, product.id]);

  const handleConfirmSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current || isSubmitting || !canConfirmTransfer) return;

    submitLockRef.current = true;
    closeBtnRef.current?.focus({ preventScroll: true });
    setIsSubmitting(true);
    try {
      const today = localTodayStr(0);

      if (!isHqToShopMode && unifiedPlan && unifiedPlan.ok) {
        const { nextStore, deltaAction, deltaPayload, refNo } = applyUnifiedTransferToStore(store, {
          product,
          plan: unifiedPlan,
          date: today,
          note: noteInput
        });
        let result: AdminDeltaResult = { ok: true };
        if (onDeltaUpdate) {
          const maybePromise = onDeltaUpdate(nextStore, deltaAction, deltaPayload);
          if (maybePromise && typeof (maybePromise as Promise<AdminDeltaResult>).then === 'function') {
            result = await maybePromise;
          }
        } else {
          onUpdateStore(nextStore);
        }
        if (!result.ok) return;

        const slip: DispatchSlipData = {
          refNo,
          date: today,
          fromLocation: unifiedPlan.fromLabel,
          toLocation: unifiedPlan.toLabel,
          productName: product.name,
          qty: unifiedPlan.qtyBase,
          unit: product.unit,
          beforeFrom: unifiedPlan.sourceBefore,
          afterFrom: unifiedPlan.sourceAfter,
          beforeTo: unifiedPlan.destBefore,
          afterTo: unifiedPlan.destAfter,
          note: noteInput.trim() || `${unifiedPlan.routeKind === 'SHOP_TO_HQ' ? 'Shop → HQ Return' : 'Shop-to-Shop Transfer'}`
        };
        onNotify?.({
          type: result.queued ? 'info' : 'success',
          title: result.queued
            ? (isEnglish ? 'Offline — Transfer Queued' : 'ஆஃப்லைன் — வரிசையில்')
            : (isEnglish ? `Transferred ${unifiedPlan.qtyBase} ${product.unit}` : 'சரக்கு மாற்றம் முடிந்தது'),
          message: `${unifiedPlan.qtyBase} ${product.unit} of ${product.name}: ${unifiedPlan.fromLabel} → ${unifiedPlan.toLabel}.`,
          meta: `${unifiedPlan.fromLabel}: ${unifiedPlan.sourceBefore} → ${unifiedPlan.sourceAfter} | ${unifiedPlan.toLabel}: ${unifiedPlan.destBefore} → ${unifiedPlan.destAfter}`,
          action: onOpenDispatchSlip
            ? { label: isEnglish ? 'Print Dispatch Slip' : 'அனுப்புதல் சீட்டு', icon: 'print', onClick: () => onOpenDispatchSlip(slip) }
            : undefined
        });
        setNoteInput('');
        setQtyInput('1');
        window.requestAnimationFrame(() => {
          const qtyEl = document.getElementById('inv-alloc-qty') as HTMLInputElement | null;
          if (qtyEl && !qtyEl.disabled && dialogRef.current?.contains(qtyEl)) {
            qtyEl.focus({ preventScroll: true });
          } else {
            closeBtnRef.current?.focus({ preventScroll: true });
          }
        });
        return;
      }

      if (!plan.ok) return;
      const { store: nextStore, updatedProduct, allocations } = applyAllocationPlanToStore(store, product, plan, {
        date: today,
        note: noteInput
      });

      const payload: Record<string, unknown> = {
        operationId: allocations[0]?.id ? `op-${allocations[0].id}` : `op-alloc-${Date.now()}`,
        productId: product.id,
        centralStock: updatedProduct.centralStock,
        currentStock: updatedProduct.currentStock,
        shopStocks: updatedProduct.shopStocks,
        allocations: selectedLotNo
          ? allocations.map(a => ({ ...a, lotNo: selectedLotNo }))
          : allocations
      };

      let result: AdminDeltaResult = { ok: true };
      if (onDeltaUpdate) {
        const maybePromise = onDeltaUpdate(nextStore, 'allocate_stock', payload);
        if (maybePromise && typeof (maybePromise as Promise<AdminDeltaResult>).then === 'function') {
          result = await maybePromise;
        }
      } else {
        onUpdateStore(nextStore);
      }

      if (!result.ok) {
        return;
      }

      if (plan.shares.length === 1 && plan.targetShopCount === 1) {
        const share = plan.shares[0];
        const refSuffix = allocations[0]?.id?.split('-').slice(-2).join('').toUpperCase() || Date.now().toString().slice(-6);
        const slip: DispatchSlipData = {
          refNo: `ALLOC-${refSuffix}`,
          date: today,
          fromLocation: 'HQ Central Warehouse',
          toLocation: `${share.shopCode} · ${share.shopName}`,
          productName: product.name,
          qty: share.qty,
          unit: product.unit,
          beforeFrom: plan.hqBefore,
          afterFrom: plan.hqAfter,
          beforeTo: share.before,
          afterTo: share.after,
          note: noteInput.trim() || 'Admin HQ stock allocation'
        };
        onNotify?.({
          type: result.queued ? 'info' : 'success',
          title: result.queued
            ? (isEnglish ? `Offline — Queued for ${share.shopCode}` : `ஆஃப்லைன் — ${share.shopCode} வரிசையில்`)
            : (isEnglish ? `Sent to ${share.shopCode}` : `${share.shopCode}-க்கு அனுப்பப்பட்டது`),
          message: result.queued
            ? `${share.qty} ${product.unit} of ${product.name} → ${share.shopName} saved locally; will sync when online.`
            : `${share.qty} ${product.unit} of ${product.name} → ${share.shopName}.`,
          meta: `HQ: ${plan.hqBefore} → ${plan.hqAfter} ${product.unit}  |  ${share.shopCode}: ${share.before} → ${share.after} ${product.unit}`,
          action: onOpenDispatchSlip
            ? { label: isEnglish ? 'Print Dispatch Slip' : 'அனுப்புதல் சீட்டு', icon: 'print', onClick: () => onOpenDispatchSlip(slip) }
            : undefined,
          secondaryAction: {
            label: 'WhatsApp Shop',
            icon: 'whatsapp',
            onClick: () => {
              const msg = encodeURIComponent(
                `*${store.company?.name || 'Barakah Bepaar'} Stock Allocation (${slip.refNo})*\nShop: ${share.shopName}\nItem: ${product.name}\nQty Issued: *${share.qty} ${product.unit}*\nNew Shop Stock: ${share.after} ${product.unit}`
              );
              window.open(`https://wa.me/?text=${msg}`, '_blank');
            }
          }
        });
      } else {
        onNotify?.({
          type: result.queued ? 'info' : 'success',
          title: result.queued
            ? (isEnglish ? 'Offline — Equal Split Queued' : 'ஆஃப்லைன் — வரிசையில்')
            : (isEnglish ? 'Equal Split Completed' : 'சம பங்கு முடிந்தது'),
          message: result.queued
            ? `${plan.totalBaseQty} ${product.unit} of ${product.name} split queued to sync when online.`
            : `${plan.totalBaseQty} ${product.unit} of ${product.name} sent across ${plan.shares.length} active shop(s).`,
          meta: `HQ Remaining: ${plan.hqAfter} ${product.unit}`
        });
      }

      setNoteInput('');
      setQtyInput('1');
      window.requestAnimationFrame(() => {
        const qtyEl = document.getElementById('inv-alloc-qty') as HTMLInputElement | null;
        if (qtyEl && !qtyEl.disabled && dialogRef.current?.contains(qtyEl)) {
          qtyEl.focus({ preventScroll: true });
        } else {
          closeBtnRef.current?.focus({ preventScroll: true });
        }
      });
    } finally {
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  };

  const hqAfterFmt = plan.ok
    ? formatPackAndPiecesBreakdown(plan.hqAfter, product.unit, product.boxSize, packUnitLabel, packContentLabel)
    : null;
  const showPackSplitNotice = Boolean(
    plan.ok &&
    plan.targetShopCount > 1 &&
    plan.requestedPackCount !== undefined
  );

  const modalContent = (
    <div
      data-bb-modal-backdrop="inventory"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 75,
        padding: 16
      }}
      onClick={() => {
        if (!submitLockRef.current) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="bb-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="inv-dialog-title"
        data-bb-modal="inventory"
        tabIndex={-1}
        style={{
          width: 'min(680px, 96vw)',
          maxHeight: '90vh',
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          outline: 'none'
        }}
        onClick={e => e.stopPropagation()}
      >
        {/* Header Snapshot */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h3 id="inv-dialog-title" style={{ margin: 0, fontSize: 17, fontWeight: 800, color: 'var(--bb-text-primary)' }}>
                {product.name}
              </h3>
              <span className="bb-badge bb-badge-blue" style={{ fontSize: 11 }}>
                #{product.code}
              </span>
              <span style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                {product.category}
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 3 }}>
              {product.tamilName ? `${product.tamilName} · ` : ''}
              {packConversionText}
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={() => {
              if (!submitLockRef.current) onClose();
            }}
            aria-label={isEnglish ? 'Close dialog' : 'மூடு'}
            style={{
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              color: 'var(--bb-text-muted)',
              padding: 4,
              borderRadius: 6
            }}
          >
            <X size={19} />
          </button>
        </div>

        {/* HQ & Shop Stock Strip */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(160px, 1fr) minmax(220px, 1.6fr)',
            gap: 10
          }}
        >
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 10,
              background: 'var(--bb-surface-soft)',
              border: '1px solid var(--bb-border-soft)'
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--bb-text-muted)', textTransform: 'uppercase' }}>
              {isEnglish ? 'HQ Warehouse Stock' : 'தலைமை கிடங்கு இருப்பு'}
            </div>
            <div style={{ fontSize: 17, fontWeight: 800, color: 'var(--bb-accent-link)', marginTop: 2 }}>
              {hqFmt.primary}
            </div>
            {hqFmt.breakdown && (
              <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{hqFmt.breakdown}</div>
            )}
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: 10,
              background: 'var(--bb-surface-soft)',
              border: '1px solid var(--bb-border-soft)'
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--bb-text-muted)', textTransform: 'uppercase' }}>
              {isEnglish ? 'Shop Stock by Branch' : 'கிளை வாரியான கடை இருப்பு'}
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 4 }}>
              {store.shops.map(sh => {
                const qty = roundStock3(product.shopStocks?.[sh.id] ?? 0);
                const shFmt = formatPackAndPiecesBreakdown(qty, product.unit, product.boxSize, packUnitLabel, packContentLabel);
                return (
                  <div
                    key={sh.id}
                    style={{
                      padding: '4px 9px',
                      borderRadius: 8,
                      border: '1px solid var(--bb-border)',
                      background: 'var(--bb-surface)',
                      fontSize: 12
                    }}
                  >
                    <span style={{ fontWeight: 700 }}>{sh.code}:</span>{' '}
                    <span style={{ fontWeight: 700, color: qty <= 0 ? 'var(--bb-status-red)' : 'var(--bb-text-primary)' }}>
                      {shFmt.primary}
                    </span>
                    {shFmt.breakdown && (
                      <span style={{ fontSize: 10.5, color: 'var(--bb-text-muted)', marginLeft: 4 }}>
                        ({shFmt.breakdown})
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Clean 2-Tab Bar */}
        <div style={{ display: 'flex', gap: 8, borderBottom: '1px solid var(--bb-border-soft)', paddingBottom: 8 }}>
          <button
            type="button"
            aria-pressed={activeTab === 'send'}
            className={activeTab === 'send' ? 'bb-btn-primary' : 'bb-btn-outline'}
            style={{ fontSize: 12.5, padding: '6px 12px' }}
            onClick={() => setActiveTab('send')}
          >
            <ArrowRightLeft size={13} /> {isEnglish ? 'Transfer Stock · Send to Shop' : 'சரக்கு மாற்றம் · கடைக்கு அனுப்பு'}
          </button>
          <button
            type="button"
            aria-pressed={activeTab === 'details'}
            className={activeTab === 'details' ? 'bb-btn-primary' : 'bb-btn-outline'}
            style={{ fontSize: 12.5, padding: '6px 12px' }}
            onClick={() => setActiveTab('details')}
          >
            <Layers size={13} /> {isEnglish ? `Sub-Masters (${activeVariants.length}) & History` : `துணை-பொருட்கள் (${activeVariants.length}) & வரலாறு`}
          </button>
        </div>

        {activeTab === 'send' ? (
          <form onSubmit={handleConfirmSend} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {isHqToShopMode && product.centralStock <= 0 ? (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: 10,
                  border: '1px solid var(--bb-border)',
                  background: 'var(--bb-surface-soft)',
                  fontSize: 13,
                  color: 'var(--bb-text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8
                }}
              >
                <AlertCircle size={16} style={{ color: 'var(--bb-status-red)', flexShrink: 0 }} />
                <span>
                  {isEnglish
                    ? 'HQ Warehouse stock is 0. Record a Purchase Inward in Masters/Purchase or choose a Shop with stock as From Location.'
                    : 'தலைமை கிடங்கில் இருப்பு 0 உள்ளது.'}
                </span>
              </div>
            ) : null}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 10 }}>
              <div>
                <label htmlFor="inv-alloc-from" style={{ display: 'block', fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
                  {isEnglish ? 'From Location' : 'அனுப்பும் இடம்'}
                </label>
                <select
                  id="inv-alloc-from"
                  value={fromLocation}
                  onChange={e => setFromLocation(e.target.value)}
                  disabled={isSubmitting}
                  style={{ width: '100%', padding: '8px 28px 8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
                >
                  <option value="Central">
                    {isEnglish ? `HQ Warehouse (${roundStock3(product.centralStock)})` : `தலைமையகம் (${roundStock3(product.centralStock)})`}
                  </option>
                  {activeShops.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.code} — {s.name} ({roundStock3(product.shopStocks?.[s.id] ?? 0)})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="inv-alloc-shop" style={{ display: 'block', fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
                  {isEnglish ? 'To Destination' : 'பெறும் இடம்'}
                </label>
                <select
                  id="inv-alloc-shop"
                  value={targetShopId}
                  onChange={e => setTargetShopId(e.target.value)}
                  disabled={isSubmitting || (isHqToShopMode && activeShops.length === 0)}
                  style={{ width: '100%', padding: '8px 28px 8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
                >
                  {!isHqToShopMode && (
                    <option value="Central">
                      {isEnglish ? `HQ Warehouse (${roundStock3(product.centralStock)})` : 'தலைமை கிடங்கு'}
                    </option>
                  )}
                  {activeShops
                    .filter(s => s.id !== fromLocation)
                    .map(s => (
                      <option key={s.id} value={s.id}>
                        {s.code} — {s.name} ({roundStock3(product.shopStocks?.[s.id] ?? 0)})
                      </option>
                    ))}
                  {isHqToShopMode && activeShops.length > 1 && (
                    <option value={ALL_SHOPS_TARGET}>
                      {isEnglish ? `Split Equally Across ${activeShops.length} Active Shops` : `${activeShops.length} கடைகளுக்கும் சம பங்கு`}
                    </option>
                  )}
                </select>
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <label htmlFor="inv-alloc-qty" style={{ fontSize: 12, fontWeight: 700 }}>
                    {isEnglish ? 'Quantity' : 'அளவு'}
                  </label>
                  {packAvailable && (
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className={inputMode === 'PACK' ? 'bb-btn-primary' : 'bb-btn-outline'}
                        onClick={() => setInputMode('PACK')}
                        disabled={isSubmitting}
                        style={{ padding: '2px 7px', fontSize: 11, borderRadius: 6 }}
                      >
                        {packUnitLabel} (×{product.boxSize})
                      </button>
                      <button
                        type="button"
                        className={inputMode === 'BASE' ? 'bb-btn-primary' : 'bb-btn-outline'}
                        onClick={() => setInputMode('BASE')}
                        disabled={isSubmitting}
                        style={{ padding: '2px 7px', fontSize: 11, borderRadius: 6 }}
                      >
                        {product.unit}
                      </button>
                    </div>
                  )}
                </div>
                <input
                  id="inv-alloc-qty"
                  type="text"
                  inputMode={inputMode === 'BASE' && isDecimalUnit(product.unit, store.baseUnits, product.baseUnitId) ? 'decimal' : 'numeric'}
                  value={qtyInput}
                  disabled={isSubmitting}
                  onChange={e => setQtyInput(e.target.value)}
                  placeholder={inputMode === 'PACK' && packAvailable ? `e.g. 2 ${packUnitLabel}` : `e.g. 10 ${product.unit}`}
                  style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
                />
              </div>

              {availableLotsAtSource.length > 0 && (
                <div>
                  <label htmlFor="inv-alloc-lot" style={{ display: 'block', fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
                    {isEnglish ? 'Lot / Batch (Optional)' : 'பேட்ச் எண்'}
                  </label>
                  <select
                    id="inv-alloc-lot"
                    value={selectedLotNo}
                    onChange={e => setSelectedLotNo(e.target.value)}
                    disabled={isSubmitting}
                    style={{ width: '100%', padding: '8px 28px 8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
                  >
                    <option value="">{isEnglish ? 'FIFO / Auto Batch' : 'தானியங்கி பேட்ச்'}</option>
                    {availableLotsAtSource.map(b => (
                      <option key={b.id} value={b.batchNo}>
                        {b.batchNo} ({roundStock3(b.qty)} {product.unit})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label htmlFor="inv-alloc-note" style={{ display: 'block', fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
                  {isEnglish ? 'Note (Optional)' : 'குறிப்பு (விருப்பம்)'}
                </label>
                <input
                  id="inv-alloc-note"
                  type="text"
                  value={noteInput}
                  disabled={isSubmitting}
                  onChange={e => setNoteInput(e.target.value)}
                  placeholder={isEnglish ? 'e.g. Morning dispatch / transfer' : 'எ.கா. காலை அனுப்புதல்'}
                  style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
                />
              </div>
            </div>

            {/* Live Before/After Preview */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                border: `1px solid ${canConfirmTransfer ? 'var(--bb-border)' : 'var(--bb-status-red)'}`,
                background: 'var(--bb-surface-soft)',
                fontSize: 12.5
              }}
            >
              {isHqToShopMode ? (
                plan.ok ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div style={{ fontWeight: 700, color: 'var(--bb-text-primary)', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <PackageCheck size={14} style={{ color: 'var(--bb-accent-link)' }} />
                      <span>
                        {isEnglish ? 'Preview Before Confirming' : 'உறுதிப்படுத்துவதற்கு முன் முன்னோட்டம்'} (
                        {plan.requestedPackCount !== undefined
                          ? `${plan.requestedPackCount} ${packUnitLabel} × ${product.boxSize} = ${plan.totalBaseQty} ${plan.unit}`
                          : `${plan.totalBaseQty} ${plan.unit}`}
                        )
                      </span>
                    </div>
                    <div style={{ color: 'var(--bb-text-secondary)' }}>
                      <strong>HQ Warehouse:</strong> {plan.hqBefore} → <strong>{plan.hqAfter} {plan.unit}</strong>
                      {hqAfterFmt?.breakdown && (
                        <span style={{ color: 'var(--bb-text-muted)', marginLeft: 6 }}>
                          ({hqAfterFmt.breakdown})
                        </span>
                      )}
                    </div>
                    {plan.shares.map(sh => {
                      const afterFmt = formatPackAndPiecesBreakdown(sh.after, product.unit, product.boxSize, packUnitLabel, packContentLabel);
                      return (
                        <div key={sh.shopId} style={{ color: 'var(--bb-text-secondary)' }}>
                          <strong>{sh.shopCode}:</strong> {sh.before} → <strong>{sh.after} {plan.unit}</strong> (+{sh.qty} {plan.unit})
                          {afterFmt.breakdown && (
                            <span style={{ color: 'var(--bb-text-muted)', marginLeft: 6 }}>({afterFmt.breakdown})</span>
                          )}
                        </div>
                      );
                    })}
                    {selectedLotNo && (() => {
                      const lotAvail = availableLotsAtSource.filter(b => b.batchNo === selectedLotNo).reduce((s, b) => s + b.qty, 0);
                      if (toMilliUnits(plan.totalBaseQty) > toMilliUnits(lotAvail)) {
                        return (
                          <div style={{ color: 'var(--bb-status-red)', fontWeight: 600 }}>
                            Selected Lot &quot;{selectedLotNo}&quot; only has {roundStock3(lotAvail)} {plan.unit}.
                          </div>
                        );
                      }
                      return null;
                    })()}
                    {showPackSplitNotice && (
                      <div
                        style={{
                          marginTop: 4,
                          padding: '6px 9px',
                          borderRadius: 8,
                          background: 'var(--bb-surface)',
                          border: '1px solid var(--bb-border-soft)',
                          fontSize: 11.5,
                          color: 'var(--bb-text-secondary)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6
                        }}
                      >
                        <Info size={13} style={{ color: 'var(--bb-accent-link)', flexShrink: 0 }} />
                        <span>
                          {isEnglish
                            ? 'Equal splitting distributes stock in base units. Packs may be broken into individual units.'
                            : 'சமப் பிரிவு அடிப்படை அளவுகளில் சரக்கைப் பிரிக்கிறது.'}
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div style={{ color: 'var(--bb-status-red)', fontWeight: 600 }}>{plan.error}</div>
                )
              ) : unifiedPlan?.ok ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <div style={{ fontWeight: 700, color: 'var(--bb-text-primary)', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <PackageCheck size={14} style={{ color: 'var(--bb-accent-link)' }} />
                    <span>
                      {unifiedPlan.fromLabel} → {unifiedPlan.toLabel} ({unifiedPlan.qtyBase} {product.unit})
                    </span>
                  </div>
                  <div style={{ color: 'var(--bb-text-secondary)' }}>
                    <strong>{unifiedPlan.fromLabel}:</strong> {unifiedPlan.sourceBefore} → <strong>{unifiedPlan.sourceAfter} {product.unit}</strong>
                  </div>
                  <div style={{ color: 'var(--bb-text-secondary)' }}>
                    <strong>{unifiedPlan.toLabel}:</strong> {unifiedPlan.destBefore} → <strong>{unifiedPlan.destAfter} {product.unit}</strong>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>
                    Total Stock Conserved: <strong>{unifiedPlan.totalBefore} → {unifiedPlan.totalAfter} {product.unit}</strong>
                  </div>
                </div>
              ) : (
                <div style={{ color: 'var(--bb-status-red)', fontWeight: 600 }}>{unifiedPlan?.error || 'Select a valid transfer.'}</div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="bb-btn-outline"
                onClick={onClose}
                disabled={isSubmitting}
              >
                {isEnglish ? 'Close' : 'மூடு'}
              </button>
              <button
                type="submit"
                className="bb-btn-primary"
                disabled={isSubmitting || !canConfirmTransfer}
              >
                <ArrowRightLeft size={14} />{' '}
                {isSubmitting
                  ? (isEnglish ? 'Transferring...' : 'அனுப்புகிறது...')
                  : isHqToShopMode
                    ? (isEnglish ? 'Confirm Send to Shop' : 'கடைக்கு அனுப்ப உறுதி செய்')
                    : targetShopId === 'Central'
                      ? (isEnglish ? 'Confirm Return to HQ' : 'தலைமைக்கு திருப்ப உறுதி செய்')
                      : (isEnglish ? 'Confirm Shop Transfer' : 'கடை மாற்றத்தை உறுதி செய்')}
              </button>
            </div>
          </form>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* Read-only Sub-Master & Rate Summary */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 700 }}>
                  {isEnglish ? 'Rates & Sub-Masters (POS Selling SKUs)' : 'விலைகள் & துணை-பொருட்கள்'}
                </div>
                {onOpenMasters && (
                  <button
                    type="button"
                    className="bb-btn-outline"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    onClick={() => {
                      skipRestoreOnUnmountRef.current = true;
                      onOpenMasters();
                    }}
                  >
                    <ExternalLink size={12} /> {isEnglish ? 'Edit Rates in Masters' : 'Masters-ல் விலை மாற்று'}
                  </button>
                )}
              </div>

              {activeVariants.length > 0 ? (
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>{isEnglish ? 'Sub-Master' : 'பெயர்'}</th>
                      <th>{isEnglish ? 'Pack / Factor' : 'அளவு'}</th>
                      <th>MRP</th>
                      <th>{isEnglish ? 'Retail' : 'சில்லறை'}</th>
                      <th>{isEnglish ? 'Branch' : 'கிளை'}</th>
                      <th>{isEnglish ? 'Wholesale' : 'மொத்தம்'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeVariants.map(v => (
                      <tr key={v.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{v.label}</div>
                          {v.code && <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>#{v.code}</div>}
                        </td>
                        <td>{v.factorToBase} {product.unit} ({v.unit})</td>
                        <td>{formatINR(v.mrp)}</td>
                        <td style={{ fontWeight: 700 }}>{formatINR(v.rate)}</td>
                        <td>{formatINR(v.branchRate ?? v.rate)}</td>
                        <td>{formatINR(v.wholesaleRate ?? v.rate)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--bb-surface-soft)',
                    fontSize: 12.5,
                    color: 'var(--bb-text-secondary)'
                  }}
                >
                  MRP: <strong>{formatINR(product.mrp)}</strong> · Retail: <strong>{formatINR(product.rate)}</strong> ·
                  Branch: <strong>{formatINR(product.branchRate)}</strong> · Wholesale: <strong>{formatINR(product.wholesaleRate)}</strong>
                </div>
              )}
            </div>

            {/* Recent Stock Movements */}
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
                {isEnglish ? 'Recent Stock Movements (Last 10)' : 'சமீபத்திய சரக்கு நகர்வுகள் (கடைசி 10)'}
              </div>
              {recentMovements.length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)' }}>
                  {isEnglish ? 'No HQ→Shop or Shop-to-Shop movements logged yet.' : 'இதுவரை சரக்கு நகர்வுகள் பதிவு செய்யப்படவில்லை.'}
                </div>
              ) : (
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>{isEnglish ? 'Date' : 'தேதி'}</th>
                      <th>{isEnglish ? 'Route' : 'வழி'}</th>
                      <th>{isEnglish ? 'Qty' : 'அளவு'}</th>
                      <th>{isEnglish ? 'Note' : 'குறிப்பு'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentMovements.map(mv => (
                      <tr key={mv.id}>
                        <td>{mv.date}</td>
                        <td style={{ fontWeight: 600 }}>{mv.route}</td>
                        <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{mv.qtyText}</td>
                        <td style={{ color: 'var(--bb-text-muted)' }}>{mv.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  if (typeof document === 'undefined') {
    return modalContent;
  }
  const portalTarget = document.querySelector('.bb-admin-root') || document.body;
  return createPortal(modalContent, portalTarget);
};
