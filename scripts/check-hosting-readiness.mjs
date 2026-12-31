#!/usr/bin/env node
/**
 * Non-destructive HTTP/TLS Hosting & OpenSSL ECDSA Readiness Verification.
 * Runs read-only checks against --base-url (synthetic/staging server) or ephemeral local check.
 */
import assert from 'node:assert/strict';

function parseArgs(argv) {
  let baseUrl = '';
  let requireHttps = false;
  let testUsername = '';
  let testPassword = '';
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base-url' && argv[i + 1]) baseUrl = argv[++i].replace(/\/+$/, '');
    else if (a === '--require-https') requireHttps = true;
    else if (a === '--test-user' && argv[i + 1]) testUsername = argv[++i];
    else if (a === '--test-pass' && argv[i + 1]) testPassword = argv[++i];
  }
  return { baseUrl, requireHttps, testUsername, testPassword };
}

const { baseUrl, requireHttps, testUsername, testPassword } = parseArgs(process.argv.slice(2));
if (!baseUrl) {
  throw new Error('Usage: node scripts/check-hosting-readiness.mjs --base-url https://... [--require-https] [--test-user U --test-pass P]');
}

const parsed = new URL(baseUrl);
if (requireHttps) {
  assert.equal(parsed.protocol, 'https:', `Hosting URL must enforce HTTPS, got ${parsed.protocol}`);
}

const healthRes = await fetch(`${baseUrl}/api/health.php`);
assert.equal(healthRes.status, 200, `/api/health.php returned HTTP ${healthRes.status}`);
const healthJson = await healthRes.json();
assert.equal(healthJson.dbConnected, true, 'API health must report dbConnected: true');
assert.equal('phpVersion' in healthJson, false, 'Unauthenticated health check must redact phpVersion');
assert.equal('counts' in healthJson, false, 'Unauthenticated health check must redact record counts');

const meUnauth = await fetch(`${baseUrl}/api/auth.php?action=me`);
assert.equal(meUnauth.status, 401, `Unauthenticated auth?action=me must return 401, got ${meUnauth.status}`);

const syncUnauth = await fetch(`${baseUrl}/api/sync.php?action=catalog`);
assert.equal(syncUnauth.status, 401, `Unauthenticated sync?action=catalog must return 401, got ${syncUnauth.status}`);

if (testUsername && testPassword) {
  const loginRes = await fetch(`${baseUrl}/api/auth.php?action=login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: testUsername, password: testPassword, loginMode: 'shop' })
  });
  assert.equal(loginRes.status, 200, `Test user login failed (${loginRes.status})`);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.offlineGrantAvailable, true, 'OpenSSL ECDSA P-256 offlineGrantAvailable must be true');
  assert.equal(loginJson.offlineGrantPubKeyJwk?.kty, 'EC');
  assert.equal(loginJson.offlineGrantPubKeyJwk?.crv, 'P-256');
  assert.ok(typeof loginJson.offlineGrantSig === 'string' && loginJson.offlineGrantSig.length > 20);
  console.log(`Hosting OpenSSL ECDSA offlineGrant verified (${testUsername}, crv=P-256).`);
}

console.log(`Non-destructive hosting readiness PASSED for ${baseUrl} (health=200, auth-gate=401, sync-gate=401).`);

