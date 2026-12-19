/**
 * HQ Warehouse -> Shop stock allocation planner (pure, unit-tested).
 *
 * All math is done in integer milli-units (3 decimals) so that splits never
 * create or lose stock (e.g. 10 Nos / 3 shops = 4 / 3 / 3, 1 Kg / 3 = 0.334 / 0.333 / 0.333).
 */
import type { AdminProduct, AdminStoreData, ShopProfile, StockAllocationRecord } from './shopStore';
import { sumShopStocks } from './uom';

export type AllocationInputMode = 'PACK' | 'BASE';
export const ALL_SHOPS_TARGET = '__ALL__';

const DECIMAL_UNIT_RE = /^(kg|kgs|kilo|kilogram|g|gm|gms|gram|grams|ltr|ltrs|l|lt|litre|liter|litres|liters|ml)$/i;

/** Units that may be split into decimals (weight / volume). Everything else (Nos, Pcs, Box...) is whole-number only. */
export function isDecimalUnit(unit: string | undefined | null): boolean {
  return DECIMAL_UNIT_RE.test(String(unit || '').trim());
}

const toMilli = (v: number): number => Math.round(v * 1000);
const fromMilli = (m: number): number => Math.round(m) / 1000;

export interface AllocationShare {
  shopId: string;
  shopCode: string;
  shopName: string;
  qty: number;     // base units
  before: number;  // shop stock before
  after: number;   // shop stock after
}

export interface AllocationPlanOk {
  ok: true;
  totalBaseQty: number;
  hqBefore: number;
  hqAfter: number;
  shares: AllocationShare[];
  unit: string;
}

export interface AllocationPlanError {
  ok: false;
  error: string;
}

export type AllocationPlan = AllocationPlanOk | AllocationPlanError;

/** True when the product offers a "Boxes (x N)" entry mode. */
export function supportsPackMode(product: Pick<AdminProduct, 'boxSize'>): boolean {
  return Number(product.boxSize) > 1;
}

export function computeAllocationPlan(params: {
  product: AdminProduct;
  shops: ShopProfile[];
  targetShopId: string; // a shop id or ALL_SHOPS_TARGET
  qtyInput: string | number;
  inputMode: AllocationInputMode;
}): AllocationPlan {
  const { product, shops, targetShopId, inputMode } = params;
  const raw = typeof params.qtyInput === 'number' ? params.qtyInput : String(params.qtyInput ?? '').trim();
  if (raw === '' || raw === null) {
    return { ok: false, error: 'Enter a quantity to send.' };
  }
  const qty = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(qty) || qty <= 0) {
    return { ok: false, error: 'Quantity must be a number greater than 0.' };
  }

  const unit = product.unit || 'Nos';
  const decimalAllowed = isDecimalUnit(unit);
  const usePack = inputMode === 'PACK' && supportsPackMode(product);
  if (usePack && toMilli(qty) % 1000 !== 0) {
    return { ok: false, error: 'Enter whole boxes only (e.g. 1, 2, 3). Use the base unit for loose quantity.' };
  }

  const totalMilli = toMilli(usePack ? qty * Number(product.boxSize) : qty);
  if (totalMilli <= 0) {
    return { ok: false, error: 'Quantity must be greater than 0.' };
  }
  if (!decimalAllowed && totalMilli % 1000 !== 0) {
    return { ok: false, error: `${unit} must be a whole number (no decimals).` };
  }

  const hqMilli = toMilli(Number(product.centralStock) || 0);
  if (totalMilli > hqMilli) {
    return {
      ok: false,
      error: `Only ${fromMilli(hqMilli)} ${unit} available in HQ Warehouse. You tried to send ${fromMilli(totalMilli)} ${unit}.`
    };
  }

  let targets: ShopProfile[];
  if (targetShopId === ALL_SHOPS_TARGET) {
    const active = shops.filter(s => s.status === 'Active');
    targets = active.length > 0 ? active : shops;
  } else {
    const shop = shops.find(s => s.id === targetShopId);
    if (!shop) {
      return { ok: false, error: 'Select a valid shop.' };
    }
    if (shop.status === 'Inactive') {
      return { ok: false, error: `${shop.code} is inactive. Activate the shop in Settings first.` };
    }
    targets = [shop];
  }
  if (targets.length === 0) {
    return { ok: false, error: 'No shops available. Add a shop in Settings first.' };
  }

  // Split in the smallest indivisible step: 1000 milli (1 unit) for whole units, 1 milli for decimal units.
  const step = decimalAllowed ? 1 : 1000;
  const totalSteps = Math.round(totalMilli / step);
  const baseSteps = Math.floor(totalSteps / targets.length);
  let remainder = totalSteps - baseSteps * targets.length;

  const shares: AllocationShare[] = [];
  for (const shop of targets) {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    const shareMilli = (baseSteps + extra) * step;
    if (shareMilli <= 0) continue;
    const beforeMilli = toMilli(Number(product.shopStocks?.[shop.id]) || 0);
    shares.push({
      shopId: shop.id,
      shopCode: shop.code,
      shopName: shop.name,
      qty: fromMilli(shareMilli),
      before: fromMilli(beforeMilli),
      after: fromMilli(beforeMilli + shareMilli)
    });
  }

  return {
    ok: true,
    totalBaseQty: fromMilli(totalMilli),
    hqBefore: fromMilli(hqMilli),
    hqAfter: fromMilli(hqMilli - totalMilli),
    shares,
    unit
  };
}

let allocSeq = 0;
function newAllocationId(idx: number): string {
  allocSeq = (allocSeq + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `alloc-${Date.now()}-${allocSeq}-${idx}-${rand}`;
}

/** Applies a validated plan to the admin store (optimistic UI) and returns the delta payload records. */
export function applyAllocationPlanToStore(
  store: AdminStoreData,
  product: AdminProduct,
  plan: AllocationPlanOk,
  params: { date: string; note?: string }
): { store: AdminStoreData; updatedProduct: AdminProduct; allocations: StockAllocationRecord[] } {
  const isSplit = plan.shares.length > 1;
  const note = (params.note || '').trim()
    || (isSplit ? `Equal split (${plan.totalBaseQty} ${plan.unit} ÷ ${plan.shares.length} shops)` : 'Admin HQ allocation');

  const nextShopStocks: Record<string, number> = { ...(product.shopStocks || {}) };
  const allocations: StockAllocationRecord[] = plan.shares.map((sh, idx) => {
    nextShopStocks[sh.shopId] = sh.after;
    return {
      id: newAllocationId(idx),
      date: params.date,
      fromLocation: 'HQ Warehouse',
      toShopId: sh.shopId,
      toShopName: sh.shopName,
      productId: product.id,
      productName: product.name,
      qty: sh.qty,
      unitLabel: plan.unit,
      note
    };
  });

  const updatedProduct: AdminProduct = {
    ...product,
    centralStock: plan.hqAfter,
    shopStocks: nextShopStocks,
    currentStock: sumShopStocks(nextShopStocks)
  };

  return {
    store: {
      ...store,
      products: (store.products || []).map(p => (p.id === product.id ? updatedProduct : p)),
      allocations: [...allocations, ...(store.allocations || [])]
    },
    updatedProduct,
    allocations
  };
}
