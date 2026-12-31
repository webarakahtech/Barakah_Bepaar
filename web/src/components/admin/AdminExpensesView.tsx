import React, { useMemo, useState } from 'react';
import {
  Building2,
  Zap,
  Receipt,
  Plus,
  CheckCircle2,
  RotateCcw,
  Calculator,
  Trash2,
  Edit3
} from 'lucide-react';
import {
  AdminExpense,
  AdminStoreData,
  EbBillRecord,
  EbTariffConfig,
  EbTariffSlab,
  ShopRentConfig,
  STANDARD_EXPENSE_CATEGORIES,
  formatINR,
  isExpenseRecognized,
  localTodayStr
} from '../../lib/shopStore';
import {
  buildEbBillAndOptionalExpense,
  buildEditableEbTemplate,
  buildExpenseReversal,
  buildShopRentPaymentTransaction,
  calculateEbBillBreakdown
} from '../../lib/cr03ExpensesAndProfit';
import { generateOperationId } from '../../lib/offlineSync';
import { AdminConfirmFn, AdminDeltaResult, AdminNotifyFn } from './AdminNotifications';
import { AdminDeltaAction, getApiSessionIdentity } from '../../lib/apiClient';

interface AdminExpensesViewProps {
  store: AdminStoreData;
  searchQuery: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => Promise<AdminDeltaResult> | void;
  onNotify: AdminNotifyFn;
  onConfirm?: AdminConfirmFn;
  isEnglish?: boolean;
  currentUsername: string;
  isHqAdmin: boolean;
}

export const AdminExpensesView: React.FC<AdminExpensesViewProps> = ({
  store,
  searchQuery,
  onUpdateStore,
  onDeltaUpdate,
  onNotify,
  onConfirm,
  isEnglish = true,
  currentUsername,
  isHqAdmin
}) => {
  const [subTab, setSubTab] = useState<'ledger' | 'rent' | 'eb'>('ledger');
  const todayIso = localTodayStr(0);
  const currentMonth = todayIso.slice(0, 7);

  // ── Ledger state ────────────────────────────────────────────────────────────
  const [filterShopId, setFilterShopId] = useState<string>('all');
  const [filterCat, setFilterCat] = useState<string>('all');
  const [filterFrom, setFilterFrom] = useState<string>(`${currentMonth}-01`);
  const [filterTo, setFilterTo] = useState<string>(todayIso);
  const [showReversed, setShowReversed] = useState<boolean>(true);

  const [newExpDate, setNewExpDate] = useState<string>(todayIso);
  const [newExpShopId, setNewExpShopId] = useState<string>(store.shops[0]?.id || 'shop-1');
  const [newExpCategory, setNewExpCategory] = useState<string>('Logistics');
  const [newExpTitle, setNewExpTitle] = useState<string>('');
  const [newExpAmount, setNewExpAmount] = useState<string>('');
  const [newExpMode, setNewExpMode] = useState<'CASH' | 'UPI' | 'BANK'>('CASH');
  const [newExpNotes, setNewExpNotes] = useState<string>('');

  const [reverseTarget, setReverseTarget] = useState<AdminExpense | null>(null);
  const [reverseReason, setReverseReason] = useState<string>('');

  // ── Shop Rent state ─────────────────────────────────────────────────────────
  const [rentShopId, setRentShopId] = useState<string>(store.shops[0]?.id || 'shop-1');
  const existingRentCfg = (store.shopRentConfigs || []).find(c => c.shopId === rentShopId);
  const [rentLandlord, setRentLandlord] = useState<string>(existingRentCfg?.landlordName || '');
  const [rentPhone, setRentPhone] = useState<string>(existingRentCfg?.landlordPhone || '');
  const [rentMonthlyAmt, setRentMonthlyAmt] = useState<string>(existingRentCfg ? String(existingRentCfg.monthlyRent) : '25000');
  const [rentDueDay, setRentDueDay] = useState<string>(existingRentCfg ? String(existingRentCfg.dueDay) : '5');
  const [rentNotes, setRentNotes] = useState<string>(existingRentCfg?.notes || '');

  const [payRentMonth, setPayRentMonth] = useState<string>(currentMonth);
  const [payRentDate, setPayRentDate] = useState<string>(todayIso);
  const [payRentAmt, setPayRentAmt] = useState<string>(existingRentCfg ? String(existingRentCfg.monthlyRent) : '');
  const [payRentMode, setPayRentMode] = useState<'CASH' | 'UPI' | 'BANK'>('BANK');
  const [payRentRef, setPayRentRef] = useState<string>('');

  // Sync rent form when switching shop
  const handleSelectRentShop = (sid: string) => {
    setRentShopId(sid);
    const cfg = (store.shopRentConfigs || []).find(c => c.shopId === sid);
    setRentLandlord(cfg?.landlordName || '');
    setRentPhone(cfg?.landlordPhone || '');
    setRentMonthlyAmt(cfg ? String(cfg.monthlyRent) : '');
    setRentDueDay(cfg ? String(cfg.dueDay) : '5');
    setRentNotes(cfg?.notes || '');
    setPayRentAmt(cfg ? String(cfg.monthlyRent) : '');
  };

  // ── EB Tariff & Meter Calculator state ──────────────────────────────────────
  const [ebShopId, setEbShopId] = useState<string>(store.shops[0]?.id || 'shop-1');
  const initialEbCfg = (store.ebConfigs || []).find(c => c.shopId === ebShopId) || buildEditableEbTemplate(ebShopId);
  const [ebTariffName, setEbTariffName] = useState<string>(initialEbCfg.tariffName);
  const [ebMeterNo, setEbMeterNo] = useState<string>(initialEbCfg.meterNumber || '');
  const [ebTariffType, setEbTariffType] = useState<'Flat' | 'Slab'>(initialEbCfg.tariffType);
  const [ebFlatRate, setEbFlatRate] = useState<string>(String(initialEbCfg.flatRatePerUnit));
  const [ebSlabs, setEbSlabs] = useState<EbTariffSlab[]>(initialEbCfg.slabs || []);
  const [ebFixedCharge, setEbFixedCharge] = useState<string>(String(initialEbCfg.fixedMonthlyCharge));
  const [ebDutyPct, setEbDutyPct] = useState<string>(String(initialEbCfg.dutyPercent));
  const [ebSurcharge, setEbSurcharge] = useState<string>(String(initialEbCfg.additionalSurcharge));

  const [ebBillingMonth, setEbBillingMonth] = useState<string>(currentMonth);
  const [ebReadingDate, setEbReadingDate] = useState<string>(todayIso);
  const [ebBillNo, setEbBillNo] = useState<string>('');
  const [ebPrevReading, setEbPrevReading] = useState<string>(() => {
    const last = (store.ebBills || []).filter(b => b.shopId === ebShopId).sort((a, b) => b.readingDate.localeCompare(a.readingDate))[0];
    return last ? String(last.currentReading) : '0';
  });
  const [ebCurrReading, setEbCurrReading] = useState<string>('');
  const [ebPayStatus, setEbPayStatus] = useState<'Pending' | 'Paid'>('Paid');
  const [ebPayMode, setEbPayMode] = useState<'CASH' | 'UPI' | 'BANK'>('BANK');

  const handleSelectEbShop = (sid: string) => {
    setEbShopId(sid);
    const cfg = (store.ebConfigs || []).find(c => c.shopId === sid) || buildEditableEbTemplate(sid);
    setEbTariffName(cfg.tariffName);
    setEbMeterNo(cfg.meterNumber || '');
    setEbTariffType(cfg.tariffType);
    setEbFlatRate(String(cfg.flatRatePerUnit));
    setEbSlabs(cfg.slabs || []);
    setEbFixedCharge(String(cfg.fixedMonthlyCharge));
    setEbDutyPct(String(cfg.dutyPercent));
    setEbSurcharge(String(cfg.additionalSurcharge));
    const last = (store.ebBills || []).filter(b => b.shopId === sid).sort((a, b) => b.readingDate.localeCompare(a.readingDate))[0];
    setEbPrevReading(last ? String(last.currentReading) : '0');
    setEbCurrReading('');
  };

  const liveEbConfig: EbTariffConfig = useMemo(() => ({
    id: (store.ebConfigs || []).find(c => c.shopId === ebShopId)?.id || `eb-cfg-${ebShopId}`,
    shopId: ebShopId,
    tariffName: ebTariffName.trim() || 'Configured Shop Tariff',
    meterNumber: ebMeterNo.trim() || undefined,
    tariffType: ebTariffType,
    flatRatePerUnit: Number(ebFlatRate) || 0,
    slabs: ebSlabs,
    fixedMonthlyCharge: Number(ebFixedCharge) || 0,
    dutyPercent: Number(ebDutyPct) || 0,
    additionalSurcharge: Number(ebSurcharge) || 0
  }), [store.ebConfigs, ebShopId, ebTariffName, ebMeterNo, ebTariffType, ebFlatRate, ebSlabs, ebFixedCharge, ebDutyPct, ebSurcharge]);

  const liveEbPreview = useMemo(() => {
    if (ebCurrReading.trim() === '') return null;
    return calculateEbBillBreakdown({
      previousReading: Number(ebPrevReading) || 0,
      currentReading: Number(ebCurrReading) || 0,
      config: liveEbConfig
    });
  }, [ebPrevReading, ebCurrReading, liveEbConfig]);

  const shopNameOf = (sid: string) => {
    const s = store.shops.find(x => x.id === sid);
    return s ? `${s.code} · ${s.name}` : sid;
  };

  // ── Ledger filtering & metrics ──────────────────────────────────────────────
  const q = searchQuery.trim().toLowerCase();
  const filteredExpenses = useMemo(() => {
    return (store.expenses || [])
      .filter(e => {
        if (!showReversed && e.status === 'Reversed') return false;
        if (filterShopId !== 'all' && e.shopId !== filterShopId) return false;
        if (filterCat !== 'all' && e.category !== filterCat) return false;
        if (filterFrom && e.date < filterFrom) return false;
        if (filterTo && e.date > filterTo) return false;
        if (q) {
          const hay = `${e.title} ${e.category} ${e.notes || ''} ${e.sourceRefId || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  }, [store.expenses, filterShopId, filterCat, filterFrom, filterTo, showReversed, q]);

  const recognizedTotal = useMemo(
    () => filteredExpenses.filter(isExpenseRecognized).reduce((s, e) => s + Number(e.amount || 0), 0),
    [filteredExpenses]
  );
  const reversedCount = useMemo(
    () => filteredExpenses.filter(e => e.status === 'Reversed').length,
    [filteredExpenses]
  );

  const pendingRentCount = (store.shopRentConfigs || []).filter(cfg => {
    if (cfg.status !== 'Active') return false;
    return !(store.shopRentPayments || []).some(p => p.shopId === cfg.shopId && p.billingMonth === currentMonth && p.status === 'Paid');
  }).length;
  const pendingEbAmount = (store.ebBills || [])
    .filter(b => b.paymentStatus === 'Pending')
    .reduce((s, b) => s + Math.max(0, Number(b.totalBillAmount || 0) - Number(b.paidAmount || 0)), 0);

  // ── Handlers ────────────────────────────────────────────────────────────────
  const handleAddGeneralExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = Number(newExpAmount);
    if (!newExpTitle.trim() || !Number.isFinite(amt) || amt <= 0) {
      onNotify({ type: 'error', title: 'Invalid Expense', message: 'Enter an expense description and amount > ₹0.' });
      return;
    }
    const opId = generateOperationId('exp');
    const exp: AdminExpense = {
      id: `exp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      date: newExpDate || todayIso,
      title: newExpTitle.trim(),
      category: newExpCategory,
      shopId: newExpShopId,
      amount: Number(amt.toFixed(2)),
      status: 'Recognized',
      sourceModule: 'MANUAL',
      operationId: opId,
      createdBy: currentUsername,
      paymentMode: newExpMode,
      notes: newExpNotes.trim() || undefined
    };
    const nextStore: AdminStoreData = { ...store, expenses: [exp, ...(store.expenses || [])] };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'record_pos_event', { type: 'expense', data: exp, operationId: opId });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    setNewExpTitle('');
    setNewExpAmount('');
    setNewExpNotes('');
    onNotify({ type: 'success', title: 'Expense Recorded', message: `${formatINR(exp.amount)} (${exp.category}) added for ${shopNameOf(exp.shopId)}.` });
  };

  const handleConfirmReverse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reverseTarget) return;
    const rev = buildExpenseReversal({
      expense: reverseTarget,
      reason: reverseReason,
      actor: currentUsername
    });
    if (!rev.ok) {
      onNotify({ type: 'error', title: 'Reversal Rejected', message: rev.error });
      return;
    }
    const revExp = rev.reversedExpense;
    // Revert linked Rent / EB / Salary Settlement status cleanly without rewriting historical sales
    const nextRentPayments = (store.shopRentPayments || []).map(p =>
      p.expenseId === revExp.id ? { ...p, status: 'Pending' as const, paidAmount: 0 } : p
    );
    const nextEbBills = (store.ebBills || []).map(b =>
      b.expenseId === revExp.id ? { ...b, paymentStatus: 'Pending' as const, paidAmount: 0 } : b
    );
    const nextSalarySettlements = (store.staffSalarySettlements || []).map(s =>
      s.expenseId === revExp.id ? { ...s, status: 'Reversed' as const } : s
    );
    const nextAdvances = (store.staffAdvances || []).map(a =>
      a.expenseId === revExp.id ? { ...a, expensePosted: false } : a
    );
    const nextStore: AdminStoreData = {
      ...store,
      expenses: (store.expenses || []).map(x => (x.id === revExp.id ? revExp : x)),
      shopRentPayments: nextRentPayments,
      ebBills: nextEbBills,
      staffSalarySettlements: nextSalarySettlements,
      staffAdvances: nextAdvances
    };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'reverse_expense', {
        expenseId: revExp.id,
        reason: revExp.reversalReason,
        actor: currentUsername,
        operationId: generateOperationId('rev_exp')
      });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    setReverseTarget(null);
    setReverseReason('');
    onNotify({
      type: 'info',
      title: 'Expense Reversed',
      message: `Expense #${revExp.id} marked Reversed with audit trail.`
    });
  };

  const handleSaveRentConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const monthly = Number(rentMonthlyAmt);
    const due = Math.min(28, Math.max(1, Math.round(Number(rentDueDay) || 5)));
    if (!rentLandlord.trim() || !Number.isFinite(monthly) || monthly <= 0) {
      onNotify({ type: 'error', title: 'Invalid Rent Config', message: 'Enter Landlord name and Monthly Rent > ₹0.' });
      return;
    }
    const cfg: ShopRentConfig = {
      id: existingRentCfg?.id || `rent-cfg-${rentShopId}`,
      shopId: rentShopId,
      landlordName: rentLandlord.trim(),
      landlordPhone: rentPhone.trim() || undefined,
      monthlyRent: Number(monthly.toFixed(2)),
      dueDay: due,
      notes: rentNotes.trim() || undefined,
      status: 'Active',
      updatedBy: currentUsername,
      updatedAt: new Date().toISOString()
    };
    const nextConfigs = [
      ...(store.shopRentConfigs || []).filter(c => c.shopId !== rentShopId),
      cfg
    ];
    const nextStore = { ...store, shopRentConfigs: nextConfigs };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'upsert_shop_rent_config', { config: cfg, operationId: generateOperationId('rent_cfg') });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    setPayRentAmt(String(cfg.monthlyRent));
    onNotify({ type: 'success', title: 'Shop Rent Configuration Saved', message: `${shopNameOf(rentShopId)} monthly rent set to ${formatINR(cfg.monthlyRent)}.` });
  };

  const handleApproveAndPayRent = async (e: React.FormEvent) => {
    e.preventDefault();
    const sessionLevel = getApiSessionIdentity()?.role;
    const onlineOnlyBlocked = typeof navigator !== 'undefined' && !navigator.onLine;
    if (!isHqAdmin || (sessionLevel && sessionLevel !== 'Administrator')) {
      onNotify({ type: 'error', title: 'HQ Admin Only', message: 'Shop Rent approval is strictly restricted to HQ Admin.' });
      return;
    }
    if (onlineOnlyBlocked && onDeltaUpdate) {
      onNotify({ type: 'error', title: 'Online Connection Required', message: 'HQ Admin rent payment approval requires an active server connection (no offline auto-posting).' });
      return;
    }
    const opId = generateOperationId('pay_rent');
    const dueAmt = existingRentCfg?.monthlyRent || Number(payRentAmt) || 0;
    const res = buildShopRentPaymentTransaction({
      store,
      shopId: rentShopId,
      shopName: shopNameOf(rentShopId),
      billingMonth: payRentMonth,
      dueDate: `${payRentMonth}-${String(existingRentCfg?.dueDay || 5).padStart(2, '0')}`,
      dueAmount: dueAmt,
      paidAmount: Number(payRentAmt),
      paidDate: payRentDate,
      paymentMethod: payRentMode,
      referenceNo: payRentRef,
      approvedBy: currentUsername,
      isHqAdmin,
      rentConfigId: existingRentCfg?.id,
      operationId: opId
    });
    if (!res.ok) {
      onNotify({ type: 'error', title: 'Rent Payment Blocked', message: res.error });
      return;
    }
    const nextStore: AdminStoreData = {
      ...store,
      shopRentPayments: [res.payment, ...(store.shopRentPayments || []).filter(p => p.id !== res.payment.id)],
      expenses: [res.expense, ...(store.expenses || []).filter(x => x.id !== res.expense.id)]
    };
    if (onDeltaUpdate) {
      const apiRes = await onDeltaUpdate(nextStore, 'pay_shop_rent', {
        payment: res.payment,
        expense: res.expense,
        operationId: opId
      });
      if (apiRes && !apiRes.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    setPayRentRef('');
    onNotify({
      type: 'success',
      title: 'Shop Rent Paid & Expensed',
      message: `${formatINR(res.payment.paidAmount)} approved for ${shopNameOf(rentShopId)} (${payRentMonth}) and posted once to Shop Rent expense.`
    });
  };

  const handleSaveEbConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const cfgToSave: EbTariffConfig = {
      ...liveEbConfig,
      updatedBy: currentUsername,
      updatedAt: new Date().toISOString()
    };
    const nextConfigs = [...(store.ebConfigs || []).filter(c => c.shopId !== ebShopId), cfgToSave];
    const nextStore = { ...store, ebConfigs: nextConfigs };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'upsert_eb_config', { config: cfgToSave, operationId: generateOperationId('eb_cfg') });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    onNotify({ type: 'success', title: 'EB Tariff Saved', message: `Configurable EB tariff saved for ${shopNameOf(ebShopId)}.` });
  };

  const handleRecordEbBill = async (e: React.FormEvent) => {
    e.preventDefault();
    const opId = generateOperationId('eb_bill');
    const built = buildEbBillAndOptionalExpense({
      shopId: ebShopId,
      shopName: shopNameOf(ebShopId),
      config: liveEbConfig,
      billingMonth: ebBillingMonth,
      billNumber: ebBillNo,
      readingDate: ebReadingDate,
      previousReading: Number(ebPrevReading) || 0,
      currentReading: Number(ebCurrReading),
      paymentStatus: ebPayStatus,
      paidDate: ebPayStatus === 'Paid' ? ebReadingDate : undefined,
      paymentMethod: ebPayMode,
      approvedBy: currentUsername,
      operationId: opId
    });
    if (!built.ok) {
      onNotify({ type: 'error', title: 'Invalid EB Bill Calculation', message: built.error });
      return;
    }
    const nextStore: AdminStoreData = {
      ...store,
      ebBills: [built.ebBill, ...(store.ebBills || [])],
      ...(built.expense ? { expenses: [built.expense, ...(store.expenses || [])] } : {})
    };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'record_eb_bill', {
        ebBill: built.ebBill,
        expense: built.expense,
        operationId: opId
      });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    setEbPrevReading(String(built.ebBill.currentReading));
    setEbCurrReading('');
    setEbBillNo('');
    onNotify({
      type: 'success',
      title: built.expense ? 'EB Bill Paid & Expensed' : 'EB Bill Recorded (Pending)',
      message: `${built.ebBill.unitsConsumed} kWh -> ${formatINR(built.ebBill.totalBillAmount)} (${built.ebBill.paymentStatus}).`
    });
  };

  const handleMarkEbPaid = async (bill: EbBillRecord) => {
    if (bill.paymentStatus === 'Paid') return;
    const opId = generateOperationId('pay_eb');
    const expense: AdminExpense = {
      id: `exp-eb-${bill.id}-${Date.now().toString(36)}`,
      date: todayIso,
      title: `EB Electricity Bill — ${shopNameOf(bill.shopId)} (${bill.billingMonth}, ${bill.unitsConsumed} kWh)`,
      category: 'Electricity (EB)',
      shopId: bill.shopId,
      amount: bill.totalBillAmount,
      status: 'Recognized',
      sourceModule: 'EB_BILL',
      sourceRefId: bill.id,
      operationId: opId,
      createdBy: currentUsername,
      paymentMode: 'BANK',
      notes: bill.billNumber ? `EB Bill #${bill.billNumber}` : undefined
    };
    const updatedBill: EbBillRecord = {
      ...bill,
      paymentStatus: 'Paid',
      paidDate: todayIso,
      paymentMethod: 'BANK',
      paidAmount: bill.totalBillAmount,
      expenseId: expense.id,
      approvedBy: currentUsername
    };
    const nextStore: AdminStoreData = {
      ...store,
      ebBills: (store.ebBills || []).map(b => (b.id === bill.id ? updatedBill : b)),
      expenses: [expense, ...(store.expenses || [])]
    };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'pay_eb_bill', {
        ebBill: updatedBill,
        expense,
        operationId: opId
      });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    onNotify({ type: 'success', title: 'EB Bill Paid', message: `${formatINR(bill.totalBillAmount)} posted to Electricity (EB) expenses.` });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* KPI Strip */}
      <div className="bb-grid-4">
        <div className="bb-kpi-tile bb-kpi-tile--stack">
          <div className="bb-kpi-tile-label">{isEnglish ? 'Recognized Expenses (Filtered)' : 'அங்கீகரிக்கப்பட்ட செலவு'}</div>
          <div className="bb-kpi-tile-value" style={{ color: 'var(--bb-status-red)' }}>{formatINR(recognizedTotal)}</div>
          <div className="bb-kpi-tile-sub">{reversedCount} reversed entry excluded</div>
        </div>
        <div className="bb-kpi-tile bb-kpi-tile--stack">
          <div className="bb-kpi-tile-label">{isEnglish ? `Rent Pending (${currentMonth})` : 'வாடகை நிலுவை'}</div>
          <div className="bb-kpi-tile-value" style={{ color: pendingRentCount > 0 ? 'var(--bb-status-amber)' : 'var(--bb-status-green)' }}>{pendingRentCount} Shop(s)</div>
          <div className="bb-kpi-tile-sub">HQ Admin approval required</div>
        </div>
        <div className="bb-kpi-tile bb-kpi-tile--stack">
          <div className="bb-kpi-tile-label">{isEnglish ? 'Unpaid EB Liabilities' : 'நிலுவை EB பில்'}</div>
          <div className="bb-kpi-tile-value" style={{ color: pendingEbAmount > 0 ? 'var(--bb-status-amber)' : 'var(--bb-status-green)' }}>{formatINR(pendingEbAmount)}</div>
          <div className="bb-kpi-tile-sub">Excluded from Cash P&amp;L until paid</div>
        </div>
        <div className="bb-kpi-tile bb-kpi-tile--stack">
          <div className="bb-kpi-tile-label">{isEnglish ? 'Active EB Meters' : 'EB மீட்டர்கள்'}</div>
          <div className="bb-kpi-tile-value" style={{ color: 'var(--bb-accent-link)' }}>{(store.ebConfigs || []).length} / {store.shops.length}</div>
          <div className="bb-kpi-tile-sub">Configurable tariff per shop</div>
        </div>
      </div>

      {/* Navigation Chips */}
      <div className="bb-card" style={{ padding: '12px 16px', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button className={`bb-filter-chip ${subTab === 'ledger' ? 'active' : ''}`} onClick={() => setSubTab('ledger')}>
          <Receipt size={14} style={{ marginRight: 5 }} /> {isEnglish ? 'Complete Expense Ledger' : 'முழு செலவு பேரேடு'}
        </button>
        <button className={`bb-filter-chip ${subTab === 'rent' ? 'active' : ''}`} onClick={() => setSubTab('rent')}>
          <Building2 size={14} style={{ marginRight: 5 }} /> {isEnglish ? 'Shop Rent Window' : 'கடை வாடகை'}
        </button>
        <button className={`bb-filter-chip ${subTab === 'eb' ? 'active' : ''}`} onClick={() => setSubTab('eb')}>
          <Zap size={14} style={{ marginRight: 5 }} /> {isEnglish ? 'EB / Electricity Calculator' : 'மின்சாரம் / EB கணக்கீடு'}
        </button>
      </div>

      {/* 1. COMPLETE EXPENSE LEDGER */}
      {subTab === 'ledger' && (
        <>
          <div className="bb-card">
            <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 10 }}>
              {isEnglish ? 'Record General / Shop Expense' : 'பொது / கடை செலவு பதிவு'}
            </div>
            <form onSubmit={handleAddGeneralExpense} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, alignItems: 'end' }}>
              <div>
                <label className="bb-label">{isEnglish ? 'Shop *' : 'கடை *'}</label>
                <select className="bb-input" value={newExpShopId} onChange={e => setNewExpShopId(e.target.value)}>
                  {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
                </select>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Category *' : 'வகை *'}</label>
                <select className="bb-input" value={newExpCategory} onChange={e => setNewExpCategory(e.target.value)}>
                  {STANDARD_EXPENSE_CATEGORIES.filter(c => c !== 'Shop Rent').map(c => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Date *' : 'தேதி *'}</label>
                <input type="date" className="bb-input" value={newExpDate} onChange={e => setNewExpDate(e.target.value)} />
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Description *' : 'விளக்கம் *'}</label>
                <input className="bb-input" required value={newExpTitle} onChange={e => setNewExpTitle(e.target.value)} placeholder="e.g. Auto freight, tea, packing" />
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Amount (₹) *' : 'தொகை (₹) *'}</label>
                <input type="number" step="0.01" min="0.01" className="bb-input" required value={newExpAmount} onChange={e => setNewExpAmount(e.target.value)} />
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Mode' : 'முறை'}</label>
                <select className="bb-input" value={newExpMode} onChange={e => setNewExpMode(e.target.value as 'CASH' | 'UPI' | 'BANK')}>
                  <option value="CASH">CASH</option>
                  <option value="UPI">UPI</option>
                  <option value="BANK">BANK</option>
                </select>
              </div>
              <button type="submit" className="bb-btn bb-btn-primary">
                <Plus size={14} /> {isEnglish ? 'Post Expense' : 'செலவைச் சேர்'}
              </button>
            </form>
          </div>

          <div className="bb-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                {isEnglish ? 'Recognized & Reversed Expense Audit Register' : 'செலவு தணிக்கை பட்டியல்'} ({filteredExpenses.length})
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select className="bb-input" value={filterShopId} onChange={e => setFilterShopId(e.target.value)} style={{ width: 140 }}>
                  <option value="all">{isEnglish ? 'All Shops' : 'அனைத்து கடைகள்'}</option>
                  {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
                </select>
                <select className="bb-input" value={filterCat} onChange={e => setFilterCat(e.target.value)} style={{ width: 155 }}>
                  <option value="all">{isEnglish ? 'All Categories' : 'அனைத்து வகைகள்'}</option>
                  {STANDARD_EXPENSE_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <input type="date" className="bb-input" value={filterFrom} onChange={e => setFilterFrom(e.target.value)} style={{ width: 135 }} />
                <input type="date" className="bb-input" value={filterTo} onChange={e => setFilterTo(e.target.value)} style={{ width: 135 }} />
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
                  <input type="checkbox" checked={showReversed} onChange={e => setShowReversed(e.target.checked)} />
                  {isEnglish ? 'Show Reversed' : 'ரத்து செய்யப்பட்டவை'}
                </label>
              </div>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>{isEnglish ? 'Date' : 'தேதி'}</th>
                    <th>{isEnglish ? 'Shop' : 'கடை'}</th>
                    <th>{isEnglish ? 'Category' : 'வகை'}</th>
                    <th>{isEnglish ? 'Description / Source' : 'விளக்கம்'}</th>
                    <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                    <th style={{ textAlign: 'right' }}>{isEnglish ? 'Amount' : 'தொகை'}</th>
                    <th style={{ textAlign: 'right' }}>{isEnglish ? 'Action' : 'செயல்'}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredExpenses.map(exp => {
                    const isRev = exp.status === 'Reversed';
                    return (
                      <tr key={exp.id} style={{ opacity: isRev ? 0.65 : 1 }}>
                        <td>{exp.date}</td>
                        <td style={{ fontWeight: 600 }}>{shopNameOf(exp.shopId)}</td>
                        <td><span className="bb-badge">{exp.category}</span></td>
                        <td>
                          <div style={{ fontWeight: 600, textDecoration: isRev ? 'line-through' : 'none' }}>{exp.title}</div>
                          {(exp.notes || exp.reversalReason || exp.createdBy) && (
                            <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>
                              {exp.reversalReason ? `Reversed (${exp.updatedBy}): ${exp.reversalReason}` : (exp.notes || `By ${exp.createdBy || 'SYSTEM'}`)}
                            </div>
                          )}
                        </td>
                        <td>
                          <span className={`bb-badge ${isRev ? 'bb-badge-red' : 'bb-badge-green'}`}>
                            {exp.status || 'Recognized'}
                          </span>
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 700, color: isRev ? 'var(--bb-text-muted)' : 'var(--bb-status-red)' }}>
                          {formatINR(exp.amount)}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {!isRev && (
                            <button
                              type="button"
                              className="bb-btn-outline"
                              style={{ padding: '4px 8px', fontSize: 11.5 }}
                              onClick={() => {
                                setReverseTarget(exp);
                                setReverseReason('');
                              }}
                            >
                              <RotateCcw size={12} /> {isEnglish ? 'Reverse' : 'ரத்து செய்'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {filteredExpenses.length === 0 && (
                    <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--bb-text-muted)', padding: 18 }}>No expense entries match these filters.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* 2. SHOP RENT WINDOW */}
      {subTab === 'rent' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 16 }}>
          <div className="bb-card">
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>
              {isEnglish ? 'Per-Shop Rent Configuration' : 'கடை வாடகை அமைப்பு'}
            </h3>
            <form onSubmit={handleSaveRentConfig} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <label className="bb-label">{isEnglish ? 'Shop *' : 'கடை *'}</label>
                <select className="bb-input" value={rentShopId} onChange={e => handleSelectRentShop(e.target.value)}>
                  {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
                </select>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Landlord Name *' : 'உரிமையாளர் பெயர் *'}</label>
                  <input className="bb-input" required value={rentLandlord} onChange={e => setRentLandlord(e.target.value)} placeholder="e.g. Haji A. Rahman" />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Landlord Phone' : 'தொலைபேசி'}</label>
                  <input className="bb-input" value={rentPhone} onChange={e => setRentPhone(e.target.value)} />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Monthly Rent (₹) *' : 'மாத வாடகை (₹) *'}</label>
                  <input type="number" step="0.01" min="1" className="bb-input" required value={rentMonthlyAmt} onChange={e => setRentMonthlyAmt(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Due Day (1–28)' : 'கடைசி நாள் (1–28)'}</label>
                  <input type="number" min="1" max="28" className="bb-input" value={rentDueDay} onChange={e => setRentDueDay(e.target.value)} />
                </div>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Agreement Note' : 'ஒப்பந்த குறிப்பு'}</label>
                <input className="bb-input" value={rentNotes} onChange={e => setRentNotes(e.target.value)} />
              </div>
              <button type="submit" className="bb-btn bb-btn-outline">
                <Edit3 size={14} /> {isEnglish ? 'Save Shop Rent Terms' : 'வாடகை விவரத்தைச் சேமி'}
              </button>
            </form>
          </div>

          <div className="bb-card">
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>
              {isEnglish ? 'Approve & Pay Monthly Shop Rent (HQ Admin)' : 'மாத வாடகை அனுமதி & பதிவு (HQ Admin)'}
            </h3>
            <form onSubmit={handleApproveAndPayRent} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Billing Month *' : 'மாதம் *'}</label>
                  <input type="month" className="bb-input" required value={payRentMonth} onChange={e => setPayRentMonth(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Payment Date *' : 'செலுத்திய தேதி *'}</label>
                  <input type="date" className="bb-input" required value={payRentDate} onChange={e => setPayRentDate(e.target.value)} />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Rent Amount Paid (₹) *' : 'செலுத்திய வாடகை (₹) *'}</label>
                  <input type="number" step="0.01" min="1" className="bb-input" required value={payRentAmt} onChange={e => setPayRentAmt(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Mode' : 'முறை'}</label>
                  <select className="bb-input" value={payRentMode} onChange={e => setPayRentMode(e.target.value as 'CASH' | 'UPI' | 'BANK')}>
                    <option value="BANK">BANK</option>
                    <option value="UPI">UPI</option>
                    <option value="CASH">CASH</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Receipt / UTR Reference' : 'ரசீது / UTR எண்'}</label>
                <input className="bb-input" value={payRentRef} onChange={e => setPayRentRef(e.target.value)} placeholder="Optional" />
              </div>
              <button type="submit" className="bb-btn bb-btn-primary">
                <CheckCircle2 size={14} /> {isEnglish ? 'Approve & Post Rent Expense' : 'அனுமதி & வாடகை செலவு சேர்'}
              </button>
            </form>
          </div>

          <div className="bb-card" style={{ gridColumn: '1 / -1' }}>
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>
              {isEnglish ? `Monthly Rent Register (${payRentMonth})` : `மாத வாடகை பட்டியல் (${payRentMonth})`}
            </h3>
            <table className="bb-table">
              <thead>
                <tr>
                  <th>{isEnglish ? 'Shop' : 'கடை'}</th>
                  <th>{isEnglish ? 'Landlord' : 'உரிமையாளர்'}</th>
                  <th>{isEnglish ? 'Configured Monthly Rent' : 'மாத வாடகை'}</th>
                  <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                  <th>{isEnglish ? 'Paid Date / Mode' : 'செலுத்திய தேதி'}</th>
                  <th style={{ textAlign: 'right' }}>{isEnglish ? 'Paid Amount' : 'தொகை'}</th>
                </tr>
              </thead>
              <tbody>
                {store.shops.map(sh => {
                  const cfg = (store.shopRentConfigs || []).find(c => c.shopId === sh.id);
                  const payment = (store.shopRentPayments || []).find(p => p.shopId === sh.id && p.billingMonth === payRentMonth && p.status === 'Paid');
                  return (
                    <tr key={sh.id}>
                      <td style={{ fontWeight: 700 }}>{sh.code} · {sh.name}</td>
                      <td>{cfg?.landlordName || '— Not Configured —'}</td>
                      <td>{cfg ? formatINR(cfg.monthlyRent) : '—'}</td>
                      <td>
                        <span className={`bb-badge ${payment ? 'bb-badge-green' : cfg ? 'bb-badge-amber' : 'bb-badge-neutral'}`}>
                          {payment ? 'Paid' : cfg ? 'Pending' : 'No Lease Set'}
                        </span>
                      </td>
                      <td>{payment ? `${payment.paidDate} (${payment.paymentMethod})` : '—'}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{payment ? formatINR(payment.paidAmount) : '₹0.00'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 3. EB / ELECTRICITY BILL CALCULATOR */}
      {subTab === 'eb' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 16 }}>
          <div className="bb-card">
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>
              {isEnglish ? 'Configurable Shop EB Tariff & Meter Setup' : 'கடை EB கட்டண விகிதம் & மீட்டர்'}
            </h3>
            <form onSubmit={handleSaveEbConfig} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Shop *' : 'கடை *'}</label>
                  <select className="bb-input" value={ebShopId} onChange={e => handleSelectEbShop(e.target.value)}>
                    {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Meter Number' : 'மீட்டர் எண்'}</label>
                  <input className="bb-input" value={ebMeterNo} onChange={e => setEbMeterNo(e.target.value)} placeholder="e.g. SC-04-8821" />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Tariff Plan Name *' : 'கட்டண திட்டம் *'}</label>
                  <input className="bb-input" required value={ebTariffName} onChange={e => setEbTariffName(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Tariff Mode' : 'கணக்கீட்டு முறை'}</label>
                  <select className="bb-input" value={ebTariffType} onChange={e => setEbTariffType(e.target.value as 'Flat' | 'Slab')}>
                    <option value="Flat">Flat ₹/Unit (kWh)</option>
                    <option value="Slab">Progressive Unit Slabs</option>
                  </select>
                </div>
              </div>

              {ebTariffType === 'Flat' ? (
                <div>
                  <label className="bb-label">{isEnglish ? 'Rate per kWh Unit (₹)' : 'யூனிட் விலை (₹)'}</label>
                  <input type="number" step="0.01" min="0" className="bb-input" value={ebFlatRate} onChange={e => setEbFlatRate(e.target.value)} />
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, borderRadius: 8, background: 'var(--bb-surface-soft)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: 12, fontWeight: 700 }}>User-Configured Energy Slabs</span>
                    <button
                      type="button"
                      className="bb-btn-outline"
                      style={{ padding: '3px 8px', fontSize: 11 }}
                      onClick={() => {
                        const prevEnd = ebSlabs.length > 0 ? Number(ebSlabs[ebSlabs.length - 1].toUnit ?? 500) : 0;
                        setEbSlabs([...ebSlabs, { fromUnit: prevEnd, toUnit: null, ratePerUnit: 8 }]);
                      }}
                    >
                      <Plus size={12} /> Add Slab
                    </button>
                  </div>
                  {ebSlabs.map((slab, idx) => (
                    <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 30px', gap: 6, alignItems: 'center' }}>
                      <input type="number" min="0" className="bb-input" value={slab.fromUnit} placeholder="From"
                        onChange={e => setEbSlabs(ebSlabs.map((x, i) => i === idx ? { ...x, fromUnit: Number(e.target.value) || 0 } : x))} />
                      <input type="number" min="1" className="bb-input" value={slab.toUnit ?? ''} placeholder="∞ (blank)"
                        onChange={e => setEbSlabs(ebSlabs.map((x, i) => i === idx ? { ...x, toUnit: e.target.value === '' ? null : Number(e.target.value) } : x))} />
                      <input type="number" step="0.01" min="0" className="bb-input" value={slab.ratePerUnit} placeholder="₹/kWh"
                        onChange={e => setEbSlabs(ebSlabs.map((x, i) => i === idx ? { ...x, ratePerUnit: Number(e.target.value) || 0 } : x))} />
                      <button type="button" className="bb-btn-outline" style={{ padding: 4 }} onClick={() => setEbSlabs(ebSlabs.filter((_, i) => i !== idx))}>
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="bb-grid-3">
                <div>
                  <label className="bb-label">{isEnglish ? 'Fixed Charge (₹)' : 'நிலையான கட்டணம் (₹)'}</label>
                  <input type="number" step="0.01" min="0" className="bb-input" value={ebFixedCharge} onChange={e => setEbFixedCharge(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Elec. Duty (%)' : 'வரி (%)'}</label>
                  <input type="number" step="0.01" min="0" className="bb-input" value={ebDutyPct} onChange={e => setEbDutyPct(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Surcharge (₹)' : 'கூடுதல் கட்டணம் (₹)'}</label>
                  <input type="number" step="0.01" min="0" className="bb-input" value={ebSurcharge} onChange={e => setEbSurcharge(e.target.value)} />
                </div>
              </div>
              <button type="submit" className="bb-btn bb-btn-outline">
                {isEnglish ? 'Save Tariff Configuration' : 'கட்டண அமைப்பைச் சேமி'}
              </button>
            </form>
          </div>

          <div className="bb-card">
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
              <Calculator size={16} /> {isEnglish ? 'EB Meter Reading & Auto Bill Calculator' : 'EB மீட்டர் & பில் கணக்கீடு'}
            </h3>
            <form onSubmit={handleRecordEbBill} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="bb-grid-3">
                <div>
                  <label className="bb-label">{isEnglish ? 'Month *' : 'மாதம் *'}</label>
                  <input type="month" className="bb-input" required value={ebBillingMonth} onChange={e => setEbBillingMonth(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Reading Date *' : 'தேதி *'}</label>
                  <input type="date" className="bb-input" required value={ebReadingDate} onChange={e => setEbReadingDate(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'EB Bill No' : 'பில் எண்'}</label>
                  <input className="bb-input" value={ebBillNo} onChange={e => setEbBillNo(e.target.value)} placeholder="Optional" />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Previous Reading (kWh) *' : 'முந்தைய அளவு *'}</label>
                  <input type="number" step="0.001" min="0" className="bb-input" required value={ebPrevReading} onChange={e => setEbPrevReading(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Current Reading (kWh) *' : 'தற்போதைய அளவு *'}</label>
                  <input type="number" step="0.001" min="0" className="bb-input" required value={ebCurrReading} onChange={e => setEbCurrReading(e.target.value)} />
                </div>
              </div>

              {liveEbPreview && (
                <div style={{ padding: 10, borderRadius: 8, background: 'var(--bb-surface-soft)', fontSize: 12.5 }}>
                  {!liveEbPreview.ok ? (
                    <div style={{ color: 'var(--bb-status-red)', fontWeight: 700 }}>{liveEbPreview.error}</div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>Units Consumed: <strong>{liveEbPreview.breakdown.unitsConsumed} kWh</strong></span>
                        <span>Energy: <strong>{formatINR(liveEbPreview.breakdown.energyCharges)}</strong></span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
                        <span>Fixed + Duty + Surcharge:</span>
                        <span>{formatINR(liveEbPreview.breakdown.fixedCharges + liveEbPreview.breakdown.dutyAmount + liveEbPreview.breakdown.additionalSurcharge)}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 14, fontWeight: 800, color: 'var(--bb-accent-link)' }}>
                        <span>Total EB Bill:</span>
                        <span>{formatINR(liveEbPreview.breakdown.totalBillAmount)}</span>
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Payment Status' : 'கட்டண நிலை'}</label>
                  <select className="bb-input" value={ebPayStatus} onChange={e => setEbPayStatus(e.target.value as 'Pending' | 'Paid')}>
                    <option value="Paid">Paid Now (Post to Expenses)</option>
                    <option value="Pending">Pending Liability (Do Not Expense Yet)</option>
                  </select>
                </div>
                {ebPayStatus === 'Paid' && (
                  <div>
                    <label className="bb-label">{isEnglish ? 'Mode' : 'முறை'}</label>
                    <select className="bb-input" value={ebPayMode} onChange={e => setEbPayMode(e.target.value as 'CASH' | 'UPI' | 'BANK')}>
                      <option value="BANK">BANK</option>
                      <option value="UPI">UPI</option>
                      <option value="CASH">CASH</option>
                    </select>
                  </div>
                )}
              </div>
              <button type="submit" className="bb-btn bb-btn-primary">
                <CheckCircle2 size={14} /> {ebPayStatus === 'Paid' ? 'Save EB Bill & Post Expense' : 'Record Pending EB Bill'}
              </button>
            </form>
          </div>

          <div className="bb-card" style={{ gridColumn: '1 / -1' }}>
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>
              {isEnglish ? 'Electricity / EB Bills History' : 'EB மின்சார பில் வரலாறு'}
            </h3>
            <table className="bb-table">
              <thead>
                <tr>
                  <th>{isEnglish ? 'Month' : 'மாதம்'}</th>
                  <th>{isEnglish ? 'Shop' : 'கடை'}</th>
                  <th>{isEnglish ? 'Readings (Prev → Curr)' : 'அளவு (முந்தைய → தற்போது)'}</th>
                  <th>{isEnglish ? 'Units (kWh)' : 'யூனிட்'}</th>
                  <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                  <th style={{ textAlign: 'right' }}>{isEnglish ? 'Total Bill' : 'மொத்த பில்'}</th>
                  <th style={{ textAlign: 'right' }}>{isEnglish ? 'Action' : 'செயல்'}</th>
                </tr>
              </thead>
              <tbody>
                {(store.ebBills || []).map(b => (
                  <tr key={b.id}>
                    <td style={{ fontWeight: 700 }}>{b.billingMonth}</td>
                    <td>{shopNameOf(b.shopId)}</td>
                    <td style={{ fontFamily: 'monospace' }}>{b.previousReading} → {b.currentReading}</td>
                    <td>{b.unitsConsumed} kWh</td>
                    <td>
                      <span className={`bb-badge ${b.paymentStatus === 'Paid' ? 'bb-badge-green' : 'bb-badge-amber'}`}>
                        {b.paymentStatus}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right', fontWeight: 700 }}>{formatINR(b.totalBillAmount)}</td>
                    <td style={{ textAlign: 'right' }}>
                      {b.paymentStatus === 'Pending' && (
                        <button type="button" className="bb-btn bb-btn-primary" style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => void handleMarkEbPaid(b)}>
                          Mark Paid
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {(store.ebBills || []).length === 0 && (
                  <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--bb-text-muted)', padding: 16 }}>No EB bills recorded yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Reversal Audit Modal */}
      {reverseTarget && (
        <div className="bb-modal-backdrop" onClick={() => setReverseTarget(null)}>
          <div className="bb-modal-card" style={{ maxWidth: 440 }} onClick={e => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 8px 0', fontSize: 15 }}>Reverse Expense Entry</h3>
            <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginBottom: 10 }}>
              {reverseTarget.title} · <strong>{formatINR(reverseTarget.amount)}</strong> ({reverseTarget.date})
            </div>
            <form onSubmit={handleConfirmReverse} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="bb-label">Audit Reason *</label>
              <input className="bb-input" required value={reverseReason} onChange={e => setReverseReason(e.target.value)} placeholder="e.g. Duplicate entry / Landlord cheque cancelled" />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="bb-btn bb-btn-outline" onClick={() => setReverseTarget(null)}>Cancel</button>
                <button type="submit" className="bb-btn bb-btn-primary">Confirm Reversal</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
