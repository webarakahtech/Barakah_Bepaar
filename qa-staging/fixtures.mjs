/**
 * Isolated Synthetic Test Fixtures for Barakah Bepaar v1.20.2 QA Staging.
 * Zero production data, zero real customer/employee PII, and zero hardcoded passwords.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const QA_RUNTIME_SECRETS_FILE = path.resolve(import.meta.dirname, '.qa-runtime.json');

export function loadOrGenerateQaCredentials() {
  const fromEnv = {
    admin: process.env.QA_ADMIN_PASS,
    shop1: process.env.QA_SHOP1_PASS,
    shop2: process.env.QA_SHOP2_PASS,
    staff: process.env.QA_STAFF_PASS
  };
  let saved = {};
  if (fs.existsSync(QA_RUNTIME_SECRETS_FILE)) {
    try {
      saved = JSON.parse(fs.readFileSync(QA_RUNTIME_SECRETS_FILE, 'utf8'));
    } catch {
      saved = {};
    }
  }
  const creds = {
    admin: fromEnv.admin || saved.admin || `QaAdm-${crypto.randomBytes(6).toString('hex')}`,
    shop1: fromEnv.shop1 || saved.shop1 || `QaSh1-${crypto.randomBytes(6).toString('hex')}`,
    shop2: fromEnv.shop2 || saved.shop2 || `QaSh2-${crypto.randomBytes(6).toString('hex')}`,
    staff: fromEnv.staff || saved.staff || `QaStf-${crypto.randomBytes(6).toString('hex')}`
  };
  if (!fromEnv.admin || !saved.admin) {
    fs.writeFileSync(QA_RUNTIME_SECRETS_FILE, JSON.stringify(creds, null, 2), 'utf8');
  }
  return creds;
}

export function buildQaFixtures() {
  const today = new Date().toISOString().slice(0, 10);
  const creds = loadOrGenerateQaCredentials();

  const shops = [
    { id: 'shop-1', code: 'SH1', name: 'QA Store 1', location: 'Staging Zone A', phone: '9000000001', gstin: '33QA00000001Z1', cashierUsername: 'QASHOP1', status: 'Active', createdAt: today },
    { id: 'shop-2', code: 'SH2', name: 'QA Store 2', location: 'Staging Zone B', phone: '9000000002', gstin: '33QA00000002Z2', cashierUsername: 'QASHOP2', status: 'Active', createdAt: today },
    { id: 'shop-3', code: 'SH3', name: 'QA Store 3', location: 'Staging Zone C', phone: '9000000003', gstin: '33QA00000003Z3', cashierUsername: 'QASHOP3', status: 'Active', createdAt: today },
    { id: 'shop-4', code: 'SH4', name: 'QA Inactive Shop', location: 'Closed Zone', phone: '9000000004', gstin: '', cashierUsername: 'QASHOP4', status: 'Inactive', createdAt: today }
  ];

  const categories = [
    { id: 'cat-qa-1', code: 'QC01', name: 'QA Groceries', tamilName: 'QA மளிகை', description: 'Synthetic QA category' },
    { id: 'cat-qa-2', code: 'QC02', name: 'QA Personal Care', tamilName: 'QA சுய பராமரிப்பு', description: 'Synthetic QA category' }
  ];

  const taxSlabs = [
    { id: 'T0', name: 'Exempt 0%', cgst: 0, sgst: 0, cess: 0, taxClassification: 'EXEMPT' },
    { id: 'T1', name: 'GST 5% (2.5% + 2.5%)', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' }
  ];

  const products = [
    {
      id: 'qa-count-60',
      code: '9101',
      name: 'QA-COUNT-60',
      tamilName: 'QA எண்ணிக்கை 60',
      category: 'QA Personal Care',
      unit: 'Nos',
      boxSize: 60,
      purchasePrice: 24,
      mrp: 30,
      rate: 30,
      wholesaleRate: 28,
      branchRate: 29,
      extraRates: [],
      variants: [
        { id: 'qa-c60-box', code: '9101-S1', label: 'QA-COUNT-60 Box', unit: 'Box', factorToBase: 60, stockMode: 'master', mrp: 1650, rate: 1650, wholesaleRate: 1600, branchRate: 1620, archived: false },
        { id: 'qa-c60-pcs', code: '9101-S2', label: 'QA-COUNT-60 PCS', unit: 'Nos', factorToBase: 1, stockMode: 'master', mrp: 30, rate: 30, wholesaleRate: 28, branchRate: 29, archived: false }
      ],
      shopRates: {},
      currentStock: 0,
      lowStockThreshold: 30,
      centralStock: 600,
      shopStocks: {},
      barcode: '8909900009101',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-count-20',
      code: '9102',
      name: 'QA-COUNT-20',
      tamilName: 'QA எண்ணிக்கை 20',
      category: 'QA Groceries',
      unit: 'Nos',
      boxSize: 20,
      purchasePrice: 35,
      mrp: 45,
      rate: 44,
      wholesaleRate: 40,
      branchRate: 42,
      extraRates: [],
      variants: [
        { id: 'qa-c20-box', code: '9102-S1', label: 'QA-COUNT-20 Box', unit: 'Box', factorToBase: 20, stockMode: 'master', mrp: 880, rate: 880, wholesaleRate: 800, branchRate: 840, archived: false },
        { id: 'qa-c20-pcs', code: '9102-S2', label: 'QA-COUNT-20 PCS', unit: 'Nos', factorToBase: 1, stockMode: 'master', mrp: 45, rate: 44, wholesaleRate: 40, branchRate: 42, archived: false }
      ],
      shopRates: {},
      currentStock: 0,
      lowStockThreshold: 10,
      centralStock: 120,
      shopStocks: {},
      barcode: '8909900009102',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-weight-50',
      code: '9103',
      name: 'QA-WEIGHT-50',
      tamilName: 'QA எடை 50',
      category: 'QA Groceries',
      unit: 'Kg',
      boxSize: 50,
      purchasePrice: 140,
      mrp: 185,
      rate: 180,
      wholesaleRate: 170,
      branchRate: 175,
      extraRates: [],
      variants: [
        { id: 'qa-w50-bag', code: '9103-S1', label: 'QA-WEIGHT-50 Bag', unit: 'Bag', factorToBase: 50, stockMode: 'master', mrp: 9000, rate: 9000, wholesaleRate: 8500, branchRate: 8750, archived: false },
        { id: 'qa-w50-kg', code: '9103-S2', label: 'QA-WEIGHT-50 Kg', unit: 'Kg', factorToBase: 1, stockMode: 'master', mrp: 185, rate: 180, wholesaleRate: 170, branchRate: 175, archived: false }
      ],
      shopRates: {},
      currentStock: 0,
      lowStockThreshold: 10,
      centralStock: 100,
      shopStocks: {},
      barcode: '8909900009103',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-weight-25',
      code: '9104',
      name: 'QA-WEIGHT-25',
      tamilName: 'QA பை 25 கிலோ',
      category: 'QA Groceries',
      unit: 'Bag',
      boxSize: 25,
      purchasePrice: 1200,
      mrp: 1500,
      rate: 1450,
      wholesaleRate: 1380,
      branchRate: 1420,
      extraRates: [],
      variants: [
        { id: 'qa-w25-kg', code: '9104-S1', label: 'QA-WEIGHT-25 1Kg', unit: 'Kg', factorToBase: 0.04, stockMode: 'master', mrp: 60, rate: 58, wholesaleRate: 55, branchRate: 57, archived: false }
      ],
      shopRates: {},
      currentStock: 0,
      lowStockThreshold: 1,
      centralStock: 4,
      shopStocks: {},
      barcode: '8909900009104',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-legacy-box',
      code: '9105',
      name: 'QA-LEGACY-BOX',
      tamilName: 'QA பழைய பெட்டி',
      category: 'QA Groceries',
      unit: 'Box',
      boxSize: 60,
      purchasePrice: 1200,
      mrp: 1500,
      rate: 1450,
      wholesaleRate: 1380,
      branchRate: 1400,
      extraRates: [],
      variants: [],
      shopRates: {},
      currentStock: 0,
      lowStockThreshold: 2,
      centralStock: 10,
      shopStocks: {},
      barcode: '8909900009105',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-zero-stock',
      code: '9106',
      name: 'QA-ZERO-STOCK',
      tamilName: 'QA இருப்பு இல்லை',
      category: 'QA Groceries',
      unit: 'Nos',
      boxSize: 1,
      purchasePrice: 40,
      mrp: 50,
      rate: 50,
      wholesaleRate: 45,
      branchRate: 48,
      extraRates: [],
      variants: [],
      shopRates: {},
      currentStock: 0,
      lowStockThreshold: 5,
      centralStock: 0,
      shopStocks: {},
      barcode: '8909900009106',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-price-floor',
      code: '9107',
      name: 'QA-PRICE-FLOOR',
      tamilName: 'QA விலை வரம்பு',
      category: 'QA Groceries',
      unit: 'Nos',
      boxSize: 1,
      purchasePrice: 120,
      mrp: 200,
      rate: 180,
      wholesaleRate: 160,
      branchRate: 170,
      extraRates: [],
      variants: [],
      shopRates: {
        'shop-1': { '__base__': 185 }
      },
      currentStock: 20,
      lowStockThreshold: 5,
      centralStock: 50,
      shopStocks: { 'shop-1': 20 },
      barcode: '8909900009107',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-offer',
      code: '9108',
      name: 'QA-OFFER',
      tamilName: 'QA சலுகை',
      category: 'QA Personal Care',
      unit: 'Nos',
      boxSize: 1,
      purchasePrice: 40,
      mrp: 60,
      rate: 55,
      wholesaleRate: 50,
      branchRate: 52,
      extraRates: [],
      variants: [],
      shopRates: {},
      currentStock: 20,
      lowStockThreshold: 5,
      centralStock: 40,
      shopStocks: { 'shop-1': 20 },
      barcode: '8909900009108',
      taxSlabId: 'T0',
      lastSoldDaysAgo: 0
    },
    {
      id: 'qa-manjal-kombu',
      code: '9109',
      name: 'QA-MANJAL-KOMBU',
      tamilName: 'மஞ்சள் கொம்பு',
      category: 'QA Groceries',
      unit: 'Kg',
      boxSize: 50,
      purchasePrice: 0.78,
      mrp: 1.1,
      rate: 1.0,
      wholesaleRate: 1.0,
      branchRate: 1.0,
      extraRates: [],
      variants: [],
      shopRates: {},
      currentStock: 18,
      lowStockThreshold: 5,
      centralStock: 200,
      shopStocks: { 'shop-1': 18 },
      barcode: '8909900009109',
      taxSlabId: 'T1',
      lastSoldDaysAgo: 0
    }
  ];

  const allPerms = {
    companyInformation: true, userInformation: true, configuration: true, denomination: true,
    receiptInformation: true, salesReturnInformation: true, itemGroupCreation: true,
    itemInformation: true, customerInformation: true, purchaseInformation: true,
    purchaseReturnInformation: true, voucherInformation: true, salesInformation: true,
    salesOrder: true, deliveryNote: true, closingStock: true, stockUpdate: true, stockConvertor: true,
    viewShopStaff: true, manageShopShifts: true, viewShopSalary: true,
    manageShopExpenses: true, viewShopRent: true, viewShopProfit: true
  };
  const cashierPerms = {
    companyInformation: false, userInformation: false, configuration: false, denomination: true,
    receiptInformation: true, salesReturnInformation: true, itemGroupCreation: false,
    itemInformation: false, addCustomer: true, customerInformation: true, purchaseInformation: false,
    purchaseReturnInformation: false, voucherInformation: false, salesInformation: true,
    salesOrder: true, deliveryNote: true, closingStock: true, stockUpdate: true, stockConvertor: false,
    viewShopStaff: false, manageShopShifts: false, viewShopSalary: false,
    manageShopExpenses: false, viewShopRent: false, viewShopProfit: false
  };
  const restrictedPerms = {
    companyInformation: false, userInformation: false, configuration: false, denomination: false,
    receiptInformation: false, salesReturnInformation: false, itemGroupCreation: false,
    itemInformation: false, customerInformation: false, purchaseInformation: false,
    purchaseReturnInformation: false, voucherInformation: false, salesInformation: true,
    salesOrder: false, deliveryNote: false, closingStock: false, stockUpdate: false, stockConvertor: false,
    viewShopStaff: false, manageShopShifts: false, viewShopSalary: false,
    manageShopExpenses: false, viewShopRent: false, viewShopProfit: false
  };

  const users = [
    { username: 'QAADMIN', password: creds.admin, level: 'Administrator', shopId: 'shop-1', permissions: allPerms },
    { username: 'QASHOP1', password: creds.shop1, level: 'User', shopId: 'shop-1', permissions: cashierPerms },
    { username: 'QASHOP2', password: creds.shop2, level: 'User', shopId: 'shop-2', permissions: cashierPerms },
    { username: 'QASTAFF', password: creds.staff, level: 'User', shopId: 'shop-1', permissions: restrictedPerms }
  ];

  const store = {
    shops,
    products,
    customers: [
      { code: 'F1', name: 'QA Walk-in Customer', tamilName: '', phone1: '', balance: 0, points: 0, customerType: 'Retail', creditLimit: 0, totalOrders: 0, totalSpent: 0 },
      { code: 'QACUST1', name: 'QA Credit Buyer', tamilName: '', phone1: '9000090001', balance: 0, points: 10, customerType: 'Wholesale', creditLimit: 25000, totalOrders: 0, totalSpent: 0 }
    ],
    bills: [],
    vendors: [
      { id: 'v-qa-1', code: 'QAV01', name: 'QA Synthetic Supplier', phone: '9000000111', category: 'QA Groceries', totalPurchased: 0, totalPaid: 0, balanceDue: 0 }
    ],
    purchases: [],
    expenses: [],
    allocations: [],
    shopTransfers: [],
    salesReturns: [],
    customerPayments: [],
    categories,
    baseUnits: [
      { id: 'bu-nos', name: 'Nos', shortLabel: 'Nos' },
      { id: 'bu-kg', name: 'Kg', shortLabel: 'Kg' },
      { id: 'bu-box', name: 'Box', shortLabel: 'Box' },
      { id: 'bu-bag', name: 'Bag', shortLabel: 'Bag' }
    ],
    taxSlabs,
    company: {
      name: 'Barakah Bepaar [QA STAGING]',
      address: 'Isolated Staging Test Harness - Zero Production Data',
      phone: '0000000000',
      gstin: '33QA00000000Z0',
      financialYear: '2026-2027'
    },
    purchaseReturns: [],
    vendorPayments: [],
    denominationLogs: [],
    shifts: [
      { id: 'shf-1', name: '1st Shift', startTime: '09:00', endTime: '17:00', graceMinutes: 15, halfDayMinutes: 240, overtimeMultiplier: 1.5 },
      { id: 'shf-2', name: '2nd Shift', startTime: '14:00', endTime: '22:00', graceMinutes: 15, halfDayMinutes: 240, overtimeMultiplier: 1.5 }
    ],
    staff: [],
    attendanceLogs: [],
    staffAdvances: [],
    shopRentConfigs: [],
    shopRentPayments: [],
    ebConfigs: [],
    ebBills: [],
    staffAllocations: [],
    staffSalarySettlements: [],
    purchaseOrders: [],
    ewmBins: [],
    stockBatches: [],
    warehouseTasks: [],
    salesOrders: [],
    schemes: [
      {
        id: 'sch-qa-offer',
        name: 'QA Min Qty 20% Off',
        type: 'MIN_QTY_DISCOUNT',
        productCode: '9108',
        buyQty: 2,
        discountPct: 20,
        active: true
      }
    ],
    loyaltyEarnPer100: 1,
    ownerWhatsapp: ''
  };

  return {
    users,
    sessions: {},
    store,
    shopStockBalances: { 'shop-1:qa-price-floor': 20, 'shop-1:qa-offer': 20, 'shop-1:qa-manjal-kombu': 18 },
    stockMovements: [],
    adminAuditLogs: []
  };
}
