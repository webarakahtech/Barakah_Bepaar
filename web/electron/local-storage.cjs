'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  MAX_SNAPSHOT_BYTES,
  MAX_TXN_BYTES,
  sanitizeSnapshotName,
  resolveWithinDir,
  validateJsonPayload
} = require('./ipc-validation.cjs');

const SCHEMA_VERSION = 1;

const MIGRATION_MANIFEST = Object.freeze([
  {
    version: 1,
    id: '001_phase4_local_data_layout',
    description: 'Initialize isolated userData directories, schema metadata, snapshot store, and JSONL journal foundation.',
    implementedIn: 'phase4'
  },
  {
    version: 2,
    id: '002_phase5_sqlite_core_tables',
    description: 'Planned SQLite schema for offline bills, products cache, customers cache, and sync outbox queue.',
    implementedIn: 'phase5'
  }
]);

const SUBDIRS = Object.freeze(['snapshots', 'transactions', 'database', 'logs', 'backups', 'config']);

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function getSchemaMetaPath(dataDir) {
  return resolveWithinDir(dataDir, path.join('database', 'schema-meta.json'));
}

function getSnapshotsDir(dataDir) {
  return resolveWithinDir(dataDir, 'snapshots');
}

function getTransactionsDir(dataDir) {
  return resolveWithinDir(dataDir, 'transactions');
}

function isDirWritable(dirPath) {
  const probe = path.join(dirPath, `.write-probe-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function initializeLocalDataDir(baseDataDir, options = {}) {
  const resolvedDir = path.resolve(baseDataDir);
  const appVersion = typeof options.appVersion === 'string' ? options.appVersion : '0.0.0';
  const nowIso = new Date().toISOString();

  fs.mkdirSync(resolvedDir, { recursive: true });
  for (const sub of SUBDIRS) {
    fs.mkdirSync(resolveWithinDir(resolvedDir, sub), { recursive: true });
  }

  const metaPath = getSchemaMetaPath(resolvedDir);
  const existing = readJsonSafe(metaPath);
  const previousCleanShutdown = existing ? existing.lastCleanShutdown !== false : true;
  const restartCount = existing && typeof existing.restartCount === 'number' ? existing.restartCount + 1 : 0;

  const meta = {
    schemaVersion: SCHEMA_VERSION,
    engine: 'json-journal-ready-for-sqlite',
    appVersion,
    dataDir: resolvedDir,
    createdAt: existing && typeof existing.createdAt === 'string' ? existing.createdAt : nowIso,
    lastOpenedAt: nowIso,
    lastCleanShutdown: false,
    previousCleanShutdown,
    restartCount,
    migrationsApplied: existing && Array.isArray(existing.migrationsApplied)
      ? existing.migrationsApplied
      : [MIGRATION_MANIFEST[0].id],
    phase5Interfaces: {
      sqliteAdapterReady: true,
      offlineBillingImplemented: false,
      syncEngineImplemented: false,
      plannedTables: ['local_products', 'local_customers', 'local_bills_outbox', 'sync_checkpoints', 'schema_migrations']
    }
  };

  writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));

  return {
    dataDir: resolvedDir,
    writable: isDirWritable(resolvedDir),
    meta
  };
}

function markCleanShutdown(dataDir) {
  try {
    const metaPath = getSchemaMetaPath(dataDir);
    const existing = readJsonSafe(metaPath);
    if (!existing) return false;
    const updated = {
      ...existing,
      lastCleanShutdown: true,
      lastClosedAt: new Date().toISOString()
    };
    writeFileAtomic(metaPath, JSON.stringify(updated, null, 2));
    return true;
  } catch {
    return false;
  }
}

function appendTransactionRecord(dataDir, record) {
  const serializedPayload = validateJsonPayload(record, MAX_TXN_BYTES, 'Transaction');
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const fileName = `journal-${dateStamp}.jsonl`;
  const targetPath = resolveWithinDir(getTransactionsDir(dataDir), fileName);

  const checksum = crypto.createHash('sha256').update(serializedPayload, 'utf8').digest('hex').slice(0, 16);
  const envelope = JSON.stringify({
    recordedAt: now.toISOString(),
    schemaVersion: SCHEMA_VERSION,
    checksum,
    payload: JSON.parse(serializedPayload)
  });

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.appendFileSync(targetPath, `${envelope}\n`, 'utf8');

  return {
    ok: true,
    file: fileName
  };
}

function saveSnapshot(dataDir, rawName, payload) {
  const safeName = sanitizeSnapshotName(rawName);
  const serialized = validateJsonPayload(payload, MAX_SNAPSHOT_BYTES, 'Snapshot');
  const targetPath = resolveWithinDir(getSnapshotsDir(dataDir), safeName);
  writeFileAtomic(targetPath, serialized);
  return {
    ok: true,
    file: safeName
  };
}

function listSnapshots(dataDir) {
  const dir = getSnapshotsDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((entry) => entry.toLowerCase().endsWith('.json') && !entry.startsWith('.'))
    .sort((a, b) => a.localeCompare(b));
}

function readSnapshot(dataDir, rawName) {
  const safeName = sanitizeSnapshotName(rawName);
  const targetPath = resolveWithinDir(getSnapshotsDir(dataDir), safeName);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Snapshot not found: ${safeName}`);
  }
  const content = fs.readFileSync(targetPath, 'utf8');
  return JSON.parse(content);
}

function getDatabaseReadiness(dataDir) {
  const meta = readJsonSafe(getSchemaMetaPath(dataDir));
  const applied = new Set(meta && Array.isArray(meta.migrationsApplied) ? meta.migrationsApplied : []);
  const pendingMigrations = MIGRATION_MANIFEST.filter((m) => !applied.has(m.id));
  return {
    schemaVersion: meta ? meta.schemaVersion : 0,
    engine: meta ? meta.engine : 'uninitialized',
    restartCount: meta ? meta.restartCount : 0,
    previousCleanShutdown: meta ? meta.previousCleanShutdown : true,
    appliedMigrations: Array.from(applied),
    pendingMigrations: pendingMigrations.map((m) => ({
      version: m.version,
      id: m.id,
      implementedIn: m.implementedIn
    })),
    offlineBillingImplemented: false,
    syncEngineImplemented: false
  };
}

function getDiagnostic(dataDir, info = {}) {
  const snapshots = listSnapshots(dataDir);
  return {
    app: info.app || 'BarakahBepaar',
    version: info.version || '0.0.0',
    platform: process.platform,
    electronVersion: process.versions.electron || 'not-in-electron',
    nodeVersion: process.versions.node,
    bridgePort: typeof info.bridgePort === 'number' ? info.bridgePort : null,
    dataDir: path.resolve(dataDir),
    dataDirWritable: isDirWritable(dataDir),
    snapshotCount: snapshots.length,
    uptimeSeconds: Math.floor(process.uptime())
  };
}

module.exports = {
  SCHEMA_VERSION,
  MIGRATION_MANIFEST,
  SUBDIRS,
  initializeLocalDataDir,
  markCleanShutdown,
  appendTransactionRecord,
  saveSnapshot,
  listSnapshots,
  readSnapshot,
  getDatabaseReadiness,
  getDiagnostic
};
