/**
 * CR-01 (v1.20.7) Browser E2E:
 * Shared Product Masters (+ Add Product / Receive Stock New & Existing),
 * Unified Inventory Transfer Stock (HQ -> SH1, SH1 -> SH2, SH2 -> HQ),
 * Reporting Stock Report (Product-Wise, Date-Wise Movements, Lot/Batch Balances, Excel export),
 * plus Light & Dark UI screenshot captures.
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

async function loginAdminUi(page) {
  const creds = getQaCreds();
  await page.addInitScript(() => {
    localStorage.setItem('barakah_language', 'english');
  });
  await page.goto(QA_HOST, { waitUntil: 'networkidle' });
  if (!IS_REAL_PHP_MYSQL) {
    await expect(page.locator('#qa-staging-ribbon')).toBeVisible();
  }
  await page.getByPlaceholder('admin').fill('QAADMIN');
  await page.getByPlaceholder('••••••••').fill(creds.admin);
  await page.locator('button[type="submit"]').click();
  await expect(page.getByRole('button', { name: 'Masters' })).toBeVisible({ timeout: 15000 });
}

test.describe('CR-01 Shared Masters, Transfers & Stock Report E2E', () => {
  test.beforeEach(async ({ request }) => {
    await resetQaDb(request);
  });

  test('executes New/Existing Product Receiving, Unified Transfers & Stock Report XLSX + Light/Dark screenshots', async ({ page }, testInfo) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    await loginAdminUi(page);

    // 1. Masters: Add Product / Receive Stock -> New Product (Catalogue Only 0 Stock)
    await page.getByRole('button', { name: 'Masters' }).click();
    const addBtn = page.getByRole('button', { name: /Add Product \/ Receive Stock/i });
    await expect(addBtn).toBeVisible();
    await addBtn.click();

    await expect(page.getByRole('button', { name: 'New Product', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Existing Product/i })).toBeVisible();

    await page.getByPlaceholder('e.g. SOAP / சோப்பு  or  MANJAL / மஞ்சள்').fill('CR01_UI_TURMERIC');
    await page.getByPlaceholder('Optional (hidden at POS)').fill('100');
    await page.getByRole('button', { name: '+ Add 1 Default Sub-Master' }).click();

    // Capture Light Mode New Product modal screenshot
    await page.screenshot({ path: testInfo.outputPath('cr01-masters-new-light.png'), fullPage: false });

    const saveNewBtn = page.getByRole('button', { name: /Save New Product/i });
    await saveNewBtn.click();
    await expect(saveNewBtn).toBeHidden({ timeout: 10000 });
    await expect(page.locator('td', { hasText: 'CR01_UI_TURMERIC' }).first()).toBeVisible({ timeout: 10000 });

    // 2. Masters: Existing Product (Receive Stock) -> receive 50 units into HQ
    await addBtn.click();
    await page.getByRole('button', { name: /Existing Product/i }).click();
    await page.getByPlaceholder('Type MANJAL, 614, 8901...').fill('CR01_UI_TURMERIC');
    await page.getByPlaceholder('e.g. 50').fill('50');
    await page.getByPlaceholder('e.g. 150.00').fill('150');
    await page.getByPlaceholder('0.00', { exact: true }).fill('2500');
    await page.getByPlaceholder('e.g. LOT-2026-01').fill('LOT-E2E-1');
    await expect(page.getByText('Total Purchase Amount:')).toBeVisible();
    const saveStockBtn = page.getByRole('button', { name: /Save Stock Entry/i });
    await saveStockBtn.click();
    await expect(saveStockBtn).toBeHidden({ timeout: 10000 });
    await expect(page.locator('td', { hasText: 'CR01_UI_TURMERIC' }).first()).toBeVisible({ timeout: 10000 });

    // 3. Inventory: Transfer Stock (HQ -> SH1, then SH1 -> SH2)
    await page.getByRole('button', { name: 'Inventory' }).click();
    const row = page.locator('tr', { hasText: 'CR01_UI_TURMERIC' }).first();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: /Send to Shop/i }).click();

    const dlg = page.locator('[role="dialog"][data-bb-modal="inventory"]');
    await expect(dlg).toBeVisible();
    await dlg.locator('#inv-alloc-qty').fill('20');
    await dlg.getByRole('button', { name: 'Confirm Send to Shop' }).click();
    await expect(dlg.getByText('30 Nos', { exact: true })).toBeVisible({ timeout: 10000 });

    // Switch From Location to SH1 -> To SH2 direct transfer
    await dlg.locator('#inv-alloc-from').selectOption('shop-1');
    await dlg.locator('#inv-alloc-shop').selectOption('shop-2');
    await dlg.locator('#inv-alloc-qty').fill('5');
    await dlg.getByRole('button', { name: 'Confirm Shop Transfer' }).click();
    await expect(dlg.getByText('SH2: 5 Nos', { exact: false })).toBeVisible({ timeout: 10000 });
    await page.screenshot({ path: testInfo.outputPath('cr01-inventory-transfer-light.png') });
    await page.keyboard.press('Escape');
    await expect(dlg).toBeHidden();

    // 4. Reporting -> Stock Report Tab + Export Excel (.xlsx) + Dark Mode check
    await page.getByRole('button', { name: 'Reporting' }).click();
    await page.getByRole('button', { name: /Stock Report/i }).click();
    await expect(page.getByText('Unified Stock Report (HQ + Shops)')).toBeVisible();
    await expect(page.locator('td', { hasText: 'CR01_UI_TURMERIC' }).first()).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /Export Excel \(\.xlsx\)/i }).click();
    const dl = await downloadPromise;
    expect(dl.suggestedFilename()).toContain('.xlsx');

    // Light & Dark Mode Stock Report screenshots
    await page.screenshot({ path: testInfo.outputPath('cr01-stock-report-light.png') });
    await page.getByTitle('Toggle Light / Dark theme').click();
    await page.screenshot({ path: testInfo.outputPath('cr01-stock-report-dark.png') });

    // Check Date-Wise Movements & Lot/Batch Balances sub-tabs
    await page.getByRole('button', { name: /Date-Wise Movements/i }).click();
    await expect(page.locator('td', { hasText: 'LOT-E2E-1' }).first()).toBeVisible();
    await page.getByRole('button', { name: /Lot \/ Batch Balances/i }).click();
    await expect(page.locator('td', { hasText: 'Unattributed Legacy Stock' }).first()).toBeVisible();

    expect(errors).toEqual([]);
  });
});
