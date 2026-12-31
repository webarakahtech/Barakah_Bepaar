import React, { useEffect, useMemo, useState } from 'react';
import {
  AdminStoreData,
  ShopProfile,
  currentHHMM,
  loadAdminStore,
  recordStaffAttendancePunch,
  saveShopBiometricConfig,
  saveStaffBiometricEnrollment
} from '../lib/shopStore';
import { resolveEffectiveStaffAssignment } from '../lib/cr03ExpensesAndProfit';
import {
  BiometricDriver,
  HardwareProbeResult,
  captureLiveFingerprint,
  enrollStaffBiometric,
  probeBiometricHardware
} from '../lib/biometricBridge';
import { STORE_SYNCED_EVENT } from '../lib/offlineSync';
import { getApiToken, verifyStaffPinFromApi } from '../lib/apiClient';
import '../styles/classicTheme.css';

interface PosAttendanceScreenProps {
  onClose: () => void;
  isEnglish?: boolean;
  cashierUsername?: string;
  shopId?: string;
  isAdmin?: boolean;
}

export const PosAttendanceScreen: React.FC<PosAttendanceScreenProps> = ({
  onClose,
  isEnglish = true,
  cashierUsername = 'SHOP1',
  shopId,
  isAdmin = false
}) => {
  const [store, setStore] = useState<AdminStoreData>(() => loadAdminStore());
  const activeShop =
    (shopId ? store.shops.find(s => s.id === shopId) : undefined) ||
    store.shops.find(s => s.cashierUsername.toUpperCase() === cashierUsername.toUpperCase()) ||
    store.shops[0];
  const currentShopId = activeShop?.id || 'shop-1';

  const today = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();

  const shopStaff = useMemo(
    () =>
      (store.staff || []).filter(s => {
        if (s.status !== 'Active') return false;
        if (isAdmin) return true;
        if (s.shopId === currentShopId) return true;
        return resolveEffectiveStaffAssignment(store, s.id, today).shopId === currentShopId;
      }),
    [store, currentShopId, isAdmin, today]
  );

  const [selectedStaffId, setSelectedStaffId] = useState<string>(() => shopStaff[0]?.id || '');
  const [verifyMode, setVerifyMode] = useState<'Fingerprint' | 'RFID' | 'PIN'>('Fingerprint');
  const [rfidOrPinInput, setRfidOrPinInput] = useState('');
  const [hwProbe, setHwProbe] = useState<HardwareProbeResult>({
    connected: false,
    driver: 'NONE',
    deviceLabel: 'Probing USB / Biometric Hardware...',
    detail: 'Checking RD Service (127.0.0.1:11100), SecuGen, and Windows Hello...'
  });
  const [deviceDriver, setDeviceDriver] = useState<BiometricDriver>(
    activeShop?.biometricDriver || 'RD_SERVICE'
  );
  const [deviceUrl, setDeviceUrl] = useState(activeShop?.biometricDeviceUrl || 'http://127.0.0.1:11100');
  const [isScanning, setIsScanning] = useState(false);
  const [showHwConfig, setShowHwConfig] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err' | 'warn'; text: string } | null>(null);

  const refreshHardware = async (customUrl?: string) => {
    const res = await probeBiometricHardware(customUrl ?? activeShop?.biometricDeviceUrl);
    setHwProbe(res);
  };

  useEffect(() => {
    void refreshHardware(activeShop?.biometricDeviceUrl);
  }, [activeShop?.biometricDeviceUrl]);

  useEffect(() => {
    const syncHandler = () => setStore(loadAdminStore());
    window.addEventListener(STORE_SYNCED_EVENT, syncHandler);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, syncHandler);
  }, []);

  const selectedMember = shopStaff.find(s => s.id === selectedStaffId) || shopStaff[0];
  const todayLogs = useMemo(
    () =>
      (store.attendanceLogs || []).filter(
        l => l.date === today && (isAdmin || l.shopId === currentShopId)
      ),
    [store.attendanceLogs, today, currentShopId, isAdmin]
  );

  const handlePunch = async (action: 'IN' | 'OUT') => {
    setStatusMsg(null);
    if (!selectedMember) {
      setStatusMsg({ type: 'err', text: 'No active staff assigned to this shop yet. Add staff in Admin HQ → Staff & Attendance.' });
      return;
    }

    if (verifyMode === 'Fingerprint') {
      if (!hwProbe.connected) {
        setStatusMsg({
          type: 'warn',
          text: `${hwProbe.deviceLabel}. Connect your shop fingerprint scanner and click Re-Scan Hardware, or switch to RFID Card / Staff PIN.`
        });
        return;
      }
      setIsScanning(true);
      const capture = await captureLiveFingerprint(hwProbe, selectedMember.biometricCredentialId);
      setIsScanning(false);
      if (!capture.ok) {
        setStatusMsg({ type: 'err', text: capture.error || 'Fingerprint verification failed.' });
        return;
      }
      const punch = recordStaffAttendancePunch({
        staffId: selectedMember.id,
        action,
        method: 'Fingerprint',
        date: today,
        time: currentHHMM(),
        note: `Verified via ${capture.driverUsed}${capture.qualityScore ? ` (Q:${capture.qualityScore})` : ''}`
      });
      if (!punch.ok) {
        setStatusMsg({ type: 'err', text: punch.error });
        return;
      }
      setStore(punch.store);
      window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: punch.store }));
      setStatusMsg({ type: 'ok', text: punch.message });
      return;
    }

    if (verifyMode === 'RFID') {
      const code = rfidOrPinInput.trim();
      if (!code) {
        setStatusMsg({ type: 'err', text: 'Tap/enter Staff RFID card number first.' });
        return;
      }
      const matched =
        shopStaff.find(s => (s.rfidCardNo || '').toLowerCase() === code.toLowerCase()) ||
        (selectedMember.rfidCardNo?.toLowerCase() === code.toLowerCase() ? selectedMember : undefined);
      if (!matched) {
        setStatusMsg({ type: 'err', text: `RFID badge "${code}" does not match any active staff in ${activeShop?.code || 'this shop'}.` });
        return;
      }
      const punch = recordStaffAttendancePunch({
        staffId: matched.id,
        action,
        method: 'RFID',
        date: today,
        time: currentHHMM(),
        note: `RFID Badge ${code}`
      });
      if (!punch.ok) {
        setStatusMsg({ type: 'err', text: punch.error });
        return;
      }
      setRfidOrPinInput('');
      setStore(punch.store);
      window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: punch.store }));
      setStatusMsg({ type: 'ok', text: punch.message });
      return;
    }

    // PIN verification (server-verified when pinFallback is masked by API, or local fallback)
    const pin = rfidOrPinInput.trim();
    if (!pin) {
      setStatusMsg({ type: 'err', text: `Enter Staff PIN for ${selectedMember.name}.` });
      return;
    }
    let pinValid = false;
    if (selectedMember.pinFallback) {
      pinValid = pin === selectedMember.pinFallback;
    } else if (selectedMember.pinConfigured && getApiToken() && navigator.onLine) {
      pinValid = await verifyStaffPinFromApi(selectedMember.id, pin);
    } else {
      setStatusMsg({
        type: 'warn',
        text: 'Staff PIN is not available offline. Please verify via Fingerprint, RFID Badge, or connect online.'
      });
      return;
    }
    if (!pinValid) {
      setStatusMsg({ type: 'err', text: `Invalid Staff PIN for ${selectedMember.name}.` });
      return;
    }
    const punch = recordStaffAttendancePunch({
      staffId: selectedMember.id,
      action,
      method: 'PIN',
      date: today,
      time: currentHHMM(),
      note: `Verified via Shop Counter PIN`
    });
    if (!punch.ok) {
      setStatusMsg({ type: 'err', text: punch.error });
      return;
    }
    setRfidOrPinInput('');
    setStore(punch.store);
    window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: punch.store }));
    setStatusMsg({ type: 'ok', text: punch.message });
  };

  const handleEnrollFinger = async () => {
    setStatusMsg(null);
    if (!selectedMember) return;
    if (!hwProbe.connected) {
      setStatusMsg({
        type: 'warn',
        text: 'Cannot enroll: no fingerprint scanner detected on this PC. Check scanner driver/USB connection first.'
      });
      return;
    }
    setIsScanning(true);
    const res = await enrollStaffBiometric(hwProbe, {
      id: selectedMember.id,
      empCode: selectedMember.empCode,
      name: selectedMember.name
    });
    setIsScanning(false);
    if (!res.ok) {
      setStatusMsg({ type: 'err', text: res.error || 'Enrollment failed.' });
      return;
    }
    const saved = saveStaffBiometricEnrollment({
      staffId: selectedMember.id,
      credentialId: res.credentialId,
      templateHash: res.templateHash
    });
    setStore(saved.store);
    window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: saved.store }));
    setStatusMsg({
      type: 'ok',
      text: `Fingerprint enrolled for ${selectedMember.name} (${selectedMember.empCode}) via ${res.driverUsed} and synced to HQ.`
    });
  };

  const handleSaveDeviceConfig = () => {
    const nextStore = saveShopBiometricConfig({
      shopId: currentShopId,
      biometricDriver: deviceDriver as ShopProfile['biometricDriver'],
      biometricDeviceUrl: deviceUrl
    });
    setStore(nextStore);
    setShowHwConfig(false);
    void refreshHardware(deviceUrl);
    setStatusMsg({ type: 'ok', text: 'Shop fingerprint device settings saved & synced to Admin HQ.' });
  };

  return (
    <div className="win-child-window" style={{ width: 'min(860px, 96%)', height: 'min(600px, 94%)', margin: 'auto' }}>
      <div className="win-child-titlebar">
        <span>
          {isEnglish
            ? `Staff Attendance & Biometric Terminal (${activeShop?.code || 'POS'} · ${activeShop?.name || ''})`
            : 'ஊழியர் வருகை & பயோமெட்ரிக்'}
        </span>
        <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose} title="Close (Esc)">✕</button>
      </div>

      <div style={{ padding: '8px 10px', background: '#ECE9D8', flex: 1, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
        {/* Hardware Probe Status Strip */}
        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
          padding: '6px 10px',
          background: hwProbe.connected ? '#DCFCE7' : '#FEF3C7',
          border: `1px solid ${hwProbe.connected ? '#16A34A' : '#D97706'}`
        }}>
          <div style={{ fontSize: 11.5 }}>
            <strong style={{ color: hwProbe.connected ? '#14532D' : '#92400E' }}>
              {hwProbe.connected ? '🟢 HARDWARE READY:' : '🟡 SCANNER STATUS:'} {hwProbe.deviceLabel}
            </strong>
            <div style={{ fontSize: 10.5, color: '#334155' }}>{hwProbe.detail}</div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="win-btn-classic" style={{ height: 'auto', padding: '3px 8px' }} onClick={() => { void refreshHardware(deviceUrl); }}>
              Re-Scan Hardware
            </button>
            <button type="button" className="win-btn-classic" style={{ height: 'auto', padding: '3px 8px' }} onClick={() => setShowHwConfig(p => !p)}>
              Device Setup
            </button>
          </div>
        </div>

        {showHwConfig && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', background: '#FFFFFF', border: '1px solid #808080', padding: '6px 8px' }}>
            <span style={{ fontSize: 11, fontWeight: 'bold', color: '#000080' }}>Scanner Driver:</span>
            <select className="win-input-classic" value={deviceDriver} onChange={e => setDeviceDriver(e.target.value as BiometricDriver)}>
              <option value="RD_SERVICE">Mantra / Startek / Morpho RD Service</option>
              <option value="SECU_GEN">SecuGen WebAPI (8004/8443)</option>
              <option value="WEBAUTHN_WINDOWS">Windows Hello Built-in Sensor</option>
              <option value="ESSL_AGENT">eSSL / ZKTeco HTTP Bridge</option>
            </select>
            <input
              className="win-input-classic"
              style={{ flex: 1, minWidth: 200 }}
              value={deviceUrl}
              onChange={e => setDeviceUrl(e.target.value)}
              placeholder="http://127.0.0.1:11100"
            />
            <button type="button" className="win-btn-classic" style={{ height: 'auto', padding: '3px 10px', fontWeight: 'bold', background: '#DBEAFE' }} onClick={handleSaveDeviceConfig}>
              Save Device
            </button>
          </div>
        )}

        {statusMsg && (
          <div style={{
            padding: '6px 10px',
            fontSize: 11.5,
            fontWeight: 'bold',
            background: statusMsg.type === 'ok' ? '#DCFCE7' : statusMsg.type === 'warn' ? '#FEF3C7' : '#FEE2E2',
            color: statusMsg.type === 'ok' ? '#14532D' : statusMsg.type === 'warn' ? '#92400E' : '#991B1B',
            border: `1px solid ${statusMsg.type === 'ok' ? '#16A34A' : statusMsg.type === 'warn' ? '#D97706' : '#DC2626'}`
          }}>
            {statusMsg.text}
          </div>
        )}

        {/* Staff Selector & Biometric Punch Box */}
        <div style={{ background: '#FFFFFF', border: '1px solid #808080', padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1.5fr 1fr 1fr', gap: 8, alignItems: 'end' }}>
            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>
                Shop Employee ({shopStaff.length})
              </label>
              <select
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={selectedMember?.id || ''}
                onChange={e => setSelectedStaffId(e.target.value)}
              >
                {shopStaff.length === 0 ? (
                  <option value="">No staff assigned to {activeShop?.code || 'this shop'}</option>
                ) : (
                  shopStaff.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.empCode} · {m.name} ({m.role}) · {m.fingerEnrolled ? 'FP Enrolled' : 'No FP'}
                    </option>
                  ))
                )}
              </select>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>Verification Method</label>
              <select
                className="win-input-classic"
                style={{ width: '100%', fontWeight: 'bold' }}
                value={verifyMode}
                onChange={e => { setVerifyMode(e.target.value as 'Fingerprint' | 'RFID' | 'PIN'); setRfidOrPinInput(''); }}
              >
                <option value="Fingerprint">Fingerprint Hardware</option>
                <option value="RFID">RFID Card Reader</option>
                <option value="PIN">Employee PIN</option>
              </select>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#000080' }}>
                {verifyMode === 'RFID' ? 'RFID Badge No' : verifyMode === 'PIN' ? 'Staff PIN (or Device ID)' : 'Live Time'}
              </label>
              {verifyMode === 'Fingerprint' ? (
                <input className="win-input-classic" style={{ width: '100%', fontWeight: 'bold' }} readOnly value={`${today} · ${currentHHMM()}`} />
              ) : (
                <input
                  type={verifyMode === 'PIN' ? 'password' : 'text'}
                  className="win-input-classic"
                  style={{ width: '100%', fontWeight: 'bold', background: '#FFFF80' }}
                  placeholder={verifyMode === 'RFID' ? 'Scan or type RFID...' : 'Enter PIN...'}
                  value={rfidOrPinInput}
                  onChange={e => setRfidOrPinInput(e.target.value)}
                />
              )}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ fontSize: 11, color: '#475569' }}>
              {selectedMember ? (() => {
                const eff = resolveEffectiveStaffAssignment(store, selectedMember.id, today);
                const sh = (store.shifts || []).find(x => x.id === eff.shiftId);
                return `Assigned Shift: ${sh ? `${sh.name} (${sh.startTime}–${sh.endTime})` : eff.shiftId} · Device ID: ${selectedMember.deviceUserId}${selectedMember.fingerEnrolled ? ' · Biometric Ready' : ''}`;
              })() : 'Assign staff to this shop in Admin HQ → Staff & Attendance.'}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                disabled={isScanning || !selectedMember}
                className="win-btn-classic"
                style={{ height: 'auto', minHeight: 28, padding: '4px 12px', fontWeight: 'bold', background: '#DBEAFE', color: '#1E3A8A' }}
                onClick={() => { void handleEnrollFinger(); }}
              >
                {isScanning ? 'Scanning...' : 'Enroll Finger'}
              </button>
              <button
                type="button"
                disabled={isScanning || !selectedMember}
                className="win-btn-classic"
                style={{ height: 'auto', minHeight: 28, padding: '4px 14px', fontWeight: 'bold', background: '#DCFCE7', color: '#14532D', border: '1px solid #16A34A' }}
                onClick={() => { void handlePunch('IN'); }}
              >
                Check In
              </button>
              <button
                type="button"
                disabled={isScanning || !selectedMember}
                className="win-btn-classic"
                style={{ height: 'auto', minHeight: 28, padding: '4px 14px', fontWeight: 'bold', background: '#FEF3C7', color: '#92400E', border: '1px solid #D97706' }}
                onClick={() => { void handlePunch('OUT'); }}
              >
                Check Out
              </button>
            </div>
          </div>
        </div>

        {/* Today's Shop Attendance Log */}
        <div style={{ flex: 1, overflowY: 'auto', background: '#FFFFFF', border: '1px inset #808080' }}>
          <table className="vanigam-grid vanigam-grid-white">
            <thead>
              <tr>
                <th style={{ width: 70 }}>Code</th>
                <th>Employee</th>
                <th style={{ width: 75 }}>Check-In</th>
                <th style={{ width: 75 }}>Check-Out</th>
                <th style={{ width: 95 }}>Method</th>
                <th style={{ width: 85 }}>Status</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {todayLogs.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 14, color: '#64748B' }}>
                    No punches recorded for {activeShop?.code || 'this shop'} today ({today}).
                  </td>
                </tr>
              ) : (
                todayLogs.map(l => (
                  <tr key={l.id}>
                    <td style={{ fontWeight: 'bold' }}>{l.empCode}</td>
                    <td style={{ fontWeight: 'bold' }}>{l.staffName}</td>
                    <td style={{ fontWeight: 'bold', color: '#15803D' }}>{l.checkIn || '—'}</td>
                    <td style={{ fontWeight: 'bold', color: '#1E3A8A' }}>{l.checkOut || '—'}</td>
                    <td>{l.method}</td>
                    <td style={{ fontWeight: 'bold', color: l.status === 'Late' ? '#B45309' : '#15803D' }}>
                      {l.status}{l.lateMinutes > 0 ? ` (${l.lateMinutes}m)` : ''}
                    </td>
                    <td style={{ color: '#475569' }}>{l.note || '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
