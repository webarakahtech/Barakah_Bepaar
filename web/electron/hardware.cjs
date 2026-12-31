'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { resolveWithinDir } = require('./ipc-validation.cjs');

const VALID_PAPER_WIDTHS = new Set(['58mm', '80mm']);
const MAX_PRINT_HTML_BYTES = 512 * 1024; // 512 KB
const PRINT_TIMEOUT_MS = 15_000;

// Standard ESC/POS cash drawer kick: ESC p m t1 t2 (Pin 2, 50ms on, 500ms off)
const ESCPOS_DRAWER_KICK_BYTES = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);

// Tracks successfully triggered committed invoices to prevent duplicate cash drawer kicks.
const triggeredDrawerKeys = new Set();
// Tracks backend-verified CASH/SPLIT invoices committed via main-process bridge-server HTTP proxy.
const committedCashInvoices = new Map();
// Tracks main-process verified authentication session from backend /api/auth.php responses.
const activeDesktopSession = {
  authenticated: false,
  username: null,
  role: null,
  shopId: null,
  updatedAt: null
};

function canEnableSimulation({ isPackaged = false } = {}) {
  // Production packaged builds MUST strictly forbid hardware simulation regardless of env flags.
  return !isPackaged;
}

// In-memory simulation state (strictly locked out in production packaged releases)
const simulationState = {
  enabled: false,
  lockedOutInProduction: false,
  disconnectedPrinters: new Set(),
  failNextPrintReason: null,
  failNextDrawerReason: null,
  simulatedPrinters: [
    {
      name: 'Barakah-Thermal-80mm-Sim',
      displayName: 'Barakah Thermal 80mm (Simulated)',
      description: 'Simulated 80mm ESC/POS Receipt Printer',
      status: 0,
      isDefault: true
    },
    {
      name: 'Barakah-Thermal-58mm-Sim',
      displayName: 'Barakah Thermal 58mm (Simulated)',
      description: 'Simulated 58mm ESC/POS Receipt Printer',
      status: 0,
      isDefault: false
    }
  ]
};

function configureHardwareEnvironment({ isPackaged = false, dataDir = null } = {}) {
  const allowed = canEnableSimulation({ isPackaged });
  if (!allowed) {
    simulationState.enabled = false;
    simulationState.lockedOutInProduction = true;
    simulationState.failNextPrintReason = null;
    simulationState.failNextDrawerReason = null;
    simulationState.disconnectedPrinters.clear();
    if (process.env.BARAKAH_HARDWARE_SIMULATION === '1' || process.env.BARAKAH_ALLOW_HW_SIM === '1') {
      logHardwareEvent(dataDir, {
        type: 'simulation_blocked_in_production',
        message: 'Hardware simulation flags ignored in packaged production build.'
      });
    }
    return { simulationAllowed: false, enabled: false };
  }

  simulationState.lockedOutInProduction = false;
  if (process.env.BARAKAH_HARDWARE_SIMULATION === '1') {
    simulationState.enabled = true;
  }
  return { simulationAllowed: true, enabled: simulationState.enabled };
}

function logHardwareEvent(dataDir, event) {
  if (!dataDir) return;
  try {
    const logPath = resolveWithinDir(path.join(dataDir, 'logs'), 'hardware-events.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      ...event
    });
    fs.appendFileSync(logPath, `${line}\n`, 'utf8');
  } catch {
    // Non-fatal diagnostic log
  }
}

function setSimulationConfig(cfg = {}) {
  if (simulationState.lockedOutInProduction) {
    const err = new Error('Hardware simulation is disabled in packaged production releases.');
    err.code = 'ERR_HW_SIMULATION_FORBIDDEN_IN_PRODUCTION';
    throw err;
  }
  if (typeof cfg.enabled === 'boolean') {
    simulationState.enabled = cfg.enabled;
  }
  if (Array.isArray(cfg.disconnectedPrinters)) {
    simulationState.disconnectedPrinters = new Set(cfg.disconnectedPrinters.map(String));
  }
  if (cfg.failNextPrintReason !== undefined) {
    simulationState.failNextPrintReason = cfg.failNextPrintReason ? String(cfg.failNextPrintReason) : null;
  }
  if (cfg.failNextDrawerReason !== undefined) {
    simulationState.failNextDrawerReason = cfg.failNextDrawerReason ? String(cfg.failNextDrawerReason) : null;
  }
  return getSimulationConfig();
}

function getSimulationConfig() {
  return {
    enabled: simulationState.lockedOutInProduction ? false : simulationState.enabled,
    lockedOutInProduction: simulationState.lockedOutInProduction,
    disconnectedPrinters: Array.from(simulationState.disconnectedPrinters),
    failNextPrintReason: simulationState.failNextPrintReason,
    failNextDrawerReason: simulationState.failNextDrawerReason
  };
}

function computeCashTenderAmount(paymentMode, payload = {}) {
  const mode = String(paymentMode || '').trim().toUpperCase();
  if (mode === 'CASH') {
    const raw = payload.cashAmount ?? payload.paidAmount ?? payload.netAmount ?? 0;
    const amt = Number(raw);
    return Number.isFinite(amt) && amt > 0 ? amt : 0;
  }
  if (mode === 'SPLIT') {
    const splitObj = payload.paymentBreakdown && typeof payload.paymentBreakdown === 'object'
      ? (payload.paymentBreakdown.split || payload.paymentBreakdown)
      : payload.split;
    const raw = (splitObj && splitObj.cashAmount) ?? payload.cashAmount ?? 0;
    const amt = Number(raw);
    return Number.isFinite(amt) && amt > 0 ? amt : 0;
  }
  return 0;
}

function registerCommittedCashInvoice(invoice, source = 'api_commit') {
  if (!invoice || typeof invoice !== 'object') return false;
  if (invoice.isEstimate === true) return false;
  if (String(invoice.status || '').trim().toLowerCase() === 'cancelled') return false;

  const mode = String(invoice.paymentMode || '').trim().toUpperCase();
  if (mode !== 'CASH' && mode !== 'SPLIT') return false;

  const cashAmount = computeCashTenderAmount(mode, invoice);
  if (!Number.isFinite(cashAmount) || cashAmount <= 0) return false;

  const billId = typeof invoice.id === 'string'
    ? invoice.id.trim()
    : (typeof invoice.billId === 'string' ? invoice.billId.trim() : '');
  const billNo = typeof invoice.billNo === 'string' ? invoice.billNo.trim() : '';
  const operationId = typeof invoice.operationId === 'string' ? invoice.operationId.trim() : '';
  const keys = [billId, operationId, billNo].filter(Boolean);
  if (keys.length === 0) return false;

  const entry = {
    billId,
    billNo,
    operationId,
    paymentMode: mode,
    cashAmount,
    source,
    recordedAt: new Date().toISOString()
  };
  for (const key of keys) {
    committedCashInvoices.set(key, entry);
  }
  return true;
}

function setDesktopAuthSession(session) {
  if (!session || session.authenticated !== true) {
    activeDesktopSession.authenticated = false;
    activeDesktopSession.username = null;
    activeDesktopSession.role = null;
    activeDesktopSession.shopId = null;
    activeDesktopSession.updatedAt = new Date().toISOString();
    return { ...activeDesktopSession };
  }
  activeDesktopSession.authenticated = true;
  activeDesktopSession.username = typeof session.username === 'string' ? session.username.trim().toUpperCase() : null;
  activeDesktopSession.role = typeof session.role === 'string' ? session.role.trim() : null;
  activeDesktopSession.shopId = typeof session.shopId === 'string' ? session.shopId.trim() : null;
  activeDesktopSession.updatedAt = new Date().toISOString();
  return { ...activeDesktopSession };
}

function getDesktopAuthSession() {
  return { ...activeDesktopSession };
}

const DRAWER_LEDGER_FILENAME = 'drawer-triggered.json';
const DRAWER_SETTING_PREFIX = 'cash_drawer_triggered:';

function readDrawerLedgerMap(dataDir) {
  if (!dataDir) return {};
  try {
    const ledgerPath = resolveWithinDir(path.join(dataDir, 'logs'), DRAWER_LEDGER_FILENAME);
    if (!fs.existsSync(ledgerPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeDrawerLedgerKeys(dataDir, keys, meta = {}) {
  if (!dataDir || !Array.isArray(keys) || keys.length === 0) return;
  try {
    const logsDir = path.join(path.resolve(dataDir), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const ledgerPath = resolveWithinDir(logsDir, DRAWER_LEDGER_FILENAME);
    const map = readDrawerLedgerMap(dataDir);
    const nowIso = new Date().toISOString();
    const record = {
      triggeredAt: nowIso,
      billId: meta.billId || null,
      billNo: meta.billNo || null,
      operationId: meta.operationId || null,
      reason: meta.reason || null
    };
    for (const k of keys) {
      map[k] = record;
    }
    const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(map, null, 2), 'utf8');
    fs.renameSync(tmpPath, ledgerPath);
  } catch {
    // Non-fatal fallback; SQLite local_app_settings retains durable lock when open
  }
}

function hasPersistedDrawerTrigger(sqliteDb, dataDir, keys) {
  const cleanKeys = Array.isArray(keys)
    ? keys.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean)
    : [];
  if (cleanKeys.length === 0) return false;
  if (cleanKeys.some((k) => triggeredDrawerKeys.has(k))) {
    return true;
  }

  if (sqliteDb && !sqliteDb.isClosed()) {
    try {
      const stmt = sqliteDb.prepare('SELECT setting_key FROM local_app_settings WHERE setting_key = ? LIMIT 1');
      for (const key of cleanKeys) {
        if (stmt.get(`${DRAWER_SETTING_PREFIX}${key}`)) {
          return true;
        }
      }
    } catch {
      // Fallback to JSON ledger if local_app_settings unavailable
    }
  }

  const ledgerMap = readDrawerLedgerMap(dataDir);
  return cleanKeys.some((k) => Boolean(ledgerMap[k]));
}

function recordTriggeredDrawerKeys(sqliteDb, dataDir, keys, meta = {}) {
  const cleanKeys = Array.isArray(keys)
    ? Array.from(new Set(keys.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean)))
    : [];
  if (cleanKeys.length === 0) return;

  for (const key of cleanKeys) {
    triggeredDrawerKeys.add(key);
  }

  if (sqliteDb && !sqliteDb.isClosed()) {
    try {
      const nowIso = new Date().toISOString();
      const valJson = JSON.stringify({
        triggeredAt: nowIso,
        billId: meta.billId || null,
        billNo: meta.billNo || null,
        operationId: meta.operationId || null,
        reason: meta.reason || null
      });
      const stmt = sqliteDb.prepare(
        `INSERT INTO local_app_settings (setting_key, setting_value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET
           setting_value_json = excluded.setting_value_json,
           updated_at = excluded.updated_at`
      );
      for (const key of cleanKeys) {
        stmt.run(`${DRAWER_SETTING_PREFIX}${key}`, valJson, nowIso);
      }
    } catch {
      // Fallback JSON ledger still persists below
    }
  }

  writeDrawerLedgerKeys(dataDir, cleanKeys, meta);
}

function clearDrawerDedupForTests(options = {}) {
  if (simulationState.lockedOutInProduction) return;
  triggeredDrawerKeys.clear();
  committedCashInvoices.clear();
  setDesktopAuthSession({ authenticated: false });

  if (options && options.memoryOnly === true) {
    return;
  }
  if (options && options.sqliteDb && !options.sqliteDb.isClosed()) {
    try {
      options.sqliteDb
        .prepare("DELETE FROM local_app_settings WHERE setting_key LIKE ?")
        .run(`${DRAWER_SETTING_PREFIX}%`);
    } catch {
      // ignore in tests
    }
  }
  if (options && options.dataDir) {
    try {
      const ledgerPath = resolveWithinDir(path.join(options.dataDir, 'logs'), DRAWER_LEDGER_FILENAME);
      if (fs.existsSync(ledgerPath)) fs.unlinkSync(ledgerPath);
    } catch {
      // ignore in tests
    }
  }
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizePrinterInfo(p) {
  const statusNum = Number(p && p.status !== undefined ? p.status : 0);
  const name = String((p && p.name) || '').trim();
  const simActive = !simulationState.lockedOutInProduction && simulationState.enabled;
  const disconnected = (simActive && simulationState.disconnectedPrinters.has(name)) || statusNum !== 0;
  return {
    name,
    displayName: String((p && (p.displayName || p.name)) || '').trim(),
    description: String((p && p.description) || '').trim(),
    status: statusNum,
    isDefault: Boolean(p && p.isDefault),
    online: !disconnected,
    simulated: simActive
  };
}

async function listPrinters(webContents) {
  const simActive = !simulationState.lockedOutInProduction && simulationState.enabled;
  let rawList = [];
  if (simActive) {
    rawList = simulationState.simulatedPrinters;
  } else if (webContents && typeof webContents.getPrintersAsync === 'function') {
    try {
      rawList = await webContents.getPrintersAsync();
    } catch {
      rawList = [];
    }
  }
  return (Array.isArray(rawList) ? rawList : [])
    .filter((p) => p && typeof p.name === 'string' && p.name.trim())
    .map(normalizePrinterInfo);
}

function formatEscPosTextReceipt(receipt = {}, paperWidth = '80mm') {
  const widthCols = paperWidth === '58mm' ? 32 : 48;
  const lineSep = '-'.repeat(widthCols);
  const center = (txt) => {
    const s = String(txt || '').slice(0, widthCols);
    const pad = Math.max(0, Math.floor((widthCols - s.length) / 2));
    return ' '.repeat(pad) + s;
  };
  const lr = (left, right) => {
    const r = String(right || '');
    const maxL = Math.max(1, widthCols - r.length - 1);
    const l = String(left || '').slice(0, maxL);
    const gap = Math.max(1, widthCols - l.length - r.length);
    return `${l}${' '.repeat(gap)}${r}`;
  };

  const lines = [];
  lines.push(center(String(receipt.storeTitle || 'BARAKAH BEPAAR').toUpperCase()));
  if (receipt.storeAddress) lines.push(center(receipt.storeAddress));
  if (receipt.storePhone) lines.push(center(`Phone: ${receipt.storePhone}`));
  if (receipt.storeGstin) lines.push(center(`GSTIN: ${receipt.storeGstin}`));
  lines.push(lineSep);
  lines.push(lr(`No: ${receipt.invoiceNo || '-'}`, `${receipt.date || ''} ${receipt.time || ''}`.trim()));
  lines.push(lineSep);

  for (const item of Array.isArray(receipt.items) ? receipt.items : []) {
    const name = String(item.name || '');
    const qtyRate = `${item.qty ?? 1} ${item.unit || ''} x ${Number(item.rate || 0).toFixed(2)}`.trim();
    const amt = Number(item.lineValue || 0).toFixed(2);
    lines.push(name.slice(0, widthCols));
    lines.push(lr(`  ${qtyRate}`, amt));
  }

  lines.push(lineSep);
  lines.push(lr(`Items: ${receipt.itemsCount ?? (receipt.items?.length || 0)}`, `Gross: ${Number(receipt.grossAmount || 0).toFixed(2)}`));
  lines.push(lr('BILL AMT:', `Rs.${Number(receipt.netAmount || 0).toFixed(2)}`));
  lines.push(lr(`Paid (${receipt.paymentMode || 'CASH'}):`, Number(receipt.paidAmount || 0).toFixed(2)));
  lines.push(lr('Returned:', Number(receipt.changeAmount || 0).toFixed(2)));
  lines.push(lineSep);
  lines.push(center(receipt.footer || 'THANK YOU. VISIT AGAIN.'));

  return {
    paperWidth,
    widthCols,
    text: lines.join('\n')
  };
}

function buildReceiptPrintHtml(job = {}) {
  const paperWidth = VALID_PAPER_WIDTHS.has(job.paperWidth) ? job.paperWidth : '80mm';
  const pageWidthMm = paperWidth === '58mm' ? '58mm' : '80mm';
  const fontSizePx = paperWidth === '58mm' ? '10.5px' : '11.5px';

  let bodyContent = '';
  if (typeof job.receiptHtml === 'string' && job.receiptHtml.trim()) {
    bodyContent = job.receiptHtml
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
      .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(['"]).*?\1/gi, '');
  } else {
    const formatted = formatEscPosTextReceipt(job.receiptData || {}, paperWidth);
    bodyContent = `<pre style="margin:0;white-space:pre-wrap;font-family:'Courier New',monospace;font-size:${fontSizePx};line-height:1.25;">${escapeHtml(formatted.text)}</pre>`;
  }

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  @page { size: ${pageWidthMm} auto; margin: 2mm; }
  html, body {
    margin: 0;
    padding: 0;
    width: ${pageWidthMm};
    background: #ffffff;
    color: #000000;
    font-family: 'Times New Roman', 'Noto Sans Tamil', serif;
    font-size: ${fontSizePx};
  }
</style>
</head>
<body>${bodyContent}</body>
</html>`;

  if (Buffer.byteLength(html, 'utf8') > MAX_PRINT_HTML_BYTES) {
    throw new Error('Receipt print payload exceeds maximum allowed size.');
  }
  return { html, paperWidth };
}

async function printThermalReceipt({ BrowserWindow, webContents, dataDir }, job = {}) {
  const simActive = !simulationState.lockedOutInProduction && simulationState.enabled;
  const jobId = `prt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const paperWidth = VALID_PAPER_WIDTHS.has(job.paperWidth) ? job.paperWidth : '80mm';
  const requestedPrinter = typeof job.printerName === 'string' ? job.printerName.trim() : '';
  const silent = job.silent !== false;

  const printers = await listPrinters(webContents);
  const selected = requestedPrinter
    ? printers.find((p) => p.name === requestedPrinter)
    : printers.find((p) => p.isDefault) || printers[0] || null;

  if (!selected) {
    const errRes = {
      ok: false,
      jobId,
      code: 'PRINTER_DISCONNECTED',
      message: requestedPrinter
        ? `Printer "${requestedPrinter}" is not connected or not found in OS printers.`
        : 'No thermal or system printer is connected.',
      retryable: true,
      simulated: simActive
    };
    logHardwareEvent(dataDir, { type: 'print_failed', ...errRes });
    return errRes;
  }

  if (!selected.online) {
    const errRes = {
      ok: false,
      jobId,
      printerName: selected.name,
      code: 'PRINTER_DISCONNECTED',
      message: `Printer "${selected.displayName || selected.name}" is offline or disconnected (status=${selected.status}).`,
      retryable: true,
      simulated: simActive
    };
    logHardwareEvent(dataDir, { type: 'print_failed', ...errRes });
    return errRes;
  }

  const { html } = buildReceiptPrintHtml({ ...job, paperWidth });
  const escpos = formatEscPosTextReceipt(job.receiptData || {}, paperWidth);

  if (simActive) {
    if (simulationState.failNextPrintReason) {
      const reason = simulationState.failNextPrintReason;
      simulationState.failNextPrintReason = null;
      const errRes = {
        ok: false,
        jobId,
        printerName: selected.name,
        code: 'PRINT_JOB_FAILED',
        message: `Print job failed: ${reason}`,
        failureReason: reason,
        retryable: true,
        simulated: true
      };
      logHardwareEvent(dataDir, { type: 'print_failed', ...errRes });
      return errRes;
    }

    const okRes = {
      ok: true,
      jobId,
      printerName: selected.name,
      paperWidth,
      previewText: escpos.text,
      simulated: true
    };
    logHardwareEvent(dataDir, { type: 'print_ok', jobId, printerName: selected.name, paperWidth, simulated: true });
    return okRes;
  }

  if (typeof BrowserWindow !== 'function') {
    throw new Error('BrowserWindow is unavailable for printing.');
  }

  const printWin = new BrowserWindow({
    show: false,
    width: paperWidth === '58mm' ? 240 : 340,
    height: 600,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      javascript: false
    }
  });

  try {
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    await printWin.loadURL(dataUrl);

    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve({ success: false, failureReason: 'Print spooler timed out after 15s.' });
      }, PRINT_TIMEOUT_MS);

      printWin.webContents.print(
        {
          silent,
          printBackground: true,
          deviceName: selected.name,
          margins: { marginType: 'none' }
        },
        (success, failureReason) => {
          clearTimeout(timer);
          resolve({ success: Boolean(success), failureReason: failureReason || '' });
        }
      );
    });

    if (!result.success) {
      const errRes = {
        ok: false,
        jobId,
        printerName: selected.name,
        code: 'PRINT_JOB_FAILED',
        message: `Print failed on "${selected.name}": ${result.failureReason || 'Unknown printer error'}`,
        failureReason: result.failureReason || 'Unknown printer error',
        retryable: true,
        simulated: false
      };
      logHardwareEvent(dataDir, { type: 'print_failed', ...errRes });
      return errRes;
    }

    const okRes = {
      ok: true,
      jobId,
      printerName: selected.name,
      paperWidth,
      simulated: false
    };
    logHardwareEvent(dataDir, { type: 'print_ok', jobId, printerName: selected.name, paperWidth, simulated: false });
    return okRes;
  } finally {
    if (!printWin.isDestroyed()) {
      printWin.destroy();
    }
  }
}

function sendRawBytesToWindowsPrinter(printerName, bytesBuffer) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, code: 'UNSUPPORTED_PLATFORM', message: 'RAW spooler kick is only supported on Windows.' });
      return;
    }
    const b64 = bytesBuffer.toString('base64');
    const psScript = [
      `$ErrorActionPreference = 'Stop'`,
      `$printer = ${JSON.stringify(printerName)}`,
      `$bytes = [Convert]::FromBase64String('${b64}')`,
      `$src = @"`,
      `using System; using System.Runtime.InteropServices;`,
      `public class RawSpool {`,
      `  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)] public class DOCINFOA { [MarshalAs(UnmanagedType.LPStr)] public string pDocName; [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile; [MarshalAs(UnmanagedType.LPStr)] public string pDataType; }`,
      `  [DllImport("winspool.Drv", EntryPoint="OpenPrinterA", SetLastError=true, CharSet=CharSet.Ansi)] public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);`,
      `  [DllImport("winspool.Drv", SetLastError=true)] public static extern bool ClosePrinter(IntPtr hPrinter);`,
      `  [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true, CharSet=CharSet.Ansi)] public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);`,
      `  [DllImport("winspool.Drv", SetLastError=true)] public static extern bool EndDocPrinter(IntPtr hPrinter);`,
      `  [DllImport("winspool.Drv", SetLastError=true)] public static extern bool StartPagePrinter(IntPtr hPrinter);`,
      `  [DllImport("winspool.Drv", SetLastError=true)] public static extern bool EndPagePrinter(IntPtr hPrinter);`,
      `  [DllImport("winspool.Drv", SetLastError=true)] public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);`,
      `  public static int Send(string name, byte[] data) {`,
      `    IntPtr h; if (!OpenPrinter(name, out h, IntPtr.Zero)) return Marshal.GetLastWin32Error();`,
      `    try {`,
      `      DOCINFOA di = new DOCINFOA { pDocName = "Barakah Drawer Kick", pDataType = "RAW" };`,
      `      if (!StartDocPrinter(h, 1, di)) return Marshal.GetLastWin32Error();`,
      `      if (!StartPagePrinter(h)) return Marshal.GetLastWin32Error();`,
      `      IntPtr unmanaged = Marshal.AllocCoTaskMem(data.Length);`,
      `      try { Marshal.Copy(data, 0, unmanaged, data.Length); int w; if (!WritePrinter(h, unmanaged, data.Length, out w)) return Marshal.GetLastWin32Error(); } finally { Marshal.FreeCoTaskMem(unmanaged); }`,
      `      EndPagePrinter(h); EndDocPrinter(h); return 0;`,
      `    } finally { ClosePrinter(h); }`,
      `  }`,
      `}`,
      `"@`,
      `Add-Type -TypeDefinition $src`,
      `$rc = [RawSpool]::Send($printer, $bytes)`,
      `if ($rc -ne 0) { throw "Win32 spooler error $rc" }`
    ].join('\n');

    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 8000 }, (err, _stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          code: 'CASH_DRAWER_FAILED',
          message: (stderr || err.message || 'Windows RAW spooler error').trim()
        });
        return;
      }
      resolve({ ok: true });
    });
  });
}

function validateCommittedInvoiceDrawerRequest(sqliteDb, request, options = {}) {
  if (!request || request.authorized !== true) {
    return { ok: false, code: 'CASH_DRAWER_UNAUTHORIZED', message: 'Cash drawer pulse requires explicit authorization.' };
  }

  const authSession = options.authSession || activeDesktopSession;
  const triggerType = request.triggerType === 'ADMIN_SETTINGS_TEST' ? 'ADMIN_SETTINGS_TEST' : 'COMMITTED_INVOICE';
  if (triggerType === 'ADMIN_SETTINGS_TEST') {
    if (request.reason !== 'SETTINGS_AUTHORIZED_TEST') {
      return { ok: false, code: 'CASH_DRAWER_UNAUTHORIZED', message: 'Invalid diagnostic drawer test reason.' };
    }
    if (!authSession || authSession.authenticated !== true || authSession.role !== 'Administrator') {
      return {
        ok: false,
        code: 'CASH_DRAWER_UNAUTHORIZED',
        message: 'Diagnostic cash drawer test requires an authenticated Administrator session.'
      };
    }
    return { ok: true, triggerType, dedupKeys: [] };
  }

  if (request.isEstimate === true) {
    return { ok: false, code: 'CASH_DRAWER_UNAUTHORIZED', message: 'Cash drawer cannot open for estimates.' };
  }

  const billId = typeof request.billId === 'string' ? request.billId.trim() : '';
  const billNo = typeof request.billNo === 'string' ? request.billNo.trim() : '';
  const operationId = typeof request.operationId === 'string' ? request.operationId.trim() : '';
  if (!billId && !operationId && !billNo) {
    return {
      ok: false,
      code: 'CASH_DRAWER_INVOICE_REQUIRED',
      message: 'Cash drawer kick requires a genuinely committed invoice identifier.'
    };
  }

  const paymentMode = String(request.paymentMode || '').toUpperCase();
  const cashAmount = Number(request.cashAmount || 0);
  if ((paymentMode !== 'CASH' && paymentMode !== 'SPLIT') || !Number.isFinite(cashAmount) || cashAmount <= 0) {
    return {
      ok: false,
      code: 'CASH_DRAWER_UNAUTHORIZED',
      message: 'Cash drawer only opens for committed CASH or SPLIT payments with positive cash tender.'
    };
  }

  const rawKeys = [billId, operationId, billNo].filter(Boolean);
  if (hasPersistedDrawerTrigger(sqliteDb, options.dataDir, rawKeys)) {
    return {
      ok: false,
      code: 'CASH_DRAWER_DUPLICATE_BLOCKED',
      message: `Cash drawer already triggered for invoice "${billNo || rawKeys[0]}".`
    };
  }

  let verifiedEntry = null;
  if (sqliteDb && !sqliteDb.isClosed()) {
    const row = billId
      ? sqliteDb.prepare('SELECT id, bill_no, payment_mode, paid_amount_paise, status, operation_id FROM local_bills WHERE id = ?').get(billId)
      : operationId
        ? sqliteDb.prepare('SELECT id, bill_no, payment_mode, paid_amount_paise, status, operation_id FROM local_bills WHERE operation_id = ?').get(operationId)
        : billNo
          ? sqliteDb.prepare('SELECT id, bill_no, payment_mode, paid_amount_paise, status, operation_id FROM local_bills WHERE bill_no = ?').get(billNo)
          : null;

    if (row) {
      if (String(row.status || '').toLowerCase() === 'cancelled') {
        return { ok: false, code: 'CASH_DRAWER_UNAUTHORIZED', message: 'Cannot open drawer for a cancelled invoice.' };
      }
      const dbMode = String(row.payment_mode || '').toUpperCase();
      if (dbMode !== 'CASH' && dbMode !== 'SPLIT') {
        return { ok: false, code: 'CASH_DRAWER_UNAUTHORIZED', message: `SQLite invoice payment mode "${dbMode}" is not cash.` };
      }
      if (Number(row.paid_amount_paise || 0) <= 0) {
        return { ok: false, code: 'CASH_DRAWER_UNAUTHORIZED', message: 'SQLite invoice has zero paid amount.' };
      }
      if (dbMode === 'SPLIT') {
        const payRow = sqliteDb
          .prepare('SELECT breakdown_json FROM local_payments WHERE bill_id = ? ORDER BY id DESC LIMIT 1')
          .get(row.id);
        let splitCash = 0;
        try {
          const parsed = JSON.parse((payRow && payRow.breakdown_json) || '{}');
          splitCash = Number((parsed.split && parsed.split.cashAmount) ?? parsed.cashAmount ?? 0);
        } catch {
          splitCash = 0;
        }
        if (!Number.isFinite(splitCash) || splitCash <= 0) {
          return { ok: false, code: 'CASH_DRAWER_UNAUTHORIZED', message: 'Split invoice has zero cash tender in SQLite.' };
        }
      }
      verifiedEntry = {
        billId: row.id || '',
        billNo: row.bill_no || '',
        operationId: row.operation_id || ''
      };
    }
  }

  if (!verifiedEntry) {
    const apiEntry =
      (billId && committedCashInvoices.get(billId)) ||
      (operationId && committedCashInvoices.get(operationId)) ||
      (billNo && committedCashInvoices.get(billNo)) ||
      null;
    if (!apiEntry) {
      return {
        ok: false,
        code: 'CASH_DRAWER_INVOICE_NOT_COMMITTED',
        message: 'Invoice commit not verified in local SQLite or main-process backend transaction registry.'
      };
    }
    verifiedEntry = apiEntry;
  }

  const dedupKeys = Array.from(
    new Set(
      [billId, operationId, billNo, verifiedEntry.billId, verifiedEntry.operationId, verifiedEntry.billNo]
        .map((k) => (typeof k === 'string' ? k.trim() : ''))
        .filter(Boolean)
    )
  );
  if (hasPersistedDrawerTrigger(sqliteDb, options.dataDir, dedupKeys)) {
    return {
      ok: false,
      code: 'CASH_DRAWER_DUPLICATE_BLOCKED',
      message: `Cash drawer already triggered for invoice "${billNo || dedupKeys[0]}".`
    };
  }

  return { ok: true, triggerType, dedupKeys };
}

async function openCashDrawer({ webContents, dataDir, sqliteDb, authSession }, request = {}) {
  const simActive = !simulationState.lockedOutInProduction && simulationState.enabled;
  const triggerReason = String(request.reason || 'AUTHORIZED_CASH_PAYMENT');

  const authCheck = validateCommittedInvoiceDrawerRequest(sqliteDb, request, { authSession, dataDir });
  if (!authCheck.ok) {
    logHardwareEvent(dataDir, {
      type: authCheck.code === 'CASH_DRAWER_DUPLICATE_BLOCKED' ? 'drawer_duplicate_blocked' : 'drawer_blocked',
      code: authCheck.code,
      reason: triggerReason,
      billId: request.billId || null
    });
    return authCheck;
  }

  const requestedPrinter = typeof request.printerName === 'string' ? request.printerName.trim() : '';
  const printers = await listPrinters(webContents);
  const selected = requestedPrinter
    ? printers.find((p) => p.name === requestedPrinter)
    : printers.find((p) => p.isDefault) || printers[0] || null;

  if (!selected || !selected.online) {
    const errRes = {
      ok: false,
      code: 'CASH_DRAWER_PRINTER_DISCONNECTED',
      message: selected
        ? `Cash drawer printer "${selected.displayName || selected.name}" is disconnected.`
        : 'No connected receipt printer available to pulse cash drawer.',
      simulated: simActive
    };
    logHardwareEvent(dataDir, { type: 'drawer_failed', ...errRes, triggerReason });
    return errRes;
  }

  if (simActive) {
    if (simulationState.failNextDrawerReason) {
      const reason = simulationState.failNextDrawerReason;
      simulationState.failNextDrawerReason = null;
      const errRes = {
        ok: false,
        code: 'CASH_DRAWER_FAILED',
        printerName: selected.name,
        message: `Cash drawer pulse failed: ${reason}`,
        simulated: true
      };
      logHardwareEvent(dataDir, { type: 'drawer_failed', ...errRes, triggerReason });
      return errRes;
    }

    recordTriggeredDrawerKeys(sqliteDb, dataDir, authCheck.dedupKeys || [], {
      billId: request.billId || null,
      billNo: request.billNo || null,
      operationId: request.operationId || null,
      reason: triggerReason
    });
    const okRes = {
      ok: true,
      printerName: selected.name,
      commandHex: ESCPOS_DRAWER_KICK_BYTES.toString('hex'),
      triggerReason,
      simulated: true
    };
    logHardwareEvent(dataDir, { type: 'drawer_opened', ...okRes, billId: request.billId || null });
    return okRes;
  }

  const rawRes = await sendRawBytesToWindowsPrinter(selected.name, ESCPOS_DRAWER_KICK_BYTES);
  if (!rawRes.ok) {
    logHardwareEvent(dataDir, { type: 'drawer_failed', printerName: selected.name, ...rawRes, triggerReason });
    return {
      ...rawRes,
      printerName: selected.name,
      simulated: false
    };
  }

  recordTriggeredDrawerKeys(sqliteDb, dataDir, authCheck.dedupKeys || [], {
    billId: request.billId || null,
    billNo: request.billNo || null,
    operationId: request.operationId || null,
    reason: triggerReason
  });
  const okRes = {
    ok: true,
    printerName: selected.name,
    commandHex: ESCPOS_DRAWER_KICK_BYTES.toString('hex'),
    triggerReason,
    simulated: false
  };
  logHardwareEvent(dataDir, { type: 'drawer_opened', ...okRes, billId: request.billId || null });
  return okRes;
}

module.exports = {
  ESCPOS_DRAWER_KICK_BYTES,
  VALID_PAPER_WIDTHS,
  canEnableSimulation,
  configureHardwareEnvironment,
  setSimulationConfig,
  getSimulationConfig,
  registerCommittedCashInvoice,
  setDesktopAuthSession,
  getDesktopAuthSession,
  clearDrawerDedupForTests,
  listPrinters,
  formatEscPosTextReceipt,
  buildReceiptPrintHtml,
  printThermalReceipt,
  openCashDrawer
};
