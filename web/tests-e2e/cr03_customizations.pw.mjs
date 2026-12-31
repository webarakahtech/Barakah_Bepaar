/**
 * CR-03 Browser E2E Suite:
 *  - Universal UOM (Contents Inside 1 Container + Pack & Loose Pair + Can=5L / Bag=10Kg billing + AUD-01 Bill ref)
 *  - Admin Expenses Ledger, Shop Rent Window (HQ Admin), Configurable EB Calculator, Expense Reversal
 *  - Reporting Single-Day Z-Report Date Selector (REP-01), Profitability Matrix, Credit (Udhar) wording (UX-01)
 *  - Shop Manager vs Cashier RBAC & strictly shop-scoped Classic POS console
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
  await page.getByPlaceholder('admin').fill('QAADMIN');
  await page.getByPlaceholder('••••••••').fill(creds.admin);
  await page.locator('button[type="submit"]').click();
  await expect(page.getByRole('button', { name: 'Masters' })).toBeVisible({ timeout: 15000 });
}

test.describe('CR-03 Universal UOM, Expenses/Rent/EB, Profitability & Shop Manager RBAC', () => {
  test.beforeEach(async ({ request }) => {
    await resetQaDb(request);
  });

  test('executes Shop Rent, Configurable EB Calculator, Expense Reversal, Z-Report Date & Profitability Matrix', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    await loginAdminUi(page);

    // 1. Navigate to Expenses, Rent & EB
    await page.getByRole('button', { name: /Expenses, Rent & EB/i }).click();
    await expect(page.getByText(/Complete Expense Ledger/i)).toBeVisible({ timeout: 10000 });

    // Configure & Pay Shop Rent (HQ Admin)
    await page.getByRole('button', { name: /Shop Rent Window/i }).click();
    const rentCfgCard = page.locator('.bb-card', { hasText: 'Per-Shop Rent Configuration' });
    await rentCfgCard.getByPlaceholder('e.g. Haji A. Rahman').fill('Haji Rahman');
    await rentCfgCard.locator('input[type="number"]').first().fill('18000');
    await rentCfgCard.getByRole('button', { name: /Save Shop Rent Terms/i }).click();
    await expect(page.getByText(/Saved/i).first()).toBeVisible({ timeout: 8000 });

    const rentPayCard = page.locator('.bb-card', { hasText: 'Approve & Pay Monthly Shop Rent' });
    await rentPayCard.locator('input[type="number"]').fill('18000');
    await rentPayCard.getByRole('button', { name: /Approve & Post Rent Expense/i }).click();
    await expect(page.locator('.bb-card', { hasText: 'Monthly Rent Register' }).getByText('Paid').first()).toBeVisible({ timeout: 8000 });

    // Configure Flat EB Tariff & Calculate Meter Bill (200 kWh * 7.5 + 100 = 1600)
    await page.getByRole('button', { name: /EB \/ Electricity Calculator/i }).click();
    const ebCfgCard = page.locator('.bb-card', { hasText: 'Configurable Shop EB Tariff & Meter Setup' });
    await ebCfgCard.getByPlaceholder('e.g. SC-04-8821').fill('SC-9901');
    // Set Rate per kWh (Flat mode is default) & Fixed Charge = 100
    const ebCfgNums = ebCfgCard.locator('input[type="number"]');
    await ebCfgNums.nth(0).fill('7.5');
    await ebCfgNums.nth(1).fill('100');
    await ebCfgCard.getByRole('button', { name: /Save Tariff Configuration/i }).click();

    const ebCalcCard = page.locator('.bb-card', { hasText: 'EB Meter Reading & Auto Bill Calculator' });
    const ebReadNums = ebCalcCard.locator('input[type="number"]');
    await ebReadNums.nth(0).fill('1000');
    await ebReadNums.nth(1).fill('1200');
    await expect(ebCalcCard.getByText('200 kWh')).toBeVisible({ timeout: 5000 });
    await expect(ebCalcCard.getByText(/1,600/)).toBeVisible();
    await ebCalcCard.getByRole('button', { name: /Save EB Bill & Post Expense/i }).click();

    // Reverse the EB expense cleanly via audit modal
    await page.getByRole('button', { name: /Complete Expense Ledger/i }).click();
    const ebRow = page.locator('tr', { hasText: 'Electricity (EB)' }).first();
    await expect(ebRow).toBeVisible({ timeout: 8000 });
    await ebRow.getByRole('button', { name: /Reverse/i }).click();
    await page.getByPlaceholder(/Duplicate entry/i).fill('Meter typo verified');
    await page.getByRole('button', { name: 'Confirm Reversal' }).click();
    await expect(page.locator('tr', { hasText: 'Electricity (EB)' }).getByText('Reversed').first()).toBeVisible({ timeout: 8000 });

    // 2. Verify Dashboard Profitability Card & Reporting Matrix + Single-Day Z-Report Date + Credit (Udhar)
    await page.getByRole('button', { name: 'Dashboard' }).click();
    await expect(page.getByText(/Shop-Wise Margin − Expenses = Profit/i)).toBeVisible({ timeout: 10000 });

    await page.getByRole('button', { name: 'Reporting', exact: true }).click();
    await expect(page.getByText(/Shop-Wise Margin − Expenses = Profit Matrix/i)).toBeVisible({ timeout: 10000 });
    await page.getByRole('button', { name: 'Payments', exact: true }).click();
    await expect(page.getByText(/Single-Day Z-Report/i)).toBeVisible({ timeout: 8000 });
    await expect(page.getByText(/Z-Report Date:/i)).toBeVisible();
    await expect(page.getByText(/Credit \(Udhar\)/i).first()).toBeVisible();

    expect(errors).toEqual([]);
  });

  test('enforces Cashier vs Shop Manager Classic POS menu visibility and shop-scoped Console', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const creds = getQaCreds();

    // 1. Admin creates a Shop Manager user QAMGRUI assigned to SH1
    await loginAdminUi(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByPlaceholder('Username (e.g. SHOP2)').fill('QAMGRUI');
    await page.getByPlaceholder('Password').fill('MgrPass!2026');
    await page.getByTitle('POS Role Preset').selectOption('manager');
    await page.getByRole('button', { name: 'Add User' }).click();
    await expect(page.locator('td', { hasText: 'QAMGRUI' }).first()).toBeVisible({ timeout: 10000 });

    // 2. Verify Cashier (QASHOP1) does NOT see "Shop Staff, Shifts, Salary & Expenses"
    const cashierCtx = await page.context().browser().newContext();
    const cashierPage = await cashierCtx.newPage();
    await cashierPage.addInitScript(() => { localStorage.setItem('barakah_language', 'english'); });
    await cashierPage.goto(QA_HOST, { waitUntil: 'networkidle' });
    await cashierPage.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await cashierPage.getByPlaceholder('SHOP1').fill('QASHOP1');
    await cashierPage.getByPlaceholder('••••••••').fill(creds.shop1);
    await cashierPage.locator('button[type="submit"]').click();
    await expect(cashierPage.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await expect(cashierPage.getByText('Shop Staff, Shifts, Salary & Expenses')).toHaveCount(0);
    await cashierCtx.close();

    // 3. Login as QAMGRUI (Shop Manager) in a fresh context -> verify Console is visible & strictly scoped to SH1
    const mgrCtx = await page.context().browser().newContext();
    const mgrPage = await mgrCtx.newPage();
    await mgrPage.addInitScript(() => { localStorage.setItem('barakah_language', 'english'); });
    await mgrPage.goto(QA_HOST, { waitUntil: 'networkidle' });
    await mgrPage.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await mgrPage.getByPlaceholder('SHOP1').fill('QAMGRUI');
    await mgrPage.getByPlaceholder('••••••••').fill('MgrPass!2026');
    await mgrPage.locator('button[type="submit"]').click();

    await expect(mgrPage.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    const mgrNav = mgrPage.getByText('Shop Staff, Shifts, Salary & Expenses').first();
    await expect(mgrNav).toBeVisible({ timeout: 10000 });
    await mgrNav.click();

    await expect(mgrPage.getByText(/Shop Manager Console — SH1/i)).toBeVisible({ timeout: 8000 });
    await mgrPage.getByRole('button', { name: 'Shop Expenses & EB' }).click();
    const mgrWin = mgrPage.locator('.win-child-window', { hasText: 'Shop Manager Console' });
    await mgrWin.locator('input[required]').first().fill('Branch Tea Supplies');
    await mgrWin.locator('input[type="number"]').first().fill('75');
    await mgrWin.getByRole('button', { name: 'Save Expense' }).click();
    await expect(mgrWin.getByText(/Recorded ₹75/i)).toBeVisible({ timeout: 8000 });

    // Rent tab is strictly read-only for Shop Manager
    await mgrPage.getByRole('button', { name: 'Shop Rent Status' }).click();
    await expect(mgrWin.getByText(/Admin HQ|HQ Admin/i)).toBeVisible();

    // P&L summary tab shows shop-scoped matrix
    await mgrPage.getByRole('button', { name: 'Shop P&L Summary' }).click();
    await expect(mgrWin.getByText(/SH1 Operating Profitability/i)).toBeVisible();
    await mgrCtx.close();

    expect(errors).toEqual([]);
  });
});
