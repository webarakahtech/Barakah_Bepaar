#!/usr/bin/env node
/**
 * Verifies Release Candidate Manifest integrity, SHA-256 checksums, clean PHP/web archive
 * contents, and git/version traceability.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyProductionArtifact } from './build-prod-artifact.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let manifestPath = '';
  let releaseDir = path.join(ROOT, 'web', 'release');
  let requireDesktop = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--manifest' && argv[i + 1]) manifestPath = path.resolve(process.cwd(), argv[++i]);
    else if (a === '--release-dir' && argv[i + 1]) releaseDir = path.resolve(process.cwd(), argv[++i]);
    else if (a === '--require-desktop') requireDesktop = true;
  }
  return { manifestPath, releaseDir, requireDesktop };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

const { manifestPath, releaseDir, requireDesktop } = parseArgs(process.argv.slice(2));
if (!manifestPath || !fs.existsSync(manifestPath)) {
  throw new Error(`Missing --manifest path: ${manifestPath}`);
}

const outDir = path.dirname(manifestPath);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
assert.ok(fs.existsSync(sumsPath), 'Missing SHA256SUMS.txt next to manifest');

const sumsText = fs.readFileSync(sumsPath, 'utf8');
assert.match(manifest.git?.commitSha || '', /^[0-9a-f]{40}$/i, 'Manifest must carry full 40-char git SHA');
assert.ok(Array.isArray(manifest.artifacts) && manifest.artifacts.length >= 1, 'Manifest must list artifacts');

const seenKinds = new Set();
const tempExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-manifest-verify-'));
try {
  for (const item of manifest.artifacts) {
    seenKinds.add(item.kind);
    const searchBases = [outDir, ...(releaseDir ? [releaseDir] : [])];
    const resolvedPath = searchBases.map((b) => path.join(b, item.relativePath)).find((p) => fs.existsSync(p));
    assert.ok(resolvedPath, `Missing artifact referenced by manifest: ${item.relativePath}`);

    const actualSize = fs.statSync(resolvedPath).size;
    assert.equal(actualSize, item.sizeBytes, `Size mismatch for ${item.relativePath}`);

    const actualHash = sha256File(resolvedPath);
    assert.equal(actualHash, String(item.sha256).toUpperCase(), `SHA-256 mismatch for ${item.relativePath}`);
    assert.ok(
      sumsText.toLowerCase().includes(`${actualHash.toLowerCase()}  ${item.relativePath.toLowerCase()}`),
      `SHA256SUMS.txt missing entry for ${item.relativePath}`
    );

    if (item.kind === 'production_web_and_api_archive') {
      const extDir = path.join(tempExtract, 'backend');
      fs.mkdirSync(extDir, { recursive: true });
      execFileSync('tar', ['-xzf', resolvedPath, '-C', extDir], { stdio: 'pipe' });
      const errors = verifyProductionArtifact(extDir, { requirePhp: false });
      assert.deepEqual(errors, [], `Production archive failed verification: ${errors.join('; ')}`);
    }

    if (item.kind.endsWith('installer') || item.kind.endsWith('executable')) {
      assert.notEqual(
        item.authenticode?.status,
        undefined,
        'Windows executables must record explicit Authenticode status'
      );
      if (manifest.desktopPackaging?.signAndEditExecutable === false && item.authenticode?.status === 'Valid') {
        throw new Error('Unexpected Valid Authenticode status when signing is disabled');
      }
    }
  }

  assert.ok(seenKinds.has('production_web_and_api_archive'), 'Manifest missing production_web_and_api_archive');
  if (requireDesktop) {
    assert.ok(seenKinds.has('windows_nsis_installer'), 'Manifest missing windows_nsis_installer');
    assert.ok(seenKinds.has('windows_portable_executable'), 'Manifest missing windows_portable_executable');
    assert.ok(seenKinds.has('electron_asar_bundle'), 'Manifest missing electron_asar_bundle');
  }
} finally {
  fs.rmSync(tempExtract, { recursive: true, force: true });
}

console.log(`Release manifest verified OK (${manifest.artifacts.length} artifacts, v${manifest.version} @ ${manifest.git.shortSha}).`);

