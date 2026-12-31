'use strict';

const path = require('node:path');

const ALLOWED_SEND_CHANNELS = Object.freeze(new Set([
  'barakah:log',
  'barakah:window-ready',
  'barakah:request-restart'
]));

const ALLOWED_RECEIVE_CHANNELS = Object.freeze(new Set([
  'barakah:status',
  'barakah:shortcut'
]));

const MAX_SNAPSHOT_NAME_LENGTH = 80;
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_TXN_BYTES = 1 * 1024 * 1024; // 1 MB
const MAX_LOG_MESSAGE_LENGTH = 500;

const WINDOWS_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function sanitizeSnapshotName(rawName) {
  if (typeof rawName !== 'string') {
    throw new Error('Snapshot name must be a string.');
  }
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.length > MAX_SNAPSHOT_NAME_LENGTH) {
    throw new Error(`Snapshot name length must be between 1 and ${MAX_SNAPSHOT_NAME_LENGTH} characters.`);
  }
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new Error('Snapshot name contains forbidden path characters.');
  }
  if (!SAFE_NAME_RE.test(trimmed)) {
    throw new Error('Snapshot name may only contain letters, numbers, dots, underscores, and hyphens.');
  }
  const withExt = trimmed.toLowerCase().endsWith('.json') ? trimmed : `${trimmed}.json`;
  if (WINDOWS_RESERVED_NAMES.test(withExt)) {
    throw new Error('Snapshot name uses a reserved OS filename.');
  }
  return withExt;
}

function resolveWithinDir(baseDir, targetRelative) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetRelative);
  const baseForCompare = process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
  const targetForCompare = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const prefix = baseForCompare.endsWith(path.sep) ? baseForCompare : `${baseForCompare}${path.sep}`;

  if (targetForCompare !== baseForCompare && !targetForCompare.startsWith(prefix)) {
    throw new Error('Path traversal attempt blocked.');
  }
  return resolvedTarget;
}

function validateJsonPayload(payload, maxBytes, label) {
  if (payload === undefined) {
    throw new Error(`${label} payload must not be undefined.`);
  }
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new Error(`${label} payload must be JSON-serializable.`);
  }
  if (typeof serialized !== 'string') {
    throw new Error(`${label} payload must be JSON-serializable.`);
  }
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > maxBytes) {
    throw new Error(`${label} payload exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  return serialized;
}

function isAllowedSendChannel(channel) {
  return typeof channel === 'string' && ALLOWED_SEND_CHANNELS.has(channel);
}

function isAllowedReceiveChannel(channel) {
  return typeof channel === 'string' && ALLOWED_RECEIVE_CHANNELS.has(channel);
}

function sanitizeLogPayload(data) {
  if (typeof data === 'string') {
    return data.slice(0, MAX_LOG_MESSAGE_LENGTH);
  }
  if (data && typeof data === 'object') {
    const serialized = validateJsonPayload(data, 4096, 'Log');
    return serialized.slice(0, MAX_LOG_MESSAGE_LENGTH);
  }
  return String(data ?? '').slice(0, MAX_LOG_MESSAGE_LENGTH);
}

function isAllowedExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isSameOriginUrl(rawUrl, allowedOrigin) {
  if (typeof rawUrl !== 'string' || typeof allowedOrigin !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === allowedOrigin;
  } catch {
    return false;
  }
}

const FORBIDDEN_IPC_KEYS = new Set([
  'sql',
  'rawSql',
  'query',
  'statement',
  'table',
  'tableName',
  'dbPath',
  'filePath',
  '__proto__',
  'constructor',
  'prototype'
]);

const SCOPE_USERNAME_RE = /^[A-Za-z0-9._@-]{1,64}$/;
const SCOPE_SHOP_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const OP_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const ALLOWED_OUTBOX_STATUS_SET = new Set(['pending', 'syncing', 'committed', 'rejected', 'outcome_unknown']);

function assertPlainObject(val, label) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new Error(`${label} must be a plain object.`);
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== null && proto !== Object.prototype) {
    throw new Error(`${label} must be a plain object.`);
  }
}

function assertAllowlistedKeys(obj, allowedKeys, label) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_IPC_KEYS.has(key) || !allowedKeys.has(key)) {
      throw new Error(`${label} contains disallowed field '${key}'.`);
    }
  }
}

function assertNoForbiddenKeysShallow(obj, label) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_IPC_KEYS.has(key)) {
      throw new Error(`${label} contains forbidden field '${key}'.`);
    }
  }
}

function validateAuthScope(scope) {
  assertPlainObject(scope, 'authScope');
  assertAllowlistedKeys(scope, new Set(['username', 'role', 'level', 'shopId', 'deviceId', 'viewShopProfit']), 'authScope');
  const username = typeof scope.username === 'string' ? scope.username.trim().toUpperCase() : '';
  if (!SCOPE_USERNAME_RE.test(username)) {
    throw new Error('authScope.username is invalid.');
  }
  const role = scope.role || scope.level;
  if (role !== 'Administrator' && role !== 'User') {
    throw new Error('authScope.role must be Administrator or User.');
  }
  const rawShopId = typeof scope.shopId === 'string' ? scope.shopId.trim() : '';
  if (role === 'User' && !SCOPE_SHOP_RE.test(rawShopId)) {
    throw new Error('authScope.shopId is invalid for User scope.');
  }
  if (rawShopId && !SCOPE_SHOP_RE.test(rawShopId)) {
    throw new Error('authScope.shopId is invalid.');
  }
  let deviceId;
  if (scope.deviceId !== undefined && scope.deviceId !== null && scope.deviceId !== '') {
    if (typeof scope.deviceId !== 'string' || !DEVICE_ID_RE.test(scope.deviceId.trim())) {
      throw new Error('authScope.deviceId is invalid.');
    }
    deviceId = scope.deviceId.trim();
  }
  if (scope.viewShopProfit !== undefined && typeof scope.viewShopProfit !== 'boolean') {
    throw new Error('authScope.viewShopProfit must be a boolean.');
  }
  return {
    username,
    role,
    shopId: rawShopId || 'Central',
    ...(deviceId ? { deviceId } : {}),
    ...(scope.viewShopProfit !== undefined ? { viewShopProfit: Boolean(scope.viewShopProfit) } : {})
  };
}

function validateOutboxListFilters(filters) {
  if (filters === undefined || filters === null) return {};
  assertPlainObject(filters, 'outboxFilters');
  assertAllowlistedKeys(
    filters,
    new Set(['status', 'opType', 'shopId', 'actorUsername', 'limit', 'includeCommitted']),
    'outboxFilters'
  );
  const out = {};
  if (filters.status !== undefined) {
    if (typeof filters.status !== 'string' || !ALLOWED_OUTBOX_STATUS_SET.has(filters.status)) {
      throw new Error('outboxFilters.status is invalid.');
    }
    out.status = filters.status;
  }
  if (filters.opType !== undefined) {
    if (typeof filters.opType !== 'string' || !/^[a-z0-9_]{1,48}$/i.test(filters.opType)) {
      throw new Error('outboxFilters.opType is invalid.');
    }
    out.opType = filters.opType;
  }
  if (filters.shopId !== undefined) {
    if (typeof filters.shopId !== 'string' || !SCOPE_SHOP_RE.test(filters.shopId.trim())) {
      throw new Error('outboxFilters.shopId is invalid.');
    }
    out.shopId = filters.shopId.trim();
  }
  if (filters.actorUsername !== undefined) {
    if (typeof filters.actorUsername !== 'string' || !SCOPE_USERNAME_RE.test(filters.actorUsername.trim())) {
      throw new Error('outboxFilters.actorUsername is invalid.');
    }
    out.actorUsername = filters.actorUsername.trim().toUpperCase();
  }
  if (filters.limit !== undefined) {
    const n = Number(filters.limit);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new Error('outboxFilters.limit must be an integer between 1 and 1000.');
    }
    out.limit = n;
  }
  if (filters.includeCommitted !== undefined) {
    out.includeCommitted = Boolean(filters.includeCommitted);
  }
  return out;
}

function validateSyncCheckpointsQuery(scope, filters) {
  const validScope = validateAuthScope(scope);
  if (filters === undefined || filters === null) {
    return { scope: validScope, filters: {} };
  }
  assertPlainObject(filters, 'checkpointFilters');
  assertAllowlistedKeys(filters, new Set(['shopId', 'deviceId']), 'checkpointFilters');
  const outFilters = {};
  if (filters.shopId !== undefined) {
    if (typeof filters.shopId !== 'string' || !SCOPE_SHOP_RE.test(filters.shopId.trim())) {
      throw new Error('checkpointFilters.shopId is invalid.');
    }
    outFilters.shopId = filters.shopId.trim();
  }
  if (filters.deviceId !== undefined) {
    if (typeof filters.deviceId !== 'string' || !DEVICE_ID_RE.test(filters.deviceId.trim())) {
      throw new Error('checkpointFilters.deviceId is invalid.');
    }
    outFilters.deviceId = filters.deviceId.trim();
  }
  return { scope: validScope, filters: outFilters };
}

function validateCatalogSnapshotPayload(snapshot) {
  assertPlainObject(snapshot, 'catalogSnapshot');
  assertAllowlistedKeys(
    snapshot,
    new Set([
      'products',
      'customers',
      'taxSlabs',
      'baseUnits',
      'shopStocks',
      'posFinancialConfig',
      'company',
      'storeRevision',
      'shopId',
      'expenses',
      'shifts',
      'staffAdvances',
      'shopRentConfigs',
      'shopRentPayments',
      'ebConfigs',
      'ebBills',
      'staffAllocations',
      'staffSalarySettlements'
    ]),
    'catalogSnapshot'
  );
  validateJsonPayload(snapshot, MAX_SNAPSHOT_BYTES, 'CatalogSnapshot');
  return snapshot;
}

function validateRecordLocalBillArgs(scope, billPayload) {
  const validScope = validateAuthScope(scope);
  assertPlainObject(billPayload, 'billPayload');
  assertNoForbiddenKeysShallow(billPayload, 'billPayload');
  validateJsonPayload(billPayload, MAX_TXN_BYTES, 'BillPayload');
  if (typeof billPayload.id !== 'string' || !billPayload.id.trim()) {
    throw new Error('billPayload.id is required.');
  }
  if (typeof billPayload.billNo !== 'string' || !billPayload.billNo.trim()) {
    throw new Error('billPayload.billNo is required.');
  }
  if (!Array.isArray(billPayload.items) || billPayload.items.length === 0 || billPayload.items.length > 500) {
    throw new Error('billPayload.items must contain 1..500 line items.');
  }
  for (const item of billPayload.items) {
    assertPlainObject(item, 'billPayload.item');
    assertNoForbiddenKeysShallow(item, 'billPayload.item');
  }
  return { scope: validScope, billPayload };
}

function validateBrowserMigrationArgs(snapshot, options) {
  assertPlainObject(snapshot, 'browserSnapshot');
  assertAllowlistedKeys(
    snapshot,
    new Set([
      'outbox',
      'outboxRaw',
      'catalog',
      'products',
      'customers',
      'taxSlabs',
      'baseUnits',
      'shopStocks',
      'sourceOrigin'
    ]),
    'browserSnapshot'
  );
  validateJsonPayload(snapshot, MAX_SNAPSHOT_BYTES, 'BrowserSnapshot');

  let cleanOptions = {};
  if (options !== undefined && options !== null) {
    assertPlainObject(options, 'migrationOptions');
    assertAllowlistedKeys(options, new Set(['fallbackActor']), 'migrationOptions');
    if (options.fallbackActor !== undefined) {
      cleanOptions.fallbackActor = validateAuthScope(options.fallbackActor);
    }
  }
  return { snapshot, options: cleanOptions };
}

function validateOperationIdArg(operationId) {
  if (typeof operationId !== 'string') {
    throw new Error('operationId must be a string.');
  }
  const trimmed = operationId.trim();
  if (!trimmed || !OP_ID_RE.test(trimmed)) {
    throw new Error('operationId must be 1..64 characters matching [A-Za-z0-9._:-]+.');
  }
  return trimmed;
}

function validateEnqueueDeltaOpArgs(scope, opSpec) {
  const validScope = validateAuthScope(scope);
  assertPlainObject(opSpec, 'deltaOpSpec');
  assertAllowlistedKeys(
    opSpec,
    new Set(['operationId', 'opType', 'payload', 'shopId', 'deviceId', 'baseRevision']),
    'deltaOpSpec'
  );
  if (typeof opSpec.opType !== 'string' || !/^[a-z0-9_]{1,48}$/i.test(opSpec.opType.trim())) {
    throw new Error('deltaOpSpec.opType is invalid.');
  }
  if (opSpec.operationId !== undefined && opSpec.operationId !== null) {
    validateOperationIdArg(opSpec.operationId);
  }
  assertPlainObject(opSpec.payload, 'deltaOpSpec.payload');
  assertNoForbiddenKeysShallow(opSpec.payload, 'deltaOpSpec.payload');
  validateJsonPayload(opSpec, MAX_TXN_BYTES, 'DeltaOpSpec');
  return { scope: validScope, opSpec };
}

function validateTransitionOutboxArgs(scope, operationId, nextStatus, meta) {
  const validScope = validateAuthScope(scope);
  const validOpId = validateOperationIdArg(operationId);
  if (typeof nextStatus !== 'string' || !ALLOWED_OUTBOX_STATUS_SET.has(nextStatus)) {
    throw new Error('nextStatus is invalid.');
  }
  let cleanMeta = {};
  if (meta !== undefined && meta !== null) {
    assertPlainObject(meta, 'transitionMeta');
    assertAllowlistedKeys(
      meta,
      new Set([
        'incrementRetry',
        'retryCount',
        'lastHttpStatus',
        'lastError',
        'serverRevision',
        'verifiedNotCommitted',
        'explicitAuthorizedResolution'
      ]),
      'transitionMeta'
    );
    cleanMeta = meta;
  }
  return { scope: validScope, operationId: validOpId, nextStatus, meta: cleanMeta };
}

function validateRecordServerReceiptArgs(scope, receipt) {
  const validScope = validateAuthScope(scope);
  assertPlainObject(receipt, 'serverReceipt');
  assertAllowlistedKeys(
    receipt,
    new Set([
      'operationId',
      'operationType',
      'opType',
      'entityId',
      'billId',
      'storeRevision',
      'serverRevision',
      'committedAt',
      'fingerprint',
      'result'
    ]),
    'serverReceipt'
  );
  validateOperationIdArg(receipt.operationId);
  if (receipt.result !== undefined && receipt.result !== null) {
    assertPlainObject(receipt.result, 'serverReceipt.result');
    assertNoForbiddenKeysShallow(receipt.result, 'serverReceipt.result');
  }
  validateJsonPayload(receipt, MAX_TXN_BYTES, 'ServerReceipt');
  return { scope: validScope, receipt };
}

function validateUpdateCheckpointArgs(scope, checkpoint) {
  const validScope = validateAuthScope(scope);
  assertPlainObject(checkpoint, 'syncCheckpoint');
  assertAllowlistedKeys(
    checkpoint,
    new Set([
      'shopId',
      'actorUsername',
      'deviceId',
      'lastLocalSeq',
      'lastAckedRevision',
      'lastPulledRevision',
      'lastSyncedAt'
    ]),
    'syncCheckpoint'
  );
  return { scope: validScope, checkpoint };
}

function validateBackendConfigArgs(payload) {
  assertPlainObject(payload, 'backendConfig');
  assertAllowlistedKeys(payload, new Set(['apiTarget', 'allowLoopbackHttp']), 'backendConfig');
  if (typeof payload.apiTarget !== 'string' || !payload.apiTarget.trim() || payload.apiTarget.trim().length > 512) {
    throw new Error('apiTarget must be a non-empty URL string (max 512 characters).');
  }
  if (payload.allowLoopbackHttp !== undefined && typeof payload.allowLoopbackHttp !== 'boolean') {
    throw new Error('allowLoopbackHttp must be a boolean when provided.');
  }
  return {
    apiTarget: payload.apiTarget.trim(),
    allowLoopbackHttp: Boolean(payload.allowLoopbackHttp)
  };
}

function validateApplyPullChangesArgs(scope, pullData) {
  const validScope = validateAuthScope(scope);
  assertPlainObject(pullData, 'pullData');
  assertAllowlistedKeys(
    pullData,
    new Set(['storeRevision', 'deviceId', 'serverTime', 'changes', 'deleted']),
    'pullData'
  );
  if (pullData.changes !== undefined && pullData.changes !== null) {
    assertPlainObject(pullData.changes, 'pullData.changes');
    assertNoForbiddenKeysShallow(pullData.changes, 'pullData.changes');
  }
  if (pullData.deleted !== undefined && pullData.deleted !== null) {
    assertPlainObject(pullData.deleted, 'pullData.deleted');
    assertNoForbiddenKeysShallow(pullData.deleted, 'pullData.deleted');
  }
  validateJsonPayload(pullData, MAX_SNAPSHOT_BYTES, 'PullChangesPayload');
  return { scope: validScope, pullData };
}

function validatePrintReceiptJob(job) {
  assertPlainObject(job, 'printReceiptJob');
  assertAllowlistedKeys(
    job,
    new Set(['printerName', 'paperWidth', 'silent', 'receiptHtml', 'receiptData']),
    'printReceiptJob'
  );
  if (job.printerName !== undefined && typeof job.printerName !== 'string') {
    throw new Error('printReceiptJob.printerName must be a string.');
  }
  if (job.paperWidth !== undefined && job.paperWidth !== '58mm' && job.paperWidth !== '80mm') {
    throw new Error('printReceiptJob.paperWidth must be 58mm or 80mm.');
  }
  if (job.silent !== undefined && typeof job.silent !== 'boolean') {
    throw new Error('printReceiptJob.silent must be a boolean.');
  }
  if (job.receiptHtml !== undefined) {
    if (typeof job.receiptHtml !== 'string' || Buffer.byteLength(job.receiptHtml, 'utf8') > 512 * 1024) {
      throw new Error('printReceiptJob.receiptHtml must be a string <= 512 KB.');
    }
  }
  if (job.receiptData !== undefined && job.receiptData !== null) {
    assertPlainObject(job.receiptData, 'printReceiptJob.receiptData');
    validateJsonPayload(job.receiptData, MAX_TXN_BYTES, 'printReceiptJob.receiptData');
  }
  return job;
}

function validateCashDrawerRequest(req) {
  if (req === undefined || req === null) return { authorized: false };
  assertPlainObject(req, 'cashDrawerRequest');
  assertAllowlistedKeys(
    req,
    new Set([
      'printerName',
      'authorized',
      'reason',
      'paymentMode',
      'triggerType',
      'billId',
      'billNo',
      'operationId',
      'cashAmount',
      'isEstimate'
    ]),
    'cashDrawerRequest'
  );
  if (req.printerName !== undefined && typeof req.printerName !== 'string') {
    throw new Error('cashDrawerRequest.printerName must be a string.');
  }
  if (req.authorized !== undefined && typeof req.authorized !== 'boolean') {
    throw new Error('cashDrawerRequest.authorized must be a boolean.');
  }
  if (req.cashAmount !== undefined && (typeof req.cashAmount !== 'number' || !Number.isFinite(req.cashAmount))) {
    throw new Error('cashDrawerRequest.cashAmount must be a finite number.');
  }
  return req;
}

module.exports = {
  ALLOWED_SEND_CHANNELS,
  ALLOWED_RECEIVE_CHANNELS,
  MAX_SNAPSHOT_NAME_LENGTH,
  MAX_SNAPSHOT_BYTES,
  MAX_TXN_BYTES,
  sanitizeSnapshotName,
  resolveWithinDir,
  validateJsonPayload,
  isAllowedSendChannel,
  isAllowedReceiveChannel,
  sanitizeLogPayload,
  isAllowedExternalUrl,
  isSameOriginUrl,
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
};
