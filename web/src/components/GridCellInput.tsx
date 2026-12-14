import React, { useState } from 'react';

interface GridNumericInputProps {
  value: number;
  decimals?: number;
  dataRow: number;
  dataCol: number;
  className?: string;
  style?: React.CSSProperties;
  onFocusCell?: () => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  onCommit: (rawVal: string) => void;
  commitOnBlur?: boolean;
}

/**
 * Editable numeric table cell input that preserves intermediate text (e.g. "2.", "")
 * while focused so decimals and backspaces work smoothly alongside live row recalculation.
 */
export const GridNumericInput: React.FC<GridNumericInputProps> = ({
  value,
  decimals,
  dataRow,
  dataCol,
  className = 'vanigam-grid-cell-input',
  style,
  onFocusCell,
  onKeyDown,
  onCommit,
  commitOnBlur = false
}) => {
  const [isFocused, setIsFocused] = useState(false);
  const [draft, setDraft] = useState('');

  const formatted = decimals !== undefined ? value.toFixed(decimals) : String(value);

  return (
    <input
      type="text"
      data-grid-cell="true"
      data-row={dataRow}
      data-col={dataCol}
      className={className}
      style={{ textAlign: 'right', ...style }}
      value={isFocused ? draft : formatted}
      onFocus={e => {
        setIsFocused(true);
        setDraft(String(value));
        onFocusCell?.();
        const inp = e.currentTarget;
        requestAnimationFrame(() => inp.select());
      }}
      onChange={e => {
        const raw = e.target.value;
        setDraft(raw);
        if (!commitOnBlur) {
          onCommit(raw);
        }
      }}
      onKeyDown={e => {
        if (commitOnBlur && e.key === 'Enter') {
          onCommit(draft);
        }
        onKeyDown?.(e);
      }}
      onBlur={() => {
        setIsFocused(false);
        if (commitOnBlur) {
          onCommit(draft);
        }
      }}
    />
  );
};

