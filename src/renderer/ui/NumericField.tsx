import './numericField.css';
import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { isImeComposingEvent } from './keyboard';

interface NumericFieldProps {
  label: string;
  scrubLabel: string;
  value: string;
  step: number;
  min?: number;
  max?: number;
  disabled?: boolean;
  scope: string;
  testId?: string;
  id?: string;
  fallbackValue?: number;
  placeholder?: string;
  onEmptyCommit?: () => void;
  onInvalid?: () => void;
  onTextChange?: (text: string) => void;
  committedValue?: string;
  onPreview?: (value: number) => void;
  onCommit: (value: number) => void;
  onCancel?: () => void;
}

interface Scrub {
  pointer: number;
  element: HTMLButtonElement;
  x: number;
  initial: number;
  value: number;
}

function multiplier(event: { shiftKey: boolean; altKey: boolean }): number {
  return event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
}

export function NumericField({ label, scrubLabel, value, step, min, max, disabled, scope, testId, id, fallbackValue, placeholder, onEmptyCommit,
  onInvalid, onTextChange, committedValue = value, onPreview, onCommit, onCancel }: NumericFieldProps): React.JSX.Element {
  const [text, setText] = useState<string | null>(null);
  const [scrubValue, setScrubValue] = useState<number | null>(null);
  const scrub = useRef<Scrub | null>(null);
  const lastTextCommit = useRef<string | null>(null);
  const callbacks = useRef({ onCancel, onCommit });
  callbacks.current = { onCancel, onCommit };

  const normalize = (next: number): number => Math.min(max ?? Infinity,
    Math.max(min ?? -Infinity, Number(next.toFixed(8))));
  const finishScrub = (commit: boolean) => {
    const active = scrub.current;
    if (!active) return;
    scrub.current = null;
    setScrubValue(null);
    if (active.element.hasPointerCapture(active.pointer)) active.element.releasePointerCapture(active.pointer);
    if (commit && active.value !== active.initial) callbacks.current.onCommit(active.value);
    else callbacks.current.onCancel?.();
  };
  useLayoutEffect(() => {
    lastTextCommit.current = null;
    setText(null);
    const blur = () => finishScrub(false);
    const close = (event: Event) => {
      const parent = event.target;
      const active = scrub.current;
      if (active && parent instanceof HTMLDetailsElement && !parent.open && parent.contains(active.element)) finishScrub(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !scrub.current || event.defaultPrevented || isImeComposingEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      finishScrub(false);
    };
    window.addEventListener('blur', blur);
    window.addEventListener('toggle', close, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      finishScrub(false);
      window.removeEventListener('blur', blur);
      window.removeEventListener('toggle', close, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [scope, disabled]);

  const begin = (event: PointerEvent<HTMLButtonElement>) => {
    if (disabled || !event.isPrimary || event.button !== 0 || scrub.current) return;
    const initial = value.trim() ? Number(value) : fallbackValue;
    if (initial === undefined) return;
    if (!Number.isFinite(initial)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    scrub.current = { pointer: event.pointerId, element: event.currentTarget,
      x: event.clientX, initial, value: initial };
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const active = scrub.current;
    if (!active || active.pointer !== event.pointerId) return;
    const dx = event.clientX - active.x;
    if (dx === 0) return;
    active.x = event.clientX;
    const next = normalize(active.value + dx * step * multiplier(event) / 2);
    if (next === active.value) return;
    active.value = next;
    setScrubValue(next);
    onPreview?.(next);
  };

  const commitText = (input: HTMLInputElement) => {
    const raw = input.value;
    const baseline = committedValue;
    if (raw === baseline || (!onTextChange && raw === lastTextCommit.current)) return;
    if (!onTextChange) lastTextCommit.current = raw;
    setText(null);
    if (!onTextChange) input.value = value;
    if (!raw.trim()) { (onEmptyCommit ?? onInvalid)?.(); return; }
    const next = Number(raw);
    if (!Number.isFinite(next) || next < (min ?? -Infinity) || next > (max ?? Infinity)) {
      onInvalid?.();
      return;
    }
    if (!baseline.trim() || next !== Number(baseline)) onCommit(next);
  };

  return <div className="ui-numeric-field">
    <button type="button" aria-label={label + '拖动调值'} disabled={disabled}
      onPointerDown={begin} onPointerMove={move}
      onPointerUp={event => {
        if (event.pointerId !== scrub.current?.pointer) return;
        finishScrub(event.currentTarget.getClientRects().length > 0 && !event.currentTarget.closest('[inert], [hidden]'));
      }}
      onPointerCancel={() => finishScrub(false)} onLostPointerCapture={() => finishScrub(false)}>
      {scrubLabel}
    </button>
    <input id={id} placeholder={placeholder} aria-label={label} data-testid={testId} disabled={disabled} inputMode="decimal"
      value={scrubValue !== null ? String(scrubValue) : text ?? value}
      onFocus={event => { lastTextCommit.current = null; event.currentTarget.select(); }}
      onChange={event => {
        lastTextCommit.current = null;
        if (onTextChange) onTextChange(event.target.value);
        else setText(event.target.value);
      }}
      onBlur={event => { if (!onTextChange) commitText(event.currentTarget); }}
      onKeyDown={event => {
        if (event.defaultPrevented || isImeComposingEvent(event)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          lastTextCommit.current = null;
          setText(null);
          event.currentTarget.value = committedValue;
          onTextChange?.(committedValue);
          onCancel?.();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          commitText(event.currentTarget);
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const current = Number(event.currentTarget.value);
          if (!event.currentTarget.value.trim() || !Number.isFinite(current)) return;
          event.preventDefault();
          event.stopPropagation();
          lastTextCommit.current = null;
          setText(null);
          const next = normalize(current + step * multiplier(event) * (event.key === 'ArrowUp' ? 1 : -1));
          if (next !== current) onCommit(next);
        }
      }} />
  </div>;
}
