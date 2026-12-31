'use strict';

const { SQLITE_MIGRATIONS, SQLITE_SCHEMA_VERSION, EXPECTED_CORE_TABLES } = require('./schema.cjs');

function getAppliedMigrations(db) {
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (!hasTable) {
    return [];
  }
  return db
    .prepare('SELECT version, id, checksum, applied_at FROM schema_migrations ORDER BY version ASC')
    .all();
}

function runSqliteMigrations(db, options = {}) {
  if (!db) {
    throw new Error('Database handle is required to run migrations.');
  }

  const appliedList = db.runInTransaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const existingRows = db
      .prepare('SELECT version, id, checksum, applied_at FROM schema_migrations ORDER BY version ASC')
      .all();
    const existingByVersion = new Map(existingRows.map((r) => [Number(r.version), r]));

    const newlyApplied = [];
    for (const migration of SQLITE_MIGRATIONS) {
      const prior = existingByVersion.get(migration.version);
      if (prior) {
        if (prior.id !== migration.id || prior.checksum !== migration.checksum) {
          const err = new Error(
            `Migration checksum/id mismatch for version ${migration.version} (${migration.id}).`
          );
          err.code = 'ERR_MIGRATION_CHECKSUM_MISMATCH';
          throw err;
        }
        continue;
      }

      db.exec(migration.sql);
      const nowIso = new Date().toISOString();
      db.prepare(
        'INSERT INTO schema_migrations (version, id, checksum, applied_at) VALUES (?, ?, ?, ?)'
      ).run(migration.version, migration.id, migration.checksum, nowIso);
      newlyApplied.push(migration.id);
    }

    const finalRows = db
      .prepare('SELECT version, id, checksum, applied_at FROM schema_migrations ORDER BY version ASC')
      .all();

    return {
      newlyApplied,
      appliedRows: finalRows
    };
  }, 'IMMEDIATE');

  if (options.dataDir && typeof options.syncMetaFn === 'function') {
    options.syncMetaFn(options.dataDir, {
      schemaVersion: SQLITE_SCHEMA_VERSION,
      driverName: db.driverName,
      dbPath: db.dbPath,
      appliedMigrations: appliedList.appliedRows.map((r) => r.id),
      offlineBillingImplemented: true
    });
  }

  return {
    schemaVersion: SQLITE_SCHEMA_VERSION,
    newlyApplied: appliedList.newlyApplied,
    appliedMigrations: appliedList.appliedRows
  };
}

function getSqliteSchemaStatus(db) {
  const appliedRows = getAppliedMigrations(db);
  const appliedSet = new Set(appliedRows.map((r) => r.id));
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  const tableSet = new Set(tables);
  const missingTables = EXPECTED_CORE_TABLES.filter((t) => !tableSet.has(t));
  const pendingMigrations = SQLITE_MIGRATIONS.filter((m) => !appliedSet.has(m.id)).map((m) => ({
    version: m.version,
    id: m.id
  }));
  return {
    schemaVersion: appliedRows.length > 0 ? Number(appliedRows[appliedRows.length - 1].version) : 0,
    appliedMigrations: appliedRows,
    pendingMigrations,
    tables,
    missingTables
  };
}

module.exports = {
  getAppliedMigrations,
  runSqliteMigrations,
  getSqliteSchemaStatus
};
