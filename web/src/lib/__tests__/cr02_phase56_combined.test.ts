import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApiSessionIdentity, setApiToken } from '../apiClient';
import {
  awaitPendingBillEnqueue,
  dispatchShopTransferTicket,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  saveAdminStore,
  upsertCustomerInStore
} from '../shopStore';
import { getPendingOutboxCount } from '../offlineSync';
import { DEFAULT_USER_PERMISSIONS } from '../userStore';
import { Invoice } from '../../types';

function createMemStorage() {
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

describe('CR-02 + Phase 5/6 Combined SQLite Bridge Integration', () => {
  let sqlRows: Map<string, any>;
  let shouldFailLocalBill: boolean;

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemStorage());
    vi.stubGlobal('sessionStorage', createMemStorage());
    vi.stubGlobal('window', {
      location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:41731' },
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    });
    vi.stubGlobal('navigator', { onLine: false });

    sqlRows = new Map();
    shouldFailLocalBill = false;
    let seq = 0;

    const baseStore = hydrateAdminStoreDefaults({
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
        },
        {
          id: 'shop-2',
          code: 'SH2',
          name: 'Barakah Shop 2',
          location: 'Madurai',
          phone: '8888888888',
          gstin: '',
          cashierUsername: 'SHOP2',
          status: 'Active',
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      products: [
        {
          id: 'p-soap',
          code: '101',
          name: 'ARASAN SOAP / அரசன் சோப்',
          tamilName: 'அரசன் சோப்',
          category: 'Soaps',
          unit: 'Nos',
          boxSize: 20,
          purchasePrice: 30,
          mrp: 50,
          rate: 45,
          wholesaleRate: 40,
          branchRate: 42,
          extraRates: [],
          variants: [
            {
              id: 'v-box-20',
              code: '101-B',
              label: 'ARASAN SOAP BOX / அரசன் சோப் பாக்ஸ்',
              tamilLabel: 'அரசன் சோப் பாக்ஸ்',
              unit: 'Box',
              factorToBase: 20,
              mrp: 1000,
              rate: 880,
              wholesaleRate: 820,
              branchRate: 840
            }
          ],
          currentStock: 120,
          lowStockThreshold: 10,
          centralStock: 0,
          shopStocks: { 'shop-1': 100, 'shop-2': 20 },
          barcode: '8901010000101',
          taxSlabId: 'TAX-5',
          lastSoldDaysAgo: 0
        }
      ],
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
    });
    saveAdminStore(baseStore);

    window.barakahDb = {
      getReadiness: vi.fn(async () => ({ sqliteReady: true, sqliteDriver: 'node:sqlite', schemaVersion: 2 })),
      getSyncCheckpoints: vi.fn(async () => []),
      listOutbox: vi.fn(async (_scope, filters) =>
        Array.from(sqlRows.values()).filter((r) => !filters?.status || r.status === filters.status)
      ),
      upsertCatalogSnapshot: vi.fn(async () => ({ ok: true, storeRevision: 1 })),
      getCatalogSnapshot: vi.fn(async () => ({
        storeRevision: 1,
        products: baseStore.products,
        customers: [],
        taxSlabs: [],
        baseUnits: [],
        bills: [],
        checkpoints: []
      })),
      planBrowserMigration: vi.fn(async () => ({ ok: true })),
      executeBrowserMigration: vi.fn(async () => ({ ok: true, cutoverActive: true, migratedOperationIds: [] })),
      getBrowserMigrationCutoverStatus: vi.fn(async () => ({
        cutoverActive: true,
        activeSyncEngine: 'sqlite' as const,
        migratedOperationIds: [],
        migratedCount: 0,
        legacyReplayBlocked: true,
        clearBrowserOutboxAllowed: false as const
      })),
      isLegacyOperationMigrated: vi.fn(async (operationId: string) => ({
        operationId,
        migrated: true,
        legacyReplayAllowed: false
      })),
      recordLocalBill: vi.fn(async (scope, billPayload: any) => {
        if (shouldFailLocalBill) {
          throw new Error('Simulated SQLite commit failure');
        }
        seq += 1;
        sqlRows.set(billPayload.operationId, {
          localSeq: seq,
          operationId: billPayload.operationId,
          opType: 'pos_bill',
          ownerUsername: scope.username,
          ownerLevel: scope.role,
          ownerShopId: scope.shopId || 'shop-1',
          deviceId: scope.deviceId || 'BB-POS-CR02',
          payload: billPayload,
          fingerprint: 'c'.repeat(64),
          contractVersion: '1.0',
          schemaVersion: 2,
          status: 'pending',
          baseRevision: 1,
          serverRevision: null,
          retryCount: 0,
          lastHttpStatus: null,
          lastError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
        return {
          ok: true,
          billId: String(billPayload.id),
          billNo: String(billPayload.billNo),
          shopId: scope.shopId || 'shop-1',
          operationId: String(billPayload.operationId),
          localSeq: seq,
          deviceId: 'BB-POS-CR02',
          fingerprint: 'c'.repeat(64),
          syncStatus: 'local_pending',
          outboxStatus: 'pending',
          netAmount: Number(billPayload.netAmount || 0),
          roundOff: 0,
          baseRevision: 1
        };
      }),
      enqueueDeltaOp: vi.fn(async (scope, opSpec) => {
        seq += 1;
        const row = {
          localSeq: seq,
          operationId: opSpec.operationId || `op-${seq}`,
          opType: opSpec.opType,
          ownerUsername: scope.username,
          ownerLevel: scope.role,
          ownerShopId: scope.shopId || 'shop-1',
          deviceId: scope.deviceId || 'BB-POS-CR02',
          payload: opSpec.payload,
          fingerprint: 'd'.repeat(64),
          contractVersion: '1.0',
          schemaVersion: 2,
          status: 'pending',
          baseRevision: 1,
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
      transitionOutboxStatus: vi.fn(async (_s, opId, status) => {
        const row = sqlRows.get(opId);
        if (row) row.status = status;
        return row;
      }),
      recordServerReceipt: vi.fn(async (_s, receipt: any) => ({
        ok: true,
        operationId: String(receipt?.operationId || ''),
        serverRevision: Number(receipt?.storeRevision || 1),
        committedAt: new Date().toISOString()
      })),
      updateSyncCheckpoint: vi.fn(async (_s, cp) => cp),
      getOutboxCounts: vi.fn(async () => ({
        pendingCount: Array.from(sqlRows.values()).filter((r) => r.status === 'pending').length,
        syncingCount: 0,
        rejectedCount: 0,
        outcomeUnknownCount: 0,
        committedCount: 0
      })),
      applyPullChanges: vi.fn(async () => ({ ok: true, storeRevision: 1, skippedPendingStockPairs: [] }))
    };

    setApiToken('tok-sh1');
    setApiSessionIdentity({
      username: 'SHOP1',
      role: 'User',
      shopId: 'shop-1',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      grantExpiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
      canViewFinancialCosts: false,
      authMode: 'api',
      permissions: { ...DEFAULT_USER_PERMISSIONS, addCustomer: true }
    });
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: { barakahDb?: unknown } }).window?.barakahDb;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('commits CR-02 split/verbatim POS invoice into SQLite and surfaces rollback signal when SQLite commit fails', async () => {
    const inv: Invoice = {
      id: 'inv-cr02-p56-1',
      invoiceNo: 'SH1-261230-SI1',
      date: '30/12/2026',
      time: '10:15 AM',
      customer: { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 },
      rateType: '1 RRate (Retail)',
      items: [
        {
          serialNo: 1,
          product: {
            id: 'p-soap',
            baseProductId: 'p-soap',
            code: '101',
            name: 'ARASAN SOAP / அரசன் சோப்',
            tamilName: 'அரசன் சோப்',
            unit: 'Nos',
            isDecimal: false,
            isWeighingMachine: false,
            taxSlabId: 'TAX-5',
            barcode: '8901010000101',
            currentStock: 100,
            mrp: 50,
            rate: 45,
            wholesaleRate: 40,
            branchRate: 42
          },
          quantity: 2,
          unit: 'Nos',
          factorToBase: 1,
          baseQtyDeducted: 2,
          rate: 45,
          hqBaseRate: 42,
          lineValue: 90,
          mrp: 50,
          taxSlabId: 'TAX-5',
          taxPercent: 5,
          cgstRate: 2.5,
          sgstRate: 2.5,
          taxClassification: 'TAXABLE',
          taxAmount: 4.28,
          cgstAmount: 2.14,
          sgstAmount: 2.14,
          cessAmount: 0,
          additionalCess: 0
        }
      ],
      itemsCount: 1,
      grossAmount: 90,
      pointsRedeemed: 0,
      taxAmount: 4.28,
      cessAmount: 0,
      additionalCess: 0,
      discountAmount: 0,
      deliveryCharge: 0,
      miscAmount: 0,
      isGstBill: true,
      taxClassification: 'TAXABLE',
      roundOff: 0,
      netAmount: 90,
      payment: {
        mode: 'SPLIT',
        amount: 90,
        paidAmount: 90,
        changeAmount: 0,
        upiSlot: 'UPI_1',
        upiLabel: 'GPay / UPI',
        split: { cashAmount: 40, upiAmount: 50, upiSlot: 'UPI_1', upiLabel: 'GPay / UPI', cardAmount: 0, creditAmount: 0 }
      },
      isEstimate: false,
      createdAt: '2026-12-30T10:15:00.000Z'
    };

    const saved = recordPosInvoiceToAdminStore(inv, 'SHOP1', 'shop-1');
    const ok = await awaitPendingBillEnqueue();
    expect(ok).toBe(true);
    expect(saved.operationId).toBeTruthy();
    const outboxBill = sqlRows.get(saved.operationId!);
    expect(outboxBill?.opType).toBe('pos_bill');
    expect(outboxBill?.payload?.paymentBreakdown).toEqual({
      cashAmount: 40,
      upiAmount: 50,
      upiSlot: 'UPI_1',
      upiLabel: 'GPay / UPI',
      cardAmount: 0,
      creditAmount: 0
    });

    // Simulate SQLite failure -> awaitPendingBillEnqueue must resolve false so PosBillingScreen rolls back cleanly
    const preFailSnap = loadAdminStore();
    shouldFailLocalBill = true;
    recordPosInvoiceToAdminStore({ ...inv, id: 'inv-cr02-p56-fail', invoiceNo: 'SH1-261230-SI2' }, 'SHOP1', 'shop-1');
    const failOk = await awaitPendingBillEnqueue();
    expect(failOk).toBe(false);
    saveAdminStore(preFailSnap);
    expect(loadAdminStore().products.find((p) => p.id === 'p-soap')?.shopStocks['shop-1']).toBe(98);
  });

  it('queues CR-02-08 paid shop transfer and CR-02-05 customer creation via SQLite enqueueDeltaOp', async () => {
    const tr = dispatchShopTransferTicket({
      fromShopId: 'shop-1',
      toShopId: 'shop-2',
      items: [{ productId: 'p-soap', variantId: 'v-box-20', selectedUnit: 'Box', qty: 1, factorToBase: 20, unitRate: 880 }],
      settlementStatus: 'Paid',
      settlementMode: 'UPI',
      reason: 'Combined integration test'
    });
    expect(tr.ok).toBe(true);

    upsertCustomerInStore({
      code: 'CR02P56',
      name: 'Combined Test Customer',
      phone1: '+91 98409-55555',
      balance: 0,
      points: 0,
      customerType: 'Retail',
      creditLimit: 0,
      totalOrders: 0,
      totalSpent: 0
    });

    await new Promise((r) => setTimeout(r, 20));
    const entries = Array.from(sqlRows.values());
    const trEntry = entries.find((e) => e.opType === 'shop_transfer');
    const custEntry = entries.find((e) => e.opType === 'upsert_customer');
    expect(trEntry?.payload?.transfer?.creditStatus).toBe('Settled');
    expect(trEntry?.payload?.transfer?.paidAmount).toBe(880);
    expect(trEntry?.payload?.transfer?.items?.[0]?.displayUnit).toBe('Box');
    expect(custEntry?.payload?.customer?.code).toBe('CR02P56');
    expect(getPendingOutboxCount()).toBe(2);
  });
});
