export interface PosPackVariant {
  id: string;
  code?: string;
  label: string;
  tamilLabel?: string;
  barcode?: string;
  unit: string;
  factorToBase: number;
  stockMode?: 'master' | 'independent';
  archived?: boolean;
  mrp: number;
  rate: number;
  hqBaseRate?: number;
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
  hqBaseRate?: number;
  wholesaleRate?: number;
  branchRate?: number;
  unit: string;
  baseUnitId?: string;
  boxSize?: number;
  packContentQty?: number;
  packContentUnit?: string;
  packContentUnitId?: string;
  uomConfigStatus?: 'resolved' | 'ambiguous_review';
  isDecimal: boolean;
  isRateAlter?: boolean;
  isWeighingMachine: boolean;
  supplier?: string;
  extraBarcodes?: { barcode: string; prate: string; mrp: string; rate: string }[];
  taxSlabId: string;
  hsnCode?: string;
  barcode: string;
  currentStock: number;
  // Variant / Master link metadata for POS billing & unified stock deduction
  baseProductId?: string;
  masterUnit?: string;
  masterStock?: number;
  variantId?: string;
  variantLabel?: string;
  factorToBase?: number;
  stockMode?: 'master' | 'independent';
  variants?: PosPackVariant[];
}

export type TaxClassification = 'TAXABLE' | 'EXEMPT' | 'NIL_RATED' | 'ZERO_RATED' | 'NON_GST' | 'UNCLASSIFIED';
export type InvoiceTaxClassification = TaxClassification | 'MIXED' | 'UNRESOLVED';

export interface CartItem {
  serialNo: number;
  product: Product;
  quantity: number;
  unit?: string;
  factorToBase?: number;
  baseQtyDeducted?: number;
  rate: number;
  hqBaseRate?: number;
  lineValue: number;
  mrp: number;
  taxSlabId?: string;
  taxPercent: number;
  cgstRate?: number;
  sgstRate?: number;
  cessRate?: number;
  taxRate?: number;
  taxClassification?: TaxClassification;
  taxAmount: number;
  cgstAmount?: number;
  sgstAmount?: number;
  cessPercent?: number;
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
  revision?: number;
  editedAt: string;
  editedBy: string;
  previousNet: number;
  newNet: number;
  previousPayment: string;
  newPayment: string;
  summary: string;
  clientHash?: string;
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
  cardSurchargeAmount?: number;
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
  miscAmount?: number;
  cardSurchargePercent?: number;
  cardSurchargeAmount?: number;
  isGstBill?: boolean;
  taxClassification?: InvoiceTaxClassification;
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

export interface ThermalPrinterInfo {
  name: string;
  displayName: string;
  description: string;
  status: number;
  isDefault: boolean;
  online: boolean;
  simulated: boolean;
}

export interface ThermalPrintResult {
  ok: boolean;
  jobId: string;
  printerName?: string;
  paperWidth?: '58mm' | '80mm';
  code?: string;
  message?: string;
  failureReason?: string;
  retryable?: boolean;
  simulated?: boolean;
  previewText?: string;
}

export interface CashDrawerResult {
  ok: boolean;
  printerName?: string;
  commandHex?: string;
  triggerReason?: string;
  code?: string;
  message?: string;
  simulated?: boolean;
}

export interface SqliteRecoveryStatus {
  ok: boolean;
  integrity: { ok: boolean; messages: string[] };
  pragmas: { journalMode: string | null; synchronous: number | null; foreignKeys: number | null; busyTimeout: number | null };
  recoveredFromBackup: boolean;
  restoredBackupFile: string | null;
  recoveredInterruptedSyncCount: number;
  recoveredInterruptedSyncIds: string[];
  backupCount: number;
  latestBackup: string | null;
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
      getBackendConfigStatus?: () => Promise<{
        configured: boolean;
        apiTarget: string | null;
        origin: string | null;
        source: string | null;
        rejectedReason: string | null;
        allowLoopbackHttp: boolean;
        envLocked: boolean;
        hasUnresolvedOperations: boolean;
        pendingOperationsCount: number;
      }>;
      saveBackendConfig?: (payload: { apiTarget: string; allowLoopbackHttp?: boolean }) => Promise<{
        configured: boolean;
        apiTarget: string | null;
        origin: string | null;
        source: string | null;
        rejectedReason: string | null;
        allowLoopbackHttp: boolean;
        envLocked: boolean;
        hasUnresolvedOperations: boolean;
        pendingOperationsCount: number;
      }>;
      getDatabaseReadiness?: () => Promise<unknown>;
      getOriginLockStatus?: () => Promise<unknown>;
      reportOutboxStatus?: (counts: unknown) => Promise<unknown>;
    };
    barakahDb?: {
      getReadiness: () => Promise<{
        sqliteReady: boolean;
        sqliteDriver?: string | null;
        schemaVersion?: number;
        sqlitePath?: string | null;
        previousCleanShutdown?: boolean;
      }>;
      getSyncCheckpoints: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        filters?: { shopId?: string; deviceId?: string }
      ) => Promise<Array<{
        deviceId: string;
        shopId: string;
        actorUsername: string;
        lastLocalSeq: number;
        lastAckedRevision: number;
        lastPulledRevision: number;
        lastSyncedAt: string | null;
        updatedAt: string;
      }>>;
      listOutbox: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        filters?: { status?: string; opType?: string; shopId?: string; actorUsername?: string; limit?: number; includeCommitted?: boolean }
      ) => Promise<Array<{
        localSeq: number;
        operationId: string;
        opType: string;
        ownerUsername: string;
        ownerLevel: 'Administrator' | 'User';
        ownerShopId: string;
        deviceId: string;
        payload: Record<string, unknown>;
        fingerprint: string;
        contractVersion: string;
        schemaVersion: number;
        status: 'pending' | 'syncing' | 'committed' | 'rejected' | 'outcome_unknown';
        baseRevision: number | null;
        serverRevision: number | null;
        retryCount: number;
        lastHttpStatus: number | null;
        lastError: string | null;
        createdAt: string;
        updatedAt: string;
      }>>;
      upsertCatalogSnapshot: (snapshot: Record<string, unknown>) => Promise<{ ok: boolean; storeRevision: number }>;
      recordLocalBill: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        billPayload: Record<string, unknown>
      ) => Promise<{
        ok: boolean;
        billId: string;
        billNo: string;
        shopId: string;
        operationId: string;
        localSeq: number;
        deviceId: string;
        fingerprint: string;
        syncStatus: string;
        outboxStatus: string;
        netAmount: number;
        roundOff: number;
        baseRevision: number | null;
      }>;
      planBrowserMigration: (snapshot: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
      executeBrowserMigration: (snapshot: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{
        ok: boolean;
        alreadyCutOver?: boolean;
        cutoverActive?: boolean;
        migratedOperationIds?: string[];
        backupPath?: string;
      }>;
      getBrowserMigrationCutoverStatus: () => Promise<{
        cutoverActive: boolean;
        activeSyncEngine: 'legacy' | 'sqlite';
        migratedOperationIds: string[];
        migratedCount: number;
        legacyReplayBlocked: boolean;
        clearBrowserOutboxAllowed: false;
      }>;
      isLegacyOperationMigrated: (operationId: string) => Promise<{
        operationId: string;
        migrated: boolean;
        legacyReplayAllowed: boolean;
      }>;
      getCatalogSnapshot: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string }
      ) => Promise<{
        storeRevision: number;
        products: unknown[];
        customers: unknown[];
        taxSlabs: unknown[];
        baseUnits: unknown[];
        bills: unknown[];
        posFinancialConfig?: Record<string, unknown>;
        company?: Record<string, unknown>;
        checkpoints: Array<{
          deviceId: string;
          shopId: string;
          actorUsername: string;
          lastLocalSeq: number;
          lastAckedRevision: number;
          lastPulledRevision: number;
        }>;
      }>;
      enqueueDeltaOp: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        opSpec: {
          operationId?: string;
          opType: string;
          payload: Record<string, unknown>;
          shopId?: string;
          deviceId?: string;
          baseRevision?: number | null;
        }
      ) => Promise<{ ok: boolean; idempotent: boolean; entry: Record<string, unknown> }>;
      transitionOutboxStatus: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        operationId: string,
        nextStatus: 'pending' | 'syncing' | 'committed' | 'rejected' | 'outcome_unknown',
        meta?: Record<string, unknown>
      ) => Promise<Record<string, unknown>>;
      recordServerReceipt: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        receipt: Record<string, unknown>
      ) => Promise<{ ok: boolean; operationId: string; serverRevision: number; committedAt: string }>;
      updateSyncCheckpoint: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        checkpoint: Record<string, unknown>
      ) => Promise<Record<string, unknown>>;
      getOutboxCounts: (
        scope?: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string }
      ) => Promise<{
        pendingCount: number;
        syncingCount: number;
        rejectedCount: number;
        outcomeUnknownCount: number;
        committedCount: number;
      }>;
      applyPullChanges: (
        scope: { username: string; role: 'Administrator' | 'User'; shopId?: string; deviceId?: string },
        pullData: Record<string, unknown>
      ) => Promise<{ ok: boolean; storeRevision: number; skippedPendingStockPairs: string[] }>;
      getRecoveryStatus?: () => Promise<SqliteRecoveryStatus>;
      createBackup?: () => Promise<{ ok: boolean; backupPath?: string; fileName?: string; reason?: string }>;
    };
    barakahHardware?: {
      listPrinters: () => Promise<ThermalPrinterInfo[]>;
      printReceipt: (job: {
        printerName?: string;
        paperWidth?: '58mm' | '80mm';
        silent?: boolean;
        receiptHtml?: string;
        receiptData?: Record<string, unknown>;
      }) => Promise<ThermalPrintResult>;
      openCashDrawer: (request: {
        printerName?: string;
        authorized: boolean;
        reason?: string;
        paymentMode?: string;
        triggerType?: 'COMMITTED_INVOICE' | 'ADMIN_SETTINGS_TEST';
        billId?: string;
        billNo?: string;
        operationId?: string;
        cashAmount?: number;
        isEstimate?: boolean;
      }) => Promise<CashDrawerResult>;
      getSimulation: () => Promise<{
        enabled: boolean;
        lockedOutInProduction?: boolean;
        disconnectedPrinters: string[];
        failNextPrintReason: string | null;
        failNextDrawerReason: string | null;
      }>;
      setSimulation: (cfg: {
        enabled?: boolean;
        disconnectedPrinters?: string[];
        failNextPrintReason?: string | null;
        failNextDrawerReason?: string | null;
      }) => Promise<unknown>;
    };
  }
}
