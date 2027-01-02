/**
 * CR-01 Stock Report Aggregation, Velocity Classification & Excel (.xlsx) Export.
 * Operates inside the existing Reporting module without double-counting bills + movements
 * and without summing incompatible units into misleading raw totals.
 */
import * as XLSX from 'xlsx';
import type {
  AdminBaseUnit,
  AdminProduct,
  AdminStoreData,
  StockBatchRecord,
  StockMovementRecord
} from './shopStore';
import { localTodayStr } from './shopStore';
import {
  addStock3,
  fromMilliUnits,
  roundStock3,
  subStock3,
  sumShopStocks,
  toMilliUnits
} from './uom';
import { matchesNormalizedProductQuery } from './masterHelpers';

export type StockVelocityFilter =
  | 'all'
  | 'Fast Moving'
  | 'Slow Moving'
  | 'Non Moving'
  | 'Low Stock'
  | 'Out of Stock';

export interface StockReportThresholds {
  fastMinSoldQty: number; // Sold >= this within date window => Fast Moving (weight/vol normalized to Kg/L)
}

export const DEFAULT_STOCK_REPORT_THRESHOLDS: StockReportThresholds = {
  fastMinSoldQty: 5
};

export interface StockReportFilters {
  locationId: 'all' | 'Central' | string;
  search: string;
  category: string;
  dateFrom: string;
  dateTo: string;
  lotNo: string;
  minCost?: number | null;
  maxCost?: number | null;
  minPrice?: number | null;
  maxPrice?: number | null;
  movementStatus: StockVelocityFilter;
  thresholds?: StockReportThresholds;
}

export type StockStatusBadge =
  | 'Out of Stock'
  | 'Low Stock'
  | 'Fast Moving'
  | 'Slow Moving'
  | 'Non Moving';

export interface ProductStockReportRow {
  product: AdminProduct;
  locationLabel: string;
  openingStock: number;
  inwardQty: number;
  transferInQty: number;
  transferOutQty: number;
  soldQty: number;
  returnRestoredQty: number;
  stockAsOfDateTo: number;
  currentStock: number;
  hqStock: number;
  shopStock: number;
  unitCost: number | null;
  sellingPrice: number;
  costValuation: number | null;
  sellingValuation: number;
  movementStatus: StockStatusBadge;
  lotsLabel: string;
}

export interface DateMovementReportRow {
  id: string;
  date: string;
  timestamp: string;
  productId: string;
  productCode: string;
  productName: string;
  category: string;
  unit: string;
  movementType: string;
  fromLocation: string;
  toLocation: string;
  qty: number;
  lotNo: string;
  referenceId: string;
  actor: string;
  note: string;
}

export interface LotBatchReportRow {
  id: string;
  batchNo: string;
  isUnattributed: boolean;
  productId: string;
  productCode: string;
  productName: string;
  category: string;
  locationId: string;
  locationLabel: string;
  binCode: string;
  qty: number;
  unit: string;
  unitCost: number | null;
  sellingPrice: number;
  costValuation: number | null;
  sellingValuation: number;
  sourceGrnNo: string;
  status: string;
  expiryDate?: string;
}

export interface StockReportSummary {
  totalSkus: number;
  stockByUnit: Array<{ unit: string; qty: number }>;
  totalCostValuation: number | null;
  totalSellingValuation: number;
  lowStockSkus: number;
  outOfStockSkus: number;
  fastMovingSkus: number;
  slowMovingSkus: number;
  nonMovingSkus: number;
  movementCount: number;
  lotRowCount: number;
  unattributedQtyByUnit: Array<{ unit: string; qty: number }>;
}

export interface StockReportResult {
  productRows: ProductStockReportRow[];
  movementRows: DateMovementReportRow[];
  lotRows: LotBatchReportRow[];
  summary: StockReportSummary;
}

function resolveBillItemBaseMasterId(item: { baseProductId?: string; productId?: string }): string {
  const b = (item.baseProductId || '').trim();
  if (b) return b;
  const p = (item.productId || '').trim();
  if (p.includes('__')) return p.split('__')[0];
  return p;
}

function resolveBillItemNormalizedBaseQty(item: {
  qty?: number;
  baseQtyDeducted?: number;
  baseQty?: number;
  milliUnits?: number;
  factorToBase?: number;
}): number {
  if (typeof item.baseQtyDeducted === 'number' && Number.isFinite(item.baseQtyDeducted)) {
    return Math.max(0, item.baseQtyDeducted);
  }
  if (typeof item.baseQty === 'number' && Number.isFinite(item.baseQty)) {
    return Math.max(0, item.baseQty);
  }
  if (typeof item.milliUnits === 'number' && Number.isFinite(item.milliUnits)) {
    return Math.max(0, item.milliUnits / 1000);
  }
  return Math.max(0, (Number(item.qty) || 0) * (Number(item.factorToBase) || 1));
}

function normalizeLocationToken(raw: string): string {
  const v = (raw || '').trim();
  if (!v || /^hq$/i.test(v) || /^hq warehouse$/i.test(v) || /^central$/i.test(v) || /^central warehouse$/i.test(v)) {
    return 'Central';
  }
  return v;
}

function formatLocationDisplay(loc: string, shopsMap: Map<string, string>): string {
  const norm = normalizeLocationToken(loc);
  if (norm === 'Central') return 'HQ Warehouse';
  if (norm === 'all') return 'All Locations (HQ + Shops)';
  if (loc.startsWith('SUPPLIER:')) return `Supplier (${loc.slice(9)})`;
  if (loc === 'CUSTOMER_BILL') return 'Customer Sale';
  if (loc === 'OPENING_BALANCE') return 'Opening Balance';
  return shopsMap.get(norm) || loc;
}

function matchesLocation(locRaw: string, filterLocation: string): boolean {
  if (filterLocation === 'all') return true;
  return normalizeLocationToken(locRaw) === normalizeLocationToken(filterLocation);
}

/**
 * Classifies movement effect at a specific scope ('all' = HQ+Shops combined, 'Central' = HQ only, or shopId).
 * Returns signed stock delta in base units (+inward / -outward) PLUS category bucket.
 */
function classifyMovementAtScope(
  mv: StockMovementRecord,
  scopeLoc: string
): {
  signedDelta: number;
  inward: number;
  transferIn: number;
  transferOut: number;
  sold: number;
  returnRestored: number;
} {
  const q = roundStock3(Number(mv.qty) || 0);
  const type = (mv.movementType || '').toUpperCase();
  const fromNorm = normalizeLocationToken(mv.fromLocation);
  const toNorm = normalizeLocationToken(mv.toLocation);
  let inward = 0;
  let transferIn = 0;
  let transferOut = 0;
  let sold = 0;
  let returnRestored = 0;
  let signedDelta = 0;

  if (scopeLoc === 'all') {
    if (type === 'PURCHASE_INWARD' || type === 'OPENING_STOCK' || type === 'PURCHASE_GRN') {
      inward += q;
      signedDelta = addStock3(signedDelta, q);
    } else if (type === 'SALE') {
      sold += q;
      signedDelta -= q;
    } else if (type === 'SALES_RETURN' || type === 'BILL_EDIT_RESTORE') {
      returnRestored += q;
      signedDelta += q;
    } else if (type === 'PURCHASE_RETURN' || type === 'WASTAGE_WRITE_OFF') {
      transferOut += q;
      signedDelta -= q;
    } else if (type === 'HQ_CORRECTION' || type === 'STOCK_ADJUST' || type === 'ADJUSTMENT') {
      if (toNorm === 'Central' || fromNorm === 'MANUAL_COUNT' || fromNorm === 'ADJUST') {
        inward += q;
        signedDelta += q;
      } else {
        transferOut += q;
        signedDelta -= q;
      }
    } else if (
      type === 'ALLOCATE' ||
      type === 'SHOP_TO_SHOP' ||
      type === 'TRANSFER_DIRECT' ||
      type === 'TRANSFER_IN' ||
      type === 'TRANSFER_OUT' ||
      type === 'SHOP_TO_HQ_RETURN' ||
      type === 'IST_DISPATCH' ||
      type === 'IST_RECEIVE'
    ) {
      // Internal transfers conserve total company stock; surface internal movement volume without double-counting
      if (type === 'ALLOCATE' || type === 'SHOP_TO_HQ_RETURN' || type === 'TRANSFER_OUT' || type === 'IST_DISPATCH') {
        transferOut += q;
      } else if (type === 'TRANSFER_IN' || type === 'IST_RECEIVE') {
        transferIn += q;
      } else {
        // Single-row SHOP_TO_SHOP transfer touches both sides across company
        transferIn += q;
        transferOut += q;
      }
    }
    return { signedDelta: roundStock3(signedDelta), inward, transferIn, transferOut, sold, returnRestored };
  }

  // Specific location ('Central' or specific shopId)
  const fromHere = fromNorm === scopeLoc;
  const toHere = toNorm === scopeLoc;
  if (type === 'TRANSFER_OUT' || type === 'IST_DISPATCH') {
    // Only source deducts on dispatch; destination receives credit only on TRANSFER_IN / IST_RECEIVE
    if (fromHere && !toHere) {
      signedDelta -= q;
      transferOut += q;
    }
  } else if (type === 'TRANSFER_IN' || type === 'IST_RECEIVE') {
    // Only destination credits on receive; source was already deducted on TRANSFER_OUT
    if (toHere && !fromHere) {
      signedDelta += q;
      transferIn += q;
    }
  } else if (toHere && !fromHere) {
    signedDelta += q;
    if (
      type === 'PURCHASE_INWARD' ||
      type === 'OPENING_STOCK' ||
      type === 'PURCHASE_GRN' ||
      type === 'HQ_CORRECTION' ||
      type === 'ADJUSTMENT' ||
      type === 'STOCK_ADJUST'
    ) {
      inward += q;
    } else if (type === 'SALES_RETURN' || type === 'BILL_EDIT_RESTORE') {
      returnRestored += q;
    } else {
      transferIn += q;
    }
  } else if (fromHere && !toHere) {
    signedDelta -= q;
    if (type === 'SALE') {
      sold += q;
    } else {
      transferOut += q;
    }
  }
  return { signedDelta: roundStock3(signedDelta), inward, transferIn, transferOut, sold, returnRestored };
}

/**
 * Fallback period synthesizer ONLY for products that have zero records in `stock_movements`.
 * Never mixes synthetic entries with real `stock_movements` rows to guarantee zero double-counting.
 */
function buildLegacyMovementsForProduct(store: AdminStoreData, productId: string): StockMovementRecord[] {
  const rows: StockMovementRecord[] = [];
  for (const p of store.purchases || []) {
    if (p.productId !== productId) continue;
    rows.push({
      id: `leg-pur-${p.id}`,
      movementType: 'PURCHASE_INWARD',
      productId,
      fromLocation: `SUPPLIER:${p.vendorId}`,
      toLocation: p.targetLocation === 'Central' ? 'HQ' : p.targetLocation,
      qty: roundStock3(p.totalUnitsAdded || 0),
      referenceId: p.id,
      ...(p.lotNo ? { lotNo: p.lotNo } : {}),
      actor: p.createdBy || 'ADMIN',
      note: p.invoiceNo,
      movementDate: p.date,
      createdAt: `${p.date}T00:00:00Z`
    });
  }
  for (const a of store.allocations || []) {
    if (a.productId !== productId) continue;
    const isReturn = a.toShopId === 'Central' || a.toShopId === 'HQ';
    rows.push({
      id: `leg-alloc-${a.id}`,
      movementType: isReturn ? 'SHOP_TO_HQ_RETURN' : 'ALLOCATE',
      productId,
      fromLocation: isReturn ? a.fromLocation : 'HQ',
      toLocation: isReturn ? 'HQ' : a.toShopId,
      qty: roundStock3(a.qty || 0),
      referenceId: a.id,
      actor: 'ADMIN',
      note: a.note || '',
      movementDate: a.date,
      createdAt: `${a.date}T00:00:00Z`
    });
  }
  for (const st of store.shopTransfers || []) {
    const items = (st.items || []).filter(i => i.productId === productId);
    const q = items.length > 0
      ? items.reduce((s, i) => addStock3(s, i.receivedQty ?? i.qty), 0)
      : st.productId === productId ? roundStock3(st.qty) : 0;
    if (q <= 0) continue;
    rows.push({
      id: `leg-tr-${st.id}`,
      movementType: st.status === 'Received' ? 'TRANSFER_IN' : 'TRANSFER_OUT',
      productId,
      fromLocation: st.fromShopId,
      toLocation: st.toShopId,
      qty: q,
      referenceId: st.id,
      actor: st.dispatchedBy || 'ADMIN',
      note: st.transferNo,
      movementDate: st.date,
      createdAt: `${st.date}T00:00:00Z`
    });
  }
  for (const b of store.bills || []) {
    if (b.status === 'Cancelled') continue;
    for (const it of b.items || []) {
      if (resolveBillItemBaseMasterId(it) !== productId) continue;
      const baseQ = resolveBillItemNormalizedBaseQty(it);
      if (baseQ <= 0) continue;
      rows.push({
        id: `leg-sale-${b.id}-${it.code}`,
        movementType: 'SALE',
        productId,
        fromLocation: b.shopId,
        toLocation: 'CUSTOMER_BILL',
        qty: roundStock3(baseQ),
        referenceId: b.billNo,
        actor: b.cashier || 'POS',
        note: `Bill ${b.billNo}`,
        movementDate: b.date,
        createdAt: `${b.date}T00:00:00Z`
      });
    }
  }
  return rows;
}

export function buildStockReportData(
  store: AdminStoreData,
  filters: StockReportFilters,
  options: { canViewFinancialCosts: boolean; baseUnits?: AdminBaseUnit[] }
): StockReportResult {
  const today = localTodayStr(0);
  const dateFrom = filters.dateFrom || '1970-01-01';
  const dateTo = filters.dateTo || today;
  const search = filters.search.trim().toLowerCase();
  const lotFilter = filters.lotNo.trim().toLowerCase();
  const catFilter = filters.category || 'all';
  const locFilter = normalizeLocationToken(filters.locationId || 'all');
  const fastThreshold = Math.max(0.001, Number(filters.thresholds?.fastMinSoldQty ?? DEFAULT_STOCK_REPORT_THRESHOLDS.fastMinSoldQty) || 5);
  const showCost = options.canViewFinancialCosts;

  const shopsMap = new Map<string, string>();
  for (const s of store.shops || []) {
    shopsMap.set(s.id, `${s.code} — ${s.name}`);
  }

  const realMovementsByProduct = new Map<string, StockMovementRecord[]>();
  for (const mv of store.stockMovements || []) {
    const arr = realMovementsByProduct.get(mv.productId) || [];
    arr.push(mv);
    realMovementsByProduct.set(mv.productId, arr);
  }

  // Group persisted StockBatchRecords by productId + locationId
  const batchesByProd = new Map<string, StockBatchRecord[]>();
  for (const b of store.stockBatches || []) {
    if (b.status === 'Written Off') continue;
    const arr = batchesByProd.get(b.productId) || [];
    arr.push(b);
    batchesByProd.set(b.productId, arr);
  }

  const productRows: ProductStockReportRow[] = [];
  const movementRows: DateMovementReportRow[] = [];
  const lotRows: LotBatchReportRow[] = [];

  for (const prod of store.products || []) {
    if (catFilter !== 'all' && prod.category !== catFilter) continue;
    if (search && !matchesNormalizedProductQuery(search, prod.name, prod.tamilName, prod.code, prod.barcode)) {
      continue;
    }

    const pCost = Number(prod.purchasePrice) || 0;
    const pPrice = Number(prod.rate) || 0;
    if (showCost) {
      if (filters.minCost !== undefined && filters.minCost !== null && pCost < filters.minCost) continue;
      if (filters.maxCost !== undefined && filters.maxCost !== null && pCost > filters.maxCost) continue;
    }
    if (filters.minPrice !== undefined && filters.minPrice !== null && pPrice < filters.minPrice) continue;
    if (filters.maxPrice !== undefined && filters.maxPrice !== null && pPrice > filters.maxPrice) continue;

    const prodLots = (batchesByProd.get(prod.id) || []).filter(b =>
      locFilter === 'all' ? true : normalizeLocationToken(b.locationId) === locFilter
    );
    const prodLotNames = Array.from(new Set(prodLots.filter(b => toMilliUnits(b.qty) > 0).map(b => b.batchNo)));

    const rawProdMovements = realMovementsByProduct.has(prod.id)
      ? realMovementsByProduct.get(prod.id)!
      : buildLegacyMovementsForProduct(store, prod.id);

    // If Lot filter is set, product must match at least one active batch OR movement in that lot
    if (lotFilter) {
      const hasMatchingBatch = prodLots.some(b => b.batchNo.toLowerCase().includes(lotFilter));
      const hasMatchingMov = rawProdMovements.some(m => (m.lotNo || '').toLowerCase().includes(lotFilter));
      if (!hasMatchingBatch && !hasMatchingMov) continue;
    }

    const hqQty = roundStock3(Number(prod.centralStock) || 0);
    const shopQty = locFilter === 'Central'
      ? 0
      : locFilter === 'all'
        ? sumShopStocks(prod.shopStocks)
        : roundStock3(Number(prod.shopStocks?.[locFilter]) || 0);
    const currentLocStock = locFilter === 'Central' ? hqQty : locFilter === 'all' ? addStock3(hqQty, shopQty) : shopQty;

    // Historical period aggregation & As-Of reconstruction without double-counting
    let postDateToDelta = 0;
    let periodNetDelta = 0;
    let inwardQty = 0;
    let transferInQty = 0;
    let transferOutQty = 0;
    let soldQty = 0;
    let returnRestoredQty = 0;

    for (const mv of rawProdMovements) {
      const mvDate = (mv.movementDate || mv.createdAt.slice(0, 10)).slice(0, 10);
      if (lotFilter && !(mv.lotNo || '').toLowerCase().includes(lotFilter)) {
        continue;
      }
      const eff = classifyMovementAtScope(mv, locFilter);
      if (mvDate > dateTo) {
        postDateToDelta += eff.signedDelta;
        continue;
      }
      if (mvDate >= dateFrom && mvDate <= dateTo) {
        periodNetDelta += eff.signedDelta;
        inwardQty = addStock3(inwardQty, eff.inward);
        transferInQty = addStock3(transferInQty, eff.transferIn);
        transferOutQty = addStock3(transferOutQty, eff.transferOut);
        soldQty = addStock3(soldQty, eff.sold);
        returnRestoredQty = addStock3(returnRestoredQty, eff.returnRestored);

        // Emit Date-Wise Movement Row if touches filtered location
        const touchesLoc =
          locFilter === 'all' ||
          matchesLocation(mv.fromLocation, locFilter) ||
          matchesLocation(mv.toLocation, locFilter);
        if (touchesLoc) {
          movementRows.push({
            id: mv.id,
            date: mvDate,
            timestamp: mv.createdAt || `${mvDate}T00:00:00Z`,
            productId: prod.id,
            productCode: prod.code,
            productName: prod.name,
            category: prod.category,
            unit: prod.unit,
            movementType: mv.movementType,
            fromLocation: formatLocationDisplay(mv.fromLocation, shopsMap),
            toLocation: formatLocationDisplay(mv.toLocation, shopsMap),
            qty: roundStock3(mv.qty),
            lotNo: mv.lotNo?.trim() || 'Unattributed Legacy Stock',
            referenceId: mv.referenceId || '—',
            actor: mv.actor || 'SYSTEM',
            note: mv.note || ''
          });
        }
      }
    }

    const stockAsOfDateTo = Math.max(0, roundStock3(currentLocStock - postDateToDelta));
    const openingStock = Math.max(0, roundStock3(stockAsOfDateTo - periodNetDelta));

    // Velocity status calculation
    let movementStatus: StockStatusBadge;
    if (currentLocStock <= 0) {
      movementStatus = 'Out of Stock';
    } else if (currentLocStock <= Number(prod.lowStockThreshold || 0)) {
      movementStatus = 'Low Stock';
    } else if (soldQty >= fastThreshold) {
      movementStatus = 'Fast Moving';
    } else if (soldQty > 0) {
      movementStatus = 'Slow Moving';
    } else {
      movementStatus = 'Non Moving';
    }

    if (filters.movementStatus !== 'all' && movementStatus !== filters.movementStatus) {
      continue;
    }

    productRows.push({
      product: prod,
      locationLabel: formatLocationDisplay(locFilter, shopsMap),
      openingStock,
      inwardQty,
      transferInQty,
      transferOutQty,
      soldQty,
      returnRestoredQty,
      stockAsOfDateTo,
      currentStock: currentLocStock,
      hqStock: hqQty,
      shopStock: shopQty,
      unitCost: showCost ? pCost : null,
      sellingPrice: pPrice,
      costValuation: showCost ? Number((currentLocStock * pCost).toFixed(2)) : null,
      sellingValuation: Number((currentLocStock * pPrice).toFixed(2)),
      movementStatus,
      lotsLabel: prodLotNames.length > 0 ? prodLotNames.join(', ') : (currentLocStock > 0 ? 'Unattributed Legacy Stock' : '—')
    });

    // Build Lot/Batch-Wise Rows + Unattributed Legacy Stock remainder reconciliation
    const locationsToInspect: Array<{ locId: string; actualQty: number }> =
      locFilter === 'all'
        ? [
            { locId: 'Central', actualQty: hqQty },
            ...(store.shops || []).map(sh => ({
              locId: sh.id,
              actualQty: roundStock3(Number(prod.shopStocks?.[sh.id]) || 0)
            }))
          ]
        : [{ locId: locFilter, actualQty: currentLocStock }];

    for (const locItem of locationsToInspect) {
      const batchesAtLoc = (batchesByProd.get(prod.id) || []).filter(
        b => normalizeLocationToken(b.locationId) === locItem.locId && toMilliUnits(b.qty) > 0
      );
      let attributedMilli = 0;
      for (const b of batchesAtLoc) {
        const bQty = roundStock3(b.qty);
        attributedMilli += toMilliUnits(bQty);
        if (lotFilter && !b.batchNo.toLowerCase().includes(lotFilter)) continue;
        const bUnitCost = Number(b.unitCost || pCost);
        lotRows.push({
          id: b.id,
          batchNo: b.batchNo,
          isUnattributed: false,
          productId: prod.id,
          productCode: prod.code,
          productName: prod.name,
          category: prod.category,
          locationId: locItem.locId,
          locationLabel: formatLocationDisplay(locItem.locId, shopsMap),
          binCode: b.binCode || '—',
          qty: bQty,
          unit: prod.unit,
          unitCost: showCost ? bUnitCost : null,
          sellingPrice: pPrice,
          costValuation: showCost ? Number((bQty * bUnitCost).toFixed(2)) : null,
          sellingValuation: Number((bQty * pPrice).toFixed(2)),
          sourceGrnNo: b.sourceGrnNo || '—',
          status: b.status || 'Active',
          ...(b.expiryDate ? { expiryDate: b.expiryDate } : {})
        });
      }

      const actualMilli = toMilliUnits(locItem.actualQty);
      const unattributedMilli = Math.max(0, actualMilli - attributedMilli);
      if (unattributedMilli > 0 && (!lotFilter || 'unattributed legacy stock'.includes(lotFilter))) {
        const uQty = fromMilliUnits(unattributedMilli);
        lotRows.push({
          id: `unattr-${prod.id}-${locItem.locId}`,
          batchNo: 'Unattributed Legacy Stock',
          isUnattributed: true,
          productId: prod.id,
          productCode: prod.code,
          productName: prod.name,
          category: prod.category,
          locationId: locItem.locId,
          locationLabel: formatLocationDisplay(locItem.locId, shopsMap),
          binCode: '—',
          qty: uQty,
          unit: prod.unit,
          unitCost: showCost ? pCost : null,
          sellingPrice: pPrice,
          costValuation: showCost ? Number((uQty * pCost).toFixed(2)) : null,
          sellingValuation: Number((uQty * pPrice).toFixed(2)),
          sourceGrnNo: 'Historical / Opening Balance',
          status: 'Legacy Unattributed'
        });
      }
    }
  }

  // Sort movements latest first
  movementRows.sort((a, b) => b.date.localeCompare(a.date) || b.timestamp.localeCompare(a.timestamp));

  // Build unit-safe summary totals
  const unitBuckets = new Map<string, number>();
  const unattrBuckets = new Map<string, number>();
  let totalCostVal = 0;
  let totalSellVal = 0;
  let lowStockSkus = 0;
  let outOfStockSkus = 0;
  let fastMovingSkus = 0;
  let slowMovingSkus = 0;
  let nonMovingSkus = 0;

  for (const r of productRows) {
    const u = (r.product.unit || 'Nos').trim() || 'Nos';
    unitBuckets.set(u, addStock3(unitBuckets.get(u) || 0, r.currentStock));
    if (showCost && r.costValuation !== null) totalCostVal += r.costValuation;
    totalSellVal += r.sellingValuation;
    if (r.movementStatus === 'Out of Stock') outOfStockSkus++;
    else if (r.movementStatus === 'Low Stock') lowStockSkus++;
    else if (r.movementStatus === 'Fast Moving') fastMovingSkus++;
    else if (r.movementStatus === 'Slow Moving') slowMovingSkus++;
    else nonMovingSkus++;
  }
  for (const lr of lotRows) {
    if (!lr.isUnattributed) continue;
    unattrBuckets.set(lr.unit, addStock3(unattrBuckets.get(lr.unit) || 0, lr.qty));
  }

  return {
    productRows,
    movementRows,
    lotRows,
    summary: {
      totalSkus: productRows.length,
      stockByUnit: Array.from(unitBuckets.entries()).map(([unit, qty]) => ({ unit, qty })),
      totalCostValuation: showCost ? Number(totalCostVal.toFixed(2)) : null,
      totalSellingValuation: Number(totalSellVal.toFixed(2)),
      lowStockSkus,
      outOfStockSkus,
      fastMovingSkus,
      slowMovingSkus,
      nonMovingSkus,
      movementCount: movementRows.length,
      lotRowCount: lotRows.length,
      unattributedQtyByUnit: Array.from(unattrBuckets.entries()).map(([unit, qty]) => ({ unit, qty }))
    }
  };
}

export function buildStockReportWorkbook(
  report: StockReportResult,
  filters: StockReportFilters,
  options: { canViewFinancialCosts: boolean; companyName?: string }
): XLSX.WorkBook {
  const showCost = options.canViewFinancialCosts;
  const wb = XLSX.utils.book_new();

  // Sheet 1: Product-Wise Stock Report
  const productSheetData = report.productRows.map(r => {
    const baseCols: Record<string, string | number> = {
      Code: r.product.code,
      'Product Name': r.product.name,
      'Tamil Name': r.product.tamilName || '',
      Category: r.product.category,
      Unit: r.product.unit,
      Location: r.locationLabel,
      'Opening Stock': r.openingStock,
      'Inward (Purchase/Open)': r.inwardQty,
      'Transfer In': r.transferInQty,
      'Transfer Out': r.transferOutQty,
      'Sold Qty': r.soldQty,
      'Returns Restored': r.returnRestoredQty,
      [`Stock As-Of (${filters.dateTo || localTodayStr(0)})`]: r.stockAsOfDateTo,
      'Current Stock': r.currentStock,
      'HQ Stock': r.hqStock,
      'Shops Stock': r.shopStock,
      'Selling Price (INR)': r.sellingPrice,
      'Selling Valuation (INR)': r.sellingValuation,
      Status: r.movementStatus,
      'Lots / Batches': r.lotsLabel
    };
    if (showCost) {
      baseCols['Unit Cost (INR)'] = r.unitCost ?? 0;
      baseCols['Cost Valuation (INR)'] = r.costValuation ?? 0;
    }
    return baseCols;
  });
  const wsProducts = XLSX.utils.json_to_sheet(
    productSheetData.length > 0 ? productSheetData : [{ Info: 'No matching stock records for selected filters.' }]
  );
  XLSX.utils.book_append_sheet(wb, wsProducts, 'Product Stock');

  // Sheet 2: Date-Wise Stock Movements
  const mvSheetData = report.movementRows.map(m => ({
    Date: m.date,
    'Product Code': m.productCode,
    'Product Name': m.productName,
    Category: m.category,
    Type: m.movementType,
    From: m.fromLocation,
    To: m.toLocation,
    Quantity: m.qty,
    Unit: m.unit,
    'Lot / Batch': m.lotNo,
    Reference: m.referenceId,
    Actor: m.actor,
    Note: m.note
  }));
  const wsMovements = XLSX.utils.json_to_sheet(
    mvSheetData.length > 0 ? mvSheetData : [{ Info: 'No movements in selected period/location.' }]
  );
  XLSX.utils.book_append_sheet(wb, wsMovements, 'Date-Wise Movements');

  // Sheet 3: Lot / Batch-Wise Balance
  const lotSheetData = report.lotRows.map(l => {
    const row: Record<string, string | number> = {
      'Lot / Batch No': l.batchNo,
      'Product Code': l.productCode,
      'Product Name': l.productName,
      Category: l.category,
      Location: l.locationLabel,
      Bin: l.binCode,
      Qty: l.qty,
      Unit: l.unit,
      'Selling Price (INR)': l.sellingPrice,
      'Selling Value (INR)': l.sellingValuation,
      'Source GRN / Ref': l.sourceGrnNo,
      Status: l.status
    };
    if (showCost) {
      row['Unit Cost (INR)'] = l.unitCost ?? 0;
      row['Cost Value (INR)'] = l.costValuation ?? 0;
    }
    return row;
  });
  const wsLots = XLSX.utils.json_to_sheet(
    lotSheetData.length > 0 ? lotSheetData : [{ Info: 'No lot/batch records matching filter.' }]
  );
  XLSX.utils.book_append_sheet(wb, wsLots, 'Lot-Batch Balances');

  // Sheet 4: Filters & Summary
  const summarySheetData = [
    { Metric: 'Company', Value: options.companyName || 'Barakah Bepaar' },
    { Metric: 'Location Filter', Value: filters.locationId },
    { Metric: 'Date Range', Value: `${filters.dateFrom || 'Start'} to ${filters.dateTo || localTodayStr(0)}` },
    { Metric: 'Category Filter', Value: filters.category || 'all' },
    { Metric: 'Movement Status Filter', Value: filters.movementStatus },
    { Metric: 'Lot / Batch Filter', Value: filters.lotNo || 'All' },
    { Metric: 'Total Matching SKUs', Value: report.summary.totalSkus },
    { Metric: 'Stock Totals By Unit', Value: report.summary.stockByUnit.map(x => `${x.qty} ${x.unit}`).join(' | ') || '0' },
    ...(showCost ? [{ Metric: 'Total Cost Valuation (INR)', Value: report.summary.totalCostValuation ?? 0 }] : []),
    { Metric: 'Total Selling Valuation (INR)', Value: report.summary.totalSellingValuation },
    { Metric: 'Date-Wise Movement Rows', Value: report.summary.movementCount },
    { Metric: 'Lot/Batch Rows (incl. Unattributed)', Value: report.summary.lotRowCount }
  ];
  const wsSummary = XLSX.utils.json_to_sheet(summarySheetData);
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary & Filters');

  return wb;
}

export function exportStockReportXlsx(
  report: StockReportResult,
  filters: StockReportFilters,
  options: { canViewFinancialCosts: boolean; companyName?: string }
): void {
  const wb = buildStockReportWorkbook(report, filters, options);
  const stamp = localTodayStr(0);
  const locSlug = filters.locationId === 'all' ? 'All_Locations' : filters.locationId;
  XLSX.writeFile(wb, `Barakah_Stock_Report_${locSlug}_${stamp}.xlsx`);
}
