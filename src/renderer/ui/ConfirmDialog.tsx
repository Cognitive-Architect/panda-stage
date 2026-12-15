import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button';
import {
  focusableDialogControls,
  trapDialogTabKey,
} from './dialogFocus';

export interface ConfirmDialogOptions {
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  status?: string;
  busy?: boolean;
}

export type ConfirmCancelReason = 'cancel' | 'escape' | 'superseded' | 'unmounted';

export type ConfirmDialogResult =
  | { confirmed: true; reason: 'confirm' }
  | { confirmed: false; reason: ConfirmCancelReason };

type ConfirmOutcome = 'confirm' | 'cancel' | 'escape';

interface PendingConfirm extends ConfirmDialogOptions {
  id: number;
  opener: HTMLElement | null;
  resolve(result: ConfirmDialogResult): void;
}

interface ConfirmStackEntry {
  id: number;
  overlay: HTMLDivElement;
  dialog: HTMLDivElement;
  returnFocus: HTMLElement | null;
}

const confirmStack: ConfirmStackEntry[] = [];
const confirmOwnedInert = new Set<HTMLElement>();

function isTopmostConfirm(entry: ConfirmStackEntry): boolean {
  return confirmStack[confirmStack.length - 1] === entry;
}

function syncConfirmInert(unmountingOverlay?: HTMLElement): void {
  if (unmountingOverlay && confirmOwnedInert.has(unmountingOverlay)) {
    unmountingOverlay.removeAttribute('inert');
    confirmOwnedInert.delete(unmountingOverlay);
  }
  for (const element of Array.from(confirmOwnedInert)) {
    if (!element.isConnected) confirmOwnedInert.delete(element);
  }
  const top = confirmStack[confirmStack.length - 1];
  if (!top) {
    for (const element of Array.from(confirmOwnedInert)) {
      element.removeAttribute('inert');
    }
    confirmOwnedInert.clear();
    return;
  }
  if (confirmOwnedInert.has(top.overlay)) {
    top.overlay.removeAttribute('inert');
    confirmOwnedInert.delete(top.overlay);
  }
  for (const child of Array.from(document.body.children)) {
    if (
      !(child instanceof HTMLElement) ||
      child === top.overlay ||
      child === unmountingOverlay
    ) {
      continue;
    }
    if (!child.hasAttribute('inert')) {
      child.setAttribute('inert', '');
      confirmOwnedInert.add(child);
    }
  }
}

function focusElementSafely(element: HTMLElement | null): boolean {
  if (!element || !element.isConnected) return false;
  if (element.closest('[inert], [hidden]')) return false;
  if ('disabled' in element && (element as HTMLButtonElement).disabled) return false;
  element.focus();
  return document.activeElement === element;
}

function focusDialogControl(container: HTMLElement | null): void {
  if (!container) return;
  const first = focusableDialogControls(container)[0];
  if (focusElementSafely(first ?? container)) return;
  container.focus?.();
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
  requestId,
  onSettle,
}: ConfirmDialogOptions & {
  opener: HTMLElement | null;
  requestId: number;
  onSettle(outcome: ConfirmOutcome): void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(opener);
  const settleRef = useRef(onSettle);
  settleRef.current = onSettle;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const overlay = overlayRef.current;
    const dialog = dialogRef.current;
    if (!overlay || !dialog) return undefined;
    const entry: ConfirmStackEntry = {
      id: requestId,
      overlay,
      dialog,
      returnFocus: returnFocusRef.current,
    };
    confirmStack.push(entry);
    syncConfirmInert();

    const initial = document.activeElement;
    if (!(initial instanceof Node) || !dialog.contains(initial)) {
      focusDialogControl(dialog);
      if (!(document.activeElement instanceof Node) || !dialog.contains(document.activeElement)) {
        dialog.focus();
      }
    }

    const onFocusIn = (event: FocusEvent): void => {
      if (!isTopmostConfirm(entry)) return;
      const target = event.target;
      if (target instanceof Node && dialog.contains(target)) return;
      focusDialogControl(dialog);
      if (!(document.activeElement instanceof Node) || !dialog.contains(document.activeElement)) {
        dialog.focus();
      }
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isTopmostConfirm(entry)) return;
      if (event.key === 'Tab') {
        trapDialogTabKey(dialog, event);
        event.stopPropagation();
        return;
      }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!busyRef.current) settleRef.current('escape');
    };

    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('keydown', onKeyDown, true);
      const index = confirmStack.indexOf(entry);
      if (index >= 0) confirmStack.splice(index, 1);
      for (const surviving of confirmStack) {
        if (surviving.returnFocus && overlay.contains(surviving.returnFocus)) {
          surviving.returnFocus = entry.returnFocus;
        }
      }
      syncConfirmInert(overlay);

      const remainingTop = confirmStack[confirmStack.length - 1];
      if (remainingTop) {
        if (
          document.activeElement instanceof Node &&
          remainingTop.dialog.contains(document.activeElement)
        ) {
          return;
        }
        if (
          entry.returnFocus &&
          remainingTop.dialog.contains(entry.returnFocus) &&
          focusElementSafely(entry.returnFocus)
        ) {
          return;
        }
        focusDialogControl(remainingTop.dialog);
        return;
      }
      if (focusElementSafely(entry.returnFocus)) return;
      const fallbackModal = Array.from(
        document.querySelectorAll<HTMLElement>('[aria-modal="true"]'),
      ).find((candidate) => !candidate.closest('[inert], [hidden]'));
      if (fallbackModal) focusDialogControl(fallbackModal);
    };
  }, [requestId]);

  return createPortal(
    <div className="ui-confirm-overlay" data-testid="confirm-dialog-overlay" ref={overlayRef}>
      <div
        aria-describedby={description ? descriptionId : undefined}
        aria-labelledby={titleId}
        aria-modal="true"
        className="ui-confirm-dialog"
        data-testid="confirm-dialog"
        onKeyDown={(event) => trapDialogTabKey(dialogRef.current, event.nativeEvent)}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <h3 id={titleId}>{title}</h3>
        {description ? <div className="ui-confirm-description" id={descriptionId}>{description}</div> : null}
        {status ? <output className="ui-confirm-status">{status}</output> : null}
        <div className="ui-confirm-actions">
          <Button
            autoFocus
            data-testid="confirm-dialog-cancel"
            disabled={busy}
            onClick={() => settleRef.current('cancel')}
            variant="secondary"
          >
            {cancelLabel}
          </Button>
          <Button
            data-testid="confirm-dialog-confirm"
            disabled={busy}
            onClick={() => settleRef.current('confirm')}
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
 *
 * A newer request supersedes the previous one (which settles as
 * `superseded`), and unmount settles any pending request as `unmounted`.
 * Each request settles at most once, outside React state updaters.
 */
export function useConfirmDialog(): {
  requestConfirm(options: ConfirmDialogOptions): Promise<boolean>;
  requestConfirmResult(options: ConfirmDialogOptions): Promise<ConfirmDialogResult>;
  confirmDialog: ReactNode;
} {
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const pendingRef = useRef<PendingConfirm | null>(null);
  const sequenceRef = useRef(0);

  const settle = useCallback((id: number, outcome: ConfirmOutcome): void => {
    const current = pendingRef.current;
    if (!current || current.id !== id) return;
    pendingRef.current = null;
    current.resolve(
      outcome === 'confirm'
        ? { confirmed: true, reason: 'confirm' }
        : { confirmed: false, reason: outcome },
    );
    setPending((previous) => (previous && previous.id === id ? null : previous));
  }, []);

  const requestConfirmResult = useCallback(
    (options: ConfirmDialogOptions): Promise<ConfirmDialogResult> =>
      new Promise<ConfirmDialogResult>((resolve) => {
        const previous = pendingRef.current;
        if (previous) {
          pendingRef.current = null;
          previous.resolve({ confirmed: false, reason: 'superseded' });
        }
        const id = sequenceRef.current + 1;
        sequenceRef.current = id;
        const entry: PendingConfirm = {
          ...options,
          id,
          opener: document.activeElement instanceof HTMLElement ? document.activeElement : null,
          resolve,
        };
        pendingRef.current = entry;
        setPending(entry);
      }),
    [],
  );

  const requestConfirm = useCallback(
    (options: ConfirmDialogOptions): Promise<boolean> =>
      requestConfirmResult(options).then((result) => result.confirmed),
    [requestConfirmResult],
  );

  useEffect(
    () => () => {
      const current = pendingRef.current;
      if (!current) return;
      pendingRef.current = null;
      current.resolve({ confirmed: false, reason: 'unmounted' });
    },
    [],
  );

  return {
    requestConfirm,
    requestConfirmResult,
    confirmDialog: pending ? (
      <ConfirmDialogView
        key={pending.id}
        {...pending}
        requestId={pending.id}
        onSettle={(outcome) => settle(pending.id, outcome)}
      />
    ) : null,
  };
}
