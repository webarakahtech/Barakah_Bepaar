/**
 * HQ Warehouse -> Shop stock allocation planner (pure, unit-tested).
 *
 * All input parsing uses BigInt integer milli-units against the MySQL DECIMAL(12,3)
 * schema limit BEFORE converting to JS Numbers, preventing IEEE-754 precision loss
 * and ensuring splits never create or lose stock.
 */
import type { AdminBaseUnit, AdminProduct, AdminStoreData, ShopProfile, StockAllocationRecord } from './shopStore';
import { getUomFamily, isPackContainerUnit, MAX_SCHEMA_STOCK_MILLI, sumShopStocks } from './uom';

export type AllocationInputMode = 'PACK' | 'BASE';
export const ALL_SHOPS_TARGET = '__ALL__';

const DECIMAL_UNIT_RE = /^(kg|kgs|kilo|kilogram|kilograms|g|gm|gms|gram|grams|mg|milligram|milligrams|ltr|ltrs|l|lt|litre|liter|litres|liters|ml|millilitre|milliliter|millilitres|milliliters)$/i;
const MAX_SCHEMA_MILLI_BIG = BigInt(MAX_SCHEMA_STOCK_MILLI);
const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);

/** Units that may be split into decimals (weight / volume). Everything else (Nos, Pcs, Box...) is whole-number only. */
export function isDecimalUnit(
  unit: string | undefined | null,
  baseUnits?: AdminBaseUnit[],
  baseUnitId?: string
): boolean {
  const clean = String(unit || '').trim();
  if (!clean) return false;
  if (DECIMAL_UNIT_RE.test(clean)) return true;
  if (baseUnits && baseUnits.length > 0) {
    const fam = getUomFamily(clean, baseUnits, baseUnitId, clean);
    if (fam === 'weight' || fam === 'volume') return true;
  }
  return false;
}

const toMilli = (v: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000);
};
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
  requestedPackCount?: number;
  hqBefore: number;
  hqAfter: number;
  targetShopCount: number;
  shares: AllocationShare[];
  unit: string;
}

export interface AllocationPlanError {
  ok: false;
  error: string;
}

export type AllocationPlan = AllocationPlanOk | AllocationPlanError;

/**
 * True when the product is stored in loose/count base units (e.g. Nos, Kg) while also
 * tracking a secondary box/bag pack size (boxSize > 1). Un-normalized pack Masters
 * (unit = 'Box' | 'Bag' | 'Pack' | 'Dozen') already count whole boxes natively, so
 * enabling PACK mode on them would double-multiply by boxSize.
 */
export function supportsPackMode(
  product: Pick<AdminProduct, 'unit' | 'boxSize' | 'baseUnitId'>,
  baseUnits?: AdminBaseUnit[]
): boolean {
  const box = Number(product.boxSize);
  if (!Number.isFinite(box) || box <= 1 || isPackContainerUnit(product.unit, baseUnits, product.baseUnitId, product.unit)) {
    return false;
  }
  // Whole-number units (Nos) cannot split a fractional box cleanly without breaking unit conservation
  return isDecimalUnit(product.unit, baseUnits, product.baseUnitId) || Math.abs(box - Math.round(box)) < 1e-6;
}

/**
 * Parses a decimal input string directly into exact BigInt milli-units without
 * invoking unsafe floating-point conversion first.
 */
export function parseAllocationQtyToSafeMilli(params: {
  rawInput: string | number;
  unit: string;
  decimalAllowed: boolean;
  usePack: boolean;
  boxSize: number;
  hqMilli: number;
}): { ok: true; totalMilli: number; rawQtyNumber: number } | { ok: false; error: string } {
  const { unit, decimalAllowed, usePack, boxSize, hqMilli } = params;
  const rawStr = (typeof params.rawInput === 'number'
    ? (Number.isFinite(params.rawInput) && !/[eE]/.test(String(params.rawInput))
      ? String(params.rawInput)
      : '')
    : String(params.rawInput ?? '')).trim();

  if (typeof params.rawInput === 'number' && !Number.isFinite(params.rawInput)) {
    return { ok: false, error: 'Quantity must be a positive number.' };
  }
  if (typeof params.rawInput === 'number' && /[eE]/.test(String(params.rawInput))) {
    const num = params.rawInput;
    if (num <= 0) {
      return { ok: false, error: 'Quantity must be a positive number.' };
    }
    if (num > MAX_SCHEMA_STOCK_MILLI / 1000) {
      return {
        ok: false,
        error: `Quantity exceeds the supported limit (max 999,999,999.999 ${unit}). Available in HQ: ${fromMilli(hqMilli)} ${unit}.`
      };
    }
    if (!decimalAllowed && Math.abs(num - Math.trunc(num)) > 1e-9) {
      return { ok: false, error: `${unit} must be a whole number (no decimals).` };
    }
    const fixedStr = decimalAllowed && !usePack ? num.toFixed(3).replace(/\.?0+$/, '') : String(Math.trunc(num));
    if (Math.abs(num - Number(fixedStr)) > 1e-9) {
      return { ok: false, error: `${unit} supports at most 3 decimal places (e.g. 0.250).` };
    }
    return parseAllocationQtyToSafeMilli({ ...params, rawInput: fixedStr });
  }

  if (rawStr === '') {
    return { ok: false, error: 'Enter a quantity to send.' };
  }

  // Strictly accept digits and optional single dot — blocks scientific notation ("1e5"), hex ("0x10"), NaN, Infinity, signs, pasted letters.
  if (!/^\d+(\.\d+)?$/.test(rawStr)) {
    return { ok: false, error: 'Quantity must be a positive number.' };
  }
  if (usePack && !/^\d+$/.test(rawStr)) {
    return { ok: false, error: 'Enter whole boxes only (e.g. 1, 2, 3). Switch to base unit for loose quantity.' };
  }
  if (!decimalAllowed && !/^\d+$/.test(rawStr)) {
    return { ok: false, error: `${unit} must be a whole number (no decimals).` };
  }
  if (decimalAllowed && !usePack && !/^\d+(\.\d{1,3})?$/.test(rawStr)) {
    return { ok: false, error: `${unit} supports at most 3 decimal places (e.g. 0.250).` };
  }

  const [wholeRaw, fracRaw = ''] = rawStr.split('.');
  const wholeTrimmed = wholeRaw.replace(/^0+/, '') || '0';
  const qtyMilliBig = BigInt(wholeTrimmed) * 1000n + BigInt(fracRaw.padEnd(3, '0'));
  if (qtyMilliBig <= 0n) {
    return { ok: false, error: 'Quantity must be a number greater than 0.' };
  }

  // Prevent BigInt multiplication overflow: boxSize itself must be finite positive integer/3-decimal
  const numBox = Number(boxSize);
  if (usePack && (!Number.isFinite(numBox) || numBox <= 0 || numBox > MAX_SCHEMA_STOCK_MILLI / 1000)) {
    return { ok: false, error: 'Invalid pack conversion size.' };
  }
  const safeBoxMilliBig = usePack ? BigInt(Math.round(numBox * 1000)) : 1000n;
  if (safeBoxMilliBig <= 0n) {
    return { ok: false, error: 'Invalid pack conversion size.' };
  }
  if (usePack && !decimalAllowed && safeBoxMilliBig % 1000n !== 0n) {
    return { ok: false, error: `Pack size for ${unit} must be a whole number.` };
  }
  // totalMilli = (qtyMilli * safeBoxMilli) / 1000 when usePack; integer boxSize -> exact BigInt multiplication
  const rawTotalNumerator = usePack ? qtyMilliBig * safeBoxMilliBig : qtyMilliBig * 1000n;
  if (usePack && rawTotalNumerator % 1000n !== 0n) {
    return { ok: false, error: 'Pack conversion produced unsupported decimal precision.' };
  }
  const totalMilliBig = rawTotalNumerator / 1000n;

  if (totalMilliBig > MAX_SCHEMA_MILLI_BIG || totalMilliBig > MAX_SAFE_INT_BIG) {
    return {
      ok: false,
      error: `Quantity exceeds the supported limit. Available in HQ: ${fromMilli(hqMilli)} ${unit}.`
    };
  }

  const rawQtySafe = qtyMilliBig <= MAX_SAFE_INT_BIG ? Number(qtyMilliBig) / 1000 : 0;
  return { ok: true, totalMilli: Number(totalMilliBig), rawQtyNumber: rawQtySafe };
}

export function computeAllocationPlan(params: {
  product: AdminProduct;
  shops: ShopProfile[];
  targetShopId: string; // a shop id or ALL_SHOPS_TARGET
  qtyInput: string | number;
  inputMode: AllocationInputMode;
}): AllocationPlan {
  const { product, shops, targetShopId, inputMode } = params;
  const unit = product.unit || 'Nos';
  const decimalAllowed = isDecimalUnit(unit);
  const usePack = inputMode === 'PACK' && supportsPackMode(product);

  const rawCentral = Number(product.centralStock) || 0;
  if (!Number.isFinite(rawCentral) || rawCentral < 0 || rawCentral > MAX_SCHEMA_STOCK_MILLI / 1000) {
    return { ok: false, error: 'HQ Warehouse stock balance exceeds supported limits.' };
  }
  const hqMilli = toMilli(rawCentral);

  const parsed = parseAllocationQtyToSafeMilli({
    rawInput: params.qtyInput,
    unit,
    decimalAllowed,
    usePack,
    boxSize: Number(product.boxSize) || 1,
    hqMilli
  });
  if (!parsed.ok) {
    return parsed;
  }

  const totalMilli = parsed.totalMilli;
  if (totalMilli > hqMilli) {
    return {
      ok: false,
      error: `Only ${fromMilli(hqMilli)} ${unit} available in HQ Warehouse. You tried to send ${fromMilli(totalMilli)} ${unit}.`
    };
  }

  let targets: ShopProfile[];
  if (targetShopId === ALL_SHOPS_TARGET) {
    targets = shops.filter(s => String(s.status || '').trim().toLowerCase() === 'active');
    if (targets.length === 0) {
      return { ok: false, error: 'No active shops available. Activate or add a shop in Settings first.' };
    }
  } else {
    const shop = shops.find(s => s.id === targetShopId);
    if (!shop) {
      return { ok: false, error: 'Select a valid shop.' };
    }
    if (String(shop.status || '').trim().toLowerCase() === 'inactive') {
      return { ok: false, error: `${shop.code} is inactive. Activate the shop in Settings first.` };
    }
    targets = [shop];
  }

  // Split in the smallest indivisible step: 1000 milli (1 unit) for whole units, 1 milli for decimal units.
  const step = decimalAllowed ? 1 : 1000;
  const totalSteps = Math.round(totalMilli / step);
  const baseSteps = Math.floor(totalSteps / targets.length);
  let remainder = totalSteps - baseSteps * targets.length;

  const shares: AllocationShare[] = [];
  const nextShopMillis: Record<string, number> = {};
  for (const [sid, val] of Object.entries(product.shopStocks || {})) {
    nextShopMillis[sid] = Math.max(0, toMilli(Number(val) || 0));
  }
  for (const shop of targets) {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    const shareMilli = (baseSteps + extra) * step;
    if (shareMilli <= 0) continue;
    const beforeMilli = toMilli(Number(product.shopStocks?.[shop.id]) || 0);
    if (beforeMilli + shareMilli > MAX_SCHEMA_STOCK_MILLI) {
      return { ok: false, error: `${shop.code} post-allocation stock exceeds the supported schema limit.` };
    }
    nextShopMillis[shop.id] = beforeMilli + shareMilli;
    shares.push({
      shopId: shop.id,
      shopCode: shop.code,
      shopName: shop.name,
      qty: fromMilli(shareMilli),
      before: fromMilli(beforeMilli),
      after: fromMilli(beforeMilli + shareMilli)
    });
  }

  let totalAllShopsMilli = 0;
  for (const m of Object.values(nextShopMillis)) {
    totalAllShopsMilli += m;
  }
  if (totalAllShopsMilli > MAX_SCHEMA_STOCK_MILLI) {
    return { ok: false, error: 'Combined stock across all branches exceeds the supported schema limit (max 999,999,999.999).' };
  }

  return {
    ok: true,
    totalBaseQty: fromMilli(totalMilli),
    requestedPackCount: usePack ? parsed.rawQtyNumber : undefined,
    hqBefore: fromMilli(hqMilli),
    hqAfter: fromMilli(hqMilli - totalMilli),
    targetShopCount: targets.length,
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
  const isSplit = plan.targetShopCount > 1;
  const note = (params.note || '').trim()
    || (isSplit ? `Equal split (${plan.totalBaseQty} ${plan.unit} ÷ ${plan.targetShopCount} shops)` : 'Admin HQ allocation');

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
