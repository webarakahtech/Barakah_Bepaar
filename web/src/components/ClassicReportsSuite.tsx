import React, { useEffect, useMemo, useState } from 'react';
import {
  AdminBill,
  AdminStoreData,
  exportRowsToCSV,
  formatINR,
  getBillPaymentTotals,
  loadAdminStore,
  localTodayStr
} from '../lib/shopStore';
import { STORE_SYNCED_EVENT } from '../lib/offlineSync';
import '../styles/classicTheme.css';

export type ReportGroupId =
  | 'sales'
  | 'sales_return'
  | 'purchase'
  | 'stock'
  | 'customer'
  | 'supplier'
  | 'accounts';

interface SubReportDef {
  id: string;
  labelEn: string;
  labelTa: string;
}

const REPORT_GROUPS: {
  id: ReportGroupId;
  labelEn: string;
  labelTa: string;
  items: SubReportDef[];
}[] = [
  {
    id: 'sales',
    labelEn: 'Sales',
    labelTa: 'விற்பனை',
    items: [
      { id: 'sales_brief', labelEn: 'Sales Details Brief', labelTa: 'விற்பனை சுருக்கம்' },
      { id: 'sales_full', labelEn: 'Sales Details Full', labelTa: 'முழு விற்பனை விவரம்' },
      { id: 'daily_sales', labelEn: 'Daily Sales', labelTa: 'தினசரி விற்பனை' },
      { id: 'product_wise_sales', labelEn: 'Product Wise Sales', labelTa: 'பொருள் வாரியான விற்பனை' },
      { id: 'category_wise_sales', labelEn: 'Categorywise Productwise Sales', labelTa: 'பிரிவு வாரியான விற்பனை' },
      { id: 'customer_wise_sales', labelEn: 'Customer Wise Sales', labelTa: 'வாடிக்கையாளர் விற்பனை' },
      { id: 'userwise_sales', labelEn: 'Userwise Sales', labelTa: 'பயனர் வாரியான விற்பனை' },
      { id: 'counterwise_sales', labelEn: 'Counterwise (Shop) Sales', labelTa: 'கடை வாரியான விற்பனை' },
      { id: 'rate_alter_report', labelEn: 'Rate Alter Report', labelTa: 'விலை மாற்ற அறிக்கை' },
      { id: 'credit_sales', labelEn: 'Credit Sales', labelTa: 'கடன் விற்பனை' }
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
    labelEn: 'Purchase & Return',
    labelTa: 'கொள்முதல்',
    items: [
      { id: 'purchase_brief', labelEn: 'Purchase Brief', labelTa: 'கொள்முதல் சுருக்கம்' },
      { id: 'purchase_full', labelEn: 'Purchase Full', labelTa: 'முழு கொள்முதல்' },
      { id: 'product_wise_purchase', labelEn: 'Product wise Purchase', labelTa: 'பொருள் கொள்முதல்' },
      { id: 'today_purchase', labelEn: "Today's Purchase", labelTa: 'இன்றைய கொள்முதல்' },
      { id: 'purchase_return', labelEn: 'Purchase Return', labelTa: 'கொள்முதல் திரும்பல்' }
    ]
  },
  {
    id: 'stock',
    labelEn: 'Stock',
    labelTa: 'சரக்கு',
    items: [
      { id: 'total_stock', labelEn: 'Total Stock', labelTa: 'மொத்த சரக்கு' },
      { id: 'category_stock', labelEn: 'Category-Wise Stock', labelTa: 'பிரிவு சரக்கு' },
      { id: 'productwise_stock', labelEn: 'Productwise Stock', labelTa: 'கிளை வாரியான சரக்கு' },
      { id: 'fast_moving', labelEn: 'Fast Moving Items', labelTa: 'வேகமாக விற்பனையாகும்' },
      { id: 'non_moving', labelEn: 'Non-Moving Items', labelTa: 'விற்பனை ஆகாதவை' },
      { id: 'reorder_report', labelEn: 'Reorder Report', labelTa: 'குறைந்த சரக்கு எச்சரிக்கை' },
      { id: 'tax_category_product', labelEn: 'Tax Categorywise Product', labelTa: 'வரி பிரிவு பொருட்கள்' }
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
      { id: 'customer_areawise', labelEn: 'Areawise / Type Filter', labelTa: 'வகை வாரியான' },
      { id: 'customer_rewards', labelEn: 'Reward Points', labelTa: 'ரிவார்டு புள்ளிகள்' },
      { id: 'receipt_details', labelEn: 'Receipt Details', labelTa: 'ரசீது விவரம்' },
      { id: 'non_visited_customers', labelEn: 'Non-Visited Customers', labelTa: 'வராத வாடிக்கையாளர்' }
    ]
  },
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
    id: 'accounts',
    labelEn: 'Accounts & GST',
    labelTa: 'கணக்கு & GST',
    items: [
      { id: 'profit_brief', labelEn: 'Profit Details Brief', labelTa: 'லாப சுருக்கம்' },
      { id: 'profit_full', labelEn: 'Profit Details Full', labelTa: 'முழு லாப விவரம்' },
      { id: 'category_profit', labelEn: 'Categorywise Profit', labelTa: 'பிரிவு லாபம்' },
      { id: 'day_book', labelEn: 'Day Book', labelTa: 'தினசரி கணக்கு' },
      { id: 'cash_book', labelEn: 'Cash Book', labelTa: 'ரொக்கப் புத்தகம்' },
      { id: 'output_tax_gstr1', labelEn: 'Output Tax / GSTR-1', labelTa: 'விற்பனை வரி (GSTR-1)' },
      { id: 'input_tax_gstr2', labelEn: 'Input Tax / GSTR-2', labelTa: 'கொள்முதல் வரி (GSTR-2)' }
    ]
  }
];

function initialGroupFromReportType(reportType: string): { group: ReportGroupId; sub: string } {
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
    case 'sales_reports':
    default:
      return { group: 'sales', sub: 'sales_brief' };
  }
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
}

export const ClassicReportsSuite: React.FC<ClassicReportsSuiteProps> = ({
  onClose,
  isEnglish,
  reportType
}) => {
  const initSel = initialGroupFromReportType(reportType);
  const [groupId, setGroupId] = useState<ReportGroupId>(initSel.group);
  const [subId, setSubId] = useState<string>(initSel.sub);
  const [viewMode, setViewMode] = useState<'brief' | 'full'>('brief');
  const [startDate, setStartDate] = useState<string>(() => localTodayStr(-30));
  const [endDate, setEndDate] = useState<string>(() => localTodayStr());
  const [shopFilter, setShopFilter] = useState<string>('ALL');
  const [searchText, setSearchText] = useState<string>('');
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [store, setStore] = useState<AdminStoreData>(() => loadAdminStore());

  useEffect(() => {
    const mapped = initialGroupFromReportType(reportType);
    setGroupId(mapped.group);
    setSubId(mapped.sub);
  }, [reportType]);

  useEffect(() => {
    const refresh = () => setStore(loadAdminStore());
    window.addEventListener(STORE_SYNCED_EVENT, refresh);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, refresh);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const activeGroup = REPORT_GROUPS.find(g => g.id === groupId) || REPORT_GROUPS[0];

  const handleGroupChange = (nextGroup: ReportGroupId) => {
    setGroupId(nextGroup);
    const grp = REPORT_GROUPS.find(g => g.id === nextGroup);
    if (grp && grp.items.length > 0) {
      setSubId(grp.items[0].id);
    }
    setSelectedIdx(0);
  };

  const inRange = (isoDate?: string): boolean => {
    const d = (isoDate || '').slice(0, 10);
    if (!d) return true;
    if (startDate && d < startDate) return false;
    if (endDate && d > endDate) return false;
    return true;
  };

  const effectiveSubId = useMemo(() => {
    if (viewMode === 'full') {
      if (subId === 'sales_brief') return 'sales_full';
      if (subId === 'sales_return_brief') return 'sales_return_full';
      if (subId === 'purchase_brief') return 'purchase_full';
      if (subId === 'profit_brief') return 'profit_full';
    }
    if (viewMode === 'brief') {
      if (subId === 'sales_full') return 'sales_brief';
      if (subId === 'sales_return_full') return 'sales_return_brief';
      if (subId === 'purchase_full') return 'purchase_brief';
      if (subId === 'profit_full') return 'profit_brief';
    }
    return subId;
  }, [subId, viewMode]);

  const tableData: ReportTableData = useMemo(() => {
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
        headers = ['Date', 'Bills', 'Qty', 'Cash', 'UPI', 'Card', 'Credit Due', 'Net Sales'];
        const byDate = new Map<string, { bills: number; qty: number; cash: number; upi: number; card: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillPaymentTotals(b);
          const cur = byDate.get(b.date) || { bills: 0, qty: 0, cash: 0, upi: 0, card: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.qty += b.totalQty || 0;
          cur.cash += sp.cash;
          cur.upi += sp.upi;
          cur.card += sp.card;
          cur.credit += sp.credit;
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
            cur.cost += (it.cost || prod?.purchasePrice || 0) * (it.qty || 0);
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
        headers = ['User / Cashier', 'Bills', 'Qty', 'Cash', 'UPI / Card', 'Credit Due', 'Net Sales'];
        const byUser = new Map<string, { bills: number; qty: number; cash: number; digital: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillPaymentTotals(b);
          const u = b.cashier || 'CASHIER';
          const cur = byUser.get(u) || { bills: 0, qty: 0, cash: 0, digital: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.qty += b.totalQty || 0;
          cur.cash += sp.cash;
          cur.digital += sp.upi + sp.card;
          cur.credit += sp.credit;
          cur.net += b.netAmount;
          byUser.set(u, cur);
        });
        rawRows = Array.from(byUser.entries()).map(([u, v]) => [
          u, v.bills, v.qty.toFixed(2), v.cash.toFixed(2), v.digital.toFixed(2), v.credit.toFixed(2), v.net.toFixed(2)
        ]);
        break;
      }

      case 'counterwise_sales': {
        headers = ['Shop ID', 'Shop Name', 'Bills', 'Cash', 'UPI', 'Card', 'Credit', 'Total Sales'];
        const byShop = new Map<string, { id: string; name: string; bills: number; cash: number; upi: number; card: number; credit: number; net: number }>();
        activeBills.forEach(b => {
          const sp = getBillPaymentTotals(b);
          const cur = byShop.get(b.shopId) || { id: b.shopId, name: b.shopName, bills: 0, cash: 0, upi: 0, card: 0, credit: 0, net: 0 };
          cur.bills += 1;
          cur.cash += sp.cash;
          cur.upi += sp.upi;
          cur.card += sp.card;
          cur.credit += sp.credit;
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
            const diff = Number((it.rate - hq).toFixed(2));
            if (Math.abs(diff) > 0.009 || b.isEdited) {
              rawRows.push([
                b.date,
                b.billNo,
                b.shopName,
                it.variantLabel ? `${it.name} (${it.variantLabel})` : it.name,
                it.qty.toFixed(2),
                hq.toFixed(2),
                it.rate.toFixed(2),
                diff >= 0 ? `+${diff.toFixed(2)}` : diff.toFixed(2),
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
          effectiveSubId === 'today_purchase' ? p.date.slice(0, 10) === today : inRange(p.date)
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
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => {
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

      case 'purchase_return': {
        headers = ['Date', 'Return No', 'Original Inv', 'Supplier', 'Product', 'Qty', 'Amount', 'Reason'];
        rawRows = (store.purchaseReturns || [])
          .filter(pr => inRange(pr.date))
          .map(pr => [pr.date, pr.returnNo, pr.originalInvoiceNo, pr.vendorName, pr.productName, pr.qty, pr.amount.toFixed(2), pr.reason || '-']);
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
          return [slab?.name || 'Exempt (0%)', `${pct}%`, p.code, p.name, p.hsnCode || '-', p.mrp.toFixed(2), p.rate.toFixed(2)];
        });
        break;
      }

      /* ---------------------- 5. CUSTOMER REPORTS ---------------------- */
      case 'customer_list':
      case 'customer_balance':
      case 'customer_areawise':
      case 'customer_rewards': {
        const custs = (store.customers || []).filter(c =>
          effectiveSubId === 'customer_balance' ? (c.balance || 0) > 0 : true
        );
        headers = ['Code', 'Customer Name', 'Phone', 'Type', 'Credit Limit', 'Balance Due', 'Reward Points'];
        rawRows = custs.map(c => [
          c.code, c.name, c.phone1 || '-', c.customerType || 'Retail', (c.creditLimit || 0).toFixed(2), (c.balance || 0).toFixed(2), c.points || 0
        ]);
        break;
      }

      case 'customer_ledger': {
        headers = ['Date', 'Ref No', 'Customer', 'Particulars', 'Debit (Bill)', 'Credit (Paid)'];
        activeBills.forEach(b => {
          rawRows.push([b.date, b.billNo, b.customerName, `Sales (${b.paymentMode})`, b.netAmount.toFixed(2), b.paidAmount.toFixed(2)]);
        });
        (store.customerPayments || []).filter(cp => inRange(cp.date)).forEach(cp => {
          rawRows.push([cp.date, cp.billNo || 'RECEIPT', cp.customerName, `Receipt (${cp.method})`, '0.00', cp.amount.toFixed(2)]);
        });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'receipt_details': {
        headers = ['Date', 'Time', 'Customer Code', 'Customer Name', 'Bill Ref', 'Method', 'Amount', 'Balance After'];
        rawRows = (store.customerPayments || [])
          .filter(cp => inRange(cp.date))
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
          const gp = b.netAmount - b.costTotal;
          const pct = b.netAmount > 0 ? (gp / b.netAmount) * 100 : 0;
          return [b.date, b.billNo, b.shopName, b.customerName, b.netAmount.toFixed(2), b.costTotal.toFixed(2), gp.toFixed(2), `${pct.toFixed(1)}%`];
        });
        const totRev = activeBills.reduce((s, b) => s + b.netAmount, 0);
        const totCost = activeBills.reduce((s, b) => s + b.costTotal, 0);
        const totExp = (store.expenses || []).filter(e => inRange(e.date)).reduce((s, e) => s + e.amount, 0);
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
        activeBills.forEach(b => rawRows.push([b.date, 'SALES', b.billNo, `${b.shopName} — ${b.customerName}`, b.paidAmount.toFixed(2), '0.00']));
        (store.customerPayments || []).filter(c => inRange(c.date)).forEach(c => rawRows.push([c.date, 'RECEIPT', c.billNo, `${c.customerName} (${c.method})`, c.amount.toFixed(2), '0.00']));
        (store.expenses || []).filter(e => inRange(e.date)).forEach(e => rawRows.push([e.date, 'EXPENSE', e.category, e.title, '0.00', e.amount.toFixed(2)]));
        (store.vendorPayments || []).filter(v => inRange(v.date)).forEach(v => rawRows.push([v.date, 'SUPPLIER PAY', v.method, v.vendorName, '0.00', v.amount.toFixed(2)]));
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'cash_book': {
        headers = ['Date', 'Voucher / Bill', 'Particulars', 'Cash In (+)', 'Cash Out (-)'];
        activeBills.forEach(b => {
          const cash = getBillPaymentTotals(b).cash;
          if (cash > 0) rawRows.push([b.date, b.billNo, `Cash Sale — ${b.customerName}`, cash.toFixed(2), '0.00']);
        });
        (store.customerPayments || []).filter(c => inRange(c.date) && c.method === 'CASH').forEach(c => {
          rawRows.push([c.date, c.billNo, `Udhar Receipt — ${c.customerName}`, c.amount.toFixed(2), '0.00']);
        });
        (store.expenses || []).filter(e => inRange(e.date)).forEach(e => {
          rawRows.push([e.date, 'EXP', e.title, '0.00', e.amount.toFixed(2)]);
        });
        (store.vendorPayments || []).filter(v => inRange(v.date) && v.method === 'CASH').forEach(v => {
          rawRows.push([v.date, 'VP', `Vendor Pay — ${v.vendorName}`, '0.00', v.amount.toFixed(2)]);
        });
        rawRows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        break;
      }

      case 'output_tax_gstr1': {
        headers = ['GST Rate %', 'Taxable Value', 'CGST', 'SGST', 'Total Output Tax', 'Invoice Total'];
        const byGst = new Map<string, { taxable: number; cgst: number; sgst: number; total: number }>();
        activeBills.forEach(b => {
          (b.items || []).forEach(it => {
            const slab = productById.get(it.productId)?.taxSlabId ? taxSlabById.get(productById.get(it.productId)!.taxSlabId!) : undefined;
            const pct = Number(it.taxPercent ?? (slab ? slab.cgst + slab.sgst + slab.cess : 0));
            const key = `${pct}%`;
            const taxTotal = pct > 0 ? (it.total * pct) / (100 + pct) : 0;
            const cg = Number(it.cgstAmount ?? taxTotal / 2);
            const sg = Number(it.sgstAmount ?? taxTotal / 2);
            const cur = byGst.get(key) || { taxable: 0, cgst: 0, sgst: 0, total: 0 };
            cur.taxable += it.total - cg - sg;
            cur.cgst += cg;
            cur.sgst += sg;
            cur.total += it.total;
            byGst.set(key, cur);
          });
        });
        rawRows = Array.from(byGst.entries()).map(([k, v]) => [
          k, v.taxable.toFixed(2), v.cgst.toFixed(2), v.sgst.toFixed(2), (v.cgst + v.sgst).toFixed(2), v.total.toFixed(2)
        ]);
        break;
      }

      case 'input_tax_gstr2': {
        headers = ['GST Rate %', 'Purchases Count', 'Taxable Value', 'Input CGST', 'Input SGST', 'Total Input Tax'];
        const byGst = new Map<string, { count: number; taxable: number; cgst: number; sgst: number }>();
        (store.purchases || []).filter(p => inRange(p.date)).forEach(p => {
          const prod = productById.get(p.productId);
          const slab = prod?.taxSlabId ? taxSlabById.get(prod.taxSlabId) : undefined;
          const pct = slab ? slab.cgst + slab.sgst + slab.cess : 0;
          const key = `${pct}%`;
          const taxTotal = pct > 0 ? (p.totalAmount * pct) / (100 + pct) : 0;
          const cur = byGst.get(key) || { count: 0, taxable: 0, cgst: 0, sgst: 0 };
          cur.count += 1;
          cur.taxable += p.totalAmount - taxTotal;
          cur.cgst += taxTotal / 2;
          cur.sgst += taxTotal / 2;
          byGst.set(key, cur);
        });
        rawRows = Array.from(byGst.entries()).map(([k, v]) => [
          k, v.count, v.taxable.toFixed(2), v.cgst.toFixed(2), v.sgst.toFixed(2), (v.cgst + v.sgst).toFixed(2)
        ]);
        break;
      }

      default:
        break;
    }

    const filteredRows = rawRows.filter(matchesQ);
    return { headers, rows: filteredRows, totalsRow };
  }, [store, effectiveSubId, startDate, endDate, shopFilter, searchText]);

  const currentSubLabel = useMemo(() => {
    for (const g of REPORT_GROUPS) {
      const f = g.items.find(i => i.id === effectiveSubId || i.id === subId);
      if (f) return isEnglish ? f.labelEn : f.labelTa;
    }
    return isEnglish ? 'Reports' : 'அறிக்கைகள்';
  }, [effectiveSubId, subId, isEnglish]);

  return (
    <div className="win-child-window" style={{ width: '94vw', maxWidth: 1120, height: '86vh', maxHeight: 720, margin: 'auto', display: 'flex', flexDirection: 'column' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? `REPORTS SUITE — ${currentSubLabel}` : `அறிக்கைகள் — ${currentSubLabel}`}</span>
        <button type="button" className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
      </div>

      {/* Top Header + Action Toolbar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 12px', background: '#ECE9D8', borderBottom: '1px solid #9CA3AF' }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 'bold', color: '#CC0000' }}>{currentSubLabel.toUpperCase()}</div>
          <div style={{ fontSize: 10.5, color: '#374151' }}>
            {startDate} → {endDate} · {tableData.rows.length} {isEnglish ? 'records' : 'பதிவுகள்'}
          </div>
        </div>
        <div className="action-buttons-box">
          <div className="action-btn" onClick={() => setStore(loadAdminStore())} title="Refresh / View">
            <span style={{ fontSize: 14 }}>🔍</span>
            <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>{isEnglish ? 'View' : 'பார்'}</span>
          </div>
          <div className="action-btn" onClick={() => exportRowsToCSV(`${effectiveSubId}_${startDate}_to_${endDate}.csv`, tableData.headers, tableData.rows)} title="Export CSV / Excel">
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

      {/* Group Tabs (8 Vanigam Report Categories) */}
      <div className="win-tabs-container" style={{ background: '#ECE9D8', paddingTop: 4 }}>
        {REPORT_GROUPS.map(g => (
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
      <div style={{ padding: '8px 12px', background: '#ECE9D8', borderBottom: '1px solid #9CA3AF', display: 'flex', flexDirection: 'column', gap: 6 }}>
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
                  if (item.id.endsWith('_full')) setViewMode('full');
                  else if (item.id.endsWith('_brief')) setViewMode('brief');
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
          <table className="vanigam-grid vanigam-grid-white" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                {tableData.headers.map(h => (
                  <th key={h} style={{ position: 'sticky', top: 0, zIndex: 5, textAlign: h.match(/Amt|Amount|Total|Rate|Qty|Stock|Tax|CGST|SGST|Value|Balance|Due|Paid|Profit|Margin|Count|Points|Cash|UPI|Card|Gross|Disc/i) ? 'right' : 'left' }}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tableData.rows.length === 0 ? (
                <tr>
                  <td colSpan={Math.max(1, tableData.headers.length)} style={{ padding: 24, textAlign: 'center', color: '#6B7280' }}>
                    {isEnglish ? 'No matching records for the selected date range and filter.' : 'தேர்ந்தெடுத்த தேதியில் பதிவுகள் இல்லை.'}
                  </td>
                </tr>
              ) : (
                tableData.rows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    className={rIdx === selectedIdx ? 'selected' : ''}
                    onClick={() => setSelectedIdx(rIdx)}
                    style={{ cursor: 'pointer' }}
                  >
                    {row.map((cell, cIdx) => {
                      const header = tableData.headers[cIdx] || '';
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
              {tableData.totalsRow && (
                <tr style={{ fontWeight: 'bold', background: '#FEF3C7', borderTop: '2px solid #92400E' }}>
                  {tableData.totalsRow.map((cell, idx) => (
                    <td key={idx} style={{ textAlign: idx >= 4 ? 'right' : 'left' }}>{cell}</td>
                  ))}
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
