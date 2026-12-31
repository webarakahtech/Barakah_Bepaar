#!/usr/bin/env node
/**
 * Release Engineering Compatibility Verification:
 * Pairs the CLEAN production backend artifact (assembled by build-prod-artifact.mjs)
 * against PHP 8.3 + MariaDB 12.3 (or isolated MySQL 8.0 when MariaDB 12.3 is absent locally)
 * and verifies actual packaged Windows Barakah Bepaar.exe compatibility end-to-end.
 */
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
import { assembleProductionArtifact, verifyProductionArtifact } from './build-prod-artifact.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const webRoot = path.join(ROOT, 'web');

function parseArgs(argv) {
  let backendOnly = false;
  let existingDbHost = process.env.BARAKAH_QA_DB_HOST || '127.0.0.1';
  let existingDbPort = process.env.BARAKAH_QA_DB_PORT ? Number(process.env.BARAKAH_QA_DB_PORT) : 0;
  let existingDbUser = process.env.BARAKAH_QA_DB_USER || 'root';
  let existingDbPass = process.env.BARAKAH_QA_DB_PASS ?? '';
  let existingDbName = process.env.BARAKAH_QA_DB_NAME || 'barakah_bepaar_qa';
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--backend-only') backendOnly = true;
    else if (a.startsWith('--existing-db-port=')) existingDbPort = Number(a.split('=')[1]);
    else if (a.startsWith('--existing-db-pass=')) existingDbPass = a.split('=')[1] ?? '';
    else if (a.startsWith('--existing-db-host=')) existingDbHost = a.split('=')[1];
    else if (a.startsWith('--existing-db-name=')) existingDbName = a.split('=')[1];
  }
  return { backendOnly, existingDbHost, existingDbPort, existingDbUser, existingDbPass, existingDbName };
}

const args = parseArgs(process.argv.slice(2));
const PHP_BIN = process.env.PHP_BIN || 'php';
const MYSQLD_BIN = process.env.MYSQLD_BIN || 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN_BIN = process.env.MYSQLADMIN_BIN || 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const MYSQL_CLI_BIN = process.env.MYSQL_CLI_BIN || 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysql.exe';
const UNPACKED_EXE = path.join(webRoot, 'release', 'win-unpacked', 'Barakah Bepaar.exe');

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
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, [PHP_BIN], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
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
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // ignore
  }
}

async function startDatabaseIfNeeded(tempRoot) {
  if (args.existingDbPort > 0) {
    return {
      host: args.existingDbHost,
      port: args.existingDbPort,
      user: args.existingDbUser,
      pass: args.existingDbPass,
      name: args.existingDbName,
      version: 'external-db',
      stop: async () => {}
    };
  }
  if (process.platform !== 'win32' || !fs.existsSync(MYSQLD_BIN)) {
    throw new Error('No external DB port supplied and local mysqld.exe unavailable.');
  }
  const dbPort = await getFreePort();
  const dataDir = path.join(tempRoot, 'mysql-compat-data');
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
      if (ver) { versionStr = ver; break; }
    } catch {
      await new Promise(r => setTimeout(r, 350));
    }
  }
  if (!versionStr) {
    forceKillProcessTree(child.pid);
    throw new Error('Isolated local DB failed to start.');
  }
  execFileSync(
    MYSQL_CLI_BIN,
    ['-h', '127.0.0.1', '-P', String(dbPort), '-u', 'root', '-e', 'CREATE DATABASE IF NOT EXISTS barakah_bepaar_qa CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;'],
    { stdio: 'pipe' }
  );
  const exitPromise = new Promise(r => child.once('exit', r));
  return {
    host: '127.0.0.1',
    port: dbPort,
    user: 'root',
    pass: '',
    name: 'barakah_bepaar_qa',
    version: versionStr,
    stop: async () => {
      try {
        execFileSync(MYSQLADMIN_BIN, ['-h', '127.0.0.1', '-P', String(dbPort), '-u', 'root', 'shutdown'], { stdio: 'ignore', timeout: 10_000 });
      } catch {
        forceKillProcessTree(child.pid);
      }
      await Promise.race([exitPromise, new Promise(r => setTimeout(r, 8000))]);
      forceKillProcessTree(child.pid);
    }
  };
}

function writePhpConfig(targetConfigPath, { host, port, user, pass, name }) {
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
  fs.writeFileSync(targetConfigPath, content, 'utf8');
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
  const sanExt = seq(oid([0x55, 0x1d, 0x11]), tag(0x04, seq(tag(0x87, Buffer.from([127, 0, 0, 1])), tag(0x82, Buffer.from('localhost', 'ascii')))));
  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  if (serial.every(b => b === 0)) serial[serial.length - 1] = 1;
  const tbs = seq(tag(0xa0, intBuf(Buffer.from([2]))), intBuf(serial), sha256RsaAlg, name, seq(utc(now), utc(later)), name, spkiDer, tag(0xa3, seq(sanExt)));
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, sha256RsaAlg, bitStr(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

async function waitForHttpOk(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-compat-'));
const repoCfgPath = path.join(ROOT, 'api', 'config.php');
const repoCredsPath = path.join(ROOT, 'tests', '.qa-php-creds.json');
const hadRepoCfg = fs.existsSync(repoCfgPath);
const hadRepoCreds = fs.existsSync(repoCredsPath);

let dbHandle = null;
let phpServer = null;
let tlsProxy = null;

try {
  if (hadRepoCfg) throw new Error(`Refusing to touch existing ${repoCfgPath}`);
  const prodBackendDir = path.join(tempRoot, 'prod-backend-artifact');
  assembleProductionArtifact(prodBackendDir);
  const prodErrors = verifyProductionArtifact(prodBackendDir, { requirePhp: true });
  assert.deepEqual(prodErrors, [], `Production artifact failed checks: ${prodErrors.join('; ')}`);

  dbHandle = await startDatabaseIfNeeded(tempRoot);
  writePhpConfig(repoCfgPath, dbHandle);
  execFileSync(phpRuntime.executable, [...phpRuntime.iniFlags, path.join(ROOT, 'tests', 'seed_mysql_qa.php'), 'schema'], {
    cwd: ROOT,
    env: cleanEnv(phpRuntime.envExtra),
    stdio: 'pipe'
  });
  const seedOut = execFileSync(phpRuntime.executable, [...phpRuntime.iniFlags, path.join(ROOT, 'tests', 'seed_mysql_qa.php'), 'seed'], {
    cwd: ROOT,
    env: cleanEnv(phpRuntime.envExtra),
    encoding: 'utf8'
  });
  const seedRes = JSON.parse(seedOut.trim().split(/\r?\n/).pop());
  const creds = JSON.parse(fs.readFileSync(seedRes.credsPath, 'utf8'));

  // Run non-destructive hosting prereq script against the seeded isolated DB
  const prereqOut = execFileSync(phpRuntime.executable, [...phpRuntime.iniFlags, path.join(ROOT, 'tests', 'check_hosting_prereqs.php')], {
    cwd: ROOT,
    env: cleanEnv(phpRuntime.envExtra),
    encoding: 'utf8'
  });
  console.log(prereqOut.trim());

  // Point the CLEAN assembled production backend artifact at the isolated DB (remove repo config first!)
  fs.unlinkSync(repoCfgPath);
  writePhpConfig(path.join(prodBackendDir, 'api', 'config.php'), dbHandle);

  const phpPort = await getFreePort();
  const phpChild = spawn(
    phpRuntime.executable,
    [...phpRuntime.iniFlags, '-S', `127.0.0.1:${phpPort}`, '-t', prodBackendDir],
    { cwd: prodBackendDir, env: cleanEnv({ ...phpRuntime.envExtra, PHP_CLI_SERVER_WORKERS: '4' }), stdio: 'ignore' }
  );
  phpServer = {
    stop: async () => {
      if (phpChild.killed || phpChild.exitCode !== null) return;
      forceKillProcessTree(phpChild.pid);
    }
  };
  const hJson = await waitForHttpOk(`http://127.0.0.1:${phpPort}/api/health.php`);
  assert.equal(hJson.dbConnected, true);

  const { cert, key } = generateSelfSignedCert('127.0.0.1');
  const caCertPath = path.join(tempRoot, 'qa-ca.pem');
  fs.writeFileSync(caCertPath, cert, 'utf8');

  const proxySrv = https.createServer({ cert, key }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const headers = { ...req.headers, host: `127.0.0.1:${phpPort}` };
      delete headers.connection;
      if (body.length > 0) headers['content-length'] = String(body.length);
      const up = http.request({ hostname: '127.0.0.1', port: phpPort, method: req.method, path: req.url, headers }, uRes => {
        const uChunks = [];
        uRes.on('data', c => uChunks.push(c));
        uRes.on('end', () => {
          const oh = { ...uRes.headers };
          delete oh.connection;
          res.writeHead(uRes.statusCode || 502, oh);
          res.end(Buffer.concat(uChunks));
        });
      });
      up.on('error', e => { res.writeHead(502); res.end(JSON.stringify({ ok: false, error: e.message })); });
      if (body.length > 0) up.write(body);
      up.end();
    });
  });
  await new Promise(r => proxySrv.listen(0, '127.0.0.1', r));
  const tlsOrigin = `https://127.0.0.1:${proxySrv.address().port}`;
  tlsProxy = { stop: () => new Promise(r => proxySrv.close(r)) };

  // Verify HTTP API compat against the CLEAN production backend artifact directly
  const loginRes = await fetch(`http://127.0.0.1:${phpPort}/api/auth.php?action=login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'QASHOP1', password: creds.shop1, loginMode: 'shop' })
  });
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.offlineGrantAvailable, true);
  assert.equal(loginJson.offlineGrantPubKeyJwk?.crv, 'P-256');
  console.log(`  PASS  Clean production backend artifact authenticated QASHOP1 + issued ECDSA P-256 offlineGrant (DB: ${dbHandle.version})`);

  // Also run non-destructive HTTP hosting readiness check against clean prod backend
  execFileSync(
    process.execPath,
    [
      path.join(ROOT, 'scripts', 'check-hosting-readiness.mjs'),
      '--base-url',
      `http://127.0.0.1:${phpPort}`,
      '--test-user',
      'QASHOP1',
      '--test-pass',
      creds.shop1
    ],
    { cwd: ROOT, stdio: 'inherit' }
  );

  // Verify actual packaged Barakah Bepaar.exe interoperability if present & not --backend-only
  if (!args.backendOnly && process.platform === 'win32' && fs.existsSync(UNPACKED_EXE)) {
    const { _electron: electron } = await import(pathToFileUrlIfNeeded());
    const desktopUd = path.join(tempRoot, 'desktop-ud');
    fs.mkdirSync(path.join(desktopUd, 'barakah-data', 'config'), { recursive: true });
    fs.writeFileSync(path.join(desktopUd, 'barakah-data', 'config', 'backend.json'), JSON.stringify({ apiTarget: tlsOrigin }), 'utf8');

    const app = await electron.launch({
      executablePath: UNPACKED_EXE,
      args: ['--no-sandbox'],
      env: buildStrippedNoNodeEnv({
        BARAKAH_USER_DATA_DIR: desktopUd,
        NODE_EXTRA_CA_CERTS: caCertPath,
        BARAKAH_HEADLESS_TEST: '1'
      })
    });
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    page.on('dialog', async d => { try { await d.accept(); } catch {} });
    try {
      const engBtn = page.getByRole('button', { name: 'English' });
      if (await engBtn.isVisible({ timeout: 2500 }).catch(() => false)) await engBtn.click();
      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP1');
      await page.getByPlaceholder('••••••••').fill(creds.shop1);
      await page.getByRole('button', { name: /Start Shop Counter/i }).click();
      await page.getByText('Online · Synced').waitFor({ timeout: 15000 });
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('barakah_offline_creds_v1');
        return Boolean(raw && JSON.parse(raw).QASHOP1?.serverGrantSig);
      }, undefined, { timeout: 15000 });

      // Simulate OS offline, create offline SQLite bill, then go back online and sync to clean prod backend
      await page.evaluate(() => {
        Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => false });
        window.dispatchEvent(new Event('offline'));
      });
      await page.locator('input[data-nav-order="100"]').fill('9108');
      await page.locator('input[data-nav-order="100"]').press('Enter');
      await page.waitForFunction(() => document.activeElement === document.querySelector('input[data-nav-order="140"]'));
      await page.locator('input[data-nav-order="140"]').fill('1');
      await page.locator('input[data-nav-order="140"]').press('Enter');
      await page.locator('.action-btn[title*="Save Bill"]').click();
      await page.locator('[role="dialog"][aria-label="Credit Confirmation"]').getByTestId('wizard-credit-no').click();
      await page.locator('[role="dialog"][aria-label="GPay Confirmation"]').getByTestId('wizard-gpay-no').click();
      const recDlg = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
      await recDlg.waitFor({ state: 'visible', timeout: 10000 });
      await page.keyboard.press('Escape');
      await recDlg.waitFor({ state: 'hidden', timeout: 10000 });
      await page.getByText(/Offline \(1 queued\)/).waitFor({ timeout: 8000 });

      // Reconnect and sync against clean prod backend archive
      await page.evaluate(() => {
        Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => true });
        window.dispatchEvent(new Event('online'));
      });
      await page.getByText('Online · Synced').waitFor({ timeout: 15000 });

      // Verify committed bill in DB via seeder inspect
      writePhpConfig(repoCfgPath, dbHandle);
      const inspectOut = execFileSync(phpRuntime.executable, [...phpRuntime.iniFlags, path.join(ROOT, 'tests', 'seed_mysql_qa.php'), 'inspect'], {
        cwd: ROOT,
        env: cleanEnv(phpRuntime.envExtra),
        encoding: 'utf8'
      });
      fs.unlinkSync(repoCfgPath);
      const snap = JSON.parse(inspectOut.trim().split(/\r?\n/).pop());
      assert.equal(snap.bills.length, 1);
      assert.equal(snap.sync_operation_receipts.length, 1);
      assert.equal(snap.products['qa-offer'].shop_stocks['shop-1'], 19);
      console.log(`  PASS  Packaged Barakah Bepaar.exe + clean prod backend synced offline bill once (bills=1, receipts=1, stock=19)`);
    } finally {
      await app.close();
    }
  } else {
    console.log('  INFO  Skipped live Windows desktop launch (--backend-only or binary absent).');
  }
} finally {
  if (tlsProxy) await tlsProxy.stop().catch(() => {});
  if (phpServer) await phpServer.stop().catch(() => {});
  if (dbHandle) await dbHandle.stop().catch(() => {});
  if (!hadRepoCfg && fs.existsSync(repoCfgPath)) fs.unlinkSync(repoCfgPath);
  if (!hadRepoCreds && fs.existsSync(repoCredsPath)) fs.unlinkSync(repoCredsPath);
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function pathToFileUrlIfNeeded() {
  const modPath = path.join(webRoot, 'node_modules', '@playwright', 'test', 'index.mjs');
  return new URL(`file:///${modPath.replace(/\\/g, '/')}`).href;
}

