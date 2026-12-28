'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { resolveWithinDir } = require('./ipc-validation.cjs');

// Stable preferred loopback ports preserve origin-scoped localStorage, sessionStorage,
// IndexedDB, and offline outbox state across application restarts without weakening security.
const DEFAULT_PREFERRED_PORTS = Object.freeze([41731, 41732, 41733, 41734, 41735]);
const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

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

function normalizeApiTarget(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return null;
  try {
    const parsed = new URL(rawTarget.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readBackendConfig(dataDir) {
  const envTarget = normalizeApiTarget(process.env.BARAKAH_API_TARGET);
  if (envTarget) return { targetUrl: envTarget, source: 'env:BARAKAH_API_TARGET' };

  if (typeof dataDir === 'string' && dataDir) {
    const configPath = path.join(path.resolve(dataDir), 'config', 'backend.json');
    try {
      if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const fileTarget = normalizeApiTarget(parsed && parsed.apiTarget);
        if (fileTarget) return { targetUrl: fileTarget, source: 'config/backend.json' };
      }
    } catch {
      // Ignore malformed local config; fall back to unconfigured standalone mode
    }
  }
  return { targetUrl: null, source: null };
}

function proxyApiRequest(req, res, targetBaseUrl, requestPathWithQuery) {
  const method = (req.method || 'GET').toUpperCase();
  const basePath = targetBaseUrl.pathname.replace(/\/+$/, '');
  const upstreamPath = `${basePath}${requestPathWithQuery}`;
  const isHttps = targetBaseUrl.protocol === 'https:';
  const transport = isHttps ? https : http;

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

    const upstreamReq = transport.request(
      {
        protocol: targetBaseUrl.protocol,
        hostname: targetBaseUrl.hostname,
        port: targetBaseUrl.port || (isHttps ? 443 : 80),
        method,
        path: upstreamPath,
        headers: forwardHeaders,
        timeout: 30_000
      },
      (upstreamRes) => {
        const resHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase()) && value !== undefined) {
            resHeaders[key] = value;
          }
        }
        setSecurityHeaders(res);
        res.writeHead(upstreamRes.statusCode || 502, resHeaders);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy();
      if (!res.headersSent) {
        sendJson(res, 504, { ok: false, code: 'DESKTOP_BACKEND_TIMEOUT', error: 'Configured backend API timed out.' });
      }
    });

    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, code: 'DESKTOP_BACKEND_UNREACHABLE', error: 'Configured backend API is unreachable.' });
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

async function createBridgeServer(options = {}) {
  const distDir = path.resolve(options.distDir || path.resolve(__dirname, '../dist'));
  const host = '127.0.0.1';
  const appName = options.appName || 'BarakahBepaar';
  const appVersion = options.appVersion || '0.0.0';
  const backendConfig = options.apiTarget !== undefined
    ? { targetUrl: normalizeApiTarget(options.apiTarget), source: 'options.apiTarget' }
    : readBackendConfig(options.dataDir);

  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Bundled frontend not found at ${indexPath}. Run "npm run build" in web/ first.`);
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
        backendConfigured: Boolean(backendConfig.targetUrl),
        backendOrigin: backendConfig.targetUrl ? backendConfig.targetUrl.origin : null
      });
      return;
    }

    if (requestPath.startsWith('/api/')) {
      if (!backendConfig.targetUrl) {
        sendJson(res, 503, {
          ok: false,
          code: 'DESKTOP_NO_BACKEND',
          error: 'Backend API server is not configured in this standalone desktop shell. Set BARAKAH_API_TARGET or userData/barakah-data/config/backend.json to connect.'
        });
        return;
      }
      proxyApiRequest(req, res, backendConfig.targetUrl, `${requestPath}${requestSearch}`);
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

  // Deterministic port binding order for stable origin persistence
  let portCandidates;
  if (typeof options.port === 'number') {
    portCandidates = [options.port];
  } else if (Array.isArray(options.preferredPorts) && options.preferredPorts.length > 0) {
    portCandidates = options.preferredPorts;
  } else {
    const envPort = Number.parseInt(process.env.BARAKAH_BRIDGE_PORT || '', 10);
    if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) {
      portCandidates = [envPort, ...DEFAULT_PREFERRED_PORTS.filter((p) => p !== envPort), 0];
    } else {
      portCandidates = [...DEFAULT_PREFERRED_PORTS, 0];
    }
  }

  let boundPort = null;
  let lastError = null;
  for (const candidate of portCandidates) {
    try {
      boundPort = await tryListen(server, candidate, host);
      break;
    } catch (err) {
      lastError = err;
      if (err && err.code !== 'EADDRINUSE') throw err;
    }
  }

  if (boundPort === null) {
    throw lastError || new Error('Failed to bind local loopback bridge server.');
  }

  return {
    server,
    host,
    port: boundPort,
    origin: `http://${host}:${boundPort}`,
    usedFallbackEphemeral: boundPort > 0 && !DEFAULT_PREFERRED_PORTS.includes(boundPort) && options.port === undefined,
    backendConfigured: Boolean(backendConfig.targetUrl),
    backendOrigin: backendConfig.targetUrl ? backendConfig.targetUrl.origin : null,
    close: () =>
      new Promise((closeResolve) => {
        server.close(() => closeResolve());
      })
  };
}

module.exports = {
  createBridgeServer,
  DEFAULT_PREFERRED_PORTS,
  MIME_TYPES,
  normalizeApiTarget,
  readBackendConfig
};
