/**
 * CR-01 Unified Stock Receiving & Inter-Location Transfer Engine.
 * Shared across Masters (New/Existing Product), Purchase, and Inventory Transfer Dialog.
 */
import { type AdminDeltaAction, getApiSessionIdentity, getApiToken } from './apiClient';
import type {
  AdminBaseUnit,
  AdminProduct,
  AdminPurchaseEntry,
  AdminStoreData,
  AdminVendor,
  ShopProfile,
  ShopTransferRecord,
  StockAllocationRecord,
  StockBatchRecord,
  StockMovementRecord,
  VendorPaymentRecord
} from './shopStore';
import { localTodayStr } from './shopStore';
import { isDecimalUnit, supportsPackMode } from './hqAllocation';
import {
  addStock3,
  fromMilliUnits,
  getCompatibleUnits,
  getUnitFactorRatio,
  getUomFamily,
  isPackContainerUnit,
  MAX_SCHEMA_STOCK_MILLI,
  resolveUomDefinition,
  roundStock3,
  subStock3,
  sumShopStocks,
  toMilliUnits
} from './uom';

export interface ReceivingUnitOption {
  key: string;
  label: string;
  unit: string;
  packType: 'Loose' | 'Box' | 'Bag' | string;
  factorToBase: number;
  variantId?: string;
}

export function getReceivingUnitOptions(
  product: Pick<AdminProduct, 'unit' | 'boxSize' | 'baseUnitId' | 'packContentUnit' | 'packContentQty' | 'variants'>,
  baseUnits?: AdminBaseUnit[]
): ReceivingUnitOption[] {
  const baseUnit = (product.unit || 'Nos').trim() || 'Nos';
  const boxSize = Number(product.boxSize) || 1;
  const packContentUnit = product.packContentUnit?.trim() || undefined;
  const options: ReceivingUnitOption[] = [
    {
      key: `base:${baseUnit}`,
      label: `${baseUnit} (Base ×1)`,
      unit: baseUnit,
      packType: isPackContainerUnit(baseUnit, baseUnits, product.baseUnitId) ? baseUnit : 'Loose',
      factorToBase: 1
    }
  ];

  // Include compatible derived & packaging units (weight/volume/count/packContentUnit)
  const compat = getCompatibleUnits(baseUnit, baseUnits, product.baseUnitId, packContentUnit);
  for (const cu of compat) {
    if (cu.toLowerCase() === baseUnit.toLowerCase()) continue;
    const ratio = getUnitFactorRatio(cu, baseUnit, boxSize, baseUnits, product.baseUnitId, packContentUnit);
    if (ratio.factor <= 0) continue;
    const packKind = isPackContainerUnit(cu, baseUnits)
      ? (cu.toLowerCase() === 'bag' ? 'Bag' : cu.toLowerCase() === 'box' ? 'Box' : cu)
      : 'Loose';
    options.push({
      key: `uom:${cu}`,
      label: `${cu} (${Number(ratio.factor.toFixed(6))} ${baseUnit})`,
      unit: cu,
      packType: packKind,
      factorToBase: ratio.factor
    });
  }

  if (boxSize > 1 && !isPackContainerUnit(baseUnit, baseUnits, product.baseUnitId)) {
    const fam = getUomFamily(baseUnit, baseUnits, product.baseUnitId, baseUnit);
    const packLabel = fam === 'weight' ? 'Bag' : fam === 'volume' ? 'Can' : 'Box';
    if (!options.some(o => o.unit.toLowerCase() === packLabel.toLowerCase())) {
      options.push({
        key: `pack:${packLabel}`,
        label: `${packLabel} (${boxSize} ${baseUnit})`,
        unit: packLabel,
        packType: packLabel === 'Bag' ? 'Bag' : packLabel === 'Box' ? 'Box' : packLabel,
        factorToBase: boxSize
      });
    }
  }

  // Sub-Masters with valid positive conversions
  for (const v of product.variants || []) {
    if (v.archived) continue;
    const f = Number(v.factorToBase) || 1;
    if (f <= 0) continue;
    const dup = options.some(o => o.unit.toLowerCase() === (v.unit || '').trim().toLowerCase() && Math.abs(o.factorToBase - f) < 1e-6);
    if (dup) continue;
    options.push({
      key: `var:${v.id}`,
      label: `${v.label} (${f} ${baseUnit})`,
      unit: v.unit || baseUnit,
      packType: (v.unit || '').toLowerCase() === 'bag' ? 'Bag' : f > 1 ? 'Box' : 'Loose',
      factorToBase: f,
      variantId: v.id
    });
  }

  return options;
}

export interface PurchasePreviewResult {
  ok: boolean;
  error?: string;
  selectedUnit: string;
  packType: string;
  variantId?: string;
  packCount: number;
  unitsPerPack: number;
  totalUnitsAdded: number;
  costPerSelectedUnit: number;
  normalizedBaseCost: number;
  subtotalAmount: number;
  taxAmount: number;
  otherCharges: number;
  totalAmount: number;
  paidAmount: number;
  dueAmount: number;
  paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
  targetLocation: 'Central' | string;
  destStockBefore: number;
  destStockAfter: number;
  hqStockBefore: number;
  hqStockAfter: number;
  vendorDueBefore: number;
  vendorDueAfter: number;
}

const toPaise = (v: number): number => Math.round((Number(v) + Number.EPSILON) * 100);
const fromPaise = (p: number): number => Number((p / 100).toFixed(2));

export function computePurchaseReceivingPreview(params: {
  product: Pick<AdminProduct, 'unit' | 'baseUnitId' | 'boxSize' | 'packContentUnit' | 'packContentQty' | 'centralStock' | 'shopStocks' | 'variants'>;
  vendor?: AdminVendor | null;
  shops: ShopProfile[];
  baseUnits?: AdminBaseUnit[];
  targetLocation: 'Central' | string;
  qtyInput: string | number;
  selectedUnit: string;
  variantId?: string;
  costPerSelectedUnitInput: string | number;
  taxAmountInput?: string | number;
  otherChargesInput?: string | number;
  paidAmountInput?: string | number;
}): PurchasePreviewResult {
  const { product, vendor, shops, baseUnits } = params;
  const baseUnit = (product.unit || 'Nos').trim() || 'Nos';
  const boxSize = Math.max(1, Number(product.boxSize) || 1);
  const packContentUnit = product.packContentUnit?.trim() || undefined;
  const rawLoc = String(params.targetLocation || 'Central').trim();
  const targetLocation = !rawLoc || /^hq$/i.test(rawLoc) || /^central$/i.test(rawLoc) ? 'Central' : rawLoc;

  const qtyNum = Number(params.qtyInput);
  const selectedUnit = (params.selectedUnit || baseUnit).trim() || baseUnit;
  const matchedVariant = params.variantId
    ? (product.variants || []).find(v => v.id === params.variantId && !v.archived)
    : undefined;

  let factorToBase = 1;
  if (matchedVariant && Number(matchedVariant.factorToBase) > 0) {
    factorToBase = Number(matchedVariant.factorToBase);
  } else {
    const ratio = getUnitFactorRatio(selectedUnit, baseUnit, boxSize, baseUnits, product.baseUnitId, packContentUnit);
    factorToBase = ratio.num / Math.max(1, ratio.den);
  }

  const selLower = selectedUnit.toLowerCase();
  const packType: 'Loose' | 'Box' | 'Bag' | string =
    selLower === 'bag' ? 'Bag'
      : selLower === 'box' ? 'Box'
      : isPackContainerUnit(selectedUnit, baseUnits) ? selectedUnit
      : factorToBase > 1 ? 'Box'
      : 'Loose';

  const hqBefore = roundStock3(Number(product.centralStock) || 0);
  const destBefore =
    targetLocation === 'Central'
      ? hqBefore
      : roundStock3(Number(product.shopStocks?.[targetLocation]) || 0);
  const vendorDueBefore = Number((vendor?.balanceDue || 0).toFixed(2));

  const costPerSel = Number(params.costPerSelectedUnitInput);
  const taxAmt = Math.max(0, Number(params.taxAmountInput || 0) || 0);
  const otherChg = Math.max(0, Number(params.otherChargesInput || 0) || 0);
  const paidRaw = Number(params.paidAmountInput ?? 0);

  const buildError = (error: string): PurchasePreviewResult => ({
    ok: false,
    error,
    selectedUnit,
    packType,
    variantId: matchedVariant?.id,
    packCount: Number.isFinite(qtyNum) ? qtyNum : 0,
    unitsPerPack: factorToBase,
    totalUnitsAdded: 0,
    costPerSelectedUnit: Number.isFinite(costPerSel) ? costPerSel : 0,
    normalizedBaseCost: 0,
    subtotalAmount: 0,
    taxAmount: fromPaise(toPaise(taxAmt)),
    otherCharges: fromPaise(toPaise(otherChg)),
    totalAmount: 0,
    paidAmount: Number.isFinite(paidRaw) ? paidRaw : 0,
    dueAmount: 0,
    paymentStatus: 'CREDIT',
    targetLocation,
    destStockBefore: destBefore,
    destStockAfter: destBefore,
    hqStockBefore: hqBefore,
    hqStockAfter: hqBefore,
    vendorDueBefore,
    vendorDueAfter: vendorDueBefore
  });

  if (!vendor) {
    return buildError('Select a Supplier from Supplier Masters.');
  }
  if (targetLocation !== 'Central') {
    const sh = shops.find(s => s.id === targetLocation);
    if (!sh) return buildError('Select a valid active Shop destination.');
    if (String(sh.status || 'Active').toLowerCase() !== 'active') {
      return buildError(`${sh.code} is inactive. Choose an active shop or HQ.`);
    }
  }
  if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
    return buildError('Enter a receiving quantity greater than 0.');
  }
  if (!Number.isFinite(costPerSel) || costPerSel < 0) {
    return buildError('Purchase price per selected unit must be 0 or greater.');
  }
  if (!Number.isFinite(paidRaw) || paidRaw < 0) {
    return buildError('Paid amount must be 0 or greater.');
  }

  const rawAdded = qtyNum * factorToBase;
  const addedMilli = Math.round(rawAdded * 1000);
  if (Math.abs(rawAdded * 1000 - addedMilli) > 0.001 || addedMilli <= 0 || addedMilli > MAX_SCHEMA_STOCK_MILLI) {
    return buildError(`Converted stock (${rawAdded}) exceeds 3-decimal inventory limits.`);
  }
  const baseDef = resolveUomDefinition(baseUnit, baseUnits, product.baseUnitId, baseUnit);
  if (baseDef.semanticType === 'count' && addedMilli % 1000 !== 0) {
    return buildError(`Fractional count stock (${fromMilliUnits(addedMilli)} ${baseUnit}) is not allowed.`);
  }

  const totalUnitsAdded = fromMilliUnits(addedMilli);
  const destAfterMilli = toMilliUnits(destBefore) + addedMilli;
  if (destAfterMilli > MAX_SCHEMA_STOCK_MILLI) {
    return buildError('Post-receiving destination stock exceeds maximum supported limit.');
  }

  const subtotalPaise = toPaise(Number((qtyNum * costPerSel).toFixed(2)));
  const taxPaise = toPaise(Number(taxAmt.toFixed(2)));
  const chargesPaise = toPaise(Number(otherChg.toFixed(2)));
  const totalPaise = subtotalPaise + taxPaise + chargesPaise;
  const paidPaise = toPaise(Number(paidRaw.toFixed(2)));
  if (paidPaise > totalPaise) {
    return buildError(`Paid amount ₹${fromPaise(paidPaise)} cannot exceed total ₹${fromPaise(totalPaise)}.`);
  }
  const duePaise = totalPaise - paidPaise;
  const totalAmount = fromPaise(totalPaise);
  const normalizedBaseCost = totalUnitsAdded > 0 ? Number(((qtyNum * costPerSel) / totalUnitsAdded).toFixed(6)) : 0;
  const destAfter = fromMilliUnits(destAfterMilli);

  return {
    ok: true,
    selectedUnit,
    packType,
    variantId: matchedVariant?.id,
    packCount: roundStock3(qtyNum),
    unitsPerPack: Number(factorToBase.toFixed(6)),
    totalUnitsAdded,
    costPerSelectedUnit: Number(costPerSel.toFixed(6)),
    normalizedBaseCost,
    subtotalAmount: fromPaise(subtotalPaise),
    taxAmount: fromPaise(taxPaise),
    otherCharges: fromPaise(chargesPaise),
    totalAmount,
    paidAmount: fromPaise(paidPaise),
    dueAmount: fromPaise(duePaise),
    paymentStatus: duePaise === 0 ? 'PAID' : paidPaise > 0 ? 'PARTIAL' : 'CREDIT',
    targetLocation,
    destStockBefore: destBefore,
    destStockAfter: destAfter,
    hqStockBefore: hqBefore,
    hqStockAfter: targetLocation === 'Central' ? destAfter : hqBefore,
    vendorDueBefore,
    vendorDueAfter: fromPaise(toPaise(vendorDueBefore) + duePaise)
  };
}

export type PurchaseIntentState =
  | 'draft'
  | 'submitting'
  | 'queued'
  | 'outcome_unknown'
  | 'rejected'
  | 'committed'
  | 'storage_failed';

export interface PurchaseIntentOwnership {
  storeScope: string;
  username: string;
  role?: string;
  shopId?: string;
}

export interface PurchaseIntentRecord {
  intentKey: string;
  intentInstanceId: string;
  generation: number;
  purchaseId: string;
  operationId: string;
  productId: string;
  createProduct: boolean;
  sourceScreen: 'Masters' | 'Purchase';
  state: PurchaseIntentState;
  ownership: PurchaseIntentOwnership;
  lastError?: string;
  updatedAt: string;
  draftFields?: Record<string, unknown>;
}

const LEGACY_INTENT_PREFIX = 'barakah_cr01_purchase_intent_v1_';
const SCOPED_INTENT_PREFIX = 'barakah_cr01_purchase_intent_v2_';
export const PURCHASE_INTENT_CHANGED_EVENT = 'barakah:purchase-intent-changed';

function getActiveIntentOwnership(): PurchaseIntentOwnership | null {
  const token = getApiToken();
  const id = getApiSessionIdentity();
  if (!token || !id || !id.username) return null;
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'local-default';
  return {
    storeScope: origin,
    username: id.username.trim().toUpperCase(),
    role: (id.role || '').trim(),
    ...(id.shopId ? { shopId: id.shopId.trim() } : {})
  };
}

function getScopedIntentStorageKey(intentKey: string, ownership: PurchaseIntentOwnership): string {
  return `${SCOPED_INTENT_PREFIX}${encodeURIComponent(ownership.storeScope)}::${encodeURIComponent(ownership.username)}::${encodeURIComponent(ownership.role || '__role__')}::${encodeURIComponent(ownership.shopId || '__all__')}::${encodeURIComponent(intentKey)}`;
}

function ownershipMatches(a: PurchaseIntentOwnership | undefined, b: PurchaseIntentOwnership | null): boolean {
  if (!a || !b) return false;
  if (a.storeScope !== b.storeScope) return false;
  if (a.username.trim().toUpperCase() !== b.username.trim().toUpperCase()) return false;
  if ((a.role || '').trim() !== (b.role || '').trim()) return false;
  if ((a.shopId || '') !== (b.shopId || '')) return false;
  return true;
}

/**
 * Fails closed when cross-tab Web Locks coordination (`navigator.locks.request`) is unavailable.
 */
async function withPurchaseIntentLock<T>(lockName: string, fn: () => Promise<T> | T): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const locksApi = typeof navigator !== 'undefined' ? (navigator as { locks?: LockManager }).locks : undefined;
  if (!locksApi || typeof locksApi.request !== 'function') {
    return {
      ok: false,
      error: 'Cross-tab Web Locks coordination unavailable; purchase-intent mutation blocked to protect consistency.'
    };
  }
  try {
    const value = await locksApi.request(lockName, { mode: 'exclusive' }, async () => await fn());
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unable to acquire purchase intent lock.' };
  }
}

export function listLegacyUnownedPurchaseIntents(): Array<{ storageKey: string; record: unknown }> {
  const found: Array<{ storageKey: string; record: unknown }> = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LEGACY_INTENT_PREFIX)) {
        const raw = localStorage.getItem(k);
        if (raw) {
          try {
            found.push({ storageKey: k, record: JSON.parse(raw) });
          } catch {
            found.push({ storageKey: k, record: raw });
          }
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return found;
}

export function allocatePurchaseIdentities(): { purchaseId: string; operationId: string; intentInstanceId: string } {
  const rand = Math.random().toString(36).slice(2, 8);
  const purchaseId = `pur-${Date.now()}-${rand}`;
  const operationId = `op-pur-${purchaseId}`;
  const intentInstanceId = `pi-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return { purchaseId, operationId, intentInstanceId };
}

export function createFreshPurchaseIntent(
  intentKey: string,
  sourceScreen: 'Masters' | 'Purchase',
  productId = '',
  createProduct = false,
  draftFields?: Record<string, unknown>
): PurchaseIntentRecord {
  const { purchaseId, operationId, intentInstanceId } = allocatePurchaseIdentities();
  const ownership = getActiveIntentOwnership() || {
    storeScope: typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'local-default',
    username: '__ANONYMOUS__'
  };
  return {
    intentKey,
    intentInstanceId,
    generation: 1,
    purchaseId,
    operationId,
    productId,
    createProduct,
    sourceScreen,
    state: 'draft',
    ownership,
    updatedAt: new Date().toISOString(),
    ...(draftFields ? { draftFields } : {})
  };
}

export function loadPurchaseIntent(intentKey: string): PurchaseIntentRecord | null {
  try {
    const owner = getActiveIntentOwnership();
    if (!owner) return null;
    const raw = localStorage.getItem(getScopedIntentStorageKey(intentKey, owner));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PurchaseIntentRecord;
    if (
      parsed &&
      typeof parsed.purchaseId === 'string' &&
      typeof parsed.operationId === 'string' &&
      typeof parsed.intentInstanceId === 'string' &&
      ownershipMatches(parsed.ownership, owner)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function savePurchaseIntent(
  intent: PurchaseIntentRecord,
  options: { expectedGeneration?: number; expectedInstanceId?: string } = {}
): boolean {
  try {
    const owner = getActiveIntentOwnership();
    if (!owner || !ownershipMatches(intent.ownership, owner)) {
      return false;
    }
    const key = getScopedIntentStorageKey(intent.intentKey, owner);
    const curRaw = localStorage.getItem(key);
    if (curRaw) {
      const cur = JSON.parse(curRaw) as PurchaseIntentRecord;
      if (
        (cur.state === 'outcome_unknown' || cur.state === 'submitting' || cur.state === 'queued') &&
        (cur.operationId !== intent.operationId || cur.purchaseId !== intent.purchaseId || cur.intentInstanceId !== intent.intentInstanceId)
      ) {
        // Never allow another tab/stale flow to overwrite an unresolved or queued intent with a replacement identity
        return false;
      }
      if (options.expectedGeneration !== undefined && (cur.generation || 0) !== options.expectedGeneration) {
        return false;
      }
      if (options.expectedInstanceId !== undefined && cur.intentInstanceId !== options.expectedInstanceId) {
        return false;
      }
    }
    const nextRec: PurchaseIntentRecord = {
      ...intent,
      ownership: owner,
      generation: (curRaw ? ((JSON.parse(curRaw) as PurchaseIntentRecord).generation || 0) : 0) + 1,
      updatedAt: new Date().toISOString()
    };
    localStorage.setItem(key, JSON.stringify(nextRec));
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(PURCHASE_INTENT_CHANGED_EVENT, { detail: { intentKey: intent.intentKey } }));
    }
    return true;
  } catch {
    return false;
  }
}

export async function savePurchaseIntentLocked(
  intent: PurchaseIntentRecord,
  options: { expectedGeneration?: number; expectedInstanceId?: string } = {}
): Promise<{ ok: boolean; intent?: PurchaseIntentRecord; conflict?: boolean; error?: string }> {
  const owner = getActiveIntentOwnership();
  if (!owner || !ownershipMatches(intent.ownership, owner)) {
    return { ok: false, conflict: true, error: 'Authenticated account/store context mismatch.' };
  }
  const key = getScopedIntentStorageKey(intent.intentKey, owner);
  const locked = await withPurchaseIntentLock(`lock:${key}`, () => {
    const curRaw = localStorage.getItem(key);
    const cur = curRaw ? (JSON.parse(curRaw) as PurchaseIntentRecord) : null;
    if (cur) {
      if (
        (cur.state === 'outcome_unknown' || cur.state === 'submitting' || cur.state === 'queued') &&
        (cur.operationId !== intent.operationId || cur.purchaseId !== intent.purchaseId || cur.intentInstanceId !== intent.intentInstanceId)
      ) {
        return { ok: false, conflict: true, error: 'Another tab holds an unresolved or queued purchase intent.' };
      }
      if (options.expectedGeneration !== undefined && (cur.generation || 0) !== options.expectedGeneration) {
        return { ok: false, conflict: true, error: 'Stale purchase intent generation (updated in another tab).' };
      }
      if (options.expectedInstanceId !== undefined && cur.intentInstanceId !== options.expectedInstanceId) {
        return { ok: false, conflict: true, error: 'Purchase intent instance was superseded by another tab.' };
      }
    }
    const nextRec: PurchaseIntentRecord = {
      ...intent,
      ownership: owner,
      generation: (cur?.generation || 0) + 1,
      updatedAt: new Date().toISOString()
    };
    localStorage.setItem(key, JSON.stringify(nextRec));
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(PURCHASE_INTENT_CHANGED_EVENT, { detail: { intentKey: intent.intentKey } }));
    }
    return { ok: true, intent: nextRec };
  });
  return locked.ok ? locked.value : { ok: false, error: locked.error };
}

export function markPurchaseIntentCommitted(
  intentKey: string,
  expectedInstanceId: string
): boolean {
  try {
    const owner = getActiveIntentOwnership();
    if (!owner) return false;
    const key = getScopedIntentStorageKey(intentKey, owner);
    const curRaw = localStorage.getItem(key);
    if (!curRaw) return true;
    const cur = JSON.parse(curRaw) as PurchaseIntentRecord;
    if (cur.intentInstanceId !== expectedInstanceId) {
      return false;
    }
    localStorage.removeItem(key);
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(PURCHASE_INTENT_CHANGED_EVENT, { detail: { intentKey } }));
    }
    return true;
  } catch {
    return false;
  }
}

export function clearPurchaseIntent(
  intentKey: string,
  options: { expectedInstanceId?: string; expectedGeneration?: number; forceIfCommittedOrRejected?: boolean } = {}
): boolean {
  try {
    const owner = getActiveIntentOwnership();
    if (!owner) return false;
    const key = getScopedIntentStorageKey(intentKey, owner);
    const curRaw = localStorage.getItem(key);
    if (!curRaw) return true;
    const cur = JSON.parse(curRaw) as PurchaseIntentRecord;
    // CR01-IDEM-01-R1 / IDEM-03-R1: Shared recovery refuses clearing unresolved or queued intents before authoritative settlement.
    if (cur.state === 'outcome_unknown' || cur.state === 'submitting' || cur.state === 'queued') {
      return false;
    }
    if (options.expectedInstanceId !== undefined && cur.intentInstanceId !== options.expectedInstanceId) {
      return false;
    }
    if (options.expectedGeneration !== undefined && (cur.generation || 0) !== options.expectedGeneration) {
      return false;
    }
    localStorage.removeItem(key);
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(PURCHASE_INTENT_CHANGED_EVENT, { detail: { intentKey } }));
    }
    return true;
  } catch {
    return false;
  }
}

export function canEditPurchaseIntent(intent: PurchaseIntentRecord): boolean {
  return intent.state !== 'submitting' && intent.state !== 'outcome_unknown' && !(intent.state === 'queued');
}

export function preparePurchaseIntentForEdit(intent: PurchaseIntentRecord): {
  allowed: boolean;
  intent: PurchaseIntentRecord;
  supersededOperationId?: string;
  reason?: string;
} {
  const owner = getActiveIntentOwnership();
  if (!owner || !ownershipMatches(intent.ownership, owner)) {
    return {
      allowed: false,
      intent,
      reason: 'Purchase intent belongs to a different authenticated user or store session.'
    };
  }
  if (intent.state === 'submitting' || intent.state === 'outcome_unknown' || intent.state === 'queued') {
    return {
      allowed: false,
      intent,
      reason: 'Previous purchase submission outcome is unknown or queued in flight. Verify or reconcile existing submission before modifying.'
    };
  }
  if (intent.state === 'rejected' || intent.state === 'committed' || intent.state === 'storage_failed') {
    const nextIds = allocatePurchaseIdentities();
    return {
      allowed: true,
      supersededOperationId: intent.operationId,
      intent: {
        ...intent,
        intentInstanceId: nextIds.intentInstanceId,
        purchaseId: nextIds.purchaseId,
        operationId: nextIds.operationId,
        state: 'draft',
        lastError: undefined,
        ownership: owner,
        updatedAt: new Date().toISOString()
      }
    };
  }
  return { allowed: true, intent };
}

/**
 * Transitions persisted queued purchase intents in sync with outbox reconciliation outcomes
 * (only when the current session owns the matching operationId).
 */
export async function syncPurchaseIntentsWithOutboxOutcome(
  operationId: string,
  outcome: 'committed' | 'rejected' | 'outcome_unknown',
  error?: string
): Promise<void> {
  const owner = getActiveIntentOwnership();
  if (!owner || !operationId) return;
  for (const intentKey of ['masters_receiving', 'purchase_module'] as const) {
    const key = getScopedIntentStorageKey(intentKey, owner);
    await withPurchaseIntentLock(`lock:${key}`, () => {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const cur = JSON.parse(raw) as PurchaseIntentRecord;
        if (!ownershipMatches(cur.ownership, owner) || cur.operationId !== operationId) {
          return;
        }
        if (outcome === 'committed') {
          localStorage.removeItem(key);
        } else {
          const nextRec: PurchaseIntentRecord = {
            ...cur,
            state: outcome,
            ...(error !== undefined ? { lastError: error } : {}),
            generation: (cur.generation || 0) + 1,
            updatedAt: new Date().toISOString()
          };
          localStorage.setItem(key, JSON.stringify(nextRec));
        }
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(PURCHASE_INTENT_CHANGED_EVENT, { detail: { intentKey } }));
        }
      } catch {
        // ignore storage errors cleanly
      }
    });
  }
}

/**
 * Starts a genuinely separate purchase form ONLY from a confirmed `'queued'` intent whose
 * original operationId & payload remain safely tracked in the durable offlineSync outbox.
 * Never cancels or removes the existing queued outbox operation.
 */
export async function startSeparatePurchaseFromQueuedIntent(
  intentKey: string,
  sourceScreen: 'Masters' | 'Purchase',
  isTrackedPendingInOutbox: (operationId: string) => boolean,
  defaultProductId = ''
): Promise<{ ok: boolean; intent?: PurchaseIntentRecord; error?: string }> {
  const owner = getActiveIntentOwnership();
  if (!owner) {
    return { ok: false, error: 'Authenticated session required to start a separate purchase.' };
  }
  const key = getScopedIntentStorageKey(intentKey, owner);
  const locked = await withPurchaseIntentLock(`lock:${key}`, () => {
    const raw = localStorage.getItem(key);
    const cur = raw ? (JSON.parse(raw) as PurchaseIntentRecord) : null;
    if (!cur || !ownershipMatches(cur.ownership, owner)) {
      return { ok: false, error: 'No matching queued purchase intent found for current session.' };
    }
    if (cur.state !== 'queued') {
      return { ok: false, error: 'Only an offline-queued purchase safely persisted in outbox can spawn a separate form.' };
    }
    if (!isTrackedPendingInOutbox(cur.operationId)) {
      return { ok: false, error: 'Original queued purchase is not safely tracked in outbox; keep form locked until verification.' };
    }
    const fresh = createFreshPurchaseIntent(intentKey, sourceScreen, defaultProductId);
    localStorage.setItem(key, JSON.stringify(fresh));
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(PURCHASE_INTENT_CHANGED_EVENT, { detail: { intentKey } }));
    }
    return { ok: true, intent: fresh };
  });
  return locked.ok ? locked.value : { ok: false, error: locked.error };
}

export function applyPurchaseReceivingToStore(
  store: AdminStoreData,
  params: {
    createProduct?: boolean;
    product: AdminProduct;
    vendor: AdminVendor;
    preview: PurchasePreviewResult;
    invoiceNo?: string;
    date?: string;
    lotNo?: string;
    paymentMode?: 'CASH' | 'UPI' | 'BANK' | 'CREDIT';
    notes?: string;
    sourceScreen?: 'Masters' | 'Purchase';
    actor?: string;
    purchaseId?: string;
    operationId?: string;
  }
): {
  nextStore: AdminStoreData;
  deltaAction: AdminDeltaAction;
  deltaPayload: Record<string, unknown>;
  purchase: AdminPurchaseEntry;
  vendorPayment?: VendorPaymentRecord;
} {
  const { product, vendor, preview } = params;
  const purDate = params.date?.trim() || localTodayStr(0);
  const stamp = Date.now();
  const purId = params.purchaseId?.trim() || `pur-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  const invoiceNo = params.invoiceNo?.trim() || `PINV-${100 + (store.purchases?.length || 0) + 1}`;
  const operationId = params.operationId?.trim() || `op-pur-${purId}`;
  const lotNo = params.lotNo?.trim() || undefined;
  const notes = params.notes?.trim() || undefined;
  const paymentMode =
    params.paymentMode || (preview.dueAmount > 0 && preview.paidAmount === 0 ? 'CREDIT' : 'CASH');
  const isDirectShop = preview.targetLocation !== 'Central';

  // Ensure new product starts from 0 stock before adding received purchase qty cleanly
  const baseProd: AdminProduct = params.createProduct
    ? {
        ...product,
        centralStock: 0,
        shopStocks: {},
        currentStock: 0,
        defaultVendorId: product.defaultVendorId || vendor.id,
        defaultVendorName: product.defaultVendorName || vendor.name
      }
    : product;

  const updatedShopStocks = isDirectShop
    ? {
        ...(baseProd.shopStocks || {}),
        [preview.targetLocation]: addStock3(baseProd.shopStocks?.[preview.targetLocation] || 0, preview.totalUnitsAdded)
      }
    : { ...(baseProd.shopStocks || {}) };

  const updatedProd: AdminProduct = {
    ...baseProd,
    purchasePrice: preview.normalizedBaseCost > 0 ? Number(preview.normalizedBaseCost.toFixed(2)) : baseProd.purchasePrice,
    centralStock: !isDirectShop ? addStock3(baseProd.centralStock || 0, preview.totalUnitsAdded) : (baseProd.centralStock || 0),
    shopStocks: updatedShopStocks,
    currentStock: sumShopStocks(updatedShopStocks)
  };

  const nextProducts = params.createProduct
    ? [...store.products, updatedProd]
    : store.products.map(p => (p.id === updatedProd.id ? updatedProd : p));

  const updatedVendor: AdminVendor = {
    ...vendor,
    totalPurchased: fromPaise(toPaise(vendor.totalPurchased || 0) + toPaise(preview.totalAmount)),
    totalPaid: fromPaise(toPaise(vendor.totalPaid || 0) + toPaise(preview.paidAmount)),
    balanceDue: fromPaise(toPaise(vendor.balanceDue || 0) + toPaise(preview.dueAmount))
  };

  const purchase: AdminPurchaseEntry = {
    id: purId,
    invoiceNo,
    date: purDate,
    vendorId: vendor.id,
    vendorName: vendor.name,
    productId: updatedProd.id,
    productName: updatedProd.name,
    packType: preview.packType,
    selectedUnit: preview.selectedUnit,
    packCount: preview.packCount,
    unitsPerPack: preview.unitsPerPack,
    totalUnitsAdded: preview.totalUnitsAdded,
    costPerUnit: preview.normalizedBaseCost,
    selectedUnitCost: preview.costPerSelectedUnit,
    subtotalAmount: preview.subtotalAmount,
    taxAmount: preview.taxAmount,
    otherCharges: preview.otherCharges,
    totalAmount: preview.totalAmount,
    paidAmount: preview.paidAmount,
    paymentMode,
    paymentStatus: preview.paymentStatus,
    targetLocation: preview.targetLocation,
    ...(lotNo ? { lotNo } : {}),
    ...(notes ? { notes } : {}),
    ...(params.actor ? { createdBy: params.actor } : {}),
    sourceScreen: params.sourceScreen || 'Purchase',
    operationId,
    ...(preview.variantId ? { variantId: preview.variantId } : {})
  };

  let vendorPayment: VendorPaymentRecord | undefined;
  if (preview.paidAmount > 0) {
    const vpMethod: VendorPaymentRecord['method'] =
      paymentMode === 'UPI' || paymentMode === 'BANK' ? paymentMode : 'CASH';
    vendorPayment = {
      id: `vpay-${purId}`,
      date: purDate,
      vendorId: vendor.id,
      vendorName: vendor.name,
      purchaseId: purId,
      amount: preview.paidAmount,
      method: vpMethod,
      paymentPhase: 'UPFRONT',
      balanceAfter: updatedVendor.balanceDue,
      note: `Upfront payment against purchase ${invoiceNo}`,
      ...(params.actor ? { createdBy: params.actor } : {}),
      operationId
    };
  }

  let nextBatches = store.stockBatches || [];
  if (lotNo) {
    const existingBatchIdx = nextBatches.findIndex(
      b =>
        b.productId === updatedProd.id &&
        b.locationId === preview.targetLocation &&
        b.batchNo.toLowerCase() === lotNo.toLowerCase() &&
        b.status !== 'Written Off'
    );
    if (existingBatchIdx >= 0) {
      nextBatches = nextBatches.map((b, i) =>
        i === existingBatchIdx
          ? {
              ...b,
              qty: addStock3(b.qty, preview.totalUnitsAdded),
              unitCost: preview.normalizedBaseCost,
              sourceGrnNo: invoiceNo
            }
          : b
      );
    } else {
      const batchRec: StockBatchRecord = {
        id: `batch-${stamp}-${Math.random().toString(36).slice(2, 5)}`,
        batchNo: lotNo,
        productId: updatedProd.id,
        productName: updatedProd.name,
        locationId: preview.targetLocation,
        binCode: preview.targetLocation === 'Central' ? 'HQ-RCV' : `${preview.targetLocation}-RCV`,
        qty: preview.totalUnitsAdded,
        unit: updatedProd.unit,
        unitCost: preview.normalizedBaseCost,
        sourceGrnNo: invoiceNo,
        status: 'Active'
      };
      nextBatches = [batchRec, ...nextBatches];
    }
  }

  const mvRec: StockMovementRecord = {
    id: `mv-local-${stamp}`,
    movementType: 'PURCHASE_INWARD',
    productId: updatedProd.id,
    fromLocation: `SUPPLIER:${vendor.id}`,
    toLocation: preview.targetLocation === 'Central' ? 'HQ' : preview.targetLocation,
    qty: preview.totalUnitsAdded,
    referenceId: purId,
    ...(lotNo ? { lotNo } : {}),
    actor: params.actor || 'ADMIN',
    note: notes || `Purchase Inward #${invoiceNo}`,
    movementDate: purDate,
    createdAt: new Date().toISOString()
  };

  const nextStore: AdminStoreData = {
    ...store,
    products: nextProducts,
    vendors: store.vendors.map(v => (v.id === updatedVendor.id ? updatedVendor : v)),
    purchases: [purchase, ...(store.purchases || [])],
    ...(vendorPayment ? { vendorPayments: [vendorPayment, ...(store.vendorPayments || [])] } : {}),
    stockBatches: nextBatches,
    stockMovements: [mvRec, ...(store.stockMovements || [])]
  };

  const deltaPayload: Record<string, unknown> = {
    operationId,
    ...(params.createProduct ? { createProduct: true } : {}),
    sourceScreen: params.sourceScreen || 'Purchase',
    ...(params.createProduct
      ? { product: { ...baseProd, shopStocks: {}, centralStock: 0, currentStock: 0 } }
      : {}),
    purchase
  };

  return {
    nextStore,
    deltaAction: 'purchase_inward',
    deltaPayload,
    purchase,
    vendorPayment
  };
}

export type TransferRouteKind = 'HQ_TO_SHOP' | 'SHOP_TO_SHOP' | 'SHOP_TO_HQ';

export interface UnifiedTransferPlan {
  ok: boolean;
  error?: string;
  routeKind?: TransferRouteKind;
  fromLocation: 'Central' | string;
  toLocation: 'Central' | string;
  fromLabel: string;
  toLabel: string;
  qtyBase: number;
  selectedQty: number;
  selectedUnit: string;
  sourceBefore: number;
  sourceAfter: number;
  destBefore: number;
  destAfter: number;
  totalBefore: number;
  totalAfter: number;
  lotNo?: string;
}

export function computeUnifiedTransferPlan(params: {
  product: AdminProduct;
  shops: ShopProfile[];
  baseUnits?: AdminBaseUnit[];
  batches?: StockBatchRecord[];
  fromLocation: 'Central' | string;
  toLocation: 'Central' | string;
  qtyInput: string | number;
  inputMode: 'BASE' | 'PACK';
  lotNo?: string;
}): UnifiedTransferPlan {
  const { product, shops, fromLocation, toLocation, inputMode } = params;
  const baseUnit = (product.unit || 'Nos').trim() || 'Nos';
  const usePack = inputMode === 'PACK' && supportsPackMode(product, params.baseUnits);
  const baseFam = getUomFamily(baseUnit, params.baseUnits, product.baseUnitId, baseUnit);
  const selectedUnit = usePack
    ? (baseFam === 'weight' ? 'Bag' : baseFam === 'volume' ? 'Can' : 'Box')
    : baseUnit;
  const packFactor = usePack ? Math.max(1, Number(product.boxSize) || 1) : 1;

  const locLabel = (loc: string) => {
    if (loc === 'Central' || loc === 'HQ') return 'HQ Warehouse';
    const sh = shops.find(s => s.id === loc);
    return sh ? `${sh.code} · ${sh.name}` : loc;
  };
  const getLocStock = (loc: string) =>
    loc === 'Central' || loc === 'HQ'
      ? roundStock3(Number(product.centralStock) || 0)
      : roundStock3(Number(product.shopStocks?.[loc]) || 0);

  const srcBefore = getLocStock(fromLocation);
  const dstBefore = getLocStock(toLocation);
  const totalBefore = addStock3(Number(product.centralStock) || 0, sumShopStocks(product.shopStocks));

  const fail = (error: string): UnifiedTransferPlan => ({
    ok: false,
    error,
    fromLocation,
    toLocation,
    fromLabel: locLabel(fromLocation),
    toLabel: locLabel(toLocation),
    qtyBase: 0,
    selectedQty: Number(params.qtyInput) || 0,
    selectedUnit,
    sourceBefore: srcBefore,
    sourceAfter: srcBefore,
    destBefore: dstBefore,
    destAfter: dstBefore,
    totalBefore,
    totalAfter: totalBefore,
    lotNo: params.lotNo?.trim() || undefined
  });

  if (fromLocation === toLocation) {
    return fail('Source and destination locations must be different.');
  }
  const validateLoc = (loc: string, role: string): string | null => {
    if (loc === 'Central') return null;
    const sh = shops.find(s => s.id === loc);
    if (!sh) return `Select a valid ${role} location.`;
    if (String(sh.status || 'Active').toLowerCase() !== 'active') {
      return `${sh.code} (${role}) is inactive.`;
    }
    return null;
  };
  const srcErr = validateLoc(fromLocation, 'source');
  if (srcErr) return fail(srcErr);
  const dstErr = validateLoc(toLocation, 'destination');
  if (dstErr) return fail(dstErr);

  const rawNum = Number(params.qtyInput);
  if (!Number.isFinite(rawNum) || rawNum <= 0) {
    return fail('Enter a transfer quantity greater than 0.');
  }
  if (!isDecimalUnit(selectedUnit, params.baseUnits, product.baseUnitId) && Math.abs(rawNum - Math.round(rawNum)) >= 1e-6) {
    return fail(`${selectedUnit} must be transferred in whole numbers.`);
  }
  const qtyBaseRaw = rawNum * packFactor;
  const qtyBaseMilli = Math.round(qtyBaseRaw * 1000);
  if (Math.abs(qtyBaseRaw * 1000 - qtyBaseMilli) > 0.001 || qtyBaseMilli <= 0) {
    return fail(`Transfer quantity exceeds 3-decimal ${baseUnit} precision.`);
  }
  const qtyBase = fromMilliUnits(qtyBaseMilli);
  if (!isDecimalUnit(baseUnit, params.baseUnits, product.baseUnitId) && qtyBaseMilli % 1000 !== 0) {
    return fail(`Fractional ${baseUnit} transfers are not allowed.`);
  }
  if (qtyBaseMilli > toMilliUnits(srcBefore)) {
    return fail(`Insufficient stock at ${locLabel(fromLocation)}: available ${srcBefore} ${baseUnit}, requested ${qtyBase} ${baseUnit}.`);
  }

  const lotClean = params.lotNo?.trim() || '';
  if (lotClean) {
    const matchingLots = (params.batches || []).filter(
      b =>
        b.productId === product.id &&
        b.locationId === fromLocation &&
        b.batchNo.toLowerCase() === lotClean.toLowerCase() &&
        b.status !== 'Written Off' &&
        toMilliUnits(b.qty) > 0
    );
    const lotAvail = matchingLots.reduce((s, b) => addStock3(s, b.qty), 0);
    if (matchingLots.length === 0 || qtyBaseMilli > toMilliUnits(lotAvail)) {
      return fail(`Lot/Batch "${lotClean}" only has ${lotAvail} ${baseUnit} at ${locLabel(fromLocation)}.`);
    }
  }

  const routeKind: TransferRouteKind =
    fromLocation === 'Central'
      ? 'HQ_TO_SHOP'
      : toLocation === 'Central'
        ? 'SHOP_TO_HQ'
        : 'SHOP_TO_SHOP';

  const srcAfter = subStock3(srcBefore, qtyBase);
  const dstAfter = addStock3(dstBefore, qtyBase);
  return {
    ok: true,
    routeKind,
    fromLocation,
    toLocation,
    fromLabel: locLabel(fromLocation),
    toLabel: locLabel(toLocation),
    qtyBase,
    selectedQty: roundStock3(rawNum),
    selectedUnit,
    sourceBefore: srcBefore,
    sourceAfter: srcAfter,
    destBefore: dstBefore,
    destAfter: dstAfter,
    totalBefore,
    totalAfter: totalBefore,
    ...(lotClean ? { lotNo: lotClean } : {})
  };
}

export function applyUnifiedTransferToStore(
  store: AdminStoreData,
  params: {
    product: AdminProduct;
    plan: UnifiedTransferPlan;
    date?: string;
    note?: string;
    actor?: string;
  }
): {
  nextStore: AdminStoreData;
  deltaAction: AdminDeltaAction;
  deltaPayload: Record<string, unknown>;
  refNo: string;
} {
  const { product, plan } = params;
  const date = params.date?.trim() || localTodayStr(0);
  const stamp = Date.now();
  const note = params.note?.trim() || '';
  const actor = params.actor || 'ADMIN';

  // Update local stock balances
  let nextCentral = Number(product.centralStock) || 0;
  const nextShops = { ...(product.shopStocks || {}) };
  if (plan.fromLocation === 'Central') {
    nextCentral = plan.sourceAfter;
  } else {
    nextShops[plan.fromLocation] = plan.sourceAfter;
  }
  if (plan.toLocation === 'Central') {
    nextCentral = plan.destAfter;
  } else {
    nextShops[plan.toLocation] = plan.destAfter;
  }
  const updatedProduct: AdminProduct = {
    ...product,
    centralStock: nextCentral,
    shopStocks: nextShops,
    currentStock: sumShopStocks(nextShops)
  };

  // Deterministically move tracked lots only if present
  let nextBatches = [...(store.stockBatches || [])];
  if (nextBatches.length > 0) {
    let remMilli = toMilliUnits(plan.qtyBase);
    const eligible = nextBatches
      .map((b, idx) => ({ b, idx }))
      .filter(
        ({ b }) =>
          b.productId === product.id &&
          b.locationId === plan.fromLocation &&
          b.status !== 'Written Off' &&
          toMilliUnits(b.qty) > 0 &&
          (!plan.lotNo || b.batchNo.toLowerCase() === plan.lotNo.toLowerCase())
      )
      .sort((a, b) => a.b.batchNo.localeCompare(b.b.batchNo));

    for (const { idx } of eligible) {
      if (remMilli <= 0) break;
      const srcBatch = nextBatches[idx];
      const availMilli = toMilliUnits(srcBatch.qty);
      const takeMilli = Math.min(availMilli, remMilli);
      if (takeMilli <= 0) continue;
      nextBatches[idx] = { ...srcBatch, qty: fromMilliUnits(availMilli - takeMilli) };
      remMilli -= takeMilli;

      const dstIdx = nextBatches.findIndex(
        db =>
          db.productId === product.id &&
          db.locationId === plan.toLocation &&
          db.batchNo.toLowerCase() === srcBatch.batchNo.toLowerCase() &&
          db.status !== 'Written Off'
      );
      if (dstIdx >= 0) {
        const prevDstQty = nextBatches[dstIdx].qty;
        const prevDstCost = Number(nextBatches[dstIdx].unitCost || 0);
        const addQty = fromMilliUnits(takeMilli);
        const srcCost = Number(srcBatch.unitCost || 0);
        const mergedQty = addStock3(prevDstQty, addQty);
        const nextUnitCost =
          mergedQty > 0 && (prevDstCost > 0 || srcCost > 0)
            ? Number((((prevDstQty * prevDstCost) + (addQty * srcCost)) / mergedQty).toFixed(6))
            : prevDstCost;
        nextBatches[dstIdx] = {
          ...nextBatches[dstIdx],
          qty: mergedQty,
          unitCost: nextUnitCost
        };
      } else {
        nextBatches.push({
          ...srcBatch,
          id: `batch-${stamp}-${Math.random().toString(36).slice(2, 5)}`,
          locationId: plan.toLocation,
          binCode: plan.toLocation === 'Central' ? 'HQ-RET' : `${plan.toLocation}-RCV`,
          qty: fromMilliUnits(takeMilli),
          status: 'Active'
        });
      }
    }
  }

  if (plan.routeKind === 'HQ_TO_SHOP') {
    const destShop = store.shops.find(s => s.id === plan.toLocation);
    const allocId = `alloc-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
    const alloc: StockAllocationRecord = {
      id: allocId,
      date,
      fromLocation: 'HQ Warehouse',
      toShopId: plan.toLocation,
      toShopName: destShop?.name || plan.toLabel,
      productId: product.id,
      productName: product.name,
      qty: plan.qtyBase,
      unitLabel: product.unit,
      note: note || 'HQ Warehouse Transfer'
    };
    const mvRec: StockMovementRecord = {
      id: `mv-alloc-${stamp}`,
      movementType: 'ALLOCATE',
      productId: product.id,
      fromLocation: 'HQ',
      toLocation: plan.toLocation,
      qty: plan.qtyBase,
      referenceId: allocId,
      ...(plan.lotNo ? { lotNo: plan.lotNo } : {}),
      actor,
      note: alloc.note,
      movementDate: date,
      createdAt: new Date().toISOString()
    };
    const nextStore: AdminStoreData = {
      ...store,
      products: store.products.map(p => (p.id === product.id ? updatedProduct : p)),
      allocations: [alloc, ...(store.allocations || [])],
      stockBatches: nextBatches,
      stockMovements: [mvRec, ...(store.stockMovements || [])]
    };
    return {
      nextStore,
      deltaAction: 'allocate_stock',
      deltaPayload: {
        operationId: `op-${allocId}`,
        productId: product.id,
        centralStock: updatedProduct.centralStock,
        currentStock: updatedProduct.currentStock,
        shopStocks: updatedProduct.shopStocks,
        allocations: [{ ...alloc, ...(plan.lotNo ? { lotNo: plan.lotNo } : {}) }]
      },
      refNo: `ALLOC-${allocId.slice(-6).toUpperCase()}`
    };
  }

  if (plan.routeKind === 'SHOP_TO_HQ') {
    const retId = `ret-hq-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
    const alloc: StockAllocationRecord = {
      id: retId,
      date,
      fromLocation: plan.fromLocation,
      toShopId: 'Central',
      toShopName: 'HQ Warehouse',
      productId: product.id,
      productName: product.name,
      qty: plan.qtyBase,
      unitLabel: product.unit,
      note: note || 'Shop → HQ stock return'
    };
    const mvRec: StockMovementRecord = {
      id: `mv-ret-${stamp}`,
      movementType: 'SHOP_TO_HQ_RETURN',
      productId: product.id,
      fromLocation: plan.fromLocation,
      toLocation: 'HQ',
      qty: plan.qtyBase,
      referenceId: retId,
      ...(plan.lotNo ? { lotNo: plan.lotNo } : {}),
      actor,
      note: alloc.note,
      movementDate: date,
      createdAt: new Date().toISOString()
    };
    const nextStore: AdminStoreData = {
      ...store,
      products: store.products.map(p => (p.id === product.id ? updatedProduct : p)),
      allocations: [alloc, ...(store.allocations || [])],
      stockBatches: nextBatches,
      stockMovements: [mvRec, ...(store.stockMovements || [])]
    };
    return {
      nextStore,
      deltaAction: 'return_to_hq',
      deltaPayload: {
        operationId: `op-${retId}`,
        id: retId,
        date,
        productId: product.id,
        shopId: plan.fromLocation,
        qty: plan.qtyBase,
        note: alloc.note,
        ...(plan.lotNo ? { lotNo: plan.lotNo } : {})
      },
      refNo: `RET-${retId.slice(-6).toUpperCase()}`
    };
  }

  // SHOP_TO_SHOP direct Admin transfer
  const fromShop = store.shops.find(s => s.id === plan.fromLocation);
  const toShop = store.shops.find(s => s.id === plan.toLocation);
  const trId = `ist-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  const trNo = `IST-${100 + (store.shopTransfers?.length || 0) + 1}`;
  const tr: ShopTransferRecord = {
    id: trId,
    transferNo: trNo,
    date,
    fromShopId: plan.fromLocation,
    fromShopName: fromShop?.name || plan.fromLabel,
    toShopId: plan.toLocation,
    toShopName: toShop?.name || plan.toLabel,
    productId: product.id,
    productName: product.name,
    qty: plan.qtyBase,
    unitLabel: product.unit,
    status: 'Received',
    reason: note || 'Direct Admin Shop-to-Shop Transfer',
    items: [
      {
        productId: product.id,
        code: product.code,
        productName: product.name,
        qty: plan.qtyBase,
        receivedQty: plan.qtyBase,
        unitLabel: product.unit,
        unitRate: product.rate || 0,
        lineValue: Number(((product.rate || 0) * plan.qtyBase).toFixed(2))
      }
    ],
    dispatchedBy: actor,
    dispatchedAt: new Date().toISOString(),
    receivedBy: actor,
    receivedAt: new Date().toISOString()
  };
  const mvShopTransfer: StockMovementRecord = {
    id: `mv-st-${stamp}`,
    movementType: 'SHOP_TO_SHOP',
    productId: product.id,
    fromLocation: plan.fromLocation,
    toLocation: plan.toLocation,
    qty: plan.qtyBase,
    referenceId: trId,
    ...(plan.lotNo ? { lotNo: plan.lotNo } : {}),
    actor,
    note: tr.reason,
    movementDate: date,
    createdAt: new Date().toISOString()
  };
  const nextStore: AdminStoreData = {
    ...store,
    products: store.products.map(p => (p.id === product.id ? updatedProduct : p)),
    shopTransfers: [tr, ...(store.shopTransfers || [])],
    stockBatches: nextBatches,
    stockMovements: [mvShopTransfer, ...(store.stockMovements || [])]
  };
  return {
    nextStore,
    deltaAction: 'shop_transfer',
    deltaPayload: {
      operationId: `op-${trId}`,
      operation: 'direct',
      transfer: { ...tr, ...(plan.lotNo ? { lotNo: plan.lotNo } : {}) }
    },
    refNo: trNo
  };
}
