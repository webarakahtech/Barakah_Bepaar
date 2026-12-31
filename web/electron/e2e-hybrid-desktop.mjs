import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webRoot, '..');

const EXE_PATH = process.env.BARAKAH_ELECTRON_EXE
  ? path.resolve(process.env.BARAKAH_ELECTRON_EXE)
  : path.join(webRoot, 'release', 'win-unpacked', 'Barakah Bepaar.exe');
const PHP_BIN = process.env.PHP_BIN || 'php';
const MYSQLD_BIN = process.env.MYSQLD_BIN || 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN_BIN = process.env.MYSQLADMIN_BIN || 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const MYSQL_CLI_BIN = process.env.MYSQL_CLI_BIN || 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysql.exe';
const PHP_ROUTER = path.join(repoRoot, 'tests', 'qa_php_router.php');
const MYSQL_SEEDER = path.join(repoRoot, 'tests', 'seed_mysql_qa.php');
const API_CONFIG_PATH = path.join(repoRoot, 'api', 'config.php');
const QA_PHP_CREDS_PATH = path.join(repoRoot, 'tests', '.qa-php-creds.json');
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR
  ? path.resolve(process.env.SCREENSHOT_DIR)
  : path.join(os.tmpdir(), 'barakah-hybrid-desktop-screenshots');

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

if (!fs.existsSync(EXE_PATH)) {
  throw new Error(`Packaged Windows executable not found at: ${EXE_PATH}`);
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function resolvePhpRuntime() {
  let executable = PHP_BIN;
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, [PHP_BIN], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first) executable = first;
  } catch {
    // keep PHP_BIN
  }
  const phpDir = path.dirname(executable);
  const extDir = path.join(phpDir, 'ext');
  const loadedMods = new Set(
    execFileSync(executable, ['-m'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      .split(/\r?\n/)
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const iniFlags = [];
  for (const ext of ['openssl', 'pdo_mysql', 'mbstring']) {
    if (!loadedMods.has(ext) && fs.existsSync(extDir)) {
      if (iniFlags.length === 0) iniFlags.push('-d', `extension_dir=${extDir}`);
      iniFlags.push('-d', `extension=${ext}`);
    }
  }
  const envExtra = {};
  if (!process.env.OPENSSL_CONF) {
    const cnf = path.join(phpDir, 'extras', 'ssl', 'openssl.cnf');
    if (fs.existsSync(cnf)) envExtra.OPENSSL_CONF = cnf;
  }
  return { executable, iniFlags, envExtra };
}

const phpRuntime = resolvePhpRuntime();

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function forceKillProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // ignore
  }
}

async function startEphemeralMysqlIfNeeded(tempRoot) {
  if (process.env.BARAKAH_QA_DB_PORT && process.env.BARAKAH_QA_USE_EXISTING_DB === '1') {
    return {
      host: process.env.BARAKAH_QA_DB_HOST || '127.0.0.1',
      port: Number(process.env.BARAKAH_QA_DB_PORT),
      user: process.env.BARAKAH_QA_DB_USER || 'root',
      pass: process.env.BARAKAH_QA_DB_PASS ?? 'qa_root_password_local',
      name: process.env.BARAKAH_QA_DB_NAME || 'barakah_bepaar_qa',
      stop: async () => {}
    };
  }

  const dbPort = await getFreePort();
  const dataDir = path.join(tempRoot, 'mysql8-data');
  fs.mkdirSync(dataDir, { recursive: true });
  execFileSync(MYSQLD_BIN, ['--no-defaults', '--initialize-insecure', `--datadir=${dataDir}`], {
    stdio: 'pipe'
  });

  const child = spawn(
    MYSQLD_BIN,
    [
      '--no-defaults',
      `--datadir=${dataDir}`,
      `--port=${dbPort}`,
      '--bind-address=127.0.0.1',
      '--mysqlx=0',
      '--console'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const deadline = Date.now() + 25_000;
  let versionStr = '';
  while (Date.now() < deadline) {
    try {
      const ver = execFileSync(
        MYSQL_CLI_BIN,
        ['-h', '127.0.0.1', '-P', String(dbPort), '-u', 'root', '-N', '-e', 'SELECT VERSION();'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      ).trim();
      if (ver) {
        versionStr = ver;
        break;
      }
    } catch {
      await new Promise(r => setTimeout(r, 350));
    }
  }
  if (!versionStr) {
    forceKillProcessTree(child.pid);
    throw new Error('Isolated MySQL 8.0 failed to accept connections within 25s.');
  }

  execFileSync(
    MYSQL_CLI_BIN,
    [
      '-h', '127.0.0.1', '-P', String(dbPort), '-u', 'root', '-e',
      "CREATE DATABASE IF NOT EXISTS barakah_bepaar_qa CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; SET GLOBAL sql_mode='STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';"
    ],
    { stdio: 'pipe' }
  );

  const exitPromise = new Promise(resolve => child.once('exit', resolve));

  return {
    host: '127.0.0.1',
    port: dbPort,
    user: 'root',
    pass: '',
    name: 'barakah_bepaar_qa',
    version: versionStr,
    stop: async () => {
      try {
        execFileSync(MYSQLADMIN_BIN, ['-h', '127.0.0.1', '-P', String(dbPort), '-u', 'root', 'shutdown'], {
          stdio: 'ignore',
          timeout: 10_000
        });
      } catch {
        forceKillProcessTree(child.pid);
      }
      await Promise.race([exitPromise, new Promise(r => setTimeout(r, 8000))]);
      forceKillProcessTree(child.pid);
      await new Promise(r => setTimeout(r, 500));
    }
  };
}

function writeQaConfig({ host, port, user, pass, name }) {
  if (fs.existsSync(API_CONFIG_PATH)) {
    throw new Error(`Refusing to overwrite existing ${API_CONFIG_PATH}`);
  }
  const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const content = [
    '<?php',
    'return [',
    `    'db_host' => '${esc(host)}',`,
    `    'db_port' => ${Number(port)},`,
    `    'db_name' => '${esc(name)}',`,
    `    'db_user' => '${esc(user)}',`,
    `    'db_pass' => '${esc(pass)}',`,
    "    'db_charset' => 'utf8mb4',",
    "    'session_ttl_hours' => 24,",
    "    'allow_default_user_seed' => false,",
    '];',
    ''
  ].join('\n');
  fs.writeFileSync(API_CONFIG_PATH, content, 'utf8');
}

function runPhpSeeder(mode) {
  const out = execFileSync(phpRuntime.executable, [...phpRuntime.iniFlags, MYSQL_SEEDER, mode], {
    cwd: repoRoot,
    env: cleanEnv(phpRuntime.envExtra),
    encoding: 'utf8'
  });
  return JSON.parse(out.trim().split(/\r?\n/).pop());
}

async function waitForHttpReady(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json().catch(() => ({ ok: true }));
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function startPhpServer(port) {
  const child = spawn(
    phpRuntime.executable,
    [...phpRuntime.iniFlags, '-S', `127.0.0.1:${port}`, '-t', repoRoot, PHP_ROUTER],
    {
      cwd: repoRoot,
      env: cleanEnv({
        ...phpRuntime.envExtra,
        PHP_CLI_SERVER_WORKERS: '4',
        BARAKAH_QA_ALLOW_FAULT_INJECTION: '1'
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  let logs = '';
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  try {
    const health = await waitForHttpReady(`http://127.0.0.1:${port}/api/health.php`, 15000);
    assert.equal(health.dbConnected, true);
  } catch (err) {
    forceKillProcessTree(child.pid);
    throw new Error(`PHP server failed: ${err.message}\n${logs}`);
  }
  return {
    port,
    stop: async () => {
      if (child.killed || child.exitCode !== null) return;
      forceKillProcessTree(child.pid);
      await new Promise(r => setTimeout(r, 350));
    }
  };
}

function generateSelfSignedCert(commonName = '127.0.0.1') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const derLen = len => {
    if (len < 128) return Buffer.from([len]);
    const bytes = [];
    let n = len;
    while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tag = (t, buf) => Buffer.concat([Buffer.from([t]), derLen(buf.length), buf]);
  const seq = (...parts) => tag(0x30, Buffer.concat(parts));
  const set = (...parts) => tag(0x31, Buffer.concat(parts));
  const oid = bytes => tag(0x06, Buffer.from(bytes));
  const normInt = buf => {
    let i = 0;
    while (i < buf.length && buf[i] === 0) i += 1;
    const b = buf.subarray(i);
    if (b.length === 0) return Buffer.from([0]);
    return (b[0] & 0x80) ? Buffer.concat([Buffer.from([0]), b]) : Buffer.from(b);
  };
  const intBuf = buf => tag(0x02, normInt(buf));
  const utf8 = s => tag(0x0c, Buffer.from(s, 'utf8'));
  const utc = d => tag(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'));
  const bitStr = buf => tag(0x03, Buffer.concat([Buffer.from([0]), buf]));

  const sha256RsaAlg = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), tag(0x05, Buffer.alloc(0)));
  const name = seq(set(seq(oid([0x55, 0x04, 0x03]), utf8(commonName))));
  const now = new Date();
  const later = new Date(now.getTime() + 24 * 3600 * 1000);
  const sanExt = seq(
    oid([0x55, 0x1d, 0x11]),
    tag(0x04, seq(tag(0x87, Buffer.from([127, 0, 0, 1])), tag(0x82, Buffer.from('localhost', 'ascii'))))
  );
  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  if (serial.every(b => b === 0)) serial[serial.length - 1] = 1;
  const tbs = seq(
    tag(0xa0, intBuf(Buffer.from([2]))),
    intBuf(serial),
    sha256RsaAlg,
    name,
    seq(utc(now), utc(later)),
    name,
    spkiDer,
    tag(0xa3, seq(sanExt))
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, sha256RsaAlg, bitStr(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

async function startHttpsReverseProxy(phpPort, { cert, key }, listenPort = 0, hookState = { dropNextPushAck: false }) {
  const server = https.createServer({ cert, key }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const headers = { ...req.headers, host: `127.0.0.1:${phpPort}` };
      delete headers.connection;
      if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length);
      const isPush = (req.url || '').includes('action=push_operations');
      const shouldDropAfterCommit = Boolean(hookState.dropNextPushAck && isPush);
      if (shouldDropAfterCommit) {
        hookState.dropNextPushAck = false;
      }

      const upReq = http.request(
        { hostname: '127.0.0.1', port: phpPort, method: req.method, path: req.url, headers },
        upRes => {
          const upChunks = [];
          upRes.on('data', c => upChunks.push(c));
          upRes.on('end', () => {
            if (shouldDropAfterCommit) {
              // Real PHP committed in MySQL; simulate dropped HTTP ACK before response reaches client
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'Simulated mid-sync ACK drop after server commit' }));
              return;
            }
            const outHeaders = { ...upRes.headers };
            delete outHeaders.connection;
            res.writeHead(upRes.statusCode || 502, outHeaders);
            res.end(Buffer.concat(upChunks));
          });
        }
      );
      upReq.on('error', err => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Upstream PHP unavailable: ${err.message}` }));
        }
      });
      if (bodyBuf.length > 0) upReq.write(bodyBuf);
      upReq.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : listenPort;
  return {
    port: actualPort,
    origin: `https://127.0.0.1:${actualPort}`,
    stop: async () => {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
    }
  };
}

function httpsJsonRequest(urlStr, { ca, method = 'GET', headers = {}, body = null } = {}) {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (bodyStr) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = String(Buffer.byteLength(bodyStr));
    }
    const req = https.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: Number(u.port || 443),
        path: `${u.pathname}${u.search}`,
        method,
        headers: reqHeaders,
        ca,
        rejectUnauthorized: true
      },
      res => {
        let raw = '';
        res.on('data', d => { raw += d; });
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(raw); } catch { json = { raw }; }
          resolve({ status: res.statusCode || 0, json });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function launchPackagedApp(userDataDir, extraEnv = {}, { ensureEnglish = true } = {}) {
  const app = await electron.launch({
    executablePath: EXE_PATH,
    env: cleanEnv({
      BARAKAH_USER_DATA_DIR: userDataDir,
      BARAKAH_HEADLESS_TEST: '1',
      ...extraEnv
    })
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.waitForLoadState('domcontentloaded');
  if (ensureEnglish) {
    const lang = await page.evaluate(() => localStorage.getItem('barakah_language'));
    if (lang !== 'english') {
      await page.evaluate(() => localStorage.setItem('barakah_language', 'english'));
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
  }
  await page.locator('#root').waitFor({ state: 'attached', timeout: 15000 });
  return { app, page, pageErrors };
}

function writeBackendConfigFile(userDataDir, configObj) {
  const cfgDir = path.join(userDataDir, 'barakah-data', 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'backend.json'), JSON.stringify(configObj, null, 2), 'utf8');
}

async function pollEval(page, fn, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const ok = await page.evaluate(fn);
      if (ok) return;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function simulateOsNetworkOffline(page, isOffline) {
  await page.unroute('**/api/**').catch(() => {});
  if (isOffline) {
    await page.route('**/api/**', route => route.abort('internetdisconnected'));
  }
  await page.evaluate((offline) => {
    Object.defineProperty(Navigator.prototype, 'onLine', {
      configurable: true,
      get: () => !offline
    });
    window.dispatchEvent(new Event(offline ? 'offline' : 'online'));
  }, isOffline);
}

async function loginShop1(page, password) {
  await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
  await page.getByPlaceholder('SHOP1').fill('QASHOP1');
  await page.getByPlaceholder('••••••••').fill(password);
  await page.locator('button[type="submit"]').click();
  await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });
}

async function addCartLineAndSaveBill(page, lines) {
  const codeInput = page.locator('input[data-nav-order="100"]');
  const qtyInput = page.locator('input[data-nav-order="140"]');
  for (const { code, qty } of lines) {
    await codeInput.fill(code);
    await codeInput.press('Enter');
    await page.waitForFunction(
      () => document.activeElement === document.querySelector('input[data-nav-order="140"]'),
      undefined,
      { timeout: 6000 }
    );
    await qtyInput.fill(String(qty));
    await qtyInput.press('Enter');
  }
  const cartRows = page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])');
  await cartRows.first().waitFor({ state: 'visible', timeout: 6000 });
  assert.equal(await cartRows.count(), lines.length);

  await page.locator('.action-btn[title*="Save Bill"]').click();
  const creditAsk = page.locator('[role="dialog"][aria-label="Credit Confirmation"]');
  await creditAsk.waitFor({ state: 'visible', timeout: 10000 });
  await creditAsk.getByTestId('wizard-credit-no').click();
  const gpayAsk = page.locator('[role="dialog"][aria-label="GPay Confirmation"]');
  await gpayAsk.waitFor({ state: 'visible', timeout: 10000 });
  await gpayAsk.getByTestId('wizard-gpay-no').click();

  const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
  await receiptDialog.waitFor({ state: 'visible', timeout: 10000 });
  await page.keyboard.press('Escape');
  await receiptDialog.waitFor({ state: 'hidden', timeout: 10000 });
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-hybrid-e2e-'));
let dbHandle = null;
let phpServer = null;
let tlsProxy = null;
const hookState = { dropNextPushAck: false };

try {
  dbHandle = await startEphemeralMysqlIfNeeded(tempRoot);
  writeQaConfig(dbHandle);
  const schemaRes = runPhpSeeder('schema');
  assert.equal(schemaRes.ok, true);
  const seedRes = runPhpSeeder('seed');
  assert.equal(seedRes.ok, true);
  const creds = JSON.parse(fs.readFileSync(seedRes.credsPath, 'utf8'));

  const phpPort = await getFreePort();
  phpServer = await startPhpServer(phpPort);
  const { cert, key } = generateSelfSignedCert('127.0.0.1');
  const caCertPath = path.join(tempRoot, 'qa-ca-cert.pem');
  fs.writeFileSync(caCertPath, cert, 'utf8');
  tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key }, 0, hookState);
  const savedTlsPort = tlsProxy.port;

  console.log('Running Section C Combined Phase 5 + Phase 6 Packaged Desktop Verification...');
  console.log(`Executable : ${EXE_PATH}`);
  console.log(`PHP Binary : ${phpRuntime.executable}`);
  console.log(`MySQL Ver  : ${dbHandle.version || 'external'}`);
  console.log(`Screenshots: ${SCREENSHOT_DIR}\n`);

  const udMain = path.join(tempRoot, 'ud-main');
  writeBackendConfigFile(udMain, { apiTarget: tlsProxy.origin });

  // =========================================================================
  // Scenario 1: Initial synchronization (SQLite catalog, stock & ECDSA grant)
  // =========================================================================
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, {
      NODE_EXTRA_CA_CERTS: caCertPath
    });
    try {
      await loginShop1(page, creds.shop1);
      await pollEval(page, async () => {
        if (!window.barakahDb) return false;
        const cut = await window.barakahDb.getBrowserMigrationCutoverStatus();
        const snap = await window.barakahDb.getCatalogSnapshot({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        const rawCreds = localStorage.getItem('barakah_offline_creds_v1');
        const hasGrant = rawCreds ? Boolean(JSON.parse(rawCreds).QASHOP1?.serverGrantSig) : false;
        return cut.cutoverActive && Array.isArray(snap.products) && snap.products.length >= 9 && hasGrant;
      }, 20000, 'Scenario 1 initial SQLite sync + ECDSA grant');

      const sc1 = await page.evaluate(async () => {
        const readiness = await window.barakahDb.getReadiness();
        const snap = await window.barakahDb.getCatalogSnapshot({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        const offer = snap.products.find(p => p.code === '9108');
        const pf = snap.products.find(p => p.code === '9107');
        return { readiness, offer, pf, count: snap.products.length };
      });
      assert.equal(sc1.readiness.sqliteReady, true);
      assert.equal(sc1.readiness.sqliteDriver, 'node:sqlite');
      assert.equal(sc1.offer.purchasePrice, 0, 'Cashier SQLite snapshot must redact purchasePrice');
      assert.equal(sc1.offer.shopStocks['shop-1'], 20);
      assert.equal(sc1.pf.shopStocks['shop-1'], 15);
      await page.getByText('Online · Synced').waitFor({ timeout: 10000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-scenario1-initial-sync-online.png') });
      assert.deepEqual(pageErrors, []);
      console.log('  PASS  Scenario 1: Initial synchronization (SQLite catalog, scoped shop stocks, ECDSA grant)');
    } finally {
      await app.close();
    }
  }

  // Stop PHP & TLS proxy to simulate genuine disconnected period
  await tlsProxy.stop(); tlsProxy = null;
  await phpServer.stop(); phpServer = null;

  // =========================================================================
  // Scenario 2: Offline billing (counted + weighted in atomic SQLite tx)
  // =========================================================================
  let firstBillOpId = '';
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, { NODE_EXTRA_CA_CERTS: caCertPath });
    try {
      await simulateOsNetworkOffline(page, true);
      await loginShop1(page, creds.shop1);

      // Add counted item 9108 (1 Nos @ 50) + weighted item 9107 (0.5 Kg @ 185 = 92.50, TAX-5)
      await addCartLineAndSaveBill(page, [
        { code: '9108', qty: 1 },
        { code: '9107', qty: 0.5 }
      ]);

      const sc2 = await page.evaluate(async () => {
        const rows = await window.barakahDb.listOutbox({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        const snap = await window.barakahDb.getCatalogSnapshot({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        const cut = await window.barakahDb.getBrowserMigrationCutoverStatus();
        return { rows, snap, cut };
      });
      assert.equal(sc2.cut.activeSyncEngine, 'sqlite');
      assert.equal(sc2.rows.length, 1);
      assert.equal(sc2.rows[0].status, 'pending');
      assert.equal(sc2.rows[0].localSeq, 1);
      firstBillOpId = sc2.rows[0].operationId;
      assert.equal(sc2.snap.products.find(p => p.code === '9108').shopStocks['shop-1'], 19);
      assert.equal(sc2.snap.products.find(p => p.code === '9107').shopStocks['shop-1'], 14.5);
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 8000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-scenario2-offline-billing-sqlite.png') });
      assert.deepEqual(pageErrors, []);
      console.log('  PASS  Scenario 2: Offline billing committed counted + weighted lines atomically in SQLite');
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // Scenario 3: Restart while offline
  // =========================================================================
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, { NODE_EXTRA_CA_CERTS: caCertPath });
    try {
      await simulateOsNetworkOffline(page, true);
      await loginShop1(page, creds.shop1);
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 10000 });

      const sc3 = await page.evaluate(async () => {
        const readiness = await window.barakahDb.getReadiness();
        const rows = await window.barakahDb.listOutbox({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        const snap = await window.barakahDb.getCatalogSnapshot({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        const authMode = JSON.parse(sessionStorage.getItem('barakah_api_identity_v1') || '{}').authMode;
        return { readiness, rows, snap, authMode };
      });
      assert.equal(sc3.readiness.previousCleanShutdown, true);
      assert.equal(sc3.authMode, 'offline_grant');
      assert.equal(sc3.rows.length, 1);
      assert.equal(sc3.rows[0].operationId, firstBillOpId);
      assert.equal(sc3.snap.products.find(p => p.code === '9108').shopStocks['shop-1'], 19);
      assert.equal(sc3.snap.products.find(p => p.code === '9107').shopStocks['shop-1'], 14.5);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-scenario3-restart-offline.png') });

      // =====================================================================
      // Scenario 4: Unexpected shutdown (create 2nd offline bill -> taskkill)
      // =====================================================================
      await addCartLineAndSaveBill(page, [{ code: '9108', qty: 1 }]);
      await page.getByText(/Offline \(2 queued\)/).waitFor({ timeout: 8000 });
      assert.deepEqual(pageErrors, []);
      const pid = app.process().pid;
      forceKillProcessTree(pid);
      await new Promise(r => setTimeout(r, 800));
    } finally {
      try { await app.close(); } catch { /* already taskkilled */ }
    }
  }

  // Relaunch after taskkill & verify WAL integrity + 2 pending bills preserved with zero duplicates
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, { NODE_EXTRA_CA_CERTS: caCertPath });
    try {
      await simulateOsNetworkOffline(page, true);
      await loginShop1(page, creds.shop1);
      await page.getByText(/Offline \(2 queued\)/).waitFor({ timeout: 10000 });

      const sc4 = await page.evaluate(async () => {
        const readiness = await window.barakahDb.getReadiness();
        const rows = await window.barakahDb.listOutbox({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        const snap = await window.barakahDb.getCatalogSnapshot({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return { readiness, rows, snap };
      });
      assert.equal(sc4.readiness.previousCleanShutdown, false);
      assert.equal(sc4.rows.length, 2);
      assert.equal(sc4.snap.products.find(p => p.code === '9108').shopStocks['shop-1'], 18);
      assert.equal(sc4.snap.products.find(p => p.code === '9107').shopStocks['shop-1'], 14.5);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-scenario4-unexpected-shutdown-recovery.png') });
      assert.deepEqual(pageErrors, []);
      console.log('  PASS  Scenario 3 & 4: Clean offline restart and abrupt taskkill recovery preserved SQLite WAL integrity');
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // Scenario 5: Reconnect and synchronize (exactly-once receipts in MySQL)
  // =========================================================================
  phpServer = await startPhpServer(phpPort);
  tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key }, savedTlsPort, hookState);
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, { NODE_EXTRA_CA_CERTS: caCertPath });
    try {
      await loginShop1(page, creds.shop1);
      await pollEval(page, async () => {
        const c = await window.barakahDb.getOutboxCounts({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return c.pendingCount === 0 && c.syncingCount === 0 && c.committedCount === 2;
      }, 20000, 'Scenario 5 2 bills committed');
      await page.getByText('Online · Synced').waitFor({ timeout: 10000 });

      const dbSnap = runPhpSeeder('inspect');
      assert.equal(dbSnap.products['qa-offer'].shop_stocks['shop-1'], 18);
      assert.equal(dbSnap.products['qa-price-floor'].shop_stocks['shop-1'], 14.5);
      assert.equal(dbSnap.bills.length, 2);
      assert.equal(dbSnap.sync_operation_receipts.length, 2);
      console.log(`  RECONCILIATION_SC5: bills=${dbSnap.bills.length}, receipts=${dbSnap.sync_operation_receipts.length}, qa-offer[shop-1]=${dbSnap.products['qa-offer'].shop_stocks['shop-1']}, qa-price-floor[shop-1]=${dbSnap.products['qa-price-floor'].shop_stocks['shop-1']}`);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-scenario5-reconnected-synced.png') });

      // =====================================================================
      // Scenario 6: Interrupted synchronization -> Verify Sync (1) -> Reconcile
      // =====================================================================
      await simulateOsNetworkOffline(page, true);
      await addCartLineAndSaveBill(page, [{ code: '9108', qty: 1 }]); // 18 -> 17 locally
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 8000 });

      // Enable post-commit ACK drop fault on TLS proxy and go online
      hookState.dropNextPushAck = true;
      await simulateOsNetworkOffline(page, false);
      await page.waitForFunction(() => navigator.onLine === true, undefined, { timeout: 10000 });
      await pollEval(page, async () => {
        const c = await window.barakahDb.getOutboxCounts({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return c.outcomeUnknownCount === 1;
      }, 15000, 'Scenario 6 outcomeUnknownCount === 1');
      await page.getByText(/Verify Sync \(1\)/).waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06a-scenario6-outcome-unknown.png') });

      // Server ALREADY committed (17) while client recorded outcome_unknown! Now click Verify Sync -> reconcile_operations
      await page.getByText(/Verify Sync \(1\)/).click();
      const recDialog = page.getByRole('dialog', { name: /Rejected Sync Operations/i });
      await recDialog.waitFor({ state: 'visible', timeout: 8000 });
      await recDialog.getByRole('button', { name: /Verify \/ Retry Exact Operation/i }).click();
      await recDialog.getByText(/already saved on server/i).waitFor({ timeout: 10000 });
      await recDialog.getByRole('button', { name: 'Close' }).click();
      await recDialog.waitFor({ state: 'hidden', timeout: 8000 });
      await page.getByText('Online · Synced').waitFor({ timeout: 15000 });

      const dbSnapSc6 = runPhpSeeder('inspect');
      assert.equal(dbSnapSc6.products['qa-offer'].shop_stocks['shop-1'], 17, 'Reconcile must NOT double-deduct');
      assert.equal(dbSnapSc6.bills.length, 3);
      assert.equal(dbSnapSc6.sync_operation_receipts.length, 3);
      console.log(`  RECONCILIATION_SC6: bills=${dbSnapSc6.bills.length}, receipts=${dbSnapSc6.sync_operation_receipts.length}, qa-offer[shop-1]=${dbSnapSc6.products['qa-offer'].shop_stocks['shop-1']}`);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06b-scenario6-reconciled-no-duplicate.png') });
      console.log('  PASS  Scenario 5 & 6: Reconnect sync & interrupted-ACK reconciliation confirmed zero duplicate bills');

      // =====================================================================
      // Scenario 7: Authorization expiry while open -> block new save -> reauth
      // =====================================================================
      await simulateOsNetworkOffline(page, true);
      await addCartLineAndSaveBill(page, [{ code: '9108', qty: 1 }]); // 17 -> 16
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 8000 });

      // Advance clock past offline TTL while keeping session open
      await page.evaluate(() => {
        window.__origDateNow = Date.now;
        const off = 73 * 3600 * 1000;
        Date.now = () => window.__origDateNow() + off;
      });
      // Put an item in cart and attempt save -> must block & show Re-Auth Modal preserving queued SQLite tx
      await page.locator('input[data-nav-order="100"]').fill('9109');
      await page.locator('input[data-nav-order="100"]').press('Enter');
      await page.waitForFunction(() => document.activeElement === document.querySelector('input[data-nav-order="140"]'), undefined, { timeout: 5000 });
      await page.locator('input[data-nav-order="140"]').fill('1');
      await page.locator('input[data-nav-order="140"]').press('Enter');
      await page.locator('.action-btn[title*="Save Bill"]').click();

      const reAuthModal = page.getByRole('dialog', { name: 'Session Re-Authentication Required' });
      await reAuthModal.waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/1 pending transaction\(s\) are safely preserved locally/i).waitFor({ timeout: 5000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '07a-scenario7-auth-expired-locked.png') });

      // Restore clock, restore connectivity, reauth -> syncs once (17 -> 16)
      await page.evaluate(() => {
        if (window.__origDateNow) Date.now = window.__origDateNow;
      });
      await simulateOsNetworkOffline(page, false);
      await page.waitForFunction(() => navigator.onLine === true, undefined, { timeout: 10000 });
      await reAuthModal.getByPlaceholder('Enter password to verify & resume sync').fill(creds.shop1);
      await reAuthModal.getByRole('button', { name: /Verify & Resume Sync/i }).click();
      await reAuthModal.waitFor({ state: 'hidden', timeout: 15000 });
      await page.getByText('Online · Synced').waitFor({ timeout: 15000 });
      const dbSnapSc7 = runPhpSeeder('inspect');
      assert.equal(dbSnapSc7.products['qa-offer'].shop_stocks['shop-1'], 16);
      assert.equal(dbSnapSc7.bills.length, 4);
      console.log(`  RECONCILIATION_SC7: bills=${dbSnapSc7.bills.length}, receipts=${dbSnapSc7.sync_operation_receipts.length}, qa-offer[shop-1]=${dbSnapSc7.products['qa-offer'].shop_stocks['shop-1']}`);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '07b-scenario7-reauth-recovered.png') });
      console.log('  PASS  Scenario 7: Expired authorization blocked new bills while preserving & recovering SQLite outbox');

      // Clear residual cart line from expiry test before Scenario 8
      await page.keyboard.press('Control+n');
      const newBillDlg = page.locator('[data-bb-top-modal="pos-dialog"]');
      if (await newBillDlg.isVisible({ timeout: 2000 }).catch(() => false)) {
        await page.keyboard.press('Enter');
        await newBillDlg.waitFor({ state: 'hidden', timeout: 5000 });
      }

      // =====================================================================
      // Scenario 8: Controlled server inventory conflict -> Rejected (1) dialog
      // =====================================================================
      await simulateOsNetworkOffline(page, true);
      // Admin on server reduces qa-offer in shop-1 from 16 -> 1 while POS is offline
      const adminLogin = await httpsJsonRequest(`${tlsProxy.origin}/api/auth.php?action=login`, {
        ca: cert,
        method: 'POST',
        body: { username: 'QAADMIN', password: creds.admin, loginMode: 'admin' }
      });
      assert.equal(adminLogin.status, 200);
      const adjRes = await httpsJsonRequest(`${tlsProxy.origin}/api/delta.php?action=stock_adjust`, {
        ca: cert,
        method: 'POST',
        headers: { Authorization: `Bearer ${adminLogin.json.token}` },
        body: { productId: 'qa-offer', shopStocks: { 'shop-1': 1 }, reason: 'QA conflict setup' }
      });
      assert.equal(adjRes.status, 200);
      const afterAdjInspect = runPhpSeeder('inspect');
      assert.equal(afterAdjInspect.products['qa-offer'].shop_stocks['shop-1'], 1, 'Server stock_adjust must reduce shop-1 stock to 1');

      // Offline cashier still has stale local qty 16 and sells 5 units -> committed in local SQLite
      await addCartLineAndSaveBill(page, [{ code: '9108', qty: 5 }]);
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 8000 });

      // Reconnect -> push_operations rejects with 409 CONFLICT, preserves in SQLite & opens Rejected dialog cleanly
      await simulateOsNetworkOffline(page, false);
      await page.waitForFunction(() => navigator.onLine === true, undefined, { timeout: 10000 });
      await pollEval(page, async () => {
        const c = await window.barakahDb.getOutboxCounts({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return c.rejectedCount === 1;
      }, 15000, 'Scenario 8 rejectedCount === 1');
      await page.getByText(/Rejected \(1\)/).waitFor({ timeout: 12000 });
      await page.getByText(/Rejected \(1\)/).click();
      const rejDialog = page.getByRole('dialog', { name: /Rejected Sync Operations/i });
      await rejDialog.waitFor({ state: 'visible', timeout: 8000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '08-scenario8-conflict-rejected-preserved.png') });
      await rejDialog.getByRole('button', { name: 'Close' }).click();

      const dbSnapSc8 = runPhpSeeder('inspect');
      assert.equal(dbSnapSc8.products['qa-offer'].shop_stocks['shop-1'], 1, 'Rejected sale must not mutate server stock');
      console.log(`  RECONCILIATION_SC8: bills=${dbSnapSc8.bills.length}, receipts=${dbSnapSc8.sync_operation_receipts.length}, qa-offer[shop-1]=${dbSnapSc8.products['qa-offer'].shop_stocks['shop-1']}`);
      assert.deepEqual(pageErrors, []);
      console.log('  PASS  Scenario 8: Server inventory conflict rejected safely and surfaced in RejectedSyncDialog');
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // Scenario 9: Multiple pending transactions (3 bills across offline restart)
  // =========================================================================
  const udSc9 = path.join(tempRoot, 'ud-sc9');
  writeBackendConfigFile(udSc9, { apiTarget: tlsProxy.origin });
  {
    const { app, page, pageErrors } = await launchPackagedApp(udSc9, {
      NODE_EXTRA_CA_CERTS: caCertPath
    });
    try {
      await loginShop1(page, creds.shop1);
      await page.getByText('Online · Synced').waitFor({ timeout: 15000 });
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('barakah_offline_creds_v1');
        return Boolean(raw && JSON.parse(raw).QASHOP1?.serverGrantSig);
      }, undefined, { timeout: 20000 });

      await simulateOsNetworkOffline(page, true);
      await addCartLineAndSaveBill(page, [{ code: '9109', qty: 1 }]);
      await addCartLineAndSaveBill(page, [{ code: '9107', qty: 0.25 }]);
      await addCartLineAndSaveBill(page, [{ code: '9109', qty: 2 }]);
      await page.getByText(/Offline \(3 queued\)/).waitFor({ timeout: 8000 });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }

  // Close server briefly so restart occurs offline, then restart and go online
  await tlsProxy.stop(); tlsProxy = null;
  await phpServer.stop(); phpServer = null;
  {
    const { app, page, pageErrors } = await launchPackagedApp(udSc9, { NODE_EXTRA_CA_CERTS: caCertPath });
    try {
      await simulateOsNetworkOffline(page, true);
      await loginShop1(page, creds.shop1);
      await page.getByText(/Offline \(3 queued\)/).waitFor({ timeout: 10000 });

      const preSync = await page.evaluate(async () => {
        const rows = await window.barakahDb.listOutbox({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return rows.map(r => r.localSeq);
      });
      assert.deepEqual(preSync, [1, 2, 3], 'localSeq must preserve exact creation order across restart');

      phpServer = await startPhpServer(phpPort);
      tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key }, savedTlsPort, hookState);
      await simulateOsNetworkOffline(page, false);
      await page.waitForFunction(() => navigator.onLine === true, undefined, { timeout: 10000 });

      // Offline restart holds offline_grant without server Bearer token -> reauthenticate on reconnect to resume sync
      const sc9ReAuth = page.getByRole('dialog', { name: 'Session Re-Authentication Required' });
      await sc9ReAuth.waitFor({ state: 'visible', timeout: 10000 });
      await sc9ReAuth.getByPlaceholder('Enter password to verify & resume sync').fill(creds.shop1);
      await sc9ReAuth.getByRole('button', { name: /Verify & Resume Sync/i }).click();
      await sc9ReAuth.waitFor({ state: 'hidden', timeout: 15000 });

      await pollEval(page, async () => {
        const c = await window.barakahDb.getOutboxCounts({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return c.pendingCount === 0 && c.committedCount === 3;
      }, 25000, 'Scenario 9 3 multi-bill outbox committed');
      await page.getByText('Online · Synced').waitFor({ timeout: 10000 });

      const finalDb = runPhpSeeder('inspect');
      assert.equal(finalDb.products['qa-manjal-kombu'].shop_stocks['shop-1'], 15); // 18 - 1 - 2
      assert.equal(finalDb.products['qa-price-floor'].shop_stocks['shop-1'], 14.25); // 14.5 - 0.25
      assert.equal(finalDb.bills.length, 7); // 4 prior + 3 new, zero duplicates
      assert.equal(finalDb.sync_operation_receipts.length, 7);
      console.log(`  RECONCILIATION_SC9: bills=${finalDb.bills.length}, receipts=${finalDb.sync_operation_receipts.length}, qa-manjal-kombu[shop-1]=${finalDb.products['qa-manjal-kombu'].shop_stocks['shop-1']}, qa-price-floor[shop-1]=${finalDb.products['qa-price-floor'].shop_stocks['shop-1']}`);

      const finalCp = await page.evaluate(async () => {
        return await window.barakahDb.getSyncCheckpoints({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
      });
      assert.ok(finalCp.length >= 1 && finalCp[0].lastLocalSeq >= 3);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '09-scenario9-multi-tx-synced.png') });
      assert.deepEqual(pageErrors, []);
      console.log('  PASS  Scenario 9: 3 multi-bill offline sequence synced cleanly in order across restart');
    } finally {
      await app.close();
    }
  }
} finally {
  if (tlsProxy) await tlsProxy.stop().catch(() => {});
  if (phpServer) await phpServer.stop().catch(() => {});
  if (dbHandle) await dbHandle.stop().catch(() => {});
  if (fs.existsSync(API_CONFIG_PATH)) fs.unlinkSync(API_CONFIG_PATH);
  if (fs.existsSync(QA_PHP_CREDS_PATH)) fs.unlinkSync(QA_PHP_CREDS_PATH);
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
  } catch {
    // Ignore transient Windows handle teardown delay
  }
}

console.log('\nSection C Combined Phase 5 + Phase 6 Packaged Desktop Verification PASSED (9/9 scenarios).');
