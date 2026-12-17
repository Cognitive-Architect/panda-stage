'use strict';

// Self-contained so verifiers can either execute this in one IPC call or run it
// in their existing renderer script (for example, to mark the exact item click).
async function openVerificationMenu(triggerSelector, itemSelector, triggerText, beforeSelect) {
  const trigger = [...globalThis.document.querySelectorAll(triggerSelector)].find(node =>
    triggerText === undefined || node.textContent.trim() === triggerText);
  if (!trigger?.checkVisibility({ visibilityProperty: true }) ||
      trigger.disabled || trigger.getAttribute('aria-disabled') === 'true') {
    throw new Error('Verification menu trigger is unavailable: ' + triggerSelector);
  }
  if (trigger.getAttribute('aria-expanded') !== 'true') {
    trigger.dispatchEvent(new globalThis.PointerEvent('pointerdown', {
      bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true,
    }));
  }
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const item = globalThis.document.querySelector(itemSelector);
    if (item?.checkVisibility({ visibilityProperty: true }) &&
        item.getAttribute('aria-disabled') !== 'true') {
      beforeSelect?.();
      item.click();
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Verification menu item is unavailable: ' + itemSelector);
}

const openFlaImportInRenderer = `(${openVerificationMenu.toString()}).bind(null,
  '[data-testid="resource-asset-import-menu"]', '[role="menuitem"][data-testid="resource-asset-import-fla"]', undefined)`;

const openMenu = (windowHandle, triggerSelector, itemSelector, triggerText) =>
  windowHandle.webContents.executeJavaScript(
    `(${openVerificationMenu.toString()})(${JSON.stringify(triggerSelector)}, ${JSON.stringify(itemSelector)}, ${JSON.stringify(triggerText)})`,
  );

const openProjectCenter = windowHandle => openMenu(
  windowHandle, '[data-testid="workbench-file-menu"]', '[role="menuitem"][data-testid="quick-action-home"]',
);
const closeCurrentProject = windowHandle => openMenu(
  windowHandle, '[data-testid="workbench-file-menu"]', '[role="menuitem"][data-testid="quick-action-close"]',
);
const openFlaImport = windowHandle =>
  windowHandle.webContents.executeJavaScript(`${openFlaImportInRenderer}()`);
const removeInspectorObject = windowHandle => openMenu(
  windowHandle, '[data-testid="right-inspector-object-menu-trigger"]', '[role="menu"][data-state="open"] [role="menuitem"][data-danger="true"]',
);
const openProductPreview = windowHandle => openMenu(
  windowHandle, '[data-testid="workbench-command-bar"] button',
  '[role="menuitem"][data-testid="quick-action-preview"]', '视图',
);
const selectProductPreviewProjectRange = windowHandle =>
  windowHandle.webContents.executeJavaScript(`(() => {
    const tabs = globalThis.document.querySelectorAll('[data-testid="product-preview-range"] [role="tab"]:enabled');
    const tab = [...tabs].find(button => button.textContent.trim() === '整个项目');
    if (!tab) throw new Error('Entire Project preview range is unavailable.');
    if (tab.getAttribute('aria-selected') !== 'true') tab.click();
  })()`);
module.exports = { openProjectCenter, closeCurrentProject, removeInspectorObject, openFlaImport, openProductPreview, selectProductPreviewProjectRange, openFlaImportInRenderer };
