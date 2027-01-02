import React, { useEffect, useState } from 'react';
import {
  PackagePlus,
  Tags,
  Truck,
  Percent,
  Plus,
  Edit3,
  Printer,
  Trash2,
  X,
  Barcode,
  Gift,
  Scale,
  Keyboard,
  FileSpreadsheet,
  Upload,
  Download,
  AlertTriangle,
  CheckCircle2
} from 'lucide-react';
import type { TaxClassification } from '../../types';
import {
  AdminStoreData,
  AdminProduct,
  AdminCategory,
  AdminBaseUnit,
  AdminVendor,
  AdminTaxSlab,
  ProductVariant,
  RetailSchemeRule,
  formatINR,
  getAvailableBaseUnits,
  getDefaultCountUnitName,
  getHqBaseRateForSubMaster,
  localTodayStr,
  resolveShopSubMasterRate,
  validateShopRateOverride
} from '../../lib/shopStore';
import {
  applyPurchaseReceivingToStore,
  computePurchaseReceivingPreview,
  createFreshPurchaseIntent,
  getReceivingUnitOptions,
  loadPurchaseIntent,
  markPurchaseIntentCommitted,
  preparePurchaseIntentForEdit,
  PURCHASE_INTENT_CHANGED_EVENT,
  type PurchaseIntentRecord,
  savePurchaseIntent,
  savePurchaseIntentLocked,
  startSeparatePurchaseFromQueuedIntent
} from '../../lib/cr01Workflow';
import {
  hasTrackedPendingDeltaOp,
  reconcileOrRetryDeltaOp,
  supersedeQueuedDeltaOp,
  verifyDeltaOpReceipt
} from '../../lib/offlineSync';
import {
  ALL_BASE_UNITS,
  detectAmbiguousUomProduct,
  generateCode39Bars,
  generateSubMasterBarcode,
  generateUniqueSubMasterCode,
  getCompatibleUnits,
  getPresetVariantsForBaseUnit,
  getUnitFactorToBase,
  getUomContentUnitOptions,
  getUomFamily,
  inferUomMetadata,
  isPackContainerUnit,
  resolveDefaultPackContentUnit,
  roundStock3,
  sumShopStocks,
  validatePosSellingAndBaseQty
} from '../../lib/uom';
import {
  buildPackAndLoosePairSpec,
  convertPackContainerToCanonicalUnit,
  deriveMasterCompatibilityRates,
  formatPackAndPiecesBreakdown,
  isUntouchedZeroStockProduct,
  matchesNormalizedProductQuery,
  resolveAutoNormalizeTargetUnit,
  resolveNewProductPackNormalization,
  roundFactorPrecision,
  sanitizeShopRatesOnSave,
  shouldAutoNormalizePackToNos,
  validateCatalogCodeAndBarcodeCollisions
} from '../../lib/masterHelpers';
import { buildOpeningStockBatchAndMovement } from '../../lib/cr03ExpensesAndProfit';
import { AdminNotifyFn, AdminConfirmFn, AdminDeltaResult } from './AdminNotifications';
import { AdminDeltaAction } from '../../lib/apiClient';
import { TamilKeyboardPopover } from '../TamilKeyboardPopover';
import { useModalFocusTrap } from '../../lib/useModalFocusTrap';
import { extractTamilSegment, formatUnifiedProductName } from '../../lib/tamilKeyboard';
import {
  applyImportedProductsToStore,
  downloadProductImportTemplate,
  ParsedExcelImportResult,
  parseProductImportWorkbook
} from '../../lib/excelProductImport';

interface AdminMastersViewProps {
  store: AdminStoreData;
  searchQuery: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => void | Promise<AdminDeltaResult>;
  onNotify: AdminNotifyFn;
  onConfirm?: AdminConfirmFn;
  isEnglish?: boolean;
}

export const AdminMastersView: React.FC<AdminMastersViewProps> = ({
  store,
  searchQuery,
  onUpdateStore,
  onDeltaUpdate,
  onNotify,
  onConfirm,
  isEnglish = true
}) => {
  const [subTab, setSubTab] = useState<'products' | 'shop_pricing' | 'categories' | 'base_units' | 'suppliers' | 'taxes' | 'schemes'>('products');

  // Product CRUD & Stock Receiving modal state
  const [prodModalOpen, setProdModalOpen] = useState(false);
  const [modalEntryMode, setModalEntryMode] = useState<'new' | 'existing'>('new');
  const [editingProdId, setEditingProdId] = useState<string | null>(null);
  const [pCode, setPCode] = useState('');
  const [pName, setPName] = useState('');
  const [tamilKbOpen, setTamilKbOpen] = useState(false);
  const [pCategory, setPCategory] = useState(store.categories?.[0]?.name || 'Spices & Masala');
  const [pUnit, setPUnit] = useState('Nos');
  const [pBoxSize, setPBoxSize] = useState('1');
  const [pPackContentUnit, setPPackContentUnit] = useState('');
  const [pPurchasePrice, setPPurchasePrice] = useState('');
  const [pCentralStock, setPCentralStock] = useState('');
  const [pLowThresh, setPLowThresh] = useState('10');
  const [pBarcode, setPBarcode] = useState('');
  const [pHsnCode, setPHsnCode] = useState('');
  const [pTaxSlabId, setPTaxSlabId] = useState('');
  const [pDefaultVendorId, setPDefaultVendorId] = useState('');
  const [pVariants, setPVariants] = useState<ProductVariant[]>([]);
  const [sizeDrafts, setSizeDrafts] = useState<Record<string, string>>({});
  const [rateDrafts, setRateDrafts] = useState<Record<string, string>>({});
  const [expandedSubRates, setExpandedSubRates] = useState<Record<string, boolean>>({});
  const [showArchivedSubs, setShowArchivedSubs] = useState(false);

  // CR-01 New Product Initial Stock Mode & Unified Supplier Receiving State
  const [newStockMode, setNewStockMode] = useState<'catalogue' | 'opening' | 'purchase'>('catalogue');
  const [openingTargetLoc, setOpeningTargetLoc] = useState<'Central' | string>('Central');
  const [openingQtyInput, setOpeningQtyInput] = useState('');
  const [openingCostInput, setOpeningCostInput] = useState('');
  const [openingDateInput, setOpeningDateInput] = useState(() => localTodayStr(0));
  const [editOpeningMode, setEditOpeningMode] = useState(false);

  const [existingSearchQuery, setExistingSearchQuery] = useState('');
  const [selectedExistingProdId, setSelectedExistingProdId] = useState('');
  const [recvVendorId, setRecvVendorId] = useState('');
  const [recvTargetLoc, setRecvTargetLoc] = useState<'Central' | string>('Central');
  const [recvSelectedUnit, setRecvSelectedUnit] = useState('');
  const [recvVariantId, setRecvVariantId] = useState('');
  const [recvQty, setRecvQty] = useState('');
  const [recvCostPerUnit, setRecvCostPerUnit] = useState('');
  const [recvTaxAmount, setRecvTaxAmount] = useState('0');
  const [recvOtherCharges, setRecvOtherCharges] = useState('0');
  const [recvPaidAmount, setRecvPaidAmount] = useState('');
  const [recvPaymentMode, setRecvPaymentMode] = useState<'CASH' | 'UPI' | 'BANK' | 'CREDIT'>('CASH');
  const [recvInvoiceNo, setRecvInvoiceNo] = useState('');
  const [recvDate, setRecvDate] = useState(() => localTodayStr(0));
  const [recvLotNo, setRecvLotNo] = useState('');
  const [recvNotes, setRecvNotes] = useState('');
  const [inlineSupOpen, setInlineSupOpen] = useState(false);
  const [inlineSupName, setInlineSupName] = useState('');
  const [inlineSupPhone, setInlineSupPhone] = useState('');
  const [mastersPurIntent, setMastersPurIntent] = useState<PurchaseIntentRecord>(() =>
    loadPurchaseIntent('masters_receiving') || createFreshPurchaseIntent('masters_receiving', 'Masters')
  );
  const [purSubmitting, setPurSubmitting] = useState(false);
  const mastersPurLocked =
    purSubmitting ||
    mastersPurIntent.state === 'submitting' ||
    mastersPurIntent.state === 'queued' ||
    mastersPurIntent.state === 'outcome_unknown';
  const [pricingShopId, setPricingShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [shopPriceDrafts, setShopPriceDrafts] = useState<Record<string, string>>({});

  // Offers, Schemes & Loyalty state
  const [schemeName, setSchemeName] = useState('');
  const [schemeType, setSchemeType] = useState<RetailSchemeRule['type']>('BUY_X_GET_Y');
  const [schemeProductCode, setSchemeProductCode] = useState(store.products?.[0]?.code || '');
  const [schemeCategory, setSchemeCategory] = useState(store.categories?.[0]?.name || 'Spices & Masala');
  const [schemeBuyQty, setSchemeBuyQty] = useState('2');
  const [schemeFreeQty, setSchemeFreeQty] = useState('1');
  const [schemeDiscountPct, setSchemeDiscountPct] = useState('5');
  const [loyaltyEarnInput, setLoyaltyEarnInput] = useState(String(store.loyaltyEarnPer100 ?? 1));

  // Barcode sticker modal
  const [barcodeProd, setBarcodeProd] = useState<AdminProduct | null>(null);
  const [barcodeVariantId, setBarcodeVariantId] = useState<string>('__auto__');
  const [labelQty, setLabelQty] = useState('6');

  // Excel / CSV Bulk Importer modal
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importParsed, setImportParsed] = useState<ParsedExcelImportResult | null>(null);
  const [importFileName, setImportFileName] = useState('');
  const [importDupMode, setImportDupMode] = useState<'skip' | 'update'>('skip');
  const [importFilter, setImportFilter] = useState<'all' | 'issues'>('all');
  const importFileRef = React.useRef<HTMLInputElement | null>(null);
  const importDialogRef = React.useRef<HTMLDivElement | null>(null);
  const importCloseBtnRef = React.useRef<HTMLButtonElement | null>(null);
  useModalFocusTrap({
    isOpen: importModalOpen,
    containerRef: importDialogRef,
    initialFocusRef: importCloseBtnRef,
    onClose: () => setImportModalOpen(false)
  });

  const handleImportFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const parsed = parseProductImportWorkbook(new Uint8Array(buf), store);
      setImportFileName(file.name);
      setImportParsed(parsed);
      setImportFilter('all');
    } catch (err) {
      onNotify({
        type: 'error',
        title: 'Import Parse Failed',
        message: err instanceof Error ? err.message : 'Unable to read Excel/CSV file.'
      });
    }
  };

  const handleConfirmExcelImport = () => {
    if (!importParsed || importParsed.products.length === 0) return;
    const { nextStore, addedCount, updatedCount, skippedCount } = applyImportedProductsToStore(
      store,
      importParsed,
      importDupMode
    );
    if (onDeltaUpdate) {
      const existingByCode = new Map(store.products.map(p => [p.code.trim().toUpperCase(), p]));
      const changedProducts = nextStore.products.filter(np => {
        const prev = existingByCode.get(np.code.trim().toUpperCase());
        return !prev || prev !== np;
      });
      onDeltaUpdate(nextStore, 'bulk_upsert_products', {
        products: changedProducts,
        categories: nextStore.categories,
        baseUnits: nextStore.baseUnits
      });
    } else {
      onUpdateStore(nextStore);
    }
    onNotify({
      type: 'success',
      title: 'Bulk Product Import Complete',
      message: `Added ${addedCount}, Updated ${updatedCount}, Skipped ${skippedCount} existing.`
    });
    setImportModalOpen(false);
    setImportParsed(null);
    setImportFileName('');
  };

  // Category CRUD state
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [catName, setCatName] = useState('');
  const [catTamil, setCatTamil] = useState('');
  const [catDesc, setCatDesc] = useState('');

  // Base Unit CRUD state
  const [editingUnitId, setEditingUnitId] = useState<string | null>(null);
  const [unitName, setUnitName] = useState('');
  const [unitDesc, setUnitDesc] = useState('');
  const [unitSemanticType, setUnitSemanticType] = useState<'auto' | 'count' | 'weight' | 'volume' | 'pack'>('auto');
  const [unitDefaultContentQty, setUnitDefaultContentQty] = useState('');
  const [unitDefaultContentUnit, setUnitDefaultContentUnit] = useState('');

  // Supplier CRUD state
  const [editingSupId, setEditingSupId] = useState<string | null>(null);
  const [supName, setSupName] = useState('');
  const [supPhone, setSupPhone] = useState('');
  const [supCategory, setSupCategory] = useState(store.categories?.[0]?.name || 'Groceries');

  // Tax Slab CRUD state
  const [editingTaxId, setEditingTaxId] = useState<string | null>(null);
  const [taxName, setTaxName] = useState('');
  const [taxCgst, setTaxCgst] = useState('2.5');
  const [taxSgst, setTaxSgst] = useState('2.5');
  const [taxCess, setTaxCess] = useState('0');
  const [taxClass, setTaxClass] = useState<TaxClassification>('EXEMPT');

  const categories = store.categories || [];
  const baseUnits = store.baseUnits || [];
  const availableBaseUnits = getAvailableBaseUnits(store);
  const taxSlabs = store.taxSlabs || [];

  const filteredProducts = store.products.filter(
    p =>
      !searchQuery.trim() ||
      matchesNormalizedProductQuery(
        searchQuery,
        p.name,
        p.tamilName,
        p.code,
        p.barcode,
        p.category,
        ...(p.variants || []).flatMap(v => [v.label, v.code, v.barcode])
      )
  );

  const openNewProductModal = () => {
    const used = new Set(
      store.products.flatMap(p => [
        p.code.trim().toUpperCase(),
        ...(p.variants || []).map(v => (v.code || '').trim().toUpperCase())
      ])
    );
    let nextNum = 502 + store.products.length;
    while (used.has(String(nextNum))) nextNum += 1;
    const defUnit = getDefaultCountUnitName(store);
    setModalEntryMode('new');
    setEditingProdId(null);
    setPCode(String(nextNum));
    setPName('');
    setTamilKbOpen(false);
    setPCategory(categories[0]?.name || '');
    setPUnit(defUnit);
    setPBoxSize('1');
    setPPackContentUnit('');
    setPPurchasePrice('');
    setPCentralStock('');
    setPLowThresh('10');
    setPBarcode(`890100000${nextNum}`);
    setPHsnCode('');
    setPTaxSlabId('');
    setPDefaultVendorId('');
    setPVariants([]);
    setSizeDrafts({});
    setRateDrafts({});
    setExpandedSubRates({});
    setShowArchivedSubs(false);
    const savedIntent = loadPurchaseIntent('masters_receiving');
    if (
      savedIntent &&
      (savedIntent.state === 'outcome_unknown' ||
        savedIntent.state === 'queued' ||
        savedIntent.state === 'submitting' ||
        savedIntent.state === 'rejected')
    ) {
      setMastersPurIntent(savedIntent);
      const df = savedIntent.draftFields || {};
      if (df.modalEntryMode === 'existing' || df.modalEntryMode === 'new') setModalEntryMode(df.modalEntryMode);
      const npd = df.newProductDraft as Record<string, unknown> | undefined;
      if (savedIntent.createProduct && npd && typeof npd === 'object') {
        if (typeof npd.pCode === 'string') setPCode(npd.pCode);
        if (typeof npd.pName === 'string') setPName(npd.pName);
        if (typeof npd.pCategory === 'string') setPCategory(npd.pCategory);
        if (typeof npd.pUnit === 'string') setPUnit(npd.pUnit);
        if (typeof npd.pBoxSize === 'string') setPBoxSize(npd.pBoxSize);
        if (typeof npd.pPackContentUnit === 'string') setPPackContentUnit(npd.pPackContentUnit);
        if (typeof npd.pPurchasePrice === 'string') setPPurchasePrice(npd.pPurchasePrice);
        if (typeof npd.pLowThresh === 'string') setPLowThresh(npd.pLowThresh);
        if (typeof npd.pBarcode === 'string') setPBarcode(npd.pBarcode);
        if (typeof npd.pHsnCode === 'string') setPHsnCode(npd.pHsnCode);
        if (typeof npd.pTaxSlabId === 'string') setPTaxSlabId(npd.pTaxSlabId);
        if (typeof npd.pDefaultVendorId === 'string') setPDefaultVendorId(npd.pDefaultVendorId);
        if (Array.isArray(npd.pVariants)) setPVariants(npd.pVariants as ProductVariant[]);
      }
      if (typeof df.selectedExistingProdId === 'string') setSelectedExistingProdId(df.selectedExistingProdId);
      if (typeof df.recvVendorId === 'string') setRecvVendorId(df.recvVendorId);
      if (typeof df.recvTargetLoc === 'string') setRecvTargetLoc(df.recvTargetLoc);
      if (typeof df.recvSelectedUnit === 'string') setRecvSelectedUnit(df.recvSelectedUnit);
      if (typeof df.recvVariantId === 'string') setRecvVariantId(df.recvVariantId);
      if (typeof df.recvQty === 'string') setRecvQty(df.recvQty);
      if (typeof df.recvCostPerUnit === 'string') setRecvCostPerUnit(df.recvCostPerUnit);
      if (typeof df.recvTaxAmount === 'string') setRecvTaxAmount(df.recvTaxAmount);
      if (typeof df.recvOtherCharges === 'string') setRecvOtherCharges(df.recvOtherCharges);
      if (typeof df.recvPaidAmount === 'string') setRecvPaidAmount(df.recvPaidAmount);
      if (df.recvPaymentMode === 'CASH' || df.recvPaymentMode === 'UPI' || df.recvPaymentMode === 'BANK' || df.recvPaymentMode === 'CREDIT') setRecvPaymentMode(df.recvPaymentMode);
      if (typeof df.recvInvoiceNo === 'string') setRecvInvoiceNo(df.recvInvoiceNo);
      if (typeof df.recvDate === 'string') setRecvDate(df.recvDate);
      if (typeof df.recvLotNo === 'string') setRecvLotNo(df.recvLotNo);
      if (typeof df.recvNotes === 'string') setRecvNotes(df.recvNotes);
      if (df.newStockMode === 'catalogue' || df.newStockMode === 'opening' || df.newStockMode === 'purchase') setNewStockMode(df.newStockMode);
      setProdModalOpen(true);
      return;
    }
    const freshIntent = createFreshPurchaseIntent('masters_receiving', 'Masters');
    savePurchaseIntent(freshIntent);
    setMastersPurIntent(loadPurchaseIntent('masters_receiving') || freshIntent);
    // Reset CR-01 receiving & opening defaults
    setEditOpeningMode(false);
    setNewStockMode('catalogue');
    setOpeningTargetLoc('Central');
    setOpeningQtyInput('');
    setOpeningCostInput('');
    setOpeningDateInput(localTodayStr(0));
    setExistingSearchQuery('');
    const firstProd = store.products[0];
    setSelectedExistingProdId(firstProd?.id || '');
    setRecvVendorId(store.vendors[0]?.id || firstProd?.defaultVendorId || '');
    setRecvTargetLoc('Central');
    setRecvSelectedUnit(defUnit);
    setRecvVariantId('');
    setRecvQty('');
    setRecvCostPerUnit('');
    setRecvTaxAmount('0');
    setRecvOtherCharges('0');
    setRecvPaidAmount('');
    setRecvPaymentMode('CASH');
    setRecvInvoiceNo(`PINV-${100 + (store.purchases?.length || 0) + 1}`);
    setRecvDate(localTodayStr(0));
    setRecvLotNo('');
    setRecvNotes('');
    setInlineSupOpen(false);
    setInlineSupName('');
    setInlineSupPhone('');
    setProdModalOpen(true);
  };

  // Rotate purchase intent ONLY after a rejection once user edits payload; never rotate during outcome_unknown.
  const mastersPurSig = JSON.stringify({
    modalEntryMode,
    newStockMode,
    selectedExistingProdId,
    pCode,
    pName,
    recvVendorId,
    recvTargetLoc,
    recvSelectedUnit,
    recvVariantId,
    recvQty,
    recvCostPerUnit,
    recvTaxAmount,
    recvOtherCharges,
    recvPaidAmount,
    recvPaymentMode,
    recvInvoiceNo,
    recvDate,
    recvLotNo,
    recvNotes
  });

  useEffect(() => {
    if (mastersPurIntent.state === 'rejected' && mastersPurIntent.draftFields?.payloadSig && mastersPurIntent.draftFields.payloadSig !== mastersPurSig) {
      const prep = preparePurchaseIntentForEdit(mastersPurIntent);
      if (prep.allowed) {
        if (prep.supersededOperationId) void supersedeQueuedDeltaOp(prep.supersededOperationId);
        const updated = { ...prep.intent, draftFields: { ...(prep.intent.draftFields || {}), payloadSig: mastersPurSig } };
        savePurchaseIntent(updated);
        setMastersPurIntent(updated);
      }
    }
  }, [mastersPurSig, mastersPurIntent.state]);

  useEffect(() => {
    const syncTabIntent = () => {
      const latest = loadPurchaseIntent('masters_receiving');
      if (latest) {
        setMastersPurIntent(prev => {
          if (prev.intentInstanceId === latest.intentInstanceId && prev.generation === latest.generation && prev.state === latest.state) {
            return prev;
          }
          return latest;
        });
      } else {
        setMastersPurIntent(prev => {
          if (prev.state === 'queued' || prev.state === 'outcome_unknown' || prev.state === 'submitting') {
            return createFreshPurchaseIntent('masters_receiving', 'Masters');
          }
          return prev;
        });
      }
    };
    window.addEventListener('storage', syncTabIntent);
    window.addEventListener(PURCHASE_INTENT_CHANGED_EVENT, syncTabIntent);
    return () => {
      window.removeEventListener('storage', syncTabIntent);
      window.removeEventListener(PURCHASE_INTENT_CHANGED_EVENT, syncTabIntent);
    };
  }, []);

  const handleStartSeparateMastersPur = async () => {
    if (purSubmitting) return;
    const res = await startSeparatePurchaseFromQueuedIntent(
      'masters_receiving',
      'Masters',
      hasTrackedPendingDeltaOp
    );
    if (!res.ok || !res.intent) {
      onNotify({ type: 'warning', title: 'Cannot Start Separate Purchase', message: res.error || 'Original queued purchase is not safely tracked.' });
      return;
    }
    setMastersPurIntent(res.intent);
    setRecvInvoiceNo(`PINV-${100 + (store.purchases?.length || 0) + 2}`);
    setRecvLotNo('');
    setRecvNotes('');
    onNotify({
      type: 'info',
      title: 'Separate Purchase Ready',
      message: 'Previous offline submission remains safely queued for sync; new purchase identity allocated.'
    });
  };

  const handleReconcileMastersPur = async (action: 'verify_only' | 'verify_and_retry') => {
    if (purSubmitting) return;
    setPurSubmitting(true);
    try {
      if (action === 'verify_only') {
        try {
          const rec = await verifyDeltaOpReceipt(mastersPurIntent.operationId);
          if (rec.found) {
            markPurchaseIntentCommitted('masters_receiving', mastersPurIntent.intentInstanceId);
            const fresh = createFreshPurchaseIntent('masters_receiving', 'Masters');
            savePurchaseIntent(fresh);
            setMastersPurIntent(loadPurchaseIntent('masters_receiving') || fresh);
            onNotify({ type: 'success', title: 'Server Receipt Confirmed', message: 'The pending purchase was already committed by the server and synced.' });
            setProdModalOpen(false);
          } else {
            const stayQueued =
              mastersPurIntent.state === 'queued' &&
              hasTrackedPendingDeltaOp(mastersPurIntent.operationId) &&
              typeof navigator !== 'undefined' &&
              !navigator.onLine;
            const msg = rec.error || (stayQueued ? 'Device is still offline; purchase remains queued in outbox.' : 'Missing server receipt does not confirm rejection. Retry the exact operation safely or verify again.');
            const next: PurchaseIntentRecord = { ...mastersPurIntent, state: stayQueued ? 'queued' : 'outcome_unknown', lastError: msg };
            savePurchaseIntent(next);
            setMastersPurIntent(next);
            onNotify({
              type: 'warning',
              title: rec.error ? 'Session Verification Required' : stayQueued ? 'Still Queued Offline' : 'No Server Receipt Yet',
              message: rec.error || (stayQueued ? 'Connect to internet to verify or sync this purchase.' : 'Missing receipt does not mean rejected. Retry the exact operation safely.')
            });
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Receipt lookup failed';
          const stayQueued =
            mastersPurIntent.state === 'queued' &&
            hasTrackedPendingDeltaOp(mastersPurIntent.operationId) &&
            typeof navigator !== 'undefined' &&
            !navigator.onLine;
          const next: PurchaseIntentRecord = {
            ...mastersPurIntent,
            state: stayQueued ? 'queued' : 'outcome_unknown',
            lastError: stayQueued ? `Offline: ${errMsg}. Original purchase remains safely queued.` : `Receipt lookup failed: ${errMsg}. Uncertainty preserved.`
          };
          savePurchaseIntent(next);
          setMastersPurIntent(next);
          onNotify({ type: 'warning', title: stayQueued ? 'Still Queued Offline' : 'Receipt Lookup Failed', message: `${errMsg}. Original purchase intent remains locked.` });
        }
        return;
      }
      const outcome = await reconcileOrRetryDeltaOp(mastersPurIntent.operationId);
      if (outcome.ok) {
        markPurchaseIntentCommitted('masters_receiving', mastersPurIntent.intentInstanceId);
        const fresh = createFreshPurchaseIntent('masters_receiving', 'Masters');
        savePurchaseIntent(fresh);
        setMastersPurIntent(loadPurchaseIntent('masters_receiving') || fresh);
        onNotify({
          type: 'success',
          title: outcome.recoveredFromReceipt ? 'Server Commit Verified' : 'Purchase Reconciled & Saved',
          message: outcome.recoveredFromReceipt
            ? 'Previous submission was already saved on the server; store refreshed without duplicate.'
            : 'Exact pending purchase operation committed.'
        });
        setProdModalOpen(false);
      } else if (outcome.status === 'rejected') {
        const next: PurchaseIntentRecord = { ...mastersPurIntent, state: 'rejected', lastError: outcome.error };
        savePurchaseIntent(next);
        setMastersPurIntent(next);
        onNotify({ type: 'error', title: 'Server Rejected Purchase', message: outcome.error || 'Review fields and retry.' });
      } else if (outcome.status === 'auth_required') {
        const stayQueued = mastersPurIntent.state === 'queued' && hasTrackedPendingDeltaOp(mastersPurIntent.operationId);
        const next: PurchaseIntentRecord = { ...mastersPurIntent, state: stayQueued ? 'queued' : 'outcome_unknown', lastError: outcome.error };
        savePurchaseIntent(next);
        setMastersPurIntent(next);
        onNotify({ type: 'warning', title: 'Session Verification Required', message: outcome.error || 'Sign in with the owning account/shop session.' });
      } else {
        const stayQueued =
          outcome.status === 'queued' ||
          (mastersPurIntent.state === 'queued' &&
            hasTrackedPendingDeltaOp(mastersPurIntent.operationId) &&
            typeof navigator !== 'undefined' &&
            !navigator.onLine);
        const next: PurchaseIntentRecord = { ...mastersPurIntent, state: stayQueued ? 'queued' : 'outcome_unknown', lastError: outcome.error };
        savePurchaseIntent(next);
        setMastersPurIntent(next);
        onNotify({ type: 'warning', title: 'Still Pending Confirmation', message: outcome.error || 'Connection still unstable.' });
      }
    } finally {
      setPurSubmitting(false);
    }
  };

  const openEditProductModal = (p: AdminProduct) => {
    setModalEntryMode('new');
    setEditingProdId(p.id);
    setPCode(p.code);
    setPName(formatUnifiedProductName(p.name, p.tamilName));
    setTamilKbOpen(false);
    setPCategory(p.category);
    setPUnit(p.unit);
    setPBoxSize(String(p.boxSize || 1));
    setPPackContentUnit(p.packContentUnit || '');
    setPPurchasePrice(String(p.purchasePrice ?? 0));
    setPCentralStock(String(p.centralStock ?? 0));
    setPLowThresh(String(p.lowStockThreshold ?? 10));
    setPBarcode(p.barcode);
    setPHsnCode(p.hsnCode || '');
    setPTaxSlabId(p.taxSlabId || '');
    setPDefaultVendorId(p.defaultVendorId || '');
    setPVariants(p.variants ? p.variants.map(v => ({ ...v })) : []);
    setSizeDrafts({});
    setRateDrafts({});
    setExpandedSubRates({});
    setShowArchivedSubs(false);
    setNewStockMode('catalogue');
    setEditOpeningMode(false);
    setOpeningTargetLoc('Central');
    setOpeningQtyInput('');
    setOpeningCostInput(p.purchasePrice > 0 ? String(p.purchasePrice) : '');
    setOpeningDateInput(localTodayStr(0));
    setProdModalOpen(true);
  };

  const handleQuickCreateVendorInModal = async () => {
    const cleanName = inlineSupName.trim();
    if (!cleanName) {
      onNotify({ type: 'warning', title: 'Supplier Name Required', message: 'Enter supplier name before saving.' });
      return;
    }
    const created: AdminVendor = {
      id: `ven-${Date.now()}`,
      code: `SUP-${String(store.vendors.length + 1).padStart(2, '0')}`,
      name: cleanName,
      phone: inlineSupPhone.trim(),
      category: pCategory || categories[0]?.name || 'Groceries',
      totalPurchased: 0,
      totalPaid: 0,
      balanceDue: 0
    };
    const nextStore: AdminStoreData = { ...store, vendors: [...store.vendors, created] };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'upsert_vendor', { vendor: created });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    setPDefaultVendorId(created.id);
    setRecvVendorId(created.id);
    setInlineSupOpen(false);
    setInlineSupName('');
    setInlineSupPhone('');
    onNotify({ type: 'success', title: 'Supplier Added', message: `${created.name} saved to Supplier Masters.` });
  };

  const createEmptySubMaster = (
    usedCodes: Set<string>,
    usedBarcodes: Set<string>,
    overrides: Partial<ProductVariant> = {}
  ): ProductVariant => {
    const parentCode = pCode.trim() || 'ITEM';
    const sCode = generateUniqueSubMasterCode(usedCodes, parentCode);
    const baseCost = Math.max(0, Number(pPurchasePrice) || 0);
    const factor = roundFactorPrecision(Math.max(0.000001, Number(overrides.factorToBase) || 1));
    const suggestedRate = baseCost > 0 ? Number((baseCost * factor * 1.15).toFixed(2)) : 0;
    return {
      id: `var-new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      code: sCode,
      barcode: generateSubMasterBarcode(usedBarcodes, parentCode, sCode),
      label: overrides.label || `${pName.trim() || 'Item'} ${overrides.unit || pUnit}`.trim(),
      tamilLabel: overrides.tamilLabel || '',
      unit: overrides.unit || pUnit,
      factorToBase: factor,
      stockMode: 'master',
      archived: false,
      mrp: overrides.mrp ?? suggestedRate,
      rate: overrides.rate ?? suggestedRate,
      wholesaleRate: overrides.wholesaleRate ?? suggestedRate,
      branchRate: overrides.branchRate ?? suggestedRate,
      taxSlabId: overrides.taxSlabId || pTaxSlabId
    };
  };

  const collectCatalogCodesAndBarcodes = (excludeProductId: string | null) => {
    const usedCodes = new Set<string>();
    const usedBarcodes = new Set<string>();
    for (const prod of store.products) {
      if (prod.id === excludeProductId) continue;
      if (prod.code) usedCodes.add(prod.code.trim().toUpperCase());
      if (prod.barcode) usedBarcodes.add(prod.barcode.trim());
      for (const sv of prod.variants || []) {
        if (sv.code) usedCodes.add(sv.code.trim().toUpperCase());
        if (sv.barcode) usedBarcodes.add(sv.barcode.trim());
      }
    }
    return { usedCodes, usedBarcodes };
  };

  const finalizeSubMastersForSave = (list: ProductVariant[], parentCode: string): ProductVariant[] => {
    const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
    usedCodes.add(parentCode.trim().toUpperCase());
    if (pBarcode.trim()) usedBarcodes.add(pBarcode.trim());
    return list.map(v => {
      const codeUpper = (v.code || '').trim().toUpperCase();
      let finalCode = (v.code || '').trim();
      if (!finalCode || usedCodes.has(codeUpper)) {
        finalCode = generateUniqueSubMasterCode(usedCodes, parentCode);
      } else {
        usedCodes.add(codeUpper);
      }
      const rawBc = (v.barcode || '').trim();
      let finalBc = rawBc;
      if (!finalBc || usedBarcodes.has(finalBc)) {
        finalBc = generateSubMasterBarcode(usedBarcodes, parentCode, finalCode);
      } else {
        usedBarcodes.add(finalBc);
      }
      return {
        ...v,
        id: v.id.startsWith('var-new-') ? `var-${v.id.slice(8)}` : v.id,
        code: finalCode,
        barcode: finalBc,
        taxSlabId: pTaxSlabId,
        stockMode: 'master',
        archived: Boolean(v.archived),
        factorToBase: roundFactorPrecision(Math.max(0.000001, Number(v.factorToBase) || 1))
      };
    });
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();

    // ── EXISTING PRODUCT STOCK RECEIVING MODE ────────────────────────────────
    if (!editingProdId && modalEntryMode === 'existing') {
      if (purSubmitting || mastersPurIntent.state === 'submitting') return;
      if (mastersPurIntent.state === 'queued' || mastersPurIntent.state === 'outcome_unknown') {
        onNotify({
          type: 'warning',
          title: mastersPurIntent.state === 'queued' ? 'Purchase Queued Offline' : 'Pending Server Confirmation',
          message: 'Verify / sync the existing pending submission or start an explicit separate purchase before submitting again.'
        });
        return;
      }
      const targetProd = store.products.find(x => x.id === selectedExistingProdId);
      const targetVen = store.vendors.find(v => v.id === recvVendorId);
      if (!targetProd) {
        onNotify({ type: 'error', title: 'Select Existing Product', message: 'Choose a stored Master product before receiving stock.' });
        return;
      }
      if (!targetVen) {
        onNotify({ type: 'error', title: 'Select Supplier', message: 'Choose a valid supplier from Supplier Masters.' });
        return;
      }
      const preview = computePurchaseReceivingPreview({
        product: targetProd,
        vendor: targetVen,
        shops: store.shops,
        baseUnits: store.baseUnits,
        targetLocation: recvTargetLoc,
        qtyInput: recvQty,
        selectedUnit: recvSelectedUnit || targetProd.unit,
        variantId: recvVariantId,
        costPerSelectedUnitInput: recvCostPerUnit === '' ? 0 : recvCostPerUnit,
        taxAmountInput: recvTaxAmount,
        otherChargesInput: recvOtherCharges,
        paidAmountInput: recvPaidAmount === '' ? 0 : recvPaidAmount
      });
      if (!preview.ok) {
        onNotify({ type: 'error', title: 'Invalid Stock Receiving', message: preview.error || 'Verify receiving fields.' });
        return;
      }
      let activeIntent = mastersPurIntent;
      if (activeIntent.state !== 'draft') {
        const prep = preparePurchaseIntentForEdit(activeIntent);
        if (!prep.allowed) {
          onNotify({ type: 'warning', title: 'Verification Required', message: prep.reason || 'Verify existing submission first.' });
          return;
        }
        if (prep.supersededOperationId) void supersedeQueuedDeltaOp(prep.supersededOperationId);
        activeIntent = prep.intent;
      }
      const draftSnapshot = {
        modalEntryMode: 'existing',
        selectedExistingProdId,
        recvVendorId,
        recvTargetLoc,
        recvSelectedUnit,
        recvVariantId,
        recvQty,
        recvCostPerUnit,
        recvTaxAmount,
        recvOtherCharges,
        recvPaidAmount,
        recvPaymentMode,
        recvInvoiceNo,
        recvDate,
        recvLotNo,
        recvNotes,
        payloadSig: mastersPurSig
      };
      const submittingIntent: PurchaseIntentRecord = {
        ...activeIntent,
        productId: targetProd.id,
        createProduct: false,
        state: 'submitting',
        draftFields: draftSnapshot
      };
      const lockSave = await savePurchaseIntentLocked(submittingIntent, {
        expectedGeneration: activeIntent.generation,
        expectedInstanceId: activeIntent.intentInstanceId
      });
      if (!lockSave.ok || !lockSave.intent) {
        const refreshed = loadPurchaseIntent('masters_receiving');
        if (refreshed && lockSave.conflict) {
          setMastersPurIntent(refreshed);
        } else {
          setMastersPurIntent({
            ...submittingIntent,
            state: lockSave.conflict ? 'outcome_unknown' : 'storage_failed',
            lastError: lockSave.error || 'Multi-tab lock or local storage unavailable.'
          });
        }
        onNotify({ type: 'error', title: lockSave.conflict ? 'Multi-Tab Sync Conflict' : 'Local Storage Error', message: lockSave.error || 'Cannot persist purchase intent safely before submit.' });
        return;
      }
      const lockedSubmitting = lockSave.intent;
      setMastersPurIntent(lockedSubmitting);
      setPurSubmitting(true);
      try {
        const { nextStore, deltaAction, deltaPayload, purchase } = applyPurchaseReceivingToStore(store, {
          createProduct: false,
          product: targetProd,
          vendor: targetVen,
          preview,
          invoiceNo: recvInvoiceNo,
          date: recvDate,
          lotNo: recvLotNo,
          paymentMode: recvPaymentMode,
          notes: recvNotes,
          sourceScreen: 'Masters',
          purchaseId: activeIntent.purchaseId,
          operationId: activeIntent.operationId
        });
        if (onDeltaUpdate) {
          const res = await onDeltaUpdate(nextStore, deltaAction, deltaPayload);
          if (res?.status === 'outcome_unknown' || res?.status === 'auth_required') {
            const nextI: PurchaseIntentRecord = { ...lockedSubmitting, state: 'outcome_unknown', lastError: res.error };
            savePurchaseIntent(nextI);
            setMastersPurIntent(loadPurchaseIntent('masters_receiving') || nextI);
            return;
          }
          if (res?.status === 'rejected') {
            const nextI: PurchaseIntentRecord = { ...lockedSubmitting, state: 'rejected', lastError: res.error };
            savePurchaseIntent(nextI);
            setMastersPurIntent(loadPurchaseIntent('masters_receiving') || nextI);
            return;
          }
          if (res?.status === 'storage_failed') {
            const nextI: PurchaseIntentRecord = { ...lockedSubmitting, state: 'storage_failed', lastError: res.error };
            setMastersPurIntent(nextI);
            return;
          }
          if (res && !res.ok) return;
          if (res?.status === 'queued') {
            const queuedRec: PurchaseIntentRecord = { ...lockedSubmitting, state: 'queued', lastError: undefined };
            const qLock = await savePurchaseIntentLocked(queuedRec, {
              expectedGeneration: lockedSubmitting.generation,
              expectedInstanceId: lockedSubmitting.intentInstanceId
            });
            setMastersPurIntent(qLock.ok && qLock.intent ? qLock.intent : loadPurchaseIntent('masters_receiving') || queuedRec);
            onNotify({
              type: 'info',
              title: isEnglish ? 'Queued Offline (Locked Until Sync)' : 'ஆஃப்லைன் வரிசையில் சேமிக்கப்பட்டது',
              message: `Queued +${purchase.totalUnitsAdded} ${targetProd.unit} (${purchase.id}) under ${lockedSubmitting.operationId}; original identity preserved until reconciliation.`
            });
            return;
          }
        } else {
          onUpdateStore(nextStore);
        }
        markPurchaseIntentCommitted('masters_receiving', lockedSubmitting.intentInstanceId);
        const fresh = createFreshPurchaseIntent('masters_receiving', 'Masters');
        savePurchaseIntent(fresh);
        setMastersPurIntent(loadPurchaseIntent('masters_receiving') || fresh);
        onNotify({
          type: 'success',
          title: isEnglish ? 'Stock Received to Location' : 'சரக்கு சேர்க்கப்பட்டது',
          message: `+${purchase.totalUnitsAdded} ${targetProd.unit} of ${targetProd.name} received at ${preview.targetLocation === 'Central' ? 'HQ Warehouse' : (store.shops.find(s => s.id === preview.targetLocation)?.code || preview.targetLocation)} (${formatINR(purchase.totalAmount)}).`
        });
        setProdModalOpen(false);
      } finally {
        setPurSubmitting(false);
      }
      return;
    }

    if (!pName.trim() || !pCode.trim()) {
      onNotify({ type: 'error', title: 'Missing Product Details', message: 'Product Code and Name are required.' });
      return;
    }

    const trimmedCode = pCode.trim();
    const cleanName = pName.trim();
    const derivedTamil = extractTamilSegment(cleanName) || cleanName;
    const editingProdObj = editingProdId ? store.products.find(x => x.id === editingProdId) : undefined;
    const canApplyEditOpening = Boolean(
      editingProdObj &&
      editOpeningMode &&
      isUntouchedZeroStockProduct(store, editingProdObj)
    );
    const hqQty = editingProdId
      ? (canApplyEditOpening && openingTargetLoc === 'Central'
          ? Math.max(0, roundStock3(Number(openingQtyInput) || 0))
          : Number(editingProdObj?.centralStock ?? 0))
      : (newStockMode === 'opening' && openingTargetLoc === 'Central'
          ? Math.max(0, roundStock3(Number(openingQtyInput) || 0))
          : 0);
    const lowThresholdVal = pLowThresh.trim() === '' ? 10 : Math.max(0, Number(pLowThresh) || 0);
    const boxSizeVal = Math.max(1, Number(pBoxSize) || 1);
    const purchaseVal =
      ((!editingProdId && newStockMode === 'opening') || canApplyEditOpening) && openingCostInput.trim() !== ''
        ? Math.max(0, Number(openingCostInput) || 0)
        : Math.max(0, Number(pPurchasePrice) || 0);

    // Check explicit duplicate codes/barcodes BEFORE auto-filling blanks
    const effectiveCollisionEditId =
      !editingProdId && mastersPurIntent.state === 'rejected' && mastersPurIntent.createProduct && mastersPurIntent.productId
        ? mastersPurIntent.productId
        : editingProdId;
    const collisionCheck = validateCatalogCodeAndBarcodeCollisions({
      products: store.products,
      editingProdId: effectiveCollisionEditId,
      parentCode: trimmedCode,
      parentBarcode: pBarcode,
      variants: pVariants
    });
    if (!collisionCheck.ok) {
      onNotify({
        type: 'error',
        title: collisionCheck.title || 'Duplicate Product Code',
        message: collisionCheck.message || 'Code or barcode is already in use.'
      });
      return;
    }

    const cleanVariants = finalizeSubMastersForSave(pVariants, trimmedCode);
    const activeCleanVariants = cleanVariants.filter(v => !v.archived);

    if (!editingProdId && activeCleanVariants.length === 0) {
      onNotify({
        type: 'error',
        title: 'Add At Least 1 Sub-Master',
        message: 'Master items only track inventory. Add at least 1 sellable Sub-Master (e.g. Box / Piece) for Shop POS billing.'
      });
      return;
    }
    const invalidSub = activeCleanVariants.find(v => !v.label.trim() || Number(v.rate) <= 0);
    if (invalidSub) {
      onNotify({
        type: 'error',
        title: 'Complete Sub-Master Details',
        message: `Enter a valid Sub-Master Name and Rate 1 (> ₹0) for "${invalidSub.label || invalidSub.code}".`
      });
      return;
    }

    const packNorm = resolveNewProductPackNormalization({
      isEditing: Boolean(editingProdId),
      unit: pUnit,
      boxSize: boxSizeVal,
      centralStock: hqQty,
      purchasePrice: purchaseVal,
      lowStockThreshold: lowThresholdVal,
      variants: cleanVariants,
      packContentUnit: pPackContentUnit,
      baseUnits
    });
    const resolvedPackContentUnit = packNorm.resolvedContentUnit;
    const autoNormalizedPack = packNorm.willNormalize;
    const saveUnit = packNorm.unit;
    const saveHqQty = packNorm.centralStock;
    const savePurchaseVal = packNorm.purchasePrice;
    const saveLowThresh = packNorm.lowStockThreshold;
    const saveVariants = packNorm.variants;

    const existingProdObj = editingProdId ? store.products.find(x => x.id === editingProdId) : undefined;
    const compatRates = deriveMasterCompatibilityRates(saveVariants, existingProdObj);
    const rateVal = compatRates.rate;
    const wsVal = compatRates.wholesaleRate;
    const brVal = compatRates.branchRate;

    if (editingProdId) {
      const editOpenQtyNum = canApplyEditOpening ? roundStock3(Number(openingQtyInput)) : 0;
      if (canApplyEditOpening) {
        if (!Number.isFinite(editOpenQtyNum) || editOpenQtyNum <= 0) {
          onNotify({ type: 'error', title: 'Invalid Opening Quantity', message: 'Enter an Opening Stock quantity greater than 0.' });
          return;
        }
        const editDiscChk = validatePosSellingAndBaseQty(
          editOpenQtyNum,
          saveUnit,
          saveUnit,
          boxSizeVal,
          1,
          baseUnits,
          packNorm.baseUnitId,
          resolvedPackContentUnit
        );
        if (!editDiscChk.ok) {
          onNotify({ type: 'error', title: 'Invalid Opening Quantity', message: editDiscChk.error || 'Verify opening quantity.' });
          return;
        }
      }
      let updatedProd: AdminProduct | undefined;
      let floorAdjustedCount = 0;
      const nextProducts = store.products.map(p => {
        if (p.id !== editingProdId) return p;
        const keptShopStocks = { ...(p.shopStocks || {}) };
        if (canApplyEditOpening && openingTargetLoc !== 'Central') {
          keptShopStocks[openingTargetLoc] = editOpenQtyNum;
        } else if (autoNormalizedPack && p.unit.trim().toLowerCase() !== saveUnit.trim().toLowerCase()) {
          const priorBoxScale = Math.max(1, Number(p.boxSize) > 1 ? Number(p.boxSize) : boxSizeVal);
          for (const [sid, qtyVal] of Object.entries(keptShopStocks)) {
            keptShopStocks[sid] = roundStock3((qtyVal || 0) * priorBoxScale);
          }
        }
        const { nextShopRates, floorAdjustedCount: adjusted } = sanitizeShopRatesOnSave(
          p.shopRates,
          saveVariants,
          rateVal
        );
        floorAdjustedCount += adjusted;
        const matchedBaseUnit = (store.baseUnits || []).find(
          u => u.name.trim().toLowerCase() === saveUnit.trim().toLowerCase()
        );
        const prefVendor = store.vendors.find(v => v.id === pDefaultVendorId);
        const candidateForUomCheck: AdminProduct = {
          ...p,
          unit: saveUnit,
          baseUnitId: matchedBaseUnit?.id || p.baseUnitId,
          boxSize: boxSizeVal,
          packContentQty: boxSizeVal > 1 ? boxSizeVal : undefined,
          packContentUnit: !autoNormalizedPack ? resolvedPackContentUnit : undefined,
          variants: saveVariants
        };
        const ambigCheck = detectAmbiguousUomProduct(candidateForUomCheck, baseUnits);
        updatedProd = {
          ...p,
          code: trimmedCode,
          name: cleanName,
          tamilName: derivedTamil,
          category: pCategory,
          unit: saveUnit,
          baseUnitId: matchedBaseUnit?.id || p.baseUnitId,
          boxSize: boxSizeVal,
          packContentQty: boxSizeVal > 1 ? boxSizeVal : undefined,
          packContentUnit: !autoNormalizedPack ? resolvedPackContentUnit : undefined,
          uomConfigStatus: ambigCheck.isAmbiguous ? 'ambiguous_review' : 'resolved',
          uomConfigNote: ambigCheck.reasons.join('; ') || undefined,
          purchasePrice: savePurchaseVal,
          mrp: compatRates.mrp,
          rate: rateVal,
          wholesaleRate: wsVal,
          branchRate: brVal,
          centralStock: saveHqQty,
          currentStock: sumShopStocks(keptShopStocks),
          lowStockThreshold: saveLowThresh,
          barcode: pBarcode.trim() || p.barcode,
          hsnCode: pHsnCode.trim() || undefined,
          defaultVendorId: prefVendor?.id || undefined,
          defaultVendorName: prefVendor?.name || undefined,
          taxSlabId: pTaxSlabId,
          shopStocks: keptShopStocks,
          shopRates: nextShopRates,
          variants: saveVariants,
          extraRates: [
            { id: 'r1', label: 'Retail Rate', rate: rateVal, unitNote: `Per ${saveUnit}` },
            { id: 'r2', label: 'Wholesale Rate', rate: wsVal, unitNote: 'Wholesale Buyer' },
            { id: 'r3', label: 'Branch / Bulk', rate: brVal, unitNote: 'Bulk Pack' },
            ...p.extraRates.filter(r => !['r1', 'r2', 'r3'].includes(r.id))
          ]
        };
        return updatedProd;
      });
      const editOpenAttr =
        canApplyEditOpening && updatedProd
          ? buildOpeningStockBatchAndMovement({
              product: updatedProd,
              locationId: openingTargetLoc,
              qty: editOpenQtyNum,
              actor: 'ADMIN',
              dateIso: openingDateInput || localTodayStr(0)
            })
          : null;
      const nextStore: AdminStoreData = {
        ...store,
        products: nextProducts,
        ...(editOpenAttr
          ? {
              stockBatches: [editOpenAttr.batch, ...(store.stockBatches || [])],
              stockMovements: [editOpenAttr.movement, ...(store.stockMovements || [])]
            }
          : {})
      };
      if (onDeltaUpdate && updatedProd) {
        const res = await onDeltaUpdate(nextStore, 'upsert_product', {
          product: updatedProd,
          preserveShopStocks: !(canApplyEditOpening && openingTargetLoc !== 'Central') && !autoNormalizedPack,
          ...(canApplyEditOpening
            ? {
                recordOpeningStock: true,
                openingDate: openingDateInput || localTodayStr(0),
                ...(editOpenAttr ? { openingBatch: editOpenAttr.batch, openingMovement: editOpenAttr.movement } : {})
              }
            : {})
        });
        if (res && !res.ok) return;
      } else {
        onUpdateStore(nextStore);
      }
      setEditOpeningMode(false);
      onNotify({
        type: 'success',
        title: canApplyEditOpening ? 'Product Updated & Opening Stock Recorded' : 'Product Master Updated',
        message: canApplyEditOpening
          ? `${cleanName} (#${trimmedCode}) updated with ${editOpenQtyNum} ${saveUnit} Opening Stock at ${openingTargetLoc === 'Central' ? 'HQ Warehouse' : (store.shops.find(s => s.id === openingTargetLoc)?.code || openingTargetLoc)}.`
          : `${cleanName} (#${trimmedCode}) synced.${autoNormalizedPack ? ` Auto-normalized from ${pUnit} × ${boxSizeVal} for exact Box + Piece math.` : ''}${floorAdjustedCount > 0 ? ` Raised ${floorAdjustedCount} lower shop rate override(s) to HQ floor.` : ''}`
      });
    } else {
      const matchedNewBaseUnit = (store.baseUnits || []).find(
        u => u.name.trim().toLowerCase() === saveUnit.trim().toLowerCase()
      );
      const prefVendor = store.vendors.find(v => v.id === (newStockMode === 'purchase' ? (recvVendorId || pDefaultVendorId) : pDefaultVendorId));
      const openingShopStocks: Record<string, number> = {};
      let openingShopTotal = 0;
      if (newStockMode === 'opening') {
        const opQtyNum = Number(openingQtyInput);
        if (!Number.isFinite(opQtyNum) || opQtyNum <= 0) {
          onNotify({ type: 'error', title: 'Invalid Opening Quantity', message: 'Enter an Opening Stock quantity greater than 0 (or choose Catalogue Only).' });
          return;
        }
        const scaledOpQty = autoNormalizedPack ? roundStock3(opQtyNum * boxSizeVal) : roundStock3(opQtyNum);
        const openChk = validatePosSellingAndBaseQty(
          scaledOpQty,
          saveUnit,
          saveUnit,
          boxSizeVal,
          1,
          baseUnits,
          matchedNewBaseUnit?.id,
          !autoNormalizedPack ? resolvedPackContentUnit : undefined
        );
        if (!openChk.ok) {
          onNotify({ type: 'error', title: 'Invalid Opening Quantity', message: openChk.error || 'Verify opening stock quantity.' });
          return;
        }
        if (openingTargetLoc !== 'Central') {
          openingShopStocks[openingTargetLoc] = scaledOpQty;
          openingShopTotal = scaledOpQty;
        }
      }

      const draftUomObj: AdminProduct = {
        id: 'draft-new',
        code: pCode.trim(),
        name: cleanName,
        tamilName: derivedTamil,
        category: pCategory,
        unit: saveUnit,
        baseUnitId: matchedNewBaseUnit?.id,
        boxSize: boxSizeVal,
        packContentQty: boxSizeVal > 1 ? boxSizeVal : undefined,
        packContentUnit: !autoNormalizedPack ? resolvedPackContentUnit : undefined,
        purchasePrice: savePurchaseVal,
        mrp: compatRates.mrp,
        rate: rateVal,
        wholesaleRate: wsVal,
        branchRate: brVal,
        extraRates: [],
        currentStock: openingShopTotal,
        lowStockThreshold: saveLowThresh,
        centralStock: saveHqQty,
        shopStocks: openingShopStocks,
        barcode: pBarcode.trim() || `89010000${pCode.trim()}`,
        variants: saveVariants,
        lastSoldDaysAgo: 0
      };
      const newAmbigCheck = detectAmbiguousUomProduct(draftUomObj, baseUnits);
      const newProd: AdminProduct = {
        id: `prod-${Date.now()}`,
        code: pCode.trim(),
        name: cleanName,
        tamilName: derivedTamil,
        category: pCategory,
        unit: saveUnit,
        baseUnitId: matchedNewBaseUnit?.id,
        boxSize: boxSizeVal,
        packContentQty: boxSizeVal > 1 ? boxSizeVal : undefined,
        packContentUnit: !autoNormalizedPack ? resolvedPackContentUnit : undefined,
        uomConfigStatus: newAmbigCheck.isAmbiguous ? 'ambiguous_review' : 'resolved',
        uomConfigNote: newAmbigCheck.reasons.join('; ') || undefined,
        purchasePrice: savePurchaseVal,
        mrp: compatRates.mrp,
        rate: rateVal,
        wholesaleRate: wsVal,
        branchRate: brVal,
        extraRates: [
          { id: 'r1', label: 'Retail Rate', rate: rateVal, unitNote: `Per ${saveUnit}` },
          { id: 'r2', label: 'Wholesale Rate', rate: wsVal, unitNote: 'Wholesale Buyer' },
          { id: 'r3', label: 'Branch / Bulk', rate: brVal, unitNote: 'Bulk Pack' }
        ],
        currentStock: openingShopTotal,
        lowStockThreshold: saveLowThresh,
        centralStock: saveHqQty,
        shopStocks: openingShopStocks,
        shopRates: {},
        barcode: pBarcode.trim() || `89010000${pCode.trim()}`,
        hsnCode: pHsnCode.trim() || undefined,
        ...(prefVendor ? { defaultVendorId: prefVendor.id, defaultVendorName: prefVendor.name } : {}),
        taxSlabId: pTaxSlabId,
        variants: saveVariants,
        lastSoldDaysAgo: 0
      };

      if (newStockMode === 'purchase') {
        if (purSubmitting || mastersPurIntent.state === 'submitting') return;
        if (mastersPurIntent.state === 'queued' || mastersPurIntent.state === 'outcome_unknown') {
          onNotify({
            type: 'warning',
            title: mastersPurIntent.state === 'queued' ? 'Purchase Queued Offline' : 'Pending Server Confirmation',
            message: 'Verify / sync the existing pending submission or start an explicit separate purchase before submitting again.'
          });
          return;
        }
        const purVendor = store.vendors.find(v => v.id === recvVendorId);
        if (!purVendor) {
          onNotify({ type: 'error', title: 'Select Supplier', message: 'A valid supplier from Supplier Masters is required for Supplier Stock Receiving.' });
          return;
        }
        const mappedRecvVarId = recvVariantId.startsWith('var-new-') ? `var-${recvVariantId.slice(8)}` : recvVariantId;
        const matchedNewVar = mappedRecvVarId
          ? (newProd.variants || []).find(v => v.id === mappedRecvVarId && !v.archived)
          : undefined;
        const newRecvOpts = getReceivingUnitOptions(newProd, store.baseUnits);
        const hasCompatibleSelectedUnit = newRecvOpts.some(
          o => o.unit.toLowerCase() === (recvSelectedUnit || '').trim().toLowerCase()
        );
        const resolvedRecvUnit = matchedNewVar
          ? matchedNewVar.unit
          : (hasCompatibleSelectedUnit ? (recvSelectedUnit || newProd.unit) : newProd.unit);
        const preview = computePurchaseReceivingPreview({
          product: newProd,
          vendor: purVendor,
          shops: store.shops,
          baseUnits: store.baseUnits,
          targetLocation: recvTargetLoc,
          qtyInput: recvQty,
          selectedUnit: resolvedRecvUnit,
          variantId: matchedNewVar?.id || '',
          costPerSelectedUnitInput: recvCostPerUnit === '' ? 0 : recvCostPerUnit,
          taxAmountInput: recvTaxAmount,
          otherChargesInput: recvOtherCharges,
          paidAmountInput: recvPaidAmount === '' ? 0 : recvPaidAmount
        });
        if (!preview.ok) {
          onNotify({ type: 'error', title: 'Invalid Purchase Receiving', message: preview.error || 'Verify receiving details.' });
          return;
        }
        let activeIntent = mastersPurIntent;
        if (activeIntent.state !== 'draft') {
          const prep = preparePurchaseIntentForEdit(activeIntent);
          if (!prep.allowed) {
            onNotify({ type: 'warning', title: 'Verification Required', message: prep.reason || 'Verify existing submission first.' });
            return;
          }
          if (prep.supersededOperationId) void supersedeQueuedDeltaOp(prep.supersededOperationId);
          activeIntent = prep.intent;
        }
        const persistedProdId = activeIntent.draftFields?.newProdId
          ? String(activeIntent.draftFields.newProdId)
          : newProd.id;
        const stableNewProd = { ...newProd, id: persistedProdId };
        const submittingIntent: PurchaseIntentRecord = {
          ...activeIntent,
          productId: stableNewProd.id,
          createProduct: true,
          state: 'submitting',
          draftFields: {
            modalEntryMode: 'new',
            newStockMode: 'purchase',
            newProdId: stableNewProd.id,
            newProductDraft: {
              pCode: stableNewProd.code,
              pName: stableNewProd.name,
              pCategory: stableNewProd.category,
              pUnit: stableNewProd.unit,
              pBoxSize: String(stableNewProd.boxSize),
              pPackContentUnit: stableNewProd.packContentUnit || '',
              pPurchasePrice: String(stableNewProd.purchasePrice || ''),
              pLowThresh: String(stableNewProd.lowStockThreshold),
              pBarcode: stableNewProd.barcode || '',
              pHsnCode: stableNewProd.hsnCode || '',
              pTaxSlabId: stableNewProd.taxSlabId || '',
              pDefaultVendorId: stableNewProd.defaultVendorId || '',
              pVariants: saveVariants
            },
            recvVendorId,
            recvTargetLoc,
            recvSelectedUnit,
            recvVariantId,
            recvQty,
            recvCostPerUnit,
            recvTaxAmount,
            recvOtherCharges,
            recvPaidAmount,
            recvPaymentMode,
            recvInvoiceNo,
            recvDate,
            recvLotNo,
            recvNotes,
            payloadSig: mastersPurSig
          }
        };
        const lockNewSave = await savePurchaseIntentLocked(submittingIntent, {
          expectedGeneration: activeIntent.generation,
          expectedInstanceId: activeIntent.intentInstanceId
        });
        if (!lockNewSave.ok || !lockNewSave.intent) {
          const refreshed = loadPurchaseIntent('masters_receiving');
          if (refreshed && lockNewSave.conflict) {
            setMastersPurIntent(refreshed);
          } else {
            setMastersPurIntent({
              ...submittingIntent,
              state: lockNewSave.conflict ? 'outcome_unknown' : 'storage_failed',
              lastError: lockNewSave.error || 'Browser storage unavailable.'
            });
          }
          onNotify({ type: 'error', title: lockNewSave.conflict ? 'Multi-Tab Sync Conflict' : 'Local Storage Error', message: lockNewSave.error || 'Cannot persist purchase intent before submit.' });
          return;
        }
        setMastersPurIntent(lockNewSave.intent);
        setPurSubmitting(true);
        try {
          const { nextStore, deltaAction, deltaPayload, purchase } = applyPurchaseReceivingToStore(store, {
            createProduct: true,
            product: stableNewProd,
            vendor: purVendor,
            preview,
            invoiceNo: recvInvoiceNo,
            date: recvDate,
            lotNo: recvLotNo,
            paymentMode: recvPaymentMode,
            notes: recvNotes,
            sourceScreen: 'Masters',
            purchaseId: activeIntent.purchaseId,
            operationId: activeIntent.operationId
          });
          if (onDeltaUpdate) {
            const res = await onDeltaUpdate(nextStore, deltaAction, deltaPayload);
            if (res?.status === 'outcome_unknown' || res?.status === 'auth_required') {
              const nextI: PurchaseIntentRecord = { ...lockNewSave.intent, state: 'outcome_unknown', lastError: res.error };
              savePurchaseIntent(nextI);
              setMastersPurIntent(loadPurchaseIntent('masters_receiving') || nextI);
              return;
            }
            if (res?.status === 'rejected') {
              const nextI: PurchaseIntentRecord = { ...lockNewSave.intent, state: 'rejected', lastError: res.error };
              savePurchaseIntent(nextI);
              setMastersPurIntent(loadPurchaseIntent('masters_receiving') || nextI);
              return;
            }
            if (res?.status === 'storage_failed') {
              setMastersPurIntent({ ...lockNewSave.intent, state: 'storage_failed', lastError: res.error });
              return;
            }
            if (res && !res.ok) return;
            if (res?.status === 'queued') {
              const queuedRec: PurchaseIntentRecord = { ...lockNewSave.intent, state: 'queued', lastError: undefined };
              const qLock = await savePurchaseIntentLocked(queuedRec, {
                expectedGeneration: lockNewSave.intent.generation,
                expectedInstanceId: lockNewSave.intent.intentInstanceId
              });
              setMastersPurIntent(qLock.ok && qLock.intent ? qLock.intent : loadPurchaseIntent('masters_receiving') || queuedRec);
              onNotify({
                type: 'info',
                title: 'Queued Offline (Locked Until Sync)',
                message: `Queued ${stableNewProd.name} +${purchase.totalUnitsAdded} ${stableNewProd.unit} (${purchase.id}) under ${lockNewSave.intent.operationId}; original identity preserved until reconciliation.`
              });
              return;
            }
          } else {
            onUpdateStore(nextStore);
          }
          markPurchaseIntentCommitted('masters_receiving', lockNewSave.intent.intentInstanceId);
          const fresh = createFreshPurchaseIntent('masters_receiving', 'Masters');
          savePurchaseIntent(fresh);
          setMastersPurIntent(loadPurchaseIntent('masters_receiving') || fresh);
          onNotify({
            type: 'success',
            title: 'Product Created & Stock Received',
            message: `${stableNewProd.name} created and +${purchase.totalUnitsAdded} ${stableNewProd.unit} received (${formatINR(purchase.totalAmount)}).`
          });
        } finally {
          setPurSubmitting(false);
        }
      } else {
        const openingAttribution =
          newStockMode === 'opening'
            ? buildOpeningStockBatchAndMovement({
                product: newProd,
                locationId: openingTargetLoc,
                qty: openingTargetLoc === 'Central' ? saveHqQty : openingShopTotal,
                actor: 'ADMIN',
                dateIso: openingDateInput || localTodayStr(0)
              })
            : null;
        const nextStore: AdminStoreData = {
          ...store,
          products: [newProd, ...store.products],
          ...(openingAttribution
            ? {
                stockBatches: [openingAttribution.batch, ...(store.stockBatches || [])],
                stockMovements: [openingAttribution.movement, ...(store.stockMovements || [])]
              }
            : {})
        };
        let resStatus: string = 'committed';
        if (onDeltaUpdate) {
          const res = await onDeltaUpdate(nextStore, 'upsert_product', {
            product: newProd,
            operationId: `prod-${newProd.id}`,
            ...(newStockMode === 'opening'
              ? {
                  openingDate: openingDateInput || localTodayStr(0),
                  ...(openingAttribution ? { openingBatch: openingAttribution.batch, openingMovement: openingAttribution.movement } : {})
                }
              : {})
          });
          if (res && !res.ok) return;
          resStatus = res?.status || (res?.queued ? 'queued' : 'committed');
        } else {
          onUpdateStore(nextStore);
        }
        if (resStatus === 'committed') {
          const openingLabel =
            newStockMode === 'opening'
              ? (openingTargetLoc === 'Central'
                  ? ` with ${saveHqQty} ${newProd.unit} Opening Stock in HQ`
                  : ` with ${openingShopTotal} ${newProd.unit} Opening Stock at ${store.shops.find(s => s.id === openingTargetLoc)?.code || openingTargetLoc}`)
              : ' (Catalogue Only · 0 Stock)';
          onNotify({
            type: 'success',
            title: 'New Product Saved',
            message: `${newProd.name} created${openingLabel}.`
          });
        } else {
          onNotify({
            type: 'warning',
            title: resStatus === 'outcome_unknown' ? 'Product Saved Locally — Confirming Server' : 'Product Queued Offline',
            message: `${newProd.name} is saved locally and will sync when connection is ready.`
          });
        }
      }
    }
    setSizeDrafts({});
    setRateDrafts({});
    setProdModalOpen(false);
  };

  const handleAddCategory = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = catName.trim();
    if (!clean) return;
    if (editingCatId) {
      const oldCat = categories.find(c => c.id === editingCatId);
      const oldName = oldCat?.name;
      const updatedCat: AdminCategory = {
        id: editingCatId,
        code: oldCat?.code || `CAT-${String(categories.length + 1).padStart(2, '0')}`,
        name: clean,
        tamilName: catTamil.trim() || clean,
        description: catDesc.trim() || oldCat?.description || 'Custom product category'
      };
      const nextStore: AdminStoreData = {
        ...store,
        categories: categories.map(c => (c.id === editingCatId ? updatedCat : c)),
        products:
          oldName && oldName !== clean
            ? store.products.map(p => (p.category === oldName ? { ...p, category: clean } : p))
            : store.products
      };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'upsert_category', { category: updatedCat, oldName });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({ type: 'success', title: 'Category Updated', message: `${clean} saved.` });
      setEditingCatId(null);
    } else {
      const created: AdminCategory = {
        id: `cat-${Date.now()}`,
        code: `CAT-${String(categories.length + 1).padStart(2, '0')}`,
        name: clean,
        tamilName: catTamil.trim() || clean,
        description: catDesc.trim() || 'Custom product category'
      };
      const nextStore = { ...store, categories: [created, ...categories] };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'upsert_category', { category: created });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({ type: 'success', title: 'Category Added', message: `${created.name} is now available for products.` });
    }
    setCatName('');
    setCatTamil('');
    setCatDesc('');
  };

  const handleAddBaseUnit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = unitName.trim();
    if (!clean) return;
    if (
      baseUnits.some(
        u => u.name.toLowerCase() === clean.toLowerCase() && u.id !== editingUnitId
      )
    ) {
      onNotify({ type: 'error', title: 'Duplicate Base Unit', message: `"${clean}" already exists.` });
      return;
    }
    const parsedDefQty = Number(unitDefaultContentQty);
    const cleanDefQty = Number.isFinite(parsedDefQty) && parsedDefQty > 0 ? parsedDefQty : undefined;
    const cleanDefUnit = unitDefaultContentUnit.trim() || undefined;
    if (editingUnitId) {
      const targetUnit = baseUnits.find(u => u.id === editingUnitId);
      const oldName = targetUnit?.name;
      const inferred = inferUomMetadata(clean, targetUnit?.code);
      const resolvedSemantic = unitSemanticType === 'auto' ? (targetUnit?.semanticType || inferred.semanticType) : unitSemanticType;
      const nextUnits = baseUnits.map(u =>
        u.id === editingUnitId
          ? {
              ...u,
              name: clean,
              description: unitDesc.trim() || u.description,
              semanticType: resolvedSemantic,
              defaultContentQty: cleanDefQty,
              defaultContentUnit: cleanDefUnit
            }
          : u
      );
      const renamed = Boolean(oldName && oldName !== clean);
      const nextProducts = renamed
        ? store.products.map(p => ({
          ...p,
          baseUnitId: p.unit === oldName ? (targetUnit?.id || p.baseUnitId) : p.baseUnitId,
          unit: p.unit === oldName ? clean : p.unit,
          variants: (p.variants || []).map(v => (v.unit === oldName ? { ...v, unit: clean } : v))
        }))
        : store.products;
      const nextStore = { ...store, baseUnits: nextUnits, products: nextProducts };
      if (onDeltaUpdate && renamed) {
        const changedProds = nextProducts.filter((np, idx) => np !== store.products[idx]);
        onDeltaUpdate(nextStore, 'bulk_upsert_products', { products: changedProds, baseUnits: nextUnits });
      } else if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'save_erp_state', { erpState: { baseUnits: nextUnits } });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({ type: 'success', title: 'Base Unit Updated', message: `"${clean}" updated.` });
      setEditingUnitId(null);
    } else {
      const nextCode = `U-${String(baseUnits.length + 1).padStart(2, '0')}`;
      const inferred = inferUomMetadata(clean, nextCode);
      const resolvedSemantic = unitSemanticType === 'auto' ? inferred.semanticType : unitSemanticType;
      const created: AdminBaseUnit = {
        id: `unit-${Date.now()}`,
        code: nextCode,
        name: clean,
        description: unitDesc.trim() || 'Custom product unit',
        ...inferred,
        semanticType: resolvedSemantic,
        ...(cleanDefQty ? { defaultContentQty: cleanDefQty } : {}),
        ...(cleanDefUnit ? { defaultContentUnit: cleanDefUnit } : {})
      };
      const nextUnits = [...baseUnits, created];
      const nextStore = { ...store, baseUnits: nextUnits };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'save_erp_state', { erpState: { baseUnits: nextUnits } });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({ type: 'success', title: 'Base Unit Added', message: `"${clean}" is now available in the Base Unit dropdown.` });
    }
    setUnitName('');
    setUnitDesc('');
    setUnitSemanticType('auto');
    setUnitDefaultContentQty('');
    setUnitDefaultContentUnit('');
  };

  const handleAddSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supName.trim() || !supPhone.trim()) {
      onNotify({ type: 'error', title: 'Missing Supplier Info', message: 'Enter both Supplier Name and Phone Number.' });
      return;
    }
    if (editingSupId) {
      const oldVendor = store.vendors.find(v => v.id === editingSupId);
      const updatedVendor: AdminVendor = {
        ...(oldVendor || { id: editingSupId, code: '', totalPurchased: 0, totalPaid: 0, balanceDue: 0 }),
        name: supName.trim(),
        phone: supPhone.trim(),
        category: supCategory
      };
      const nextStore = {
        ...store,
        vendors: store.vendors.map(v => (v.id === editingSupId ? updatedVendor : v))
      };
      let resStatus = 'committed';
      if (onDeltaUpdate) {
        const res = await onDeltaUpdate(nextStore, 'upsert_vendor', { vendor: updatedVendor, operationId: `vend-upd-${updatedVendor.id}-${Date.now()}` });
        if (res && !res.ok) return;
        resStatus = res?.status || (res?.queued ? 'queued' : 'committed');
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({
        type: resStatus === 'committed' ? 'success' : 'warning',
        title: resStatus === 'committed' ? 'Supplier Updated' : 'Supplier Update Queued',
        message: resStatus === 'committed' ? `${supName.trim()} details saved.` : `${supName.trim()} saved locally; pending server confirmation.`
      });
      setEditingSupId(null);
    } else {
      const created: AdminVendor = {
        id: `v-${Date.now()}`,
        code: `SUP-${String(store.vendors.length + 1).padStart(2, '0')}`,
        name: supName.trim(),
        phone: supPhone.trim(),
        category: supCategory,
        totalPurchased: 0,
        totalPaid: 0,
        balanceDue: 0
      };
      const nextStore = { ...store, vendors: [created, ...store.vendors] };
      let resStatus = 'committed';
      if (onDeltaUpdate) {
        const res = await onDeltaUpdate(nextStore, 'upsert_vendor', { vendor: created, operationId: `vend-${created.id}` });
        if (res && !res.ok) return;
        resStatus = res?.status || (res?.queued ? 'queued' : 'committed');
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({
        type: resStatus === 'committed' ? 'success' : 'warning',
        title: resStatus === 'committed' ? 'Supplier Added' : 'Supplier Queued Locally',
        message: resStatus === 'committed'
          ? `${created.name} (${created.code}) added to Vendor Ledger.`
          : `${created.name} (${created.code}) saved locally; pending server confirmation.`
      });
    }
    setSupName('');
    setSupPhone('');
  };

  const handleAddTaxSlab = (e: React.FormEvent) => {
    e.preventDefault();
    if (!taxName.trim()) return;
    const cVal = Number(taxCgst) || 0;
    const sVal = Number(taxSgst) || 0;
    const ceVal = Number(taxCess) || 0;
    const totalPct = cVal + sVal + ceVal;
    const resolvedClassification: TaxClassification = totalPct > 0.0001
      ? 'TAXABLE'
      : (taxClass === 'TAXABLE' || taxClass === 'UNCLASSIFIED' ? 'EXEMPT' : taxClass);
    if (editingTaxId) {
      const updatedSlab: AdminTaxSlab = {
        id: editingTaxId,
        name: taxName.trim(),
        cgst: cVal,
        sgst: sVal,
        cess: ceVal,
        taxClassification: resolvedClassification
      };
      const nextStore = {
        ...store,
        taxSlabs: taxSlabs.map(t => (t.id === editingTaxId ? updatedSlab : t))
      };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'upsert_tax_slab', { taxSlab: updatedSlab });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({ type: 'success', title: 'GST Tax Slab Updated', message: `${taxName.trim()} saved.` });
      setEditingTaxId(null);
    } else {
      const created: AdminTaxSlab = {
        id: `TAX-${Date.now()}`,
        name: taxName.trim(),
        cgst: cVal,
        sgst: sVal,
        cess: ceVal,
        taxClassification: resolvedClassification
      };
      const nextStore = { ...store, taxSlabs: [...taxSlabs, created] };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'upsert_tax_slab', { taxSlab: created });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify({ type: 'success', title: 'GST Tax Slab Saved', message: `${created.name} added.` });
    }
    setTaxName('');
  };

  const persistErpSchemesUpdate = (nextStore: AdminStoreData) => {
    if (onDeltaUpdate) {
      onDeltaUpdate(nextStore, 'save_erp_state', {
        erpState: {
          purchaseOrders: nextStore.purchaseOrders || [],
          ewmBins: nextStore.ewmBins || [],
          stockBatches: nextStore.stockBatches || [],
          warehouseTasks: nextStore.warehouseTasks || [],
          salesOrders: nextStore.salesOrders || [],
          costCenters: nextStore.costCenters || [],
          journalEntries: nextStore.journalEntries || [],
          schemes: nextStore.schemes || [],
          loyaltyEarnPer100: nextStore.loyaltyEarnPer100 ?? 1
        }
      });
    } else {
      onUpdateStore(nextStore);
    }
  };

  const handleAddScheme = (e: React.FormEvent) => {
    e.preventDefault();
    if (!schemeName.trim()) {
      onNotify({ type: 'error', title: 'Offer Name Required', message: 'Enter a clear name for this supermarket offer.' });
      return;
    }
    const created: RetailSchemeRule = {
      id: `sch-${Date.now()}`,
      name: schemeName.trim(),
      type: schemeType,
      productCode: schemeType !== 'CATEGORY_PCT' ? schemeProductCode.trim() : undefined,
      category: schemeType === 'CATEGORY_PCT' ? schemeCategory : undefined,
      buyQty: schemeType === 'CATEGORY_PCT' ? undefined : Math.max(1, Number(schemeBuyQty) || 2),
      freeQty: schemeType === 'BUY_X_GET_Y' ? Math.max(1, Number(schemeFreeQty) || 1) : undefined,
      discountPct: schemeType !== 'BUY_X_GET_Y' ? Math.max(0.5, Number(schemeDiscountPct) || 5) : undefined,
      active: true
    };
    persistErpSchemesUpdate({
      ...store,
      schemes: [created, ...(store.schemes || [])]
    });
    setSchemeName('');
    onNotify({ type: 'success', title: 'Offer Activated', message: `"${created.name}" is now live on Shop POS counters.` });
  };

  const handleSaveLoyaltySetting = () => {
    const rate = Math.max(0, Number(loyaltyEarnInput) || 0);
    persistErpSchemesUpdate({ ...store, loyaltyEarnPer100: rate });
    onNotify({ type: 'success', title: 'Loyalty Rule Updated', message: `Customers will earn ${rate} point(s) per ₹100 spent.` });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Sub-Navigation Card */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{isEnglish ? 'Masters Administration' : 'முதன்மை நிர்வாகம்'}</h2>
            <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)' }}>
              {isEnglish ? 'All changes made here sync directly to Shop POS terminals (`SHOP1`)' : 'இங்கு செய்யப்படும் மாற்றங்கள் நேரடியாக கடை POS-க்கு ஒத்திசைக்கும் (`SHOP1`)'}
            </div>
          </div>
          {subTab === 'products' && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {(mastersPurIntent.state === 'queued' || mastersPurIntent.state === 'outcome_unknown') && (
                <button
                  type="button"
                  className="bb-btn-outline"
                  style={{ borderColor: 'var(--bb-status-amber)', color: 'var(--bb-status-amber)' }}
                  onClick={openNewProductModal}
                >
                  {mastersPurIntent.state === 'queued'
                    ? `Queued Purchase (${mastersPurIntent.purchaseId})`
                    : `Pending Purchase (${mastersPurIntent.purchaseId})`}
                </button>
              )}
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => setImportModalOpen(true)}
              >
                <FileSpreadsheet size={15} /> {isEnglish ? 'Import Excel / CSV' : 'Excel / CSV இறக்குமதி'}
              </button>
              <button className="bb-btn-primary" onClick={openNewProductModal}>
                <Plus size={15} /> {isEnglish ? 'Add Product / Receive Stock' : 'பொருள் சேர் / சரக்கு பெறுக'}
              </button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {[
            { id: 'products', label: isEnglish ? `Products & Sub-Masters (${store.products.length})` : `பொருட்கள் & துணை-பட்டியல் (${store.products.length})`, icon: <PackagePlus size={14} /> },
            { id: 'shop_pricing', label: isEnglish ? 'Shop-Wise Pricing' : 'கடை வாரியான விலை', icon: <Edit3 size={14} /> },
            { id: 'categories', label: isEnglish ? `Categories (${categories.length})` : `பிரிவுகள் (${categories.length})`, icon: <Tags size={14} /> },
            { id: 'base_units', label: isEnglish ? `Base Units (${baseUnits.length})` : `அலகுகள் (${baseUnits.length})`, icon: <Scale size={14} /> },
            { id: 'suppliers', label: isEnglish ? `Suppliers (${store.vendors.length})` : `சப்ளையர்கள் (${store.vendors.length})`, icon: <Truck size={14} /> },
            { id: 'taxes', label: isEnglish ? `GST Tax Slabs (${taxSlabs.length})` : `GST வரி பிரிவுகள் (${taxSlabs.length})`, icon: <Percent size={14} /> },
            { id: 'schemes', label: isEnglish ? `Offers & Loyalty (${(store.schemes || []).length})` : `சலுகைகள் & புள்ளிகள் (${(store.schemes || []).length})`, icon: <Gift size={14} /> }
          ].map(t => (
            <button
              key={t.id}
              className={subTab === t.id ? 'bb-btn-primary' : 'bb-btn-outline'}
              onClick={() => setSubTab(t.id as typeof subTab)}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: PRODUCTS MASTER & BARCODE STICKERS */}
      {subTab === 'products' && (() => {
        const ambiguousProducts = store.products
          .map(p => ({ prod: p, check: detectAmbiguousUomProduct(p, baseUnits) }))
          .filter(x => x.check.isAmbiguous);
        return (
        <div className="bb-card">
          {ambiguousProducts.length > 0 && (
            <div className="bb-banner-amber" style={{ padding: '10px 12px', borderRadius: 8, fontSize: 12, marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>{isEnglish ? 'UOM Configuration Review Recommended:' : 'அலகு (UOM) சரிபார்ப்பு:'}</strong>{' '}
                {ambiguousProducts.length} product(s) have ambiguous packaging/content conversions (existing stock &amp; historical invoices remain untouched). Review:{' '}
                {ambiguousProducts.slice(0, 3).map(x => `#${x.prod.code} ${x.prod.name}`).join(', ')}
              </div>
              <button
                type="button"
                className="bb-btn-outline"
                style={{ padding: '4px 10px', fontSize: 11.5 }}
                onClick={() => openEditProductModal(ambiguousProducts[0].prod)}
              >
                {isEnglish ? 'Review First Item' : 'முதல் பொருளைச் சரிபார்'}
              </button>
            </div>
          )}
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Master Inventory Item' : 'முதன்மை பொருள் (கிடங்கு)'}</th>
                <th>{isEnglish ? 'Category' : 'பிரிவு'}</th>
                <th>{isEnglish ? 'Master Cost' : 'அடக்க விலை'}</th>
                <th>{isEnglish ? 'POS Sub-Masters & Rates' : 'POS துணை-பொருட்கள் & விலைகள்'}</th>
                <th>{isEnglish ? 'HQ Stock' : 'தலைமை இருப்பு'}</th>
                <th>{isEnglish ? 'All Shop Stock' : 'அனைத்து கடை இருப்பு'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {filteredProducts.map(p => {
                const allShopQty = sumShopStocks(p.shopStocks);
                const activeSubs = (p.variants || []).filter(v => !v.archived);
                const activeSubCount = activeSubs.length;
                return (
                  <tr key={p.id}>
                    <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>#{p.code}</td>
                    <td>
                      <div style={{ fontWeight: 700, fontFamily: "'Noto Sans Tamil', sans-serif" }}>
                        {formatUnifiedProductName(p.name, p.tamilName)}
                        {activeSubCount > 0 ? (
                          <span className="bb-badge bb-badge-info" style={{ marginLeft: 6, fontSize: 10.5, padding: '1px 6px' }}>
                            {activeSubCount} POS SKU{activeSubCount > 1 ? 's' : ''}
                          </span>
                        ) : (
                          <span className="bb-badge bb-badge-neutral" style={{ marginLeft: 6, fontSize: 10, padding: '1px 6px' }}>
                            Legacy Direct
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{p.barcode}</div>
                    </td>
                    <td>{p.category}</td>
                    <td>{p.purchasePrice > 0 ? formatINR(p.purchasePrice) : <span style={{ color: 'var(--bb-text-muted)' }}>—</span>}</td>
                    <td>
                      {activeSubCount > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11.5 }}>
                          {activeSubs.slice(0, 2).map(sv => (
                            <div key={sv.id}>
                              <strong style={{ color: 'var(--bb-accent-link)' }}>{sv.label}</strong>
                              <span style={{ color: 'var(--bb-text-muted)' }}> · MRP {formatINR(sv.mrp)} · </span>
                              <strong>{formatINR(sv.rate)}</strong>
                            </div>
                          ))}
                          {activeSubCount > 2 && (
                            <span style={{ fontSize: 10.5, color: 'var(--bb-text-muted)' }}>+{activeSubCount - 2} more sub-masters</span>
                          )}
                        </div>
                      ) : (
                        <>
                          <span style={{ color: 'var(--bb-text-muted)', fontSize: 11.5 }}>MRP {formatINR(p.mrp)} · </span>
                          <strong>{formatINR(p.rate)}</strong>
                        </>
                      )}
                    </td>
                    <td style={{ fontWeight: 700, color: p.centralStock <= p.lowStockThreshold ? 'var(--bb-status-amber)' : 'var(--bb-text-primary)' }}>
                      {(() => {
                        const fam = getUomFamily(p.unit, baseUnits, p.baseUnitId, p.unit);
                        const packLabel = isPackContainerUnit(p.unit, baseUnits, p.baseUnitId) ? p.unit : fam === 'weight' ? 'Bag' : fam === 'volume' ? 'Can' : 'Box';
                        const contentLbl = resolveDefaultPackContentUnit(p.unit, p.packContentUnit, baseUnits, p.baseUnitId);
                        const fmt = formatPackAndPiecesBreakdown(p.centralStock, p.unit, p.boxSize, packLabel, contentLbl);
                        return (
                          <>
                            <div>{fmt.primary}</div>
                            {fmt.breakdown && <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--bb-text-muted)' }}>{fmt.breakdown}</div>}
                          </>
                        );
                      })()}
                    </td>
                    <td style={{ fontWeight: 700, color: 'var(--bb-status-teal)' }}>
                      {(() => {
                        const fam = getUomFamily(p.unit, baseUnits, p.baseUnitId, p.unit);
                        const packLabel = isPackContainerUnit(p.unit, baseUnits, p.baseUnitId) ? p.unit : fam === 'weight' ? 'Bag' : fam === 'volume' ? 'Can' : 'Box';
                        const contentLbl = resolveDefaultPackContentUnit(p.unit, p.packContentUnit, baseUnits, p.baseUnitId);
                        const fmt = formatPackAndPiecesBreakdown(allShopQty, p.unit, p.boxSize, packLabel, contentLbl);
                        return (
                          <>
                            <div>{fmt.primary}</div>
                            {fmt.breakdown && <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--bb-text-muted)' }}>{fmt.breakdown}</div>}
                          </>
                        );
                      })()}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          className="bb-btn-outline"
                          style={{ padding: '4px 9px', fontSize: 11.5 }}
                          onClick={() => openEditProductModal(p)}
                        >
                          <Edit3 size={12} /> {isEnglish ? 'Edit' : 'திருத்து'}
                        </button>
                        <button
                          className="bb-btn-outline"
                          style={{ padding: '4px 9px', fontSize: 11.5 }}
                          onClick={() => {
                            setBarcodeProd(p);
                            const firstSub = (p.variants || []).find(v => !v.archived);
                            setBarcodeVariantId(firstSub ? firstSub.id : '__parent__');
                          }}
                        >
                          <Barcode size={12} /> {isEnglish ? 'Label' : 'லேபல்'}
                        </button>
                        <button
                          className="bb-btn-outline bb-btn-danger-outline"
                          style={{ padding: '4px 8px', fontSize: 11.5 }}
                          title="Delete product"
                          onClick={() => {
                            const removeProd = () => {
                              const nextStore = { ...store, products: store.products.filter(x => x.id !== p.id) };
                              if (onDeltaUpdate) {
                                onDeltaUpdate(nextStore, 'delete_product', { code: p.code, id: p.id });
                              } else {
                                onUpdateStore(nextStore);
                              }
                              onNotify({ type: 'info', title: 'Product Removed', message: `${p.name} (#${p.code}) deleted from catalog.` });
                            };
                            if (onConfirm) {
                              onConfirm({
                                title: `Delete Product "${p.name}"?`,
                                message: `Remove #${p.code} (${p.name}) from Master Catalog and Shop POS?`,
                                confirmLabel: 'Delete Product',
                                danger: true,
                                onConfirm: removeProd
                              });
                            } else {
                              removeProd();
                            }
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        );
      })()}

      {/* TAB 1B: SHOP-WISE PER-SUB-MASTER PRICING */}
      {subTab === 'shop_pricing' && (
        <div className="bb-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
            <div>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                {isEnglish ? 'Shop-Wise Custom Pricing (Per Product & Sub-Master)' : 'கடை வாரியான விலை நிர்ணயம்'}
              </h3>
              <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                {isEnglish
                  ? 'Shop selling prices default to HQ Master Rate and cannot be set lower than HQ Master Base Price.'
                  : 'கடை விற்பனை விலை தலைமை விலையை விட குறைவாக இருக்கக் கூடாது.'}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 700 }}>{isEnglish ? 'Select Shop:' : 'கடை:'}</span>
              <select
                value={pricingShopId}
                onChange={e => setPricingShopId(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13, fontWeight: 600 }}
              >
                {store.shops.map(sh => (
                  <option key={sh.id} value={sh.id}>{sh.code} — {sh.name}</option>
                ))}
              </select>
            </div>
          </div>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Product / Sub-Master Name' : 'பொருள் / துணைப் பெயர்'}</th>
                <th>{isEnglish ? 'Shop Stock' : 'கடை இருப்பு'}</th>
                <th>{isEnglish ? 'HQ Base Price' : 'தலைமை விலை'}</th>
                <th>{isEnglish ? 'Active Shop Price (₹)' : 'கடை விலை (₹)'}</th>
                <th>{isEnglish ? 'Save' : 'சேமி'}</th>
              </tr>
            </thead>
            <tbody>
              {filteredProducts.flatMap(p => {
                const shopQty = roundStock3(p.shopStocks?.[pricingShopId] ?? 0);
                const activeSubs = (p.variants || []).filter(v => !v.archived);
                const entries: { keyId: string; code: string; title: string; hqRate: number }[] =
                  activeSubs.length > 0
                    ? activeSubs.map(v => ({
                      keyId: v.id,
                      code: v.code || p.code,
                      title: `${p.name} → ${v.label} (${v.unit})`,
                      hqRate: v.rate
                    }))
                    : [{ keyId: '__base__', code: p.code, title: `${p.name} (Legacy Direct ${p.unit})`, hqRate: p.rate }];
                return entries.map(item => {
                  const draftKey = `${pricingShopId}::${p.id}::${item.keyId}::${item.hqRate}`;
                  const activeShopRate = resolveShopSubMasterRate(p, pricingShopId, item.keyId);
                  const draftVal = shopPriceDrafts[draftKey] ?? String(activeShopRate);
                  const isCustom = activeShopRate > item.hqRate;
                  return (
                    <tr key={draftKey}>
                      <td style={{ fontWeight: 700, color: item.keyId === '__base__' ? 'var(--bb-accent-link)' : 'var(--bb-status-teal)' }}>
                        #{item.code}
                      </td>
                      <td style={{ fontWeight: item.keyId === '__base__' ? 700 : 500 }}>{item.title}</td>
                      <td>{shopQty} {p.unit}</td>
                      <td style={{ fontWeight: 700 }}>{formatINR(item.hqRate)}</td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="number"
                            step="0.01"
                            min={item.hqRate}
                            value={draftVal}
                            onChange={e => setShopPriceDrafts(prev => ({ ...prev, [draftKey]: e.target.value }))}
                            style={{ width: 96, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)', fontWeight: 700 }}
                          />
                          {isCustom && (
                            <span className="bb-badge bb-badge-amber" style={{ fontSize: 10.5 }}>
                              +{formatINR(activeShopRate - item.hqRate)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="bb-btn-primary"
                          style={{ padding: '5px 10px', fontSize: 12 }}
                          onClick={async () => {
                            const check = validateShopRateOverride(p, pricingShopId, item.keyId, Number(draftVal));
                            if (!check.ok) {
                              onNotify({ type: 'error', title: 'Minimum Price Floor', message: check.error });
                              setShopPriceDrafts(prev => ({ ...prev, [draftKey]: String(item.hqRate) }));
                              return;
                            }
                            const nextShopRates = {
                              ...(p.shopRates || {}),
                              [pricingShopId]: {
                                ...(p.shopRates?.[pricingShopId] || {}),
                                [item.keyId]: check.rate
                              }
                            };
                            const updatedProd = { ...p, shopRates: nextShopRates };
                            const nextStore = {
                              ...store,
                              products: store.products.map(pr => (pr.id === p.id ? updatedProd : pr))
                            };
                            if (onDeltaUpdate) {
                              const res = await onDeltaUpdate(nextStore, 'upsert_shop_rates', {
                                productId: p.id,
                                shopRates: { [pricingShopId]: { [item.keyId]: check.rate } }
                              });
                              if (res && !res.ok) return;
                            } else {
                              onUpdateStore(nextStore);
                            }
                            onNotify({
                              type: 'success',
                              title: 'Shop Price Saved',
                              message: `${item.title} set to ${formatINR(check.rate)} (HQ Base: ${formatINR(item.hqRate)}).`
                            });
                          }}
                        >
                          {isEnglish ? 'Save' : 'சேமி'}
                        </button>
                      </td>
                    </tr>
                  );
                });
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 2: PRODUCT CATEGORIES */}
      {subTab === 'categories' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Product Category Master' : 'பொருள் பிரிவு பட்டியல்'}</h3>
          <form onSubmit={handleAddCategory} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={catName}
              onChange={e => setCatName(e.target.value)}
              placeholder={isEnglish ? 'Category Name (e.g. Oils & Ghee)' : 'பிரிவு பெயர் (எ.கா. எண்ணெய் & நெய்)'}
              style={{ flex: 1.5, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              value={catTamil}
              onChange={e => setCatTamil(e.target.value)}
              placeholder={isEnglish ? 'Tamil Name (எண்ணெய் & நெய்)' : 'தமிழ் பெயர்'}
              style={{ flex: 1.5, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              value={catDesc}
              onChange={e => setCatDesc(e.target.value)}
              placeholder={isEnglish ? 'Description' : 'விளக்கம்'}
              style={{ flex: 2, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingCatId ? (isEnglish ? 'Update Category' : 'பிரிவைப் புதுப்பி') : (isEnglish ? 'Add Category' : 'பிரிவு சேர்')}
            </button>
            {editingCatId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingCatId(null);
                  setCatName('');
                  setCatTamil('');
                  setCatDesc('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Category Name' : 'பிரிவு பெயர்'}</th>
                <th>{isEnglish ? 'Tamil Name' : 'தமிழ் பெயர்'}</th>
                <th>{isEnglish ? 'Description' : 'விளக்கம்'}</th>
                <th>{isEnglish ? 'Action' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {categories.map(c => (
                <tr key={c.id}>
                  <td style={{ fontWeight: 700 }}>{c.code}</td>
                  <td style={{ fontWeight: 600 }}>{c.name}</td>
                  <td>{c.tamilName}</td>
                  <td style={{ color: 'var(--bb-text-muted)' }}>{c.description}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingCatId(c.id);
                          setCatName(c.name);
                          setCatTamil(c.tamilName);
                          setCatDesc(c.description);
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          const removeCat = () => {
                            const nextStore = { ...store, categories: categories.filter(x => x.id !== c.id) };
                            if (onDeltaUpdate) {
                              void onDeltaUpdate(nextStore, 'delete_category', { code: c.code });
                            } else {
                              onUpdateStore(nextStore);
                            }
                            onNotify({ type: 'info', title: 'Category Removed', message: `${c.name} (${c.code}) was removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Remove Category "${c.name}"?`,
                              message: 'Products currently assigned to this category will keep their text label, but the category will no longer appear in dropdowns.',
                              confirmLabel: 'Remove Category',
                              danger: true,
                              onConfirm: removeCat
                            });
                          } else {
                            removeCat();
                          }
                        }}
                      >
                        <Trash2 size={12} /> Remove
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 2B: BASE UNIT MASTER */}
      {subTab === 'base_units' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>
            {isEnglish ? 'Base Unit (UOM) Master' : 'அடிப்படை அலகு (UOM) பட்டியல்'}
          </h3>
          <form onSubmit={handleAddBaseUnit} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={unitName}
              onChange={e => setUnitName(e.target.value)}
              placeholder={isEnglish ? 'Unit Name / Symbol (e.g. Tin, Tray, Carton, Kg)' : 'அலகு பெயர் (எ.கா. Tin, Tray, Kg)'}
              style={{ flex: 1.3, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <select
              value={unitSemanticType}
              onChange={e => setUnitSemanticType(e.target.value as typeof unitSemanticType)}
              style={{ minWidth: 135, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
              title="Mathematical UOM behavior"
            >
              <option value="auto">{isEnglish ? 'Auto Semantic' : 'தானியங்கி வகை'}</option>
              <option value="count">{isEnglish ? 'Count (Discrete)' : 'எண்ணிக்கை'}</option>
              <option value="weight">{isEnglish ? 'Weight (Kg / g)' : 'எடை (Kg / g)'}</option>
              <option value="volume">{isEnglish ? 'Volume (L / ml)' : 'அளவு (L / ml)'}</option>
              <option value="pack">{isEnglish ? 'Packaging Container' : 'பேக் / பெட்டி'}</option>
            </select>
            <input
              value={unitDesc}
              onChange={e => setUnitDesc(e.target.value)}
              placeholder={isEnglish ? 'Description (e.g. 15 Kg Oil Tin)' : 'விளக்கம்'}
              style={{ flex: 1.5, minWidth: 170, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              type="number"
              min="0"
              step="0.001"
              value={unitDefaultContentQty}
              onChange={e => setUnitDefaultContentQty(e.target.value)}
              placeholder={isEnglish ? 'Default Pack Qty' : 'அளவு'}
              style={{ width: 120, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
              title="Optional default contents per pack (e.g. 15)"
            />
            <select
              value={unitDefaultContentUnit}
              onChange={e => setUnitDefaultContentUnit(e.target.value)}
              style={{ minWidth: 115, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
              title="Optional default content unit (e.g. Kg, L, Pcs)"
            >
              <option value="">{isEnglish ? 'Content Unit' : 'உள்ளடக்க அலகு'}</option>
              {getUomContentUnitOptions(baseUnits).map(cu => (
                <option key={cu} value={cu}>{cu}</option>
              ))}
            </select>
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingUnitId ? (isEnglish ? 'Update Base Unit' : 'அலகைப் புதுப்பி') : (isEnglish ? 'Add Base Unit' : 'அலகு சேர்')}
            </button>
            {editingUnitId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingUnitId(null);
                  setUnitName('');
                  setUnitDesc('');
                  setUnitSemanticType('auto');
                  setUnitDefaultContentQty('');
                  setUnitDefaultContentUnit('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Base Unit Name' : 'அலகு பெயர்'}</th>
                <th>{isEnglish ? 'Type / Default Content' : 'வகை / இயல்பு உள்ளடக்கம்'}</th>
                <th>{isEnglish ? 'Description' : 'விளக்கம்'}</th>
                <th>{isEnglish ? 'Action' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {baseUnits.map(u => {
                const effSem = u.semanticType || inferUomMetadata(u.name, u.code).semanticType;
                return (
                <tr key={u.id}>
                  <td style={{ fontWeight: 700 }}>{u.code}</td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{u.name}</td>
                  <td style={{ fontSize: 12 }}>
                    <span className="bb-badge bb-badge-neutral">{effSem}</span>
                    {u.defaultContentQty && u.defaultContentUnit && (
                      <span style={{ marginLeft: 6, color: 'var(--bb-text-muted)' }}>
                        (1 = {u.defaultContentQty} {u.defaultContentUnit})
                      </span>
                    )}
                  </td>
                  <td style={{ color: 'var(--bb-text-muted)' }}>{u.description}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingUnitId(u.id);
                          setUnitName(u.name);
                          setUnitDesc(u.description);
                          setUnitSemanticType(u.semanticType || 'auto');
                          setUnitDefaultContentQty(u.defaultContentQty ? String(u.defaultContentQty) : '');
                          setUnitDefaultContentUnit(u.defaultContentUnit || '');
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          if (baseUnits.length <= 1) {
                            onNotify({ type: 'error', title: 'Cannot Remove Last Unit', message: 'At least one base unit is required.' });
                            return;
                          }
                          const removeUnit = () => {
                            const nextUnits = baseUnits.filter(x => x.id !== u.id);
                            const nextStore = { ...store, baseUnits: nextUnits };
                            if (onDeltaUpdate) {
                              void onDeltaUpdate(nextStore, 'save_erp_state', { erpState: { baseUnits: nextUnits } });
                            } else {
                              onUpdateStore(nextStore);
                            }
                            onNotify({ type: 'info', title: 'Base Unit Removed', message: `"${u.name}" (${u.code}) was removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Remove Base Unit "${u.name}"?`,
                              message: 'Existing products keep their current unit text, but this unit will no longer appear in the dropdown.',
                              confirmLabel: 'Remove Unit',
                              danger: true,
                              onConfirm: removeUnit
                            });
                          } else {
                            removeUnit();
                          }
                        }}
                      >
                        <Trash2 size={12} /> Remove
                      </button>
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 3: SUPPLIERS / VENDORS */}
      {subTab === 'suppliers' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Supplier / Vendor Master' : 'சப்ளையர் / விற்பனையாளர் பட்டியல்'}</h3>
          <form onSubmit={handleAddSupplier} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={supName}
              onChange={e => setSupName(e.target.value)}
              placeholder={isEnglish ? 'Supplier Business Name' : 'சப்ளையர் வணிகப் பெயர்'}
              style={{ flex: 2, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input
              value={supPhone}
              onChange={e => setSupPhone(e.target.value)}
              placeholder={isEnglish ? 'Phone Number' : 'தொலைபேசி எண்'}
              style={{ flex: 1, minWidth: 140, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <select
              value={supCategory}
              onChange={e => setSupCategory(e.target.value)}
              style={{ flex: 1, minWidth: 160, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            >
              {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingSupId ? (isEnglish ? 'Update Supplier' : 'சப்ளையரைப் புதுப்பி') : (isEnglish ? 'Add Supplier' : 'சப்ளையர் சேர்')}
            </button>
            {editingSupId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingSupId(null);
                  setSupName('');
                  setSupPhone('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Code' : 'எண்'}</th>
                <th>{isEnglish ? 'Supplier Name' : 'சப்ளையர் பெயர்'}</th>
                <th>{isEnglish ? 'Phone' : 'தொலைபேசி'}</th>
                <th>{isEnglish ? 'Supply Category' : 'பிரிவு'}</th>
                <th>{isEnglish ? 'Purchased' : 'கொள்முதல்'}</th>
                <th>{isEnglish ? 'Balance Due' : 'நிலுவை'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {store.vendors.map(v => (
                <tr key={v.id}>
                  <td style={{ fontWeight: 700 }}>{v.code}</td>
                  <td style={{ fontWeight: 600 }}>{v.name}</td>
                  <td>{v.phone}</td>
                  <td>{v.category}</td>
                  <td>{formatINR(v.totalPurchased)}</td>
                  <td style={{ fontWeight: 700, color: v.balanceDue > 0 ? 'var(--bb-status-red)' : 'var(--bb-status-green)' }}>{formatINR(v.balanceDue)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingSupId(v.id);
                          setSupName(v.name);
                          setSupPhone(v.phone);
                          setSupCategory(v.category);
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          const removeSup = () => {
                            const nextStore = { ...store, vendors: store.vendors.filter(x => x.id !== v.id) };
                            if (onDeltaUpdate) {
                              void onDeltaUpdate(nextStore, 'delete_vendor', { code: v.code });
                            } else {
                              onUpdateStore(nextStore);
                            }
                            onNotify({ type: 'info', title: 'Supplier Removed', message: `${v.name} removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Delete Supplier "${v.name}"?`,
                              message: v.balanceDue > 0
                                ? `Warning: ${v.name} still has ${formatINR(v.balanceDue)} balance due. Delete anyway?`
                                : `Remove ${v.name} (${v.code}) from Supplier Master?`,
                              confirmLabel: 'Delete Supplier',
                              danger: true,
                              onConfirm: removeSup
                            });
                          } else {
                            removeSup();
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 4: GST TAX SLABS */}
      {subTab === 'taxes' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 12px 0', fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'GST Tax Slabs & Cess Configuration' : 'GST வரி பிரிவுகள் & செஸ் அமைப்பு'}</h3>
          <form onSubmit={handleAddTaxSlab} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input
              value={taxName}
              onChange={e => setTaxName(e.target.value)}
              placeholder={isEnglish ? 'Slab Name (e.g. GST 5% Food)' : 'வரி பெயர் (எ.கா. GST 5% உணவு)'}
              style={{ flex: 2, minWidth: 180, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 13 }}
            />
            <input type="number" step="0.5" value={taxCgst} onChange={e => setTaxCgst(e.target.value)} placeholder="CGST %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }} />
            <input type="number" step="0.5" value={taxSgst} onChange={e => setTaxSgst(e.target.value)} placeholder="SGST %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }} />
            <input type="number" step="0.5" value={taxCess} onChange={e => setTaxCess(e.target.value)} placeholder="Cess %" style={{ width: 90, padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }} />
            {((Number(taxCgst) || 0) + (Number(taxSgst) || 0) + (Number(taxCess) || 0)) <= 0 ? (
              <select
                aria-label="Tax Classification"
                value={taxClass === 'TAXABLE' ? 'UNCLASSIFIED' : taxClass}
                onChange={e => setTaxClass(e.target.value as TaxClassification)}
                style={{ padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5 }}
              >
                <option value="UNCLASSIFIED">— Select Classification (Requires Review) —</option>
                <option value="EXEMPT">EXEMPT (0%)</option>
                <option value="NIL_RATED">NIL_RATED (0%)</option>
                <option value="ZERO_RATED">ZERO_RATED (0%)</option>
                <option value="NON_GST">NON_GST</option>
              </select>
            ) : (
              <span style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border)', fontSize: 12, fontWeight: 700, alignSelf: 'center' }}>
                TAXABLE
              </span>
            )}
            <button type="submit" className="bb-btn-primary">
              <Plus size={14} /> {editingTaxId ? (isEnglish ? 'Update Tax Slab' : 'வரிப் பிரிவைப் புதுப்பி') : (isEnglish ? 'Add Tax Slab' : 'வரிப் பிரிவு சேர்')}
            </button>
            {editingTaxId && (
              <button
                type="button"
                className="bb-btn-outline"
                onClick={() => {
                  setEditingTaxId(null);
                  setTaxName('');
                }}
              >
                {isEnglish ? 'Cancel' : 'ரத்து'}
              </button>
            )}
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Tax Slab' : 'வரிப் பிரிவு'}</th>
                <th>{isEnglish ? 'Classification' : 'வகை'}</th>
                <th>CGST %</th>
                <th>SGST %</th>
                <th>{isEnglish ? 'Total GST %' : 'மொத்த GST %'}</th>
                <th>{isEnglish ? 'Cess %' : 'செஸ் %'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {taxSlabs.map(t => (
                <tr key={t.id}>
                  <td style={{ fontWeight: 700 }}>{t.name}</td>
                  <td><span className="bb-badge">{t.taxClassification || ((t.cgst + t.sgst + t.cess) > 0 ? 'TAXABLE' : 'UNCLASSIFIED')}</span></td>
                  <td>{t.cgst}%</td>
                  <td>{t.sgst}%</td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>{t.cgst + t.sgst}%</td>
                  <td>{t.cess}%</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingTaxId(t.id);
                          setTaxName(t.name);
                          setTaxCgst(String(t.cgst));
                          setTaxSgst(String(t.sgst));
                          setTaxCess(String(t.cess));
                          setTaxClass(t.taxClassification || ((t.cgst + t.sgst + t.cess) > 0 ? 'TAXABLE' : 'UNCLASSIFIED'));
                        }}
                      >
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          const removeTax = () => {
                            const nextStore = { ...store, taxSlabs: taxSlabs.filter(x => x.id !== t.id) };
                            if (onDeltaUpdate) {
                              void onDeltaUpdate(nextStore, 'delete_tax_slab', { id: t.id });
                            } else {
                              onUpdateStore(nextStore);
                            }
                            onNotify({ type: 'info', title: 'GST Slab Deleted', message: `${t.name} removed.` });
                          };
                          if (onConfirm) {
                            onConfirm({
                              title: `Delete Tax Slab "${t.name}"?`,
                              message: 'Are you sure you want to remove this GST tax slab?',
                              confirmLabel: 'Delete Slab',
                              danger: true,
                              onConfirm: removeTax
                            });
                          } else {
                            removeTax();
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 5: OFFERS, SCHEMES & LOYALTY POINTS */}
      {subTab === 'schemes' && (
        <div className="bb-card">
          <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 700 }}>
            {isEnglish ? 'Supermarket Offers & Customer Loyalty Points' : 'சூப்பர்மார்க்கெட் சலுகைகள் & வாடிக்கையாளர் புள்ளிகள்'}
          </h3>
          <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginBottom: 14 }}>
            {isEnglish
              ? 'Active offers apply automatically when cashiers add matching items on POS billing counters.'
              : 'செயலில் உள்ள சலுகைகள் POS பில்லிங்கில் தானாகவே பொருந்தும்.'}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border-soft)', marginBottom: 16 }}>
            <span style={{ fontSize: 13, fontWeight: 700 }}>{isEnglish ? 'Customer Loyalty Rate:' : 'புள்ளிகள் விகிதம்:'}</span>
            <input
              type="number"
              min="0"
              step="0.5"
              value={loyaltyEarnInput}
              onChange={e => setLoyaltyEarnInput(e.target.value)}
              style={{ width: 80, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--bb-border)' }}
            />
            <span style={{ fontSize: 12.5, color: 'var(--bb-text-secondary)' }}>{isEnglish ? 'point(s) earned per ₹100 billed (Cash / UPI / Card)' : 'புள்ளி(கள்) ₹100 பில்லுக்கு'}</span>
            <button type="button" className="bb-btn-primary" onClick={handleSaveLoyaltySetting}>
              {isEnglish ? 'Save Loyalty Rule' : 'சேமி'}
            </button>
          </div>

          <form onSubmit={handleAddScheme} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: 16, padding: 12, borderRadius: 10, border: '1px solid var(--bb-border-soft)' }}>
            <div>
              <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Offer Title *' : 'சலுகை பெயர் *'}</label>
              <input value={schemeName} onChange={e => setSchemeName(e.target.value)} placeholder="e.g. Buy 2 Get 1 Free" style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
            </div>
            <div>
              <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Offer Type' : 'வகை'}</label>
              <select value={schemeType} onChange={e => setSchemeType(e.target.value as RetailSchemeRule['type'])} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                <option value="BUY_X_GET_Y">Buy X Get Y Free</option>
                <option value="MIN_QTY_DISCOUNT">Bulk Qty % Discount</option>
                <option value="CATEGORY_PCT">Category % Discount</option>
              </select>
            </div>
            {schemeType === 'CATEGORY_PCT' ? (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                <select value={schemeCategory} onChange={e => setSchemeCategory(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
            ) : (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Product Code' : 'பொருள் குறியீடு'}</label>
                <select value={schemeProductCode} onChange={e => setSchemeProductCode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {store.products.map(p => <option key={p.id} value={p.code}>{p.code} - {p.name}</option>)}
                </select>
              </div>
            )}
            {schemeType !== 'CATEGORY_PCT' && (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Min / Buy Qty' : 'வாங்கும் அளவு'}</label>
                <input type="number" min="1" value={schemeBuyQty} onChange={e => setSchemeBuyQty(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
            )}
            {schemeType === 'BUY_X_GET_Y' ? (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Free Qty' : 'இலவச அளவு'}</label>
                <input type="number" min="1" value={schemeFreeQty} onChange={e => setSchemeFreeQty(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
            ) : (
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 600 }}>{isEnglish ? 'Discount %' : 'தள்ளுபடி %'}</label>
                <input type="number" min="0.5" step="0.5" value={schemeDiscountPct} onChange={e => setSchemeDiscountPct(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 7, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
            )}
            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <button type="submit" className="bb-btn-primary" style={{ width: '100%' }}>
                <Plus size={14} /> {isEnglish ? 'Add Offer' : 'சலுகை சேர்'}
              </button>
            </div>
          </form>

          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Offer Name' : 'சலுகை'}</th>
                <th>{isEnglish ? 'Rule' : 'விதி'}</th>
                <th>{isEnglish ? 'Applies To' : 'பொருந்துவது'}</th>
                <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                <th>{isEnglish ? 'Actions' : 'செயல்'}</th>
              </tr>
            </thead>
            <tbody>
              {(store.schemes || []).map(s => (
                <tr key={s.id}>
                  <td style={{ fontWeight: 700 }}>{s.name}</td>
                  <td>
                    {s.type === 'BUY_X_GET_Y' && `Buy ${s.buyQty || 2} Get ${s.freeQty || 1} Free`}
                    {s.type === 'MIN_QTY_DISCOUNT' && `Qty ≥ ${s.buyQty || 2}: ${s.discountPct || 5}% Off`}
                    {s.type === 'CATEGORY_PCT' && `${s.discountPct || 5}% Off Category`}
                  </td>
                  <td>{s.type === 'CATEGORY_PCT' ? s.category : `Code #${s.productCode}`}</td>
                  <td>
                    <span className={`bb-badge ${s.active ? 'bb-badge-green' : 'bb-badge-amber'}`}>
                      {s.active ? 'ACTIVE' : 'PAUSED'}
                    </span>
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="bb-btn-outline"
                        style={{ padding: '4px 9px', fontSize: 11.5 }}
                        onClick={() => persistErpSchemesUpdate({
                          ...store,
                          schemes: (store.schemes || []).map(x => x.id === s.id ? { ...x, active: !x.active } : x)
                        })}
                      >
                        {s.active ? (isEnglish ? 'Pause' : 'நிறுத்து') : (isEnglish ? 'Enable' : 'இயக்கு')}
                      </button>
                      <button
                        type="button"
                        className="bb-btn-outline bb-btn-danger-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => persistErpSchemesUpdate({
                          ...store,
                          schemes: (store.schemes || []).filter(x => x.id !== s.id)
                        })}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ADD PRODUCT / RECEIVE STOCK / EDIT MODAL */}
      {prodModalOpen && (() => {
        const selectedExistingProd = !editingProdId && modalEntryMode === 'existing'
          ? (store.products.find(x => x.id === selectedExistingProdId) || null)
          : null;
        const matchedExistingList = store.products.filter(p =>
          matchesNormalizedProductQuery(
            existingSearchQuery,
            p.name,
            p.tamilName,
            p.code,
            p.barcode,
            ...(p.variants || []).flatMap(v => [v.label, v.code, v.barcode])
          )
        );
        const newBoxVal = Math.max(1, Number(pBoxSize) || 1);
        const modalUnitObj = baseUnits.find(u => u.name.trim().toLowerCase() === pUnit.trim().toLowerCase());
        const modalPackNorm = resolveNewProductPackNormalization({
          isEditing: Boolean(editingProdId),
          unit: pUnit,
          boxSize: newBoxVal,
          centralStock: Number(pCentralStock) || 0,
          purchasePrice: Number(pPurchasePrice) || 0,
          lowStockThreshold: Number(pLowThresh) || 0,
          variants: pVariants,
          packContentUnit: pPackContentUnit,
          baseUnits
        });
        const resolvedModalContentUnit = modalPackNorm.resolvedContentUnit;
        const willNormalizeNewPack = modalPackNorm.willNormalize;
        const normTargetUnit = modalPackNorm.unit;
        const receivingProductPreviewObj: Pick<AdminProduct, 'unit' | 'baseUnitId' | 'boxSize' | 'packContentUnit' | 'packContentQty' | 'centralStock' | 'shopStocks' | 'variants'> =
          selectedExistingProd
            ? selectedExistingProd
            : {
                unit: normTargetUnit || pUnit || 'Nos',
                baseUnitId: modalPackNorm.baseUnitId,
                boxSize: newBoxVal,
                packContentUnit: willNormalizeNewPack ? undefined : resolvedModalContentUnit,
                packContentQty: newBoxVal > 1 ? newBoxVal : undefined,
                centralStock: 0,
                shopStocks: {},
                variants: modalPackNorm.variants
              };
        const receivingUnitOptions = getReceivingUnitOptions(receivingProductPreviewObj, store.baseUnits);
        const matchedRecvOpt =
          (recvVariantId ? receivingUnitOptions.find(o => o.variantId === recvVariantId) : undefined) ||
          receivingUnitOptions.find(o => !o.variantId && o.unit.toLowerCase() === (recvSelectedUnit || '').trim().toLowerCase()) ||
          receivingUnitOptions[0];
        const activeRecvUnit = matchedRecvOpt?.unit || receivingProductPreviewObj.unit || 'Nos';
        const activeRecvVariantId = matchedRecvOpt?.variantId || '';
        const activeRecvSelectValue = matchedRecvOpt
          ? (matchedRecvOpt.variantId ? matchedRecvOpt.key : matchedRecvOpt.unit)
          : activeRecvUnit;
        const activeRecvVendor = store.vendors.find(v => v.id === recvVendorId) || null;
        const receivingPreview =
          modalEntryMode === 'existing' || newStockMode === 'purchase'
            ? computePurchaseReceivingPreview({
                product: receivingProductPreviewObj,
                vendor: activeRecvVendor,
                shops: store.shops,
                baseUnits: store.baseUnits,
                targetLocation: recvTargetLoc,
                qtyInput: recvQty,
                selectedUnit: activeRecvUnit,
                variantId: activeRecvVariantId,
                costPerSelectedUnitInput: recvCostPerUnit === '' ? 0 : recvCostPerUnit,
                taxAmountInput: recvTaxAmount,
                otherChargesInput: recvOtherCharges,
                paidAmountInput: recvPaidAmount === '' ? 0 : recvPaidAmount
              })
            : null;

        const renderSupplierReceivingSection = () => (
          <div style={{ gridColumn: '1 / -1', border: '1px solid var(--bb-border)', borderRadius: 10, padding: 14, background: 'var(--bb-surface-soft)', display: 'grid', gridTemplateColumns: 'minmax(0, 1.55fr) minmax(260px, 1fr)', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, alignContent: 'start' }}>
              <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--bb-text-primary)' }}>
                  {isEnglish ? 'Supplier Stock Receiving Details' : 'சப்ளையர் சரக்கு பெறுதல் விவரம்'}
                </div>
                <button
                  type="button"
                  className="bb-btn-outline"
                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                  onClick={() => setInlineSupOpen(v => !v)}
                >
                  <Plus size={12} /> {isEnglish ? 'Quick Add Supplier' : 'புதிய சப்ளையர்'}
                </button>
              </div>

              {inlineSupOpen && (
                <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 8, flexWrap: 'wrap', padding: 10, borderRadius: 8, background: 'var(--bb-surface)', border: '1px dashed var(--bb-border)' }}>
                  <input
                    value={inlineSupName}
                    onChange={e => setInlineSupName(e.target.value)}
                    placeholder={isEnglish ? 'Supplier Name *' : 'சப்ளையர் பெயர் *'}
                    style={{ flex: 1, minWidth: 160, padding: 7, borderRadius: 6, border: '1px solid var(--bb-border)', fontSize: 12.5 }}
                  />
                  <input
                    value={inlineSupPhone}
                    onChange={e => setInlineSupPhone(e.target.value)}
                    placeholder={isEnglish ? 'Phone (Optional)' : 'தொலைபேசி'}
                    style={{ width: 140, padding: 7, borderRadius: 6, border: '1px solid var(--bb-border)', fontSize: 12.5 }}
                  />
                  <button type="button" className="bb-btn-primary" style={{ padding: '6px 12px', fontSize: 12 }} onClick={handleQuickCreateVendorInModal}>
                    {isEnglish ? 'Save Supplier' : 'சேமி'}
                  </button>
                </div>
              )}

              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Supplier *' : 'சப்ளையர் *'}</label>
                <select value={recvVendorId} onChange={e => setRecvVendorId(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  <option value="">{isEnglish ? '— Select Supplier —' : '— சப்ளையர் தேர்வு —'}</option>
                  {store.vendors.map(v => <option key={v.id} value={v.id}>{v.name} ({v.code})</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Stock Destination *' : 'இருப்பிடம் *'}</label>
                <select value={recvTargetLoc} onChange={e => setRecvTargetLoc(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  <option value="Central">{isEnglish ? 'HQ Warehouse (Central)' : 'தலைமை கிடங்கு (HQ)'}</option>
                  {store.shops.filter(s => s.status === 'Active').map(s => (
                    <option key={s.id} value={s.id}>{s.code} — {s.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Unit / Pack *' : 'அலகு / பேக் *'}</label>
                <select
                  value={activeRecvSelectValue}
                  onChange={e => {
                    const val = e.target.value;
                    if (val.startsWith('var:')) {
                      const opt = receivingUnitOptions.find(o => o.key === val);
                      setRecvVariantId(opt?.variantId || '');
                      setRecvSelectedUnit(opt?.unit || receivingProductPreviewObj.unit);
                    } else {
                      const opt = receivingUnitOptions.find(o => o.unit === val || o.key === val);
                      setRecvVariantId('');
                      setRecvSelectedUnit(opt?.unit || val);
                    }
                  }}
                  style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                >
                  {receivingUnitOptions.map(opt => (
                    <option key={opt.key} value={opt.variantId ? opt.key : opt.unit}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Receiving Qty (${activeRecvUnit}) *` : `அளவு (${activeRecvUnit}) *`}</label>
                <input type="number" step="0.001" min="0.001" value={recvQty} onChange={e => setRecvQty(e.target.value)} placeholder="e.g. 50" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Purchase Price / ${activeRecvUnit} (₹) *` : `விலை / ${activeRecvUnit} (₹) *`}</label>
                <input type="number" step="0.01" min="0" value={recvCostPerUnit} onChange={e => setRecvCostPerUnit(e.target.value)} placeholder="e.g. 150.00" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Tax Amount (₹)' : 'வரி தொகை (₹)'}</label>
                <input type="number" step="0.01" min="0" value={recvTaxAmount} onChange={e => setRecvTaxAmount(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Other Charges (₹)' : 'இதர செலவு (₹)'}</label>
                <input type="number" step="0.01" min="0" value={recvOtherCharges} onChange={e => setRecvOtherCharges(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Paid Now (₹)' : 'செலுத்தியது (₹)'}</label>
                <input type="number" step="0.01" min="0" value={recvPaidAmount} onChange={e => setRecvPaidAmount(e.target.value)} placeholder="0.00" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Payment Mode' : 'கட்டண முறை'}</label>
                <select value={recvPaymentMode} onChange={e => setRecvPaymentMode(e.target.value as 'CASH' | 'UPI' | 'BANK' | 'CREDIT')} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  <option value="CASH">Cash</option>
                  <option value="UPI">UPI</option>
                  <option value="BANK">Bank Transfer</option>
                  <option value="CREDIT">Supplier Credit</option>
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Supplier Invoice Ref' : 'சப்ளையர் பில் எண்'}</label>
                <input value={recvInvoiceNo} onChange={e => setRecvInvoiceNo(e.target.value)} placeholder="PINV-101" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Purchase / Receipt Date' : 'தேதி'}</label>
                <input type="date" value={recvDate} onChange={e => setRecvDate(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Lot / Batch Ref' : 'பேட்ச் எண்'}</label>
                <input value={recvLotNo} onChange={e => setRecvLotNo(e.target.value)} placeholder="e.g. LOT-2026-01" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Notes (Optional)' : 'குறிப்பு'}</label>
                <input value={recvNotes} onChange={e => setRecvNotes(e.target.value)} placeholder={isEnglish ? 'e.g. Direct unloading at SH1 or HQ main bay' : 'குறிப்பு'} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
            </div>

            {/* Live Calculation Summary Card */}
            <div style={{ padding: 14, borderRadius: 10, background: 'var(--bb-surface)', border: `1px solid ${receivingPreview?.ok ? 'var(--bb-border)' : 'var(--bb-status-amber)'}`, display: 'flex', flexDirection: 'column', gap: 8, alignContent: 'start' }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--bb-accent-link)' }}>
                {isEnglish ? 'Live Stock & Cost Calculation' : 'நேரடி கணக்கீடு முன்னோட்டம்'}
              </div>
              {receivingPreview ? (
                receivingPreview.ok ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--bb-text-muted)' }}>Normalized Stock Added:</span>
                      <strong>+{receivingPreview.totalUnitsAdded} {receivingProductPreviewObj.unit}</strong>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--bb-text-muted)' }}>Cost / {receivingPreview.selectedUnit}:</span>
                      <span>{formatINR(receivingPreview.costPerSelectedUnit)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--bb-text-muted)' }}>Normalized Cost / {receivingProductPreviewObj.unit}:</span>
                      <strong>₹{receivingPreview.normalizedBaseCost}</strong>
                    </div>
                    <div style={{ borderTop: '1px dashed var(--bb-border-soft)', paddingTop: 6, display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--bb-text-muted)' }}>Subtotal + Tax + Charges:</span>
                      <span>{formatINR(receivingPreview.subtotalAmount)} + {formatINR(receivingPreview.taxAmount + receivingPreview.otherCharges)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5, fontWeight: 800 }}>
                      <span>Total Purchase Amount:</span>
                      <span style={{ color: 'var(--bb-accent-link)' }}>{formatINR(receivingPreview.totalAmount)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--bb-text-muted)' }}>Paid Now ({receivingPreview.paymentStatus}):</span>
                      <span style={{ color: 'var(--bb-status-green)', fontWeight: 700 }}>{formatINR(receivingPreview.paidAmount)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--bb-text-muted)' }}>Supplier Payable (This Bill):</span>
                      <span style={{ color: receivingPreview.dueAmount > 0 ? 'var(--bb-status-amber)' : 'var(--bb-status-green)', fontWeight: 700 }}>
                        {formatINR(receivingPreview.dueAmount)}
                      </span>
                    </div>
                    <div style={{ borderTop: '1px dashed var(--bb-border-soft)', paddingTop: 6, fontSize: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: 'var(--bb-text-muted)' }}>Destination Stock:</span>
                        <strong>{receivingPreview.destStockBefore} → {receivingPreview.destStockAfter} {receivingProductPreviewObj.unit}</strong>
                      </div>
                      {receivingPreview.targetLocation !== 'Central' && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
                          <span style={{ color: 'var(--bb-text-muted)' }}>HQ Stock (Unchanged):</span>
                          <span>{receivingPreview.hqStockBefore} {receivingProductPreviewObj.unit}</span>
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
                        <span style={{ color: 'var(--bb-text-muted)' }}>Vendor Due Balance:</span>
                        <span>{formatINR(receivingPreview.vendorDueBefore)} → <strong>{formatINR(receivingPreview.vendorDueAfter)}</strong></span>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: 12.5, color: 'var(--bb-status-red)', fontWeight: 600 }}>
                    {receivingPreview.error}
                  </div>
                )
              ) : null}
            </div>
          </div>
        );

        return (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 90, padding: 16 }}
          onClick={() => { setProdModalOpen(false); setSizeDrafts({}); setRateDrafts({}); }}
        >
          <div className="bb-card" style={{ width: 'min(1080px, 96vw)', maxHeight: '92vh', overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
                  {editingProdId
                    ? (isEnglish ? 'Edit Product Master & POS Sub-Masters' : 'முதன்மை பொருள் & துணை-பட்டியல் திருத்து')
                    : (isEnglish ? 'Add Product / Receive Stock' : 'புதிய பொருள் / சரக்கு பெறுக')}
                </h3>
                <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  {isEnglish
                    ? 'Create a shared catalogue product (with optional Opening/Supplier stock) or receive stock into HQ or any Shop for an existing product.'
                    : 'பொதுவான பொருள் பட்டியலை உருவாக்கவும் அல்லது ஏற்கனவே உள்ள பொருளுக்கு HQ / கடைக்கு சரக்கு பெறவும்.'}
                </div>
              </div>
              <button type="button" onClick={() => { setProdModalOpen(false); setSizeDrafts({}); setRateDrafts({}); }} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}><X size={18} /></button>
            </div>

            {!editingProdId && (
              <div style={{ display: 'flex', gap: 8, marginBottom: 14, borderBottom: '1px solid var(--bb-border-soft)', paddingBottom: 10 }}>
                <button
                  type="button"
                  disabled={mastersPurLocked}
                  className={modalEntryMode === 'new' ? 'bb-btn-primary' : 'bb-btn-outline'}
                  onClick={() => {
                    setModalEntryMode('new');
                    setRecvSelectedUnit(normTargetUnit || pUnit || getDefaultCountUnitName(store));
                    setRecvVariantId('');
                  }}
                >
                  <Plus size={14} /> {isEnglish ? 'New Product' : 'புதிய பொருள்'}
                </button>
                <button
                  type="button"
                  disabled={mastersPurLocked}
                  className={modalEntryMode === 'existing' ? 'bb-btn-primary' : 'bb-btn-outline'}
                  onClick={() => {
                    setModalEntryMode('existing');
                    const first = store.products.find(x => x.id === selectedExistingProdId) || store.products[0];
                    if (first) {
                      setSelectedExistingProdId(first.id);
                      setRecvSelectedUnit(first.unit);
                      setRecvVariantId('');
                      if (first.defaultVendorId) setRecvVendorId(first.defaultVendorId);
                      setRecvCostPerUnit(first.purchasePrice > 0 ? String(first.purchasePrice) : '');
                    }
                  }}
                >
                  <Truck size={14} /> {isEnglish ? 'Existing Product (Receive Stock)' : 'உள்ள பொருளுக்கு சரக்கு பெறுக'}
                </button>
              </div>
            )}

            <form onSubmit={handleSaveProduct} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
              {(mastersPurIntent.state === 'outcome_unknown' || mastersPurIntent.state === 'queued' || mastersPurIntent.state === 'rejected' || mastersPurIntent.state === 'storage_failed') && !editingProdId && (
                <div
                  style={{
                    gridColumn: '1 / -1',
                    padding: '10px 12px',
                    borderRadius: 10,
                    border: `1px solid ${(mastersPurIntent.state === 'outcome_unknown' || mastersPurIntent.state === 'queued') ? 'var(--bb-status-amber)' : 'var(--bb-status-red)'}`,
                    background: 'var(--bb-surface-soft)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8
                  }}
                >
                  <div style={{ fontWeight: 700, fontSize: 12.5, color: (mastersPurIntent.state === 'outcome_unknown' || mastersPurIntent.state === 'queued') ? 'var(--bb-status-amber)' : 'var(--bb-status-red)' }}>
                    {mastersPurIntent.state === 'queued'
                      ? `Queued Offline (Pending Sync) · Purchase ${mastersPurIntent.purchaseId} (${mastersPurIntent.operationId})`
                      : mastersPurIntent.state === 'outcome_unknown'
                        ? `Pending Server Confirmation · Purchase ${mastersPurIntent.purchaseId} (${mastersPurIntent.operationId})`
                        : `Submission ${mastersPurIntent.state === 'rejected' ? 'Rejected' : 'Not Saved'} · ${mastersPurIntent.lastError || 'Check entries and retry.'}`}
                  </div>
                  {mastersPurIntent.lastError && (mastersPurIntent.state === 'outcome_unknown' || mastersPurIntent.state === 'queued') && (
                    <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{mastersPurIntent.lastError}</div>
                  )}
                  {(mastersPurIntent.state === 'outcome_unknown' || mastersPurIntent.state === 'queued') && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button type="button" className="bb-btn-primary" disabled={purSubmitting} onClick={() => { void handleReconcileMastersPur('verify_and_retry'); }}>
                        {purSubmitting ? 'Checking...' : (mastersPurIntent.state === 'queued' ? 'Verify / Sync Existing Submission' : 'Verify / Retry Existing Submission')}
                      </button>
                      <button type="button" className="bb-btn-outline" disabled={purSubmitting} onClick={() => { void handleReconcileMastersPur('verify_only'); }}>
                        Check Receipt Only
                      </button>
                      {mastersPurIntent.state === 'queued' && hasTrackedPendingDeltaOp(mastersPurIntent.operationId) && (
                        <button type="button" className="bb-btn-outline" disabled={purSubmitting} onClick={() => { void handleStartSeparateMastersPur(); }}>
                          Start Separate New Purchase
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              <fieldset disabled={mastersPurLocked && !editingProdId && (modalEntryMode === 'existing' || newStockMode === 'purchase')} style={{ border: 'none', padding: 0, margin: 0, display: 'contents' }}>
              {!editingProdId && modalEntryMode === 'existing' ? (
                <>
                  <div style={{ gridColumn: '1 / -1', display: 'grid', gridTemplateColumns: 'minmax(220px, 1fr) minmax(280px, 1.5fr)', gap: 10 }}>
                    <div>
                      <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Search Master Product (Name / தமிழ் / Code / Barcode)' : 'பொருளைத் தேடு'}</label>
                      <input
                        value={existingSearchQuery}
                        onChange={e => {
                          const q = e.target.value;
                          setExistingSearchQuery(q);
                          const ql = q.trim();
                          const firstMatch = store.products.find(p =>
                            !ql || matchesNormalizedProductQuery(ql, p.name, p.tamilName, p.code, p.barcode, ...(p.variants || []).flatMap(v => [v.label, v.code, v.barcode]))
                          );
                          if (firstMatch) {
                            setSelectedExistingProdId(firstMatch.id);
                            setRecvSelectedUnit(firstMatch.unit);
                            setRecvVariantId('');
                            if (firstMatch.defaultVendorId) setRecvVendorId(firstMatch.defaultVendorId);
                            setRecvCostPerUnit(firstMatch.purchasePrice > 0 ? String(firstMatch.purchasePrice) : '');
                          }
                        }}
                        placeholder="Type MANJAL, 614, 8901..."
                        style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Selected Master Product *' : 'தேர்ந்தெடுக்கப்பட்ட பொருள் *'}</label>
                      <select
                        value={selectedExistingProdId}
                        onChange={e => {
                          const pid = e.target.value;
                          setSelectedExistingProdId(pid);
                          const prod = store.products.find(x => x.id === pid);
                          if (prod) {
                            setRecvSelectedUnit(prod.unit);
                            setRecvVariantId('');
                            if (prod.defaultVendorId) setRecvVendorId(prod.defaultVendorId);
                            setRecvCostPerUnit(prod.purchasePrice > 0 ? String(prod.purchasePrice) : '');
                          }
                        }}
                        style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                      >
                        <option value="">{isEnglish ? '— Select Stored Product —' : '— பொருளைத் தேர்ந்தெடுக்கவும் —'}</option>
                        {matchedExistingList.map(p => (
                          <option key={p.id} value={p.id}>
                            #{p.code} · {p.name} ({p.unit}) — HQ: {roundStock3(p.centralStock)} · Shops: {sumShopStocks(p.shopStocks)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {selectedExistingProd && (
                    <div style={{ gridColumn: '1 / -1', padding: 12, borderRadius: 10, border: '1px solid var(--bb-border-soft)', background: 'var(--bb-surface-soft)', fontSize: 12.5 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                        <div>
                          <strong style={{ fontSize: 14, color: 'var(--bb-accent-link)' }}>#{selectedExistingProd.code} — {formatUnifiedProductName(selectedExistingProd.name, selectedExistingProd.tamilName)}</strong>
                          <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>
                            Barcode: {selectedExistingProd.barcode || '—'} · Category: {selectedExistingProd.category} · Base Unit: <strong>{selectedExistingProd.unit}</strong> · Box Size: {selectedExistingProd.boxSize}
                            {selectedExistingProd.defaultVendorName ? ` · Preferred Supplier: ${selectedExistingProd.defaultVendorName}` : ''}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                          <span className="bb-badge bb-badge-blue">HQ: {roundStock3(selectedExistingProd.centralStock)} {selectedExistingProd.unit}</span>
                          {store.shops.filter(s => s.status === 'Active').map(sh => (
                            <span key={sh.id} className="bb-badge bb-badge-neutral">
                              {sh.code}: {roundStock3(selectedExistingProd.shopStocks?.[sh.id] ?? 0)} {selectedExistingProd.unit}
                            </span>
                          ))}
                        </div>
                      </div>
                      {(selectedExistingProd.variants || []).filter(v => !v.archived).length > 0 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 }}>
                          <span style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Read-Only POS Sub-Masters:</span>
                          {(selectedExistingProd.variants || []).filter(v => !v.archived).map(v => (
                            <span key={v.id} className="bb-badge">
                              {v.label} ({v.factorToBase} {selectedExistingProd.unit}) · MRP {formatINR(v.mrp)} · Rate {formatINR(v.rate)}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {renderSupplierReceivingSection()}
                </>
              ) : (
                <>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Product Code *' : 'பொருள் எண் *'}</label>
                <input value={pCode} onChange={e => setPCode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Master Barcode *' : 'பார்கோடு *'}</label>
                <input value={pBarcode} onChange={e => setPBarcode(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'HSN / SAC Code (GST)' : 'HSN / SAC குறியீடு'}</label>
                <input value={pHsnCode} onChange={e => setPHsnCode(e.target.value)} placeholder="e.g. 0904 / 3401" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ gridColumn: '1 / -1', minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  {isEnglish ? 'Master Product Name (English / தமிழ்) *' : 'முதன்மை பொருள் பெயர் (English / தமிழ்) *'}
                </label>
                <div style={{ display: 'flex', gap: 8, marginTop: 4, alignItems: 'center' }}>
                  <input
                    value={pName}
                    onChange={e => setPName(e.target.value)}
                    placeholder="e.g. SOAP / சோப்பு  or  MANJAL / மஞ்சள்"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      boxSizing: 'border-box',
                      padding: 8,
                      borderRadius: 8,
                      border: '1px solid var(--bb-border)',
                      fontFamily: "'Noto Sans Tamil', sans-serif"
                    }}
                  />
                  <button
                    type="button"
                    className={tamilKbOpen ? 'bb-btn-primary' : 'bb-btn-outline'}
                    style={{ padding: '8px 12px', whiteSpace: 'nowrap', flexShrink: 0 }}
                    onClick={() => setTamilKbOpen(o => !o)}
                    title={isEnglish ? 'Open On-Screen Tamil Keyboard' : 'தமிழ் விசைப்பலகையைத் திற'}
                  >
                    <Keyboard size={15} /> {isEnglish ? 'Tamil Keyboard' : 'தமிழ் விசைப்பலகை'}
                  </button>
                </div>
                {tamilKbOpen && (
                  <TamilKeyboardPopover
                    value={pName}
                    onChange={setPName}
                    onClose={() => setTamilKbOpen(false)}
                  />
                )}
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Category' : 'பிரிவு'}</label>
                <select value={pCategory} onChange={e => setPCategory(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {pCategory && !categories.some(c => c.name === pCategory) && (
                    <option value={pCategory}>{pCategory}</option>
                  )}
                  {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  {isEnglish ? 'Base Unit of Measurement *' : 'அடிப்படை அலகு *'}
                </label>
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  <select
                    value={pUnit}
                    onChange={e => {
                      const nextU = e.target.value;
                      setPUnit(nextU);
                      if (!editingProdId && modalEntryMode === 'new') {
                        setRecvSelectedUnit(nextU);
                        setRecvVariantId('');
                      }
                      const def = baseUnits.find(u => u.name.trim().toLowerCase() === nextU.trim().toLowerCase());
                      if (def?.defaultContentUnit) {
                        setPPackContentUnit(def.defaultContentUnit);
                        if (def.defaultContentQty && Number(pBoxSize) <= 1) {
                          setPBoxSize(String(def.defaultContentQty));
                        }
                      } else if (!isPackContainerUnit(nextU, baseUnits, def?.id)) {
                        setPPackContentUnit('');
                      }
                    }}
                    style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }}
                  >
                    {Array.from(new Set([...availableBaseUnits, ...(pUnit ? [pUnit] : [])])).map(u => (
                      <option key={u} value={u}>{u}</option>
                    ))}
                  </select>
                </div>
                {isPackContainerUnit(pUnit, baseUnits, modalUnitObj?.id) && Number(pBoxSize) > 1 && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginTop: 5, fontSize: 11, color: 'var(--bb-accent-link)' }}>
                    <span>1 {pUnit} = {Number(pBoxSize)} {resolvedModalContentUnit}</span>
                    <button
                      type="button"
                      className="bb-btn-outline"
                      style={{ padding: '2px 7px', fontSize: 10.5 }}
                      onClick={() => {
                        const conv = convertPackContainerToCanonicalUnit({
                          unit: pUnit,
                          boxSize: Number(pBoxSize) || 1,
                          centralStock: Number(pCentralStock) || 0,
                          purchasePrice: Number(pPurchasePrice) || 0,
                          lowStockThreshold: Number(pLowThresh) || 0,
                          variants: pVariants,
                          packContentUnit: resolvedModalContentUnit,
                          baseUnits
                        });
                        const factorScale = pUnit.trim().toLowerCase() === 'dozen' && (Number(pBoxSize) || 1) === 1 ? 12 : Math.max(1, Number(pBoxSize) || 1);
                        setPUnit(conv.unit);
                        setPPackContentUnit('');
                        setPCentralStock(String(conv.centralStock));
                        setPPurchasePrice(String(conv.purchasePrice));
                        setPLowThresh(String(conv.lowStockThreshold));
                        setPVariants(conv.variants);
                        setSizeDrafts({});
                        if (!editingProdId && modalEntryMode === 'new') {
                          setRecvSelectedUnit(conv.unit);
                          setRecvVariantId('');
                          const opNum = Number(openingQtyInput);
                          if (openingQtyInput.trim() !== '' && Number.isFinite(opNum) && opNum > 0) {
                            setOpeningQtyInput(String(roundStock3(opNum * factorScale)));
                          }
                          const opCostNum = Number(openingCostInput);
                          if (openingCostInput.trim() !== '' && Number.isFinite(opCostNum) && opCostNum > 0) {
                            setOpeningCostInput(String(Number((opCostNum / factorScale).toFixed(4))));
                          }
                        }
                      }}
                    >
                      Store as {resolveAutoNormalizeTargetUnit({ unit: pUnit, boxSize: Number(pBoxSize) || 1, variants: pVariants, packContentUnit: resolvedModalContentUnit, baseUnits })}
                    </button>
                  </div>
                )}
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Low Stock Alert (${pUnit})` : `குறைந்த இருப்பு எச்சரிக்கை (${pUnit})`}</label>
                <input type="number" min="0" value={pLowThresh} onChange={e => setPLowThresh(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Preferred Supplier (Optional)' : 'விருப்ப சப்ளையர் (விருப்பம்)'}</label>
                <select value={pDefaultVendorId} onChange={e => setPDefaultVendorId(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  <option value="">{isEnglish ? '— Optional (Any Supplier Allowed Later) —' : '— விருப்பம் —'}</option>
                  {store.vendors.map(v => <option key={v.id} value={v.id}>{v.name} ({v.code})</option>)}
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  {isEnglish ? `Base Purchase Cost / ${pUnit} (₹) [Admin]` : `கொள்முதல் விலை / ${pUnit} (₹)`}
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={pPurchasePrice}
                  onChange={e => setPPurchasePrice(e.target.value)}
                  placeholder="Optional (hidden at POS)"
                  style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'GST Tax Slab' : 'GST வரி பிரிவு'}</label>
                <select value={pTaxSlabId} onChange={e => setPTaxSlabId(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  <option value="">{isEnglish ? '— Select GST Slab —' : '— GST வரி பிரிவைத் தேர்ந்தெடுக்கவும் —'}</option>
                  {pTaxSlabId && !taxSlabs.some(t => t.id === pTaxSlabId) && (
                    <option value={pTaxSlabId}>{pTaxSlabId}</option>
                  )}
                  {taxSlabs.map(t => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  {isPackContainerUnit(pUnit, baseUnits, modalUnitObj?.id)
                    ? (isEnglish ? `Contents Inside 1 ${pUnit} (Optional)` : `1 ${pUnit}-இல் உள்ள அளவு (விருப்பம்)`)
                    : (isEnglish
                        ? `Pack / ${getUomFamily(pUnit, baseUnits, modalUnitObj?.id) === 'weight' ? 'Bag' : getUomFamily(pUnit, baseUnits, modalUnitObj?.id) === 'volume' ? 'Can' : 'Box'} Size (in ${pUnit})`
                        : `ஒரு பேக்கில் உள்ள அளவு (${pUnit})`)}
                </label>
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  <input
                    type="number"
                    min="0.001"
                    step="0.001"
                    value={pBoxSize}
                    onChange={e => setPBoxSize(e.target.value)}
                    title={isPackContainerUnit(pUnit, baseUnits, modalUnitObj?.id) ? `Specify how many ${resolvedModalContentUnit} are inside 1 ${pUnit}` : `Optional pack conversion in ${pUnit}`}
                    placeholder="e.g. 10"
                    style={{ flex: 1, minWidth: 70, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)' }}
                  />
                  {isPackContainerUnit(pUnit, baseUnits, modalUnitObj?.id) && (
                    <select
                      value={resolvedModalContentUnit || getDefaultCountUnitName(store)}
                      onChange={e => setPPackContentUnit(e.target.value)}
                      title="Content unit inside pack"
                      style={{ width: 92, boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12.5, fontWeight: 600 }}
                    >
                      {getUomContentUnitOptions(baseUnits).map(cu => (
                        <option key={cu} value={cu}>{cu}</option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              {editingProdId ? (() => {
                const editProdRef = store.products.find(x => x.id === editingProdId);
                const canRecordInitialOpening = Boolean(editProdRef && isUntouchedZeroStockProduct(store, editProdRef));
                const editOpenPreviewQty = roundStock3(Number(openingQtyInput) || 0);
                const editOpenTargetLabel =
                  openingTargetLoc === 'Central'
                    ? (isEnglish ? 'HQ Warehouse' : 'தலைமை கிடங்கு')
                    : (store.shops.find(s => s.id === openingTargetLoc)?.code || openingTargetLoc);
                return (
                <div style={{ gridColumn: '1 / -1', padding: '10px 12px', borderRadius: 10, border: '1px solid var(--bb-border-soft)', background: 'var(--bb-surface-soft)', display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12.5 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <div>
                      <strong>{isEnglish ? 'Current Inventory (Read-Only Here):' : 'தற்போதைய இருப்பு:'}</strong>{' '}
                      HQ: <strong>{roundStock3(Number(pCentralStock) || 0)} {pUnit}</strong> · Shops:{' '}
                      <strong>{sumShopStocks(editProdRef?.shopStocks)} {pUnit}</strong>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {canRecordInitialOpening && (
                        <button
                          type="button"
                          className={editOpeningMode ? 'bb-btn-primary' : 'bb-btn-outline'}
                          style={{ padding: '4px 10px', fontSize: 11.5 }}
                          onClick={() => setEditOpeningMode(v => !v)}
                        >
                          <Plus size={12} /> {editOpeningMode ? (isEnglish ? 'Cancel Opening Stock' : 'ரத்து') : (isEnglish ? 'Record Initial Opening Stock' : 'ஆரம்ப இருப்பு சேர்')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="bb-btn-outline"
                        style={{ padding: '4px 10px', fontSize: 11.5 }}
                        onClick={() => {
                          const pid = editingProdId;
                          const prod = store.products.find(x => x.id === pid);
                          setEditingProdId(null);
                          setEditOpeningMode(false);
                          setModalEntryMode('existing');
                          setSelectedExistingProdId(pid);
                          if (prod) {
                            setRecvSelectedUnit(prod.unit);
                            setRecvVendorId(prod.defaultVendorId || store.vendors[0]?.id || '');
                            setRecvCostPerUnit(prod.purchasePrice > 0 ? String(prod.purchasePrice) : '');
                          }
                        }}
                      >
                        <Truck size={12} /> {isEnglish ? 'Receive More Stock' : 'சரக்கு பெறுக'}
                      </button>
                    </div>
                  </div>
                  {canRecordInitialOpening && editOpeningMode && (
                    <div style={{ borderTop: '1px dashed var(--bb-border)', paddingTop: 10, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Opening Location *' : 'இருப்பிடம் *'}</label>
                        <select value={openingTargetLoc} onChange={e => setOpeningTargetLoc(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                          <option value="Central">{isEnglish ? 'HQ Warehouse (Central)' : 'தலைமை கிடங்கு'}</option>
                          {store.shops.filter(s => s.status === 'Active').map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
                        </select>
                      </div>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Opening Qty (${pUnit}) *` : `ஆரம்ப அளவு (${pUnit}) *`}</label>
                        <input type="number" step="0.001" min="0.001" value={openingQtyInput} onChange={e => setOpeningQtyInput(e.target.value)} placeholder={`e.g. 50 ${pUnit}`} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                      </div>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Valuation Cost / ${pUnit} (₹)` : `மதிப்பு / ${pUnit} (₹)`}</label>
                        <input type="number" step="0.01" min="0" value={openingCostInput} onChange={e => setOpeningCostInput(e.target.value)} placeholder="Optional" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                      </div>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Opening Date' : 'தேதி'}</label>
                        <input type="date" value={openingDateInput} onChange={e => setOpeningDateInput(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                      </div>
                      <div style={{ gridColumn: '1 / -1', fontSize: 12, color: editOpenPreviewQty > 0 ? 'var(--bb-accent-link)' : 'var(--bb-text-muted)', fontWeight: 600 }}>
                        {editOpenPreviewQty > 0
                          ? `Initial Opening Preview: +${editOpenPreviewQty} ${pUnit} will be recorded in ${editOpenTargetLabel} (non-payable Opening Stock entry).`
                          : `Enter an Opening Qty in ${pUnit} to seed initial stock for this zero-history product.`}
                      </div>
                    </div>
                  )}
                </div>
                );
              })() : (
                <div style={{ gridColumn: '1 / -1', border: '1px solid var(--bb-border)', borderRadius: 10, padding: 12, background: 'var(--bb-surface-soft)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>
                      {isEnglish ? 'Initial Stock Handling (HQ or Shop)' : 'ஆரம்ப இருப்பு (தலைமையகம் அல்லது கடை)'}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {[
                        { id: 'catalogue', label: isEnglish ? 'Catalogue Only (0 Stock)' : 'பட்டியல் மட்டும் (0 இருப்பு)' },
                        { id: 'opening', label: isEnglish ? 'Opening Stock (No Payable)' : 'ஆரம்ப இருப்பு' },
                        { id: 'purchase', label: isEnglish ? 'Receive Stock from Supplier (Purchase)' : 'சப்ளையர் கொள்முதல்' }
                      ].map(opt => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={mastersPurLocked}
                          className={newStockMode === opt.id ? 'bb-btn-primary' : 'bb-btn-outline'}
                          style={{ padding: '5px 10px', fontSize: 11.5 }}
                          onClick={() => {
                            const mode = opt.id as typeof newStockMode;
                            setNewStockMode(mode);
                            if (mode === 'purchase') {
                              setRecvSelectedUnit(normTargetUnit || pUnit || getDefaultCountUnitName(store));
                              setRecvVariantId('');
                            }
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {newStockMode === 'catalogue' && (
                    <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                      {isEnglish
                        ? 'Saves the shared product description & Sub-Masters with 0 stock in HQ and all Shops. You can receive stock later via Existing Product or Purchase.'
                        : '0 இருப்புடன் பொருளைச் சேமிக்கும். பின்னர் சரக்கு பெறலாம்.'}
                    </div>
                  )}

                  {newStockMode === 'opening' && (() => {
                    const opRawNum = Number(openingQtyInput);
                    const hasPositiveOp = openingQtyInput.trim() !== '' && Number.isFinite(opRawNum) && opRawNum > 0;
                    const scaledOpQty = willNormalizeNewPack && hasPositiveOp ? roundStock3(opRawNum * newBoxVal) : (hasPositiveOp ? roundStock3(opRawNum) : 0);
                    const destName = openingTargetLoc === 'Central'
                      ? (isEnglish ? 'HQ Warehouse' : 'தலைமை கிடங்கு')
                      : (store.shops.find(s => s.id === openingTargetLoc)?.code || openingTargetLoc);
                    const opValidation = hasPositiveOp
                      ? validatePosSellingAndBaseQty(
                          scaledOpQty,
                          normTargetUnit || pUnit,
                          normTargetUnit || pUnit,
                          newBoxVal,
                          1,
                          baseUnits,
                          modalPackNorm.baseUnitId,
                          willNormalizeNewPack ? undefined : resolvedModalContentUnit
                        )
                      : null;
                    const rawValCost = openingCostInput.trim() !== '' ? (Number(openingCostInput) || 0) : (Number(pPurchasePrice) || 0);
                    const normValCost = willNormalizeNewPack && newBoxVal > 1 ? Number((rawValCost / newBoxVal).toFixed(4)) : rawValCost;
                    return (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Opening Location *' : 'இருப்பிடம் *'}</label>
                        <select value={openingTargetLoc} onChange={e => setOpeningTargetLoc(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                          <option value="Central">{isEnglish ? 'HQ Warehouse (Central)' : 'தலைமை கிடங்கு'}</option>
                          {store.shops.filter(s => s.status === 'Active').map(s => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
                        </select>
                      </div>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Opening Qty (${pUnit}) *` : `ஆரம்ப அளவு (${pUnit}) *`}</label>
                        <input type="number" step="0.001" min="0.001" value={openingQtyInput} onChange={e => setOpeningQtyInput(e.target.value)} placeholder={`e.g. 50 ${pUnit}`} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                      </div>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Valuation Cost / ${pUnit} (₹)` : `மதிப்பு / ${pUnit} (₹)`}</label>
                        <input type="number" step="0.01" min="0" value={openingCostInput} onChange={e => setOpeningCostInput(e.target.value)} placeholder="Optional" style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                      </div>
                      <div>
                        <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Opening Date' : 'தேதி'}</label>
                        <input type="date" value={openingDateInput} onChange={e => setOpeningDateInput(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                      </div>
                      {hasPositiveOp && (
                        <div
                          role="status"
                          style={{
                            gridColumn: '1 / -1',
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: `1px solid ${opValidation?.ok ? 'var(--bb-border)' : 'var(--bb-status-red)'}`,
                            background: 'var(--bb-surface)',
                            fontSize: 12,
                            fontWeight: 600,
                            color: opValidation?.ok ? 'var(--bb-accent-link)' : 'var(--bb-status-red)'
                          }}
                        >
                          {opValidation?.ok ? (
                            <>
                              {willNormalizeNewPack && newBoxVal > 1
                                ? `Normalized Opening Stock Preview: ${roundStock3(opRawNum)} ${pUnit} × ${newBoxVal} = +${scaledOpQty} ${normTargetUnit || pUnit} → ${destName}`
                                : `Opening Stock Preview: +${scaledOpQty} ${normTargetUnit || pUnit} → ${destName}`}
                              {normValCost > 0
                                ? ` · Valuation: ₹${Number((scaledOpQty * normValCost).toFixed(2))} (₹${normValCost} / ${normTargetUnit || pUnit})`
                                : ''}
                            </>
                          ) : (
                            opValidation?.error
                          )}
                        </div>
                      )}
                    </div>
                    );
                  })()}

                  {newStockMode === 'purchase' && renderSupplierReceivingSection()}
                </div>
              )}

              {/* SUB-MASTERS (Sellable SKUs shown in POS Search — parent Master hidden when Sub-Masters exist) */}
              <div style={{ gridColumn: '1 / -1', border: '1px solid var(--bb-border)', borderRadius: 10, padding: 14, background: 'var(--bb-surface-soft)', boxSizing: 'border-box' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 700 }}>
                      {isEnglish ? 'Sellable Sub-Masters (Shown in Shop POS · Deduct from Master)' : 'விற்பனை துணை-பொருட்கள் (POS-ல் மட்டும் தெரியும்)'}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>
                      {isEnglish
                        ? 'Example: "Soap Box" & "Soap Piece" — Cashiers search & bill only Sub-Masters with MRP + 3 Rates; parent Master stays hidden & tracks total stock.'
                        : 'உதாரணம்: "சோப்பு பெட்டி" & "சோப்பு துண்டு" — POS பில்லிங்கில் இவை மட்டுமே தெரியும், முதன்மை இருப்பு தானாகக் குறையும்.'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {pVariants.some(v => v.archived) && (
                      <button
                        type="button"
                        className="bb-btn-outline"
                        style={{ padding: '5px 9px', fontSize: 11.5 }}
                        onClick={() => setShowArchivedSubs(s => !s)}
                      >
                        {showArchivedSubs ? 'Hide Archived' : `Archived (${pVariants.filter(v => v.archived).length})`}
                      </button>
                    )}
                    <button
                      type="button"
                      className="bb-btn-outline"
                      style={{ padding: '5px 10px', fontSize: 11.5 }}
                      onClick={() => {
                        const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
                        usedCodes.add(pCode.trim().toUpperCase());
                        for (const existing of pVariants) {
                          if (existing.code) usedCodes.add(existing.code.toUpperCase());
                          if (existing.barcode) usedBarcodes.add(existing.barcode);
                        }
                        const shortName = pName.trim() || 'ITEM';
                        const pack = Math.max(1, Number(pBoxSize) || 12);
                        const spec = buildPackAndLoosePairSpec(
                          pUnit,
                          pack,
                          baseUnits,
                          modalUnitObj?.id,
                          resolvedModalContentUnit
                        );
                        const packSub = createEmptySubMaster(usedCodes, usedBarcodes, {
                          label: `${shortName} ${spec.packUnit}`,
                          unit: spec.packUnit,
                          factorToBase: spec.packFactor
                        });
                        const looseSub = createEmptySubMaster(usedCodes, usedBarcodes, {
                          label: `${shortName} ${spec.looseLabel}`,
                          unit: spec.looseUnit,
                          factorToBase: spec.looseFactor
                        });
                        setPVariants(prev => [...prev, packSub, looseSub]);
                      }}
                    >
                      + {isEnglish ? 'Pack & Loose Pair' : 'பேக் & தனி அலகு'}
                    </button>
                    <button
                      type="button"
                      className="bb-btn-outline"
                      style={{ padding: '5px 10px', fontSize: 11.5 }}
                      onClick={() => {
                        const existingForPresets = editingProdId ? store.products.find(x => x.id === editingProdId) : undefined;
                        const compat = deriveMasterCompatibilityRates(pVariants, existingForPresets);
                        const baseCost = Number(pPurchasePrice) || 0;
                        const baseR = compat.rate > 0 ? compat.rate : (baseCost > 0 ? Number((baseCost * 1.15).toFixed(2)) : 100);
                        const baseM = compat.mrp > 0 ? compat.mrp : baseR;
                        const baseW = compat.wholesaleRate > 0 ? compat.wholesaleRate : baseR;
                        const baseB = compat.branchRate > 0 ? compat.branchRate : baseR;
                        const box = Number(pBoxSize) || 25;
                        const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
                        usedCodes.add(pCode.trim().toUpperCase());
                        for (const existing of pVariants) {
                          if (existing.code) usedCodes.add(existing.code.toUpperCase());
                          if (existing.barcode) usedBarcodes.add(existing.barcode);
                        }
                        const shortName = pName.trim() || 'ITEM';
                        const presets: ProductVariant[] = getPresetVariantsForBaseUnit(
                          pUnit,
                          box,
                          baseUnits,
                          modalUnitObj?.id,
                          resolvedModalContentUnit
                        ).map((pr, idx) => {
                          const sCode = generateUniqueSubMasterCode(usedCodes, pCode.trim());
                          return {
                            id: `var-new-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
                            code: sCode,
                            barcode: generateSubMasterBarcode(usedBarcodes, pCode.trim(), sCode),
                            label: `${pr.label} ${shortName}`.trim(),
                            tamilLabel: pr.tamilLabel,
                            unit: pr.unit,
                            factorToBase: roundFactorPrecision(pr.factorToBase),
                            stockMode: 'master',
                            archived: false,
                            mrp: Number((baseM * pr.rateMultiplier).toFixed(2)),
                            rate: Number((baseR * pr.rateMultiplier).toFixed(2)),
                            wholesaleRate: Number((baseW * pr.rateMultiplier).toFixed(2)),
                            branchRate: Number((baseB * pr.rateMultiplier).toFixed(2)),
                            taxSlabId: pTaxSlabId
                          };
                        });
                        setPVariants(prev => [...prev, ...presets]);
                      }}
                    >
                      + {isEnglish ? 'Quick Presets' : 'விரைவு வகைகள்'}
                    </button>
                    <button
                      type="button"
                      className="bb-btn-primary"
                      style={{ padding: '5px 10px', fontSize: 11.5 }}
                      onClick={() => {
                        const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
                        usedCodes.add(pCode.trim().toUpperCase());
                        for (const existing of pVariants) {
                          if (existing.code) usedCodes.add(existing.code.toUpperCase());
                          if (existing.barcode) usedBarcodes.add(existing.barcode);
                        }
                        const created = createEmptySubMaster(usedCodes, usedBarcodes);
                        setPVariants(prev => [...prev, created]);
                      }}
                    >
                      <Plus size={12} /> {isEnglish ? 'Add Sub-Master' : 'துணை வகை சேர்'}
                    </button>
                  </div>
                </div>

                {pVariants.filter(v => !v.archived).length === 0 && (
                  <div className="bb-banner-amber" style={{ padding: '10px 12px', borderRadius: 8, fontSize: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <span>
                      {editingProdId
                        ? (isEnglish ? 'No Sub-Masters yet — this Master currently appears directly in POS. Add Sub-Masters (e.g. Box / Piece) to hide the Master and sell by pack.' : 'துணை-பொருட்கள் இல்லை — இப்போது முதன்மை பொருளே POS-ல் தோன்றும்.')
                        : (isEnglish ? 'Add at least 1 Sub-Master (e.g. Soap Box & Soap Piece) with MRP and Rates 1/2/3 before saving.' : 'சேமிப்பதற்கு முன் குறைந்தது 1 துணை-பொருளைச் சேர்க்கவும்.')}
                    </span>
                    <button
                      type="button"
                      className="bb-btn-outline"
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      onClick={() => {
                        const { usedCodes, usedBarcodes } = collectCatalogCodesAndBarcodes(editingProdId);
                        usedCodes.add(pCode.trim().toUpperCase());
                        for (const existing of pVariants) {
                          if (existing.code) usedCodes.add(existing.code.toUpperCase());
                          if (existing.barcode) usedBarcodes.add(existing.barcode);
                        }
                        const existingRate = editingProdId ? (store.products.find(x => x.id === editingProdId)?.rate || 0) : 0;
                        const existingMrp = editingProdId ? (store.products.find(x => x.id === editingProdId)?.mrp || existingRate) : 0;
                        const existingWs = editingProdId ? (store.products.find(x => x.id === editingProdId)?.wholesaleRate || existingRate) : 0;
                        const existingBr = editingProdId ? (store.products.find(x => x.id === editingProdId)?.branchRate || existingRate) : 0;
                        const created = createEmptySubMaster(usedCodes, usedBarcodes, existingRate > 0 ? {
                          mrp: existingMrp,
                          rate: existingRate,
                          wholesaleRate: existingWs,
                          branchRate: existingBr
                        } : {});
                        setPVariants(prev => [...prev, created]);
                      }}
                    >
                      + Add 1 Default Sub-Master
                    </button>
                  </div>
                )}

                {pVariants.filter(v => showArchivedSubs || !v.archived).length > 0 && (
                  <div style={{ overflowX: 'auto' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 830 }}>
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '82px minmax(150px, 1.35fr) 140px 80px 84px 84px 84px 70px',
                          gap: 8,
                          fontSize: 11,
                          fontWeight: 700,
                          color: 'var(--bb-text-secondary)',
                          padding: '0 8px'
                        }}
                      >
                        <span>Code</span>
                        <span>Sub-Master Name (POS Search)</span>
                        <span>Pack Size &amp; Unit</span>
                        <span>MRP (₹)</span>
                        <span>Rate 1 (Retail)</span>
                        <span>Rate 2 (Branch)</span>
                        <span>Rate 3 (W.Sale)</span>
                        <span style={{ textAlign: 'right' }}>Actions</span>
                      </div>
                      {pVariants.map((v, idx) => {
                        if (v.archived && !showArchivedSubs) return null;
                        const unitFactor = Math.max(
                          0.0001,
                          getUnitFactorToBase(v.unit, pUnit, Number(pBoxSize) || 1, baseUnits, modalUnitObj?.id, resolvedModalContentUnit)
                        );
                        const displaySize = roundStock3((v.factorToBase || 1) / unitFactor);
                        const isExpanded = Boolean(expandedSubRates[v.id]);
                        const masterCost = Number(pPurchasePrice) || 0;
                        const expectedCostForSub = roundStock3(masterCost * (v.factorToBase || 1));
                        const isBelowCost = masterCost > 0 && (v.rate || 0) > 0 && (v.rate || 0) < expectedCostForSub;
                        return (
                          <div
                            key={v.id}
                            style={{
                              background: v.archived ? 'var(--bb-surface-track)' : 'var(--bb-surface-card)',
                              opacity: v.archived ? 0.72 : 1,
                              padding: 8,
                              borderRadius: 8,
                              border: '1px solid var(--bb-border-soft)'
                            }}
                          >
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: '82px minmax(150px, 1.35fr) 140px 80px 84px 84px 84px 70px',
                                gap: 8,
                                alignItems: 'center'
                              }}
                            >
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--bb-accent-link)', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis' }} title={v.barcode || ''}>
                                  #{v.code || `S${idx + 1}`}
                                </div>
                                <div style={{ fontSize: 9.5, color: isBelowCost ? 'var(--bb-status-amber)' : 'var(--bb-text-muted)', fontWeight: isBelowCost ? 700 : 500 }}>
                                  {isBelowCost ? `⚠ <₹${expectedCostForSub}` : `−${roundStock3(v.factorToBase)} ${pUnit}`}
                                </div>
                              </div>
                              <input
                                value={v.label}
                                disabled={v.archived}
                                onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, label: e.target.value } : x))}
                                placeholder="e.g. Soap Box / 250g Manjal"
                                style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '5px 7px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 12 }}
                              />
                              <div style={{ display: 'flex', gap: 4, minWidth: 0 }}>
                                <input
                                  type="number"
                                  step="0.001"
                                  min="0.001"
                                  disabled={v.archived}
                                  value={sizeDrafts[v.id] !== undefined ? sizeDrafts[v.id] : String(displaySize)}
                                  onChange={e => {
                                    const raw = e.target.value;
                                    setSizeDrafts(prev => ({ ...prev, [v.id]: raw }));
                                    const parsed = parseFloat(raw);
                                    if (Number.isFinite(parsed) && parsed > 0) {
                                      const f = roundFactorPrecision(parsed * getUnitFactorToBase(v.unit, pUnit, Number(pBoxSize) || 1, baseUnits, modalUnitObj?.id, resolvedModalContentUnit));
                                      setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, factorToBase: f } : x));
                                    }
                                  }}
                                  onBlur={() => {
                                    const raw = sizeDrafts[v.id];
                                    if (raw !== undefined) {
                                      const parsed = parseFloat(raw);
                                      if (!Number.isFinite(parsed) || parsed <= 0) {
                                        const f = roundFactorPrecision(1 * getUnitFactorToBase(v.unit, pUnit, Number(pBoxSize) || 1, baseUnits, modalUnitObj?.id, resolvedModalContentUnit));
                                        setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, factorToBase: f } : x));
                                      }
                                      setSizeDrafts(prev => {
                                        const next = { ...prev };
                                        delete next[v.id];
                                        return next;
                                      });
                                    }
                                  }}
                                  style={{ width: 62, minWidth: 0, boxSizing: 'border-box', padding: '5px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 12 }}
                                />
                                <select
                                  value={v.unit}
                                  disabled={v.archived}
                                  onChange={e => {
                                    const nextUnit = e.target.value;
                                    setSizeDrafts(prev => {
                                      const next = { ...prev };
                                      delete next[v.id];
                                      return next;
                                    });
                                    const f = roundFactorPrecision(displaySize * getUnitFactorToBase(nextUnit, pUnit, Number(pBoxSize) || 1, baseUnits, modalUnitObj?.id, resolvedModalContentUnit));
                                    setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, unit: nextUnit, factorToBase: f } : x));
                                  }}
                                  style={{ flex: 1, minWidth: 0, boxSizing: 'border-box', padding: '5px 4px', borderRadius: 5, border: '1px solid var(--bb-border)', fontSize: 11.5 }}
                                >
                                  {Array.from(new Set([...getCompatibleUnits(pUnit, baseUnits, modalUnitObj?.id, resolvedModalContentUnit), ...availableBaseUnits, ...ALL_BASE_UNITS, ...(v.unit ? [v.unit] : [])])).map(u => (
                                    <option key={u} value={u}>{u}</option>
                                  ))}
                                </select>
                              </div>
                              {(['mrp', 'rate', 'branchRate', 'wholesaleRate'] as const).map(field => {
                                const draftKey = `${v.id}::${field}`;
                                const fallbackVal = field === 'branchRate' || field === 'wholesaleRate' ? (v[field] ?? v.rate) : v[field];
                                const displayVal = rateDrafts[draftKey] !== undefined ? rateDrafts[draftKey] : String(fallbackVal);
                                return (
                                  <input
                                    key={field}
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    disabled={v.archived}
                                    value={displayVal}
                                    onChange={e => {
                                      const raw = e.target.value;
                                      setRateDrafts(prev => ({ ...prev, [draftKey]: raw }));
                                      const parsed = parseFloat(raw);
                                      if (Number.isFinite(parsed) && parsed >= 0) {
                                        setPVariants(prev => prev.map((x, i) => (i === idx ? { ...x, [field]: parsed } : x)));
                                      }
                                    }}
                                    onBlur={() => {
                                      const raw = rateDrafts[draftKey];
                                      if (raw !== undefined) {
                                        const parsed = parseFloat(raw);
                                        const safe = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
                                        setPVariants(prev => prev.map((x, i) => (i === idx ? { ...x, [field]: safe } : x)));
                                        setRateDrafts(prev => {
                                          const next = { ...prev };
                                          delete next[draftKey];
                                          return next;
                                        });
                                      }
                                    }}
                                    style={{
                                      width: '100%',
                                      minWidth: 0,
                                      boxSizing: 'border-box',
                                      padding: '5px 6px',
                                      borderRadius: 5,
                                      border: '1px solid var(--bb-border)',
                                      fontSize: 12,
                                      ...(field === 'rate' ? { fontWeight: 700 } : {})
                                    }}
                                  />
                                );
                              })}
                              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
                                <button
                                  type="button"
                                  className="bb-btn-outline"
                                  style={{ padding: '4px 7px', fontSize: 11.5, fontWeight: 700 }}
                                  title={isEnglish ? 'Barcode & Deduction Details' : 'பார்கோடு & விவரங்கள்'}
                                  onClick={() => setExpandedSubRates(prev => ({ ...prev, [v.id]: !isExpanded }))}
                                >
                                  {isExpanded ? '−' : '+'}
                                </button>
                                {v.archived ? (
                                  <button
                                    type="button"
                                    className="bb-btn-outline"
                                    style={{ padding: '4px 7px', fontSize: 10.5 }}
                                    onClick={() => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, archived: false } : x))}
                                  >
                                    Restore
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="bb-btn-outline bb-btn-danger-outline"
                                    onClick={() => {
                                      if (v.id.startsWith('var-new-')) {
                                        setPVariants(prev => prev.filter((_, i) => i !== idx));
                                      } else {
                                        setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, archived: true } : x));
                                        onNotify({
                                          type: 'info',
                                          title: 'Sub-Master Archived',
                                          message: `"${v.label}" hidden from new POS billing while keeping past sales history intact.`
                                        });
                                      }
                                    }}
                                    style={{ padding: '4px 7px' }}
                                    title="Archive / Remove Sub-Master"
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                )}
                              </div>
                            </div>
                            {isExpanded && !v.archived && (
                              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8, marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--bb-border-soft)', fontSize: 11.5 }}>
                                <div>
                                  <span style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Deducts from Master HQ/Shop Pool:</span>
                                  <div style={{ fontWeight: 700, marginTop: 3 }}>{roundStock3(v.factorToBase)} {pUnit} {masterCost > 0 ? `(Cost ≈ ${formatINR(expectedCostForSub)})` : ''}</div>
                                </div>
                                <div>
                                  <label style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Tamil Label (Optional)</label>
                                  <input
                                    value={v.tamilLabel || ''}
                                    onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, tamilLabel: e.target.value } : x))}
                                    placeholder="e.g. பெட்டி / துண்டு"
                                    style={{ width: '100%', boxSizing: 'border-box', padding: '4px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', marginTop: 2 }}
                                  />
                                </div>
                                <div>
                                  <label style={{ color: 'var(--bb-text-muted)', fontWeight: 600 }}>Sub-Master Scannable Barcode</label>
                                  <input
                                    value={v.barcode || ''}
                                    onChange={e => setPVariants(prev => prev.map((x, i) => i === idx ? { ...x, barcode: e.target.value } : x))}
                                    style={{ width: '100%', boxSizing: 'border-box', padding: '4px 6px', borderRadius: 5, border: '1px solid var(--bb-border)', marginTop: 2, fontFamily: 'monospace' }}
                                  />
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              </>
              )}

              </fieldset>
              <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 8 }}>
                <button type="button" className="bb-btn-outline" onClick={() => { setProdModalOpen(false); setSizeDrafts({}); setRateDrafts({}); }}>{isEnglish ? 'Cancel' : 'ரத்து'}</button>
                <button
                  type="submit"
                  className="bb-btn-primary"
                  disabled={
                    purSubmitting ||
                    (!editingProdId &&
                      (modalEntryMode === 'existing' || newStockMode === 'purchase') &&
                      (mastersPurIntent.state === 'queued' || mastersPurIntent.state === 'outcome_unknown' || mastersPurIntent.state === 'submitting'))
                  }
                >
                  {purSubmitting
                    ? (isEnglish ? 'Submitting...' : 'சேமிக்கிறது...')
                    : editingProdId
                      ? (isEnglish ? 'Update Product' : 'பொருளைப் புதுப்பி')
                      : modalEntryMode === 'existing'
                        ? (isEnglish ? 'Save Stock Entry' : 'சரக்கு வரவைச் சேமி')
                        : newStockMode === 'purchase'
                          ? (isEnglish ? 'Save Product & Receive Stock' : 'பொருள் சேர்த்து சரக்கு பெறுக')
                          : (isEnglish ? 'Save New Product' : 'புதிய பொருள் சேமி')}
                </button>
              </div>
            </form>
          </div>
        </div>
        );
      })()}

      {/* BARCODE STICKER GENERATOR MODAL */}
      {barcodeProd && (() => {
        const activeSubList = (barcodeProd.variants || []).filter(v => !v.archived);
        const chosenSub =
          barcodeVariantId !== '__parent__'
            ? (activeSubList.find(v => v.id === barcodeVariantId) || (barcodeVariantId === '__auto__' ? activeSubList[0] : undefined))
            : undefined;
        const stickerTitle = chosenSub ? chosenSub.label : barcodeProd.name;
        const stickerSubText = chosenSub ? (chosenSub.tamilLabel || barcodeProd.tamilName) : barcodeProd.tamilName;
        const stickerBarcode = chosenSub ? (chosenSub.barcode || barcodeProd.barcode) : barcodeProd.barcode;
        const stickerMrp = chosenSub ? chosenSub.mrp : barcodeProd.mrp;
        const stickerRate = chosenSub ? chosenSub.rate : barcodeProd.rate;
        const svgData = generateCode39Bars(stickerBarcode || barcodeProd.code);
        return (
          <div
            className="bb-print-only-modal"
            style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 95, padding: 16 }}
            onClick={() => setBarcodeProd(null)}
          >
            <div className="bb-card" style={{ width: 'min(780px, 95vw)', maxHeight: '88vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
              <div className="bb-no-print" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
                <strong style={{ fontSize: 15.5, color: 'var(--bb-accent-link)' }}>{isEnglish ? 'Barcode Sticker Print:' : 'பார்கோடு லேபல் அச்சு:'} {stickerTitle}</strong>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  {activeSubList.length > 0 && (
                    <select
                      value={chosenSub?.id || '__parent__'}
                      onChange={e => setBarcodeVariantId(e.target.value)}
                      style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)', fontSize: 12 }}
                    >
                      {activeSubList.map(sv => (
                        <option key={sv.id} value={sv.id}>{sv.label} (₹{sv.rate})</option>
                      ))}
                      <option value="__parent__">Master Label ({barcodeProd.name})</option>
                    </select>
                  )}
                  <input type="number" min="1" max="24" value={labelQty} onChange={e => setLabelQty(e.target.value)} style={{ width: 60, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--bb-border)' }} />
                  <button type="button" className="bb-btn-primary" onClick={() => window.print()}><Printer size={14} /> {isEnglish ? 'Print Labels' : 'அச்சிடு'}</button>
                  <button type="button" className="bb-btn-outline" style={{ color: 'var(--bb-text-muted)' }} aria-label="Close barcode sticker print" onClick={() => setBarcodeProd(null)}><X size={14} /></button>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(225px, 1fr))', gap: 10 }}>
                {Array.from({ length: Math.min(24, Math.max(1, Number(labelQty) || 1)) }, (_, idx) => {
                  const showSubLine = Boolean(stickerSubText && !stickerTitle.includes(stickerSubText));
                  return (
                    <div
                      key={idx}
                      style={{
                        border: '1px dashed #94A3B8',
                        borderRadius: 4,
                        padding: '6px 10px',
                        textAlign: 'center',
                        background: '#FFFFFF',
                        color: '#0F172A',
                        aspectRatio: '2 / 1',
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                        boxSizing: 'border-box'
                      }}
                    >
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 9, fontWeight: 700, letterSpacing: 0.4, color: '#334155' }}>
                          <span>{(store.company?.name || 'STORE').toUpperCase()}</span>
                          <span>#{barcodeProd.code}</span>
                        </div>
                        <div style={{ fontSize: 11, fontWeight: 700, lineHeight: 1.15, marginTop: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {stickerTitle}{showSubLine ? ` · ${stickerSubText}` : ''}
                        </div>
                      </div>
                      <div>
                        <svg
                          viewBox={`0 0 ${svgData.totalWidth} 32`}
                          preserveAspectRatio="none"
                          style={{ margin: '2px auto', height: 32, width: '94%', display: 'block' }}
                          aria-label={`Barcode ${stickerBarcode || barcodeProd.code}`}
                        >
                          {svgData.bars.map((b, bi) => (
                            <rect key={bi} x={b.x} y={0} width={b.w} height={32} fill="#0F172A" />
                          ))}
                        </svg>
                        <div style={{ fontSize: 9.5, fontFamily: 'monospace', letterSpacing: 1.2, lineHeight: 1 }}>{stickerBarcode}</div>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, fontWeight: 800, borderTop: '1px solid #E2E8F0', paddingTop: 2 }}>
                        <span>MRP {formatINR(stickerMrp)}</span>
                        <span>Rate {formatINR(stickerRate)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}

      {/* EXCEL / CSV BULK PRODUCT IMPORTER MODAL */}
      {importModalOpen && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 95, padding: 16 }}
          onClick={() => setImportModalOpen(false)}
        >
          <div
            ref={importDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="bb-bulk-import-title"
            tabIndex={-1}
            data-bb-top-modal="bulk-import"
            className="bb-card"
            style={{ width: 'min(1040px, 96vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column', gap: 14, overflow: 'hidden' }}
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div>
                <h3 id="bb-bulk-import-title" style={{ margin: 0, fontSize: 16.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <FileSpreadsheet size={18} color="var(--bb-accent-link)" aria-hidden="true" />
                  {isEnglish ? 'Bulk Import Products & Sub-Masters (Excel / CSV)' : 'பொருட்களை மொத்தமாக இறக்குமதி செய் (Excel / CSV)'}
                </h3>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  Supports Barakah 3-sheet template (Products, SubMasters, ShopOpeningStock) or Client Draft format with validation highlights.
                </div>
              </div>
              <button
                ref={importCloseBtnRef}
                type="button"
                className="bb-btn-outline"
                aria-label={isEnglish ? 'Close bulk import dialog' : 'இறக்குமதி சாளரத்தை மூடு'}
                style={{ color: 'var(--bb-text-muted)' }}
                onClick={() => setImportModalOpen(false)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>

            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', padding: 12, borderRadius: 10, background: 'var(--bb-surface-soft)', border: '1px dashed var(--bb-border)' }}>
              <input
                ref={importFileRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                style={{ display: 'none' }}
                onChange={handleImportFileSelected}
              />
              <button type="button" className="bb-btn-primary" onClick={() => importFileRef.current?.click()}>
                <Upload size={14} /> {importFileName ? 'Choose Another File' : 'Upload Excel / CSV'}
              </button>
              <button type="button" className="bb-btn-outline" onClick={downloadProductImportTemplate}>
                <Download size={14} /> Download Sample Template (.xlsx)
              </button>
              {importFileName && (
                <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--bb-accent-link)' }}>
                  Loaded: {importFileName}
                </span>
              )}
            </div>

            {importParsed && (
              <>
                {/* Validation Summary Pills */}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span className="bb-badge bb-badge-green">
                      <CheckCircle2 size={12} style={{ marginRight: 4 }} />
                      {importParsed.okCount} Clean
                    </span>
                    <span className="bb-badge bb-badge-amber">
                      <AlertTriangle size={12} style={{ marginRight: 4 }} />
                      {importParsed.warningCount} Warnings (Purchase=0 / Retail&lt;Purchase / Duplicates)
                    </span>
                    {importParsed.errorCount > 0 && (
                      <span className="bb-badge bb-badge-red">
                        {importParsed.errorCount} Errors (Skipped)
                      </span>
                    )}
                    <span style={{ fontSize: 12, color: 'var(--bb-text-secondary)' }}>
                      {importParsed.products.length} Ready Masters · Format: <strong>{importParsed.formatDetected === 'client_draft' ? 'Client Draft (Grouped)' : 'Standard Template'}</strong>
                    </span>
                  </div>

                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      value={importFilter}
                      onChange={e => setImportFilter(e.target.value as 'all' | 'issues')}
                      style={{ padding: '5px 9px', borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }}
                    >
                      <option value="all">Show All ({importParsed.previewRows.length})</option>
                      <option value="issues">Issues Only ({importParsed.warningCount + importParsed.errorCount})</option>
                    </select>
                    <select
                      value={importDupMode}
                      onChange={e => setImportDupMode(e.target.value as 'skip' | 'update')}
                      style={{ padding: '5px 9px', borderRadius: 7, border: '1px solid var(--bb-border)', fontSize: 12 }}
                    >
                      <option value="skip">Existing Codes: Skip ({importParsed.existingDuplicateCount})</option>
                      <option value="update">Existing Codes: Update Existing</option>
                    </select>
                  </div>
                </div>

                {(importParsed.newCategories.length > 0 || importParsed.newBaseUnits.length > 0) && (
                  <div style={{ fontSize: 12, color: 'var(--bb-status-teal)', background: 'var(--bb-info-bg)', padding: '7px 11px', borderRadius: 8, border: '1px solid var(--bb-info-border)' }}>
                    {importParsed.newCategories.length > 0 && (
                      <span><strong>Auto-add Categories:</strong> {importParsed.newCategories.join(', ')} &nbsp; </span>
                    )}
                    {importParsed.newBaseUnits.length > 0 && (
                      <span><strong>Auto-add Base Units:</strong> {importParsed.newBaseUnits.join(', ')}</span>
                    )}
                  </div>
                )}

                {/* Preview Table */}
                <div style={{ flex: 1, overflow: 'auto', border: '1px solid var(--bb-border-soft)', borderRadius: 8 }}>
                  <table className="bb-table" style={{ fontSize: 12 }}>
                    <thead>
                      <tr>
                        <th>Row</th>
                        <th>Code</th>
                        <th>Product Name</th>
                        <th>Unit</th>
                        <th>Sub-Masters</th>
                        <th>Purchase</th>
                        <th>MRP</th>
                        <th>Retail</th>
                        <th>Validation Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importParsed.previewRows
                        .filter(r => importFilter === 'all' || r.severity !== 'ok')
                        .map((r, i) => {
                          const rowClass =
                            r.severity === 'error'
                              ? 'bb-import-row-error'
                              : r.severity === 'warning'
                                ? 'bb-import-row-warn'
                                : 'bb-import-row-ok';
                          return (
                            <tr key={`${r.sourceRow}-${i}`} className={rowClass}>
                              <td>{r.sourceRow}</td>
                              <td style={{ fontWeight: 700 }}>#{r.code || '—'}</td>
                              <td style={{ fontFamily: "'Noto Sans Tamil', sans-serif", fontWeight: 600 }}>{r.name || '—'}</td>
                              <td>{r.unit}</td>
                              <td>{r.subMastersCount > 0 ? `${r.subMastersCount} sub` : '—'}</td>
                              <td style={{ color: r.purchasePrice === 0 ? 'var(--bb-status-amber)' : 'inherit', fontWeight: r.purchasePrice === 0 ? 700 : 400 }}>
                                {formatINR(r.purchasePrice)}
                              </td>
                              <td>{formatINR(r.mrp)}</td>
                              <td style={{ color: r.purchasePrice > 0 && r.rate < r.purchasePrice ? 'var(--bb-status-red)' : 'inherit', fontWeight: 700 }}>
                                {formatINR(r.rate)}
                              </td>
                              <td>
                                {r.messages.length === 0 ? (
                                  <span className="bb-badge bb-badge-green">OK</span>
                                ) : (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                    {r.messages.map((m, mi) => (
                                      <span
                                        key={mi}
                                        style={{
                                          fontSize: 11,
                                          fontWeight: 600,
                                          color: r.severity === 'error' ? 'var(--bb-status-red)' : 'var(--bb-status-amber)'
                                        }}
                                      >
                                        • {m}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                  <button type="button" className="bb-btn-outline" onClick={() => setImportModalOpen(false)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="bb-btn-primary"
                    disabled={importParsed.products.length === 0}
                    onClick={handleConfirmExcelImport}
                  >
                    <CheckCircle2 size={14} /> Import {importParsed.products.length} Valid Products
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
