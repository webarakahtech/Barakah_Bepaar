import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');

const ipcVal = require('./ipc-validation.cjs');
const localStorageMod = require('./local-storage.cjs');
const bridgeMod = require('./bridge-server.cjs');
const { createBridgeServer, validateApiTarget, isSafeRedirectLocation, PRIMARY_BRIDGE_PORT, getBackendConfigStatus, writeBackendConfig } = bridgeMod;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

// Canonical ASN.1 DER INTEGER value normalization (strips redundant leading 0x00, preserves [0], pads 0x00 iff MSB set)
function normalizeDerIntBytes(buf) {
  let start = 0;
  while (start < buf.length && buf[start] === 0) {
    start += 1;
  }
  let b = buf.subarray(start);
  if (b.length === 0) {
    return Buffer.from([0]);
  }
  if ((b[0] & 0x80) !== 0) {
    return Buffer.concat([Buffer.from([0]), b]);
  }
  return Buffer.from(b);
}

// Minimal DER/PEM self-signed X.509 certificate generator (pure Node crypto, cross-platform)
function generateSelfSignedCert(commonName = '127.0.0.1', options = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });

  const derLen = (len) => {
    if (len < 128) return Buffer.from([len]);
    const bytes = [];
    let n = len;
    while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tag = (t, buf) => Buffer.concat([Buffer.from([t]), derLen(buf.length), buf]);
  const seq = (...parts) => tag(0x30, Buffer.concat(parts));
  const set = (...parts) => tag(0x31, Buffer.concat(parts));
  const oid = (bytes) => tag(0x06, Buffer.from(bytes));
  const intBuf = (buf) => tag(0x02, normalizeDerIntBytes(buf));
  const utf8 = (s) => tag(0x0c, Buffer.from(s, 'utf8'));
  const utc = (d) => tag(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'));
  const bitStr = (buf) => tag(0x03, Buffer.concat([Buffer.from([0]), buf]));

  const serialBytes = options.serialBytes
    ? Buffer.from(options.serialBytes)
    : (() => {
        const rnd = crypto.randomBytes(8);
        rnd[0] &= 0x7f;
        if (rnd.every((byte) => byte === 0)) {
          rnd[rnd.length - 1] = 1;
        }
        return rnd;
      })();

  const sha256RsaAlg = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), tag(0x05, Buffer.alloc(0)));
  const name = seq(set(seq(oid([0x55, 0x04, 0x03]), utf8(commonName))));
  const now = new Date();
  const later = new Date(now.getTime() + 24 * 3600 * 1000);
  const sanExt = seq(
    oid([0x55, 0x1d, 0x11]),
    tag(0x04, seq(tag(0x87, Buffer.from([127, 0, 0, 1])), tag(0x82, Buffer.from('localhost', 'ascii'))))
  );
  const tbs = seq(
    tag(0xa0, intBuf(Buffer.from([2]))), // v3
    intBuf(serialBytes),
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

console.log('Running Barakah Bepaar Phase 4 Electron Foundation verification...\n');

// 1. Security defaults static audit
await test('main.cjs enforces contextIsolation, nodeIntegration=false, sandbox=true, webSecurity=true', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  assert.match(mainSrc, /contextIsolation\s*:\s*true/);
  assert.match(mainSrc, /nodeIntegration\s*:\s*false/);
  assert.match(mainSrc, /sandbox\s*:\s*true/);
  assert.match(mainSrc, /webSecurity\s*:\s*true/);
  assert.match(mainSrc, /allowRunningInsecureContent\s*:\s*false/);
  assert.match(mainSrc, /setWindowOpenHandler/);
  assert.match(mainSrc, /will-navigate/);
  assert.match(mainSrc, /will-attach-webview/);
  assert.match(mainSrc, /requestSingleInstanceLock/);
  assert.match(mainSrc, /setPermissionRequestHandler/);
});

await test('preload.cjs uses contextBridge without exposing raw Node/fs/ipcRenderer', () => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('isElectron',\s*true\)/);
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('electronAPI'/);
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('electronApp'/);
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('barakahFs'/);
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('barakahDb'/);
  assert.doesNotMatch(preloadSrc, /require\(['"]node:fs['"]\)/);
  assert.doesNotMatch(preloadSrc, /require\(['"]fs['"]\)/);
  assert.doesNotMatch(preloadSrc, /require\(['"]child_process['"]\)/);
  assert.doesNotMatch(preloadSrc, /require\(['"]\.\/ipc-validation\.cjs['"]\)/);
});

await test('preload.cjs exposes all methods declared in web/src/types/index.ts plus origin lock controls', () => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
  const expectedMethods = [
    'minimizeWindow',
    'toggleMaximizeWindow',
    'closeWindow',
    'getBridgePort',
    'getDataDir',
    'openDataFolder',
    'appendTransaction',
    'saveSnapshot',
    'listSnapshots',
    'readSnapshot',
    'getDiagnostic',
    'getDatabaseReadiness',
    'getOriginLockStatus',
    'reportOutboxStatus',
    'getReadiness',
    'getSyncCheckpoints',
    'listOutbox',
    'upsertCatalogSnapshot',
    'recordLocalBill',
    'planBrowserMigration',
    'executeBrowserMigration',
    'getBrowserMigrationCutoverStatus',
    'isLegacyOperationMigrated'
  ];
  for (const m of expectedMethods) {
    assert.ok(preloadSrc.includes(`${m}:`), `Missing method in preload.cjs: ${m}`);
  }
});

// 2. IPC validation tests
await test('sanitizeSnapshotName allows safe names and rejects traversal/reserved names', () => {
  assert.equal(ipcVal.sanitizeSnapshotName('daily-backup_2026'), 'daily-backup_2026.json');
  assert.equal(ipcVal.sanitizeSnapshotName('pos.snapshot.json'), 'pos.snapshot.json');
  assert.throws(() => ipcVal.sanitizeSnapshotName('../secret'));
  assert.throws(() => ipcVal.sanitizeSnapshotName('a/b'));
  assert.throws(() => ipcVal.sanitizeSnapshotName('a\\b'));
  assert.throws(() => ipcVal.sanitizeSnapshotName('CON'));
  assert.throws(() => ipcVal.sanitizeSnapshotName(''));
  assert.throws(() => ipcVal.sanitizeSnapshotName('x'.repeat(120)));
});

await test('resolveWithinDir blocks directory traversal', () => {
  const tmpBase = path.join(os.tmpdir(), 'barakah-phase4-traversal');
  const okPath = ipcVal.resolveWithinDir(tmpBase, 'snapshots/test.json');
  assert.ok(okPath.startsWith(path.resolve(tmpBase)));
  assert.throws(() => ipcVal.resolveWithinDir(tmpBase, '../outside.json'));
});

await test('channel allowlists and URL checks behave safely', () => {
  assert.equal(ipcVal.isAllowedSendChannel('barakah:log'), true);
  assert.equal(ipcVal.isAllowedSendChannel('barakah:exec-shell'), false);
  assert.equal(ipcVal.isAllowedReceiveChannel('barakah:status'), true);
  assert.equal(ipcVal.isAllowedReceiveChannel('barakah:arbitrary'), false);
  assert.equal(ipcVal.isAllowedExternalUrl('https://barakahtech.example'), true);
  assert.equal(ipcVal.isAllowedExternalUrl('javascript:alert(1)'), false);
  assert.equal(ipcVal.isAllowedExternalUrl('file:///C:/Windows/System32'), false);
  assert.equal(ipcVal.isSameOriginUrl('http://127.0.0.1:4123/index.html', 'http://127.0.0.1:4123'), true);
  assert.equal(ipcVal.isSameOriginUrl('https://evil.example/', 'http://127.0.0.1:4123'), false);
});

// 3. Backend target HTTPS / loopback / redirect security validation
await test('validateApiTarget enforces HTTPS for non-loopback, rejects credentials/unsafe schemes, and gates loopback HTTP', () => {
  assert.equal(validateApiTarget('https://pos.barakahtech.example').valid, true);
  assert.equal(validateApiTarget('http://pos.barakahtech.example').reason, 'HTTPS_REQUIRED_FOR_NON_LOOPBACK');
  assert.equal(validateApiTarget('http://192.168.1.50:8080').reason, 'HTTPS_REQUIRED_FOR_NON_LOOPBACK');
  assert.equal(validateApiTarget('http://127.0.0.1:4173', { allowLoopbackHttp: false }).reason, 'LOOPBACK_HTTP_NOT_PERMITTED');
  assert.equal(validateApiTarget('http://127.0.0.1:4173', { allowLoopbackHttp: true }).valid, true);
  assert.equal(validateApiTarget('https://127.0.0.1:8443', { allowLoopbackHttp: false }).valid, true);
  assert.equal(validateApiTarget('https://user:pass@pos.barakahtech.example').reason, 'EMBEDDED_CREDENTIALS_FORBIDDEN');
  assert.equal(validateApiTarget('file:///C:/api').reason, 'UNSAFE_SCHEME');
  assert.equal(validateApiTarget('javascript:alert(1)').reason, 'UNSAFE_SCHEME');

  const base = new URL('https://pos.barakahtech.example');
  assert.equal(isSafeRedirectLocation('/api/v2/me.php', base, false), true);
  assert.equal(isSafeRedirectLocation('http://pos.barakahtech.example/api/me.php', base, false), false);
  assert.equal(isSafeRedirectLocation('https://evil.example/steal', base, false), false);
  assert.equal(isSafeRedirectLocation('https://u:p@pos.barakahtech.example/', base, false), false);
});

// 4. Local data dir, Phase 5 DB readiness & origin lock tests
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-p4-test-'));
try {
  await test('local-storage initializes isolated data dir, schema version, and tracks clean restart', () => {
    const dataDir = path.join(tempRoot, 'barakah-data');
    const first = localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    assert.equal(first.writable, true);
    assert.equal(first.meta.schemaVersion, 1);
    assert.equal(first.meta.restartCount, 0);
    for (const sub of localStorageMod.SUBDIRS) {
      assert.equal(fs.existsSync(path.join(dataDir, sub)), true);
    }

    assert.equal(localStorageMod.markCleanShutdown(dataDir), true);

    const second = localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    assert.equal(second.meta.restartCount, 1);
    assert.equal(second.meta.previousCleanShutdown, true);

    const readiness = localStorageMod.getDatabaseReadiness(dataDir);
    assert.equal(readiness.schemaVersion, 1);
    assert.equal(readiness.offlineBillingImplemented, false);
    assert.equal(readiness.syncEngineImplemented, false);
    assert.ok(readiness.pendingMigrations.some((m) => m.id === '002_phase5_sqlite_core_tables'));
  });

  await test('snapshots save/list/read atomically and reject invalid names', () => {
    const dataDir = path.join(tempRoot, 'barakah-data');
    const saved = localStorageMod.saveSnapshot(dataDir, 'phase4-smoke', { total: 42, ok: true });
    assert.equal(saved.ok, true);
    assert.equal(saved.file, 'phase4-smoke.json');
    const list = localStorageMod.listSnapshots(dataDir);
    assert.deepEqual(list, ['phase4-smoke.json']);
    const loaded = localStorageMod.readSnapshot(dataDir, 'phase4-smoke');
    assert.deepEqual(loaded, { total: 42, ok: true });
    assert.throws(() => localStorageMod.saveSnapshot(dataDir, '../escape', { x: 1 }));
  });

  await test('appendTransactionRecord appends JSONL with checksum and getDiagnostic matches contract', () => {
    const dataDir = path.join(tempRoot, 'barakah-data');
    const res = localStorageMod.appendTransactionRecord(dataDir, { billNo: 'TEST-001', amount: 100 });
    assert.equal(res.ok, true);
    assert.match(res.file, /^journal-\d{4}-\d{2}-\d{2}\.jsonl$/);
    const journalPath = path.join(dataDir, 'transactions', res.file);
    const line = fs.readFileSync(journalPath, 'utf8').trim();
    const parsed = JSON.parse(line);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(typeof parsed.checksum, 'string');
    assert.equal(parsed.payload.billNo, 'TEST-001');

    const diag = localStorageMod.getDiagnostic(dataDir, { app: 'BarakahBepaar', version: '1.21.0', bridgePort: PRIMARY_BRIDGE_PORT });
    assert.equal(diag.app, 'BarakahBepaar');
    assert.equal(diag.version, '1.21.0');
    assert.equal(diag.bridgePort, PRIMARY_BRIDGE_PORT);
    assert.equal(diag.dataDirWritable, true);
    assert.equal(diag.snapshotCount, 1);
  });

  // 5. Unconfigured /api/auth.php blocks localhost bypass, /api/* returns 503, traversal blocked
  await test('bridge-server blocks unconfigured /api/auth.php (403) and /api/* (503) with security headers', async () => {
    const fakeDist = path.join(tempRoot, 'fake-dist');
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'index.html'), '<!doctype html><html><body>Barakah Test</body></html>', 'utf8');

    const handle = await createBridgeServer({
      distDir: fakeDist,
      port: 0,
      appName: 'BarakahBepaar',
      appVersion: '1.21.0',
      apiTarget: null
    });
    try {
      const health = await httpGet(`${handle.origin}/__barakah_health`);
      assert.equal(health.status, 200);
      assert.equal(JSON.parse(health.body).ok, true);
      assert.equal(health.headers['x-content-type-options'], 'nosniff');

      const authRes = await httpGet(`${handle.origin}/api/auth.php?action=login`);
      assert.equal(authRes.status, 403);
      assert.equal(JSON.parse(authRes.body).code, 'DESKTOP_BACKEND_REQUIRED');

      const api = await httpGet(`${handle.origin}/api/me.php`);
      assert.equal(api.status, 503);
      assert.equal(JSON.parse(api.body).code, 'DESKTOP_NO_BACKEND');

      const traversal = await httpGet(`${handle.origin}/%2e%2e/secret.txt`);
      assert.ok(traversal.status === 403 || traversal.status === 404);
    } finally {
      await handle.close();
    }
  });

  // 6. Port collision fails safely & origin switch blocked while unresolved ops exist
  await test('bridge-server fails safely on port collision and blocks origin change when unresolved ops exist', async () => {
    const fakeDist = path.join(tempRoot, 'fake-dist-collision');
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'index.html'), '<!doctype html><html><body>Locked Origin</body></html>', 'utf8');

    const collisionDataDir = path.join(tempRoot, 'collision-data');
    localStorageMod.initializeLocalDataDir(collisionDataDir, { appVersion: '1.21.0' });

    // Hold a dynamic port to simulate collision deterministically
    const blocker = http.createServer((_q, s) => s.end('occupied'));
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const occupiedPort = blocker.address().port;

    try {
      await assert.rejects(
        () => createBridgeServer({ distDir: fakeDist, port: occupiedPort, dataDir: collisionDataDir }),
        (err) => err && err.code === 'BRIDGE_PORT_COLLISION'
      );
    } finally {
      await new Promise((r) => blocker.close(r));
    }

    // Lock origin on occupiedPort, record 1 unresolved op, then try switching port -> must fail!
    const first = await createBridgeServer({ distDir: fakeDist, port: occupiedPort, dataDir: collisionDataDir });
    await first.close();
    localStorageMod.updatePendingOperationsState(collisionDataDir, { pendingCount: 1, rejectedCount: 0, outcomeUnknownCount: 0 });

    await assert.rejects(
      () => createBridgeServer({ distDir: fakeDist, port: occupiedPort + 1, dataDir: collisionDataDir }),
      (err) => err && err.code === 'ORIGIN_SWITCH_BLOCKED_UNRESOLVED_OPS'
    );
  });

  // 7. TLS certificate verification & insecure upstream redirect blocking
  await test('bridge-server enforces TLS certificate verification and blocks insecure redirects', async () => {
    const fakeDist = path.join(tempRoot, 'fake-dist-tls');
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'index.html'), '<!doctype html><html><body>TLS Test</body></html>', 'utf8');

    const { cert, key } = generateSelfSignedCert('127.0.0.1');
    const tlsBackend = https.createServer({ cert, key }, (req, res) => {
      if (req.url === '/api/me.php') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tls: true, authHeader: req.headers.authorization || null }));
        return;
      }
      if (req.url === '/api/redirect-evil') {
        res.writeHead(302, { Location: 'http://evil.example/phish' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => tlsBackend.listen(0, '127.0.0.1', r));
    const tlsPort = tlsBackend.address().port;

    // 7a. Untrusted self-signed cert without CA must FAIL TLS verification
    const untrustedBridge = await createBridgeServer({
      distDir: fakeDist,
      port: 0,
      apiTarget: `https://127.0.0.1:${tlsPort}`
    });
    try {
      const failRes = await httpGet(`${untrustedBridge.origin}/api/me.php`);
      assert.equal(failRes.status, 502);
      assert.equal(JSON.parse(failRes.body).code, 'DESKTOP_TLS_VERIFICATION_FAILED');
    } finally {
      await untrustedBridge.close();
    }

  // 7b. Trusted CA cert succeeds and preserves auth headers, while blocking insecure 302 redirect
    const trustedBridge = await createBridgeServer({
      distDir: fakeDist,
      port: 0,
      apiTarget: `https://127.0.0.1:${tlsPort}`,
      caCert: cert
    });
    try {
      const okRes = await httpGet(`${trustedBridge.origin}/api/me.php`, { Authorization: 'Bearer tls-token-ok' });
      assert.equal(okRes.status, 200);
      assert.deepEqual(JSON.parse(okRes.body), { ok: true, tls: true, authHeader: 'Bearer tls-token-ok' });

      const redirRes = await httpGet(`${trustedBridge.origin}/api/redirect-evil`);
      assert.equal(redirRes.status, 502);
      assert.equal(JSON.parse(redirRes.body).code, 'DESKTOP_INSECURE_REDIRECT');
    } finally {
      await trustedBridge.close();
      await new Promise((r) => tlsBackend.close(r));
    }
  });

  // 7c. Regression test for canonical DER INTEGER serial encoding (OpenSSL 3.5+ / Node 22.24.0 ERR_OSSL_ASN1_ILLEGAL_PADDING)
  await test('DER INTEGER normalization handles serial edge bytes (0x00, 0x00 0x05, 0x00 0xff, 0x80 0x01) with X509Certificate & TLS', async () => {
    assert.deepEqual(normalizeDerIntBytes(Buffer.from([0x00])), Buffer.from([0x00]));
    assert.deepEqual(normalizeDerIntBytes(Buffer.from([0x00, 0x05])), Buffer.from([0x05]));
    assert.deepEqual(normalizeDerIntBytes(Buffer.from([0x00, 0xff])), Buffer.from([0x00, 0xff]));
    assert.deepEqual(normalizeDerIntBytes(Buffer.from([0x80, 0x01])), Buffer.from([0x00, 0x80, 0x01]));

    const edgeCases = [
      { bytes: [0x00], expectedSerialHex: '00' },
      { bytes: [0x00, 0x05], expectedSerialHex: '05' },
      { bytes: [0x00, 0xff], expectedSerialHex: 'FF' },
      { bytes: [0x80, 0x01], expectedSerialHex: '8001' }
    ];

    const fakeDistEdge = path.join(tempRoot, 'fake-dist-tls-edge');
    fs.mkdirSync(fakeDistEdge, { recursive: true });
    fs.writeFileSync(path.join(fakeDistEdge, 'index.html'), '<!doctype html><html><body>TLS Edge</body></html>', 'utf8');

    for (const edge of edgeCases) {
      const { cert, key } = generateSelfSignedCert('127.0.0.1', { serialBytes: edge.bytes });
      const x509 = new crypto.X509Certificate(cert);
      assert.equal(x509.serialNumber.replace(/^0+/, '') || '00', edge.expectedSerialHex.replace(/^0+/, '') || '00');

      const tlsServer = https.createServer({ cert, key }, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, serial: x509.serialNumber }));
      });
      await new Promise((r) => tlsServer.listen(0, '127.0.0.1', r));
      const port = tlsServer.address().port;

      const untrusted = await createBridgeServer({
        distDir: fakeDistEdge,
        port: 0,
        apiTarget: `https://127.0.0.1:${port}`
      });
      try {
        const failRes = await httpGet(`${untrusted.origin}/api/me.php`);
        assert.equal(failRes.status, 502);
        assert.equal(JSON.parse(failRes.body).code, 'DESKTOP_TLS_VERIFICATION_FAILED');
      } finally {
        await untrusted.close();
      }

      const trusted = await createBridgeServer({
        distDir: fakeDistEdge,
        port: 0,
        apiTarget: `https://127.0.0.1:${port}`,
        caCert: cert
      });
      try {
        const okRes = await httpGet(`${trusted.origin}/api/me.php`);
        assert.equal(okRes.status, 200);
        assert.equal(JSON.parse(okRes.body).ok, true);
      } finally {
        await trusted.close();
        await new Promise((r) => tlsServer.close(r));
      }
    }
  });

  // 8. electron-builder.json validity & Phase 7 Windows branding assets
  await test('electron-builder.json is valid JSON with asar enabled, safe NSIS data retention, and Phase 7 assets', () => {
    const builderPath = path.join(webRoot, 'electron-builder.json');
    const cfg = JSON.parse(fs.readFileSync(builderPath, 'utf8'));
    assert.equal(cfg.asar, true);
    assert.equal(cfg.nsis.deleteAppDataOnUninstall, false);
    assert.equal(cfg.nsis.createDesktopShortcut, true);
    assert.equal(cfg.nsis.createStartMenuShortcut, true);
    assert.equal(cfg.nsis.oneClick, false);
    assert.equal(cfg.extraMetadata.main, 'electron/main.cjs');
    assert.equal(cfg.extraMetadata.productName, 'Barakah Bepaar');
    for (const rel of ['build/icon.ico', 'build/icon.png', 'build/installerHeader.bmp', 'build/installerSidebar.bmp', 'build/installer.nsh']) {
      assert.ok(fs.existsSync(path.join(webRoot, rel)), `Missing Phase 7 asset: ${rel}`);
    }
    const nshSrc = fs.readFileSync(path.join(webRoot, 'build/installer.nsh'), 'utf8');
    assert.doesNotMatch(nshSrc, /IfFileExists\s+.*\s+\+\d+/, 'installer.nsh must use LogicLib ${If} ${FileExists} instead of brittle relative opcode jumps');
    assert.match(nshSrc, /\$\{If\}\s+\$\{FileExists\}/);
    const mainSrc = fs.readFileSync(path.join(webRoot, 'electron/main.cjs'), 'utf8');
    assert.match(mainSrc, /clearStorageData\(\{\s*storages:\s*\['serviceworkers',\s*'cachestorage'\]\s*\}\)/);
  });

  // 9. Phase 7 backend-config IPC validation & live reload without origin switch
  await test('writeBackendConfig validates HTTPS, blocks switch with unresolved ops, and hot-reloads bridge', async () => {
    const fakeDistP7 = path.join(tempRoot, 'fake-dist-phase7');
    const cfgDataDir = path.join(tempRoot, 'data-phase7-cfg');
    fs.mkdirSync(fakeDistP7, { recursive: true });
    fs.writeFileSync(path.join(fakeDistP7, 'index.html'), '<!doctype html><html><body>Phase 7</body></html>', 'utf8');
    localStorageMod.initializeLocalDataDir(cfgDataDir, { appVersion: '1.21.1' });

    assert.throws(() => ipcVal.validateBackendConfigArgs({ apiTarget: 'https://x.test', sql: 'SELECT 1' }), /disallowed field/);
    assert.throws(() => writeBackendConfig(cfgDataDir, { apiTarget: 'http://retail.example.com' }), /https:\/\//i);
    assert.throws(() => writeBackendConfig(cfgDataDir, { apiTarget: 'https://user:pass@retail.example.com' }), /credentials/i);

    const bridge = await createBridgeServer({ distDir: fakeDistP7, dataDir: cfgDataDir, port: 0 });
    try {
      const beforeHealth = await httpGet(`${bridge.origin}/__barakah_health`);
      assert.equal(JSON.parse(beforeHealth.body).backendConfigured, false);

      const saved = writeBackendConfig(cfgDataDir, { apiTarget: 'https://pos-a.example.com/api-root/' });
      assert.equal(saved.configured, true);
      assert.equal(saved.apiTarget, 'https://pos-a.example.com/api-root');
      const reloaded = bridge.reloadBackendConfig();
      assert.equal(reloaded.origin, 'https://pos-a.example.com');

      const afterHealth = await httpGet(`${bridge.origin}/__barakah_health`);
      const healthJson = JSON.parse(afterHealth.body);
      assert.equal(healthJson.backendConfigured, true);
      assert.equal(healthJson.backendOrigin, 'https://pos-a.example.com');

      localStorageMod.updatePendingOperationsState(cfgDataDir, { pendingCount: 2 });
      assert.throws(
        () => writeBackendConfig(cfgDataDir, { apiTarget: 'https://pos-b.example.com' }),
        /unresolved offline transaction/i
      );
      const sameOriginUpdate = writeBackendConfig(cfgDataDir, { apiTarget: 'https://pos-a.example.com/v2' });
      assert.equal(sameOriginUpdate.apiTarget, 'https://pos-a.example.com/v2');
    } finally {
      await bridge.close();
    }
  });

  // 10. CR-04 default production HTTPS backend & unresolved-ops lock on default origin
  await test('CR-04 packaged desktop defaults to production HTTPS origin and locks origin switch with unresolved ops', async () => {
    const defDataDir = path.join(tempRoot, 'cr04-default-backend');
    const fakeDistCr04 = path.join(tempRoot, 'fake-dist-cr04');
    fs.mkdirSync(defDataDir, { recursive: true });
    fs.mkdirSync(fakeDistCr04, { recursive: true });
    fs.writeFileSync(path.join(fakeDistCr04, 'index.html'), '<!doctype html><html><body>CR04</body></html>', 'utf8');
    localStorageMod.initializeLocalDataDir(defDataDir, { appVersion: '1.22.0' });
    const bridge = await createBridgeServer({
      distDir: fakeDistCr04,
      appName: 'BarakahBepaarTest',
      appVersion: '1.22.0',
      dataDir: defDataDir,
      port: 0,
      useDefaultProductionBackend: true
    });
    try {
      const defStatus = getBackendConfigStatus(defDataDir, { useDefaultProductionBackend: true });
      assert.equal(defStatus.configured, true);
      assert.equal(defStatus.origin, 'https://bepaar.barakahtechnologies.com');
      assert.equal(defStatus.source, 'default');

      const healthRes = await httpGet(`${bridge.origin}/__barakah_health`);
      const healthJson = JSON.parse(healthRes.body);
      assert.equal(healthJson.backendConfigured, true);
      assert.equal(healthJson.backendOrigin, 'https://bepaar.barakahtechnologies.com');

      localStorageMod.updatePendingOperationsState(defDataDir, { pendingCount: 1 });
      assert.throws(
        () =>
          writeBackendConfig(defDataDir, {
            apiTarget: 'https://other-branch.example.com',
            useDefaultProductionBackend: true
          }),
        /unresolved offline transaction/i
      );

      localStorageMod.updatePendingOperationsState(defDataDir, { pendingCount: 0 });
      const overrideStatus = writeBackendConfig(defDataDir, {
        apiTarget: 'https://custom-branch.example.com',
        useDefaultProductionBackend: true
      });
      assert.equal(overrideStatus.origin, 'https://custom-branch.example.com');
      assert.equal(overrideStatus.source, 'config/backend.json');
    } finally {
      await bridge.close();
    }
  });
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`\nPhase 4 verification complete: ${passed} passed, 0 failed.`);
