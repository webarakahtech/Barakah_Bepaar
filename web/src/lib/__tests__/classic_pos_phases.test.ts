import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LEDGER_GROUPS,
  collectCustomerUdharPayment,
  deleteCategoryInStore,
  deleteCustomerInStore,
  deleteLedgerAccountInStore,
  deleteLedgerGroupInStore,
  deletePaidInOutRecordFromStore,
  deleteProductInStore,
  deleteTaxSlabInStore,
  deleteVendorInStore,
  getSharedCustomersForPos,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  recordPosPurchaseReturnToStore,
  recordPosPurchaseToStore,
  recordPosSalesReturnToStore,
  recordPosStockConversionToStore,
  recordPosVendorPaymentToStore,
  saveAdminStore,
  upsertCategoryInStore,
  upsertCustomerInStore,
  upsertLedgerAccountInStore,
  upsertLedgerGroupInStore,
  upsertPaidInOutRecordToStore,
  upsertPosVoucherToStore,
  upsertProductInStore,
  upsertTaxSlabInStore,
  upsertVendorInStore,
  deletePosVoucherFromStore
} from '../shopStore';
import { getCompatibleUnits, getUnitFactorToBase } from '../uom';
import { DEFAULT_USER_PERMISSIONS, getPermissionsForUser, loadAllPermissions } from '../userStore';
import { filterReportColumns, parseReportRoute, REPORT_GROUPS } from '../../components/ClassicReportsSuite';
import { scrollActiveRowIntoView } from '../keyboardNav';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear()
  };
}

describe('v1.14.0 Classic POS Masters DB Persistence & Accounting Store Operations', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: () => true });
    vi.stubGlobal('navigator', { onLine: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists Category pointsPer100 on upsert and cleanly removes on delete', () => {
    upsertCategoryInStore({
      id: 'cat-oil',
      code: 'OIL1',
      name: 'COLD PRESSED OIL',
      tamilName: 'எண்ணெய்',
      description: 'Edible Oils',
      pointsPer100: 5
    });

    const afterUpsert = loadAdminStore();
    expect(afterUpsert.categories?.some(c => c.code === 'OIL1')).toBe(true);
    expect(afterUpsert.categoryPoints?.['OIL1']).toBe(5);

    deleteCategoryInStore('OIL1');
    const afterDelete = loadAdminStore();
    expect(afterDelete.categories?.some(c => c.code === 'OIL1')).toBe(false);
  });

  it('persists Tax Slabs, Ledger Groups, and Ledger Accounts across reloads', () => {
    const initial = loadAdminStore();
    expect(initial.ledgerGroups?.length).toBeGreaterThanOrEqual(DEFAULT_LEDGER_GROUPS.length);

    upsertTaxSlabInStore({
      id: 'TAX-9',
      name: 'GST 3% Gold/Spices',
      cgst: 1.5,
      sgst: 1.5,
      cess: 0
    });
    expect(loadAdminStore().taxSlabs?.some(t => t.id === 'TAX-9' && t.cgst === 1.5)).toBe(true);

    deleteTaxSlabInStore('TAX-9');
    expect(loadAdminStore().taxSlabs?.some(t => t.id === 'TAX-9')).toBe(false);

    upsertLedgerGroupInStore({
      id: 'grp-custom',
      code: 'G99',
      name: 'LOANS & ADVANCES',
      nature: 'Assets'
    });
    expect(loadAdminStore().ledgerGroups?.some(g => g.code === 'G99')).toBe(true);

    upsertLedgerAccountInStore({
      id: 'ldg-10',
      code: 'L10',
      name: 'INDIAN BANK OD',
      groupName: 'BANK ACCOUNTS',
      openingValue: 25000,
      type: 'Credit'
    });
    expect(loadAdminStore().ledgers?.some(l => l.code === 'L10' && l.openingValue === 25000)).toBe(true);

    deleteLedgerAccountInStore('L10');
    expect(loadAdminStore().ledgers?.some(l => l.code === 'L10')).toBe(false);

    deleteLedgerGroupInStore('G99');
    expect(loadAdminStore().ledgerGroups?.some(g => g.code === 'G99')).toBe(false);
  });

  it('deletes vendors and products cleanly via store helpers', () => {
    const store = loadAdminStore();
    const baseProd = store.products[0];
    upsertProductInStore({ ...baseProd, id: 'prod-temp-x', code: 'TMP99', name: 'TEMP ITEM / சோதனை' });
    expect(loadAdminStore().products.some(p => p.code === 'TMP99')).toBe(true);

    deleteProductInStore('TMP99');
    expect(loadAdminStore().products.some(p => p.code === 'TMP99')).toBe(false);

    upsertVendorInStore({
      id: 'ven-temp',
      code: 'VTMP',
      name: 'TEMP SUPPLIER',
      phone: '9999988888',
      category: 'Spices',
      totalPurchased: 0,
      totalPaid: 0,
      balanceDue: 0
    });
    expect(loadAdminStore().vendors.some(v => v.code === 'VTMP')).toBe(true);

    deleteVendorInStore('VTMP');
    expect(loadAdminStore().vendors.some(v => v.code === 'VTMP')).toBe(false);

    upsertCustomerInStore({
      code: 'C999',
      name: 'TEMP CUST',
      phone1: '9999911111',
      address: 'Line 1 | Line 2',
      area: 'T.Nagar',
      gstin: '33AAA1111A1Z5',
      balance: 150,
      points: 10
    });
    expect(loadAdminStore().customers.some(c => c.code === 'C999')).toBe(true);
    deleteCustomerInStore('C999');
    expect(loadAdminStore().customers.some(c => c.code === 'C999')).toBe(false);
    // Protected Walk-In F1 cannot be deleted
    deleteCustomerInStore('F1');
    expect(getSharedCustomersForPos().some(c => c.code === 'F1')).toBe(true);
  });

  it('enables full Vanigam counter permissions by default and migrates sparse legacy SHOP1 permissions', () => {
    expect(DEFAULT_USER_PERMISSIONS.addProduct).toBe(true);
    expect(DEFAULT_USER_PERMISSIONS.salesReport).toBe(true);
    expect(DEFAULT_USER_PERMISSIONS.purchaseInformation).toBe(true);

    localStorage.setItem(
      'barakah_user_permissions_v1',
      JSON.stringify({
        SHOP1: {
          addCustomer: true,
          salesInformation: true,
          salesReturnInformation: true,
          salesReport: false,
          purchaseInformation: false,
          stockDetails: false
        }
      })
    );
    const all = loadAllPermissions();
    expect(all.SHOP1.addProduct).toBe(true);
    expect(all.SHOP1.salesReport).toBe(true);
    expect(getPermissionsForUser('SHOP1', 'User').accountsReports).toBe(true);
  });

  it('records POS Purchase, Purchase Return, and Vendor Payment with accurate shop stock & vendor balances', () => {
    const baseProd = loadAdminStore().products[0];
    upsertVendorInStore({
      id: 'ven-p2',
      code: 'VP2',
      name: 'PHASE 2 SUPPLIER',
      phone: '9876543210',
      category: 'Groceries',
      totalPurchased: 0,
      totalPaid: 0,
      balanceDue: 0
    });
    upsertProductInStore({
      ...baseProd,
      id: 'prod-p2-a',
      code: 'P2A',
      name: 'Sugar Bulk',
      tamilName: '',
      barcode: '89020001',
      category: 'Groceries',
      unit: 'Kg',
      purchasePrice: 40,
      mrp: 50,
      rate: 45,
      wholesaleRate: 44,
      branchRate: 43,
      centralStock: 10,
      currentStock: 5,
      shopStocks: { 'shop-1': 5 },
      lowStockThreshold: 2,
      taxSlabId: 'gst-0',
      variants: []
    });

    recordPosPurchaseToStore({
      refNo: 'PUR-201',
      invoiceNo: 'INV-201',
      supplierCode: 'VP2',
      supplierName: 'PHASE 2 SUPPLIER',
      totalAmount: 400,
      paidAmount: 150,
      shopId: 'shop-1',
      items: [{ code: 'P2A', name: 'Sugar Bulk', qty: 8, free: 2, prate: 40, nvalue: 400 }]
    });

    let afterPur = loadAdminStore();
    let prod = afterPur.products.find(p => p.code === 'P2A')!;
    let vendor = afterPur.vendors.find(v => v.code === 'VP2')!;
    expect(prod.shopStocks['shop-1']).toBe(15); // 5 + 8 + 2 free
    expect(vendor.balanceDue).toBe(250);
    expect(afterPur.purchases.some(p => p.invoiceNo === 'INV-201')).toBe(true);

    recordPosPurchaseReturnToStore({
      returnNo: 'PR-201',
      originalInvoiceNo: 'INV-201',
      vendorCode: 'VP2',
      vendorName: 'PHASE 2 SUPPLIER',
      amount: 80,
      shopId: 'shop-1',
      items: [{ code: 'P2A', name: 'Sugar Bulk', qty: 2 }]
    });

    afterPur = loadAdminStore();
    prod = afterPur.products.find(p => p.code === 'P2A')!;
    vendor = afterPur.vendors.find(v => v.code === 'VP2')!;
    expect(prod.shopStocks['shop-1']).toBe(13);
    expect(vendor.balanceDue).toBe(170);
    expect((afterPur.purchaseReturns || []).some(r => r.returnNo === 'PR-201')).toBe(true);

    recordPosVendorPaymentToStore({
      paymentNo: 'PAY-201',
      vendorCode: 'VP2',
      vendorName: 'PHASE 2 SUPPLIER',
      amount: 70,
      method: 'UPI'
    });

    afterPur = loadAdminStore();
    vendor = afterPur.vendors.find(v => v.code === 'VP2')!;
    expect(vendor.balanceDue).toBe(100);
    expect(vendor.totalPaid).toBe(220);
    expect((afterPur.vendorPayments || []).some(vp => vp.amount === 70 && vp.method === 'UPI')).toBe(true);
  });

  it('executes Stock Conversion and Voucher Upsert/Delete cleanly in store', () => {
    const baseProd = loadAdminStore().products[0];
    upsertProductInStore({
      ...baseProd,
      id: 'prod-bulk',
      code: 'BULK1',
      name: 'Oil Tin 15L',
      tamilName: '',
      barcode: '89030001',
      category: 'Oils',
      unit: 'Tin',
      purchasePrice: 1800,
      mrp: 2100,
      rate: 2000,
      wholesaleRate: 1950,
      branchRate: 1900,
      centralStock: 0,
      currentStock: 4,
      shopStocks: { 'shop-1': 4 },
      lowStockThreshold: 1,
      taxSlabId: 'gst-5',
      variants: []
    });
    upsertProductInStore({
      ...baseProd,
      id: 'prod-pouch',
      code: 'POUCH1',
      name: 'Oil Pouch 1L',
      tamilName: '',
      barcode: '89030002',
      category: 'Oils',
      unit: 'Pcs',
      purchasePrice: 120,
      mrp: 150,
      rate: 140,
      wholesaleRate: 135,
      branchRate: 130,
      centralStock: 0,
      currentStock: 10,
      shopStocks: { 'shop-1': 10 },
      lowStockThreshold: 5,
      taxSlabId: 'gst-5',
      variants: []
    });

    const convStore = recordPosStockConversionToStore({
      code: 'SC-101',
      fromProductId: 'prod-bulk',
      toProductId: 'prod-pouch',
      fromQty: 2,
      toQty: 30,
      shopId: 'shop-1'
    });
    expect(convStore.products.find(p => p.id === 'prod-bulk')!.shopStocks['shop-1']).toBe(2);
    expect(convStore.products.find(p => p.id === 'prod-pouch')!.shopStocks['shop-1']).toBe(40);
    expect((convStore.stockConversions || []).some(c => c.code === 'SC-101')).toBe(true);

    upsertPosVoucherToStore(
      {
        id: 'vch-101',
        voucherNo: 'V-101',
        date: '13/12/2026',
        type: 'Payment',
        debitLedger: 'Tea Expense',
        creditLedger: 'Cash In Hand',
        amount: 250,
        note: 'Evening snacks'
      },
      'shop-1'
    );
    let afterV = loadAdminStore();
    expect((afterV.vouchers || []).some(v => v.voucherNo === 'V-101')).toBe(true);
    expect(afterV.expenses.some(e => e.title.includes('V-101'))).toBe(true);

    afterV = deletePosVoucherFromStore('V-101');
    expect((afterV.vouchers || []).some(v => v.voucherNo === 'V-101')).toBe(false);
  });

  it('supports all 8 Vanigam report groups, nested report:<group>:<subId> routing, and yellow-checkbox column filtering', () => {
    expect(REPORT_GROUPS.map(g => g.id)).toEqual([
      'supplier',
      'customer',
      'stock',
      'sales',
      'sales_return',
      'purchase',
      'purchase_return',
      'accounts'
    ]);
    const totalSubReports = REPORT_GROUPS.reduce((sum, g) => sum + g.items.length, 0);
    expect(totalSubReports).toBe(70);

    expect(parseReportRoute('report:stock:product_ledger')).toEqual({
      group: 'stock',
      sub: 'product_ledger'
    });
    expect(parseReportRoute('report:purchase_return:purchase_return_full')).toEqual({
      group: 'purchase_return',
      sub: 'purchase_return_full'
    });
    expect(parseReportRoute('purchase_return_reports')).toEqual({
      group: 'purchase_return',
      sub: 'purchase_return_brief'
    });

    const filtered = filterReportColumns(
      ['Date', 'Bill No', 'Customer', 'Net Amt'],
      [['2026-12-13', 'B-1', 'Walk-In', '100.00']],
      [2],
      ['Total', '', '', '100.00']
    );
    expect(filtered.headers).toEqual(['Date', 'Bill No', 'Net Amt']);
    expect(filtered.rows).toEqual([['2026-12-13', 'B-1', '100.00']]);
    expect(filtered.totalsRow).toEqual(['Total', '', '100.00']);
  });

  it('auto-scrolls highlighted dropdown rows into view while accounting for sticky headers', () => {
    vi.stubGlobal('getComputedStyle', () => ({ position: 'sticky' }));
    const mockRow = {
      getBoundingClientRect: () => ({ top: 265, bottom: 290, height: 25 } as DOMRect)
    };
    const mockThead = {
      getBoundingClientRect: () => ({ height: 22 } as DOMRect)
    };
    const mockTh = {};
    const container = {
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 100, bottom: 340, height: 240 } as DOMRect),
      querySelector: (sel: string) => {
        if (sel.includes('data-nav-active')) return mockRow as unknown as HTMLElement;
        if (sel === 'thead th') return mockTh as unknown as HTMLElement;
        if (sel === 'thead') return mockThead as unknown as HTMLElement;
        return null;
      }
    } as unknown as HTMLElement;

    // Row within visible area: scrollTop unchanged
    scrollActiveRowIntoView(container);
    expect(container.scrollTop).toBe(0);

    // Row below container bottom (375 > 340): scrolls down by 35px
    mockRow.getBoundingClientRect = () => ({ top: 350, bottom: 375, height: 25 } as DOMRect);
    scrollActiveRowIntoView(container);
    expect(container.scrollTop).toBe(35);

    // Row partially covered by 22px sticky header (top 110 < 100 + 22): scrolls up by 12px
    mockRow.getBoundingClientRect = () => ({ top: 110, bottom: 135, height: 25 } as DOMRect);
    scrollActiveRowIntoView(container);
    expect(container.scrollTop).toBe(23);
  });

  it('handles Phase B-E UOM Bag/Dozen/Box conversions, PaidInOut edit/delete, and SalesReturn restock idempotency', () => {
    expect(getCompatibleUnits('Bag')).toContain('Kg');
    expect(getUnitFactorToBase('Dozen', 'Nos', 1)).toBe(12);
    expect(getUnitFactorToBase('Pack', 'Box', 10)).toBeCloseTo(0.1, 4);

    // Paid In / Paid Out edit & delete sync
    upsertPaidInOutRecordToStore({
      code: 'P99',
      date: '2026-12-14',
      partyName: 'Tea Petty Cash',
      amount: 120,
      type: 'PAID OUT',
      info: 'Morning shift'
    });
    expect(loadAdminStore().expenses.some(e => e.id === 'exp-pio-P99' && e.amount === 120)).toBe(true);

    upsertPaidInOutRecordToStore({
      code: 'P99',
      date: '2026-12-14',
      partyName: 'Opening Float',
      amount: 500,
      type: 'PAID IN',
      info: 'Switched to Paid In'
    });
    expect(loadAdminStore().expenses.some(e => e.id === 'exp-pio-P99')).toBe(false);
    expect((loadAdminStore().vouchers || []).some(v => v.id === 'vch-pio-P99' && v.amount === 500)).toBe(true);

    deletePaidInOutRecordFromStore('P99');
    expect((loadAdminStore().vouchers || []).some(v => v.id === 'vch-pio-P99')).toBe(false);

    // Sales return restocks target shop idempotently and reverses credit bill customer swap
    const baseProd = loadAdminStore().products[0];
    upsertProductInStore({
      ...baseProd,
      id: 'prod-qa-sr',
      code: 'QASR1',
      name: 'QA Test Rice',
      tamilName: '',
      unit: 'Kg',
      centralStock: 20,
      currentStock: 10,
      shopStocks: { 'shop-1': 10 }
    });
    upsertCustomerInStore({ code: 'CQA1', name: 'QA Cust 1', phone1: '9000000001', balance: 0, points: 0 });
    upsertCustomerInStore({ code: 'CQA2', name: 'QA Cust 2', phone1: '9000000002', balance: 0, points: 0 });

    const posProd = {
      id: 'prod-qa-sr',
      code: 'QASR1',
      name: 'QA Test Rice',
      tamilName: '',
      mrp: 100,
      rate: 100,
      unit: 'Kg',
      isDecimal: true,
      isWeighingMachine: false,
      taxSlabId: 'TAX-5',
      barcode: '890999',
      currentStock: 10
    };

    const bill1 = recordPosInvoiceToAdminStore(
      {
        id: 'bill-qa-1',
        invoiceNo: 'SI-QA-1',
        date: '14/12/2026',
        time: '12:00 PM',
        customer: { code: 'CQA1', name: 'QA Cust 1', phone1: '9000000001', balance: 0, points: 0 },
        rateType: '1 RRate',
        items: [
          {
            serialNo: 1,
            product: posProd,
            rate: 100,
            quantity: 2,
            unit: 'Kg',
            factorToBase: 1,
            baseQtyDeducted: 2,
            lineValue: 200,
            mrp: 100,
            taxPercent: 0,
            taxAmount: 0,
            cgstAmount: 0,
            sgstAmount: 0,
            cessAmount: 0,
            additionalCess: 0
          }
        ],
        itemsCount: 1,
        grossAmount: 200,
        pointsRedeemed: 0,
        taxAmount: 0,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: 0,
        deliveryCharge: 0,
        miscAmount: 0,
        isGstBill: false,
        roundOff: 0,
        netAmount: 200,
        payment: { mode: 'CREDIT', amount: 200, paidAmount: 0, changeAmount: 0 },
        isEstimate: false,
        createdAt: '2026-12-14T12:00:00Z'
      },
      'SHOP1',
      'shop-1'
    );

    expect(loadAdminStore().products.find(p => p.id === 'prod-qa-sr')!.shopStocks['shop-1']).toBe(8);
    expect(loadAdminStore().customers.find(c => c.code === 'CQA1')!.balance).toBe(200);

    // Editing bill to swap customer CQA1 -> CQA2 must reverse CQA1 pending balance
    recordPosInvoiceToAdminStore(
      {
        id: 'bill-qa-1',
        invoiceNo: 'SI-QA-1',
        date: '14/12/2026',
        time: '12:01 PM',
        customer: { code: 'CQA2', name: 'QA Cust 2', phone1: '9000000002', balance: 0, points: 0 },
        rateType: '1 RRate',
        items: [
          {
            serialNo: 1,
            product: posProd,
            rate: 100,
            quantity: 2,
            unit: 'Kg',
            factorToBase: 1,
            baseQtyDeducted: 2,
            lineValue: 200,
            mrp: 100,
            taxPercent: 0,
            taxAmount: 0,
            cgstAmount: 0,
            sgstAmount: 0,
            cessAmount: 0,
            additionalCess: 0
          }
        ],
        itemsCount: 1,
        grossAmount: 200,
        pointsRedeemed: 0,
        taxAmount: 0,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: 0,
        deliveryCharge: 0,
        miscAmount: 0,
        isGstBill: false,
        roundOff: 0,
        netAmount: 200,
        payment: { mode: 'CREDIT', amount: 200, paidAmount: 0, changeAmount: 0 },
        isEstimate: false,
        createdAt: '2026-12-14T12:01:00Z'
      },
      'SHOP1',
      'shop-1',
      bill1.id
    );

    expect(loadAdminStore().customers.find(c => c.code === 'CQA1')!.balance).toBe(0);
    expect(loadAdminStore().customers.find(c => c.code === 'CQA2')!.balance).toBe(200);

    // Case-insensitive udhar collection + advance payment
    const paidStore = collectCustomerUdharPayment(loadAdminStore(), { customerCode: 'cqa2', amount: 250, method: 'UPI' });
    saveAdminStore(paidStore);
    expect(loadAdminStore().customers.find(c => c.code === 'CQA2')!.balance).toBe(0);
    expect((loadAdminStore().customerPayments || []).some(cp => cp.customerCode === 'CQA2' && cp.amount === 250)).toBe(true);

    // Idempotent sales return restocks shop-1
    recordPosSalesReturnToStore({
      returnNo: 'SR-QA-1',
      originalBillNo: 'SI-QA-1',
      customerCode: 'CQA2',
      customerName: 'QA Cust 2',
      amount: 100,
      shopId: 'shop-1',
      items: [{ code: 'QASR1', name: 'QA Test Rice', qty: 1 }]
    });
    recordPosSalesReturnToStore({
      returnNo: 'SR-QA-1',
      originalBillNo: 'SI-QA-1',
      customerCode: 'CQA2',
      customerName: 'QA Cust 2',
      amount: 100,
      shopId: 'shop-1',
      items: [{ code: 'QASR1', name: 'QA Test Rice', qty: 1 }]
    });
    expect(loadAdminStore().products.find(p => p.id === 'prod-qa-sr')!.shopStocks['shop-1']).toBe(9);
  });
});
