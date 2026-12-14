import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { resolveDefaultPriority } from '../../../domain';
import { operationPreferences } from '../../shell/operationPreferences';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { isImeComposingEvent } from '../../ui/keyboard';
import {
  SHOT_CREATE_DEFAULT_DURATION_MS,
  SHOT_CREATE_DURATION_PRESETS_MS,
} from './shotCreateDuration';
import { parseStrictShotDurationMs } from './shotObjectEditing';

export interface ShotInlineCreateDraft {
  name: string;
  nameEdited: boolean;
  durationInput: string;
  durationTouched: boolean;
  error: string | null;
}

export interface ShotInlineCreateRowProps {
  disabled?: boolean;
  focusNonce: number;
  suggestedName: string;
  /** Controlled draft owned by ShotManager so view/activity switches preserve it. */
  draft?: ShotInlineCreateDraft;
  onDraftChange?: (patch: Partial<ShotInlineCreateDraft>) => void;
  /** Returns a formal error message on rejection, or null on success. */
  onCreate: (name: string, durationMs: number) => string | null;
  onCancel: () => void;
}

/**
 * Compact top-of-list inline Shot creator for the docked desktop shot list.
 * Keeps the existing shot list visible underneath, never commits on blur or
 * preset click, and routes formal creation through ShotManager + shotStore.
 */
export function ShotInlineCreateRow({
  disabled = false,
  focusNonce,
  suggestedName,
  draft,
  onDraftChange,
  onCreate,
  onCancel,
}: ShotInlineCreateRowProps): React.JSX.Element {
  const nameInputRef = useRef<HTMLInputElement>(null);
  const durationInputRef = useRef<HTMLInputElement>(null);
  const resolvedDefaultDurationMs = resolveDefaultPriority({
    projectDefault: editorProjectStore.getSnapshot()?.project.projectDefaults?.shotDurationMs,
    userPreference: operationPreferences.read().shotDurationMs,
    productDefault: SHOT_CREATE_DEFAULT_DURATION_MS,
  }).value;
  const [localDraft, setLocalDraft] = useState<ShotInlineCreateDraft>(() => ({
    name: suggestedName,
    nameEdited: false,
    durationInput: String(resolvedDefaultDurationMs / 1_000),
    durationTouched: false,
    error: null,
  }));
  const current = draft ?? localDraft;
  const updateDraft = (patch: Partial<ShotInlineCreateDraft>): void => {
    if (onDraftChange) onDraftChange(patch);
    else setLocalDraft((prev) => ({ ...prev, ...patch }));
  };

  useEffect(() => {
    if (!current.nameEdited && current.name !== suggestedName) {
      updateDraft({ name: suggestedName });
    }
  }, [current.nameEdited, current.name, suggestedName]);

  useEffect(() => {
    if (focusNonce <= 0) return;
    const input = nameInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusNonce]);

  const parsedDuration = parseStrictShotDurationMs(current.durationInput);
  const durationValidationError =
    current.durationTouched && !parsedDuration.ok
      ? parsedDuration.message
      : null;
  const trimmedName = current.name.trim();
  const displayError = durationValidationError ?? current.error;

  const submit = (): void => {
    if (disabled) return;
    if (!trimmedName) {
      updateDraft({ error: '镜头名称不能为空。' });
      nameInputRef.current?.focus();
      return;
    }
    if (!parsedDuration.ok) {
      updateDraft({ durationTouched: true, error: parsedDuration.message });
      durationInputRef.current?.focus();
      return;
    }
    const failure = onCreate(trimmedName, parsedDuration.durationMs);
    if (failure !== null) {
      updateDraft({ error: failure });
      nameInputRef.current?.focus();
    } else {
      operationPreferences.writePatch({ shotDurationMs: parsedDuration.durationMs });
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
            updateDraft({
              name: event.target.value,
              nameEdited: true,
              error: null,
            });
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
          value={current.name}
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
              updateDraft({
                durationInput: event.target.value,
                durationTouched: true,
                error: null,
              });
            }}
            onKeyDown={(event) => {
              if (isImeComposingEvent(event)) {
                if (event.key === 'Enter') event.preventDefault();
                return;
              }
            }}
            ref={durationInputRef}
            type="text"
            value={current.durationInput}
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
                  updateDraft({
                    durationInput: String(seconds),
                    durationTouched: false,
                    error: null,
                  });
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
