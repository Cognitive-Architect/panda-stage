import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { Project, Shot } from '../../../domain';
import { formatShotDuration, formatCompactShotDuration } from './ShotEditor';
import { ShotObjectContextMenu, ShotObjectMenuTrigger } from './ShotObjectMenu';
import { ShotThumbnail } from './ShotThumbnailView';
import type {
  ShotObjectCommand,
  ShotObjectEditorKind,
} from './shotObjectCommands';
import {
  formatDurationInput,
  formatLosslessShotDuration,
  isImeComposingEvent,
  parseStrictShotDurationMs,
} from './shotObjectEditing';
import { Check, GripVertical, X } from 'lucide-react';

const SHOT_DRAG_TYPE = 'application/x-panda-stage-shot';
const NAME_DOUBLE_CLICK_DELAY_MS = 160;

export interface ShotListItemProps {
  disabled?: boolean;
  index: number;
  project?: Project | null;
  projectRoot?: string;
  selected: boolean;
  shot: Shot;
  onDropShot: (shotId: string, targetIndex: number) => void;
  onSelect: (shotId: string) => void;
  selectedActions?: ReactNode;
  compactDuration?: boolean;
  /** Docked list: every row owns the shared object commands, more and right-click. */
  objectCommands?: readonly ShotObjectCommand[];
  /** Docked list: active in-place editor kind for this row, if any. */
  inlineEditKind?: ShotObjectEditorKind | null;
  /** Monotonic nonce to re-focus an already-open inline draft without resetting it. */
  inlineEditFocusNonce?: number;
  onStartInlineEdit?: (shotId: string, kind: ShotObjectEditorKind) => void;
  onCommitInlineRename?: (shotId: string, name: string) => string | null;
  onCommitInlineDuration?: (shotId: string, durationMs: number) => string | null;
  onCancelInlineEdit?: (shotId: string) => void;
  onRowKeyDown?: (
    event: KeyboardEvent<HTMLElement>,
    shot: Shot,
    index: number,
  ) => void;
}

interface InlineEditDraftProps {
  disabled: boolean;
  focusNonce: number;
  kind: ShotObjectEditorKind;
  shot: Shot;
  onCommitRename: (name: string) => string | null;
  onCommitDuration: (durationMs: number) => string | null;
  onCancel: () => void;
  onErrorChange: (error: string | null) => void;
  error: string | null;
}

function ShotInlineFieldEditor({
  disabled,
  focusNonce,
  kind,
  shot,
  onCommitRename,
  onCommitDuration,
  onCancel,
  onErrorChange,
  error,
}: InlineEditDraftProps): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const [nameInput, setNameInput] = useState(shot.name);
  const [durationInput, setDurationInput] = useState(
    formatDurationInput(shot.durationMs),
  );
  const [durationTouched, setDurationTouched] = useState(false);

  useEffect(() => {
    const focusInput = (): void => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    };
    focusInput();
    const frame = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(frame);
  }, [focusNonce, kind, shot.id]);

  const parsedDuration = parseStrictShotDurationMs(durationInput);
  const durationValidationError =
    kind === 'duration' && durationTouched && !parsedDuration.ok
      ? parsedDuration.message
      : null;

  const submit = (): void => {
    if (disabled) return;
    if (kind === 'rename') {
      const trimmed = nameInput.trim();
      if (!trimmed) {
        onErrorChange('镜头名称不能为空。');
        inputRef.current?.focus();
        return;
      }
      if (trimmed === shot.name) {
        onErrorChange(null);
        onCancel();
        return;
      }
      const failure = onCommitRename(nameInput);
      if (failure !== null) {
        onErrorChange(failure);
        inputRef.current?.focus();
      }
      return;
    }

    if (!parsedDuration.ok) {
      setDurationTouched(true);
      onErrorChange(parsedDuration.message);
      inputRef.current?.focus();
      return;
    }
    if (parsedDuration.durationMs === shot.durationMs) {
      onErrorChange(null);
      onCancel();
      return;
    }
    const failure = onCommitDuration(parsedDuration.durationMs);
    if (failure !== null) {
      onErrorChange(failure);
      inputRef.current?.focus();
    }
  };

  const errorId =
    kind === 'rename'
      ? `shot-inline-rename-error-${shot.id}`
      : `shot-inline-duration-error-${shot.id}`;
  const effectiveError = durationValidationError ?? error;

  return (
    <form
      className={`shot-inline-editor shot-inline-editor-${kind}`}
      data-shot-inline-editor="true"
      data-testid={
        kind === 'rename'
          ? 'shot-inline-rename-form'
          : 'shot-inline-duration-form'
      }
      noValidate
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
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
          onErrorChange(null);
          onCancel();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {kind === 'rename' ? (
        <input
          aria-describedby={effectiveError ? errorId : undefined}
          aria-invalid={effectiveError ? 'true' : 'false'}
          aria-label="镜头名称"
          className="shot-inline-input"
          data-testid="shot-inline-rename-input"
          disabled={disabled}
          maxLength={200}
          onChange={(event) => {
            setNameInput(event.target.value);
            onErrorChange(null);
          }}
          ref={inputRef}
          type="text"
          value={nameInput}
        />
      ) : (
        <span className="shot-inline-duration-input-wrap">
          <input
            aria-describedby={effectiveError ? errorId : undefined}
            aria-invalid={effectiveError ? 'true' : 'false'}
            aria-label="镜头时长（秒）"
            className="shot-inline-input shot-inline-duration-input"
            data-testid="shot-inline-duration-input"
            disabled={disabled}
            inputMode="decimal"
            onChange={(event) => {
              const nextValue = event.target.value;
              setDurationInput(nextValue);
              setDurationTouched(true);
              const nextParsed = parseStrictShotDurationMs(nextValue);
              onErrorChange(nextParsed.ok ? null : nextParsed.message);
            }}
            ref={inputRef}
            type="text"
            value={durationInput}
          />
          <span aria-hidden="true">s</span>
        </span>
      )}
      <button
        aria-label={
          kind === 'rename' ? '应用镜头名称修改' : '应用镜头时长修改'
        }
        className="shot-inline-icon-button shot-inline-confirm"
        data-testid={
          kind === 'rename'
            ? 'shot-inline-rename-apply'
            : 'shot-inline-duration-apply'
        }
        disabled={disabled}
        title="应用"
        type="submit"
      >
        <Check aria-hidden="true" size={14} />
      </button>
      <button
        aria-label={
          kind === 'rename' ? '取消镜头名称修改' : '取消镜头时长修改'
        }
        className="shot-inline-icon-button shot-inline-cancel"
        data-testid={
          kind === 'rename'
            ? 'shot-inline-rename-cancel'
            : 'shot-inline-duration-cancel'
        }
        onClick={() => {
          onErrorChange(null);
          onCancel();
        }}
        title="取消"
        type="button"
      >
        <X aria-hidden="true" size={14} />
      </button>
    </form>
  );
}

export function ShotListItem({
  disabled = false,
  index,
  project,
  projectRoot,
  selected,
  shot,
  onDropShot,
  onSelect,
  selectedActions,
  compactDuration = false,
  objectCommands,
  inlineEditKind = null,
  inlineEditFocusNonce = 0,
  onStartInlineEdit,
  onCommitInlineRename,
  onCommitInlineDuration,
  onCancelInlineEdit,
  onRowKeyDown,
}: ShotListItemProps): React.JSX.Element {
  const [dragging, setDragging] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const rowElement = useRef<HTMLLIElement>(null);
  const pendingSelectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!inlineEditKind) setInlineError(null);
  }, [inlineEditKind]);

  useEffect(
    () => () => {
      if (pendingSelectTimerRef.current !== null) {
        window.clearTimeout(pendingSelectTimerRef.current);
      }
    },
    [],
  );

  const cancelPendingSelect = (): void => {
    if (pendingSelectTimerRef.current !== null) {
      window.clearTimeout(pendingSelectTimerRef.current);
      pendingSelectTimerRef.current = null;
    }
  };

  const isDocked = Boolean(objectCommands);
  const isEditing = isDocked && inlineEditKind !== null;

  const startDrag = (event: DragEvent<HTMLLIElement>): void => {
    if (isEditing) {
      event.preventDefault();
      return;
    }
    setDragging(true);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(SHOT_DRAG_TYPE, shot.id);
  };
  const drop = (event: DragEvent<HTMLLIElement>): void => {
    event.preventDefault();
    setDragging(false);
    const sourceId = event.dataTransfer.getData(SHOT_DRAG_TYPE);
    if (sourceId) onDropShot(sourceId, index);
  };

  const durationText = isDocked
    ? formatLosslessShotDuration(shot.durationMs)
    : compactDuration
      ? formatCompactShotDuration(shot.durationMs)
      : formatShotDuration(shot.durationMs);

  const row = (
    <li
      className={`${selected ? 'shot-list-item shot-list-item-selected' : 'shot-list-item'}${dragging ? ' shot-list-item-dragging' : ''}${isEditing ? ' shot-list-item-editing' : ''}`}
      data-shot-editing={inlineEditKind ?? undefined}
      data-shot-id={shot.id}
      data-shot-dragging={dragging ? 'true' : undefined}
      draggable={!disabled && !isEditing}
      onDragOver={(event) => event.preventDefault()}
      onDragStart={startDrag}
      onDragEnd={() => setDragging(false)}
      onDrop={drop}
      ref={rowElement}
    >
      {isDocked ? (
        <div
          aria-current={selected ? 'true' : undefined}
          aria-label={`镜头 ${index + 1}：${shot.name}`}
          className="shot-list-item-main"
          data-shot-row-focusable="true"
          onClick={(event) => {
            if (disabled || isEditing) return;
            const target = event.target as HTMLElement | null;
            if (
              target?.closest(
                'button, input, form, [data-shot-inline-editor="true"]',
              )
            ) {
              return;
            }
            cancelPendingSelect();
            onSelect(shot.id);
          }}
          onKeyDown={(event) => {
            if (isEditing) return;
            onRowKeyDown?.(event, shot, index);
          }}
          role="group"
          tabIndex={disabled ? -1 : 0}
        >
          <span className="shot-list-item-order" aria-label={`序号 ${index + 1}`}>
            {String(index + 1).padStart(2, '0')}
          </span>
          <ShotThumbnail
            showIndex={false}
            index={index}
            name={shot.name}
            project={project}
            projectRoot={projectRoot}
            shot={shot}
          />
          {inlineEditKind === 'rename' ? (
            <div className="shot-list-item-details shot-list-item-details-editing">
              <ShotInlineFieldEditor
                disabled={disabled}
                error={inlineError}
                focusNonce={inlineEditFocusNonce}
                key={`rename:${shot.id}`}
                kind="rename"
                onCancel={() => onCancelInlineEdit?.(shot.id)}
                onCommitDuration={(durationMs) =>
                  onCommitInlineDuration?.(shot.id, durationMs) ?? null
                }
                onCommitRename={(name) =>
                  onCommitInlineRename?.(shot.id, name) ?? null
                }
                onErrorChange={setInlineError}
                shot={shot}
              />
            </div>
          ) : (
            <span
              className="shot-list-item-details"
              onClick={(event) => {
                if (disabled || isEditing) return;
                event.stopPropagation();
                if (event.detail >= 2) {
                  cancelPendingSelect();
                  return;
                }
                if (selected) return;
                cancelPendingSelect();
                pendingSelectTimerRef.current = window.setTimeout(() => {
                  pendingSelectTimerRef.current = null;
                  onSelect(shot.id);
                }, NAME_DOUBLE_CLICK_DELAY_MS);
              }}
              onDoubleClick={(event) => {
                if (disabled) return;
                event.stopPropagation();
                cancelPendingSelect();
                onStartInlineEdit?.(shot.id, 'rename');
              }}
            >
              <strong data-testid="shot-inline-name-trigger" title={shot.name}>
                {shot.name}
              </strong>
            </span>
          )}
          {inlineEditKind === 'duration' ? (
            <ShotInlineFieldEditor
              disabled={disabled}
              error={inlineError}
              focusNonce={inlineEditFocusNonce}
              key={`duration:${shot.id}`}
              kind="duration"
              onCancel={() => onCancelInlineEdit?.(shot.id)}
              onCommitDuration={(durationMs) =>
                onCommitInlineDuration?.(shot.id, durationMs) ?? null
              }
              onCommitRename={(name) =>
                onCommitInlineRename?.(shot.id, name) ?? null
              }
              onErrorChange={setInlineError}
              shot={shot}
            />
          ) : (
            <button
              aria-label={`修改镜头 ${shot.name} 时长（${durationText}）`}
              className="shot-list-item-duration shot-list-item-duration-button"
              data-testid="shot-inline-duration-trigger"
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation();
                cancelPendingSelect();
                onStartInlineEdit?.(shot.id, 'duration');
              }}
              onDoubleClick={(event) => event.stopPropagation()}
              title={`点击编辑时长（${durationText}）`}
              type="button"
            >
              {durationText}
            </button>
          )}
        </div>
      ) : (
        <button
          className="shot-list-item-main"
          aria-current={selected ? 'true' : undefined}
          disabled={disabled}
          onClick={() => onSelect(shot.id)}
          type="button"
        >
          <span className="shot-list-item-order" aria-label={`序号 ${index + 1}`}>
            {String(index + 1).padStart(2, '0')}
          </span>
          <ShotThumbnail
            showIndex={false}
            index={index}
            name={shot.name}
            project={project}
            projectRoot={projectRoot}
            shot={shot}
          />
          <span className="shot-list-item-details">
            <strong title={shot.name}>{shot.name}</strong>
          </span>
          <span className="shot-list-item-duration" title={durationText}>
            {durationText}
          </span>
        </button>
      )}
      <div
        className="shot-list-item-actions-slot"
        data-shot-object-menu={objectCommands ? 'true' : undefined}
        data-testid="shot-action-slot"
      >
        <span className="shot-drag-handle" aria-label="拖拽排序">
          <GripVertical aria-hidden="true" className="ui-icon" focusable="false" size={18} />
        </span>
        {objectCommands ? (
          <div className="shot-list-item-actions" data-testid="shot-row-object-menu">
            <ShotObjectMenuTrigger commands={objectCommands} disabled={disabled} />
          </div>
        ) : selected && selectedActions ? (
          <div className="shot-list-item-actions" data-testid="shot-selected-actions">
            {selectedActions}
          </div>
        ) : null}
      </div>
      {isEditing && inlineError ? (
        <span
          className="shot-inline-edit-error shot-inline-row-error"
          data-testid={
            inlineEditKind === 'rename'
              ? 'shot-inline-rename-error'
              : 'shot-inline-duration-error'
          }
          id={
            inlineEditKind === 'rename'
              ? `shot-inline-rename-error-${shot.id}`
              : `shot-inline-duration-error-${shot.id}`
          }
          role="alert"
        >
          {inlineError}
        </span>
      ) : null}
    </li>
  );

  if (!objectCommands) return row;

  return (
    <ShotObjectContextMenu
      commands={objectCommands}
      disabled={disabled}
      onReturnFocus={() => {
        rowElement.current
          ?.querySelector<HTMLButtonElement>('[data-testid="shot-quick-more"]')
          ?.focus();
      }}
    >
      {row}
    </ShotObjectContextMenu>
  );
}
