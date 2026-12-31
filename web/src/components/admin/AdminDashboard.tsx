import React from 'react';
import {
  TrendingUp,
  IndianRupee,
  Wallet,
  Package,
  AlertTriangle,
  PackageX,
  Users,
  MoreVertical,
  ArrowUpRight,
  MessageCircle,
  Store
} from 'lucide-react';
import {
  AdminStoreData,
  MAX_STANDARD_SHOPS,
  formatINR,
  buildDailyClosingWhatsAppMessage,
  getBillOriginalPaymentAttribution,
  isExpenseRecognized,
  localTodayStr
} from '../../lib/shopStore';
import { computeShopProfitabilityMatrix } from '../../lib/cr03ExpensesAndProfit';
import { DonutChart, ExpenseProfitAreaChart } from './AdminCharts';
import { InsightsChart } from './InsightsChart';

interface AdminDashboardProps {
  store: AdminStoreData;
  searchQuery: string;
  onNavigate: (tab: string, contextBillNo?: string) => void;
  onOpenAlertDrawer: (mode: 'low' | 'out' | 'udhaar') => void;
  isEnglish?: boolean;
}

export const AdminDashboard: React.FC<AdminDashboardProps> = ({
  store,
  searchQuery,
  onNavigate,
  onOpenAlertDrawer,
  isEnglish = true
}) => {
  const today = localTodayStr(0);
  const weekAgo = localTodayStr(-6);

  const activeBills = store.bills.filter(b => b.status !== 'Cancelled');
  const todayBills = activeBills.filter(b => b.date === today);
  const weekBills = activeBills.filter(b => b.date >= weekAgo);

  const todaySales = todayBills.reduce((s, b) => s + b.netAmount, 0);
  const weekSales = weekBills.reduce((s, b) => s + b.netAmount, 0);
  const todayExpenses = store.expenses.filter(e => e.date === today).reduce((s, e) => s + e.amount, 0);
  const todayProfit = todayBills.reduce((s, b) => s + (b.netAmount - b.costTotal), 0) - todayExpenses;

  const stockValue = store.products.reduce((s, p) => s + p.rate * p.currentStock, 0);
  const stockCost = store.products.reduce((s, p) => s + p.purchasePrice * p.currentStock, 0);

  const lowStockCount = store.products.filter(p => p.currentStock > 0 && p.currentStock <= p.lowStockThreshold).length;
  const outOfStockCount = store.products.filter(p => p.currentStock <= 0).length;

  const totalPendingUdhaar = activeBills.reduce((s, b) => s + b.pendingAmount, 0);
  const vendorDuesTotal = store.vendors.reduce((s, v) => s + v.balanceDue, 0);

  // Original payment attribution across active bills (REP-01 / REP-03)
  const paymentMix = activeBills.reduce(
    (acc, b) => {
      const attr = getBillOriginalPaymentAttribution(b);
      acc.cash += attr.cash;
      acc.upi += attr.upi;
      acc.card += attr.card;
      acc.credit += attr.creditOriginated;
      acc.unattributed += attr.unattributedPaid;
      return acc;
    },
    { cash: 0, upi: 0, card: 0, credit: 0, unattributed: 0 }
  );
  const cashTotal = paymentMix.cash;
  const upiTotal = paymentMix.upi;
  const cardTotal = paymentMix.card;
  const creditTotal = paymentMix.credit;
  const unattributedTotal = paymentMix.unattributed;

  // Top Selling Products (computed strictly from actual bills line items)
  const productRevenueMap = new Map<string, number>();
  activeBills.forEach(bill => {
    (bill.items || []).forEach(it => {
      const prev = productRevenueMap.get(it.productId) || 0;
      productRevenueMap.set(it.productId, prev + (Number(it.total) || 0));
    });
  });

  const topProducts = [...store.products]
    .filter(p => !searchQuery || p.name.toLowerCase().includes(searchQuery.toLowerCase()))
    .map(p => ({
      name: p.name,
      amount: Math.round(productRevenueMap.get(p.id) || 0)
    }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 10);
  const maxProductSale = Math.max(...topProducts.map(x => x.amount), 1);

  // 6-Month Expense vs Profit trend (strictly computed from recorded bills & expenses)
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const expenseProfitTrend = Array.from({ length: 6 }, (_, idx) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - (5 - idx));
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const profit = Math.round(
      activeBills
        .filter(b => (b.date || '').startsWith(ym))
        .reduce((s, b) => s + (b.netAmount - b.costTotal), 0)
    );
    const expense = Math.round(
      store.expenses
        .filter(e => (e.date || '').startsWith(ym))
        .reduce((s, e) => s + e.amount, 0)
    );
    return {
      month: monthNames[d.getMonth()],
      profit,
      expense
    };
  });

  const handleWhatsAppClosingReport = () => {
    const text = encodeURIComponent(buildDailyClosingWhatsAppMessage(store));
    const phone = (store.ownerWhatsapp || '').replace(/\D/g, '');
    const url = phone ? `https://wa.me/91${phone}?text=${text}` : `https://wa.me/?text=${text}`;
    window.open(url, '_blank');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* ====================================================================
          SECTION 1: OVER VIEW CARD (Screenshot 1 Layout + Skywalk 7 KPI Brief)
          ==================================================================== */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>{isEnglish ? 'Over View' : 'மேலோட்டம்'}</h2>
            <span className="bb-status-badge-green">
              {store.shops.length} / {MAX_STANDARD_SHOPS} Shops Active
            </span>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="bb-btn-outline" onClick={handleWhatsAppClosingReport}>
              <MessageCircle size={14} color="var(--bb-status-green)" />
              {isEnglish ? 'WhatsApp Daily Summary' : 'வாட்ஸ்அப் தினசரி சுருக்கம்'}
            </button>
            <button className="bb-btn-primary" onClick={() => onNavigate('shops')}>
              <Store size={14} />
              {isEnglish ? 'Manage Shops' : 'கடைகளை நிர்வகி'}
            </button>
          </div>
        </div>

        {/* Skywalk Executive 7-KPI Responsive Grid inside Screenshot 1 Tile Style */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(168px, 1fr))',
            gap: 12
          }}
        >
          {/* 1. Today Sales */}
          <div className="bb-kpi-tile clickable" onClick={() => onNavigate('orders')}>
            <div className="bb-kpi-icon-box bb-kpi-icon-green">
              <IndianRupee size={19} />
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{formatINR(todaySales)}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? `Today Sales (${todayBills.length} bills)` : `இன்றைய விற்பனை (${todayBills.length} பில்கள்)`}</div>
            </div>
          </div>

          {/* 2. Week Sales */}
          <div className="bb-kpi-tile clickable" onClick={() => onNavigate('reporting')}>
            <div className="bb-kpi-icon-box bb-kpi-icon-blue">
              <TrendingUp size={19} />
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{formatINR(weekSales)}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Week Sales (7 Days)' : 'வார விற்பனை (7 நாட்கள்)'}</div>
            </div>
          </div>

          {/* 3. Today Profit */}
          <div className="bb-kpi-tile">
            <div
              className={`bb-kpi-icon-box ${todayProfit >= 0 ? 'bb-kpi-icon-green' : 'bb-kpi-icon-red'}`}
            >
              <TrendingUp size={19} />
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{formatINR(todayProfit)}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                Today Profit ({todayProfit >= 0 ? (isEnglish ? 'Positive' : 'லாபம்') : (isEnglish ? 'Deficit' : 'நட்டம்')})
              </div>
            </div>
          </div>

          {/* 4. Today Expenses */}
          <div className="bb-kpi-tile clickable" onClick={() => onNavigate('purchase')}>
            <div className="bb-kpi-icon-box bb-kpi-icon-red">
              <Wallet size={19} />
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{formatINR(todayExpenses)}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Today Expenses' : 'இன்றைய செலவுகள்'}</div>
            </div>
          </div>

          {/* 5. Stock Value */}
          <div className="bb-kpi-tile clickable" onClick={() => onNavigate('inventory')}>
            <div className="bb-kpi-icon-box bb-kpi-icon-teal">
              <Package size={19} />
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{formatINR(stockValue, true)}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? `Cost: ${formatINR(stockCost, true)}` : `செலவு: ${formatINR(stockCost, true)}`}</div>
            </div>
          </div>

          {/* 6. Low Stock */}
          <div
            className={`bb-kpi-tile clickable ${lowStockCount > 0 ? 'bb-kpi-tile-warn' : ''}`}
            onClick={() => onOpenAlertDrawer('low')}
          >
            <div className="bb-kpi-icon-box bb-kpi-icon-amber">
              <AlertTriangle size={19} />
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{lowStockCount}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Low Stock' : 'குறைந்த இருப்பு'}</div>
            </div>
            <ArrowUpRight size={14} color="var(--bb-status-amber)" />
          </div>

          {/* 7. Out of Stock (Peach alert styling matching Screenshot 1 right tile) */}
          <div
            className={`bb-kpi-tile clickable ${outOfStockCount > 0 ? 'bb-kpi-tile-alert' : ''}`}
            onClick={() => onOpenAlertDrawer('out')}
          >
            <div className="bb-kpi-icon-box bb-kpi-icon-peach">
              <PackageX size={19} />
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--bb-text-primary)' }}>{outOfStockCount}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Out of Stock' : 'இருப்பு இல்லை'}</div>
            </div>
            <ArrowUpRight size={14} color="var(--bb-alert-text)" />
          </div>
        </div>
      </div>

      {/* ====================================================================
          SECTION 2 & 3: MIDDLE + BOTTOM GRID (Exact Screenshot 1 Proportions)
          ==================================================================== */}
      <div className="bb-dash-main-grid">
        {/* Left Column: Top 2 sub-cards + Bottom Expense vs Profit chart */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
          {/* Row: No of Customers/Udhaar + Inventory/Payment Donut */}
          <div className="bb-dash-sub-grid">
            {/* Card: No of Customers & Pending Udhaar */}
            <div className="bb-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 15, fontWeight: 600 }}>{isEnglish ? 'Customers & Udhaar' : 'வாடிக்கையாளர்கள் & உதார்'}</span>
                <button
                  onClick={() => onOpenAlertDrawer('udhaar')}
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}
                  title="View Pending Udhaar"
                >
                  <MoreVertical size={16} />
                </button>
              </div>

              <div style={{ margin: '14px 0' }}>
                <div className="bb-customers-icon-box">
                  <Users size={19} />
                </div>
                <div style={{ fontSize: 22, fontWeight: 800 }}>{store.customers.length} {isEnglish ? 'Active' : 'செயலில்'}</div>
                <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  {isEnglish ? 'Pending Udhaar:' : 'நிலுவை உதார்:'} <strong style={{ color: 'var(--bb-status-amber)' }}>{formatINR(totalPendingUdhaar)}</strong>
                </div>
              </div>

              <button
                className="bb-btn-outline"
                style={{ width: '100%', justifyContent: 'center', fontSize: 11.5 }}
                onClick={() => onNavigate('customers')}
              >
                {isEnglish ? 'Open Customers & Udhar' : 'வாடிக்கையாளர் & உதார் திற'}
              </button>
            </div>

            {/* Card: Payment & Sales Channel Mix Donut (Screenshot 1 "Inventory Values" visual) */}
            <div className="bb-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <span style={{ fontSize: 15, fontWeight: 600 }}>{isEnglish ? 'Sales by Payment Mix' : 'கட்டண முறை வாரியாக விற்பனை'}</span>
                <span style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'All Active Bills' : 'அனைத்து பில்கள்'}</span>
              </div>
              <DonutChart
                slices={[
                  {
                    label: isEnglish ? 'UPI / Digital' : 'UPI / டிஜிட்டல்',
                    value: Math.max(upiTotal, 0),
                    color: '#BACCD7',
                    amountText: formatINR(upiTotal)
                  },
                  {
                    label: isEnglish ? 'Cash' : 'பணம்',
                    value: Math.max(cashTotal, 0),
                    color: '#5B7B8B',
                    amountText: formatINR(cashTotal)
                  },
                  {
                    label: isEnglish ? 'Card' : 'கார்டு',
                    value: Math.max(cardTotal, 0),
                    color: '#0D9488',
                    amountText: formatINR(cardTotal)
                  },
                  {
                    label: isEnglish ? 'Credit (Udhaar)' : 'கடன் (உதார்)',
                    value: Math.max(creditTotal, 0),
                    color: '#D97706',
                    amountText: formatINR(creditTotal)
                  },
                  ...(unattributedTotal > 0
                    ? [{
                        label: isEnglish ? 'Unattributed Legacy' : 'பழைய பதிவு',
                        value: unattributedTotal,
                        color: '#94A3B8',
                        amountText: formatINR(unattributedTotal)
                      }]
                    : [])
                ]}
              />
            </div>
          </div>

          {/* Bottom Left Card: Expense vs Profit (Last 6 Months) */}
          <div className="bb-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Expense vs Profit' : 'செலவு மற்றும் லாபம்'}</span>
              <span style={{ fontSize: 12.5, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Last 6 months · Interactive Hover' : 'கடந்த 6 மாதங்கள் · ஊடாடும்'}</span>
            </div>
            <ExpenseProfitAreaChart data={expenseProfitTrend} />
          </div>
        </div>

        {/* Right Column: Top Selling Products / Store Performance (Screenshot 1 tall right card) */}
        <div className="bb-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <span style={{ fontSize: 15.5, fontWeight: 700 }}>{isEnglish ? 'Top 10 Selling Products' : 'மிகவும் விற்பனையான 10 பொருட்கள்'}</span>
              <button
                onClick={() => onNavigate('reporting')}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--bb-accent-link)',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                {isEnglish ? 'Full Report' : 'முழு அறிக்கை'}
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
              {topProducts.map((item, idx) => {
                const widthPct = Math.max(12, Math.round((item.amount / maxProductSale) * 100));
                return (
                  <div
                    key={idx}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '112px 1fr 56px',
                      alignItems: 'center',
                      gap: 10
                    }}
                  >
                    <span
                      style={{
                        fontSize: 12.5,
                        color: 'var(--bb-text-secondary)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis'
                      }}
                      title={item.name}
                    >
                      {item.name}
                    </span>
                    <div style={{ height: 10, background: 'var(--bb-surface-track)', borderRadius: 99, overflow: 'hidden' }}>
                      <div
                        className="bb-bar-grow"
                        style={{
                          width: `${widthPct}%`,
                          height: '100%',
                          background: '#5B7B8B',
                          borderRadius: 99
                        }}
                      />
                    </div>
                    <span style={{ fontSize: 12, fontWeight: 600, textAlign: 'right', color: 'var(--bb-text-primary)' }}>
                      {formatINR(item.amount, true)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Demo Shop & Vendor Dues Summary Footer */}
          <div
            style={{
              marginTop: 18,
              paddingTop: 12,
              borderTop: '1px dashed var(--bb-border-soft)',
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 12
            }}
          >
            <div>
              <div style={{ color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Primary Store Active' : 'முதன்மை கடை செயலில்'}</div>
              <div style={{ fontWeight: 700 }}>{store.shops[0]?.name}</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Vendor Payables' : 'சப்ளையர் நிலுவைகள்'}</div>
              <div style={{ fontWeight: 700, color: 'var(--bb-status-red)' }}>{formatINR(vendorDuesTotal)}</div>
            </div>
          </div>
        </div>
      </div>

      {/* ====================================================================
          SECTION 3.5: HOURLY & WEEKLY SHOP TRANSACTIONS INSIGHTS CHART
          ==================================================================== */}
      <InsightsChart bills={store.bills} shops={store.shops} />

      {/* ====================================================================
          SECTION 3.6: SHOP-WISE MARGIN - EXPENSES = PROFIT MATRIX (CR-03)
          ==================================================================== */}
      {(() => {
        const monthFrom = `${localTodayStr(0).slice(0, 7)}-01`;
        const monthTo = localTodayStr(0);
        const dashProfitMatrix = computeShopProfitabilityMatrix(store, monthFrom, monthTo);
        const totalMonthRecExp = (store.expenses || []).filter(e => isExpenseRecognized(e) && e.date >= monthFrom && e.date <= monthTo).reduce((s, e) => s + e.amount, 0);
        return (
          <div className="bb-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>
                  {isEnglish ? `Shop-Wise Margin − Expenses = Profit (${monthFrom.slice(0, 7)} MTD)` : `கடை வாரியான லாப-செலவு அட்டவணை (${monthFrom.slice(0, 7)})`}
                </h3>
                <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
                  {dashProfitMatrix.expenseRecognitionBasis} · {isEnglish ? 'Recognized Month Expenses:' : 'மாத செலவு:'} {formatINR(totalMonthRecExp)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="bb-btn-outline" style={{ fontSize: 12, padding: '5px 10px' }} onClick={() => onNavigate('expenses')}>
                  {isEnglish ? 'Manage Rent, EB & Expenses' : 'வாடகை / EB / செலவுகள்'}
                </button>
                <button className="bb-btn-outline" style={{ fontSize: 12, padding: '5px 10px' }} onClick={() => onNavigate('reporting')}>
                  {isEnglish ? 'Full Reporting' : 'முழு அறிக்கை'}
                </button>
              </div>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>{isEnglish ? 'Shop' : 'கடை'}</th>
                    <th>{isEnglish ? 'Net Sales' : 'நிகர விற்பனை'}</th>
                    <th>{isEnglish ? 'COGS' : 'அடக்க விலை'}</th>
                    <th>{isEnglish ? 'Gross Margin' : 'மொத்த லாபம்'}</th>
                    <th>{isEnglish ? 'Rent' : 'வாடகை'}</th>
                    <th>{isEnglish ? 'EB' : 'மின்சாரம்'}</th>
                    <th>{isEnglish ? 'Salary & Adv.' : 'சம்பளம்'}</th>
                    <th>{isEnglish ? 'Other Exp.' : 'மற்றவை'}</th>
                    <th>{isEnglish ? 'Total Exp.' : 'மொத்த செலவு'}</th>
                    <th>{isEnglish ? 'Net Profit' : 'நிகர லாபம்'}</th>
                  </tr>
                </thead>
                <tbody>
                  {dashProfitMatrix.rows.map(r => (
                    <tr key={r.shopId}>
                      <td style={{ fontWeight: 700 }}>{r.shopCode} — {r.shopName}</td>
                      <td>{formatINR(r.netSales)}</td>
                      <td style={{ color: 'var(--bb-text-muted)' }}>{formatINR(r.cogs)}</td>
                      <td style={{ fontWeight: 700, color: 'var(--bb-accent-link)' }}>
                        {formatINR(r.grossMargin)} ({r.grossMarginPercent.toFixed(1)}%)
                      </td>
                      <td>{formatINR(r.rentExpense)}</td>
                      <td>{formatINR(r.electricityExpense)}</td>
                      <td>{formatINR(r.salaryAndAdvancesExpense)}</td>
                      <td>{formatINR(r.otherExpenses)}</td>
                      <td style={{ color: 'var(--bb-status-red)', fontWeight: 600 }}>{formatINR(r.totalRecognizedExpenses)}</td>
                      <td style={{ fontWeight: 800, color: r.netOperatingProfit >= 0 ? 'var(--bb-status-green)' : 'var(--bb-status-red)' }}>
                        {formatINR(r.netOperatingProfit)} ({r.operatingMarginPercent.toFixed(1)}%)
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr style={{ fontWeight: 800, background: 'var(--bb-surface-soft)' }}>
                    <td>{dashProfitMatrix.totals.shopName}</td>
                    <td>{formatINR(dashProfitMatrix.totals.netSales)}</td>
                    <td>{formatINR(dashProfitMatrix.totals.cogs)}</td>
                    <td style={{ color: 'var(--bb-accent-link)' }}>{formatINR(dashProfitMatrix.totals.grossMargin)}</td>
                    <td>{formatINR(dashProfitMatrix.totals.rentExpense)}</td>
                    <td>{formatINR(dashProfitMatrix.totals.electricityExpense)}</td>
                    <td>{formatINR(dashProfitMatrix.totals.salaryAndAdvancesExpense)}</td>
                    <td>{formatINR(dashProfitMatrix.totals.otherExpenses)}</td>
                    <td style={{ color: 'var(--bb-status-red)' }}>{formatINR(dashProfitMatrix.totals.totalRecognizedExpenses)}</td>
                    <td style={{ color: dashProfitMatrix.totals.netOperatingProfit >= 0 ? 'var(--bb-status-green)' : 'var(--bb-status-red)' }}>
                      {formatINR(dashProfitMatrix.totals.netOperatingProfit)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        );
      })()}

      {/* ====================================================================
          SECTION 4: SKYWALK RECENT BILLS & FINANCIAL MONITORING STRIP
          ==================================================================== */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
          gap: 18
        }}
      >
        {/* Recent Bills */}
        <div className="bb-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <span style={{ fontSize: 15, fontWeight: 700 }}>{isEnglish ? 'Recent Transactions' : 'சமீபத்திய பரிவர்த்தனைகள்'}</span>
            <button
              onClick={() => onNavigate('orders')}
              style={{ border: 'none', background: 'transparent', color: 'var(--bb-accent-link)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
            >
              {isEnglish ? 'View All' : 'அனைத்தும் காண்'}
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {store.bills.slice(0, 4).map(bill => (
              <div
                key={bill.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--bb-surface-soft)',
                  border: '1px solid var(--bb-border-soft)',
                  cursor: 'pointer'
                }}
                onClick={() => onNavigate('orders', bill.billNo)}
              >
                <div>
                  <div style={{ fontSize: 13, fontWeight: 700 }}>{bill.billNo} · {bill.customerName}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--bb-text-muted)' }}>{bill.date} · {bill.paymentMode} ({bill.saleType})</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(bill.netAmount)}</div>
                  {bill.pendingAmount > 0 && (
                    <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--bb-status-amber)' }}>{isEnglish ? 'Due:' : 'நிலுவை:'} {formatINR(bill.pendingAmount)}</div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Pending Customer Udhaar & Vendor Payables */}
        <div className="bb-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <span style={{ fontSize: 15, fontWeight: 700 }}>{isEnglish ? 'Credit (Udhaar) & Vendor Monitoring' : 'கடன் (உதார்) & சப்ளையர் கண்காணிப்பு'}</span>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--bb-status-amber)' }}>
              {isEnglish ? 'Receivable:' : 'வசூலிக்க:'} {formatINR(totalPendingUdhaar)}
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {activeBills
              .filter(b => b.pendingAmount > 0)
              .map(b => (
                <div
                  key={b.id}
                  className="bb-udhaar-row"
                >
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>{b.billNo} — {b.customerName}</div>
                    <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>
                      {isEnglish ? 'Bill:' : 'பில்:'} {formatINR(b.netAmount)} | {isEnglish ? 'Paid:' : 'செலுத்தியது:'} {formatINR(b.paidAmount)}
                    </div>
                  </div>
                  <button
                    className="bb-btn-primary"
                    style={{ padding: '5px 10px', fontSize: 11.5 }}
                    onClick={() => onNavigate('orders', b.billNo)}
                  >
                    {isEnglish ? 'Pending' : 'நிலுவை'} {formatINR(b.pendingAmount)}
                  </button>
                </div>
              ))}
            {store.vendors
              .filter(v => v.balanceDue > 0)
              .map(v => (
                <div
                  key={v.id}
                  className="bb-vendor-row"
                >
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>{isEnglish ? 'Vendor:' : 'சப்ளையர்:'} {v.name}</div>
                    <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{v.category} · {isEnglish ? 'Ph:' : 'தொ:'} {v.phone}</div>
                  </div>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--bb-status-red)' }}>
                    {isEnglish ? 'Payable' : 'செலுத்த வேண்டியது'} {formatINR(v.balanceDue)}
                  </span>
                </div>
              ))}
          </div>
        </div>
      </div>
    </div>
  );
};
