import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClassicReportsSuite } from '../../components/ClassicReportsSuite';
import {
  cacheOfflineCredential,
  setApiSessionIdentity,
  setApiToken,
  verifyOfflineCredential
} from '../apiClient';
import {
  enqueueAdminDeltaOp,
  enqueueAdminStoreSync,
  enqueueBillForSync,
  getRejectedBills,
  hasPendingAdminSync,
  readOutboxSafe,
  reconcileOrRetryDeltaOp,
  retryQueuedDeltaOp,
  retryRejectedBill,
  syncOfflineData
} from '../offlineSync';
import { AdminBill, loadAdminStore, saveAdminStore } from '../shopStore';
import { DEFAULT_USER_PERMISSIONS, savePermissionsForUser, UserPermissions } from '../userStore';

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

function createMemoryWebLocks() {
  const queues = new Map<string, Promise<void>>();
  const held = new Set<string>();
  return {
    held,
    request<T>(
      name: string,
      optsOrCb: { mode?: string; ifAvailable?: boolean } | ((lock: unknown) => Promise<T> | T),
      maybeCb?: (lock: unknown) => Promise<T> | T
    ): Promise<T> {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
      const opts = typeof optsOrCb === 'function' ? {} : optsOrCb;
      if (opts.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      queues.set(name, gate);
      return prev.then(async () => {
        held.add(name);
        try {
          return await cb({ name });
        } finally {
          held.delete(name);
          release();
        }
      });
    }
  };
}

function makeBill(id: string, billNo: string, shopId: string, cashier: string): AdminBill {
  return {
    id,
    billNo,
    shopId,
    shopName: shopId === 'shop-1' ? 'Store 1' : 'Store 2',
    date: '2026-12-27',
    time: '10:00:00 AM',
    customerCode: 'F1',
    customerName: 'CASH',
    cashier,
    itemsCount: 1,
    totalQty: 1,
    categorySummary: 'Groceries',
    grossAmount: 100,
    discountAmount: 0,
    costTotal: 75,
    netAmount: 100,
    paidAmount: 100,
    pendingAmount: 0,
    paymentMode: 'CASH',
    status: 'Completed',
    saleType: 'Retail',
    syncStatus: 'pending',
    items: [
      {
        productId: 'prod-1',
        code: '101',
        name: 'Rice',
        qty: 1,
        rate: 100,
        cost: 75,
        total: 100
      }
    ]
  };
}

describe('Phase 3 Frontend Security, Offline Ownership & UI Guards', () => {
  beforeEach(() => {
    const localMem = createMemoryStorage();
    const sessMem = createMemoryStorage();
    vi.stubGlobal('localStorage', localMem);
    vi.stubGlobal('sessionStorage', sessMem);
    vi.stubGlobal('navigator', { onLine: true, locks: createMemoryWebLocks() });
    const MockCustomEvent = class CustomEvent<T = unknown> {
      type: string;
      detail?: T;
      constructor(type: string, init?: { detail?: T }) {
        this.type = type;
        this.detail = init?.detail;
      }
    };
    vi.stubGlobal('CustomEvent', MockCustomEvent);
    vi.stubGlobal('window', {
      localStorage: localMem,
      sessionStorage: sessMem,
      location: { hostname: '127.0.0.1' },
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      CustomEvent: MockCustomEvent
    });
    saveAdminStore(loadAdminStore());
  });

  afterEach(() => {
    setApiToken(null);
    setApiSessionIdentity(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('caches offline credentials with random per-user salt (no plaintext) and verifies accurately', async () => {
    await cacheOfflineCredential('QASHOP1', 'SecretPass!42', { username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
    const raw = localStorage.getItem('barakah_offline_creds_v1') || '';
    expect(raw).not.toContain('SecretPass!42');
    const parsed = JSON.parse(raw);
    expect(typeof parsed.QASHOP1.salt).toBe('string');
    expect(parsed.QASHOP1.salt.length).toBeGreaterThanOrEqual(16);

    const okRes = await verifyOfflineCredential('qashop1', 'SecretPass!42');
    expect(okRes).not.toBeNull();
    expect(okRes?.role).toBe('User');
    expect(okRes?.shopId).toBe('shop-1');

    const badRes = await verifyOfflineCredential('QASHOP1', 'WrongPass');
    expect(badRes).toBeNull();
  });

  it('enforces offline bill queue ownership so SHOP2 never uploads or retries SHOP1 queued/rejected bills', async () => {
    // 1. Enqueue bill while logged in as QASHOP1 (shop-1)
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    await enqueueBillForSync(makeBill('bill-sh1-owned', 'SH1-OWN-1', 'shop-1', 'QASHOP1'));
    const qAfterEnqueue = readOutboxSafe().outbox.bills as Array<AdminBill & { ownerUsername?: string; ownerShopId?: string }>;
    expect(qAfterEnqueue.length).toBe(1);
    expect(qAfterEnqueue[0].ownerUsername).toBe('QASHOP1');
    expect(qAfterEnqueue[0].ownerShopId).toBe('shop-1');

    // 2. Switch active session to QASHOP2 (shop-2) and also mark pendingAdminStore
    setApiToken('tok-sh2');
    setApiSessionIdentity({ username: 'QASHOP2', role: 'User', shopId: 'shop-2', canViewFinancialCosts: false });
    await enqueueAdminStoreSync(1, loadAdminStore());
    expect(hasPendingAdminSync()).toBe(true);

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true, syncedBillIds: [], storeRevision: 2 }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);

    await syncOfflineData();
    const postUrls = fetchMock.mock.calls
      .filter((c: [RequestInfo | URL, RequestInit?]) => String(c[1]?.method || 'GET').toUpperCase() === 'POST')
      .map((c: [RequestInfo | URL, RequestInit?]) => String(c[0]));
    // Non-Admin QASHOP2 must NOT push pendingAdminStore POST or QASHOP1's bill POST!
    expect(postUrls.some(u => u.includes('/store.php'))).toBe(false);
    expect(postUrls.some(u => u.includes('/sync.php'))).toBe(false);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);

    // 3. Switch back to QASHOP1, simulate 422 rejection -> rejectedBills entry carries QASHOP1 ownership
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/sync.php')) {
        return new Response(JSON.stringify({ ok: false, error: 'Rate below floor' }), { status: 422 });
      }
      return new Response(JSON.stringify({ ok: true, storeRevision: 2 }), { status: 200 });
    }));
    await syncOfflineData();
    expect(getRejectedBills().length).toBe(1);

    // QASHOP2 cannot retry QASHOP1's rejected bill
    setApiToken('tok-sh2');
    setApiSessionIdentity({ username: 'QASHOP2', role: 'User', shopId: 'shop-2', canViewFinancialCosts: false });
    expect(await retryRejectedBill('bill-sh1-owned')).toBe(false);
    expect(getRejectedBills().length).toBe(1);
    expect(readOutboxSafe().outbox.bills.length).toBe(0);

    // Original owner QASHOP1 CAN retry their own rejected bill (re-queued while keeping immutable rejection evidence until ACK)
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    expect(await retryRejectedBill('bill-sh1-owned')).toBe(true);
    expect(getRejectedBills().length).toBe(1);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);
  });

  it('rejects cross-shop retryQueuedDeltaOp while preserving pre-check attempts >= 1 for original owner', async () => {
    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'QAADMIN', role: 'Administrator', canViewFinancialCosts: true });
    const enq = await enqueueAdminDeltaOp(
      'purchase_inward',
      { purchase: { id: 'p-1' } },
      { operationId: 'op-own-test-1', status: 'outcome_unknown' }
    );
    expect(enq.ok).toBe(true);

    // Switch to QASHOP1 -> cannot retry QAADMIN queued op!
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    expect(await retryQueuedDeltaOp('op-own-test-1')).toBe(false);

    // Switch back to QAADMIN -> retryQueuedDeltaOp succeeds and keeps attempts >= 1 for safe receipt pre-check
    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'QAADMIN', role: 'Administrator', canViewFinancialCosts: true });
    expect(await retryQueuedDeltaOp('op-own-test-1')).toBe(true);
    const updatedOp = (readOutboxSafe().outbox.deltaOps || []).find(o => o.operationId === 'op-own-test-1');
    expect(updatedOp?.status).toBe('pending');
    expect(updatedOp?.attempts ?? 0).toBeGreaterThanOrEqual(1);

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('action=operation_receipt')) {
        return new Response(JSON.stringify({ ok: true, found: true, result: { purchase: { id: 'p-1' }, storeRevision: 5 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const rec = await reconcileOrRetryDeltaOp('op-own-test-1');
    expect(rec.ok).toBe(true);
    expect(rec.recoveredFromReceipt).toBe(true);
  });

  it('renders ACCESS RESTRICTED without React hook errors when user has zero report permissions', () => {
    setApiSessionIdentity({ username: 'QASTAFF', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    const zeroPerms = Object.fromEntries(
      Object.keys(DEFAULT_USER_PERMISSIONS).map(k => [k, false])
    ) as unknown as UserPermissions;
    savePermissionsForUser('QASTAFF', zeroPerms);

    const html = renderToStaticMarkup(
      React.createElement(ClassicReportsSuite, {
        reportType: 'sales_brief',
        onClose: () => {},
        isEnglish: true,
        currentUser: { username: 'QASTAFF', role: 'User' }
      })
    );
    expect(html).toContain('REPORTS — ACCESS RESTRICTED');
    expect(html).not.toContain('SALES BRIEF');
  });
});
