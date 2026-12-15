const DIALOG_FOCUSABLE_SELECTOR = [
  'button:not(:disabled)',
  '[href]',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'summary',
  '[tabindex]:not([tabindex="-1"]):not(:disabled)',
].join(', ');

function dialogFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR),
  ).filter((element) =>
    !element.closest('[hidden], [inert]') &&
    (element.tagName === 'SUMMARY' ||
      !element.closest('details:not([open])')),
  );
}

/**
 * Keeps keyboard focus inside an open modal dialog. Only Tab is handled here;
 * Escape remains owned by the dialog's explicit cancel/busy contract.
 */
export function trapDialogTabKey(
  container: HTMLElement | null,
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
): void {
  if (event.key !== 'Tab' || !container) return;
  const focusable = dialogFocusableElements(container);
  if (focusable.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  const active = document.activeElement;
  const outside = !(active instanceof Node) || !container.contains(active);
  if (event.shiftKey && (active === first || outside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || outside)) {
    event.preventDefault();
    first.focus();
  }
}
