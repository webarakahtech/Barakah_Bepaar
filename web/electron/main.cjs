'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, Menu, shell, session, dialog } = require('electron');
const {
  isAllowedSendChannel,
  isAllowedExternalUrl,
  isSameOriginUrl,
  sanitizeLogPayload,
  validateAuthScope,
  validateOutboxListFilters,
  validateSyncCheckpointsQuery,
  validateCatalogSnapshotPayload,
  validateRecordLocalBillArgs,
  validateBrowserMigrationArgs,
  validateOperationIdArg,
  validateEnqueueDeltaOpArgs,
  validateTransitionOutboxArgs,
  validateRecordServerReceiptArgs,
  validateUpdateCheckpointArgs,
  validateApplyPullChangesArgs,
  validateBackendConfigArgs,
  validatePrintReceiptJob,
  validateCashDrawerRequest
} = require('./ipc-validation.cjs');
const {
  initializeLocalDataDir,
  markCleanShutdown,
  appendTransactionRecord,
  saveSnapshot,
  listSnapshots,
  readSnapshot,
  updatePendingOperationsState,
  getOriginLockStatus,
  syncSqliteReadinessMeta,
  getDatabaseReadiness,
  getDiagnostic
} = require('./local-storage.cjs');
const {
  initializeSqliteWithRecovery,
  createVerifiedSqliteBackup,
  captureSqliteWatermark,
  listBackupFiles
} = require('./sqlite/recovery.cjs');
const {
  configureHardwareEnvironment,
  listPrinters,
  printThermalReceipt,
  openCashDrawer,
  getSimulationConfig,
  setSimulationConfig,
  registerCommittedCashInvoice,
  setDesktopAuthSession
} = require('./hardware.cjs');
const {
  upsertCatalogSnapshot,
  getLocalCatalogSnapshot,
  enqueueDeltaOperation,
  applyCatalogPullChanges,
  listOutboxForActor,
  transitionOutboxStatus,
  recordServerReceipt,
  updateSyncCheckpoint,
  getSyncCheckpointsForActor,
  getOutboxCounts,
  getBrowserMigrationCutoverStatus,
  isLegacyOperationMigrated
} = require('./sqlite/store.cjs');
const { recordLocalBillTransaction } = require('./sqlite/transactions.cjs');
const {
  planBrowserOutboxMigration,
  migrateBrowserOutboxToSqlite
} = require('./sqlite/migration-browser.cjs');
const { createBridgeServer, getBackendConfigStatus, writeBackendConfig } = require('./bridge-server.cjs');

const APP_NAME = 'BarakahBepaar';
const APP_USER_MODEL_ID = 'com.barakahtech.bepaar.desktop';
const USE_DEFAULT_PROD_BACKEND = process.env.BARAKAH_DISABLE_DEFAULT_BACKEND !== '1';

if (typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

if (typeof process.env.BARAKAH_USER_DATA_DIR === 'string' && process.env.BARAKAH_USER_DATA_DIR.trim()) {
  app.setPath('userData', path.resolve(process.env.BARAKAH_USER_DATA_DIR.trim()));
}

function readAppVersion() {
  const candidates = [
    path.resolve(__dirname, '../package.desktop.json'),
    path.resolve(__dirname, '../package.json')
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {
      // Fallback to next candidate
    }
  }
  return '1.20.7';
}

const APP_VERSION = readAppVersion();
process.env.BARAKAH_APP_VERSION = APP_VERSION;

let mainWindow = null;
let bridgeHandle = null;
let sqliteStore = null;
let dataDir = null;
let allowedOrigin = null;
let isShuttingDown = false;

function requireSqliteDb() {
  if (!sqliteStore || !sqliteStore.db || sqliteStore.db.isClosed()) {
    throw new Error('Local SQLite database is not initialized.');
  }
  return sqliteStore.db;
}

function syncOutboxMetaCounts({ isStartup = false } = {}) {
  if (!dataDir || !sqliteStore || !sqliteStore.db || sqliteStore.db.isClosed()) return;
  const counts = getOutboxCounts(sqliteStore.db);
  const unresolvedSqlite =
    Number(counts.pendingCount || 0) +
    Number(counts.syncingCount || 0) +
    Number(counts.rejectedCount || 0) +
    Number(counts.outcomeUnknownCount || 0);
  const cutover = getBrowserMigrationCutoverStatus(sqliteStore.db);
  const lockStatus = getOriginLockStatus(dataDir);
  const preserveStartupLock = isStartup && lockStatus.hasUnresolvedOperations && unresolvedSqlite === 0;
  if (!preserveStartupLock && (unresolvedSqlite > 0 || cutover.cutoverActive || !lockStatus.hasUnresolvedOperations)) {
    updatePendingOperationsState(dataDir, {
      pendingCount: counts.pendingCount + counts.syncingCount,
      rejectedCount: counts.rejectedCount,
      outcomeUnknownCount: counts.outcomeUnknownCount
    });
  }
  captureSqliteWatermark(sqliteStore.db, dataDir);
}

function isTrustedSender(event) {
  if (!event || !event.senderFrame || !allowedOrigin) return false;
  return isSameOriginUrl(event.senderFrame.url, allowedOrigin);
}

function assertTrustedIpc(event) {
  if (!isTrustedSender(event)) {
    throw new Error('Unauthorized IPC sender origin.');
  }
}

function buildAppMenu(isDevMode) {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => mainWindow?.reload()
        },
        {
          label: 'Restart Application',
          click: () => {
            app.relaunch();
            app.quit();
          }
        },
        { type: 'separator' },
        {
          label: 'Open Local Data Folder',
          click: () => {
            if (dataDir) shell.openPath(dataDir);
          }
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(isDevMode ? [{ type: 'separator' }, { role: 'toggleDevTools' }] : [])
      ]
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'close' }
      ]
    }
  ];

  return Menu.buildFromTemplate(template);
}

function registerIpcHandlers() {
  // Window controls (used by MdiShell.tsx & LoginScreen.tsx)
  ipcMain.on('barakah:window-minimize', (event) => {
    if (!isTrustedSender(event)) return;
    mainWindow?.minimize();
  });

  ipcMain.on('barakah:window-toggle-maximize', (event) => {
    if (!isTrustedSender(event)) return;
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.on('barakah:window-close', (event) => {
    if (!isTrustedSender(event)) return;
    mainWindow?.close();
  });

  // Allowlisted fire-and-forget messages (window.electronApp.send)
  ipcMain.on('barakah:log', (event, data) => {
    if (!isTrustedSender(event) || !isAllowedSendChannel('barakah:log')) return;
    const message = sanitizeLogPayload(data);
    console.info(`[renderer] ${message}`);
  });

  ipcMain.on('barakah:window-ready', (event) => {
    if (!isTrustedSender(event) || !isAllowedSendChannel('barakah:window-ready')) return;
    mainWindow?.webContents.send('barakah:status', {
      ready: true,
      version: APP_VERSION,
      bridgePort: bridgeHandle ? bridgeHandle.port : null
    });
  });

  ipcMain.on('barakah:request-restart', (event) => {
    if (!isTrustedSender(event) || !isAllowedSendChannel('barakah:request-restart')) return;
    app.relaunch();
    app.quit();
  });

  // Validated local filesystem / storage bridge (window.barakahFs)
  ipcMain.handle('barakah:fs:get-bridge-port', (event) => {
    assertTrustedIpc(event);
    return bridgeHandle ? bridgeHandle.port : null;
  });

  ipcMain.handle('barakah:fs:get-data-dir', (event) => {
    assertTrustedIpc(event);
    return dataDir;
  });

  ipcMain.handle('barakah:fs:open-data-folder', async (event) => {
    assertTrustedIpc(event);
    if (!dataDir) return { ok: false, path: '' };
    const errMessage = await shell.openPath(dataDir);
    return { ok: errMessage === '', path: dataDir };
  });

  ipcMain.handle('barakah:fs:append-transaction', (event, record) => {
    assertTrustedIpc(event);
    return appendTransactionRecord(dataDir, record);
  });

  ipcMain.handle('barakah:fs:save-snapshot', (event, name, payload) => {
    assertTrustedIpc(event);
    return saveSnapshot(dataDir, name, payload);
  });

  ipcMain.handle('barakah:fs:list-snapshots', (event) => {
    assertTrustedIpc(event);
    return listSnapshots(dataDir);
  });

  ipcMain.handle('barakah:fs:read-snapshot', (event, name) => {
    assertTrustedIpc(event);
    return readSnapshot(dataDir, name);
  });

  ipcMain.handle('barakah:fs:get-diagnostic', (event) => {
    assertTrustedIpc(event);
    return getDiagnostic(dataDir, {
      app: APP_NAME,
      version: APP_VERSION,
      bridgePort: bridgeHandle ? bridgeHandle.port : null
    });
  });

  ipcMain.handle('barakah:fs:get-backend-config', (event) => {
    assertTrustedIpc(event);
    return getBackendConfigStatus(dataDir, { useDefaultProductionBackend: USE_DEFAULT_PROD_BACKEND });
  });

  ipcMain.handle('barakah:fs:save-backend-config', (event, payload) => {
    assertTrustedIpc(event);
    const validated = validateBackendConfigArgs(payload);
    const status = writeBackendConfig(dataDir, {
      ...validated,
      useDefaultProductionBackend: USE_DEFAULT_PROD_BACKEND
    });
    if (bridgeHandle && typeof bridgeHandle.reloadBackendConfig === 'function') {
      bridgeHandle.reloadBackendConfig();
    }
    return status;
  });

  ipcMain.handle('barakah:db:get-readiness', (event) => {
    assertTrustedIpc(event);
    return getDatabaseReadiness(dataDir);
  });

  ipcMain.handle('barakah:db:get-sync-checkpoints', (event, scope, filters) => {
    assertTrustedIpc(event);
    const validated = validateSyncCheckpointsQuery(scope, filters);
    return getSyncCheckpointsForActor(requireSqliteDb(), validated.scope, validated.filters);
  });

  ipcMain.handle('barakah:db:list-outbox', (event, scope, filters) => {
    assertTrustedIpc(event);
    const validScope = validateAuthScope(scope);
    const validFilters = validateOutboxListFilters(filters);
    return listOutboxForActor(requireSqliteDb(), validScope, validFilters);
  });

  ipcMain.handle('barakah:db:upsert-catalog-snapshot', (event, snapshot) => {
    assertTrustedIpc(event);
    const validSnapshot = validateCatalogSnapshotPayload(snapshot);
    return upsertCatalogSnapshot(requireSqliteDb(), validSnapshot);
  });

  ipcMain.handle('barakah:db:record-local-bill', (event, scope, billPayload) => {
    assertTrustedIpc(event);
    const validated = validateRecordLocalBillArgs(scope, billPayload);
    const result = recordLocalBillTransaction(requireSqliteDb(), validated.scope, validated.billPayload);
    syncOutboxMetaCounts();
    return result;
  });

  ipcMain.handle('barakah:db:plan-browser-migration', (event, snapshot, options) => {
    assertTrustedIpc(event);
    const validated = validateBrowserMigrationArgs(snapshot, options);
    return planBrowserOutboxMigration(requireSqliteDb(), dataDir, validated.snapshot, validated.options);
  });

  ipcMain.handle('barakah:db:execute-browser-migration', (event, snapshot, options) => {
    assertTrustedIpc(event);
    const validated = validateBrowserMigrationArgs(snapshot, options);
    const result = migrateBrowserOutboxToSqlite(requireSqliteDb(), dataDir, validated.snapshot, validated.options);
    syncOutboxMetaCounts();
    return result;
  });

  ipcMain.handle('barakah:db:get-browser-migration-cutover-status', (event) => {
    assertTrustedIpc(event);
    return getBrowserMigrationCutoverStatus(requireSqliteDb());
  });

  ipcMain.handle('barakah:db:is-legacy-operation-migrated', (event, operationId) => {
    assertTrustedIpc(event);
    const validOpId = validateOperationIdArg(operationId);
    return isLegacyOperationMigrated(requireSqliteDb(), validOpId);
  });

  ipcMain.handle('barakah:db:get-catalog-snapshot', (event, scope) => {
    assertTrustedIpc(event);
    const validScope = validateAuthScope(scope);
    return getLocalCatalogSnapshot(requireSqliteDb(), validScope);
  });

  ipcMain.handle('barakah:db:enqueue-delta-op', (event, scope, opSpec) => {
    assertTrustedIpc(event);
    const validated = validateEnqueueDeltaOpArgs(scope, opSpec);
    const result = enqueueDeltaOperation(requireSqliteDb(), validated.scope, validated.opSpec);
    syncOutboxMetaCounts();
    return result;
  });

  ipcMain.handle('barakah:db:transition-outbox-status', (event, scope, operationId, nextStatus, meta) => {
    assertTrustedIpc(event);
    const validated = validateTransitionOutboxArgs(scope, operationId, nextStatus, meta);
    const result = transitionOutboxStatus(
      requireSqliteDb(),
      validated.scope,
      validated.operationId,
      validated.nextStatus,
      validated.meta
    );
    syncOutboxMetaCounts();
    return result;
  });

  ipcMain.handle('barakah:db:record-server-receipt', (event, scope, receipt) => {
    assertTrustedIpc(event);
    const validated = validateRecordServerReceiptArgs(scope, receipt);
    const result = recordServerReceipt(requireSqliteDb(), validated.scope, validated.receipt);
    syncOutboxMetaCounts();
    return result;
  });

  ipcMain.handle('barakah:db:update-sync-checkpoint', (event, scope, checkpoint) => {
    assertTrustedIpc(event);
    const validated = validateUpdateCheckpointArgs(scope, checkpoint);
    return updateSyncCheckpoint(requireSqliteDb(), validated.scope, validated.checkpoint);
  });

  ipcMain.handle('barakah:db:get-outbox-counts', (event, scope) => {
    assertTrustedIpc(event);
    const validScope = scope ? validateAuthScope(scope) : null;
    return getOutboxCounts(requireSqliteDb(), validScope);
  });

  ipcMain.handle('barakah:db:apply-pull-changes', (event, scope, pullData) => {
    assertTrustedIpc(event);
    const validated = validateApplyPullChangesArgs(scope, pullData);
    return applyCatalogPullChanges(requireSqliteDb(), validated.scope, validated.pullData);
  });

  ipcMain.handle('barakah:origin:get-status', (event) => {
    assertTrustedIpc(event);
    return getOriginLockStatus(dataDir);
  });

  ipcMain.handle('barakah:origin:report-outbox', (event, counts) => {
    assertTrustedIpc(event);
    if (!counts || typeof counts !== 'object') {
      throw new Error('Outbox counts payload must be an object.');
    }
    return updatePendingOperationsState(dataDir, counts);
  });

  ipcMain.handle('barakah:db:get-recovery-status', (event) => {
    assertTrustedIpc(event);
    const db = requireSqliteDb();
    const backups = dataDir ? listBackupFiles(path.join(dataDir, 'backups')).map((p) => path.basename(p)) : [];
    return {
      ok: true,
      integrity: db.integrityCheck(),
      pragmas: db.getPragmaSnapshot(),
      recoveredFromBackup: Boolean(sqliteStore && sqliteStore.recoveredFromBackup),
      restoredBackupFile: sqliteStore ? sqliteStore.restoredBackupFile || null : null,
      recoveredInterruptedSyncCount: sqliteStore ? Number(sqliteStore.recoveredInterruptedSyncCount || 0) : 0,
      recoveredInterruptedSyncIds: sqliteStore ? sqliteStore.recoveredInterruptedSyncIds || [] : [],
      backupCount: backups.length,
      latestBackup: backups[0] || null
    };
  });

  ipcMain.handle('barakah:db:create-backup', (event) => {
    assertTrustedIpc(event);
    return createVerifiedSqliteBackup(requireSqliteDb(), dataDir);
  });

  ipcMain.handle('barakah:hw:list-printers', (event) => {
    assertTrustedIpc(event);
    return listPrinters(event.sender);
  });

  ipcMain.handle('barakah:hw:print-receipt', (event, job) => {
    assertTrustedIpc(event);
    const validJob = validatePrintReceiptJob(job || {});
    return printThermalReceipt(
      { BrowserWindow, webContents: event.sender, dataDir },
      validJob
    );
  });

  ipcMain.handle('barakah:hw:open-cash-drawer', (event, request) => {
    assertTrustedIpc(event);
    const validReq = validateCashDrawerRequest(request);
    const db = sqliteStore && sqliteStore.db && !sqliteStore.db.isClosed() ? sqliteStore.db : null;
    return openCashDrawer({ webContents: event.sender, dataDir, sqliteDb: db }, validReq);
  });

  ipcMain.handle('barakah:hw:get-simulation', (event) => {
    assertTrustedIpc(event);
    return getSimulationConfig();
  });

  ipcMain.handle('barakah:hw:set-simulation', (event, cfg) => {
    assertTrustedIpc(event);
    return setSimulationConfig(cfg || {});
  });
}

function resolveWindowIconPath() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'icon.ico') : '',
    path.resolve(__dirname, '../build/icon.ico'),
    path.resolve(__dirname, '../public/icon-512x512.png')
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function createMainWindow(startUrl, isDevMode) {
  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    minWidth: 1024,
    minHeight: 640,
    title: `Barakah Bepaar Retail Management v${APP_VERSION}`,
    icon: resolveWindowIconPath(),
    backgroundColor: '#3A6EA5',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false
    }
  });

  // Restrict external navigation and popup creation
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!isSameOriginUrl(url, allowedOrigin)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        shell.openExternal(url).catch(() => {});
      }
    }
  });

  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  win.once('ready-to-show', () => {
    win.show();
    if (isDevMode) {
      win.webContents.openDevTools({ mode: 'detach' });
    }
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  win.loadURL(startUrl).catch((err) => {
    dialog.showErrorBox(
      'Barakah Bepaar — Launch Error',
      `Failed to load desktop interface from ${startUrl}.\n\n${err && err.message ? err.message : String(err)}`
    );
  });

  return win;
}

async function bootstrap() {
  const devUrl = process.env.BARAKAH_DEV_URL ? process.env.BARAKAH_DEV_URL.trim() : '';
  const isDevMode = Boolean(devUrl && !app.isPackaged);

  // Separate user data strictly from application installation files
  const userDataRoot = path.join(app.getPath('userData'), 'barakah-data');
  const initResult = initializeLocalDataDir(userDataRoot, { appVersion: APP_VERSION });
  dataDir = initResult.dataDir;
  configureHardwareEnvironment({ isPackaged: app.isPackaged, dataDir });
  sqliteStore = initializeSqliteWithRecovery(dataDir, { syncMetaFn: syncSqliteReadinessMeta });
  syncOutboxMetaCounts({ isStartup: true });

  // Clear stale ServiceWorker/CacheStorage/HTTP caches across version upgrades while preserving
  // localStorage, IndexedDB (offline grants/keys), and barakah-data SQLite storage.
  try {
    await session.defaultSession.clearStorageData({
      storages: ['serviceworkers', 'cachestorage']
    });
    await session.defaultSession.clearCache();
  } catch {
    // Best-effort cache cleanup
  }

  // Deny unexpected browser permission requests by default
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });

  const handleBridgeApiResponse = ({ pathname, requestPathWithQuery, status, requestJson, responseJson }) => {
    if (pathname === '/api/auth.php') {
      if (status === 401) {
        setDesktopAuthSession({ authenticated: false });
        return;
      }
      if (status >= 200 && status < 300 && responseJson && responseJson.ok !== false) {
        if (requestPathWithQuery.includes('action=logout') || responseJson.loggedOut) {
          setDesktopAuthSession({ authenticated: false });
        } else if (responseJson.user && typeof responseJson.user === 'object') {
          setDesktopAuthSession({
            authenticated: true,
            username: responseJson.user.username,
            role: responseJson.user.role,
            shopId: responseJson.user.shopId
          });
        }
      }
      return;
    }

    if (status < 200 || status >= 300 || !responseJson || responseJson.ok === false) {
      return;
    }

    if (pathname === '/api/pos_bill.php' && requestJson && typeof requestJson === 'object') {
      registerCommittedCashInvoice(
        {
          ...requestJson,
          billNo: responseJson.billNo || requestJson.billNo
        },
        'api_pos_bill'
      );
      return;
    }

    if (pathname === '/api/sync.php' && requestJson && typeof requestJson === 'object') {
      if (Array.isArray(requestJson.bills)) {
        const syncedIds = new Set(Array.isArray(responseJson.syncedBillIds) ? responseJson.syncedBillIds.map(String) : []);
        const syncedOps = new Set(
          Array.isArray(responseJson.syncedOperations)
            ? responseJson.syncedOperations.map((o) => String(o && (o.operationId || o.id || '')))
            : []
        );
        for (const bill of requestJson.bills) {
          if (!bill || typeof bill !== 'object') continue;
          if (syncedIds.has(String(bill.id)) || (bill.operationId && syncedOps.has(String(bill.operationId)))) {
            registerCommittedCashInvoice(bill, 'api_sync_batch');
          }
        }
      }
      if (Array.isArray(requestJson.operations)) {
        const committedOpIds = new Set();
        if (Array.isArray(responseJson.committedOperationIds)) {
          responseJson.committedOperationIds.forEach((id) => committedOpIds.add(String(id)));
        }
        if (Array.isArray(responseJson.syncedOperations)) {
          responseJson.syncedOperations.forEach((o) => committedOpIds.add(String(o && (o.operationId || o.id || ''))));
        }
        if (Array.isArray(responseJson.results)) {
          for (const resItem of responseJson.results) {
            if (resItem && (resItem.ok === true || resItem.status === 'committed' || resItem.alreadyCommitted) && resItem.operationId) {
              committedOpIds.add(String(resItem.operationId));
            }
          }
        }
        for (const op of requestJson.operations) {
          if (!op || op.opType !== 'pos_bill' || !op.payload) continue;
          if (committedOpIds.size === 0 || committedOpIds.has(String(op.operationId))) {
            registerCommittedCashInvoice({ ...op.payload, operationId: op.operationId }, 'api_sync_push');
          }
        }
      }
    }
  };

  let startUrl;
  if (isDevMode) {
    const parsedDev = new URL(devUrl);
    allowedOrigin = parsedDev.origin;
    startUrl = devUrl;
  } else {
    const distDir = path.resolve(__dirname, '../dist');
    bridgeHandle = await createBridgeServer({
      distDir,
      appName: APP_NAME,
      appVersion: APP_VERSION,
      dataDir,
      useDefaultProductionBackend: USE_DEFAULT_PROD_BACKEND,
      onApiResponse: handleBridgeApiResponse
    });
    allowedOrigin = bridgeHandle.origin;
    startUrl = `${bridgeHandle.origin}/`;
  }

  Menu.setApplicationMenu(buildAppMenu(isDevMode));
  registerIpcHandlers();
  mainWindow = createMainWindow(startUrl, isDevMode);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow(startUrl, isDevMode);
    }
  });
}

async function shutdownCleanly() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  if (sqliteStore) {
    try {
      if (dataDir && sqliteStore.db && !sqliteStore.db.isClosed()) {
        createVerifiedSqliteBackup(sqliteStore.db, dataDir);
      }
      sqliteStore.close();
    } catch {
      // Best-effort SQLite backup & close
    }
    sqliteStore = null;
  }
  if (dataDir) {
    markCleanShutdown(dataDir);
  }
  if (bridgeHandle) {
    try {
      await bridgeHandle.close();
    } catch {
      // Best-effort shutdown
    }
    bridgeHandle = null;
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(bootstrap).catch((err) => {
    const code = err && err.code ? ` (${err.code})` : '';
    console.error(`[barakah-desktop] Startup failed${code}:`, err && err.message ? err.message : String(err));
    if (process.env.BARAKAH_HEADLESS_TEST !== '1') {
      dialog.showErrorBox(
        'Barakah Bepaar — Startup Failure',
        err && err.message ? err.message : String(err)
      );
    }
    app.exit(1);
  });

  app.on('before-quit', () => {
    void shutdownCleanly();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
