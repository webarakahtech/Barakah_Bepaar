import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dismissRejectedBill,
  dismissRejectedDeltaOp,
  enqueueAdminDeltaOp,
  enqueueBillForSync,
  getPendingOutboxCount,
  getRejectedBills,
  getRejectedOutboxCount,
  hasPendingAdminSync,
  readOutboxSafe,
  retryQueuedDeltaOp,
  retryRejectedBill,
  setPersistedStoreRevision,
  syncOfflineData
} from '../offlineSync';
import { logoutApi, setApiSessionIdentity, setApiToken } from '../apiClient';
import {
  apportionPosInvoiceTax,
  buildGstr1ExportData,
  buildGstr1ReconciliationRows,
  computePosTaxBreakdown,
  resolveInvoiceBillTaxClassification
} from '../posBillingHelpers';
import {
  getSharedInvoicesForPos,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  saveAdminStore,
  type AdminBill
} from '../shopStore';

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

function makeBill(id: string, netAmount: number, overrides: Partial<AdminBill> = {}): AdminBill {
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
    items: [
      {
        productId: 'p1',
        code: '1',
        name: 'Item 1',
        qty: 1,
        rate: netAmount,
        cost: 80,
        total: netAmount
      }
    ],
    ...overrides
  };
}

describe('v120.5 Final Engineering Breakthrough Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: createMemoryStorage(), configurable: true });
    Object.defineProperty(globalThis, 'window', {
      value: {
        dispatchEvent: () => true,
        addEventListener: () => undefined,
        removeEventListener: () => undefined
      },
      configurable: true
    });
    Object.defineProperty(globalThis, 'CustomEvent', {
      value: class CustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      configurable: true
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true, locks: createMemoryWebLocks() },
      configurable: true
    });
    setApiToken('tok-test');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator', shopId: 'shop-1' });
  });

  it('SYNC-01E/F-R1-A: preserves rejected operations by immutable identity across re-enqueue, gen2 success, gen2 rejection, delayed ACK, retry, reload/logout, and authorized dismissal', async () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    setPersistedStoreRevision(10);

    // 1. Invoice A gen 1 rejected -> retained with operationId, generation, payloadHash, opStatus='rejected'
    const invA_v1 = makeBill('inv-A', 100);
    saveAdminStore({ ...store, bills: [invA_v1] });
    await enqueueBillForSync(invA_v1);
    const gen1Queued = readOutboxSafe().outbox.bills[0];
    const gen1OpId = gen1Queued.operationId!;
    const gen1Gen = gen1Queued.syncGeneration!;
    const gen1Hash = gen1Queued.payloadHash!;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/sync.php') && !input.includes('action=catalog')) {
          return {
            ok: false,
            status: 422,
            text: async () => JSON.stringify({ ok: false, error: 'Gen 1 floor violation' })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, storeRevision: 10, catalog: { ...store } })
        };
      })
    );
    await syncOfflineData();
    expect(getRejectedOutboxCount()).toBe(1);
    const rej1 = getRejectedBills()[0] as unknown as Record<string, unknown>;
    expect(rej1.operationId).toBe(gen1OpId);
    expect(rej1.generation).toBe(gen1Gen);
    expect(rej1.payloadHash).toBe(gen1Hash);
    expect(rej1.opStatus).toBe('rejected');

    // 2. Generation 2 of Invoice A queued -> Generation 1 rejection MUST be retained!
    const invA_v2 = makeBill('inv-A', 220);
    await enqueueBillForSync(invA_v2);
    const gen2Queued = readOutboxSafe().outbox.bills[0];
    const gen2OpId = gen2Queued.operationId!;
    const gen2Gen = gen2Queued.syncGeneration!;
    const gen2Hash = gen2Queued.payloadHash!;
    expect(gen2OpId).not.toBe(gen1OpId);
    expect(gen2Gen).toBeGreaterThan(gen1Gen);
    expect(getRejectedBills()).toHaveLength(1);
    expect(getRejectedBills()[0].operationId).toBe(gen1OpId);

    // 4. Generation 2 ALSO rejected -> BOTH rejection records remain distinguishable!
    await syncOfflineData();
    expect(getRejectedBills()).toHaveLength(2);
    expect(getRejectedBills().map(r => r.operationId)).toEqual(expect.arrayContaining([gen1OpId, gen2OpId]));

    // 5. Delayed ACK for gen 1 while gen 2 is rejected -> CANNOT remove or resolve gen 2!
    // Simulate a late/stale ACK response returning only gen1OpId / inv-A from an older queued attempt:
    const seededDelayedOutbox = readOutboxSafe().outbox;
    const staleCopy = {
      ...seededDelayedOutbox,
      bills: [gen1Queued]
    };
    localStorage.setItem('barakah_sync_outbox_v1', JSON.stringify(staleCopy));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/sync.php') && !input.includes('action=catalog')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                syncedBillIds: ['inv-A'],
                syncedOperations: [{ id: 'inv-A', operationId: gen1OpId, generation: gen1Gen, payloadHash: gen1Hash }],
                storeRevision: 11
              })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, storeRevision: 11, catalog: { ...store } })
        };
      })
    );
    await syncOfflineData();
    const afterDelayedAck = readOutboxSafe().outbox.rejectedBills || [];
    const g2AfterDelayed = afterDelayedAck.find(r => r.operationId === gen2OpId) as unknown as Record<string, unknown> | undefined;
    expect(g2AfterDelayed).toBeDefined();
    expect(g2AfterDelayed?.opStatus).toBe('rejected');

    // 6. Retry ONLY exact gen 2 -> resolves ONLY gen 2; wait first re-seed gen1 still rejected if needed:
    // Queue & succeed exact gen2 retry via identity selector
    await retryRejectedBill({ operationId: gen2OpId, generation: gen2Gen, payloadHash: gen2Hash } as unknown as string);
    // Re-reject gen1 explicitly so both exist as rejected before gen3 supersedes test, OR check g2 resolved while another rejected entry stays untouched:
    // Also queue a new gen 3 of inv-A and let gen 3 succeed -> prior unresolved rejection is NOT silently deleted (stays in ledger as 'superseded' with resolution metadata)!
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/sync.php') && !input.includes('action=catalog')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                syncedBillIds: ['inv-A'],
                syncedOperations: [{ id: 'inv-A', operationId: gen2OpId, generation: gen2Gen, payloadHash: gen2Hash }],
                storeRevision: 12
              })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, storeRevision: 12, catalog: { ...store } })
        };
      })
    );
    await syncOfflineData();
    const afterGen2Retry = readOutboxSafe().outbox.rejectedBills || [];
    const g2Resolved = afterGen2Retry.find(r => r.operationId === gen2OpId) as unknown as Record<string, unknown> | undefined;
    expect(g2Resolved).toBeDefined();
    expect(g2Resolved?.opStatus).toBe('resolved');

    // 3. Enqueue Gen 3 while a new Gen 3b is rejected -> Gen 3c succeeds -> rejected record NOT silently deleted (marked superseded or preserved in ledger)
    const invA_v3 = makeBill('inv-A', 300);
    await enqueueBillForSync(invA_v3);
    const g3Queued = readOutboxSafe().outbox.bills[0];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/sync.php') && !input.includes('action=catalog')) {
          return {
            ok: false,
            status: 422,
            text: async () => JSON.stringify({ ok: false, error: 'Gen 3 failed' })
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, storeRevision: 12, catalog: { ...store } }) };
      })
    );
    await syncOfflineData();
    const invA_v4 = makeBill('inv-A', 350);
    await enqueueBillForSync(invA_v4);
    const g4Queued = readOutboxSafe().outbox.bills[0];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/sync.php') && !input.includes('action=catalog')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                syncedBillIds: ['inv-A'],
                syncedOperations: [{ id: 'inv-A', operationId: g4Queued.operationId, generation: g4Queued.syncGeneration, payloadHash: g4Queued.payloadHash }],
                storeRevision: 13
              })
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, storeRevision: 13, catalog: { ...store } }) };
      })
    );
    await syncOfflineData();
    const afterGen4Success = readOutboxSafe().outbox.rejectedBills || [];
    const g3Record = afterGen4Success.find(r => r.operationId === g3Queued.operationId) as unknown as Record<string, unknown> | undefined;
    expect(g3Record).toBeDefined();
    expect(['rejected', 'superseded']).toContain(g3Record?.opStatus);

    // 7. Browser reload / logout -> unresolved evidence survives & prevents silent catalog overwrite
    const invB_v1 = makeBill('inv-B', 110);
    const invB_v2 = makeBill('inv-B', 120);
    await enqueueBillForSync(invB_v1);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 422,
        text: async () => JSON.stringify({ ok: false, error: 'Rejected inv-B' })
      }))
    );
    await syncOfflineData();
    await enqueueBillForSync(invB_v2);
    await syncOfflineData();
    const invBRejs = getRejectedBills().filter(r => r.bill.id === 'inv-B');
    expect(invBRejs).toHaveLength(2);

    await logoutApi();
    sessionStorage.clear();
    expect(getRejectedBills().filter(r => r.bill.id === 'inv-B')).toHaveLength(2);
    expect(hasPendingAdminSync() || getRejectedOutboxCount() > 0).toBe(true);
    expect(getPendingOutboxCount()).toBe(0);

    // 7b. syncOfflineData after re-login MUST NOT pull & overwrite catalog while rejectedBills remain unresolved!
    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator', shopId: 'shop-1' });
    const catalogSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, storeRevision: 99, catalog: { ...store, bills: [] } })
    }));
    vi.stubGlobal('fetch', catalogSpy);
    await syncOfflineData();
    expect(catalogSpy).not.toHaveBeenCalled();

    // 8. Explicit authorized dismissal -> unauthorized caller fails closed; missing/ambiguous fails false; authorized caller dismisses ONLY selected operation
    setApiToken(null);
    const unauthDismiss = await dismissRejectedBill({
      operationId: invBRejs[0].operationId!,
      generation: invBRejs[0].generation!,
      payloadHash: invBRejs[0].payloadHash!
    } as unknown as string);
    expect(unauthDismiss).toBe(false);
    expect(getRejectedBills().filter(r => r.bill.id === 'inv-B')).toHaveLength(2);

    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator', shopId: 'shop-1' });
    // Ambiguous string bill.id when 2 rejections share 'inv-B' MUST return false!
    expect(await dismissRejectedBill('inv-B')).toBe(false);
    // Non-existent operation MUST return false!
    expect(await dismissRejectedBill('op-nonexistent-999')).toBe(false);
    expect(await dismissRejectedDeltaOp('op-nonexistent-999')).toBe(false);
    expect(await retryQueuedDeltaOp('op-nonexistent-999')).toBe(false);

    const authDismiss = await dismissRejectedBill({
      operationId: invBRejs[0].operationId!,
      generation: invBRejs[0].generation!,
      payloadHash: invBRejs[0].payloadHash!
    } as unknown as string);
    expect(authDismiss).toBe(true);
    const remainingInvB = getRejectedBills().filter(r => r.bill.id === 'inv-B');
    expect(remainingInvB).toHaveLength(1);
    expect(remainingInvB[0].operationId).toBe(invBRejs[1].operationId);
    const dismissedRec = (readOutboxSafe().outbox.rejectedBills || []).find(
      r => r.operationId === invBRejs[0].operationId
    ) as unknown as Record<string, unknown> | undefined;
    expect(dismissedRec?.opStatus).toBe('dismissed');

    // 9. Rejected deltaOp dismissal MUST transition to 'dismissed' and NEVER be re-dispatched by syncOfflineData()
    const rejOpEnq = await enqueueAdminDeltaOp('upsert_category', { category: { id: 'c-bad', code: 'BAD', name: 'Bad' } }, { status: 'rejected', lastError: 'Bad 422', lastHttpStatus: 422 });
    expect(await dismissRejectedDeltaOp(rejOpEnq.operationId, { generation: rejOpEnq.generation, payloadHash: rejOpEnq.payloadHash, reason: 'Cancelled' })).toBe(true);
    const deltaFetchSpy = vi.fn(async (_input: string) => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, syncedBillIds: [], storeRevision: 13 }) }));
    vi.stubGlobal('fetch', deltaFetchSpy);
    await syncOfflineData();
    const sentDeltaCalls = deltaFetchSpy.mock.calls.filter(c => String(c[0]).includes('upsert_category'));
    expect(sentDeltaCalls).toHaveLength(0);
    const opStored = (readOutboxSafe().outbox.deltaOps || []).find(op => op.operationId === rejOpEnq.operationId);
    expect(opStored?.status).toBe('dismissed');
  });

  it('P0-TAX-01-R2-A: distinguishes complete historical snapshots from legacy unattributed invoices without fabricating EXEMPT or zero amounts', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    // Save one legacy bill lacking any tax metadata (rates, slab, classification, tax amounts)
    const legacyBill = makeBill('leg-no-tax-1', 200, {
      isGstBill: undefined,
      taxClassification: undefined,
      taxAmount: undefined,
      cessAmount: undefined,
      items: [
        {
          productId: store.products[0].id,
          code: store.products[0].code,
          name: store.products[0].name,
          qty: 1,
          rate: 200,
          cost: 150,
          total: 200
        }
      ]
    });
    saveAdminStore({ ...store, bills: [legacyBill] });

    const loaded = getSharedInvoicesForPos('shop-1').find(inv => inv.id === 'leg-no-tax-1')!;
    expect(loaded).toBeDefined();
    expect(loaded.items[0].taxClassification).toBeUndefined();
    // Legacy items without recorded cgstAmount/sgstAmount MUST NOT synthesize 0
    expect(loaded.items[0].cgstAmount).toBeUndefined();
    expect(loaded.items[0].sgstAmount).toBeUndefined();

    // Missing historical classification MUST NOT become EXEMPT!
    expect(resolveInvoiceBillTaxClassification([{ taxClassification: undefined }], true)).toBe('UNRESOLVED');

    const apportionedLegacy = apportionPosInvoiceTax(loaded.items, 0, 0, true);
    expect(apportionedLegacy.items[0].taxClassification).not.toBe('EXEMPT');

    // Empty slab remains rejected on GST new billing
    expect(computePosTaxBreakdown(100, '', store.taxSlabs, true).valid).toBe(false);

    // Frontend save path (recordPosInvoiceToAdminStore) MUST NOT inject zero tax fields onto legacy unattributed bills!
    const savedLeg = recordPosInvoiceToAdminStore(
      { ...loaded, taxClassification: 'UNRESOLVED' },
      'SHOP1',
      'shop-1',
      'leg-no-tax-1'
    );
    expect(savedLeg.taxAmount).toBeUndefined();
    expect(savedLeg.items?.[0]?.cgstAmount).toBeUndefined();
    expect(savedLeg.items?.[0]?.sgstAmount).toBeUndefined();
    expect(savedLeg.items?.[0]?.taxPercent).toBeUndefined();
    expect(savedLeg.items?.[0]?.taxClassification).toBeUndefined();
  });

  it('TAX-CLASS-01-B: mandatory synthetic mixed-invoice fixture reconciles identically across bill summary, HSN summary, same-HSN buckets, discounts/rounding, cancellations, returns, and UNRESOLVED legacy items', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    // Deliberately share the same HSN ('1006') across multiple tax classifications AND change current catalog slabs to verify transaction-time isolation
    const mutatedStore = {
      ...store,
      products: store.products.map((p, idx) =>
        idx === 0 ? { ...p, hsnCode: '9999', taxSlabId: 'TAX-28' } : p
      ),
      taxSlabs: [{ id: 'TAX-5', name: 'Changed 5%', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' as const }]
    };

    const mixedBill: AdminBill = {
      id: 'bill-syn-mix',
      billNo: 'SH1-SYN-1',
      shopId: 'shop-1',
      shopName: 'Main Store',
      date: '2026-12-22',
      time: '11:00 AM',
      customerCode: 'F1',
      customerName: 'CASH',
      cashier: 'SHOP1',
      itemsCount: 5,
      totalQty: 5,
      categorySummary: 'Mixed',
      grossAmount: 518,
      discountAmount: 0,
      taxAmount: 18,
      cessAmount: 0,
      isGstBill: true,
      taxClassification: 'MIXED',
      costTotal: 400,
      netAmount: 518,
      paidAmount: 518,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail',
      items: [
        {
          productId: 'p1', code: '1', name: 'Taxable 18%', hsnCode: '1006', qty: 1, rate: 118, cost: 80, total: 118,
          taxSlabId: 'TAX-18', cgstRate: 9, sgstRate: 9, cessRate: 0, taxPercent: 18, cgstAmount: 9, sgstAmount: 9, cessAmount: 0, taxClassification: 'TAXABLE'
        },
        {
          productId: 'p2', code: '2', name: 'Exempt Supply', hsnCode: '1006', qty: 1, rate: 100, cost: 80, total: 100,
          taxSlabId: 'tax-0', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0, cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'EXEMPT'
        },
        {
          productId: 'p3', code: '3', name: 'Nil Supply', hsnCode: '1006', qty: 1, rate: 100, cost: 80, total: 100,
          taxSlabId: 'TAX-NIL', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0, cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'NIL_RATED'
        },
        {
          productId: 'p4', code: '4', name: 'Zero Export', hsnCode: '2001', qty: 1, rate: 100, cost: 80, total: 100,
          taxSlabId: 'TAX-ZERO', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0, cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'ZERO_RATED'
        },
        {
          productId: 'p5', code: '5', name: 'Non-GST Supply', hsnCode: '2001', qty: 1, rate: 100, cost: 80, total: 100,
          taxSlabId: 'TAX-NONGST', cgstRate: 0, sgstRate: 0, cessRate: 0, taxPercent: 0, cgstAmount: 0, sgstAmount: 0, cessAmount: 0, taxClassification: 'NON_GST'
        }
      ]
    };

    const { billRows, hsnRows } = buildGstr1ReconciliationRows(mutatedStore, [mixedBill]);
    expect(billRows).toHaveLength(1);
    const bRow = billRows[0];
    expect(bRow.taxableValue).toBe(100);
    expect(bRow.exemptValue).toBe(100);
    expect(bRow.nilRatedValue).toBe(100);
    expect(bRow.zeroRatedValue).toBe(100);
    expect(bRow.nonGstValue).toBe(100);
    expect(bRow.cgst).toBe(9);
    expect(bRow.sgst).toBe(9);
    expect(bRow.invoiceValue).toBe(518);

    // HSN summary MUST separate taxable vs non-taxable values even when sharing HSN '1006' and '2001'
    const hsnSumTaxable = Number(hsnRows.reduce((s, h) => s + h.taxable, 0).toFixed(2));
    const hsnSumExempt = Number(hsnRows.reduce((s, h) => s + ((h as unknown as { exempt?: number }).exempt || 0), 0).toFixed(2));
    const hsnSumNil = Number(hsnRows.reduce((s, h) => s + ((h as unknown as { nilRated?: number }).nilRated || 0), 0).toFixed(2));
    const hsnSumZero = Number(hsnRows.reduce((s, h) => s + ((h as unknown as { zeroRated?: number }).zeroRated || 0), 0).toFixed(2));
    const hsnSumNonGst = Number(hsnRows.reduce((s, h) => s + ((h as unknown as { nonGst?: number }).nonGst || 0), 0).toFixed(2));
    const hsnSumTax = Number(hsnRows.reduce((s, h) => s + h.cgst + h.sgst + h.cess, 0).toFixed(2));
    const hsnSumTotal = Number(hsnRows.reduce((s, h) => s + h.total, 0).toFixed(2));
    expect(hsnSumTaxable).toBe(100);
    expect(hsnSumExempt).toBe(100);
    expect(hsnSumNil).toBe(100);
    expect(hsnSumZero).toBe(100);
    expect(hsnSumNonGst).toBe(100);
    expect(hsnSumTax).toBe(18);
    expect(hsnSumTotal).toBe(518);

    // Missing historical classification MUST be reported separately as UNRESOLVED (NOT taxable, NOT exempt)
    const legacyMissingBill = makeBill('bill-missing-cls', 150, {
      isGstBill: true,
      taxClassification: undefined,
      items: [
        { productId: 'p-leg', code: 'L1', name: 'Legacy No Meta', hsnCode: '3001', qty: 1, rate: 100, cost: 70, total: 100 },
        { productId: 'p-leg-0', code: 'L2', name: 'Legacy Zero No Cls', hsnCode: '3002', qty: 1, rate: 50, cost: 30, total: 50, taxPercent: 0, cgstAmount: 0, sgstAmount: 0 }
      ]
    });
    const cancelledBill = makeBill('bill-cancelled', 999, { status: 'Cancelled' });
    const unresRec = buildGstr1ReconciliationRows(mutatedStore, [legacyMissingBill, cancelledBill]);
    // Cancelled bill MUST be filtered out even when caller omits pre-filtering
    expect(unresRec.billRows).toHaveLength(1);
    expect(unresRec.billRows[0].taxStatus).toBe('UNRESOLVED');
    expect(unresRec.billRows[0].taxableValue).toBe(0);
    expect(unresRec.billRows[0].exemptValue).toBe(0);
    expect((unresRec.billRows[0] as unknown as { unresolvedValue?: number }).unresolvedValue).toBe(150);
    // Legacy unresolved items MUST appear in HSN reconciliation under unresolved bucket instead of vanishing or inflating taxable
    const unresHsnTotal = Number(unresRec.hsnRows.reduce((s, h) => s + h.total, 0).toFixed(2));
    expect(unresHsnTotal).toBe(150);
    const unresHsnTaxable = Number(unresRec.hsnRows.reduce((s, h) => s + h.taxable, 0).toFixed(2));
    expect(unresHsnTaxable).toBe(0);

    // CSV + JSON export MUST carry exact same separated HSN + invoice numbers (never hardcoded zeros)
    const exp = buildGstr1ExportData(mutatedStore, [mixedBill], '2026-12-01');
    const hsn1006Rows = exp.csvRows.filter(r => r[0] === 'HSN' && r[1] === '1006');
    expect(hsn1006Rows).toHaveLength(3); // TAXABLE, EXEMPT, NIL_RATED separated even under same HSN '1006'
    expect(exp.jsonPayload.hsn.reduce((s, h) => s + h.txval, 0)).toBe(100);
    expect(exp.jsonPayload.hsn.reduce((s, h) => s + h.expt_amt, 0)).toBe(100);
    expect(exp.jsonPayload.hsn.reduce((s, h) => s + h.nil_amt, 0)).toBe(100);
    expect(exp.jsonPayload.hsn.reduce((s, h) => s + h.zero_amt, 0)).toBe(100);
    expect(exp.jsonPayload.hsn.reduce((s, h) => s + h.ngsup_amt, 0)).toBe(100);
    expect(exp.jsonPayload.hsn.reduce((s, h) => s + h.camt + h.samt, 0)).toBe(18);
    expect(exp.jsonPayload.hsn.reduce((s, h) => s + h.val, 0)).toBe(518);

    // Discount remainder-safe apportionment (3 lines x ₹10 - ₹1 disc = ₹29 exact across lines & HSN) + partial SalesReturn scaling
    const discBill = makeBill('bill-disc-ret', 29, {
      billNo: 'SH1-DISC-RET',
      grossAmount: 30,
      discountAmount: 1,
      netAmount: 29,
      isGstBill: true,
      taxClassification: 'EXEMPT',
      items: [
        { productId: 'p1', code: '1', name: 'A', hsnCode: '4001', qty: 1, rate: 10, cost: 7, total: 10, taxSlabId: 'tax-0', cgstRate: 0, sgstRate: 0, cessRate: 0, cgstAmount: 0, sgstAmount: 0, taxClassification: 'EXEMPT' },
        { productId: 'p2', code: '2', name: 'B', hsnCode: '4002', qty: 1, rate: 10, cost: 7, total: 10, taxSlabId: 'tax-0', cgstRate: 0, sgstRate: 0, cessRate: 0, cgstAmount: 0, sgstAmount: 0, taxClassification: 'EXEMPT' },
        { productId: 'p3', code: '3', name: 'C', hsnCode: '4003', qty: 1, rate: 10, cost: 7, total: 10, taxSlabId: 'tax-0', cgstRate: 0, sgstRate: 0, cessRate: 0, cgstAmount: 0, sgstAmount: 0, taxClassification: 'EXEMPT' }
      ]
    });
    const discNoRet = buildGstr1ReconciliationRows(mutatedStore, [discBill]);
    expect(discNoRet.billRows[0].exemptValue).toBe(29);
    expect(Number(discNoRet.hsnRows.reduce((s, h) => s + h.total, 0).toFixed(2))).toBe(29);
    const discWithRet = buildGstr1ReconciliationRows(mutatedStore, [discBill], [{ billNo: 'SH1-DISC-RET', amount: 10 }]);
    expect(discWithRet.billRows[0].invoiceValue).toBe(19);
    expect(Number(discWithRet.hsnRows.reduce((s, h) => s + h.total, 0).toFixed(2))).toBe(19);

    // Invoices with roundOff & deliveryCharge reconcile: bucketPreTax + tax + otherCharges + roundOff === invoiceValue, and HSN totals match items net total
    const roundBill = makeBill('bill-round-1', 120, {
      billNo: 'SH1-RND-1',
      grossAmount: 100.3,
      deliveryCharge: 20,
      roundOff: -0.3,
      netAmount: 120,
      isGstBill: true,
      taxClassification: 'EXEMPT',
      items: [
        { productId: 'p1', code: '1', name: 'Exempt Item', hsnCode: '5001', qty: 1, rate: 100.3, cost: 80, total: 100.3, taxSlabId: 'tax-0', cgstRate: 0, sgstRate: 0, cessRate: 0, cgstAmount: 0, sgstAmount: 0, taxClassification: 'EXEMPT' }
      ]
    });
    const rRec = buildGstr1ReconciliationRows(mutatedStore, [roundBill]);
    const rb = rRec.billRows[0];
    expect(
      Number((rb.taxableValue + rb.exemptValue + rb.nilRatedValue + rb.zeroRatedValue + rb.nonGstValue + rb.unresolvedValue + rb.cgst + rb.sgst + rb.cess + rb.otherCharges + rb.roundOff).toFixed(2))
    ).toBe(rb.invoiceValue);
    expect(Number(rRec.hsnRows.reduce((s, h) => s + h.total, 0).toFixed(2))).toBe(100.3);
  });
});
