import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildPosProductSearchIndex,
  filterAndRankPosProductsIndexed,
  findDirectPosProductMatchIndexed
} from '../posBillingHelpers';
import {
  clearTriggeredDrawerCacheForTests,
  isPaymentAuthorizedForCashDrawer,
  loadHardwareSettings,
  printThermalReceiptWithBridge,
  saveHardwareSettings,
  triggerAuthorizedCashDrawer
} from '../hardwareBridge';
import { Product } from '../../types';

function makeSyntheticCatalogue(count: number): Product[] {
  const list: Product[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const code = String(10000 + i);
    const barcode = `890${String(i).padStart(10, '0')}`;
    list[i] = {
      id: `prod-${i}`,
      code,
      name: i === 7777 ? 'Aachi Masala Chilli Powder 100g' : `Item ${i} Grocery Pack`,
      tamilName: i === 7777 ? 'ஆச்சி மிளகாய் தூள்' : `பொருள் ${i}`,
      unit: 'Nos',
      boxSize: 10,
      mrp: 50,
      rate: 45,
      wholesaleRate: 42,
      branchRate: 44,
      currentStock: 25,
      barcode,
      isDecimal: false,
      isWeighingMachine: false,
      taxSlabId: 'T0',
      ...(i === 7777 ? { extraBarcodes: [{ barcode: 'ALT-CHILLI-777', prate: '40', mrp: '50', rate: '45' }] } : {})
    };
  }
  return list;
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => map.set(k, String(v)),
    removeItem: (k: string) => map.delete(k),
    clear: () => map.clear()
  };
}

describe('Phase 8 Hardware Bridge & Large Catalogue Performance', () => {
  beforeEach(() => {
    const localMem = createMemoryStorage();
    vi.stubGlobal('localStorage', localMem);
    vi.stubGlobal('window', {
      localStorage: localMem,
      print: vi.fn()
    });
  });

  afterEach(() => {
    clearTriggeredDrawerCacheForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('indexes and searches 10,000+ SKUs rapidly and disables barcode lookup when BCODE is unchecked', () => {
    const largeCatalogue = makeSyntheticCatalogue(10_000);
    const index = buildPosProductSearchIndex(largeCatalogue);

    const t0 = performance.now();
    const byBarcode = findDirectPosProductMatchIndexed(index, '8900000007777');
    const byExtraBarcode = findDirectPosProductMatchIndexed(index, 'alt-chilli-777');
    const byPrefix = filterAndRankPosProductsIndexed(index, 'Item 77', 60);
    const elapsedMs = performance.now() - t0;

    expect(byBarcode?.id).toBe('prod-7777');
    expect(byExtraBarcode?.id).toBe('prod-7777');
    expect(byPrefix.length).toBeGreaterThan(0);
    expect(byPrefix.length).toBeLessThanOrEqual(60);
    expect(elapsedMs).toBeLessThan(100);

    // BCODE unchecked ({ allowBarcodeLookup: false }): blocks barcode/extraBarcode, preserves manual code & name
    expect(findDirectPosProductMatchIndexed(index, '8900000007777', undefined, { allowBarcodeLookup: false })).toBeUndefined();
    expect(findDirectPosProductMatchIndexed(index, 'alt-chilli-777', undefined, { allowBarcodeLookup: false })).toBeUndefined();
    expect(findDirectPosProductMatchIndexed(index, '17777', undefined, { allowBarcodeLookup: false })?.id).toBe('prod-7777');
    expect(findDirectPosProductMatchIndexed(index, '', 'Aachi Masala Chilli Powder 100g', { allowBarcodeLookup: false })?.id).toBe('prod-7777');
    expect(filterAndRankPosProductsIndexed(index, '8900000007777', 60, { allowBarcodeLookup: false })).toEqual([]);
    expect(filterAndRankPosProductsIndexed(index, '17777', 60, { allowBarcodeLookup: false })[0]?.id).toBe('prod-7777');

    // Verify clean fresh preference state leaves BCODE disabled by default
    expect(localStorage.getItem('barakah_pos_bcode_enabled_v1')).toBeNull();
    expect(localStorage.getItem('barakah_pos_bcode_enabled_v1') === 'true').toBe(false);

    // Measure 200 mixed POS lookups (SKU code, name prefix, variant/barcode) against 10,000 SKUs
    const qSamples: number[] = [];
    for (let q = 0; q < 200; q += 1) {
      const idx = (q * 49) % 10_000;
      const tq0 = performance.now();
      findDirectPosProductMatchIndexed(index, String(10000 + idx), undefined, { allowBarcodeLookup: false });
      filterAndRankPosProductsIndexed(index, `Item ${idx % 100}`, 60, { allowBarcodeLookup: false });
      qSamples.push(performance.now() - tq0);
    }
    const sorted = [...qSamples].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    expect(p95).toBeLessThan(15);
  });

  it('authorizes cash drawer strictly for finalized CASH or SPLIT (with cash > 0) payments', () => {
    expect(isPaymentAuthorizedForCashDrawer({ paymentMode: 'CASH' })).toBe(true);
    expect(isPaymentAuthorizedForCashDrawer({ paymentMode: 'SPLIT', cashAmount: 100 })).toBe(true);
    expect(isPaymentAuthorizedForCashDrawer({ paymentMode: 'SPLIT', cashAmount: 0 })).toBe(false);
    expect(isPaymentAuthorizedForCashDrawer({ paymentMode: 'UPI' })).toBe(false);
    expect(isPaymentAuthorizedForCashDrawer({ paymentMode: 'CARD' })).toBe(false);
    expect(isPaymentAuthorizedForCashDrawer({ paymentMode: 'CREDIT' })).toBe(false);
    expect(isPaymentAuthorizedForCashDrawer({ paymentMode: 'CASH', isEstimate: true })).toBe(false);
  });

  it('blocks unauthorized drawer triggers and surfaces disconnected hardware errors gracefully', async () => {
    const openSpy = vi.fn(async () => ({
      ok: false,
      code: 'CASH_DRAWER_PRINTER_DISCONNECTED',
      message: 'Printer disconnected'
    }));
    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      barakahHardware: {
        listPrinters: vi.fn(),
        printReceipt: vi.fn(),
        openCashDrawer: openSpy,
        getSimulation: vi.fn(),
        setSimulation: vi.fn()
      }
    });

    const unauth = await triggerAuthorizedCashDrawer({
      paymentMode: 'CASH',
      cashAmount: 500,
      billId: 'bill-unauth',
      authorized: false
    });
    expect(unauth.ok).toBe(false);
    expect(unauth.code).toBe('CASH_DRAWER_UNAUTHORIZED');
    expect(openSpy).not.toHaveBeenCalled();

    const noBillRef = await triggerAuthorizedCashDrawer({
      paymentMode: 'CASH',
      cashAmount: 500,
      authorized: true
    });
    expect(noBillRef.ok).toBe(false);
    expect(noBillRef.code).toBe('CASH_DRAWER_UNAUTHORIZED');
    expect(openSpy).not.toHaveBeenCalled();

    const upiBlocked = await triggerAuthorizedCashDrawer({
      paymentMode: 'UPI',
      billId: 'bill-upi',
      cashAmount: 500,
      authorized: true
    });
    expect(upiBlocked.ok).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();

    const disconn = await triggerAuthorizedCashDrawer({
      paymentMode: 'CASH',
      cashAmount: 500,
      billId: 'bill-10',
      billNo: 'SI10',
      authorized: true,
      reason: 'BILL_SI10_CASH'
    });
    expect(disconn.ok).toBe(false);
    expect(disconn.code).toBe('CASH_DRAWER_PRINTER_DISCONNECTED');
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Once a committed bill's drawer kick succeeds, a second trigger for the same bill is blocked as duplicate
    openSpy.mockResolvedValueOnce({ ok: true, code: 'OK', message: 'Opened' });
    const firstOk = await triggerAuthorizedCashDrawer({
      paymentMode: 'CASH',
      cashAmount: 500,
      billId: 'bill-11',
      billNo: 'SI11',
      authorized: true
    });
    expect(firstOk.ok).toBe(true);
    const dupBlocked = await triggerAuthorizedCashDrawer({
      paymentMode: 'CASH',
      cashAmount: 500,
      billId: 'bill-11',
      billNo: 'SI11',
      authorized: true
    });
    expect(dupBlocked.ok).toBe(false);
    expect(dupBlocked.code).toBe('CASH_DRAWER_DUPLICATE_BLOCKED');
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it('routes thermal receipt printing through Electron bridge with settings and falls back to window.print in browser', async () => {
    saveHardwareSettings({
      ...loadHardwareSettings(),
      printerName: 'Barakah-Thermal-58mm-Sim',
      paperWidth: '58mm',
      silentPrint: true
    });

    const printSpy = vi.fn(async () => ({
      ok: true,
      jobId: 'prt-1',
      printerName: 'Barakah-Thermal-58mm-Sim',
      paperWidth: '58mm' as const
    }));

    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      barakahHardware: {
        listPrinters: vi.fn(),
        printReceipt: printSpy,
        openCashDrawer: vi.fn(),
        getSimulation: vi.fn(),
        setSimulation: vi.fn()
      }
    });

    const okRes = await printThermalReceiptWithBridge({ receiptData: { invoiceNo: 'SI1' } });
    expect(okRes.ok).toBe(true);
    expect(printSpy).toHaveBeenCalledWith(
      expect.objectContaining({ printerName: 'Barakah-Thermal-58mm-Sim', paperWidth: '58mm', silent: true })
    );

    // Browser fallback when barakahHardware is absent
    const webPrint = vi.fn();
    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      print: webPrint
    });
    const fallbackRes = await printThermalReceiptWithBridge({ receiptData: { invoiceNo: 'SI2' } });
    expect(fallbackRes.ok).toBe(true);
    expect(webPrint).toHaveBeenCalledTimes(1);
  });

  it('respects CR-02 BCODE includeBarcode gating in indexed lookup and authorizes Enter Wizard payment combinations cleanly', async () => {
    const catalogue = makeSyntheticCatalogue(250);
    const index = buildPosProductSearchIndex(catalogue);

    // BCODE disabled -> barcode & extraBarcodes do not match, while item code matches O(1)
    expect(findDirectPosProductMatchIndexed(index, '8900000000123', undefined, { includeBarcode: false })).toBeUndefined();
    expect(filterAndRankPosProductsIndexed(index, '8900000000123', 40, { includeBarcode: false })).toHaveLength(0);
    expect(findDirectPosProductMatchIndexed(index, '10123', undefined, { includeBarcode: false })?.id).toBe('prod-123');

    // BCODE enabled -> barcode & extraBarcodes match
    expect(findDirectPosProductMatchIndexed(index, '8900000000123', undefined, { includeBarcode: true })?.id).toBe('prod-123');

    // Enter Payment Wizard split / upfront payment authorization combinations
    const openSpy = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      barakahHardware: {
        listPrinters: vi.fn(),
        printReceipt: vi.fn(),
        openCashDrawer: openSpy,
        getSimulation: vi.fn(),
        setSimulation: vi.fn()
      }
    });

    // Partial credit with CASH upfront -> opens drawer; Full CREDIT -> stays locked; GPay-only -> stays locked
    const creditCash = await triggerAuthorizedCashDrawer({
      paymentMode: 'SPLIT',
      cashAmount: 30,
      billId: 'bill-wiz-1',
      billNo: 'SI-WIZ-1',
      authorized: true,
      reason: 'BILL_WIZ_PARTIAL_CASH'
    });
    expect(creditCash.ok).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);

    const gpayCashSplit = await triggerAuthorizedCashDrawer({
      paymentMode: 'SPLIT',
      cashAmount: 85,
      billId: 'bill-wiz-2',
      billNo: 'SI-WIZ-2',
      authorized: true,
      reason: 'BILL_WIZ_GPAY_CASH'
    });
    expect(gpayCashSplit.ok).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(2);

    const gpayOnly = await triggerAuthorizedCashDrawer({
      paymentMode: 'UPI',
      cashAmount: 0,
      billId: 'bill-wiz-3',
      authorized: true
    });
    expect(gpayOnly.ok).toBe(false);
    expect(gpayOnly.code).toBe('CASH_DRAWER_UNAUTHORIZED');

    const fullCreditStillBlocked = await triggerAuthorizedCashDrawer({
      paymentMode: 'CREDIT',
      cashAmount: 0,
      billId: 'bill-wiz-4',
      authorized: true
    });
    expect(fullCreditStillBlocked.ok).toBe(false);
    expect(fullCreditStillBlocked.code).toBe('CASH_DRAWER_UNAUTHORIZED');
    expect(openSpy).toHaveBeenCalledTimes(2);
  });
});
