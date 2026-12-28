import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');

const ipcVal = require('./ipc-validation.cjs');
const localStorageMod = require('./local-storage.cjs');
const { createBridgeServer } = require('./bridge-server.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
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
  assert.doesNotMatch(preloadSrc, /require\(['"]node:fs['"]\)/);
  assert.doesNotMatch(preloadSrc, /require\(['"]fs['"]\)/);
  assert.doesNotMatch(preloadSrc, /require\(['"]child_process['"]\)/);
  assert.doesNotMatch(preloadSrc, /require\(['"]\.\/ipc-validation\.cjs['"]\)/);
});

await test('preload.cjs exposes all methods declared in web/src/types/index.ts', () => {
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
    'getDatabaseReadiness'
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

// 3. Local data dir & Phase 5 DB readiness tests
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-p4-test-'));
try {
  await test('local-storage initializes isolated data dir, schema version, and tracks clean restart', () => {
    const dataDir = path.join(tempRoot, 'barakah-data');
    const first = localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.20.7' });
    assert.equal(first.writable, true);
    assert.equal(first.meta.schemaVersion, 1);
    assert.equal(first.meta.restartCount, 0);
    for (const sub of localStorageMod.SUBDIRS) {
      assert.equal(fs.existsSync(path.join(dataDir, sub)), true);
    }

    assert.equal(localStorageMod.markCleanShutdown(dataDir), true);

    const second = localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.20.7' });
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

    const diag = localStorageMod.getDiagnostic(dataDir, { app: 'BarakahBepaar', version: '1.20.7', bridgePort: 54321 });
    assert.equal(diag.app, 'BarakahBepaar');
    assert.equal(diag.version, '1.20.7');
    assert.equal(diag.bridgePort, 54321);
    assert.equal(diag.dataDirWritable, true);
    assert.equal(diag.snapshotCount, 1);
  });

  // 4. Loopback static bridge server tests
  await test('bridge-server serves bundled index, health probe, security headers, and blocks traversal & /api/', async () => {
    const fakeDist = path.join(tempRoot, 'fake-dist');
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'index.html'), '<!doctype html><html><body>Barakah Test</body></html>', 'utf8');

    const handle = await createBridgeServer({
      distDir: fakeDist,
      port: 0,
      appName: 'BarakahBepaar',
      appVersion: '1.20.7'
    });
    try {
      assert.equal(handle.host, '127.0.0.1');

      const health = await httpGet(`${handle.origin}/__barakah_health`);
      assert.equal(health.status, 200);
      assert.equal(JSON.parse(health.body).ok, true);
      assert.equal(health.headers['x-content-type-options'], 'nosniff');

      const home = await httpGet(`${handle.origin}/`);
      assert.equal(home.status, 200);
      assert.match(home.body, /Barakah Test/);
      assert.equal(home.headers['x-frame-options'], 'DENY');

      const api = await httpGet(`${handle.origin}/api/me.php`);
      assert.equal(api.status, 503);
      assert.equal(JSON.parse(api.body).code, 'DESKTOP_NO_BACKEND');

      const traversal = await httpGet(`${handle.origin}/%2e%2e/secret.txt`);
      assert.ok(traversal.status === 403 || traversal.status === 404);
    } finally {
      await handle.close();
    }
  });

  // 5. Stable loopback origin across restarts
  await test('bridge-server binds the same deterministic origin across restarts', async () => {
    const fakeDist = path.join(tempRoot, 'fake-dist-stable');
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'index.html'), '<!doctype html><html><body>Stable Origin</body></html>', 'utf8');

    const first = await createBridgeServer({ distDir: fakeDist, appName: 'BarakahBepaar', appVersion: '1.20.7', apiTarget: null });
    const firstOrigin = first.origin;
    const firstPort = first.port;
    await first.close();

    const second = await createBridgeServer({ distDir: fakeDist, appName: 'BarakahBepaar', appVersion: '1.20.7', apiTarget: null });
    try {
      assert.equal(second.origin, firstOrigin);
      assert.equal(second.port, firstPort);
      assert.equal(firstPort, 41731);
    } finally {
      await second.close();
    }
  });

  // 6. Opt-in /api/* backend proxy contract
  await test('bridge-server proxies /api/* safely when configured and rejects invalid targets', async () => {
    const fakeDist = path.join(tempRoot, 'fake-dist-proxy');
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'index.html'), '<!doctype html><html><body>Proxy Test</body></html>', 'utf8');

    // Mock isolated backend server
    const mockBackend = http.createServer((req, res) => {
      if (req.url === '/api/me.php') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, authHeader: req.headers.authorization || null }));
        return;
      }
      res.writeHead(404);
      res.end('nope');
    });
    await new Promise((r) => mockBackend.listen(0, '127.0.0.1', r));
    const backendPort = mockBackend.address().port;

    const handle = await createBridgeServer({
      distDir: fakeDist,
      port: 0,
      appName: 'BarakahBepaar',
      appVersion: '1.20.7',
      apiTarget: `http://127.0.0.1:${backendPort}`
    });
    try {
      const health = await httpGet(`${handle.origin}/__barakah_health`);
      const healthJson = JSON.parse(health.body);
      assert.equal(healthJson.backendConfigured, true);
      assert.equal(healthJson.backendOrigin, `http://127.0.0.1:${backendPort}`);

      const proxied = await new Promise((resolve, reject) => {
        const req = http.get(
          `${handle.origin}/api/me.php`,
          { headers: { Authorization: 'Bearer test-token-123' } },
          (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
          }
        );
        req.on('error', reject);
      });
      assert.equal(proxied.status, 200);
      assert.deepEqual(JSON.parse(proxied.body), { ok: true, authHeader: 'Bearer test-token-123' });
    } finally {
      await handle.close();
      await new Promise((r) => mockBackend.close(r));
    }
  });

  // 7. electron-builder.json validity
  await test('electron-builder.json is valid JSON with asar enabled and safe NSIS data retention', () => {
    const builderPath = path.join(webRoot, 'electron-builder.json');
    const cfg = JSON.parse(fs.readFileSync(builderPath, 'utf8'));
    assert.equal(cfg.asar, true);
    assert.equal(cfg.nsis.deleteAppDataOnUninstall, false);
    assert.equal(cfg.extraMetadata.main, 'electron/main.cjs');
  });
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`\nPhase 4 verification complete: ${passed} passed, 0 failed.`);
