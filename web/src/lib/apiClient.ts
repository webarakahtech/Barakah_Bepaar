import { AdminBill, AdminStoreData } from './shopStore';
import { UserAccount, UserLevel, UserPermissions } from './userStore';

const API_TOKEN_KEY = 'barakah_api_token_v1';
const API_IDENTITY_KEY = 'barakah_api_identity_v1';

export interface AuthSessionIdentity {
  username: string;
  role: UserLevel;
  shopId?: string;
  expiresAt?: string;
  canViewFinancialCosts?: boolean;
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

export function isLocalDevHost(): boolean {
  const h = window.location.hostname;
  return h === 'localhost' || h === '127.0.0.1';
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
    throw new ApiError(
      res.status,
      json?.error || `Request failed (${res.status})`,
      json?.code
    );
  }

  return json as T;
}

export interface LoginApiResult {
  token: string;
  expiresAt: string;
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
    canViewFinancialCosts: canViewCosts
  });
  return res;
}

export async function fetchMeApi(): Promise<{
  user: { username: string; role: UserLevel; shopId?: string; canViewFinancialCosts?: boolean };
  permissions: UserPermissions;
  canViewFinancialCosts?: boolean;
}> {
  return apiRequest('/api/auth.php?action=me', { method: 'GET' });
}

export async function logoutApi(): Promise<void> {
  try {
    if (getApiToken()) {
      await apiRequest('/api/auth.php?action=logout', { method: 'POST' });
    }
  } catch {
    // Ignore errors during logout cleanup
  } finally {
    setApiToken(null);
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

/* ============================================================================
   OFFLINE CREDENTIAL VERIFIER CACHE (Allows 9 AM shop login when internet is down)
   ============================================================================ */
const OFFLINE_CRED_KEY = 'barakah_offline_creds_v1';

interface CachedOfflineCred {
  username: string;
  salt?: string;
  passHash: string;
  role: UserLevel;
  shopId?: string;
  permissions?: UserPermissions;
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateSaltHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function cacheOfflineCredential(
  username: string,
  password: string,
  user: { username: string; role: UserLevel; shopId?: string },
  permissions?: UserPermissions
): Promise<void> {
  try {
    const key = user.username.trim().toUpperCase();
    const salt = generateSaltHex();
    const passHash = await sha256Hex(`${salt}:${key}:${password.trim()}`);
    const raw = localStorage.getItem(OFFLINE_CRED_KEY);
    const map: Record<string, CachedOfflineCred> = raw ? JSON.parse(raw) : {};
    map[key] = {
      username: user.username,
      salt,
      passHash,
      role: user.role,
      shopId: user.shopId,
      permissions
    };
    localStorage.setItem(OFFLINE_CRED_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage / crypto errors
  }
}

export async function verifyOfflineCredential(
  username: string,
  password: string
): Promise<CachedOfflineCred | null> {
  try {
    const key = username.trim().toUpperCase();
    const raw = localStorage.getItem(OFFLINE_CRED_KEY);
    if (!raw) return null;
    const map: Record<string, CachedOfflineCred> = JSON.parse(raw);
    const entry = map[key];
    if (!entry) return null;
    const preimage = entry.salt ? `${entry.salt}:${key}:${password.trim()}` : `${key}:${password.trim()}`;
    const passHash = await sha256Hex(preimage);
    return entry.passHash === passHash ? entry : null;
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
  | 'confirm_grn';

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
