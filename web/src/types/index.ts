export interface PosPackVariant {
  id: string;
  label: string;
  tamilLabel?: string;
  barcode?: string;
  unit: string;
  factorToBase: number;
  stockMode: 'master' | 'independent';
  mrp: number;
  rate: number;
  wholesaleRate?: number;
  branchRate?: number;
  taxSlabId?: string;
  currentStock?: number;
}

export interface Product {
  id: string;
  code: string;
  name: string;
  tamilName: string;
  mrp: number;
  rate: number; // Retail Rate (RRate)
  wholesaleRate?: number;
  branchRate?: number;
  unit: string;
  boxSize?: number;
  isDecimal: boolean;
  isWeighingMachine: boolean;
  taxSlabId: string;
  hsnCode?: string;
  barcode: string;
  currentStock: number;
  // Variant / Master link metadata for POS billing & unified stock deduction
  baseProductId?: string;
  variantId?: string;
  variantLabel?: string;
  factorToBase?: number;
  stockMode?: 'master' | 'independent';
  variants?: PosPackVariant[];
}

export interface CartItem {
  serialNo: number;
  product: Product;
  quantity: number;
  unit?: string;
  factorToBase?: number;
  baseQtyDeducted?: number;
  rate: number;
  lineValue: number;
  mrp: number;
  taxPercent: number;
  taxAmount: number;
  cgstAmount?: number;
  sgstAmount?: number;
  cessAmount: number;
  additionalCess: number;
  promoNote?: string;
}

export interface Customer {
  code: string;
  name: string;
  tamilName?: string;
  phone1: string;
  phone2?: string;
  balance: number;
  previousPurchase?: string;
  points: number;
}

export type PosPaymentMode = 'CASH' | 'UPI' | 'CARD' | 'SPLIT' | 'SODEXHO' | 'CHQ/DD' | 'CREDIT';
export type UpiSlotId = 'UPI_1' | 'UPI_2' | 'UPI_3';

export interface PaymentSplitBreakdown {
  cashAmount: number;
  upiAmount: number;
  upiSlot?: UpiSlotId;
  upiLabel?: string;
  cardAmount: number;
  creditAmount: number;
}

export interface BillEditEntry {
  editedAt: string;
  editedBy: string;
  previousNet: number;
  newNet: number;
  previousPayment: string;
  newPayment: string;
  summary: string;
}

export interface PaymentDetails {
  mode: PosPaymentMode;
  amount: number;
  paidAmount: number;
  changeAmount: number;
  upiSlot?: UpiSlotId;
  upiLabel?: string;
  split?: PaymentSplitBreakdown;
  cardNumber?: string;
  bankName?: string;
  cardSurchargePercent?: number;
  sodexhoCoupons?: { [denomination: number]: number };
}

export interface Invoice {
  id: string;
  invoiceNo: string;
  date: string;
  time: string;
  customer: Customer;
  rateType: string;
  items: CartItem[];
  itemsCount: number;
  grossAmount: number;
  pointsRedeemed: number;
  taxAmount: number;
  cessAmount: number;
  additionalCess: number;
  discountAmount: number;
  deliveryCharge: number;
  roundOff: number;
  netAmount: number;
  payment: PaymentDetails;
  isEstimate: boolean;
  estimateCode?: string;
  createdAt: string;
  isEdited?: boolean;
  editCount?: number;
  lastEditedAt?: string;
  lastEditedBy?: string;
  editHistory?: BillEditEntry[];
}

export interface Estimation {
  estimateCode: string;
  date: string;
  time: string;
  customer: Customer;
  items: CartItem[];
  grossAmount: number;
  taxAmount: number;
  netAmount: number;
  notes?: string;
  status: 'ACTIVE' | 'CONVERTED' | 'DISCARDED';
}

export interface BarakahBridgeDiagnostic {
  app: string;
  version: string;
  platform: string;
  electronVersion: string;
  nodeVersion: string;
  bridgePort: number | null;
  dataDir: string;
  dataDirWritable: boolean;
  snapshotCount: number;
  uptimeSeconds: number;
}

declare global {
  interface Window {
    isElectron?: boolean;
    electronAPI?: {
      platform: string;
      isElectron: boolean;
      minimizeWindow: () => void;
      toggleMaximizeWindow: () => void;
      closeWindow: () => void;
    };
    electronApp?: {
      platform: string;
      version: string;
      send: (channel: string, data?: unknown) => void;
      on: (channel: string, callback: (...args: unknown[]) => void) => () => void;
      checkForUpdates?: () => Promise<{ status: string; message: string; version?: string; percent?: number }>;
      installUpdateNow?: () => Promise<boolean>;
      getUpdateStatus?: () => Promise<{ status: string; message: string; version?: string; percent?: number }>;
    };
    barakahFs?: {
      getBridgePort: () => Promise<number | null>;
      getDataDir: () => Promise<string>;
      openDataFolder: () => Promise<{ ok: boolean; path: string }>;
      appendTransaction: (record: unknown) => Promise<{ ok: boolean; file: string }>;
      saveSnapshot: (name: string, payload: unknown) => Promise<{ ok: boolean; file: string }>;
      listSnapshots: () => Promise<string[]>;
      readSnapshot: (name: string) => Promise<unknown>;
      getDiagnostic: () => Promise<BarakahBridgeDiagnostic>;
    };
  }
}
