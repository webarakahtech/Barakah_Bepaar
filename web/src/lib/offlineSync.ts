import { useEffect, useState } from 'react';
import {
  AdminDeltaAction,
  ApiError,
  BARAKAH_AUTH_REQUIRED_EVENT,
  BARAKAH_AUTH_VALIDATED_EVENT,
  checkAndEnforceActiveAuthExpiry,
  fetchCatalogFromApi,
  fetchOperationReceiptFromApi,
  getApiSessionIdentity,
  getApiToken,
  isAuthRevalidationNeeded,
  isDevLoginFallbackAllowed,
  isOfflineAuthorizationExpired,
  markAuthRevalidationNeeded,
  revalidateServerAuth,
  saveStoreToApi,
  sendAdminDeltaToApi,
  syncBatchToApi
} from './apiClient';
import {
  AdminBill,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  saveAdminStore
} from './shopStore';
import { syncPurchaseIntentsWithOutboxOutcome } from './cr01Workflow';
import {
  bootstrapDesktopSqliteForSession,
  enqueueDesktopDeltaOp,
  getActiveDesktopSyncPromise,
  getDesktopOutcomeUnknownOpsSnapshot,
  getDesktopOutboxCountsSnapshot,
  getDesktopRejectedBillsSnapshot,
  getDesktopRejectedDeltaOpsSnapshot,
  hasSqliteDesktopBridge,
  isDesktopAuthRequired,
  isDesktopOutboxCacheHydrated,
  isDesktopSyncInProgress,
  mirrorCatalogSnapshotToDesktopSqlite,
  reconcileOrRetryDesktopOp,
  recordDesktopLocalBill,
  refreshDesktopOutboxCache,
  resolveDesktopAuthScope,
  retryRejectedDesktopBillOrOp,
  runDesktopHybridSync,
  setDesktopAuthRequired
} from './sqliteDesktopBridge';

export {
  bootstrapDesktopSqliteForSession,
  hasSqliteDesktopBridge,
  mirrorCatalogSnapshotToDesktopSqlite,
  refreshDesktopOutboxCache,
  resolveDesktopAuthScope
};

const OUTBOX_KEY = 'barakah_sync_outbox_v1';
const LAST_SYNC_KEY = 'barakah_last_sync_v1';
const STORE_REV_KEY = 'barakah_store_revision_v1';
const OUTBOX_SYNC_LOCK = 'barakah_outbox_sync_lock';
const OUTBOX_STATE_LOCK = 'barakah_outbox_state_v1';
const SYNC_EVENT = 'barakah:sync-state';
export const STORE_SYNCED_EVENT = 'barakah:store-synced';
export const STORE_REVISION_EVENT = 'barakah:store-revision';
export const MAX_RETRY_ATTEMPTS = 5;

let engineStarted = false;
let isSyncInProgress = false;
let outboxStorageError: string | null = null;
let authRequiredState = false;
let activeSyncPromise: Promise<{ synced: number; remaining: number }> | null = null;
let lastOnlineAutoSyncAtMs = 0;
let localStoreEpoch = 0;

export function bumpLocalStoreEpoch(): number {
  localStoreEpoch += 1;
  return localStoreEpoch;
}

export function getLocalStoreEpoch(): number {
  return localStoreEpoch;
}

export function getActiveSyncPromise(): Promise<{ synced: number; remaining: number }> | null {
  return getActiveDesktopSyncPromise() || activeSyncPromise;
}

export function wasOnlineAutoSyncTriggeredWithin(windowMs = 2000): boolean {
  return Date.now() - lastOnlineAutoSyncAtMs < windowMs;
}
let inProcessLockChain: Promise<void> = Promise.resolve();

export function getPersistedStoreRevision(): number | null {
  try {
    const raw = localStorage.getItem(STORE_REV_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : null;
  } catch {
    return null;
  }
}

export function setPersistedStoreRevision(
  revision: number | null | undefined,
  options: { forceReset?: boolean } = {}
): number | null {
  if (typeof revision !== 'number' || !Number.isFinite(revision) || revision < 1) {
    return getPersistedStoreRevision();
  }
  const normalized = Math.floor(revision);
  const current = getPersistedStoreRevision();
  if (!options.forceReset && current !== null && normalized < current) {
    return current;
  }
  try {
    localStorage.setItem(STORE_REV_KEY, String(normalized));
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(STORE_REVISION_EVENT, { detail: { revision: normalized } }));
    }
  } catch {}
  return normalized;
}

export function canAcceptServerSnapshot(params: {
  currentRevision: number | null | undefined;
  incomingRevision: number | null | undefined;
  requestEpoch: number;
  currentEpoch: number;
  hasPendingLocalMutations: boolean;
}): boolean {
  if (params.hasPendingLocalMutations) return false;
  if (params.requestEpoch !== params.currentEpoch) return false;
  if (
    typeof params.incomingRevision === 'number' &&
    Number.isFinite(params.incomingRevision) &&
    typeof params.currentRevision === 'number' &&
    Number.isFinite(params.currentRevision) &&
    Math.floor(params.incomingRevision) < Math.floor(params.currentRevision)
  ) {
    return false;
  }
  return true;
}

export type QueuedOpStatus =
  | 'pending'
  | 'rejected'
  | 'outcome_unknown'
  | 'resolved'
  | 'superseded'
  | 'dismissed';

export type BillRejectionLifecycleStatus = 'rejected' | 'resolved' | 'superseded' | 'dismissed';

export interface OperationIdentity {
  operationId: string;
  generation: number;
  payloadHash: string;
}

export interface OperationResolution {
  kind: 'resolved' | 'superseded' | 'dismissed';
  at: string;
  actor?: string;
  reason?: string;
  byOperationId?: string;
  byGeneration?: number;
  byPayloadHash?: string;
}

export interface QueuedDeltaOp {
  operationId: string;
  generation?: number;
  payloadHash?: string;
  action: AdminDeltaAction;
  data: Record<string, unknown>;
  status?: QueuedOpStatus;
  resolution?: OperationResolution;
  attempts?: number;
  nextRetryAt?: string;
  inFlightUntil?: string;
  lastError?: string;
  lastHttpStatus?: number;
  createdAt?: string;
  ownerUsername?: string;
  ownerLevel?: string;
  ownerShopId?: string;
}

export interface RejectedOutboxBill {
  bill: AdminBill;
  generation?: number;
  payloadHash?: string;
  operationId?: string;
  error: string;
  status: number;
  rejectedAt: string;
  opStatus?: BillRejectionLifecycleStatus;
  resolution?: OperationResolution;
  ownerUsername?: string;
  ownerLevel?: string;
  ownerShopId?: string;
}

export interface OfflineOutbox {
  _rev?: number;
  nextGeneration?: number;
  bills: AdminBill[];
  rejectedBills?: RejectedOutboxBill[];
  pendingAdminStore?: boolean;
  pendingAdminStoreRevision?: number | null;
  pendingAdminStoreGeneration?: number;
  pendingAdminStorePayloadHash?: string;
  pendingAdminStoreOperationId?: string;
  pendingAdminStoreOwner?: string;
  pendingAdminStoreQuarantined?: boolean;
  pendingAdminStoreError?: string;
  deltaOps?: QueuedDeltaOp[];
}

export interface OutboxReadResult {
  outbox: OfflineOutbox;
  unreadable: boolean;
  rev: number;
  error?: string;
}

export function generateOperationId(prefix = 'op'): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  return `${prefix}-${Date.now()}-${rand}`.slice(0, 64);
}

function stableCanonicalJson(val: unknown, omitKeys?: Set<string>): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map(v => stableCanonicalJson(v, omitKeys)).join(',')}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter(k => (!omitKeys || !omitKeys.has(k)) && obj[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableCanonicalJson(obj[k], omitKeys)}`).join(',')}}`;
}

function computeCanonicalPayloadHash(val: unknown, omitKeys?: Set<string>): string {
  const str = stableCanonicalJson(val, omitKeys);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${str.length}`;
}

const BILL_TRANSIENT_KEYS = new Set([
  'syncStatus',
  'syncError',
  'syncGeneration',
  'payloadHash',
  'operationId',
  'ownerUsername',
  'ownerLevel',
  'ownerShopId'
]);
const DELTA_TRANSIENT_KEYS = new Set(['operationId', 'opId', 'expectedRevision']);

export function computeBillPayloadIdentity(bill: AdminBill): string {
  return computeCanonicalPayloadHash(bill, BILL_TRANSIENT_KEYS);
}

export function computeDeltaPayloadIdentity(action: AdminDeltaAction, data: Record<string, unknown>): string {
  return computeCanonicalPayloadHash({ action, data }, DELTA_TRANSIENT_KEYS);
}

export function computeStorePayloadIdentity(store: unknown): string {
  return computeCanonicalPayloadHash(store);
}

function normalizeRejectedBill(r: Partial<RejectedOutboxBill>): RejectedOutboxBill {
  const billObj = (r.bill || {}) as AdminBill;
  const opStatus: BillRejectionLifecycleStatus =
    r.opStatus === 'resolved' || r.opStatus === 'superseded' || r.opStatus === 'dismissed'
      ? r.opStatus
      : 'rejected';
  return {
    bill: billObj,
    operationId:
      typeof r.operationId === 'string' && r.operationId.trim() !== ''
        ? r.operationId.trim().slice(0, 64)
        : (billObj.operationId?.trim() || generateOperationId('legacy-bill')),
    generation:
      typeof r.generation === 'number' && Number.isFinite(r.generation) && r.generation >= 0
        ? Math.floor(r.generation)
        : (typeof billObj.syncGeneration === 'number' ? Math.floor(billObj.syncGeneration) : 0),
    payloadHash:
      typeof r.payloadHash === 'string' && r.payloadHash.trim() !== ''
        ? r.payloadHash.trim()
        : (billObj.payloadHash || computeBillPayloadIdentity(billObj)),
    error: typeof r.error === 'string' ? r.error : 'Rejected by server',
    status: typeof r.status === 'number' ? r.status : 422,
    rejectedAt: typeof r.rejectedAt === 'string' ? r.rejectedAt : new Date().toISOString(),
    opStatus,
    ...(r.resolution ? { resolution: r.resolution } : {}),
    ...(typeof r.ownerUsername === 'string' ? { ownerUsername: r.ownerUsername } : {}),
    ...(typeof r.ownerLevel === 'string' ? { ownerLevel: r.ownerLevel } : {}),
    ...(typeof r.ownerShopId === 'string' ? { ownerShopId: r.ownerShopId } : {})
  };
}

function normalizeDeltaOp(op: Partial<QueuedDeltaOp>): QueuedDeltaOp {
  const action = op.action as AdminDeltaAction;
  const data = op.data && typeof op.data === 'object' ? op.data : {};
  const validStatus: QueuedOpStatus =
    op.status === 'rejected' ||
    op.status === 'outcome_unknown' ||
    op.status === 'resolved' ||
    op.status === 'superseded' ||
    op.status === 'dismissed'
      ? op.status
      : 'pending';
  return {
    operationId: typeof op.operationId === 'string' && op.operationId.trim() !== ''
      ? op.operationId.trim().slice(0, 64)
      : generateOperationId('legacy'),
    generation: typeof op.generation === 'number' && Number.isFinite(op.generation) && op.generation >= 1
      ? Math.floor(op.generation)
      : 0,
    payloadHash: typeof op.payloadHash === 'string' && op.payloadHash.trim() !== ''
      ? op.payloadHash.trim()
      : computeDeltaPayloadIdentity(action, data),
    action,
    data,
    status: validStatus,
    ...(op.resolution ? { resolution: op.resolution } : {}),
    attempts: typeof op.attempts === 'number' && Number.isFinite(op.attempts) ? op.attempts : 0,
    nextRetryAt: typeof op.nextRetryAt === 'string' ? op.nextRetryAt : undefined,
    inFlightUntil: typeof op.inFlightUntil === 'string' ? op.inFlightUntil : undefined,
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
        outbox: { _rev: 0, bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
        unreadable: false,
        rev: 0
      };
    }
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.bills)) {
      const hasMalformedBill = parsed.bills.some(
        (b: unknown) => !b || typeof b !== 'object' || typeof (b as { id?: unknown }).id !== 'string' || !(b as { id: string }).id.trim()
      );
      const rawRejected = parsed.rejectedBills === undefined ? [] : parsed.rejectedBills;
      const hasMalformedRejectedArray = !Array.isArray(rawRejected);
      const hasMalformedRejected = !hasMalformedRejectedArray && rawRejected.some((r: unknown) => {
        if (!r || typeof r !== 'object') return true;
        const billObj = (r as { bill?: unknown }).bill;
        return !billObj || typeof billObj !== 'object' || typeof (billObj as { id?: unknown }).id !== 'string' || !(billObj as { id: string }).id.trim();
      });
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
      if (hasMalformedBill || hasMalformedRejectedArray || hasMalformedRejected || hasMalformedOpsArray || hasMalformedOp) {
        outboxStorageError = 'Outbox contains malformed nested queue entries and is quarantined for safety.';
        return {
          outbox: { _rev: 0, bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
          unreadable: true,
          rev: 0,
          error: outboxStorageError
        };
      }
      const parsedRev = typeof parsed._rev === 'number' && Number.isFinite(parsed._rev) && parsed._rev >= 0
        ? Math.floor(parsed._rev)
        : 0;
      const parsedNextGen = typeof parsed.nextGeneration === 'number' && Number.isFinite(parsed.nextGeneration) && parsed.nextGeneration >= 0
        ? Math.floor(parsed.nextGeneration)
        : 0;
      outboxStorageError = null;
      return {
        outbox: {
          _rev: parsedRev,
          nextGeneration: parsedNextGen,
          bills: parsed.bills,
          rejectedBills: (rawRejected as Partial<RejectedOutboxBill>[]).map(normalizeRejectedBill),
          pendingAdminStore: Boolean(parsed.pendingAdminStore),
          pendingAdminStoreRevision: typeof parsed.pendingAdminStoreRevision === 'number' ? parsed.pendingAdminStoreRevision : null,
          pendingAdminStoreGeneration: typeof parsed.pendingAdminStoreGeneration === 'number' ? parsed.pendingAdminStoreGeneration : undefined,
          pendingAdminStorePayloadHash: typeof parsed.pendingAdminStorePayloadHash === 'string' ? parsed.pendingAdminStorePayloadHash : undefined,
          pendingAdminStoreOperationId: typeof parsed.pendingAdminStoreOperationId === 'string' ? parsed.pendingAdminStoreOperationId : undefined,
          pendingAdminStoreOwner: typeof parsed.pendingAdminStoreOwner === 'string' ? parsed.pendingAdminStoreOwner : undefined,
          pendingAdminStoreQuarantined: Boolean(parsed.pendingAdminStoreQuarantined),
          pendingAdminStoreError: typeof parsed.pendingAdminStoreError === 'string' ? parsed.pendingAdminStoreError : undefined,
          deltaOps: rawOps.map(normalizeDeltaOp)
        },
        unreadable: false,
        rev: parsedRev
      };
    }
    outboxStorageError = 'Outbox storage format is invalid or corrupted.';
    return {
      outbox: { _rev: 0, bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
      unreadable: true,
      rev: 0,
      error: outboxStorageError
    };
  } catch (err) {
    outboxStorageError = err instanceof Error ? err.message : 'Unable to read local sync queue.';
    return {
      outbox: { _rev: 0, bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] },
      unreadable: true,
      rev: 0,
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

type WebLocksApi = {
  request: <R>(
    name: string,
    optionsOrCb: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean } | ((lock: unknown) => Promise<R> | R),
    maybeCb?: (lock: unknown) => Promise<R> | R
  ) => Promise<R>;
};

function getWebLocks(): WebLocksApi | null {
  if (typeof navigator === 'undefined') return null;
  const locks = (navigator as unknown as { locks?: WebLocksApi }).locks;
  if (!locks || typeof locks.request !== 'function') return null;
  return locks;
}

export function hasSafeQueueLocking(): boolean {
  return getWebLocks() !== null;
}

let inProcessStateMutexChain: Promise<void> = Promise.resolve();

/**
 * Concurrency-safe exclusive outbox mutator (`SYNC-01E/F`).
 * - Requires Web Locks API (`navigator.locks`) to serialize across browser tabs and fails closed if unavailable.
 * - Chains in-tab mutations FIFO so same-tab concurrent async callers never interleave.
 * - Never overwrites unreadable/quarantined raw storage.
 */
function mutateOutboxLockedAsync(
  mutator: (current: OfflineOutbox) => OfflineOutbox | null
): Promise<{ ok: boolean; error?: string }> {
  const run = async (): Promise<{ ok: boolean; error?: string }> => {
    const locks = getWebLocks();
    if (!locks) {
      outboxStorageError = 'Cross-tab Web Locks unavailable; outbox mutation blocked to prevent queue corruption.';
      emitSyncState();
      return { ok: false, error: outboxStorageError };
    }
    return locks.request(OUTBOX_STATE_LOCK, { mode: 'exclusive' }, async () => {
      const read = readOutboxSafe();
      if (read.unreadable) {
        return {
          ok: false,
          error: read.error || 'Sync queue storage is unreadable.'
        };
      }
      const next = mutator(read.outbox);
      if (next === null) {
        return { ok: true };
      }
      try {
        const payload: OfflineOutbox = { ...next, _rev: read.rev + 1 };
        localStorage.setItem(OUTBOX_KEY, JSON.stringify(payload));
        outboxStorageError = null;
        emitSyncState();
        return { ok: true };
      } catch (err) {
        outboxStorageError = err instanceof Error ? err.message : 'Unable to persist local sync queue.';
        emitSyncState();
        return { ok: false, error: outboxStorageError };
      }
    });
  };

  const next = inProcessStateMutexChain.then(run, run);
  inProcessStateMutexChain = next.then(() => undefined, () => undefined);
  return next;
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
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    return getDesktopRejectedDeltaOpsSnapshot();
  }
  return (readOutbox().deltaOps || []).filter(op => op.status === 'rejected');
}

export function getOutcomeUnknownDeltaOps(): QueuedDeltaOp[] {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    return getDesktopOutcomeUnknownOpsSnapshot();
  }
  return (readOutbox().deltaOps || []).filter(op => op.status === 'outcome_unknown');
}

export function getPendingOutboxCount(): number {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    return getDesktopOutboxCountsSnapshot().pendingCount;
  }
  const ob = readOutbox();
  const pendingDelta = (ob.deltaOps || []).filter(op => (op.status || 'pending') === 'pending').length;
  return ob.bills.length + (ob.pendingAdminStore ? 1 : 0) + pendingDelta;
}

export function getRejectedOutboxCount(): number {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    return getDesktopOutboxCountsSnapshot().rejectedCount;
  }
  const ob = readOutbox();
  const rejectedBills = (ob.rejectedBills || []).filter(r => (r.opStatus || 'rejected') === 'rejected').length;
  const rejectedDelta = (ob.deltaOps || []).filter(op => op.status === 'rejected').length;
  return rejectedBills + rejectedDelta;
}

export function getOutcomeUnknownCount(): number {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    return getDesktopOutboxCountsSnapshot().outcomeUnknownCount;
  }
  const ob = readOutbox();
  return (ob.deltaOps || []).filter(op => op.status === 'outcome_unknown').length;
}

export function hasPendingAdminSync(): boolean {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    const counts = getDesktopOutboxCountsSnapshot();
    return counts.pendingCount + counts.rejectedCount + counts.outcomeUnknownCount > 0;
  }
  const ob = readOutbox();
  const unresolvedDelta = (ob.deltaOps || []).some(op => {
    const st = op.status || 'pending';
    return st === 'pending' || st === 'rejected' || st === 'outcome_unknown';
  });
  return Boolean(ob.pendingAdminStore) || unresolvedDelta || isOutboxUnreadable();
}

function blockMutationIfAuthExpired(fallbackMessage: string): string | null {
  const identity = getApiSessionIdentity();
  if (isDevLoginFallbackAllowed() && !identity) {
    return null;
  }
  if (!isOfflineAuthorizationExpired(identity)) {
    return null;
  }
  const expiry = checkAndEnforceActiveAuthExpiry();
  const message = expiry.message || fallbackMessage;
  if (!expiry.expired) {
    markAuthRevalidationNeeded();
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, { detail: { status: 401, message } }));
    }
  }
  authRequiredState = true;
  emitSyncState();
  return message;
}

export async function enqueueAdminDeltaOp(
  action: AdminDeltaAction,
  data: Record<string, unknown>,
  options: {
    operationId?: string;
    status?: QueuedOpStatus;
    lastError?: string;
    lastHttpStatus?: number;
    inFlightUntil?: string;
  } = {}
): Promise<{ ok: boolean; operationId: string; generation?: number; payloadHash?: string; error?: string }> {
  const requestedOpId = options.operationId?.trim() ? options.operationId.trim().slice(0, 64) : generateOperationId('op');
  const authBlockedMsg = blockMutationIfAuthExpired(
    'Offline authorization has expired. Pending local transactions are safely preserved. Please sign in online before submitting new changes.'
  );
  if (authBlockedMsg) {
    return {
      ok: false,
      operationId: requestedOpId,
      error: authBlockedMsg
    };
  }
  if (hasSqliteDesktopBridge()) {
    const sqlRes = await enqueueDesktopDeltaOp(action, data, requestedOpId, loadAdminStore);
    if (sqlRes.handledBySqlite) {
      return {
        ok: sqlRes.ok,
        operationId: sqlRes.operationId,
        ...(sqlRes.error ? { error: sqlRes.error } : {})
      };
    }
  }
  const identity = getApiSessionIdentity();
  const payloadHash = computeDeltaPayloadIdentity(action, data);
  let committedOpId = requestedOpId;
  let committedGen = 0;

  let blockedError: string | null = null;
  const res = await mutateOutboxLockedAsync(current => {
    const existingIdx = (current.deltaOps || []).findIndex(op => op.operationId === requestedOpId);
    const prevOp = existingIdx >= 0 ? (current.deltaOps || [])[existingIdx] : undefined;
    const prevHash = prevOp
      ? (prevOp.payloadHash || computeDeltaPayloadIdentity(prevOp.action, prevOp.data))
      : undefined;
    // Block silent mutation or fresh minting if an existing op with this identity is outcome_unknown or in flight
    const prevInFlight = Boolean(prevOp?.inFlightUntil && Date.parse(prevOp.inFlightUntil) > Date.now());
    if (prevOp && prevHash !== payloadHash && (prevOp.status === 'outcome_unknown' || prevInFlight)) {
      blockedError = 'Previous submission outcome is still unknown or in flight. Verify or reconcile it before modifying this submission.';
      return null;
    }
    // Changed payloads (e.g. after rejection) receive a distinct operation identity & immutable generation.
    const sameOpAndPayload = Boolean(prevOp && prevHash === payloadHash);
    const nextGenCounter = Math.max(current.nextGeneration || 0, prevOp?.generation || 0) + 1;
    const finalOpId = prevOp && !sameOpAndPayload ? generateOperationId('op') : requestedOpId;
    const finalGen = sameOpAndPayload && (prevOp?.generation || 0) > 0
      ? (prevOp!.generation as number)
      : nextGenCounter;

    committedOpId = finalOpId;
    committedGen = finalGen;

    const nextOp: QueuedDeltaOp = {
      operationId: finalOpId,
      generation: finalGen,
      payloadHash,
      action,
      data,
      status: options.status || (sameOpAndPayload ? prevOp?.status : undefined) || 'pending',
      attempts: sameOpAndPayload ? (prevOp?.attempts || 0) : 0,
      inFlightUntil: options.inFlightUntil,
      lastError: options.lastError ?? (sameOpAndPayload ? prevOp?.lastError : undefined),
      lastHttpStatus: options.lastHttpStatus ?? (sameOpAndPayload ? prevOp?.lastHttpStatus : undefined),
      createdAt: (sameOpAndPayload ? prevOp?.createdAt : undefined) || new Date().toISOString(),
      ownerUsername: (sameOpAndPayload ? prevOp?.ownerUsername : undefined) || identity?.username,
      ownerLevel: (sameOpAndPayload ? prevOp?.ownerLevel : undefined) || identity?.role,
      ownerShopId: (sameOpAndPayload ? prevOp?.ownerShopId : undefined) || identity?.shopId
    };
    const nextOps = [...(current.deltaOps || [])];
    if (sameOpAndPayload && existingIdx >= 0) {
      nextOps[existingIdx] = nextOp;
    } else {
      nextOps.push(nextOp);
    }
    return {
      ...current,
      nextGeneration: Math.max(current.nextGeneration || 0, nextGenCounter),
      deltaOps: nextOps
    };
  });
  return {
    ok: res.ok && !blockedError,
    operationId: committedOpId,
    ...(res.ok && !blockedError
      ? { generation: committedGen, payloadHash }
      : { error: blockedError || res.error || 'Failed to save operation to local queue.' })
  };
}

export async function updateQueuedDeltaOpStatus(
  operationId: string,
  status: QueuedOpStatus,
  meta: {
    lastError?: string;
    lastHttpStatus?: number;
    attempts?: number;
    nextRetryAt?: string;
    clearInFlight?: boolean;
    expectedGeneration?: number;
    expectedPayloadHash?: string;
  } = {}
): Promise<boolean> {
  if (hasSqliteDesktopBridge() && window.barakahDb) {
    const scope = resolveDesktopAuthScope();
    if (scope && (status === 'pending' || status === 'rejected' || status === 'outcome_unknown')) {
      try {
        await window.barakahDb.transitionOutboxStatus(scope, operationId, status, {
          ...(meta.lastError !== undefined ? { lastError: meta.lastError } : {}),
          ...(meta.lastHttpStatus !== undefined ? { lastHttpStatus: meta.lastHttpStatus } : {}),
          ...(meta.attempts !== undefined ? { retryCount: meta.attempts } : {})
        });
        await refreshDesktopOutboxCache(scope);
        return true;
      } catch {
        // Fall through to browser outbox if operation lives outside SQLite (e.g. legacy non-contract delta)
      }
    }
  }
  let matchedAction: AdminDeltaAction | undefined;
  let updated = false;
  const res = await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    const target = existing.find(op => op.operationId === operationId);
    if (!target) return null;
    if (meta.expectedGeneration !== undefined && (target.generation || 0) !== meta.expectedGeneration) {
      return null;
    }
    if (meta.expectedPayloadHash !== undefined && target.payloadHash !== meta.expectedPayloadHash) {
      return null;
    }
    matchedAction = target.action;
    updated = true;
    const nextOps = existing.map(op =>
      op.operationId === operationId
        ? {
            ...op,
            status,
            ...(meta.clearInFlight !== false ? { inFlightUntil: undefined } : {}),
            ...(meta.lastError !== undefined ? { lastError: meta.lastError } : {}),
            ...(meta.lastHttpStatus !== undefined ? { lastHttpStatus: meta.lastHttpStatus } : {}),
            ...(meta.attempts !== undefined ? { attempts: meta.attempts } : {}),
            ...(meta.nextRetryAt !== undefined ? { nextRetryAt: meta.nextRetryAt } : {})
          }
        : op
    );
    return { ...current, deltaOps: nextOps };
  });
  const ok = updated && res.ok;
  if (ok && matchedAction === 'purchase_inward' && (status === 'rejected' || status === 'outcome_unknown')) {
    try {
      await syncPurchaseIntentsWithOutboxOutcome(operationId, status, meta.lastError);
    } catch {
      // preserve outbox transition cleanly
    }
  }
  return ok;
}

export async function acknowledgeQueuedDeltaOp(
  operationId: string,
  expected?: { generation?: number; payloadHash?: string }
): Promise<boolean> {
  if (hasSqliteDesktopBridge() && window.barakahDb) {
    const scope = resolveDesktopAuthScope();
    if (scope) {
      try {
        await window.barakahDb.recordServerReceipt(scope, {
          operationId,
          storeRevision: getPersistedStoreRevision() ?? 0
        });
        await refreshDesktopOutboxCache(scope);
        return true;
      } catch {
        // Fall through to browser outbox if operation lives outside SQLite
      }
    }
  }
  let removed = false;
  let removedAction: AdminDeltaAction | undefined;
  const res = await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    const target = existing.find(op => op.operationId === operationId);
    if (!target) return null;
    if (expected?.generation !== undefined && (target.generation || 0) !== expected.generation) {
      return null;
    }
    if (expected?.payloadHash !== undefined && target.payloadHash !== expected.payloadHash) {
      return null;
    }
    removed = true;
    removedAction = target.action;
    return { ...current, deltaOps: existing.filter(op => op.operationId !== operationId) };
  });
  const ok = removed && res.ok;
  if (ok && removedAction === 'purchase_inward') {
    try {
      await syncPurchaseIntentsWithOutboxOutcome(operationId, 'committed');
    } catch {
      // preserve outbox transition cleanly
    }
  }
  return ok;
}

export function hasTrackedPendingDeltaOp(operationId: string): boolean {
  if (!operationId) return false;
  const read = readOutboxSafe();
  if (read.unreadable) return false;
  const target = (read.outbox.deltaOps || []).find(op => op.operationId === operationId);
  if (!target) return false;
  return (target.status || 'pending') === 'pending' && isOwnedByCurrentSession(target);
}

function isAuthorizedToDismiss(ownerUsername?: string, ownerShopId?: string): { ok: boolean; actor: string } {
  const token = getApiToken();
  const identity = getApiSessionIdentity();
  if (!token || !identity || !identity.username) {
    return { ok: false, actor: '' };
  }
  if (identity.role === 'Administrator') {
    return { ok: true, actor: identity.username };
  }
  if (!ownerUsername || ownerUsername.toUpperCase() !== identity.username.toUpperCase()) {
    return { ok: false, actor: '' };
  }
  if (ownerShopId && identity.shopId && ownerShopId !== identity.shopId) {
    return { ok: false, actor: '' };
  }
  return { ok: true, actor: identity.username };
}

function matchesRejectedBillSelector(
  rec: RejectedOutboxBill,
  selector: string | OperationIdentity
): boolean {
  if (typeof selector === 'object' && selector !== null) {
    return (
      (rec.operationId || '') === (selector.operationId || '') &&
      (rec.generation || 0) === (selector.generation || 0) &&
      (rec.payloadHash || '') === (selector.payloadHash || '')
    );
  }
  return (rec.operationId || '') === selector || rec.bill.id === selector;
}

export async function dismissRejectedDeltaOp(
  operationId: string,
  expected?: { generation?: number; payloadHash?: string; reason?: string }
): Promise<boolean> {
  let authorizedOk = true;
  let matched = false;
  const res = await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    const target = existing.find(op =>
      op.operationId === operationId &&
      (expected?.generation === undefined || (op.generation || 0) === expected.generation) &&
      (expected?.payloadHash === undefined || op.payloadHash === expected.payloadHash)
    );
    if (!target || target.status !== 'rejected') return null;
    const authz = isAuthorizedToDismiss(target.ownerUsername, target.ownerShopId);
    if (!authz.ok) {
      authorizedOk = false;
      return null;
    }
    matched = true;
    const nextOps = existing.map(op =>
      op.operationId === target.operationId &&
      (op.generation || 0) === (target.generation || 0) &&
      op.payloadHash === target.payloadHash
        ? {
            ...op,
            status: 'dismissed' as const,
            resolution: {
              kind: 'dismissed' as const,
              at: new Date().toISOString(),
              actor: authz.actor,
              ...(expected?.reason ? { reason: expected.reason } : {})
            }
          }
        : op
    );
    return { ...current, deltaOps: nextOps };
  });
  return matched && authorizedOk && res.ok;
}

export async function supersedeQueuedDeltaOp(
  operationId: string,
  expected?: { generation?: number; payloadHash?: string }
): Promise<{ ok: boolean; error?: string }> {
  let blockedReason: string | null = null;
  const res = await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    const target = existing.find(
      op =>
        op.operationId === operationId &&
        (expected?.generation === undefined || (op.generation || 0) === expected.generation) &&
        (expected?.payloadHash === undefined || op.payloadHash === expected.payloadHash)
    );
    if (!target) return null;
    const inFlight = Boolean(target.inFlightUntil && Date.parse(target.inFlightUntil) > Date.now());
    if (target.status === 'outcome_unknown' || inFlight) {
      blockedReason = 'Operation outcome is unknown or in flight. Reconcile or verify receipt before superseding.';
      return null;
    }
    if (target.status === 'pending' && (target.attempts || 0) > 0) {
      blockedReason = 'Operation has already been attempted over the network. Verify receipt before superseding.';
      return null;
    }
    return {
      ...current,
      deltaOps: existing.map(op =>
        op.operationId === operationId ? { ...op, status: 'superseded' as const } : op
      )
    };
  });
  return {
    ok: !blockedReason && res.ok,
    ...(blockedReason ? { error: blockedReason } : !res.ok ? { error: res.error } : {})
  };
}

function checkManualRecoveryOwnership(
  target: QueuedDeltaOp | undefined
): { allowed: true } | { allowed: false; reason: string } {
  if (!getApiToken() || !getApiSessionIdentity()) {
    return {
      allowed: false,
      reason: 'Sign in with the owning authenticated session before verifying or retrying this operation.'
    };
  }
  if (target && !isOwnedByCurrentSession(target)) {
    return {
      allowed: false,
      reason: 'Queued operation belongs to a different authenticated user, role, or shop session and cannot be recovered here.'
    };
  }
  return { allowed: true };
}

export async function verifyDeltaOpReceipt(
  operationId: string
): Promise<{ found: boolean; committed: boolean; storeRevision?: number; result?: Record<string, unknown>; error?: string }> {
  const targetOp = (readOutbox().deltaOps || []).find(op => op.operationId === operationId);
  const ownership = checkManualRecoveryOwnership(targetOp);
  if (!ownership.allowed) {
    return { found: false, committed: false, error: ownership.reason };
  }
  const receipt = await fetchOperationReceiptFromApi(operationId);
  if (receipt?.found) {
    const rev = typeof receipt.result?.storeRevision === 'number' ? (receipt.result.storeRevision as number) : undefined;
    if (rev !== undefined) {
      setPersistedStoreRevision(rev);
    }
    await acknowledgeQueuedDeltaOp(
      operationId,
      targetOp ? { generation: targetOp.generation, payloadHash: targetOp.payloadHash } : undefined
    );
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: null }));
    }
    return { found: true, committed: true, storeRevision: rev, result: receipt.result };
  }
  return { found: false, committed: false };
}

export async function reconcileOrRetryDeltaOp(
  operationId: string
): Promise<{
  ok: boolean;
  status: 'committed' | 'queued' | 'rejected' | 'auth_required' | 'outcome_unknown';
  operationId: string;
  recoveredFromReceipt?: boolean;
  storeRevision?: number;
  error?: string;
}> {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    const sqlRes = await reconcileOrRetryDesktopOp(operationId, {
      loadStore: loadAdminStore,
      saveStore: saveAdminStore,
      hydrateDefaults: hydrateAdminStoreDefaults
    });
    return {
      ok: sqlRes.ok,
      status: sqlRes.ok ? 'committed' : 'rejected',
      operationId,
      ...(sqlRes.recoveredFromReceipt !== undefined ? { recoveredFromReceipt: sqlRes.recoveredFromReceipt } : {}),
      ...(sqlRes.error ? { error: sqlRes.error } : {})
    };
  }
  const target = (readOutbox().deltaOps || []).find(op => op.operationId === operationId);
  const ownership = checkManualRecoveryOwnership(target);
  if (!ownership.allowed) {
    return { ok: false, status: 'auth_required', operationId, error: ownership.reason };
  }
  if (!target) {
    // Missing from local queue or failed lookup MUST preserve uncertainty (never treat as rejected)
    try {
      const rec = await verifyDeltaOpReceipt(operationId);
      if (rec.found) {
        return { ok: true, status: 'committed', operationId, recoveredFromReceipt: true, storeRevision: rec.storeRevision };
      }
    } catch (err) {
      const st = err instanceof ApiError ? err.status : 0;
      const msg = err instanceof Error ? err.message : 'Receipt verification failed';
      if (st === 401) {
        return { ok: false, status: 'auth_required', operationId, error: msg };
      }
      return { ok: false, status: 'outcome_unknown', operationId, error: msg };
    }
    return { ok: false, status: 'outcome_unknown', operationId, error: 'Missing server receipt does not confirm rejection; verify or wait for confirmation.' };
  }

  try {
    const rec = await verifyDeltaOpReceipt(target.operationId);
    if (rec.found) {
      return { ok: true, status: 'committed', operationId: target.operationId, recoveredFromReceipt: true, storeRevision: rec.storeRevision };
    }
  } catch (err) {
    const st = err instanceof ApiError ? err.status : 0;
    const msg = err instanceof Error ? err.message : 'Receipt verification failed';
    if (st === 401) {
      return { ok: false, status: 'auth_required', operationId: target.operationId, error: msg };
    }
    return { ok: false, status: 'outcome_unknown', operationId: target.operationId, error: msg };
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: false, status: 'queued', operationId: target.operationId, error: 'Device is still offline.' };
  }

  // Receipt confirmed not committed yet -> replay the exact same immutable operationId under lock
  const prepOk = await updateQueuedDeltaOpStatus(target.operationId, 'pending', {
    nextRetryAt: undefined,
    expectedGeneration: target.generation,
    expectedPayloadHash: target.payloadHash,
    clearInFlight: false
  });
  if (!prepOk) {
    return {
      ok: false,
      status: 'outcome_unknown',
      operationId: target.operationId,
      error: outboxStorageError || 'Unable to lock outbox queue before retry; original intent preserved.'
    };
  }
  try {
    const res = await sendAdminDeltaToApi(target.action, target.data, target.operationId);
    const rev = typeof res?.storeRevision === 'number' ? res.storeRevision : undefined;
    if (rev !== undefined) {
      setPersistedStoreRevision(rev);
    }
    await acknowledgeQueuedDeltaOp(target.operationId, {
      generation: target.generation,
      payloadHash: target.payloadHash
    });
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: null }));
    }
    return { ok: true, status: 'committed', operationId: target.operationId, storeRevision: rev };
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 0;
    const msg = err instanceof Error ? err.message : 'Retry failed';
    if (status === 401) {
      await updateQueuedDeltaOpStatus(target.operationId, 'pending', {
        lastError: 'Session expired. Sign in again to resume.',
        lastHttpStatus: 401,
        expectedGeneration: target.generation,
        expectedPayloadHash: target.payloadHash
      });
      return { ok: false, status: 'auth_required', operationId: target.operationId, error: msg };
    }
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      await updateQueuedDeltaOpStatus(target.operationId, 'rejected', {
        lastError: msg,
        lastHttpStatus: status,
        attempts: (target.attempts || 0) + 1,
        expectedGeneration: target.generation,
        expectedPayloadHash: target.payloadHash
      });
      return { ok: false, status: 'rejected', operationId: target.operationId, error: msg };
    }
    await updateQueuedDeltaOpStatus(target.operationId, 'outcome_unknown', {
      lastError: msg,
      lastHttpStatus: status,
      attempts: (target.attempts || 0) + 1,
      expectedGeneration: target.generation,
      expectedPayloadHash: target.payloadHash
    });
    return { ok: false, status: 'outcome_unknown', operationId: target.operationId, error: msg };
  }
}

export async function dismissOutcomeUnknownDeltaOp(
  operationId: string,
  expected?: { generation?: number; payloadHash?: string; reason?: string }
): Promise<boolean> {
  // CR01-IDEM-01-R1 / IDEM-02-R1: Unresolved purchase operations (and uncertain operations)
  // must NEVER be dismissed/discarded without authoritative server commitment or definitive rejection.
  const existingTarget = (readOutbox().deltaOps || []).find(
    op =>
      op.operationId === operationId &&
      (expected?.generation === undefined || (op.generation || 0) === expected.generation) &&
      (expected?.payloadHash === undefined || op.payloadHash === expected.payloadHash)
  );
  if (!existingTarget || existingTarget.action === 'purchase_inward' || existingTarget.status === 'outcome_unknown') {
    return false;
  }
  return false;
}

export async function retryQueuedDeltaOp(
  operationId: string,
  expected?: { generation?: number; payloadHash?: string }
): Promise<boolean> {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    const handled = await retryRejectedDesktopBillOrOp(operationId, {
      loadStore: loadAdminStore,
      saveStore: saveAdminStore,
      hydrateDefaults: hydrateAdminStoreDefaults
    });
    if (handled) return true;
  }
  const preTarget = (readOutbox().deltaOps || []).find(op =>
    op.operationId === operationId &&
    (expected?.generation === undefined || (op.generation || 0) === expected.generation) &&
    (expected?.payloadHash === undefined || op.payloadHash === expected.payloadHash)
  );
  const ownership = checkManualRecoveryOwnership(preTarget);
  if (!ownership.allowed) {
    return false;
  }
  let matched = false;
  const res = await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    const target = existing.find(op =>
      op.operationId === operationId &&
      (expected?.generation === undefined || (op.generation || 0) === expected.generation) &&
      (expected?.payloadHash === undefined || op.payloadHash === expected.payloadHash)
    );
    if (!target) return null;
    if (!isOwnedByCurrentSession(target)) return null;
    matched = true;
    // Preserve prior attempt counter >= 1 so syncOfflineData runs pre-flight receipt verification before any retry POST
    const preservedAttempts = (target.status === 'outcome_unknown' || (target.attempts || 0) > 0)
      ? Math.max(1, target.attempts || 0)
      : 0;
    const nextOps = existing.map(op =>
      op.operationId === target.operationId &&
      (op.generation || 0) === (target.generation || 0) &&
      op.payloadHash === target.payloadHash
        ? {
            ...op,
            status: 'pending' as const,
            attempts: preservedAttempts,
            nextRetryAt: undefined,
            inFlightUntil: undefined
          }
        : op
    );
    return { ...current, deltaOps: nextOps };
  });
  return matched && res.ok;
}

export function getLastSyncTime(): string | null {
  try {
    return localStorage.getItem(LAST_SYNC_KEY);
  } catch {
    return null;
  }
}

export function getRejectedBills(): RejectedOutboxBill[] {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    return getDesktopRejectedBillsSnapshot();
  }
  return (readOutbox().rejectedBills || []).filter(r => (r.opStatus || 'rejected') === 'rejected');
}

export function getRejectedBillHistory(): RejectedOutboxBill[] {
  return readOutbox().rejectedBills || [];
}

export async function retryRejectedBill(selector: string | OperationIdentity): Promise<boolean> {
  if (hasSqliteDesktopBridge() && isDesktopOutboxCacheHydrated()) {
    const opId = typeof selector === 'object' && selector !== null ? selector.operationId : selector;
    if (opId) {
      const handled = await retryRejectedDesktopBillOrOp(opId, {
        loadStore: loadAdminStore,
        saveStore: saveAdminStore,
        hydrateDefaults: hydrateAdminStoreDefaults
      });
      if (handled) return true;
    }
  }
  let retriedBill: AdminBill | null = null;
  let authorizedOk = true;
  const res = await mutateOutboxLockedAsync(current => {
    const candidates = (current.rejectedBills || []).filter(r => (r.opStatus || 'rejected') === 'rejected');
    let target: RejectedOutboxBill | undefined;
    if (typeof selector === 'object' && selector !== null) {
      target = candidates.find(r => matchesRejectedBillSelector(r, selector));
    } else {
      target = candidates.find(r => (r.operationId || '') === selector);
      if (!target) {
        const byBillId = candidates.filter(r => r.bill.id === selector);
        if (byBillId.length === 1) {
          target = byBillId[0];
        }
      }
    }
    if (!target) return null;
    const authz = isAuthorizedToDismiss(target.ownerUsername, target.ownerShopId ?? target.bill.shopId);
    if (!authz.ok) {
      authorizedOk = false;
      return null;
    }
    const identity = getApiSessionIdentity();
    const targetBill: AdminBill = {
      ...target.bill,
      operationId: target.operationId || target.bill.operationId || generateOperationId('bill'),
      syncGeneration: target.generation ?? target.bill.syncGeneration ?? 1,
      payloadHash: target.payloadHash || target.bill.payloadHash || computeBillPayloadIdentity(target.bill),
      ...(identity
        ? {
            ownerUsername: target.ownerUsername || identity.username,
            ownerLevel: target.ownerLevel || identity.role,
            ownerShopId: target.ownerShopId || identity.shopId
          }
        : {})
    };
    retriedBill = targetBill;
    // Preserve rejection evidence in rejectedBills until server explicitly ACKs this exact operation identity!
    const nextBills = [...current.bills.filter(b => b.id !== targetBill.id), targetBill];
    return { ...current, bills: nextBills };
  });
  if (!authorizedOk || !res.ok || !retriedBill) return false;
  const billIdForStore = (retriedBill as AdminBill).id;
  const store = loadAdminStore();
  saveAdminStore({
    ...store,
    bills: store.bills.map(b =>
      b.id === billIdForStore ? { ...b, syncStatus: 'pending' as const, syncError: undefined } : b
    )
  });
  return true;
}

export async function dismissRejectedBill(
  selector: string | OperationIdentity,
  opts?: { reason?: string }
): Promise<boolean> {
  let authorizedOk = true;
  let matched = false;
  const res = await mutateOutboxLockedAsync(current => {
    const existing = current.rejectedBills || [];
    const unresolved = existing.filter(r => (r.opStatus || 'rejected') === 'rejected');
    let target: RejectedOutboxBill | undefined;
    if (typeof selector === 'object' && selector !== null) {
      target = unresolved.find(r => matchesRejectedBillSelector(r, selector));
    } else {
      target = unresolved.find(r => (r.operationId || '') === selector);
      if (!target) {
        const byBillId = unresolved.filter(r => r.bill.id === selector);
        if (byBillId.length === 1) {
          target = byBillId[0];
        }
      }
    }
    if (!target) return null;
    const authz = isAuthorizedToDismiss(target.ownerUsername, target.ownerShopId);
    if (!authz.ok) {
      authorizedOk = false;
      return null;
    }
    matched = true;
    const nextRejected = existing.map(r =>
      (r.opStatus || 'rejected') === 'rejected' &&
      (r.operationId || '') === (target!.operationId || '') &&
      (r.generation || 0) === (target!.generation || 0) &&
      (r.payloadHash || '') === (target!.payloadHash || '')
        ? {
            ...r,
            opStatus: 'dismissed' as const,
            resolution: {
              kind: 'dismissed' as const,
              at: new Date().toISOString(),
              actor: authz.actor,
              ...(opts?.reason ? { reason: opts.reason } : {})
            }
          }
        : r
    );
    return {
      ...current,
      rejectedBills: nextRejected
    };
  });
  return matched && authorizedOk && res.ok;
}

export async function enqueuePendingBill(bill: AdminBill): Promise<boolean> {
  if (
    blockMutationIfAuthExpired(
      'Offline authorization has expired. Pending local bills are safely preserved. Please sign in online before saving new bills.'
    )
  ) {
    return false;
  }
  if (hasSqliteDesktopBridge()) {
    const identity = getApiSessionIdentity();
    const assignedOpId = bill.operationId || generateOperationId('bill');
    const billWithOwner = bill as AdminBill & {
      ownerUsername?: string;
      ownerLevel?: string;
      ownerShopId?: string;
    };
    const candidateBill: AdminBill & {
      ownerUsername?: string;
      ownerLevel?: string;
      ownerShopId?: string;
    } = {
      ...bill,
      operationId: assignedOpId,
      ...(identity
        ? {
            ownerUsername: billWithOwner.ownerUsername || identity.username,
            ownerLevel: billWithOwner.ownerLevel || identity.role,
            ownerShopId: billWithOwner.ownerShopId || identity.shopId
          }
        : {})
    };
    const sqlRes = await recordDesktopLocalBill(candidateBill, loadAdminStore);
    if (!sqlRes.ok) {
      outboxStorageError = sqlRes.error || 'Failed to persist local transaction in SQLite.';
      emitSyncState();
      return false;
    }
    outboxStorageError = null;
    try {
      const win = window as unknown as { barakahFs?: { appendBillEvent?: (b: AdminBill) => Promise<void> } };
      if (win.barakahFs?.appendBillEvent) {
        void win.barakahFs.appendBillEvent(candidateBill).catch(() => {});
      }
    } catch {}
    return true;
  }
  const payloadHash = computeBillPayloadIdentity(bill);
  const identity = getApiSessionIdentity();
  let queuedBill: AdminBill | null = null;
  const ok = (await mutateOutboxLockedAsync(current => {
    const prev = current.bills.find(b => b.id === bill.id);
    const prevHash = prev ? (prev.payloadHash || computeBillPayloadIdentity(prev)) : undefined;
    const samePayload = Boolean(prev && prevHash === payloadHash);
    const nextGen = (current.nextGeneration || 0) + 1;
    const assignedGen = samePayload && prev?.syncGeneration ? prev.syncGeneration : nextGen;
    const assignedOpId =
      samePayload && prev?.operationId
        ? prev.operationId
        : generateOperationId('bill');
    queuedBill = {
      ...bill,
      operationId: assignedOpId,
      syncGeneration: assignedGen,
      payloadHash,
      ...(identity
        ? {
            ownerUsername: identity.username,
            ownerLevel: identity.role,
            ownerShopId: identity.shopId
          }
        : {})
    };
    return {
      ...current,
      nextGeneration: Math.max(current.nextGeneration || 0, nextGen),
      bills: [...current.bills.filter(b => b.id !== bill.id), queuedBill]
    };
  })).ok;
  if (!ok) return false;
  try {
    const win = window as unknown as { barakahFs?: { appendBillEvent?: (b: AdminBill) => Promise<void> } };
    if (win.barakahFs?.appendBillEvent && queuedBill) {
      void win.barakahFs.appendBillEvent(queuedBill).catch(() => {});
    }
  } catch {}
  return true;
}

export const enqueueBillForSync = enqueuePendingBill;

export function getPendingAdminSyncState(): {
  pending: boolean;
  generation?: number;
  payloadHash?: string;
  operationId?: string;
  baseRevision?: number | null;
} {
  const ob = readOutbox();
  return {
    pending: Boolean(ob.pendingAdminStore),
    generation: ob.pendingAdminStoreGeneration,
    payloadHash: ob.pendingAdminStorePayloadHash,
    operationId: ob.pendingAdminStoreOperationId,
    baseRevision: ob.pendingAdminStoreRevision ?? null
  };
}

export async function enqueueAdminStoreSync(expectedRevision?: number | null, storeSnapshot?: unknown): Promise<boolean> {
  if (
    blockMutationIfAuthExpired(
      'Offline authorization has expired. Pending local changes are safely preserved. Please sign in online before saving new changes.'
    )
  ) {
    return false;
  }
  const identity = getApiSessionIdentity();
  const snapshot = storeSnapshot ?? loadAdminStore();
  const payloadHash = computeStorePayloadIdentity(snapshot);
  const ok = (await mutateOutboxLockedAsync(current => {
    const preservedRevision = current.pendingAdminStore && typeof current.pendingAdminStoreRevision === 'number'
      ? current.pendingAdminStoreRevision
      : (typeof expectedRevision === 'number' ? expectedRevision : getPersistedStoreRevision());
    const samePayload = Boolean(
      current.pendingAdminStore &&
      current.pendingAdminStorePayloadHash === payloadHash
    );
    const nextGen = (current.nextGeneration || 0) + 1;
    const assignedGen = samePayload && current.pendingAdminStoreGeneration
      ? current.pendingAdminStoreGeneration
      : nextGen;
    const assignedOpId = samePayload && current.pendingAdminStoreOperationId
      ? current.pendingAdminStoreOperationId
      : generateOperationId('store');
    return {
      ...current,
      nextGeneration: Math.max(current.nextGeneration || 0, nextGen),
      pendingAdminStore: true,
      pendingAdminStoreRevision: preservedRevision,
      pendingAdminStoreGeneration: assignedGen,
      pendingAdminStorePayloadHash: payloadHash,
      pendingAdminStoreOperationId: assignedOpId,
      pendingAdminStoreOwner: current.pendingAdminStoreOwner || identity?.username,
      pendingAdminStoreQuarantined: false,
      pendingAdminStoreError: undefined
    };
  })).ok;
  if (!ok) return false;
  try {
    const win = window as unknown as { barakahFs?: { saveSnapshot?: (s: unknown) => Promise<void> } };
    if (win.barakahFs?.saveSnapshot) {
      void win.barakahFs.saveSnapshot(snapshot).catch(() => {});
    }
  } catch {}
  return true;
}

export async function clearPendingAdminSync(expected?: {
  generation?: number;
  payloadHash?: string;
  operationId?: string;
}): Promise<boolean> {
  return (await mutateOutboxLockedAsync(current => {
    if (!current.pendingAdminStore && !current.pendingAdminStoreQuarantined) return null;
    if (expected) {
      if (expected.generation !== undefined && current.pendingAdminStoreGeneration !== expected.generation) {
        return null;
      }
      if (expected.payloadHash !== undefined && current.pendingAdminStorePayloadHash !== expected.payloadHash) {
        return null;
      }
      if (expected.operationId !== undefined && current.pendingAdminStoreOperationId !== expected.operationId) {
        return null;
      }
    }
    return {
      ...current,
      pendingAdminStore: false,
      pendingAdminStoreRevision: null,
      pendingAdminStoreGeneration: undefined,
      pendingAdminStorePayloadHash: undefined,
      pendingAdminStoreOperationId: undefined,
      pendingAdminStoreOwner: undefined,
      pendingAdminStoreQuarantined: false,
      pendingAdminStoreError: undefined
    };
  })).ok;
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
  if (identity.role !== 'Administrator' && (op.ownerShopId || '') !== (identity.shopId || '')) {
    return false;
  }
  return true;
}

type OwnedBillRecord = AdminBill & {
  ownerUsername?: string;
  ownerLevel?: string;
  ownerShopId?: string;
};

function isBillOwnedByCurrentSession(bill: OwnedBillRecord): boolean {
  const identity = getApiSessionIdentity();
  if (!identity) return false;
  if (!bill.ownerUsername || bill.ownerUsername.trim() === '') {
    return false;
  }
  if (bill.ownerUsername.toUpperCase() !== identity.username.toUpperCase()) {
    return false;
  }
  if (bill.ownerLevel && bill.ownerLevel !== identity.role) {
    return false;
  }
  if (identity.role !== 'Administrator') {
    const boundShop = (bill.ownerShopId || bill.shopId || '').trim();
    if (boundShop !== '' && boundShop !== (identity.shopId || '').trim()) {
      return false;
    }
    if ((bill.ownerShopId || '').trim() !== (identity.shopId || '').trim()) {
      return false;
    }
  }
  return true;
}

function runInProcessSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = inProcessLockChain.then(fn, fn);
  inProcessLockChain = next.then(() => undefined, () => undefined);
  return next;
}

async function withOutboxLock<T>(fn: () => Promise<T>, skipResult: T): Promise<T> {
  return runInProcessSerialized(async () => {
    const locks = getWebLocks();
    if (!locks) {
      outboxStorageError = 'Cross-tab Web Locks unavailable; sync paused to protect outbox integrity.';
      emitSyncState();
      return skipResult;
    }
    return locks.request(OUTBOX_SYNC_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      if (!lock) {
        return skipResult;
      }
      return fn();
    });
  });
}

function computeBackoffMs(attempts: number): number {
  return Math.min(300_000, 5_000 * Math.pow(2, Math.max(0, attempts)));
}

export function isAuthRequired(): boolean {
  if (authRequiredState || isDesktopAuthRequired()) return true;
  const identity = getApiSessionIdentity();
  if (!getApiToken()) {
    if (
      typeof navigator !== 'undefined' &&
      navigator.onLine === false &&
      identity?.authMode === 'offline_grant' &&
      !isOfflineAuthorizationExpired(identity)
    ) {
      return false;
    }
    return true;
  }
  if (!identity && isDevLoginFallbackAllowed()) return false;
  return isOfflineAuthorizationExpired(identity);
}

export async function syncOfflineData(options?: { forceAuthCheck?: boolean }): Promise<{ synced: number; remaining: number }> {
  if (hasSqliteDesktopBridge()) {
    const res = await runDesktopHybridSync(options, {
      loadStore: loadAdminStore,
      saveStore: saveAdminStore,
      hydrateDefaults: hydrateAdminStoreDefaults
    });
    authRequiredState = isDesktopAuthRequired();
    return res;
  }
  if (activeSyncPromise) {
    return activeSyncPromise;
  }
  if (!hasSafeQueueLocking()) {
    outboxStorageError = 'Cross-tab Web Locks unavailable; sync paused to protect outbox integrity.';
    emitSyncState();
    return { synced: 0, remaining: getPendingOutboxCount() };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }
  if (
    blockMutationIfAuthExpired(
      'Offline authorization has expired. Pending local transactions are safely preserved. Please sign in online to resume cloud sync.'
    )
  ) {
    return { synced: 0, remaining: getPendingOutboxCount() };
  }
  if (!getApiToken()) {
    const identityNoTok = getApiSessionIdentity();
    if (
      identityNoTok?.authMode === 'offline_grant' &&
      !isOfflineAuthorizationExpired(identityNoTok)
    ) {
      const probeRes = await revalidateServerAuth({ force: Boolean(options?.forceAuthCheck) });
      if (!probeRes.ok && probeRes.reason === 'network_unavailable') {
        emitSyncState();
        return { synced: 0, remaining: getPendingOutboxCount() };
      }
    }
    authRequiredState = true;
    markAuthRevalidationNeeded();
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, { detail: { status: 401, message: 'Authentication required to sync offline transactions.' } }));
    }
    emitSyncState();
    return { synced: 0, remaining: getPendingOutboxCount() };
  }

  // Revalidate server session/permissions BEFORE replaying any queued offline ops or bills
  // whenever reconnecting or holding an unvalidated/offline-grant/expired session.
  const identityNow = getApiSessionIdentity();
  const mustRevalidate =
    Boolean(options?.forceAuthCheck) ||
    isAuthRevalidationNeeded() ||
    identityNow?.authMode === 'offline_grant';
  if (mustRevalidate) {
    const authCheck = await revalidateServerAuth({ force: Boolean(options?.forceAuthCheck) });
    if (!authCheck.ok) {
      if (authCheck.reason === 'auth_required') {
        authRequiredState = true;
      }
      emitSyncState();
      return { synced: 0, remaining: getPendingOutboxCount() };
    }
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
        if (
          op.status === 'rejected' ||
          op.status === 'dismissed' ||
          op.status === 'resolved' ||
          op.status === 'superseded'
        ) {
          continue;
        }
        if (!isOwnedByCurrentSession(op)) {
          // Protect cross-account/cross-branch ops; do not replay under an unrelated identity
          continue;
        }
        if (op.inFlightUntil && Date.parse(op.inFlightUntil) > nowMs) {
          // Foreground request is actively in flight; never double-dispatch from background sync
          continue;
        }

        // Exhausted / uncertain operations (`outcome_unknown`) are PERMANENTLY paused from automatic POST replay.
        // We only perform a read-only server receipt probe; if no receipt exists, keep paused until explicit retry/dismiss.
        if (op.status === 'outcome_unknown') {
          try {
            const receipt = await fetchOperationReceiptFromApi(op.operationId);
            if (receipt?.found) {
              if (typeof receipt.result?.storeRevision === 'number') {
                setPersistedStoreRevision(receipt.result.storeRevision as number);
              }
              await acknowledgeQueuedDeltaOp(op.operationId, {
                generation: op.generation,
                payloadHash: op.payloadHash
              });
              syncedCount += 1;
            }
          } catch (recErr) {
            if (recErr instanceof ApiError && recErr.status === 401) {
              authRequiredState = true;
              hadFailure = true;
              break;
            }
          }
          continue;
        }

        if (op.nextRetryAt && Date.parse(op.nextRetryAt) > nowMs) {
          continue;
        }

        if ((op.attempts || 0) > 0) {
          try {
            const receipt = await fetchOperationReceiptFromApi(op.operationId);
            if (receipt?.found) {
              if (typeof receipt.result?.storeRevision === 'number') {
                setPersistedStoreRevision(receipt.result.storeRevision as number);
              }
              await acknowledgeQueuedDeltaOp(op.operationId, {
                generation: op.generation,
                payloadHash: op.payloadHash
              });
              syncedCount += 1;
              continue;
            }
          } catch (recErr) {
            if (recErr instanceof ApiError && recErr.status === 401) {
              authRequiredState = true;
              hadFailure = true;
              break;
            }
          }
        }

        try {
          const deltaRes = await sendAdminDeltaToApi(op.action, op.data, op.operationId);
          if (typeof deltaRes?.storeRevision === 'number') {
            setPersistedStoreRevision(deltaRes.storeRevision);
          }
          await acknowledgeQueuedDeltaOp(op.operationId, {
            generation: op.generation,
            payloadHash: op.payloadHash
          });
          syncedCount += 1;
        } catch (err) {
          hadFailure = true;
          const status = err instanceof ApiError ? err.status : 0;
          const msg = err instanceof Error ? err.message : 'Sync failed';
          if (status === 401) {
            authRequiredState = true;
            await updateQueuedDeltaOpStatus(op.operationId, 'pending', {
              lastError: 'Session expired. Sign in again to resume.',
              lastHttpStatus: 401,
              expectedGeneration: op.generation,
              expectedPayloadHash: op.payloadHash
            });
            break;
          }
          if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422) {
            await updateQueuedDeltaOpStatus(op.operationId, 'rejected', {
              lastError: msg,
              lastHttpStatus: status,
              attempts: (op.attempts || 0) + 1,
              expectedGeneration: op.generation,
              expectedPayloadHash: op.payloadHash
            });
            continue;
          }
          // Retryable: 0 (network), 408, 429, 5xx
          const nextAttempts = (op.attempts || 0) + 1;
          if (nextAttempts >= MAX_RETRY_ATTEMPTS) {
            await updateQueuedDeltaOpStatus(op.operationId, 'outcome_unknown', {
              lastError: `Paused after ${nextAttempts} attempts: ${msg}`,
              lastHttpStatus: status,
              attempts: nextAttempts,
              expectedGeneration: op.generation,
              expectedPayloadHash: op.payloadHash
            });
          } else {
            await updateQueuedDeltaOpStatus(op.operationId, 'pending', {
              lastError: msg,
              lastHttpStatus: status,
              attempts: nextAttempts,
              nextRetryAt: new Date(Date.now() + computeBackoffMs(nextAttempts)).toISOString(),
              expectedGeneration: op.generation,
              expectedPayloadHash: op.payloadHash
            });
          }
        }
      }

      // 2. Push pendingAdminStore only if NO unresolved deltaOps remain, has original expectedRevision, and owned by current session
      const afterDelta = readOutbox();
      const hasUnresolvedDeltaOps = (afterDelta.deltaOps || []).some(op => {
        const st = op.status || 'pending';
        return st === 'pending' || st === 'rejected' || st === 'outcome_unknown';
      });
      if (afterDelta.pendingAdminStore && !hasUnresolvedDeltaOps && !authRequiredState) {
        const curId = getApiSessionIdentity();
        const ownerMismatch = Boolean(
          !curId ||
          curId.role !== 'Administrator' ||
          (afterDelta.pendingAdminStoreOwner &&
            afterDelta.pendingAdminStoreOwner.toUpperCase() !== curId.username.toUpperCase())
        );
        const submittedGen = afterDelta.pendingAdminStoreGeneration;
        const submittedHash = afterDelta.pendingAdminStorePayloadHash;
        const submittedOpId = afterDelta.pendingAdminStoreOperationId;
        if (afterDelta.pendingAdminStoreQuarantined || ownerMismatch || typeof afterDelta.pendingAdminStoreRevision !== 'number') {
          hadFailure = true;
          await mutateOutboxLockedAsync(current => {
            if (current.pendingAdminStoreGeneration !== submittedGen || current.pendingAdminStorePayloadHash !== submittedHash) {
              return null;
            }
            return {
              ...current,
              pendingAdminStoreQuarantined: true,
              pendingAdminStoreError: ownerMismatch
                ? 'Snapshot belongs to a different user session.'
                : 'Snapshot lacks a verified base revision and is quarantined to prevent overwriting newer server data.'
            };
          });
        } else {
          try {
            const localStore = loadAdminStore();
            const saveRes = await saveStoreToApi(localStore, afterDelta.pendingAdminStoreRevision);
            if (typeof saveRes?.storeRevision === 'number') {
              setPersistedStoreRevision(saveRes.storeRevision);
            }
            await clearPendingAdminSync({
              generation: submittedGen,
              payloadHash: submittedHash,
              operationId: submittedOpId
            });
            syncedCount += 1;
          } catch (err) {
            hadFailure = true;
            if (err instanceof ApiError && err.status === 401) {
              authRequiredState = true;
            } else if (err instanceof ApiError && err.status === 409) {
              await mutateOutboxLockedAsync(current => {
                if (current.pendingAdminStoreGeneration !== submittedGen || current.pendingAdminStorePayloadHash !== submittedHash) {
                  return null;
                }
                return {
                  ...current,
                  pendingAdminStoreQuarantined: true,
                  pendingAdminStoreError: err.message || 'Stale full-store snapshot rejected (409).'
                };
              });
            }
          }
        }
      }

      // 3. Push any pending Shop POS bills owned by current session (quarantine 4xx failures; match exact submitted generation/hash on cleanup)
      const billOutbox = readOutbox();
      const ownedBills = (billOutbox.bills || []).filter(b => isBillOwnedByCurrentSession(b as OwnedBillRecord));
      if (ownedBills.length > 0 && !authRequiredState) {
        const snapshotBills = [...ownedBills];
        const opIdentity = getApiSessionIdentity();
        const opKey = (id: string, meta: { operationId?: string; generation?: number; payloadHash?: string }) =>
          `${id}::${meta.operationId || ''}::${meta.generation || 0}::${meta.payloadHash || ''}`;

        const submittedList = snapshotBills.map(b => ({
          id: b.id,
          generation: b.syncGeneration || 0,
          payloadHash: b.payloadHash || computeBillPayloadIdentity(b),
          operationId: b.operationId || ''
        }));
        const submittedMetaById = new Map(submittedList.map(m => [m.id, m]));
        const syncedOps: Array<{ id: string; operationId: string; generation: number; payloadHash: string }> = [];
        const rejectedOps: RejectedOutboxBill[] = [];

        const recordSyncedResponse = (
          res: {
            syncedBillIds?: string[];
            syncedOperations?: Array<{ id: string; operationId?: string; generation?: number; payloadHash?: string }>;
          },
          subset: typeof submittedList
        ) => {
          if (Array.isArray(res.syncedOperations) && res.syncedOperations.length > 0) {
            for (const sOp of res.syncedOperations) {
              const matchedSubmitted = subset.find(
                m =>
                  m.id === sOp.id &&
                  (!sOp.operationId || m.operationId === sOp.operationId) &&
                  (sOp.generation === undefined || m.generation === sOp.generation) &&
                  (!sOp.payloadHash || m.payloadHash === sOp.payloadHash)
              );
              if (matchedSubmitted) {
                syncedOps.push(matchedSubmitted);
              }
            }
            return;
          }
          (res.syncedBillIds || []).forEach(id => {
            const m = subset.find(x => x.id === id);
            if (m) syncedOps.push(m);
          });
        };

        try {
          const res = await syncBatchToApi({ bills: snapshotBills });
          if (typeof res?.storeRevision === 'number') {
            setPersistedStoreRevision(res.storeRevision);
          }
          recordSyncedResponse(res, submittedList);
        } catch (batchErr) {
          if (batchErr instanceof ApiError && batchErr.status === 401) {
            authRequiredState = true;
            hadFailure = true;
          } else {
            for (const bill of snapshotBills) {
              const m = submittedMetaById.get(bill.id)!;
              try {
                const singleRes = await syncBatchToApi({ bills: [bill] });
                if (typeof singleRes?.storeRevision === 'number') {
                  setPersistedStoreRevision(singleRes.storeRevision);
                }
                recordSyncedResponse(singleRes, [m]);
              } catch (singleErr) {
                hadFailure = true;
                if (singleErr instanceof ApiError && singleErr.status === 401) {
                  authRequiredState = true;
                  break;
                }
                if (singleErr instanceof ApiError && singleErr.status >= 400 && singleErr.status < 500) {
                  rejectedOps.push({
                    bill,
                    generation: m.generation,
                    payloadHash: m.payloadHash,
                    operationId: m.operationId,
                    error: singleErr.message || `Rejected by server (HTTP ${singleErr.status})`,
                    status: singleErr.status,
                    rejectedAt: new Date().toISOString(),
                    opStatus: 'rejected',
                    ...(opIdentity
                      ? {
                          ownerUsername: opIdentity.username,
                          ownerLevel: opIdentity.role,
                          ownerShopId: opIdentity.shopId
                        }
                      : {})
                  });
                }
              }
            }
          }
        }

        syncedCount += syncedOps.length;
        const isExactQueuedMatch = (
          b: AdminBill,
          meta: { generation?: number; payloadHash?: string; operationId?: string }
        ): boolean => {
          const curGen = b.syncGeneration || 0;
          const curHash = b.payloadHash || computeBillPayloadIdentity(b);
          const curOpId = b.operationId || '';
          return (
            curGen === (meta.generation || 0) &&
            curHash === (meta.payloadHash || '') &&
            curOpId === (meta.operationId || '')
          );
        };
        const isExactRejectedMatch = (
          r: RejectedOutboxBill,
          meta: { generation?: number; payloadHash?: string; operationId?: string }
        ): boolean => {
          return (
            (r.generation || 0) === (meta.generation || 0) &&
            (r.payloadHash || '') === (meta.payloadHash || '') &&
            (r.operationId || '') === (meta.operationId || '')
          );
        };

        const nowIso = new Date().toISOString();
        await mutateOutboxLockedAsync(current => {
          const remainingBills = current.bills.filter(b => {
            if (syncedOps.some(s => s.id === b.id && isExactQueuedMatch(b, s))) return false;
            if (rejectedOps.some(rj => rj.bill.id === b.id && isExactQueuedMatch(b, rj))) return false;
            return true;
          });

          const existingKeys = new Set(
            (current.rejectedBills || []).map(r => opKey(r.bill.id, r))
          );

          const updatedExistingRejected = (current.rejectedBills || []).map(r => {
            if ((r.opStatus || 'rejected') !== 'rejected') {
              return r;
            }
            const exactAck = syncedOps.find(s => s.id === r.bill.id && isExactRejectedMatch(r, s));
            if (exactAck) {
              return {
                ...r,
                opStatus: 'resolved' as const,
                resolution: {
                  kind: 'resolved' as const,
                  at: nowIso,
                  byOperationId: exactAck.operationId,
                  byGeneration: exactAck.generation,
                  byPayloadHash: exactAck.payloadHash
                }
              };
            }
            const newerAck = syncedOps.find(s => s.id === r.bill.id && s.generation > (r.generation || 0));
            if (newerAck) {
              return {
                ...r,
                opStatus: 'superseded' as const,
                resolution: {
                  kind: 'superseded' as const,
                  at: nowIso,
                  byOperationId: newerAck.operationId,
                  byGeneration: newerAck.generation,
                  byPayloadHash: newerAck.payloadHash
                }
              };
            }
            return r;
          });

          const appendedRejections = rejectedOps.filter(rj => !existingKeys.has(opKey(rj.bill.id, rj)));

          return {
            ...current,
            bills: remainingBills,
            rejectedBills: [...updatedExistingRejected, ...appendedRejections]
          };
        });

        const afterOutbox = readOutbox();
        const latestQueuedIds = new Set(afterOutbox.bills.map(b => b.id));
        const unresolvedRejectedById = new Map<string, RejectedOutboxBill>();
        for (const r of afterOutbox.rejectedBills || []) {
          if ((r.opStatus || 'rejected') === 'rejected') {
            unresolvedRejectedById.set(r.bill.id, r);
          }
        }
        const store = loadAdminStore();
        let changed = false;
        const nextBills = store.bills.map(b => {
          // Never mark store bill synced or rejected if a newer generation is still waiting in outbox.bills!
          if (latestQueuedIds.has(b.id)) {
            if (b.syncStatus !== 'pending' || b.syncError) {
              changed = true;
              return { ...b, syncStatus: 'pending' as const, syncError: undefined };
            }
            return b;
          }
          const storeBillHasIdentity = Boolean(b.operationId || b.syncGeneration);
          const matchedAck = syncedOps.find(s =>
            s.id === b.id &&
            (storeBillHasIdentity
              ? isExactQueuedMatch(b, s)
              : computeBillPayloadIdentity(b) === s.payloadHash)
          );
          if (matchedAck && (b.syncStatus !== 'synced' || b.syncError)) {
            changed = true;
            return { ...b, syncStatus: 'synced' as const, syncError: undefined };
          }
          const unresolvedRej = unresolvedRejectedById.get(b.id);
          if (unresolvedRej && (b.syncStatus !== 'rejected' || b.syncError !== unresolvedRej.error)) {
            changed = true;
            return { ...b, syncStatus: 'rejected' as const, syncError: unresolvedRej.error };
          }
          return b;
        });
        if (changed) {
          saveAdminStore({ ...store, bills: nextBills });
        }
      }

      // 4. Pull latest Cloud catalog only if NO unresolved Admin/Bill changes or rejected evidence remain AND snapshot is monotonic
      if (
        !hasPendingAdminSync() &&
        getPendingOutboxCount() === 0 &&
        getRejectedOutboxCount() === 0 &&
        getOutcomeUnknownCount() === 0 &&
        !authRequiredState
      ) {
        try {
          const revBeforeCatalog = getPersistedStoreRevision();
          const epochBeforeCatalog = getLocalStoreEpoch();
          const catRes = await fetchCatalogFromApi();
          const revAdvanced = revBeforeCatalog !== null && getPersistedStoreRevision() !== revBeforeCatalog;
          const acceptCatalog = canAcceptServerSnapshot({
            currentRevision: getPersistedStoreRevision(),
            incomingRevision: catRes?.storeRevision,
            requestEpoch: epochBeforeCatalog,
            currentEpoch: revAdvanced ? getLocalStoreEpoch() + 1 : getLocalStoreEpoch(),
            hasPendingLocalMutations:
              hasPendingAdminSync() ||
              getPendingOutboxCount() > 0 ||
              getRejectedOutboxCount() > 0 ||
              getOutcomeUnknownCount() > 0
          });
          if (acceptCatalog && catRes?.catalog && catRes.catalog.shops.length > 0) {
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
              ...(catRes.catalog.posFinancialConfig ? { posFinancialConfig: catRes.catalog.posFinancialConfig } : {}),
              ...(catRes.catalog.company ? { company: catRes.catalog.company } : {})
            };
            if (saveAdminStore(merged, { fromServerSync: true })) {
              if (typeof catRes.storeRevision === 'number') {
                setPersistedStoreRevision(catRes.storeRevision);
              }
              window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: merged }));
            }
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
  }, { synced: 0, remaining: getPendingOutboxCount() });

  return activeSyncPromise;
}

export function initOfflineSyncEngine(): void {
  if (engineStarted || typeof window === 'undefined') return;
  engineStarted = true;

  window.addEventListener('online', () => {
    lastOnlineAutoSyncAtMs = Date.now();
    markAuthRevalidationNeeded();
    emitSyncState();
    void syncOfflineData({ forceAuthCheck: true });
  });
  window.addEventListener('offline', () => {
    markAuthRevalidationNeeded();
    emitSyncState();
  });
  window.addEventListener(BARAKAH_AUTH_REQUIRED_EVENT, () => {
    authRequiredState = true;
    emitSyncState();
  });
  window.addEventListener(BARAKAH_AUTH_VALIDATED_EVENT, () => {
    authRequiredState = false;
    setDesktopAuthRequired(false);
    emitSyncState();
  });

  // Periodic 30-second background sync loop (revalidates session whenever stale)
  window.setInterval(() => {
    if (navigator.onLine && getPendingOutboxCount() > 0 && !authRequiredState) {
      void syncOfflineData({ forceAuthCheck: isAuthRevalidationNeeded() });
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
    const isSyncing = isSyncInProgress || isDesktopSyncInProgress();
    const authRequired = isAuthRequired();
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
