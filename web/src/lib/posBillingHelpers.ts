import type { CartItem, Customer, Invoice, InvoiceTaxClassification, Product, TaxClassification } from '../types';
import type { AdminBill, AdminProduct, AdminStoreData, AdminTaxSlab, RetailSchemeRule } from './shopStore';
import {
  UomDefinitionLike,
  decodeScaleBarcode,
  getCanonicalUnitToken,
  getUomFamily,
  getUnitFactorRatio
} from './uom';

export function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-9) / 100;
}

export function roundRate6(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1_000_000 + 1e-9) / 1_000_000;
}

export function formatPosUnitRate(rate: number, maxDecimals = 6): string {
  if (!Number.isFinite(rate) || rate === 0) return '0.00';
  const rounded2 = round2(rate);
  if (Math.abs(rate - rounded2) < 1e-7) {
    return rounded2.toFixed(2);
  }
  const fixed = rate.toFixed(maxDecimals);
  const trimmed = fixed.replace(/0+$/, '');
  const parts = trimmed.split('.');
  const frac = parts[1] || '';
  if (frac.length < 2) {
    return `${parts[0]}.${frac.padEnd(2, '0')}`;
  }
  return trimmed;
}

export function formatPosQty(qty: number): string {
  if (!Number.isFinite(qty)) return '0';
  if (Math.abs(qty - Math.round(qty)) < 1e-7) return String(Math.round(qty));
  return Number(qty.toFixed(4)).toString();
}

export function computePosLineTotal(qty: number, rate: number): number {
  return round2(Math.max(0, Number(qty) || 0) * Math.max(0, Number(rate) || 0));
}

export interface PosTaxBreakdownResult {
  valid: boolean;
  error?: string;
  taxSlabId: string;
  taxPercent: number;
  cessPercent: number;
  cgstRate: number;
  sgstRate: number;
  cessRate: number;
  taxRate: number;
  taxClassification: TaxClassification;
  cgstAmount: number;
  sgstAmount: number;
  cessAmount: number;
  totalTaxAmount: number;
}

export function resolveTaxClassification(
  totalRatePct: number,
  isGstEnabled: boolean,
  explicit?: TaxClassification
): TaxClassification {
  if (!isGstEnabled) return 'NON_GST';
  if (totalRatePct > 0.0001) {
    if (explicit && explicit !== 'TAXABLE') {
      throw new Error(`Invalid tax classification '${explicit}' for non-zero tax rate ${totalRatePct}%.`);
    }
    return 'TAXABLE';
  }
  if (explicit === 'EXEMPT' || explicit === 'NIL_RATED' || explicit === 'ZERO_RATED' || explicit === 'NON_GST') {
    return explicit;
  }
  throw new Error('Zero-rate GST tax slab requires an explicit persisted taxClassification (EXEMPT, NIL_RATED, ZERO_RATED, or NON_GST).');
}

export function resolveInvoiceBillTaxClassification(
  items: Array<{ taxClassification?: TaxClassification }>,
  isGstEnabled: boolean
): InvoiceTaxClassification {
  if (!isGstEnabled) return 'NON_GST';
  if (!items || items.length === 0) return 'UNRESOLVED';
  const distinct = new Set<TaxClassification>();
  for (const it of items) {
    if (!it.taxClassification || it.taxClassification === 'UNCLASSIFIED') {
      return 'UNRESOLVED';
    }
    distinct.add(it.taxClassification);
  }
  if (distinct.size > 1) return 'MIXED';
  if (distinct.size === 1) return Array.from(distinct)[0];
  return 'UNRESOLVED';
}

export interface Gstr1BillReconciliationRow {
  supplyType: string;
  billNo: string;
  date: string;
  shopGstin: string;
  customerName: string;
  taxStatus: 'VALID' | 'MIXED' | 'EXEMPT' | 'NIL_RATED' | 'ZERO_RATED' | 'NON_GST' | 'UNRESOLVED' | 'MISSING_SLAB';
  taxableValue: number;
  exemptValue: number;
  nilRatedValue: number;
  zeroRatedValue: number;
  nonGstValue: number;
  unresolvedValue: number;
  cgst: number;
  sgst: number;
  cess: number;
  otherCharges: number;
  roundOff: number;
  invoiceValue: number;
}

export interface Gstr1HsnReconciliationRow {
  hsn: string;
  desc: string;
  taxClassification: InvoiceTaxClassification;
  ratePct: number;
  qty: number;
  taxable: number;
  exempt: number;
  nilRated: number;
  zeroRated: number;
  nonGst: number;
  unresolved: number;
  cgst: number;
  sgst: number;
  cess: number;
  total: number;
}

/**
 * TAX-CLASS-01 / TAX-CLASS-01-B: Transaction-time GSTR-1 reconciliation separating
 * TAXABLE, EXEMPT, NIL_RATED, ZERO_RATED, NON_GST, MIXED, and UNRESOLVED supplies
 * across both invoice summary and HSN summary without substituting live catalog settings.
 */
export function buildGstr1ReconciliationRows(
  store: Pick<AdminStoreData, 'products' | 'shops' | 'company'>,
  periodBills: AdminBill[],
  salesReturns: Array<{ billNo?: string; originalBillNo?: string; amount?: number }> = []
): { billRows: Gstr1BillReconciliationRow[]; hsnRows: Gstr1HsnReconciliationRow[] } {
  const prodMap = new Map(store.products.map(p => [p.id, p]));
  const hsnMap = new Map<string, Gstr1HsnReconciliationRow>();

  // Aggregate partial/standalone sales returns keyed by invoice number (net of full cancellations)
  const returnsByBillNo = new Map<string, number>();
  for (const ret of salesReturns || []) {
    const ref = (ret.originalBillNo || ret.billNo || '').trim().toUpperCase();
    const amt = Math.max(0, Number(ret.amount) || 0);
    if (ref && amt > 0) {
      returnsByBillNo.set(ref, round2((returnsByBillNo.get(ref) || 0) + amt));
    }
  }

  const activeBills = (periodBills || []).filter(b => b.status !== 'Cancelled');

  const billRows: Gstr1BillReconciliationRow[] = activeBills.map(b => {
    const items = b.items || [];
    const returnedAmt = returnsByBillNo.get((b.billNo || '').trim().toUpperCase()) || 0;
    const origOtherCharges = round2(Math.max(0, Number(b.deliveryCharge || 0) + Number(b.miscAmount || 0)));
    const origRoundOff = round2(Number(b.roundOff || 0));
    const origItemsTaxAndBase = round2(
      items.length > 0
        ? Math.max(0, items.reduce((s, it) => s + Math.max(0, Number(it.total) || 0), 0) - ((b.discountAmount || 0) + (b.pointsRedeemed || 0)))
        : Math.max(0, Number(b.netAmount || 0) - origOtherCharges - origRoundOff)
    );
    const netBillBase = round2(Math.max(0, Number(b.netAmount || 0) - returnedAmt));
    const returnScale =
      b.netAmount > 0.0001 && returnedAmt > 0
        ? Math.max(0, netBillBase / b.netAmount)
        : returnedAmt > 0
          ? 0
          : 1;
    const otherCharges = round2(origOtherCharges * returnScale);
    const billRoundOff = round2(
      returnScale === 1
        ? origRoundOff
        : Math.max(-999999, netBillBase - round2(origItemsTaxAndBase * returnScale) - otherCharges)
    );

    let taxable = 0;
    let exemptValue = 0;
    let nilRatedValue = 0;
    let zeroRatedValue = 0;
    let nonGstValue = 0;
    let unresolvedValue = 0;
    let cgst = 0;
    let sgst = 0;
    let cess = 0;
    let hasUnresolved = false;
    const seenClasses = new Set<TaxClassification>();

    const addHsnBucket = (
      hsnKey: string,
      desc: string,
      cls: InvoiceTaxClassification,
      ratePct: number,
      qty: number,
      baseAmt: number,
      lCgst: number,
      lSgst: number,
      lCess: number,
      lineGrossAfterTax: number
    ) => {
      const bucketKey = `${hsnKey}::${cls}::${ratePct.toFixed(4)}`;
      const hCur: Gstr1HsnReconciliationRow = hsnMap.get(bucketKey) || {
        hsn: hsnKey,
        desc,
        taxClassification: cls,
        ratePct,
        qty: 0,
        taxable: 0,
        exempt: 0,
        nilRated: 0,
        zeroRated: 0,
        nonGst: 0,
        unresolved: 0,
        cgst: 0,
        sgst: 0,
        cess: 0,
        total: 0
      };
      hCur.qty = round2(hCur.qty + qty);
      if (cls === 'TAXABLE') hCur.taxable = round2(hCur.taxable + baseAmt);
      else if (cls === 'EXEMPT') hCur.exempt = round2(hCur.exempt + baseAmt);
      else if (cls === 'NIL_RATED') hCur.nilRated = round2(hCur.nilRated + baseAmt);
      else if (cls === 'ZERO_RATED') hCur.zeroRated = round2(hCur.zeroRated + baseAmt);
      else if (cls === 'NON_GST') hCur.nonGst = round2(hCur.nonGst + baseAmt);
      else hCur.unresolved = round2(hCur.unresolved + baseAmt);
      hCur.cgst = round2(hCur.cgst + lCgst);
      hCur.sgst = round2(hCur.sgst + lSgst);
      hCur.cess = round2(hCur.cess + lCess);
      hCur.total = round2(hCur.total + lineGrossAfterTax);
      hsnMap.set(bucketKey, hCur);
    };

    if (b.isGstBill === false) {
      if (items.length > 0) {
        const grossItemsSum = items.reduce((s, it) => s + Math.max(0, Number(it.total) || 0), 0);
        const totalDisc = Math.min(grossItemsSum, Math.max(0, (b.discountAmount || 0) + (b.pointsRedeemed || 0)));
        const discNumerator = Math.max(0, grossItemsSum - totalDisc);
        const scaledBillTarget = round2(discNumerator * returnScale);
        let allocated = 0;
        let allocatedScaled = 0;
        items.forEach((it, idx) => {
          const prod = prodMap.get(it.productId);
          const lineTotal = Number(it.total) || 0;
          const rawNet =
            idx === items.length - 1 && (b.discountAmount || b.pointsRedeemed)
              ? round2(Math.max(0, discNumerator - allocated))
              : grossItemsSum > 0.0001 && (b.discountAmount || b.pointsRedeemed)
                ? round2((lineTotal * discNumerator) / grossItemsSum)
                : round2(lineTotal);
          allocated = round2(allocated + rawNet);
          const scaledNet =
            returnScale === 1
              ? rawNet
              : idx === items.length - 1
                ? round2(Math.max(0, scaledBillTarget - allocatedScaled))
                : round2(rawNet * returnScale);
          allocatedScaled = round2(allocatedScaled + scaledNet);
          const hsnKey = (it.hsnCode || prod?.hsnCode || 'UNSPECIFIED').trim() || 'UNSPECIFIED';
          nonGstValue = round2(nonGstValue + scaledNet);
          seenClasses.add('NON_GST');
          addHsnBucket(hsnKey, prod?.category || 'Supermarket', 'NON_GST', 0, (Number(it.qty) || 0) * returnScale, scaledNet, 0, 0, 0, scaledNet);
        });
      } else {
        nonGstValue = netBillBase;
        seenClasses.add('NON_GST');
      }
    } else if (items.length > 0) {
      const grossItemsSum = items.reduce((s, it) => s + Math.max(0, Number(it.total) || 0), 0);
      const totalDisc = Math.min(grossItemsSum, Math.max(0, (b.discountAmount || 0) + (b.pointsRedeemed || 0)));
      const discNumerator = Math.max(0, grossItemsSum - totalDisc);
      const scaledBillTarget = round2(discNumerator * returnScale);
      let allocated = 0;
      let allocatedScaled = 0;

      items.forEach((it, idx) => {
        const prod = prodMap.get(it.productId);
        const lineTotal = Number(it.total) || 0;
        const rawNetItemTotal =
          idx === items.length - 1 && (b.discountAmount || b.pointsRedeemed)
            ? round2(Math.max(0, discNumerator - allocated))
            : grossItemsSum > 0.0001 && (b.discountAmount || b.pointsRedeemed)
              ? round2((lineTotal * discNumerator) / grossItemsSum)
              : round2(lineTotal);
        allocated = round2(allocated + rawNetItemTotal);
        const netItemTotal =
          returnScale === 1
            ? rawNetItemTotal
            : idx === items.length - 1
              ? round2(Math.max(0, scaledBillTarget - allocatedScaled))
              : round2(rawNetItemTotal * returnScale);
        allocatedScaled = round2(allocatedScaled + netItemTotal);
        const qtyScaled = (Number(it.qty) || 0) * returnScale;
        const hsnKey = (it.hsnCode || prod?.hsnCode || 'UNSPECIFIED').trim() || 'UNSPECIFIED';
        const desc = prod?.category || 'Supermarket';

        if (it.taxClassification === 'NON_GST') {
          nonGstValue = round2(nonGstValue + netItemTotal);
          seenClasses.add('NON_GST');
          addHsnBucket(hsnKey, desc, 'NON_GST', 0, qtyScaled, netItemTotal, 0, 0, 0, netItemTotal);
          return;
        }

        const hasAmounts =
          typeof it.cgstAmount === 'number' ||
          typeof it.sgstAmount === 'number' ||
          typeof it.cessAmount === 'number';
        const hasRates =
          typeof it.cgstRate === 'number' ||
          typeof it.sgstRate === 'number' ||
          typeof it.cessRate === 'number' ||
          typeof it.taxPercent === 'number';

        if ((!hasAmounts && !hasRates && !it.taxClassification) || it.taxClassification === 'UNCLASSIFIED') {
          hasUnresolved = true;
          unresolvedValue = round2(unresolvedValue + netItemTotal);
          addHsnBucket(hsnKey, desc, 'UNRESOLVED', 0, qtyScaled, netItemTotal, 0, 0, 0, netItemTotal);
          return;
        }

        const cPct = typeof it.cgstRate === 'number' ? it.cgstRate : Number(it.taxPercent || 0) / 2;
        const sPct = typeof it.sgstRate === 'number' ? it.sgstRate : Number(it.taxPercent || 0) / 2;
        const cePct = typeof it.cessRate === 'number' ? it.cessRate : Number(it.cessPercent || 0);
        const pct = round2(cPct + sPct + cePct);

        const lCgst = hasAmounts
          ? round2(Number(it.cgstAmount || 0) * returnScale)
          : pct > 0
            ? round2((netItemTotal / (1 + pct / 100)) * (cPct / 100))
            : 0;
        const lSgst = hasAmounts
          ? round2(Number(it.sgstAmount || 0) * returnScale)
          : pct > 0
            ? round2((netItemTotal / (1 + pct / 100)) * (sPct / 100))
            : 0;
        const lCess = hasAmounts
          ? round2(Number(it.cessAmount || 0) * returnScale)
          : pct > 0
            ? round2((netItemTotal / (1 + pct / 100)) * (cePct / 100))
            : 0;

        const taxSum = round2(lCgst + lSgst + lCess);
        const lineBase = Math.max(0, round2(netItemTotal - taxSum));

        // Never infer EXEMPT when 0% item has no persisted taxClassification
        if (!it.taxClassification && taxSum <= 0 && pct <= 0) {
          hasUnresolved = true;
          unresolvedValue = round2(unresolvedValue + lineBase);
          addHsnBucket(hsnKey, desc, 'UNRESOLVED', 0, qtyScaled, lineBase, 0, 0, 0, netItemTotal);
          return;
        }

        const cls: TaxClassification = it.taxClassification || 'TAXABLE';
        seenClasses.add(cls);

        if (cls === 'NIL_RATED') {
          nilRatedValue = round2(nilRatedValue + lineBase);
        } else if (cls === 'ZERO_RATED') {
          zeroRatedValue = round2(zeroRatedValue + lineBase);
        } else if (cls === 'EXEMPT') {
          exemptValue = round2(exemptValue + lineBase);
        } else {
          taxable = round2(taxable + lineBase);
          cgst = round2(cgst + lCgst);
          sgst = round2(sgst + lSgst);
          cess = round2(cess + lCess);
        }

        addHsnBucket(hsnKey, desc, cls, pct, qtyScaled, lineBase, lCgst, lSgst, lCess, netItemTotal);
      });
    } else {
      hasUnresolved = true;
      unresolvedValue = netBillBase;
    }

    const taxStatus: Gstr1BillReconciliationRow['taxStatus'] =
      b.isGstBill === false
        ? 'NON_GST'
        : hasUnresolved
          ? 'UNRESOLVED'
          : seenClasses.size > 1
            ? 'MIXED'
            : seenClasses.has('NIL_RATED')
              ? 'NIL_RATED'
              : seenClasses.has('ZERO_RATED')
                ? 'ZERO_RATED'
                : seenClasses.has('EXEMPT')
                  ? 'EXEMPT'
                  : seenClasses.has('NON_GST')
                    ? 'NON_GST'
                    : 'VALID';

    return {
      supplyType: b.saleType === 'Wholesale' ? 'B2B / Wholesale' : 'B2C Small',
      billNo: b.billNo,
      date: b.date,
      shopGstin: store.shops.find(s => s.id === b.shopId)?.gstin || store.company?.gstin || '',
      customerName: b.customerName,
      taxStatus,
      taxableValue: round2(taxable),
      exemptValue: round2(exemptValue),
      nilRatedValue: round2(nilRatedValue),
      zeroRatedValue: round2(zeroRatedValue),
      nonGstValue: round2(nonGstValue),
      unresolvedValue: round2(unresolvedValue),
      cgst: round2(cgst),
      sgst: round2(sgst),
      cess: round2(cess),
      otherCharges,
      roundOff: billRoundOff,
      invoiceValue: round2(netBillBase)
    };
  });

  return { billRows, hsnRows: Array.from(hsnMap.values()) };
}

export function buildGstr1ExportData(
  store: Pick<AdminStoreData, 'products' | 'shops' | 'company'>,
  periodBills: AdminBill[],
  fromDate: string,
  salesReturns: Array<{ billNo?: string; originalBillNo?: string; amount?: number }> = []
) {
  const { billRows, hsnRows } = buildGstr1ReconciliationRows(store, periodBills, salesReturns);
  const csvHeaders = [
    'Supply Type', 'Invoice No', 'Date', 'Store GSTIN', 'Customer', 'Tax Status',
    'Taxable Value', 'Exempt Value', 'Nil Rated Value', 'Zero Rated Value', 'Non-GST Value', 'Unresolved Value',
    'CGST', 'SGST', 'CESS', 'Other Charges', 'Round Off', 'Total Value'
  ];
  const csvRows: (string | number)[][] = [
    ...billRows.map(r => [
      r.supplyType, r.billNo, r.date, r.shopGstin, r.customerName, r.taxStatus,
      r.taxableValue, r.exemptValue, r.nilRatedValue, r.zeroRatedValue, r.nonGstValue, r.unresolvedValue,
      r.cgst, r.sgst, r.cess, r.otherCharges, r.roundOff, r.invoiceValue
    ]),
    [
      '---', 'HSN SUMMARY', '---', '---', 'Category (Class @ Rate%)', 'Qty',
      'Taxable Value', 'Exempt', 'Nil', 'Zero', 'Non-GST', 'Unresolved', 'CGST', 'SGST', 'CESS', 'Other', 'RoundOff', 'Total'
    ],
    ...hsnRows.map(h => [
      'HSN',
      h.hsn,
      fromDate,
      '',
      `${h.desc} (${h.taxClassification} @ ${h.ratePct}%)`,
      Number(h.qty.toFixed(2)),
      Number(h.taxable.toFixed(2)),
      Number(h.exempt.toFixed(2)),
      Number(h.nilRated.toFixed(2)),
      Number(h.zeroRated.toFixed(2)),
      Number(h.nonGst.toFixed(2)),
      Number(h.unresolved.toFixed(2)),
      Number(h.cgst.toFixed(2)),
      Number(h.sgst.toFixed(2)),
      Number(h.cess.toFixed(2)),
      0,
      0,
      Number(h.total.toFixed(2))
    ])
  ];

  const jsonPayload = {
    gstin: store.company?.gstin || store.shops[0]?.gstin || '',
    fp: fromDate.slice(5, 7) + fromDate.slice(0, 4),
    generatedAt: new Date().toISOString(),
    b2b: billRows.filter(r => r.supplyType.startsWith('B2B')),
    b2cs: billRows.filter(r => r.supplyType.startsWith('B2C')),
    hsn: hsnRows.map(h => ({
      hsn_sc: h.hsn,
      desc: h.desc,
      classification: h.taxClassification,
      rt: h.ratePct,
      qty: Number(h.qty.toFixed(2)),
      txval: Number(h.taxable.toFixed(2)),
      expt_amt: Number(h.exempt.toFixed(2)),
      nil_amt: Number(h.nilRated.toFixed(2)),
      zero_amt: Number(h.zeroRated.toFixed(2)),
      ngsup_amt: Number(h.nonGst.toFixed(2)),
      unresolved_amt: Number(h.unresolved.toFixed(2)),
      camt: Number(h.cgst.toFixed(2)),
      samt: Number(h.sgst.toFixed(2)),
      csamt: Number(h.cess.toFixed(2)),
      val: Number(h.total.toFixed(2))
    }))
  };

  return { billRows, hsnRows, csvHeaders, csvRows, jsonPayload };
}

/**
 * P0-TAX-01 / P0-TAX-01-R1 / TAX-CLASS-01: Transaction-time inclusive GST + Cess calculation
 * strictly from configured `taxSlabs`. Rejects missing/empty `taxSlabId`, empty catalog,
 * unknown/deleted slabs, and missing explicit `taxClassification` (no predefined fallbacks).
 */
export function computePosTaxBreakdown(
  lineTotal: number,
  taxSlabId: string | undefined,
  taxSlabs: AdminTaxSlab[] | undefined,
  isGstEnabled = true
): PosTaxBreakdownResult {
  const cleanId = (taxSlabId || '').trim();
  if (!isGstEnabled) {
    return {
      valid: true,
      taxSlabId: cleanId,
      taxPercent: 0,
      cessPercent: 0,
      cgstRate: 0,
      sgstRate: 0,
      cessRate: 0,
      taxRate: 0,
      taxClassification: 'NON_GST',
      cgstAmount: 0,
      sgstAmount: 0,
      cessAmount: 0,
      totalTaxAmount: 0
    };
  }
  if (!cleanId) {
    return {
      valid: false,
      error: 'Missing GST tax slab configuration on product. Assign a valid tax slab in Masters or switch to Non-GST billing.',
      taxSlabId: '',
      taxPercent: 0,
      cessPercent: 0,
      cgstRate: 0,
      sgstRate: 0,
      cessRate: 0,
      taxRate: 0,
      taxClassification: 'EXEMPT',
      cgstAmount: 0,
      sgstAmount: 0,
      cessAmount: 0,
      totalTaxAmount: 0
    };
  }
  if (!taxSlabs || taxSlabs.length === 0) {
    return {
      valid: false,
      error: `GST tax slab catalog is empty; configured slab '${cleanId}' cannot be verified for GST billing.`,
      taxSlabId: cleanId,
      taxPercent: 0,
      cessPercent: 0,
      cgstRate: 0,
      sgstRate: 0,
      cessRate: 0,
      taxRate: 0,
      taxClassification: 'EXEMPT',
      cgstAmount: 0,
      sgstAmount: 0,
      cessAmount: 0,
      totalTaxAmount: 0
    };
  }

  const upper = cleanId.toUpperCase();
  const matched = taxSlabs.find(s => s.id.trim().toUpperCase() === upper);
  if (!matched) {
    return {
      valid: false,
      error: `Unknown or deleted GST tax slab '${cleanId}' cannot be billed on a GST invoice. Update the product tax slab in Masters first.`,
      taxSlabId: cleanId,
      taxPercent: 0,
      cessPercent: 0,
      cgstRate: 0,
      sgstRate: 0,
      cessRate: 0,
      taxRate: 0,
      taxClassification: 'EXEMPT',
      cgstAmount: 0,
      sgstAmount: 0,
      cessAmount: 0,
      totalTaxAmount: 0
    };
  }

  const resolvedId = matched.id;
  const cgst = Math.max(0, Number(matched.cgst) || 0);
  const sgst = Math.max(0, Number(matched.sgst) || 0);
  const cess = Math.max(0, Number(matched.cess) || 0);
  const taxPercent = Number((cgst + sgst).toFixed(4));
  const cessPercent = Number(cess.toFixed(4));
  const totalRatePct = Number((taxPercent + cessPercent).toFixed(4));

  let taxClassification: TaxClassification;
  try {
    taxClassification = resolveTaxClassification(totalRatePct, true, matched.taxClassification);
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : `Tax slab '${resolvedId}' lacks an explicit tax classification.`,
      taxSlabId: resolvedId,
      taxPercent: 0,
      cessPercent: 0,
      cgstRate: 0,
      sgstRate: 0,
      cessRate: 0,
      taxRate: 0,
      taxClassification: 'EXEMPT',
      cgstAmount: 0,
      sgstAmount: 0,
      cessAmount: 0,
      totalTaxAmount: 0
    };
  }

  const safeLine = Number.isFinite(lineTotal) && lineTotal > 0 ? lineTotal : 0;
  if (safeLine <= 0 || totalRatePct <= 0) {
    return {
      valid: true,
      taxSlabId: resolvedId,
      taxPercent,
      cessPercent,
      cgstRate: Number(cgst.toFixed(4)),
      sgstRate: Number(sgst.toFixed(4)),
      cessRate: cessPercent,
      taxRate: totalRatePct,
      taxClassification,
      cgstAmount: 0,
      sgstAmount: 0,
      cessAmount: 0,
      totalTaxAmount: 0
    };
  }

  const taxable = safeLine / (1 + totalRatePct / 100);
  const cgstAmount = round2(taxable * (cgst / 100));
  const sgstAmount = round2(taxable * (sgst / 100));
  const cessAmount = round2(taxable * (cess / 100));
  return {
    valid: true,
    taxSlabId: resolvedId,
    taxPercent,
    cessPercent,
    cgstRate: Number(cgst.toFixed(4)),
    sgstRate: Number(sgst.toFixed(4)),
    cessRate: cessPercent,
    taxRate: totalRatePct,
    taxClassification,
    cgstAmount,
    sgstAmount,
    cessAmount,
    totalTaxAmount: round2(cgstAmount + sgstAmount + cessAmount)
  };
}

/**
 * Apportions bill-level discounts and points redemption proportionally across cart items
 * so line and bill CGST/SGST/Cess reflect the discounted transaction consideration (matching PHP).
 */
export function apportionPosInvoiceTax(
  items: CartItem[],
  discountAmount: number,
  pointsRedeemed: number,
  isGstEnabled = true
): { items: CartItem[]; taxAmount: number; cessAmount: number } {
  if (!isGstEnabled) {
    return {
      items: items.map(it => ({
        ...it,
        taxPercent: 0,
        cgstRate: 0,
        sgstRate: 0,
        cessRate: 0,
        taxRate: 0,
        taxClassification: 'NON_GST',
        taxAmount: 0,
        cgstAmount: 0,
        sgstAmount: 0,
        cessPercent: 0,
        cessAmount: 0
      })),
      taxAmount: 0,
      cessAmount: 0
    };
  }

  const grossSum = items.reduce((s, it) => s + Math.max(0, Number(it.lineValue) || 0), 0);
  const totalDisc = Math.min(grossSum, Math.max(0, round2((discountAmount || 0) + (pointsRedeemed || 0))));
  const ratio = grossSum > 0.0001 ? Math.max(0, (grossSum - totalDisc) / grossSum) : 1;

  let billTax = 0;
  let billCess = 0;
  const nextItems = items.map(it => {
    const cgstRate = it.cgstRate ?? (it.taxPercent || 0) / 2;
    const sgstRate = it.sgstRate ?? (it.taxPercent || 0) / 2;
    const cessRate = it.cessRate ?? (it.cessPercent || 0);
    const totalPct = cgstRate + sgstRate + cessRate;
    const hasRatesOrCls =
      Boolean(it.taxClassification) ||
      typeof it.cgstRate === 'number' ||
      typeof it.sgstRate === 'number' ||
      typeof it.taxPercent === 'number' ||
      typeof it.cgstAmount === 'number' ||
      typeof it.sgstAmount === 'number';
    const taxClassification = it.taxClassification ?? (totalPct > 0 ? 'TAXABLE' : undefined);
    if (!hasRatesOrCls) {
      return it;
    }
    if (totalDisc <= 0.005) {
      const cgstAmt = it.cgstAmount ?? 0;
      const sgstAmt = it.sgstAmount ?? 0;
      const cessAmt = it.cessAmount ?? 0;
      const lineTax = it.taxAmount || round2(cgstAmt + sgstAmt + cessAmt);
      billTax += lineTax;
      billCess += cessAmt;
      return {
        ...it,
        cgstRate,
        sgstRate,
        cessRate,
        taxRate: Number(totalPct.toFixed(4)),
        ...(taxClassification ? { taxClassification } : {})
      };
    }
    const netLine = round2(Math.max(0, Number(it.lineValue) || 0) * ratio);
    if (netLine <= 0 || totalPct <= 0) {
      return {
        ...it,
        cgstRate,
        sgstRate,
        cessRate,
        taxRate: Number(totalPct.toFixed(4)),
        ...(taxClassification ? { taxClassification } : {}),
        cgstAmount: 0,
        sgstAmount: 0,
        cessAmount: 0,
        taxAmount: 0
      };
    }
    const taxable = netLine / (1 + totalPct / 100);
    const cgstAmount = round2(taxable * (cgstRate / 100));
    const sgstAmount = round2(taxable * (sgstRate / 100));
    const cessAmount = round2(taxable * (cessRate / 100));
    const totalTax = round2(cgstAmount + sgstAmount + cessAmount);
    billTax += totalTax;
    billCess += cessAmount;
    return {
      ...it,
      cgstRate,
      sgstRate,
      cessRate,
      taxRate: Number(totalPct.toFixed(4)),
      taxClassification,
      cgstAmount,
      sgstAmount,
      cessAmount,
      taxAmount: totalTax
    };
  });

  return {
    items: nextItems,
    taxAmount: round2(billTax),
    cessAmount: round2(billCess)
  };
}

export function isRateBelowFloor(rate: number, floor: number): boolean {
  if (!Number.isFinite(floor) || floor <= 0) return false;
  if (!Number.isFinite(rate) || rate < 0) return true;
  // Sub-paise rates (e.g. ₹0.001/g or ₹0.005/g) must reject ₹0.00 instead of using a ₹0.009 slack.
  const tolerance = floor < 1 ? Math.min(1e-5, floor * 0.001) : 0.009;
  return rate + tolerance < floor;
}

export function computeInvoiceNetRoundOff(rawNetTotal: number): { netAmount: number; roundOff: number } {
  const safeRaw = Math.max(0, round2(rawNetTotal));
  if (safeRaw === 0) return { netAmount: 0, roundOff: 0 };
  if (safeRaw < 1) return { netAmount: safeRaw, roundOff: 0 };
  const rounded = Math.round(safeRaw);
  return {
    netAmount: rounded,
    roundOff: round2(rounded - safeRaw)
  };
}

export interface PosFinancialInputValidationParams {
  grossAmount: number;
  discountAmount: number;
  pointsRedeemed: number;
  deliveryCharge: number;
  miscAmount: number;
  paymentMode: string;
  cardSurchargePercent: number;
  cardAmount?: number;
  customerCode: string;
  customerAvailablePoints: number;
  customerExists: boolean;
  isAdmin: boolean;
  isNewBill: boolean;
  historical?: {
    discountAmount?: number;
    pointsRedeemed?: number;
    deliveryCharge?: number;
    miscAmount?: number;
    cardSurchargePercent?: number;
    paymentMode?: string;
  };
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
}

export function validatePosFinancialInputs(
  params: PosFinancialInputValidationParams
): { ok: boolean; error?: string } {
  const fields: Array<[string, number]> = [
    ['Discount amount', params.discountAmount],
    ['Loyalty points redeemed', params.pointsRedeemed],
    ['Delivery charge', params.deliveryCharge],
    ['Misc charge', params.miscAmount],
    ['Card surcharge percent', params.cardSurchargePercent]
  ];
  for (const [label, val] of fields) {
    if (!Number.isFinite(val) || val < 0) {
      return { ok: false, error: `${label} cannot be negative or invalid.` };
    }
  }
  const hasMoreThan2Dec = (n: number) => Math.abs(Math.round(n * 100) - n * 100) > 0.001;
  if (
    hasMoreThan2Dec(params.discountAmount) ||
    hasMoreThan2Dec(params.pointsRedeemed) ||
    hasMoreThan2Dec(params.deliveryCharge) ||
    hasMoreThan2Dec(params.miscAmount)
  ) {
    return { ok: false, error: 'Discount, points, delivery, and misc charges support at most 2 decimal places.' };
  }

  const grossPaise = Math.round(Math.max(0, params.grossAmount) * 100);
  const discPaise = Math.round(params.discountAmount * 100);
  const ptsPaise = Math.round(params.pointsRedeemed * 100);
  const delivPaise = Math.round(params.deliveryCharge * 100);
  const miscPaise = Math.round(params.miscAmount * 100);

  if (discPaise + ptsPaise > grossPaise) {
    return { ok: false, error: 'Discount and loyalty points redeemed cannot exceed cart items gross total.' };
  }

  const mode = String(params.paymentMode || 'CASH').toUpperCase();
  if (params.cardSurchargePercent > 0) {
    if (mode !== 'CARD' && mode !== 'SPLIT') {
      return { ok: false, error: 'Card surcharge percent is only permitted on CARD or SPLIT card payments.' };
    }
    if (mode === 'SPLIT' && Number(params.cardAmount || 0) <= 0) {
      return { ok: false, error: 'Card surcharge on SPLIT payment requires cardAmount greater than zero.' };
    }
  }

  const cfg = params.posFinancialConfig || {};
  const hist = params.historical || {};
  const oldDiscPaise = params.isNewBill ? 0 : Math.round((hist.discountAmount || 0) * 100);
  const oldPtsPaise = params.isNewBill ? 0 : Math.round((hist.pointsRedeemed || 0) * 100);
  const oldDelivPaise = params.isNewBill ? 0 : Math.round((hist.deliveryCharge || 0) * 100);
  const oldMiscPaise = params.isNewBill ? 0 : Math.round((hist.miscAmount || 0) * 100);
  const oldSurPct = params.isNewBill ? 0 : Number((hist.cardSurchargePercent || 0).toFixed(4));
  const oldMode = params.isNewBill ? '' : String(hist.paymentMode || 'CASH').toUpperCase();

  if (typeof cfg.maxDiscountPercent === 'number' && !params.isAdmin && (params.isNewBill || discPaise > oldDiscPaise)) {
    const maxDiscPct = Math.max(0, Math.min(100, cfg.maxDiscountPercent));
    const maxDiscPaise = Math.round((grossPaise * maxDiscPct) / 100) + 1;
    if (discPaise > maxDiscPaise) {
      return { ok: false, error: `Bill discount ₹${params.discountAmount.toFixed(2)} exceeds configured cashier maximum ${maxDiscPct}%.` };
    }
  }

  if (typeof cfg.maxDeliveryCharge === 'number' && !params.isAdmin && (params.isNewBill || delivPaise > oldDelivPaise)) {
    if (delivPaise > Math.round(Math.max(0, cfg.maxDeliveryCharge) * 100)) {
      return { ok: false, error: `Delivery charge ₹${params.deliveryCharge.toFixed(2)} exceeds configured maximum ₹${cfg.maxDeliveryCharge.toFixed(2)}.` };
    }
  }

  if (typeof cfg.maxMiscAmount === 'number' && !params.isAdmin && (params.isNewBill || miscPaise > oldMiscPaise)) {
    if (miscPaise > Math.round(Math.max(0, cfg.maxMiscAmount) * 100)) {
      return { ok: false, error: `Misc charge ₹${params.miscAmount.toFixed(2)} exceeds configured maximum ₹${cfg.maxMiscAmount.toFixed(2)}.` };
    }
  }

  const surchargeChangedOrNewCard =
    params.isNewBill ||
    Math.abs(params.cardSurchargePercent - oldSurPct) > 0.0001 ||
    (mode === 'CARD' && oldMode !== 'CARD');
  if (surchargeChangedOrNewCard) {
    if (cfg.lockCardSurcharge && typeof cfg.cardSurchargePercent === 'number' && !params.isAdmin && mode === 'CARD') {
      const expected = Number(Math.max(0, cfg.cardSurchargePercent).toFixed(4));
      if (Math.abs(params.cardSurchargePercent - expected) > 0.0001) {
        return { ok: false, error: `Card surcharge ${params.cardSurchargePercent.toFixed(2)}% does not match configured terminal surcharge ${expected.toFixed(2)}%.` };
      }
    }
    if (typeof cfg.maxCardSurchargePercent === 'number' && !params.isAdmin) {
      const maxSur = Math.max(0, Math.min(100, cfg.maxCardSurchargePercent));
      if (params.cardSurchargePercent > maxSur + 0.0001) {
        return { ok: false, error: `Card surcharge ${params.cardSurchargePercent.toFixed(2)}% exceeds configured maximum ${maxSur.toFixed(2)}%.` };
      }
    }
  }

  const pointValue = typeof cfg.loyaltyPointValue === 'number' && cfg.loyaltyPointValue > 0 ? cfg.loyaltyPointValue : 1;
  const newPtsNeeded = params.pointsRedeemed > 0 ? round2(params.pointsRedeemed / pointValue) : 0;
  const oldPtsNeeded = (hist.pointsRedeemed || 0) > 0 ? round2((hist.pointsRedeemed || 0) / pointValue) : 0;
  const addPtsNeeded = round2(newPtsNeeded - oldPtsNeeded);

  if (params.pointsRedeemed > 0 && (params.isNewBill || ptsPaise > oldPtsPaise)) {
    const custCode = String(params.customerCode || 'F1').trim().toUpperCase();
    if (!custCode || custCode === 'F1') {
      return { ok: false, error: 'Walk-In customer (F1) cannot redeem loyalty points.' };
    }
    if (!params.customerExists) {
      return { ok: false, error: `Customer '${custCode}' not found for loyalty point redemption.` };
    }
    if (cfg.loyaltyEnabled === false) {
      return { ok: false, error: 'Loyalty point redemption is currently disabled by Admin settings.' };
    }
    if (Math.round(addPtsNeeded * 100) > Math.round(Math.max(0, params.customerAvailablePoints) * 100)) {
      return { ok: false, error: `Loyalty points redeemed (${addPtsNeeded.toFixed(2)} pts) exceed available balance (${params.customerAvailablePoints.toFixed(2)} pts).` };
    }
  }

  return { ok: true };
}

export function computeInvoiceSurchargeBreakdown(
  preSurchargeRaw: number,
  surchargePercent: number
): { preSurchargeNet: number; surchargeAmount: number; netAmount: number; roundOff: number } {
  const safeRaw = Math.max(0, round2(preSurchargeRaw));
  const preRound = computeInvoiceNetRoundOff(safeRaw);
  const cleanPct = Number.isFinite(surchargePercent) && surchargePercent > 0 ? surchargePercent : 0;
  if (cleanPct <= 0 || preRound.netAmount <= 0) {
    return {
      preSurchargeNet: preRound.netAmount,
      surchargeAmount: 0,
      netAmount: preRound.netAmount,
      roundOff: preRound.roundOff
    };
  }
  const surchargeAmount = round2((preRound.netAmount * cleanPct) / 100);
  const finalRound = computeInvoiceNetRoundOff(safeRaw + surchargeAmount);
  return {
    preSurchargeNet: preRound.netAmount,
    surchargeAmount,
    netAmount: finalRound.netAmount,
    roundOff: finalRound.roundOff
  };
}

export function getTodayIstIso(now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function normalizeStr(v?: string): string {
  return (v || '').trim().toLowerCase();
}

function compactSearchStr(v: string): string {
  return v.replace(/[\s\-_./]+/g, '');
}

export interface PosProductSearchEntry {
  prod: Product;
  code: string;
  compactCode: string;
  barcode: string;
  name: string;
  compactName: string;
  tamil: string;
  compactTamil: string;
  vLabel: string;
  compactVLabel: string;
  extraBarcodes: string[];
  idx: number;
}

export interface PosProductSearchIndex {
  entries: PosProductSearchEntry[];
  exactCodeMap: Map<string, Product>;
  exactBarcodeMap: Map<string, Product>;
  exactExtraBarcodeMap: Map<string, Product>;
  exactNameMap: Map<string, Product>;
}

/**
 * Builds a pre-normalized O(1) lookup and fast scan index for POS product search
 * so 10,000+ SKU catalogues remain responsive during barcode scans and keystrokes.
 */
export function buildPosProductSearchIndex(products: Product[]): PosProductSearchIndex {
  const entries: PosProductSearchEntry[] = new Array(products.length);
  const exactCodeMap = new Map<string, Product>();
  const exactBarcodeMap = new Map<string, Product>();
  const exactExtraBarcodeMap = new Map<string, Product>();
  const exactNameMap = new Map<string, Product>();

  for (let idx = 0; idx < products.length; idx++) {
    const prod = products[idx];
    const code = normalizeStr(prod.code);
    const barcode = normalizeStr(prod.barcode);
    const name = normalizeStr(prod.name);
    const tamil = normalizeStr(prod.tamilName);
    const vLabel = normalizeStr(prod.variantLabel);
    const extraBarcodes = (prod.extraBarcodes || []).map(eb => normalizeStr(eb.barcode)).filter(Boolean);

    entries[idx] = {
      prod,
      code,
      compactCode: compactSearchStr(code),
      barcode,
      name,
      compactName: compactSearchStr(name),
      tamil,
      compactTamil: compactSearchStr(tamil),
      vLabel,
      compactVLabel: compactSearchStr(vLabel),
      extraBarcodes,
      idx
    };

    if (code && !exactCodeMap.has(code)) exactCodeMap.set(code, prod);
    if (barcode && !exactBarcodeMap.has(barcode)) exactBarcodeMap.set(barcode, prod);
    for (const eb of extraBarcodes) {
      if (!exactExtraBarcodeMap.has(eb)) exactExtraBarcodeMap.set(eb, prod);
    }
    if (name && !exactNameMap.has(name)) exactNameMap.set(name, prod);
  }

  return { entries, exactCodeMap, exactBarcodeMap, exactExtraBarcodeMap, exactNameMap };
}

/**
 * Fast indexed ranking & filtering capped cleanly (default 80 rows) to prevent DOM lag on large catalogues.
 * When allowBarcodeLookup is false (BCODE unchecked), excludes barcode & extraBarcodes matching.
 */
export function filterAndRankPosProductsIndexed(
  index: PosProductSearchIndex,
  rawQuery: string,
  limit = 80,
  options: { allowBarcodeLookup?: boolean; includeBarcode?: boolean } = {}
): Product[] {
  const query = normalizeStr(rawQuery);
  if (!query) return [];
  const compactQuery = compactSearchStr(query);
  const allowBarcode = options.allowBarcodeLookup !== false && options.includeBarcode !== false;

  const tier0: Product[] = [];
  const tier1: Product[] = [];
  const tier2: Product[] = [];
  const tier3: Product[] = [];
  const entries = index.entries;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.code === query || (allowBarcode && e.barcode === query)) {
      tier0.push(e.prod);
    } else if (allowBarcode && e.extraBarcodes.some(eb => eb === query)) {
      tier1.push(e.prod);
    } else if (
      e.code.startsWith(query) ||
      (allowBarcode && e.barcode.startsWith(query)) ||
      e.vLabel.startsWith(query) ||
      e.name.startsWith(query)
    ) {
      if (tier2.length < limit) tier2.push(e.prod);
    } else if (
      tier0.length + tier1.length + tier2.length + tier3.length < limit &&
      (e.code.includes(query) ||
        (allowBarcode && e.barcode.includes(query)) ||
        e.name.includes(query) ||
        e.tamil.includes(query) ||
        e.vLabel.includes(query) ||
        (compactQuery.length > 0 &&
          (e.compactName.includes(compactQuery) ||
            e.compactVLabel.includes(compactQuery) ||
            e.compactTamil.includes(compactQuery) ||
            e.compactCode.includes(compactQuery))) ||
        (allowBarcode && e.extraBarcodes.some(eb => eb.includes(query))))
    ) {
      tier3.push(e.prod);
    }
  }

  const combined = tier0.concat(tier1, tier2, tier3);
  return combined.length > limit ? combined.slice(0, limit) : combined;
}

/**
 * O(1) indexed direct product lookup by code, optional barcode/extraBarcodes, or exact name.
 */
export function findDirectPosProductMatchIndexed(
  index: PosProductSearchIndex,
  rawScan: string,
  entryName?: string,
  options: { allowBarcodeLookup?: boolean; includeBarcode?: boolean } = {}
): Product | undefined {
  const allowBarcode = options.allowBarcodeLookup !== false && options.includeBarcode !== false;
  const qScan = normalizeStr(rawScan);
  if (qScan) {
    const hit =
      index.exactCodeMap.get(qScan) ||
      (allowBarcode ? index.exactBarcodeMap.get(qScan) || index.exactExtraBarcodeMap.get(qScan) : undefined);
    if (hit) return hit;
  }
  const qName = normalizeStr(entryName);
  if (qName) {
    return index.exactNameMap.get(qName);
  }
  return undefined;
}

/**
 * Ranks & filters POS products case-insensitively so exact code/barcode matches
 * always rank first ahead of prefix or substring matches (e.g. "101" before "1010").
 */
export function filterAndRankPosProducts(
  products: Product[],
  rawQuery: string,
  opts?: { includeBarcode?: boolean }
): Product[] {
  const includeBarcode = opts?.includeBarcode ?? true;
  const query = normalizeStr(rawQuery);
  if (!query) return [];
  const compactQuery = compactSearchStr(query);

  const scored: { prod: Product; score: number; idx: number }[] = [];
  for (let idx = 0; idx < products.length; idx++) {
    const p = products[idx];
    const code = normalizeStr(p.code);
    const barcode = includeBarcode ? normalizeStr(p.barcode) : '';
    const name = normalizeStr(p.name);
    const tamil = normalizeStr(p.tamilName);
    const vLabel = normalizeStr(p.variantLabel);
    const extraMatch = includeBarcode && (p.extraBarcodes || []).some(eb => normalizeStr(eb.barcode) === query);
    const extraSubMatch = includeBarcode && (p.extraBarcodes || []).some(eb => normalizeStr(eb.barcode).includes(query));

    let score = -1;
    if (code === query || (includeBarcode && barcode === query)) {
      score = 0;
    } else if (extraMatch) {
      score = 1;
    } else if (code.startsWith(query) || (includeBarcode && barcode.startsWith(query)) || vLabel.startsWith(query) || name.startsWith(query)) {
      score = 2;
    } else if (
      code.includes(query) ||
      (includeBarcode && barcode.includes(query)) ||
      name.includes(query) ||
      tamil.includes(query) ||
      vLabel.includes(query) ||
      (compactQuery.length > 0 &&
        (compactSearchStr(name).includes(compactQuery) ||
          compactSearchStr(vLabel).includes(compactQuery) ||
          compactSearchStr(tamil).includes(compactQuery) ||
          compactSearchStr(code).includes(compactQuery))) ||
      extraSubMatch
    ) {
      score = 3;
    }

    if (score >= 0) {
      scored.push({ prod: p, score, idx });
    }
  }

  scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.idx - b.idx));
  return scored.map(s => s.prod);
}

/**
 * Case-insensitive direct product lookup by scanned barcode, code, extraBarcodes, or exact name.
 */
export function findDirectPosProductMatch(
  products: Product[],
  rawScan: string,
  entryName?: string,
  opts?: { includeBarcode?: boolean }
): Product | undefined {
  const includeBarcode = opts?.includeBarcode ?? true;
  const qScan = normalizeStr(rawScan);
  const qName = normalizeStr(entryName);
  if (qScan) {
    const byExact = products.find(
      p =>
        normalizeStr(p.code) === qScan ||
        (includeBarcode &&
          (normalizeStr(p.barcode) === qScan ||
            (p.extraBarcodes || []).some(eb => normalizeStr(eb.barcode) === qScan)))
    );
    if (byExact) return byExact;
  }
  if (qName) {
    return products.find(p => normalizeStr(p.name) === qName);
  }
  return undefined;
}

export function computeInclusiveTaxAmount(lineTotal: number, taxPercent: number): number {
  if (!Number.isFinite(lineTotal) || lineTotal <= 0 || !Number.isFinite(taxPercent) || taxPercent <= 0) {
    return 0;
  }
  return round2(lineTotal - lineTotal / (1 + taxPercent / 100));
}

/**
 * Resolves a weighing scale barcode (20/21/22/27/28/29...) against visible POS items,
 * or falls back to an active weight-compatible Sub-Master when the Parent Master is hidden.
 */
export function findScaleBarcodeProductMatch(
  rawScan: string,
  posProducts: Product[],
  adminProducts: AdminProduct[],
  baseUnits?: UomDefinitionLike[]
): { prod: Product; qty: number; mrp?: number } | null {
  const scaleData = decodeScaleBarcode(rawScan);
  if (!scaleData) return null;

  const targetCode = normalizeStr(scaleData.itemCode);
  const trimmedCode = String(Number(scaleData.itemCode) || '').toLowerCase();

  let targetProd = posProducts.find(
    p =>
      normalizeStr(p.code) === targetCode ||
      normalizeStr(p.code) === trimmedCode ||
      normalizeStr(p.barcode) === targetCode
  );

  if (!targetProd) {
    // Parent Master may be hidden in POS because it has active Sub-Masters; locate its primary weight Sub-Master
    const parent = adminProducts.find(
      p =>
        normalizeStr(p.code) === targetCode ||
        normalizeStr(p.code) === trimmedCode ||
        normalizeStr(p.barcode) === targetCode
    );
    if (parent) {
      const subItems = posProducts.filter(p => p.baseProductId === parent.id);
      targetProd =
        subItems.find(
          sp =>
            getUomFamily(sp.unit, baseUnits, parent.baseUnitId, parent.unit) === 'weight' &&
            Math.abs((sp.factorToBase || 1) - 1) < 0.001
        ) ||
        subItems.find(sp => getCanonicalUnitToken(sp.unit, baseUnits, parent.baseUnitId, parent.unit) === 'kg') ||
        subItems[0];
    }
  }

  if (!targetProd) return null;
  const activeRate = targetProd.rate;
  const parentRef = adminProducts.find(p => p.id === (targetProd?.baseProductId || targetProd?.id));
  const canonUnit = getCanonicalUnitToken(
    targetProd.unit,
    baseUnits,
    parentRef?.baseUnitId || targetProd.baseUnitId,
    parentRef?.unit || targetProd.masterUnit || targetProd.unit
  );
  let qty = 1;
  if (scaleData.weightKg !== undefined) {
    if (canonUnit === 'g' || canonUnit === 'gram' || canonUnit === 'grams') {
      qty = Number((scaleData.weightKg * 1000).toFixed(0));
    } else if ((targetProd.factorToBase || 1) > 0 && canonUnit === 'kg') {
      qty = scaleData.weightKg;
    } else {
      qty = Number((scaleData.weightKg / Math.max(1e-6, targetProd.factorToBase || 1)).toFixed(3));
    }
  } else if (scaleData.embeddedPrice !== undefined && activeRate > 0) {
    qty = Number((scaleData.embeddedPrice / activeRate).toFixed(3));
  }
  return { prod: targetProd, qty: Math.max(0.001, qty) };
}

/**
 * Resolves the POS rate and tier floor cleanly:
 * - Rate 1 (RRate) uses Retail/Shop rate with Retail HQ floor (cannot undercut HQ Retail to Wholesale without F5)
 * - Rate 2 (SRate) uses Branch rate with Branch/Min floor
 * - Rate 3 (WRate) uses Wholesale rate with Min positive tier floor
 */
export function resolvePosRateAndFloorForTier(prod: Product, rateType: string): {
  rate: number;
  floor: number;
} {
  const minFloor = prod.hqBaseRate ?? prod.rate;
  if (rateType.includes('3') && prod.wholesaleRate && prod.wholesaleRate > 0) {
    return {
      rate: Math.max(minFloor, prod.wholesaleRate),
      floor: minFloor
    };
  }
  if (rateType.includes('2') && prod.branchRate && prod.branchRate > 0) {
    const branchFloor = Math.min(prod.rate, Math.max(minFloor, prod.branchRate));
    return {
      rate: Math.max(minFloor, prod.branchRate),
      floor: branchFloor
    };
  }
  // In 1 RRate: respect HQ Retail Rate (or matching Sub-Master HQ Retail) when Shop override is higher
  let retailHqFloor = minFloor;
  if (prod.variantId && prod.variants) {
    const mv = prod.variants.find(v => v.id === prod.variantId);
    if (mv && mv.hqBaseRate && mv.hqBaseRate > 0) {
      retailHqFloor = mv.hqBaseRate;
    }
  } else if (prod.rate > 0) {
    retailHqFloor = Math.max(minFloor, Math.min(prod.rate, retailHqFloor === minFloor ? minFloor : prod.rate));
  }
  return {
    rate: prod.rate,
    floor: retailHqFloor
  };
}

/**
 * Re-computes rate, MRP, GST, and base floor when switching entry Unit dropdown in POS,
 * preserving Shop-Wise Overrides (shopRates) and multi-tier Rate Types (1/2/3).
 */
export function computePosUnitChangeQuote(params: {
  selectedProduct: Product;
  newUnit: string;
  rateType: string;
  adminProducts: AdminProduct[];
  shopId?: string;
  baseUnits?: UomDefinitionLike[];
  getTaxPercentFromSlab?: (taxSlabId?: string) => number;
}): {
  rate: number;
  mrp: number;
  taxPct: number;
  floor: number;
  factor: number;
} {
  const { selectedProduct, newUnit, rateType, adminProducts, shopId, baseUnits } = params;
  const getTaxPct = params.getTaxPercentFromSlab ?? (() => 0);

  if (newUnit === '__variant__' && selectedProduct.variantId) {
    const { rate, floor } = resolvePosRateAndFloorForTier(selectedProduct, rateType);
    return {
      rate,
      mrp: selectedProduct.mrp,
      taxPct: getTaxPct(selectedProduct.taxSlabId),
      floor,
      factor: selectedProduct.factorToBase || 1
    };
  }

  const adminParent = adminProducts.find(
    x => x.id === (selectedProduct.baseProductId || selectedProduct.id)
  );
  const baseMasterUnit = selectedProduct.masterUnit || adminParent?.unit || selectedProduct.unit;
  const baseMasterUnitId = adminParent?.baseUnitId || selectedProduct.baseUnitId;
  const baseMasterBox = selectedProduct.boxSize || adminParent?.boxSize || 1;
  const basePackContentUnit = adminParent?.packContentUnit || selectedProduct.packContentUnit;
  const ratio = getUnitFactorRatio(newUnit, baseMasterUnit, baseMasterBox, baseUnits, baseMasterUnitId, basePackContentUnit);
  const factor = ratio.factor;
  const newUnitCanon = getCanonicalUnitToken(newUnit, baseUnits, baseMasterUnitId, baseMasterUnit);

  // Prefer pre-resolved shopRates from selectedProduct.variants first!
  const resolvedPosVariant = selectedProduct.variants?.find(
    v =>
      v.stockMode !== 'independent' &&
      (v.unit.toLowerCase() === newUnit.toLowerCase() ||
        getCanonicalUnitToken(v.unit, baseUnits, baseMasterUnitId, baseMasterUnit) === newUnitCanon) &&
      Math.abs((v.factorToBase || 1) - factor) < 0.001
  );

  if (resolvedPosVariant) {
    let nextRate = resolvedPosVariant.rate;
    const minVarFloor = Math.min(
      ...[resolvedPosVariant.hqBaseRate || resolvedPosVariant.rate, resolvedPosVariant.branchRate, resolvedPosVariant.wholesaleRate]
        .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
    );
    if (rateType.includes('3') && resolvedPosVariant.wholesaleRate && resolvedPosVariant.wholesaleRate > 0) {
      nextRate = resolvedPosVariant.wholesaleRate;
    } else if (rateType.includes('2') && resolvedPosVariant.branchRate && resolvedPosVariant.branchRate > 0) {
      nextRate = resolvedPosVariant.branchRate;
    }
    const nextFloor = rateType.includes('1')
      ? (resolvedPosVariant.hqBaseRate || resolvedPosVariant.rate)
      : minVarFloor;
    return {
      rate: roundRate6(nextRate),
      mrp: roundRate6(resolvedPosVariant.mrp || nextRate),
      taxPct: getTaxPct(resolvedPosVariant.taxSlabId || selectedProduct.taxSlabId),
      floor: roundRate6(nextFloor),
      factor
    };
  }

  // Fallback to Master compatibility pricing scaled rationally by num/den (respecting shopRates on __base__)
  let baseRateSource = adminParent?.rate ?? selectedProduct.rate;
  if (adminParent) {
    const activeShopId = shopId || 'shop-1';
    const shopBaseOverride = adminParent.shopRates?.[activeShopId]?.['__base__'];
    const retailBase = shopBaseOverride && shopBaseOverride >= adminParent.rate ? shopBaseOverride : adminParent.rate;
    if (rateType.includes('3') && adminParent.wholesaleRate && adminParent.wholesaleRate > 0) {
      baseRateSource = adminParent.wholesaleRate;
    } else if (rateType.includes('2') && adminParent.branchRate && adminParent.branchRate > 0) {
      baseRateSource = adminParent.branchRate;
    } else {
      baseRateSource = retailBase;
    }
  } else {
    baseRateSource = resolvePosRateAndFloorForTier(selectedProduct, rateType).rate / Math.max(1e-6, selectedProduct.factorToBase || 1);
  }

  const baseMrpSource = adminParent?.mrp || (selectedProduct.mrp / Math.max(1e-6, selectedProduct.factorToBase || 1));
  const scaledRate = roundRate6((baseRateSource * ratio.num) / ratio.den);
  const scaledMrp = roundRate6((baseMrpSource * ratio.num) / ratio.den);

  // Floor scaled rationally in Master's unit (never collapsing ₹1/Kg -> ₹0.00/g)
  const parentMinCandidates = adminParent
    ? [adminParent.rate, adminParent.branchRate, adminParent.wholesaleRate].filter(
        (n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
      )
    : [];
  const parentMinBase =
    parentMinCandidates.length > 0
      ? (rateType.includes('1') ? (adminParent?.rate || baseRateSource) : Math.min(...parentMinCandidates))
      : baseRateSource;

  return {
    rate: scaledRate,
    mrp: scaledMrp,
    taxPct: getTaxPct(adminParent?.taxSlabId || selectedProduct.taxSlabId),
    floor: roundRate6((parentMinBase * ratio.num) / ratio.den),
    factor
  };
}

/**
 * Evaluates active retail schemes across both Sub-Master codes and their Parent Master codes,
 * honoring optional validFrom/validTo dates.
 */
export function applyActiveOfferWithSubMasters(params: {
  prod: Product;
  qty: number;
  rate: number;
  schemes: RetailSchemeRule[];
  adminProducts: AdminProduct[];
  todayIso?: string;
  factorToBase?: number;
  sellingUnit?: string;
}): { lineVal: number; promoNote?: string } {
  const { prod, qty, rate, schemes, adminProducts } = params;
  let lineVal = computePosLineTotal(qty, rate);
  let promoNote: string | undefined;
  const today = params.todayIso || getTodayIstIso();

  const parentProd = adminProducts.find(
    ap => ap.id === (prod.baseProductId || prod.id) || ap.code === prod.code
  );
  const prodCategory = parentProd?.category || '';
  const prodCodeUpper = (prod.code || '').trim().toUpperCase();
  const parentCodeUpper = (parentProd?.code || '').trim().toUpperCase();
  const matchCodes = new Set(
    [prodCodeUpper, parentCodeUpper].filter((c): c is string => Boolean(c))
  );

  // When a weighted item (e.g. Kg product) is billed in a smaller sub-unit (e.g. g)
  // while the BUY_X_GET_Y scheme targets the parent SKU, normalize qty to parent's base unit
  // so 250g of ₹1/Kg does NOT earn 83g free on a "Buy 2 Get 1" scheme.
  const baseUnitNorm = (prod.masterUnit || parentProd?.unit || prod.unit || '').trim().toLowerCase();
  const sellUnitNorm = (params.sellingUnit || prod.unit || '').trim().toLowerCase();
  const unitFactor = params.factorToBase && params.factorToBase > 0 ? params.factorToBase : 1;

  for (const s of schemes || []) {
    if (!s.active) continue;
    if (s.validFrom && today < s.validFrom) continue;
    if (s.validTo && today > s.validTo) continue;

    const sCode = (s.productCode || '').trim().toUpperCase();
    if (s.type === 'BUY_X_GET_Y' && matchCodes.has(sCode)) {
      const buy = Math.max(1, s.buyQty || 2);
      const free = Math.max(1, s.freeQty || 1);
      const targetsParentOnly = Boolean(parentProd && sCode === parentCodeUpper && sCode !== prodCodeUpper);
      const switchedSubUnit = Boolean(baseUnitNorm && sellUnitNorm && sellUnitNorm !== baseUnitNorm && !prod.variantId);
      const schemeQty = targetsParentOnly || switchedSubUnit ? qty * unitFactor : qty;
      const freePackCount = Math.floor((schemeQty + 1e-9) / (buy + free)) * free;
      if (freePackCount > 0) {
        const freeInSoldUnit = targetsParentOnly || switchedSubUnit ? freePackCount / unitFactor : freePackCount;
        lineVal = Math.max(0, round2((qty - freeInSoldUnit) * rate));
        promoNote = `${s.name} (-${freePackCount} free)`;
        break;
      }
    } else if (s.type === 'MIN_QTY_DISCOUNT' && matchCodes.has(sCode)) {
      const targetsParentOnly = Boolean(parentProd && sCode === parentCodeUpper && sCode !== prodCodeUpper);
      const switchedSubUnit = Boolean(baseUnitNorm && sellUnitNorm && sellUnitNorm !== baseUnitNorm && !prod.variantId);
      const schemeQty = targetsParentOnly || switchedSubUnit ? qty * unitFactor : qty;
      if (schemeQty >= (s.buyQty || 2)) {
        const pct = Math.min(100, Math.max(0, s.discountPct || 0));
        if (pct > 0) {
          lineVal = round2(lineVal * (1 - pct / 100));
          promoNote = `${s.name} (-${pct}%)`;
          break;
        }
      }
    } else if (
      s.type === 'CATEGORY_PCT' &&
      s.category &&
      prodCategory &&
      s.category.toLowerCase() === prodCategory.toLowerCase()
    ) {
      const pct = Math.min(100, Math.max(0, s.discountPct || 0));
      if (pct > 0) {
        lineVal = round2(lineVal * (1 - pct / 100));
        promoNote = `${s.name} (-${pct}%)`;
        break;
      }
    }
  }

  return { lineVal, promoNote };
}

export interface StockCheckResult {
  ok: boolean;
  reason?: 'NOT_ALLOCATED' | 'OUT_OF_STOCK' | 'EXCEEDS_POOL';
  availableMasterStock: number;
  hqStock: number;
  requestedBaseQty: number;
  masterUnit: string;
  productName: string;
}

/**
 * Strictly checks cumulative base-unit consumption across all cart lines sharing the same
 * Parent Master (e.g. Box + Piece on one bill) against Shop Assigned Stock (plus any prior
 * qty from the bill currently being edited). Never allows silent 0-stock billing.
 */
export function checkCumulativeCartMasterStock(params: {
  products: Product[];
  cartItems: CartItem[];
  candidateProd: Product;
  nextLineBaseQty: number;
  editingOriginalInv?: Invoice | null;
  replaceRowIdx?: number;
  adminProducts?: AdminProduct[];
}): StockCheckResult {
  const { products, cartItems, candidateProd, nextLineBaseQty, editingOriginalInv, replaceRowIdx, adminProducts } = params;
  const masterId = candidateProd.baseProductId || candidateProd.id;
  const livePosEntry = products.find(p => (p.baseProductId || p.id) === masterId) || candidateProd;
  const adminParent = adminProducts?.find(p => p.id === masterId);
  const shopPool = livePosEntry.masterStock ?? candidateProd.masterStock ?? candidateProd.currentStock ?? 0;
  const hqStock = adminParent?.centralStock ?? 0;
  const masterUnit = livePosEntry.masterUnit || candidateProd.masterUnit || candidateProd.unit;
  const productName = adminParent?.name || candidateProd.name;

  const priorBillQty = (editingOriginalInv?.items || []).reduce((sum, it) => {
    const itMaster = it.product.baseProductId || it.product.id;
    if (itMaster !== masterId) return sum;
    return sum + (it.baseQtyDeducted ?? Number((it.quantity * (it.factorToBase || it.product.factorToBase || 1)).toFixed(3)));
  }, 0);

  const availablePool = Math.max(0, Number((shopPool + priorBillQty).toFixed(3)));

  const cartExistingQty = cartItems.reduce((sum, it, idx) => {
    if (replaceRowIdx !== undefined && idx === replaceRowIdx) return sum;
    const itMaster = it.product.baseProductId || it.product.id;
    if (itMaster !== masterId) return sum;
    return sum + (it.baseQtyDeducted ?? Number((it.quantity * (it.factorToBase || it.product.factorToBase || 1)).toFixed(3)));
  }, 0);

  const requestedBaseQty = Number((cartExistingQty + nextLineBaseQty).toFixed(3));
  const ok = availablePool > 0 && requestedBaseQty <= availablePool + 0.0005;
  const reason: StockCheckResult['reason'] = ok
    ? undefined
    : availablePool <= 0 && hqStock > 0
      ? 'NOT_ALLOCATED'
      : availablePool <= 0
        ? 'OUT_OF_STOCK'
        : 'EXCEEDS_POOL';

  return {
    ok,
    reason,
    availableMasterStock: availablePool,
    hqStock,
    requestedBaseQty,
    masterUnit,
    productName
  };
}

/**
 * Validates every item in the full cart before saving/finalizing an invoice.
 */
export function validateEntireCartStrictStock(params: {
  products: Product[];
  cartItems: CartItem[];
  editingOriginalInv?: Invoice | null;
  adminProducts?: AdminProduct[];
}): StockCheckResult | null {
  const checkedMasters = new Set<string>();
  for (const item of params.cartItems) {
    const masterId = item.product.baseProductId || item.product.id;
    if (checkedMasters.has(masterId)) continue;
    checkedMasters.add(masterId);
    const res = checkCumulativeCartMasterStock({
      products: params.products,
      cartItems: params.cartItems,
      candidateProd: item.product,
      nextLineBaseQty: 0,
      editingOriginalInv: params.editingOriginalInv,
      adminProducts: params.adminProducts
    });
    if (!res.ok) return res;
  }
  return null;
}

export function formatStrictStockBlockMessage(
  res: StockCheckResult,
  shopCode = 'this shop',
  isEnglishOnly = true
): string {
  if (!isEnglishOnly) {
    if (res.reason === 'NOT_ALLOCATED') {
      return `${res.productName}: ${shopCode} கடையில் இருப்பு ஒதுக்கப்படவில்லை (தலைமை கிடங்கில் ${res.hqStock} ${res.masterUnit} உள்ளது). முதலில் Inventory பகுதியில் இருந்து இருப்பு ஒதுக்கவும்.`;
    }
    if (res.reason === 'OUT_OF_STOCK') {
      return `${res.productName}: ${shopCode} கடையில் இருப்பு இல்லை (0 ${res.masterUnit}). முதலில் கொள்முதல் / இருப்பு சேர்க்கவும்.`;
    }
    return `போதுமான கடை இருப்பு இல்லை! கோரப்பட்டது: ${res.requestedBaseQty} ${res.masterUnit}, உள்ள இருப்பு: ${res.availableMasterStock} ${res.masterUnit}.`;
  }
  if (res.reason === 'NOT_ALLOCATED') {
    return `${res.productName} has 0 stock assigned to ${shopCode}! HQ Warehouse holds ${res.hqStock} ${res.masterUnit}. Allocate stock to ${shopCode} in Admin -> Inventory before billing.`;
  }
  if (res.reason === 'OUT_OF_STOCK') {
    return `${res.productName} is Out of Stock in ${shopCode} (0 ${res.masterUnit}). Record a Purchase Inward or Opening Stock first.`;
  }
  return `Insufficient Shop Stock! Requested ${res.requestedBaseQty} ${res.masterUnit} exceeds available ${shopCode} pool (${res.availableMasterStock} ${res.masterUnit}).`;
}

/**
 * CR-02-03: Prints the saved product description captured on the line item as-is
 * without translation, Tamil-only extraction, or duplicate text concatenation.
 */
export function formatReceiptLineDescription(item: Pick<CartItem, 'product'> & { savedDescription?: string }): string {
  return String(item.savedDescription ?? item.product?.name ?? '').trim();
}

function roundQty3(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000 + 1e-9) / 1000;
}

/**
 * CR-02-09: Finds an existing cart row eligible for merging only when product,
 * variant, unit, conversion factor, rate, cost basis, offer/promo treatment, and
 * GST attributes all match identically.
 */
export function findMatchingCartLineIndex(
  cartItems: CartItem[],
  candidate: CartItem,
  adminProducts?: AdminProduct[]
): number {
  const candMasterId = candidate.product.baseProductId || candidate.product.id;
  const candVariantId = candidate.product.variantId || '';
  const candUnit = normalizeStr(candidate.unit || candidate.product.unit);
  const candFactor = Number(candidate.factorToBase ?? 1);
  const candRate = roundRate6(candidate.rate);
  const candHqFloor = roundRate6(candidate.hqBaseRate ?? 0);
  const candMasterProd = adminProducts?.find(p => p.id === candMasterId);
  const candCost = Number(candMasterProd?.purchasePrice ?? 0) * candFactor;
  const candSlab = normalizeStr(candidate.taxSlabId);
  const candClass = candidate.taxClassification || '';
  const candPromo = (candidate.promoNote || '').trim();

  return cartItems.findIndex(existing => {
    const exMasterId = existing.product.baseProductId || existing.product.id;
    if (existing.product.id !== candidate.product.id || exMasterId !== candMasterId) return false;
    if ((existing.product.variantId || '') !== candVariantId) return false;
    if (normalizeStr(existing.unit || existing.product.unit) !== candUnit) return false;
    const exFactor = Number(existing.factorToBase ?? 1);
    if (Math.abs(exFactor - candFactor) >= 1e-8) return false;
    if (Math.abs(roundRate6(existing.rate) - candRate) >= 1e-6) return false;
    if (Math.abs(roundRate6(existing.hqBaseRate ?? 0) - candHqFloor) >= 1e-6) return false;
    const exMasterProd = adminProducts?.find(p => p.id === exMasterId);
    const exCost = Number(exMasterProd?.purchasePrice ?? 0) * exFactor;
    if (Math.abs(exCost - candCost) >= 1e-6) return false;
    if (normalizeStr(existing.taxSlabId) !== candSlab) return false;
    if ((existing.taxClassification || '') !== candClass) return false;
    if (Math.abs((existing.taxPercent || 0) - (candidate.taxPercent || 0)) >= 0.001) return false;
    if (Math.abs((existing.cgstRate ?? 0) - (candidate.cgstRate ?? 0)) >= 0.001) return false;
    if (Math.abs((existing.sgstRate ?? 0) - (candidate.sgstRate ?? 0)) >= 0.001) return false;
    if (Math.abs((existing.cessRate ?? 0) - (candidate.cessRate ?? 0)) >= 0.001) return false;
    if (Math.abs((existing.additionalCess || 0) - (candidate.additionalCess || 0)) >= 0.005) return false;
    if ((existing.promoNote || '').trim() !== candPromo) return false;
    if (candidate.product.name.trim() !== existing.product.name.trim()) return false;
    return true;
  });
}

/**
 * CR-02-09: Merges identical lines into an existing row (preserving weighted/3-decimal
 * quantity precision and verifying offer/tax equivalence) or appends a new row.
 */
export function mergeOrAppendCartItem(params: {
  cartItems: CartItem[];
  candidate: CartItem;
  isGstEnabled: boolean;
  taxSlabs?: AdminTaxSlab[];
  schemes?: RetailSchemeRule[];
  adminProducts?: AdminProduct[];
}): { cartItems: CartItem[]; rowIndex: number; merged: boolean } {
  const { cartItems, candidate, isGstEnabled, taxSlabs = [], schemes = [], adminProducts = [] } = params;
  const matchIdx = findMatchingCartLineIndex(cartItems, candidate, adminProducts);
  if (matchIdx < 0) {
    const next = [...cartItems, { ...candidate, serialNo: cartItems.length + 1 }];
    return { cartItems: next, rowIndex: next.length - 1, merged: false };
  }

  const existing = cartItems[matchIdx];
  const mergedQty = roundQty3(existing.quantity + candidate.quantity);
  const mergedBaseQty = roundQty3((existing.baseQtyDeducted ?? 0) + (candidate.baseQtyDeducted ?? 0));
  const sellingUnit = existing.unit || existing.product.unit;

  const offerEval =
    schemes.length > 0 && adminProducts.length > 0
      ? applyActiveOfferWithSubMasters({
          prod: existing.product,
          qty: mergedQty,
          rate: existing.rate,
          schemes,
          adminProducts,
          factorToBase: existing.factorToBase,
          sellingUnit
        })
      : { lineVal: computePosLineTotal(mergedQty, existing.rate), promoNote: existing.promoNote };

  // Keep rows separate if combining quantities triggers a different offer/discount outcome
  const mergedPromo = (offerEval.promoNote || '').trim();
  const basePromo = (existing.promoNote || '').trim();
  const expectedAdditiveVal = round2(existing.lineValue + candidate.lineValue);
  if (mergedPromo !== basePromo || Math.abs(offerEval.lineVal - expectedAdditiveVal) > 0.02) {
    const next = [...cartItems, { ...candidate, serialNo: cartItems.length + 1 }];
    return { cartItems: next, rowIndex: next.length - 1, merged: false };
  }

  let taxAmount = 0;
  let cgstAmount = 0;
  let sgstAmount = 0;
  let cessAmount = 0;
  if (isGstEnabled) {
    const taxSlabId = existing.taxSlabId || existing.product.taxSlabId || '';
    const taxBreak = taxSlabId ? computePosTaxBreakdown(offerEval.lineVal, taxSlabId, taxSlabs, true) : null;
    if (taxBreak && taxBreak.valid) {
      taxAmount = taxBreak.totalTaxAmount;
      cgstAmount = taxBreak.cgstAmount;
      sgstAmount = taxBreak.sgstAmount;
      cessAmount = taxBreak.cessAmount;
    } else if (existing.taxPercent > 0 || (existing.cessPercent || 0) > 0) {
      const cg = typeof existing.cgstRate === 'number' ? existing.cgstRate : existing.taxPercent / 2;
      const sg = typeof existing.sgstRate === 'number' ? existing.sgstRate : existing.taxPercent / 2;
      const ce = typeof existing.cessRate === 'number' ? existing.cessRate : (existing.cessPercent || 0);
      const totalRate = cg + sg + ce;
      const taxable = totalRate > 0 ? offerEval.lineVal / (1 + totalRate / 100) : offerEval.lineVal;
      cgstAmount = round2(taxable * (cg / 100));
      sgstAmount = round2(taxable * (sg / 100));
      cessAmount = round2(taxable * (ce / 100));
      taxAmount = round2(cgstAmount + sgstAmount + cessAmount);
    }
  }

  const next = cartItems.map((it, idx) =>
    idx === matchIdx
      ? {
          ...it,
          quantity: mergedQty,
          baseQtyDeducted: mergedBaseQty,
          lineValue: offerEval.lineVal,
          taxAmount,
          cgstAmount,
          sgstAmount,
          cessAmount
        }
      : it
  );
  return { cartItems: next, rowIndex: matchIdx, merged: true };
}

export function toPaise(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100 + Math.sign(amount) * 1e-6);
}

export function fromPaise(paise: number): number {
  if (!Number.isFinite(paise)) return 0;
  return Math.round(paise) / 100;
}

export interface CreditAllocationResult {
  valid: boolean;
  error?: string;
  totalPaise: number;
  creditPaise: number;
  payableNowPaise: number;
  creditAmount: number;
  payableNowAmount: number;
  isFullCredit: boolean;
  isPartialCredit: boolean;
}

/**
 * CR-02-05: Computes authoritative integer-paisa split between credit owed and immediate payable amount.
 */
export function computeCreditAllocationBreakdown(
  netAmount: number,
  creditAmountInput: string | number
): CreditAllocationResult {
  const totalPaise = toPaise(Math.max(0, Number(netAmount) || 0));
  const rawStr = typeof creditAmountInput === 'string' ? creditAmountInput.trim() : String(creditAmountInput ?? '');
  const parsed = rawStr === '' ? NaN : Number(rawStr);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      valid: false,
      error: 'Enter a valid credit amount greater than ₹0.00.',
      totalPaise,
      creditPaise: 0,
      payableNowPaise: totalPaise,
      creditAmount: 0,
      payableNowAmount: fromPaise(totalPaise),
      isFullCredit: false,
      isPartialCredit: false
    };
  }
  const creditPaise = toPaise(parsed);
  if (creditPaise > totalPaise) {
    return {
      valid: false,
      error: `Credit amount ₹${fromPaise(creditPaise).toFixed(2)} cannot exceed bill total ₹${fromPaise(totalPaise).toFixed(2)}.`,
      totalPaise,
      creditPaise,
      payableNowPaise: 0,
      creditAmount: fromPaise(creditPaise),
      payableNowAmount: 0,
      isFullCredit: false,
      isPartialCredit: false
    };
  }
  const payableNowPaise = totalPaise - creditPaise;
  return {
    valid: true,
    totalPaise,
    creditPaise,
    payableNowPaise,
    creditAmount: fromPaise(creditPaise),
    payableNowAmount: fromPaise(payableNowPaise),
    isFullCredit: payableNowPaise === 0,
    isPartialCredit: payableNowPaise > 0
  };
}

export interface GPayCashSplitResult {
  valid: boolean;
  error?: string;
  payablePaise: number;
  gpayPaise: number;
  cashPaise: number;
  gpayAmount: number;
  cashAmount: number;
  mode: 'UPI' | 'SPLIT' | 'CASH';
}

/**
 * CR-02-06: Validates GPay/UPI + Cash allocation in integer paise so total allocated
 * payment equals the final payable invoice amount.
 */
export function computeGPayCashSplitBreakdown(
  payableAmount: number,
  gpayInput: string | number,
  cashInput?: string | number
): GPayCashSplitResult {
  const payablePaise = toPaise(Math.max(0, Number(payableAmount) || 0));
  const rawGpay = typeof gpayInput === 'string' ? gpayInput.trim() : String(gpayInput ?? '0');
  const gpayNum = rawGpay === '' ? 0 : Number(rawGpay);
  if (!Number.isFinite(gpayNum) || gpayNum < 0) {
    return {
      valid: false,
      error: 'GPay amount cannot be negative or invalid.',
      payablePaise,
      gpayPaise: 0,
      cashPaise: 0,
      gpayAmount: 0,
      cashAmount: 0,
      mode: 'CASH'
    };
  }
  const gpayPaise = toPaise(gpayNum);
  const cashNum =
    cashInput === undefined
      ? fromPaise(Math.max(0, payablePaise - gpayPaise))
      : (typeof cashInput === 'string' && cashInput.trim() === '' ? 0 : Number(cashInput));
  if (!Number.isFinite(cashNum) || cashNum < 0) {
    return {
      valid: false,
      error: 'Cash amount cannot be negative or invalid.',
      payablePaise,
      gpayPaise,
      cashPaise: 0,
      gpayAmount: fromPaise(gpayPaise),
      cashAmount: 0,
      mode: 'CASH'
    };
  }
  const cashPaise = toPaise(cashNum);
  if (gpayPaise + cashPaise !== payablePaise) {
    return {
      valid: false,
      error: `GPay (₹${fromPaise(gpayPaise).toFixed(2)}) + Cash (₹${fromPaise(cashPaise).toFixed(2)}) must equal ₹${fromPaise(payablePaise).toFixed(2)}.`,
      payablePaise,
      gpayPaise,
      cashPaise,
      gpayAmount: fromPaise(gpayPaise),
      cashAmount: fromPaise(cashPaise),
      mode: gpayPaise > 0 && cashPaise > 0 ? 'SPLIT' : gpayPaise > 0 ? 'UPI' : 'CASH'
    };
  }
  const mode: 'UPI' | 'SPLIT' | 'CASH' =
    gpayPaise > 0 && cashPaise > 0 ? 'SPLIT' : gpayPaise > 0 ? 'UPI' : 'CASH';
  return {
    valid: true,
    payablePaise,
    gpayPaise,
    cashPaise,
    gpayAmount: fromPaise(gpayPaise),
    cashAmount: fromPaise(cashPaise),
    mode
  };
}

export function normalizePhoneDigits(raw?: string): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

export function findCustomerByPhone(customers: Customer[], phoneQuery: string): Customer | undefined {
  const norm = normalizePhoneDigits(phoneQuery);
  if (norm.length < 7) return undefined;
  return customers.find(c => {
    if (!c.code || c.code.toUpperCase() === 'F1') return false;
    return (
      normalizePhoneDigits(c.phone1) === norm ||
      normalizePhoneDigits(c.phone2) === norm
    );
  });
}

export function buildNextCustomerCode(customers: Customer[], phoneQuery?: string): string {
  const existing = new Set(customers.map(c => (c.code || '').trim().toUpperCase()));
  const phoneTail = normalizePhoneDigits(phoneQuery).slice(-4);
  let seq = customers.length + 1;
  while (seq < 100000) {
    const candidate = phoneTail ? `C${phoneTail}_${seq}` : `CUST${String(seq).padStart(3, '0')}`;
    if (!existing.has(candidate.toUpperCase()) && candidate.toUpperCase() !== 'F1') {
      return candidate.toUpperCase();
    }
    seq += 1;
  }
  return `CUST${Date.now().toString().slice(-6)}`;
}

/**
 * CR-02-02: Returns the Classic POS footer Information input placeholder gated by BCODE state,
 * avoiding any invitation to scan barcodes when barcode mode is disabled.
 */
export function getPosInfoFooterPlaceholder(showBarcodeCol: boolean, isEnglishOnly: boolean): string {
  if (showBarcodeCol) {
    return isEnglishOnly
      ? 'Scan barcode or press F1 / type product name above...'
      : 'மேலே உள்ள மஞ்சள் பெட்டியில் பார்கோடு ஸ்கேன் செய்யவும்...';
  }
  return isEnglishOnly
    ? 'Enter item code or press F1 / type product name above...'
    : 'மேலே பொருள் எண் அல்லது பெயரை உள்ளிடவும் / F1 அழுத்தவும்...';
}
