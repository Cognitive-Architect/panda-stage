import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { SHOT_MIN_DURATION_MS, type Shot } from '../../../domain';
import {
  Check,
  Clock3,
  Copy,
  FilePlus2,
  Layers3,
  LayoutTemplate,
  MoreHorizontal,
  Music2,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';

type QuickEditor = 'rename' | 'duration' | null;

function formatDurationInput(durationMs: number): string {
  return (durationMs / 1_000).toFixed(3);
}

function parseDurationInput(value: string): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.round(seconds * 1_000) : Number.NaN;
}

export interface ShotQuickActionsProps {
  /** The desktop dock reserves one button, not a second action toolbar. */
  compact?: boolean;
  disabled?: boolean;
  index: number;
  shot: Shot;
  onDuplicate: () => void;
  onDuplicateStructure?: (includeNonDialogueAudio?: boolean) => void;
  onRemove: () => void;
  onRename: (name: string) => void;
  onSaveTemplate?: () => void;
  onCreateFromTemplate?: () => void;
  onSetDuration: (durationMs: number) => void;
}

/**
 * A presentation-only selected-Shot action strip for the landscape drawer.
 * Mutations stay in ShotManager and continue through shotStore.
 */
export function ShotQuickActions({
  compact = false,
  disabled = false,
  index,
  shot,
  onDuplicate,
  onDuplicateStructure,
  onRemove,
  onRename,
  onSaveTemplate,
  onCreateFromTemplate,
  onSetDuration,
}: ShotQuickActionsProps): React.JSX.Element {
  const [activeEditor, setActiveEditor] = useState<QuickEditor>(null);
  const [nameInput, setNameInput] = useState(shot.name);
  const [durationInput, setDurationInput] = useState(
    formatDurationInput(shot.durationMs),
  );
  const [durationTouched, setDurationTouched] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!compact || !activeEditor) return;
    const surface = dialog.current;
    surface?.showModal();
    return () => {
      surface?.close();
      trigger.current?.focus();
    };
  }, [compact, activeEditor]);

  useEffect(() => {
    setActiveEditor(null);
    setNameInput(shot.name);
    setDurationInput(formatDurationInput(shot.durationMs));
    setDurationTouched(false);
  }, [shot.id, shot.name, shot.durationMs]);

  const openEditor = (editor: NonNullable<QuickEditor>): void => {
    if (editor === 'rename') {
      setNameInput(shot.name);
    } else {
      setDurationInput(formatDurationInput(shot.durationMs));
      setDurationTouched(false);
    }
    setActiveEditor(editor);
  };

  const durationMs = parseDurationInput(durationInput);
  const durationValid =
    Number.isInteger(durationMs) && durationMs >= SHOT_MIN_DURATION_MS;
  const durationChanged = durationValid && durationMs !== shot.durationMs;
  const durationError = durationTouched
    ? durationInput.trim() === ''
      ? '请输入时长。'
      : durationValid
        ? null
        : `最短 ${(SHOT_MIN_DURATION_MS / 1_000).toFixed(1)} 秒。`
    : null;
  const nameValid =
    Boolean(nameInput.trim()) && nameInput.trim() !== shot.name;

  const editForm = (
    <>
      {activeEditor === 'rename' ? (
        <form className="shot-quick-edit-form" data-testid="shot-quick-rename-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!nameValid) return;
            onRename(nameInput);
            setActiveEditor(null);
          }}>
          <label className="shot-quick-edit-field">
            <span>镜头名称</span>
            <input aria-label="镜头名称" autoFocus disabled={disabled} maxLength={200}
              onChange={(event) => setNameInput(event.target.value)} value={nameInput} />
          </label>
          <div className="shot-quick-edit-buttons">
            <button aria-label="应用镜头名称修改" className="shot-quick-apply" data-testid="shot-quick-rename-apply"
              disabled={disabled || !nameValid} title="应用" type="submit"><Check aria-hidden="true" size={16} /></button>
            <button aria-label="取消镜头名称修改" className="shot-quick-cancel" data-testid="shot-quick-rename-cancel"
              onClick={() => setActiveEditor(null)} title="取消" type="button"><X aria-hidden="true" size={16} /></button>
          </div>
        </form>
      ) : null}
      {activeEditor === 'duration' ? (
        <form className="shot-quick-edit-form" data-testid="shot-quick-duration-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!durationValid) { setDurationTouched(true); return; }
            if (disabled || !durationChanged) return;
            onSetDuration(durationMs);
            setActiveEditor(null);
          }}>
          <label className="shot-quick-edit-field">
            <span>时长</span>
            <input aria-label="镜头时长（秒）"
              aria-describedby={durationError ? `shot-quick-duration-error-${shot.id}` : undefined}
              aria-invalid={durationError ? 'true' : 'false'} autoFocus disabled={disabled}
              min={SHOT_MIN_DURATION_MS / 1_000} onChange={(event) => {
                setDurationInput(event.target.value); setDurationTouched(true);
              }} required step="0.001" type="number" value={durationInput} />
            <span>秒</span>
          </label>
          {durationError ? <span className="shot-quick-edit-error" id={`shot-quick-duration-error-${shot.id}`} role="alert">{durationError}</span> : null}
          <div className="shot-quick-edit-buttons">
            <button aria-label="应用镜头时长修改" className="shot-quick-apply" data-testid="shot-quick-duration-apply"
              disabled={disabled || !durationChanged} title="应用" type="submit"><Check aria-hidden="true" size={16} /></button>
            <button aria-label="取消镜头时长修改" className="shot-quick-cancel" data-testid="shot-quick-duration-cancel"
              onClick={() => setActiveEditor(null)} title="取消" type="button"><X aria-hidden="true" size={16} /></button>
          </div>
        </form>
      ) : null}
    </>
  );

  // The same selected-Shot commands serve the old strip and the docked menu.
  // No right-click targeting or changed duplicate selection policy (S02).
  const moreCommands = [
    { id: 'duplicate', label: '复制镜头', icon: Copy, run: onDuplicate },
    ...(onDuplicateStructure ? [
      { id: 'duplicate-structure', label: '仅复制布景与动作', icon: Layers3, run: () => onDuplicateStructure(false) },
      ...(shot.audioClips.some((clip) => clip.role !== 'dialogue') ? [
        { id: 'duplicate-structure-with-audio', label: '复制结构并保留 BGM/音效', icon: Music2, run: () => onDuplicateStructure(true) },
      ] : []),
    ] : []),
    ...(onSaveTemplate ? [{ id: 'save-template', label: '存为镜头模板…', icon: LayoutTemplate, run: onSaveTemplate }] : []),
    ...(onCreateFromTemplate ? [{ id: 'create-from-template', label: '从模板新建镜头…', icon: FilePlus2, run: onCreateFromTemplate }] : []),
    { id: 'delete', label: '移除镜头', icon: Trash2, run: onRemove },
  ];
  const menuButton = (id: string, label: string, icon: typeof Pencil, run: () => void): ReactNode => {
    const Icon = icon;
    return <Menu.Item asChild key={id} disabled={disabled} onSelect={run}>
      <button className={`shot-quick-action${id === 'delete' ? ' shot-quick-delete' : ''}`}
        data-testid={`shot-quick-${id}`} disabled={disabled} type="button">
        <Icon aria-hidden="true" size={16} /><span>{label}</span>
      </button>
    </Menu.Item>;
  };

  if (compact) return <section aria-label={`镜头 ${index + 1} 快捷操作`} className="shot-quick-actions"
    data-shot-id={shot.id} data-testid="shot-quick-actions">
    <Menu.Root modal={false}>
      <Menu.Trigger asChild><button ref={trigger} type="button" aria-label="更多镜头操作" title="更多镜头操作"
        className="shot-quick-action shot-quick-trigger" data-testid="shot-quick-more" disabled={disabled}>
        <MoreHorizontal aria-hidden="true" size={16} />
      </button></Menu.Trigger>
      <Menu.Portal><Menu.Content className="workbench-menu shot-quick-docked-menu" align="end" sideOffset={4}
        collisionPadding={8} onCloseAutoFocus={(event) => { if (activeEditor) event.preventDefault(); }}>
        {menuButton('rename', '重命名', Pencil, () => openEditor('rename'))}
        {menuButton('duration', '时长', Clock3, () => openEditor('duration'))}
        {moreCommands.map(command => menuButton(command.id, command.label, command.icon, command.run))}
      </Menu.Content></Menu.Portal>
    </Menu.Root>
    {activeEditor && typeof document !== 'undefined' ? createPortal(
      <dialog ref={dialog} className="shot-quick-docked-editor" aria-label={activeEditor === 'rename' ? '重命名镜头' : '修改镜头时长'}
        onCancel={() => setActiveEditor(null)}>{editForm}</dialog>, document.body,
    ) : null}
  </section>;

  return (
    <section
      aria-label={`镜头 ${index + 1} 快捷操作`}
      className="shot-quick-actions"
      data-shot-id={shot.id}
      data-testid="shot-quick-actions"
    >
      <div className="shot-quick-actions-bar">
        <div className="shot-quick-actions-buttons">
          <button
            aria-expanded={activeEditor === 'rename'}
            className="shot-quick-action"
            data-testid="shot-quick-rename"
            disabled={disabled}
            onClick={() => openEditor('rename')}
            type="button"
          >
            <Pencil aria-hidden="true" className="ui-icon" focusable="false" size={16} />
            <span>重命名</span>
          </button>
          <button
            aria-expanded={activeEditor === 'duration'}
            className="shot-quick-action"
            data-testid="shot-quick-duration"
            disabled={disabled}
            onClick={() => openEditor('duration')}
            type="button"
          >
            <Clock3 aria-hidden="true" className="ui-icon" focusable="false" size={16} />
            <span>时长</span>
          </button>
          <details className="shot-quick-more">
            <summary
              aria-label="更多镜头操作"
              className="shot-quick-action"
              data-testid="shot-quick-more"
            >
              <MoreHorizontal aria-hidden="true" className="ui-icon" focusable="false" size={16} />
              <span>更多</span>
            </summary>
            <div className="shot-quick-more-menu">
              {moreCommands.map(({ id, label, icon: Icon, run }) => <button key={id}
                className={`shot-quick-action${id === 'delete' ? ' shot-quick-delete' : ''}`}
                data-testid={`shot-quick-${id}`} disabled={disabled} onClick={run} type="button">
                <Icon aria-hidden="true" className="ui-icon" size={16} /><span>{label}</span>
              </button>)}
            </div>
          </details>
        </div>
      </div>
      {editForm}
    </section>
  );
}
