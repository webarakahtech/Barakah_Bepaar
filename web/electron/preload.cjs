'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Allowlists are duplicated inline because sandboxed preload scripts cannot require local modules.
const ALLOWED_SEND_CHANNELS = new Set([
  'barakah:log',
  'barakah:window-ready',
  'barakah:request-restart'
]);

const ALLOWED_RECEIVE_CHANNELS = new Set([
  'barakah:status',
  'barakah:shortcut'
]);

const appVersion = typeof process.env.BARAKAH_APP_VERSION === 'string'
  ? process.env.BARAKAH_APP_VERSION
  : '1.20.7';

const electronAPI = Object.freeze({
  platform: process.platform,
  isElectron: true,
  minimizeWindow: () => {
    ipcRenderer.send('barakah:window-minimize');
  },
  toggleMaximizeWindow: () => {
    ipcRenderer.send('barakah:window-toggle-maximize');
  },
  closeWindow: () => {
    ipcRenderer.send('barakah:window-close');
  }
});

const electronApp = Object.freeze({
  platform: process.platform,
  version: appVersion,
  send: (channel, data) => {
    if (typeof channel === 'string' && ALLOWED_SEND_CHANNELS.has(channel)) {
      ipcRenderer.send(channel, data);
    }
  },
  on: (channel, callback) => {
    if (typeof channel !== 'string' || !ALLOWED_RECEIVE_CHANNELS.has(channel) || typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, ...args) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  }
});

const barakahFs = Object.freeze({
  getBridgePort: () => ipcRenderer.invoke('barakah:fs:get-bridge-port'),
  getDataDir: () => ipcRenderer.invoke('barakah:fs:get-data-dir'),
  openDataFolder: () => ipcRenderer.invoke('barakah:fs:open-data-folder'),
  appendTransaction: (record) => ipcRenderer.invoke('barakah:fs:append-transaction', record),
  saveSnapshot: (name, payload) => ipcRenderer.invoke('barakah:fs:save-snapshot', name, payload),
  listSnapshots: () => ipcRenderer.invoke('barakah:fs:list-snapshots'),
  readSnapshot: (name) => ipcRenderer.invoke('barakah:fs:read-snapshot', name),
  getDiagnostic: () => ipcRenderer.invoke('barakah:fs:get-diagnostic'),
  getDatabaseReadiness: () => ipcRenderer.invoke('barakah:db:get-readiness'),
  getOriginLockStatus: () => ipcRenderer.invoke('barakah:origin:get-status'),
  reportOutboxStatus: (counts) => ipcRenderer.invoke('barakah:origin:report-outbox', counts)
});

contextBridge.exposeInMainWorld('isElectron', true);
contextBridge.exposeInMainWorld('electronAPI', electronAPI);
contextBridge.exposeInMainWorld('electronApp', electronApp);
contextBridge.exposeInMainWorld('barakahFs', barakahFs);
