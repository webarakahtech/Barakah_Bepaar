import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import type { AdminProduct, AdminStoreData, AdminVendor, ShopProfile } from '../shopStore';
import {
  applyPurchaseReceivingToStore,
  applyUnifiedTransferToStore,
  canEditPurchaseIntent,
  clearPurchaseIntent,
  computePurchaseReceivingPreview,
  computeUnifiedTransferPlan,
  createFreshPurchaseIntent,
  listLegacyUnownedPurchaseIntents,
  loadPurchaseIntent,
  preparePurchaseIntentForEdit,
  savePurchaseIntent,
  savePurchaseIntentLocked,
  startSeparatePurchaseFromQueuedIntent
} from '../cr01Workflow';
import { computeFinancialStatements, getAllJournalEntries } from '../erpEngine';
import {
  acknowledgeQueuedDeltaOp,
  dismissOutcomeUnknownDeltaOp,
  enqueueAdminDeltaOp,
  getOutcomeUnknownDeltaOps,
  hasTrackedPendingDeltaOp,
  readOutboxSafe,
  reconcileOrRetryDeltaOp,
  supersedeQueuedDeltaOp,
  updateQueuedDeltaOpStatus,
  verifyDeltaOpReceipt
} from '../offlineSync';
import { setApiSessionIdentity, setApiToken } from '../apiClient';
import { buildStockReportData, buildStockReportWorkbook } from '../stockReport';

function buildFixtureStore(): AdminStoreData {
  const shops: ShopProfile[] = [
    { id: 'shop-1', code: 'SH1', name: 'Main Store', location: 'Chennai', phone: '', gstin: '', cashierUsername: 'SHOP1', status: 'Active', createdAt: '2026-12-01' },
    { id: 'shop-2', code: 'SH2', name: 'Branch Two', location: 'Madurai', phone: '', gstin: '', cashierUsername: 'SHOP2', status: 'Active', createdAt: '2026-12-01' },
    { id: 'shop-3', code: 'SH3', name: 'Inactive Branch', location: 'Trichy', phone: '', gstin: '', cashierUsername: 'SHOP3', status: 'Inactive', createdAt: '2026-12-01' }
  ];
  const vendors: AdminVendor[] = [
    { id: 'ven-1', code: 'SUP-01', name: 'Ameer Spices Distributors', phone: '9876543210', category: 'Spices', totalPurchased: 0, totalPaid: 0, balanceDue: 0 },
    { id: 'ven-2', code: 'SUP-02', name: 'Lakshmi Agro Supply', phone: '9876500000', category: 'Spices', totalPurchased: 0, totalPaid: 0, balanceDue: 0 }
  ];
  const manjalZero: AdminProduct = {
    id: 'prod-manjal-cr01',
    code: '614',
    name: 'MANJAL',
    tamilName: 'மஞ்சள்',
    category: 'Spices',
    unit: 'Kg',
    boxSize: 1,
    purchasePrice: 0,
    mrp: 180,
    rate: 160,
    wholesaleRate: 150,
    branchRate: 155,
    extraRates: [],
    variants: [
      { id: 'v-250g', code: '614-S1', label: 'MANJAL 250g', unit: 'g', factorToBase: 0.25, mrp: 45, rate: 42, wholesaleRate: 40, branchRate: 41 },
      { id: 'v-1kg', code: '614-S2', label: 'MANJAL 1Kg', unit: 'Kg', factorToBase: 1, mrp: 180, rate: 160, wholesaleRate: 150, branchRate: 155 }
    ],
    currentStock: 0,
    lowStockThreshold: 10,
    centralStock: 0,
    shopStocks: {},
    barcode: '890100000614',
    taxSlabId: 'TAX-5',
    defaultVendorId: 'ven-1',
    defaultVendorName: 'Ameer Spices Distributors',
    lastSoldDaysAgo: 0
  };
  const soapBox: AdminProduct = {
    id: 'prod-soap-cr01',
    code: '615',
    name: 'ARASAN SOAP',
    tamilName: 'சோப்பு',
    category: 'Soaps',
    unit: 'Nos',
    boxSize: 20,
    purchasePrice: 12,
    mrp: 20,
    rate: 18,
    wholesaleRate: 16,
    branchRate: 17,
    extraRates: [],
    variants: [],
    currentStock: 0,
    lowStockThreshold: 10,
    centralStock: 100,
    shopStocks: {},
    barcode: '890100000615',
    taxSlabId: 'TAX-18',
    lastSoldDaysAgo: 0
  };
  return {
    shops,
    products: [manjalZero, soapBox],
    customers: [],
    bills: [],
    vendors,
    purchases: [],
    expenses: [],
    allocations: [],
    shopTransfers: [],
    salesReturns: [],
    customerPayments: [],
    vendorPayments: [],
    stockBatches: [],
    stockMovements: [],
    categories: [{ id: 'c1', code: 'C-01', name: 'Spices', tamilName: 'மசாலா', description: '' }],
    baseUnits: [
      { id: 'u-kg', code: 'U-01', name: 'Kg', description: 'Kilogram', semanticType: 'weight', canonicalCode: 'KG' },
      { id: 'u-g', code: 'U-02', name: 'g', description: 'Gram', semanticType: 'weight', canonicalCode: 'G' },
      { id: 'u-pcs', code: 'U-05', name: 'Nos', description: 'Pieces', semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true },
      { id: 'u-box', code: 'U-06', name: 'Box', description: 'Box', semanticType: 'pack', canonicalCode: 'BOX' }
    ],
    taxSlabs: [
      { id: 'TAX-5', name: 'GST 5%', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' },
      { id: 'TAX-18', name: 'GST 18%', cgst: 9, sgst: 9, cess: 0, taxClassification: 'TAXABLE' }
    ],
    company: { name: 'Barakah QA', address: '', phone: '', gstin: '', receiptFooter: '' },
    ownerWhatsapp: ''
  };
}

describe('CR-01 Shared Masters, Stock Receiving, Unified Transfers & Stock Report', () => {
  it('executes full Acceptance Fixtures A–G with exact stock conservation and zero GL double-counting', () => {
    let store = buildFixtureStore();
    const prod = () => store.products.find(p => p.id === 'prod-manjal-cr01')!;
    const v1 = () => store.vendors.find(v => v.id === 'ven-1')!;
    const v2 = () => store.vendors.find(v => v.id === 'ven-2')!;

    // Scenario A: Existing zero-stock product -> Receive 100 Kg into HQ (₹150/Kg, Paid ₹15,000)
    const prevA = computePurchaseReceivingPreview({
      product: prod(),
      vendor: v1(),
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'Central',
      qtyInput: '100',
      selectedUnit: 'Kg',
      costPerSelectedUnitInput: '150',
      paidAmountInput: '15000'
    });
    expect(prevA.ok).toBe(true);
    expect(prevA.totalAmount).toBe(15000);
    store = applyPurchaseReceivingToStore(store, {
      product: prod(),
      vendor: v1(),
      preview: prevA,
      invoiceNo: 'PINV-A1',
      date: '2026-12-24',
      lotNo: 'LOT-TUR-A',
      sourceScreen: 'Masters'
    }).nextStore;
    expect(prod().centralStock).toBe(100);
    expect(prod().currentStock).toBe(0);

    // Scenario B: Receive 30 Kg directly into SH1 from second vendor -> HQ remains 100, SH1 = 30, Total = 130
    const prevB = computePurchaseReceivingPreview({
      product: prod(),
      vendor: v2(),
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'shop-1',
      qtyInput: '30',
      selectedUnit: 'Kg',
      costPerSelectedUnitInput: '152',
      paidAmountInput: '4560'
    });
    expect(prevB.ok).toBe(true);
    store = applyPurchaseReceivingToStore(store, {
      product: prod(),
      vendor: v2(),
      preview: prevB,
      invoiceNo: 'PINV-B1',
      date: '2026-12-24',
      lotNo: 'LOT-TUR-B',
      sourceScreen: 'Masters'
    }).nextStore;
    expect(prod().centralStock).toBe(100);
    expect(prod().shopStocks['shop-1']).toBe(30);
    expect(prod().currentStock).toBe(30);

    // Scenario C: Transfer 50 Kg HQ -> SH1 (HQ = 50, SH1 = 80)
    const planC = computeUnifiedTransferPlan({
      product: prod(),
      shops: store.shops,
      baseUnits: store.baseUnits,
      batches: store.stockBatches,
      fromLocation: 'Central',
      toLocation: 'shop-1',
      qtyInput: '50',
      inputMode: 'BASE'
    });
    expect(planC.ok).toBe(true);
    expect(planC.totalBefore).toBe(130);
    expect(planC.totalAfter).toBe(130);
    store = applyUnifiedTransferToStore(store, { product: prod(), plan: planC, date: '2026-12-24' }).nextStore;
    expect(prod().centralStock).toBe(50);
    expect(prod().shopStocks['shop-1']).toBe(80);

    // Scenario D: Direct Transfer 20 Kg SH1 -> SH2 (HQ = 50, SH1 = 60, SH2 = 20)
    const planD = computeUnifiedTransferPlan({
      product: prod(),
      shops: store.shops,
      baseUnits: store.baseUnits,
      batches: store.stockBatches,
      fromLocation: 'shop-1',
      toLocation: 'shop-2',
      qtyInput: '20',
      inputMode: 'BASE'
    });
    expect(planD.ok).toBe(true);
    expect(planD.routeKind).toBe('SHOP_TO_SHOP');
    store = applyUnifiedTransferToStore(store, { product: prod(), plan: planD, date: '2026-12-24' }).nextStore;
    expect(prod().centralStock).toBe(50);
    expect(prod().shopStocks['shop-1']).toBe(60);
    expect(prod().shopStocks['shop-2']).toBe(20);

    // Scenario E: Return 10 Kg SH2 -> HQ (HQ = 60, SH1 = 60, SH2 = 10, Total = 130)
    const planE = computeUnifiedTransferPlan({
      product: prod(),
      shops: store.shops,
      baseUnits: store.baseUnits,
      batches: store.stockBatches,
      fromLocation: 'shop-2',
      toLocation: 'Central',
      qtyInput: '10',
      inputMode: 'BASE'
    });
    expect(planE.ok).toBe(true);
    expect(planE.routeKind).toBe('SHOP_TO_HQ');
    store = applyUnifiedTransferToStore(store, { product: prod(), plan: planE, date: '2026-12-24' }).nextStore;
    expect(prod().centralStock).toBe(60);
    expect(prod().shopStocks['shop-1']).toBe(60);
    expect(prod().shopStocks['shop-2']).toBe(10);

    // Scenario F: Bill 250g Sub-Master at SH1 (deducts 0.25 Kg => SH1 = 59.750, Total = 129.750)
    store = {
      ...store,
      products: store.products.map(p =>
        p.id === 'prod-manjal-cr01'
          ? { ...p, shopStocks: { ...p.shopStocks, 'shop-1': 59.75 }, currentStock: 69.75 }
          : p
      ),
      bills: [
        {
          id: 'bill-f1',
          billNo: 'SH1-001',
          shopId: 'shop-1',
          shopName: 'Main Store',
          date: '2026-12-24',
          time: '12:00 PM',
          customerCode: 'F1',
          customerName: 'CASH',
          cashier: 'SHOP1',
          itemsCount: 1,
          totalQty: 1,
          categorySummary: 'Spices',
          grossAmount: 42,
          discountAmount: 0,
          costTotal: 37.5,
          netAmount: 42,
          paidAmount: 42,
          pendingAmount: 0,
          paymentMode: 'CASH',
          status: 'Completed',
          saleType: 'Retail',
          items: [
            {
              productId: 'prod-manjal-cr01__v-250g',
              baseProductId: 'prod-manjal-cr01',
              variantId: 'v-250g',
              unit: 'g',
              factorToBase: 0.001,
              baseQtyDeducted: 0.25,
              code: '614-S1',
              name: 'MANJAL 250g',
              qty: 250,
              rate: 0.168,
              cost: 0.15,
              total: 42
            }
          ]
        }
      ],
      stockMovements: [
        {
          id: 'mv-sale-f1',
          movementType: 'SALE',
          productId: 'prod-manjal-cr01',
          fromLocation: 'shop-1',
          toLocation: 'CUSTOMER_BILL',
          qty: 0.25,
          referenceId: 'bill-f1',
          actor: 'SHOP1',
          note: 'Bill SH1-001',
          movementDate: '2026-12-24',
          createdAt: '2026-12-24T12:00:00Z'
        },
        ...(store.stockMovements || [])
      ]
    };

    // Scenario G: Partial payment purchase (50 Kg @ ₹150 = ₹7,500, Paid ₹2,500 -> Vendor due +₹5,000)
    const prevG = computePurchaseReceivingPreview({
      product: prod(),
      vendor: v1(),
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'Central',
      qtyInput: '50',
      selectedUnit: 'Kg',
      costPerSelectedUnitInput: '150',
      paidAmountInput: '2500'
    });
    expect(prevG.ok).toBe(true);
    expect(prevG.dueAmount).toBe(5000);
    store = applyPurchaseReceivingToStore(store, {
      product: prod(),
      vendor: v1(),
      preview: prevG,
      invoiceNo: 'PINV-G1',
      date: '2026-12-24',
      paymentMode: 'BANK',
      sourceScreen: 'Purchase'
    }).nextStore;
    expect(v1().totalPurchased).toBe(22500);
    expect(v1().totalPaid).toBe(17500);
    expect(v1().balanceDue).toBe(5000);

    // Ensure erpEngine does NOT double count UPFRONT vendorPayments on top of purchase.paidAmount!
    const journals = getAllJournalEntries(store);
    const fin = computeFinancialStatements(store, journals);
    const mmPayJournals = journals.filter(j => j.module === 'MM' && (j.postingType === 'Vendor Immediate Payment' || j.postingType === 'Vendor AP Settlement'));
    expect(mmPayJournals.reduce((s, j) => s + j.amount, 0)).toBe(22060); // 15000 + 4560 + 2500 exact (no UPFRONT double-count)!
    expect(journals.filter(j => j.postingType === 'Vendor AP Settlement')).toHaveLength(0);
    expect(fin.balanceSheet.apBalance).toBeGreaterThanOrEqual(5000);

    // Stock Report verification: Sub-Masters do not double count, unattributed remainder labeled explicitly, unit-safe totals!
    const reportAll = buildStockReportData(
      store,
      {
        locationId: 'all',
        search: '',
        category: 'all',
        dateFrom: '2026-12-24',
        dateTo: '2026-12-24',
        lotNo: '',
        movementStatus: 'all',
        thresholds: { fastMinSoldQty: 5 }
      },
      { canViewFinancialCosts: true, baseUnits: store.baseUnits }
    );
    expect(reportAll.summary.stockByUnit).toEqual([
      { unit: 'Kg', qty: 179.75 },
      { unit: 'Nos', qty: 100 }
    ]);
    const manjalRow = reportAll.productRows.find(r => r.product.id === 'prod-manjal-cr01')!;
    expect(manjalRow.openingStock).toBe(0);
    expect(manjalRow.inwardQty).toBe(180);
    expect(manjalRow.soldQty).toBe(0.25);
    expect(manjalRow.currentStock).toBe(179.75);
    expect(manjalRow.movementStatus).toBe('Slow Moving');

    // Lot reconciliation: 50 Kg from G + 100 Kg soap in HQ had NO lot -> Unattributed Legacy Stock exists, zero fabricated batch names!
    expect(reportAll.lotRows.some(l => l.isUnattributed && l.batchNo === 'Unattributed Legacy Stock')).toBe(true);

    // Verify Shop-Scope (SH1 & SH2) does NOT double-count SHOP_TO_SHOP transfers
    const reportSh1 = buildStockReportData(
      store,
      {
        locationId: 'shop-1',
        search: '',
        category: 'all',
        dateFrom: '2026-12-24',
        dateTo: '2026-12-24',
        lotNo: '',
        movementStatus: 'all'
      },
      { canViewFinancialCosts: true, baseUnits: store.baseUnits }
    );
    const manjalSh1 = reportSh1.productRows.find(r => r.product.id === 'prod-manjal-cr01')!;
    expect(manjalSh1.inwardQty).toBe(30);
    expect(manjalSh1.transferInQty).toBe(50);
    expect(manjalSh1.transferOutQty).toBe(20);
    expect(manjalSh1.soldQty).toBe(0.25);
    expect(manjalSh1.openingStock).toBe(0);
    expect(manjalSh1.stockAsOfDateTo).toBe(59.75);
    expect(manjalSh1.currentStock).toBe(59.75);
    expect(reportSh1.movementRows.filter(m => m.movementType === 'SHOP_TO_SHOP')).toHaveLength(1);

    const reportSh2 = buildStockReportData(
      store,
      {
        locationId: 'shop-2',
        search: '',
        category: 'all',
        dateFrom: '2026-12-24',
        dateTo: '2026-12-24',
        lotNo: '',
        movementStatus: 'all'
      },
      { canViewFinancialCosts: false, baseUnits: store.baseUnits }
    );
    expect(reportSh2.summary.totalCostValuation).toBeNull();
    expect(reportSh2.productRows[0].unitCost).toBeNull();
    const manjalSh2 = reportSh2.productRows.find(r => r.product.id === 'prod-manjal-cr01')!;
    expect(manjalSh2.transferInQty).toBe(20);
    expect(manjalSh2.transferOutQty).toBe(10);
    expect(manjalSh2.openingStock).toBe(0);
    expect(manjalSh2.currentStock).toBe(10);

    // Unreceived 2-step IST dispatch (TRANSFER_OUT only) deducts SH1 without prematurely crediting SH2
    const pendingIstStore: AdminStoreData = {
      ...store,
      stockMovements: [
        ...(store.stockMovements || []),
        {
          id: 'mv-unrecv-disp',
          movementType: 'TRANSFER_OUT',
          productId: 'prod-manjal-cr01',
          fromLocation: 'shop-1',
          toLocation: 'shop-2',
          qty: 5,
          referenceId: 'ist-pending',
          actor: 'SHOP1',
          note: 'In transit',
          movementDate: '2026-12-24',
          createdAt: '2026-12-24T15:00:00Z'
        }
      ]
    };
    const pendingSh2 = buildStockReportData(
      pendingIstStore,
      { locationId: 'shop-2', search: '', category: 'all', dateFrom: '2026-12-24', dateTo: '2026-12-24', lotNo: '', movementStatus: 'all' },
      { canViewFinancialCosts: false, baseUnits: store.baseUnits }
    ).productRows.find(r => r.product.id === 'prod-manjal-cr01')!;
    expect(pendingSh2.transferInQty).toBe(20);

    const wb = buildStockReportWorkbook(reportSh2, {
      locationId: 'shop-2',
      search: '',
      category: 'all',
      dateFrom: '2026-12-24',
      dateTo: '2026-12-24',
      lotNo: '',
      movementStatus: 'all'
    }, { canViewFinancialCosts: false, companyName: 'Barakah QA' });
    const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const parsedWb = XLSX.read(bytes, { type: 'array' });
    expect(parsedWb.SheetNames).toContain('Product Stock');
    const prodSheetJson = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedWb.Sheets['Product Stock']);
    expect(Object.keys(prodSheetJson[0])).not.toContain('Unit Cost (INR)');
  });

  it('rejects pack cost mismatch, overpayment, same-location/inactive transfer, and fractional discrete transfer', () => {
    const store = buildFixtureStore();
    const soap = store.products.find(p => p.id === 'prod-soap-cr01')!;
    const v1 = store.vendors[0];

    // Pack conversion purchase: 2 Box (20 Nos/Box) @ ₹240/Box => +40 Nos, Total ₹480, Normalized Cost ₹12/Nos
    const boxPur = computePurchaseReceivingPreview({
      product: soap,
      vendor: v1,
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'Central',
      qtyInput: '2',
      selectedUnit: 'Box',
      costPerSelectedUnitInput: '240',
      paidAmountInput: '480'
    });
    expect(boxPur.ok).toBe(true);
    expect(boxPur.totalUnitsAdded).toBe(40);
    expect(boxPur.normalizedBaseCost).toBe(12);
    expect(boxPur.totalAmount).toBe(480);

    // Overpayment > total rejected
    const overPay = computePurchaseReceivingPreview({
      product: soap,
      vendor: v1,
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'Central',
      qtyInput: '2',
      selectedUnit: 'Box',
      costPerSelectedUnitInput: '240',
      paidAmountInput: '480.01'
    });
    expect(overPay.ok).toBe(false);

    // Fractional discrete stock rejected
    const fracBuy = computePurchaseReceivingPreview({
      product: soap,
      vendor: v1,
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'Central',
      qtyInput: '1.5',
      selectedUnit: 'Nos',
      costPerSelectedUnitInput: '12',
      paidAmountInput: '0'
    });
    expect(fracBuy.ok).toBe(false);

    // Transfer to inactive shop rejected & same-location rejected
    expect(
      computeUnifiedTransferPlan({
        product: soap,
        shops: store.shops,
        baseUnits: store.baseUnits,
        fromLocation: 'Central',
        toLocation: 'shop-3',
        qtyInput: '10',
        inputMode: 'BASE'
      }).ok
    ).toBe(false);

    expect(
      computeUnifiedTransferPlan({
        product: soap,
        shops: store.shops,
        baseUnits: store.baseUnits,
        fromLocation: 'shop-1',
        toLocation: 'shop-1',
        qtyInput: '5',
        inputMode: 'BASE'
      }).ok
    ).toBe(false);
  });

  it('CR01-IDEM-01/02: enforces durable PurchaseIntentRecord states, blocks editing outcome_unknown, and verifies XLSX numeric cells & RBAC omission', async () => {
    const createMemoryStorage = (): Storage => {
      const map = new Map<string, string>();
      return {
        getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
        setItem: (k: string, v: string) => { map.set(k, String(v)); },
        removeItem: (k: string) => { map.delete(k); },
        clear: () => { map.clear(); },
        key: (i: number) => Array.from(map.keys())[i] ?? null,
        get length() { return map.size; }
      };
    };
    const queues = new Map<string, Promise<void>>();
    const locksMock = {
      request<T>(name: string, optionsOrCb: LockOptions | ((lock: Lock | null) => Promise<T> | T), maybeCb?: (lock: Lock | null) => Promise<T> | T): Promise<T> {
        const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
        const opts = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
        const prev = queues.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        queues.set(name, gate);
        return prev.then(async () => {
          try {
            return await cb({ name, mode: opts.mode || 'exclusive' } as Lock);
          } finally {
            release();
          }
        });
      }
    };
    Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: createMemoryStorage(), configurable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined },
      configurable: true
    });
    Object.defineProperty(globalThis, 'CustomEvent', {
      value: class CustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      configurable: true
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true, locks: locksMock },
      configurable: true
    });
    setApiToken('tok-test-admin');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator', canViewFinancialCosts: true });

    // 1. Pre-allocated PurchaseIntentRecord survives reload & blocks edit while outcome_unknown
    const intent = createFreshPurchaseIntent('masters_receiving', 'Masters', 'prod-manjal-cr01', false);
    expect(intent.purchaseId.startsWith('pur-')).toBe(true);
    expect(intent.operationId).toBe(`op-pur-${intent.purchaseId}`);
    const unknownIntent = { ...intent, state: 'outcome_unknown' as const, lastError: 'Timeout after 30s' };
    expect(savePurchaseIntent(unknownIntent)).toBe(true);

    const reloaded = loadPurchaseIntent('masters_receiving');
    expect(reloaded?.purchaseId).toBe(intent.purchaseId);
    expect(reloaded?.operationId).toBe(intent.operationId);
    expect(canEditPurchaseIntent(reloaded!)).toBe(false);
    const blockedEdit = preparePurchaseIntentForEdit(reloaded!);
    expect(blockedEdit.allowed).toBe(false);

    // 2. Outbox blocks silent mutation/fresh opId while operation is outcome_unknown, but rotates cleanly after rejection
    const enq = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: intent.purchaseId, packCount: 5 } }, { operationId: intent.operationId });
    expect(enq.ok).toBe(true);
    await updateQueuedDeltaOpStatus(enq.operationId, 'outcome_unknown', {
      lastError: 'Gateway 504 timeout',
      lastHttpStatus: 504,
      expectedGeneration: enq.generation,
      expectedPayloadHash: enq.payloadHash
    });
    expect(getOutcomeUnknownDeltaOps().some(o => o.operationId === intent.operationId)).toBe(true);

    const blockedChangedEnqueue = await enqueueAdminDeltaOp(
      'purchase_inward',
      { purchase: { id: intent.purchaseId, packCount: 99 } },
      { operationId: intent.operationId }
    );
    expect(blockedChangedEnqueue.ok).toBe(false);

    // Transition to rejected -> editing rotates BOTH purchaseId & operationId + supersedes rejected outbox row
    await updateQueuedDeltaOpStatus(enq.operationId, 'rejected', {
      lastError: '422 check field',
      lastHttpStatus: 422,
      expectedGeneration: enq.generation,
      expectedPayloadHash: enq.payloadHash
    });
    const rejIntent = { ...reloaded!, state: 'rejected' as const };
    const rejEdit = preparePurchaseIntentForEdit(rejIntent);
    expect(rejEdit.allowed).toBe(true);
    expect(rejEdit.intent.operationId).not.toBe(intent.operationId);
    expect(rejEdit.intent.purchaseId).not.toBe(intent.purchaseId);
    const supRes = await supersedeQueuedDeltaOp(rejEdit.supersededOperationId!);
    expect(supRes.ok).toBe(true);
    expect(readOutboxSafe().outbox?.deltaOps?.find(o => o.operationId === intent.operationId)?.status).toBe('superseded');

    // 3. Two distinct purchase intents allocate completely separate identities even for identical items
    const p1 = createFreshPurchaseIntent('purchase_module', 'Purchase', 'prod-manjal-cr01', false);
    const p2 = createFreshPurchaseIntent('purchase_module', 'Purchase', 'prod-manjal-cr01', false);
    expect(p1.purchaseId).not.toBe(p2.purchaseId);
    expect(p1.operationId).not.toBe(p2.operationId);

    // 4. CR01-REP-01 Workbook readback checks: numeric cell types ('n'), exact totals matching UI, and zero cost leak when restricted
    const store = buildFixtureStore();
    const manjal = store.products.find(p => p.id === 'prod-manjal-cr01')!;
    const purPreview = computePurchaseReceivingPreview({
      product: manjal,
      vendor: store.vendors[0],
      shops: store.shops,
      baseUnits: store.baseUnits,
      targetLocation: 'Central',
      qtyInput: '10',
      selectedUnit: 'Kg',
      costPerSelectedUnitInput: '120',
      paidAmountInput: '1200'
    });
    expect(purPreview.ok).toBe(true);
    const { nextStore } = applyPurchaseReceivingToStore(store, {
      product: manjal,
      vendor: store.vendors[0],
      preview: purPreview,
      date: '2026-12-20',
      lotNo: 'LOT-XLSX-1'
    });
    const fullReport = buildStockReportData(nextStore, {
      locationId: 'all',
      search: 'MANJAL',
      category: 'all',
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      lotNo: '',
      movementStatus: 'all'
    }, { canViewFinancialCosts: true, baseUnits: nextStore.baseUnits });

    const wbFull = buildStockReportWorkbook(fullReport, {
      locationId: 'all',
      search: 'MANJAL',
      category: 'all',
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      lotNo: '',
      movementStatus: 'all'
    }, { canViewFinancialCosts: true, companyName: 'Barakah QA' });
    const parsedFull = XLSX.read(XLSX.write(wbFull, { type: 'array', bookType: 'xlsx' }), { type: 'array' });
    const wsProd = parsedFull.Sheets['Product Stock'];
    const prodJson = XLSX.utils.sheet_to_json<Record<string, unknown>>(wsProd);
    expect(prodJson.length).toBe(1);
    expect(prodJson[0]['Current Stock']).toBe(10);
    expect(prodJson[0]['Stock As-Of (2026-12-31)']).toBe(10);
    expect(prodJson[0]['Cost Valuation (INR)']).toBe(fullReport.summary.totalCostValuation);
    expect(prodJson[0]['Selling Valuation (INR)']).toBe(fullReport.summary.totalSellingValuation);
    // Verify numeric cells in worksheet actually use Excel numeric type 'n' (not string formatting)
    const numericCellFound = Object.keys(wsProd).some(
      addr => !addr.startsWith('!') && wsProd[addr]?.t === 'n' && wsProd[addr]?.v === 10
    );
    expect(numericCellFound).toBe(true);

    // Restricted export omits Cost columns on ALL tabs (Product Stock, Lot-Batch Balances, Summary & Filters)
    const restrictedWb = buildStockReportWorkbook(fullReport, {
      locationId: 'all',
      search: 'MANJAL',
      category: 'all',
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      lotNo: '',
      movementStatus: 'all'
    }, { canViewFinancialCosts: false, companyName: 'Barakah QA' });
    const parsedRestr = XLSX.read(XLSX.write(restrictedWb, { type: 'array', bookType: 'xlsx' }), { type: 'array' });
    const restrProdJson = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedRestr.Sheets['Product Stock']);
    const restrLotJson = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedRestr.Sheets['Lot-Batch Balances']);
    const restrSummaryJson = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedRestr.Sheets['Summary & Filters']);
    expect(Object.keys(restrProdJson[0])).not.toContain('Unit Cost (INR)');
    expect(Object.keys(restrProdJson[0])).not.toContain('Cost Valuation (INR)');
    expect(Object.keys(restrLotJson[0])).not.toContain('Unit Cost (INR)');
    expect(Object.keys(restrLotJson[0])).not.toContain('Cost Value (INR)');
    expect(restrSummaryJson.some(r => r.Metric === 'Total Cost Valuation (INR)')).toBe(false);

    // 5. CR01-REP-01 Filtered Date-Wise Movement & Lot-Batch reconciliation matching UI
    const fullMvJson = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedFull.Sheets['Date-Wise Movements']);
    const fullLotJson = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedFull.Sheets['Lot-Batch Balances']);
    expect(fullMvJson.length).toBe(fullReport.movementRows.length);
    expect(fullLotJson.length).toBe(fullReport.lotRows.length);
    expect(fullMvJson.some(m => m['Lot / Batch'] === 'LOT-XLSX-1' && m.Type === 'PURCHASE_INWARD')).toBe(true);
    expect(fullLotJson.some(l => l['Lot / Batch No'] === 'LOT-XLSX-1' && l.Qty === 10)).toBe(true);
  });

  it('CR01-IDEM-01-R1 / IDEM-03: eliminates unsafe discard, preserves missing/failed receipt uncertainty, enforces multi-tab CAS & cross-account isolation', async () => {
    const createMem = (): Storage => {
      const m = new Map<string, string>();
      return {
        getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
        setItem: (k: string, v: string) => { m.set(k, String(v)); },
        removeItem: (k: string) => { m.delete(k); },
        clear: () => { m.clear(); },
        key: (i: number) => Array.from(m.keys())[i] ?? null,
        get length() { return m.size; }
      };
    };
    const queues = new Map<string, Promise<void>>();
    const locks = {
      request<T>(name: string, optionsOrCb: LockOptions | ((lock: Lock | null) => Promise<T> | T), maybeCb?: (lock: Lock | null) => Promise<T> | T): Promise<T> {
        const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
        const opts = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
        const prev = queues.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        queues.set(name, gate);
        return prev.then(async () => {
          try { return await cb({ name, mode: opts.mode || 'exclusive' } as Lock); } finally { release(); }
        });
      }
    };
    Object.defineProperty(globalThis, 'localStorage', { value: createMem(), configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: createMem(), configurable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined },
      configurable: true
    });
    Object.defineProperty(globalThis, 'CustomEvent', {
      value: class CustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      configurable: true
    });
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, locks }, configurable: true });

    // Preserve legacy v1 unowned record without deleting or guessing ownership
    localStorage.setItem(
      'barakah_cr01_purchase_intent_v1_purchase_module',
      JSON.stringify({ intentKey: 'purchase_module', purchaseId: 'pur-legacy-1', operationId: 'op-legacy-1', state: 'outcome_unknown' })
    );

    setApiToken('tok-admin-a');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });
    expect(loadPurchaseIntent('purchase_module')).toBeNull();
    expect(listLegacyUnownedPurchaseIntents().length).toBe(1);

    // Enqueue and move a purchase_inward op to outcome_unknown
    const intentA = createFreshPurchaseIntent('purchase_module', 'Purchase', 'p-1', false);
    const savedA = await savePurchaseIntentLocked({ ...intentA, state: 'outcome_unknown', lastError: 'Timeout' });
    expect(savedA.ok).toBe(true);
    const lockedIntent = savedA.intent!;
    const enqA = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: lockedIntent.purchaseId } }, { operationId: lockedIntent.operationId });
    expect(enqA.ok).toBe(true);
    await updateQueuedDeltaOpStatus(enqA.operationId, 'outcome_unknown', {
      lastError: 'Gateway 504',
      lastHttpStatus: 504,
      expectedGeneration: enqA.generation,
      expectedPayloadHash: enqA.payloadHash
    });

    // CR01-IDEM-01-R1: Shared discard, supersede, and clear MUST ALL refuse to clear uncertain purchase operations!
    expect(await dismissOutcomeUnknownDeltaOp(enqA.operationId)).toBe(false);
    expect(getOutcomeUnknownDeltaOps().some(o => o.operationId === enqA.operationId)).toBe(true);
    expect((await supersedeQueuedDeltaOp(enqA.operationId)).ok).toBe(false);
    expect(clearPurchaseIntent('purchase_module')).toBe(false);
    expect(loadPurchaseIntent('purchase_module')?.operationId).toBe(lockedIntent.operationId);

    // Receipt lookup error (500) preserves outcome_unknown
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, error: 'DB down' }), { status: 500 })) as typeof fetch;
      const errOutcome = await reconcileOrRetryDeltaOp(enqA.operationId);
      expect(errOutcome.ok).toBe(false);
      expect(errOutcome.status).toBe('outcome_unknown');
      expect(getOutcomeUnknownDeltaOps().some(o => o.operationId === enqA.operationId)).toBe(true);

      // Delayed commitment when missing local entry OR after failed lookup still checks server safely:
      // Mock receipt probe returning found:true resolves cleanly!
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        if (String(url).includes('operation_receipt')) {
          return new Response(JSON.stringify({ ok: true, found: true, operationId: enqA.operationId, result: { storeRevision: 44 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;
      const recWin = await reconcileOrRetryDeltaOp(enqA.operationId);
      expect(recWin.ok).toBe(true);
      expect(recWin.recoveredFromReceipt).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Two-tab CAS conflict: stale tab with older generation cannot overwrite newer tab's intent
    const tabFresh = createFreshPurchaseIntent('masters_receiving', 'Masters', 'p-2', false);
    const saveTab1 = await savePurchaseIntentLocked(tabFresh);
    const saveTab2 = await savePurchaseIntentLocked({ ...saveTab1.intent!, state: 'outcome_unknown' }, { expectedGeneration: saveTab1.intent!.generation, expectedInstanceId: saveTab1.intent!.intentInstanceId });
    expect(saveTab2.ok).toBe(true);
    const staleOverwrite = await savePurchaseIntentLocked(
      { ...saveTab1.intent!, state: 'draft', operationId: 'op-stale-tab' },
      { expectedGeneration: saveTab1.intent!.generation, expectedInstanceId: saveTab1.intent!.intentInstanceId }
    );
    expect(staleOverwrite.ok).toBe(false);
    expect(staleOverwrite.conflict).toBe(true);

    // Account switch isolation: MANAGER2 cannot see ADMIN's unresolved masters_receiving intent
    setApiToken('tok-mgr-2');
    setApiSessionIdentity({ username: 'MANAGER2', role: 'User', shopId: 'shop-2' });
    expect(loadPurchaseIntent('masters_receiving')).toBeNull();
    setApiToken('tok-admin-a');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });
    expect(loadPurchaseIntent('masters_receiving')?.operationId).toBe(tabFresh.operationId);

    // Role and shop isolation + immediate outbox ownership checks before manual recovery/retry
    const ownedOp = await enqueueAdminDeltaOp(
      'purchase_inward',
      { purchase: { id: 'pur-own-1', packCount: 2 } },
      { operationId: 'op-own-1' }
    );
    expect(ownedOp.ok).toBe(true);
    await updateQueuedDeltaOpStatus(ownedOp.operationId, 'outcome_unknown', {
      lastError: '504 interrupted',
      expectedGeneration: ownedOp.generation,
      expectedPayloadHash: ownedOp.payloadHash
    });

    let fetchCallsDuringForeignCheck = 0;
    const origFetchR1 = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        fetchCallsDuringForeignCheck += 1;
        return new Response(JSON.stringify({ ok: true, found: true }), { status: 200 });
      }) as typeof fetch;

      // Same username with role change -> isolated intent AND blocked recovery without firing network requests
      setApiSessionIdentity({ username: 'ADMIN', role: 'User', shopId: 'shop-1' });
      expect(loadPurchaseIntent('masters_receiving')).toBeNull();
      const roleVerify = await verifyDeltaOpReceipt(ownedOp.operationId);
      const roleRetry = await reconcileOrRetryDeltaOp(ownedOp.operationId);
      expect(roleVerify.found).toBe(false);
      expect(roleVerify.error).toContain('different authenticated');
      expect(roleRetry.ok).toBe(false);
      expect(roleRetry.status).toBe('auth_required');

      // Different shopId -> blocked recovery
      setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator', shopId: 'shop-2' });
      // Same username Administrator vs User/shop check using a shop-scoped op:
      setApiToken('tok-mgr-1');
      setApiSessionIdentity({ username: 'MGR1', role: 'User', shopId: 'shop-1' });
      const shop1Op = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: 'pur-sh1-own' } }, { operationId: 'op-sh1-own' });
      expect(shop1Op.ok).toBe(true);
      await updateQueuedDeltaOpStatus(shop1Op.operationId, 'outcome_unknown', {
        expectedGeneration: shop1Op.generation,
        expectedPayloadHash: shop1Op.payloadHash
      });
      setApiSessionIdentity({ username: 'MGR1', role: 'User', shopId: 'shop-2' });
      const wrongShopRetry = await reconcileOrRetryDeltaOp(shop1Op.operationId);
      expect(wrongShopRetry.ok).toBe(false);
      expect(wrongShopRetry.status).toBe('auth_required');
      expect(fetchCallsDuringForeignCheck).toBe(0);
    } finally {
      globalThis.fetch = origFetchR1;
    }

    // Restoring owning identity keeps queued/uncertain op recoverable without cross-contamination
    setApiToken('tok-admin-a');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });
    expect(getOutcomeUnknownDeltaOps().some(o => o.operationId === ownedOp.operationId)).toBe(true);

    // Queued vs Committed distinct states + delayed generation-1 ack cannot erase generation-2
    const enqGen = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: 'pur-gen-1', v: 1 } }, { operationId: 'op-gen-race' });
    expect(enqGen.ok).toBe(true);
    const queuedRec = createFreshPurchaseIntent('purchase_module', 'Purchase', 'p-q', false);
    const queuedStateIntent = { ...queuedRec, state: 'queued' as const };
    expect(canEditPurchaseIntent(queuedStateIntent)).toBe(false);
    expect(preparePurchaseIntentForEdit(queuedStateIntent).allowed).toBe(false);
    expect(readOutboxSafe().outbox.deltaOps?.find(o => o.operationId === 'op-gen-race')?.status).toBe('pending');
    expect(
      await acknowledgeQueuedDeltaOp('op-gen-race', { generation: 999, payloadHash: enqGen.payloadHash })
    ).toBe(false);
    expect(readOutboxSafe().outbox.deltaOps?.some(o => o.operationId === 'op-gen-race')).toBe(true);

    // Fail-closed purchase-intent locking when navigator.locks is unavailable
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
    const unlockedAttempt = await savePurchaseIntentLocked(createFreshPurchaseIntent('purchase_module', 'Purchase', 'p-nolock', false));
    expect(unlockedAttempt.ok).toBe(false);
    expect(unlockedAttempt.error).toContain('Web Locks');
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, locks }, configurable: true });
  });

  it('conserves exact multi-location batch inventory valuation (100 Kg @ ₹100 + 30 Kg @ ₹150 -> transfer 20 Kg = ₹14,500) without touching AP or sales revenue', () => {
    const baseStore = buildFixtureStore();
    const valProd: AdminProduct = {
      ...baseStore.products[0],
      id: 'prod-val-kg',
      code: '777',
      name: 'VALUATION-PEPPER',
      unit: 'Kg',
      boxSize: 1,
      purchasePrice: 100,
      mrp: 200,
      rate: 180,
      wholesaleRate: 170,
      branchRate: 175,
      centralStock: 100,
      shopStocks: { 'shop-1': 30 },
      currentStock: 30,
      variants: [{ id: 'v-val-1', code: '777-S1', label: 'PEPPER 1Kg', unit: 'Kg', factorToBase: 1, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175 }]
    };
    const storeWithLots: AdminStoreData = {
      ...baseStore,
      products: [...baseStore.products, valProd],
      stockBatches: [
        {
          id: 'b-src', batchNo: 'LOT-VAL-1', productId: valProd.id, productName: valProd.name,
          locationId: 'Central', binCode: 'HQ-A1', qty: 100, unit: 'Kg', unitCost: 100, status: 'Active'
        },
        {
          id: 'b-dst', batchNo: 'LOT-VAL-1', productId: valProd.id, productName: valProd.name,
          locationId: 'shop-1', binCode: 'SH1-A1', qty: 30, unit: 'Kg', unitCost: 150, status: 'Active'
        }
      ]
    };

    const purchasesBefore = storeWithLots.purchases.length;
    const apBefore = storeWithLots.vendors.reduce((s, v) => s + v.balanceDue, 0);
    const vpBefore = (storeWithLots.vendorPayments || []).length;
    const billsRevBefore = storeWithLots.bills.reduce((s, b) => s + b.netAmount, 0);

    const plan = computeUnifiedTransferPlan({
      product: valProd,
      shops: storeWithLots.shops,
      batches: storeWithLots.stockBatches,
      fromLocation: 'Central',
      toLocation: 'shop-1',
      qtyInput: 20,
      inputMode: 'BASE',
      lotNo: 'LOT-VAL-1'
    });
    expect(plan.ok).toBe(true);
    const { nextStore } = applyUnifiedTransferToStore(storeWithLots, {
      product: valProd,
      plan,
      date: '2026-12-26',
      actor: 'ADMIN'
    });

    const srcBatch = nextStore.stockBatches!.find(b => b.productId === valProd.id && b.locationId === 'Central')!;
    const dstBatch = nextStore.stockBatches!.find(b => b.productId === valProd.id && b.locationId === 'shop-1')!;
    expect(srcBatch.qty).toBe(80);
    expect(srcBatch.unitCost).toBe(100);
    expect(dstBatch.qty).toBe(50);
    expect(dstBatch.unitCost).toBe(130);

    const combinedValue = srcBatch.qty * (srcBatch.unitCost || 0) + dstBatch.qty * (dstBatch.unitCost || 0);
    expect(combinedValue).toBe(14500);
    expect(nextStore.purchases.length).toBe(purchasesBefore);
    expect(nextStore.vendors.reduce((s, v) => s + v.balanceDue, 0)).toBe(apBefore);
    expect((nextStore.vendorPayments || []).length).toBe(vpBefore);
    expect(nextStore.bills.reduce((s, b) => s + b.netAmount, 0)).toBe(billsRevBefore);
  });

  it('IDEM-03-R1: protects queued purchase intents from overwrite/clear, syncs with outbox outcomes, and allows separate purchase only when tracked', async () => {
    const createMem = (): Storage => {
      const m = new Map<string, string>();
      return {
        getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
        setItem: (k: string, v: string) => { m.set(k, String(v)); },
        removeItem: (k: string) => { m.delete(k); },
        clear: () => { m.clear(); },
        key: (i: number) => Array.from(m.keys())[i] ?? null,
        get length() { return m.size; }
      };
    };
    const queues = new Map<string, Promise<void>>();
    const locks = {
      request<T>(name: string, optionsOrCb: LockOptions | ((lock: Lock | null) => Promise<T> | T), maybeCb?: (lock: Lock | null) => Promise<T> | T): Promise<T> {
        const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
        const opts = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
        const prev = queues.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        queues.set(name, gate);
        return prev.then(async () => {
          try { return await cb({ name, mode: opts.mode || 'exclusive' } as Lock); } finally { release(); }
        });
      }
    };
    Object.defineProperty(globalThis, 'localStorage', { value: createMem(), configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: createMem(), configurable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined },
      configurable: true
    });
    Object.defineProperty(globalThis, 'CustomEvent', {
      value: class CustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      configurable: true
    });
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: false, locks }, configurable: true });

    setApiToken('tok-q-admin');
    setApiSessionIdentity({ username: 'ADMIN', role: 'Administrator' });

    // 1. Create queued intent without outbox op -> startSeparatePurchaseFromQueuedIntent MUST fail closed!
    const q1 = createFreshPurchaseIntent('masters_receiving', 'Masters', 'prod-new-q1', true);
    const savedQ1 = await savePurchaseIntentLocked({ ...q1, state: 'queued' });
    expect(savedQ1.ok).toBe(true);
    expect(clearPurchaseIntent('masters_receiving')).toBe(false);
    expect(
      savePurchaseIntent(createFreshPurchaseIntent('masters_receiving', 'Masters', 'other', false))
    ).toBe(false);
    const blockedSep = await startSeparatePurchaseFromQueuedIntent('masters_receiving', 'Masters', hasTrackedPendingDeltaOp);
    expect(blockedSep.ok).toBe(false);
    expect(loadPurchaseIntent('masters_receiving')?.operationId).toBe(q1.operationId);

    // 2. Track pending purchase_inward op in outbox -> startSeparatePurchaseFromQueuedIntent succeeds & keeps outbox op!
    const enqQ1 = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: q1.purchaseId, packCount: 5 } }, { operationId: q1.operationId });
    expect(enqQ1.ok).toBe(true);
    expect(hasTrackedPendingDeltaOp(q1.operationId)).toBe(true);
    const sepOk = await startSeparatePurchaseFromQueuedIntent('masters_receiving', 'Masters', hasTrackedPendingDeltaOp);
    expect(sepOk.ok).toBe(true);
    expect(sepOk.intent?.operationId).not.toBe(q1.operationId);
    expect(hasTrackedPendingDeltaOp(q1.operationId)).toBe(true);

    // 3. Outbox lifecycle sync: queued Purchase intent updates automatically on outbox rejection & commit!
    const qPur = createFreshPurchaseIntent('purchase_module', 'Purchase', 'p-pur-1', false);
    const savedQPur = await savePurchaseIntentLocked({ ...qPur, state: 'queued' });
    expect(savedQPur.ok).toBe(true);
    const enqPur = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: qPur.purchaseId } }, { operationId: qPur.operationId });
    expect(enqPur.ok).toBe(true);
    await updateQueuedDeltaOpStatus(qPur.operationId, 'rejected', {
      lastError: 'Server 422 rejected',
      lastHttpStatus: 422,
      expectedGeneration: enqPur.generation,
      expectedPayloadHash: enqPur.payloadHash
    });
    expect(loadPurchaseIntent('purchase_module')?.state).toBe('rejected');
    expect(loadPurchaseIntent('purchase_module')?.lastError).toBe('Server 422 rejected');

    // Outbox outcome_unknown transition syncs queued Purchase intent to outcome_unknown automatically
    const qPurUnk = createFreshPurchaseIntent('purchase_module', 'Purchase', 'p-pur-unk', false);
    await savePurchaseIntentLocked({ ...qPurUnk, state: 'queued' });
    const enqPurUnk = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: qPurUnk.purchaseId } }, { operationId: qPurUnk.operationId });
    await updateQueuedDeltaOpStatus(qPurUnk.operationId, 'outcome_unknown', {
      lastError: 'Gateway 504 sync',
      lastHttpStatus: 504,
      expectedGeneration: enqPurUnk.generation,
      expectedPayloadHash: enqPurUnk.payloadHash
    });
    expect(loadPurchaseIntent('purchase_module')?.state).toBe('outcome_unknown');
    expect(loadPurchaseIntent('purchase_module')?.lastError).toBe('Gateway 504 sync');

    // Acknowledge/settle qPurUnk first so purchase_module clears before testing qPur2
    expect(await acknowledgeQueuedDeltaOp(qPurUnk.operationId, { generation: enqPurUnk.generation, payloadHash: enqPurUnk.payloadHash })).toBe(true);
    expect(loadPurchaseIntent('purchase_module')).toBeNull();

    // Queue qPur2 & confirm outbox acknowledge commits & clears the Purchase intent automatically
    const qPur2 = createFreshPurchaseIntent('purchase_module', 'Purchase', 'p-pur-2', false);
    const savedQPur2 = await savePurchaseIntentLocked({ ...qPur2, state: 'queued' });
    expect(savedQPur2.ok).toBe(true);
    const enqPur2 = await enqueueAdminDeltaOp('purchase_inward', { purchase: { id: qPur2.purchaseId } }, { operationId: qPur2.operationId });
    expect(await acknowledgeQueuedDeltaOp(qPur2.operationId, { generation: enqPur2.generation, payloadHash: enqPur2.payloadHash })).toBe(true);
    expect(loadPurchaseIntent('purchase_module')).toBeNull();
  });
});
