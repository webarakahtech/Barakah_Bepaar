import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  LayoutDashboard,
  Package,
  Layers,
  ShoppingCart,
  BarChart2,
  Store,
  Settings,
  LogOut,
  Search,
  Bell,
  Sun,
  Moon,
  UsersRound,
  Database,
  Fingerprint,
  Wifi,
  WifiOff,
  RefreshCw,
  PanelLeftClose,
  PanelLeftOpen
} from 'lucide-react';
import barakahIcon from '../../assets/barakah-icon.png';
import {
  AdminStoreData,
  AdminProduct,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  isBillEditPendingReview,
  saveAdminStore,
  resetAdminStore
} from '../../lib/shopStore';
import { APP_VERSION_TAG } from '../../lib/version';
import { ApiError, AdminDeltaAction, fetchStoreFromApi, getApiToken, pollLiveAdminUpdatesFromApi, saveStoreToApi, sendAdminDeltaToApi } from '../../lib/apiClient';
import {
  clearPendingAdminSync,
  enqueueAdminDeltaOp,
  enqueueAdminStoreSync,
  hasPendingAdminSync,
  STORE_SYNCED_EVENT,
  syncOfflineData,
  useNetworkStatus
} from '../../lib/offlineSync';
import { AdminDashboard } from './AdminDashboard';
import { ErrorBoundary } from '../ErrorBoundary';

const AdminShopsView = lazy(() => import('./AdminViews').then(m => ({ default: m.AdminShopsView })));
const AdminInventoryView = lazy(() => import('./AdminViews').then(m => ({ default: m.AdminInventoryView })));
const AdminOrdersView = lazy(() => import('./AdminViews').then(m => ({ default: m.AdminOrdersView })));
const AdminPurchaseView = lazy(() => import('./AdminViews').then(m => ({ default: m.AdminPurchaseView })));
const AdminReportingView = lazy(() => import('./AdminViews').then(m => ({ default: m.AdminReportingView })));
const AdminSettingsView = lazy(() => import('./AdminViews').then(m => ({ default: m.AdminSettingsView })));
const AdminCustomersView = lazy(() => import('./AdminCustomersView').then(m => ({ default: m.AdminCustomersView })));
const AdminMastersView = lazy(() => import('./AdminMastersView').then(m => ({ default: m.AdminMastersView })));
const AdminStaffView = lazy(() => import('./AdminStaffView').then(m => ({ default: m.AdminStaffView })));
import { StockAlertDrawer } from './StockAlertDrawer';
import {
  AdminToastItem,
  AdminConfirmRequest,
  AdminDeltaResult,
  DispatchSlipData,
  AdminToastViewport,
  AdminConfirmModal,
  DispatchSlipModal
} from './AdminNotifications';
import './AdminTheme.css';

interface AdminLayoutProps {
  currentUser: { username: string; role: string };
  onLogOff: () => void;
  onPreviewClassicPos: () => void;
  isEnglish?: boolean;
  onToggleLanguage?: (isEnglish: boolean) => void;
}

type AdminTab = 'dashboard' | 'inventory' | 'masters' | 'orders' | 'purchase' | 'customers' | 'reporting' | 'shops' | 'staff' | 'settings';

export const AdminLayout: React.FC<AdminLayoutProps> = ({
  currentUser,
  onLogOff,
  onPreviewClassicPos,
  isEnglish = true,
  onToggleLanguage
}) => {
  const [store, setStore] = useState<AdminStoreData>(() => loadAdminStore());
  const [activeTab, setActiveTabState] = useState<AdminTab>(() => {
    try {
      const saved = localStorage.getItem('bb_admin_active_tab') as AdminTab | null;
      const valid: AdminTab[] = ['dashboard', 'inventory', 'masters', 'orders', 'purchase', 'customers', 'reporting', 'shops', 'staff', 'settings'];
      if (saved && valid.includes(saved)) return saved;
    } catch {}
    return 'dashboard';
  });
  const setActiveTab = (tab: AdminTab) => {
    setActiveTabState(tab);
    try {
      localStorage.setItem('bb_admin_active_tab', tab);
    } catch {}
  };
  const [darkMode, setDarkMode] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerMode, setDrawerMode] = useState<'low' | 'out' | 'udhaar'>('low');
  const [selectedBillLookup, setSelectedBillLookup] = useState<string | undefined>(undefined);
  const [reorderProductId, setReorderProductId] = useState<string | undefined>(undefined);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('bb_admin_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [toasts, setToasts] = useState<AdminToastItem[]>([]);
  const [confirmReq, setConfirmReq] = useState<AdminConfirmRequest | null>(null);
  const [dispatchSlip, setDispatchSlip] = useState<DispatchSlipData | null>(null);
  const { isOnline, isSyncing, pendingCount, syncNow } = useNetworkStatus();

  const handleNotify = (toast: Omit<AdminToastItem, 'id'>) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts(prev => [{ id, ...toast }, ...prev].slice(0, 4));
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 5200);
  };

  const handleConfirm = (req: AdminConfirmRequest) => {
    setConfirmReq(req);
  };

  const inFlightSaveCountRef = useRef(0);

  const handleUpdateStore = (next: AdminStoreData) => {
    setStore(next);
    saveAdminStore(next);
    if (!getApiToken()) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      enqueueAdminStoreSync();
      return;
    }

    inFlightSaveCountRef.current += 1;
    void saveStoreToApi(next)
      .then(() => {
        clearPendingAdminSync();
      })
      .catch((err) => {
        if (err instanceof ApiError && (err.status === 0 || err.code === 'NETWORK_ERROR')) {
          enqueueAdminStoreSync();
          return;
        }
        enqueueAdminStoreSync();
        handleNotify({
          type: 'warning',
          title: isEnglish ? 'Queued for Cloud Sync' : 'கிளவுட் ஒத்திசைவுக்கு வரிசைப்படுத்தப்பட்டது',
          message: err instanceof Error ? err.message : 'Saved locally; will auto-sync when connection stabilizes.'
        });
      })
      .finally(() => {
        inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
      });
  };

  const handleDeltaUpdate = (
    next: AdminStoreData,
    action: AdminDeltaAction,
    data: Record<string, unknown>
  ): Promise<AdminDeltaResult> => {
    const prevStore = store;
    setStore(next);
    saveAdminStore(next);
    if (!getApiToken()) return Promise.resolve({ ok: true, queued: true });

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      enqueueAdminDeltaOp(action, data);
      return Promise.resolve({ ok: true, queued: true });
    }

    inFlightSaveCountRef.current += 1;
    let rejected = false;
    return sendAdminDeltaToApi(action, data)
      .then((): AdminDeltaResult => ({ ok: true }))
      .catch((err): AdminDeltaResult => {
        if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
          rejected = true;
          // Only revert synchronously if no newer optimistic mutation is in flight; otherwise .finally() hydrates server truth
          if (inFlightSaveCountRef.current <= 1) {
            setStore(prevStore);
            saveAdminStore(prevStore);
          }
          handleNotify({
            type: 'error',
            title: err.status === 401
              ? (isEnglish ? 'Session Expired' : 'அமர்வு முடிந்தது')
              : (isEnglish ? 'Server Validation Rejected' : 'சேவையகம் நிராகரித்தது'),
            message: err.status === 401
              ? (isEnglish ? 'Your session has expired. Please sign in again.' : 'தயவுசெய்து மீண்டும் உள்நுழையவும்.')
              : err.message
          });
          return { ok: false, error: err.message };
        }
        if (err instanceof ApiError && err.status >= 500) {
          rejected = true;
          if (inFlightSaveCountRef.current <= 1) {
            setStore(prevStore);
            saveAdminStore(prevStore);
          }
          handleNotify({
            type: 'error',
            title: isEnglish ? 'Server Error' : 'சேவையகப் பிழை',
            message: err.message || (isEnglish ? 'Could not save to server; changes were reverted.' : 'சேமிக்க முடியவில்லை; மாற்றங்கள் மீட்டமைக்கப்பட்டன.')
          });
          return { ok: false, error: err.message };
        }
        enqueueAdminDeltaOp(action, data);
        return { ok: true, queued: true };
      })
      .finally(() => {
        inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
        if (rejected) {
          void fetchStoreFromApi()
            .then(res => {
              if (res.store && !hasPendingAdminSync() && inFlightSaveCountRef.current === 0) {
                const hydrated = hydrateAdminStoreDefaults(res.store);
                setStore(hydrated);
                saveAdminStore(hydrated);
              }
            })
            .catch(() => {
              // Pre-mutation prevStore is already restored locally.
            });
        }
      });
  };

  const handleResetDemo = () => {
    const fresh = resetAdminStore();
    setStore(fresh);
    if (!getApiToken()) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      enqueueAdminStoreSync();
      return;
    }

    void saveStoreToApi(fresh)
      .then(() => {
        clearPendingAdminSync();
      })
      .catch(() => {
        enqueueAdminStoreSync();
      });
  };

  useEffect(() => {
    const onSynced = () => {
      setStore(loadAdminStore());
    };
    window.addEventListener(STORE_SYNCED_EVENT, onSynced);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, onSynced);
  }, []);

  useEffect(() => {
    const token = getApiToken();
    if (!token) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;

    const onStoreSynced = (e: Event) => {
      const detail = (e as CustomEvent<AdminStoreData>).detail;
      if (detail) setStore(hydrateAdminStoreDefaults(detail));
    };
    window.addEventListener(STORE_SYNCED_EVENT, onStoreSynced);

    let cancelled = false;
    const hydrate = async () => {
      if (hasPendingAdminSync()) {
        await syncOfflineData();
      }
      const res = await fetchStoreFromApi();
      if (cancelled) return;
      if (res.empty) {
        await saveStoreToApi(store);
      } else if (res.store && !hasPendingAdminSync() && inFlightSaveCountRef.current === 0) {
        const hydrated = hydrateAdminStoreDefaults(res.store);
        setStore(hydrated);
        saveAdminStore(hydrated);
      }
    };

    void hydrate().catch(() => {
      // Keep cached local store if server is temporarily unreachable
    });

    // Live 20s background poll for real-time shop bills, stock & KPIs
    const pollTimer = window.setInterval(() => {
      if (
        !cancelled &&
        navigator.onLine &&
        document.visibilityState === 'visible' &&
        !hasPendingAdminSync() &&
        inFlightSaveCountRef.current === 0
      ) {
        pollLiveAdminUpdatesFromApi()
          .then((res) => {
            if (cancelled || !res?.live || hasPendingAdminSync() || inFlightSaveCountRef.current > 0) return;
            setStore((prev) => {
              const merged: AdminStoreData = {
                ...prev,
                ...(res.live.shops ? { shops: res.live.shops } : {}),
                bills: res.live.bills,
                products: res.live.products,
                customers: res.live.customers,
                ...(res.live.vendors ? { vendors: res.live.vendors } : {}),
                ...(res.live.purchases ? { purchases: res.live.purchases } : {}),
                expenses: res.live.expenses,
                ...(res.live.allocations ? { allocations: res.live.allocations } : {}),
                ...(res.live.categories ? { categories: res.live.categories } : {}),
                ...(res.live.taxSlabs ? { taxSlabs: res.live.taxSlabs } : {}),
                salesReturns: res.live.salesReturns,
                ...(res.live.purchaseReturns ? { purchaseReturns: res.live.purchaseReturns } : {}),
                customerPayments: res.live.customerPayments,
                ...(res.live.vendorPayments ? { vendorPayments: res.live.vendorPayments } : {}),
                denominationLogs: res.live.denominationLogs,
                ...(res.live.shopTransfers ? { shopTransfers: res.live.shopTransfers } : {}),
                ...(res.live.shifts ? { shifts: res.live.shifts } : {}),
                ...(res.live.staff ? { staff: res.live.staff } : {}),
                ...(res.live.attendanceLogs ? { attendanceLogs: res.live.attendanceLogs } : {}),
                ...(res.live.staffAdvances ? { staffAdvances: res.live.staffAdvances } : {}),
                ...(res.live.company ? { company: res.live.company } : {}),
                ...(res.live.purchaseOrders ? { purchaseOrders: res.live.purchaseOrders } : {}),
                ...(res.live.ewmBins ? { ewmBins: res.live.ewmBins } : {}),
                ...(res.live.stockBatches ? { stockBatches: res.live.stockBatches } : {}),
                ...(res.live.warehouseTasks ? { warehouseTasks: res.live.warehouseTasks } : {}),
                ...(res.live.salesOrders ? { salesOrders: res.live.salesOrders } : {}),
                ...(res.live.costCenters ? { costCenters: res.live.costCenters } : {}),
                ...(res.live.journalEntries ? { journalEntries: res.live.journalEntries } : {}),
                ...(res.live.schemes ? { schemes: res.live.schemes } : {}),
                ...(res.live.baseUnits ? { baseUnits: res.live.baseUnits } : {}),
                ...(res.live.ledgerGroups ? { ledgerGroups: res.live.ledgerGroups } : {}),
                ...(res.live.ledgers ? { ledgers: res.live.ledgers } : {}),
                ...(res.live.vouchers ? { vouchers: res.live.vouchers } : {}),
                ...(res.live.stockConversions ? { stockConversions: res.live.stockConversions } : {}),
                ...(res.live.categoryPoints ? { categoryPoints: res.live.categoryPoints } : {}),
                ...(typeof res.live.ownerWhatsapp === 'string' ? { ownerWhatsapp: res.live.ownerWhatsapp } : {}),
                ...(typeof res.live.loyaltyEarnPer100 === 'number' ? { loyaltyEarnPer100: res.live.loyaltyEarnPer100 } : {})
              };
              saveAdminStore(merged);
              return merged;
            });
          })
          .catch(() => {});
      }
    }, 20000);

    return () => {
      cancelled = true;
      window.clearInterval(pollTimer);
      window.removeEventListener(STORE_SYNCED_EVENT, onStoreSynced);
    };
  }, []);

  const handleNavigate = (tab: string, contextBillNo?: string) => {
    setSelectedBillLookup(contextBillNo);
    setActiveTab(tab as AdminTab);
  };

  const handleOpenAlertDrawer = (mode: 'low' | 'out' | 'udhaar') => {
    setDrawerMode(mode);
    setDrawerOpen(true);
  };

  const handleReorderProduct = (product: AdminProduct) => {
    setReorderProductId(product.id);
    setActiveTab('purchase');
  };

  const lowOrOutCount = store.products.filter(p => p.currentStock <= p.lowStockThreshold).length;
  const udhaarCount = store.bills.filter(b => b.pendingAmount > 0 && b.status !== 'Cancelled').length;
  const editedBillsCount = store.bills.filter(isBillEditPendingReview).length;
  const totalAlerts = lowOrOutCount + udhaarCount;

  const navItems: { id: AdminTab; label: string; icon: React.ReactNode }[] = [
    { id: 'dashboard', label: isEnglish ? 'Dashboard' : 'முகப்பு', icon: <LayoutDashboard size={17} /> },
    { id: 'staff', label: isEnglish ? 'Staff & Attendance' : 'ஊழியர்கள் & வருகை', icon: <Fingerprint size={17} /> },
    { id: 'masters', label: isEnglish ? 'Masters' : 'முதன்மை பட்டியல்', icon: <Database size={17} /> },
    { id: 'inventory', label: isEnglish ? 'Inventory' : 'சரக்கு இருப்பு', icon: <Package size={17} /> },
    { id: 'purchase', label: isEnglish ? 'Purchase' : 'கொள்முதல்', icon: <ShoppingCart size={17} /> },
    { id: 'shops', label: isEnglish ? 'Shops' : 'கடைகள்', icon: <Store size={17} /> },
    { id: 'orders', label: isEnglish ? (editedBillsCount > 0 ? `Orders (${editedBillsCount} Edited)` : 'Orders') : 'பில்கள் & ஆர்டர்கள்', icon: <Layers size={17} /> },
    { id: 'customers', label: isEnglish ? 'Customers & Udhar' : 'வாடிக்கையாளர்கள் & கடன்', icon: <UsersRound size={17} /> },
    { id: 'reporting', label: isEnglish ? 'Reporting' : 'அறிக்கைகள்', icon: <BarChart2 size={17} /> },
    { id: 'settings', label: isEnglish ? 'Settings' : 'அமைப்புகள்', icon: <Settings size={17} /> }
  ];

  return (
    <div className={`bb-admin-root ${darkMode ? 'dark-mode' : ''}`}>
      {/* Mobile/Tablet Sidebar Backdrop */}
      <div
        className={`bb-sidebar-backdrop ${mobileSidebarOpen ? 'mobile-open' : ''}`}
        onClick={() => setMobileSidebarOpen(false)}
      />

      {/* ====================================================================
          LEFT DEEP SLATE-TEAL SIDEBAR (Responsive & Collapsible)
          ==================================================================== */}
      <aside className={`bb-sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${mobileSidebarOpen ? 'mobile-open' : ''}`}>
        <div>
          {/* Profile Ring & Identity */}
          <div className="bb-sidebar-profile">
            <div className="bb-avatar-ring">
              <div className="bb-avatar-inner">
                <img
                  src={barakahIcon}
                  alt="Barakah Bepaar"
                  style={{ width: '76%', height: '76%', objectFit: 'contain' }}
                />
              </div>
            </div>
            <div className="bb-sidebar-identity">
              <div style={{ fontSize: 15, fontWeight: 700, letterSpacing: 0.2 }}>
                {store.company?.name || 'Barakah Bepaar'} ({currentUser.username})
              </div>
              <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.72)', marginTop: 2 }}>
                {store.shops[0]?.code || 'HQ'} · {APP_VERSION_TAG}
              </div>
            </div>
          </div>

          {/* Navigation Items */}
          <nav className="bb-nav-list">
            {navItems.map(item => (
              <button
                key={item.id}
                title={item.label}
                className={`bb-nav-item ${activeTab === item.id ? 'active' : ''}`}
                onClick={() => {
                  setSelectedBillLookup(undefined);
                  setActiveTab(item.id);
                  setMobileSidebarOpen(false);
                }}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
        </div>

        {/* Bottom Logout (Shop POS View moved to Settings so Admin stays in Modern UI) */}
        <div className="bb-sidebar-footer">
          <button
            className="bb-logout-btn"
            onClick={() =>
              handleConfirm({
                title: isEnglish ? `Sign Out of ${store.company?.name || 'Barakah Bepaar'}?` : `${store.company?.name || 'Barakah Bepaar'}-லிருந்து வெளியேறவா?`,
                message: isEnglish
                  ? 'Are you sure you want to exit the Admin HQ Dashboard and return to the Login screen?'
                  : 'நிர்வாக முகப்பிலிருந்து வெளியேறி உள்நுழைவுத் திரைக்குச் செல்ல விரும்புகிறீர்களா?',
                confirmLabel: isEnglish ? 'Sign Out' : 'வெளியேறு',
                danger: false,
                onConfirm: onLogOff
              })
            }
          >
            <LogOut size={16} />
            <span>{isEnglish ? 'Logout' : 'வெளியேறு'}</span>
          </button>
        </div>
      </aside>

      {/* ====================================================================
          MAIN ICE-BLUE WORKSPACE
          ==================================================================== */}
      <div className="bb-main-area">
        {/* Top Bar */}
        <header className="bb-topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <button
              type="button"
              className="bb-sidebar-toggle-btn"
              title={isEnglish ? 'Toggle Sidebar' : 'பக்கப்பட்டியை மாற்று'}
              onClick={() => {
                if (typeof window !== 'undefined' && window.innerWidth <= 960) {
                  setMobileSidebarOpen(o => !o);
                } else {
                  setSidebarCollapsed(prev => {
                    const next = !prev;
                    try {
                      localStorage.setItem('bb_admin_sidebar_collapsed', next ? '1' : '0');
                    } catch {}
                    return next;
                  });
                }
              }}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
            </button>
            {activeTab === 'dashboard' ? (
              <h1 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>
                {isEnglish ? `Welcome ${currentUser.username} !` : `நல்வரவு ${currentUser.username} !`}
              </h1>
            ) : (
              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--bb-text-secondary)' }}>
                {store.company?.name || 'Barakah Bepaar'} {isEnglish ? 'HQ' : 'தலைமையகம்'} &nbsp;/&nbsp; {navItems.find(n => n.id === activeTab)?.label}
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {/* Search Pill matching Screenshot 1-4 */}
            <div className="bb-search-pill">
              <input
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder={isEnglish ? 'Search products, bills...' : 'பொருட்கள், பில்களைத் தேடு...'}
              />
              <button className="bb-search-pill-btn" aria-label="Search">
                <Search size={16} />
              </button>
            </div>

            {/* Offline-First Network & Sync Status Pill */}
            <button
              onClick={() => { void syncNow(); }}
              className={`bb-btn-outline ${isOnline ? (pendingCount > 0 ? 'bb-sync-pill--pending' : 'bb-sync-pill--online') : 'bb-sync-pill--offline'}`}
              style={{
                padding: '5px 11px',
                fontSize: 12,
                borderRadius: 999
              }}
              title={isEnglish ? 'Network & Cloud Sync Status (click to sync)' : 'நெட்வொர்க் & கிளவுட் ஒத்திசைவு நிலை'}
            >
              {isSyncing ? <RefreshCw size={13} /> : isOnline ? <Wifi size={13} /> : <WifiOff size={13} />}
              <span>
                {isSyncing
                  ? (isEnglish ? 'Syncing...' : 'ஒத்திசைக்கிறது...')
                  : !isOnline
                    ? (isEnglish ? `Offline (${pendingCount})` : `ஆஃப்லைன் (${pendingCount})`)
                    : pendingCount > 0
                      ? (isEnglish ? `Sync (${pendingCount})` : `ஒத்திசை (${pendingCount})`)
                      : (isEnglish ? 'Cloud Live' : 'கிளவுட் இணைப்பு')}
              </span>
            </button>

            {/* Light / Dark Mode Switch Pill matching Screenshot 1-4 */}
            <button
              onClick={() => setDarkMode(d => !d)}
              title="Toggle Light / Dark theme"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                background: '#1F4E63',
                color: '#FFFFFF',
                border: '1px solid #94B3C4',
                borderRadius: 999,
                padding: '4px 9px',
                cursor: 'pointer'
              }}
            >
              <Sun size={13} color={darkMode ? '#94A3B8' : '#FDE047'} />
              <Moon size={13} color={darkMode ? '#38BDF8' : '#94A3B8'} />
            </button>

            {/* Notification Bell with Red Alert Dot -> Opens StockAlertDrawer */}
            <button
              onClick={() => handleOpenAlertDrawer('low')}
              title={`${totalAlerts} Active Stock & Udhaar Alerts`}
              style={{
                position: 'relative',
                background: 'transparent',
                border: 'none',
                cursor: 'pointer',
                color: 'var(--bb-text-primary)',
                padding: 4
              }}
            >
              <Bell size={20} />
              {totalAlerts > 0 && (
                <span
                  style={{
                    position: 'absolute',
                    top: 2,
                    right: 3,
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    background: '#EF4444'
                  }}
                />
              )}
            </button>
          </div>
        </header>

        {/* Scrollable Content */}
        <main className="bb-content-scroll">
          <ErrorBoundary title="Admin Workspace Recovery">
            <Suspense
              fallback={
                <div className="bb-card" style={{ padding: 28, textAlign: 'center', color: 'var(--bb-text-muted)', fontSize: 13.5 }}>
                  Loading module...
                </div>
              }
            >
              {activeTab === 'dashboard' && (
            <AdminDashboard
              store={store}
              searchQuery={searchQuery}
              onNavigate={handleNavigate}
              onOpenAlertDrawer={handleOpenAlertDrawer}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'shops' && (
            <AdminShopsView
              store={store}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              onOpenDispatchSlip={setDispatchSlip}
              onNavigate={handleNavigate}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'inventory' && (
            <AdminInventoryView
              store={store}
              searchQuery={searchQuery}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              onOpenDispatchSlip={setDispatchSlip}
              onNavigate={handleNavigate}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'masters' && (
            <AdminMastersView
              store={store}
              searchQuery={searchQuery}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              onConfirm={handleConfirm}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'orders' && (
            <AdminOrdersView
              store={store}
              searchQuery={searchQuery}
              initialBillLookup={selectedBillLookup}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              onConfirm={handleConfirm}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'purchase' && (
            <AdminPurchaseView
              store={store}
              initialProductId={reorderProductId}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'customers' && (
            <AdminCustomersView
              store={store}
              searchQuery={searchQuery}
              initialBillLookup={selectedBillLookup}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              onConfirm={handleConfirm}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'reporting' && <AdminReportingView store={store} isEnglish={isEnglish} />}

          {activeTab === 'staff' && (
            <AdminStaffView
              store={store}
              searchQuery={searchQuery}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              onConfirm={handleConfirm}
              isEnglish={isEnglish}
            />
          )}

          {activeTab === 'settings' && (
            <AdminSettingsView
              store={store}
              onUpdateStore={handleUpdateStore}
              onResetDemoData={handleResetDemo}
              onPreviewClassicPos={onPreviewClassicPos}
              onNotify={handleNotify}
              onConfirm={handleConfirm}
              isEnglish={isEnglish}
              onToggleLanguage={onToggleLanguage}
            />
          )}
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>

      {/* Skywalk-style Slide-Over Stock & Udhaar Alert Drawer */}
      <StockAlertDrawer
        isOpen={drawerOpen}
        initialMode={drawerMode}
        store={store}
        onClose={() => setDrawerOpen(false)}
        onReorderProduct={handleReorderProduct}
        onGoToOrders={(billNo) => handleNavigate('orders', billNo)}
      />

      {/* Branded Toast, Confirm Dialog & Dispatch Slip Print Modal */}
      <AdminToastViewport
        toasts={toasts}
        onDismiss={id => setToasts(prev => prev.filter(t => t.id !== id))}
      />
      <AdminConfirmModal request={confirmReq} onCancel={() => setConfirmReq(null)} />
      <DispatchSlipModal slip={dispatchSlip} onClose={() => setDispatchSlip(null)} />
    </div>
  );
};
