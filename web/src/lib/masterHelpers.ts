import type { AdminBaseUnit, AdminProduct, ProductVariant } from './shopStore';
import { getDefaultCountUnit, getUnitFactorToBase, roundStock3 } from './uom';

const PACK_UNITS = new Set(['box', 'bag', 'pack', 'dozen']);
const COUNT_SUB_UNITS = new Set(['nos', 'pcs', 'piece', 'pieces']);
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

export function buildBoxAndPiecePairFactors(
  masterUnit: string,
  packSize: number,
  baseUnits?: AdminBaseUnit[],
  baseUnitId?: string
): {
  boxFactor: number;
  pieceFactor: number;
} {
  const pack = Math.max(1, Number(packSize) || 12);
  const isPackUnit = ['box', 'bag', 'pack'].includes(masterUnit.trim().toLowerCase());
  const countUnit = getDefaultCountUnit(baseUnits);
  return {
    boxFactor: isPackUnit ? 1 : pack,
    pieceFactor: isPackUnit ? getUnitFactorToBase(countUnit, masterUnit, pack, baseUnits, baseUnitId) : 1
  };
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
}): boolean {
  const unitLower = params.unit.trim().toLowerCase();
  if (!PACK_UNITS.has(unitLower)) return false;
  const pack = Math.max(1, Number(params.boxSize) || 1);
  if (pack <= 1) return false;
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
 * Formats base stock alongside an exact "X Box + Y Nos" breakdown whenever boxSize > 1.
 */
export function formatPackAndPiecesBreakdown(
  totalQty: number,
  unit: string,
  boxSize = 1,
  packLabel = 'Box'
): { primary: string; breakdown: string; boxes: number; loosePieces: number } {
  const safeRaw = Number.isFinite(Number(totalQty)) ? Number(totalQty) : 0;
  const qty = roundStock3(Math.max(0, safeRaw));
  const rawBox = Number(boxSize);
  const box = Number.isFinite(rawBox) && rawBox > 1 ? rawBox : 1;
  const uTrim = (unit || 'Nos').trim();
  const uLower = uTrim.toLowerCase();

  if (box <= 1) {
    return { primary: `${qty} ${uTrim}`, breakdown: '', boxes: 0, loosePieces: qty };
  }

  if (PACK_UNITS.has(uLower)) {
    const totalPieces = Math.round(qty * box);
    const boxes = Math.floor(totalPieces / box);
    const loosePieces = totalPieces - boxes * box;
    return {
      primary: `${qty} ${uTrim}`,
      breakdown: `${boxes} ${uTrim} + ${loosePieces} Nos (${totalPieces} Nos)`,
      boxes,
      loosePieces
    };
  }

  if (['nos', 'pcs', 'piece', 'pieces'].includes(uLower)) {
    const boxes = Math.floor(qty / box);
    const loosePieces = roundStock3(qty - boxes * box);
    return {
      primary: `${qty} ${uTrim}`,
      breakdown: `${boxes} ${packLabel} + ${loosePieces} ${uTrim}`,
      boxes,
      loosePieces
    };
  }

  return { primary: `${qty} ${uTrim}`, breakdown: '', boxes: 0, loosePieces: qty };
}
