import { Button } from '../ui';
import { useEffect, useRef } from 'react';
import { isTopmostModalElement, trapDialogTabKey } from '../ui/dialogFocus';
import {
  describeCloseConfirm,
  type CloseProjectChoice,
} from './closeProjectFlow';

export interface CloseConfirmDialogProps {
  /** Name of the project that is about to be closed. */
  projectName: string;
  /** Whether the open project still has unsaved changes. */
  dirty: boolean;
  /** Disables every branch while a close or save is already running. */
  busy: boolean;
  opener?: HTMLElement | null;
  /** Feedback line, e.g. why a save-and-close attempt failed. */
  status: string;
  onChoose(choice: CloseProjectChoice): void;
}

/**
 * Renderer-only three-branch confirmation for closing the current project.
 *
 * The dialog itself performs no IPC, no save, and no store mutation: it only
 * reports the user's choice through `onChoose`, and `EditorShell` owns the
 * consequences. That keeps this surface independent from the native window `×`
 * guard, which continues to run in the Main Process.
 */
export function CloseConfirmDialog({
  projectName,
  dirty,
  busy,
  opener,
  status,
  onChoose,
}: CloseConfirmDialogProps): React.JSX.Element {
  const presentation = describeCloseConfirm(dirty);
  const dialogRef = useRef<HTMLDivElement>(null);
  // Return keyboard focus to the control that opened the confirmation.
  const returnFocusRef = useRef<HTMLElement | null>(
    opener ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null),
  );
  useEffect(() => {
    const target = returnFocusRef.current;
    return () => {
      if (target?.isConnected) target.focus();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (!isTopmostModalElement(dialogRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onChoose('cancel');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onChoose]);

  return (
    <div
      ref={dialogRef}
      aria-labelledby="close-confirm-heading"
      aria-modal="true"
      className="close-confirm-overlay"
      data-testid="close-confirm-dialog"
      onKeyDown={(event) => trapDialogTabKey(dialogRef.current, event.nativeEvent)}
      role="dialog"
    >
      <div className="close-confirm-frame">
        <header className="close-confirm-header">
          <h3 id="close-confirm-heading">关闭当前项目</h3>
          <p className="close-confirm-project" data-testid="close-confirm-project">
            {projectName}
          </p>
        </header>
        <p className="close-confirm-prompt" data-testid="close-confirm-prompt">
          {presentation.prompt}
        </p>
        <p
          className="close-confirm-recovery-notice"
          data-testid="close-confirm-recovery-notice"
        >
          {presentation.recoveryNotice}
        </p>
        <output className="close-confirm-status" data-testid="close-confirm-status">
          {status}
        </output>
        <div className="close-confirm-actions">
          <Button
            className="close-confirm-save task4-hit-target"
            data-task4-core="close-save"
            data-testid="close-confirm-save"
            disabled={busy || !presentation.saveEnabled}
            onClick={() => onChoose('save-and-close')}
            type="button"
          >
            保存后关闭
          </Button>
          <Button
            variant="danger"
            className="close-confirm-discard task4-hit-target"
            data-task4-core="close-discard"
            data-testid="close-confirm-discard"
            disabled={busy}
            onClick={() => onChoose('close-without-saving')}
            type="button"
          >
            不保存关闭
          </Button>
          <Button
            variant="secondary"
            className="close-confirm-cancel task4-hit-target"
            autoFocus
            data-task4-core="close-cancel"
            data-testid="close-confirm-cancel"
            disabled={busy}
            onClick={() => onChoose('cancel')}
            type="button"
          >
            取消
          </Button>
        </div>
        <p className="close-confirm-hint">
          仅关闭当前项目，应用窗口保持打开；点击窗口关闭按钮仍会走系统确认。
        </p>
      </div>
    </div>
  );
}
