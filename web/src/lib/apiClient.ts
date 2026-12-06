import { AdminBill, AdminStoreData } from './shopStore';
import { UserAccount, UserLevel, UserPermissions } from './userStore';

const API_TOKEN_KEY = 'barakah_api_token_v1';

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function tokenStorage(): Storage {
  return (window as any).isElectron ? localStorage : sessionStorage;
}

export function getApiToken(): string | null {
  try {
    return tokenStorage().getItem(API_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setApiToken(token: string | null): void {
  try {
    if (token) {
      tokenStorage().setItem(API_TOKEN_KEY, token);
    } else {
      tokenStorage().removeItem(API_TOKEN_KEY);
      localStorage.removeItem(API_TOKEN_KEY);
      sessionStorage.removeItem(API_TOKEN_KEY);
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

  let res: Response;
  try {
    res = await fetch(path, { ...options, headers });
  } catch {
    throw new ApiError(0, 'Network error contacting backend API', 'NETWORK_ERROR');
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
  user: { username: string; role: UserLevel; shopId?: string };
  permissions: UserPermissions;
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
  return res;
}

export async function fetchMeApi(): Promise<{
  user: { username: string; role: UserLevel; shopId?: string };
  permissions: UserPermissions;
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

export async function fetchStoreFromApi(): Promise<{ empty: boolean; store: AdminStoreData | null }> {
  return apiRequest('/api/store.php', { method: 'GET' });
}

export async function saveStoreToApi(store: AdminStoreData): Promise<void> {
  await apiRequest('/api/store.php', {
    method: 'POST',
    body: JSON.stringify({ store })
  });
}

export async function commitPosBillToApi(bill: AdminBill): Promise<void> {
  await apiRequest('/api/pos_bill.php', {
    method: 'POST',
    body: JSON.stringify(bill)
  });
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
