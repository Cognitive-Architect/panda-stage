import './numericField.css';
import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactElement, type ReactNode } from 'react';
import { isImeComposingEvent } from './keyboard';

export const InspectorNumericFields = createContext(false);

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
  scrubStartValue?: number;
  wrapScrubControl?: (control: ReactElement) => ReactNode;
  placeholder?: string;
  onEmptyCommit?: () => void;
  onInvalid?: () => void;
  onTextChange?: (text: string) => void;
  committedValue?: string;
  /** Presentation only: keep the precise value for focus, scrub and commit. */
  idleDisplayValue?: string;
  /** Relative gestures edit each target from its own baseline; typing stays absolute. */
  relative?: { min?: number; max?: number; onPreview?: (delta: number) => void; onCommit: (delta: number) => void };
  onPreview?: (value: number) => void;
  onCommit: (value: number) => void;
  onCancel?: () => void;
}

interface Scrub {
  pointer: number;
  element: HTMLButtonElement;
  x: number;
  initial: number;
  offset: number;
  value: number;
}

function multiplier(event: { shiftKey: boolean; altKey: boolean }): number {
  return event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
}

export function NumericField({ label, scrubLabel, value, step, min, max, disabled, scope, testId, id, fallbackValue, scrubStartValue, wrapScrubControl = control => control, placeholder, onEmptyCommit,
  onInvalid, onTextChange, committedValue = value, idleDisplayValue, relative, onPreview, onCommit, onCancel }: NumericFieldProps): React.JSX.Element {
  const inInspector = useContext(InspectorNumericFields);
  const errorId = useId();
  const [error, setError] = useState('');
  const composing = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [scrubValue, setScrubValue] = useState<number | null>(null);
  const scrub = useRef<Scrub | null>(null);
  const lastTextCommit = useRef<string | null>(null);
  const callbacks = useRef({ onCancel, onCommit: relative?.onCommit ?? onCommit });
  callbacks.current = { onCancel, onCommit: relative?.onCommit ?? onCommit };

  const normalize = (next: number): number => Math.min(max ?? Infinity,
    Math.max(min ?? -Infinity, idleDisplayValue === undefined ? Number(next.toFixed(8)) : next));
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
    composing.current = false;
    setError('');
    setText(null);
    const discardText = () => {
      lastTextCommit.current = null;
      composing.current = false;
      setText(null);
      setError('');
    };
    const blur = () => {
      finishScrub(false);
      discardText();
    };
    const close = (event: Event) => {
      const parent = event.target;
      const active = scrub.current;
      if (!(parent instanceof HTMLDetailsElement) || parent.open) return;
      if (active && parent.contains(active.element)) finishScrub(false);
      if (inputRef.current && parent.contains(inputRef.current)) discardText();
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
    const initial = relative ? 0 : scrubStartValue ?? (value.trim() ? Number(value) : fallbackValue);
    if (initial === undefined) return;
    if (!Number.isFinite(initial)) return;
    event.preventDefault();
    if (relative) {
      setText(null);
      setError('');
      lastTextCommit.current = null;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    scrub.current = { pointer: event.pointerId, element: event.currentTarget,
      x: event.clientX, initial, offset: 0, value: initial };
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const active = scrub.current;
    if (!active || active.pointer !== event.pointerId) return;
    const dx = event.clientX - active.x;
    if (dx === 0) return;
    active.x = event.clientX;
    const offset = Number((active.offset + dx * step * multiplier(event) / 2).toFixed(8));
    const unclamped = active.initial + offset;
    const gestureMin = relative ? relative.min : min;
    const gestureMax = relative ? relative.max : max;
    const next = Math.min(gestureMax ?? Infinity, Math.max(gestureMin ?? -Infinity, unclamped));
    active.offset = next === unclamped ? offset : next - active.initial;
    if (next === active.value) return;
    active.value = next;
    setScrubValue(next);
    if (relative) relative.onPreview?.(next);
    else onPreview?.(next);
  };

  const isAvailable = (input: HTMLElement) =>
    !disabled && !input.closest('[inert], [hidden], details:not([open])');

  // The displayed delta belongs to the pointer gesture, not the text draft.
  // Keep it out of text events even if they arrive before the release render.
  const isRelativeScrubDisplay = () => Boolean(relative && (scrub.current || scrubValue !== null));

  const commitText = (input: HTMLInputElement) => {
    if (isRelativeScrubDisplay() || composing.current || !isAvailable(input)) return;
    const raw = input.value;
    const baseline = committedValue;
    if (raw === baseline || (!focused && text === null && raw === idleDisplayValue) ||
        (!onTextChange && raw === lastTextCommit.current)) return;
    if (!onTextChange) lastTextCommit.current = raw;
    const resetText = () => {
      setText(null);
      if (!onTextChange) input.value = value;
    };
    if (!inInspector) resetText();
    if (!raw.trim()) {
      if (inInspector && onEmptyCommit) resetText();
      if (!onEmptyCommit && baseline.trim()) setError('请输入数值。');
      (onEmptyCommit ?? onInvalid)?.();
      return;
    }
    const next = Number(raw);
    if (!Number.isFinite(next) || next < (min ?? -Infinity) || next > (max ?? Infinity)) {
      setError(Number.isFinite(next) ? '数值超出允许范围。' : '请输入有效数值。');
      onInvalid?.();
      return;
    }
    if (inInspector) resetText();
    setError('');
    if (!baseline.trim() || next !== Number(baseline)) onCommit(next);
  };

  const scrubControl = wrapScrubControl(<button type="button" aria-label={label + '拖动调值'} disabled={disabled}
      onPointerDown={begin} onPointerMove={move}
      onPointerUp={event => {
        if (event.pointerId !== scrub.current?.pointer) return;
        finishScrub(event.currentTarget.getClientRects().length > 0 && isAvailable(event.currentTarget));
      }}
      onPointerCancel={() => finishScrub(false)} onLostPointerCapture={() => finishScrub(false)}>
      {scrubLabel}
    </button>);

  return <div className="ui-numeric-field" data-inspector-field={inInspector || undefined} data-invalid={Boolean(error) || undefined}>
    {!inInspector && scrubControl}
    <input ref={inputRef} id={id} placeholder={placeholder} aria-label={label} data-testid={testId} disabled={disabled} inputMode="decimal"
      aria-invalid={Boolean(error) || undefined} aria-describedby={error ? errorId : undefined}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      value={scrubValue !== null ? (relative && scrubValue > 0 ? `+${scrubValue}` : String(scrubValue)) : text ?? (focused ? value : idleDisplayValue ?? value)}
      onFocus={event => {
        lastTextCommit.current = null;
        if (idleDisplayValue !== undefined && text === null && scrubValue === null) event.currentTarget.value = value;
        setFocused(true);
        event.currentTarget.select();
      }}
      onChange={event => {
        if (isRelativeScrubDisplay()) return;
        lastTextCommit.current = null;
        setError('');
        if (onTextChange) onTextChange(event.target.value);
        else setText(event.target.value);
      }}
      onBlur={event => {
        setFocused(false);
        const section = event.currentTarget.closest('details');
        if (section && event.relatedTarget instanceof Element &&
          event.relatedTarget.closest('summary')?.parentElement === section) {
          setText(null);
          setError('');
          return;
        }
        if (!onTextChange) commitText(event.currentTarget);
      }}
      onKeyDown={event => {
        if (composing.current || event.defaultPrevented || isImeComposingEvent(event)) return;
        if (isRelativeScrubDisplay() &&
            (event.key === 'Enter' || event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          lastTextCommit.current = null;
          setError('');
          setText(null);
          event.currentTarget.value = committedValue;
          onTextChange?.(committedValue);
          onCancel?.();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          commitText(event.currentTarget);
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          if (!isAvailable(event.currentTarget)) return;
          const raw = event.currentTarget.value;
          const typed = Number(raw);
          const activelyEdited = onTextChange ? raw !== committedValue : text !== null || raw !== value;
          if (relative && !activelyEdited) {
            event.preventDefault();
            event.stopPropagation();
            const delta = step * multiplier(event) * (event.key === 'ArrowUp' ? 1 : -1);
            const limited = Math.min(relative.max ?? Infinity, Math.max(relative.min ?? -Infinity, delta));
            if (limited !== 0) relative.onCommit(limited);
            return;
          }
          if (!raw.trim() || !Number.isFinite(typed)) return;
          const current = !activelyEdited && scrubValue === null && scrubStartValue !== undefined && Number.isFinite(scrubStartValue)
            ? scrubStartValue
            : typed;
          event.preventDefault();
          event.stopPropagation();
          lastTextCommit.current = null;
          setError('');
          setText(null);
          const next = normalize(current + step * multiplier(event) * (event.key === 'ArrowUp' ? 1 : -1));
          if (next !== current) onCommit(next);
        }
      }} />
    {inInspector && scrubControl}
    {error && <span id={errorId} className="ui-numeric-field-error" role="status">{error}</span>}
  </div>;
}
