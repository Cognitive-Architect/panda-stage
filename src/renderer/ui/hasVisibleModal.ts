export function hasVisibleModal(): boolean {
  return Array.from(document.querySelectorAll('[aria-modal="true"], dialog[open]')).some(
    modal => !modal.closest('[inert], [hidden]') && modal.getClientRects().length > 0 &&
      window.getComputedStyle(modal).visibility === 'visible',
  );
}
