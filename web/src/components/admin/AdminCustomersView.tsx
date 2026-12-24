import React, { useState, useMemo } from 'react';
import {
  Users,
  IndianRupee,
  AlertTriangle,
  Plus,
  MessageCircle,
  CheckCircle2,
  FileText,
  Download,
  Phone,
  Search,
  X,
  CreditCard,
  ShieldAlert,
  Edit3
} from 'lucide-react';
import {
  AdminStoreData,
  AdminCustomer,
  AdminBill,
  formatINR,
  exportRowsToCSV,
  collectCustomerUdharPayment,
  localTodayStr,
  saveAdminStore,
  validateExactSettlementAmount
} from '../../lib/shopStore';
import { AdminNotifyFn, AdminConfirmFn } from './AdminNotifications';
import { AdminDeltaAction, ApiError, commitPosBillToApi, getApiToken } from '../../lib/apiClient';
import { enqueueBillForSync, setPersistedStoreRevision, STORE_SYNCED_EVENT } from '../../lib/offlineSync';
import { computeInvoiceNetRoundOff } from '../../lib/posBillingHelpers';

interface AdminCustomersViewProps {
  store: AdminStoreData;
  searchQuery: string;
  initialBillLookup?: string;
  onUpdateStore: (next: AdminStoreData) => void;
  onDeltaUpdate?: (next: AdminStoreData, action: AdminDeltaAction, data: Record<string, unknown>) => void;
  onNotify?: AdminNotifyFn;
  onConfirm?: AdminConfirmFn;
  isEnglish?: boolean;
}

/* Skywalk Severity Color Coding (>= 2000 Red, >= 500 Amber, < 500 Dark Orange) */
function getCreditSeverity(balance: number, isEnglish = true): { label: string; badgeClass: string } {
  if (balance >= 2000) {
    return { label: `${isEnglish ? 'Udhar:' : 'உதார்:'} ${formatINR(balance)}`, badgeClass: 'bb-badge-red' };
  }
  if (balance >= 500) {
    return { label: `${isEnglish ? 'Pending:' : 'நிலுவை:'} ${formatINR(balance)}`, badgeClass: 'bb-badge-amber' };
  }
  if (balance > 0) {
    return { label: `${isEnglish ? 'Pending:' : 'நிலுவை:'} ${formatINR(balance)}`, badgeClass: 'bb-badge-orange' };
  }
  return { label: isEnglish ? 'Settled' : 'தீர்வு', badgeClass: 'bb-badge-green' };
}

export const AdminCustomersView: React.FC<AdminCustomersViewProps> = ({
  store,
  searchQuery,
  initialBillLookup,
  onUpdateStore,
  onDeltaUpdate,
  onNotify,
  onConfirm,
  isEnglish = true
}) => {
  const [subTab, setSubTab] = useState<'directory' | 'bill_lookup' | 'payments'>(
    initialBillLookup ? 'bill_lookup' : 'directory'
  );
  const [filterChip, setFilterChip] = useState<'all' | 'udhar' | 'wholesale' | 'over_limit'>('all');
  const [sortMode, setSortMode] = useState<'highest_udhar' | 'name'>('highest_udhar');

  // Collect Payment modal (Skywalk _showCollectDialog)
  const [collectCust, setCollectCust] = useState<AdminCustomer | null>(null);
  const [collectAmount, setCollectAmount] = useState('');
  const [collectMethod, setCollectMethod] = useState<'CASH' | 'UPI' | 'CARD'>('CASH');
  const [collectBillNo, setCollectBillNo] = useState('');
  const [collectError, setCollectError] = useState('');

  // Customer Khata / Ledger Modal
  const [khataCust, setKhataCust] = useState<AdminCustomer | null>(null);

  // Add / Edit Customer Modal (Phone-first deduplication guard)
  const [addCustOpen, setAddCustOpen] = useState(false);
  const [editingCustCode, setEditingCustCode] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newTamilName, setNewTamilName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newType, setNewType] = useState<'Retail' | 'Wholesale'>('Retail');
  const [newLimit, setNewLimit] = useState('5000');
  const [newPoints, setNewPoints] = useState('0');
  const [addCustErr, setAddCustErr] = useState('');

  // Quick New Udhar Credit Bill Modal (Skywalk Walk-in Guard & Partial split)
  const [newUdharOpen, setNewUdharOpen] = useState(false);
  const [udharCustCode, setUdharCustCode] = useState(store.customers[0]?.code || '');
  const [udharBillTotal, setUdharBillTotal] = useState('1500');
  const [udharPaidNow, setUdharPaidNow] = useState('0');
  const [udharPayMethod, setUdharPayMethod] = useState<'CASH' | 'UPI' | 'CARD'>('CASH');

  // Bill-Number Pending Balance Lookup
  const [billLookupInput, setBillLookupInput] = useState(initialBillLookup || '');

  const paymentsLog = store.customerPayments || [];
  const totalCustomerDues = store.customers.reduce((s, c) => s + (c.balance || 0), 0);
  const customersWithDues = store.customers.filter(c => c.balance > 0);
  const recoveryPaymentsLog = paymentsLog.filter(p => p.receiptPhase !== 'UPFRONT');
  const totalRecovered = Number(recoveryPaymentsLog.reduce((s, p) => s + p.amount, 0).toFixed(2));

  const filteredCustomers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return [...store.customers]
      .filter(c => {
        if (filterChip === 'udhar' && c.balance <= 0) return false;
        if (filterChip === 'wholesale' && c.customerType !== 'Wholesale') return false;
        if (filterChip === 'over_limit' && (!c.creditLimit || c.balance <= c.creditLimit)) return false;
        if (
          q &&
          !c.name.toLowerCase().includes(q) &&
          !c.phone1.includes(q) &&
          !c.code.toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortMode === 'highest_udhar') return b.balance - a.balance;
        return a.name.localeCompare(b.name);
      });
  }, [store.customers, filterChip, sortMode, searchQuery]);

  const matchedBill = useMemo(() => {
    const q = billLookupInput.trim().toLowerCase();
    if (!q) return null;
    return store.bills.find(b => b.billNo.toLowerCase() === q) || null;
  }, [billLookupInput, store.bills]);

  const openCollectDialog = (c: AdminCustomer, preselectBillNo = '') => {
    setCollectCust(c);
    setCollectAmount(String(c.balance));
    setCollectMethod('CASH');
    setCollectBillNo(preselectBillNo);
    setCollectError('');
  };

  const handleConfirmCollect = (e: React.FormEvent) => {
    e.preventDefault();
    if (!collectCust) return;
    const amt = Number(collectAmount);
    const check = validateExactSettlementAmount(amt, collectCust.balance);
    if (!check.ok) {
      setCollectError(check.error);
      return;
    }

    const targetBillShop = collectBillNo
      ? store.bills.find(b => b.billNo === collectBillNo)?.shopId
      : undefined;
    const updated = collectCustomerUdharPayment(store, {
      customerCode: collectCust.code,
      amount: amt,
      method: collectMethod,
      specificBillNo: collectBillNo || undefined,
      shopId: targetBillShop
    });
    if (onDeltaUpdate) {
      const updatedCust = updated.customers.find(c => c.code === collectCust.code);
      const changedBills = updated.bills
        .filter(nb => {
          const ob = store.bills.find(b => b.id === nb.id);
          return ob && (ob.paidAmount !== nb.paidAmount || ob.pendingAmount !== nb.pendingAmount);
        })
        .map(b => ({ id: b.id, paidAmount: b.paidAmount, pendingAmount: b.pendingAmount, status: b.status }));
      const latestPayment = updated.customerPayments?.[0];
      onDeltaUpdate(updated, 'collect_udhar', {
        customerCode: collectCust.code,
        shopId: latestPayment?.shopId || targetBillShop,
        balance: updatedCust?.balance ?? 0,
        billUpdates: changedBills,
        payment: latestPayment
      });
    } else {
      onUpdateStore(updated);
    }
    setCollectCust(null);
  };

  const openNewCustomerModal = () => {
    setEditingCustCode(null);
    setNewName('');
    setNewTamilName('');
    setNewPhone('');
    setNewType('Retail');
    setNewLimit('5000');
    setNewPoints('0');
    setAddCustErr('');
    setAddCustOpen(true);
  };

  const openEditCustomerModal = (c: AdminCustomer) => {
    setEditingCustCode(c.code);
    setNewName(c.name);
    setNewTamilName(c.tamilName || '');
    setNewPhone(c.phone1);
    setNewType(c.customerType || 'Retail');
    setNewLimit(String(c.creditLimit || 5000));
    setNewPoints(String(c.points || 0));
    setAddCustErr('');
    setAddCustOpen(true);
  };

  const handleAddCustomer = (e: React.FormEvent) => {
    e.preventDefault();
    setAddCustErr('');
    const cleanPhone = newPhone.replace(/\D/g, '');
    if (!newName.trim() || cleanPhone.length < 10) {
      setAddCustErr('Customer Name and valid 10-digit Phone Number are required (Phone-First Udhar rule).');
      return;
    }
    if (store.customers.some(c => c.code !== editingCustCode && c.phone1.replace(/\D/g, '') === cleanPhone)) {
      setAddCustErr('Another customer with this phone number already exists!');
      return;
    }
    if (editingCustCode) {
      const existingCust = store.customers.find(c => c.code === editingCustCode);
      const updatedCustomer: AdminCustomer = {
        ...(existingCust || { code: editingCustCode, balance: 0, totalOrders: 0, totalSpent: 0 }),
        name: newName.trim(),
        tamilName: newTamilName.trim() || undefined,
        phone1: cleanPhone,
        customerType: newType,
        creditLimit: Number(newLimit) || 5000,
        points: Math.max(0, Number(newPoints) || 0)
      };
      const nextStore = {
        ...store,
        customers: store.customers.map(c => (c.code === editingCustCode ? updatedCustomer : c))
      };
      if (onDeltaUpdate) {
        void onDeltaUpdate(nextStore, 'upsert_customer', { customer: updatedCustomer });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify?.({ type: 'success', title: 'Customer Updated', message: `${newName.trim()} (${editingCustCode}) saved.` });
    } else {
      const nextCode = `C${store.customers.length + 13}`;
      const created: AdminCustomer = {
        code: nextCode,
        name: newName.trim(),
        tamilName: newTamilName.trim() || undefined,
        phone1: cleanPhone,
        balance: 0,
        points: Math.max(0, Number(newPoints) || 0),
        previousPurchase: localTodayStr(0),
        customerType: newType,
        creditLimit: Number(newLimit) || 5000,
        totalOrders: 0,
        totalSpent: 0
      };
      const nextStore = { ...store, customers: [created, ...store.customers] };
      if (onDeltaUpdate) {
        void onDeltaUpdate(nextStore, 'upsert_customer', { customer: created });
      } else {
        onUpdateStore(nextStore);
      }
      onNotify?.({ type: 'success', title: 'Customer Added', message: `${created.name} (${created.code}) registered.` });
    }
    setNewName('');
    setNewTamilName('');
    setNewPhone('');
    setEditingCustCode(null);
    setAddCustOpen(false);
  };

  const handleCreateCreditBill = (e: React.FormEvent) => {
    e.preventDefault();
    const cust = store.customers.find(c => c.code === udharCustCode);
    const rawTotal = Number(Math.max(0, Number(udharBillTotal) || 0).toFixed(2));
    const settled = computeInvoiceNetRoundOff(rawTotal);
    const total = settled.netAmount;
    const paid = Number(Math.max(0, Number(udharPaidNow) || 0).toFixed(2));
    if (paid > 0) {
      const paidCheck = validateExactSettlementAmount(paid, total);
      if (!paidCheck.ok) {
        onNotify?.({ type: 'warning', title: 'Invalid Paid Amount', message: paidCheck.error });
        return;
      }
    }
    const due = Number(Math.max(0, total - paid).toFixed(2));

    if (!cust || !cust.phone1.trim()) {
      onNotify?.({
        type: 'error',
        title: 'Walk-in Guard Active',
        message: 'Customer name and phone number are strictly required for Udhar sales!'
      });
      return;
    }
    if (total <= 0 || due <= 0) {
      onNotify?.({
        type: 'warning',
        title: 'Invalid Udhar Amount',
        message: 'Pending Udhar balance must be greater than ₹0.'
      });
      return;
    }

    const commitUdharBill = async () => {
      const nextSeq = 119 + store.bills.length;
      const now = new Date();
      const newBill: AdminBill = {
        id: `b-${Date.now()}`,
        billNo: `SH1-0${nextSeq}`,
        shopId: store.shops[0]?.id || 'shop-1',
        shopName: store.shops[0]?.name || 'Barakah Main Store',
        date: localTodayStr(0),
        time: now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
        customerCode: cust.code,
        customerName: cust.name,
        customerPhone: cust.phone1,
        cashier: 'ADMIN',
        itemsCount: 3,
        totalQty: 5,
        categorySummary: cust.customerType === 'Wholesale' ? 'Wholesale Supply' : 'Groceries',
        grossAmount: rawTotal,
        discountAmount: 0,
        roundOff: settled.roundOff,
        isGstBill: false,
        costTotal: Math.round(total * 0.78),
        netAmount: total,
        paidAmount: paid,
        pendingAmount: due,
        paymentMode: paid > 0 ? 'SPLIT' : 'CREDIT',
        ...(paid > 0
          ? {
            paymentBreakdown: {
              cashAmount: udharPayMethod === 'CASH' ? paid : 0,
              upiAmount: udharPayMethod === 'UPI' ? paid : 0,
              cardAmount: udharPayMethod === 'CARD' ? paid : 0,
              creditAmount: due
            }
          }
          : {}),
        status: 'Credit Pending',
        saleType: cust.customerType || 'Retail'
      };

      const nextCustomers = store.customers.map(c =>
        c.code === cust.code
          ? {
            ...c,
            balance: c.balance + due,
            totalOrders: (c.totalOrders || 0) + 1,
            totalSpent: (c.totalSpent || 0) + total,
            previousPurchase: newBill.date
          }
          : c
      );

      const nextPayments =
        paid > 0
          ? [
            {
              id: `cpay-${Date.now()}`,
              date: newBill.date,
              time: newBill.time,
              customerCode: cust.code,
              customerName: cust.name,
              customerPhone: cust.phone1,
              billNo: newBill.billNo,
              shopId: newBill.shopId,
              amount: paid,
              method: udharPayMethod,
              balanceAfter: cust.balance + due,
              note: 'Upfront partial payment on Udhar bill',
              receiptPhase: 'UPFRONT' as const
            },
            ...paymentsLog
          ]
          : paymentsLog;

      const nextStore = {
        ...store,
        customers: nextCustomers,
        bills: [newBill, ...store.bills],
        customerPayments: nextPayments
      };
      if (getApiToken()) {
        saveAdminStore(nextStore);
        window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: nextStore }));
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          void commitPosBillToApi(newBill)
            .then(res => setPersistedStoreRevision(res?.storeRevision))
            .catch(async (err) => {
              const status = err instanceof ApiError ? err.status : 0;
              if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422) {
                saveAdminStore(store);
                window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: store }));
                onNotify?.({
                  type: 'error',
                  title: `Udhar Bill Rejected (${newBill.billNo})`,
                  message: err instanceof Error ? err.message : 'Server rejected bill payload.'
                });
                return;
              }
              const queued = await enqueueBillForSync(newBill);
              if (!queued) {
                onNotify?.({
                  type: 'error',
                  title: `Queue Blocked (${newBill.billNo})`,
                  message: 'Safe cross-tab Web Locks unavailable; bill was not queued offline.'
                });
              }
            });
        } else {
          const queued = await enqueueBillForSync(newBill);
          if (!queued) {
            onNotify?.({
              type: 'error',
              title: `Queue Blocked (${newBill.billNo})`,
              message: 'Safe cross-tab Web Locks unavailable; bill was not queued offline.'
            });
            return;
          }
        }
      } else {
        onNotify?.({
          type: 'error',
          title: 'Authorization Required',
          message: 'Please sign in to record a credit bill.'
        });
        return;
      }
      setNewUdharOpen(false);
      onNotify?.({
        type: 'success',
        title: `${paid > 0 ? 'Partial' : 'Udhar'} Bill ${newBill.billNo} Recorded`,
        message: `Added to ${cust.name}'s Khata ledger.`,
        meta: `Pending Balance: ${formatINR(due)} · New Account Due: ${formatINR(cust.balance + due)}`
      });
    };

    if (cust.creditLimit && cust.balance + due > cust.creditLimit && onConfirm) {
      onConfirm({
        title: 'Credit Limit Warning',
        message: `${cust.name}'s new balance (${formatINR(cust.balance + due)}) exceeds their credit limit (${formatINR(cust.creditLimit)}). Proceed anyway?`,
        confirmLabel: 'Proceed Anyway',
        onConfirm: commitUdharBill
      });
      return;
    }

    commitUdharBill();
  };

  const handleSendWhatsAppReminder = (c: AdminCustomer) => {
    const custBills = store.bills.filter(
      b =>
        b.pendingAmount > 0 &&
        b.status !== 'Cancelled' &&
        (b.customerCode === c.code || b.customerName.toLowerCase() === c.name.toLowerCase())
    );
    const billsText =
      custBills.length > 0
        ? custBills.map(b => `• ${b.billNo} (${b.date}): Pending ${formatINR(b.pendingAmount)}`).join('\n')
        : `Account Balance: ${formatINR(c.balance)}`;

    const msg = encodeURIComponent(
      `*Barakah Bepaar — Payment Reminder*\nDear ${c.name},\nYour current pending Udhar balance is *${formatINR(c.balance)}*.\n\n*Pending Bills:*\n${billsText}\n\nKindly settle at your convenience. Thank you!`
    );
    const ph = c.phone1.replace(/\D/g, '');
    window.open(ph ? `https://wa.me/91${ph}?text=${msg}` : `https://wa.me/?text=${msg}`, '_blank');
  };

  const handleExportCustomersCSV = () => {
    exportRowsToCSV(
      `Barakah_Customers_Udhar_${localTodayStr(0)}.csv`,
      ['Code', 'Customer Name', 'Phone', 'Type', 'Credit Limit', 'Pending Udhar (₹)', 'Last Purchase'],
      store.customers.map(c => [
        c.code,
        c.name,
        c.phone1,
        c.customerType || 'Retail',
        c.creditLimit || 5000,
        c.balance,
        c.previousPurchase || ''
      ])
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* ====================================================================
          TOP KPI STRIP
          ==================================================================== */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{isEnglish ? 'Customers & Udhar Khata Ledger' : 'வாடிக்கையாளர்கள் & உதார் கணக்கு'}</h2>
            <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginTop: 2 }}>
              {isEnglish ? 'Phone-first customer tracking · Credit limits · Bill-wise Udhar settlement & Cash/UPI recovery log' : 'தொலைபேசி வாரியான வாடிக்கையாளர் கணக்கு · கடன் வரம்பு · பில் வாரியான உதார் வசூல்'}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="bb-btn-outline" onClick={handleExportCustomersCSV}>
              <Download size={14} /> {isEnglish ? 'Export Ledger CSV' : 'CSV ஏற்றுமதி'}
            </button>
            <button className="bb-btn-outline" onClick={() => setNewUdharOpen(true)}>
              <FileText size={14} /> {isEnglish ? '+ New Udhar Bill' : '+ புதிய உதார் பில்'}
            </button>
            <button className="bb-btn-primary" onClick={openNewCustomerModal}>
              <Plus size={14} /> {isEnglish ? 'Add Customer' : 'வாடிக்கையாளர் சேர்'}
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: 12 }}>
          <div className="bb-kpi-tile">
            <div className="bb-kpi-icon-box bb-kpi-icon-blue">
              <Users size={19} />
            </div>
            <div>
              <div style={{ fontSize: 19, fontWeight: 800 }}>{store.customers.length}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Registered Customers' : 'பதிவு செய்யப்பட்ட வாடிக்கையாளர்கள்'}</div>
            </div>
          </div>

          <div className="bb-kpi-tile clickable" onClick={() => setFilterChip('udhar')}>
            <div className="bb-kpi-icon-box bb-kpi-icon-amber">
              <AlertTriangle size={19} />
            </div>
            <div>
              <div style={{ fontSize: 19, fontWeight: 800 }}>{customersWithDues.length}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Customers with Udhar' : 'உதார் உள்ள வாடிக்கையாளர்கள்'}</div>
            </div>
          </div>

          <div className="bb-kpi-tile">
            <div className="bb-kpi-icon-box bb-kpi-icon-red">
              <IndianRupee size={19} />
            </div>
            <div>
              <div style={{ fontSize: 19, fontWeight: 800, color: 'var(--bb-status-red)' }}>{formatINR(totalCustomerDues)}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Total Receivable Udhar' : 'மொத்த வரவேண்டிய உதார்'}</div>
            </div>
          </div>

          <div className="bb-kpi-tile clickable" onClick={() => setSubTab('payments')}>
            <div className="bb-kpi-icon-box bb-kpi-icon-green">
              <CheckCircle2 size={19} />
            </div>
            <div>
              <div style={{ fontSize: 19, fontWeight: 800, color: 'var(--bb-status-green)' }}>{formatINR(totalRecovered)}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? `Recovered (${paymentsLog.length} entries)` : `வசூலிக்கப்பட்டது (${paymentsLog.length} பதிவுகள்)`}</div>
            </div>
          </div>
        </div>
      </div>

      {/* ====================================================================
          SUB-NAVIGATION TABS
          ==================================================================== */}
      <div className="bb-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 16 }}>
          <div style={{ display: 'flex', gap: 22 }}>
            {[
              { id: 'directory', label: isEnglish ? `Customer Udhar Directory (${store.customers.length})` : `வாடிக்கையாளர் பட்டியல் (${store.customers.length})` },
              { id: 'bill_lookup', label: isEnglish ? 'Bill-Number Udhar Lookup' : 'பில் எண் உதார் தேடல்' },
              { id: 'payments', label: isEnglish ? `Payment Collection History (${paymentsLog.length})` : `கட்டண வசூல் வரலாறு (${paymentsLog.length})` }
            ].map(t => (
              <button
                key={t.id}
                className={`bb-tab-btn ${subTab === t.id ? 'active' : ''}`}
                onClick={() => setSubTab(t.id as typeof subTab)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {subTab === 'directory' && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {[
                { key: 'all', label: isEnglish ? 'All' : 'அனைத்தும்' },
                { key: 'udhar', label: isEnglish ? 'Credit / Udhar' : 'கடன் / உதார்' },
                { key: 'wholesale', label: isEnglish ? 'Wholesale' : 'மொத்தம்' },
                { key: 'over_limit', label: isEnglish ? 'Over Limit' : 'வரம்பு மீறியது' }
              ].map(f => (
                <button
                  key={f.key}
                  onClick={() => setFilterChip(f.key as typeof filterChip)}
                  className={`bb-filter-chip ${filterChip === f.key ? 'active' : ''}`}
                >
                  {f.label}
                </button>
              ))}

              <select
                value={sortMode}
                onChange={e => setSortMode(e.target.value as typeof sortMode)}
                style={{ padding: '5px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', fontSize: 12 }}
              >
                <option value="highest_udhar">{isEnglish ? 'Sort: Highest Udhar First' : 'வரிசை: அதிக உதார் முதல்'}</option>
                <option value="name">{isEnglish ? 'Sort: Name (A–Z)' : 'வரிசை: பெயர் (A–Z)'}</option>
              </select>
            </div>
          )}
        </div>

        {/* TAB 1: CUSTOMER UDHAAR DIRECTORY */}
        {subTab === 'directory' && (
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Customer & Phone' : 'வாடிக்கையாளர் & தொலைபேசி'}</th>
                <th>{isEnglish ? 'Account Type' : 'கணக்கு வகை'}</th>
                <th>{isEnglish ? 'Credit Limit' : 'கடன் வரம்பு'}</th>
                <th>{isEnglish ? 'Udhar Balance' : 'உதார் நிலுவை'}</th>
                <th>{isEnglish ? 'Actions' : 'நடவடிக்கை'}</th>
              </tr>
            </thead>
            <tbody>
              {filteredCustomers.map(c => {
                const sev = getCreditSeverity(c.balance, isEnglish);
                const overLimit = Boolean(c.creditLimit && c.balance > c.creditLimit);
                return (
                  <tr key={c.code}>
                    <td>
                      <div style={{ fontWeight: 700, fontSize: 13.5 }}>
                        {c.name}{' '}
                        <span style={{ fontSize: 11, color: 'var(--bb-text-muted)', fontWeight: 500 }}>({c.code})</span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--bb-text-muted)', display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
                        <Phone size={11} /> {c.phone1} {c.tamilName ? `· ${c.tamilName}` : ''} · {c.points || 0} {isEnglish ? 'pts' : 'புள்ளிகள்'}
                      </div>
                    </td>
                    <td>
                      <span className={`bb-badge ${c.customerType === 'Wholesale' ? 'bb-badge-purple' : 'bb-badge-neutral'}`}>
                        {c.customerType === 'Wholesale' ? (isEnglish ? 'Wholesale' : 'மொத்தம்') : (isEnglish ? 'Retail' : 'சில்லறை')}
                      </span>
                    </td>
                    <td>
                      <div>{formatINR(c.creditLimit || 5000)}</div>
                      {overLimit && (
                        <div style={{ fontSize: 11, color: 'var(--bb-status-red)', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 3 }}>
                          <ShieldAlert size={11} /> {isEnglish ? 'Over Limit' : 'வரம்பு மீறியது'}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className={`bb-badge ${sev.badgeClass}`}>
                        {sev.label}
                      </span>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {c.balance > 0 && (
                          <button
                            className="bb-btn-primary"
                            style={{ padding: '5px 10px', fontSize: 11.5 }}
                            onClick={() => openCollectDialog(c)}
                          >
                            <CreditCard size={12} /> {isEnglish ? 'Collect Payment' : 'கட்டணம் வசூல்'}
                          </button>
                        )}
                        <button
                          className="bb-btn-outline"
                          style={{ padding: '5px 10px', fontSize: 11.5 }}
                          onClick={() => setKhataCust(c)}
                        >
                          <FileText size={12} /> {isEnglish ? 'Khata' : 'கட்டா'}
                        </button>
                        <button
                          className="bb-btn-outline"
                          style={{ padding: '5px 9px', fontSize: 11.5 }}
                          onClick={() => openEditCustomerModal(c)}
                          title={isEnglish ? 'Edit Customer Details & Credit Limit' : 'வாடிக்கையாளர் விவரம் திருத்து'}
                        >
                          <Edit3 size={12} /> {isEnglish ? 'Edit' : 'திருத்து'}
                        </button>
                        {c.balance > 0 && (
                          <button
                            className="bb-btn-outline bb-btn-success-outline"
                            style={{ padding: '5px 9px', fontSize: 11.5 }}
                            onClick={() => handleSendWhatsAppReminder(c)}
                            title="Send WhatsApp Udhar Reminder"
                          >
                            <MessageCircle size={13} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {/* TAB 2: BILL-NUMBER PENDING UDHAR LOOKUP */}
        {subTab === 'bill_lookup' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, border: '1.5px solid var(--bb-accent-link)', background: 'var(--bb-surface-soft)', borderRadius: 10, padding: '7px 12px', width: 290 }}>
                <Search size={16} color="var(--bb-accent-link)" />
                <input
                  className="bb-date-pill-input"
                  value={billLookupInput}
                  onChange={e => setBillLookupInput(e.target.value)}
                  placeholder={isEnglish ? 'Enter Bill No (e.g. SH1-0117)' : 'பில் எண் (எ.கா. SH1-0117)'}
                  style={{ width: '100%', fontSize: 13.5 }}
                />
              </div>
              {store.bills
                .filter(b => b.pendingAmount > 0 && b.status !== 'Cancelled')
                .map(b => (
                  <button
                    key={b.id}
                    className="bb-btn-outline"
                    style={{ fontSize: 12 }}
                    onClick={() => setBillLookupInput(b.billNo)}
                  >
                    {b.billNo} ({formatINR(b.pendingAmount)})
                  </button>
                ))}
            </div>

            {matchedBill ? (
              <div style={{ border: '1px solid var(--bb-border)', borderRadius: 12, padding: 16, background: 'var(--bb-surface-soft)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                  <div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--bb-accent-link)' }}>
                      {isEnglish ? 'Bill' : 'பில்'} #{matchedBill.billNo} — {matchedBill.customerName}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--bb-text-muted)', marginTop: 3 }}>
                      {isEnglish ? 'Date:' : 'தேதி:'} {matchedBill.date} · {isEnglish ? 'Shop:' : 'கடை:'} {matchedBill.shopName} · {isEnglish ? 'Type:' : 'வகை:'} {matchedBill.saleType}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
                    <div>
                      <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Bill Total' : 'மொத்த பில்'}</div>
                      <div style={{ fontSize: 15, fontWeight: 700 }}>{formatINR(matchedBill.netAmount)}</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Paid Amount' : 'செலுத்தியது'}</div>
                      <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(matchedBill.paidAmount)}</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Exact Pending' : 'நிலுவை'}</div>
                      <div style={{ fontSize: 17, fontWeight: 800, color: matchedBill.pendingAmount > 0 ? 'var(--bb-status-red)' : 'var(--bb-status-green)' }}>
                        {formatINR(matchedBill.pendingAmount)}
                      </div>
                    </div>
                    {matchedBill.pendingAmount > 0 && (
                      <button
                        className="bb-btn-primary"
                        onClick={() => {
                          const cust = store.customers.find(
                            c => c.code.trim().toLowerCase() === (matchedBill.customerCode || '').trim().toLowerCase()
                          );
                          if (cust) openCollectDialog(cust, matchedBill.billNo);
                        }}
                      >
                        {isEnglish ? 'Settle Bill' : 'பில் தீர்வு'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ padding: 20, textAlign: 'center', color: 'var(--bb-text-muted)', fontSize: 13 }}>
                {isEnglish ? 'Enter or click a pending bill number above to inspect exact bill-wise Udhar details.' : 'பில் வாரியான உதார் விவரங்களைப் பார்க்க மேலே உள்ள பில் எண்ணைத் தேர்ந்தெடுக்கவும்.'}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: PAYMENT COLLECTION AUDIT LOG (customer_payments) */}
        {subTab === 'payments' && (
          <table className="bb-table">
            <thead>
              <tr>
                <th>{isEnglish ? 'Date & Time' : 'தேதி & நேரம்'}</th>
                <th>{isEnglish ? 'Customer' : 'வாடிக்கையாளர்'}</th>
                <th>{isEnglish ? 'Applied Bill(s)' : 'பில் எண்'}</th>
                <th>{isEnglish ? 'Method' : 'முறை'}</th>
                <th>{isEnglish ? 'Amount Paid' : 'செலுத்திய தொகை'}</th>
                <th>{isEnglish ? 'Balance After' : 'மீதி நிலுவை'}</th>
                <th>{isEnglish ? 'Note' : 'குறிப்பு'}</th>
              </tr>
            </thead>
            <tbody>
              {paymentsLog.map(p => (
                <tr key={p.id}>
                  <td>
                    <div>{p.date}</div>
                    <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{p.time}</div>
                  </td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{p.customerName}</div>
                    <div style={{ fontSize: 11, color: 'var(--bb-text-muted)' }}>{p.customerPhone}</div>
                  </td>
                  <td style={{ fontWeight: 600, color: 'var(--bb-accent-link)' }}>{p.billNo}</td>
                  <td>
                    <span className="bb-badge bb-badge-info">
                      {p.method}
                    </span>
                  </td>
                  <td style={{ fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(p.amount)}</td>
                  <td style={{ fontWeight: 600 }}>{formatINR(p.balanceAfter)}</td>
                  <td style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{p.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* ====================================================================
          MODAL 1: COLLECT UDHAR PAYMENT (Skywalk _showCollectDialog)
          ==================================================================== */}
      {collectCust && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 75 }}
          onClick={() => setCollectCust(null)}
        >
          <div className="bb-card" style={{ width: 'min(420px, 92vw)' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>{isEnglish ? 'Collect Udhar Payment' : 'உதார் கட்டணம் வசூலி'}</h3>
              <button onClick={() => setCollectCust(null)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}>
                <X size={18} />
              </button>
            </div>

            <div className="bb-udhaar-row" style={{ display: 'block', borderRadius: 10, padding: '10px 12px', marginBottom: 14 }}>
              <div style={{ fontWeight: 700, fontSize: 14 }}>{collectCust.name}</div>
              <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>{isEnglish ? 'Phone:' : 'தொலைபேசி:'} {collectCust.phone1}</div>
              <div style={{ fontSize: 14, fontWeight: 800, color: 'var(--bb-status-amber)', marginTop: 4 }}>
                {isEnglish ? 'Outstanding Udhar:' : 'நிலுவை உதார்:'} {formatINR(collectCust.balance)}
              </div>
            </div>

            <form onSubmit={handleConfirmCollect} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Amount Collecting (₹)' : 'வசூலிக்கும் தொகை (₹)'}</label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  value={collectAmount}
                  onChange={e => setCollectAmount(e.target.value)}
                  style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4, fontSize: 14 }}
                  autoFocus
                />
              </div>

              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Payment Method' : 'கட்டண முறை'}</label>
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  {(['CASH', 'UPI', 'CARD'] as const).map(m => (
                    <button
                      type="button"
                      key={m}
                      onClick={() => setCollectMethod(m)}
                      className={`bb-pay-method-btn ${collectMethod === m ? 'active' : ''}`}
                      style={{ flex: 1 }}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              {collectError && (
                <div style={{ fontSize: 12, color: 'var(--bb-status-red)', fontWeight: 600 }}>{collectError}</div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="bb-btn-outline" onClick={() => setCollectCust(null)}>
                  {isEnglish ? 'Cancel' : 'ரத்து'}
                </button>
                <button type="submit" className="bb-btn-primary">
                  {isEnglish ? 'Confirm Collection' : 'வசூலை உறுதிசெய்'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ====================================================================
          MODAL 2: CUSTOMER KHATA STATEMENT
          ==================================================================== */}
      {khataCust && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 75 }}
          onClick={() => setKhataCust(null)}
        >
          <div className="bb-card" style={{ width: 'min(580px, 94vw)', maxHeight: '85vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>{isEnglish ? 'Customer Khata:' : 'வாடிக்கையாளர் கட்டா:'} {khataCust.name}</h3>
                <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>
                  {khataCust.phone1} · {isEnglish ? 'Balance Due:' : 'நிலுவை:'} <strong style={{ color: 'var(--bb-status-red)' }}>{formatINR(khataCust.balance)}</strong>
                </div>
              </div>
              <button onClick={() => setKhataCust(null)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}>
                <X size={18} />
              </button>
            </div>

            <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>{isEnglish ? 'Linked Bills' : 'இணைக்கப்பட்ட பில்கள்'}</div>
            <table className="bb-table" style={{ marginBottom: 16 }}>
              <thead>
                <tr>
                  <th>{isEnglish ? 'Bill No' : 'பில் எண்'}</th>
                  <th>{isEnglish ? 'Date' : 'தேதி'}</th>
                  <th>{isEnglish ? 'Total' : 'மொத்தம்'}</th>
                  <th>{isEnglish ? 'Paid' : 'செலுத்தியது'}</th>
                  <th>{isEnglish ? 'Pending' : 'நிலுவை'}</th>
                </tr>
              </thead>
              <tbody>
                {store.bills
                  .filter(b => b.customerCode === khataCust.code || b.customerName.toLowerCase() === khataCust.name.toLowerCase())
                  .map(b => (
                    <tr key={b.id}>
                      <td style={{ fontWeight: 700 }}>{b.billNo}</td>
                      <td>{b.date}</td>
                      <td>{formatINR(b.netAmount)}</td>
                      <td style={{ color: 'var(--bb-status-green)' }}>{formatINR(b.paidAmount)}</td>
                      <td style={{ fontWeight: 700, color: b.pendingAmount > 0 ? 'var(--bb-status-red)' : 'var(--bb-text-muted)' }}>
                        {formatINR(b.pendingAmount)}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>

            <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>{isEnglish ? 'Payment Recoveries' : 'வசூல் விவரங்கள்'}</div>
            <table className="bb-table">
              <thead>
                <tr>
                  <th>{isEnglish ? 'Date' : 'தேதி'}</th>
                  <th>{isEnglish ? 'Bill(s)' : 'பில்(கள்)'}</th>
                  <th>{isEnglish ? 'Method' : 'முறை'}</th>
                  <th>{isEnglish ? 'Amount' : 'தொகை'}</th>
                  <th>{isEnglish ? 'Balance After' : 'மீதி நிலுவை'}</th>
                </tr>
              </thead>
              <tbody>
                {paymentsLog
                  .filter(p => p.customerCode === khataCust.code)
                  .map(p => (
                    <tr key={p.id}>
                      <td>{p.date}</td>
                      <td>{p.billNo}</td>
                      <td>{p.method}</td>
                      <td style={{ fontWeight: 700, color: 'var(--bb-status-green)' }}>{formatINR(p.amount)}</td>
                      <td>{formatINR(p.balanceAfter)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ====================================================================
          MODAL 3: ADD CUSTOMER (Phone-first deduplication)
          ==================================================================== */}
      {addCustOpen && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 75 }}
          onClick={() => setAddCustOpen(false)}
        >
          <div className="bb-card" style={{ width: 'min(420px, 92vw)' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>
                {editingCustCode ? (isEnglish ? `Edit Customer (${editingCustCode})` : `வாடிக்கையாளர் திருத்து (${editingCustCode})`) : (isEnglish ? 'Add Customer Account' : 'புதிய வாடிக்கையாளர் சேர்')}
              </h3>
              <button onClick={() => setAddCustOpen(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleAddCustomer} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Customer / Shop Name *' : 'வாடிக்கையாளர் / கடை பெயர் *'}</label>
                  <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="e.g. Madurai Stores" style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                </div>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Tamil Name' : 'தமிழ் பெயர்'}</label>
                  <input value={newTamilName} onChange={e => setNewTamilName(e.target.value)} placeholder="தமிழ் பெயர்" style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                </div>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Phone Number * (Unique Key)' : 'தொலைபேசி எண் *'}</label>
                <input value={newPhone} onChange={e => setNewPhone(e.target.value)} placeholder="10-digit mobile" style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Account Type' : 'கணக்கு வகை'}</label>
                  <select value={newType} onChange={e => setNewType(e.target.value as 'Retail' | 'Wholesale')} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                    <option value="Retail">{isEnglish ? 'Retail' : 'சில்லறை'}</option>
                    <option value="Wholesale">{isEnglish ? 'Wholesale' : 'மொத்தம்'}</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Credit Limit (₹)' : 'கடன் வரம்பு (₹)'}</label>
                  <input type="number" value={newLimit} onChange={e => setNewLimit(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                </div>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Loyalty Points' : 'புள்ளிகள்'}</label>
                  <input type="number" min="0" value={newPoints} onChange={e => setNewPoints(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                </div>
              </div>
              {addCustErr && <div style={{ color: 'var(--bb-status-red)', fontSize: 12, fontWeight: 600 }}>{addCustErr}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="bb-btn-outline" onClick={() => setAddCustOpen(false)}>{isEnglish ? 'Cancel' : 'ரத்து'}</button>
                <button type="submit" className="bb-btn-primary">{editingCustCode ? (isEnglish ? 'Update Customer' : 'புதுப்பி') : (isEnglish ? 'Save Customer' : 'சேமி')}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ====================================================================
          MODAL 4: QUICK UDHAR BILL ENTRY (Skywalk Partial/Full Udhar demo)
          ==================================================================== */}
      {newUdharOpen && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 75 }}
          onClick={() => setNewUdharOpen(false)}
        >
          <div className="bb-card" style={{ width: 'min(420px, 92vw)' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>{isEnglish ? 'Record Credit / Udhar Bill' : 'புதிய கடன் / உதார் பில் பதிவு'}</h3>
              <button onClick={() => setNewUdharOpen(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--bb-text-muted)' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleCreateCreditBill} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Select Customer (Walk-in Blocked)' : 'வாடிக்கையாளரைத் தேர்ந்தெடு'}</label>
                <select value={udharCustCode} onChange={e => setUdharCustCode(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                  {store.customers.map(c => (
                    <option key={c.code} value={c.code}>
                      {c.name} ({c.phone1}) — {isEnglish ? 'Cur Due:' : 'நிலுவை:'} {formatINR(c.balance)}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Bill Total (₹)' : 'மொத்த பில் (₹)'}</label>
                  <input type="number" min="1" value={udharBillTotal} onChange={e => setUdharBillTotal(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                </div>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Upfront Paid (₹)' : 'முன்பணம் (₹)'}</label>
                  <input type="number" min="0" value={udharPaidNow} onChange={e => setUdharPaidNow(e.target.value)} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }} />
                </div>
              </div>
              <div className="bb-udhaar-row" style={{ padding: 10, borderRadius: 8, fontSize: 13, fontWeight: 700, color: 'var(--bb-status-amber)' }}>
                {isEnglish ? 'Pending Udhar Added:' : 'சேர்க்கப்படும் உதார்:'} {formatINR(Math.max(0, (Number(udharBillTotal) || 0) - (Number(udharPaidNow) || 0)))}
              </div>
              {Number(udharPaidNow) > 0 && (
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>{isEnglish ? 'Upfront Paid Via' : 'கட்டண முறை'}</label>
                  <select value={udharPayMethod} onChange={e => setUdharPayMethod(e.target.value as 'CASH' | 'UPI')} style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--bb-border)', marginTop: 4 }}>
                    <option value="CASH">{isEnglish ? 'Cash' : 'பணம்'}</option>
                    <option value="UPI">UPI</option>
                  </select>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="bb-btn-outline" onClick={() => setNewUdharOpen(false)}>{isEnglish ? 'Cancel' : 'ரத்து'}</button>
                <button type="submit" className="bb-btn-primary">{isEnglish ? 'Create Udhar Bill' : 'உதார் பில் உருவாக்கு'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
