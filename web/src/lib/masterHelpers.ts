import type { AdminBaseUnit, AdminProduct, AdminStoreData, ProductVariant } from './shopStore';
import {
  getCanonicalUnitToken,
  getDefaultCountUnit,
  getUnitFactorToBase,
  getUomFamily,
  isPackContainerUnit,
  resolveDefaultPackContentUnit,
  roundStock3,
  sumShopStocks
} from './uom';

const PACK_UNITS = new Set(['box', 'bag', 'pack', 'dozen', 'tin', 'can', 'carton', 'crate', 'jar', 'bottle', 'tray', 'sack', 'bundle']);
const COUNT_SUB_UNITS = new Set(['nos', 'no', 'pcs', 'pc', 'piece', 'pieces']);
const WEIGHT_VOLUME_SUB_UNITS = new Set([
  'kg', 'kgs', 'kilo', 'kilogram', 'kilograms',
  'g', 'gm', 'gms', 'gram', 'grams',
  'l', 'lt', 'ltr', 'ltrs', 'litre', 'liter', 'litres', 'liters', 'ml'
]);

/**
 * Preserves up to 6 decimals for repeating pack fractions like 1/24 (0.041667)
 * so Box <-> Piece display math avoids 1.008 drift, while snapping near-3-decimal
 * numbers cleanly to 3 decimals.
 */
export function roundFactorPrecision(qty: number): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0.001;
  const r3 = Math.round(qty * 1000) / 1000;
  if (Math.abs(qty - r3) < 0.00005) {
    return r3;
  }
  return Math.max(0.000001, Number(qty.toFixed(6)));
}

/**
 * Converts a pack-based Master (Box/Bag/Pack/Dozen) into Nos atomically, scaling
 * HQ stock, purchase cost per unit, low stock threshold, and existing Sub-Masters.
 */
export function convertMasterPackUnitToNos(params: {
  unit: string;
  boxSize: number;
  centralStock: number;
  purchasePrice: number;
  lowStockThreshold: number;
  variants: ProductVariant[];
  targetCountUnit?: string;
}): {
  unit: string;
  centralStock: number;
  purchasePrice: number;
  lowStockThreshold: number;
  variants: ProductVariant[];
} {
  const pack = Math.max(1, Number(params.boxSize) || 1);
  if (!PACK_UNITS.has(params.unit.trim().toLowerCase()) || pack <= 1) {
    return { ...params };
  }
  const factorScale = params.unit.trim().toLowerCase() === 'dozen' && pack === 1 ? 12 : pack;
  return {
    unit: (params.targetCountUnit || 'Nos').trim() || 'Nos',
    centralStock: roundStock3((Number(params.centralStock) || 0) * factorScale),
    purchasePrice:
      params.purchasePrice > 0
        ? Number((params.purchasePrice / factorScale).toFixed(2))
        : 0,
    lowStockThreshold: Math.max(
      0,
      Math.round((Number(params.lowStockThreshold) || 0) * factorScale)
    ),
    variants: params.variants.map(v => ({
      ...v,
      factorToBase: roundFactorPrecision(Math.max(0.000001, (v.factorToBase || 1) * factorScale))
    }))
  };
}

/**
 * Derives normalized Master compatibility rates from active Sub-Masters so Valuation,
 * Purchase Orders, and legacy reports keep exact math without Master-level rate inputs.
 */
export function deriveMasterCompatibilityRates(
  cleanVariants: ProductVariant[],
  existingProd?: AdminProduct
): { rate: number; mrp: number; wholesaleRate: number; branchRate: number } {
  const active = cleanVariants.filter(v => !v.archived);
  if (active.length === 0) {
    return {
      rate: existingProd?.rate ?? 0,
      mrp: existingProd?.mrp ?? 0,
      wholesaleRate: existingProd?.wholesaleRate ?? 0,
      branchRate: existingProd?.branchRate ?? 0
    };
  }
  const ref = active.reduce((best, cur) =>
    Math.abs((cur.factorToBase || 1) - 1) < Math.abs((best.factorToBase || 1) - 1) ? cur : best
  );
  const f = Math.max(0.000001, ref.factorToBase || 1);
  const rate = Number(((ref.rate || 0) / f).toFixed(2));
  const mrp = Number(((ref.mrp > 0 ? ref.mrp : ref.rate) / f).toFixed(2));
  const wsSource = ref.wholesaleRate && ref.wholesaleRate > 0 ? ref.wholesaleRate : ref.rate;
  const brSource = ref.branchRate && ref.branchRate > 0 ? ref.branchRate : ref.rate;
  return {
    rate,
    mrp,
    wholesaleRate: Number(((wsSource || 0) / f).toFixed(2)),
    branchRate: Number(((brSource || 0) / f).toFixed(2))
  };
}

export interface CatalogCollisionCheckResult {
  ok: boolean;
  title?: string;
  message?: string;
}

/**
 * Validates Master code, Master barcode, and manual Sub-Master codes/barcodes across
 * the entire catalog BEFORE finalizing or silently rewriting rows.
 */
export function validateCatalogCodeAndBarcodeCollisions(params: {
  products: AdminProduct[];
  editingProdId: string | null;
  parentCode: string;
  parentBarcode: string;
  variants: ProductVariant[];
}): CatalogCollisionCheckResult {
  const { products, editingProdId, parentCode, parentBarcode, variants } = params;
  const codeUpper = parentCode.trim().toUpperCase();
  const bcTrim = parentBarcode.trim();
  const bcUpper = bcTrim.toUpperCase();

  const codeOwner = products.find(p => {
    if (editingProdId && p.id === editingProdId) return false;
    if (p.code.trim().toUpperCase() === codeUpper) return true;
    return (p.variants || []).some(v => (v.code || '').trim().toUpperCase() === codeUpper);
  });
  if (codeOwner) {
    return {
      ok: false,
      title: 'Duplicate Product Code',
      message: `Code #${parentCode.trim()} is already used by ${codeOwner.name}.`
    };
  }

  if (bcTrim) {
    const bcOwner = products.find(p => {
      if (editingProdId && p.id === editingProdId) return false;
      if ((p.barcode || '').trim().toUpperCase() === bcUpper) return true;
      return (p.variants || []).some(v => (v.barcode || '').trim().toUpperCase() === bcUpper);
    });
    if (bcOwner) {
      return {
        ok: false,
        title: 'Duplicate Master Barcode',
        message: `Barcode "${bcTrim}" is already used by ${bcOwner.name}.`
      };
    }
  }

  const seenCodes = new Set<string>([codeUpper]);
  const seenBarcodes = new Set<string>(bcTrim ? [bcUpper] : []);

  for (const v of variants) {
    const vc = (v.code || '').trim().toUpperCase();
    if (vc) {
      if (seenCodes.has(vc)) {
        return {
          ok: false,
          title: 'Duplicate Sub-Master Code',
          message: `Sub-Master "${v.label || v.code}" code #${v.code} collides within this product.`
        };
      }
      seenCodes.add(vc);
      const extCodeOwner = products.find(p => {
        if (editingProdId && p.id === editingProdId) return false;
        return (
          p.code.trim().toUpperCase() === vc ||
          (p.variants || []).some(ov => (ov.code || '').trim().toUpperCase() === vc)
        );
      });
      if (extCodeOwner) {
        return {
          ok: false,
          title: 'Duplicate Sub-Master Code',
          message: `Sub-Master code #${v.code} is already used by ${extCodeOwner.name}.`
        };
      }
    }

    const vb = (v.barcode || '').trim();
    const vbUpper = vb.toUpperCase();
    if (vb) {
      if (seenBarcodes.has(vbUpper)) {
        return {
          ok: false,
          title: 'Duplicate Sub-Master Barcode',
          message: `Sub-Master "${v.label || v.code}" barcode "${vb}" collides within this product.`
        };
      }
      seenBarcodes.add(vbUpper);
      const extBcOwner = products.find(p => {
        if (editingProdId && p.id === editingProdId) return false;
        return (
          (p.barcode || '').trim().toUpperCase() === vbUpper ||
          (p.variants || []).some(ov => (ov.barcode || '').trim().toUpperCase() === vbUpper)
        );
      });
      if (extBcOwner) {
        return {
          ok: false,
          title: 'Duplicate Sub-Master Barcode',
          message: `Sub-Master barcode "${vb}" is already used by ${extBcOwner.name}.`
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Cleans shopRates on product save: prunes orphan/archived/__base__ keys when active
 * Sub-Masters exist (without inflating floorAdjustedCount), and raises active shop overrides
 * below the HQ Retail floor.
 */
export function sanitizeShopRatesOnSave(
  shopRates: Record<string, Record<string, number>> | undefined,
  cleanVariants: ProductVariant[],
  masterFloorRate: number
): { nextShopRates: Record<string, Record<string, number>>; floorAdjustedCount: number } {
  const activeIds = new Set(cleanVariants.filter(v => !v.archived).map(v => v.id));
  const hasActiveSubs = activeIds.size > 0;
  const nextShopRates: Record<string, Record<string, number>> = {};
  let floorAdjustedCount = 0;

  for (const [sid, subMap] of Object.entries(shopRates || {})) {
    const cleanSubMap: Record<string, number> = {};
    for (const [subKey, overridePrice] of Object.entries(subMap || {})) {
      if (hasActiveSubs && subKey === '__base__') continue;
      if (!hasActiveSubs && subKey !== '__base__') continue;
      if (subKey !== '__base__' && !activeIds.has(subKey)) continue;
      if (!(overridePrice > 0)) continue;

      const minFloor =
        subKey === '__base__'
          ? masterFloorRate
          : (cleanVariants.find(v => v.id === subKey)?.rate ?? masterFloorRate);
      if (minFloor > 0 && overridePrice < minFloor) {
        cleanSubMap[subKey] = minFloor;
        floorAdjustedCount++;
      } else {
        cleanSubMap[subKey] = overridePrice;
      }
    }
    if (Object.keys(cleanSubMap).length > 0) {
      nextShopRates[sid] = cleanSubMap;
    }
  }

  return { nextShopRates, floorAdjustedCount };
}

/**
 * Generates an unambiguous EAN-like fallback barcode from alphanumeric codes (e.g. A1 vs B1)
 * so non-numeric prefixes remain collision-free.
 */
export function generateDeterministicBarcodeFromCode(code: string): string {
  const clean = (code || '').trim().toUpperCase();
  if (!clean) return '';
  const digitsOnly = clean.replace(/\D/g, '');
  const hasLetters = /[A-Z]/.test(clean);
  if (!hasLetters && digitsOnly.length > 0) {
    return `890100000${digitsOnly.padStart(4, '0')}`;
  }
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) % 1000000;
  }
  return `8901${String(hash).padStart(6, '0')}${digitsOnly.padStart(3, '0').slice(-3)}`;
}

export interface PackAndLoosePairSpec {
  packLabel: string;
  packUnit: string;
  packFactor: number;
  looseLabel: string;
  looseUnit: string;
  looseFactor: number;
}

export function buildPackAndLoosePairSpec(
  masterUnit: string,
  packSize: number,
  baseUnits?: AdminBaseUnit[],
  baseUnitId?: string,
  explicitPackContentUnit?: string
): PackAndLoosePairSpec {
  const fam = getUomFamily(masterUnit, baseUnits, baseUnitId, masterUnit);
  const canon = getCanonicalUnitToken(masterUnit, baseUnits, baseUnitId, masterUnit);
  const pack = Math.max(1, Number(packSize) || (canon === 'dozen' ? 12 : 12));
  const countUnit = getDefaultCountUnit(baseUnits);
  const kgUnit = baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'kg')?.name || 'Kg';
  const lUnit = baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'l')?.name || 'L';
  const bagUnit = baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'bag')?.name || 'Bag';
  const boxUnit = baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'box')?.name || 'Box';

  if (fam === 'weight') {
    const looseUnit = canon === 'g' ? (baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'g')?.name || 'g') : kgUnit;
    return {
      packLabel: bagUnit,
      packUnit: bagUnit,
      packFactor: pack,
      looseLabel: `1 ${looseUnit}`,
      looseUnit,
      looseFactor: 1
    };
  }
  if (fam === 'volume') {
    const looseUnit = canon === 'ml' ? (baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'ml')?.name || 'ml') : lUnit;
    return {
      packLabel: boxUnit,
      packUnit: boxUnit,
      packFactor: pack,
      looseLabel: `1 ${looseUnit}`,
      looseUnit,
      looseFactor: 1
    };
  }

  const isPack = isPackContainerUnit(masterUnit, baseUnits, baseUnitId, masterUnit);
  if (isPack) {
    const contentUnit = resolveDefaultPackContentUnit(masterUnit, explicitPackContentUnit, baseUnits, baseUnitId);
    const contentFam = getUomFamily(contentUnit, baseUnits);
    const looseUnit = contentFam === 'weight' ? kgUnit : contentFam === 'volume' ? lUnit : countUnit;
    return {
      packLabel: masterUnit.trim() || boxUnit,
      packUnit: masterUnit.trim() || boxUnit,
      packFactor: 1,
      looseLabel: contentFam === 'count' ? 'Piece' : `1 ${looseUnit}`,
      looseUnit,
      looseFactor: getUnitFactorToBase(looseUnit, masterUnit, pack, baseUnits, baseUnitId, contentUnit)
    };
  }

  return {
    packLabel: boxUnit,
    packUnit: boxUnit,
    packFactor: pack,
    looseLabel: 'Piece',
    looseUnit: countUnit,
    looseFactor: 1
  };
}

export function buildBoxAndPiecePairFactors(
  masterUnit: string,
  packSize: number,
  baseUnits?: AdminBaseUnit[],
  baseUnitId?: string,
  explicitPackContentUnit?: string
): {
  boxFactor: number;
  pieceFactor: number;
} {
  const spec = buildPackAndLoosePairSpec(masterUnit, packSize, baseUnits, baseUnitId, explicitPackContentUnit);
  return {
    boxFactor: spec.packFactor,
    pieceFactor: spec.looseFactor
  };
}

/**
 * Normalizes any packaging container (Bag/Box/Pack/Dozen/Tin/Can) into its canonical
 * inner unit (Nos/Pcs, Kg, L, etc.) scaling stock, purchase cost, threshold & variants cleanly.
 */
export function convertPackContainerToCanonicalUnit(params: {
  unit: string;
  boxSize: number;
  centralStock: number;
  purchasePrice: number;
  lowStockThreshold: number;
  variants: ProductVariant[];
  targetUnit?: string;
  packContentUnit?: string;
  baseUnits?: AdminBaseUnit[];
}): {
  unit: string;
  baseUnitId?: string;
  centralStock: number;
  purchasePrice: number;
  lowStockThreshold: number;
  variants: ProductVariant[];
} {
  const pack = Math.max(1, Number(params.boxSize) || 1);
  const autoTarget = resolveAutoNormalizeTargetUnit({
    unit: params.unit,
    boxSize: pack,
    variants: params.variants,
    packContentUnit: params.packContentUnit,
    baseUnits: params.baseUnits
  });
  const targetClean =
    (params.targetUnit || autoTarget || resolveDefaultPackContentUnit(params.unit, params.packContentUnit, params.baseUnits) || 'Nos').trim() || 'Nos';
  const isContainer = PACK_UNITS.has(params.unit.trim().toLowerCase()) || isPackContainerUnit(params.unit, params.baseUnits);
  if (!isContainer || pack <= 1) {
    return { ...params, unit: params.unit };
  }
  const factorScale = params.unit.trim().toLowerCase() === 'dozen' && pack === 1 ? 12 : pack;
  const matchedTarget = params.baseUnits?.find(u => u.name.trim().toLowerCase() === targetClean.toLowerCase());
  const targetFam = getUomFamily(targetClean, params.baseUnits, matchedTarget?.id);
  const scaledLow = Math.max(0, Number((Number(params.lowStockThreshold) || 0) * factorScale));
  return {
    unit: matchedTarget?.name || targetClean,
    ...(matchedTarget?.id ? { baseUnitId: matchedTarget.id } : {}),
    centralStock: roundStock3((Number(params.centralStock) || 0) * factorScale),
    purchasePrice:
      params.purchasePrice > 0
        ? Number((params.purchasePrice / factorScale).toFixed(4))
        : 0,
    lowStockThreshold: targetFam === 'count' ? Math.round(scaledLow) : roundStock3(scaledLow),
    variants: params.variants.map(v => ({
      ...v,
      factorToBase: roundFactorPrecision(Math.max(0.000001, (v.factorToBase || 1) * factorScale))
    }))
  };
}

/**
 * Returns the canonical target unit if a container Master (Box/Bag/Pack/Dozen/Tin/Can) on NEW creation
 * has loose sub-masters matching its configured content unit, preventing decimal underflow or drift.
 * Never alters weight/volume containers into count 'Nos'.
 */
export function resolveAutoNormalizeTargetUnit(params: {
  unit: string;
  boxSize: number;
  variants: ProductVariant[];
  packContentUnit?: string;
  baseUnits?: AdminBaseUnit[];
}): string | null {
  const unitLower = params.unit.trim().toLowerCase();
  const isContainer = PACK_UNITS.has(unitLower) || isPackContainerUnit(params.unit, params.baseUnits);
  if (!isContainer) return null;
  const pack = Math.max(1, Number(params.boxSize) || 1);
  if (pack <= 1) return null;

  const active = (params.variants || []).filter(v => !v.archived);
  const explicitContent = params.packContentUnit?.trim() || '';
  const contentFam = explicitContent ? getUomFamily(explicitContent, params.baseUnits) : null;

  if (contentFam === 'weight' || contentFam === 'volume') {
    const hasSubWeightOrVol = active.some(v => {
      const vf = getUomFamily(v.unit || '', params.baseUnits);
      return vf === contentFam;
    });
    if (hasSubWeightOrVol) {
      const kgLbl = params.baseUnits?.find(u => getCanonicalUnitToken(u.name, params.baseUnits, u.id) === 'kg')?.name || 'Kg';
      const lLbl = params.baseUnits?.find(u => getCanonicalUnitToken(u.name, params.baseUnits, u.id) === 'l')?.name || 'L';
      return contentFam === 'weight' ? kgLbl : lLbl;
    }
    return null;
  }

  const hasCountLoose = active.some(v => {
    const vu = (v.unit || '').trim().toLowerCase();
    if (COUNT_SUB_UNITS.has(vu)) return true;
    if (WEIGHT_VOLUME_SUB_UNITS.has(vu)) return false;
    return unitLower !== 'bag' && (v.factorToBase || 1) < 0.999;
  });
  return hasCountLoose ? getDefaultCountUnit(params.baseUnits) : null;
}

/**
 * Returns true when a Box/Bag/Pack/Dozen Master with Pieces/Box > 1 has piece/sub-unit
 * Sub-Masters so saving should auto-normalize stock into Nos (eliminating 3-decimal drift
 * like 10 - 1 - 0.017 = 8.983 Box when selling 1 Box + 1 Piece).
 */
export function shouldAutoNormalizePackToNos(params: {
  unit: string;
  boxSize: number;
  variants: ProductVariant[];
  packContentUnit?: string;
  baseUnits?: AdminBaseUnit[];
}): boolean {
  const unitLower = params.unit.trim().toLowerCase();
  if (!PACK_UNITS.has(unitLower) && !isPackContainerUnit(params.unit, params.baseUnits)) return false;
  const pack = Math.max(1, Number(params.boxSize) || 1);
  if (pack <= 1) return false;
  if (params.packContentUnit?.trim()) {
    const fam = getUomFamily(params.packContentUnit, params.baseUnits);
    if (fam === 'weight' || fam === 'volume') return false;
  }
  const active = (params.variants || []).filter(v => !v.archived);
  return active.some(v => {
    const vu = (v.unit || '').trim().toLowerCase();
    if (COUNT_SUB_UNITS.has(vu)) return true;
    // Never turn a weight/volume bulk Bag (e.g. 1 Bag = 25 Kg with 1 Kg sub-units) into Nos.
    if (WEIGHT_VOLUME_SUB_UNITS.has(vu)) return false;
    return unitLower !== 'bag' && (v.factorToBase || 1) < 0.999;
  });
}

/**
 * Formats base stock alongside an exact "X Box + Y Nos" or "X Bag + Y Kg" breakdown whenever boxSize > 1.
 */
export function formatPackAndPiecesBreakdown(
  totalQty: number,
  unit: string,
  boxSize = 1,
  packLabel = 'Box',
  contentLabel = 'Nos'
): { primary: string; breakdown: string; boxes: number; loosePieces: number } {
  const safeRaw = Number.isFinite(Number(totalQty)) ? Number(totalQty) : 0;
  const qty = roundStock3(Math.max(0, safeRaw));
  const rawBox = Number(boxSize);
  const box = Number.isFinite(rawBox) && rawBox > 1 ? rawBox : 1;
  const uTrim = (unit || 'Nos').trim();
  const uLower = uTrim.toLowerCase();
  const innerLbl = (contentLabel || 'Nos').trim() || 'Nos';

  if (box <= 1) {
    return { primary: `${qty} ${uTrim}`, breakdown: '', boxes: 0, loosePieces: qty };
  }

  if (PACK_UNITS.has(uLower)) {
    const totalInner = roundStock3(qty * box);
    const boxes = Math.floor(totalInner / box);
    const looseInner = roundStock3(totalInner - boxes * box);
    return {
      primary: `${qty} ${uTrim}`,
      breakdown: `${boxes} ${uTrim} + ${looseInner} ${innerLbl} (${totalInner} ${innerLbl})`,
      boxes,
      loosePieces: looseInner
    };
  }

  if (COUNT_SUB_UNITS.has(uLower) || WEIGHT_VOLUME_SUB_UNITS.has(uLower)) {
    const boxes = Math.floor(qty / box);
    const loosePieces = roundStock3(qty - boxes * box);
    const resolvedPack = packLabel === 'Box' && WEIGHT_VOLUME_SUB_UNITS.has(uLower)
      ? (uLower === 'l' || uLower === 'ml' ? 'Can' : 'Bag')
      : packLabel;
    return {
      primary: `${qty} ${uTrim}`,
      breakdown: `${boxes} ${resolvedPack} + ${loosePieces} ${uTrim}`,
      boxes,
      loosePieces
    };
  }

  return { primary: `${qty} ${uTrim}`, breakdown: '', boxes: 0, loosePieces: qty };
}

/**
 * Matches a product search query case-insensitively and tolerates missing spaces
 * or punctuation (e.g. searching "Vimbar" matches "VIM BAR" or "VIM-BAR").
 */
export function matchesNormalizedProductQuery(
  rawQuery: string,
  ...fields: Array<string | number | undefined | null>
): boolean {
  const q = (rawQuery || '').trim().toLowerCase();
  if (!q) return true;
  const compactQ = q.replace(/[\s\-_./]+/g, '');
  for (const raw of fields) {
    if (raw === undefined || raw === null) continue;
    const text = String(raw).trim().toLowerCase();
    if (!text) continue;
    if (text.includes(q)) return true;
    if (compactQ && text.replace(/[\s\-_./]+/g, '').includes(compactQ)) return true;
  }
  return false;
}

/**
 * Returns true if the product has any persisted inventory/billing history
 * (purchases, movements, allocations, purchase returns, or sales bill lines).
 */
export function hasProductInventoryHistory(store: AdminStoreData, productId: string): boolean {
  const pid = (productId || '').trim();
  if (!pid) return false;
  if ((store.purchases || []).some(pu => pu.productId === pid)) return true;
  if ((store.stockMovements || []).some(mv => mv.productId === pid)) return true;
  if ((store.allocations || []).some(al => al.productId === pid)) return true;
  if ((store.purchaseReturns || []).some(pr => pr.productId === pid)) return true;
  if (
    (store.bills || []).some(b =>
      (b.items || []).some(it => it.productId === pid || (typeof it.productId === 'string' && it.productId.startsWith(`${pid}__`)))
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Single shared normalization resolver used by BOTH live previews (Opening Stock & Purchase Receiving)
 * and final New Product save so UI previews and persisted stock/units never diverge.
 */
export function resolveNewProductPackNormalization(params: {
  isEditing: boolean;
  unit: string;
  boxSize: number;
  centralStock: number;
  purchasePrice: number;
  lowStockThreshold: number;
  variants: ProductVariant[];
  packContentUnit?: string;
  baseUnits?: AdminBaseUnit[];
}): {
  willNormalize: boolean;
  resolvedContentUnit?: string;
  unit: string;
  baseUnitId?: string;
  centralStock: number;
  purchasePrice: number;
  lowStockThreshold: number;
  variants: ProductVariant[];
} {
  const boxSizeVal = Math.max(1, Number(params.boxSize) || 1);
  const matchedUnitObj = params.baseUnits?.find(
    u => u.name.trim().toLowerCase() === params.unit.trim().toLowerCase()
  );
  const resolvedContentUnit = isPackContainerUnit(params.unit, params.baseUnits, matchedUnitObj?.id)
    ? resolveDefaultPackContentUnit(params.unit, params.packContentUnit, params.baseUnits, matchedUnitObj?.id)
    : undefined;

  const willNormalize =
    !params.isEditing &&
    shouldAutoNormalizePackToNos({
      unit: params.unit,
      boxSize: boxSizeVal,
      variants: params.variants,
      packContentUnit: resolvedContentUnit,
      baseUnits: params.baseUnits
    });

  if (!willNormalize) {
    return {
      willNormalize: false,
      resolvedContentUnit,
      unit: params.unit,
      baseUnitId: matchedUnitObj?.id,
      centralStock: roundStock3(Number(params.centralStock) || 0),
      purchasePrice: Number(params.purchasePrice) || 0,
      lowStockThreshold: Number(params.lowStockThreshold) || 0,
      variants: params.variants
    };
  }

  const conv = convertPackContainerToCanonicalUnit({
    unit: params.unit,
    boxSize: boxSizeVal,
    centralStock: params.centralStock,
    purchasePrice: params.purchasePrice,
    lowStockThreshold: params.lowStockThreshold,
    variants: params.variants,
    packContentUnit: resolvedContentUnit,
    baseUnits: params.baseUnits
  });

  const convBaseUnitId =
    conv.baseUnitId ??
    params.baseUnits?.find((u) => u.name.trim().toLowerCase() === conv.unit.trim().toLowerCase())?.id;

  return {
    willNormalize: true,
    resolvedContentUnit,
    unit: conv.unit,
    baseUnitId: convBaseUnitId,
    centralStock: conv.centralStock,
    purchasePrice: conv.purchasePrice,
    lowStockThreshold: conv.lowStockThreshold,
    variants: conv.variants
  };
}

/**
 * Resolves total distributed stock for a zero-history product check cleanly.
 */
export function isUntouchedZeroStockProduct(store: AdminStoreData, product: AdminProduct): boolean {
  const hq = roundStock3(Number(product.centralStock) || 0);
  const shops = sumShopStocks(product.shopStocks);
  return hq <= 0 && shops <= 0 && !hasProductInventoryHistory(store, product.id);
}
