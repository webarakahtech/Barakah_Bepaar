#!/usr/bin/env node
/**
 * Assembles the clean production artifact directory (matching .github/workflows/build-production.yml)
 * and enforces strict REC-02-PROD verification gates so test-only fault injection, QA hooks,
 * and QA-only files can NEVER ship into the production artifact.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let outDir = path.join(ROOT, '.prod-pkg-verify');
  let verifyOnly = false;
  let requirePhp = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) {
      outDir = path.resolve(process.cwd(), argv[++i]);
    } else if (a === '--verify-only') {
      verifyOnly = true;
    } else if (a === '--require-php') {
      requirePhp = true;
    }
  }
  return { outDir, verifyOnly, requirePhp };
}

const EXPECTED_PROD_PHP = [
  'auth.php',
  'config.example.php',
  'db.php',
  'delta.php',
  'health.php',
  'pos_bill.php',
  'stock_rules.php',
  'store.php',
  'sync.php',
  'users.php'
].sort();

const FORBIDDEN_FILENAMES = [
  'config.php',
  'qa_php_router.php',
  'qa_reset.php',
  'seed_mysql_qa.php'
];

const FORBIDDEN_DIR_NAMES = new Set(['tests', 'tests-e2e', 'qa-staging', '.github']);

const FORBIDDEN_CONTENT_PATTERNS = [
  /BARAKAH_QA_ALLOW_FAULT_INJECTION/i,
  /qa_maybe_inject_fault/i,
  /HTTP_X_QA_FAULT_INJECT/i,
  /X-QA-Fault-Inject/i,
  /QA fault injected/i,
  /allocate_after_first_mutation/i,
  /allocate_before_commit/i,
  /qa_reset\.php/i,
  /qa-staging-ribbon/i,
  /seed_mysql_qa/i,
  /QA_PHP_MYSQL_SEED/i
];

const TEXT_EXTENSIONS = new Set([
  '.php',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.css',
  '.html',
  '.json',
  '.sql',
  '.txt'
]);

function walkFiles(dir, relBase = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push({ type: 'dir', abs, rel, name: entry.name });
      results.push(...walkFiles(abs, rel));
    } else {
      results.push({ type: 'file', abs, rel, name: entry.name });
    }
  }
  return results;
}

export function assembleProductionArtifact(outDir) {
  const distDir = path.join(ROOT, 'web', 'dist');
  const apiDir = path.join(ROOT, 'api');
  const gitignorePath = path.join(ROOT, '.gitignore');

  if (!fs.existsSync(distDir) || !fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(`Built frontend web/dist missing at ${distDir}. Run npm run build first.`);
  }
  if (!fs.existsSync(apiDir)) {
    throw new Error(`API directory missing at ${apiDir}.`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'api'), { recursive: true });

  fs.cpSync(distDir, outDir, { recursive: true });
  for (const f of fs.readdirSync(apiDir)) {
    if (!f.endsWith('.php') || f === 'config.php') continue;
    fs.copyFileSync(path.join(apiDir, f), path.join(outDir, 'api', f));
  }
  if (fs.existsSync(gitignorePath)) {
    fs.copyFileSync(gitignorePath, path.join(outDir, '.gitignore'));
  }
}

export function verifyProductionArtifact(outDir, { requirePhp = false } = {}) {
  const errors = [];
  if (!fs.existsSync(outDir)) {
    return [`Artifact directory does not exist: ${outDir}`];
  }
  if (!fs.existsSync(path.join(outDir, 'index.html'))) {
    errors.push('Missing built index.html in production artifact root.');
  }

  const prodApiDir = path.join(outDir, 'api');
  if (!fs.existsSync(prodApiDir)) {
    errors.push('Missing api/ directory in production artifact.');
  } else {
    const actualPhp = fs
      .readdirSync(prodApiDir)
      .filter(f => f.endsWith('.php'))
      .sort();
    const unexpected = actualPhp.filter(f => !EXPECTED_PROD_PHP.includes(f));
    const missing = EXPECTED_PROD_PHP.filter(f => !actualPhp.includes(f));
    if (unexpected.length > 0) {
      errors.push(`Unexpected PHP file(s) in production artifact api/: ${unexpected.join(', ')}`);
    }
    if (missing.length > 0) {
      errors.push(`Missing expected PHP file(s) in production artifact api/: ${missing.join(', ')}`);
    }
  }

  const entries = walkFiles(outDir);
  for (const entry of entries) {
    if (entry.type === 'dir' && FORBIDDEN_DIR_NAMES.has(entry.name.toLowerCase())) {
      errors.push(`Forbidden QA/CI directory present in production artifact: ${entry.rel}`);
      continue;
    }
    if (entry.type === 'file') {
      const lowerName = entry.name.toLowerCase();
      if (FORBIDDEN_FILENAMES.includes(lowerName) || /^qa[_-]/.test(lowerName)) {
        errors.push(`Forbidden QA/config file in production artifact: ${entry.rel}`);
      }
      if (/\.(exe|msi|blockmap|dmg|appimage)$/i.test(lowerName)) {
        errors.push(`Forbidden desktop binary in web/API production artifact: ${entry.rel}`);
      }
      const ext = path.extname(lowerName);
      if (TEXT_EXTENSIONS.has(ext)) {
        const content = fs.readFileSync(entry.abs, 'utf8');
        for (const pat of FORBIDDEN_CONTENT_PATTERNS) {
          if (pat.test(content)) {
            errors.push(`Forbidden QA/fault-injection pattern ${pat} found in ${entry.rel}`);
          }
        }
        if (entry.rel.startsWith('api/') && /\bgetenv\s*\(/.test(content)) {
          errors.push(`Forbidden getenv() call found in production PHP file: ${entry.rel}`);
        }
      }
    }
  }

  if (fs.existsSync(prodApiDir)) {
    let phpAvailable = true;
    try {
      execFileSync('php', ['-v'], { stdio: 'ignore' });
    } catch {
      phpAvailable = false;
    }
    if (!phpAvailable && requirePhp) {
      errors.push('PHP CLI required (--require-php) to syntax-check production artifact api/*.php.');
    } else if (phpAvailable) {
      for (const f of fs.readdirSync(prodApiDir)) {
        if (!f.endsWith('.php')) continue;
        try {
          execFileSync('php', ['-l', path.join(prodApiDir, f)], { stdio: 'pipe' });
        } catch (err) {
          errors.push(`PHP syntax error in ${f}: ${String(err.message || err)}`);
        }
      }
    }
  }

  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const { outDir, verifyOnly, requirePhp } = parseArgs(process.argv.slice(2));
  if (!verifyOnly) {
    assembleProductionArtifact(outDir);
  }
  const errors = verifyProductionArtifact(outDir, { requirePhp });
  if (errors.length > 0) {
    console.error(`PRODUCTION ARTIFACT VERIFICATION FAILED (${errors.length} issue(s)):`);
    for (const e of errors) console.error(` - ${e}`);
    process.exit(1);
  }
  console.log(`Production artifact verified clean at ${outDir} (${EXPECTED_PROD_PHP.length} PHP files, 0 QA hooks).`);
}
