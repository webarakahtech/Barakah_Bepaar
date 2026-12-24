import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dismissRejectedBill,
  enqueueAdminDeltaOp,
  readOutboxSafe,
  syncOfflineData,
  updateQueuedDeltaOpStatus
} from '../offlineSync';
import { setApiSessionIdentity, setApiToken } from '../apiClient';
import {
  getCompatibleUnits,
  summarizePosCartQuantities,
  validatePosSellingAndBaseQty
} from '../uom';
import {
  computePosTaxBreakdown,
  computePosUnitChangeQuote
} from '../posBillingHelpers';
import {
  getSharedProductsForPos,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  saveAdminStore,
  type AdminBaseUnit
} from '../shopStore';
import { computeFinancialStatements, getAllJournalEntries } from '../erpEngine';
import type { Invoice } from '../../types';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    }
  };
}

describe('v1.20.5 Root-Cause Closure Regression Suite', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
    vi.restoreAllMocks();
  });

  it('SYNC-01E/F: detects malformed rejectedBills without wiping raw storage and pauses exhausted outcome_unknown ops from automatic POST replay', async () => {
    const heldLocks = new Set<string>();
    const queues = new Map<string, Promise<void>>();
    const locks = {
      request<T>(
        name: string,
        optsOrCb: { mode?: string; ifAvailable?: boolean } | ((lock: unknown) => Promise<T> | T),
        maybeCb?: (lock: unknown) => Promise<T> | T
      ): Promise<T> {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
        const opts = typeof optsOrCb === 'function' ? {} : optsOrCb;
        if (opts.ifAvailable && heldLocks.has(name)) return Promise.resolve(cb(null));
        const prev = queues.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        queues.set(name, gate);
        return prev.then(async () => {
          heldLocks.add(name);
          try {
            return await cb({ name });
          } finally {
            heldLocks.delete(name);
            release();
          }
        });
      }
    };
    vi.stubGlobal('navigator', { onLine: true, locks });

    const rawCorrupt = JSON.stringify({
      bills: [],
      rejectedBills: [{ bill: null, error: 'bad' }],
      deltaOps: []
    });
    localStorage.setItem('barakah_sync_outbox_v1', rawCorrupt);
    const read = readOutboxSafe();
    expect(read.unreadable).toBe(true);

    await dismissRejectedBill('any-id');
    expect(localStorage.getItem('barakah_sync_outbox_v1')).toBe(rawCorrupt);

    // Exhausted outcome_unknown op must check receipt ONLY and NOT re-POST automatically
    localStorage.removeItem('barakah_sync_outbox_v1');
    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });

    await enqueueAdminDeltaOp('confirm_grn', { poId: 'po-1', grnId: 'grn-1' }, { operationId: 'op-exhausted-1' });
    await updateQueuedDeltaOpStatus('op-exhausted-1', 'outcome_unknown', {
      attempts: 5,
      lastHttpStatus: 503,
      lastError: 'Paused after 5 attempts'
    });

    const postCalls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') postCalls.push(url);
      if (url.includes('action=operation_receipt')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, found: false, operationId: 'op-exhausted-1' })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true })
      };
    }));

    await syncOfflineData();
    expect(postCalls).toEqual([]);
    expect(readOutboxSafe().outbox.deltaOps?.[0]?.status).toBe('outcome_unknown');

    // Exclusive Web Lock contention skips overlapping sync safely without double-sending
    heldLocks.add('barakah_outbox_sync_lock');
    await updateQueuedDeltaOpStatus('op-exhausted-1', 'pending', { attempts: 0 });
    const skippedRes = await syncOfflineData();
    expect(skippedRes.synced).toBe(0);
    expect(postCalls).toEqual([]);
    heldLocks.delete('barakah_outbox_sync_lock');
  });

  it('P0-UOM-01: computePosUnitChangeQuote, getSharedProductsForPos, summarizePosCartQuantities, and getCompatibleUnits honor renamed & weighted baseUnits', () => {
    const customUnits: AdminBaseUnit[] = [
      { id: 'u-kg', code: 'U-01', name: 'Kilogram', description: 'Weight', semanticType: 'weight', canonicalCode: 'KG' },
      { id: 'u-g', code: 'U-02', name: 'g', description: 'Gram', semanticType: 'weight', canonicalCode: 'G' },
      { id: 'u-tin', code: 'U-05', name: 'Tin', description: 'Count', semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true },
      { id: 'u-box', code: 'U-06', name: 'Box', description: 'Pack', semanticType: 'pack', canonicalCode: 'BOX' },
      { id: 'u-wbag', code: 'U-07', name: 'Bag', description: 'Weighted Bag', semanticType: 'weight', canonicalCode: 'KG' }
    ];

    const store = hydrateAdminStoreDefaults(loadAdminStore());
    store.baseUnits = customUnits;
    store.products = [
      {
        id: 'p-kg-master',
        code: '701',
        name: 'TURMERIC POWDER',
        tamilName: '',
        category: 'Spices',
        unit: 'Kilogram',
        baseUnitId: 'u-kg',
        boxSize: 10,
        purchasePrice: 100,
        mrp: 150,
        rate: 140,
        wholesaleRate: 130,
        branchRate: 135,
        extraRates: [],
        currentStock: 50,
        centralStock: 50,
        shopStocks: { 'shop-1': 50 },
        lowStockThreshold: 5,
        barcode: '890701',
        taxSlabId: 'TAX-5',
        lastSoldDaysAgo: 0,
        variants: [
          {
            id: 'v-box-10kg',
            code: '701-BOX',
            barcode: '890701B',
            label: 'Turmeric 10Kg Box',
            unit: 'Box',
            factorToBase: 10,
            stockMode: 'master',
            mrp: 1500,
            rate: 1400,
            wholesaleRate: 1300,
            branchRate: 1350,
            taxSlabId: 'TAX-5'
          }
        ]
      },
      {
        id: 'p-wbag',
        code: '702',
        name: 'RICE WEIGHT BAG',
        tamilName: '',
        category: 'Grains',
        unit: 'Bag',
        baseUnitId: 'u-wbag',
        boxSize: 25,
        purchasePrice: 80,
        mrp: 120,
        rate: 100,
        wholesaleRate: 95,
        branchRate: 98,
        extraRates: [],
        currentStock: 10,
        centralStock: 10,
        shopStocks: { 'shop-1': 10 },
        lowStockThreshold: 2,
        barcode: '890702',
        taxSlabId: 'TAX-5',
        lastSoldDaysAgo: 0
      }
    ];
    saveAdminStore(store);

    const posProds = getSharedProductsForPos('shop-1');
    const boxSub = posProds.find(p => p.code === '701-BOX')!;
    // Discrete Box Sub-Master under a Kilogram Master MUST NOT inherit Master's weight isDecimal
    expect(boxSub.isDecimal).toBe(false);
    expect(boxSub.isWeighingMachine).toBe(false);

    const bagPos = posProds.find(p => p.code === '702')!;
    // Weighted Bag Master switching to 'g' in computePosUnitChangeQuote must scale 1/1000 (₹0.10/g), not 1/25000
    // Weighted Bag accepts 0.250 while discrete Box Sub-Master under Kilogram rejects 0.5
    expect(validatePosSellingAndBaseQty(0.25, 'Bag', 'Bag', 25, undefined, customUnits, 'u-wbag').ok).toBe(true);
    expect(validatePosSellingAndBaseQty(0.5, 'Box', 'Kilogram', 10, 10, customUnits, 'u-kg').ok).toBe(false);

    const gQuote = computePosUnitChangeQuote({
      selectedProduct: bagPos,
      adminProducts: store.products,
      baseUnits: store.baseUnits,
      shopId: 'shop-1',
      rateType: '1 RRate',
      newUnit: 'g',
      getTaxPercentFromSlab: () => 5
    });
    expect(gQuote.rate).toBeCloseTo(0.1, 6);
    expect(gQuote.floor).toBeCloseTo(0.1, 6);

    // summarizePosCartQuantities with renamed 'Kilogram' must NOT divide by 1000 into 0.002 Kg
    const summary = summarizePosCartQuantities(
      [{ quantity: 2, unit: 'Kilogram', baseUnit: 'Kilogram', baseUnitId: 'u-kg' }],
      customUnits
    );
    expect(summary.text).toBe('2 Kilogram');

    // getCompatibleUnits for renamed count unit 'Tin' must include 'Tin' and weighted 'Bag' must not include discrete 'Nos'
    expect(getCompatibleUnits('Tin', customUnits, 'u-tin')).toContain('Tin');
    expect(getCompatibleUnits('Bag', customUnits, 'u-wbag')).not.toContain('Nos');
  });

  it('P0-TAX-01: computes exact CGST/SGST/Cess split, rejects unknown tax slabs, and never substitutes current product tax on historical bills', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    store.taxSlabs = [
      { id: 'TAX-ZERO', name: 'GST 0%', cgst: 0, sgst: 0, cess: 0 },
      { id: 'TAX-15-CESS', name: 'GST 12% + 3% Cess', cgst: 6, sgst: 6, cess: 3 },
      { id: 'TAX-18', name: 'GST 18%', cgst: 9, sgst: 9, cess: 0 }
    ];
    saveAdminStore(store);

    // Historical bill without recorded item tax must NOT substitute current product's TAX-18 or hardcoded 5%
    store.products = [
      {
        ...store.products[0],
        id: 'p-hist-1',
        taxSlabId: 'TAX-18'
      }
    ];
    const legacyBillNoSnapshot = {
      id: 'b-legacy-1',
      billNo: 'SH1-LEG-1',
      shopId: 'shop-1',
      shopName: 'Main',
      date: '2026-12-01',
      time: '10:00 AM',
      customerCode: 'F1',
      customerName: 'CASH',
      cashier: 'SHOP1',
      itemsCount: 1,
      totalQty: 1,
      categorySummary: 'Groceries',
      grossAmount: 100,
      discountAmount: 0,
      costTotal: 80,
      netAmount: 100,
      paidAmount: 100,
      pendingAmount: 0,
      paymentMode: 'CASH' as const,
      status: 'Completed' as const,
      saleType: 'Retail' as const,
      items: [{ productId: 'p-hist-1', code: '101', name: 'Item', qty: 1, rate: 100, cost: 80, total: 100 }]
    };
    store.bills = [legacyBillNoSnapshot];
    store.purchases = [];
    store.journalEntries = [];
    const fin = computeFinancialStatements(store, getAllJournalEntries(store));
    expect(fin.gst.outputGst).toBe(0);

    // ₹115 inclusive with 6% CGST + 6% SGST + 3% Cess -> taxable 100, cgst 6, sgst 6, cess 3
    const validTax = computePosTaxBreakdown(115, 'TAX-15-CESS', store.taxSlabs, true);
    expect(validTax.valid).toBe(true);
    expect(validTax.cgstAmount).toBe(6);
    expect(validTax.sgstAmount).toBe(6);
    expect(validTax.cessAmount).toBe(3);

    // Unknown/deleted slab must be flagged invalid (not silently 0% exempt!)
    const missingTax = computePosTaxBreakdown(100, 'DELETED-SLAB-99', store.taxSlabs, true);
    expect(missingTax.valid).toBe(false);
  });

  it('P0-APP-01: no-op save on existing invoice does not increment editCount, while equal-total item/rate swap increments editCount with specific summary', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const pA = { ...store.products[0], id: 'p-app-a', code: '801', name: 'ITEM ALPHA', rate: 100, purchasePrice: 70, shopStocks: { 'shop-1': 20 }, currentStock: 20 };
    const pB = { ...store.products[0], id: 'p-app-b', code: '802', name: 'ITEM BETA', rate: 100, purchasePrice: 70, shopStocks: { 'shop-1': 20 }, currentStock: 20 };
    store.products = [pA, pB];
    store.bills = [];
    saveAdminStore(store);

    const baseInv: Invoice = {
      id: 'inv-app-1',
      invoiceNo: 'SH1-APP-1',
      date: '2026-12-20',
      time: '10:00:00 AM',
      customer: { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 },
      items: [
        {
          serialNo: 1,
          product: {
            id: 'p-app-a',
            code: '801',
            name: 'ITEM ALPHA',
            tamilName: '',
            unit: 'Nos',
            mrp: 100,
            rate: 100,
            isDecimal: false,
            isWeighingMachine: false,
            barcode: '801',
            taxSlabId: 'TAX-5',
            currentStock: 20
          },
          quantity: 1,
          unit: 'Nos',
          factorToBase: 1,
          baseQtyDeducted: 1,
          rate: 100,
          lineValue: 100,
          mrp: 100,
          taxPercent: 5,
          taxAmount: 4.76,
          cgstAmount: 2.38,
          sgstAmount: 2.38,
          cessAmount: 0,
          additionalCess: 0
        }
      ],
      itemsCount: 1,
      grossAmount: 100,
      discountAmount: 0,
      deliveryCharge: 0,
      miscAmount: 0,
      taxAmount: 4.76,
      cessAmount: 0,
      additionalCess: 0,
      pointsRedeemed: 0,
      netAmount: 100,
      roundOff: 0,
      isGstBill: true,
      isEstimate: false,
      rateType: '1 RRate',
      createdAt: '2026-12-20T10:00:00Z',
      payment: { mode: 'CASH', amount: 100, paidAmount: 100, changeAmount: 0 }
    };

    const created = recordPosInvoiceToAdminStore(baseInv, 'SHOP1', 'shop-1');
    expect(created.isEdited).toBeFalsy();
    expect(created.editCount || 0).toBe(0);

    // No-op edit save: identical invoice content must NOT increment editCount
    const noopSaved = recordPosInvoiceToAdminStore(baseInv, 'SHOP1', 'shop-1', 'inv-app-1');
    expect(noopSaved.isEdited).toBeFalsy();
    expect(noopSaved.editCount || 0).toBe(0);

    // Equal-total genuine edit: swap ITEM ALPHA (1x100) -> ITEM BETA (1x100)
    const swappedInv: Invoice = {
      ...baseInv,
      items: [
        {
          ...baseInv.items[0],
          product: { ...baseInv.items[0].product, id: 'p-app-b', code: '802', name: 'ITEM BETA', barcode: '802' }
        }
      ]
    };
    const edit1 = recordPosInvoiceToAdminStore(swappedInv, 'SHOP1', 'shop-1', 'inv-app-1');
    expect(edit1.isEdited).toBe(true);
    expect(edit1.editCount).toBe(1);
    expect(edit1.editHistory?.[0]?.summary).toContain('ITEM BETA');
  });
});
