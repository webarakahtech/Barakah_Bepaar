import { AdminBill, AdminStoreData } from './shopStore';
import { createAllPermissions, UserAccount, UserLevel, UserPermissions } from './userStore';

const API_TOKEN_KEY = 'barakah_api_token_v1';
const API_IDENTITY_KEY = 'barakah_api_identity_v1';

export const BARAKAH_AUTH_REQUIRED_EVENT = 'barakah:auth-required';
export const BARAKAH_AUTH_VALIDATED_EVENT = 'barakah:auth-validated';

export interface AuthSessionIdentity {
  username: string;
  role: UserLevel;
  shopId?: string;
  expiresAt?: string;
  canViewFinancialCosts?: boolean;
  authMode?: 'api' | 'offline_grant';
  permissions?: UserPermissions;
  grantExpiresAt?: string;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Tab-scoped sessionStorage prevents Admin and SHOP1 tabs in the same browser profile
// from silently overwriting each other's credentials.
function tokenStorage(): Storage {
  return sessionStorage;
}

export function getApiToken(): string | null {
  try {
    return tokenStorage().getItem(API_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getApiSessionIdentity(): AuthSessionIdentity | null {
  try {
    const raw = tokenStorage().getItem(API_IDENTITY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.username === 'string' && typeof parsed.role === 'string') {
      return parsed as AuthSessionIdentity;
    }
    return null;
  } catch {
    return null;
  }
}

export function setApiSessionIdentity(identity: AuthSessionIdentity | null): void {
  try {
    if (identity) {
      tokenStorage().setItem(API_IDENTITY_KEY, JSON.stringify(identity));
    } else {
      tokenStorage().removeItem(API_IDENTITY_KEY);
    }
  } catch {}
}

function clearApiBearerTokenOnly(): void {
  try {
    tokenStorage().removeItem(API_TOKEN_KEY);
    localStorage.removeItem(API_TOKEN_KEY);
  } catch {}
}

export function setApiToken(token: string | null): void {
  try {
    if (token) {
      tokenStorage().setItem(API_TOKEN_KEY, token);
      // Clear any legacy origin-shared token so tabs remain strictly isolated
      localStorage.removeItem(API_TOKEN_KEY);
    } else {
      tokenStorage().removeItem(API_TOKEN_KEY);
      tokenStorage().removeItem(API_IDENTITY_KEY);
      localStorage.removeItem(API_TOKEN_KEY);
      sessionStorage.removeItem(API_TOKEN_KEY);
      sessionStorage.removeItem(API_IDENTITY_KEY);
    }
  } catch {}
}

let authRevalidationNeeded = false;
let activeRevalidationPromise: Promise<RevalidateAuthResult> | null = null;
let activeRevalidationToken: string | null = null;

function parseAuthTimestampMs(raw?: string | null): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalizedIso = trimmed.includes('T')
    ? trimmed
    : /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
  const ms = Date.parse(normalizedIso);
  return Number.isFinite(ms) ? ms : null;
}

export function getNextAuthExpiryTimestampMs(
  identity: AuthSessionIdentity | null = getApiSessionIdentity()
): number | null {
  if (!identity) return null;
  const candidates: number[] = [];
  const grantExp = parseAuthTimestampMs(identity.grantExpiresAt);
  if (grantExp !== null) candidates.push(grantExp);
  const tokenExp = parseAuthTimestampMs(identity.expiresAt);
  if (tokenExp !== null) candidates.push(tokenExp);
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

/**
 * Single shared source of truth for offline/active session authorization expiry (`AUTH-EXP-01`).
 * - `offline_grant` requires a valid finite `grantExpiresAt` strictly greater than `nowMs`.
 * - `api` sessions expire when `expiresAt` has elapsed OR when disconnected/revalidation-needed
 *   past `grantExpiresAt` (or malformed timestamps).
 */
export function isOfflineAuthorizationExpired(
  identity: AuthSessionIdentity | null = getApiSessionIdentity(),
  nowMs: number = Date.now()
): boolean {
  if (!identity) return true;

  if (identity.authMode === 'offline_grant') {
    const grantExpMs = parseAuthTimestampMs(identity.grantExpiresAt);
    if (grantExpMs === null || grantExpMs <= nowMs) {
      return true;
    }
    if (identity.expiresAt !== undefined) {
      const tokenExpMs = parseAuthTimestampMs(identity.expiresAt);
      if (tokenExpMs === null || tokenExpMs <= nowMs) {
        return true;
      }
    }
    return false;
  }

  if (identity.expiresAt !== undefined) {
    const tokenExpMs = parseAuthTimestampMs(identity.expiresAt);
    if (tokenExpMs === null || tokenExpMs <= nowMs) {
      return true;
    }
  }

  if (identity.grantExpiresAt !== undefined) {
    const grantExpMs = parseAuthTimestampMs(identity.grantExpiresAt);
    if (grantExpMs === null) {
      return true;
    }
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const hasToken = Boolean(getApiToken());
    if (grantExpMs <= nowMs && (isOffline || !hasToken || authRevalidationNeeded)) {
      return true;
    }
  }

  return false;
}

export function checkAndEnforceActiveAuthExpiry(nowMs: number = Date.now()): {
  expired: boolean;
  message?: string;
} {
  const identity = getApiSessionIdentity();
  if (!identity && isDevLoginFallbackAllowed()) {
    return { expired: false };
  }
  if (!identity) {
    let hasLoggedUser = false;
    try {
      hasLoggedUser = Boolean(tokenStorage().getItem('barakah_user'));
    } catch {}
    if (!hasLoggedUser && !authRevalidationNeeded) {
      return { expired: false };
    }
    const message =
      'Session authorization is missing or expired. Pending local transactions are safely preserved. Please sign in online to continue.';
    clearApiBearerTokenOnly();
    markAuthRevalidationNeeded();
    dispatchAuthEvent(BARAKAH_AUTH_REQUIRED_EVENT, { status: 401, message });
    return { expired: true, message };
  }

  if (!isOfflineAuthorizationExpired(identity, nowMs)) {
    return { expired: false };
  }

  const message =
    identity.authMode === 'offline_grant'
      ? 'Offline authorization grant has expired. Pending local transactions are safely preserved. Please sign in online to continue.'
      : 'Session or offline authorization has expired. Pending local transactions are safely preserved. Please sign in online to continue.';
  clearApiBearerTokenOnly();
  markAuthRevalidationNeeded();
  dispatchAuthEvent(BARAKAH_AUTH_REQUIRED_EVENT, { status: 401, message });
  return { expired: true, message };
}

export function markAuthRevalidationNeeded(): void {
  authRevalidationNeeded = true;
}

export function clearAuthRevalidationNeeded(): void {
  authRevalidationNeeded = false;
}

export function isAuthRevalidationNeeded(): boolean {
  if (authRevalidationNeeded) return true;
  const identity = getApiSessionIdentity();
  if (!identity) return false;
  if (identity.authMode === 'offline_grant') return true;
  const expMs = parseAuthTimestampMs(identity.expiresAt);
  if (expMs !== null && expMs <= Date.now()) {
    return true;
  }
  return false;
}

export function establishOfflineSessionIdentity(grant: OfflineAuthorizationGrant): void {
  setApiToken(null);
  setApiSessionIdentity({
    username: grant.username,
    role: grant.role,
    shopId: grant.shopId,
    canViewFinancialCosts: grant.canViewFinancialCosts,
    permissions: grant.permissions,
    grantExpiresAt: grant.expiresAt,
    authMode: 'offline_grant'
  });
  markAuthRevalidationNeeded();
}

export function isElectronRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.isElectron === true || window.electronAPI?.isElectron === true) {
    return true;
  }
  if (typeof navigator !== 'undefined' && /\bElectron\/\d+/i.test(navigator.userAgent || '')) {
    return true;
  }
  return false;
}

/**
 * Development credential fallback is strictly restricted to explicit Vite development
 * builds running in a standard browser on localhost/127.0.0.1.
 * Compiled/packaged Electron builds (http://127.0.0.1:41731..41735), vite preview,
 * and production web builds MUST NEVER inherit this fallback.
 */
export function isDevLoginFallbackAllowed(): boolean {
  if (!import.meta.env.DEV || import.meta.env.PROD || import.meta.env.MODE !== 'development') {
    return false;
  }
  if (typeof window === 'undefined' || isElectronRuntime()) {
    return false;
  }
  const h = window.location.hostname;
  return h === 'localhost' || h === '127.0.0.1';
}

function dispatchAuthEvent(name: string, detail?: Record<string, unknown>): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    }
  } catch {}
}

async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getApiToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined)
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const controller = typeof AbortController !== 'undefined' && !options.signal ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 30_000) : null;

  let res: Response;
  try {
    res = await fetch(path, {
      ...options,
      headers,
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new ApiError(408, 'Request timed out waiting for server confirmation', 'TIMEOUT');
    }
    throw new ApiError(0, 'Network error contacting backend API', 'NETWORK_ERROR');
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }

  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(res.status, 'Invalid non-JSON response from API', 'INVALID_RESPONSE');
  }

  if (!res.ok || json?.ok === false) {
    const errMsg = json?.error || `Request failed (${res.status})`;
    const isAuthEndpoint =
      path.includes('/api/auth.php?action=login') || path.includes('/api/auth.php?action=logout');
    const isCurrentSessionToken = token === getApiToken();
    if (res.status === 401 && !isAuthEndpoint && isCurrentSessionToken) {
      markAuthRevalidationNeeded();
      dispatchAuthEvent(BARAKAH_AUTH_REQUIRED_EVENT, { status: 401, message: errMsg });
    }
    if (res.status === 403 && /disabled/i.test(String(errMsg)) && isCurrentSessionToken) {
      const id = getApiSessionIdentity();
      if (id?.username) {
        revokeCachedOfflineCredential(id.username);
      }
      if (!isAuthEndpoint) {
        markAuthRevalidationNeeded();
        dispatchAuthEvent(BARAKAH_AUTH_REQUIRED_EVENT, { status: 403, message: errMsg });
      }
    }
    throw new ApiError(res.status, errMsg, json?.code);
  }

  return json as T;
}

export interface ServerOfflineGrantBundle {
  offlineGrantAvailable?: boolean;
  offlineGrant?: OfflineAuthorizationGrant;
  offlineGrantCanonical?: string;
  offlineGrantHmac?: string;
  offlineGrantSig?: string;
  offlineGrantPubKeyJwk?: JsonWebKey;
}

export interface LoginApiResult extends ServerOfflineGrantBundle {
  token: string;
  expiresAt: string;
  user: { username: string; role: UserLevel; shopId?: string; canViewFinancialCosts?: boolean };
  permissions: UserPermissions;
  canViewFinancialCosts?: boolean;
}

export interface MeApiResult extends ServerOfflineGrantBundle {
  user: { username: string; role: UserLevel; shopId?: string; canViewFinancialCosts?: boolean };
  permissions: UserPermissions;
  canViewFinancialCosts?: boolean;
}

export async function loginWithApi(
  username: string,
  password: string,
  loginMode: 'admin' | 'shop'
): Promise<LoginApiResult> {
  const res = await apiRequest<LoginApiResult>('/api/auth.php?action=login', {
    method: 'POST',
    body: JSON.stringify({ username, password, loginMode })
  });
  setApiToken(res.token);
  activeRevalidationPromise = null;
  activeRevalidationToken = null;
  const canViewCosts =
    typeof res.canViewFinancialCosts === 'boolean'
      ? res.canViewFinancialCosts
      : typeof res.user.canViewFinancialCosts === 'boolean'
        ? res.user.canViewFinancialCosts
        : res.user.role === 'Administrator';
  setApiSessionIdentity({
    username: res.user.username,
    role: res.user.role,
    shopId: res.user.shopId,
    expiresAt: res.expiresAt,
    grantExpiresAt: res.offlineGrant?.expiresAt,
    canViewFinancialCosts: canViewCosts,
    authMode: 'api',
    permissions: res.permissions
  });
  clearAuthRevalidationNeeded();
  dispatchAuthEvent(BARAKAH_AUTH_VALIDATED_EVENT, {
    username: res.user.username,
    role: res.user.role,
    shopId: res.user.shopId
  });
  return res;
}

export async function fetchMeApi(): Promise<MeApiResult> {
  return apiRequest<MeApiResult>('/api/auth.php?action=me', { method: 'GET' });
}

export type RevalidateAuthResult =
  | { ok: true; me: MeApiResult }
  | { ok: false; status: number; reason: 'auth_required' | 'network_unavailable'; message: string };

/**
 * Revalidates server authorization before replaying pending offline operations on reconnect.
 * Clears invalid/revoked Bearer tokens while preserving pending offline outbox records intact.
 */
export async function revalidateServerAuth(options?: { force?: boolean }): Promise<RevalidateAuthResult> {
  const currentTokenNow = getApiToken();
  if (
    activeRevalidationPromise &&
    !options?.force &&
    activeRevalidationToken === currentTokenNow
  ) {
    return activeRevalidationPromise;
  }
  const runToken = currentTokenNow;
  const run = async (): Promise<RevalidateAuthResult> => {
    try {
      const token = getApiToken();
      if (!token) {
        const identity = getApiSessionIdentity();
        if (
          identity?.authMode === 'offline_grant' &&
          !isOfflineAuthorizationExpired(identity)
        ) {
          try {
            await checkHealthFromApi();
            // Backend IS reachable on reconnect -> require online re-authentication before syncing
          } catch (healthErr) {
            const st = healthErr instanceof ApiError ? healthErr.status : 0;
            const code = healthErr instanceof ApiError ? healthErr.code : undefined;
            const backendUnreachable =
              st === 0 ||
              st === 408 ||
              st === 502 ||
              st === 503 ||
              st === 504 ||
              code === 'NETWORK_ERROR' ||
              code === 'TIMEOUT' ||
              code === 'INVALID_RESPONSE' ||
              code === 'DESKTOP_BACKEND_UNREACHABLE' ||
              code === 'DESKTOP_BACKEND_TIMEOUT' ||
              code === 'DESKTOP_NO_BACKEND';
            if (backendUnreachable) {
              markAuthRevalidationNeeded();
              return {
                ok: false,
                status: st,
                reason: 'network_unavailable',
                message: 'Backend unreachable; continuing in verified offline mode.'
              };
            }
          }
        }
        markAuthRevalidationNeeded();
        dispatchAuthEvent(BARAKAH_AUTH_REQUIRED_EVENT, {
          status: 401,
          message: 'Authentication required to resume cloud sync.'
        });
        return {
          ok: false,
          status: 401,
          reason: 'auth_required',
          message: 'Authentication required to resume cloud sync.'
        };
      }

      const me = await fetchMeApi();
      // If active session was logged out, cleared, or locally expired while /me was in flight,
      // do not let the stale in-flight /me response unlock or override the expired state.
      if (getApiToken() !== token) {
        markAuthRevalidationNeeded();
        return {
          ok: false,
          status: 401,
          reason: 'auth_required',
          message: 'Session changed or expired during revalidation.'
        };
      }
      const prevIdentity = getApiSessionIdentity();
      const canViewCosts =
        typeof me.canViewFinancialCosts === 'boolean'
          ? me.canViewFinancialCosts
          : typeof me.user.canViewFinancialCosts === 'boolean'
            ? me.user.canViewFinancialCosts
            : me.user.role === 'Administrator';
      const nextIdentity: AuthSessionIdentity = {
        username: me.user.username,
        role: me.user.role,
        shopId: me.user.shopId,
        expiresAt: prevIdentity?.expiresAt,
        grantExpiresAt: me.offlineGrant?.expiresAt ?? prevIdentity?.grantExpiresAt,
        canViewFinancialCosts: canViewCosts,
        authMode: 'api',
        permissions: me.permissions
      };
      if (isOfflineAuthorizationExpired(nextIdentity)) {
        const exp = checkAndEnforceActiveAuthExpiry();
        return {
          ok: false,
          status: 401,
          reason: 'auth_required',
          message: exp.message || 'Session or offline authorization has expired. Please sign in online to continue.'
        };
      }
      setApiSessionIdentity(nextIdentity);
      if (me.offlineGrant || me.offlineGrantAvailable === false) {
        await refreshCachedOfflineGrant(me);
      }
      clearAuthRevalidationNeeded();
      dispatchAuthEvent(BARAKAH_AUTH_VALIDATED_EVENT, {
        username: me.user.username,
        role: me.user.role,
        shopId: me.user.shopId,
        permissions: me.permissions,
        canViewFinancialCosts: canViewCosts
      });
      return { ok: true, me };
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        if (getApiToken() !== runToken) {
          return {
            ok: false,
            status: err.status,
            reason: 'auth_required',
            message: 'Session changed during revalidation.'
          };
        }
        if (err.status === 403 && /disabled/i.test(err.message)) {
          const prevId = getApiSessionIdentity();
          if (prevId?.username) {
            revokeCachedOfflineCredential(prevId.username);
          }
        }
        // Clear invalid token cleanly WITHOUT wiping localStorage['barakah_sync_outbox_v1']
        setApiToken(null);
        markAuthRevalidationNeeded();
        dispatchAuthEvent(BARAKAH_AUTH_REQUIRED_EVENT, { status: err.status, message: err.message });
        return {
          ok: false,
          status: err.status,
          reason: 'auth_required',
          message: err.message
        };
      }
      const status = err instanceof ApiError ? err.status : 0;
      const msg = err instanceof Error ? err.message : 'Unable to revalidate session.';
      if (getApiToken() === runToken) {
        markAuthRevalidationNeeded();
      }
      return {
        ok: false,
        status,
        reason: 'network_unavailable',
        message: msg
      };
    } finally {
      if (activeRevalidationToken === runToken) {
        activeRevalidationPromise = null;
        activeRevalidationToken = null;
      }
    }
  };

  activeRevalidationToken = runToken;
  activeRevalidationPromise = run();
  return activeRevalidationPromise;
}

export async function logoutApi(): Promise<void> {
  const tokenToRevoke = getApiToken();
  clearAuthRevalidationNeeded();
  activeRevalidationPromise = null;
  activeRevalidationToken = null;
  setApiToken(null);
  if (!tokenToRevoke) return;
  try {
    await fetch('/api/auth.php?action=logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenToRevoke}`
      }
    });
  } catch {
    // Ignore errors during best-effort remote token revocation after synchronous local clear
  }
}

export async function fetchStoreFromApi(): Promise<{
  empty: boolean;
  storeRevision?: number;
  canViewFinancialCosts?: boolean;
  store: AdminStoreData | null;
}> {
  return apiRequest('/api/store.php', { method: 'GET' });
}

export async function saveStoreToApi(
  store: AdminStoreData,
  expectedRevision?: number | null
): Promise<{ saved?: boolean; storeRevision?: number }> {
  const payload: Record<string, unknown> = { store };
  if (typeof expectedRevision === 'number' && Number.isFinite(expectedRevision)) {
    payload.expectedRevision = expectedRevision;
  }
  return apiRequest('/api/store.php', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

function stripBillClientSyncMeta(bill: AdminBill): Record<string, unknown> {
  const {
    ownerUsername: _ou,
    ownerLevel: _ol,
    ownerShopId: _os,
    ...cleanBill
  } = bill as AdminBill & { ownerUsername?: string; ownerLevel?: string; ownerShopId?: string };
  return cleanBill;
}

export async function commitPosBillToApi(bill: AdminBill): Promise<{
  billNo?: string;
  storeRevision?: number;
  unchangedRetry?: boolean;
  editCount?: number;
}> {
  return apiRequest('/api/pos_bill.php', {
    method: 'POST',
    body: JSON.stringify(stripBillClientSyncMeta(bill))
  });
}

export async function syncBatchToApi(payload: {
  bills: AdminBill[];
}): Promise<{
  syncedBillIds: string[];
  syncedOperations?: Array<{ id: string; operationId?: string; generation?: number; payloadHash?: string }>;
  storeRevision?: number;
  serverTime: string;
}> {
  return apiRequest('/api/sync.php', {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      bills: (payload.bills || []).map(stripBillClientSyncMeta)
    })
  });
}

export async function fetchCatalogFromApi(): Promise<{
  serverTime: string;
  storeRevision?: number;
  canViewFinancialCosts?: boolean;
  catalog: {
    shops: AdminStoreData['shops'];
    categories: NonNullable<AdminStoreData['categories']>;
    taxSlabs: NonNullable<AdminStoreData['taxSlabs']>;
    products: AdminStoreData['products'];
    customers: AdminStoreData['customers'];
    vendors?: AdminStoreData['vendors'];
    shopTransfers?: AdminStoreData['shopTransfers'];
    shifts?: AdminStoreData['shifts'];
    staff?: AdminStoreData['staff'];
    attendanceLogs?: AdminStoreData['attendanceLogs'];
    stockBatches?: AdminStoreData['stockBatches'];
    schemes?: AdminStoreData['schemes'];
    baseUnits?: AdminStoreData['baseUnits'];
    ledgerGroups?: AdminStoreData['ledgerGroups'];
    ledgers?: AdminStoreData['ledgers'];
    vouchers?: AdminStoreData['vouchers'];
    stockConversions?: AdminStoreData['stockConversions'];
    categoryPoints?: AdminStoreData['categoryPoints'];
    ownerWhatsapp?: string;
    loyaltyEarnPer100?: AdminStoreData['loyaltyEarnPer100'];
    posFinancialConfig?: AdminStoreData['posFinancialConfig'];
    company?: AdminStoreData['company'];
  };
}> {
  return apiRequest('/api/sync.php?action=catalog', { method: 'GET' });
}

export interface HybridPushOperationEnvelope {
  operationId: string;
  opType: string;
  localSeq: number;
  deviceId?: string;
  fingerprint?: string;
  payload: Record<string, unknown>;
}

export interface HybridPushOperationResultItem {
  operationId: string;
  localSeq: number;
  opType: string;
  status: 'committed' | 'duplicate' | 'rejected' | 'conflict';
  httpStatus: number;
  errorCode?: string;
  error?: string;
  receipt?: {
    found?: boolean;
    operationId: string;
    operationType?: string;
    entityId?: string;
    storeRevision?: number;
    committedAt?: string;
    fingerprint?: string;
    result?: Record<string, unknown>;
  };
}

export interface HybridPushOperationsResponse {
  storeRevision: number;
  serverTime: string;
  checkpoint?: Record<string, unknown>;
  results: HybridPushOperationResultItem[];
}

export async function pushOperationsToApi(
  deviceId: string,
  operations: HybridPushOperationEnvelope[]
): Promise<HybridPushOperationsResponse> {
  return apiRequest<HybridPushOperationsResponse>('/api/sync.php?action=push_operations', {
    method: 'POST',
    body: JSON.stringify({
      contractVersion: '1.0',
      deviceId,
      operations
    })
  });
}

export interface HybridReconcileResponse {
  storeRevision: number;
  receipts: Record<string, OperationReceiptApiResponse & { storeRevision?: number }>;
  serverTime: string;
}

export async function reconcileOperationsFromApi(
  operationIds: string[],
  shopId?: string
): Promise<HybridReconcileResponse> {
  return apiRequest<HybridReconcileResponse>('/api/sync.php?action=reconcile_operations', {
    method: 'POST',
    body: JSON.stringify({
      operationIds,
      ...(shopId ? { shopId } : {})
    })
  });
}

export interface HybridPullChangesResponse {
  fromRevision: number;
  storeRevision: number;
  minAvailableRevision: number;
  resetRequired: boolean;
  changedEntities: string[];
  changes: Record<string, unknown>;
  deleted?: Record<string, string[]>;
  checkpoint?: Record<string, unknown> | null;
  canViewFinancialCosts?: boolean;
  serverTime: string;
}

export async function pullChangesFromApi(
  sinceRevision: number,
  deviceId?: string
): Promise<HybridPullChangesResponse> {
  const qs = new URLSearchParams({
    action: 'pull_changes',
    sinceRevision: String(Math.max(0, Math.floor(sinceRevision)))
  });
  if (deviceId) {
    qs.set('deviceId', deviceId);
  }
  return apiRequest<HybridPullChangesResponse>(`/api/sync.php?${qs.toString()}`, {
    method: 'GET'
  });
}

/* ============================================================================
   BOUNDED & INTEGRITY-PROTECTED OFFLINE AUTHORIZATION CACHE (PBKDF2-SHA256)
   Offline login grants strictly time-bounded local continuity (never immediate
   remote revocation while disconnected) and rejects role/scope tampering.
   ============================================================================ */
const OFFLINE_CRED_KEY = 'barakah_offline_creds_v1';
const OFFLINE_KDF_ALGORITHM = 'PBKDF2-SHA256' as const;
const DEFAULT_PBKDF2_ITERATIONS = 310_000;
const MIN_PBKDF2_ITERATIONS = 210_000;
const OFFLINE_ADMIN_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const OFFLINE_USER_MAX_TTL_MS = 72 * 60 * 60 * 1000;
const IDB_KEYSTORE_DB = 'barakah_security_keystore';
const IDB_KEYSTORE_STORE = 'keys';
const IDB_DEVICE_HMAC_KEY_NAME = 'device_hmac_key_v2';
const IDB_SERVER_JWK_NAME = 'pinned_server_ecdsa_jwk_v2';

export interface OfflineAuthorizationGrant {
  v: 2;
  grantId: string;
  username: string;
  role: UserLevel;
  shopId?: string;
  permissions: UserPermissions;
  canViewFinancialCosts: boolean;
  issuedAt: string;
  expiresAt: string;
}

export interface CachedOfflineCredV2 {
  v: 2;
  kdf: typeof OFFLINE_KDF_ALGORITHM;
  iterations: number;
  salt: string;
  passVerifier: string;
  grant: OfflineAuthorizationGrant;
  canonicalGrant: string;
  serverGrantSig?: string;
  serverGrantPubKeyJwk?: JsonWebKey;
  serverGrantHmac?: string;
  integrityMode: 'idb_hmac' | 'derived_hkdf';
  mac: string;
  deviceMac?: string;
  cachedAt: string;
}

export interface VerifiedOfflineCred {
  username: string;
  role: UserLevel;
  shopId?: string;
  permissions: UserPermissions;
  canViewFinancialCosts: boolean;
  grant: OfflineAuthorizationGrant;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function base64UrlToBytes(b64u: string): Uint8Array {
  if (typeof b64u !== 'string' || !/^[A-Za-z0-9_-]+$/.test(b64u)) {
    return new Uint8Array(0);
  }
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64u.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function hasWebCryptoAndIdbKeystore(): boolean {
  if (typeof indexedDB === 'undefined') return false;
  if (typeof crypto === 'undefined' || !crypto?.subtle) return false;
  return (
    typeof crypto.getRandomValues === 'function' &&
    typeof crypto.subtle.digest === 'function' &&
    typeof crypto.subtle.importKey === 'function' &&
    typeof crypto.subtle.deriveBits === 'function' &&
    typeof crypto.subtle.sign === 'function' &&
    typeof crypto.subtle.verify === 'function' &&
    typeof crypto.subtle.generateKey === 'function'
  );
}

function sanitizeEcP256PublicJwk(jwk: unknown): JsonWebKey | null {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  const obj = jwk as Record<string, unknown>;
  if (obj.kty !== 'EC' || obj.crv !== 'P-256') return null;
  if (typeof obj.x !== 'string' || obj.x.length < 40 || typeof obj.y !== 'string' || obj.y.length < 40) {
    return null;
  }
  if ('d' in obj && obj.d !== undefined) {
    return null;
  }
  return {
    kty: 'EC',
    crv: 'P-256',
    x: obj.x,
    y: obj.y,
    ext: true,
    key_ops: ['verify']
  };
}

function ecP256JwksMatch(a: unknown, b: unknown): boolean {
  const ja = sanitizeEcP256PublicJwk(a);
  const jb = sanitizeEcP256PublicJwk(b);
  if (!ja || !jb) return false;
  return ja.kty === jb.kty && ja.crv === jb.crv && ja.x === jb.x && ja.y === jb.y;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function canonicalizeGrantValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeGrantValue);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      sorted[k] = canonicalizeGrantValue(obj[k]);
    }
    return sorted;
  }
  return value;
}

function generateSaltHex(numBytes = 16): string {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function sha256Bytes(data: string | Uint8Array): Promise<Uint8Array> {
  const enc = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(enc.byteLength);
  copy.set(enc);
  const buf = await crypto.subtle.digest('SHA-256', copy.buffer);
  return new Uint8Array(buf);
}

async function sha256Hex(text: string): Promise<string> {
  return bytesToHex(await sha256Bytes(text));
}

async function hmacSha256HexWithRawKey(rawKeyHex: string, message: string): Promise<string> {
  const rawKeyBytes = hexToBytes(rawKeyHex);
  const keyCopy = new Uint8Array(rawKeyBytes.byteLength);
  keyCopy.set(rawKeyBytes);
  const key = await crypto.subtle.importKey(
    'raw',
    keyCopy.buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const msgBytes = new TextEncoder().encode(message);
  const sigBuf = await crypto.subtle.sign('HMAC', key, msgBytes.buffer);
  return bytesToHex(new Uint8Array(sigBuf));
}

async function deriveOfflinePasswordMaterials(
  canonicalUsername: string,
  password: string,
  saltHex: string,
  iterations: number
): Promise<{ passVerifier: string; macKeyHex: string }> {
  const effectiveSalt = await sha256Bytes(`barakah-offline-kdf-v2|${canonicalUsername}|${saltHex}`);
  const effectiveSaltCopy = new Uint8Array(effectiveSalt.byteLength);
  effectiveSaltCopy.set(effectiveSalt);
  const passBytes = new TextEncoder().encode(password.trim());
  const baseKey = await crypto.subtle.importKey('raw', passBytes.buffer, 'PBKDF2', false, ['deriveBits']);
  const derivedBuf = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: effectiveSaltCopy.buffer,
      iterations
    },
    baseKey,
    256
  );
  const derivedHex = bytesToHex(new Uint8Array(derivedBuf));
  const [passVerifier, macKeyHex] = await Promise.all([
    sha256Hex(`verifier|${canonicalUsername}|${derivedHex}`),
    sha256Hex(`mac|${canonicalUsername}|${derivedHex}`)
  ]);
  return { passVerifier, macKeyHex };
}

function buildPasswordBindingPreimage(params: {
  key: string;
  iterations: number;
  salt: string;
  passVerifier: string;
}): string {
  return JSON.stringify({
    v: 2,
    kdf: OFFLINE_KDF_ALGORITHM,
    key: params.key,
    iterations: params.iterations,
    salt: params.salt,
    passVerifier: params.passVerifier
  });
}

function buildEnvelopePreimage(params: {
  key: string;
  iterations: number;
  salt: string;
  passVerifier: string;
  canonicalGrant: string;
  serverGrantSig: string;
  serverGrantPubKeyJwk: JsonWebKey;
  serverGrantHmac?: string;
  cachedAt: string;
}): string {
  return JSON.stringify({
    v: 2,
    kdf: OFFLINE_KDF_ALGORITHM,
    key: params.key,
    iterations: params.iterations,
    salt: params.salt,
    passVerifier: params.passVerifier,
    canonicalGrant: params.canonicalGrant,
    serverGrantSig: params.serverGrantSig,
    serverGrantPubKeyJwk: canonicalizeGrantValue(params.serverGrantPubKeyJwk),
    serverGrantHmac: params.serverGrantHmac || '',
    cachedAt: params.cachedAt
  });
}

function openKeystoreDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(IDB_KEYSTORE_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_KEYSTORE_STORE)) {
          db.createObjectStore(IDB_KEYSTORE_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGetValue<T>(key: string): Promise<T | null> {
  const db = await openKeystoreDb();
  if (!db) return null;
  try {
    return await new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_KEYSTORE_STORE, 'readonly');
        const req = tx.objectStore(IDB_KEYSTORE_STORE).get(key);
        req.onsuccess = () => resolve((req.result as T) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  } finally {
    try {
      db.close();
    } catch {}
  }
}

async function idbPutValue(key: string, value: unknown): Promise<boolean> {
  const db = await openKeystoreDb();
  if (!db) return false;
  try {
    return await new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_KEYSTORE_STORE, 'readwrite');
        tx.objectStore(IDB_KEYSTORE_STORE).put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  } finally {
    try {
      db.close();
    } catch {}
  }
}

async function getOrCreateDeviceHmacKey(createIfMissing: boolean): Promise<CryptoKey | null> {
  if (!hasWebCryptoAndIdbKeystore()) return null;
  const existing = await idbGetValue<CryptoKey>(IDB_DEVICE_HMAC_KEY_NAME);
  if (existing) return existing;
  if (!createIfMissing) return null;
  try {
    const generated = await crypto.subtle.generateKey(
      { name: 'HMAC', hash: 'SHA-256' },
      false, // Non-extractable from DevTools JS/localStorage!
      ['sign', 'verify']
    );
    const stored = await idbPutValue(IDB_DEVICE_HMAC_KEY_NAME, generated);
    return stored ? generated : null;
  } catch {
    return null;
  }
}

async function verifyEcdsaGrantSignature(
  canonicalGrant: string,
  sigB64u: string,
  jwk: JsonWebKey
): Promise<boolean> {
  try {
    if (!hasWebCryptoAndIdbKeystore()) return false;
    if (typeof canonicalGrant !== 'string' || canonicalGrant.length === 0) return false;
    if (typeof sigB64u !== 'string' || sigB64u.trim().length === 0) return false;
    const cleanJwk = sanitizeEcP256PublicJwk(jwk);
    if (!cleanJwk) return false;
    const sigBytes = base64UrlToBytes(sigB64u.trim());
    if (sigBytes.byteLength !== 64) return false;
    const pubKey = await crypto.subtle.importKey(
      'jwk',
      cleanJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);
    const msgBytes = new TextEncoder().encode(canonicalGrant);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      sigCopy.buffer,
      msgBytes.buffer
    );
  } catch {
    return false;
  }
}

function validateOfflineGrantBounds(
  canonicalUsername: string,
  grant: unknown,
  expectedUser?: { role?: UserLevel; shopId?: string },
  nowMs: number = Date.now()
): OfflineAuthorizationGrant | null {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return null;
  const g = grant as Partial<OfflineAuthorizationGrant>;
  if (g.v !== 2) return null;
  if (typeof g.grantId !== 'string' || g.grantId.trim().length < 8) return null;
  if (typeof g.username !== 'string' || g.username.trim().toUpperCase() !== canonicalUsername) {
    return null;
  }
  if (g.role !== 'Administrator' && g.role !== 'User') {
    return null;
  }
  if (expectedUser?.role && g.role !== expectedUser.role) {
    return null;
  }
  if (g.role !== 'Administrator' && (!g.shopId || typeof g.shopId !== 'string' || g.shopId.trim() === '')) {
    return null;
  }
  if (
    expectedUser?.shopId &&
    expectedUser.shopId.trim() !== '' &&
    g.role !== 'Administrator' &&
    g.shopId !== expectedUser.shopId
  ) {
    return null;
  }
  if (!g.permissions || typeof g.permissions !== 'object' || Array.isArray(g.permissions)) {
    return null;
  }
  if (!Object.values(g.permissions).every(v => typeof v === 'boolean')) {
    return null;
  }
  if (typeof g.canViewFinancialCosts !== 'boolean') {
    return null;
  }
  if (typeof g.issuedAt !== 'string' || typeof g.expiresAt !== 'string') {
    return null;
  }
  const issuedMs = Date.parse(g.issuedAt);
  const expiresMs = Date.parse(g.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    return null;
  }
  if (issuedMs > nowMs + 5 * 60_000) {
    return null;
  }
  if (expiresMs <= nowMs) {
    return null;
  }
  const maxTtl = g.role === 'Administrator' ? OFFLINE_ADMIN_MAX_TTL_MS : OFFLINE_USER_MAX_TTL_MS;
  if (expiresMs - issuedMs > maxTtl || expiresMs - issuedMs <= 0) {
    return null;
  }
  return g as OfflineAuthorizationGrant;
}

export interface CacheOfflineCredentialResult {
  cached: boolean;
  reason?: string;
}

export async function cacheOfflineCredential(
  _username: string,
  password: string,
  user: { username: string; role: UserLevel; shopId?: string },
  _permissions?: UserPermissions,
  serverGrantBundle?: ServerOfflineGrantBundle
): Promise<CacheOfflineCredentialResult> {
  const key = user.username.trim().toUpperCase();
  const failClosed = (reason: string): CacheOfflineCredentialResult => {
    revokeCachedOfflineCredential(key);
    return { cached: false, reason };
  };
  try {
    if (!hasWebCryptoAndIdbKeystore()) {
      return failClosed('WebCrypto or IndexedDB keystore unavailable');
    }
    if (
      !serverGrantBundle ||
      serverGrantBundle.offlineGrantAvailable === false ||
      !serverGrantBundle.offlineGrant ||
      typeof serverGrantBundle.offlineGrantCanonical !== 'string' ||
      serverGrantBundle.offlineGrantCanonical.length === 0 ||
      typeof serverGrantBundle.offlineGrantSig !== 'string' ||
      serverGrantBundle.offlineGrantSig.trim().length === 0
    ) {
      return failClosed('Server did not provide a verifiable ECDSA-signed offline authorization grant');
    }
    const cleanPubJwk = sanitizeEcP256PublicJwk(serverGrantBundle.offlineGrantPubKeyJwk);
    if (!cleanPubJwk) {
      return failClosed('Malformed server ECDSA public JWK');
    }

    const grant = validateOfflineGrantBounds(key, serverGrantBundle.offlineGrant, {
      role: user.role,
      shopId: user.shopId
    });
    if (!grant) {
      return failClosed('Server offline grant failed identity or TTL bounds validation');
    }
    const recomputedCanonical = JSON.stringify(canonicalizeGrantValue(grant));
    if (recomputedCanonical !== serverGrantBundle.offlineGrantCanonical) {
      return failClosed('Server offline grant canonicalization mismatch');
    }

    // Verify ECDSA P-256 signature BEFORE pinning the public JWK or storing the cached credential
    const sigOk = await verifyEcdsaGrantSignature(
      serverGrantBundle.offlineGrantCanonical,
      serverGrantBundle.offlineGrantSig,
      cleanPubJwk
    );
    if (!sigOk) {
      return failClosed('Invalid ECDSA offline grant signature');
    }

    const deviceKey = await getOrCreateDeviceHmacKey(true);
    if (!deviceKey) {
      return failClosed('IndexedDB device HMAC key unavailable');
    }
    const pinnedOk = await idbPutValue(IDB_SERVER_JWK_NAME, cleanPubJwk);
    if (!pinnedOk) {
      return failClosed('Failed to pin server ECDSA public key in IndexedDB');
    }

    const salt = generateSaltHex(16);
    const iterations = DEFAULT_PBKDF2_ITERATIONS;
    const { passVerifier, macKeyHex } = await deriveOfflinePasswordMaterials(key, password, salt, iterations);

    const canonicalGrant = serverGrantBundle.offlineGrantCanonical;
    const cachedAt = new Date().toISOString();
    const serverGrantSig = serverGrantBundle.offlineGrantSig.trim();
    const serverGrantHmac = serverGrantBundle.offlineGrantHmac;

    const mac = await hmacSha256HexWithRawKey(
      macKeyHex,
      buildPasswordBindingPreimage({ key, iterations, salt, passVerifier })
    );
    const preimage = buildEnvelopePreimage({
      key,
      iterations,
      salt,
      passVerifier,
      canonicalGrant,
      serverGrantSig,
      serverGrantPubKeyJwk: cleanPubJwk,
      serverGrantHmac,
      cachedAt
    });
    const preBytes = new TextEncoder().encode(preimage);
    const sigBuf = await crypto.subtle.sign('HMAC', deviceKey, preBytes.buffer);
    const deviceMac = bytesToHex(new Uint8Array(sigBuf));

    const raw = localStorage.getItem(OFFLINE_CRED_KEY);
    const map: Record<string, CachedOfflineCredV2> = raw ? JSON.parse(raw) : {};
    map[key] = {
      v: 2,
      kdf: OFFLINE_KDF_ALGORITHM,
      iterations,
      salt,
      passVerifier,
      grant,
      canonicalGrant,
      serverGrantSig,
      serverGrantPubKeyJwk: cleanPubJwk,
      ...(serverGrantHmac ? { serverGrantHmac } : {}),
      integrityMode: 'idb_hmac',
      mac,
      deviceMac,
      cachedAt
    };
    localStorage.setItem(OFFLINE_CRED_KEY, JSON.stringify(map));
    return { cached: true };
  } catch {
    return failClosed('Offline credential caching failed');
  }
}

export async function refreshCachedOfflineGrant(me: MeApiResult): Promise<boolean> {
  try {
    const key = me.user.username.trim().toUpperCase();
    if (me.offlineGrantAvailable === false) {
      revokeCachedOfflineCredential(key);
      return false;
    }
    if (!hasWebCryptoAndIdbKeystore()) return false;
    if (
      !me.offlineGrant ||
      typeof me.offlineGrantCanonical !== 'string' ||
      me.offlineGrantCanonical.length === 0 ||
      typeof me.offlineGrantSig !== 'string' ||
      me.offlineGrantSig.trim().length === 0
    ) {
      return false;
    }
    const cleanPubJwk = sanitizeEcP256PublicJwk(me.offlineGrantPubKeyJwk);
    if (!cleanPubJwk) return false;

    const checked = validateOfflineGrantBounds(key, me.offlineGrant, {
      role: me.user.role,
      shopId: me.user.shopId
    });
    if (!checked) return false;
    const recomputedCanonical = JSON.stringify(canonicalizeGrantValue(checked));
    if (recomputedCanonical !== me.offlineGrantCanonical) return false;

    const existingPinnedJwk = sanitizeEcP256PublicJwk(await idbGetValue<JsonWebKey>(IDB_SERVER_JWK_NAME));
    if (!existingPinnedJwk || !ecP256JwksMatch(cleanPubJwk, existingPinnedJwk)) {
      return false;
    }

    const sigOk = await verifyEcdsaGrantSignature(
      me.offlineGrantCanonical,
      me.offlineGrantSig,
      existingPinnedJwk
    );
    if (!sigOk) return false;

    const raw = localStorage.getItem(OFFLINE_CRED_KEY);
    if (!raw) return false;
    const map: Record<string, CachedOfflineCredV2> = JSON.parse(raw);
    const entry = map[key];
    if (
      !entry ||
      entry.v !== 2 ||
      entry.kdf !== OFFLINE_KDF_ALGORITHM ||
      entry.integrityMode !== 'idb_hmac' ||
      typeof entry.salt !== 'string' ||
      entry.salt.length < 32 ||
      !Number.isInteger(entry.iterations) ||
      entry.iterations < MIN_PBKDF2_ITERATIONS ||
      typeof entry.passVerifier !== 'string' ||
      typeof entry.mac !== 'string' ||
      typeof entry.deviceMac !== 'string' ||
      typeof entry.canonicalGrant !== 'string' ||
      typeof entry.serverGrantSig !== 'string' ||
      typeof entry.cachedAt !== 'string'
    ) {
      return false;
    }

    const deviceKey = await getOrCreateDeviceHmacKey(false);
    const oldPubJwk = sanitizeEcP256PublicJwk(entry.serverGrantPubKeyJwk);
    if (!deviceKey || !oldPubJwk || !ecP256JwksMatch(oldPubJwk, existingPinnedJwk)) return false;

    // Verify existing entry's deviceMac before applying refresh so tampered credentials cannot be laundered
    const oldPreimage = buildEnvelopePreimage({
      key,
      iterations: entry.iterations,
      salt: entry.salt,
      passVerifier: entry.passVerifier,
      canonicalGrant: entry.canonicalGrant,
      serverGrantSig: entry.serverGrantSig,
      serverGrantPubKeyJwk: oldPubJwk,
      serverGrantHmac: entry.serverGrantHmac,
      cachedAt: entry.cachedAt
    });
    const oldSigBytes = hexToBytes(entry.deviceMac);
    const oldSigCopy = new Uint8Array(oldSigBytes.byteLength);
    oldSigCopy.set(oldSigBytes);
    const oldPreBytes = new TextEncoder().encode(oldPreimage);
    const existingOk = await crypto.subtle.verify('HMAC', deviceKey, oldSigCopy.buffer, oldPreBytes.buffer);
    if (!existingOk) {
      revokeCachedOfflineCredential(key);
      return false;
    }

    const cachedAt = new Date().toISOString();
    const serverGrantSig = me.offlineGrantSig.trim();
    const newPreimage = buildEnvelopePreimage({
      key,
      iterations: entry.iterations,
      salt: entry.salt,
      passVerifier: entry.passVerifier,
      canonicalGrant: me.offlineGrantCanonical,
      serverGrantSig,
      serverGrantPubKeyJwk: existingPinnedJwk,
      serverGrantHmac: me.offlineGrantHmac,
      cachedAt
    });
    const newPreBytes = new TextEncoder().encode(newPreimage);
    const newSigBuf = await crypto.subtle.sign('HMAC', deviceKey, newPreBytes.buffer);
    const newDeviceMac = bytesToHex(new Uint8Array(newSigBuf));

    map[key] = {
      ...entry,
      grant: checked,
      canonicalGrant: me.offlineGrantCanonical,
      serverGrantSig,
      serverGrantPubKeyJwk: existingPinnedJwk,
      ...(me.offlineGrantHmac ? { serverGrantHmac: me.offlineGrantHmac } : {}),
      integrityMode: 'idb_hmac',
      deviceMac: newDeviceMac,
      cachedAt
    };
    localStorage.setItem(OFFLINE_CRED_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function revokeCachedOfflineCredential(username: string): void {
  try {
    const key = username.trim().toUpperCase();
    const raw = localStorage.getItem(OFFLINE_CRED_KEY);
    if (!raw) return;
    const map = JSON.parse(raw) as Record<string, unknown>;
    if (map && Object.prototype.hasOwnProperty.call(map, key)) {
      delete map[key];
      localStorage.setItem(OFFLINE_CRED_KEY, JSON.stringify(map));
    }
  } catch {}
}

export async function verifyOfflineCredential(
  username: string,
  password: string
): Promise<VerifiedOfflineCred | null> {
  try {
    if (!hasWebCryptoAndIdbKeystore()) {
      return null;
    }
    const key = username.trim().toUpperCase();
    const raw = localStorage.getItem(OFFLINE_CRED_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, Partial<CachedOfflineCredV2>>;
    const entry = map[key];
    // Reject legacy SHA-256-only (v1), non-IDB entries, unsigned entries, or weakened iterations outright
    if (
      !entry ||
      entry.v !== 2 ||
      entry.kdf !== OFFLINE_KDF_ALGORITHM ||
      entry.integrityMode !== 'idb_hmac' ||
      typeof entry.salt !== 'string' ||
      entry.salt.length < 32 ||
      !Number.isInteger(entry.iterations) ||
      (entry.iterations as number) < MIN_PBKDF2_ITERATIONS ||
      typeof entry.passVerifier !== 'string' ||
      typeof entry.mac !== 'string' ||
      typeof entry.deviceMac !== 'string' ||
      typeof entry.canonicalGrant !== 'string' ||
      typeof entry.serverGrantSig !== 'string' ||
      entry.serverGrantSig.trim().length === 0 ||
      typeof entry.cachedAt !== 'string'
    ) {
      return null;
    }

    // Load pinned server ECDSA public JWK from IndexedDB — NEVER auto-pin from localStorage
    const rawPinnedJwk = await idbGetValue<JsonWebKey>(IDB_SERVER_JWK_NAME);
    const pinnedJwk = sanitizeEcP256PublicJwk(rawPinnedJwk);
    if (!pinnedJwk) {
      return null;
    }
    if (entry.serverGrantPubKeyJwk !== undefined && !ecP256JwksMatch(entry.serverGrantPubKeyJwk, pinnedJwk)) {
      return null;
    }

    const validGrant = validateOfflineGrantBounds(key, entry.grant);
    if (!validGrant) {
      return null;
    }
    const recomputedCanonical = JSON.stringify(canonicalizeGrantValue(validGrant));
    if (recomputedCanonical !== entry.canonicalGrant) {
      return null;
    }

    // Verify non-extractable device HMAC from IndexedDB keystore before expensive KDF
    const deviceKey = await getOrCreateDeviceHmacKey(false);
    if (!deviceKey) {
      return null;
    }
    const envelopePubJwk = entry.serverGrantPubKeyJwk ? sanitizeEcP256PublicJwk(entry.serverGrantPubKeyJwk) : pinnedJwk;
    if (!envelopePubJwk) {
      return null;
    }
    const preimage = buildEnvelopePreimage({
      key,
      iterations: entry.iterations as number,
      salt: entry.salt,
      passVerifier: entry.passVerifier,
      canonicalGrant: entry.canonicalGrant,
      serverGrantSig: entry.serverGrantSig.trim(),
      serverGrantPubKeyJwk: envelopePubJwk,
      serverGrantHmac: entry.serverGrantHmac,
      cachedAt: entry.cachedAt
    });
    const sigBytes = hexToBytes(entry.deviceMac);
    if (sigBytes.byteLength === 0) {
      return null;
    }
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);
    const preBytes = new TextEncoder().encode(preimage);
    const idbOk = await crypto.subtle.verify('HMAC', deviceKey, sigCopy.buffer, preBytes.buffer);
    if (!idbOk) {
      return null;
    }

    // Verify mandatory server ECDSA P-256 signature strictly against IDB-pinned public JWK
    const ecdsaOk = await verifyEcdsaGrantSignature(entry.canonicalGrant, entry.serverGrantSig.trim(), pinnedJwk);
    if (!ecdsaOk) {
      return null;
    }

    const { passVerifier, macKeyHex } = await deriveOfflinePasswordMaterials(
      key,
      password,
      entry.salt,
      entry.iterations as number
    );
    if (!timingSafeEqualHex(passVerifier, entry.passVerifier)) {
      return null;
    }

    const expectedMac = await hmacSha256HexWithRawKey(
      macKeyHex,
      buildPasswordBindingPreimage({
        key,
        iterations: entry.iterations as number,
        salt: entry.salt,
        passVerifier: entry.passVerifier
      })
    );
    if (!timingSafeEqualHex(expectedMac, entry.mac)) {
      return null;
    }

    return {
      username: validGrant.username,
      role: validGrant.role,
      shopId: validGrant.shopId,
      permissions: { ...createAllPermissions(false), ...validGrant.permissions },
      canViewFinancialCosts: Boolean(validGrant.canViewFinancialCosts),
      grant: validGrant
    };
  } catch {
    return null;
  }
}

export async function fetchUsersFromApi(): Promise<{
  users: (Omit<UserAccount, 'password'> & { password?: string; shopId?: string; isActive?: boolean })[];
  permissions: Record<string, UserPermissions>;
}> {
  return apiRequest('/api/users.php', { method: 'GET' });
}

export async function createUserInApi(payload: {
  username: string;
  password: string;
  level: UserLevel;
  shopId?: string;
}): Promise<{ user: UserAccount; permissions: UserPermissions }> {
  return apiRequest('/api/users.php', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function updateUserPasswordInApi(username: string, password: string): Promise<void> {
  await apiRequest('/api/users.php?action=update_password', {
    method: 'POST',
    body: JSON.stringify({ username, password })
  });
}

export async function saveUserPermissionsInApi(username: string, permissions: UserPermissions): Promise<void> {
  await apiRequest('/api/users.php?action=save_permissions', {
    method: 'POST',
    body: JSON.stringify({ username, permissions })
  });
}

export async function deleteUserInApi(username: string): Promise<void> {
  await apiRequest(`/api/users.php?username=${encodeURIComponent(username)}`, {
    method: 'DELETE'
  });
}

export async function pollLiveAdminUpdatesFromApi(): Promise<{
  storeRevision?: number;
  live: {
    shops?: AdminStoreData['shops'];
    bills: AdminStoreData['bills'];
    products: AdminStoreData['products'];
    customers: AdminStoreData['customers'];
    vendors?: AdminStoreData['vendors'];
    purchases?: AdminStoreData['purchases'];
    expenses: AdminStoreData['expenses'];
    allocations?: AdminStoreData['allocations'];
    categories?: AdminStoreData['categories'];
    taxSlabs?: AdminStoreData['taxSlabs'];
    salesReturns: NonNullable<AdminStoreData['salesReturns']>;
    purchaseReturns?: AdminStoreData['purchaseReturns'];
    customerPayments: NonNullable<AdminStoreData['customerPayments']>;
    vendorPayments?: AdminStoreData['vendorPayments'];
    denominationLogs: NonNullable<AdminStoreData['denominationLogs']>;
    shopTransfers?: AdminStoreData['shopTransfers'];
    shifts?: AdminStoreData['shifts'];
    staff?: AdminStoreData['staff'];
    attendanceLogs?: AdminStoreData['attendanceLogs'];
    staffAdvances?: AdminStoreData['staffAdvances'];
    shopRentConfigs?: AdminStoreData['shopRentConfigs'];
    shopRentPayments?: AdminStoreData['shopRentPayments'];
    ebConfigs?: AdminStoreData['ebConfigs'];
    ebBills?: AdminStoreData['ebBills'];
    staffAllocations?: AdminStoreData['staffAllocations'];
    staffSalarySettlements?: AdminStoreData['staffSalarySettlements'];
    stockMovements?: AdminStoreData['stockMovements'];
    company?: AdminStoreData['company'];
    purchaseOrders?: AdminStoreData['purchaseOrders'];
    ewmBins?: AdminStoreData['ewmBins'];
    stockBatches?: AdminStoreData['stockBatches'];
    warehouseTasks?: AdminStoreData['warehouseTasks'];
    salesOrders?: AdminStoreData['salesOrders'];
    costCenters?: AdminStoreData['costCenters'];
    journalEntries?: AdminStoreData['journalEntries'];
    schemes?: AdminStoreData['schemes'];
    baseUnits?: AdminStoreData['baseUnits'];
    ledgerGroups?: AdminStoreData['ledgerGroups'];
    ledgers?: AdminStoreData['ledgers'];
    vouchers?: AdminStoreData['vouchers'];
    stockConversions?: AdminStoreData['stockConversions'];
    categoryPoints?: AdminStoreData['categoryPoints'];
    ownerWhatsapp?: string;
    loyaltyEarnPer100?: AdminStoreData['loyaltyEarnPer100'];
    posFinancialConfig?: AdminStoreData['posFinancialConfig'];
  };
}> {
  return apiRequest('/api/delta.php?action=poll_live', { method: 'GET' });
}

export type AdminDeltaAction =
  | 'record_pos_event'
  | 'allocate_stock'
  | 'upsert_product'
  | 'bulk_upsert_products'
  | 'upsert_customer'
  | 'delete_customer'
  | 'upsert_category'
  | 'upsert_vendor'
  | 'vendor_payment'
  | 'purchase_inward'
  | 'collect_udhar'
  | 'shop_transfer'
  | 'cancel_return_bill'
  | 'staff_attendance'
  | 'staff_advance'
  | 'upsert_staff'
  | 'delete_staff'
  | 'upsert_shift'
  | 'update_shop_biometric'
  | 'stock_adjust'
  | 'save_erp_state'
  | 'save_company_profile'
  | 'upsert_shop'
  | 'verify_staff_pin'
  | 'upsert_shop_rates'
  | 'return_to_hq'
  | 'approve_bill_edit'
  | 'delete_product'
  | 'delete_category'
  | 'delete_vendor'
  | 'upsert_tax_slab'
  | 'delete_tax_slab'
  | 'save_accounting_masters'
  | 'purchase_return'
  | 'convert_stock'
  | 'create_purchase_order'
  | 'confirm_grn'
  | 'upsert_shop_rent_config'
  | 'pay_shop_rent'
  | 'upsert_eb_config'
  | 'record_eb_bill'
  | 'pay_eb_bill'
  | 'reverse_expense'
  | 'upsert_staff_allocation'
  | 'settle_staff_salary';

export interface AdminDeltaApiResponse {
  ok?: boolean;
  action?: string;
  operationId?: string | null;
  idempotent?: boolean;
  storeRevision?: number;
  [key: string]: unknown;
}

export interface OperationReceiptApiResponse {
  found: boolean;
  operationId: string;
  operationType?: string;
  entityId?: string;
  committedAt?: string;
  result?: Record<string, unknown>;
}

export async function fetchOperationReceiptFromApi(
  operationId: string
): Promise<OperationReceiptApiResponse> {
  return apiRequest<OperationReceiptApiResponse>(
    `/api/delta.php?action=operation_receipt&operationId=${encodeURIComponent(operationId)}`,
    { method: 'GET' }
  );
}

export async function verifyStaffPinFromApi(staffId: string, pin: string): Promise<boolean> {
  try {
    const res = await apiRequest<{ verified?: boolean }>('/api/delta.php?action=verify_staff_pin', {
      method: 'POST',
      body: JSON.stringify({ staffId, pin })
    });
    return Boolean(res?.verified);
  } catch {
    return false;
  }
}

export async function sendAdminDeltaToApi(
  action: AdminDeltaAction,
  data: Record<string, unknown>,
  operationId?: string
): Promise<AdminDeltaApiResponse> {
  const payload = operationId ? { ...data, operationId } : data;
  return apiRequest<AdminDeltaApiResponse>(`/api/delta.php?action=${encodeURIComponent(action)}`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function recordPosEventToApi(
  type: 'sales_return' | 'expense' | 'denomination' | 'customer_receipt',
  data: Record<string, unknown>,
  operationId?: string
): Promise<AdminDeltaApiResponse> {
  return apiRequest<AdminDeltaApiResponse>('/api/delta.php?action=record_pos_event', {
    method: 'POST',
    body: JSON.stringify(operationId ? { type, data, operationId } : { type, data })
  });
}

export interface ApiHealthResult {
  service: string;
  phpVersion: string;
  dbConnected: boolean;
  counts?: {
    users: number;
    shops: number;
    products: number;
  };
}

export async function checkHealthFromApi(): Promise<ApiHealthResult> {
  return apiRequest<ApiHealthResult>('/api/health.php', { method: 'GET' });
}
