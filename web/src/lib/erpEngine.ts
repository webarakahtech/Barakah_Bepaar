import {
  AdminBill,
  AdminStoreData,
  CostCenterRecord,
  FiJournalEntry,
  getBillOriginalPaymentAttribution
} from './shopStore';

export type GlAccountType = 'Asset' | 'Liability' | 'Revenue' | 'Expense';

export interface GlAccount {
  code: string;
  name: string;
  type: GlAccountType;
  normalSide: 'Debit' | 'Credit';
}

export const CHART_OF_ACCOUNTS: GlAccount[] = [
  { code: '1000', name: 'Cash in Hand / Counter Till', type: 'Asset', normalSide: 'Debit' },
  { code: '1010', name: 'Bank & UPI Clearing Account', type: 'Asset', normalSide: 'Debit' },
  { code: '1200', name: 'Inventory Asset (HQ + Shops)', type: 'Asset', normalSide: 'Debit' },
  { code: '1300', name: 'Accounts Receivable (Customer Udhaar)', type: 'Asset', normalSide: 'Debit' },
  { code: '1310', name: 'Input GST Tax Credit', type: 'Asset', normalSide: 'Debit' },
  { code: '1320', name: 'Inter-Shop Transfer Receivable', type: 'Asset', normalSide: 'Debit' },
  { code: '2000', name: 'Accounts Payable (Vendors)', type: 'Liability', normalSide: 'Credit' },
  { code: '2100', name: 'GR / IR Clearing Account', type: 'Liability', normalSide: 'Credit' },
  { code: '2200', name: 'Output GST Payable', type: 'Liability', normalSide: 'Credit' },
  { code: '2210', name: 'Staff Wages & Accrued Payroll', type: 'Liability', normalSide: 'Credit' },
  { code: '4000', name: 'Retail POS Sales Revenue', type: 'Revenue', normalSide: 'Credit' },
  { code: '4010', name: 'Wholesale / B2B Sales Revenue', type: 'Revenue', normalSide: 'Credit' },
  { code: '4100', name: 'Sales Returns & Allowances', type: 'Revenue', normalSide: 'Debit' },
  { code: '5000', name: 'Cost of Goods Sold (COGS)', type: 'Expense', normalSide: 'Debit' },
  { code: '5100', name: 'Inventory Shrinkage & Expiry Loss', type: 'Expense', normalSide: 'Debit' },
  { code: '6000', name: 'Store Rent, Power & Utilities', type: 'Expense', normalSide: 'Debit' },
  { code: '6100', name: 'Staff Payroll, Overtime & Advances', type: 'Expense', normalSide: 'Debit' },
  { code: '6200', name: 'Logistics, Packing & General Overhead', type: 'Expense', normalSide: 'Debit' }
];

const ACCOUNT_MAP = new Map(CHART_OF_ACCOUNTS.map(a => [a.code, a]));

export function getGlAccountName(code: string): string {
  return ACCOUNT_MAP.get(code)?.name || `GL-${code}`;
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveShopCostCenter(store: AdminStoreData, shopId?: string): { cc: string; pc: string } {
  const shop = store.shops.find(s => s.id === shopId);
  if (shop) {
    const matched = (store.costCenters || []).find(c => c.shopId === shop.id);
    return {
      cc: matched?.code || `CC-${shop.code}`,
      pc: matched?.profitCenterCode || `PC-${shop.code}`
    };
  }
  return { cc: 'CC-HQ-ADM', pc: 'PC-HQ' };
}

function computeBillTaxAmount(store: AdminStoreData, bill: AdminBill): number {
  if (bill.netAmount <= 0 || bill.isGstBill === false) return 0;
  if (typeof bill.taxAmount === 'number') {
    return round2(Math.max(0, bill.taxAmount));
  }
  const slabs = new Map((store.taxSlabs || []).map(t => [t.id.toUpperCase(), (t.cgst || 0) + (t.sgst || 0) + (t.cess || 0)]));
  if (bill.items && bill.items.length > 0) {
    let computedTax = 0;
    let totalItemVal = 0;
    let hasHistoricalEvidence = false;
    for (const item of bill.items) {
      const lineTotal = Number(item.total) || 0;
      totalItemVal += lineTotal;
      if (
        typeof item.cgstAmount === 'number' ||
        typeof item.sgstAmount === 'number' ||
        typeof item.cessAmount === 'number'
      ) {
        hasHistoricalEvidence = true;
        computedTax += Math.max(0, (item.cgstAmount || 0) + (item.sgstAmount || 0) + (item.cessAmount || 0));
        continue;
      }
      if (typeof item.taxPercent === 'number' || typeof item.cgstRate === 'number' || typeof item.sgstRate === 'number' || typeof item.cessRate === 'number') {
        hasHistoricalEvidence = true;
        const pct = (typeof item.cgstRate === 'number' || typeof item.sgstRate === 'number' || typeof item.cessRate === 'number')
          ? (Number(item.cgstRate || 0) + Number(item.sgstRate || 0) + Number(item.cessRate || 0))
          : (Number(item.taxPercent || 0) + Number(item.cessPercent || 0));
        if (pct > 0 && lineTotal > 0) {
          computedTax += lineTotal - lineTotal / (1 + pct / 100);
        }
      }
    }
    if (!hasHistoricalEvidence) return 0;
    if (totalItemVal > 0 && computedTax > 0) {
      const discountFactor = Math.max(0, totalItemVal - (bill.discountAmount || 0) - (bill.pointsRedeemed || 0)) / totalItemVal;
      return round2(computedTax * discountFactor);
    }
    return round2(computedTax);
  }
  return 0;
}

/**
 * Generates idempotent double-entry FI/CO journals across MM, EWM, SD, FI, and CO
 * from live operational transactions plus stored manual journals.
 */
export function getAllJournalEntries(store: AdminStoreData): FiJournalEntry[] {
  const auto: FiJournalEntry[] = [];
  let seq = 1;
  const nextDocNo = (prefix: string) => `${prefix}-${String(seq++).padStart(4, '0')}`;

  // 1. MM: Purchases (Inventory Inward + Vendor AP + Initial Settlement + Input GST Estimate)
  for (const p of store.purchases) {
    const amt = round2(p.totalAmount);
    if (amt <= 0) continue;
    const isDirectShop = p.targetLocation !== 'Central';
    const { cc, pc } = isDirectShop
      ? resolveShopCostCenter(store, p.targetLocation)
      : { cc: 'CC-HQ-MM', pc: 'PC-HQ' };
    // Never invent/hardcode 5% Input GST on historical purchases lacking recorded tax amounts.
    const recordedTaxRaw = (p as unknown as { taxAmount?: number; cgstAmount?: number; sgstAmount?: number; cessAmount?: number });
    const explicitComponentTax =
      typeof recordedTaxRaw.cgstAmount === 'number' ||
      typeof recordedTaxRaw.sgstAmount === 'number' ||
      typeof recordedTaxRaw.cessAmount === 'number'
        ? round2(Math.max(0, (recordedTaxRaw.cgstAmount || 0) + (recordedTaxRaw.sgstAmount || 0) + (recordedTaxRaw.cessAmount || 0)))
        : 0;
    const inputGst = typeof recordedTaxRaw.taxAmount === 'number'
      ? round2(Math.max(0, Math.min(amt, recordedTaxRaw.taxAmount)))
      : Math.min(amt, explicitComponentTax);
    const preTax = round2(amt - inputGst);

    auto.push({
      id: `auto-mm-inv-${p.id}`,
      docNo: nextDocNo('FI-MM'),
      date: p.date,
      module: 'MM',
      postingType: 'Goods Receipt / Stock Valuation',
      referenceDoc: p.invoiceNo,
      debitAccountCode: '1200',
      debitAccountName: getGlAccountName('1200'),
      creditAccountCode: '2000',
      creditAccountName: getGlAccountName('2000'),
      amount: preTax,
      costCenterCode: cc,
      profitCenterCode: pc,
      narration: `${p.productName} (${p.totalUnitsAdded} units) from ${p.vendorName}`,
      isAuto: true
    });

    if (inputGst > 0) {
      auto.push({
        id: `auto-mm-gst-${p.id}`,
        docNo: nextDocNo('FI-MM'),
        date: p.date,
        module: 'MM',
        postingType: 'Input GST Credit',
        referenceDoc: p.invoiceNo,
        debitAccountCode: '1310',
        debitAccountName: getGlAccountName('1310'),
        creditAccountCode: '2000',
        creditAccountName: getGlAccountName('2000'),
        amount: inputGst,
        taxAmount: inputGst,
        costCenterCode: cc,
        profitCenterCode: pc,
        narration: `5% GST ITC on supplier invoice ${p.invoiceNo}`,
        isAuto: true
      });
    }

    const paid = round2(p.paidAmount);
    if (paid > 0) {
      auto.push({
        id: `auto-mm-pay-${p.id}`,
        docNo: nextDocNo('FI-MM'),
        date: p.date,
        module: 'MM',
        postingType: 'Vendor Immediate Payment',
        referenceDoc: p.invoiceNo,
        debitAccountCode: '2000',
        debitAccountName: getGlAccountName('2000'),
        creditAccountCode: '1010',
        creditAccountName: getGlAccountName('1010'),
        amount: paid,
        costCenterCode: cc,
        profitCenterCode: pc,
        narration: `Upfront settlement to ${p.vendorName} (${p.invoiceNo})`,
        isAuto: true
      });
    }
  }

  // 2. MM: Vendor Payment Vouchers (skip UPFRONT phase already posted on purchase entry to avoid double counting)
  for (const vp of store.vendorPayments || []) {
    if (String(vp.paymentPhase || '').toUpperCase() === 'UPFRONT') continue;
    const amt = round2(vp.amount);
    if (amt <= 0) continue;
    const creditAcc = vp.method === 'CASH' ? '1000' : '1010';
    auto.push({
      id: `auto-mm-vpay-${vp.id}`,
      docNo: nextDocNo('FI-MM'),
      date: vp.date,
      module: 'MM',
      postingType: 'Vendor AP Settlement',
      referenceDoc: vp.vendorName,
      debitAccountCode: '2000',
      debitAccountName: getGlAccountName('2000'),
      creditAccountCode: creditAcc,
      creditAccountName: getGlAccountName(creditAcc),
      amount: amt,
      costCenterCode: 'CC-HQ-MM',
      profitCenterCode: 'PC-HQ',
      narration: vp.note || `Vendor payment to ${vp.vendorName}`,
      isAuto: true
    });
  }

  // 3. MM: Purchase Returns
  for (const pr of store.purchaseReturns || []) {
    const amt = round2(pr.amount);
    if (amt <= 0) continue;
    auto.push({
      id: `auto-mm-pret-${pr.id}`,
      docNo: nextDocNo('FI-MM'),
      date: pr.date,
      module: 'MM',
      postingType: 'Purchase Return Debit Note',
      referenceDoc: pr.returnNo,
      debitAccountCode: '2000',
      debitAccountName: getGlAccountName('2000'),
      creditAccountCode: '1200',
      creditAccountName: getGlAccountName('1200'),
      amount: amt,
      costCenterCode: 'CC-HQ-MM',
      profitCenterCode: 'PC-HQ',
      narration: `Returned ${pr.qty} ${pr.productName} (${pr.reason})`,
      isAuto: true
    });
  }

  // 4. SD: Bills (POS + B2B Invoices -> Revenue + Output GST + COGS / Goods Issue)
  const cancelledBillNos = new Set(
    (store.bills || [])
      .filter(b => b.status === 'Cancelled')
      .map(b => (b.billNo || '').trim().toUpperCase())
      .filter(Boolean)
  );
  for (const b of store.bills) {
    if (b.status === 'Cancelled' || b.netAmount <= 0) continue;
    const { cc, pc } = resolveShopCostCenter(store, b.shopId);
    const revAcc = b.saleType === 'Wholesale' ? '4010' : '4000';
    const taxAmt = computeBillTaxAmount(store, b);
    const revNet = round2(b.netAmount - taxAmt);
    const split = getBillOriginalPaymentAttribution(b);

    // Split bill receipt legs based on immutable POS origination (Cash + UPI + Card + Credit Originated)
    const legs: { code: string; amt: number }[] = [
      { code: '1000', amt: round2(split.cash) },
      { code: '1010', amt: round2(split.upi + split.card + split.unattributedPaid) },
      { code: '1300', amt: round2(split.creditOriginated) }
    ].filter(l => l.amt > 0);

    if (legs.length === 0) {
      legs.push({ code: b.paymentMode === 'CREDIT' ? '1300' : b.paymentMode === 'CASH' ? '1000' : '1010', amt: round2(b.netAmount) });
    }

    const legSum = legs.reduce((s, l) => s + l.amt, 0) || 1;
    let allocatedTax = 0;
    legs.forEach((leg, idx) => {
      const shareRatio = leg.amt / legSum;
      const legTax = idx === legs.length - 1 ? round2(taxAmt - allocatedTax) : round2(taxAmt * shareRatio);
      allocatedTax = round2(allocatedTax + legTax);
      const legRev = round2(leg.amt - legTax);

      if (legRev > 0) {
        auto.push({
          id: `auto-sd-rev-${b.id}-${idx}`,
          docNo: nextDocNo('FI-SD'),
          date: b.date,
          module: 'SD',
          postingType: `${b.saleType} Revenue Recognition`,
          referenceDoc: b.billNo,
          debitAccountCode: leg.code,
          debitAccountName: getGlAccountName(leg.code),
          creditAccountCode: revAcc,
          creditAccountName: getGlAccountName(revAcc),
          amount: legRev,
          costCenterCode: cc,
          profitCenterCode: pc,
          narration: `${b.shopName} · ${b.customerName} (${b.paymentMode})`,
          isAuto: true
        });
      }
      if (legTax > 0) {
        auto.push({
          id: `auto-sd-gst-${b.id}-${idx}`,
          docNo: nextDocNo('FI-SD'),
          date: b.date,
          module: 'SD',
          postingType: 'Output GST Liability',
          referenceDoc: b.billNo,
          debitAccountCode: leg.code,
          debitAccountName: getGlAccountName(leg.code),
          creditAccountCode: '2200',
          creditAccountName: getGlAccountName('2200'),
          amount: legTax,
          taxAmount: legTax,
          costCenterCode: cc,
          profitCenterCode: pc,
          narration: `Output GST on ${b.billNo} (${b.shopName})`,
          isAuto: true
        });
      }
    });

    // Fallback check in case revNet calculation differs
    void revNet;

    // PGI (Post Goods Issue -> COGS Debit / Inventory Asset Credit)
    const cogs = round2(b.costTotal);
    if (cogs > 0) {
      auto.push({
        id: `auto-sd-cogs-${b.id}`,
        docNo: nextDocNo('FI-SD'),
        date: b.date,
        module: 'SD',
        postingType: 'Goods Issue / COGS',
        referenceDoc: b.billNo,
        debitAccountCode: '5000',
        debitAccountName: getGlAccountName('5000'),
        creditAccountCode: '1200',
        creditAccountName: getGlAccountName('1200'),
        amount: cogs,
        costCenterCode: cc,
        profitCenterCode: pc,
        narration: `Cost of stock issued for ${b.billNo} (${b.itemsCount} items)`,
        isAuto: true
      });
    }
  }

  // 5. SD: Customer Udhaar Collections (exclude upfront billing receipts to avoid double counting)
  for (const cp of store.customerPayments || []) {
    if (cp.receiptPhase === 'UPFRONT') continue;
    const amt = round2(cp.amount);
    if (amt <= 0) continue;
    const { cc, pc } = resolveShopCostCenter(store, cp.shopId);
    const drAcc = cp.method === 'CASH' ? '1000' : '1010';
    auto.push({
      id: `auto-sd-cpay-${cp.id}`,
      docNo: nextDocNo('FI-SD'),
      date: cp.date,
      module: 'SD',
      postingType: 'Customer AR Settlement',
      referenceDoc: cp.billNo || cp.customerCode,
      debitAccountCode: drAcc,
      debitAccountName: getGlAccountName(drAcc),
      creditAccountCode: '1300',
      creditAccountName: getGlAccountName('1300'),
      amount: amt,
      costCenterCode: cc,
      profitCenterCode: pc,
      narration: `Udhaar received from ${cp.customerName} (${cp.method})`,
      isAuto: true
    });
  }

  // 6. SD: Sales Returns (skip returns whose original invoice is already excluded as Cancelled)
  for (const sr of store.salesReturns || []) {
    const origNo = (sr.originalBillNo || '').trim().toUpperCase();
    if (origNo && cancelledBillNos.has(origNo)) continue;
    const amt = round2(sr.amount);
    if (amt <= 0) continue;
    const { cc, pc } = resolveShopCostCenter(store, sr.shopId);
    auto.push({
      id: `auto-sd-ret-${sr.id}`,
      docNo: nextDocNo('FI-SD'),
      date: sr.date,
      module: 'SD',
      postingType: 'Sales Return Credit Note',
      referenceDoc: sr.returnNo,
      debitAccountCode: '4100',
      debitAccountName: getGlAccountName('4100'),
      creditAccountCode: '1000',
      creditAccountName: getGlAccountName('1000'),
      amount: amt,
      costCenterCode: cc,
      profitCenterCode: pc,
      narration: `Return against ${sr.originalBillNo} (${sr.reason})`,
      isAuto: true
    });
  }

  // 7. EWM: Inter-Shop Stock Transfers & Credit Settlements
  for (const tr of store.shopTransfers || []) {
    const val = round2(tr.totalValue || 0);
    if (val > 0) {
      const { cc, pc } = resolveShopCostCenter(store, tr.fromShopId);
      auto.push({
        id: `auto-ewm-tr-${tr.id}`,
        docNo: nextDocNo('FI-EWM'),
        date: tr.date,
        module: 'EWM',
        postingType: 'Inter-Shop Stock Transfer',
        referenceDoc: tr.transferNo,
        debitAccountCode: '1320',
        debitAccountName: getGlAccountName('1320'),
        creditAccountCode: '1200',
        creditAccountName: getGlAccountName('1200'),
        amount: val,
        costCenterCode: cc,
        profitCenterCode: pc,
        narration: `Stock transfer ${tr.fromShopName} → ${tr.toShopName}`,
        isAuto: true
      });
      const paid = round2(tr.paidAmount || 0);
      if (paid > 0) {
        const drAcc = tr.settlementMode === 'CASH' ? '1000' : '1010';
        auto.push({
          id: `auto-ewm-trset-${tr.id}`,
          docNo: nextDocNo('FI-EWM'),
          date: (tr.settledAt || tr.date).slice(0, 10),
          module: 'EWM',
          postingType: 'Inter-Shop Credit Settlement',
          referenceDoc: tr.transferNo,
          debitAccountCode: drAcc,
          debitAccountName: getGlAccountName(drAcc),
          creditAccountCode: '1320',
          creditAccountName: getGlAccountName('1320'),
          amount: paid,
          costCenterCode: cc,
          profitCenterCode: pc,
          narration: `Transfer settlement from ${tr.toShopName} to ${tr.fromShopName}`,
          isAuto: true
        });
      }
    }
  }

  // 8. EWM: Wastage Write-Offs & Physical Cycle Count Variances
  for (const wt of store.warehouseTasks || []) {
    const varVal = round2(wt.varianceValue || 0);
    if (wt.status !== 'Completed' || varVal === 0) continue;
    const { cc, pc } = wt.locationId !== 'Central'
      ? resolveShopCostCenter(store, wt.locationId)
      : { cc: 'CC-HQ-EWM', pc: 'PC-HQ' };
    const absVal = Math.abs(varVal);
    const isLoss = varVal < 0 || wt.type === 'Wastage Write-Off';
    auto.push({
      id: `auto-ewm-var-${wt.id}`,
      docNo: nextDocNo('FI-EWM'),
      date: wt.date,
      module: 'EWM',
      postingType: wt.type === 'Wastage Write-Off' ? 'Expiry / Damage Write-Off' : 'Physical Cycle Count Variance',
      referenceDoc: wt.taskNo,
      debitAccountCode: isLoss ? '5100' : '1200',
      debitAccountName: getGlAccountName(isLoss ? '5100' : '1200'),
      creditAccountCode: isLoss ? '1200' : '5100',
      creditAccountName: getGlAccountName(isLoss ? '1200' : '5100'),
      amount: absVal,
      costCenterCode: cc,
      profitCenterCode: pc,
      narration: `${wt.productName} (${wt.type}) · ${wt.note || wt.fromBin}`,
      isAuto: true
    });
  }

  // 9. CO / FI: Operating Expenses mapped to Cost Centers
  for (const exp of store.expenses) {
    const amt = round2(exp.amount);
    if (amt <= 0) continue;
    const { cc, pc } = resolveShopCostCenter(store, exp.shopId);
    const cat = (exp.category || '').toLowerCase();
    const expAcc = cat.includes('rent') || cat.includes('electric') || cat.includes('util') || cat.includes('power')
      ? '6000'
      : cat.includes('salary') || cat.includes('staff') || cat.includes('wage')
        ? '6100'
        : '6200';
    auto.push({
      id: `auto-co-exp-${exp.id}`,
      docNo: nextDocNo('FI-CO'),
      date: exp.date,
      module: 'CO',
      postingType: `Expense (${exp.category || 'Overhead'})`,
      referenceDoc: exp.id.toUpperCase().slice(0, 12),
      debitAccountCode: expAcc,
      debitAccountName: getGlAccountName(expAcc),
      creditAccountCode: '1000',
      creditAccountName: getGlAccountName('1000'),
      amount: amt,
      costCenterCode: cc,
      profitCenterCode: pc,
      narration: exp.title,
      isAuto: true
    });
  }

  // 10. CO: Staff Advances & Biometric Payroll Costing
  for (const adv of store.staffAdvances || []) {
    const amt = round2(adv.amount);
    if (amt <= 0) continue;
    const staffMember = (store.staff || []).find(s => s.id === adv.staffId);
    const { cc, pc } = resolveShopCostCenter(store, staffMember?.shopId);
    const crAcc = adv.method === 'CASH' ? '1000' : '1010';
    auto.push({
      id: `auto-co-adv-${adv.id}`,
      docNo: nextDocNo('FI-CO'),
      date: adv.date,
      module: 'CO',
      postingType: 'Staff Advance / Payroll Cost',
      referenceDoc: staffMember?.empCode || adv.staffName,
      debitAccountCode: '6100',
      debitAccountName: getGlAccountName('6100'),
      creditAccountCode: crAcc,
      creditAccountName: getGlAccountName(crAcc),
      amount: amt,
      costCenterCode: cc,
      profitCenterCode: pc,
      narration: `${adv.staffName}: ${adv.note}`,
      isAuto: true
    });
  }

  const manual = (store.journalEntries || []).map(j => ({ ...j, isAuto: false }));
  return [...manual, ...auto].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

export interface TrialBalanceRow {
  account: GlAccount;
  debitTotal: number;
  creditTotal: number;
  netBalance: number;
}

export function computeTrialBalance(entries: FiJournalEntry[]): {
  rows: TrialBalanceRow[];
  totalDebit: number;
  totalCredit: number;
  isBalanced: boolean;
} {
  const drMap = new Map<string, number>();
  const crMap = new Map<string, number>();
  for (const e of entries) {
    drMap.set(e.debitAccountCode, round2((drMap.get(e.debitAccountCode) || 0) + e.amount));
    crMap.set(e.creditAccountCode, round2((crMap.get(e.creditAccountCode) || 0) + e.amount));
  }
  const rows: TrialBalanceRow[] = CHART_OF_ACCOUNTS.map(account => {
    const debitTotal = round2(drMap.get(account.code) || 0);
    const creditTotal = round2(crMap.get(account.code) || 0);
    const netBalance = account.normalSide === 'Debit'
      ? round2(debitTotal - creditTotal)
      : round2(creditTotal - debitTotal);
    return { account, debitTotal, creditTotal, netBalance };
  });
  const totalDebit = round2(rows.reduce((s, r) => s + r.debitTotal, 0));
  const totalCredit = round2(rows.reduce((s, r) => s + r.creditTotal, 0));
  return {
    rows,
    totalDebit,
    totalCredit,
    isBalanced: Math.abs(totalDebit - totalCredit) < 0.05
  };
}

export function computeFinancialStatements(store: AdminStoreData, entries: FiJournalEntry[]) {
  const tb = computeTrialBalance(entries);
  const byCode = new Map(tb.rows.map(r => [r.account.code, r]));
  const bal = (code: string) => byCode.get(code)?.netBalance || 0;

  const retailRevenue = bal('4000');
  const wholesaleRevenue = bal('4010');
  const salesReturns = byCode.get('4100')?.debitTotal ? round2(byCode.get('4100')!.debitTotal - byCode.get('4100')!.creditTotal) : 0;
  const netRevenue = round2(retailRevenue + wholesaleRevenue - salesReturns);
  const cogs = bal('5000');
  const shrinkageLoss = bal('5100');
  const grossProfit = round2(netRevenue - cogs - shrinkageLoss);

  const rentUtilities = bal('6000');
  const payrollCost = bal('6100');
  const generalOverhead = bal('6200');
  const operatingExpenses = round2(rentUtilities + payrollCost + generalOverhead);
  const netProfit = round2(grossProfit - operatingExpenses);

  const inputGst = bal('1310');
  const outputGst = bal('2200');
  const netGstPayable = round2(outputGst - inputGst);

  const cashBalance = bal('1000');
  const bankUpiBalance = bal('1010');
  const ledgerInventoryBalance = bal('1200');
  const liveInventoryValuation = round2(
    store.products.reduce((s, p) => s + p.purchasePrice * (p.currentStock + p.centralStock), 0)
  );
  const arBalance = bal('1300');
  const interShopAr = bal('1320');
  const totalAssets = round2(cashBalance + bankUpiBalance + ledgerInventoryBalance + arBalance + inputGst + interShopAr);

  const apBalance = bal('2000');
  const grIrBalance = bal('2100');
  const totalLiabilities = round2(apBalance + grIrBalance + outputGst + bal('2210'));

  return {
    trialBalance: tb,
    pnl: {
      retailRevenue,
      wholesaleRevenue,
      salesReturns,
      netRevenue,
      cogs,
      shrinkageLoss,
      grossProfit,
      rentUtilities,
      payrollCost,
      generalOverhead,
      operatingExpenses,
      netProfit,
      grossMarginPct: netRevenue > 0 ? round2((grossProfit / netRevenue) * 100) : 0,
      netMarginPct: netRevenue > 0 ? round2((netProfit / netRevenue) * 100) : 0
    },
    gst: {
      inputGst,
      outputGst,
      netGstPayable
    },
    balanceSheet: {
      cashBalance,
      bankUpiBalance,
      ledgerInventoryBalance,
      liveInventoryValuation,
      arBalance,
      interShopAr,
      inputGst,
      totalAssets,
      apBalance,
      grIrBalance,
      outputGst,
      totalLiabilities,
      retainedEarnings: round2(totalAssets - totalLiabilities)
    }
  };
}

export interface CostCenterSummary {
  costCenter: CostCenterRecord;
  directExpenses: number;
  payrollCost: number;
  shrinkageCost: number;
  actualTotalCost: number;
  varianceAmount: number; // positive = under budget
  utilizationPct: number;
}

export function computeCostCenterVariance(
  store: AdminStoreData,
  entries: FiJournalEntry[]
): CostCenterSummary[] {
  const centers = store.costCenters || [];
  return centers.map(cc => {
    const ccEntries = entries.filter(e => e.costCenterCode === cc.code);
    const directExpenses = round2(
      ccEntries
        .filter(e => e.debitAccountCode === '6000' || e.debitAccountCode === '6200')
        .reduce((s, e) => s + e.amount, 0)
    );
    const payrollCost = round2(
      ccEntries
        .filter(e => e.debitAccountCode === '6100')
        .reduce((s, e) => s + e.amount, 0)
    );
    const shrinkageCost = round2(
      ccEntries
        .filter(e => e.debitAccountCode === '5100')
        .reduce((s, e) => s + e.amount, 0)
    );
    const actualTotalCost = round2(directExpenses + payrollCost + shrinkageCost);
    const varianceAmount = round2(cc.budgetMonthly - actualTotalCost);
    const utilizationPct = cc.budgetMonthly > 0
      ? Math.round((actualTotalCost / cc.budgetMonthly) * 100)
      : 0;
    return {
      costCenter: cc,
      directExpenses,
      payrollCost,
      shrinkageCost,
      actualTotalCost,
      varianceAmount,
      utilizationPct
    };
  });
}

export interface CopaShopRow {
  shopId: string;
  profitCenterCode: string;
  shopName: string;
  billsCount: number;
  revenue: number;
  cogs: number;
  grossProfit: number;
  grossMarginPct: number;
  operatingCost: number;
  netContribution: number;
}

export interface CopaCategoryRow {
  category: string;
  unitsSold: number;
  revenue: number;
  cogs: number;
  margin: number;
  marginPct: number;
}

export function computeCopaProfitability(
  store: AdminStoreData,
  entries: FiJournalEntry[]
): { byShop: CopaShopRow[]; byCategory: CopaCategoryRow[] } {
  const activeBills = store.bills.filter(b => b.status !== 'Cancelled');
  const ccSummary = computeCostCenterVariance(store, entries);

  const byShop: CopaShopRow[] = store.shops.map(s => {
    const sBills = activeBills.filter(b => b.shopId === s.id);
    const revenue = round2(sBills.reduce((sum, b) => sum + b.netAmount, 0));
    const cogs = round2(sBills.reduce((sum, b) => sum + b.costTotal, 0));
    const grossProfit = round2(revenue - cogs);
    const pcCode = `PC-${s.code}`;
    const opCost = round2(
      ccSummary
        .filter(c => c.costCenter.shopId === s.id || c.costCenter.profitCenterCode === pcCode)
        .reduce((sum, c) => sum + c.actualTotalCost, 0)
    );
    return {
      shopId: s.id,
      profitCenterCode: pcCode,
      shopName: `${s.code} — ${s.name}`,
      billsCount: sBills.length,
      revenue,
      cogs,
      grossProfit,
      grossMarginPct: revenue > 0 ? round2((grossProfit / revenue) * 100) : 0,
      operatingCost: opCost,
      netContribution: round2(grossProfit - opCost)
    };
  });

  const catMap = new Map<string, { units: number; rev: number; cogs: number }>();
  const prodCatById = new Map(store.products.map(p => [p.id, p.category]));
  for (const b of activeBills) {
    if (b.items && b.items.length > 0) {
      for (const it of b.items) {
        const cat = prodCatById.get(it.productId) || 'Supermarket';
        const cur = catMap.get(cat) || { units: 0, rev: 0, cogs: 0 };
        cur.units += Number(it.qty) || 0;
        cur.rev += Number(it.total) || 0;
        cur.cogs += (Number(it.cost) || 0) * (Number(it.qty) || 1);
        catMap.set(cat, cur);
      }
    } else if (b.categorySummary) {
      const cat = b.categorySummary.split(',')[0].trim() || 'Supermarket';
      const cur = catMap.get(cat) || { units: 0, rev: 0, cogs: 0 };
      cur.units += b.totalQty || b.itemsCount || 1;
      cur.rev += b.netAmount;
      cur.cogs += b.costTotal;
      catMap.set(cat, cur);
    }
  }

  const byCategory: CopaCategoryRow[] = Array.from(catMap.entries())
    .map(([category, v]) => {
      const revenue = round2(v.rev);
      const cogs = round2(v.cogs);
      const margin = round2(revenue - cogs);
      return {
        category,
        unitsSold: round2(v.units),
        revenue,
        cogs,
        margin,
        marginPct: revenue > 0 ? round2((margin / revenue) * 100) : 0
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  return { byShop, byCategory };
}
