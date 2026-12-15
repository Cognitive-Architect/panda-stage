import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button';
import { trapDialogTabKey } from './dialogFocus';

export interface ConfirmDialogOptions {
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  status?: string;
  busy?: boolean;
}

interface PendingConfirm extends ConfirmDialogOptions {
  opener: HTMLElement | null;
  resolve(confirmed: boolean): void;
}

function ConfirmDialogView({
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  status,
  busy = false,
  opener,
  onSettle,
}: ConfirmDialogOptions & {
  opener: HTMLElement | null;
  onSettle(confirmed: boolean): void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(opener);

  useEffect(() => {
    const target = returnFocusRef.current;
    return () => {
      if (target?.isConnected) target.focus();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onSettle(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onSettle]);

  return createPortal(
    <div className="ui-confirm-overlay" data-testid="confirm-dialog-overlay">
      <div
        aria-describedby={description ? descriptionId : undefined}
        aria-labelledby={titleId}
        aria-modal="true"
        className="ui-confirm-dialog"
        data-testid="confirm-dialog"
        onKeyDown={(event) => trapDialogTabKey(dialogRef.current, event.nativeEvent)}
        ref={dialogRef}
        role="dialog"
      >
        <h3 id={titleId}>{title}</h3>
        {description ? <div className="ui-confirm-description" id={descriptionId}>{description}</div> : null}
        {status ? <output className="ui-confirm-status">{status}</output> : null}
        <div className="ui-confirm-actions">
          <Button
            autoFocus
            data-testid="confirm-dialog-cancel"
            disabled={busy}
            onClick={() => onSettle(false)}
            variant="secondary"
          >
            {cancelLabel}
          </Button>
          <Button
            data-testid="confirm-dialog-confirm"
            disabled={busy}
            onClick={() => onSettle(true)}
            variant={danger ? 'danger' : 'primary'}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * One shared async confirmation for ordinary in-app business actions. The
 * caller keeps its own project instance/object checks after awaiting, while
 * this hook only owns consistent modal presentation, focus and Escape.
 */
export function useConfirmDialog(): {
  requestConfirm(options: ConfirmDialogOptions): Promise<boolean>;
  confirmDialog: ReactNode;
} {
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const requestConfirm = useCallback((options: ConfirmDialogOptions): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      setPending({
        ...options,
        opener: document.activeElement instanceof HTMLElement ? document.activeElement : null,
        resolve,
      });
    }), []);

  const onSettle = useCallback((confirmed: boolean): void => {
    setPending((current) => {
      if (current) current.resolve(confirmed);
      return null;
    });
  }, []);

  return {
    requestConfirm,
    confirmDialog: pending ? (
      <ConfirmDialogView
        {...pending}
        onSettle={onSettle}
      />
    ) : null,
  };
}
