import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acknowledgeQueuedDeltaOp,
  clearPendingAdminSync,
  deriveSyncStatusKind,
  enqueueAdminDeltaOp,
  enqueueAdminStoreSync,
  getOutcomeUnknownCount,
  getPendingOutboxCount,
  getRejectedOutboxCount,
  hasPendingAdminSync,
  readOutboxSafe,
  updateQueuedDeltaOpStatus
} from '../offlineSync';
import { validatePosSellingAndBaseQty } from '../uom';
import {
  getApiSessionIdentity,
  getApiToken,
  setApiSessionIdentity,
  setApiToken
} from '../apiClient';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    }
  };
}

function createMemoryWebLocks() {
  const queues = new Map<string, Promise<void>>();
  return {
    request<T>(
      name: string,
      optsOrCb: { mode?: string; ifAvailable?: boolean } | ((lock: unknown) => Promise<T> | T),
      maybeCb?: (lock: unknown) => Promise<T> | T
    ): Promise<T> {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      queues.set(name, gate);
      return prev.then(async () => {
        try {
          return await cb({ name });
        } finally {
          release();
        }
      });
    }
  };
}

describe('Phase 01 (v1.20.5) Persistence, Outbox & Session Integrity', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
    vi.stubGlobal('navigator', { onLine: true, locks: createMemoryWebLocks() });
  });

  it('isolates auth tokens in sessionStorage and clears legacy localStorage token', () => {
    localStorage.setItem('barakah_api_token_v1', 'legacy-shared-token');
    setApiToken('tab-admin-token');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });

    expect(getApiToken()).toBe('tab-admin-token');
    expect(sessionStorage.getItem('barakah_api_token_v1')).toBe('tab-admin-token');
    expect(localStorage.getItem('barakah_api_token_v1')).toBeNull();
    expect(getApiSessionIdentity()?.username).toBe('ADMIN');
  });

  it('never reports corrupted/unreadable outbox as empty and blocks hydration overwrite', async () => {
    localStorage.setItem('barakah_sync_outbox_v1', '{not-valid-json');
    const read = readOutboxSafe();
    expect(read.unreadable).toBe(true);
    expect(hasPendingAdminSync()).toBe(true);

    const enq = await enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v1' } });
    expect(enq.ok).toBe(false);
    expect(deriveSyncStatusKind({
      isOnline: true,
      isSyncing: false,
      authRequired: false,
      outboxUnreadable: true,
      pendingCount: 0,
      rejectedCount: 0,
      outcomeUnknownCount: 0
    })).toBe('storage_error');
  });

  it('preserves deltaOps when full-store pending flag clears and removes only acknowledged opId', async () => {
    setApiToken('tok-1');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });

    const op1 = await enqueueAdminDeltaOp('upsert_product', { product: { id: 'p1' } }, { operationId: 'op-p1' });
    const op2 = await enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v1' } }, { operationId: 'op-v1' });
    expect(op1.ok && op2.ok).toBe(true);
    expect(getPendingOutboxCount()).toBe(2);

    await clearPendingAdminSync();
    expect(getPendingOutboxCount()).toBe(2);

    await acknowledgeQueuedDeltaOp('op-p1');
    expect(getPendingOutboxCount()).toBe(1);
    expect(readOutboxSafe().outbox.deltaOps?.[0]?.operationId).toBe('op-v1');
  });

  it('retains rejected and outcome_unknown ops visibly without deleting them', async () => {
    setApiToken('tok-1');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });
    await enqueueAdminDeltaOp('confirm_grn', { poId: 'po-1' }, { operationId: 'op-grn-1' });
    await enqueueAdminDeltaOp('allocate_stock', { productId: 'p-1' }, { operationId: 'op-alloc-1' });

    await updateQueuedDeltaOpStatus('op-grn-1', 'rejected', { lastHttpStatus: 422, lastError: 'Over-receipt' });
    await updateQueuedDeltaOpStatus('op-alloc-1', 'outcome_unknown', { lastHttpStatus: 503, lastError: 'Timeout' });

    expect(getRejectedOutboxCount()).toBe(1);
    expect(getOutcomeUnknownCount()).toBe(1);
    expect(deriveSyncStatusKind({
      isOnline: true,
      isSyncing: false,
      authRequired: false,
      outboxUnreadable: false,
      pendingCount: 0,
      rejectedCount: 1,
      outcomeUnknownCount: 1
    })).toBe('rejected');
    expect(deriveSyncStatusKind({
      isOnline: true,
      isSyncing: false,
      authRequired: false,
      outboxUnreadable: false,
      pendingCount: 0,
      rejectedCount: 0,
      outcomeUnknownCount: 1
    })).toBe('outcome_unknown');
    expect(deriveSyncStatusKind({
      isOnline: true,
      isSyncing: false,
      authRequired: true,
      outboxUnreadable: false,
      pendingCount: 0,
      rejectedCount: 0,
      outcomeUnknownCount: 0
    })).toBe('auth_required');
  });

  it('detects malformed nested queue entries and preserves snapshot expectedRevision', async () => {
    localStorage.setItem('barakah_sync_outbox_v1', JSON.stringify({
      bills: [],
      deltaOps: [{ operationId: 'op-bad', action: '', data: 'not-an-object' }]
    }));
    expect(readOutboxSafe().unreadable).toBe(true);
    expect(hasPendingAdminSync()).toBe(true);

    localStorage.removeItem('barakah_sync_outbox_v1');
    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });
    expect(await enqueueAdminStoreSync(7)).toBe(true);
    // Subsequent call must preserve original base revision 7
    expect(await enqueueAdminStoreSync(99)).toBe(true);
    expect(readOutboxSafe().outbox.pendingAdminStoreRevision).toBe(7);
  });

  it('accepts weighted Bag 0.250 and rejects fractional discrete Pcs/Box via trusted baseUnits', () => {
    const baseUnits = [
      { id: 'unit-seed-5', code: 'U-05', name: 'Pcs', semanticType: 'count' as const, canonicalCode: 'NOS', isDefaultCount: true },
      { id: 'unit-seed-6', code: 'U-06', name: 'Box', semanticType: 'pack' as const, canonicalCode: 'BOX' },
      { id: 'unit-seed-7', code: 'U-07', name: 'Bag', semanticType: 'weight' as const, canonicalCode: 'KG' }
    ];
    expect(validatePosSellingAndBaseQty(0.25, 'Bag', 'Bag', 1, undefined, baseUnits, 'unit-seed-7')).toEqual({ ok: true, baseQty: 0.25 });
    expect(validatePosSellingAndBaseQty(1.5, 'Pcs', 'Pcs', 1, undefined, baseUnits, 'unit-seed-5').ok).toBe(false);
    expect(validatePosSellingAndBaseQty(0.5, 'Box', 'Pcs', 20, 20, baseUnits, 'unit-seed-5').ok).toBe(false);
  });
});
