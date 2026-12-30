import { CashDrawerResult, PosPaymentMode, ThermalPrintResult } from '../types';

export interface HardwareTerminalSettings {
  printerName: string;
  paperWidth: '58mm' | '80mm';
  silentPrint: boolean;
  cashDrawerEnabled: boolean;
  openDrawerOnCashOnly: boolean;
  scannerAutoAddOnBarcode: boolean;
}

const HARDWARE_SETTINGS_KEY = 'barakah_hardware_settings_v1';

export const DEFAULT_HARDWARE_SETTINGS: HardwareTerminalSettings = {
  printerName: '',
  paperWidth: '80mm',
  silentPrint: true,
  cashDrawerEnabled: true,
  openDrawerOnCashOnly: true,
  scannerAutoAddOnBarcode: true
};

export function loadHardwareSettings(): HardwareTerminalSettings {
  try {
    const raw = localStorage.getItem(HARDWARE_SETTINGS_KEY);
    if (!raw) return DEFAULT_HARDWARE_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<HardwareTerminalSettings>;
    return {
      printerName: typeof parsed.printerName === 'string' ? parsed.printerName : '',
      paperWidth: parsed.paperWidth === '58mm' || parsed.paperWidth === '80mm' ? parsed.paperWidth : '80mm',
      silentPrint: typeof parsed.silentPrint === 'boolean' ? parsed.silentPrint : true,
      cashDrawerEnabled: typeof parsed.cashDrawerEnabled === 'boolean' ? parsed.cashDrawerEnabled : true,
      openDrawerOnCashOnly: typeof parsed.openDrawerOnCashOnly === 'boolean' ? parsed.openDrawerOnCashOnly : true,
      scannerAutoAddOnBarcode:
        typeof parsed.scannerAutoAddOnBarcode === 'boolean' ? parsed.scannerAutoAddOnBarcode : true
    };
  } catch {
    return DEFAULT_HARDWARE_SETTINGS;
  }
}

export function saveHardwareSettings(next: HardwareTerminalSettings): void {
  try {
    localStorage.setItem(HARDWARE_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // Non-fatal local preference storage failure
  }
}

export function isPaymentAuthorizedForCashDrawer(params: {
  paymentMode: PosPaymentMode;
  cashAmount?: number;
  isEstimate?: boolean;
  openDrawerOnCashOnly?: boolean;
}): boolean {
  if (params.isEstimate) return false;
  if (params.openDrawerOnCashOnly === false) {
    return params.paymentMode !== 'CREDIT';
  }
  if (params.paymentMode === 'CASH') return true;
  if (params.paymentMode === 'SPLIT' && Number(params.cashAmount || 0) > 0) return true;
  return false;
}

const triggeredDrawerBills = new Set<string>();

export function clearTriggeredDrawerCacheForTests(): void {
  triggeredDrawerBills.clear();
}

export async function triggerAuthorizedCashDrawer(params: {
  paymentMode: PosPaymentMode;
  cashAmount?: number;
  isEstimate?: boolean;
  authorized: boolean;
  billId?: string;
  billNo?: string;
  operationId?: string;
  committedServerOrStore?: boolean;
  reason?: string;
}): Promise<CashDrawerResult> {
  const settings = loadHardwareSettings();
  if (!settings.cashDrawerEnabled) {
    return { ok: true, triggerReason: 'DRAWER_DISABLED_IN_SETTINGS' };
  }
  const billRef = (params.billId || params.operationId || params.billNo || '').trim();
  const cashAmt = Number(params.cashAmount || 0);
  if (
    !params.authorized ||
    !billRef ||
    !Number.isFinite(cashAmt) ||
    cashAmt <= 0 ||
    !isPaymentAuthorizedForCashDrawer({
      paymentMode: params.paymentMode,
      cashAmount: cashAmt,
      isEstimate: params.isEstimate,
      openDrawerOnCashOnly: settings.openDrawerOnCashOnly
    })
  ) {
    return {
      ok: false,
      code: 'CASH_DRAWER_UNAUTHORIZED',
      message: 'Cash drawer only opens on genuinely committed invoices with valid cash payment.'
    };
  }

  if (triggeredDrawerBills.has(billRef)) {
    return {
      ok: false,
      code: 'CASH_DRAWER_DUPLICATE_BLOCKED',
      message: 'Cash drawer was already triggered for this committed invoice.'
    };
  }

  if (typeof window === 'undefined' || !window.barakahHardware) {
    return { ok: false, code: 'HARDWARE_BRIDGE_UNAVAILABLE', message: 'Cash drawer requires the Electron desktop app.' };
  }

  try {
    const res = await window.barakahHardware.openCashDrawer({
      printerName: settings.printerName || undefined,
      authorized: true,
      triggerType: 'COMMITTED_INVOICE',
      billId: params.billId,
      billNo: params.billNo,
      operationId: params.operationId,
      paymentMode: params.paymentMode,
      cashAmount: cashAmt,
      isEstimate: Boolean(params.isEstimate),
      committedServerOrStore: params.committedServerOrStore ?? true,
      reason: params.reason || `FINALIZED_${params.paymentMode}_PAYMENT`
    });
    if (res.ok) {
      triggeredDrawerBills.add(billRef);
    }
    return res;
  } catch (err) {
    return {
      ok: false,
      code: 'CASH_DRAWER_FAILED',
      message: err instanceof Error ? err.message : 'Failed to open cash drawer.'
    };
  }
}

export async function printThermalReceiptWithBridge(params: {
  receiptHtml?: string;
  receiptData?: Record<string, unknown>;
  silentOverride?: boolean;
}): Promise<ThermalPrintResult> {
  const settings = loadHardwareSettings();
  if (typeof window !== 'undefined' && window.barakahHardware) {
    try {
      return await window.barakahHardware.printReceipt({
        printerName: settings.printerName || undefined,
        paperWidth: settings.paperWidth,
        silent: params.silentOverride !== undefined ? params.silentOverride : settings.silentPrint,
        receiptHtml: params.receiptHtml,
        receiptData: params.receiptData
      });
    } catch (err) {
      return {
        ok: false,
        jobId: `prt-err-${Date.now()}`,
        code: 'PRINT_JOB_FAILED',
        message: err instanceof Error ? err.message : 'Thermal print failed.',
        retryable: true
      };
    }
  }

  // Browser fallback
  if (typeof window !== 'undefined' && typeof window.print === 'function') {
    window.print();
    return { ok: true, jobId: `web-print-${Date.now()}`, paperWidth: settings.paperWidth };
  }

  return {
    ok: false,
    jobId: `prt-unavail-${Date.now()}`,
    code: 'PRINT_UNAVAILABLE',
    message: 'Printing is unavailable in this environment.',
    retryable: false
  };
}
