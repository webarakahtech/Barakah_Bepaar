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

export type QueuedOpStatus = 'pending' | 'rejected' | 'outcome_unknown';

export interface QueuedDeltaOp {
  operationId: string;
  generation?: number;
  payloadHash?: string;
  action: AdminDeltaAction;
  data: Record<string, unknown>;
  status?: QueuedOpStatus;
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

const BILL_TRANSIENT_KEYS = new Set(['syncStatus', 'syncError', 'syncGeneration', 'payloadHash', 'operationId']);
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

function normalizeDeltaOp(op: Partial<QueuedDeltaOp>): QueuedDeltaOp {
  const action = op.action as AdminDeltaAction;
  const data = op.data && typeof op.data === 'object' ? op.data : {};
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
    status: op.status === 'rejected' || op.status === 'outcome_unknown' ? op.status : 'pending',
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
          rejectedBills: rawRejected,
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
  const identity = getApiSessionIdentity();
  const requestedOpId = options.operationId?.trim() ? options.operationId.trim().slice(0, 64) : generateOperationId('op');
  const payloadHash = computeDeltaPayloadIdentity(action, data);
  let committedOpId = requestedOpId;
  let committedGen = 0;

  const res = await mutateOutboxLockedAsync(current => {
    const existingIdx = (current.deltaOps || []).findIndex(op => op.operationId === requestedOpId);
    const prevOp = existingIdx >= 0 ? (current.deltaOps || [])[existingIdx] : undefined;
    const prevHash = prevOp
      ? (prevOp.payloadHash || computeDeltaPayloadIdentity(prevOp.action, prevOp.data))
      : undefined;
    // Changed payloads MUST receive a distinct operation identity & immutable generation.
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
    ok: res.ok,
    operationId: committedOpId,
    ...(res.ok ? { generation: committedGen, payloadHash } : { error: res.error || 'Failed to save operation to local queue.' })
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
  return (await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    const target = existing.find(op => op.operationId === operationId);
    if (!target) return null;
    if (meta.expectedGeneration !== undefined && (target.generation || 0) !== meta.expectedGeneration) {
      return null;
    }
    if (meta.expectedPayloadHash !== undefined && target.payloadHash !== meta.expectedPayloadHash) {
      return null;
    }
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
  })).ok;
}

export async function acknowledgeQueuedDeltaOp(
  operationId: string,
  expected?: { generation?: number; payloadHash?: string }
): Promise<boolean> {
  return (await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    const target = existing.find(op => op.operationId === operationId);
    if (!target) return null;
    if (expected?.generation !== undefined && (target.generation || 0) !== expected.generation) {
      return null;
    }
    if (expected?.payloadHash !== undefined && target.payloadHash !== expected.payloadHash) {
      return null;
    }
    return { ...current, deltaOps: existing.filter(op => op.operationId !== operationId) };
  })).ok;
}

export async function dismissRejectedDeltaOp(operationId: string): Promise<boolean> {
  return acknowledgeQueuedDeltaOp(operationId);
}

export async function retryQueuedDeltaOp(operationId: string): Promise<boolean> {
  return (await mutateOutboxLockedAsync(current => {
    const existing = current.deltaOps || [];
    if (!existing.some(op => op.operationId === operationId)) return null;
    const nextOps = existing.map(op =>
      op.operationId === operationId
        ? {
            ...op,
            status: 'pending' as const,
            attempts: 0,
            nextRetryAt: undefined,
            inFlightUntil: undefined,
            lastError: undefined
          }
        : op
    );
    return { ...current, deltaOps: nextOps };
  })).ok;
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

export async function retryRejectedBill(billId: string): Promise<boolean> {
  let retriedBill: AdminBill | null = null;
  const res = await mutateOutboxLockedAsync(current => {
    const target = (current.rejectedBills || []).find(r => r.bill.id === billId);
    if (!target) return null;
    retriedBill = target.bill;
    const nextRejected = (current.rejectedBills || []).filter(r => r.bill.id !== billId);
    const nextBills = [...current.bills.filter(b => b.id !== billId), target.bill];
    return { ...current, bills: nextBills, rejectedBills: nextRejected };
  });
  if (!res.ok || !retriedBill) return false;
  const store = loadAdminStore();
  saveAdminStore({
    ...store,
    bills: store.bills.map(b =>
      b.id === billId ? { ...b, syncStatus: 'pending' as const, syncError: undefined } : b
    )
  });
  return true;
}

export async function dismissRejectedBill(billId: string): Promise<boolean> {
  return (await mutateOutboxLockedAsync(current => {
    const existing = current.rejectedBills || [];
    if (!existing.some(r => r.bill.id === billId)) return null;
    return {
      ...current,
      rejectedBills: existing.filter(r => r.bill.id !== billId)
    };
  })).ok;
}

export async function enqueuePendingBill(bill: AdminBill): Promise<boolean> {
  const payloadHash = computeBillPayloadIdentity(bill);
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
      payloadHash
    };
    return {
      ...current,
      nextGeneration: Math.max(current.nextGeneration || 0, nextGen),
      bills: [...current.bills.filter(b => b.id !== bill.id), queuedBill],
      rejectedBills: (current.rejectedBills || []).filter(r => r.bill.id !== bill.id)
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
  if (identity.role !== 'Administrator' && op.ownerShopId && identity.shopId && op.ownerShopId !== identity.shopId) {
    return false;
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

export async function syncOfflineData(): Promise<{ synced: number; remaining: number }> {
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
      if (afterDelta.pendingAdminStore && (afterDelta.deltaOps || []).length === 0 && !authRequiredState) {
        const curId = getApiSessionIdentity();
        const ownerMismatch = Boolean(
          afterDelta.pendingAdminStoreOwner &&
          (!curId || afterDelta.pendingAdminStoreOwner.toUpperCase() !== curId.username.toUpperCase())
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

      // 3. Push any pending Shop POS bills (quarantine 4xx failures; match exact submitted generation/hash on cleanup)
      const billOutbox = readOutbox();
      if (billOutbox.bills.length > 0 && !authRequiredState) {
        const snapshotBills = [...billOutbox.bills];
        const submittedMetaById = new Map<string, { generation: number; payloadHash: string; operationId: string }>(
          snapshotBills.map(b => [
            b.id,
            {
              generation: b.syncGeneration || 0,
              payloadHash: b.payloadHash || computeBillPayloadIdentity(b),
              operationId: b.operationId || ''
            }
          ])
        );
        const syncedMap = new Map<string, { generation: number; payloadHash: string; operationId: string }>();
        const rejectedMap = new Map<string, RejectedOutboxBill>();

        try {
          const res = await syncBatchToApi({ bills: snapshotBills });
          if (typeof res?.storeRevision === 'number') {
            setPersistedStoreRevision(res.storeRevision);
          }
          (res.syncedBillIds || []).forEach(id => {
            const m = submittedMetaById.get(id);
            if (m) syncedMap.set(id, m);
          });
        } catch (batchErr) {
          if (batchErr instanceof ApiError && batchErr.status === 401) {
            authRequiredState = true;
            hadFailure = true;
          } else {
            for (const bill of snapshotBills) {
              try {
                const singleRes = await syncBatchToApi({ bills: [bill] });
                if (typeof singleRes?.storeRevision === 'number') {
                  setPersistedStoreRevision(singleRes.storeRevision);
                }
                (singleRes.syncedBillIds || []).forEach(id => {
                  const m = submittedMetaById.get(id);
                  if (m) syncedMap.set(id, m);
                });
              } catch (singleErr) {
                hadFailure = true;
                if (singleErr instanceof ApiError && singleErr.status === 401) {
                  authRequiredState = true;
                  break;
                }
                if (singleErr instanceof ApiError && singleErr.status >= 400 && singleErr.status < 500) {
                  const m = submittedMetaById.get(bill.id);
                  rejectedMap.set(bill.id, {
                    bill,
                    generation: m?.generation ?? 0,
                    payloadHash: m?.payloadHash ?? computeBillPayloadIdentity(bill),
                    operationId: m?.operationId ?? '',
                    error: singleErr.message || `Rejected by server (HTTP ${singleErr.status})`,
                    status: singleErr.status,
                    rejectedAt: new Date().toISOString()
                  });
                }
              }
            }
          }
        }

        syncedCount += syncedMap.size;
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

        await mutateOutboxLockedAsync(current => {
          const remainingBills = current.bills.filter(b => {
            const ackMeta = syncedMap.get(b.id);
            if (ackMeta && isExactQueuedMatch(b, ackMeta)) return false;
            const rejMeta = rejectedMap.get(b.id);
            if (rejMeta && isExactQueuedMatch(b, rejMeta)) return false;
            return true;
          });
          // Only mark exact-generation bills in rejectedBills if a newer update isn't superseding it in remainingBills
          const acceptedRejections = Array.from(rejectedMap.values()).filter(
            rej => !remainingBills.some(b => b.id === rej.bill.id)
          );
          const existingRejected = (current.rejectedBills || []).filter(r => {
            const ackMeta = syncedMap.get(r.bill.id);
            if (ackMeta) return false;
            if (acceptedRejections.some(nr => nr.bill.id === r.bill.id)) return false;
            return true;
          });
          return {
            ...current,
            bills: remainingBills,
            rejectedBills: [...existingRejected, ...acceptedRejections]
          };
        });

        const latestQueuedIds = new Set(readOutbox().bills.map(b => b.id));
        const store = loadAdminStore();
        let changed = false;
        const nextBills = store.bills.map(b => {
          // Never mark store bill synced or rejected if a newer generation is still waiting in outbox.bills!
          if (latestQueuedIds.has(b.id)) {
            return b;
          }
          if (syncedMap.has(b.id) && (b.syncStatus !== 'synced' || b.syncError)) {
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

      // 4. Pull latest Cloud catalog only if NO unresolved Admin changes remain AND snapshot is monotonic
      if (!hasPendingAdminSync() && getPendingOutboxCount() === 0 && !authRequiredState) {
        try {
          const revBeforeCatalog = getPersistedStoreRevision();
          const catRes = await fetchCatalogFromApi();
          const acceptCatalog = canAcceptServerSnapshot({
            currentRevision: getPersistedStoreRevision(),
            incomingRevision: catRes?.storeRevision,
            requestEpoch: 0,
            currentEpoch: getPersistedStoreRevision() !== revBeforeCatalog ? 1 : 0,
            hasPendingLocalMutations: hasPendingAdminSync() || getPendingOutboxCount() > 0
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
              ...(catRes.catalog.company ? { company: catRes.catalog.company } : {})
            };
            if (saveAdminStore(merged)) {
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
