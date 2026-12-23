import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AdminBill,
  AdminStoreData,
  CompanyProfile,
  DEFAULT_UPI_ACCOUNTS,
  UpiAccountConfig,
  formatINR,
  getBillOriginalPaymentAttribution,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  localTodayStr,
  saveAdminStore
} from '../lib/shopStore';
import {
  ApiHealthResult,
  checkHealthFromApi,
  getApiToken,
  sendAdminDeltaToApi
} from '../lib/apiClient';
import {
  STORE_SYNCED_EVENT,
  enqueueAdminDeltaOp,
  generateOperationId,
  getLastSyncTime,
  getPendingOutboxCount,
  setPersistedStoreRevision,
  syncOfflineData
} from '../lib/offlineSync';
import { posAlert } from '../lib/posDialog';
import '../styles/classicTheme.css';

interface FileScreenProps {
  onClose: () => void;
  isEnglish: boolean;
}

interface CompanyInfoScreenProps extends FileScreenProps {
  isAdmin: boolean;
  shopId?: string;
}

/* ============================================================================
   1. COMPANY INFORMATION (Vanigam File -> Company Information / image7)
   ============================================================================ */
export const CompanyInfoScreen: React.FC<CompanyInfoScreenProps> = ({
  onClose,
  isEnglish,
  isAdmin,
  shopId
}) => {
  const [storeSnapshot, setStoreSnapshot] = useState<AdminStoreData>(() => loadAdminStore());
  const [name, setName] = useState<string>(() => loadAdminStore().company?.name || 'Barakah Bepaar Retail & Wholesale');
  const [address, setAddress] = useState<string>(() => loadAdminStore().company?.address || '');
  const [gstin, setGstin] = useState<string>(() => loadAdminStore().company?.gstin || '');
  const [phone, setPhone] = useState<string>(() => loadAdminStore().company?.phone || '');
  const [ownerWhatsapp, setOwnerWhatsapp] = useState<string>(() => loadAdminStore().ownerWhatsapp || '');
  const [receiptFooter, setReceiptFooter] = useState<string>(
    () => loadAdminStore().company?.receiptFooter || 'Thank you! Visit Again.'
  );
  const mergeUpiAccounts = (existing?: UpiAccountConfig[]): UpiAccountConfig[] =>
    DEFAULT_UPI_ACCOUNTS.map(def => existing?.find(u => u.id === def.id) || def);

  const [upiAccounts, setUpiAccounts] = useState<UpiAccountConfig[]>(() =>
    mergeUpiAccounts(loadAdminStore().company?.upiAccounts)
  );
  const [isSaving, setIsSaving] = useState(false);

  const hydrateFromStore = useCallback((st: AdminStoreData) => {
    setStoreSnapshot(st);
    setName(st.company?.name || 'Barakah Bepaar Retail & Wholesale');
    setAddress(st.company?.address || '');
    setGstin(st.company?.gstin || '');
    setPhone(st.company?.phone || '');
    setOwnerWhatsapp(st.ownerWhatsapp || '');
    setReceiptFooter(st.company?.receiptFooter || 'Thank you! Visit Again.');
    setUpiAccounts(mergeUpiAccounts(st.company?.upiAccounts));
  }, []);

  useEffect(() => {
    const onSynced = (e: Event) => {
      const detail = (e as CustomEvent<AdminStoreData>).detail;
      if (detail) hydrateFromStore(detail);
    };
    window.addEventListener(STORE_SYNCED_EVENT, onSynced);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, onSynced);
  }, [hydrateFromStore]);

  const activeShop = useMemo(
    () => (shopId ? storeSnapshot.shops.find(s => s.id === shopId) : undefined),
    [shopId, storeSnapshot.shops]
  );

  const handleSave = useCallback(async () => {
    if (!isAdmin) return;
    if (!name.trim()) {
      await posAlert(isEnglish ? 'Company Name is required.' : 'நிறுவன பெயர் அவசியம்.', {
        title: isEnglish ? 'Validation' : 'சரிபார்ப்பு',
        tone: 'warning'
      });
      return;
    }
    setIsSaving(true);
    try {
      const current = loadAdminStore();
      const updatedCompany: CompanyProfile = {
        name: name.trim(),
        address: address.trim(),
        gstin: gstin.trim().toUpperCase(),
        phone: phone.trim(),
        receiptFooter: receiptFooter.trim() || 'Thank you! Visit Again.',
        upiAccounts: upiAccounts.map(acc => ({
          id: acc.id,
          label: acc.label.trim() || acc.id,
          upiId: (acc.upiId || '').trim()
        }))
      };
      const nextStore: AdminStoreData = {
        ...current,
        company: updatedCompany,
        ownerWhatsapp: ownerWhatsapp.trim()
      };
      saveAdminStore(nextStore);
      setStoreSnapshot(nextStore);
      let cloudMsg = '';
      if (getApiToken()) {
        const opId = generateOperationId('cmp');
        const payload = { company: updatedCompany, ownerWhatsapp: ownerWhatsapp.trim() };
        if (navigator.onLine) {
          try {
            const res = await sendAdminDeltaToApi('save_company_profile', payload, opId);
            if (typeof res?.storeRevision === 'number') {
              setPersistedStoreRevision(res.storeRevision);
            }
            cloudMsg = isEnglish ? ' Synced to MySQL.' : ' தரவுத்தளத்தில் சேமிக்கப்பட்டது.';
          } catch {
            const qRes = await enqueueAdminDeltaOp('save_company_profile', payload, { operationId: opId });
            if (!qRes.ok) {
              await posAlert(qRes.error || 'Safe outbox locking unavailable; could not queue offline change.', {
                title: isEnglish ? 'Queue Blocked' : 'வரிசை தடை செய்யப்பட்டது',
                tone: 'error'
              });
              return;
            }
            cloudMsg = isEnglish ? ' Saved locally (sync retry queued).' : ' உள்ளூரில் சேமிக்கப்பட்டது.';
          }
        } else {
          const qRes = await enqueueAdminDeltaOp('save_company_profile', payload, { operationId: opId });
          if (!qRes.ok) {
            await posAlert(qRes.error || 'Safe outbox locking unavailable; could not queue offline change.', {
              title: isEnglish ? 'Queue Blocked' : 'வரிசை தடை செய்யப்பட்டது',
              tone: 'error'
            });
            return;
          }
          cloudMsg = isEnglish ? ' Saved locally (offline queue).' : ' ஆஃப்லைன் வரிசையில் சேமிக்கப்பட்டது.';
        }
      }
      await posAlert(
        (isEnglish ? 'Company details saved.' : 'நிறுவன விவரம் சேமிக்கப்பட்டது.') + cloudMsg,
        { title: isEnglish ? 'Company Information' : 'நிறுவன விவரம்', tone: 'success' }
      );
    } finally {
      setIsSaving(false);
    }
  }, [isAdmin, name, address, gstin, phone, ownerWhatsapp, receiptFooter, upiAccounts, isEnglish]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.ctrlKey && e.key.toLowerCase() === 's' && isAdmin) {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, isAdmin, handleSave]);

  const inputStyle = (readOnly: boolean): React.CSSProperties => ({
    width: '100%',
    fontWeight: 'bold',
    backgroundColor: readOnly ? '#F3F4F6' : '#FFFFFF',
    color: '#000000'
  });

  return (
    <div className="win-child-window" style={{ width: 640, height: 500, display: 'flex', flexDirection: 'column' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'Company Information' : 'நிறுவன விவரம்'}</span>
        <div className="win-titlebar-buttons">
          <button type="button" onClick={onClose}>✕</button>
        </div>
      </div>

      <div className="win-toolbar" style={{ padding: '4px 10px', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ fontSize: 11, fontWeight: 'bold', color: '#000080' }}>
          {isAdmin
            ? (isEnglish ? 'HQ Legal Profile, GSTIN & Receipt Settings' : 'நிறுவன & ரசீது விவரங்கள் (நிர்வாகி)')
            : (isEnglish ? 'Company & Active Counter GST Profile (Read Only)' : 'நிறுவன & கடை விவரம் (பார்வை மட்டும்)')}
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          {isAdmin && (
            <button
              type="button"
              className="action-btn"
              disabled={isSaving}
              onClick={() => void handleSave()}
              title="Save (Ctrl+S)"
              style={{ border: 'none', background: 'transparent' }}
            >
              <span style={{ fontSize: 14, color: '#059669' }}>💾</span>
              <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>
                {isSaving ? (isEnglish ? 'Saving' : 'சேமிப்பு') : (isEnglish ? 'Save' : 'சேமி')}
              </span>
            </button>
          )}
          <button
            type="button"
            className="action-btn"
            onClick={onClose}
            title="Close (Esc)"
            style={{ border: 'none', background: 'transparent' }}
          >
            <span style={{ fontSize: 14, color: '#DC2626' }}>▲</span>
            <span className={isEnglish ? 'action-btn-label-en' : 'action-btn-label-ta'}>
              {isEnglish ? 'Close' : 'மூடு'}
            </span>
          </button>
        </div>
      </div>

      <div style={{ flex: 1, padding: 14, background: '#ECE9D8', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {activeShop && (
          <div
            className="bevel-sunken"
            style={{ padding: '6px 10px', background: '#EFF6FF', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }}
          >
            <span>
              <strong style={{ color: '#1E3A8A' }}>{isEnglish ? 'Active Branch:' : 'தற்போதைய கிளை:'}</strong>{' '}
              {activeShop.code} — {activeShop.name} ({activeShop.location})
            </span>
            <span>
              <strong>GSTIN:</strong> {activeShop.gstin || gstin || '-'} · <strong>Ph:</strong> {activeShop.phone || phone || '-'}
            </span>
          </div>
        )}

        <div className="bevel-raised" style={{ padding: 12, display: 'grid', gridTemplateColumns: '150px 1fr', gap: 8, alignItems: 'center', fontSize: 11.5 }}>
          <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>
            {isEnglish ? 'Company Name *' : 'நிறுவன பெயர் *'}
          </label>
          <input
            type="text"
            className="win-input-classic"
            readOnly={!isAdmin}
            style={inputStyle(!isAdmin)}
            value={name}
            onChange={e => setName(e.target.value)}
          />

          <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>
            {isEnglish ? 'Address' : 'முகவரி'}
          </label>
          <input
            type="text"
            className="win-input-classic"
            readOnly={!isAdmin}
            style={inputStyle(!isAdmin)}
            value={address}
            onChange={e => setAddress(e.target.value)}
          />

          <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>
            {isEnglish ? 'GSTIN Number' : 'GST எண்'}
          </label>
          <input
            type="text"
            className="win-input-classic"
            readOnly={!isAdmin}
            style={inputStyle(!isAdmin)}
            value={gstin}
            onChange={e => setGstin(e.target.value)}
          />

          <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>
            {isEnglish ? 'Contact Phone' : 'தொலைபேசி எண்'}
          </label>
          <input
            type="text"
            className="win-input-classic"
            readOnly={!isAdmin}
            style={inputStyle(!isAdmin)}
            value={phone}
            onChange={e => setPhone(e.target.value)}
          />

          <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>
            {isEnglish ? 'Owner WhatsApp' : 'உரிமையாளர் வாட்ஸ்அப்'}
          </label>
          <input
            type="text"
            className="win-input-classic"
            readOnly={!isAdmin}
            style={inputStyle(!isAdmin)}
            value={ownerWhatsapp}
            onChange={e => setOwnerWhatsapp(e.target.value)}
          />

          <label style={{ fontWeight: 'bold', color: '#000080', textAlign: 'right' }}>
            {isEnglish ? 'Receipt Footer' : 'ரசீது அடிக்குறிப்பு'}
          </label>
          <input
            type="text"
            className="win-input-classic"
            readOnly={!isAdmin}
            style={inputStyle(!isAdmin)}
            value={receiptFooter}
            onChange={e => setReceiptFooter(e.target.value)}
          />
        </div>

        <div className="bevel-raised" style={{ padding: 10 }}>
          <div style={{ fontWeight: 'bold', color: '#000080', marginBottom: 6, fontSize: 11.5 }}>
            {isEnglish ? 'Configured UPI Payment Slots (UPI 1 / 2 / 3)' : 'UPI கட்டண கணக்குகள் (UPI 1 / 2 / 3)'}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {upiAccounts.map((acc, idx) => (
              <div key={acc.id} style={{ display: 'grid', gridTemplateColumns: '64px 1fr 1fr', gap: 6, alignItems: 'center' }}>
                <span style={{ fontWeight: 'bold', color: '#0369A1', fontSize: 11 }}>{acc.id.replace('_', ' ')}</span>
                <input
                  type="text"
                  className="win-input-classic"
                  readOnly={!isAdmin}
                  style={inputStyle(!isAdmin)}
                  value={acc.label}
                  onChange={e => {
                    const next = [...upiAccounts];
                    next[idx] = { ...acc, label: e.target.value };
                    setUpiAccounts(next);
                  }}
                />
                <input
                  type="text"
                  className="win-input-classic"
                  readOnly={!isAdmin}
                  style={inputStyle(!isAdmin)}
                  placeholder="UPI ID (e.g. store@okaxis)"
                  value={acc.upiId || ''}
                  onChange={e => {
                    const next = [...upiAccounts];
                    next[idx] = { ...acc, upiId: e.target.value };
                    setUpiAccounts(next);
                  }}
                />
              </div>
            ))}
          </div>
        </div>

        {!isAdmin && (
          <div style={{ fontSize: 11, color: '#4B5563', padding: '2px 4px' }}>
            {isEnglish
              ? 'Read-only view for POS cashiers. Log in as Administrator to modify GSTIN, receipt footer, or UPI handles.'
              : 'POS காசாளர்களுக்கான பார்வை மட்டும். மாற்றங்கள் செய்ய நிர்வாகியாக உள்நுழையவும்.'}
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
   2. CALCULATOR (Vanigam File -> Calculator / image7)
   ============================================================================ */
type CalcOp = '+' | '-' | '*' | '/' | '%';

function applyCalcOperation(a: number, b: number, op: CalcOp): number | string {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return b === 0 ? 'Cannot divide by zero' : a / b;
    case '%': return a * (b / 100);
  }
}

export const CalculatorScreen: React.FC<FileScreenProps> = ({ onClose, isEnglish }) => {
  const [display, setDisplay] = useState<string>('0');
  const [accumulator, setAccumulator] = useState<number | null>(null);
  const [pendingOp, setPendingOp] = useState<CalcOp | null>(null);
  const [replaceNext, setReplaceNext] = useState<boolean>(false);
  const [memory, setMemory] = useState<number>(0);
  const [history, setHistory] = useState<string[]>([]);

  const inputDigit = useCallback((d: string) => {
    setDisplay(prev => {
      if (prev === 'Cannot divide by zero' || replaceNext) {
        setReplaceNext(false);
        return d === '.' ? '0.' : d;
      }
      if (d === '.' && prev.includes('.')) return prev;
      if (prev === '0' && d !== '.') return d;
      return prev.length >= 16 ? prev : prev + d;
    });
  }, [replaceNext]);

  const clearAll = useCallback(() => {
    setDisplay('0');
    setAccumulator(null);
    setPendingOp(null);
    setReplaceNext(false);
  }, []);

  const clearEntry = useCallback(() => {
    setDisplay('0');
    setReplaceNext(false);
  }, []);

  const backspace = useCallback(() => {
    setDisplay(prev => {
      if (prev === 'Cannot divide by zero' || prev === 'Invalid input' || replaceNext) return '0';
      return prev.length <= 1 ? '0' : prev.slice(0, -1);
    });
  }, [replaceNext]);

  const handleOperator = useCallback((op: CalcOp) => {
    if (display === 'Cannot divide by zero' || display === 'Invalid input') {
      clearAll();
      return;
    }
    const currentVal = parseFloat(display) || 0;
    if (accumulator !== null && pendingOp && !replaceNext) {
      const result = applyCalcOperation(accumulator, currentVal, pendingOp);
      if (typeof result === 'string') {
        setDisplay(result);
        setAccumulator(null);
        setPendingOp(null);
        setReplaceNext(true);
        return;
      }
      const formatted = Number(result.toPrecision(12)).toString();
      setDisplay(formatted);
      setAccumulator(result);
    } else {
      setAccumulator(currentVal);
    }
    setPendingOp(op);
    setReplaceNext(true);
  }, [display, accumulator, pendingOp, replaceNext, clearAll]);

  const handleEquals = useCallback(() => {
    if (accumulator === null || !pendingOp) return;
    const currentVal = parseFloat(display) || 0;
    const result = applyCalcOperation(accumulator, currentVal, pendingOp);
    if (typeof result === 'string') {
      setDisplay(result);
      setAccumulator(null);
      setPendingOp(null);
      setReplaceNext(true);
      return;
    }
    const formatted = Number(result.toPrecision(12)).toString();
    setHistory(prev => [`${accumulator} ${pendingOp} ${currentVal} = ${formatted}`, ...prev].slice(0, 6));
    setDisplay(formatted);
    setAccumulator(null);
    setPendingOp(null);
    setReplaceNext(true);
  }, [accumulator, pendingOp, display]);

  const handleUnary = useCallback((fn: 'neg' | 'sqrt' | 'inv') => {
    const val = parseFloat(display);
    if (Number.isNaN(val)) return;
    if (fn === 'neg') {
      setDisplay(String(-val));
    } else if (fn === 'sqrt') {
      if (val < 0) {
        setDisplay('Invalid input');
        setReplaceNext(true);
      } else {
        setDisplay(Number(Math.sqrt(val).toPrecision(12)).toString());
        setReplaceNext(true);
      }
    } else if (fn === 'inv') {
      if (val === 0) {
        setDisplay('Cannot divide by zero');
      } else {
        setDisplay(Number((1 / val).toPrecision(12)).toString());
      }
      setReplaceNext(true);
    }
  }, [display]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (/^[0-9.]$/.test(e.key)) {
        e.preventDefault();
        inputDigit(e.key);
      } else if (e.key === '+' || e.key === '-' || e.key === '*' || e.key === '/' || e.key === '%') {
        e.preventDefault();
        handleOperator(e.key as CalcOp);
      } else if (e.key === 'Enter' || e.key === '=') {
        e.preventDefault();
        handleEquals();
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        backspace();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        navigator.clipboard?.writeText(display).catch(() => {});
      } else if (e.key === 'Delete' || (!e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'c')) {
        e.preventDefault();
        clearAll();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, inputDigit, handleOperator, handleEquals, backspace, clearAll, display]);

  const calcBtnStyle = (color = '#000080'): React.CSSProperties => ({
    height: 30,
    fontWeight: 'bold',
    fontSize: 12,
    color,
    cursor: 'pointer'
  });

  return (
    <div className="win-child-window" style={{ width: 320, display: 'flex', flexDirection: 'column' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'Calculator' : 'கணிப்பான்'}</span>
        <div className="win-titlebar-buttons">
          <button type="button" onClick={onClose}>✕</button>
        </div>
      </div>

      <div style={{ padding: 10, background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {/* Expression + Main LCD Display */}
        <div className="bevel-sunken" style={{ padding: '6px 8px', background: '#FFFFFF', textAlign: 'right' }}>
          <div style={{ fontSize: 10, color: '#6B7280', minHeight: 14, fontFamily: 'monospace' }}>
            {accumulator !== null && pendingOp ? `${accumulator} ${pendingOp}` : (memory !== 0 ? `M = ${memory}` : '')}
          </div>
          <div
            data-testid="calc-display"
            style={{ fontSize: 20, fontWeight: 'bold', fontFamily: 'Consolas, monospace', color: '#000000', overflow: 'hidden', textOverflow: 'ellipsis' }}
          >
            {display}
          </div>
        </div>

        {/* Memory & Clear Row */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 4 }}>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#991B1B')} onClick={() => setMemory(0)}>MC</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#991B1B')} onClick={() => { setDisplay(String(memory)); setReplaceNext(true); }}>MR</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#991B1B')} onClick={() => setMemory(m => m + (parseFloat(display) || 0))}>M+</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#B91C1C')} onClick={clearEntry}>CE</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#B91C1C')} onClick={clearAll}>C</button>
        </div>

        {/* Keypad Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 4 }}>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('7')}>7</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('8')}>8</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('9')}>9</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#B91C1C')} onClick={() => handleOperator('/')}>/</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => handleUnary('sqrt')}>√</button>

          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('4')}>4</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('5')}>5</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('6')}>6</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#B91C1C')} onClick={() => handleOperator('*')}>*</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => handleOperator('%')}>%</button>

          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('1')}>1</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('2')}>2</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('3')}>3</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#B91C1C')} onClick={() => handleOperator('-')}>-</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => handleUnary('inv')}>1/x</button>

          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('0')}>0</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => handleUnary('neg')}>±</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#000080')} onClick={() => inputDigit('.')}>.</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#B91C1C')} onClick={() => handleOperator('+')}>+</button>
          <button type="button" className="bevel-raised" style={calcBtnStyle('#059669')} onClick={handleEquals}>=</button>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <button type="button" className="bevel-raised" style={{ padding: '3px 10px', fontSize: 11, fontWeight: 'bold', cursor: 'pointer' }} onClick={backspace}>
            ⌫ {isEnglish ? 'Backspace' : 'அழி'}
          </button>
          <button type="button" className="bevel-raised" style={{ padding: '3px 10px', fontSize: 11, fontWeight: 'bold', cursor: 'pointer', color: '#DC2626' }} onClick={onClose}>
            {isEnglish ? 'Close (Esc)' : 'மூடு (Esc)'}
          </button>
        </div>

        {history.length > 0 && (
          <div className="bevel-sunken" style={{ padding: 6, background: '#FFFBEB', maxHeight: 74, overflowY: 'auto', fontSize: 10.5, fontFamily: 'monospace' }}>
            {history.map((item, idx) => (
              <div
                key={idx}
                onClick={() => {
                  const ans = item.split('=')[1]?.trim();
                  if (ans) {
                    setDisplay(ans);
                    setReplaceNext(true);
                  }
                }}
                style={{ cursor: 'pointer', padding: '1px 2px', borderBottom: idx < history.length - 1 ? '1px dashed #FDE68A' : 'none' }}
                title="Click to reuse result"
              >
                {item}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
   3. CALENDAR (Vanigam File -> Calendar / image7)
   ============================================================================ */
interface CalendarScreenProps extends FileScreenProps {
  shopId?: string;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

export const CalendarScreen: React.FC<CalendarScreenProps> = ({ onClose, isEnglish, shopId }) => {
  const todayStr = localTodayStr();
  const [viewYear, setViewYear] = useState<number>(() => parseInt(todayStr.slice(0, 4), 10));
  const [viewMonth, setViewMonth] = useState<number>(() => parseInt(todayStr.slice(5, 7), 10) - 1);
  const [selectedDate, setSelectedDate] = useState<string>(todayStr);
  const [store, setStore] = useState<AdminStoreData>(() => loadAdminStore());

  useEffect(() => {
    const onSynced = (e: Event) => {
      const detail = (e as CustomEvent<AdminStoreData>).detail;
      if (detail) setStore(detail);
    };
    window.addEventListener(STORE_SYNCED_EVENT, onSynced);
    return () => window.removeEventListener(STORE_SYNCED_EVENT, onSynced);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const billsByDate = useMemo(() => {
    const map = new Map<string, AdminBill[]>();
    for (const b of store.bills || []) {
      if (shopId && b.shopId !== shopId) continue;
      const list = map.get(b.date) || [];
      list.push(b);
      map.set(b.date, list);
    }
    return map;
  }, [store.bills, shopId]);

  const logsByDate = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of store.denominationLogs || []) {
      if (shopId && l.shopId !== shopId) continue;
      map.set(l.date, (map.get(l.date) || 0) + 1);
    }
    return map;
  }, [store.denominationLogs, shopId]);

  const firstDayOfWeek = new Date(viewYear, viewMonth, 1).getDay();
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

  const shiftMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  const selectedBills = billsByDate.get(selectedDate) || [];
  const activeDayBills = selectedBills.filter(b => b.status !== 'Cancelled');
  const cancelledCount = selectedBills.length - activeDayBills.length;
  const daySummary = activeDayBills.reduce(
    (acc, b) => {
      const split = getBillOriginalPaymentAttribution(b);
      acc.net += b.netAmount || 0;
      acc.cash += split.cash;
      acc.upi += split.upi + split.unattributedPaid;
      acc.card += split.card;
      acc.credit += split.creditOriginated;
      return acc;
    },
    { net: 0, cash: 0, upi: 0, card: 0, credit: 0 }
  );
  const zReportCount = logsByDate.get(selectedDate) || 0;

  return (
    <div className="win-child-window" style={{ width: 690, height: 470, display: 'flex', flexDirection: 'column' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'POS Business Calendar' : 'விற்பனை நாட்காட்டி'}</span>
        <div className="win-titlebar-buttons">
          <button type="button" onClick={onClose}>✕</button>
        </div>
      </div>

      <div style={{ flex: 1, padding: 12, background: '#ECE9D8', display: 'grid', gridTemplateColumns: '1fr 270px', gap: 10, overflow: 'hidden' }}>
        {/* Left Month Grid */}
        <div className="bevel-raised" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <button type="button" className="bevel-raised" style={{ padding: '2px 8px', fontWeight: 'bold', cursor: 'pointer' }} onClick={() => shiftMonth(-1)}>
              ◀ {isEnglish ? 'Prev' : 'முந்தைய'}
            </button>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <select
                className="win-input-classic"
                value={viewMonth}
                onChange={e => setViewMonth(Number(e.target.value))}
                style={{ fontWeight: 'bold' }}
              >
                {MONTH_NAMES.map((m, i) => (
                  <option key={m} value={i}>{m}</option>
                ))}
              </select>
              <input
                type="number"
                className="win-input-classic"
                style={{ width: 64, fontWeight: 'bold' }}
                value={viewYear}
                onChange={e => setViewYear(Math.max(2000, Math.min(2099, Number(e.target.value) || viewYear)))}
              />
              <button
                type="button"
                className="bevel-raised"
                style={{ padding: '2px 8px', fontWeight: 'bold', cursor: 'pointer', color: '#000080' }}
                onClick={() => {
                  setViewYear(parseInt(todayStr.slice(0, 4), 10));
                  setViewMonth(parseInt(todayStr.slice(5, 7), 10) - 1);
                  setSelectedDate(todayStr);
                }}
              >
                {isEnglish ? 'Today' : 'இன்று'}
              </button>
            </div>
            <button type="button" className="bevel-raised" style={{ padding: '2px 8px', fontWeight: 'bold', cursor: 'pointer' }} onClick={() => shiftMonth(1)}>
              {isEnglish ? 'Next' : 'அடுத்து'} ▶
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 4, textAlign: 'center', fontWeight: 'bold', color: '#000080', fontSize: 11 }}>
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => (
              <div key={d} style={{ padding: '2px 0' }}>{d}</div>
            ))}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 4, flex: 1 }}>
            {Array.from({ length: firstDayOfWeek }).map((_, idx) => (
              <div key={`empty-${idx}`} />
            ))}
            {Array.from({ length: daysInMonth }).map((_, idx) => {
              const dayNum = idx + 1;
              const iso = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
              const dayBills = (billsByDate.get(iso) || []).filter(b => b.status !== 'Cancelled');
              const hasZ = (logsByDate.get(iso) || 0) > 0;
              const isSelected = iso === selectedDate;
              const isToday = iso === todayStr;
              return (
                <button
                  key={iso}
                  type="button"
                  onClick={() => setSelectedDate(iso)}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    padding: 4,
                    cursor: 'pointer',
                    backgroundColor: isSelected ? '#316AC5' : isToday ? '#FEF3C7' : '#FFFFFF',
                    color: isSelected ? '#FFFFFF' : '#000000',
                    border: isToday ? '2px solid #D97706' : '1px solid #9CA3AF',
                    fontWeight: 'bold',
                    fontSize: 11,
                    minHeight: 44
                  }}
                >
                  <div style={{ width: '100%', display: 'flex', justifyContent: 'space-between' }}>
                    <span>{dayNum}</span>
                    {hasZ && <span title="Z-Report Logged" style={{ fontSize: 9, color: isSelected ? '#A7F3D0' : '#059669' }}>Z</span>}
                  </div>
                  {dayBills.length > 0 && (
                    <span
                      style={{
                        fontSize: 9.5,
                        padding: '0 4px',
                        borderRadius: 2,
                        backgroundColor: isSelected ? '#1E3A8A' : '#DCFCE7',
                        color: isSelected ? '#FFFFFF' : '#166534'
                      }}
                    >
                      {dayBills.length} {dayBills.length === 1 ? 'bill' : 'bills'}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right Selected Day Summary */}
        <div className="bevel-raised" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #9CA3AF', paddingBottom: 6 }}>
            <strong style={{ color: '#000080', fontSize: 12 }}>
              {selectedDate} {selectedDate === todayStr ? (isEnglish ? '(Today)' : '(இன்று)') : ''}
            </strong>
            <button type="button" className="bevel-raised" style={{ padding: '2px 8px', fontSize: 10.5, fontWeight: 'bold', color: '#DC2626', cursor: 'pointer' }} onClick={onClose}>
              {isEnglish ? 'Close' : 'மூடு'}
            </button>
          </div>

          <div className="bevel-sunken" style={{ padding: 8, background: '#FFFFFF', fontSize: 11, display: 'grid', gridTemplateColumns: '1fr auto', gap: 4 }}>
            <span>{isEnglish ? 'Active Bills' : 'மொத்த பில்கள்'}</span>
            <strong>{activeDayBills.length} {cancelledCount > 0 ? `(${cancelledCount} canc.)` : ''}</strong>
            <span>{isEnglish ? 'Total Net Sales' : 'மொத்த விற்பனை'}</span>
            <strong style={{ color: '#059669' }}>{formatINR(daySummary.net)}</strong>
            <span>{isEnglish ? 'Cash Collected' : 'ரொக்கம்'}</span>
            <span>{formatINR(daySummary.cash)}</span>
            <span>{isEnglish ? 'UPI / Digital' : 'UPI'}</span>
            <span>{formatINR(daySummary.upi)}</span>
            <span>{isEnglish ? 'Card' : 'கார்டு'}</span>
            <span>{formatINR(daySummary.card)}</span>
            <span>{isEnglish ? 'Credit / Udhar' : 'கடன்'}</span>
            <span style={{ color: daySummary.credit > 0 ? '#B91C1C' : undefined }}>{formatINR(daySummary.credit)}</span>
            <span>{isEnglish ? 'Z-Report Closings' : 'நாள் இறுதி கணக்கு'}</span>
            <strong>{zReportCount}</strong>
          </div>

          <div style={{ fontWeight: 'bold', color: '#000080', fontSize: 11 }}>
            {isEnglish ? 'Bills on Selected Date' : 'தேர்ந்தெடுத்த தேதியின் பில்கள்'}
          </div>
          <div className="bevel-sunken" style={{ flex: 1, overflowY: 'auto', background: '#FFFFFF' }}>
            {selectedBills.length === 0 ? (
              <div style={{ padding: 14, textAlign: 'center', color: '#6B7280', fontSize: 11 }}>
                {isEnglish ? 'No bills recorded on this date.' : 'இந்தத் தேதியில் பில்கள் இல்லை.'}
              </div>
            ) : (
              <table className="vanigam-grid" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
                <thead>
                  <tr style={{ background: '#D4D0C8', position: 'sticky', top: 0 }}>
                    <th style={{ padding: 4, textAlign: 'left' }}>Bill</th>
                    <th style={{ padding: 4, textAlign: 'left' }}>Mode</th>
                    <th style={{ padding: 4, textAlign: 'right' }}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedBills.map(b => (
                    <tr key={b.id} style={{ borderBottom: '1px solid #E5E7EB', opacity: b.status === 'Cancelled' ? 0.55 : 1 }}>
                      <td style={{ padding: 4 }}>
                        <strong>{b.billNo}</strong>
                        <div style={{ fontSize: 9.5, color: '#6B7280' }}>{b.customerName}</div>
                      </td>
                      <td style={{ padding: 4 }}>{b.paymentMode}</td>
                      <td style={{ padding: 4, textAlign: 'right', fontWeight: 'bold' }}>{formatINR(b.netAmount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   4. REPAIR DATABASE (Vanigam File -> Repair Database / image7)
   ============================================================================ */
export const RepairDatabaseScreen: React.FC<FileScreenProps> = ({ onClose, isEnglish }) => {
  const [health, setHealth] = useState<ApiHealthResult | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [checkingHealth, setCheckingHealth] = useState<boolean>(false);
  const [pendingOutbox, setPendingOutbox] = useState<number>(() => getPendingOutboxCount());
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(() => getLastSyncTime());
  const [isFlushing, setIsFlushing] = useState<boolean>(false);
  const [isRepairing, setIsRepairing] = useState<boolean>(false);
  const [logs, setLogs] = useState<string[]>([]);

  const storeStats = useMemo(() => {
    const st = loadAdminStore();
    let subMasterCount = 0;
    const seenCodes = new Set<string>();
    let dupCodes = 0;
    for (const p of st.products || []) {
      const code = p.code.trim().toUpperCase();
      if (seenCodes.has(code)) dupCodes++;
      seenCodes.add(code);
      for (const v of p.variants || []) {
        subMasterCount++;
        const vc = (v.code || '').trim().toUpperCase();
        if (vc) {
          if (seenCodes.has(vc)) dupCodes++;
          seenCodes.add(vc);
        }
      }
    }
    return {
      products: (st.products || []).length,
      subMasters: subMasterCount,
      shops: (st.shops || []).length,
      bills: (st.bills || []).length,
      customers: (st.customers || []).length,
      duplicateCodes: dupCodes,
      schemaVersion: st.schemaVersion || 1
    };
  }, [logs]);

  const appendLog = useCallback((msg: string) => {
    const stamp = new Date().toLocaleTimeString();
    setLogs(prev => [`[${stamp}] ${msg}`, ...prev].slice(0, 30));
  }, []);

  const runHealthCheck = useCallback(async () => {
    setCheckingHealth(true);
    setHealthError(null);
    try {
      const res = await checkHealthFromApi();
      setHealth(res);
      appendLog(
        `API OK (${res.service}, PHP ${res.phpVersion ?? 'API Online'}) — MySQL Users: ${res.counts?.users ?? 0}, Shops: ${res.counts?.shops ?? 0}, Products: ${res.counts?.products ?? 0}`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to reach /api/health.php';
      setHealth(null);
      setHealthError(message);
      appendLog(`API check failed: ${message}`);
    } finally {
      setCheckingHealth(false);
    }
  }, [appendLog]);

  useEffect(() => {
    void runHealthCheck();
  }, [runHealthCheck]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleFlushOutbox = async () => {
    setIsFlushing(true);
    try {
      const res = await syncOfflineData();
      setPendingOutbox(res.remaining);
      setLastSyncAt(getLastSyncTime());
      appendLog(`Outbox sync complete — Synced: ${res.synced}, Remaining: ${res.remaining}`);
    } finally {
      setIsFlushing(false);
    }
  };

  const handleRepairStore = () => {
    setIsRepairing(true);
    try {
      const raw = loadAdminStore();
      const beforeDup = storeStats.duplicateCodes;
      const repaired = hydrateAdminStoreDefaults(raw);
      saveAdminStore(repaired);
      window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT, { detail: repaired }));
      appendLog(
        `Local store re-indexed (Schema v${repaired.schemaVersion || 2}): ${repaired.products.length} products, ${repaired.shops.length} shops validated (duplicates before repair: ${beforeDup}).`
      );
    } finally {
      setIsRepairing(false);
    }
  };

  return (
    <div className="win-child-window" style={{ width: 650, height: 490, display: 'flex', flexDirection: 'column' }}>
      <div className="win-child-titlebar">
        <span>{isEnglish ? 'Repair Database & Sync Diagnostics' : 'தரவுத்தளம் சரிசெய் & ஒத்திசைவு'}</span>
        <div className="win-titlebar-buttons">
          <button type="button" onClick={onClose}>✕</button>
        </div>
      </div>

      <div style={{ flex: 1, padding: 12, background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 10, overflow: 'hidden' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          {/* Hostinger API & MySQL Health */}
          <div className="bevel-raised" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11 }}>
            <div style={{ fontWeight: 'bold', color: '#000080', borderBottom: '1px solid #9CA3AF', paddingBottom: 4 }}>
              {isEnglish ? 'Hostinger MySQL & PHP API' : 'Hostinger MySQL & PHP API நிலை'}
            </div>
            {checkingHealth ? (
              <div>{isEnglish ? 'Checking /api/health.php...' : 'சரிபார்க்கப்படுகிறது...'}</div>
            ) : health ? (
              <>
                <div style={{ color: '#059669', fontWeight: 'bold' }}>● Connected ({health.phpVersion || 'API Online'})</div>
                <div>MySQL Products: <strong>{health.counts?.products ?? 0}</strong></div>
                <div>MySQL Shops: <strong>{health.counts?.shops ?? 0}</strong> · Users: <strong>{health.counts?.users ?? 0}</strong></div>
              </>
            ) : (
              <div style={{ color: '#B91C1C', fontWeight: 'bold' }}>
                ● Disconnected: {healthError || 'Offline'}
              </div>
            )}
            <div style={{ marginTop: 4 }}>
              Pending Outbox Queue: <strong style={{ color: pendingOutbox > 0 ? '#D97706' : '#059669' }}>{pendingOutbox}</strong>
              <div style={{ fontSize: 10, color: '#4B5563' }}>
                Last Sync: {lastSyncAt ? new Date(lastSyncAt).toLocaleString() : (isEnglish ? 'Never in this session' : 'இன்னும் இல்லை')}
              </div>
            </div>
          </div>

          {/* Local Indexed Cache Integrity */}
          <div className="bevel-raised" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11 }}>
            <div style={{ fontWeight: 'bold', color: '#000080', borderBottom: '1px solid #9CA3AF', paddingBottom: 4 }}>
              {isEnglish ? 'Local Store Cache Integrity' : 'உள்ளூர் தரவு நிலை'}
            </div>
            <div>Schema Version: <strong>v{storeStats.schemaVersion}</strong></div>
            <div>Products / Sub-Masters: <strong>{storeStats.products}</strong> / <strong>{storeStats.subMasters}</strong></div>
            <div>Bills / Customers / Shops: <strong>{storeStats.bills}</strong> / <strong>{storeStats.customers}</strong> / <strong>{storeStats.shops}</strong></div>
            <div>
              Code Collisions Detected:{' '}
              <strong style={{ color: storeStats.duplicateCodes > 0 ? '#B91C1C' : '#059669' }}>
                {storeStats.duplicateCodes}
              </strong>
            </div>
          </div>
        </div>

        {/* Action Buttons */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="bevel-raised"
            disabled={checkingHealth}
            onClick={() => void runHealthCheck()}
            style={{ padding: '6px 12px', fontWeight: 'bold', color: '#000080', cursor: 'pointer' }}
          >
            🔍 {isEnglish ? 'Re-Check API Health' : 'API சரிபார்'}
          </button>
          <button
            type="button"
            className="bevel-raised"
            disabled={isFlushing}
            onClick={() => void handleFlushOutbox()}
            style={{ padding: '6px 12px', fontWeight: 'bold', color: '#059669', cursor: 'pointer' }}
          >
            🔄 {isFlushing ? (isEnglish ? 'Syncing...' : 'ஒத்திசைக்கிறது...') : (isEnglish ? 'Flush Outbox & Pull MySQL Catalog' : 'தரவை ஒத்திசை')}
          </button>
          <button
            type="button"
            className="bevel-raised"
            disabled={isRepairing}
            onClick={handleRepairStore}
            style={{ padding: '6px 12px', fontWeight: 'bold', color: '#7C3AED', cursor: 'pointer' }}
          >
            🛠 {isEnglish ? 'Repair & Re-Index Local Store' : 'தரவுத்தளத்தை சரிசெய்'}
          </button>
          <button
            type="button"
            className="bevel-raised"
            onClick={onClose}
            style={{ marginLeft: 'auto', padding: '6px 14px', fontWeight: 'bold', color: '#DC2626', cursor: 'pointer' }}
          >
            {isEnglish ? 'Close (Esc)' : 'மூடு (Esc)'}
          </button>
        </div>

        {/* Diagnostic Output Log */}
        <div style={{ fontWeight: 'bold', color: '#000080', fontSize: 11 }}>
          {isEnglish ? 'Diagnostic & Repair Log' : 'பரிசோதனை & பழுது நீக்க பதிவு'}
        </div>
        <div
          className="bevel-sunken"
          style={{ flex: 1, background: '#111827', color: '#D1FAE5', fontFamily: 'Consolas, monospace', fontSize: 11, padding: 8, overflowY: 'auto' }}
        >
          {logs.length === 0 ? (
            <div style={{ color: '#9CA3AF' }}>Initializing diagnostics...</div>
          ) : (
            logs.map((line, i) => <div key={i} style={{ marginBottom: 3 }}>{line}</div>)
          )}
        </div>
      </div>
    </div>
  );
};
