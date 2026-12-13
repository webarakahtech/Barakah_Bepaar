import React, { useState, useEffect } from 'react';
import { APP_VERSION_TAG } from '../lib/version';
import { handleGlobalSpatialKeyboardNav } from '../lib/keyboardNav';
import { useNetworkStatus } from '../lib/offlineSync';
import { posAlert, posConfirm } from '../lib/posDialog';
import { getPermissionsForUser, UserLevel } from '../lib/userStore';
import { ErrorBoundary } from './ErrorBoundary';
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
  const [appExited, setAppExited] = useState(false);
  const { isOnline, isSyncing, pendingCount, syncNow } = useNetworkStatus();
  const perms = getPermissionsForUser(currentUser?.username || 'USER', currentUser?.role as UserLevel);
  const isAdmin = currentUser?.role === 'Administrator';

  // Global 2D keyboard navigation across tabs, fields, summary boxes, and grid cells
  useEffect(() => {
    window.addEventListener('keydown', handleGlobalSpatialKeyboardNav);
    return () => window.removeEventListener('keydown', handleGlobalSpatialKeyboardNav);
  }, []);

  const toggleMenu = (menu: string) => {
    setOpenMenu(openMenu === menu ? null : menu);
  };

  const handleSelect = (moduleName: string) => {
    setOpenMenu(null);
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
            {activeModule !== 'sales_billing' && MODULE_LABELS[activeModule] && (
              <span style={{ marginLeft: 8, padding: '1px 6px', background: '#FEF3C7', color: '#92400E', borderRadius: 2, fontSize: 10 }}>
                {MODULE_LABELS[activeModule]} (Overlay Open · Esc to return)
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
              {perms.stockConvertor && <div className="win-dropdown-item" onClick={() => handleSelect('stock_conversion')}>{isEnglish ? 'Stock Convertion' : 'சரக்கு மாற்றம்'}</div>}
              {perms.stockUpdate && <div className="win-dropdown-item" onClick={() => handleSelect('stock_update')}>{isEnglish ? 'Stock Update' : 'சரக்கு புதுப்பிப்பு'}</div>}
              <div className="win-dropdown-item" style={{ borderTop: '1px solid #C0C0C0', fontWeight: 'bold', color: '#000080' }} onClick={() => handleSelect('shop_transfer')}>
                {isEnglish ? 'Shop-to-Shop Transfer (Send / Receive)' : 'கடைக்கு கடை சரக்கு மாற்றம்'}
              </div>
              <div className="win-dropdown-item" style={{ fontWeight: 'bold', color: '#0F766E' }} onClick={() => handleSelect('staff_attendance')}>
                {isEnglish ? 'Staff Attendance & Fingerprint' : 'ஊழியர் வருகை & பயோமெட்ரிக்'}
              </div>
            </div>
          )}
        </div>

        {/* REPORTS MENU */}
        <div className={`win-menubar-item ${openMenu === 'reports' ? 'open' : ''}`} onClick={() => toggleMenu('reports')}>
          {isEnglish ? <><u>R</u>eports</> : 'அறிக்கைகள்'}
          {openMenu === 'reports' && (
            <div className="win-dropdown-menu">
              {perms.salesReport && <div className="win-dropdown-item" onClick={() => handleSelect('sales_reports')}>{isEnglish ? 'Sales Reports' : 'விற்பனை அறிக்கை'}</div>}
              {perms.salesReport && <div className="win-dropdown-item" onClick={() => handleSelect('sales_return_reports')}>{isEnglish ? 'Sales Return Reports' : 'விற்பனை திரும்பல் அறிக்கை'}</div>}
              {perms.stockDetails && <div className="win-dropdown-item" onClick={() => handleSelect('purchase_reports')}>{isEnglish ? 'Purchase Reports' : 'கொள்முதல் அறிக்கை'}</div>}
              {perms.stockDetails && <div className="win-dropdown-item" onClick={() => handleSelect('stock_reports')}>{isEnglish ? 'Stock Reports' : 'சரக்கு அறிக்கை'}</div>}
              {perms.customerReport && <div className="win-dropdown-item" onClick={() => handleSelect('customer_reports')}>{isEnglish ? 'Customer Reports' : 'வாடிக்கையாளர் அறிக்கை'}</div>}
              {perms.supplierReport && <div className="win-dropdown-item" onClick={() => handleSelect('supplier_reports')}>{isEnglish ? 'Supplier Reports' : 'விநியோகஸ்தர் அறிக்கை'}</div>}
              {perms.accountsReports && <div className="win-dropdown-item" onClick={() => handleSelect('profit_reports')}>{isEnglish ? 'Profit & Accounts (GST)' : 'லாபம் & கணக்கு (GST)'}</div>}
              {perms.accountsReports && <div className="win-dropdown-item" onClick={() => handleSelect('day_end_report')}>{isEnglish ? 'Day End Report' : 'நாள் இறுதி அறிக்கை'}</div>}
              {!perms.salesReport && !perms.stockDetails && !perms.customerReport && !perms.supplierReport && !perms.accountsReports && (
                <div className="win-dropdown-item" style={{ color: '#6B7280', cursor: 'default' }}>
                  {isEnglish ? 'No reports enabled for user' : 'பயனருக்கு அறிக்கைகள் இல்லை'}
                </div>
              )}
            </div>
          )}
        </div>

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
            onClick={() => { void syncNow(); }}
            title={
              isOnline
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
              background: isOnline ? (pendingCount > 0 ? '#FEF3C7' : '#DCFCE7') : '#FEE2E2',
              color: isOnline ? (pendingCount > 0 ? '#92400E' : '#166534') : '#991B1B',
              fontSize: 11,
              fontWeight: 700,
              cursor: 'pointer'
            }}
          >
            <span style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: isOnline ? (pendingCount > 0 ? '#D97706' : '#16A34A') : '#DC2626'
            }} />
            {isSyncing
              ? (isEnglish ? 'Syncing...' : 'ஒத்திசைக்கிறது...')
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
    </div>
  );
};
