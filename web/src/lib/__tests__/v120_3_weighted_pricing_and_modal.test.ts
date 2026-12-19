import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyActiveOfferWithSubMasters,
  computeInclusiveTaxAmount,
  computeInvoiceNetRoundOff,
  computePosLineTotal,
  computePosUnitChangeQuote,
  formatPosQty,
  formatPosUnitRate,
  isRateBelowFloor
} from '../posBillingHelpers';
import { getUnitFactorRatio, getUnitFactorToBase } from '../uom';
import {
  AdminProduct,
  AdminStoreData,
  RetailSchemeRule,
  getSharedInvoicesForPos,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  recordPosSalesReturnToStore,
  saveAdminStore
} from '../shopStore';
import type { Invoice, Product } from '../../types';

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

function makeWeightedAdmin(rate: number, overrides: Partial<AdminProduct> = {}): AdminProduct {
  return {
    id: `p-wt-${rate}`,
    code: '144',
    name: 'MANJAL KOMBU',
    tamilName: 'கொம்பு மஞ்சள்',
    category: 'Spices',
    unit: 'Kg',
    boxSize: 50,
    purchasePrice: Number((rate * 0.78).toFixed(4)),
    mrp: Number((rate * 1.1).toFixed(4)),
    rate,
    wholesaleRate: rate,
    branchRate: rate,
    extraRates: [],
    centralStock: 200,
    shopStocks: { 'shop-1': 18 },
    currentStock: 18,
    lowStockThreshold: 5,
    lastSoldDaysAgo: 0,
    taxSlabId: 'TAX-5',
    hsnCode: '0910',
    barcode: '8901000000144',
    variants: [],
    shopRates: {},
    ...overrides
  };
}

function toPosProduct(ap: AdminProduct, shopId = 'shop-1'): Product {
  return {
    id: ap.id,
    code: ap.code,
    name: ap.name,
    tamilName: ap.tamilName || '',
    mrp: ap.mrp,
    rate: ap.shopRates?.[shopId]?.['__base__'] ?? ap.rate,
    hqBaseRate: ap.rate,
    wholesaleRate: ap.wholesaleRate,
    branchRate: ap.branchRate,
    unit: ap.unit,
    boxSize: ap.boxSize,
    isDecimal: true,
    isWeighingMachine: true,
    taxSlabId: ap.taxSlabId || 'TAX-5',
    hsnCode: ap.hsnCode,
    barcode: ap.barcode || '',
    currentStock: ap.shopStocks?.[shopId] ?? 0,
    baseProductId: ap.id,
    masterUnit: ap.unit,
    masterStock: ap.shopStocks?.[shopId] ?? 0,
    factorToBase: 1,
    stockMode: 'master'
  };
}

const getTaxPct = (slab?: string) => (slab === 'TAX-5' ? 5 : slab === 'TAX-18' ? 18 : 0);

describe('v1.20.3 Mandatory Weighted Pricing Matrix & Unit Precision', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    vi.stubGlobal(
      'CustomEvent',
      class MockCustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('produces identical monetary totals between Kg and grams across ₹1, ₹5, ₹35, ₹165, ₹180/Kg', () => {
    const cases: Array<{ rateKg: number; grams: number; kgQty: number; expected: number; expectedRateFmt: string }> = [
      { rateKg: 1, grams: 250, kgQty: 0.25, expected: 0.25, expectedRateFmt: '0.001' },
      { rateKg: 1, grams: 1000, kgQty: 1, expected: 1.0, expectedRateFmt: '0.001' },
      { rateKg: 5, grams: 500, kgQty: 0.5, expected: 2.5, expectedRateFmt: '0.005' },
      { rateKg: 35, grams: 500, kgQty: 0.5, expected: 17.5, expectedRateFmt: '0.035' },
      { rateKg: 165, grams: 100, kgQty: 0.1, expected: 16.5, expectedRateFmt: '0.165' },
      { rateKg: 165, grams: 500, kgQty: 0.5, expected: 82.5, expectedRateFmt: '0.165' },
      { rateKg: 165, grams: 1000, kgQty: 1, expected: 165.0, expectedRateFmt: '0.165' },
      { rateKg: 180, grams: 125, kgQty: 0.125, expected: 22.5, expectedRateFmt: '0.18' }
    ];

    for (const c of cases) {
      const adminProd = makeWeightedAdmin(c.rateKg);
      const posProd = toPosProduct(adminProd);

      const gramQuote = computePosUnitChangeQuote({
        selectedProduct: posProd,
        newUnit: 'g',
        rateType: '1 RRate',
        adminProducts: [adminProd],
        shopId: 'shop-1',
        getTaxPercentFromSlab: getTaxPct
      });
      const kgQuote = computePosUnitChangeQuote({
        selectedProduct: posProd,
        newUnit: 'Kg',
        rateType: '1 RRate',
        adminProducts: [adminProd],
        shopId: 'shop-1',
        getTaxPercentFromSlab: getTaxPct
      });

      expect(gramQuote.factor).toBe(0.001);
      expect(gramQuote.rate).toBeGreaterThan(0);
      expect(formatPosUnitRate(gramQuote.rate)).toBe(c.expectedRateFmt);
      expect(computePosLineTotal(c.grams, gramQuote.rate)).toBe(c.expected);
      expect(computePosLineTotal(c.kgQty, kgQuote.rate)).toBe(c.expected);
    }

    // Precision check: 0.1255 Kg at ₹180/Kg = ₹22.59 and included 5% GST on ₹22.50 = ₹1.07
    expect(computePosLineTotal(0.1255, 180)).toBe(22.59);
    expect(computeInclusiveTaxAmount(22.5, 5)).toBe(1.07);
    expect(formatPosQty(0.1255)).toBe('0.1255');
  });

  it('handles sub-paise rates, 25kg Bag -> g, Dozen -> Nos rational scaling, and L <-> ml conversions accurately', () => {
    // Extremely low rate ₹0.25/Kg -> ₹0.00025/g (5 decimals), 40g = ₹0.01
    const cheap = makeWeightedAdmin(0.25);
    const cheapQuote = computePosUnitChangeQuote({
      selectedProduct: toPosProduct(cheap),
      newUnit: 'g',
      rateType: '1 RRate',
      adminProducts: [cheap],
      shopId: 'shop-1',
      getTaxPercentFromSlab: getTaxPct
    });
    expect(cheapQuote.rate).toBe(0.00025);
    expect(formatPosUnitRate(cheapQuote.rate)).toBe('0.00025');
    expect(computePosLineTotal(40, cheapQuote.rate)).toBe(0.01);

    // 25 Kg Bag -> g factor is exact 0.00004 (not clamped to 0.0001)
    expect(getUnitFactorToBase('g', 'Bag', 25)).toBe(0.00004);
    // Rational Dozen -> Nos at ₹120/Dozen = exact ₹10/Nos (no 0.083333 float drift)
    const dzRatio = getUnitFactorRatio('Nos', 'Dozen', 1);
    expect((120 * dzRatio.num) / dzRatio.den).toBe(10);

    // Volume L -> ml at ₹45/L
    const oil = makeWeightedAdmin(45, { unit: 'L', boxSize: 12 });
    const mlQuote = computePosUnitChangeQuote({
      selectedProduct: toPosProduct(oil),
      newUnit: 'ml',
      rateType: '1 RRate',
      adminProducts: [oil],
      shopId: 'shop-1',
      getTaxPercentFromSlab: getTaxPct
    });
    expect(mlQuote.rate).toBe(0.045);
    expect(computePosLineTotal(500, mlQuote.rate)).toBe(22.5);

    // High value ₹9,500/Kg x 5g = ₹47.50
    const saffron = makeWeightedAdmin(9500);
    const safQuote = computePosUnitChangeQuote({
      selectedProduct: toPosProduct(saffron),
      newUnit: 'g',
      rateType: '1 RRate',
      adminProducts: [saffron],
      shopId: 'shop-1',
      getTaxPercentFromSlab: getTaxPct
    });
    expect(safQuote.rate).toBe(9.5);
    expect(computePosLineTotal(5, safQuote.rate)).toBe(47.5);
  });

  it('blocks unauthorized sub-paise floor bypasses while respecting shopRates, tier rates & upward cashier edits', () => {
    const adminProd = makeWeightedAdmin(1, { shopRates: { 'shop-1': { '__base__': 1.2 } } });
    const gramQuote = computePosUnitChangeQuote({
      selectedProduct: toPosProduct(adminProd),
      newUnit: 'g',
      rateType: '1 RRate',
      adminProducts: [adminProd],
      shopId: 'shop-1',
      getTaxPercentFromSlab: getTaxPct
    });
    // Shop-specific override ₹1.20/Kg -> 0.0012/g while HQ floor = 0.001/g
    expect(gramQuote.rate).toBe(0.0012);
    expect(gramQuote.floor).toBe(0.001);
    // ₹0.00 MUST be rejected on ₹0.001 floor (previously slipped past +0.009 tolerance)
    expect(isRateBelowFloor(0, gramQuote.floor)).toBe(true);
    expect(isRateBelowFloor(0.0009, gramQuote.floor)).toBe(true);
    expect(isRateBelowFloor(0.001, gramQuote.floor)).toBe(false);
    // Normal integer floor: 179 rejected on 180, 183 accepted
    expect(isRateBelowFloor(179, 180)).toBe(true);
    expect(isRateBelowFloor(183, 180)).toBe(false);
  });

  it('evaluates weighted BUY_X_GET_Y/MIN_QTY_DISCOUNT/CATEGORY_PCT offers, date bounds & round-off cleanly', () => {
    const adminProd = makeWeightedAdmin(1);
    const posProd = toPosProduct(adminProd);
    const schemes: RetailSchemeRule[] = [
      {
        id: 'sch-buy2',
        name: 'Buy 2 Kg Get 1 Kg',
        type: 'BUY_X_GET_Y',
        productCode: '144',
        buyQty: 2,
        freeQty: 1,
        active: true,
        validFrom: '2026-01-01',
        validTo: '2027-12-31'
      },
      {
        id: 'sch-expired',
        name: 'Expired Promo',
        type: 'CATEGORY_PCT',
        category: 'Spices',
        discountPct: 50,
        active: true,
        validTo: '2025-12-31'
      },
      {
        id: 'sch-over100',
        name: 'Clamped Free Line',
        type: 'CATEGORY_PCT',
        category: 'Spices',
        discountPct: 150,
        active: true
      }
    ];

    // 250g billed in grams must NOT mistakenly trigger Buy 2 Kg Get 1 Kg free!
    const res250g = applyActiveOfferWithSubMasters({
      prod: posProd,
      qty: 250,
      rate: 0.001,
      schemes: [schemes[0]],
      adminProducts: [adminProd],
      todayIso: '2026-12-20',
      factorToBase: 0.001,
      sellingUnit: 'g'
    });
    expect(res250g.lineVal).toBe(0.25);
    expect(res250g.promoNote).toBeUndefined();

    // Expired scheme skipped; >100% clamped cleanly to 0.00 (never negative)
    const resOver = applyActiveOfferWithSubMasters({
      prod: posProd,
      qty: 250,
      rate: 0.001,
      schemes: [schemes[1], schemes[2]],
      adminProducts: [adminProd],
      todayIso: '2026-12-20',
      factorToBase: 0.001,
      sellingUnit: 'g'
    });
    expect(resOver.lineVal).toBe(0);
    expect(resOver.promoNote).toContain('-100%');

    // Net round-off keeps ₹0.25 bill at ₹0.25 while rounding >= ₹1.00 bills to nearest rupee
    expect(computeInvoiceNetRoundOff(0.25)).toEqual({ netAmount: 0.25, roundOff: 0 });
    expect(computeInvoiceNetRoundOff(22.5)).toEqual({ netAmount: 23, roundOff: 0.5 });
    expect(computeInvoiceNetRoundOff(22.59)).toEqual({ netAmount: 23, roundOff: 0.41 });
  });

  it('persists 6-decimal sub-paise rates/costs and 0.1255 Kg -> 0.126 Kg stock conservation across save, reload & return', () => {
    const base = hydrateAdminStoreDefaults(loadAdminStore());
    const manjal = makeWeightedAdmin(1, { purchasePrice: 0.78 });
    const spice180 = makeWeightedAdmin(180, { id: 'p-wt-180', code: '1', name: 'MANJAL', shopStocks: { 'shop-1': 10 } });
    const seeded: AdminStoreData = { ...base, products: [manjal, spice180] };
    saveAdminStore(seeded);

    const inv250g: Invoice = {
      id: 'inv-250g',
      invoiceNo: 'SI101',
      date: '20/12/2026',
      time: '10:00 AM',
      customer: { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 },
      rateType: '1 RRate',
      items: [
        {
          serialNo: 1,
          product: toPosProduct(manjal),
          quantity: 250,
          unit: 'g',
          factorToBase: 0.001,
          baseQtyDeducted: 0.25,
          rate: 0.001,
          hqBaseRate: 0.001,
          lineValue: 0.25,
          mrp: 0.0011,
          taxPercent: 5,
          taxAmount: 0.01,
          cgstAmount: 0.01,
          sgstAmount: 0,
          cessAmount: 0,
          additionalCess: 0
        },
        {
          serialNo: 2,
          product: toPosProduct(spice180),
          quantity: 0.1255,
          unit: 'Kg',
          factorToBase: 1,
          baseQtyDeducted: 0.126,
          rate: 180,
          hqBaseRate: 180,
          lineValue: 22.59,
          mrp: 198,
          taxPercent: 5,
          taxAmount: 1.08,
          cgstAmount: 0.54,
          sgstAmount: 0.54,
          cessAmount: 0,
          additionalCess: 0
        }
      ],
      itemsCount: 2,
      grossAmount: 22.84,
      pointsRedeemed: 0,
      taxAmount: 1.09,
      cessAmount: 0,
      additionalCess: 0,
      discountAmount: 0,
      deliveryCharge: 0,
      isGstBill: true,
      roundOff: 0.16,
      netAmount: 23,
      payment: { mode: 'CASH', amount: 23, paidAmount: 23, changeAmount: 0 },
      isEstimate: false,
      createdAt: new Date().toISOString()
    };

    const saved = recordPosInvoiceToAdminStore(inv250g, 'SHOP1', 'shop-1');
    expect(saved.items![0].rate).toBe(0.001);
    expect(saved.items![0].cost).toBe(0.00078);
    expect(saved.items![0].hqBaseRate).toBe(0.001);
    expect(saved.items![0].factorToBase).toBe(0.001);

    // 3-decimal stock conservation: 18 - 0.25 = 17.75; 10 - 0.126 = 9.874
    const afterStore = loadAdminStore();
    expect(afterStore.products.find(p => p.id === manjal.id)?.shopStocks?.['shop-1']).toBe(17.75);
    expect(afterStore.products.find(p => p.id === spice180.id)?.shopStocks?.['shop-1']).toBe(9.874);

    // Reload for edit keeps exact factorToBase = 1 on 0.1255 Kg (no 1.004 reverse-division drift) and rate = 0.001
    const reloaded = getSharedInvoicesForPos('shop-1').find(b => b.id === saved.id);
    expect(reloaded).toBeDefined();
    expect(reloaded!.items[0].rate).toBe(0.001);
    expect(reloaded!.items[0].factorToBase).toBe(0.001);
    expect(reloaded!.items[1].factorToBase).toBe(1);
    expect(reloaded!.items[1].quantity).toBe(0.1255);

    // Sales Return restores exact 3-decimal inventory
    recordPosSalesReturnToStore({
      returnNo: 'SR-1',
      originalBillNo: saved.billNo,
      customerCode: 'F1',
      customerName: 'CASH',
      amount: 23,
      reason: 'Full Return',
      shopId: 'shop-1',
      items: [
        { productId: manjal.id, code: '144', name: 'MANJAL KOMBU', qty: 250, factorToBase: 0.001 },
        { productId: spice180.id, code: '1', name: 'MANJAL', qty: 0.1255, factorToBase: 1 }
      ]
    });
    const afterReturn = loadAdminStore();
    expect(afterReturn.products.find(p => p.id === manjal.id)?.shopStocks?.['shop-1']).toBe(18);
    expect(afterReturn.products.find(p => p.id === spice180.id)?.shopStocks?.['shop-1']).toBe(10);
  });
});
