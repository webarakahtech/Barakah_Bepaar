/**
 * Unit of Measurement (UOM) conversion helpers & quick-sell pack presets.
 * Supports Weight (Kg, g, Bag, Box), Volume (L, ml, Box), and Count (Nos, Pack, Dozen, Box, Bag).
 */

export const ALL_BASE_UNITS = ['Kg', 'g', 'L', 'ml', 'Nos', 'Box', 'Bag', 'Pack', 'Dozen'] as const;

/** Schema-compatible stock ceiling matching MySQL DECIMAL(12,3). */
export const MAX_SCHEMA_STOCK_QTY = 999999999.999;
export const MAX_SCHEMA_STOCK_MILLI = 999999999999;

export function toMilliUnits(qty: number): number {
  const n = Number(qty);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000);
}

export function fromMilliUnits(milli: number): number {
  return Number((milli / 1000).toFixed(3));
}

export function roundStock3(qty: number): number {
  return fromMilliUnits(toMilliUnits(qty));
}

export function addStock3(a: number, b: number): number {
  return fromMilliUnits(toMilliUnits(a) + toMilliUnits(b));
}

export function subStock3(a: number, b: number): number {
  return Math.max(0, fromMilliUnits(toMilliUnits(a) - toMilliUnits(b)));
}

export function sumShopStocks(shopStocks?: Record<string, number>): number {
  if (!shopStocks) return 0;
  let totalMilli = 0;
  for (const qty of Object.values(shopStocks)) {
    totalMilli += Math.max(0, toMilliUnits(Number(qty) || 0));
  }
  return fromMilliUnits(totalMilli);
}

export function generateUniqueSubMasterCode(
  existingCodes: Set<string>,
  parentCode: string
): string {
  const cleanParent = (parentCode || 'SUB').trim().replace(/[^A-Za-z0-9]/g, '') || 'SUB';
  let seq = 1;
  while (true) {
    const candidate = `${cleanParent}-S${seq}`;
    const key = candidate.toUpperCase();
    if (!existingCodes.has(key)) {
      existingCodes.add(key);
      return candidate;
    }
    seq += 1;
  }
}

export function generateSubMasterBarcode(
  existingBarcodes: Set<string>,
  parentCode: string,
  subCode: string
): string {
  const baseDigits = `${parentCode}${subCode}`.replace(/\D/g, '') || '100';
  let seq = 1;
  while (true) {
    const suffix = String(seq).padStart(2, '0');
    const core = `${baseDigits}${suffix}`.slice(-9).padStart(9, '0');
    const candidate = `890${core}`;
    if (!existingBarcodes.has(candidate)) {
      existingBarcodes.add(candidate);
      return candidate;
    }
    seq += 1;
  }
}

export type UomSemanticType = 'count' | 'weight' | 'volume' | 'pack';

export interface UomDefinitionLike {
  id?: string;
  code?: string;
  name: string;
  semanticType?: UomSemanticType;
  canonicalCode?: string;
  isDefaultCount?: boolean;
}

export function inferUomMetadata(
  unitName: string,
  code?: string
): { semanticType: UomSemanticType; canonicalCode?: string; isDefaultCount?: boolean } {
  const u = (unitName || '').trim().toLowerCase();
  const c = (code || '').trim().toUpperCase();
  if (c === 'U-01' || u === 'kg' || u === 'kgs' || u === 'kilo' || u === 'kilogram' || u === 'kilograms') {
    return { semanticType: 'weight', canonicalCode: 'KG' };
  }
  if (c === 'U-02' || u === 'g' || u === 'gm' || u === 'gms' || u === 'gram' || u === 'grams') {
    return { semanticType: 'weight', canonicalCode: 'G' };
  }
  if (c === 'U-03' || u === 'l' || u === 'lt' || u === 'ltr' || u === 'ltrs' || u === 'litre' || u === 'liter' || u === 'litres' || u === 'liters') {
    return { semanticType: 'volume', canonicalCode: 'L' };
  }
  if (c === 'U-04' || u === 'ml' || u === 'millilitre' || u === 'milliliter') {
    return { semanticType: 'volume', canonicalCode: 'ML' };
  }
  if (c === 'U-05' || u === 'nos' || u === 'pcs' || u === 'pc' || u === 'piece' || u === 'pieces') {
    return { semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true };
  }
  if (c === 'U-06' || u === 'box' || u === 'boxes') {
    return { semanticType: 'pack', canonicalCode: 'BOX' };
  }
  if (c === 'U-07' || u === 'bag' || u === 'bags') {
    return { semanticType: 'pack', canonicalCode: 'BAG' };
  }
  if (c === 'U-08' || u === 'pack' || u === 'packs' || u === 'pkt') {
    return { semanticType: 'pack', canonicalCode: 'PACK' };
  }
  if (c === 'U-09' || u === 'dozen' || u === 'doz') {
    return { semanticType: 'pack', canonicalCode: 'DOZEN' };
  }
  return { semanticType: 'count' };
}

export function resolveUomDefinition(
  unit: string,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string,
  productBaseUnit?: string
): { semanticType: UomSemanticType; canonicalCode?: string; name: string; isDefaultCount?: boolean } {
  const norm = (unit || '').trim().toLowerCase();
  const normProdBase = (productBaseUnit || '').trim().toLowerCase();
  const effectiveBaseUnitId =
    baseUnitId && (!normProdBase || !norm || norm === normProdBase)
      ? baseUnitId
      : undefined;
  if (baseUnits && baseUnits.length > 0) {
    const byId = effectiveBaseUnitId ? baseUnits.find(b => b.id && b.id === effectiveBaseUnitId) : undefined;
    const byName = !byId && norm ? baseUnits.find(b => b.name.trim().toLowerCase() === norm) : undefined;
    const found = byId || byName;
    if (found) {
      const inferred = inferUomMetadata(found.name, found.code);
      return {
        semanticType: found.semanticType || inferred.semanticType,
        canonicalCode: found.canonicalCode || inferred.canonicalCode,
        name: found.name,
        isDefaultCount: found.isDefaultCount ?? inferred.isDefaultCount
      };
    }
  }
  const inferred = inferUomMetadata(unit);
  return { ...inferred, name: (unit || '').trim() || 'Nos' };
}

export function getCanonicalUnitToken(
  unit: string,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string,
  productBaseUnit?: string
): string {
  const def = resolveUomDefinition(unit, baseUnits, baseUnitId, productBaseUnit);
  if (def.canonicalCode) return def.canonicalCode.toLowerCase();
  return (unit || '').trim().toLowerCase();
}

export function getDefaultCountUnit(baseUnits?: UomDefinitionLike[]): string {
  if (baseUnits && baseUnits.length > 0) {
    const explicit = baseUnits.find(u => u.isDefaultCount);
    if (explicit?.name?.trim()) return explicit.name.trim();
    const bySemantic = baseUnits.find(u => (u.semanticType || inferUomMetadata(u.name, u.code).semanticType) === 'count');
    if (bySemantic?.name?.trim()) return bySemantic.name.trim();
  }
  return 'Nos';
}

export function getUomFamily(
  unit: string,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string,
  productBaseUnit?: string
): 'weight' | 'volume' | 'count' {
  const def = resolveUomDefinition(unit, baseUnits, baseUnitId, productBaseUnit);
  if (def.semanticType === 'weight') return 'weight';
  if (def.semanticType === 'volume') return 'volume';
  return 'count';
}

export function isDiscreteSellingUnit(
  unit: string,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string,
  productBaseUnit?: string
): boolean {
  return getUomFamily(unit, baseUnits, baseUnitId, productBaseUnit) === 'count';
}

export interface PosQtySummaryLine {
  quantity: number;
  unit?: string;
  baseQtyDeducted?: number;
  baseUnit?: string;
  baseUnitId?: string;
}

function fmtSummaryQty(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return Number.isInteger(r) ? String(r) : r.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * POS-05: unit-aware cart quantity summary. Never labels everything "Nos" and never adds
 * incompatible dimensions. Weight normalizes to Kg, volume to L; count lines normalize to the
 * shared Master base unit when every count line shares one, else listed per selling unit.
 */
export function summarizePosCartQuantities(
  lines: PosQtySummaryLine[],
  baseUnits?: UomDefinitionLike[]
): { text: string; lineCount: number; isMixed: boolean } {
  const lineCount = lines.length;
  if (lineCount === 0) return { text: '0 Items', lineCount: 0, isMixed: false };
  let kg = 0;
  let litres = 0;
  let hasWeight = false;
  let hasVolume = false;
  const countLines: PosQtySummaryLine[] = [];
  for (const l of lines) {
    const unit = (l.unit || l.baseUnit || getDefaultCountUnit(baseUnits)).trim();
    const fam = getUomFamily(unit, baseUnits, l.baseUnitId, l.baseUnit);
    const canon = getCanonicalUnitToken(unit, baseUnits, l.baseUnitId, l.baseUnit);
    const q = Number(l.quantity) || 0;
    if (fam === 'weight') {
      hasWeight = true;
      kg += canon === 'g' || canon === 'gram' || canon === 'grams' ? q / 1000 : q;
    } else if (fam === 'volume') {
      hasVolume = true;
      litres += canon === 'ml' ? q / 1000 : q;
    } else {
      countLines.push({ ...l, unit });
    }
  }
  const kgLbl = baseUnits?.find(b => getCanonicalUnitToken(b.name, baseUnits, b.id) === 'kg')?.name || 'Kg';
  const lLbl = baseUnits?.find(b => getCanonicalUnitToken(b.name, baseUnits, b.id) === 'l')?.name || 'L';
  const parts: string[] = [];
  if (hasWeight) parts.push(`${fmtSummaryQty(kg)} ${kgLbl}`);
  if (hasVolume) parts.push(`${fmtSummaryQty(litres)} ${lLbl}`);
  if (countLines.length > 0) {
    const sellUnits = new Set(countLines.map(l => (l.unit || '').toLowerCase()));
    const baseUnitSet = new Set(countLines.map(l => (l.baseUnit || '').toLowerCase()));
    const sharedBase = baseUnitSet.size === 1 ? countLines[0].baseUnit || '' : '';
    if (sellUnits.size === 1) {
      parts.push(`${fmtSummaryQty(countLines.reduce((s, l) => s + (Number(l.quantity) || 0), 0))} ${countLines[0].unit}`);
    } else if (
      sharedBase &&
      getUomFamily(sharedBase, baseUnits, countLines[0].baseUnitId, sharedBase) === 'count' &&
      countLines.every(l => Number.isFinite(l.baseQtyDeducted))
    ) {
      parts.push(`${fmtSummaryQty(countLines.reduce((s, l) => s + Number(l.baseQtyDeducted || 0), 0))} ${sharedBase}`);
    } else {
      const byUnit = new Map<string, number>();
      for (const l of countLines) {
        const key = l.unit || getDefaultCountUnit(baseUnits);
        byUnit.set(key, (byUnit.get(key) || 0) + (Number(l.quantity) || 0));
      }
      byUnit.forEach((v, k) => parts.push(`${fmtSummaryQty(v)} ${k}`));
    }
  }
  const isMixed = parts.length > 1;
  const text = isMixed ? `${lineCount} Lines · ${parts.join(' + ')}` : parts[0];
  return { text, lineCount, isMixed };
}

export function isExactThreeDecimalStockQty(qty: number): boolean {
  if (!Number.isFinite(qty) || qty < 0.001 - 1e-9) return false;
  const scaled = qty * 1000;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

export interface PosQtyValidationResult {
  ok: boolean;
  error?: string;
  baseQty?: number;
}

export function validatePosSellingAndBaseQty(
  qty: number,
  sellingUnit: string,
  baseUnit: string,
  boxSize = 1,
  customFactorToBase?: number,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string
): PosQtyValidationResult {
  if (!Number.isFinite(qty) || qty <= 0) {
    return { ok: false, error: 'Quantity must be greater than zero.' };
  }
  const unitLabel = (sellingUnit || baseUnit || 'Nos').trim() || 'Nos';
  const matchedSellingDef = baseUnits && baseUnits.length > 0
    ? baseUnits.find(u => (u.name || '').trim().toLowerCase() === unitLabel.toLowerCase())
    : undefined;
  const effectiveUnitId = matchedSellingDef?.id || (unitLabel.toLowerCase() === (baseUnit || '').trim().toLowerCase() ? baseUnitId : undefined);
  if (isDiscreteSellingUnit(unitLabel, baseUnits, effectiveUnitId) && Math.abs(qty - Math.round(qty)) >= 1e-6) {
    return {
      ok: false,
      error: `${unitLabel} items must be sold in whole numbers (fractional quantity ${qty} is not allowed).`,
    };
  }
  const ratio = getUnitFactorRatio(unitLabel, baseUnit, boxSize, baseUnits, baseUnitId);
  const rawBaseQty =
    customFactorToBase && Number.isFinite(customFactorToBase) && customFactorToBase > 0
      ? qty * customFactorToBase
      : (qty * ratio.num) / ratio.den;

  if (!isExactThreeDecimalStockQty(rawBaseQty)) {
    return {
      ok: false,
      error: `Quantity ${qty} ${unitLabel} resolves to ${Number(rawBaseQty.toFixed(6))} ${baseUnit}, which cannot be represented in 3-decimal inventory precision.`,
    };
  }
  const normalizedBase = Number((Math.round(rawBaseQty * 1000) / 1000).toFixed(3));
  return { ok: true, baseQty: normalizedBase };
}

export function getCompatibleUnits(baseUnit: string, baseUnits?: UomDefinitionLike[], baseUnitId?: string): string[] {
  const def = resolveUomDefinition(baseUnit, baseUnits, baseUnitId);
  const canon = getCanonicalUnitToken(baseUnit, baseUnits, baseUnitId);
  const fam = getUomFamily(baseUnit, baseUnits, baseUnitId);
  const primaryName = (baseUnit || '').trim() || def.name;

  const findByCanon = (target: string, fallback: string) =>
    baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === target)?.name || fallback;

  const kgName = findByCanon('kg', 'Kg');
  const gName = findByCanon('g', 'g');
  const lName = findByCanon('l', 'L');
  const mlName = findByCanon('ml', 'ml');
  const countName = getDefaultCountUnit(baseUnits);
  const boxName = findByCanon('box', 'Box');
  const bagName = findByCanon('bag', 'Bag');
  const packName = findByCanon('pack', 'Pack');
  const dozenName = findByCanon('dozen', 'Dozen');

  const uniq = (list: string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of list) {
      const clean = (item || '').trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  };

  if (fam === 'weight') {
    // Weighted products (including weight-semantic Bag or renamed Kilogram) never mix discrete Nos/Pack
    return uniq([primaryName, kgName, gName, bagName, boxName]);
  }
  if (fam === 'volume') {
    return uniq([primaryName, lName, mlName, boxName]);
  }
  if (canon === 'bag') {
    return uniq([primaryName, bagName, kgName, gName, countName, packName]);
  }
  return uniq([primaryName, countName, packName, dozenName, boxName, bagName]);
}

/**
 * Returns how many `baseUnit`s are deducted per 1 `selectedUnit`.
 * Examples:
 *  - base='Kg', selected='g'      -> 0.001
 *  - base='Kg', selected='Kg'     -> 1
 *  - base='Kg', selected='Bag'    -> boxSize (e.g. 20 or 25)
 *  - base='Nos', selected='Dozen' -> 12
 *  - base='Nos', selected='Box'   -> boxSize
 */
export interface UnitFactorRatio {
  num: number;
  den: number;
  factor: number;
}

/**
 * Computes exact rational conversion ratio (num / den) from a POS selling unit
 * into the product's Base Master unit so intermediate unit-price scaling
 * never loses sub-paise or repeating-decimal precision.
 */
export function getUnitFactorRatio(
  selectedUnit: string,
  baseUnit: string,
  boxSize = 1,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string
): UnitFactorRatio {
  const selDef = resolveUomDefinition(selectedUnit, baseUnits, baseUnitId, baseUnit);
  const baseDef = resolveUomDefinition(baseUnit, baseUnits, baseUnitId, baseUnit);
  const sel = getCanonicalUnitToken(selectedUnit, baseUnits, baseUnitId, baseUnit);
  const base = getCanonicalUnitToken(baseUnit, baseUnits, baseUnitId, baseUnit);
  const pack = Math.max(1, Number(boxSize) || 1);

  if (sel === base) return { num: 1, den: 1, factor: 1 };

  const isSingleCountSel = sel === 'nos' || sel === 'pack' || selDef.semanticType === 'count';

  // Bulk pack units relative to base unit
  if (sel === 'bag' || sel === 'box') {
    const num = base === 'bag' || base === 'box' ? 1 : pack;
    return { num, den: 1, factor: num };
  }
  if (sel === 'pack') {
    if (base === 'box' || base === 'bag') {
      return { num: 1, den: pack, factor: Number((1 / pack).toFixed(8)) };
    }
    return { num: 1, den: 1, factor: 1 };
  }
  if (sel === 'dozen') {
    if (base === 'bag' || base === 'box') {
      return { num: 12, den: pack, factor: Number((12 / pack).toFixed(8)) };
    }
    return { num: 12, den: 1, factor: 12 };
  }

  // Weight conversions
  if (base === 'kg' || (baseDef.semanticType === 'weight' && base !== 'g' && base !== 'gram' && base !== 'grams' && base !== 'bag')) {
    if (sel === 'g' || sel === 'gram' || sel === 'grams') return { num: 1, den: 1000, factor: 0.001 };
  }
  if (base === 'g' || base === 'gram' || base === 'grams') {
    if (sel === 'kg') return { num: 1000, den: 1, factor: 1000 };
  }

  // Volume conversions
  if (base === 'l' || base === 'ltr' || base === 'litre' || base === 'liter' || (baseDef.semanticType === 'volume' && base !== 'ml')) {
    if (sel === 'ml') return { num: 1, den: 1000, factor: 0.001 };
  }
  if (base === 'ml') {
    if (sel === 'l' || sel === 'ltr' || sel === 'litre' || sel === 'liter') return { num: 1000, den: 1, factor: 1000 };
  }

  // Splitting from Dozen/Bag/Box into individual/weight units
  if (base === 'dozen' && isSingleCountSel) {
    return { num: 1, den: 12, factor: Number((1 / 12).toFixed(8)) };
  }
  if ((base === 'bag' || base === 'box') && (sel === 'kg' || sel === 'l' || isSingleCountSel)) {
    return { num: 1, den: pack, factor: Number((1 / pack).toFixed(8)) };
  }
  if ((base === 'bag' || base === 'box') && (sel === 'g' || sel === 'ml')) {
    const den = pack * 1000;
    return { num: 1, den, factor: Number((1 / den).toFixed(8)) };
  }

  return { num: 1, den: 1, factor: 1 };
}

export function getUnitFactorToBase(
  selectedUnit: string,
  baseUnit: string,
  boxSize = 1,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string
): number {
  return getUnitFactorRatio(selectedUnit, baseUnit, boxSize, baseUnits, baseUnitId).factor;
}

export interface GeneratedVariantPreset {
  label: string;
  tamilLabel: string;
  unit: string;
  factorToBase: number;
  rateMultiplier: number;
}

export function getPresetVariantsForBaseUnit(
  baseUnit: string,
  boxSize = 25,
  baseUnits?: UomDefinitionLike[],
  baseUnitId?: string
): GeneratedVariantPreset[] {
  const fam = getUomFamily(baseUnit, baseUnits, baseUnitId);
  const canon = getCanonicalUnitToken(baseUnit, baseUnits, baseUnitId);
  const pack = Math.max(1, Number(boxSize) || 25);
  const countLbl = getDefaultCountUnit(baseUnits);
  const kgLbl = baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'kg')?.name || 'Kg';
  const lLbl = baseUnits?.find(u => getCanonicalUnitToken(u.name, baseUnits, u.id) === 'l')?.name || 'L';

  if (fam === 'weight') {
    return [
      { label: '250g', tamilLabel: '250கிராம்', unit: 'g', factorToBase: 0.25, rateMultiplier: 0.25 },
      { label: '500g', tamilLabel: '500கிராம்', unit: 'g', factorToBase: 0.5, rateMultiplier: 0.5 },
      { label: `1 ${kgLbl}`, tamilLabel: '1 கிலோ', unit: kgLbl, factorToBase: 1, rateMultiplier: 1 },
      { label: `2 ${kgLbl}`, tamilLabel: '2 கிலோ', unit: kgLbl, factorToBase: 2, rateMultiplier: 2 },
      { label: `5 ${kgLbl}`, tamilLabel: '5 கிலோ', unit: kgLbl, factorToBase: 5, rateMultiplier: 5 }
    ];
  }
  if (fam === 'volume') {
    return [
      { label: '250ml', tamilLabel: '250மி.லி', unit: 'ml', factorToBase: 0.25, rateMultiplier: 0.25 },
      { label: '500ml', tamilLabel: '500மி.லி', unit: 'ml', factorToBase: 0.5, rateMultiplier: 0.5 },
      { label: '1 Ltr', tamilLabel: '1 லிட்டர்', unit: lLbl, factorToBase: 1, rateMultiplier: 1 },
      { label: '5 Ltr', tamilLabel: '5 லிட்டர்', unit: lLbl, factorToBase: 5, rateMultiplier: 5 }
    ];
  }
  if (['box', 'bag', 'pack'].includes(canon)) {
    return [
      { label: `1 ${baseUnit}`, tamilLabel: `1 ${baseUnit}`, unit: baseUnit, factorToBase: 1, rateMultiplier: 1 },
      { label: `1 ${countLbl}`, tamilLabel: '1 துண்டு', unit: countLbl, factorToBase: Number((1 / pack).toFixed(6)), rateMultiplier: Number((1 / pack).toFixed(6)) }
    ];
  }
  return [
    { label: '₹10 Pack', tamilLabel: '₹10 பாக்கெட்', unit: countLbl, factorToBase: 1, rateMultiplier: 1 },
    { label: '₹20 Pack', tamilLabel: '₹20 பாக்கெட்', unit: countLbl, factorToBase: 1, rateMultiplier: 2 },
    { label: `1 Box (${pack})`, tamilLabel: `1 பெட்டி (${pack})`, unit: 'Box', factorToBase: pack, rateMultiplier: pack }
  ];
}

export interface DecodedScaleBarcode {
  prefix: string;
  itemCode: string;
  weightKg?: number;
  embeddedPrice?: number;
}

/**
 * Decodes 12-13 digit Indian supermarket EAN-13 scale barcodes:
 * - Prefixes 20, 21, 27, 29 -> 5-digit item code + 5-digit weight in grams (e.g. 2000461007505 = code 461, 0.750 Kg)
 * - Prefixes 22, 28 -> 5-digit item code + 5-digit price in paise (e.g. 2200461012500 = code 461, Rs 125.00)
 */
export function decodeScaleBarcode(raw: string): DecodedScaleBarcode | null {
  const digits = (raw || '').trim().replace(/\D/g, '');
  if (digits.length !== 12 && digits.length !== 13) return null;
  const prefix = digits.slice(0, 2);
  if (!['20', '21', '22', '27', '28', '29'].includes(prefix)) return null;

  const rawCode = digits.slice(2, 7);
  const itemCode = rawCode.replace(/^0+/, '') || rawCode;
  const valDigits = parseInt(digits.slice(7, 12), 10);
  if (Number.isNaN(valDigits) || valDigits <= 0) return null;

  if (prefix === '22' || prefix === '28') {
    return {
      prefix,
      itemCode,
      embeddedPrice: Number((valDigits / 100).toFixed(2))
    };
  }
  return {
    prefix,
    itemCode,
    weightKg: Number((valDigits / 1000).toFixed(3))
  };
}

const CODE39_PATTERNS: Record<string, string> = {
  '0': 'nnnwwnwnn', '1': 'wnnwnnnnw', '2': 'nnwwnnnnw', '3': 'wnwwnnnnn',
  '4': 'nnnwwnnnw', '5': 'wnnwwnnnn', '6': 'nnwwwnnnn', '7': 'nnnwnnwnw',
  '8': 'wnnwnnwnn', '9': 'nnwwnnwnn', A: 'wnnnnwnnw', B: 'nnwnnwnnw',
  C: 'wnwnnwnnn', D: 'nnnnwwnnw', E: 'wnnnwwnnn', F: 'nnwnwwnnn',
  G: 'nnnnnwwnw', H: 'wnnnnwwnn', I: 'nnwnnwwnn', J: 'nnnnwwwnn',
  K: 'wnnnnnnww', L: 'nnwnnnnww', M: 'wnwnnnnwn', N: 'nnnnwnnww',
  O: 'wnnnwnnwn', P: 'nnwnwnnwn', Q: 'nnnnnnwww', R: 'wnnnnnwwn',
  S: 'nnwnnnwwn', T: 'nnnnwnwwn', U: 'wwnnnnnnw', V: 'nwwnnnnnw',
  W: 'wwwnnnnnn', X: 'nwnnwnnnw', Y: 'wwnnwnnnn', Z: 'nwwnwnnnn',
  '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '*': 'nwnnwnwnn',
  '$': 'nwnwnwnnn', '/': 'nwnwnnnwn', '+': 'nwnnnwnwn', '%': 'nnnwnwnwn'
};

export function generateCode39Bars(value: string): { bars: { x: number; w: number }[]; totalWidth: number } {
  const safe = `*${(value || '0').toUpperCase().replace(/[^0-9A-Z\-. $/+%]/g, '')}*`;
  const narrow = 1.4;
  const wide = 3.2;
  const gap = 1.5;
  const bars: { x: number; w: number }[] = [];
  let cursor = 0;

  for (let i = 0; i < safe.length; i++) {
    const pattern = CODE39_PATTERNS[safe[i]] || CODE39_PATTERNS['-'];
    for (let j = 0; j < 9; j++) {
      const w = pattern[j] === 'w' ? wide : narrow;
      if (j % 2 === 0) {
        bars.push({ x: cursor, w });
      }
      cursor += w;
    }
    cursor += gap;
  }
  return { bars, totalWidth: Math.max(40, cursor) };
}
