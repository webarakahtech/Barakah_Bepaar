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
  getBackendConfigStatus: () => ipcRenderer.invoke('barakah:fs:get-backend-config'),
  saveBackendConfig: (payload) => ipcRenderer.invoke('barakah:fs:save-backend-config', payload),
  getDatabaseReadiness: () => ipcRenderer.invoke('barakah:db:get-readiness'),
  getOriginLockStatus: () => ipcRenderer.invoke('barakah:origin:get-status'),
  reportOutboxStatus: (counts) => ipcRenderer.invoke('barakah:origin:report-outbox', counts)
});

const barakahDb = Object.freeze({
  getReadiness: () => ipcRenderer.invoke('barakah:db:get-readiness'),
  getSyncCheckpoints: (scope, filters) => ipcRenderer.invoke('barakah:db:get-sync-checkpoints', scope, filters),
  listOutbox: (scope, filters) => ipcRenderer.invoke('barakah:db:list-outbox', scope, filters),
  upsertCatalogSnapshot: (snapshot) => ipcRenderer.invoke('barakah:db:upsert-catalog-snapshot', snapshot),
  recordLocalBill: (scope, billPayload) => ipcRenderer.invoke('barakah:db:record-local-bill', scope, billPayload),
  planBrowserMigration: (snapshot, options) => ipcRenderer.invoke('barakah:db:plan-browser-migration', snapshot, options),
  executeBrowserMigration: (snapshot, options) => ipcRenderer.invoke('barakah:db:execute-browser-migration', snapshot, options),
  getBrowserMigrationCutoverStatus: () => ipcRenderer.invoke('barakah:db:get-browser-migration-cutover-status'),
  isLegacyOperationMigrated: (operationId) => ipcRenderer.invoke('barakah:db:is-legacy-operation-migrated', operationId),
  getCatalogSnapshot: (scope) => ipcRenderer.invoke('barakah:db:get-catalog-snapshot', scope),
  enqueueDeltaOp: (scope, opSpec) => ipcRenderer.invoke('barakah:db:enqueue-delta-op', scope, opSpec),
  transitionOutboxStatus: (scope, operationId, nextStatus, meta) =>
    ipcRenderer.invoke('barakah:db:transition-outbox-status', scope, operationId, nextStatus, meta),
  recordServerReceipt: (scope, receipt) => ipcRenderer.invoke('barakah:db:record-server-receipt', scope, receipt),
  updateSyncCheckpoint: (scope, checkpoint) => ipcRenderer.invoke('barakah:db:update-sync-checkpoint', scope, checkpoint),
  getOutboxCounts: (scope) => ipcRenderer.invoke('barakah:db:get-outbox-counts', scope),
  applyPullChanges: (scope, pullData) => ipcRenderer.invoke('barakah:db:apply-pull-changes', scope, pullData),
  getRecoveryStatus: () => ipcRenderer.invoke('barakah:db:get-recovery-status'),
  createBackup: () => ipcRenderer.invoke('barakah:db:create-backup')
});

const barakahHardware = Object.freeze({
  listPrinters: () => ipcRenderer.invoke('barakah:hw:list-printers'),
  printReceipt: (job) => ipcRenderer.invoke('barakah:hw:print-receipt', job),
  openCashDrawer: (request) => ipcRenderer.invoke('barakah:hw:open-cash-drawer', request),
  getSimulation: () => ipcRenderer.invoke('barakah:hw:get-simulation'),
  setSimulation: (cfg) => ipcRenderer.invoke('barakah:hw:set-simulation', cfg)
});

contextBridge.exposeInMainWorld('isElectron', true);
contextBridge.exposeInMainWorld('electronAPI', electronAPI);
contextBridge.exposeInMainWorld('electronApp', electronApp);
contextBridge.exposeInMainWorld('barakahFs', barakahFs);
contextBridge.exposeInMainWorld('barakahDb', barakahDb);
contextBridge.exposeInMainWorld('barakahHardware', barakahHardware);
