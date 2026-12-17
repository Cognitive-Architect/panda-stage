'use strict';

const visibleFlaImportActions = `[...document.querySelectorAll(
  '[data-testid="fla-unified-import"]:enabled, [data-testid="fla-single-import"]:enabled, [data-testid="fla-frame-sequence-import-single"]:enabled'
)].filter(button => button.checkVisibility({ visibilityProperty: true }) &&
  button.getAttribute('aria-disabled') !== 'true' && !button.closest('[inert]'))`;

module.exports = { visibleFlaImportActions };
