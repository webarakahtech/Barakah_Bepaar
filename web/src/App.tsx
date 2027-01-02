import React, { Suspense, lazy, useState, useEffect, useRef } from 'react';
import { MdiShell } from './components/MdiShell';
import { LoginScreen } from './components/LoginScreen';
import { SettingsModal, AppSettings } from './components/SettingsModal';
import { PosDialogHost } from './components/PosDialogHost';
import { APP_VERSION } from './lib/version';
import {
  BARAKAH_AUTH_REQUIRED_EVENT,
  BARAKAH_AUTH_VALIDATED_EVENT,
  cacheOfflineCredential,
  checkAndEnforceActiveAuthExpiry,
  fetchStoreFromApi,
  getApiSessionIdentity,
  getApiToken,
  getNextAuthExpiryTimestampMs,
  isDevLoginFallbackAllowed,
  isOfflineAuthorizationExpired,
  loginWithApi,
  logoutApi,
  revalidateServerAuth
} from './lib/apiClient';
import { useModalFocusTrap } from './lib/useModalFocusTrap';
import {
  bootstrapDesktopSqliteForSession,
  getActiveSyncPromise,
  getLocalStoreEpoch,
  getOutcomeUnknownCount,
  getPendingOutboxCount,
  getPersistedStoreRevision,
  getRejectedOutboxCount,
  hasPendingAdminSync,
  hasSqliteDesktopBridge,
  initOfflineSyncEngine,
  mirrorCatalogSnapshotToDesktopSqlite,
  resolveDesktopAuthScope,
  setPersistedStoreRevision,
  STORE_SYNCED_EVENT,
  syncOfflineData,
  wasOnlineAutoSyncTriggeredWithin
} from './lib/offlineSync';
import { hydrateAdminStoreDefaults, loadAdminStore, saveAdminStore } from './lib/shopStore';
import { getPermissionsForUser, hasAnyShopManagerPermission, savePermissionsForUser, UserLevel } from './lib/userStore';
import {
  evaluateShopActivationReadiness,
  type InitialSyncStatus,
  isCatalogSyncReadyForSession,
  markCatalogSyncReadyForSession
} from './lib/desktopReadiness';
import './styles/classicTheme.css';

const AdminLayout = lazy(() => import('./components/admin/AdminLayout').then(m => ({ default: m.AdminLayout })));
const DesktopDownloadPage = lazy(() => import('./components/DesktopDownloadPage').then(m => ({ default: m.DesktopDownloadPage })));
const PosBillingScreen = lazy(() => import('./components/PosBillingScreen').then(m => ({ default: m.PosBillingScreen })));
const CategoryMasterScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.CategoryMasterScreen })));
const ProductMasterScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.ProductMasterScreen })));
const CustomerMasterScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.CustomerMasterScreen })));
const SupplierMasterScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.SupplierMasterScreen })));
const LedgerMasterScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.LedgerMasterScreen })));
const BarcodeGeneratorScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.BarcodeGeneratorScreen })));
const DenominationScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.DenominationScreen })));
const PaidInOutScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.PaidInOutScreen })));
const DayEndReportScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.DayEndReportScreen })));
const GenericMasterUtilityScreen = lazy(() => import('./components/MasterScreens').then(m => ({ default: m.GenericMasterUtilityScreen })));
const UserMasterScreen = lazy(() => import('./components/UserScreens').then(m => ({ default: m.UserMasterScreen })));
const UserConfigurationScreen = lazy(() => import('./components/UserScreens').then(m => ({ default: m.UserConfigurationScreen })));
const SalesReturnScreen = lazy(() => import('./components/TransactionScreens').then(m => ({ default: m.SalesReturnScreen })));
const PurchaseInvoiceScreen = lazy(() => import('./components/TransactionScreens').then(m => ({ default: m.PurchaseInvoiceScreen })));
const VoucherEntryScreen = lazy(() => import('./components/TransactionScreens').then(m => ({ default: m.VoucherEntryScreen })));
const RedeemPointsScreen = lazy(() => import('./components/TransactionScreens').then(m => ({ default: m.RedeemPointsScreen })));
const ReceiptPaymentScreen = lazy(() => import('./components/TransactionScreens').then(m => ({ default: m.ReceiptPaymentScreen })));
const StockUtilityScreen = lazy(() => import('./components/TransactionScreens').then(m => ({ default: m.StockUtilityScreen })));
const ShopTransferScreen = lazy(() => import('./components/ShopTransferScreen').then(m => ({ default: m.ShopTransferScreen })));
const PosAttendanceScreen = lazy(() => import('./components/PosAttendanceScreen').then(m => ({ default: m.PosAttendanceScreen })));
const PosShopManagerScreen = lazy(() => import('./components/PosShopManagerScreen').then(m => ({ default: m.PosShopManagerScreen })));
const ReportsScreen = lazy(() => import('./components/ClassicReportsSuite').then(m => ({ default: m.ClassicReportsSuite })));
const CompanyInfoScreen = lazy(() => import('./components/FileUtilityScreens').then(m => ({ default: m.CompanyInfoScreen })));
const CalculatorScreen = lazy(() => import('./components/FileUtilityScreens').then(m => ({ default: m.CalculatorScreen })));
const CalendarScreen = lazy(() => import('./components/FileUtilityScreens').then(m => ({ default: m.CalendarScreen })));
const RepairDatabaseScreen = lazy(() => import('./components/FileUtilityScreens').then(m => ({ default: m.RepairDatabaseScreen })));

const DEFAULT_SETTINGS: AppSettings = {
  language: 'tamil',
  scaleEnabled: false,
  comPort: 'COM1',
  baudRate: '9600 (8-N-1)',
  scaleModel: 'Essae DS-852 / Standard Continuous ASCII',
  cardTerminal: 'Paytm / Pine Labs EDC (Manual Card Tender)'
};

interface ReAuthModalProps {
  prompt: { status: number; message: string } | null;
  currentUser: { username: string; role: string; shopId?: string } | null;
  isEnglish: boolean;
  password: string;
  error: string;
  submitting: boolean;
  onPasswordChange: (val: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onLogOff: () => void;
}

const ReAuthModal: React.FC<ReAuthModalProps> = ({
  prompt,
  currentUser,
  isEnglish,
  password,
  error,
  submitting,
  onPasswordChange,
  onSubmit,
  onLogOff
}) => {
  const isOpen = Boolean(prompt && currentUser);
  const dialogRef = useRef<HTMLFormElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  useModalFocusTrap({
    isOpen,
    containerRef: dialogRef,
    initialFocusRef: passwordInputRef,
    higherModalSelector: '[data-bb-top-modal="pos-dialog"]',
    onClose: () => {
      // Security re-authentication modal cannot be dismissed with Escape;
      // user must either verify online or explicitly click Log Off / Switch User.
    }
  });

  if (!prompt || !currentUser) return null;
  const pendingTotal = getPendingOutboxCount();

  return (
    <div
      className="win-modal-overlay"
      data-bb-top-modal="auth-reauth"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 240000,
        background: 'rgba(15, 23, 42, 0.72)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16
      }}
    >
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Session Re-Authentication Required"
        tabIndex={-1}
        onSubmit={onSubmit}
        style={{
          width: '100%',
          maxWidth: 420,
          background: '#FFFFFF',
          color: '#0F172A',
          borderRadius: 12,
          padding: 20,
          boxShadow: '0 20px 50px rgba(0,0,0,0.35)',
          border: '1px solid #CBD5E1'
        }}
      >
        <h3 style={{ margin: '0 0 8px', fontSize: 16, fontWeight: 700, color: '#991B1B' }}>
          {isEnglish ? 'Online Re-Authentication Required' : 'மீண்டும் உள்நுழைய வேண்டும்'}
        </h3>
        <p style={{ margin: '0 0 12px', fontSize: 12.5, lineHeight: 1.5, color: '#334155' }}>
          {prompt.message}
        </p>
        {pendingTotal > 0 && (
          <div style={{ marginBottom: 12, padding: '8px 10px', borderRadius: 8, background: '#FEF3C7', color: '#92400E', fontSize: 12, fontWeight: 600 }}>
            {isEnglish
              ? `${pendingTotal} pending transaction(s) are safely preserved locally and will resume syncing after verification.`
              : `${pendingTotal} நிலுவை பரிவர்த்தனைகள் பாதுகாப்பாக சேமிக்கப்பட்டுள்ளன.`}
          </div>
        )}
        <div style={{ marginBottom: 10 }}>
          <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, marginBottom: 4 }}>Account</label>
          <input
            type="text"
            readOnly
            value={`${currentUser.username} (${currentUser.role}${currentUser.shopId ? ` · ${currentUser.shopId}` : ''})`}
            style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid #CBD5E1', background: '#F8FAFC', fontSize: 12.5 }}
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, marginBottom: 4 }}>Password</label>
          <input
            ref={passwordInputRef}
            type="password"
            autoFocus
            value={password}
            onChange={e => onPasswordChange(e.target.value)}
            placeholder="Enter password to verify & resume sync"
            style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid #94A3B8', fontSize: 13 }}
          />
        </div>
        {error && (
          <div style={{ marginBottom: 10, padding: '7px 10px', borderRadius: 6, background: '#FEE2E2', color: '#991B1B', fontSize: 12 }}>
            {error}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            onClick={onLogOff}
            style={{ padding: '7px 12px', borderRadius: 6, border: '1px solid #CBD5E1', background: '#F1F5F9', color: '#0F172A', fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}
          >
            {isEnglish ? 'Log Off / Switch User' : 'வெளியேறு'}
          </button>
          <button
            type="submit"
            disabled={submitting}
            style={{ padding: '7px 14px', borderRadius: 6, border: 'none', background: '#0F766E', color: '#FFFFFF', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}
          >
            {submitting ? 'Verifying...' : (isEnglish ? 'Verify & Resume Sync' : 'சரிபார்த்து தொடரவும்')}
          </button>
        </div>
      </form>
    </div>
  );
};

export const App: React.FC = () => {
  /* Tab-scoped session storage matching apiClient.ts bearer token isolation */
  const getStorage = () => sessionStorage;

  const [currentUser, setCurrentUser] = useState<{ username: string; role: string; shopId?: string } | null>(() => {
    try {
      const saved = getStorage().getItem('barakah_user');
      if (!saved) {
        localStorage.removeItem('barakah_user');
        return null;
      }
      return JSON.parse(saved);
    } catch {
      return null;
    }
  });

  const [routePath, setRoutePath] = useState<string>(() => {
    if (typeof window === 'undefined') return '/';
    const clean = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
    return clean === '/download' ? '/download' : '/';
  });

  const [initialSyncState, setInitialSyncState] = useState<{ status: InitialSyncStatus; error: string }>(() => {
    try {
      const err = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('barakah_initial_sync_error') || '' : '';
      return err ? { status: 'error', error: err } : { status: 'idle', error: '' };
    } catch {
      return { status: 'idle', error: '' };
    }
  });
  const [retrySyncSeq, setRetrySyncSeq] = useState(0);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const clean = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
      setRoutePath(clean === '/download' ? '/download' : '/');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigateAppRoute = (nextPath: '/' | '/download') => {
    setRoutePath(nextPath);
    if (typeof window !== 'undefined' && window.history?.pushState) {
      const current = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
      if (current !== nextPath) {
        window.history.pushState({}, '', nextPath);
      }
    }
  };
  const [activeModule, setActiveModule] = useState<string>('sales_billing');
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [swUpdateReg, setSwUpdateReg] = useState<ServiceWorkerRegistration | null>(null);
  const [swUpdateNotice, setSwUpdateNotice] = useState<string | null>(null);

  useEffect(() => {
    const onSwUpdate = (e: Event) => {
      const reg = (e as CustomEvent<{ registration?: ServiceWorkerRegistration }>).detail?.registration;
      if (reg) setSwUpdateReg(reg);
    };
    window.addEventListener('barakah:sw-update-available', onSwUpdate);
    return () => window.removeEventListener('barakah:sw-update-available', onSwUpdate);
  }, []);

  const handleApplySwUpdate = () => {
    if (getPendingOutboxCount() > 0 || hasPendingAdminSync()) {
      setSwUpdateNotice('Unsynced offline bills/changes detected. Please sync before refreshing.');
      return;
    }
    if (swUpdateReg?.waiting) {
      let reloaded = false;
      navigator.serviceWorker?.addEventListener('controllerchange', () => {
        if (!reloaded) {
          reloaded = true;
          window.location.reload();
        }
      });
      swUpdateReg.waiting.postMessage({ type: 'SKIP_WAITING' });
    } else {
      window.location.reload();
    }
  };
  const [appSettings, setAppSettings] = useState<AppSettings>(() => {
    try {
      const savedFull = localStorage.getItem('barakah_pos_terminal_settings_v1');
      if (savedFull) {
        const parsed = JSON.parse(savedFull) as Partial<AppSettings>;
        const savedLang = localStorage.getItem('barakah_language');
        return {
          ...DEFAULT_SETTINGS,
          ...parsed,
          language:
            savedLang === 'tamil' || savedLang === 'english'
              ? savedLang
              : parsed.language === 'tamil' || parsed.language === 'english'
                ? parsed.language
                : DEFAULT_SETTINGS.language
        };
      }
      const savedLang = localStorage.getItem('barakah_language');
      if (savedLang === 'tamil' || savedLang === 'english') {
        return { ...DEFAULT_SETTINGS, language: savedLang };
      }
    } catch {}
    return DEFAULT_SETTINGS;
  });
  const [adminPreviewClassicPos, setAdminPreviewClassicPos] = useState<boolean>(false);

  const isEnglish = appSettings.language === 'english';

  // Global Ctrl+I returns to Sales Terminal (closes any overlay), Esc closes active overlay back to Sales Terminal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[data-bb-top-modal]')) return;
      if (e.ctrlKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        setActiveModule('sales_billing');
      } else if (e.key === 'Escape' && activeModule !== 'sales_billing' && activeModule !== 'none' && !isSettingsOpen) {
        e.preventDefault();
        setActiveModule(activeModule === 'paid_in_out' ? 'denomination' : 'sales_billing');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeModule, isSettingsOpen]);

  const handleSaveSettings = (newSettings: AppSettings) => {
    try {
      localStorage.setItem('barakah_pos_terminal_settings_v1', JSON.stringify(newSettings));
      localStorage.setItem('barakah_language', newSettings.language);
    } catch {}
    setAppSettings(newSettings);
  };

  const handleToggleLanguage = (isEng: boolean) => {
    const nextLang = isEng ? 'english' : 'tamil';
    setAppSettings(prev => {
      const next = { ...prev, language: nextLang } as AppSettings;
      try {
        localStorage.setItem('barakah_language', nextLang);
        localStorage.setItem('barakah_pos_terminal_settings_v1', JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const handleSelectModule = (moduleName: string) => {
    setActiveModule(moduleName);
  };

  const renderOverlayModule = () => {
    const isAdmin = currentUser?.role === 'Administrator';
    const perms = getPermissionsForUser(currentUser?.username || 'USER', currentUser?.role as UserLevel);
    if (activeModule.startsWith('report:')) {
      return <ReportsScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} reportType={activeModule} currentUser={currentUser} />;
    }
    switch (activeModule) {
      case 'none':
      case 'sales_billing':
        return null;

      case 'category_master':
        return (isAdmin || perms.addProductCategory)
          ? <CategoryMasterScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />
          : null;

      case 'product_master':
        return (isAdmin || perms.addProduct || perms.editProduct)
          ? <ProductMasterScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} isAdmin={isAdmin} />
          : null;

      case 'customer_master':
        return (isAdmin || perms.addCustomer)
          ? <CustomerMasterScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />
          : null;

      case 'denomination':
        return (isAdmin || perms.salesInformation || perms.voucherInformation || perms.accountsReports)
          ? (
            <DenominationScreen
              onClose={() => setActiveModule('sales_billing')}
              isEnglish={isEnglish}
              shopId={currentUser?.shopId}
              cashierUsername={currentUser?.username}
              onOpenPaidInOut={() => setActiveModule('paid_in_out')}
            />
          )
          : null;

      case 'day_end_report':
        return (isAdmin || perms.accountsReports || perms.salesReport)
          ? (
            <DayEndReportScreen
              onClose={() => setActiveModule('sales_billing')}
              isEnglish={isEnglish}
              shopId={isAdmin ? undefined : currentUser?.shopId}
            />
          )
          : null;

      case 'sales_return':
        return (isAdmin || perms.salesReturnInformation)
          ? <SalesReturnScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} shopId={currentUser?.shopId} />
          : null;

      case 'purchase_invoice':
        return (isAdmin || perms.purchaseInformation)
          ? <PurchaseInvoiceScreen key="purchase_invoice" onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} shopId={currentUser?.shopId} />
          : null;

      case 'purchase_return':
        return (isAdmin || perms.purchaseReturnInformation)
          ? <PurchaseInvoiceScreen key="purchase_return" onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} isReturn shopId={currentUser?.shopId} />
          : null;

      case 'voucher_entry':
        return (isAdmin || perms.voucherInformation)
          ? (
            <VoucherEntryScreen
              onClose={() => setActiveModule('sales_billing')}
              isEnglish={isEnglish}
              shopId={currentUser?.shopId}
              onOpenLedger={() => setActiveModule('ledger_master')}
            />
          )
          : null;

      case 'redeem_points':
        return (isAdmin || perms.redemption)
          ? <RedeemPointsScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />
          : null;

      case 'receipt_entry':
        return (isAdmin || perms.receiptInformation)
          ? <ReceiptPaymentScreen key="receipt_entry" onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} mode="receipt" shopId={currentUser?.shopId} />
          : null;

      case 'payment_entry':
        return (isAdmin || perms.paymentInformation)
          ? <ReceiptPaymentScreen key="payment_entry" onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} mode="payment" shopId={currentUser?.shopId} />
          : null;

      case 'stock_conversion':
        return (isAdmin || perms.stockConvertor)
          ? <StockUtilityScreen key="stock_conversion" onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} mode="conversion" shopId={currentUser?.shopId} />
          : null;

      case 'stock_update':
        return (isAdmin || perms.stockUpdate)
          ? <StockUtilityScreen key="stock_update" onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} mode="update" shopId={currentUser?.shopId} />
          : null;

      case 'shop_transfer':
        return (isAdmin || perms.stockUpdate || perms.salesInformation)
          ? (
            <ShopTransferScreen
              onClose={() => setActiveModule('sales_billing')}
              isEnglish={isEnglish}
              cashierUsername={currentUser?.username}
              shopId={currentUser?.shopId}
              isAdmin={isAdmin}
            />
          )
          : null;

      case 'staff_attendance':
        return (isAdmin || perms.salesInformation || perms.stockUpdate)
          ? (
            <PosAttendanceScreen
              onClose={() => setActiveModule('sales_billing')}
              isEnglish={isEnglish}
              cashierUsername={currentUser?.username}
              shopId={currentUser?.shopId}
              isAdmin={isAdmin}
            />
          )
          : null;

      case 'shop_manager':
        return (isAdmin || hasAnyShopManagerPermission(perms))
          ? (
            <PosShopManagerScreen
              onClose={() => setActiveModule('sales_billing')}
              isEnglish={isEnglish}
              username={currentUser?.username || 'USER'}
              userLevel={(currentUser?.role as UserLevel) || 'User'}
              shopId={currentUser?.shopId}
            />
          )
          : null;

      case 'sales_reports':
      case 'sales_return_reports':
      case 'purchase_reports':
      case 'stock_reports':
      case 'customer_reports':
      case 'supplier_reports':
      case 'profit_reports':
      case 'accounts_reports':
        return <ReportsScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} reportType={activeModule} currentUser={currentUser} />;

      case 'user_master':
        return isAdmin ? <UserMasterScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} /> : null;

      case 'config':
        return isAdmin ? <UserConfigurationScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} /> : null;

      case 'company_info':
        return (
          <CompanyInfoScreen
            onClose={() => setActiveModule('sales_billing')}
            isEnglish={isEnglish}
            isAdmin={isAdmin}
            shopId={currentUser?.shopId}
          />
        );

      case 'calculator':
        return <CalculatorScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />;

      case 'calendar':
        return (
          <CalendarScreen
            onClose={() => setActiveModule('sales_billing')}
            isEnglish={isEnglish}
            shopId={isAdmin ? undefined : currentUser?.shopId}
          />
        );

      case 'repair_db':
        return <RepairDatabaseScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />;

      case 'paid_in_out':
        return (isAdmin || perms.salesInformation || perms.voucherInformation || perms.accountsReports)
          ? <PaidInOutScreen onClose={() => setActiveModule('denomination')} isEnglish={isEnglish} shopId={currentUser?.shopId} />
          : null;

      case 'supplier_master':
        return (isAdmin || perms.addSupplier)
          ? <SupplierMasterScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />
          : null;

      case 'ledger_master':
        return (isAdmin || perms.addLedger)
          ? <LedgerMasterScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />
          : null;

      case 'barcode_gen':
        return (isAdmin || perms.barcodeGenerator)
          ? <BarcodeGeneratorScreen onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} />
          : null;

      case 'group_master':
        return (isAdmin || perms.addProductCategory || perms.addLedger)
          ? <GenericMasterUtilityScreen key={activeModule} onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} moduleId={activeModule} />
          : null;

      case 'tax_master':
        return (isAdmin || perms.taxInformation)
          ? <GenericMasterUtilityScreen key={activeModule} onClose={() => setActiveModule('sales_billing')} isEnglish={isEnglish} moduleId={activeModule} />
          : null;

      default:
        return null;
    }
  };

  const [authRequiredPrompt, setAuthRequiredPrompt] = useState<{ status: number; message: string } | null>(() => {
    try {
      const savedUser = getStorage().getItem('barakah_user');
      if (!savedUser) return null;
      const identity = getApiSessionIdentity();
      if (!identity && isDevLoginFallbackAllowed()) return null;
      if (isOfflineAuthorizationExpired(identity)) {
        return {
          status: 401,
          message:
            'Offline authorization has expired. Pending local transactions are safely preserved. Please sign in online to continue.'
        };
      }
    } catch {}
    return null;
  });
  const authRequiredPromptRef = useRef(authRequiredPrompt);
  authRequiredPromptRef.current = authRequiredPrompt;
  const [authScheduleVersion, setAuthScheduleVersion] = useState(0);
  const [reAuthPassword, setReAuthPassword] = useState('');
  const [reAuthError, setReAuthError] = useState('');
  const [reAuthSubmitting, setReAuthSubmitting] = useState(false);

  const handleLogOff = () => {
    void logoutApi();
    setAuthRequiredPrompt(null);
    setReAuthPassword('');
    setReAuthError('');
    setCurrentUser(null);
    setAdminPreviewClassicPos(false);
    try {
      getStorage().removeItem('barakah_user');
      /* Also clear the other storage to be safe */
      localStorage.removeItem('barakah_user');
      localStorage.removeItem('bb_admin_active_tab');
      sessionStorage.removeItem('barakah_user');
    } catch {}
    setActiveModule('sales_billing');
  };

  // Initialize offline-first sync engine, handle reconnect / 401/403 auth events,
  // and revalidate server session & permissions BEFORE syncing queued outbox transactions.
  useEffect(() => {
    if (!currentUser) return;
    initOfflineSyncEngine();

    let cancelled = false;
    const setPromptIfChanged = (next: { status: number; message: string }) => {
      setAuthRequiredPrompt(prev =>
        prev && prev.status === next.status && prev.message === next.message ? prev : next
      );
    };

    const runActiveExpiryCheck = (skipEventIfAlreadyOpen = false): boolean => {
      if (cancelled) return false;
      const identity = getApiSessionIdentity();
      if (!identity && isDevLoginFallbackAllowed()) {
        return false;
      }
      if (skipEventIfAlreadyOpen && authRequiredPromptRef.current) {
        return isOfflineAuthorizationExpired(identity);
      }
      const expCheck = checkAndEnforceActiveAuthExpiry();
      if (expCheck.expired) {
        setPromptIfChanged({
          status: 401,
          message:
            expCheck.message ||
            'Offline authorization has expired. Pending local transactions are safely preserved. Please sign in online to continue.'
        });
        return true;
      }
      return false;
    };

    const verifyAndSyncSession = async (isReconnectEvent: boolean) => {
      if (cancelled) return;
      if (hasSqliteDesktopBridge()) {
        const sqlScope = resolveDesktopAuthScope({
          username: currentUser.username,
          role: currentUser.role as UserLevel,
          shopId: currentUser.shopId
        });
        if (sqlScope) {
          try {
            const bootRes = await bootstrapDesktopSqliteForSession(sqlScope, {
              loadStore: loadAdminStore,
              saveStore: saveAdminStore,
              hydrateDefaults: hydrateAdminStoreDefaults
            });
            if (bootRes && bootRes.hydratedFromSqlite && getPersistedStoreRevision() !== null) {
              markCatalogSyncReadyForSession(currentUser.username, currentUser.shopId);
              setInitialSyncState({ status: 'ready', error: '' });
            }
          } catch {
            // Preserve active session continuity if bootstrap encounters transient issues
          }
        }
      }
      if (cancelled) return;
      if (runActiveExpiryCheck(false)) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        if (
          currentUser.role !== 'Administrator' &&
          getPersistedStoreRevision() === null &&
          !isCatalogSyncReadyForSession(currentUser.username, currentUser.shopId)
        ) {
          setInitialSyncState({
            status: 'error',
            error: 'No internet connection and no locally cached shop catalog found. Connect online to activate this terminal.'
          });
        }
        return;
      }

      const token = getApiToken();
      const identity = getApiSessionIdentity();
      if (!token && identity?.authMode !== 'offline_grant' && !identity) return;
      if (!cancelled) {
        setInitialSyncState(prev => ({ status: 'syncing', error: prev.error }));
      }

      const authRes = await revalidateServerAuth({ force: true });
      if (cancelled) return;
      if (!authRes.ok) {
        if (
          !cancelled &&
          currentUser.role !== 'Administrator' &&
          getPersistedStoreRevision() === null &&
          !isCatalogSyncReadyForSession(currentUser.username, currentUser.shopId)
        ) {
          setInitialSyncState({
            status: 'error',
            error:
              authRes.reason === 'auth_required'
                ? authRes.message
                : 'Unable to reach server to verify initial shop activation.'
          });
        }
        if (authRes.reason === 'auth_required') {
          const hasQueuedWork =
            hasPendingAdminSync() ||
            getPendingOutboxCount() > 0 ||
            getRejectedOutboxCount() > 0 ||
            getOutcomeUnknownCount() > 0;
          if (hasQueuedWork || isReconnectEvent || identity?.authMode === 'offline_grant') {
            setPromptIfChanged({ status: authRes.status, message: authRes.message });
          } else {
            handleLogOff();
          }
        } else if (
          identity?.grantExpiresAt &&
          Number.isFinite(Date.parse(identity.grantExpiresAt)) &&
          Date.parse(identity.grantExpiresAt) <= Date.now()
        ) {
          const exp = checkAndEnforceActiveAuthExpiry();
          if (exp.expired) {
            setPromptIfChanged({
              status: 401,
              message:
                exp.message ||
                'Offline authorization has expired. Pending local transactions are safely preserved. Please sign in online to continue.'
            });
          }
        }
        return;
      }

      if (!isOfflineAuthorizationExpired(getApiSessionIdentity())) {
        setAuthRequiredPrompt(null);
      }
      const serverUser = authRes.me.user;
      if (authRes.me.permissions) {
        savePermissionsForUser(serverUser.username, authRes.me.permissions);
      }
      if (
        serverUser.role !== currentUser.role ||
        (serverUser.shopId || '') !== (currentUser.shopId || '') ||
        serverUser.username.toUpperCase() !== currentUser.username.toUpperCase()
      ) {
        const updatedUser = {
          username: serverUser.username,
          role: serverUser.role,
          shopId: serverUser.shopId
        };
        setCurrentUser(updatedUser);
        setAdminPreviewClassicPos(false);
        setActiveModule('sales_billing');
        try {
          getStorage().setItem('barakah_user', JSON.stringify(updatedUser));
        } catch {}
      }

      try {
        const activeSync = getActiveSyncPromise();
        if (isReconnectEvent && activeSync) {
          await activeSync;
        } else if (!isReconnectEvent || !wasOnlineAutoSyncTriggeredWithin(2500)) {
          await syncOfflineData();
        }
        if (cancelled) return;
        const revBeforeFetch = getPersistedStoreRevision();
        const epochBeforeFetch = getLocalStoreEpoch();
        const storeRes = await fetchStoreFromApi();
        if (
          !cancelled &&
          storeRes &&
          !storeRes.empty &&
          storeRes.store &&
          !hasPendingAdminSync() &&
          getPendingOutboxCount() === 0 &&
          getRejectedOutboxCount() === 0 &&
          getOutcomeUnknownCount() === 0
        ) {
          const latestRev = getPersistedStoreRevision();
          const revAdvancedDuringFetch = revBeforeFetch !== null && latestRev !== null && latestRev > revBeforeFetch;
          const epochAdvancedDuringFetch = getLocalStoreEpoch() !== epochBeforeFetch;
          const incomingOld =
            typeof storeRes.storeRevision === 'number' &&
            latestRev !== null &&
            Math.floor(storeRes.storeRevision) < latestRev;
          if (!revAdvancedDuringFetch && !epochAdvancedDuringFetch && !incomingOld) {
            const hydrated = hydrateAdminStoreDefaults(storeRes.store);
            if (saveAdminStore(hydrated, { fromServerSync: true })) {
              if (typeof storeRes.storeRevision === 'number') {
                setPersistedStoreRevision(storeRes.storeRevision);
              }
              if (hasSqliteDesktopBridge()) {
                await mirrorCatalogSnapshotToDesktopSqlite(hydrated, storeRes.storeRevision);
              }
              markCatalogSyncReadyForSession(currentUser.username, currentUser.shopId);
              try {
                sessionStorage.removeItem('barakah_initial_sync_error');
              } catch {}
              setInitialSyncState({ status: 'ready', error: '' });
              window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: hydrated }));
            }
          }
        } else if (!cancelled && storeRes?.empty && currentUser.role !== 'Administrator') {
          setInitialSyncState({
            status: 'error',
            error: 'Central HQ product catalog has not been initialized yet. Contact HQ Admin to initialize products first.'
          });
        }
      } catch (err) {
        if (
          !cancelled &&
          currentUser.role !== 'Administrator' &&
          getPersistedStoreRevision() === null &&
          !isCatalogSyncReadyForSession(currentUser.username, currentUser.shopId)
        ) {
          setInitialSyncState({
            status: 'error',
            error: err instanceof Error ? err.message : 'Unable to sync assigned shop catalog from server.'
          });
        }
      }
    };

    const onAuthRequired = (ev: Event) => {
      const detail = (ev as CustomEvent<{ status?: number; message?: string }>).detail;
      setPromptIfChanged({
        status: detail?.status ?? 401,
        message: detail?.message || 'Session expired or revoked. Sign in online to resume cloud sync (pending transactions are preserved).'
      });
    };
    const onAuthValidated = () => {
      if (isOfflineAuthorizationExpired(getApiSessionIdentity())) {
        return;
      }
      setAuthRequiredPrompt(null);
      setReAuthError('');
      setReAuthPassword('');
      setAuthScheduleVersion(v => v + 1);
    };
    const onOnline = () => {
      void verifyAndSyncSession(true);
    };

    window.addEventListener(BARAKAH_AUTH_REQUIRED_EVENT, onAuthRequired);
    window.addEventListener(BARAKAH_AUTH_VALIDATED_EVENT, onAuthValidated);
    window.addEventListener('online', onOnline);

    if (!runActiveExpiryCheck(false)) {
      void verifyAndSyncSession(false);
    }

    return () => {
      cancelled = true;
      window.removeEventListener(BARAKAH_AUTH_REQUIRED_EVENT, onAuthRequired);
      window.removeEventListener(BARAKAH_AUTH_VALIDATED_EVENT, onAuthValidated);
      window.removeEventListener('online', onOnline);
    };
  }, [currentUser?.username, retrySyncSeq]);

  // Enforce active offline session/grant expiry across open sessions, exact TTL boundary,
  // and laptop suspend/resume (visibilitychange & focus) without re-triggering startup sync loops.
  useEffect(() => {
    if (!currentUser) return;
    let cancelled = false;
    let revalidatedExpiredGrant = false;

    const enforceExpiryNow = (skipEventIfAlreadyOpen: boolean) => {
      if (cancelled) return;
      const identity = getApiSessionIdentity();
      if (!identity && isDevLoginFallbackAllowed()) {
        return;
      }
      if (skipEventIfAlreadyOpen && authRequiredPromptRef.current) {
        return;
      }
      const expCheck = checkAndEnforceActiveAuthExpiry();
      if (expCheck.expired) {
        setAuthRequiredPrompt(prev => {
          const next = {
            status: 401,
            message:
              expCheck.message ||
              'Offline authorization has expired. Pending local transactions are safely preserved. Please sign in online to continue.'
          };
          return prev && prev.status === next.status && prev.message === next.message ? prev : next;
        });
        return;
      }
      if (
        !revalidatedExpiredGrant &&
        identity &&
        identity.authMode !== 'offline_grant' &&
        identity.grantExpiresAt &&
        typeof navigator !== 'undefined' &&
        navigator.onLine
      ) {
        const gExpMs = Date.parse(identity.grantExpiresAt);
        if (Number.isFinite(gExpMs) && gExpMs <= Date.now()) {
          revalidatedExpiredGrant = true;
          void revalidateServerAuth({ force: true }).then(res => {
            if (!cancelled && !res.ok && res.reason === 'network_unavailable') {
              const exp = checkAndEnforceActiveAuthExpiry();
              if (exp.expired) {
                setAuthRequiredPrompt({
                  status: 401,
                  message:
                    exp.message ||
                    'Offline authorization has expired. Pending local transactions are safely preserved. Please sign in online to continue.'
                });
              }
            }
          });
        }
      }
    };

    const onVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      enforceExpiryNow(true);
    };

    window.addEventListener('focus', onVisibilityOrFocus);
    document.addEventListener('visibilitychange', onVisibilityOrFocus);

    const expiryPollId = window.setInterval(() => {
      enforceExpiryNow(true);
    }, 5000);

    let expiryTimeoutId: number | null = null;
    const nextExpMs = getNextAuthExpiryTimestampMs(getApiSessionIdentity());
    if (nextExpMs !== null) {
      const delayMs = Math.max(0, Math.min(nextExpMs - Date.now() + 25, 2_147_483_647));
      expiryTimeoutId = window.setTimeout(() => {
        enforceExpiryNow(false);
      }, delayMs);
    }

    return () => {
      cancelled = true;
      window.clearInterval(expiryPollId);
      if (expiryTimeoutId !== null) {
        window.clearTimeout(expiryTimeoutId);
      }
      window.removeEventListener('focus', onVisibilityOrFocus);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
    };
  }, [currentUser?.username, authScheduleVersion]);

  const handleReAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || reAuthSubmitting) return;
    const trimmedPass = reAuthPassword.trim();
    if (!trimmedPass) {
      setReAuthError(isEnglish ? 'Enter your password to verify authorization.' : 'கடவுச்சொல்லை உள்ளிடவும்.');
      return;
    }
    setReAuthSubmitting(true);
    setReAuthError('');
    try {
      const loginMode: 'admin' | 'shop' = currentUser.role === 'Administrator' ? 'admin' : 'shop';
      const res = await loginWithApi(currentUser.username, trimmedPass, loginMode);
      if (res.permissions) {
        savePermissionsForUser(res.user.username, res.permissions);
      }
      try {
        await cacheOfflineCredential(
          res.user.username,
          trimmedPass,
          res.user,
          res.permissions,
          {
            offlineGrantAvailable: res.offlineGrantAvailable,
            offlineGrant: res.offlineGrant,
            offlineGrantCanonical: res.offlineGrantCanonical,
            offlineGrantHmac: res.offlineGrantHmac,
            offlineGrantSig: res.offlineGrantSig,
            offlineGrantPubKeyJwk: res.offlineGrantPubKeyJwk
          }
        );
      } catch {
        // Offline credential caching failing closed must never block re-authentication
      }
      const updatedUser = { username: res.user.username, role: res.user.role, shopId: res.user.shopId };
      setCurrentUser(updatedUser);
      try {
        getStorage().setItem('barakah_user', JSON.stringify(updatedUser));
      } catch {}
      setAuthRequiredPrompt(null);
      setReAuthPassword('');
      setAuthScheduleVersion(v => v + 1);
      void syncOfflineData({ forceAuthCheck: true });
    } catch (err) {
      setReAuthError(err instanceof Error ? err.message : 'Re-authentication failed.');
    } finally {
      setReAuthSubmitting(false);
    }
  };

  const renderReAuthModal = () => (
    <ReAuthModal
      prompt={authRequiredPrompt}
      currentUser={currentUser}
      isEnglish={isEnglish}
      password={reAuthPassword}
      error={reAuthError}
      submitting={reAuthSubmitting}
      onPasswordChange={setReAuthPassword}
      onSubmit={handleReAuthSubmit}
      onLogOff={handleLogOff}
    />
  );

  // Public Official Windows Desktop Download route (/download) on web deployments
  if (typeof window !== 'undefined' && !window.isElectron && routePath === '/download') {
    return (
      <Suspense fallback={<div style={{ padding: 24, fontFamily: 'sans-serif' }}>Loading Download Page...</div>}>
        <DesktopDownloadPage onBack={() => navigateAppRoute('/')} />
      </Suspense>
    );
  }

  // If not logged in, show Login Screen
  if (!currentUser) {
    return (
      <>
        <LoginScreen
          onLogin={(user) => {
            setCurrentUser(user);
            setAdminPreviewClassicPos(false);
            try {
              getStorage().setItem('barakah_user', JSON.stringify(user));
            } catch {}
            setActiveModule('sales_billing');
          }}
          isEnglish={isEnglish}
          onToggleLanguage={handleToggleLanguage}
          onOpenDownloadPage={() => navigateAppRoute('/download')}
        />
        <PosDialogHost />
        {renderReAuthModal()}
      </>
    );
  }

  // Admin role opens Modern HQ Admin Dashboard (unless explicitly previewing Classic POS)
  if (currentUser.role === 'Administrator' && !adminPreviewClassicPos) {
    return (
      <>
        <Suspense fallback={<div style={{ padding: 24, fontFamily: 'sans-serif' }}>Loading HQ Dashboard...</div>}>
          <AdminLayout
            currentUser={currentUser}
            onLogOff={handleLogOff}
            onPreviewClassicPos={() => setAdminPreviewClassicPos(true)}
            isEnglish={isEnglish}
            onToggleLanguage={handleToggleLanguage}
          />
        </Suspense>
        <PosDialogHost />
        {renderReAuthModal()}
      </>
    );
  }

  const shopActivation = evaluateShopActivationReadiness({
    role: currentUser.role,
    storeRevision: getPersistedStoreRevision(),
    catalogSynced: isCatalogSyncReadyForSession(currentUser.username, currentUser.shopId),
    initialSyncStatus: initialSyncState.status,
    initialSyncError: initialSyncState.error,
    isDevFallbackAllowed: isDevLoginFallbackAllowed(),
    isElectron: typeof window !== 'undefined' && Boolean(window.isElectron),
    hasApiIdentity: Boolean(getApiSessionIdentity())
  });

  if (!shopActivation.ready) {
    return (
      <>
        <main
          role="main"
          aria-label="Shop Terminal Activation and Initial Sync"
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#F1F5F9',
            padding: 20,
            fontFamily: 'system-ui, -apple-system, sans-serif'
          }}
        >
          <section
            style={{
              width: '100%',
              maxWidth: 480,
              background: '#FFFFFF',
              borderRadius: 16,
              border: '1px solid #CBD5E1',
              padding: 24,
              boxShadow: '0 10px 30px rgba(15, 23, 42, 0.08)'
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, color: '#0369A1', marginBottom: 6 }}>
              {isEnglish ? 'SHOP TERMINAL ACTIVATION' : 'கடை முனையம் செயல்படுத்தல்'}
            </div>
            <h1 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 800, color: '#0F172A' }}>
              {shopActivation.reason === 'INITIAL_SYNC_FAILED'
                ? (isEnglish ? 'Initial Shop Sync Incomplete' : 'முதல் ஒத்திசைவு முழுமையடையவில்லை')
                : (isEnglish ? 'Syncing Assigned Shop Data...' : 'கடை தரவுகள் ஒத்திசைக்கப்படுகிறது...')}
            </h1>
            <p style={{ margin: '0 0 12px', fontSize: 13.5, lineHeight: 1.5, color: '#334155' }}>
              {shopActivation.message}
            </p>
            <div
              style={{
                background: '#F8FAFC',
                border: '1px solid #E2E8F0',
                borderRadius: 10,
                padding: '10px 12px',
                fontSize: 12.5,
                color: '#1E293B',
                marginBottom: 14
              }}
            >
              <div>
                <strong>{isEnglish ? 'Account:' : 'கணக்கு:'}</strong> {currentUser.username} (
                {currentUser.shopId || 'Assigned Shop'})
              </div>
              <div style={{ marginTop: 4, color: '#475569' }}>
                {isEnglish
                  ? 'Use one offline billing terminal per shop while disconnected to prevent conflicting offline bills.'
                  : 'இணையம் இல்லாத போது ஒரு கடைக்கு ஒரு பில்லிங் கணினி மட்டும் பயன்படுத்தவும்.'}
              </div>
            </div>
            {shopActivation.reason === 'INITIAL_SYNC_FAILED' && initialSyncState.error && (
              <div
                role="alert"
                style={{
                  background: '#FEF2F2',
                  border: '1px solid #FECACA',
                  color: '#991B1B',
                  borderRadius: 8,
                  padding: '8px 10px',
                  fontSize: 12.5,
                  marginBottom: 14
                }}
              >
                {initialSyncState.error}
              </div>
            )}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => {
                  setInitialSyncState({ status: 'syncing', error: '' });
                  setRetrySyncSeq(v => v + 1);
                }}
                disabled={initialSyncState.status === 'syncing'}
                style={{
                  minHeight: 44,
                  padding: '0 18px',
                  borderRadius: 10,
                  border: 'none',
                  background: '#0F172A',
                  color: '#FFFFFF',
                  fontWeight: 700,
                  fontSize: 13.5,
                  cursor: initialSyncState.status === 'syncing' ? 'wait' : 'pointer'
                }}
              >
                {initialSyncState.status === 'syncing'
                  ? (isEnglish ? 'Syncing...' : 'ஒத்திசைக்கிறது...')
                  : (isEnglish ? 'Retry Initial Sync' : 'மீண்டும் ஒத்திசைக்கவும்')}
              </button>
              <button
                type="button"
                onClick={handleLogOff}
                style={{
                  minHeight: 44,
                  padding: '0 16px',
                  borderRadius: 10,
                  border: '1px solid #CBD5E1',
                  background: '#FFFFFF',
                  color: '#0F172A',
                  fontWeight: 600,
                  fontSize: 13.5,
                  cursor: 'pointer'
                }}
              >
                {isEnglish ? 'Sign Out' : 'வெளியேறு'}
              </button>
            </div>
          </section>
        </main>
        <PosDialogHost />
        {renderReAuthModal()}
      </>
    );
  }

  return (
    <>
      {currentUser.role === 'Administrator' && adminPreviewClassicPos && (
        <button
          onClick={() => setAdminPreviewClassicPos(false)}
          style={{
            position: 'fixed',
            bottom: 10,
            right: 12,
            zIndex: 9999,
            background: '#1F4E63',
            color: '#FFFFFF',
            border: '1px solid #FFFFFF',
            borderRadius: 6,
            padding: '5px 12px',
            fontSize: 11.5,
            fontWeight: 'bold',
            cursor: 'pointer',
            boxShadow: '0 2px 8px rgba(0,0,0,0.25)'
          }}
        >
          ← Back to HQ Admin Dashboard
        </button>
      )}
      <MdiShell
        activeModule={activeModule}
        onSelectModule={handleSelectModule}
        onOpenSettings={() => setIsSettingsOpen(true)}
        isEnglish={isEnglish}
        currentUser={currentUser}
        onLogOff={handleLogOff}
      >
        <Suspense fallback={<div style={{ padding: 20, fontFamily: 'Tahoma, sans-serif', fontSize: 12 }}>Loading Sales Terminal...</div>}>
          <PosBillingScreen
            onOpenSettings={() => setIsSettingsOpen(true)}
            isEnglishMode={isEnglish}
            onToggleLanguage={handleToggleLanguage}
            isOverlayOpen={isSettingsOpen || (activeModule !== 'sales_billing' && activeModule !== 'none')}
            cashierUsername={currentUser?.username}
            shopId={currentUser?.shopId}
          />
        </Suspense>

        {activeModule !== 'sales_billing' && activeModule !== 'none' && (
          <div
            className="win-overlay-backdrop"
            onClick={e => {
              if (e.target === e.currentTarget) {
                setActiveModule(activeModule === 'paid_in_out' ? 'denomination' : 'sales_billing');
              }
            }}
          >
            <Suspense fallback={<div style={{ padding: 20, background: '#ECE9D8', border: '2px solid #000080', fontFamily: 'Tahoma, sans-serif', fontSize: 12 }}>Loading dialog...</div>}>
              {renderOverlayModule()}
            </Suspense>
          </div>
        )}

        <SettingsModal
          isOpen={isSettingsOpen}
          onClose={() => setIsSettingsOpen(false)}
          settings={appSettings}
          onSaveSettings={handleSaveSettings}
        />
      </MdiShell>
      {swUpdateReg && (
        <div
          role="status"
          style={{
            position: 'fixed',
            bottom: 14,
            right: 14,
            zIndex: 9999,
            background: '#0F172A',
            color: '#F8FAFC',
            border: '1px solid #38BDF8',
            borderRadius: 10,
            padding: '10px 14px',
            boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            fontSize: 12,
            maxWidth: 420
          }}
        >
          <span style={{ flex: 1 }}>
            {swUpdateNotice || 'New application update ready. Finish current bill before refreshing.'}
          </span>
          <button
            type="button"
            onClick={handleApplySwUpdate}
            style={{ background: '#0AB898', color: '#FFFFFF', border: 'none', borderRadius: 6, padding: '5px 10px', fontWeight: 700, cursor: 'pointer' }}
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={() => { setSwUpdateReg(null); setSwUpdateNotice(null); }}
            style={{ background: 'transparent', color: '#94A3B8', border: '1px solid #334155', borderRadius: 6, padding: '5px 8px', cursor: 'pointer' }}
          >
            Later
          </button>
        </div>
      )}
      <PosDialogHost />
      {renderReAuthModal()}
    </>
  );
};
export default App;
