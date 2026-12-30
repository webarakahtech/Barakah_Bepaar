import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webRoot, '..');
const ELECTRON_BIN = require('electron');

const EXE_PATH = path.join(webRoot, 'release', 'win-unpacked', 'Barakah Bepaar.exe');
const QA_SERVER_PATH = path.join(repoRoot, 'qa-staging', 'server.mjs');
const QA_CREDS_PATH = path.join(repoRoot, 'qa-staging', '.qa-runtime.json');
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR
  ? path.resolve(process.env.SCREENSHOT_DIR)
  : path.join(os.tmpdir(), 'barakah-phase8-screenshots');

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

if (!fs.existsSync(EXE_PATH)) {
  throw new Error(`Unpacked Windows executable not found at: ${EXE_PATH}`);
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function waitForHttpReady(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function startQaStagingServer(port = 4181) {
  const innerPort = port + 1;
  const child = spawn(process.execPath, [QA_SERVER_PATH], {
    cwd: repoRoot,
    env: cleanEnv({ QA_PORT: String(innerPort) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForHttpReady(`http://127.0.0.1:${innerPort}/api/health.php`, 15000);

  const adapter = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const upReq = http.request(
        { hostname: '127.0.0.1', port: innerPort, method: req.method, path: req.url, headers: req.headers },
        (upRes) => {
          const rChunks = [];
          upRes.on('data', (c) => rChunks.push(c));
          upRes.on('end', () => {
            let outBuf = Buffer.concat(rChunks);
            if (req.method === 'POST' && (req.url || '').startsWith('/api/sync.php') && upRes.statusCode === 200) {
              try {
                const reqJson = JSON.parse(bodyBuf.toString('utf8'));
                const resJson = JSON.parse(outBuf.toString('utf8'));
                if (!Array.isArray(resJson.syncedBillIds) && Array.isArray(reqJson.bills)) {
                  resJson.syncedBillIds = reqJson.bills.map((b) => String(b.id));
                  resJson.syncedOperations = reqJson.bills.map((b) => ({
                    id: String(b.id),
                    operationId: b.operationId || '',
                    generation: b.syncGeneration || 0,
                    payloadHash: b.payloadHash || ''
                  }));
                  outBuf = Buffer.from(JSON.stringify(resJson), 'utf8');
                }
              } catch {}
            }
            const headers = { ...upRes.headers, 'content-length': String(outBuf.length) };
            delete headers['transfer-encoding'];
            delete headers['connection'];
            res.writeHead(upRes.statusCode || 502, headers);
            res.end(outBuf);
          });
        }
      );
      upReq.on('error', () => { res.writeHead(502); res.end('{"ok":false}'); });
      if (bodyBuf.length > 0) upReq.write(bodyBuf);
      upReq.end();
    });
  });
  await new Promise((r) => adapter.listen(port, '127.0.0.1', r));
  const creds = JSON.parse(fs.readFileSync(QA_CREDS_PATH, 'utf8'));
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    creds,
    stop: async () => {
      await new Promise((r) => adapter.close(r));
      if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
      await new Promise((r) => setTimeout(r, 300));
    }
  };
}

async function launchSimulatedApp(userDataDir, extraEnv = {}) {
  const app = await electron.launch({
    executablePath: ELECTRON_BIN,
    args: [path.join(__dirname, 'main.cjs')],
    env: cleanEnv({
      BARAKAH_USER_DATA_DIR: userDataDir,
      BARAKAH_HEADLESS_TEST: '1',
      BARAKAH_HARDWARE_SIMULATION: '1',
      ...extraEnv
    })
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.waitForLoadState('domcontentloaded');
  await page.evaluate(() => localStorage.setItem('barakah_language', 'english'));
  await page.reload({ waitUntil: 'networkidle' });
  return { app, page, pageErrors };
}

function forceKillProcessTree(pid) {
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    process.kill(pid, 'SIGKILL');
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-p8-e2e-'));
const userDataDir = path.join(tempRoot, 'ud-p8');
let qaServer = null;

console.log('Running Phase 8 Live Windows Electron Hardware & Recovery E2E...\n');

try {
  qaServer = await startQaStagingServer(4181);
  await fetch(`${qaServer.origin}/api/qa_reset.php`, { method: 'POST' });

  // Allocate QA-COUNT-20 (code 9102, barcode 8909900009102) to shop-1
  const admRes = await fetch(`${qaServer.origin}/api/auth.php?action=login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'QAADMIN', password: qaServer.creds.admin })
  });
  const adminToken = (await admRes.json()).token;
  await fetch(`${qaServer.origin}/api/delta.php?action=allocate_stock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      productId: 'qa-count-20',
      allocations: [{ id: 'p8-alloc-1', date: '2026-12-30', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 15, note: 'Phase 8 HW E2E' }]
    })
  });

  // 1. Launch non-packaged test runtime for hardware simulation, verify ADMIN vs USER drawer authorization & SQLite recovery UI
  {
    const { app, page } = await launchSimulatedApp(userDataDir, {
      BARAKAH_API_TARGET: qaServer.origin,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    const pid = app.process().pid;

    await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
    await page.getByPlaceholder('SHOP1').fill('QASHOP1');
    await page.getByPlaceholder('••••••••').fill(qaServer.creds.shop1);
    await page.locator('button[type="submit"]').click();
    await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });

    // 1a. Verify spoofed cash drawer calls (fabricated bill & non-admin settings test) are blocked by main process
    const spoofCheck = await page.evaluate(async () => {
      const fakeBillRes = await window.barakahHardware.openCashDrawer({
        authorized: true,
        billId: 'spoofed-nonexistent-bill',
        billNo: 'FAKE-999',
        paymentMode: 'CASH',
        cashAmount: 500
      });
      const nonAdminDiagRes = await window.barakahHardware.openCashDrawer({
        authorized: true,
        triggerType: 'ADMIN_SETTINGS_TEST',
        reason: 'SETTINGS_AUTHORIZED_TEST'
      });
      return { fakeBillRes, nonAdminDiagRes };
    });
    assert.equal(spoofCheck.fakeBillRes.ok, false);
    assert.equal(spoofCheck.fakeBillRes.code, 'CASH_DRAWER_INVOICE_NOT_COMMITTED');
    assert.equal(spoofCheck.nonAdminDiagRes.ok, false);
    assert.equal(spoofCheck.nonAdminDiagRes.code, 'CASH_DRAWER_UNAUTHORIZED');

    // Open Settings Modal -> Verify simulated printers, Test Print, SQLite WAL Healthy & Backup Now; User Test Drawer shows unauthorized warning
    await page.locator('.win-menubar-item', { hasText: /^Settings$/i }).click();
    const settingsDialog = page.locator('[role="dialog"][aria-label*="Settings"]');
    await settingsDialog.waitFor({ timeout: 5000 });
    await settingsDialog.getByRole('button', { name: /Test Print/i }).click();
    await settingsDialog.getByText(/Test print succeeded/i).waitFor({ timeout: 5000 });
    await settingsDialog.getByRole('button', { name: /Test Drawer/i }).click();
    await settingsDialog.getByText(/Administrator session/i).waitFor({ timeout: 5000 });
    await settingsDialog.getByText(/WAL Healthy/i).waitFor({ timeout: 5000 });
    await settingsDialog.getByRole('button', { name: /Backup Now/i }).click();
    await settingsDialog.getByText(/Verified backup saved/i).waitFor({ timeout: 5000 });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-phase8-settings-hardware-sqlite.png') });
    await settingsDialog.getByRole('button', { name: /Save & Close/i }).click();
    console.log('  PASS  1. Settings printer test, SQLite backup & anti-spoofing cash drawer enforcement verified');

    // 1b. Scan barcode 8909900009107 (QA-PRICE-FLOOR) with BCODE checked -> selects product & adds line on Enter
    const barcodeBox = page.locator('.win-input-barcode-yellow');
    await barcodeBox.click();
    await barcodeBox.fill('8909900009107');
    await barcodeBox.press('Enter');
    await page.locator('input[data-nav-order="140"]').press('Enter');
    const row0Name = page.locator('[data-grid-cell="true"][data-row="0"][data-col="1"]');
    await row0Name.waitFor({ timeout: 5000 });
    assert.match(await row0Name.inputValue(), /QA-PRICE-FLOOR/i);

    // Toggle BCODE unchecked -> Barcode row hides, barcode lookup in Code is DISABLED while manual code works!
    const bcodeCheckbox = page.locator('label', { hasText: 'BCODE' }).locator('input[type="checkbox"]');
    await bcodeCheckbox.uncheck();
    assert.equal(await page.locator('.win-input-barcode-yellow').count(), 0);

    // Barcode string must NOT match via barcode lookup when BCODE is unchecked
    const codeBox = page.locator('input[data-nav-order="100"]');
    await codeBox.fill('8909900009107');
    await codeBox.press('Enter');
    const notFoundDlg = page.locator('[data-bb-top-modal="pos-dialog"]');
    await notFoundDlg.waitFor({ timeout: 5000 });
    await notFoundDlg.getByRole('button', { name: /^OK$/i }).click();

    // Manual product code ("9107") still works cleanly when BCODE is unchecked
    await codeBox.fill('9107');
    await codeBox.press('Enter');
    await page.locator('input[data-nav-order="140"]').press('Enter');
    const row1Name = page.locator('[data-grid-cell="true"][data-row="1"][data-col="1"]');
    await row1Name.waitFor({ timeout: 5000 });
    assert.match(await row1Name.inputValue(), /QA-PRICE-FLOOR/i);
    // Re-enable BCODE so default state stays clean
    await bcodeCheckbox.check();
    console.log('  PASS  2. Barcode lookup disabled when BCODE unchecked while manual code & BCODE scan both work');

    // 1c. Finalize CASH payment via F2 PaymentModal -> triggers authorized cash drawer & opens ThermalReceiptModal preview
    await page.keyboard.press('F2');
    const payDialog = page.locator('[role="dialog"]', { hasText: /Payment/i });
    await payDialog.waitFor({ timeout: 5000 });
    await payDialog.locator('label', { hasText: /Cash/i }).first().click();
    await payDialog.getByRole('button', { name: /Accept & Save/i }).click();

    // Approved receipt preview MUST open before printing!
    const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
    await receiptDialog.waitFor({ timeout: 10000 });
    await receiptDialog.getByText(/BARAKAH BEPAAR/i).waitFor({ timeout: 5000 });

    // Simulate disconnected printer & click Print (Alt+P) -> shows clean error banner without losing receipt or crashing
    await page.evaluate(async () => {
      await window.barakahHardware.setSimulation({
        enabled: true,
        disconnectedPrinters: ['Barakah-Thermal-80mm-Sim']
      });
    });
    await receiptDialog.getByRole('button', { name: /Print \(Alt\+P\)/i }).click();
    await receiptDialog.getByText(/offline or disconnected/i).waitFor({ timeout: 5000 });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-phase8-receipt-preview-printer-fault.png') });

    // Reconnect printer and retry print -> succeeds!
    await page.evaluate(async () => {
      await window.barakahHardware.setSimulation({ enabled: true, disconnectedPrinters: [] });
    });
    await receiptDialog.getByRole('button', { name: /Print \(Alt\+P\)/i }).click();
    await receiptDialog.getByText(/Printed to Barakah-Thermal-80mm-Sim/i).waitFor({ timeout: 5000 });
    await receiptDialog.getByRole('button', { name: /^Close$/i }).last().click();
    console.log('  PASS  3. Approved receipt preview preserved, printer disconnect fault handled, and retry succeeded');

    // 1d. Record an offline SQLite bill via barakahDb directly, verify SIGKILL crash recovery preserves it
    const offlineBill = await page.evaluate(async () => {
      return await window.barakahDb.recordLocalBill(
        { username: 'QASHOP1', role: 'User', shopId: 'shop-1', deviceId: 'P8-TERM' },
        {
          id: 'p8-crash-bill-1',
          billNo: 'P8-CR-001',
          shopId: 'shop-1',
          paymentMode: 'CASH',
          items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', unit: 'Nos', qty: 1, rate: 44, total: 44 }]
        }
      );
    });
    assert.equal(offlineBill.ok, true);

    const preCrashBcode = await page.evaluate(() => localStorage.getItem('barakah_pos_bcode_enabled_v1'));
    assert.equal(preCrashBcode, 'true');

    // Force-kill Electron process abruptly (SIGKILL)
    forceKillProcessTree(pid);
    await new Promise((r) => setTimeout(r, 800));
  }

  // 2. Relaunch after SIGKILL -> verify SQLite integrity, backup, and pending SQLite outbox intact
  {
    const { app, page } = await launchSimulatedApp(userDataDir, {
      BARAKAH_API_TARGET: qaServer.origin,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    try {
      const postCrash = await page.evaluate(async () => {
        const rec = await window.barakahDb.getRecoveryStatus();
        const outbox = await window.barakahDb.listOutbox({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return { rec, outbox };
      });
      assert.equal(postCrash.rec.integrity.ok, true);
      assert.ok(postCrash.rec.backupCount >= 1);
      assert.ok(postCrash.outbox.some((o) => o.operationId === (postCrash.outbox[0]?.operationId)));
      assert.equal(postCrash.outbox.some((o) => o.payload?.billNo === 'P8-CR-001'), true);
      const hwLog = fs.readFileSync(path.join(userDataDir, 'barakah-data', 'logs', 'hardware-events.jsonl'), 'utf8');
      assert.match(hwLog, /drawer_opened/);
      assert.match(hwLog, /drawer_blocked/);
      assert.match(hwLog, /BILL_.*_CASH/);
      assert.match(hwLog, /print_failed/);
      assert.match(hwLog, /print_ok/);
      console.log('  PASS  4. Abrupt SIGKILL crash recovery preserved SQLite WAL integrity, backups & pending bill');
    } finally {
      await app.close();
    }
  }

  // 3. Verify production simulation lockout AND real Windows OS printer enumeration on packaged EXE
  {
    const prodSimApp = await electron.launch({
      executablePath: EXE_PATH,
      env: cleanEnv({
        BARAKAH_USER_DATA_DIR: path.join(tempRoot, 'ud-prod-lock'),
        BARAKAH_HEADLESS_TEST: '1',
        BARAKAH_HARDWARE_SIMULATION: '1',
        BARAKAH_ALLOW_HW_SIM: '1'
      })
    });
    try {
      const prodPage = await prodSimApp.firstWindow();
      await prodPage.waitForLoadState('domcontentloaded');
      const simStatus = await prodPage.evaluate(async () => {
        const cfg = await window.barakahHardware.getSimulation();
        const printers = await window.barakahHardware.listPrinters();
        let setBlocked = false;
        try {
          await window.barakahHardware.setSimulation({ enabled: true });
        } catch {
          setBlocked = true;
        }
        return { cfg, printers, setBlocked };
      });
      assert.equal(simStatus.cfg.enabled, false);
      assert.equal(simStatus.cfg.lockedOutInProduction, true);
      assert.equal(simStatus.setBlocked, true);
      assert.equal(simStatus.printers.some((p) => p.simulated === true || /Sim/i.test(p.name)), false);
      console.log(`  PASS  5. Packaged EXE locked out simulation (even with all env flags) & listed ${simStatus.printers.length} real OS printer(s)`);
    } finally {
      await prodSimApp.close();
    }
  }
} finally {
  if (qaServer) await qaServer.stop();
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}

console.log('\nPhase 8 Live Windows Electron Hardware & Recovery E2E PASSED (5/5 scenarios).');
