import { describe, expect, it } from 'vitest';
import { AdminBill, AdminStoreData, getBillPaymentTotals, hydrateAdminStoreDefaults } from '../shopStore';

describe('Bill Payment Split Math', () => {
  const baseBill: AdminBill = {
    id: 'b-test',
    billNo: 'SH1-261209-SI1',
    shopId: 'shop-1',
    shopName: 'Barakah Main Store',
    date: '2026-12-09',
    time: '10:30 AM',
    customerCode: 'F1',
    customerName: 'CASH',
    cashier: 'SHOP1',
    itemsCount: 1,
    totalQty: 2,
    categorySummary: 'Groceries',
    grossAmount: 500,
    discountAmount: 0,
    costTotal: 380,
    netAmount: 500,
    paidAmount: 500,
    pendingAmount: 0,
    paymentMode: 'CASH',
    status: 'Completed',
    saleType: 'Retail',
    items: []
  };

  it('allocates single-tender CASH, UPI, and CREDIT payments accurately', () => {
    expect(getBillPaymentTotals({ ...baseBill, paymentMode: 'CASH', paidAmount: 500 })).toEqual({
      cash: 500,
      upi: 0,
      card: 0,
      credit: 0
    });

    expect(getBillPaymentTotals({ ...baseBill, paymentMode: 'UPI', paidAmount: 500 })).toEqual({
      cash: 0,
      upi: 500,
      card: 0,
      credit: 0
    });

    expect(
      getBillPaymentTotals({ ...baseBill, paymentMode: 'CREDIT', paidAmount: 100, pendingAmount: 400 })
    ).toEqual({
      cash: 0,
      upi: 0,
      card: 0,
      credit: 400
    });
  });

  it('extracts multi-tender SPLIT breakdown cleanly', () => {
    expect(
      getBillPaymentTotals({
        ...baseBill,
        paymentMode: 'SPLIT',
        paidAmount: 350,
        pendingAmount: 150,
        paymentBreakdown: {
          cashAmount: 200,
          upiAmount: 100,
          cardAmount: 50,
          creditAmount: 150
        }
      })
    ).toEqual({
      cash: 200,
      upi: 100,
      card: 50,
      credit: 150
    });
  });
});

describe('AdminStore Hydration & Phase 2 Defaults', () => {
  it('hydrates missing arrays, default schemes, and loyalty earn rate safely', () => {
    const partial = {
      shops: [{ id: 'shop-1', code: 'SH1', name: 'Main', location: 'City', phone: '999', gstin: '', cashierUsername: 'SHOP1', status: 'Active', createdAt: '2026-12-09' }],
      products: [],
      customers: [],
      bills: [],
      vendors: [],
      purchases: [],
      expenses: [],
      allocations: [],
      ownerWhatsapp: '9840048123'
    } as unknown as AdminStoreData;

    const hydrated = hydrateAdminStoreDefaults(partial);
    expect(Array.isArray(hydrated.schemes)).toBe(true);
    expect((hydrated.schemes || []).length).toBeGreaterThanOrEqual(2);
    expect(hydrated.loyaltyEarnPer100).toBe(1);
    expect(Array.isArray(hydrated.ewmBins)).toBe(true);
  });
});
