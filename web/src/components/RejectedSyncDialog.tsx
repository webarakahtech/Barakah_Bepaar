import React, { useState } from 'react';
import {
  dismissOutcomeUnknownDeltaOp,
  dismissRejectedBill,
  dismissRejectedDeltaOp,
  getOutcomeUnknownDeltaOps,
  getRejectedBills,
  getRejectedDeltaOps,
  reconcileOrRetryDeltaOp,
  retryQueuedDeltaOp,
  retryRejectedBill,
  syncOfflineData,
  type QueuedDeltaOp,
  type RejectedOutboxBill
} from '../lib/offlineSync';

interface RejectedSyncDialogProps {
  open: boolean;
  onClose: () => void;
  isEnglish?: boolean;
  isAdmin?: boolean;
}

export const RejectedSyncDialog: React.FC<RejectedSyncDialogProps> = ({
  open,
  onClose,
  isEnglish = true,
  isAdmin = false
}) => {
  const [tick, setTick] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!open) return null;

  const rejectedBills: RejectedOutboxBill[] = getRejectedBills();
  const rejectedOps: QueuedDeltaOp[] = getRejectedDeltaOps();
  const outcomeUnknownOps: QueuedDeltaOp[] = getOutcomeUnknownDeltaOps();
  void tick;

  const handleReconcileUnknownOp = async (op: QueuedDeltaOp) => {
    setBusyKey(`unk:${op.operationId}`);
    setNotice(null);
    const outcome = await reconcileOrRetryDeltaOp(op.operationId);
    if (outcome.ok) {
      setNotice(
        outcome.recoveredFromReceipt
          ? (isEnglish ? `Confirmed ${op.action} was already saved on server.` : `${op.action} ஏற்கனவே சேமிக்கப்பட்டது உறுதிசெய்யப்பட்டது.`)
          : (isEnglish ? `Successfully retried ${op.action}.` : `${op.action} வெற்றிகரமாக சேமிக்கப்பட்டது.`)
      );
    } else {
      setNotice(outcome.error || (isEnglish ? `Verification failed for ${op.action}.` : `${op.action} சரிபார்ப்பு தோல்வி.`));
    }
    setBusyKey(null);
    setTick(t => t + 1);
  };

  const handleDismissUnknownOp = async (op: QueuedDeltaOp) => {
    setBusyKey(`unk:${op.operationId}`);
    setNotice(null);
    const ok = await dismissOutcomeUnknownDeltaOp(op.operationId, {
      generation: op.generation,
      payloadHash: op.payloadHash,
      reason: 'Dismissed uncertain operation after review'
    });
    setNotice(
      ok
        ? (isEnglish ? `Dismissed ${op.action}.` : `${op.action} தள்ளுபடி செய்யப்பட்டது.`)
        : (isEnglish ? 'Authorization required to dismiss this operation.' : 'அனுமதி தேவை.')
    );
    setBusyKey(null);
    setTick(t => t + 1);
  };

  const handleRetryBill = async (r: RejectedOutboxBill) => {
    const key = `bill:${r.operationId || r.bill.id}:${r.generation || 0}`;
    setBusyKey(key);
    setNotice(null);
    const ok = await retryRejectedBill({
      operationId: r.operationId || r.bill.operationId || '',
      generation: r.generation ?? r.bill.syncGeneration ?? 0,
      payloadHash: r.payloadHash || r.bill.payloadHash || ''
    });
    if (ok) {
      await syncOfflineData();
      setNotice(isEnglish ? `Retried ${r.bill.billNo}.` : `${r.bill.billNo} மீண்டும் முயற்சிக்கப்பட்டது.`);
    } else {
      setNotice(isEnglish ? 'Unable to retry rejected invoice.' : 'மீண்டும் முயற்சிக்க முடியவில்லை.');
    }
    setBusyKey(null);
    setTick(t => t + 1);
  };

  const handleDismissBill = async (r: RejectedOutboxBill) => {
    const key = `bill:${r.operationId || r.bill.id}:${r.generation || 0}`;
    setBusyKey(key);
    setNotice(null);
    const ok = await dismissRejectedBill(
      {
        operationId: r.operationId || r.bill.operationId || '',
        generation: r.generation ?? r.bill.syncGeneration ?? 0,
        payloadHash: r.payloadHash || r.bill.payloadHash || ''
      },
      { reason: 'Dismissed after review' }
    );
    setNotice(
      ok
        ? (isEnglish ? `Dismissed ${r.bill.billNo}.` : `${r.bill.billNo} தள்ளுபடி செய்யப்பட்டது.`)
        : (isEnglish ? 'Authorization required to dismiss this rejection.' : 'தள்ளுபடி செய்ய அனுமதி தேவை.')
    );
    setBusyKey(null);
    setTick(t => t + 1);
  };

  const handleRetryOp = async (op: QueuedDeltaOp) => {
    setBusyKey(`op:${op.operationId}`);
    setNotice(null);
    const ok = await retryQueuedDeltaOp(op.operationId, {
      generation: op.generation,
      payloadHash: op.payloadHash
    });
    if (ok) {
      await syncOfflineData();
      setNotice(isEnglish ? `Retried ${op.action}.` : `${op.action} மீண்டும் முயற்சிக்கப்பட்டது.`);
    }
    setBusyKey(null);
    setTick(t => t + 1);
  };

  const handleDismissOp = async (op: QueuedDeltaOp) => {
    setBusyKey(`op:${op.operationId}`);
    setNotice(null);
    const ok = await dismissRejectedDeltaOp(op.operationId, {
      generation: op.generation,
      payloadHash: op.payloadHash,
      reason: 'Dismissed after review'
    });
    setNotice(
      ok
        ? (isEnglish ? `Dismissed ${op.action}.` : `${op.action} தள்ளுபடி செய்யப்பட்டது.`)
        : (isEnglish ? 'Authorization required to dismiss this operation.' : 'அனுமதி தேவை.')
    );
    setBusyKey(null);
    setTick(t => t + 1);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isEnglish ? 'Rejected Sync Operations' : 'நிராகரிக்கப்பட்ட ஒத்திசைவுகள்'}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 9999,
        padding: 16
      }}
    >
      <div
        style={{
          width: 'min(680px, 100%)',
          maxHeight: '85vh',
          overflowY: 'auto',
          background: '#FFFFFF',
          color: '#0F172A',
          borderRadius: 12,
          padding: 20,
          boxShadow: '0 20px 50px rgba(0,0,0,0.25)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
            {isEnglish ? 'Rejected Sync Operations (Preserved Audit Queue)' : 'நிராகரிக்கப்பட்ட ஒத்திசைவுகள்'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            style={{ border: '1px solid #CBD5E1', background: '#F8FAFC', color: '#0F172A', borderRadius: 6, padding: '4px 10px', cursor: 'pointer', fontWeight: 600 }}
          >
            {isEnglish ? 'Close' : 'மூடு'}
          </button>
        </div>

        {notice && (
          <div style={{ marginBottom: 10, padding: '8px 10px', borderRadius: 8, background: '#EFF6FF', border: '1px solid #BFDBFE', fontSize: 12.5 }}>
            {notice}
          </div>
        )}

        {rejectedBills.length === 0 && rejectedOps.length === 0 && outcomeUnknownOps.length === 0 ? (
          <p style={{ margin: '12px 0', fontSize: 13, color: '#475569' }}>
            {isEnglish ? 'No unresolved rejected or uncertain operations in queue.' : 'நிலுவையில் உள்ள நிராகரிப்புகள் இல்லை.'}
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {outcomeUnknownOps.map(op => (
              <div key={`unk:${op.operationId}:${op.generation || 0}`} style={{ border: '1px solid #FDE68A', background: '#FFFBEB', borderRadius: 8, padding: 10 }}>
                <div style={{ fontWeight: 700, fontSize: 13, color: '#92400E' }}>
                  Outcome Unknown: {op.action} (Gen {op.generation ?? 0})
                </div>
                <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 2 }}>
                  Op: {op.operationId} · HTTP {op.lastHttpStatus ?? 0}
                </div>
                <div style={{ fontSize: 12.5, color: '#92400E', marginTop: 4 }}>
                  {op.lastError || 'Connection interrupted before server confirmation. Verify server receipt before retrying.'}
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => { void handleReconcileUnknownOp(op); }}
                    style={{ padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #B45309', background: '#B45309', color: '#FFFFFF', cursor: 'pointer' }}
                  >
                    {isEnglish ? 'Verify / Retry Exact Operation' : 'சரிபார் / மீண்டும் முயற்சி'}
                  </button>
                  {isAdmin && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => { void handleDismissUnknownOp(op); }}
                      style={{ padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #D97706', background: '#FFFFFF', color: '#92400E', cursor: 'pointer' }}
                    >
                      {isEnglish ? 'Dismiss (Authorized)' : 'தள்ளுபடி'}
                    </button>
                  )}
                </div>
              </div>
            ))}
            {rejectedBills.map(r => {
              const rowKey = `bill:${r.operationId || r.bill.id}:${r.generation || 0}`;
              return (
                <div key={rowKey} style={{ border: '1px solid #FECACA', background: '#FEF2F2', borderRadius: 8, padding: 10 }}>
                  <div style={{ fontWeight: 700, fontSize: 13 }}>
                    Invoice {r.bill.billNo} · ₹{r.bill.netAmount} (Gen {r.generation ?? 0})
                  </div>
                  <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 2 }}>
                    Op: {r.operationId || 'n/a'} · HTTP {r.status} · {r.rejectedAt}
                  </div>
                  <div style={{ fontSize: 12.5, color: '#991B1B', marginTop: 4 }}>{r.error}</div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => { void handleRetryBill(r); }}
                      style={{ padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #1F4E63', background: '#1F4E63', color: '#FFFFFF', cursor: 'pointer' }}
                    >
                      {isEnglish ? 'Retry Exact Operation' : 'மீண்டும் முயற்சி'}
                    </button>
                    {isAdmin && (
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => { void handleDismissBill(r); }}
                        style={{ padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #DC2626', background: '#FFFFFF', color: '#991B1B', cursor: 'pointer' }}
                      >
                        {isEnglish ? 'Dismiss (Authorized)' : 'தள்ளுபடி'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {rejectedOps.map(op => (
              <div key={`${op.operationId}:${op.generation || 0}`} style={{ border: '1px solid #FECACA', background: '#FEF2F2', borderRadius: 8, padding: 10 }}>
                <div style={{ fontWeight: 700, fontSize: 13 }}>
                  {op.action} (Gen {op.generation ?? 0})
                </div>
                <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 2 }}>
                  Op: {op.operationId} · HTTP {op.lastHttpStatus ?? 0}
                </div>
                <div style={{ fontSize: 12.5, color: '#991B1B', marginTop: 4 }}>{op.lastError || 'Server validation rejected'}</div>
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => { void handleRetryOp(op); }}
                    style={{ padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #1F4E63', background: '#1F4E63', color: '#FFFFFF', cursor: 'pointer' }}
                  >
                    {isEnglish ? 'Retry' : 'மீண்டும் முயற்சி'}
                  </button>
                  {isAdmin && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => { void handleDismissOp(op); }}
                      style={{ padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #DC2626', background: '#FFFFFF', color: '#991B1B', cursor: 'pointer' }}
                    >
                      {isEnglish ? 'Dismiss (Authorized)' : 'தள்ளுபடி'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
