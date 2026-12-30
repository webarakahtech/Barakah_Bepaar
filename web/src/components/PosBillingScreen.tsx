import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Product, CartItem, Customer, PaymentDetails, PosPaymentMode, UpiSlotId, Invoice, Estimation } from '../types';
import { SEED_PRODUCTS, SEED_CUSTOMERS } from '../data/seedData';
import { PaymentModal } from './PaymentModal';
import { ThermalReceiptModal } from './ThermalReceiptModal';
import { GridNumericInput } from './GridCellInput';
import {
  awaitPendingBillEnqueue,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  saveAdminStore,
  getSharedProductsForPos,
  getSharedCustomersForPos,
  getSharedInvoicesForPos,
  getNextInvoiceSeqForShop,
  getConfiguredUpiAccounts,
  upsertCustomerInStore,
  UpiAccountConfig
} from '../lib/shopStore';
import {
  getOutboxStorageError,
  hasSqliteDesktopBridge,
  STORE_SYNCED_EVENT
} from '../lib/offlineSync';
import { checkAndEnforceActiveAuthExpiry, getApiSessionIdentity } from '../lib/apiClient';
import { getCompatibleUnits, getUnitFactorToBase, summarizePosCartQuantities, validatePosSellingAndBaseQty } from '../lib/uom';
import {
  applyActiveOfferWithSubMasters,
  apportionPosInvoiceTax,
  buildPosProductSearchIndex,
  checkCumulativeCartMasterStock,
  computeInclusiveTaxAmount,
  computeInvoiceNetRoundOff,
  computeInvoiceSurchargeBreakdown,
  computePosLineTotal,
  computePosTaxBreakdown,
  computePosUnitChangeQuote,
  filterAndRankPosProductsIndexed,
  findDirectPosProductMatchIndexed,
  findScaleBarcodeProductMatch,
  formatPosQty,
  formatPosUnitRate,
  formatStrictStockBlockMessage,
  isRateBelowFloor,
  resolveInvoiceBillTaxClassification,
  resolvePosRateAndFloorForTier,
  round2,
  roundRate6,
  validateEntireCartStrictStock,
  validatePosFinancialInputs
} from '../lib/posBillingHelpers';
import { triggerAuthorizedCashDrawer } from '../lib/hardwareBridge';
import { formatPackAndPiecesBreakdown } from '../lib/masterHelpers';
import { extractTamilSegment, formatUnifiedProductName } from '../lib/tamilKeyboard';
import { posAlert, posConfirm } from '../lib/posDialog';
import { scrollActiveRowIntoView } from '../lib/keyboardNav';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';
import '../styles/classicTheme.css';

const parseDMY = (rawStr: string): number | null => {
  const clean = rawStr.trim();
  const iso = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])).getTime();
  }
  const parts = clean.split('/');
  if (parts.length !== 3) return null;
  const [d, m, y] = parts.map(Number);
  if (!d || !m || !y) return null;
  const fullYear = y < 100 ? 2000 + y : y;
  return new Date(fullYear, m - 1, d).getTime();
};

const POS_BCODE_PREF_KEY = 'barakah_pos_bcode_enabled_v1';

const loadBcodePreference = (): boolean => {
  try {
    const saved = localStorage.getItem(POS_BCODE_PREF_KEY);
    return saved === null ? true : saved === 'true';
  } catch {
    return true;
  }
};

// Isolated 1-second clock prevents full 4,000-line POS tree re-renders every second
const PosLiveClock: React.FC = React.memo(() => {
  const [timeText, setTimeText] = useState(() =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  );
  useEffect(() => {
    const timer = setInterval(() => {
      setTimeText(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    }, 1000);
    return () => clearInterval(timer);
  }, []);
  return <span>{timeText}</span>;
});

interface PosBillingScreenProps {
  onOpenSettings: () => void;
  isEnglishMode: boolean;
  onToggleLanguage?: (isEnglish: boolean) => void;
  isOverlayOpen?: boolean;
  cashierUsername?: string;
  shopId?: string;
}

export const PosBillingScreen: React.FC<PosBillingScreenProps> = ({
  onOpenSettings,
  isEnglishMode,
  onToggleLanguage,
  isOverlayOpen = false,
  cashierUsername = 'SHOP1',
  shopId
}) => {
  const apiIdentity = getApiSessionIdentity();
  const canViewCostPricing = apiIdentity
    ? Boolean(apiIdentity.canViewFinancialCosts || apiIdentity.role === 'Administrator')
    : cashierUsername.trim().toLowerCase() === 'admin';
  // Data (two-way synced with Admin HQ store for this shop)
  const [products, setProducts] = useState<Product[]>(() => getSharedProductsForPos(shopId));
  const [customers, setCustomers] = useState<Customer[]>(() => getSharedCustomersForPos());
  const [activeCustomer, setActiveCustomer] = useState<Customer>(() => getSharedCustomersForPos()[0] || SEED_CUSTOMERS[0]); // Default F1 Cash
  const [upiAccounts, setUpiAccounts] = useState<UpiAccountConfig[]>(() => getConfiguredUpiAccounts());

  useEffect(() => {
    const refreshCatalog = () => {
      setProducts(getSharedProductsForPos(shopId));
      setCustomers(getSharedCustomersForPos());
      setInvoicesHistory(getSharedInvoicesForPos(shopId));
      setUpiAccounts(getConfiguredUpiAccounts());
    };
    window.addEventListener(STORE_SYNCED_EVENT, refreshCatalog);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refreshCatalog);
  }, [shopId]);

  // Reload catalog whenever a Masters / Transactions overlay closes back to the Sales Terminal
  const prevOverlayOpen = useRef(isOverlayOpen);
  useEffect(() => {
    if (prevOverlayOpen.current && !isOverlayOpen) {
      setProducts(getSharedProductsForPos(shopId));
      setCustomers(getSharedCustomersForPos());
      setInvoicesHistory(getSharedInvoicesForPos(shopId));
      setUpiAccounts(getConfiguredUpiAccounts());
      barcodeRef.current?.focus();
    }
    prevOverlayOpen.current = isOverlayOpen;
  }, [isOverlayOpen, shopId]);

  // Checkboxes matching reference (Slide 30 / 1000x1000.webp)
  const [isGstEnabled, setIsGstEnabled] = useState(true);
  const [disableWeighingMachine, setDisableWeighingMachine] = useState(false);
  const [isEstimateMode, setIsEstimateMode] = useState(false);
  const [showBarcodeCol, setShowBarcodeCol] = useState<boolean>(() => loadBcodePreference());
  const isEnglishOnly = isEnglishMode;
  const [showName, setShowName] = useState(true);
  const [hardwareWarningMsg, setHardwareWarningMsg] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(POS_BCODE_PREF_KEY, String(showBarcodeCol));
    } catch {}
    if (!showBarcodeCol) {
      setEntryBarcode('');
      setIsAutoCompleteOpen(false);
    }
  }, [showBarcodeCol]);

  // Active Tab
  const [activeTab, setActiveTab] = useState<'info' | 'list'>('info');

  // Invoice & Customer Fields
  const [invoiceNo, setInvoiceNo] = useState(() => `SI${getNextInvoiceSeqForShop(shopId)}`);
  const [invoiceDate, setInvoiceDate] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [rateType, setRateType] = useState('1 RRate');
  const [customerCodeInput, setCustomerCodeInput] = useState('F1');
  const [customerNameInput, setCustomerNameInput] = useState('Cash');
  const [customerPointsInput, setCustomerPointsInput] = useState(() => ((getSharedCustomersForPos()[0] || SEED_CUSTOMERS[0]).points ?? 0).toFixed(2));
  const [customerPrevPurchaseInput, setCustomerPrevPurchaseInput] = useState(() => (getSharedCustomersForPos()[0] || SEED_CUSTOMERS[0]).previousPurchase || '04/01/23');
  const [customerBalanceInput, setCustomerBalanceInput] = useState(() => (getSharedCustomersForPos()[0] || SEED_CUSTOMERS[0]).balance.toFixed(2));
  const [infoNote, setInfoNote] = useState('');

  // Keyboard dropdown states for Invoice No & Customer Name
  const [isInvoicePickerOpen, setIsInvoicePickerOpen] = useState(false);
  const [invoicePickerIdx, setInvoicePickerIdx] = useState(0);
  const [isCustomerDropOpen, setIsCustomerDropOpen] = useState(false);
  const [customerDropIdx, setCustomerDropIdx] = useState(0);

  // Cart
  const [cartItems, setCartItems] = useState<CartItem[]>([]);
  const [selectedRowIndex, setSelectedRowIndex] = useState<number>(-1);
  const [selectedColIndex, setSelectedColIndex] = useState<number>(0);

  // Product Entry Form state
  const [entryBarcode, setEntryBarcode] = useState('');
  const [entryCode, setEntryCode] = useState('');
  const [entryName, setEntryName] = useState('');
  const [entryMrp, setEntryMrp] = useState('0.00');
  const [entryRate, setEntryRate] = useState('0.00');
  const [entryPRate, setEntryPRate] = useState('');
  const [entryQty, setEntryQty] = useState('1');
  const [entryUnit, setEntryUnit] = useState('');
  const [entryValue, setEntryValue] = useState('0.00');
  const [entryGst, setEntryGst] = useState('0');
  const [entryCess, setEntryCess] = useState('0');
  const [entryAcess, setEntryAcess] = useState('0.00');
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [expiryAlertMsg, setExpiryAlertMsg] = useState('');

  // Image 1: Multi-MRP Rate Slab Selector Popup (MRP | RATE | PRATE)
  const [isRateSlabOpen, setIsRateSlabOpen] = useState(false);
  const [rateSlabs, setRateSlabs] = useState<{ mrp: number; rate: number; prate: number }[]>([]);
  const [slabRowIdx, setSlabRowIdx] = useState(0);
  const [slabColIdx, setSlabColIdx] = useState(1);

  // Image 2: Inline F6 Search Customer state
  const [custSearchBy, setCustSearchBy] = useState<'name' | 'phone1' | 'phone2' | 'cell'>('phone1');
  const [custSearchTerm, setCustSearchTerm] = useState('');
  const [custSearchRowIdx, setCustSearchRowIdx] = useState(0);
  const [custSearchColIdx, setCustSearchColIdx] = useState(5);

  // Autocomplete
  const [isAutoCompleteOpen, setIsAutoCompleteOpen] = useState(false);
  const [autoCompleteIndex, setAutoCompleteIndex] = useState(0);

  // Modals, Payment Mode & Bill Edit state
  const [isSaveConfirmOpen, setIsSaveConfirmOpen] = useState(false);
  const saveModalRef = useRef<HTMLDivElement>(null);
  const holdModalRef = useRef<HTMLDivElement>(null);
  const holdYesBtnRef = useRef<HTMLButtonElement>(null);
  const [savePaidAmt, setSavePaidAmt] = useState('0.00');
  const [savePayMode, setSavePayMode] = useState<PosPaymentMode>('CASH');
  const [saveUpiSlot, setSaveUpiSlot] = useState<UpiSlotId>('UPI_1');
  const [saveSplitCash, setSaveSplitCash] = useState('0');
  const [saveSplitUpi, setSaveSplitUpi] = useState('0');
  const [saveSplitCard, setSaveSplitCard] = useState('0');
  const [saveCardSurchargePct, setSaveCardSurchargePct] = useState('0');
  const [savePrintReceipt, setSavePrintReceipt] = useState(true);
  const [editingBillId, setEditingBillId] = useState<string | null>(null);
  const [editingOriginalInv, setEditingOriginalInv] = useState<Invoice | null>(null);
  const [expandedListBillId, setExpandedListBillId] = useState<string | null>(null);
  const [isHoldConfirmOpen, setIsHoldConfirmOpen] = useState(false);
  const [isHoldListOpen, setIsHoldListOpen] = useState(false);
  const [holdListIndex, setHoldListIndex] = useState(0);
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);
  const [isCustomerSearchOpen, setIsCustomerSearchOpen] = useState(false);

  // Parked Bills Queue (Slide 35 F12 banner) & Sales List History (Slide 39)
  const holdStorageKey = `barakah_pos_holds_${shopId || 'default'}`;
  const estStorageKey = `barakah_pos_estimates_${shopId || 'default'}`;
  const [heldBills, setHeldBills] = useState<{ id: string; ticket: string; customer: string; customerObj?: Customer; billDiscAmt?: string; deliveryCharge?: string; miscAmt?: string; rateType?: string; count: number; total: number; items: CartItem[] }[]>(() => {
    try {
      const raw = localStorage.getItem(holdStorageKey);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  });
  const [savedEstimates, setSavedEstimates] = useState<Estimation[]>(() => {
    try {
      const raw = localStorage.getItem(estStorageKey);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  });
  useEffect(() => {
    try { localStorage.setItem(holdStorageKey, JSON.stringify(heldBills)); } catch {}
  }, [holdStorageKey, heldBills]);
  useEffect(() => {
    try { localStorage.setItem(estStorageKey, JSON.stringify(savedEstimates)); } catch {}
  }, [estStorageKey, savedEstimates]);

  const [invoicesHistory, setInvoicesHistory] = useState<Invoice[]>(() => getSharedInvoicesForPos(shopId));
  const [historyIdx, setHistoryIdx] = useState<number | null>(null);
  const [nextInvoiceSeq, setNextInvoiceSeq] = useState<number>(() => getNextInvoiceSeqForShop(shopId));
  const [listFilterInv, setListFilterInv] = useState('');
  const [listFilterAmt, setListFilterAmt] = useState('');
  const [listFilterCust, setListFilterCust] = useState('');
  const [isDateFilterOpen, setIsDateFilterOpen] = useState(false);
  const [dateFilterFrom, setDateFilterFrom] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [dateFilterTo, setDateFilterTo] = useState(() => new Date().toLocaleDateString('en-GB'));
  const [appliedFromDate, setAppliedFromDate] = useState('');
  const [appliedToDate, setAppliedToDate] = useState('');
  const [listSelectedRow, setListSelectedRow] = useState(0);
  const [listSelectedCol, setListSelectedCol] = useState(0);
  const [latestInvoice, setLatestInvoice] = useState<Invoice | null>(null);
  const [changeReturnedAmt, setChangeReturnedAmt] = useState('0.00');
  const [billDiscPct, setBillDiscPct] = useState('0.00');
  const [billDiscAmt, setBillDiscAmt] = useState('0.00');
  const [deliveryCharge, setDeliveryCharge] = useState('0.00');
  const [miscAmt, setMiscAmt] = useState('0.00');
  const [otherAmt, setOtherAmt] = useState('0.00');
  const [summaryPaidAmt, setSummaryPaidAmt] = useState('0.00');
  const [pointsUsed, setPointsUsed] = useState('0.00');

  // Input & grid refs
  const barcodeRef = useRef<HTMLInputElement>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const qtyRef = useRef<HTMLInputElement>(null);
  const focusProductEntry = () => {
    if (showBarcodeCol && barcodeRef.current) {
      barcodeRef.current.focus();
    } else {
      codeInputRef.current?.focus();
    }
  };
  const nameRef = useRef<HTMLInputElement>(null);
  const cartGridRef = useRef<HTMLDivElement>(null);
  const listGridRef = useRef<HTMLDivElement>(null);
  const autoCompleteOverlayRef = useRef<HTMLDivElement>(null);
  const invoicePickerRef = useRef<HTMLDivElement>(null);
  const customerDropRef = useRef<HTMLDivElement>(null);
  const custSearchGridRef = useRef<HTMLDivElement>(null);

  // Auto-scroll highlighted rows into view on ArrowUp/ArrowDown navigation
  useEffect(() => {
    if (isAutoCompleteOpen) scrollActiveRowIntoView(autoCompleteOverlayRef.current);
  }, [isAutoCompleteOpen, autoCompleteIndex, entryName, entryBarcode]);

  useEffect(() => {
    if (isInvoicePickerOpen) scrollActiveRowIntoView(invoicePickerRef.current);
  }, [isInvoicePickerOpen, invoicePickerIdx]);

  useEffect(() => {
    if (isCustomerDropOpen) scrollActiveRowIntoView(customerDropRef.current);
  }, [isCustomerDropOpen, customerDropIdx]);

  useEffect(() => {
    if (isCustomerSearchOpen) scrollActiveRowIntoView(custSearchGridRef.current);
  }, [isCustomerSearchOpen, custSearchRowIdx]);

  useEffect(() => {
    if (activeTab === 'list') scrollActiveRowIntoView(listGridRef.current);
  }, [activeTab, listSelectedRow]);

  // Initial focus on active product entry box (Barcode when BCODE enabled, Code when disabled)
  useEffect(() => {
    focusProductEntry();
  }, [showBarcodeCol]);

  // Calculate Rate & Floor based on selected product and rate type
  const getProductRate = (prod: Product): number => {
    return resolvePosRateAndFloorForTier(prod, rateType).rate;
  };

  // Pre-normalized O(1) barcode/code lookup index + capped ranking for 10,000+ SKU responsiveness
  const productSearchIndex = useMemo(() => buildPosProductSearchIndex(products), [products]);
  const filteredProducts = useMemo(
    () =>
      filterAndRankPosProductsIndexed(
        productSearchIndex,
        showBarcodeCol ? (entryName || entryBarcode) : (entryName || entryCode),
        80,
        { allowBarcodeLookup: showBarcodeCol }
      ),
    [productSearchIndex, entryName, entryBarcode, entryCode, showBarcodeCol]
  );

  const getProductSlabs = (prod: Product): { mrp: number; rate: number; prate: number }[] => {
    const adminProd = loadAdminStore().products.find(p => p.id === (prod.baseProductId || prod.id) || p.code === prod.code);
    const prodFactor = prod.factorToBase || 1;
    const adminPurchasePrice = adminProd && typeof adminProd.purchasePrice === 'number' ? adminProd.purchasePrice : 0;
    const pCost = !canViewCostPricing
      ? 0
      : adminProd
        ? roundRate6(adminPurchasePrice * prodFactor)
        : roundRate6(prod.rate * 0.85);
    const floor = prod.hqBaseRate ?? prod.rate;
    const slabs: { mrp: number; rate: number; prate: number }[] = [];
    const pushUnique = (mrp: number, rate: number) => {
      const clampedRate = Math.max(floor, rate);
      if (clampedRate > 0 && !slabs.some(s => Math.abs(s.rate - clampedRate) < 1e-6)) {
        slabs.push({ mrp: mrp || clampedRate, rate: clampedRate, prate: pCost });
      }
    };
    pushUnique(prod.mrp, getProductRate(prod));
    if (prod.rate !== getProductRate(prod)) pushUnique(prod.mrp, prod.rate);
    if (prod.wholesaleRate) pushUnique(prod.mrp, prod.wholesaleRate);
    if (prod.branchRate) pushUnique(prod.mrp, prod.branchRate);
    (adminProd?.extraRates || []).forEach(tier => pushUnique(prod.mrp, tier.rate));
    return slabs.length > 0 ? slabs : [{ mrp: prod.mrp, rate: Math.max(floor, prod.rate), prate: pCost }];
  };

  const applyRateSlab = (slab: { mrp: number; rate: number; prate: number }) => {
    setEntryMrp(formatPosUnitRate(slab.mrp));
    setEntryRate(formatPosUnitRate(slab.rate));
    setEntryPRate(canViewCostPricing ? formatPosUnitRate(slab.prate) : '');
    const q = parseFloat(entryQty) || 1;
    setEntryValue(computePosLineTotal(q, slab.rate).toFixed(2));
    setIsRateSlabOpen(false);
    qtyRef.current?.focus();
  };

  const getTaxPercentFromSlab = (taxSlabId?: string): number => {
    const cleanId = (taxSlabId || '').trim();
    if (!cleanId) return 0;
    const configuredSlabs = loadAdminStore().taxSlabs || [];
    const matched = configuredSlabs.find(t => t.id.trim().toUpperCase() === cleanId.toUpperCase());
    if (matched) {
      return Number(((matched.cgst || 0) + (matched.sgst || 0) + (matched.cess || 0)).toFixed(2));
    }
    return 0;
  };

  // Select a product from autocomplete
  const handleSelectProduct = (prod: Product) => {
    setSelectedProduct(prod);
    setEntryCode(prod.code);
    setEntryBarcode(showBarcodeCol ? prod.barcode : '');
    setEntryName(prod.name);
    setEntryMrp(formatPosUnitRate(prod.mrp));
    const r = getProductRate(prod);
    setEntryRate(formatPosUnitRate(r));
    const q = prod.isDecimal ? '1.000' : '1';
    setEntryQty(q);
    setEntryUnit(prod.variantId ? '__variant__' : prod.unit);
    setEntryValue(computePosLineTotal(parseFloat(q), r).toFixed(2));
    const adminSel = loadAdminStore();
    const selMaster = adminSel.products.find(p => p.id === (prod.baseProductId || prod.id));
    const selVariantSlab = prod.variantId ? selMaster?.variants?.find(v => v.id === prod.variantId)?.taxSlabId : undefined;
    setEntryGst(String(getTaxPercentFromSlab(selVariantSlab || prod.taxSlabId || selMaster?.taxSlabId)));
    const slabs = getProductSlabs(prod);
    setEntryPRate(canViewCostPricing ? formatPosUnitRate(slabs[slabs.length - 1].prate) : '');
    setIsAutoCompleteOpen(false);
    // Check near-expiry or expired batches for this product
    try {
      const adminBatches = loadAdminStore().stockBatches || [];
      const matchingBatches = adminBatches
        .filter((b): b is typeof b & { expiryDate: string } =>
          b.qty > 0 && Boolean(b.expiryDate) && (b.productId === prod.id || b.productName === prod.name)
        )
        .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
      if (matchingBatches.length > 0) {
        const soonest = matchingBatches[0];
        const daysLeft = Math.ceil((new Date(soonest.expiryDate).getTime() - Date.now()) / 86400000);
        if (daysLeft <= 0) {
          setExpiryAlertMsg(`EXPIRED LOT ${soonest.batchNo} (${soonest.expiryDate})`);
        } else if (daysLeft <= 30) {
          setExpiryAlertMsg(`Near Expiry: ${daysLeft}d left (${soonest.batchNo})`);
        } else {
          setExpiryAlertMsg('');
        }
      } else {
        setExpiryAlertMsg('');
      }
    } catch {
      setExpiryAlertMsg('');
    }
    if (prod.code === '4991' || prod.barcode === '8901571001873') {
      setRateSlabs(slabs);
      setSlabRowIdx(0);
      setSlabColIdx(1);
      setIsRateSlabOpen(true);
    } else {
      qtyRef.current?.focus();
    }
  };

  // Way B: Change Unit of Measurement on the fly inside POS entry row (preserves shopRates & rate tier)
  const handleUnitChange = (newUnit: string) => {
    setEntryUnit(newUnit);
    if (!selectedProduct) return;

    const q = parseFloat(entryQty) || 1;
    const adminStore = loadAdminStore();
    const quote = computePosUnitChangeQuote({
      selectedProduct,
      newUnit,
      rateType,
      adminProducts: adminStore.products,
      shopId,
      baseUnits: adminStore.baseUnits,
      getTaxPercentFromSlab
    });

    setEntryMrp(formatPosUnitRate(quote.mrp));
    setEntryRate(formatPosUnitRate(quote.rate));
    setEntryValue(computePosLineTotal(q, quote.rate).toFixed(2));
    setEntryGst(String(quote.taxPct));
    const slabs = getProductSlabs(selectedProduct);
    const activeFactor = newUnit === '__variant__' ? (selectedProduct.factorToBase || 1) : quote.factor;
    const slabScale = activeFactor / Math.max(1e-6, selectedProduct.factorToBase || 1);
    setEntryPRate(canViewCostPricing ? formatPosUnitRate(slabs[slabs.length - 1].prate * slabScale) : '');
  };

  // Live recalculation when cashier cycles Rate Type via F5 or dropdown while an item is selected
  useEffect(() => {
    if (!selectedProduct) return;
    const activeUnit = entryUnit || (selectedProduct.variantId ? '__variant__' : selectedProduct.unit);
    const adminStore = loadAdminStore();
    const quote = computePosUnitChangeQuote({
      selectedProduct,
      newUnit: activeUnit,
      rateType,
      adminProducts: adminStore.products,
      shopId,
      baseUnits: adminStore.baseUnits,
      getTaxPercentFromSlab
    });
    const q = parseFloat(entryQty) || 1;
    setEntryMrp(formatPosUnitRate(quote.mrp));
    setEntryRate(formatPosUnitRate(quote.rate));
    setEntryValue(computePosLineTotal(q, quote.rate).toFixed(2));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rateType]);

  // Apply active supermarket offer / scheme rules (supports both Sub-Master & Parent Master codes)
  const applyActiveOfferToLine = (
    prod: Product,
    q: number,
    r: number,
    factorToBase?: number,
    sellingUnit?: string
  ): { lineVal: number; promoNote?: string } => {
    try {
      const adminStore = loadAdminStore();
      return applyActiveOfferWithSubMasters({
        prod,
        qty: q,
        rate: r,
        schemes: adminStore.schemes || [],
        adminProducts: adminStore.products,
        factorToBase,
        sellingUnit
      });
    } catch {
      return { lineVal: computePosLineTotal(q, r) };
    }
  };

  const addProductLineToCart = (
    prod: Product,
    q: number,
    r: number,
    unitSelection: string,
    mrpVal: number,
    gstOverride?: number
  ) => {
    const isPackVariant = Boolean(prod.variantId && unitSelection === '__variant__');
    const activeUnitLabel = isPackVariant
      ? (prod.variantLabel || prod.unit)
      : (unitSelection || prod.unit);
    const adminStore = loadAdminStore();
    const quote = computePosUnitChangeQuote({
      selectedProduct: prod,
      newUnit: isPackVariant ? '__variant__' : activeUnitLabel,
      rateType,
      adminProducts: adminStore.products,
      shopId,
      baseUnits: adminStore.baseUnits,
      getTaxPercentFromSlab
    });
    const activeFactor = quote.factor;
    const adminAllProducts = adminStore.products;
    const masterProd = adminAllProducts.find(p => p.id === (prod.baseProductId || prod.id));
    const baseUnit = masterProd?.unit || prod.unit;
    const boxSize = masterProd?.boxSize || prod.boxSize || 1;
    const qtyValidation = validatePosSellingAndBaseQty(
      q,
      activeUnitLabel,
      baseUnit,
      boxSize,
      isPackVariant ? (prod.factorToBase || 1) : undefined,
      adminStore.baseUnits,
      masterProd?.baseUnitId
    );
    if (!qtyValidation.ok || qtyValidation.baseQty === undefined) {
      void posAlert(
        qtyValidation.error || (isEnglishOnly ? 'Invalid selling quantity.' : 'தவறான விற்பனை அளவு.'),
        { title: isEnglishOnly ? 'Invalid Quantity' : 'தவறான அளவு', tone: 'warning' }
      );
      return;
    }
    const baseQtyDeducted = qtyValidation.baseQty;
    const hqFloor = quote.floor;

    if (isRateBelowFloor(r, hqFloor)) {
      const rFmt = formatPosUnitRate(r);
      const floorFmt = formatPosUnitRate(hqFloor);
      void posAlert(
        isEnglishOnly
          ? `Price ₹${rFmt} cannot be below HQ base price ₹${floorFmt}. Cashiers can only adjust price upward.`
          : `விலை ₹${rFmt} தலைமை அடிப்படை விலையான ₹${floorFmt} விட குறைவாக இருக்கக்கூடாது.`,
        { title: isEnglishOnly ? 'Minimum Price Floor' : 'குறைந்தபட்ச விலை', tone: 'warning' }
      );
      return;
    }

    const stockCheck = checkCumulativeCartMasterStock({
      products,
      cartItems,
      candidateProd: prod,
      nextLineBaseQty: baseQtyDeducted,
      editingOriginalInv,
      adminProducts: adminAllProducts
    });
    if (!stockCheck.ok) {
      const activeShopCode = adminStore.shops.find(s => s.id === shopId)?.code || shopId || 'this shop';
      void posAlert(
        formatStrictStockBlockMessage(stockCheck, activeShopCode, isEnglishOnly),
        {
          title: isEnglishOnly
            ? (stockCheck.reason === 'NOT_ALLOCATED' ? 'Stock Not Allocated to Shop' : 'Insufficient Stock')
            : 'இருப்பு போதாது',
          tone: 'warning'
        }
      );
      return;
    }

    const { lineVal, promoNote } = applyActiveOfferToLine(prod, q, r, activeFactor, isPackVariant ? prod.unit : activeUnitLabel);
    const activeVariantSlab = prod.variantId
      ? masterProd?.variants?.find(v => v.id === prod.variantId)?.taxSlabId
      : undefined;
    const effectiveSlabId = (activeVariantSlab || prod.taxSlabId || masterProd?.taxSlabId || '').trim();
    const taxRes = computePosTaxBreakdown(lineVal, effectiveSlabId, adminStore.taxSlabs, isGstEnabled);
    if (!taxRes.valid) {
      void posAlert(
        taxRes.error || (isEnglishOnly ? 'Unknown GST tax slab on product.' : 'தவறான GST வரிப் பிரிவு.'),
        { title: isEnglishOnly ? 'Invalid GST Configuration' : 'தவறான GST அமைப்பு', tone: 'warning' }
      );
      return;
    }
    const taxP = !isGstEnabled ? 0 : taxRes.taxPercent;
    const taxAmt = !isGstEnabled ? 0 : taxRes.totalTaxAmount;
    const cgstAmt = !isGstEnabled ? 0 : taxRes.cgstAmount;
    const sgstAmt = !isGstEnabled ? 0 : taxRes.sgstAmount;
    const cessAmt = !isGstEnabled ? 0 : taxRes.cessAmount;
    const cessPct = !isGstEnabled ? 0 : taxRes.cessPercent;

    const newItem: CartItem = {
      serialNo: cartItems.length + 1,
      product: prod,
      quantity: q,
      unit: isPackVariant ? prod.unit : activeUnitLabel,
      factorToBase: activeFactor,
      baseQtyDeducted,
      rate: roundRate6(r),
      hqBaseRate: hqFloor,
      lineValue: lineVal,
      mrp: mrpVal,
      taxSlabId: taxRes.taxSlabId || undefined,
      taxPercent: taxP,
      cgstRate: !isGstEnabled ? 0 : taxRes.cgstRate,
      sgstRate: !isGstEnabled ? 0 : taxRes.sgstRate,
      cessRate: !isGstEnabled ? 0 : taxRes.cessRate,
      taxRate: !isGstEnabled ? 0 : taxRes.taxRate,
      taxClassification: taxRes.taxClassification,
      taxAmount: taxAmt,
      cgstAmount: cgstAmt,
      sgstAmount: sgstAmt,
      cessPercent: cessPct,
      cessAmount: cessAmt,
      additionalCess: 0,
      ...(promoNote ? { promoNote } : {})
    };

    setCartItems(prev => [...prev, newItem]);
    setSelectedRowIndex(cartItems.length);

    // Reset entry fields
    setSelectedProduct(null);
    setExpiryAlertMsg('');
    setEntryBarcode('');
    setEntryCode('');
    setEntryName('');
    setEntryMrp('0.00');
    setEntryRate('0.00');
    setEntryPRate('');
    setEntryQty('1');
    setEntryUnit('');
    setEntryValue('0.00');
    setEntryGst('0');
    setEntryCess('0');
    setEntryAcess('0.00');
    setIsAutoCompleteOpen(false);
    barcodeRef.current?.focus();
  };

  // Read live weight from USB/Serial weighing scale (Chrome/Edge WebSerial API)
  const handleReadSerialScale = async () => {
    const navSerial = (navigator as unknown as {
      serial?: { requestPort: () => Promise<{ open: (o: { baudRate: number }) => Promise<void>; close: () => Promise<void>; readable?: ReadableStream<Uint8Array> }> };
    }).serial;
    if (!navSerial) {
      await posAlert(
        isEnglishOnly
          ? 'Direct USB scale capture requires Chrome or Edge desktop over HTTPS. For regular scales, scan the printed 20/21/22 weight barcode sticker directly into the Barcode box.'
          : 'நேரடி தராசு இணைப்புக்கு Chrome/Edge தேவை. சாதாரண தராசுக்கு பார்கோடு ஸ்டிக்கரை ஸ்கேன் செய்யவும்.',
        { title: 'Weighing Scale', tone: 'info' }
      );
      return;
    }
    try {
      const port = await navSerial.requestPort();
      await port.open({ baudRate: 9600 });
      const reader = port.readable?.getReader();
      let decodedWeight: number | null = null;
      if (reader) {
        try {
          const td = new TextDecoder();
          let buffer = '';
          for (let tries = 0; tries < 5; tries++) {
            const { value, done } = await reader.read();
            if (done || !value) break;
            buffer += td.decode(value, { stream: true });
            const match = buffer.match(/(\d+(?:\.\d{1,3})?)/);
            if (match) {
              decodedWeight = parseFloat(match[1]);
              break;
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      await port.close();
      if (decodedWeight !== null && decodedWeight > 0) {
        const wStr = decodedWeight.toFixed(3);
        setEntryQty(wStr);
        const r = parseFloat(entryRate) || (selectedProduct ? getProductRate(selectedProduct) : 0);
        if (r > 0) setEntryValue(computePosLineTotal(decodedWeight, r).toFixed(2));
        qtyRef.current?.focus();
      } else {
        await posAlert('Scale port opened, but no weight reading was received. Place item on scale and try again.', {
          title: 'No Weight Reading',
          tone: 'warning'
        });
      }
    } catch {
      // User cancelled port chooser or scale not attached
    }
  };

  const handleQtyChange = (val: string) => {
    setEntryQty(val);
    const q = parseFloat(val) || 0;
    const r = parseFloat(entryRate) || 0;
    setEntryValue(computePosLineTotal(q, r).toFixed(2));
  };

  const handleRateChange = (val: string) => {
    setEntryRate(val);
    const q = parseFloat(entryQty) || 0;
    const r = parseFloat(val) || 0;
    setEntryValue(computePosLineTotal(q, r).toFixed(2));
  };

  // Add Item to Table (barcode-specific scanning/lookup runs only when BCODE is checked; manual code/name always preserved)
  const resolveScanOrEntryProduct = (explicitScan?: string) => {
    const rawScan = (explicitScan !== undefined ? explicitScan : (showBarcodeCol ? entryBarcode : entryCode)).trim();
    const directFound = findDirectPosProductMatchIndexed(
      productSearchIndex,
      rawScan,
      entryName,
      { allowBarcodeLookup: showBarcodeCol }
    );
    if (directFound) {
      handleSelectProduct(directFound);
      return true;
    }
    if (showBarcodeCol && !disableWeighingMachine) {
      const scaleAdminStore = loadAdminStore();
      const scaleHit = findScaleBarcodeProductMatch(rawScan, products, scaleAdminStore.products, scaleAdminStore.baseUnits);
      if (scaleHit) {
        const baseRate = getProductRate(scaleHit.prod);
        const unitSel = scaleHit.prod.variantId ? '__variant__' : scaleHit.prod.unit;
        addProductLineToCart(
          scaleHit.prod,
          scaleHit.qty,
          baseRate,
          unitSel,
          scaleHit.prod.mrp,
          getTaxPercentFromSlab(scaleHit.prod.taxSlabId)
        );
        return true;
      }
    }
    return false;
  };

  const handleAddItem = () => {
    if (!selectedProduct) {
      if (resolveScanOrEntryProduct()) {
        return;
      }
      void posAlert(isEnglishOnly ? 'Product not found! Scan barcode or select item from popup.' : 'பொருள் காணப்படவில்லை! பார்கோடு ஸ்கேன் செய்யவும்.', {
        title: isEnglishOnly ? 'Product Not Found' : 'பொருள் இல்லை',
        tone: 'warning'
      });
      return;
    }

    const parsedQ = parseFloat(entryQty);
    if (!Number.isFinite(parsedQ) || parsedQ <= 0) {
      void posAlert(
        isEnglishOnly ? 'Quantity must be greater than zero.' : 'அளவு பூஜ்ஜியத்தை விட அதிகமாக இருக்க வேண்டும்.',
        { title: isEnglishOnly ? 'Invalid Quantity' : 'தவறான அளவு', tone: 'warning' }
      );
      return;
    }
    const q = parsedQ;
    const parsedR = parseFloat(entryRate);
    const r = Number.isFinite(parsedR) ? parsedR : selectedProduct.rate;
    addProductLineToCart(
      selectedProduct,
      q,
      r,
      entryUnit || selectedProduct.unit,
      parseFloat(entryMrp) || selectedProduct.mrp
    );
  };

  // Delete line item (CTRL+X or F7)
  const handleDeleteRow = async (idx?: number) => {
    const target = idx !== undefined ? idx : selectedRowIndex;
    if (target >= 0 && target < cartItems.length) {
      const item = cartItems[target];
      const msg = isEnglishOnly
        ? `Remove "${item.product.name}" (Qty: ${item.quantity}) from this bill?`
        : `"${item.product.tamilName || item.product.name}" (அளவு: ${item.quantity}) ஐ பில்லில் இருந்து நீக்கவா?`;
      if (!(await posConfirm(msg, { title: isEnglishOnly ? 'Remove Item' : 'பொருள் நீக்கு', confirmLabel: isEnglishOnly ? 'Remove' : 'நீக்கு', danger: true }))) return;
      setCartItems(prev => {
        const next = prev.filter((_, i) => i !== target);
        return next.map((item, i) => ({ ...item, serialNo: i + 1 }));
      });
      setSelectedRowIndex(prev => Math.min(prev, cartItems.length - 2));
    }
  };

  // Inline cart cell edit helper (Rate, Qty, Mrp, Code, Product Name, Tamil Name)
  const handleUpdateCartCell = (
    rowIdx: number,
    field: 'code' | 'name' | 'rate' | 'quantity' | 'mrp' | 'tamilName',
    rawVal: string
  ) => {
    setCartItems(prev =>
      prev.map((item, idx) => {
        if (idx !== rowIdx) return item;
        if (field === 'code') {
          return { ...item, product: { ...item.product, code: rawVal } };
        }
        if (field === 'name') {
          return {
            ...item,
            product: {
              ...item.product,
              name: rawVal,
              tamilName: extractTamilSegment(rawVal)
            }
          };
        }
        if (field === 'tamilName') {
          return { ...item, product: { ...item.product, tamilName: rawVal } };
        }
        const num = Math.max(0, parseFloat(rawVal) || 0);
        if (field === 'quantity' && num <= 0) {
          return item;
        }
        const nextFactor = item.factorToBase ?? item.product.factorToBase ?? 1;
        const hqFloor = roundRate6(item.hqBaseRate ?? ((item.product.hqBaseRate ?? item.product.rate) * nextFactor));
        if (field === 'rate' && isRateBelowFloor(num, hqFloor)) {
          const nFmt = formatPosUnitRate(num);
          const fFmt = formatPosUnitRate(hqFloor);
          void posAlert(
            isEnglishOnly
              ? `Rate ₹${nFmt} cannot be below HQ base price ₹${fFmt}.`
              : `விலை தலைமை விலை ₹${fFmt} விட குறைவாக இருக்கக்கூடாது.`,
            { title: isEnglishOnly ? 'Minimum Price Floor' : 'குறைந்தபட்ச விலை', tone: 'warning' }
          );
          return item;
        }
        const nextQty = field === 'quantity' ? num : item.quantity;
        const adminAllProducts = loadAdminStore().products;
        const masterProd = adminAllProducts.find(p => p.id === (item.product.baseProductId || item.product.id));
        const baseUnit = masterProd?.unit || item.product.unit;
        const boxSize = masterProd?.boxSize || item.product.boxSize || 1;
        let nextBaseQty = Number((nextQty * nextFactor).toFixed(3));
        if (field === 'quantity') {
          const isPackVariant = Boolean(item.product.variantId && item.unit === (item.product.variantLabel || item.product.unit));
          const qtyValidation = validatePosSellingAndBaseQty(
            nextQty,
            item.unit || baseUnit,
            baseUnit,
            boxSize,
            isPackVariant ? (item.product.factorToBase || 1) : undefined,
            loadAdminStore().baseUnits,
            masterProd?.baseUnitId
          );
          if (!qtyValidation.ok || qtyValidation.baseQty === undefined) {
            void posAlert(
              qtyValidation.error || (isEnglishOnly ? 'Invalid selling quantity.' : 'தவறான விற்பனை அளவு.'),
              { title: isEnglishOnly ? 'Invalid Quantity' : 'தவறான அளவு', tone: 'warning' }
            );
            return item;
          }
          nextBaseQty = qtyValidation.baseQty;
          const stockCheck = checkCumulativeCartMasterStock({
            products,
            cartItems: prev,
            candidateProd: item.product,
            nextLineBaseQty: nextBaseQty,
            editingOriginalInv,
            replaceRowIdx: rowIdx,
            adminProducts: adminAllProducts
          });
          if (!stockCheck.ok) {
            const activeShopCode = loadAdminStore().shops.find(s => s.id === shopId)?.code || shopId || 'this shop';
            void posAlert(
              formatStrictStockBlockMessage(stockCheck, activeShopCode, isEnglishOnly),
              { title: isEnglishOnly ? 'Insufficient Stock' : 'இருப்பு போதாது', tone: 'warning' }
            );
            return item;
          }
        }
        const nextRate = field === 'rate' ? roundRate6(num) : item.rate;
        const nextMrp = field === 'mrp' ? num : item.mrp;
        const offerRes = field === 'quantity' || field === 'rate'
          ? applyActiveOfferToLine(item.product, nextQty, nextRate, nextFactor, item.unit)
          : { lineVal: computePosLineTotal(nextQty, nextRate), promoNote: item.promoNote };
        const lineVal = offerRes.lineVal;
        const adminTaxStore = loadAdminStore();
        const origMatchedItem = editingOriginalInv?.items.find(
          oi => oi.product.id === item.product.id && (oi.unit || '') === (item.unit || '')
        );
        const isOrigItemUnattributed = Boolean(
          origMatchedItem &&
          !origMatchedItem.taxSlabId &&
          origMatchedItem.cgstRate === undefined &&
          origMatchedItem.sgstRate === undefined &&
          origMatchedItem.cessRate === undefined &&
          origMatchedItem.taxRate === undefined &&
          !origMatchedItem.taxClassification &&
          origMatchedItem.cgstAmount === undefined &&
          origMatchedItem.sgstAmount === undefined
        );
        if (isOrigItemUnattributed && (field === 'quantity' || field === 'rate')) {
          void posAlert(
            isEnglishOnly
              ? 'This legacy invoice lacks recorded historical tax metadata; tax-affecting edits require explicit review.'
              : 'இந்த பழைய பில்லில் வரி வரலாறு இல்லை; அளவு/விலை மாற்றம் மதிப்பாய்வு தேவை.',
            { title: isEnglishOnly ? 'Historical Tax Metadata Missing' : 'வரி வரலாறு இல்லை', tone: 'warning' }
          );
          return item;
        }
        const hasHistoricalRates = Boolean(
          origMatchedItem &&
          (typeof item.cgstRate === 'number' || typeof item.sgstRate === 'number')
        );
        let taxRes: ReturnType<typeof computePosTaxBreakdown>;
        if (hasHistoricalRates) {
          const hCg = Math.max(0, Number(item.cgstRate || 0));
          const hSg = Math.max(0, Number(item.sgstRate || 0));
          const hCe = Math.max(0, Number(item.cessRate || 0));
          const hTot = Number((hCg + hSg + hCe).toFixed(4));
          const taxable = hTot > 0 ? lineVal / (1 + hTot / 100) : lineVal;
          const hCgAmt = isGstEnabled && hTot > 0 ? round2(taxable * (hCg / 100)) : 0;
          const hSgAmt = isGstEnabled && hTot > 0 ? round2(taxable * (hSg / 100)) : 0;
          const hCeAmt = isGstEnabled && hTot > 0 ? round2(taxable * (hCe / 100)) : 0;
          taxRes = {
            valid: true,
            taxSlabId: item.taxSlabId || origMatchedItem?.taxSlabId || '',
            taxPercent: isGstEnabled ? Number((hCg + hSg).toFixed(4)) : 0,
            cessPercent: isGstEnabled ? hCe : 0,
            cgstRate: isGstEnabled ? hCg : 0,
            sgstRate: isGstEnabled ? hSg : 0,
            cessRate: isGstEnabled ? hCe : 0,
            taxRate: isGstEnabled ? hTot : 0,
            taxClassification: !isGstEnabled ? 'NON_GST' : (item.taxClassification || (hTot > 0 ? 'TAXABLE' : 'UNCLASSIFIED')),
            cgstAmount: hCgAmt,
            sgstAmount: hSgAmt,
            cessAmount: hCeAmt,
            totalTaxAmount: round2(hCgAmt + hSgAmt + hCeAmt)
          };
        } else {
          const slabIdForItem = item.taxSlabId || item.product.taxSlabId || masterProd?.taxSlabId || '';
          taxRes = computePosTaxBreakdown(lineVal, slabIdForItem, adminTaxStore.taxSlabs, isGstEnabled);
          if (!taxRes.valid) {
            void posAlert(
              taxRes.error || (isEnglishOnly ? 'Invalid GST tax slab on cart item.' : 'தவறான GST வரிப் பிரிவு.'),
              { title: isEnglishOnly ? 'Invalid GST Configuration' : 'தவறான GST அமைப்பு', tone: 'warning' }
            );
            return item;
          }
        }
        const taxP = !isGstEnabled ? 0 : taxRes.taxPercent;
        const taxAmt = !isGstEnabled ? 0 : taxRes.totalTaxAmount;
        const cgstAmt = !isGstEnabled ? 0 : taxRes.cgstAmount;
        const sgstAmt = !isGstEnabled ? 0 : taxRes.sgstAmount;
        const cessAmt = !isGstEnabled ? 0 : taxRes.cessAmount;
        const cessPct = !isGstEnabled ? 0 : taxRes.cessPercent;
        return {
          ...item,
          quantity: nextQty,
          ...(item.factorToBase !== undefined
            ? { baseQtyDeducted: nextBaseQty }
            : {}),
          rate: nextRate,
          mrp: nextMrp,
          lineValue: lineVal,
          taxSlabId: taxRes.taxSlabId || item.taxSlabId,
          taxPercent: taxP,
          cgstRate: !isGstEnabled ? 0 : taxRes.cgstRate,
          sgstRate: !isGstEnabled ? 0 : taxRes.sgstRate,
          cessRate: !isGstEnabled ? 0 : taxRes.cessRate,
          taxRate: !isGstEnabled ? 0 : taxRes.taxRate,
          taxClassification: taxRes.taxClassification,
          taxAmount: taxAmt,
          cgstAmount: cgstAmt,
          sgstAmount: sgstAmt,
          cessPercent: cessPct,
          cessAmount: cessAmt,
          ...(offerRes.promoNote ? { promoNote: offerRes.promoNote } : { promoNote: undefined })
        };
      })
    );
  };

  // Clear / Reset active bill cleanly when Close icon is clicked inside unified single window
  const handleClosePos = async () => {
    if (editingBillId) {
      if (await posConfirm(isEnglishOnly ? 'Cancel editing this saved bill and start a fresh bill?' : 'பில் திருத்தத்தை ரத்து செய்யவா?', { title: isEnglishOnly ? 'Cancel Edit' : 'திருத்தம் ரத்து' })) {
        cancelEditInvoice(true);
      }
      return;
    }
    if (cartItems.length > 0 && historyIdx === null) {
      const ok = await posConfirm(
        isEnglishOnly
          ? 'Current bill has unsaved items. Clear and start a new bill?'
          : 'பில் சேமிக்கப்படவில்லை. புதிய பில் தொடங்கவா?',
        { title: isEnglishOnly ? 'Clear Unsaved Bill' : 'புதிய பில்', danger: true }
      );
      if (!ok) return;
      await handleNewRecord(true);
      return;
    }
    await handleNewRecord(true);
  };

  // Unified customer selection syncing all customer-dependent fields consistently
  const selectCustomer = (cust: Customer) => {
    setActiveCustomer(cust);
    setCustomerCodeInput(cust.code);
    setCustomerNameInput(cust.name);
    setCustomerPointsInput((cust.points ?? 0).toFixed(2));
    setCustomerPrevPurchaseInput(cust.previousPurchase || '04/01/23');
    setCustomerBalanceInput(cust.balance.toFixed(2));
  };

  const updateActiveCustomerField = (field: 'points' | 'previousPurchase' | 'balance', raw: string) => {
    if (field === 'points') setCustomerPointsInput(raw);
    if (field === 'previousPurchase') setCustomerPrevPurchaseInput(raw);
    if (field === 'balance') setCustomerBalanceInput(raw);

    const parsedNum = parseFloat(raw);
    setActiveCustomer(prev => {
      const updated: Customer = {
        ...prev,
        ...(field === 'points' ? { points: Number.isFinite(parsedNum) ? parsedNum : 0 } : {}),
        ...(field === 'previousPurchase' ? { previousPurchase: raw } : {}),
        ...(field === 'balance' ? { balance: Number.isFinite(parsedNum) ? parsedNum : 0 } : {})
      };
      setCustomers(list => list.map(c => (c.code === updated.code ? updated : c)));
      return updated;
    });
  };

  // Load a saved invoice from history into the POS view
  const loadHistoryInvoice = (idx: number) => {
    const inv = invoicesHistory[idx];
    if (!inv) return;
    setEditingBillId(null);
    setEditingOriginalInv(null);
    setHistoryIdx(idx);
    setInvoiceNo(inv.invoiceNo);
    setInvoiceDate(inv.date);
    setRateType(inv.rateType || '1 RRate');
    selectCustomer(inv.customer);
    setIsGstEnabled(inv.isGstBill !== false);
    setCartItems(inv.items);
    setBillDiscAmt((inv.discountAmount || 0).toFixed(2));
    setBillDiscPct('0.00');
    setDeliveryCharge((inv.deliveryCharge || 0).toFixed(2));
    setMiscAmt((inv.miscAmount || 0).toFixed(2));
    setOtherAmt('0.00');
    setPointsUsed((inv.pointsRedeemed || 0).toFixed(2));
    setSummaryPaidAmt((inv.payment.paidAmount ?? 0).toFixed(2));
    setChangeReturnedAmt(inv.payment.changeAmount.toFixed(2));
    setLatestInvoice(inv);
    setSelectedRowIndex(inv.items.length > 0 ? 0 : -1);
    setIsInvoicePickerOpen(false);
  };

  const handleSelectInvoiceByNo = async (rawNo: string) => {
    const clean = rawNo.trim().toLowerCase();
    if (!clean) return;
    const exactIdx = invoicesHistory.findIndex(inv => {
      const low = inv.invoiceNo.toLowerCase();
      return low === clean || low === `si${clean}` || low.endsWith(`-${clean}`) || low.endsWith(`-si${clean}`);
    });
    if (exactIdx >= 0) {
      if (exactIdx !== historyIdx && (await confirmDiscardForHistory())) {
        loadHistoryInvoice(exactIdx);
      }
      return;
    }
    const newInvLabel = `si${nextInvoiceSeq}`;
    if ((clean === newInvLabel || clean === String(nextInvoiceSeq)) && historyIdx !== null) {
      setEditingBillId(null);
      setEditingOriginalInv(null);
      setHistoryIdx(null);
      setInvoiceNo(`SI${nextInvoiceSeq}`);
      setInvoiceDate(new Date().toLocaleDateString('en-GB'));
      selectCustomer(customers[0] || SEED_CUSTOMERS[0]);
      setCartItems([]);
      setSelectedRowIndex(-1);
      setChangeReturnedAmt('0.00');
      resetSummaryInputs();
      setIsInvoicePickerOpen(false);
    }
  };

  // Record Navigation Controls (|<, << F8, >> F7, >|)
  const confirmDiscardForHistory = async (): Promise<boolean> => {
    if (cartItems.length > 0 && historyIdx === null) {
      const msg = isEnglishOnly
        ? 'Current bill has unsaved items. Discard and view saved invoice?'
        : 'தற்போதைய பில் சேமிக்கப்படவில்லை. பழைய பில்லைப் பார்க்கவா?';
      return await posConfirm(msg, { title: isEnglishOnly ? 'Discard Unsaved Items' : 'பழைய பில்', danger: true });
    }
    return true;
  };

  const handleFirstBill = async () => {
    if (invoicesHistory.length === 0 || !(await confirmDiscardForHistory())) return;
    loadHistoryInvoice(invoicesHistory.length - 1); // Oldest
  };

  const handlePrevBill = async () => {
    if (invoicesHistory.length === 0 || !(await confirmDiscardForHistory())) return;
    if (historyIdx === null) {
      loadHistoryInvoice(0); // Step back from new bill to most recent saved
    } else if (historyIdx < invoicesHistory.length - 1) {
      loadHistoryInvoice(historyIdx + 1);
    }
  };

  const handleNextBill = () => {
    if (historyIdx === null) return;
    if (historyIdx > 0) {
      loadHistoryInvoice(historyIdx - 1);
    } else {
      // Back to fresh new invoice
      setEditingBillId(null);
      setEditingOriginalInv(null);
      setHistoryIdx(null);
      setInvoiceNo(`SI${nextInvoiceSeq}`);
      setInvoiceDate(new Date().toLocaleDateString('en-GB'));
      selectCustomer(customers[0] || SEED_CUSTOMERS[0]);
      setCartItems([]);
      setSelectedRowIndex(-1);
      setChangeReturnedAmt('0.00');
      resetSummaryInputs();
      barcodeRef.current?.focus();
    }
  };

  const handleLatestBill = async () => {
    if (invoicesHistory.length === 0 || !(await confirmDiscardForHistory())) return;
    loadHistoryInvoice(0); // Newest saved
  };

  // Print handler (Print button / ALT+P)
  const handlePrintClick = () => {
    if (historyIdx !== null && !editingBillId) {
      const viewedInv = invoicesHistory[historyIdx] || latestInvoice;
      if (viewedInv) {
        setLatestInvoice(viewedInv);
        setIsReceiptModalOpen(true);
        return;
      }
    }
    if (cartItems.length > 0) {
      handleSaveBill();
    } else if (latestInvoice) {
      setIsReceiptModalOpen(true);
    } else {
      void posAlert(isEnglishOnly ? 'No items or invoice to print.' : 'அச்சிட பொருட்கள் இல்லை.', {
        title: isEnglishOnly ? 'Print Receipt' : 'ரசீது',
        tone: 'info'
      });
    }
  };

  const resetSummaryInputs = () => {
    setBillDiscPct('0.00');
    setBillDiscAmt('0.00');
    setDeliveryCharge('0.00');
    setMiscAmt('0.00');
    setOtherAmt('0.00');
    setSummaryPaidAmt('0.00');
    setPointsUsed('0.00');
  };

  const getInvoicePaymentBreakdown = (inv: Invoice) => {
    const p = inv.payment;
    if (p.mode === 'SPLIT' && p.split) {
      return {
        cash: p.split.cashAmount || 0,
        upi: p.split.upiAmount || 0,
        card: p.split.cardAmount || 0,
        sodexho: 0,
        chq: 0,
        credit: p.split.creditAmount || Math.max(0, inv.netAmount - p.paidAmount),
        upiLabel: p.split.upiLabel || p.upiLabel || p.split.upiSlot || ''
      };
    }
    return {
      cash: p.mode === 'CASH' ? inv.netAmount : 0,
      upi: p.mode === 'UPI' ? inv.netAmount : 0,
      card: p.mode === 'CARD' ? inv.netAmount : 0,
      sodexho: p.mode === 'SODEXHO' ? inv.netAmount : 0,
      chq: p.mode === 'CHQ/DD' ? inv.netAmount : 0,
      credit: (p.mode === 'CREDIT' || p.mode === 'SPLIT') && p.split
        ? p.split.creditAmount
        : p.mode === 'CREDIT'
          ? inv.netAmount
          : 0,
      upiLabel: p.mode === 'UPI' ? (p.upiLabel || p.upiSlot || 'UPI') : ''
    };
  };

  const startEditInvoice = (inv: Invoice) => {
    setEditingBillId(inv.id);
    setEditingOriginalInv(inv);
    setHistoryIdx(null);
    setInvoiceNo(inv.invoiceNo);
    setInvoiceDate(inv.date);
    setRateType(inv.rateType || '1 RRate');
    selectCustomer(inv.customer);
    setIsGstEnabled(inv.isGstBill !== false);
    setCartItems(inv.items.map((it, idx) => ({ ...it, serialNo: idx + 1 })));
    setSelectedRowIndex(inv.items.length > 0 ? 0 : -1);
    setBillDiscAmt((inv.discountAmount || 0).toFixed(2));
    setBillDiscPct(
      inv.grossAmount > 0 && inv.discountAmount > 0
        ? ((inv.discountAmount / inv.grossAmount) * 100).toFixed(2)
        : '0.00'
    );
    setDeliveryCharge((inv.deliveryCharge || 0).toFixed(2));
    setMiscAmt((inv.miscAmount || 0).toFixed(2));
    setOtherAmt('0.00');
    setPointsUsed((inv.pointsRedeemed || 0).toFixed(2));
    setSavePayMode(inv.payment.mode || 'CASH');
    setSaveUpiSlot(inv.payment.upiSlot || 'UPI_1');
    setSavePaidAmt(String(inv.payment.paidAmount ?? inv.netAmount));
    setSummaryPaidAmt((inv.payment.paidAmount ?? inv.netAmount).toFixed(2));
    setSaveCardSurchargePct(String(inv.payment.cardSurchargePercent ?? inv.cardSurchargePercent ?? 0));
    if (inv.payment.split) {
      setSaveSplitCash(String(inv.payment.split.cashAmount || 0));
      setSaveSplitUpi(String(inv.payment.split.upiAmount || 0));
      setSaveSplitCard(String(inv.payment.split.cardAmount || 0));
    } else {
      setSaveSplitCash('0');
      setSaveSplitUpi(String(inv.netAmount));
      setSaveSplitCard('0');
    }
    setChangeReturnedAmt('0.00');
    setActiveTab('info');
    setIsAutoCompleteOpen(false);
    barcodeRef.current?.focus();
  };

  const cancelEditInvoice = (_skipPrompt?: boolean) => {
    setEditingBillId(null);
    setEditingOriginalInv(null);
    setHistoryIdx(null);
    setInvoiceNo(`SI${nextInvoiceSeq}`);
    setInvoiceDate(new Date().toLocaleDateString('en-GB'));
    selectCustomer(customers[0] || SEED_CUSTOMERS[0]);
    setCartItems([]);
    setSelectedRowIndex(-1);
    setSelectedProduct(null);
    setEntryBarcode('');
    setEntryName('');
    setEntryQty('1');
    setChangeReturnedAmt('0.00');
    resetSummaryInputs();
    barcodeRef.current?.focus();
  };

  // New Record (CTRL+N)
  const handleNewRecord = async (skipConfirm = false) => {
    const confirmMsg = isEnglishOnly ? 'Start new invoice? Any unsaved items will be cleared.' : 'புதிய பில் தொடங்கவா? சேமிக்காதவை அழியும்.';
    if (!skipConfirm && cartItems.length > 0 && historyIdx === null && !(await posConfirm(confirmMsg, { title: isEnglishOnly ? 'Start New Bill' : 'புதிய பில்', danger: true }))) {
      return;
    }
    setEditingBillId(null);
    setEditingOriginalInv(null);
    setHistoryIdx(null);
    setInvoiceNo(`SI${nextInvoiceSeq}`);
    setInvoiceDate(new Date().toLocaleDateString('en-GB'));
    selectCustomer(customers[0] || SEED_CUSTOMERS[0]);
    setCartItems([]);
    setSelectedRowIndex(-1);
    setSelectedProduct(null);
    setEntryBarcode('');
    setEntryName('');
    setEntryQty('1');
    setChangeReturnedAmt('0.00');
    resetSummaryInputs();
    barcodeRef.current?.focus();
  };

  // Save Bill (CTRL+S) -> triggers unified Confirm Items + Payment + Finalize dialog
  const handleSaveBill = () => {
    if (checkAndEnforceActiveAuthExpiry().expired) {
      return;
    }
    if (historyIdx !== null && !editingBillId) {
      void posAlert(
        isEnglishOnly
          ? 'Viewing saved invoice in read-only history. Click Edit Bill (Sales List) to modify this bill, or Press >> / New to start a fresh bill.'
          : 'பழைய பில்லைப் பார்வையிடுகிறீர்கள். திருத்த Edit Bill அல்லது புதிய பில் தொடங்க New என்பதைக் கிளிக் செய்யவும்.',
        { title: isEnglishOnly ? 'Saved Invoice History' : 'சேமித்த பில் வரலாறு', tone: 'info' }
      );
      return;
    }
    if (cartItems.length === 0) {
      void posAlert(isEnglishOnly ? 'Cart is empty. Please scan items to bill.' : 'பொருட்கள் எதுவும் சேர்க்கப்படவில்லை.', {
        title: isEnglishOnly ? 'Empty Bill' : 'பொருட்கள் இல்லை',
        tone: 'warning'
      });
      return;
    }

    if (isEstimateMode && !editingBillId) {
      const estSettlement = computeInvoiceNetRoundOff(totalNetAmt);
      // Estimate Mode: Save quotation with ZERO stock deduction & open preview
      const newEst: Estimation = {
        estimateCode: `EST-${Date.now().toString().slice(-4)}`,
        date: invoiceDate,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        customer: activeCustomer,
        items: cartItems,
        grossAmount: totalGrossAmt,
        taxAmount: 0,
        netAmount: estSettlement.netAmount,
        status: 'ACTIVE'
      };
      setSavedEstimates(prev => [newEst, ...prev]);
      window.barakahFs?.appendTransaction({ type: 'ESTIMATE', ...newEst }).catch(() => {});
      setLatestInvoice({
        id: newEst.estimateCode,
        invoiceNo: newEst.estimateCode,
        date: newEst.date,
        time: newEst.time,
        customer: activeCustomer,
        rateType,
        items: cartItems,
        itemsCount: cartItems.length,
        grossAmount: totalGrossAmt,
        pointsRedeemed: 0,
        taxAmount: 0,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: billDiscNum,
        deliveryCharge: deliveryNum,
        miscAmount: Number((miscNum + otherNum).toFixed(2)),
        isGstBill: false,
        roundOff: estSettlement.roundOff,
        netAmount: estSettlement.netAmount,
        payment: { mode: 'CASH', amount: estSettlement.netAmount, paidAmount: 0, changeAmount: 0 },
        isEstimate: true,
        estimateCode: newEst.estimateCode,
        createdAt: new Date().toISOString()
      });
      setIsReceiptModalOpen(true);
      void handleNewRecord(true);
      return;
    }

    const cartStockViolation = !isEstimateMode
      ? validateEntireCartStrictStock({
          products,
          cartItems,
          editingOriginalInv,
          adminProducts: loadAdminStore().products
        })
      : null;
    if (cartStockViolation) {
      const activeShopCode = loadAdminStore().shops.find(s => s.id === shopId)?.code || shopId || 'this shop';
      void posAlert(
        formatStrictStockBlockMessage(cartStockViolation, activeShopCode, isEnglishOnly),
        {
          title: isEnglishOnly
            ? (cartStockViolation.reason === 'NOT_ALLOCATED' ? 'Stock Not Allocated to Shop' : 'Insufficient Stock')
            : 'இருப்பு போதாது',
          tone: 'warning'
        }
      );
      return;
    }

    const footerPaid = parseFloat(summaryPaidAmt) || 0;
    const roundedTarget = computeInvoiceNetRoundOff(totalNetAmt).netAmount;
    const oldNetRounded = editingOriginalInv ? computeInvoiceNetRoundOff(editingOriginalInv.netAmount).netAmount : 0;
    const isWalkInCashEdit = Boolean(
      editingOriginalInv &&
      activeCustomer.code.toUpperCase() === 'F1' &&
      Math.abs((editingOriginalInv.payment.paidAmount ?? oldNetRounded) - oldNetRounded) < 1
    );
    const initialSavePaid = isWalkInCashEdit ? roundedTarget : (footerPaid > 0 ? footerPaid : roundedTarget);
    setSavePaidAmt(initialSavePaid.toFixed(2));
    if (editingOriginalInv) {
      setSavePayMode(editingOriginalInv.payment.mode || 'CASH');
      setSaveUpiSlot(editingOriginalInv.payment.upiSlot || 'UPI_1');
      setSaveCardSurchargePct(String(editingOriginalInv.payment.cardSurchargePercent ?? editingOriginalInv.cardSurchargePercent ?? 0));
      if (editingOriginalInv.payment.split) {
        setSaveSplitCash(String(editingOriginalInv.payment.split.cashAmount || 0));
        setSaveSplitUpi(String(editingOriginalInv.payment.split.upiAmount || 0));
        setSaveSplitCard(String(editingOriginalInv.payment.split.cardAmount || 0));
      } else {
        setSaveSplitCash('0');
        setSaveSplitUpi(String(roundedTarget));
        setSaveSplitCard('0');
      }
    } else {
      const cfgSurcharge = loadAdminStore().posFinancialConfig?.cardSurchargePercent ?? 0;
      setSavePayMode('CASH');
      setSaveUpiSlot(upiAccounts[0]?.id || 'UPI_1');
      setSaveCardSurchargePct(String(cfgSurcharge));
      setSaveSplitCash('0');
      setSaveSplitUpi(String(roundedTarget));
      setSaveSplitCard('0');
    }
    setIsSaveConfirmOpen(true);
  };

  // Unified Finalize & Save Invoice (used by CTRL+S dialog and F2 PaymentModal)
  const finalizeAndSaveInvoice = async (finalPayment: PaymentDetails, shouldPrint: boolean) => {
    if (checkAndEnforceActiveAuthExpiry().expired) {
      setIsSaveConfirmOpen(false);
      setIsPaymentModalOpen(false);
      return;
    }
    const finalStockViolation = validateEntireCartStrictStock({
      products,
      cartItems,
      editingOriginalInv,
      adminProducts: loadAdminStore().products
    });
    if (finalStockViolation) {
      const activeShopCode = loadAdminStore().shops.find(s => s.id === shopId)?.code || shopId || 'this shop';
      void posAlert(
        formatStrictStockBlockMessage(finalStockViolation, activeShopCode, isEnglishOnly),
        {
          title: isEnglishOnly
            ? (finalStockViolation.reason === 'NOT_ALLOCATED' ? 'Stock Not Allocated to Shop' : 'Insufficient Stock')
            : 'இருப்பு போதாது',
          tone: 'warning'
        }
      );
      return;
    }

    const surchargePct = finalPayment.mode === 'CARD' ? (finalPayment.cardSurchargePercent || 0) : 0;
    const surchargeCalc = computeInvoiceSurchargeBreakdown(totalNetAmt, surchargePct);
    const surchargeAdd = surchargeCalc.surchargeAmount;
    const isWalkIn = activeCustomer.code.toUpperCase() === 'F1';
    const finalSettlement = { netAmount: surchargeCalc.netAmount, roundOff: surchargeCalc.roundOff };
    const roundedNet = finalSettlement.netAmount;
    if (
      isWalkIn &&
      (finalPayment.mode === 'CREDIT' || Math.round(finalPayment.paidAmount * 100) < Math.round(roundedNet * 100))
    ) {
      void posAlert(
        isEnglishOnly
          ? 'Walk-In Cash customer (F1) cannot have unpaid/credit balance. Please pay full amount or select a registered customer (F6).'
          : 'நடைமுறை ரொக்க வாடிக்கையாளருக்கு (F1) கடன் பில் அனுமதிக்கப்படாது. முழுத் தொகையையும் செலுத்தவும்.',
        { title: isEnglishOnly ? 'Walk-In Credit Blocked' : 'கடன் அனுமதி இல்லை', tone: 'warning' }
      );
      return;
    }

    const adminStoreForSave = loadAdminStore();
    const adminAllForSave = adminStoreForSave.products;
    const rawPtsInput = parseFloat(pointsUsed) || 0;
    const custExistsInStore = !isWalkIn && adminStoreForSave.customers.some(
      c => c.code.toUpperCase() === activeCustomer.code.toUpperCase()
    );
    const finInputCheck = validatePosFinancialInputs({
      grossAmount: totalGrossAmt,
      discountAmount: billDiscNum,
      pointsRedeemed: rawPtsInput,
      deliveryCharge: deliveryNum,
      miscAmount: Number((miscNum + otherNum).toFixed(2)),
      paymentMode: finalPayment.mode,
      cardSurchargePercent: surchargePct,
      cardAmount: finalPayment.split?.cardAmount ?? (finalPayment.mode === 'CARD' ? roundedNet : 0),
      customerCode: activeCustomer.code,
      customerAvailablePoints: activeCustomer.points || 0,
      customerExists: custExistsInStore,
      isAdmin: getApiSessionIdentity()?.role === 'Administrator',
      isNewBill: !editingBillId,
      historical: editingOriginalInv
        ? {
            discountAmount: editingOriginalInv.discountAmount || 0,
            pointsRedeemed: editingOriginalInv.pointsRedeemed || 0,
            deliveryCharge: editingOriginalInv.deliveryCharge || 0,
            miscAmount: editingOriginalInv.miscAmount || 0,
            cardSurchargePercent: editingOriginalInv.payment.cardSurchargePercent ?? editingOriginalInv.cardSurchargePercent ?? 0,
            paymentMode: editingOriginalInv.payment.mode
          }
        : undefined,
      posFinancialConfig: adminStoreForSave.posFinancialConfig
    });
    if (!finInputCheck.ok) {
      void posAlert(
        finInputCheck.error || (isEnglishOnly ? 'Invalid invoice discount, surcharge, charges, or loyalty points.' : 'தவறான தள்ளுபடி, கட்டணம் அல்லது புள்ளிகள்.'),
        { title: isEnglishOnly ? 'Financial Validation Error' : 'நிதி சரிபார்ப்பு பிழை', tone: 'warning' }
      );
      return;
    }
    const origHasAnyUnattributed = Boolean(
      editingOriginalInv &&
      editingOriginalInv.items.some(
        oi =>
          !oi.taxSlabId &&
          oi.cgstRate === undefined &&
          oi.sgstRate === undefined &&
          oi.cessRate === undefined &&
          oi.taxRate === undefined &&
          !oi.taxClassification &&
          oi.cgstAmount === undefined &&
          oi.sgstAmount === undefined
      )
    );
    if (origHasAnyUnattributed && editingOriginalInv) {
      const taxAffectingHeaderChanged =
        cartItems.length !== editingOriginalInv.items.length ||
        Math.abs(billDiscNum - (editingOriginalInv.discountAmount || 0)) > 0.01 ||
        Math.abs(redeemedPtsNum - (editingOriginalInv.pointsRedeemed || 0)) > 0.01 ||
        isGstEnabled !== (editingOriginalInv.isGstBill !== false);
      const anyLineModified = cartItems.some((ci, i) => {
        const oi = editingOriginalInv.items[i];
        return !oi || oi.product.id !== ci.product.id || Math.abs(ci.quantity - oi.quantity) > 0.0001 || Math.abs(ci.rate - oi.rate) > 0.005;
      });
      if (taxAffectingHeaderChanged || anyLineModified) {
        void posAlert(
          isEnglishOnly
            ? 'This legacy invoice lacks historical tax metadata; tax-affecting changes (items, quantity, rate, discount, or GST mode) are blocked pending explicit review.'
            : 'இந்த பழைய பில்லில் வரி வரலாறு இல்லை; வரி சார்ந்த மாற்றங்கள் அனுமதிக்கப்படாது.',
          { title: isEnglishOnly ? 'Historical Tax Review Required' : 'வரி மதிப்பாய்வு தேவை', tone: 'warning' }
        );
        return;
      }
    }
    for (const item of cartItems) {
      const masterProd = adminAllForSave.find(p => p.id === (item.product.baseProductId || item.product.id));
      const baseUnit = masterProd?.unit || item.product.unit;
      const boxSize = masterProd?.boxSize || item.product.boxSize || 1;
      const isPackVariant = Boolean(item.product.variantId && item.unit === (item.product.variantLabel || item.product.unit));
      const qCheck = validatePosSellingAndBaseQty(
        item.quantity,
        item.unit || baseUnit,
        baseUnit,
        boxSize,
        isPackVariant ? (item.product.factorToBase || 1) : undefined,
        adminStoreForSave.baseUnits,
        masterProd?.baseUnitId
      );
      if (!qCheck.ok) {
        void posAlert(
          qCheck.error || (isEnglishOnly ? 'Invalid cart item quantity.' : 'தவறான கார்ட் அளவு.'),
          { title: isEnglishOnly ? 'Invalid Quantity' : 'தவறான அளவு', tone: 'warning' }
        );
        return;
      }
      if (isGstEnabled) {
        const origItem = editingOriginalInv?.items.find(
          oi => oi.product.id === item.product.id && (oi.unit || '') === (item.unit || '')
        );
        const origHasRates = Boolean(
          origItem && (typeof origItem.cgstRate === 'number' || typeof origItem.sgstRate === 'number') && origItem.taxClassification
        );
        const origUnattributed = Boolean(
          origItem &&
          !origItem.taxSlabId &&
          origItem.cgstRate === undefined &&
          origItem.sgstRate === undefined &&
          origItem.cessRate === undefined &&
          origItem.taxRate === undefined &&
          !origItem.taxClassification &&
          origItem.cgstAmount === undefined &&
          origItem.sgstAmount === undefined
        );
        if (origUnattributed) {
          const itemTaxChanged =
            Math.abs(item.quantity - origItem!.quantity) > 0.0001 ||
            Math.abs(item.rate - origItem!.rate) > 0.005 ||
            Math.abs(billDiscNum - (editingOriginalInv?.discountAmount || 0)) > 0.01 ||
            Math.abs(redeemedPtsNum - (editingOriginalInv?.pointsRedeemed || 0)) > 0.01;
          if (itemTaxChanged) {
            void posAlert(
              `${item.product.name}: ${isEnglishOnly ? 'Legacy invoice lacks historical tax metadata; tax-affecting edits require explicit review.' : 'பழைய பில் வரி வரலாறு இல்லை; மதிப்பாய்வு தேவை.'}`,
              { title: isEnglishOnly ? 'Historical Tax Review Required' : 'வரி மதிப்பாய்வு தேவை', tone: 'warning' }
            );
            return;
          }
        } else if (!origHasRates) {
          const subMaster = masterProd?.variants?.find(v => v.id === item.product.variantId);
          const authoritativeSlabId = subMaster?.taxSlabId || masterProd?.taxSlabId || item.taxSlabId;
          const taxCheck = computePosTaxBreakdown(
            item.lineValue,
            authoritativeSlabId,
            adminStoreForSave.taxSlabs,
            true
          );
          if (!taxCheck.valid) {
            void posAlert(
              `${item.product.name}: ${taxCheck.error || 'Missing or invalid GST tax slab configuration.'}`,
              { title: isEnglishOnly ? 'Invalid GST Tax Configuration' : 'தவறான GST வரி அமைப்பு', tone: 'warning' }
            );
            return;
          }
        }
      }
    }

    setIsSaveConfirmOpen(false);
    const isEdit = Boolean(editingBillId);
    const combinedMisc = Number((miscNum + otherNum).toFixed(2));
    const apportionedForSave = apportionPosInvoiceTax(cartItems, billDiscNum, redeemedPtsNum, isGstEnabled);
    const newInv: Invoice = {
      id: editingBillId || `inv-${Date.now()}`,
      invoiceNo: invoiceNo,
      date: invoiceDate,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      customer: activeCustomer,
      rateType,
      items: apportionedForSave.items,
      itemsCount: apportionedForSave.items.length,
      grossAmount: totalGrossAmt,
      pointsRedeemed: redeemedPtsNum,
      taxAmount: apportionedForSave.taxAmount,
      cessAmount: apportionedForSave.cessAmount,
      additionalCess: 0,
      discountAmount: billDiscNum,
      deliveryCharge: deliveryNum,
      miscAmount: combinedMisc,
      ...(surchargePct > 0 ? { cardSurchargePercent: surchargePct, cardSurchargeAmount: surchargeAdd } : {}),
      isGstBill: isGstEnabled,
      taxClassification: editingOriginalInv?.items.some(
        oi => !oi.taxSlabId && oi.cgstRate === undefined && oi.sgstRate === undefined && !oi.taxClassification && oi.cgstAmount === undefined && oi.sgstAmount === undefined
      ) ? 'UNRESOLVED' : resolveInvoiceBillTaxClassification(apportionedForSave.items, isGstEnabled),
      roundOff: finalSettlement.roundOff,
      netAmount: roundedNet,
      payment: finalPayment,
      isEstimate: false,
      createdAt: editingOriginalInv?.createdAt || new Date().toISOString()
    };

    const preSaveStoreSnapshot = hasSqliteDesktopBridge() ? loadAdminStore() : null;
    const savedBill = recordPosInvoiceToAdminStore(newInv, cashierUsername, shopId, editingBillId || undefined);
    const persistedOk = await awaitPendingBillEnqueue();
    if (!persistedOk && preSaveStoreSnapshot) {
      saveAdminStore(preSaveStoreSnapshot);
      setProducts(getSharedProductsForPos(shopId));
      const rolledCust = getSharedCustomersForPos();
      setCustomers(rolledCust);
      setInvoicesHistory(getSharedInvoicesForPos(shopId));
      void posAlert(
        getOutboxStorageError() ||
          (isEnglishOnly
            ? 'Failed to commit bill into local SQLite database. Transaction was rolled back.'
            : 'உள்ளூர் SQLite தரவுத்தளத்தில் பில்லை சேமிக்க முடியவில்லை. பரிவர்த்தனை ரத்து செய்யப்பட்டது.'),
        { title: isEnglishOnly ? 'Local Database Rollback' : 'தரவுத்தளப் பிழை', tone: 'warning' }
      );
      return;
    }
    setProducts(getSharedProductsForPos(shopId));
    const freshCustomers = getSharedCustomersForPos();
    setCustomers(freshCustomers);
    const syncedActiveCust = freshCustomers.find(c => c.code.toUpperCase() === activeCustomer.code.toUpperCase());
    if (syncedActiveCust) selectCustomer(syncedActiveCust);
    setInvoicesHistory(getSharedInvoicesForPos(shopId));
    const enrichedInv: Invoice = {
      ...newInv,
      invoiceNo: savedBill.billNo,
      isEdited: savedBill.isEdited,
      editCount: savedBill.editCount,
      lastEditedAt: savedBill.lastEditedAt,
      lastEditedBy: savedBill.lastEditedBy,
      editHistory: savedBill.editHistory
    };
    setLatestInvoice(enrichedInv);
    window.barakahFs?.appendTransaction({ type: isEdit ? 'INVOICE_EDIT' : 'INVOICE', ...enrichedInv }).catch(() => {});
    window.barakahFs?.saveSnapshot(`invoice_${savedBill.billNo}`, enrichedInv).catch(() => {});

    // Trigger cash drawer kick ONLY after invoice commit is confirmed for valid cash payments (deduped per bill)
    setHardwareWarningMsg(null);
    const cashPaidForDrawer =
      finalPayment.mode === 'CASH'
        ? Number(finalPayment.paidAmount || 0)
        : finalPayment.mode === 'SPLIT'
          ? Number(finalPayment.split?.cashAmount || 0)
          : 0;
    if (!isEdit && persistedOk && cashPaidForDrawer > 0 && (finalPayment.mode === 'CASH' || finalPayment.mode === 'SPLIT')) {
      void triggerAuthorizedCashDrawer({
        paymentMode: finalPayment.mode,
        cashAmount: cashPaidForDrawer,
        billId: savedBill.id,
        billNo: savedBill.billNo,
        operationId: savedBill.operationId,
        committedServerOrStore: persistedOk,
        isEstimate: false,
        authorized: true,
        reason: `BILL_${savedBill.billNo}_${finalPayment.mode}`
      }).then(drawerRes => {
        if (!drawerRes.ok && drawerRes.code !== 'HARDWARE_BRIDGE_UNAVAILABLE') {
          setHardwareWarningMsg(drawerRes.message || 'Cash drawer disconnected or failed to open.');
        }
      });
    }

    if (shouldPrint) {
      setIsReceiptModalOpen(true);
    }

    setEditingBillId(null);
    setEditingOriginalInv(null);
    const nextSeq = isEdit ? nextInvoiceSeq : nextInvoiceSeq + 1;
    if (!isEdit) setNextInvoiceSeq(nextSeq);
    setHistoryIdx(null);
    setInvoiceNo(`SI${nextSeq}`);
    setInvoiceDate(new Date().toLocaleDateString('en-GB'));
    setCartItems([]);
    setSelectedRowIndex(-1);
    resetSummaryInputs();
    focusProductEntry();
  };

  // Hold Bill (F11 - Slide 34)
  const handleHoldBill = () => {
    if (cartItems.length === 0) {
      void posAlert(isEnglishOnly ? 'Cart is empty. Nothing to put on hold.' : 'நிறுத்தி வைக்க பொருட்கள் இல்லை.', {
        title: isEnglishOnly ? 'Hold Bill' : 'நிறுத்து',
        tone: 'info'
      });
      return;
    }
    setIsHoldConfirmOpen(true);
  };

  const confirmHoldData = () => {
    setIsHoldConfirmOpen(false);
    const shortDate = invoiceDate.slice(0, 6) + invoiceDate.slice(-2);
    const ticket = `${shortDate.replace(/\//g, '-')} ${activeCustomer.name} | ${cartItems.length} | ${totalNetAmt.toFixed(2)}`;
    setHeldBills(prev => [
      ...prev,
      {
        id: `hold-${Date.now()}`,
        ticket,
        customer: activeCustomer.name,
        customerObj: activeCustomer,
        billDiscAmt,
        deliveryCharge,
        miscAmt,
        rateType,
        count: cartItems.length,
        total: totalNetAmt,
        items: cartItems
      }
    ]);
    setEditingBillId(null);
    setEditingOriginalInv(null);
    setHistoryIdx(null);
    setInvoiceNo(`SI${nextInvoiceSeq}`);
    selectCustomer(customers[0] || SEED_CUSTOMERS[0]);
    setCartItems([]);
    setSelectedRowIndex(-1);
    setChangeReturnedAmt('0.00');
    resetSummaryInputs();
  };

  // Retrieve Held Bill (F12 - Image 4)
  const handleRetrieveHeldBill = async (bill: typeof heldBills[0]) => {
    if (cartItems.length > 0 && !(await posConfirm(isEnglishOnly ? 'Replace current cart items with the held bill?' : 'தற்போதைய பொருட்களை மாற்றி நிறுத்திய பில்லை எடுக்கவா?', { title: isEnglishOnly ? 'Retrieve Hold' : 'நிறுத்திய பில்' }))) {
      return;
    }
    setEditingBillId(null);
    setEditingOriginalInv(null);
    setHistoryIdx(null);
    setInvoiceNo(`SI${nextInvoiceSeq}`);
    setBillDiscPct('0.00');
    if (bill.customerObj) selectCustomer(bill.customerObj);
    if (bill.rateType) setRateType(bill.rateType);
    if (bill.billDiscAmt !== undefined) setBillDiscAmt(bill.billDiscAmt);
    if (bill.deliveryCharge !== undefined) setDeliveryCharge(bill.deliveryCharge);
    if (bill.miscAmt !== undefined) setMiscAmt(bill.miscAmt);
    setCartItems(bill.items);
    setHeldBills(prev => prev.filter(b => b.id !== bill.id));
    setIsHoldListOpen(false);
    barcodeRef.current?.focus();
  };

  // Keep cart line taxes synced live when GST header toggle changes
  useEffect(() => {
    const adminTaxStore = loadAdminStore();
    setCartItems(prev => {
      if (prev.length === 0) return prev;
      let anyChanged = false;
      let invalidMsg: string | null = null;
      const next = prev.map(it => {
        const origItem = editingOriginalInv?.items.find(
          oi => oi.product.id === it.product.id && (oi.unit || '') === (it.unit || '')
        );
        const origUnattributed = Boolean(
          origItem &&
          !origItem.taxSlabId &&
          origItem.cgstRate === undefined &&
          origItem.sgstRate === undefined &&
          !origItem.taxClassification &&
          origItem.cgstAmount === undefined &&
          origItem.sgstAmount === undefined
        );
        if (origUnattributed) {
          return it;
        }
        if (origItem && (typeof origItem.cgstRate === 'number' || typeof origItem.sgstRate === 'number')) {
          return it;
        }
        const masterProd = adminTaxStore.products.find(p => p.id === (it.product.baseProductId || it.product.id));
        const slabIdForItem = it.taxSlabId || it.product.taxSlabId || masterProd?.taxSlabId || '';
        const taxRes = computePosTaxBreakdown(it.lineValue, slabIdForItem, adminTaxStore.taxSlabs, isGstEnabled);
        if (!taxRes.valid) {
          invalidMsg = taxRes.error || 'Unknown or deleted GST tax slab on cart item.';
          return it;
        }
        const nextPct = isGstEnabled ? taxRes.taxPercent : 0;
        const nextAmt = isGstEnabled ? taxRes.totalTaxAmount : 0;
        const nextCgst = isGstEnabled ? taxRes.cgstAmount : 0;
        const nextSgst = isGstEnabled ? taxRes.sgstAmount : 0;
        const nextCess = isGstEnabled ? taxRes.cessAmount : 0;
        const nextCessPct = isGstEnabled ? taxRes.cessPercent : 0;
        if (
          Math.abs(nextPct - it.taxPercent) > 0.001 ||
          Math.abs(nextAmt - it.taxAmount) > 0.005 ||
          Math.abs(nextCess - (it.cessAmount || 0)) > 0.005 ||
          it.taxClassification !== taxRes.taxClassification
        ) {
          anyChanged = true;
          return {
            ...it,
            taxSlabId: taxRes.taxSlabId || it.taxSlabId,
            taxPercent: nextPct,
            cgstRate: isGstEnabled ? taxRes.cgstRate : 0,
            sgstRate: isGstEnabled ? taxRes.sgstRate : 0,
            cessRate: isGstEnabled ? taxRes.cessRate : 0,
            taxRate: isGstEnabled ? taxRes.taxRate : 0,
            taxClassification: taxRes.taxClassification,
            taxAmount: nextAmt,
            cgstAmount: nextCgst,
            sgstAmount: nextSgst,
            cessPercent: nextCessPct,
            cessAmount: nextCess
          };
        }
        return it;
      });
      if (invalidMsg) {
        void posAlert(invalidMsg, {
          title: isEnglishOnly ? 'Invalid GST Configuration' : 'தவறான GST அமைப்பு',
          tone: 'warning'
        });
      }
      return anyChanged ? next : prev;
    });
  }, [isGstEnabled]);

  // Calculate totals
  const totalItemsCount = cartItems.length;
  const totalQtySum = cartItems.reduce((sum, item) => sum + item.quantity, 0);
  const summaryStore = loadAdminStore();
  const cartQtySummary = summarizePosCartQuantities(
    cartItems.map(item => {
      const master = summaryStore.products.find(p => p.id === (item.product.baseProductId || item.product.id));
      return {
        quantity: item.quantity,
        unit: item.unit || item.product.unit,
        baseQtyDeducted: item.baseQtyDeducted,
        baseUnit: master?.unit || item.product.unit,
        baseUnitId: master?.baseUnitId || item.product.baseUnitId
      };
    }),
    summaryStore.baseUnits
  );
  const totalGrossAmt = cartItems.reduce((sum, item) => sum + item.lineValue, 0);

  // Recompute bill discount ₹ when % > 0 and cart gross changes
  useEffect(() => {
    const pctNum = parseFloat(billDiscPct) || 0;
    if (pctNum > 0) {
      setBillDiscAmt(((totalGrossAmt * pctNum) / 100).toFixed(2));
    }
  }, [billDiscPct, totalGrossAmt]);
  const billDiscNum = parseFloat(billDiscAmt) || 0;
  const origBillPtsForCustomer =
    editingOriginalInv && editingOriginalInv.customer.code.toUpperCase() === activeCustomer.code.toUpperCase()
      ? (editingOriginalInv.pointsRedeemed || 0)
      : 0;
  const rawPtsVal = Math.max(0, parseFloat(pointsUsed) || 0);
  const maxAllowedPtsCap = (activeCustomer.points || 0) + origBillPtsForCustomer;
  const redeemedPtsNum = editingOriginalInv && Math.abs(rawPtsVal - origBillPtsForCustomer) < 0.005
    ? origBillPtsForCustomer
    : Math.min(rawPtsVal, maxAllowedPtsCap);
  const deliveryNum = parseFloat(deliveryCharge) || 0;
  const miscNum = parseFloat(miscAmt) || 0;
  const otherNum = parseFloat(otherAmt) || 0;
  const rawNetTotal = Math.max(0, totalGrossAmt - billDiscNum - redeemedPtsNum + deliveryNum + miscNum + otherNum);
  const totalNetAmt = round2(rawNetTotal);
  const apportionedFooterTax = apportionPosInvoiceTax(cartItems, billDiscNum, redeemedPtsNum, isGstEnabled);
  const totalTaxAmt = apportionedFooterTax.taxAmount;
  const totalCessAmt = apportionedFooterTax.cessAmount;
  const netSettlement = computeInvoiceNetRoundOff(totalNetAmt);

  // Computed filtered lists memoized for large-catalogue & sales-history responsiveness
  const filteredSalesInvoices = useMemo(() => invoicesHistory.filter(inv => {
    if (listFilterInv && !inv.invoiceNo.toLowerCase().includes(listFilterInv.toLowerCase())) return false;
    if (listFilterAmt && !inv.netAmount.toString().includes(listFilterAmt)) return false;
    if (listFilterCust && !inv.customer.name.toLowerCase().includes(listFilterCust.toLowerCase())) return false;
    if (appliedFromDate || appliedToDate) {
      const invTs = parseDMY(inv.date);
      const fromTs = appliedFromDate ? parseDMY(appliedFromDate) : null;
      const toTs = appliedToDate ? parseDMY(appliedToDate) : null;
      if (invTs !== null) {
        if (fromTs !== null && invTs < fromTs) return false;
        if (toTs !== null && invTs > toTs) return false;
      }
    }
    return true;
  }), [invoicesHistory, listFilterInv, listFilterAmt, listFilterCust, appliedFromDate, appliedToDate]);

  const filteredSearchCustomers = useMemo(() => customers.filter(c => {
    const q = custSearchTerm.trim().toLowerCase();
    if (!q) return true;
    if (custSearchBy === 'name') return c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q);
    if (custSearchBy === 'phone1') return c.phone1.includes(q);
    if (custSearchBy === 'phone2') return (c.phone2 && c.phone2.includes(q)) || false;
    return c.phone1.includes(q) || (c.phone2 && c.phone2.includes(q)) || c.name.toLowerCase().includes(q);
  }), [customers, custSearchTerm, custSearchBy]);

  const customerDropMatches = useMemo(() => customers.filter(c => {
    const q = customerNameInput.trim().toLowerCase();
    if (!q || q === activeCustomer.name.toLowerCase()) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.code.toLowerCase().includes(q) ||
      c.phone1.includes(q)
    );
  }), [customers, customerNameInput, activeCustomer.name]);

  useModalFocusTrap({
    isOpen: isSaveConfirmOpen,
    containerRef: saveModalRef,
    higherModalSelector: '[data-bb-top-modal="pos-dialog"]',
    onClose: () => setIsSaveConfirmOpen(false)
  });

  useModalFocusTrap({
    isOpen: isHoldConfirmOpen,
    containerRef: holdModalRef,
    initialFocusRef: holdYesBtnRef,
    higherModalSelector: '[data-bb-top-modal="pos-dialog"]',
    onClose: () => setIsHoldConfirmOpen(false)
  });

  // Keyboard Shortcuts & Row/Column Cell Navigation Hook
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isOverlayOpen || e.defaultPrevented || document.querySelector('[data-bb-top-modal="pos-dialog"]')) return;
      if (isPaymentModalOpen || isReceiptModalOpen || isSaveConfirmOpen || isHoldConfirmOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          if (isHoldConfirmOpen) setIsHoldConfirmOpen(false);
          else if (isSaveConfirmOpen) setIsSaveConfirmOpen(false);
          else if (isReceiptModalOpen) setIsReceiptModalOpen(false);
          else if (isPaymentModalOpen) setIsPaymentModalOpen(false);
        }
        return;
      }
      const targetTag = (e.target as HTMLElement)?.tagName;
      const inInput = targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT';

      if (e.key === 'F1') {
        e.preventDefault();
        focusProductEntry();
      } else if (e.key === 'F2') {
        e.preventDefault();
        if (cartItems.length > 0) {
          if (isEstimateMode && !editingBillId) handleSaveBill();
          else setIsPaymentModalOpen(true);
        }
      } else if (e.key === 'F3' && activeTab === 'info' && selectedProduct) {
        e.preventDefault();
        setRateSlabs(getProductSlabs(selectedProduct));
        setSlabRowIdx(0);
        setSlabColIdx(1);
        setIsRateSlabOpen(prev => !prev);
      } else if (e.key === 'F4' && activeTab === 'list') {
        e.preventDefault();
        setIsDateFilterOpen(true);
      } else if (e.key === 'F5') {
        e.preventDefault();
        setRateType(prev => (prev === '1 RRate' ? '2 SRate' : prev === '2 SRate' ? '3 WRate' : '1 RRate'));
      } else if (e.key === 'F6') {
        e.preventDefault();
        setIsCustomerDropOpen(false);
        setIsInvoicePickerOpen(false);
        setIsAutoCompleteOpen(false);
        setIsRateSlabOpen(false);
        setCustSearchRowIdx(0);
        setCustSearchColIdx(5);
        setIsCustomerSearchOpen(prev => !prev);
      } else if (e.key === 'F7' && activeTab === 'info') {
        e.preventDefault();
        handleNextBill();
      } else if (e.key === 'F8' && activeTab === 'info') {
        e.preventDefault();
        void handlePrevBill();
      } else if (e.key === 'Escape') {
        if (isRateSlabOpen) {
          e.preventDefault();
          setIsRateSlabOpen(false);
        } else if (isDateFilterOpen) {
          e.preventDefault();
          setIsDateFilterOpen(false);
        } else if (isInvoicePickerOpen) {
          e.preventDefault();
          setIsInvoicePickerOpen(false);
        } else if (isAutoCompleteOpen) {
          e.preventDefault();
          setIsAutoCompleteOpen(false);
        } else if (isCustomerDropOpen) {
          e.preventDefault();
          setIsCustomerDropOpen(false);
        } else if (isCustomerSearchOpen) {
          e.preventDefault();
          setIsCustomerSearchOpen(false);
        } else if (isHoldListOpen) {
          e.preventDefault();
          setIsHoldListOpen(false);
        } else if (isSaveConfirmOpen) {
          e.preventDefault();
          setIsSaveConfirmOpen(false);
        } else if (!isHoldConfirmOpen && !isPaymentModalOpen && !isReceiptModalOpen) {
          e.preventDefault();
          handleClosePos();
        }
      } else if (e.key === 'F11') {
        e.preventDefault();
        handleHoldBill();
      } else if (e.key === 'F12') {
        e.preventDefault();
        if (heldBills.length > 0) {
          setHoldListIndex(0);
          setIsHoldListOpen(prev => !prev);
        } else {
          void posAlert('No bills currently on hold.', { title: 'Held Bills', tone: 'info' });
        }
      } else if (isInvoicePickerOpen) {
        const totalOpts = invoicesHistory.length + 1;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setInvoicePickerIdx(p => Math.min(totalOpts - 1, p + 1));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setInvoicePickerIdx(p => Math.max(0, p - 1));
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (invoicePickerIdx === 0) {
            handleSelectInvoiceByNo(`SI${nextInvoiceSeq}`);
          } else {
            const targetInv = invoicesHistory[invoicePickerIdx - 1];
            if (targetInv) handleSelectInvoiceByNo(targetInv.invoiceNo);
          }
          setIsInvoicePickerOpen(false);
        }
      } else if (isCustomerDropOpen && customerDropMatches.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setCustomerDropIdx(p => Math.min(customerDropMatches.length - 1, p + 1));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setCustomerDropIdx(p => Math.max(0, p - 1));
        } else if (e.key === 'Enter' && customerDropMatches[customerDropIdx]) {
          e.preventDefault();
          selectCustomer(customerDropMatches[customerDropIdx]);
          setIsCustomerDropOpen(false);
          barcodeRef.current?.focus();
        }
      } else if (isRateSlabOpen && rateSlabs.length > 0) {
        if (e.key === 'ArrowDown') { e.preventDefault(); setSlabRowIdx(p => Math.min(rateSlabs.length - 1, p + 1)); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setSlabRowIdx(p => Math.max(0, p - 1)); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); setSlabColIdx(p => Math.min(canViewCostPricing ? 2 : 1, p + 1)); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); setSlabColIdx(p => Math.max(0, p - 1)); }
        else if (e.key === 'Enter' && rateSlabs[slabRowIdx]) { e.preventDefault(); applyRateSlab(rateSlabs[slabRowIdx]); }
      } else if (isCustomerSearchOpen && filteredSearchCustomers.length > 0 && ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) {
        if (e.key === 'ArrowDown') { e.preventDefault(); setCustSearchRowIdx(p => Math.min(filteredSearchCustomers.length - 1, p + 1)); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setCustSearchRowIdx(p => Math.max(0, p - 1)); }
        else if (e.key === 'ArrowRight' && !inInput) { e.preventDefault(); setCustSearchColIdx(p => Math.min(7, p + 1)); }
        else if (e.key === 'ArrowLeft' && !inInput) { e.preventDefault(); setCustSearchColIdx(p => Math.max(0, p - 1)); }
        else if (e.key === 'Enter' && filteredSearchCustomers[custSearchRowIdx]) {
          e.preventDefault();
          selectCustomer(filteredSearchCustomers[custSearchRowIdx]);
          setIsCustomerSearchOpen(false);
          barcodeRef.current?.focus();
        }
      } else if (e.key === 'ArrowDown' && isHoldListOpen) {
        e.preventDefault();
        setHoldListIndex(prev => Math.min(prev + 1, heldBills.length - 1));
      } else if (e.key === 'ArrowUp' && isHoldListOpen) {
        e.preventDefault();
        setHoldListIndex(prev => Math.max(prev - 1, 0));
      } else if (e.key === 'Enter' && isHoldListOpen && heldBills[holdListIndex]) {
        e.preventDefault();
        handleRetrieveHeldBill(heldBills[holdListIndex]);
      } else if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        handleNewRecord();
      } else if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSaveBill();
      } else if (e.ctrlKey && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        handleDeleteRow();
      } else if (e.key === 'ArrowDown' && isAutoCompleteOpen) {
        e.preventDefault();
        setAutoCompleteIndex(prev => Math.min(prev + 1, filteredProducts.length - 1));
      } else if (e.key === 'ArrowUp' && isAutoCompleteOpen) {
        e.preventDefault();
        setAutoCompleteIndex(prev => Math.max(prev - 1, 0));
      } else if (e.key === 'Enter' && isAutoCompleteOpen && filteredProducts[autoCompleteIndex]) {
        e.preventDefault();
        handleSelectProduct(filteredProducts[autoCompleteIndex]);
      } else if (!inInput && targetTag !== 'BUTTON' && targetTag !== 'A' && activeTab === 'list' && e.key === 'Enter' && filteredSalesInvoices[listSelectedRow]) {
        e.preventDefault();
        setLatestInvoice(filteredSalesInvoices[listSelectedRow]);
        setIsReceiptModalOpen(true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOverlayOpen, cartItems, activeTab, selectedProduct, isRateSlabOpen, rateSlabs, slabRowIdx, slabColIdx, isDateFilterOpen, isInvoicePickerOpen, invoicePickerIdx, invoicesHistory, nextInvoiceSeq, isCustomerDropOpen, customerDropMatches, customerDropIdx, isAutoCompleteOpen, filteredProducts, autoCompleteIndex, heldBills, isHoldListOpen, holdListIndex, isSaveConfirmOpen, isHoldConfirmOpen, isPaymentModalOpen, isReceiptModalOpen, isCustomerSearchOpen, filteredSearchCustomers, custSearchRowIdx, custSearchColIdx, filteredSalesInvoices, listSelectedRow, listSelectedCol, rateType, activeCustomer, invoiceDate, showBarcodeCol]);

  return (
    <div className="win-pos-docked">

      {/* Editing Saved Bill Warning Banner */}
      {editingBillId && editingOriginalInv && (
        <div style={{
          background: '#FEF3C7',
          color: '#92400E',
          padding: '4px 8px',
          fontSize: 11.5,
          fontWeight: 'bold',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderBottom: '1px solid #D97706'
        }}>
          <span>
            ✏️ {isEnglishOnly
              ? `EDITING SAVED BILL ${editingOriginalInv.invoiceNo} (Original: ₹${editingOriginalInv.netAmount.toFixed(2)} · ${editingOriginalInv.payment.mode}${editingOriginalInv.payment.upiLabel ? ` / ${editingOriginalInv.payment.upiLabel}` : ''}) — Add/edit items or press CTRL+S to update bill & payment mode`
              : `பில் திருத்தம் ${editingOriginalInv.invoiceNo} (முன்பு: ₹${editingOriginalInv.netAmount.toFixed(2)}) — பொருட்கள் / கட்டண முறையை மாற்றவும்`}
          </span>
          <button
            className="win-btn-classic"
            style={{ fontSize: 10.5, height: 20, padding: '0 8px', background: '#FFFFFF', color: '#991B1B', fontWeight: 'bold' }}
            onClick={() => cancelEditInvoice()}
          >
            {isEnglishOnly ? 'Cancel Edit' : 'திருத்தத்தை ரத்து'}
          </button>
        </div>
      )}

      {/* Slide 35 F12 Held Bills Blue Top Banner (When active) */}
      {heldBills.length > 0 && (
        <div style={{
          background: '#000080',
          color: '#FFFFFF',
          padding: '3px 8px',
          fontSize: 11.5,
          fontWeight: 'bold',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderBottom: '1px solid #FFF'
        }}>
          <span>📥 {isEnglishOnly ? 'HELD BILL:' : 'நிறுத்திய பில்:'} {heldBills[0].ticket}</span>
          <button
            className="win-btn-classic"
            style={{ fontSize: 10, height: 18, padding: '0 8px', background: '#FFF' }}
            onClick={() => { setHoldListIndex(0); setIsHoldListOpen(prev => !prev); }}
          >
            {isEnglishOnly ? 'F12 - Retrieve Held Bill' : 'F12 - நிறுத்திய பில் எடு'}
          </button>
        </div>
      )}

      {/* MAIN POS TOP HEADER (Matching Image 2: Amount + Nos + Red Bal Amt + Stock) */}
      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 6px', background: '#ECE9D8', borderBottom: '1px solid #808080' }}>
        {/* Left: Huge Amount, Qty/Nos, and Red Change/Balance Amount when > 0 */}
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 14 }}>
          <span style={{ fontSize: 28, fontWeight: 'bold', fontFamily: 'Arial, Helvetica, sans-serif', color: '#000000', letterSpacing: -0.5 }}>
            {totalNetAmt.toFixed(2)}
          </span>
          <span style={{ fontSize: 20, fontWeight: 'bold', color: '#000080' }}>
            {cartQtySummary.text}
          </span>
          {parseFloat(changeReturnedAmt) > 0 && (
            <span style={{ fontSize: 26, fontWeight: 'bold', fontFamily: 'Arial, Helvetica, sans-serif', color: '#CC0000', marginLeft: 8 }}>
              {changeReturnedAmt}
            </span>
          )}
        </div>

        {/* Center: Red Stock Balance & Admin/Time */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ fontSize: 15, fontWeight: 'bold', color: '#CC0000' }}>
            {selectedProduct
              ? `${isEnglishOnly ? 'Stock' : 'இருப்பு'} - ${selectedProduct.currentStock} ${selectedProduct.variantLabel || selectedProduct.unit}`
              : `${isEnglishOnly ? 'Catalog' : 'பொருட்கள்'} - ${products.length}`}
          </div>
          <div style={{ display: 'flex', gap: 10, fontSize: 10.5, color: '#000080', fontWeight: 'bold' }}>
            <PosLiveClock />
            <span>{cashierUsername}</span>
          </div>
          {hardwareWarningMsg && (
            <div style={{ fontSize: 10, color: '#B45309', fontWeight: 600 }}>
              ⚠ {hardwareWarningMsg}
            </div>
          )}
        </div>

        {/* Right: The 5 Iconic Buttons + Checkboxes */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 3 }}>
          {/* 5 Iconic Toolbar Buttons (New, Save, Delete, Print, Close) */}
          <div className="action-buttons-box">
            {/* 1. New */}
            <div className="action-btn" title="New Bill (CTRL+N)" onClick={() => { void handleNewRecord(); }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#2563EB" strokeWidth="2">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
              </svg>
              {isEnglishOnly ? (
                <span className="action-btn-label-en">New</span>
              ) : (
                <span className="action-btn-label-ta">சேர்ப்பு</span>
              )}
            </div>

            {/* 2. Save */}
            <div className="action-btn" title="Save Bill (CTRL+S)" onClick={handleSaveBill}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="#1D4ED8" stroke="#1D4ED8" strokeWidth="1">
                <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
                <polyline points="17 21 17 13 7 13 7 21" fill="#FFF"></polyline>
                <rect x="7" y="3" width="9" height="5" fill="#FFF"></rect>
              </svg>
              {isEnglishOnly ? (
                <span className="action-btn-label-en">Save</span>
              ) : (
                <span className="action-btn-label-ta">பதிவு</span>
              )}
            </div>

            {/* 3. Delete */}
            <div className="action-btn" title="Delete Row (CTRL+X)" onClick={() => handleDeleteRow()}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="#DC2626" stroke="#DC2626" strokeWidth="1">
                <polygon points="12 2 22 20 2 20"></polygon>
                <line x1="12" y1="9" x2="12" y2="13" stroke="#FFF" strokeWidth="2"></line>
                <circle cx="12" cy="17" r="1" fill="#FFF"></circle>
              </svg>
              {isEnglishOnly ? (
                <span className="action-btn-label-en">Delete</span>
              ) : (
                <span className="action-btn-label-ta">ரத்து</span>
              )}
            </div>

            {/* 4. Print */}
            <div className="action-btn" title="Print Slip (ALT+P)" onClick={handlePrintClick}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#059669" strokeWidth="2">
                <polyline points="6 9 6 2 18 2 18 9"></polyline>
                <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path>
                <rect x="6" y="14" width="12" height="8"></rect>
              </svg>
              {isEnglishOnly ? (
                <span className="action-btn-label-en">Print</span>
              ) : (
                <span className="action-btn-label-ta">அச்சிடு</span>
              )}
            </div>

            {/* 5. Close */}
            <div className="action-btn" title="Exit / Close (ESC)" onClick={handleClosePos}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="#B91C1C" stroke="#B91C1C" strokeWidth="1">
                <polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"></polygon>
                <line x1="12" y1="8" x2="12" y2="12" stroke="#FFF" strokeWidth="2"></line>
                <line x1="12" y1="16" x2="12.01" y2="16" stroke="#FFF" strokeWidth="2"></line>
              </svg>
              {isEnglishOnly ? (
                <span className="action-btn-label-en">Close</span>
              ) : (
                <span className="action-btn-label-ta">முற்றும்</span>
              )}
            </div>
          </div>

          {/* Checkboxes Row */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, cursor: 'pointer', color: '#800000', fontWeight: 'bold' }}>
              <input type="checkbox" checked={isGstEnabled} onChange={e => setIsGstEnabled(e.target.checked)} />
              GST
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
              <input type="checkbox" checked={disableWeighingMachine} onChange={e => setDisableWeighingMachine(e.target.checked)} />
              DISABLE W/M
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, cursor: 'pointer', color: isEstimateMode ? '#B45309' : '#000', fontWeight: isEstimateMode ? 'bold' : 'normal' }}>
              <input type="checkbox" checked={isEstimateMode} onChange={e => setIsEstimateMode(e.target.checked)} />
              EST
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
              <input type="checkbox" checked={showBarcodeCol} onChange={e => setShowBarcodeCol(e.target.checked)} />
              BCODE
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={isEnglishOnly}
                onChange={e => onToggleLanguage?.(e.target.checked)}
                title="Toggle English / Tamil"
              />
              ENG
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
              <input type="checkbox" checked={showName} onChange={e => setShowName(e.target.checked)} />
              NAME
            </label>
          </div>
        </div>
      </div>

      {/* TAB HEADER STRIP (Sales Info | Sales List) */}
      <div className="win-tabs-container">
        <div
          tabIndex={0}
          className={`win-tab ${activeTab === 'info' ? 'active' : ''}`}
          onClick={() => setActiveTab('info')}
        >
          {isEnglishOnly ? 'Sales Info' : 'விபரங்கள்'}
        </div>
        <div
          tabIndex={0}
          className={`win-tab ${activeTab === 'list' ? 'active' : ''}`}
          onClick={() => setActiveTab('list')}
        >
          {isEnglishOnly ? 'Sales List' : 'பட்டியல்'}
        </div>
      </div>

      {/* TAB CONTENT AREA */}
      {activeTab === 'list' ? (
        /* Images 3 & 4: SALES LIST TAB (White grid + Display Records Between date popup + cell arrow nav) */
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', background: '#ECE9D8', padding: '4px 6px', overflow: 'hidden', position: 'relative' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, fontSize: 11 }}>
            <label style={{ color: '#000080', fontWeight: 'bold' }}>{isEnglishOnly ? 'Invoice No' : 'பில் எண்'}</label>
            <input
              type="text"
              className="win-input-classic"
              style={{ width: 90 }}
              value={listFilterInv}
              onChange={e => setListFilterInv(e.target.value)}
            />
            <span
              style={{ color: '#CC0000', fontWeight: 'bold', cursor: 'pointer' }}
              onClick={() => setIsDateFilterOpen(true)}
            >
              {isEnglishOnly ? 'Press F4 for Date Selection' : 'தேதி தேர்வுக்கு F4 அழுத்தவும்'}
              {(appliedFromDate || appliedToDate) ? ` (${appliedFromDate || '..'} - ${appliedToDate || '..'})` : ''}
            </span>
            <label style={{ color: '#000080', fontWeight: 'bold' }}>{isEnglishOnly ? 'Amount' : 'தொகை'}</label>
            <input
              type="text"
              className="win-input-classic"
              style={{ width: 90 }}
              value={listFilterAmt}
              onChange={e => setListFilterAmt(e.target.value)}
            />
            <label style={{ color: '#000080', fontWeight: 'bold' }}>{isEnglishOnly ? 'Customer Name :' : 'வாடிக்கையாளர் :'}</label>
            <input
              type="text"
              className="win-input-classic"
              style={{ flex: 1 }}
              value={listFilterCust}
              onChange={e => setListFilterCust(e.target.value)}
            />
          </div>

          <div
            ref={listGridRef}
            style={{ flex: 1, overflowY: 'auto', background: '#808080', border: '1px inset #808080', position: 'relative' }}
          >
            <table className="vanigam-grid vanigam-grid-white">
              <thead>
                <tr>
                  <th style={{ width: 95 }}>{isEnglishOnly ? 'Inv No' : 'பில் எண்'}</th>
                  <th style={{ width: 82 }}>{isEnglishOnly ? 'Inv Date' : 'தேதி'}</th>
                  <th style={{ width: 155 }}>{isEnglishOnly ? 'Customer' : 'வாடிக்கையாளர்'}</th>
                  <th style={{ width: 45, textAlign: 'right' }}>{isEnglishOnly ? 'Items' : 'எண்'}</th>
                  <th style={{ width: 78, textAlign: 'right' }}>{isEnglishOnly ? 'Nett Amt' : 'மொத்தம்'}</th>
                  <th style={{ width: 72, textAlign: 'right' }}>{isEnglishOnly ? 'Cash' : 'ரொக்கம்'}</th>
                  <th style={{ width: 105, textAlign: 'right' }}>{isEnglishOnly ? 'UPI (1/2/3)' : 'UPI'}</th>
                  <th style={{ width: 70, textAlign: 'right' }}>{isEnglishOnly ? 'Card' : 'கார்டு'}</th>
                  <th style={{ width: 75, textAlign: 'right' }}>{isEnglishOnly ? 'Other/Bal' : 'மற்றவை'}</th>
                  <th style={{ width: 96, textAlign: 'center' }}>{isEnglishOnly ? 'Actions' : 'செயல்கள்'}</th>
                </tr>
              </thead>
              <tbody>
                {filteredSalesInvoices.map((inv, rIdx) => {
                  const isRowSel = rIdx === listSelectedRow;
                  const isExpanded = expandedListBillId === inv.id;
                  const bd = getInvoicePaymentBreakdown(inv);
                  const otherTotal = bd.sodexho + bd.chq + bd.credit;
                  const cellHighlight = (cIdx: number): React.CSSProperties =>
                    isRowSel && listSelectedCol === cIdx ? { outline: '2px solid #000080', outlineOffset: -2, background: '#DBEAFE' } : {};
                  const cellAttrs = (cIdx: number) => ({
                    tabIndex: 0,
                    'data-grid-cell': 'true',
                    'data-row': rIdx,
                    'data-col': cIdx,
                    onFocus: () => { setListSelectedRow(rIdx); setListSelectedCol(cIdx); },
                    onClick: () => {
                      setListSelectedRow(rIdx);
                      setListSelectedCol(cIdx);
                    }
                  });
                  return (
                    <React.Fragment key={inv.id}>
                      <tr
                        onClick={() => setExpandedListBillId(prev => (prev === inv.id ? null : inv.id))}
                        onDoubleClick={() => { setLatestInvoice(inv); setIsReceiptModalOpen(true); }}
                        style={{
                          cursor: 'pointer',
                          background: inv.isEdited ? '#FFFBEB' : undefined
                        }}
                        title={isEnglishOnly ? 'Click row to view items & payment · Double-click to print' : 'பொருட்களை பார்க்க கிளிக் செய்யவும்'}
                      >
                        <td style={{ fontWeight: 'bold', ...cellHighlight(0) }} {...cellAttrs(0)}>
                          {isExpanded ? '▾ ' : '▸ '}
                          {inv.invoiceNo}
                          {inv.isEdited && (
                            <span style={{ marginLeft: 4, fontSize: 9, padding: '1px 4px', background: '#FDE68A', color: '#92400E', border: '1px solid #F59E0B', borderRadius: 3 }}>
                              EDITED{inv.editCount && inv.editCount > 1 ? ` x${inv.editCount}` : ''}
                            </span>
                          )}
                        </td>
                        <td style={{ fontWeight: 'bold', ...cellHighlight(1) }} {...cellAttrs(1)}>{inv.date}</td>
                        <td style={{ fontWeight: 'bold', ...cellHighlight(2) }} {...cellAttrs(2)}>{inv.customer.name}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', ...cellHighlight(3) }} {...cellAttrs(3)}>{inv.itemsCount}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', ...cellHighlight(4) }} {...cellAttrs(4)}>{inv.netAmount.toFixed(2)}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', ...cellHighlight(5) }} {...cellAttrs(5)}>{bd.cash > 0 ? bd.cash.toFixed(2) : '0.00'}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', ...cellHighlight(6), color: bd.upi > 0 ? '#0369A1' : undefined }} {...cellAttrs(6)}>
                          {bd.upi > 0 ? `${bd.upi.toFixed(2)}${bd.upiLabel ? ` (${bd.upiLabel.split(' ')[0]})` : ''}` : '0.00'}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', ...cellHighlight(7) }} {...cellAttrs(7)}>{bd.card > 0 ? bd.card.toFixed(2) : '0.00'}</td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', ...cellHighlight(8), color: otherTotal > 0 ? '#B91C1C' : undefined }} {...cellAttrs(8)}>
                          {otherTotal > 0 ? otherTotal.toFixed(2) : ''}
                        </td>
                        <td style={{ textAlign: 'center', padding: '1px 3px' }} onClick={e => e.stopPropagation()}>
                          <button
                            className="win-btn-classic"
                            style={{ fontSize: 10, padding: '1px 6px', fontWeight: 'bold', background: '#DBEAFE', marginRight: 3 }}
                            onClick={() => startEditInvoice(inv)}
                            title={isEnglishOnly ? 'Edit items or change Cash/UPI payment mode' : 'பில் திருத்த'}
                          >
                            {isEnglishOnly ? 'Edit' : 'திருத்து'}
                          </button>
                          <button
                            className="win-btn-classic"
                            style={{ fontSize: 10, padding: '1px 5px' }}
                            onClick={() => { setLatestInvoice(inv); setIsReceiptModalOpen(true); }}
                            title={isEnglishOnly ? 'Print Receipt' : 'ரசீது'}
                          >
                            🖨
                          </button>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr data-nav-skip="true">
                          <td colSpan={10} style={{ background: '#F8FAFC', padding: '8px 10px', borderBottom: '2px solid #94A3B8' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                              <div style={{ flex: 1, minWidth: 320 }}>
                                <div style={{ fontSize: 11, fontWeight: 'bold', color: '#000080', marginBottom: 4 }}>
                                  {isEnglishOnly ? 'Billed Items' : 'பில் பொருட்கள்'} ({inv.items.length}) · {inv.time}
                                </div>
                                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, background: '#FFFFFF', border: '1px solid #CBD5E1' }}>
                                  <thead>
                                    <tr style={{ background: '#E2E8F0', textAlign: 'left' }}>
                                      <th style={{ padding: '2px 6px' }}>Code</th>
                                      <th style={{ padding: '2px 6px' }}>Product</th>
                                      <th style={{ padding: '2px 6px' }}>Unit</th>
                                      <th style={{ padding: '2px 6px', textAlign: 'right' }}>Qty</th>
                                      <th style={{ padding: '2px 6px', textAlign: 'right' }}>Rate</th>
                                      <th style={{ padding: '2px 6px', textAlign: 'right' }}>Value</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {inv.items.map((it, i) => (
                                      <tr key={i} style={{ borderTop: '1px solid #E2E8F0' }}>
                                        <td style={{ padding: '2px 6px' }}>{it.product.code}</td>
                                        <td style={{ padding: '2px 6px', fontWeight: 'bold' }}>{it.product.name}</td>
                                        <td style={{ padding: '2px 6px' }}>{it.unit || it.product.unit}</td>
                                        <td style={{ padding: '2px 6px', textAlign: 'right' }}>{it.quantity}</td>
                                        <td style={{ padding: '2px 6px', textAlign: 'right' }}>₹{it.rate.toFixed(2)}</td>
                                        <td style={{ padding: '2px 6px', textAlign: 'right', fontWeight: 'bold' }}>₹{it.lineValue.toFixed(2)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                              <div style={{ width: 250, background: '#FFFFFF', border: '1px solid #CBD5E1', padding: '6px 8px', fontSize: 11 }}>
                                <div style={{ fontWeight: 'bold', color: '#000080', marginBottom: 4 }}>
                                  {isEnglishOnly ? 'Payment Summary' : 'கட்டண விவரம்'}
                                </div>
                                <div>Mode: <b>{inv.payment.mode}</b>{inv.payment.upiLabel ? ` · ${inv.payment.upiLabel}` : ''}</div>
                                {inv.payment.split && (
                                  <div style={{ marginTop: 2, color: '#334155' }}>
                                    Cash ₹{inv.payment.split.cashAmount.toFixed(2)} · UPI ₹{inv.payment.split.upiAmount.toFixed(2)} · Card ₹{inv.payment.split.cardAmount.toFixed(2)}
                                  </div>
                                )}
                                <div>Paid: <b>₹{(inv.payment.paidAmount ?? inv.netAmount).toFixed(2)}</b></div>
                                {inv.isEdited && inv.editHistory && inv.editHistory.length > 0 && (
                                  <div style={{ marginTop: 6, padding: 4, background: '#FEF3C7', border: '1px solid #F59E0B', fontSize: 10, color: '#92400E' }}>
                                    <b>Last Edit ({inv.lastEditedBy}):</b> {inv.editHistory[0].summary}
                                  </div>
                                )}
                                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                                  <button
                                    className="win-btn-classic"
                                    style={{ flex: 1, fontWeight: 'bold', background: '#FEF3C7', borderColor: '#D97706' }}
                                    onClick={() => startEditInvoice(inv)}
                                  >
                                    ✏️ {isEnglishOnly ? 'Edit Bill' : 'திருத்து'}
                                  </button>
                                  <button
                                    className="win-btn-classic"
                                    style={{ flex: 1 }}
                                    onClick={() => { setLatestInvoice(inv); setIsReceiptModalOpen(true); }}
                                  >
                                    🖨 {isEnglishOnly ? 'Receipt' : 'ரசீது'}
                                  </button>
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
                <tr><td>&nbsp;</td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>
                <tr style={{ fontWeight: 'bold' }}>
                  <td></td>
                  <td>{isEnglishOnly ? 'Total' : 'மொத்தம்'}</td>
                  <td></td>
                  <td></td>
                  <td style={{ textAlign: 'right' }}>
                    {filteredSalesInvoices.reduce((s, i) => s + i.netAmount, 0).toFixed(2)}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {filteredSalesInvoices.reduce((s, i) => s + getInvoicePaymentBreakdown(i).cash, 0).toFixed(2)}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {filteredSalesInvoices.reduce((s, i) => s + getInvoicePaymentBreakdown(i).upi, 0).toFixed(2)}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {filteredSalesInvoices.reduce((s, i) => s + getInvoicePaymentBreakdown(i).card, 0).toFixed(2)}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {filteredSalesInvoices.reduce((s, i) => {
                      const b = getInvoicePaymentBreakdown(i);
                      return s + b.sodexho + b.chq + b.credit;
                    }, 0).toFixed(2)}
                  </td>
                  <td></td>
                </tr>
              </tbody>
            </table>

            {/* Image 4: Display Records Between Popup Dialog (Press F4 for Date Selection) */}
            {isDateFilterOpen && (
              <div
                style={{
                  position: 'absolute',
                  top: '35%',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  background: '#FFFFFF',
                  border: '1px solid #808080',
                  padding: '6px 12px 10px 12px',
                  boxShadow: '2px 2px 6px rgba(0,0,0,0.35)',
                  zIndex: 500
                }}
              >
                <fieldset style={{ border: '1px solid #A0A0A0', padding: '6px 12px 10px 12px', margin: 0 }}>
                  <legend style={{ color: '#CC0000', fontWeight: 'bold', fontSize: 12 }}>
                    {isEnglishOnly ? 'Display Records Between' : 'தேதி வரம்பு தேர்வு'}
                  </legend>
                  <div style={{ display: 'flex', gap: 14, alignItems: 'center', marginBottom: 8 }}>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ color: '#000080', fontWeight: 'bold', fontSize: 11, marginBottom: 2 }}>
                        {isEnglishOnly ? 'From Date' : 'தொடக்க தேதி'}
                      </div>
                      <input
                        type="text"
                        className="win-input-classic"
                        style={{ width: 100, fontWeight: 'bold' }}
                        value={dateFilterFrom}
                        autoFocus
                        onChange={e => setDateFilterFrom(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            setAppliedFromDate(dateFilterFrom.trim());
                            setAppliedToDate(dateFilterTo.trim());
                            setIsDateFilterOpen(false);
                          }
                        }}
                      />
                    </div>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ color: '#000080', fontWeight: 'bold', fontSize: 11, marginBottom: 2 }}>
                        {isEnglishOnly ? 'To Date' : 'முடிவு தேதி'}
                      </div>
                      <input
                        type="text"
                        className="win-input-classic"
                        style={{ width: 100, fontWeight: 'bold' }}
                        value={dateFilterTo}
                        onChange={e => setDateFilterTo(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            setAppliedFromDate(dateFilterFrom.trim());
                            setAppliedToDate(dateFilterTo.trim());
                            setIsDateFilterOpen(false);
                          }
                        }}
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
                    <button
                      className="win-btn-classic"
                      style={{ width: 65, fontWeight: 'bold' }}
                      onClick={() => {
                        setAppliedFromDate(dateFilterFrom.trim());
                        setAppliedToDate(dateFilterTo.trim());
                        setIsDateFilterOpen(false);
                      }}
                    >
                      OK
                    </button>
                    {(appliedFromDate || appliedToDate) && (
                      <button
                        className="win-btn-classic"
                        style={{ width: 60 }}
                        onClick={() => {
                          setAppliedFromDate('');
                          setAppliedToDate('');
                          setIsDateFilterOpen(false);
                        }}
                      >
                        All
                      </button>
                    )}
                  </div>
                </fieldset>
              </div>
            )}
          </div>
        </div>
      ) : (
      <>
      {/* TOP INVOICE & CUSTOMER SECTION */}
      <div style={{
        display: 'flex',
        padding: '3px 6px',
        background: '#ECE9D8',
        borderBottom: '1px solid #808080',
        gap: 8,
        alignItems: 'flex-start',
        position: 'relative'
      }}>
        {/* Image 4: Floating Blue Held Bills Selector Popup (F12-Retrieve Held Bill) */}
        {isHoldListOpen && heldBills.length > 0 && (
          <div
            style={{
              position: 'absolute',
              top: 12,
              left: 200,
              width: 480,
              background: '#FFFFFF',
              border: '1px solid #404040',
              boxShadow: '2px 3px 6px rgba(0,0,0,0.35)',
              zIndex: 600,
              fontFamily: 'Tahoma, sans-serif',
              fontSize: 11.5
            }}
          >
            {heldBills.map((hb, idx) => {
              const isActive = idx === holdListIndex;
              return (
                <div
                  key={hb.id}
                  onClick={() => handleRetrieveHeldBill(hb)}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '75px 1fr 48px 80px',
                    padding: '3px 8px',
                    cursor: 'pointer',
                    background: isActive ? '#316AC5' : '#FFFFFF',
                    color: isActive ? '#FFFFFF' : '#000000',
                    fontWeight: 'bold',
                    borderBottom: '1px solid #D4D0C8'
                  }}
                >
                  <span>{hb.ticket.split(' ')[0]}</span>
                  <span>{hb.customer}</span>
                  <span style={{ textAlign: 'right', borderLeft: '1px solid rgba(255,255,255,0.4)', paddingRight: 6 }}>{hb.count}</span>
                  <span style={{ textAlign: 'right', borderLeft: '1px solid rgba(255,255,255,0.4)' }}>{hb.total.toFixed(2)}</span>
                </div>
              );
            })}
          </div>
        )}
        {/* Left: Invoice Fields */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, width: 230, position: 'relative' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, position: 'relative' }}>
            <span style={{ fontSize: 10, color: '#666' }}>0</span>
            <label style={{ width: 80, fontSize: 11, textAlign: 'right' }}>
              {isEnglishOnly ? 'Invoice No' : 'பில் எண்:'}
            </label>
            <input
              type="text"
              data-nav-order="10"
              title={isEnglishOnly ? 'Enter Invoice No & press Enter, or Alt+Down to pick saved bill' : 'பில் எண்ணை உள்ளிடவும் அல்லது Alt+Down அழுத்தவும்'}
              className="win-input-classic"
              style={{ width: 120, fontWeight: 'bold' }}
              value={invoiceNo}
              onChange={e => setInvoiceNo(e.target.value)}
              onBlur={() => setTimeout(() => setIsInvoicePickerOpen(false), 150)}
              onKeyDown={e => {
                if (e.altKey && e.key === 'ArrowDown') {
                  e.preventDefault();
                  setInvoicePickerIdx(0);
                  setIsInvoicePickerOpen(prev => !prev);
                } else if (e.key === 'Enter' && !isInvoicePickerOpen) {
                  e.preventDefault();
                  handleSelectInvoiceByNo(invoiceNo);
                }
              }}
            />
            {isInvoicePickerOpen && (
              <div
                ref={invoicePickerRef}
                style={{
                  position: 'absolute',
                  top: 21,
                  left: 94,
                  width: 195,
                  maxHeight: 160,
                  overflowY: 'auto',
                  background: '#FFFFFF',
                  border: '1px solid #404040',
                  boxShadow: '2px 2px 6px rgba(0,0,0,0.3)',
                  zIndex: 550,
                  fontSize: 11
                }}
              >
                <div
                  data-nav-active={invoicePickerIdx === 0 ? 'true' : undefined}
                  onMouseDown={() => handleSelectInvoiceByNo(`SI${nextInvoiceSeq}`)}
                  style={{
                    padding: '2px 6px',
                    cursor: 'pointer',
                    fontWeight: 'bold',
                    background: invoicePickerIdx === 0 ? '#316AC5' : '#FFFFEE',
                    color: invoicePickerIdx === 0 ? '#FFF' : '#000080',
                    borderBottom: '1px solid #D4D0C8'
                  }}
                >
                  SI{nextInvoiceSeq} ({isEnglishOnly ? 'New Bill' : 'புதிய பில்'})
                </div>
                {invoicesHistory.map((inv, idx) => {
                  const sel = invoicePickerIdx === idx + 1;
                  return (
                    <div
                      key={inv.id}
                      data-nav-active={sel ? 'true' : undefined}
                      onMouseDown={() => handleSelectInvoiceByNo(inv.invoiceNo)}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        padding: '2px 6px',
                        cursor: 'pointer',
                        fontWeight: 'bold',
                        background: sel ? '#316AC5' : '#FFFFFF',
                        color: sel ? '#FFF' : '#000'
                      }}
                    >
                      <span>{inv.invoiceNo} - {inv.customer.name}</span>
                      <span>{inv.netAmount.toFixed(0)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: 10, color: 'transparent' }}>0</span>
            <label style={{ width: 80, fontSize: 11, textAlign: 'right' }}>
              {isEnglishOnly ? 'Invoice Date' : 'பில் தேதி:'}
            </label>
            <input
              type="text"
              data-nav-order="20"
              className="win-input-classic"
              style={{ width: 92 }}
              value={invoiceDate}
              onChange={e => setInvoiceDate(e.target.value)}
            />
            <span style={{ fontSize: 10.5, fontWeight: 'bold', color: '#000' }}>{cashierUsername}</span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: 10, color: 'transparent' }}>0</span>
            <label style={{ width: 80, fontSize: 11, textAlign: 'right', color: '#800000', fontWeight: 'bold' }}>
              {isEnglishOnly ? 'RATE TYPE:' : 'விலை வகை:'}
            </label>
            <select
              data-nav-order="30"
              className="win-input-classic"
              style={{ width: 120, fontSize: 11 }}
              value={rateType}
              onMouseDown={e => { e.currentTarget.dataset.selectOpen = 'true'; }}
              onBlur={e => { delete e.currentTarget.dataset.selectOpen; }}
              onChange={e => {
                delete e.currentTarget.dataset.selectOpen;
                setRateType(e.target.value);
              }}
              onKeyDown={e => {
                if (e.altKey && e.key === 'ArrowDown') {
                  e.currentTarget.dataset.selectOpen = 'true';
                }
              }}
            >
              <option value="1 RRate">1 RRate</option>
              <option value="2 SRate">2 SRate</option>
              <option value="3 WRate">3 மொ.விலை</option>
            </select>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: 10, color: 'transparent' }}>0</span>
            <label style={{ width: 80, fontSize: 11, textAlign: 'right' }}>
              {isEnglishOnly ? 'Customer Code' : 'எண் :'}
            </label>
            <input
              type="text"
              data-nav-order="40"
              className="win-input-classic"
              style={{ width: 120 }}
              value={customerCodeInput}
              onChange={e => setCustomerCodeInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const q = customerCodeInput.trim().toLowerCase();
                  const found =
                    customers.find(c => c.code.toLowerCase() === q) ||
                    customers.find(c => c.code.toLowerCase().startsWith(q));
                  if (found) {
                    selectCustomer(found);
                    barcodeRef.current?.focus();
                  }
                }
              }}
            />
          </div>
        </div>

        {/* Middle Navigation Red Pill Buttons (F8 & F7 neatly below << and >>) */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingTop: 2 }}>
          <div className="nav-btn-group">
            <div className="nav-btn-col">
              <button className="nav-btn" title={isEnglishOnly ? 'First Saved Bill (Oldest)' : 'முதல் பில்'} onClick={handleFirstBill}>|&lt;</button>
            </div>
            <div className="nav-btn-col">
              <button className="nav-btn" title={isEnglishOnly ? 'Previous / Last Bill (F8)' : 'முந்தைய பில் (F8)'} onClick={handlePrevBill}>&lt;&lt;</button>
              <span className="nav-btn-subtext">F8</span>
            </div>
            <div className="nav-btn-col">
              <button className="nav-btn" title={isEnglishOnly ? 'Next Bill / New Bill (F7)' : 'அடுத்த பில் (F7)'} onClick={handleNextBill}>&gt;&gt;</button>
              <span className="nav-btn-subtext">F7</span>
            </div>
            <div className="nav-btn-col">
              <button className="nav-btn" title={isEnglishOnly ? 'Latest Saved Bill' : 'கடைசி பில்'} onClick={handleLatestBill}>&gt;|</button>
            </div>
          </div>
        </div>

        {/* Right: Bordered Customer Box */}
        <fieldset style={{
          flex: 1,
          border: '1px solid #7F9DB9',
          padding: '2px 6px',
          background: '#F0F8FF', // Soft light cyan/blue
          margin: 0
        }}>
          <legend style={{ fontSize: 10.5, color: '#B45309', fontWeight: 'bold' }}>
            {isEnglishOnly ? 'Customer Name' : 'வாடிக்கையாளர்'}
          </legend>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center', position: 'relative' }}>
              <input
                type="text"
                data-nav-order="50"
                className="win-input-classic"
                style={{ flex: 1, background: '#FFF' }}
                value={customerNameInput}
                onChange={e => {
                  const val = e.target.value;
                  setCustomerNameInput(val);
                  setCustomerDropIdx(0);
                  setIsCustomerDropOpen(val.trim().length > 0);
                }}
                onBlur={() => setTimeout(() => setIsCustomerDropOpen(false), 150)}
                onKeyDown={e => {
                  if (e.altKey && e.key === 'ArrowDown') {
                    e.preventDefault();
                    setCustomerDropIdx(0);
                    setIsCustomerDropOpen(prev => !prev);
                  } else if (e.key === 'Enter' && !isCustomerDropOpen) {
                    const q = customerNameInput.trim().toLowerCase();
                    const found = customers.find(c => c.name.toLowerCase() === q) || customers.find(c => c.name.toLowerCase().includes(q));
                    if (found) selectCustomer(found);
                  }
                }}
              />
              {isCustomerDropOpen && customerDropMatches.length > 0 && (
                <div
                  ref={customerDropRef}
                  style={{
                    position: 'absolute',
                    top: 21,
                    left: 0,
                    right: 68,
                    maxHeight: 150,
                    overflowY: 'auto',
                    background: '#FFFFFF',
                    border: '1px solid #404040',
                    boxShadow: '2px 2px 6px rgba(0,0,0,0.3)',
                    zIndex: 540,
                    fontSize: 11
                  }}
                >
                  {customerDropMatches.map((c, idx) => {
                    const sel = idx === customerDropIdx;
                    return (
                      <div
                        key={c.code}
                        data-nav-active={sel ? 'true' : undefined}
                        onMouseDown={() => {
                          selectCustomer(c);
                          setIsCustomerDropOpen(false);
                          barcodeRef.current?.focus();
                        }}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '48px 1fr 90px',
                          padding: '2px 6px',
                          cursor: 'pointer',
                          fontWeight: 'bold',
                          background: sel ? '#316AC5' : idx % 2 === 0 ? '#F8C8F8' : '#FBD8FA',
                          color: sel ? '#FFF' : '#000'
                        }}
                      >
                        <span>{c.code}</span>
                        <span>{c.name}</span>
                        <span style={{ textAlign: 'right' }}>{c.phone1}</span>
                      </div>
                    );
                  })}
                </div>
              )}
              <button
                className="win-btn-classic"
                style={{ fontSize: 10, height: 20 }}
                onClick={() => setIsCustomerSearchOpen(true)}
              >
                {isEnglishOnly ? 'F6 Search' : 'F6 தேடு'}
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 4, alignItems: 'center', fontSize: 10.5 }}>
              <div>
                <label style={{ display: 'block', color: '#666' }}>{isEnglishOnly ? 'T.POINTS' : 'பாயிண்ட்'}</label>
                <input
                  type="text"
                  readOnly
                  data-nav-order="60"
                  className="win-input-classic"
                  style={{ width: '100%', background: '#F3F4F6' }}
                  value={customerPointsInput}
                />
              </div>
              <div>
                <label style={{ display: 'block', color: '#666' }}>{isEnglishOnly ? 'Prev Purchase' : 'முன் பாக்கி'}</label>
                <input
                  type="text"
                  data-nav-order="70"
                  className="win-input-classic"
                  style={{ width: '100%' }}
                  value={customerPrevPurchaseInput}
                  onChange={e => updateActiveCustomerField('previousPurchase', e.target.value)}
                />
              </div>
              <div>
                <label style={{ display: 'block', color: '#666' }}>{isEnglishOnly ? 'Balance' : 'மு.கொள்முதல்'}</label>
                <input
                  type="text"
                  data-nav-order="80"
                  className="win-input-classic"
                  style={{ width: '100%', color: (parseFloat(customerBalanceInput) || 0) > 0 ? '#B22222' : '#000', fontWeight: 'bold' }}
                  value={customerBalanceInput}
                  onChange={e => updateActiveCustomerField('balance', e.target.value)}
                />
              </div>
            </div>
          </div>
        </fieldset>

        {/* Far Right Vertical S A L E Ribbon */}
        <div className="sale-vertical-ribbon">
          <span>S</span>
          <span>A</span>
          <span>L</span>
          <span>E</span>
        </div>
      </div>

      {/* PRODUCT ENTRY BOX (Bordered 'Product' Groupbox) */}
      <fieldset style={{
        margin: '2px 6px',
        padding: '2px 6px',
        border: '1px solid #808080',
        background: '#ECE9D8',
        position: 'relative'
      }}>
        <legend style={{ color: '#800000', fontWeight: 'bold', fontSize: 11 }}>
          {isEnglishOnly ? 'Product' : 'பொருள்'}
        </legend>

        <span style={{ position: 'absolute', top: -8, left: 70, fontSize: 10, color: '#666' }}>0</span>

        {/* Top line: Conditional Barcode input (when BCODE checked) + Scale + Stock Balance */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 2, minHeight: 22 }}>
          <span style={{ fontSize: 10, color: '#666' }}>0</span>
          {showBarcodeCol && (
            <>
              <label style={{ fontSize: 11, fontWeight: 'bold', color: '#800000' }}>
                {isEnglishOnly ? 'Barcode :' : 'பார்கோடு :'}
              </label>
              <input
                ref={barcodeRef}
                type="text"
                data-nav-order="90"
                className="win-input-barcode-yellow"
                style={{ flex: 1 }}
                placeholder={isEnglishOnly ? 'Scan Barcode / Code...' : 'பார்கோடு / குறியீடு...'}
                value={entryBarcode}
                onChange={e => {
                  if (selectedProduct) {
                    setSelectedProduct(null);
                    setEntryName('');
                    setEntryCode('');
                  }
                  setEntryBarcode(e.target.value);
                  setIsAutoCompleteOpen(e.target.value.trim().length > 0);
                  setAutoCompleteIndex(0);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    const raw = entryBarcode.trim();
                    const exactHit = findDirectPosProductMatchIndexed(productSearchIndex, raw);
                    if (exactHit) {
                      handleSelectProduct(exactHit);
                    } else if (isAutoCompleteOpen && filteredProducts[autoCompleteIndex]) {
                      handleSelectProduct(filteredProducts[autoCompleteIndex]);
                    } else {
                      handleAddItem();
                    }
                  }
                }}
              />
            </>
          )}
          <button
            type="button"
            className="win-btn"
            style={{ fontSize: 10.5, padding: '1px 6px', height: 21 }}
            title={isEnglishOnly ? 'Read weight from USB Serial weighing scale' : 'தராசு எடையை படி'}
            onClick={handleReadSerialScale}
          >
            ⚖ Scale
          </button>
          {expiryAlertMsg && (
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 'bold',
                padding: '1px 6px',
                borderRadius: 3,
                background: expiryAlertMsg.startsWith('EXPIRED') ? '#FEE2E2' : '#FEF3C7',
                color: expiryAlertMsg.startsWith('EXPIRED') ? '#991B1B' : '#92400E',
                border: `1px solid ${expiryAlertMsg.startsWith('EXPIRED') ? '#FCA5A5' : '#FCD34D'}`
              }}
            >
              {expiryAlertMsg}
            </span>
          )}
          {canViewCostPricing && (
            <span style={{ fontSize: 10.5, fontWeight: 'bold', color: '#000' }}>
              {entryPRate ? <span style={{ color: '#000', fontWeight: 'bold' }}>{entryPRate}</span> : '0'}
            </span>
          )}
          <span style={{ marginLeft: 'auto', fontSize: 13, fontWeight: 'bold', color: '#008000' }}>
            {(() => {
              if (!selectedProduct) return 'Stock : 0.00';
              if (selectedProduct.variantId && entryUnit === '__variant__') {
                const mUnit = selectedProduct.masterUnit || selectedProduct.unit;
                const mStock = selectedProduct.masterStock;
                const packInfo = mStock !== undefined && (selectedProduct.boxSize || 1) > 1
                  ? formatPackAndPiecesBreakdown(mStock, mUnit, selectedProduct.boxSize || 1).breakdown
                  : '';
                const poolNote = mUnit && mStock !== undefined
                  ? ` (${packInfo || `${mStock} ${mUnit}`} Master)`
                  : '';
                return `Stock : ${selectedProduct.currentStock.toFixed(2)} ${selectedProduct.unit}${poolNote}`;
              }
              const masterU = selectedProduct.masterUnit || selectedProduct.unit;
              const masterPool = selectedProduct.masterStock ?? selectedProduct.currentStock;
              const activeU = entryUnit || selectedProduct.unit;
              const adminUnitsStore = loadAdminStore();
              const adminProdRef = adminUnitsStore.products.find(p => p.id === (selectedProduct.baseProductId || selectedProduct.id));
              const factor = getUnitFactorToBase(activeU, masterU, selectedProduct.boxSize || 1, adminUnitsStore.baseUnits, adminProdRef?.baseUnitId);
              const converted = masterPool / Math.max(1e-6, factor);
              const dec = Math.abs(converted - Number(converted.toFixed(2))) > 0.0004 ? 3 : 2;
              return `Stock : ${converted.toFixed(dec)} ${activeU}`;
            })()}
          </span>
        </div>

        {/* Bottom line: Inputs aligned with labels + Full-width Pink Autocomplete Overlay (Images 3 & 4) */}
        <div style={{ position: 'relative' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '106px 1fr 74px 68px 56px 60px 82px 104px', gap: 3, alignItems: 'end' }}>
            <div>
              <label style={{ display: 'block', fontSize: 10, color: '#000080', fontWeight: 'bold' }}>
                {isEnglishOnly ? 'Code' : 'எண்:'}
              </label>
              <input
                ref={codeInputRef}
                type="text"
                data-nav-order="100"
                className="win-input-classic"
                style={{ width: '100%' }}
                value={entryCode}
                placeholder={!showBarcodeCol ? (isEnglishOnly ? 'Manual Code...' : 'குறியீடு...') : undefined}
                onChange={e => {
                  if (selectedProduct) {
                    setSelectedProduct(null);
                    setEntryName('');
                    setEntryBarcode('');
                  }
                  const val = e.target.value;
                  setEntryCode(val);
                  if (!showBarcodeCol) {
                    setIsAutoCompleteOpen(val.trim().length > 0);
                    setAutoCompleteIndex(0);
                  }
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    const raw = entryCode.trim();
                    const exactManualCode = findDirectPosProductMatchIndexed(
                      productSearchIndex,
                      raw,
                      undefined,
                      { allowBarcodeLookup: false }
                    );
                    if (exactManualCode) {
                      handleSelectProduct(exactManualCode);
                    } else if (!showBarcodeCol && isAutoCompleteOpen && filteredProducts[autoCompleteIndex]) {
                      handleSelectProduct(filteredProducts[autoCompleteIndex]);
                    } else {
                      void posAlert(isEnglishOnly ? 'Product not found for entered code.' : 'பொருள் காணப்படவில்லை!', {
                        title: isEnglishOnly ? 'Product Not Found' : 'பொருள் இல்லை',
                        tone: 'warning'
                      });
                    }
                  }
                }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10, color: '#000080', fontWeight: 'bold' }}>
                {isEnglishOnly ? 'Name' : 'பொருட்பெயர்'}
              </label>
              <input
                ref={nameRef}
                type="text"
                data-nav-order="110"
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={entryName}
                onChange={e => {
                  if (selectedProduct) {
                    setSelectedProduct(null);
                    setEntryBarcode('');
                    setEntryCode('');
                  }
                  setEntryName(e.target.value);
                  setIsAutoCompleteOpen(e.target.value.trim().length > 0);
                  setAutoCompleteIndex(0);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (isAutoCompleteOpen && filteredProducts[autoCompleteIndex]) {
                      handleSelectProduct(filteredProducts[autoCompleteIndex]);
                    } else {
                      handleAddItem();
                    }
                  }
                }}
              />
            </div>

            <div>
              <label
                style={{ display: 'block', fontSize: 10, color: '#800000', fontWeight: 'bold', textAlign: 'center', cursor: selectedProduct ? 'pointer' : 'default' }}
                title={selectedProduct ? 'Click or press F3 to choose MRP / Rate slab' : ''}
                onClick={() => {
                  if (selectedProduct) {
                    setRateSlabs(getProductSlabs(selectedProduct));
                    setSlabRowIdx(0);
                    setSlabColIdx(1);
                    setIsRateSlabOpen(prev => !prev);
                  }
                }}
              >
                MRP
              </label>
              <input
                type="text"
                data-nav-order="120"
                className="win-input-classic"
                style={{ width: '100%', textAlign: 'left' }}
                value={entryMrp}
                onChange={e => setEntryMrp(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); handleAddItem(); } }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10, color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>
                {isEnglishOnly ? 'Rate' : 'விலை'}
              </label>
              <input
                type="text"
                data-nav-order="130"
                className="win-input-classic"
                style={{ width: '100%', textAlign: 'left', fontWeight: 'bold' }}
                value={entryRate}
                onChange={e => handleRateChange(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); handleAddItem(); } }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10, color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>
                {isEnglishOnly ? 'Qty' : 'அளவு'}
              </label>
              <input
                ref={qtyRef}
                type="text"
                data-nav-order="140"
                className="win-input-classic"
                style={{ width: '100%', textAlign: 'left', fontWeight: 'bold' }}
                value={entryQty}
                onChange={e => handleQtyChange(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); handleAddItem(); } }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10, color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>
                {isEnglishOnly ? 'Unit' : 'அலகு'}
              </label>
              <select
                data-nav-order="145"
                className="win-input-classic"
                style={{ width: '100%', padding: '1px 2px', fontWeight: 'bold', fontSize: 11 }}
                disabled={!selectedProduct}
                value={entryUnit || (selectedProduct ? selectedProduct.unit : '')}
                onChange={e => handleUnitChange(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); handleAddItem(); } }}
              >
                {!selectedProduct ? (
                  <option value="">-</option>
                ) : (
                  <>
                    {selectedProduct.variantId && (
                      <option value="__variant__">{selectedProduct.variantLabel || selectedProduct.unit}</option>
                    )}
                    {(() => {
                      const baseUnitForList = selectedProduct.masterUnit || selectedProduct.unit;
                      const adminUnitsStore = loadAdminStore();
                      const adminProdRef = adminUnitsStore.products.find(p => p.id === (selectedProduct.baseProductId || selectedProduct.id));
                      return getCompatibleUnits(baseUnitForList, adminUnitsStore.baseUnits, adminProdRef?.baseUnitId).map(u => (
                        <option key={u} value={u}>{u}</option>
                      ));
                    })()}
                  </>
                )}
              </select>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10, color: '#000080', fontWeight: 'bold', textAlign: 'center' }}>
                {isEnglishOnly ? 'Value' : 'தொகை'}
              </label>
              <input
                type="text"
                data-nav-order="150"
                className="win-input-classic"
                style={{ width: '100%', textAlign: 'left', fontWeight: 'bold', color: '#B22222' }}
                value={entryValue}
                readOnly
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10, color: '#000', fontWeight: 'bold', textAlign: 'center' }}>
                TAX INFO
              </label>
              <div style={{ display: 'flex', gap: 2 }}>
                <input type="text" data-nav-order="160" className="win-input-classic" style={{ width: '44%', textAlign: 'left' }} value={entryGst} readOnly />
                <input type="text" data-nav-order="165" className="win-input-classic" style={{ width: '56%', textAlign: 'left' }} value={entryCess === '0' ? '' : entryCess} readOnly />
              </div>
            </div>
          </div>

          {/* Image 3 Pink Product Autocomplete Overlay directly below entry row */}
          {isAutoCompleteOpen && filteredProducts.length > 0 && (
            <div ref={autoCompleteOverlayRef} className="autocomplete-overlay" style={{ width: '100%', left: 0, right: 0 }}>
              <table className="autocomplete-table">
                <thead>
                  <tr>
                    <th style={{ width: 70 }}>Code</th>
                    <th>Product Name</th>
                    <th style={{ width: 72 }}>Unit</th>
                    <th style={{ width: 75, textAlign: 'right' }}>Mrp</th>
                    <th style={{ width: 75, textAlign: 'right' }}>Rate</th>
                    <th style={{ width: 65, textAlign: 'right' }}>Stock</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredProducts.map((p, idx) => (
                    <tr
                      key={p.id}
                      data-nav-active={idx === autoCompleteIndex ? 'true' : undefined}
                      className={idx === autoCompleteIndex ? 'selected' : ''}
                      onMouseDown={() => handleSelectProduct(p)}
                    >
                      <td><b>{p.code}</b></td>
                      <td style={{ fontFamily: "'Noto Sans Tamil', sans-serif" }}><b>{formatUnifiedProductName(p.name, p.tamilName)}</b></td>
                      <td style={{ whiteSpace: 'nowrap' }}>{p.unit}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{p.mrp.toFixed(2)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{getProductRate(p).toFixed(2)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold' }}>{p.currentStock.toFixed(p.isDecimal ? 2 : 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </fieldset>

      {/* MAIN DATAGRID OR INLINE SEARCH CUSTOMER PANEL (Images 1 & 2) */}
      <div
        ref={cartGridRef}
        style={{
          flex: 1,
          overflowY: 'auto',
          background: '#808080', // Classic container border background
          margin: '2px 6px',
          border: '1px inset #808080',
          position: 'relative'
        }}
      >
        {isCustomerSearchOpen ? (
          /* Image 2: Inline F6 Search Customer Panel matching exact lavender design & 8 columns */
          <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: '#808080' }}>
            <fieldset style={{ border: '1px solid #7F9DB9', padding: '4px 8px 6px 8px', background: '#CCCCFF', margin: 0 }}>
              <legend style={{ fontWeight: 'bold', fontSize: 11, color: '#000' }}>
                {isEnglishOnly ? 'Search Customer' : 'வாடிக்கையாளர் தேடல்'}
              </legend>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 14 }}>
                <div style={{ display: 'flex', gap: 12, fontSize: 11, fontWeight: 'bold' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="radio" name="inlineSearchBy" checked={custSearchBy === 'name'} onChange={() => setCustSearchBy('name')} /> Name
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="radio" name="inlineSearchBy" checked={custSearchBy === 'phone1'} onChange={() => setCustSearchBy('phone1')} /> Phone1
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="radio" name="inlineSearchBy" checked={custSearchBy === 'phone2'} onChange={() => setCustSearchBy('phone2')} /> Phone2
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
                    <input type="radio" name="inlineSearchBy" checked={custSearchBy === 'cell'} onChange={() => setCustSearchBy('cell')} /> Cell No
                  </label>
                </div>
                <input
                  type="text"
                  className="win-input-classic"
                  style={{ width: 225, fontWeight: 'bold' }}
                  value={custSearchTerm}
                  onChange={e => { setCustSearchTerm(e.target.value); setCustSearchRowIdx(0); }}
                  autoFocus
                />
              </div>
            </fieldset>

            <div ref={custSearchGridRef} style={{ flex: 1, overflowY: 'auto', background: '#808080' }}>
              <table className="vanigam-grid" style={{ width: 'auto', minWidth: 740 }}>
                <thead>
                  <tr>
                    <th style={{ width: 58 }}>Code</th>
                    <th style={{ width: 145 }}>Name</th>
                    <th style={{ width: 105 }}>Add1</th>
                    <th style={{ width: 105 }}>Add2</th>
                    <th style={{ width: 95 }}>Add4</th>
                    <th style={{ width: 85, textAlign: 'right' }}>Phone1</th>
                    <th style={{ width: 85, textAlign: 'right' }}>Phone2</th>
                    <th style={{ width: 75, textAlign: 'right' }}>CellNo</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSearchCustomers.map((c, rIdx) => {
                    const isRow = rIdx === custSearchRowIdx;
                    const cStyle = (cIdx: number): React.CSSProperties => ({
                      background: isRow && custSearchColIdx === cIdx ? '#316AC5' : '#D8D8EC',
                      color: isRow && custSearchColIdx === cIdx ? '#FFF' : '#000',
                      fontWeight: 'bold'
                    });
                    return (
                      <tr
                        key={c.code}
                        data-nav-active={isRow ? 'true' : undefined}
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          selectCustomer(c);
                          setIsCustomerSearchOpen(false);
                          barcodeRef.current?.focus();
                        }}
                      >
                        <td style={cStyle(0)}>{c.code}</td>
                        <td style={cStyle(1)}>{c.name}</td>
                        <td style={cStyle(2)}>{c.phone1 || '—'}</td>
                        <td style={cStyle(3)}>₹{c.balance.toFixed(2)}</td>
                        <td style={cStyle(4)}>{(c.points || 0).toFixed(0)} pts</td>
                        <td style={{ ...cStyle(5), textAlign: 'right' }}>{c.phone1}</td>
                        <td style={{ ...cStyle(6), textAlign: 'right' }}>{c.phone2 || '0'}</td>
                        <td style={{ ...cStyle(7), textAlign: 'right' }}>{c.phone2 || '0'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <table className="vanigam-grid" data-nav-grid="cart">
            <thead>
              <tr>
                <th style={{ width: 70, textAlign: 'center' }}>{isEnglishOnly ? 'Code' : 'எண்'}</th>
                <th style={{ width: 340 }}>{isEnglishOnly ? 'Product Name' : 'பொருள் பெயர்'}</th>
                <th style={{ width: 85, textAlign: 'right' }}>{isEnglishOnly ? 'Rate' : 'விலை'}</th>
                <th style={{ width: 75, textAlign: 'right' }}>{isEnglishOnly ? 'Qty' : 'அளவு'}</th>
                <th style={{ width: 85, textAlign: 'right' }}>{isEnglishOnly ? 'Mrp' : 'MRP'}</th>
                <th style={{ width: 105, textAlign: 'right' }}>{isEnglishOnly ? 'Value' : 'தொகை'}</th>
              </tr>
            </thead>
            <tbody>
              {cartItems.length === 0 ? (
                <tr data-nav-skip="true">
                  <td style={{ textAlign: 'center' }}>&nbsp;</td>
                  <td></td>
                  <td></td>
                  <td></td>
                  <td></td>
                  <td></td>
                </tr>
              ) : (
                cartItems.map((item, idx) => {
                  const isSelected = idx === selectedRowIndex;
                  const cellCls = (cIdx: number): React.CSSProperties =>
                    isSelected && selectedColIndex === cIdx
                      ? { background: '#0000CC', color: '#FFFFFF', outline: '1px solid #FFFF80', outlineOffset: -1 }
                      : {};
                  const handleCellEnter = (colIdx: number) => (e: React.KeyboardEvent<HTMLInputElement>) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    const table = e.currentTarget.closest('table');
                    if (colIdx < 4 && table) {
                      const next = table.querySelector<HTMLInputElement>(
                        `[data-grid-cell="true"][data-row="${idx}"][data-col="${colIdx + 1}"]`
                      );
                      if (next) {
                        next.focus();
                        return;
                      }
                    }
                    if (idx + 1 < cartItems.length && table) {
                      const nextRowCell = table.querySelector<HTMLInputElement>(
                        `[data-grid-cell="true"][data-row="${idx + 1}"][data-col="2"]`
                      );
                      if (nextRowCell) {
                        nextRowCell.focus();
                        return;
                      }
                    }
                    barcodeRef.current?.focus();
                  };
                  return (
                    <tr
                      key={idx}
                      className={isSelected ? 'selected' : ''}
                      onClick={() => setSelectedRowIndex(idx)}
                    >
                      <td style={{ padding: 0, ...cellCls(0) }}>
                        <input
                          type="text"
                          data-grid-cell="true"
                          data-row={idx}
                          data-col={0}
                          className="vanigam-grid-cell-input"
                          style={{ textAlign: 'right' }}
                          value={item.product.code}
                          onFocus={e => {
                            setSelectedRowIndex(idx);
                            setSelectedColIndex(0);
                            const inp = e.currentTarget;
                            requestAnimationFrame(() => inp.select());
                          }}
                          onKeyDown={handleCellEnter(0)}
                          onChange={e => handleUpdateCartCell(idx, 'code', e.target.value)}
                        />
                      </td>
                      <td style={{ padding: 0, ...cellCls(1) }}>
                        <input
                          type="text"
                          data-grid-cell="true"
                          data-row={idx}
                          data-col={1}
                          className="vanigam-grid-cell-input"
                          style={{ fontFamily: "'Noto Sans Tamil', sans-serif" }}
                          value={formatUnifiedProductName(item.product.name, item.product.tamilName)}
                          onFocus={e => {
                            setSelectedRowIndex(idx);
                            setSelectedColIndex(1);
                            const inp = e.currentTarget;
                            requestAnimationFrame(() => inp.select());
                          }}
                          onKeyDown={handleCellEnter(1)}
                          onChange={e => handleUpdateCartCell(idx, 'name', e.target.value)}
                        />
                      </td>
                      <td style={{ padding: 0, ...cellCls(2) }}>
                        <GridNumericInput
                          value={item.rate}
                          formatDisplay={formatPosUnitRate}
                          dataRow={idx}
                          dataCol={2}
                          commitOnBlur
                          onFocusCell={() => { setSelectedRowIndex(idx); setSelectedColIndex(2); }}
                          onKeyDown={handleCellEnter(2)}
                          onCommit={val => handleUpdateCartCell(idx, 'rate', val)}
                        />
                      </td>
                      <td style={{ padding: 0, ...cellCls(3) }}>
                        <GridNumericInput
                          value={item.quantity}
                          formatDisplay={formatPosQty}
                          dataRow={idx}
                          dataCol={3}
                          onFocusCell={() => { setSelectedRowIndex(idx); setSelectedColIndex(3); }}
                          onKeyDown={handleCellEnter(3)}
                          onCommit={val => handleUpdateCartCell(idx, 'quantity', val)}
                        />
                      </td>
                      <td style={{ padding: 0, ...cellCls(4) }}>
                        <GridNumericInput
                          value={item.mrp}
                          formatDisplay={formatPosUnitRate}
                          dataRow={idx}
                          dataCol={4}
                          onFocusCell={() => { setSelectedRowIndex(idx); setSelectedColIndex(4); }}
                          onKeyDown={handleCellEnter(4)}
                          onCommit={val => handleUpdateCartCell(idx, 'mrp', val)}
                        />
                      </td>
                      <td style={{ padding: 0, ...cellCls(5) }}>
                        <input
                          type="text"
                          readOnly
                          data-grid-cell="true"
                          data-row={idx}
                          data-col={5}
                          className="vanigam-grid-cell-input"
                          style={{ textAlign: 'right', color: isSelected ? '#FFF' : '#CC0000' }}
                          value={item.lineValue.toFixed(2)}
                          onFocus={() => { setSelectedRowIndex(idx); setSelectedColIndex(5); }}
                        />
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {/* Image 1: Multi-MRP Rate Slab Selector Popup (MRP | RATE | PRATE) with L/R/U/D cell navigation */}
        {isRateSlabOpen && rateSlabs.length > 0 && (
          <div
            style={{
              position: 'absolute',
              top: 6,
              left: '50%',
              transform: 'translateX(-50%)',
              width: 340,
              background: '#808080',
              border: '1px solid #404040',
              boxShadow: '2px 3px 6px rgba(0,0,0,0.45)',
              zIndex: 450
            }}
          >
            <table className="vanigam-grid" style={{ fontSize: 11 }}>
              <thead>
                <tr>
                  <th>MRP</th>
                  <th>RATE</th>
                  {canViewCostPricing && <th>PRATE</th>}
                </tr>
              </thead>
              <tbody>
                {rateSlabs.map((slab, rIdx) => (
                  <tr key={rIdx} style={{ cursor: 'pointer' }} onClick={() => applyRateSlab(slab)}>
                    <td
                      style={{
                        textAlign: 'right',
                        fontWeight: 'bold',
                        background: rIdx === slabRowIdx && slabColIdx === 0 ? '#0000CC' : '#F8C4C4',
                        color: rIdx === slabRowIdx && slabColIdx === 0 ? '#FFFFFF' : '#000000'
                      }}
                    >
                      {formatPosUnitRate(slab.mrp)}
                    </td>
                    <td
                      style={{
                        textAlign: 'right',
                        fontWeight: 'bold',
                        background: rIdx === slabRowIdx && slabColIdx === 1 ? '#0000CC' : '#F8C4C4',
                        color: rIdx === slabRowIdx && slabColIdx === 1 ? '#FFFFFF' : '#000000'
                      }}
                    >
                      {formatPosUnitRate(slab.rate)}
                    </td>
                    {canViewCostPricing && (
                      <td
                        style={{
                          textAlign: 'right',
                          fontWeight: 'bold',
                          background: rIdx === slabRowIdx && slabColIdx === 2 ? '#0000CC' : '#F8C4C4',
                          color: rIdx === slabRowIdx && slabColIdx === 2 ? '#FFFFFF' : '#000000'
                        }}
                      >
                        {formatPosUnitRate(slab.prate)}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* FULL-WIDTH SUMMARY FOOTER (Expanded 13-cell Metrics + Return/Change Readout) */}
      <div style={{
        background: '#ECE9D8',
        borderTop: '1px solid #808080',
        padding: '4px 8px',
        fontSize: 11
      }}>
        {/* Row 1: Full-width responsive CSS Grid so all 13 fields breathe cleanly */}
        <div style={{
          display: 'grid',
          gridTemplateColumns: '0.6fr 1.1fr 0.75fr 0.9fr 0.7fr 0.7fr 1.35fr 0.85fr 0.75fr 1.15fr 0.8fr 0.85fr 1.05fr minmax(96px, auto)',
          gap: 5,
          alignItems: 'end'
        }}>
          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'Items' : 'எண்'}</span>
            <input type="text" data-nav-order="200" readOnly className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={totalItemsCount} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'Gross Amt' : 'நி.தொகை'}</span>
            <input type="text" data-nav-order="210" readOnly className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={totalGrossAmt.toFixed(2)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'POINTS' : 'புள்ளி'}</span>
            <input type="text" data-nav-order="220" className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={pointsUsed} onChange={e => setPointsUsed(e.target.value)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label" style={{ color: '#CC0000' }}>{isEnglishOnly ? 'Tax Amt' : 'வரி'}</span>
            <input type="text" data-nav-order="230" readOnly className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={totalTaxAmt.toFixed(2)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label" style={{ color: '#CC0000' }}>CESS</span>
            <input type="text" data-nav-order="240" readOnly className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={totalCessAmt.toFixed(2)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label" style={{ color: '#CC0000' }}>A.CESS</span>
            <input type="text" data-nav-order="250" readOnly className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value="0.00" />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'Discount (% / ₹)' : 'தள்ளுபடி'}</span>
            <div style={{ display: 'flex', gap: 3 }}>
              <input
                type="text"
                data-nav-order="260"
                className="win-input-classic"
                style={{ width: '42%', height: 21, fontSize: 11.5, fontWeight: 'bold' }}
                value={billDiscPct}
                onChange={e => {
                  const pct = e.target.value;
                  setBillDiscPct(pct);
                  const pctNum = parseFloat(pct) || 0;
                  setBillDiscAmt(((totalGrossAmt * pctNum) / 100).toFixed(2));
                }}
              />
              <input
                type="text"
                data-nav-order="270"
                className="win-input-classic"
                style={{ width: '58%', height: 21, fontSize: 11.5, fontWeight: 'bold' }}
                value={billDiscAmt}
                onChange={e => {
                  setBillDiscPct('0');
                  setBillDiscAmt(e.target.value);
                }}
              />
            </div>
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'Delivery' : 'டெலிவரி'}</span>
            <input type="text" data-nav-order="280" className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={deliveryCharge} onChange={e => setDeliveryCharge(e.target.value)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'ROff' : 'ரவுண்ட்'}</span>
            <input type="text" data-nav-order="290" readOnly className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={netSettlement.roundOff.toFixed(2)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'Nett Amt' : 'மொத்தம்'}</span>
            <input type="text" data-nav-order="300" readOnly className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold', background: '#F0FDF4', color: '#14532D' }} value={netSettlement.netAmount.toFixed(2)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'MISC' : 'மற்றவை'}</span>
            <input type="text" data-nav-order="310" className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={miscAmt} onChange={e => setMiscAmt(e.target.value)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'Other Amt' : 'இ.தொகை'}</span>
            <input type="text" data-nav-order="320" className="win-input-classic" style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }} value={otherAmt} onChange={e => setOtherAmt(e.target.value)} />
          </div>

          <div className="pos-summary-cell">
            <span className="pos-summary-label">{isEnglishOnly ? 'Paid Amt' : 'செலுத்தியது'}</span>
            <input
              type="text"
              data-nav-order="330"
              className="win-input-classic"
              style={{ width: '100%', height: 21, fontSize: 11.5, fontWeight: 'bold' }}
              value={summaryPaidAmt}
              onChange={e => {
                const raw = e.target.value;
                setSummaryPaidAmt(raw);
                const paid = parseFloat(raw) || 0;
                const payableTarget = computeInvoiceNetRoundOff(totalNetAmt).netAmount;
                setChangeReturnedAmt(Math.max(0, paid - payableTarget).toFixed(2));
              }}
            />
          </div>

          {/* FAR RIGHT RETURN / CHANGE DISPLAY WITH LABEL */}
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            justifyContent: 'flex-end',
            paddingLeft: 8,
            borderLeft: '1px solid #C0C0C0'
          }}>
            <span style={{ fontSize: 9.5, fontWeight: 'bold', color: '#475569', textTransform: 'uppercase', lineHeight: 1 }}>
              {isEnglishOnly ? 'Return Chg' : 'மீதி'}
            </span>
            <span style={{
              fontSize: 22,
              fontWeight: 'bold',
              fontFamily: 'Arial, sans-serif',
              color: '#CC0000',
              lineHeight: 1.05
            }}>
              {isSaveConfirmOpen ? Math.max(0, (parseFloat(savePaidAmt) || 0) - netSettlement.netAmount).toFixed(2) : changeReturnedAmt}
            </span>
          </div>
        </div>

        {/* Row 2: Information Note Input */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
          <label style={{ fontSize: 10.5, color: '#000080', fontWeight: 'bold', whiteSpace: 'nowrap' }}>
            {isEnglishOnly ? 'Information :' : 'குறிப்பு :'}
          </label>
          <input
            type="text"
            data-nav-order="340"
            className="win-input-classic"
            style={{ flex: 1, height: 20, fontSize: 11.5 }}
            placeholder={isEnglishOnly ? 'Scan barcode or press F1 / type product name above...' : 'மேலே உள்ள மஞ்சள் பெட்டியில் பார்கோடு ஸ்கேன் செய்யவும்...'}
            value={infoNote}
            onChange={e => setInfoNote(e.target.value)}
          />
        </div>
      </div>
      </>
      )}

      {/* ELABORATED FULL-WIDTH SHORTCUT KEYCAP STRIP + BILL NAVIGATOR */}
      <div style={{
        background: '#E5E1CE',
        borderTop: '1px solid #808080',
        padding: '4px 8px',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 10,
        userSelect: 'none'
      }}>
        <div style={{
          flex: 1,
          display: 'flex',
          flexWrap: 'wrap',
          gap: '4px 6px',
          alignItems: 'center'
        }}>
          {[
            { key: 'CTRL+N', label: isEnglishOnly ? 'New Bill' : 'புதிய பில்', primary: true, onClick: () => { void handleNewRecord(); } },
            { key: 'CTRL+S', label: isEnglishOnly ? 'Finalize & Save' : 'சேமி', primary: true, onClick: handleSaveBill },
            { key: 'CTRL+X', label: isEnglishOnly ? 'Delete Row' : 'நீக்கு', primary: true, onClick: () => handleDeleteRow() },
            { key: 'ALT+P', label: isEnglishOnly ? 'Print' : 'அச்சிடு', primary: true, onClick: handlePrintClick },
            { key: 'F2', label: isEnglishOnly ? 'UPI / Split / Card' : 'UPI / கார்டு', primary: true, onClick: () => { if (cartItems.length > 0) { if (isEstimateMode && !editingBillId) handleSaveBill(); else setIsPaymentModalOpen(true); } } },
            { key: 'F1', label: isEnglishOnly ? 'Product' : 'பொருள்', primary: false, onClick: focusProductEntry },
            { key: 'F5', label: isEnglishOnly ? 'Rate Type' : 'விலை வகை', primary: false, onClick: () => setRateType(prev => (prev === '1 RRate' ? '2 SRate' : prev === '2 SRate' ? '3 WRate' : '1 RRate')) },
            { key: 'F6', label: isEnglishOnly ? 'Customer' : 'வாடிக்கையாளர்', primary: false, onClick: () => setIsCustomerSearchOpen(true) },
            { key: 'F7', label: isEnglishOnly ? 'Next Bill' : 'அடுத்த பில்', primary: false, onClick: handleNextBill },
            { key: 'F8', label: isEnglishOnly ? 'Last Bill' : 'முந்தைய பில்', primary: false, onClick: handlePrevBill },
            { key: 'F11', label: isEnglishOnly ? 'Hold Bill' : 'நிறுத்து', primary: false, onClick: handleHoldBill },
            {
              key: 'F12',
              label: isEnglishOnly ? 'Retrieve Hold' : 'நிறுத்தியது எடு',
              primary: false,
              onClick: () => {
                if (heldBills.length > 0) { setHoldListIndex(0); setIsHoldListOpen(prev => !prev); }
                else void posAlert('No bills currently on hold.', { title: 'Held Bills', tone: 'info' });
              }
            },
            { key: 'ESC', label: isEnglishOnly ? 'Clear / Close' : 'முற்றும்', primary: false, onClick: handleClosePos }
          ].map(sc => (
            <button
              key={sc.key}
              type="button"
              onClick={sc.onClick}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 7px',
                borderRadius: 3,
                border: sc.primary ? '1px solid #FCA5A5' : '1px solid #94A3B8',
                background: sc.primary ? '#FFF5F5' : '#F8FAFC',
                cursor: 'pointer',
                fontSize: 10.5,
                lineHeight: 1.3
              }}
            >
              <kbd style={{
                background: sc.primary ? '#B91C1C' : '#1E3A8A',
                color: '#FFFFFF',
                padding: '0px 4px',
                borderRadius: 2,
                fontSize: 9.5,
                fontWeight: 'bold',
                fontFamily: 'Tahoma, sans-serif'
              }}>
                {sc.key}
              </kbd>
              <span style={{ fontWeight: 'bold', color: sc.primary ? '#991B1B' : '#1E293B', whiteSpace: 'nowrap' }}>
                {sc.label}
              </span>
            </button>
          ))}
        </div>

        {/* Navigation arrow buttons on bottom right */}
        <div className="nav-btn-group" style={{ flexShrink: 0 }}>
          <button className="nav-btn" title={isEnglishOnly ? 'First Saved Bill (Oldest)' : 'முதல் பில்'} onClick={handleFirstBill}>|&lt;</button>
          <button className="nav-btn" title={isEnglishOnly ? 'Previous / Last Bill (F8)' : 'முந்தைய பில் (F8)'} onClick={handlePrevBill}>&lt;&lt;</button>
          <button className="nav-btn" title={isEnglishOnly ? 'Next Bill / New Bill (F7)' : 'அடுத்த பில் (F7)'} onClick={handleNextBill}>&gt;&gt;</button>
          <button className="nav-btn" title={isEnglishOnly ? 'Latest Saved Bill' : 'கடைசி பில்'} onClick={handleLatestBill}>&gt;|</button>
        </div>
      </div>

      {/* POPUP MODALS */}

      {/* Unified Finalize Bill & Payment Dialog (Zero Bypass, Full Cash/UPI/Split/Card) */}
      {isSaveConfirmOpen && (() => {
        const surchargePctNum = savePayMode === 'CARD' ? (parseFloat(saveCardSurchargePct) || 0) : 0;
        const surchargeCalcModal = savePayMode === 'CARD' && surchargePctNum > 0
          ? computeInvoiceSurchargeBreakdown(totalNetAmt, surchargePctNum)
          : { preSurchargeNet: netSettlement.netAmount, surchargeAmount: 0, netAmount: netSettlement.netAmount, roundOff: netSettlement.roundOff };
        const billRounded = surchargeCalcModal.netAmount;
        const paidNum = parseFloat(savePaidAmt) || 0;
        const splitC = Math.max(0, parseFloat(saveSplitCash) || 0);
        const splitU = Math.max(0, parseFloat(saveSplitUpi) || 0);
        const splitCd = Math.max(0, parseFloat(saveSplitCard) || 0);
        const splitSum = splitC + splitU + splitCd;
        const effectivePaid =
          savePayMode === 'SPLIT'
            ? splitSum
            : savePayMode === 'CREDIT'
            ? 0
            : savePayMode === 'CASH'
            ? paidNum
            : billRounded;
        const returnChg = Math.max(0, effectivePaid - billRounded);
        const dueCredit = Math.max(0, billRounded - effectivePaid);
        const selectedUpiCfg = upiAccounts.find(a => a.id === saveUpiSlot) || upiAccounts[0];

        const handleFinalizeSubmit = () => {
          let finalPayment: PaymentDetails;
          if (savePayMode === 'UPI') {
            finalPayment = {
              mode: 'UPI',
              amount: billRounded,
              paidAmount: billRounded,
              changeAmount: 0,
              upiSlot: saveUpiSlot,
              upiLabel: selectedUpiCfg?.label || saveUpiSlot
            };
          } else if (savePayMode === 'SPLIT') {
            finalPayment = {
              mode: 'SPLIT',
              amount: billRounded,
              paidAmount: Math.min(billRounded, splitSum),
              changeAmount: returnChg,
              upiSlot: splitU > 0 ? saveUpiSlot : undefined,
              upiLabel: splitU > 0 ? (selectedUpiCfg?.label || saveUpiSlot) : undefined,
              split: {
                cashAmount: splitC,
                upiAmount: splitU,
                upiSlot: splitU > 0 ? saveUpiSlot : undefined,
                upiLabel: splitU > 0 ? (selectedUpiCfg?.label || saveUpiSlot) : undefined,
                cardAmount: splitCd,
                creditAmount: Math.max(0, billRounded - splitSum)
              }
            };
          } else if (savePayMode === 'CARD') {
            finalPayment = {
              mode: 'CARD',
              amount: billRounded,
              paidAmount: billRounded,
              changeAmount: 0,
              cardNumber: editingOriginalInv?.payment.cardNumber,
              bankName: editingOriginalInv?.payment.bankName,
              ...(surchargePctNum > 0
                ? {
                    cardSurchargePercent: surchargePctNum,
                    cardSurchargeAmount: surchargeCalcModal.surchargeAmount
                  }
                : {})
            };
          } else if (savePayMode === 'CREDIT') {
            finalPayment = {
              mode: 'CREDIT',
              amount: billRounded,
              paidAmount: 0,
              changeAmount: 0
            };
          } else {
            finalPayment = {
              mode: 'CASH',
              amount: billRounded,
              paidAmount: paidNum,
              changeAmount: returnChg
            };
          }
          setChangeReturnedAmt(returnChg.toFixed(2));
          finalizeAndSaveInvoice(finalPayment, savePrintReceipt);
        };

        return (
          <div className="win-modal-overlay" style={{ background: 'rgba(15, 23, 42, 0.28)' }}>
            <div
              ref={saveModalRef}
              role="dialog"
              aria-modal="true"
              aria-label={isEnglishOnly ? 'Finalize Bill and Payment' : 'பில் சேமிப்பு'}
              tabIndex={-1}
              className="win-modal-window"
              style={{
                width: 'min(560px, 95vw)',
                background: '#FFFFFF',
                border: '2px solid #000080',
                padding: '14px 18px 16px 18px',
                boxShadow: '3px 4px 12px rgba(0,0,0,0.4)'
              }}
            >
              <div style={{ textAlign: 'center', color: editingBillId ? '#B45309' : '#000080', fontWeight: 'bold', fontSize: 15, marginBottom: 4 }}>
                {editingBillId
                  ? (isEnglishOnly ? `Update Saved Bill ${invoiceNo}?` : `பில் ${invoiceNo} புதுப்பிக்கவா?`)
                  : (isEnglishOnly ? 'Are All Items Entered? Finalize Bill & Payment' : 'அனைத்து பொருட்களும் சேர்க்கப்பட்டதா? பில்லை உறுதி செய்யவும்')}
              </div>
              <div style={{ textAlign: 'center', fontSize: 11, color: '#475569', marginBottom: 10 }}>
                {isEnglishOnly
                  ? `${cartItems.length} item(s) · Stock will be updated automatically upon saving.`
                  : `${cartItems.length} பொருட்கள் · சேமித்தவுடன் இருப்பு உடனடியாகப் புதுப்பிக்கப்படும்.`}
              </div>

              {/* Payment Mode Quick Pills */}
              <div style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 11, fontWeight: 'bold', color: '#000080', marginBottom: 4 }}>
                  {isEnglishOnly ? 'Payment Mode:' : 'கட்டண முறை:'}
                </div>
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  {([
                    { id: 'CASH', label: isEnglishOnly ? 'Cash' : 'ரொக்கம்' },
                    { id: 'UPI', label: 'UPI (1/2/3)' },
                    { id: 'SPLIT', label: isEnglishOnly ? 'Split (Cash+UPI)' : 'பகிர்வு' },
                    { id: 'CARD', label: isEnglishOnly ? 'Bank Card' : 'கார்டு' },
                    { id: 'CREDIT', label: isEnglishOnly ? 'Credit (Udhaar)' : 'கடன்' }
                  ] as { id: PosPaymentMode; label: string }[]).map(pm => (
                    <button
                      key={pm.id}
                      type="button"
                      className="win-btn-classic"
                      onClick={() => setSavePayMode(pm.id)}
                      style={{
                        flex: '1 1 auto',
                        height: 'auto',
                        minHeight: 28,
                        padding: '5px 10px',
                        whiteSpace: 'nowrap',
                        fontWeight: 'bold',
                        fontSize: 11,
                        background: savePayMode === pm.id ? '#000080' : '#ECE9D8',
                        color: savePayMode === pm.id ? '#FFFFFF' : '#000000'
                      }}
                    >
                      {pm.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* UPI 1 / UPI 2 / UPI 3 Sub-Selector */}
              {(savePayMode === 'UPI' || savePayMode === 'SPLIT') && (
                <div style={{ background: '#F0F9FF', border: '1px solid #7DD3FC', padding: 6, marginBottom: 10 }}>
                  <div style={{ fontSize: 10.5, fontWeight: 'bold', color: '#0369A1', marginBottom: 4 }}>
                    {isEnglishOnly ? 'Select UPI QR / Account:' : 'UPI கணக்கு:'}
                  </div>
                  <div style={{ display: 'flex', gap: 5 }}>
                    {upiAccounts.map(acc => (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => setSaveUpiSlot(acc.id)}
                        style={{
                          flex: '1 1 auto',
                          minHeight: 26,
                          padding: '4px 8px',
                          whiteSpace: 'nowrap',
                          fontSize: 11,
                          fontWeight: 'bold',
                          cursor: 'pointer',
                          border: saveUpiSlot === acc.id ? '2px solid #0369A1' : '1px solid #CBD5E1',
                          background: saveUpiSlot === acc.id ? '#0284C7' : '#FFFFFF',
                          color: saveUpiSlot === acc.id ? '#FFFFFF' : '#0F172A'
                        }}
                      >
                        {acc.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Split Inputs */}
              {savePayMode === 'SPLIT' ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginBottom: 10 }}>
                  <div>
                    <div style={{ color: '#000080', fontWeight: 'bold', fontSize: 11.5, textAlign: 'center' }}>Cash (₹)</div>
                    <input
                      type="number"
                      min="0"
                      className="win-input-classic"
                      style={{ width: '100%', fontSize: 14, fontWeight: 'bold', height: 24 }}
                      value={saveSplitCash}
                      autoFocus
                      onChange={e => setSaveSplitCash(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); handleFinalizeSubmit(); }
                        else if (e.key === 'Escape') { e.preventDefault(); setIsSaveConfirmOpen(false); }
                      }}
                    />
                  </div>
                  <div>
                    <div style={{ color: '#0369A1', fontWeight: 'bold', fontSize: 11.5, textAlign: 'center' }}>UPI (₹)</div>
                    <input
                      type="number"
                      min="0"
                      className="win-input-classic"
                      style={{ width: '100%', fontSize: 14, fontWeight: 'bold', height: 24 }}
                      value={saveSplitUpi}
                      onChange={e => setSaveSplitUpi(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); handleFinalizeSubmit(); }
                        else if (e.key === 'Escape') { e.preventDefault(); setIsSaveConfirmOpen(false); }
                      }}
                    />
                  </div>
                  <div>
                    <div style={{ color: '#000080', fontWeight: 'bold', fontSize: 11.5, textAlign: 'center' }}>Card (₹)</div>
                    <input
                      type="number"
                      min="0"
                      className="win-input-classic"
                      style={{ width: '100%', fontSize: 14, fontWeight: 'bold', height: 24 }}
                      value={saveSplitCard}
                      onChange={e => setSaveSplitCard(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); handleFinalizeSubmit(); }
                        else if (e.key === 'Escape') { e.preventDefault(); setIsSaveConfirmOpen(false); }
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, marginBottom: 10 }}>
                  <div>
                    <div style={{ color: '#000080', fontWeight: 'bold', fontSize: 13, textAlign: 'center', marginBottom: 2 }}>
                      {isEnglishOnly ? 'Tot Amt' : 'மொ.தொகை'}
                    </div>
                    <input
                      type="text"
                      className="win-input-classic"
                      style={{ width: '100%', fontSize: 16, fontWeight: 'bold', height: 26, border: 'none', borderTop: '1px solid #C0C0C0' }}
                      value={billRounded.toFixed(2)}
                      readOnly
                    />
                  </div>
                  <div>
                    <div style={{ color: '#000080', fontWeight: 'bold', fontSize: 13, textAlign: 'center', marginBottom: 2 }}>
                      {isEnglishOnly ? 'Paid Amt' : 'செலுத்தியது'}
                    </div>
                    <input
                      type="text"
                      className="win-input-classic"
                      style={{ width: '100%', fontSize: 16, fontWeight: 'bold', height: 26 }}
                      value={savePayMode === 'CASH' ? savePaidAmt : effectivePaid.toFixed(2)}
                      readOnly={savePayMode !== 'CASH'}
                      autoFocus={savePayMode === 'CASH'}
                      onChange={e => setSavePaidAmt(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); handleFinalizeSubmit(); }
                        else if (e.key === 'Escape') { e.preventDefault(); setIsSaveConfirmOpen(false); }
                      }}
                    />
                  </div>
                  <div>
                    <div style={{ color: dueCredit > 0 ? '#B91C1C' : '#000080', fontWeight: 'bold', fontSize: 13, textAlign: 'center', marginBottom: 2 }}>
                      {dueCredit > 0
                        ? (isEnglishOnly ? 'Bal Due' : 'நிலுவை')
                        : (isEnglishOnly ? 'Return Chg' : 'மீதி')}
                    </div>
                    <input
                      type="text"
                      className="win-input-classic"
                      style={{ width: '100%', fontSize: 16, fontWeight: 'bold', height: 26, color: dueCredit > 0 ? '#B91C1C' : '#15803D', border: 'none', borderTop: '1px solid #C0C0C0' }}
                      value={(dueCredit > 0 ? dueCredit : returnChg).toFixed(2)}
                      readOnly
                    />
                  </div>
                </div>
              )}

              {savePayMode === 'SPLIT' && (
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, fontWeight: 'bold', marginBottom: 8, padding: '4px 6px', background: '#F8FAFC', border: '1px solid #CBD5E1' }}>
                  <span>Bill Total: ₹{billRounded.toFixed(2)}</span>
                  <span style={{ color: dueCredit > 0 ? '#B91C1C' : '#15803D' }}>
                    {dueCredit > 0 ? `Credit Due: ₹${dueCredit.toFixed(2)}` : `Paid: ₹${splitSum.toFixed(2)} (Chg: ₹${returnChg.toFixed(2)})`}
                  </span>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, fontWeight: 'bold', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  <input type="checkbox" checked={savePrintReceipt} onChange={e => setSavePrintReceipt(e.target.checked)} />
                  {isEnglishOnly ? 'Print Receipt after saving' : 'சேமித்த பின் ரசீது அச்சிடு'}
                </label>

                <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
                  <button
                    className="win-btn-classic"
                    style={{
                      padding: '5px 12px',
                      height: 'auto',
                      minHeight: 28,
                      whiteSpace: 'nowrap',
                      fontWeight: 'bold',
                      background: '#DCFCE7',
                      color: '#14532D',
                      border: '1px solid #16A34A'
                    }}
                    onClick={handleFinalizeSubmit}
                  >
                    {editingBillId
                      ? (isEnglishOnly ? 'Save Edited Bill (Enter)' : 'திருத்திய பில்லைச் சேமி')
                      : (isEnglishOnly ? 'Finalize & Save Bill (Enter)' : 'பில்லைச் சேமிக்கவும்')}
                  </button>
                  <button
                    className="win-btn-classic"
                    style={{
                      padding: '5px 12px',
                      height: 'auto',
                      minHeight: 28,
                      whiteSpace: 'nowrap',
                      fontWeight: 'bold'
                    }}
                    onClick={() => {
                      setIsSaveConfirmOpen(false);
                      barcodeRef.current?.focus();
                    }}
                  >
                    {isEnglishOnly ? '+ Add More Items (Esc)' : '+ பொருட்கள் சேர்'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Image 3: Hold Data Modal */}
      {isHoldConfirmOpen && (
        <div className="win-modal-overlay" style={{ background: 'transparent' }}>
          <div
            ref={holdModalRef}
            role="dialog"
            aria-modal="true"
            aria-label={isEnglishOnly ? 'Hold Data' : 'நிறுத்தி வை'}
            tabIndex={-1}
            className="win-modal-window"
            style={{ width: 305, background: '#FFFFFF' }}
          >
            <div className="win-modal-titlebar">
              <span>{isEnglishOnly ? `Hold Data - ${cartItems.length}` : `நிறுத்தி வை - ${cartItems.length}`}</span>
              <button type="button" aria-label="Close" className="win-control-btn" onClick={() => setIsHoldConfirmOpen(false)}>✕</button>
            </div>
            <div style={{ padding: '18px 14px 12px 14px', fontSize: 12, background: '#FFFFFF' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
                <div style={{
                  width: 30, height: 30, borderRadius: '50%', background: 'linear-gradient(180deg, #5B9BD5 0%, #1E5B99 100%)',
                  color: '#FFF', fontWeight: 'bold', fontSize: 20, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  border: '1px solid #164473', flexShrink: 0
                }}>?</div>
                <span style={{ fontSize: 12 }}>
                  {isEnglishOnly ? 'Do you want Hold this Information' : 'இந்த தகவலை நிறுத்தி வைக்க வேண்டுமா?'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 10 }}>
                <button
                  ref={holdYesBtnRef}
                  type="button"
                  className="win-btn-classic"
                  style={{ width: 78, height: 23, fontWeight: 'bold' }}
                  onClick={confirmHoldData}
                >
                  {isEnglishOnly ? 'Yes' : 'சரி'}
                </button>
                <button
                  type="button"
                  className="win-btn-classic"
                  style={{ width: 78, height: 23 }}
                  onClick={() => setIsHoldConfirmOpen(false)}
                >
                  {isEnglishOnly ? 'No' : 'வேண்டாம்'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Slide 36: Split Payment Modal */}
      <PaymentModal
        isOpen={isPaymentModalOpen}
        onClose={() => setIsPaymentModalOpen(false)}
        netAmount={netSettlement.netAmount}
        rawNetAmount={totalNetAmt}
        initialPayment={editingOriginalInv?.payment || null}
        upiAccounts={upiAccounts}
        isEnglish={isEnglishOnly}
        onConfirmPayment={p => {
          setIsPaymentModalOpen(false);
          setChangeReturnedAmt(p.changeAmount.toFixed(2));
          finalizeAndSaveInvoice(p, true);
        }}
      />

      {/* Slide 41: Thermal Receipt Slip */}
      <ThermalReceiptModal
        isOpen={isReceiptModalOpen}
        onClose={() => setIsReceiptModalOpen(false)}
        invoice={latestInvoice}
        isEnglish={isEnglishOnly}
      />
    </div>
  );
};
