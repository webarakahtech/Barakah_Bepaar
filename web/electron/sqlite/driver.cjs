'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveWithinDir } = require('../ipc-validation.cjs');

const SQLITE_DB_RELATIVE_PATH = path.join('database', 'barakah.sqlite');

function getSqliteDatabasePath(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('dataDir must be a non-empty string.');
  }
  return resolveWithinDir(dataDir, SQLITE_DB_RELATIVE_PATH);
}

function loadSqliteBackend(options = {}) {
  const forced = options.preferDriver;
  const loader = typeof options._require === 'function' ? options._require : require;

  const tryNodeSqlite = () => {
    try {
      const mod = loader('node:sqlite');
      if (mod && typeof mod.DatabaseSync === 'function') {
        return { name: 'node:sqlite', DatabaseSync: mod.DatabaseSync };
      }
    } catch {
      // Fallback to better-sqlite3
    }
    return null;
  };

  const tryBetterSqlite3 = () => {
    try {
      const BetterSqlite3 = loader('better-sqlite3');
      if (typeof BetterSqlite3 === 'function') {
        return { name: 'better-sqlite3', BetterSqlite3 };
      }
    } catch {
      // Unavailable
    }
    return null;
  };

  let backend = null;
  if (forced === 'better-sqlite3') {
    backend = tryBetterSqlite3();
  } else if (forced === 'node:sqlite') {
    backend = tryNodeSqlite();
  } else {
    backend = tryNodeSqlite() || tryBetterSqlite3();
  }

  if (!backend) {
    const err = new Error(
      'No supported SQLite driver available (checked built-in node:sqlite and better-sqlite3).'
    );
    err.code = 'SQLITE_DRIVER_UNAVAILABLE';
    throw err;
  }
  return backend;
}

function toPlainRow(row) {
  if (!row || typeof row !== 'object') return row;
  return Object.assign({}, row);
}

function normalizeRunResult(res) {
  if (!res || typeof res !== 'object') {
    return { changes: 0, lastInsertRowid: 0 };
  }
  return {
    changes: Number(res.changes ?? 0),
    lastInsertRowid: Number(res.lastInsertRowid ?? 0)
  };
}

function wrapStatement(stmt) {
  return {
    run: (...params) => normalizeRunResult(stmt.run(...params)),
    get: (...params) => {
      const row = stmt.get(...params);
      return row === undefined ? undefined : toPlainRow(row);
    },
    all: (...params) => {
      const rows = stmt.all(...params);
      return Array.isArray(rows) ? rows.map(toPlainRow) : [];
    }
  };
}

function openSqliteDatabase(dbPath, options = {}) {
  const isMemory = dbPath === ':memory:';
  const resolvedPath = isMemory ? ':memory:' : path.resolve(dbPath);
  if (!isMemory) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const backend = loadSqliteBackend(options);
  const rawDb = backend.name === 'node:sqlite'
    ? new backend.DatabaseSync(resolvedPath)
    : new backend.BetterSqlite3(resolvedPath);

  let closed = false;
  let txDepth = 0;

  const ensureOpen = () => {
    if (closed) {
      throw new Error('SQLite database handle is closed.');
    }
  };

  // Configure durable WAL, memory cache & strict integrity PRAGMAs; close handle if setup fails
  try {
    if (!isMemory && !options.skipWal) {
      rawDb.exec('PRAGMA journal_mode = WAL;');
    }
    rawDb.exec('PRAGMA synchronous = FULL;');
    rawDb.exec('PRAGMA foreign_keys = ON;');
    rawDb.exec('PRAGMA busy_timeout = 5000;');
    rawDb.exec('PRAGMA cache_size = -16384;');
    rawDb.exec('PRAGMA temp_store = MEMORY;');
  } catch (setupErr) {
    try {
      rawDb.close();
    } catch {
      // Best-effort handle cleanup
    }
    throw setupErr;
  }

  const adapter = {
    driverName: backend.name,
    dbPath: resolvedPath,
    isMemory,

    exec(sql) {
      ensureOpen();
      return rawDb.exec(sql);
    },

    prepare(sql) {
      ensureOpen();
      return wrapStatement(rawDb.prepare(sql));
    },

    pragma(name) {
      ensureOpen();
      const row = rawDb.prepare(`PRAGMA ${name}`).get();
      return row ? toPlainRow(row) : undefined;
    },

    getPragmaSnapshot() {
      ensureOpen();
      const jm = rawDb.prepare('PRAGMA journal_mode').get();
      const sync = rawDb.prepare('PRAGMA synchronous').get();
      const fk = rawDb.prepare('PRAGMA foreign_keys').get();
      const bt = rawDb.prepare('PRAGMA busy_timeout').get();
      return {
        journalMode: jm ? Object.values(jm)[0] : null,
        synchronous: sync ? Number(Object.values(sync)[0]) : null,
        foreignKeys: fk ? Number(Object.values(fk)[0]) : null,
        busyTimeout: bt ? Number(Object.values(bt)[0]) : null
      };
    },

    runInTransaction(fn, mode = 'IMMEDIATE') {
      ensureOpen();
      if (typeof fn !== 'function') {
        throw new TypeError('runInTransaction requires a callback function.');
      }
      const upperMode = String(mode || 'IMMEDIATE').toUpperCase();
      if (!['DEFERRED', 'IMMEDIATE', 'EXCLUSIVE'].includes(upperMode)) {
        throw new Error(`Unsupported transaction mode: ${upperMode}`);
      }

      if (txDepth > 0) {
        const spName = `sp_barakah_${txDepth}`;
        rawDb.exec(`SAVEPOINT ${spName};`);
        txDepth += 1;
        try {
          const result = fn(adapter);
          rawDb.exec(`RELEASE SAVEPOINT ${spName};`);
          return result;
        } catch (err) {
          try {
            rawDb.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
            rawDb.exec(`RELEASE SAVEPOINT ${spName};`);
          } catch {
            // Preserve original error
          }
          throw err;
        } finally {
          txDepth -= 1;
        }
      }

      rawDb.exec(`BEGIN ${upperMode};`);
      txDepth = 1;
      try {
        const result = fn(adapter);
        rawDb.exec('COMMIT;');
        return result;
      } catch (err) {
        try {
          rawDb.exec('ROLLBACK;');
        } catch {
          // Preserve original error
        }
        throw err;
      } finally {
        txDepth = 0;
      }
    },

    checkpoint(mode = 'PASSIVE') {
      ensureOpen();
      if (isMemory) return null;
      const upper = String(mode || 'PASSIVE').toUpperCase();
      if (!['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(upper)) {
        throw new Error(`Invalid WAL checkpoint mode: ${upper}`);
      }
      const row = rawDb.prepare(`PRAGMA wal_checkpoint(${upper})`).get();
      return row ? toPlainRow(row) : null;
    },

    integrityCheck() {
      ensureOpen();
      const rows = rawDb.prepare('PRAGMA quick_check').all();
      const messages = rows.map((r) => String(Object.values(r)[0] || ''));
      return {
        ok: messages.length === 1 && messages[0].toLowerCase() === 'ok',
        messages
      };
    },

    isClosed() {
      return closed;
    },

    close() {
      if (closed) return;
      try {
        if (!isMemory) {
          try {
            rawDb.exec('PRAGMA wal_checkpoint(PASSIVE);');
          } catch {
            // Best-effort checkpoint on close
          }
        }
        rawDb.close();
      } finally {
        closed = true;
      }
    }
  };

  return adapter;
}

module.exports = {
  SQLITE_DB_RELATIVE_PATH,
  getSqliteDatabasePath,
  loadSqliteBackend,
  openSqliteDatabase
};
