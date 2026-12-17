'use strict';

// Radix opens these production menus on pointerdown, not on HTMLElement.click().
async function openMenu(windowHandle, triggerSelector, itemSelector, triggerText) {
  const contents = windowHandle.webContents;
  const opened = await contents.executeJavaScript(`(() => {
    const trigger = [...document.querySelectorAll(${JSON.stringify(triggerSelector)})].find(node =>
      ${JSON.stringify(triggerText)} === undefined || node.textContent.trim() === ${JSON.stringify(triggerText)});

    if (!trigger?.checkVisibility({ visibilityProperty: true }) ||
        trigger.disabled || trigger.getAttribute('aria-disabled') === 'true') return false;
    if (trigger.getAttribute('aria-expanded') !== 'true') {
      trigger.dispatchEvent(new window.PointerEvent('pointerdown', {
        bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true,
      }));
    }
    return true;
  })()`);
  if (!opened) throw new Error('Verification menu trigger is unavailable: ' + triggerSelector);

  for (let attempt = 0; attempt < 80; attempt += 1) {
    const selected = await contents.executeJavaScript(`(() => {
      const item = document.querySelector(${JSON.stringify(itemSelector)});
      if (!item?.checkVisibility({ visibilityProperty: true }) ||
          item.getAttribute('aria-disabled') === 'true') return false;
      item.click();
      return true;
    })()`);
    if (selected) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Verification menu item is unavailable: ' + itemSelector);
}

const openProjectCenter = windowHandle => openMenu(
  windowHandle, '[data-testid="workbench-file-menu"]', '[role="menuitem"][data-testid="quick-action-home"]',
);
const openFlaImport = windowHandle => openMenu(
  windowHandle, '[data-testid="resource-asset-import-menu"]', '[role="menuitem"][data-testid="resource-asset-import-fla"]',
);
const openProductPreview = windowHandle => openMenu(
  windowHandle, '[data-testid="workbench-command-bar"] button',
  '[role="menuitem"][data-testid="quick-action-preview"]', '视图',
);
module.exports = { openProjectCenter, openFlaImport, openProductPreview };
