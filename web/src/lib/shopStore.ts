import { SEED_PRODUCTS, SEED_CUSTOMERS } from '../data/seedData';
import { BillEditEntry, Customer, Invoice, InvoiceTaxClassification, PaymentSplitBreakdown, Product, TaxClassification, UpiSlotId } from '../types';
import {
  AdminDeltaAction,
  ApiError,
  BARAKAH_AUTH_REQUIRED_EVENT,
  getApiSessionIdentity,
  getApiToken,
  markAuthRevalidationNeeded,
  recordPosEventToApi,
  sendAdminDeltaToApi
} from './apiClient';
import {
  acknowledgeQueuedDeltaOp,
  bumpLocalStoreEpoch,
  enqueueAdminDeltaOp,
  enqueueBillForSync,
  generateOperationId,
  isAuthRequired,
  setPersistedStoreRevision,
  syncOfflineData,
  updateQueuedDeltaOpStatus
} from './offlineSync';
import {
  UomDefinitionLike,
  addStock3,
  ALL_BASE_UNITS,
  fromMilliUnits,
  generateSubMasterBarcode,
  generateUniqueSubMasterCode,
  getCompatibleUnits,
  getUnitFactorToBase,
  getUomFamily,
  inferUomMetadata,
  isDiscreteSellingUnit,
  resolveUomDefinition,
  roundStock3,
  subStock3,
  sumShopStocks,
  toMilliUnits,
  validatePosSellingAndBaseQty
} from './uom';
import { roundRate6 } from './posBillingHelpers';

export interface ShopProfile {
  id: string;
  code: string;
  name: string;
  location: string;
  phone: string;
  gstin: string;
  cashierUsername: string;
  status: 'Active' | 'Inactive';
  createdAt: string;
  biometricDriver?: 'RD_SERVICE' | 'SECU_GEN' | 'ESSL_AGENT' | 'WEBAUTHN_WINDOWS';
  biometricDeviceUrl?: string;
}

export interface ProductRateTier {
  id: string;
  label: string; // e.g. 'Retail (1 Kg)', 'Wholesale (Box 40)', 'Branch Rate', 'Bulk 5 Kg'
  rate: number;
  unitNote?: string;
}

export interface ProductVariant {
  id: string;
  code?: string;          // Globally unique Sub-Master code across products & sub-masters
  label: string;          // Customizable Sub-Master name (e.g. '250g Manjal', '500g Manjal')
  tamilLabel?: string;
  barcode?: string;
  unit: string;           // 'Kg' | 'g' | 'L' | 'ml' | 'Nos' | 'Pack' | 'Box' | 'Bag' | 'Dozen'
  factorToBase: number;   // Deduction multiplier in parent base unit (e.g. 0.25 for 250g when base is Kg)
  stockMode?: 'master' | 'independent';
  archived?: boolean;     // Soft-archive flag so historical bills/reports remain intact
  mrp: number;
  rate: number;           // HQ Base Retail Rate (floor for Shop prices)
  wholesaleRate?: number;
  branchRate?: number;
  taxSlabId?: string;
  centralStock?: number;
  shopStocks?: Record<string, number>;
}

export interface AdminProduct {
  id: string;
  code: string;
  name: string;
  tamilName: string;
  category: string;
  unit: string; // 'Kg' | 'g' | 'L' | 'ml' | 'Nos' | 'Box' | 'Bag' | 'Pack' | 'Dozen' | custom
  boxSize: number; // e.g., 10 Kg per bag, 60 pcs per box, 1 for loose
  packContentQty?: number;
  packContentUnit?: string;
  packContentUnitId?: string;
  uomConfigStatus?: 'resolved' | 'ambiguous_review';
  uomConfigNote?: string;
  purchasePrice: number;
  mrp: number;
  rate: number; // HQ Base Retail Selling Price (floor for Shop overrides)
  wholesaleRate: number;
  branchRate: number;
  extraRates: ProductRateTier[];
  variants?: ProductVariant[];
  shopRates?: Record<string, Record<string, number>>; // shopRates[shopId][subMasterId | '__base__'] >= HQ rate
  currentStock: number; // Total distributed All-Shop Stock (sum of shopStocks)
  lowStockThreshold: number;
  centralStock: number; // Strictly HQ Warehouse Stock
  shopStocks: Record<string, number>; // shopId -> qty (3 decimal precision)
  barcode: string;
  baseUnitId?: string;
  taxSlabId?: string;
  hsnCode?: string;
  defaultVendorId?: string;
  defaultVendorName?: string;
  isDecimal?: boolean;
  isRateAlter?: boolean;
  isWeighingMachine?: boolean;
  supplier?: string;
  extraBarcodes?: { barcode: string; prate: string; mrp: string; rate: string }[];
  lastSoldDaysAgo: number;
}

export interface AdminBillLineItem {
  productId: string;
  baseProductId?: string;
  shopId?: string;
  variantId?: string;
  variantLabel?: string;
  unit?: string;
  factorToBase?: number;
  baseQtyDeducted?: number;
  stockMode?: 'master' | 'independent';
  hqBaseRate?: number;
  promoNote?: string;
  hsnCode?: string;
  taxSlabId?: string;
  taxPercent?: number;
  cgstRate?: number;
  sgstRate?: number;
  cessRate?: number;
  taxRate?: number;
  taxClassification?: TaxClassification;
  cgstAmount?: number;
  sgstAmount?: number;
  cessPercent?: number;
  cessAmount?: number;
  code: string;
  name: string;
  qty: number;
  rate: number;
  cost: number;
  total: number;
}

export interface AdminBill {
  id: string;
  billNo: string;
  shopId: string;
  shopName: string;
  date: string; // YYYY-MM-DD
  time: string;
  customerCode: string;
  customerName: string;
  customerPhone?: string;
  cashier: string;
  itemsCount: number;
  totalQty: number;
  categorySummary: string;
  grossAmount: number;
  discountAmount: number;
  deliveryCharge?: number;
  miscAmount?: number;
  cardSurchargePercent?: number;
  cardSurchargeAmount?: number;
  taxAmount?: number;
  cessAmount?: number;
  pointsRedeemed?: number;
  isGstBill?: boolean;
  taxClassification?: InvoiceTaxClassification;
  costTotal: number;
  roundOff?: number;
  netAmount: number;
  paidAmount: number;
  pendingAmount: number;
  paymentMode: 'CASH' | 'UPI' | 'CARD' | 'SPLIT' | 'CREDIT';
  upiSlot?: UpiSlotId;
  upiLabel?: string;
  paymentBreakdown?: PaymentSplitBreakdown;
  status: 'Completed' | 'Credit Pending' | 'Cancelled';
  saleType: 'Retail' | 'Wholesale';
  syncStatus?: 'pending' | 'synced' | 'rejected' | 'outcome_unknown';
  syncError?: string;
  syncGeneration?: number;
  payloadHash?: string;
  operationId?: string;
  items?: AdminBillLineItem[];
  isEdited?: boolean;
  editCount?: number;
  approvedEditCount?: number;
  editApprovedAt?: string;
  lastEditedAt?: string;
  lastEditedBy?: string;
  editHistory?: BillEditEntry[];
}

export interface AdminVendor {
  id: string;
  code: string;
  name: string;
  phone: string;
  category: string;
  address?: string;
  pincode?: string;
  email?: string;
  gstin?: string;
  supplierType?: 'Credit' | 'Debit';
  dueDays?: string;
  totalPurchased: number;
  totalPaid: number;
  balanceDue: number;
}

export interface AdminPurchaseEntry {
  id: string;
  invoiceNo: string;
  date: string;
  vendorId: string;
  vendorName: string;
  productId: string;
  productName: string;
  packType: 'Loose' | 'Box' | 'Bag' | string;
  selectedUnit?: string;
  packCount: number;
  unitsPerPack: number;
  totalUnitsAdded: number;
  costPerUnit: number;
  selectedUnitCost?: number;
  subtotalAmount?: number;
  taxAmount?: number;
  otherCharges?: number;
  totalAmount: number;
  paidAmount: number;
  paymentMode?: 'CASH' | 'UPI' | 'BANK' | 'CREDIT';
  paymentStatus?: 'PAID' | 'PARTIAL' | 'CREDIT';
  targetLocation: 'Central' | string; // 'Central' or shopId
  lotNo?: string;
  notes?: string;
  createdBy?: string;
  sourceScreen?: string;
  operationId?: string;
  variantId?: string;
}

export interface StockMovementRecord {
  id: string;
  movementType: string;
  productId: string;
  fromLocation: string;
  toLocation: string;
  qty: number;
  referenceId?: string | null;
  lotNo?: string | null;
  actor: string;
  note: string;
  movementDate?: string;
  createdAt: string;
}

export type ExpenseStatus = 'Recognized' | 'Reversed';

export const STANDARD_EXPENSE_CATEGORIES = [
  'Shop Rent',
  'Electricity (EB)',
  'Staff Salary',
  'Staff Salary Advance',
  'Logistics',
  'Packing & Supplies',
  'Staff Tea & Welfare',
  'Maintenance',
  'Other Expenses'
] as const;

export interface AdminExpense {
  id: string;
  date: string;
  title: string;
  category: string;
  shopId: string;
  amount: number;
  status?: ExpenseStatus;
  sourceModule?: 'MANUAL' | 'SHOP_RENT' | 'EB_BILL' | 'SALARY_SETTLEMENT' | 'STAFF_ADVANCE' | 'POS';
  sourceRefId?: string;
  operationId?: string;
  createdBy?: string;
  updatedBy?: string;
  updatedAt?: string;
  reversalReason?: string;
  paymentMode?: 'CASH' | 'UPI' | 'BANK';
  notes?: string;
}

export function isExpenseRecognized(exp: Pick<AdminExpense, 'status' | 'amount'>): boolean {
  return exp.status !== 'Reversed' && Number(exp.amount || 0) > 0;
}

export interface ShopRentConfig {
  id: string;
  shopId: string;
  landlordName: string;
  landlordPhone?: string;
  monthlyRent: number;
  dueDay: number;
  securityDeposit?: number;
  agreementStartDate?: string;
  notes?: string;
  status: 'Active' | 'Inactive';
  updatedBy?: string;
  updatedAt?: string;
}

export interface ShopRentPaymentRecord {
  id: string;
  shopId: string;
  rentConfigId?: string;
  billingMonth: string; // 'YYYY-MM'
  dueDate: string;
  dueAmount: number;
  paidAmount: number;
  paidDate?: string;
  paymentMethod?: 'CASH' | 'UPI' | 'BANK';
  referenceNo?: string;
  status: 'Pending' | 'Paid';
  approvedBy?: string;
  expenseId?: string;
  operationId?: string;
  notes?: string;
  createdAt: string;
}

export interface EbTariffSlab {
  fromUnit: number;
  toUnit: number | null;
  ratePerUnit: number;
}

export interface EbTariffConfig {
  id: string;
  shopId: string;
  tariffName: string;
  meterNumber?: string;
  tariffType: 'Flat' | 'Slab';
  flatRatePerUnit: number;
  slabs: EbTariffSlab[];
  fixedMonthlyCharge: number;
  dutyPercent: number;
  additionalSurcharge: number;
  updatedBy?: string;
  updatedAt?: string;
}

export interface EbBillRecord {
  id: string;
  shopId: string;
  configId?: string;
  billingMonth: string; // 'YYYY-MM'
  billNumber?: string;
  readingDate: string;
  dueDate?: string;
  previousReading: number;
  currentReading: number;
  unitsConsumed: number;
  energyCharges: number;
  fixedCharges: number;
  dutyAmount: number;
  additionalSurcharge: number;
  totalBillAmount: number;
  slabBreakdown?: { label: string; units: number; rate: number; amount: number }[];
  paymentStatus: 'Pending' | 'Paid';
  paidDate?: string;
  paymentMethod?: 'CASH' | 'UPI' | 'BANK';
  paidAmount?: number;
  expenseId?: string;
  approvedBy?: string;
  operationId?: string;
  notes?: string;
  createdAt: string;
}

export interface StaffSalarySettlement {
  id: string;
  staffId: string;
  staffName: string;
  shopId: string;
  billingMonth: string; // 'YYYY-MM'
  daysPresent: number;
  overtimeMinutes: number;
  grossEarned: number;
  advancesDeducted: number;
  advancesAlreadyExpensed: number;
  netPayablePaid: number;
  expensePostedAmount: number;
  paymentMethod: 'CASH' | 'UPI' | 'BANK';
  paidDate: string;
  approvedBy: string;
  expenseId?: string;
  operationId?: string;
  notes?: string;
  status: 'Settled' | 'Reversed';
  createdAt: string;
}

export interface StaffAllocationRecord {
  id: string;
  staffId: string;
  staffName?: string;
  shopId: string;
  shiftId: string;
  shiftName?: string;
  allocationType: 'Permanent' | 'Effective' | 'Temporary' | 'Weekly';
  effectiveFrom: string;
  effectiveTo?: string;
  weekdays?: number[]; // 0=Sun..6=Sat
  roleAtShop?: string;
  status: 'Active' | 'Ended' | 'Cancelled';
  notes?: string;
  createdBy?: string;
  updatedAt?: string;
  operationId?: string;
}

export interface StockAllocationRecord {
  id: string;
  date: string;
  fromLocation: string;
  toShopId: string;
  toShopName: string;
  productId: string;
  productName: string;
  qty: number;
  unitLabel: string;
  note: string;
}

export interface ShopTransferItem {
  productId: string;
  code: string;
  productName: string;
  qty: number;
  receivedQty?: number;
  unitLabel: string;
  unitRate: number;
  lineValue: number;
  variantId?: string;
  variantLabel?: string;
  displayUnit?: string;
  displayQty?: number;
  displayRate?: number;
  factorToBase?: number;
}

export interface ShopTransferRecord {
  id: string;
  transferNo: string;
  date: string;
  fromShopId: string;
  fromShopName: string;
  toShopId: string;
  toShopName: string;
  productId: string;
  productName: string;
  qty: number;
  unitLabel: string;
  items?: ShopTransferItem[];
  status: 'Dispatched' | 'Received';
  reason: string;
  dispatchedBy?: string;
  dispatchedAt?: string;
  receivedBy?: string;
  receivedAt?: string;
  totalValue?: number;
  paidAmount?: number;
  creditStatus?: 'Credit (Due)' | 'Part-Paid' | 'Settled';
  settlementMode?: 'CASH' | 'UPI' | 'BANK';
  settlementNote?: string;
  settledAt?: string;
}

export interface SalesReturnRecord {
  id: string;
  returnNo: string;
  originalBillNo: string;
  date: string;
  shopId: string;
  shopName: string;
  customerName: string;
  amount: number;
  reason: string;
}

export interface CustomerPaymentRecord {
  id: string;
  date: string;
  time: string;
  customerCode: string;
  customerName: string;
  customerPhone: string;
  billNo: string; // specific bill number or comma-separated bill numbers
  shopId?: string;
  amount: number;
  method: 'CASH' | 'UPI' | 'CARD';
  balanceAfter: number;
  note: string;
  receiptPhase?: 'UPFRONT' | 'RECOVERY';
  receivedBy?: string;
  operationId?: string;
  allocations?: { billNo: string; amount: number }[];
}

export interface AdminCategory {
  id: string;
  code: string;
  name: string;
  tamilName: string;
  description: string;
  pointsPer100?: number;
}

export interface AdminLedgerGroup {
  id: string;
  code: string;
  name: string;
  nature: 'Assets' | 'Liabilities' | 'Income' | 'Expenses';
}

export interface AdminLedgerAccount {
  id: string;
  code: string;
  name: string;
  groupName: string;
  openingValue: number;
  type: 'Debit' | 'Credit' | '';
}

export interface PosVoucherRecord {
  id: string;
  voucherNo: string;
  date: string;
  shopId?: string;
  type: 'Payment' | 'Receipt' | 'Contra' | 'Journal';
  debitLedger: string;
  creditLedger: string;
  amount: number;
  chequeNo?: string;
  note?: string;
}

export interface StockConversionRecord {
  id: string;
  code: string;
  date: string;
  fromProductId: string;
  fromCode: string;
  fromName: string;
  fromQty: number;
  toProductId: string;
  toCode: string;
  toName: string;
  toQty: number;
  shopId?: string;
}

export const DEFAULT_LEDGER_GROUPS: AdminLedgerGroup[] = [
  { id: 'grp-1', code: 'G1', name: 'SUNDRY DEBTORS', nature: 'Assets' },
  { id: 'grp-2', code: 'G2', name: 'SUNDRY CREDITORS', nature: 'Liabilities' },
  { id: 'grp-3', code: 'G3', name: 'CASH-IN-HAND', nature: 'Assets' },
  { id: 'grp-4', code: 'G4', name: 'BANK ACCOUNTS', nature: 'Assets' },
  { id: 'grp-5', code: 'G5', name: 'DIRECT EXPENSES', nature: 'Expenses' },
  { id: 'grp-6', code: 'G6', name: 'INDIRECT INCOME', nature: 'Income' }
];

export interface AdminBaseUnit {
  id: string;
  code: string;
  name: string;
  description: string;
  semanticType?: 'count' | 'weight' | 'volume' | 'pack';
  canonicalCode?: string;
  isDefaultCount?: boolean;
  defaultContentQty?: number;
  defaultContentUnit?: string;
}

export function getAvailableBaseUnits(store?: Pick<AdminStoreData, 'baseUnits'>): string[] {
  const list = store?.baseUnits?.map(u => u.name.trim()).filter(Boolean);
  if (list && list.length > 0) {
    return Array.from(new Set(list));
  }
  return [...ALL_BASE_UNITS];
}

export function getDefaultCountUnitName(store?: Pick<AdminStoreData, 'baseUnits'>): string {
  const units = store?.baseUnits || [];
  const explicit = units.find(u => u.isDefaultCount);
  if (explicit?.name?.trim()) return explicit.name.trim();
  const bySemantic = units.find(u => (u.semanticType || inferUomMetadata(u.name, u.code).semanticType) === 'count');
  if (bySemantic?.name?.trim()) return bySemantic.name.trim();
  return 'Nos';
}

export interface AdminTaxSlab {
  id: string;
  name: string;
  cgst: number;
  sgst: number;
  cess: number;
  taxClassification?: TaxClassification;
}

export interface UpiAccountConfig {
  id: UpiSlotId;
  label: string;
  upiId?: string;
}

export const DEFAULT_UPI_ACCOUNTS: UpiAccountConfig[] = [
  { id: 'UPI_1', label: 'UPI 1 (GPay)', upiId: '' },
  { id: 'UPI_2', label: 'UPI 2 (PhonePe)', upiId: '' },
  { id: 'UPI_3', label: 'UPI 3 (Paytm / Bank)', upiId: '' }
];

export interface CompanyProfile {
  name: string;
  address: string;
  phone: string;
  gstin: string;
  receiptFooter: string;
  upiAccounts?: UpiAccountConfig[];
}

export interface PurchaseReturnRecord {
  id: string;
  returnNo: string;
  originalInvoiceNo: string;
  date: string;
  vendorId: string;
  vendorName: string;
  productId: string;
  productName: string;
  qty: number;
  amount: number;
  reason: string;
}

export interface VendorPaymentRecord {
  id: string;
  date: string;
  vendorId: string;
  vendorName: string;
  purchaseId?: string;
  amount: number;
  method: 'CASH' | 'UPI' | 'BANK';
  paymentPhase?: 'UPFRONT' | 'SETTLEMENT';
  balanceAfter: number;
  note: string;
  createdBy?: string;
  operationId?: string;
}

export interface CashDenominationLog {
  id: string;
  date: string;
  shopId?: string;
  cashier: string;
  notesTotal: number;
  paidIn: number;
  paidOut: number;
  closingNet: number;
  note: string;
}

export interface AdminCustomer extends Customer {
  customerType?: 'Retail' | 'Wholesale';
  billingType?: 'Debit' | 'Credit';
  creditLimit?: number;
  creditDays?: number;
  address?: string;
  area?: string;
  pincode?: string;
  gstin?: string;
  tamilAddress?: string;
  totalOrders?: number;
  totalSpent?: number;
}

export interface StaffShift {
  id: string;
  name: string;
  shopId?: string; // Empty/undefined = global template; otherwise shop-specific shift
  startTime: string; // HH:mm
  endTime: string;   // HH:mm
  graceMinutes: number;
  halfDayMinutes: number;
  overtimeMultiplier: number;
}

export interface StaffMember {
  id: string;
  empCode: string;
  deviceUserId: string;
  name: string;
  phone: string;
  shopId: string;
  role: 'Cashier' | 'Helper' | 'Packer' | 'Delivery' | 'Manager';
  shiftId: string;
  payType: 'Monthly' | 'Daily' | 'Hourly';
  basePay: number;
  fingerEnrolled: boolean;
  enrolledFingers: number;
  biometricCredentialId?: string;
  biometricTemplateHash?: string;
  rfidCardNo?: string;
  pinFallback?: string;
  pinConfigured?: boolean;
  status: 'Active' | 'Inactive';
  joinedDate: string;
}

export interface AttendancePunchRecord {
  id: string;
  staffId: string;
  empCode: string;
  staffName: string;
  shopId: string;
  date: string; // YYYY-MM-DD
  checkIn?: string; // HH:mm
  checkOut?: string; // HH:mm
  method: 'Fingerprint' | 'RFID' | 'PIN' | 'Manual Regularized';
  status: 'Present' | 'Late' | 'Half Day' | 'Absent' | 'Leave';
  lateMinutes: number;
  overtimeMinutes: number;
  note?: string;
}

export interface StaffAdvanceRecord {
  id: string;
  date: string;
  staffId: string;
  staffName: string;
  shopId?: string;
  amount: number;
  method: 'CASH' | 'UPI';
  note: string;
  expenseId?: string;
  expensePosted?: boolean;
}

export interface PurchaseOrderRecord {
  id: string;
  poNumber: string;
  date: string;
  expectedDate: string;
  vendorId: string;
  vendorName: string;
  productId: string;
  productName: string;
  orderedQty: number;
  receivedQty: number;
  unit: string;
  unitCost: number;
  taxRatePct: number;
  totalAmount: number;
  targetLocation: 'Central' | string;
  costCenterCode: string;
  status: 'Ordered' | 'Partial GRN' | 'GRN Completed' | 'Invoiced' | 'Cancelled';
  grnNumber?: string;
  invoiceRef?: string;
  note?: string;
}

export interface WarehouseBin {
  id: string;
  binCode: string;
  zone: 'Receiving' | 'Bulk Rack' | 'Chiller/Cold' | 'Picking Shelf' | 'Dispatch Dock';
  locationId: 'Central' | string;
  capacityUnits: number;
  description: string;
}

export interface StockBatchRecord {
  id: string;
  batchNo: string;
  productId: string;
  productName: string;
  locationId: 'Central' | string;
  binCode: string;
  qty: number;
  unit: string;
  mfgDate?: string;
  expiryDate?: string;
  unitCost: number;
  sourceGrnNo?: string;
  status: 'Active' | 'Expiring Soon' | 'Written Off';
}

export interface WarehouseTaskRecord {
  id: string;
  taskNo: string;
  type: 'Putaway' | 'Picking' | 'Replenishment' | 'Cycle Count' | 'Wastage Write-Off';
  date: string;
  productId: string;
  productName: string;
  qty: number;
  unit: string;
  fromBin: string;
  toBin: string;
  locationId: 'Central' | string;
  referenceDoc?: string;
  varianceQty?: number;
  varianceValue?: number;
  status: 'Pending' | 'Completed';
  completedAt?: string;
  note?: string;
}

export interface SalesOrderRecord {
  id: string;
  orderNo: string;
  date: string;
  shopId: string;
  shopName: string;
  customerCode: string;
  customerName: string;
  items: {
    productId: string;
    code: string;
    name: string;
    qty: number;
    unit: string;
    rate: number;
    cost: number;
    total: number;
  }[];
  totalAmount: number;
  paymentMode: 'CASH' | 'UPI' | 'CARD' | 'CREDIT';
  status: 'Open' | 'Picked (EWM)' | 'Invoiced (PGI)' | 'Cancelled';
  invoiceNo?: string;
  profitCenterCode: string;
  note?: string;
}

export interface CostCenterRecord {
  id: string;
  code: string;
  name: string;
  department: 'Procurement (MM)' | 'Warehouse (EWM)' | 'Retail Store (SD)' | 'Head Office (FI/CO)';
  shopId?: string;
  profitCenterCode: string;
  budgetMonthly: number;
}

export interface FiJournalEntry {
  id: string;
  docNo: string;
  date: string;
  module: 'MM' | 'EWM' | 'SD' | 'FI' | 'CO';
  postingType: string;
  referenceDoc: string;
  debitAccountCode: string;
  debitAccountName: string;
  creditAccountCode: string;
  creditAccountName: string;
  amount: number;
  taxAmount?: number;
  costCenterCode: string;
  profitCenterCode: string;
  narration: string;
  isAuto?: boolean;
}

export interface RetailSchemeRule {
  id: string;
  name: string;
  type: 'BUY_X_GET_Y' | 'CATEGORY_PCT' | 'MIN_QTY_DISCOUNT';
  productCode?: string;
  category?: string;
  buyQty?: number;
  freeQty?: number;
  discountPct?: number;
  validFrom?: string;
  validTo?: string;
  active: boolean;
}

export interface AdminStoreData {
  shops: ShopProfile[];
  products: AdminProduct[];
  customers: AdminCustomer[];
  bills: AdminBill[];
  vendors: AdminVendor[];
  purchases: AdminPurchaseEntry[];
  expenses: AdminExpense[];
  allocations: StockAllocationRecord[];
  shopTransfers?: ShopTransferRecord[];
  salesReturns?: SalesReturnRecord[];
  customerPayments?: CustomerPaymentRecord[];
  categories?: AdminCategory[];
  baseUnits?: AdminBaseUnit[];
  taxSlabs?: AdminTaxSlab[];
  company?: CompanyProfile;
  purchaseReturns?: PurchaseReturnRecord[];
  vendorPayments?: VendorPaymentRecord[];
  denominationLogs?: CashDenominationLog[];
  shifts?: StaffShift[];
  staff?: StaffMember[];
  attendanceLogs?: AttendancePunchRecord[];
  staffAdvances?: StaffAdvanceRecord[];
  shopRentConfigs?: ShopRentConfig[];
  shopRentPayments?: ShopRentPaymentRecord[];
  ebConfigs?: EbTariffConfig[];
  ebBills?: EbBillRecord[];
  staffAllocations?: StaffAllocationRecord[];
  staffSalarySettlements?: StaffSalarySettlement[];
  stockMovements?: StockMovementRecord[];
  purchaseOrders?: PurchaseOrderRecord[];
  ewmBins?: WarehouseBin[];
  stockBatches?: StockBatchRecord[];
  warehouseTasks?: WarehouseTaskRecord[];
  salesOrders?: SalesOrderRecord[];
  costCenters?: CostCenterRecord[];
  journalEntries?: FiJournalEntry[];
  schemes?: RetailSchemeRule[];
  ledgerGroups?: AdminLedgerGroup[];
  ledgers?: AdminLedgerAccount[];
  vouchers?: PosVoucherRecord[];
  stockConversions?: StockConversionRecord[];
  categoryPoints?: Record<string, number>;
  loyaltyEarnPer100?: number;
  posFinancialConfig?: {
    cardSurchargePercent?: number;
    lockCardSurcharge?: boolean;
    maxCardSurchargePercent?: number;
    maxDiscountPercent?: number;
    maxDeliveryCharge?: number;
    maxMiscAmount?: number;
    loyaltyEnabled?: boolean;
    loyaltyPointValue?: number;
  };
  schemaVersion?: number;
  ownerWhatsapp: string;
}

const ADMIN_STORE_KEY = 'barakah_admin_store_v1';
export const MAX_STANDARD_SHOPS = 5;

export function localTodayStr(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const todayStr = localTodayStr;

function buildInitialSeedData(): AdminStoreData {
  const demoShop: ShopProfile = {
    id: 'shop-1',
    code: 'SH1',
    name: 'Barakah Main Store',
    location: 'Chennai - Broadway',
    phone: '98400 48123',
    gstin: '33AAACB1234F1Z5',
    cashierUsername: 'SHOP1',
    status: 'Active',
    createdAt: todayStr(-30)
  };

  const categoryMap: Record<string, string> = {
    '1': 'Spices & Masala',
    '173': 'Spices & Masala',
    '172': 'Spices & Masala',
    '375': 'Spices & Masala',
    '144': 'Spices & Masala',
    '159': 'Packed Spices',
    '346': 'Packed Spices',
    '461': 'Groceries',
    '436': 'Pulses & Dal',
    '123': 'Groceries',
    '1002': 'Personal Care',
    '4991': 'Health Drinks'
  };

  const products: AdminProduct[] = SEED_PRODUCTS.map((p, idx) => {
    const purchasePrice = Number((p.rate * 0.78).toFixed(2));
    const lowStock = idx === 3 ? 20 : idx === 6 ? 10 : 12;
    const stockOverride = idx === 3 ? 0 : idx === 4 ? 8 : p.currentStock; // Give 1 out-of-stock & 1 low-stock for alerts demo
    return {
      id: p.id,
      code: p.code,
      name: p.name,
      tamilName: p.tamilName,
      category: categoryMap[p.code] || 'Supermarket',
      unit: p.unit,
      boxSize: p.unit === 'Nos' ? 20 : 50,
      purchasePrice,
      mrp: p.mrp > 0 ? p.mrp : Number((p.rate * 1.1).toFixed(2)),
      rate: p.rate,
      wholesaleRate: p.wholesaleRate || Number((p.rate * 0.94).toFixed(2)),
      branchRate: p.branchRate || Number((p.rate * 0.9).toFixed(2)),
      extraRates: [
        { id: 'r1', label: 'Retail Rate', rate: p.rate, unitNote: `Per ${p.unit}` },
        { id: 'r2', label: 'Wholesale Rate', rate: p.wholesaleRate || Number((p.rate * 0.94).toFixed(2)), unitNote: 'Wholesale Buyer' },
        { id: 'r3', label: 'Branch / Bulk', rate: p.branchRate || Number((p.rate * 0.9).toFixed(2)), unitNote: 'Bulk Pack' }
      ],
      currentStock: stockOverride,
      lowStockThreshold: lowStock,
      centralStock: p.unit === 'Nos' ? 120 : 100,
      shopStocks: { 'shop-1': stockOverride },
      barcode: p.barcode,
      taxSlabId: p.taxSlabId || 'TAX-5',
      lastSoldDaysAgo: idx === 10 ? 45 : idx % 5
    };
  });

  // Add Wheat 100kg Bag SKU explicitly from client's requirement example
  products.push({
    id: 'prod-wheat-100',
    code: '501',
    name: 'WHEAT SAMBA (BULK)',
    tamilName: 'சம்பா கோதுமை',
    category: 'Grains & Staples',
    unit: 'Kg',
    boxSize: 100,
    purchasePrice: 48.00,
    mrp: 70.00,
    rate: 65.00,
    wholesaleRate: 58.00,
    branchRate: 55.00,
    extraRates: [
      { id: 'w-250g', label: '250g Pack', rate: 18.00, unitNote: '250 Grams' },
      { id: 'w-500g', label: '500g Pack', rate: 34.00, unitNote: '500 Grams' },
      { id: 'w-1kg', label: '1 Kg Retail', rate: 65.00, unitNote: '1 Kg' },
      { id: 'w-5kg', label: '5 Kg Pack', rate: 310.00, unitNote: '5 Kg' },
      { id: 'w-bag', label: '100 Kg Bag (Wholesale)', rate: 5500.00, unitNote: 'Full Bag' }
    ],
    currentStock: 100,
    lowStockThreshold: 25,
    centralStock: 300,
    shopStocks: { 'shop-1': 100 },
    barcode: '890100000501',
    taxSlabId: 'TAX-0',
    lastSoldDaysAgo: 0
  });

  const bills: AdminBill[] = [
    {
      id: 'b-118',
      billNo: 'SH1-0118',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(0),
      time: '04:12 PM',
      customerCode: 'F1',
      customerName: 'CASH WALK-IN',
      cashier: 'SHOP1',
      itemsCount: 6,
      totalQty: 9,
      categorySummary: 'Grains & Staples',
      grossAmount: 1890,
      discountAmount: 40,
      costTotal: 1410,
      netAmount: 1850,
      paidAmount: 1850,
      pendingAmount: 0,
      paymentMode: 'UPI',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-117',
      billNo: 'SH1-0117',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(0),
      time: '02:45 PM',
      customerCode: 'C3',
      customerName: 'Barakah Traders',
      customerPhone: '9840048123',
      cashier: 'SHOP1',
      itemsCount: 14,
      totalQty: 42,
      categorySummary: 'Spices & Masala',
      grossAmount: 8650,
      discountAmount: 150,
      costTotal: 6720,
      netAmount: 8500,
      paidAmount: 5000,
      pendingAmount: 3500,
      paymentMode: 'CREDIT',
      paymentBreakdown: {
        cashAmount: 0,
        upiAmount: 5000,
        cardAmount: 0,
        creditAmount: 3500
      },
      status: 'Credit Pending',
      saleType: 'Wholesale'
    },
    {
      id: 'b-116',
      billNo: 'SH1-0116',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(0),
      time: '12:20 PM',
      customerCode: 'F1',
      customerName: 'CASH WALK-IN',
      cashier: 'SHOP1',
      itemsCount: 4,
      totalQty: 5,
      categorySummary: 'Pulses & Dal',
      grossAmount: 1240,
      discountAmount: 0,
      costTotal: 960,
      netAmount: 1240,
      paidAmount: 1240,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-115',
      billNo: 'SH1-0115',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(0),
      time: '10:35 AM',
      customerCode: 'F1',
      customerName: 'K. Rahman',
      customerPhone: '9840199220',
      cashier: 'ADMIN',
      itemsCount: 8,
      totalQty: 12,
      categorySummary: 'Groceries',
      grossAmount: 3420,
      discountAmount: 120,
      costTotal: 2540,
      netAmount: 3300,
      paidAmount: 3300,
      pendingAmount: 0,
      paymentMode: 'CARD',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-114',
      billNo: 'SH1-0114',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(-1),
      time: '06:50 PM',
      customerCode: 'C7',
      customerName: 'A.S VEGITABLE STORE',
      customerPhone: '9840123456',
      cashier: 'SHOP1',
      itemsCount: 18,
      totalQty: 65,
      categorySummary: 'Spices & Masala',
      grossAmount: 14200,
      discountAmount: 200,
      costTotal: 11100,
      netAmount: 14000,
      paidAmount: 9000,
      pendingAmount: 5000,
      paymentMode: 'CREDIT',
      status: 'Credit Pending',
      saleType: 'Wholesale'
    },
    {
      id: 'b-113',
      billNo: 'SH1-0113',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(-1),
      time: '04:10 PM',
      customerCode: 'F1',
      customerName: 'CASH WALK-IN',
      cashier: 'SHOP1',
      itemsCount: 5,
      totalQty: 7,
      categorySummary: 'Packed Spices',
      grossAmount: 2150,
      discountAmount: 50,
      costTotal: 1620,
      netAmount: 2100,
      paidAmount: 2100,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-112',
      billNo: 'SH1-0112',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(-2),
      time: '01:15 PM',
      customerCode: 'F1',
      customerName: 'S. Fatima',
      cashier: 'SHOP1',
      itemsCount: 9,
      totalQty: 11,
      categorySummary: 'Health Drinks',
      grossAmount: 4680,
      discountAmount: 80,
      costTotal: 3580,
      netAmount: 4600,
      paidAmount: 4600,
      pendingAmount: 0,
      paymentMode: 'UPI',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-111',
      billNo: 'SH1-0111',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(-3),
      time: '11:40 AM',
      customerCode: 'F1',
      customerName: 'CASH WALK-IN',
      cashier: 'SHOP1',
      itemsCount: 7,
      totalQty: 14,
      categorySummary: 'Pulses & Dal',
      grossAmount: 5800,
      discountAmount: 0,
      costTotal: 4500,
      netAmount: 5800,
      paidAmount: 5800,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail'
    },
    {
      id: 'b-110',
      billNo: 'SH1-0110',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(-4),
      time: '05:30 PM',
      customerCode: 'F1',
      customerName: 'M. Ibrahim',
      cashier: 'SHOP1',
      itemsCount: 3,
      totalQty: 4,
      categorySummary: 'Personal Care',
      grossAmount: 980,
      discountAmount: 0,
      costTotal: 740,
      netAmount: 980,
      paidAmount: 0,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Cancelled',
      saleType: 'Retail'
    },
    {
      id: 'b-109',
      billNo: 'SH1-0109',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(-5),
      time: '03:20 PM',
      customerCode: 'C3',
      customerName: 'Barakah Traders',
      customerPhone: '9840048123',
      cashier: 'ADMIN',
      itemsCount: 11,
      totalQty: 25,
      categorySummary: 'Grains & Staples',
      grossAmount: 9400,
      discountAmount: 200,
      costTotal: 7200,
      netAmount: 9200,
      paidAmount: 9200,
      pendingAmount: 0,
      paymentMode: 'UPI',
      status: 'Completed',
      saleType: 'Wholesale'
    },
    {
      id: 'b-108',
      billNo: 'SH1-0108',
      shopId: 'shop-1',
      shopName: demoShop.name,
      date: todayStr(-6),
      time: '07:05 PM',
      customerCode: 'F1',
      customerName: 'CASH WALK-IN',
      cashier: 'SHOP1',
      itemsCount: 6,
      totalQty: 9,
      categorySummary: 'Spices & Masala',
      grossAmount: 3850,
      discountAmount: 50,
      costTotal: 2940,
      netAmount: 3800,
      paidAmount: 3800,
      pendingAmount: 0,
      paymentMode: 'CASH',
      status: 'Completed',
      saleType: 'Retail'
    }
  ];

  const vendors: AdminVendor[] = [
    {
      id: 'v-1',
      code: 'SUP-01',
      name: 'Madurai Spice Wholesale Mart',
      phone: '98421 55410',
      category: 'Spices & Masala',
      totalPurchased: 145000,
      totalPaid: 120000,
      balanceDue: 25000
    },
    {
      id: 'v-2',
      code: 'SUP-02',
      name: 'Salem Agro Grains & Pulses',
      phone: '94430 88712',
      category: 'Grains & Staples',
      totalPurchased: 98000,
      totalPaid: 86500,
      balanceDue: 11500
    },
    {
      id: 'v-3',
      code: 'SUP-03',
      name: 'Chennai FMCG Distributors',
      phone: '98409 11223',
      category: 'Personal Care & Health',
      totalPurchased: 64000,
      totalPaid: 64000,
      balanceDue: 0
    }
  ];

  const purchases: AdminPurchaseEntry[] = [
    {
      id: 'pur-1',
      invoiceNo: 'PINV-089',
      date: todayStr(-2),
      vendorId: 'v-2',
      vendorName: 'Salem Agro Grains & Pulses',
      productId: 'prod-wheat-100',
      productName: 'WHEAT SAMBA (BULK)',
      packType: 'Bag',
      packCount: 4,
      unitsPerPack: 100,
      totalUnitsAdded: 400,
      costPerUnit: 48,
      totalAmount: 19200,
      paidAmount: 12000,
      targetLocation: 'Central'
    },
    {
      id: 'pur-2',
      invoiceNo: 'PINV-088',
      date: todayStr(-4),
      vendorId: 'v-1',
      vendorName: 'Madurai Spice Wholesale Mart',
      productId: 'prod-1',
      productName: 'MANJAL',
      packType: 'Bag',
      packCount: 2,
      unitsPerPack: 50,
      totalUnitsAdded: 100,
      costPerUnit: 140,
      totalAmount: 14000,
      paidAmount: 14000,
      targetLocation: 'shop-1'
    }
  ];

  const expenses: AdminExpense[] = [
    { id: 'exp-1', date: todayStr(0), title: 'Loading & Unloading Labour', category: 'Logistics', shopId: 'shop-1', amount: 650 },
    { id: 'exp-2', date: todayStr(0), title: 'Staff Tea & Snacks', category: 'Welfare', shopId: 'shop-1', amount: 220 },
    { id: 'exp-3', date: todayStr(-2), title: 'Shop Electricity Bill (EB)', category: 'Utilities', shopId: 'shop-1', amount: 3400 },
    { id: 'exp-4', date: todayStr(-5), title: 'Thermal Roll & Packing Bags', category: 'Supplies', shopId: 'shop-1', amount: 1150 }
  ];

  const allocations: StockAllocationRecord[] = [
    {
      id: 'alloc-1',
      date: todayStr(-1),
      fromLocation: 'Central Warehouse',
      toShopId: 'shop-1',
      toShopName: demoShop.name,
      productId: 'prod-wheat-100',
      productName: 'WHEAT SAMBA (BULK)',
      qty: 100,
      unitLabel: 'Kg (1 Bag)',
      note: 'Weekly grain allocation'
    }
  ];

  const adminCustomers: AdminCustomer[] = [
    {
      code: 'C3',
      name: 'Barakah Traders',
      tamilName: 'பரக்கா வர்த்தகம்',
      phone1: '9840048123',
      phone2: '9600246616',
      balance: 3500,
      previousPurchase: todayStr(0),
      points: 150,
      customerType: 'Wholesale',
      creditLimit: 25000,
      totalOrders: 2,
      totalSpent: 17700
    },
    {
      code: 'C7',
      name: 'A.S VEGITABLE STORE',
      tamilName: 'ஏ.எஸ் காய்கறி அங்காடி',
      phone1: '9840123456',
      balance: 5000,
      previousPurchase: todayStr(-1),
      points: 420,
      customerType: 'Wholesale',
      creditLimit: 25000,
      totalOrders: 1,
      totalSpent: 14000
    },
    {
      code: 'C10',
      name: 'K. Rahman',
      tamilName: 'கே. ரஹ்மான்',
      phone1: '9840199220',
      balance: 0,
      previousPurchase: todayStr(0),
      points: 85,
      customerType: 'Retail',
      creditLimit: 5000,
      totalOrders: 1,
      totalSpent: 3300
    },
    {
      code: 'C11',
      name: 'S. Fatima',
      tamilName: 'எஸ். பாத்திமா',
      phone1: '9840233110',
      balance: 0,
      previousPurchase: todayStr(-2),
      points: 110,
      customerType: 'Retail',
      creditLimit: 3000,
      totalOrders: 1,
      totalSpent: 4600
    }
  ];

  const customerPayments: CustomerPaymentRecord[] = [
    {
      id: 'cpay-1',
      date: todayStr(0),
      time: '02:45 PM',
      customerCode: 'C3',
      customerName: 'Barakah Traders',
      customerPhone: '9840048123',
      billNo: 'SH1-0117',
      shopId: 'shop-1',
      amount: 5000,
      method: 'UPI',
      balanceAfter: 3500,
      note: 'Upfront partial settlement at billing',
      receiptPhase: 'UPFRONT'
    },
    {
      id: 'cpay-2',
      date: todayStr(-1),
      time: '06:50 PM',
      customerCode: 'C7',
      customerName: 'A.S VEGITABLE STORE',
      customerPhone: '9840123456',
      billNo: 'SH1-0114',
      shopId: 'shop-1',
      amount: 9000,
      method: 'CASH',
      balanceAfter: 5000,
      note: 'Partial payment against wholesale invoice',
      receiptPhase: 'RECOVERY'
    }
  ];

  const shopTransfers: ShopTransferRecord[] = [
    {
      id: 'tr-1',
      transferNo: 'IST-001',
      date: todayStr(-2),
      fromShopId: 'shop-1',
      fromShopName: demoShop.name,
      toShopId: 'shop-1',
      toShopName: 'Central Buffer Reserve',
      productId: 'prod-1',
      productName: 'MANJAL',
      qty: 10,
      unitLabel: 'Kg',
      status: 'Received',
      reason: 'Stock balancing audit record'
    }
  ];

  const salesReturns: SalesReturnRecord[] = [
    {
      id: 'sr-1',
      returnNo: 'SR-001',
      originalBillNo: 'SH1-0110',
      date: todayStr(-4),
      shopId: 'shop-1',
      shopName: demoShop.name,
      customerName: 'M. Ibrahim',
      amount: 980,
      reason: 'Damaged outer pack exchanged'
    }
  ];

  const categories: AdminCategory[] = [
    { id: 'cat-1', code: 'CAT-01', name: 'Spices & Masala', tamilName: 'மசாலா பொருட்கள்', description: 'Whole & ground spices' },
    { id: 'cat-2', code: 'CAT-02', name: 'Packed Spices', tamilName: 'பாக்கெட் மசாலா', description: 'Retail spice sachets & packs' },
    { id: 'cat-3', code: 'CAT-03', name: 'Grains & Staples', tamilName: 'தானியங்கள்', description: 'Wheat, rice, bulk bags' },
    { id: 'cat-4', code: 'CAT-04', name: 'Pulses & Dal', tamilName: 'பருப்பு வகைகள்', description: 'Toor, urad & lentils' },
    { id: 'cat-5', code: 'CAT-05', name: 'Groceries', tamilName: 'மளிகை பொருட்கள்', description: 'Daily household groceries' },
    { id: 'cat-6', code: 'CAT-06', name: 'Health Drinks', tamilName: 'ஆரோக்கிய பானங்கள்', description: 'Beverages & health mixes' },
    { id: 'cat-7', code: 'CAT-07', name: 'Personal Care', tamilName: 'சுய பராமரிப்பு', description: 'Soaps, cosmetics & hygiene' }
  ];

  const taxSlabs: AdminTaxSlab[] = [
    { id: 'TAX-0', name: 'GST 0% (Exempt)', cgst: 0, sgst: 0, cess: 0, taxClassification: 'EXEMPT' },
    { id: 'TAX-NIL', name: 'Nil Rated (0%)', cgst: 0, sgst: 0, cess: 0, taxClassification: 'NIL_RATED' },
    { id: 'TAX-ZERO', name: 'Zero Rated (0%)', cgst: 0, sgst: 0, cess: 0, taxClassification: 'ZERO_RATED' },
    { id: 'TAX-NONGST', name: 'Non-GST (0%)', cgst: 0, sgst: 0, cess: 0, taxClassification: 'NON_GST' },
    { id: 'TAX-5', name: 'GST 5% (2.5% + 2.5%)', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' },
    { id: 'TAX-12', name: 'GST 12% (6% + 6%)', cgst: 6, sgst: 6, cess: 0, taxClassification: 'TAXABLE' },
    { id: 'TAX-18', name: 'GST 18% (9% + 9%)', cgst: 9, sgst: 9, cess: 0, taxClassification: 'TAXABLE' },
    { id: 'TAX-28', name: 'GST 28% (14% + 14%)', cgst: 14, sgst: 14, cess: 0, taxClassification: 'TAXABLE' }
  ];

  const company: CompanyProfile = {
    name: 'Barakah Bepaar Retail & Wholesale',
    address: 'No. 42, Broadway Main Road, Chennai - 600108',
    phone: '98400 48123',
    gstin: '33AAACB1234F1Z5',
    receiptFooter: 'Thank you for shopping at Barakah Bepaar! நன்றி! மீண்டும் வருக!'
  };

  const purchaseReturns: PurchaseReturnRecord[] = [
    {
      id: 'pret-1',
      returnNo: 'PR-001',
      originalInvoiceNo: 'PINV-089',
      date: todayStr(-1),
      vendorId: 'v-2',
      vendorName: 'Salem Agro Grains & Pulses',
      productId: 'prod-wheat-100',
      productName: 'WHEAT SAMBA (BULK)',
      qty: 10,
      amount: 480,
      reason: '10 Kg damaged sack returned to supplier'
    }
  ];

  const vendorPayments: VendorPaymentRecord[] = [
    {
      id: 'vpay-1',
      date: todayStr(-2),
      vendorId: 'v-2',
      vendorName: 'Salem Agro Grains & Pulses',
      amount: 12000,
      method: 'BANK',
      balanceAfter: 11500,
      note: 'Partial payment against PINV-089'
    }
  ];

  const denominationLogs: CashDenominationLog[] = [
    {
      id: 'denom-1',
      date: todayStr(-1),
      cashier: 'SHOP1',
      notesTotal: 14500,
      paidIn: 500,
      paidOut: 850,
      closingNet: 14150,
      note: 'Evening drawer tally matched'
    }
  ];

  return {
    shops: [demoShop],
    products,
    customers: adminCustomers,
    bills,
    vendors,
    purchases,
    expenses,
    allocations,
    shopTransfers,
    salesReturns,
    customerPayments,
    categories,
    taxSlabs,
    company,
    purchaseReturns,
    vendorPayments,
    denominationLogs,
    ledgerGroups: [...DEFAULT_LEDGER_GROUPS],
    ledgers: [],
    vouchers: [],
    stockConversions: [],
    categoryPoints: {},
    shifts: [
      { id: 'shf-1', name: '1st Shift', startTime: '09:00', endTime: '18:00', graceMinutes: 15, halfDayMinutes: 240, overtimeMultiplier: 1.5 },
      { id: 'shf-2', name: '2nd Shift', startTime: '13:00', endTime: '22:00', graceMinutes: 15, halfDayMinutes: 240, overtimeMultiplier: 1.5 },
      { id: 'shf-3', name: 'Full Day', startTime: '09:30', endTime: '21:00', graceMinutes: 15, halfDayMinutes: 300, overtimeMultiplier: 1.5 }
    ],
    staff: [
      { id: 'stf-1', empCode: 'EMP-01', deviceUserId: '101', name: 'A. Kareem', phone: '9840112233', shopId: demoShop.id, role: 'Manager', shiftId: 'shf-3', payType: 'Monthly', basePay: 24000, fingerEnrolled: true, enrolledFingers: 2, rfidCardNo: 'RF-1001', pinFallback: '1101', status: 'Active', joinedDate: todayStr(-180) },
      { id: 'stf-2', empCode: 'EMP-02', deviceUserId: '102', name: 'S. Murugan', phone: '9840223344', shopId: demoShop.id, role: 'Cashier', shiftId: 'shf-1', payType: 'Monthly', basePay: 16500, fingerEnrolled: true, enrolledFingers: 2, rfidCardNo: 'RF-1002', pinFallback: '1102', status: 'Active', joinedDate: todayStr(-120) },
      { id: 'stf-3', empCode: 'EMP-03', deviceUserId: '103', name: 'M. Yusuf', phone: '9840334455', shopId: demoShop.id, role: 'Packer', shiftId: 'shf-1', payType: 'Daily', basePay: 600, fingerEnrolled: true, enrolledFingers: 1, rfidCardNo: 'RF-1003', status: 'Active', joinedDate: todayStr(-90) },
      { id: 'stf-4', empCode: 'EMP-04', deviceUserId: '104', name: 'R. Karthik', phone: '9840445566', shopId: demoShop.id, role: 'Delivery', shiftId: 'shf-2', payType: 'Monthly', basePay: 14000, fingerEnrolled: false, enrolledFingers: 0, pinFallback: '1104', status: 'Active', joinedDate: todayStr(-45) },
      { id: 'stf-5', empCode: 'EMP-05', deviceUserId: '105', name: 'N. Farhana', phone: '9840556677', shopId: demoShop.id, role: 'Cashier', shiftId: 'shf-2', payType: 'Monthly', basePay: 15500, fingerEnrolled: true, enrolledFingers: 2, rfidCardNo: 'RF-1005', pinFallback: '1105', status: 'Active', joinedDate: todayStr(-60) }
    ],
    attendanceLogs: [
      { id: 'att-1', staffId: 'stf-1', empCode: 'EMP-01', staffName: 'A. Kareem', shopId: demoShop.id, date: todayStr(0), checkIn: '09:25', method: 'Fingerprint', status: 'Present', lateMinutes: 0, overtimeMinutes: 0 },
      { id: 'att-2', staffId: 'stf-2', empCode: 'EMP-02', staffName: 'S. Murugan', shopId: demoShop.id, date: todayStr(0), checkIn: '09:22', method: 'Fingerprint', status: 'Late', lateMinutes: 22, overtimeMinutes: 0, note: 'Morning traffic delay' },
      { id: 'att-3', staffId: 'stf-3', empCode: 'EMP-03', staffName: 'M. Yusuf', shopId: demoShop.id, date: todayStr(0), checkIn: '08:58', method: 'RFID', status: 'Present', lateMinutes: 0, overtimeMinutes: 0, note: 'RFID fallback (wet hands)' },
      { id: 'att-4', staffId: 'stf-4', empCode: 'EMP-04', staffName: 'R. Karthik', shopId: demoShop.id, date: todayStr(0), method: 'Manual Regularized', status: 'Leave', lateMinutes: 0, overtimeMinutes: 0, note: 'Approved Casual Leave' },
      { id: 'att-5', staffId: 'stf-1', empCode: 'EMP-01', staffName: 'A. Kareem', shopId: demoShop.id, date: todayStr(-1), checkIn: '09:28', checkOut: '21:45', method: 'Fingerprint', status: 'Present', lateMinutes: 0, overtimeMinutes: 45 },
      { id: 'att-6', staffId: 'stf-2', empCode: 'EMP-02', staffName: 'S. Murugan', shopId: demoShop.id, date: todayStr(-1), checkIn: '09:04', checkOut: '19:00', method: 'Fingerprint', status: 'Present', lateMinutes: 0, overtimeMinutes: 60 },
      { id: 'att-7', staffId: 'stf-3', empCode: 'EMP-03', staffName: 'M. Yusuf', shopId: demoShop.id, date: todayStr(-1), checkIn: '09:00', checkOut: '18:00', method: 'Fingerprint', status: 'Present', lateMinutes: 0, overtimeMinutes: 0 },
      { id: 'att-8', staffId: 'stf-5', empCode: 'EMP-05', staffName: 'N. Farhana', shopId: demoShop.id, date: todayStr(-1), checkIn: '13:08', checkOut: '22:15', method: 'Fingerprint', status: 'Present', lateMinutes: 0, overtimeMinutes: 15 }
    ],
    staffAdvances: [
      { id: 'adv-1', date: todayStr(-5), staffId: 'stf-2', staffName: 'S. Murugan', amount: 2000, method: 'CASH', note: 'Mid-month festival advance' },
      { id: 'adv-2', date: todayStr(-2), staffId: 'stf-3', staffName: 'M. Yusuf', amount: 500, method: 'UPI', note: 'Medical advance' }
    ],
    purchaseOrders: [
      {
        id: 'po-demo-1',
        poNumber: `PO-${new Date().getFullYear()}-001`,
        date: todayStr(-2),
        expectedDate: todayStr(1),
        vendorId: vendors[0]?.id || 'ven-1',
        vendorName: vendors[0]?.name || 'Primary Supplier',
        productId: products[0]?.id || 'prod-1',
        productName: products[0]?.name || 'RICE / MASALA',
        orderedQty: 100,
        receivedQty: 0,
        unit: products[0]?.unit || 'Kg',
        unitCost: products[0]?.purchasePrice || 85,
        taxRatePct: 5,
        totalAmount: Number(((products[0]?.purchasePrice || 85) * 100).toFixed(2)),
        targetLocation: 'Central',
        costCenterCode: 'CC-HQ-MM',
        status: 'Ordered',
        note: 'Monthly supermarket staple replenishment PO'
      }
    ],
    ewmBins: [
      { id: 'bin-rcv', binCode: 'RCV-DOCK', zone: 'Receiving', locationId: 'Central', capacityUnits: 2500, description: 'HQ Inbound Goods Receipt Staging' },
      { id: 'bin-a1', binCode: 'A1-SPICE', zone: 'Bulk Rack', locationId: 'Central', capacityUnits: 1200, description: 'Spices, Masala & Condiment Racks' },
      { id: 'bin-a2', binCode: 'A2-GRAIN', zone: 'Bulk Rack', locationId: 'Central', capacityUnits: 2000, description: 'Grains, Dal & Oil Bulk Pallets' },
      { id: 'bin-b1', binCode: 'B1-PACKED', zone: 'Picking Shelf', locationId: 'Central', capacityUnits: 900, description: 'Fast-Moving Packaged Goods' },
      { id: 'bin-dsp', binCode: 'DSP-DOCK', zone: 'Dispatch Dock', locationId: 'Central', capacityUnits: 1000, description: 'Outbound Branch Dispatch Staging' },
      { id: 'bin-sh1', binCode: 'SH1-FLOOR', zone: 'Picking Shelf', locationId: demoShop.id, capacityUnits: 1500, description: `${demoShop.name} Retail Floor Shelves` }
    ],
    stockBatches: products.slice(0, 4).map((p, idx) => ({
      id: `batch-init-${idx + 1}`,
      batchNo: `LOT-${todayStr(-10).replace(/-/g, '')}-${String(idx + 1).padStart(2, '0')}`,
      productId: p.id,
      productName: p.name,
      locationId: 'Central',
      binCode: idx === 0 ? 'A1-SPICE' : idx === 1 ? 'A2-GRAIN' : 'B1-PACKED',
      qty: p.centralStock,
      unit: p.unit,
      mfgDate: todayStr(-25),
      expiryDate: idx === 2 ? todayStr(18) : todayStr(180 + idx * 45),
      unitCost: p.purchasePrice,
      sourceGrnNo: `GRN-SEED-0${idx + 1}`,
      status: idx === 2 ? 'Expiring Soon' : 'Active'
    })),
    warehouseTasks: [
      {
        id: 'wt-seed-1',
        taskNo: 'WT-101',
        type: 'Replenishment',
        date: todayStr(0),
        productId: products[3]?.id || products[0]?.id || '',
        productName: products[3]?.name || products[0]?.name || '',
        qty: 25,
        unit: products[3]?.unit || products[0]?.unit || 'Kg',
        fromBin: 'A2-GRAIN',
        toBin: 'SH1-FLOOR',
        locationId: 'Central',
        referenceDoc: 'AUTO-REORDER',
        status: 'Pending',
        note: 'Replenish low-stock store shelf from HQ rack'
      }
    ],
    salesOrders: [
      {
        id: 'so-seed-1',
        orderNo: 'SO-2026-001',
        date: todayStr(0),
        shopId: demoShop.id,
        shopName: demoShop.name,
        customerCode: adminCustomers[1]?.code || adminCustomers[0]?.code || 'CUST1',
        customerName: adminCustomers[1]?.name || 'Wholesale Kitchen Supply',
        items: [
          {
            productId: products[0]?.id || 'p1',
            code: products[0]?.code || '1',
            name: products[0]?.name || 'Item',
            qty: 10,
            unit: products[0]?.unit || 'Kg',
            rate: products[0]?.wholesaleRate || products[0]?.rate || 100,
            cost: products[0]?.purchasePrice || 75,
            total: Number(((products[0]?.wholesaleRate || products[0]?.rate || 100) * 10).toFixed(2))
          }
        ],
        totalAmount: Number(((products[0]?.wholesaleRate || products[0]?.rate || 100) * 10).toFixed(2)),
        paymentMode: 'CREDIT',
        status: 'Open',
        profitCenterCode: `PC-${demoShop.code}`,
        note: 'Wholesale standing hotel delivery order'
      }
    ],
    costCenters: [
      { id: 'cc-mm', code: 'CC-HQ-MM', name: 'Procurement & Purchasing (MM)', department: 'Procurement (MM)', profitCenterCode: 'PC-HQ', budgetMonthly: 15000 },
      { id: 'cc-ewm', code: 'CC-HQ-EWM', name: 'Central Warehouse Ops (EWM)', department: 'Warehouse (EWM)', profitCenterCode: 'PC-HQ', budgetMonthly: 25000 },
      { id: 'cc-ho', code: 'CC-HQ-ADM', name: 'Head Office Finance & Admin', department: 'Head Office (FI/CO)', profitCenterCode: 'PC-HQ', budgetMonthly: 20000 },
      { id: `cc-${demoShop.id}`, code: `CC-${demoShop.code}`, name: `${demoShop.name} Store Ops`, department: 'Retail Store (SD)', shopId: demoShop.id, profitCenterCode: `PC-${demoShop.code}`, budgetMonthly: 45000 }
    ],
    journalEntries: [],
    schemes: [
      {
        id: 'sch-seed-1',
        name: 'Buy 2 Get 1 Free (Clinic Plus 80ML)',
        type: 'BUY_X_GET_Y',
        productCode: '1002',
        buyQty: 2,
        freeQty: 1,
        active: false
      },
      {
        id: 'sch-seed-2',
        name: 'Weekend Spices 5% Off',
        type: 'CATEGORY_PCT',
        category: 'Spices & Masala',
        discountPct: 5,
        active: false
      }
    ],
    loyaltyEarnPer100: 1,
    ownerWhatsapp: '9840048123'
  };
}

export function hydrateAdminStoreDefaults(parsed: AdminStoreData): AdminStoreData {
  const fresh = buildInitialSeedData();
  if (!Array.isArray(parsed.customerPayments)) {
    parsed.customerPayments = fresh.customerPayments;
    parsed.customers = fresh.customers;
  }
  if (!Array.isArray(parsed.shopTransfers)) parsed.shopTransfers = fresh.shopTransfers;
  if (!Array.isArray(parsed.salesReturns)) parsed.salesReturns = fresh.salesReturns;
  if (!Array.isArray(parsed.categories)) parsed.categories = fresh.categories;
  if (!Array.isArray(parsed.baseUnits) || parsed.baseUnits.length === 0) {
    parsed.baseUnits = ALL_BASE_UNITS.map((unitName, idx) => ({
      id: `unit-seed-${idx + 1}`,
      code: `U-${String(idx + 1).padStart(2, '0')}`,
      name: unitName,
      description: 'Standard UOM',
      ...inferUomMetadata(unitName, `U-${String(idx + 1).padStart(2, '0')}`)
    }));
  } else {
    parsed.baseUnits = parsed.baseUnits.map(u => {
      if (u.semanticType) return u;
      const meta = inferUomMetadata(u.name, u.code);
      return { ...u, ...meta };
    });
  }
  if (!Array.isArray(parsed.taxSlabs)) parsed.taxSlabs = fresh.taxSlabs;
  if (!parsed.company) parsed.company = fresh.company;
  if (!Array.isArray(parsed.purchaseReturns)) parsed.purchaseReturns = fresh.purchaseReturns;
  if (!Array.isArray(parsed.vendorPayments)) parsed.vendorPayments = fresh.vendorPayments;
  if (!Array.isArray(parsed.denominationLogs)) parsed.denominationLogs = fresh.denominationLogs;
  if (!Array.isArray(parsed.shifts)) parsed.shifts = fresh.shifts;
  if (!Array.isArray(parsed.staff)) parsed.staff = fresh.staff;
  if (!Array.isArray(parsed.attendanceLogs)) parsed.attendanceLogs = fresh.attendanceLogs;
  if (!Array.isArray(parsed.staffAdvances)) parsed.staffAdvances = fresh.staffAdvances;
  if (!Array.isArray(parsed.shopRentConfigs)) parsed.shopRentConfigs = [];
  if (!Array.isArray(parsed.shopRentPayments)) parsed.shopRentPayments = [];
  if (!Array.isArray(parsed.ebConfigs)) parsed.ebConfigs = [];
  if (!Array.isArray(parsed.ebBills)) parsed.ebBills = [];
  if (!Array.isArray(parsed.staffAllocations)) parsed.staffAllocations = [];
  if (!Array.isArray(parsed.staffSalarySettlements)) parsed.staffSalarySettlements = [];
  if (!Array.isArray(parsed.purchaseOrders)) parsed.purchaseOrders = fresh.purchaseOrders;
  if (!Array.isArray(parsed.ewmBins)) parsed.ewmBins = fresh.ewmBins;
  if (!Array.isArray(parsed.stockBatches)) parsed.stockBatches = fresh.stockBatches;
  if (!Array.isArray(parsed.warehouseTasks)) parsed.warehouseTasks = fresh.warehouseTasks;
  if (!Array.isArray(parsed.salesOrders)) parsed.salesOrders = fresh.salesOrders;
  if (!Array.isArray(parsed.costCenters)) parsed.costCenters = fresh.costCenters;
  if (!Array.isArray(parsed.journalEntries)) parsed.journalEntries = [];
  if (!Array.isArray(parsed.schemes)) parsed.schemes = fresh.schemes;
  if (!Array.isArray(parsed.ledgerGroups) || parsed.ledgerGroups.length === 0) {
    parsed.ledgerGroups = DEFAULT_LEDGER_GROUPS;
  }
  if (!Array.isArray(parsed.ledgers)) parsed.ledgers = [];
  if (!Array.isArray(parsed.vouchers)) parsed.vouchers = [];
  if (!Array.isArray(parsed.stockConversions)) parsed.stockConversions = [];
  if (!parsed.categoryPoints || typeof parsed.categoryPoints !== 'object') parsed.categoryPoints = {};
  if (typeof parsed.loyaltyEarnPer100 !== 'number') parsed.loyaltyEarnPer100 = 1;
  // Ensure every active shop has a Cost Center & floor bin
  const existingCcShops = new Set((parsed.costCenters || []).map(c => c.shopId).filter(Boolean));
  for (const s of parsed.shops || []) {
    if (!existingCcShops.has(s.id)) {
      parsed.costCenters!.push({
        id: `cc-${s.id}`,
        code: `CC-${s.code}`,
        name: `${s.name} Store Ops`,
        department: 'Retail Store (SD)',
        shopId: s.id,
        profitCenterCode: `PC-${s.code}`,
        budgetMonthly: 35000
      });
    }
    if (!(parsed.ewmBins || []).some(b => b.locationId === s.id)) {
      parsed.ewmBins!.push({
        id: `bin-${s.id}`,
        binCode: `${s.code}-FLOOR`,
        zone: 'Picking Shelf',
        locationId: s.id,
        capacityUnits: 1200,
        description: `${s.name} Retail Floor Shelves`
      });
    }
  }
  return migrateAdminStoreV2(parsed);
}

/**
 * Resolves the HQ base retail rate for either the master product ('__base__') or a specific Sub-Master.
 */
export function getHqBaseRateForSubMaster(product: AdminProduct, subMasterId = '__base__'): number {
  if (!subMasterId || subMasterId === '__base__') {
    return Number(product.rate || 0);
  }
  const sub = (product.variants || []).find(v => v.id === subMasterId);
  return sub ? Number(sub.rate || 0) : Number(product.rate || 0);
}

/**
 * Resolves the active shop price for a sub-master, always enforcing shopPrice >= hqBaseRate.
 */
export function resolveShopSubMasterRate(
  product: AdminProduct,
  shopId: string,
  subMasterId = '__base__'
): number {
  const hqBase = getHqBaseRateForSubMaster(product, subMasterId);
  const custom = product.shopRates?.[shopId]?.[subMasterId];
  if (typeof custom === 'number' && !Number.isNaN(custom) && custom > 0) {
    return roundRate6(Math.max(hqBase, custom));
  }
  return roundRate6(hqBase);
}

export function validateShopRateOverride(
  product: AdminProduct,
  _shopId: string,
  subMasterId: string,
  proposedRate: number
): { ok: true; rate: number } | { ok: false; error: string; minRate: number } {
  const minRate = getHqBaseRateForSubMaster(product, subMasterId);
  const clean = Number(proposedRate);
  if (Number.isNaN(clean) || clean < minRate) {
    return {
      ok: false,
      minRate,
      error: `Shop price (₹${Number.isNaN(clean) ? 0 : clean}) cannot be lower than HQ base price (₹${minRate.toFixed(2)}).`
    };
  }
  return { ok: true, rate: Number(clean.toFixed(2)) };
}

/**
 * Lossless V2 Migration:
 * - Old shop stock -> SHOP1 ('shop-1' or primary shop)
 * - Old centralStock -> HQ ('centralStock')
 * - Old shared/independent variants -> active Sub-Masters (preserving any legacy independent variant stock into HQ/SHOP1 so total qty stays 100% equal)
 * - Generates guaranteed-unique codes and barcodes per Sub-Master across the entire catalog
 */
export function migrateAdminStoreV2(store: AdminStoreData): AdminStoreData {
  const primaryShopId = store.shops?.[0]?.id || 'shop-1';
  const isAlreadyMigrated = (store.schemaVersion || 1) >= 2;
  const usedCodes = new Set<string>();
  const usedBarcodes = new Set<string>();

  for (const p of store.products || []) {
    if (p.code) usedCodes.add(p.code.trim().toUpperCase());
    if (p.barcode) usedBarcodes.add(p.barcode.trim());
    for (const v of p.variants || []) {
      if (v.code) usedCodes.add(v.code.trim().toUpperCase());
      if (v.barcode) usedBarcodes.add(v.barcode.trim());
    }
  }

  const migratedProducts: AdminProduct[] = (store.products || []).map(p => {
    let nextCentral = roundStock3(p.centralStock || 0);
    const nextShopStocks: Record<string, number> = {};

    const rawShopEntries = Object.entries(p.shopStocks || {});
    if (rawShopEntries.length > 0) {
      for (const [sid, qty] of rawShopEntries) {
        const cleanQty = Math.max(0, roundStock3(qty || 0));
        if (cleanQty > 0 || sid === primaryShopId) {
          nextShopStocks[sid] = cleanQty;
        }
      }
    } else if (!isAlreadyMigrated && (p.currentStock || 0) > 0) {
      nextShopStocks[primaryShopId] = roundStock3(p.currentStock);
    }

    const nextShopRates: Record<string, Record<string, number>> = { ...(p.shopRates || {}) };

    const nextVariants: ProductVariant[] = (p.variants || []).map(v => {
      if (!isAlreadyMigrated && v.stockMode === 'independent') {
        const factor = Math.max(0.001, Number(v.factorToBase || 1));
        if (v.shopStocks) {
          for (const [sid, vQty] of Object.entries(v.shopStocks)) {
            const added = roundStock3((Number(vQty) || 0) * factor);
            if (added > 0) {
              nextShopStocks[sid] = addStock3(nextShopStocks[sid] || 0, added);
            }
          }
        } else if ((v.centralStock || 0) > 0) {
          nextCentral = addStock3(nextCentral, roundStock3((v.centralStock || 0) * factor));
        }
      }

      const subCode = v.code && v.code.trim()
        ? v.code.trim()
        : generateUniqueSubMasterCode(usedCodes, p.code);
      const subBarcode = v.barcode && v.barcode.trim()
        ? v.barcode.trim()
        : generateSubMasterBarcode(usedBarcodes, p.code, subCode);

      return {
        ...v,
        code: subCode,
        barcode: subBarcode,
        stockMode: 'master',
        archived: Boolean(v.archived)
      };
    });

    for (const [sid, subMap] of Object.entries(nextShopRates)) {
      const cleanedMap: Record<string, number> = {};
      for (const [subKey, rateVal] of Object.entries(subMap || {})) {
        const hqFloor =
          subKey === '__base__'
            ? Number(p.rate || 0)
            : Number(nextVariants.find(vx => vx.id === subKey)?.rate ?? p.rate ?? 0);
        if (typeof rateVal === 'number' && rateVal >= hqFloor) {
          cleanedMap[subKey] = Number(rateVal.toFixed(2));
        }
      }
      if (Object.keys(cleanedMap).length > 0) {
        nextShopRates[sid] = cleanedMap;
      } else {
        delete nextShopRates[sid];
      }
    }

    return {
      ...p,
      centralStock: nextCentral,
      shopStocks: nextShopStocks,
      currentStock: sumShopStocks(nextShopStocks),
      variants: nextVariants,
      shopRates: nextShopRates
    };
  });

  return {
    ...store,
    schemaVersion: 2,
    products: migratedProducts
  };
}

/**
 * Pure helper to return allocated shop stock back to HQ Warehouse.
 */
export function applyShopToHqReturn(
  store: AdminStoreData,
  params: { productId: string; shopId: string; qty: number; note?: string }
): { ok: true; store: AdminStoreData; updatedProduct: AdminProduct } | { ok: false; error: string } {
  const prod = store.products.find(p => p.id === params.productId);
  const shop = store.shops.find(s => s.id === params.shopId);
  const reqQty = roundStock3(params.qty);
  if (!prod || !shop || reqQty <= 0) {
    return { ok: false, error: 'Select a valid product, shop, and return quantity.' };
  }
  const avail = roundStock3(prod.shopStocks?.[shop.id] ?? 0);
  if (toMilliUnits(reqQty) > toMilliUnits(avail)) {
    return {
      ok: false,
      error: `Cannot return ${reqQty} ${prod.unit}; ${shop.code} only has ${avail} ${prod.unit}.`
    };
  }
  const nextShopStocks = {
    ...prod.shopStocks,
    [shop.id]: subStock3(avail, reqQty)
  };
  const updatedProduct: AdminProduct = {
    ...prod,
    centralStock: addStock3(prod.centralStock, reqQty),
    shopStocks: nextShopStocks,
    currentStock: sumShopStocks(nextShopStocks)
  };
  const rec: StockAllocationRecord = {
    id: `ret-hq-${Date.now()}`,
    date: todayStr(0),
    fromLocation: `${shop.code} (${shop.name})`,
    toShopId: 'Central',
    toShopName: 'HQ Warehouse',
    productId: prod.id,
    productName: prod.name,
    qty: reqQty,
    unitLabel: prod.unit,
    note: params.note?.trim() || 'Shop → HQ stock return'
  };
  const nextStore: AdminStoreData = {
    ...store,
    products: store.products.map(p => (p.id === prod.id ? updatedProduct : p)),
    allocations: [rec, ...store.allocations]
  };
  return { ok: true, store: nextStore, updatedProduct };
}

export function loadAdminStore(): AdminStoreData {
  try {
    const raw = localStorage.getItem(ADMIN_STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.shops) && parsed.shops.length > 0) {
        return hydrateAdminStoreDefaults(parsed as AdminStoreData);
      }
    }
  } catch { }
  const initial = buildInitialSeedData();
  saveAdminStore(initial);
  return initial;
}

export function collectCustomerUdharPayment(
  store: AdminStoreData,
  params: {
    customerCode: string;
    amount: number;
    method: 'CASH' | 'UPI' | 'CARD';
    specificBillNo?: string;
    note?: string;
    shopId?: string;
    date?: string;
    paymentId?: string;
    receivedBy?: string;
    operationId?: string;
  }
): AdminStoreData {
  const remainingPayment = Math.max(0, Number(params.amount || 0));
  const cust = store.customers.find(c => c.code.toUpperCase() === params.customerCode.toUpperCase());
  if (!cust || remainingPayment <= 0) return store;

  let billSettleBudget = Math.min(remainingPayment, Math.max(0, cust.balance));
  const newBalance = Number(Math.max(0, cust.balance - remainingPayment).toFixed(2));
  const appliedBills: string[] = [];
  const appliedBillShops = new Set<string>();

  // Settle either specific bill first, or FIFO across oldest pending bills
  const sortedBills = [...store.bills].sort((a, b) => a.date.localeCompare(b.date));
  const pendingBillUpdates: Record<string, { paidAmount: number; pendingAmount: number; status: AdminBill['status'] }> = {};

  if (params.specificBillNo) {
    const target = sortedBills.find(b => b.billNo === params.specificBillNo && b.pendingAmount > 0 && b.status !== 'Cancelled');
    if (target && billSettleBudget > 0) {
      const apply = Math.min(billSettleBudget, target.pendingAmount);
      const nextPaid = Number((target.paidAmount + apply).toFixed(2));
      const nextPending = Number(Math.max(0, target.netAmount - nextPaid).toFixed(2));
      pendingBillUpdates[target.id] = {
        paidAmount: nextPaid,
        pendingAmount: nextPending,
        status: nextPending === 0 ? 'Completed' : 'Credit Pending'
      };
      appliedBills.push(target.billNo);
      if (target.shopId) appliedBillShops.add(target.shopId);
      billSettleBudget -= apply;
    }
  }

  for (const b of sortedBills) {
    if (billSettleBudget <= 0) break;
    if (pendingBillUpdates[b.id]) continue;
    if (b.customerCode.toUpperCase() !== cust.code.toUpperCase() && b.customerName.toLowerCase() !== cust.name.toLowerCase()) continue;
    if (b.pendingAmount <= 0 || b.status === 'Cancelled') continue;

    const apply = Math.min(billSettleBudget, b.pendingAmount);
    const nextPaid = Number((b.paidAmount + apply).toFixed(2));
    const nextPending = Number(Math.max(0, b.netAmount - nextPaid).toFixed(2));
    pendingBillUpdates[b.id] = {
      paidAmount: nextPaid,
      pendingAmount: nextPending,
      status: nextPending === 0 ? 'Completed' : 'Credit Pending'
    };
    appliedBills.push(b.billNo);
    if (b.shopId) appliedBillShops.add(b.shopId);
    billSettleBudget -= apply;
  }

  const nextBills = store.bills.map(b => (pendingBillUpdates[b.id] ? { ...b, ...pendingBillUpdates[b.id] } : b));
  const nextCustomers = store.customers.map(c => (c.code.toUpperCase() === cust.code.toUpperCase() ? { ...c, balance: newBalance } : c));

  const explicitShop = params.shopId?.trim() || '';
  const inferredSingleShop = appliedBillShops.size === 1 ? Array.from(appliedBillShops)[0] : undefined;
  const resolvedShopId = explicitShop || inferredSingleShop;

  const now = new Date();
  const paymentLog: CustomerPaymentRecord = {
    id: params.paymentId || `cpay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    date: params.date?.trim() || todayStr(0),
    time: now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
    customerCode: cust.code,
    customerName: cust.name,
    customerPhone: cust.phone1,
    billNo: appliedBills.length > 0 ? appliedBills.join(', ') : params.specificBillNo || 'Account Recovery',
    ...(resolvedShopId ? { shopId: resolvedShopId } : {}),
    amount: Number(remainingPayment.toFixed(2)),
    method: params.method,
    balanceAfter: newBalance,
    note: params.note || 'Udhar recovery payment',
    receiptPhase: 'RECOVERY',
    ...(params.receivedBy ? { receivedBy: params.receivedBy } : {}),
    ...(params.operationId ? { operationId: params.operationId } : {})
  };

  return {
    ...store,
    customers: nextCustomers,
    bills: nextBills,
    customerPayments: [paymentLog, ...(store.customerPayments || [])]
  };
}

export function saveAdminStore(data: AdminStoreData, options: { fromServerSync?: boolean } = {}): boolean {
  try {
    localStorage.setItem(ADMIN_STORE_KEY, JSON.stringify(data));
    if (!options.fromServerSync) {
      bumpLocalStoreEpoch();
    }
    return true;
  } catch {
    return false;
  }
}

export function resetAdminStore(): AdminStoreData {
  const initial = buildInitialSeedData();
  saveAdminStore(initial);
  return initial;
}

export function formatINR(amount: number, compact = false): string {
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';
  if (compact) {
    if (abs >= 100000) return `${sign}₹${(abs / 100000).toFixed(1)}L`;
    if (abs >= 1000) return `${sign}₹${(abs / 1000).toFixed(1)}K`;
  }
  const hasFraction = Math.round((abs % 1) * 100) !== 0;
  return (
    sign +
    '₹' +
    abs.toLocaleString('en-IN', {
      minimumFractionDigits: hasFraction ? 2 : 0,
      maximumFractionDigits: 2
    })
  );
}

export function exportRowsToCSV(filename: string, headers: string[], rows: (string | number)[][]): void {
  const escape = (val: string | number) => `"${String(val).replace(/"/g, '""')}"`;
  const csv = [headers.map(escape).join(','), ...rows.map(r => r.map(escape).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function isBillEditPendingReview(b: AdminBill): boolean {
  if (!b.isEdited) return false;
  const currentEdits = Math.max(1, Number(b.editCount || 1));
  const approvedEdits = Math.max(0, Number(b.approvedEditCount || 0));
  return currentEdits > approvedEdits;
}

export function getBillPaymentTotals(b: AdminBill): {
  cash: number;
  upi: number;
  card: number;
  credit: number;
} {
  if (b.paymentBreakdown && (b.paymentMode === 'SPLIT' || b.paymentMode === 'CREDIT')) {
    return {
      cash: Number(b.paymentBreakdown.cashAmount || 0),
      upi: Number(b.paymentBreakdown.upiAmount || 0),
      card: Number(b.paymentBreakdown.cardAmount || 0),
      credit: Number(b.paymentBreakdown.creditAmount ?? b.pendingAmount ?? 0)
    };
  }
  if (b.paymentMode === 'CASH') return { cash: b.paidAmount, upi: 0, card: 0, credit: b.pendingAmount };
  if (b.paymentMode === 'UPI') return { cash: 0, upi: b.paidAmount, card: 0, credit: b.pendingAmount };
  if (b.paymentMode === 'CARD') return { cash: 0, upi: 0, card: b.paidAmount, credit: b.pendingAmount };
  return { cash: 0, upi: 0, card: 0, credit: b.pendingAmount };
}

/**
 * Original Point-of-Sale Revenue Attribution (REP-01).
 * Reconciles Cash + UPI + Card + Credit Originated + Unattributed Paid === netAmount
 * regardless of subsequent Udhaar settlements.
 */
export function getBillOriginalPaymentAttribution(b: AdminBill): {
  cash: number;
  upi: number;
  card: number;
  creditOriginated: number;
  unattributedPaid: number;
} {
  const net = Number(b.netAmount || 0);
  if (b.paymentMode === 'CREDIT') {
    if (b.paymentBreakdown) {
      const cash = Number(b.paymentBreakdown.cashAmount || 0);
      const upi = Number(b.paymentBreakdown.upiAmount || 0);
      const card = Number(b.paymentBreakdown.cardAmount || 0);
      if (cash + upi + card > 0.009) {
        const creditOriginated = Number(Math.max(0, net - cash - upi - card).toFixed(2));
        return { cash, upi, card, creditOriginated, unattributedPaid: 0 };
      }
    }
    return { cash: 0, upi: 0, card: 0, creditOriginated: net, unattributedPaid: 0 };
  }
  if (b.paymentMode === 'SPLIT' || (b.paymentBreakdown && (b.paymentMode === 'CASH' || b.paymentMode === 'UPI' || b.paymentMode === 'CARD'))) {
    if (b.paymentBreakdown) {
      const cash = Number(b.paymentBreakdown.cashAmount || 0);
      const upi = Number(b.paymentBreakdown.upiAmount || 0);
      const card = Number(b.paymentBreakdown.cardAmount || 0);
      const creditOriginated = Number(Math.max(0, net - cash - upi - card).toFixed(2));
      return { cash, upi, card, creditOriginated, unattributedPaid: 0 };
    }
    const creditOriginated = Math.min(net, Math.max(0, Number(b.pendingAmount || 0)));
    const unattributedPaid = Number(Math.max(0, net - creditOriginated).toFixed(2));
    return { cash: 0, upi: 0, card: 0, creditOriginated, unattributedPaid };
  }
  if (b.paymentMode === 'CASH') {
    return { cash: net, upi: 0, card: 0, creditOriginated: 0, unattributedPaid: 0 };
  }
  if (b.paymentMode === 'UPI') {
    return { cash: 0, upi: net, card: 0, creditOriginated: 0, unattributedPaid: 0 };
  }
  if (b.paymentMode === 'CARD') {
    return { cash: 0, upi: 0, card: net, creditOriginated: 0, unattributedPaid: 0 };
  }
  return { cash: 0, upi: 0, card: 0, creditOriginated: 0, unattributedPaid: net };
}

export function resolveCustomerPaymentShopId(
  p: CustomerPaymentRecord,
  billShopByNo: Map<string, string>
): string | undefined {
  if (p.shopId && p.shopId.trim() !== '') {
    return p.shopId.trim();
  }
  if (!p.billNo || !p.billNo.trim()) {
    return undefined;
  }
  const tokens = p.billNo
    .split(',')
    .map(t => t.trim().toUpperCase())
    .filter(Boolean);
  if (tokens.length === 0) return undefined;
  const resolvedShops = new Set<string>();
  for (const tok of tokens) {
    const sid = billShopByNo.get(tok);
    if (!sid) return undefined;
    resolvedShops.add(sid);
  }
  return resolvedShops.size === 1 ? Array.from(resolvedShops)[0] : undefined;
}

export function summarizeUdharCollections(
  customerPayments: CustomerPaymentRecord[],
  bills: AdminBill[],
  dateFrom: string,
  dateTo: string,
  shopId: string = 'all'
): {
  cash: number;
  upi: number;
  card: number;
  total: number;
  count: number;
  recoveryTotal: number;
  legacyUnphasedTotal: number;
  upfrontExcludedTotal: number;
  unscopedSkippedCount: number;
} {
  const billShopByNo = new Map<string, string>();
  bills.forEach(b => {
    if (b.billNo && b.shopId) billShopByNo.set(b.billNo.trim().toUpperCase(), b.shopId);
  });
  let cash = 0;
  let upi = 0;
  let card = 0;
  let count = 0;
  let recoveryTotal = 0;
  let legacyUnphasedTotal = 0;
  let upfrontExcludedTotal = 0;
  let unscopedSkippedCount = 0;

  for (const p of customerPayments || []) {
    if (p.date < dateFrom || p.date > dateTo) continue;
    const amt = Number(p.amount || 0);
    if (amt <= 0) continue;

    const matchedShop = resolveCustomerPaymentShopId(p, billShopByNo);
    if (shopId !== 'all' && matchedShop !== shopId) {
      if (!matchedShop) unscopedSkippedCount += 1;
      continue;
    }

    if (p.receiptPhase === 'UPFRONT') {
      upfrontExcludedTotal += amt;
      continue;
    }

    count += 1;
    if (p.receiptPhase === 'RECOVERY') recoveryTotal += amt;
    else legacyUnphasedTotal += amt;

    if (p.method === 'CASH') cash += amt;
    else if (p.method === 'UPI') upi += amt;
    else if (p.method === 'CARD') card += amt;
  }
  return {
    cash: Number(cash.toFixed(2)),
    upi: Number(upi.toFixed(2)),
    card: Number(card.toFixed(2)),
    total: Number((cash + upi + card).toFixed(2)),
    count,
    recoveryTotal: Number(recoveryTotal.toFixed(2)),
    legacyUnphasedTotal: Number(legacyUnphasedTotal.toFixed(2)),
    upfrontExcludedTotal: Number(upfrontExcludedTotal.toFixed(2)),
    unscopedSkippedCount
  };
}

export function toPaise(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100 + (amount >= 0 ? 1e-6 : -1e-6));
}

export function fromPaise(paise: number): number {
  return Number((Math.round(paise) / 100).toFixed(2));
}

export function validateExactSettlementAmount(
  amount: number,
  maxOutstanding: number
): { ok: true; amountPaise: number; maxPaise: number } | { ok: false; error: string; amountPaise: number; maxPaise: number } {
  const amountPaise = toPaise(amount);
  const maxPaise = Math.max(0, toPaise(maxOutstanding));
  if (!Number.isFinite(amount) || amountPaise <= 0) {
    return {
      ok: false,
      error: 'Enter a valid collection amount greater than ₹0.00.',
      amountPaise,
      maxPaise
    };
  }
  if (maxPaise <= 0 || amountPaise > maxPaise) {
    return {
      ok: false,
      error: `Collection amount ₹${fromPaise(amountPaise).toFixed(2)} exceeds outstanding balance ₹${fromPaise(maxPaise).toFixed(2)}.`,
      amountPaise,
      maxPaise
    };
  }
  return { ok: true, amountPaise, maxPaise };
}

export interface UnifiedFinancialReconciliationSummary {
  dateFrom: string;
  dateTo: string;
  shopId: string;
  billCount: number;
  grossSales: number;
  discounts: number;
  netSales: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  netProfit: number;
  attribution: {
    cash: number;
    upi: number;
    card: number;
    creditOriginated: number;
    unattributedPaid: number;
  };
  collections: ReturnType<typeof summarizeUdharCollections>;
  outstandingReceivables: number;
  customerBalanceTotal: number;
  receivablesVariance: number;
  unsettledCreditWithoutReceiptAmount: number;
  unsettledCreditWithoutReceiptBills: string[];
  excessUnallocatedReceiptAmount: number;
  ambiguousCrossShopReceipts: number;
  billAllocatedReceipts: Record<string, number>;
}

export function computeUnifiedFinancialReconciliationSummary(
  store: AdminStoreData,
  dateFrom: string,
  dateTo: string,
  shopId: string = 'all'
): UnifiedFinancialReconciliationSummary {
  // Global chronological reconstruction across ALL bills and payments before applying window or branch filters
  const allNonCancelledBills = (store.bills || []).filter(b => b.status !== 'Cancelled');
  const globalBillByNo = new Map<string, AdminBill>();
  const remainingCreditPaiseByBillNo = new Map<string, number>();
  const allocatedPaiseByBillNo = new Map<string, number>();

  for (const b of allNonCancelledBills) {
    const normNo = (b.billNo || '').trim().toUpperCase();
    if (!normNo) continue;
    globalBillByNo.set(normNo, b);
    const creditOrigPaise = Math.max(0, toPaise(getBillOriginalPaymentAttribution(b).creditOriginated));
    remainingCreditPaiseByBillNo.set(normNo, (remainingCreditPaiseByBillNo.get(normNo) || 0) + creditOrigPaise);
  }

  const seenPaymentKeys = new Set<string>();
  const sortedPayments = [...(store.customerPayments || [])].sort((a, b) => {
    const dc = (a.date || '').localeCompare(b.date || '');
    if (dc !== 0) return dc;
    return (a.id || '').localeCompare(b.id || '');
  });

  let excessUnallocatedPaise = 0;
  let ambiguousCrossShopReceipts = 0;

  for (const cp of sortedPayments) {
    const dedupKey = cp.operationId
      ? `op:${cp.operationId}`
      : `id:${cp.id}::${cp.date}::${toPaise(cp.amount || 0)}::${cp.method}::${(cp.billNo || '').trim().toUpperCase()}`;
    if (seenPaymentKeys.has(dedupKey)) continue;
    seenPaymentKeys.add(dedupKey);

    if (cp.receiptPhase === 'UPFRONT') continue;
    let remainingPaise = toPaise(cp.amount || 0);
    if (remainingPaise <= 0) continue;

    const inScopeWindow = cp.date >= dateFrom && cp.date <= dateTo;

    if (Array.isArray(cp.allocations) && cp.allocations.length > 0) {
      let anyInScopeBill = false;
      for (const alloc of cp.allocations) {
        if (remainingPaise <= 0) break;
        const tok = (alloc.billNo || '').trim().toUpperCase();
        const billObj = globalBillByNo.get(tok);
        const capPaise = Math.max(0, remainingCreditPaiseByBillNo.get(tok) || 0);
        const reqPaise = Math.min(remainingPaise, toPaise(alloc.amount || 0));
        const applyPaise = Math.min(reqPaise, capPaise);
        if (applyPaise > 0) {
          allocatedPaiseByBillNo.set(tok, (allocatedPaiseByBillNo.get(tok) || 0) + applyPaise);
          remainingCreditPaiseByBillNo.set(tok, Math.max(0, capPaise - applyPaise));
          remainingPaise -= applyPaise;
        }
        if (billObj && (shopId === 'all' || billObj.shopId === shopId)) anyInScopeBill = true;
      }
      if (remainingPaise > 0 && inScopeWindow && (shopId === 'all' || cp.shopId === shopId || anyInScopeBill)) {
        excessUnallocatedPaise += remainingPaise;
      }
      continue;
    }

    const toks = Array.from(
      new Set(
        (cp.billNo || '')
          .split(',')
          .map(t => t.trim().toUpperCase())
          .filter(Boolean)
      )
    );
    const matchingBills = toks
      .map(tok => globalBillByNo.get(tok))
      .filter((b): b is AdminBill => Boolean(b));

    const referencedShops = new Set(matchingBills.map(b => b.shopId).filter(Boolean));
    const isAmbiguousCrossShop = !cp.shopId?.trim() && referencedShops.size > 1;
    if (isAmbiguousCrossShop) {
      if (inScopeWindow && (shopId === 'all' || referencedShops.has(shopId))) {
        ambiguousCrossShopReceipts += 1;
      }
      // Explicitly unresolved cross-shop historical receipt: never guess which branch received it
      continue;
    }

    // Deterministic chronological bill order makes allocation independent of billNo reference string order
    const orderedBills = [...matchingBills].sort((a, b) => {
      const dc = (a.date || '').localeCompare(b.date || '');
      if (dc !== 0) return dc;
      return (a.billNo || '').localeCompare(b.billNo || '');
    });

    for (const matchedBill of orderedBills) {
      if (remainingPaise <= 0) break;
      const tok = (matchedBill.billNo || '').trim().toUpperCase();
      const capPaise = Math.max(0, remainingCreditPaiseByBillNo.get(tok) || 0);
      if (capPaise <= 0) continue;
      const applyPaise = Math.min(remainingPaise, capPaise);
      allocatedPaiseByBillNo.set(tok, (allocatedPaiseByBillNo.get(tok) || 0) + applyPaise);
      remainingCreditPaiseByBillNo.set(tok, Math.max(0, capPaise - applyPaise));
      remainingPaise -= applyPaise;
    }

    if (remainingPaise > 0 && inScopeWindow && matchingBills.length > 0) {
      const inShopScope =
        shopId === 'all' ||
        cp.shopId === shopId ||
        matchingBills.some(b => b.shopId === shopId);
      if (inShopScope) {
        excessUnallocatedPaise += remainingPaise;
      }
    }
  }

  const activeBills = allNonCancelledBills.filter(
    b =>
      b.date >= dateFrom &&
      b.date <= dateTo &&
      (shopId === 'all' || b.shopId === shopId)
  );
  const billAllocatedReceipts: Record<string, number> = {};

  let grossSales = 0;
  let discounts = 0;
  let netSales = 0;
  let cogs = 0;
  let outstandingReceivables = 0;
  let unsettledCreditWithoutReceiptAmount = 0;
  const unsettledCreditWithoutReceiptBills: string[] = [];
  const attribution = { cash: 0, upi: 0, card: 0, creditOriginated: 0, unattributedPaid: 0 };

  for (const b of activeBills) {
    grossSales += Number(b.grossAmount || b.netAmount || 0);
    discounts += Number(b.discountAmount || 0);
    netSales += Number(b.netAmount || 0);
    cogs += Number(b.costTotal || 0);
    outstandingReceivables += Number(b.pendingAmount || 0);
    const attr = getBillOriginalPaymentAttribution(b);
    attribution.cash += attr.cash;
    attribution.upi += attr.upi;
    attribution.card += attr.card;
    attribution.creditOriginated += attr.creditOriginated;
    attribution.unattributedPaid += attr.unattributedPaid;

    const normNo = (b.billNo || '').trim().toUpperCase();
    const linkedPaidPaise = allocatedPaiseByBillNo.get(normNo) || 0;
    billAllocatedReceipts[normNo] = fromPaise(linkedPaidPaise);

    const settledCreditPaise = Math.max(0, toPaise(attr.creditOriginated) - toPaise(b.pendingAmount || 0));
    if (settledCreditPaise > 1) {
      const missingReceiptPaise = Math.max(0, settledCreditPaise - linkedPaidPaise);
      if (missingReceiptPaise > 1) {
        unsettledCreditWithoutReceiptAmount += fromPaise(missingReceiptPaise);
        unsettledCreditWithoutReceiptBills.push(b.billNo);
      }
    }
  }

  const uniqueDedupPayments = Array.from(
    sortedPayments.reduce((map, cp) => {
      const key = cp.operationId
        ? `op:${cp.operationId}`
        : `id:${cp.id}::${cp.date}::${toPaise(cp.amount || 0)}::${cp.method}::${(cp.billNo || '').trim().toUpperCase()}`;
      if (!map.has(key)) map.set(key, cp);
      return map;
    }, new Map<string, CustomerPaymentRecord>()).values()
  );
  const collections = summarizeUdharCollections(uniqueDedupPayments, store.bills || [], dateFrom, dateTo, shopId);
  const expenses = Number(
    (store.expenses || [])
      .filter(e => isExpenseRecognized(e) && e.date >= dateFrom && e.date <= dateTo && (shopId === 'all' || e.shopId === shopId))
      .reduce((s, e) => s + Number(e.amount || 0), 0)
      .toFixed(2)
  );
  const cleanNetSales = Number(netSales.toFixed(2));
  const cleanCogs = Number(cogs.toFixed(2));
  const grossProfit = Number((cleanNetSales - cleanCogs).toFixed(2));
  const netProfit = Number((grossProfit - expenses).toFixed(2));
  const customerBalanceTotal = Number((store.customers || []).reduce((s, c) => s + Number(c.balance || 0), 0).toFixed(2));
  const cleanOutstanding = Number(outstandingReceivables.toFixed(2));
  const allTimeScopedOutstanding = Number(
    allNonCancelledBills
      .filter(b => shopId === 'all' || b.shopId === shopId)
      .reduce((s, b) => s + Number(b.pendingAmount || 0), 0)
      .toFixed(2)
  );
  const receivablesVariance = shopId === 'all'
    ? Number((customerBalanceTotal - allTimeScopedOutstanding).toFixed(2))
    : 0;

  return {
    dateFrom,
    dateTo,
    shopId,
    billCount: activeBills.length,
    grossSales: Number(grossSales.toFixed(2)),
    discounts: Number(discounts.toFixed(2)),
    netSales: cleanNetSales,
    cogs: cleanCogs,
    grossProfit,
    expenses,
    netProfit,
    attribution: {
      cash: Number(attribution.cash.toFixed(2)),
      upi: Number(attribution.upi.toFixed(2)),
      card: Number(attribution.card.toFixed(2)),
      creditOriginated: Number(attribution.creditOriginated.toFixed(2)),
      unattributedPaid: Number(attribution.unattributedPaid.toFixed(2))
    },
    collections,
    outstandingReceivables: cleanOutstanding,
    customerBalanceTotal,
    receivablesVariance,
    unsettledCreditWithoutReceiptAmount: Number(unsettledCreditWithoutReceiptAmount.toFixed(2)),
    unsettledCreditWithoutReceiptBills,
    excessUnallocatedReceiptAmount: fromPaise(excessUnallocatedPaise),
    ambiguousCrossShopReceipts,
    billAllocatedReceipts
  };
}

export interface DayEndCashReconciliation {
  dateIso: string;
  shopId: string;
  openingBalance: number;
  openingBalanceStatus: 'confirmed' | 'missing';
  openingBalanceDate?: string;
  unscopedLegacyCount: number;
  todayTotalSales: number;
  todayBillCount: number;
  todayCashSales: number;
  todayUpiSales: number;
  todayCardSales: number;
  todayCreditOriginated: number;
  todayCashUdhaarCollections: number;
  todayCashRefunds: number;
  todayExpenses: number;
  todayPaidIn: number;
  todayPaidOut: number;
  expectedNetCash: number;
  todayTally?: CashDenominationLog;
}

export function computeDayEndCashReconciliation(
  store: AdminStoreData,
  dateIso: string,
  shopId: string = 'all'
): DayEndCashReconciliation {
  const activeBills = (store.bills || []).filter(
    b => b.status !== 'Cancelled' && b.date === dateIso && (shopId === 'all' || b.shopId === shopId)
  );
  const todayTotalSales = Number(activeBills.reduce((s, b) => s + Number(b.netAmount || 0), 0).toFixed(2));
  let todayCashSales = 0;
  let todayUpiSales = 0;
  let todayCardSales = 0;
  let todayCreditOriginated = 0;
  for (const b of activeBills) {
    const attr = getBillOriginalPaymentAttribution(b);
    todayCashSales += attr.cash;
    todayUpiSales += attr.upi;
    todayCardSales += attr.card;
    todayCreditOriginated += attr.creditOriginated;
  }
  const collections = summarizeUdharCollections(store.customerPayments || [], store.bills || [], dateIso, dateIso, shopId);
  const todayCashUdhaarCollections = collections.cash;
  const todayCashReturnsList = (store.salesReturns || []).filter(
    r => r.date === dateIso && (shopId === 'all' || r.shopId === shopId)
  );
  const todayCashRefunds = Number(
    todayCashReturnsList.reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2)
  );
  const todayExpenses = Number(
    (store.expenses || [])
      .filter(e => isExpenseRecognized(e) && e.date === dateIso && (shopId === 'all' || e.shopId === shopId))
      .reduce((s, e) => s + Number(e.amount || 0), 0)
      .toFixed(2)
  );

  const logs = store.denominationLogs || [];
  const inScope = (d: CashDenominationLog) => (shopId === 'all' ? true : d.shopId === shopId);
  const todayTallies = logs.filter(d => d.date === dateIso && inScope(d));
  let todayTally: CashDenominationLog | undefined = todayTallies[0];
  if (shopId === 'all' && todayTallies.length > 0) {
    const latestTodayByShop = new Map<string, CashDenominationLog>();
    for (const t of todayTallies) {
      const sk = (t.shopId || '__legacy__').trim() || '__legacy__';
      if (!latestTodayByShop.has(sk)) {
        latestTodayByShop.set(sk, t);
      }
    }
    const list = Array.from(latestTodayByShop.values());
    if (list.length > 1) {
      todayTally = {
        id: list[0].id,
        date: dateIso,
        shopId: 'all',
        cashier: `${list.length} Shops`,
        notesTotal: Number(list.reduce((s, x) => s + Number(x.notesTotal || 0), 0).toFixed(2)),
        paidIn: Number(list.reduce((s, x) => s + Number(x.paidIn || 0), 0).toFixed(2)),
        paidOut: Number(list.reduce((s, x) => s + Number(x.paidOut || 0), 0).toFixed(2)),
        closingNet: Number(list.reduce((s, x) => s + Number(x.closingNet || 0), 0).toFixed(2)),
        note: `${list.length} shop tallies combined`
      };
    } else {
      todayTally = list[0];
    }
  }
  const priorLogs = logs
    .filter(d => d.date < dateIso && inScope(d))
    .sort((a, b) => b.date.localeCompare(a.date));
  let priorTally: CashDenominationLog | undefined;
  let openingBalance = 0;
  if (shopId === 'all') {
    const latestByShop = new Map<string, CashDenominationLog>();
    for (const d of priorLogs) {
      const sk = (d.shopId || '__legacy__').trim() || '__legacy__';
      if (!latestByShop.has(sk)) {
        latestByShop.set(sk, d);
      }
    }
    const perShopLatest = Array.from(latestByShop.values());
    priorTally = perShopLatest.sort((a, b) => b.date.localeCompare(a.date))[0];
    openingBalance = Number(perShopLatest.reduce((s, d) => s + Number(d.closingNet || 0), 0).toFixed(2));
  } else {
    priorTally = priorLogs[0];
    openingBalance = priorTally ? Number(priorTally.closingNet || 0) : 0;
  }
  const unscopedLegacyCount = shopId === 'all'
    ? 0
    : logs.filter(d => !d.shopId).length + (store.salesReturns || []).filter(r => r.date === dateIso && !r.shopId).length;
  const normalizeVchDateIso = (raw?: string): string => {
    const t = (raw || '').trim();
    const dmy = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (dmy) {
      const yr = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
      return `${yr}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
    return t.slice(0, 10);
  };
  const voucherPaidIn = Number(
    (store.vouchers || [])
      .filter(
        v =>
          normalizeVchDateIso(v.date) === dateIso &&
          v.type === 'Receipt' &&
          v.voucherNo.startsWith('PIO-') &&
          (shopId === 'all' || v.shopId === shopId)
      )
      .reduce((s, v) => s + Number(v.amount || 0), 0)
      .toFixed(2)
  );
  const tallyPaidIn = todayTallies.reduce((s, t) => s + Number(t.paidIn || 0), 0);
  const todayPaidIn = Number((tallyPaidIn + voucherPaidIn).toFixed(2));
  const todayPaidOut = Number(todayTallies.reduce((s, t) => s + Number(t.paidOut || 0), 0).toFixed(2));
  const expectedNetCash = Number(
    (
      openingBalance +
      todayCashSales +
      todayCashUdhaarCollections -
      todayCashRefunds -
      todayExpenses +
      todayPaidIn -
      todayPaidOut
    ).toFixed(2)
  );

  return {
    dateIso,
    shopId,
    openingBalance,
    openingBalanceStatus: priorTally ? 'confirmed' : 'missing',
    openingBalanceDate: priorTally?.date,
    unscopedLegacyCount,
    todayTotalSales,
    todayBillCount: activeBills.length,
    todayCashSales: Number(todayCashSales.toFixed(2)),
    todayUpiSales: Number(todayUpiSales.toFixed(2)),
    todayCardSales: Number(todayCardSales.toFixed(2)),
    todayCreditOriginated: Number(todayCreditOriginated.toFixed(2)),
    todayCashUdhaarCollections,
    todayCashRefunds,
    todayExpenses,
    todayPaidIn,
    todayPaidOut,
    expectedNetCash,
    todayTally
  };
}

export function buildDailyClosingWhatsAppMessage(store: AdminStoreData): string {
  const today = todayStr(0);
  const activeBills = store.bills.filter(b => b.status !== 'Cancelled');
  const todayBills = activeBills.filter(b => b.date === today);
  const todaySales = todayBills.reduce((s, b) => s + b.netAmount, 0);
  const todayProfit = todayBills.reduce((s, b) => s + (b.netAmount - b.costTotal), 0);
  const cashSum = todayBills.reduce((s, b) => s + getBillPaymentTotals(b).cash, 0);
  const upiSum = todayBills.reduce((s, b) => s + getBillPaymentTotals(b).upi, 0);
  const cardSum = todayBills.reduce((s, b) => s + getBillPaymentTotals(b).card, 0);
  const creditPending = activeBills.reduce((s, b) => s + b.pendingAmount, 0);
  const todayExp = store.expenses.filter(e => isExpenseRecognized(e) && e.date === today).reduce((s, e) => s + e.amount, 0);
  const lowCount = store.products.filter(p => p.currentStock > 0 && p.currentStock <= p.lowStockThreshold).length;
  const outCount = store.products.filter(p => p.currentStock <= 0).length;

  return [
    `*BARAKAH BEPAAR - DAILY CLOSING REPORT*`,
    `Date: ${new Date().toLocaleDateString('en-IN')}`,
    `Active Shops: ${store.shops.filter(s => s.status === 'Active').length} / ${MAX_STANDARD_SHOPS}`,
    ``,
    `*Today Sales:* ${formatINR(todaySales)} (${todayBills.length} bills)`,
    `*Today Gross Profit:* ${formatINR(todayProfit)}`,
    `*Today Expenses:* ${formatINR(todayExp)}`,
    ``,
    `*Collections Split:*`,
    `- Cash: ${formatINR(cashSum)}`,
    `- UPI: ${formatINR(upiSum)}`,
    `- Card: ${formatINR(cardSum)}`,
    `*Total Pending Udhaar:* ${formatINR(creditPending)}`,
    ``,
    `*Stock Alerts:* ${lowCount} Low Stock | ${outCount} Out of Stock`,
    `_Sent via Barakah Bepaar Admin HQ_`
  ].join('\n');
}

export function getConfiguredUpiAccounts(storeOverride?: AdminStoreData): UpiAccountConfig[] {
  const store = storeOverride || loadAdminStore();
  const configured = store.company?.upiAccounts;
  if (Array.isArray(configured) && configured.length > 0) {
    return DEFAULT_UPI_ACCOUNTS.map(def => {
      const found = configured.find(c => c.id === def.id);
      return found ? { id: def.id, label: found.label || def.label, upiId: found.upiId || '' } : def;
    });
  }
  return DEFAULT_UPI_ACCOUNTS;
}

function buildPaymentSummaryText(bill: {
  paymentMode: AdminBill['paymentMode'];
  upiSlot?: UpiSlotId;
  upiLabel?: string;
  paymentBreakdown?: PaymentSplitBreakdown;
  netAmount: number;
  paidAmount: number;
}): string {
  if (bill.paymentMode === 'SPLIT' && bill.paymentBreakdown) {
    const parts: string[] = [];
    if (bill.paymentBreakdown.cashAmount > 0) parts.push(`Cash ₹${bill.paymentBreakdown.cashAmount.toFixed(0)}`);
    if (bill.paymentBreakdown.upiAmount > 0) {
      parts.push(`${bill.paymentBreakdown.upiLabel || bill.paymentBreakdown.upiSlot || 'UPI'} ₹${bill.paymentBreakdown.upiAmount.toFixed(0)}`);
    }
    if (bill.paymentBreakdown.cardAmount > 0) parts.push(`Card ₹${bill.paymentBreakdown.cardAmount.toFixed(0)}`);
    if (bill.paymentBreakdown.creditAmount > 0) parts.push(`Credit ₹${bill.paymentBreakdown.creditAmount.toFixed(0)}`);
    return parts.length > 0 ? `SPLIT (${parts.join(' + ')})` : 'SPLIT';
  }
  if (bill.paymentMode === 'UPI') {
    return bill.upiLabel ? `${bill.upiLabel}` : bill.upiSlot || 'UPI';
  }
  return bill.paymentMode;
}

function summarizeBillItemChanges(
  oldItems: AdminBillLineItem[],
  newItems: AdminBillLineItem[]
): string[] {
  const keyOf = (it: AdminBillLineItem) =>
    `${it.productId}::${it.variantId || ''}::${(it.unit || '').trim().toLowerCase()}`;
  const oldMap = new Map<string, { name: string; qty: number; rate: number }>();
  const newMap = new Map<string, { name: string; qty: number; rate: number }>();
  oldItems.forEach(it => {
    const k = keyOf(it);
    const prev = oldMap.get(k);
    oldMap.set(k, {
      name: it.name,
      qty: Number(((prev?.qty || 0) + it.qty).toFixed(4)),
      rate: Number(it.rate || 0)
    });
  });
  newItems.forEach(it => {
    const k = keyOf(it);
    const prev = newMap.get(k);
    newMap.set(k, {
      name: it.name,
      qty: Number(((prev?.qty || 0) + it.qty).toFixed(4)),
      rate: Number(it.rate || 0)
    });
  });

  const changes: string[] = [];
  newMap.forEach((nVal, k) => {
    const oVal = oldMap.get(k);
    if (!oVal) {
      changes.push(`Added ${nVal.qty}x ${nVal.name}`);
    } else {
      if (Math.abs(oVal.qty - nVal.qty) > 0.0001) {
        changes.push(`${nVal.name}: ${oVal.qty} → ${nVal.qty}`);
      }
      if (Math.abs(oVal.rate - nVal.rate) > 0.001) {
        changes.push(`${nVal.name} rate: ₹${oVal.rate} → ₹${nVal.rate}`);
      }
    }
  });
  oldMap.forEach((oVal, k) => {
    if (!newMap.has(k)) {
      changes.push(`Removed ${oVal.qty}x ${oVal.name}`);
    }
  });
  return changes;
}

function canonicalBillSnapshotString(b: {
  customerCode: string;
  customerName: string;
  saleType: string;
  grossAmount: number;
  discountAmount: number;
  deliveryCharge?: number;
  miscAmount?: number;
  cardSurchargePercent?: number;
  cardSurchargeAmount?: number;
  pointsRedeemed?: number;
  isGstBill?: boolean;
  roundOff?: number;
  netAmount: number;
  paidAmount: number;
  pendingAmount: number;
  paymentMode: string;
  upiSlot?: string;
  upiLabel?: string;
  paymentBreakdown?: PaymentSplitBreakdown;
  items?: AdminBillLineItem[];
}): string {
  const normItems = (b.items || []).map(it => ({
    productId: it.productId,
    variantId: it.variantId || '',
    unit: (it.unit || '').trim().toLowerCase(),
    qty: Number((Number(it.qty) || 0).toFixed(4)),
    rate: Number((Number(it.rate) || 0).toFixed(6)),
    total: Number((Number(it.total) || 0).toFixed(2))
  }));
  return JSON.stringify({
    customerCode: (b.customerCode || 'F1').trim().toUpperCase(),
    customerName: (b.customerName || 'CASH').trim(),
    saleType: b.saleType,
    grossAmount: Number((Number(b.grossAmount) || 0).toFixed(2)),
    discountAmount: Number((Number(b.discountAmount) || 0).toFixed(2)),
    deliveryCharge: Number((Number(b.deliveryCharge) || 0).toFixed(2)),
    miscAmount: Number((Number(b.miscAmount) || 0).toFixed(2)),
    pointsRedeemed: Number((Number(b.pointsRedeemed) || 0).toFixed(2)),
    isGstBill: b.isGstBill !== false,
    roundOff: Number((Number(b.roundOff) || 0).toFixed(2)),
    netAmount: Number((Number(b.netAmount) || 0).toFixed(2)),
    paidAmount: Number((Number(b.paidAmount) || 0).toFixed(2)),
    pendingAmount: Number((Number(b.pendingAmount) || 0).toFixed(2)),
    paymentMode: (b.paymentMode || 'CASH').toUpperCase(),
    upiSlot: b.upiSlot || '',
    upiLabel: b.upiLabel || '',
    paymentBreakdown: b.paymentBreakdown
      ? {
        cashAmount: Number((b.paymentBreakdown.cashAmount || 0).toFixed(2)),
        upiAmount: Number((b.paymentBreakdown.upiAmount || 0).toFixed(2)),
        cardAmount: Number((b.paymentBreakdown.cardAmount || 0).toFixed(2)),
        creditAmount: Number((b.paymentBreakdown.creditAmount || 0).toFixed(2)),
        upiSlot: b.paymentBreakdown.upiSlot || ''
      }
      : null,
    items: normItems
  });
}

export function recordPosInvoiceToAdminStore(
  inv: Invoice,
  cashierUsername = 'SHOP1',
  userShopId?: string,
  editingBillId?: string
): AdminBill {
  const store = loadAdminStore();
  const activeShop =
    (userShopId ? store.shops.find(s => s.id === userShopId) : undefined) ||
    store.shops.find(s => s.cashierUsername.toUpperCase() === cashierUsername.toUpperCase()) ||
    store.shops[0];
  const shopId = activeShop?.id || userShopId || 'shop-1';
  const shopCode = activeShop?.code || 'SH1';

  const lineItems: AdminBillLineItem[] = inv.items.map(it => {
    const baseProdId = it.product.baseProductId || it.product.id;
    const prod = store.products.find(p => p.id === baseProdId || p.code === it.product.code);
    const factor = it.factorToBase ?? it.product.factorToBase ?? 1;
    const baseQtyDeducted = it.baseQtyDeducted ?? Number((it.quantity * factor).toFixed(4));
    const unitCost = prod
      ? (typeof prod.purchasePrice === 'number' && Number.isFinite(prod.purchasePrice) ? prod.purchasePrice : 0)
      : Number((it.rate * 0.78).toFixed(6));
    const stockMode = it.product.stockMode || 'master';
    const unitLabel = it.unit || it.product.unit;
    const rawName = it.product.name || '';
    const escapedUnit = unitLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cleanedName = rawName.replace(new RegExp(`\\s*\\[${escapedUnit}\\]$`), '');
    const unitTag = it.unit && it.unit !== prod?.unit ? ` [${it.unit}]` : '';
    const rawFloor = it.hqBaseRate ?? it.product.hqBaseRate ?? prod?.rate ?? it.rate;
    const isLegacyUnattributedLine =
      !it.taxSlabId &&
      it.cgstRate === undefined &&
      it.sgstRate === undefined &&
      it.cessRate === undefined &&
      it.taxRate === undefined &&
      !it.taxClassification &&
      it.cgstAmount === undefined &&
      it.sgstAmount === undefined &&
      (it.taxPercent || 0) === 0 &&
      (it.cessPercent || 0) === 0 &&
      (it.cessAmount || 0) === 0;
    return {
      productId: prod?.id || baseProdId,
      shopId,
      variantId: it.product.variantId,
      variantLabel: it.product.variantLabel,
      unit: unitLabel,
      factorToBase: Number(factor.toFixed(8)),
      baseQtyDeducted,
      stockMode: 'master',
      hqBaseRate: Number((Math.max(0, rawFloor) * 1).toFixed(6)),
      ...(it.promoNote ? { promoNote: it.promoNote } : {}),
      ...(it.product.hsnCode || prod?.hsnCode ? { hsnCode: it.product.hsnCode || prod?.hsnCode } : {}),
      ...(!isLegacyUnattributedLine
        ? {
          ...(it.taxSlabId || it.product.taxSlabId ? { taxSlabId: it.taxSlabId || it.product.taxSlabId } : {}),
          taxPercent: it.taxPercent,
          ...(typeof it.cgstRate === 'number' ? { cgstRate: it.cgstRate } : {}),
          ...(typeof it.sgstRate === 'number' ? { sgstRate: it.sgstRate } : {}),
          ...(typeof it.cessRate === 'number' ? { cessRate: it.cessRate } : {}),
          ...(typeof it.taxRate === 'number' ? { taxRate: it.taxRate } : {}),
          ...(it.taxClassification ? { taxClassification: it.taxClassification } : {}),
          cgstAmount: it.cgstAmount ?? Number(((it.taxAmount || 0) / 2).toFixed(2)),
          sgstAmount: it.sgstAmount ?? Number(((it.taxAmount || 0) / 2).toFixed(2)),
          cessPercent: it.cessPercent ?? 0,
          cessAmount: it.cessAmount ?? 0
        }
        : {}),
      code: it.product.code,
      name: it.product.variantLabel
        ? cleanedName
        : `${cleanedName}${unitTag}`,
      qty: it.quantity,
      rate: it.rate,
      cost: Number((Math.max(0, unitCost) * factor).toFixed(6)),
      total: it.lineValue
    };
  });

  const costTotal = Number(lineItems.reduce((s, x) => s + x.cost * x.qty, 0).toFixed(2));
  const totalQty = lineItems.reduce((s, x) => s + x.qty, 0);
  const modeRaw = inv.payment.mode;
  const paymentMode: AdminBill['paymentMode'] =
    modeRaw === 'UPI'
      ? 'UPI'
      : modeRaw === 'SPLIT'
        ? 'SPLIT'
        : modeRaw === 'CARD'
          ? 'CARD'
          : modeRaw === 'CREDIT'
            ? 'CREDIT'
            : 'CASH';
  const paymentBreakdown: PaymentSplitBreakdown | undefined = inv.payment.split
    ? inv.payment.split
    : undefined;

  let paidAmount = 0;
  if (paymentMode === 'CREDIT') {
    paidAmount = 0;
  } else if (paymentMode === 'SPLIT' && paymentBreakdown) {
    paidAmount = Math.min(
      inv.netAmount,
      Number((paymentBreakdown.cashAmount + paymentBreakdown.upiAmount + paymentBreakdown.cardAmount).toFixed(2))
    );
  } else {
    paidAmount = Number.isFinite(inv.payment.paidAmount)
      ? Math.min(inv.netAmount, Math.max(0, inv.payment.paidAmount))
      : inv.netAmount;
  }
  const pendingAmount = Math.max(0, Number((inv.netAmount - paidAmount).toFixed(2)));

  const existingBill = editingBillId
    ? store.bills.find(b => b.id === editingBillId || b.billNo === inv.invoiceNo)
    : undefined;

  const uniqueBillId = existingBill ? existingBill.id : `${shopCode}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const stableOperationId = existingBill?.operationId || generateOperationId('bill');
  const dateCompact = todayStr(0).replace(/-/g, '').slice(2);
  const prefixedBillNo = existingBill
    ? existingBill.billNo
    : inv.invoiceNo.startsWith(`${shopCode}-`)
      ? inv.invoiceNo
      : `${shopCode}-${dateCompact}-${inv.invoiceNo}`;

  let editMetadata: Partial<AdminBill> = {};
  if (existingBill) {
    const candidateSaleType = inv.rateType.toLowerCase().includes('wholesale') || inv.rateType.includes('3') ? 'Wholesale' : 'Retail';
    const oldCanon = canonicalBillSnapshotString(existingBill);
    const newCanon = canonicalBillSnapshotString({
      customerCode: inv.customer.code,
      customerName: inv.customer.name,
      saleType: candidateSaleType,
      grossAmount: inv.grossAmount,
      discountAmount: inv.discountAmount,
      deliveryCharge: inv.deliveryCharge,
      miscAmount: inv.miscAmount,
      pointsRedeemed: inv.pointsRedeemed,
      isGstBill: inv.isGstBill,
      roundOff: inv.roundOff ?? 0,
      netAmount: inv.netAmount,
      paidAmount,
      pendingAmount,
      paymentMode,
      upiSlot: inv.payment.upiSlot,
      upiLabel: inv.payment.upiLabel,
      paymentBreakdown,
      items: lineItems
    });
    if (oldCanon === newCanon) {
      // No-op retry or saving unchanged edited invoice must NOT increment editCount or emit duplicate history
      return existingBill;
    }

    const prevPayText = buildPaymentSummaryText(existingBill);
    const nextPayText = buildPaymentSummaryText({
      paymentMode,
      upiSlot: inv.payment.upiSlot,
      upiLabel: inv.payment.upiLabel,
      paymentBreakdown,
      netAmount: inv.netAmount,
      paidAmount
    });
    const itemChanges = summarizeBillItemChanges(existingBill.items || [], lineItems);
    if ((existingBill.customerCode || 'F1').toUpperCase() !== inv.customer.code.toUpperCase()) {
      itemChanges.push(`Customer: ${existingBill.customerName} → ${inv.customer.name}`);
    }
    if (prevPayText !== nextPayText) {
      itemChanges.push(`Payment: ${prevPayText} → ${nextPayText}`);
    }
    if (Math.abs((existingBill.discountAmount || 0) - (inv.discountAmount || 0)) > 0.01) {
      itemChanges.push(`Discount: ₹${existingBill.discountAmount || 0} → ₹${inv.discountAmount || 0}`);
    }
    if (Math.abs((existingBill.deliveryCharge || 0) - (inv.deliveryCharge || 0)) > 0.01) {
      itemChanges.push(`Delivery: ₹${existingBill.deliveryCharge || 0} → ₹${inv.deliveryCharge || 0}`);
    }
    if (Math.abs(existingBill.netAmount - inv.netAmount) > 0.01) {
      itemChanges.push(`Net: ₹${existingBill.netAmount} → ₹${inv.netAmount}`);
    }
    const nowIso = new Date().toISOString();
    const nextEditCount = (existingBill.editCount || 0) + 1;
    const entry: BillEditEntry = {
      revision: nextEditCount,
      editedAt: nowIso,
      editedBy: cashierUsername,
      previousNet: existingBill.netAmount,
      newNet: inv.netAmount,
      previousPayment: prevPayText,
      newPayment: nextPayText,
      summary: itemChanges.length > 0 ? itemChanges.join(' · ') : 'Bill details updated'
    };
    editMetadata = {
      isEdited: true,
      editCount: nextEditCount,
      approvedEditCount: existingBill.approvedEditCount,
      editApprovedAt: existingBill.editApprovedAt,
      lastEditedAt: nowIso,
      lastEditedBy: cashierUsername,
      editHistory: [entry, ...(existingBill.editHistory || [])]
    };
  }

  const newBill: AdminBill = {
    id: uniqueBillId,
    billNo: prefixedBillNo,
    shopId,
    shopName: activeShop?.name || 'Barakah Main Store',
    date: existingBill?.date || todayStr(0),
    time: existingBill?.time || inv.time || new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
    customerCode: inv.customer.code,
    customerName: inv.customer.name,
    customerPhone: inv.customer.phone1,
    cashier: existingBill?.cashier || cashierUsername,
    itemsCount: inv.itemsCount,
    totalQty,
    categorySummary: lineItems[0]?.name || 'POS Retail',
    grossAmount: inv.grossAmount,
    discountAmount: inv.discountAmount,
    deliveryCharge: inv.deliveryCharge,
    miscAmount: inv.miscAmount,
    ...(inv.cardSurchargePercent ? { cardSurchargePercent: inv.cardSurchargePercent } : {}),
    ...(inv.cardSurchargeAmount ? { cardSurchargeAmount: inv.cardSurchargeAmount } : {}),
    ...(inv.taxClassification !== 'UNRESOLVED'
      ? {
        taxAmount: inv.taxAmount,
        cessAmount: inv.cessAmount ?? 0
      }
      : {}),
    pointsRedeemed: inv.pointsRedeemed,
    isGstBill: inv.isGstBill,
    ...(inv.taxClassification ? { taxClassification: inv.taxClassification } : {}),
    costTotal,
    roundOff: inv.roundOff ?? 0,
    netAmount: inv.netAmount,
    paidAmount,
    pendingAmount,
    paymentMode,
    upiSlot: inv.payment.upiSlot,
    upiLabel: inv.payment.upiLabel,
    paymentBreakdown,
    status: pendingAmount > 0 ? 'Credit Pending' : 'Completed',
    saleType: inv.rateType.toLowerCase().includes('wholesale') || inv.rateType.includes('3') ? 'Wholesale' : 'Retail',
    syncStatus: 'pending',
    operationId: stableOperationId,
    items: lineItems,
    ...editMetadata
  };

  // Compute exact 3-decimal stock deltas (always deducted strictly from this Shop's balance, never HQ)
  const oldItems = existingBill?.items || [];
  const nextProducts = store.products.map(p => {
    const oldMatching = oldItems.filter(l => l.productId === p.id);
    const newMatching = lineItems.filter(l => l.productId === p.id);
    if (oldMatching.length === 0 && newMatching.length === 0) return p;

    let deltaMilli = 0;
    oldMatching.forEach(l => {
      deltaMilli += toMilliUnits(l.baseQtyDeducted ?? l.qty);
    });
    newMatching.forEach(l => {
      deltaMilli -= toMilliUnits(l.baseQtyDeducted ?? l.qty);
    });

    const prevShopQty = p.shopStocks?.[shopId] ?? 0;
    const nextShopQty = Math.max(0, fromMilliUnits(toMilliUnits(prevShopQty) + deltaMilli));
    const nextShopStocks = {
      ...p.shopStocks,
      [shopId]: nextShopQty
    };

    return {
      ...p,
      currentStock: sumShopStocks(nextShopStocks),
      lastSoldDaysAgo: 0,
      shopStocks: nextShopStocks
    };
  });

  // Update customer balance, order stats, and earned/redeemed loyalty points
  let nextCustomers = store.customers;
  const oldPending = existingBill?.pendingAmount || 0;
  const oldNet = existingBill?.netAmount || 0;
  const newCustCodeUp = inv.customer.code.toUpperCase();
  const oldCustCodeUp = existingBill?.customerCode?.toUpperCase() || '';
  const customerSwapped = Boolean(existingBill && oldCustCodeUp && oldCustCodeUp !== newCustCodeUp);

  if (customerSwapped && oldCustCodeUp !== 'F1') {
    nextCustomers = nextCustomers.map(c =>
      c.code.toUpperCase() === oldCustCodeUp
        ? {
          ...c,
          balance: Math.max(0, Number((c.balance - oldPending).toFixed(2))),
          totalOrders: Math.max(0, (c.totalOrders || 1) - 1),
          totalSpent: Math.max(0, Number(((c.totalSpent || 0) - oldNet).toFixed(2)))
        }
        : c
    );
  }

  const pendingDelta = customerSwapped ? pendingAmount : Number((pendingAmount - oldPending).toFixed(2));
  const spentDelta = customerSwapped ? inv.netAmount : Number((inv.netAmount - oldNet).toFixed(2));
  const earnRate = typeof store.loyaltyEarnPer100 === 'number' ? store.loyaltyEarnPer100 : 1;
  const ptsEarned = !existingBill && paymentMode !== 'CREDIT' && earnRate > 0
    ? Math.floor((inv.netAmount / 100) * earnRate)
    : 0;
  const ptsRedeemed = existingBill
    ? Number((Math.max(0, inv.pointsRedeemed || 0) - Math.max(0, existingBill.pointsRedeemed || 0)).toFixed(2))
    : Math.max(0, inv.pointsRedeemed || 0);

  if (newCustCodeUp !== 'F1') {
    const exists = nextCustomers.some(c => c.code.toUpperCase() === newCustCodeUp);
    if (exists) {
      nextCustomers = nextCustomers.map(c =>
        c.code.toUpperCase() === newCustCodeUp
          ? {
            ...c,
            balance: Math.max(0, Number((c.balance + pendingDelta).toFixed(2))),
            points: Math.max(0, Number(((c.points || 0) - ptsRedeemed + ptsEarned).toFixed(2))),
            totalOrders: existingBill && !customerSwapped ? (c.totalOrders || 1) : (c.totalOrders || 0) + 1,
            totalSpent: Math.max(0, Number(((c.totalSpent || 0) + spentDelta).toFixed(2))),
            previousPurchase: todayStr(0)
          }
          : c
      );
    } else if (!existingBill || customerSwapped) {
      nextCustomers = [
        {
          ...inv.customer,
          balance: pendingAmount,
          points: Math.max(0, Number(((inv.customer.points || 0) - ptsRedeemed + ptsEarned).toFixed(2))),
          customerType: newBill.saleType,
          creditLimit: 10000,
          totalOrders: 1,
          totalSpent: inv.netAmount,
          previousPurchase: todayStr(0)
        },
        ...nextCustomers
      ];
    }
  }

  const nextBills = existingBill
    ? store.bills.map(b => (b.id === existingBill.id ? newBill : b))
    : [newBill, ...store.bills];

  saveAdminStore({
    ...store,
    products: nextProducts,
    customers: nextCustomers,
    bills: nextBills
  });

  lastPendingBillEnqueuePromise = enqueueBillForSync(newBill).then((queued) => {
    if (queued && typeof navigator !== 'undefined' && navigator.onLine && getApiToken()) {
      void syncOfflineData();
    }
    return queued;
  });
  return newBill;
}

let lastPendingBillEnqueuePromise: Promise<boolean> = Promise.resolve(true);

export async function awaitPendingBillEnqueue(): Promise<boolean> {
  return lastPendingBillEnqueuePromise;
}

function sendShopDeltaWithRevision(
  action: AdminDeltaAction,
  payload: Record<string, unknown>,
  onRejectedRollback?: () => void
): void {
  const tokenNow = getApiToken();
  const hasSession = Boolean(tokenNow || getApiSessionIdentity());
  if (!hasSession) return;
  const opId = generateOperationId(action === 'record_pos_event' ? 'ev' : 'op');
  const canDispatchOnline = Boolean(tokenNow) && !isAuthRequired() && (typeof navigator === 'undefined' || navigator.onLine);
  const inFlightUntil = new Date(Date.now() + 30_000).toISOString();
  void (async () => {
    const enq = await enqueueAdminDeltaOp(action, payload, {
      operationId: opId,
      status: 'pending',
      ...(canDispatchOnline ? { inFlightUntil } : {})
    });
    if (!enq.ok || !canDispatchOnline) return;
    try {
      const res =
        action === 'record_pos_event'
          ? await recordPosEventToApi(
            payload.type as 'sales_return' | 'expense' | 'denomination' | 'customer_receipt',
            (payload.data || {}) as Record<string, unknown>,
            enq.operationId
          )
          : await sendAdminDeltaToApi(action, payload, enq.operationId);
      if (typeof res?.storeRevision === 'number') {
        setPersistedStoreRevision(res.storeRevision);
      }
      await acknowledgeQueuedDeltaOp(enq.operationId, {
        generation: enq.generation,
        payloadHash: enq.payloadHash
      });
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      const msg = err instanceof Error ? err.message : 'Sync failed';
      if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422) {
        if (onRejectedRollback) {
          try {
            onRejectedRollback();
          } catch {}
        }
        await updateQueuedDeltaOpStatus(enq.operationId, 'rejected', {
          lastError: msg,
          lastHttpStatus: status,
          attempts: 1,
          expectedGeneration: enq.generation,
          expectedPayloadHash: enq.payloadHash
        });
      } else if (status === 401) {
        markAuthRevalidationNeeded();
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, { detail: { status: 401, message: msg } }));
        }
        await updateQueuedDeltaOpStatus(enq.operationId, 'pending', {
          lastError: 'Session expired. Sign in again to resume.',
          lastHttpStatus: 401,
          expectedGeneration: enq.generation,
          expectedPayloadHash: enq.payloadHash
        });
      } else {
        await updateQueuedDeltaOpStatus(enq.operationId, 'pending', {
          lastError: msg,
          lastHttpStatus: status,
          attempts: 1,
          expectedGeneration: enq.generation,
          expectedPayloadHash: enq.payloadHash
        });
      }
    }
  })();
}

function sendPosEventWithRevision(
  type: 'sales_return' | 'expense' | 'denomination' | 'customer_receipt',
  data: Record<string, unknown>,
  onRejectedRollback?: () => void
): void {
  sendShopDeltaWithRevision('record_pos_event', { type, data }, onRejectedRollback);
}

function syncShopTransferOp(
  transfer: ShopTransferRecord,
  productUpdates: { productId: string; shopStocks: Record<string, number> }[]
): void {
  if (!getApiToken() && !getApiSessionIdentity()) return;
  const payload = {
    operation: transfer.status === 'Received' ? 'receive' : 'dispatch',
    transfer,
    productUpdates,
    ...(productUpdates[0]
      ? { productId: productUpdates[0].productId, shopStocks: productUpdates[0].shopStocks }
      : {})
  };
  sendShopDeltaWithRevision('shop_transfer', payload);
}

export function dispatchShopTransferTicket(params: {
  fromShopId: string;
  toShopId: string;
  items: {
    productId: string;
    qty: number;
    unitRate?: number;
    variantId?: string;
    variantLabel?: string;
    selectedUnit?: string;
    factorToBase?: number;
  }[];
  reason?: string;
  dispatchedBy?: string;
  settlementStatus?: 'Paid' | 'Balance';
  settlementMode?: 'CASH' | 'UPI' | 'BANK';
  settlementNote?: string;
}): { ok: true; transfer: ShopTransferRecord; store: AdminStoreData } | { ok: false; error: string } {
  const store = loadAdminStore();
  if (params.fromShopId === params.toShopId) {
    return { ok: false, error: 'Source and destination shops must be different.' };
  }
  const fromShop = store.shops.find(s => s.id === params.fromShopId);
  const toShop = store.shops.find(s => s.id === params.toShopId);
  if (!fromShop || !toShop) {
    return { ok: false, error: 'Selected shop not found.' };
  }
  if (!params.items || params.items.length === 0) {
    return { ok: false, error: 'Add at least one product to the transfer ticket.' };
  }

  const lineItems: ShopTransferItem[] = [];
  const qtyByProduct: Record<string, number> = {};

  for (const row of params.items) {
    const prod = store.products.find(p => p.id === row.productId);
    const displayQty = Number(row.qty || 0);
    if (!prod || !Number.isFinite(displayQty) || displayQty <= 0) continue;

    const variant = row.variantId ? (prod.variants || []).find(v => v.id === row.variantId) : undefined;
    const sellingUnit = (row.selectedUnit || '').trim() || prod.unit;
    const variantDisplayLabel = variant ? (variant.label || variant.unit || '') : '';
    const isVariantUnit = Boolean(
      variant && sellingUnit.toLowerCase() === variantDisplayLabel.trim().toLowerCase()
    );
    const explicitVariantFactor =
      typeof row.factorToBase === 'number' && Number.isFinite(row.factorToBase) && row.factorToBase > 0
        ? row.factorToBase
        : isVariantUnit
          ? Math.max(1e-6, Number(variant?.factorToBase || 1))
          : undefined;

    const qCheck = validatePosSellingAndBaseQty(
      displayQty,
      sellingUnit,
      prod.unit,
      prod.boxSize || 1,
      explicitVariantFactor,
      store.baseUnits,
      prod.baseUnitId
    );
    if (!qCheck.ok || qCheck.baseQty === undefined) {
      return { ok: false, error: `${prod.name}: ${qCheck.error || 'Invalid transfer quantity.'}` };
    }

    const baseQty = qCheck.baseQty;
    const factorToBase = roundStock3(baseQty / Math.max(1e-6, displayQty));
    qtyByProduct[prod.id] = roundStock3((qtyByProduct[prod.id] || 0) + baseQty);
    const avail = roundStock3(prod.shopStocks?.[fromShop.id] ?? 0);
    if (toMilliUnits(qtyByProduct[prod.id]) > toMilliUnits(avail)) {
      return {
        ok: false,
        error: `Insufficient stock for ${prod.name} at ${fromShop.code} (Requested: ${qtyByProduct[prod.id]} ${prod.unit}, Available: ${avail} ${prod.unit}).`
      };
    }

    const defaultDisplayRate = variant
      ? (variant.branchRate || prod.branchRate * factorToBase || prod.purchasePrice * factorToBase || variant.rate || 0)
      : (prod.branchRate || prod.purchasePrice || prod.rate || 0) * factorToBase;
    const displayRate = Number(
      row.unitRate !== undefined && Number.isFinite(Number(row.unitRate))
        ? Math.max(0, Number(row.unitRate))
        : defaultDisplayRate
    );
    const lineValue = Number((displayQty * displayRate).toFixed(2));
    const normalizedBaseRate = baseQty > 0 ? roundRate6(lineValue / baseQty) : 0;

    lineItems.push({
      productId: prod.id,
      code: variant?.code || prod.code,
      productName: variant ? `${prod.name} — ${variant.label}` : prod.name,
      qty: baseQty,
      unitLabel: prod.unit,
      unitRate: normalizedBaseRate,
      lineValue,
      ...(variant?.id ? { variantId: variant.id, variantLabel: variantDisplayLabel || variant.unit } : {}),
      ...(row.selectedUnit ? {
        displayUnit: sellingUnit,
        displayQty,
        displayRate,
        factorToBase
      } : {})
    });
  }

  if (lineItems.length === 0) {
    return { ok: false, error: 'Enter valid quantities (> 0).' };
  }

  // Deduct ONLY from source shop on dispatch (stock is In-Transit until destination shop confirms receipt)
  const productUpdates: { productId: string; shopStocks: Record<string, number> }[] = [];
  const nextProducts = store.products.map(p => {
    const deduct = qtyByProduct[p.id];
    if (!deduct) return p;
    const prevSrc = p.shopStocks?.[fromShop.id] ?? 0;
    const nextShopStocks = {
      ...p.shopStocks,
      [fromShop.id]: subStock3(prevSrc, deduct)
    };
    productUpdates.push({ productId: p.id, shopStocks: nextShopStocks });
    return { ...p, shopStocks: nextShopStocks, currentStock: sumShopStocks(nextShopStocks) };
  });

  const totalQty = Number(lineItems.reduce((s, it) => s + it.qty, 0).toFixed(3));
  const totalValue = Number(lineItems.reduce((s, it) => s + it.lineValue, 0).toFixed(2));
  const isPaidNow = params.settlementStatus === 'Paid';
  const nowIso = new Date().toISOString();
  const newTransfer: ShopTransferRecord = {
    id: `tr-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    transferNo: `IST-${String((store.shopTransfers?.length || 0) + 1).padStart(3, '0')}`,
    date: todayStr(0),
    fromShopId: fromShop.id,
    fromShopName: fromShop.name,
    toShopId: toShop.id,
    toShopName: toShop.name,
    productId: lineItems[0].productId,
    productName: lineItems.length > 1 ? `${lineItems[0].productName} (+${lineItems.length - 1} more)` : lineItems[0].productName,
    qty: totalQty,
    unitLabel: lineItems.length > 1 ? 'Items' : lineItems[0].unitLabel,
    items: lineItems,
    status: 'Dispatched',
    reason: (params.reason || '').trim() || 'Shop-to-shop stock transfer',
    dispatchedBy: params.dispatchedBy || fromShop.cashierUsername,
    dispatchedAt: nowIso,
    totalValue,
    paidAmount: isPaidNow ? totalValue : 0,
    creditStatus: isPaidNow || totalValue <= 0 ? 'Settled' : 'Credit (Due)',
    ...(isPaidNow ? {
      settlementMode: params.settlementMode || 'BANK',
      settlementNote: (params.settlementNote || '').trim() || 'Settled at branch dispatch',
      settledAt: nowIso
    } : {})
  };

  const nextStore: AdminStoreData = {
    ...store,
    products: nextProducts,
    shopTransfers: [newTransfer, ...(store.shopTransfers || [])]
  };
  saveAdminStore(nextStore);
  syncShopTransferOp(newTransfer, productUpdates);
  return { ok: true, transfer: newTransfer, store: nextStore };
}

export function receiveShopTransferTicket(params: {
  transferId: string;
  receivedBy?: string;
  receivedQuantities?: Record<string, number>;
}): { ok: true; transfer: ShopTransferRecord; store: AdminStoreData } | { ok: false; error: string } {
  const store = loadAdminStore();
  const target = (store.shopTransfers || []).find(t => t.id === params.transferId);
  if (!target) {
    return { ok: false, error: 'Transfer ticket not found.' };
  }
  if (target.status === 'Received') {
    return { ok: false, error: `Ticket ${target.transferNo} has already been received.` };
  }

  const baseItems: ShopTransferItem[] =
    target.items && target.items.length > 0
      ? target.items
      : [
        {
          productId: target.productId,
          code: '',
          productName: target.productName,
          qty: target.qty,
          unitLabel: target.unitLabel,
          unitRate: 0,
          lineValue: target.totalValue || 0
        }
      ];

  const receiveDeltaByProd: Record<string, { toAdd: number; toReturnSrc: number }> = {};
  const receivedItems: ShopTransferItem[] = baseItems.map(it => {
    const requested = params.receivedQuantities?.[it.productId];
    const recQty = requested !== undefined ? Math.max(0, Math.min(it.qty, Number(requested))) : it.qty;
    const unreceived = Math.max(0, Number((it.qty - recQty).toFixed(3)));
    const prev = receiveDeltaByProd[it.productId] || { toAdd: 0, toReturnSrc: 0 };
    receiveDeltaByProd[it.productId] = {
      toAdd: prev.toAdd + recQty,
      toReturnSrc: prev.toReturnSrc + unreceived
    };
    return {
      ...it,
      receivedQty: recQty,
      lineValue: Number((recQty * (it.unitRate || 0)).toFixed(2))
    };
  });

  const productUpdates: { productId: string; shopStocks: Record<string, number> }[] = [];
  const nextProducts = store.products.map(p => {
    const delta = receiveDeltaByProd[p.id];
    if (!delta) return p;
    const prevDst = p.shopStocks?.[target.toShopId] ?? 0;
    const prevSrc = p.shopStocks?.[target.fromShopId] ?? 0;
    const nextShopStocks = {
      ...p.shopStocks,
      [target.toShopId]: addStock3(prevDst, delta.toAdd),
      ...(delta.toReturnSrc > 0
        ? { [target.fromShopId]: addStock3(prevSrc, delta.toReturnSrc) }
        : {})
    };
    productUpdates.push({ productId: p.id, shopStocks: nextShopStocks });
    return { ...p, shopStocks: nextShopStocks, currentStock: sumShopStocks(nextShopStocks) };
  });

  const totalReceivedValue = Number(receivedItems.reduce((s, it) => s + it.lineValue, 0).toFixed(2));
  const updatedTransfer: ShopTransferRecord = {
    ...target,
    items: receivedItems,
    status: 'Received',
    receivedBy: params.receivedBy || target.toShopName,
    receivedAt: new Date().toISOString(),
    totalValue: totalReceivedValue > 0 ? totalReceivedValue : target.totalValue,
    creditStatus:
      (target.paidAmount || 0) >= (totalReceivedValue || target.totalValue || 0)
        ? 'Settled'
        : (target.paidAmount || 0) > 0
          ? 'Part-Paid'
          : 'Credit (Due)'
  };

  const nextStore: AdminStoreData = {
    ...store,
    products: nextProducts,
    shopTransfers: (store.shopTransfers || []).map(t => (t.id === target.id ? updatedTransfer : t))
  };
  saveAdminStore(nextStore);
  syncShopTransferOp(updatedTransfer, productUpdates);
  return { ok: true, transfer: updatedTransfer, store: nextStore };
}

export function settleShopTransferCredit(params: {
  transferId: string;
  amount: number;
  mode: 'CASH' | 'UPI' | 'BANK';
  note?: string;
}): { ok: true; transfer: ShopTransferRecord; store: AdminStoreData } | { ok: false; error: string } {
  const store = loadAdminStore();
  const target = (store.shopTransfers || []).find(t => t.id === params.transferId);
  if (!target) return { ok: false, error: 'Transfer ticket not found.' };

  const totalVal = Number(target.totalValue || 0);
  const addAmt = Math.max(0, Number(params.amount || 0));
  if (addAmt <= 0) return { ok: false, error: 'Enter a valid settlement amount (> 0).' };

  const nextPaid = Math.min(totalVal > 0 ? totalVal : (target.paidAmount || 0) + addAmt, Number(((target.paidAmount || 0) + addAmt).toFixed(2)));
  const nextCreditStatus: ShopTransferRecord['creditStatus'] =
    totalVal > 0 && nextPaid >= totalVal ? 'Settled' : 'Part-Paid';

  const updatedTransfer: ShopTransferRecord = {
    ...target,
    paidAmount: nextPaid,
    creditStatus: nextCreditStatus,
    settlementMode: params.mode,
    settlementNote: params.note?.trim() || target.settlementNote || 'Inter-shop settlement recorded',
    settledAt: new Date().toISOString()
  };

  const nextStore: AdminStoreData = {
    ...store,
    shopTransfers: (store.shopTransfers || []).map(t => (t.id === target.id ? updatedTransfer : t))
  };
  saveAdminStore(nextStore);
  syncShopTransferOp(updatedTransfer, []);
  return { ok: true, transfer: updatedTransfer, store: nextStore };
}

/* Two-way Sync Helpers: Let Classic Shop POS read Admin-created Products, Variants, Rates, Stock & Customers */
export function getSharedProductsForPos(shopId?: string): Product[] {
  const store = loadAdminStore();
  const activeShopId = shopId || store.shops[0]?.id || 'shop-1';
  const seedMap = new Map(SEED_PRODUCTS.map(p => [p.id, p]));
  const result: Product[] = [];

  for (const p of store.products) {
    const seed = seedMap.get(p.id);
    const shopQty = roundStock3(p.shopStocks?.[activeShopId] ?? 0);
    const activeVariants = (p.variants || []).filter(v => !v.archived);
    const mappedVariants = activeVariants.map(v => {
      const shopRateVal = resolveShopSubMasterRate(p, activeShopId, v.id);
      return {
        id: v.id,
        code: v.code,
        label: v.label,
        tamilLabel: v.tamilLabel,
        barcode: v.barcode,
        unit: v.unit,
        factorToBase: v.factorToBase,
        stockMode: 'master' as const,
        mrp: v.mrp,
        rate: shopRateVal,
        hqBaseRate: v.rate,
        wholesaleRate: v.wholesaleRate,
        branchRate: v.branchRate,
        taxSlabId: v.taxSlabId || p.taxSlabId || '',
        currentStock: Math.max(0, roundStock3(shopQty / Math.max(1e-6, v.factorToBase)))
      };
    });

    const minPositiveSubRate = (v: ProductVariant): number => {
      const candidates = [v.rate, v.branchRate, v.wholesaleRate].filter(
        (n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
      );
      return candidates.length > 0 ? Math.min(...candidates) : (v.rate || 0);
    };

    // Only expose the raw Parent Master in POS when it has NO configured Sub-Masters (legacy single-SKU fallback).
    // If Sub-Masters exist and all are archived, keep the discontinued product hidden instead of exposing the Parent Master.
    const hasConfiguredSubMasters = (p.variants || []).length > 0;
    if (!hasConfiguredSubMasters) {
      const masterShopRate = resolveShopSubMasterRate(p, activeShopId, '__base__');
      const masterMinCandidates = [p.rate, p.branchRate, p.wholesaleRate].filter(
        (n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
      );
      const masterFloor = masterMinCandidates.length > 0 ? Math.min(...masterMinCandidates) : p.rate;
      result.push({
        id: p.id,
        code: p.code,
        name: p.name,
        tamilName: p.tamilName || p.name,
        mrp: p.mrp,
        rate: masterShopRate,
        hqBaseRate: masterFloor,
        wholesaleRate: p.wholesaleRate,
        branchRate: p.branchRate,
        unit: p.unit,
        baseUnitId: p.baseUnitId,
        boxSize: p.boxSize || 1,
        packContentQty: p.packContentQty,
        packContentUnit: p.packContentUnit,
        packContentUnitId: p.packContentUnitId,
        uomConfigStatus: p.uomConfigStatus,
        isDecimal: p.isDecimal ?? (seed ? seed.isDecimal : ['weight', 'volume'].includes(resolveUomDefinition(p.unit, store.baseUnits, p.baseUnitId, p.unit).semanticType)),
        isRateAlter: Boolean(p.isRateAlter),
        isWeighingMachine: p.isWeighingMachine ?? (seed ? seed.isWeighingMachine : resolveUomDefinition(p.unit, store.baseUnits, p.baseUnitId, p.unit).semanticType === 'weight'),
        supplier: p.supplier,
        extraBarcodes: p.extraBarcodes,
        taxSlabId: p.taxSlabId || (seed ? seed.taxSlabId : ''),
        hsnCode: p.hsnCode || '',
        barcode: p.barcode || `89010000${p.code}`,
        currentStock: shopQty,
        baseProductId: p.id,
        masterUnit: p.unit,
        masterStock: shopQty,
        factorToBase: 1,
        stockMode: 'master',
        variants: mappedVariants
      });
    }

    // Emit each active Sub-Master across every Shop POS with unique code, barcode, custom name, and shop rate
    for (let idx = 0; idx < activeVariants.length; idx++) {
      const v = activeVariants[idx];
      const vStock = Math.max(0, roundStock3(shopQty / Math.max(1e-6, v.factorToBase)));
      const subShopRate = resolveShopSubMasterRate(p, activeShopId, v.id);
      const displayName = v.label.toLowerCase().includes(p.name.toLowerCase())
        ? v.label
        : `${p.name} - ${v.label}`;

      result.push({
        id: `${p.id}__${v.id}`,
        code: v.code || `${p.code}-S${idx + 1}`,
        name: displayName,
        tamilName: v.tamilLabel
          ? `${p.tamilName || p.name} (${v.tamilLabel})`
          : (p.tamilName || displayName),
        mrp: v.mrp || roundRate6(p.mrp * v.factorToBase),
        rate: subShopRate,
        hqBaseRate: minPositiveSubRate(v),
        wholesaleRate: v.wholesaleRate ?? v.rate,
        branchRate: v.branchRate ?? v.rate,
        unit: v.unit || p.unit,
        baseUnitId: (v.unit || p.unit).trim().toLowerCase() === p.unit.trim().toLowerCase() ? p.baseUnitId : undefined,
        boxSize: p.boxSize || 1,
        packContentQty: p.packContentQty,
        packContentUnit: p.packContentUnit,
        packContentUnitId: p.packContentUnitId,
        uomConfigStatus: p.uomConfigStatus,
        isDecimal: ['weight', 'volume'].includes(resolveUomDefinition(v.unit || p.unit, store.baseUnits, p.baseUnitId, p.unit).semanticType),
        isWeighingMachine: resolveUomDefinition(v.unit || p.unit, store.baseUnits, p.baseUnitId, p.unit).semanticType === 'weight',
        taxSlabId: v.taxSlabId || p.taxSlabId || '',
        hsnCode: p.hsnCode || '',
        barcode: v.barcode || `${p.barcode || p.code}-S${idx + 1}`,
        currentStock: vStock,
        baseProductId: p.id,
        masterUnit: p.unit,
        masterStock: shopQty,
        variantId: v.id,
        variantLabel: v.label,
        factorToBase: v.factorToBase || 1,
        stockMode: 'master',
        variants: mappedVariants
      });
    }
  }

  return result;
}

export interface SoldPriceAnalyticsRow {
  shopId: string;
  shopCode: string;
  shopName: string;
  productId: string;
  productName: string;
  subMasterId: string;
  subMasterName: string;
  subMasterCode: string;
  hqPrice: number;
  shopPrice: number;
  qtySold: number;
  totalRevenue: number;
  avgSoldPrice: number;
  minSoldPrice: number;
  maxSoldPrice: number;
  soldAboveHq: boolean;
}

export function computeSoldPriceAnalytics(store: AdminStoreData): SoldPriceAnalyticsRow[] {
  const shopMap = new Map(store.shops.map(s => [s.id, s]));
  const prodMap = new Map(store.products.map(p => [p.id, p]));
  const buckets = new Map<
    string,
    {
      shopId: string;
      shopCode: string;
      shopName: string;
      productId: string;
      productName: string;
      subMasterId: string;
      subMasterName: string;
      subMasterCode: string;
      hqPrice: number;
      shopPrice: number;
      qtySoldMilli: number;
      revenue: number;
      minSold: number;
      maxSold: number;
    }
  >();

  for (const bill of store.bills || []) {
    if (bill.status === 'Cancelled') continue;
    const shop = shopMap.get(bill.shopId);
    const shopCode = shop?.code || bill.shopId;
    const shopName = shop?.name || bill.shopName || shopCode;

    for (const item of bill.items || []) {
      const prod = prodMap.get(item.productId);
      const subId = item.variantId || '__base__';
      const subObj = prod?.variants?.find(v => v.id === subId);
      const hqPrice = prod
        ? getHqBaseRateForSubMaster(prod, subId)
        : Number((item.hqBaseRate ?? item.rate).toFixed(2));
      const shopPrice = prod ? resolveShopSubMasterRate(prod, bill.shopId, subId) : item.rate;
      const key = `${bill.shopId}::${item.productId}::${subId}`;
      const existing = buckets.get(key);
      const qtyMilli = Math.max(0, toMilliUnits(item.qty || 0));
      if (!existing) {
        buckets.set(key, {
          shopId: bill.shopId,
          shopCode,
          shopName,
          productId: item.productId,
          productName: prod?.name || item.name,
          subMasterId: subId,
          subMasterName: subObj?.label || (subId === '__base__' ? `Base (${prod?.unit || item.unit || 'Unit'})` : item.variantLabel || item.name),
          subMasterCode: subObj?.code || item.code,
          hqPrice,
          shopPrice,
          qtySoldMilli: qtyMilli,
          revenue: Number(item.total || item.qty * item.rate || 0),
          minSold: Number(item.rate || 0),
          maxSold: Number(item.rate || 0)
        });
      } else {
        existing.qtySoldMilli += qtyMilli;
        existing.revenue += Number(item.total || item.qty * item.rate || 0);
        existing.minSold = Math.min(existing.minSold, Number(item.rate || 0));
        existing.maxSold = Math.max(existing.maxSold, Number(item.rate || 0));
      }
    }
  }

  return Array.from(buckets.values())
    .map(b => {
      const qtySold = fromMilliUnits(b.qtySoldMilli);
      const avgSoldPrice = qtySold > 0 ? Number((b.revenue / qtySold).toFixed(2)) : b.minSold;
      return {
        shopId: b.shopId,
        shopCode: b.shopCode,
        shopName: b.shopName,
        productId: b.productId,
        productName: b.productName,
        subMasterId: b.subMasterId,
        subMasterName: b.subMasterName,
        subMasterCode: b.subMasterCode,
        hqPrice: b.hqPrice,
        shopPrice: b.shopPrice,
        qtySold,
        totalRevenue: Number(b.revenue.toFixed(2)),
        avgSoldPrice,
        minSoldPrice: Number(b.minSold.toFixed(2)),
        maxSoldPrice: Number(b.maxSold.toFixed(2)),
        soldAboveHq: b.maxSold > b.hqPrice || avgSoldPrice > b.hqPrice
      };
    })
    .sort((a, b) => b.totalRevenue - a.totalRevenue);
}

export function getNextInvoiceSeqForShop(shopId?: string): number {
  const store = loadAdminStore();
  const activeShopId = shopId || store.shops[0]?.id || 'shop-1';
  let maxSeq = 17;
  for (const b of store.bills) {
    if (b.shopId !== activeShopId) continue;
    const match = (b.billNo || '').match(/(?:^|-)SI(\d+)$/i);
    if (match) {
      const n = parseInt(match[1], 10);
      if (!Number.isNaN(n) && n > maxSeq) maxSeq = n;
    }
  }
  return Math.max(18, maxSeq + 1);
}

export function getSharedInvoicesForPos(shopId?: string): Invoice[] {
  const store = loadAdminStore();
  const activeShopId = shopId || store.shops[0]?.id || 'shop-1';
  const prodMap = new Map(store.products.map(p => [p.id, p]));
  const custMap = new Map(store.customers.map(c => [c.code.toUpperCase(), c]));

  return store.bills
    .filter(b => b.shopId === activeShopId && b.status !== 'Cancelled')
    .slice(0, 50)
    .map(b => {
      const cust = custMap.get((b.customerCode || '').toUpperCase());
      const items = (b.items || []).map((it, idx) => {
        const prod = prodMap.get(it.productId);
        const factor =
          it.factorToBase && it.factorToBase > 0
            ? it.factorToBase
            : it.baseQtyDeducted && it.qty > 0
              ? Number((it.baseQtyDeducted / it.qty).toFixed(6))
              : 1;
        const hasComponentBreakdown =
          typeof it.cgstAmount === 'number' ||
          typeof it.sgstAmount === 'number' ||
          typeof it.cessAmount === 'number';
        const taxP = b.isGstBill === false
          ? 0
          : typeof it.taxPercent === 'number'
            ? it.taxPercent
            : (typeof it.cgstRate === 'number' || typeof it.sgstRate === 'number' ? Number(it.cgstRate || 0) + Number(it.sgstRate || 0) : 0);
        const cessP = b.isGstBill === false
          ? 0
          : (typeof it.cessPercent === 'number' ? it.cessPercent : (it.cessRate ?? 0));
        const recordedCessAmt = typeof it.cessAmount === 'number' ? Number(it.cessAmount) : 0;
        const taxAmt = hasComponentBreakdown
          ? Number(((it.cgstAmount || 0) + (it.sgstAmount || 0) + recordedCessAmt).toFixed(2))
          : taxP > 0
            ? Number((it.total - it.total / (1 + taxP / 100)).toFixed(2))
            : 0;
        const activeVariant = it.variantId ? prod?.variants?.find(v => v.id === it.variantId) : undefined;
        const trueFloor = it.hqBaseRate ?? activeVariant?.rate ?? prod?.rate ?? it.rate;
        const lineMrp = activeVariant?.mrp ?? prod?.mrp ?? it.rate;
        const lineUnit = it.unit || prod?.unit || 'Nos';
        const lineBaseUnitId = prod && lineUnit.trim().toLowerCase() === prod.unit.trim().toLowerCase() ? prod.baseUnitId : undefined;
        return {
          serialNo: idx + 1,
          product: {
            id: it.variantId ? `${it.productId}__${it.variantId}` : (it.productId || prod?.id || `prod-${idx}`),
            code: it.code,
            name: it.name,
            tamilName: '',
            hsnCode: it.hsnCode || prod?.hsnCode || '',
            mrp: lineMrp,
            rate: activeVariant?.rate ?? prod?.rate ?? it.rate,
            hqBaseRate: trueFloor,
            wholesaleRate: activeVariant?.wholesaleRate ?? prod?.wholesaleRate,
            branchRate: activeVariant?.branchRate ?? prod?.branchRate,
            unit: lineUnit,
            baseUnitId: lineBaseUnitId,
            boxSize: prod?.boxSize || 1,
            baseProductId: prod?.id || it.productId,
            variantId: it.variantId,
            variantLabel: it.variantLabel,
            factorToBase: factor,
            stockMode: it.stockMode || 'master',
            isDecimal: !isDiscreteSellingUnit(lineUnit, store.baseUnits, lineBaseUnitId, prod?.unit),
            isWeighingMachine: prod ? getUomFamily(prod.unit, store.baseUnits, prod.baseUnitId) === 'weight' : false,
            taxSlabId: it.taxSlabId || '',
            barcode: activeVariant?.barcode || prod?.barcode || '',
            currentStock: prod?.shopStocks?.[activeShopId] ?? prod?.currentStock ?? 0
          },
          quantity: it.qty,
          unit: lineUnit,
          factorToBase: factor,
          baseQtyDeducted: it.baseQtyDeducted ?? Number((it.qty * factor).toFixed(4)),
          rate: it.rate,
          hqBaseRate: trueFloor,
          lineValue: it.total,
          mrp: lineMrp,
          taxSlabId: it.taxSlabId,
          taxPercent: taxP,
          ...(typeof it.cgstRate === 'number' ? { cgstRate: it.cgstRate } : {}),
          ...(typeof it.sgstRate === 'number' ? { sgstRate: it.sgstRate } : {}),
          ...(typeof it.cessRate === 'number' ? { cessRate: it.cessRate } : {}),
          ...(typeof it.taxRate === 'number' ? { taxRate: it.taxRate } : {}),
          ...(it.taxClassification ? { taxClassification: it.taxClassification } : {}),
          taxAmount: taxAmt,
          ...(typeof it.cgstAmount === 'number' ? { cgstAmount: it.cgstAmount } : b.isGstBill === false ? { cgstAmount: 0 } : {}),
          ...(typeof it.sgstAmount === 'number' ? { sgstAmount: it.sgstAmount } : b.isGstBill === false ? { sgstAmount: 0 } : {}),
          cessPercent: cessP,
          cessAmount: recordedCessAmt,
          additionalCess: 0,
          ...(it.promoNote ? { promoNote: it.promoNote } : {})
        };
      });

      const computedTaxSum = items.reduce((s, i) => s + i.taxAmount, 0);
      const computedCessSum = items.reduce((s, i) => s + (i.cessAmount || 0), 0);
      return {
        id: b.id,
        invoiceNo: b.billNo,
        date: b.date,
        time: b.time,
        customer: cust
          ? {
            code: cust.code,
            name: cust.name,
            tamilName: cust.tamilName,
            phone1: cust.phone1,
            phone2: cust.phone2,
            balance: cust.balance,
            previousPurchase: cust.previousPurchase,
            points: cust.points
          }
          : {
            code: b.customerCode || 'F1',
            name: b.customerName || 'CASH',
            phone1: b.customerPhone || '',
            balance: 0,
            points: 0
          },
        rateType: b.saleType === 'Wholesale' ? '3 WRate' : '1 RRate',
        items,
        itemsCount: b.itemsCount || items.length,
        grossAmount: b.grossAmount,
        pointsRedeemed: b.pointsRedeemed || 0,
        taxAmount: b.isGstBill === false ? 0 : (b.taxAmount ?? Number(computedTaxSum.toFixed(2))),
        cessAmount: b.isGstBill === false ? 0 : (b.cessAmount ?? Number(computedCessSum.toFixed(2))),
        additionalCess: 0,
        discountAmount: b.discountAmount,
        deliveryCharge: b.deliveryCharge || 0,
        miscAmount: b.miscAmount || 0,
        ...(b.cardSurchargePercent ? { cardSurchargePercent: b.cardSurchargePercent } : {}),
        ...(b.cardSurchargeAmount ? { cardSurchargeAmount: b.cardSurchargeAmount } : {}),
        isGstBill: b.isGstBill !== false,
        roundOff: b.roundOff ?? 0,
        netAmount: b.netAmount,
        payment: {
          mode:
            b.paymentMode === 'UPI'
              ? 'UPI'
              : b.paymentMode === 'SPLIT'
                ? 'SPLIT'
                : b.paymentMode === 'CARD'
                  ? 'CARD'
                  : b.paymentMode === 'CREDIT'
                    ? 'CREDIT'
                    : 'CASH',
          amount: b.netAmount,
          paidAmount: b.paidAmount,
          changeAmount: 0,
          upiSlot: b.upiSlot,
          upiLabel: b.upiLabel,
          ...(b.cardSurchargePercent ? { cardSurchargePercent: b.cardSurchargePercent } : {}),
          ...(b.cardSurchargeAmount ? { cardSurchargeAmount: b.cardSurchargeAmount } : {}),
          split: b.paymentBreakdown
        },
        isEstimate: false,
        createdAt: `${b.date}T00:00:00Z`,
        isEdited: b.isEdited,
        editCount: b.editCount,
        lastEditedAt: b.lastEditedAt,
        lastEditedBy: b.lastEditedBy,
        editHistory: b.editHistory
      };
    });
}

export function recordPosSalesReturnToStore(params: {
  returnNo: string;
  originalBillNo?: string;
  customerCode?: string;
  customerName: string;
  amount: number;
  reason?: string;
  shopId?: string;
  items?: {
    code: string;
    name: string;
    qty: number;
    unit?: string;
    factorToBase?: number;
    productId?: string;
    baseQtyOverride?: number;
    isHistoricalReversal?: boolean;
  }[];
}): void {
  const store = loadAdminStore();
  if ((store.salesReturns || []).some(sr => sr.returnNo.toUpperCase() === params.returnNo.trim().toUpperCase())) {
    return; // Idempotent guard against duplicate save on re-save/double-click
  }
  const activeShop = (params.shopId ? store.shops.find(s => s.id === params.shopId) : undefined) || store.shops[0];
  const targetShopId = activeShop?.id || params.shopId || 'shop-1';

  // Restock returned items cleanly back to the active shop (supporting both Master, Sub-Master, and Way-B UOM factors)
  let nextProducts = store.products;
  const resolvedItemsPayload: {
    productId: string;
    code: string;
    qty?: number;
    unit?: string;
    baseQty: number;
    isHistoricalReversal?: boolean;
  }[] = [];
  for (const it of params.items || []) {
    const cleanCode = it.code.trim().toUpperCase();
    let matchedProd: AdminProduct | undefined = it.productId
      ? nextProducts.find(p => p.id === it.productId)
      : undefined;
    let factor = it.factorToBase && it.factorToBase > 0 ? it.factorToBase : 1;
    if (!matchedProd) {
      for (const p of nextProducts) {
        if (p.code.toUpperCase() === cleanCode) {
          matchedProd = p;
          break;
        }
        const v = p.variants?.find(vr => !vr.archived && vr.code?.toUpperCase() === cleanCode);
        if (v) {
          matchedProd = p;
          factor = it.factorToBase && it.factorToBase > 0 ? it.factorToBase : (v.factorToBase || 1);
          break;
        }
      }
    }
    const baseAdd =
      it.baseQtyOverride && it.baseQtyOverride > 0
        ? roundStock3(it.baseQtyOverride)
        : roundStock3((Number(it.qty) || 0) * factor);
    if (!matchedProd || baseAdd <= 0) continue;
    resolvedItemsPayload.push({
      productId: matchedProd.id,
      code: it.code,
      qty: it.qty,
      unit: it.unit || matchedProd.unit,
      baseQty: baseAdd,
      isHistoricalReversal: it.isHistoricalReversal
    });
    nextProducts = nextProducts.map(p => {
      if (p.id !== matchedProd!.id) return p;
      const nextShops = {
        ...p.shopStocks,
        [targetShopId]: addStock3(p.shopStocks[targetShopId] ?? 0, baseAdd)
      };
      return { ...p, shopStocks: nextShops, currentStock: sumShopStocks(nextShops) };
    });
  }

  let nextCustomers = store.customers;
  const cleanCust = (params.customerCode || '').trim().toUpperCase();
  if (cleanCust && cleanCust !== 'F1' && params.amount > 0) {
    nextCustomers = store.customers.map(c =>
      c.code.toUpperCase() === cleanCust
        ? { ...c, balance: Math.max(0, Number((c.balance - params.amount).toFixed(2))) }
        : c
    );
  }

  const rec: SalesReturnRecord = {
    id: `sr-${Date.now()}`,
    returnNo: params.returnNo,
    originalBillNo: params.originalBillNo || 'POS-RETURN',
    date: todayStr(0),
    shopId: targetShopId,
    shopName: activeShop?.name || 'Barakah Main Store',
    customerName: params.customerName || 'CASH',
    amount: Number(params.amount || 0),
    reason: params.reason || 'POS Sales Return'
  };
  const nextStore = {
    ...store,
    products: nextProducts,
    customers: nextCustomers,
    salesReturns: [rec, ...(store.salesReturns || [])]
  };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  const returnEventPayload = {
    ...rec,
    customerCode: params.customerCode,
    restockItems: resolvedItemsPayload
  } as unknown as Record<string, unknown>;
  if (getApiToken()) {
    sendPosEventWithRevision('sales_return', returnEventPayload);
  }
}

export function recordPosExpenseToStore(params: {
  title: string;
  category: string;
  amount: number;
  shopId?: string;
}): void {
  const store = loadAdminStore();
  const activeShop = (params.shopId ? store.shops.find(s => s.id === params.shopId) : undefined) || store.shops[0];
  const rec: AdminExpense = {
    id: `exp-${Date.now()}`,
    date: todayStr(0),
    title: params.title,
    category: params.category || 'POS',
    shopId: activeShop?.id || params.shopId || 'shop-1',
    amount: Number(params.amount || 0),
    status: 'Recognized',
    sourceModule: 'POS'
  };
  saveAdminStore({ ...store, expenses: [rec, ...store.expenses] });
  if (getApiToken()) {
    sendPosEventWithRevision('expense', rec as unknown as Record<string, unknown>);
  }
}

export function recordPosDenominationToStore(params: {
  cashier: string;
  shopId?: string;
  notesTotal: number;
  paidIn: number;
  paidOut: number;
  closingNet: number;
  note?: string;
}): void {
  const store = loadAdminStore();
  const rec: CashDenominationLog = {
    id: `denom-${Date.now()}`,
    date: todayStr(0),
    shopId: params.shopId,
    cashier: params.cashier || 'SHOP1',
    notesTotal: Number(params.notesTotal || 0),
    paidIn: Number(params.paidIn || 0),
    paidOut: Number(params.paidOut || 0),
    closingNet: Number(params.closingNet || 0),
    note: params.note || 'POS Till Denomination'
  };
  saveAdminStore({ ...store, denominationLogs: [rec, ...(store.denominationLogs || [])] });
  if (getApiToken()) {
    sendPosEventWithRevision('denomination', rec as unknown as Record<string, unknown>);
  }
}

export function recordPosReceiptToStore(params: {
  customerCode: string;
  amount: number;
  method: 'CASH' | 'UPI' | 'CARD';
  note?: string;
  shopId?: string;
  receivedBy?: string;
}): { ok: true } | { ok: false; error: string } {
  const store = loadAdminStore();
  const cleanCode = params.customerCode.trim().toUpperCase();
  if (!cleanCode || cleanCode === 'F1') {
    return { ok: false, error: 'Select a valid credit customer before recording a receipt.' };
  }
  const hasCust = store.customers.some(c => c.code.toUpperCase() === cleanCode);
  let seededStore = store;
  if (!hasCust) {
    const fallbackSeed = SEED_CUSTOMERS.find(c => c.code.toUpperCase() === cleanCode);
    if (fallbackSeed) {
      seededStore = {
        ...store,
        customers: [
          { ...fallbackSeed, totalOrders: 0, totalSpent: 0, creditLimit: 10000 },
          ...store.customers
        ]
      };
    }
  }
  const targetCust = seededStore.customers.find(c => c.code.toUpperCase() === cleanCode);
  if (!targetCust) {
    return { ok: false, error: `Customer '${cleanCode}' not found.` };
  }
  const check = validateExactSettlementAmount(params.amount, targetCust.balance);
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  const paymentId = `cpay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const updated = collectCustomerUdharPayment(seededStore, {
    customerCode: cleanCode,
    amount: fromPaise(check.amountPaise),
    method: params.method,
    note: params.note || 'POS Receipt Entry',
    shopId: params.shopId,
    receivedBy: params.receivedBy,
    paymentId
  });
  saveAdminStore(updated);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: updated }));
  const savedPayment = (updated.customerPayments || []).find(p => p.id === paymentId);
  const receiptPayload = {
    id: paymentId,
    date: todayStr(0),
    time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
    customerCode: cleanCode,
    billNo: savedPayment?.billNo || 'POS Receipt',
    shopId: params.shopId,
    amount: fromPaise(check.amountPaise),
    method: params.method,
    receiptPhase: 'RECOVERY',
    note: params.note || 'POS Receipt Entry'
  };
  if (getApiToken()) {
    sendPosEventWithRevision('customer_receipt', receiptPayload, () => {
      const current = loadAdminStore();
      const hadRejected = (current.customerPayments || []).some(p => p.id === paymentId);
      if (!hadRejected) return;
      const rolledBack = {
        ...store,
        customers: store.customers,
        bills: store.bills,
        customerPayments: (current.customerPayments || []).filter(p => p.id !== paymentId)
      };
      saveAdminStore(rolledBack);
      window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: rolledBack }));
    });
  }
  return { ok: true };
}

export function recordPosStockAdjustToStore(params: {
  productId: string;
  newStock: number;
  newRate: number;
  shopId?: string;
}): void {
  const store = loadAdminStore();
  const activeShopId = params.shopId || store.shops[0]?.id || 'shop-1';
  const resolvedProductId = params.productId.includes('__')
    ? params.productId.split('__')[0]
    : params.productId;
  let updatedShopStocks: Record<string, number> = {};
  let updatedTotalStock = params.newStock;
  const nextProducts = store.products.map(p => {
    if (p.id !== resolvedProductId) return p;
    updatedShopStocks = { ...p.shopStocks, [activeShopId]: roundStock3(params.newStock) };
    updatedTotalStock = sumShopStocks(updatedShopStocks);
    return {
      ...p,
      currentStock: updatedTotalStock,
      rate: Math.max(p.rate, params.newRate),
      shopStocks: updatedShopStocks
    };
  });
  saveAdminStore({ ...store, products: nextProducts });
  const payload = {
    productId: resolvedProductId,
    currentStock: updatedTotalStock,
    rate: params.newRate,
    shopStocks: updatedShopStocks
  };
  if (getApiToken()) {
    sendShopDeltaWithRevision('stock_adjust', payload);
  }
}

export function recordPosPurchaseToStore(params: {
  refNo: string;
  invoiceNo?: string;
  supplierCode?: string;
  supplierName: string;
  totalAmount: number;
  paidAmount: number;
  isReturn?: boolean;
  shopId?: string;
  items?: {
    code: string;
    name: string;
    qty: number;
    free?: number;
    prate: number;
    nvalue?: number;
  }[];
}): void {
  const store = loadAdminStore();
  const activeShop = (params.shopId ? store.shops.find(s => s.id === params.shopId) : undefined) || store.shops[0];
  const targetLoc = params.shopId || 'Central';
  const cleanVCode = (params.supplierCode || '').trim().toUpperCase();
  const matchedVendor = store.vendors.find(
    v => (cleanVCode && v.code.toUpperCase() === cleanVCode) || v.name.toLowerCase() === params.supplierName.trim().toLowerCase()
  );

  if (params.isReturn) {
    recordPosPurchaseReturnToStore({
      returnNo: params.refNo,
      originalInvoiceNo: params.invoiceNo || '',
      vendorId: matchedVendor?.id || cleanVCode || 'ven-pos',
      vendorCode: matchedVendor?.code || cleanVCode,
      vendorName: matchedVendor?.name || params.supplierName,
      amount: Number(params.totalAmount || 0),
      shopId: params.shopId,
      items: params.items || []
    });
    return;
  }

  const invKey = (params.invoiceNo || params.refNo).trim().toUpperCase();
  if (store.purchases.some(p => p.invoiceNo.toUpperCase() === invKey)) {
    return;
  }

  let nextProducts = [...store.products];
  const newPurchases: AdminPurchaseEntry[] = [...store.purchases];
  const deltaOpsToSend: { product: AdminProduct; purchase: AdminPurchaseEntry }[] = [];

  const vendorId = matchedVendor?.id || (cleanVCode ? `ven-${cleanVCode.toLowerCase()}` : 'ven-pos');
  const vendorName = matchedVendor?.name || params.supplierName || 'CASH PURCHASE';
  const lines = params.items && params.items.length > 0 ? params.items : [];
  const totalLinesVal = lines.reduce((s, it) => s + (it.nvalue ?? it.prate * it.qty), 0) || Number(params.totalAmount || 0);

  for (let i = 0; i < lines.length; i++) {
    const it = lines[i];
    const cleanItemCode = it.code.trim().toUpperCase();
    let prod: AdminProduct | undefined;
    let factor = 1;
    for (const p of nextProducts) {
      if (p.code.toUpperCase() === cleanItemCode) {
        prod = p;
        break;
      }
      const v = p.variants?.find(vr => !vr.archived && vr.code?.toUpperCase() === cleanItemCode);
      if (v) {
        prod = p;
        factor = v.factorToBase || 1;
        break;
      }
    }
    if (!prod) continue;
    const addedQty = roundStock3(((Number(it.qty) || 0) + (Number(it.free) || 0)) * factor);
    if (addedQty <= 0) continue;

    const updatedProd: AdminProduct = { ...prod };
    if (params.shopId && params.shopId.toLowerCase() !== 'central') {
      updatedProd.shopStocks = {
        ...updatedProd.shopStocks,
        [params.shopId]: addStock3(updatedProd.shopStocks[params.shopId] ?? 0, addedQty)
      };
      updatedProd.currentStock = sumShopStocks(updatedProd.shopStocks);
    } else {
      updatedProd.centralStock = addStock3(updatedProd.centralStock || 0, addedQty);
    }
    if (it.prate > 0) updatedProd.purchasePrice = it.prate;
    nextProducts = nextProducts.map(p => (p.id === prod.id ? updatedProd : p));

    const lineTotal = Number(it.nvalue ?? it.prate * it.qty);
    const apportionedPaid = totalLinesVal > 0 ? roundStock3((Number(params.paidAmount || 0) * lineTotal) / totalLinesVal) : 0;
    const purEntry: AdminPurchaseEntry = {
      id: `pur-${Date.now()}-${i}`,
      invoiceNo: params.invoiceNo || params.refNo,
      date: todayStr(0),
      vendorId,
      vendorName,
      productId: prod.id,
      productName: prod.name,
      packType: 'Loose',
      packCount: addedQty,
      unitsPerPack: 1,
      totalUnitsAdded: addedQty,
      costPerUnit: it.prate || prod.purchasePrice,
      totalAmount: lineTotal,
      paidAmount: apportionedPaid,
      targetLocation: targetLoc
    };
    newPurchases.unshift(purEntry);
    deltaOpsToSend.push({ product: updatedProd, purchase: purEntry });
  }

  let updatedVendor: AdminVendor | undefined = matchedVendor;
  let nextVendors = store.vendors;
  if (matchedVendor) {
    const dueDelta = Math.max(0, Number(params.totalAmount || 0) - Number(params.paidAmount || 0));
    updatedVendor = {
      ...matchedVendor,
      totalPurchased: Number((matchedVendor.totalPurchased + Number(params.totalAmount || 0)).toFixed(2)),
      totalPaid: Number((matchedVendor.totalPaid + Number(params.paidAmount || 0)).toFixed(2)),
      balanceDue: Number((matchedVendor.balanceDue + dueDelta).toFixed(2))
    };
    nextVendors = store.vendors.map(v => (v.id === matchedVendor.id ? updatedVendor! : v));
  }

  let nextExpenses = store.expenses;
  if (deltaOpsToSend.length === 0 && Number(params.paidAmount || params.totalAmount || 0) > 0) {
    const rec: AdminExpense = {
      id: `pos-pur-${Date.now()}`,
      date: todayStr(0),
      title: `POS Purchase ${params.refNo}: ${vendorName}`,
      category: 'Purchase',
      shopId: activeShop?.id || params.shopId || 'shop-1',
      amount: Number(params.paidAmount || params.totalAmount || 0)
    };
    nextExpenses = [rec, ...store.expenses];
    if (getApiToken()) {
      sendPosEventWithRevision('expense', rec as unknown as Record<string, unknown>);
    }
  }

  const nextStore = {
    ...store,
    products: nextProducts,
    vendors: nextVendors,
    purchases: newPurchases,
    expenses: nextExpenses
  };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));

  if (getApiToken() && updatedVendor && deltaOpsToSend.length > 0) {
    for (const op of deltaOpsToSend) {
      const payload = { product: op.product, vendor: updatedVendor, purchase: op.purchase };
      sendShopDeltaWithRevision('purchase_inward', payload);
    }
  }
}

export function recordPosPurchaseReturnToStore(params: {
  returnNo: string;
  originalInvoiceNo?: string;
  vendorId?: string;
  vendorCode?: string;
  vendorName: string;
  amount: number;
  reason?: string;
  shopId?: string;
  items: { code: string; name: string; qty: number; free?: number }[];
}): void {
  const store = loadAdminStore();
  if ((store.purchaseReturns || []).some(pr => pr.returnNo.toUpperCase() === params.returnNo.trim().toUpperCase())) {
    return;
  }
  const cleanVCode = (params.vendorCode || '').trim().toUpperCase();
  const matchedVendor = store.vendors.find(
    v =>
      (params.vendorId && v.id === params.vendorId) ||
      (cleanVCode && v.code.toUpperCase() === cleanVCode) ||
      v.name.toLowerCase() === params.vendorName.trim().toLowerCase()
  );
  let nextProducts = [...store.products];
  const resolvedItems: { productId: string; qty: number }[] = [];
  let totalQty = 0;

  for (const it of params.items || []) {
    const cleanItemCode = it.code.trim().toUpperCase();
    let prod: AdminProduct | undefined;
    let factor = 1;
    for (const p of nextProducts) {
      if (p.code.toUpperCase() === cleanItemCode) {
        prod = p;
        break;
      }
      const v = p.variants?.find(vr => !vr.archived && vr.code?.toUpperCase() === cleanItemCode);
      if (v) {
        prod = p;
        factor = v.factorToBase || 1;
        break;
      }
    }
    const qty = roundStock3(((Number(it.qty) || 0) + (Number(it.free) || 0)) * factor);
    if (!prod || qty <= 0) continue;
    totalQty += qty;
    resolvedItems.push({ productId: prod.id, qty });
    const nextProd = { ...prod };
    if (params.shopId && params.shopId.toLowerCase() !== 'central') {
      nextProd.shopStocks = {
        ...nextProd.shopStocks,
        [params.shopId]: subStock3(nextProd.shopStocks[params.shopId] ?? 0, qty)
      };
      nextProd.currentStock = sumShopStocks(nextProd.shopStocks);
    } else {
      nextProd.centralStock = subStock3(nextProd.centralStock || 0, qty);
    }
    nextProducts = nextProducts.map(p => (p.id === prod!.id ? nextProd : p));
  }

  const retRec: PurchaseReturnRecord = {
    id: `pret-${Date.now()}`,
    returnNo: params.returnNo,
    originalInvoiceNo: params.originalInvoiceNo || '',
    date: todayStr(0),
    vendorId: matchedVendor?.id || cleanVCode || 'ven-pos',
    vendorName: matchedVendor?.name || params.vendorName || 'Supplier',
    productId: resolvedItems[0]?.productId || '',
    productName: params.items?.[0]?.name || 'Purchase Return',
    qty: totalQty || 1,
    amount: Number(params.amount || 0),
    reason: params.reason || 'POS Purchase Return'
  };

  let nextVendors = store.vendors;
  if (matchedVendor && params.amount > 0) {
    nextVendors = store.vendors.map(v =>
      v.id === matchedVendor.id
        ? { ...v, balanceDue: Math.max(0, Number((v.balanceDue - params.amount).toFixed(2))) }
        : v
    );
  }

  const nextStore = {
    ...store,
    products: nextProducts,
    vendors: nextVendors,
    purchaseReturns: [retRec, ...(store.purchaseReturns || [])]
  };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));

  if (getApiToken()) {
    const payload = {
      purchaseReturn: retRec,
      vendorCode: matchedVendor?.code || cleanVCode,
      shopId: params.shopId || '',
      items: resolvedItems
    };
    sendShopDeltaWithRevision('purchase_return', payload);
  }
}

export function recordPosVendorPaymentToStore(params: {
  paymentNo: string;
  vendorCode: string;
  vendorName: string;
  amount: number;
  method: 'CASH' | 'UPI' | 'BANK';
  note?: string;
}): { ok: true } | { ok: false; error: string } {
  const store = loadAdminStore();
  const cleanCode = params.vendorCode.trim().toUpperCase();
  const matched = store.vendors.find(
    v => v.code.toUpperCase() === cleanCode || v.name.toLowerCase() === params.vendorName.trim().toLowerCase()
  );
  if (!matched) {
    return { ok: false, error: `Vendor '${params.vendorCode || params.vendorName}' not found.` };
  }
  const check = validateExactSettlementAmount(params.amount, matched.balanceDue);
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  const amt = fromPaise(check.amountPaise);
  const balanceAfter = fromPaise(Math.max(0, check.maxPaise - check.amountPaise));
  const vpRec: VendorPaymentRecord = {
    id: `vp-${params.paymentNo}-${Date.now()}`,
    date: todayStr(0),
    vendorId: matched.id,
    vendorName: matched.name,
    amount: amt,
    method: params.method,
    balanceAfter,
    note: params.note || `${params.paymentNo} · POS Supplier Payment`
  };

  const nextVendors = store.vendors.map(v =>
    v.id === matched.id
      ? {
        ...v,
        totalPaid: fromPaise(toPaise(v.totalPaid) + check.amountPaise),
        balanceDue: balanceAfter
      }
      : v
  );

  const nextStore = {
    ...store,
    vendors: nextVendors,
    vendorPayments: [vpRec, ...(store.vendorPayments || [])]
  };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));

  if (getApiToken()) {
    const payload = { payment: vpRec };
    sendShopDeltaWithRevision('vendor_payment', payload, () => {
      const current = loadAdminStore();
      if (!(current.vendorPayments || []).some(vp => vp.id === vpRec.id)) return;
      const rolledBack = {
        ...store,
        vendors: store.vendors,
        vendorPayments: (current.vendorPayments || []).filter(vp => vp.id !== vpRec.id)
      };
      saveAdminStore(rolledBack);
      window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: rolledBack }));
    });
  }
  return { ok: true };
}

export function recordPosStockConversionToStore(params: {
  code: string;
  fromProductId: string;
  toProductId: string;
  fromQty: number;
  toQty: number;
  shopId?: string;
}): AdminStoreData {
  const store = loadAdminStore();
  const fromProd = store.products.find(p => p.id === params.fromProductId);
  const toProd = store.products.find(p => p.id === params.toProductId);
  if (!fromProd || !toProd || params.fromQty <= 0 || params.toQty <= 0) return store;

  const adjustOne = (p: AdminProduct, delta: number): AdminProduct => {
    const shopId = params.shopId;
    if (shopId && (p.shopStocks[shopId] !== undefined || p.centralStock <= 0)) {
      const nextVal = delta < 0 ? subStock3(p.shopStocks[shopId] || 0, Math.abs(delta)) : addStock3(p.shopStocks[shopId] || 0, delta);
      const nextShops = { ...p.shopStocks, [shopId]: nextVal };
      return { ...p, shopStocks: nextShops, currentStock: sumShopStocks(nextShops) };
    }
    const nextCentral = delta < 0 ? subStock3(p.centralStock || 0, Math.abs(delta)) : addStock3(p.centralStock || 0, delta);
    return { ...p, centralStock: nextCentral };
  };

  const nextProducts = store.products.map(p => {
    if (p.id === fromProd.id) return adjustOne(p, -params.fromQty);
    if (p.id === toProd.id) return adjustOne(p, params.toQty);
    return p;
  });

  const convRec: StockConversionRecord = {
    id: `conv-${Date.now()}`,
    code: params.code,
    date: todayStr(0),
    fromProductId: fromProd.id,
    fromCode: fromProd.code,
    fromName: fromProd.name,
    fromQty: roundStock3(params.fromQty),
    toProductId: toProd.id,
    toCode: toProd.code,
    toName: toProd.name,
    toQty: roundStock3(params.toQty),
    shopId: params.shopId
  };

  const nextStore: AdminStoreData = {
    ...store,
    products: nextProducts,
    stockConversions: [convRec, ...(store.stockConversions || [])]
  };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));

  if (getApiToken()) {
    const payload = { conversion: convRec, shopId: params.shopId || '' };
    sendShopDeltaWithRevision('convert_stock', payload);
  }
  return nextStore;
}

export function upsertPosVoucherToStore(voucher: PosVoucherRecord, shopId?: string): AdminStoreData {
  const store = loadAdminStore();
  const list = store.vouchers || [];
  const idx = list.findIndex(v => v.voucherNo.toUpperCase() === voucher.voucherNo.toUpperCase());
  const next = [...list];
  if (idx >= 0) next[idx] = voucher;
  else next.unshift(voucher);

  let nextExpenses = store.expenses;
  if (idx < 0 && voucher.type === 'Payment' && voucher.amount > 0) {
    const exp: AdminExpense = {
      id: `vexp-${voucher.voucherNo}-${Date.now()}`,
      date: todayStr(0),
      title: `${voucher.voucherNo}: ${voucher.debitLedger} → ${voucher.creditLedger}${voucher.note ? ` (${voucher.note})` : ''}`,
      category: 'Voucher',
      shopId: shopId || store.shops[0]?.id || 'shop-1',
      amount: voucher.amount
    };
    nextExpenses = [exp, ...store.expenses];
    if (getApiToken()) {
      sendPosEventWithRevision('expense', exp as unknown as Record<string, unknown>);
    }
  }

  const nextStore: AdminStoreData = { ...store, vouchers: next, expenses: nextExpenses };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function deletePosVoucherFromStore(voucherNo: string): AdminStoreData {
  const store = loadAdminStore();
  const clean = voucherNo.trim().toUpperCase();
  const next = (store.vouchers || []).filter(v => v.voucherNo.toUpperCase() !== clean);
  const nextStore: AdminStoreData = { ...store, vouchers: next };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function upsertPaidInOutRecordToStore(params: {
  code: string;
  date: string;
  partyName: string;
  amount: number;
  type: 'PAID IN' | 'PAID OUT';
  info?: string;
  shopId?: string;
}): AdminStoreData {
  const store = loadAdminStore();
  const cleanCode = params.code.trim().toUpperCase();
  const expId = `exp-pio-${cleanCode}`;
  const vchId = `vch-pio-${cleanCode}`;
  const vchNo = `PIO-${cleanCode}`;
  const activeShopId = params.shopId || store.shops[0]?.id || 'shop-1';
  const noteSuffix = params.info?.trim() ? ` - ${params.info.trim()}` : '';

  let nextExpenses = (store.expenses || []).filter(e => e.id !== expId);
  let nextVouchers = (store.vouchers || []).filter(v => v.id !== vchId && v.voucherNo.toUpperCase() !== vchNo);

  if (params.type === 'PAID OUT') {
    const exp: AdminExpense = {
      id: expId,
      date: todayStr(0),
      title: `Paid Out (${cleanCode}): ${params.partyName.trim()}${noteSuffix}`,
      category: 'Paid Out',
      shopId: activeShopId,
      amount: Math.max(0, Number(params.amount || 0))
    };
    nextExpenses = [exp, ...nextExpenses];
    if (getApiToken() && !(store.expenses || []).some(e => e.id === expId)) {
      sendPosEventWithRevision('expense', exp as unknown as Record<string, unknown>);
    }
  } else {
    const rawDate = (params.date || '').trim();
    const dmyMatch = rawDate.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    const isoDate = dmyMatch
      ? `${dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`
      : (rawDate ? rawDate.slice(0, 10) : todayStr(0));
    const vch: PosVoucherRecord = {
      id: vchId,
      voucherNo: vchNo,
      date: isoDate,
      ...(params.shopId ? { shopId: params.shopId } : { shopId: activeShopId }),
      type: 'Receipt',
      debitLedger: 'CASH-IN-HAND',
      creditLedger: params.partyName.trim(),
      amount: Math.max(0, Number(params.amount || 0)),
      note: params.info?.trim() || `Paid In (${cleanCode})`
    };
    nextVouchers = [vch, ...nextVouchers];
  }

  const nextStore: AdminStoreData = { ...store, expenses: nextExpenses, vouchers: nextVouchers };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function deletePaidInOutRecordFromStore(code: string): AdminStoreData {
  const store = loadAdminStore();
  const cleanCode = code.trim().toUpperCase();
  const expId = `exp-pio-${cleanCode}`;
  const vchId = `vch-pio-${cleanCode}`;
  const vchNo = `PIO-${cleanCode}`;
  const nextStore: AdminStoreData = {
    ...store,
    expenses: (store.expenses || []).filter(e => e.id !== expId),
    vouchers: (store.vouchers || []).filter(v => v.id !== vchId && v.voucherNo.toUpperCase() !== vchNo)
  };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function upsertProductInStore(product: AdminProduct): AdminStoreData {
  const store = loadAdminStore();
  const idx = store.products.findIndex(
    p => p.id === product.id || p.code.toLowerCase() === product.code.toLowerCase()
  );
  const nextProducts = [...store.products];
  if (idx >= 0) nextProducts[idx] = product;
  else nextProducts.unshift(product);
  const nextStore = { ...store, products: nextProducts };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken()) {
    const payload = { product, preserveShopStocks: idx >= 0 };
    sendShopDeltaWithRevision('upsert_product', payload);
  }
  return nextStore;
}

export function upsertCustomerInStore(customer: AdminCustomer, options: { skipApiSync?: boolean } = {}): AdminStoreData {
  const store = loadAdminStore();
  const cleanCode = customer.code.trim().toUpperCase();
  const normalized: AdminCustomer = { ...customer, code: cleanCode };
  const idx = store.customers.findIndex(c => c.code.toUpperCase() === cleanCode);
  const nextCusts = [...store.customers];
  if (idx >= 0) nextCusts[idx] = { ...nextCusts[idx], ...normalized };
  else nextCusts.push(normalized);
  const nextStore = { ...store, customers: nextCusts };
  saveAdminStore(nextStore);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  }
  if (getApiToken() && !options.skipApiSync) {
    const payload = { customer: normalized };
    sendShopDeltaWithRevision('upsert_customer', payload);
  }
  return nextStore;
}

export function deleteCustomerInStore(code: string): AdminStoreData {
  const store = loadAdminStore();
  const cleanCode = code.trim().toUpperCase();
  if (!cleanCode || cleanCode === 'F1') return store;
  const nextCusts = store.customers.filter(c => c.code.toUpperCase() !== cleanCode);
  const nextStore = { ...store, customers: nextCusts };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken()) {
    const payload = { code: cleanCode };
    sendShopDeltaWithRevision('delete_customer', payload);
  }
  return nextStore;
}

export function upsertCategoryInStore(cat: AdminCategory): AdminStoreData {
  const store = loadAdminStore();
  const existing = store.categories || [];
  const idx = existing.findIndex(c => c.id === cat.id || c.code.toLowerCase() === cat.code.toLowerCase());
  const nextCats = [...existing];
  if (idx >= 0) nextCats[idx] = cat;
  else nextCats.push(cat);
  const nextCatPoints = { ...(store.categoryPoints || {}) };
  if (typeof cat.pointsPer100 === 'number' && cat.code.trim()) {
    nextCatPoints[cat.code.trim().toUpperCase()] = cat.pointsPer100;
  }
  const nextStore = { ...store, categories: nextCats, categoryPoints: nextCatPoints };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken()) {
    const payload = { category: cat };
    sendShopDeltaWithRevision('upsert_category', payload);
  }
  return nextStore;
}

export function deleteCategoryInStore(code: string): AdminStoreData {
  const store = loadAdminStore();
  const clean = code.trim().toUpperCase();
  const nextCats = (store.categories || []).filter(c => c.code.trim().toUpperCase() !== clean);
  const nextStore = { ...store, categories: nextCats };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken() && clean) {
    const payload = { code: clean };
    sendShopDeltaWithRevision('delete_category', payload);
  }
  return nextStore;
}

export function deleteProductInStore(code: string): AdminStoreData {
  const store = loadAdminStore();
  const clean = code.trim().toUpperCase();
  const match = store.products.find(p => p.code.trim().toUpperCase() === clean);
  const nextProducts = store.products.filter(p => p.code.trim().toUpperCase() !== clean);
  const nextStore = { ...store, products: nextProducts };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken() && clean) {
    const payload = { code: clean, id: match?.id || '' };
    sendShopDeltaWithRevision('delete_product', payload);
  }
  return nextStore;
}

export function upsertVendorInStore(vendor: AdminVendor): AdminStoreData {
  const store = loadAdminStore();
  const idx = store.vendors.findIndex(
    v => v.id === vendor.id || v.code.toLowerCase() === vendor.code.toLowerCase()
  );
  const nextVendors = [...store.vendors];
  if (idx >= 0) nextVendors[idx] = vendor;
  else nextVendors.push(vendor);
  const nextStore = { ...store, vendors: nextVendors };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken()) {
    const payload = { vendor };
    sendShopDeltaWithRevision('upsert_vendor', payload);
  }
  return nextStore;
}

export function deleteVendorInStore(code: string): AdminStoreData {
  const store = loadAdminStore();
  const clean = code.trim().toUpperCase();
  const nextVendors = (store.vendors || []).filter(v => v.code.trim().toUpperCase() !== clean);
  const nextStore = { ...store, vendors: nextVendors };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken() && clean) {
    const payload = { code: clean };
    sendShopDeltaWithRevision('delete_vendor', payload);
  }
  return nextStore;
}

export function upsertTaxSlabInStore(slab: AdminTaxSlab): AdminStoreData {
  const store = loadAdminStore();
  const list = store.taxSlabs || [];
  const idx = list.findIndex(t => t.id.toUpperCase() === slab.id.toUpperCase());
  const next = [...list];
  if (idx >= 0) next[idx] = slab;
  else next.push(slab);
  const nextStore = { ...store, taxSlabs: next };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken()) {
    const payload = { taxSlab: slab };
    sendShopDeltaWithRevision('upsert_tax_slab', payload);
  }
  return nextStore;
}

export function deleteTaxSlabInStore(id: string): AdminStoreData {
  const store = loadAdminStore();
  const next = (store.taxSlabs || []).filter(t => t.id !== id);
  const nextStore = { ...store, taxSlabs: next };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  if (getApiToken() && id) {
    const payload = { id };
    sendShopDeltaWithRevision('delete_tax_slab', payload);
  }
  return nextStore;
}

function syncAccountingMastersToApi(store: AdminStoreData): void {
  if (!getApiToken()) return;
  const payload = {
    ledgerGroups: store.ledgerGroups || [],
    ledgers: store.ledgers || [],
    vouchers: store.vouchers || [],
    stockConversions: store.stockConversions || []
  };
  sendShopDeltaWithRevision('save_accounting_masters', payload);
}

export function upsertLedgerGroupInStore(group: AdminLedgerGroup): AdminStoreData {
  const store = loadAdminStore();
  const list = store.ledgerGroups || DEFAULT_LEDGER_GROUPS;
  const cleanCode = group.code.trim().toUpperCase();
  const normalized: AdminLedgerGroup = { ...group, code: cleanCode };
  const idx = list.findIndex(g => g.id === group.id || g.code.toUpperCase() === cleanCode);
  const next = [...list];
  if (idx >= 0) next[idx] = normalized;
  else next.push(normalized);
  const nextStore = { ...store, ledgerGroups: next };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function deleteLedgerGroupInStore(code: string): AdminStoreData {
  const store = loadAdminStore();
  const cleanCode = code.trim().toUpperCase();
  const next = (store.ledgerGroups || DEFAULT_LEDGER_GROUPS).filter(g => g.code.toUpperCase() !== cleanCode);
  const nextStore = { ...store, ledgerGroups: next };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function upsertLedgerAccountInStore(ledger: AdminLedgerAccount): AdminStoreData {
  const store = loadAdminStore();
  const list = store.ledgers || [];
  const cleanCode = ledger.code.trim().toUpperCase();
  const normalized: AdminLedgerAccount = { ...ledger, code: cleanCode };
  const idx = list.findIndex(l => l.id === ledger.id || l.code.toUpperCase() === cleanCode);
  const next = [...list];
  if (idx >= 0) next[idx] = normalized;
  else next.push(normalized);
  const nextStore = { ...store, ledgers: next };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function deleteLedgerAccountInStore(code: string): AdminStoreData {
  const store = loadAdminStore();
  const cleanCode = code.trim().toUpperCase();
  const next = (store.ledgers || []).filter(l => l.code.toUpperCase() !== cleanCode);
  const nextStore = { ...store, ledgers: next };
  saveAdminStore(nextStore);
  window.dispatchEvent(new CustomEvent('barakah:store-synced', { detail: nextStore }));
  syncAccountingMastersToApi(nextStore);
  return nextStore;
}

export function getSharedCustomersForPos(): Customer[] {
  const store = loadAdminStore();
  const byCode = new Map<string, Customer>();
  SEED_CUSTOMERS.forEach(c => byCode.set(c.code.toUpperCase(), c));
  store.customers.forEach(c => {
    byCode.set(c.code.toUpperCase(), {
      code: c.code,
      name: c.name,
      tamilName: c.tamilName,
      phone1: c.phone1,
      phone2: c.phone2,
      balance: c.balance,
      previousPurchase: c.previousPurchase,
      points: c.points
    });
  });
  return Array.from(byCode.values());
}

function parseHHMMToMinutes(hhmm?: string): number | null {
  if (!hhmm || !hhmm.includes(':')) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

export function currentHHMM(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function sendOrQueueDelta(
  action: 'staff_attendance' | 'upsert_staff' | 'delete_staff' | 'upsert_shift' | 'update_shop_biometric',
  payload: Record<string, unknown>
): void {
  sendShopDeltaWithRevision(action, payload);
}

export function recordStaffAttendancePunch(params: {
  staffId: string;
  action: 'IN' | 'OUT';
  method: AttendancePunchRecord['method'];
  date?: string;
  time?: string;
  note?: string;
  allowUnenrolledOverride?: boolean;
}): { ok: true; record: AttendancePunchRecord; store: AdminStoreData; message: string } | { ok: false; error: string } {
  const store = loadAdminStore();
  const logs = store.attendanceLogs || [];
  const shifts = store.shifts || [];
  const member = (store.staff || []).find(s => s.id === params.staffId);
  if (!member) {
    return { ok: false, error: 'Staff member not found.' };
  }
  if (params.method === 'Fingerprint' && !member.fingerEnrolled && !params.allowUnenrolledOverride) {
    return {
      ok: false,
      error: `${member.name} has no enrolled fingerprint yet. Enroll finger first or use RFID / PIN.`
    };
  }

  const date = params.date || todayStr(0);
  const punchTime = params.time || currentHHMM();
  const activeDateAllocation = (store.staffAllocations || []).find(a => {
    if (a.staffId !== member.id || a.status !== 'Active') return false;
    if (a.effectiveFrom && date < a.effectiveFrom) return false;
    if (a.effectiveTo && date > a.effectiveTo) return false;
    if (a.allocationType === 'Weekly' && Array.isArray(a.weekdays) && a.weekdays.length > 0) {
      const dow = new Date(`${date}T00:00:00`).getDay();
      if (!a.weekdays.includes(dow)) return false;
    }
    return true;
  });
  const effectiveShopId = activeDateAllocation?.shopId || member.shopId;
  const effectiveShiftId = activeDateAllocation?.shiftId || member.shiftId;
  const shift = shifts.find(sh => sh.id === effectiveShiftId) || shifts[0];
  const punchMin = parseHHMMToMinutes(punchTime) ?? 540;
  const shiftStartMin = parseHHMMToMinutes(shift?.startTime) ?? 540;
  const shiftEndMin = parseHHMMToMinutes(shift?.endTime) ?? 1080;
  const grace = shift?.graceMinutes ?? 15;

  const existingIdx = logs.findIndex(l => l.staffId === member.id && l.date === date);

  if (params.action === 'IN') {
    if (existingIdx >= 0 && logs[existingIdx].checkIn) {
      return {
        ok: false,
        error: `${member.name} already checked in at ${logs[existingIdx].checkIn} on ${date}.`
      };
    }
    const lateMinutes = punchMin > shiftStartMin + grace ? punchMin - shiftStartMin : 0;
    const status: AttendancePunchRecord['status'] = lateMinutes > 0 ? 'Late' : 'Present';
    const baseRec: AttendancePunchRecord = {
      id: existingIdx >= 0 ? logs[existingIdx].id : `att-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      staffId: member.id,
      empCode: member.empCode,
      staffName: member.name,
      shopId: effectiveShopId,
      date,
      checkIn: punchTime,
      method: params.method,
      status,
      lateMinutes,
      overtimeMinutes: 0,
      note: params.note || `${params.method} check-in`
    };
    const nextLogs = existingIdx >= 0 ? logs.map((l, i) => (i === existingIdx ? baseRec : l)) : [baseRec, ...logs];
    const nextStore = { ...store, attendanceLogs: nextLogs };
    saveAdminStore(nextStore);
    sendOrQueueDelta('staff_attendance', { attendance: baseRec });
    return {
      ok: true,
      record: baseRec,
      store: nextStore,
      message: `${member.name} (${member.empCode}) checked in at ${punchTime}${lateMinutes > 0 ? ` (${lateMinutes}m late)` : ''}.`
    };
  }

  if (existingIdx < 0 || !logs[existingIdx].checkIn) {
    return {
      ok: false,
      error: `${member.name} must check in first on ${date} before checking out.`
    };
  }

  const inMin = parseHHMMToMinutes(logs[existingIdx].checkIn);
  let workedMins = inMin !== null ? punchMin - inMin : null;
  if (workedMins !== null && workedMins < 0) workedMins += 24 * 60;
  const halfDayMin = shift?.halfDayMinutes ?? 0;
  const isHalfDay = workedMins !== null && halfDayMin > 0 && workedMins < halfDayMin;

  const overtimeMinutes = punchMin > shiftEndMin ? punchMin - shiftEndMin : 0;
  const outRec: AttendancePunchRecord = {
    ...logs[existingIdx],
    checkOut: punchTime,
    status: isHalfDay ? 'Half Day' : logs[existingIdx].status,
    overtimeMinutes,
    note: params.note
      ? `${logs[existingIdx].note ? logs[existingIdx].note + ' · ' : ''}${params.note}`
      : `${logs[existingIdx].note ? logs[existingIdx].note + ' · ' : ''}Out via ${params.method}`
  };
  const nextLogs = logs.map((l, i) => (i === existingIdx ? outRec : l));
  const nextStore = { ...store, attendanceLogs: nextLogs };
  saveAdminStore(nextStore);
  sendOrQueueDelta('staff_attendance', { attendance: outRec });
  return {
    ok: true,
    record: outRec,
    store: nextStore,
    message: `${member.name} checked out at ${punchTime}${isHalfDay ? ' (Marked Half Day)' : ''}${overtimeMinutes > 0 ? ` (+${overtimeMinutes}m OT)` : ''}.`
  };
}

export function saveStaffBiometricEnrollment(params: {
  staffId: string;
  credentialId?: string;
  templateHash?: string;
}): { store: AdminStoreData; member?: StaffMember } {
  const store = loadAdminStore();
  let updatedMember: StaffMember | undefined;
  const nextStaff = (store.staff || []).map(s => {
    if (s.id !== params.staffId) return s;
    updatedMember = {
      ...s,
      fingerEnrolled: true,
      enrolledFingers: Math.max(1, s.enrolledFingers || 1),
      ...(params.credentialId ? { biometricCredentialId: params.credentialId } : {}),
      ...(params.templateHash ? { biometricTemplateHash: params.templateHash } : {})
    };
    return updatedMember;
  });
  const nextStore = { ...store, staff: nextStaff };
  saveAdminStore(nextStore);
  if (updatedMember) {
    sendOrQueueDelta('upsert_staff', { staff: updatedMember });
  }
  return { store: nextStore, member: updatedMember };
}

export function saveShopBiometricConfig(params: {
  shopId: string;
  biometricDriver: ShopProfile['biometricDriver'];
  biometricDeviceUrl?: string;
}): AdminStoreData {
  const store = loadAdminStore();
  const nextShops = store.shops.map(s =>
    s.id === params.shopId
      ? {
        ...s,
        biometricDriver: params.biometricDriver,
        biometricDeviceUrl: params.biometricDeviceUrl?.trim() || undefined
      }
      : s
  );
  const nextStore = { ...store, shops: nextShops };
  saveAdminStore(nextStore);
  sendOrQueueDelta('update_shop_biometric', {
    shopId: params.shopId,
    biometricDriver: params.biometricDriver,
    biometricDeviceUrl: params.biometricDeviceUrl?.trim() || ''
  });
  return nextStore;
}
