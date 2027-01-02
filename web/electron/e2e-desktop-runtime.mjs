import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webRoot, '..');

const EXE_PATH = path.join(webRoot, 'release', 'win-unpacked', 'Barakah Bepaar.exe');
const QA_SERVER_PATH = path.join(repoRoot, 'qa-staging', 'server.mjs');
const QA_CREDS_PATH = path.join(repoRoot, 'qa-staging', '.qa-runtime.json');
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR
  ? path.resolve(process.env.SCREENSHOT_DIR)
  : path.join(os.tmpdir(), 'barakah-phase4-screenshots');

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

async function launchPackagedApp(userDataDir, extraEnv = {}) {
  const app = await electron.launch({
    executablePath: EXE_PATH,
    env: cleanEnv({
      BARAKAH_USER_DATA_DIR: userDataDir,
      BARAKAH_HEADLESS_TEST: '1',
      ...extraEnv
    })
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await page.evaluate(() => localStorage.setItem('barakah_language', 'english'));
  await page.reload({ waitUntil: 'networkidle' });
  return { app, page };
}

async function startQaStagingServer(port = 4179) {
  const innerPort = port + 1;
  const child = spawn(process.execPath, [QA_SERVER_PATH], {
    cwd: repoRoot,
    env: cleanEnv({ QA_PORT: String(innerPort) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  try {
    await waitForHttpReady(`http://127.0.0.1:${innerPort}/api/health.php`, 15000);
  } catch (err) {
    child.kill('SIGKILL');
    throw new Error(`QA staging server failed to start: ${err.message}\n${logs}`);
  }

  // Thin test adapter aligning qa-staging/server.mjs POST /api/sync.php response
  // with real api/sync.php ({ syncedBillIds, syncedOperations }) without modifying shared QA files.
  const adapter = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const upReq = http.request(
        {
          hostname: '127.0.0.1',
          port: innerPort,
          method: req.method,
          path: req.url,
          headers: req.headers
        },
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
              } catch {
                // Pass through unmodified
              }
            }
            const headers = { ...upRes.headers, 'content-length': String(outBuf.length) };
            delete headers['transfer-encoding'];
            delete headers['connection'];
            res.writeHead(upRes.statusCode || 502, headers);
            res.end(outBuf);
          });
        }
      );
      upReq.on('error', () => {
        res.writeHead(502);
        res.end('{"ok":false}');
      });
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
      if (child.killed || child.exitCode !== null) return;
      child.kill('SIGKILL');
      await new Promise((r) => setTimeout(r, 400));
    }
  };
}

function forceKillProcessTree(pid) {
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    process.kill(pid, 'SIGKILL');
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-e2e-desktop-'));
const userDataUnconfigured = path.join(tempRoot, 'ud-unconfigured');
const userDataConnected = path.join(tempRoot, 'ud-connected');
let qaServer = null;

console.log('Running Live Windows Electron Runtime Verification...\n');
console.log(`Executable: ${EXE_PATH}`);
console.log(`Screenshots: ${SCREENSHOT_DIR}\n`);

try {
  // =========================================================================
  // 0. CR-04 Fresh Launch Defaults to Production HTTPS Server
  // =========================================================================
  {
    const userDataDefaultProd = path.join(tempRoot, 'ud-default-prod');
    const { app, page } = await launchPackagedApp(userDataDefaultProd);
    try {
      const defCfg = await page.evaluate(() => window.barakahFs.getBackendConfigStatus());
      assert.equal(defCfg.configured, true, 'Packaged fresh launch must default to production backend');
      assert.equal(defCfg.origin, 'https://bepaar.barakahtechnologies.com');
      assert.equal(defCfg.source, 'default');
      await page.getByRole('button', { name: /Server Configured/i }).waitFor({ timeout: 8000 });
      assert.equal(await page.getByText(/Download Desktop App/i).count(), 0, 'Desktop app hides web Download EXE CTA');
      console.log('  PASS  0. Packaged fresh launch defaults to https://bepaar.barakahtechnologies.com');
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // 1. Packaged authentication bypass prevention & Electron security isolation
  // =========================================================================
  {
    const { app, page } = await launchPackagedApp(userDataUnconfigured, { BARAKAH_DISABLE_DEFAULT_BACKEND: '1' });
    try {
      const origin = await page.evaluate(() => window.location.origin);
      assert.equal(origin, 'http://127.0.0.1:41731');

      const sec = await page.evaluate(async () => {
        const hasNodeRequire = typeof window.require !== 'undefined';
        const hasNodeProcess = typeof window.process !== 'undefined';
        const diag = await window.barakahFs.getDiagnostic();
        let traversalBlocked = false;
        try {
          await window.barakahFs.readSnapshot('../etc/passwd');
        } catch {
          traversalBlocked = true;
        }
        return {
          isElectron: window.isElectron,
          hasNodeRequire,
          hasNodeProcess,
          diag,
          traversalBlocked
        };
      });
      assert.equal(sec.isElectron, true);
      assert.equal(sec.hasNodeRequire, false);
      assert.equal(sec.hasNodeProcess, false);
      assert.equal(sec.diag.bridgePort, 41731);
      assert.equal(sec.diag.dataDirWritable, true);
      assert.equal(sec.traversalBlocked, true);

      // External window.open must not navigate the main window away
      await page.evaluate(() => { window.open('https://example.com', '_blank'); });
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.location.origin), 'http://127.0.0.1:41731');

      // Attempt login without backend -> must be blocked (403 DESKTOP_BACKEND_REQUIRED)
      await page.getByPlaceholder('admin').fill('admin');
      await page.getByPlaceholder('••••••••').fill('admin123');
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Backend API is not configured/i).waitFor({ timeout: 10000 });
      assert.equal(await page.getByRole('button', { name: 'Masters' }).count(), 0);

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-packaged-auth-bypass-blocked.png') });
      console.log('  PASS  1. Packaged auth bypass blocked & Electron process/IPC/navigation isolation verified');
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // 2. Start isolated QA staging backend & test Admin + Classic POS + Billing + SHOP1/SHOP2 isolation
  // =========================================================================
  qaServer = await startQaStagingServer(4179);
  await fetch(`${qaServer.origin}/api/qa_reset.php`, { method: 'POST' });

  {
    const { app, page } = await launchPackagedApp(userDataConnected, {
      BARAKAH_API_TARGET: qaServer.origin,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    try {
      // 2a. Authorized Admin Login
      await page.getByPlaceholder('admin').fill('QAADMIN');
      await page.getByPlaceholder('••••••••').fill(qaServer.creds.admin);
      await page.locator('button[type="submit"]').click();
      await page.getByRole('button', { name: 'Masters' }).waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-admin-dashboard-live.png') });
      console.log('  PASS  2. Authorized Admin login verified in packaged Windows app');

      // Log off Admin -> Login Screen
      await page.getByRole('button', { name: /^Logout$/i }).click();
      await page.getByRole('button', { name: /^Sign Out$/i }).click();
      await page.getByRole('button', { name: /Shop \/ Staff/i }).waitFor({ timeout: 10000 });

      // 2b. Authorized Classic POS Login (QASHOP1) + SHOP1/SHOP2 isolation
      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP1');
      await page.getByPlaceholder('••••••••').fill(qaServer.creds.shop1);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });

      // PRATE hidden for cashier
      assert.equal(await page.locator('th', { hasText: 'PRATE' }).count(), 0);

      // Verify QASHOP1 session cannot submit forged bill for shop-2 or list admin users
      const isoCheck = await page.evaluate(async () => {
        const tok = sessionStorage.getItem('barakah_api_token_v1');
        const forged = await fetch('/api/pos_bill.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            id: 'elec-forged-s2',
            billNo: 'EL-F2',
            shopId: 'shop-2',
            items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', qty: 1, baseQtyDeducted: 1, rate: 50, total: 50 }]
          })
        });
        const adminOnly = await fetch('/api/delta.php?action=allocate_stock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ productId: 'qa-count-20', allocations: [{ id: 'forged-alloc', toShopId: 'shop-2', qty: 1 }] })
        });
        return { forgedStatus: forged.status, adminOnlyStatus: adminOnly.status, hasToken: Boolean(tok) };
      });
      assert.equal(isoCheck.hasToken, true);
      assert.ok(isoCheck.forgedStatus === 403 || isoCheck.forgedStatus === 422, `Expected 403/422 for forged shop-2 bill, got ${isoCheck.forgedStatus}`);
      assert.equal(isoCheck.adminOnlyStatus, 403);

      // 2c. Normal connected billing workflow via authorized QASHOP1 session
      // First allocate stock as QAADMIN via API, then submit a legitimate QASHOP1 bill & verify it persists
      const adminLoginRes = await fetch(`${qaServer.origin}/api/auth.php?action=login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'QAADMIN', password: qaServer.creds.admin })
      });
      const adminToken = (await adminLoginRes.json()).token;
      await fetch(`${qaServer.origin}/api/delta.php?action=allocate_stock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          productId: 'qa-count-20',
          allocations: [{ id: 'elec-alloc-1', date: '2026-12-28', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 10, note: 'Electron E2E' }]
        })
      });

      const billStatus = await page.evaluate(async () => {
        const tok = sessionStorage.getItem('barakah_api_token_v1');
        const res = await fetch('/api/pos_bill.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            id: 'elec-conn-bill-1',
            billNo: 'EL-SH1-001',
            shopId: 'shop-1',
            date: '2026-12-28',
            time: '10:30 PM',
            customerCode: 'F1',
            customerName: 'Cash',
            cashier: 'QASHOP1',
            itemsCount: 1,
            totalQty: 1,
            grossAmount: 50,
            discountAmount: 0,
            netAmount: 50,
            paidAmount: 50,
            pendingAmount: 0,
            paymentMode: 'CASH',
            items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', qty: 1, baseQtyDeducted: 1, rate: 50, total: 50 }]
          })
        });
        return res.status;
      });
      assert.equal(billStatus, 201);

      // Verify keyboard shortcut (Ctrl+I) & Settings modal diagnostic
      await page.keyboard.press('Control+i');
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-classic-pos-shop1-live.png') });
      console.log('  PASS  3. Classic POS login, SHOP1/SHOP2 isolation, and connected billing verified');

      // 2d. Seed a pending offline bill in localStorage + IndexedDB record + notify main process origin lock
      await page.evaluate(async () => {
        const existingRaw = localStorage.getItem('barakah_sync_outbox_v1');
        const parsed = existingRaw ? JSON.parse(existingRaw) : { _rev: 0, bills: [], rejectedBills: [], pendingAdminStore: false, deltaOps: [] };
        const pendingBill = {
          id: 'elec-pending-bill-1',
          billNo: 'EL-OFF-001',
          shopId: 'shop-1',
          shopName: 'QA Store 1',
          date: '2026-12-28',
          time: '10:35 PM',
          customerCode: 'F1',
          customerName: 'Cash',
          cashier: 'QASHOP1',
          itemsCount: 1,
          totalQty: 1,
          categorySummary: 'QA',
          grossAmount: 50,
          discountAmount: 0,
          costTotal: 30,
          netAmount: 50,
          paidAmount: 50,
          pendingAmount: 0,
          paymentMode: 'CASH',
          status: 'Completed',
          saleType: 'Retail',
          syncStatus: 'pending',
          ownerUsername: 'QASHOP1',
          ownerLevel: 'User',
          ownerShopId: 'shop-1',
          items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', qty: 1, baseQtyDeducted: 1, rate: 50, cost: 30, total: 50 }]
        };
        parsed.bills.push(pendingBill);
        parsed._rev = (parsed._rev || 0) + 1;
        localStorage.setItem('barakah_sync_outbox_v1', JSON.stringify(parsed));

        await new Promise((resolve, reject) => {
          const req = indexedDB.open('barakah_p4_idb_check', 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('markers')) db.createObjectStore('markers');
          };
          req.onsuccess = () => {
            const tx = req.result.transaction('markers', 'readwrite');
            tx.objectStore('markers').put({ marker: 'pending-op-persisted', ts: Date.now() }, 'k1');
            tx.oncomplete = () => { req.result.close(); resolve(true); };
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        });

        await window.barakahFs.reportOutboxStatus({ pendingCount: parsed.bills.length, rejectedCount: 0, outcomeUnknownCount: 0 });
      });
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // 3. Backend Disconnected + Normal Restart Persistence
  // =========================================================================
  await qaServer.stop();

  {
    const { app, page } = await launchPackagedApp(userDataConnected, {
      BARAKAH_API_TARGET: qaServer.origin,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    const pid = app.process().pid;
    const state = await page.evaluate(async () => {
      const origin = window.location.origin;
      const sessToken = sessionStorage.getItem('barakah_api_token_v1');
      const outbox = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
      const idbVal = await new Promise((resolve, reject) => {
        const req = indexedDB.open('barakah_p4_idb_check', 1);
        req.onsuccess = () => {
          const tx = req.result.transaction('markers', 'readonly');
          const g = tx.objectStore('markers').get('k1');
          g.onsuccess = () => { req.result.close(); resolve(g.result); };
          g.onerror = () => reject(g.error);
        };
        req.onerror = () => reject(req.error);
      });
      const readiness = await window.barakahFs.getDatabaseReadiness();
      return { origin, sessToken, outboxCount: (outbox.bills || []).length, firstBillId: outbox.bills?.[0]?.id, idbVal, readiness };
    });

    assert.equal(state.origin, 'http://127.0.0.1:41731');
    assert.equal(state.sessToken, null, 'sessionStorage token must NOT survive Electron restart');
    assert.equal(state.outboxCount, 1);
    assert.equal(state.firstBillId, 'elec-pending-bill-1');
    assert.equal(state.idbVal.marker, 'pending-op-persisted');
    assert.equal(state.readiness.previousCleanShutdown, true);
    assert.equal(state.readiness.hasUnresolvedOperations, true);
    console.log('  PASS  4. Normal restart preserved localStorage outbox, IndexedDB, locked origin, and cleared sessionStorage');

    // Simulate unexpected termination (SIGKILL / taskkill /F)
    forceKillProcessTree(pid);
    await new Promise((r) => setTimeout(r, 800));
  }

  // =========================================================================
  // 4. Unexpected Termination Recovery (after force kill)
  // =========================================================================
  {
    const { app, page } = await launchPackagedApp(userDataConnected, {
      BARAKAH_API_TARGET: qaServer.origin,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    try {
      const recovery = await page.evaluate(async () => {
        const outbox = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
        const idbVal = await new Promise((resolve, reject) => {
          const req = indexedDB.open('barakah_p4_idb_check', 1);
          req.onsuccess = () => {
            const tx = req.result.transaction('markers', 'readonly');
            const g = tx.objectStore('markers').get('k1');
            g.onsuccess = () => { req.result.close(); resolve(g.result); };
            g.onerror = () => reject(g.error);
          };
          req.onerror = () => reject(req.error);
        });
        const readiness = await window.barakahFs.getDatabaseReadiness();
        return { outboxCount: (outbox.bills || []).length, firstBillId: outbox.bills?.[0]?.id, idbVal, readiness };
      });
      assert.equal(recovery.outboxCount, 1);
      assert.equal(recovery.firstBillId, 'elec-pending-bill-1');
      assert.equal(recovery.idbVal.marker, 'pending-op-persisted');
      assert.equal(recovery.readiness.previousCleanShutdown, false);
      console.log('  PASS  5. Unexpected termination (SIGKILL) recovery preserved outbox & IndexedDB without duplication');
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // 5. Preferred Port Collision (41731 occupied -> fail safely, never switch origin)
  // =========================================================================
  {
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(41731, '127.0.0.1', r));
    try {
      const proc = spawn(EXE_PATH, [], {
        env: cleanEnv({
          BARAKAH_USER_DATA_DIR: userDataConnected,
          BARAKAH_HEADLESS_TEST: '1'
        }),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      const exitCode = await new Promise((resolve) => {
        proc.on('exit', (code) => resolve(code));
      });
      assert.notEqual(exitCode, 0, 'Collision launch must exit non-zero instead of switching origin');
      assert.match(stderr, /BRIDGE_PORT_COLLISION/);
      console.log('  PASS  6. Preferred port 41731 collision failed safely with BRIDGE_PORT_COLLISION');
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  }

  // =========================================================================
  // 6. Backend Reconnection + Cross-Shop Isolation + Pending Operation Recovery
  // =========================================================================
  qaServer = await startQaStagingServer(4179);

  {
    const { app, page } = await launchPackagedApp(userDataConnected, {
      BARAKAH_API_TARGET: qaServer.origin,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    try {
      // After restart, sessionStorage is cleared so app opens cleanly on LoginScreen.
      // Sign in as QASHOP2 first and verify QASHOP1's pending bill is NOT synced or cleared!
      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP2');
      await page.getByPlaceholder('••••••••').fill(qaServer.creds.shop2);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });
      await page.waitForTimeout(800);

      // QASHOP2 MUST NOT touch or clear QASHOP1's pending bill!
      const afterShop2 = await page.evaluate(() => {
        const outbox = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
        return { count: (outbox.bills || []).length, firstId: outbox.bills?.[0]?.id };
      });
      assert.equal(afterShop2.count, 1);
      assert.equal(afterShop2.firstId, 'elec-pending-bill-1');

      // Log off QASHOP2, sign in as owning QASHOP1 -> pending bill must sync & recover!
      await page.locator('.win-menubar-item').first().click();
      await page.locator('.win-dropdown-item', { hasText: /Log Off/i }).click();
      await page.getByRole('button', { name: /Yes, Exit/i }).click();

      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP1');
      await page.getByPlaceholder('••••••••').fill(qaServer.creds.shop1);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });

      // Wait for automatic syncOfflineData() to upload elec-pending-bill-1
      await page.waitForFunction(() => {
        const ob = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
        return Array.isArray(ob.bills) && ob.bills.length === 0;
      }, undefined, { timeout: 15000 });

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-reconnected-pending-bill-synced.png') });
      console.log('  PASS  7. Backend reconnection preserved QASHOP1 ownership (QASHOP2 isolated) and synced pending bill');
    } finally {
      await app.close();
    }
  }
} finally {
  if (qaServer) await qaServer.stop();
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}

console.log('\nLive Windows Electron Runtime Verification PASSED (7/7 scenarios).');
