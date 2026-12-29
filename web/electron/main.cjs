'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, Menu, shell, session, dialog } = require('electron');
const {
  isAllowedSendChannel,
  isAllowedExternalUrl,
  isSameOriginUrl,
  sanitizeLogPayload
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
  getDatabaseReadiness,
  getDiagnostic
} = require('./local-storage.cjs');
const { createBridgeServer } = require('./bridge-server.cjs');

const APP_NAME = 'BarakahBepaar';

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
let dataDir = null;
let allowedOrigin = null;
let isShuttingDown = false;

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

  ipcMain.handle('barakah:db:get-readiness', (event) => {
    assertTrustedIpc(event);
    return getDatabaseReadiness(dataDir);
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
}

function createMainWindow(startUrl, isDevMode) {
  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    minWidth: 1024,
    minHeight: 640,
    title: `Barakah Bepaar Retail Management v${APP_VERSION}`,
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

  // Deny unexpected browser permission requests by default
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });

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
      dataDir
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
