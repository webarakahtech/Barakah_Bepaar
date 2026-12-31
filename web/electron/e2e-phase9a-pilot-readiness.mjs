import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webRoot, '..');
const ELECTRON_BIN = (() => {
  if (process.env.ELECTRON_BIN && fs.existsSync(process.env.ELECTRON_BIN)) {
    return path.resolve(process.env.ELECTRON_BIN);
  }
  try {
    return require('electron');
  } catch {
    return null;
  }
})();

const PKG_DESKTOP = JSON.parse(fs.readFileSync(path.join(webRoot, 'package.desktop.json'), 'utf8'));
const PORTABLE_EXE = process.env.BARAKAH_PORTABLE_EXE
  ? path.resolve(process.env.BARAKAH_PORTABLE_EXE)
  : path.join(webRoot, 'release', `Barakah-Bepaar-${PKG_DESKTOP.version}-Portable-x64.exe`);
const UNPACKED_EXE = process.env.BARAKAH_ELECTRON_EXE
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
  : path.join(os.tmpdir(), 'barakah-phase9a-screenshots');

if (process.platform !== 'win32') {
  throw new Error('e2e-phase9a-pilot-readiness.mjs must run on Windows.');
}
if (!fs.existsSync(PORTABLE_EXE)) {
  throw new Error(`Portable Windows executable not found at: ${PORTABLE_EXE}`);
}
if (!fs.existsSync(UNPACKED_EXE)) {
  throw new Error(`Packaged Windows executable not found at: ${UNPACKED_EXE}`);
}

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function buildStrippedNoNodeEnv(extra = {}) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return {
    SystemRoot: sysRoot,
    WINDIR: sysRoot,
    COMSPEC: process.env.COMSPEC || path.join(sysRoot, 'System32', 'cmd.exe'),
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    USERPROFILE: process.env.USERPROFILE || os.homedir(),
    HOMEDRIVE: process.env.HOMEDRIVE || 'C:',
    HOMEPATH: process.env.HOMEPATH || '\\',
    APPDATA: process.env.APPDATA || '',
    LOCALAPPDATA: process.env.LOCALAPPDATA || '',
    PROGRAMDATA: process.env.PROGRAMDATA || 'C:\\ProgramData',
    PATH: `${path.join(sysRoot, 'System32')};${sysRoot}`,
    ...extra
  };
}

function resolvePhpRuntime() {
  let executable = PHP_BIN;
  try {
    const out = execFileSync('where.exe', [PHP_BIN], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first) executable = first;
  } catch {
    // keep default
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
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // ignore
  }
}

async function waitForPortFree(port, host = '127.0.0.1', timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = await new Promise((resolve) => {
      const sock = net.createConnection({ port, host });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => { sock.destroy(); resolve(false); });
    });
    if (!busy) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Port ${host}:${port} did not become free within ${timeoutMs}ms`);
}

async function startEphemeralMysql(tempRoot) {
  const dbPort = await getFreePort();
  const dataDir = path.join(tempRoot, 'mysql8-data');
  fs.mkdirSync(dataDir, { recursive: true });
  execFileSync(MYSQLD_BIN, ['--no-defaults', '--initialize-insecure', `--datadir=${dataDir}`], { stdio: 'pipe' });

  const child = spawn(
    MYSQLD_BIN,
    ['--no-defaults', `--datadir=${dataDir}`, `--port=${dbPort}`, '--bind-address=127.0.0.1', '--mysqlx=0', '--console'],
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
    throw new Error('Isolated MySQL 8.0 failed to start.');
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

async function waitForJson(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for JSON at ${url}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function startPhpServer(port) {
  const child = spawn(
    phpRuntime.executable,
    [...phpRuntime.iniFlags, '-S', `127.0.0.1:${port}`, '-t', repoRoot, PHP_ROUTER],
    {
      cwd: repoRoot,
      env: cleanEnv({
        ...phpRuntime.envExtra,
        PHP_CLI_SERVER_WORKERS: '4'
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  const health = await waitForJson(`http://127.0.0.1:${port}/api/health.php`, 15000);
  assert.equal(health.dbConnected, true);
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

async function startHttpsReverseProxy(phpPort, { cert, key }) {
  const server = https.createServer({ cert, key }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const headers = { ...req.headers, host: `127.0.0.1:${phpPort}` };
      delete headers.connection;
      if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length);
      const upReq = http.request(
        { hostname: '127.0.0.1', port: phpPort, method: req.method, path: req.url, headers },
        upRes => {
          const upChunks = [];
          upRes.on('data', c => upChunks.push(c));
          upRes.on('end', () => {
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
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      if (bodyBuf.length > 0) upReq.write(bodyBuf);
      upReq.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    port: addr.port,
    origin: `https://127.0.0.1:${addr.port}`,
    stop: () => new Promise(resolve => server.close(resolve))
  };
}

async function loginShop1(page, password) {
  const engBtn = page.getByRole('button', { name: 'English' });
  if (await engBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await engBtn.click();
  }
  await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
  await page.getByPlaceholder('SHOP1').fill('QASHOP1');
  await page.getByPlaceholder('••••••••').fill(password);
  await page.getByRole('button', { name: /Start Shop Counter/i }).click();
}

console.log('Running Phase 9A Client Pilot Readiness Runtime Verification...');
console.log(`Portable Exe : ${PORTABLE_EXE}`);
console.log(`Packaged Exe : ${UNPACKED_EXE}`);
console.log(`PHP Binary   : ${phpRuntime.executable}`);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-phase9a-e2e-'));
const caCertPath = path.join(tempRoot, 'qa-ca.pem');
const { cert, key } = generateSelfSignedCert('127.0.0.1');
fs.writeFileSync(caCertPath, cert, 'utf8');

const hadApiConfigBefore = fs.existsSync(API_CONFIG_PATH);
const hadCredsBefore = fs.existsSync(QA_PHP_CREDS_PATH);

let mysqlHandle = null;
let phpServer = null;
let tlsProxy = null;

try {
  if (hadApiConfigBefore) {
    throw new Error(`Refusing to touch existing ${API_CONFIG_PATH}`);
  }

  mysqlHandle = await startEphemeralMysql(tempRoot);
  writeQaConfig(mysqlHandle);
  const schemaRes = runPhpSeeder('schema');
  assert.equal(schemaRes.ok, true);
  const seedRes = runPhpSeeder('seed');
  assert.equal(seedRes.ok, true);
  const creds = JSON.parse(fs.readFileSync(seedRes.credsPath, 'utf8'));
  const phpPort = await getFreePort();
  phpServer = await startPhpServer(phpPort);
  tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key });
  console.log(`MySQL Ver    : ${mysqlHandle.version}`);

  // =========================================================================
  // 1. Verify actual Portable Executable launch without Node/npm + SQLite WAL
  // =========================================================================
  const portableUserData = path.join(tempRoot, 'portable-ud');
  const portableProc = spawn(PORTABLE_EXE, ['--no-sandbox'], {
    env: buildStrippedNoNodeEnv({
      BARAKAH_USER_DATA_DIR: portableUserData,
      BARAKAH_API_TARGET: tlsProxy.origin,
      NODE_EXTRA_CA_CERTS: caCertPath,
      BARAKAH_HEADLESS_TEST: '1'
    }),
    stdio: 'ignore'
  });
  try {
    const health = await waitForJson('http://127.0.0.1:41731/__barakah_health', 45000);
    assert.equal(health.ok, true);
    assert.equal(health.version, PKG_DESKTOP.version);
    assert.equal(health.backendConfigured, true);
    assert.equal(health.backendOrigin, tlsProxy.origin);

    const apiHealth = await waitForJson('http://127.0.0.1:41731/api/health.php', 15000);
    assert.equal(apiHealth.dbConnected, true);
    assert.ok(
      fs.existsSync(path.join(portableUserData, 'barakah-data', 'database', 'barakah.sqlite')),
      'Portable EXE must initialize barakah.sqlite in userData'
    );
    console.log(`  PASS  1/3: Portable executable (${PKG_DESKTOP.version}) launched cleanly without Node/npm and connected to PHP+MySQL over TLS`);
  } finally {
    forceKillProcessTree(portableProc.pid);
    await waitForPortFree(41731);
  }

  // =========================================================================
  // 2. Packaged EXE: BCODE disabled by default & Settings/Hardware audit
  // =========================================================================
  const pkgUd = path.join(tempRoot, 'packaged-ud');
  fs.mkdirSync(path.join(pkgUd, 'barakah-data', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgUd, 'barakah-data', 'config', 'backend.json'),
    JSON.stringify({ apiTarget: tlsProxy.origin }, null, 2),
    'utf8'
  );
  {
    const app = await electron.launch({
      executablePath: UNPACKED_EXE,
      args: ['--no-sandbox'],
      env: buildStrippedNoNodeEnv({
        BARAKAH_USER_DATA_DIR: pkgUd,
        NODE_EXTRA_CA_CERTS: caCertPath,
        BARAKAH_HEADLESS_TEST: '1',
        // Prove production lockout even with sim env vars set
        BARAKAH_HARDWARE_SIMULATION: '1',
        BARAKAH_ALLOW_HW_SIM: '1'
      })
    });
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    page.on('dialog', async d => { try { await d.accept(); } catch {} });
    try {
      await loginShop1(page, creds.shop1);
      await page.getByText('Online · Synced').waitFor({ timeout: 15000 });

      // Assert BCODE checkbox is UNCHECKED by default on fresh userData
      const bcodeState = await page.evaluate(() => {
        const pref = localStorage.getItem('barakah_pos_bcode_enabled_v1');
        const label = Array.from(document.querySelectorAll('label')).find(l => (l.textContent || '').trim() === 'BCODE');
        const checkbox = label ? label.querySelector('input[type="checkbox"]') : null;
        return {
          pref,
          checkboxFound: Boolean(checkbox),
          checked: checkbox ? checkbox.checked : null,
          yellowBarcodeVisible: Boolean(document.querySelector('input.win-input-barcode-yellow')),
          itemCodeVisible: Boolean(document.querySelector('input[data-nav-order="100"]'))
        };
      });
      assert.ok(
        bcodeState.pref === null || bcodeState.pref === 'false',
        `Fresh BCODE localStorage preference must default to disabled, got ${bcodeState.pref}`
      );
      assert.equal(bcodeState.checkboxFound, true, 'BCODE toolbar checkbox must be rendered');
      assert.equal(bcodeState.checked, false, 'BCODE must be disabled (unchecked) by default');
      assert.equal(bcodeState.yellowBarcodeVisible, false, 'Yellow Barcode box must stay hidden when BCODE is off');
      assert.equal(bcodeState.itemCodeVisible, true, 'Item Code box must remain visible by default');
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-phase9a-bcode-disabled-default.png') });

      // Open Settings & inspect hardware status + production sim lockout
      await page.locator('[title="Settings & Hardware Configuration"]').click();
      await page.getByRole('dialog', { name: /Settings and System Configuration/i }).waitFor({ state: 'visible', timeout: 8000 });
      const hwDiag = await page.evaluate(async () => {
        const sim = await window.barakahHardware.getSimulation();
        const printers = await window.barakahHardware.listPrinters();
        return { sim, printerNames: printers.map(p => p.name) };
      });
      assert.equal(hwDiag.sim.lockedOutInProduction, true);
      assert.equal(hwDiag.sim.enabled, false);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-phase9a-settings-hardware.png') });
      await page.getByRole('button', { name: 'Cancel' }).click();
      console.log(`  PASS  2/3: Packaged EXE confirmed BCODE disabled by default and listed ${hwDiag.printerNames.length} host printer(s) with production simulation locked`);
    } finally {
      await app.close();
      await waitForPortFree(41731);
    }
  }

  // =========================================================================
  // 3. Live Electron Multi-Process Restart: Cash Drawer Duplicate Protection
  // =========================================================================
  const restartUd = path.join(tempRoot, 'drawer-restart-ud');
  fs.mkdirSync(path.join(restartUd, 'barakah-data', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(restartUd, 'barakah-data', 'config', 'backend.json'),
    JSON.stringify({ apiTarget: tlsProxy.origin }, null, 2),
    'utf8'
  );
  const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1', deviceId: 'P9A-TERM' };
  const billSpec = {
    id: 'bill-p9a-restart-1',
    billNo: 'P9A-SI-1',
    shopId: 'shop-1',
    paymentMode: 'CASH',
    paidAmount: 200,
    items: [
      {
        productId: 'qa-offer',
        code: '9108',
        name: 'QA-OFFER',
        unit: 'Nos',
        qty: 1,
        rate: 200,
        total: 200
      }
    ]
  };

  let committedOpId = '';
  // Process #1: commit SQLite CASH bill & trigger cash drawer once
  {
    const app1 = await electron.launch({
      executablePath: ELECTRON_BIN,
      args: [path.join(webRoot, 'electron', 'main.cjs'), '--no-sandbox'],
      env: cleanEnv({
        BARAKAH_USER_DATA_DIR: restartUd,
        NODE_EXTRA_CA_CERTS: caCertPath,
        BARAKAH_HEADLESS_TEST: '1',
        BARAKAH_HARDWARE_SIMULATION: '1'
      })
    });
    const page1 = await app1.firstWindow();
    await page1.waitForLoadState('domcontentloaded');
    try {
      await page1.evaluate(async () => {
        await window.barakahDb.upsertCatalogSnapshot({
          storeRevision: 1,
          products: [
            {
              id: 'qa-offer',
              code: '9108',
              name: 'QA-OFFER',
              unit: 'Nos',
              mrp: 220,
              rate: 200,
              wholesaleRate: 190,
              branchRate: 195,
              centralStock: 100,
              shopStocks: { 'shop-1': 20 }
            }
          ],
          customers: [{ code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 }]
        });
      });
      const rec = await page1.evaluate(async ({ s, b }) => {
        return await window.barakahDb.recordLocalBill(s, b);
      }, { s: scope, b: billSpec });
      assert.equal(rec.ok, true);
      committedOpId = rec.operationId;

      const kick1 = await page1.evaluate(async ({ b, opId }) => {
        return await window.barakahHardware.openCashDrawer({
          printerName: 'Barakah-Thermal-80mm-Sim',
          authorized: true,
          triggerType: 'COMMITTED_INVOICE',
          billId: b.id,
          billNo: b.billNo,
          operationId: opId,
          paymentMode: 'CASH',
          cashAmount: 200
        });
      }, { b: billSpec, opId: committedOpId });
      assert.equal(kick1.ok, true);
      assert.equal(kick1.commandHex, '1b700019fa');
    } finally {
      await app1.close();
      await waitForPortFree(41731);
    }
  }

  // Process #2 (fresh Electron main process after restart): replay MUST return CASH_DRAWER_DUPLICATE_BLOCKED
  {
    const app2 = await electron.launch({
      executablePath: ELECTRON_BIN,
      args: [path.join(webRoot, 'electron', 'main.cjs'), '--no-sandbox'],
      env: cleanEnv({
        BARAKAH_USER_DATA_DIR: restartUd,
        NODE_EXTRA_CA_CERTS: caCertPath,
        BARAKAH_HEADLESS_TEST: '1',
        BARAKAH_HARDWARE_SIMULATION: '1'
      })
    });
    const page2 = await app2.firstWindow();
    await page2.waitForLoadState('domcontentloaded');
    try {
      const kickAfterRestartByBillId = await page2.evaluate(async ({ b }) => {
        return await window.barakahHardware.openCashDrawer({
          printerName: 'Barakah-Thermal-80mm-Sim',
          authorized: true,
          triggerType: 'COMMITTED_INVOICE',
          billId: b.id,
          paymentMode: 'CASH',
          cashAmount: 200
        });
      }, { b: billSpec });
      assert.equal(kickAfterRestartByBillId.ok, false);
      assert.equal(kickAfterRestartByBillId.code, 'CASH_DRAWER_DUPLICATE_BLOCKED');

      const kickAfterRestartByOpId = await page2.evaluate(async ({ opId }) => {
        return await window.barakahHardware.openCashDrawer({
          printerName: 'Barakah-Thermal-80mm-Sim',
          authorized: true,
          triggerType: 'COMMITTED_INVOICE',
          operationId: opId,
          paymentMode: 'CASH',
          cashAmount: 200
        });
      }, { opId: committedOpId });
      assert.equal(kickAfterRestartByOpId.ok, false);
      assert.equal(kickAfterRestartByOpId.code, 'CASH_DRAWER_DUPLICATE_BLOCKED');
      console.log('  PASS  3/3: Multi-process Electron restart blocked duplicate cash drawer triggers across billId and operationId');
    } finally {
      await app2.close();
      await waitForPortFree(41731);
    }
  }

  console.log('\nPhase 9A Client Pilot Readiness Runtime Verification PASSED (3/3 gates).');
} finally {
  if (tlsProxy) await tlsProxy.stop().catch(() => {});
  if (phpServer) await phpServer.stop().catch(() => {});
  if (mysqlHandle) await mysqlHandle.stop().catch(() => {});
  if (!hadApiConfigBefore && fs.existsSync(API_CONFIG_PATH)) fs.unlinkSync(API_CONFIG_PATH);
  if (!hadCredsBefore && fs.existsSync(QA_PHP_CREDS_PATH)) fs.unlinkSync(QA_PHP_CREDS_PATH);
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
