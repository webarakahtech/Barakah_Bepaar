import React, { useRef, useState } from 'react';

interface GridNumericInputProps {
  value: number;
  decimals?: number;
  formatDisplay?: (val: number) => string;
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
  formatDisplay,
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
  const committedViaEnterRef = useRef(false);

  const formatted = formatDisplay
    ? formatDisplay(value)
    : decimals !== undefined
    ? value.toFixed(decimals)
    : String(value);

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
        committedViaEnterRef.current = false;
        setIsFocused(true);
        setDraft(String(value));
        onFocusCell?.();
        const inp = e.currentTarget;
        requestAnimationFrame(() => inp.select());
      }}
      onChange={e => {
        const raw = e.target.value;
        committedViaEnterRef.current = false;
        setDraft(raw);
        if (!commitOnBlur) {
          onCommit(raw);
        }
      }}
      onKeyDown={e => {
        if (commitOnBlur && e.key === 'Enter') {
          committedViaEnterRef.current = true;
          onCommit(draft);
        }
        onKeyDown?.(e);
      }}
      onBlur={() => {
        setIsFocused(false);
        if (commitOnBlur && !committedViaEnterRef.current) {
          onCommit(draft);
        }
        committedViaEnterRef.current = false;
      }}
    />
  );
};

