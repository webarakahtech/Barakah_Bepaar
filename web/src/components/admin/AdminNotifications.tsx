import React from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Info,
  X,
  Printer,
  MessageCircle
} from 'lucide-react';

export interface ToastAction {
  label: string;
  icon?: 'print' | 'whatsapp';
  onClick: () => void;
}

export interface AdminToastItem {
  id: string;
  type: 'success' | 'error' | 'warning' | 'info';
  title: string;
  message: string;
  meta?: string;
  action?: ToastAction;
  secondaryAction?: ToastAction;
}

export interface AdminConfirmRequest {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
}

export interface DispatchSlipData {
  refNo: string;
  date: string;
  fromLocation: string;
  toLocation: string;
  productName: string;
  qty: number;
  unit: string;
  beforeFrom?: number;
  afterFrom?: number;
  beforeTo?: number;
  afterTo?: number;
  note?: string;
}

export type AdminNotifyFn = (toast: Omit<AdminToastItem, 'id'>) => void;
export type AdminConfirmFn = (req: AdminConfirmRequest) => void;

export type AdminOperationStatus =
  | 'committed'
  | 'queued'
  | 'auth_required'
  | 'storage_failed'
  | 'rejected'
  | 'outcome_unknown';

/** Explicit typed outcome of an admin persistence operation. */
export interface AdminDeltaResult {
  ok: boolean;
  status?: AdminOperationStatus;
  queued?: boolean;
  operationId?: string;
  storeRevision?: number;
  error?: string;
}

export const AdminToastViewport: React.FC<{
  toasts: AdminToastItem[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;

  const palette = {
    success: { accent: 'var(--bb-status-green)', badgeCls: 'bb-toast-badge--success', toastCls: 'bb-toast--success', Icon: CheckCircle2 },
    error: { accent: 'var(--bb-status-red)', badgeCls: 'bb-toast-badge--error', toastCls: 'bb-toast--error', Icon: XCircle },
    warning: { accent: 'var(--bb-status-amber)', badgeCls: 'bb-toast-badge--warning', toastCls: 'bb-toast--warning', Icon: AlertTriangle },
    info: { accent: 'var(--bb-accent-link)', badgeCls: 'bb-toast-badge--info', toastCls: 'bb-toast--info', Icon: Info }
  };

  return (
    <div
      className="bb-no-print bb-toast-viewport"
      style={{
        position: 'fixed',
        top: 18,
        right: 20,
        zIndex: 120,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        width: 'min(390px, 92vw)',
        pointerEvents: 'none'
      }}
    >
      {toasts.map(t => {
        const cfg = palette[t.type];
        const Icon = cfg.Icon;
        return (
          <div
            key={t.id}
            className={`bb-toast ${cfg.toastCls}`}
            style={{
              pointerEvents: 'auto',
              borderLeft: `5px solid ${cfg.accent}`,
              borderRadius: 12,
              padding: '12px 14px',
              boxShadow: '0 12px 32px rgba(15, 23, 42, 0.16)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              animation: 'bbSlideIn 0.36s cubic-bezier(0.22, 1, 0.36, 1)'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <div
                className={cfg.badgeCls}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  marginTop: 1
                }}
              >
                <Icon size={17} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--bb-text-primary)' }}>{t.title}</div>
                <div style={{ fontSize: 12.5, color: 'var(--bb-text-secondary)', marginTop: 2, lineHeight: 1.4 }}>{t.message}</div>
                {t.meta && (
                  <div
                    style={{
                      marginTop: 6,
                      padding: '4px 8px',
                      borderRadius: 6,
                      background: 'var(--bb-surface-soft)',
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: 'var(--bb-accent-link)'
                    }}
                  >
                    {t.meta}
                  </div>
                )}
              </div>
              <button
                onClick={() => onDismiss(t.id)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--bb-text-muted)',
                  cursor: 'pointer',
                  padding: 2
                }}
                aria-label="Close notification"
              >
                <X size={15} />
              </button>
            </div>

            {(t.action || t.secondaryAction) && (
              <div style={{ display: 'flex', gap: 8, paddingLeft: 40, flexWrap: 'wrap' }}>
                {t.action && (
                  <button
                    className="bb-btn-primary"
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={() => {
                      t.action?.onClick();
                      onDismiss(t.id);
                    }}
                  >
                    {t.action.icon === 'print' && <Printer size={12} />}
                    {t.action.icon === 'whatsapp' && <MessageCircle size={12} />}
                    {t.action.label}
                  </button>
                )}
                {t.secondaryAction && (
                  <button
                    className="bb-btn-outline"
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={() => {
                      t.secondaryAction?.onClick();
                      onDismiss(t.id);
                    }}
                  >
                    {t.secondaryAction.icon === 'whatsapp' && <MessageCircle size={12} color="var(--bb-status-green)" />}
                    {t.secondaryAction.icon === 'print' && <Printer size={12} />}
                    {t.secondaryAction.label}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

function getModalFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter(el => !el.hasAttribute('aria-hidden') && el.getClientRects().length > 0);
}

function useModalFocusTrap(isOpen: boolean, modalRef: React.RefObject<HTMLDivElement | null>, onClose: () => void) {
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  React.useEffect(() => {
    if (!isOpen) return;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusInside = () => {
      const focusables = getModalFocusableElements(modalRef.current);
      if (focusables[0]) {
        focusables[0].focus({ preventScroll: true });
      } else {
        modalRef.current?.focus({ preventScroll: true });
      }
    };
    const raf = window.requestAnimationFrame(focusInside);

    const onKeyDown = (e: KeyboardEvent) => {
      const selfModal = modalRef.current;
      if (!selfModal) return;
      // If another confirm modal sits above dispatch modal, only let the topmost modal react
      const topModals = Array.from(document.querySelectorAll<HTMLElement>('[data-bb-top-modal]'));
      const topmost = topModals[topModals.length - 1];
      if (topmost && !topmost.contains(selfModal)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const focusables = getModalFocusableElements(selfModal);
        if (focusables.length === 0) {
          e.preventDefault();
          selfModal.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (!active || !selfModal.contains(active)) {
          e.preventDefault();
          e.stopPropagation();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && active === first) {
          e.preventDefault();
          e.stopPropagation();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          e.stopPropagation();
          first.focus();
        }
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const selfModal = modalRef.current;
      if (!selfModal) return;
      const topModals = Array.from(document.querySelectorAll<HTMLElement>('[data-bb-top-modal]'));
      const topmost = topModals[topModals.length - 1];
      if (topmost && !topmost.contains(selfModal)) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target || selfModal.contains(target)) return;
      e.stopPropagation();
      const focusables = getModalFocusableElements(selfModal);
      if (focusables[0]) focusables[0].focus();
    };

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      window.requestAnimationFrame(() => {
        if (
          prevFocus &&
          prevFocus !== document.body &&
          prevFocus !== document.documentElement &&
          prevFocus.isConnected &&
          !prevFocus.hasAttribute('disabled') &&
          !prevFocus.closest('[inert]')
        ) {
          prevFocus.focus({ preventScroll: true });
          return;
        }
        const invFocus = document.querySelector<HTMLElement>(
          '[data-bb-modal="inventory"] button:not([disabled]), [data-bb-modal="inventory"] input:not([disabled])'
        );
        invFocus?.focus({ preventScroll: true });
      });
    };
  }, [isOpen, modalRef]);
}

export const AdminConfirmModal: React.FC<{
  request: AdminConfirmRequest | null;
  onCancel: () => void;
}> = ({ request, onCancel }) => {
  const modalCardRef = React.useRef<HTMLDivElement>(null);
  useModalFocusTrap(Boolean(request), modalCardRef, onCancel);
  if (!request) return null;
  return (
    <div
      className="bb-no-print"
      data-bb-top-modal="confirm"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 130,
        padding: 16
      }}
      onClick={onCancel}
    >
      <div
        ref={modalCardRef}
        tabIndex={-1}
        className="bb-card"
        role="dialog"
        aria-modal="true"
        aria-label={request.title}
        style={{ width: 'min(430px, 92vw)', padding: 0, overflow: 'hidden' }}
        onClick={e => e.stopPropagation()}
      >
        <div
          style={{
            background: request.danger ? '#991B1B' : '#1F4E63',
            color: '#FFFFFF',
            padding: '13px 18px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center'
          }}
        >
          <span style={{ fontWeight: 700, fontSize: 14.5 }}>{request.title}</span>
          <button
            type="button"
            aria-label="Close confirmation dialog"
            onClick={onCancel}
            style={{ border: 'none', background: 'transparent', color: '#FFFFFF', cursor: 'pointer' }}
          >
            <X size={16} />
          </button>
        </div>
        <div style={{ padding: 18 }}>
          <p style={{ margin: '0 0 18px 0', fontSize: 13.5, color: 'var(--bb-text-secondary)', lineHeight: 1.5 }}>
            {request.message}
          </p>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <button className="bb-btn-outline" onClick={onCancel}>
              Cancel
            </button>
            <button
              className="bb-btn-primary"
              style={request.danger ? { background: '#B91C1C' } : undefined}
              onClick={() => {
                request.onConfirm();
                onCancel();
              }}
            >
              {request.confirmLabel || 'Confirm'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export const DispatchSlipModal: React.FC<{
  slip: DispatchSlipData | null;
  onClose: () => void;
}> = ({ slip, onClose }) => {
  const modalCardRef = React.useRef<HTMLDivElement>(null);
  useModalFocusTrap(Boolean(slip), modalCardRef, onClose);
  if (!slip) return null;

  const handleWhatsApp = () => {
    const msg = encodeURIComponent(
      `*BARAKAH BEPAAR — STOCK DISPATCH SLIP*\nRef: ${slip.refNo}\nDate: ${slip.date}\nRoute: ${slip.fromLocation} -> ${slip.toLocation}\nItem: *${slip.productName}*\nQuantity: *${slip.qty} ${slip.unit}*\n${slip.note ? `Note: ${slip.note}` : ''}`
    );
    window.open(`https://wa.me/?text=${msg}`, '_blank');
  };

  return (
    <div
      className="bb-print-only-modal"
      data-bb-top-modal="dispatch"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 110,
        padding: 16
      }}
      onClick={onClose}
    >
      <div
        ref={modalCardRef}
        tabIndex={-1}
        className="bb-card"
        role="dialog"
        aria-modal="true"
        aria-label="Stock Transfer / Allocation Voucher"
        style={{ width: 'min(480px, 94vw)' }}
        onClick={e => e.stopPropagation()}
      >
        <div
          className="bb-no-print"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}
        >
          <strong style={{ fontSize: 15, color: 'var(--bb-accent-link)' }}>Stock Transfer / Allocation Voucher</strong>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="bb-btn-outline" onClick={handleWhatsApp}>
              <MessageCircle size={14} color="var(--bb-status-green)" /> WhatsApp
            </button>
            <button type="button" className="bb-btn-primary" onClick={() => window.print()}>
              <Printer size={14} /> Print Slip
            </button>
            <button type="button" className="bb-btn-outline" aria-label="Close voucher modal" onClick={onClose}>
              <X size={14} />
            </button>
          </div>
        </div>

        <div style={{ border: '1.5px solid var(--bb-border)', borderRadius: 10, padding: 18 }}>
          <div style={{ textAlign: 'center', borderBottom: '1px dashed var(--bb-border)', paddingBottom: 10, marginBottom: 12 }}>
            <div style={{ fontSize: 17, fontWeight: 800 }}>BARAKAH BEPAAR HQ</div>
            <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>STOCK DISPATCH & TRANSFER VOUCHER</div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, fontSize: 12.5, marginBottom: 12 }}>
            <div><strong>Voucher Ref:</strong> {slip.refNo}</div>
            <div style={{ textAlign: 'right' }}><strong>Date:</strong> {slip.date}</div>
            <div><strong>From:</strong> {slip.fromLocation}</div>
            <div style={{ textAlign: 'right' }}><strong>To:</strong> {slip.toLocation}</div>
          </div>
          <div style={{ background: 'var(--bb-surface-soft)', border: '1px solid var(--bb-border)', borderRadius: 8, padding: 12, marginBottom: 10 }}>
            <div style={{ fontSize: 13.5, fontWeight: 700 }}>{slip.productName}</div>
            <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--bb-accent-link)', marginTop: 4 }}>
              Issued Qty: {slip.qty} {slip.unit}
            </div>
            {(slip.afterFrom !== undefined || slip.afterTo !== undefined) && (
              <div style={{ fontSize: 11.5, color: 'var(--bb-text-secondary)', marginTop: 6 }}>
                {slip.beforeFrom !== undefined && slip.afterFrom !== undefined && (
                  <span>Source Balance: {slip.beforeFrom} → <strong>{slip.afterFrom} {slip.unit}</strong> &nbsp;|&nbsp; </span>
                )}
                {slip.beforeTo !== undefined && slip.afterTo !== undefined && (
                  <span>Destination Balance: {slip.beforeTo} → <strong>{slip.afterTo} {slip.unit}</strong></span>
                )}
              </div>
            )}
          </div>
          {slip.note && <div style={{ fontSize: 12, color: 'var(--bb-text-muted)' }}>Note: {slip.note}</div>}
        </div>
      </div>
    </div>
  );
};
