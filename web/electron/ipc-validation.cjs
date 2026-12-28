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
  isSameOriginUrl
};
