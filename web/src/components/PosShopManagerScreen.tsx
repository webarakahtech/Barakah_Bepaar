import React, { useEffect, useMemo, useState } from 'react';
import {
  AdminExpense,
  AdminStoreData,
  StaffAllocationRecord,
  formatINR,
  isExpenseRecognized,
  loadAdminStore,
  localTodayStr,
  saveAdminStore
} from '../lib/shopStore';
import {
  computeShopProfitabilityMatrix,
  computeStaffMonthlyPayroll,
  resolveEffectiveStaffAssignment,
  validateStaffAllocationCandidate
} from '../lib/cr03ExpensesAndProfit';
import {
  STORE_SYNCED_EVENT,
  enqueueAdminDeltaOp,
  generateOperationId
} from '../lib/offlineSync';
import { getApiToken, sendAdminDeltaToApi } from '../lib/apiClient';
import { getPermissionsForUser, UserLevel } from '../lib/userStore';
import '../styles/classicTheme.css';

interface PosShopManagerScreenProps {
  onClose: () => void;
  isEnglish?: boolean;
  username: string;
  userLevel: UserLevel;
  shopId?: string;
}

export const PosShopManagerScreen: React.FC<PosShopManagerScreenProps> = ({
  onClose,
  isEnglish = true,
  username,
  userLevel,
  shopId
}) => {
  const [store, setStore] = useState<AdminStoreData>(() => loadAdminStore());
  const perms = useMemo(() => getPermissionsForUser(username, userLevel), [username, userLevel]);

  // Strictly lock Manager visibility & mutations to assigned shopId (never fall back to other shops for User accounts)
  const assignedShop = useMemo(() => {
    const byId = shopId ? store.shops.find(s => s.id === shopId) : undefined;
    if (byId) return byId;
    const byUser = store.shops.find(s => s.cashierUsername.toUpperCase() === username.toUpperCase());
    if (byUser) return byUser;
    return userLevel === 'Administrator' ? store.shops[0] : undefined;
  }, [store.shops, shopId, username, userLevel]);

  const activeShopId = assignedShop?.id || '';
  const todayIso = localTodayStr(0);
  const currentMonth = todayIso.slice(0, 7);

  const allowedTabs = useMemo(() => {
    const tabs: { id: 'staff' | 'shifts' | 'salary' | 'expenses' | 'rent' | 'profit'; label: string }[] = [];
    if (userLevel === 'Administrator' || perms.viewShopStaff) tabs.push({ id: 'staff', label: isEnglish ? 'Shop Staff' : 'ஊழியர்கள்' });
    if (userLevel === 'Administrator' || perms.manageShopShifts) tabs.push({ id: 'shifts', label: isEnglish ? 'Shifts & Roster' : 'ஷிப்ட் ஒதுக்கீடு' });
    if (userLevel === 'Administrator' || perms.viewShopSalary) tabs.push({ id: 'salary', label: isEnglish ? 'Salary View' : 'சம்பளம்' });
    if (userLevel === 'Administrator' || perms.manageShopExpenses) tabs.push({ id: 'expenses', label: isEnglish ? 'Shop Expenses & EB' : 'செலவுகள் & EB' });
    if (userLevel === 'Administrator' || perms.viewShopRent) tabs.push({ id: 'rent', label: isEnglish ? 'Shop Rent Status' : 'வாடகை நிலை' });
    if (userLevel === 'Administrator' || perms.viewShopProfit) tabs.push({ id: 'profit', label: isEnglish ? 'Shop P&L Summary' : 'கடை லாபம்' });
    return tabs;
  }, [perms, userLevel, isEnglish]);

  const [tab, setTab] = useState<'staff' | 'shifts' | 'salary' | 'expenses' | 'rent' | 'profit'>(() => allowedTabs[0]?.id || 'staff');
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Scoped Shift Assignment state (within assignedShop ONLY)
  const [allocStaffId, setAllocStaffId] = useState<string>('');
  const [allocShiftId, setAllocShiftId] = useState<string>(store.shifts?.[0]?.id || 'shf-1');
  const [allocType, setAllocType] = useState<StaffAllocationRecord['allocationType']>('Effective');
  const [allocFrom, setAllocFrom] = useState<string>(todayIso);
  const [allocTo, setAllocTo] = useState<string>('');
  const [endPriorOnConflict, setEndPriorOnConflict] = useState<boolean>(false);

  // Scoped Expense Entry state
  const [expTitle, setExpTitle] = useState('');
  const [expCat, setExpCat] = useState('Staff Tea & Welfare');
  const [expAmt, setExpAmt] = useState('');
  const [expMode, setExpMode] = useState<'CASH' | 'UPI' | 'BANK'>('CASH');

  useEffect(() => {
    const syncHandler = () => setStore(loadAdminStore());
    window.addEventListener(STORE_SYNCED_EVENT, syncHandler);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, syncHandler);
  }, []);

  const scopedStaff = useMemo(() => {
    if (!activeShopId) return [];
    return (store.staff || []).filter(s => {
      if (s.shopId === activeShopId) return true;
      return resolveEffectiveStaffAssignment(store, s.id, todayIso).shopId === activeShopId;
    });
  }, [store, activeShopId, todayIso]);

  useEffect(() => {
    if (!allocStaffId && scopedStaff.length > 0) {
      setAllocStaffId(scopedStaff[0].id);
    }
  }, [scopedStaff, allocStaffId]);

  const sendDeltaOrQueue = async (
    nextStore: AdminStoreData,
    action: Parameters<typeof sendAdminDeltaToApi>[0],
    payload: Record<string, unknown>,
    opId: string
  ) => {
    saveAdminStore(nextStore);
    setStore(nextStore);
    window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: nextStore }));
    if (getApiToken()) {
      try {
        await sendAdminDeltaToApi(action, payload, opId);
      } catch {
        await enqueueAdminDeltaOp(action, payload, { operationId: opId });
      }
    }
  };

  const handleAssignShift = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    if (!activeShopId || (!perms.manageShopShifts && userLevel !== 'Administrator')) {
      setStatusMsg({ type: 'err', text: 'You do not have permission to modify shifts for this shop.' });
      return;
    }
    const member = scopedStaff.find(s => s.id === allocStaffId);
    const shiftObj = (store.shifts || []).find(sh => sh.id === allocShiftId);
    if (!member || !shiftObj) {
      setStatusMsg({ type: 'err', text: 'Select a valid employee assigned to this shop and a shift.' });
      return;
    }
    const opId = generateOperationId('alloc_shf');
    const cand: StaffAllocationRecord = {
      id: `salloc-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      staffId: member.id,
      staffName: member.name,
      shopId: activeShopId, // Always bound to manager's own shop
      shiftId: shiftObj.id,
      shiftName: shiftObj.name,
      allocationType: allocType,
      effectiveFrom: allocFrom,
      effectiveTo: allocTo || undefined,
      status: 'Active',
      createdBy: username,
      updatedAt: new Date().toISOString(),
      operationId: opId
    };

    const existingList = store.staffAllocations || [];
    let workingAllocations = [...existingList];
    const check = validateStaffAllocationCandidate(workingAllocations, cand);
    if (!check.ok) {
      if (!endPriorOnConflict) {
        setStatusMsg({ type: 'err', text: check.error });
        return;
      }
      workingAllocations = workingAllocations.map(a =>
        a.id === check.conflictingAllocation.id ? { ...a, status: 'Ended', effectiveTo: allocFrom } : a
      );
      const recheck = validateStaffAllocationCandidate(workingAllocations, cand);
      if (!recheck.ok) {
        setStatusMsg({ type: 'err', text: recheck.error });
        return;
      }
    }
    const nextStore: AdminStoreData = {
      ...store,
      staffAllocations: [cand, ...workingAllocations]
    };
    await sendDeltaOrQueue(
      nextStore,
      'upsert_staff_allocation',
      { allocation: cand, endOverlapIds: endPriorOnConflict ? existingList.filter(a => !workingAllocations.some(w => w.id === a.id && w.status === 'Active')).map(a => a.id) : [] },
      opId
    );
    setStatusMsg({ type: 'ok', text: `${member.name} scheduled to ${shiftObj.name} (${allocFrom}${allocTo ? ` to ${allocTo}` : ''}).` });
  };

  const handleRecordScopedExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    if (!activeShopId || (!perms.manageShopExpenses && userLevel !== 'Administrator')) {
      setStatusMsg({ type: 'err', text: 'Permission required to record shop expenses.' });
      return;
    }
    const amt = Number(expAmt);
    if (!expTitle.trim() || !Number.isFinite(amt) || amt <= 0) {
      setStatusMsg({ type: 'err', text: 'Enter expense description and amount > ₹0.' });
      return;
    }
    const opId = generateOperationId('pos_exp');
    const exp: AdminExpense = {
      id: `exp-mgr-${Date.now()}`,
      date: todayIso,
      title: expTitle.trim(),
      category: expCat,
      shopId: activeShopId,
      amount: Number(amt.toFixed(2)),
      status: 'Recognized',
      sourceModule: 'POS',
      operationId: opId,
      createdBy: username,
      paymentMode: expMode
    };
    const nextStore = { ...store, expenses: [exp, ...(store.expenses || [])] };
    await sendDeltaOrQueue(nextStore, 'record_pos_event', { type: 'expense', data: exp, operationId: opId }, opId);
    setExpTitle('');
    setExpAmt('');
    setStatusMsg({ type: 'ok', text: `Recorded ${formatINR(exp.amount)} under ${expCat} for ${assignedShop?.code}.` });
  };

  const profitMatrix = useMemo(
    () =>
      activeShopId
        ? computeShopProfitabilityMatrix(store, `${currentMonth}-01`, todayIso, activeShopId)
        : null,
    [store, activeShopId, currentMonth, todayIso]
  );

  return (
    <div className="win-child-window" style={{ width: 'min(920px, 96%)', height: 'min(640px, 94%)', margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>
          {isEnglish
            ? `Shop Manager Console — ${assignedShop ? `${assignedShop.code} · ${assignedShop.name}` : 'Unassigned Scope'}`
            : 'கடை மேலாளர் கட்டுப்பாட்டகம்'}
        </span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose} title="Close (Esc)">✕</button>
      </div>

      <div style={{ padding: 10, background: '#ECE9D8', flex: 1, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
        {!activeShopId ? (
          <div style={{ padding: 16, background: '#FEE2E2', border: '1px solid #DC2626', color: '#991B1B', fontWeight: 'bold' }}>
            Shop Manager scope requires a valid assigned shop (`shopId`). Contact HQ Admin to assign your account to a shop.
          </div>
        ) : (
          <>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', borderBottom: '1px solid #808080', paddingBottom: 6 }}>
              {allowedTabs.map(t => (
                <button
                  key={t.id}
                  type="button"
                  className="win-btn-classic"
                  style={{
                    height: 'auto',
                    padding: '4px 10px',
                    fontWeight: 'bold',
                    background: tab === t.id ? '#1F4E63' : '#FFFFFF',
                    color: tab === t.id ? '#FFFFFF' : '#0F172A'
                  }}
                  onClick={() => { setTab(t.id); setStatusMsg(null); }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {statusMsg && (
              <div style={{
                padding: '6px 10px',
                fontSize: 12,
                fontWeight: 'bold',
                background: statusMsg.type === 'ok' ? '#DCFCE7' : '#FEE2E2',
                color: statusMsg.type === 'ok' ? '#14532D' : '#991B1B',
                border: `1px solid ${statusMsg.type === 'ok' ? '#16A34A' : '#DC2626'}`
              }}>
                {statusMsg.text}
              </div>
            )}

            <div style={{ flex: 1, overflowY: 'auto', background: '#FFFFFF', border: '1px inset #808080', padding: 10 }}>
              {tab === 'staff' && (
                <div>
                  <h4 style={{ margin: '0 0 8px 0', color: '#000080' }}>
                    {assignedShop?.code} Staff &amp; Active Shifts ({todayIso})
                  </h4>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead>
                      <tr><th>Emp Code</th><th>Name</th><th>Role</th><th>Effective Shift</th><th>Basis</th></tr>
                    </thead>
                    <tbody>
                      {scopedStaff.map(m => {
                        const eff = resolveEffectiveStaffAssignment(store, m.id, todayIso);
                        const sh = (store.shifts || []).find(x => x.id === eff.shiftId);
                        return (
                          <tr key={m.id}>
                            <td style={{ fontWeight: 'bold' }}>{m.empCode}</td>
                            <td style={{ fontWeight: 'bold' }}>{m.name}</td>
                            <td>{m.role}</td>
                            <td>{sh ? `${sh.name} (${sh.startTime}–${sh.endTime})` : eff.shiftId}</td>
                            <td>{eff.allocationType}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {tab === 'shifts' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <form onSubmit={handleAssignShift} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, padding: 8, background: '#F8FAFC', border: '1px solid #CBD5E1' }}>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>Staff ({assignedShop?.code})</label>
                      <select className="win-input-classic" style={{ width: '100%' }} value={allocStaffId} onChange={e => setAllocStaffId(e.target.value)}>
                        {scopedStaff.map(m => <option key={m.id} value={m.id}>{m.empCode} · {m.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>Shift</label>
                      <select className="win-input-classic" style={{ width: '100%' }} value={allocShiftId} onChange={e => setAllocShiftId(e.target.value)}>
                        {(store.shifts || []).filter(sh => !sh.shopId || sh.shopId === activeShopId).map(sh => (
                          <option key={sh.id} value={sh.id}>{sh.name} ({sh.startTime}–{sh.endTime})</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>Type</label>
                      <select className="win-input-classic" style={{ width: '100%' }} value={allocType} onChange={e => setAllocType(e.target.value as StaffAllocationRecord['allocationType'])}>
                        <option value="Effective">Date-Effective</option>
                        <option value="Temporary">Temporary Cover</option>
                        <option value="Permanent">Permanent Shift</option>
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>From Date</label>
                      <input type="date" className="win-input-classic" style={{ width: '100%' }} value={allocFrom} onChange={e => setAllocFrom(e.target.value)} />
                    </div>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>To Date (Optional)</label>
                      <input type="date" className="win-input-classic" style={{ width: '100%' }} value={allocTo} onChange={e => setAllocTo(e.target.value)} />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', gap: 4 }}>
                      <label style={{ fontSize: 10.5, display: 'flex', alignItems: 'center', gap: 4 }}>
                        <input type="checkbox" checked={endPriorOnConflict} onChange={e => setEndPriorOnConflict(e.target.checked)} />
                        End prior overlap
                      </label>
                      <button type="submit" className="win-btn-classic" style={{ fontWeight: 'bold', background: '#DCFCE7' }}>Assign Shift</button>
                    </div>
                  </form>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead><tr><th>Staff</th><th>Shift</th><th>Type</th><th>Dates</th><th>Status</th></tr></thead>
                    <tbody>
                      {(store.staffAllocations || []).filter(a => a.shopId === activeShopId).map(a => (
                        <tr key={a.id}>
                          <td>{a.staffName || a.staffId}</td>
                          <td>{a.shiftName || a.shiftId}</td>
                          <td>{a.allocationType}</td>
                          <td>{a.effectiveFrom} → {a.effectiveTo || 'Ongoing'}</td>
                          <td>{a.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {tab === 'salary' && (
                <div>
                  <div style={{ fontSize: 11.5, color: '#475569', marginBottom: 6 }}>
                    Monthly Payroll Preview ({currentMonth}) · HQ Admin online approval is required to settle &amp; post official payroll expenses.
                  </div>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead><tr><th>Employee</th><th>Present</th><th>Gross Earned</th><th>Advances</th><th>Net Payable</th><th>Status</th></tr></thead>
                    <tbody>
                      {scopedStaff.map(m => {
                        const r = computeStaffMonthlyPayroll(store, m, currentMonth);
                        const settled = (store.staffSalarySettlements || []).some(s => s.staffId === m.id && s.billingMonth === currentMonth && s.status === 'Settled');
                        return (
                          <tr key={m.id}>
                            <td style={{ fontWeight: 'bold' }}>{m.empCode} · {m.name}</td>
                            <td>{r.presentDays}P / {r.halfDays}H</td>
                            <td>{formatINR(r.grossEarned)}</td>
                            <td>{formatINR(r.advancesDeducted)}</td>
                            <td style={{ fontWeight: 'bold' }}>{formatINR(r.netPayable)}</td>
                            <td>{settled ? 'Settled' : 'Pending HQ Approval'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {tab === 'expenses' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <form onSubmit={handleRecordScopedExpense} style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr 110px 90px 110px', gap: 8, alignItems: 'end', padding: 8, background: '#F8FAFC', border: '1px solid #CBD5E1' }}>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>Category</label>
                      <select className="win-input-classic" style={{ width: '100%' }} value={expCat} onChange={e => setExpCat(e.target.value)}>
                        <option value="Staff Tea & Welfare">Staff Tea &amp; Welfare</option>
                        <option value="Logistics">Logistics</option>
                        <option value="Packing & Supplies">Packing &amp; Supplies</option>
                        <option value="Maintenance">Maintenance</option>
                        <option value="Other Expenses">Other Expenses</option>
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>Description *</label>
                      <input className="win-input-classic" style={{ width: '100%' }} required value={expTitle} onChange={e => setExpTitle(e.target.value)} />
                    </div>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>Amount (₹) *</label>
                      <input type="number" step="0.01" min="0.01" className="win-input-classic" style={{ width: '100%' }} required value={expAmt} onChange={e => setExpAmt(e.target.value)} />
                    </div>
                    <div>
                      <label style={{ fontSize: 11, fontWeight: 'bold', display: 'block' }}>Mode</label>
                      <select className="win-input-classic" style={{ width: '100%' }} value={expMode} onChange={e => setExpMode(e.target.value as 'CASH' | 'UPI' | 'BANK')}>
                        <option value="CASH">CASH</option>
                        <option value="UPI">UPI</option>
                        <option value="BANK">BANK</option>
                      </select>
                    </div>
                    <button type="submit" className="win-btn-classic" style={{ fontWeight: 'bold', background: '#DCFCE7' }}>Save Expense</button>
                  </form>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead><tr><th>Date</th><th>Category</th><th>Description</th><th>Status</th><th>Amount</th></tr></thead>
                    <tbody>
                      {(store.expenses || []).filter(e => e.shopId === activeShopId).slice(0, 40).map(e => (
                        <tr key={e.id}>
                          <td>{e.date}</td>
                          <td>{e.category}</td>
                          <td>{e.title}</td>
                          <td>{isExpenseRecognized(e) ? 'Recognized' : 'Reversed'}</td>
                          <td style={{ fontWeight: 'bold' }}>{formatINR(e.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {tab === 'rent' && (
                <div>
                  <div style={{ fontSize: 12, color: '#475569', marginBottom: 8 }}>
                    {(() => {
                      const cfg = (store.shopRentConfigs || []).find(c => c.shopId === activeShopId);
                      return cfg
                        ? `Lease Landlord: ${cfg.landlordName} · Monthly Rent: ${formatINR(cfg.monthlyRent)} · Due Day: ${cfg.dueDay} (HQ Admin approves rent payment)`
                        : 'No Shop Rent configuration found for this shop yet. Configure in Admin HQ → Expenses, Rent & EB.';
                    })()}
                  </div>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead><tr><th>Month</th><th>Due Date</th><th>Due Amount</th><th>Paid Amount</th><th>Status</th></tr></thead>
                    <tbody>
                      {(store.shopRentPayments || []).filter(p => p.shopId === activeShopId).map(p => (
                        <tr key={p.id}>
                          <td>{p.billingMonth}</td>
                          <td>{p.dueDate}</td>
                          <td>{formatINR(p.dueAmount)}</td>
                          <td>{formatINR(p.paidAmount)}</td>
                          <td style={{ fontWeight: 'bold' }}>{p.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {tab === 'profit' && profitMatrix && (
                <div>
                  <h4 style={{ margin: '0 0 8px 0', color: '#000080' }}>
                    {assignedShop?.code} Operating Profitability ({currentMonth} MTD)
                  </h4>
                  <div style={{ fontSize: 11, color: '#475569', marginBottom: 8 }}>{profitMatrix.expenseRecognitionBasis}</div>
                  <table className="vanigam-grid vanigam-grid-white">
                    <thead>
                      <tr><th>Net Sales</th><th>COGS</th><th>Gross Margin</th><th>Rent</th><th>EB</th><th>Salary &amp; Adv.</th><th>Other Exp.</th><th>Total Exp.</th><th>Net Profit</th></tr>
                    </thead>
                    <tbody>
                      {profitMatrix.rows.map(r => (
                        <tr key={r.shopId}>
                          <td>{formatINR(r.netSales)}</td>
                          <td>{formatINR(r.cogs)}</td>
                          <td style={{ fontWeight: 'bold' }}>{formatINR(r.grossMargin)} ({r.grossMarginPercent}%)</td>
                          <td>{formatINR(r.rentExpense)}</td>
                          <td>{formatINR(r.electricityExpense)}</td>
                          <td>{formatINR(r.salaryAndAdvancesExpense)}</td>
                          <td>{formatINR(r.otherExpenses)}</td>
                          <td style={{ color: '#B91C1C', fontWeight: 'bold' }}>{formatINR(r.totalRecognizedExpenses)}</td>
                          <td style={{ color: r.netOperatingProfit >= 0 ? '#15803D' : '#B91C1C', fontWeight: 'bold' }}>
                            {formatINR(r.netOperatingProfit)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
