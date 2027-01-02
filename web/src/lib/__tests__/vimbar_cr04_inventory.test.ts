import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  applyPurchaseReceivingToStore,
  computePurchaseReceivingPreview,
  getReceivingUnitOptions
} from '../cr01Workflow';
import {
  isUntouchedZeroStockProduct,
  matchesNormalizedProductQuery,
  resolveNewProductPackNormalization
} from '../masterHelpers';
import {
  buildPosProductSearchIndex,
  filterAndRankPosProducts,
  filterAndRankPosProductsIndexed
} from '../posBillingHelpers';
import { applyAllocationPlanToStore, computeAllocationPlan } from '../hqAllocation';
import {
  type AdminProduct,
  type AdminStoreData,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  resetAdminStore,
  saveAdminStore
} from '../shopStore';
import { buildOpeningStockBatchAndMovement } from '../cr03ExpensesAndProfit';
import { buildStockReportData } from '../stockReport';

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

function makeVimbarBaseStore(): AdminStoreData {
  const base = hydrateAdminStoreDefaults(resetAdminStore());
  return {
    ...base,
    shops: base.shops.slice(0, 3)
  };
}

describe('CR-04 P0 Vimbar Inventory, Pack Normalization, Opening Stock Recovery & Search', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: () => true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it('normalizes New Product container (1 Box = 60 Pcs) identically for Opening Stock HQ/Shop & Purchase Preview', () => {
    const store = makeVimbarBaseStore();
    const rawVariants = [
      {
        id: 'var-new-box',
        code: '618-S1',
        barcode: '890618618101',
        label: 'VIM BAR Box',
        unit: 'Box',
        factorToBase: 1,
        stockMode: 'master' as const,
        archived: false,
        mrp: 1150,
        rate: 1150,
        wholesaleRate: 1150,
        branchRate: 1150
      },
      {
        id: 'var-new-pcs',
        code: '618-S2',
        barcode: '890618618201',
        label: 'VIM BAR PCS',
        unit: 'Pcs',
        factorToBase: 0.016667,
        stockMode: 'master' as const,
        archived: false,
        mrp: 30,
        rate: 20,
        wholesaleRate: 18,
        branchRate: 25
      }
    ];

    const norm = resolveNewProductPackNormalization({
      isEditing: false,
      unit: 'Box',
      boxSize: 60,
      centralStock: 5,
      purchasePrice: 1000,
      lowStockThreshold: 10,
      variants: rawVariants,
      baseUnits: store.baseUnits
    });

    const expectedCountUnit = (store.baseUnits || []).find(
      (u) => u.code === 'U-05' || u.name.trim().toLowerCase() === 'nos' || u.name.trim().toLowerCase() === 'pcs'
    );
    expect(expectedCountUnit).toBeDefined();
    expect(norm.willNormalize).toBe(true);
    expect(norm.baseUnitId).toBe(expectedCountUnit?.id);
    expect(norm.unit.toLowerCase()).toBe('nos');
    expect(norm.centralStock).toBe(300);
    expect(norm.purchasePrice).toBe(16.6667);
    expect(norm.variants[0].factorToBase).toBe(60);
    expect(norm.variants[1].factorToBase).toBe(1);

    // When U-05 is renamed from Nos to Pcs in Masters (like live production), normalization uses Pcs
    const pcsBaseUnits = (store.baseUnits || []).map((u) =>
      u.id === expectedCountUnit?.id || u.code === 'U-05' ? { ...u, name: 'Pcs' } : u
    );
    const normPcs = resolveNewProductPackNormalization({
      isEditing: false,
      unit: 'Box',
      boxSize: 60,
      centralStock: 5,
      purchasePrice: 1000,
      lowStockThreshold: 10,
      variants: rawVariants,
      baseUnits: pcsBaseUnits
    });
    expect(normPcs.willNormalize).toBe(true);
    expect(normPcs.baseUnitId).toBe(expectedCountUnit?.id);
    expect(normPcs.unit).toBe('Pcs');
    expect(normPcs.centralStock).toBe(300);
    expect(normPcs.purchasePrice).toBe(16.6667);

    // Purchase receiving preview on the normalized new product computes exact 300 Pcs for 5 Box
    const previewProd: AdminProduct = {
      id: 'prod-vimbar-pur',
      code: '618',
      name: 'VIM BAR',
      tamilName: 'VIM BAR',
      category: 'Personal Care',
      unit: norm.unit,
      baseUnitId: norm.baseUnitId,
      boxSize: 60,
      packContentQty: 60,
      purchasePrice: norm.purchasePrice,
      mrp: 30,
      rate: 20,
      wholesaleRate: 18,
      branchRate: 25,
      extraRates: [],
      currentStock: 0,
      lowStockThreshold: norm.lowStockThreshold,
      centralStock: 0,
      shopStocks: {},
      barcode: '890100000618',
      variants: norm.variants,
      lastSoldDaysAgo: 0
    };

    const opts = getReceivingUnitOptions(previewProd, store.baseUnits);
    expect(opts.some(o => o.unit === 'Box' && o.factorToBase === 60)).toBe(true);

    const preview = computePurchaseReceivingPreview({
      product: previewProd,
      vendor: store.vendors[0],
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'Central',
      qtyInput: '5',
      selectedUnit: 'Box',
      costPerSelectedUnitInput: '1000',
      paidAmountInput: '5000'
    });
    expect(preview.ok).toBe(true);
    expect(preview.totalUnitsAdded).toBe(300);
    expect(preview.hqStockAfter).toBe(300);

    const { nextStore } = applyPurchaseReceivingToStore(store, {
      createProduct: true,
      product: previewProd,
      vendor: store.vendors[0],
      preview,
      sourceScreen: 'Masters'
    });
    const saved = nextStore.products.find(p => p.id === 'prod-vimbar-pur')!;
    expect(saved.centralStock).toBe(300);

    // Allocate 2 Box (120 base units) from HQ to SH1 and sell 10 pieces in POS
    saveAdminStore(nextStore);
    const plan = computeAllocationPlan({
      product: saved,
      shops: nextStore.shops,
      targetShopId: 'shop-1',
      qtyInput: '2',
      inputMode: 'PACK'
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const alloc = applyAllocationPlanToStore(nextStore, saved, plan, {
      date: '2027-01-02',
      note: 'Vimbar HQ allocation'
    });
    expect(alloc.updatedProduct.centralStock).toBe(180);
    expect(alloc.updatedProduct.shopStocks['shop-1']).toBe(120);
    saveAdminStore(alloc.store);

    recordPosInvoiceToAdminStore(
      {
        id: 'bill-vim-pos-1',
        invoiceNo: 'SI-VIM-1',
        date: '02/01/2027',
        time: '10:15 AM',
        customer: { code: 'F1', name: 'Walk-in Cash', phone1: '', balance: 0, points: 0 },
        rateType: '1 RRate',
        items: [
          {
            serialNo: 1,
            product: {
              id: `${saved.id}__var-new-pcs`,
              code: '618-S2',
              name: 'VIM BAR - VIM BAR PCS',
              tamilName: 'VIM BAR',
              mrp: 30,
              rate: 20,
              unit: norm.unit,
              boxSize: 60,
              barcode: '890618618201',
              currentStock: 120,
              baseProductId: saved.id,
              masterUnit: norm.unit,
              masterStock: 120,
              factorToBase: 1,
              stockMode: 'master',
              isDecimal: false,
              isWeighingMachine: false,
              taxSlabId: 'TAX-0'
            },
            rate: 20,
            quantity: 10,
            unit: norm.unit,
            factorToBase: 1,
            baseQtyDeducted: 10,
            lineValue: 200,
            mrp: 30,
            taxPercent: 0,
            taxAmount: 0,
            cgstAmount: 0,
            sgstAmount: 0,
            cessAmount: 0,
            additionalCess: 0
          }
        ],
        itemsCount: 1,
        grossAmount: 200,
        pointsRedeemed: 0,
        taxAmount: 0,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: 0,
        deliveryCharge: 0,
        miscAmount: 0,
        isGstBill: false,
        roundOff: 0,
        netAmount: 200,
        payment: { mode: 'CASH', amount: 200, paidAmount: 200, changeAmount: 0 },
        isEstimate: false,
        createdAt: '2027-01-02T10:15:00Z'
      },
      'SHOP1',
      'shop-1'
    );

    const afterSale = loadAdminStore();
    const soldProd = afterSale.products.find(p => p.id === saved.id)!;
    expect(soldProd.shopStocks['shop-1']).toBe(110);
    expect(soldProd.centralStock).toBe(180);

    // Stock Report reflects exact non-zero conservation (180 + 110 = 290 Pcs)
    const report = buildStockReportData(
      afterSale,
      { locationId: 'all', search: 'Vimbar', category: 'all', dateFrom: '', dateTo: '', lotNo: '', movementStatus: 'all' },
      { canViewFinancialCosts: true, baseUnits: afterSale.baseUnits }
    );
    expect(report.productRows.length).toBe(1);
    expect(report.productRows[0].hqStock).toBe(180);
    expect(report.productRows[0].shopStock).toBe(110);
    expect(report.productRows[0].currentStock).toBe(290);
  });

  it('tracks untouched zero-stock product eligibility for initial opening stock recovery without opening history loopholes', () => {
    const store = makeVimbarBaseStore();
    const zeroVimbar: AdminProduct = {
      id: 'prod-vim-zero',
      code: '618',
      name: 'VIM BAR',
      tamilName: 'VIM BAR',
      category: 'Personal Care',
      unit: 'Pcs',
      boxSize: 60,
      purchasePrice: 16.67,
      mrp: 30,
      rate: 20,
      wholesaleRate: 18,
      branchRate: 25,
      extraRates: [],
      currentStock: 0,
      lowStockThreshold: 10,
      centralStock: 0,
      shopStocks: {},
      barcode: '890100000618',
      variants: [],
      lastSoldDaysAgo: 0
    };
    const withZero: AdminStoreData = { ...store, products: [zeroVimbar, ...store.products] };
    expect(isUntouchedZeroStockProduct(withZero, zeroVimbar)).toBe(true);

    const openAttr = buildOpeningStockBatchAndMovement({
      product: zeroVimbar,
      locationId: 'Central',
      qty: 120,
      actor: 'ADMIN',
      dateIso: '2027-01-02'
    })!;
    expect(openAttr).not.toBeNull();
    const withOpening: AdminStoreData = {
      ...withZero,
      products: withZero.products.map(p => (p.id === zeroVimbar.id ? { ...p, centralStock: 120 } : p)),
      stockBatches: [openAttr.batch, ...(withZero.stockBatches || [])],
      stockMovements: [openAttr.movement, ...(withZero.stockMovements || [])]
    };
    expect(isUntouchedZeroStockProduct(withOpening, withOpening.products[0])).toBe(false);

    // Even if stock later sells down to 0, historical movement/sale prevents re-using initial opening recovery
    const soldToZero: AdminStoreData = {
      ...withOpening,
      products: withOpening.products.map(p => (p.id === zeroVimbar.id ? { ...p, centralStock: 0 } : p))
    };
    expect(isUntouchedZeroStockProduct(soldToZero, soldToZero.products[0])).toBe(false);
  });

  it('matches spaced names like "VIM BAR" when searching "Vimbar" across Masters, Inventory, Report & POS', () => {
    expect(matchesNormalizedProductQuery('Vimbar', 'VIM BAR', '618', '890100000618')).toBe(true);
    expect(matchesNormalizedProductQuery('vimbarbox', 'VIM BAR Box', '618-S1')).toBe(true);
    expect(matchesNormalizedProductQuery('unrelated', 'VIM BAR', '618')).toBe(false);

    const posProd = {
      id: 'prod-618__s1',
      code: '618-S1',
      name: 'VIM BAR - VIM BAR Box',
      tamilName: '',
      mrp: 1150,
      rate: 1150,
      unit: 'Box',
      boxSize: 60,
      barcode: '890618618101',
      currentStock: 2,
      baseProductId: 'prod-618',
      masterUnit: 'Pcs',
      masterStock: 120,
      factorToBase: 60,
      stockMode: 'master' as const,
      isDecimal: false,
      isWeighingMachine: false,
      taxSlabId: 'TAX-0'
    };
    const index = buildPosProductSearchIndex([posProd]);
    expect(filterAndRankPosProductsIndexed(index, 'Vimbar', 20).map(p => p.id)).toEqual(['prod-618__s1']);
    expect(filterAndRankPosProducts([posProd], 'Vimbar').map(p => p.id)).toEqual(['prod-618__s1']);
  });
});
