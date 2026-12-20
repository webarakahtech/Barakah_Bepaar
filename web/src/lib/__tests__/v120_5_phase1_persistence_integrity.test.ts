import { beforeEach, describe, expect, it } from 'vitest';
import {
  acknowledgeQueuedDeltaOp,
  clearPendingAdminSync,
  deriveSyncStatusKind,
  enqueueAdminDeltaOp,
  getOutcomeUnknownCount,
  getPendingOutboxCount,
  getRejectedOutboxCount,
  hasPendingAdminSync,
  readOutboxSafe,
  updateQueuedDeltaOpStatus
} from '../offlineSync';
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

describe('Phase 01 (v1.20.5) Persistence, Outbox & Session Integrity', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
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

  it('never reports corrupted/unreadable outbox as empty and blocks hydration overwrite', () => {
    localStorage.setItem('barakah_sync_outbox_v1', '{not-valid-json');
    const read = readOutboxSafe();
    expect(read.unreadable).toBe(true);
    expect(hasPendingAdminSync()).toBe(true);

    const enq = enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v1' } });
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

  it('preserves deltaOps when full-store pending flag clears and removes only acknowledged opId', () => {
    setApiToken('tok-1');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });

    const op1 = enqueueAdminDeltaOp('upsert_product', { product: { id: 'p1' } }, { operationId: 'op-p1' });
    const op2 = enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v1' } }, { operationId: 'op-v1' });
    expect(op1.ok && op2.ok).toBe(true);
    expect(getPendingOutboxCount()).toBe(2);

    clearPendingAdminSync();
    expect(getPendingOutboxCount()).toBe(2);

    acknowledgeQueuedDeltaOp('op-p1');
    expect(getPendingOutboxCount()).toBe(1);
    expect(readOutboxSafe().outbox.deltaOps?.[0]?.operationId).toBe('op-v1');
  });

  it('retains rejected and outcome_unknown ops visibly without deleting them', () => {
    setApiToken('tok-1');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });
    enqueueAdminDeltaOp('confirm_grn', { poId: 'po-1' }, { operationId: 'op-grn-1' });
    enqueueAdminDeltaOp('allocate_stock', { productId: 'p-1' }, { operationId: 'op-alloc-1' });

    updateQueuedDeltaOpStatus('op-grn-1', 'rejected', { lastHttpStatus: 422, lastError: 'Over-receipt' });
    updateQueuedDeltaOpStatus('op-alloc-1', 'outcome_unknown', { lastHttpStatus: 503, lastError: 'Timeout' });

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
});
