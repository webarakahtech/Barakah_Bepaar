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
  PanelLeftOpen,
  Receipt
} from 'lucide-react';
import barakahIcon from '../../assets/barakah-icon.png';
import { RejectedSyncDialog } from '../RejectedSyncDialog';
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
import { ApiError, AdminDeltaAction, BARAKAH_AUTH_REQUIRED_EVENT, checkAndEnforceActiveAuthExpiry, fetchStoreFromApi, getApiSessionIdentity, getApiToken, markAuthRevalidationNeeded, pollLiveAdminUpdatesFromApi, revalidateServerAuth, saveStoreToApi, sendAdminDeltaToApi, setApiSessionIdentity } from '../../lib/apiClient';
import {
  acknowledgeQueuedDeltaOp,
  canAcceptServerSnapshot,
  clearPendingAdminSync,
  computeStorePayloadIdentity,
  enqueueAdminDeltaOp,
  enqueueAdminStoreSync,
  generateOperationId,
  getPendingAdminSyncState,
  getPendingOutboxCount,
  getPersistedStoreRevision,
  hasPendingAdminSync,
  MAX_RETRY_ATTEMPTS,
  setPersistedStoreRevision,
  STORE_REVISION_EVENT,
  STORE_SYNCED_EVENT,
  syncOfflineData,
  updateQueuedDeltaOpStatus,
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
const AdminExpensesView = lazy(() => import('./AdminExpensesView').then(m => ({ default: m.AdminExpensesView })));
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

type AdminTab = 'dashboard' | 'inventory' | 'masters' | 'orders' | 'purchase' | 'customers' | 'expenses' | 'reporting' | 'shops' | 'staff' | 'settings';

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
      const valid: AdminTab[] = ['dashboard', 'inventory', 'masters', 'orders', 'purchase', 'customers', 'expenses', 'reporting', 'shops', 'staff', 'settings'];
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
  const [rejectedDialogOpen, setRejectedDialogOpen] = useState(false);
  const {
    isOnline,
    isSyncing,
    authRequired,
    outboxUnreadable,
    pendingCount,
    rejectedCount,
    outcomeUnknownCount,
    statusKind,
    lastSyncAt,
    syncNow
  } = useNetworkStatus();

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
  const snapshotEpochRef = useRef(0);
  const storeRef = useRef(store);
  storeRef.current = store;
  const storeRevisionRef = useRef<number | null>(getPersistedStoreRevision());
  const applyAcceptedRevision = (rev: number | null | undefined) => {
    if (typeof rev === 'number' && Number.isFinite(rev) && rev >= 1) {
      const nextAccepted = setPersistedStoreRevision(rev);
      if (nextAccepted !== null) {
        storeRevisionRef.current = nextAccepted;
      }
      snapshotEpochRef.current += 1;
    }
  };

  const handleUpdateStore = (next: AdminStoreData, options?: { explicitFullReplace?: boolean }) => {
    const authExpiry = checkAndEnforceActiveAuthExpiry();
    if (authExpiry.expired) {
      handleNotify({
        type: 'error',
        title: isEnglish ? 'Authorization Expired' : 'அனுமதி முடிந்தது',
        message: authExpiry.message || (isEnglish ? 'Please sign in online to save changes.' : 'மாற்றங்களைச் சேமிக்க மீண்டும் உள்நுழையவும்.')
      });
      return;
    }

    const isInitializedStore = store.shops.length > 0 && storeRevisionRef.current !== null;
    if (isInitializedStore && !options?.explicitFullReplace) {
      handleNotify({
        type: 'warning',
        title: isEnglish ? 'Full-Store Replace Restricted' : 'முழு தரவு மாற்றம் தடைசெய்யப்பட்டது',
        message: isEnglish
          ? 'Transactional updates must use delta APIs instead of replacing the entire store snapshot.'
          : 'பரிவர்த்தனை மாற்றங்களுக்கு நேரடி டெல்டா API பயன்படுத்தப்பட வேண்டும்.'
      });
      return;
    }

    const prevStore = store;
    const baseRevision = storeRevisionRef.current ?? getPersistedStoreRevision();
    const savedLocally = saveAdminStore(next);
    if (!savedLocally) {
      handleNotify({
        type: 'error',
        title: isEnglish ? 'Local Storage Failed' : 'உள்ளூர் சேமிப்பு தோல்வி',
        message: isEnglish
          ? 'Browser storage is unavailable or full. Changes were not persisted locally.'
          : 'உலாவி சேமிப்பகம் கிடைக்கவில்லை அல்லது நிரம்பிவிட்டது.'
      });
      return;
    }
    snapshotEpochRef.current += 1;
    setStore(next);

    if (!getApiToken()) {
      handleNotify({
        type: 'warning',
        title: isEnglish ? 'Authorization Required' : 'அனுமதி தேவை',
        message: isEnglish
          ? 'You are not signed in to the cloud API. Changes are only in this browser until you sign in.'
          : 'கிளவுட் உள்நுழைவு இல்லை. மீண்டும் உள்நுழையும் வரை சேவையகத்தில் சேமிக்கப்படவில்லை.'
      });
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      void enqueueAdminStoreSync(baseRevision, next).then(queued => {
        if (!queued) {
          handleNotify({
            type: 'error',
            title: isEnglish ? 'Queue Persistence Failed' : 'வரிசை சேமிப்பு தோல்வி',
            message: isEnglish ? 'Could not enqueue offline changes safely.' : 'ஆஃப்லைன் மாற்றங்களை வரிசையில் சேமிக்க முடியவில்லை.'
          });
        }
      });
      return;
    }

    const submittedSnapHash = computeStorePayloadIdentity(next);
    const submitEpoch = snapshotEpochRef.current;
    inFlightSaveCountRef.current += 1;
    void saveStoreToApi(next, baseRevision)
      .then((res) => {
        applyAcceptedRevision(res?.storeRevision);
        const pendingState = getPendingAdminSyncState();
        if (pendingState.pending && pendingState.payloadHash === submittedSnapHash) {
          void clearPendingAdminSync({
            generation: pendingState.generation,
            payloadHash: submittedSnapHash,
            operationId: pendingState.operationId
          });
        }
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          if (snapshotEpochRef.current === submitEpoch) {
            void enqueueAdminStoreSync(baseRevision, next);
          }
          handleNotify({
            type: 'error',
            title: isEnglish ? 'Session Expired' : 'அமர்வு முடிந்தது',
            message: isEnglish ? 'Please sign in again to sync your changes.' : 'மாற்றங்களை ஒத்திசைக்க மீண்டும் உள்நுழையவும்.'
          });
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          if (inFlightSaveCountRef.current <= 1 && snapshotEpochRef.current === submitEpoch) {
            setStore(prevStore);
            saveAdminStore(prevStore);
          }
          const refreshEpoch = snapshotEpochRef.current;
          void fetchStoreFromApi()
            .then(freshRes => {
              const acceptFresh = canAcceptServerSnapshot({
                currentRevision: storeRevisionRef.current ?? getPersistedStoreRevision(),
                incomingRevision: freshRes.storeRevision,
                requestEpoch: refreshEpoch,
                currentEpoch: snapshotEpochRef.current,
                hasPendingLocalMutations: hasPendingAdminSync() || getPendingOutboxCount() > 0
              });
              if (freshRes.store && acceptFresh) {
                const hydrated = hydrateAdminStoreDefaults(freshRes.store);
                applyAcceptedRevision(freshRes.storeRevision);
                setStore(hydrated);
                saveAdminStore(hydrated);
              }
            })
            .catch(() => {});
          handleNotify({
            type: 'error',
            title: isEnglish ? 'Server Conflict — Refreshed Latest State' : 'சேவையக முரண்பாடு — புதுப்பிக்கப்பட்டது',
            message: err.message
          });
          return;
        }
        if (snapshotEpochRef.current === submitEpoch) {
          void enqueueAdminStoreSync(baseRevision, next);
        }
        handleNotify({
          type: 'warning',
          title: isEnglish ? 'Sync Pending (Saved Locally)' : 'ஒத்திசைவு நிலுவை (உள்ளூர் சேமிப்பு)',
          message: err instanceof Error ? err.message : 'Saved locally; will retry when connection stabilizes.'
        });
      })
      .finally(() => {
        inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
      });
  };

  const handleDeltaUpdate = async (
    next: AdminStoreData,
    action: AdminDeltaAction,
    data: Record<string, unknown>
  ): Promise<AdminDeltaResult> => {
    const prevStore = store;
    const operationId = typeof data.operationId === 'string' && data.operationId.trim() !== ''
      ? data.operationId.trim()
      : generateOperationId('adm');

    const authExpiry = checkAndEnforceActiveAuthExpiry();
    if (authExpiry.expired) {
      handleNotify({
        type: 'error',
        title: isEnglish ? 'Authorization Expired' : 'அனுமதி முடிந்தது',
        message: authExpiry.message || (isEnglish ? 'Please sign in online to save changes.' : 'மாற்றங்களைச் சேமிக்க மீண்டும் உள்நுழையவும்.')
      });
      return {
        ok: false,
        status: 'auth_required',
        operationId,
        error: authExpiry.message || 'Authorization expired. Sign in online to save changes.'
      };
    }

    // Phase 01B: Never return fake ok:true/queued:true when API token is unavailable
    if (!getApiToken()) {
      handleNotify({
        type: 'error',
        title: isEnglish ? 'Authorization Required' : 'அனுமதி தேவை',
        message: isEnglish
          ? 'Please sign in to save this operation. No changes were committed.'
          : 'இந்தச் செயலைச் சேமிக்க உள்நுழையவும். மாற்றங்கள் சேமிக்கப்படவில்லை.'
      });
      return {
        ok: false,
        status: 'auth_required',
        operationId,
        error: 'Authorization required. Sign in again to save changes.'
      };
    }

    snapshotEpochRef.current += 1;

    // Phase 01F: Record recoverable write-ahead outbox entry under exclusive Web Lock BEFORE online submit
    const onlineNow = typeof navigator === 'undefined' || navigator.onLine;
    const enq = await enqueueAdminDeltaOp(action, data, {
      operationId,
      ...(onlineNow ? { inFlightUntil: new Date(Date.now() + 35_000).toISOString() } : {})
    });
    if (!enq.ok) {
      handleNotify({
        type: 'error',
        title: isEnglish ? 'Local Queue Error' : 'உள்ளூர் வரிசை பிழை',
        message: enq.error || (isEnglish ? 'Unable to persist operation queue safely.' : 'செயல் வரிசையைச் சேமிக்க முடியவில்லை.')
      });
      return {
        ok: false,
        status: 'storage_failed',
        operationId,
        error: enq.error || 'Unable to persist local sync queue.'
      };
    }

    const savedLocally = saveAdminStore(next);
    const effectiveOpId = enq.operationId;
    const expectedGen = enq.generation;
    const expectedHash = enq.payloadHash;
    if (!savedLocally) {
      await acknowledgeQueuedDeltaOp(effectiveOpId, { generation: expectedGen, payloadHash: expectedHash });
      handleNotify({
        type: 'error',
        title: isEnglish ? 'Local Storage Failed' : 'உள்ளூர் சேமிப்பு தோல்வி',
        message: isEnglish ? 'Browser storage is full or unavailable.' : 'உலாவி சேமிப்பகம் கிடைக்கவில்லை.'
      });
      return {
        ok: false,
        status: 'storage_failed',
        operationId: effectiveOpId,
        error: 'Browser storage is full or unavailable.'
      };
    }
    setStore(next);

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { ok: true, status: 'queued', queued: true, operationId: effectiveOpId };
    }

    inFlightSaveCountRef.current += 1;
    let rejected = false;
    try {
      const res = await sendAdminDeltaToApi(action, data, effectiveOpId);
      applyAcceptedRevision(res?.storeRevision);
      await acknowledgeQueuedDeltaOp(effectiveOpId, { generation: expectedGen, payloadHash: expectedHash });
      return {
        ok: true,
        status: 'committed',
        queued: false,
        operationId: effectiveOpId,
        storeRevision: typeof res?.storeRevision === 'number' ? res.storeRevision : undefined
      };
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      const message = err instanceof Error ? err.message : 'Request failed';
      if (status === 401) {
        await updateQueuedDeltaOpStatus(effectiveOpId, 'pending', {
          lastError: 'Session expired. Sign in again to resume.',
          lastHttpStatus: 401,
          expectedGeneration: expectedGen,
          expectedPayloadHash: expectedHash
        });
        handleNotify({
          type: 'error',
          title: isEnglish ? 'Session Expired' : 'அமர்வு முடிந்தது',
          message: isEnglish
            ? 'Your session has expired. Operation is held in queue until you sign in again.'
            : 'அமர்வு முடிந்தது. மீண்டும் உள்நுழையும் வரை செயல் வரிசையில் பாதுகாக்கப்படுகிறது.'
        });
        return { ok: false, status: 'auth_required', operationId: effectiveOpId, error: message };
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        rejected = true;
        await updateQueuedDeltaOpStatus(effectiveOpId, 'rejected', {
          lastError: message,
          lastHttpStatus: status,
          attempts: 1,
          expectedGeneration: expectedGen,
          expectedPayloadHash: expectedHash
        });
        if (inFlightSaveCountRef.current <= 1) {
          setStore(prevStore);
          saveAdminStore(prevStore);
        }
        handleNotify({
          type: 'error',
          title: isEnglish ? 'Server Validation Rejected' : 'சேவையகம் நிராகரித்தது',
          message
        });
        return { ok: false, status: 'rejected', operationId: effectiveOpId, error: message };
      }
      // Network error / 408 / 429 / 5xx: outcome on the server is unknown.
      // Never return ok:true or leave unconfirmed purchase stock displayed as committed.
      // For purchase_inward, immediately transition to `outcome_unknown` so background sync only
      // probes the receipt read-only and never blindly duplicates a submission.
      const nextStatus = action === 'purchase_inward' || 1 >= MAX_RETRY_ATTEMPTS ? 'outcome_unknown' : 'pending';
      await updateQueuedDeltaOpStatus(effectiveOpId, nextStatus, {
        lastError: message,
        lastHttpStatus: status,
        attempts: 1,
        expectedGeneration: expectedGen,
        expectedPayloadHash: expectedHash,
        ...(nextStatus === 'pending' ? { nextRetryAt: new Date(Date.now() + 2_000).toISOString() } : {})
      });
      if (inFlightSaveCountRef.current <= 1) {
        setStore(prevStore);
        saveAdminStore(prevStore);
      }
      handleNotify({
        type: 'warning',
        title: isEnglish ? 'Server Outcome Unknown' : 'சேவையக உறுதிப்படுத்தல் நிலுவை',
        message: isEnglish
          ? 'Connection interrupted before server confirmation. Verify server receipt or retry the existing operation before editing.'
          : 'உறுதிப்படுத்தும் முன் இணைப்பு துண்டிக்கப்பட்டது. சரிபார்த்த பின் தொடரவும்.'
      });
      return { ok: false, status: 'outcome_unknown', queued: false, operationId: effectiveOpId, error: message };
    } finally {
      inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
      if (rejected) {
        const refreshEpoch = snapshotEpochRef.current;
        void fetchStoreFromApi()
          .then(res => {
            const acceptFresh = canAcceptServerSnapshot({
              currentRevision: storeRevisionRef.current ?? getPersistedStoreRevision(),
              incomingRevision: res.storeRevision,
              requestEpoch: refreshEpoch,
              currentEpoch: snapshotEpochRef.current,
              hasPendingLocalMutations: hasPendingAdminSync() || getPendingOutboxCount() > 0 || inFlightSaveCountRef.current > 0
            });
            if (res.store && acceptFresh) {
              applyAcceptedRevision(res.storeRevision);
              const hydrated = hydrateAdminStoreDefaults(res.store);
              setStore(hydrated);
              saveAdminStore(hydrated);
            }
          })
          .catch(() => {});
      }
    }
  };

  const handleResetDemo = () => {
    const authExpiry = checkAndEnforceActiveAuthExpiry();
    if (authExpiry.expired) {
      handleNotify({
        type: 'error',
        title: isEnglish ? 'Authorization Expired' : 'அனுமதி முடிந்தது',
        message: authExpiry.message || (isEnglish ? 'Please sign in online to continue.' : 'தொடர மீண்டும் உள்நுழையவும்.')
      });
      return;
    }
    const baseRev = storeRevisionRef.current ?? getPersistedStoreRevision();
    snapshotEpochRef.current += 1;
    const fresh = resetAdminStore();
    setStore(fresh);
    if (!getApiToken()) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      void enqueueAdminStoreSync(baseRev, fresh);
      return;
    }

    const freshHash = computeStorePayloadIdentity(fresh);
    const resetEpoch = snapshotEpochRef.current;
    void saveStoreToApi(fresh, baseRev)
      .then((res) => {
        applyAcceptedRevision(res?.storeRevision);
        const pendingState = getPendingAdminSyncState();
        if (pendingState.pending && pendingState.payloadHash === freshHash) {
          void clearPendingAdminSync({
            generation: pendingState.generation,
            payloadHash: freshHash,
            operationId: pendingState.operationId
          });
        }
      })
      .catch(() => {
        if (snapshotEpochRef.current === resetEpoch) {
          void enqueueAdminStoreSync(baseRev, fresh);
        }
      });
  };

  useEffect(() => {
    const onSynced = () => {
      const latestRev = getPersistedStoreRevision();
      if (latestRev !== null && (storeRevisionRef.current === null || latestRev >= storeRevisionRef.current)) {
        storeRevisionRef.current = latestRev;
      }
      setStore(loadAdminStore());
    };
    const onRevChanged = (ev: Event) => {
      const rev = (ev as CustomEvent<{ revision?: number }>).detail?.revision;
      if (typeof rev === 'number' && Number.isFinite(rev) && (storeRevisionRef.current === null || rev >= storeRevisionRef.current)) {
        storeRevisionRef.current = Math.floor(rev);
      }
    };
    window.addEventListener(STORE_SYNCED_EVENT, onSynced);
    window.addEventListener(STORE_REVISION_EVENT, onRevChanged);
    return () => {
      window.removeEventListener(STORE_SYNCED_EVENT, onSynced);
      window.removeEventListener(STORE_REVISION_EVENT, onRevChanged);
    };
  }, []);

  useEffect(() => {
    const token = getApiToken();
    if (!token) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;

    const onStoreSynced = (e: Event) => {
      const detail = (e as CustomEvent<AdminStoreData | null>).detail;
      if (detail) {
        const latestRev = getPersistedStoreRevision();
        if (latestRev !== null && (storeRevisionRef.current === null || latestRev >= storeRevisionRef.current)) {
          storeRevisionRef.current = latestRev;
        }
        setStore(hydrateAdminStoreDefaults(detail));
      } else {
        const refreshEpoch = snapshotEpochRef.current;
        void fetchStoreFromApi()
          .then(res => {
            if (cancelled || !res.store) return;
            const pendingLocal = hasPendingAdminSync() || getPendingOutboxCount() > 0 || inFlightSaveCountRef.current > 0;
            if (
              canAcceptServerSnapshot({
                currentRevision: storeRevisionRef.current ?? getPersistedStoreRevision(),
                incomingRevision: res.storeRevision,
                requestEpoch: refreshEpoch,
                currentEpoch: snapshotEpochRef.current,
                hasPendingLocalMutations: pendingLocal
              })
            ) {
              const hydrated = hydrateAdminStoreDefaults(res.store);
              if (saveAdminStore(hydrated)) {
                applyAcceptedRevision(res.storeRevision);
                setStore(hydrated);
              }
            }
          })
          .catch(() => {});
      }
    };
    window.addEventListener(STORE_SYNCED_EVENT, onStoreSynced);

    let cancelled = false;
    const hydrate = async () => {
      const authCheck = await revalidateServerAuth();
      if (cancelled || !authCheck.ok) return;
      if (hasPendingAdminSync()) {
        await syncOfflineData();
      }
      const reqEpoch = snapshotEpochRef.current;
      const res = await fetchStoreFromApi();
      if (cancelled) return;
      if (typeof res.canViewFinancialCosts === 'boolean') {
        const id = getApiSessionIdentity();
        if (id) setApiSessionIdentity({ ...id, canViewFinancialCosts: res.canViewFinancialCosts });
      }
      const pendingLocal = hasPendingAdminSync() || getPendingOutboxCount() > 0 || inFlightSaveCountRef.current > 0;
      const accept = canAcceptServerSnapshot({
        currentRevision: storeRevisionRef.current ?? getPersistedStoreRevision(),
        incomingRevision: res.storeRevision,
        requestEpoch: reqEpoch,
        currentEpoch: snapshotEpochRef.current,
        hasPendingLocalMutations: pendingLocal
      });
      if (!accept) return;
      if (res.empty) {
        applyAcceptedRevision(res.storeRevision);
        // Containment: never silently upload browser demo seed data into an empty cloud database.
        handleNotify({
          type: 'warning',
          title: isEnglish ? 'Cloud Store Empty' : 'கிளவுட் தளம் காலியாக உள்ளது',
          message: isEnglish
            ? 'No cloud records found. Automatic demo seeding is disabled to protect production data.'
            : 'கிளவுட் பதிவுகள் இல்லை. தானியங்கி மாதிரி தரவு பதிவேற்றம் முடக்கப்பட்டுள்ளது.'
        });
      } else if (res.store) {
        const hydrated = hydrateAdminStoreDefaults(res.store);
        if (saveAdminStore(hydrated)) {
          applyAcceptedRevision(res.storeRevision);
          setStore(hydrated);
        }
      }
    };

    void hydrate().catch(err => {
      if (!cancelled && err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        markAuthRevalidationNeeded();
        window.dispatchEvent(new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, { detail: { status: err.status, message: err.message } }));
      }
    });

    // Live 20s background poll for real-time shop bills, stock & KPIs
    const pollTimer = window.setInterval(() => {
      if (
        !cancelled &&
        navigator.onLine &&
        document.visibilityState === 'visible' &&
        !hasPendingAdminSync() &&
        getPendingOutboxCount() === 0 &&
        inFlightSaveCountRef.current === 0
      ) {
        const pollEpoch = snapshotEpochRef.current;
        pollLiveAdminUpdatesFromApi()
          .then((res) => {
            if (cancelled || !res?.live) return;
            const pendingLocal = hasPendingAdminSync() || getPendingOutboxCount() > 0 || inFlightSaveCountRef.current > 0;
            const accept = canAcceptServerSnapshot({
              currentRevision: storeRevisionRef.current ?? getPersistedStoreRevision(),
              incomingRevision: res.storeRevision,
              requestEpoch: pollEpoch,
              currentEpoch: snapshotEpochRef.current,
              hasPendingLocalMutations: pendingLocal
            });
            if (!accept) return;
            const prev = storeRef.current;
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
              ...(res.live.shopRentConfigs ? { shopRentConfigs: res.live.shopRentConfigs } : {}),
              ...(res.live.shopRentPayments ? { shopRentPayments: res.live.shopRentPayments } : {}),
              ...(res.live.ebConfigs ? { ebConfigs: res.live.ebConfigs } : {}),
              ...(res.live.ebBills ? { ebBills: res.live.ebBills } : {}),
              ...(res.live.staffAllocations ? { staffAllocations: res.live.staffAllocations } : {}),
              ...(res.live.staffSalarySettlements ? { staffSalarySettlements: res.live.staffSalarySettlements } : {}),
              ...(res.live.stockMovements ? { stockMovements: res.live.stockMovements } : {}),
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
              ...(typeof res.live.loyaltyEarnPer100 === 'number' ? { loyaltyEarnPer100: res.live.loyaltyEarnPer100 } : {}),
              ...(res.live.posFinancialConfig ? { posFinancialConfig: res.live.posFinancialConfig } : {})
            };
            if (saveAdminStore(merged)) {
              applyAcceptedRevision(res.storeRevision);
              setStore(merged);
            }
          })
          .catch(err => {
            if (!cancelled && err instanceof ApiError && (err.status === 401 || err.status === 403)) {
              markAuthRevalidationNeeded();
              window.dispatchEvent(new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, { detail: { status: err.status, message: err.message } }));
            }
          });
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
    { id: 'customers', label: isEnglish ? 'Customers & Credit (Udhar)' : 'வாடிக்கையாளர்கள் & கடன்', icon: <UsersRound size={17} /> },
    { id: 'expenses', label: isEnglish ? 'Expenses, Rent & EB' : 'செலவு, வாடகை & EB', icon: <Receipt size={17} /> },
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

            {/* Phase 01I: Accurate Sync Status Pill */}
            <button
              onClick={() => {
                if (authRequired) {
                  window.dispatchEvent(new CustomEvent(BARAKAH_AUTH_REQUIRED_EVENT, { detail: { status: 401, message: 'Session expired or offline authorization requires re-authentication to resume cloud sync.' } }));
                } else if (rejectedCount > 0 || outcomeUnknownCount > 0) {
                  setRejectedDialogOpen(true);
                } else {
                  void syncNow();
                }
              }}
              className={`bb-btn-outline ${
                statusKind === 'synced'
                  ? 'bb-sync-pill--online'
                  : statusKind === 'offline' || statusKind === 'rejected' || statusKind === 'storage_error' || statusKind === 'auth_required'
                    ? 'bb-sync-pill--offline'
                    : 'bb-sync-pill--pending'
              }`}
              style={{
                padding: '5px 11px',
                fontSize: 12,
                borderRadius: 999
              }}
              title={
                [
                  `Status: ${statusKind}`,
                  `Pending: ${pendingCount}`,
                  `Rejected: ${rejectedCount}`,
                  `Unknown: ${outcomeUnknownCount}`,
                  lastSyncAt ? `Last synced: ${new Date(lastSyncAt).toLocaleTimeString()}` : 'Not synced yet'
                ].join(' | ')
              }
            >
              {isSyncing ? <RefreshCw size={13} /> : isOnline && !authRequired && !outboxUnreadable ? <Wifi size={13} /> : <WifiOff size={13} />}
              <span>
                {statusKind === 'storage_error'
                  ? (isEnglish ? 'Storage Error' : 'சேமிப்பு பிழை')
                  : statusKind === 'auth_required'
                    ? (isEnglish ? 'Sign In Required' : 'உள்நுழைவு தேவை')
                    : statusKind === 'syncing'
                      ? (isEnglish ? 'Syncing...' : 'ஒத்திசைக்கிறது...')
                      : statusKind === 'offline'
                        ? (isEnglish ? `Offline (${pendingCount})` : `ஆஃப்லைன் (${pendingCount})`)
                        : statusKind === 'rejected'
                          ? (isEnglish ? `Rejected (${rejectedCount})` : `நிராகரிப்பு (${rejectedCount})`)
                          : statusKind === 'outcome_unknown'
                            ? (isEnglish ? `Verify Sync (${outcomeUnknownCount})` : `சரிபார் (${outcomeUnknownCount})`)
                            : statusKind === 'pending'
                              ? (isEnglish ? `Pending (${pendingCount})` : `நிலுவை (${pendingCount})`)
                              : (isEnglish ? 'Synced' : 'ஒத்திசைந்தது')}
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

          {activeTab === 'reporting' && (
            <AdminReportingView
              store={store}
              isEnglish={isEnglish}
              canViewFinancialCosts={
                getApiSessionIdentity()?.canViewFinancialCosts ??
                (currentUser.role === 'Administrator' || currentUser.username.toUpperCase() === 'ADMIN')
              }
            />
          )}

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

          {activeTab === 'expenses' && (
            <AdminExpensesView
              store={store}
              searchQuery={searchQuery}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
              onNotify={handleNotify}
              onConfirm={handleConfirm}
              isEnglish={isEnglish}
              currentUsername={currentUser.username}
              isHqAdmin={
                currentUser.role === 'Administrator' ||
                currentUser.username.toUpperCase() === 'ADMIN'
              }
            />
          )}

          {activeTab === 'settings' && (
            <AdminSettingsView
              store={store}
              onUpdateStore={handleUpdateStore}
              onDeltaUpdate={handleDeltaUpdate}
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
      <RejectedSyncDialog
        open={rejectedDialogOpen}
        onClose={() => setRejectedDialogOpen(false)}
        isEnglish={isEnglish}
        isAdmin={currentUser?.role === 'Administrator'}
      />
    </div>
  );
};
