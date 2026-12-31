import React, { useState, useEffect } from 'react';
import { APP_VERSION_TAG } from '../lib/version';
import { handleGlobalSpatialKeyboardNav } from '../lib/keyboardNav';
import { useNetworkStatus } from '../lib/offlineSync';
import { posAlert, posConfirm } from '../lib/posDialog';
import { getPermissionsForUser, hasAnyShopManagerPermission, UserLevel } from '../lib/userStore';
import { ErrorBoundary } from './ErrorBoundary';
import { RejectedSyncDialog } from './RejectedSyncDialog';
import barakahIcon from '../assets/barakah-icon.png';
import '../styles/classicTheme.css';

interface MdiShellProps {
  children: React.ReactNode;
  activeModule: string;
  onSelectModule: (module: string) => void;
  onOpenSettings: () => void;
  isEnglish?: boolean;
  currentUser?: { username: string; role: string } | null;
  onLogOff?: () => void;
}

const MODULE_LABELS: Record<string, string> = {
  sales_billing: 'Sales Terminal',
  category_master: 'Product Category',
  product_master: 'Product Details',
  customer_master: 'Customer Information',
  supplier_master: 'Supplier Information',
  group_master: 'Group Information',
  ledger_master: 'Ledger Information',
  tax_master: 'Tax Information',
  barcode_gen: 'BarCode Generator',
  purchase_invoice: 'Purchase Invoice',
  purchase_return: 'Purchase Return',
  sales_return: 'Sales Return',
  voucher_entry: 'Voucher Entry',
  receipt_entry: 'Receipt Details',
  payment_entry: 'Payment Details',
  redeem_points: 'Redeem Points',
  stock_conversion: 'Stock Conversion',
  stock_update: 'Stock Update',
  shop_transfer: 'Shop-to-Shop Transfer',
  staff_attendance: 'Staff Attendance & Biometrics',
  shop_manager: 'Shop Staff, Shifts, Salary & Expenses',
  denomination: 'Denomination',
  paid_in_out: 'Paid In / Out',
  day_end_report: 'Day End Report',
  sales_reports: 'Sales Reports',
  sales_return_reports: 'Sales Return Reports',
  purchase_reports: 'Purchase Reports',
  stock_reports: 'Stock Reports',
  customer_reports: 'Customer Reports',
  supplier_reports: 'Supplier Reports',
  profit_reports: 'Profit Reports',
  accounts_reports: 'Accounts & GST Reports',
  user_master: 'User Information',
  config: 'Configuration',
  company_info: 'Company Information',
  calculator: 'Calculator',
  calendar: 'Calendar',
  repair_db: 'Repair Database'
};

export const MdiShell: React.FC<MdiShellProps> = ({
  children,
  activeModule,
  onSelectModule,
  onOpenSettings,
  isEnglish = true,
  currentUser,
  onLogOff
}) => {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [openReportSub, setOpenReportSub] = useState<string | null>(null);
  const [flyoutTopByKey, setFlyoutTopByKey] = useState<Record<string, number>>({});
  const [appExited, setAppExited] = useState(false);
  const [rejectedDialogOpen, setRejectedDialogOpen] = useState(false);
  const { isOnline, isSyncing, authRequired, outboxUnreadable, pendingCount, rejectedCount, outcomeUnknownCount, statusKind, syncNow } = useNetworkStatus();
  const perms = getPermissionsForUser(currentUser?.username || 'USER', currentUser?.role as UserLevel);
  const isAdmin = currentUser?.role === 'Administrator';

  // Global 2D keyboard navigation across tabs, fields, summary boxes, and grid cells
  useEffect(() => {
    window.addEventListener('keydown', handleGlobalSpatialKeyboardNav);
    return () => window.removeEventListener('keydown', handleGlobalSpatialKeyboardNav);
  }, []);

  const toggleMenu = (menu: string) => {
    setOpenMenu(openMenu === menu ? null : menu);
    setOpenReportSub(null);
  };

  const handleSelect = (moduleName: string) => {
    setOpenMenu(null);
    setOpenReportSub(null);
    onSelectModule(moduleName);
  };

  const handleMinimizeApp = () => {
    if (window.electronAPI) {
      window.electronAPI.minimizeWindow();
    } else {
      void posAlert('Window minimize is handled by the Desktop app taskbar; use your browser window button here.', {
        title: isEnglish ? 'Minimize Window' : 'சாளரம் சுருக்கு',
        tone: 'info'
      });
    }
  };

  const handleToggleMaximizeApp = () => {
    if (window.electronAPI) {
      window.electronAPI.toggleMaximizeWindow();
    } else {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    }
  };

  const handleExitToLogin = async () => {
    setOpenMenu(null);
    const msg = isEnglish
      ? 'Do you want to save & exit to the login screen? Any unsaved screen changes will be lost.'
      : 'சேமித்து உள்நுழைவு திரைக்கு வெளியேற விரும்புகிறீர்களா? சேமிக்காத தகவல்கள் அழியும்.';
    const ok = await posConfirm(msg, {
      title: isEnglish ? 'Exit to Login Screen' : 'வெளியேறு',
      confirmLabel: isEnglish ? 'Yes, Exit' : 'ஆம்',
      cancelLabel: isEnglish ? 'Cancel' : 'ரத்து'
    });
    if (!ok) return;
    if (onLogOff) {
      onLogOff();
    } else {
      window.location.reload();
    }
  };

  const handleCloseApp = async () => {
    const msg = isEnglish
      ? 'Are you sure you want to exit Barakah Bepaar Retail Software?'
      : 'மென்பொருளிலிருந்து வெளியேற வேண்டுமா?';
    const ok = await posConfirm(msg, {
      title: isEnglish ? 'Close Software' : 'மென்பொருள் மூடு',
      confirmLabel: isEnglish ? 'Yes, Close' : 'ஆம்',
      cancelLabel: isEnglish ? 'Cancel' : 'ரத்து',
      danger: true
    });
    if (!ok) return;

    if (window.electronAPI) {
      window.electronAPI.closeWindow();
    } else {
      window.close();
      setAppExited(true);
    }
  };

  if (appExited) {
    return (
      <div style={{
        height: '100vh', width: '100vw', background: '#3A6EA5', display: 'flex',
        alignItems: 'center', justifyContent: 'center', fontFamily: 'Tahoma, sans-serif'
      }}>
        <div className="win-modal-window" style={{ width: 340, padding: 16, textAlign: 'center' }}>
          <div style={{ fontWeight: 'bold', fontSize: 13, marginBottom: 10 }}>
            Barakah Bepaar Session Closed
          </div>
          <div style={{ fontSize: 11.5, marginBottom: 14, color: '#333' }}>
            Browser tabs block scripts from closing tabs directly. Click below to start a new session.
          </div>
          <button className="win-btn-classic" style={{ padding: '4px 16px', fontWeight: 'bold' }} onClick={() => setAppExited(false)}>
            Reopen Application
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', width: '100vw', overflow: 'hidden' }}>
      {/* Outer Windows Parent Title Bar */}
      <div className="win-parent-titlebar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <img src={barakahIcon} alt="Barakah Bepaar" style={{ width: 14, height: 14, objectFit: 'contain', background: '#FFF', borderRadius: 2 }} />
          <span style={{ fontSize: 11 }}>
            Barakah Bepaar - Sales Terminal [GST Version] {APP_VERSION_TAG}
            {activeModule !== 'sales_billing' && (MODULE_LABELS[activeModule] || activeModule.startsWith('report:')) && (
              <span style={{ marginLeft: 8, padding: '1px 6px', background: '#FEF3C7', color: '#92400E', borderRadius: 2, fontSize: 10 }}>
                {MODULE_LABELS[activeModule] || `Report: ${activeModule.split(':').slice(1).join(' / ').replace(/_/g, ' ')}`} (Overlay Open · Esc to return)
              </span>
            )}
            {currentUser && (
              <span style={{ marginLeft: 8, padding: '1px 6px', background: 'rgba(255,255,255,0.2)', borderRadius: 2, fontSize: 10 }}>
                {isEnglish ? `User: ${currentUser.username} (${currentUser.role})` : `பயனர்: ${currentUser.username}`}
              </span>
            )}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <button className="win-control-btn" title="Minimize Window" onClick={handleMinimizeApp}>_</button>
          <button className="win-control-btn" title="Maximize / Restore Window" onClick={handleToggleMaximizeApp}>□</button>
          <button className="win-control-btn" style={{ color: '#B91C1C' }} title="Close Application" onClick={handleCloseApp}>✕</button>
        </div>
      </div>

      {/* Classic Menu Bar (File, Masters, Transactions, Reports, Settings, Exit) */}
      <div className="win-menubar" onMouseLeave={() => setOpenMenu(null)}>
        {/* FILE MENU */}
        <div className={`win-menubar-item ${openMenu === 'file' ? 'open' : ''}`} onClick={() => toggleMenu('file')}>
          {isEnglish ? <><u>F</u>ile</> : 'கோப்பு'}
          {openMenu === 'file' && (
            <div className="win-dropdown-menu">
              <div className="win-dropdown-item" onClick={() => handleSelect('company_info')}>{isEnglish ? 'Company Information' : 'நிறுவன விவரம்'}</div>
              <div className="win-dropdown-item" onClick={() => handleSelect('calculator')}>{isEnglish ? 'Calculator' : 'கணிப்பான்'}</div>
              <div className="win-dropdown-item" onClick={() => handleSelect('calendar')}>{isEnglish ? 'Calendar' : 'நாட்காட்டி'}</div>
              {isAdmin && <div className="win-dropdown-item" onClick={() => handleSelect('user_master')}>{isEnglish ? 'User Information' : 'பயனர் விவரம்'}</div>}
              {isAdmin && <div className="win-dropdown-item" onClick={() => handleSelect('config')}>{isEnglish ? 'Configuration' : 'பயனர் அமைப்பு'}</div>}
              <div className="win-dropdown-item" onClick={() => handleSelect('repair_db')}>{isEnglish ? 'Repair Database' : 'தரவுத்தளம் சரிசெய்'}</div>
              {(perms.editProduct || perms.addProduct) && <div className="win-dropdown-item" onClick={() => handleSelect('product_master')}>{isEnglish ? 'Edit Product' : 'பொருள் திருத்து'}</div>}
              <div className="win-dropdown-item" onClick={() => handleSelect('denomination')}>{isEnglish ? 'Denomination' : 'பண மதிப்பு'}</div>
              {perms.barcodeGenerator && <div className="win-dropdown-item" onClick={() => handleSelect('barcode_gen')}>{isEnglish ? 'Edit Barcode' : 'பார்கோடு திருத்து'}</div>}
              <div className="win-dropdown-item" onClick={handleExitToLogin}>
                {isEnglish ? 'Log Off' : 'பயனர் வெளியேறு (Log Off)'}
              </div>
            </div>
          )}
        </div>

        {/* MASTERS MENU */}
        <div className={`win-menubar-item ${openMenu === 'masters' ? 'open' : ''}`} onClick={() => toggleMenu('masters')}>
          {isEnglish ? <><u>M</u>asters</> : 'முதன்மை'}
          {openMenu === 'masters' && (
            <div className="win-dropdown-menu">
              {perms.addProductCategory && <div className="win-dropdown-item" onClick={() => handleSelect('category_master')}>{isEnglish ? 'Product Category' : 'பொருள் பிரிவு'}</div>}
              {(perms.addProduct || perms.editProduct) && <div className="win-dropdown-item" onClick={() => handleSelect('product_master')}>{isEnglish ? 'Product Details' : 'பொருள் விவரம்'}</div>}
              {perms.addCustomer && <div className="win-dropdown-item" onClick={() => handleSelect('customer_master')}>{isEnglish ? 'Customer Information' : 'வாடிக்கையாளர் தகவல்'}</div>}
              {perms.addSupplier && <div className="win-dropdown-item" onClick={() => handleSelect('supplier_master')}>{isEnglish ? 'Supplier Information' : 'விநியோகஸ்தர் தகவல்'}</div>}
              <div className="win-dropdown-item" onClick={() => handleSelect('group_master')}>{isEnglish ? 'Group Information' : 'குழு விவரம்'}</div>
              {perms.addLedger && <div className="win-dropdown-item" onClick={() => handleSelect('ledger_master')}>{isEnglish ? 'Ledger Information' : 'லெட்ஜர் விவரம்'}</div>}
              {perms.taxInformation && <div className="win-dropdown-item" onClick={() => handleSelect('tax_master')}>{isEnglish ? 'Tax Information' : 'வரி விவரம்'}</div>}
              {perms.barcodeGenerator && <div className="win-dropdown-item" onClick={() => handleSelect('barcode_gen')}>{isEnglish ? 'BarCode Generator' : 'பார்கோடு உருவாக்கி'}</div>}
            </div>
          )}
        </div>

        {/* TRANSACTIONS MENU */}
        <div className={`win-menubar-item ${openMenu === 'transactions' ? 'open' : ''}`} onClick={() => toggleMenu('transactions')}>
          {isEnglish ? <><u>T</u>ransactions</> : 'பரிவர்த்தனைகள்'}
          {openMenu === 'transactions' && (
            <div className="win-dropdown-menu" style={{ minWidth: 190 }}>
              {perms.purchaseInformation && <div className="win-dropdown-item" onClick={() => handleSelect('purchase_invoice')}>{isEnglish ? 'Purchase Invoice' : 'கொள்முதல் பில்'}</div>}
              {perms.purchaseReturnInformation && <div className="win-dropdown-item" onClick={() => handleSelect('purchase_return')}>{isEnglish ? 'Purchase Return' : 'கொள்முதல் திரும்பல்'}</div>}
              {perms.salesInformation && (
                <div className="win-dropdown-item" onClick={() => handleSelect('sales_billing')}>
                  <span>{isEnglish ? 'Sales Invoice' : 'விற்பனை பில்'}</span>
                  <span style={{ marginLeft: 18 }}>Ctrl+I</span>
                </div>
              )}
              {perms.salesReturnInformation && <div className="win-dropdown-item" onClick={() => handleSelect('sales_return')}>{isEnglish ? 'Sales Return' : 'விற்பனை திரும்பல்'}</div>}
              {perms.voucherInformation && <div className="win-dropdown-item" onClick={() => handleSelect('voucher_entry')}>{isEnglish ? 'Voucher Entry' : 'வவுச்சர் பதிவு'}</div>}
              {perms.receiptInformation && <div className="win-dropdown-item" onClick={() => handleSelect('receipt_entry')}>{isEnglish ? 'Receipt Details' : 'ரசீது விவரம்'}</div>}
              {perms.paymentInformation && <div className="win-dropdown-item" onClick={() => handleSelect('payment_entry')}>{isEnglish ? 'Payment Details' : 'பணம் செலுத்தல்'}</div>}
              {perms.redemption && <div className="win-dropdown-item" onClick={() => handleSelect('redeem_points')}>{isEnglish ? 'Redeem Points' : 'புள்ளிகள் மீட்பு'}</div>}
              {perms.stockConvertor && <div className="win-dropdown-item" onClick={() => handleSelect('stock_conversion')}>{isEnglish ? 'Stock Conversion' : 'சரக்கு மாற்றம்'}</div>}
              {perms.stockUpdate && <div className="win-dropdown-item" onClick={() => handleSelect('stock_update')}>{isEnglish ? 'Stock Update' : 'சரக்கு புதுப்பிப்பு'}</div>}
              <div className="win-dropdown-item" style={{ borderTop: '1px solid #C0C0C0', fontWeight: 'bold', color: '#000080' }} onClick={() => handleSelect('shop_transfer')}>
                {isEnglish ? 'Shop-to-Shop Transfer (Send / Receive)' : 'கடைக்கு கடை சரக்கு மாற்றம்'}
              </div>
              <div className="win-dropdown-item" style={{ fontWeight: 'bold', color: '#0F766E' }} onClick={() => handleSelect('staff_attendance')}>
                {isEnglish ? 'Staff Attendance & Fingerprint' : 'ஊழியர் வருகை & பயோமெட்ரிக்'}
              </div>
              {(isAdmin || hasAnyShopManagerPermission(perms)) && (
                <div className="win-dropdown-item" style={{ fontWeight: 'bold', color: '#1F4E63', borderTop: '1px dashed #CBD5E1' }} onClick={() => handleSelect('shop_manager')}>
                  {isEnglish ? 'Shop Staff, Shifts, Salary & Expenses' : 'கடை ஊழியர், ஷிப்ட் & செலவுகள்'}
                </div>
              )}
            </div>
          )}
        </div>

        {/* REPORTS MENU (Vanigam 8-category cascading flyouts) */}
        <div className={`win-menubar-item ${openMenu === 'reports' ? 'open' : ''}`} onClick={() => toggleMenu('reports')}>
          {isEnglish ? <><u>R</u>eports</> : 'அறிக்கைகள்'}
          {openMenu === 'reports' && (
            <div className="win-dropdown-menu" style={{ minWidth: 190 }} onClick={e => e.stopPropagation()}>
              {[
                {
                  key: 'supplier',
                  visible: perms.supplierReport,
                  labelEn: 'Supplier',
                  labelTa: 'விநியோகஸ்தர்',
                  items: [
                    { mod: 'report:supplier:supplier_list', en: 'Supplier List', ta: 'விநியோகஸ்தர் பட்டியல்' },
                    { mod: 'report:supplier:supplier_balance', en: 'Supplier Balance', ta: 'விநியோகஸ்தர் பாக்கி' },
                    { mod: 'report:supplier:supplier_ledger', en: 'Supplier Ledger', ta: 'விநியோகஸ்தர் கணக்கு' }
                  ]
                },
                {
                  key: 'customer',
                  visible: perms.customerReport,
                  labelEn: 'Customer',
                  labelTa: 'வாடிக்கையாளர்',
                  items: [
                    { mod: 'report:customer:customer_list', en: 'Customer List', ta: 'வாடிக்கையாளர் பட்டியல்' },
                    { mod: 'report:customer:customer_balance', en: 'Customer Balance', ta: 'வாடிக்கையாளர் பாக்கி' },
                    { mod: 'report:customer:customer_ledger', en: 'Customer Ledger', ta: 'வாடிக்கையாளர் கணக்கு' },
                    { mod: 'report:customer:areawise_cust_list', en: 'Areawise Customer List', ta: 'பகுதி வாரியான பட்டியல்' },
                    { mod: 'report:customer:areawise_cust_bal', en: 'Areawise Customer Balance', ta: 'பகுதி வாரியான பாக்கி' },
                    { mod: 'report:customer:reward_points_history', en: 'Reward Points History', ta: 'புள்ளி வரலாறு' },
                    { mod: 'report:customer:customer_rewards', en: 'Customer Points', ta: 'வாடிக்கையாளர் புள்ளிகள்' },
                    { mod: 'report:customer:receipt_details', en: 'Receipt Details', ta: 'ரசீது விவரம்' },
                    { mod: 'report:customer:non_visited_customers', en: 'Non Visited Customers', ta: 'வராத வாடிக்கையாளர்' }
                  ]
                },
                {
                  key: 'stock',
                  visible: perms.stockDetails,
                  labelEn: 'Stock',
                  labelTa: 'சரக்கு',
                  items: [
                    { mod: 'report:stock:supplierwise_stock', en: 'Supplierwise Stock Status', ta: 'விநியோகஸ்தர் சரக்கு' },
                    { mod: 'report:stock:total_stock', en: 'Total Stock', ta: 'மொத்த சரக்கு' },
                    { mod: 'report:stock:category_stock', en: 'Category-Wise Stock', ta: 'பிரிவு சரக்கு' },
                    { mod: 'report:stock:product_ledger', en: 'Product Ledger', ta: 'பொருள் கணக்கு' },
                    { mod: 'report:stock:non_moving', en: 'Non Moving Items', ta: 'விற்பனை ஆகாதவை' },
                    { mod: 'report:stock:stock_statement', en: 'Stock Statement', ta: 'சரக்கு அறிக்கை' },
                    { mod: 'report:stock:fast_moving', en: 'Fast Moving Items', ta: 'வேகமாக விற்பனையாகும்' },
                    { mod: 'report:stock:productwise_stock', en: 'Productwise Stock', ta: 'கிளை வாரியான சரக்கு' },
                    { mod: 'report:stock:product_list', en: 'Product List', ta: 'பொருள் பட்டியல்' },
                    { mod: 'report:stock:tax_category_product', en: 'Tax Categorywise Product', ta: 'வரி பிரிவு பொருட்கள்' },
                    { mod: 'report:stock:reorder_report', en: 'Reorder Report', ta: 'குறைந்த சரக்கு எச்சரிக்கை' },
                    { mod: 'report:stock:category_reorder', en: 'Categorywise Reorder', ta: 'பிரிவு மறுஆர்டர்' },
                    { mod: 'report:stock:stock_conversion_report', en: 'Stock Conversion Report', ta: 'சரக்கு மாற்ற அறிக்கை' },
                    { mod: 'report:stock:stock_update_report', en: 'Stock Update Report', ta: 'சரக்கு புதுப்பிப்பு அறிக்கை' }
                  ]
                },
                {
                  key: 'sales',
                  visible: perms.salesReport,
                  labelEn: 'Sales',
                  labelTa: 'விற்பனை',
                  items: [
                    { mod: 'report:sales:customer_sales_list', en: 'Customer Sales List', ta: 'வாடிக்கையாளர் விற்பனை பட்டியல்' },
                    { mod: 'report:sales:sales_brief', en: 'Sales Details Brief', ta: 'விற்பனை சுருக்கம்' },
                    { mod: 'report:sales:sales_full', en: 'Sales Details Full', ta: 'முழு விற்பனை விவரம்' },
                    { mod: 'report:sales:userwise_sales_brief', en: 'Userwise Sales Brief', ta: 'பயனர் சுருக்க விற்பனை' },
                    { mod: 'report:sales:categorized_daily_sales', en: 'Categorized Daily Sales', ta: 'பிரிவு தினசரி விற்பனை' },
                    { mod: 'report:sales:userwise_daily_sales', en: 'Userwise Daily Sales', ta: 'பயனர் தினசரி விற்பனை' },
                    { mod: 'report:sales:counterwise_sales', en: 'Counterwise Sales', ta: 'கடை வாரியான விற்பனை' },
                    { mod: 'report:sales:counterwise_userwise_sales', en: 'Counterwise Userwise Sales', ta: 'கடை & பயனர் விற்பனை' },
                    { mod: 'report:sales:product_wise_sales', en: 'Product Wise Sales', ta: 'பொருள் வாரியான விற்பனை' },
                    { mod: 'report:sales:customer_wise_sales', en: 'Customer Wise Sales Brief', ta: 'வாடிக்கையாளர் விற்பனை சுருக்கம்' },
                    { mod: 'report:sales:customer_sales_full', en: 'Customer Wise Sales Full', ta: 'வாடிக்கையாளர் முழு விற்பனை' },
                    { mod: 'report:sales:deleted_sales_brief', en: 'Deleted Sales - Brief', ta: 'நீக்கப்பட்ட விற்பனை சுருக்கம்' },
                    { mod: 'report:sales:deleted_sales_full', en: 'Deleted Sales - Full', ta: 'நீக்கப்பட்ட விற்பனை முழுமை' },
                    { mod: 'report:sales:daily_sales', en: 'Daily Sales', ta: 'தினசரி விற்பனை' },
                    { mod: 'report:sales:daily_profit_report', en: 'Daily Profit Report', ta: 'தினசரி லாப அறிக்கை' },
                    { mod: 'report:sales:sodexho_statement', en: 'Sodexho Statement', ta: 'வவுச்சர் / Sodexho அறிக்கை' },
                    { mod: 'report:sales:category_wise_sales', en: 'Categorywise Productwise Sales', ta: 'பிரிவு வாரியான விற்பனை' },
                    { mod: 'report:sales:rate_alter_report', en: 'Rate Alter Report', ta: 'விலை மாற்ற அறிக்கை' },
                    { mod: 'report:sales:credit_sales', en: 'Credit Sales Brief', ta: 'கடன் விற்பனை சுருக்கம்' },
                    { mod: 'report:sales:credit_sales_full', en: 'Credit Sales Full', ta: 'முழு கடன் விற்பனை' }
                  ]
                },
                {
                  key: 'sales_return',
                  visible: perms.salesReturnReport,
                  labelEn: 'Sales Return',
                  labelTa: 'விற்பனை திரும்பல்',
                  items: [
                    { mod: 'report:sales_return:sales_return_brief', en: 'Sales Return Brief', ta: 'திரும்பல் சுருக்கம்' },
                    { mod: 'report:sales_return:sales_return_full', en: 'Sales Return Full', ta: 'முழு திரும்பல் விவரம்' }
                  ]
                },
                {
                  key: 'purchase',
                  visible: perms.purchaseReport,
                  labelEn: 'Purchase',
                  labelTa: 'கொள்முதல்',
                  items: [
                    { mod: 'report:purchase:purchase_brief', en: 'Purchase Details Brief', ta: 'கொள்முதல் சுருக்கம்' },
                    { mod: 'report:purchase:purchase_full', en: 'Purchase Details Full', ta: 'முழு கொள்முதல்' },
                    { mod: 'report:purchase:product_wise_purchase', en: 'Product wise Purchase', ta: 'பொருள் கொள்முதல்' },
                    { mod: 'report:purchase:today_purchase', en: "Today's Purchase", ta: 'இன்றைய கொள்முதல்' }
                  ]
                },
                {
                  key: 'purchase_return',
                  visible: perms.purchaseReturnReport,
                  labelEn: 'Purchase Return',
                  labelTa: 'கொள்முதல் திரும்பல்',
                  items: [
                    { mod: 'report:purchase_return:purchase_return_brief', en: 'Purchase Return Brief', ta: 'கொள்முதல் திரும்பல் சுருக்கம்' },
                    { mod: 'report:purchase_return:purchase_return_full', en: 'Purchase Return Full', ta: 'கொள்முதல் முழு திரும்பல்' }
                  ]
                },
                {
                  key: 'accounts',
                  visible: perms.accountsReports,
                  labelEn: 'Accounts',
                  labelTa: 'கணக்கு',
                  items: [
                    { mod: 'day_end_report', en: 'Day End Report', ta: 'நாள் இறுதி அறிக்கை' },
                    { mod: 'report:accounts:day_book', en: 'Day Book', ta: 'தினசரி கணக்கு' },
                    { mod: 'report:accounts:bank_book', en: 'Bank Book', ta: 'வங்கி புத்தகம்' },
                    { mod: 'report:accounts:cash_book', en: 'Cash Book', ta: 'ரொக்கப் புத்தகம்' },
                    { mod: 'report:accounts:ledger_transactions', en: 'Ledger Transactions', ta: 'லெட்ஜர் பரிவர்த்தனைகள்' },
                    { mod: 'report:accounts:cheque_details', en: 'Cheque Details', ta: 'காசோலை விவரம்' },
                    { mod: 'report:accounts:output_tax_gstr1', en: 'Output Tax', ta: 'விற்பனை வரி' },
                    { mod: 'report:accounts:output_tax_elaborate', en: 'Output Tax Elaborate', ta: 'விரிவான விற்பனை வரி' },
                    { mod: 'report:accounts:input_tax_gstr2', en: 'Input Tax', ta: 'கொள்முதல் வரி' },
                    { mod: 'report:accounts:input_tax_elaborate', en: 'Input Tax Elaborate', ta: 'விரிவான கொள்முதல் வரி' },
                    { mod: 'report:accounts:profit_brief', en: 'Profit Details', ta: 'லாப விவரம்' },
                    { mod: 'report:accounts:vat_report', en: 'VAT / Tax Summary', ta: 'வரி சுருக்கம்' },
                    { mod: 'report:accounts:category_profit', en: 'Categorywise Profit', ta: 'பிரிவு லாபம்' },
                    { mod: 'report:accounts:trial_balance', en: 'Trial Balance', ta: 'இருப்பு சோதனை (Trial Balance)' },
                    { mod: 'report:accounts:gstr_1', en: 'GSTR 1', ta: 'GSTR 1' },
                    { mod: 'report:accounts:gstr_2', en: 'GSTR 2', ta: 'GSTR 2' },
                    { mod: 'report:accounts:ratewise_sales', en: 'Ratewise Sales', ta: 'விலை வகை விற்பனை' }
                  ]
                }
              ]
                .filter(grp => grp.visible)
                .map(grp => {
                  const updateFlyoutTop = (el: HTMLElement) => {
                    const rect = el.getBoundingClientRect();
                    const estH = Math.min(grp.items.length * 24 + 8, window.innerHeight - 16);
                    const minTop = 4 - rect.top;
                    const maxTop = window.innerHeight - 8 - rect.top - estH;
                    const topOffset = Math.max(minTop, Math.min(-2, maxTop));
                    setFlyoutTopByKey(prev => (prev[grp.key] === topOffset ? prev : { ...prev, [grp.key]: topOffset }));
                  };
                  return (
                    <div
                      key={grp.key}
                      className={`win-dropdown-item has-submenu ${openReportSub === grp.key ? 'submenu-open' : ''}`}
                      onMouseEnter={e => {
                        setOpenReportSub(grp.key);
                        updateFlyoutTop(e.currentTarget);
                      }}
                      onClick={e => {
                        updateFlyoutTop(e.currentTarget);
                        setOpenReportSub(prev => (prev === grp.key ? null : grp.key));
                      }}
                    >
                      <span>{isEnglish ? grp.labelEn : grp.labelTa}</span>
                      <span style={{ fontSize: 10 }}>▶</span>
                      <div
                        className="win-flyout-submenu"
                        style={{ top: flyoutTopByKey[grp.key] ?? -2 }}
                        onClick={e => e.stopPropagation()}
                      >
                        {grp.items.map(sub => (
                          <div
                            key={sub.mod}
                            className="win-dropdown-item"
                            onClick={() => handleSelect(sub.mod)}
                          >
                            {isEnglish ? sub.en : sub.ta}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              {!perms.salesReport && !perms.salesReturnReport && !perms.purchaseReport && !perms.purchaseReturnReport && !perms.stockDetails && !perms.customerReport && !perms.supplierReport && !perms.accountsReports && (
                <div className="win-dropdown-item" style={{ color: '#6B7280', cursor: 'default' }}>
                  {isEnglish ? 'No reports enabled for user' : 'பயனருக்கு அறிக்கைகள் இல்லை'}
                </div>
              )}
            </div>
          )}
        </div>

        {/* SHOP MANAGER QUICK NAVBAR ENTRY (Hidden cleanly from plain Cashiers) */}
        {(isAdmin || hasAnyShopManagerPermission(perms)) && (
          <div
            className={`win-menubar-item ${activeModule === 'shop_manager' ? 'open' : ''}`}
            style={{ fontWeight: 'bold', color: '#1F4E63' }}
            onClick={() => handleSelect('shop_manager')}
            title={isEnglish ? 'Open Shop Manager Console (Staff, Shifts, Salary, Rent, Expenses & Profit)' : 'கடை மேலாளர் கட்டுப்பாட்டகம்'}
          >
            {isEnglish ? 'Shop Staff, Shifts, Salary & Expenses' : 'கடை ஊழியர், ஷிப்ட் & செலவுகள்'}
          </div>
        )}

        {/* SETTINGS MENU (Before Exit in navbar) */}
        <div className="win-menubar-item" onClick={() => { setOpenMenu(null); onOpenSettings(); }} title={isEnglish ? 'Settings & Hardware Configuration' : 'அமைப்புகள்'}>
          {isEnglish ? <><u>S</u>ettings</> : 'அமைப்புகள்'}
        </div>

        {/* EXIT -> Redirects cleanly to Login Screen */}
        <div className="win-menubar-item" onClick={handleExitToLogin} title={isEnglish ? 'Exit to Login Screen' : 'உள்நுழைவு திரைக்குத் திரும்பு'}>
          {isEnglish ? <><u>E</u>xit</> : 'வெளியேறு'}
        </div>

        {/* LIVE OFFLINE / SYNC STATUS PILL */}
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, paddingRight: 8 }}>
          <button
            type="button"
            onClick={() => {
              if (authRequired) {
                window.dispatchEvent(new CustomEvent('barakah:auth-required', { detail: { status: 401, message: 'Session expired or offline authorization must be verified online to resume sync.' } }));
              } else if (rejectedCount > 0 || outcomeUnknownCount > 0) {
                setRejectedDialogOpen(true);
              } else {
                void syncNow();
              }
            }}
            title={
              outboxUnreadable
                ? 'Sync queue quarantine error — inspect local storage before clearing'
                : authRequired
                  ? 'Authentication expired — sign in again to resume cloud sync'
                  : rejectedCount > 0
                    ? `${rejectedCount} rejected operation(s) preserved in queue — review before retrying`
                    : outcomeUnknownCount > 0
                      ? `${outcomeUnknownCount} operation(s) awaiting receipt verification`
                      : isOnline
                        ? (pendingCount > 0 ? `${pendingCount} bill(s) pending cloud sync — click to sync now` : 'Online & Synced')
                        : 'Offline Mode — bills are saved locally and auto-sync when internet returns'
            }
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2px 8px',
              borderRadius: 999,
              border: '1px solid #94A3B8',
              background:
                statusKind === 'rejected' || statusKind === 'storage_error' || statusKind === 'offline'
                  ? '#FEE2E2'
                  : statusKind === 'pending' || statusKind === 'outcome_unknown' || statusKind === 'auth_required'
                    ? '#FEF3C7'
                    : '#DCFCE7',
              color:
                statusKind === 'rejected' || statusKind === 'storage_error' || statusKind === 'offline'
                  ? '#991B1B'
                  : statusKind === 'pending' || statusKind === 'outcome_unknown' || statusKind === 'auth_required'
                    ? '#92400E'
                    : '#166534',
              fontSize: 11,
              fontWeight: 700,
              cursor: 'pointer'
            }}
          >
            <span style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background:
                statusKind === 'rejected' || statusKind === 'storage_error' || statusKind === 'offline'
                  ? '#DC2626'
                  : statusKind === 'pending' || statusKind === 'outcome_unknown' || statusKind === 'auth_required'
                    ? '#D97706'
                    : '#16A34A'
            }} />
            {isSyncing
              ? (isEnglish ? 'Syncing...' : 'ஒத்திசைக்கிறது...')
              : outboxUnreadable
                ? (isEnglish ? 'Sync Storage Error' : 'சேமிப்புப் பிழை')
                : authRequired
                  ? (isEnglish ? 'Auth Required' : 'உள்நுழைவு தேவை')
                  : rejectedCount > 0
                    ? (isEnglish ? `Rejected (${rejectedCount})` : `நிராகரிக்கப்பட்டது (${rejectedCount})`)
                    : outcomeUnknownCount > 0
                      ? (isEnglish ? `Verify Sync (${outcomeUnknownCount})` : `சரிபார்க்கவும் (${outcomeUnknownCount})`)
                      : !isOnline
                        ? (isEnglish ? `Offline (${pendingCount} queued)` : `ஆஃப்லைன் (${pendingCount})`)
                        : pendingCount > 0
                          ? (isEnglish ? `Pending Sync (${pendingCount})` : `ஒத்திசைவு நிலுவை (${pendingCount})`)
                          : (isEnglish ? 'Online · Synced' : 'ஆன்லைன் · ஒத்திசைவு')}
          </button>
        </div>
      </div>

      {/* Unified Single-Frame POS Workspace Area (Sales Terminal always mounted + Overlay Dialogs on top) */}
      <div style={{
        flex: 1,
        position: 'relative',
        background: 'var(--win-bg)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden'
      }}>
        <ErrorBoundary title="POS Workspace Recovery">
          {children}
        </ErrorBoundary>
      </div>
      <RejectedSyncDialog
        open={rejectedDialogOpen}
        onClose={() => setRejectedDialogOpen(false)}
        isEnglish={isEnglish}
        isAdmin={isAdmin}
      />
    </div>
  );
};
