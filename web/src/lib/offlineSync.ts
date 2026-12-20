import { useEffect, useState } from 'react';
import {
  AdminDeltaAction,
  ApiError,
  fetchCatalogFromApi,
  getApiToken,
  saveStoreToApi,
  sendAdminDeltaToApi,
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
export const STORE_SYNCED_EVENT = 'barakah:store-synced';

let engineStarted = false;
let isSyncInProgress = false;
let activeSyncPromise: Promise<{ synced: number; remaining: number }> | null = null;

export interface QueuedDeltaOp {
  action: AdminDeltaAction;
  data: Record<string, unknown>;
  attempts?: number;
}

export interface RejectedOutboxBill {
  bill: AdminBill;
  error: string;
  status: number;
  rejectedAt: string;
}

export interface OfflineOutbox {
  bills: AdminBill[];
  rejectedBills?: RejectedOutboxBill[];
  pendingAdminStore?: boolean;
  deltaOps?: QueuedDeltaOp[];
}

function readOutbox(): OfflineOutbox {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.bills)) {
        return {
          bills: parsed.bills,
          rejectedBills: Array.isArray(parsed.rejectedBills) ? parsed.rejectedBills : [],
          pendingAdminStore: Boolean(parsed.pendingAdminStore),
          deltaOps: Array.isArray(parsed.deltaOps) ? parsed.deltaOps : []
        };
      }
    }
  } catch {}
  return { bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] };
}

function writeOutbox(outbox: OfflineOutbox): void {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
  } catch {}
  emitSyncState();
}

export function getPendingOutboxCount(): number {
  const ob = readOutbox();
  return ob.bills.length + (ob.pendingAdminStore ? 1 : 0) + (ob.deltaOps?.length || 0);
}

export function hasPendingAdminSync(): boolean {
  const ob = readOutbox();
  return Boolean(ob.pendingAdminStore) || (ob.deltaOps?.length || 0) > 0;
}

export function enqueueAdminDeltaOp(action: AdminDeltaAction, data: Record<string, unknown>): void {
  const ob = readOutbox();
  ob.deltaOps = [...(ob.deltaOps || []), { action, data }];
  writeOutbox(ob);
}

export function getLastSyncTime(): string | null {
  try {
    return localStorage.getItem(LAST_SYNC_KEY);
  } catch {
    return null;
  }
}

export function getRejectedBills(): RejectedOutboxBill[] {
  return readOutbox().rejectedBills || [];
}

export function retryRejectedBill(billId: string): void {
  const ob = readOutbox();
  const target = (ob.rejectedBills || []).find(r => r.bill.id === billId);
  if (!target) return;
  const nextRejected = (ob.rejectedBills || []).filter(r => r.bill.id !== billId);
  const nextBills = [...ob.bills.filter(b => b.id !== billId), target.bill];
  writeOutbox({ ...ob, bills: nextBills, rejectedBills: nextRejected });
  const store = loadAdminStore();
  saveAdminStore({
    ...store,
    bills: store.bills.map(b =>
      b.id === billId ? { ...b, syncStatus: 'pending' as const, syncError: undefined } : b
    )
  });
}

export function dismissRejectedBill(billId: string): void {
  const ob = readOutbox();
  writeOutbox({
    ...ob,
    rejectedBills: (ob.rejectedBills || []).filter(r => r.bill.id !== billId)
  });
}

function emitSyncState(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(SYNC_EVENT, {
      detail: {
        isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
        isSyncing: isSyncInProgress,
        pendingCount: getPendingOutboxCount(),
        rejectedCount: getRejectedBills().length,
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

export function enqueueAdminStoreSync(): void {
  const outbox = readOutbox();
  if (!outbox.pendingAdminStore) {
    outbox.pendingAdminStore = true;
    writeOutbox(outbox);
  } else {
    emitSyncState();
  }

  if (typeof window !== 'undefined' && window.barakahFs?.saveSnapshot) {
    window.barakahFs.saveSnapshot('admin_pending_store', loadAdminStore()).catch(() => {});
  }
}

export function clearPendingAdminSync(): void {
  const outbox = readOutbox();
  if (outbox.pendingAdminStore) {
    outbox.pendingAdminStore = false;
    writeOutbox(outbox);
  }
}

export async function syncOfflineData(): Promise<{ synced: number; remaining: number }> {
  if (activeSyncPromise) {
    return activeSyncPromise;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }
  if (!getApiToken()) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }

  activeSyncPromise = (async () => {
    isSyncInProgress = true;
    emitSyncState();

  let syncedCount = 0;
  try {
    // 1. Push pending Admin HQ edits / queued delta ops FIRST so stale Cloud data never overwrites offline changes
    let outbox = readOutbox();
    if (outbox.pendingAdminStore) {
      const snapshotDeltaCount = outbox.deltaOps?.length || 0;
      const localStore = loadAdminStore();
      await saveStoreToApi(localStore);
      outbox = readOutbox();
      outbox.pendingAdminStore = false;
      // Preserve any new deltaOps queued concurrently while saveStoreToApi was in flight
      outbox.deltaOps = (outbox.deltaOps || []).slice(snapshotDeltaCount);
      writeOutbox(outbox);
      syncedCount += 1;
    }

    outbox = readOutbox();
    if (outbox.deltaOps && outbox.deltaOps.length > 0) {
      const initialDeltaCount = outbox.deltaOps.length;
      const remainingOps: QueuedDeltaOp[] = [...outbox.deltaOps];
      const failedRetryable: QueuedDeltaOp[] = [];
      while (remainingOps.length > 0) {
        const nextOp = remainingOps.shift()!;
        try {
          await sendAdminDeltaToApi(nextOp.action, nextOp.data);
          syncedCount += 1;
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            failedRetryable.push(nextOp, ...remainingOps);
            const latestOutbox = readOutbox();
            writeOutbox({
              ...latestOutbox,
              deltaOps: [...failedRetryable, ...(latestOutbox.deltaOps || []).slice(initialDeltaCount)]
            });
            throw err;
          }
          const isPermanentClientError =
            err instanceof ApiError && err.status >= 400 && err.status < 500;
          const nextAttempts = (nextOp.attempts || 0) + 1;
          // Drop malformed 4xx poison-pills after logging; retry network/5xx up to 5 times without blocking later ops
          if (!isPermanentClientError && nextAttempts < 5) {
            failedRetryable.push({ ...nextOp, attempts: nextAttempts });
          }
        }
        const latestOutbox = readOutbox();
        writeOutbox({
          ...latestOutbox,
          deltaOps: [...failedRetryable, ...remainingOps, ...(latestOutbox.deltaOps || []).slice(initialDeltaCount)]
        });
      }
    }

    // 2. Push any pending Shop POS bills (preserve newly queued bills & quarantine 4xx failures instead of silent deletion)
    outbox = readOutbox();
    if (outbox.bills.length > 0) {
      const snapshotBills = [...outbox.bills];
      const syncedSet = new Set<string>();
      const rejectedMap = new Map<string, RejectedOutboxBill>();

      try {
        const res = await syncBatchToApi({ bills: snapshotBills });
        (res.syncedBillIds || []).forEach(id => syncedSet.add(id));
      } catch (batchErr) {
        if (batchErr instanceof ApiError && batchErr.status === 401) {
          throw batchErr;
        }
        // Fallback per-bill so a single rejected 422/400 bill never blocks later valid bills
        for (const bill of snapshotBills) {
          try {
            const singleRes = await syncBatchToApi({ bills: [bill] });
            (singleRes.syncedBillIds || []).forEach(id => syncedSet.add(id));
          } catch (singleErr) {
            if (singleErr instanceof ApiError && singleErr.status === 401) {
              throw singleErr;
            }
            if (singleErr instanceof ApiError && singleErr.status >= 400 && singleErr.status < 500) {
              rejectedMap.set(bill.id, {
                bill,
                error: singleErr.message || `Rejected by server (HTTP ${singleErr.status})`,
                status: singleErr.status,
                rejectedAt: new Date().toISOString()
              });
            }
          }
        }
      }

      syncedCount += syncedSet.size;
      const latestAfterBills = readOutbox();
      const remainingBills = latestAfterBills.bills.filter(
        b => !syncedSet.has(b.id) && !rejectedMap.has(b.id)
      );
      const existingRejected = (latestAfterBills.rejectedBills || []).filter(
        r => !syncedSet.has(r.bill.id) && !rejectedMap.has(r.bill.id)
      );
      const nextRejected = [...existingRejected, ...Array.from(rejectedMap.values())];
      writeOutbox({ ...latestAfterBills, bills: remainingBills, rejectedBills: nextRejected });

      const store = loadAdminStore();
      let changed = false;
      const nextBills = store.bills.map(b => {
        if (syncedSet.has(b.id) && (b.syncStatus !== 'synced' || b.syncError)) {
          changed = true;
          return { ...b, syncStatus: 'synced' as const, syncError: undefined };
        }
        const rej = rejectedMap.get(b.id);
        if (rej && (b.syncStatus !== 'rejected' || b.syncError !== rej.error)) {
          changed = true;
          return { ...b, syncStatus: 'rejected' as const, syncError: rej.error };
        }
        return b;
      });
      if (changed) {
        saveAdminStore({ ...store, bills: nextBills });
      }
    }

    // 3. Pull latest Cloud catalog only if no pending Admin changes remain
    if (!hasPendingAdminSync()) {
      try {
        const catRes = await fetchCatalogFromApi();
        if (catRes?.catalog && catRes.catalog.shops.length > 0) {
          const current = loadAdminStore();
          const merged = {
            ...current,
            shops: catRes.catalog.shops,
            categories: catRes.catalog.categories,
            taxSlabs: catRes.catalog.taxSlabs,
            products: catRes.catalog.products,
            customers: catRes.catalog.customers,
            ...(catRes.catalog.vendors ? { vendors: catRes.catalog.vendors } : {}),
            ...(catRes.catalog.shopTransfers ? { shopTransfers: catRes.catalog.shopTransfers } : {}),
            ...(catRes.catalog.shifts ? { shifts: catRes.catalog.shifts } : {}),
            ...(catRes.catalog.staff ? { staff: catRes.catalog.staff } : {}),
            ...(catRes.catalog.attendanceLogs ? { attendanceLogs: catRes.catalog.attendanceLogs } : {}),
            ...(catRes.catalog.stockBatches ? { stockBatches: catRes.catalog.stockBatches } : {}),
            ...(catRes.catalog.schemes ? { schemes: catRes.catalog.schemes } : {}),
            ...(catRes.catalog.baseUnits ? { baseUnits: catRes.catalog.baseUnits } : {}),
            ...(catRes.catalog.ledgerGroups ? { ledgerGroups: catRes.catalog.ledgerGroups } : {}),
            ...(catRes.catalog.ledgers ? { ledgers: catRes.catalog.ledgers } : {}),
            ...(catRes.catalog.vouchers ? { vouchers: catRes.catalog.vouchers } : {}),
            ...(catRes.catalog.stockConversions ? { stockConversions: catRes.catalog.stockConversions } : {}),
            ...(catRes.catalog.categoryPoints ? { categoryPoints: catRes.catalog.categoryPoints } : {}),
            ...(typeof catRes.catalog.loyaltyEarnPer100 === 'number' ? { loyaltyEarnPer100: catRes.catalog.loyaltyEarnPer100 } : {}),
            ...(catRes.catalog.company ? { company: catRes.catalog.company } : {})
          };
          saveAdminStore(merged);
          window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: merged }));
        }
      } catch {
        // Non-fatal if catalog pull fails transiently
      }
    }

    try {
      localStorage.setItem(LAST_SYNC_KEY, new Date().toISOString());
    } catch {}
  } catch {
    // Keep pending items safely in outbox for next retry
  } finally {
    isSyncInProgress = false;
    activeSyncPromise = null;
    emitSyncState();
  }

  return { synced: syncedCount, remaining: getPendingOutboxCount() };
  })();
  return activeSyncPromise;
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
  rejectedCount: number;
  lastSyncAt: string | null;
  syncNow: () => Promise<void>;
} {
  const [state, setState] = useState(() => ({
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    isSyncing: isSyncInProgress,
    pendingCount: getPendingOutboxCount(),
    rejectedCount: getRejectedBills().length,
    lastSyncAt: getLastSyncTime()
  }));

  useEffect(() => {
    const refresh = () => {
      setState({
        isOnline: navigator.onLine,
        isSyncing: isSyncInProgress,
        pendingCount: getPendingOutboxCount(),
        rejectedCount: getRejectedBills().length,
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
