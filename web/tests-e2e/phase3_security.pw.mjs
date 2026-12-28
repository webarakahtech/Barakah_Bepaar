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
});
