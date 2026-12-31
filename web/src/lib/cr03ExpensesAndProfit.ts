import { roundStock3 } from './uom';
import { round2 } from './posBillingHelpers';
import {
  AdminExpense,
  AdminProduct,
  AdminStoreData,
  EbBillRecord,
  EbTariffConfig,
  EbTariffSlab,
  ShopProfile,
  ShopRentPaymentRecord,
  StaffAllocationRecord,
  StaffMember,
  StaffSalarySettlement,
  StockBatchRecord,
  StockMovementRecord,
  computeUnifiedFinancialReconciliationSummary,
  isExpenseRecognized
} from './shopStore';

export function buildEditableEbTemplate(shopId: string): EbTariffConfig {
  return {
    id: `eb-cfg-${shopId}`,
    shopId,
    tariffName: 'Configured Shop Tariff',
    meterNumber: '',
    tariffType: 'Flat',
    flatRatePerUnit: 0,
    slabs: [],
    fixedMonthlyCharge: 0,
    dutyPercent: 0,
    additionalSurcharge: 0
  };
}

export function validateEbConfig(cfg: EbTariffConfig): { ok: true; slabs: EbTariffSlab[] } | { ok: false; error: string } {
  if (!cfg.shopId?.trim()) {
    return { ok: false, error: 'Shop is required for EB tariff configuration.' };
  }
  if (!cfg.tariffName?.trim()) {
    return { ok: false, error: 'Tariff name / description is required.' };
  }
  if (Number(cfg.fixedMonthlyCharge || 0) < 0 || Number(cfg.dutyPercent || 0) < 0 || Number(cfg.additionalSurcharge || 0) < 0) {
    return { ok: false, error: 'Fixed charges, electricity duty %, and surcharges cannot be negative.' };
  }
  if (cfg.tariffType === 'Flat') {
    if (Number(cfg.flatRatePerUnit || 0) < 0) {
      return { ok: false, error: 'Flat rate per kWh unit cannot be negative.' };
    }
    return { ok: true, slabs: [] };
  }
  const slabs = [...(cfg.slabs || [])].sort((a, b) => Number(a.fromUnit) - Number(b.fromUnit));
  if (slabs.length === 0) {
    return { ok: false, error: 'Configure at least one tariff slab when using Slab tariff mode.' };
  }
  for (let i = 0; i < slabs.length; i++) {
    const s = slabs[i];
    if (Number(s.fromUnit) < 0 || Number(s.ratePerUnit) < 0) {
      return { ok: false, error: `Slab #${i + 1} has negative unit bounds or rate.` };
    }
    if (s.toUnit !== null && Number(s.toUnit) <= Number(s.fromUnit)) {
      return { ok: false, error: `Slab #${i + 1} upper limit must exceed lower limit (${s.fromUnit}).` };
    }
    if (i > 0) {
      const prev = slabs[i - 1];
      if (prev.toUnit === null) {
        return { ok: false, error: `Open-ended slab #${i} must be the final slab.` };
      }
      if (Number(s.fromUnit) < Number(prev.toUnit)) {
        return { ok: false, error: `Slab #${i + 1} (${s.fromUnit}) overlaps prior slab ending at ${prev.toUnit}.` };
      }
    }
  }
  return { ok: true, slabs };
}

export interface EbCalculationResult {
  unitsConsumed: number;
  energyCharges: number;
  fixedCharges: number;
  dutyAmount: number;
  additionalSurcharge: number;
  totalBillAmount: number;
  slabBreakdown: { label: string; units: number; rate: number; amount: number }[];
}

export function calculateEbBillBreakdown(params: {
  previousReading: number;
  currentReading: number;
  config: EbTariffConfig;
}): { ok: true; breakdown: EbCalculationResult } | { ok: false; error: string } {
  const prev = Number(params.previousReading);
  const curr = Number(params.currentReading);
  if (!Number.isFinite(prev) || !Number.isFinite(curr) || prev < 0 || curr < 0) {
    return { ok: false, error: 'Previous and current meter readings must be zero or positive numbers.' };
  }
  if (curr < prev) {
    return { ok: false, error: `Current meter reading (${curr}) cannot be less than previous reading (${prev}).` };
  }
  const validated = validateEbConfig(params.config);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }

  const unitsConsumed = roundStock3(curr - prev);
  const fixedCharges = round2(Math.max(0, Number(params.config.fixedMonthlyCharge || 0)));
  const additionalSurcharge = round2(Math.max(0, Number(params.config.additionalSurcharge || 0)));
  const dutyPct = Math.max(0, Number(params.config.dutyPercent || 0));

  const slabBreakdown: { label: string; units: number; rate: number; amount: number }[] = [];
  let energyCharges = 0;

  if (params.config.tariffType === 'Flat') {
    const rate = Math.max(0, Number(params.config.flatRatePerUnit || 0));
    energyCharges = round2(unitsConsumed * rate);
    slabBreakdown.push({
      label: `Flat Rate (${rate.toFixed(2)}/kWh)`,
      units: unitsConsumed,
      rate,
      amount: energyCharges
    });
  } else {
    let remaining = unitsConsumed;
    for (const slab of validated.slabs) {
      if (remaining <= 0) break;
      const from = Number(slab.fromUnit);
      const span = slab.toUnit === null ? Infinity : Math.max(0, Number(slab.toUnit) - from);
      const consumedInSlab = roundStock3(Math.min(remaining, span));
      const rate = Math.max(0, Number(slab.ratePerUnit || 0));
      const amount = round2(consumedInSlab * rate);
      energyCharges = round2(energyCharges + amount);
      remaining = roundStock3(remaining - consumedInSlab);
      slabBreakdown.push({
        label: slab.toUnit === null ? `${from}+ units` : `${from}–${slab.toUnit} units`,
        units: consumedInSlab,
        rate,
        amount
      });
    }
    if (remaining > 0) {
      const lastRate = Number(validated.slabs[validated.slabs.length - 1]?.ratePerUnit || 0);
      const amount = round2(remaining * lastRate);
      energyCharges = round2(energyCharges + amount);
      slabBreakdown.push({
        label: `Excess above final slab`,
        units: remaining,
        rate: lastRate,
        amount
      });
    }
  }

  const dutyAmount = round2((energyCharges + fixedCharges) * (dutyPct / 100));
  const totalBillAmount = round2(energyCharges + fixedCharges + dutyAmount + additionalSurcharge);

  return {
    ok: true,
    breakdown: {
      unitsConsumed,
      energyCharges,
      fixedCharges,
      dutyAmount,
      additionalSurcharge,
      totalBillAmount,
      slabBreakdown
    }
  };
}

export function buildShopRentPaymentTransaction(params: {
  store: AdminStoreData;
  shopId: string;
  shopName: string;
  billingMonth: string;
  dueDate: string;
  dueAmount: number;
  paidAmount: number;
  paidDate: string;
  paymentMethod: 'CASH' | 'UPI' | 'BANK';
  referenceNo?: string;
  notes?: string;
  approvedBy: string;
  isHqAdmin: boolean;
  rentConfigId?: string;
  operationId: string;
}): { ok: true; payment: ShopRentPaymentRecord; expense: AdminExpense } | { ok: false; error: string } {
  if (!params.isHqAdmin) {
    return { ok: false, error: 'Shop Rent payment approval and ledger posting is restricted to HQ Admin.' };
  }
  const existing = (params.store.shopRentPayments || []).find(
    p => p.shopId === params.shopId && p.billingMonth === params.billingMonth && p.status === 'Paid'
  );
  if (existing) {
    if (existing.operationId && existing.operationId === params.operationId) {
      const existingExp = (params.store.expenses || []).find(e => e.id === existing.expenseId);
      if (existingExp) {
        return { ok: true, payment: existing, expense: existingExp };
      }
    }
    return {
      ok: false,
      error: `Shop Rent for ${params.shopName} (${params.billingMonth}) is already marked Paid. Reverse the recognized expense entry first if re-posting is required.`
    };
  }

  const cleanPaid = round2(Number(params.paidAmount || 0));
  if (cleanPaid <= 0) {
    return { ok: false, error: 'Paid rent amount must be greater than ₹0.' };
  }

  const paymentId = `rent-${params.shopId}-${params.billingMonth}-${Date.now().toString(36)}`;
  const expenseId = `exp-rent-${params.shopId}-${params.billingMonth}-${Date.now().toString(36)}`;
  const payment: ShopRentPaymentRecord = {
    id: paymentId,
    shopId: params.shopId,
    rentConfigId: params.rentConfigId,
    billingMonth: params.billingMonth,
    dueDate: params.dueDate,
    dueAmount: round2(Number(params.dueAmount || cleanPaid)),
    paidAmount: cleanPaid,
    paidDate: params.paidDate,
    paymentMethod: params.paymentMethod,
    referenceNo: params.referenceNo?.trim() || undefined,
    status: 'Paid',
    approvedBy: params.approvedBy,
    expenseId,
    operationId: params.operationId,
    notes: params.notes?.trim() || undefined,
    createdAt: new Date().toISOString()
  };
  const expense: AdminExpense = {
    id: expenseId,
    date: params.paidDate,
    title: `Shop Rent — ${params.shopName} (${params.billingMonth})`,
    category: 'Shop Rent',
    shopId: params.shopId,
    amount: cleanPaid,
    status: 'Recognized',
    sourceModule: 'SHOP_RENT',
    sourceRefId: paymentId,
    operationId: params.operationId,
    createdBy: params.approvedBy,
    paymentMode: params.paymentMethod,
    notes: params.referenceNo ? `Ref: ${params.referenceNo}` : params.notes
  };
  return { ok: true, payment, expense };
}

export function buildEbBillAndOptionalExpense(params: {
  shopId: string;
  shopName: string;
  config: EbTariffConfig;
  billingMonth: string;
  billNumber?: string;
  readingDate: string;
  dueDate?: string;
  previousReading: number;
  currentReading: number;
  paymentStatus: 'Pending' | 'Paid';
  paidDate?: string;
  paymentMethod?: 'CASH' | 'UPI' | 'BANK';
  approvedBy?: string;
  notes?: string;
  operationId: string;
}): { ok: true; ebBill: EbBillRecord; expense?: AdminExpense } | { ok: false; error: string } {
  const calc = calculateEbBillBreakdown({
    previousReading: params.previousReading,
    currentReading: params.currentReading,
    config: params.config
  });
  if (!calc.ok) return { ok: false, error: calc.error };

  const billId = `eb-${params.shopId}-${params.billingMonth}-${Date.now().toString(36)}`;
  const isPaid = params.paymentStatus === 'Paid';
  const expenseId = isPaid ? `exp-eb-${params.shopId}-${params.billingMonth}-${Date.now().toString(36)}` : undefined;
  const effectivePaidDate = params.paidDate || params.readingDate;

  const ebBill: EbBillRecord = {
    id: billId,
    shopId: params.shopId,
    configId: params.config.id,
    billingMonth: params.billingMonth,
    billNumber: params.billNumber?.trim() || undefined,
    readingDate: params.readingDate,
    dueDate: params.dueDate || undefined,
    previousReading: roundStock3(params.previousReading),
    currentReading: roundStock3(params.currentReading),
    unitsConsumed: calc.breakdown.unitsConsumed,
    energyCharges: calc.breakdown.energyCharges,
    fixedCharges: calc.breakdown.fixedCharges,
    dutyAmount: calc.breakdown.dutyAmount,
    additionalSurcharge: calc.breakdown.additionalSurcharge,
    totalBillAmount: calc.breakdown.totalBillAmount,
    slabBreakdown: calc.breakdown.slabBreakdown,
    paymentStatus: params.paymentStatus,
    paidDate: isPaid ? effectivePaidDate : undefined,
    paymentMethod: isPaid ? (params.paymentMethod || 'BANK') : undefined,
    paidAmount: isPaid ? calc.breakdown.totalBillAmount : 0,
    expenseId,
    approvedBy: params.approvedBy,
    operationId: params.operationId,
    notes: params.notes?.trim() || undefined,
    createdAt: new Date().toISOString()
  };

  if (!isPaid || calc.breakdown.totalBillAmount <= 0) {
    return { ok: true, ebBill };
  }

  const expense: AdminExpense = {
    id: expenseId!,
    date: effectivePaidDate,
    title: `EB Electricity Bill — ${params.shopName} (${params.billingMonth}, ${calc.breakdown.unitsConsumed} kWh)`,
    category: 'Electricity (EB)',
    shopId: params.shopId,
    amount: calc.breakdown.totalBillAmount,
    status: 'Recognized',
    sourceModule: 'EB_BILL',
    sourceRefId: billId,
    operationId: params.operationId,
    createdBy: params.approvedBy,
    paymentMode: params.paymentMethod || 'BANK',
    notes: params.billNumber ? `EB Bill #${params.billNumber}` : params.notes
  };
  return { ok: true, ebBill, expense };
}

export interface StaffMonthlyPayrollSummary {
  staffId: string;
  staffName: string;
  shopId: string;
  billingMonth: string;
  presentDays: number;
  halfDays: number;
  leaveDays: number;
  absentDays: number;
  lateMinutes: number;
  overtimeMinutes: number;
  earnedBase: number;
  otPay: number;
  lateDeduction: number;
  grossEarned: number;
  advancesDeducted: number;
  advancesAlreadyExpensed: number;
  netPayable: number;
  incrementalExpenseToRecognize: number;
}

export function computeStaffMonthlyPayroll(
  store: AdminStoreData,
  member: StaffMember,
  billingMonth: string
): StaffMonthlyPayrollSummary {
  const logs = (store.attendanceLogs || []).filter(
    l => l.staffId === member.id && l.date.startsWith(billingMonth)
  );
  const shifts = store.shifts || [];
  const presentDays = logs.filter(l => l.status === 'Present' || l.status === 'Late').length;
  const halfDays = logs.filter(l => l.status === 'Half Day').length;
  const leaveDays = logs.filter(l => l.status === 'Leave').length;
  const absentDays = logs.filter(l => l.status === 'Absent').length;
  const lateMinutes = logs.reduce((s, l) => s + (l.lateMinutes || 0), 0);
  const overtimeMinutes = logs.reduce((s, l) => s + (l.overtimeMinutes || 0), 0);

  const assignment = resolveEffectiveStaffAssignment(store, member.id, `${billingMonth}-01`);
  const effectiveShopId = assignment.shopId || member.shopId;
  const shift = shifts.find(sh => sh.id === (assignment.shiftId || member.shiftId));
  const otMult = shift?.overtimeMultiplier || 1.5;

  const dailyEquivalent =
    member.payType === 'Monthly'
      ? member.basePay / 30
      : member.payType === 'Daily'
      ? member.basePay
      : member.basePay * 8;
  const hourlyRate = dailyEquivalent / 8;
  const unpaidDays = absentDays + leaveDays + halfDays * 0.5;
  const earnedBase =
    member.payType === 'Monthly'
      ? Math.max(0, Number((member.basePay - unpaidDays * dailyEquivalent).toFixed(0)))
      : Number(((presentDays + halfDays * 0.5) * dailyEquivalent).toFixed(0));
  const otPay = Number(((overtimeMinutes / 60) * hourlyRate * otMult).toFixed(0));
  const lateDeduction = Number(((lateMinutes / 60) * hourlyRate).toFixed(0));
  const grossEarned = Math.max(0, round2(earnedBase + otPay - lateDeduction));

  const monthAdvances = (store.staffAdvances || []).filter(
    a => a.staffId === member.id && a.date.startsWith(billingMonth)
  );
  const advancesDeducted = round2(monthAdvances.reduce((s, a) => s + Number(a.amount || 0), 0));

  const recognizedExpIds = new Set(
    (store.expenses || []).filter(e => isExpenseRecognized(e)).map(e => e.id)
  );
  const advancesAlreadyExpensed = round2(
    monthAdvances
      .filter(a => a.expensePosted && (!a.expenseId || recognizedExpIds.has(a.expenseId)))
      .reduce((s, a) => s + Number(a.amount || 0), 0)
  );

  const netPayable = Math.max(0, round2(grossEarned - advancesDeducted));
  const incrementalExpenseToRecognize = Math.max(0, round2(grossEarned - advancesAlreadyExpensed));

  return {
    staffId: member.id,
    staffName: member.name,
    shopId: effectiveShopId,
    billingMonth,
    presentDays,
    halfDays,
    leaveDays,
    absentDays,
    lateMinutes,
    overtimeMinutes,
    earnedBase,
    otPay,
    lateDeduction,
    grossEarned,
    advancesDeducted,
    advancesAlreadyExpensed,
    netPayable,
    incrementalExpenseToRecognize
  };
}

export function buildSalarySettlementTransaction(params: {
  store: AdminStoreData;
  member: StaffMember;
  billingMonth: string;
  paidDate: string;
  paymentMethod: 'CASH' | 'UPI' | 'BANK';
  approvedBy: string;
  isHqAdmin: boolean;
  notes?: string;
  operationId: string;
}): { ok: true; settlement: StaffSalarySettlement; expense?: AdminExpense } | { ok: false; error: string } {
  if (!params.isHqAdmin) {
    return { ok: false, error: 'Salary settlement approval & expense posting is restricted to HQ Admin.' };
  }
  const existing = (params.store.staffSalarySettlements || []).find(
    s => s.staffId === params.member.id && s.billingMonth === params.billingMonth && s.status === 'Settled'
  );
  if (existing) {
    if (existing.operationId && existing.operationId === params.operationId) {
      const existingExp = (params.store.expenses || []).find(e => e.id === existing.expenseId);
      return { ok: true, settlement: existing, expense: existingExp };
    }
    return {
      ok: false,
      error: `Salary for ${params.member.name} (${params.billingMonth}) is already settled. Reverse the prior expense before re-settling.`
    };
  }

  const summary = computeStaffMonthlyPayroll(params.store, params.member, params.billingMonth);
  const settlementId = `sal-${params.member.id}-${params.billingMonth}-${Date.now().toString(36)}`;
  const expenseId =
    summary.incrementalExpenseToRecognize > 0
      ? `exp-sal-${params.member.id}-${params.billingMonth}-${Date.now().toString(36)}`
      : undefined;

  const settlement: StaffSalarySettlement = {
    id: settlementId,
    staffId: params.member.id,
    staffName: params.member.name,
    shopId: summary.shopId,
    billingMonth: params.billingMonth,
    daysPresent: summary.presentDays + summary.halfDays * 0.5,
    overtimeMinutes: summary.overtimeMinutes,
    grossEarned: summary.grossEarned,
    advancesDeducted: summary.advancesDeducted,
    advancesAlreadyExpensed: summary.advancesAlreadyExpensed,
    netPayablePaid: summary.netPayable,
    expensePostedAmount: summary.incrementalExpenseToRecognize,
    paymentMethod: params.paymentMethod,
    paidDate: params.paidDate,
    approvedBy: params.approvedBy,
    expenseId,
    operationId: params.operationId,
    notes: params.notes?.trim() || undefined,
    status: 'Settled',
    createdAt: new Date().toISOString()
  };

  if (!expenseId) {
    return { ok: true, settlement };
  }

  const expense: AdminExpense = {
    id: expenseId,
    date: params.paidDate,
    title: `Staff Salary — ${params.member.name} (${params.billingMonth})`,
    category: 'Staff Salary',
    shopId: summary.shopId,
    amount: summary.incrementalExpenseToRecognize,
    status: 'Recognized',
    sourceModule: 'SALARY_SETTLEMENT',
    sourceRefId: settlementId,
    operationId: params.operationId,
    createdBy: params.approvedBy,
    paymentMode: params.paymentMethod,
    notes:
      summary.advancesAlreadyExpensed > 0
        ? `Gross ₹${summary.grossEarned} minus already-expensed advance ₹${summary.advancesAlreadyExpensed}`
        : params.notes
  };
  return { ok: true, settlement, expense };
}

export function buildExpenseReversal(params: {
  expense: AdminExpense;
  reason: string;
  actor: string;
}): { ok: true; reversedExpense: AdminExpense } | { ok: false; error: string } {
  if (params.expense.status === 'Reversed') {
    return { ok: false, error: 'This expense entry has already been reversed.' };
  }
  const cleanReason = params.reason.trim();
  if (!cleanReason) {
    return { ok: false, error: 'A reversal reason is required to preserve the accounting audit trail.' };
  }
  return {
    ok: true,
    reversedExpense: {
      ...params.expense,
      status: 'Reversed',
      reversalReason: cleanReason,
      updatedBy: params.actor,
      updatedAt: new Date().toISOString()
    }
  };
}

export interface ShopProfitabilityRow {
  shopId: string;
  shopCode: string;
  shopName: string;
  billCount: number;
  netSales: number;
  cogs: number;
  grossMargin: number;
  grossMarginPercent: number;
  rentExpense: number;
  electricityExpense: number;
  salaryAndAdvancesExpense: number;
  otherExpenses: number;
  totalRecognizedExpenses: number;
  netOperatingProfit: number;
  operatingMarginPercent: number;
  pendingRentLiability: number;
  pendingEbLiability: number;
}

export interface ShopProfitabilityMatrixResult {
  dateFrom: string;
  dateTo: string;
  expenseRecognitionBasis: string;
  rows: ShopProfitabilityRow[];
  totals: ShopProfitabilityRow;
}

export function computeShopProfitabilityMatrix(
  store: AdminStoreData,
  dateFrom: string,
  dateTo: string,
  scopedShopId?: string
): ShopProfitabilityMatrixResult {
  const targetShops: ShopProfile[] = (store.shops || []).filter(s => !scopedShopId || scopedShopId === 'all' || s.id === scopedShopId);
  const rows: ShopProfitabilityRow[] = [];

  const inRange = (iso?: string) => !!iso && iso >= dateFrom && iso <= dateTo;

  for (const shop of targetShops) {
    const recon = computeUnifiedFinancialReconciliationSummary(store, dateFrom, dateTo, shop.id);
    const recognizedExpenses = (store.expenses || []).filter(
      e => isExpenseRecognized(e) && e.shopId === shop.id && inRange(e.date)
    );
    let rentExpense = 0;
    let electricityExpense = 0;
    let salaryAndAdvancesExpense = 0;
    let otherExpenses = 0;
    for (const e of recognizedExpenses) {
      const cat = (e.category || '').trim();
      const amt = Number(e.amount || 0);
      if (cat === 'Shop Rent') rentExpense = round2(rentExpense + amt);
      else if (cat === 'Electricity (EB)') electricityExpense = round2(electricityExpense + amt);
      else if (cat === 'Staff Salary' || cat === 'Staff Salary Advance') salaryAndAdvancesExpense = round2(salaryAndAdvancesExpense + amt);
      else otherExpenses = round2(otherExpenses + amt);
    }
    const totalRecognizedExpenses = round2(
      rentExpense + electricityExpense + salaryAndAdvancesExpense + otherExpenses
    );
    const netOperatingProfit = round2(recon.grossProfit - totalRecognizedExpenses);
    const pendingRentLiability = round2(
      (store.shopRentPayments || [])
        .filter(p => p.shopId === shop.id && p.status === 'Pending' && inRange(p.dueDate))
        .reduce((s, p) => s + Math.max(0, Number(p.dueAmount || 0) - Number(p.paidAmount || 0)), 0)
    );
    const pendingEbLiability = round2(
      (store.ebBills || [])
        .filter(b => b.shopId === shop.id && b.paymentStatus === 'Pending' && inRange(b.readingDate))
        .reduce((s, b) => s + Math.max(0, Number(b.totalBillAmount || 0) - Number(b.paidAmount || 0)), 0)
    );

    rows.push({
      shopId: shop.id,
      shopCode: shop.code,
      shopName: shop.name,
      billCount: recon.billCount,
      netSales: recon.netSales,
      cogs: recon.cogs,
      grossMargin: recon.grossProfit,
      grossMarginPercent: recon.netSales > 0 ? round2((recon.grossProfit / recon.netSales) * 100) : 0,
      rentExpense,
      electricityExpense,
      salaryAndAdvancesExpense,
      otherExpenses,
      totalRecognizedExpenses,
      netOperatingProfit,
      operatingMarginPercent: recon.netSales > 0 ? round2((netOperatingProfit / recon.netSales) * 100) : 0,
      pendingRentLiability,
      pendingEbLiability
    });
  }

  const totalNetSales = round2(rows.reduce((s, r) => s + r.netSales, 0));
  const totalCogs = round2(rows.reduce((s, r) => s + r.cogs, 0));
  const totalGrossMargin = round2(rows.reduce((s, r) => s + r.grossMargin, 0));
  const totalRent = round2(rows.reduce((s, r) => s + r.rentExpense, 0));
  const totalEb = round2(rows.reduce((s, r) => s + r.electricityExpense, 0));
  const totalSalary = round2(rows.reduce((s, r) => s + r.salaryAndAdvancesExpense, 0));
  const totalOther = round2(rows.reduce((s, r) => s + r.otherExpenses, 0));
  const totalExp = round2(totalRent + totalEb + totalSalary + totalOther);
  const totalNetProfit = round2(totalGrossMargin - totalExp);

  const totals: ShopProfitabilityRow = {
    shopId: 'all',
    shopCode: 'ALL',
    shopName: scopedShopId && scopedShopId !== 'all' ? (rows[0]?.shopName || 'Selected Shop') : 'All Shops Combined',
    billCount: rows.reduce((s, r) => s + r.billCount, 0),
    netSales: totalNetSales,
    cogs: totalCogs,
    grossMargin: totalGrossMargin,
    grossMarginPercent: totalNetSales > 0 ? round2((totalGrossMargin / totalNetSales) * 100) : 0,
    rentExpense: totalRent,
    electricityExpense: totalEb,
    salaryAndAdvancesExpense: totalSalary,
    otherExpenses: totalOther,
    totalRecognizedExpenses: totalExp,
    netOperatingProfit: totalNetProfit,
    operatingMarginPercent: totalNetSales > 0 ? round2((totalNetProfit / totalNetSales) * 100) : 0,
    pendingRentLiability: round2(rows.reduce((s, r) => s + r.pendingRentLiability, 0)),
    pendingEbLiability: round2(rows.reduce((s, r) => s + r.pendingEbLiability, 0))
  };

  return {
    dateFrom,
    dateTo,
    expenseRecognitionBasis: 'Recognized Paid Expenses Only (Excludes Reversed Expenses & Pending Unpaid Rent/EB Liabilities; Salary Advances Expensed Once)',
    rows,
    totals
  };
}

export function validateStaffAllocationCandidate(
  existingAllocations: StaffAllocationRecord[],
  candidate: StaffAllocationRecord
): { ok: true } | { ok: false; error: string; conflictingAllocation: StaffAllocationRecord } {
  if (candidate.status !== 'Active') {
    return { ok: true };
  }
  const cFrom = candidate.effectiveFrom;
  const cTo = candidate.effectiveTo || '9999-12-31';
  if (!cFrom) {
    return { ok: false, error: 'Effective From date is required for staff allocation.', conflictingAllocation: candidate };
  }
  if (cTo < cFrom) {
    return { ok: false, error: 'Effective To date cannot precede Effective From date.', conflictingAllocation: candidate };
  }

  for (const existing of existingAllocations) {
    if (existing.id === candidate.id || existing.status !== 'Active' || existing.staffId !== candidate.staffId) {
      continue;
    }
    const eFrom = existing.effectiveFrom || '0000-01-01';
    const eTo = existing.effectiveTo || '9999-12-31';
    const datesOverlap = cFrom <= eTo && eFrom <= cTo;
    if (!datesOverlap) continue;

    // Weekly recurring shifts with mutually exclusive weekdays do not conflict
    if (
      candidate.allocationType === 'Weekly' &&
      existing.allocationType === 'Weekly' &&
      Array.isArray(candidate.weekdays) &&
      Array.isArray(existing.weekdays)
    ) {
      const candSet = new Set(candidate.weekdays);
      const weekdayOverlap = existing.weekdays.some(d => candSet.has(d));
      if (!weekdayOverlap) continue;
    }

    return {
      ok: false,
      conflictingAllocation: existing,
      error: `${candidate.staffName || candidate.staffId} already has an active ${existing.allocationType} allocation (${existing.effectiveFrom} to ${existing.effectiveTo || 'Ongoing'}) for shop ${existing.shopId}. End/reassign the active allocation first.`
    };
  }
  return { ok: true };
}

export function resolveEffectiveStaffAssignment(
  store: AdminStoreData,
  staffId: string,
  dateIso: string
): { shopId: string; shiftId: string; allocationType: string; allocationId?: string } {
  const member = (store.staff || []).find(s => s.id === staffId);
  const fallbackShopId = member?.shopId || store.shops?.[0]?.id || 'shop-1';
  const fallbackShiftId = member?.shiftId || store.shifts?.[0]?.id || 'shf-1';

  const matching = (store.staffAllocations || []).filter(a => {
    if (a.staffId !== staffId || a.status !== 'Active') return false;
    if (a.effectiveFrom && dateIso < a.effectiveFrom) return false;
    if (a.effectiveTo && dateIso > a.effectiveTo) return false;
    if (a.allocationType === 'Weekly' && Array.isArray(a.weekdays) && a.weekdays.length > 0) {
      const dow = new Date(`${dateIso}T00:00:00`).getDay();
      if (!a.weekdays.includes(dow)) return false;
    }
    return true;
  });

  if (matching.length === 0) {
    return { shopId: fallbackShopId, shiftId: fallbackShiftId, allocationType: 'Default' };
  }
  const priority: Record<StaffAllocationRecord['allocationType'], number> = {
    Temporary: 4,
    Weekly: 3,
    Effective: 2,
    Permanent: 1
  };
  matching.sort((a, b) => (priority[b.allocationType] || 0) - (priority[a.allocationType] || 0) || b.effectiveFrom.localeCompare(a.effectiveFrom));
  const top = matching[0];
  return {
    shopId: top.shopId || fallbackShopId,
    shiftId: top.shiftId || fallbackShiftId,
    allocationType: top.allocationType,
    allocationId: top.id
  };
}

export function buildOpeningStockBatchAndMovement(params: {
  product: Pick<AdminProduct, 'id' | 'code' | 'name' | 'unit' | 'purchasePrice'>;
  locationId: string; // 'Central' or shopId
  qty: number;
  actor: string;
  dateIso: string;
  binCode?: string;
}): { batch: StockBatchRecord; movement: StockMovementRecord } | null {
  const cleanQty = roundStock3(params.qty);
  if (cleanQty <= 0) return null;
  const stamp = params.dateIso.replace(/-/g, '');
  const batchNo = `OPEN-${stamp}-${params.product.code}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const batch: StockBatchRecord = {
    id: `batch-open-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    batchNo,
    productId: params.product.id,
    productName: params.product.name,
    locationId: params.locationId,
    binCode: params.binCode || (params.locationId === 'Central' ? 'RCV-DOCK' : `${params.locationId.toUpperCase()}-FLOOR`),
    qty: cleanQty,
    unit: params.product.unit,
    mfgDate: params.dateIso,
    expiryDate: undefined,
    unitCost: Number(params.product.purchasePrice || 0),
    sourceGrnNo: batchNo,
    status: 'Active'
  };
  const movement: StockMovementRecord = {
    id: `mv-open-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    movementType: 'OPENING_STOCK',
    productId: params.product.id,
    fromLocation: 'OPENING',
    toLocation: params.locationId,
    qty: cleanQty,
    referenceId: batchNo,
    lotNo: batchNo,
    actor: params.actor || 'Admin',
    note: `Opening stock (${cleanQty} ${params.product.unit}) seeded at ${params.locationId === 'Central' ? 'HQ Warehouse' : params.locationId}`,
    movementDate: params.dateIso,
    createdAt: new Date().toISOString()
  };
  return { batch, movement };
}
