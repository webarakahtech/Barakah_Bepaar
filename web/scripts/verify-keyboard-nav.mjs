import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

function read(rel) {
  return fs.readFileSync(path.join(srcRoot, rel), 'utf8');
}

const navSrc = read('lib/keyboardNav.ts');
const mdiSrc = read('components/MdiShell.tsx');
const posSrc = read('components/PosBillingScreen.tsx');

const assertions = [
  ['keyboardNav.ts exports handleGlobalSpatialKeyboardNav', navSrc.includes('export function handleGlobalSpatialKeyboardNav')],
  ['keyboardNav.ts supports .win-modal-window', navSrc.includes('.win-modal-window')],
  ['keyboardNav.ts supports .win-overlay-backdrop .win-child-window', navSrc.includes('.win-overlay-backdrop .win-child-window')],
  ['keyboardNav.ts supports .win-child-window', navSrc.includes('.win-child-window')],
  ['keyboardNav.ts supports .win-pos-docked', navSrc.includes('.win-pos-docked')],
  ['MdiShell.tsx wires handleGlobalSpatialKeyboardNav', mdiSrc.includes('handleGlobalSpatialKeyboardNav')],
  ['PosBillingScreen.tsx mounts inside .win-pos-docked or .win-child-window', posSrc.includes('win-pos-docked') || posSrc.includes('win-child-window')],
  ['PosBillingScreen.tsx preserves data-nav-order logical navigation', posSrc.includes('data-nav-order="100"') && posSrc.includes('data-nav-order="200"')]
];

const failures = assertions.filter(([, ok]) => !ok);
if (failures.length > 0) {
  console.error('Keyboard Navigation Regression Lock FAILED:');
  failures.forEach(([msg]) => console.error(`  - ${msg}`));
  process.exit(1);
}

console.log(`Keyboard navigation contract verified (${assertions.length}/${assertions.length} checks passed).`);
