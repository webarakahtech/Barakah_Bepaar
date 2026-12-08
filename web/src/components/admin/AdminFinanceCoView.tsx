import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Download,
  Landmark,
  Layers,
  PieChart,
  Plus,
  Scale,
  TrendingUp
} from 'lucide-react';
import {
  AdminStoreData,
  FiJournalEntry,
  exportRowsToCSV,
  formatINR
} from '../../lib/shopStore';
import {
  CHART_OF_ACCOUNTS,
  computeCopaProfitability,
  computeCostCenterVariance,
  computeFinancialStatements,
  getAllJournalEntries,
  getGlAccountName
} from '../../lib/erpEngine';
import { AdminNotifyFn } from './AdminNotifications';

interface AdminFinanceCoViewProps {
  store: AdminStoreData;
  searchQuery: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onNavigate?: (tab: string) => void;
  onNotify?: AdminNotifyFn;
  isEnglish?: boolean;
}

export const AdminFinanceCoView: React.FC<AdminFinanceCoViewProps> = ({
  store,
  searchQuery,
  onUpdateStore,
  onNavigate,
  onNotify,
  isEnglish = true
}) => {
  const [subTab, setSubTab] = useState<'ledger' | 'statements' | 'cost_centers' | 'copa'>('ledger');
  const [moduleFilter, setModuleFilter] = useState<'ALL' | 'MM' | 'EWM' | 'SD' | 'FI' | 'CO'>('ALL');
  const [showVoucherModal, setShowVoucherModal] = useState(false);

  // Manual FI Journal Voucher state
  const [vDate, setVDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [vDrCode, setVDrCode] = useState('6000');
  const [vCrCode, setVCrCode] = useState('1010');
  const [vAmount, setVAmount] = useState('');
  const [vCcCode, setVCcCode] = useState(store.costCenters?.[0]?.code || 'CC-HQ-ADM');
  const [vRefDoc, setVRefDoc] = useState('');
  const [vNarration, setVNarration] = useState('');

  // Editable CO monthly budgets
  const [editingBudgetId, setEditingBudgetId] = useState<string | null>(null);
  const [budgetInput, setBudgetInput] = useState('');

  const allJournals = useMemo(() => getAllJournalEntries(store), [store]);
  const statements = useMemo(() => computeFinancialStatements(store, allJournals), [store, allJournals]);
  const costCenters = useMemo(() => computeCostCenterVariance(store, allJournals), [store, allJournals]);
  const copa = useMemo(() => computeCopaProfitability(store, allJournals), [store, allJournals]);

  const filteredJournals = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allJournals.filter(j => {
      if (moduleFilter !== 'ALL' && j.module !== moduleFilter) return false;
      if (!q) return true;
      return (
        j.docNo.toLowerCase().includes(q) ||
        j.referenceDoc.toLowerCase().includes(q) ||
        j.debitAccountName.toLowerCase().includes(q) ||
        j.creditAccountName.toLowerCase().includes(q) ||
        j.narration.toLowerCase().includes(q) ||
        j.costCenterCode.toLowerCase().includes(q)
      );
    });
  }, [allJournals, moduleFilter, searchQuery]);

  const handlePostManualVoucher = (e: React.FormEvent) => {
    e.preventDefault();
    const amt = Number(vAmount) || 0;
    if (amt <= 0 || vDrCode === vCrCode || !vNarration.trim()) return;
    const cc = (store.costCenters || []).find(c => c.code === vCcCode);
    const entry: FiJournalEntry = {
      id: `fi-man-${Date.now()}`,
      docNo: `JV-${String((store.journalEntries?.length || 0) + 1001)}`,
      date: vDate,
      module: 'FI',
      postingType: 'Manual FI Journal Voucher',
      referenceDoc: vRefDoc.trim() || 'MANUAL-JV',
      debitAccountCode: vDrCode,
      debitAccountName: getGlAccountName(vDrCode),
      creditAccountCode: vCrCode,
      creditAccountName: getGlAccountName(vCrCode),
      amount: Math.round(amt * 100) / 100,
      costCenterCode: vCcCode,
      profitCenterCode: cc?.profitCenterCode || 'PC-HQ',
      narration: vNarration.trim(),
      isAuto: false
    };
    onUpdateStore({
      ...store,
      journalEntries: [entry, ...(store.journalEntries || [])]
    });
    setVAmount('');
    setVRefDoc('');
    setVNarration('');
    setShowVoucherModal(false);
    onNotify?.({
      type: 'success',
      title: `Journal Voucher ${entry.docNo} Posted`,
      message: `Dr ${entry.debitAccountCode} / Cr ${entry.creditAccountCode} · ${formatINR(entry.amount)}`
    });
  };

  const handleSaveBudget = (ccId: string) => {
    const val = Math.max(0, Number(budgetInput) || 0);
    onUpdateStore({
      ...store,
      costCenters: (store.costCenters || []).map(c =>
        c.id === ccId ? { ...c, budgetMonthly: val } : c
      )
    });
    setEditingBudgetId(null);
    onNotify?.({
      type: 'success',
      title: 'CO Cost Center Budget Updated',
      message: `Monthly plan updated to ${formatINR(val)}.`
    });
  };

  const openPoCount = (store.purchaseOrders || []).filter(p => p.status !== 'Invoiced' && p.status !== 'Cancelled').length;
  const pendingEwmCount = (store.warehouseTasks || []).filter(t => t.status === 'Pending').length;
  const activeBillsCount = store.bills.filter(b => b.status !== 'Cancelled').length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* ====================================================================
          SUPERMARKET STANDARDIZATION FLOW BANNER (MM -> EWM -> SD -> FI -> CO)
          ==================================================================== */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <span style={{ fontSize: 11, fontWeight: 800, color: '#1F4E63', letterSpacing: 0.6 }}>
              ENTERPRISE RETAIL STANDARDIZATION PIPELINE
            </span>
            <h2 style={{ margin: '2px 0 0 0', fontSize: 17, fontWeight: 800 }}>
              {isEnglish ? 'MM (Purchasing) → EWM (Warehouse) → SD (POS & Orders) → FI (General Ledger) → CO (Profitability)' : 'MM → EWM → SD → FI → CO ஒருங்கிணைந்த சூப்பர்மார்க்கெட் அமைப்பு'}
            </h2>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span style={{
              fontSize: 12,
              fontWeight: 700,
              padding: '4px 12px',
              borderRadius: 99,
              background: statements.trialBalance.isBalanced ? '#DCFCE7' : '#FEE2E2',
              color: statements.trialBalance.isBalanced ? '#166534' : '#B91C1C'
            }}>
              {statements.trialBalance.isBalanced ? '✓ FI Trial Balance: Dr = Cr Balanced' : '⚠ Ledger Imbalance'}
            </span>
            <button className="bb-btn-primary" onClick={() => setShowVoucherModal(true)}>
              <Plus size={14} /> {isEnglish ? 'Post FI Voucher' : 'FI வவுச்சர் சேர்'}
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 10, alignItems: 'stretch' }}>
          {[
            {
              code: '1. MM',
              title: 'Materials Mgmt',
              stat: `${store.purchases.length} GRNs · ${openPoCount} Open PO`,
              sub: `AP Due: ${formatINR(statements.balanceSheet.apBalance)}`,
              color: '#0369A1',
              bg: '#E0F2FE',
              tab: 'purchase'
            },
            {
              code: '2. EWM',
              title: 'Warehouse Ops',
              stat: `${(store.ewmBins || []).length} Bins · ${pendingEwmCount} Tasks`,
              sub: `Stock Cost: ${formatINR(statements.balanceSheet.liveInventoryValuation)}`,
              color: '#0F766E',
              bg: '#CCFBF1',
              tab: 'inventory'
            },
            {
              code: '3. SD',
              title: 'Sales & POS',
              stat: `${activeBillsCount} Bills · ${(store.salesOrders || []).length} SO`,
              sub: `Net Sales: ${formatINR(statements.pnl.netRevenue)}`,
              color: '#15803D',
              bg: '#DCFCE7',
              tab: 'orders'
            },
            {
              code: '4. FI',
              title: 'Financial Acctg',
              stat: `${allJournals.length} Balanced JEs`,
              sub: `Net Profit: ${formatINR(statements.pnl.netProfit)}`,
              color: '#7C3AED',
              bg: '#EDE9FE',
              tab: 'self_statements'
            },
            {
              code: '5. CO',
              title: 'Controlling',
              stat: `${costCenters.length} Cost Centers`,
              sub: `OpEx + Staff: ${formatINR(statements.pnl.operatingExpenses)}`,
              color: '#B45309',
              bg: '#FEF3C7',
              tab: 'self_copa'
            }
          ].map((step, idx) => (
            <button
              key={step.code}
              type="button"
              onClick={() => {
                if (step.tab === 'self_statements') setSubTab('statements');
                else if (step.tab === 'self_copa') setSubTab('copa');
                else onNavigate?.(step.tab);
              }}
              style={{
                textAlign: 'left',
                padding: '10px 12px',
                borderRadius: 10,
                border: '1px solid var(--bb-border-soft)',
                background: 'var(--bb-surface-soft)',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 4
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11.5, fontWeight: 800, padding: '2px 8px', borderRadius: 99, background: step.bg, color: step.color }}>
                  {step.code}
                </span>
                {idx < 4 && <ArrowRight size={13} color="#94A3B8" />}
              </div>
              <div style={{ fontWeight: 700, fontSize: 13.5, marginTop: 2 }}>{step.title}</div>
              <div style={{ fontSize: 12, color: '#334155', fontWeight: 600 }}>{step.stat}</div>
              <div style={{ fontSize: 11.5, color: step.color, fontWeight: 700 }}>{step.sub}</div>
            </button>
          ))}
        </div>
      </div>

      {/* Sub-Navigation Pills */}
      <div className="bb-card" style={{ padding: '14px 18px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 16 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {([
              ['ledger', 'FI · General Ledger & Journals', <BookOpen size={14} />],
              ['statements', 'FI · Trial Balance, P&L & GST', <Scale size={14} />],
              ['cost_centers', 'CO · Cost Centers & Budgets', <Landmark size={14} />],
              ['copa', 'CO-PA · Store & Category Profitability', <PieChart size={14} />]
            ] as const).map(([key, label, icon]) => (
              <button
                key={key}
                className={subTab === key ? 'bb-btn-primary' : 'bb-btn-outline'}
                onClick={() => setSubTab(key)}
                style={{ fontSize: 12.5 }}
              >
                {icon} {label}
              </button>
            ))}
          </div>

          <button
            className="bb-btn-outline"
            style={{ fontSize: 12 }}
            onClick={() => {
              exportRowsToCSV(
                `Barakah_FI_GL_Journals_${new Date().toISOString().slice(0, 10)}.csv`,
                ['Doc No', 'Date', 'Module', 'Type', 'Ref', 'Debit GL', 'Credit GL', 'Amount', 'Cost Center', 'Profit Center', 'Narration'],
                filteredJournals.map(j => [
                  j.docNo, j.date, j.module, j.postingType, j.referenceDoc,
                  `${j.debitAccountCode} ${j.debitAccountName}`,
                  `${j.creditAccountCode} ${j.creditAccountName}`,
                  j.amount, j.costCenterCode, j.profitCenterCode, j.narration
                ])
              );
              onNotify?.({ type: 'success', title: 'FI Ledger CSV Exported', message: `Exported ${filteredJournals.length} balanced journal entries.` });
            }}
          >
            <Download size={13} /> Export Ledger CSV
          </button>
        </div>

        {/* ================================================================
            TAB 1: FI GENERAL LEDGER & DOUBLE-ENTRY JOURNALS
            ================================================================ */}
        {subTab === 'ledger' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {(['ALL', 'MM', 'EWM', 'SD', 'FI', 'CO'] as const).map(mod => (
                <button
                  key={mod}
                  className={moduleFilter === mod ? 'bb-btn-primary' : 'bb-btn-outline'}
                  style={{ padding: '4px 12px', fontSize: 12 }}
                  onClick={() => setModuleFilter(mod)}
                >
                  {mod} ({mod === 'ALL' ? allJournals.length : allJournals.filter(j => j.module === mod).length})
                </button>
              ))}
            </div>

            <div style={{ overflowX: 'auto', maxHeight: 460 }}>
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>Doc No & Date</th>
                    <th>Mod</th>
                    <th>Debit Account (Dr)</th>
                    <th>Credit Account (Cr)</th>
                    <th>Amount</th>
                    <th>CO Cost / Profit Center</th>
                    <th>Reference & Narration</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredJournals.slice(0, 100).map(j => (
                    <tr key={j.id}>
                      <td>
                        <div style={{ fontWeight: 700, color: '#1F4E63' }}>{j.docNo}</div>
                        <div style={{ fontSize: 11, color: '#64748B' }}>{j.date}</div>
                      </td>
                      <td>
                        <span style={{
                          fontSize: 10.5,
                          fontWeight: 800,
                          padding: '2px 7px',
                          borderRadius: 99,
                          background: j.module === 'SD' ? '#DCFCE7' : j.module === 'MM' ? '#E0F2FE' : j.module === 'EWM' ? '#CCFBF1' : j.module === 'CO' ? '#FEF3C7' : '#EDE9FE',
                          color: '#0F172A'
                        }}>{j.module}</span>
                      </td>
                      <td style={{ fontWeight: 600, color: '#15803D' }}>{j.debitAccountCode} · {j.debitAccountName}</td>
                      <td style={{ fontWeight: 600, color: '#B45309' }}>{j.creditAccountCode} · {j.creditAccountName}</td>
                      <td style={{ fontWeight: 800 }}>{formatINR(j.amount)}</td>
                      <td><code>{j.costCenterCode}</code><div style={{ fontSize: 10.5, color: '#64748B' }}>{j.profitCenterCode}</div></td>
                      <td>
                        <div style={{ fontWeight: 600, fontSize: 12 }}>{j.postingType} · {j.referenceDoc}</div>
                        <div style={{ fontSize: 11.5, color: '#64748B' }}>{j.narration}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ================================================================
            TAB 2: FI TRIAL BALANCE, P&L STATEMENT, BALANCE SHEET & GST
            ================================================================ */}
        {subTab === 'statements' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 }}>
              {/* P&L Statement */}
              <div style={{ border: '1px solid var(--bb-border-soft)', borderRadius: 10, padding: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <strong style={{ fontSize: 14.5 }}>FI Income Statement (P&L)</strong>
                  <span style={{ fontSize: 11.5, fontWeight: 700, padding: '2px 9px', borderRadius: 99, background: '#DCFCE7', color: '#166534' }}>
                    Net Margin: {statements.pnl.netMarginPct}%
                  </span>
                </div>
                {[
                  ['Retail POS Revenue (4000)', formatINR(statements.pnl.retailRevenue), '#0F172A'],
                  ['Wholesale / B2B Sales (4010)', formatINR(statements.pnl.wholesaleRevenue), '#0F172A'],
                  ['(-) Sales Returns (4100)', `-${formatINR(statements.pnl.salesReturns)}`, '#B45309'],
                  ['Net Operating Revenue', formatINR(statements.pnl.netRevenue), '#0369A1'],
                  ['(-) COGS / Goods Issue (5000)', `-${formatINR(statements.pnl.cogs)}`, '#475569'],
                  ['(-) EWM Shrinkage & Expiry (5100)', `-${formatINR(statements.pnl.shrinkageLoss)}`, '#DC2626'],
                  ['Gross Profit', formatINR(statements.pnl.grossProfit), '#15803D'],
                  ['(-) Store Rent & Utilities (6000)', `-${formatINR(statements.pnl.rentUtilities)}`, '#475569'],
                  ['(-) Staff Payroll & Advances (6100)', `-${formatINR(statements.pnl.payrollCost)}`, '#475569'],
                  ['(-) Logistics & Overhead (6200)', `-${formatINR(statements.pnl.generalOverhead)}`, '#475569'],
                  ['FI Net Profit / (Loss)', formatINR(statements.pnl.netProfit), statements.pnl.netProfit >= 0 ? '#15803D' : '#DC2626']
                ].map(([lbl, val, col], idx) => (
                  <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 0', borderTop: idx === 10 || idx === 6 ? '2px solid var(--bb-border-soft)' : '1px dashed var(--bb-border-soft)', fontWeight: idx === 10 || idx === 6 || idx === 3 ? 700 : 500, fontSize: 12.5 }}>
                    <span>{lbl}</span>
                    <span style={{ color: col }}>{val}</span>
                  </div>
                ))}
              </div>

              {/* Balance Sheet & GST Register */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ border: '1px solid var(--bb-border-soft)', borderRadius: 10, padding: 14 }}>
                  <strong style={{ fontSize: 14.5, display: 'block', marginBottom: 8 }}>FI Balance Sheet Snapshot</strong>
                  {[
                    ['Cash in Hand / Till (1000)', formatINR(statements.balanceSheet.cashBalance)],
                    ['Bank & UPI Clearing (1010)', formatINR(statements.balanceSheet.bankUpiBalance)],
                    ['Live Physical Stock Value (EWM)', formatINR(statements.balanceSheet.liveInventoryValuation)],
                    ['Customer Udhaar AR (1300)', formatINR(statements.balanceSheet.arBalance)],
                    ['Inter-Shop Receivable (1320)', formatINR(statements.balanceSheet.interShopAr)],
                    ['Vendor Payables AP (2000)', formatINR(statements.balanceSheet.apBalance)]
                  ].map(([lbl, val], idx) => (
                    <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 0', borderBottom: '1px dashed var(--bb-border-soft)', fontSize: 12.5 }}>
                      <span>{lbl}</span>
                      <strong>{val}</strong>
                    </div>
                  ))}
                </div>

                <div style={{ border: '1px solid var(--bb-border-soft)', borderRadius: 10, padding: 14, background: '#F8FAFC' }}>
                  <strong style={{ fontSize: 14, display: 'block', marginBottom: 8 }}>GST Input Tax Credit vs Output Liability</strong>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '4px 0' }}>
                    <span>Output GST Collected on Sales (2200)</span>
                    <strong style={{ color: '#B45309' }}>{formatINR(statements.gst.outputGst)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '4px 0' }}>
                    <span>(-) Input GST Credit on Purchases (1310)</span>
                    <strong style={{ color: '#15803D' }}>-{formatINR(statements.gst.inputGst)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5, fontWeight: 800, paddingTop: 6, borderTop: '2px solid #CBD5E1', marginTop: 4 }}>
                    <span>Net GST Payable / (Credit Carryforward)</span>
                    <span style={{ color: statements.gst.netGstPayable >= 0 ? '#B91C1C' : '#15803D' }}>
                      {formatINR(statements.gst.netGstPayable)}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Full Trial Balance Table */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <strong style={{ fontSize: 14.5 }}>FI Trial Balance (Chart of Accounts)</strong>
                <span style={{ fontSize: 12, fontWeight: 700, color: '#15803D' }}>
                  <CheckCircle2 size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Total Dr {formatINR(statements.trialBalance.totalDebit)} = Total Cr {formatINR(statements.trialBalance.totalCredit)}
                </span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>GL Code</th>
                      <th>Account Name</th>
                      <th>Type</th>
                      <th>Debit Total</th>
                      <th>Credit Total</th>
                      <th>Net Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {statements.trialBalance.rows.map(r => (
                      <tr key={r.account.code}>
                        <td><code>{r.account.code}</code></td>
                        <td style={{ fontWeight: 600 }}>{r.account.name}</td>
                        <td>{r.account.type}</td>
                        <td>{formatINR(r.debitTotal)}</td>
                        <td>{formatINR(r.creditTotal)}</td>
                        <td style={{ fontWeight: 700 }}>{formatINR(r.netBalance)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================
            TAB 3: CO COST CENTERS & BUDGET VS ACTUAL VARIANCE
            ================================================================ */}
        {subTab === 'cost_centers' && (
          <div style={{ overflowX: 'auto' }}>
            <table className="bb-table">
              <thead>
                <tr>
                  <th>Cost Center</th>
                  <th>Department & Profit Center</th>
                  <th>Direct Expenses</th>
                  <th>Payroll / Advances</th>
                  <th>EWM Shrinkage</th>
                  <th>Actual Cost</th>
                  <th>Monthly Budget</th>
                  <th>Variance</th>
                </tr>
              </thead>
              <tbody>
                {costCenters.map(row => (
                  <tr key={row.costCenter.id}>
                    <td>
                      <strong style={{ color: '#1F4E63' }}>{row.costCenter.code}</strong>
                      <div style={{ fontSize: 11.5, color: '#64748B' }}>{row.costCenter.name}</div>
                    </td>
                    <td>{row.costCenter.department}<div style={{ fontSize: 11, color: '#64748B' }}>{row.costCenter.profitCenterCode}</div></td>
                    <td>{formatINR(row.directExpenses)}</td>
                    <td>{formatINR(row.payrollCost)}</td>
                    <td style={{ color: row.shrinkageCost > 0 ? '#DC2626' : '#64748B' }}>{formatINR(row.shrinkageCost)}</td>
                    <td style={{ fontWeight: 700 }}>{formatINR(row.actualTotalCost)} ({row.utilizationPct}%)</td>
                    <td>
                      {editingBudgetId === row.costCenter.id ? (
                        <div style={{ display: 'flex', gap: 4 }}>
                          <input type="number" value={budgetInput} onChange={e => setBudgetInput(e.target.value)} style={{ width: 85, padding: 4, borderRadius: 6, border: '1px solid #CBD5E1' }} />
                          <button className="bb-btn-primary" style={{ padding: '3px 8px', fontSize: 11 }} onClick={() => handleSaveBudget(row.costCenter.id)}>Save</button>
                        </div>
                      ) : (
                        <button
                          className="bb-btn-outline"
                          style={{ padding: '3px 9px', fontSize: 12 }}
                          onClick={() => {
                            setEditingBudgetId(row.costCenter.id);
                            setBudgetInput(String(row.costCenter.budgetMonthly));
                          }}
                        >
                          {formatINR(row.costCenter.budgetMonthly)} ✎
                        </button>
                      )}
                    </td>
                    <td style={{ fontWeight: 700, color: row.varianceAmount >= 0 ? '#15803D' : '#DC2626' }}>
                      {row.varianceAmount >= 0 ? `+${formatINR(row.varianceAmount)} Under` : `${formatINR(Math.abs(row.varianceAmount))} Over`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* ================================================================
            TAB 4: CO-PA PROFITABILITY ANALYSIS (SHOP & CATEGORY)
            ================================================================ */}
        {subTab === 'copa' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <div>
              <strong style={{ fontSize: 14.5, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <TrendingUp size={15} color="#15803D" /> CO-PA Store Profit Center Contribution
              </strong>
              <div style={{ overflowX: 'auto' }}>
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>Profit Center</th>
                      <th>Shop</th>
                      <th>Bills</th>
                      <th>Revenue</th>
                      <th>COGS</th>
                      <th>Gross Profit (%)</th>
                      <th>Shop OpEx & Payroll</th>
                      <th>Net Contribution</th>
                    </tr>
                  </thead>
                  <tbody>
                    {copa.byShop.map(s => (
                      <tr key={s.shopId}>
                        <td><code>{s.profitCenterCode}</code></td>
                        <td style={{ fontWeight: 700 }}>{s.shopName}</td>
                        <td>{s.billsCount}</td>
                        <td style={{ fontWeight: 700 }}>{formatINR(s.revenue)}</td>
                        <td>{formatINR(s.cogs)}</td>
                        <td style={{ color: '#15803D', fontWeight: 600 }}>{formatINR(s.grossProfit)} ({s.grossMarginPct}%)</td>
                        <td style={{ color: '#B45309' }}>{formatINR(s.operatingCost)}</td>
                        <td style={{ fontWeight: 800, color: s.netContribution >= 0 ? '#15803D' : '#DC2626' }}>{formatINR(s.netContribution)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <strong style={{ fontSize: 14.5, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <Layers size={15} color="#0369A1" /> CO-PA Category Margin Breakdown
              </strong>
              <div style={{ overflowX: 'auto' }}>
                <table className="bb-table">
                  <thead>
                    <tr>
                      <th>Supermarket Category</th>
                      <th>Units Sold</th>
                      <th>Revenue</th>
                      <th>COGS</th>
                      <th>Gross Margin ₹</th>
                      <th>Margin %</th>
                    </tr>
                  </thead>
                  <tbody>
                    {copa.byCategory.map(c => (
                      <tr key={c.category}>
                        <td style={{ fontWeight: 700 }}>{c.category}</td>
                        <td>{c.unitsSold}</td>
                        <td style={{ fontWeight: 600 }}>{formatINR(c.revenue)}</td>
                        <td>{formatINR(c.cogs)}</td>
                        <td style={{ fontWeight: 700, color: '#15803D' }}>{formatINR(c.margin)}</td>
                        <td><strong>{c.marginPct}%</strong></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Manual FI Journal Voucher Modal */}
      {showVoucherModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 85 }} onClick={() => setShowVoucherModal(false)}>
          <form className="bb-card" style={{ width: 'min(500px, 94vw)', display: 'flex', flexDirection: 'column', gap: 10 }} onClick={e => e.stopPropagation()} onSubmit={handlePostManualVoucher}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Post Balanced FI Journal Voucher (Dr = Cr)</h3>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Posting Date</label>
                <input type="date" value={vDate} onChange={e => setVDate(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Amount (₹)</label>
                <input type="number" min="1" step="0.01" required value={vAmount} onChange={e => setVAmount(e.target.value)} placeholder="5000" style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Debit GL Account (Dr)</label>
                <select value={vDrCode} onChange={e => setVDrCode(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {CHART_OF_ACCOUNTS.map(a => <option key={a.code} value={a.code}>{a.code} — {a.name}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Credit GL Account (Cr)</label>
                <select value={vCrCode} onChange={e => setVCrCode(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {CHART_OF_ACCOUNTS.map(a => <option key={a.code} value={a.code}>{a.code} — {a.name}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>CO Cost Center</label>
                <select value={vCcCode} onChange={e => setVCcCode(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }}>
                  {(store.costCenters || []).map(c => <option key={c.id} value={c.code}>{c.code} — {c.name}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Reference Document</label>
                <input value={vRefDoc} onChange={e => setVRefDoc(e.target.value)} placeholder="e.g. RENT-DEC" style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>Narration</label>
                <input required value={vNarration} onChange={e => setVNarration(e.target.value)} placeholder="Monthly shop rent / electricity / capital deposit..." style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid #CBD5E1', marginTop: 4 }} />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              <button type="button" className="bb-btn-outline" onClick={() => setShowVoucherModal(false)}>Cancel</button>
              <button type="submit" className="bb-btn-primary">Post Journal Entry</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
