import React, { useEffect, useRef } from 'react';
import { ShopTransferRecord } from '../lib/shopStore';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';
import '../styles/classicTheme.css';

interface TransferSlipModalProps {
  isOpen: boolean;
  transfer: ShopTransferRecord | null;
  isEnglish: boolean;
  onClose: () => void;
}

export const TransferSlipModal: React.FC<TransferSlipModalProps> = ({
  isOpen,
  transfer,
  isEnglish,
  onClose
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const printBtnRef = useRef<HTMLButtonElement>(null);
  const isPrintingLockRef = useRef(false);

  useModalFocusTrap({
    isOpen,
    containerRef: modalRef,
    initialFocusRef: printBtnRef,
    higherModalSelector: '[data-bb-top-modal="pos-dialog"]',
    onClose
  });

  useEffect(() => {
    if (!isOpen) {
      isPrintingLockRef.current = false;
      return;
    }
    const timer = requestAnimationFrame(() => {
      printBtnRef.current?.focus();
    });
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[data-bb-top-modal="pos-dialog"]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) triggerPrint();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, onClose]);

  const triggerPrint = () => {
    if (isPrintingLockRef.current) return;
    isPrintingLockRef.current = true;
    try {
      window.print();
    } finally {
      setTimeout(() => {
        isPrintingLockRef.current = false;
      }, 900);
    }
  };

  if (!isOpen || !transfer) return null;

  const lineItems =
    transfer.items && transfer.items.length > 0
      ? transfer.items
      : [
          {
            productId: transfer.productId,
            code: transfer.productId,
            productName: transfer.productName,
            qty: transfer.qty,
            unitLabel: transfer.unitLabel,
            unitRate: transfer.qty > 0 ? Number(((transfer.totalValue || 0) / transfer.qty).toFixed(2)) : 0,
            lineValue: transfer.totalValue || 0
          }
        ];

  const totalValue = Number(transfer.totalValue ?? lineItems.reduce((s, it) => s + Number(it.lineValue || 0), 0));
  const paidAmount = Number(transfer.paidAmount || 0);
  const balanceDue = Math.max(0, Number((totalValue - paidAmount).toFixed(2)));
  const settlementLabel =
    transfer.creditStatus === 'Settled' || balanceDue <= 0
      ? (isEnglish ? 'PAID / SETTLED' : 'செலுத்தப்பட்டது')
      : paidAmount > 0
        ? (isEnglish ? 'PART-PAID (BALANCE DUE)' : 'பகுதி செலுத்தல் (நிலுவை)')
        : (isEnglish ? 'BALANCE (INTERNAL BRANCH DUE)' : 'நிலுவை (உள் கிளை)');

  return (
    <div
      className="win-modal-overlay"
      data-testid="transfer-slip-overlay"
      style={{ background: 'rgba(15, 23, 42, 0.35)' }}
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label="Internal Branch Stock Transfer Slip"
        data-testid="transfer-slip-modal"
        tabIndex={-1}
        className="win-modal-window"
        style={{ width: 'min(480px, 95vw)', background: '#ECE9D8', color: '#0F172A' }}
      >
        <div className="win-modal-titlebar" style={{ background: '#0F4C81', color: '#FFFFFF' }}>
          <span>
            {isEnglish ? `Internal Transfer Slip — ${transfer.transferNo}` : `கிளை பங்கு மாற்ற ரசீது — ${transfer.transferNo}`}
          </span>
          <button
            type="button"
            aria-label="Close"
            className="win-control-btn"
            style={{ color: '#0F172A' }}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div style={{ padding: 12, background: '#ECE9D8', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* Explicitly scoped white paper slip surface for thermal / A5 printing */}
          <div
            className="receipt-printable"
            data-testid="transfer-slip-printable"
            style={{
              background: '#FFFFFF',
              color: '#0F172A',
              border: '1px solid #94A3B8',
              padding: '12px 14px',
              fontFamily: 'Courier New, monospace',
              fontSize: 12,
              lineHeight: 1.4,
              maxHeight: '64vh',
              overflowY: 'auto'
            }}
          >
            <div style={{ textAlign: 'center', borderBottom: '1px dashed #64748B', paddingBottom: 8, marginBottom: 8 }}>
              <div style={{ fontWeight: 'bold', fontSize: 14, letterSpacing: '0.03em' }}>
                INTERNAL BRANCH STOCK TRANSFER SLIP
              </div>
              <div style={{ fontSize: 10.5, fontWeight: 'bold', color: '#334155', marginTop: 2 }}>
                OWN-BRANCH INVENTORY MOVEMENT — NOT A CUSTOMER SALES INVOICE
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '3px 10px', fontSize: 11.5, marginBottom: 8 }}>
              <div><strong>Transfer No:</strong> {transfer.transferNo}</div>
              <div style={{ textAlign: 'right' }}><strong>Date:</strong> {transfer.date}</div>
              <div><strong>From Branch:</strong> {transfer.fromShopName}</div>
              <div style={{ textAlign: 'right' }}><strong>To Branch:</strong> {transfer.toShopName}</div>
              <div>
                <strong>Status:</strong>{' '}
                <span style={{ fontWeight: 'bold' }}>
                  {transfer.status === 'Received' ? 'RECEIVED AT BRANCH' : 'DISPATCHED (IN-TRANSIT)'}
                </span>
              </div>
              <div style={{ textAlign: 'right' }}>
                <strong>Settlement:</strong> {settlementLabel}
              </div>
              {transfer.dispatchedBy && (
                <div><strong>Dispatched By:</strong> {transfer.dispatchedBy}</div>
              )}
              {transfer.receivedBy && (
                <div style={{ textAlign: 'right' }}><strong>Received By:</strong> {transfer.receivedBy}</div>
              )}
            </div>

            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5, marginBottom: 8 }}>
              <thead>
                <tr style={{ borderTop: '1px dashed #64748B', borderBottom: '1px dashed #64748B', textAlign: 'left' }}>
                  <th style={{ padding: '4px 2px' }}>Item Description</th>
                  <th style={{ padding: '4px 2px', textAlign: 'right' }}>Transfer Qty</th>
                  <th style={{ padding: '4px 2px', textAlign: 'right' }}>Rate</th>
                  <th style={{ padding: '4px 2px', textAlign: 'right' }}>Value (₹)</th>
                </tr>
              </thead>
              <tbody>
                {lineItems.map((it, idx) => {
                  const hasAltDisplay = Boolean(it.displayUnit && it.displayQty !== undefined && it.displayUnit !== it.unitLabel);
                  return (
                    <tr key={`${it.productId}-${idx}`} style={{ borderBottom: '1px dotted #CBD5E1' }}>
                      <td style={{ padding: '4px 2px', whiteSpace: 'normal', wordBreak: 'break-word' }}>
                        <div style={{ fontWeight: 'bold' }}>{it.productName}</div>
                        <div style={{ fontSize: 10, color: '#475569' }}>
                          {it.code ? `Code: ${it.code}` : ''}
                          {it.receivedQty !== undefined && it.receivedQty !== it.qty
                            ? ` · Recv: ${it.receivedQty} ${it.unitLabel}`
                            : ''}
                        </div>
                      </td>
                      <td style={{ padding: '4px 2px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {hasAltDisplay ? (
                          <>
                            <div style={{ fontWeight: 'bold' }}>{it.displayQty} {it.displayUnit}</div>
                            <div style={{ fontSize: 10, color: '#475569' }}>({it.qty} {it.unitLabel})</div>
                          </>
                        ) : (
                          <strong>{it.qty} {it.unitLabel}</strong>
                        )}
                      </td>
                      <td style={{ padding: '4px 2px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        ₹{Number(it.displayRate ?? it.unitRate ?? 0).toFixed(2)}
                      </td>
                      <td style={{ padding: '4px 2px', textAlign: 'right', fontWeight: 'bold', whiteSpace: 'nowrap' }}>
                        ₹{Number(it.lineValue || 0).toFixed(2)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div style={{ borderTop: '1px dashed #64748B', paddingTop: 6, fontSize: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold', fontSize: 13 }}>
                <span>Total Internal Valuation:</span>
                <span>₹{totalValue.toFixed(2)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
                <span>Branch Settlement ({settlementLabel}):</span>
                <span>Paid ₹{paidAmount.toFixed(2)} · Balance ₹{balanceDue.toFixed(2)}</span>
              </div>
              {transfer.settlementMode && (
                <div style={{ fontSize: 10.5, color: '#334155', marginTop: 2 }}>
                  Settlement Mode: {transfer.settlementMode} {transfer.settlementNote ? `· ${transfer.settlementNote}` : ''}
                </div>
              )}
              {transfer.reason && (
                <div style={{ fontSize: 10.5, color: '#334155', marginTop: 4 }}>
                  Remarks: {transfer.reason}
                </div>
              )}
              <div style={{ fontSize: 10, color: '#475569', marginTop: 8, textAlign: 'center', borderTop: '1px dashed #CBD5E1', paddingTop: 6 }}>
                Isolated Internal Branch Transfer Record · Excludes POS Sales Revenue, Cash Drawer & Customer Udhaar
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              ref={printBtnRef}
              type="button"
              data-testid="transfer-slip-print-btn"
              className="win-btn-classic"
              style={{
                padding: '5px 14px',
                fontWeight: 'bold',
                background: '#0F4C81',
                color: '#FFFFFF',
                border: '1px solid #0A3459'
              }}
              onClick={triggerPrint}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!e.repeat) triggerPrint();
                }
              }}
            >
              {isEnglish ? 'Print Transfer Slip (Enter / Alt+P)' : 'மாற்ற ரசீது அச்சிடு (Enter)'}
            </button>
            <button
              type="button"
              data-testid="transfer-slip-close-btn"
              className="win-btn-classic"
              style={{ padding: '5px 14px', fontWeight: 'bold' }}
              onClick={onClose}
            >
              {isEnglish ? 'Close (Esc)' : 'மூடு (Esc)'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
