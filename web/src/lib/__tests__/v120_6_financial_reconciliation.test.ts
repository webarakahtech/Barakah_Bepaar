import { beforeEach, describe, expect, it } from 'vitest';
import { computeInvoiceNetRoundOff, computeInvoiceSurchargeBreakdown, validatePosFinancialInputs } from '../posBillingHelpers';
import { getAllJournalEntries } from '../erpEngine';
import {
  type AdminBill,
  type AdminStoreData,
  collectCustomerUdharPayment,
  computeDayEndCashReconciliation,
  computeUnifiedFinancialReconciliationSummary,
  getBillOriginalPaymentAttribution,
  getSharedProductsForPos,
  recordPosReceiptToStore,
  resolveShopSubMasterRate,
  saveAdminStore,
  summarizeUdharCollections,
  upsertPaidInOutRecordToStore,
  validateExactSettlementAmount
} from '../shopStore';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, v);
    }
  };
}

function makeBaseStore(overrides: Partial<AdminStoreData> = {}): AdminStoreData {
  return {
    shops: [
      { id: 'shop-1', code: 'SHOP1', name: 'Shop 1', location: '', phone: '', gstin: '', cashierUsername: 'SHOP1', status: 'Active', createdAt: '2026-12-01' },
      { id: 'shop-2', code: 'SHOP2', name: 'Shop 2', location: '', phone: '', gstin: '', cashierUsername: 'SHOP2', status: 'Active', createdAt: '2026-12-01' },
      { id: 'shop-3', code: 'SHOP3', name: 'Shop 3', location: '', phone: '', gstin: '', cashierUsername: 'SHOP3', status: 'Active', createdAt: '2026-12-01' }
    ],
    baseUnits: [
      { id: 'unit-kg', code: 'U-01', name: 'Kg', description: 'Weight', semanticType: 'weight', canonicalCode: 'KG' },
      { id: 'unit-g', code: 'U-02', name: 'g', description: 'Gram', semanticType: 'weight', canonicalCode: 'G' },
      { id: 'unit-pcs', code: 'U-05', name: 'Pcs', description: 'Count', semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true }
    ],
    categories: [],
    taxSlabs: [
      { id: 'TAX-0', name: 'Exempt 0%', cgst: 0, sgst: 0, cess: 0, taxClassification: 'EXEMPT' },
      { id: 'TAX-5', name: 'GST 5%', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' }
    ],
    products: [],
    customers: [],
    bills: [],
    vendors: [],
    purchases: [],
    expenses: [],
    allocations: [],
    shopTransfers: [],
    salesReturns: [],
    customerPayments: [],
    purchaseReturns: [],
    vendorPayments: [],
    denominationLogs: [],
    shifts: [],
    staff: [],
    attendanceLogs: [],
    staffAdvances: [],
    vouchers: [],
    company: { name: 'Barakah Bepaar', address: '', phone: '', gstin: '' },
    ...overrides
  } as AdminStoreData;
}

describe('v1.20.6 Phase 2 Financial Reconciliation Regression Suite', () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: {
        dispatchEvent: () => true,
        addEventListener: () => {},
        removeEventListener: () => {}
      },
      configurable: true,
      writable: true
    });
  });

  it('REP-02: isolates SHOP1, SHOP2, SHOP3 cash balances and excludes unscoped returns & collections without guessing', () => {
    const store = makeBaseStore({
      bills: [
        {
          id: 'b1', billNo: 'SH1-101', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-23', time: '10:00 AM',
          customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 500, discountAmount: 0, costTotal: 350, netAmount: 500, paidAmount: 500, pendingAmount: 0,
          paymentMode: 'CASH', status: 'Completed', saleType: 'Retail'
        },
        {
          id: 'b2', billNo: 'SH2-101', shopId: 'shop-2', shopName: 'Shop 2', date: '2026-12-23', time: '10:30 AM',
          customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP2', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 300, discountAmount: 0, costTotal: 200, netAmount: 300, paidAmount: 300, pendingAmount: 0,
          paymentMode: 'CASH', status: 'Completed', saleType: 'Retail'
        }
      ],
      denominationLogs: [
        { id: 'd-legacy', date: '2026-12-22', cashier: 'SHOP1', notesTotal: 14150, paidIn: 0, paidOut: 0, closingNet: 14150, note: 'Unscoped Legacy' },
        { id: 'd-sh1', date: '2026-12-22', shopId: 'shop-1', cashier: 'SHOP1', notesTotal: 1000, paidIn: 0, paidOut: 0, closingNet: 1000, note: 'SH1 Close' },
        { id: 'd-sh2', date: '2026-12-22', shopId: 'shop-2', cashier: 'SHOP2', notesTotal: 400, paidIn: 0, paidOut: 0, closingNet: 400, note: 'SH2 Close' }
      ],
      salesReturns: [
        // Legacy/unscoped return without shopId must NOT leak into shop-2 or shop-3
        { id: 'sr-unscoped', returnNo: 'SR-U1', originalBillNo: 'OLD-1', date: '2026-12-23', shopId: '', shopName: 'Unknown', customerName: 'Cash', amount: 50, reason: 'Legacy return' }
      ],
      expenses: [
        { id: 'exp-1', date: '2026-12-23', title: 'Tea', category: 'POS', shopId: 'shop-1', amount: 40 }
      ]
    });

    const sh1 = computeDayEndCashReconciliation(store, '2026-12-23', 'shop-1');
    const sh2 = computeDayEndCashReconciliation(store, '2026-12-23', 'shop-2');
    const sh3 = computeDayEndCashReconciliation(store, '2026-12-23', 'shop-3');

    expect(sh1.openingBalance).toBe(1000);
    expect(sh1.todayCashRefunds).toBe(0);
    expect(sh1.expectedNetCash).toBe(1460); // 1000 + 500 - 40
    expect(sh1.unscopedLegacyCount).toBe(2); // 1 unscoped denomination log + 1 unscoped sales return

    expect(sh2.openingBalance).toBe(400);
    expect(sh2.todayCashRefunds).toBe(0);
    expect(sh2.expectedNetCash).toBe(700); // 400 + 300 (must NOT subtract sh1 or unscoped sr-unscoped!)

    expect(sh3.openingBalanceStatus).toBe('missing');
    expect(sh3.expectedNetCash).toBe(0);
  });

  it('REP-02 / REP-03: preserves shopId across FIFO multi-bill Udhaar collections without silently dropping branch collections', () => {
    const store = makeBaseStore({
      customers: [
        { code: 'C10', name: 'Amina', phone1: '9000000001', balance: 220, points: 0, customerType: 'Retail', creditLimit: 5000, totalOrders: 2, totalSpent: 220 }
      ],
      bills: [
        {
          id: 'b-c1', billNo: 'SH2-001', shopId: 'shop-2', shopName: 'Shop 2', date: '2026-12-20', time: '10:00 AM',
          customerCode: 'C10', customerName: 'Amina', cashier: 'SHOP2', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 100, discountAmount: 0, costTotal: 70, netAmount: 100, paidAmount: 0, pendingAmount: 100,
          paymentMode: 'CREDIT', status: 'Credit Pending', saleType: 'Retail'
        },
        {
          id: 'b-c2', billNo: 'SH2-002', shopId: 'shop-2', shopName: 'Shop 2', date: '2026-12-21', time: '10:00 AM',
          customerCode: 'C10', customerName: 'Amina', cashier: 'SHOP2', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 120, discountAmount: 0, costTotal: 80, netAmount: 120, paidAmount: 0, pendingAmount: 120,
          paymentMode: 'CREDIT', status: 'Credit Pending', saleType: 'Retail'
        }
      ]
    });

    // Single ₹220 payment settles BOTH SH2-001 and SH2-002 FIFO (billNo = 'SH2-001, SH2-002')
    const afterCollect = collectCustomerUdharPayment(store, {
      customerCode: 'C10',
      amount: 220,
      method: 'CASH',
      shopId: 'shop-2',
      date: '2026-12-24'
    } as Parameters<typeof collectCustomerUdharPayment>[1]);

    expect(afterCollect.customers[0].balance).toBe(0);
    expect(afterCollect.customerPayments?.[0].receiptPhase).toBe('RECOVERY');
    expect(afterCollect.customerPayments?.[0].shopId).toBe('shop-2');

    const sh2Collections = summarizeUdharCollections(afterCollect.customerPayments || [], afterCollect.bills, '2026-12-01', '2026-12-31', 'shop-2');
    const sh1Collections = summarizeUdharCollections(afterCollect.customerPayments || [], afterCollect.bills, '2026-12-01', '2026-12-31', 'shop-1');
    expect(sh2Collections.total).toBe(220);
    expect(sh2Collections.cash).toBe(220);
    expect(sh1Collections.total).toBe(0);
  });

  it('REP-03 / REP-04: separates upfront partial payments from subsequent Udhaar recoveries (SH1-0117, SH1-0135, SH1-0114, SH1-261206-SI20)', () => {
    const bills: AdminBill[] = [
      // SH1-0117: CREDIT mode WITH explicit upfront UPI ₹5,000 + ₹3,500 credit
      {
        id: 'b-117', billNo: 'SH1-0117', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-06', time: '06:00 PM',
        customerCode: 'C1', customerName: 'Murugan', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Grocery',
        grossAmount: 8500, discountAmount: 0, costTotal: 6000, netAmount: 8500, paidAmount: 8500, pendingAmount: 0,
        paymentMode: 'CREDIT', paymentBreakdown: { cashAmount: 0, upiAmount: 5000, cardAmount: 0, creditAmount: 3500 },
        status: 'Completed', saleType: 'Wholesale'
      },
      // SH1-0135: Legacy UPI bill ₹25,000
      {
        id: 'b-135', billNo: 'SH1-0135', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-15', time: '04:00 PM',
        customerCode: 'C2', customerName: 'Karthik', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Grocery',
        grossAmount: 25000, discountAmount: 0, costTotal: 19000, netAmount: 25000, paidAmount: 25000, pendingAmount: 0,
        paymentMode: 'UPI', status: 'Completed', saleType: 'Wholesale'
      },
      // SH1-0114: Pure CREDIT ₹14,000 (later settled ₹9,000 + ₹1,000 + ₹4,000)
      {
        id: 'b-114', billNo: 'SH1-0114', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-04', time: '11:00 AM',
        customerCode: 'C3', customerName: 'Meena', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Grocery',
        grossAmount: 14000, discountAmount: 0, costTotal: 10000, netAmount: 14000, paidAmount: 14000, pendingAmount: 0,
        paymentMode: 'CREDIT', status: 'Completed', saleType: 'Wholesale'
      },
      // SH1-261206-SI20: SPLIT ₹399 = ₹324 UPI + ₹75 credit, settled later without linked customerPayments record
      {
        id: 'b-si20', billNo: 'SH1-261206-SI20', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-06', time: '12:00 PM',
        customerCode: 'C4', customerName: 'Salim', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Grocery',
        grossAmount: 399, discountAmount: 0, costTotal: 280, netAmount: 399, paidAmount: 399, pendingAmount: 0,
        paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: 0, upiAmount: 324, cardAmount: 0, creditAmount: 75 },
        status: 'Completed', saleType: 'Retail'
      }
    ];

    // SH1-0117 must attribute ₹5,000 upfront UPI + ₹3,500 credit originated (must NOT double-count cpay-upfront as subsequent recovery)
    const attr117 = getBillOriginalPaymentAttribution(bills[0]);
    expect(attr117.upi).toBe(5000);
    expect(attr117.creditOriginated).toBe(3500);
    expect(attr117.cash + attr117.upi + attr117.card + attr117.creditOriginated + attr117.unattributedPaid).toBe(8500);

    const payments = [
      { id: 'cpay-upfront', date: '2026-12-06', time: '06:00 PM', customerCode: 'C1', customerName: 'Murugan', customerPhone: '', billNo: 'SH1-0117', amount: 5000, method: 'UPI' as const, balanceAfter: 3500, note: 'Upfront partial settlement at billing', receiptPhase: 'UPFRONT' as const, shopId: 'shop-1' },
      { id: 'cpay-rec-117', date: '2026-12-15', time: '10:00 AM', customerCode: 'C1', customerName: 'Murugan', customerPhone: '', billNo: 'SH1-0117', amount: 3500, method: 'CASH' as const, balanceAfter: 0, note: 'Later settlement', receiptPhase: 'RECOVERY' as const, shopId: 'shop-1' }
    ];
    const udharSum = summarizeUdharCollections(payments, bills, '2026-12-01', '2026-12-31', 'shop-1');
    expect(udharSum.total).toBe(3500);
    expect(udharSum.cash).toBe(3500);
    expect(udharSum.upi).toBe(0);

    // GL Journal entries must NOT double-count cpay-upfront or drop SH1-0114 revenue
    const store = makeBaseStore({ bills, customerPayments: payments });
    const entries = getAllJournalEntries(store);
    const totalRevCredit = entries
      .filter(e => e.creditAccountCode === '4000' || e.creditAccountCode === '4010')
      .reduce((s, e) => s + e.amount, 0);
    expect(totalRevCredit).toBe(47899); // 8500 + 25000 + 14000 + 399
    const cpayEntries = entries.filter(e => e.id.startsWith('auto-sd-cpay-'));
    expect(cpayEntries).toHaveLength(1);
    expect(cpayEntries[0].amount).toBe(3500);
  });

  it('DB-01 / FIN-01: preserves 6-decimal sub-paise rates in resolveShopSubMasterRate and getSharedProductsForPos', () => {
    const store = makeBaseStore({
      products: [
        {
          id: 'p-turmeric', code: '144', name: 'Manjal', tamilName: 'மஞ்சள்', category: 'Spices', unit: 'Kg', baseUnitId: 'unit-kg',
          boxSize: 1, purchasePrice: 0.75, mrp: 1.5, rate: 1, wholesaleRate: 0.9, branchRate: 0.95, extraRates: [],
          centralStock: 100, currentStock: 18, shopStocks: { 'shop-1': 18 }, lowStockThreshold: 2,
          barcode: '890144', taxSlabId: 'TAX-0', lastSoldDaysAgo: 0,
          variants: [
            { id: 'v-1g', label: '1g Pack', unit: 'g', factorToBase: 0.001, mrp: 0.002, rate: 0.001, wholesaleRate: 0.001, branchRate: 0.001, taxSlabId: 'TAX-0' }
          ]
        }
      ]
    });
    saveAdminStore(store);
    const resolvedSub = resolveShopSubMasterRate(store.products[0], 'shop-1', 'v-1g');
    expect(resolvedSub).toBe(0.001);

    const shared = getSharedProductsForPos('shop-1');
    const gramSub = shared.find(p => p.id === 'p-turmeric__v-1g');
    expect(gramSub?.rate).toBe(0.001);

    // Weighted acceptance fixtures
    expect(computeInvoiceNetRoundOff(250 * 0.001)).toEqual({ netAmount: 0.25, roundOff: 0 });
    expect(computeInvoiceNetRoundOff(125 * 0.18)).toEqual({ netAmount: 23, roundOff: 0.5 });
  });

  it('REP-02: Paid-In vouchers preserve explicit shopId instead of leaking across branches', () => {
    const store = makeBaseStore();
    saveAdminStore(store);
    const updated = upsertPaidInOutRecordToStore({
      code: 'PI-99',
      date: '2026-12-23',
      partyName: 'Till Float',
      amount: 500,
      type: 'PAID IN',
      shopId: 'shop-2'
    });
    expect(updated.vouchers?.[0]?.shopId).toBe('shop-2');
  });

  it('REP-03 / REP-04: unified financial summary reconciles December ₹83,224 fixture, ₹220 -> ₹100+₹120 -> ₹0, and flags ₹75 unknown settlement channel', () => {
    const decStore = makeBaseStore({
      bills: [
        {
          id: 'd-cash', billNo: 'SH1-0101', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-01', time: '10:00 AM',
          customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 15775, discountAmount: 0, costTotal: 10000, netAmount: 15775, paidAmount: 15775, pendingAmount: 0,
          paymentMode: 'CASH', status: 'Completed', saleType: 'Retail'
        },
        {
          id: 'd-upi', billNo: 'SH1-0102', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-02', time: '11:00 AM',
          customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 41250, discountAmount: 0, costTotal: 30000, netAmount: 41250, paidAmount: 41250, pendingAmount: 0,
          paymentMode: 'UPI', status: 'Completed', saleType: 'Retail'
        },
        {
          id: 'd-card', billNo: 'SH1-0103', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-03', time: '12:00 PM',
          customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 3300, discountAmount: 0, costTotal: 2500, netAmount: 3300, paidAmount: 3300, pendingAmount: 0,
          paymentMode: 'CARD', status: 'Completed', saleType: 'Retail'
        },
        {
          id: 'd-cr1', billNo: 'SH1-0117', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-06', time: '01:00 PM',
          customerCode: 'C1', customerName: 'Ravi', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 8500, discountAmount: 0, costTotal: 6000, netAmount: 8500, paidAmount: 8500, pendingAmount: 0,
          paymentMode: 'CREDIT', status: 'Completed', saleType: 'Wholesale'
        },
        {
          id: 'd-cr2', billNo: 'SH1-0114', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-07', time: '02:00 PM',
          customerCode: 'C2', customerName: 'Meena', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 14000, discountAmount: 0, costTotal: 10000, netAmount: 14000, paidAmount: 14000, pendingAmount: 0,
          paymentMode: 'CREDIT', status: 'Completed', saleType: 'Wholesale'
        },
        {
          id: 'd-si20', billNo: 'SH1-261206-SI20', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-08', time: '03:00 PM',
          customerCode: 'C3', customerName: 'Karthik', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 399, discountAmount: 0, costTotal: 250, netAmount: 399, paidAmount: 399, pendingAmount: 0,
          paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: 0, upiAmount: 324, cardAmount: 0, creditAmount: 75 },
          status: 'Completed', saleType: 'Retail'
        }
      ],
      customerPayments: [
        { id: 'cp-117', date: '2026-12-15', time: '10:00 AM', customerCode: 'C1', customerName: 'Ravi', customerPhone: '', billNo: 'SH1-0117', shopId: 'shop-1', amount: 8500, method: 'UPI', balanceAfter: 0, note: '', receiptPhase: 'RECOVERY' },
        { id: 'cp-114', date: '2026-12-15', time: '11:00 AM', customerCode: 'C2', customerName: 'Meena', customerPhone: '', billNo: 'SH1-0114', shopId: 'shop-1', amount: 14000, method: 'CASH', balanceAfter: 0, note: '', receiptPhase: 'RECOVERY' }
      ]
    });

    const decSummary = computeUnifiedFinancialReconciliationSummary(decStore, '2026-12-01', '2026-12-31', 'all');
    expect(decSummary.netSales).toBe(83224);
    expect(decSummary.attribution).toEqual({
      cash: 15775,
      upi: 41574,
      card: 3300,
      creditOriginated: 22575,
      unattributedPaid: 0
    });
    expect(decSummary.collections.total).toBe(22500);
    // SH1-261206-SI20 has ₹75 settled without any linked payment record — surfaced without fabrication
    expect(decSummary.unsettledCreditWithoutReceiptAmount).toBe(75);
    expect(decSummary.unsettledCreditWithoutReceiptBills).toEqual(['SH1-261206-SI20']);

    // Standalone ₹220 -> ₹100 + ₹120 -> ₹0 acceptance fixture
    let s220 = makeBaseStore({
      customers: [{ code: 'C220', name: 'Fathima', phone1: '9999999999', balance: 220, points: 0, customerType: 'Retail', creditLimit: 1000, totalOrders: 1, totalSpent: 220 }],
      bills: [
        {
          id: 'b-220', billNo: 'SH1-220', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-23', time: '09:00 AM',
          customerCode: 'C220', customerName: 'Fathima', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 220, discountAmount: 0, costTotal: 150, netAmount: 220, paidAmount: 0, pendingAmount: 220,
          paymentMode: 'CREDIT', status: 'Credit Pending', saleType: 'Retail'
        }
      ]
    });
    s220 = collectCustomerUdharPayment(s220, { customerCode: 'C220', amount: 100, method: 'CASH', specificBillNo: 'SH1-220', shopId: 'shop-1', date: '2026-12-24' });
    s220 = collectCustomerUdharPayment(s220, { customerCode: 'C220', amount: 120, method: 'UPI', specificBillNo: 'SH1-220', shopId: 'shop-1', date: '2026-12-24' });
    const sum220 = computeUnifiedFinancialReconciliationSummary(s220, '2026-12-01', '2026-12-31', 'shop-1');
    expect(sum220.netSales).toBe(220);
    expect(sum220.attribution.creditOriginated).toBe(220);
    expect(sum220.collections.total).toBe(220);
    expect(sum220.collections.cash).toBe(100);
    expect(sum220.collections.upi).toBe(120);
    expect(sum220.outstandingReceivables).toBe(0);
    expect(sum220.customerBalanceTotal).toBe(0);
    expect(sum220.unsettledCreditWithoutReceiptAmount).toBe(0);
  });

  it('REP-02 / FIN-01: DD/MM/YYYY Paid-In vouchers flow into Day-End expected cash per branch & Card surcharge avoids double-rounding', () => {
    saveAdminStore(makeBaseStore());
    const afterPaidIn = upsertPaidInOutRecordToStore({
      code: 'PI-DMY',
      date: '23/12/2026',
      partyName: 'Counter Float',
      amount: 350,
      type: 'PAID IN',
      shopId: 'shop-2'
    });
    const sh2DayEnd = computeDayEndCashReconciliation(afterPaidIn, '2026-12-23', 'shop-2');
    const sh1DayEnd = computeDayEndCashReconciliation(afterPaidIn, '2026-12-23', 'shop-1');
    expect(sh2DayEnd.todayPaidIn).toBe(350);
    expect(sh2DayEnd.expectedNetCash).toBe(350);
    expect(sh1DayEnd.todayPaidIn).toBe(0);

    // FIN-01 single-boundary Card surcharge rounding: 100.30 + (100 * 2.5% = 2.50) = 102.80 -> 103 (+0.20 roundOff)
    const preRound = computeInvoiceNetRoundOff(100.30).netAmount;
    const surcharge = Number(((preRound * 2.5) / 100).toFixed(2));
    expect(computeInvoiceNetRoundOff(100.30 + surcharge)).toEqual({ netAmount: 103, roundOff: 0.2 });
  });

  it('REP-03-A: removes exhausted-invoice fallback and resolves allocation globally in chronological order', () => {
    // 1. Invoice A already settled by cp-a (₹100); B still owes ₹120; new collection ₹120 references "SH1-A, SH1-B" AND reverse order "SH1-B, SH1-A"
    const baseBills: AdminBill[] = [
      {
        id: 'b-a', billNo: 'SH1-A', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-01', time: '09:00 AM',
        customerCode: 'C10', customerName: 'Karim', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 100, discountAmount: 0, costTotal: 70, netAmount: 100, paidAmount: 100, pendingAmount: 0,
        paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail'
      },
      {
        id: 'b-b', billNo: 'SH1-B', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-02', time: '09:00 AM',
        customerCode: 'C10', customerName: 'Karim', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 120, discountAmount: 0, costTotal: 80, netAmount: 120, paidAmount: 120, pendingAmount: 0,
        paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail'
      }
    ];
    for (const refOrder of ['SH1-A, SH1-B', 'SH1-B, SH1-A']) {
      const store = makeBaseStore({
        bills: baseBills,
        customerPayments: [
          { id: 'cp-a', date: '2026-12-03', time: '10:00 AM', customerCode: 'C10', customerName: 'Karim', customerPhone: '', billNo: 'SH1-A', shopId: 'shop-1', amount: 100, method: 'CASH', balanceAfter: 120, note: '', receiptPhase: 'RECOVERY' },
          { id: 'cp-ab', date: '2026-12-05', time: '11:00 AM', customerCode: 'C10', customerName: 'Karim', customerPhone: '', billNo: refOrder, shopId: 'shop-1', amount: 120, method: 'UPI', balanceAfter: 0, note: '', receiptPhase: 'RECOVERY' }
        ]
      });
      const res = computeUnifiedFinancialReconciliationSummary(store, '2026-12-01', '2026-12-31', 'shop-1');
      expect(res.unsettledCreditWithoutReceiptAmount).toBe(0);
      expect(res.unsettledCreditWithoutReceiptBills).toEqual([]);
      expect(res.excessUnallocatedReceiptAmount).toBe(0);
      expect(res.billAllocatedReceipts?.['SH1-A']).toBe(100);
      expect(res.billAllocatedReceipts?.['SH1-B']).toBe(120);
    }

    // 2. Three partially settled invoices (cap 100 + 80 + 20 = 200) vs ₹260 receipts -> capped at 200, ₹60 explicit excess residual
    const threeStore = makeBaseStore({
      bills: [
        { id: 'b-1', billNo: 'SH1-I1', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-01', time: '09:00 AM', customerCode: 'C11', customerName: 'Noor', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 100, discountAmount: 0, costTotal: 70, netAmount: 100, paidAmount: 100, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail' },
        { id: 'b-2', billNo: 'SH1-I2', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-02', time: '09:00 AM', customerCode: 'C11', customerName: 'Noor', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 80, discountAmount: 0, costTotal: 50, netAmount: 80, paidAmount: 80, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail' },
        { id: 'b-3', billNo: 'SH1-I3', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-03', time: '09:00 AM', customerCode: 'C11', customerName: 'Noor', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 20, discountAmount: 0, costTotal: 10, netAmount: 20, paidAmount: 20, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail' }
      ],
      customerPayments: [
        { id: 'cp-over', date: '2026-12-06', time: '12:00 PM', customerCode: 'C11', customerName: 'Noor', customerPhone: '', billNo: 'SH1-I1, SH1-I2, SH1-I3', shopId: 'shop-1', amount: 260, method: 'CASH', balanceAfter: 0, note: '', receiptPhase: 'RECOVERY' }
      ]
    });
    const threeRes = computeUnifiedFinancialReconciliationSummary(threeStore, '2026-12-01', '2026-12-31', 'shop-1');
    expect(threeRes.billAllocatedReceipts?.['SH1-I1']).toBe(100);
    expect(threeRes.billAllocatedReceipts?.['SH1-I2']).toBe(80);
    expect(threeRes.billAllocatedReceipts?.['SH1-I3']).toBe(20);
    expect(threeRes.excessUnallocatedReceiptAmount).toBe(60);

    // 3. Cross-month reference (Nov ₹100 + Dec ₹80 settled by single ₹130 receipt in Dec): Dec view must remain stable at ₹30 on SH1-DEC1 (never stealing Nov's ₹100)
    const crossMonthStore = makeBaseStore({
      bills: [
        { id: 'b-nov', billNo: 'SH1-NOV1', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-11-28', time: '09:00 AM', customerCode: 'C12', customerName: 'Babu', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 100, discountAmount: 0, costTotal: 70, netAmount: 100, paidAmount: 100, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail' },
        { id: 'b-dec', billNo: 'SH1-DEC1', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-02', time: '09:00 AM', customerCode: 'C12', customerName: 'Babu', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 80, discountAmount: 0, costTotal: 50, netAmount: 80, paidAmount: 30, pendingAmount: 50, paymentMode: 'CREDIT', status: 'Credit Pending', saleType: 'Retail' }
      ],
      customerPayments: [
        { id: 'cp-cm', date: '2026-12-05', time: '01:00 PM', customerCode: 'C12', customerName: 'Babu', customerPhone: '', billNo: 'SH1-NOV1, SH1-DEC1', shopId: 'shop-1', amount: 130, method: 'UPI', balanceAfter: 50, note: '', receiptPhase: 'RECOVERY' }
      ]
    });
    const decOnly = computeUnifiedFinancialReconciliationSummary(crossMonthStore, '2026-12-01', '2026-12-31', 'shop-1');
    expect(decOnly.billAllocatedReceipts?.['SH1-DEC1']).toBe(30);
    expect(decOnly.unsettledCreditWithoutReceiptAmount).toBe(0);

    // 4. Cross-shop ambiguous receipt + duplicate retry (same operationId)
    const ambigStore = makeBaseStore({
      bills: [
        { id: 'b-s1', billNo: 'SH1-X', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-01', time: '09:00 AM', customerCode: 'C13', customerName: 'Ali', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 100, discountAmount: 0, costTotal: 70, netAmount: 100, paidAmount: 100, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail' },
        { id: 'b-s2', billNo: 'SH2-Y', shopId: 'shop-2', shopName: 'Shop 2', date: '2026-12-02', time: '09:00 AM', customerCode: 'C13', customerName: 'Ali', cashier: 'SHOP2', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 100, discountAmount: 0, costTotal: 70, netAmount: 100, paidAmount: 100, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail' }
      ],
      customerPayments: [
        { id: 'cp-amb', operationId: 'op-dup', date: '2026-12-04', time: '10:00 AM', customerCode: 'C13', customerName: 'Ali', customerPhone: '', billNo: 'SH1-X, SH2-Y', amount: 100, method: 'CASH', balanceAfter: 100, note: '', receiptPhase: 'RECOVERY' },
        { id: 'cp-amb-retry', operationId: 'op-dup', date: '2026-12-04', time: '10:00 AM', customerCode: 'C13', customerName: 'Ali', customerPhone: '', billNo: 'SH1-X', shopId: 'shop-1', amount: 100, method: 'CASH', balanceAfter: 100, note: '', receiptPhase: 'RECOVERY' }
      ]
    });
    const ambigRes = computeUnifiedFinancialReconciliationSummary(ambigStore, '2026-12-01', '2026-12-31', 'all');
    expect(ambigRes.ambiguousCrossShopReceipts).toBeGreaterThanOrEqual(1);
    expect(ambigRes.collections.total).toBe(100);
  });

  it('Historical financial regression fixtures: SH1-0135, SH1-0117, SH1-0114, SH1-261206-SI20', () => {
    const histStore = makeBaseStore({
      bills: [
        { id: 'h-135', billNo: 'SH1-0135', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-04', time: '10:00 AM', customerCode: 'F1', customerName: 'CASH', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 25000, discountAmount: 0, costTotal: 20000, netAmount: 25000, paidAmount: 25000, pendingAmount: 0, paymentMode: 'UPI', status: 'Completed', saleType: 'Retail' },
        { id: 'h-117', billNo: 'SH1-0117', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-06', time: '01:00 PM', customerCode: 'C1', customerName: 'Ravi', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 8500, discountAmount: 0, costTotal: 6000, netAmount: 8500, paidAmount: 8500, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Wholesale' },
        { id: 'h-114', billNo: 'SH1-0114', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-07', time: '02:00 PM', customerCode: 'C2', customerName: 'Meena', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 14000, discountAmount: 0, costTotal: 10000, netAmount: 14000, paidAmount: 14000, pendingAmount: 0, paymentMode: 'CREDIT', status: 'Completed', saleType: 'Wholesale' },
        { id: 'h-20', billNo: 'SH1-261206-SI20', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-08', time: '03:00 PM', customerCode: 'C3', customerName: 'Karthik', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 399, discountAmount: 0, costTotal: 250, netAmount: 399, paidAmount: 399, pendingAmount: 0, paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: 0, upiAmount: 324, cardAmount: 0, creditAmount: 75 }, status: 'Completed', saleType: 'Retail' }
      ],
      customerPayments: [
        { id: 'cp-117-a', date: '2026-12-10', time: '10:00 AM', customerCode: 'C1', customerName: 'Ravi', customerPhone: '', billNo: 'SH1-0117', shopId: 'shop-1', amount: 5000, method: 'UPI', balanceAfter: 3500, note: '', receiptPhase: 'RECOVERY' },
        { id: 'cp-117-b', date: '2026-12-12', time: '10:00 AM', customerCode: 'C1', customerName: 'Ravi', customerPhone: '', billNo: 'SH1-0117', shopId: 'shop-1', amount: 3500, method: 'CASH', balanceAfter: 0, note: '', receiptPhase: 'RECOVERY' },
        { id: 'cp-114-a', date: '2026-12-10', time: '11:00 AM', customerCode: 'C2', customerName: 'Meena', customerPhone: '', billNo: 'SH1-0114', shopId: 'shop-1', amount: 1000, method: 'CASH', balanceAfter: 13000, note: '', receiptPhase: 'RECOVERY' },
        { id: 'cp-114-b', date: '2026-12-11', time: '11:00 AM', customerCode: 'C2', customerName: 'Meena', customerPhone: '', billNo: 'SH1-0114', shopId: 'shop-1', amount: 4000, method: 'CASH', balanceAfter: 9000, note: '', receiptPhase: 'RECOVERY' },
        { id: 'cp-114-c', date: '2026-12-13', time: '11:00 AM', customerCode: 'C2', customerName: 'Meena', customerPhone: '', billNo: 'SH1-0114', shopId: 'shop-1', amount: 9000, method: 'CASH', balanceAfter: 0, note: '', receiptPhase: 'RECOVERY' }
      ]
    });
    const histSum = computeUnifiedFinancialReconciliationSummary(histStore, '2026-12-01', '2026-12-31', 'all');
    expect(histSum.netSales).toBe(47899);
    expect(histSum.attribution).toEqual({ cash: 0, upi: 25324, card: 0, creditOriginated: 22575, unattributedPaid: 0 });
    expect(histSum.collections.total).toBe(22500);
    expect(histSum.collections.cash).toBe(17500);
    expect(histSum.collections.upi).toBe(5000);
    expect(histSum.unsettledCreditWithoutReceiptAmount).toBe(75);
    expect(histSum.unsettledCreditWithoutReceiptBills).toEqual(['SH1-261206-SI20']);
  });

  it('FIN-01-A: enforces commercial post-round surcharge policy across boundary transitions (₹39.50, ₹40.49, ₹100.30)', () => {
    expect(computeInvoiceSurchargeBreakdown(39.5, 2.5)).toEqual({
      preSurchargeNet: 40,
      surchargeAmount: 1,
      netAmount: 41,
      roundOff: 0.5
    });
    expect(computeInvoiceSurchargeBreakdown(40.49, 2.5)).toEqual({
      preSurchargeNet: 40,
      surchargeAmount: 1,
      netAmount: 41,
      roundOff: -0.49
    });
    expect(computeInvoiceSurchargeBreakdown(100.3, 2.5)).toEqual({
      preSurchargeNet: 100,
      surchargeAmount: 2.5,
      netAmount: 103,
      roundOff: 0.2
    });
    expect(computeInvoiceSurchargeBreakdown(0.25, 0)).toEqual({
      preSurchargeNet: 0.25,
      surchargeAmount: 0,
      netAmount: 0.25,
      roundOff: 0
    });
    expect(computeInvoiceSurchargeBreakdown(22.49, 0)).toEqual({
      preSurchargeNet: 22,
      surchargeAmount: 0,
      netAmount: 22,
      roundOff: -0.49
    });
    expect(computeInvoiceSurchargeBreakdown(22.5, 0)).toEqual({
      preSurchargeNet: 23,
      surchargeAmount: 0,
      netAmount: 23,
      roundOff: 0.5
    });
  });

  it('CON-01-A: exact integer-paisa overpayment prevention without ₹0.01 slack across validation and receipt entry', () => {
    expect(validateExactSettlementAmount(99.99, 100).ok).toBe(true);
    expect(validateExactSettlementAmount(100, 100).ok).toBe(true);
    expect(validateExactSettlementAmount(100.01, 100).ok).toBe(false);
    expect(validateExactSettlementAmount(0.01, 0).ok).toBe(false);

    const store = makeBaseStore({
      customers: [
        { code: 'C99', name: 'Amina', phone1: '9999988888', balance: 100, points: 0, customerType: 'Retail', creditLimit: 500, totalOrders: 1, totalSpent: 100 }
      ],
      bills: [
        { id: 'b-99', billNo: 'SH1-99', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-23', time: '09:00 AM', customerCode: 'C99', customerName: 'Amina', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 100, discountAmount: 0, costTotal: 70, netAmount: 100, paidAmount: 0, pendingAmount: 100, paymentMode: 'CREDIT', status: 'Credit Pending', saleType: 'Retail' }
      ]
    });
    saveAdminStore(store);

    const overRes = recordPosReceiptToStore({ customerCode: 'C99', amount: 100.01, method: 'CASH', shopId: 'shop-1' });
    expect(overRes.ok).toBe(false);

    const partialRes = recordPosReceiptToStore({ customerCode: 'C99', amount: 99.99, method: 'CASH', shopId: 'shop-1' });
    expect(partialRes.ok).toBe(true);
    const overAfterRes = recordPosReceiptToStore({ customerCode: 'C99', amount: 0.02, method: 'CASH', shopId: 'shop-1' });
    expect(overAfterRes.ok).toBe(false);
    const exactFinalRes = recordPosReceiptToStore({ customerCode: 'C99', amount: 0.01, method: 'CASH', shopId: 'shop-1' });
    expect(exactFinalRes.ok).toBe(true);
  });

  it('REP-04: multi-shop Day-End cash reconciliation sums all shop denomination logs without dropping branches', () => {
    const store = makeBaseStore({
      bills: [
        { id: 'b1', billNo: 'SH1-1', shopId: 'shop-1', shopName: 'Shop 1', date: '2026-12-23', time: '10:00 AM', customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 1000, discountAmount: 0, costTotal: 700, netAmount: 1000, paidAmount: 1000, pendingAmount: 0, paymentMode: 'CASH', status: 'Completed', saleType: 'Retail' },
        { id: 'b2', billNo: 'SH2-1', shopId: 'shop-2', shopName: 'Shop 2', date: '2026-12-23', time: '11:00 AM', customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP2', itemsCount: 1, totalQty: 1, categorySummary: 'Mix', grossAmount: 2000, discountAmount: 0, costTotal: 1400, netAmount: 2000, paidAmount: 2000, pendingAmount: 0, paymentMode: 'CASH', status: 'Completed', saleType: 'Retail' }
      ],
      denominationLogs: [
        { id: 'd-prev-1', date: '2026-12-22', shopId: 'shop-1', cashier: 'SHOP1', notesTotal: 500, paidIn: 0, paidOut: 0, closingNet: 500, note: '' },
        { id: 'd-prev-2', date: '2026-12-22', shopId: 'shop-2', cashier: 'SHOP2', notesTotal: 300, paidIn: 0, paidOut: 0, closingNet: 300, note: '' },
        { id: 'd-cur-1', date: '2026-12-23', shopId: 'shop-1', cashier: 'SHOP1', notesTotal: 1500, paidIn: 100, paidOut: 50, closingNet: 1500, note: '' },
        { id: 'd-cur-2', date: '2026-12-23', shopId: 'shop-2', cashier: 'SHOP2', notesTotal: 2200, paidIn: 200, paidOut: 25, closingNet: 2200, note: '' }
      ]
    });
    const allRec = computeDayEndCashReconciliation(store, '2026-12-23', 'all');
    expect(allRec.openingBalance).toBe(800);
    expect(allRec.todayPaidIn).toBe(300);
    expect(allRec.todayPaidOut).toBe(75);
    expect(allRec.expectedNetCash).toBe(4025);
    expect(allRec.todayTally?.closingNet).toBe(3700);
  });

  it('FIN-01-A-R1: enforces discounts, configured card surcharge locks, charges, loyalty point balances, and historical protection', () => {
    const cfg = {
      cardSurchargePercent: 2.5,
      lockCardSurcharge: true,
      maxDiscountPercent: 10,
      maxDeliveryCharge: 50,
      maxMiscAmount: 20,
      loyaltyEnabled: true,
      loyaltyPointValue: 1
    };
    expect(
      validatePosFinancialInputs({
        grossAmount: 100, discountAmount: 10, pointsRedeemed: 0, deliveryCharge: 50, miscAmount: 20,
        paymentMode: 'CARD', cardSurchargePercent: 2.5, customerCode: 'F1', customerAvailablePoints: 0,
        customerExists: false, isAdmin: false, isNewBill: true, posFinancialConfig: cfg
      }).ok
    ).toBe(true);

    expect(
      validatePosFinancialInputs({
        grossAmount: 100, discountAmount: 0, pointsRedeemed: 5, deliveryCharge: 0, miscAmount: 0,
        paymentMode: 'CASH', cardSurchargePercent: 0, customerCode: 'F1', customerAvailablePoints: 100,
        customerExists: false, isAdmin: false, isNewBill: true, posFinancialConfig: cfg
      }).ok
    ).toBe(false);

    expect(
      validatePosFinancialInputs({
        grossAmount: 100, discountAmount: 0, pointsRedeemed: 30, deliveryCharge: 0, miscAmount: 0,
        paymentMode: 'CASH', cardSurchargePercent: 0, customerCode: 'C1', customerAvailablePoints: 20,
        customerExists: true, isAdmin: false, isNewBill: true, posFinancialConfig: cfg
      }).ok
    ).toBe(false);

    expect(
      validatePosFinancialInputs({
        grossAmount: 100, discountAmount: 0, pointsRedeemed: 0, deliveryCharge: 0, miscAmount: 0,
        paymentMode: 'CARD', cardSurchargePercent: 0, customerCode: 'F1', customerAvailablePoints: 0,
        customerExists: false, isAdmin: false, isNewBill: true, posFinancialConfig: cfg
      }).ok
    ).toBe(false);

    expect(
      validatePosFinancialInputs({
        grossAmount: 100, discountAmount: 0, pointsRedeemed: 0, deliveryCharge: 0, miscAmount: 0,
        paymentMode: 'SPLIT', cardSurchargePercent: 2.5, cardAmount: 0, customerCode: 'F1', customerAvailablePoints: 0,
        customerExists: false, isAdmin: false, isNewBill: true, posFinancialConfig: cfg
      }).ok
    ).toBe(false);

    // Historical invoice with prior 20% discount, ₹40 pts, ₹100 delivery, and 1.5% card surcharge stays protected
    expect(
      validatePosFinancialInputs({
        grossAmount: 100, discountAmount: 20, pointsRedeemed: 40, deliveryCharge: 100, miscAmount: 0,
        paymentMode: 'CARD', cardSurchargePercent: 1.5, customerCode: 'C1', customerAvailablePoints: 0,
        customerExists: true, isAdmin: false, isNewBill: false,
        historical: { discountAmount: 20, pointsRedeemed: 40, deliveryCharge: 100, miscAmount: 0, cardSurchargePercent: 1.5, paymentMode: 'CARD' },
        posFinancialConfig: cfg
      }).ok
    ).toBe(true);
  });
});
