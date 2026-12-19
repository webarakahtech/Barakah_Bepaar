import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { AdminMastersView } from '../../components/admin/AdminMastersView';
import { TamilKeyboardPopover } from '../../components/TamilKeyboardPopover';
import { applyImportedProductsToStore, parseProductImportWorkbook } from '../excelProductImport';
import {
  buildBoxAndPiecePairFactors,
  convertMasterPackUnitToNos,
  deriveMasterCompatibilityRates,
  formatPackAndPiecesBreakdown,
  generateDeterministicBarcodeFromCode,
  roundFactorPrecision,
  sanitizeShopRatesOnSave,
  shouldAutoNormalizePackToNos,
  validateCatalogCodeAndBarcodeCollisions
} from '../masterHelpers';
import {
  AdminProduct,
  AdminStoreData,
  ProductVariant,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  resolveShopSubMasterRate,
  validateShopRateOverride
} from '../shopStore';
import { generateCode39Bars, getPresetVariantsForBaseUnit, getUnitFactorToBase } from '../uom';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear()
  };
}

function makeProduct(overrides: Partial<AdminProduct> = {}): AdminProduct {
  return {
    id: 'prod-1',
    code: '612',
    name: 'BATH SOAP / குளியல் சோப்பு',
    tamilName: 'குளியல் சோப்பு',
    category: 'Personal Care',
    unit: 'Nos',
    boxSize: 24,
    purchasePrice: 18,
    mrp: 25,
    rate: 24,
    wholesaleRate: 22,
    branchRate: 23,
    extraRates: [],
    currentStock: 0,
    lowStockThreshold: 10,
    centralStock: 240,
    shopStocks: { 'shop-1': 24 },
    barcode: '8901000000612',
    lastSoldDaysAgo: 0,
    ...overrides
  };
}

function makeVariant(overrides: Partial<ProductVariant> = {}): ProductVariant {
  return {
    id: 'sm-1',
    code: '612-S1',
    label: 'SOAP PIECE (1 Nos)',
    barcode: '8901000006121',
    unit: 'Nos',
    factorToBase: 1,
    stockMode: 'master',
    archived: false,
    mrp: 25,
    rate: 24,
    wholesaleRate: 22,
    branchRate: 23,
    ...overrides
  };
}

describe('Enhanced Master Product, Sub-Master, Bulk Import & Barcode Suite', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      location: { origin: 'http://localhost', pathname: '/' }
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('1. Master Pack Unit Conversion & Exact Factor Precision', () => {
    it('converts Box master (boxSize=24) with Box & Piece Sub-Masters to Nos without 1.008 drift', () => {
      const boxSub = makeVariant({
        id: 'sm-box',
        code: '100-S1',
        label: '1 Box (24)',
        unit: 'Box',
        factorToBase: 1,
        rate: 560,
        mrp: 600
      });
      const pieceSub = makeVariant({
        id: 'sm-piece',
        code: '100-S2',
        label: '1 Piece',
        unit: 'Nos',
        factorToBase: roundFactorPrecision(1 / 24),
        rate: 25,
        mrp: 28
      });

      const converted = convertMasterPackUnitToNos({
        unit: 'Box',
        boxSize: 24,
        centralStock: 10,
        purchasePrice: 480,
        lowStockThreshold: 2,
        variants: [boxSub, pieceSub]
      });

      expect(converted.unit).toBe('Nos');
      expect(converted.centralStock).toBe(240);
      expect(converted.purchasePrice).toBe(20);
      expect(converted.lowStockThreshold).toBe(48);
      expect(converted.variants[0].factorToBase).toBe(24);
      expect(converted.variants[1].factorToBase).toBe(1);
    });

    it('builds exact Box & Piece pair factors and cancels repeating 1/24 fraction cleanly', () => {
      const pair = buildBoxAndPiecePairFactors('Box', 24);
      expect(pair.boxFactor).toBe(1);
      expect(pair.pieceFactor).toBeCloseTo(0.041667, 6);

      const ratio = pair.pieceFactor / getUnitFactorToBase('Nos', 'Box', 24);
      expect(ratio).toBe(1);
      expect(Number(ratio.toFixed(3))).toBe(1);

      const nosPair = buildBoxAndPiecePairFactors('Nos', 24);
      expect(nosPair.boxFactor).toBe(24);
      expect(nosPair.pieceFactor).toBe(1);
    });

    it('preserves repeating 6-decimal fractions while snapping near-3-decimal values cleanly', () => {
      expect(roundFactorPrecision(1 / 24)).toBe(0.041667);
      expect(roundFactorPrecision(1.00002)).toBe(1);
      expect(roundFactorPrecision(0)).toBe(0.001);
      expect(roundFactorPrecision(Number.NaN)).toBe(0.001);

      const unchanged = convertMasterPackUnitToNos({
        unit: 'Nos',
        boxSize: 24,
        centralStock: 50,
        purchasePrice: 20,
        lowStockThreshold: 5,
        variants: [makeVariant({ factorToBase: 1 })]
      });
      expect(unchanged.unit).toBe('Nos');
      expect(unchanged.centralStock).toBe(50);
      expect(unchanged.variants[0].factorToBase).toBe(1);
    });
  });

  describe('2. Derived Master Compatibility Rates', () => {
    it('falls back to existingProd rates when there are 0 active Sub-Masters', () => {
      const existing = makeProduct({
        rate: 120,
        mrp: 140,
        wholesaleRate: 110,
        branchRate: 115
      });

      expect(deriveMasterCompatibilityRates([], existing)).toEqual({
        rate: 120,
        mrp: 140,
        wholesaleRate: 110,
        branchRate: 115
      });

      const onlyArchived = [makeVariant({ archived: true, rate: 999 })];
      expect(deriveMasterCompatibilityRates(onlyArchived, existing)).toEqual({
        rate: 120,
        mrp: 140,
        wholesaleRate: 110,
        branchRate: 115
      });

      expect(deriveMasterCompatibilityRates([])).toEqual({
        rate: 0,
        mrp: 0,
        wholesaleRate: 0,
        branchRate: 0
      });
    });

    it('picks nearest-1 factor Sub-Master and falls back wholesale/branch/mrp to Rate 1 instead of 0', () => {
      const boxSub = makeVariant({
        id: 'sm-box',
        factorToBase: 24,
        rate: 560,
        mrp: 600,
        wholesaleRate: 520,
        branchRate: 540
      });
      const pieceSub = makeVariant({
        id: 'sm-piece',
        factorToBase: 1,
        rate: 25,
        mrp: 0,
        wholesaleRate: 0,
        branchRate: undefined
      });

      const derived = deriveMasterCompatibilityRates([boxSub, pieceSub]);
      expect(derived).toEqual({
        rate: 25,
        mrp: 25,
        wholesaleRate: 25,
        branchRate: 25
      });
    });
  });

  describe('3. Catalog Code & Barcode Uniqueness & Deterministic Fallback Barcodes', () => {
    it('rejects cross-product and intra-product code/barcode collisions while allowing editingProdId self-save', () => {
      const existingA = makeProduct({
        id: 'prod-A',
        code: '101',
        name: 'Turmeric Powder',
        barcode: '8901000000101',
        variants: [
          makeVariant({
            id: 'sm-a1',
            code: '101-S1',
            label: '250g Pack',
            barcode: '8901000001011'
          })
        ]
      });
      const existingB = makeProduct({
        id: 'prod-B',
        code: '202',
        name: 'Chilli Powder',
        barcode: '8901000000202',
        variants: [
          makeVariant({
            id: 'sm-b1',
            code: '202-S1',
            label: '500g Pack',
            barcode: '8901000002021'
          })
        ]
      });
      const catalog = [existingA, existingB];

      // 1) Master code collides with another product's Sub-Master code
      const masterVsSubCode = validateCatalogCodeAndBarcodeCollisions({
        products: catalog,
        editingProdId: null,
        parentCode: '101-s1',
        parentBarcode: '8909999999001',
        variants: []
      });
      expect(masterVsSubCode.ok).toBe(false);
      expect(masterVsSubCode.title).toBe('Duplicate Product Code');

      // 2) Duplicate Master Barcode (colliding with another product's Sub-Master barcode)
      const dupMasterBc = validateCatalogCodeAndBarcodeCollisions({
        products: catalog,
        editingProdId: null,
        parentCode: '303',
        parentBarcode: '8901000002021',
        variants: []
      });
      expect(dupMasterBc.ok).toBe(false);
      expect(dupMasterBc.title).toBe('Duplicate Master Barcode');

      // 3) Duplicate Sub-Master Code within product
      const intraSubCode = validateCatalogCodeAndBarcodeCollisions({
        products: catalog,
        editingProdId: null,
        parentCode: '303',
        parentBarcode: '8909999999002',
        variants: [
          makeVariant({ id: 'v1', code: '303-S1', barcode: '8909999999003' }),
          makeVariant({ id: 'v2', code: '303-s1', barcode: '8909999999004' })
        ]
      });
      expect(intraSubCode.ok).toBe(false);
      expect(intraSubCode.title).toBe('Duplicate Sub-Master Code');

      // 4) Duplicate Sub-Master Code across catalog
      const crossSubCode = validateCatalogCodeAndBarcodeCollisions({
        products: catalog,
        editingProdId: null,
        parentCode: '303',
        parentBarcode: '8909999999002',
        variants: [makeVariant({ id: 'v1', code: '202', barcode: '8909999999003' })]
      });
      expect(crossSubCode.ok).toBe(false);
      expect(crossSubCode.title).toBe('Duplicate Sub-Master Code');

      // 5) Duplicate Sub-Master Barcode across catalog (and within product)
      const crossSubBc = validateCatalogCodeAndBarcodeCollisions({
        products: catalog,
        editingProdId: null,
        parentCode: '303',
        parentBarcode: '8909999999002',
        variants: [makeVariant({ id: 'v1', code: '303-S1', barcode: '8901000000101' })]
      });
      expect(crossSubBc.ok).toBe(false);
      expect(crossSubBc.title).toBe('Duplicate Sub-Master Barcode');

      const intraSubBc = validateCatalogCodeAndBarcodeCollisions({
        products: catalog,
        editingProdId: null,
        parentCode: '303',
        parentBarcode: '8909999999002',
        variants: [makeVariant({ id: 'v1', code: '303-S1', barcode: '8909999999002' })]
      });
      expect(intraSubBc.ok).toBe(false);
      expect(intraSubBc.title).toBe('Duplicate Sub-Master Barcode');

      // 6) Re-saving edited product with its own existing codes/barcodes succeeds
      const selfResave = validateCatalogCodeAndBarcodeCollisions({
        products: catalog,
        editingProdId: 'prod-A',
        parentCode: existingA.code,
        parentBarcode: existingA.barcode,
        variants: existingA.variants || []
      });
      expect(selfResave).toEqual({ ok: true });
    });

    it('generates distinct deterministic barcodes for alphanumeric codes A1 vs B1', () => {
      const bcA1 = generateDeterministicBarcodeFromCode('A1');
      const bcB1 = generateDeterministicBarcodeFromCode('B1');
      expect(bcA1).toMatch(/^8901\d{9}$/);
      expect(bcB1).toMatch(/^8901\d{9}$/);
      expect(bcA1).not.toBe(bcB1);

      expect(generateDeterministicBarcodeFromCode('42')).toBe('8901000000042');
      expect(generateDeterministicBarcodeFromCode('')).toBe('');
    });
  });

  describe('4. Shop-Wise Rate Floor Sanitation & Archive Pruning', () => {
    it('prunes __base__ and archived Sub-Master keys on 0 -> N transition without inflating floorAdjustedCount', () => {
      const activePiece = makeVariant({ id: 'sm-piece', rate: 25, archived: false });
      const activeBox = makeVariant({ id: 'sm-box', rate: 560, archived: false });
      const archivedSub = makeVariant({ id: 'sm-arch', rate: 100, archived: true });

      const { nextShopRates, floorAdjustedCount } = sanitizeShopRatesOnSave(
        {
          'shop-1': {
            __base__: 24, // legacy direct key should be pruned silently
            'sm-arch': 80, // archived key should be pruned silently
            'sm-piece': 20, // below HQ Retail floor (25) -> raised to 25 (counts +1)
            'sm-box': 600 // above HQ Retail floor (560) -> preserved
          },
          'shop-2': {
            __base__: 30,
            'sm-arch': 110
          }
        },
        [activePiece, activeBox, archivedSub],
        25
      );

      expect(floorAdjustedCount).toBe(1);
      expect(nextShopRates).toEqual({
        'shop-1': {
          'sm-piece': 25,
          'sm-box': 600
        }
      });
      expect(nextShopRates['shop-2']).toBeUndefined();
    });

    it('enforces HQ Retail floor via validateShopRateOverride and resolveShopSubMasterRate', () => {
      const sub = makeVariant({ id: 'sm-piece', rate: 25 });
      const product = makeProduct({
        rate: 24,
        variants: [sub],
        shopRates: {
          'shop-1': { 'sm-piece': 20 }, // persisted below HQ floor
          'shop-2': { 'sm-piece': 28 }
        }
      });

      const rejected = validateShopRateOverride(product, 'shop-1', 'sm-piece', 21.5);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.minRate).toBe(25);
      }

      const accepted = validateShopRateOverride(product, 'shop-1', 'sm-piece', 27.5);
      expect(accepted).toEqual({ ok: true, rate: 27.5 });

      expect(resolveShopSubMasterRate(product, 'shop-1', 'sm-piece')).toBe(25);
      expect(resolveShopSubMasterRate(product, 'shop-2', 'sm-piece')).toBe(28);
      expect(resolveShopSubMasterRate(product, 'shop-3', 'sm-piece')).toBe(25);
    });
  });

  describe('5. Code39 Barcode Generation & Multi-Sheet Excel Bulk Import with Sub-Masters', () => {
    it('generates distinct scannable Code39 bar sequences for Master vs Sub-Master barcodes', () => {
      const masterBars = generateCode39Bars('8901000000612');
      const subBars = generateCode39Bars('8901000006121');

      expect(masterBars.bars.length).toBeGreaterThan(20);
      expect(subBars.bars.length).toBeGreaterThan(20);
      expect(masterBars.totalWidth).toBeGreaterThanOrEqual(40);
      expect(masterBars.bars).not.toEqual(subBars.bars);
    });

    it('parses multi-sheet workbook with SubMasters & ShopOpeningStock and applies cleanly to store', () => {
      const store = hydrateAdminStoreDefaults(loadAdminStore());
      // Existing product occupies '8906120000101' so auto-generated Sub-Master barcode must skip it
      const preExisting = makeProduct({
        id: 'prod-existing-collide',
        code: '900',
        name: 'EXISTING ITEM',
        barcode: '8906120000101',
        variants: [
          makeVariant({
            id: 'sm-old',
            code: '900-S1',
            barcode: '8909009000101'
          })
        ],
        shopRates: {
          'shop-1': {
            'sm-old': 20, // below new rate -> should be raised to floor on update
            'sm-orphan': 0 // zero/invalid -> should be dropped on update
          }
        }
      });
      const baseStore: AdminStoreData = {
        ...store,
        products: [preExisting]
      };

      const wb = XLSX.utils.book_new();
      const productsSheet = XLSX.utils.json_to_sheet([
        {
          'Product Code': '612',
          Barcode: '8901000000612',
          'Product Name': 'LUX SOAP / லக்ஸ் சோப்பு',
          Category: 'Personal Care',
          'Base Unit': 'Nos',
          'Pack Box Size': 24,
          'HQ Stock': 240,
          'Purchase Cost': 18,
          'Retail Rate': 0, // intentionally 0 because SubMasters sheet supplies rates
          'Low Stock Threshold': 24,
          'GST Percent': 18
        }
      ]);
      const subMastersSheet = XLSX.utils.json_to_sheet([
        {
          'Parent Product Code': '612',
          'SubMaster Code': '612-S1',
          'SubMaster Name': 'LUX BOX (24 Nos)',
          'Pack Size': 24,
          'Pack Unit': 'Nos',
          MRP: 600,
          'Retail Rate': 560,
          'Branch Rate': 540,
          'Wholesale Rate': 520
          // Barcode omitted -> auto-generated avoiding existing catalog barcodes
        },
        {
          'Parent Product Code': '612',
          'SubMaster Code': '612-S2',
          'SubMaster Name': 'LUX PIECE (1 Nos)',
          'Pack Size': 1,
          'Pack Unit': 'Nos',
          MRP: 25,
          'Retail Rate': 24,
          'Branch Rate': 23,
          'Wholesale Rate': 22,
          Barcode: '8901000006122'
        }
      ]);
      const shopOpeningSheet = XLSX.utils.json_to_sheet([
        {
          'Product Code': '612',
          'Shop Code': 'SH1',
          'Shop Stock': 48,
          'Shop Retail Price': 580
        }
      ]);

      XLSX.utils.book_append_sheet(wb, productsSheet, 'Products');
      XLSX.utils.book_append_sheet(wb, subMastersSheet, 'SubMasters');
      XLSX.utils.book_append_sheet(wb, shopOpeningSheet, 'ShopOpeningStock');

      const buffer = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
      const parsed = parseProductImportWorkbook(buffer, baseStore);

      expect(parsed.errorCount).toBe(0);
      expect(parsed.products).toHaveLength(1);
      expect(parsed.previewRows[0].messages.some(m => m.includes('Retail Rate is 0'))).toBe(false);

      const imported = parsed.products[0];
      expect(imported.variants).toHaveLength(2);
      const firstSubId = imported.variants![0].id;
      expect(imported.shopRates?.['shop-1']?.[firstSubId]).toBe(580);
      expect(imported.shopRates?.['shop-1']?.['__base__']).toBeUndefined();

      // Auto-generated Sub-Master barcode avoided preExisting.barcode
      expect(imported.variants![0].barcode).toBeTruthy();
      expect(imported.variants![0].barcode).not.toBe(preExisting.barcode);

      // Explicit colliding Sub-Master barcode against existing catalog is caught cleanly
      const collisionCheck = validateCatalogCodeAndBarcodeCollisions({
        products: baseStore.products,
        editingProdId: null,
        parentCode: imported.code,
        parentBarcode: imported.barcode,
        variants: [{ ...imported.variants![0], barcode: preExisting.variants![0].barcode }]
      });
      expect(collisionCheck.ok).toBe(false);
      expect(collisionCheck.title).toBe('Duplicate Sub-Master Barcode');

      // Apply imported product into store
      const applied = applyImportedProductsToStore(baseStore, parsed, 'update');
      expect(applied.addedCount).toBe(1);
      expect(applied.updatedCount).toBe(0);

      const storedNew = applied.nextStore.products.find(p => p.code === '612');
      expect(storedNew).toBeDefined();
      expect(storedNew!.shopRates?.['shop-1']?.[firstSubId]).toBe(580);
      expect(storedNew!.shopRates?.['shop-1']?.['__base__']).toBeUndefined();
    });
  });

  describe('6. AdminMastersView SSR Smoke Render', () => {
    it('renders Multi-SubMaster and Legacy Direct products without crashing', () => {
      const base = hydrateAdminStoreDefaults(loadAdminStore());
      const multiSubProd = makeProduct({
        id: 'prod-ssr-multi',
        code: '701',
        name: 'TATA SALT / டாடா உப்பு',
        tamilName: 'டாடா உப்பு',
        centralStock: 100,
        shopStocks: { 'shop-1': 20 },
        variants: [
          makeVariant({ id: 'ssr-v1', code: '701-S1', label: '500g Pack', factorToBase: 0.5, rate: 15 }),
          makeVariant({ id: 'ssr-v2', code: '701-S2', label: '1 Kg Pack', factorToBase: 1, rate: 28 })
        ]
      });
      const legacyDirectProd = makeProduct({
        id: 'prod-ssr-legacy',
        code: '702',
        name: 'LOOSE SUGAR / சர்க்கரை',
        tamilName: 'சர்க்கரை',
        centralStock: 50,
        shopStocks: { 'shop-1': 15 },
        variants: []
      });

      const store: AdminStoreData = {
        ...base,
        products: [multiSubProd, legacyDirectProd]
      };

      const html = renderToStaticMarkup(
        React.createElement(AdminMastersView, {
          store,
          searchQuery: '',
          onUpdateStore: vi.fn(),
          onNotify: vi.fn(),
          isEnglish: true
        })
      );

      expect(html).toContain('Master Inventory Item');
      expect(html).toContain('HQ Stock');
      expect(html).toContain('All Shop Stock');
      expect(html).toContain('2 POS SKUs');
      expect(html).toContain('Legacy Direct');
    });

    it('generates Box/Piece presets cleanly for Box Masters and renders TamilKeyboardPopover with Dark Mode CSS variables', () => {
      const boxPresets = getPresetVariantsForBaseUnit('Box', 24);
      expect(boxPresets).toHaveLength(2);
      expect(boxPresets[0].factorToBase).toBe(1);
      expect(boxPresets[1].unit).toBe('Nos');
      expect(boxPresets[1].factorToBase).toBeCloseTo(1 / 24, 5);

      const kbHtml = renderToStaticMarkup(
        React.createElement(TamilKeyboardPopover, {
          value: 'SOAP',
          onChange: vi.fn(),
          onClose: vi.fn()
        })
      );
      expect(kbHtml).toContain('var(--bb-surface-soft');
      expect(kbHtml).toContain('var(--bb-text-primary');
    });

    it('auto-detects Box+Piece masters for Nos normalization and formats exact X Box + Y Nos breakdowns', () => {
      const needNorm = shouldAutoNormalizePackToNos({
        unit: 'Box',
        boxSize: 60,
        variants: [
          makeVariant({ id: 'a1', unit: 'Box', factorToBase: 1 }),
          makeVariant({ id: 'a2', unit: 'Nos', factorToBase: 0.016667 })
        ]
      });
      expect(needNorm).toBe(true);
      expect(shouldAutoNormalizePackToNos({ unit: 'Nos', boxSize: 60, variants: [makeVariant({ id: 'a1', unit: 'Nos', factorToBase: 1 })] })).toBe(false);

      const nosFmt = formatPackAndPiecesBreakdown(539, 'Nos', 60);
      expect(nosFmt.primary).toBe('539 Nos');
      expect(nosFmt.breakdown).toBe('8 Box + 59 Nos');
      expect(nosFmt.boxes).toBe(8);
      expect(nosFmt.loosePieces).toBe(59);

      const boxFmt = formatPackAndPiecesBreakdown(10, 'Box', 60);
      expect(boxFmt.primary).toBe('10 Box');
      expect(boxFmt.breakdown).toBe('10 Box + 0 Nos (600 Nos)');

      // Weight/volume bulk Bag (1 Bag = 25 Kg with 1 Kg sub-unit) must NEVER normalize to Nos
      expect(
        shouldAutoNormalizePackToNos({
          unit: 'Bag',
          boxSize: 25,
          variants: [makeVariant({ id: 'b1', unit: 'Kg', factorToBase: 0.04 })]
        })
      ).toBe(false);

      // Guard non-finite qty
      expect(formatPackAndPiecesBreakdown(Infinity, 'Nos', 60).primary).toBe('0 Nos');
    });
  });
});
