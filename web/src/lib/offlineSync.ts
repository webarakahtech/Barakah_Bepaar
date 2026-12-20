import { useEffect, useState } from 'react';
import {
  AdminDeltaAction,
  ApiError,
  fetchCatalogFromApi,
  fetchOperationReceiptFromApi,
  getApiSessionIdentity,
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
export const MAX_RETRY_ATTEMPTS = 5;

let engineStarted = false;
let isSyncInProgress = false;
let outboxStorageError: string | null = null;
let authRequiredState = false;
let activeSyncPromise: Promise<{ synced: number; remaining: number }> | null = null;

export type QueuedOpStatus = 'pending' | 'rejected' | 'outcome_unknown';

export interface QueuedDeltaOp {
  operationId: string;
  action: AdminDeltaAction;
  data: Record<string, unknown>;
  status?: QueuedOpStatus;
  attempts?: number;
  nextRetryAt?: string;
  lastError?: string;
  lastHttpStatus?: number;
  createdAt?: string;
  ownerUsername?: string;
  ownerLevel?: string;
  ownerShopId?: string;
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
  pendingAdminStoreRevision?: number | null;
  pendingAdminStoreOwner?: string;
  pendingAdminStoreQuarantined?: boolean;
  pendingAdminStoreError?: string;
  deltaOps?: QueuedDeltaOp[];
}

export interface OutboxReadResult {
  outbox: OfflineOutbox;
  unreadable: boolean;
  error?: string;
}

export function generateOperationId(prefix = 'op'): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  return `${prefix}-${Date.now()}-${rand}`.slice(0, 64);
}

function normalizeDeltaOp(op: Partial<QueuedDeltaOp>): QueuedDeltaOp {
  return {
    operationId: typeof op.operationId === 'string' && op.operationId.trim() !== ''
      ? op.operationId.trim().slice(0, 64)
      : generateOperationId('legacy'),
    action: op.action as AdminDeltaAction,
    data: op.data && typeof op.data === 'object' ? op.data : {},
    status: op.status === 'rejected' || op.status === 'outcome_unknown' ? op.status : 'pending',
    attempts: typeof op.attempts === 'number' && Number.isFinite(op.attempts) ? op.attempts : 0,
    nextRetryAt: typeof op.nextRetryAt === 'string' ? op.nextRetryAt : undefined,
    lastError: typeof op.lastError === 'string' ? op.lastError : undefined,
    lastHttpStatus: typeof op.lastHttpStatus === 'number' ? op.lastHttpStatus : undefined,
    createdAt: typeof op.createdAt === 'string' ? op.createdAt : new Date().toISOString(),
    ownerUsername: typeof op.ownerUsername === 'string' ? op.ownerUsername : undefined,
    ownerLevel: typeof op.ownerLevel === 'string' ? op.ownerLevel : undefined,
    ownerShopId: typeof op.ownerShopId === 'string' ? op.ownerShopId : undefined
  };
}

export function readOutboxSafe(): OutboxReadResult {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (raw === null) {
      outboxStorageError = null;
      return {
        outbox: { bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
        unreadable: false
      };
    }
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.bills)) {
      const hasMalformedBill = parsed.bills.some(
        (b: unknown) => !b || typeof b !== 'object' || typeof (b as { id?: unknown }).id !== 'string' || !(b as { id: string }).id.trim()
      );
      const rawOps = parsed.deltaOps === undefined ? [] : parsed.deltaOps;
      const hasMalformedOpsArray = !Array.isArray(rawOps);
      const hasMalformedOp = !hasMalformedOpsArray && rawOps.some(
        (op: unknown) =>
          !op ||
          typeof op !== 'object' ||
          typeof (op as { action?: unknown }).action !== 'string' ||
          !(op as { action: string }).action.trim() ||
          typeof (op as { data?: unknown }).data !== 'object' ||
          (op as { data?: unknown }).data === null ||
          Array.isArray((op as { data?: unknown }).data)
      );
      if (hasMalformedBill || hasMalformedOpsArray || hasMalformedOp) {
        outboxStorageError = 'Outbox contains malformed nested queue entries and is quarantined for safety.';
        return {
          outbox: { bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
          unreadable: true,
          error: outboxStorageError
        };
      }
      outboxStorageError = null;
      return {
        outbox: {
          bills: parsed.bills,
          rejectedBills: Array.isArray(parsed.rejectedBills) ? parsed.rejectedBills : [],
          pendingAdminStore: Boolean(parsed.pendingAdminStore),
          pendingAdminStoreRevision: typeof parsed.pendingAdminStoreRevision === 'number' ? parsed.pendingAdminStoreRevision : null,
          pendingAdminStoreOwner: typeof parsed.pendingAdminStoreOwner === 'string' ? parsed.pendingAdminStoreOwner : undefined,
          pendingAdminStoreQuarantined: Boolean(parsed.pendingAdminStoreQuarantined),
          pendingAdminStoreError: typeof parsed.pendingAdminStoreError === 'string' ? parsed.pendingAdminStoreError : undefined,
          deltaOps: rawOps.map(normalizeDeltaOp)
        },
        unreadable: false
      };
    }
    outboxStorageError = 'Outbox storage format is invalid or corrupted.';
    return {
      outbox: { bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
      unreadable: true,
      error: outboxStorageError
    };
  } catch (err) {
    outboxStorageError = err instanceof Error ? err.message : 'Unable to read local sync queue.';
    return {
      outbox: { bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
      unreadable: true,
      error: outboxStorageError
    };
  }
}

function readOutbox(): OfflineOutbox {
  return readOutboxSafe().outbox;
}

function emitSyncState(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SYNC_EVENT));
  }
}

function writeOutbox(outbox: OfflineOutbox): boolean {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
    outboxStorageError = null;
    emitSyncState();
    return true;
  } catch (err) {
    outboxStorageError = err instanceof Error ? err.message : 'Unable to persist local sync queue.';
    emitSyncState();
    return false;
  }
}

export function isOutboxUnreadable(): boolean {
  return outboxStorageError !== null || readOutboxSafe().unreadable;
}

export function getOutboxStorageError(): string | null {
  return outboxStorageError;
}

export function getPendingDeltaOps(): QueuedDeltaOp[] {
  return (readOutbox().deltaOps || []).filter(op => (op.status || 'pending') === 'pending');
}

export function getRejectedDeltaOps(): QueuedDeltaOp[] {
  return (readOutbox().deltaOps || []).filter(op => op.status === 'rejected');
}

export function getOutcomeUnknownDeltaOps(): QueuedDeltaOp[] {
  return (readOutbox().deltaOps || []).filter(op => op.status === 'outcome_unknown');
}

export function getPendingOutboxCount(): number {
  const ob = readOutbox();
  const pendingDelta = (ob.deltaOps || []).filter(op => (op.status || 'pending') === 'pending').length;
  return ob.bills.length + (ob.pendingAdminStore ? 1 : 0) + pendingDelta;
}

export function getRejectedOutboxCount(): number {
  const ob = readOutbox();
  const rejectedDelta = (ob.deltaOps || []).filter(op => op.status === 'rejected').length;
  return (ob.rejectedBills?.length || 0) + rejectedDelta;
}

export function getOutcomeUnknownCount(): number {
  const ob = readOutbox();
  return (ob.deltaOps || []).filter(op => op.status === 'outcome_unknown').length;
}

export function hasPendingAdminSync(): boolean {
  const ob = readOutbox();
  const unresolvedDelta = (ob.deltaOps || []).length > 0;
  return Boolean(ob.pendingAdminStore) || unresolvedDelta || isOutboxUnreadable();
}

export function enqueueAdminDeltaOp(
  action: AdminDeltaAction,
  data: Record<string, unknown>,
  options: { operationId?: string; status?: QueuedOpStatus; lastError?: string; lastHttpStatus?: number } = {}
): { ok: boolean; operationId: string; error?: string } {
  const read = readOutboxSafe();
  if (read.unreadable) {
    return {
      ok: false,
      operationId: options.operationId || generateOperationId('op'),
      error: read.error || 'Sync queue storage is unreadable.'
    };
  }
  const identity = getApiSessionIdentity();
  const operationId = options.operationId || generateOperationId('op');
  const existingIdx = (read.outbox.deltaOps || []).findIndex(op => op.operationId === operationId);
  const nextOp: QueuedDeltaOp = {
    operationId,
    action,
    data,
    status: options.status || 'pending',
    attempts: existingIdx >= 0 ? ((read.outbox.deltaOps || [])[existingIdx].attempts || 0) : 0,
    lastError: options.lastError,
    lastHttpStatus: options.lastHttpStatus,
    createdAt: existingIdx >= 0 ? (read.outbox.deltaOps || [])[existingIdx].createdAt : new Date().toISOString(),
    ownerUsername: identity?.username,
    ownerLevel: identity?.role,
    ownerShopId: identity?.shopId
  };
  const nextOps = [...(read.outbox.deltaOps || [])];
  if (existingIdx >= 0) {
    nextOps[existingIdx] = nextOp;
  } else {
    nextOps.push(nextOp);
  }
  const ok = writeOutbox({ ...read.outbox, deltaOps: nextOps });
  return {
    ok,
    operationId,
    ...(ok ? {} : { error: outboxStorageError || 'Failed to save operation to local queue.' })
  };
}

export function updateQueuedDeltaOpStatus(
  operationId: string,
  status: QueuedOpStatus,
  meta: { lastError?: string; lastHttpStatus?: number; attempts?: number; nextRetryAt?: string } = {}
): boolean {
  const read = readOutboxSafe();
  if (read.unreadable) return false;
  const nextOps = (read.outbox.deltaOps || []).map(op =>
    op.operationId === operationId
      ? {
          ...op,
          status,
          ...(meta.lastError !== undefined ? { lastError: meta.lastError } : {}),
          ...(meta.lastHttpStatus !== undefined ? { lastHttpStatus: meta.lastHttpStatus } : {}),
          ...(meta.attempts !== undefined ? { attempts: meta.attempts } : {}),
          ...(meta.nextRetryAt !== undefined ? { nextRetryAt: meta.nextRetryAt } : {})
        }
      : op
  );
  return writeOutbox({ ...read.outbox, deltaOps: nextOps });
}

export function acknowledgeQueuedDeltaOp(operationId: string): boolean {
  const read = readOutboxSafe();
  if (read.unreadable) return false;
  const nextOps = (read.outbox.deltaOps || []).filter(op => op.operationId !== operationId);
  return writeOutbox({ ...read.outbox, deltaOps: nextOps });
}

export function dismissRejectedDeltaOp(operationId: string): boolean {
  return acknowledgeQueuedDeltaOp(operationId);
}

export function retryQueuedDeltaOp(operationId: string): boolean {
  const read = readOutboxSafe();
  if (read.unreadable) return false;
  const nextOps = (read.outbox.deltaOps || []).map(op =>
    op.operationId === operationId
      ? { ...op, status: 'pending' as const, attempts: 0, nextRetryAt: undefined, lastError: undefined }
      : op
  );
  return writeOutbox({ ...read.outbox, deltaOps: nextOps });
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

export function enqueuePendingBill(bill: AdminBill): boolean {
  const read = readOutboxSafe();
  if (read.unreadable) return false;
  const nextBills = [...read.outbox.bills.filter(b => b.id !== bill.id), bill];
  const ok = writeOutbox({ ...read.outbox, bills: nextBills });
  try {
    const win = window as unknown as { barakahFs?: { appendBillEvent?: (b: AdminBill) => Promise<void> } };
    if (win.barakahFs?.appendBillEvent) {
      void win.barakahFs.appendBillEvent(bill).catch(() => {});
    }
  } catch {}
  return ok;
}

export const enqueueBillForSync = enqueuePendingBill;

export function enqueueAdminStoreSync(expectedRevision?: number | null): boolean {
  const read = readOutboxSafe();
  if (read.unreadable) return false;
  const identity = getApiSessionIdentity();
  const preservedRevision = read.outbox.pendingAdminStore && typeof read.outbox.pendingAdminStoreRevision === 'number'
    ? read.outbox.pendingAdminStoreRevision
    : (typeof expectedRevision === 'number' ? expectedRevision : null);
  const ok = writeOutbox({
    ...read.outbox,
    pendingAdminStore: true,
    pendingAdminStoreRevision: preservedRevision,
    pendingAdminStoreOwner: read.outbox.pendingAdminStoreOwner || identity?.username,
    pendingAdminStoreQuarantined: false,
    pendingAdminStoreError: undefined
  });
  try {
    const win = window as unknown as { barakahFs?: { saveSnapshot?: (s: unknown) => Promise<void> } };
    if (win.barakahFs?.saveSnapshot) {
      void win.barakahFs.saveSnapshot(loadAdminStore()).catch(() => {});
    }
  } catch {}
  return ok;
}

export function clearPendingAdminSync(): boolean {
  const read = readOutboxSafe();
  if (read.unreadable) return false;
  // Never clear individual deltaOps when a full-store snapshot finishes;
  // each delta op must be cleared only against its verified server receipt.
  return writeOutbox({
    ...read.outbox,
    pendingAdminStore: false,
    pendingAdminStoreRevision: null,
    pendingAdminStoreOwner: undefined,
    pendingAdminStoreQuarantined: false,
    pendingAdminStoreError: undefined
  });
}

function isOwnedByCurrentSession(op: QueuedDeltaOp): boolean {
  const identity = getApiSessionIdentity();
  if (!identity) return false;
  // Quarantine unowned legacy operations rather than replaying under an unrelated identity
  if (!op.ownerUsername || op.ownerUsername.trim() === '') {
    return false;
  }
  if (op.ownerUsername.toUpperCase() !== identity.username.toUpperCase()) {
    return false;
  }
  if (op.ownerLevel && op.ownerLevel !== identity.role) {
    return false;
  }
  if (identity.role !== 'Administrator' && op.ownerShopId && identity.shopId && op.ownerShopId !== identity.shopId) {
    return false;
  }
  return true;
}

async function withOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
  const nav = typeof navigator !== 'undefined' ? (navigator as unknown as { locks?: { request: <R>(name: string, cb: () => Promise<R>) => Promise<R> } }) : null;
  if (nav?.locks && typeof nav.locks.request === 'function') {
    return nav.locks.request('barakah_outbox_sync_lock', fn);
  }
  return fn();
}

function computeBackoffMs(attempts: number): number {
  return Math.min(300_000, 5_000 * Math.pow(2, Math.max(0, attempts)));
}

export async function syncOfflineData(): Promise<{ synced: number; remaining: number }> {
  if (activeSyncPromise) {
    return activeSyncPromise;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }
  if (!getApiToken()) {
    authRequiredState = true;
    emitSyncState();
    return { synced: 0, remaining: getPendingOutboxCount() };
  }

  const initialRead = readOutboxSafe();
  if (initialRead.unreadable) {
    emitSyncState();
    return { synced: 0, remaining: getPendingOutboxCount() };
  }

  activeSyncPromise = withOutboxLock(async () => {
    isSyncInProgress = true;
    authRequiredState = false;
    emitSyncState();

    let syncedCount = 0;
    let hadFailure = false;
    try {
      // 1. Reconcile & push individual deltaOps FIRST using stable operationIds and session ownership guard
      const snapshotOps = [...(readOutbox().deltaOps || [])];
      const nowMs = Date.now();
      for (const op of snapshotOps) {
        if (op.status === 'rejected') {
          continue;
        }
        if (!isOwnedByCurrentSession(op)) {
          // Protect cross-account/cross-branch ops; do not replay under an unrelated identity
          continue;
        }
        if (op.nextRetryAt && Date.parse(op.nextRetryAt) > nowMs) {
          continue;
        }
        if (op.status === 'outcome_unknown' || (op.attempts || 0) > 0) {
          try {
            const receipt = await fetchOperationReceiptFromApi(op.operationId);
            if (receipt?.found) {
              acknowledgeQueuedDeltaOp(op.operationId);
              syncedCount += 1;
              continue;
            }
          } catch (recErr) {
            if (recErr instanceof ApiError && recErr.status === 401) {
              authRequiredState = true;
              hadFailure = true;
              break;
            }
            // Proceed to retry below if receipt check itself failed transiently
          }
        }
        try {
          await sendAdminDeltaToApi(op.action, op.data, op.operationId);
          acknowledgeQueuedDeltaOp(op.operationId);
          syncedCount += 1;
        } catch (err) {
          hadFailure = true;
          const status = err instanceof ApiError ? err.status : 0;
          const msg = err instanceof Error ? err.message : 'Sync failed';
          if (status === 401) {
            authRequiredState = true;
            updateQueuedDeltaOpStatus(op.operationId, 'pending', {
              lastError: 'Session expired. Sign in again to resume.',
              lastHttpStatus: 401
            });
            break;
          }
          if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422) {
            // Quarantine rejected Admin ops — never silently discard
            updateQueuedDeltaOpStatus(op.operationId, 'rejected', {
              lastError: msg,
              lastHttpStatus: status,
              attempts: (op.attempts || 0) + 1
            });
            continue;
          }
          // Retryable: 0 (network), 408, 429, 5xx
          const nextAttempts = (op.attempts || 0) + 1;
          if (nextAttempts >= MAX_RETRY_ATTEMPTS) {
            updateQueuedDeltaOpStatus(op.operationId, 'outcome_unknown', {
              lastError: `Paused after ${nextAttempts} attempts: ${msg}`,
              lastHttpStatus: status,
              attempts: nextAttempts
            });
          } else {
            updateQueuedDeltaOpStatus(op.operationId, 'pending', {
              lastError: msg,
              lastHttpStatus: status,
              attempts: nextAttempts,
              nextRetryAt: new Date(Date.now() + computeBackoffMs(nextAttempts)).toISOString()
            });
          }
        }
      }

      // 2. Push pendingAdminStore only if NO unresolved deltaOps remain, has original expectedRevision, and owned by current session
      const afterDelta = readOutbox();
      if (afterDelta.pendingAdminStore && (afterDelta.deltaOps || []).length === 0 && !authRequiredState) {
        const curId = getApiSessionIdentity();
        const ownerMismatch = Boolean(
          afterDelta.pendingAdminStoreOwner &&
          (!curId || afterDelta.pendingAdminStoreOwner.toUpperCase() !== curId.username.toUpperCase())
        );
        if (afterDelta.pendingAdminStoreQuarantined || ownerMismatch || typeof afterDelta.pendingAdminStoreRevision !== 'number') {
          hadFailure = true;
          writeOutbox({
            ...afterDelta,
            pendingAdminStoreQuarantined: true,
            pendingAdminStoreError: ownerMismatch
              ? 'Snapshot belongs to a different user session.'
              : 'Snapshot lacks a verified base revision and is quarantined to prevent overwriting newer server data.'
          });
        } else {
          try {
            const localStore = loadAdminStore();
            await saveStoreToApi(localStore, afterDelta.pendingAdminStoreRevision);
            clearPendingAdminSync();
            syncedCount += 1;
          } catch (err) {
            hadFailure = true;
            if (err instanceof ApiError && err.status === 401) {
              authRequiredState = true;
            } else if (err instanceof ApiError && err.status === 409) {
              writeOutbox({
                ...readOutbox(),
                pendingAdminStoreQuarantined: true,
                pendingAdminStoreError: err.message || 'Stale full-store snapshot rejected (409).'
              });
            }
          }
        }
      }

      // 3. Push any pending Shop POS bills (quarantine 4xx failures instead of silent deletion)
      const billOutbox = readOutbox();
      if (billOutbox.bills.length > 0 && !authRequiredState) {
        const snapshotBills = [...billOutbox.bills];
        const syncedSet = new Set<string>();
        const rejectedMap = new Map<string, RejectedOutboxBill>();

        try {
          const res = await syncBatchToApi({ bills: snapshotBills });
          (res.syncedBillIds || []).forEach(id => syncedSet.add(id));
        } catch (batchErr) {
          if (batchErr instanceof ApiError && batchErr.status === 401) {
            authRequiredState = true;
            hadFailure = true;
          } else {
            for (const bill of snapshotBills) {
              try {
                const singleRes = await syncBatchToApi({ bills: [bill] });
                (singleRes.syncedBillIds || []).forEach(id => syncedSet.add(id));
              } catch (singleErr) {
                hadFailure = true;
                if (singleErr instanceof ApiError && singleErr.status === 401) {
                  authRequiredState = true;
                  break;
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
        }

        syncedCount += syncedSet.size;
        const latestAfterBills = readOutbox();
        const remainingBills = latestAfterBills.bills.filter(
          b => !syncedSet.has(b.id) && !rejectedMap.has(b.id)
        );
        const existingRejected = (latestAfterBills.rejectedBills || []).filter(
          r => !syncedSet.has(r.bill.id) && !rejectedMap.has(r.bill.id)
        );
        writeOutbox({
          ...latestAfterBills,
          bills: remainingBills,
          rejectedBills: [...existingRejected, ...Array.from(rejectedMap.values())]
        });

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

      // 4. Pull latest Cloud catalog only if NO unresolved Admin changes remain
      if (!hasPendingAdminSync() && !authRequiredState) {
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
        } catch (catErr) {
          hadFailure = true;
          if (catErr instanceof ApiError && catErr.status === 401) {
            authRequiredState = true;
          }
        }
      }

      // Advance last-sync timestamp ONLY when fully successful with zero unresolved issues
      const fullySynced =
        !hadFailure &&
        !authRequiredState &&
        !isOutboxUnreadable() &&
        getPendingOutboxCount() === 0 &&
        getRejectedOutboxCount() === 0 &&
        getOutcomeUnknownCount() === 0;
      if (fullySynced) {
        try {
          localStorage.setItem(LAST_SYNC_KEY, new Date().toISOString());
        } catch {}
      }
    } catch {
      hadFailure = true;
    } finally {
      isSyncInProgress = false;
      activeSyncPromise = null;
      emitSyncState();
    }

    return { synced: syncedCount, remaining: getPendingOutboxCount() };
  });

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
    if (navigator.onLine && getPendingOutboxCount() > 0 && !authRequiredState) {
      void syncOfflineData();
    }
  }, 30000);
}

export type SyncStatusKind =
  | 'offline'
  | 'auth_required'
  | 'storage_error'
  | 'syncing'
  | 'rejected'
  | 'outcome_unknown'
  | 'pending'
  | 'synced';

export function deriveSyncStatusKind(snapshot: {
  isOnline: boolean;
  isSyncing: boolean;
  authRequired: boolean;
  outboxUnreadable: boolean;
  pendingCount: number;
  rejectedCount: number;
  outcomeUnknownCount: number;
}): SyncStatusKind {
  if (snapshot.outboxUnreadable) return 'storage_error';
  if (snapshot.authRequired) return 'auth_required';
  if (snapshot.isSyncing) return 'syncing';
  if (!snapshot.isOnline) return 'offline';
  if (snapshot.rejectedCount > 0) return 'rejected';
  if (snapshot.outcomeUnknownCount > 0) return 'outcome_unknown';
  if (snapshot.pendingCount > 0) return 'pending';
  return 'synced';
}

export function useNetworkStatus(): {
  isOnline: boolean;
  isSyncing: boolean;
  authRequired: boolean;
  outboxUnreadable: boolean;
  pendingCount: number;
  rejectedCount: number;
  outcomeUnknownCount: number;
  statusKind: SyncStatusKind;
  lastSyncAt: string | null;
  syncNow: () => Promise<void>;
} {
  const compute = () => {
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    const isSyncing = isSyncInProgress;
    const authRequired = authRequiredState || !getApiToken();
    const outboxUnreadable = isOutboxUnreadable();
    const pendingCount = getPendingOutboxCount();
    const rejectedCount = getRejectedOutboxCount();
    const outcomeUnknownCount = getOutcomeUnknownCount();
    return {
      isOnline,
      isSyncing,
      authRequired,
      outboxUnreadable,
      pendingCount,
      rejectedCount,
      outcomeUnknownCount,
      statusKind: deriveSyncStatusKind({
        isOnline,
        isSyncing,
        authRequired,
        outboxUnreadable,
        pendingCount,
        rejectedCount,
        outcomeUnknownCount
      }),
      lastSyncAt: getLastSyncTime()
    };
  };

  const [state, setState] = useState(compute);

  useEffect(() => {
    const refresh = () => setState(compute());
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
