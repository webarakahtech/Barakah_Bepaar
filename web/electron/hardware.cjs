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

// In-memory simulation state for deterministic CI / disconnected-hardware tests
const simulationState = {
  enabled: process.env.BARAKAH_HARDWARE_SIMULATION === '1',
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
    enabled: simulationState.enabled,
    disconnectedPrinters: Array.from(simulationState.disconnectedPrinters),
    failNextPrintReason: simulationState.failNextPrintReason,
    failNextDrawerReason: simulationState.failNextDrawerReason
  };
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
  const disconnected = simulationState.disconnectedPrinters.has(name) || statusNum !== 0;
  return {
    name,
    displayName: String((p && (p.displayName || p.name)) || '').trim(),
    description: String((p && p.description) || '').trim(),
    status: statusNum,
    isDefault: Boolean(p && p.isDefault),
    online: !disconnected,
    simulated: simulationState.enabled
  };
}

async function listPrinters(webContents) {
  let rawList = [];
  if (simulationState.enabled) {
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

  // Prefer sanitized structured text/DOM html from ThermalReceiptModal when provided,
  // stripped of any script/iframe/event-handler tags.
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
      simulated: simulationState.enabled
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
      simulated: simulationState.enabled
    };
    logHardwareEvent(dataDir, { type: 'print_failed', ...errRes });
    return errRes;
  }

  const { html } = buildReceiptPrintHtml({ ...job, paperWidth });
  const escpos = formatEscPosTextReceipt(job.receiptData || {}, paperWidth);

  if (simulationState.enabled) {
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
    // PowerShell inline C# calling winspool.Drv WritePrinter to send ESC/POS drawer kick safely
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

async function openCashDrawer({ webContents, dataDir }, request = {}) {
  const triggerReason = String(request.reason || 'AUTHORIZED_CASH_PAYMENT');
  const authorized = request.authorized === true;
  if (!authorized) {
    const errRes = {
      ok: false,
      code: 'CASH_DRAWER_UNAUTHORIZED',
      message: 'Cash drawer pulse blocked: requires an authorized finalized cash payment or admin test.'
    };
    logHardwareEvent(dataDir, { type: 'drawer_blocked', reason: triggerReason });
    return errRes;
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
      simulated: simulationState.enabled
    };
    logHardwareEvent(dataDir, { type: 'drawer_failed', ...errRes, triggerReason });
    return errRes;
  }

  if (simulationState.enabled) {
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

    const okRes = {
      ok: true,
      printerName: selected.name,
      commandHex: ESCPOS_DRAWER_KICK_BYTES.toString('hex'),
      triggerReason,
      simulated: true
    };
    logHardwareEvent(dataDir, { type: 'drawer_opened', ...okRes });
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

  const okRes = {
    ok: true,
    printerName: selected.name,
    commandHex: ESCPOS_DRAWER_KICK_BYTES.toString('hex'),
    triggerReason,
    simulated: false
  };
  logHardwareEvent(dataDir, { type: 'drawer_opened', ...okRes });
  return okRes;
}

module.exports = {
  ESCPOS_DRAWER_KICK_BYTES,
  VALID_PAPER_WIDTHS,
  setSimulationConfig,
  getSimulationConfig,
  listPrinters,
  formatEscPosTextReceipt,
  buildReceiptPrintHtml,
  printThermalReceipt,
  openCashDrawer
};
