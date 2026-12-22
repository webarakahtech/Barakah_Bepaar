import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GridNumericInput } from '../../components/GridCellInput';
import { setApiSessionIdentity, setApiToken } from '../apiClient';
import { scrollActiveRowIntoView } from '../keyboardNav';
import {
  clearPendingAdminSync,
  enqueueAdminDeltaOp,
  enqueueBillForSync,
  getPendingOutboxCount,
  syncOfflineData
} from '../offlineSync';
import { AdminBill, hydrateAdminStoreDefaults, loadAdminStore, saveAdminStore } from '../shopStore';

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

function makeBill(id: string, billNo: string, netAmount = 250): AdminBill {
  return {
    id,
    billNo,
    shopId: 'shop-1',
    shopName: 'Barakah Main Store',
    date: '2026-12-18',
    time: '10:15:00 AM',
    customerCode: 'F1',
    customerName: 'CASH',
    cashier: 'SHOP1',
    itemsCount: 1,
    totalQty: 1,
    categorySummary: 'Personal Care',
    grossAmount: netAmount,
    discountAmount: 0,
    costTotal: 180,
    netAmount,
    paidAmount: netAmount,
    pendingAmount: 0,
    paymentMode: 'CASH',
    status: 'Completed',
    saleType: 'Retail',
    syncStatus: 'pending',
    items: [
      {
        productId: 'p-soap',
        code: '612-S1',
        name: 'SOAP BOX',
        qty: 1,
        rate: netAmount,
        cost: 180,
        total: netAmount,
        variantId: 'sm-box',
        baseQtyDeducted: 24,
        unit: 'Box'
      }
    ]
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

describe('Offline Outbox Replay, Concurrency & Grid Controls Suite', () => {
  beforeEach(async () => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('sessionStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), location: { hostname: 'localhost' } });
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
    await clearPendingAdminSync();
    setApiToken('tok-test-v1194');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('replays offline deltaOps (with preserveShopStocks) before queued bills and marks valid bills synced', async () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const b1 = makeBill('b-off-1', 'SH1-261218-SI1', 560);
    const b2 = makeBill('b-off-2', 'SH1-261218-SI2', 580);
    saveAdminStore({ ...store, bills: [b2, b1, ...store.bills] });

    await enqueueAdminDeltaOp('upsert_product', {
      product: { id: 'p-soap', code: '612', name: 'SOAP MASTER' },
      preserveShopStocks: true
    });
    await enqueueBillForSync(b1);
    await enqueueBillForSync(b2);
    expect(getPendingOutboxCount()).toBe(3);

    const callOrder: string[] = [];
    const fetchMock = vi.fn(async (input: string) => {
      callOrder.push(input);
      if (input.includes('delta.php?action=upsert_product')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, action: 'upsert_product' })
        };
      }
      if (input.includes('sync.php') && !input.includes('catalog')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, syncedBillIds: ['b-off-1', 'b-off-2'], serverTime: '2026-12-18T00:40:00Z' })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, serverTime: '2026-12-18T00:40:00Z', catalog: { ...store, bills: [b2, b1] } })
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await syncOfflineData();
    expect(result.synced).toBe(3);
    expect(result.remaining).toBe(0);
    expect(callOrder[0]).toContain('upsert_product');
    expect(callOrder[1]).toContain('/api/sync.php');

    const refreshed = loadAdminStore();
    expect(refreshed.bills.find(b => b.id === 'b-off-1')?.syncStatus).toBe('synced');
    expect(refreshed.bills.find(b => b.id === 'b-off-2')?.syncStatus).toBe('synced');
  });

  it('isolates a single 422 rejected bill on batch sync without blocking healthy offline bills', async () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const badBill = makeBill('b-bad-422', 'SH1-261218-SI9', 10);
    const goodBill = makeBill('b-good-200', 'SH1-261218-SI10', 560);
    saveAdminStore({ ...store, bills: [goodBill, badBill] });

    await enqueueBillForSync(badBill);
    await enqueueBillForSync(goodBill);

    const fetchMock = vi.fn(async (input: string, init?: { body?: string }) => {
      if (input.includes('/api/sync.php') && init?.body) {
        const parsed = JSON.parse(init.body);
        if (parsed.bills.length === 2) {
          return {
            ok: false,
            status: 422,
            text: async () => JSON.stringify({ ok: false, error: 'Rate below floor' })
          };
        }
        if (parsed.bills[0]?.id === 'b-bad-422') {
          return {
            ok: false,
            status: 422,
            text: async () => JSON.stringify({ ok: false, error: 'Rate below floor' })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, syncedBillIds: [parsed.bills[0].id], serverTime: '2026-12-18T00:41:00Z' })
        };
      }
      return {
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ ok: false, error: 'skip pull' })
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await syncOfflineData();
    expect(res.synced).toBe(1);
    expect(getPendingOutboxCount()).toBe(0);
    expect(loadAdminStore().bills.find(b => b.id === 'b-good-200')?.syncStatus).toBe('synced');
  });

  it('preserves pending deltaOps cleanly when backend returns 401 session expired', async () => {
    await enqueueAdminDeltaOp('allocate_stock', { productId: 'p-1', toShopId: 'shop-1', qty: 10 });
    expect(getPendingOutboxCount()).toBe(1);
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ ok: false, error: 'Unauthorized' })
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await syncOfflineData();
    const rawOutbox = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
    expect(res).toEqual({ synced: 0, remaining: 1 });
    expect(rawOutbox.deltaOps).toHaveLength(1);
    expect(rawOutbox.deltaOps[0].action).toBe('allocate_stock');
  });

  it('scrolls sticky-header autocomplete/table containers downward and upward accurately for ArrowUp/ArrowDown', () => {
    const mockRow = {
      getBoundingClientRect: () => ({ top: 260, bottom: 295, left: 0, right: 200, width: 200, height: 35 })
    };
    const mockHeader = {
      getBoundingClientRect: () => ({ top: 100, bottom: 130, left: 0, right: 200, width: 200, height: 30 })
    };
    const mockContainer = {
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 100, bottom: 250, left: 0, right: 200, width: 200, height: 150 }),
      querySelector: (sel: string) => {
        if (sel.includes('data-nav-active')) return mockRow;
        if (sel === 'thead th') return {};
        if (sel === 'thead') return mockHeader;
        return null;
      }
    } as unknown as HTMLElement;

    vi.stubGlobal('getComputedStyle', () => ({ position: 'sticky' }));
    scrollActiveRowIntoView(mockContainer, '[data-nav-active="true"]');
    expect(mockContainer.scrollTop).toBe(45); // 295 - 250 = 45px scroll down to reveal row
  });

  it('renders GridNumericInput cleanly with formatted value and data-grid-cell attributes', () => {
    const html = renderToStaticMarkup(
      React.createElement(GridNumericInput, {
        value: 560,
        decimals: 2,
        dataRow: 0,
        dataCol: 3,
        commitOnBlur: true,
        onCommit: vi.fn()
      })
    );
    expect(html).toContain('value="560.00"');
    expect(html).toContain('data-grid-cell="true"');
    expect(html).toContain('data-row="0"');
    expect(html).toContain('data-col="3"');
  });
});
