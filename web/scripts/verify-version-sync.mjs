import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '..');

const pkg = JSON.parse(fs.readFileSync(path.join(webRoot, 'package.json'), 'utf8'));
const desktopPkgPath = path.join(webRoot, 'package.desktop.json');
const hasDesktopPkg = fs.existsSync(desktopPkgPath);
const desktopPkg = hasDesktopPkg ? JSON.parse(fs.readFileSync(desktopPkgPath, 'utf8')) : null;
const versionTs = fs.readFileSync(path.join(webRoot, 'src', 'lib', 'version.ts'), 'utf8');

const match = versionTs.match(/export\s+const\s+APP_VERSION\s*=\s*["']([^"']+)["']/);
if (!match) {
  console.error('Could not parse APP_VERSION from src/lib/version.ts');
  process.exit(1);
}

const tsVersion = match[1].trim();
const semverRe = /^\d+\.\d+\.\d+$/;
if (!semverRe.test(tsVersion)) {
  console.error(`Invalid semantic version "${tsVersion}" in src/lib/version.ts (expected MAJOR.MINOR.PATCH)`);
  process.exit(1);
}

const errors = [];
if (pkg.version !== tsVersion) {
  errors.push(`package.json version (${pkg.version}) !== version.ts (${tsVersion})`);
}
if (desktopPkg && desktopPkg.version !== tsVersion) {
  errors.push(`package.desktop.json version (${desktopPkg.version}) !== version.ts (${tsVersion})`);
}

if (errors.length > 0) {
  console.error('Version synchronization check failed:');
  for (const err of errors) console.error(` - ${err}`);
  process.exit(1);
}

const checkedTargets = ['version.ts', 'package.json', ...(hasDesktopPkg ? ['package.desktop.json'] : [])];
console.log(`Version sync verified (v${tsVersion} across ${checkedTargets.join(', ')}).`);
