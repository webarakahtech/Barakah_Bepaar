import React, { useEffect, useId, useRef, useState } from 'react';
import {
  PosDialogRequest,
  dismissPosDialog,
  subscribePosDialogs
} from '../lib/posDialog';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';
import '../styles/classicTheme.css';

export const PosDialogHost: React.FC = () => {
  const [dialogs, setDialogs] = useState<PosDialogRequest[]>([]);
  const [promptValue, setPromptValue] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const okBtnRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const messageId = useId();

  useEffect(() => subscribePosDialogs(setDialogs), []);

  const current = dialogs[0];

  useModalFocusTrap({
    isOpen: Boolean(current),
    containerRef: dialogRef,
    initialFocusRef: current?.kind === 'prompt' ? inputRef : okBtnRef,
    selectInitialText: current?.kind === 'prompt',
    onClose: () => {
      if (!current) return;
      dismissPosDialog(
        current.id,
        current.kind === 'confirm' ? false : current.kind === 'prompt' ? null : undefined
      );
    },
    onKeyDown: (e, dialogEl) => {
      if (e.key === 'Enter' && current) {
        if (e.repeat) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          return true;
        }
        const active = document.activeElement;
        if (active instanceof HTMLButtonElement && dialogEl.contains(active)) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          active.click();
          return true;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        dismissPosDialog(
          current.id,
          current.kind === 'prompt' ? promptValue : current.kind === 'confirm' ? true : undefined
        );
        return true;
      }
      return false;
    }
  });

  // Re-initialize prompt value & focus when moving to the next queued dialog
  useEffect(() => {
    if (!current) return;
    if (current.kind === 'prompt') {
      setPromptValue(current.defaultValue ?? '');
      requestAnimationFrame(() => {
        inputRef.current?.focus({ preventScroll: true });
        inputRef.current?.select();
      });
    } else {
      requestAnimationFrame(() => okBtnRef.current?.focus({ preventScroll: true }));
    }
  }, [current?.id]);

  if (!current) return null;

  const badgeColors = {
    info: { bg: 'linear-gradient(180deg, #5B9BD5 0%, #1E5B99 100%)', border: '#164473', symbol: current.kind === 'confirm' ? '?' : 'i' },
    success: { bg: 'linear-gradient(180deg, #34D399 0%, #15803D 100%)', border: '#14532D', symbol: '✓' },
    warning: { bg: 'linear-gradient(180deg, #FBBF24 0%, #B45309 100%)', border: '#92400E', symbol: '!' },
    error: { bg: 'linear-gradient(180deg, #F87171 0%, #B91C1C 100%)', border: '#7F1D1D', symbol: '✕' }
  }[current.tone || 'info'];

  return (
    <div
      className="win-modal-overlay"
      data-bb-top-modal="pos-dialog"
      style={{ zIndex: 250000, background: 'rgba(15, 23, 42, 0.42)' }}
    >
      <div
        ref={dialogRef}
        className="win-modal-window"
        role={current.kind === 'alert' ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        tabIndex={-1}
        style={{
          width: 'min(420px, 92vw)',
          background: '#FFFFFF',
          border: '2px solid #0A246A',
          boxShadow: '0 14px 36px rgba(10, 36, 106, 0.42)',
          overflow: 'hidden'
        }}
      >
        {/* Classic Branded Message Titlebar */}
        <div
          className="win-modal-titlebar"
          style={{
            height: 28,
            padding: '0 8px',
            background: current.danger
              ? 'linear-gradient(90deg, #991B1B 0%, #DC2626 100%)'
              : 'linear-gradient(90deg, #0A246A 0%, #1E40AF 100%)'
          }}
        >
          <span id={titleId} style={{ fontSize: 12, fontWeight: 'bold', letterSpacing: 0.2 }}>
            {current.title}
          </span>
          <button
            type="button"
            className="win-control-btn"
            style={{ color: '#B91C1C' }}
            onClick={() =>
              dismissPosDialog(
                current.id,
                current.kind === 'confirm' ? false : current.kind === 'prompt' ? null : undefined
              )
            }
            aria-label="Close"
            title="Close (Esc)"
          >
            ✕
          </button>
        </div>

        {/* Message Body */}
        <div style={{ padding: '16px 18px 14px 18px', background: '#ECE9D8' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 14 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: '50%',
                background: badgeColors.bg,
                border: `1px solid ${badgeColors.border}`,
                color: '#FFFFFF',
                fontWeight: 'bold',
                fontSize: 18,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0
              }}
            >
              {badgeColors.symbol}
            </div>
            <div style={{ flex: 1 }}>
              <div id={messageId} style={{ fontSize: 12.5, lineHeight: 1.5, color: '#0F172A', fontWeight: 500, whiteSpace: 'pre-line' }}>
                {current.message}
              </div>

              {current.kind === 'prompt' && (
                <input
                  ref={inputRef}
                  type="text"
                  className="win-input-classic"
                  style={{ width: '100%', height: 26, marginTop: 10, fontSize: 12.5, padding: '2px 6px' }}
                  value={promptValue}
                  placeholder={current.placeholder}
                  onChange={e => setPromptValue(e.target.value)}
                />
              )}
            </div>
          </div>

          {/* Action Buttons */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            {(current.kind === 'confirm' || current.kind === 'prompt') && (
              <button
                type="button"
                className="win-btn-classic"
                style={{ height: 'auto', minHeight: 28, minWidth: 78, padding: '4px 14px', fontWeight: 'bold', fontSize: 11.5 }}
                onClick={() =>
                  dismissPosDialog(current.id, current.kind === 'confirm' ? false : null)
                }
              >
                {current.cancelLabel || 'Cancel'}
              </button>
            )}
            <button
              ref={okBtnRef}
              type="button"
              className="win-btn-classic"
              style={{
                height: 'auto',
                minHeight: 28,
                minWidth: 84,
                padding: '4px 16px',
                fontWeight: 'bold',
                fontSize: 11.5,
                background: current.danger ? '#FEE2E2' : '#DBEAFE',
                color: current.danger ? '#991B1B' : '#0A246A',
                border: `1.5px solid ${current.danger ? '#DC2626' : '#1D4ED8'}`
              }}
              onClick={() =>
                dismissPosDialog(
                  current.id,
                  current.kind === 'confirm' ? true : current.kind === 'prompt' ? promptValue : undefined
                )
              }
            >
              {current.okLabel || 'OK'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
