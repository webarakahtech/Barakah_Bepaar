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
const PHP_ROUTER = path.join(repoRoot, 'tests', 'qa_php_router.php');
const MYSQL_SEEDER = path.join(repoRoot, 'tests', 'seed_mysql_qa.php');
const API_CONFIG_PATH = path.join(repoRoot, 'api', 'config.php');
const QA_PHP_CREDS_PATH = path.join(repoRoot, 'tests', '.qa-php-creds.json');
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR
  ? path.resolve(process.env.SCREENSHOT_DIR)
  : path.join(os.tmpdir(), 'barakah-elec-real-php-screenshots');

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

if (!fs.existsSync(EXE_PATH)) {
  throw new Error(
    `Packaged Windows executable not found at: ${EXE_PATH}\n` +
      'Build win-unpacked from an isolated staging directory (using web/dist, web/electron, web/package.desktop.json, and web/electron-builder.json) before running e2e-real-php-runtime.mjs.'
  );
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
    // Keep PHP_BIN as given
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
  const requiredExts = ['openssl', 'pdo_mysql', 'mbstring'];
  const missingExts = requiredExts.filter(ext => !loadedMods.has(ext));
  if (missingExts.length > 0 && fs.existsSync(extDir)) {
    iniFlags.push('-d', `extension_dir=${extDir}`);
    for (const ext of missingExts) {
      iniFlags.push('-d', `extension=${ext}`);
    }
  }

  const envExtra = {};
  if (!process.env.OPENSSL_CONF) {
    const winOpenSslCnf = path.join(phpDir, 'extras', 'ssl', 'openssl.cnf');
    if (fs.existsSync(winOpenSslCnf)) {
      envExtra.OPENSSL_CONF = winOpenSslCnf;
    }
  }

  // Verify ECDSA P-256 key generation works in PHP (required for server-signed offline grants)
  const probeOut = execFileSync(
    executable,
    [
      ...iniFlags,
      '-r',
      'echo json_encode(["openssl"=>extension_loaded("openssl"),"pdo_mysql"=>extension_loaded("pdo_mysql"),"mbstring"=>extension_loaded("mbstring"),"ec"=>openssl_pkey_new(["curve_name"=>"prime256v1","private_key_type"=>OPENSSL_KEYTYPE_EC])!==false]);'
    ],
    { encoding: 'utf8', env: cleanEnv(envExtra) }
  );
  const probe = JSON.parse(probeOut);
  assert.equal(probe.openssl, true, 'PHP openssl extension must be enabled');
  assert.equal(probe.pdo_mysql, true, 'PHP pdo_mysql extension must be enabled');
  assert.equal(probe.mbstring, true, 'PHP mbstring extension must be enabled');
  assert.equal(probe.ec, true, 'PHP ECDSA P-256 keygen (OPENSSL_CONF) must succeed');

  return { executable, iniFlags, envExtra };
}

const phpRuntime = resolvePhpRuntime();

function ensureQaApiConfig() {
  if (fs.existsSync(API_CONFIG_PATH)) {
    const existingRaw = fs.readFileSync(API_CONFIG_PATH, 'utf8');
    const dbMatch = existingRaw.match(/['"]db_name['"]\s*=>\s*['"]([^'"]+)['"]/);
    const dbName = dbMatch ? dbMatch[1] : '';
    if (process.env.BARAKAH_ALLOW_EXISTING_CONFIG !== '1' && !/(qa|test)/i.test(dbName)) {
      throw new Error(
        `Refusing to run destructive QA seed against existing api/config.php database "${dbName}". Set BARAKAH_ALLOW_EXISTING_CONFIG=1 only if strictly isolated.`
      );
    }
    return { created: false };
  }

  const dbHost = process.env.BARAKAH_QA_DB_HOST || '127.0.0.1';
  const dbName = process.env.BARAKAH_QA_DB_NAME || 'barakah_bepaar_qa';
  const dbUser = process.env.BARAKAH_QA_DB_USER || 'root';
  const dbPass = process.env.BARAKAH_QA_DB_ALLOW_EMPTY_PASS === '1'
    ? ''
    : (process.env.BARAKAH_QA_DB_PASS ?? 'qa_root_password_local');

  if (process.env.BARAKAH_ALLOW_EXISTING_CONFIG !== '1' && !/(qa|test)/i.test(dbName)) {
    throw new Error(`Refusing to write ephemeral api/config.php for non-QA database "${dbName}".`);
  }

  const phpEscape = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const content = [
    '<?php',
    'return [',
    `    'db_host' => '${phpEscape(dbHost)}',`,
    `    'db_name' => '${phpEscape(dbName)}',`,
    `    'db_user' => '${phpEscape(dbUser)}',`,
    `    'db_pass' => '${phpEscape(dbPass)}',`,
    "    'db_charset' => 'utf8mb4',",
    "    'session_ttl_hours' => 24,",
    "    'allow_default_user_seed' => false,",
    '];',
    ''
  ].join('\n');
  fs.writeFileSync(API_CONFIG_PATH, content, 'utf8');
  return { created: true };
}

function runPhpSeeder(mode) {
  const out = execFileSync(phpRuntime.executable, [...phpRuntime.iniFlags, MYSQL_SEEDER, mode], {
    cwd: repoRoot,
    env: cleanEnv(phpRuntime.envExtra),
    encoding: 'utf8'
  });
  return JSON.parse(out.trim().split(/\r?\n/).pop());
}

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

async function waitForHttpReady(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json().catch(() => ({ ok: true }));
    } catch {
      // Retry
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
    assert.equal(health.dbConnected, true, `Real PHP health check must report dbConnected=true: ${JSON.stringify(health)}`);
  } catch (err) {
    forceKillProcessTree(child.pid);
    throw new Error(`Real PHP server failed to start: ${err.message}\n${logs}`);
  }
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (child.killed || child.exitCode !== null) return;
      forceKillProcessTree(child.pid);
      await new Promise(r => setTimeout(r, 350));
    }
  };
}

// Pure Node DER/PEM self-signed X.509 certificate generator (SAN: 127.0.0.1 + localhost)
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
  const intBuf = buf => {
    const b = (buf[0] & 0x80) ? Buffer.concat([Buffer.from([0]), buf]) : buf;
    return tag(0x02, b);
  };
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
  const tbs = seq(
    tag(0xa0, intBuf(Buffer.from([2]))),
    intBuf(crypto.randomBytes(8)),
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
        {
          hostname: '127.0.0.1',
          port: phpPort,
          method: req.method,
          path: req.url,
          headers
        },
        upRes => {
          const outHeaders = { ...upRes.headers };
          delete outHeaders.connection;
          res.writeHead(upRes.statusCode || 502, outHeaders);
          upRes.pipe(res);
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

function forceKillProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // Process already exited
  }
}

function writeBackendConfigFile(userDataDir, configObj) {
  const cfgDir = path.join(userDataDir, 'barakah-data', 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'backend.json'), JSON.stringify(configObj, null, 2), 'utf8');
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-e2e-real-php-'));
const cfgTracker = ensureQaApiConfig();
let phpServer = null;
let tlsProxy = null;
let slowServer = null;

console.log('Running Integrated Windows Electron + Real PHP 8.3 + MySQL Runtime Verification...\n');
console.log(`Executable : ${EXE_PATH}`);
console.log(`PHP Binary : ${phpRuntime.executable}`);
console.log(`Screenshots: ${SCREENSHOT_DIR}\n`);

try {
  // Initialize schema & seed isolated real MySQL QA dataset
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
  tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key });

  // =========================================================================
  // 1. Unconfigured, Unreachable & Timed-out PHP Backends Blocked (No Localhost Fallback)
  // =========================================================================
  {
    const udUnconfigured = path.join(tempRoot, 'ud-unconfigured');
    const { app, page, pageErrors } = await launchPackagedApp(udUnconfigured);
    try {
      assert.equal(await page.evaluate(() => window.location.origin), 'http://127.0.0.1:41731');
      const health = await page.evaluate(async () => {
        const r = await fetch('/__barakah_health');
        return { status: r.status, body: await r.json() };
      });
      assert.equal(health.status, 200);
      assert.equal(health.body.backendConfigured, false);

      const directAuth = await page.evaluate(async () => {
        const r = await fetch('/api/auth.php?action=login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'QAADMIN', password: 'any', loginMode: 'admin' })
        });
        return { status: r.status, body: await r.json() };
      });
      assert.equal(directAuth.status, 403);
      assert.equal(directAuth.body.code, 'DESKTOP_BACKEND_REQUIRED');

      await page.getByPlaceholder('admin').fill('QAADMIN');
      await page.getByPlaceholder('••••••••').fill(creds.admin);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Backend API is not configured/i).waitFor({ timeout: 10000 });
      assert.equal(await page.getByRole('button', { name: 'Masters' }).count(), 0);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-unconfigured-backend-blocked.png') });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }

  {
    const deadPort = await getFreePort();
    const udUnreachable = path.join(tempRoot, 'ud-unreachable');
    const { app, page, pageErrors } = await launchPackagedApp(udUnreachable, {
      BARAKAH_API_TARGET: `http://127.0.0.1:${deadPort}`,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    try {
      const apiCheck = await page.evaluate(async () => {
        const r = await fetch('/api/health.php');
        return { status: r.status, body: await r.json() };
      });
      assert.equal(apiCheck.status, 502);
      assert.equal(apiCheck.body.code, 'DESKTOP_BACKEND_UNREACHABLE');

      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP1');
      await page.getByPlaceholder('••••••••').fill(creds.shop1);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Offline or backend unreachable/i).waitFor({ timeout: 10000 });
      assert.equal(await page.getByText(/Barakah Bepaar - Sales Terminal/i).count(), 0);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-unreachable-backend-blocked.png') });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }

  {
    const openSockets = new Set();
    slowServer = http.createServer((req, res) => {
      openSockets.add(res);
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Simulated upstream stall' }));
        }
      }, 36_000);
      res.on('close', () => {
        clearTimeout(timer);
        openSockets.delete(res);
      });
    });
    await new Promise(r => slowServer.listen(0, '127.0.0.1', r));
    const slowPort = slowServer.address().port;

    const udTimeout = path.join(tempRoot, 'ud-timeout');
    const { app, page, pageErrors } = await launchPackagedApp(udTimeout, {
      BARAKAH_API_TARGET: `http://127.0.0.1:${slowPort}`,
      BARAKAH_ALLOW_LOOPBACK_HTTP: '1'
    });
    try {
      await page.getByPlaceholder('admin').fill('QAADMIN');
      await page.getByPlaceholder('••••••••').fill(creds.admin);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Offline or backend unreachable/i).waitFor({ timeout: 40_000 });
      assert.equal(await page.getByRole('button', { name: 'Masters' }).count(), 0);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-timeout-backend-blocked.png') });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
      for (const s of openSockets) s.destroy();
      slowServer.closeAllConnections?.();
      await new Promise(r => slowServer.close(r));
      slowServer = null;
    }
  }
  console.log('  PASS  1. Unconfigured, unreachable & timed-out PHP backends fail closed (no localhost fallback)');

  // =========================================================================
  // 2. HTTPS & TLS Certificate Enforcement against Real PHP Proxy
  // =========================================================================
  {
    const udNonLoopbackHttp = path.join(tempRoot, 'ud-nonloopback-http');
    writeBackendConfigFile(udNonLoopbackHttp, { apiTarget: 'http://192.0.2.10:8085', allowLoopbackHttp: true });
    const { app, page, pageErrors } = await launchPackagedApp(udNonLoopbackHttp);
    try {
      const checkRes = await page.evaluate(async () => {
        const h = await (await fetch('/__barakah_health')).json();
        const a = await fetch('/api/auth.php?action=login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'QAADMIN', password: 'any', loginMode: 'admin' })
        });
        return { health: h, authStatus: a.status, authBody: await a.json() };
      });
      assert.equal(checkRes.health.backendConfigured, false);
      assert.equal(checkRes.health.backendRejectedReason, 'HTTPS_REQUIRED_FOR_NON_LOOPBACK');
      assert.equal(checkRes.authStatus, 403);
      assert.equal(checkRes.authBody.code, 'HTTPS_REQUIRED_FOR_NON_LOOPBACK');
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }

  {
    const udTlsUntrusted = path.join(tempRoot, 'ud-tls-untrusted');
    writeBackendConfigFile(udTlsUntrusted, { apiTarget: tlsProxy.origin });
    const { app, page, pageErrors } = await launchPackagedApp(udTlsUntrusted);
    try {
      const tlsProbe = await page.evaluate(async () => {
        const r = await fetch('/api/health.php');
        return { status: r.status, body: await r.json() };
      });
      assert.equal(tlsProbe.status, 502);
      assert.equal(tlsProbe.body.code, 'DESKTOP_TLS_VERIFICATION_FAILED');

      await page.getByPlaceholder('admin').fill('QAADMIN');
      await page.getByPlaceholder('••••••••').fill(creds.admin);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Offline or backend unreachable/i).waitFor({ timeout: 10000 });
      assert.equal(await page.getByRole('button', { name: 'Masters' }).count(), 0);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-https-untrusted-tls-blocked.png') });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }

  {
    const udTlsTrusted = path.join(tempRoot, 'ud-tls-trusted');
    writeBackendConfigFile(udTlsTrusted, { apiTarget: tlsProxy.origin });
    const { app, page, pageErrors } = await launchPackagedApp(udTlsTrusted, {
      NODE_EXTRA_CA_CERTS: caCertPath
    });
    try {
      const tlsHealth = await page.evaluate(async () => {
        const r = await fetch('/api/health.php');
        return { status: r.status, body: await r.json() };
      });
      assert.equal(tlsHealth.status, 200);
      assert.equal(tlsHealth.body.ok, true);
      assert.equal(tlsHealth.body.dbConnected, true);

      await page.getByPlaceholder('admin').fill('QAADMIN');
      await page.getByPlaceholder('••••••••').fill(creds.admin);
      await page.locator('button[type="submit"]').click();
      await page.getByRole('button', { name: 'Masters' }).waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-https-trusted-tls-admin.png') });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }
  console.log('  PASS  2. HTTPS TLS verification fails closed on untrusted certs and succeeds with NODE_EXTRA_CA_CERTS');

  // =========================================================================
  // 3. Stable Origin, BRIDGE_PORT_COLLISION, Secure IPC & External Navigation Block
  // =========================================================================
  {
    const udSec = path.join(tempRoot, 'ud-sec');
    writeBackendConfigFile(udSec, { apiTarget: tlsProxy.origin });
    const { app, page, pageErrors } = await launchPackagedApp(udSec, {
      NODE_EXTRA_CA_CERTS: caCertPath
    });
    try {
      const sec = await page.evaluate(async () => {
        const diag = await window.barakahFs.getDiagnostic();
        let readTraversalBlocked = false;
        let writeTraversalBlocked = false;
        let reservedBlocked = false;
        try { await window.barakahFs.readSnapshot('../etc/passwd'); } catch { readTraversalBlocked = true; }
        try { await window.barakahFs.saveSnapshot('../escape', { ok: false }); } catch { writeTraversalBlocked = true; }
        try { await window.barakahFs.readSnapshot('CON'); } catch { reservedBlocked = true; }
        return {
          origin: window.location.origin,
          isElectron: window.isElectron,
          hasRequire: typeof window.require !== 'undefined',
          hasProcess: typeof window.process !== 'undefined',
          diag,
          readTraversalBlocked,
          writeTraversalBlocked,
          reservedBlocked
        };
      });
      assert.equal(sec.origin, 'http://127.0.0.1:41731');
      assert.equal(sec.isElectron, true);
      assert.equal(sec.hasRequire, false);
      assert.equal(sec.hasProcess, false);
      assert.equal(sec.diag.bridgePort, 41731);
      assert.equal(sec.diag.dataDirWritable, true);
      assert.equal(sec.readTraversalBlocked, true);
      assert.equal(sec.writeTraversalBlocked, true);
      assert.equal(sec.reservedBlocked, true);

      // Block popup & external navigation
      await page.evaluate(() => { window.open('https://example.com', '_blank'); });
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.location.origin), 'http://127.0.0.1:41731');

      await page.evaluate(() => { window.location.href = 'https://example.com'; });
      await page.waitForTimeout(400);
      assert.equal(await page.evaluate(() => window.location.origin), 'http://127.0.0.1:41731');
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }

    // Fail closed on bridge port 41731 collision (never silently hop ports)
    const blocker = net.createServer();
    await new Promise(r => blocker.listen(41731, '127.0.0.1', r));
    try {
      const proc = spawn(EXE_PATH, [], {
        env: cleanEnv({
          BARAKAH_USER_DATA_DIR: udSec,
          BARAKAH_HEADLESS_TEST: '1'
        }),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      proc.stderr.on('data', d => { stderr += d.toString(); });
      const exitCode = await new Promise(resolve => proc.on('exit', resolve));
      assert.notEqual(exitCode, 0, 'Bridge port 41731 collision must exit non-zero');
      assert.match(stderr, /BRIDGE_PORT_COLLISION/);
    } finally {
      await new Promise(r => blocker.close(r));
    }
  }
  console.log('  PASS  3. Stable origin 41731, BRIDGE_PORT_COLLISION, IPC traversal guard & external nav blocking verified');

  // =========================================================================
  // 4. Real PHP Admin & Classic POS Login, PRATE Hidden, Real Signed Offline Grant Cached
  // =========================================================================
  const udMain = path.join(tempRoot, 'ud-main');
  writeBackendConfigFile(udMain, { apiTarget: tlsProxy.origin });
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, {
      NODE_EXTRA_CA_CERTS: caCertPath
    });
    try {
      // 4a. Admin login
      await page.getByPlaceholder('admin').fill('QAADMIN');
      await page.getByPlaceholder('••••••••').fill(creds.admin);
      await page.locator('button[type="submit"]').click();
      await page.getByRole('button', { name: 'Masters' }).waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: 'Masters' }).click();
      await page.getByText('Master Cost').waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: /^Logout$/i }).click();
      await page.getByRole('button', { name: /^Sign Out$/i }).click();
      await page.getByRole('button', { name: /Shop \/ Staff/i }).waitFor({ timeout: 10000 });

      // 4b. Classic POS QASHOP1 login + PRATE hidden + real ECDSA offline grant cached
      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP1');
      await page.getByPlaceholder('••••••••').fill(creds.shop1);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });

      assert.equal(await page.locator('th', { hasText: 'PRATE' }).count(), 0);
      await page.locator('input[data-nav-order="90"]').fill('9107');
      await page.locator('input[data-nav-order="90"]').press('Enter');
      await page.waitForFunction(() => document.activeElement === document.querySelector('input[data-nav-order="140"]'), undefined, { timeout: 5000 });
      assert.equal(await page.locator('.win-pos-docked').getByText('140.00').count(), 0, 'Purchase cost must stay hidden for QASHOP1');
      await page.keyboard.press('Control+n');

      // Verify QASHOP1 cannot view purchase cost or forge shop-2 / admin actions on real PHP
      const rbac = await page.evaluate(async () => {
        const tok = sessionStorage.getItem('barakah_api_token_v1');
        const forgedShop2 = await fetch('/api/pos_bill.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            id: 'realphp-forged-s2',
            billNo: 'RP-F2',
            shopId: 'shop-2',
            items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', qty: 1, baseQtyDeducted: 1, rate: 185, total: 185 }]
          })
        });
        const adminAlloc = await fetch('/api/delta.php?action=allocate_stock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ productId: 'qa-count-20', allocations: [{ id: 'forged', toShopId: 'shop-1', qty: 1 }] })
        });
        return { forgedStatus: forgedShop2.status, adminAllocStatus: adminAlloc.status };
      });
      assert.equal(rbac.forgedStatus, 403);
      assert.equal(rbac.adminAllocStatus, 403);

      // Wait for PBKDF2-SHA256 + ECDSA P-256 server-signed offline grant to persist in localStorage
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('barakah_offline_creds_v1');
        if (!raw) return false;
        try {
          const map = JSON.parse(raw);
          return Boolean(map.QASHOP1 && map.QASHOP1.v === 2 && map.QASHOP1.serverGrantSig && map.QASHOP1.grant?.expiresAt);
        } catch {
          return false;
        }
      }, undefined, { timeout: 20000 });

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-pos-qashop1-prate-hidden.png') });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }
  console.log('  PASS  4. Admin & Classic POS real PHP auth, PRATE redaction, RBAC 403, and ECDSA offline grant caching verified');

  // =========================================================================
  // 5. Disconnected Period -> Genuine UI Transaction Queued -> Normal Restart & taskkill Persistence
  // =========================================================================
  const savedTlsPort = tlsProxy.port;
  await tlsProxy.stop();
  tlsProxy = null;
  await phpServer.stop();
  phpServer = null;

  let queuedBill = null;

  // 5a. Launch offline -> sign in offline -> create genuine bill via Classic POS UI
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, {
      NODE_EXTRA_CA_CERTS: caCertPath
    });
    try {
      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP1');
      await page.getByPlaceholder('••••••••').fill(creds.shop1);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });

      const sessMode = await page.evaluate(() => JSON.parse(sessionStorage.getItem('barakah_api_identity_v1') || '{}').authMode);
      assert.equal(sessMode, 'offline_grant');

      // Genuine UI transaction: SKU 9107 (QA-PRICE-FLOOR, 15 Kg in shop-1, Rs 185/Kg) x 2 Kg
      const barcodeInput = page.locator('input[data-nav-order="90"]');
      const qtyInput = page.locator('input[data-nav-order="140"]');
      await barcodeInput.fill('9107');
      await barcodeInput.press('Enter');
      await page.waitForFunction(() => document.activeElement === document.querySelector('input[data-nav-order="140"]'), undefined, { timeout: 5000 });
      await qtyInput.fill('2');
      await qtyInput.press('Enter');

      const cartRows = page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])');
      await cartRows.first().waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await cartRows.count(), 1, 'Genuine UI entry should add 1 cart row');

      await page.keyboard.press('Control+s');
      const saveDialog = page.locator('[role="dialog"][aria-label*="Finalize Bill"]');
      await saveDialog.waitFor({ state: 'visible', timeout: 10000 });
      await saveDialog.getByRole('button', { name: /Finalize & Save Bill/i }).click();

      const receiptDialog = page.locator('[role="dialog"][aria-label*="Thermal Receipt"]');
      await receiptDialog.waitFor({ state: 'visible', timeout: 10000 });
      await page.keyboard.press('Escape');
      await receiptDialog.waitFor({ state: 'hidden', timeout: 10000 });

      const outboxState = await page.evaluate(() => {
        const ob = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
        return { bills: ob.bills || [] };
      });
      assert.equal(outboxState.bills.length, 1);
      queuedBill = outboxState.bills[0];
      assert.ok(typeof queuedBill.operationId === 'string' && queuedBill.operationId.length > 5, 'Queued UI bill must have operationId');
      assert.equal(queuedBill.ownerUsername, 'QASHOP1');
      assert.equal(queuedBill.ownerShopId, 'shop-1');
      assert.equal(queuedBill.items[0].code, '9107');
      assert.equal(queuedBill.items[0].qty, 2);

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '07-offline-ui-bill-queued.png') });
      assert.deepEqual(pageErrors, []);
    } finally {
      await app.close();
    }
  }

  // 5b. Normal restart persistence + taskkill force termination persistence
  {
    const { app, page } = await launchPackagedApp(udMain, {
      NODE_EXTRA_CA_CERTS: caCertPath
    }, { ensureEnglish: false });
    const pid = app.process().pid;
    const afterRestart = await page.evaluate(async () => {
      const origin = window.location.origin;
      const sessToken = sessionStorage.getItem('barakah_api_token_v1');
      const ob = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
      const readiness = await window.barakahFs.getDatabaseReadiness();
      return { origin, sessToken, bills: ob.bills || [], readiness };
    });
    assert.equal(afterRestart.origin, 'http://127.0.0.1:41731');
    assert.equal(afterRestart.sessToken, null);
    assert.equal(afterRestart.readiness.previousCleanShutdown, true);
    assert.equal(afterRestart.bills.length, 1);
    assert.equal(afterRestart.bills[0].id, queuedBill.id);
    assert.equal(afterRestart.bills[0].operationId, queuedBill.operationId);

    forceKillProcessTree(pid);
    await new Promise(r => setTimeout(r, 800));
  }

  // =========================================================================
  // 6. Taskkill Recovery + Offline Grant Expiry While Open -> UI Save Blocked + Re-Auth Modal
  // =========================================================================
  {
    const { app, page, pageErrors } = await launchPackagedApp(udMain, {
      NODE_EXTRA_CA_CERTS: caCertPath
    });
    try {
      const afterKill = await page.evaluate(async () => {
        const ob = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
        const readiness = await window.barakahFs.getDatabaseReadiness();
        return { bills: ob.bills || [], readiness };
      });
      assert.equal(afterKill.readiness.previousCleanShutdown, false, 'Force termination must be recorded in schema-meta');
      assert.equal(afterKill.bills.length, 1);
      assert.equal(afterKill.bills[0].id, queuedBill.id);
      assert.equal(afterKill.bills[0].operationId, queuedBill.operationId);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '08-after-taskkill-outbox-preserved.png') });

      // Log in offline again as QASHOP1 and leave app open
      await page.getByRole('button', { name: /Shop \/ Staff/i }).click();
      await page.getByPlaceholder('SHOP1').fill('QASHOP1');
      await page.getByPlaceholder('••••••••').fill(creds.shop1);
      await page.locator('button[type="submit"]').click();
      await page.getByText(/Barakah Bepaar - Sales Terminal/i).waitFor({ timeout: 15000 });

      // Add a fresh cart line (SKU 9108) while valid, then advance clock past server-signed grantExpiresAt
      const barcodeInput = page.locator('input[data-nav-order="90"]');
      const qtyInput = page.locator('input[data-nav-order="140"]');
      await barcodeInput.fill('9108');
      await barcodeInput.press('Enter');
      await page.waitForFunction(() => document.activeElement === document.querySelector('input[data-nav-order="140"]'), undefined, { timeout: 5000 });
      await qtyInput.fill('1');
      await qtyInput.press('Enter');
      const cartRowsExp = page.locator('table.vanigam-grid tbody tr:not([data-nav-skip="true"])');
      await cartRowsExp.first().waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await cartRowsExp.count(), 1);

      // Advance clock +73h past 72h Shop offline grant TTL while app remains open
      await page.evaluate(() => {
        window.__origDateNow = Date.now;
        const offsetMs = 73 * 3600 * 1000;
        Date.now = () => window.__origDateNow() + offsetMs;
      });

      // Attempt genuine UI save -> must block Finalize Bill and trigger Re-Auth modal preserving queued bill
      await page.keyboard.press('Control+s');
      const reAuthModal = page.getByRole('dialog', { name: 'Session Re-Authentication Required' });
      await reAuthModal.waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/Offline authorization(?: grant)? has expired/i).waitFor({ timeout: 5000 });
      await page.getByText(/1 pending transaction\(s\) are safely preserved locally/i).waitFor({ timeout: 5000 });
      assert.equal(await page.locator('[role="dialog"][aria-label*="Finalize Bill"]').count(), 0);

      const obDuringExpiry = await page.evaluate(() => JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}'));
      assert.equal((obDuringExpiry.bills || []).length, 1);
      assert.equal(obDuringExpiry.bills[0].operationId, queuedBill.operationId);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '09-offline-grant-expired-reauth-modal.png') });
      console.log('  PASS  5 & 6. Genuine offline UI bill persisted across restart/taskkill and offline grant expiry triggered Re-Auth while blocking new save');

      // =========================================================================
      // 7. Reconnect to Real PHP/MySQL -> Re-Auth -> Single Sync + MySQL Inspection + Replay Idempotency
      // =========================================================================
      phpServer = await startPhpServer(phpPort);
      tlsProxy = await startHttpsReverseProxy(phpPort, { cert, key }, savedTlsPort);

      // Restore real clock before verifying credentials against real PHP so new server grant TTL checks cleanly
      await page.evaluate(() => {
        if (window.__origDateNow) {
          Date.now = window.__origDateNow;
        }
      });

      await reAuthModal.getByPlaceholder('Enter password to verify & resume sync').fill(creds.shop1);
      await reAuthModal.getByRole('button', { name: /Verify & Resume Sync/i }).click();
      await reAuthModal.waitFor({ state: 'hidden', timeout: 15000 });

      await page.waitForFunction(() => {
        const ob = JSON.parse(localStorage.getItem('barakah_sync_outbox_v1') || '{}');
        return Array.isArray(ob.bills) && ob.bills.length === 0;
      }, undefined, { timeout: 20000 });

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '10-reconnected-synced-once.png') });

      // Authoritative MySQL inspection: stock deducted ONCE (15 -> 13), bill committed ONCE, receipt recorded ONCE
      const snap1 = runPhpSeeder('inspect');
      assert.equal(snap1.products['qa-price-floor'].shop_stocks['shop-1'], 13);
      assert.equal(snap1.shop_stock_balances['shop-1:qa-price-floor'], 13);
      const matchingBills1 = (snap1.bills || []).filter(b => b.id === queuedBill.id || b.bill_no === queuedBill.billNo);
      assert.equal(matchingBills1.length, 1);
      const matchingReceipts1 = (snap1.sync_operation_receipts || []).filter(r => r.operation_id === queuedBill.operationId);
      assert.equal(matchingReceipts1.length, 1);
      const saleMoves1 = (snap1.stock_movements || []).filter(
        m => m.movement_type === 'SALE' && m.product_id === 'qa-price-floor' && m.reference_id === queuedBill.id
      );
      assert.equal(saleMoves1.length, 1);
      assert.equal(Number(saleMoves1[0].qty), 2);

      // Replay exact same queued bill payload over real HTTPS -> PHP -> MySQL and confirm zero duplicate mutation
      const sessionToken = await page.evaluate(() => sessionStorage.getItem('barakah_api_token_v1'));
      assert.ok(sessionToken, 'Re-authenticated session must have active Bearer token');
      const { ownerUsername: _ou, ownerLevel: _ol, ownerShopId: _os, ...wireBill } = queuedBill;
      const replayRes = await httpsJsonRequest(`${tlsProxy.origin}/api/sync.php`, {
        ca: cert,
        method: 'POST',
        headers: { Authorization: `Bearer ${sessionToken}` },
        body: { bills: [wireBill] }
      });
      assert.equal(replayRes.status, 200);

      const snap2 = runPhpSeeder('inspect');
      assert.equal(snap2.products['qa-price-floor'].shop_stocks['shop-1'], 13, 'Replay must NOT double-deduct stock');
      assert.equal(snap2.shop_stock_balances['shop-1:qa-price-floor'], 13);
      assert.equal((snap2.bills || []).filter(b => b.id === queuedBill.id || b.bill_no === queuedBill.billNo).length, 1);
      assert.equal((snap2.sync_operation_receipts || []).filter(r => r.operation_id === queuedBill.operationId).length, 1);
      assert.equal(
        (snap2.stock_movements || []).filter(m => m.movement_type === 'SALE' && m.product_id === 'qa-price-floor' && m.reference_id === queuedBill.id).length,
        1
      );
      assert.deepEqual(pageErrors, []);
      console.log('  PASS  7. Reconnected re-auth synced queued bill ONCE in MySQL with receipt & idempotent replay immunity');
    } finally {
      await app.close();
    }
  }
} finally {
  if (slowServer) {
    slowServer.closeAllConnections?.();
    await new Promise(r => slowServer.close(r));
  }
  if (tlsProxy) await tlsProxy.stop();
  if (phpServer) await phpServer.stop();
  if (cfgTracker.created && fs.existsSync(API_CONFIG_PATH)) {
    fs.unlinkSync(API_CONFIG_PATH);
  }
  if (cfgTracker.created && fs.existsSync(QA_PHP_CREDS_PATH)) {
    fs.unlinkSync(QA_PHP_CREDS_PATH);
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log('\nIntegrated Windows Electron + Real PHP 8.3 + MySQL Verification PASSED (7/7 scenarios).');
