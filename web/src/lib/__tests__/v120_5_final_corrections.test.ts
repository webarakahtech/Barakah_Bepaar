import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPendingAdminSync,
  enqueueAdminDeltaOp,
  enqueueAdminStoreSync,
  enqueueBillForSync,
  readOutboxSafe,
  setPersistedStoreRevision,
  syncOfflineData
} from '../offlineSync';
import { setApiSessionIdentity, setApiToken } from '../apiClient';
import {
  buildGstr1ReconciliationRows,
  computePosTaxBreakdown,
  resolveInvoiceBillTaxClassification,
  resolveTaxClassification
} from '../posBillingHelpers';
import { hydrateAdminStoreDefaults, loadAdminStore, recordPosExpenseToStore, saveAdminStore, upsertProductInStore, type AdminBill } from '../shopStore';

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

function makeBill(id: string, netAmount: number): AdminBill {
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
    grossAmount: netAmount,
    discountAmount: 0,
    costTotal: 80,
    netAmount,
    paidAmount: netAmount,
    pendingAmount: 0,
    paymentMode: 'CASH',
    status: 'Completed',
    saleType: 'Retail',
    syncStatus: 'pending',
    items: [{ productId: 'p1', code: '101', name: 'Item', qty: 1, rate: netAmount, cost: 80, total: netAmount }]
  };
}

describe('v1.20.5 Final Targeted Corrections', () => {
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
    vi.stubGlobal('navigator', { onLine: true, locks: createMemoryWebLocks() });
    setApiToken('tok-test');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator', shopId: 'shop-1' });
  });

  it('SYNC-01E/F-R1: stale ack/rejection never drops a newer queued bill or Admin snapshot, and changed payloads get distinct operation IDs', async () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    setPersistedStoreRevision(10);
    const billV1 = makeBill('b-race-1', 100);
    const billV2 = makeBill('b-race-1', 250);
    saveAdminStore({ ...store, bills: [billV1] });

    await enqueueBillForSync(billV1);
    const queuedV1OpId = readOutboxSafe().outbox.bills[0]?.operationId;

    let releaseFirstBatch!: () => void;
    const firstBatchPaused = new Promise<void>(r => {
      releaseFirstBatch = r;
    });
    let batchCallCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/sync.php') && !input.includes('action=catalog')) {
          batchCallCount += 1;
          if (batchCallCount === 1) {
            await firstBatchPaused;
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ ok: true, syncedBillIds: ['b-race-1'], storeRevision: 11 })
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, syncedBillIds: ['b-race-1'], storeRevision: 12 })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, storeRevision: 12, catalog: { ...store, bills: [billV2] } })
        };
      })
    );

    const syncPromise = syncOfflineData();
    await new Promise(r => setTimeout(r, 20));

    // While batch #1 (billV1) is awaiting server acknowledgment, enqueue changed billV2
    saveAdminStore({ ...store, bills: [billV2] });
    await enqueueBillForSync(billV2);
    const queuedV2OpId = readOutboxSafe().outbox.bills[0]?.operationId;
    expect(queuedV2OpId).toBeTruthy();
    expect(queuedV2OpId).not.toBe(queuedV1OpId);

    // Resolve batch #1 ack for billV1 — billV2 MUST stay in outbox with syncStatus pending!
    releaseFirstBatch();
    await syncPromise;

    const afterV1AckOutbox = readOutboxSafe().outbox;
    expect(afterV1AckOutbox.bills).toHaveLength(1);
    expect(afterV1AckOutbox.bills[0].netAmount).toBe(250);
    expect(loadAdminStore().bills.find(b => b.id === 'b-race-1')?.syncStatus).toBe('pending');

    // Also test stale Admin snapshot ack: gen 1 -> gen 2 while awaiting -> gen 1 ack must NOT clear gen 2
    await enqueueAdminStoreSync(10);
    const gen1 = readOutboxSafe().outbox;
    const gen1Token = {
      generation: (gen1 as unknown as { pendingAdminStoreGeneration?: number }).pendingAdminStoreGeneration,
      payloadHash: (gen1 as unknown as { pendingAdminStorePayloadHash?: string }).pendingAdminStorePayloadHash
    };
    saveAdminStore({ ...store, ownerWhatsapp: '9999999999' });
    await enqueueAdminStoreSync(10);
    await (clearPendingAdminSync as (expected?: { generation?: number; payloadHash?: string }) => Promise<boolean>)(gen1Token);
    expect(readOutboxSafe().outbox.pendingAdminStore).toBe(true);

    // Changed delta payload reusing same requested operationId must receive a distinct operationId
    const opA = await enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v1', name: 'Alpha' } }, { operationId: 'op-fixed' });
    const opB = await enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v1', name: 'Beta' } }, { operationId: 'op-fixed' });
    expect(opA.ok && opB.ok).toBe(true);
    expect(opB.operationId).not.toBe(opA.operationId);
  });

  it('SYNC-01E/F-R1 (rejection): stale 422 rejection never drops or quarantines a newer queued bill generation', async () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    setPersistedStoreRevision(20);
    const badV1 = makeBill('b-rej-race', 10);
    const fixedV2 = makeBill('b-rej-race', 300);
    saveAdminStore({ ...store, bills: [badV1] });
    await enqueueBillForSync(badV1);

    let releaseRejectedV1!: () => void;
    const gate = new Promise<void>(r => {
      releaseRejectedV1 = r;
    });
    let callIdx = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/sync.php') && !input.includes('action=catalog')) {
          callIdx += 1;
          if (callIdx <= 2) {
            // Batch call + single-bill fallback call for badV1 both wait before rejecting with 422
            if (callIdx === 1) await gate;
            return {
              ok: false,
              status: 422,
              text: async () => JSON.stringify({ ok: false, error: 'Stale v1 rate below floor' })
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, syncedBillIds: ['b-rej-race'], storeRevision: 21 })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, storeRevision: 21, catalog: { ...store, bills: [fixedV2] } })
        };
      })
    );

    const p = syncOfflineData();
    await new Promise(r => setTimeout(r, 20));
    saveAdminStore({ ...store, bills: [fixedV2] });
    await enqueueBillForSync(fixedV2);
    releaseRejectedV1();
    await p;

    const ob = readOutboxSafe().outbox;
    expect(ob.bills).toHaveLength(1);
    expect(ob.bills[0].netAmount).toBe(300);
    // Gen 1 rejection MUST remain preserved by operation identity while Gen 2 stays pending!
    expect(ob.rejectedBills || []).toHaveLength(1);
    expect((ob.rejectedBills || [])[0].error).toContain('Stale v1 rate below floor');
    expect(loadAdminStore().bills.find(b => b.id === 'b-rej-race')?.syncStatus).toBe('pending');
  });

  it('P0-TAX-01-R1 & TAX-CLASS-01: rejects empty catalog / empty slabId / predefined fallback, forbids name inference, and reconciles mixed-classification invoices', () => {
    // Empty tax slab catalog on GST invoice MUST reject empty, unknown, AND formerly built-in codes ('TAX-5', 'T1')
    expect(computePosTaxBreakdown(100, '', [], true).valid).toBe(false);
    expect(computePosTaxBreakdown(100, 'TAX-5', [], true).valid).toBe(false);
    expect(computePosTaxBreakdown(100, 'T1', [], true).valid).toBe(false);

    // 0% slabs missing explicit classification throw (never inferred from display name!)
    expect(() => resolveTaxClassification(0, true, undefined)).toThrow();
    expect(() => resolveTaxClassification(5, true, 'EXEMPT')).toThrow();

    // Missing explicit taxClassification on a 0% slab in catalog must reject
    expect(
      computePosTaxBreakdown(100, 'TAX-0', [{ id: 'TAX-0', name: 'Nil Rated 0%', cgst: 0, sgst: 0, cess: 0 }], true).valid
    ).toBe(false);

    // Explicit persisted taxClassification succeeds deterministically regardless of display name
    const nilRes = computePosTaxBreakdown(
      100,
      'SLAB-A',
      [{ id: 'SLAB-A', name: 'Unrelated Label', cgst: 0, sgst: 0, cess: 0, taxClassification: 'NIL_RATED' }],
      true
    );
    expect(nilRes.valid).toBe(true);
    expect(nilRes.taxClassification).toBe('NIL_RATED');

    // Mixed-classification invoice reconciliation across TAXABLE + EXEMPT + NIL_RATED + ZERO_RATED + NON_GST
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const mixedItems = [
      {
        productId: store.products[0].id, code: '1', name: 'Taxable 5%', qty: 1, rate: 105, cost: 80, total: 105,
        taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxPercent: 5,
        cgstAmount: 2.5, sgstAmount: 2.5, cessAmount: 0, taxClassification: 'TAXABLE' as const
      },
      {
        productId: store.products[0].id, code: '2', name: 'Exempt Rice', qty: 1, rate: 50, cost: 40, total: 50,
        taxSlabId: 'TAX-0', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0,
        cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'EXEMPT' as const
      },
      {
        productId: store.products[0].id, code: '3', name: 'Nil Item', qty: 1, rate: 30, cost: 20, total: 30,
        taxSlabId: 'TAX-NIL', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0,
        cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'NIL_RATED' as const
      },
      {
        productId: store.products[0].id, code: '4', name: 'Zero Export', qty: 1, rate: 20, cost: 15, total: 20,
        taxSlabId: 'TAX-ZERO', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0,
        cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'ZERO_RATED' as const
      },
      {
        productId: store.products[0].id, code: '5', name: 'Non-GST Item', qty: 1, rate: 15, cost: 10, total: 15,
        taxSlabId: 'TAX-NONGST', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0,
        cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'NON_GST' as const
      }
    ];
    expect(resolveInvoiceBillTaxClassification(mixedItems, true)).toBe('MIXED');

    const mixedBill: AdminBill = {
      id: 'b-mixed-1',
      billNo: 'SH1-MIX-1',
      shopId: 'shop-1',
      shopName: 'Main Store',
      date: '2026-12-22',
      time: '11:00 AM',
      customerCode: 'F1',
      customerName: 'CASH',
      cashier: 'SHOP1',
      itemsCount: 5,
      totalQty: 5,
      categorySummary: 'Mix',
      grossAmount: 220,
      discountAmount: 0,
      taxAmount: 5,
      cessAmount: 0,
      isGstBill: true,
      taxClassification: 'MIXED',
      costTotal: 165,
      netAmount: 220,
      paidAmount: 220,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail',
      items: mixedItems
    };
    const { billRows } = buildGstr1ReconciliationRows(store, [mixedBill]);
    expect(billRows).toHaveLength(1);
    expect(billRows[0].taxStatus).toBe('MIXED');
    expect(billRows[0].taxableValue).toBe(100);
    expect(billRows[0].exemptValue).toBe(50);
    expect(billRows[0].nilRatedValue).toBe(30);
    expect(billRows[0].zeroRatedValue).toBe(20);
    expect(billRows[0].nonGstValue).toBe(15);
    expect(billRows[0].cgst).toBe(2.5);
    expect(billRows[0].sgst).toBe(2.5);
    expect(
      billRows[0].taxableValue +
      billRows[0].exemptValue +
      billRows[0].nilRatedValue +
      billRows[0].zeroRatedValue +
      billRows[0].nonGstValue +
      billRows[0].cgst +
      billRows[0].sgst
    ).toBe(220);
  });

  it('shopStore delta & POS event helpers write-ahead operationId/generation/payloadHash and clear stale rejectedBills on re-enqueue', async () => {
    setApiToken('tok-test');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator', shopId: 'shop-1' });
    setPersistedStoreRevision(20);
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });

    const fetchMock = vi.fn().mockRejectedValue(new Error('Simulated network drop'));
    vi.stubGlobal('fetch', fetchMock);

    const store = hydrateAdminStoreDefaults(loadAdminStore());
    saveAdminStore(store);

    // 1. Seed a rejected bill and verify re-enqueue preserves prior rejected operation identity in ledger
    localStorage.setItem(
      'barakah_sync_outbox_v1',
      JSON.stringify({
        _rev: 1,
        nextGeneration: 2,
        bills: [],
        rejectedBills: [{ bill: makeBill('bill-requeue-1', 100), operationId: 'bill-old-requeue', generation: 1, payloadHash: 'old-hash', error: 'Old 422', status: 422, rejectedAt: '2026-12-22T09:00:00Z' }],
        pendingAdminStore: false,
        deltaOps: []
      })
    );
    await enqueueBillForSync(makeBill('bill-requeue-1', 150));
    const obAfterBill = readOutboxSafe().outbox;
    expect(obAfterBill.bills).toHaveLength(1);
    expect(obAfterBill.rejectedBills || []).toHaveLength(1);

    // 2. upsertProductInStore & recordPosExpenseToStore enqueue write-ahead deltaOps with upfront operationId
    upsertProductInStore({ ...store.products[0], name: 'Updated Product WriteAhead' });
    recordPosExpenseToStore({ title: 'Transport', category: 'POS', amount: 120, shopId: 'shop-1' });
    await new Promise(resolve => setTimeout(resolve, 60));

    const obAfterOps = readOutboxSafe().outbox;
    const prodOp = (obAfterOps.deltaOps || []).find(op => op.action === 'upsert_product');
    const expOp = (obAfterOps.deltaOps || []).find(op => op.action === 'record_pos_event');
    expect(prodOp).toBeTruthy();
    expect(prodOp!.operationId).toMatch(/^op-/);
    expect(prodOp!.generation).toBeGreaterThanOrEqual(1);
    expect(prodOp!.payloadHash).toBeTruthy();
    expect(prodOp!.attempts).toBe(1);
    expect(expOp).toBeTruthy();
    expect(expOp!.operationId).toMatch(/^ev-/);
    expect(expOp!.attempts).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const postedBodies = fetchMock.mock.calls.map(c => JSON.parse(String((c[1] as RequestInit).body)));
    expect(postedBodies[0].operationId).toBe(prodOp!.operationId);
    expect(postedBodies[1].operationId).toBe(expOp!.operationId);

    vi.unstubAllGlobals();
  });
});
