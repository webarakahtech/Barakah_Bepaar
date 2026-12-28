import React, { useEffect, useMemo, useState } from 'react';
import {
  AdminBill,
  AdminStoreData,
  CustomerPaymentRecord,
  exportRowsToCSV,
  formatINR,
  getBillOriginalPaymentAttribution,
  loadAdminStore,
  localTodayStr,
  resolveCustomerPaymentShopId
} from '../lib/shopStore';
import { formatPosUnitRate } from '../lib/posBillingHelpers';
import { STORE_SYNCED_EVENT } from '../lib/offlineSync';
import { getPermissionsForUser, UserLevel, UserPermissions } from '../lib/userStore';
import { getApiSessionIdentity } from '../lib/apiClient';
import '../styles/classicTheme.css';

export type ReportGroupId =
  | 'supplier'
  | 'customer'
  | 'stock'
  | 'sales'
  | 'sales_return'
  | 'purchase'
  | 'purchase_return'
  | 'accounts';

export interface SubReportDef {
  id: string;
  labelEn: string;
  labelTa: string;
}

export const REPORT_GROUPS: {
  id: ReportGroupId;
  labelEn: string;
  labelTa: string;
  items: SubReportDef[];
}[] = [
  {
    id: 'supplier',
    labelEn: 'Supplier',
    labelTa: 'விநியோகஸ்தர்',
    items: [
      { id: 'supplier_list', labelEn: 'Supplier List', labelTa: 'விநியோகஸ்தர் பட்டியல்' },
      { id: 'supplier_balance', labelEn: 'Supplier Balance', labelTa: 'விநியோகஸ்தர் பாக்கி' },
      { id: 'supplier_ledger', labelEn: 'Supplier Ledger', labelTa: 'விநியோகஸ்தர் கணக்கு' }
    ]
  },
  {
    id: 'customer',
    labelEn: 'Customer',
    labelTa: 'வாடிக்கையாளர்',
    items: [
      { id: 'customer_list', labelEn: 'Customer List', labelTa: 'வாடிக்கையாளர் பட்டியல்' },
      { id: 'customer_balance', labelEn: 'Customer Balance', labelTa: 'வாடிக்கையாளர் பாக்கி' },
      { id: 'customer_ledger', labelEn: 'Customer Ledger', labelTa: 'வாடிக்கையாளர் கணக்கு' },
      { id: 'areawise_cust_list', labelEn: 'Areawise Customer List', labelTa: 'பகுதி வாரியான பட்டியல்' },
      { id: 'areawise_cust_bal', labelEn: 'Areawise Customer Balance', labelTa: 'பகுதி வாரியான பாக்கி' },
      { id: 'reward_points_history', labelEn: 'Reward Points History', labelTa: 'புள்ளி வரலாறு' },
      { id: 'customer_rewards', labelEn: 'Customer Points', labelTa: 'வாடிக்கையாளர் புள்ளிகள்' },
      { id: 'receipt_details', labelEn: 'Receipt Details', labelTa: 'ரசீது விவரம்' },
      { id: 'non_visited_customers', labelEn: 'Non Visited Customers', labelTa: 'வராத வாடிக்கையாளர்' }
    ]
  },
  {
    id: 'stock',
    labelEn: 'Stock',
    labelTa: 'சரக்கு',
    items: [
      { id: 'supplierwise_stock', labelEn: 'Supplierwise Stock Status', labelTa: 'விநியோகஸ்தர் சரக்கு' },
      { id: 'total_stock', labelEn: 'Total Stock', labelTa: 'மொத்த சரக்கு' },
      { id: 'category_stock', labelEn: 'Category-Wise Stock', labelTa: 'பிரிவு சரக்கு' },
      { id: 'product_ledger', labelEn: 'Product Ledger', labelTa: 'பொருள் கணக்கு' },
      { id: 'non_moving', labelEn: 'Non Moving Items', labelTa: 'விற்பனை ஆகாதவை' },
      { id: 'stock_statement', labelEn: 'Stock Statement', labelTa: 'சரக்கு அறிக்கை' },
      { id: 'fast_moving', labelEn: 'Fast Moving Items', labelTa: 'வேகமாக விற்பனையாகும்' },
      { id: 'productwise_stock', labelEn: 'Productwise Stock', labelTa: 'கிளை வாரியான சரக்கு' },
      { id: 'product_list', labelEn: 'Product List', labelTa: 'பொருள் பட்டியல்' },
      { id: 'tax_category_product', labelEn: 'Tax Categorywise Product', labelTa: 'வரி பிரிவு பொருட்கள்' },
      { id: 'reorder_report', labelEn: 'Reorder Report', labelTa: 'குறைந்த சரக்கு எச்சரிக்கை' },
      { id: 'category_reorder', labelEn: 'Categorywise Reorder', labelTa: 'பிரிவு மறுஆர்டர்' },
      { id: 'stock_conversion_report', labelEn: 'Stock Conversion Report', labelTa: 'சரக்கு மாற்ற அறிக்கை' },
      { id: 'stock_update_report', labelEn: 'Stock Update Report', labelTa: 'சரக்கு புதுப்பிப்பு அறிக்கை' }
    ]
  },
  {
    id: 'sales',
    labelEn: 'Sales',
    labelTa: 'விற்பனை',
    items: [
      { id: 'customer_sales_list', labelEn: 'Customer Sales List', labelTa: 'வாடிக்கையாளர் விற்பனை பட்டியல்' },
      { id: 'sales_brief', labelEn: 'Sales Details Brief', labelTa: 'விற்பனை சுருக்கம்' },
      { id: 'sales_full', labelEn: 'Sales Details Full', labelTa: 'முழு விற்பனை விவரம்' },
      { id: 'userwise_sales_brief', labelEn: 'Userwise Sales Brief', labelTa: 'பயனர் சுருக்க விற்பனை' },
      { id: 'categorized_daily_sales', labelEn: 'Categorized Daily Sales', labelTa: 'பிரிவு தினசரி விற்பனை' },
      { id: 'userwise_daily_sales', labelEn: 'Userwise Daily Sales', labelTa: 'பயனர் தினசரி விற்பனை' },
      { id: 'counterwise_sales', labelEn: 'Counterwise Sales', labelTa: 'கடை வாரியான விற்பனை' },
      { id: 'counterwise_userwise_sales', labelEn: 'Counterwise Userwise Sales', labelTa: 'கடை & பயனர் விற்பனை' },
      { id: 'product_wise_sales', labelEn: 'Product Wise Sales', labelTa: 'பொருள் வாரியான விற்பனை' },
      { id: 'customer_wise_sales', labelEn: 'Customer Wise Sales Brief', labelTa: 'வாடிக்கையாளர் விற்பனை சுருக்கம்' },
      { id: 'customer_sales_full', labelEn: 'Customer Wise Sales Full', labelTa: 'வாடிக்கையாளர் முழு விற்பனை' },
      { id: 'deleted_sales_brief', labelEn: 'Deleted Sales - Brief', labelTa: 'நீக்கப்பட்ட விற்பனை சுருக்கம்' },
      { id: 'deleted_sales_full', labelEn: 'Deleted Sales - Full', labelTa: 'நீக்கப்பட்ட விற்பனை முழுமை' },
      { id: 'daily_sales', labelEn: 'Daily Sales', labelTa: 'தினசரி விற்பனை' },
      { id: 'daily_profit_report', labelEn: 'Daily Profit Report', labelTa: 'தினசரி லாப அறிக்கை' },
      { id: 'sodexho_statement', labelEn: 'Sodexho Statement', labelTa: 'வவுச்சர் / Sodexho அறிக்கை' },
      { id: 'category_wise_sales', labelEn: 'Categorywise Productwise Sales', labelTa: 'பிரிவு வாரியான விற்பனை' },
      { id: 'rate_alter_report', labelEn: 'Rate Alter Report', labelTa: 'விலை மாற்ற அறிக்கை' },
      { id: 'credit_sales', labelEn: 'Credit Sales Brief', labelTa: 'கடன் விற்பனை சுருக்கம்' },
      { id: 'credit_sales_full', labelEn: 'Credit Sales Full', labelTa: 'முழு கடன் விற்பனை' }
    ]
  },
  {
    id: 'sales_return',
    labelEn: 'Sales Return',
    labelTa: 'விற்பனை திரும்பல்',
    items: [
      { id: 'sales_return_brief', labelEn: 'Sales Return Brief', labelTa: 'திரும்பல் சுருக்கம்' },
      { id: 'sales_return_full', labelEn: 'Sales Return Full', labelTa: 'முழு திரும்பல் விவரம்' }
    ]
  },
  {
    id: 'purchase',
    labelEn: 'Purchase',
    labelTa: 'கொள்முதல்',
    items: [
      { id: 'purchase_brief', labelEn: 'Purchase Details Brief', labelTa: 'கொள்முதல் சுருக்கம்' },
      { id: 'purchase_full', labelEn: 'Purchase Details Full', labelTa: 'முழு கொள்முதல்' },
      { id: 'product_wise_purchase', labelEn: 'Product wise Purchase', labelTa: 'பொருள் கொள்முதல்' },
      { id: 'today_purchase', labelEn: "Today's Purchase", labelTa: 'இன்றைய கொள்முதல்' }
    ]
  },
  {
    id: 'purchase_return',
    labelEn: 'Purchase Return',
    labelTa: 'கொள்முதல் திரும்பல்',
    items: [
      { id: 'purchase_return_brief', labelEn: 'Purchase Return Brief', labelTa: 'கொள்முதல் திரும்பல் சுருக்கம்' },
      { id: 'purchase_return_full', labelEn: 'Purchase Return Full', labelTa: 'கொள்முதல் முழு திரும்பல்' }
    ]
  },
  {
    id: 'accounts',
    labelEn: 'Accounts',
    labelTa: 'கணக்கு',
    items: [
      { id: 'day_book', labelEn: 'Day Book', labelTa: 'தினசரி கணக்கு' },
      { id: 'bank_book', labelEn: 'Bank Book', labelTa: 'வங்கி புத்தகம்' },
      { id: 'cash_book', labelEn: 'Cash Book', labelTa: 'ரொக்கப் புத்தகம்' },
      { id: 'ledger_transactions', labelEn: 'Ledger Transactions', labelTa: 'லெட்ஜர் பரிவர்த்தனைகள்' },
      { id: 'cheque_details', labelEn: 'Cheque Details', labelTa: 'காசோலை விவரம்' },
      { id: 'output_tax_gstr1', labelEn: 'Output Tax', labelTa: 'விற்பனை வரி' },
      { id: 'output_tax_elaborate', labelEn: 'Output Tax Elaborate', labelTa: 'விரிவான விற்பனை வரி' },
      { id: 'input_tax_gstr2', labelEn: 'Input Tax', labelTa: 'கொள்முதல் வரி' },
      { id: 'input_tax_elaborate', labelEn: 'Input Tax Elaborate', labelTa: 'விரிவான கொள்முதல் வரி' },
      { id: 'profit_brief', labelEn: 'Profit Details', labelTa: 'லாப விவரம்' },
      { id: 'vat_report', labelEn: 'VAT / Tax Summary', labelTa: 'வரி சுருக்கம்' },
      { id: 'category_profit', labelEn: 'Categorywise Profit', labelTa: 'பிரிவு லாபம்' },
      { id: 'trial_balance', labelEn: 'Trial Balance', labelTa: 'இருப்பு சோதனை (Trial Balance)' },
      { id: 'gstr_1', labelEn: 'GSTR 1', labelTa: 'GSTR 1' },
      { id: 'gstr_2', labelEn: 'GSTR 2', labelTa: 'GSTR 2' },
      { id: 'ratewise_sales', labelEn: 'Ratewise Sales', labelTa: 'விலை வகை விற்பனை' }
    ]
  }
];

export function parseReportRoute(reportType: string): { group: ReportGroupId; sub: string } {
  if (reportType.startsWith('report:')) {
    const [, grp, sub] = reportType.split(':');
    const foundGrp = REPORT_GROUPS.find(g => g.id === grp);
    if (foundGrp) {
      const validSub = foundGrp.items.find(i => i.id === sub)?.id || foundGrp.items[0].id;
      return { group: foundGrp.id, sub: validSub };
    }
  }
  switch (reportType) {
    case 'stock_reports':
      return { group: 'stock', sub: 'total_stock' };
    case 'customer_reports':
      return { group: 'customer', sub: 'customer_list' };
    case 'supplier_reports':
      return { group: 'supplier', sub: 'supplier_list' };
    case 'profit_reports':
    case 'accounts_reports':
      return { group: 'accounts', sub: 'profit_brief' };
    case 'sales_return_reports':
      return { group: 'sales_return', sub: 'sales_return_brief' };
    case 'purchase_reports':
      return { group: 'purchase', sub: 'purchase_brief' };
    case 'purchase_return_reports':
      return { group: 'purchase_return', sub: 'purchase_return_brief' };
    case 'sales_reports':
    default:
      return { group: 'sales', sub: 'sales_brief' };
  }
}

export function filterReportColumns(
  headers: string[],
  rows: (string | number)[][],
  hiddenCols: number[],
  totalsRow?: (string | number)[]
): { headers: string[]; rows: (string | number)[][]; totalsRow?: (string | number)[] } {
  if (!hiddenCols || hiddenCols.length === 0) {
    return { headers, rows, totalsRow };
  }
  const hiddenSet = new Set(hiddenCols);
  const keepIndices = headers.map((_, idx) => idx).filter(idx => !hiddenSet.has(idx));
  if (keepIndices.length === 0) {
    return { headers, rows, totalsRow };
  }
  return {
    headers: keepIndices.map(i => headers[i]),
    rows: rows.map(r => keepIndices.map(i => r[i])),
    totalsRow: totalsRow ? keepIndices.map(i => totalsRow[i]) : undefined
  };
}

interface ReportSettingsConfig {
  paperSize: 'A4 Landscape' | 'A4 Portrait' | 'Thermal 80mm' | 'Legal';
  showTotals: boolean;
  printHeader: boolean;
  compactRows: boolean;
}

const REPORT_SETTINGS_KEY = 'barakah_report_settings_v1';

function loadReportSettings(): ReportSettingsConfig {
  try {
    const raw = localStorage.getItem(REPORT_SETTINGS_KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* ignore */ }
  return { paperSize: 'A4 Landscape', showTotals: true, printHeader: true, compactRows: false };
}

interface ReportTableData {
  headers: string[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
}

interface ClassicReportsSuiteProps {
  onClose: () => void;
  isEnglish: boolean;
  reportType: string;
  currentUser?: { username: string; role: string } | null;
}

const REPORT_GROUP_PERM_KEY: Record<ReportGroupId, keyof UserPermissions> = {
  supplier: 'supplierReport',
  customer: 'customerReport',
  stock: 'stockDetails',
  sales: 'salesReport',
  sales_return: 'salesReturnReport',
  purchase: 'purchaseReport',
  purchase_return: 'purchaseReturnReport',
  accounts: 'accountsReports'
};

export const ClassicReportsSuite: React.FC<ClassicReportsSuiteProps> = ({
  onClose,
  isEnglish,
  reportType,
  currentUser
}) => {
  const perms = useMemo(
    () => getPermissionsForUser(currentUser?.username || 'USER', currentUser?.role as UserLevel),
    [currentUser?.username, currentUser?.role]
  );
  const canViewFinancialCosts = useMemo(() => {
    const id = getApiSessionIdentity();
    if (typeof id?.canViewFinancialCosts === 'boolean') return id.canViewFinancialCosts;
    return currentUser?.role === 'Administrator' || perms.accountsReports || perms.purchaseReport || perms.purchaseInformation;
  }, [currentUser?.role, perms.accountsReports, perms.purchaseReport, perms.purchaseInformation]);

  const permittedGroups = useMemo(
    () => REPORT_GROUPS.filter(g => perms[REPORT_GROUP_PERM_KEY[g.id]]),
    [perms]
  );
  const visibleGroups = useMemo(() => {
    return permittedGroups.map(g => {
      if (canViewFinancialCosts) return g;
      return {
        ...g,
        items: g.items.filter(
          it => !['daily_profit_report', 'profit_brief', 'profit_full', 'category_profit', 'supplier_balance', 'supplier_ledger'].includes(it.id)
        )
      };
    }).filter(g => g.items.length > 0);
  }, [permittedGroups, canViewFinancialCosts]);

  if (visibleGroups.length === 0) {
    return (
      <div className="win-child-window" style={{ width: 520, margin: 'auto' }}>
        <div className="win-child-titlebar">
          <span>{isEnglish ? 'REPORTS — ACCESS RESTRICTED' : 'அறிக்கைகள் — அணுகல் இல்லை'}</span>
          <button type="button" className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
        </div>
        <div style={{ padding: 20, background: '#ECE9D8', fontSize: 12, color: '#991B1B' }}>
          <p style={{ margin: '0 0 12px 0', fontWeight: 'bold' }}>
            {isEnglish
              ? 'You do not have permission to view any reports. Contact your HQ Administrator.'
              : 'எந்த அறிக்கையையும் பார்க்க உங்களுக்கு அனுமதி இல்லை. நிர்வாகியைத் தொடர்பு கொள்ளவும்.'}
          </p>
          <button type="button" className="win-btn-classic" onClick={onClose}>
            {isEnglish ? 'Close' : 'மூடு'}
          </button>
        </div>
      </div>
    );
  }

  const initSel = parseReportRoute(reportType);
  const initialPermittedGroup = visibleGroups.some(g => g.id === initSel.group)
    ? initSel.group
    : visibleGroups[0].id;
  const initialPermittedSub = visibleGroups.some(g => g.id === initSel.group)
    ? initSel.sub
    : visibleGroups[0].items[0].id;
  const [groupId, setGroupId] = useState<ReportGroupId>(initialPermittedGroup);
  const [subId, setSubId] = useState<string>(initialPermittedSub);
  const [viewMode, setViewMode] = useState<'brief' | 'full'>(() => initSel.sub.endsWith('_full') || initSel.sub.endsWith('_elaborate') ? 'full' : 'brief');
  const [startDate, setStartDate] = useState<string>(() => localTodayStr(-30));
  const [endDate, setEndDate] = useState<string>(() => localTodayStr());
  const [shopFilter, setShopFilter] = useState<string>('ALL');
  const [searchText, setSearchText] = useState<string>('');
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [store, setStore] = useState<AdminStoreData>(() => loadAdminStore());
  const [hiddenColsByReport, setHiddenColsByReport] = useState<Record<string, number[]>>({});
  const [showReportSettings, setShowReportSettings] = useState(false);
  const [reportSettings, setReportSettings] = useState<ReportSettingsConfig>(loadReportSettings);

  useEffect(() => {
    const mapped = parseReportRoute(reportType);
    const allowed = visibleGroups.some(g => g.id === mapped.group);
    const targetGroup = allowed ? mapped.group : visibleGroups[0].id;
    const targetSub = allowed ? mapped.sub : visibleGroups[0].items[0].id;
    setGroupId(targetGroup);
    setSubId(targetSub);
    setViewMode(targetSub.endsWith('_full') || targetSub.endsWith('_elaborate') ? 'full' : 'brief');
  }, [reportType, visibleGroups]);

  useEffect(() => {
    const refresh = () => setStore(loadAdminStore());
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        e.stopPropagation();
        setShowReportSettings(prev => !prev);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (showReportSettings) setShowReportSettings(false);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, showReportSettings]);

  const activeGroup = visibleGroups.find(g => g.id === groupId) || visibleGroups[0];

  const handleGroupChange = (nextGroup: ReportGroupId) => {
    setGroupId(nextGroup);
    const grp = visibleGroups.find(g => g.id === nextGroup);
    if (grp && grp.items.length > 0) {
      setSubId(grp.items[0].id);
      setViewMode(grp.items[0].id.endsWith('_full') || grp.items[0].id.endsWith('_elaborate') ? 'full' : 'brief');
    }
    setSelectedIdx(0);
  };

  const inRange = (rawDate?: string): boolean => {
    const raw = (rawDate || '').trim();
    if (!raw) return true;
    const dmy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    const d = dmy
      ? `${dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`
      : raw.slice(0, 10);
    if (startDate && d < startDate) return false;
    if (endDate && d > endDate) return false;
    return true;
  };

  const effectiveSubId = useMemo(() => {
    const fullPairs: Record<string, string> = {
      sales_brief: 'sales_full',
      customer_wise_sales: 'customer_sales_full',
      deleted_sales_brief: 'deleted_sales_full',
      credit_sales: 'credit_sales_full',
      sales_return_brief: 'sales_return_full',
      purchase_brief: 'purchase_full',
      purchase_return_brief: 'purchase_return_full',
      purchase_return: 'purchase_return_full',
      profit_brief: 'profit_full',
      output_tax_gstr1: 'output_tax_elaborate',
      input_tax_gstr2: 'input_tax_elaborate'
    };
    const briefPairs: Record<string, string> = Object.fromEntries(
      Object.entries(fullPairs).map(([b, f]) => [f, b])
    );
    if (viewMode === 'full' && fullPairs[subId]) return fullPairs[subId];
    if (viewMode === 'brief' && briefPairs[subId]) return briefPairs[subId];
    return subId;
  }, [subId, viewMode]);

  const tableData: ReportTableData = useMemo(() => {
    const inShop = (sid?: string) => shopFilter === 'ALL' || sid === shopFilter;
    const billShopByNo = new Map<string, string>();
    (store.bills || []).forEach(b => {
      if (b.billNo && b.shopId) billShopByNo.set(b.billNo.trim().toUpperCase(), b.shopId);
    });
    const inPaymentShop = (cp: CustomerPaymentRecord) =>
      shopFilter === 'ALL' || resolveCustomerPaymentShopId(cp, billShopByNo) === shopFilter;
    const activeBills: AdminBill[] = (store.bills || []).filter(
      b =>
        b.status !== 'Cancelled' &&
        inRange(b.date) &&
        (shopFilter === 'ALL' || b.shopId === shopFilter)
    );
    const taxSlabById = new Map((store.taxSlabs || []).map(t => [t.id, t]));
    const productById = new Map((store.products || []).map(p => [p.id, p]));
    const q = searchText.trim().toLowerCase();
    const matchesQ = (row: (string | number)[]) =>
      !q || row.some(c => String(c).toLowerCase().includes(q));

    let headers: string[] = [];
    let rawRows: (string | number)[][] = [];
    let totalsRow: (string | number)[] | undefined;

    switch (effectiveSubId) {
      /* ---------------------- 1. SALES REPORTS ---------------------- */
      case 'sales_brief': {
        headers = ['Date', 'Bill No', 'Shop', 'Customer', 'Mode', 'Items', 'Gross', 'Disc', 'Net Amt', 'Paid', 'Pending', 'Edited'];
        rawRows = activeBills.map(b => [
          b.date,
          b.billNo,
          b.shopName,
          b.customerName,
          b.upiLabel ? `${b.paymentMode} (${b.upiLabel})` : b.paymentMode,
          b.itemsCount,
          b.grossAmount.toFixed(2),
          b.discountAmount.toFixed(2),
          b.netAmount.toFixed(2),
          b.paidAmount.toFixed(2),
          b.pendingAmount.toFixed(2),
          b.isEdited ? `YES (${b.editCount || 1})` : 'No'
        ]);
        break;
      }

      case 'sales_full': {
        headers = ['Date', 'Bill No', 'Shop', 'Code', 'Product / Sub-Master', 'Qty', 'HQ Rate', 'Sold Rate', 'Tax', 'Line Total'];
        activeBills.forEach(b => {
          (b.items || []).forEach(it => {
            const hq = Number(it.hqBaseRate ?? it.rate);
            const taxAmt = Number(it.cgstAmount || 0) + Number(it.sgstAmount || 0);
            rawRows.push([
              b.date,
              b.billNo,
              b.shopName,
              it.code,
              it.variantLabel ? `${it.name} [${it.variantLabel}]` : it.name,
              Number(it.qty.toFixed(3)),
              hq.toFixed(2),
              it.rate.toFixed(2),
              taxAmt.toFixed(2),
              it.total.toFixed(2)
            ]);
          });
        });
        break;
      }

      case 'daily_sales': {
        headers = ['Date', 'Bills', 'Qty', 'Cash', 'UPI', 'Card', 'Credit Orig.', 'Net Sales'];
        const byDate = new Map<string, { bills: number; qty: number; cash: number; upi: number; card: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillOriginalPaymentAttribution(b);
          const cur = byDate.get(b.date) || { bills: 0, qty: 0, cash: 0, upi: 0, card: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.qty += b.totalQty || 0;
          cur.cash += sp.cash;
          cur.upi += sp.upi + sp.unattributedPaid;
          cur.card += sp.card;
          cur.credit += sp.creditOriginated;
          cur.net += b.netAmount || 0;
          byDate.set(b.date, cur);
        });
        rawRows = Array.from(byDate.entries())
          .sort((a, b) => b[0].localeCompare(a[0]))
          .map(([d, v]) => [d, v.bills, v.qty.toFixed(2), v.cash.toFixed(2), v.upi.toFixed(2), v.card.toFixed(2), v.credit.toFixed(2), v.net.toFixed(2)]);
        break;
      }

      case 'product_wise_sales': {
        headers = ['Code', 'Product Name', 'Category', 'Qty Sold', 'Avg Rate', 'Revenue', 'Cost', 'Profit'];
        const byProd = new Map<string, { code: string; name: string; cat: string; qty: number; rev: number; cost: number }>();
        activeBills.forEach(b => {
          (b.items || []).forEach(it => {
            const prod = productById.get(it.productId);
            const key = it.code || it.name;
            const cur = byProd.get(key) || { code: it.code, name: it.name, cat: prod?.category || 'General', qty: 0, rev: 0, cost: 0 };
            cur.qty += it.qty || 0;
            cur.rev += it.total || 0;
            const lineUnitCost = it.cost !== undefined && it.cost !== null
              ? it.cost
              : ((prod?.purchasePrice ?? 0) * (it.factorToBase ?? 1));
            cur.cost += lineUnitCost * (it.qty || 0);
            byProd.set(key, cur);
          });
        });
        rawRows = Array.from(byProd.values())
          .sort((a, b) => b.rev - a.rev)
          .map(r => [r.code, r.name, r.cat, r.qty.toFixed(2), (r.qty > 0 ? r.rev / r.qty : 0).toFixed(2), r.rev.toFixed(2), r.cost.toFixed(2), (r.rev - r.cost).toFixed(2)]);
        break;
      }

      case 'category_wise_sales': {
        headers = ['Category', 'Units Sold', 'Sales Revenue', 'Est. Cost', 'Gross Profit'];
        const byCat = new Map<string, { qty: number; rev: number; cost: number }>();
        activeBills.forEach(b => {
          if (b.items && b.items.length > 0) {
            b.items.forEach(it => {
              const cat = productById.get(it.productId)?.category || b.categorySummary || 'General';
              const cur = byCat.get(cat) || { qty: 0, rev: 0, cost: 0 };
              cur.qty += it.qty || 0;
              cur.rev += it.total || 0;
              cur.cost += (it.cost || 0) * (it.qty || 0);
              byCat.set(cat, cur);
            });
          } else {
            const cat = b.categorySummary || 'General';
            const cur = byCat.get(cat) || { qty: 0, rev: 0, cost: 0 };
            cur.qty += b.totalQty || 0;
            cur.rev += b.netAmount || 0;
            cur.cost += b.costTotal || 0;
            byCat.set(cat, cur);
          }
        });
        rawRows = Array.from(byCat.entries())
          .sort((a, b) => b[1].rev - a[1].rev)
          .map(([cat, v]) => [cat, v.qty.toFixed(2), v.rev.toFixed(2), v.cost.toFixed(2), (v.rev - v.cost).toFixed(2)]);
        break;
      }

      case 'customer_wise_sales': {
        headers = ['Code', 'Customer Name', 'Bills', 'Net Sales', 'Paid', 'Credit Pending'];
        const byCust = new Map<string, { code: string; name: string; bills: number; net: number; paid: number; pending: number }>();
        activeBills.forEach(b => {
          const k = b.customerCode || b.customerName;
          const cur = byCust.get(k) || { code: b.customerCode || '-', name: b.customerName, bills: 0, net: 0, paid: 0, pending: 0 };
          cur.bills += 1;
          cur.net += b.netAmount;
          cur.paid += b.paidAmount;
          cur.pending += b.pendingAmount;
          byCust.set(k, cur);
        });
        rawRows = Array.from(byCust.values())
          .sort((a, b) => b.net - a.net)
          .map(r => [r.code, r.name, r.bills, r.net.toFixed(2), r.paid.toFixed(2), r.pending.toFixed(2)]);
        break;
      }

      case 'userwise_sales': {
        headers = ['User / Cashier', 'Bills', 'Qty', 'Cash', 'UPI / Card', 'Credit Orig.', 'Net Sales'];
        const byUser = new Map<string, { bills: number; qty: number; cash: number; digital: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillOriginalPaymentAttribution(b);
          const u = b.cashier || 'CASHIER';
          const cur = byUser.get(u) || { bills: 0, qty: 0, cash: 0, digital: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.qty += b.totalQty || 0;
          cur.cash += sp.cash;
          cur.digital += sp.upi + sp.card + sp.unattributedPaid;
          cur.credit += sp.creditOriginated;
          cur.net += b.netAmount;
          byUser.set(u, cur);
        });
        rawRows = Array.from(byUser.entries()).map(([u, v]) => [
          u, v.bills, v.qty.toFixed(2), v.cash.toFixed(2), v.digital.toFixed(2), v.credit.toFixed(2), v.net.toFixed(2)
        ]);
        break;
      }

      case 'counterwise_sales': {
        headers = ['Shop ID', 'Shop Name', 'Bills', 'Cash', 'UPI', 'Card', 'Credit Orig.', 'Total Sales'];
        const byShop = new Map<string, { id: string; name: string; bills: number; cash: number; upi: number; card: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillOriginalPaymentAttribution(b);
          const cur = byShop.get(b.shopId) || { id: b.shopId, name: b.shopName, bills: 0, cash: 0, upi: 0, card: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.cash += sp.cash;
          cur.upi += sp.upi + sp.unattributedPaid;
          cur.card += sp.card;
          cur.credit += sp.creditOriginated;
          cur.net += b.netAmount;
          byShop.set(b.shopId, cur);
        });
        rawRows = Array.from(byShop.values()).map(s => [
          s.id, s.name, s.bills, s.cash.toFixed(2), s.upi.toFixed(2), s.card.toFixed(2), s.credit.toFixed(2), s.net.toFixed(2)
        ]);
        break;
      }

      case 'rate_alter_report': {
        headers = ['Date', 'Bill No', 'Shop', 'Item / Action', 'Qty', 'HQ Rate', 'Sold Rate', 'Delta', 'Edited By'];
        activeBills.forEach(b => {
          (b.items || []).forEach(it => {
            const hq = Number(it.hqBaseRate ?? it.rate);
            const diff = Number((it.rate - hq).toFixed(4));
            if (Math.abs(diff) > 0.0001 || b.isEdited) {
              rawRows.push([
                b.date,
                b.billNo,
                b.shopName,
                it.variantLabel ? `${it.name} (${it.variantLabel})` : it.name,
                it.qty.toFixed(2),
                formatPosUnitRate(hq),
                formatPosUnitRate(it.rate),
                diff >= 0 ? `+${formatPosUnitRate(diff)}` : `-${formatPosUnitRate(Math.abs(diff))}`,
                b.lastEditedBy || b.cashier
              ]);
            }
          });
        });
        break;
      }

      case 'credit_sales': {
        headers = ['Date', 'Bill No', 'Shop', 'Customer', 'Phone', 'Net Amt', 'Paid', 'Pending Due'];
        rawRows = activeBills
          .filter(b => b.pendingAmount > 0 || b.paymentMode === 'CREDIT')
          .map(b => [b.date, b.billNo, b.shopName, b.customerName, b.customerPhone || '-', b.netAmount.toFixed(2), b.paidAmount.toFixed(2), b.pendingAmount.toFixed(2)]);
        break;
      }

      case 'credit_sales_full': {
        headers = ['Date', 'Bill No', 'Customer', 'Code', 'Item', 'Qty', 'Rate', 'Line Total', 'Bill Pending'];
        activeBills
          .filter(b => b.pendingAmount > 0 || b.paymentMode === 'CREDIT')
          .forEach(b => {
            (b.items || []).forEach(it => {
              rawRows.push([b.date, b.billNo, b.customerName, it.code, it.name, Number(it.qty.toFixed(3)), it.rate.toFixed(2), it.total.toFixed(2), b.pendingAmount.toFixed(2)]);
            });
          });
        break;
      }

      case 'customer_sales_list': {
        headers = ['Date', 'Bill No', 'Cust Code', 'Customer Name', 'Phone', 'Mode', 'Net Amt', 'Paid', 'Balance'];
        rawRows = activeBills.map(b => [
          b.date, b.billNo, b.customerCode || 'F1', b.customerName, b.customerPhone || '-', b.paymentMode,
          b.netAmount.toFixed(2), b.paidAmount.toFixed(2), b.pendingAmount.toFixed(2)
        ]);
        break;
      }

      case 'userwise_sales_brief': {
        headers = ['User / Cashier', 'Bills', 'Items', 'Gross Amt', 'Discount', 'Net Sales', 'Cash Collected'];
        const byU = new Map<string, { bills: number; items: number; gross: number; disc: number; net: number; cash: number }>();
        activeBills.forEach(b => {
          const u = b.cashier || 'CASHIER';
          const cur = byU.get(u) || { bills: 0, items: 0, gross: 0, disc: 0, net: 0, cash: 0 };
          cur.bills += 1;
          cur.items += b.itemsCount || 0;
          cur.gross += b.grossAmount || b.netAmount;
          cur.disc += b.discountAmount || 0;
          cur.net += b.netAmount;
          cur.cash += getBillOriginalPaymentAttribution(b).cash;
          byU.set(u, cur);
        });
        rawRows = Array.from(byU.entries()).map(([u, v]) => [u, v.bills, v.items, v.gross.toFixed(2), v.disc.toFixed(2), v.net.toFixed(2), v.cash.toFixed(2)]);
        break;
      }

      case 'categorized_daily_sales': {
        headers = ['Date', 'Category', 'Qty', 'Net Sales', 'Cost', 'Profit'];
        const byDC = new Map<string, { date: string; cat: string; qty: number; net: number; cost: number }>();
        activeBills.forEach(b => {
          const lines = b.items && b.items.length > 0 ? b.items : [{ productId: '', qty: b.totalQty || 1, total: b.netAmount, cost: b.costTotal / Math.max(1, b.totalQty || 1) }];
          lines.forEach(it => {
            const cat = (it.productId && productById.get(it.productId)?.category) || b.categorySummary || 'General';
            const k = `${b.date}::${cat}`;
            const cur = byDC.get(k) || { date: b.date, cat, qty: 0, net: 0, cost: 0 };
            cur.qty += it.qty || 0;
            cur.net += it.total || 0;
            cur.cost += (it.cost || 0) * (it.qty || 0);
            byDC.set(k, cur);
          });
        });
        rawRows = Array.from(byDC.values())
          .sort((a, b) => b.date.localeCompare(a.date) || b.net - a.net)
          .map(r => [r.date, r.cat, r.qty.toFixed(2), r.net.toFixed(2), r.cost.toFixed(2), (r.net - r.cost).toFixed(2)]);
        break;
      }

      case 'userwise_daily_sales': {
        headers = ['Date', 'User / Cashier', 'Bills', 'Cash', 'UPI / Card', 'Credit Orig.', 'Net Sales'];
        const byUD = new Map<string, { date: string; user: string; bills: number; cash: number; digital: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillOriginalPaymentAttribution(b);
          const u = b.cashier || 'CASHIER';
          const k = `${b.date}::${u}`;
          const cur = byUD.get(k) || { date: b.date, user: u, bills: 0, cash: 0, digital: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.cash += sp.cash;
          cur.digital += sp.upi + sp.card + sp.unattributedPaid;
          cur.credit += sp.creditOriginated;
          cur.net += b.netAmount;
          byUD.set(k, cur);
        });
        rawRows = Array.from(byUD.values())
          .sort((a, b) => b.date.localeCompare(a.date))
          .map(r => [r.date, r.user, r.bills, r.cash.toFixed(2), r.digital.toFixed(2), r.credit.toFixed(2), r.net.toFixed(2)]);
        break;
      }

      case 'counterwise_userwise_sales': {
        headers = ['Shop / Counter', 'User / Cashier', 'Bills', 'Cash', 'UPI', 'Card', 'Credit Orig.', 'Net Sales'];
        const byCU = new Map<string, { shop: string; user: string; bills: number; cash: number; upi: number; card: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillOriginalPaymentAttribution(b);
          const u = b.cashier || 'CASHIER';
          const k = `${b.shopId}::${u}`;
          const cur = byCU.get(k) || { shop: b.shopName, user: u, bills: 0, cash: 0, upi: 0, card: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.cash += sp.cash;
          cur.upi += sp.upi + sp.unattributedPaid;
          cur.card += sp.card;
          cur.credit += sp.creditOriginated;
          cur.net += b.netAmount;
          byCU.set(k, cur);
        });
        rawRows = Array.from(byCU.values()).map(r => [r.shop, r.user, r.bills, r.cash.toFixed(2), r.upi.toFixed(2), r.card.toFixed(2), r.credit.toFixed(2), r.net.toFixed(2)]);
        break;
      }

      case 'customer_sales_full': {
        headers = ['Customer', 'Date', 'Bill No', 'Code', 'Product / Variant', 'Qty', 'Rate', 'Line Total'];
        activeBills.forEach(b => {
          (b.items || []).forEach(it => {
            rawRows.push([b.customerName, b.date, b.billNo, it.code, it.variantLabel ? `${it.name} [${it.variantLabel}]` : it.name, Number(it.qty.toFixed(3)), it.rate.toFixed(2), it.total.toFixed(2)]);
          });
        });
        break;
      }

      case 'deleted_sales_brief':
      case 'deleted_sales_full': {
        const cancelledBills = (store.bills || []).filter(
          b => b.status === 'Cancelled' && inRange(b.date) && (shopFilter === 'ALL' || b.shopId === shopFilter)
        );
        if (effectiveSubId === 'deleted_sales_full') {
          headers = ['Date', 'Bill No', 'Shop', 'Customer', 'Code', 'Item Removed / Cancelled', 'Qty', 'Amount', 'By'];
          cancelledBills.forEach(b => {
            (b.items || []).forEach(it => {
              rawRows.push([b.date, b.billNo, b.shopName, b.customerName, it.code, it.name, Number(it.qty.toFixed(3)), it.total.toFixed(2), b.lastEditedBy || b.cashier]);
            });
          });
        } else {
          headers = ['Date', 'Bill No', 'Shop', 'Customer', 'Items', 'Cancelled Amount', 'Cancelled By'];
          rawRows = cancelledBills.map(b => [b.date, b.billNo, b.shopName, b.customerName, b.itemsCount, b.netAmount.toFixed(2), b.lastEditedBy || b.cashier]);
        }
        break;
      }

      case 'daily_profit_report': {
        headers = ['Date', 'Bills', 'Sales Revenue', 'Cost (COGS)', 'Gross Profit', 'Margin %'];
        const byD = new Map<string, { bills: number; rev: number; cost: number }>();
        activeBills.forEach(b => {
          const cur = byD.get(b.date) || { bills: 0, rev: 0, cost: 0 };
          cur.bills += 1;
          cur.rev += b.netAmount;
          cur.cost += b.costTotal;
          byD.set(b.date, cur);
        });
        rawRows = Array.from(byD.entries())
          .sort((a, b) => b[0].localeCompare(a[0]))
          .map(([d, v]) => {
            const gp = v.rev - v.cost;
            return [d, v.bills, v.rev.toFixed(2), v.cost.toFixed(2), gp.toFixed(2), `${(v.rev > 0 ? (gp / v.rev) * 100 : 0).toFixed(1)}%`];
          });
        break;
      }

      case 'sodexho_statement': {
        headers = ['Date', 'Bill No', 'Shop', 'Customer', 'Mode / Slot', 'Digital / Voucher Amt', 'Net Bill'];
        rawRows = activeBills
          .filter(b => {
            const sp = getBillOriginalPaymentAttribution(b);
            return sp.upi + sp.card > 0;
          })
          .map(b => {
            const sp = getBillOriginalPaymentAttribution(b);
            return [b.date, b.billNo, b.shopName, b.customerName, b.upiLabel || b.paymentMode, (sp.card + sp.upi).toFixed(2), b.netAmount.toFixed(2)];
          });
        break;
      }

      /* ---------------------- 2. SALES RETURN ---------------------- */
      case 'sales_return_brief':
      case 'sales_return_full': {
        headers = effectiveSubId === 'sales_return_full'
          ? ['Date', 'Return No', 'Original Bill', 'Shop', 'Customer', 'Reason', 'Refund Amount']
          : ['Date', 'Return No', 'Original Bill', 'Customer', 'Refund Amount'];
        const returns = (store.salesReturns || []).filter(
          r => inRange(r.date) && (shopFilter === 'ALL' || r.shopId === shopFilter)
        );
        rawRows = returns.map(r =>
          effectiveSubId === 'sales_return_full'
            ? [r.date, r.returnNo, r.originalBillNo, r.shopName, r.customerName, r.reason || '-', r.amount.toFixed(2)]
            : [r.date, r.returnNo, r.originalBillNo, r.customerName, r.amount.toFixed(2)]
        );
        break;
      }

      /* ---------------------- 3. PURCHASE & RETURN ---------------------- */
      case 'purchase_brief':
      case 'purchase_full':
      case 'today_purchase': {
        const today = localTodayStr();
        const list = (store.purchases || []).filter(p =>
          (effectiveSubId === 'today_purchase' ? p.date.slice(0, 10) === today : inRange(p.date)) &&
          (shopFilter === 'ALL' || p.targetLocation === shopFilter || p.targetLocation === 'Central')
        );
        if (effectiveSubId === 'purchase_full') {
          headers = ['Date', 'Inv No', 'Supplier', 'Product', 'Pack', 'Count', 'Units/Pack', 'Total Units', 'Cost/Unit', 'Total Amt', 'Paid'];
          rawRows = list.map(p => [
            p.date, p.invoiceNo, p.vendorName, p.productName, p.packType, p.packCount, p.unitsPerPack,
            p.totalUnitsAdded, p.costPerUnit.toFixed(2), p.totalAmount.toFixed(2), p.paidAmount.toFixed(2)
          ]);
        } else {
          headers = ['Date', 'Invoice No', 'Supplier', 'Product', 'Location', 'Qty Added', 'Total Amt', 'Paid', 'Due'];
          rawRows = list.map(p => [
            p.date, p.invoiceNo, p.vendorName, p.productName, p.targetLocation, p.totalUnitsAdded,
            p.totalAmount.toFixed(2), p.paidAmount.toFixed(2), Math.max(0, p.totalAmount - p.paidAmount).toFixed(2)
          ]);
        }
        break;
      }

      case 'product_wise_purchase': {
        headers = ['Product Name', 'Invoices', 'Total Units Added', 'Avg Cost/Unit', 'Total Purchase Amt'];
        const byP = new Map<string, { name: string; count: number; units: number; total: number }>();
        (store.purchases || [])
          .filter(p => inRange(p.date) && (shopFilter === 'ALL' || p.targetLocation === shopFilter || p.targetLocation === 'Central'))
          .forEach(p => {
          const cur = byP.get(p.productId || p.productName) || { name: p.productName, count: 0, units: 0, total: 0 };
          cur.count += 1;
          cur.units += p.totalUnitsAdded || 0;
          cur.total += p.totalAmount || 0;
          byP.set(p.productId || p.productName, cur);
        });
        rawRows = Array.from(byP.values()).map(r => [
          r.name, r.count, r.units.toFixed(2), (r.units > 0 ? r.total / r.units : 0).toFixed(2), r.total.toFixed(2)
        ]);
        break;
      }

      case 'purchase_return':
      case 'purchase_return_brief':
      case 'purchase_return_full': {
        headers = effectiveSubId === 'purchase_return_full'
          ? ['Date', 'Return No', 'Original Inv', 'Supplier', 'Product', 'Qty', 'Amount', 'Reason']
          : ['Date', 'Return No', 'Original Inv', 'Supplier', 'Amount'];
        rawRows = (store.purchaseReturns || [])
          .filter(pr => inRange(pr.date))
          .map(pr =>
            effectiveSubId === 'purchase_return_full'
              ? [pr.date, pr.returnNo, pr.originalInvoiceNo, pr.vendorName, pr.productName, pr.qty, pr.amount.toFixed(2), pr.reason || '-']
              : [pr.date, pr.returnNo, pr.originalInvoiceNo, pr.vendorName, pr.amount.toFixed(2)]
          );
        break;
      }

      /* ---------------------- 4. STOCK REPORTS ---------------------- */
      case 'total_stock': {
        headers = ['Code', 'Product Name', 'Category', 'Unit', 'HQ Stock', 'All-Shop Stock', 'Total Stock', 'Cost Value', 'Retail Value'];
        rawRows = (store.products || []).map(p => {
          const allShop = Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
          const total = (p.centralStock || 0) + allShop;
          return [
            p.code, p.name, p.category, p.unit, (p.centralStock || 0).toFixed(2), allShop.toFixed(2),
            total.toFixed(2), (total * p.purchasePrice).toFixed(2), (total * p.rate).toFixed(2)
          ];
        });
        break;
      }

      case 'category_stock': {
        headers = ['Category', 'SKUs', 'HQ Stock', 'All-Shop Stock', 'Stock Cost Value', 'Retail Value'];
        const byCat = new Map<string, { skus: number; hq: number; shop: number; costVal: number; retVal: number }>();
        (store.products || []).forEach(p => {
          const allShop = Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
          const tot = (p.centralStock || 0) + allShop;
          const cur = byCat.get(p.category) || { skus: 0, hq: 0, shop: 0, costVal: 0, retVal: 0 };
          cur.skus += 1;
          cur.hq += p.centralStock || 0;
          cur.shop += allShop;
          cur.costVal += tot * p.purchasePrice;
          cur.retVal += tot * p.rate;
          byCat.set(p.category, cur);
        });
        rawRows = Array.from(byCat.entries()).map(([cat, v]) => [
          cat, v.skus, v.hq.toFixed(2), v.shop.toFixed(2), v.costVal.toFixed(2), v.retVal.toFixed(2)
        ]);
        break;
      }

      case 'productwise_stock': {
        const shops = store.shops || [];
        headers = ['Code', 'Product Name', 'HQ Stock', ...shops.map(s => `${s.code} Stock`), 'Total Stock'];
        rawRows = (store.products || []).map(p => {
          const shopCols = shops.map(s => Number(p.shopStocks?.[s.id] || 0).toFixed(2));
          const allShop = shops.reduce((sum, s) => sum + Number(p.shopStocks?.[s.id] || 0), 0);
          return [p.code, p.name, (p.centralStock || 0).toFixed(2), ...shopCols, ((p.centralStock || 0) + allShop).toFixed(2)];
        });
        break;
      }

      case 'fast_moving':
      case 'non_moving': {
        const qtyMap = new Map<string, number>();
        activeBills.forEach(b => (b.items || []).forEach(it => {
          qtyMap.set(it.productId, (qtyMap.get(it.productId) || 0) + (it.qty || 0));
        }));
        headers = ['Code', 'Product Name', 'Category', 'Period Qty Sold', 'Last Sold Days Ago', 'Total Stock'];
        const rows = (store.products || []).map(p => {
          const sold = qtyMap.get(p.id) || 0;
          const tot = (p.centralStock || 0) + Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
          return { p, sold, tot };
        });
        const sorted = effectiveSubId === 'fast_moving'
          ? rows.filter(r => r.sold > 0 || r.p.lastSoldDaysAgo <= 7).sort((a, b) => b.sold - a.sold)
          : rows.filter(r => r.sold === 0).sort((a, b) => b.p.lastSoldDaysAgo - a.p.lastSoldDaysAgo);
        rawRows = sorted.map(r => [r.p.code, r.p.name, r.p.category, r.sold.toFixed(2), r.p.lastSoldDaysAgo, r.tot.toFixed(2)]);
        break;
      }

      case 'reorder_report': {
        headers = ['Code', 'Product Name', 'Category', 'HQ Stock', 'All-Shop Stock', 'Reorder Level', 'Status'];
        rawRows = (store.products || [])
          .filter(p => {
            const allShop = Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
            return (p.centralStock || 0) <= p.lowStockThreshold || allShop <= p.lowStockThreshold;
          })
          .map(p => {
            const allShop = Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
            return [
              p.code, p.name, p.category, (p.centralStock || 0).toFixed(2), allShop.toFixed(2), p.lowStockThreshold,
              (p.centralStock + allShop) <= 0 ? 'OUT OF STOCK' : 'LOW STOCK'
            ];
          });
        break;
      }

      case 'tax_category_product': {
        headers = ['Tax Slab', 'Total GST %', 'Code', 'Product Name', 'HSN', 'MRP', 'Rate'];
        rawRows = (store.products || []).map(p => {
          const slab = p.taxSlabId ? taxSlabById.get(p.taxSlabId) : undefined;
          const pct = slab ? slab.cgst + slab.sgst + slab.cess : 0;
          return [slab?.name || 'Unclassified', slab ? `${pct}%` : 'Review Needed', p.code, p.name, p.hsnCode || '-', p.mrp.toFixed(2), p.rate.toFixed(2)];
        });
        break;
      }

      case 'supplierwise_stock': {
        headers = ['Supplier', 'Code', 'Product Name', 'Unit', 'Purchased Qty', 'HQ Stock', 'All-Shop Stock', 'Stock Value'];
        const lastVendorByProd = new Map<string, { vendor: string; purQty: number }>();
        (store.purchases || []).forEach(pur => {
          const cur = lastVendorByProd.get(pur.productId) || { vendor: pur.vendorName, purQty: 0 };
          cur.vendor = pur.vendorName || cur.vendor;
          cur.purQty += pur.totalUnitsAdded || 0;
          lastVendorByProd.set(pur.productId, cur);
        });
        rawRows = (store.products || []).map(p => {
          const meta = lastVendorByProd.get(p.id);
          const allShop = Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
          return [meta?.vendor || 'Direct / HQ', p.code, p.name, p.unit, (meta?.purQty || 0).toFixed(2), (p.centralStock || 0).toFixed(2), allShop.toFixed(2), ((p.centralStock + allShop) * p.purchasePrice).toFixed(2)];
        });
        break;
      }

      case 'product_ledger': {
        headers = ['Date', 'Type', 'Ref No', 'Code', 'Product', 'In Qty (+)', 'Out Qty (-)'];
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => {
          const prod = productById.get(p.productId);
          rawRows.push([p.date, 'PURCHASE', p.invoiceNo, prod?.code || '-', p.productName, p.totalUnitsAdded.toFixed(2), '0.00']);
        });
        (store.allocations || []).filter(a => inRange(a.date)).forEach(a => {
          const prod = productById.get(a.productId);
          rawRows.push([a.date, `ALLOC -> ${a.toShopName}`, a.id.slice(-6), prod?.code || '-', a.productName, a.qty.toFixed(2), a.qty.toFixed(2)]);
        });
        activeBills.forEach(b => (b.items || []).forEach(it => {
          rawRows.push([b.date, `SALE (${b.shopName})`, b.billNo, it.code, it.name, '0.00', Number((it.baseQtyDeducted ?? it.qty).toFixed(3))]);
        }));
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'stock_statement': {
        headers = ['Code', 'Product Name', 'Purchased (Period)', 'Sold (Period)', 'Closing HQ', 'Closing Shops', 'Closing Stock Value'];
        const purMap = new Map<string, number>();
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => purMap.set(p.productId, (purMap.get(p.productId) || 0) + p.totalUnitsAdded));
        const soldMap = new Map<string, number>();
        activeBills.forEach(b => (b.items || []).forEach(it => soldMap.set(it.productId, (soldMap.get(it.productId) || 0) + Number(it.baseQtyDeducted ?? it.qty))));
        rawRows = (store.products || []).map(p => {
          const allShop = Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
          return [p.code, p.name, (purMap.get(p.id) || 0).toFixed(2), (soldMap.get(p.id) || 0).toFixed(2), (p.centralStock || 0).toFixed(2), allShop.toFixed(2), ((p.centralStock + allShop) * (Number(p.purchasePrice) || 0)).toFixed(2)];
        });
        break;
      }

      case 'product_list': {
        headers = ['Code', 'Barcode', 'Product Name', 'Category', 'Unit', 'Purchase Rate', 'MRP', 'Retail Rate', 'Wholesale Rate', 'Branch Rate'];
        rawRows = (store.products || []).map(p => [
          p.code, p.barcode, p.name, p.category, `${p.unit}/${p.boxSize || 1}`, (Number(p.purchasePrice) || 0).toFixed(2), p.mrp.toFixed(2), p.rate.toFixed(2), p.wholesaleRate.toFixed(2), p.branchRate.toFixed(2)
        ]);
        break;
      }

      case 'category_reorder': {
        headers = ['Category', 'Total SKUs', 'Low / OOS SKUs', 'Current Total Stock', 'Reorder Needed Qty'];
        const byCR = new Map<string, { skus: number; low: number; stock: number; deficit: number }>();
        (store.products || []).forEach(p => {
          const allShop = Object.values(p.shopStocks || {}).reduce((s, qVal) => s + Number(qVal || 0), 0);
          const tot = (p.centralStock || 0) + allShop;
          const cur = byCR.get(p.category) || { skus: 0, low: 0, stock: 0, deficit: 0 };
          cur.skus += 1;
          cur.stock += tot;
          if (tot <= p.lowStockThreshold) {
            cur.low += 1;
            cur.deficit += Math.max(0, p.lowStockThreshold * 2 - tot);
          }
          byCR.set(p.category, cur);
        });
        rawRows = Array.from(byCR.entries()).map(([cat, v]) => [cat, v.skus, v.low, v.stock.toFixed(2), v.deficit.toFixed(2)]);
        break;
      }

      case 'stock_conversion_report': {
        headers = ['Date', 'Conv Code', 'From Code', 'From Product', 'From Qty', 'To Code', 'To Product', 'To Qty'];
        rawRows = (store.stockConversions || [])
          .filter(c => inRange(c.date))
          .map(c => [c.date, c.code, c.fromCode, c.fromName, c.fromQty.toFixed(2), c.toCode, c.toName, c.toQty.toFixed(2)]);
        break;
      }

      case 'stock_update_report': {
        headers = ['Date', 'Action', 'Ref', 'Product', 'Qty', 'Source -> Destination', 'Note'];
        (store.allocations || []).filter(a => inRange(a.date)).forEach(a => {
          rawRows.push([a.date, 'HQ Allocation', a.id.slice(-6), a.productName, a.qty.toFixed(2), `${a.fromLocation} -> ${a.toShopName}`, a.note || '-']);
        });
        (store.shopTransfers || []).filter(t => inRange(t.date)).forEach(t => {
          rawRows.push([t.date, `Shop Transfer (${t.status})`, t.transferNo, t.productName, t.qty.toFixed(2), `${t.fromShopName} -> ${t.toShopName}`, t.reason || '-']);
        });
        (store.warehouseTasks || []).filter(w => inRange(w.date)).forEach(w => {
          rawRows.push([w.date, w.type, w.taskNo, w.productName, w.qty.toFixed(2), `${w.fromBin} -> ${w.toBin}`, w.note || w.status]);
        });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      /* ---------------------- 5. CUSTOMER REPORTS ---------------------- */
      case 'customer_list':
      case 'customer_balance':
      case 'customer_areawise':
      case 'areawise_cust_list':
      case 'areawise_cust_bal':
      case 'customer_rewards': {
        const onlyBal = effectiveSubId === 'customer_balance' || effectiveSubId === 'areawise_cust_bal';
        const custs = (store.customers || [])
          .filter(c => (onlyBal ? (c.balance || 0) > 0 : true))
          .sort((a, b) => (effectiveSubId.startsWith('areawise') ? (a.area || '').localeCompare(b.area || '') : a.name.localeCompare(b.name)));
        headers = effectiveSubId.startsWith('areawise')
          ? ['Area', 'Code', 'Customer Name', 'Phone', 'Type', 'Credit Limit', 'Balance Due', 'Points']
          : ['Code', 'Customer Name', 'Phone', 'Area / City', 'Type', 'Credit Limit', 'Balance Due', 'Reward Points'];
        rawRows = custs.map(c =>
          effectiveSubId.startsWith('areawise')
            ? [c.area || 'General', c.code, c.name, c.phone1 || '-', c.customerType || 'Retail', (c.creditLimit || 0).toFixed(2), (c.balance || 0).toFixed(2), c.points || 0]
            : [c.code, c.name, c.phone1 || '-', c.area || '-', c.customerType || 'Retail', (c.creditLimit || 0).toFixed(2), (c.balance || 0).toFixed(2), c.points || 0]
        );
        break;
      }

      case 'reward_points_history': {
        const ratePer100 = store.loyaltyEarnPer100 ?? 1;
        headers = ['Date', 'Bill No', 'Cust Code', 'Customer Name', 'Bill Net Amt', 'Est. Points Earned', 'Current Balance Points'];
        const custByCode = new Map((store.customers || []).map(c => [c.code.toUpperCase(), c]));
        rawRows = activeBills
          .filter(b => b.customerCode && b.customerCode.toUpperCase() !== 'F1')
          .map(b => {
            const cust = custByCode.get((b.customerCode || '').toUpperCase());
            const ptsEarned = Math.floor((b.netAmount / 100) * ratePer100);
            return [b.date, b.billNo, b.customerCode, b.customerName, b.netAmount.toFixed(2), ptsEarned, cust?.points || 0];
          });
        break;
      }

      case 'customer_ledger': {
        headers = ['Date', 'Ref No', 'Customer', 'Particulars', 'Debit (Bill)', 'Credit (Paid)'];
        activeBills.forEach(b => {
          const attr = getBillOriginalPaymentAttribution(b);
          const upfrontPaid = Number((attr.cash + attr.upi + attr.card + attr.unattributedPaid).toFixed(2));
          rawRows.push([b.date, b.billNo, b.customerName, `Sales (${b.paymentMode})`, b.netAmount.toFixed(2), upfrontPaid.toFixed(2)]);
        });
        (store.customerPayments || [])
          .filter(cp => inRange(cp.date) && inPaymentShop(cp) && cp.receiptPhase !== 'UPFRONT')
          .forEach(cp => {
            rawRows.push([cp.date, cp.billNo || 'RECEIPT', cp.customerName, `Receipt (${cp.method})`, '0.00', cp.amount.toFixed(2)]);
          });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'receipt_details': {
        headers = ['Date', 'Time', 'Customer Code', 'Customer Name', 'Bill Ref', 'Method', 'Amount', 'Balance After'];
        rawRows = (store.customerPayments || [])
          .filter(cp => inRange(cp.date) && inPaymentShop(cp) && cp.receiptPhase !== 'UPFRONT')
          .map(cp => [cp.date, cp.time, cp.customerCode, cp.customerName, cp.billNo, cp.method, cp.amount.toFixed(2), cp.balanceAfter.toFixed(2)]);
        break;
      }

      case 'non_visited_customers': {
        const visitedCodes = new Set(activeBills.map(b => (b.customerCode || '').toUpperCase()));
        const visitedNames = new Set(activeBills.map(b => b.customerName.toUpperCase()));
        headers = ['Code', 'Customer Name', 'Phone', 'Last Balance', 'Points'];
        rawRows = (store.customers || [])
          .filter(c => !visitedCodes.has(c.code.toUpperCase()) && !visitedNames.has(c.name.toUpperCase()))
          .map(c => [c.code, c.name, c.phone1 || '-', (c.balance || 0).toFixed(2), c.points || 0]);
        break;
      }

      /* ---------------------- 6. SUPPLIER REPORTS ---------------------- */
      case 'supplier_list':
      case 'supplier_balance': {
        headers = ['Code', 'Supplier Name', 'Phone', 'Category', 'Total Purchased', 'Total Paid', 'Balance Due'];
        const list = (store.vendors || []).filter(v =>
          effectiveSubId === 'supplier_balance' ? v.balanceDue > 0 : true
        );
        rawRows = list
          .sort((a, b) => b.balanceDue - a.balanceDue)
          .map(v => [v.code, v.name, v.phone || '-', v.category, v.totalPurchased.toFixed(2), v.totalPaid.toFixed(2), v.balanceDue.toFixed(2)]);
        break;
      }

      case 'supplier_ledger': {
        headers = ['Date', 'Ref No', 'Supplier', 'Particulars', 'Purchase (Cr)', 'Payment / Return (Dr)'];
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => {
          rawRows.push([p.date, p.invoiceNo, p.vendorName, `Purchase: ${p.productName}`, p.totalAmount.toFixed(2), p.paidAmount.toFixed(2)]);
        });
        (store.vendorPayments || []).filter(vp => inRange(vp.date)).forEach(vp => {
          rawRows.push([vp.date, vp.id.slice(-6), vp.vendorName, `Payment (${vp.method})`, '0.00', vp.amount.toFixed(2)]);
        });
        (store.purchaseReturns || []).filter(pr => inRange(pr.date)).forEach(pr => {
          rawRows.push([pr.date, pr.returnNo, pr.vendorName, `Purchase Return: ${pr.productName}`, '0.00', pr.amount.toFixed(2)]);
        });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      /* ---------------------- 7. ACCOUNTS & GST REPORTS ---------------------- */
      case 'profit_brief':
      case 'profit_full': {
        headers = ['Date', 'Bill No', 'Shop', 'Customer', 'Net Sales', 'Cost (COGS)', 'Gross Profit', 'Margin %'];
        rawRows = activeBills.map(b => {
          const ct = Number(b.costTotal) || 0;
          const gp = b.netAmount - ct;
          const pct = b.netAmount > 0 ? (gp / b.netAmount) * 100 : 0;
          return [b.date, b.billNo, b.shopName, b.customerName, b.netAmount.toFixed(2), ct.toFixed(2), gp.toFixed(2), `${pct.toFixed(1)}%`];
        });
        const totRev = activeBills.reduce((s, b) => s + b.netAmount, 0);
        const totCost = activeBills.reduce((s, b) => s + (Number(b.costTotal) || 0), 0);
        const totExp = (store.expenses || [])
          .filter(e => inRange(e.date) && inShop(e.shopId))
          .reduce((s, e) => s + e.amount, 0);
        totalsRow = ['SUMMARY', `Expenses: ${formatINR(totExp)}`, 'Net Operating Profit:', formatINR(totRev - totCost - totExp), totRev.toFixed(2), totCost.toFixed(2), (totRev - totCost).toFixed(2), totRev > 0 ? `${(((totRev - totCost) / totRev) * 100).toFixed(1)}%` : '0%'];
        break;
      }

      case 'category_profit': {
        headers = ['Category', 'Revenue', 'COGS', 'Gross Profit', 'Margin %'];
        const byC = new Map<string, { rev: number; cost: number }>();
        activeBills.forEach(b => {
          if (b.items && b.items.length > 0) {
            b.items.forEach(it => {
              const cat = productById.get(it.productId)?.category || b.categorySummary || 'General';
              const cur = byC.get(cat) || { rev: 0, cost: 0 };
              cur.rev += it.total;
              cur.cost += (it.cost || 0) * it.qty;
              byC.set(cat, cur);
            });
          } else {
            const cat = b.categorySummary || 'General';
            const cur = byC.get(cat) || { rev: 0, cost: 0 };
            cur.rev += b.netAmount;
            cur.cost += b.costTotal;
            byC.set(cat, cur);
          }
        });
        rawRows = Array.from(byC.entries()).map(([cat, v]) => {
          const gp = v.rev - v.cost;
          return [cat, v.rev.toFixed(2), v.cost.toFixed(2), gp.toFixed(2), `${(v.rev > 0 ? (gp / v.rev) * 100 : 0).toFixed(1)}%`];
        });
        break;
      }

      case 'day_book': {
        headers = ['Date', 'Type', 'Ref No', 'Particulars', 'Inflow (Cr)', 'Outflow (Dr)'];
        activeBills.forEach(b => {
          const attr = getBillOriginalPaymentAttribution(b);
          const upfrontCollected = Number((attr.cash + attr.upi + attr.card + attr.unattributedPaid).toFixed(2));
          if (upfrontCollected > 0) rawRows.push([b.date, 'SALES', b.billNo, `${b.shopName} — ${b.customerName}`, upfrontCollected.toFixed(2), '0.00']);
        });
        (store.customerPayments || [])
          .filter(c => inRange(c.date) && inPaymentShop(c) && c.receiptPhase !== 'UPFRONT')
          .forEach(c => rawRows.push([c.date, 'RECEIPT', c.billNo, `${c.customerName} (${c.method})`, c.amount.toFixed(2), '0.00']));
        (store.expenses || []).filter(e => inRange(e.date) && inShop(e.shopId)).forEach(e => rawRows.push([e.date, 'EXPENSE', e.category, e.title, '0.00', e.amount.toFixed(2)]));
        (store.vendorPayments || []).filter(v => inRange(v.date)).forEach(v => rawRows.push([v.date, 'SUPPLIER PAY', v.method, v.vendorName, '0.00', v.amount.toFixed(2)]));
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'cash_book': {
        headers = ['Date', 'Voucher / Bill', 'Particulars', 'Cash In (+)', 'Cash Out (-)'];
        activeBills.forEach(b => {
          const cash = getBillOriginalPaymentAttribution(b).cash;
          if (cash > 0) rawRows.push([b.date, b.billNo, `Cash Sale — ${b.customerName}`, cash.toFixed(2), '0.00']);
        });
        (store.customerPayments || [])
          .filter(c => inRange(c.date) && inPaymentShop(c) && c.method === 'CASH' && c.receiptPhase !== 'UPFRONT')
          .forEach(c => {
            rawRows.push([c.date, c.billNo, `Udhar Receipt — ${c.customerName}`, c.amount.toFixed(2), '0.00']);
          });
        (store.expenses || []).filter(e => inRange(e.date) && inShop(e.shopId)).forEach(e => {
          rawRows.push([e.date, 'EXP', e.title, '0.00', e.amount.toFixed(2)]);
        });
        (store.vendorPayments || []).filter(v => inRange(v.date) && v.method === 'CASH').forEach(v => {
          rawRows.push([v.date, 'VP', `Vendor Pay — ${v.vendorName}`, '0.00', v.amount.toFixed(2)]);
        });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'output_tax_gstr1': {
        headers = ['GST Rate %', 'Taxable Value', 'CGST', 'SGST', 'CESS', 'Total Output Tax', 'Invoice Total'];
        const byGst = new Map<string, { taxable: number; cgst: number; sgst: number; cess: number; total: number }>();
        activeBills.forEach(b => {
          const items = b.items || [];
          const grossSum = items.reduce((s, it) => s + Math.max(0, Number(it.total) || 0), 0);
          const totalDisc = Math.min(grossSum, Math.max(0, Number(b.discountAmount || 0) + Number(b.pointsRedeemed || 0)));
          const discRatio = grossSum > 0.0001 ? Math.max(0, (grossSum - totalDisc) / grossSum) : 1;
          items.forEach(it => {
            const adjTotal = Number((it.total * discRatio).toFixed(2));
            if (b.isGstBill === false || it.taxClassification === 'NON_GST') {
              const cur = byGst.get('Non-GST') || { taxable: 0, cgst: 0, sgst: 0, cess: 0, total: 0 };
              cur.taxable += adjTotal;
              cur.total += adjTotal;
              byGst.set('Non-GST', cur);
              return;
            }
            const hasRecorded =
              typeof it.cgstAmount === 'number' ||
              typeof it.sgstAmount === 'number' ||
              typeof it.cessAmount === 'number' ||
              typeof it.taxPercent === 'number' ||
              typeof it.cgstRate === 'number' ||
              typeof it.sgstRate === 'number' ||
              Boolean(it.taxClassification && it.taxClassification !== 'UNCLASSIFIED');
            if (!hasRecorded) {
              const cur = byGst.get('Unattributed (Legacy)') || { taxable: 0, cgst: 0, sgst: 0, cess: 0, total: 0 };
              cur.taxable += adjTotal;
              cur.total += adjTotal;
              byGst.set('Unattributed (Legacy)', cur);
              return;
            }
            const cgPct = typeof it.cgstRate === 'number' ? it.cgstRate : (Number(it.taxPercent || 0) / 2);
            const sgPct = typeof it.sgstRate === 'number' ? it.sgstRate : (Number(it.taxPercent || 0) / 2);
            const cessPct = typeof it.cessRate === 'number' ? it.cessRate : Number(it.cessPercent || 0);
            const totalPct = cgPct + sgPct + cessPct;
            const key = it.taxClassification === 'NIL_RATED'
              ? 'Nil Rated (0%)'
              : it.taxClassification === 'ZERO_RATED'
              ? 'Zero Rated (0%)'
              : it.taxClassification === 'EXEMPT'
              ? 'Exempt (0%)'
              : totalPct === 0
              ? 'Unattributed (Legacy)'
              : `${totalPct}%`;
            const denom = 100 + totalPct;
            const cg = typeof it.cgstAmount === 'number' ? it.cgstAmount : (totalPct > 0 ? (adjTotal * cgPct) / denom : 0);
            const sg = typeof it.sgstAmount === 'number' ? it.sgstAmount : (totalPct > 0 ? (adjTotal * sgPct) / denom : 0);
            const cs = typeof it.cessAmount === 'number' ? it.cessAmount : (cessPct > 0 ? (adjTotal * cessPct) / denom : 0);
            const cur = byGst.get(key) || { taxable: 0, cgst: 0, sgst: 0, cess: 0, total: 0 };
            cur.taxable += Math.max(0, adjTotal - cg - sg - cs);
            cur.cgst += cg;
            cur.sgst += sg;
            cur.cess += cs;
            cur.total += adjTotal;
            byGst.set(key, cur);
          });
        });
        rawRows = Array.from(byGst.entries()).map(([k, v]) => [
          k, v.taxable.toFixed(2), v.cgst.toFixed(2), v.sgst.toFixed(2), v.cess.toFixed(2), (v.cgst + v.sgst + v.cess).toFixed(2), v.total.toFixed(2)
        ]);
        break;
      }

      case 'input_tax_gstr2': {
        headers = ['GST Rate %', 'Purchases Count', 'Taxable Value', 'Input CGST', 'Input SGST', 'Total Input Tax'];
        const byGst = new Map<string, { count: number; taxable: number; cgst: number; sgst: number }>();
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => {
          const pur = p as unknown as { taxAmount?: number; cgstAmount?: number; sgstAmount?: number; cessAmount?: number; taxPercent?: number };
          const hasRecorded = typeof pur.taxAmount === 'number' || typeof pur.cgstAmount === 'number' || typeof pur.sgstAmount === 'number';
          const taxTotal = hasRecorded
            ? Math.max(0, typeof pur.taxAmount === 'number' ? pur.taxAmount : (Number(pur.cgstAmount || 0) + Number(pur.sgstAmount || 0) + Number(pur.cessAmount || 0)))
            : 0;
          const cg = typeof pur.cgstAmount === 'number' ? pur.cgstAmount : taxTotal / 2;
          const sg = typeof pur.sgstAmount === 'number' ? pur.sgstAmount : (taxTotal - cg);
          const key = !hasRecorded
            ? 'Unattributed (No Historical Tax)'
            : typeof pur.taxPercent === 'number'
            ? `${pur.taxPercent}%`
            : (taxTotal === 0 ? 'Exempt (0%)' : 'Recorded Tax');
          const cur = byGst.get(key) || { count: 0, taxable: 0, cgst: 0, sgst: 0 };
          cur.count += 1;
          cur.taxable += Math.max(0, p.totalAmount - taxTotal);
          cur.cgst += cg;
          cur.sgst += sg;
          byGst.set(key, cur);
        });
        rawRows = Array.from(byGst.entries()).map(([k, v]) => [
          k, v.count, v.taxable.toFixed(2), v.cgst.toFixed(2), v.sgst.toFixed(2), (v.cgst + v.sgst).toFixed(2)
        ]);
        break;
      }

      case 'bank_book': {
        headers = ['Date', 'Ref No', 'Mode', 'Particulars', 'Bank In (+)', 'Bank Out (-)'];
        activeBills.forEach(b => {
          const sp = getBillOriginalPaymentAttribution(b);
          const digital = sp.upi + sp.card;
          if (digital > 0) rawRows.push([b.date, b.billNo, b.upiLabel || b.paymentMode, `${b.shopName} — ${b.customerName}`, digital.toFixed(2), '0.00']);
        });
        (store.customerPayments || [])
          .filter(c => inRange(c.date) && inPaymentShop(c) && c.method !== 'CASH' && c.receiptPhase !== 'UPFRONT')
          .forEach(c => {
            rawRows.push([c.date, c.billNo, c.method, `Receipt — ${c.customerName}`, c.amount.toFixed(2), '0.00']);
          });
        (store.vendorPayments || []).filter(v => inRange(v.date) && v.method !== 'CASH').forEach(v => {
          rawRows.push([v.date, v.id.slice(-6), v.method, `Supplier Pay — ${v.vendorName}`, '0.00', v.amount.toFixed(2)]);
        });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'ledger_transactions': {
        headers = ['Date', 'Voucher No', 'Type', 'Debit Ledger', 'Credit Ledger', 'Amount', 'Cheque / Ref', 'Note'];
        (store.vouchers || []).filter(v => inRange(v.date)).forEach(v => {
          rawRows.push([v.date, v.voucherNo, v.type, v.debitLedger, v.creditLedger, v.amount.toFixed(2), v.chequeNo || '-', v.note || '-']);
        });
        (store.expenses || [])
          .filter(e => inRange(e.date) && inShop(e.shopId) && !String(e.id || '').startsWith('vexp-'))
          .forEach(e => {
            rawRows.push([e.date, e.id.slice(-6), 'Expense', e.category, 'Cash In Hand', e.amount.toFixed(2), '-', e.title]);
          });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'cheque_details': {
        headers = ['Date', 'Ref / Voucher No', 'Type', 'Party / Ledger', 'Cheque / Ref No', 'Amount', 'Note'];
        (store.vouchers || [])
          .filter(v => inRange(v.date) && (!!v.chequeNo || /bank/i.test(v.creditLedger) || /bank/i.test(v.debitLedger)))
          .forEach(v => {
            rawRows.push([v.date, v.voucherNo, v.type, `${v.debitLedger} / ${v.creditLedger}`, v.chequeNo || 'BANK-REF', v.amount.toFixed(2), v.note || '-']);
          });
        (store.vendorPayments || [])
          .filter(v => inRange(v.date) && v.method === 'BANK')
          .forEach(v => {
            rawRows.push([v.date, v.id.slice(-6), 'Supplier Bank Pay', v.vendorName, v.note || 'BANK', v.amount.toFixed(2), '-']);
          });
        break;
      }

      case 'output_tax_elaborate':
      case 'gstr_1': {
        headers = ['Date', 'Bill No', 'Customer', 'HSN', 'Item', 'GST %', 'Taxable', 'CGST', 'SGST', 'CESS', 'Invoice Total'];
        activeBills.forEach(b => {
          const items = b.items || [];
          const grossSum = items.reduce((s, it) => s + Math.max(0, Number(it.total) || 0), 0);
          const totalDisc = Math.min(grossSum, Math.max(0, Number(b.discountAmount || 0) + Number(b.pointsRedeemed || 0)));
          const discRatio = grossSum > 0.0001 ? Math.max(0, (grossSum - totalDisc) / grossSum) : 1;
          items.forEach(it => {
            const prod = productById.get(it.productId);
            const adjTotal = Number((it.total * discRatio).toFixed(2));
            if (b.isGstBill === false || it.taxClassification === 'NON_GST') {
              rawRows.push([b.date, b.billNo, b.customerName, it.hsnCode || prod?.hsnCode || '-', it.name, 'Non-GST', adjTotal.toFixed(2), '0.00', '0.00', '0.00', adjTotal.toFixed(2)]);
              return;
            }
            const hasRecorded =
              typeof it.cgstAmount === 'number' ||
              typeof it.sgstAmount === 'number' ||
              typeof it.cessAmount === 'number' ||
              typeof it.taxPercent === 'number' ||
              typeof it.cgstRate === 'number' ||
              typeof it.sgstRate === 'number' ||
              Boolean(it.taxClassification && it.taxClassification !== 'UNCLASSIFIED');
            if (!hasRecorded) {
              rawRows.push([b.date, b.billNo, b.customerName, it.hsnCode || prod?.hsnCode || '-', it.name, 'Unattributed', adjTotal.toFixed(2), '0.00', '0.00', '0.00', adjTotal.toFixed(2)]);
              return;
            }
            const cgPct = typeof it.cgstRate === 'number' ? it.cgstRate : (Number(it.taxPercent || 0) / 2);
            const sgPct = typeof it.sgstRate === 'number' ? it.sgstRate : (Number(it.taxPercent || 0) / 2);
            const cessPct = typeof it.cessRate === 'number' ? it.cessRate : Number(it.cessPercent || 0);
            const totalPct = cgPct + sgPct + cessPct;
            const denom = 100 + totalPct;
            const cg = typeof it.cgstAmount === 'number' ? it.cgstAmount : (totalPct > 0 ? (adjTotal * cgPct) / denom : 0);
            const sg = typeof it.sgstAmount === 'number' ? it.sgstAmount : (totalPct > 0 ? (adjTotal * sgPct) / denom : 0);
            const cs = typeof it.cessAmount === 'number' ? it.cessAmount : (cessPct > 0 ? (adjTotal * cessPct) / denom : 0);
            const rateLabel = it.taxClassification === 'NIL_RATED'
              ? 'Nil Rated'
              : it.taxClassification === 'ZERO_RATED'
              ? 'Zero Rated'
              : it.taxClassification === 'EXEMPT'
              ? 'Exempt'
              : totalPct === 0
              ? 'Unattributed'
              : `${totalPct}%`;
            rawRows.push([b.date, b.billNo, b.customerName, it.hsnCode || prod?.hsnCode || '-', it.name, rateLabel, Math.max(0, adjTotal - cg - sg - cs).toFixed(2), cg.toFixed(2), sg.toFixed(2), cs.toFixed(2), adjTotal.toFixed(2)]);
          });
        });
        break;
      }

      case 'input_tax_elaborate':
      case 'gstr_2': {
        headers = ['Date', 'Invoice No', 'Supplier', 'Product', 'GST %', 'Taxable Value', 'Input CGST', 'Input SGST', 'Total Amt'];
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => {
          const pur = p as unknown as { taxAmount?: number; cgstAmount?: number; sgstAmount?: number; cessAmount?: number; taxPercent?: number };
          const hasRecorded = typeof pur.taxAmount === 'number' || typeof pur.cgstAmount === 'number' || typeof pur.sgstAmount === 'number';
          const taxTotal = hasRecorded
            ? Math.max(0, typeof pur.taxAmount === 'number' ? pur.taxAmount : (Number(pur.cgstAmount || 0) + Number(pur.sgstAmount || 0) + Number(pur.cessAmount || 0)))
            : 0;
          const cg = typeof pur.cgstAmount === 'number' ? pur.cgstAmount : taxTotal / 2;
          const sg = typeof pur.sgstAmount === 'number' ? pur.sgstAmount : (taxTotal - cg);
          const pctLabel = !hasRecorded
            ? 'Unattributed'
            : typeof pur.taxPercent === 'number'
            ? `${pur.taxPercent}%`
            : 'Recorded';
          rawRows.push([p.date, p.invoiceNo, p.vendorName, p.productName, pctLabel, Math.max(0, p.totalAmount - taxTotal).toFixed(2), cg.toFixed(2), sg.toFixed(2), p.totalAmount.toFixed(2)]);
        });
        break;
      }

      case 'vat_report': {
        headers = ['Tax Slab', 'Output Taxable', 'Output Tax', 'Input Taxable', 'Input Tax', 'Net Tax Liability'];
        const summary = new Map<string, { outTaxable: number; outTax: number; inTaxable: number; inTax: number }>();
        activeBills.forEach(b => {
          const items = b.items || [];
          const grossSum = items.reduce((s, it) => s + Math.max(0, Number(it.total) || 0), 0);
          const totalDisc = Math.min(grossSum, Math.max(0, Number(b.discountAmount || 0) + Number(b.pointsRedeemed || 0)));
          const discRatio = grossSum > 0.0001 ? Math.max(0, (grossSum - totalDisc) / grossSum) : 1;
          items.forEach(it => {
            const adjTotal = Number((it.total * discRatio).toFixed(2));
            const hasRecorded =
              typeof it.cgstAmount === 'number' ||
              typeof it.sgstAmount === 'number' ||
              typeof it.cessAmount === 'number' ||
              typeof it.taxPercent === 'number' ||
              typeof it.cgstRate === 'number' ||
              typeof it.sgstRate === 'number' ||
              Boolean(it.taxClassification && it.taxClassification !== 'UNCLASSIFIED');
            const label = b.isGstBill === false || it.taxClassification === 'NON_GST'
              ? 'Non-GST'
              : !hasRecorded || (!it.taxClassification && Number(it.taxRate ?? ((it.taxPercent || 0) + (it.cessPercent || 0))) <= 0)
              ? 'Unattributed (Legacy)'
              : it.taxClassification === 'NIL_RATED'
              ? 'Nil Rated (0%)'
              : it.taxClassification === 'ZERO_RATED'
              ? 'Zero Rated (0%)'
              : it.taxClassification === 'EXEMPT'
              ? 'Exempt (0%)'
              : `GST ${Number(it.taxRate ?? ((it.taxPercent || 0) + (it.cessPercent || 0)))}%`;
            const pct = b.isGstBill === false || !hasRecorded
              ? 0
              : Number(it.taxRate ?? ((it.taxPercent || 0) + (it.cessPercent || 0)));
            const recordedTax = (typeof it.cgstAmount === 'number' || typeof it.sgstAmount === 'number' || typeof it.cessAmount === 'number')
              ? Number(it.cgstAmount || 0) + Number(it.sgstAmount || 0) + Number(it.cessAmount || 0)
              : (pct > 0 ? (adjTotal * pct) / (100 + pct) : 0);
            const taxTotal = b.isGstBill === false ? 0 : recordedTax;
            const cur = summary.get(label) || { outTaxable: 0, outTax: 0, inTaxable: 0, inTax: 0 };
            cur.outTaxable += Math.max(0, adjTotal - taxTotal);
            cur.outTax += taxTotal;
            summary.set(label, cur);
          });
        });
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => {
          const pur = p as unknown as { taxAmount?: number; cgstAmount?: number; sgstAmount?: number; cessAmount?: number; taxPercent?: number };
          const hasRecorded = typeof pur.taxAmount === 'number' || typeof pur.cgstAmount === 'number' || typeof pur.sgstAmount === 'number';
          const label = !hasRecorded
            ? 'Unattributed (Legacy)'
            : typeof pur.taxPercent === 'number'
            ? `GST ${pur.taxPercent}%`
            : 'Recorded Input Tax';
          const taxTotal = hasRecorded
            ? Math.max(0, typeof pur.taxAmount === 'number' ? pur.taxAmount : (Number(pur.cgstAmount || 0) + Number(pur.sgstAmount || 0) + Number(pur.cessAmount || 0)))
            : 0;
          const cur = summary.get(label) || { outTaxable: 0, outTax: 0, inTaxable: 0, inTax: 0 };
          cur.inTaxable += Math.max(0, p.totalAmount - taxTotal);
          cur.inTax += taxTotal;
          summary.set(label, cur);
        });
        rawRows = Array.from(summary.entries()).map(([k, v]) => [
          k, v.outTaxable.toFixed(2), v.outTax.toFixed(2), v.inTaxable.toFixed(2), v.inTax.toFixed(2), (v.outTax - v.inTax).toFixed(2)
        ]);
        break;
      }

      case 'trial_balance': {
        headers = ['Code', 'Ledger Account', 'Group', 'Debit Balance', 'Credit Balance'];
        (store.ledgers || []).forEach(l => {
          const isDr = l.type !== 'Credit';
          rawRows.push([l.code, l.name, l.groupName, isDr ? Number(l.openingValue || 0).toFixed(2) : '0.00', !isDr ? Number(l.openingValue || 0).toFixed(2) : '0.00']);
        });
        const totalSales = activeBills.reduce((s, b) => s + b.netAmount, 0);
        const totalPurchases = (store.purchases || [])
          .filter(p => inRange(p.date) && (shopFilter === 'ALL' || p.targetLocation === shopFilter))
          .reduce((s, p) => s + p.totalAmount, 0);
        const totalExp = (store.expenses || []).filter(e => inRange(e.date) && inShop(e.shopId)).reduce((s, e) => s + e.amount, 0);
        rawRows.push(['SYS-S', 'SALES ACCOUNT (PERIOD)', 'INCOME', '0.00', totalSales.toFixed(2)]);
        rawRows.push(['SYS-P', 'PURCHASE ACCOUNT (PERIOD)', 'EXPENSES', totalPurchases.toFixed(2), '0.00']);
        rawRows.push(['SYS-E', 'OPERATING EXPENSES (PERIOD)', 'EXPENSES', totalExp.toFixed(2), '0.00']);
        break;
      }

      case 'ratewise_sales': {
        headers = ['Sale Tier / Rate Type', 'Bills Count', 'Qty Sold', 'Gross Revenue', 'Discount', 'Net Sales'];
        const byRateType = new Map<string, { bills: number; qty: number; gross: number; disc: number; net: number }>();
        activeBills.forEach(b => {
          const tier = b.saleType || 'Retail';
          const cur = byRateType.get(tier) || { bills: 0, qty: 0, gross: 0, disc: 0, net: 0 };
          cur.bills += 1;
          cur.qty += b.totalQty || 0;
          cur.gross += b.grossAmount || b.netAmount;
          cur.disc += b.discountAmount || 0;
          cur.net += b.netAmount;
          byRateType.set(tier, cur);
        });
        rawRows = Array.from(byRateType.entries()).map(([k, v]) => [k, v.bills, v.qty.toFixed(2), v.gross.toFixed(2), v.disc.toFixed(2), v.net.toFixed(2)]);
        break;
      }

      default:
        break;
    }

    const filteredRows = rawRows.filter(matchesQ);
    return { headers, rows: filteredRows, totalsRow };
  }, [store, effectiveSubId, startDate, endDate, shopFilter, searchText]);

  const hiddenCols = hiddenColsByReport[effectiveSubId] || [];
  const visibleTableData = useMemo(
    () =>
      filterReportColumns(
        tableData.headers,
        tableData.rows,
        hiddenCols,
        reportSettings.showTotals ? tableData.totalsRow : undefined
      ),
    [tableData, hiddenCols, reportSettings.showTotals]
  );

  const toggleColumnVisibility = (colIdx: number) => {
    setHiddenColsByReport(prev => {
      const current = prev[effectiveSubId] || [];
      if (current.includes(colIdx)) {
        return { ...prev, [effectiveSubId]: current.filter(i => i !== colIdx) };
      }
      if (current.length + 1 >= tableData.headers.length) {
        return prev; // Keep at least 1 visible column
      }
      return { ...prev, [effectiveSubId]: [...current, colIdx] };
    });
  };

  const updateReportSettings = (patch: Partial<ReportSettingsConfig>) => {
    setReportSettings(prev => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(REPORT_SETTINGS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };

  const currentSubLabel = useMemo(() => {
    for (const g of REPORT_GROUPS) {
      const f = g.items.find(i => i.id === effectiveSubId || i.id === subId);
      if (f) return isEnglish ? f.labelEn : f.labelTa;
    }
    return isEnglish ? 'Reports' : 'அறிக்கைகள்';
  }, [effectiveSubId, subId, isEnglish]);

  return (
    <div className="win-child-window" style={{ width: '94vw', maxWidth: 1120, height: '86vh', maxHeight: 720, margin: 'auto', display: 'flex', flexDirection: 'column' }}>
      <style>{`@media print { @page { size: ${
        reportSettings.paperSize === 'A4 Landscape'
          ? 'A4 landscape'
          : reportSettings.paperSize === 'A4 Portrait'
            ? 'A4 portrait'
            : reportSettings.paperSize === 'Legal'
              ? 'legal landscape'
              : '80mm auto'
      }; margin: 8mm; } }`}</style>
      <div className="print-only-header" style={{ display: 'none', padding: '4px 0 8px', borderBottom: '2px solid #000', marginBottom: 8 }}>
        {reportSettings.printHeader && (
          <div style={{ fontSize: 16, fontWeight: 'bold', color: '#000' }}>
            {store.company?.name || 'BARAKAH BEPAAR'}
            {store.company?.gstin ? ` · GSTIN: ${store.company.gstin}` : ''}
          </div>
        )}
        <div style={{ fontSize: 12, fontWeight: 'bold', marginTop: 2 }}>
          {currentSubLabel} ({startDate} → {endDate})
        </div>
      </div>
      <div className="win-child-titlebar no-print">
        <span>{isEnglish ? `REPORT PRINTING INFORMATION — ${currentSubLabel}` : `அறிக்கைகள் — ${currentSubLabel}`}</span>
        <button type="button" className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      {/* Top Header + Action Toolbar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 12px', background: '#ECE9D8', borderBottom: '1px solid #9CA3AF' }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 'bold', color: '#CC0000' }}>{currentSubLabel.toUpperCase()}</div>
          <div style={{ fontSize: 10.5, color: '#374151', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span>{startDate} → {endDate} · {visibleTableData.rows.length} {isEnglish ? 'records' : 'பதிவுகள்'}</span>
            <button
              type="button"
              onClick={() => setShowReportSettings(true)}
              style={{ border: 'none', background: 'transparent', color: '#B91C1C', fontWeight: 'bold', fontSize: 11, cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
            >
              CTRL + R - REPORT SETTINGS
            </button>
            {hiddenCols.length > 0 && (
              <button
                type="button"
                onClick={() => setHiddenColsByReport(prev => ({ ...prev, [effectiveSubId]: [] }))}
                style={{ border: '1px solid #92400E', background: '#FEF3C7', color: '#92400E', fontWeight: 'bold', fontSize: 10, padding: '1px 6px', cursor: 'pointer' }}
              >
                {isEnglish ? `Show All Columns (${hiddenCols.length} hidden)` : `அனைத்து நெடுவரிசை (${hiddenCols.length})`}
              </button>
            )}
          </div>
        </div>
        <div className="action-buttons-box">
          <div className="action-btn" onClick={() => setStore(loadAdminStore())} title="Refresh / View">
            <span style={{ fontSize: 14 }}>🔍</span>
            <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'View' : 'பார்'}</span>
          </div>
          <div className="action-btn" onClick={() => exportRowsToCSV(`${effectiveSubId}_${startDate}_to_${endDate}.csv`, visibleTableData.headers, visibleTableData.rows)} title="Export CSV / Excel">
            <span style={{ fontSize: 14 }}>📊</span>
            <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Excel' : 'எக்செல்'}</span>
          </div>
          <div className="action-btn" onClick={() => window.print()} title="Print Report">
            <span style={{ fontSize: 14 }}>🖨</span>
            <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Print' : 'அச்சிடு'}</span>
          </div>
          <div className="action-btn" onClick={onClose} title="Close (ESC)">
            <span style={{ fontSize: 14, color: '#B91C1C' }}>▲</span>
            <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'Close' : 'முற்றும்'}</span>
          </div>
        </div>
      </div>

      {/* Group Tabs (8 Vanigam Report Categories filtered by RBAC) */}
      <div className="win-tabs-container no-print" style={{ background: '#ECE9D8', paddingTop: 4 }}>
        {visibleGroups.map(g => (
          <div
            key={g.id}
            className={`win-tab ${groupId === g.id ? 'active' : ''}`}
            style={{ color: groupId === g.id ? '#000080' : '#1F2937' }}
            onClick={() => handleGroupChange(g.id)}
          >
            {isEnglish ? g.labelEn : g.labelTa}
          </div>
        ))}
      </div>

      {/* Filters + Sub-Report Selector Bar */}
      <div className="no-print" style={{ padding: '8px 12px', background: '#ECE9D8', borderBottom: '1px solid #9CA3AF', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 11.5 }}>
          <label style={{ fontWeight: 'bold', color: '#000080' }}>{isEnglish ? 'Start Date:' : 'தொடக்க தேதி:'}</label>
          <input type="date" className="win-input-classic" value={startDate} onChange={e => setStartDate(e.target.value)} />
          <label style={{ fontWeight: 'bold', color: '#000080' }}>{isEnglish ? 'End Date:' : 'முடிவு தேதி:'}</label>
          <input type="date" className="win-input-classic" value={endDate} onChange={e => setEndDate(e.target.value)} />

          <button type="button" className="win-btn-classic" style={{ height: 20, fontSize: 10 }} onClick={() => { const t = localTodayStr(); setStartDate(t); setEndDate(t); }}>Today</button>
          <button type="button" className="win-btn-classic" style={{ height: 20, fontSize: 10 }} onClick={() => { setStartDate(localTodayStr(-7)); setEndDate(localTodayStr()); }}>7D</button>
          <button type="button" className="win-btn-classic" style={{ height: 20, fontSize: 10 }} onClick={() => { setStartDate(localTodayStr(-30)); setEndDate(localTodayStr()); }}>30D</button>

          <label style={{ fontWeight: 'bold', color: '#000080', marginLeft: 4 }}>{isEnglish ? 'Shop:' : 'கடை:'}</label>
          <select className="win-input-classic" value={shopFilter} onChange={e => setShopFilter(e.target.value)} style={{ fontWeight: 'bold' }}>
            <option value="ALL">{isEnglish ? 'All Shops' : 'அனைத்து கடைகளும்'}</option>
            {(store.shops || []).map(s => (
              <option key={s.id} value={s.id}>{s.code} - {s.name}</option>
            ))}
          </select>

          <div style={{ display: 'flex', gap: 6, marginLeft: 4, fontWeight: 'bold', color: '#000080' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
              <input type="radio" name="rep_mode" checked={viewMode === 'brief'} onChange={() => setViewMode('brief')} /> Brief
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
              <input type="radio" name="rep_mode" checked={viewMode === 'full'} onChange={() => setViewMode('full')} /> Full
            </label>
          </div>

          <input
            type="text"
            className="win-input-classic"
            placeholder={isEnglish ? 'Filter results...' : 'வடிகட்டு...'}
            value={searchText}
            onChange={e => setSearchText(e.target.value)}
            style={{ marginLeft: 'auto', width: 170 }}
          />
        </div>

        {/* Sub-Report Pills for Active Category */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {activeGroup.items.map(item => {
            const isSelected = effectiveSubId === item.id || subId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSubId(item.id);
                  if (item.id.endsWith('_full') || item.id.endsWith('_elaborate')) setViewMode('full');
                  else setViewMode('brief');
                  setSelectedIdx(0);
                }}
                style={{
                  padding: '3px 8px',
                  fontSize: 11,
                  fontWeight: 'bold',
                  cursor: 'pointer',
                  backgroundColor: isSelected ? '#316AC5' : '#FFFFFF',
                  color: isSelected ? '#FFFFFF' : '#000080',
                  border: '1px solid #808080'
                }}
              >
                {isEnglish ? item.labelEn : item.labelTa}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main DataGrid */}
      <div style={{ flex: 1, padding: 8, background: '#ECE9D8', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <div className="bevel-sunken" style={{ flex: 1, background: '#FFFFFF', overflow: 'auto' }}>
          <table className="vanigam-grid vanigam-grid-white" style={{ width: '100%', borderCollapse: 'collapse', fontSize: reportSettings.compactRows ? 10 : 11 }}>
            <thead>
              <tr>
                {visibleTableData.headers.map(h => (
                  <th key={h} style={{ position: 'sticky', top: 0, zIndex: 5, textAlign: h.match(/Amt|Amount|Total|Rate|Qty|Stock|Tax|CGST|SGST|Value|Balance|Due|Paid|Profit|Margin|Count|Points|Cash|UPI|Card|Gross|Disc|Inflow|Outflow|Debit|Credit/i) ? 'right' : 'left' }}>
                    {h}
                  </th>
                ))}
              </tr>
              <tr className="no-print" style={{ background: '#FFFF00', borderBottom: '1px solid #808080' }}>
                {tableData.headers.map((h, originalIdx) => {
                  const isHidden = hiddenCols.includes(originalIdx);
                  if (isHidden) return null;
                  return (
                    <th key={`chk-${originalIdx}`} style={{ background: '#FFFF00', padding: '1px 6px', textAlign: 'left', position: 'sticky', top: 22, zIndex: 4 }}>
                      <input
                        type="checkbox"
                        checked={!isHidden}
                        onChange={() => toggleColumnVisibility(originalIdx)}
                        title={`Toggle column "${h}" for View / Print / Excel`}
                        style={{ margin: 0, cursor: 'pointer', verticalAlign: 'middle' }}
                      />
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visibleTableData.rows.length === 0 ? (
                <tr>
                  <td colSpan={Math.max(1, visibleTableData.headers.length)} style={{ padding: 24, textAlign: 'center', color: '#6B7280' }}>
                    {isEnglish ? 'No matching records for the selected date range and filter.' : 'தேர்ந்தெடுத்த தேதியில் பதிவுகள் இல்லை.'}
                  </td>
                </tr>
              ) : (
                visibleTableData.rows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    className={rIdx === selectedIdx ? 'selected' : ''}
                    onClick={() => setSelectedIdx(rIdx)}
                    style={{ cursor: 'pointer' }}
                  >
                    {row.map((cell, cIdx) => {
                      const header = visibleTableData.headers[cIdx] || '';
                      const isNumeric = typeof cell === 'number' || /^-?₹?[\d,]+(\.\d+)?%?$/.test(String(cell));
                      const rightAlign = isNumeric && !/Date|Bill No|Inv|Phone|Code/i.test(header);
                      return (
                        <td
                          key={cIdx}
                          style={{
                            textAlign: rightAlign ? 'right' : 'left',
                            fontWeight: cIdx === 0 || cIdx === row.length - 1 ? 'bold' : undefined
                          }}
                        >
                          {cell}
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
              {visibleTableData.totalsRow && (
                <tr style={{ fontWeight: 'bold', background: '#FEF3C7', borderTop: '2px solid #92400E' }}>
                  {visibleTableData.totalsRow.map((cell, idx) => {
                    const hdr = visibleTableData.headers[idx] || '';
                    const isRightHdr = /Amt|Amount|Total|Rate|Qty|Stock|Tax|CGST|SGST|Value|Balance|Due|Paid|Profit|Margin|Count|Points|Cash|UPI|Card|Gross|Disc|Inflow|Outflow|Debit|Credit|Net|Expense/i.test(hdr);
                    return (
                      <td key={idx} style={{ textAlign: isRightHdr ? 'right' : 'left' }}>{cell}</td>
                    );
                  })}
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showReportSettings && (
        <div
          style={{ position: 'fixed', inset: 0, zIndex: 10050, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          onClick={() => setShowReportSettings(false)}
        >
          <div className="win-child-window" style={{ width: 380, height: 'auto' }} onClick={e => e.stopPropagation()}>
            <div className="win-child-titlebar">
              <span>{isEnglish ? 'Report Settings (Ctrl+R)' : 'அறிக்கை அமைப்புகள் (Ctrl+R)'}</span>
              <button type="button" className="win-control-btn" onClick={() => setShowReportSettings(false)}>✕</button>
            </div>
            <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12 }}>
              <div style={{ fontWeight: 'bold', color: '#000080', borderBottom: '1px solid #D1D5DB', paddingBottom: 4 }}>
                {reportSettings.printHeader && (store.company?.name || 'BARAKAH BEPAAR')} · {currentSubLabel}
              </div>
              <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>{isEnglish ? 'Paper Size' : 'காகித அளவு'}</span>
                <select
                  className="win-input-classic"
                  value={reportSettings.paperSize}
                  onChange={e => updateReportSettings({ paperSize: e.target.value as ReportSettingsConfig['paperSize'] })}
                >
                  <option value="A4 Landscape">A4 Landscape</option>
                  <option value="A4 Portrait">A4 Portrait</option>
                  <option value="Thermal 80mm">Thermal 80mm</option>
                  <option value="Legal">Legal</option>
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={reportSettings.showTotals} onChange={e => updateReportSettings({ showTotals: e.target.checked })} />
                <span>{isEnglish ? 'Show Grand Totals Footer Row' : 'மொத்தத் தொகை வரிசையைக் காட்டு'}</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={reportSettings.printHeader} onChange={e => updateReportSettings({ printHeader: e.target.checked })} />
                <span>{isEnglish ? 'Include Company Header on Print' : 'நிறுவன தலைப்பை அச்சிடு'}</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={reportSettings.compactRows} onChange={e => updateReportSettings({ compactRows: e.target.checked })} />
                <span>{isEnglish ? 'Compact Grid Font (10px)' : 'சிறிய எழுத்து (10px)'}</span>
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="win-btn-classic" onClick={() => setShowReportSettings(false)}>
                  {isEnglish ? 'Save & Close (Esc)' : 'சேமி & மூடு'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
