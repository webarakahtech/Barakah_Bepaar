import {
  AdminDeltaAction,
  ApiError,
  BARAKAH_AUTH_REQUIRED_EVENT,
  checkAndEnforceActiveAuthExpiry,
  fetchCatalogFromApi,
  getApiSessionIdentity,
  getApiToken,
  isAuthRevalidationNeeded,
  isDevLoginFallbackAllowed,
  isOfflineAuthorizationExpired,
  markAuthRevalidationNeeded,
  pullChangesFromApi,
  pushOperationsToApi,
  reconcileOperationsFromApi,
  revalidateServerAuth
} from './apiClient';
import type {
  AdminBill,
  AdminStoreData
} from './shopStore';

export type DesktopSqliteOutboxStatus =
  | 'pending'
  | 'syncing'
  | 'committed'
  | 'rejected'
  | 'outcome_unknown';

export interface DesktopSqliteScope {
  username: string;
  role: 'Administrator' | 'User';
  shopId?: string;
  deviceId?: string;
  viewShopProfit?: boolean;
}

export interface DesktopSqliteOutboxRow {
  localSeq: number;
  operationId: string;
  opType: string;
  ownerUsername: string;
  ownerLevel: 'Administrator' | 'User';
  ownerShopId: string;
  deviceId: string;
  payload: Record<string, unknown>;
  fingerprint: string;
  contractVersion: string;
  schemaVersion: number;
  status: DesktopSqliteOutboxStatus;
  baseRevision: number | null;
  serverRevision: number | null;
  retryCount: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

const DEVICE_ID_STORAGE_KEY = 'barakah_desktop_device_id_v1';
const LEGACY_OUTBOX_STORAGE_KEY = 'barakah_sync_outbox_v1';
const SYNC_EVENT_NAME = 'barakah:sync-state';
const STORE_SYNCED_EVENT_NAME = 'barakah:store-synced';
const STORE_REV_STORAGE_KEY = 'barakah_store_revision_v1';

const SUPPORTED_PHASE6_DELTA_OPS = new Set<string>([
  'purchase_inward',
  'allocate_stock',
  'return_to_hq',
  'shop_transfer',
  'collect_udhar',
  'cancel_return_bill',
  'vendor_payment',
  'record_pos_event',
  'upsert_customer',
  'upsert_product',
  'upsert_shop_rates',
  'stock_adjust',
  'upsert_staff_allocation',
  'upsert_eb_config',
  'record_eb_bill',
  'pay_eb_bill'
]);

interface DesktopOutboxCacheSnapshot {
  hydrated: boolean;
  cutoverActive: boolean;
  entries: DesktopSqliteOutboxRow[];
  lastPulledRevision: number;
  lastAckedRevision: number;
}

let desktopOutboxCache: DesktopOutboxCacheSnapshot = {
  hydrated: false,
  cutoverActive: false,
  entries: [],
  lastPulledRevision: 0,
  lastAckedRevision: 0
};

let desktopSqliteMutex: Promise<unknown> = Promise.resolve();
let activeDesktopSyncPromise: Promise<{ synced: number; remaining: number }> | null = null;
let desktopSyncInProgress = false;
let desktopAuthRequired = false;

function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = desktopSqliteMutex.then(task, task);
  desktopSqliteMutex = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function getBarakahDb() {
  if (typeof window === 'undefined') return undefined;
  return window.barakahDb;
}

export function hasSqliteDesktopBridge(): boolean {
  const db = getBarakahDb();
  return Boolean(
    db &&
      typeof db.recordLocalBill === 'function' &&
      typeof db.listOutbox === 'function' &&
      typeof db.getCatalogSnapshot === 'function'
  );
}

export function getOrCreateDesktopDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && /^[A-Za-z0-9._:-]{3,64}$/.test(existing.trim())) {
      return existing.trim();
    }
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()
        : Math.random().toString(36).slice(2, 10).toUpperCase();
    const generated = `BB-POS-${rand}`.slice(0, 64);
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return 'BB-POS-LOCAL';
  }
}

export function resolveDesktopAuthScope(
  fallback?: { username?: string; role?: 'Administrator' | 'User'; shopId?: string } | null
): DesktopSqliteScope | null {
  const identity = getApiSessionIdentity();
  const username = identity?.username || fallback?.username;
  const role = identity?.role || fallback?.role;
  const shopId = identity?.shopId || fallback?.shopId || (role === 'Administrator' ? 'Central' : undefined);
  if (!username || !role) return null;
  if (role === 'User' && !shopId) return null;
  return {
    username: username.trim().toUpperCase(),
    role,
    shopId: shopId || 'Central',
    deviceId: getOrCreateDesktopDeviceId(),
    viewShopProfit: role === 'Administrator' || Boolean(identity?.permissions?.viewShopProfit)
  };
}

function emitDesktopSyncState(): void {
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAME));
  }
}

function persistLocalRevisionKey(rev: number | null | undefined): void {
  if (typeof rev !== 'number' || !Number.isFinite(rev) || rev < 1) return;
  try {
    const current = Number(localStorage.getItem(STORE_REV_STORAGE_KEY) || '0');
    const normalized = Math.floor(rev);
    if (!Number.isFinite(current) || normalized >= current) {
      localStorage.setItem(STORE_REV_STORAGE_KEY, String(normalized));
    }
  } catch {}
}

export function isDesktopSyncInProgress(): boolean {
  return desktopSyncInProgress;
}

export function getActiveDesktopSyncPromise(): Promise<{ synced: number; remaining: number }> | null {
  return activeDesktopSyncPromise;
}

export function isDesktopAuthRequired(): boolean {
  return desktopAuthRequired;
}

export function setDesktopAuthRequired(flag: boolean): void {
  desktopAuthRequired = flag;
}

export function isDesktopSqliteActiveAndCutOver(): boolean {
  return hasSqliteDesktopBridge() && desktopOutboxCache.cutoverActive;
}

export function isDesktopOutboxCacheHydrated(): boolean {
  return desktopOutboxCache.hydrated;
}

function isRowVisibleToCurrentScope(row: DesktopSqliteOutboxRow): boolean {
  const scope = resolveDesktopAuthScope();
  if (!scope) return false;
  if (scope.role === 'Administrator') return true;
  return (
    row.ownerUsername.toUpperCase() === scope.username.toUpperCase() &&
    row.ownerShopId === (scope.shopId || '')
  );
}

export function getDesktopOutboxCountsSnapshot(): {
  pendingCount: number;
  rejectedCount: number;
  outcomeUnknownCount: number;
} {
  let pendingCount = 0;
  let rejectedCount = 0;
  let outcomeUnknownCount = 0;
  for (const row of desktopOutboxCache.entries) {
    if (!isRowVisibleToCurrentScope(row)) continue;
    if (row.status === 'pending' || row.status === 'syncing') pendingCount += 1;
    else if (row.status === 'rejected') rejectedCount += 1;
    else if (row.status === 'outcome_unknown') outcomeUnknownCount += 1;
  }
  return { pendingCount, rejectedCount, outcomeUnknownCount };
}

export function getDesktopRejectedBillsSnapshot(): Array<{
  bill: AdminBill;
  generation: number;
  payloadHash: string;
  operationId: string;
  error: string;
  status: number;
  rejectedAt: string;
  opStatus: 'rejected';
  ownerUsername: string;
  ownerLevel: string;
  ownerShopId: string;
}> {
  return desktopOutboxCache.entries
    .filter((r) => isRowVisibleToCurrentScope(r) && r.opType === 'pos_bill' && r.status === 'rejected')
    .map((r) => ({
      bill: r.payload as unknown as AdminBill,
      generation: r.localSeq,
      payloadHash: r.fingerprint,
      operationId: r.operationId,
      error: r.lastError || `Rejected by server (HTTP ${r.lastHttpStatus ?? 409})`,
      status: r.lastHttpStatus ?? 409,
      rejectedAt: r.updatedAt || r.createdAt,
      opStatus: 'rejected' as const,
      ownerUsername: r.ownerUsername,
      ownerLevel: r.ownerLevel,
      ownerShopId: r.ownerShopId
    }));
}

export function getDesktopRejectedDeltaOpsSnapshot(): Array<{
  operationId: string;
  generation: number;
  payloadHash: string;
  action: AdminDeltaAction;
  data: Record<string, unknown>;
  status: 'rejected';
  attempts: number;
  lastError?: string;
  lastHttpStatus?: number;
  createdAt: string;
  ownerUsername: string;
  ownerLevel: string;
  ownerShopId: string;
}> {
  return desktopOutboxCache.entries
    .filter((r) => isRowVisibleToCurrentScope(r) && r.opType !== 'pos_bill' && r.status === 'rejected')
    .map((r) => ({
      operationId: r.operationId,
      generation: r.localSeq,
      payloadHash: r.fingerprint,
      action: r.opType as AdminDeltaAction,
      data: r.payload,
      status: 'rejected' as const,
      attempts: r.retryCount,
      lastError: r.lastError ?? undefined,
      lastHttpStatus: r.lastHttpStatus ?? undefined,
      createdAt: r.createdAt,
      ownerUsername: r.ownerUsername,
      ownerLevel: r.ownerLevel,
      ownerShopId: r.ownerShopId
    }));
}

export function getDesktopOutcomeUnknownOpsSnapshot(): Array<{
  operationId: string;
  generation: number;
  payloadHash: string;
  action: AdminDeltaAction;
  data: Record<string, unknown>;
  status: 'outcome_unknown';
  attempts: number;
  lastError?: string;
  lastHttpStatus?: number;
  createdAt: string;
  ownerUsername: string;
  ownerLevel: string;
  ownerShopId: string;
}> {
  return desktopOutboxCache.entries
    .filter((r) => isRowVisibleToCurrentScope(r) && r.status === 'outcome_unknown')
    .map((r) => ({
      operationId: r.operationId,
      generation: r.localSeq,
      payloadHash: r.fingerprint,
      action: (r.opType === 'pos_bill'
        ? 'record_pos_event'
        : r.opType) as AdminDeltaAction,
      data: r.payload,
      status: 'outcome_unknown' as const,
      attempts: r.retryCount,
      lastError:
        r.opType === 'pos_bill'
          ? `Invoice ${(r.payload as { billNo?: string }).billNo || r.operationId}: ${r.lastError || 'Awaiting server receipt verification'}`
          : (r.lastError ?? undefined),
      lastHttpStatus: r.lastHttpStatus ?? undefined,
      createdAt: r.createdAt,
      ownerUsername: r.ownerUsername,
      ownerLevel: r.ownerLevel,
      ownerShopId: r.ownerShopId
    }));
}

export async function refreshDesktopOutboxCache(
  explicitScope?: DesktopSqliteScope | null
): Promise<DesktopOutboxCacheSnapshot> {
  const db = getBarakahDb();
  const scope = explicitScope || resolveDesktopAuthScope();
  if (!db || !scope) return desktopOutboxCache;

  const [entries, checkpoints, cutover] = await Promise.all([
    db.listOutbox(scope, { includeCommitted: false, limit: 1000 }),
    db.getSyncCheckpoints(scope, { deviceId: scope.deviceId }),
    db.getBrowserMigrationCutoverStatus()
  ]);

  let lastPulledRevision = desktopOutboxCache.lastPulledRevision;
  let lastAckedRevision = desktopOutboxCache.lastAckedRevision;
  for (const cp of checkpoints || []) {
    if (Number.isFinite(cp.lastPulledRevision) && cp.lastPulledRevision > lastPulledRevision) {
      lastPulledRevision = cp.lastPulledRevision;
    }
    if (Number.isFinite(cp.lastAckedRevision) && cp.lastAckedRevision > lastAckedRevision) {
      lastAckedRevision = cp.lastAckedRevision;
    }
  }

  desktopOutboxCache = {
    hydrated: true,
    cutoverActive: Boolean(cutover?.cutoverActive),
    entries: Array.isArray(entries) ? (entries as DesktopSqliteOutboxRow[]) : [],
    lastPulledRevision,
    lastAckedRevision
  };

  const counts = getDesktopOutboxCountsSnapshot();
  if (typeof window !== 'undefined' && window.barakahFs?.reportOutboxStatus) {
    void window.barakahFs.reportOutboxStatus(counts).catch(() => {});
  }
  emitDesktopSyncState();
  return desktopOutboxCache;
}

export async function mirrorCatalogSnapshotToDesktopSqlite(
  store: Pick<
    AdminStoreData,
    | 'products'
    | 'customers'
    | 'taxSlabs'
    | 'baseUnits'
    | 'posFinancialConfig'
    | 'company'
    | 'shifts'
    | 'expenses'
    | 'staffAdvances'
    | 'shopRentConfigs'
    | 'shopRentPayments'
    | 'ebConfigs'
    | 'ebBills'
    | 'staffAllocations'
    | 'staffSalarySettlements'
  >,
  storeRevision?: number | null
): Promise<void> {
  const db = getBarakahDb();
  if (!db) return;

  // Never let a catalog mirror clobber un-synced local stock balances while pending/syncing/unknown outbox ops exist
  const hasActiveLocalOps = desktopOutboxCache.entries.some(
    (e) => e.status === 'pending' || e.status === 'syncing' || e.status === 'outcome_unknown'
  );
  if (hasActiveLocalOps) {
    return;
  }

  await db.upsertCatalogSnapshot({
    products: Array.isArray(store.products) ? store.products : [],
    customers: Array.isArray(store.customers) ? store.customers : [],
    taxSlabs: Array.isArray(store.taxSlabs) ? store.taxSlabs : [],
    baseUnits: Array.isArray(store.baseUnits) ? store.baseUnits : [],
    ...(Array.isArray(store.shifts) ? { shifts: store.shifts } : {}),
    ...(Array.isArray(store.expenses) ? { expenses: store.expenses } : {}),
    ...(Array.isArray(store.staffAdvances) ? { staffAdvances: store.staffAdvances } : {}),
    ...(Array.isArray(store.shopRentConfigs) ? { shopRentConfigs: store.shopRentConfigs } : {}),
    ...(Array.isArray(store.shopRentPayments) ? { shopRentPayments: store.shopRentPayments } : {}),
    ...(Array.isArray(store.ebConfigs) ? { ebConfigs: store.ebConfigs } : {}),
    ...(Array.isArray(store.ebBills) ? { ebBills: store.ebBills } : {}),
    ...(Array.isArray(store.staffAllocations) ? { staffAllocations: store.staffAllocations } : {}),
    ...(Array.isArray(store.staffSalarySettlements) ? { staffSalarySettlements: store.staffSalarySettlements } : {}),
    ...(store.posFinancialConfig ? { posFinancialConfig: store.posFinancialConfig } : {}),
    ...(store.company ? { company: store.company } : {}),
    ...(typeof storeRevision === 'number' && Number.isFinite(storeRevision)
      ? { storeRevision: Math.max(0, Math.floor(storeRevision)) }
      : {})
  });
}

function buildMigrationCatalogFromStore(store: AdminStoreData): Record<string, unknown> {
  const shopStocks: Array<{ shopId: string; productId: string; qty: number }> = [];
  for (const p of store.products || []) {
    if (!p?.id || !p.shopStocks) continue;
    for (const [sid, qty] of Object.entries(p.shopStocks)) {
      shopStocks.push({ shopId: sid, productId: p.id, qty: Number(qty || 0) });
    }
  }
  return {
    products: store.products || [],
    customers: store.customers || [],
    taxSlabs: store.taxSlabs || [],
    baseUnits: store.baseUnits || [],
    shopStocks
  };
}

export async function ensureDesktopBrowserCutover(
  scope: DesktopSqliteScope,
  storeLoader: () => AdminStoreData
): Promise<void> {
  const db = getBarakahDb();
  if (!db) return;

  const cutover = await db.getBrowserMigrationCutoverStatus();
  if (cutover.cutoverActive) {
    desktopOutboxCache.cutoverActive = true;
    return;
  }

  let rawOutbox = '';
  try {
    rawOutbox = localStorage.getItem(LEGACY_OUTBOX_STORAGE_KEY) || '';
  } catch {
    rawOutbox = '';
  }

  const currentStore = storeLoader();
  // Ensure master products/customers/tax slabs exist before importing legacy browser outbox entries
  await db.upsertCatalogSnapshot({
    ...buildMigrationCatalogFromStore(currentStore),
    ...(currentStore.posFinancialConfig ? { posFinancialConfig: currentStore.posFinancialConfig } : {}),
    ...(currentStore.company ? { company: currentStore.company } : {})
  });

  // Never clears localStorage['barakah_sync_outbox_v1']; writes backup & cutover ledger atomically
  await db.executeBrowserMigration(
    {
      outboxRaw:
        rawOutbox ||
        JSON.stringify({
          _rev: 0,
          bills: [],
          rejectedBills: [],
          deltaOps: []
        }),
      catalog: buildMigrationCatalogFromStore(currentStore),
      sourceOrigin: typeof window !== 'undefined' ? window.location.origin : 'app://barakah'
    },
    { fallbackActor: scope }
  );

  desktopOutboxCache.cutoverActive = true;
}

export async function recoverInterruptedDesktopSyncOps(scope: DesktopSqliteScope): Promise<void> {
  const db = getBarakahDb();
  if (!db) return;
  const syncingRows = await db.listOutbox(scope, { status: 'syncing', includeCommitted: false, limit: 500 });
  for (const row of syncingRows || []) {
    if (scope.role === 'User' && (row.ownerUsername !== scope.username || row.ownerShopId !== scope.shopId)) {
      continue;
    }
    try {
      await db.transitionOutboxStatus(scope, row.operationId, 'outcome_unknown', {
        incrementRetry: true,
        lastError: 'Interrupted before server acknowledgement; verifying receipt before retry.'
      });
    } catch {
      // ignore if another flow transitioned it already
    }
  }
}

export async function bootstrapDesktopSqliteForSession(
  scope: DesktopSqliteScope,
  storeHooks: {
    loadStore: () => AdminStoreData;
    saveStore: (next: AdminStoreData) => boolean;
    hydrateDefaults: (raw: AdminStoreData) => AdminStoreData;
  }
): Promise<{ storeRevision: number; hydratedFromSqlite: boolean }> {
  return runSerialized(async () => {
    const db = getBarakahDb();
    if (!db) return { storeRevision: 0, hydratedFromSqlite: false };

    await ensureDesktopBrowserCutover(scope, storeHooks.loadStore);
    await recoverInterruptedDesktopSyncOps(scope);
    await refreshDesktopOutboxCache(scope);

    const sqlSnap = await db.getCatalogSnapshot(scope);
    let hydratedFromSqlite = false;
    if (sqlSnap && Array.isArray(sqlSnap.products) && sqlSnap.products.length > 0) {
      const current = storeHooks.loadStore();
      const pendingOrRejectedSqlBills = (sqlSnap.bills || []) as AdminBill[];
      const seenBillIds = new Set(pendingOrRejectedSqlBills.map((b) => b.id));
      const mergedBills = [
        ...pendingOrRejectedSqlBills,
        ...(current.bills || []).filter((b) => !seenBillIds.has(b.id))
      ];
      const merged = storeHooks.hydrateDefaults({
        ...current,
        products: sqlSnap.products as AdminStoreData['products'],
        customers:
          Array.isArray(sqlSnap.customers) && sqlSnap.customers.length > 0
            ? (sqlSnap.customers as AdminStoreData['customers'])
            : current.customers,
        taxSlabs:
          Array.isArray(sqlSnap.taxSlabs) && sqlSnap.taxSlabs.length > 0
            ? (sqlSnap.taxSlabs as AdminStoreData['taxSlabs'])
            : current.taxSlabs,
        baseUnits:
          Array.isArray(sqlSnap.baseUnits) && sqlSnap.baseUnits.length > 0
            ? (sqlSnap.baseUnits as AdminStoreData['baseUnits'])
            : current.baseUnits,
        ...(Array.isArray((sqlSnap as Record<string, unknown>).shifts) && ((sqlSnap as Record<string, unknown>).shifts as unknown[]).length > 0
          ? { shifts: (sqlSnap as Record<string, unknown>).shifts as AdminStoreData['shifts'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).expenses) && ((sqlSnap as Record<string, unknown>).expenses as unknown[]).length > 0
          ? { expenses: (sqlSnap as Record<string, unknown>).expenses as AdminStoreData['expenses'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).staffAdvances) && ((sqlSnap as Record<string, unknown>).staffAdvances as unknown[]).length > 0
          ? { staffAdvances: (sqlSnap as Record<string, unknown>).staffAdvances as AdminStoreData['staffAdvances'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).shopRentConfigs) && ((sqlSnap as Record<string, unknown>).shopRentConfigs as unknown[]).length > 0
          ? { shopRentConfigs: (sqlSnap as Record<string, unknown>).shopRentConfigs as AdminStoreData['shopRentConfigs'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).shopRentPayments) && ((sqlSnap as Record<string, unknown>).shopRentPayments as unknown[]).length > 0
          ? { shopRentPayments: (sqlSnap as Record<string, unknown>).shopRentPayments as AdminStoreData['shopRentPayments'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).ebConfigs) && ((sqlSnap as Record<string, unknown>).ebConfigs as unknown[]).length > 0
          ? { ebConfigs: (sqlSnap as Record<string, unknown>).ebConfigs as AdminStoreData['ebConfigs'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).ebBills) && ((sqlSnap as Record<string, unknown>).ebBills as unknown[]).length > 0
          ? { ebBills: (sqlSnap as Record<string, unknown>).ebBills as AdminStoreData['ebBills'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).staffAllocations) && ((sqlSnap as Record<string, unknown>).staffAllocations as unknown[]).length > 0
          ? { staffAllocations: (sqlSnap as Record<string, unknown>).staffAllocations as AdminStoreData['staffAllocations'] }
          : {}),
        ...(Array.isArray((sqlSnap as Record<string, unknown>).staffSalarySettlements) && ((sqlSnap as Record<string, unknown>).staffSalarySettlements as unknown[]).length > 0
          ? { staffSalarySettlements: (sqlSnap as Record<string, unknown>).staffSalarySettlements as AdminStoreData['staffSalarySettlements'] }
          : {}),
        bills: mergedBills,
        ...(sqlSnap.posFinancialConfig
          ? { posFinancialConfig: sqlSnap.posFinancialConfig as unknown as AdminStoreData['posFinancialConfig'] }
          : {}),
        ...(sqlSnap.company ? { company: sqlSnap.company as unknown as AdminStoreData['company'] } : {})
      });
      if (storeHooks.saveStore(merged)) {
        hydratedFromSqlite = true;
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT_NAME, { detail: merged }));
        }
      }
      if (sqlSnap.storeRevision > 0) {
        persistLocalRevisionKey(sqlSnap.storeRevision);
      }
    }

    return {
      storeRevision: sqlSnap?.storeRevision || 0,
      hydratedFromSqlite
    };
  });
}

export async function recordDesktopLocalBill(
  bill: AdminBill,
  storeLoader: () => AdminStoreData
): Promise<{
  ok: boolean;
  operationId?: string;
  fingerprint?: string;
  localSeq?: number;
  error?: string;
}> {
  const db = getBarakahDb();
  if (!db) return { ok: false, error: 'SQLite bridge not initialized.' };

  const scope = resolveDesktopAuthScope();
  if (!scope) {
    return {
      ok: false,
      error: 'Authentication scope unavailable. Sign in again to save bill locally.'
    };
  }

  return runSerialized(async () => {
    try {
      await ensureDesktopBrowserCutover(scope, storeLoader);
      const revRaw = Number(localStorage.getItem(STORE_REV_STORAGE_KEY) || '0');
      const baseRevision = Number.isFinite(revRaw) && revRaw > 0 ? Math.floor(revRaw) : null;

      // Ensure referenced products exist in SQLite catalog before inserting bill transaction
      const readinessSnap = await db.getCatalogSnapshot(scope);
      if (!readinessSnap || !Array.isArray(readinessSnap.products) || readinessSnap.products.length === 0) {
        const curStore = storeLoader();
        await db.upsertCatalogSnapshot({
          ...buildMigrationCatalogFromStore(curStore),
          ...(curStore.posFinancialConfig ? { posFinancialConfig: curStore.posFinancialConfig } : {}),
          ...(curStore.company ? { company: curStore.company } : {}),
          ...(baseRevision !== null ? { storeRevision: baseRevision } : {})
        });
      }

      const payload: Record<string, unknown> = {
        ...bill,
        ...(baseRevision !== null ? { baseRevision } : {}),
        deviceId: scope.deviceId
      };
      const result = await db.recordLocalBill(scope, payload);
      if (!result || result.ok === false) {
        const errMsg =
          (result && typeof result === 'object' && 'error' in result && typeof (result as { error?: unknown }).error === 'string'
            ? (result as { error: string }).error
            : undefined) || 'Failed to commit bill to SQLite.';
        return { ok: false, error: errMsg };
      }
      await refreshDesktopOutboxCache(scope);
      return {
        ok: true,
        operationId: result.operationId,
        fingerprint: result.fingerprint,
        localSeq: result.localSeq
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to commit bill to SQLite.';
      return { ok: false, error: msg };
    }
  });
}

export async function enqueueDesktopDeltaOp(
  action: AdminDeltaAction,
  data: Record<string, unknown>,
  operationId: string,
  storeLoader: () => AdminStoreData
): Promise<{ ok: boolean; handledBySqlite: boolean; operationId: string; error?: string }> {
  const db = getBarakahDb();
  if (!db || !SUPPORTED_PHASE6_DELTA_OPS.has(action)) {
    return { ok: false, handledBySqlite: false, operationId };
  }
  const scope = resolveDesktopAuthScope();
  if (!scope) {
    return {
      ok: false,
      handledBySqlite: true,
      operationId,
      error: 'Authentication required before queuing operation.'
    };
  }
  return runSerialized(async () => {
    try {
      await ensureDesktopBrowserCutover(scope, storeLoader);
      const revRaw = Number(localStorage.getItem(STORE_REV_STORAGE_KEY) || '0');
      const baseRevision = Number.isFinite(revRaw) && revRaw > 0 ? Math.floor(revRaw) : null;
      await db.enqueueDeltaOp(scope, {
        operationId,
        opType: action,
        payload: data,
        shopId: scope.shopId,
        deviceId: scope.deviceId,
        baseRevision
      });
      await refreshDesktopOutboxCache(scope);
      return { ok: true, handledBySqlite: true, operationId };
    } catch (err) {
      return {
        ok: false,
        handledBySqlite: true,
        operationId,
        error: err instanceof Error ? err.message : 'Failed to save operation in local SQLite.'
      };
    }
  });
}

function buildAllowlistedServerReceipt(
  operationId: string,
  opType: string,
  receipt: {
    operationType?: string;
    entityId?: string;
    storeRevision?: number;
    committedAt?: string;
    result?: Record<string, unknown>;
  } | undefined,
  fallbackStoreRevision: number,
  fingerprint?: string
): Record<string, unknown> {
  return {
    operationId,
    operationType: receipt?.operationType || opType,
    entityId: receipt?.entityId || '',
    storeRevision: receipt?.storeRevision ?? fallbackStoreRevision,
    ...(receipt?.committedAt ? { committedAt: receipt.committedAt } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    result: receipt?.result && typeof receipt.result === 'object' ? receipt.result : {}
  };
}

function updateStoreBillSyncStatus(
  storeHooks: { loadStore: () => AdminStoreData; saveStore: (next: AdminStoreData) => boolean },
  operationId: string,
  billId: string | undefined,
  syncStatus: 'pending' | 'synced' | 'rejected' | 'outcome_unknown',
  syncError?: string
): void {
  try {
    const store = storeHooks.loadStore();
    let changed = false;
    const nextBills = (store.bills || []).map((b) => {
      const matched =
        (b.operationId && b.operationId === operationId) || (billId && b.id === billId);
      if (!matched) return b;
      if (b.syncStatus === syncStatus && (b.syncError || undefined) === syncError) return b;
      changed = true;
      return {
        ...b,
        syncStatus,
        ...(syncError ? { syncError } : { syncError: undefined })
      };
    });
    if (changed) {
      storeHooks.saveStore({ ...store, bills: nextBills });
    }
  } catch {}
}

export async function runDesktopHybridSync(
  options: { forceAuthCheck?: boolean } = {},
  storeHooks: {
    loadStore: () => AdminStoreData;
    saveStore: (next: AdminStoreData) => boolean;
    hydrateDefaults: (raw: AdminStoreData) => AdminStoreData;
  }
): Promise<{ synced: number; remaining: number }> {
  const db = getBarakahDb();
  if (!db) return { synced: 0, remaining: 0 };
  if (activeDesktopSyncPromise) return activeDesktopSyncPromise;

  const exp = checkAndEnforceActiveAuthExpiry();
  if (exp.expired) {
    desktopAuthRequired = true;
    await refreshDesktopOutboxCache();
    emitDesktopSyncState();
    return { synced: 0, remaining: getDesktopOutboxCountsSnapshot().pendingCount };
  }

  const scope = resolveDesktopAuthScope();
  if (!scope) {
    desktopAuthRequired = true;
    emitDesktopSyncState();
    return { synced: 0, remaining: getDesktopOutboxCountsSnapshot().pendingCount };
  }

  const token = getApiToken();
  if (!token) {
    const identity = getApiSessionIdentity();
    if (isDevLoginFallbackAllowed() && !identity) {
      return { synced: 0, remaining: getDesktopOutboxCountsSnapshot().pendingCount };
    }
    if (identity?.authMode === 'offline_grant' && !isOfflineAuthorizationExpired(identity)) {
      const probe = await revalidateServerAuth({ force: Boolean(options.forceAuthCheck) });
      if (!probe.ok && probe.reason === 'network_unavailable') {
        emitDesktopSyncState();
        return { synced: 0, remaining: getDesktopOutboxCountsSnapshot().pendingCount };
      }
    }
    desktopAuthRequired = true;
    markAuthRevalidationNeeded();
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, {
          detail: { status: 401, message: 'Authentication required to synchronize pending operations.' }
        })
      );
    }
    emitDesktopSyncState();
    return { synced: 0, remaining: getDesktopOutboxCountsSnapshot().pendingCount };
  }

  const identityNow = getApiSessionIdentity();
  if (
    options.forceAuthCheck ||
    isAuthRevalidationNeeded() ||
    identityNow?.authMode === 'offline_grant'
  ) {
    const reval = await revalidateServerAuth({ force: Boolean(options.forceAuthCheck) });
    if (!reval.ok) {
      if (reval.reason === 'auth_required') {
        desktopAuthRequired = true;
      }
      emitDesktopSyncState();
      return { synced: 0, remaining: getDesktopOutboxCountsSnapshot().pendingCount };
    }
  }

  activeDesktopSyncPromise = runSerialized(async () => {
    desktopSyncInProgress = true;
    desktopAuthRequired = false;
    emitDesktopSyncState();

    let syncedCount = 0;
    let hadFailure = false;

    try {
      await ensureDesktopBrowserCutover(scope, storeHooks.loadStore);
      await recoverInterruptedDesktopSyncOps(scope);

      // Step 1: Reconcile any outcome_unknown ops strictly before dispatching POST pushes
      const unknownRows = (await db.listOutbox(scope, {
        status: 'outcome_unknown',
        includeCommitted: false,
        limit: 200
      })) as DesktopSqliteOutboxRow[];

      const ownedUnknown = unknownRows.filter((r) => isRowVisibleToCurrentScope(r));
      if (ownedUnknown.length > 0) {
        try {
          const recRes = await reconcileOperationsFromApi(
            ownedUnknown.map((r) => r.operationId),
            scope.role === 'User' ? scope.shopId : undefined
          );
          if (typeof recRes?.storeRevision === 'number') {
            persistLocalRevisionKey(recRes.storeRevision);
          }
          for (const row of ownedUnknown) {
            const receipt = recRes?.receipts?.[row.operationId];
            if (receipt?.found) {
              await db.recordServerReceipt(
                scope,
                buildAllowlistedServerReceipt(
                  row.operationId,
                  row.opType,
                  receipt,
                  recRes.storeRevision,
                  row.fingerprint
                )
              );
              updateStoreBillSyncStatus(
                storeHooks,
                row.operationId,
                String((row.payload as { id?: string }).id || ''),
                'synced'
              );
              syncedCount += 1;
            } else if (receipt && receipt.found === false) {
              await db.transitionOutboxStatus(scope, row.operationId, 'pending', {
                verifiedNotCommitted: true,
                lastError: null
              });
            }
          }
        } catch (recErr) {
          hadFailure = true;
          if (recErr instanceof ApiError && (recErr.status === 401 || recErr.status === 403)) {
            desktopAuthRequired = true;
            if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
              window.dispatchEvent(
                new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, {
                  detail: { status: recErr.status, message: recErr.message }
                })
              );
            }
          }
        }
      }

      // Step 2: Push pending operations in strict ascending localSeq order
      if (!desktopAuthRequired) {
        const pendingRows = (await db.listOutbox(scope, {
          status: 'pending',
          includeCommitted: false,
          limit: 200
        })) as DesktopSqliteOutboxRow[];

        const ownedPending = pendingRows
          .filter((r) => isRowVisibleToCurrentScope(r))
          .sort((a, b) => a.localSeq - b.localSeq);

        if (ownedPending.length > 0) {
          const deviceId = scope.deviceId || getOrCreateDesktopDeviceId();
          const markedSyncing: DesktopSqliteOutboxRow[] = [];

          for (const row of ownedPending) {
            await db.transitionOutboxStatus(scope, row.operationId, 'syncing', {});
            markedSyncing.push(row);
          }

          try {
            const pushRes = await pushOperationsToApi(
              deviceId,
              markedSyncing.map((r) => ({
                operationId: r.operationId,
                opType: r.opType,
                localSeq: r.localSeq,
                deviceId: r.deviceId || deviceId,
                fingerprint: r.fingerprint,
                payload: r.payload
              }))
            );

            if (typeof pushRes?.storeRevision === 'number') {
              persistLocalRevisionKey(pushRes.storeRevision);
            }

            const resultsByOpId = new Map((pushRes?.results || []).map((item) => [item.operationId, item]));
            for (const row of markedSyncing) {
              const item = resultsByOpId.get(row.operationId);
              const billId = String((row.payload as { id?: string }).id || '');
              if (!item) {
                hadFailure = true;
                await db.transitionOutboxStatus(scope, row.operationId, 'outcome_unknown', {
                  incrementRetry: true,
                  lastError: 'Server push response omitted operation result; receipt verification required.'
                });
                updateStoreBillSyncStatus(
                  storeHooks,
                  row.operationId,
                  billId,
                  'outcome_unknown',
                  'Awaiting server receipt verification'
                );
                continue;
              }

              if (item.status === 'committed' || item.status === 'duplicate') {
                await db.recordServerReceipt(scope, {
                  operationId: row.operationId,
                  operationType: row.opType,
                  entityId: item.receipt?.entityId || billId || row.operationId,
                  storeRevision: item.receipt?.storeRevision ?? pushRes.storeRevision,
                  committedAt: item.receipt?.committedAt || pushRes.serverTime,
                  fingerprint: row.fingerprint,
                  result: item.receipt?.result || {}
                });
                updateStoreBillSyncStatus(storeHooks, row.operationId, billId, 'synced');
                syncedCount += 1;
              } else if (item.httpStatus >= 500 || item.httpStatus === 0) {
                hadFailure = true;
                await db.transitionOutboxStatus(scope, row.operationId, 'outcome_unknown', {
                  incrementRetry: true,
                  lastHttpStatus: item.httpStatus,
                  lastError: item.error || 'Server error during operation push; verify receipt before retrying.'
                });
                updateStoreBillSyncStatus(
                  storeHooks,
                  row.operationId,
                  billId,
                  'outcome_unknown',
                  item.error || 'Verify server receipt before retrying'
                );
              } else {
                hadFailure = true;
                const rejMsg = item.error || `Rejected (${item.errorCode || `HTTP ${item.httpStatus}`})`;
                await db.transitionOutboxStatus(scope, row.operationId, 'rejected', {
                  incrementRetry: true,
                  lastHttpStatus: item.httpStatus,
                  lastError: rejMsg
                });
                updateStoreBillSyncStatus(storeHooks, row.operationId, billId, 'rejected', rejMsg);
              }
            }
          } catch (pushErr) {
            hadFailure = true;
            const status = pushErr instanceof ApiError ? pushErr.status : 0;
            const errMsg = pushErr instanceof Error ? pushErr.message : 'Push interrupted';
            if (status === 401 || status === 403) {
              desktopAuthRequired = true;
              for (const row of markedSyncing) {
                await db.transitionOutboxStatus(scope, row.operationId, 'pending', {
                  lastHttpStatus: status,
                  lastError: 'Session expired or unauthorized; sign in online to retry.'
                });
              }
              markAuthRevalidationNeeded();
              if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                window.dispatchEvent(
                  new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, {
                    detail: { status, message: errMsg }
                  })
                );
              }
            } else {
              // Network timeout/drop/5xx leaves commit outcome unknown -> recover safely via reconcile_operations
              for (const row of markedSyncing) {
                await db.transitionOutboxStatus(scope, row.operationId, 'outcome_unknown', {
                  incrementRetry: true,
                  lastHttpStatus: status,
                  lastError: errMsg
                });
                updateStoreBillSyncStatus(
                  storeHooks,
                  row.operationId,
                  String((row.payload as { id?: string }).id || ''),
                  'outcome_unknown',
                  errMsg
                );
              }
            }
          }
        }
      }

      // Step 3: Pull incremental server changes (preserving any un-synced local stock balances & rejected evidence)
      if (!desktopAuthRequired) {
        try {
          const checkpoints = await db.getSyncCheckpoints(scope, { deviceId: scope.deviceId });
          const sinceRev = checkpoints.reduce(
            (maxRev, cp) => Math.max(maxRev, Number(cp.lastPulledRevision || 0)),
            0
          );
          const pullRes = await pullChangesFromApi(sinceRev, scope.deviceId);
          if (pullRes.resetRequired) {
            const countsNow = await db.getOutboxCounts(scope);
            const hasPendingOrUnknown =
              countsNow.pendingCount + countsNow.syncingCount + countsNow.outcomeUnknownCount > 0;
            if (!hasPendingOrUnknown) {
              const catRes = await fetchCatalogFromApi();
              if (catRes?.catalog) {
                await db.upsertCatalogSnapshot({
                  products: catRes.catalog.products || [],
                  customers: catRes.catalog.customers || [],
                  taxSlabs: catRes.catalog.taxSlabs || [],
                  baseUnits: catRes.catalog.baseUnits || [],
                  ...(Array.isArray(catRes.catalog.shifts) ? { shifts: catRes.catalog.shifts } : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).expenses)
                    ? { expenses: (catRes.catalog as Record<string, unknown>).expenses }
                    : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).staffAdvances)
                    ? { staffAdvances: (catRes.catalog as Record<string, unknown>).staffAdvances }
                    : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).shopRentConfigs)
                    ? { shopRentConfigs: (catRes.catalog as Record<string, unknown>).shopRentConfigs }
                    : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).shopRentPayments)
                    ? { shopRentPayments: (catRes.catalog as Record<string, unknown>).shopRentPayments }
                    : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).ebConfigs)
                    ? { ebConfigs: (catRes.catalog as Record<string, unknown>).ebConfigs }
                    : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).ebBills)
                    ? { ebBills: (catRes.catalog as Record<string, unknown>).ebBills }
                    : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).staffAllocations)
                    ? { staffAllocations: (catRes.catalog as Record<string, unknown>).staffAllocations }
                    : {}),
                  ...(Array.isArray((catRes.catalog as Record<string, unknown>).staffSalarySettlements)
                    ? { staffSalarySettlements: (catRes.catalog as Record<string, unknown>).staffSalarySettlements }
                    : {}),
                  ...(catRes.catalog.posFinancialConfig
                    ? { posFinancialConfig: catRes.catalog.posFinancialConfig }
                    : {}),
                  ...(catRes.catalog.company ? { company: catRes.catalog.company } : {}),
                  ...(typeof catRes.storeRevision === 'number'
                    ? { storeRevision: catRes.storeRevision }
                    : {})
                });
                await db.updateSyncCheckpoint(scope, {
                  deviceId: scope.deviceId,
                  lastPulledRevision: Number(catRes.storeRevision || pullRes.storeRevision || 0),
                  lastSyncedAt: catRes.serverTime || pullRes.serverTime
                });
                persistLocalRevisionKey(catRes.storeRevision);
                const cur = storeHooks.loadStore();
                const merged = storeHooks.hydrateDefaults({
                  ...cur,
                  shops: catRes.catalog.shops || cur.shops,
                  categories: catRes.catalog.categories || cur.categories,
                  taxSlabs: catRes.catalog.taxSlabs || cur.taxSlabs,
                  products: catRes.catalog.products || cur.products,
                  customers: catRes.catalog.customers || cur.customers,
                  ...(catRes.catalog.baseUnits ? { baseUnits: catRes.catalog.baseUnits } : {}),
                  ...(catRes.catalog.posFinancialConfig
                    ? { posFinancialConfig: catRes.catalog.posFinancialConfig }
                    : {}),
                  ...(catRes.catalog.company ? { company: catRes.catalog.company } : {})
                });
                if (storeHooks.saveStore(merged) && typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT_NAME, { detail: merged }));
                }
              }
            }
          } else {
            await db.applyPullChanges(scope, {
              storeRevision: pullRes.storeRevision,
              deviceId: scope.deviceId,
              serverTime: pullRes.serverTime,
              changes: pullRes.changes || {},
              ...(pullRes.deleted ? { deleted: pullRes.deleted } : {})
            });
            persistLocalRevisionKey(pullRes.storeRevision);
            if ((pullRes.changedEntities || []).length > 0) {
              const sqlSnap = await db.getCatalogSnapshot(scope);
              const cur = storeHooks.loadStore();
              const sqlBills = (sqlSnap.bills || []) as AdminBill[];
              const seenIds = new Set(sqlBills.map((b) => b.id));
              const merged = storeHooks.hydrateDefaults({
                ...cur,
                products:
                  sqlSnap.products.length > 0
                    ? (sqlSnap.products as AdminStoreData['products'])
                    : cur.products,
                customers:
                  sqlSnap.customers.length > 0
                    ? (sqlSnap.customers as AdminStoreData['customers'])
                    : cur.customers,
                taxSlabs:
                  sqlSnap.taxSlabs.length > 0
                    ? (sqlSnap.taxSlabs as AdminStoreData['taxSlabs'])
                    : cur.taxSlabs,
                baseUnits:
                  sqlSnap.baseUnits.length > 0
                    ? (sqlSnap.baseUnits as AdminStoreData['baseUnits'])
                    : cur.baseUnits,
                ...(Array.isArray((sqlSnap as Record<string, unknown>).shifts) && ((sqlSnap as Record<string, unknown>).shifts as unknown[]).length > 0
                  ? { shifts: (sqlSnap as Record<string, unknown>).shifts as AdminStoreData['shifts'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).expenses) && ((sqlSnap as Record<string, unknown>).expenses as unknown[]).length > 0
                  ? { expenses: (sqlSnap as Record<string, unknown>).expenses as AdminStoreData['expenses'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).staffAdvances) && ((sqlSnap as Record<string, unknown>).staffAdvances as unknown[]).length > 0
                  ? { staffAdvances: (sqlSnap as Record<string, unknown>).staffAdvances as AdminStoreData['staffAdvances'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).shopRentConfigs) && ((sqlSnap as Record<string, unknown>).shopRentConfigs as unknown[]).length > 0
                  ? { shopRentConfigs: (sqlSnap as Record<string, unknown>).shopRentConfigs as AdminStoreData['shopRentConfigs'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).shopRentPayments) && ((sqlSnap as Record<string, unknown>).shopRentPayments as unknown[]).length > 0
                  ? { shopRentPayments: (sqlSnap as Record<string, unknown>).shopRentPayments as AdminStoreData['shopRentPayments'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).ebConfigs) && ((sqlSnap as Record<string, unknown>).ebConfigs as unknown[]).length > 0
                  ? { ebConfigs: (sqlSnap as Record<string, unknown>).ebConfigs as AdminStoreData['ebConfigs'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).ebBills) && ((sqlSnap as Record<string, unknown>).ebBills as unknown[]).length > 0
                  ? { ebBills: (sqlSnap as Record<string, unknown>).ebBills as AdminStoreData['ebBills'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).staffAllocations) && ((sqlSnap as Record<string, unknown>).staffAllocations as unknown[]).length > 0
                  ? { staffAllocations: (sqlSnap as Record<string, unknown>).staffAllocations as AdminStoreData['staffAllocations'] }
                  : {}),
                ...(Array.isArray((sqlSnap as Record<string, unknown>).staffSalarySettlements) && ((sqlSnap as Record<string, unknown>).staffSalarySettlements as unknown[]).length > 0
                  ? { staffSalarySettlements: (sqlSnap as Record<string, unknown>).staffSalarySettlements as AdminStoreData['staffSalarySettlements'] }
                  : {}),
                bills: [...sqlBills, ...(cur.bills || []).filter((b) => !seenIds.has(b.id))],
                ...(sqlSnap.posFinancialConfig
                  ? { posFinancialConfig: sqlSnap.posFinancialConfig as unknown as AdminStoreData['posFinancialConfig'] }
                  : {}),
                ...(sqlSnap.company ? { company: sqlSnap.company as unknown as AdminStoreData['company'] } : {})
              });
              if (storeHooks.saveStore(merged) && typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT_NAME, { detail: merged }));
              }
            }
          }
        } catch (pullErr) {
          hadFailure = true;
          if (pullErr instanceof ApiError && pullErr.status === 401) {
            desktopAuthRequired = true;
          }
        }
      }

      await refreshDesktopOutboxCache(scope);
      const countsAfter = getDesktopOutboxCountsSnapshot();
      if (
        !hadFailure &&
        !desktopAuthRequired &&
        countsAfter.pendingCount === 0 &&
        countsAfter.rejectedCount === 0 &&
        countsAfter.outcomeUnknownCount === 0
      ) {
        try {
          localStorage.setItem('barakah_last_sync_v1', new Date().toISOString());
        } catch {}
      }
      return { synced: syncedCount, remaining: countsAfter.pendingCount };
    } finally {
      desktopSyncInProgress = false;
      activeDesktopSyncPromise = null;
      emitDesktopSyncState();
    }
  });

  return activeDesktopSyncPromise;
}

export async function reconcileOrRetryDesktopOp(
  operationId: string,
  storeHooks: {
    loadStore: () => AdminStoreData;
    saveStore: (next: AdminStoreData) => boolean;
    hydrateDefaults: (raw: AdminStoreData) => AdminStoreData;
  }
): Promise<{ ok: boolean; recoveredFromReceipt?: boolean; error?: string }> {
  const db = getBarakahDb();
  const scope = resolveDesktopAuthScope();
  if (!db || !scope) {
    return { ok: false, error: 'Desktop SQLite scope unavailable.' };
  }

  return runSerialized(async () => {
    try {
      const recRes = await reconcileOperationsFromApi(
        [operationId],
        scope.role === 'User' ? scope.shopId : undefined
      );
      const receipt = recRes?.receipts?.[operationId];
      if (receipt?.found) {
        const rev = receipt.storeRevision ?? recRes.storeRevision;
        persistLocalRevisionKey(rev);
        await db.recordServerReceipt(
          scope,
          buildAllowlistedServerReceipt(
            operationId,
            receipt.operationType || 'pos_bill',
            receipt,
            recRes.storeRevision
          )
        );
        updateStoreBillSyncStatus(storeHooks, operationId, undefined, 'synced');
        await refreshDesktopOutboxCache(scope);
        return { ok: true, recoveredFromReceipt: true };
      }
      // Explicitly verified absent on server -> transition outcome_unknown or rejected -> pending
      const rows = (await db.listOutbox(scope, { includeCommitted: true, limit: 500 })) as DesktopSqliteOutboxRow[];
      const target = rows.find((r) => r.operationId === operationId);
      if (target?.status === 'outcome_unknown') {
        await db.transitionOutboxStatus(scope, operationId, 'pending', { verifiedNotCommitted: true, lastError: null });
      } else if (target?.status === 'rejected') {
        await db.transitionOutboxStatus(scope, operationId, 'pending', { explicitAuthorizedResolution: true, lastError: null });
      }
      await refreshDesktopOutboxCache(scope);
      const syncRes = await runDesktopHybridSync({ forceAuthCheck: false }, storeHooks);
      await refreshDesktopOutboxCache(scope);
      const afterRows = (await db.listOutbox(scope, { includeCommitted: true, limit: 500 })) as DesktopSqliteOutboxRow[];
      const updated = afterRows.find((r) => r.operationId === operationId);
      if (updated && (updated.status === 'rejected' || updated.status === 'outcome_unknown')) {
        return { ok: false, error: updated.lastError || 'Server rejected operation again.' };
      }
      return { ok: syncRes.synced > 0 || updated?.status === 'committed', recoveredFromReceipt: false };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Verification failed.' };
    }
  });
}

export async function retryRejectedDesktopBillOrOp(
  operationId: string,
  storeHooks: {
    loadStore: () => AdminStoreData;
    saveStore: (next: AdminStoreData) => boolean;
    hydrateDefaults: (raw: AdminStoreData) => AdminStoreData;
  }
): Promise<boolean> {
  const db = getBarakahDb();
  const scope = resolveDesktopAuthScope();
  if (!db || !scope) return false;
  try {
    await db.transitionOutboxStatus(scope, operationId, 'pending', {
      explicitAuthorizedResolution: true,
      lastError: null
    });
    updateStoreBillSyncStatus(storeHooks, operationId, undefined, 'pending');
    await refreshDesktopOutboxCache(scope);
    return true;
  } catch {
    return false;
  }
}

