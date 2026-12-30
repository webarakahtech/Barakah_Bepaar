import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, beforeEach } from 'vitest';
import { ThermalReceiptModal } from '../../components/ThermalReceiptModal';
import {
  bumpLocalStoreEpoch,
  canAcceptServerSnapshot,
  getLocalStoreEpoch
} from '../offlineSync';
import {
  buildNextCustomerCode,
  computeCreditAllocationBreakdown,
  computeGPayCashSplitBreakdown,
  filterAndRankPosProducts,
  findCustomerByPhone,
  findDirectPosProductMatch,
  formatReceiptLineDescription,
  getPosInfoFooterPlaceholder,
  mergeOrAppendCartItem,
  normalizePhoneDigits
} from '../posBillingHelpers';
import {
  AdminProduct,
  ShopProfile,
  dispatchShopTransferTicket,
  loadAdminStore,
  receiveShopTransferTicket,
  saveAdminStore,
  settleShopTransferCredit,
  upsertCustomerInStore
} from '../shopStore';
import { CartItem, Product } from '../../types';

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'p-1',
    baseProductId: 'p-1',
    code: '101',
    name: 'ARASAN SOAP / அரசன் சோப்',
    tamilName: 'அரசன் சோப்',
    unit: 'Nos',
    masterUnit: 'Nos',
    boxSize: 1,
    isDecimal: false,
    isWeighingMachine: false,
    mrp: 50,
    rate: 45,
    wholesaleRate: 42,
    branchRate: 44,
    currentStock: 100,
    masterStock: 100,
    barcode: '8901112223334',
    taxSlabId: 'TAX-5',
    ...overrides
  };
}

function makeAdminProduct(overrides: Partial<AdminProduct> = {}): AdminProduct {
  return {
    id: 'p-1',
    code: '101',
    name: 'ARASAN SOAP / அரசன் சோப்',
    tamilName: 'அரசன் சோப்',
    category: 'Soaps',
    unit: 'Nos',
    boxSize: 1,
    purchasePrice: 30,
    mrp: 50,
    rate: 45,
    wholesaleRate: 42,
    branchRate: 44,
    extraRates: [],
    currentStock: 100,
    lowStockThreshold: 10,
    centralStock: 0,
    shopStocks: { 'shop-1': 100 },
    barcode: '8901112223334',
    taxSlabId: 'TAX-5',
    lastSoldDaysAgo: 0,
    ...overrides
  };
}

describe('CR-02 Client Billing Customizations', () => {
  beforeEach(() => {
    if (typeof localStorage === 'undefined') {
      const mem = new Map<string, string>();
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
          getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
          setItem: (k: string, v: string) => { mem.set(k, String(v)); },
          removeItem: (k: string) => { mem.delete(k); },
          clear: () => { mem.clear(); }
        }
      });
    } else {
      localStorage.clear();
    }
  });

  describe('CR-02-02: Barcode Lookup Gating (BCODE toggle)', () => {
    const prod = makeProduct({ id: 'p-bc', code: '101', name: 'Manjal Powder', barcode: '8909998887771' });

    it('matches manual product code cleanly when includeBarcode is false', () => {
      const hit = findDirectPosProductMatch([prod], '101', '', { includeBarcode: false });
      expect(hit?.id).toBe('p-bc');
      const ranked = filterAndRankPosProducts([prod], '101', { includeBarcode: false });
      expect(ranked.map(p => p.id)).toEqual(['p-bc']);
    });

    it('ignores barcode-only matches when includeBarcode is false and enables them when true', () => {
      const disabledDirect = findDirectPosProductMatch([prod], '8909998887771', '', { includeBarcode: false });
      expect(disabledDirect).toBeUndefined();
      const disabledRanked = filterAndRankPosProducts([prod], '8909998887771', { includeBarcode: false });
      expect(disabledRanked).toHaveLength(0);

      const enabledDirect = findDirectPosProductMatch([prod], '8909998887771', '', { includeBarcode: true });
      expect(enabledDirect?.id).toBe('p-bc');
      const enabledRanked = filterAndRankPosProducts([prod], '8909998887771', { includeBarcode: true });
      expect(enabledRanked.map(p => p.id)).toEqual(['p-bc']);
    });

    it('gates the Information footer placeholder so it never invites barcode scanning when BCODE is disabled', () => {
      const disabledEn = getPosInfoFooterPlaceholder(false, true);
      const disabledTa = getPosInfoFooterPlaceholder(false, false);
      expect(disabledEn.toLowerCase()).not.toContain('barcode');
      expect(disabledEn.toLowerCase()).toContain('item code');
      expect(disabledTa).not.toContain('பார்கோடு');

      const enabledEn = getPosInfoFooterPlaceholder(true, true);
      const enabledTa = getPosInfoFooterPlaceholder(true, false);
      expect(enabledEn.toLowerCase()).toContain('barcode');
      expect(enabledTa).toContain('பார்கோடு');
    });
  });

  describe('CR-02-03: Saved Receipt Description Formatting', () => {
    it('prints saved bilingual product description verbatim without translation or duplication', () => {
      const item = {
        serialNo: 1,
        product: makeProduct({ name: 'ARASAN SOAP / அரசன் சோப்', tamilName: 'அரசன் சோப்' }),
        savedDescription: 'ARASAN SOAP / அரசன் சோப்',
        quantity: 2,
        unit: 'Nos',
        factorToBase: 1,
        baseQtyDeducted: 2,
        mrp: 50,
        rate: 45,
        taxSlabId: 'TAX-5',
        taxPercent: 5,
        taxAmount: 4.29,
        cessAmount: 0,
        lineValue: 90
      };
      expect(formatReceiptLineDescription(item)).toBe('ARASAN SOAP / அரசன் சோப்');
    });

    it('falls back to item.product.name verbatim even when product lacks savedDescription', () => {
      const item = {
        serialNo: 1,
        product: makeProduct({ name: 'TURMERIC POWDER (மஞ்சள்)', tamilName: 'மஞ்சள்' }),
        quantity: 1,
        rate: 60,
        mrp: 70,
        taxPercent: 5,
        taxAmount: 2.86,
        cessAmount: 0,
        lineValue: 60
      } as CartItem;
      expect(formatReceiptLineDescription(item)).toBe('TURMERIC POWDER (மஞ்சள்)');
    });
  });

  describe('CR-02-09: Identical Product Merging vs Non-Identical Line Separation', () => {
    const adminProds = [makeAdminProduct({ id: 'p-1', purchasePrice: 30, taxSlabId: 'TAX-5' })];
    const prod = makeProduct({ id: 'p-1' });
    const baseSlabs = [{ id: 'TAX-5', name: 'GST 5%', cgst: 2.5, sgst: 2.5, cess: 0, totalRate: 5, taxClassification: 'TAXABLE' as const }];

    const makeCand = (overrides: Partial<CartItem> = {}): CartItem => ({
      serialNo: 1,
      product: prod,
      quantity: 1,
      unit: 'Nos',
      factorToBase: 1,
      baseQtyDeducted: 1,
      mrp: 50,
      rate: 45,
      taxSlabId: 'TAX-5',
      taxClassification: 'TAXABLE',
      taxPercent: 5,
      cgstRate: 2.5,
      sgstRate: 2.5,
      cessRate: 0,
      taxAmount: 2.14,
      cgstAmount: 1.07,
      sgstAmount: 1.07,
      cessAmount: 0,
      additionalCess: 0,
      lineValue: 45,
      ...overrides
    });

    it('merges identical product + variant + unit + rate + cost + tax attributes into one combined line', () => {
      const r1 = mergeOrAppendCartItem({
        cartItems: [],
        candidate: makeCand({ quantity: 2, baseQtyDeducted: 2, lineValue: 90 }),
        isGstEnabled: true,
        taxSlabs: baseSlabs,
        schemes: [],
        adminProducts: adminProds
      });
      expect(r1.merged).toBe(false);
      expect(r1.cartItems).toHaveLength(1);

      const r2 = mergeOrAppendCartItem({
        cartItems: r1.cartItems,
        candidate: makeCand({ quantity: 3, baseQtyDeducted: 3, lineValue: 135 }),
        isGstEnabled: true,
        taxSlabs: baseSlabs,
        schemes: [],
        adminProducts: adminProds
      });
      expect(r2.merged).toBe(true);
      expect(r2.cartItems).toHaveLength(1);
      expect(r2.cartItems[0].quantity).toBe(5);
      expect(r2.cartItems[0].baseQtyDeducted).toBe(5);
      expect(r2.cartItems[0].lineValue).toBe(225);
      expect(r2.cartItems[0].serialNo).toBe(1);
    });

    it('does NOT merge lines with different selling rates, different units, or differing promo flags', () => {
      const r1 = mergeOrAppendCartItem({
        cartItems: [],
        candidate: makeCand(),
        isGstEnabled: true,
        taxSlabs: baseSlabs,
        schemes: [],
        adminProducts: adminProds
      });
      const rDiffRate = mergeOrAppendCartItem({
        cartItems: r1.cartItems,
        candidate: makeCand({ rate: 42, lineValue: 42 }),
        isGstEnabled: true,
        taxSlabs: baseSlabs,
        schemes: [],
        adminProducts: adminProds
      });
      expect(rDiffRate.merged).toBe(false);
      expect(rDiffRate.cartItems).toHaveLength(2);

      const rDiffUnit = mergeOrAppendCartItem({
        cartItems: r1.cartItems,
        candidate: makeCand({ unit: 'Box', factorToBase: 20, baseQtyDeducted: 20, mrp: 1000 }),
        isGstEnabled: true,
        taxSlabs: baseSlabs,
        schemes: [],
        adminProducts: adminProds
      });
      expect(rDiffUnit.merged).toBe(false);
      expect(rDiffUnit.cartItems).toHaveLength(2);

      const rDiffPromo = mergeOrAppendCartItem({
        cartItems: r1.cartItems,
        candidate: makeCand({ promoNote: 'FESTIVAL OFFER' }),
        isGstEnabled: true,
        taxSlabs: baseSlabs,
        schemes: [],
        adminProducts: adminProds
      });
      expect(rDiffPromo.merged).toBe(false);
      expect(rDiffPromo.cartItems).toHaveLength(2);
    });
  });

  describe('CR-02-05 & CR-02-06: Integer-Paisa Credit & GPay/Cash Split Math & Phone Lookup', () => {
    it('computes partial and full credit allocations accurately in paise', () => {
      const full = computeCreditAllocationBreakdown(500, '500');
      expect(full.valid).toBe(true);
      expect(full.creditAmount).toBe(500);
      expect(full.payableNowAmount).toBe(0);
      expect(full.isFullCredit).toBe(true);

      const partial = computeCreditAllocationBreakdown(500, '200.25');
      expect(partial.valid).toBe(true);
      expect(partial.creditAmount).toBe(200.25);
      expect(partial.payableNowAmount).toBe(299.75);
      expect(partial.isFullCredit).toBe(false);

      const over = computeCreditAllocationBreakdown(500, '500.01');
      expect(over.valid).toBe(false);
    });

    it('validates GPay + Cash split totals against bill total exactly', () => {
      const exactGpay = computeGPayCashSplitBreakdown(120, '120', '0');
      expect(exactGpay.valid).toBe(true);
      expect(exactGpay.mode).toBe('UPI');

      const splitOk = computeGPayCashSplitBreakdown(120, '70.50', '49.50');
      expect(splitOk.valid).toBe(true);
      expect(splitOk.mode).toBe('SPLIT');

      const mismatch = computeGPayCashSplitBreakdown(120, '70', '40');
      expect(mismatch.valid).toBe(false);
    });

    it('normalizes formatted and country-prefixed phone numbers during customer lookup', () => {
      const custs = [
        { code: 'F1', name: 'Cash', phone1: '', balance: 0, points: 0 },
        { code: 'C001', name: 'Senthil Stores', phone1: '9876543210', balance: 120, points: 10 }
      ];
      expect(normalizePhoneDigits('+91 98765-43210')).toBe('9876543210');
      expect(findCustomerByPhone(custs, '+91 98765-43210')?.code).toBe('C001');
      expect(findCustomerByPhone(custs, '9111122222')).toBeUndefined();
    });
  });

  describe('CR-02-08: Own-Branch Stock Transfer Dispatch -> Receive & Paid/Balance Settlement Isolation', () => {
    it('supports unit conversion, Paid vs Balance settlement, double-receive prevention, and isolates POS sales/cash/Udhaar', () => {
      const store = loadAdminStore();
      const shops: ShopProfile[] = [
        { id: 'shop-1', code: 'SH1', name: 'Main Store', location: 'Chennai', phone: '', gstin: '', cashierUsername: 'SHOP1', status: 'Active', createdAt: '2026-12-01' },
        { id: 'shop-2', code: 'SH2', name: 'Branch Two', location: 'Madurai', phone: '', gstin: '', cashierUsername: 'SHOP2', status: 'Active', createdAt: '2026-12-01' }
      ];
      const sh1Id = 'shop-1';
      const sh2Id = 'shop-2';
      const seedProd: AdminProduct = {
        ...makeAdminProduct({
          id: 'p-tr-box',
          code: '701',
          name: 'Ghee Box / நெய்',
          unit: 'Nos',
          boxSize: 20,
          purchasePrice: 50,
          branchRate: 55,
          rate: 60,
          centralStock: 0,
          shopStocks: { [sh1Id]: 100, [sh2Id]: 10 },
          currentStock: 110,
          variants: [
            { id: 'v-box-20', code: '701-B', label: 'Box (20)', unit: 'Box', factorToBase: 20, mrp: 1250, rate: 1200, branchRate: 1100, wholesaleRate: 1050 }
          ]
        })
      };
      saveAdminStore({
        ...store,
        shops,
        products: [seedProd, ...store.products.filter(p => p.id !== 'p-tr-box')],
        shopTransfers: []
      });

      const initialBillsLen = loadAdminStore().bills.length;
      const initialCustBal = loadAdminStore().customers.reduce((s, c) => s + c.balance, 0);

      // Reject fractional discrete Box transfer
      const badDisp = dispatchShopTransferTicket({
        fromShopId: sh1Id,
        toShopId: sh2Id,
        items: [{ productId: 'p-tr-box', variantId: 'v-box-20', selectedUnit: 'Box', qty: 0.5, factorToBase: 20, unitRate: 1100 }],
        settlementStatus: 'Balance'
      });
      expect(badDisp.ok).toBe(false);

      // Dispatch 2 Boxes (40 Nos) marked Balance
      const dispBal = dispatchShopTransferTicket({
        fromShopId: sh1Id,
        toShopId: sh2Id,
        items: [{ productId: 'p-tr-box', variantId: 'v-box-20', selectedUnit: 'Box', qty: 2, factorToBase: 20, unitRate: 1100 }],
        settlementStatus: 'Balance',
        reason: 'Own branch replenishment'
      });
      expect(dispBal.ok).toBe(true);
      if (!dispBal.ok) return;

      expect(dispBal.transfer.status).toBe('Dispatched');
      expect(dispBal.transfer.qty).toBe(40);
      expect(dispBal.transfer.totalValue).toBe(2200);
      expect(dispBal.transfer.paidAmount).toBe(0);
      expect(dispBal.transfer.creditStatus).toBe('Credit (Due)');
      expect(dispBal.transfer.items?.[0].displayQty).toBe(2);
      expect(dispBal.transfer.items?.[0].displayUnit).toBe('Box');

      // Source deducted immediately (100 -> 60), destination stays 10 until received
      const midProd = loadAdminStore().products.find(p => p.id === 'p-tr-box');
      expect(midProd?.shopStocks[sh1Id]).toBe(60);
      expect(midProd?.shopStocks[sh2Id]).toBe(10);

      // Confirm receive at destination -> destination adds 40 (10 -> 50)
      const recv = receiveShopTransferTicket({ transferId: dispBal.transfer.id, receivedBy: 'QASHOP2' });
      expect(recv.ok).toBe(true);
      if (!recv.ok) return;
      expect(recv.transfer.status).toBe('Received');
      const postProd = loadAdminStore().products.find(p => p.id === 'p-tr-box');
      expect(postProd?.shopStocks[sh2Id]).toBe(50);

      // Second receive attempt must be blocked (no phantom stock)
      const dupRecv = receiveShopTransferTicket({ transferId: dispBal.transfer.id, receivedBy: 'QASHOP2' });
      expect(dupRecv.ok).toBe(false);
      expect(loadAdminStore().products.find(p => p.id === 'p-tr-box')?.shopStocks[sh2Id]).toBe(50);

      // Settle balance -> Paid / Settled without touching sales bills or customer Udhaar
      const settled = settleShopTransferCredit({ transferId: dispBal.transfer.id, amount: 2200, mode: 'BANK' });
      expect(settled.ok).toBe(true);
      if (settled.ok) {
        expect(settled.transfer.creditStatus).toBe('Settled');
        expect(settled.transfer.paidAmount).toBe(2200);
      }

      // Paid dispatch ticket directly sets Settled status
      const dispPaid = dispatchShopTransferTicket({
        fromShopId: sh1Id,
        toShopId: sh2Id,
        items: [{ productId: 'p-tr-box', variantId: 'v-box-20', selectedUnit: 'Box', qty: 1, factorToBase: 20, unitRate: 1100 }],
        settlementStatus: 'Paid',
        settlementMode: 'UPI'
      });
      expect(dispPaid.ok).toBe(true);
      if (dispPaid.ok) {
        expect(dispPaid.transfer.creditStatus).toBe('Settled');
        expect(dispPaid.transfer.paidAmount).toBe(1100);
        expect(dispPaid.transfer.settlementMode).toBe('UPI');
      }

      expect(loadAdminStore().bills.length).toBe(initialBillsLen);
      expect(loadAdminStore().customers.reduce((s, c) => s + c.balance, 0)).toBe(initialCustBal);
    });
  });

  describe('CR-02 Edge Cases: Customer Creation, Payment Splits, Receipt Rendering & Sync Epoch Guard', () => {
    it('handles boundary credit and GPay/Cash split edge cases (zero, sub-rupee, 1-paisa mismatch, negative)', () => {
      const zeroCredit = computeCreditAllocationBreakdown(500, '0');
      expect(zeroCredit.valid).toBe(false);
      expect(zeroCredit.error).toContain('greater than');

      const overCredit = computeCreditAllocationBreakdown(500, '500.01');
      expect(overCredit.valid).toBe(false);
      expect(overCredit.error).toContain('cannot exceed');

      const subRupeeCredit = computeCreditAllocationBreakdown(0.5, '0.25');
      expect(subRupeeCredit.valid).toBe(true);
      expect(subRupeeCredit.creditAmount).toBe(0.25);
      expect(subRupeeCredit.payableNowAmount).toBe(0.25);

      expect(computeCreditAllocationBreakdown(100, '-5').valid).toBe(false);
      expect(computeCreditAllocationBreakdown(100, 'abc').valid).toBe(false);

      const subRupeeSplit = computeGPayCashSplitBreakdown(0.75, '0.50', '0.25');
      expect(subRupeeSplit.valid).toBe(true);
      expect(subRupeeSplit.mode).toBe('SPLIT');

      const cashOnlySplit = computeGPayCashSplitBreakdown(185, '0', '185');
      expect(cashOnlySplit.valid).toBe(true);
      expect(cashOnlySplit.mode).toBe('CASH');

      expect(computeGPayCashSplitBreakdown(185, '100', '85.01').valid).toBe(false);
      expect(computeGPayCashSplitBreakdown(185, '-10', '195').valid).toBe(false);
    });

    it('generates collision-safe customer codes and ignores F1 or <7 digit phone matches', () => {
      const custs = [
        { code: 'F1', name: 'Cash', phone1: '9999999999', balance: 0, points: 0 },
        { code: 'C5667_3', name: 'Existing 1', phone1: '9840155666', phone2: '+91 98409-33445', balance: 0, points: 0 },
        { code: 'CUST004', name: 'Existing 2', phone1: '9840011223', balance: 0, points: 0 }
      ];
      expect(findCustomerByPhone(custs, '9999999999')).toBeUndefined();
      expect(findCustomerByPhone(custs, '123456')).toBeUndefined();
      expect(findCustomerByPhone(custs, '9840933445')?.code).toBe('C5667_3');

      const nextTailCode = buildNextCustomerCode(custs, '+91 98401-55667');
      expect(nextTailCode).toBe('C5667_4');
      const fallbackCode = buildNextCustomerCode(custs, '');
      expect(fallbackCode).toBe('CUST005');
    });

    it('renders Credit, Split, Estimate, and Revised receipts accurately without duplicating Tamil text', () => {
      saveAdminStore(loadAdminStore());
      const creditInvoice: any = {
        id: 'inv-cr-1',
        invoiceNo: 'SH1-CR-1',
        date: '30/12/2026',
        time: '10:15 AM',
        customer: { code: 'C1122_1', name: 'Selvam Traders', phone1: '9840911122', balance: 0, points: 0 },
        rateType: '1 RRate',
        items: [
          {
            serialNo: 1,
            product: makeProduct({ hsnCode: '3401', name: 'ARASAN SOAP / அரசன் சோப்', tamilName: 'அரசன் சோப்' }),
            savedDescription: 'ARASAN SOAP / அரசன் சோப்',
            quantity: 2,
            unit: 'Nos',
            factorToBase: 1,
            baseQtyDeducted: 2,
            mrp: 50,
            rate: 45,
            taxSlabId: 'TAX-5',
            taxClassification: 'TAXABLE',
            taxPercent: 5,
            cgstRate: 2.5,
            sgstRate: 2.5,
            cessRate: 0,
            taxAmount: 4.29,
            cgstAmount: 2.15,
            sgstAmount: 2.14,
            cessAmount: 0,
            additionalCess: 0,
            lineValue: 90
          }
        ],
        itemsCount: 1,
        grossAmount: 90,
        pointsRedeemed: 0,
        taxAmount: 4.29,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: 0,
        deliveryCharge: 0,
        miscAmount: 0,
        isGstBill: true,
        isEdited: true,
        roundOff: 0,
        netAmount: 90,
        payment: { mode: 'CREDIT', amount: 90, paidAmount: 0, changeAmount: 0 },
        isEstimate: false
      };

      const creditHtml = renderToStaticMarkup(
        React.createElement(ThermalReceiptModal, { isOpen: true, onClose: () => {}, invoice: creditInvoice, isEnglish: true })
      );
      expect(creditHtml).toContain('Selvam Traders (9840911122)');
      expect(creditHtml).toContain('HSN:3401');
      expect(creditHtml).toContain('Paid Amt: 0.00');
      expect(creditHtml).toContain('Mode: CREDIT');
      expect(creditHtml).toContain('[REVISED BILL]');
      expect(creditHtml.match(/அரசன் சோப்/g)?.length).toBe(1);

      const estHtml = renderToStaticMarkup(
        React.createElement(ThermalReceiptModal, {
          isOpen: true,
          onClose: () => {},
          invoice: {
            ...creditInvoice,
            isEstimate: true,
            isEdited: false,
            payment: {
              mode: 'SPLIT',
              amount: 90,
              paidAmount: 90,
              changeAmount: 0,
              upiSlot: 'UPI_1',
              upiLabel: 'Main GPay',
              split: { cashAmount: 40, upiAmount: 50, cardAmount: 0, creditAmount: 0 }
            }
          },
          isEnglish: true
        })
      );
      expect(estHtml).toContain('Estimate Slip');
      expect(estHtml).toContain('Non Taxable Sales : 90.00');
      expect(estHtml).toContain('Cash ₹40.00 + UPI ₹50.00');
    });

    it('protects in-flight server catalog overwrites via localStoreEpoch & supports skipApiSync customer save', () => {
      const beforeEpoch = getLocalStoreEpoch();
      const updated = upsertCustomerInStore(
        { code: 'CSYNC1', name: 'Epoch Test Cust', phone1: '9840988776', balance: 0, points: 0 },
        { skipApiSync: true }
      );
      const afterEpoch = getLocalStoreEpoch();
      expect(afterEpoch).toBeGreaterThan(beforeEpoch);
      expect(updated.customers.some(c => c.code === 'CSYNC1')).toBe(true);
      expect(
        canAcceptServerSnapshot({
          currentRevision: null,
          incomingRevision: undefined,
          requestEpoch: beforeEpoch,
          currentEpoch: afterEpoch,
          hasPendingLocalMutations: false
        })
      ).toBe(false);

      const syncSavedEpoch = getLocalStoreEpoch();
      saveAdminStore(updated, { fromServerSync: true });
      expect(getLocalStoreEpoch()).toBe(syncSavedEpoch);
      expect(
        canAcceptServerSnapshot({
          currentRevision: 5,
          incomingRevision: 5,
          requestEpoch: syncSavedEpoch,
          currentEpoch: getLocalStoreEpoch(),
          hasPendingLocalMutations: false
        })
      ).toBe(true);
    });
  });
});
