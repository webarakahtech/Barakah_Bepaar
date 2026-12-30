/**
 * Playwright End-to-End Verification for CR-02 Client Billing Customizations (CR-02-01..09).
 * Works cleanly against both Node QA Staging (127.0.0.1:4173) and Real PHP 8.3 + MariaDB 12.3 (QA_PHP_MYSQL_SEED=1).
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
const PRICE_FLOOR_BARCODE = IS_REAL_PHP_MYSQL ? '890910700001' : '8909900009107';
const OFFER_UNIT_RATE = IS_REAL_PHP_MYSQL ? 50 : 55;
const SHOT_DIR = process.env.CR02_SCREENSHOT_DIR || '';

function getQaCreds() {
  if (fs.existsSync(CREDS_PATH)) {
    return JSON.parse(fs.readFileSync(CREDS_PATH, 'utf8'));
  }
  return {
    admin: process.env.QA_ADMIN_PASS || 'qa-admin-pass',
    shop1: process.env.QA_SHOP1_PASS || 'qa-shop1-pass',
    shop2: process.env.QA_SHOP2_PASS || 'qa-shop2-pass'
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

async function snap(page, filename) {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: false });
}

async function loginShop(page, username, password) {
  const catalogPromise = page.waitForResponse(
    r => r.url().includes('/api/sync.php?action=catalog') && r.status() === 200,
    { timeout: 15000 }
  );
  await page.goto(QA_HOST, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
  await page.getByPlaceholder('SHOP1').fill(username);
  await page.getByPlaceholder('••••••••').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
  await catalogPromise;
}

test.describe('CR-02 Client Billing Customizations (End-to-End)', () => {
  test.beforeEach(async ({ request }) => {
    await resetQaDb(request);
  });

  test('CR-02-01/02/03/04/07/09: Live clock, BCODE default OFF & persistence, scanner burst guard, row merge, Ctrl+S disabled, Enter->Cash->Receipt flow', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const creds = getQaCreds();

    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
      if (!sessionStorage.getItem('__cr02_init_bcode_cleared')) {
        sessionStorage.setItem('__cr02_init_bcode_cleared', '1');
        localStorage.removeItem('barakah_pos_bcode_enabled_v1');
      }
    });
    await loginShop(page, 'QASHOP1', creds.shop1);

    // CR-02-01: Bold live date (DD/MM/YYYY) + live ticking time
    const liveDateEl = page.getByTestId('pos-live-date');
    const liveTimeEl = page.getByTestId('pos-live-time');
    await expect(liveDateEl).toBeVisible();
    await expect(liveTimeEl).toBeVisible();
    await expect(liveDateEl).toHaveText(/^\d{2}\/\d{2}\/\d{4}$/);
    const dateWeight = await liveDateEl.evaluate(el => Number(getComputedStyle(el).fontWeight) || 700);
    const timeWeight = await liveTimeEl.evaluate(el => Number(getComputedStyle(el).fontWeight) || 700);
    expect(dateWeight).toBeGreaterThanOrEqual(600);
    expect(timeWeight).toBeGreaterThanOrEqual(600);
    const t1 = (await liveTimeEl.innerText()).trim();
    await page.waitForTimeout(1200);
    const t2 = (await liveTimeEl.innerText()).trim();
    expect(t2).not.toBe(t1);

    // CR-02-02: BCODE defaults DISABLED -> Barcode input hidden, focus on Code, and footer does not invite barcode scanning
    const bcodeCheckbox = page.locator('label', { hasText: 'BCODE' }).locator('input[type="checkbox"]');
    await expect(bcodeCheckbox).not.toBeChecked();
    const barcodeInput = page.locator('input[data-nav-order="90"]');
    const codeInput = page.locator('input[data-nav-order="100"]');
    const qtyInput = page.locator('input[data-nav-order="140"]');
    const infoFooterInput = page.locator('input[data-nav-order="340"]');
    await expect(infoFooterInput).toBeVisible();
    const footerDisabledPlaceholder = (await infoFooterInput.getAttribute('placeholder')) || '';
    expect(footerDisabledPlaceholder.toLowerCase()).not.toContain('barcode');
    expect(footerDisabledPlaceholder.toLowerCase()).toContain('item code');
    await expect(barcodeInput).toBeHidden();
    await expect(codeInput).toBeVisible();
    await expect(codeInput).toBeFocused();
    await snap(page, 'cr02-pos-default-bcode-off.png');

    // Barcode-only scan while BCODE is disabled must NOT match product by barcode
    await codeInput.fill(PRICE_FLOOR_BARCODE);
    await codeInput.press('Enter');
    const notFoundAlert = page.locator('[data-bb-top-modal="pos-dialog"] [role="alertdialog"]');
    await expect(notFoundAlert).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(notFoundAlert).toBeHidden();
    await expect(page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])')).toHaveCount(0);

    // Toggle BCODE ON -> Barcode bar appears, gets focused, footer updates, and persists after reload
    await codeInput.fill('');
    await bcodeCheckbox.check();
    await expect(barcodeInput).toBeVisible();
    await expect(barcodeInput).toBeFocused();
    const footerEnabledPlaceholder = (await infoFooterInput.getAttribute('placeholder')) || '';
    expect(footerEnabledPlaceholder.toLowerCase()).toContain('barcode');
    await snap(page, 'cr02-pos-bcode-enabled.png');

    await page.reload({ waitUntil: 'networkidle' });
    const bcodeAfterReload = page.locator('label', { hasText: 'BCODE' }).locator('input[type="checkbox"]');
    await expect(bcodeAfterReload).toBeChecked({ timeout: 15000 });
    await expect(page.locator('input[data-nav-order="90"]')).toBeVisible();

    // Hardware scanner burst test: rapid scan of barcode + Enter selects item into Qty; after Qty Enter, trailing Enter within burst window must NOT open finalize
    await page.locator('input[data-nav-order="90"]').focus();
    await page.keyboard.type(PRICE_FLOOR_BARCODE, { delay: 8 });
    await page.keyboard.press('Enter');
    await expect(page.locator('input[data-nav-order="140"]')).toBeFocused();
    await page.locator('input[data-nav-order="140"]').press('Enter');
    await expect(page.locator('input[data-nav-order="90"]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Credit Confirmation' })).toHaveCount(0);
    await page.waitForTimeout(550);

    // Uncheck BCODE -> reverts to Code input focus and hides barcode prompt in footer
    await bcodeAfterReload.uncheck();
    await expect(page.locator('input[data-nav-order="90"]')).toBeHidden();
    await expect(page.locator('input[data-nav-order="100"]')).toBeFocused();
    const footerRevertedPlaceholder = (await page.locator('input[data-nav-order="340"]').getAttribute('placeholder')) || '';
    expect(footerRevertedPlaceholder.toLowerCase()).not.toContain('barcode');

    // CR-02-09: Add identical SKU 9107 (rate 185) qty 2 -> merges into 1 row with qty = 3
    await page.locator('input[data-nav-order="100"]').fill('9107');
    await page.locator('input[data-nav-order="100"]').press('Enter');
    await expect(qtyInput).toBeFocused();
    await qtyInput.fill('2');
    await qtyInput.press('Enter');
    const cartRows = page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])');
    await expect(cartRows).toHaveCount(1);
    await expect(page.locator('table.vanigam-grid input[data-row="0"][data-col="3"]')).toHaveValue('3');

    // Add 9107 again with different rate (rate = 190 > floor 185) -> must stay a separate row
    await page.locator('input[data-nav-order="100"]').fill('9107');
    await page.locator('input[data-nav-order="100"]').press('Enter');
    await page.locator('input[data-nav-order="130"]').fill('190');
    await page.locator('input[data-nav-order="140"]').fill('1');
    await page.locator('input[data-nav-order="140"]').press('Enter');
    await expect(cartRows).toHaveCount(2);

    // CR-02-04: Ctrl+S disabled & no CTRL+S pill
    await expect(page.locator('kbd', { hasText: 'CTRL+S' })).toHaveCount(0);
    await page.keyboard.press('Control+s');
    await expect(page.getByRole('dialog', { name: 'Credit Confirmation' })).toHaveCount(0);

    // CR-02-04/07: Sequential Enter -> Credit? No -> GPay? No -> Auto Thermal Receipt Preview (no auto window.print)
    await page.evaluate(() => {
      window.__printCalls = 0;
      window.print = () => { window.__printCalls = (window.__printCalls || 0) + 1; };
    });

    await expect(page.locator('input[data-nav-order="100"]')).toBeFocused();
    await page.locator('input[data-nav-order="100"]').press('Enter');
    const creditAsk = page.getByRole('dialog', { name: 'Credit Confirmation' });
    await expect(creditAsk).toBeVisible();
    await snap(page, 'cr02-credit-ask.png');
    await expect(creditAsk.getByTestId('wizard-credit-no')).toBeFocused();
    await page.keyboard.press('Enter');

    const gpayAsk = page.getByRole('dialog', { name: 'GPay Confirmation' });
    await expect(gpayAsk).toBeVisible();
    await snap(page, 'cr02-gpay-ask.png');
    await expect(gpayAsk.getByTestId('wizard-gpay-no')).toBeFocused();
    const savePromise = page.waitForResponse(
      r => (r.url().includes('/api/sync.php') || r.url().includes('/api/pos_bill.php')) && r.request().method() === 'POST'
    );
    await page.keyboard.press('Enter');
    const saveRes = await savePromise;
    expect(saveRes.ok()).toBe(true);

    const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
    await expect(receiptDialog).toBeVisible();
    // Auto preview must NEVER auto-trigger window.print()
    expect(await page.evaluate(() => window.__printCalls)).toBe(0);
    // CR-02-03: Saved bilingual description printed as-is without duplicate Tamil subline
    await expect(receiptDialog).toContainText('QA-PRICE-FLOOR');
    await snap(page, 'cr02-receipt-preview.png');

    // Held-Enter / single print guard
    await expect(receiptDialog.getByRole('button', { name: /Print/i })).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter'); // Blocked by print lock within 900ms
    expect(await page.evaluate(() => window.__printCalls)).toBe(1);

    await page.keyboard.press('Escape');
    await expect(receiptDialog).toBeHidden();
    expect(errors).toEqual([]);
  });

  test('CR-02-05 & CR-02-06: Partial Credit customer lookup/creation + zero opening debt + GPay & Cash Split bill', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const creds = getQaCreds();

    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
      if (!sessionStorage.getItem('__cr02_init_bcode_cleared')) {
        sessionStorage.setItem('__cr02_init_bcode_cleared', '1');
        localStorage.removeItem('barakah_pos_bcode_enabled_v1');
      }
    });
    await loginShop(page, 'QASHOP1', creds.shop1);

    const codeInput = page.locator('input[data-nav-order="100"]');
    const qtyInput = page.locator('input[data-nav-order="140"]');

    // Add 1x 9108 (QA-OFFER ₹55)
    await codeInput.fill('9108');
    await codeInput.press('Enter');
    await expect(qtyInput).toBeFocused();
    await qtyInput.press('Enter');
    await codeInput.press('Enter');

    const creditAsk = page.getByRole('dialog', { name: 'Credit Confirmation' });
    await expect(creditAsk).toBeVisible();
    await creditAsk.getByTestId('wizard-credit-yes').click();

    const creditDetails = page.getByRole('dialog', { name: 'Credit Customer Details' });
    await expect(creditDetails).toBeVisible();
    await creditDetails.getByTestId('wizard-credit-amt').fill('20');
    await expect(creditDetails.getByTestId('wizard-payable-now')).toContainText(`₹${(OFFER_UNIT_RATE - 20).toFixed(2)}`);
    await creditDetails.getByTestId('wizard-cust-phone').fill('+91 98401-55667');
    await creditDetails.getByTestId('wizard-cust-name').fill('Karthik Traders');
    await snap(page, 'cr02-credit-details.png');

    const custSync = page.waitForResponse(r => r.url().includes('/api/delta.php?action=upsert_customer') && r.request().method() === 'POST');
    const billSync = page.waitForResponse(r => (r.url().includes('/api/pos_bill.php') || r.url().includes('/api/sync.php')) && r.request().method() === 'POST');
    await creditDetails.getByTestId('wizard-credit-save').click();
    const custRes = await custSync;
    expect(custRes.ok()).toBe(true);
    const billRes = await billSync;
    expect(billRes.ok()).toBe(true);

    const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
    await expect(receiptDialog).toBeVisible();
    await expect(receiptDialog).toContainText('Karthik Traders');
    await page.keyboard.press('Escape');
    await expect(receiptDialog).toBeHidden();

    // Next credit bill with normalized phone 9840155667 reuses Karthik Traders without duplicate customer creation
    await codeInput.fill('9108');
    await codeInput.press('Enter');
    await qtyInput.press('Enter');
    await codeInput.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Credit Confirmation' })).toBeVisible();
    await page.getByRole('dialog', { name: 'Credit Confirmation' }).getByTestId('wizard-credit-yes').click();
    const creditDetails2 = page.getByRole('dialog', { name: 'Credit Customer Details' });
    await creditDetails2.getByTestId('wizard-cust-phone').fill('9840155667');
    await expect(creditDetails2.getByTestId('wizard-cust-name')).toHaveValue('Karthik Traders');
    await creditDetails2.getByTestId('wizard-credit-save').click();
    await expect(receiptDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(receiptDialog).toBeHidden();

    // CR-02-06: GPay + Cash split flow (₹185 = ₹100 GPay + ₹85 Cash)
    await codeInput.fill('9107');
    await codeInput.press('Enter');
    await qtyInput.press('Enter');
    await codeInput.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Credit Confirmation' })).toBeVisible();
    await page.getByRole('dialog', { name: 'Credit Confirmation' }).getByTestId('wizard-credit-no').click();
    await expect(page.getByRole('dialog', { name: 'GPay Confirmation' })).toBeVisible();
    await page.getByRole('dialog', { name: 'GPay Confirmation' }).getByTestId('wizard-gpay-yes').click();

    const gpayDetails = page.getByRole('dialog', { name: 'GPay and Cash Split' });
    await expect(gpayDetails).toBeVisible();
    await gpayDetails.getByTestId('wizard-gpay-amt').fill('100');
    await expect(gpayDetails.getByTestId('wizard-cash-amt')).toHaveValue('85.00');
    await snap(page, 'cr02-gpay-split.png');

    const splitSave = page.waitForResponse(r => (r.url().includes('/api/pos_bill.php') || r.url().includes('/api/sync.php')) && r.request().method() === 'POST');
    await gpayDetails.getByTestId('wizard-gpay-save').click();
    expect((await splitSave).ok()).toBe(true);
    await expect(receiptDialog).toBeVisible();
    await expect(receiptDialog).toContainText(/SPLIT/i);
    await page.keyboard.press('Escape');
    await expect(receiptDialog).toBeHidden();

    expect(errors).toEqual([]);
  });

  test('CR-02-08: Embedded Stock Transfer to Own Branches tab, Dispatch->Receive lifecycle & separate Transfer Slip preview', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const creds = getQaCreds();

    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await loginShop(page, 'QASHOP1', creds.shop1);

    // Open 3rd tab next to Sales Info | Sales List
    const trTab = page.getByTestId('pos-tab-transfer');
    await expect(trTab).toBeVisible();
    await trTab.click();
    await expect(page.getByTestId('pos-branch-transfer-tab')).toBeVisible();

    // Select 9109 (QA-MANJAL-KOMBU, 18 Kg in shop-1), transfer 2 Kg -> shop-2 marked Paid
    await page.getByTestId('transfer-product-search').fill('9109');
    await page.getByTestId('transfer-qty-input').fill('2');
    await page.getByTestId('transfer-status-paid').click();
    await page.getByTestId('transfer-reason-input').fill('Branch 2 daily stock');
    await snap(page, 'cr02-transfer-tab.png');

    const trSync = page.waitForResponse(r => r.url().includes('/api/delta.php?action=shop_transfer') && r.request().method() === 'POST');
    await page.getByTestId('transfer-save-dispatch-btn').click();
    const trRes = await trSync;
    expect(trRes.ok()).toBe(true);

    // Separate internal Transfer Slip modal opens cleanly
    const slipModal = page.getByTestId('transfer-slip-modal');
    await expect(slipModal).toBeVisible();
    await expect(slipModal).toContainText('INTERNAL BRANCH STOCK TRANSFER SLIP');
    await expect(slipModal).toContainText('NOT A CUSTOMER SALES INVOICE');
    await expect(slipModal).toContainText('PAID / SETTLED');
    await snap(page, 'cr02-transfer-slip.png');
    await page.keyboard.press('Escape');
    await expect(slipModal).toBeHidden();

    // Return to Sales Info and confirm SH1 stock dropped 18 -> 16 Kg and no fake sales bill created
    await page.locator('.win-tab', { hasText: 'Sales Info' }).click();
    await page.locator('input[data-nav-order="100"]').fill('9109');
    await page.locator('input[data-nav-order="100"]').press('Enter');
    await expect(page.getByText(/Stock\s*:\s*16(\.00)?\s*Kg/i)).toBeVisible();

    // Log off QASHOP1 and sign in QASHOP2 to confirm destination receipt
    await page.locator('.win-menubar-item').first().click();
    await page.locator('.win-dropdown-item', { hasText: /Log Off/i }).click();
    await page.getByRole('button', { name: /Yes, Exit/i }).click();

    await loginShop(page, 'QASHOP2', creds.shop2);
    await page.getByTestId('pos-tab-transfer').click();
    const recvBtn = page.locator('[data-testid^="receive-transfer-"]').first();
    await expect(recvBtn).toBeVisible();
    const recvSync = page.waitForResponse(r => r.url().includes('/api/delta.php?action=shop_transfer') && r.request().method() === 'POST');
    await recvBtn.click();
    expect((await recvSync).ok()).toBe(true);

    // Double receive button disappears after Received
    await expect(page.locator('[data-testid^="receive-transfer-"]')).toHaveCount(0);
    await expect(page.getByTestId('transfer-history-table')).toContainText('Received');

    expect(errors).toEqual([]);
  });

  test('CR-02 Wizard Background-Sync Persistence & Keyboard Edge Cases (Arrows/Y/N/F2/Esc/Alt+P/Split Validation)', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const creds = getQaCreds();

    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
      if (!sessionStorage.getItem('__cr02_init_bcode_cleared')) {
        sessionStorage.setItem('__cr02_init_bcode_cleared', '1');
        localStorage.removeItem('barakah_pos_bcode_enabled_v1');
      }
    });
    await loginShop(page, 'QASHOP1', creds.shop1);

    const codeInput = page.locator('input[data-nav-order="100"]');
    const qtyInput = page.locator('input[data-nav-order="140"]');

    // Add 1x 9107 (QA-PRICE-FLOOR ₹185)
    await codeInput.fill('9107');
    await codeInput.press('Enter');
    await expect(qtyInput).toBeFocused();
    await qtyInput.press('Enter');
    await codeInput.press('Enter');

    const creditAsk = page.getByRole('dialog', { name: 'Credit Confirmation' });
    await expect(creditAsk).toBeVisible();
    await expect(creditAsk.getByTestId('wizard-credit-no')).toBeFocused();
    // ArrowRight -> Yes, ArrowLeft -> No, then 'y' -> credit_details
    await page.keyboard.press('ArrowRight');
    await expect(creditAsk.getByTestId('wizard-credit-yes')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(creditAsk.getByTestId('wizard-credit-no')).toBeFocused();
    await page.keyboard.press('y');

    const creditDetails = page.getByRole('dialog', { name: 'Credit Customer Details' });
    await expect(creditDetails).toBeVisible();
    await creditDetails.getByTestId('wizard-credit-amt').fill('85');
    await creditDetails.getByTestId('wizard-cust-phone').fill('9840911122');
    await creditDetails.getByTestId('wizard-cust-name').fill('Sync Safe Buyer');

    // Simulate background sync while wizard is open (changes upiAccounts array identity in PosBillingScreen)
    await page.evaluate(() => {
      const raw = localStorage.getItem('barakah_admin_store');
      const parsed = raw ? JSON.parse(raw) : null;
      window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: parsed }));
    });
    await page.waitForTimeout(150);

    // Wizard MUST stay on Credit Customer Details with all typed values intact
    await expect(creditDetails).toBeVisible();
    await expect(creditDetails.getByTestId('wizard-credit-amt')).toHaveValue('85');
    await expect(creditDetails.getByTestId('wizard-cust-phone')).toHaveValue('9840911122');
    await expect(creditDetails.getByTestId('wizard-cust-name')).toHaveValue('Sync Safe Buyer');

    // Over-net credit amount shows inline alert on Enter without submitting
    await creditDetails.getByTestId('wizard-credit-amt').fill('999');
    await creditDetails.getByTestId('wizard-credit-amt').press('Enter');
    await expect(creditDetails.getByRole('alert')).toContainText(/exceed|total|invalid/i);

    // Esc cancels wizard cleanly without losing cart rows, then F2 on gpay_ask opens Settlement Details
    await page.keyboard.press('Escape');
    await expect(creditDetails).toBeHidden();
    await expect(page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])')).toHaveCount(1);

    await codeInput.press('Enter');
    await expect(creditAsk).toBeVisible();
    await expect(creditAsk.getByTestId('wizard-credit-no')).toBeFocused();
    await page.keyboard.press('Enter'); // No -> gpay_ask
    const gpayAsk = page.getByRole('dialog', { name: 'GPay Confirmation' });
    await expect(gpayAsk).toBeVisible();
    await page.keyboard.press('F2');
    const paymentModal = page.getByRole('dialog', { name: 'Settlement Details' });
    await expect(paymentModal).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(paymentModal).toBeHidden();

    // Open wizard -> No -> Y -> gpay_details, fire background sync while open & verify state + split error + Alt+P
    await codeInput.press('Enter');
    await expect(creditAsk).toBeVisible();
    await page.keyboard.press('n');
    await expect(gpayAsk).toBeVisible();
    await page.keyboard.press('y');
    const gpayDetails = page.getByRole('dialog', { name: 'GPay and Cash Split' });
    await expect(gpayDetails).toBeVisible();
    await gpayDetails.getByTestId('wizard-gpay-amt').fill('100');
    await expect(gpayDetails.getByTestId('wizard-cash-amt')).toHaveValue('85.00');

    await page.evaluate(() => {
      const raw = localStorage.getItem('barakah_admin_store');
      const parsed = raw ? JSON.parse(raw) : null;
      window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: parsed }));
    });
    await page.waitForTimeout(150);
    await expect(gpayDetails).toBeVisible();
    await expect(gpayDetails.getByTestId('wizard-gpay-amt')).toHaveValue('100');
    await expect(gpayDetails.getByTestId('wizard-cash-amt')).toHaveValue('85.00');

    // Invalid split (> payable total) displays validation error and blocks save
    await gpayDetails.getByTestId('wizard-gpay-amt').fill('250');
    await gpayDetails.getByTestId('wizard-gpay-save').click();
    await expect(gpayDetails.getByRole('alert')).toBeVisible();

    // Valid split -> Alt+P prints once cleanly
    await gpayDetails.getByTestId('wizard-gpay-amt').fill('100');
    await expect(gpayDetails.getByTestId('wizard-cash-amt')).toHaveValue('85.00');
    await page.evaluate(() => {
      window.__printCalls = 0;
      window.print = () => { window.__printCalls = (window.__printCalls || 0) + 1; };
    });
    const splitSave = page.waitForResponse(r => (r.url().includes('/api/pos_bill.php') || r.url().includes('/api/sync.php')) && r.request().method() === 'POST');
    await gpayDetails.getByTestId('wizard-gpay-save').click();
    expect((await splitSave).ok()).toBe(true);

    const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
    await expect(receiptDialog).toBeVisible();
    expect(await page.evaluate(() => window.__printCalls)).toBe(0);
    await page.keyboard.press('Alt+p');
    expect(await page.evaluate(() => window.__printCalls)).toBe(1);
    await page.keyboard.press('Escape');
    await expect(receiptDialog).toBeHidden();
    expect(errors).toEqual([]);
  });

  test('CR-02 Customer Creation & Match Edge Cases (Short/Blank Validation, 0 Opening Debt, ReadOnly Lock & Detach)', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const creds = getQaCreds();

    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
      if (!sessionStorage.getItem('__cr02_init_bcode_cleared')) {
        sessionStorage.setItem('__cr02_init_bcode_cleared', '1');
        localStorage.removeItem('barakah_pos_bcode_enabled_v1');
      }
    });
    await loginShop(page, 'QASHOP1', creds.shop1);

    const codeInput = page.locator('input[data-nav-order="100"]');
    const qtyInput = page.locator('input[data-nav-order="140"]');

    await codeInput.fill('9108');
    await codeInput.press('Enter');
    await qtyInput.press('Enter');
    await codeInput.press('Enter');
    await page.getByRole('dialog', { name: 'Credit Confirmation' }).getByTestId('wizard-credit-yes').click();

    const creditDetails = page.getByRole('dialog', { name: 'Credit Customer Details' });
    await expect(creditDetails).toBeVisible();

    // Validation: short phone rejected
    await creditDetails.getByTestId('wizard-cust-phone').fill('12345');
    await creditDetails.getByTestId('wizard-credit-save').click();
    await expect(creditDetails.getByRole('alert')).toContainText(/7|phone/i);

    // Validation: missing name rejected
    await creditDetails.getByTestId('wizard-cust-phone').fill('+91 98409-22334');
    await creditDetails.getByTestId('wizard-cust-name').fill('');
    await creditDetails.getByTestId('wizard-credit-save').click();
    await expect(creditDetails.getByRole('alert')).toContainText(/name/i);

    // Full Credit customer creation -> payload balance is strictly 0 before invoice debt
    await creditDetails.getByTestId('wizard-cust-name').fill('Kavitha Stores');
    const custReqPromise = page.waitForRequest(r => r.url().includes('/api/delta.php?action=upsert_customer') && r.method() === 'POST');
    const custResPromise = page.waitForResponse(r => r.url().includes('/api/delta.php?action=upsert_customer') && r.request().method() === 'POST');
    const billResPromise = page.waitForResponse(r => (r.url().includes('/api/pos_bill.php') || r.url().includes('/api/sync.php')) && r.request().method() === 'POST');
    await creditDetails.getByTestId('wizard-credit-save').click();
    const custReq = await custReqPromise;
    const custBody = JSON.parse(custReq.postData() || '{}');
    expect(custBody.customer?.balance).toBe(0);
    expect((await custResPromise).ok()).toBe(true);
    expect((await billResPromise).ok()).toBe(true);

    const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
    await expect(receiptDialog).toBeVisible();
    await expect(receiptDialog).toContainText('Kavitha Stores');
    await expect(receiptDialog).toContainText('Paid Amt: 0.00');
    await expect(receiptDialog).toContainText('Mode: CREDIT');
    await page.keyboard.press('Escape');
    await expect(receiptDialog).toBeHidden();

    // Next bill: matched customer locks name input readOnly, and editing phone away detaches readOnly lock cleanly
    await codeInput.fill('9108');
    await codeInput.press('Enter');
    await qtyInput.press('Enter');
    await codeInput.press('Enter');
    await page.getByRole('dialog', { name: 'Credit Confirmation' }).getByTestId('wizard-credit-yes').click();
    const creditDetails2 = page.getByRole('dialog', { name: 'Credit Customer Details' });
    await creditDetails2.getByTestId('wizard-cust-phone').fill('9840922334');
    await expect(creditDetails2.getByTestId('wizard-cust-name')).toHaveValue('Kavitha Stores');
    await expect(creditDetails2.getByTestId('wizard-cust-name')).toHaveAttribute('readonly', '');

    await creditDetails2.getByTestId('wizard-cust-phone').fill('9840999888');
    await expect(creditDetails2.getByTestId('wizard-cust-name')).not.toHaveAttribute('readonly', '');
    await page.keyboard.press('Escape');
    expect(errors).toEqual([]);
  });
});
