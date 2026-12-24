import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canAcceptServerSnapshot,
  enqueueAdminDeltaOp,
  enqueueBillForSync,
  getPersistedStoreRevision,
  readOutboxSafe,
  setPersistedStoreRevision,
  syncOfflineData
} from '../offlineSync';
import { setApiSessionIdentity, setApiToken } from '../apiClient';
import { apportionPosInvoiceTax, computePosTaxBreakdown, resolveTaxClassification } from '../posBillingHelpers';
import { hydrateAdminStoreDefaults, loadAdminStore, saveAdminStore, type AdminBill } from '../shopStore';
import { getAllJournalEntries } from '../erpEngine';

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

function createMemoryWebLocks() {
  const queues = new Map<string, Promise<void>>();
  const activeLockNames: string[] = [];
  return {
    activeLockNames,
    request<T>(
      name: string,
      optionsOrCb: LockOptions | ((lock: Lock | null) => Promise<T> | T),
      maybeCb?: (lock: Lock | null) => Promise<T> | T
    ): Promise<T> {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
      const opts = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
      if (opts.ifAvailable && activeLockNames.includes(name)) {
        return Promise.resolve(cb(null));
      }
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(r => {
        release = r;
      });
      queues.set(name, gate);
      return prev.then(async () => {
        activeLockNames.push(name);
        try {
          return await cb({ name, mode: opts.mode || 'exclusive' } as Lock);
        } finally {
          const idx = activeLockNames.indexOf(name);
          if (idx >= 0) activeLockNames.splice(idx, 1);
          release();
        }
      });
    }
  };
}

function makeSampleBill(id: string): AdminBill {
  return {
    id,
    billNo: `SH1-${id}`,
    shopId: 'shop-1',
    shopName: 'Main Store',
    date: '2026-12-22',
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
    paymentMode: 'CASH',
    status: 'Completed',
    saleType: 'Retail',
    items: [{ productId: 'p1', code: '101', name: 'Item', qty: 1, rate: 100, cost: 80, total: 100 }]
  };
}

describe('v1.20.5 Remaining Release Blockers Reproduction & Regression', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('sessionStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), location: { hostname: 'localhost', protocol: 'https:' } });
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
    vi.restoreAllMocks();
  });

  it('SYNC-01G: setPersistedStoreRevision never regresses a newer revision to an older snapshot revision', () => {
    setPersistedStoreRevision(12);
    expect(getPersistedStoreRevision()).toBe(12);

    // Out-of-order / stale hydration returning rev 10 must never downgrade accepted rev 12
    setPersistedStoreRevision(10);
    expect(getPersistedStoreRevision()).toBe(12);

    expect(
      canAcceptServerSnapshot({
        currentRevision: 12,
        incomingRevision: 10,
        requestEpoch: 1,
        currentEpoch: 1,
        hasPendingLocalMutations: false
      })
    ).toBe(false);
    expect(
      canAcceptServerSnapshot({
        currentRevision: 12,
        incomingRevision: 12,
        requestEpoch: 1,
        currentEpoch: 2,
        hasPendingLocalMutations: false
      })
    ).toBe(false);
    expect(
      canAcceptServerSnapshot({
        currentRevision: 12,
        incomingRevision: 13,
        requestEpoch: 2,
        currentEpoch: 2,
        hasPendingLocalMutations: true
      })
    ).toBe(false);
    expect(
      canAcceptServerSnapshot({
        currentRevision: 12,
        incomingRevision: 13,
        requestEpoch: 2,
        currentEpoch: 2,
        hasPendingLocalMutations: false
      })
    ).toBe(true);
  });

  it('SYNC-01E/F: fails closed when Web Locks are unavailable and serializes concurrent queue writers under navigator.locks', async () => {
    setApiToken('tok-test');
    setApiSessionIdentity({ username: 'SHOP1', role: 'User', shopId: 'shop-1' });

    // Case 1: navigator.locks unavailable -> must fail closed without mutating localStorage
    vi.stubGlobal('navigator', { onLine: true });
    const noLockBillOk = await Promise.resolve(enqueueBillForSync(makeSampleBill('b-nolock-1')));
    const noLockOp = await Promise.resolve(enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v1' } }));
    const noLockSync = await syncOfflineData();
    expect(noLockBillOk).toBe(false);
    expect(noLockOp.ok).toBe(false);
    expect(noLockSync.synced).toBe(0);
    expect(localStorage.getItem('barakah_sync_outbox_v1')).toBeNull();

    // Case 2: navigator.locks available -> concurrent enqueue writers must serialize via Web Locks and lose zero ops
    const locks = createMemoryWebLocks();
    vi.stubGlobal('navigator', { onLine: true, locks });
    const results = await Promise.all([
      Promise.resolve(enqueueBillForSync(makeSampleBill('b-con-1'))),
      Promise.resolve(enqueueBillForSync(makeSampleBill('b-con-2'))),
      Promise.resolve(enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v-con-1' } }, { operationId: 'op-con-1' })),
      Promise.resolve(enqueueAdminDeltaOp('upsert_category', { category: { id: 'cat-con-1' } }, { operationId: 'op-con-2' }))
    ]);
    expect(results[0]).toBe(true);
    expect(results[1]).toBe(true);
    expect((results[2] as { ok: boolean }).ok).toBe(true);
    expect((results[3] as { ok: boolean }).ok).toBe(true);
    const outbox = readOutboxSafe().outbox;
    expect(outbox.bills.map(b => b.id).sort()).toEqual(['b-con-1', 'b-con-2']);
    expect((outbox.deltaOps || []).map(o => o.operationId).sort()).toEqual(['op-con-1', 'op-con-2']);
  });

  it('P0-TAX-01: rejects missing taxSlabId on GST invoice, preserves explicit TAX-0/NON_GST, and never hardcodes 5% Input GST on historical purchases', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    store.taxSlabs = [
      { id: 'TAX-0', name: 'Exempt 0%', cgst: 0, sgst: 0, cess: 0, taxClassification: 'EXEMPT' },
      { id: 'TAX-5', name: 'GST 5%', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' },
      { id: 'TAX-18', name: 'GST 18%', cgst: 9, sgst: 9, cess: 0, taxClassification: 'TAXABLE' }
    ];
    store.products = [
      { ...store.products[0], id: 'p-exempt', code: '201', name: 'RICE 0%', taxSlabId: 'TAX-0' },
      { ...store.products[0], id: 'p-gst18', code: '202', name: 'OIL 18%', taxSlabId: 'TAX-18' }
    ];

    // Missing empty taxSlabId on a GST-enabled bill when tax slabs exist must be rejected
    const missingConfig = computePosTaxBreakdown(100, '', store.taxSlabs, true);
    expect(missingConfig.valid).toBe(false);

    // Explicit 0% Exempt slab must be valid on GST bill with 0 tax
    const exemptTax = computePosTaxBreakdown(100, 'TAX-0', store.taxSlabs, true);
    expect(exemptTax.valid).toBe(true);
    expect(exemptTax.totalTaxAmount).toBe(0);
    expect(exemptTax.taxClassification).toBe('EXEMPT');
    expect(resolveTaxClassification(0, true, 'NIL_RATED')).toBe('NIL_RATED');
    expect(resolveTaxClassification(0, true, 'ZERO_RATED')).toBe('ZERO_RATED');
    expect(computePosTaxBreakdown(100, 'TAX-5', store.taxSlabs, false).taxClassification).toBe('NON_GST');

    // Bill-level discount apportionment on ₹105 (5% GST) minus ₹5 discount = ₹4.76 GST (CGST 2.38 + SGST 2.38)
    const gst5 = computePosTaxBreakdown(105, 'TAX-5', store.taxSlabs, true);
    const app = apportionPosInvoiceTax(
      [
        {
          serialNo: 1,
          product: {
            id: 'p-gst5',
            code: '205',
            name: 'GHEE',
            tamilName: '',
            mrp: 110,
            rate: 105,
            unit: 'Nos',
            barcode: '',
            currentStock: 10,
            isDecimal: false,
            isWeighingMachine: false,
            taxSlabId: 'TAX-5'
          },
          quantity: 1,
          rate: 105,
          lineValue: 105,
          mrp: 110,
          taxSlabId: 'TAX-5',
          taxPercent: gst5.taxPercent,
          cgstRate: gst5.cgstRate,
          sgstRate: gst5.sgstRate,
          cessRate: gst5.cessRate,
          taxRate: gst5.taxRate,
          taxClassification: gst5.taxClassification,
          taxAmount: gst5.totalTaxAmount,
          cgstAmount: gst5.cgstAmount,
          sgstAmount: gst5.sgstAmount,
          cessPercent: gst5.cessPercent,
          cessAmount: gst5.cessAmount,
          additionalCess: 0
        }
      ],
      5,
      0,
      true
    );
    expect(app.taxAmount).toBe(4.76);
    expect(app.items[0].cgstAmount).toBe(2.38);
    expect(app.items[0].sgstAmount).toBe(2.38);

    // Historical purchase without recorded historical taxAmount must NOT fabricate 5% (amt / 1.05 = 47.62) Input GST Credit
    store.bills = [];
    store.journalEntries = [];
    store.purchases = [
      {
        id: 'pur-legacy-1',
        invoiceNo: 'PINV-1',
        date: '2026-12-10',
        vendorId: 'v1',
        vendorName: 'Vendor 1',
        productId: 'p-exempt',
        productName: 'RICE 0%',
        packType: 'Loose',
        packCount: 1,
        unitsPerPack: 1,
        totalUnitsAdded: 10,
        costPerUnit: 100,
        totalAmount: 1000,
        paidAmount: 0,
        targetLocation: 'Central'
      },
      {
        id: 'pur-recorded-18',
        invoiceNo: 'PINV-2',
        date: '2026-12-12',
        vendorId: 'v1',
        vendorName: 'Vendor 1',
        productId: 'p-gst18',
        productName: 'OIL 18%',
        packType: 'Loose',
        packCount: 1,
        unitsPerPack: 1,
        totalUnitsAdded: 10,
        costPerUnit: 118,
        totalAmount: 1180,
        taxAmount: 180,
        paidAmount: 0,
        targetLocation: 'Central'
      } as unknown as (typeof store.purchases)[0]
    ];
    saveAdminStore(store);

    const journals = getAllJournalEntries(store);
    const pur1Gst = journals.filter(j => j.referenceDoc === 'PINV-1' && j.debitAccountCode === '1310');
    const pur2Gst = journals.filter(j => j.referenceDoc === 'PINV-2' && j.debitAccountCode === '1310');
    expect(pur1Gst.length).toBe(0);
    expect(pur2Gst.length).toBe(1);
    expect(pur2Gst[0].amount).toBe(180);
  });
});
