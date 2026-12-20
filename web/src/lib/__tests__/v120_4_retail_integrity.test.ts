import { describe, expect, it } from 'vitest';
import { summarizePosCartQuantities, validatePosSellingAndBaseQty } from '../uom';
import { computeInvoiceNetRoundOff } from '../posBillingHelpers';
import {
  AdminBill,
  AdminStoreData,
  computeDayEndCashReconciliation,
  getBillOriginalPaymentAttribution,
  isBillEditPendingReview,
  summarizeUdharCollections
} from '../shopStore';

describe('v1.20.4 Retail Integrity Regression Suite', () => {
  it('POS-03 & STK-01: rejects fractional discrete units and non-3-decimal base quantities while preserving valid conversions', () => {
    expect(validatePosSellingAndBaseQty(1.5, 'Nos', 'Nos', 1).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(0.5, 'Nos', 'Nos', 1).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(0.25, 'Box', 'Box', 20).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(0, 'Nos', 'Nos', 1).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(-1, 'Kg', 'Kg', 1).ok).toBe(false);

    // STK-01: 0.1255 Kg rejected; 0.125 Kg, 125 g, 0.126 Kg, 0.1250 Kg accepted
    expect(validatePosSellingAndBaseQty(0.1255, 'Kg', 'Kg', 1).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(0.125, 'Kg', 'Kg', 1)).toEqual({ ok: true, baseQty: 0.125 });
    expect(validatePosSellingAndBaseQty(125, 'g', 'Kg', 1)).toEqual({ ok: true, baseQty: 0.125 });
    expect(validatePosSellingAndBaseQty(0.126, 'Kg', 'Kg', 1)).toEqual({ ok: true, baseQty: 0.126 });

    // Valid partial pack: 1 Nos from Box(20) -> 0.050 Box
    expect(validatePosSellingAndBaseQty(1, 'Nos', 'Box', 20)).toEqual({ ok: true, baseQty: 0.05 });
    // Repeating non-3-decimal pack conversion: 1 Nos from Box(3) -> 0.3333... rejected
    expect(validatePosSellingAndBaseQty(1, 'Nos', 'Box', 3).ok).toBe(false);
  });

  it('REP-01: reconciles original sales revenue (₹83,224) separately from subsequent Udhaar collections', () => {
    const bills: AdminBill[] = [
      {
        id: 'b-cash', billNo: 'SH1-1', shopId: 'shop-1', shopName: 'S1', date: '2026-12-10', time: '10:00 AM',
        customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 15775, discountAmount: 0, costTotal: 10000, netAmount: 15775, paidAmount: 15775, pendingAmount: 0,
        paymentMode: 'CASH', status: 'Completed', saleType: 'Retail'
      },
      {
        id: 'b-upi', billNo: 'SH1-2', shopId: 'shop-1', shopName: 'S1', date: '2026-12-11', time: '11:00 AM',
        customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 41250, discountAmount: 0, costTotal: 30000, netAmount: 41250, paidAmount: 41250, pendingAmount: 0,
        paymentMode: 'UPI', status: 'Completed', saleType: 'Retail'
      },
      {
        id: 'b-card', billNo: 'SH1-3', shopId: 'shop-1', shopName: 'S1', date: '2026-12-12', time: '12:00 PM',
        customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 3300, discountAmount: 0, costTotal: 2500, netAmount: 3300, paidAmount: 3300, pendingAmount: 0,
        paymentMode: 'CARD', status: 'Completed', saleType: 'Retail'
      },
      // Fully settled ₹8,500 credit invoice
      {
        id: 'b-cr1', billNo: 'SH1-4', shopId: 'shop-1', shopName: 'S1', date: '2026-12-13', time: '01:00 PM',
        customerCode: 'C1', customerName: 'Ravi', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 8500, discountAmount: 0, costTotal: 6000, netAmount: 8500, paidAmount: 8500, pendingAmount: 0,
        paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail'
      },
      // Fully settled ₹14,000 credit invoice
      {
        id: 'b-cr2', billNo: 'SH1-5', shopId: 'shop-1', shopName: 'S1', date: '2026-12-14', time: '02:00 PM',
        customerCode: 'C2', customerName: 'Meena', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 14000, discountAmount: 0, costTotal: 10000, netAmount: 14000, paidAmount: 14000, pendingAmount: 0,
        paymentMode: 'CREDIT', status: 'Completed', saleType: 'Retail'
      },
      // Split invoice: ₹324 UPI + ₹75 credit = ₹399 (after ₹75 is settled)
      {
        id: 'b-split', billNo: 'SH1-6', shopId: 'shop-1', shopName: 'S1', date: '2026-12-15', time: '03:00 PM',
        customerCode: 'C3', customerName: 'Karthik', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
        grossAmount: 399, discountAmount: 0, costTotal: 250, netAmount: 399, paidAmount: 399, pendingAmount: 0,
        paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: 0, upiAmount: 324, cardAmount: 0, creditAmount: 75 },
        status: 'Completed', saleType: 'Retail'
      }
    ];

    const totals = bills.reduce(
      (acc, b) => {
        const a = getBillOriginalPaymentAttribution(b);
        acc.cash += a.cash;
        acc.upi += a.upi;
        acc.card += a.card;
        acc.credit += a.creditOriginated;
        return acc;
      },
      { cash: 0, upi: 0, card: 0, credit: 0 }
    );

    expect(totals.cash).toBe(15775);
    expect(totals.upi).toBe(41574);
    expect(totals.card).toBe(3300);
    expect(totals.credit).toBe(22575);
    expect(totals.cash + totals.upi + totals.card + totals.credit).toBe(83224);

    const collections = summarizeUdharCollections(
      [
        { id: 'cp1', date: '2026-12-16', time: '10:00 AM', customerCode: 'C1', customerName: 'Ravi', customerPhone: '', billNo: 'SH1-4', amount: 8500, method: 'UPI', balanceAfter: 0, note: '' },
        { id: 'cp2', date: '2026-12-17', time: '11:00 AM', customerCode: 'C2', customerName: 'Meena', customerPhone: '', billNo: 'SH1-5', amount: 14000, method: 'CASH', balanceAfter: 0, note: '' },
        { id: 'cp3', date: '2026-12-18', time: '12:00 PM', customerCode: 'C3', customerName: 'Karthik', customerPhone: '', billNo: 'SH1-6', amount: 75, method: 'CASH', balanceAfter: 0, note: '' }
      ],
      bills,
      '2026-12-01',
      '2026-12-31',
      'shop-1'
    );
    expect(collections.total).toBe(22575);
    expect(collections.cash).toBe(14075);
    expect(collections.upi).toBe(8500);
  });

  it('REP-02: isolates prior-day paidIn/paidOut, carries confirmed opening balance, and scopes branches safely', () => {
    const mockStore = {
      shops: [{ id: 'shop-1', code: 'SH1', name: 'Main' }, { id: 'shop-2', code: 'SH2', name: 'Branch 2' }],
      products: [],
      customers: [],
      bills: [
        {
          id: 'b-today', billNo: 'SH1-T1', shopId: 'shop-1', shopName: 'Main', date: '2026-12-20', time: '10:00 AM',
          customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
          grossAmount: 200, discountAmount: 0, costTotal: 150, netAmount: 200, paidAmount: 200, pendingAmount: 0,
          paymentMode: 'CASH', status: 'Completed', saleType: 'Retail'
        }
      ],
      vendors: [],
      purchases: [],
      expenses: [],
      allocations: [],
      shopTransfers: [],
      salesReturns: [],
      customerPayments: [
        { id: 'cp-t1', date: '2026-12-20', time: '11:00 AM', customerCode: 'C1', customerName: 'Ravi', billNo: 'SH1-T1', amount: 150, method: 'CASH', balanceAfter: 0, note: '' }
      ],
      categories: [],
      taxSlabs: [],
      company: { name: 'Test', address: '', phone: '', gstin: '' },
      denominationLogs: [
        // Yesterday's unscoped tally with +500 / -850 and closing 14150
        { id: 'denom-yest', date: '2026-12-19', cashier: 'SHOP1', notesTotal: 14500, paidIn: 500, paidOut: 850, closingNet: 14150, note: 'Prev' }
      ]
    } as unknown as AdminStoreData;

    const allScope = computeDayEndCashReconciliation(mockStore, '2026-12-20', 'all');
    expect(allScope.openingBalanceStatus).toBe('confirmed');
    expect(allScope.openingBalance).toBe(14150);
    expect(allScope.todayPaidIn).toBe(0);
    expect(allScope.todayPaidOut).toBe(0);
    expect(allScope.expectedNetCash).toBe(14500); // 14150 + 200 + 150

    // Branch 2 has no activity and must NOT inherit unscoped legacy tally or Shop 1 cash
    const sh2Scope = computeDayEndCashReconciliation(mockStore, '2026-12-20', 'shop-2');
    expect(sh2Scope.openingBalanceStatus).toBe('missing');
    expect(sh2Scope.openingBalance).toBe(0);
    expect(sh2Scope.expectedNetCash).toBe(0);
    expect(sh2Scope.unscopedLegacyCount).toBe(1);
  });

  it('FIN-01: preserves sub-₹1 totals at 2 decimals and rounds >= ₹1 to nearest rupee', () => {
    expect(computeInvoiceNetRoundOff(0.25)).toEqual({ netAmount: 0.25, roundOff: 0 });
    expect(computeInvoiceNetRoundOff(22.59)).toEqual({ netAmount: 23, roundOff: 0.41 });
  });

  it('POS-04: rejects zero, negative, and NaN quantities without coercing to 1', () => {
    expect(validatePosSellingAndBaseQty(0, 'Nos', 'Nos', 1).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(-1, 'Nos', 'Nos', 1).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(-0.5, 'Kg', 'Kg', 1).ok).toBe(false);
    expect(validatePosSellingAndBaseQty(Number.NaN, 'Nos', 'Nos', 1).ok).toBe(false);
  });

  it('POS-05: formats unit-aware POS cart quantity summaries without mislabeling as Nos', () => {
    expect(summarizePosCartQuantities([{ quantity: 0.25, unit: 'Kg', baseUnit: 'Kg' }]).text).toBe('0.25 Kg');
    expect(summarizePosCartQuantities([{ quantity: 250, unit: 'g', baseUnit: 'Kg' }]).text).toBe('0.25 Kg');
    expect(summarizePosCartQuantities([{ quantity: 1000, unit: 'g', baseUnit: 'Kg' }]).text).toBe('1 Kg');
    expect(summarizePosCartQuantities([{ quantity: 1, unit: 'Box', baseUnit: 'Box' }]).text).toBe('1 Box');
    // 3 Boxes of 20 Nos + 2 Nos -> 62 Nos
    expect(
      summarizePosCartQuantities([
        { quantity: 3, unit: 'Box', baseQtyDeducted: 60, baseUnit: 'Nos' },
        { quantity: 2, unit: 'Nos', baseQtyDeducted: 2, baseUnit: 'Nos' }
      ]).text
    ).toBe('62 Nos');
    // Incompatible dimensions kept separate with line count
    expect(
      summarizePosCartQuantities([
        { quantity: 250, unit: 'g', baseQtyDeducted: 0.25, baseUnit: 'Kg' },
        { quantity: 2, unit: 'Nos', baseQtyDeducted: 2, baseUnit: 'Nos' }
      ]).text
    ).toBe('2 Lines · 0.25 Kg + 2 Nos');
  });

  it('ORDERS: tracks edited order approval and re-flags if the same order is edited again', () => {
    const baseBill = {
      id: 'b-edit', billNo: 'SH1-E1', shopId: 'shop-1', shopName: 'Main', date: '2026-12-20', time: '10:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'SHOP1', itemsCount: 1, totalQty: 1, categorySummary: 'Mix',
      grossAmount: 100, discountAmount: 0, costTotal: 80, netAmount: 100, paidAmount: 100, pendingAmount: 0,
      paymentMode: 'CASH', status: 'Completed', saleType: 'Retail'
    } as AdminBill;

    expect(isBillEditPendingReview(baseBill)).toBe(false);
    const editedOnce: AdminBill = { ...baseBill, isEdited: true, editCount: 1 };
    expect(isBillEditPendingReview(editedOnce)).toBe(true);

    const approvedOnce: AdminBill = { ...editedOnce, approvedEditCount: 1, editApprovedAt: '2026-12-20T11:00:00Z' };
    expect(isBillEditPendingReview(approvedOnce)).toBe(false);

    const editedAgain: AdminBill = { ...approvedOnce, editCount: 2 };
    expect(isBillEditPendingReview(editedAgain)).toBe(true);
  });
});
