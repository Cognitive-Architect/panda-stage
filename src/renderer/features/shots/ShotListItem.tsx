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
import {
  isShotDragDisallowedTarget,
  resolveShotDropEdge,
  SHOT_DRAG_TYPE,
  type ShotDropEdge,
} from './shotReorder';
import { Check, GripVertical, X } from 'lucide-react';

export interface ShotInlineEditDraft {
  readonly kind: ShotObjectEditorKind;
  readonly value: string;
  readonly touched: boolean;
  readonly error: string | null;
  readonly focusNonce: number;
}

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
  /** Docked list: active in-place editor draft for this row, owned by ShotManager. */
  inlineEditDraft?: ShotInlineEditDraft | null;
  /** Docked list: local drag state & insertion-edge preview owned by ShotManager. */
  dragDisabled?: boolean;
  isDragging?: boolean;
  dropEdge?: ShotDropEdge | null;
  onDragStartShot?: (shotId: string) => boolean;
  onDragOverShot?: (targetId: string, edge: ShotDropEdge) => boolean;
  onDropShotEdge?: (
    targetId: string,
    edge: ShotDropEdge,
    transferredSourceId: string,
  ) => void;
  onDragEndShot?: () => void;
  onStartInlineEdit?: (shotId: string, kind: ShotObjectEditorKind) => void;
  onInlineEditDraftChange?: (
    shotId: string,
    patch: Partial<Pick<ShotInlineEditDraft, 'value' | 'touched' | 'error'>>,
  ) => void;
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
  draft: ShotInlineEditDraft;
  shot: Shot;
  onDraftChange: (
    patch: Partial<Pick<ShotInlineEditDraft, 'value' | 'touched' | 'error'>>,
  ) => void;
  onCommitRename: (name: string) => string | null;
  onCommitDuration: (durationMs: number) => string | null;
  onCancel: () => void;
}

function ShotInlineFieldEditor({
  disabled,
  draft,
  shot,
  onDraftChange,
  onCommitRename,
  onCommitDuration,
  onCancel,
}: InlineEditDraftProps): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const { kind, value, touched, error, focusNonce } = draft;

  useEffect(() => {
    if (focusNonce <= 0) return;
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

  const parsedDuration = parseStrictShotDurationMs(value);
  const durationValidationError =
    kind === 'duration' && touched && !parsedDuration.ok
      ? parsedDuration.message
      : null;

  const submit = (): void => {
    if (disabled) return;
    if (kind === 'rename') {
      const trimmed = value.trim();
      if (!trimmed) {
        onDraftChange({ error: '镜头名称不能为空。' });
        inputRef.current?.focus();
        return;
      }
      if (trimmed === shot.name) {
        onDraftChange({ error: null });
        onCancel();
        return;
      }
      const failure = onCommitRename(value);
      if (failure !== null) {
        onDraftChange({ error: failure });
        inputRef.current?.focus();
      }
      return;
    }

    if (!parsedDuration.ok) {
      onDraftChange({ touched: true, error: parsedDuration.message });
      inputRef.current?.focus();
      return;
    }
    if (parsedDuration.durationMs === shot.durationMs) {
      onDraftChange({ error: null });
      onCancel();
      return;
    }
    const failure = onCommitDuration(parsedDuration.durationMs);
    if (failure !== null) {
      onDraftChange({ error: failure });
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
            onDraftChange({ value: event.target.value, error: null });
          }}
          ref={inputRef}
          type="text"
          value={value}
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
              const nextParsed = parseStrictShotDurationMs(nextValue);
              onDraftChange({
                value: nextValue,
                touched: true,
                error: nextParsed.ok ? null : nextParsed.message,
              });
            }}
            ref={inputRef}
            type="text"
            value={value}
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
        onClick={() => onCancel()}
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
  inlineEditDraft = null,
  dragDisabled = false,
  isDragging,
  dropEdge = null,
  onDragStartShot,
  onDragOverShot,
  onDropShotEdge,
  onDragEndShot,
  onStartInlineEdit,
  onInlineEditDraftChange,
  onCommitInlineRename,
  onCommitInlineDuration,
  onCancelInlineEdit,
  onRowKeyDown,
}: ShotListItemProps): React.JSX.Element {
  const [localDragging, setLocalDragging] = useState(false);
  const rowElement = useRef<HTMLLIElement>(null);
  const focusableRowRef = useRef<HTMLDivElement>(null);

  const isDocked = Boolean(objectCommands);
  const isEditing = isDocked && inlineEditDraft !== null;
  const inlineError = isEditing ? inlineEditDraft.error : null;
  const controlledDrag = Boolean(
    onDragStartShot && onDragOverShot && onDropShotEdge && onDragEndShot,
  );
  const dragging = controlledDrag ? Boolean(isDragging) : localDragging;

  const startDrag = (event: DragEvent<HTMLLIElement>): void => {
    if (
      disabled ||
      dragDisabled ||
      isEditing ||
      isShotDragDisallowedTarget(event.target)
    ) {
      event.preventDefault();
      return;
    }
    if (controlledDrag) {
      if (!onDragStartShot?.(shot.id)) {
        event.preventDefault();
        return;
      }
    } else {
      setLocalDragging(true);
    }
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(SHOT_DRAG_TYPE, shot.id);
  };
  const dragOver = (event: DragEvent<HTMLLIElement>): void => {
    if (!controlledDrag) {
      event.preventDefault();
      return;
    }
    const edge = resolveShotDropEdge(
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
    );
    if (!onDragOverShot?.(shot.id, edge)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  };
  const drop = (event: DragEvent<HTMLLIElement>): void => {
    if (controlledDrag) {
      const transferredSourceId = event.dataTransfer.getData(SHOT_DRAG_TYPE);
      if (transferredSourceId) {
        event.preventDefault();
      }
      const edge = resolveShotDropEdge(
        event.clientY,
        event.currentTarget.getBoundingClientRect(),
      );
      onDropShotEdge?.(shot.id, edge, transferredSourceId);
      return;
    }
    event.preventDefault();
    setLocalDragging(false);
    const sourceId = event.dataTransfer.getData(SHOT_DRAG_TYPE);
    if (sourceId) onDropShot(sourceId, index);
  };
  const endDrag = (): void => {
    if (controlledDrag) {
      onDragEndShot?.();
    } else {
      setLocalDragging(false);
    }
  };

  const durationText = isDocked
    ? formatLosslessShotDuration(shot.durationMs)
    : compactDuration
      ? formatCompactShotDuration(shot.durationMs)
      : formatShotDuration(shot.durationMs);

  const row = (
    <li
      className={`${selected ? 'shot-list-item shot-list-item-selected' : 'shot-list-item'}${dragging ? ' shot-list-item-dragging' : ''}${isEditing ? ' shot-list-item-editing' : ''}`}
      data-shot-drop-edge={dropEdge ?? undefined}
      data-shot-editing={inlineEditDraft?.kind ?? undefined}
      data-shot-id={shot.id}
      data-shot-dragging={dragging ? 'true' : undefined}
      draggable={!disabled && !dragDisabled && !isEditing}
      onDragOver={dragOver}
      onDragStart={startDrag}
      onDragEnd={endDrag}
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
                'button, input, form, [data-shot-inline-editor="true"], [data-shot-name-edit-zone="true"]',
              )
            ) {
              return;
            }
            onSelect(shot.id);
          }}
          onKeyDown={(event) => {
            if (isEditing) return;
            onRowKeyDown?.(event, shot, index);
          }}
          ref={focusableRowRef}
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
          <span
            className="shot-list-item-details"
            data-shot-name-edit-zone="true"
            onClick={(event) => {
              if (disabled || isEditing) return;
              event.stopPropagation();
              focusableRowRef.current?.focus();
            }}
            onDoubleClick={(event) => {
              if (disabled) return;
              event.stopPropagation();
              onStartInlineEdit?.(shot.id, 'rename');
            }}
          >
            <strong
              data-testid="shot-inline-name-trigger"
              title={`${shot.name}（双击重命名）`}
            >
              {shot.name}
            </strong>
          </span>
          <button
            aria-label={`修改镜头 ${shot.name} 时长（${durationText}）`}
            className="shot-list-item-duration shot-list-item-duration-button"
            data-testid="shot-inline-duration-trigger"
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onStartInlineEdit?.(shot.id, 'duration');
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            title={`点击编辑时长（${durationText}）`}
            type="button"
          >
            {durationText}
          </button>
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
      {isEditing ? (
        <div className="shot-inline-editor-strip">
          <ShotInlineFieldEditor
            disabled={disabled}
            draft={inlineEditDraft}
            key={`${inlineEditDraft.kind}:${shot.id}`}
            onCancel={() => onCancelInlineEdit?.(shot.id)}
            onCommitDuration={(durationMs) =>
              onCommitInlineDuration?.(shot.id, durationMs) ?? null
            }
            onCommitRename={(name) =>
              onCommitInlineRename?.(shot.id, name) ?? null
            }
            onDraftChange={(patch) => onInlineEditDraftChange?.(shot.id, patch)}
            shot={shot}
          />
        </div>
      ) : null}
      {isEditing && inlineError ? (
        <span
          className="shot-inline-edit-error shot-inline-row-error"
          data-testid={
            inlineEditDraft.kind === 'rename'
              ? 'shot-inline-rename-error'
              : 'shot-inline-duration-error'
          }
          id={
            inlineEditDraft.kind === 'rename'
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

export { formatDurationInput };
