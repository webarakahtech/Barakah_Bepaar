/**
 * Phase 3 Security & Branch Isolation Browser E2E:
 * - Login rate-limit (HTTP 429) is never bypassed by local/dev fallback
 * - Session storage stays isolated across browser tabs/contexts (no localStorage token leakage)
 * - Cashier POS hides purchase cost (PRATE) and restricted staff account cannot access Admin/Reports
 * - Real PHP+MySQL API branch & RBAC boundaries hold cleanly under browser session
 */
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const QA_HOST = process.env.QA_BASE_URL || 'http://127.0.0.1:4173';
const CREDS_PATH = process.env.QA_CREDS_PATH
  ? path.resolve(process.env.QA_CREDS_PATH)
  : path.resolve(import.meta.dirname, '../../qa-staging/.qa-runtime.json');
const IS_REAL_PHP_MYSQL = process.env.QA_PHP_MYSQL_SEED === '1';

function getQaCreds() {
  if (fs.existsSync(CREDS_PATH)) {
    return JSON.parse(fs.readFileSync(CREDS_PATH, 'utf8'));
  }
  return {
    admin: process.env.QA_ADMIN_PASS || 'qa-admin-pass',
    shop1: process.env.QA_SHOP1_PASS || 'qa-shop1-pass',
    staff: process.env.QA_STAFF_PASS || 'qa-staff-pass'
  };
}

async function resetQaDb(request) {
  if (IS_REAL_PHP_MYSQL) {
    execFileSync('php', [path.resolve(import.meta.dirname, '../../tests/seed_mysql_qa.php'), 'seed'], {
      stdio: 'pipe'
    });
    return;
  }
  const res = await request.post(`${QA_HOST}/api/qa_reset.php`);
  expect(res.ok()).toBeTruthy();
}

test.describe('Phase 3 Essential Security & Branch Isolation E2E', () => {
  test.beforeEach(async ({ request }) => {
    await resetQaDb(request);
  });

  test('blocks localhost fallback bypass on 429 lockout and isolates session across new browser context', async ({ browser, page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // 1. Simulate 429 Too Many Requests on auth.php?action=login: UI must stay on LoginScreen & surface lockout error
    await page.route('**/api/auth.php?action=login', async route => {
      await route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'Too many failed login attempts. Try again in 15 minutes.' })
      });
    });
    await page.getByPlaceholder('admin').fill('QAADMIN');
    await page.getByPlaceholder('••••••••').fill('wrong-or-any');
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Too many failed login attempts/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Masters' })).toBeHidden();
    await page.unroute('**/api/auth.php?action=login');

    // 2. Real Admin login stores token in sessionStorage (not leaked in fresh context)
    await page.getByPlaceholder('admin').fill('QAADMIN');
    await page.getByPlaceholder('••••••••').fill(creds.admin);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByRole('button', { name: 'Masters' })).toBeVisible({ timeout: 15000 });

    const localToken = await page.evaluate(() => localStorage.getItem('barakah_api_token_v1'));
    const sessToken = await page.evaluate(() => sessionStorage.getItem('barakah_api_token_v1'));
    expect(localToken).toBeNull();
    expect(typeof sessToken === 'string' && sessToken.length > 10).toBe(true);

    // Second independent context cannot inherit session
    const secondCtx = await browser.newContext();
    const secondPage = await secondCtx.newPage();
    await secondPage.goto(QA_HOST, { waitUntil: 'networkidle' });
    await expect(secondPage.getByPlaceholder('admin')).toBeVisible({ timeout: 10000 });
    await secondCtx.close();
  });

  test('enforces POS cost redaction (hidden PRATE) for QASHOP1 and restricts QASTAFF from Admin/Reports', async ({ page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // Login as QASHOP1 via Shop / Staff tab
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();

    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });

    // Allocate stock isn't needed to check POS header controls; verify Product lookup omits PRATE column in slab modal
    // Also verify QASHOP1 session cannot invoke protected Admin endpoints if running against real PHP+MySQL
    const sessToken = await page.evaluate(() => sessionStorage.getItem('barakah_api_token_v1'));
    expect(sessToken).toBeTruthy();

    if (IS_REAL_PHP_MYSQL) {
      const apiCheck = await page.evaluate(async tok => {
        const forgedRes = await fetch('/api/pos_bill.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            id: 'pw-forged-bill', billNo: 'PW-F1', shopId: 'shop-2',
            items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', qty: 1, baseQtyDeducted: 1, rate: 50, total: 50 }]
          })
        });
        const usersRes = await fetch('/api/users.php?action=list', {
          headers: { Authorization: `Bearer ${tok}` }
        });
        return { forgedStatus: forgedRes.status, usersStatus: usersRes.status };
      }, sessToken);
      expect(apiCheck.forgedStatus).toBe(403);
      expect(apiCheck.usersStatus).toBe(403);
    }

    // Verify no PRATE header or cost readout is rendered on POS screen
    await expect(page.locator('th', { hasText: 'PRATE' })).toHaveCount(0);

    // Log off via File -> Log Off -> Yes, Exit confirmation and sign in as restricted QASTAFF
    await page.locator('.win-menubar-item').first().click();
    await page.locator('.win-dropdown-item', { hasText: /Log Off/i }).click();
    await page.getByRole('button', { name: /Yes, Exit/i }).click();
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASTAFF');
    await page.getByPlaceholder('••••••••').fill(creds.staff);
    await page.locator('button[type="submit"]').click();

    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    // Admin / Masters button must not be exposed to QASTAFF and Reports menu shows zero enabled reports
    await expect(page.getByRole('button', { name: 'Masters', exact: true })).toHaveCount(0);
    await page.locator('.win-menubar-item', { hasText: /Reports/i }).click();
    await expect(page.getByText('No reports enabled for user')).toBeVisible();
  });

  test('packaged Electron loopback simulation never invokes dev fallback on 503 DESKTOP_NO_BACKEND, 502, or network offline', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
      window.isElectron = true;
      window.electronAPI = {
        platform: 'win32',
        isElectron: true,
        minimizeWindow: () => {},
        toggleMaximizeWindow: () => {},
        closeWindow: () => {}
      };
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // 1. Desktop no backend configured (503 DESKTOP_NO_BACKEND) + Admin default cred attempt must stay blocked
    await page.route('**/api/auth.php?action=login', async route => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          code: 'DESKTOP_NO_BACKEND',
          error: 'Desktop backend API target is not configured.'
        })
      });
    });
    await page.getByPlaceholder('admin').fill('ADMIN');
    await page.getByPlaceholder('••••••••').fill('admin');
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Desktop backend API target is not configured/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Masters' })).toHaveCount(0);
    await page.unroute('**/api/auth.php?action=login');

    // 2. Desktop backend unreachable (502 DESKTOP_BACKEND_UNREACHABLE) with no cached grant must stay blocked
    await page.route('**/api/auth.php?action=login', async route => {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          code: 'DESKTOP_BACKEND_UNREACHABLE',
          error: 'Desktop backend unreachable.'
        })
      });
    });
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('SHOP1');
    await page.getByPlaceholder('••••••••').fill('shop1');
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Offline or backend unreachable/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toHaveCount(0);
    await page.unroute('**/api/auth.php?action=login');

    // 3. Aborted offline network request must never fall back to hardcoded dev credentials
    await page.route('**/api/auth.php?action=login', async route => {
      await route.abort('failed');
    });
    await page.getByRole('button', { name: /Admin/i }).click();
    await page.getByPlaceholder('admin').fill('ADMIN');
    await page.getByPlaceholder('••••••••').fill('admin');
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Offline or backend unreachable/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Masters' })).toHaveCount(0);
  });

  test('reconnect revalidates authorization first and preserves pending offline transactions in Re-Auth modal on 401', async ({ page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // Wait for initial post-login session revalidation + catalog hydration to finish before mocking reconnect 401
    const initialCatalogPromise = page.waitForResponse(
      r => r.url().includes('/api/sync.php?action=catalog') && r.status() === 200,
      { timeout: 15000 }
    );
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await initialCatalogPromise;

    // Seed a pending owned bill in barakah_sync_outbox_v1, expire the online token with a 401 mock on ?action=me,
    // and dispatch online reconnect event to trigger pre-sync revalidation
    const syncAttempts = [];
    const authMeAttempts = [];
    await page.route('**/api/sync.php**', async route => {
      syncAttempts.push(`${route.request().method()} ${route.request().url()}`);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, syncedBillIds: [] }) });
    });
    await page.route('**/api/auth.php?action=me', async route => {
      authMeAttempts.push(route.request().url());
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Session expired or invalid' }) });
    });

    await page.evaluate(() => {
      localStorage.setItem('barakah_sync_outbox_v1', JSON.stringify({
        bills: [{
          id: 'pw-off-bill-1',
          billNo: 'SH1-PW-OFF1',
          shopId: 'shop-1',
          date: '2026-12-28',
          time: '11:00 AM',
          customerCode: 'F1',
          customerName: 'CASH',
          cashier: 'QASHOP1',
          itemsCount: 1,
          totalQty: 1,
          grossAmount: 50,
          discountAmount: 0,
          costTotal: 40,
          netAmount: 50,
          paidAmount: 50,
          pendingAmount: 0,
          paymentMode: 'CASH',
          status: 'Completed',
          saleType: 'Retail',
          operationId: 'op-pw-off-preserve-1',
          ownerUsername: 'QASHOP1',
          ownerLevel: 'User',
          ownerShopId: 'shop-1',
          items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', qty: 1, rate: 50, cost: 40, total: 50 }]
        }],
        deltaOps: [],
        rejectedBills: [],
        nextGeneration: 1,
        _rev: 1
      }));
      window.dispatchEvent(new Event('online'));
    });

    await expect(page.getByRole('dialog', { name: 'Session Re-Authentication Required' })).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/1 pending transaction\(s\) are safely preserved locally/i)).toBeVisible();
    // Reconnect failed 401 BEFORE any /api/sync.php call was made, and pending bill remains intact in outbox
    expect(authMeAttempts.length).toBeGreaterThanOrEqual(1);
    expect(syncAttempts).toEqual([]);
    const outboxAfter401 = await page.evaluate(() => JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}'));
    expect((outboxAfter401.bills || []).length).toBe(1);
    expect(outboxAfter401.bills[0].operationId).toBe('op-pw-off-preserve-1');
  });

  test('AUTH-SIG-01: pins server ECDSA JWK in IndexedDB, allows verified offline login, and fails closed on tampering or missing OpenSSL', async ({ context, page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // 1. Online login caches ECDSA-signed offline grant & pins server JWK in IndexedDB
    const initialCatalogPromise = page.waitForResponse(
      r => r.url().includes('/api/sync.php?action=catalog') && r.status() === 200,
      { timeout: 15000 }
    );
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await initialCatalogPromise;

    const cryptoState = await page.evaluate(async () => {
      const credsRaw = JSON.parse(localStorage.getItem('barakah_offline_creds_v1') || '{}');
      const idbRes = await new Promise(resolve => {
        try {
          const req = indexedDB.open('barakah_security_keystore', 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('keys')) {
              db.createObjectStore('keys');
            }
          };
          req.onsuccess = () => {
            try {
              const db = req.result;
              if (!db.objectStoreNames.contains('keys')) {
                db.close();
                resolve({ hasPinnedJwk: false, hasDeviceHmacKey: false });
                return;
              }
              const tx = db.transaction('keys', 'readonly');
              const store = tx.objectStore('keys');
              const g1 = store.get('pinned_server_ecdsa_jwk_v2');
              const g2 = store.get('device_hmac_key_v2');
              tx.oncomplete = () => {
                db.close();
                resolve({ hasPinnedJwk: Boolean(g1.result), hasDeviceHmacKey: Boolean(g2.result) });
              };
              tx.onerror = () => {
                db.close();
                resolve({ hasPinnedJwk: false, hasDeviceHmacKey: false });
              };
            } catch {
              resolve({ hasPinnedJwk: false, hasDeviceHmacKey: false });
            }
          };
          req.onerror = () => resolve({ hasPinnedJwk: false, hasDeviceHmacKey: false });
        } catch {
          resolve({ hasPinnedJwk: false, hasDeviceHmacKey: false });
        }
      });
      return {
        qashop1: credsRaw.QASHOP1 || null,
        ...idbRes
      };
    });
    expect(cryptoState.qashop1).toBeTruthy();
    expect(cryptoState.qashop1.integrityMode).toBe('idb_hmac');
    expect(typeof cryptoState.qashop1.serverGrantSig).toBe('string');
    expect(cryptoState.qashop1.serverGrantSig.length).toBeGreaterThan(20);
    expect(cryptoState.hasPinnedJwk).toBe(true);
    expect(cryptoState.hasDeviceHmacKey).toBe(true);

    // 2. Log off, go offline, and verify offline login succeeds with valid ECDSA-signed grant
    await page.locator('.win-menubar-item').first().click();
    await page.locator('.win-dropdown-item', { hasText: /Log Off/i }).click();
    await page.getByRole('button', { name: /Yes, Exit/i }).click();

    await context.setOffline(true);
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });

    // 3. Log off and tamper localStorage grant role/signature -> offline login MUST fail closed
    await page.locator('.win-menubar-item').first().click();
    await page.locator('.win-dropdown-item', { hasText: /Log Off/i }).click();
    await page.getByRole('button', { name: /Yes, Exit/i }).click();

    await page.evaluate(() => {
      const map = JSON.parse(localStorage.getItem('barakah_offline_creds_v1') || '{}');
      if (map.QASHOP1?.grant) {
        map.QASHOP1.grant.role = 'Administrator';
        localStorage.setItem('barakah_offline_creds_v1', JSON.stringify(map));
      }
    });
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Offline or backend unreachable/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toHaveCount(0);
    await context.setOffline(false);

    // 4. Server response without ECDSA grant (offlineGrantAvailable: false) STILL allows online login
    //    while failing closed on offline cache, preserving pending + rejected outbox across offline/online
    //    transitions, and syncing valid bills idempotently once backend sync becomes reachable.
    const itemUnit = IS_REAL_PHP_MYSQL ? 'Kg' : 'Nos';
    await page.evaluate(unitLabel => {
      localStorage.setItem('barakah_sync_outbox_v1', JSON.stringify({
        bills: [{
          id: 'pw-keep-openssl',
          billNo: 'SH1-KEEP-OSSL',
          shopId: 'shop-1',
          date: '2026-12-28',
          time: '11:00 AM',
          customerCode: 'F1',
          customerName: 'CASH',
          cashier: 'QASHOP1',
          itemsCount: 1,
          totalQty: 1,
          grossAmount: 185,
          discountAmount: 0,
          costTotal: 140,
          netAmount: 185,
          paidAmount: 185,
          pendingAmount: 0,
          paymentMode: 'CASH',
          status: 'Completed',
          saleType: 'Retail',
          operationId: 'op-pw-preserve-openssl',
          ownerUsername: 'QASHOP1',
          ownerLevel: 'User',
          ownerShopId: 'shop-1',
          items: [{
            productId: 'qa-price-floor',
            code: '9107',
            name: 'QA-PRICE-FLOOR',
            unit: unitLabel,
            factorToBase: 1,
            baseQtyDeducted: 1,
            qty: 1,
            rate: 185,
            cost: 140,
            total: 185
          }]
        }],
        deltaOps: [],
        rejectedBills: [{
          bill: {
            id: 'pw-rej-openssl',
            billNo: 'SH1-REJ-OSSL',
            shopId: 'shop-1',
            date: '2026-12-28',
            time: '10:55 AM',
            customerCode: 'F1',
            customerName: 'CASH',
            cashier: 'QASHOP1',
            itemsCount: 1,
            totalQty: 1,
            grossAmount: 50,
            discountAmount: 0,
            costTotal: 140,
            netAmount: 50,
            paidAmount: 50,
            pendingAmount: 0,
            paymentMode: 'CASH',
            status: 'Completed',
            saleType: 'Retail',
            operationId: 'op-pw-rej-openssl',
            ownerUsername: 'QASHOP1',
            ownerLevel: 'User',
            ownerShopId: 'shop-1',
            items: [{
              productId: 'qa-price-floor',
              code: '9107',
              name: 'QA-PRICE-FLOOR',
              unit: unitLabel,
              factorToBase: 1,
              baseQtyDeducted: 1,
              qty: 1,
              rate: 185,
              cost: 140,
              total: 185
            }]
          },
          operationId: 'op-pw-rej-openssl',
          generation: 1,
          error: 'Simulated pre-existing server validation rejection',
          status: 422,
          rejectedAt: '2026-12-28T10:55:00.000Z',
          opStatus: 'rejected',
          ownerUsername: 'QASHOP1',
          ownerLevel: 'User',
          ownerShopId: 'shop-1'
        }],
        nextGeneration: 2,
        _rev: 1
      }));
    }, itemUnit);

    const stripOfflineGrantRoute = async route => {
      const realResp = await route.fetch();
      const json = await realResp.json();
      delete json.offlineGrant;
      delete json.offlineGrantCanonical;
      delete json.offlineGrantSig;
      delete json.offlineGrantPubKeyJwk;
      delete json.offlineGrantHmac;
      json.offlineGrantAvailable = false;
      await route.fulfill({
        status: realResp.status(),
        contentType: 'application/json',
        body: JSON.stringify(json)
      });
    };
    await page.route('**/api/auth.php?action=login*', stripOfflineGrantRoute);
    await page.route('**/api/auth.php?action=me*', stripOfflineGrantRoute);
    // Defer sync deterministically while testing login/reauth preservation (avoids login-vs-sync race)
    await page.route('**/api/sync.php*', async route => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: 'Simulated transient sync outage' })
        });
        return;
      }
      await route.continue();
    });

    const meNoGrantPromise = page.waitForResponse(
      r => r.url().includes('/api/auth.php') && r.url().includes('action=me') && r.status() === 200,
      { timeout: 15000 }
    );
    const deferredSyncPromise = page.waitForResponse(
      r => r.url().includes('/api/sync.php') && r.request().method() === 'POST' && r.status() === 503,
      { timeout: 15000 }
    );
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await Promise.all([meNoGrantPromise, deferredSyncPromise]);

    await expect.poll(async () => page.evaluate(() => {
      const outbox = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
      return (outbox.bills || []).some(b => b.operationId === 'op-pw-preserve-openssl');
    })).toBe(true);

    const postNoGrant = await page.evaluate(async () => {
      const tok = sessionStorage.getItem('barakah_api_token_v1');
      const storeResp = await fetch('/api/store.php', { headers: { Authorization: `Bearer ${tok}` } });
      const storeJson = await storeResp.json();
      const prod = (storeJson.store?.products || []).find(p => p.id === 'qa-price-floor');
      const billPresent = (storeJson.store?.bills || []).some(b => b.id === 'pw-keep-openssl');
      return {
        creds: JSON.parse(localStorage.getItem('barakah_offline_creds_v1') || '{}'),
        outbox: JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}'),
        stockBefore: Number(prod?.shopStocks?.['shop-1'] ?? 0),
        billPresent
      };
    });
    expect(postNoGrant.creds.QASHOP1).toBeUndefined();
    expect(postNoGrant.billPresent).toBe(false);
    expect((postNoGrant.outbox.bills || []).some(b => b.operationId === 'op-pw-preserve-openssl' && b.netAmount === 185)).toBe(true);
    expect((postNoGrant.outbox.rejectedBills || []).some(r => r.operationId === 'op-pw-rej-openssl' && r.opStatus === 'rejected')).toBe(true);

    // Log off and attempt offline login while no ECDSA grant is cached -> fails closed and preserves both outbox queues
    await page.locator('.win-menubar-item').first().click();
    await page.locator('.win-dropdown-item', { hasText: /Log Off/i }).click();
    await page.getByRole('button', { name: /Yes, Exit/i }).click();
    await expect(page.getByRole('button', { name: /Shop \/ Staff/i })).toBeVisible({ timeout: 10000 });
    // Unroute auth interceptors before simulating network offline (Playwright route.fetch() bypasses browser offline mode)
    await page.unroute('**/api/auth.php?action=login*');
    await page.unroute('**/api/auth.php?action=me*');
    await context.setOffline(true);
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByRole('button', { name: /Start Shop Counter/i })).toBeEnabled({ timeout: 10000 });
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toHaveCount(0);

    const offlineBlockedOutbox = await page.evaluate(() => JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}'));
    expect((offlineBlockedOutbox.bills || []).some(b => b.operationId === 'op-pw-preserve-openssl')).toBe(true);
    expect((offlineBlockedOutbox.rejectedBills || []).some(r => r.operationId === 'op-pw-rej-openssl')).toBe(true);

    // Return online, allow sync to complete while OpenSSL grant remains disabled, and verify authoritative commit & receipt
    await context.setOffline(false);
    await page.route('**/api/auth.php?action=login*', stripOfflineGrantRoute);
    await page.route('**/api/auth.php?action=me*', stripOfflineGrantRoute);
    await page.unroute('**/api/sync.php*');

    const syncSuccessPromise = page.waitForResponse(
      r => r.url().includes('/api/sync.php') && r.request().method() === 'POST' && r.status() === 200,
      { timeout: 15000 }
    );
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    const syncSuccessResp = await syncSuccessPromise;
    const syncSuccessJson = await syncSuccessResp.json();
    expect(syncSuccessJson.ok).toBe(true);

    if (IS_REAL_PHP_MYSQL) {
      expect(syncSuccessJson.syncedBillIds || []).toContain('pw-keep-openssl');
      expect((syncSuccessJson.syncedOperations || []).some(op => op.operationId === 'op-pw-preserve-openssl' && op.id === 'pw-keep-openssl')).toBe(true);

      await expect.poll(async () => page.evaluate(() => {
        const ob = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
        return {
          hasPending: (ob.bills || []).some(b => b.operationId === 'op-pw-preserve-openssl'),
          hasRejected: (ob.rejectedBills || []).some(r => r.operationId === 'op-pw-rej-openssl' && r.opStatus === 'rejected')
        };
      })).toEqual({ hasPending: false, hasRejected: true });

      const verifyRealEffects = await page.evaluate(async expectedBefore => {
        const tok = sessionStorage.getItem('barakah_api_token_v1');
        const headers = { Authorization: `Bearer ${tok}` };

        const recResp = await fetch('/api/delta.php?action=operation_receipt&operationId=op-pw-preserve-openssl', { headers });
        const recJson = await recResp.json();

        // Replay identical operationId+payload to verify idempotency causes zero duplicate bill or stock deduction
        const replayResp = await fetch('/api/sync.php', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bills: [{
              id: 'pw-keep-openssl',
              billNo: 'SH1-KEEP-OSSL',
              shopId: 'shop-1',
              date: '2026-12-28',
              time: '11:00 AM',
              customerCode: 'F1',
              customerName: 'CASH',
              cashier: 'QASHOP1',
              itemsCount: 1,
              totalQty: 1,
              grossAmount: 185,
              discountAmount: 0,
              costTotal: 140,
              netAmount: 185,
              paidAmount: 185,
              pendingAmount: 0,
              paymentMode: 'CASH',
              status: 'Completed',
              saleType: 'Retail',
              operationId: 'op-pw-preserve-openssl',
              ownerUsername: 'QASHOP1',
              ownerLevel: 'User',
              ownerShopId: 'shop-1',
              items: [{
                productId: 'qa-price-floor',
                code: '9107',
                name: 'QA-PRICE-FLOOR',
                unit: 'Kg',
                factorToBase: 1,
                baseQtyDeducted: 1,
                qty: 1,
                rate: 185,
                cost: 140,
                total: 185
              }]
            }]
          })
        });
        const replayJson = await replayResp.json();

        const recAfterResp = await fetch('/api/delta.php?action=operation_receipt&operationId=op-pw-preserve-openssl', { headers });
        const recAfterJson = await recAfterResp.json();

        const storeResp = await fetch('/api/store.php', { headers });
        const storeJson = await storeResp.json();
        const prod = (storeJson.store?.products || []).find(p => p.id === 'qa-price-floor');
        const matchingBills = (storeJson.store?.bills || []).filter(b => b.id === 'pw-keep-openssl');
        return {
          recStatus: recResp.status,
          recJson,
          recAfterJson,
          replayStatus: replayResp.status,
          replayJson,
          stockAfter: Number(prod?.shopStocks?.['shop-1'] ?? -1),
          expectedAfter: Number((expectedBefore - 1).toFixed(3)),
          matchingBillCount: matchingBills.length
        };
      }, postNoGrant.stockBefore);

      expect(verifyRealEffects.recStatus).toBe(200);
      expect(verifyRealEffects.recJson.found).toBe(true);
      expect(verifyRealEffects.recJson.entityId).toBe('pw-keep-openssl');
      expect(verifyRealEffects.recJson.operationType).toBe('pos_bill');
      expect(verifyRealEffects.replayStatus).toBe(200);
      expect(verifyRealEffects.replayJson.syncedBillIds || []).toContain('pw-keep-openssl');
      expect((verifyRealEffects.replayJson.syncedOperations || []).some(op => op.operationId === 'op-pw-preserve-openssl' && op.id === 'pw-keep-openssl')).toBe(true);
      expect(verifyRealEffects.replayJson.storeRevision).toBe(syncSuccessJson.storeRevision);
      expect(verifyRealEffects.recAfterJson.committedAt).toBe(verifyRealEffects.recJson.committedAt);
      expect(verifyRealEffects.matchingBillCount).toBe(1);
      expect(verifyRealEffects.stockAfter).toBe(verifyRealEffects.expectedAfter);
    }

    await page.unroute('**/api/auth.php?action=login*');
    await page.unroute('**/api/auth.php?action=me*');
  });

  test('AUTH-EXP-01: active offline grant expiry locks open POS session, blocks save/sync, survives reload, and preserves cart & outbox', async ({ page }) => {
    const creds = getQaCreds();
    await page.clock.install();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
      const origOnLineDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
      Object.defineProperty(navigator, 'onLine', {
        get: () => {
          if (localStorage.getItem('pw_force_offline') === '1') return false;
          return origOnLineDesc?.get ? origOnLineDesc.get.call(navigator) : true;
        },
        configurable: true
      });
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // 1. Online login -> wait for catalog -> add 9107 to POS cart & seed pre-expiry outbox bill
    const initialCatalogPromise = page.waitForResponse(
      r => r.url().includes('/api/sync.php?action=catalog') && r.status() === 200,
      { timeout: 15000 }
    );
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await initialCatalogPromise;

    const codeInput = page.locator('input[data-nav-order="100"]');
    const qtyInput = page.locator('input[data-nav-order="140"]');
    await codeInput.fill('9107');
    await codeInput.press('Enter');
    await expect(qtyInput).toBeFocused();
    await qtyInput.press('Enter');
    await expect(page.locator('table.vanigam-grid tbody input[value*="QA-PRICE-FLOOR"]')).toHaveCount(1);

    await page.evaluate(() => {
      localStorage.setItem('pw_force_offline', '1');
      localStorage.setItem('barakah_sync_outbox_v1', JSON.stringify({
        bills: [{
          id: 'pw-exp-bill-1',
          billNo: 'SH1-PW-EXP1',
          shopId: 'shop-1',
          date: '2026-12-29',
          time: '10:00 AM',
          customerCode: 'F1',
          customerName: 'CASH',
          cashier: 'QASHOP1',
          itemsCount: 1,
          totalQty: 1,
          grossAmount: 185,
          discountAmount: 0,
          costTotal: 140,
          netAmount: 185,
          paidAmount: 185,
          pendingAmount: 0,
          paymentMode: 'CASH',
          status: 'Completed',
          saleType: 'Retail',
          operationId: 'op-pw-exp-preserve-1',
          ownerUsername: 'QASHOP1',
          ownerLevel: 'User',
          ownerShopId: 'shop-1',
          items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', qty: 1, rate: 185, cost: 140, total: 185 }]
        }],
        deltaOps: [],
        rejectedBills: [],
        nextGeneration: 1,
        _rev: 1
      }));
    });

    // 2. Simulate offline API + advance clock past 72h grant expiry while POS session stays open
    await page.route('**/api/**', async route => {
      await route.abort('failed');
    });
    await page.clock.fastForward(73 * 3600 * 1000);
    await page.clock.runFor(6000);

    const reAuthDialog = page.getByRole('dialog', { name: 'Session Re-Authentication Required' });
    await expect(reAuthDialog).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/1 pending transaction\(s\) are safely preserved locally/i)).toBeVisible();

    // Background POS shell MUST be inert & Escape/Ctrl+S MUST NOT dismiss Re-Auth modal or mutate outbox
    expect(await page.evaluate(() => Boolean(document.querySelector('.win-pos-docked')?.closest('[inert]')))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(reAuthDialog).toBeVisible();
    await page.keyboard.press('Control+s');
    await expect(reAuthDialog).toBeVisible();

    // 3. Reload while offline & expired -> Re-Auth modal immediately blocks interaction and preserves outbox
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(reAuthDialog).toBeVisible({ timeout: 10000 });
    const outboxOnReload = await page.evaluate(() => JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}'));
    expect((outboxOnReload.bills || []).length).toBe(1);
    expect(outboxOnReload.bills[0].operationId).toBe('op-pw-exp-preserve-1');

    // 4. Reconnect while expired -> sync.php MUST NOT be called until user re-authenticates online
    await page.unroute('**/api/**');
    const syncCallsWhileExpired = [];
    await page.route('**/api/sync.php**', async route => {
      syncCallsWhileExpired.push(`${route.request().method()} ${route.request().url()}`);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, syncedBillIds: [] }) });
    });
    await page.evaluate(() => {
      localStorage.removeItem('pw_force_offline');
      window.dispatchEvent(new Event('online'));
    });
    await page.waitForTimeout(300);
    expect(syncCallsWhileExpired).toEqual([]);
    await expect(reAuthDialog).toBeVisible();
    await page.unroute('**/api/sync.php**');

    // 5. Align clock back to real time for fresh server-issued grant on online re-auth, then verify
    await page.clock.setSystemTime(Date.now());
    await reAuthDialog.locator('input[type="password"]').fill(creds.shop1);
    await reAuthDialog.getByRole('button', { name: /Verify & Resume Sync/i }).click();
    await expect(reAuthDialog).toBeHidden({ timeout: 15000 });
    expect(await page.evaluate(() => Boolean(document.querySelector('.win-pos-docked')?.closest('[inert]')))).toBe(false);
  });

  test('AUTH-EXP-01: blocks POS handleSaveBill and Admin mutations immediately upon expiry before modifying stock or outbox', async ({ context, page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // 1. POS transaction save entrypoint guard: login as QASHOP1, add item to cart, go offline, expire identity right before Ctrl+S
    const initialCatalogPromise = page.waitForResponse(
      r => r.url().includes('/api/sync.php?action=catalog') && r.status() === 200,
      { timeout: 15000 }
    );
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await initialCatalogPromise;

    const codeInput = page.locator('input[data-nav-order="100"]');
    const qtyInput = page.locator('input[data-nav-order="140"]');
    await codeInput.fill('9107');
    await codeInput.press('Enter');
    await expect(qtyInput).toBeFocused();
    await qtyInput.press('Enter');
    await expect(page.locator('table.vanigam-grid tbody input[value*="QA-PRICE-FLOOR"]')).toHaveCount(1);

    await context.setOffline(true);
    await page.evaluate(() => {
      const id = JSON.parse(sessionStorage.getItem('barakah_api_identity_v1') || '{}');
      id.grantExpiresAt = new Date(Date.now() - 5000).toISOString();
      id.expiresAt = new Date(Date.now() - 5000).toISOString();
      sessionStorage.setItem('barakah_api_identity_v1', JSON.stringify(id));
    });

    // Trigger Save button immediately (before 5s interval fires) -> handleSaveBill blocks save, preserves cart, opens Re-Auth modal
    await page.locator('.action-btn[title*="Save Bill"]').click();
    const reAuthDialog = page.getByRole('dialog', { name: 'Session Re-Authentication Required' });
    await expect(reAuthDialog).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('dialog', { name: /Credit Confirmation/i })).toHaveCount(0);
    await expect(page.locator('table.vanigam-grid tbody input[value*="QA-PRICE-FLOOR"]')).toHaveCount(1);
    const outboxAfterBlockedSave = await page.evaluate(() => JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}'));
    expect((outboxAfterBlockedSave.bills || []).length).toBe(0);

    // 2. Admin suspend/resume focus guard: log off, reconnect, login as QAADMIN, go offline, expire identity & trigger window focus
    await context.setOffline(false);
    await reAuthDialog.getByRole('button', { name: /Log Off/i }).click();
    await page.getByPlaceholder('admin').fill('QAADMIN');
    await page.getByPlaceholder('••••••••').fill(creds.admin);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByRole('button', { name: 'Masters' })).toBeVisible({ timeout: 15000 });

    await context.setOffline(true);
    await page.evaluate(() => {
      const id = JSON.parse(sessionStorage.getItem('barakah_api_identity_v1') || '{}');
      id.grantExpiresAt = new Date(Date.now() - 5000).toISOString();
      id.expiresAt = new Date(Date.now() - 5000).toISOString();
      sessionStorage.setItem('barakah_api_identity_v1', JSON.stringify(id));
      window.dispatchEvent(new Event('focus'));
    });

    await expect(reAuthDialog).toBeVisible({ timeout: 10000 });
    expect(await page.evaluate(() => Boolean(document.querySelector('aside.bb-sidebar')?.closest('[inert]')))).toBe(true);
  });

  test('Electron 502 DESKTOP_BACKEND_UNREACHABLE outage allows unexpired offline_grant POS billing without false re-auth lockout', async ({ page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
      window.isElectron = true;
      window.electronAPI = {
        platform: 'win32',
        isElectron: true,
        minimizeWindow: () => {},
        toggleMaximizeWindow: () => {},
        closeWindow: () => {}
      };
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // 1. Online login caches ECDSA-signed offline grant, then log off
    const initialCatalogPromise = page.waitForResponse(
      r => r.url().includes('/api/sync.php?action=catalog') && r.status() === 200,
      { timeout: 15000 }
    );
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await initialCatalogPromise;

    await page.locator('.win-menubar-item').first().click();
    await page.locator('.win-dropdown-item', { hasText: /Log Off/i }).click();
    await page.getByRole('button', { name: /Yes, Exit/i }).click();

    // 2. Simulate Electron backend outage (502 DESKTOP_BACKEND_UNREACHABLE on login & health while navigator.onLine is true)
    await page.route('**/api/auth.php?action=login', async route => {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'DESKTOP_BACKEND_UNREACHABLE', error: 'Desktop backend unreachable.' })
      });
    });
    await page.route('**/api/health.php', async route => {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'DESKTOP_BACKEND_UNREACHABLE', error: 'Desktop backend unreachable.' })
      });
    });

    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();

    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(300);
    await expect(page.getByRole('dialog', { name: 'Session Re-Authentication Required' })).toHaveCount(0);
    expect(await page.evaluate(() => Boolean(document.querySelector('.win-pos-docked')?.closest('[inert]')))).toBe(false);
  });
});
