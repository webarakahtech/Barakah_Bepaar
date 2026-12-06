import { useEffect, useState } from 'react';
import {
  fetchCatalogFromApi,
  getApiToken,
  syncBatchToApi
} from './apiClient';
import {
  AdminBill,
  loadAdminStore,
  saveAdminStore
} from './shopStore';

const OUTBOX_KEY = 'barakah_sync_outbox_v1';
const LAST_SYNC_KEY = 'barakah_last_sync_v1';
const SYNC_EVENT = 'barakah:sync-state';

let engineStarted = false;
let isSyncInProgress = false;

export interface OfflineOutbox {
  bills: AdminBill[];
}

function readOutbox(): OfflineOutbox {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.bills)) {
        return parsed;
      }
    }
  } catch {}
  return { bills: [] };
}

function writeOutbox(outbox: OfflineOutbox): void {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
  } catch {}
  emitSyncState();
}

export function getPendingOutboxCount(): number {
  return readOutbox().bills.length;
}

export function getLastSyncTime(): string | null {
  try {
    return localStorage.getItem(LAST_SYNC_KEY);
  } catch {
    return null;
  }
}

function emitSyncState(): void {
  window.dispatchEvent(
    new CustomEvent(SYNC_EVENT, {
      detail: {
        isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
        isSyncing: isSyncInProgress,
        pendingCount: getPendingOutboxCount(),
        lastSyncAt: getLastSyncTime()
      }
    })
  );
}

export function enqueueBillForSync(bill: AdminBill): void {
  const outbox = readOutbox();
  const idx = outbox.bills.findIndex(b => b.id === bill.id);
  const tagged: AdminBill = { ...bill, syncStatus: 'pending' };
  if (idx >= 0) {
    outbox.bills[idx] = tagged;
  } else {
    outbox.bills.push(tagged);
  }
  writeOutbox(outbox);

  // Also mirror to Electron local bridge if running on Shop Desktop
  if (typeof window !== 'undefined' && window.barakahFs?.appendTransaction) {
    window.barakahFs.appendTransaction({ type: 'OUTBOX_BILL', ...tagged }).catch(() => {});
  }
}

export async function syncOfflineData(): Promise<{ synced: number; remaining: number }> {
  if (isSyncInProgress) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }
  if (!getApiToken()) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }

  isSyncInProgress = true;
  emitSyncState();

  let syncedCount = 0;
  try {
    const outbox = readOutbox();
    if (outbox.bills.length > 0) {
      const res = await syncBatchToApi({ bills: outbox.bills });
      const syncedSet = new Set(res.syncedBillIds || []);
      syncedCount = syncedSet.size;

      // Remove synced bills from outbox
      const remainingBills = outbox.bills.filter(b => !syncedSet.has(b.id));
      writeOutbox({ bills: remainingBills });

      // Mark synced inside cached AdminStoreData
      const store = loadAdminStore();
      let changed = false;
      const nextBills = store.bills.map(b => {
        if (syncedSet.has(b.id) && b.syncStatus !== 'synced') {
          changed = true;
          return { ...b, syncStatus: 'synced' as const };
        }
        return b;
      });
      if (changed) {
        saveAdminStore({ ...store, bills: nextBills });
      }
    }

    // Pull latest Cloud catalog (products, prices, categories, tax slabs, customers, shops)
    try {
      const catRes = await fetchCatalogFromApi();
      if (catRes?.catalog && catRes.catalog.shops.length > 0) {
        const current = loadAdminStore();
        saveAdminStore({
          ...current,
          shops: catRes.catalog.shops,
          categories: catRes.catalog.categories,
          taxSlabs: catRes.catalog.taxSlabs,
          products: catRes.catalog.products,
          customers: catRes.catalog.customers
        });
      }
    } catch {
      // Non-fatal if catalog pull fails transiently
    }

    try {
      localStorage.setItem(LAST_SYNC_KEY, new Date().toISOString());
    } catch {}
  } catch {
    // Keep pending items safely in outbox for next retry
  } finally {
    isSyncInProgress = false;
    emitSyncState();
  }

  return { synced: syncedCount, remaining: getPendingOutboxCount() };
}

export function initOfflineSyncEngine(): void {
  if (engineStarted || typeof window === 'undefined') return;
  engineStarted = true;

  window.addEventListener('online', () => {
    emitSyncState();
    void syncOfflineData();
  });
  window.addEventListener('offline', () => {
    emitSyncState();
  });

  // Periodic 30-second background sync loop
  window.setInterval(() => {
    if (navigator.onLine && getPendingOutboxCount() > 0) {
      void syncOfflineData();
    }
  }, 30000);
}

export function useNetworkStatus(): {
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  lastSyncAt: string | null;
  syncNow: () => Promise<void>;
} {
  const [state, setState] = useState(() => ({
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    isSyncing: isSyncInProgress,
    pendingCount: getPendingOutboxCount(),
    lastSyncAt: getLastSyncTime()
  }));

  useEffect(() => {
    const refresh = () => {
      setState({
        isOnline: navigator.onLine,
        isSyncing: isSyncInProgress,
        pendingCount: getPendingOutboxCount(),
        lastSyncAt: getLastSyncTime()
      });
    };

    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    window.addEventListener(SYNC_EVENT, refresh as EventListener);
    return () => {
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
      window.removeEventListener(SYNC_EVENT, refresh as EventListener);
    };
  }, []);

  const syncNow = async () => {
    await syncOfflineData();
  };

  return { ...state, syncNow };
}
