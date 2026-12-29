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
});
