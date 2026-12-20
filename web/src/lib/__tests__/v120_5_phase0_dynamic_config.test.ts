import { describe, expect, it } from 'vitest';
import {
  getPresetVariantsForBaseUnit,
  getUomFamily,
  summarizePosCartQuantities,
  validatePosSellingAndBaseQty
} from '../uom';
import { convertMasterPackUnitToNos } from '../masterHelpers';
import { getDefaultCountUnitName, type AdminBaseUnit } from '../shopStore';

describe('Phase 0 Dynamic Configuration & UOM Semantics', () => {
  const baseUnitsWithPcs: AdminBaseUnit[] = [
    { id: 'unit-seed-1', code: 'U-01', name: 'Kilogram', description: 'Standard UOM', semanticType: 'weight', canonicalCode: 'KG' },
    { id: 'unit-seed-2', code: 'U-02', name: 'g', description: 'Standard UOM', semanticType: 'weight', canonicalCode: 'G' },
    { id: 'unit-seed-3', code: 'U-03', name: 'L', description: 'Standard UOM', semanticType: 'volume', canonicalCode: 'L' },
    { id: 'unit-seed-4', code: 'U-04', name: 'ml', description: 'Standard UOM', semanticType: 'volume', canonicalCode: 'ML' },
    { id: 'unit-seed-5', code: 'U-05', name: 'Pcs', description: 'Standard UOM', semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true },
    { id: 'unit-seed-6', code: 'U-06', name: 'Box', description: 'Standard UOM', semanticType: 'pack', canonicalCode: 'BOX' }
  ];

  it('UOM rename (Nos -> Pcs, Kg -> Kilogram) preserves semantics, defaults, and math', () => {
    expect(getDefaultCountUnitName({ baseUnits: baseUnitsWithPcs })).toBe('Pcs');

    const tinUnits = baseUnitsWithPcs.map(u => (u.code === 'U-05' ? { ...u, name: 'Tin' } : u));
    expect(getDefaultCountUnitName({ baseUnits: tinUnits })).toBe('Tin');

    // Renamed weight unit remains continuous
    expect(getUomFamily('Kilogram', baseUnitsWithPcs, 'unit-seed-1')).toBe('weight');
    expect(validatePosSellingAndBaseQty(0.5, 'Kilogram', 'Kilogram', 1)).toBeTruthy();

    // Renamed count unit remains discrete
    expect(getUomFamily('Pcs', baseUnitsWithPcs, 'unit-seed-5')).toBe('count');
    expect(validatePosSellingAndBaseQty(1, 'Pcs', 'Pcs', 1)).toEqual({ ok: true, baseQty: 1 });
    expect(validatePosSellingAndBaseQty(1.5, 'Pcs', 'Pcs', 1).ok).toBe(false);

    // 3 Boxes of 20 Pcs + 2 Pcs = 62 Pcs
    expect(
      summarizePosCartQuantities([
        { quantity: 3, unit: 'Box', baseQtyDeducted: 60, baseUnit: 'Pcs' },
        { quantity: 2, unit: 'Pcs', baseQtyDeducted: 2, baseUnit: 'Pcs' }
      ]).text
    ).toBe('62 Pcs');

    // Presets and pack conversion use configured count unit label
    const presets = getPresetVariantsForBaseUnit('Box', 20, baseUnitsWithPcs, 'unit-seed-6');
    expect(presets.some(p => p.unit === 'Pcs')).toBe(true);

    const converted = convertMasterPackUnitToNos({
      unit: 'Box',
      boxSize: 20,
      centralStock: 5,
      purchasePrice: 200,
      lowStockThreshold: 1,
      variants: [],
      targetCountUnit: 'Pcs'
    });
    expect(converted.unit).toBe('Pcs');
    expect(converted.centralStock).toBe(100);
  });
});
