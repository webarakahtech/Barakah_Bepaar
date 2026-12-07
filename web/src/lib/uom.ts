/**
 * Unit of Measurement (UOM) conversion helpers & quick-sell pack presets.
 * Supports Weight (Kg, g, Bag, Box), Volume (L, ml, Box), and Count (Nos, Pack, Dozen, Box, Bag).
 */

export const ALL_BASE_UNITS = ['Kg', 'g', 'L', 'ml', 'Nos', 'Box', 'Bag', 'Pack', 'Dozen'] as const;

export function getUomFamily(unit: string): 'weight' | 'volume' | 'count' {
  const u = (unit || '').trim().toLowerCase();
  if (u === 'kg' || u === 'g' || u === 'gram' || u === 'grams') return 'weight';
  if (u === 'l' || u === 'ltr' || u === 'ml' || u === 'litre' || u === 'liter') return 'volume';
  return 'count';
}

export function getCompatibleUnits(baseUnit: string): string[] {
  const fam = getUomFamily(baseUnit);
  if (fam === 'weight') return ['Kg', 'g', 'Bag', 'Box'];
  if (fam === 'volume') return ['L', 'ml', 'Box'];
  return ['Nos', 'Pack', 'Dozen', 'Box', 'Bag'];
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
export function getUnitFactorToBase(selectedUnit: string, baseUnit: string, boxSize = 1): number {
  const sel = (selectedUnit || '').trim().toLowerCase();
  const base = (baseUnit || '').trim().toLowerCase();
  const pack = Math.max(1, Number(boxSize) || 1);

  if (sel === base) return 1;

  // Bulk pack units relative to base unit
  if (sel === 'bag' || sel === 'box') {
    return base === 'bag' || base === 'box' ? 1 : pack;
  }
  if (sel === 'pack') {
    return 1;
  }
  if (sel === 'dozen') {
    return base === 'nos' || base === 'pack' ? 12 : 12;
  }

  // Weight conversions
  if (base === 'kg') {
    if (sel === 'g' || sel === 'gram' || sel === 'grams') return 0.001;
  }
  if (base === 'g' || base === 'gram' || base === 'grams') {
    if (sel === 'kg') return 1000;
  }

  // Volume conversions
  if (base === 'l' || base === 'ltr' || base === 'litre' || base === 'liter') {
    if (sel === 'ml') return 0.001;
  }
  if (base === 'ml') {
    if (sel === 'l' || sel === 'ltr' || sel === 'litre' || sel === 'liter') return 1000;
  }

  // Fallback if base is Bag/Box and selling in Kg/Nos
  if ((base === 'bag' || base === 'box') && (sel === 'kg' || sel === 'nos' || sel === 'l')) {
    return Number((1 / pack).toFixed(6));
  }

  return 1;
}

export interface GeneratedVariantPreset {
  label: string;
  tamilLabel: string;
  unit: string;
  factorToBase: number;
  rateMultiplier: number;
}

export function getPresetVariantsForBaseUnit(baseUnit: string, boxSize = 25): GeneratedVariantPreset[] {
  const fam = getUomFamily(baseUnit);
  const pack = Math.max(1, Number(boxSize) || 25);

  if (fam === 'weight') {
    return [
      { label: '250g', tamilLabel: '250கிராம்', unit: 'g', factorToBase: 0.25, rateMultiplier: 0.25 },
      { label: '500g', tamilLabel: '500கிராம்', unit: 'g', factorToBase: 0.5, rateMultiplier: 0.5 },
      { label: '1 Kg', tamilLabel: '1 கிலோ', unit: 'Kg', factorToBase: 1, rateMultiplier: 1 },
      { label: '2 Kg', tamilLabel: '2 கிலோ', unit: 'Kg', factorToBase: 2, rateMultiplier: 2 },
      { label: '5 Kg', tamilLabel: '5 கிலோ', unit: 'Kg', factorToBase: 5, rateMultiplier: 5 }
    ];
  }
  if (fam === 'volume') {
    return [
      { label: '250ml', tamilLabel: '250மி.லி', unit: 'ml', factorToBase: 0.25, rateMultiplier: 0.25 },
      { label: '500ml', tamilLabel: '500மி.லி', unit: 'ml', factorToBase: 0.5, rateMultiplier: 0.5 },
      { label: '1 Ltr', tamilLabel: '1 லிட்டர்', unit: 'L', factorToBase: 1, rateMultiplier: 1 },
      { label: '5 Ltr', tamilLabel: '5 லிட்டர்', unit: 'L', factorToBase: 5, rateMultiplier: 5 }
    ];
  }
  return [
    { label: '₹10 Pack', tamilLabel: '₹10 பாக்கெட்', unit: 'Nos', factorToBase: 1, rateMultiplier: 1 },
    { label: '₹20 Pack', tamilLabel: '₹20 பாக்கெட்', unit: 'Nos', factorToBase: 1, rateMultiplier: 2 },
    { label: `1 Box (${pack})`, tamilLabel: `1 பெட்டி (${pack})`, unit: 'Box', factorToBase: pack, rateMultiplier: pack }
  ];
}
