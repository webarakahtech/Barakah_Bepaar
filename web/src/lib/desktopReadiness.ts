export type InitialSyncStatus = 'idle' | 'syncing' | 'ready' | 'error';

const CATALOG_SYNC_READY_KEY = 'barakah_initial_sync_ready_v1';

export interface UnresolvedOpCounts {
  pendingOutbox: number;
  rejectedOutbox: number;
  outcomeUnknown: number;
  pendingAdminSync?: boolean;
}

export interface SwitchGuardResult {
  allowed: boolean;
  reason?: string;
  unresolvedCount: number;
}

export interface ShopActivationReadiness {
  ready: boolean;
  reason: 'ADMIN_EXEMPT' | 'SYNCED' | 'DEV_FALLBACK' | 'SYNC_IN_PROGRESS' | 'INITIAL_SYNC_FAILED';
  message?: string;
}

export function markCatalogSyncReadyForSession(username?: string | null, shopId?: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      CATALOG_SYNC_READY_KEY,
      JSON.stringify({
        username: (username || '').trim().toUpperCase(),
        shopId: (shopId || '').trim(),
        syncedAt: new Date().toISOString()
      })
    );
  } catch {
    // Non-fatal in private browsing or restricted environments
  }
}

export function clearCatalogSyncReadyForSession(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(CATALOG_SYNC_READY_KEY);
  } catch {
    // Ignore storage removal errors
  }
}

export function isCatalogSyncReadyForSession(username?: string | null, shopId?: string | null): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = localStorage.getItem(CATALOG_SYNC_READY_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { username?: string; shopId?: string } | null;
    if (!parsed || typeof parsed !== 'object') return false;
    const expectedUser = (username || '').trim().toUpperCase();
    const expectedShop = (shopId || '').trim();
    if (expectedUser && parsed.username && parsed.username !== expectedUser) return false;
    if (expectedShop && parsed.shopId && parsed.shopId !== expectedShop) return false;
    return true;
  } catch {
    return false;
  }
}

export function countUnresolvedOfflineOps(counts: UnresolvedOpCounts): number {
  return (
    Math.max(0, Number(counts.pendingOutbox) || 0) +
    Math.max(0, Number(counts.rejectedOutbox) || 0) +
    Math.max(0, Number(counts.outcomeUnknown) || 0) +
    (counts.pendingAdminSync ? 1 : 0)
  );
}

export function canSwitchBackendOrAccount(
  params: UnresolvedOpCounts & {
    currentOrigin?: string | null;
    nextOrigin?: string | null;
    currentUsername?: string | null;
    nextUsername?: string | null;
  }
): SwitchGuardResult {
  const unresolvedCount = countUnresolvedOfflineOps(params);
  if (unresolvedCount === 0) {
    return { allowed: true, unresolvedCount: 0 };
  }

  const curOrigin = (params.currentOrigin || '').trim().toLowerCase();
  const nextOrigin = (params.nextOrigin || '').trim().toLowerCase();
  if (curOrigin && nextOrigin && curOrigin !== nextOrigin) {
    return {
      allowed: false,
      unresolvedCount,
      reason: `Cannot change backend server (${curOrigin} -> ${nextOrigin}) while ${unresolvedCount} unresolved offline operation(s) remain queued or unverified. Sync or resolve them first.`
    };
  }

  const curUser = (params.currentUsername || '').trim().toUpperCase();
  const nextUser = (params.nextUsername || '').trim().toUpperCase();
  if (curUser && nextUser && curUser !== nextUser) {
    return {
      allowed: false,
      unresolvedCount,
      reason: `Cannot switch account from ${curUser} to ${nextUser} while ${unresolvedCount} unresolved offline operation(s) remain queued or unverified.`
    };
  }

  return { allowed: true, unresolvedCount };
}

export function evaluateShopActivationReadiness(params: {
  role?: string | null;
  storeRevision: number | null;
  catalogSynced?: boolean;
  initialSyncStatus: InitialSyncStatus;
  initialSyncError?: string | null;
  isDevFallbackAllowed: boolean;
  isElectron: boolean;
  hasApiIdentity: boolean;
}): ShopActivationReadiness {
  if (params.role === 'Administrator') {
    return { ready: true, reason: 'ADMIN_EXEMPT' };
  }

  if (
    (typeof params.storeRevision === 'number' && Number.isFinite(params.storeRevision) && params.storeRevision >= 0) ||
    Boolean(params.catalogSynced)
  ) {
    return { ready: true, reason: 'SYNCED' };
  }

  if (params.isDevFallbackAllowed && !params.hasApiIdentity && !params.isElectron) {
    return { ready: true, reason: 'DEV_FALLBACK' };
  }

  if (params.initialSyncStatus === 'error') {
    return {
      ready: false,
      reason: 'INITIAL_SYNC_FAILED',
      message:
        (params.initialSyncError || '').trim() ||
        'Initial shop catalog sync failed before POS activation. Verify server connection and retry.'
    };
  }

  return {
    ready: false,
    reason: 'SYNC_IN_PROGRESS',
    message: 'Syncing assigned shop catalog and permissions from server before unlocking Classic POS...'
  };
}
