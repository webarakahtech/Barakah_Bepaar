'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { openSqliteDatabase, getSqliteDatabasePath } = require('./driver.cjs');
const { runSqliteMigrations } = require('./migrations.cjs');

const MAX_ROTATED_BACKUPS = 5;

function listBackupFiles(backupsDir) {
  if (!fs.existsSync(backupsDir)) return [];
  return fs
    .readdirSync(backupsDir)
    .filter((f) => /^barakah-backup-.*\.sqlite$/i.test(f))
    .sort((a, b) => b.localeCompare(a)) // newest first
    .map((f) => path.join(backupsDir, f));
}

function pruneOldBackups(backupsDir, keepCount = MAX_ROTATED_BACKUPS) {
  const files = listBackupFiles(backupsDir);
  for (let i = keepCount; i < files.length; i += 1) {
    try {
      fs.unlinkSync(files[i]);
    } catch {
      // Best-effort cleanup
    }
  }
}

function createVerifiedSqliteBackup(db, dataDir, options = {}) {
  if (!db || db.isClosed() || db.isMemory) {
    return { ok: false, reason: 'DB_UNAVAILABLE' };
  }
  const integrity = db.integrityCheck();
  if (!integrity.ok) {
    return { ok: false, reason: 'INTEGRITY_CHECK_FAILED', messages: integrity.messages };
  }

  const backupsDir = path.join(path.resolve(dataDir), 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupsDir, `barakah-backup-${stamp}.sqlite`);
  const tmpPath = `${backupPath}.tmp`;

  try {
    db.checkpoint('TRUNCATE');
    const escapedPath = tmpPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}';`);
  } catch {
    // Fallback atomic file copy when VACUUM INTO is unsupported
    db.checkpoint('TRUNCATE');
    fs.copyFileSync(db.dbPath, tmpPath);
  }

  // Verify the newly created backup file opens and passes quick_check without mutating WAL sidecars
  let verifyDb = null;
  try {
    verifyDb = openSqliteDatabase(tmpPath, { ...options, skipWal: true });
    const backupCheck = verifyDb.integrityCheck();
    verifyDb.close();
    verifyDb = null;
    if (!backupCheck.ok) {
      fs.rmSync(tmpPath, { force: true });
      return { ok: false, reason: 'BACKUP_VERIFICATION_FAILED', messages: backupCheck.messages };
    }
    fs.renameSync(tmpPath, backupPath);
    pruneOldBackups(backupsDir, options.keepCount || MAX_ROTATED_BACKUPS);
    return {
      ok: true,
      backupPath,
      fileName: path.basename(backupPath)
    };
  } catch (err) {
    if (verifyDb) {
      try { verifyDb.close(); } catch {}
    }
    fs.rmSync(tmpPath, { force: true });
    return { ok: false, reason: 'BACKUP_WRITE_FAILED', error: err.message };
  }
}

/**
 * Transitions any outbox rows stranded in 'syncing' during an unexpected crash/SIGKILL
 * into 'outcome_unknown' inside an atomic transaction so startup never loses bills or
 * blind-replays uncertain submissions.
 */
function recoverInterruptedSyncOperations(db) {
  if (!db || db.isClosed()) {
    return { recoveredCount: 0, recoveredOperationIds: [] };
  }

  return db.runInTransaction(() => {
    const stranded = db
      .prepare("SELECT operation_id, op_type FROM local_outbox WHERE status = 'syncing'")
      .all();
    if (!stranded || stranded.length === 0) {
      return { recoveredCount: 0, recoveredOperationIds: [] };
    }

    const nowIso = new Date().toISOString();
    const note = 'Recovered after unexpected shutdown during active sync; verify server receipt before retry.';
    const updOutbox = db.prepare(
      `UPDATE local_outbox
       SET status = 'outcome_unknown', last_error = COALESCE(NULLIF(last_error, ''), ?), updated_at = ?
       WHERE operation_id = ? AND status = 'syncing'`
    );
    const updBill = db.prepare(
      `UPDATE local_bills
       SET sync_status = 'outcome_unknown', updated_at = ?
       WHERE operation_id = ? AND sync_status = 'syncing'`
    );

    const ids = [];
    for (const row of stranded) {
      updOutbox.run(note, nowIso, row.operation_id);
      if (row.op_type === 'pos_bill') {
        updBill.run(nowIso, row.operation_id);
      }
      ids.push(row.operation_id);
    }

    return {
      recoveredCount: ids.length,
      recoveredOperationIds: ids
    };
  }, 'IMMEDIATE');
}

function ensurePerformanceIndexes(db) {
  if (!db || db.isClosed()) return;
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_local_products_name ON local_products(name);
    CREATE INDEX IF NOT EXISTS idx_local_customers_name ON local_customers(name);
    CREATE INDEX IF NOT EXISTS idx_local_bills_created ON local_bills(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_local_outbox_status_shop ON local_outbox(status, shop_id, local_seq);
  `);
}

function initializeSqliteWithRecovery(dataDir, options = {}) {
  const dbPath = options.dbPath || getSqliteDatabasePath(dataDir);
  const backupsDir = path.join(path.resolve(dataDir), 'backups');

  let recoveredFromBackup = false;
  let quarantinedCorruptPath = null;
  let restoredBackupFile = null;
  let db = null;

  try {
    db = openSqliteDatabase(dbPath, options);
    const check = db.integrityCheck();
    if (!check.ok) {
      throw new Error(`SQLite quick_check failed: ${check.messages.join('; ')}`);
    }
  } catch (openErr) {
    if (db) {
      try { db.close(); } catch {}
      db = null;
    }

    // Attempt automatic restoration from newest verified backup
    const candidates = listBackupFiles(backupsDir);
    let restored = false;
    for (const candidatePath of candidates) {
      let testDb = null;
      try {
        testDb = openSqliteDatabase(candidatePath, { ...options, skipWal: true });
        const testCheck = testDb.integrityCheck();
        testDb.close();
        testDb = null;
        if (!testCheck.ok) continue;

        if (fs.existsSync(dbPath)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          quarantinedCorruptPath = `${dbPath}.corrupt-${stamp}`;
          fs.renameSync(dbPath, quarantinedCorruptPath);
          for (const sidecar of ['-wal', '-shm']) {
            if (fs.existsSync(`${dbPath}${sidecar}`)) {
              fs.renameSync(`${dbPath}${sidecar}`, `${quarantinedCorruptPath}${sidecar}`);
            }
          }
        }
        fs.copyFileSync(candidatePath, dbPath);
        restoredBackupFile = path.basename(candidatePath);
        recoveredFromBackup = true;
        restored = true;
        break;
      } catch (candidateErr) {
        console.warn(`[barakah-sqlite] Backup candidate ${candidatePath} skipped:`, candidateErr && candidateErr.message ? candidateErr.message : String(candidateErr));
        if (testDb) {
          try { testDb.close(); } catch {}
        }
      }
    }

    if (!restored) {
      throw openErr;
    }
    db = openSqliteDatabase(dbPath, options);
  }

  const migrationResult = runSqliteMigrations(db, {
    dataDir,
    syncMetaFn: options.syncMetaFn
  });
  ensurePerformanceIndexes(db);
  const syncRecovery = recoverInterruptedSyncOperations(db);
  const walInfo = db.checkpoint('PASSIVE');

  return {
    db,
    dbPath,
    dataDir,
    driverName: db.driverName,
    schemaVersion: migrationResult.schemaVersion,
    appliedMigrations: migrationResult.appliedMigrations,
    recoveredFromBackup,
    restoredBackupFile,
    quarantinedCorruptPath,
    recoveredInterruptedSyncCount: syncRecovery.recoveredCount,
    recoveredInterruptedSyncIds: syncRecovery.recoveredOperationIds,
    walCheckpoint: walInfo,
    close: () => db.close()
  };
}

module.exports = {
  createVerifiedSqliteBackup,
  ensurePerformanceIndexes,
  recoverInterruptedSyncOperations,
  initializeSqliteWithRecovery,
  listBackupFiles
};
