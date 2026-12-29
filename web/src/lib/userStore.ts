export type UserLevel = 'User' | 'Administrator';

export interface UserAccount {
  username: string;
  password: string;
  level: UserLevel;
}

export interface UserPermissions {
  // Master Details (8)
  taxInformation: boolean;
  addProductCategory: boolean;
  addProduct: boolean;
  addCustomer: boolean;
  addSupplier: boolean;
  addLedger: boolean;
  barcodeGenerator: boolean;
  editProduct: boolean;
  // Transations (10)
  salesInformation: boolean;
  salesReturnInformation: boolean;
  purchaseInformation: boolean;
  purchaseReturnInformation: boolean;
  receiptInformation: boolean;
  paymentInformation: boolean;
  voucherInformation: boolean;
  stockConvertor: boolean;
  stockUpdate: boolean;
  redemption: boolean;
  // Reports (8)
  supplierReport: boolean;
  purchaseReport: boolean;
  purchaseReturnReport: boolean;
  stockDetails: boolean;
  customerReport: boolean;
  salesReport: boolean;
  salesReturnReport: boolean;
  accountsReports: boolean;
}

const USERS_STORAGE_KEY = 'barakah_users_v1';
const PERMS_STORAGE_KEY = 'barakah_user_permissions_v1';

export const DEFAULT_USERS: UserAccount[] = [
  { username: 'ADMIN', password: 'admin', level: 'Administrator' },
  { username: 'SHOP1', password: 'shop1', level: 'User' },
  { username: 'USER', password: 'user', level: 'User' }
];

export const createAllPermissions = (enabled: boolean): UserPermissions => ({
  taxInformation: enabled,
  addProductCategory: enabled,
  addProduct: enabled,
  addCustomer: enabled,
  addSupplier: enabled,
  addLedger: enabled,
  barcodeGenerator: enabled,
  editProduct: enabled,
  salesInformation: enabled,
  salesReturnInformation: enabled,
  purchaseInformation: enabled,
  purchaseReturnInformation: enabled,
  receiptInformation: enabled,
  paymentInformation: enabled,
  voucherInformation: enabled,
  stockConvertor: enabled,
  stockUpdate: enabled,
  redemption: enabled,
  supplierReport: enabled,
  purchaseReport: enabled,
  purchaseReturnReport: enabled,
  stockDetails: enabled,
  customerReport: enabled,
  salesReport: enabled,
  salesReturnReport: enabled,
  accountsReports: enabled
});

export const DEFAULT_USER_PERMISSIONS: UserPermissions = {
  ...createAllPermissions(true)
};

function isExplicitDevBuild(): boolean {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    if (!env || env.DEV !== true || env.PROD === true || env.MODE !== 'development') {
      return false;
    }
    if (typeof window !== 'undefined' && (window.isElectron === true || window.electronAPI?.isElectron === true)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function loadUsers(): UserAccount[] {
  try {
    const raw = localStorage.getItem(USERS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return isExplicitDevBuild()
          ? parsed
          : (parsed as UserAccount[]).map(u => ({ ...u, password: '' }));
      }
    }
  } catch {}
  return isExplicitDevBuild() ? DEFAULT_USERS : [];
}

export function saveUsers(users: UserAccount[]): void {
  try {
    const toStore = isExplicitDevBuild()
      ? users
      : users.map(u => ({ ...u, password: '' }));
    localStorage.setItem(USERS_STORAGE_KEY, JSON.stringify(toStore));
  } catch {}
}

export function findStoredUser(username: string): UserAccount | undefined {
  if (!isExplicitDevBuild()) {
    return undefined;
  }
  const key = username.trim().toUpperCase();
  return loadUsers().find(u => u.username.toUpperCase() === key);
}

const PERMS_MIGRATION_KEY = 'barakah_counter_perms_v2';

export function loadAllPermissions(): Record<string, UserPermissions> {
  try {
    const raw = localStorage.getItem(PERMS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, Partial<UserPermissions>>;
      if (parsed && typeof parsed === 'object') {
        if (!localStorage.getItem(PERMS_MIGRATION_KEY)) {
          let changed = false;
          for (const [uname, map] of Object.entries(parsed)) {
            if (
              uname !== 'ADMIN' &&
              map &&
              map.addCustomer === true &&
              map.salesInformation === true &&
              !map.salesReport &&
              !map.purchaseInformation &&
              !map.stockDetails
            ) {
              parsed[uname] = createAllPermissions(true);
              changed = true;
            }
          }
          if (changed) {
            localStorage.setItem(PERMS_STORAGE_KEY, JSON.stringify(parsed));
          }
          localStorage.setItem(PERMS_MIGRATION_KEY, '1');
        }
        return parsed as Record<string, UserPermissions>;
      }
    }
  } catch {}
  return {
    ADMIN: createAllPermissions(true),
    SHOP1: { ...DEFAULT_USER_PERMISSIONS },
    USER: { ...DEFAULT_USER_PERMISSIONS }
  };
}

function readActiveSessionIdentity(): {
  username?: string;
  role?: UserLevel;
  permissions?: UserPermissions;
} | null {
  try {
    const raw = sessionStorage.getItem('barakah_api_identity_v1');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function getPermissionsForUser(username: string, level?: UserLevel): UserPermissions {
  const key = username.trim().toUpperCase();
  const activeIdentity = readActiveSessionIdentity();
  if (
    activeIdentity &&
    typeof activeIdentity.username === 'string' &&
    activeIdentity.username.trim().toUpperCase() === key
  ) {
    if (activeIdentity.role === 'Administrator') {
      return createAllPermissions(true);
    }
    if (activeIdentity.permissions && typeof activeIdentity.permissions === 'object') {
      return { ...createAllPermissions(false), ...activeIdentity.permissions };
    }
  }

  const all = loadAllPermissions();
  if (all[key]) {
    return { ...createAllPermissions(false), ...all[key] };
  }
  if (level === 'Administrator' || key === 'ADMIN') {
    return createAllPermissions(true);
  }
  // Active authenticated User sessions without explicit permissions must fail closed
  // rather than self-elevating to all-true DEFAULT_USER_PERMISSIONS.
  if (activeIdentity && typeof activeIdentity.username === 'string' && activeIdentity.username.trim().toUpperCase() === key) {
    return createAllPermissions(false);
  }
  return { ...DEFAULT_USER_PERMISSIONS };
}

export function savePermissionsForUser(username: string, perms: UserPermissions): void {
  const all = loadAllPermissions();
  const key = username.trim().toUpperCase();
  all[key] = perms;
  try {
    localStorage.setItem(PERMS_STORAGE_KEY, JSON.stringify(all));
  } catch {}
}

