'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { resolveWithinDir } = require('./ipc-validation.cjs');
const { assertOriginSafe, recordOriginLock, getOriginLockStatus } = require('./local-storage.cjs');

// Locked single primary loopback port preserves origin-scoped localStorage, IndexedDB,
// and offline outbox visibility across restarts. Never silently hop ports on collision.
const PRIMARY_BRIDGE_PORT = 41731;
const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_PRODUCTION_API_TARGET = 'https://bepaar.barakahtechnologies.com';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host'
]);

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
});

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function sendJson(res, statusCode, body) {
  setSecurityHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Validates backend API target URL:
 * - Rejects unsafe schemes (only https: or explicitly permitted loopback http:)
 * - Rejects embedded credentials (user:pass@host)
 * - Requires HTTPS for all non-loopback targets
 * - Allows HTTP ONLY for loopback hosts when allowLoopbackHttp === true
 */
function validateApiTarget(rawTarget, options = {}) {
  const allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
    return { valid: false, reason: 'EMPTY_TARGET' };
  }

  let parsed;
  try {
    parsed = new URL(rawTarget.trim());
  } catch {
    return { valid: false, reason: 'MALFORMED_URL' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'EMBEDDED_CREDENTIALS_FORBIDDEN' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, reason: 'UNSAFE_SCHEME' };
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol === 'http:') {
    if (!loopback) {
      return { valid: false, reason: 'HTTPS_REQUIRED_FOR_NON_LOOPBACK' };
    }
    if (!allowLoopbackHttp) {
      return { valid: false, reason: 'LOOPBACK_HTTP_NOT_PERMITTED' };
    }
  }

  return {
    valid: true,
    url: parsed,
    isLoopback: loopback,
    protocol: parsed.protocol
  };
}

function normalizeApiTarget(rawTarget, options = {}) {
  const res = validateApiTarget(rawTarget, options);
  return res.valid ? res.url : null;
}

function readBackendConfig(dataDir, options = {}) {
  const envAllowsLoopbackHttp = process.env.BARAKAH_ALLOW_LOOPBACK_HTTP === '1';
  let fileConfig = null;
  if (typeof dataDir === 'string' && dataDir) {
    const configPath = path.join(path.resolve(dataDir), 'config', 'backend.json');
    try {
      if (fs.existsSync(configPath)) {
        fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      }
    } catch {
      fileConfig = null;
    }
  }

  const allowLoopbackHttp = Boolean(
    options.allowLoopbackHttp ||
    envAllowsLoopbackHttp ||
    (fileConfig && fileConfig.allowLoopbackHttp === true)
  );

  const envRaw = typeof process.env.BARAKAH_API_TARGET === 'string' ? process.env.BARAKAH_API_TARGET.trim() : '';
  if (envRaw) {
    const check = validateApiTarget(envRaw, { allowLoopbackHttp });
    if (!check.valid) {
      return { targetUrl: null, source: 'env:BARAKAH_API_TARGET', rejectedReason: check.reason, allowLoopbackHttp };
    }
    return { targetUrl: check.url, source: 'env:BARAKAH_API_TARGET', rejectedReason: null, allowLoopbackHttp };
  }

  if (fileConfig && typeof fileConfig.apiTarget === 'string' && fileConfig.apiTarget.trim()) {
    const check = validateApiTarget(fileConfig.apiTarget, { allowLoopbackHttp });
    if (!check.valid) {
      return { targetUrl: null, source: 'config/backend.json', rejectedReason: check.reason, allowLoopbackHttp };
    }
    return { targetUrl: check.url, source: 'config/backend.json', rejectedReason: null, allowLoopbackHttp };
  }

  if (options.useDefaultProductionBackend && process.env.BARAKAH_DISABLE_DEFAULT_BACKEND !== '1') {
    const defCheck = validateApiTarget(DEFAULT_PRODUCTION_API_TARGET, { allowLoopbackHttp });
    if (defCheck.valid) {
      return {
        targetUrl: defCheck.url,
        source: 'default',
        rejectedReason: null,
        allowLoopbackHttp
      };
    }
  }

  return { targetUrl: null, source: null, rejectedReason: null, allowLoopbackHttp };
}

function normalizeTargetHref(parsedUrl) {
  const cleanPath = parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/+$/, '');
  return `${parsedUrl.origin}${cleanPath}`;
}

function getBackendConfigStatus(dataDir, options = {}) {
  const cfg = readBackendConfig(dataDir, options);
  const lockStatus = dataDir ? getOriginLockStatus(dataDir) : { hasUnresolvedOperations: false, pendingOperationsCount: 0 };
  return {
    configured: Boolean(cfg.targetUrl),
    apiTarget: cfg.targetUrl ? normalizeTargetHref(cfg.targetUrl) : null,
    origin: cfg.targetUrl ? cfg.targetUrl.origin : null,
    source: cfg.source || null,
    rejectedReason: cfg.rejectedReason || null,
    allowLoopbackHttp: Boolean(cfg.allowLoopbackHttp),
    envLocked: Boolean(typeof process.env.BARAKAH_API_TARGET === 'string' && process.env.BARAKAH_API_TARGET.trim()),
    hasUnresolvedOperations: Boolean(lockStatus.hasUnresolvedOperations),
    pendingOperationsCount: Number(lockStatus.pendingOperationsCount || 0)
  };
}

function writeBackendConfig(dataDir, payload = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('Local data directory is not initialized.');
  }
  const allowLoopbackHttp = Boolean(payload.allowLoopbackHttp || process.env.BARAKAH_ALLOW_LOOPBACK_HTTP === '1');
  const check = validateApiTarget(payload.apiTarget, { allowLoopbackHttp });
  if (!check.valid) {
    const err = new Error(
      check.reason === 'HTTPS_REQUIRED_FOR_NON_LOOPBACK'
        ? 'Backend server URL must use https:// (HTTP is only allowed for local loopback).'
        : check.reason === 'EMBEDDED_CREDENTIALS_FORBIDDEN'
          ? 'Embedded credentials in server URL are not allowed.'
          : check.reason === 'LOOPBACK_HTTP_NOT_PERMITTED'
            ? 'HTTP loopback target requires explicit loopback permission; use https://.'
            : 'Please enter a valid backend server URL (for example https://pos.yourstore.com).'
    );
    err.code = check.reason;
    throw err;
  }

  const useDefaultProductionBackend = Boolean(payload.useDefaultProductionBackend);
  const currentCfg = readBackendConfig(dataDir, { allowLoopbackHttp, useDefaultProductionBackend });
  const lockStatus = getOriginLockStatus(dataDir);
  if (
    currentCfg.targetUrl &&
    currentCfg.targetUrl.origin !== check.url.origin &&
    lockStatus.hasUnresolvedOperations
  ) {
    const err = new Error(
      `Cannot switch backend server from ${currentCfg.targetUrl.origin} to ${check.url.origin} while ${lockStatus.pendingOperationsCount || 1} unresolved offline transaction(s) exist.`
    );
    err.code = 'BACKEND_SWITCH_BLOCKED_UNRESOLVED_OPS';
    throw err;
  }

  const resolvedDir = path.resolve(dataDir);
  const configDir = resolveWithinDir(resolvedDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const configPath = resolveWithinDir(configDir, 'backend.json');
  const normalizedTarget = normalizeTargetHref(check.url);
  const tmpPath = path.join(configDir, `.backend.json.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(
    tmpPath,
    JSON.stringify(
      {
        apiTarget: normalizedTarget,
        allowLoopbackHttp: check.protocol === 'http:' ? true : allowLoopbackHttp,
        updatedAt: new Date().toISOString()
      },
      null,
      2
    ),
    'utf8'
  );
  fs.renameSync(tmpPath, configPath);
  return getBackendConfigStatus(resolvedDir, { allowLoopbackHttp, useDefaultProductionBackend });
}

function isSafeRedirectLocation(locationHeader, targetBaseUrl, allowLoopbackHttp) {
  if (typeof locationHeader !== 'string' || !locationHeader.trim()) return false;
  let resolved;
  try {
    resolved = new URL(locationHeader.trim(), targetBaseUrl.origin);
  } catch {
    return false;
  }
  const check = validateApiTarget(resolved.href, { allowLoopbackHttp });
  if (!check.valid) return false;
  // Require redirect to remain on the same trusted backend origin
  return resolved.origin === targetBaseUrl.origin;
}

function proxyApiRequest(req, res, targetBaseUrl, requestPathWithQuery, proxyOptions = {}) {
  const method = (req.method || 'GET').toUpperCase();
  const basePath = targetBaseUrl.pathname.replace(/\/+$/, '');
  const upstreamPath = `${basePath}${requestPathWithQuery}`;
  const isHttps = targetBaseUrl.protocol === 'https:';
  const transport = isHttps ? https : http;
  const allowLoopbackHttp = Boolean(proxyOptions.allowLoopbackHttp);
  const caCert = proxyOptions.caCert;

  const forwardHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase()) && value !== undefined) {
      forwardHeaders[key] = value;
    }
  }
  forwardHeaders.host = targetBaseUrl.host;

  const chunks = [];
  let receivedBytes = 0;
  let abortedForSize = false;

  req.on('data', (chunk) => {
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_PROXY_BODY_BYTES) {
      abortedForSize = true;
      req.destroy();
      sendJson(res, 413, { ok: false, error: 'Request body exceeds desktop proxy size limit.' });
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (abortedForSize) return;
    const bodyBuffer = Buffer.concat(chunks);
    if (bodyBuffer.length > 0) {
      forwardHeaders['content-length'] = String(bodyBuffer.length);
    }

    const requestCfg = {
      protocol: targetBaseUrl.protocol,
      hostname: targetBaseUrl.hostname,
      port: targetBaseUrl.port || (isHttps ? 443 : 80),
      method,
      path: upstreamPath,
      headers: forwardHeaders,
      timeout: 30_000
    };

    if (isHttps) {
      // Strictly enforce TLS certificate verification regardless of global env flags.
      requestCfg.rejectUnauthorized = true;
      if (caCert) {
        requestCfg.ca = caCert;
      }
      requestCfg.agent = new https.Agent({
        rejectUnauthorized: true,
        ...(caCert ? { ca: caCert } : {})
      });
    }

    const upstreamReq = transport.request(requestCfg, (upstreamRes) => {
      const status = upstreamRes.statusCode || 502;
      if (status >= 300 && status < 400 && upstreamRes.headers.location) {
        if (!isSafeRedirectLocation(upstreamRes.headers.location, targetBaseUrl, allowLoopbackHttp)) {
          upstreamRes.resume();
          sendJson(res, 502, {
            ok: false,
            code: 'DESKTOP_INSECURE_REDIRECT',
            error: 'Blocked unsafe or cross-origin redirect from backend API.'
          });
          return;
        }
      }

      const resHeaders = {};
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase()) && value !== undefined) {
          resHeaders[key] = value;
        }
      }

      const [pathnameOnly] = requestPathWithQuery.split('?');
      const shouldInspectJson =
        typeof proxyOptions.onApiResponse === 'function' &&
        (pathnameOnly === '/api/auth.php' ||
          (method === 'POST' && (pathnameOnly === '/api/pos_bill.php' || pathnameOnly === '/api/sync.php')));

      if (!shouldInspectJson) {
        setSecurityHeaders(res);
        res.writeHead(status, resHeaders);
        upstreamRes.pipe(res);
        return;
      }

      const resChunks = [];
      let resBytes = 0;
      let exceedLimit = false;
      upstreamRes.on('data', (chunk) => {
        resChunks.push(chunk);
        resBytes += chunk.length;
        if (resBytes > 1024 * 1024) {
          exceedLimit = true;
        }
      });
      upstreamRes.on('end', () => {
        const resBuffer = Buffer.concat(resChunks);
        setSecurityHeaders(res);
        res.writeHead(status, resHeaders);
        res.end(resBuffer);
        if (!exceedLimit) {
          try {
            const responseJson = JSON.parse(resBuffer.toString('utf8'));
            const requestJson = bodyBuffer.length > 0 ? JSON.parse(bodyBuffer.toString('utf8')) : null;
            proxyOptions.onApiResponse({
              method,
              pathname: pathnameOnly,
              requestPathWithQuery,
              status,
              requestJson,
              responseJson
            });
          } catch {
            // Non-JSON response ignored
          }
        }
      });
    });

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy();
      if (!res.headersSent) {
        sendJson(res, 504, { ok: false, code: 'DESKTOP_BACKEND_TIMEOUT', error: 'Configured backend API timed out.' });
      }
    });

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        const isTlsError = Boolean(err && typeof err.code === 'string' && /CERT|TLS|SSL|HOSTNAME/i.test(err.code));
        sendJson(res, 502, {
          ok: false,
          code: isTlsError ? 'DESKTOP_TLS_VERIFICATION_FAILED' : 'DESKTOP_BACKEND_UNREACHABLE',
          error: isTlsError
            ? `Backend TLS certificate verification failed (${err.code}).`
            : 'Configured backend API is unreachable.'
        });
      }
    });

    if (bodyBuffer.length > 0) {
      upstreamReq.write(bodyBuffer);
    }
    upstreamReq.end();
  });
}

function tryListen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(addr && typeof addr === 'object' ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function resolveLockedPort(options = {}) {
  if (typeof options.port === 'number') {
    return options.port;
  }
  const envPort = Number.parseInt(process.env.BARAKAH_BRIDGE_PORT || '', 10);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) {
    return envPort;
  }
  return PRIMARY_BRIDGE_PORT;
}

async function createBridgeServer(options = {}) {
  const distDir = path.resolve(options.distDir || path.resolve(__dirname, '../dist'));
  const host = '127.0.0.1';
  const appName = options.appName || 'BarakahBepaar';
  const appVersion = options.appVersion || '0.0.0';
  const allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
  const caCert = options.caCert;
  const onApiResponse = typeof options.onApiResponse === 'function' ? options.onApiResponse : null;

  const useDefaultProductionBackend = Boolean(options.useDefaultProductionBackend);
  let backendConfig;
  if (options.apiTarget !== undefined) {
    if (options.apiTarget === null || options.apiTarget === '') {
      backendConfig = { targetUrl: null, source: 'options.apiTarget', rejectedReason: null, allowLoopbackHttp };
    } else {
      const check = validateApiTarget(options.apiTarget, { allowLoopbackHttp });
      backendConfig = check.valid
        ? { targetUrl: check.url, source: 'options.apiTarget', rejectedReason: null, allowLoopbackHttp }
        : { targetUrl: null, source: 'options.apiTarget', rejectedReason: check.reason, allowLoopbackHttp };
    }
  } else {
    backendConfig = readBackendConfig(options.dataDir, { allowLoopbackHttp, useDefaultProductionBackend });
  }

  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Bundled frontend not found at ${indexPath}. Run "npm run build" in web/ first.`);
  }

  const targetPort = resolveLockedPort(options);
  if (options.dataDir && targetPort > 0) {
    assertOriginSafe(options.dataDir, `http://${host}:${targetPort}`);
  }

  const server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase();

    let requestPath = '/';
    let requestSearch = '';
    try {
      const parsedUrl = new URL(req.url || '/', `http://${host}`);
      requestPath = decodeURIComponent(parsedUrl.pathname || '/');
      requestSearch = parsedUrl.search || '';
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed request URL.' });
      return;
    }

    if (requestPath.includes('\0')) {
      sendJson(res, 400, { ok: false, error: 'Invalid request path.' });
      return;
    }

    if (requestPath === '/__barakah_health') {
      sendJson(res, 200, {
        ok: true,
        mode: 'bundled-static',
        app: appName,
        version: appVersion,
        stableOrigin: true,
        lockedOrigin: server.address() && typeof server.address() === 'object'
          ? `http://${host}:${server.address().port}`
          : null,
        backendConfigured: Boolean(backendConfig.targetUrl),
        backendOrigin: backendConfig.targetUrl ? backendConfig.targetUrl.origin : null,
        backendRejectedReason: backendConfig.rejectedReason || null
      });
      return;
    }

    if (requestPath.startsWith('/api/')) {
      if (!backendConfig.targetUrl) {
        if (requestPath.startsWith('/api/auth.php')) {
          sendJson(res, 403, {
            ok: false,
            code: backendConfig.rejectedReason || 'DESKTOP_BACKEND_REQUIRED',
            error: backendConfig.rejectedReason
              ? `Configured backend target rejected (${backendConfig.rejectedReason}). HTTPS is required for non-loopback targets.`
              : 'Backend API is not configured for this desktop app. Local demo login fallback is disabled.'
          });
          return;
        }
        sendJson(res, 503, {
          ok: false,
          code: backendConfig.rejectedReason || 'DESKTOP_NO_BACKEND',
          error: backendConfig.rejectedReason
            ? `Backend target rejected (${backendConfig.rejectedReason}).`
            : 'Backend API server is not configured in this standalone desktop shell.'
        });
        return;
      }
      proxyApiRequest(req, res, backendConfig.targetUrl, `${requestPath}${requestSearch}`, {
        allowLoopbackHttp: backendConfig.allowLoopbackHttp,
        caCert,
        onApiResponse
      });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed on local static bridge.' });
      return;
    }

    const relativeTarget = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
    let candidatePath;
    try {
      candidatePath = resolveWithinDir(distDir, relativeTarget);
    } catch {
      sendJson(res, 403, { ok: false, error: 'Forbidden path.' });
      return;
    }

    let fileToServe = null;
    if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
      fileToServe = candidatePath;
    } else if (!path.extname(relativeTarget)) {
      fileToServe = indexPath;
    }

    if (!fileToServe) {
      sendJson(res, 404, { ok: false, error: 'Not found.' });
      return;
    }

    const ext = path.extname(fileToServe).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl = ext === '.html' || ext === '.json'
      ? 'no-store'
      : 'public, max-age=3600';

    try {
      const stats = fs.statSync(fileToServe);
      setSecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': stats.size,
        'Cache-Control': cacheControl
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(fileToServe).pipe(res);
    } catch {
      sendJson(res, 500, { ok: false, error: 'Failed to read bundled asset.' });
    }
  });

  let boundPort;
  try {
    boundPort = await tryListen(server, targetPort, host);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      const collisionErr = new Error(
        `Locked bridge port ${targetPort} on ${host} is already in use. Refusing to switch origin silently to preserve local storage and pending operations.`
      );
      collisionErr.code = 'BRIDGE_PORT_COLLISION';
      collisionErr.port = targetPort;
      throw collisionErr;
    }
    throw err;
  }

  const origin = `http://${host}:${boundPort}`;
  if (options.dataDir && boundPort > 0) {
    assertOriginSafe(options.dataDir, origin);
    recordOriginLock(options.dataDir, origin);
  }

  return {
    server,
    host,
    port: boundPort,
    origin,
    get backendConfigured() {
      return Boolean(backendConfig.targetUrl);
    },
    get backendOrigin() {
      return backendConfig.targetUrl ? backendConfig.targetUrl.origin : null;
    },
    get backendRejectedReason() {
      return backendConfig.rejectedReason || null;
    },
    reloadBackendConfig: () => {
      if (options.apiTarget !== undefined) {
        return getBackendConfigStatus(options.dataDir, { allowLoopbackHttp, useDefaultProductionBackend });
      }
      backendConfig = readBackendConfig(options.dataDir, { allowLoopbackHttp, useDefaultProductionBackend });
      return getBackendConfigStatus(options.dataDir, { allowLoopbackHttp, useDefaultProductionBackend });
    },
    close: () =>
      new Promise((closeResolve) => {
        server.close(() => closeResolve());
      })
  };
}

module.exports = {
  createBridgeServer,
  PRIMARY_BRIDGE_PORT,
  DEFAULT_PRODUCTION_API_TARGET,
  MIME_TYPES,
  isLoopbackHostname,
  validateApiTarget,
  normalizeApiTarget,
  readBackendConfig,
  getBackendConfigStatus,
  writeBackendConfig,
  isSafeRedirectLocation
};
