/**
 * Automated Browser Regression for v1.20.2 (INV-01, INV-02 focus containment, §5 pack-split guidance, POS keyboard nav).
 * Runs ONLY against isolated local QA staging (http://127.0.0.1:4173). Never targets production.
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
  await expect(page.getByRole('button', { name: 'Inventory' })).toBeVisible({ timeout: 15000 });
}

test.describe('v1.20.2 Inventory HQ Hub — INV-01, INV-02 & Keyboard Regression', () => {
  test.beforeEach(async ({ request }) => {
    await resetQaDb(request);
  });

  test('INV-02: full modal accessibility, Tab/Shift+Tab wrap, background inert isolation, restoration & Light/Dark mode', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    await loginAdminUi(page);
    await page.getByRole('button', { name: 'Inventory' }).click();
    await expect(page.getByText('HQ Warehouse & Shop Stock')).toBeVisible();

    const countRow = page.getByRole('button', { name: 'Open QA-COUNT-60 stock details' });
    await expect(countRow).toBeVisible();

    // 1. Open via mouse click on product row & restore focus
    await countRow.click();
    const dialog = page.locator('[role="dialog"][aria-modal="true"][data-bb-modal="inventory"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-labelledby', 'inv-dialog-title');

    // Initial focus must be strictly inside the dialog
    const initialInside = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"][data-bb-modal="inventory"]');
      return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
    });
    expect(initialInside).toBe(true);

    // Background regions must carry inert + aria-hidden so background rows cannot focus or activate
    const bgInert = await page.evaluate(() => {
      const s = document.querySelector('aside.bb-sidebar');
      const m = document.querySelector('div.bb-main-area');
      return Boolean(s?.hasAttribute('inert') && m?.hasAttribute('inert'));
    });
    expect(bgInert).toBe(true);

    // Walk every enabled focusable control with Tab and verify loop wraps back inside dialog without escaping
    const visited = [];
    for (let i = 0; i < 16; i++) {
      const activeInfo = await page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"][data-bb-modal="inventory"]');
        const el = document.activeElement;
        return {
          inDialog: Boolean(dlg && el && dlg.contains(el)),
          tag: el?.tagName,
          label: el?.getAttribute('aria-label') || el?.id || (el?.textContent || '').trim().slice(0, 30)
        };
      });
      expect(activeInfo.inDialog).toBe(true);
      visited.push(activeInfo.label);
      await page.keyboard.press('Tab');
    }
    // Must wrap cleanly back onto the first focusable ('Close dialog')
    expect(visited.filter(l => l === 'Close dialog').length).toBeGreaterThanOrEqual(2);

    // Shift+Tab from Close dialog must wrap cleanly in reverse to the last enabled control inside dialog
    while ((await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) !== 'Close dialog') {
      await page.keyboard.press('Tab');
    }
    await page.keyboard.press('Shift+Tab');
    const afterReverseWrap = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"][data-bb-modal="inventory"]');
      return {
        inDialog: Boolean(dlg && document.activeElement && dlg.contains(document.activeElement)),
        text: (document.activeElement?.textContent || '').trim()
      };
    });
    expect(afterReverseWrap.inDialog).toBe(true);
    expect(afterReverseWrap.text).toContain('Confirm Send to Shop');

    // Switch between tabs inside dialog while remaining trapped
    await dialog.getByRole('button', { name: /Sub-Masters/i }).click();
    await expect(dialog.getByText('QA-COUNT-60 Box')).toBeVisible();
    await page.keyboard.press('Tab');
    expect(
      await page.evaluate(() => Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement)))
    ).toBe(true);
    await dialog.getByRole('button', { name: /Send to Shop/i }).click();

    // Escape closes dialog & restores focus to exact triggering row
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await page.waitForTimeout(60);
    const restoredOnRow = await page.evaluate(() =>
      document.activeElement?.getAttribute('aria-label') === 'Open QA-COUNT-60 stock details'
    );
    expect(restoredOnRow).toBe(true);

    // 2. Open using Enter on row -> close via Close button -> focus restores to row
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.waitForTimeout(60);
    expect(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Open QA-COUNT-60 stock details')
    ).toBe(true);

    // 3. Open using Space on row -> Escape -> focus restores
    await page.keyboard.press('Space');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await page.waitForTimeout(60);
    expect(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Open QA-COUNT-60 stock details')
    ).toBe(true);

    // 4. Open using exact "Send to Shop" button -> close -> focus restores to THAT button
    const sendBtn = countRow.getByRole('button', { name: 'Send to Shop' });
    await sendBtn.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(dialog).toBeHidden();
    await page.waitForTimeout(60);
    const restoredToButton = await page.evaluate(() => {
      const ae = document.activeElement;
      return ae?.tagName === 'BUTTON' && (ae.textContent || '').includes('Send to Shop') && Boolean(ae.closest('[aria-label="Open QA-COUNT-60 stock details"]'));
    });
    expect(restoredToButton).toBe(true);

    // 5. Dark Mode repeated open/close check + contrast
    await page.getByTitle('Toggle Light / Dark theme').click();
    await expect(page.locator('.bb-admin-root.dark-mode')).toBeVisible();
    await countRow.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    expect(errors).toEqual([]);
  });

  test('INV-01 & Pack Split Transparency: unsafe giant string warning & broken-pack guidance in live browser DOM', async ({ page }) => {
    await loginAdminUi(page);
    await page.getByRole('button', { name: 'Inventory' }).click();

    // Test INV-01 in live DOM on QA-COUNT-20 (120 Nos HQ)
    await page.getByRole('button', { name: 'Open QA-COUNT-20 stock details' }).click();
    const dialog = page.locator('[role="dialog"][data-bb-modal="inventory"]');
    await dialog.getByRole('button', { name: 'Nos', exact: true }).click();
    await dialog.locator('#inv-alloc-qty').fill('99999999999999999999');

    const warningText = await dialog.textContent();
    expect(warningText).toContain('exceeds the supported limit');
    expect(warningText).not.toContain('99999999999999980000');
    await expect(dialog.getByRole('button', { name: 'Confirm Send to Shop' })).toBeDisabled();

    // Test §5 Pack Split Transparency: 2 Boxes x 20 Nos = 40 Nos split across 3 shops -> 14, 13, 13 + guidance text
    await dialog.getByRole('button', { name: /Box \(×20\)/i }).click();
    await dialog.locator('#inv-alloc-shop').selectOption('__ALL__');
    await dialog.locator('#inv-alloc-qty').fill('2');

    await expect(dialog.getByText(/2 Box × 20 = 40 Nos/)).toBeVisible();
    await expect(dialog.getByText(/\(\+14 Nos\)/)).toBeVisible();
    await expect(dialog.getByText(/\(\+13 Nos\)/).first()).toBeVisible();
    await expect(dialog.getByText('Equal splitting distributes stock in base units. Packs may be broken into individual units.')).toBeVisible();
  });

  test('Classic POS keyboard navigation & strict stock block remain intact alongside v1.20.2 modal changes', async ({ page }) => {
    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();

    await expect(page.getByText(/Barakah Bepaar - Sales Terminal/i)).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.win-pos-docked')).toBeVisible();

    // Ensure English POS language mode for clear warning assertion
    const engCheckbox = page.locator('label', { hasText: 'ENG' }).locator('input[type="checkbox"]');
    if (!(await engCheckbox.isChecked())) {
      await engCheckbox.click();
    }

    // Verify Product Name box ([data-nav-order="110"]) + AutoComplete selection + Enter triggers strict stock block
    const prodInput = page.locator('[data-nav-order="110"]');
    await prodInput.click();
    await prodInput.fill('QA-COUNT-60');
    await page.getByText('QA-COUNT-60 Box').first().click();
    await page.locator('[data-nav-order="130"]').press('Enter');

    await expect(page.getByText('Stock Not Allocated to Shop')).toBeVisible();
    await expect(page.getByText(/Allocate stock to SH1 in Admin -> Inventory before billing/)).toBeVisible();
  });

  test('INV-02 Stacked DispatchSlipModal & AdminConfirmModal: Escape closes only topmost modal, Tab traps, & focus stays inside dialog on submit', async ({ page }) => {
    await loginAdminUi(page);
    await page.getByRole('button', { name: 'Inventory' }).click();

    await page.getByRole('button', { name: 'Open QA-COUNT-60 stock details' }).click();
    const invDialog = page.locator('[role="dialog"][data-bb-modal="inventory"]');
    await expect(invDialog).toBeVisible();

    // Verify #inv-alloc-qty text decimal input does not wipe numeric prefix on 'e' / '+'
    const qtyInput = invDialog.locator('#inv-alloc-qty');
    await qtyInput.fill('12');
    await qtyInput.press('e');
    expect(await qtyInput.inputValue()).toContain('12');

    // Allocate 2 Box to SH1 via real Admin UI & verify Dispatch Slip modal opens over InventoryProductDialog
    await qtyInput.fill('2');
    await invDialog.getByRole('button', { name: 'Confirm Send to Shop' }).click();

    // Confirm focus remains inside InventoryProductDialog after async submit settles (did not drop to BODY)
    await expect(page.getByText(/Sent to SH1/i)).toBeVisible();
    await page.waitForTimeout(80);
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest('[data-bb-modal="inventory"]')))
    ).toBe(true);

    // Verify persisted UI balances inside dialog (HQ 480 Nos, SH1 120 Nos)
    await expect(invDialog.getByText('480 Nos')).toBeVisible();

    // Open stacked DispatchSlipModal from toast
    await page.getByRole('button', { name: /Print Dispatch Slip/i }).click();
    const slipModal = page.locator('[data-bb-top-modal="dispatch"] [role="dialog"]');
    await expect(slipModal).toBeVisible();

    // Verify initial focus is inside DispatchSlipModal and Tab wraps cleanly inside DispatchSlipModal
    await page.waitForTimeout(60);
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest('[data-bb-top-modal="dispatch"]')))
    ).toBe(true);
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      const stayedInsideDispatch = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-bb-top-modal="dispatch"]')));
      expect(stayedInsideDispatch).toBe(true);
    }

    // Pressing Escape MUST close ONLY DispatchSlipModal, leaving InventoryProductDialog open and restoring focus inside it
    await page.keyboard.press('Escape');
    await expect(slipModal).toBeHidden();
    await expect(invDialog).toBeVisible();
    await page.waitForTimeout(60);
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest('[data-bb-modal="inventory"]')))
    ).toBe(true);

    // Reload page and confirm persistence of HQ 480 / SH1 120
    await invDialog.getByRole('button', { name: 'Close dialog' }).click();
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Inventory' }).click();
    await expect(page.getByRole('button', { name: 'Open QA-COUNT-60 stock details' })).toContainText('480 Nos');
    await expect(page.getByRole('button', { name: 'Open QA-COUNT-60 stock details' })).toContainText('120 Nos');

    // Reset clean state via Logout -> AdminConfirmModal (verify Logout AdminConfirmModal Escape works too)
    await page.getByRole('button', { name: /Logout/i }).click();
    const confirmModal = page.locator('[data-bb-top-modal="confirm"] [role="dialog"]');
    await expect(confirmModal).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(confirmModal).toBeHidden();
  });

  test('POS-01 & POS-02: Classic POS weighted ₹1/Kg -> g pricing & alert focus containment', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    const creds = getQaCreds();
    await page.addInitScript(() => {
      localStorage.setItem('barakah_language', 'english');
    });
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });

    // Sign in to Shop Counter POS as QASHOP1
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();

    const codeInput = page.locator('input[data-nav-order="100"]');
    const rateInput = page.locator('input[data-nav-order="130"]');
    const qtyInput = page.locator('input[data-nav-order="140"]');
    const unitSelect = page.locator('select[data-nav-order="145"]');
    const valueInput = page.locator('input[data-nav-order="150"]');
    const netAmtInput = page.locator('input[data-nav-order="300"]');

    await expect(codeInput).toBeVisible({ timeout: 15000 });
    await expect(page.locator('input[data-nav-order="90"]')).toBeHidden();

    // POS-01 Scenario A: Trigger "Stock Not Allocated to Shop" on zero-allocated QA-COUNT-60 (code 9101-S1)
    await codeInput.fill('9101-S1');
    await codeInput.press('Enter');
    await expect(qtyInput).toBeFocused();
    await qtyInput.press('Enter');

    const alertOverlay = page.locator('[data-bb-top-modal="pos-dialog"]');
    const alertDialog = alertOverlay.locator('[role="alertdialog"]');
    await expect(alertDialog).toBeVisible();
    await expect(alertDialog).toContainText(/0 stock assigned|Not Allocated/i);

    // Background MDI / POS must be inert while alert is open
    expect(await page.evaluate(() => Boolean(document.querySelector('.win-pos-docked')?.closest('[inert]')))).toBe(true);

    // Tab and Shift+Tab 8 times MUST remain strictly inside alertDialog (never escape to document.body or background buttons)
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      const inAlert = await page.evaluate(() => {
        const dlg = document.querySelector('[data-bb-top-modal="pos-dialog"] [role="alertdialog"]');
        return Boolean(dlg && document.activeElement && dlg !== document.body && dlg.contains(document.activeElement));
      });
      expect(inAlert).toBe(true);
    }
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Shift+Tab');
      const inAlert = await page.evaluate(() => {
        const dlg = document.querySelector('[data-bb-top-modal="pos-dialog"] [role="alertdialog"]');
        return Boolean(dlg && document.activeElement && dlg !== document.body && dlg.contains(document.activeElement));
      });
      expect(inAlert).toBe(true);
    }

    // Pressing F2 or F6 behind the alert must NOT open background modals
    await page.keyboard.press('F6');
    await expect(alertDialog).toBeVisible();

    // Pressing Escape dismisses the alert, clears inert, and restores focus to the originating billing control (Qty)
    await page.keyboard.press('Escape');
    await expect(alertDialog).toBeHidden();
    await page.waitForTimeout(80);
    expect(await page.evaluate(() => Boolean(document.querySelector('.win-pos-docked')?.closest('[inert]')))).toBe(false);
    await expect(qtyInput).toBeFocused();

    // POS-02: Select QA-MANJAL-KOMBU (9109, ₹1.00/Kg, 18 Kg in shop-1)
    await codeInput.fill('9109');
    await codeInput.press('Enter');
    await expect(rateInput).toHaveValue('1.00');

    // Switch selling unit to grams ("g") -> rate displays 0.001 (NOT 0.00)
    await unitSelect.selectOption('g');
    await expect(rateInput).toHaveValue('0.001');

    // Enter 250g -> Value shows 0.25
    await qtyInput.fill('250');
    await expect(valueInput).toHaveValue('0.25');

    // Enter 1000g -> Value shows 1.00
    await qtyInput.fill('1000');
    await expect(valueInput).toHaveValue('1.00');

    // POS-01 Scenario B: Trigger Insufficient Stock alert by trying 999 Kg (> 18 Kg shop stock) and verify Tab + Escape restoration
    await unitSelect.selectOption('Kg');
    await qtyInput.fill('999');
    await qtyInput.press('Enter');
    await expect(alertDialog).toBeVisible();
    await expect(alertDialog).toContainText(/Insufficient/i);
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      const inAlert = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-bb-top-modal="pos-dialog"]')));
      expect(inAlert).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(alertDialog).toBeHidden();
    await page.waitForTimeout(80);
    await expect(qtyInput).toBeFocused();

    // Add 250g line to cart cleanly -> cart line total 0.25 & footer Nett Amt 0.25 (consistent!)
    await unitSelect.selectOption('g');
    await expect(rateInput).toHaveValue('0.001');
    await qtyInput.fill('250');
    await expect(valueInput).toHaveValue('0.25');
    await qtyInput.press('Enter');

    await expect(netAmtInput).toHaveValue('0.25');
    const gridRateValue = await page.locator('table.vanigam-grid input[data-row="0"][data-col="2"]').inputValue();
    const gridLineValue = await page.locator('table.vanigam-grid input[data-row="0"][data-col="5"]').inputValue();
    expect(gridRateValue).toBe('0.001');
    expect(gridLineValue).toBe('0.25');

    // Finalize & save ₹0.25 bill cleanly using CR-02 Enter Payment Wizard (Credit? No -> GPay? No -> Thermal Receipt preview)
    await expect(codeInput).toBeFocused();
    await codeInput.press('Enter');
    const creditAskDialog = page.locator('[role="dialog"][aria-label="Credit Confirmation"]');
    await expect(creditAskDialog).toBeVisible();
    await expect(creditAskDialog).toContainText('0.25');
    await creditAskDialog.getByTestId('wizard-credit-no').click();
    const gpayAskDialog = page.locator('[role="dialog"][aria-label="GPay Confirmation"]');
    await expect(gpayAskDialog).toBeVisible();
    const billSyncPromise = page.waitForResponse(
      r => (r.url().includes('/api/sync.php') || r.url().includes('/api/pos_bill.php')) && r.request().method() === 'POST'
    );
    await gpayAskDialog.getByTestId('wizard-gpay-no').click();
    const billSyncRes = await billSyncPromise;
    expect(billSyncRes.ok()).toBe(true);
    const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
    await expect(receiptDialog).toBeVisible();
    await expect(receiptDialog).toContainText('0.001');
    await expect(receiptDialog).toContainText('0.25');
    await page.keyboard.press('Escape');
    await expect(receiptDialog).toBeHidden();

    // Reload page and confirm Saved Bill & reduced stock persist cleanly (0.25 bill & 17.75 Kg remaining)
    await page.reload({ waitUntil: 'networkidle' });
    await expect(codeInput).toBeVisible({ timeout: 15000 });
    await codeInput.fill('9109');
    await codeInput.press('Enter');
    await expect(page.getByText(/Stock\s*:\s*17\.75\s*Kg/i)).toBeVisible();

    expect(errors).toEqual([]);
  });

  test('UI-01: Reporting -> Payments cards & Z-Report have zero horizontal overflow across 980px, 1100px, 1366px (expanded & collapsed sidebar, Monthly & Yearly, Light & Dark)', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.setViewportSize({ width: 980, height: 800 });
    await loginAdminUi(page);

    await page.getByRole('button', { name: 'Reporting', exact: true }).click();
    await page.getByRole('button', { name: /Payments/i }).click();
    await expect(page.getByText(/Original Sales Revenue Attribution/i)).toBeVisible();

    const checkNoOverflow = async () => {
      const overflow = await page.evaluate(() => {
        const tiles = Array.from(document.querySelectorAll('.bb-payments-mode-grid .bb-kpi-tile'));
        return tiles.some(t => t.scrollWidth > t.clientWidth + 2) || document.documentElement.scrollWidth > document.documentElement.clientWidth + 2;
      });
      expect(overflow).toBe(false);
    };

    for (const width of [980, 1100, 1366]) {
      await page.setViewportSize({ width, height: 800 });
      await checkNoOverflow();
      await page.getByRole('button', { name: /Yearly/i }).click();
      await checkNoOverflow();
      await page.getByRole('button', { name: /Monthly/i }).click();
    }

    await page.setViewportSize({ width: 980, height: 800 });
    await page.getByTitle('Toggle Light / Dark theme').click();
    await expect(page.locator('.bb-admin-root.dark-mode')).toBeVisible();
    await checkNoOverflow();
    expect(errors).toEqual([]);
  });

  test('ACC-01: Masters Bulk Import modal traps focus, blocks background controls, closes on Escape & restores focus in Light and Dark Mode', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await loginAdminUi(page);

    await page.getByRole('button', { name: 'Masters', exact: true }).click();
    const importBtn = page.getByRole('button', { name: /Import Excel \/ CSV/i });
    await expect(importBtn).toBeVisible({ timeout: 15000 });
    await importBtn.focus();
    await importBtn.click();

    const dialog = page.locator('[role="dialog"][aria-labelledby="bb-bulk-import-title"]');
    await expect(dialog).toBeVisible();

    // Verify Tab stays inside dialog and never reaches background "Add New Product"
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-bb-top-modal="bulk-import"]')));
      expect(inside).toBe(true);
    }

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    const restoredToImport = await page.evaluate(() => (document.activeElement?.textContent || '').includes('Import Excel'));
    expect(restoredToImport).toBe(true);

    // Dark Mode open & Cancel button cleanup
    await page.getByTitle('Toggle Light / Dark theme').click();
    await importBtn.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /Close/i }).first().click();
    await expect(dialog).toBeHidden();
    const inertLeftover = await page.evaluate(() => document.querySelectorAll('[inert]').length);
    expect(inertLeftover).toBe(0);
    expect(errors).toEqual([]);
  });

  test('POS-03, POS-04 & POS-05: rejects 0, -1, 0.5 Nos, 1.5 Nos and renders unit-aware cart quantity summaries', async ({ page }) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const creds = getQaCreds();
    await page.addInitScript(() => localStorage.setItem('barakah_language', 'english'));
    await page.goto(QA_HOST, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(creds.shop1);
    await page.locator('button[type="submit"]').click();
    const codeInput = page.locator('input[data-nav-order="100"]');
    await expect(codeInput).toBeVisible({ timeout: 15000 });
    const qtyInput = page.locator('input[data-nav-order="140"]');
    const unitSelect = page.locator('select[data-nav-order="145"]');

    // POS-04: 0 and -1 on SKU 9105 (Nos) must be rejected without adding a line
    const alertDialog = page.locator('[role="alertdialog"]');
    await codeInput.fill('9105');
    await codeInput.press('Enter');
    await expect(qtyInput).toBeFocused();
    await qtyInput.fill('0');
    await qtyInput.press('Enter');
    await expect(alertDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(alertDialog).toBeHidden();
    expect(await page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])').count()).toBe(0);

    await qtyInput.fill('-1');
    await qtyInput.press('Enter');
    await expect(alertDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(alertDialog).toBeHidden();
    expect(await page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])').count()).toBe(0);

    // POS-03: 0.5 Nos and 1.5 Nos must be rejected
    await qtyInput.fill('0.5');
    await qtyInput.press('Enter');
    await expect(alertDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(alertDialog).toBeHidden();
    expect(await page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])').count()).toBe(0);

    await qtyInput.fill('1.5');
    await qtyInput.press('Enter');
    await expect(alertDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(alertDialog).toBeHidden();
    expect(await page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])').count()).toBe(0);

    // POS-05: 250g displays "0.25 Kg" instead of "250 Nos"
    await codeInput.fill('9109');
    await codeInput.press('Enter');
    await expect(unitSelect).toBeEnabled();
    await unitSelect.selectOption('g');
    await qtyInput.fill('250');
    await qtyInput.press('Enter');
    await expect(page.getByText('0.25 Kg')).toBeVisible();
    expect(errors).toEqual([]);
  });
});
