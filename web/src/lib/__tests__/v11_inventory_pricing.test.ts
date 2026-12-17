import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdminProduct,
  AdminStoreData,
  applyShopToHqReturn,
  computeSoldPriceAnalytics,
  getSharedProductsForPos,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  migrateAdminStoreV2,
  recordPosInvoiceToAdminStore,
  resolveShopSubMasterRate,
  saveAdminStore,
  validateShopRateOverride
} from '../shopStore';
import { generateUniqueSubMasterCode, toMilliUnits, fromMilliUnits } from '../uom';
import { Invoice } from '../../types';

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

describe('v1.11.0 Sub-Masters, HQ/Shop Stock Separation & Floor Rules', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('deducts 250g sale strictly from Shop A and leaves Shop B and HQ untouched', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const manjal: AdminProduct = {
      id: 'p-manjal',
      code: '1',
      name: 'MANJAL',
      tamilName: 'மஞ்சள்',
      category: 'Spices',
      unit: 'Kg',
      boxSize: 50,
      mrp: 198,
      rate: 180,
      wholesaleRate: 175,
      branchRate: 170,
      extraRates: [],
      purchasePrice: 140,
      centralStock: 50,
      shopStocks: { 'shop-1': 10, 'shop-2': 8 },
      currentStock: 18,
      lowStockThreshold: 5,
      lastSoldDaysAgo: 0,
      taxSlabId: 'gst-0',
      barcode: '8901000000001',
      variants: [
        {
          id: 'sm-250g',
          code: '101',
          label: '250g Manjal',
          unit: 'g',
          factorToBase: 0.25,
          mrp: 50,
          rate: 48,
          barcode: '8901000000101',
          archived: false
        }
      ],
      shopRates: {
        'shop-1': { 'sm-250g': 50 }
      }
    };
    saveAdminStore({ ...store, products: [manjal] });

    const invoice: Invoice = {
      id: 'inv-1',
      invoiceNo: 'SH1-261210-SI1',
      date: '2026-12-10',
      time: '10:00 AM',
      customer: {
        code: 'F1',
        name: 'CASH',
        phone1: '',
        balance: 0,
        points: 0
      },
      rateType: '1 RRate',
      items: [
        {
          serialNo: 1,
          product: {
            id: 'p-manjal__sm-250g',
            baseProductId: 'p-manjal',
            variantId: 'sm-250g',
            variantLabel: '250g Manjal',
            code: '101',
            name: 'MANJAL (250g Manjal)',
            tamilName: 'மஞ்சள்',
            mrp: 50,
            rate: 52,
            hqBaseRate: 48,
            unit: 'g',
            isDecimal: false,
            isWeighingMachine: false,
            taxSlabId: 'gst-0',
            barcode: '8901000000101',
            currentStock: 10,
            factorToBase: 0.25
          },
          quantity: 1,
          unit: 'g',
          factorToBase: 0.25,
          baseQtyDeducted: 0.25,
          rate: 52,
          hqBaseRate: 48,
          lineValue: 52,
          mrp: 50,
          taxPercent: 0,
          taxAmount: 0,
          cessAmount: 0,
          additionalCess: 0
        }
      ],
      itemsCount: 1,
      grossAmount: 52,
      pointsRedeemed: 0,
      taxAmount: 0,
      cessAmount: 0,
      additionalCess: 0,
      discountAmount: 0,
      deliveryCharge: 0,
      roundOff: 0,
      netAmount: 52,
      payment: { mode: 'CASH', amount: 52, paidAmount: 52, changeAmount: 0 },
      isEstimate: false,
      createdAt: '2026-12-10T10:00:00Z'
    };

    const recorded = recordPosInvoiceToAdminStore(invoice, 'SHOP1', 'shop-1');
    expect(recorded.items?.[0]?.shopId).toBe('shop-1');
    expect(recorded.items?.[0]?.rate).toBe(52);
    expect(recorded.items?.[0]?.hqBaseRate).toBe(48);

    const updated = loadAdminStore().products.find(p => p.id === 'p-manjal')!;
    expect(updated.centralStock).toBe(50);
    expect(updated.shopStocks['shop-1']).toBe(9.75);
    expect(updated.shopStocks['shop-2']).toBe(8);
  });

  it('migrates legacy store losslessly without altering total HQ + Shop stock or colliding codes', () => {
    const legacy = hydrateAdminStoreDefaults(loadAdminStore());
    const legacyProduct = {
      ...legacy.products[0],
      id: 'p-leg',
      code: '701',
      name: 'Turmeric Powder',
      centralStock: 35,
      shopStocks: { 'shop-1': 12.5, 'shop-2': 7.5 },
      variants: [
        {
          id: 'v-old-1',
          label: '100g',
          unit: 'g',
          factorToBase: 0.1,
          stockMode: 'independent' as const,
          mrp: 25,
          rate: 22,
          shopStocks: { 'shop-1': 10 }
        },
        {
          id: 'v-old-2',
          label: '250g',
          unit: 'g',
          factorToBase: 0.25,
          stockMode: 'master' as const,
          mrp: 55,
          rate: 50
        }
      ]
    };

    const preStore: AdminStoreData = {
      ...legacy,
      schemaVersion: 1,
      products: [legacyProduct]
    };

    const beforeTotal =
      toMilliUnits(legacyProduct.centralStock) +
      toMilliUnits(legacyProduct.shopStocks['shop-1']) +
      toMilliUnits(legacyProduct.shopStocks['shop-2']) +
      toMilliUnits(10 * 0.1); // 10 pcs * 0.1 factor = 1.0 Kg migrated into shop-1

    const migrated = migrateAdminStoreV2(preStore);
    const mp = migrated.products[0];
    const afterTotal =
      toMilliUnits(mp.centralStock) +
      Object.values(mp.shopStocks).reduce((s, q) => s + toMilliUnits(q), 0);

    expect(migrated.schemaVersion).toBe(2);
    expect(fromMilliUnits(afterTotal)).toBe(fromMilliUnits(beforeTotal));

    const allCodes = [mp.code, ...(mp.variants || []).map(v => v.code || '')];
    expect(allCodes.every(c => c.length > 0)).toBe(true);
    expect(new Set(allCodes).size).toBe(allCodes.length);
  });

  it('generates globally unique sub-master codes with zero collisions', () => {
    const existing = new Set(['1', '101', '102', '800', '800-S1']);
    const c1 = generateUniqueSubMasterCode(existing, '1');
    const c2 = generateUniqueSubMasterCode(existing, '1');
    const c3 = generateUniqueSubMasterCode(existing, '800');

    expect(c1).toBe('1-S1');
    expect(c2).toBe('1-S2');
    expect(c3).toBe('800-S2');
    expect(existing.size).toBe(8);
  });

  it('rejects shop price override 179 on HQ base 180 and accepts 183', () => {
    const prod: AdminProduct = {
      id: 'p1',
      code: '1',
      name: 'MANJAL',
      tamilName: 'மஞ்சள்',
      category: 'Spices',
      unit: 'Kg',
      boxSize: 50,
      mrp: 198,
      rate: 180,
      wholesaleRate: 175,
      branchRate: 170,
      extraRates: [],
      purchasePrice: 140,
      centralStock: 50,
      shopStocks: { 'shop-1': 10, 'shop-2': 5 },
      currentStock: 15,
      lowStockThreshold: 5,
      lastSoldDaysAgo: 0,
      taxSlabId: 'gst-0',
      barcode: '8901000000001',
      shopRates: { 'shop-1': { __base__: 183 } }
    };

    const bad = validateShopRateOverride(prod, 'shop-1', '__base__', 179);
    expect(bad.ok).toBe(false);

    const good = validateShopRateOverride(prod, 'shop-1', '__base__', 183);
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.rate).toBe(183);

    expect(resolveShopSubMasterRate(prod, 'shop-1', '__base__')).toBe(183);
    expect(resolveShopSubMasterRate(prod, 'shop-2', '__base__')).toBe(180);
  });

  it('supports Shop to HQ Return and Sold Price vs HQ analytics', () => {
    const base = hydrateAdminStoreDefaults(loadAdminStore());
    const p: AdminProduct = {
      id: 'p-1',
      code: '1',
      name: 'MANJAL',
      tamilName: 'மஞ்சள்',
      category: 'Spices',
      unit: 'Kg',
      boxSize: 50,
      mrp: 198,
      rate: 180,
      wholesaleRate: 175,
      branchRate: 170,
      extraRates: [],
      purchasePrice: 140,
      centralStock: 20,
      shopStocks: { 'shop-1': 5 },
      currentStock: 5,
      lowStockThreshold: 2,
      lastSoldDaysAgo: 0,
      taxSlabId: 'gst-0',
      barcode: '8901',
      shopRates: { 'shop-1': { __base__: 183 } }
    };
    const store: AdminStoreData = {
      ...base,
      products: [p],
      bills: [
        {
          id: 'b-1',
          billNo: 'SH1-001',
          shopId: 'shop-1',
          shopName: 'Barakah Main Store',
          date: '2026-12-10',
          time: '11:00 AM',
          customerCode: 'F1',
          customerName: 'CASH',
          cashier: 'SHOP1',
          itemsCount: 1,
          totalQty: 2,
          categorySummary: 'Spices',
          grossAmount: 366,
          discountAmount: 0,
          costTotal: 280,
          netAmount: 366,
          paidAmount: 366,
          pendingAmount: 0,
          paymentMode: 'CASH',
          status: 'Completed',
          saleType: 'Retail',
          items: [
            {
              productId: 'p-1',
              shopId: 'shop-1',
              code: '1',
              name: 'MANJAL',
              qty: 2,
              rate: 183,
              hqBaseRate: 180,
              cost: 140,
              total: 366
            }
          ]
        }
      ]
    };

    const analytics = computeSoldPriceAnalytics(store);
    expect(analytics.length).toBe(1);
    expect(analytics[0].hqPrice).toBe(180);
    expect(analytics[0].shopPrice).toBe(183);
    expect(analytics[0].avgSoldPrice).toBe(183);
    expect(analytics[0].qtySold).toBe(2);
    expect(analytics[0].soldAboveHq).toBe(true);

    const ret = applyShopToHqReturn(store, { productId: 'p-1', shopId: 'shop-1', qty: 2.5 });
    expect(ret.ok).toBe(true);
    if (ret.ok) {
      const updatedP = ret.store.products[0];
      expect(updatedP.shopStocks['shop-1']).toBe(2.5);
      expect(updatedP.centralStock).toBe(22.5);
    }

    const overRet = applyShopToHqReturn(store, { productId: 'p-1', shopId: 'shop-1', qty: 9 });
    expect(overRet.ok).toBe(false);
  });

  it('hides parent Master in POS when Sub-Masters exist and deducts Box + Piece sales from shared pool', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const soapMaster: AdminProduct = {
      id: 'p-soap',
      code: '612',
      name: 'SOAP / சோப்பு',
      tamilName: 'சோப்பு',
      category: 'Personal Care',
      unit: 'Nos',
      boxSize: 24,
      purchasePrice: 18,
      mrp: 0,
      rate: 0,
      wholesaleRate: 0,
      branchRate: 0,
      extraRates: [],
      centralStock: 240,
      shopStocks: { 'shop-1': 48 },
      currentStock: 48,
      lowStockThreshold: 24,
      lastSoldDaysAgo: 0,
      taxSlabId: 'TAX-18',
      barcode: '890100000612',
      variants: [
        {
          id: 'sm-soap-box',
          code: '612-S1',
          label: 'SOAP BOX',
          unit: 'Nos',
          factorToBase: 24,
          mrp: 600,
          rate: 560,
          branchRate: 540,
          wholesaleRate: 520,
          barcode: '8901000006121',
          archived: false
        },
        {
          id: 'sm-soap-pc',
          code: '612-S2',
          label: 'SOAP PIECE',
          unit: 'Nos',
          factorToBase: 1,
          mrp: 25,
          rate: 24,
          branchRate: 23,
          wholesaleRate: 22,
          barcode: '8901000006122',
          archived: false
        }
      ]
    };
    const legacyDirect: AdminProduct = {
      id: 'p-legacy',
      code: '900',
      name: 'LEGACY ITEM',
      tamilName: 'பழைய பொருள்',
      category: 'Groceries',
      unit: 'Nos',
      boxSize: 1,
      purchasePrice: 10,
      mrp: 15,
      rate: 14,
      wholesaleRate: 13,
      branchRate: 13.5,
      extraRates: [],
      centralStock: 20,
      shopStocks: { 'shop-1': 10 },
      currentStock: 10,
      lowStockThreshold: 5,
      lastSoldDaysAgo: 0,
      taxSlabId: 'TAX-5',
      barcode: '890100000900',
      variants: []
    };
    saveAdminStore({ ...store, products: [soapMaster, legacyDirect] });

    const posList = getSharedProductsForPos('shop-1');
    // Parent Master p-soap MUST NOT appear in POS when Sub-Masters exist
    expect(posList.some(p => p.id === 'p-soap' && !p.variantId)).toBe(false);
    // Only the 2 sellable Sub-Masters appear for SOAP, plus the legacy 0-variant item
    const soapPosItems = posList.filter(p => p.baseProductId === 'p-soap');
    expect(soapPosItems.length).toBe(2);
    expect(posList.some(p => p.id === 'p-legacy')).toBe(true);

    const boxItem = soapPosItems.find(p => p.variantId === 'sm-soap-box')!;
    const pieceItem = soapPosItems.find(p => p.variantId === 'sm-soap-pc')!;
    expect(boxItem.currentStock).toBe(2); // 48 Nos / 24 per box = 2 boxes
    expect(pieceItem.currentStock).toBe(48);
    expect(boxItem.hqBaseRate).toBe(520); // Min of Rate 1/2/3 so F5 Wholesale (520) is allowed

    const mixedInv: Invoice = {
      id: 'inv-soap-1',
      invoiceNo: 'SH1-261217-SI1',
      date: '2026-12-17',
      time: '10:30 AM',
      customer: { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 },
      rateType: '1 RRate',
      items: [
        {
          serialNo: 1,
          product: boxItem,
          quantity: 1,
          unit: 'SOAP BOX',
          factorToBase: 24,
          baseQtyDeducted: 24,
          rate: 560,
          hqBaseRate: 520,
          lineValue: 560,
          mrp: 600,
          taxPercent: 18,
          taxAmount: 85.42,
          cessAmount: 0,
          additionalCess: 0
        },
        {
          serialNo: 2,
          product: pieceItem,
          quantity: 3,
          unit: 'SOAP PIECE',
          factorToBase: 1,
          baseQtyDeducted: 3,
          rate: 24,
          hqBaseRate: 22,
          lineValue: 72,
          mrp: 25,
          taxPercent: 18,
          taxAmount: 10.98,
          cessAmount: 0,
          additionalCess: 0
        }
      ],
      itemsCount: 2,
      grossAmount: 632,
      pointsRedeemed: 0,
      taxAmount: 96.4,
      cessAmount: 0,
      additionalCess: 0,
      discountAmount: 0,
      deliveryCharge: 0,
      roundOff: 0,
      netAmount: 632,
      payment: { mode: 'CASH', amount: 632, paidAmount: 632, changeAmount: 0 },
      isEstimate: false,
      createdAt: '2026-12-17T10:30:00Z'
    };

    recordPosInvoiceToAdminStore(mixedInv, 'SHOP1', 'shop-1');
    const updatedSoap = loadAdminStore().products.find(p => p.id === 'p-soap')!;
    expect(updatedSoap.shopStocks['shop-1']).toBe(21); // 48 - 24 - 3 = 21 Nos
    expect(updatedSoap.centralStock).toBe(240);
  });
});
