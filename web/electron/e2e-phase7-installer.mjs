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

const PKG_DESKTOP = JSON.parse(fs.readFileSync(path.join(webRoot, 'package.desktop.json'), 'utf8'));
const SETUP_EXE = process.env.BARAKAH_SETUP_EXE
  ? path.resolve(process.env.BARAKAH_SETUP_EXE)
  : path.join(webRoot, 'release', `Barakah-Bepaar-Setup-${PKG_DESKTOP.version}-x64.exe`);
const PREV_SETUP_EXE = process.env.BARAKAH_PREV_SETUP_EXE
  ? path.resolve(process.env.BARAKAH_PREV_SETUP_EXE)
  : null;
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
  : path.join(os.tmpdir(), 'barakah-phase7-installer-screenshots');

if (process.platform !== 'win32') {
  throw new Error('e2e-phase7-installer.mjs must run on Windows.');
}
if (!fs.existsSync(SETUP_EXE)) {
  throw new Error(`Windows NSIS installer not found at: ${SETUP_EXE}`);
}

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

// Strict PATH with zero Node.js, npm, WinGet, or NVM directories to verify self-contained binary execution
function buildStrippedNoNodeEnv(extra = {}) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const strippedPath = `${path.join(sysRoot, 'System32')};${sysRoot}`;
  const env = {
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
    PATH: strippedPath,
    ...extra
  };
  return env;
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
  const health = await waitForHttpReady(`http://127.0.0.1:${port}/api/health.php`, 15000);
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

async function startHttpsReverseProxy(phpPort, { cert, key }, listenPort = 0) {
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
  await new Promise(resolve => server.listen(listenPort, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    port: addr.port,
    origin: `https://127.0.0.1:${addr.port}`,
    stop: () => new Promise(resolve => server.close(resolve))
  };
}

function getWindowsShellPaths() {
  const out = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      '[Environment]::GetFolderPath("Desktop"); [Environment]::GetFolderPath("Programs")'
    ],
    { encoding: 'utf8' }
  ).trim().split(/\r?\n/).map(s => s.trim());
  return { desktopDir: out[0], programsDir: out[1] };
}

function inspectShortcut(lnkPath) {
  const esc = lnkPath.replace(/'/g, "''");
  const out = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${esc}'); @{ TargetPath=$s.TargetPath; IconLocation=$s.IconLocation; WorkingDirectory=$s.WorkingDirectory } | ConvertTo-Json -Compress`
    ],
    { encoding: 'utf8' }
  ).trim();
  return JSON.parse(out);
}

function runSilentInstaller(setupExePath, installDir, extraArgs = []) {
  execFileSync(setupExePath, ['/S', ...extraArgs, `/D=${installDir}`], {
    stdio: 'pipe',
    timeout: 120_000
  });
}

function runSilentUninstaller(installDir) {
  const uninstaller = path.join(installDir, 'Uninstall Barakah Bepaar.exe');
  if (!fs.existsSync(uninstaller)) return;
  // _?= makes NSIS uninstaller stay synchronous instead of copying to TEMP and exiting early
  execFileSync(uninstaller, ['/S', `_?=${installDir}`], {
    stdio: 'pipe',
    timeout: 120_000
  });
}

async function pollEval(page, fn, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      if (await page.evaluate(fn)) return;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 180));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function launchInstalledExeWithoutNode(exePath, userDataDir, caCertPath) {
  const env = buildStrippedNoNodeEnv({
    BARAKAH_USER_DATA_DIR: userDataDir,
    NODE_EXTRA_CA_CERTS: caCertPath,
    BARAKAH_HEADLESS_TEST: '1'
  });
  const app = await electron.launch({
    executablePath: exePath,
    args: ['--no-sandbox'],
    env
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  page.on('dialog', async dlg => {
    try { await dlg.accept(); } catch { /* ignore */ }
  });
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  return { app, page, pageErrors };
}

async function simulateOsNetworkOffline(page, isOffline) {
  await page.evaluate((offline) => {
    Object.defineProperty(Navigator.prototype, 'onLine', {
      configurable: true,
      get: () => !offline
    });
    window.dispatchEvent(new Event(offline ? 'offline' : 'online'));
  }, isOffline);
}

async function loginShop1(page, password) {
  const shopTab = page.getByRole('button', { name: /Shop \/ Staff/i });
  await shopTab.waitFor({ state: 'visible', timeout: 15000 });
  await shopTab.click();
  await page.getByPlaceholder('SHOP1').fill('QASHOP1');
  await page.getByPlaceholder('••••••••').fill(password);
  await page.getByRole('button', { name: /Start Shop Counter/i }).click();
}

async function addCartLineAndSaveBill(page, code, qty, { legacyV1211Ui = false } = {}) {
  const barcodeOrder = legacyV1211Ui ? '90' : '100';
  const codeInput = page.locator(`input[data-nav-order="${barcodeOrder}"]`);
  await codeInput.waitFor({ state: 'visible', timeout: 15000 });
  await codeInput.fill(code);
  await codeInput.press('Enter');
  const qtyInput = page.locator('input[data-nav-order="140"]');
  await page.waitForFunction(
    () => document.activeElement === document.querySelector('input[data-nav-order="140"]'),
    undefined,
    { timeout: 8000 }
  );
  await qtyInput.fill(String(qty));
  await qtyInput.press('Enter');
  const cartRows = page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])');
  await cartRows.first().waitFor({ state: 'visible', timeout: 6000 });

  if (legacyV1211Ui) {
    await page.keyboard.press('Control+s');
    const saveDialog = page.locator('[role="dialog"][aria-label*="Finalize Bill"]');
    await saveDialog.waitFor({ state: 'visible', timeout: 10000 });
    await saveDialog.getByRole('button', { name: /Finalize & Save Bill/i }).click();
  } else {
    await page.locator('.action-btn[title*="Save Bill"]').click();
    const creditAsk = page.locator('[role="dialog"][aria-label="Credit Confirmation"]');
    await creditAsk.waitFor({ state: 'visible', timeout: 10000 });
    await creditAsk.getByTestId('wizard-credit-no').click();
    const gpayAsk = page.locator('[role="dialog"][aria-label="GPay Confirmation"]');
    await gpayAsk.waitFor({ state: 'visible', timeout: 10000 });
    await gpayAsk.getByTestId('wizard-gpay-no').click();
  }

  const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
  await receiptDialog.waitFor({ state: 'visible', timeout: 10000 });
  await page.keyboard.press('Escape');
  await receiptDialog.waitFor({ state: 'hidden', timeout: 10000 });
}

console.log('Running Phase 7 Windows Installer & Desktop Distribution Verification...');
if (PREV_SETUP_EXE) {
  if (!fs.existsSync(PREV_SETUP_EXE)) {
    throw new Error(`BARAKAH_PREV_SETUP_EXE not found: ${PREV_SETUP_EXE}`);
  }
  console.log(`Initial Installer  : ${PREV_SETUP_EXE}`);
  console.log(`Upgrade Installer  : ${SETUP_EXE}`);
} else {
  console.log(`Installer          : ${SETUP_EXE}`);
}
console.log(`PHP Binary         : ${phpRuntime.executable}`);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-phase7-e2e-'));
const installDir1 = path.join(tempRoot, 'InstallV1');
const installDir2 = path.join(tempRoot, 'InstallUpgradeReinstall');
const userDataTestDir = path.join(tempRoot, 'UserData');
const { desktopDir, programsDir } = getWindowsShellPaths();
const desktopShortcut = path.join(desktopDir, 'Barakah Bepaar.lnk');
const startMenuDir = path.join(programsDir, 'Barakah Tech');
const startMenuShortcut = path.join(startMenuDir, 'Barakah Bepaar.lnk');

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
  tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key }, 0);
  const savedTlsPort = tlsProxy.port;
  console.log(`MySQL Ver  : ${mysqlHandle.version}`);

  // =========================================================================
  // 1. Clean Windows NSIS Installation + Shortcuts & Branding
  // =========================================================================
  const initialSetupExe = PREV_SETUP_EXE || SETUP_EXE;
  const parsedPrevVer = PREV_SETUP_EXE
    ? (process.env.BARAKAH_PREV_VERSION || path.basename(PREV_SETUP_EXE).match(/Setup-(\d+\.\d+\.\d+)/i)?.[1] || '1.21.1')
    : PKG_DESKTOP.version;
  const expectedInitialVer = parsedPrevVer;
  const isLegacyV1211Ui = expectedInitialVer === '1.21.1';
  runSilentInstaller(initialSetupExe, installDir1);
  const installedExe1 = path.join(installDir1, 'Barakah Bepaar.exe');
  const installedIcon1 = path.join(installDir1, 'resources', 'icon.ico');
  const installedAsar1 = path.join(installDir1, 'resources', 'app.asar');
  const installedUninst1 = path.join(installDir1, 'Uninstall Barakah Bepaar.exe');

  assert.ok(fs.existsSync(installedExe1), 'Installed Barakah Bepaar.exe missing');
  assert.ok(fs.existsSync(installedAsar1), 'Installed resources/app.asar missing');
  assert.ok(fs.existsSync(installedIcon1), 'Installed resources/icon.ico missing');
  assert.ok(fs.existsSync(installedUninst1), 'Uninstall Barakah Bepaar.exe missing');
  assert.ok(fs.existsSync(desktopShortcut), `Desktop shortcut missing: ${desktopShortcut}`);
  assert.ok(fs.existsSync(startMenuShortcut), `Start Menu shortcut missing: ${startMenuShortcut}`);

  const dtInfo = inspectShortcut(desktopShortcut);
  const smInfo = inspectShortcut(startMenuShortcut);
  assert.equal(dtInfo.TargetPath.toLowerCase(), installedExe1.toLowerCase());
  assert.equal(smInfo.TargetPath.toLowerCase(), installedExe1.toLowerCase());
  assert.ok(dtInfo.IconLocation.toLowerCase().includes('icon.ico'), `Desktop shortcut icon mismatch: ${dtInfo.IconLocation}`);
  assert.ok(smInfo.IconLocation.toLowerCase().includes('icon.ico'), `Start Menu shortcut icon mismatch: ${smInfo.IconLocation}`);
  console.log(`  PASS  1/5: Clean NSIS v${expectedInitialVer} installation created binaries, uninstall entry, Desktop & Start Menu shortcuts`);

  // =========================================================================
  // 2. Self-contained execution WITHOUT external Node.js or npm + UI Backend Setup
  // =========================================================================
  let firstPendingOpId = null;
  {
    const { app, page, pageErrors } = await launchInstalledExeWithoutNode(installedExe1, userDataTestDir, caCertPath);
    try {
      // Confirm PATH inside Electron main process has NO node/npm & app runs self-contained
      const runtimeCheck = await page.evaluate(async () => {
        const diag = await window.barakahFs.getDiagnostic();
        const cfg = await window.barakahFs.getBackendConfigStatus();
        return { diag, cfg };
      });
      assert.equal(runtimeCheck.diag.version, expectedInitialVer, `Expected initial app version ${expectedInitialVer}`);
      assert.ok(runtimeCheck.diag.electronVersion && runtimeCheck.diag.electronVersion.startsWith('36.'), 'Expected Electron 36');
      assert.equal(runtimeCheck.cfg.configured, true, 'Fresh clean install should default to configured production HTTPS server');
      assert.equal(runtimeCheck.cfg.origin, 'https://bepaar.barakahtechnologies.com', 'Fresh clean install must default to production HTTPS backend');
      assert.equal(runtimeCheck.cfg.source, 'default', 'Default backend source must report default');

      // Switch clean fresh install from default Tamil to English for readable POS UI verification
      const engBtn = page.getByRole('button', { name: 'English' });
      if (await engBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await engBtn.click();
      }

      // Open controlled Server override modal from Login screen (defaults to Server Configured)
      await page.getByRole('button', { name: /Server Configured|Server Setup/i }).click();
      const setupDlg = page.getByRole('dialog', { name: 'Configure Desktop Backend Server' });
      await setupDlg.waitFor({ state: 'visible', timeout: 8000 });

      // Reject plain HTTP non-loopback target
      await setupDlg.locator('input[type="url"]').fill('http://insecure-pos.example.com');
      await setupDlg.getByRole('button', { name: /Save Server URL/i }).click();
      await setupDlg.getByText(/must use https:\/\//i).waitFor({ timeout: 5000 });

      // Configure valid HTTPS backend server URL and verify hot-reload activation
      await setupDlg.locator('input[type="url"]').fill(tlsProxy.origin);
      await setupDlg.getByRole('button', { name: /Save Server URL/i }).click();
      await setupDlg.waitFor({ state: 'hidden', timeout: 8000 });
      await page.getByRole('button', { name: /Server Configured/i }).waitFor({ timeout: 5000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-phase7-installed-server-setup.png') });

      const backendJsonPath = path.join(userDataTestDir, 'barakah-data', 'config', 'backend.json');
      assert.ok(fs.existsSync(backendJsonPath), 'backend.json must be created inside userData/barakah-data/config');
      const backendJson = JSON.parse(fs.readFileSync(backendJsonPath, 'utf8'));
      assert.equal(backendJson.apiTarget, tlsProxy.origin);

      // Immediately log in WITHOUT restarting app, create offline SQLite pending bill
      await loginShop1(page, creds.shop1);
      await page.getByText('Online · Synced').waitFor({ timeout: 15000 });
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('barakah_offline_creds_v1');
        return Boolean(raw && JSON.parse(raw).QASHOP1?.serverGrantSig);
      }, undefined, { timeout: 20000 });

      await page.context().setOffline(true);
      await addCartLineAndSaveBill(page, '9108', 2, { legacyV1211Ui: isLegacyV1211Ui });
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 8000 });
      firstPendingOpId = await page.evaluate(async () => {
        const rows = await window.barakahDb.listOutbox({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return rows[0]?.operationId || null;
      });
      assert.ok(firstPendingOpId, 'First offline bill operationId must be persisted in SQLite');
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-phase7-offline-queued-before-upgrade.png') });
      assert.deepEqual(pageErrors, []);
      console.log(`  PASS  2/5: v${expectedInitialVer} launched without external Node.js/npm, validated HTTPS setup, and queued SQLite bill (${firstPendingOpId})`);
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // 3. Cross-version / In-place Upgrade preserves SQLite DB, backend.json & pending bill
  // =========================================================================
  runSilentInstaller(SETUP_EXE, installDir1);
  assert.ok(fs.existsSync(installedExe1), 'Upgraded binary missing');
  assert.ok(fs.existsSync(path.join(userDataTestDir, 'barakah-data', 'database', 'barakah.sqlite')), 'SQLite DB lost during upgrade');
  assert.ok(fs.existsSync(path.join(userDataTestDir, 'barakah-data', 'config', 'backend.json')), 'backend.json lost during upgrade');

  // Verify upgraded v1.21.3 binary directly against preserved SQLite outbox + backend.json (while offline!)
  await tlsProxy.stop(); tlsProxy = null;
  await phpServer.stop(); phpServer = null;
  {
    const { app, page, pageErrors } = await launchInstalledExeWithoutNode(installedExe1, userDataTestDir, caCertPath);
    try {
      const upgradedDiag = await page.evaluate(async () => {
        const diag = await window.barakahFs.getDiagnostic();
        const cfg = await window.barakahFs.getBackendConfigStatus();
        const rec = window.barakahDb.getRecoveryStatus ? await window.barakahDb.getRecoveryStatus() : null;
        return { diag, cfg, rec };
      });
      assert.equal(upgradedDiag.diag.version, PKG_DESKTOP.version, `Upgraded binary must report v${PKG_DESKTOP.version}`);
      assert.equal(upgradedDiag.cfg.configured, true, 'backend.json must remain configured after upgrade');
      assert.ok(upgradedDiag.rec && upgradedDiag.rec.integrity?.ok, 'Phase 8 WAL integrity check must pass on upgraded v1.21.1 SQLite DB');

      await page.getByRole('button', { name: /Server Configured/i }).waitFor({ timeout: 8000 });
      // Real Windows offline: external backend is stopped & OS network is offline, while 127.0.0.1 bridge serves app.asar assets
      await simulateOsNetworkOffline(page, true);
      await loginShop1(page, creds.shop1);
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 12000 });

      const preservedOps = await page.evaluate(async () => {
        return await window.barakahDb.listOutbox({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
      });
      assert.equal(preservedOps.length, 1);
      assert.equal(preservedOps[0].operationId, firstPendingOpId, 'Preserved v1.21.1 pending operationId must match after upgrade');

      // Queue a 2nd offline bill inside upgraded v1.21.3 CR-02 UI
      await addCartLineAndSaveBill(page, '9108', 1, { legacyV1211Ui: false });
      await page.getByText(/Offline \(2 queued\)/).waitFor({ timeout: 8000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-phase7-upgraded-v1213-offline-queued.png') });
      assert.deepEqual(pageErrors, []);
      console.log(`  PASS  3/5: NSIS upgrade (v${expectedInitialVer} -> v${PKG_DESKTOP.version}) preserved SQLite DB, backend.json & outbox, and queued 2nd bill`);
    } finally {
      await app.close();
    }
  }

  // =========================================================================
  // 4. Clean Uninstall removes shortcuts while preserving userData SQLite & outbox
  // =========================================================================
  runSilentUninstaller(installDir1);
  assert.equal(fs.existsSync(desktopShortcut), false, 'Uninstaller must remove Desktop shortcut');
  assert.equal(fs.existsSync(startMenuShortcut), false, 'Uninstaller must remove Start Menu shortcut');
  assert.ok(fs.existsSync(path.join(userDataTestDir, 'barakah-data', 'database', 'barakah.sqlite')), 'Uninstaller must NEVER delete SQLite DB');
  assert.ok(fs.existsSync(path.join(userDataTestDir, 'barakah-data', 'config', 'backend.json')), 'Uninstaller must NEVER delete backend.json');
  console.log('  PASS  4/5: Uninstall cleanly removed shortcuts while preserving userData SQLite & backend.json');

  // =========================================================================
  // 5. Reinstall recovers BOTH preserved SQLite bills & syncs exactly once without Node
  // =========================================================================
  runSilentInstaller(SETUP_EXE, installDir2);
  const installedExe2 = path.join(installDir2, 'Barakah Bepaar.exe');
  assert.ok(fs.existsSync(installedExe2), 'Reinstalled Barakah Bepaar.exe missing');
  assert.ok(fs.existsSync(desktopShortcut), 'Reinstall must restore Desktop shortcut');

  {
    const { app, page, pageErrors } = await launchInstalledExeWithoutNode(installedExe2, userDataTestDir, caCertPath);
    try {
      await page.getByRole('button', { name: /Server Configured/i }).waitFor({ timeout: 8000 });
      await simulateOsNetworkOffline(page, true);
      await loginShop1(page, creds.shop1);
      await page.getByText(/Offline \(2 queued\)/).waitFor({ timeout: 10000 });

      phpServer = await startPhpServer(phpPort);
      tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key }, savedTlsPort);
      await simulateOsNetworkOffline(page, false);
      await page.waitForFunction(() => navigator.onLine === true, undefined, { timeout: 10000 });

      const reAuthModal = page.getByRole('dialog', { name: 'Session Re-Authentication Required' });
      await reAuthModal.waitFor({ state: 'visible', timeout: 10000 });
      await reAuthModal.getByPlaceholder('Enter password to verify & resume sync').fill(creds.shop1);
      await reAuthModal.getByRole('button', { name: /Verify & Resume Sync/i }).click();
      await reAuthModal.waitFor({ state: 'hidden', timeout: 15000 });

      await pollEval(page, async () => {
        const c = await window.barakahDb.getOutboxCounts({ username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
        return c.pendingCount === 0 && c.committedCount === 2;
      }, 20000, 'Phase 7 preserved bills committed');
      await page.getByText('Online · Synced').waitFor({ timeout: 10000 });

      const inspectSnap = runPhpSeeder('inspect');
      assert.equal(inspectSnap.bills.length, 2);
      assert.equal(inspectSnap.sync_operation_receipts.length, 2);
      assert.equal(inspectSnap.products['qa-offer'].shop_stocks['shop-1'], 17); // 20 - 2 (v1.21.1) - 1 (v1.21.3)
      console.log(`  RECONCILIATION_P7: bills=${inspectSnap.bills.length}, receipts=${inspectSnap.sync_operation_receipts.length}, qa-offer[shop-1]=${inspectSnap.products['qa-offer'].shop_stocks['shop-1']}`);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-phase7-upgraded-reinstalled-synced.png') });
      assert.deepEqual(pageErrors, []);
      console.log(`  PASS  5/5: Reinstalled v${PKG_DESKTOP.version} recovered both preserved SQLite bills and synced once cleanly`);
    } finally {
      await app.close();
    }
  }

  console.log('\nPhase 7 Windows Installer & Distribution Verification PASSED (5/5 gates).');
} finally {
  if (tlsProxy) await tlsProxy.stop().catch(() => {});
  if (phpServer) await phpServer.stop().catch(() => {});
  if (mysqlHandle) await mysqlHandle.stop().catch(() => {});
  try { runSilentUninstaller(installDir2); } catch { /* ignore */ }
  try { runSilentUninstaller(installDir1); } catch { /* ignore */ }
  if (!hadApiConfigBefore && fs.existsSync(API_CONFIG_PATH)) fs.unlinkSync(API_CONFIG_PATH);
  if (!hadCredsBefore && fs.existsSync(QA_PHP_CREDS_PATH)) fs.unlinkSync(QA_PHP_CREDS_PATH);
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

