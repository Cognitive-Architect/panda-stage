import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { SHOT_MIN_DURATION_MS, type Shot } from '../../../domain';
import { Check, X } from 'lucide-react';
import type { ShotObjectEditorKind } from './shotObjectCommands';
import {
  describeDurationInputError,
  formatDurationInput,
  isValidShotDuration,
  parseDurationInput,
} from './shotObjectEditing';

export interface ShotObjectEditDialogProps {
  /** The editor scope, bound to one target Shot when it was opened. */
  kind: ShotObjectEditorKind;
  shot: Shot;
  disabled?: boolean;
  /** Closing never writes: drafts are discarded with the dialog. */
  onClose: () => void;
  onRename: (name: string) => void;
  onSetDuration: (durationMs: number) => void;
}

/**
 * Target-bound rename/duration editor for the docked Shot object menu.
 * Mutations stay in ShotManager; this dialog only validates and reports intent.
 */
export function ShotObjectEditDialog({
  disabled = false,
  kind,
  onClose,
  onRename,
  onSetDuration,
  shot,
}: ShotObjectEditDialogProps): React.JSX.Element | null {
  const surface = useRef<HTMLDialogElement>(null);
  const [nameInput, setNameInput] = useState(shot.name);
  const [durationInput, setDurationInput] = useState(
    formatDurationInput(shot.durationMs),
  );
  const [durationTouched, setDurationTouched] = useState(false);

  useEffect(() => {
    const dialog = surface.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const durationMs = parseDurationInput(durationInput);
  const durationValid = isValidShotDuration(durationMs);
  const durationChanged = durationValid && durationMs !== shot.durationMs;
  const durationError = describeDurationInputError(
    durationInput,
    durationTouched,
  );
  const nameValid =
    Boolean(nameInput.trim()) && nameInput.trim() !== shot.name;

  if (typeof document === 'undefined') return null;

  return createPortal(
    <dialog
      aria-label={kind === 'rename' ? '重命名镜头' : '修改镜头时长'}
      className="shot-quick-docked-editor"
      onCancel={() => onClose()}
      ref={surface}
    >
      {kind === 'rename' ? (
        <form
          className="shot-quick-edit-form"
          data-testid="shot-quick-rename-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled || !nameValid) return;
            onRename(nameInput);
          }}
        >
          <label className="shot-quick-edit-field">
            <span>镜头名称</span>
            <input
              aria-label="镜头名称"
              autoFocus
              disabled={disabled}
              maxLength={200}
              onChange={(event) => setNameInput(event.target.value)}
              value={nameInput}
            />
          </label>
          <div className="shot-quick-edit-buttons">
            <button
              aria-label="应用镜头名称修改"
              className="shot-quick-apply"
              data-testid="shot-quick-rename-apply"
              disabled={disabled || !nameValid}
              title="应用"
              type="submit"
            >
              <Check aria-hidden="true" size={16} />
            </button>
            <button
              aria-label="取消镜头名称修改"
              className="shot-quick-cancel"
              data-testid="shot-quick-rename-cancel"
              onClick={onClose}
              title="取消"
              type="button"
            >
              <X aria-hidden="true" size={16} />
            </button>
          </div>
        </form>
      ) : (
        <form
          className="shot-quick-edit-form"
          data-testid="shot-quick-duration-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!durationValid) {
              setDurationTouched(true);
              return;
            }
            if (disabled || !durationChanged) return;
            onSetDuration(durationMs);
          }}
        >
          <label className="shot-quick-edit-field">
            <span>时长</span>
            <input
              aria-describedby={
                durationError ? `shot-quick-duration-error-${shot.id}` : undefined
              }
              aria-invalid={durationError ? 'true' : 'false'}
              aria-label="镜头时长（秒）"
              autoFocus
              disabled={disabled}
              min={SHOT_MIN_DURATION_MS / 1_000}
              onChange={(event) => {
                setDurationInput(event.target.value);
                setDurationTouched(true);
              }}
              required
              step="0.001"
              type="number"
              value={durationInput}
            />
            <span>秒</span>
          </label>
          {durationError ? (
            <span
              className="shot-quick-edit-error"
              id={`shot-quick-duration-error-${shot.id}`}
              role="alert"
            >
              {durationError}
            </span>
          ) : null}
          <div className="shot-quick-edit-buttons">
            <button
              aria-label="应用镜头时长修改"
              className="shot-quick-apply"
              data-testid="shot-quick-duration-apply"
              disabled={disabled || !durationChanged}
              title="应用"
              type="submit"
            >
              <Check aria-hidden="true" size={16} />
            </button>
            <button
              aria-label="取消镜头时长修改"
              className="shot-quick-cancel"
              data-testid="shot-quick-duration-cancel"
              onClick={onClose}
              title="取消"
              type="button"
            >
              <X aria-hidden="true" size={16} />
            </button>
          </div>
        </form>
      )}
    </dialog>,
    document.body,
  );
}
