import React, { useState } from 'react';
import { Delete, Keyboard, Sparkles, X } from 'lucide-react';
import {
  insertTamilKeyAtCursor,
  TAMIL_CONSONANTS,
  TAMIL_VOWEL_SIGNS,
  TAMIL_VOWELS,
  transliterateTanglishToTamil
} from '../lib/tamilKeyboard';

interface TamilKeyboardPopoverProps {
  value: string;
  onChange: (nextValue: string) => void;
  onClose: () => void;
  title?: string;
}

export const TamilKeyboardPopover: React.FC<TamilKeyboardPopoverProps> = ({
  value,
  onChange,
  onClose,
  title = 'Tamil Keyboard (தமிழ் விசைப்பலகை)'
}) => {
  const [tanglish, setTanglish] = useState('');
  const convertedPreview = tanglish.trim() ? transliterateTanglishToTamil(tanglish) : '';

  const handleInsertKey = (key: string) => {
    const res = insertTamilKeyAtCursor(value, key);
    onChange(res.value);
  };

  const handleBackspace = () => {
    if (!value) return;
    onChange(value.slice(0, -1));
  };

  const handleInsertTanglish = () => {
    if (!convertedPreview) return;
    const prefix = value && !value.endsWith(' ') && !value.endsWith('/') ? ' ' : '';
    onChange(`${value}${prefix}${convertedPreview}`);
    setTanglish('');
  };

  return (
    <div
      style={{
        marginTop: 8,
        padding: 12,
        borderRadius: 10,
        background: 'var(--bb-surface-soft, #F8FAFC)',
        border: '1px solid var(--bb-border, #94B3C4)',
        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, color: 'var(--bb-accent-link, #1F4E63)' }}>
          <Keyboard size={15} />
          <span>{title}</span>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            onClick={() => handleInsertKey(' / ')}
            className="bb-btn-outline"
            style={{ padding: '3px 8px', fontSize: 11.5 }}
            title="Insert English / Tamil separator"
          >
            + / Separator
          </button>
          <button
            type="button"
            onClick={() => handleInsertKey(' ')}
            className="bb-btn-outline"
            style={{ padding: '3px 10px', fontSize: 11.5 }}
          >
            Space
          </button>
          <button
            type="button"
            onClick={handleBackspace}
            className="bb-btn-outline"
            style={{ padding: '3px 8px', fontSize: 11.5, color: 'var(--bb-status-red, #B91C1C)', borderColor: 'var(--bb-danger-border, #FCA5A5)' }}
            title="Backspace"
          >
            <Delete size={13} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="bb-btn-primary"
            style={{ padding: '3px 10px', fontSize: 11.5 }}
          >
            <X size={13} /> Done
          </button>
        </div>
      </div>

      {/* Quick Tanglish -> Tamil Phonetic Bar (div instead of nested form so outer modal form never submits) */}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, fontWeight: 600, color: 'var(--bb-accent-link, #0369A1)' }}>
          <Sparkles size={13} /> Quick Phonetic:
        </div>
        <input
          value={tanglish}
          onChange={e => setTanglish(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              handleInsertTanglish();
            }
          }}
          placeholder="Type English e.g. manjal, paruppu, sakkara..."
          style={{
            flex: 1,
            minWidth: 180,
            padding: '5px 9px',
            borderRadius: 6,
            border: '1px solid var(--bb-border, #CBD5E1)',
            fontSize: 12,
            background: 'var(--bb-surface, #FFFFFF)',
            color: 'var(--bb-text-primary, #0F172A)'
          }}
        />
        {convertedPreview && (
          <span style={{ padding: '4px 10px', borderRadius: 6, background: 'var(--bb-info-bg, #E0F2FE)', color: 'var(--bb-accent-link, #0C4A6E)', fontWeight: 700, fontSize: 13 }}>
            {convertedPreview}
          </span>
        )}
        <button
          type="button"
          disabled={!convertedPreview}
          onClick={handleInsertTanglish}
          className="bb-btn-primary"
          style={{ padding: '5px 10px', fontSize: 11.5 }}
        >
          Insert Tamil
        </button>
      </div>

      {/* Vowel Signs (Uyirmei Modifiers) */}
      <div style={{ marginBottom: 8 }}>
        <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--bb-text-muted, #64748B)', marginBottom: 4 }}>
          VOWEL SIGNS (உயிர்மெய் குறியீடுகள் — click after a consonant)
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {TAMIL_VOWEL_SIGNS.map(vs => (
            <button
              key={vs.sign}
              type="button"
              onClick={() => handleInsertKey(vs.sign)}
              style={{
                minWidth: 40,
                padding: '5px 7px',
                borderRadius: 6,
                border: '1px solid var(--bb-info-border, #BAE6FD)',
                background: 'var(--bb-info-bg, #EFF6FF)',
                color: 'var(--bb-accent-link, #0369A1)',
                fontWeight: 700,
                fontSize: 13,
                cursor: 'pointer'
              }}
              title={`Sign ${vs.sign} (e.g. ${vs.label})`}
            >
              {vs.sign} <span style={{ fontSize: 10, opacity: 0.7 }}>({vs.label})</span>
            </button>
          ))}
        </div>
      </div>

      {/* Vowels */}
      <div style={{ marginBottom: 8 }}>
        <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--bb-text-muted, #64748B)', marginBottom: 4 }}>VOWELS (உயிரெழுத்துக்கள்)</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {TAMIL_VOWELS.map(ch => (
            <button
              key={ch}
              type="button"
              onClick={() => handleInsertKey(ch)}
              style={{
                minWidth: 34,
                padding: '5px 8px',
                borderRadius: 6,
                border: '1px solid var(--bb-border, #CBD5E1)',
                background: 'var(--bb-surface-card, #FFFFFF)',
                color: 'var(--bb-text-primary, #1E293B)',
                fontWeight: 700,
                fontSize: 13.5,
                cursor: 'pointer'
              }}
            >
              {ch}
            </button>
          ))}
        </div>
      </div>

      {/* Consonants */}
      <div>
        <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--bb-text-muted, #64748B)', marginBottom: 4 }}>CONSONANTS (மெய்யெழுத்துக்கள்)</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {TAMIL_CONSONANTS.map(ch => (
            <button
              key={ch}
              type="button"
              onClick={() => handleInsertKey(ch)}
              style={{
                minWidth: 34,
                padding: '5px 8px',
                borderRadius: 6,
                border: '1px solid var(--bb-border, #CBD5E1)',
                background: 'var(--bb-surface-card, #FFFFFF)',
                color: 'var(--bb-text-primary, #0F172A)',
                fontWeight: 700,
                fontSize: 13.5,
                cursor: 'pointer'
              }}
            >
              {ch}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
