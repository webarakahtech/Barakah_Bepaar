/**
 * CR-04 Phase A Browser E2E:
 *  - Official Desktop Download (/download) + Login link + Honest Unsigned SmartScreen disclosure + HTML-fallback guard
 *  - P0 Vimbar New Product pack normalization (Box x 60 + Opening Stock -> 300 HQ stock, NOT 0) & space-collapsed search ("Vimbar" -> "VIM BAR")
 *  - Shop Terminal Activation Gate on failed initial sync + Retry unlock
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
    shop1: process.env.QA_SHOP1_PASS || 'qa-shop1-pass'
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

test.describe('CR-04 Phase A Web Download, Vimbar Inventory & Shop Activation Gate E2E', () => {
  test.beforeEach(async ({ request }) => {
    await resetQaDb(request);
  });

  test('renders /download cleanly with unsigned SmartScreen disclosure and never serves HTML as EXE', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    const dlLink = page.getByRole('link', { name: /Download Desktop App \(Windows\)/i });
    await expect(dlLink).toBeVisible({ timeout: 10000 });
    await dlLink.click();

    await expect(page.getByRole('heading', { name: /Download Barakah Bepaar for Windows/i })).toBeVisible();
    await expect(page.getByText(/Unsigned NSIS Installer/i).first()).toBeVisible();
    await expect(page.getByText(/More info/i).first()).toBeVisible();
    await expect(page.getByText(/One offline billing terminal per shop/i).first()).toBeVisible();
    await expect(page.getByText(/Installer Binary Upload Pending|Download Blocked/i)).toBeVisible();

    await page.getByRole('link', { name: /Back to Sign In/i }).click();
    await expect(page.getByRole('button', { name: /Login to HQ Dashboard/i })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('persists Vimbar 1 Box = 60 Opening Stock (300 HQ units) and matches "Vimbar" search across Masters & POS', async ({ page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    await page.getByPlaceholder('admin').fill('QAADMIN');
    await page.getByPlaceholder('••••••••').fill(creds.admin);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByRole('button', { name: 'Masters' })).toBeVisible({ timeout: 15000 });

    await page.getByRole('button', { name: 'Masters' }).click();
    await page.getByRole('button', { name: /Add Product \/ Receive Stock/i }).click();

    await page.getByPlaceholder('e.g. SOAP / சோப்பு  or  MANJAL / மஞ்சள்').fill('VIM BAR');
    const modal = page.locator('.bb-card').filter({ has: page.getByRole('button', { name: /Save New Product/i }) });
    await expect(modal).toBeVisible({ timeout: 5000 });
    // Switch Unit to Box and set pack content to 60
    const unitSelect = modal.locator('select').nth(1);
    await unitSelect.selectOption('Box');
    await modal.getByPlaceholder('e.g. 10').fill('60');
    await modal.locator('select').nth(3).selectOption({ index: 1 });
    await modal.getByPlaceholder('Optional (hidden at POS)').fill('1000');

    // Add Pack & Loose Pair (Box + Nos/Pcs) -> auto-normalizes Box x 60 + pre-populates rates
    await modal.getByRole('button', { name: /\+ Pack & Loose Pair/i }).click();
    await modal.getByRole('button', { name: /Opening Stock \(No Payable\)/i }).click();
    await modal.getByPlaceholder(/e\.g\. 50/i).fill('5');
    await expect(modal.getByText(/= \+300/)).toBeVisible();

    await modal.getByRole('button', { name: /Save New Product/i }).click();
    await expect(modal).toBeHidden({ timeout: 10000 });

    // Search "Vimbar" (no space) in Admin global search -> MUST find VIM BAR with 300 stock (not 0!)
    const globalSearch = page.getByPlaceholder(/Search products, bills/i);
    await globalSearch.fill('Vimbar');
    const vimRow = page.locator('tr', { hasText: 'VIM BAR' }).first();
    await expect(vimRow).toBeVisible({ timeout: 10000 });
    await expect(vimRow).toContainText('300');
  });

  test('gates Shop Classic POS when initial catalog sync fails and unlocks cleanly on Retry', async ({ page }) => {
    const creds = getQaCreds();
    let failStore = true;
    await page.route('**/api/store.php*', async (route) => {
      if (failStore && route.request().method() === 'GET') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: 'Simulated initial sync outage' })
        });
        return;
      }
      await route.continue();
    });

    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();

    // Classic POS must stay locked behind Activation Gate and show Retry once initial outage settles
    await expect(page.getByText(/Initial Shop Sync Incomplete/i)).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: /Retry Initial Sync/i })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toHaveCount(0);

    // Clear outage and click Retry Initial Sync -> unlocks Classic POS immediately
    failStore = false;
    await page.getByRole('button', { name: /Retry Initial Sync/i }).click();
    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
  });
});
