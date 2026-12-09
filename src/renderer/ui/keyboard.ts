export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  return typeof HTMLElement !== 'undefined' && target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
}

export function isMenuOrModalKeyboardTarget(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element &&
    Boolean(target.closest('[role="menu"], [role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [inert]'));
}

export interface ImeKeyboardEvent {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export function isImeComposingEvent(event: ImeKeyboardEvent): boolean {
  // Chromium on Windows can report 229 even when isComposing is false.
  return Boolean(event.isComposing || event.keyCode === 229 ||
    event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229);
}
