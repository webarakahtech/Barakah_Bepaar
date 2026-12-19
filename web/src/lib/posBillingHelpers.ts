import type { CartItem, Invoice, Product } from '../types';
import type { AdminProduct, RetailSchemeRule } from './shopStore';
import { decodeScaleBarcode, getUnitFactorToBase } from './uom';

function normalizeStr(v?: string): string {
  return (v || '').trim().toLowerCase();
}

/**
 * Ranks & filters POS products case-insensitively so exact code/barcode matches
 * always rank first ahead of prefix or substring matches (e.g. "101" before "1010").
 */
export function filterAndRankPosProducts(products: Product[], rawQuery: string): Product[] {
  const query = normalizeStr(rawQuery);
  if (!query) return [];

  const scored: { prod: Product; score: number; idx: number }[] = [];
  for (let idx = 0; idx < products.length; idx++) {
    const p = products[idx];
    const code = normalizeStr(p.code);
    const barcode = normalizeStr(p.barcode);
    const name = normalizeStr(p.name);
    const tamil = normalizeStr(p.tamilName);
    const vLabel = normalizeStr(p.variantLabel);
    const extraMatch = (p.extraBarcodes || []).some(eb => normalizeStr(eb.barcode) === query);
    const extraSubMatch = (p.extraBarcodes || []).some(eb => normalizeStr(eb.barcode).includes(query));

    let score = -1;
    if (code === query || barcode === query) {
      score = 0;
    } else if (extraMatch) {
      score = 1;
    } else if (code.startsWith(query) || barcode.startsWith(query) || vLabel.startsWith(query) || name.startsWith(query)) {
      score = 2;
    } else if (code.includes(query) || barcode.includes(query) || name.includes(query) || tamil.includes(query) || vLabel.includes(query) || extraSubMatch) {
      score = 3;
    }

    if (score >= 0) {
      scored.push({ prod: p, score, idx });
    }
  }

  scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.idx - b.idx));
  return scored.map(s => s.prod);
}

/**
 * Case-insensitive direct product lookup by scanned barcode, code, extraBarcodes, or exact name.
 */
export function findDirectPosProductMatch(
  products: Product[],
  rawScan: string,
  entryName?: string
): Product | undefined {
  const qScan = normalizeStr(rawScan);
  const qName = normalizeStr(entryName);
  if (qScan) {
    const byExact = products.find(
      p =>
        normalizeStr(p.code) === qScan ||
        normalizeStr(p.barcode) === qScan ||
        (p.extraBarcodes || []).some(eb => normalizeStr(eb.barcode) === qScan)
    );
    if (byExact) return byExact;
  }
  if (qName) {
    return products.find(p => normalizeStr(p.name) === qName);
  }
  return undefined;
}

/**
 * Resolves a weighing scale barcode (20/21/22/27/28/29...) against visible POS items,
 * or falls back to an active weight-compatible Sub-Master when the Parent Master is hidden.
 */
export function findScaleBarcodeProductMatch(
  rawScan: string,
  posProducts: Product[],
  adminProducts: AdminProduct[]
): { prod: Product; qty: number; mrp?: number } | null {
  const scaleData = decodeScaleBarcode(rawScan);
  if (!scaleData) return null;

  const targetCode = normalizeStr(scaleData.itemCode);
  const trimmedCode = String(Number(scaleData.itemCode) || '').toLowerCase();

  let targetProd = posProducts.find(
    p =>
      normalizeStr(p.code) === targetCode ||
      normalizeStr(p.code) === trimmedCode ||
      normalizeStr(p.barcode) === targetCode
  );

  if (!targetProd) {
    // Parent Master may be hidden in POS because it has active Sub-Masters; locate its primary weight Sub-Master
    const parent = adminProducts.find(
      p =>
        normalizeStr(p.code) === targetCode ||
        normalizeStr(p.code) === trimmedCode ||
        normalizeStr(p.barcode) === targetCode
    );
    if (parent) {
      const subItems = posProducts.filter(p => p.baseProductId === parent.id);
      targetProd =
        subItems.find(sp => ['kg', 'g'].includes(normalizeStr(sp.unit)) && Math.abs((sp.factorToBase || 1) - 1) < 0.001) ||
        subItems.find(sp => normalizeStr(sp.unit) === 'kg') ||
        subItems[0];
    }
  }

  if (!targetProd) return null;
  const activeRate = targetProd.rate;
  const unitLower = normalizeStr(targetProd.unit);
  let qty = 1;
  if (scaleData.weightKg !== undefined) {
    if (unitLower === 'g' || unitLower === 'gram' || unitLower === 'grams') {
      qty = Number((scaleData.weightKg * 1000).toFixed(0));
    } else if ((targetProd.factorToBase || 1) > 0 && unitLower === 'kg') {
      qty = scaleData.weightKg;
    } else {
      qty = Number((scaleData.weightKg / Math.max(0.0001, targetProd.factorToBase || 1)).toFixed(3));
    }
  } else if (scaleData.embeddedPrice !== undefined && activeRate > 0) {
    qty = Number((scaleData.embeddedPrice / activeRate).toFixed(3));
  }
  return { prod: targetProd, qty: Math.max(0.001, qty) };
}

/**
 * Resolves the POS rate and tier floor cleanly:
 * - Rate 1 (RRate) uses Retail/Shop rate with Retail HQ floor (cannot undercut HQ Retail to Wholesale without F5)
 * - Rate 2 (SRate) uses Branch rate with Branch/Min floor
 * - Rate 3 (WRate) uses Wholesale rate with Min positive tier floor
 */
export function resolvePosRateAndFloorForTier(prod: Product, rateType: string): {
  rate: number;
  floor: number;
} {
  const minFloor = prod.hqBaseRate ?? prod.rate;
  if (rateType.includes('3') && prod.wholesaleRate && prod.wholesaleRate > 0) {
    return {
      rate: Math.max(minFloor, prod.wholesaleRate),
      floor: minFloor
    };
  }
  if (rateType.includes('2') && prod.branchRate && prod.branchRate > 0) {
    const branchFloor = Math.min(prod.rate, Math.max(minFloor, prod.branchRate));
    return {
      rate: Math.max(minFloor, prod.branchRate),
      floor: branchFloor
    };
  }
  // In 1 RRate: respect HQ Retail Rate (or matching Sub-Master HQ Retail) when Shop override is higher
  let retailHqFloor = minFloor;
  if (prod.variantId && prod.variants) {
    const mv = prod.variants.find(v => v.id === prod.variantId);
    if (mv && mv.hqBaseRate && mv.hqBaseRate > 0) {
      retailHqFloor = mv.hqBaseRate;
    }
  } else if (prod.rate > 0) {
    retailHqFloor = Math.max(minFloor, Math.min(prod.rate, retailHqFloor === minFloor ? minFloor : prod.rate));
  }
  return {
    rate: prod.rate,
    floor: retailHqFloor
  };
}

/**
 * Re-computes rate, MRP, GST, and base floor when switching entry Unit dropdown in POS,
 * preserving Shop-Wise Overrides (shopRates) and multi-tier Rate Types (1/2/3).
 */
export function computePosUnitChangeQuote(params: {
  selectedProduct: Product;
  newUnit: string;
  rateType: string;
  adminProducts: AdminProduct[];
  shopId?: string;
  getTaxPercentFromSlab: (taxSlabId?: string) => number;
}): {
  rate: number;
  mrp: number;
  taxPct: number;
  floor: number;
  factor: number;
} {
  const { selectedProduct, newUnit, rateType, adminProducts, shopId, getTaxPercentFromSlab } = params;

  if (newUnit === '__variant__' && selectedProduct.variantId) {
    const { rate, floor } = resolvePosRateAndFloorForTier(selectedProduct, rateType);
    return {
      rate,
      mrp: selectedProduct.mrp,
      taxPct: getTaxPercentFromSlab(selectedProduct.taxSlabId),
      floor,
      factor: selectedProduct.factorToBase || 1
    };
  }

  const adminParent = adminProducts.find(
    x => x.id === (selectedProduct.baseProductId || selectedProduct.id)
  );
  const baseMasterUnit = selectedProduct.masterUnit || adminParent?.unit || selectedProduct.unit;
  const baseMasterBox = selectedProduct.boxSize || adminParent?.boxSize || 1;
  const factor = getUnitFactorToBase(newUnit, baseMasterUnit, baseMasterBox);

  // Prefer pre-resolved shopRates from selectedProduct.variants first!
  const resolvedPosVariant = selectedProduct.variants?.find(
    v =>
      v.stockMode !== 'independent' &&
      v.unit.toLowerCase() === newUnit.toLowerCase() &&
      Math.abs((v.factorToBase || 1) - factor) < 0.001
  );

  if (resolvedPosVariant) {
    let nextRate = resolvedPosVariant.rate;
    const minVarFloor = Math.min(
      ...[resolvedPosVariant.hqBaseRate || resolvedPosVariant.rate, resolvedPosVariant.branchRate, resolvedPosVariant.wholesaleRate]
        .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
    );
    if (rateType.includes('3') && resolvedPosVariant.wholesaleRate && resolvedPosVariant.wholesaleRate > 0) {
      nextRate = resolvedPosVariant.wholesaleRate;
    } else if (rateType.includes('2') && resolvedPosVariant.branchRate && resolvedPosVariant.branchRate > 0) {
      nextRate = resolvedPosVariant.branchRate;
    }
    const nextFloor = rateType.includes('1')
      ? (resolvedPosVariant.hqBaseRate || resolvedPosVariant.rate)
      : minVarFloor;
    return {
      rate: nextRate,
      mrp: resolvedPosVariant.mrp || nextRate,
      taxPct: getTaxPercentFromSlab(resolvedPosVariant.taxSlabId || selectedProduct.taxSlabId),
      floor: nextFloor,
      factor
    };
  }

  // Fallback to Master compatibility pricing scaled by unit factor (respecting shopRates on __base__)
  let baseRateSource = adminParent?.rate || selectedProduct.rate;
  if (adminParent) {
    const activeShopId = shopId || 'shop-1';
    const shopBaseOverride = adminParent.shopRates?.[activeShopId]?.['__base__'];
    const retailBase = shopBaseOverride && shopBaseOverride >= adminParent.rate ? shopBaseOverride : adminParent.rate;
    if (rateType.includes('3') && adminParent.wholesaleRate && adminParent.wholesaleRate > 0) {
      baseRateSource = adminParent.wholesaleRate;
    } else if (rateType.includes('2') && adminParent.branchRate && adminParent.branchRate > 0) {
      baseRateSource = adminParent.branchRate;
    } else {
      baseRateSource = retailBase;
    }
  } else {
    baseRateSource = resolvePosRateAndFloorForTier(selectedProduct, rateType).rate / Math.max(0.0001, selectedProduct.factorToBase || 1);
  }

  const baseMrpSource = adminParent?.mrp || (selectedProduct.mrp / Math.max(0.0001, selectedProduct.factorToBase || 1));
  const scaledRate = Number((baseRateSource * factor).toFixed(2));
  const scaledMrp = Number((baseMrpSource * factor).toFixed(2));

  // Floor scaled consistently in Master's unit (never inflating 250g rate*4 above 1Kg rate)
  const parentMinCandidates = adminParent
    ? [adminParent.rate, adminParent.branchRate, adminParent.wholesaleRate].filter(
        (n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
      )
    : [];
  const parentMinBase =
    parentMinCandidates.length > 0
      ? (rateType.includes('1') ? (adminParent?.rate || scaledRate) : Math.min(...parentMinCandidates))
      : scaledRate;

  return {
    rate: scaledRate,
    mrp: scaledMrp,
    taxPct: getTaxPercentFromSlab(adminParent?.taxSlabId || selectedProduct.taxSlabId),
    floor: Number((parentMinBase * factor).toFixed(2)),
    factor
  };
}

/**
 * Evaluates active retail schemes across both Sub-Master codes and their Parent Master codes,
 * honoring optional validFrom/validTo dates.
 */
export function applyActiveOfferWithSubMasters(params: {
  prod: Product;
  qty: number;
  rate: number;
  schemes: RetailSchemeRule[];
  adminProducts: AdminProduct[];
  todayIso?: string;
}): { lineVal: number; promoNote?: string } {
  const { prod, qty, rate, schemes, adminProducts } = params;
  let lineVal = Number((qty * rate).toFixed(2));
  let promoNote: string | undefined;
  const today = params.todayIso || new Date().toISOString().slice(0, 10);

  const parentProd = adminProducts.find(
    ap => ap.id === (prod.baseProductId || prod.id) || ap.code === prod.code
  );
  const prodCategory = parentProd?.category || '';
  const matchCodes = new Set(
    [prod.code, parentProd?.code]
      .filter((c): c is string => Boolean(c && c.trim()))
      .map(c => c.trim().toUpperCase())
  );

  for (const s of schemes || []) {
    if (!s.active) continue;
    if (s.validFrom && today < s.validFrom) continue;
    if (s.validTo && today > s.validTo) continue;

    const sCode = (s.productCode || '').trim().toUpperCase();
    if (s.type === 'BUY_X_GET_Y' && matchCodes.has(sCode)) {
      const buy = Math.max(1, s.buyQty || 2);
      const free = Math.max(1, s.freeQty || 1);
      const freeCount = Math.floor(qty / (buy + free)) * free;
      if (freeCount > 0) {
        lineVal = Math.max(0, Number(((qty - freeCount) * rate).toFixed(2)));
        promoNote = `${s.name} (-${freeCount} free)`;
        break;
      }
    } else if (s.type === 'MIN_QTY_DISCOUNT' && matchCodes.has(sCode) && qty >= (s.buyQty || 2)) {
      const pct = Math.max(0, s.discountPct || 0);
      if (pct > 0) {
        lineVal = Number((lineVal * (1 - pct / 100)).toFixed(2));
        promoNote = `${s.name} (-${pct}%)`;
        break;
      }
    } else if (
      s.type === 'CATEGORY_PCT' &&
      s.category &&
      prodCategory &&
      s.category.toLowerCase() === prodCategory.toLowerCase()
    ) {
      const pct = Math.max(0, s.discountPct || 0);
      if (pct > 0) {
        lineVal = Number((lineVal * (1 - pct / 100)).toFixed(2));
        promoNote = `${s.name} (-${pct}%)`;
        break;
      }
    }
  }

  return { lineVal, promoNote };
}

export interface StockCheckResult {
  ok: boolean;
  reason?: 'NOT_ALLOCATED' | 'OUT_OF_STOCK' | 'EXCEEDS_POOL';
  availableMasterStock: number;
  hqStock: number;
  requestedBaseQty: number;
  masterUnit: string;
  productName: string;
}

/**
 * Strictly checks cumulative base-unit consumption across all cart lines sharing the same
 * Parent Master (e.g. Box + Piece on one bill) against Shop Assigned Stock (plus any prior
 * qty from the bill currently being edited). Never allows silent 0-stock billing.
 */
export function checkCumulativeCartMasterStock(params: {
  products: Product[];
  cartItems: CartItem[];
  candidateProd: Product;
  nextLineBaseQty: number;
  editingOriginalInv?: Invoice | null;
  replaceRowIdx?: number;
  adminProducts?: AdminProduct[];
}): StockCheckResult {
  const { products, cartItems, candidateProd, nextLineBaseQty, editingOriginalInv, replaceRowIdx, adminProducts } = params;
  const masterId = candidateProd.baseProductId || candidateProd.id;
  const livePosEntry = products.find(p => (p.baseProductId || p.id) === masterId) || candidateProd;
  const adminParent = adminProducts?.find(p => p.id === masterId);
  const shopPool = livePosEntry.masterStock ?? candidateProd.masterStock ?? candidateProd.currentStock ?? 0;
  const hqStock = adminParent?.centralStock ?? 0;
  const masterUnit = livePosEntry.masterUnit || candidateProd.masterUnit || candidateProd.unit;
  const productName = adminParent?.name || candidateProd.name;

  const priorBillQty = (editingOriginalInv?.items || []).reduce((sum, it) => {
    const itMaster = it.product.baseProductId || it.product.id;
    if (itMaster !== masterId) return sum;
    return sum + (it.baseQtyDeducted ?? Number((it.quantity * (it.factorToBase || it.product.factorToBase || 1)).toFixed(3)));
  }, 0);

  const availablePool = Math.max(0, Number((shopPool + priorBillQty).toFixed(3)));

  const cartExistingQty = cartItems.reduce((sum, it, idx) => {
    if (replaceRowIdx !== undefined && idx === replaceRowIdx) return sum;
    const itMaster = it.product.baseProductId || it.product.id;
    if (itMaster !== masterId) return sum;
    return sum + (it.baseQtyDeducted ?? Number((it.quantity * (it.factorToBase || it.product.factorToBase || 1)).toFixed(3)));
  }, 0);

  const requestedBaseQty = Number((cartExistingQty + nextLineBaseQty).toFixed(3));
  const ok = availablePool > 0 && requestedBaseQty <= availablePool + 0.0005;
  const reason: StockCheckResult['reason'] = ok
    ? undefined
    : availablePool <= 0 && hqStock > 0
      ? 'NOT_ALLOCATED'
      : availablePool <= 0
        ? 'OUT_OF_STOCK'
        : 'EXCEEDS_POOL';

  return {
    ok,
    reason,
    availableMasterStock: availablePool,
    hqStock,
    requestedBaseQty,
    masterUnit,
    productName
  };
}

/**
 * Validates every item in the full cart before saving/finalizing an invoice.
 */
export function validateEntireCartStrictStock(params: {
  products: Product[];
  cartItems: CartItem[];
  editingOriginalInv?: Invoice | null;
  adminProducts?: AdminProduct[];
}): StockCheckResult | null {
  const checkedMasters = new Set<string>();
  for (const item of params.cartItems) {
    const masterId = item.product.baseProductId || item.product.id;
    if (checkedMasters.has(masterId)) continue;
    checkedMasters.add(masterId);
    const res = checkCumulativeCartMasterStock({
      products: params.products,
      cartItems: params.cartItems,
      candidateProd: item.product,
      nextLineBaseQty: 0,
      editingOriginalInv: params.editingOriginalInv,
      adminProducts: params.adminProducts
    });
    if (!res.ok) return res;
  }
  return null;
}

export function formatStrictStockBlockMessage(
  res: StockCheckResult,
  shopCode = 'this shop',
  isEnglishOnly = true
): string {
  if (!isEnglishOnly) {
    if (res.reason === 'NOT_ALLOCATED') {
      return `${res.productName}: ${shopCode} கடையில் இருப்பு ஒதுக்கப்படவில்லை (தலைமை கிடங்கில் ${res.hqStock} ${res.masterUnit} உள்ளது). முதலில் Inventory பகுதியில் இருந்து இருப்பு ஒதுக்கவும்.`;
    }
    if (res.reason === 'OUT_OF_STOCK') {
      return `${res.productName}: ${shopCode} கடையில் இருப்பு இல்லை (0 ${res.masterUnit}). முதலில் கொள்முதல் / இருப்பு சேர்க்கவும்.`;
    }
    return `போதுமான கடை இருப்பு இல்லை! கோரப்பட்டது: ${res.requestedBaseQty} ${res.masterUnit}, உள்ள இருப்பு: ${res.availableMasterStock} ${res.masterUnit}.`;
  }
  if (res.reason === 'NOT_ALLOCATED') {
    return `${res.productName} has 0 stock assigned to ${shopCode}! HQ Warehouse holds ${res.hqStock} ${res.masterUnit}. Allocate stock to ${shopCode} in Admin -> Inventory before billing.`;
  }
  if (res.reason === 'OUT_OF_STOCK') {
    return `${res.productName} is Out of Stock in ${shopCode} (0 ${res.masterUnit}). Record a Purchase Inward or Opening Stock first.`;
  }
  return `Insufficient Shop Stock! Requested ${res.requestedBaseQty} ${res.masterUnit} exceeds available ${shopCode} pool (${res.availableMasterStock} ${res.masterUnit}).`;
}
