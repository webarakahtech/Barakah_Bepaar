import { describe, expect, it, beforeEach } from 'vitest';
import {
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
  settleShopTransferCredit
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
});
