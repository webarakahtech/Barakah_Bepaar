import React, { useState, useMemo } from 'react';
import {
  Fingerprint,
  Users,
  Clock,
  IndianRupee,
  Plus,
  CheckCircle2,
  AlertTriangle,
  Download,
  Printer,
  Edit3,
  Trash2,
  X,
  LogIn,
  LogOut,
  ShieldCheck,
  Wallet
} from 'lucide-react';
import {
  AdminStoreData,
  StaffMember,
  StaffShift,
  StaffAllocationRecord,
  AttendancePunchRecord,
  StaffAdvanceRecord,
  AdminExpense,
  formatINR,
  exportRowsToCSV,
  recordStaffAttendancePunch,
  localTodayStr
} from '../../lib/shopStore';
import {
  buildSalarySettlementTransaction,
  computeStaffMonthlyPayroll,
  resolveEffectiveStaffAssignment,
  validateStaffAllocationCandidate
} from '../../lib/cr03ExpensesAndProfit';
import { STORE_SYNCED_EVENT, generateOperationId } from '../../lib/offlineSync';
import { AdminNotifyFn, AdminConfirmFn, AdminDeltaResult } from './AdminNotifications';
import { AdminDeltaAction, getApiSessionIdentity } from '../../lib/apiClient';

interface AdminStaffViewProps {
  store: AdminStoreData;
  searchQuery: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => Promise<AdminDeltaResult> | void;
  onNotify?: AdminNotifyFn;
  onConfirm?: AdminConfirmFn;
  isEnglish?: boolean;
}

function parseMinutes(hhmm?: string): number | null {
  if (!hhmm || !hhmm.includes(':')) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function nowHHMM(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export const AdminStaffView: React.FC<AdminStaffViewProps> = ({
  store,
  searchQuery,
  onUpdateStore,
  onDeltaUpdate,
  onNotify,
  onConfirm,
  isEnglish = true
}) => {
  const [subTab, setSubTab] = useState<'attendance' | 'directory' | 'shifts' | 'allocations' | 'payroll'>('attendance');
  const [selectedDate, setSelectedDate] = useState(() => localTodayStr(0));
  const [shopFilter, setShopFilter] = useState<string>('ALL');

  const staffList = store.staff || [];
  const shifts = store.shifts || [];
  const logs = store.attendanceLogs || [];
  const advances = store.staffAdvances || [];
  const allocations = store.staffAllocations || [];
  const salarySettlements = store.staffSalarySettlements || [];

  // Staff Shop & Shift Allocation state
  const [allocStaffId, setAllocStaffId] = useState<string>(staffList[0]?.id || '');
  const [allocShopId, setAllocShopId] = useState<string>(store.shops[0]?.id || 'shop-1');
  const [allocShiftId, setAllocShiftId] = useState<string>(shifts[0]?.id || 'shf-1');
  const [allocType, setAllocType] = useState<StaffAllocationRecord['allocationType']>('Permanent');
  const [allocFrom, setAllocFrom] = useState<string>(() => localTodayStr(0));
  const [allocTo, setAllocTo] = useState<string>('');
  const [allocWeekdays, setAllocWeekdays] = useState<number[]>([1, 2, 3, 4, 5, 6]);
  const [allocNotes, setAllocNotes] = useState<string>('');
  const [endOverlapOnSave, setEndOverlapOnSave] = useState<boolean>(false);
  const [rosterDate, setRosterDate] = useState<string>(() => localTodayStr(0));

  // Biometric Punch Simulator State
  const [simStaffId, setSimStaffId] = useState<string>(staffList[0]?.id || '');
  const [simMethod, setSimMethod] = useState<'Fingerprint' | 'RFID' | 'PIN'>('Fingerprint');
  const [simTime, setSimTime] = useState<string>(() => nowHHMM());

  // Add/Edit Staff Modal
  const [staffModalOpen, setStaffModalOpen] = useState(false);
  const [editingStaffId, setEditingStaffId] = useState<string | null>(null);
  const [stfName, setStfName] = useState('');
  const [stfPhone, setStfPhone] = useState('');
  const [stfRole, setStfRole] = useState<StaffMember['role']>('Cashier');
  const [stfShopId, setStfShopId] = useState(store.shops[0]?.id || 'shop-1');
  const [stfShiftId, setStfShiftId] = useState(shifts[0]?.id || 'shf-1');
  const [stfPayType, setStfPayType] = useState<StaffMember['payType']>('Monthly');
  const [stfBasePay, setStfBasePay] = useState('15000');
  const [stfDeviceId, setStfDeviceId] = useState('');
  const [stfFingerEnrolled, setStfFingerEnrolled] = useState(true);
  const [stfRfid, setStfRfid] = useState('');

  // Shift Modal
  const [shiftModalOpen, setShiftModalOpen] = useState(false);
  const [editingShiftId, setEditingShiftId] = useState<string | null>(null);
  const [shfName, setShfName] = useState('');
  const [shfShopId, setShfShopId] = useState<string>('');
  const [shfStart, setShfStart] = useState('09:00');
  const [shfEnd, setShfEnd] = useState('18:00');
  const [shfGrace, setShfGrace] = useState('15');
  const [shfOtMult, setShfOtMult] = useState('1.5');

  // Advance Modal
  const [advModalOpen, setAdvModalOpen] = useState(false);
  const [advStaffId, setAdvStaffId] = useState(staffList[0]?.id || '');
  const [advAmount, setAdvAmount] = useState('1000');
  const [advMethod, setAdvMethod] = useState<'CASH' | 'UPI'>('CASH');
  const [advNote, setAdvNote] = useState('Salary advance');
  const [advPostExpense, setAdvPostExpense] = useState(true);

  const q = searchQuery.trim().toLowerCase();

  const filteredStaff = useMemo(() => {
    return staffList.filter(s => {
      if (shopFilter !== 'ALL' && s.shopId !== shopFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.empCode.toLowerCase().includes(q) ||
        s.role.toLowerCase().includes(q) ||
        s.phone.includes(q)
      );
    });
  }, [staffList, shopFilter, q]);

  const dateLogs = useMemo(() => {
    return logs.filter(l => {
      if (l.date !== selectedDate) return false;
      if (shopFilter !== 'ALL' && l.shopId !== shopFilter) return false;
      if (!q) return true;
      return l.staffName.toLowerCase().includes(q) || l.empCode.toLowerCase().includes(q);
    });
  }, [logs, selectedDate, shopFilter, q]);

  // Payroll summary for selected month (YYYY-MM) using CR-03 unified non-double-counting engine
  const monthPrefix = selectedDate.slice(0, 7);
  const payrollRows = useMemo(() => {
    return filteredStaff.map(member => {
      const mLogs = logs.filter(l => l.staffId === member.id && l.date.startsWith(monthPrefix));
      const summary = computeStaffMonthlyPayroll(store, member, monthPrefix);
      const settled = salarySettlements.find(
        s => s.staffId === member.id && s.billingMonth === monthPrefix && s.status === 'Settled'
      );
      return {
        member,
        presentDays: summary.presentDays,
        halfDays: summary.halfDays,
        leaveDays: summary.leaveDays,
        absentDays: summary.absentDays,
        lateMins: summary.lateMinutes,
        otMins: summary.overtimeMinutes,
        earnedBase: summary.earnedBase,
        otPay: summary.otPay,
        lateDeduction: summary.lateDeduction,
        grossEarned: summary.grossEarned,
        staffAdv: summary.advancesDeducted,
        advAlreadyExpensed: summary.advancesAlreadyExpensed,
        netPayable: summary.netPayable,
        incrementalExpense: summary.incrementalExpenseToRecognize,
        settled,
        logCount: mLogs.length
      };
    });
  }, [filteredStaff, logs, store, monthPrefix, salarySettlements]);

  // KPI Metrics for today
  const todayStr = localTodayStr(0);
  const todayLogs = logs.filter(l => l.date === todayStr);
  const onDutyCount = todayLogs.filter(l => l.status === 'Present' || l.status === 'Late').length;
  const lateCount = todayLogs.filter(l => l.status === 'Late').length;
  const leaveCount = todayLogs.filter(l => l.status === 'Leave' || l.status === 'Absent').length;
  const enrolledCount = staffList.filter(s => s.fingerEnrolled).length;
  const totalNetPayroll = payrollRows.reduce((s, r) => s + r.netPayable, 0);

  const handleBiometricPunch = (action: 'IN' | 'OUT') => {
    const res = recordStaffAttendancePunch({
      staffId: simStaffId,
      action,
      method: simMethod,
      date: selectedDate,
      time: simTime,
      note: `Admin HQ supervisor entry (${simMethod})`,
      allowUnenrolledOverride: false
    });
    if (!res.ok) {
      onNotify?.({
        type: 'warning',
        title: action === 'IN' ? 'Punch Rejected' : 'Check-Out Rejected',
        message: res.error
      });
      return;
    }
    window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: res.store }));
    onNotify?.({
      type: res.record.status === 'Late' ? 'warning' : 'success',
      title: action === 'IN' ? `${simMethod} Check-In Recorded` : `${simMethod} Check-Out Recorded`,
      message: res.message
    });
  };

  const handleMarkStatus = (member: StaffMember, status: AttendancePunchRecord['status']) => {
    const existingIdx = logs.findIndex(l => l.staffId === member.id && l.date === selectedDate);
    const updated: AttendancePunchRecord = {
      id: existingIdx >= 0 ? logs[existingIdx].id : `att-${Date.now()}`,
      staffId: member.id,
      empCode: member.empCode,
      staffName: member.name,
      shopId: member.shopId,
      date: selectedDate,
      checkIn: status === 'Leave' || status === 'Absent' ? undefined : logs[existingIdx]?.checkIn || '09:00',
      checkOut: status === 'Leave' || status === 'Absent' ? undefined : logs[existingIdx]?.checkOut,
      method: 'Manual Regularized',
      status,
      lateMinutes: 0,
      overtimeMinutes: logs[existingIdx]?.overtimeMinutes || 0,
      note: `Admin marked ${status}`
    };
    const nextLogs = existingIdx >= 0 ? logs.map((l, i) => (i === existingIdx ? updated : l)) : [updated, ...logs];
    const nextStore = { ...store, attendanceLogs: nextLogs };
    if (onDeltaUpdate) {
      onDeltaUpdate(nextStore, 'staff_attendance', { attendance: updated });
    } else {
      onUpdateStore(nextStore);
    }
    onNotify?.({ type: 'info', title: 'Attendance Updated', message: `${member.name} marked as ${status} for ${selectedDate}.` });
  };

  const openAddStaff = () => {
    setEditingStaffId(null);
    setStfName('');
    setStfPhone('');
    setStfRole('Cashier');
    setStfShopId(store.shops[0]?.id || 'shop-1');
    setStfShiftId(shifts[0]?.id || 'shf-1');
    setStfPayType('Monthly');
    setStfBasePay('15000');
    setStfDeviceId(String(101 + staffList.length));
    setStfFingerEnrolled(true);
    setStfRfid(`RF-${1001 + staffList.length}`);
    setStaffModalOpen(true);
  };

  const openEditStaff = (m: StaffMember) => {
    setEditingStaffId(m.id);
    setStfName(m.name);
    setStfPhone(m.phone);
    setStfRole(m.role);
    setStfShopId(m.shopId);
    setStfShiftId(m.shiftId);
    setStfPayType(m.payType);
    setStfBasePay(String(m.basePay));
    setStfDeviceId(m.deviceUserId);
    setStfFingerEnrolled(m.fingerEnrolled);
    setStfRfid(m.rfidCardNo || '');
    setStaffModalOpen(true);
  };

  const handleSaveStaff = (e: React.FormEvent) => {
    e.preventDefault();
    if (!stfName.trim()) return;
    const payVal = Math.max(0, Number(stfBasePay) || 0);

    if (editingStaffId) {
      let updatedMember: StaffMember | undefined;
      const next = staffList.map(s => {
        if (s.id !== editingStaffId) return s;
        updatedMember = {
          ...s,
          name: stfName.trim(),
          phone: stfPhone.trim(),
          role: stfRole,
          shopId: stfShopId,
          shiftId: stfShiftId,
          payType: stfPayType,
          basePay: payVal,
          deviceUserId: stfDeviceId.trim() || s.deviceUserId,
          fingerEnrolled: stfFingerEnrolled,
          enrolledFingers: stfFingerEnrolled ? Math.max(1, s.enrolledFingers || 2) : 0,
          rfidCardNo: stfRfid.trim() || undefined
        };
        return updatedMember;
      });
      const nextStore = { ...store, staff: next };
      if (onDeltaUpdate && updatedMember) {
        onDeltaUpdate(nextStore, 'upsert_staff', { staff: updatedMember });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify?.({ type: 'success', title: 'Staff Updated', message: `${stfName.trim()} saved & synced to shop POS.` });
    } else {
      const newMember: StaffMember = {
        id: `stf-${Date.now()}`,
        empCode: `EMP-${String(staffList.length + 1).padStart(2, '0')}`,
        deviceUserId: stfDeviceId.trim() || String(101 + staffList.length),
        name: stfName.trim(),
        phone: stfPhone.trim(),
        shopId: stfShopId,
        role: stfRole,
        shiftId: stfShiftId,
        payType: stfPayType,
        basePay: payVal,
        fingerEnrolled: stfFingerEnrolled,
        enrolledFingers: stfFingerEnrolled ? 2 : 0,
        rfidCardNo: stfRfid.trim() || undefined,
        status: 'Active',
        joinedDate: localTodayStr(0)
      };
      const nextStore = { ...store, staff: [...staffList, newMember] };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'upsert_staff', { staff: newMember });
      } else {
        onUpdateStore(nextStore);
      }
      setSimStaffId(newMember.id);
      onNotify?.({ type: 'success', title: 'Staff Enrolled', message: `${newMember.name} (${newMember.empCode}) added & pushed to shop POS.` });
    }
    setStaffModalOpen(false);
  };

  const handleSaveShift = (e: React.FormEvent) => {
    e.preventDefault();
    if (!shfName.trim()) return;
    const grace = Math.max(0, Number(shfGrace) || 15);
    const otMult = Math.max(1, Number(shfOtMult) || 1.5);
    const cleanShopId = shfShopId.trim() || undefined;

    if (editingShiftId) {
      let updatedShift: StaffShift | undefined;
      const next = shifts.map(s => {
        if (s.id !== editingShiftId) return s;
        updatedShift = { ...s, name: shfName.trim(), shopId: cleanShopId, startTime: shfStart, endTime: shfEnd, graceMinutes: grace, overtimeMultiplier: otMult };
        return updatedShift;
      });
      const nextStore = { ...store, shifts: next };
      if (onDeltaUpdate && updatedShift) {
        onDeltaUpdate(nextStore, 'upsert_shift', { shift: updatedShift });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify?.({ type: 'success', title: 'Shift Updated', message: `${shfName.trim()} updated & synced.` });
    } else {
      const created: StaffShift = {
        id: `shf-${Date.now()}`,
        name: shfName.trim(),
        shopId: cleanShopId,
        startTime: shfStart,
        endTime: shfEnd,
        graceMinutes: grace,
        halfDayMinutes: 240,
        overtimeMultiplier: otMult
      };
      const nextStore = { ...store, shifts: [...shifts, created] };
      if (onDeltaUpdate) {
        onDeltaUpdate(nextStore, 'upsert_shift', { shift: created });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify?.({ type: 'success', title: 'Shift Added', message: `${created.name} created & synced.` });
    }
    setShiftModalOpen(false);
  };

  const handleSaveAllocation = async (e: React.FormEvent) => {
    e.preventDefault();
    const member = staffList.find(s => s.id === allocStaffId);
    const shiftObj = shifts.find(s => s.id === allocShiftId);
    if (!member || !shiftObj) {
      onNotify?.({ type: 'error', title: 'Invalid Allocation', message: 'Choose an active staff member and shift.' });
      return;
    }
    const opId = generateOperationId('staff_alloc');
    const cand: StaffAllocationRecord = {
      id: `salloc-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      staffId: member.id,
      staffName: member.name,
      shopId: allocShopId,
      shiftId: shiftObj.id,
      shiftName: shiftObj.name,
      allocationType: allocType,
      effectiveFrom: allocFrom,
      effectiveTo: allocTo || undefined,
      ...(allocType === 'Weekly' ? { weekdays: allocWeekdays } : {}),
      status: 'Active',
      notes: allocNotes.trim() || undefined,
      createdBy: getApiSessionIdentity()?.username || 'ADMIN',
      updatedAt: new Date().toISOString(),
      operationId: opId
    };
    let nextAllocations = [...allocations];
    const endedIds: string[] = [];
    const check = validateStaffAllocationCandidate(nextAllocations, cand);
    if (!check.ok) {
      if (!endOverlapOnSave) {
        onNotify?.({ type: 'error', title: 'Overlapping Shift Allocation', message: check.error });
        return;
      }
      nextAllocations = nextAllocations.map(a => {
        if (a.id === check.conflictingAllocation.id) {
          endedIds.push(a.id);
          return { ...a, status: 'Ended' as const, effectiveTo: allocFrom };
        }
        return a;
      });
      const recheck = validateStaffAllocationCandidate(nextAllocations, cand);
      if (!recheck.ok) {
        onNotify?.({ type: 'error', title: 'Overlapping Shift Allocation', message: recheck.error });
        return;
      }
    }
    const nextStaff = allocType === 'Permanent'
      ? staffList.map(s => (s.id === member.id ? { ...s, shopId: allocShopId, shiftId: shiftObj.id } : s))
      : staffList;
    const nextStore: AdminStoreData = {
      ...store,
      staff: nextStaff,
      staffAllocations: [cand, ...nextAllocations]
    };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'upsert_staff_allocation', {
        allocation: cand,
        endOverlapIds: endedIds,
        operationId: opId
      });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    setAllocNotes('');
    onNotify?.({
      type: 'success',
      title: 'Staff Allocation Saved',
      message: `${member.name} assigned to ${store.shops.find(s => s.id === allocShopId)?.code || allocShopId} · ${shiftObj.name} (${allocType}).`
    });
  };

  const handleSettleStaffSalary = async (member: StaffMember) => {
    const idRole = getApiSessionIdentity()?.role;
    if (idRole && idRole !== 'Administrator') {
      onNotify?.({ type: 'error', title: 'HQ Admin Only', message: 'Payroll settlement approval is restricted to HQ Admin.' });
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine && onDeltaUpdate) {
      onNotify?.({ type: 'error', title: 'Online Connection Required', message: 'HQ Admin salary settlement requires an active server connection.' });
      return;
    }
    const opId = generateOperationId('settle_sal');
    const built = buildSalarySettlementTransaction({
      store,
      member,
      billingMonth: monthPrefix,
      paidDate: localTodayStr(0),
      paymentMethod: 'BANK',
      approvedBy: getApiSessionIdentity()?.username || 'ADMIN',
      isHqAdmin: true,
      operationId: opId
    });
    if (!built.ok) {
      onNotify?.({ type: 'error', title: 'Settlement Blocked', message: built.error });
      return;
    }
    const nextStore: AdminStoreData = {
      ...store,
      staffSalarySettlements: [built.settlement, ...salarySettlements.filter(s => s.id !== built.settlement.id)],
      ...(built.expense ? { expenses: [built.expense, ...(store.expenses || []).filter(e => e.id !== built.expense!.id)] } : {})
    };
    if (onDeltaUpdate) {
      const res = await onDeltaUpdate(nextStore, 'settle_staff_salary', {
        settlement: built.settlement,
        expense: built.expense,
        operationId: opId
      });
      if (res && !res.ok) return;
    } else {
      onUpdateStore(nextStore);
    }
    onNotify?.({
      type: 'success',
      title: 'Salary Settled & Expensed',
      message: `${member.name} (${monthPrefix}): Paid ${formatINR(built.settlement.netPayablePaid)}, posted ${formatINR(built.settlement.expensePostedAmount)} to Staff Salary expenses (advances deducted without double-counting).`
    });
  };

  const handleSaveAdvance = (e: React.FormEvent) => {
    e.preventDefault();
    const member = staffList.find(s => s.id === advStaffId);
    const amt = Number(advAmount) || 0;
    if (!member || amt <= 0) return;

    const expId = advPostExpense ? `exp-adv-${Date.now()}` : undefined;
    const effShopId = resolveEffectiveStaffAssignment(store, member.id, localTodayStr(0)).shopId || member.shopId;
    const newAdv: StaffAdvanceRecord = {
      id: `adv-${Date.now()}`,
      date: localTodayStr(0),
      staffId: member.id,
      staffName: member.name,
      shopId: effShopId,
      amount: amt,
      method: advMethod,
      note: advNote.trim() || 'Salary advance',
      ...(expId ? { expenseId: expId, expensePosted: true } : { expensePosted: false })
    };

    let expRec: AdminExpense | undefined;
    let nextExpenses = store.expenses;
    if (advPostExpense && expId) {
      expRec = {
        id: expId,
        date: newAdv.date,
        title: `Staff Advance: ${member.name} (${newAdv.note})`,
        category: 'Staff Salary Advance',
        shopId: effShopId,
        amount: amt,
        status: 'Recognized',
        sourceModule: 'STAFF_ADVANCE',
        sourceRefId: newAdv.id
      };
      nextExpenses = [expRec, ...store.expenses];
    }

    const nextStore: AdminStoreData = {
      ...store,
      staffAdvances: [newAdv, ...advances],
      expenses: nextExpenses
    };
    if (onDeltaUpdate) {
      onDeltaUpdate(nextStore, 'staff_advance', { advance: newAdv, expense: expRec });
    } else {
      onUpdateStore(nextStore);
    }
    setAdvModalOpen(false);
    onNotify?.({
      type: 'success',
      title: 'Staff Advance Recorded',
      message: `${formatINR(amt)} advance recorded for ${member.name}${advPostExpense ? ' & posted to expenses' : ''}.`
    });
  };

  const handlePrintPayslip = (row: (typeof payrollRows)[number]) => {
    const esc = (v: unknown): string =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const companyName = store.company?.name || 'Barakah Bepaar Retail & Wholesale';
    const w = window.open('', '_blank', 'width=520,height=640');
    if (!w) return;
    w.document.write(`
      <html><head><title>Payslip - ${esc(row.member.name)}</title>
      <style>
        body { font-family: 'Segoe UI', Arial, sans-serif; padding: 24px; color: #0F172A; }
        h2 { margin: 0 0 4px 0; color: #1F4E63; }
        table { width: 100%; border-collapse: collapse; margin-top: 14px; }
        th, td { border: 1px solid #CBD5E1; padding: 8px 10px; text-align: left; font-size: 13px; }
        th { background: #F1F5F9; }
        .right { text-align: right; }
        .net { font-size: 16px; font-weight: 800; background: #DCFCE7; color: #15803D; }
      </style></head><body>
      <h2>${esc(companyName)}</h2>
      <div style="font-size:12px;color:#475569;">Staff Salary Slip · Month: <strong>${esc(monthPrefix)}</strong></div>
      <hr style="border:none;border-top:1px solid #CBD5E1;margin:12px 0;" />
      <div style="font-size:13px;">
        <strong>Employee:</strong> ${esc(row.member.name)} (${esc(row.member.empCode)})<br/>
        <strong>Role:</strong> ${esc(row.member.role)} · <strong>Pay Type:</strong> ${esc(row.member.payType)}<br/>
        <strong>Attendance:</strong> ${row.presentDays} Present · ${row.halfDays} Half Day · ${row.leaveDays} Leave · ${row.otMins}m OT
      </div>
      <table>
        <thead><tr><th>Component</th><th class="right">Amount</th></tr></thead>
        <tbody>
          <tr><td>Base / Earned Salary</td><td class="right">${esc(formatINR(row.earnedBase))}</td></tr>
          <tr><td>Overtime Pay (${row.otMins} mins)</td><td class="right">+ ${esc(formatINR(row.otPay))}</td></tr>
          <tr><td>Late Mark Deduction (${row.lateMins} mins)</td><td class="right">- ${esc(formatINR(row.lateDeduction))}</td></tr>
          <tr><td>Staff Advances Deducted</td><td class="right">- ${esc(formatINR(row.staffAdv))}</td></tr>
          <tr class="net"><td>Net Payable</td><td class="right">${esc(formatINR(row.netPayable))}</td></tr>
        </tbody>
      </table>
      <div style="margin-top:36px;display:flex;justify-content:space-between;font-size:12px;color:#475569;">
        <span>Employee Signature</span><span>Authorized Signatory</span>
      </div>
      <script>window.print();</script>
      </body></html>
    `);
    w.document.close();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Top 4 KPI Tiles */}
      <div className="bb-grid-4">
        <div
          className="bb-kpi-tile bb-kpi-tile--stack"
          style={{ background: 'linear-gradient(135deg, #1F4E63 0%, #2D6A4F 100%)', color: '#FFFFFF', justifyContent: 'space-between', padding: '14px 16px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 600, opacity: 0.9 }}>{isEnglish ? 'On Duty Today' : 'இன்று பணியில்'}</span>
            <CheckCircle2 size={18} style={{ flexShrink: 0 }} />
          </div>
          <div style={{ fontSize: 25, fontWeight: 800, marginTop: 4, lineHeight: 1.2 }}>
            {onDutyCount} <span style={{ fontSize: 13, fontWeight: 500, opacity: 0.85, whiteSpace: 'nowrap' }}>/ {staffList.length} {isEnglish ? 'Staff' : 'ஊழியர்கள்'}</span>
          </div>
          <div style={{ fontSize: 11.5, opacity: 0.85, marginTop: 4 }}>{isEnglish ? 'Live biometric & RFID check-ins' : 'பயோமெட்ரிக் & RFID வருகை'}</div>
        </div>

        <div
          className="bb-kpi-tile bb-kpi-tile--stack"
          style={{ background: 'var(--bb-surface-card)', border: '1px solid var(--bb-border)', justifyContent: 'space-between', padding: '14px 16px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, color: 'var(--bb-text-muted)' }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Late / On Leave' : 'தாமதம் / விடுப்பு'}</span>
            <Clock size={18} color="var(--bb-status-amber)" style={{ flexShrink: 0 }} />
          </div>
          <div style={{ fontSize: 24, fontWeight: 800, marginTop: 4, lineHeight: 1.2, color: 'var(--bb-text-primary)' }}>
            {lateCount} <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--bb-status-amber)' }}>{isEnglish ? 'Late' : 'தாமதம்'}</span> · {leaveCount}{' '}
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Leave' : 'விடுப்பு'}</span>
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', marginTop: 4 }}>{isEnglish ? 'Auto-evaluated against shift grace' : 'ஷிப்ட் நேரத்தின்படி கணக்கிடப்பட்டது'}</div>
        </div>

        <div
          className="bb-kpi-tile bb-kpi-tile--stack"
          style={{ background: 'var(--bb-surface-card)', border: '1px solid var(--bb-border)', justifyContent: 'space-between', padding: '14px 16px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, color: 'var(--bb-text-muted)' }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Biometric Enrolled' : 'பயோமெட்ரிக் பதிவு'}</span>
            <Fingerprint size={18} color="var(--bb-status-teal)" style={{ flexShrink: 0 }} />
          </div>
          <div style={{ fontSize: 25, fontWeight: 800, marginTop: 4, lineHeight: 1.2, color: 'var(--bb-text-primary)', whiteSpace: 'nowrap' }}>
            {enrolledCount} / {staffList.length}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', marginTop: 4 }}>{isEnglish ? 'Fingerprint + RFID/PIN fallback' : 'விரல் ரேகை + RFID/PIN'}</div>
        </div>

        <div
          className="bb-kpi-tile bb-kpi-tile--stack"
          style={{ background: 'var(--bb-surface-card)', border: '1px solid var(--bb-border)', justifyContent: 'space-between', padding: '14px 16px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, color: 'var(--bb-text-muted)' }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? `Est. Net Payroll (${monthPrefix})` : `நிகர சம்பளம் (${monthPrefix})`}</span>
            <IndianRupee size={18} color="var(--bb-status-green)" style={{ flexShrink: 0 }} />
          </div>
          <div style={{ fontSize: 25, fontWeight: 800, marginTop: 4, lineHeight: 1.2, color: 'var(--bb-text-primary)', overflowWrap: 'anywhere' }}>
            {formatINR(totalNetPayroll)}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', marginTop: 4 }}>{isEnglish ? 'After OT & staff advance deductions' : 'OT & முன்பணம் கழித்த பிறகு'}</div>
        </div>
      </div>

      {/* Sub-Tabs & Shop Filter */}
      <div className="bb-card" style={{ padding: '12px 16px', display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button className={`bb-filter-chip ${subTab === 'attendance' ? 'active' : ''}`} onClick={() => setSubTab('attendance')}>
            <Fingerprint size={14} style={{ marginRight: 5 }} /> {isEnglish ? 'Live Attendance' : 'நேரடி வருகை'}
          </button>
          <button className={`bb-filter-chip ${subTab === 'directory' ? 'active' : ''}`} onClick={() => setSubTab('directory')}>
            <Users size={14} style={{ marginRight: 5 }} /> {isEnglish ? `Staff & Biometrics (${staffList.length})` : `ஊழியர்கள் (${staffList.length})`}
          </button>
          <button className={`bb-filter-chip ${subTab === 'shifts' ? 'active' : ''}`} onClick={() => setSubTab('shifts')}>
            <Clock size={14} style={{ marginRight: 5 }} /> {isEnglish ? `Shifts & Rules (${shifts.length})` : `ஷிப்ட் விதிகள் (${shifts.length})`}
          </button>
          <button className={`bb-filter-chip ${subTab === 'allocations' ? 'active' : ''}`} onClick={() => setSubTab('allocations')}>
            <Users size={14} style={{ marginRight: 5 }} /> {isEnglish ? `Shop & Shift Roster (${allocations.filter(a => a.status === 'Active').length})` : `கடை ஷிப்ட் ஒதுக்கீடு`}
          </button>
          <button className={`bb-filter-chip ${subTab === 'payroll' ? 'active' : ''}`} onClick={() => setSubTab('payroll')}>
            <Wallet size={14} style={{ marginRight: 5 }} /> {isEnglish ? 'Payroll & Advances' : 'சம்பளம் & முன்பணம்'}
          </button>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <select className="bb-input" style={{ width: 'auto', minWidth: 165 }} value={shopFilter} onChange={e => setShopFilter(e.target.value)}>
            <option value="ALL">{isEnglish ? 'All Shops Combined' : 'அனைத்து கடைகளும்'}</option>
            {store.shops.map(sh => (
              <option key={sh.id} value={sh.id}>
                {sh.code} · {sh.name}
              </option>
            ))}
          </select>
          {subTab === 'attendance' && (
            <input type="date" className="bb-input" style={{ width: 'auto' }} value={selectedDate} onChange={e => setSelectedDate(e.target.value)} />
          )}
        </div>
      </div>

      {/* ====================================================================
          SUBTAB 1: LIVE SHOP BIOMETRIC MONITOR & SUPERVISOR REGULARIZATION
          ==================================================================== */}
      {subTab === 'attendance' && (
        <>
          {/* Live Shop Counter Fingerprint Hardware Monitor */}
          <div className="bb-card" style={{ borderLeft: '4px solid #0D9488' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 10 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 14.5, display: 'flex', alignItems: 'center', gap: 7, color: 'var(--bb-text-primary)' }}>
                  <Fingerprint size={18} color="#0D9488" /> {isEnglish ? 'Shop Counter Biometric Feed & Supervisor Punch' : 'கடை பயோமெட்ரிக் நேரடி கண்காணிப்பு'}
                </div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  {isEnglish
                    ? 'Staff clock in directly via Classic POS → Transactions → Staff Attendance & Fingerprint; HQ polls live every 20s.'
                    : 'கடை POS → பரிவர்த்தனைகள் → ஊழியர் வருகை வழியாக பதிவு செய்யப்படும் வருகை இங்கு நேரடியாகக் காட்டப்படும்.'}
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <select className="bb-input" style={{ width: 'auto', minWidth: 170 }} value={simStaffId} onChange={e => setSimStaffId(e.target.value)}>
                  {staffList.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.empCode} · {s.name} ({s.fingerEnrolled ? 'FP Ready' : 'No FP'})
                    </option>
                  ))}
                </select>

                <select className="bb-input" style={{ width: 'auto' }} value={simMethod} onChange={e => setSimMethod(e.target.value as any)}>
                  <option value="Fingerprint">{isEnglish ? 'Fingerprint' : 'விரல் ரேகை'}</option>
                  <option value="RFID">{isEnglish ? 'RFID Card' : 'RFID கார்டு'}</option>
                  <option value="PIN">{isEnglish ? 'Staff PIN' : 'ஊழியர் PIN'}</option>
                </select>

                <input type="time" className="bb-input" style={{ width: 'auto' }} value={simTime} onChange={e => setSimTime(e.target.value)} />

                <button className="bb-btn bb-btn-primary" onClick={() => handleBiometricPunch('IN')}>
                  <LogIn size={14} /> {isEnglish ? 'Punch In' : 'வருகை (உள்)'}
                </button>
                <button className="bb-btn bb-btn-outline" onClick={() => handleBiometricPunch('OUT')}>
                  <LogOut size={14} /> {isEnglish ? 'Punch Out' : 'வெளியேறு'}
                </button>
              </div>
            </div>

            {/* Per-Shop Counter Hardware Overview */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10 }}>
              {store.shops.map(sh => {
                const shStaff = staffList.filter(s => s.shopId === sh.id && s.status === 'Active');
                const shTodayPunches = dateLogs.filter(l => l.shopId === sh.id && l.checkIn);
                return (
                  <div key={sh.id} style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border-soft)', fontSize: 12 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}>
                      <span>{sh.code} · {sh.name}</span>
                      <span style={{ color: 'var(--bb-status-teal)' }}>{shTodayPunches.length}/{shStaff.length} In</span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                      Scanner: {sh.biometricDriver || 'RD_SERVICE'}{sh.biometricDeviceUrl ? ` (${sh.biometricDeviceUrl})` : ' (127.0.0.1:11100)'}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Daily Attendance Register */}
          <div className="bb-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--bb-text-primary)' }}>
                  {isEnglish ? 'Attendance Register' : 'வருகைப் பதிவேடு'} · {selectedDate}
                </div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                  {isEnglish ? `Showing ${dateLogs.length} punch record(s) · Regularize missed punches or mark leave inline` : `${dateLogs.length} பதிவுகள் காட்டப்படுகின்றன`}
                </div>
              </div>
              <button
                className="bb-btn bb-btn-outline"
                onClick={() =>
                  exportRowsToCSV(
                    `attendance_${selectedDate}.csv`,
                    ['Emp Code', 'Staff Name', 'Date', 'Check In', 'Check Out', 'Method', 'Status', 'Late (m)', 'OT (m)', 'Note'],
                    dateLogs.map(l => [
                      l.empCode,
                      l.staffName,
                      l.date,
                      l.checkIn || '-',
                      l.checkOut || '-',
                      l.method,
                      l.status,
                      l.lateMinutes,
                      l.overtimeMinutes,
                      l.note || ''
                    ])
                  )
                }
              >
                <Download size={14} /> {isEnglish ? 'Export CSV' : 'CSV ஏற்றுமதி'}
              </button>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>{isEnglish ? 'Staff' : 'ஊழியர்'}</th>
                    <th>{isEnglish ? 'Shift' : 'ஷிப்ட்'}</th>
                    <th>{isEnglish ? 'Check-In' : 'உள் நேரம்'}</th>
                    <th>{isEnglish ? 'Check-Out' : 'வெளி நேரம்'}</th>
                    <th>{isEnglish ? 'Method' : 'முறை'}</th>
                    <th>{isEnglish ? 'Status' : 'நிலை'}</th>
                    <th>{isEnglish ? 'Late / OT' : 'தாமதம் / OT'}</th>
                    <th style={{ textAlign: 'right' }}>{isEnglish ? 'Regularize' : 'திருத்து'}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredStaff.map(member => {
                    const log = dateLogs.find(l => l.staffId === member.id);
                    const shift = shifts.find(sh => sh.id === member.shiftId);
                    return (
                      <tr key={member.id}>
                        <td>
                          <div style={{ fontWeight: 700 }}>{member.name}</div>
                          <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>
                            {member.empCode} · {member.role}
                          </div>
                        </td>
                        <td style={{ fontSize: 12 }}>
                          {shift ? `${shift.name} (${shift.startTime}-${shift.endTime})` : '-'}
                        </td>
                        <td style={{ fontFamily: 'monospace', fontWeight: 600 }}>{log?.checkIn || '—'}</td>
                        <td style={{ fontFamily: 'monospace', fontWeight: 600 }}>{log?.checkOut || '—'}</td>
                        <td>
                          {log ? (
                            <span className="bb-badge bb-badge-teal">
                              {log.method}
                            </span>
                          ) : (
                            <span style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'No Punch' : 'பதிவு இல்லை'}</span>
                          )}
                        </td>
                        <td>
                          {log?.status === 'Present' && <span className="bb-status-badge-green">{isEnglish ? 'Present' : 'வருகை'}</span>}
                          {log?.status === 'Late' && (
                            <span className="bb-badge bb-badge-amber">
                              {isEnglish ? 'Late' : 'தாமதம்'}
                            </span>
                          )}
                          {log?.status === 'Half Day' && (
                            <span className="bb-badge bb-badge-orange">
                              {isEnglish ? 'Half Day' : 'அரை நாள்'}
                            </span>
                          )}
                          {log?.status === 'Leave' && (
                            <span className="bb-badge bb-badge-indigo">
                              {isEnglish ? 'Leave' : 'விடுப்பு'}
                            </span>
                          )}
                          {(!log || log.status === 'Absent') && (
                            <span className="bb-badge bb-badge-red">
                              {isEnglish ? 'Absent' : 'வரவில்லை'}
                            </span>
                          )}
                        </td>
                        <td style={{ fontSize: 12 }}>
                          {log?.lateMinutes ? <span style={{ color: 'var(--bb-status-amber)', fontWeight: 600 }}>{log.lateMinutes}m {isEnglish ? 'late' : 'தாமதம்'}</span> : null}
                          {log?.lateMinutes && log?.overtimeMinutes ? ' · ' : null}
                          {log?.overtimeMinutes ? <span style={{ color: 'var(--bb-status-green)', fontWeight: 600 }}>+{log.overtimeMinutes}m OT</span> : null}
                          {!log?.lateMinutes && !log?.overtimeMinutes ? '—' : null}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button className="bb-btn bb-btn-outline" style={{ padding: '4px 8px', fontSize: 11.5, marginRight: 4 }} onClick={() => handleMarkStatus(member, 'Present')}>
                            {isEnglish ? 'Present' : 'வருகை'}
                          </button>
                          <button className="bb-btn bb-btn-outline" style={{ padding: '4px 8px', fontSize: 11.5, marginRight: 4 }} onClick={() => handleMarkStatus(member, 'Half Day')}>
                            {isEnglish ? 'Half Day' : 'அரை நாள்'}
                          </button>
                          <button className="bb-btn bb-btn-outline" style={{ padding: '4px 8px', fontSize: 11.5, marginRight: 4 }} onClick={() => handleMarkStatus(member, 'Leave')}>
                            {isEnglish ? 'Leave' : 'விடுப்பு'}
                          </button>
                          <button className="bb-btn bb-btn-outline" style={{ padding: '4px 8px', fontSize: 11.5 }} onClick={() => handleMarkStatus(member, 'Absent')}>
                            {isEnglish ? 'Absent' : 'வரவில்லை'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* ====================================================================
          SUBTAB 2: STAFF & BIOMETRICS DIRECTORY
          ==================================================================== */}
      {subTab === 'directory' && (
        <div className="bb-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--bb-text-primary)' }}>
                {isEnglish ? 'Staff & Biometric Enrollment Directory' : 'ஊழியர் & பயோமெட்ரிக் பதிவேடு'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                {isEnglish
                  ? 'Map Device User IDs, Fingerprint templates, RFID cards & Pay Rates'
                  : 'Device ID, விரல் ரேகை, RFID அட்டை & ஊதிய விவரங்களை நிர்வகிக்கவும்'}
              </div>
            </div>
            <button className="bb-btn bb-btn-primary" onClick={openAddStaff}>
              <Plus size={14} /> {isEnglish ? 'Add Staff Member' : 'ஊழியர் சேர்'}
            </button>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="bb-table">
              <thead>
                <tr>
                  <th>{isEnglish ? 'Emp / Device ID' : 'ஊழியர் / Device ID'}</th>
                  <th>{isEnglish ? 'Name & Phone' : 'பெயர் & தொலைபேசி'}</th>
                  <th>{isEnglish ? 'Shop & Role' : 'கடை & பணி'}</th>
                  <th>{isEnglish ? 'Shift' : 'ஷிப்ட்'}</th>
                  <th>{isEnglish ? 'Pay Structure' : 'ஊதிய அமைப்பு'}</th>
                  <th>{isEnglish ? 'Biometric Status' : 'பயோமெட்ரிக் நிலை'}</th>
                  <th style={{ textAlign: 'right' }}>{isEnglish ? 'Actions' : 'செயல்கள்'}</th>
                </tr>
              </thead>
              <tbody>
                {filteredStaff.map(m => {
                  const shop = store.shops.find(s => s.id === m.shopId);
                  const shift = shifts.find(s => s.id === m.shiftId);
                  return (
                    <tr key={m.id}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{m.empCode}</div>
                        <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>
                          {isEnglish ? 'Device ID:' : 'சாதன எண்:'} #{m.deviceUserId}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 700 }}>{m.name}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{m.phone}</div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{m.role}</div>
                        <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{shop?.name || (isEnglish ? 'Main Store' : 'முதன்மை கடை')}</div>
                      </td>
                      <td style={{ fontSize: 12 }}>{shift?.name || '-'}</td>
                      <td>
                        <div style={{ fontWeight: 700 }}>{formatINR(m.basePay)}</div>
                        <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{m.payType}</div>
                      </td>
                      <td>
                        {m.fingerEnrolled ? (
                          <span className="bb-status-badge-green" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <ShieldCheck size={12} /> {m.enrolledFingers} {isEnglish ? 'Finger(s)' : 'விரல்(கள்)'} {m.rfidCardNo ? `+ ${m.rfidCardNo}` : ''}
                          </span>
                        ) : (
                          <span className="bb-badge bb-badge-amber">
                            {isEnglish ? 'Pending Enrollment' : 'பதிவு நிலுவை'}
                          </span>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <button className="bb-btn bb-btn-outline" style={{ padding: '4px 8px', fontSize: 11.5, marginRight: 5 }} onClick={() => openEditStaff(m)}>
                          <Edit3 size={12} /> {isEnglish ? 'Edit' : 'திருத்து'}
                        </button>
                        <button
                          className="bb-btn bb-btn-outline bb-btn-danger-outline"
                          style={{ padding: '4px 8px', fontSize: 11.5 }}
                          onClick={() =>
                            onConfirm?.({
                              title: isEnglish ? 'Remove Staff Member' : 'ஊழியரை நீக்கு',
                              message: isEnglish
                                ? `Remove ${m.name} (${m.empCode}) from active staff directory?`
                                : `${m.name} (${m.empCode}) ஐ ஊழியர் பட்டியலில் இருந்து நீக்கவா?`,
                              confirmLabel: isEnglish ? 'Remove' : 'நீக்கு',
                              danger: true,
                              onConfirm: () => {
                                const nextStore = { ...store, staff: staffList.filter(s => s.id !== m.id) };
                                if (onDeltaUpdate) {
                                  onDeltaUpdate(nextStore, 'delete_staff', { staffId: m.id });
                                } else {
                                  onUpdateStore(nextStore);
                                }
                                onNotify?.({
                                  type: 'info',
                                  title: isEnglish ? 'Staff Removed' : 'ஊழியர் நீக்கப்பட்டார்',
                                  message: isEnglish ? `${m.name} removed.` : `${m.name} நீக்கப்பட்டார்.`
                                });
                              }
                            })
                          }
                        >
                          <Trash2 size={12} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ====================================================================
          SUBTAB 3: SHIFTS & ROSTER RULES
          ==================================================================== */}
      {subTab === 'shifts' && (
        <div className="bb-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--bb-text-primary)' }}>
                {isEnglish ? 'Shift Templates & Grace Rules' : 'ஷிப்ட் வார்ப்புருக்கள் & விதிகள்'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                {isEnglish
                  ? 'Used to automatically calculate Late Marks and Overtime Hours'
                  : 'தாமதக் குறிப்புகள் மற்றும் கூடுதல் நேரத்தை தானாக கணக்கிட பயன்படுகிறது'}
              </div>
            </div>
            <button
              className="bb-btn bb-btn-primary"
              onClick={() => {
                setEditingShiftId(null);
                setShfName('');
                setShfShopId('');
                setShfStart('09:00');
                setShfEnd('18:00');
                setShfGrace('15');
                setShfOtMult('1.5');
                setShiftModalOpen(true);
              }}
            >
              <Plus size={14} /> {isEnglish ? 'New Shift' : 'புதிய ஷிப்ட்'}
            </button>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="bb-table">
              <thead>
                <tr>
                  <th>{isEnglish ? 'Shift Name' : 'ஷிப்ட் பெயர்'}</th>
                  <th>{isEnglish ? 'Scope' : 'கடை'}</th>
                  <th>{isEnglish ? 'Start Time' : 'தொடக்க நேரம்'}</th>
                  <th>{isEnglish ? 'End Time' : 'முடிவு நேரம்'}</th>
                  <th>{isEnglish ? 'Grace Period' : 'சலுகை நேரம்'}</th>
                  <th>{isEnglish ? 'OT Multiplier' : 'OT பெருக்கி'}</th>
                  <th style={{ textAlign: 'right' }}>{isEnglish ? 'Actions' : 'செயல்கள்'}</th>
                </tr>
              </thead>
              <tbody>
                {shifts.map(sh => (
                  <tr key={sh.id}>
                    <td style={{ fontWeight: 700 }}>{sh.name}</td>
                    <td>{sh.shopId ? (store.shops.find(s => s.id === sh.shopId)?.code || sh.shopId) : 'All Shops (Global)'}</td>
                    <td style={{ fontFamily: 'monospace' }}>{sh.startTime}</td>
                    <td style={{ fontFamily: 'monospace' }}>{sh.endTime}</td>
                    <td>{sh.graceMinutes} {isEnglish ? 'mins' : 'நிமிடங்கள்'}</td>
                    <td>{sh.overtimeMultiplier}{isEnglish ? 'x Hourly' : 'x மணி ஊதியம்'}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button
                        className="bb-btn bb-btn-outline"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => {
                          setEditingShiftId(sh.id);
                          setShfName(sh.name);
                          setShfShopId(sh.shopId || '');
                          setShfStart(sh.startTime);
                          setShfEnd(sh.endTime);
                          setShfGrace(String(sh.graceMinutes));
                          setShfOtMult(String(sh.overtimeMultiplier));
                          setShiftModalOpen(true);
                        }}
                      >
                        <Edit3 size={12} /> {isEnglish ? 'Edit' : 'திருத்து'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ====================================================================
          SUBTAB 3B: SHOP-WISE STAFF & SHIFT ALLOCATIONS / WEEKLY ROSTER
          ==================================================================== */}
      {subTab === 'allocations' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="bb-card">
            <h3 style={{ margin: '0 0 10px 0', fontSize: 15, fontWeight: 700 }}>
              {isEnglish ? 'Assign / Reassign Staff to Shop & Shift' : 'ஊழியர் கடை & ஷிப்ட் ஒதுக்கீடு'}
            </h3>
            <form onSubmit={handleSaveAllocation} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: 10, alignItems: 'end' }}>
              <div>
                <label className="bb-label">{isEnglish ? 'Employee *' : 'ஊழியர் *'}</label>
                <select className="bb-input" value={allocStaffId} onChange={e => setAllocStaffId(e.target.value)}>
                  {staffList.map(s => <option key={s.id} value={s.id}>{s.empCode} · {s.name}</option>)}
                </select>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Shop *' : 'கடை *'}</label>
                <select className="bb-input" value={allocShopId} onChange={e => setAllocShopId(e.target.value)}>
                  {store.shops.map(sh => <option key={sh.id} value={sh.id}>{sh.code} · {sh.name}</option>)}
                </select>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Shift *' : 'ஷிப்ட் *'}</label>
                <select className="bb-input" value={allocShiftId} onChange={e => setAllocShiftId(e.target.value)}>
                  {shifts.filter(sh => !sh.shopId || sh.shopId === allocShopId).map(sh => (
                    <option key={sh.id} value={sh.id}>{sh.name} ({sh.startTime}–{sh.endTime})</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Allocation Type' : 'வகை'}</label>
                <select className="bb-input" value={allocType} onChange={e => setAllocType(e.target.value as StaffAllocationRecord['allocationType'])}>
                  <option value="Permanent">Permanent (Updates Default)</option>
                  <option value="Effective">Effective Date Range</option>
                  <option value="Temporary">Temporary Branch Cover</option>
                  <option value="Weekly">Weekly Recurring Roster</option>
                </select>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Effective From *' : 'தொடக்க தேதி *'}</label>
                <input type="date" className="bb-input" required value={allocFrom} onChange={e => setAllocFrom(e.target.value)} />
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Effective To (Optional)' : 'முடிவு தேதி'}</label>
                <input type="date" className="bb-input" value={allocTo} onChange={e => setAllocTo(e.target.value)} />
              </div>
              {allocType === 'Weekly' && (
                <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span style={{ fontSize: 12, fontWeight: 700 }}>Weekdays:</span>
                  {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((lbl, dIdx) => (
                    <label key={lbl} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={allocWeekdays.includes(dIdx)}
                        onChange={e => {
                          setAllocWeekdays(prev =>
                            e.target.checked ? Array.from(new Set([...prev, dIdx])) : prev.filter(x => x !== dIdx)
                          );
                        }}
                      />
                      {lbl}
                    </label>
                  ))}
                </div>
              )}
              <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                  <input type="checkbox" checked={endOverlapOnSave} onChange={e => setEndOverlapOnSave(e.target.checked)} />
                  {isEnglish ? 'End conflicting active allocation (explicit reassignment)' : 'முந்தைய ஒதுக்கீட்டை முடிவுக்குக் கொண்டு வா'}
                </label>
                <button type="submit" className="bb-btn bb-btn-primary">
                  <Plus size={14} /> {isEnglish ? 'Save Allocation' : 'ஒதுக்கீட்டைச் சேமி'}
                </button>
              </div>
            </form>
          </div>

          <div className="bb-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
              <strong style={{ fontSize: 14.5 }}>{isEnglish ? 'Effective Shop & Shift Roster' : 'கடை வாரியான ஷிப்ட் பட்டியல்'}</strong>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <span>Roster Date:</span>
                <input type="date" className="bb-input" value={rosterDate} onChange={e => setRosterDate(e.target.value)} style={{ width: 'auto' }} />
              </label>
            </div>
            <table className="bb-table">
              <thead>
                <tr><th>Emp Code</th><th>Name</th><th>Assigned Shop ({rosterDate})</th><th>Effective Shift</th><th>Basis</th></tr>
              </thead>
              <tbody>
                {filteredStaff.map(m => {
                  const eff = resolveEffectiveStaffAssignment(store, m.id, rosterDate);
                  const shObj = store.shops.find(s => s.id === eff.shopId);
                  const shfObj = shifts.find(s => s.id === eff.shiftId);
                  return (
                    <tr key={m.id}>
                      <td style={{ fontWeight: 700 }}>{m.empCode}</td>
                      <td style={{ fontWeight: 600 }}>{m.name}</td>
                      <td>{shObj ? `${shObj.code} · ${shObj.name}` : eff.shopId}</td>
                      <td>{shfObj ? `${shfObj.name} (${shfObj.startTime}–${shfObj.endTime})` : eff.shiftId}</td>
                      <td><span className="bb-badge">{eff.allocationType}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ====================================================================
          SUBTAB 4: PAYROLL & STAFF ADVANCES (KHATA)
          ==================================================================== */}
      {subTab === 'payroll' && (
        <>
          <div className="bb-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--bb-text-primary)' }}>
                  {isEnglish ? 'Auto Salary Sheet' : 'தானியங்கி சம்பள தாள்'} · {monthPrefix}
                </div>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                  {isEnglish
                    ? 'Base Pay + Overtime − Late Deductions − Staff Advances = Net Payable'
                    : 'அடிப்படை சம்பளம் + கூடுதல் நேரம் − தாமதப் பிடித்தம் − முன்பணம் = நிகர சம்பளம்'}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className="bb-btn bb-btn-outline"
                  onClick={() => {
                    setAdvStaffId(staffList[0]?.id || '');
                    setAdvAmount('1000');
                    setAdvModalOpen(true);
                  }}
                >
                  <Plus size={14} /> {isEnglish ? 'Record Staff Advance' : 'முன்பணம் பதிவு'}
                </button>
                <button
                  className="bb-btn bb-btn-primary"
                  onClick={() =>
                    exportRowsToCSV(
                      `payroll_${monthPrefix}.csv`,
                      ['Emp Code', 'Name', 'Pay Type', 'Present Days', 'Half Days', 'Leave Days', 'Absent Days', 'OT (m)', 'Base Pay', 'OT Pay', 'Late Ded.', 'Advances', 'Net Payable'],
                      payrollRows.map(r => [
                        r.member.empCode,
                        r.member.name,
                        r.member.payType,
                        r.presentDays,
                        r.halfDays,
                        r.leaveDays,
                        r.absentDays,
                        r.otMins,
                        r.earnedBase,
                        r.otPay,
                        r.lateDeduction,
                        r.staffAdv,
                        r.netPayable
                      ])
                    )
                  }
                >
                  <Download size={14} /> {isEnglish ? 'Export Payroll CSV' : 'சம்பள CSV ஏற்றுமதி'}
                </button>
              </div>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>{isEnglish ? 'Employee' : 'ஊழியர்'}</th>
                    <th>{isEnglish ? 'Attendance' : 'வருகை'}</th>
                    <th>{isEnglish ? 'Base / Earned' : 'அடிப்படை / ஈட்டியது'}</th>
                    <th>{isEnglish ? 'OT Pay' : 'OT ஊதியம்'}</th>
                    <th>{isEnglish ? 'Late Ded.' : 'தாமதப் பிடித்தம்'}</th>
                    <th>{isEnglish ? 'Advances' : 'முன்பணம்'}</th>
                    <th>{isEnglish ? 'Net Payable' : 'நிகர சம்பளம்'}</th>
                    <th style={{ textAlign: 'right' }}>{isEnglish ? 'Payslip' : 'சம்பள சீட்டு'}</th>
                  </tr>
                </thead>
                <tbody>
                  {payrollRows.map(r => (
                    <tr key={r.member.id}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{r.member.name}</div>
                        <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{r.member.empCode} · {r.member.payType}</div>
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {r.presentDays}{isEnglish ? 'P' : 'வ'} · {r.halfDays}{isEnglish ? 'H' : 'அ'} · {r.leaveDays}{isEnglish ? 'L' : 'வி'} · {r.absentDays}{isEnglish ? 'A' : 'இ'} · {r.otMins}{isEnglish ? 'm OT' : 'நி OT'}
                      </td>
                      <td>{formatINR(r.earnedBase)}</td>
                      <td style={{ color: 'var(--bb-status-green)', fontWeight: 600 }}>+{formatINR(r.otPay)}</td>
                      <td style={{ color: 'var(--bb-status-amber)' }}>-{formatINR(r.lateDeduction)}</td>
                      <td style={{ color: 'var(--bb-status-red)' }}>
                        -{formatINR(r.staffAdv)}
                        {r.advAlreadyExpensed > 0 && (
                          <div style={{ fontSize: 10, color: 'var(--bb-text-muted)' }}>({formatINR(r.advAlreadyExpensed)} already expensed)</div>
                        )}
                      </td>
                      <td style={{ fontWeight: 800, color: 'var(--bb-text-primary)' }}>{formatINR(r.netPayable)}</td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                          {r.settled ? (
                            <span className="bb-badge bb-badge-green">Settled</span>
                          ) : (
                            <button
                              type="button"
                              className="bb-btn bb-btn-primary"
                              style={{ padding: '4px 9px', fontSize: 11.5 }}
                              onClick={() => void handleSettleStaffSalary(r.member)}
                              title={`Post incremental salary expense ₹${r.incrementalExpense} without double-counting advances`}
                            >
                              {isEnglish ? 'Approve & Post Salary' : 'சம்பளத்தைச் சேர்'}
                            </button>
                          )}
                          <button className="bb-btn bb-btn-outline" style={{ padding: '4px 9px', fontSize: 11.5 }} onClick={() => handlePrintPayslip(r)}>
                            <Printer size={12} /> {isEnglish ? 'Slip' : 'சீட்டு'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bb-card">
            <div style={{ fontWeight: 700, fontSize: 14.5, marginBottom: 10, color: 'var(--bb-text-primary)' }}>
              {isEnglish ? 'Staff Advances & Loan Ledger' : 'ஊழியர் முன்பணம் & கடன் பேரேடு'}
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>{isEnglish ? 'Date' : 'தேதி'}</th>
                    <th>{isEnglish ? 'Staff Name' : 'ஊழியர் பெயர்'}</th>
                    <th>{isEnglish ? 'Mode' : 'முறை'}</th>
                    <th>{isEnglish ? 'Note' : 'குறிப்பு'}</th>
                    <th style={{ textAlign: 'right' }}>{isEnglish ? 'Amount' : 'தொகை'}</th>
                  </tr>
                </thead>
                <tbody>
                  {advances.map(a => (
                    <tr key={a.id}>
                      <td>{a.date}</td>
                      <td style={{ fontWeight: 600 }}>{a.staffName}</td>
                      <td>{a.method}</td>
                      <td style={{ color: 'var(--bb-text-muted)' }}>{a.note}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{formatINR(a.amount)}</td>
                    </tr>
                  ))}
                  {advances.length === 0 && (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', color: 'var(--bb-text-muted)', padding: 16 }}>
                        {isEnglish ? 'No advances recorded yet.' : 'முன்பண பதிவுகள் இல்லை.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* ====================================================================
          MODALS: ADD/EDIT STAFF, SHIFT, ADVANCE
          ==================================================================== */}
      {staffModalOpen && (
        <div className="bb-modal-backdrop" onClick={() => setStaffModalOpen(false)}>
          <div className="bb-modal-card" style={{ maxWidth: 480 }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <strong style={{ fontSize: 15 }}>
                {editingStaffId
                  ? (isEnglish ? 'Edit Staff & Biometrics' : 'ஊழியர் & பயோமெட்ரிக் திருத்தம்')
                  : (isEnglish ? 'Add Staff Member' : 'புதிய ஊழியர் சேர்')}
              </strong>
              <button onClick={() => setStaffModalOpen(false)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--bb-text-muted)' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSaveStaff} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Staff Name *' : 'ஊழியர் பெயர் *'}</label>
                  <input className="bb-input" required value={stfName} onChange={e => setStfName(e.target.value)} placeholder={isEnglish ? 'e.g. R. Senthil' : 'எ.கா. ஆர். செந்தில்'} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Phone' : 'தொலைபேசி'}</label>
                  <input className="bb-input" value={stfPhone} onChange={e => setStfPhone(e.target.value)} placeholder="98400..." />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Role' : 'பணி'}</label>
                  <select className="bb-input" value={stfRole} onChange={e => setStfRole(e.target.value as StaffMember['role'])}>
                    <option value="Cashier">{isEnglish ? 'Cashier' : 'காசாளர்'}</option>
                    <option value="Manager">{isEnglish ? 'Manager' : 'மேலாளர்'}</option>
                    <option value="Packer">{isEnglish ? 'Packer' : 'பேக்கர்'}</option>
                    <option value="Helper">{isEnglish ? 'Helper' : 'உதவியாளர்'}</option>
                    <option value="Delivery">{isEnglish ? 'Delivery' : 'டெலிவரி'}</option>
                  </select>
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Assigned Shop' : 'ஒதுக்கப்பட்ட கடை'}</label>
                  <select className="bb-input" value={stfShopId} onChange={e => setStfShopId(e.target.value)}>
                    {store.shops.map(sh => (
                      <option key={sh.id} value={sh.id}>{sh.name}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Shift' : 'ஷிப்ட்'}</label>
                  <select className="bb-input" value={stfShiftId} onChange={e => setStfShiftId(e.target.value)}>
                    {shifts.map(sh => (
                      <option key={sh.id} value={sh.id}>{sh.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Biometric Device ID' : 'பயோமெட்ரிக் சாதன எண்'}</label>
                  <input className="bb-input" value={stfDeviceId} onChange={e => setStfDeviceId(e.target.value)} placeholder="106" />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Pay Basis' : 'ஊதிய அடிப்படை'}</label>
                  <select className="bb-input" value={stfPayType} onChange={e => setStfPayType(e.target.value as StaffMember['payType'])}>
                    <option value="Monthly">{isEnglish ? 'Monthly Salary' : 'மாத சம்பளம்'}</option>
                    <option value="Daily">{isEnglish ? 'Daily Wage' : 'தினசரி கூலி'}</option>
                    <option value="Hourly">{isEnglish ? 'Hourly Rate' : 'மணி நேர ஊதியம்'}</option>
                  </select>
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Base Pay (₹)' : 'அடிப்படை ஊதியம் (₹)'}</label>
                  <input type="number" className="bb-input" value={stfBasePay} onChange={e => setStfBasePay(e.target.value)} />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'RFID Card No (Fallback)' : 'RFID அட்டை எண்'}</label>
                  <input className="bb-input" value={stfRfid} onChange={e => setStfRfid(e.target.value)} placeholder="RF-1006" />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', paddingTop: 18 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
                    <input type="checkbox" checked={stfFingerEnrolled} onChange={e => setStfFingerEnrolled(e.target.checked)} />
                    {isEnglish ? 'Fingerprint Enrolled' : 'விரல் ரேகை பதிவு செய்யப்பட்டது'}
                  </label>
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="bb-btn bb-btn-outline" onClick={() => setStaffModalOpen(false)}>
                  {isEnglish ? 'Cancel' : 'ரத்து'}
                </button>
                <button type="submit" className="bb-btn bb-btn-primary">
                  {isEnglish ? 'Save Staff' : 'ஊழியரைச் சேமி'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {shiftModalOpen && (
        <div className="bb-modal-backdrop" onClick={() => setShiftModalOpen(false)}>
          <div className="bb-modal-card" style={{ maxWidth: 420 }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <strong style={{ fontSize: 15 }}>
                {editingShiftId ? (isEnglish ? 'Edit Shift' : 'ஷிப்ட் திருத்து') : (isEnglish ? 'Create Shift' : 'புதிய ஷிப்ட் உருவாக்கு')}
              </strong>
              <button onClick={() => setShiftModalOpen(false)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--bb-text-muted)' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSaveShift} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <label className="bb-label">{isEnglish ? 'Shift Name' : 'ஷிப்ட் பெயர்'}</label>
                <input className="bb-input" required value={shfName} onChange={e => setShfName(e.target.value)} placeholder={isEnglish ? 'e.g. 1st Shift / 2nd Shift' : 'எ.கா. காலை ஷிப்ட்'} />
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Shop Scope (Optional)' : 'கடை (விருப்பம்)'}</label>
                <select className="bb-input" value={shfShopId} onChange={e => setShfShopId(e.target.value)}>
                  <option value="">All Shops (Global Template)</option>
                  {store.shops.map(s => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
                </select>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Start Time' : 'தொடக்க நேரம்'}</label>
                  <input type="time" className="bb-input" value={shfStart} onChange={e => setShfStart(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'End Time' : 'முடிவு நேரம்'}</label>
                  <input type="time" className="bb-input" value={shfEnd} onChange={e => setShfEnd(e.target.value)} />
                </div>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Grace Period (mins)' : 'சலுகை நேரம் (நிமிடங்கள்)'}</label>
                  <input type="number" className="bb-input" value={shfGrace} onChange={e => setShfGrace(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'OT Multiplier (x)' : 'OT பெருக்கி (x)'}</label>
                  <input type="number" step="0.1" className="bb-input" value={shfOtMult} onChange={e => setShfOtMult(e.target.value)} />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="bb-btn bb-btn-outline" onClick={() => setShiftModalOpen(false)}>
                  {isEnglish ? 'Cancel' : 'ரத்து'}
                </button>
                <button type="submit" className="bb-btn bb-btn-primary">
                  {isEnglish ? 'Save Shift' : 'ஷிப்டைச் சேமி'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {advModalOpen && (
        <div className="bb-modal-backdrop" onClick={() => setAdvModalOpen(false)}>
          <div className="bb-modal-card" style={{ maxWidth: 420 }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <strong style={{ fontSize: 15 }}>
                {isEnglish ? 'Record Staff Advance' : 'ஊழியர் முன்பணம் பதிவு'}
              </strong>
              <button onClick={() => setAdvModalOpen(false)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--bb-text-muted)' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSaveAdvance} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <label className="bb-label">{isEnglish ? 'Staff Member' : 'ஊழியர்'}</label>
                <select className="bb-input" value={advStaffId} onChange={e => setAdvStaffId(e.target.value)}>
                  {staffList.map(s => (
                    <option key={s.id} value={s.id}>{s.empCode} · {s.name}</option>
                  ))}
                </select>
              </div>
              <div className="bb-grid-2">
                <div>
                  <label className="bb-label">{isEnglish ? 'Amount (₹)' : 'தொகை (₹)'}</label>
                  <input type="number" className="bb-input" required value={advAmount} onChange={e => setAdvAmount(e.target.value)} />
                </div>
                <div>
                  <label className="bb-label">{isEnglish ? 'Payment Mode' : 'செலுத்தும் முறை'}</label>
                  <select className="bb-input" value={advMethod} onChange={e => setAdvMethod(e.target.value as 'CASH' | 'UPI')}>
                    <option value="CASH">{isEnglish ? 'CASH' : 'ரொக்கம் (CASH)'}</option>
                    <option value="UPI">UPI</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="bb-label">{isEnglish ? 'Note / Reason' : 'குறிப்பு / காரணம்'}</label>
                <input className="bb-input" value={advNote} onChange={e => setAdvNote(e.target.value)} />
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
                <input type="checkbox" checked={advPostExpense} onChange={e => setAdvPostExpense(e.target.checked)} />
                {isEnglish ? 'Also post to Shop Expenses / Cash Till' : 'கடை செலவுகள் / பணப்பெட்டியிலும் பதிவு செய்'}
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="bb-btn bb-btn-outline" onClick={() => setAdvModalOpen(false)}>
                  {isEnglish ? 'Cancel' : 'ரத்து'}
                </button>
                <button type="submit" className="bb-btn bb-btn-primary">
                  {isEnglish ? 'Save Advance' : 'முன்பணத்தைச் சேமி'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
