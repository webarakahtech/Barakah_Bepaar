import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClassicReportsSuite } from '../../components/ClassicReportsSuite';
import {
  BARAKAH_AUTH_REQUIRED_EVENT,
  cacheOfflineCredential,
  checkAndEnforceActiveAuthExpiry,
  clearAuthRevalidationNeeded,
  establishOfflineSessionIdentity,
  getApiSessionIdentity,
  getApiToken,
  isAuthRevalidationNeeded,
  isDevLoginFallbackAllowed,
  isElectronRuntime,
  isOfflineAuthorizationExpired,
  loginWithApi,
  logoutApi,
  OfflineAuthorizationGrant,
  refreshCachedOfflineGrant,
  revalidateServerAuth,
  revokeCachedOfflineCredential,
  ServerOfflineGrantBundle,
  setApiSessionIdentity,
  setApiToken,
  verifyOfflineCredential
} from '../apiClient';
import {
  enqueueAdminDeltaOp,
  enqueueAdminStoreSync,
  enqueueBillForSync,
  getPendingOutboxCount,
  getRejectedBills,
  hasPendingAdminSync,
  isAuthRequired,
  readOutboxSafe,
  reconcileOrRetryDeltaOp,
  retryQueuedDeltaOp,
  retryRejectedBill,
  syncOfflineData
} from '../offlineSync';
import { AdminBill, loadAdminStore, saveAdminStore } from '../shopStore';
import { DEFAULT_USER_PERMISSIONS, getPermissionsForUser, savePermissionsForUser, UserLevel, UserPermissions } from '../userStore';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear()
  };
}

function createMemoryIndexedDB() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const fireAsync = (fn: (() => void) | null | undefined) => {
    if (typeof fn === 'function') {
      queueMicrotask(fn);
    }
  };

  return {
    _databases: databases,
    open(dbName: string, _version?: number) {
      const req: {
        result?: unknown;
        onupgradeneeded: ((ev?: unknown) => void) | null;
        onsuccess: ((ev?: unknown) => void) | null;
        onerror: ((ev?: unknown) => void) | null;
      } = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null
      };

      queueMicrotask(() => {
        let isNew = false;
        let stores = databases.get(dbName);
        if (!stores) {
          stores = new Map();
          databases.set(dbName, stores);
          isNew = true;
        }
        const db = {
          objectStoreNames: {
            contains: (name: string) => stores!.has(name)
          },
          createObjectStore: (name: string) => {
            if (!stores!.has(name)) {
              stores!.set(name, new Map());
            }
            return {};
          },
          transaction: (storeName: string, _mode?: string) => {
            const tx: {
              oncomplete: (() => void) | null;
              onerror: (() => void) | null;
              objectStore: (name: string) => {
                get: (key: string) => {
                  result?: unknown;
                  onsuccess: (() => void) | null;
                  onerror: (() => void) | null;
                };
                put: (val: unknown, key: string) => {
                  result?: unknown;
                  onsuccess: (() => void) | null;
                  onerror: (() => void) | null;
                };
              };
            } = {
              oncomplete: null,
              onerror: null,
              objectStore: (name: string) => {
                const targetStore = stores!.get(name) ?? stores!.get(storeName);
                return {
                  get: (key: string) => {
                    const getReq: {
                      result?: unknown;
                      onsuccess: (() => void) | null;
                      onerror: (() => void) | null;
                    } = { onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      getReq.result = targetStore?.get(key);
                      fireAsync(getReq.onsuccess);
                      fireAsync(tx.oncomplete);
                    });
                    return getReq;
                  },
                  put: (val: unknown, key: string) => {
                    const putReq: {
                      result?: unknown;
                      onsuccess: (() => void) | null;
                      onerror: (() => void) | null;
                    } = { onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      targetStore?.set(key, val);
                      putReq.result = key;
                      fireAsync(putReq.onsuccess);
                      fireAsync(tx.oncomplete);
                    });
                    return putReq;
                  }
                };
              }
            };
            return tx;
          },
          close: () => {}
        };
        req.result = db;
        if (isNew && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded();
        }
        fireAsync(req.onsuccess);
      });

      return req;
    }
  };
}

function canonicalizeForTest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForTest);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalizeForTest((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function generateTestEcKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
}

async function buildSignedGrantBundle(
  keyPair: CryptoKeyPair,
  opts: {
    username: string;
    role: UserLevel;
    shopId?: string;
    permissions?: UserPermissions;
    canViewFinancialCosts?: boolean;
    issuedAt?: string;
    expiresAt?: string;
    grantId?: string;
  }
): Promise<ServerOfflineGrantBundle> {
  const now = Date.now();
  const ttlMs = opts.role === 'Administrator' ? 24 * 3600_000 : 72 * 3600_000;
  const grant: OfflineAuthorizationGrant = {
    v: 2,
    grantId: opts.grantId || 'grant-test-' + Math.random().toString(16).slice(2, 14),
    username: opts.username.trim().toUpperCase(),
    role: opts.role,
    shopId: opts.shopId || 'shop-1',
    permissions: opts.permissions || { ...DEFAULT_USER_PERMISSIONS },
    canViewFinancialCosts:
      opts.canViewFinancialCosts !== undefined
        ? opts.canViewFinancialCosts
        : opts.role === 'Administrator',
    issuedAt: opts.issuedAt || new Date(now).toISOString(),
    expiresAt: opts.expiresAt || new Date(now + ttlMs).toISOString()
  };
  const canonical = JSON.stringify(canonicalizeForTest(grant));
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keyPair.privateKey,
    new TextEncoder().encode(canonical)
  );
  const rawPubJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const pubJwk: JsonWebKey = {
    kty: rawPubJwk.kty,
    crv: rawPubJwk.crv,
    x: rawPubJwk.x,
    y: rawPubJwk.y,
    ext: true,
    key_ops: ['verify']
  };
  return {
    offlineGrant: grant,
    offlineGrantCanonical: canonical,
    offlineGrantSig: bytesToBase64Url(new Uint8Array(sigBuf)),
    offlineGrantPubKeyJwk: pubJwk
  };
}

function createMemoryWebLocks() {
  const queues = new Map<string, Promise<void>>();
  const held = new Set<string>();
  return {
    held,
    request<T>(
      name: string,
      optsOrCb: { mode?: string; ifAvailable?: boolean } | ((lock: unknown) => Promise<T> | T),
      maybeCb?: (lock: unknown) => Promise<T> | T
    ): Promise<T> {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
      const opts = typeof optsOrCb === 'function' ? {} : optsOrCb;
      if (opts.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      queues.set(name, gate);
      return prev.then(async () => {
        held.add(name);
        try {
          return await cb({ name });
        } finally {
          held.delete(name);
          release();
        }
      });
    }
  };
}

function makeBill(id: string, billNo: string, shopId: string, cashier: string): AdminBill {
  return {
    id,
    billNo,
    shopId,
    shopName: shopId === 'shop-1' ? 'Store 1' : 'Store 2',
    date: '2026-12-27',
    time: '10:00:00 AM',
    customerCode: 'F1',
    customerName: 'CASH',
    cashier,
    itemsCount: 1,
    totalQty: 1,
    categorySummary: 'Groceries',
    grossAmount: 100,
    discountAmount: 0,
    costTotal: 75,
    netAmount: 100,
    paidAmount: 100,
    pendingAmount: 0,
    paymentMode: 'CASH',
    status: 'Completed',
    saleType: 'Retail',
    syncStatus: 'pending',
    items: [
      {
        productId: 'prod-1',
        code: '101',
        name: 'Rice',
        qty: 1,
        rate: 100,
        cost: 75,
        total: 100
      }
    ]
  };
}

describe('Phase 3 Frontend Security, Offline Ownership & UI Guards', () => {
  let memoryIdb: ReturnType<typeof createMemoryIndexedDB>;

  beforeEach(() => {
    const localMem = createMemoryStorage();
    const sessMem = createMemoryStorage();
    memoryIdb = createMemoryIndexedDB();
    vi.stubGlobal('localStorage', localMem);
    vi.stubGlobal('sessionStorage', sessMem);
    vi.stubGlobal('indexedDB', memoryIdb);
    vi.stubGlobal('navigator', { onLine: true, locks: createMemoryWebLocks() });
    const MockCustomEvent = class CustomEvent<T = unknown> {
      type: string;
      detail?: T;
      constructor(type: string, init?: { detail?: T }) {
        this.type = type;
        this.detail = init?.detail;
      }
    };
    vi.stubGlobal('CustomEvent', MockCustomEvent);
    vi.stubGlobal('window', {
      localStorage: localMem,
      sessionStorage: sessMem,
      location: { hostname: '127.0.0.1' },
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      CustomEvent: MockCustomEvent
    });
    saveAdminStore(loadAdminStore());
  });

  afterEach(() => {
    clearAuthRevalidationNeeded();
    setApiToken(null);
    setApiSessionIdentity(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('blocks dev-login fallback in Electron runtime & non-dev environments even on 127.0.0.1 loopback', () => {
    expect(isDevLoginFallbackAllowed()).toBe(false);
    vi.stubGlobal('window', {
      ...window,
      isElectron: true,
      location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:41731' }
    });
    expect(isElectronRuntime()).toBe(true);
    expect(isDevLoginFallbackAllowed()).toBe(false);
  });

  it('AUTH-SIG-01: fails closed on missing IDB/WebCrypto or unsigned grant while preserving online login & outbox', async () => {
    const serverKp = await generateTestEcKeyPair();
    const restrictedPerms: UserPermissions = {
      ...DEFAULT_USER_PERMISSIONS,
      purchaseInformation: false,
      supplierReport: false
    };

    // 1. Unsigned / missing serverGrantBundle MUST fail closed (never synthesize fallback grant)
    const unsignedRes = await cacheOfflineCredential(
      'QASHOP1',
      'SecretPass!42',
      { username: 'QASHOP1', role: 'User', shopId: 'shop-1' },
      restrictedPerms
    );
    expect(unsignedRes.cached).toBe(false);
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    // 2. Online login when server omits ECDSA grant (offlineGrantAvailable === false / OpenSSL missing)
    //    STILL succeeds online, clears stale offline cache, and NEVER wipes barakah_sync_outbox_v1!
    setApiToken('tok-existing');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
    await enqueueBillForSync(makeBill('bill-keep-1', 'SH1-KEEP-1', 'shop-1', 'QASHOP1'));
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({
        ok: true,
        token: 'tok-no-openssl',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        user: { username: 'QASHOP1', role: 'User', shopId: 'shop-1' },
        permissions: restrictedPerms,
        canViewFinancialCosts: false,
        offlineGrantAvailable: false
      }), { status: 200 })
    ));
    const loginNoGrant = await loginWithApi('QASHOP1', 'SecretPass!42', 'shop');
    expect(loginNoGrant.token).toBe('tok-no-openssl');
    expect(getApiSessionIdentity()?.grantExpiresAt).toBeUndefined();
    const noOpenSslCache = await cacheOfflineCredential(
      loginNoGrant.user.username,
      'SecretPass!42',
      loginNoGrant.user,
      loginNoGrant.permissions,
      { offlineGrantAvailable: loginNoGrant.offlineGrantAvailable }
    );
    expect(noOpenSslCache.cached).toBe(false);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);

    // 3. Missing indexedDB or crypto.subtle fails closed in both cacheOfflineCredential & verifyOfflineCredential
    const signedBundle = await buildSignedGrantBundle(serverKp, {
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: restrictedPerms,
      canViewFinancialCosts: false
    });
    vi.stubGlobal('indexedDB', undefined);
    expect((await cacheOfflineCredential('QASHOP1', 'SecretPass!42', { username: 'QASHOP1', role: 'User', shopId: 'shop-1' }, restrictedPerms, signedBundle)).cached).toBe(false);
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();
    vi.stubGlobal('indexedDB', memoryIdb);
    const origCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: origCrypto.getRandomValues.bind(origCrypto) });
    expect((await cacheOfflineCredential('QASHOP1', 'SecretPass!42', { username: 'QASHOP1', role: 'User', shopId: 'shop-1' }, restrictedPerms, signedBundle)).cached).toBe(false);
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();
    vi.stubGlobal('crypto', origCrypto);
  }, 15000);

  it('AUTH-SIG-01: verifies ECDSA P-256 server-signed grant + IDB JWK pinning and rejects tampering, wrong JWK, or unpinned cache', async () => {
    const serverKp = await generateTestEcKeyPair();
    const attackerKp = await generateTestEcKeyPair();
    const restrictedPerms: UserPermissions = {
      ...DEFAULT_USER_PERMISSIONS,
      purchaseInformation: false,
      supplierReport: false
    };

    const signedBundle = await buildSignedGrantBundle(serverKp, {
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: restrictedPerms,
      canViewFinancialCosts: false
    });
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({
        ok: true,
        token: 'tok-ecdsa-1',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        user: { username: 'QASHOP1', role: 'User', shopId: 'shop-1' },
        permissions: restrictedPerms,
        canViewFinancialCosts: false,
        ...signedBundle
      }), { status: 200 })
    ));
    const loginRes = await loginWithApi('QASHOP1', 'SecretPass!42', 'shop');
    expect(getApiSessionIdentity()?.grantExpiresAt).toBe(signedBundle.offlineGrant!.expiresAt);

    const cacheOk = await cacheOfflineCredential(
      'QASHOP1',
      'SecretPass!42',
      loginRes.user,
      loginRes.permissions,
      signedBundle
    );
    expect(cacheOk.cached).toBe(true);

    const raw = localStorage.getItem('barakah_offline_creds_v1') || '';
    expect(raw).not.toContain('SecretPass!42');
    const parsed = JSON.parse(raw);
    expect(parsed.QASHOP1.v).toBe(2);
    expect(parsed.QASHOP1.kdf).toBe('PBKDF2-SHA256');
    expect(parsed.QASHOP1.iterations).toBeGreaterThanOrEqual(210_000);
    expect(parsed.QASHOP1.integrityMode).toBe('idb_hmac');
    expect(typeof parsed.QASHOP1.serverGrantSig).toBe('string');

    const okRes = await verifyOfflineCredential('qashop1', 'SecretPass!42');
    expect(okRes).not.toBeNull();
    expect(okRes?.role).toBe('User');
    expect(okRes?.shopId).toBe('shop-1');
    expect(okRes?.permissions.purchaseInformation).toBe(false);
    expect(okRes?.canViewFinancialCosts).toBe(false);

    expect(await verifyOfflineCredential('QASHOP1', 'WrongPass')).toBeNull();

    // Reject forged attacker ECDSA signature before pinning/caching
    const forgedBundle = await buildSignedGrantBundle(attackerKp, {
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: restrictedPerms
    });
    const forgedSigOnServerBundle: ServerOfflineGrantBundle = {
      ...signedBundle,
      offlineGrantSig: forgedBundle.offlineGrantSig
    };
    expect((await cacheOfflineCredential('QASHOP1', 'SecretPass!42', loginRes.user, loginRes.permissions, forgedSigOnServerBundle)).cached).toBe(false);

    // Re-seed valid signed credential for tampering checks
    expect((await cacheOfflineCredential('QASHOP1', 'SecretPass!42', loginRes.user, loginRes.permissions, signedBundle)).cached).toBe(true);
    const validSnapshot = localStorage.getItem('barakah_offline_creds_v1')!;

    // Tamper A: Role elevation User -> Administrator MUST fail
    const elevated = JSON.parse(validSnapshot);
    elevated.QASHOP1.grant.role = 'Administrator';
    localStorage.setItem('barakah_offline_creds_v1', JSON.stringify(elevated));
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    // Tamper B: Permission elevation or shop swap MUST fail
    const shopTampered = JSON.parse(validSnapshot);
    shopTampered.QASHOP1.grant.shopId = 'shop-2';
    shopTampered.QASHOP1.grant.permissions.purchaseInformation = true;
    localStorage.setItem('barakah_offline_creds_v1', JSON.stringify(shopTampered));
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    // Tamper C: Missing serverGrantSig or wrong JWK (attacker re-signs grant with attacker key) MUST fail
    const missingSig = JSON.parse(validSnapshot);
    delete missingSig.QASHOP1.serverGrantSig;
    localStorage.setItem('barakah_offline_creds_v1', JSON.stringify(missingSig));
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    const wrongKeyEntry = JSON.parse(validSnapshot);
    wrongKeyEntry.QASHOP1.grant = forgedBundle.offlineGrant;
    wrongKeyEntry.QASHOP1.canonicalGrant = forgedBundle.offlineGrantCanonical;
    wrongKeyEntry.QASHOP1.serverGrantSig = forgedBundle.offlineGrantSig;
    wrongKeyEntry.QASHOP1.serverGrantPubKeyJwk = forgedBundle.offlineGrantPubKeyJwk;
    localStorage.setItem('barakah_offline_creds_v1', JSON.stringify(wrongKeyEntry));
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    // Tamper D: Weakened iterations or expired grant or legacy v1 MUST fail
    const weakIter = JSON.parse(validSnapshot);
    weakIter.QASHOP1.iterations = 1000;
    localStorage.setItem('barakah_offline_creds_v1', JSON.stringify(weakIter));
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    const expired = JSON.parse(validSnapshot);
    expired.QASHOP1.grant.expiresAt = new Date(Date.now() - 60_000).toISOString();
    localStorage.setItem('barakah_offline_creds_v1', JSON.stringify(expired));
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    localStorage.setItem('barakah_offline_creds_v1', JSON.stringify({
      QASHOP1: { username: 'QASHOP1', salt: 'legacy', passHash: '0'.repeat(64), role: 'User', shopId: 'shop-1' }
    }));
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();

    // Tamper E: Restore valid snapshot, delete pinned JWK from IDB -> verifyOfflineCredential MUST NOT auto-pin!
    localStorage.setItem('barakah_offline_creds_v1', validSnapshot);
    memoryIdb._databases.get('barakah_security_keystore')?.get('keys')?.delete('pinned_server_ecdsa_jwk_v2');
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();
  }, 15000);

  it('AUTH-SIG-01: refreshCachedOfflineGrant verifies ECDSA signature before updating grant and rejects forged refresh', async () => {
    const serverKp = await generateTestEcKeyPair();
    const attackerKp = await generateTestEcKeyPair();
    const restrictedPerms: UserPermissions = {
      ...DEFAULT_USER_PERMISSIONS,
      purchaseInformation: false,
      supplierReport: false
    };
    const signedBundle = await buildSignedGrantBundle(serverKp, {
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: restrictedPerms,
      canViewFinancialCosts: false
    });
    expect((await cacheOfflineCredential('QASHOP1', 'SecretPass!42', { username: 'QASHOP1', role: 'User', shopId: 'shop-1' }, restrictedPerms, signedBundle)).cached).toBe(true);

    const refreshedBundle = await buildSignedGrantBundle(serverKp, {
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: { ...restrictedPerms, salesReturnInformation: true },
      canViewFinancialCosts: false,
      grantId: 'grant-refreshed-1234',
      expiresAt: new Date(Date.now() + 48 * 3600_000).toISOString()
    });
    const refreshedOk = await refreshCachedOfflineGrant({
      user: { username: 'QASHOP1', role: 'User', shopId: 'shop-1' },
      permissions: { ...restrictedPerms, salesReturnInformation: true },
      ...refreshedBundle
    });
    expect(refreshedOk).toBe(true);
    const afterRefresh = await verifyOfflineCredential('QASHOP1', 'SecretPass!42');
    expect(afterRefresh?.grant.grantId).toBe('grant-refreshed-1234');
    expect(afterRefresh?.permissions.salesReturnInformation).toBe(true);

    // Forged refresh (both attacker keypair AND invalid sig with pinned JWK) MUST fail without corrupting valid credential
    const forgedBundle = await buildSignedGrantBundle(attackerKp, {
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: { ...DEFAULT_USER_PERMISSIONS, purchaseInformation: true }
    });
    const badKeyRefreshOk = await refreshCachedOfflineGrant({
      user: { username: 'QASHOP1', role: 'User', shopId: 'shop-1' },
      permissions: { ...DEFAULT_USER_PERMISSIONS, purchaseInformation: true },
      ...forgedBundle
    });
    expect(badKeyRefreshOk).toBe(false);
    const badSigRefreshOk = await refreshCachedOfflineGrant({
      user: { username: 'QASHOP1', role: 'User', shopId: 'shop-1' },
      permissions: { ...DEFAULT_USER_PERMISSIONS, purchaseInformation: true },
      ...refreshedBundle,
      offlineGrantSig: forgedBundle.offlineGrantSig
    });
    expect(badSigRefreshOk).toBe(false);
    const stillValidAfterBadRefresh = await verifyOfflineCredential('QASHOP1', 'SecretPass!42');
    expect(stillValidAfterBadRefresh?.grant.grantId).toBe('grant-refreshed-1234');
  }, 15000);

  it('prevents User permission self-elevation from mutated localStorage during active session', () => {
    const cashierPerms: UserPermissions = {
      ...DEFAULT_USER_PERMISSIONS,
      purchaseInformation: false,
      accountsReports: false
    };
    setApiToken('tok-user-perm');
    setApiSessionIdentity({
      username: 'QACASHIER',
      role: 'User',
      shopId: 'shop-1',
      canViewFinancialCosts: false,
      authMode: 'api',
      permissions: cashierPerms
    });
    // Attacker mutates or deletes localStorage['barakah_user_permissions_v1']
    localStorage.setItem('barakah_user_permissions_v1', JSON.stringify({
      QACASHIER: { ...DEFAULT_USER_PERMISSIONS, purchaseInformation: true, accountsReports: true }
    }));
    const resolved = getPermissionsForUser('QACASHIER', 'User');
    expect(resolved.purchaseInformation).toBe(false);
    expect(resolved.accountsReports).toBe(false);
  });

  it('revalidates authorization on reconnect before syncing and preserves outbox transactions on 401/403', async () => {
    const serverKp = await generateTestEcKeyPair();
    // Sign in offline via verified grant -> creates pending bill -> reconnect fails 401/403
    const verifiedGrant: OfflineAuthorizationGrant = {
      v: 2 as const,
      grantId: 'grant-1-valid',
      username: 'QASHOP1',
      role: 'User' as const,
      shopId: 'shop-1',
      permissions: { ...DEFAULT_USER_PERMISSIONS, purchaseInformation: false },
      canViewFinancialCosts: false,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString()
    };
    establishOfflineSessionIdentity(verifiedGrant);
    expect(getApiSessionIdentity()?.authMode).toBe('offline_grant');

    await enqueueBillForSync(makeBill('bill-offline-preserved', 'SH1-OFF-1', 'shop-1', 'QASHOP1'));
    await enqueueAdminDeltaOp('record_pos_event', { type: 'expense', data: { id: 'exp-off-1', shopId: 'shop-1', amount: 25 } });
    expect(getPendingOutboxCount()).toBe(2);

    // Reconnect attempt with expired/revoked token (401): must call action=me FIRST, never call sync/delta POST, preserve queue
    setApiToken('expired-tok-123');
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('action=me')) {
        return new Response(JSON.stringify({ ok: false, error: 'Session expired or invalid' }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const syncRes = await syncOfflineData({ forceAuthCheck: true });
    expect(syncRes.synced).toBe(0);
    expect(syncRes.remaining).toBe(2);
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain('/api/auth.php?action=me');
    expect(calls.some(u => u.includes('/sync.php') || u.includes('/delta.php'))).toBe(false);
    expect(isAuthRequired()).toBe(true);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);
    expect((readOutboxSafe().outbox.deltaOps || []).length).toBe(1);

    // Disabled user (403 on me) revokes cached offline credential while preserving outbox transactions
    const validBundle = await buildSignedGrantBundle(serverKp, {
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1'
    });
    expect((await cacheOfflineCredential('QASHOP1', 'SecretPass!42', { username: 'QASHOP1', role: 'User', shopId: 'shop-1' }, DEFAULT_USER_PERMISSIONS, validBundle)).cached).toBe(true);
    setApiToken('disabled-tok');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    const eventSpy = vi.fn();
    vi.stubGlobal('window', { ...window, dispatchEvent: eventSpy });
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ ok: false, error: 'This account is disabled. Contact HQ Admin.' }), { status: 403 })
    ));
    const reval = await revalidateServerAuth({ force: true });
    expect(reval.ok).toBe(false);
    expect(reval.ok === false && reval.reason).toBe('auth_required');
    expect(await verifyOfflineCredential('QASHOP1', 'SecretPass!42')).toBeNull();
    expect(readOutboxSafe().outbox.bills.length).toBe(1);
    expect(eventSpy.mock.calls.some(c => (c[0] as CustomEvent)?.type === BARAKAH_AUTH_REQUIRED_EVENT)).toBe(true);
    revokeCachedOfflineCredential('QASHOP1');
  });

  it('AUTH-EXP-01: enforces active offline grant expiry across open session, suspend/resume, reconnect, and blocks new mutations while preserving outbox', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T08:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    const grant: OfflineAuthorizationGrant = {
      v: 2,
      grantId: 'grant-exp-test-1',
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: { ...DEFAULT_USER_PERMISSIONS },
      canViewFinancialCosts: false,
      issuedAt: new Date(t0).toISOString(),
      expiresAt: new Date(t0 + 10 * 60_000).toISOString()
    };
    establishOfflineSessionIdentity(grant);
    expect(isOfflineAuthorizationExpired(getApiSessionIdentity())).toBe(false);

    // Enqueue valid offline bill & delta op BEFORE expiry -> succeeds with immutable operationId
    const preBillOk = await enqueueBillForSync(makeBill('bill-pre-exp-1', 'SH1-PRE-1', 'shop-1', 'QASHOP1'));
    const preOp = await enqueueAdminDeltaOp('record_pos_event', { type: 'expense', data: { id: 'exp-pre-1', amount: 15 } }, { operationId: 'op-pre-exp-1' });
    expect(preBillOk).toBe(true);
    expect(preOp.ok).toBe(true);
    const queuedBillBefore = readOutboxSafe().outbox.bills[0];
    expect(queuedBillBefore.operationId).toBeTruthy();

    // Missing or malformed grantExpiresAt on offline_grant MUST treat as expired
    expect(isOfflineAuthorizationExpired({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', authMode: 'offline_grant' })).toBe(true);
    expect(isOfflineAuthorizationExpired({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', authMode: 'offline_grant', grantExpiresAt: 'not-a-date' })).toBe(true);

    // Simulate suspend/resume or active open session advancing past grantExpiresAt (+15 minutes)
    vi.setSystemTime(t0 + 15 * 60_000);
    expect(isOfflineAuthorizationExpired(getApiSessionIdentity())).toBe(true);

    const eventSpy = vi.fn();
    vi.stubGlobal('window', { ...window, dispatchEvent: eventSpy });

    // Enforcement marks revalidation, clears stale token, emits BARAKAH_AUTH_REQUIRED_EVENT, preserves outbox
    setApiToken('stale-tok-xyz');
    const enforced = checkAndEnforceActiveAuthExpiry();
    expect(enforced.expired).toBe(true);
    expect(getApiToken()).toBeNull();
    expect(isAuthRevalidationNeeded()).toBe(true);
    expect(eventSpy.mock.calls.some(c => (c[0] as CustomEvent)?.type === BARAKAH_AUTH_REQUIRED_EVENT)).toBe(true);

    // New offline transactions MUST be blocked after expiry while existing outbox + operationIds remain intact
    const postBillOk = await enqueueBillForSync(makeBill('bill-post-exp-1', 'SH1-POST-1', 'shop-1', 'QASHOP1'));
    const postOp = await enqueueAdminDeltaOp('record_pos_event', { type: 'expense', data: { id: 'exp-post-1', amount: 30 } }, { operationId: 'op-post-exp-1' });
    const postStoreOk = await enqueueAdminStoreSync(1, loadAdminStore());
    expect(postBillOk).toBe(false);
    expect(postOp.ok).toBe(false);
    expect(postStoreOk).toBe(false);

    // Previously queued items & immutable operationIds stay 100% intact
    const outboxAfterBlock = readOutboxSafe().outbox;
    expect(outboxAfterBlock.bills.map(b => b.id)).toEqual(['bill-pre-exp-1']);
    expect(outboxAfterBlock.bills[0].operationId).toBe(queuedBillBefore.operationId);
    expect((outboxAfterBlock.deltaOps || []).map(o => o.operationId)).toEqual(['op-pre-exp-1']);

    // Reconnect while expired MUST block sync before touching /sync.php or /delta.php
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const syncBlocked = await syncOfflineData({ forceAuthCheck: true });
    expect(syncBlocked.synced).toBe(0);
    expect(syncBlocked.remaining).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Disconnected API session past grantExpiresAt also fails closed
    vi.stubGlobal('navigator', { onLine: false, locks: createMemoryWebLocks() });
    setApiToken('api-tok-1');
    setApiSessionIdentity({
      username: 'QAADMIN',
      role: 'Administrator',
      shopId: 'shop-1',
      authMode: 'api',
      expiresAt: new Date(t0 + 24 * 3600_000).toISOString(),
      grantExpiresAt: new Date(t0 + 10 * 60_000).toISOString()
    });
    expect(isOfflineAuthorizationExpired(getApiSessionIdentity())).toBe(true);
    expect(await enqueueAdminDeltaOp('upsert_vendor', { vendor: { id: 'v-exp' } })).toMatchObject({ ok: false });
    expect(getApiToken()).toBeNull();
  });

  it('allows valid unexpired offline_grant during 502 DESKTOP_BACKEND_UNREACHABLE outage and requires re-auth once backend health returns 200', async () => {
    const validGrant: OfflineAuthorizationGrant = {
      v: 2,
      grantId: 'grant-electron-502',
      username: 'QASHOP1',
      role: 'User',
      shopId: 'shop-1',
      permissions: { ...DEFAULT_USER_PERMISSIONS },
      canViewFinancialCosts: false,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString()
    };
    establishOfflineSessionIdentity(validGrant);
    expect(getApiToken()).toBeNull();
    expect(await enqueueBillForSync(makeBill('bill-outage-1', 'SH1-OUT-1', 'shop-1', 'QASHOP1'))).toBe(true);

    // 1. OS navigator.onLine === true (loopback Electron bridge up), /api/health.php returns 502 DESKTOP_BACKEND_UNREACHABLE
    const outageEvents: string[] = [];
    vi.stubGlobal('window', {
      ...window,
      dispatchEvent: vi.fn((ev: Event) => {
        outageEvents.push(ev.type);
        return true;
      })
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(String(url)).toContain('/api/health.php');
      return new Response(
        JSON.stringify({ ok: false, code: 'DESKTOP_BACKEND_UNREACHABLE', error: 'Backend unreachable' }),
        { status: 502 }
      );
    }));

    const revalOutage = await revalidateServerAuth({ force: true });
    expect(revalOutage.ok).toBe(false);
    expect(revalOutage.ok === false && revalOutage.reason).toBe('network_unavailable');
    expect(outageEvents).not.toContain(BARAKAH_AUTH_REQUIRED_EVENT);

    const syncOutage = await syncOfflineData({ forceAuthCheck: true });
    expect(syncOutage).toEqual({ synced: 0, remaining: 1 });
    expect(outageEvents).not.toContain(BARAKAH_AUTH_REQUIRED_EVENT);

    // 2. Once /api/health.php returns 200 OK (backend reachable again), offline_grant MUST trigger auth_required
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(String(url)).toContain('/api/health.php');
      return new Response(JSON.stringify({ ok: true, service: 'barakah' }), { status: 200 });
    }));
    const revalOnline = await revalidateServerAuth({ force: true });
    expect(revalOnline.ok).toBe(false);
    expect(revalOnline.ok === false && revalOnline.reason).toBe('auth_required');
    expect(outageEvents).toContain(BARAKAH_AUTH_REQUIRED_EVENT);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);
  });

  it('keeps offline queue ownership isolated even across different users in the same shop (QASHOP1 vs QASHOP1B)', async () => {
    setApiToken('tok-sh1-a');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    await enqueueBillForSync(makeBill('bill-sh1-a', 'SH1-A-1', 'shop-1', 'QASHOP1'));

    // Same-shop different cashier QASHOP1B signs in: must NOT upload QASHOP1's queued offline bill
    setApiToken('tok-sh1-b');
    setApiSessionIdentity({ username: 'QASHOP1B', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url).includes('action=me')) {
        return new Response(JSON.stringify({
          ok: true,
          user: { username: 'QASHOP1B', role: 'User', shopId: 'shop-1' },
          permissions: DEFAULT_USER_PERMISSIONS
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, syncedBillIds: [], storeRevision: 2 }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await syncOfflineData({ forceAuthCheck: true });
    const syncPosts = fetchMock.mock.calls.filter(c => String(c[0]).includes('/sync.php') && String((c[1] as RequestInit)?.method || 'GET').toUpperCase() === 'POST');
    expect(syncPosts.length).toBe(0);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);
  });

  it('enforces offline bill queue ownership so SHOP2 never uploads or retries SHOP1 queued/rejected bills', async () => {
    // 1. Enqueue bill while logged in as QASHOP1 (shop-1)
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    await enqueueBillForSync(makeBill('bill-sh1-owned', 'SH1-OWN-1', 'shop-1', 'QASHOP1'));
    const qAfterEnqueue = readOutboxSafe().outbox.bills as Array<AdminBill & { ownerUsername?: string; ownerShopId?: string }>;
    expect(qAfterEnqueue.length).toBe(1);
    expect(qAfterEnqueue[0].ownerUsername).toBe('QASHOP1');
    expect(qAfterEnqueue[0].ownerShopId).toBe('shop-1');

    // 2. Switch active session to QASHOP2 (shop-2) and also mark pendingAdminStore
    setApiToken('tok-sh2');
    setApiSessionIdentity({ username: 'QASHOP2', role: 'User', shopId: 'shop-2', canViewFinancialCosts: false });
    await enqueueAdminStoreSync(1, loadAdminStore());
    expect(hasPendingAdminSync()).toBe(true);

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true, syncedBillIds: [], storeRevision: 2 }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);

    await syncOfflineData();
    const postUrls = fetchMock.mock.calls
      .filter((c: [RequestInfo | URL, RequestInit?]) => String(c[1]?.method || 'GET').toUpperCase() === 'POST')
      .map((c: [RequestInfo | URL, RequestInit?]) => String(c[0]));
    // Non-Admin QASHOP2 must NOT push pendingAdminStore POST or QASHOP1's bill POST!
    expect(postUrls.some(u => u.includes('/store.php'))).toBe(false);
    expect(postUrls.some(u => u.includes('/sync.php'))).toBe(false);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);

    // 3. Switch back to QASHOP1, simulate 422 rejection -> rejectedBills entry carries QASHOP1 ownership
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/sync.php')) {
        return new Response(JSON.stringify({ ok: false, error: 'Rate below floor' }), { status: 422 });
      }
      return new Response(JSON.stringify({ ok: true, storeRevision: 2 }), { status: 200 });
    }));
    await syncOfflineData();
    expect(getRejectedBills().length).toBe(1);

    // QASHOP2 cannot retry QASHOP1's rejected bill
    setApiToken('tok-sh2');
    setApiSessionIdentity({ username: 'QASHOP2', role: 'User', shopId: 'shop-2', canViewFinancialCosts: false });
    expect(await retryRejectedBill('bill-sh1-owned')).toBe(false);
    expect(getRejectedBills().length).toBe(1);
    expect(readOutboxSafe().outbox.bills.length).toBe(0);

    // Original owner QASHOP1 CAN retry their own rejected bill (re-queued while keeping immutable rejection evidence until ACK)
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    expect(await retryRejectedBill('bill-sh1-owned')).toBe(true);
    expect(getRejectedBills().length).toBe(1);
    expect(readOutboxSafe().outbox.bills.length).toBe(1);
  });

  it('rejects cross-shop retryQueuedDeltaOp while preserving pre-check attempts >= 1 for original owner', async () => {
    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'QAADMIN', role: 'Administrator', canViewFinancialCosts: true });
    const enq = await enqueueAdminDeltaOp(
      'purchase_inward',
      { purchase: { id: 'p-1' } },
      { operationId: 'op-own-test-1', status: 'outcome_unknown' }
    );
    expect(enq.ok).toBe(true);

    // Switch to QASHOP1 -> cannot retry QAADMIN queued op!
    setApiToken('tok-sh1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    expect(await retryQueuedDeltaOp('op-own-test-1')).toBe(false);

    // Switch back to QAADMIN -> retryQueuedDeltaOp succeeds and keeps attempts >= 1 for safe receipt pre-check
    setApiToken('tok-admin');
    setApiSessionIdentity({ username: 'QAADMIN', role: 'Administrator', canViewFinancialCosts: true });
    expect(await retryQueuedDeltaOp('op-own-test-1')).toBe(true);
    const updatedOp = (readOutboxSafe().outbox.deltaOps || []).find(o => o.operationId === 'op-own-test-1');
    expect(updatedOp?.status).toBe('pending');
    expect(updatedOp?.attempts ?? 0).toBeGreaterThanOrEqual(1);

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('action=operation_receipt')) {
        return new Response(JSON.stringify({ ok: true, found: true, result: { purchase: { id: 'p-1' }, storeRevision: 5 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const rec = await reconcileOrRetryDeltaOp('op-own-test-1');
    expect(rec.ok).toBe(true);
    expect(rec.recoveredFromReceipt).toBe(true);
  });

  it('renders ACCESS RESTRICTED without React hook errors when user has zero report permissions', () => {
    setApiSessionIdentity({ username: 'QASTAFF', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });
    const zeroPerms = Object.fromEntries(
      Object.keys(DEFAULT_USER_PERMISSIONS).map(k => [k, false])
    ) as unknown as UserPermissions;
    savePermissionsForUser('QASTAFF', zeroPerms);

    const html = renderToStaticMarkup(
      React.createElement(ClassicReportsSuite, {
        reportType: 'sales_brief',
        onClose: () => {},
        isEnglish: true,
        currentUser: { username: 'QASTAFF', role: 'User' }
      })
    );
    expect(html).toContain('REPORTS — ACCESS RESTRICTED');
    expect(html).not.toContain('SALES BRIEF');
  });

  it('prevents delayed logoutApi or stale 401 revalidation from clobbering a subsequent login session', async () => {
    setApiToken('tok-shop1');
    setApiSessionIdentity({ username: 'QASHOP1', role: 'User', shopId: 'shop-1', canViewFinancialCosts: false });

    let resolveLogoutFetch: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (String(url).includes('action=logout')) {
        return new Promise<Response>(resolve => {
          resolveLogoutFetch = () => resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        });
      }
      if (String(url).includes('action=login')) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          token: 'tok-staff-new',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          user: { username: 'QASTAFF', role: 'User', shopId: 'shop-1' },
          permissions: DEFAULT_USER_PERMISSIONS,
          canViewFinancialCosts: false
        }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401 }));
    }));

    const logoutPromise = logoutApi();
    expect(getApiToken()).toBeNull();

    await loginWithApi('QASTAFF', 'StaffPass!1', 'shop');
    expect(getApiToken()).toBe('tok-staff-new');

    resolveLogoutFetch?.();
    await logoutPromise;
    expect(getApiToken()).toBe('tok-staff-new');
    expect(isAuthRevalidationNeeded()).toBe(false);
  });
});
