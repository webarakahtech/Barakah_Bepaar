import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyActiveOfferWithSubMasters,
  checkCumulativeCartMasterStock,
  computePosUnitChangeQuote,
  filterAndRankPosProducts,
  findDirectPosProductMatch,
  findScaleBarcodeProductMatch,
  resolvePosRateAndFloorForTier,
  validateEntireCartStrictStock
} from '../posBillingHelpers';
import { formatPackAndPiecesBreakdown } from '../masterHelpers';
import {
  AdminProduct,
  AdminStoreData,
  RetailSchemeRule,
  getSharedInvoicesForPos,
  getSharedProductsForPos,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  recordPosSalesReturnToStore,
  recordPosStockAdjustToStore,
  saveAdminStore
} from '../shopStore';
import type { CartItem, Invoice, Product } from '../../types';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear()
  };
}

function makeSoapAdminProduct(overrides: Partial<AdminProduct> = {}): AdminProduct {
  return {
    id: 'p-soap',
    code: '612',
    name: 'SOAP',
    tamilName: 'சோப்பு',
    category: 'Personal Care',
    unit: 'Nos',
    boxSize: 24,
    purchasePrice: 18,
    mrp: 30,
    rate: 25,
    wholesaleRate: 21,
    branchRate: 23,
    extraRates: [],
    centralStock: 100,
    shopStocks: { 'shop-1': 48, 'shop-2': 30 },
    currentStock: 78,
    lowStockThreshold: 10,
    lastSoldDaysAgo: 0,
    taxSlabId: 'TAX-5',
    hsnCode: '3401',
    barcode: '8901000000612',
    variants: [
      {
        id: 'sm-box',
        code: '612-S1',
        label: 'SOAP BOX',
        tamilLabel: 'பெட்டி',
        barcode: '8901000061201',
        unit: 'Box',
        factorToBase: 24,
        stockMode: 'master',
        mrp: 720,
        rate: 560,
        branchRate: 540,
        wholesaleRate: 520,
        taxSlabId: 'TAX-5',
        archived: false
      },
      {
        id: 'sm-piece',
        code: '612-S2',
        label: 'SOAP PIECE',
        tamilLabel: 'துண்டு',
        barcode: '8901000061202',
        unit: 'Nos',
        factorToBase: 1,
        stockMode: 'master',
        mrp: 30,
        rate: 26,
        branchRate: 24,
        wholesaleRate: 22,
        taxSlabId: 'TAX-5',
        archived: false
      }
    ],
    shopRates: {
      'shop-1': {
        'sm-box': 580,
        'sm-piece': 28
      }
    },
    ...overrides
  };
}

function seedStore(products: AdminProduct[], extras: Partial<AdminStoreData> = {}): AdminStoreData {
  const base = hydrateAdminStoreDefaults(loadAdminStore());
  const next: AdminStoreData = {
    ...base,
    products,
    ...extras
  };
  saveAdminStore(next);
  return next;
}

describe('Classic POS Shop Billing Enhanced Suite', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    vi.stubGlobal(
      'CustomEvent',
      class MockCustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('1. Parent Master Suppression & Archive Fallback (getSharedProductsForPos)', () => {
    it('hides Parent Master whenever >=1 active Sub-Master exists and exposes only active Sub-Masters', () => {
      seedStore([makeSoapAdminProduct()]);

      const posProducts = getSharedProductsForPos('shop-1');
      const parentEntry = posProducts.find(p => p.id === 'p-soap' && !p.variantId);
      const boxEntry = posProducts.find(p => p.id === 'p-soap__sm-box');
      const pieceEntry = posProducts.find(p => p.id === 'p-soap__sm-piece');

      expect(parentEntry).toBeUndefined();
      expect(boxEntry).toBeDefined();
      expect(pieceEntry).toBeDefined();
      expect(boxEntry?.name).toBe('SOAP BOX');
      expect(boxEntry?.masterStock).toBe(48);
      expect(boxEntry?.currentStock).toBe(2); // 48 / 24
      expect(pieceEntry?.name).toBe('SOAP PIECE');
      expect(pieceEntry?.currentStock).toBe(48);
    });

    it('keeps Parent Master hidden when ALL configured Sub-Masters are archived (discontinued product)', () => {
      const soap = makeSoapAdminProduct({
        variants: makeSoapAdminProduct().variants!.map(v => ({ ...v, archived: true }))
      });
      seedStore([soap]);

      const posProducts = getSharedProductsForPos('shop-1');
      const parentEntry = posProducts.find(p => p.id === 'p-soap');
      const subEntries = posProducts.filter(p => p.baseProductId === 'p-soap' && p.variantId);

      expect(subEntries).toHaveLength(0);
      expect(parentEntry).toBeUndefined();
    });
  });

  describe('2. Ranked Case-Insensitive Search, Barcode Lookup & Scale Fallback', () => {
    const buildCatalog = (): Product[] => [
      {
        id: 'p-prefix',
        code: '1010',
        name: 'SUGAR 1KG',
        tamilName: 'சர்க்கரை',
        mrp: 52,
        rate: 48,
        unit: 'Kg',
        isDecimal: true,
        isWeighingMachine: true,
        taxSlabId: 'TAX-0',
        barcode: '8901000010100',
        currentStock: 20
      },
      {
        id: 'p-exact',
        code: '101',
        name: 'TURMERIC POWDER',
        tamilName: 'மஞ்சள் தூள்',
        mrp: 60,
        rate: 55,
        unit: 'Pack',
        isDecimal: false,
        isWeighingMachine: false,
        taxSlabId: 'TAX-5',
        barcode: 'SUB-BC-101',
        extraBarcodes: [{ barcode: 'ALT-TURM-99', prate: '40', mrp: '60', rate: '55' }],
        currentStock: 15
      },
      {
        id: 'p-tamil',
        code: '205',
        name: 'GINGELLY OIL',
        tamilName: 'நல்லெண்ணெய்',
        mrp: 350,
        rate: 320,
        unit: 'L',
        isDecimal: true,
        isWeighingMachine: false,
        taxSlabId: 'TAX-5',
        barcode: '8901000000205',
        currentStock: 12
      }
    ];

    it('ranks exact code "101" ahead of prefix "1010" and matches barcode, Tamil name, and extraBarcodes case-insensitively', () => {
      const catalog = buildCatalog();

      const byCode = filterAndRankPosProducts(catalog, '101');
      expect(byCode.map(p => p.code)).toEqual(['101', '1010']);

      const bySubBarcode = filterAndRankPosProducts(catalog, 'sub-bc-101');
      expect(bySubBarcode[0]?.id).toBe('p-exact');

      const byExtraBarcode = filterAndRankPosProducts(catalog, 'alt-turm-99');
      expect(byExtraBarcode[0]?.id).toBe('p-exact');

      const byTamil = filterAndRankPosProducts(catalog, 'நல்லெண்ணெய்');
      expect(byTamil[0]?.id).toBe('p-tamil');
    });

    it('findDirectPosProductMatch resolves case-insensitive code/barcode without stale entryName hijack', () => {
      const catalog = buildCatalog();

      const byLowerBarcode = findDirectPosProductMatch(catalog, 'sub-bc-101', 'GINGELLY OIL');
      expect(byLowerBarcode?.id).toBe('p-exact');

      const byExtraUpper = findDirectPosProductMatch(catalog, 'ALT-TURM-99', 'SUGAR 1KG');
      expect(byExtraUpper?.id).toBe('p-exact');

      const byCodeUpper = findDirectPosProductMatch(catalog, ' 205 ', 'TURMERIC POWDER');
      expect(byCodeUpper?.id).toBe('p-tamil');

      const fallbackByNameOnly = findDirectPosProductMatch(catalog, '', 'gingelly oil');
      expect(fallbackByNameOnly?.id).toBe('p-tamil');
    });

    it('findScaleBarcodeProductMatch resolves 20... weighing scale barcode to Kg or g Sub-Master even when Parent Master is hidden', () => {
      const riceParent: AdminProduct = {
        id: 'p-rice',
        code: '461',
        name: 'PONNI RICE',
        tamilName: 'பொன்னி அரிசி',
        category: 'Grains',
        unit: 'Kg',
        boxSize: 25,
        purchasePrice: 52,
        mrp: 70,
        rate: 62,
        wholesaleRate: 58,
        branchRate: 60,
        extraRates: [],
        centralStock: 200,
        shopStocks: { 'shop-1': 80 },
        currentStock: 80,
        lowStockThreshold: 10,
        lastSoldDaysAgo: 0,
        taxSlabId: 'TAX-0',
        barcode: '8901000000461',
        isDecimal: true,
        isWeighingMachine: true,
        variants: [
          {
            id: 'sm-rice-500g',
            code: '461-S1',
            label: '500g Rice',
            unit: 'g',
            factorToBase: 0.5,
            mrp: 36,
            rate: 32,
            barcode: '8901000046101',
            archived: false
          },
          {
            id: 'sm-rice-1kg',
            code: '461-S2',
            label: '1 Kg Rice',
            unit: 'Kg',
            factorToBase: 1,
            mrp: 70,
            rate: 62,
            barcode: '8901000046102',
            archived: false
          }
        ]
      };
      seedStore([riceParent]);
      const posProducts = getSharedProductsForPos('shop-1');

      // Parent '461' is suppressed from posProducts, yet scale barcode 20 + 00461 + 00750 + 5 resolves 0.75 Kg
      expect(posProducts.find(p => p.id === 'p-rice')).toBeUndefined();
      const kgMatch = findScaleBarcodeProductMatch('2000461007505', posProducts, [riceParent]);
      expect(kgMatch).not.toBeNull();
      expect(kgMatch?.prod.id).toBe('p-rice__sm-rice-1kg');
      expect(kgMatch?.qty).toBe(0.75);

      // If only a 'g' Sub-Master is active, weight converts cleanly into grams (750 g)
      const gramOnlyParent: AdminProduct = {
        ...riceParent,
        variants: [
          {
            id: 'sm-rice-g',
            code: '461-S3',
            label: 'Loose Grams',
            unit: 'g',
            factorToBase: 0.001,
            mrp: 0.08,
            rate: 0.07,
            barcode: '8901000046103',
            archived: false
          }
        ]
      };
      seedStore([gramOnlyParent]);
      const gramPosProducts = getSharedProductsForPos('shop-1');
      const gramMatch = findScaleBarcodeProductMatch('2000461007505', gramPosProducts, [gramOnlyParent]);
      expect(gramMatch).not.toBeNull();
      expect(gramMatch?.prod.id).toBe('p-rice__sm-rice-g');
      expect(gramMatch?.qty).toBe(750);
    });
  });

  describe('3. Multi-Rate Tiers, Shop Overrides & On-The-Fly Unit Switching', () => {
    it('resolvePosRateAndFloorForTier enforces Retail HQ floor on 1 RRate, Branch on 2 SRate, and Wholesale on 3 WRate', () => {
      seedStore([makeSoapAdminProduct()]);
      const posProducts = getSharedProductsForPos('shop-1');
      const soapBox = posProducts.find(p => p.id === 'p-soap__sm-box')!;

      // Sub-Master HQ Retail = 560, Shop1 Override = 580, Branch = 540, Wholesale = 520
      const r1 = resolvePosRateAndFloorForTier(soapBox, '1 RRate');
      expect(r1.rate).toBe(580);
      expect(r1.floor).toBe(560); // Cannot undercut HQ Retail down to 520 without F5 override

      const r2 = resolvePosRateAndFloorForTier(soapBox, '2 SRate');
      expect(r2.rate).toBe(540);
      expect(r2.floor).toBe(540);

      const r3 = resolvePosRateAndFloorForTier(soapBox, '3 WRate');
      expect(r3.rate).toBe(520);
      expect(r3.floor).toBe(520);
    });

    it('computePosUnitChangeQuote preserves shopRates on __variant__ and compatible unit switches, and avoids 250g->Kg & Box->Nos floor bugs', () => {
      const soap = makeSoapAdminProduct();
      const manjal: AdminProduct = {
        id: 'p-manjal',
        code: '701',
        name: 'MANJAL',
        tamilName: 'மஞ்சள்',
        category: 'Spices',
        unit: 'Kg',
        boxSize: 25,
        purchasePrice: 140,
        mrp: 198,
        rate: 180,
        wholesaleRate: 165,
        branchRate: 172,
        extraRates: [],
        centralStock: 50,
        shopStocks: { 'shop-1': 20 },
        currentStock: 20,
        lowStockThreshold: 5,
        lastSoldDaysAgo: 0,
        taxSlabId: 'TAX-5',
        barcode: '8901000000701',
        variants: [
          {
            id: 'sm-250g',
            code: '701-S1',
            label: '250g Manjal',
            unit: 'g',
            factorToBase: 0.25,
            mrp: 52,
            rate: 48, // 48 * 4 = 192, which used to falsely block 1 Kg @ 180
            wholesaleRate: 44,
            branchRate: 46,
            taxSlabId: 'TAX-5',
            archived: false
          }
        ]
      };
      seedStore([soap, manjal]);
      const posProducts = getSharedProductsForPos('shop-1');
      const soapBox = posProducts.find(p => p.id === 'p-soap__sm-box')!;
      const manjal250 = posProducts.find(p => p.id === 'p-manjal__sm-250g')!;
      const getTax = (slabId?: string) => (slabId === 'TAX-5' ? 5 : 0);

      // Switching Soap Box -> Nos picks up resolved Shop1 override (28) and Nos Retail HQ floor (26)
      const boxToNos = computePosUnitChangeQuote({
        selectedProduct: soapBox,
        newUnit: 'Nos',
        rateType: '1 RRate',
        adminProducts: [soap, manjal],
        shopId: 'shop-1',
        getTaxPercentFromSlab: getTax
      });
      expect(boxToNos.rate).toBe(28);
      expect(boxToNos.floor).toBe(26);
      expect(boxToNos.factor).toBe(1);

      // Switching back to __variant__ restores Box Shop1 override (580) & Retail HQ floor (560)
      const backToVariant = computePosUnitChangeQuote({
        selectedProduct: soapBox,
        newUnit: '__variant__',
        rateType: '1 RRate',
        adminProducts: [soap, manjal],
        shopId: 'shop-1',
        getTaxPercentFromSlab: getTax
      });
      expect(backToVariant.rate).toBe(580);
      expect(backToVariant.floor).toBe(560);
      expect(backToVariant.factor).toBe(24);

      // Switching 250g Manjal (48/pack -> 192/Kg equivalent) to Kg uses Parent Master rate 180 & floor 180 (not 192!)
      const manjalToKg = computePosUnitChangeQuote({
        selectedProduct: manjal250,
        newUnit: 'Kg',
        rateType: '1 RRate',
        adminProducts: [soap, manjal],
        shopId: 'shop-1',
        getTaxPercentFromSlab: getTax
      });
      expect(manjalToKg.rate).toBe(180);
      expect(manjalToKg.floor).toBe(180);
      expect(manjalToKg.factor).toBe(1);

      // When only Box Sub-Master exists, switching Box -> Nos uses Parent Master unit floor accurately (25, no bypass)
      const boxOnlySoap: AdminProduct = {
        ...soap,
        variants: [soap.variants![0]]
      };
      seedStore([boxOnlySoap]);
      const boxOnlyPos = getSharedProductsForPos('shop-1')[0];
      const boxOnlyToNos = computePosUnitChangeQuote({
        selectedProduct: boxOnlyPos,
        newUnit: 'Nos',
        rateType: '1 RRate',
        adminProducts: [boxOnlySoap],
        shopId: 'shop-1',
        getTaxPercentFromSlab: getTax
      });
      expect(boxOnlyToNos.rate).toBe(25);
      expect(boxOnlyToNos.floor).toBe(25);
      expect(boxOnlyToNos.factor).toBe(1);
    });
  });

  describe('4. Active Admin Offers Across Sub-Masters (applyActiveOfferWithSubMasters)', () => {
    it('triggers parent BUY_X_GET_Y on Sub-Master, enforces MIN_QTY_DISCOUNT threshold, and honors validFrom/validTo dates on CATEGORY_PCT', () => {
      const soap = makeSoapAdminProduct();
      seedStore([soap]);
      const soapPiece = getSharedProductsForPos('shop-1').find(p => p.code === '612-S2')!;

      const buyXGetY: RetailSchemeRule = {
        id: 'sch-1',
        name: 'Buy 2 Get 1 Soap',
        type: 'BUY_X_GET_Y',
        productCode: '612', // configured on Parent Master code
        buyQty: 2,
        freeQty: 1,
        active: true
      };
      const bogoApplied = applyActiveOfferWithSubMasters({
        prod: soapPiece,
        qty: 3,
        rate: 28,
        schemes: [buyXGetY],
        adminProducts: [soap],
        todayIso: '2026-12-17'
      });
      expect(bogoApplied.lineVal).toBe(56); // 3 - 1 free = 2 * 28
      expect(bogoApplied.promoNote).toBe('Buy 2 Get 1 Soap (-1 free)');

      const minQtyScheme: RetailSchemeRule = {
        id: 'sch-2',
        name: 'Bulk 5+ 10% Off',
        type: 'MIN_QTY_DISCOUNT',
        productCode: '612-S2',
        buyQty: 5,
        discountPct: 10,
        active: true
      };
      const aboveMin = applyActiveOfferWithSubMasters({
        prod: soapPiece,
        qty: 5,
        rate: 28,
        schemes: [minQtyScheme],
        adminProducts: [soap],
        todayIso: '2026-12-17'
      });
      expect(aboveMin.lineVal).toBe(126); // 140 * 0.9
      expect(aboveMin.promoNote).toBe('Bulk 5+ 10% Off (-10%)');

      const belowMin = applyActiveOfferWithSubMasters({
        prod: soapPiece,
        qty: 4,
        rate: 28,
        schemes: [minQtyScheme],
        adminProducts: [soap],
        todayIso: '2026-12-17'
      });
      expect(belowMin.lineVal).toBe(112);
      expect(belowMin.promoNote).toBeUndefined();

      const expiredCatScheme: RetailSchemeRule = {
        id: 'sch-3',
        name: 'Old Hygiene Sale',
        type: 'CATEGORY_PCT',
        category: 'Personal Care',
        discountPct: 15,
        validFrom: '2026-12-01',
        validTo: '2026-12-10',
        active: true
      };
      const futureCatScheme: RetailSchemeRule = {
        id: 'sch-4',
        name: 'New Year Sale',
        type: 'CATEGORY_PCT',
        category: 'Personal Care',
        discountPct: 20,
        validFrom: '2026-12-25',
        validTo: '2026-12-31',
        active: true
      };
      const activeCatScheme: RetailSchemeRule = {
        id: 'sch-5',
        name: 'Active Care Promo',
        type: 'CATEGORY_PCT',
        category: 'Personal Care',
        discountPct: 5,
        validFrom: '2026-12-15',
        validTo: '2026-12-20',
        active: true
      };

      const dateCheck = applyActiveOfferWithSubMasters({
        prod: soapPiece,
        qty: 2,
        rate: 28,
        schemes: [expiredCatScheme, futureCatScheme, activeCatScheme],
        adminProducts: [soap],
        todayIso: '2026-12-17'
      });
      expect(dateCheck.lineVal).toBe(53.2); // 56 * 0.95
      expect(dateCheck.promoNote).toBe('Active Care Promo (-5%)');
    });
  });

  describe('5. Cumulative Shared-Master Pool Stock Validation (checkCumulativeCartMasterStock)', () => {
    it('tracks cumulative Box + Piece consumption against 48-unit pool, handles row edits, bill edits, and unstocked 0-stock items', () => {
      seedStore([makeSoapAdminProduct()]);
      const posProducts = getSharedProductsForPos('shop-1');
      const soapBox = posProducts.find(p => p.id === 'p-soap__sm-box')!;
      const soapPiece = posProducts.find(p => p.id === 'p-soap__sm-piece')!;

      const cartWithOneBox: CartItem[] = [
        {
          serialNo: 1,
          product: soapBox,
          quantity: 1,
          unit: 'Box',
          factorToBase: 24,
          baseQtyDeducted: 24,
          rate: 580,
          lineValue: 580,
          mrp: 720,
          taxPercent: 5,
          taxAmount: 27.62,
          cessAmount: 0,
          additionalCess: 0
        }
      ];

      // 1 Box (24) + 3 Pieces (3) = 27 <= 48 -> passes
      const addThreePieces = checkCumulativeCartMasterStock({
        products: posProducts,
        cartItems: cartWithOneBox,
        candidateProd: soapPiece,
        nextLineBaseQty: 3
      });
      expect(addThreePieces).toMatchObject({
        ok: true,
        availableMasterStock: 48,
        requestedBaseQty: 27,
        masterUnit: 'Nos'
      });

      const cartBoxAndPieces: CartItem[] = [
        ...cartWithOneBox,
        {
          serialNo: 2,
          product: soapPiece,
          quantity: 3,
          unit: 'Nos',
          factorToBase: 1,
          baseQtyDeducted: 3,
          rate: 28,
          lineValue: 84,
          mrp: 30,
          taxPercent: 5,
          taxAmount: 4,
          cessAmount: 0,
          additionalCess: 0
        }
      ];

      // Adding a second Box (+24 -> 27 + 24 = 51 > 48) is blocked
      const addSecondBox = checkCumulativeCartMasterStock({
        products: posProducts,
        cartItems: cartBoxAndPieces,
        candidateProd: soapBox,
        nextLineBaseQty: 24
      });
      expect(addSecondBox.ok).toBe(false);
      expect(addSecondBox.requestedBaseQty).toBe(51);
      expect(addSecondBox.availableMasterStock).toBe(48);

      // Editing Piece qty row (replaceRowIdx: 1) from 3 -> 25 => 24 + 25 = 49 > 48 is blocked
      const editPieceTo25 = checkCumulativeCartMasterStock({
        products: posProducts,
        cartItems: cartBoxAndPieces,
        candidateProd: soapPiece,
        nextLineBaseQty: 25,
        replaceRowIdx: 1
      });
      expect(editPieceTo25.ok).toBe(false);
      expect(editPieceTo25.requestedBaseQty).toBe(49);
      expect(editPieceTo25.availableMasterStock).toBe(48);

      // Editing an existing saved bill where 1 Box (24) was already deducted (leaving shopPool = 24)
      // Restores the 24 back into available pool (24 + 24 = 48), so upgrading 1 Box -> 2 Boxes (48) succeeds
      const deductedSoap = makeSoapAdminProduct({
        shopStocks: { 'shop-1': 24, 'shop-2': 30 },
        currentStock: 54
      });
      seedStore([deductedSoap]);
      const deductedPosProducts = getSharedProductsForPos('shop-1');
      const deductedSoapBox = deductedPosProducts.find(p => p.id === 'p-soap__sm-box')!;
      const editingOriginalInv: Invoice = {
        id: 'bill-edit-1',
        invoiceNo: 'SH1-261217-SI18',
        date: '2026-12-17',
        time: '10:00 AM',
        customer: { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 },
        rateType: '1 RRate',
        items: cartWithOneBox,
        itemsCount: 1,
        grossAmount: 580,
        pointsRedeemed: 0,
        taxAmount: 27.62,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: 0,
        deliveryCharge: 0,
        roundOff: 0,
        netAmount: 580,
        payment: { mode: 'CASH', amount: 580, paidAmount: 580, changeAmount: 0 },
        isEstimate: false,
        createdAt: '2026-12-17T10:00:00Z'
      };
      const upgradeBoxOnEdit = checkCumulativeCartMasterStock({
        products: deductedPosProducts,
        cartItems: cartWithOneBox,
        candidateProd: deductedSoapBox,
        nextLineBaseQty: 48,
        editingOriginalInv,
        replaceRowIdx: 0
      });
      expect(upgradeBoxOnEdit.ok).toBe(true);
      expect(upgradeBoxOnEdit.availableMasterStock).toBe(48);
      expect(upgradeBoxOnEdit.requestedBaseQty).toBe(48);

      // Strict block when Shop has 0 stock (both when HQ has stock -> NOT_ALLOCATED, and when both are 0 -> OUT_OF_STOCK)
      const hqStockedAdmin = makeSoapAdminProduct({
        id: 'p-unalloc',
        code: '699',
        name: 'ARASAN UNALLOCATED',
        centralStock: 600,
        shopStocks: { 'shop-1': 0 }
      });
      const zeroShopProd: Product = {
        ...soapPiece,
        id: 'p-unalloc__sm-pc',
        baseProductId: 'p-unalloc',
        currentStock: 0,
        masterStock: 0,
        masterUnit: 'Nos'
      };
      const notAllocCheck = checkCumulativeCartMasterStock({
        products: [zeroShopProd],
        cartItems: [],
        candidateProd: zeroShopProd,
        nextLineBaseQty: 1,
        adminProducts: [hqStockedAdmin]
      });
      expect(notAllocCheck.ok).toBe(false);
      expect(notAllocCheck.reason).toBe('NOT_ALLOCATED');
      expect(notAllocCheck.hqStock).toBe(600);

      const bothZeroCheck = checkCumulativeCartMasterStock({
        products: [zeroShopProd],
        cartItems: [],
        candidateProd: zeroShopProd,
        nextLineBaseQty: 1,
        adminProducts: [{ ...hqStockedAdmin, centralStock: 0 }]
      });
      expect(bothZeroCheck.ok).toBe(false);
      expect(bothZeroCheck.reason).toBe('OUT_OF_STOCK');

      // ARASAN exact Box (60) + Piece (1) scenario: 600 - 60 - 1 = 539 Nos (8 Box + 59 Nos)
      const arasanAdmin = makeSoapAdminProduct({
        id: 'p-arasan',
        code: '612',
        name: 'ARASAN',
        unit: 'Nos',
        boxSize: 60,
        centralStock: 0,
        shopStocks: { 'shop-1': 600 },
        currentStock: 600,
        variants: [
          { id: 'sm-a-box', code: '612-S1', label: 'ARASAN Box', unit: 'Box', factorToBase: 60, mrp: 1650, rate: 1670, archived: false },
          { id: 'sm-a-pcs', code: '612-S2', label: 'ARASAN PCS', unit: 'Nos', factorToBase: 1, mrp: 30, rate: 31, archived: false }
        ]
      });
      seedStore([arasanAdmin]);
      const arasanPos = getSharedProductsForPos('shop-1');
      const aBox = arasanPos.find(p => p.variantId === 'sm-a-box')!;
      const aPcs = arasanPos.find(p => p.variantId === 'sm-a-pcs')!;
      const cartArasan: CartItem[] = [
        { ...cartWithOneBox[0], product: aBox, quantity: 1, unit: 'Box', factorToBase: 60, baseQtyDeducted: 60, rate: 1670, lineValue: 1670, mrp: 1650 },
        { ...cartWithOneBox[0], serialNo: 2, product: aPcs, quantity: 1, unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, rate: 31, lineValue: 31, mrp: 30 }
      ];
      expect(validateEntireCartStrictStock({ products: arasanPos, cartItems: cartArasan, adminProducts: [arasanAdmin] })).toBeNull();
      recordPosInvoiceToAdminStore(
        {
          id: 'inv-arasan-1',
          invoiceNo: 'SI26',
          date: '2026-12-19',
          time: '10:55 AM',
          customer: { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 },
          rateType: '1 RRate',
          items: cartArasan,
          itemsCount: 2,
          grossAmount: 1701,
          pointsRedeemed: 0,
          taxAmount: 0,
          cessAmount: 0,
          additionalCess: 0,
          discountAmount: 0,
          deliveryCharge: 0,
          roundOff: 0,
          netAmount: 1701,
          payment: { mode: 'CASH', amount: 1701, paidAmount: 1701, changeAmount: 0 },
          isEstimate: false,
          createdAt: '2026-12-19T10:55:00Z'
        },
        'SHOP1',
        'shop-1'
      );
      const updatedArasan = loadAdminStore().products.find(p => p.id === 'p-arasan')!;
      expect(updatedArasan.shopStocks['shop-1']).toBe(539);
      const arasanFmt = formatPackAndPiecesBreakdown(updatedArasan.shopStocks['shop-1'], 'Nos', 60);
      expect(arasanFmt.boxes).toBe(8);
      expect(arasanFmt.loosePieces).toBe(59);
      expect(arasanFmt.breakdown).toBe('8 Box + 59 Nos');
    });
  });

  describe('6. End-to-End POS Billing, Bill Edit Reversal, Sales Return UOM Restock & Stock Adjust', () => {
    it('executes multi-submaster checkout + Bill Edit reversal strictly on shop-1 and preserves mrp & promoNote in getSharedInvoicesForPos', () => {
      seedStore([makeSoapAdminProduct()]);
      const posProducts = getSharedProductsForPos('shop-1');
      const soapBox = posProducts.find(p => p.id === 'p-soap__sm-box')!;
      const soapPiece = posProducts.find(p => p.id === 'p-soap__sm-piece')!;

      const initialInv: Invoice = {
        id: 'inv-e2e-1',
        invoiceNo: 'SI18',
        date: '2026-12-17',
        time: '11:00 AM',
        customer: { code: 'F1', name: 'CASH', phone1: '', balance: 0, points: 0 },
        rateType: '1 RRate',
        items: [
          {
            serialNo: 1,
            product: soapBox,
            quantity: 1,
            unit: 'Box',
            factorToBase: 24,
            baseQtyDeducted: 24,
            rate: 580,
            hqBaseRate: 560,
            lineValue: 580,
            mrp: 720,
            taxPercent: 5,
            taxAmount: 27.62,
            cessAmount: 0,
            additionalCess: 0
          },
          {
            serialNo: 2,
            product: soapPiece,
            quantity: 3,
            unit: 'Nos',
            factorToBase: 1,
            baseQtyDeducted: 3,
            rate: 28,
            hqBaseRate: 26,
            lineValue: 56,
            mrp: 30,
            taxPercent: 5,
            taxAmount: 2.67,
            cessAmount: 0,
            additionalCess: 0,
            promoNote: 'Buy 2 Get 1 Soap (-1 free)'
          }
        ],
        itemsCount: 2,
        grossAmount: 636,
        pointsRedeemed: 0,
        taxAmount: 30.29,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: 0,
        deliveryCharge: 0,
        roundOff: 0,
        netAmount: 636,
        payment: { mode: 'CASH', amount: 636, paidAmount: 636, changeAmount: 0 },
        isEstimate: false,
        createdAt: '2026-12-17T11:00:00Z'
      };

      const savedBill = recordPosInvoiceToAdminStore(initialInv, 'SHOP1', 'shop-1');
      let afterCheckout = loadAdminStore().products.find(p => p.id === 'p-soap')!;
      // 48 - (24 + 3) = 21 in shop-1; shop-2 (30) and centralStock (100) untouched
      expect(afterCheckout.shopStocks['shop-1']).toBe(21);
      expect(afterCheckout.shopStocks['shop-2']).toBe(30);
      expect(afterCheckout.centralStock).toBe(100);
      expect(afterCheckout.currentStock).toBe(51);

      // Edit saved bill: swap to 1 Box (24) + 6 Pieces (6) => total 30 deducted from original 48 => 18 left
      const editedInv: Invoice = {
        ...initialInv,
        id: savedBill.id,
        invoiceNo: savedBill.billNo,
        items: [
          initialInv.items[0],
          {
            ...initialInv.items[1],
            quantity: 6,
            baseQtyDeducted: 6,
            lineValue: 112,
            promoNote: 'Buy 2 Get 1 Soap (-2 free)'
          }
        ],
        grossAmount: 692,
        netAmount: 692,
        payment: { mode: 'CASH', amount: 692, paidAmount: 692, changeAmount: 0 }
      };
      recordPosInvoiceToAdminStore(editedInv, 'SHOP1', 'shop-1', savedBill.id);

      afterCheckout = loadAdminStore().products.find(p => p.id === 'p-soap')!;
      expect(afterCheckout.shopStocks['shop-1']).toBe(18);
      expect(afterCheckout.shopStocks['shop-2']).toBe(30);
      expect(afterCheckout.centralStock).toBe(100);
      expect(afterCheckout.currentStock).toBe(48);

      const sharedInvoices = getSharedInvoicesForPos('shop-1');
      const reloaded = sharedInvoices.find(i => i.id === savedBill.id)!;
      expect(reloaded.isEdited).toBe(true);
      expect(reloaded.editCount).toBe(1);
      expect(reloaded.items[0].mrp).toBe(720);
      expect(reloaded.items[1].mrp).toBe(30);
      expect(reloaded.items[1].promoNote).toBe('Buy 2 Get 1 Soap (-2 free)');
    });

    it('recordPosSalesReturnToStore restocks Sub-Master with explicit Way-B factorToBase and reduces non-F1 customer Udhaar balance', () => {
      const store = loadAdminStore();
      const base = hydrateAdminStoreDefaults(store);
      saveAdminStore({
        ...base,
        products: [makeSoapAdminProduct({ shopStocks: { 'shop-1': 20, 'shop-2': 30 }, currentStock: 50 })],
        customers: [
          {
            code: 'C200',
            name: 'RAHIM TRADERS',
            phone1: '9876543210',
            balance: 1500,
            points: 10,
            customerType: 'Retail',
            totalOrders: 2,
            totalSpent: 3000
          }
        ]
      });

      // Return 1 Box via Sub-Master code '612-S1' with explicit Way-B factorToBase = 24
      recordPosSalesReturnToStore({
        returnNo: 'SR-2026-001',
        originalBillNo: 'SH1-261217-SI18',
        customerCode: 'C200',
        customerName: 'RAHIM TRADERS',
        amount: 580,
        reason: 'Damaged outer carton',
        shopId: 'shop-1',
        items: [{ code: '612-S1', name: 'SOAP BOX', qty: 1, factorToBase: 24 }]
      });

      const updated = loadAdminStore();
      const soap = updated.products.find(p => p.id === 'p-soap')!;
      const cust = updated.customers.find(c => c.code === 'C200')!;

      expect(soap.shopStocks['shop-1']).toBe(44); // 20 + 24
      expect(soap.shopStocks['shop-2']).toBe(30);
      expect(soap.currentStock).toBe(74);
      expect(cust.balance).toBe(920); // 1500 - 580
    });

    it('recordPosStockAdjustToStore resolves composite Sub-Master ID to baseProductId and recomputes sumShopStocks', () => {
      seedStore([makeSoapAdminProduct()]);

      recordPosStockAdjustToStore({
        productId: 'p-soap__sm-box',
        newStock: 72,
        newRate: 27,
        shopId: 'shop-1'
      });

      const updatedSoap = loadAdminStore().products.find(p => p.id === 'p-soap')!;
      expect(updatedSoap.shopStocks['shop-1']).toBe(72);
      expect(updatedSoap.shopStocks['shop-2']).toBe(30);
      expect(updatedSoap.currentStock).toBe(102); // 72 + 30
      expect(updatedSoap.rate).toBe(27);
    });
  });
});
