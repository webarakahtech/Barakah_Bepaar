'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { openSqliteDatabase, getSqliteDatabasePath } = require('./driver.cjs');
const { runSqliteMigrations } = require('./migrations.cjs');

const MAX_ROTATED_BACKUPS = 5;
const WATERMARK_FILENAME = 'recovery-watermark.json';

function getRecoveryWatermarkPath(dataDir) {
  return path.join(path.resolve(dataDir), 'database', WATERMARK_FILENAME);
}

function readRecoveryWatermark(dataDir) {
  const p = getRecoveryWatermarkPath(dataDir);
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { unreadable: true, reason: 'INVALID_WATERMARK_OBJECT' };
    }
    return {
      unreadable: false,
      maxOutboxSeq: Number(parsed.maxOutboxSeq || 0),
      billCount: Number(parsed.billCount || 0),
      committedCount: Number(parsed.committedCount || 0),
      receiptCount: Number(parsed.receiptCount || 0),
      unresolvedOperationIds: Array.isArray(parsed.unresolvedOperationIds)
        ? parsed.unresolvedOperationIds.map(String)
        : [],
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
    };
  } catch {
    return { unreadable: true, reason: 'CORRUPT_RECOVERY_WATERMARK' };
  }
}

function captureSqliteWatermark(db, dataDir) {
  if (!db || db.isClosed() || db.isMemory || !dataDir) return null;
  try {
    const seqRow = db.prepare('SELECT COALESCE(MAX(local_seq), 0) AS maxSeq FROM local_outbox').get();
    const billRow = db.prepare('SELECT COUNT(*) AS billCount FROM local_bills').get();
    const committedRow = db
      .prepare("SELECT COUNT(*) AS committedCount FROM local_outbox WHERE status = 'committed'")
      .get();
    const receiptRow = db.prepare('SELECT COUNT(*) AS receiptCount FROM local_sync_receipts').get();
    const unresolvedRows = db
      .prepare(
        "SELECT operation_id FROM local_outbox WHERE status IN ('pending', 'syncing', 'rejected', 'outcome_unknown') ORDER BY local_seq ASC"
      )
      .all();

    const watermark = {
      maxOutboxSeq: Number(seqRow ? seqRow.maxSeq : 0),
      billCount: Number(billRow ? billRow.billCount : 0),
      committedCount: Number(committedRow ? committedRow.committedCount : 0),
      receiptCount: Number(receiptRow ? receiptRow.receiptCount : 0),
      unresolvedOperationIds: unresolvedRows.map((r) => String(r.operation_id)),
      updatedAt: new Date().toISOString()
    };

    const targetPath = getRecoveryWatermarkPath(dataDir);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(watermark, null, 2), 'utf8');
    fs.renameSync(tmpPath, targetPath);
    return watermark;
  } catch {
    return null;
  }
}

function isBackupSafeAgainstWatermark(candidateDb, watermark) {
  if (!watermark) return { safe: true, reason: 'NO_WATERMARK' };
  if (watermark.unreadable) {
    return {
      safe: false,
      reason: watermark.reason || 'CORRUPT_RECOVERY_WATERMARK'
    };
  }
  const seqRow = candidateDb.prepare('SELECT COALESCE(MAX(local_seq), 0) AS maxSeq FROM local_outbox').get();
  const billRow = candidateDb.prepare('SELECT COUNT(*) AS billCount FROM local_bills').get();
  const committedRow = candidateDb
    .prepare("SELECT COUNT(*) AS committedCount FROM local_outbox WHERE status = 'committed'")
    .get();
  const receiptRow = candidateDb.prepare('SELECT COUNT(*) AS receiptCount FROM local_sync_receipts').get();
  const candMaxSeq = Number(seqRow ? seqRow.maxSeq : 0);
  const candBillCount = Number(billRow ? billRow.billCount : 0);
  const candCommittedCount = Number(committedRow ? committedRow.committedCount : 0);
  const candReceiptCount = Number(receiptRow ? receiptRow.receiptCount : 0);

  if (candMaxSeq < watermark.maxOutboxSeq) {
    return {
      safe: false,
      reason: 'STALE_OUTBOX_SEQ',
      candidateMaxSeq: candMaxSeq,
      watermarkMaxSeq: watermark.maxOutboxSeq
    };
  }
  if (candBillCount < watermark.billCount) {
    return {
      safe: false,
      reason: 'MISSING_LOCAL_BILLS',
      candidateBillCount: candBillCount,
      watermarkBillCount: watermark.billCount
    };
  }
  if (candCommittedCount < watermark.committedCount) {
    return {
      safe: false,
      reason: 'MISSING_COMMITTED_TRANSACTIONS',
      candidateCommittedCount: candCommittedCount,
      watermarkCommittedCount: watermark.committedCount
    };
  }
  if (candReceiptCount < watermark.receiptCount) {
    return {
      safe: false,
      reason: 'MISSING_SYNC_RECEIPTS',
      candidateReceiptCount: candReceiptCount,
      watermarkReceiptCount: watermark.receiptCount
    };
  }

  if (watermark.unresolvedOperationIds.length > 0) {
    const candRows = candidateDb.prepare('SELECT operation_id FROM local_outbox').all();
    const candSet = new Set(candRows.map((r) => String(r.operation_id)));
    const missingOps = watermark.unresolvedOperationIds.filter((opId) => !candSet.has(opId));
    if (missingOps.length > 0) {
      return {
        safe: false,
        reason: 'MISSING_UNRESOLVED_OPERATIONS',
        missingOps
      };
    }
  }

  return {
    safe: true,
    candidateMaxSeq: candMaxSeq,
    candidateBillCount: candBillCount,
    candidateCommittedCount: candCommittedCount,
    candidateReceiptCount: candReceiptCount
  };
}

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
    db.checkpoint('TRUNCATE');
    fs.copyFileSync(db.dbPath, tmpPath);
  }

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
    captureSqliteWatermark(db, dataDir);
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

    const watermark = readRecoveryWatermark(dataDir);
    const candidates = listBackupFiles(backupsDir);
    let restored = false;
    let unsafeRejection = null;

    for (const candidatePath of candidates) {
      let testDb = null;
      try {
        testDb = openSqliteDatabase(candidatePath, { ...options, skipWal: true });
        const testCheck = testDb.integrityCheck();
        if (!testCheck.ok) {
          testDb.close();
          testDb = null;
          continue;
        }

        const safety = isBackupSafeAgainstWatermark(testDb, watermark);
        testDb.close();
        testDb = null;

        if (!safety.safe) {
          unsafeRejection = { candidate: path.basename(candidatePath), ...safety };
          continue;
        }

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
        console.warn(
          `[barakah-sqlite] Backup candidate ${candidatePath} skipped:`,
          candidateErr && candidateErr.message ? candidateErr.message : String(candidateErr)
        );
        if (testDb) {
          try { testDb.close(); } catch {}
        }
      }
    }

    if (!restored) {
      if (unsafeRejection) {
        const unsafeErr = new Error(
          `SQLite database failed integrity check and automatic backup restore was aborted (${unsafeRejection.reason}) because backup "${unsafeRejection.candidate}" would lose newer committed transactions. Manual inspection required on ${dbPath}.`
        );
        unsafeErr.code = 'ERR_INCOMPLETE_RECOVERY_UNSAFE';
        unsafeErr.details = unsafeRejection;
        unsafeErr.cause = openErr;
        throw unsafeErr;
      }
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
  db._barakahDataDir = dataDir;
  db._onCommitWatermark = () => captureSqliteWatermark(db, dataDir);
  captureSqliteWatermark(db, dataDir);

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
  captureSqliteWatermark,
  readRecoveryWatermark,
  ensurePerformanceIndexes,
  recoverInterruptedSyncOperations,
  initializeSqliteWithRecovery,
  listBackupFiles
};
