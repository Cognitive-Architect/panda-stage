import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import {
  SHOT_CREATE_DEFAULT_DURATION_MS,
  SHOT_CREATE_DURATION_PRESETS_MS,
} from './ShotCreateForm';
import {
  isImeComposingEvent,
  parseStrictShotDurationMs,
} from './shotObjectEditing';

export interface ShotInlineCreateRowProps {
  disabled?: boolean;
  focusNonce: number;
  suggestedName: string;
  /** Returns a formal error message on rejection, or null on success. */
  onCreate: (name: string, durationMs: number) => string | null;
  onCancel: () => void;
}

/**
 * Compact top-of-list inline Shot creator for the docked desktop shot list.
 * Keeps the existing shot list visible underneath, owns only local draft state,
 * never commits on blur or preset click, and routes formal creation through
 * ShotManager + shotStore.
 */
export function ShotInlineCreateRow({
  disabled = false,
  focusNonce,
  suggestedName,
  onCreate,
  onCancel,
}: ShotInlineCreateRowProps): React.JSX.Element {
  const nameInputRef = useRef<HTMLInputElement>(null);
  const durationInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(suggestedName);
  const [nameEdited, setNameEdited] = useState(false);
  const [durationInput, setDurationInput] = useState(
    String(SHOT_CREATE_DEFAULT_DURATION_MS / 1_000),
  );
  const [durationTouched, setDurationTouched] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!nameEdited) setName(suggestedName);
  }, [nameEdited, suggestedName]);

  useEffect(() => {
    const input = nameInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusNonce]);

  const parsedDuration = parseStrictShotDurationMs(durationInput);
  const durationValidationError =
    durationTouched && !parsedDuration.ok ? parsedDuration.message : null;
  const trimmedName = name.trim();
  const displayError = durationValidationError ?? submitError;

  const submit = (): void => {
    if (disabled) return;
    if (!trimmedName) {
      setSubmitError('镜头名称不能为空。');
      nameInputRef.current?.focus();
      return;
    }
    if (!parsedDuration.ok) {
      setDurationTouched(true);
      setSubmitError(parsedDuration.message);
      durationInputRef.current?.focus();
      return;
    }
    const failure = onCreate(trimmedName, parsedDuration.durationMs);
    if (failure !== null) {
      setSubmitError(failure);
      nameInputRef.current?.focus();
    }
  };

  return (
    <form
      aria-label="新建镜头"
      className="shot-inline-create-row"
      data-testid="shot-inline-create-row"
      noValidate
      onKeyDown={(event) => {
        if (isImeComposingEvent(event)) {
          if (event.key === 'Enter') event.preventDefault();
          return;
        }
        if (
          event.key === 'Enter' &&
          event.target instanceof HTMLInputElement
        ) {
          event.preventDefault();
          event.stopPropagation();
          submit();
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="shot-inline-create-fields">
        <input
          aria-describedby={
            displayError ? 'shot-inline-create-error' : undefined
          }
          aria-invalid={displayError && !durationValidationError ? 'true' : 'false'}
          aria-label="新镜头名称"
          className="shot-inline-create-name"
          data-testid="shot-inline-create-name"
          disabled={disabled}
          maxLength={200}
          onChange={(event) => {
            setName(event.target.value);
            setNameEdited(true);
            setSubmitError(null);
          }}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              if (event.key === 'Enter') event.preventDefault();
              return;
            }
          }}
          placeholder="镜头名称"
          ref={nameInputRef}
          type="text"
          value={name}
        />
        <label className="shot-inline-create-duration-wrap">
          <input
            aria-describedby={
              displayError ? 'shot-inline-create-error' : undefined
            }
            aria-invalid={durationValidationError ? 'true' : 'false'}
            aria-label="新镜头时长（秒）"
            className="shot-inline-create-duration"
            data-testid="shot-inline-create-duration"
            disabled={disabled}
            inputMode="decimal"
            onChange={(event) => {
              setDurationInput(event.target.value);
              setDurationTouched(true);
              setSubmitError(null);
            }}
            onKeyDown={(event) => {
              if (isImeComposingEvent(event)) {
                if (event.key === 'Enter') event.preventDefault();
                return;
              }
            }}
            ref={durationInputRef}
            type="text"
            value={durationInput}
          />
          <span aria-hidden="true">s</span>
        </label>
      </div>
      <div className="shot-inline-create-bar">
        <div
          aria-label="时长预设"
          className="shot-inline-create-presets"
          role="group"
        >
          {SHOT_CREATE_DURATION_PRESETS_MS.map((presetMs) => {
            const seconds = presetMs / 1_000;
            const selected =
              parsedDuration.ok && parsedDuration.durationMs === presetMs;
            return (
              <button
                aria-pressed={selected}
                className={
                  selected
                    ? 'shot-inline-preset shot-inline-preset-selected'
                    : 'shot-inline-preset'
                }
                data-testid={`shot-inline-create-preset-${seconds}`}
                disabled={disabled}
                key={presetMs}
                onClick={() => {
                  setDurationInput(String(seconds));
                  setDurationTouched(false);
                  setSubmitError(null);
                }}
                type="button"
              >
                {seconds}s
              </button>
            );
          })}
        </div>
        <div className="shot-inline-create-actions">
          <button
            aria-label="确认创建镜头"
            className="shot-inline-icon-button shot-inline-confirm"
            data-testid="shot-inline-create-submit"
            disabled={disabled}
            title="创建镜头"
            type="submit"
          >
            <Check aria-hidden="true" size={14} />
          </button>
          <button
            aria-label="取消新建镜头"
            className="shot-inline-icon-button shot-inline-cancel"
            data-testid="shot-inline-create-cancel"
            onClick={onCancel}
            title="取消"
            type="button"
          >
            <X aria-hidden="true" size={14} />
          </button>
        </div>
      </div>
      {displayError ? (
        <span
          className="shot-inline-edit-error"
          data-testid="shot-inline-create-error"
          id="shot-inline-create-error"
          role="alert"
        >
          {displayError}
        </span>
      ) : null}
    </form>
  );
}
