import { describe, expect, it } from 'vitest';
import {
  decodeScaleBarcode,
  generateCode39Bars,
  getCompatibleUnits,
  getUnitFactorToBase
} from '../uom';

describe('UOM Conversions', () => {
  it('computes gram-to-Kg and ml-to-L factors accurately', () => {
    expect(getUnitFactorToBase('g', 'Kg')).toBe(0.001);
    expect(getUnitFactorToBase('Kg', 'g')).toBe(1000);
    expect(getUnitFactorToBase('ml', 'L')).toBe(0.001);
    expect(getUnitFactorToBase('Dozen', 'Nos')).toBe(12);
    expect(getUnitFactorToBase('Box', 'Nos', 24)).toBe(24);
  });

  it('returns compatible units per measurement family', () => {
    expect(getCompatibleUnits('Kg')).toContain('g');
    expect(getCompatibleUnits('L')).toContain('ml');
    expect(getCompatibleUnits('Nos')).toContain('Dozen');
  });
});

describe('EAN-13 Weighing Scale Barcodes', () => {
  it('decodes weight-embedded barcodes (prefixes 20/21/27/29)', () => {
    const res = decodeScaleBarcode('2000461007505');
    expect(res).toEqual({
      prefix: '20',
      itemCode: '461',
      weightKg: 0.75
    });
  });

  it('decodes price-embedded barcodes (prefixes 22/28)', () => {
    expect(decodeScaleBarcode('2200461125005')).toEqual({
      prefix: '22',
      itemCode: '461',
      embeddedPrice: 125
    });
    expect(decodeScaleBarcode('2200461012500')).toEqual({
      prefix: '22',
      itemCode: '461',
      embeddedPrice: 12.5
    });
  });

  it('rejects non-scale EAN-13 and invalid lengths', () => {
    expect(decodeScaleBarcode('8901571001873')).toBeNull();
    expect(decodeScaleBarcode('12345')).toBeNull();
  });
});

describe('Code39 Barcode SVG Generator', () => {
  it('generates printable black bars within positive totalWidth', () => {
    const out = generateCode39Bars('1551');
    expect(out.bars.length).toBeGreaterThan(20);
    expect(out.totalWidth).toBeGreaterThan(40);
  });
});
