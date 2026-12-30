import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  establishOfflineSessionIdentity,
  OfflineAuthorizationGrant,
  setApiSessionIdentity,
  setApiToken
} from '../apiClient';
import {
  enqueuePendingBill,
  getOutcomeUnknownCount,
  getOutcomeUnknownDeltaOps,
  getPendingOutboxCount,
  getRejectedBills,
  getRejectedOutboxCount,
  initOfflineSyncEngine,
  isAuthRequired,
  reconcileOrRetryDeltaOp,
  retryRejectedBill,
  syncOfflineData
} from '../offlineSync';
import { AdminBill, saveAdminStore, hydrateAdminStoreDefaults } from '../shopStore';
import { DEFAULT_USER_PERMISSIONS } from '../userStore';

function makeBill(id: string, billNo: string, shopId = 'shop-1', netAmount = 140): AdminBill {
  return {
    id,
    billNo,
    shopId,
    shopName: 'Barakah Shop 1',
    date: '2026-12-30',
    time: '10:00 AM',
    customerCode: 'F1',
    customerName: 'Cash',
    cashier: 'SHOP1',
    itemsCount: 1,
    totalQty: 1,
    categorySummary: 'Groceries',
    grossAmount: netAmount,
    discountAmount: 0,
    taxAmount: 0,
    cessAmount: 0,
    pointsRedeemed: 0,
    isGstBill: false,
    costTotal: 100,
    roundOff: 0,
    netAmount,
    paidAmount: netAmount,
    pendingAmount: 0,
    paymentMode: 'CASH',
    status: 'Completed',
    saleType: 'Retail',
    syncStatus: 'pending',
    operationId: `op-${id}`,
    items: [
      {
        productId: 'prod-1',
        code: 'P001',
        name: 'Basmati Rice',
        unit: 'Kg',
        qty: 1,
        rate: netAmount,
        cost: 100,
        total: netAmount
      }
    ]
  };
}

function createMemStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => map.clear()
  };
}

describe('Phase 5 & Phase 6 SQLite Hybrid Desktop Integration', () => {
  let sqlRows: Map<string, any>;
  let receipts: Map<string, any>;
  let cutoverActive: boolean;
  let lastPulledRevision: number;
  let lastAckedRevision: number;
  let catalogSnapshotData: {
    storeRevision: number;
    products: any[];
    customers: any[];
    taxSlabs: any[];
    baseUnits: any[];
    bills: any[];
    checkpoints: any[];
  };
  let mockDb: NonNullable<Window['barakahDb']>;

  beforeEach(() => {
    const ls = createMemStorage();
    const ss = createMemStorage();
    vi.stubGlobal('localStorage', ls);
    vi.stubGlobal('sessionStorage', ss);
    vi.stubGlobal('window', {
      location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:41731' },
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    });
    vi.stubGlobal('navigator', { onLine: true });
    sqlRows = new Map();
    receipts = new Map();
    cutoverActive = false;
    lastPulledRevision = 0;
    lastAckedRevision = 0;
    let seqCounter = 0;

    catalogSnapshotData = {
      storeRevision: 10,
      products: [
        {
          id: 'prod-1',
          code: 'P001',
          name: 'Basmati Rice',
          category: 'Grains',
          unit: 'Kg',
          boxSize: 1,
          purchasePrice: 0,
          mrp: 150,
          rate: 140,
          wholesaleRate: 135,
          branchRate: 130,
          barcode: '8901',
          lowStockThreshold: 2,
          currentStock: 10,
          centralStock: 0,
          shopStocks: { 'shop-1': 10 }
        }
      ],
      customers: [],
      taxSlabs: [],
      baseUnits: [],
      bills: [],
      checkpoints: []
    };

    saveAdminStore(
      hydrateAdminStoreDefaults({
        shops: [
          {
            id: 'shop-1',
            code: 'SH1',
            name: 'Barakah Shop 1',
            location: 'Chennai',
            phone: '9999999999',
            gstin: '',
            cashierUsername: 'SHOP1',
            status: 'Active',
            createdAt: '2026-01-01T00:00:00.000Z'
          }
        ],
        products: catalogSnapshotData.products,
        customers: [],
        taxSlabs: [],
        bills: [],
        categories: [],
        vendors: [],
        purchases: [],
        vendorPayments: [],
        allocations: [],
        shopTransfers: [],
        salesReturns: [],
        customerPayments: [],
        expenses: [],
        denominationLogs: [],
        purchaseReturns: [],
        ownerWhatsapp: ''
      })
    );

    mockDb = {
      getReadiness: vi.fn(async () => ({ sqliteReady: true, sqliteDriver: 'node:sqlite', schemaVersion: 2 })),
      getSyncCheckpoints: vi.fn(async () => [
        {
          deviceId: 'BB-POS-TEST',
          shopId: 'shop-1',
          actorUsername: 'SHOP1',
          lastLocalSeq: seqCounter,
          lastAckedRevision: lastAckedRevision,
          lastPulledRevision,
          lastSyncedAt: null,
          updatedAt: new Date().toISOString()
        }
      ]),
      listOutbox: vi.fn(async (_scope, filters) => {
        const all = Array.from(sqlRows.values()).sort((a, b) => a.localSeq - b.localSeq);
        return all.filter((r) => {
          if (!filters?.includeCommitted && r.status === 'committed') return false;
          if (filters?.status && r.status !== filters.status) return false;
          return true;
        });
      }),
      upsertCatalogSnapshot: vi.fn(async (snap: any) => {
        if (Array.isArray(snap.products) && snap.products.length > 0) {
          catalogSnapshotData.products = snap.products;
        }
        if (typeof snap.storeRevision === 'number') {
          catalogSnapshotData.storeRevision = snap.storeRevision;
        }
        return { ok: true, storeRevision: catalogSnapshotData.storeRevision };
      }),
      recordLocalBill: vi.fn(async (scope, billPayload: any) => {
        seqCounter += 1;
        const row = {
          localSeq: seqCounter,
          operationId: billPayload.operationId,
          opType: 'pos_bill',
          ownerUsername: scope.username,
          ownerLevel: scope.role,
          ownerShopId: scope.shopId || 'shop-1',
          deviceId: scope.deviceId || 'BB-POS-TEST',
          payload: billPayload,
          fingerprint: 'a'.repeat(64),
          contractVersion: '1.0',
          schemaVersion: 2,
          status: 'pending',
          baseRevision: billPayload.baseRevision ?? 10,
          serverRevision: null,
          retryCount: 0,
          lastHttpStatus: null,
          lastError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        sqlRows.set(billPayload.operationId, row);
        return {
          ok: true,
          billId: billPayload.id,
          billNo: billPayload.billNo,
          shopId: scope.shopId || 'shop-1',
          operationId: billPayload.operationId,
          localSeq: seqCounter,
          deviceId: row.deviceId,
          fingerprint: row.fingerprint,
          syncStatus: 'local_pending',
          outboxStatus: 'pending',
          netAmount: Number(billPayload.netAmount || 0),
          roundOff: Number(billPayload.roundOff || 0),
          baseRevision: 10
        };
      }),
      planBrowserMigration: vi.fn(async () => ({ ok: true })),
      executeBrowserMigration: vi.fn(async () => {
        cutoverActive = true;
        return { ok: true, cutoverActive: true, migratedOperationIds: [] };
      }),
      getBrowserMigrationCutoverStatus: vi.fn(async () => ({
        cutoverActive,
        activeSyncEngine: cutoverActive ? ('sqlite' as const) : ('legacy' as const),
        migratedOperationIds: [],
        migratedCount: 0,
        legacyReplayBlocked: cutoverActive,
        clearBrowserOutboxAllowed: false as const
      })),
      isLegacyOperationMigrated: vi.fn(async (operationId: string) => ({
        operationId,
        migrated: cutoverActive,
        legacyReplayAllowed: !cutoverActive
      })),
      getCatalogSnapshot: vi.fn(async () => catalogSnapshotData),
      enqueueDeltaOp: vi.fn(async (scope, opSpec) => {
        seqCounter += 1;
        const row = {
          localSeq: seqCounter,
          operationId: opSpec.operationId || `op-${seqCounter}`,
          opType: opSpec.opType,
          ownerUsername: scope.username,
          ownerLevel: scope.role,
          ownerShopId: scope.shopId || 'shop-1',
          deviceId: scope.deviceId || 'BB-POS-TEST',
          payload: opSpec.payload,
          fingerprint: 'b'.repeat(64),
          contractVersion: '1.0',
          schemaVersion: 2,
          status: 'pending',
          baseRevision: 10,
          serverRevision: null,
          retryCount: 0,
          lastHttpStatus: null,
          lastError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        sqlRows.set(row.operationId, row);
        return { ok: true, idempotent: false, entry: row };
      }),
      transitionOutboxStatus: vi.fn(async (_scope, operationId, nextStatus, meta = {}) => {
        const row = sqlRows.get(operationId);
        if (!row) throw new Error(`Missing row ${operationId}`);
        row.status = nextStatus;
        if (meta.lastError !== undefined) row.lastError = meta.lastError;
        if (meta.lastHttpStatus !== undefined) row.lastHttpStatus = meta.lastHttpStatus;
        row.updatedAt = new Date().toISOString();
        return row;
      }),
      recordServerReceipt: vi.fn(async (_scope, receipt: any) => {
        const row = sqlRows.get(receipt.operationId);
        if (row) {
          row.status = 'committed';
          row.lastError = null;
          row.serverRevision = receipt.storeRevision ?? 11;
        }
        receipts.set(receipt.operationId, receipt);
        lastAckedRevision = Math.max(lastAckedRevision, Number(receipt.storeRevision || 11));
        return {
          ok: true,
          operationId: receipt.operationId,
          serverRevision: Number(receipt.storeRevision || 11),
          committedAt: new Date().toISOString()
        };
      }),
      updateSyncCheckpoint: vi.fn(async (_scope, cp: any) => {
        if (typeof cp.lastPulledRevision === 'number') {
          lastPulledRevision = Math.max(lastPulledRevision, cp.lastPulledRevision);
        }
        return cp;
      }),
      getOutboxCounts: vi.fn(async () => {
        let pendingCount = 0;
        let syncingCount = 0;
        let rejectedCount = 0;
        let outcomeUnknownCount = 0;
        let committedCount = 0;
        for (const r of sqlRows.values()) {
          if (r.status === 'pending') pendingCount += 1;
          else if (r.status === 'syncing') syncingCount += 1;
          else if (r.status === 'rejected') rejectedCount += 1;
          else if (r.status === 'outcome_unknown') outcomeUnknownCount += 1;
          else if (r.status === 'committed') committedCount += 1;
        }
        return { pendingCount, syncingCount, rejectedCount, outcomeUnknownCount, committedCount };
      }),
      applyPullChanges: vi.fn(async (_scope, pull: any) => {
        lastPulledRevision = Math.max(lastPulledRevision, Number(pull.storeRevision || 0));
        if (Array.isArray(pull.changes?.products)) {
          catalogSnapshotData.products = pull.changes.products;
        }
        return { ok: true, storeRevision: lastPulledRevision, skippedPendingStockPairs: [] };
      })
    };

    window.barakahDb = mockDb;
    setApiToken('tok-shop1');
    setApiSessionIdentity({
      username: 'SHOP1',
      role: 'User',
      shopId: 'shop-1',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      grantExpiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
      canViewFinancialCosts: false,
      authMode: 'api',
      permissions: { ...DEFAULT_USER_PERMISSIONS }
    });
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: { barakahDb?: unknown } }).window?.barakahDb;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('commits offline bills into SQLite, transitions timeout to outcome_unknown, and recovers via reconcile_operations without double-posting', async () => {
    const queued = await enqueuePendingBill(makeBill('bill-hybrid-1', 'SH1-HYB-1'));
    expect(queued).toBe(true);
    expect(getPendingOutboxCount()).toBe(1);
    expect(sqlRows.get('op-bill-hybrid-1')?.status).toBe('pending');

    // First sync drops connection mid-push -> must transition to outcome_unknown (Verify Sync)
    const calls1: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls1.push(String(url));
      if (String(url).includes('action=me')) {
        return new Response(JSON.stringify({ ok: true, user: { username: 'SHOP1', role: 'User', shopId: 'shop-1' }, permissions: DEFAULT_USER_PERMISSIONS }), { status: 200 });
      }
      if (String(url).includes('action=push_operations')) {
        return new Response('Gateway Timeout', { status: 504 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const firstSync = await syncOfflineData();
    expect(firstSync.synced).toBe(0);
    expect(getOutcomeUnknownCount()).toBe(1);
    expect(getOutcomeUnknownDeltaOps().length).toBe(1);
    expect(sqlRows.get('op-bill-hybrid-1')?.status).toBe('outcome_unknown');

    // Reconnect: must query reconcile_operations FIRST and mark committed without re-posting push_operations
    const calls2: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls2.push(String(url));
      if (String(url).includes('action=reconcile_operations')) {
        return new Response(
          JSON.stringify({
            storeRevision: 11,
            serverTime: '2026-12-30T06:00:00Z',
            receipts: {
              'op-bill-hybrid-1': {
                found: true,
                operationId: 'op-bill-hybrid-1',
                operationType: 'pos_bill',
                entityId: 'bill-hybrid-1',
                storeRevision: 11,
                committedAt: '2026-12-30T05:59:00Z',
                result: { billNo: 'SH1-HYB-1', storeRevision: 11 }
              }
            }
          }),
          { status: 200 }
        );
      }
      if (String(url).includes('action=pull_changes')) {
        return new Response(
          JSON.stringify({
            fromRevision: 0,
            storeRevision: 11,
            minAvailableRevision: 1,
            resetRequired: false,
            changedEntities: [],
            changes: {},
            serverTime: '2026-12-30T06:00:00Z'
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const secondSync = await syncOfflineData();
    expect(secondSync.synced).toBe(1);
    expect(calls2.some((u) => u.includes('action=reconcile_operations'))).toBe(true);
    expect(calls2.some((u) => u.includes('action=push_operations'))).toBe(false);
    expect(sqlRows.get('op-bill-hybrid-1')?.status).toBe('committed');
    expect(receipts.has('op-bill-hybrid-1')).toBe(true);
  });

  it('surfaces HTTP 409 conflicts into RejectedSyncDialog without silent loss and supports explicit retry & valid offline grant status', async () => {
    await enqueuePendingBill(makeBill('bill-conflict-1', 'SH1-CON-1'));
    expect(getPendingOutboxCount()).toBe(1);

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('action=push_operations')) {
        return new Response(
          JSON.stringify({
            storeRevision: 12,
            serverTime: '2026-12-30T06:05:00Z',
            results: [
              {
                operationId: 'op-bill-conflict-1',
                localSeq: 1,
                opType: 'pos_bill',
                status: 'conflict',
                httpStatus: 409,
                errorCode: 'CONFLICT',
                error: 'Insufficient server stock for P001 in shop-1'
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (String(url).includes('action=pull_changes')) {
        return new Response(
          JSON.stringify({
            fromRevision: 0,
            storeRevision: 12,
            minAvailableRevision: 1,
            resetRequired: false,
            changedEntities: ['products'],
            changes: { products: catalogSnapshotData.products },
            serverTime: '2026-12-30T06:05:00Z'
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const res1 = await syncOfflineData();
    expect(res1.synced).toBe(0);
    expect(getRejectedOutboxCount()).toBe(1);
    const rejected = getRejectedBills();
    expect(rejected.length).toBe(1);
    expect(rejected[0].operationId).toBe('op-bill-conflict-1');
    expect(rejected[0].error).toContain('Insufficient server stock');

    // Explicit authorized retry moves rejected -> pending without clearing outbox
    const retried = await retryRejectedBill('op-bill-conflict-1');
    expect(retried).toBe(true);
    expect(sqlRows.get('op-bill-conflict-1')?.status).toBe('pending');
    expect(getRejectedOutboxCount()).toBe(0);
    expect(getPendingOutboxCount()).toBe(1);

    // Valid offline grant when navigator.onLine=false keeps isAuthRequired() false (shows Offline instead of Auth Required)
    setApiToken(null);
    const grant: OfflineAuthorizationGrant = {
      v: 2,
      grantId: 'grant-off-ok',
      username: 'SHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: { ...DEFAULT_USER_PERMISSIONS },
      canViewFinancialCosts: false,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString()
    };
    establishOfflineSessionIdentity(grant);
    const nav = globalThis.navigator as { onLine?: boolean };
    vi.stubGlobal('navigator', { ...nav, onLine: false });
    expect(isAuthRequired()).toBe(false);
    void initOfflineSyncEngine;
    void reconcileOrRetryDeltaOp;
  });
});

