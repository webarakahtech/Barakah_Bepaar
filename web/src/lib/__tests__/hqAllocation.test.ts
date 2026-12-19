import { describe, expect, it } from 'vitest';
import {
  ALL_SHOPS_TARGET,
  applyAllocationPlanToStore,
  computeAllocationPlan,
  supportsPackMode
} from '../hqAllocation';
import { hydrateAdminStoreDefaults, type AdminProduct, type AdminStoreData, type ShopProfile } from '../shopStore';

const makeShops = (): ShopProfile[] => [
  { id: 'shop-1', code: 'SH1', name: 'Main Store', location: 'Chennai', phone: '', gstin: '', cashierUsername: 'SHOP1', status: 'Active', createdAt: '2026-01-01' },
  { id: 'shop-2', code: 'SH2', name: 'Branch 2', location: 'Madurai', phone: '', gstin: '', cashierUsername: 'SHOP2', status: 'Active', createdAt: '2026-01-01' },
  { id: 'shop-3', code: 'SH3', name: 'Branch 3', location: 'Trichy', phone: '', gstin: '', cashierUsername: 'SHOP3', status: 'Active', createdAt: '2026-01-01' },
  { id: 'shop-4', code: 'SH4', name: 'Closed Branch', location: 'Salem', phone: '', gstin: '', cashierUsername: 'SHOP4', status: 'Inactive', createdAt: '2026-01-01' }
];

const arasanProduct = (centralStock = 600): AdminProduct => ({
  id: 'prod-arasan',
  code: '611',
  name: 'ARASAN',
  tamilName: 'அரசன்',
  category: 'Personal Care',
  unit: 'Nos',
  boxSize: 60,
  purchasePrice: 24,
  mrp: 30,
  rate: 30,
  wholesaleRate: 28,
  branchRate: 29,
  extraRates: [],
  variants: [],
  currentStock: 0,
  lowStockThreshold: 60,
  centralStock,
  shopStocks: {},
  barcode: '890100000611',
  lastSoldDaysAgo: 0
});

const manjalProduct = (centralStock = 10): AdminProduct => ({
  ...arasanProduct(centralStock),
  id: 'prod-manjal',
  code: '1',
  name: 'MANJAL',
  unit: 'Kg',
  boxSize: 50
});

describe('hqAllocation planner (Inventory -> Shop)', () => {
  it('converts Box mode to exact base Nos without float drift (T2)', () => {
    const shops = makeShops();
    const prod = arasanProduct(600);
    const plan = computeAllocationPlan({
      product: prod,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '2',
      inputMode: 'PACK'
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.totalBaseQty).toBe(120);
    expect(plan.hqBefore).toBe(600);
    expect(plan.hqAfter).toBe(480);
    expect(plan.shares).toEqual([
      { shopId: 'shop-1', shopCode: 'SH1', shopName: 'Main Store', qty: 120, before: 0, after: 120 }
    ]);

    const store = hydrateAdminStoreDefaults({} as AdminStoreData);
    store.shops = shops;
    store.products = [prod];
    const applied = applyAllocationPlanToStore(store, prod, plan, { date: '2026-12-19' });
    expect(applied.updatedProduct.centralStock).toBe(480);
    expect(applied.updatedProduct.currentStock).toBe(120);
    expect(applied.updatedProduct.shopStocks['shop-1']).toBe(120);
    expect(applied.allocations).toHaveLength(1);
    expect(applied.allocations[0].id).toMatch(/^alloc-/);
  });

  it('disables PACK mode on un-normalized Box/Bag/Pack/Dozen masters to prevent double multiplication', () => {
    const shops = makeShops();
    const legacyBoxProd = { ...arasanProduct(10), unit: 'Box', boxSize: 60 };
    expect(supportsPackMode(legacyBoxProd)).toBe(false);
    expect(supportsPackMode({ unit: 'Nos', boxSize: 60 })).toBe(true);

    // Even if inputMode is passed as 'PACK', 1 Box stays 1 Box (never 60 Boxes)
    const plan = computeAllocationPlan({
      product: legacyBoxProd,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '1',
      inputMode: 'PACK'
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.totalBaseQty).toBe(1);
    expect(plan.hqAfter).toBe(9);
  });

  it('rejects over-allocation beyond HQ warehouse stock (T3)', () => {
    const prod = arasanProduct(480);
    const plan = computeAllocationPlan({
      product: prod,
      shops: makeShops(),
      targetShopId: 'shop-1',
      qtyInput: '15',
      inputMode: 'PACK'
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('480');
  });

  it('conserves exact integer & small indivisible splits across 3 active shops (T4)', () => {
    const prod = arasanProduct(20);
    const plan = computeAllocationPlan({
      product: prod,
      shops: makeShops(),
      targetShopId: ALL_SHOPS_TARGET,
      qtyInput: '10',
      inputMode: 'BASE'
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.hqAfter).toBe(10);
    expect(plan.shares.map(s => s.qty)).toEqual([4, 3, 3]);
    expect(plan.shares.some(s => s.shopId === 'shop-4')).toBe(false);

    // Indivisible 2 Nos across 3 active shops -> [1, 1] and split note shows 3 shops
    const twoNos = computeAllocationPlan({
      product: arasanProduct(5),
      shops: makeShops(),
      targetShopId: ALL_SHOPS_TARGET,
      qtyInput: '2',
      inputMode: 'BASE'
    });
    expect(twoNos.ok).toBe(true);
    if (!twoNos.ok) return;
    expect(twoNos.targetShopCount).toBe(3);
    expect(twoNos.shares.map(s => s.qty)).toEqual([1, 1]);
    const store = hydrateAdminStoreDefaults({} as AdminStoreData);
    const applied = applyAllocationPlanToStore(store, arasanProduct(5), twoNos, { date: '2026-12-19' });
    expect(applied.allocations[0].note).toContain('3 shops');
  });

  it('conserves 3 decimals on Equal Split of 1 Kg across 3 active shops (T5: 0.334 / 0.333 / 0.333)', () => {
    const prod = manjalProduct(10);
    const plan = computeAllocationPlan({
      product: prod,
      shops: makeShops(),
      targetShopId: ALL_SHOPS_TARGET,
      qtyInput: '1',
      inputMode: 'BASE'
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.hqAfter).toBe(9);
    expect(plan.shares.map(s => s.qty)).toEqual([0.334, 0.333, 0.333]);
    expect(plan.shares.reduce((s, x) => s + x.qty, 0)).toBeCloseTo(1, 3);
  });

  it('rejects 0, negative, scientific/hex literals, >3 decimals, fractional Nos/Box, and inactive/empty/unknown shops (T8, T15)', () => {
    const shops = makeShops();
    const prod = arasanProduct(600);
    const kgProd = manjalProduct(10);

    for (const bad of ['0', '-5', 'abc', '2.5', '2.0001', '1e5', '0x10', 'NaN', 'Infinity', '   ', '']) {
      expect(
        computeAllocationPlan({ product: prod, shops, targetShopId: 'shop-1', qtyInput: bad, inputMode: 'BASE' }).ok
      ).toBe(false);
    }

    // Kg rejects >3 decimals, scientific notation, and fractional Box in PACK mode
    expect(computeAllocationPlan({ product: kgProd, shops, targetShopId: 'shop-1', qtyInput: '2.0006', inputMode: 'BASE' }).ok).toBe(false);
    expect(computeAllocationPlan({ product: kgProd, shops, targetShopId: 'shop-1', qtyInput: '1.5', inputMode: 'PACK' }).ok).toBe(false);
    expect(computeAllocationPlan({ product: kgProd, shops, targetShopId: 'shop-1', qtyInput: '1.250', inputMode: 'BASE' }).ok).toBe(true);

    // Rejects inactive single shop, unknown shop, or ALL_SHOPS_TARGET when all shops inactive
    expect(computeAllocationPlan({ product: prod, shops, targetShopId: 'shop-4', qtyInput: '10', inputMode: 'BASE' }).ok).toBe(false);
    expect(computeAllocationPlan({ product: prod, shops, targetShopId: 'shop-999', qtyInput: '10', inputMode: 'BASE' }).ok).toBe(false);
    const allInactive = shops.map(s => ({ ...s, status: 'Inactive' as const }));
    expect(computeAllocationPlan({ product: prod, shops: allInactive, targetShopId: ALL_SHOPS_TARGET, qtyInput: '10', inputMode: 'BASE' }).ok).toBe(false);
  });

  it('prevents INV-01 unsafe numeric conversion across giant strings, safe integer/schema boundaries, and pack multiplication overflow', () => {
    const shops = makeShops();
    const clinicPlus = { ...arasanProduct(120), code: '1002', name: 'CLINIC PLUS 80ML', boxSize: 20 };
    const kgProd = manjalProduct(100);

    // 1. Observed INV-01 repro: 99999999999999999999 must NOT display 99999999999999980000
    const giant = computeAllocationPlan({
      product: clinicPlus,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '99999999999999999999',
      inputMode: 'BASE'
    });
    expect(giant.ok).toBe(false);
    if (!giant.ok) {
      expect(giant.error).toContain('exceeds the supported limit');
      expect(giant.error).not.toContain('99999999999999980000');
      expect(giant.error).toContain('120 Nos');
    }

    // 2. Pack multiplication overflow (20,000,000 * 60 = 1,200,000,000 > 999,999,999.999 DECIMAL(12,3))
    const packOverflow = computeAllocationPlan({
      product: arasanProduct(120),
      shops,
      targetShopId: 'shop-1',
      qtyInput: '20000000',
      inputMode: 'PACK'
    });
    expect(packOverflow.ok).toBe(false);
    if (!packOverflow.ok) expect(packOverflow.error).toContain('exceeds the supported limit');

    // 3. Number.MAX_SAFE_INTEGER and milli conversion boundary
    const safeInt = computeAllocationPlan({
      product: clinicPlus,
      shops,
      targetShopId: 'shop-1',
      qtyInput: String(Number.MAX_SAFE_INTEGER),
      inputMode: 'BASE'
    });
    expect(safeInt.ok).toBe(false);
    if (!safeInt.ok) expect(safeInt.error).toContain('exceeds the supported limit');

    // 4. Schema limit exact boundary (999999999.999 Kg passes when HQ holds 999999999.999; 1000000000 fails)
    const maxKgProd = manjalProduct(999999999.999);
    const exactMax = computeAllocationPlan({
      product: maxKgProd,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '999999999.999',
      inputMode: 'BASE'
    });
    expect(exactMax.ok).toBe(true);
    if (exactMax.ok) {
      expect(exactMax.totalBaseQty).toBe(999999999.999);
      expect(exactMax.hqAfter).toBe(0);
    }

    const overSchema = computeAllocationPlan({
      product: kgProd,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '1000000000',
      inputMode: 'BASE'
    });
    expect(overSchema.ok).toBe(false);
    if (!overSchema.ok) expect(overSchema.error).toContain('exceeds the supported limit');

    // 5. Exactly available HQ stock & excessive finite qty
    const exactAvail = computeAllocationPlan({
      product: clinicPlus,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '120',
      inputMode: 'BASE'
    });
    expect(exactAvail.ok).toBe(true);

    const exceedAvail = computeAllocationPlan({
      product: clinicPlus,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '121',
      inputMode: 'BASE'
    });
    expect(exceedAvail.ok).toBe(false);
    if (!exceedAvail.ok) expect(exceedAvail.error).toContain('You tried to send 121 Nos');

    // 6. Preserved validation suite (§6 exact outputs)
    const split40 = computeAllocationPlan({
      product: { ...arasanProduct(120), boxSize: 20 },
      shops,
      targetShopId: ALL_SHOPS_TARGET,
      qtyInput: '2',
      inputMode: 'PACK'
    });
    expect(split40.ok).toBe(true);
    if (split40.ok) {
      expect(split40.requestedPackCount).toBe(2);
      expect(split40.totalBaseQty).toBe(40);
      expect(split40.shares.map(s => s.qty)).toEqual([14, 13, 13]);
    }

    const split1001 = computeAllocationPlan({
      product: kgProd,
      shops,
      targetShopId: ALL_SHOPS_TARGET,
      qtyInput: '1.001',
      inputMode: 'BASE'
    });
    expect(split1001.ok).toBe(true);
    if (split1001.ok) {
      expect(split1001.shares.map(s => s.qty)).toEqual([0.334, 0.334, 0.333]);
    }

    const split0001 = computeAllocationPlan({
      product: kgProd,
      shops,
      targetShopId: ALL_SHOPS_TARGET,
      qtyInput: '0.001',
      inputMode: 'BASE'
    });
    expect(split0001.ok).toBe(true);
    if (split0001.ok) {
      expect(split0001.shares.map(s => s.qty)).toEqual([0.001]);
    }
  });

  it('guards fractional boxSize on Nos, multi-shop combined schema overflow, NaN boxSize, and negative scientific notation', () => {
    const shops = makeShops();

    // Fractional boxSize on integer Nos unit disables PACK mode so unit conservation is preserved
    const fracBoxNos = { ...arasanProduct(10), boxSize: 1.5 };
    expect(supportsPackMode(fracBoxNos)).toBe(false);
    const fracPlan = computeAllocationPlan({
      product: fracBoxNos,
      shops,
      targetShopId: 'shop-1',
      qtyInput: '1',
      inputMode: 'PACK'
    });
    expect(fracPlan.ok).toBe(true);
    if (fracPlan.ok) {
      expect(fracPlan.totalBaseQty).toBe(1);
      expect(fracPlan.hqBefore - fracPlan.hqAfter).toBe(1);
    }

    // Combined multi-shop currentStock overflow rejected against MySQL DECIMAL(12,3)
    const multiOverflowProd = {
      ...manjalProduct(100_000_000),
      shopStocks: { 'shop-1': 600_000_000, 'shop-2': 600_000_000 }
    };
    const combinedCheck = computeAllocationPlan({
      product: multiOverflowProd,
      shops,
      targetShopId: ALL_SHOPS_TARGET,
      qtyInput: '100000000',
      inputMode: 'BASE'
    });
    expect(combinedCheck.ok).toBe(false);
    if (!combinedCheck.ok) {
      expect(combinedCheck.error).toContain('Combined stock across all branches exceeds');
    }

    // Negative small scientific notation returns positive-number error cleanly
    const negTiny = computeAllocationPlan({
      product: arasanProduct(10),
      shops,
      targetShopId: 'shop-1',
      qtyInput: -1e-7,
      inputMode: 'BASE'
    });
    expect(negTiny.ok).toBe(false);
    if (!negTiny.ok) {
      expect(negTiny.error).toContain('positive number');
    }
  });
});
