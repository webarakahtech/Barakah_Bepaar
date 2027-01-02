#!/usr/bin/env node
/**
 * Repeatable Release Candidate Packaging & SHA-256 Traceability Manifest Generator.
 *
 * Produces:
 *  - Clean production backend archive (.tar.gz via system tar) verified free of QA hooks
 *  - SHA256SUMS.txt covering backend archive + any built Windows installer/portable/unpacked binaries
 *  - release-manifest-<version>-<shortSha>.json tracing exact commit SHA, branch, version, and signing state
 *
 * Does NOT alter shared version metadata, tag/publish releases, or forge code-signing claims.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleProductionArtifact, verifyProductionArtifact } from './build-prod-artifact.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let outDir = path.join(ROOT, 'release-manifest-out');
  let releaseDir = path.join(ROOT, 'web', 'release');
  let skipBackendArchive = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) outDir = path.resolve(process.cwd(), argv[++i]);
    else if (a === '--release-dir' && argv[i + 1]) releaseDir = path.resolve(process.cwd(), argv[++i]);
    else if (a === '--skip-backend-archive') skipBackendArchive = true;
  }
  return { outDir, releaseDir, skipBackendArchive };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

function gitValue(args, fallback = 'unknown') {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return fallback;
  }
}

function checkWindowsSigningStatus(exePath) {
  if (process.platform !== 'win32' || !fs.existsSync(exePath)) {
    return { checkedOnPlatform: process.platform, status: 'NotChecked' };
  }
  try {
    const esc = exePath.replace(/'/g, "''");
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$s = Get-AuthenticodeSignature -FilePath '${esc}'; @{ Status=$s.Status.ToString(); StatusMessage=$s.StatusMessage; Signer=if($s.SignerCertificate){$s.SignerCertificate.Subject}else{$null} } | ConvertTo-Json -Compress`
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
    const parsed = JSON.parse(out);
    return {
      checkedOnPlatform: 'win32',
      status: String(parsed.Status || 'Unknown'),
      signer: parsed.Signer || null,
      statusMessage: parsed.StatusMessage || ''
    };
  } catch (err) {
    return { checkedOnPlatform: 'win32', status: 'CheckFailed', error: String(err.message || err) };
  }
}

const { outDir, releaseDir, skipBackendArchive } = parseArgs(process.argv.slice(2));
const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'package.json'), 'utf8'));
const pkgDesktop = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'package.desktop.json'), 'utf8'));
const builderCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'electron-builder.json'), 'utf8'));

if (pkgJson.version !== pkgDesktop.version) {
  throw new Error(`Version mismatch: package.json (${pkgJson.version}) !== package.desktop.json (${pkgDesktop.version})`);
}

const version = pkgJson.version;
const commitSha = gitValue(['rev-parse', 'HEAD']);
const shortSha = commitSha.slice(0, 7);
const branch = gitValue(['rev-parse', '--abbrev-ref', 'HEAD']);
const workingTreeDirty = gitValue(['status', '--porcelain'], '') !== '';

fs.mkdirSync(outDir, { recursive: true });

const artifacts = [];

if (!skipBackendArchive) {
  const stagingDir = path.join(outDir, `_prod_stage_${shortSha}`);
  assembleProductionArtifact(stagingDir);
  const errors = verifyProductionArtifact(stagingDir, { requirePhp: false });
  if (errors.length > 0) {
    throw new Error(`Production artifact verification failed:\n${errors.join('\n')}`);
  }
  const archiveName = `barakah-bepaar-production-${version}-${shortSha}.tar.gz`;
  const archivePath = path.join(outDir, archiveName);
  execFileSync('tar', ['-czf', archivePath, '-C', stagingDir, '.'], { stdio: 'pipe' });
  fs.rmSync(stagingDir, { recursive: true, force: true });

  artifacts.push({
    kind: 'production_web_and_api_archive',
    fileName: archiveName,
    relativePath: archiveName,
    sizeBytes: fs.statSync(archivePath).size,
    sha256: sha256File(archivePath),
    signed: null
  });
}

const desktopTargets = [
  { kind: 'windows_nsis_installer', fileName: `Barakah-Bepaar-Setup-${version}-x64.exe` },
  { kind: 'windows_portable_executable', fileName: `Barakah-Bepaar-${version}-Portable-x64.exe` },
  { kind: 'windows_unpacked_binary', fileName: path.join('win-unpacked', 'Barakah Bepaar.exe') },
  { kind: 'electron_asar_bundle', fileName: path.join('win-unpacked', 'resources', 'app.asar') }
];

for (const target of desktopTargets) {
  const absPath = path.join(releaseDir, target.fileName);
  if (!fs.existsSync(absPath)) continue;
  const sigInfo = target.fileName.toLowerCase().endsWith('.exe') ? checkWindowsSigningStatus(absPath) : null;
  artifacts.push({
    kind: target.kind,
    fileName: path.basename(target.fileName),
    relativePath: target.fileName.replace(/\\/g, '/'),
    sizeBytes: fs.statSync(absPath).size,
    sha256: sha256File(absPath),
    authenticode: sigInfo
  });
}

if (artifacts.length === 0) {
  throw new Error('No release artifacts found or assembled.');
}

const manifestName = `release-manifest-${version}-${shortSha}.json`;
const checksumsName = 'SHA256SUMS.txt';

const manifest = {
  schemaVersion: '1.0',
  generatedAt: new Date().toISOString(),
  version,
  git: {
    commitSha,
    shortSha,
    branch,
    workingTreeDirty
  },
  desktopPackaging: {
    appId: builderCfg.appId,
    productName: builderCfg.productName,
    electronVersion: pkgDesktop.devDependencies?.electron || null,
    electronBuilderVersion: pkgDesktop.devDependencies?.['electron-builder'] || null,
    signAndEditExecutable: Boolean(builderCfg.win?.signAndEditExecutable)
  },
  artifacts
};

fs.writeFileSync(path.join(outDir, manifestName), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
const sumLines = artifacts.map((a) => `${a.sha256.toLowerCase()}  ${a.relativePath}`);
fs.writeFileSync(path.join(outDir, checksumsName), sumLines.join('\n') + '\n', 'utf8');

// Also write ready-to-upload /downloads/desktop-release.json metadata matching exact built installer bytes & SHA-256
const installerArt = artifacts.find((a) => a.kind === 'windows_nsis_installer');
const portableArt = artifacts.find((a) => a.kind === 'windows_portable_executable');
const desktopReleaseMeta = {
  schemaVersion: '1.0',
  appName: 'Barakah Bepaar',
  version,
  architecture: 'Windows x64 (64-bit)',
  installerFilename: `Barakah-Bepaar-Setup-${version}-x64.exe`,
  downloadPath: `/downloads/Barakah-Bepaar-Setup-${version}-x64.exe`,
  portableFilename: `Barakah-Bepaar-${version}-Portable-x64.exe`,
  portableDownloadPath: `/downloads/Barakah-Bepaar-${version}-Portable-x64.exe`,
  sizeBytes: installerArt ? installerArt.sizeBytes : null,
  sha256: installerArt ? installerArt.sha256.toLowerCase() : null,
  portableSizeBytes: portableArt ? portableArt.sizeBytes : null,
  portableSha256: portableArt ? portableArt.sha256.toLowerCase() : null,
  signed: Boolean(installerArt?.authenticode?.status === 'Valid'),
  authenticodeStatus: installerArt?.authenticode?.status || 'NotSigned',
  defaultBackendUrl: 'https://bepaar.barakahtechnologies.com',
  minWindows: 'Windows 10 / Windows 11 (64-bit)',
  commitSha,
  shortSha,
  generatedAt: manifest.generatedAt,
  publishNote: 'Upload the matching .exe binary and this desktop-release.json to Hostinger /public_html/downloads/ without modifying files manually.'
};
fs.writeFileSync(path.join(outDir, 'desktop-release.json'), JSON.stringify(desktopReleaseMeta, null, 2) + '\n', 'utf8');

console.log(`Release manifest written: ${path.join(outDir, manifestName)}`);
console.log(`Checksums written: ${path.join(outDir, checksumsName)}`);
console.log(`Desktop download metadata written: ${path.join(outDir, 'desktop-release.json')}`);
console.log(`Tracked commit: ${commitSha} (${branch}, v${version}, artifacts=${artifacts.length})`);

