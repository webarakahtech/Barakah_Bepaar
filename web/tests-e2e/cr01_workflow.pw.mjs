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
import * as XLSX from 'xlsx';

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

    // Reopen downloaded .xlsx and verify sheets, filtered row & numeric cell types ('n')
    const dlPath = await dl.path();
    expect(dlPath).toBeTruthy();
    const wb = XLSX.read(fs.readFileSync(dlPath), { type: 'buffer' });
    expect(wb.SheetNames).toEqual(
      expect.arrayContaining(['Product Stock', 'Date-Wise Movements', 'Lot-Batch Balances', 'Summary & Filters'])
    );
    const prodWs = wb.Sheets['Product Stock'];
    const prodRows = XLSX.utils.sheet_to_json(prodWs);
    const e2eRow = prodRows.find(r => String(r['Product Name'] || '').includes('CR01_UI_TURMERIC'));
    expect(e2eRow).toBeTruthy();
    expect(e2eRow['Current Stock']).toBe(50);
    const hasNumericCellType = Object.keys(prodWs).some(
      addr => !addr.startsWith('!') && prodWs[addr]?.t === 'n' && prodWs[addr]?.v === 50
    );
    expect(hasNumericCellType).toBe(true);

    // Also assert Date-Wise Movements & Lot-Batch Balances sheets match UI
    const mvRows = XLSX.utils.sheet_to_json(wb.Sheets['Date-Wise Movements']);
    const lotRows = XLSX.utils.sheet_to_json(wb.Sheets['Lot-Batch Balances']);
    expect(mvRows.some(m => String(m['Lot / Batch'] || '').includes('LOT-E2E-1') && m.Type === 'PURCHASE_INWARD')).toBe(true);
    expect(lotRows.some(l => String(l['Product Name'] || '').includes('CR01_UI_TURMERIC'))).toBe(true);

    // Light & Dark Mode Stock Report screenshots
    await page.screenshot({ path: testInfo.outputPath('cr01-stock-report-light.png') });
    await page.getByTitle('Toggle Light / Dark theme').click();
    await page.screenshot({ path: testInfo.outputPath('cr01-stock-report-dark.png') });

    // Check Date-Wise Movements & Lot/Batch Balances sub-tabs
    await page.getByRole('button', { name: /Date-Wise Movements/i }).click();
    await expect(page.locator('td', { hasText: 'LOT-E2E-1' }).first()).toBeVisible();
    await page.getByRole('button', { name: /Lot \/ Batch Balances/i }).click();
    await expect(page.locator('td', { hasText: 'Unattributed Legacy Stock' }).first()).toBeVisible();

    // Helper to query authoritative backend purchase count for CR01_UI_TURMERIC using active browser session
    const fetchBackendTurmericPurchaseCount = async () => {
      return await page.evaluate(async () => {
        const token = sessionStorage.getItem('barakah_api_token_v1') || localStorage.getItem('barakah_api_token_v1') || '';
        const resp = await fetch('/api/store.php', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        const json = await resp.json();
        return (json?.store?.purchases || []).filter(p => String(p.productName || '').includes('CR01_UI_TURMERIC')).length;
      });
    };
    const countBefore5a = await fetchBackendTurmericPurchaseCount();
    expect(countBefore5a).toBe(1);

    // 5a. Masters -> Existing Product: real server commit + interrupted HTTP ACK -> reload -> Pending Lock -> UI recovery -> single tx
    await page.getByRole('button', { name: 'Masters', exact: true }).click();
    await page.getByRole('button', { name: /Add Product \/ Receive Stock/i }).click();
    await page.getByRole('button', { name: /Existing Product/i }).click();
    await page.getByPlaceholder('Type MANJAL, 614, 8901...').fill('CR01_UI_TURMERIC');
    await page.getByPlaceholder('e.g. 50').fill('10');
    await page.getByPlaceholder('e.g. 150.00').fill('140');
    let failMastersPur = true;
    await page.route('**/api/delta.php?action=purchase_inward*', async route => {
      if (failMastersPur) {
        failMastersPur = false;
        const committedResp = await route.fetch();
        expect(committedResp.status()).toBe(200);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await page.getByRole('button', { name: /Save Stock Entry/i }).click();
    await expect(page.getByText(/Pending Server Confirmation/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Discard If Not On Server/i })).toHaveCount(0);

    // Reload browser -> reopen Masters Receive dialog -> outcome_unknown lock & disabled Save must persist
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByRole('button', { name: 'Masters', exact: true })).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: 'Masters', exact: true }).click();
    await page.getByRole('button', { name: /Add Product \/ Receive Stock/i }).click();
    await expect(page.getByText(/Pending Server Confirmation/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Save Stock Entry/i })).toBeDisabled();
    await expect(page.getByRole('button', { name: /Discard If Not On Server/i })).toHaveCount(0);

    await page.getByRole('button', { name: /Verify \/ Retry Existing Submission/i }).click();
    await expect(page.getByRole('button', { name: /Save Stock Entry/i })).toBeHidden({ timeout: 10000 });
    await page.unroute('**/api/delta.php?action=purchase_inward*');
    expect(await fetchBackendTurmericPurchaseCount()).toBe(2);

    // 5b. Purchase Module: real server commit + interrupted HTTP ACK -> reload -> outcome_unknown lock -> UI recovery -> single tx
    await page.getByRole('button', { name: 'Purchase', exact: true }).click();
    const purInwardCard = page.locator('.bb-card', { hasText: 'Wholesale Purchase Inward' });
    const purProdSelect = purInwardCard.locator('form select').filter({ has: page.locator('option', { hasText: 'CR01_UI_TURMERIC' }) }).first();
    const turmericOptVal = await purProdSelect.locator('option', { hasText: 'CR01_UI_TURMERIC' }).first().getAttribute('value');
    expect(turmericOptVal).toBeTruthy();
    await purProdSelect.selectOption(turmericOptVal);
    let failFirstPur = true;
    await page.route('**/api/delta.php?action=purchase_inward*', async route => {
      if (failFirstPur) {
        failFirstPur = false;
        const committedResp = await route.fetch();
        expect(committedResp.status()).toBe(200);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await page.getByRole('button', { name: /Save Purchase Inward/i }).click();
    await expect(page.getByText(/Pending Server Confirmation/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Discard If Not On Server/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Verify \/ Retry Existing Purchase/i })).toBeVisible();

    // Reload browser and navigate back to Purchase -> outcome_unknown lock & disabled Save must persist
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByRole('button', { name: 'Purchase', exact: true })).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: 'Purchase', exact: true }).click();
    await expect(page.getByText(/Pending Server Confirmation/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Save Purchase Inward/i })).toBeDisabled();
    await expect(page.getByRole('button', { name: /Discard If Not On Server/i })).toHaveCount(0);

    // Reconcile the exact pending purchase safely without duplicating
    await page.getByRole('button', { name: /Verify \/ Retry Existing Purchase/i }).click();
    await expect(page.getByText(/Pending Server Confirmation/i)).toBeHidden({ timeout: 10000 });
    await page.unroute('**/api/delta.php?action=purchase_inward*');
    expect(await fetchBackendTurmericPurchaseCount()).toBe(3);

    if (IS_REAL_PHP_MYSQL) {
      const snap = JSON.parse(
        execFileSync('php', [path.resolve(import.meta.dirname, '../../tests/seed_mysql_qa.php'), 'inspect'], {
          encoding: 'utf8'
        })
      );
      const dbCount = (snap.purchases || []).filter(p => String(p.product_id || '').includes('cr01-ui') || String(p.invoice_no || '').startsWith('PINV-')).length;
      expect(dbCount).toBe(3);
    }

    expect(errors).toEqual([]);
  });
});
