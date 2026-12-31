import { describe, expect, it } from 'vitest';
import type {
  AdminBaseUnit,
  AdminBill,
  AdminExpense,
  AdminProduct,
  AdminStoreData,
  AdminVendor,
  ShopProfile,
  StaffAllocationRecord,
  StaffMember,
  StaffShift
} from '../shopStore';
import {
  computeDayEndCashReconciliation,
  isExpenseRecognized
} from '../shopStore';
import {
  detectAmbiguousUomProduct,
  getCompatibleUnits,
  getPresetVariantsForBaseUnit,
  getUnitFactorRatio,
  isPackContainerUnit,
  resolveDefaultPackContentUnit,
  validatePosSellingAndBaseQty
} from '../uom';
import {
  buildPackAndLoosePairSpec,
  convertPackContainerToCanonicalUnit,
  formatPackAndPiecesBreakdown,
  resolveAutoNormalizeTargetUnit
} from '../masterHelpers';
import {
  applyPurchaseReceivingToStore,
  computePurchaseReceivingPreview,
  getReceivingUnitOptions
} from '../cr01Workflow';
import {
  buildEbBillAndOptionalExpense,
  buildEditableEbTemplate,
  buildExpenseReversal,
  buildOpeningStockBatchAndMovement,
  buildSalarySettlementTransaction,
  buildShopRentPaymentTransaction,
  calculateEbBillBreakdown,
  computeShopProfitabilityMatrix,
  computeStaffMonthlyPayroll,
  resolveEffectiveStaffAssignment,
  validateEbConfig,
  validateStaffAllocationCandidate
} from '../cr03ExpensesAndProfit';
import {
  CASHIER_PRESET_PERMISSIONS,
  createAllPermissions,
  hasAnyShopManagerPermission,
  inferPosRolePreset,
  SHOP_MANAGER_PRESET_PERMISSIONS
} from '../userStore';

function buildCr03FixtureStore(): AdminStoreData {
  const shops: ShopProfile[] = [
    {
      id: 'shop-1',
      code: 'SH1',
      name: 'Broadway Store',
      location: 'Chennai',
      phone: '',
      gstin: '',
      cashierUsername: 'SHOP1',
      status: 'Active',
      createdAt: '2026-12-01'
    },
    {
      id: 'shop-2',
      code: 'SH2',
      name: 'Anna Nagar Store',
      location: 'Chennai',
      phone: '',
      gstin: '',
      cashierUsername: 'SHOP2',
      status: 'Active',
      createdAt: '2026-12-01'
    }
  ];

  const baseUnits: AdminBaseUnit[] = [
    { id: 'U-01', code: 'U-01', name: 'Kg', semanticType: 'weight', canonicalCode: 'KG', description: 'Kilogram' },
    { id: 'U-02', code: 'U-02', name: 'g', semanticType: 'weight', canonicalCode: 'G', description: 'Gram' },
    { id: 'U-03', code: 'U-03', name: 'L', semanticType: 'volume', canonicalCode: 'L', description: 'Litre' },
    { id: 'U-04', code: 'U-04', name: 'ml', semanticType: 'volume', canonicalCode: 'ML', description: 'Millilitre' },
    { id: 'U-05', code: 'U-05', name: 'Pcs', semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true, description: 'Pieces' },
    { id: 'U-06', code: 'U-06', name: 'Box', semanticType: 'pack', canonicalCode: 'BOX', defaultContentQty: 60, defaultContentUnit: 'Pcs', description: 'Box' },
    { id: 'U-07', code: 'U-07', name: 'Bag', semanticType: 'pack', canonicalCode: 'BAG', defaultContentQty: 10, defaultContentUnit: 'Kg', description: 'Bag' },
    { id: 'U-10', code: 'U-10', name: 'Can', semanticType: 'pack', canonicalCode: 'CAN', defaultContentQty: 5, defaultContentUnit: 'L', description: 'Can' },
    { id: 'U-11', code: 'U-11', name: 'Tin', semanticType: 'pack', canonicalCode: 'TIN', defaultContentQty: 15, defaultContentUnit: 'Kg', description: 'Tin' }
  ];

  const shifts: StaffShift[] = [
    { id: 'shf-1', name: '1st Shift', startTime: '09:00', endTime: '17:00', graceMinutes: 15, halfDayMinutes: 240, overtimeMultiplier: 1.5 },
    { id: 'shf-2', name: '2nd Shift', startTime: '14:00', endTime: '22:00', graceMinutes: 15, halfDayMinutes: 240, overtimeMultiplier: 1.5 }
  ];

  const staff: StaffMember[] = [
    {
      id: 'stf-1',
      empCode: 'EMP-01',
      deviceUserId: '101',
      name: 'Karthik',
      phone: '9000011122',
      shopId: 'shop-1',
      role: 'Cashier',
      shiftId: 'shf-1',
      payType: 'Monthly',
      basePay: 15000,
      fingerEnrolled: true,
      enrolledFingers: 2,
      status: 'Active',
      joinedDate: '2026-12-01'
    },
    {
      id: 'stf-2',
      empCode: 'EMP-02',
      deviceUserId: '102',
      name: 'Meena',
      phone: '9000033344',
      shopId: 'shop-2',
      role: 'Manager',
      shiftId: 'shf-2',
      payType: 'Monthly',
      basePay: 18000,
      fingerEnrolled: true,
      enrolledFingers: 2,
      status: 'Active',
      joinedDate: '2026-12-01'
    }
  ];

  const vendors: AdminVendor[] = [
    { id: 'ven-1', code: 'V1', name: 'Royal Agro', phone: '9888877777', category: 'Grains', totalPurchased: 0, totalPaid: 0, balanceDue: 0 }
  ];

  const oilCan: AdminProduct = {
    id: 'prod-can',
    code: '701',
    name: 'GROUNDNUT OIL CAN',
    tamilName: '',
    category: 'Oils',
    unit: 'Can',
    baseUnitId: 'U-10',
    boxSize: 5,
    packContentQty: 5,
    packContentUnit: 'L',
    purchasePrice: 800,
    mrp: 1000,
    rate: 950,
    wholesaleRate: 920,
    branchRate: 900,
    extraRates: [],
    variants: [],
    currentStock: 10,
    lowStockThreshold: 2,
    centralStock: 20,
    shopStocks: { 'shop-1': 10 },
    barcode: '890100000701',
    taxSlabId: 'TAX-5',
    lastSoldDaysAgo: 0
  };

  const attaBag: AdminProduct = {
    id: 'prod-bag',
    code: '702',
    name: 'ATTA BAG',
    tamilName: '',
    category: 'Flours',
    unit: 'Bag',
    baseUnitId: 'U-07',
    boxSize: 10,
    packContentQty: 10,
    packContentUnit: 'Kg',
    purchasePrice: 400,
    mrp: 550,
    rate: 500,
    wholesaleRate: 480,
    branchRate: 470,
    extraRates: [],
    variants: [],
    currentStock: 5,
    lowStockThreshold: 1,
    centralStock: 10,
    shopStocks: { 'shop-1': 5 },
    barcode: '890100000702',
    taxSlabId: 'TAX-0',
    lastSoldDaysAgo: 0
  };

  const bills: AdminBill[] = [
    {
      id: 'b-day-1',
      billNo: 'SH1-D1',
      shopId: 'shop-1',
      shopName: 'Broadway Store',
      date: '2026-12-28',
      time: '11:00 AM',
      customerCode: 'F1',
      customerName: 'CASH',
      cashier: 'SHOP1',
      itemsCount: 1,
      totalQty: 1,
      categorySummary: 'Oils',
      grossAmount: 1000,
      discountAmount: 0,
      costTotal: 700,
      netAmount: 1000,
      paidAmount: 1000,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-day-2',
      billNo: 'SH1-D2',
      shopId: 'shop-1',
      shopName: 'Broadway Store',
      date: '2026-12-30',
      time: '04:00 PM',
      customerCode: 'F1',
      customerName: 'CASH',
      cashier: 'SHOP1',
      itemsCount: 1,
      totalQty: 1,
      categorySummary: 'Flours',
      grossAmount: 500,
      discountAmount: 0,
      costTotal: 350,
      netAmount: 500,
      paidAmount: 500,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-sh2-1',
      billNo: 'SH2-D2',
      shopId: 'shop-2',
      shopName: 'Anna Nagar Store',
      date: '2026-12-30',
      time: '05:00 PM',
      customerCode: 'F1',
      customerName: 'CASH',
      cashier: 'SHOP2',
      itemsCount: 1,
      totalQty: 2,
      categorySummary: 'Oils',
      grossAmount: 2000,
      discountAmount: 0,
      costTotal: 1500,
      netAmount: 2000,
      paidAmount: 2000,
      pendingAmount: 0,
      paymentMode: 'UPI',
      status: 'Completed',
      saleType: 'Retail'
    }
  ];

  return {
    shops,
    products: [oilCan, attaBag],
    customers: [],
    bills,
    vendors,
    purchases: [],
    expenses: [],
    allocations: [],
    shopTransfers: [],
    salesReturns: [],
    customerPayments: [],
    baseUnits,
    shifts,
    staff,
    attendanceLogs: [],
    staffAdvances: [],
    shopRentConfigs: [],
    shopRentPayments: [],
    ebConfigs: [],
    ebBills: [],
    staffAllocations: [],
    staffSalarySettlements: [],
    stockMovements: [],
    stockBatches: [],
    taxSlabs: [
      { id: 'TAX-0', name: 'Exempt 0%', cgst: 0, sgst: 0, cess: 0, taxClassification: 'EXEMPT' },
      { id: 'TAX-5', name: 'GST 5%', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' }
    ],
    ownerWhatsapp: ''
  };
}

describe('CR-03 Stage 1: Universal UOM & Measurement System', () => {
  it('supports 1 Bag = 10 Kg, 1 Can = 5 L, 1 Tin = 15 Kg & 1 Box = 60 Pcs without hardcoded assumptions', () => {
    const store = buildCr03FixtureStore();
    const units = store.baseUnits!;

    expect(isPackContainerUnit('Tin', units, 'U-11')).toBe(true);
    expect(isPackContainerUnit('Can', units, 'U-10')).toBe(true);
    expect(resolveDefaultPackContentUnit('Can', undefined, units, 'U-10')).toBe('L');
    expect(resolveDefaultPackContentUnit('Tin', undefined, units, 'U-11')).toBe('Kg');

    // 1 Bag = 10 Kg: selling 500 g deducts 0.050 Bag
    const bag500g = validatePosSellingAndBaseQty(500, 'g', 'Bag', 10, undefined, units, 'U-07', 'Kg');
    expect(bag500g.ok).toBe(true);
    expect(bag500g.baseQty).toBe(0.05);

    // 1 Can = 5 L: selling 500 ml deducts 0.100 Can
    const can500ml = validatePosSellingAndBaseQty(500, 'ml', 'Can', 5, undefined, units, 'U-10', 'L');
    expect(can500ml.ok).toBe(true);
    expect(can500ml.baseQty).toBe(0.1);

    // Custom Tin = 15 Kg: 750 g = 0.050 Tin
    const tin750g = validatePosSellingAndBaseQty(750, 'g', 'Tin', 15, undefined, units, 'U-11', 'Kg');
    expect(tin750g.ok).toBe(true);
    expect(tin750g.baseQty).toBe(0.05);

    // 1 Box = 60 Pcs: 15 Pcs = 0.250 Box; fractional 0.5 Pcs rejected
    const box15pcs = validatePosSellingAndBaseQty(15, 'Pcs', 'Box', 60, undefined, units, 'U-06', 'Pcs');
    expect(box15pcs.ok).toBe(true);
    expect(box15pcs.baseQty).toBe(0.25);

    const fracPcs = validatePosSellingAndBaseQty(0.5, 'Pcs', 'Box', 60, undefined, units, 'U-06', 'Pcs');
    expect(fracPcs.ok).toBe(false);
    expect(fracPcs.error).toMatch(/whole numbers/i);
  });

  it('rejects incompatible dimensions and builds dynamic Pack & Loose Pair + presets', () => {
    const store = buildCr03FixtureStore();
    const units = store.baseUnits!;

    // Selling ml against count Box must fail
    const badConvert = validatePosSellingAndBaseQty(100, 'ml', 'Box', 60, undefined, units, 'U-06', 'Pcs');
    expect(badConvert.ok).toBe(false);
    expect(badConvert.error).toMatch(/Incompatible unit conversion/i);

    // Pack & Loose pair honors dynamic unit labels
    const bagPair = buildPackAndLoosePairSpec('Bag', 10, units, 'U-07', 'Kg');
    expect(bagPair.packLabel).toBe('Bag');
    expect(bagPair.looseUnit).toBe('Kg');
    expect(bagPair.looseFactor).toBe(0.1);

    const canPresets = getPresetVariantsForBaseUnit('Can', 5, units, 'U-10', 'L');
    expect(canPresets.some(p => p.unit === 'L' && p.factorToBase === 0.2)).toBe(true);
    expect(canPresets.some(p => p.unit === 'ml')).toBe(true);

    const compatForCan = getCompatibleUnits('Can', units, 'U-10', 'L');
    expect(compatForCan).toContain('L');
    expect(compatForCan).toContain('ml');
    expect(compatForCan).not.toContain('Pcs');
  });

  it('preserves ambiguous legacy records for owner review while normalizing new count containers cleanly', () => {
    const store = buildCr03FixtureStore();
    const units = store.baseUnits!;

    const ambiguousLegacy: AdminProduct = {
      id: 'prod-legacy-ambig',
      code: '799',
      name: 'LEGACY THANIYA BAG',
      tamilName: '',
      category: 'Spices',
      unit: 'Bag',
      boxSize: 10,
      purchasePrice: 500,
      mrp: 650,
      rate: 600,
      wholesaleRate: 580,
      branchRate: 560,
      extraRates: [],
      variants: [
        { id: 'v-l1', code: '799-S1', label: '1 Kg', unit: 'Kg', factorToBase: 0.1, mrp: 65, rate: 60, wholesaleRate: 58, branchRate: 56 }
      ],
      currentStock: 10,
      lowStockThreshold: 1,
      centralStock: 5,
      shopStocks: { 'shop-1': 10 },
      barcode: '890100000799',
      taxSlabId: 'TAX-0',
      lastSoldDaysAgo: 0
    };
    const diag = detectAmbiguousUomProduct(ambiguousLegacy, units);
    expect(diag.isAmbiguous).toBe(true);
    expect(diag.reasons.length).toBeGreaterThan(0);

    // Explicit Pack Content resolves ambiguity
    const resolvedBag = { ...ambiguousLegacy, packContentUnit: 'Kg', packContentQty: 10 };
    expect(detectAmbiguousUomProduct(resolvedBag, units).isAmbiguous).toBe(false);

    // Auto-normalize target for Box + Piece loose sub-masters uses dynamic count unit ('Pcs')
    const boxTarget = resolveAutoNormalizeTargetUnit({
      unit: 'Box',
      boxSize: 60,
      variants: [
        { id: 'v1', code: 'B-1', label: 'Piece', unit: 'Pcs', factorToBase: 0.016667, mrp: 10, rate: 9, wholesaleRate: 8, branchRate: 8 }
      ],
      packContentUnit: 'Pcs',
      baseUnits: units
    });
    expect(boxTarget).toBe('Pcs');

    const conv = convertPackContainerToCanonicalUnit({
      unit: 'Box',
      boxSize: 60,
      centralStock: 10,
      purchasePrice: 600,
      lowStockThreshold: 2,
      variants: [{ id: 'v1', code: 'B-1', label: 'Box', unit: 'Box', factorToBase: 1, mrp: 720, rate: 680, wholesaleRate: 650, branchRate: 640 }],
      packContentUnit: 'Pcs',
      baseUnits: units
    });
    expect(conv.unit).toBe('Pcs');
    expect(conv.centralStock).toBe(600);
    expect(conv.purchasePrice).toBe(10);

    // Purchase receiving on Bag = 10 Kg supports both Bag & Kg receiving units
    const recvOpts = getReceivingUnitOptions(store.products[1], units);
    expect(recvOpts.some(o => o.unit === 'Bag' && o.factorToBase === 1)).toBe(true);
    expect(recvOpts.some(o => o.unit === 'Kg' && Math.abs(o.factorToBase - 0.1) < 1e-6)).toBe(true);
    const purPrev = computePurchaseReceivingPreview({
      product: store.products[1],
      vendor: store.vendors[0],
      shops: store.shops,
      baseUnits: units,
      targetLocation: 'shop-1',
      qtyInput: 20,
      selectedUnit: 'Kg',
      costPerSelectedUnitInput: 42,
      paidAmountInput: 840
    });
    expect(purPrev.ok).toBe(true);
    expect(purPrev.totalUnitsAdded).toBe(2); // 20 Kg = 2.000 Bag

    const purCommit = applyPurchaseReceivingToStore(store, {
      product: store.products[1],
      vendor: store.vendors[0],
      preview: purPrev,
      paymentMode: 'CASH',
      invoiceNo: 'PINV-CR03-1',
      date: '2026-12-30',
      operationId: 'op-cr03-pur-1',
      actor: 'ADMIN'
    });
    const updatedBag = purCommit.nextStore.products.find(p => p.id === 'prod-bag')!;
    expect(updatedBag.shopStocks['shop-1']).toBe(7); // 5 + 2 Bag

    // Ratio accuracy check for Bag + format breakdown + custom count unit Bottle splitting from Box
    const ratio = getUnitFactorRatio('Kg', 'Bag', 10, units, 'U-07', 'Kg');
    expect(ratio.num).toBe(1);
    expect(ratio.den).toBe(10);
    const customBottleUnits = [...units, { id: 'U-98', code: 'U-98', name: 'Bottle', semanticType: 'count' as const, description: 'Bottle' }];
    const bottleRatio = getUnitFactorRatio('Bottle', 'Box', 12, customBottleUnits);
    expect(bottleRatio.num).toBe(1);
    expect(bottleRatio.den).toBe(12);
    const fmt = formatPackAndPiecesBreakdown(5, 'Bag', 10, 'Bag', 'Kg');
    expect(fmt.breakdown).toContain('Kg');
  });
});

describe('CR-03 Stage 2: Acceptance Corrections (REP-01, INV-01, AUD-01, UX-01)', () => {
  it('computes single-day Z-Report reconciliation isolated by selected date and shop (REP-01)', () => {
    const store = buildCr03FixtureStore();
    const zDec30 = computeDayEndCashReconciliation(store, '2026-12-30', 'shop-1');
    const zDec28 = computeDayEndCashReconciliation(store, '2026-12-28', 'shop-1');
    expect(zDec30.todayBillCount).toBe(1);
    expect(zDec30.todayTotalSales).toBe(500);
    expect(zDec28.todayBillCount).toBe(1);
    expect(zDec28.todayTotalSales).toBe(1000);
  });

  it('creates explicit OPEN-... opening stock lot and movement without fabricating purchases (INV-01)', () => {
    const store = buildCr03FixtureStore();
    const open = buildOpeningStockBatchAndMovement({
      product: store.products[0],
      locationId: 'shop-1',
      qty: 4,
      actor: 'ADMIN',
      dateIso: '2026-12-30'
    });
    expect(open).not.toBeNull();
    expect(open!.batch.batchNo).toMatch(/^OPEN-20261230-701-/);
    expect(open!.movement.movementType).toBe('OPENING_STOCK');
    expect(open!.movement.referenceId).toBe(open!.batch.batchNo);
  });
});

describe('CR-03 Stages 3 & 4: Configurable Rent, EB Tariff, Expense Reversal, Salary & Profitability Matrix', () => {
  it('enforces HQ Admin-only monthly shop rent approval, duplicate-month guard & single expense recognition', () => {
    const store = buildCr03FixtureStore();
    const cashierAttempt = buildShopRentPaymentTransaction({
      store,
      shopId: 'shop-1',
      shopName: 'Broadway Store',
      billingMonth: '2026-12',
      dueDate: '2026-12-05',
      dueAmount: 18000,
      paidAmount: 18000,
      paidDate: '2026-12-05',
      paymentMethod: 'BANK',
      approvedBy: 'SHOP1',
      isHqAdmin: false,
      operationId: 'op-rent-unauth'
    });
    expect(cashierAttempt.ok).toBe(false);

    const adminPay = buildShopRentPaymentTransaction({
      store,
      shopId: 'shop-1',
      shopName: 'Broadway Store',
      billingMonth: '2026-12',
      dueDate: '2026-12-05',
      dueAmount: 18000,
      paidAmount: 18000,
      paidDate: '2026-12-05',
      paymentMethod: 'BANK',
      approvedBy: 'ADMIN',
      isHqAdmin: true,
      operationId: 'op-rent-1'
    });
    expect(adminPay.ok).toBe(true);
    if (!adminPay.ok) return;

    const withRent: AdminStoreData = {
      ...store,
      shopRentPayments: [adminPay.payment],
      expenses: [adminPay.expense]
    };
    const dupMonth = buildShopRentPaymentTransaction({
      store: withRent,
      shopId: 'shop-1',
      shopName: 'Broadway Store',
      billingMonth: '2026-12',
      dueDate: '2026-12-05',
      dueAmount: 18000,
      paidAmount: 18000,
      paidDate: '2026-12-06',
      paymentMethod: 'CASH',
      approvedBy: 'ADMIN',
      isHqAdmin: true,
      operationId: 'op-rent-2'
    });
    expect(dupMonth.ok).toBe(false);
  });

  it('computes dynamic Flat and Slab EB bills with zero hardcoded statutory tariffs and rejects invalid readings/slabs', () => {
    const template = buildEditableEbTemplate('shop-1');
    expect(template.flatRatePerUnit).toBe(0);
    expect(template.slabs).toEqual([]);

    const slabCfg = {
      ...template,
      tariffName: 'LT-V Commercial Custom',
      tariffType: 'Slab' as const,
      slabs: [
        { fromUnit: 0, toUnit: 100, ratePerUnit: 5 },
        { fromUnit: 100, toUnit: 300, ratePerUnit: 7 },
        { fromUnit: 300, toUnit: null, ratePerUnit: 9 }
      ],
      fixedMonthlyCharge: 150,
      dutyPercent: 5,
      additionalSurcharge: 40
    };
    expect(validateEbConfig(slabCfg).ok).toBe(true);

    // 350 units: 100*5=500 + 200*7=1400 + 50*9=450 => energy=2350, fixed=150, duty=5%*(2350+150)=125, surcharge=40 => total=2665
    const ebPaid = buildEbBillAndOptionalExpense({
      shopId: 'shop-1',
      shopName: 'Broadway Store',
      config: slabCfg,
      billingMonth: '2026-12',
      billNumber: 'EB-SH1-DEC',
      readingDate: '2026-12-30',
      previousReading: 1000,
      currentReading: 1350,
      paymentStatus: 'Paid',
      paidDate: '2026-12-30',
      paymentMethod: 'BANK',
      approvedBy: 'SHOP1',
      operationId: 'op-eb-1'
    });
    expect(ebPaid.ok).toBe(true);
    if (!ebPaid.ok) return;
    expect(ebPaid.ebBill.unitsConsumed).toBe(350);
    expect(ebPaid.ebBill.energyCharges).toBe(2350);
    expect(ebPaid.ebBill.dutyAmount).toBe(125);
    expect(ebPaid.ebBill.totalBillAmount).toBe(2665);
    expect(ebPaid.expense?.category).toBe('Electricity (EB)');

    // Reject negative meter progression & overlapping slabs
    const badReading = calculateEbBillBreakdown({ previousReading: 500, currentReading: 450, config: slabCfg });
    expect(badReading.ok).toBe(false);
    const badSlabs = validateEbConfig({
      ...slabCfg,
      slabs: [
        { fromUnit: 0, toUnit: 150, ratePerUnit: 5 },
        { fromUnit: 100, toUnit: null, ratePerUnit: 7 }
      ]
    });
    expect(badSlabs.ok).toBe(false);
  });

  it('reverses expenses with audit trail, avoids salary advance double-counting, and computes Shop Profitability Matrix', () => {
    const base = buildCr03FixtureStore();
    const advExp: AdminExpense = {
      id: 'exp-adv-1',
      date: '2026-12-10',
      title: 'Advance — Karthik',
      category: 'Staff Salary Advance',
      shopId: 'shop-1',
      amount: 3000,
      status: 'Recognized',
      sourceModule: 'STAFF_ADVANCE'
    };
    const otherExp: AdminExpense = {
      id: 'exp-other-1',
      date: '2026-12-20',
      title: 'Tea & Cleaning',
      category: 'Shop Maintenance',
      shopId: 'shop-1',
      amount: 200,
      status: 'Recognized',
      sourceModule: 'MANUAL'
    };
    const wrongExp: AdminExpense = {
      id: 'exp-wrong-1',
      date: '2026-12-22',
      title: 'Duplicate Freight',
      category: 'Transport & Freight',
      shopId: 'shop-1',
      amount: 999,
      status: 'Recognized',
      sourceModule: 'MANUAL'
    };
    const reversed = buildExpenseReversal({ expense: wrongExp, reason: 'Entered twice by mistake', actor: 'ADMIN' });
    expect(reversed.ok).toBe(true);
    if (!reversed.ok) return;
    expect(isExpenseRecognized(reversed.reversedExpense)).toBe(false);

    const withAdv: AdminStoreData = {
      ...base,
      staffAdvances: [
        {
          id: 'adv-1',
          date: '2026-12-10',
          staffId: 'stf-1',
          staffName: 'Karthik',
          shopId: 'shop-1',
          amount: 3000,
          method: 'CASH',
          note: 'Mid-month advance',
          expenseId: 'exp-adv-1',
          expensePosted: true
        }
      ],
      expenses: [advExp, otherExp, reversed.reversedExpense]
    };

    const payroll = computeStaffMonthlyPayroll(withAdv, withAdv.staff![0], '2026-12');
    expect(payroll.grossEarned).toBe(15000);
    expect(payroll.advancesDeducted).toBe(3000);
    expect(payroll.advancesAlreadyExpensed).toBe(3000);
    expect(payroll.netPayable).toBe(12000);
    expect(payroll.incrementalExpenseToRecognize).toBe(12000);

    const settled = buildSalarySettlementTransaction({
      store: withAdv,
      member: withAdv.staff![0],
      billingMonth: '2026-12',
      paidDate: '2026-12-31',
      paymentMethod: 'BANK',
      approvedBy: 'ADMIN',
      isHqAdmin: true,
      operationId: 'op-sal-1'
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.expense?.amount).toBe(12000); // 3000 advance + 12000 settlement = 15000 total!

    // Shop 1 bills in Dec 2026: netSales = 1500 (1000+500), COGS = 1050 (700+350), Gross Margin = 450
    // Recognized expenses = 3000 + 200 + 12000 = 15200 (reversed ₹999 excluded!)
    const finalStore: AdminStoreData = {
      ...withAdv,
      expenses: [...withAdv.expenses, settled.expense!]
    };
    const matrix = computeShopProfitabilityMatrix(finalStore, '2026-12-01', '2026-12-31');
    const rowSh1 = matrix.rows.find(r => r.shopId === 'shop-1')!;
    expect(rowSh1.netSales).toBe(1500);
    expect(rowSh1.cogs).toBe(1050);
    expect(rowSh1.grossMargin).toBe(450);
    expect(rowSh1.salaryAndAdvancesExpense).toBe(15000);
    expect(rowSh1.otherExpenses).toBe(200);
    expect(rowSh1.totalRecognizedExpenses).toBe(15200);
    expect(rowSh1.netOperatingProfit).toBe(450 - 15200);
  });
});

describe('CR-03 Stages 5 & 6: Staff Shift Allocation & Shop Manager RBAC', () => {
  it('enforces non-overlapping allocations, supports weekly non-conflicting rosters & resolves effective shift', () => {
    const store = buildCr03FixtureStore();
    const permAlloc: StaffAllocationRecord = {
      id: 'sa-1',
      staffId: 'stf-1',
      staffName: 'Karthik',
      shopId: 'shop-1',
      shiftId: 'shf-1',
      shiftName: '1st Shift',
      allocationType: 'Permanent',
      effectiveFrom: '2026-12-01',
      status: 'Active'
    };
    const overlapAttempt: StaffAllocationRecord = {
      id: 'sa-2',
      staffId: 'stf-1',
      staffName: 'Karthik',
      shopId: 'shop-1',
      shiftId: 'shf-2',
      shiftName: '2nd Shift',
      allocationType: 'Temporary',
      effectiveFrom: '2026-12-10',
      effectiveTo: '2026-12-15',
      status: 'Active'
    };
    const overlapCheck = validateStaffAllocationCandidate([permAlloc], overlapAttempt);
    expect(overlapCheck.ok).toBe(false);

    // Non-overlapping weekly rosters for Sun (0) vs Mon-Sat (1..6) coexist cleanly
    const monSat: StaffAllocationRecord = {
      id: 'sa-w1',
      staffId: 'stf-1',
      shopId: 'shop-1',
      shiftId: 'shf-1',
      allocationType: 'Weekly',
      effectiveFrom: '2026-12-01',
      weekdays: [1, 2, 3, 4, 5, 6],
      status: 'Active'
    };
    const sunOnly: StaffAllocationRecord = {
      id: 'sa-w2',
      staffId: 'stf-1',
      shopId: 'shop-1',
      shiftId: 'shf-2',
      allocationType: 'Weekly',
      effectiveFrom: '2026-12-01',
      weekdays: [0],
      status: 'Active'
    };
    expect(validateStaffAllocationCandidate([monSat], sunOnly).ok).toBe(true);

    const storeWithRosters: AdminStoreData = {
      ...store,
      staffAllocations: [monSat, sunOnly]
    };
    // 2026-12-27 is Sunday -> 2nd Shift; 2026-12-28 is Monday -> 1st Shift
    expect(resolveEffectiveStaffAssignment(storeWithRosters, 'stf-1', '2026-12-27').shiftId).toBe('shf-2');
    expect(resolveEffectiveStaffAssignment(storeWithRosters, 'stf-1', '2026-12-28').shiftId).toBe('shf-1');
  });

  it('strictly distinguishes Cashier vs Shop Manager presets across all 32 permissions', () => {
    const allTrue = createAllPermissions(true);
    expect(Object.keys(allTrue)).toHaveLength(32);

    expect(hasAnyShopManagerPermission(CASHIER_PRESET_PERMISSIONS)).toBe(false);
    expect(inferPosRolePreset(CASHIER_PRESET_PERMISSIONS)).toBe('Cashier');

    expect(hasAnyShopManagerPermission(SHOP_MANAGER_PRESET_PERMISSIONS)).toBe(true);
    expect(inferPosRolePreset(SHOP_MANAGER_PRESET_PERMISSIONS)).toBe('Manager');
    expect(SHOP_MANAGER_PRESET_PERMISSIONS.viewShopStaff).toBe(true);
    expect(SHOP_MANAGER_PRESET_PERMISSIONS.manageShopShifts).toBe(true);
    expect(SHOP_MANAGER_PRESET_PERMISSIONS.viewShopSalary).toBe(true);
    expect(SHOP_MANAGER_PRESET_PERMISSIONS.manageShopExpenses).toBe(true);
    expect(SHOP_MANAGER_PRESET_PERMISSIONS.viewShopRent).toBe(true);
    expect(SHOP_MANAGER_PRESET_PERMISSIONS.viewShopProfit).toBe(true);
  });
});
