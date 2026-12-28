'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const webRoot = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const isDev = args.includes('--dev');
const distIndex = path.join(webRoot, 'dist', 'index.html');

if (!isDev && !fs.existsSync(distIndex)) {
  console.error('Bundled frontend not found at web/dist/index.html.');
  console.error('Run "npm run build" inside web/ before launching desktop mode.');
  process.exit(1);
}

let electronBin;
try {
  electronBin = require('electron');
} catch {
  console.error('Electron binary is not installed in web/node_modules.');
  console.error('Install desktop dependencies using package.desktop.json in an isolated setup before running.');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (isDev) {
  env.BARAKAH_DEV_URL = env.BARAKAH_DEV_URL || 'http://127.0.0.1:3000';
  console.log(`Launching Barakah Bepaar Electron in dev mode (${env.BARAKAH_DEV_URL})...`);
} else {
  delete env.BARAKAH_DEV_URL;
  console.log('Launching Barakah Bepaar Electron with bundled web/dist/ (no dev server required)...');
}

const child = spawn(electronBin, ['.'], {
  cwd: webRoot,
  env,
  stdio: 'inherit',
  windowsHide: false
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
