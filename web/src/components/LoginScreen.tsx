import React, { useState, useEffect, useRef } from 'react';
import {
  ShieldCheck,
  Shield,
  Store,
  User,
  Lock,
  Eye,
  EyeOff,
  Pause,
  Play,
  AlertCircle,
  Info,
  Globe,
  Power,
  Server,
  Download
} from 'lucide-react';
import { APP_VERSION_TAG } from '../lib/version';
import { posConfirm } from '../lib/posDialog';
import { findStoredUser, savePermissionsForUser } from '../lib/userStore';
import { hydrateAdminStoreDefaults, loadAdminStore, saveAdminStore } from '../lib/shopStore';
import {
  getOutcomeUnknownCount,
  getPendingOutboxCount,
  getPersistedStoreRevision,
  getRejectedOutboxCount,
  hasPendingAdminSync,
  hasSqliteDesktopBridge,
  mirrorCatalogSnapshotToDesktopSqlite,
  setPersistedStoreRevision
} from '../lib/offlineSync';
import {
  canSwitchBackendOrAccount,
  countUnresolvedOfflineOps,
  markCatalogSyncReadyForSession
} from '../lib/desktopReadiness';
import {
  ApiError,
  cacheOfflineCredential,
  establishOfflineSessionIdentity,
  fetchStoreFromApi,
  isDevLoginFallbackAllowed,
  loginWithApi,
  revokeCachedOfflineCredential,
  setApiToken,
  verifyOfflineCredential
} from '../lib/apiClient';
import barakahIcon from '../assets/barakah-icon.png';
import slide1Img from '../assets/login/slide_1.webp';
import slide2Img from '../assets/login/slide_2.webp';
import slide3Img from '../assets/login/slide_3.webp';
import './LoginScreen.css';

interface LoginScreenProps {
  onLogin: (user: { username: string; role: string; shopId?: string }) => void;
  isEnglish: boolean;
  onToggleLanguage: (isEnglish: boolean) => void;
  onOpenDownloadPage?: () => void;
}

const SLIDES = [
  {
    img: slide1Img,
    title: 'Built for Speed',
    subtitle: 'Seamless GST billing & live inventory for modern supermarkets.'
  },
  {
    img: slide2Img,
    title: 'Bulk to Retail',
    subtitle: 'Manage wholesale bags, carton boxes, and flexible weight packs effortlessly.'
  },
  {
    img: slide3Img,
    title: 'One HQ, Five Shops',
    subtitle: 'Unified analytics, Udhaar ledgers, and stock allocation across branches.'
  }
];

const REMEMBERED_ADMIN_KEY = 'barakah_remembered_admin_v1';

export const LoginScreen: React.FC<LoginScreenProps> = ({
  onLogin,
  isEnglish,
  onToggleLanguage,
  onOpenDownloadPage
}) => {
  const [loginMode, setLoginMode] = useState<'admin' | 'shop'>('admin');
  const [username, setUsername] = useState<string>(() => {
    try {
      return localStorage.getItem(REMEMBERED_ADMIN_KEY) || '';
    } catch {
      return '';
    }
  });
  const [password, setPassword] = useState('');
  const [obscurePassword, setObscurePassword] = useState(true);
  const [rememberMe, setRememberMe] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [infoNotice, setInfoNotice] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [loginStage, setLoginStage] = useState('');

  // Slideshow state
  const [currentSlide, setCurrentSlide] = useState(0);
  const [isPaused, setIsPaused] = useState(false);

  // Desktop backend configuration (Phase 7 Windows distribution)
  const [backendStatus, setBackendStatus] = useState<{
    configured: boolean;
    apiTarget: string | null;
    origin: string | null;
    rejectedReason: string | null;
    envLocked: boolean;
    hasUnresolvedOperations: boolean;
    pendingOperationsCount: number;
  } | null>(null);
  const [showBackendModal, setShowBackendModal] = useState(false);
  const [backendInput, setBackendInput] = useState('');
  const [backendModalError, setBackendModalError] = useState('');
  const [savingBackend, setSavingBackend] = useState(false);

  useEffect(() => {
    if (window.isElectron && window.barakahFs?.getBackendConfigStatus) {
      window.barakahFs
        .getBackendConfigStatus()
        .then((st) => {
          setBackendStatus(st);
          if (st.apiTarget) {
            setBackendInput(st.apiTarget);
          }
        })
        .catch(() => {});
    }
  }, []);

  const handleSaveBackendConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!window.barakahFs?.saveBackendConfig) return;
    setBackendModalError('');
    const nextUrlText = backendInput.trim();
    let nextOrigin: string | null = null;
    try {
      nextOrigin = new URL(nextUrlText).origin;
    } catch {
      nextOrigin = null;
    }
    const switchGuard = canSwitchBackendOrAccount({
      currentOrigin: backendStatus?.origin || null,
      nextOrigin,
      pendingOutbox: getPendingOutboxCount(),
      rejectedOutbox: getRejectedOutboxCount(),
      outcomeUnknown: getOutcomeUnknownCount(),
      pendingAdminSync: hasPendingAdminSync()
    });
    if (
      !switchGuard.allowed ||
      (backendStatus?.hasUnresolvedOperations && backendStatus?.origin && nextOrigin && backendStatus.origin !== nextOrigin)
    ) {
      setBackendModalError(
        switchGuard.reason ||
          `Cannot switch backend server while ${backendStatus?.pendingOperationsCount || 1} unresolved offline transaction(s) exist.`
      );
      return;
    }
    setSavingBackend(true);
    try {
      const next = await window.barakahFs.saveBackendConfig({ apiTarget: nextUrlText });
      setBackendStatus(next);
      setBackendInput(next.apiTarget || '');
      setShowBackendModal(false);
      setErrorMsg('');
      setInfoNotice(
        isEnglish
          ? `Server configured: ${next.origin || next.apiTarget}`
          : `சர்வர் இணைக்கப்பட்டது: ${next.origin || next.apiTarget}`
      );
    } catch (err) {
      setBackendModalError(err instanceof Error ? err.message : 'Unable to save backend server URL.');
    } finally {
      setSavingBackend(false);
    }
  };

  // Skywalk-style rate limiter (5 attempts per 2-min window -> 60s lockout)
  const [failedAttempts, setFailedAttempts] = useState<number[]>([]);
  const [lockoutUntil, setLockoutUntil] = useState<number>(0);

  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isPaused) return;
    const timer = window.setInterval(() => {
      setCurrentSlide(prev => (prev + 1) % SLIDES.length);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [isPaused]);

  const switchMode = (mode: 'admin' | 'shop') => {
    setLoginMode(mode);
    setErrorMsg('');
    setInfoNotice('');
    if (mode === 'admin') {
      try {
        setUsername(localStorage.getItem(REMEMBERED_ADMIN_KEY) || '');
      } catch {
        setUsername('');
      }
      setPassword('');
    } else {
      setUsername('');
      setPassword('');
    }
  };

  const handleCloseApp = async () => {
    const ok = await posConfirm(
      isEnglish ? 'Are you sure you want to exit Barakah Bepaar?' : 'மென்பொருளிலிருந்து வெளியேற வேண்டுமா?',
      { title: isEnglish ? 'Exit Barakah Bepaar' : 'வெளியேறு', confirmLabel: isEnglish ? 'Yes, Exit' : 'ஆம்', cancelLabel: isEnglish ? 'Cancel' : 'ரத்து' }
    );
    if (ok) {
      if (window.electronAPI) {
        window.electronAPI.closeWindow();
      } else {
        window.close();
      }
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isSubmitting) return;
    setErrorMsg('');
    setInfoNotice('');

    const now = Date.now();
    if (lockoutUntil > now) {
      const secs = Math.ceil((lockoutUntil - now) / 1000);
      setErrorMsg(`Too many failed attempts. Please wait ${secs}s before trying again.`);
      return;
    }

    const trimmedUser = username.trim();
    const trimmedPass = password.trim();

    if (!trimmedUser) {
      setErrorMsg(isEnglish ? 'Please enter your username.' : 'பயனர் பெயரை உள்ளிடவும்.');
      usernameRef.current?.focus();
      return;
    }

    if (!trimmedPass) {
      setErrorMsg(isEnglish ? 'Please enter your password.' : 'கடவுச்சொல்லை உள்ளிடவும்.');
      passwordRef.current?.focus();
      return;
    }

    const rememberAdminIfNeeded = () => {
      if (loginMode === 'admin') {
        try {
          if (rememberMe) {
            localStorage.setItem(REMEMBERED_ADMIN_KEY, username.trim());
          } else {
            localStorage.removeItem(REMEMBERED_ADMIN_KEY);
          }
        } catch {}
      }
    };

    const recordFailure = (customMsg?: string) => {
      const recent = [...failedAttempts.filter(ts => now - ts < 120000), now];
      setFailedAttempts(recent);
      if (recent.length >= 5) {
        setLockoutUntil(now + 60000);
        setErrorMsg('5 failed attempts detected. Login locked for 60 seconds.');
      } else {
        setErrorMsg(
          customMsg ||
            (loginMode === 'admin'
              ? 'Invalid Admin credentials. Please check your username and password.'
              : 'Invalid Shop credentials. Please check your username and password.')
        );
      }
      passwordRef.current?.select();
    };

    setIsSubmitting(true);
    setLoginStage(isEnglish ? '1/2 Authenticating credentials...' : '1/2 கணக்கை சரிபார்க்கிறது...');
    try {
      try {
        sessionStorage.removeItem('barakah_initial_sync_error');
      } catch {}
      const apiRes = await loginWithApi(trimmedUser, trimmedPass, loginMode);
      if (apiRes.permissions) {
        savePermissionsForUser(apiRes.user.username, apiRes.permissions);
      }
      try {
        await cacheOfflineCredential(
          apiRes.user.username,
          trimmedPass,
          apiRes.user,
          apiRes.permissions,
          {
            offlineGrantAvailable: apiRes.offlineGrantAvailable,
            offlineGrant: apiRes.offlineGrant,
            offlineGrantCanonical: apiRes.offlineGrantCanonical,
            offlineGrantHmac: apiRes.offlineGrantHmac,
            offlineGrantSig: apiRes.offlineGrantSig,
            offlineGrantPubKeyJwk: apiRes.offlineGrantPubKeyJwk
          }
        );
      } catch {
        // Offline credential caching failing closed must never block legitimate online login
      }
      if (
        !hasPendingAdminSync() &&
        getPendingOutboxCount() === 0 &&
        getRejectedOutboxCount() === 0 &&
        getOutcomeUnknownCount() === 0
      ) {
        setLoginStage(isEnglish ? '2/2 Syncing assigned shop & catalog...' : '2/2 கடை மற்றும் பட்டியல் ஒத்திசைக்கிறது...');
        try {
          const revBeforeFetch = getPersistedStoreRevision();
          const storeRes = await fetchStoreFromApi();
          if (storeRes && !storeRes.empty && storeRes.store) {
            const latestRev = getPersistedStoreRevision();
            const incomingOld =
              typeof storeRes.storeRevision === 'number' &&
              latestRev !== null &&
              Math.floor(storeRes.storeRevision) < latestRev;
            if (!incomingOld && (revBeforeFetch === null || latestRev === null || latestRev === revBeforeFetch)) {
              const hydrated = hydrateAdminStoreDefaults(storeRes.store);
              if (saveAdminStore(hydrated, { fromServerSync: true })) {
                if (typeof storeRes.storeRevision === 'number') {
                  setPersistedStoreRevision(storeRes.storeRevision);
                }
                if (hasSqliteDesktopBridge()) {
                  await mirrorCatalogSnapshotToDesktopSqlite(hydrated, storeRes.storeRevision).catch(() => {});
                }
                markCatalogSyncReadyForSession(apiRes.user.username, apiRes.user.shopId);
              }
            }
          } else if (storeRes?.empty && apiRes.user.role !== 'Administrator') {
            try {
              sessionStorage.setItem(
                'barakah_initial_sync_error',
                'Central HQ product catalog has not been initialized yet. Contact HQ Admin first.'
              );
            } catch {}
          }
        } catch (syncErr) {
          if (apiRes.user.role !== 'Administrator') {
            try {
              sessionStorage.setItem(
                'barakah_initial_sync_error',
                syncErr instanceof Error
                  ? syncErr.message
                  : 'Unable to complete initial shop catalog sync.'
              );
            } catch {}
          }
        }
      } else {
        markCatalogSyncReadyForSession(apiRes.user.username, apiRes.user.shopId);
      }
      rememberAdminIfNeeded();
      setFailedAttempts([]);
      onLogin({ username: apiRes.user.username, role: apiRes.user.role, shopId: apiRes.user.shopId });
      return;
    } catch (err) {
      if (err instanceof ApiError) {
        // Explicit server rejection (wrong credentials, wrong tab role, disabled account, rate-limited)
        if (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 429) {
          if (err.status === 403 && /disabled/i.test(err.message)) {
            revokeCachedOfflineCredential(trimmedUser);
          }
          recordFailure(err.status === 401 ? undefined : err.message);
          return;
        }
        // Unconfigured backend / packaged desktop with no backend URL -> never allow dev fallback
        if (err.status === 503 && (err.code === 'DESKTOP_NO_BACKEND' || !isDevLoginFallbackAllowed())) {
          setErrorMsg(err.message);
          return;
        }
        // Offline / upstream backend unreachable (including packaged Electron bridge 502/504):
        // validate against PBKDF2-SHA256 + bounded signed offline authorization grant only.
        const isTransportOffline =
          err.code === 'NETWORK_ERROR' ||
          err.status === 0 ||
          err.code === 'TIMEOUT' ||
          err.status === 408 ||
          err.code === 'DESKTOP_BACKEND_UNREACHABLE' ||
          err.status === 502 ||
          err.code === 'DESKTOP_BACKEND_TIMEOUT' ||
          err.status === 504;

        if (isTransportOffline) {
          const cached = await verifyOfflineCredential(trimmedUser, trimmedPass);
          if (cached) {
            if (loginMode === 'admin' && cached.role !== 'Administrator') {
              setErrorMsg('This is a Shop/Staff account. Please use the "Shop / Staff" tab to open POS.');
              return;
            }
            if (loginMode === 'shop' && cached.role === 'Administrator') {
              setErrorMsg('This is an Admin account. Please use the "Admin" tab to access HQ Dashboard.');
              return;
            }
            establishOfflineSessionIdentity(cached.grant);
            savePermissionsForUser(cached.username, cached.permissions);
            rememberAdminIfNeeded();
            setFailedAttempts([]);
            onLogin({ username: cached.username, role: cached.role, shopId: cached.shopId });
            return;
          }
          if (!isDevLoginFallbackAllowed()) {
            setErrorMsg(
              isEnglish
                ? 'Offline or backend unreachable, and no valid unexpired offline authorization was found for this user. Connect online to authenticate.'
                : 'இணையம் இல்லை அல்லது செல்லுபடியாகும் ஆஃப்லைன் அனுமதி இல்லை. ஆன்லைனில் உள்நுழையவும்.'
            );
            return;
          }
        } else {
          const isUnreachableDevProxy =
            isDevLoginFallbackAllowed() && (err.code === 'INVALID_RESPONSE' || err.status === 502 || err.status === 503 || err.status === 504);
          if (!isUnreachableDevProxy) {
            setErrorMsg(err.message || 'Unable to reach authentication server.');
            return;
          }
        }
      } else if (!isDevLoginFallbackAllowed()) {
        setErrorMsg('Unable to reach authentication server.');
        return;
      }
    } finally {
      setIsSubmitting(false);
      setLoginStage('');
    }

    // Explicit development-build-only fallback (dead-code eliminated in production & packaged Electron)
    if (isDevLoginFallbackAllowed()) {
      setApiToken(null);
      const storedUser = findStoredUser(trimmedUser);
      if (storedUser && storedUser.password === trimmedPass) {
        if (loginMode === 'admin' && storedUser.level !== 'Administrator') {
          setErrorMsg('This is a Shop/Staff account. Please use the "Shop / Staff" tab to open POS.');
          return;
        }
        if (loginMode === 'shop' && storedUser.level === 'Administrator') {
          setErrorMsg('This is an Admin account. Please use the "Admin" tab to access HQ Dashboard.');
          return;
        }

        rememberAdminIfNeeded();
        setFailedAttempts([]);
        const matchedShop =
          storedUser.level === 'User'
            ? loadAdminStore().shops.find(
                s => s.cashierUsername.trim().toUpperCase() === storedUser.username.trim().toUpperCase()
              )
            : undefined;
        onLogin({ username: storedUser.username, role: storedUser.level, shopId: matchedShop?.id });
        return;
      }
    }

    recordFailure();
  };

  const activeSlide = SLIDES[currentSlide];

  return (
    <div className="bb-login-shell">
      {/* ====================================================================
          LEFT PANEL — BRANDED SUPERMARKET SLIDESHOW HERO
          ==================================================================== */}
      <div className="bb-login-left">
        {SLIDES.map((s, idx) => (
          <img
            key={idx}
            src={s.img}
            alt={s.title}
            className="bb-login-slide-img"
            style={{
              opacity: currentSlide === idx ? 1 : 0,
              transform: currentSlide === idx ? 'scale(1.03)' : 'scale(1)'
            }}
          />
        ))}
        <div className="bb-login-scrim" />

        <div className="bb-login-left-content">
          {/* Top-Left Brand Header */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <div className="bb-login-brand-badge">
              <img
                src={barakahIcon}
                alt="Barakah Bepaar"
                style={{ width: 28, height: 28, objectFit: 'contain', filter: 'drop-shadow(0 1px 2px rgba(0,0,0,0.2))' }}
              />
            </div>
            <div>
              <div style={{ fontSize: 21, fontWeight: 800, letterSpacing: 3.5, lineHeight: 1.1 }}>
                BARAKAH BEPAAR
              </div>
              <div style={{ fontSize: 9.5, letterSpacing: 2.8, opacity: 0.88, marginTop: 3 }}>
                ~ SMART RETAIL &amp; WHOLESALE ~
              </div>
            </div>
          </div>

          {/* Bottom Taglines + Controls */}
          <div>
            <div style={{ marginBottom: 22, maxWidth: 460 }}>
              <div style={{ fontSize: 30, fontStyle: 'italic', fontWeight: 700, lineHeight: 1.2 }}>
                {activeSlide.title}
              </div>
              <div style={{ fontSize: 14, color: 'rgba(255,255,255,0.86)', marginTop: 6, lineHeight: 1.45 }}>
                {activeSlide.subtitle}
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {SLIDES.map((_, idx) => (
                  <div
                    key={idx}
                    className="bb-login-dot"
                    onClick={() => setCurrentSlide(idx)}
                    style={{
                      width: currentSlide === idx ? 32 : 10,
                      background: currentSlide === idx ? '#38BDF8' : 'rgba(255, 255, 255, 0.35)'
                    }}
                  />
                ))}
              </div>

              <button
                type="button"
                className="bb-login-pause-btn"
                onClick={() => setIsPaused(p => !p)}
                title={isPaused ? 'Resume Slideshow' : 'Pause Slideshow'}
              >
                {isPaused ? <Play size={14} /> : <Pause size={14} />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ====================================================================
          RIGHT PANEL — LIGHT SAAS AUTH FORM (ADMIN / SHOP ROLE ROUTING)
          ==================================================================== */}
      <div className="bb-login-right">
        {/* Top Utility Row */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {window.isElectron && (
              <button
                type="button"
                onClick={handleCloseApp}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  background: '#FFFFFF',
                  border: '1px solid #E2E8F0',
                  borderRadius: 999,
                  padding: '5px 11px',
                  fontSize: 12,
                  color: '#B91C1C',
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                <Power size={13} /> Exit
              </button>
            )}
            <button
              type="button"
              onClick={() => onToggleLanguage(!isEnglish)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                background: '#FFFFFF',
                border: '1px solid #E2E8F0',
                borderRadius: 999,
                padding: '5px 11px',
                fontSize: 12,
                color: '#475569',
                fontWeight: 600,
                cursor: 'pointer'
              }}
              title="Switch POS Language / மொழி மாற்றம்"
            >
              <Globe size={13} /> {isEnglish ? 'தமிழ்' : 'English'}
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {window.isElectron && backendStatus && (
              <button
                type="button"
                onClick={() => {
                  setBackendModalError('');
                  setBackendInput(backendStatus.apiTarget || 'https://');
                  setShowBackendModal(true);
                }}
                disabled={backendStatus.envLocked}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  background: backendStatus.configured ? '#F0FDF4' : '#FFFBEB',
                  border: `1px solid ${backendStatus.configured ? '#86EFAC' : '#FCD34D'}`,
                  borderRadius: 999,
                  padding: '5px 10px',
                  fontSize: 11.5,
                  color: backendStatus.configured ? '#166534' : '#92400E',
                  fontWeight: 600,
                  cursor: backendStatus.envLocked ? 'not-allowed' : 'pointer'
                }}
                title={backendStatus.apiTarget || 'Configure Backend HTTPS Server'}
              >
                <Server size={13} />
                <span>{backendStatus.configured ? 'Server Configured' : 'Server Setup'}</span>
              </button>
            )}
            <div className="bb-secure-pill">
              <ShieldCheck size={14} color="#0EA5E9" />
              <span>Secure Access</span>
            </div>
          </div>
        </div>

        {/* Centered Auth Card */}
        <div className="bb-login-card-inner">
          <div style={{ textAlign: 'center', marginBottom: 24 }}>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 800, color: '#0F172A', letterSpacing: -0.4 }}>
              Welcome Back!
            </h1>
            <p style={{ margin: '6px 0 0 0', fontSize: 13.5, color: '#64748B' }}>
              {loginMode === 'admin'
                ? 'Sign in to Barakah Bepaar HQ Admin Dashboard'
                : 'Sign in with shop counter credentials (Classic POS)'}
            </p>
          </div>

          {/* Segmented Mode Toggle: Admin vs Shop / Staff */}
          <div className="bb-mode-toggle" style={{ marginBottom: 22 }}>
            <button
              type="button"
              className={`bb-mode-tab ${loginMode === 'admin' ? 'active' : ''}`}
              onClick={() => switchMode('admin')}
            >
              <Shield size={15} color={loginMode === 'admin' ? '#0EA5E9' : '#64748B'} />
              <span>Admin</span>
            </button>
            <button
              type="button"
              className={`bb-mode-tab ${loginMode === 'shop' ? 'active' : ''}`}
              onClick={() => switchMode('shop')}
            >
              <Store size={15} color={loginMode === 'shop' ? '#0EA5E9' : '#64748B'} />
              <span>Shop / Staff</span>
            </button>
          </div>

          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* Username / Email Field */}
            <div>
              <label style={{ display: 'block', fontSize: 12.5, fontWeight: 600, color: '#334155', marginBottom: 6 }}>
                {loginMode === 'admin' ? 'Admin Username / Email' : 'Shop Counter ID'}
              </label>
              <div className="bb-auth-input-wrap">
                <User size={16} color="#94A3B8" />
                <input
                  ref={usernameRef}
                  type="text"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  placeholder={loginMode === 'admin' ? 'admin' : 'SHOP1'}
                  autoComplete="username"
                  autoFocus
                />
              </div>
            </div>

            {/* Password Field */}
            <div>
              <label style={{ display: 'block', fontSize: 12.5, fontWeight: 600, color: '#334155', marginBottom: 6 }}>
                Password
              </label>
              <div className="bb-auth-input-wrap">
                <Lock size={16} color="#94A3B8" />
                <input
                  ref={passwordRef}
                  type={obscurePassword ? 'password' : 'text'}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="••••••••"
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  onClick={() => setObscurePassword(v => !v)}
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94A3B8', padding: 2 }}
                  tabIndex={-1}
                >
                  {obscurePassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            {/* Remember Me + Forgot Password Row (Admin Mode) */}
            {loginMode === 'admin' ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12.5 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 7, color: '#475569', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={e => setRememberMe(e.target.checked)}
                    style={{ accentColor: '#1F4E63', width: 15, height: 15 }}
                  />
                  Remember Me
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setInfoNotice('Contact your Store Administrator to reset your password.')
                  }
                  style={{ border: 'none', background: 'transparent', color: '#0284C7', fontWeight: 600, cursor: 'pointer', fontSize: 12.5 }}
                >
                  Forgot Password?
                </button>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: '#475569', display: 'flex', justifyContent: 'space-between' }}>
                <span>Opens Classic Vanigam POS UI</span>
                <span style={{ fontWeight: 600, color: '#1F4E63' }}>Authorized Branch Counter Login</span>
              </div>
            )}

            {/* Error Banner */}
            {errorMsg && (
              <div
                style={{
                  background: '#FEF2F2',
                  border: '1px solid #FECACA',
                  color: '#B91C1C',
                  borderRadius: 10,
                  padding: '9px 12px',
                  fontSize: 12.5,
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8
                }}
              >
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{errorMsg}</span>
              </div>
            )}

            {/* Helpful Info Banner */}
            {infoNotice && (
              <div
                style={{
                  background: '#EFF6FF',
                  border: '1px solid #BFDBFE',
                  color: '#1E40AF',
                  borderRadius: 10,
                  padding: '9px 12px',
                  fontSize: 12.5,
                  fontWeight: 500
                }}
              >
                {infoNotice}
              </div>
            )}

            {/* Primary CTA Button */}
            <button type="submit" className="bb-login-cta" disabled={isSubmitting}>
              {isSubmitting
                ? (loginStage || (isEnglish ? 'Signing in...' : 'உள்நுழைகிறது...'))
                : (loginMode === 'admin' ? 'Login to HQ Dashboard' : 'Start Shop Counter')}
            </button>
          </form>

          {/* Developed By Barakah Tech Credit */}
          <div
            style={{
              marginTop: 22,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 7,
              fontSize: 11.5,
              color: '#64748B',
              opacity: 0.85
            }}
          >
            <span>Developed by</span>
            <img src={barakahIcon} alt="Barakah Tech" style={{ width: 16, height: 16, objectFit: 'contain' }} />
            <strong style={{ color: '#0F172A', letterSpacing: 0.5 }}>BARAKAH TECH</strong>
            <span>· {APP_VERSION_TAG}</span>
          </div>

          {/* Official Windows Desktop App Download CTA (Web Only) */}
          {typeof window !== 'undefined' && !window.isElectron && (
            <div style={{ marginTop: 14 }}>
              <a
                href="/download"
                onClick={(e) => {
                  if (onOpenDownloadPage) {
                    e.preventDefault();
                    onOpenDownloadPage();
                  }
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  minHeight: 44,
                  padding: '0 14px',
                  borderRadius: 10,
                  border: '1.5px solid #BAE6FD',
                  background: '#F0F9FF',
                  color: '#0C4A6E',
                  fontSize: 13,
                  fontWeight: 700,
                  textDecoration: 'none',
                  cursor: 'pointer'
                }}
              >
                <Download size={16} aria-hidden="true" />
                <span>Download Desktop App (Windows)</span>
              </a>
            </div>
          )}

          {/* Restricted Access Notice Box */}
          <div
            style={{
              marginTop: 16,
              background: '#F1F5F9',
              border: '1px solid #E2E8F0',
              borderRadius: 10,
              padding: '10px 14px',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 11.5,
              color: '#64748B',
              lineHeight: 1.4
            }}
          >
            <Info size={16} color="#64748B" style={{ flexShrink: 0 }} />
            <span>
              {loginMode === 'admin'
                ? 'This portal is restricted to authorized Barakah Bepaar HQ administrators only.'
                : 'Shop login opens the fast keyboard-driven counter POS. Contact HQ Admin for PIN resets.'}
            </span>
          </div>
        </div>
      </div>

      {showBackendModal && (
        <div className="win-modal-overlay" style={{ zIndex: 1200 }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Configure Desktop Backend Server"
            className="win-modal-window"
            style={{ width: 460 }}
          >
            <div className="win-modal-titlebar">
              <span>Server Connection Setup (HTTPS)</span>
              <button
                type="button"
                aria-label="Close"
                className="win-control-btn"
                style={{ color: '#B91C1C' }}
                onClick={() => setShowBackendModal(false)}
              >
                ✕
              </button>
            </div>
            <form onSubmit={handleSaveBackendConfig} style={{ padding: 14 }}>
              <div style={{ fontSize: 12.5, color: '#334155', marginBottom: 8 }}>
                Enter your Barakah Bepaar cloud or branch HTTPS server URL:
              </div>
              <input
                type="url"
                value={backendInput}
                onChange={(e) => setBackendInput(e.target.value)}
                placeholder="https://bepaar.barakahtechnologies.com"
                autoFocus
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  border: '1px solid #94A3B8',
                  borderRadius: 4,
                  fontSize: 13,
                  marginBottom: 8
                }}
              />
              {backendStatus?.hasUnresolvedOperations ||
              countUnresolvedOfflineOps({
                pendingOutbox: getPendingOutboxCount(),
                rejectedOutbox: getRejectedOutboxCount(),
                outcomeUnknown: getOutcomeUnknownCount(),
                pendingAdminSync: hasPendingAdminSync()
              }) > 0 ? (
                <div
                  style={{
                    background: '#FFFBEB',
                    border: '1px solid #FCD34D',
                    color: '#92400E',
                    borderRadius: 4,
                    padding: '6px 8px',
                    fontSize: 11.5,
                    marginBottom: 10
                  }}
                >
                  Server change is locked while unresolved offline transactions exist on this terminal. Sync pending bills before changing the server URL.
                </div>
              ) : null}
              <div style={{ fontSize: 11, color: '#64748B', marginBottom: 10 }}>
                HTTPS is strictly enforced for remote servers. Saved locally outside installation files and preserved across updates.
              </div>
              {backendModalError && (
                <div
                  style={{
                    background: '#FEF2F2',
                    border: '1px solid #FECACA',
                    color: '#B91C1C',
                    borderRadius: 4,
                    padding: '6px 8px',
                    fontSize: 12,
                    marginBottom: 10
                  }}
                >
                  {backendModalError}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="submit"
                  className="win-btn-classic"
                  style={{ minWidth: 110, height: 26, fontWeight: 'bold' }}
                  disabled={savingBackend}
                >
                  {savingBackend ? 'Saving...' : 'Save Server URL'}
                </button>
                <button
                  type="button"
                  className="win-btn-classic"
                  style={{ minWidth: 70, height: 26 }}
                  onClick={() => setShowBackendModal(false)}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
