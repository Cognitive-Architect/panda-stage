// R06-C (#1500) focused Electron check: the desktop character detail host exposes
// the existing expression and mouth workflows without extra project writes.
// Run after `pnpm build`:
//   electron scripts/verify-character-editing.cjs
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-character');
const projectRoot = path.join(acceptance, 'character.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Character';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });

const originalShow = dialog.showOpenDialog;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectRoot] });
require(path.join(root, 'dist-electron/main/index.js'));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = fn => win.webContents.executeJavaScript(`(${fn})()`, true);

async function waitFor(fn, label) {
  for (let index = 0; index < 150; index += 1) {
    try {
      const value = await js(fn);
      if (value) return value;
    } catch {
      // A renderer navigation may replace the execution context between polls.
    }
    await delay(100);
  }
  throw new Error('Wait expired: ' + label);
}

const state = () => js(() => ({
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
  undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
}));

async function run() {
  await app.whenReady();
  for (let index = 0; index < 100 && !win; index += 1) {
    win = BrowserWindow.getAllWindows()[0];
    if (!win) await delay();
  }
  await delay(2500);
  win.setSize(1440, 900);
  win.show();
  win.focus();
  await delay(400);

  await js(() => { document.querySelector('[data-testid="open-project"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]')), 'editor');
  await delay(500);
  await js(() => { document.querySelector('[data-testid="resource-activity-tabs"] button[data-activity="characters"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-manager"]')), 'character workspace');
  await delay(400);
  const before = await state();

  assert.equal(await js(() => {
    const button = [...document.querySelectorAll('[data-testid="character-list-view"] button[data-character-id]')]
      .find(node => node.textContent.trim().startsWith('Panda'));
    button?.click();
    if (button?.getAttribute('aria-pressed') !== 'true') {
      // The initial fixture already selects Panda. A click must keep the library open.
      return false;
    }
    if (document.querySelector('[data-testid="character-float-detail"]')) {
      throw new Error('A single click opened character detail');
    }
    button.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    return Boolean(button);
  }), true, 'a single click selects the character and leaves the library open');
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-float-detail"]')), 'character detail');
  await delay(500);

  const detail = await js(() => ({
    tabs: [...document.querySelectorAll('[data-testid="character-float-detail"] button')]
      .map(node => node.textContent.trim()).filter(Boolean).slice(0, 12),
    mouthSettings: Boolean(document.querySelector('[data-testid="mouth-pose-settings"]')),
    mouthPicker: Boolean(document.querySelector('[data-testid="character-detail-mouth-visual-picker"]')),
    placeCurrentShot: Boolean(document.querySelector('[data-testid="character-detail-place-current-shot"]')),
  }));
  assert.equal(detail.mouthSettings, true, 'the detail host exposes mouth pose settings');
  assert.equal(detail.mouthPicker, true, 'the detail host exposes the mouth resource picker');
  assert.equal(detail.placeCurrentShot, true, 'the detail host keeps the place-in-shot entry');

  await js(() => {
    const tab = [...document.querySelectorAll('[data-testid="character-float-detail"] button')]
      .find(node => node.textContent.trim() === '表情');
    tab?.click();
    return Boolean(tab);
  });
  await waitFor(() => document.querySelectorAll('[data-testid^="expression-preview-"]').length === 2, 'expression list');
  const expressions = await js(() => ({
    previews: [...document.querySelectorAll('[data-testid^="expression-preview-"]')].length,
    defaultActions: [...document.querySelectorAll('[data-testid^="expression-default-"]')].length,
    addTrigger: Boolean(document.querySelector('[data-testid="expression-add-trigger"]')),
    names: [...document.querySelectorAll('[data-testid="character-float-detail"]')].length,
  }));
  assert.equal(expressions.previews, 2, 'both real expressions are listed');
  assert.equal(expressions.defaultActions, 1, 'the non-default expression exposes the set-default action');
  const firstPreview = await js(() => {
    const button = document.querySelector('[data-testid^="expression-preview-"]');
    if (!button) return false;
    button.click();
    return true;
  });
  assert.equal(firstPreview, true, 'an expression preview can be opened');
  await delay(600);
  assert.deepEqual(await state(), before, 'previewing an expression does not write the project or history');

  await js(() => {
    const button = document.querySelector('[data-testid^="expression-edit-"]');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid^="expression-apply-"]')), 'expression edit form');
  const typed = await js(() => {
    const input = document.querySelector('[data-testid^="expression-name-"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'R06 Expression Renamed');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return true;
  });
  await delay(300);
  await js(() => {
    const button = document.querySelector('[data-testid^="expression-apply-"]');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision === '1', 'expression apply revision');
  await delay(400);
  const applied = await js(() => ({
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
    undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
    renamed: document.body.innerText.includes('R06 Expression Renamed'),
  }));
  assert.equal(applied.undo, '1', 'applying one expression edit is exactly one History entry');
  assert.equal(applied.dirty, 'dirty');
  assert.equal(applied.renamed, true, 'the applied expression name is visible in the detail');
  fs.writeFileSync(path.join(acceptance, 'character-detail.json'), JSON.stringify({ detail, expressions, before, typed, applied }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'character-detail.png'), (await win.webContents.capturePage()).toPNG());
  await js(() => { document.querySelector('[aria-label="撤销"]')?.click(); return true; });
  await delay(500);
  const undone = await js(() => ({
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    renamed: document.body.innerText.includes('R06 Expression Renamed'),
  }));
  assert.equal(undone.renamed, false, 'Undo removes the applied expression rename');

  // Mouth resource binding: swap the 张嘴图 through the real picker dialog.
  const beforeSwap = await state();
  await js(() => {
    document.querySelector('[data-testid="character-detail-mouth-visual-picker-change-action"]')?.click();
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-resource-swap-dialog"]')), 'mouth swap dialog');
  const swap = await js(() => ({
    dialog: Boolean(document.querySelector('[data-testid="character-resource-swap-dialog"]')),
    imageTab: Boolean(document.querySelector('[data-testid="character-swap-tab-image"]')),
    candidates: document.querySelectorAll('[data-testid^="character-swap-candidate-image-"]').length,
  }));
  assert.equal(swap.dialog, true, 'the mouth picker opens the real resource swap dialog');
  assert(swap.candidates > 0, 'the swap dialog lists real image candidates');
  const picked = await js(() => {
    const candidate = document.querySelector('[data-testid^="character-swap-candidate-image-"]');
    candidate?.click();
    return Boolean(candidate);
  });
  assert.equal(picked, true, 'a mouth image candidate can be selected');
  await delay(300);
  await js(() => { document.querySelector('[data-testid="character-swap-confirm"]')?.click(); return true; });
  const expectedRevision = String(Number(beforeSwap.revision) + 1);
  await delay(1200);
  await win.webContents.executeJavaScript(
    `document.body.dataset.r06ExpectedRevision = ${JSON.stringify(expectedRevision)}; true`,
  );
  await waitFor(() => document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision === document.body.dataset.r06ExpectedRevision, 'mouth binding revision');
  const afterSwap = await js(() => ({
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
    dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
    selected: (document.querySelector('[data-testid="character-detail-mouth-visual-picker-selected"]')?.textContent ?? '').trim(),
    dialogClosed: !document.querySelector('[data-testid="character-resource-swap-dialog"]'),
  }));
  assert.equal(afterSwap.undo, String(Number(beforeSwap.undo) + 1), 'binding a mouth image is exactly one History entry');
  assert.equal(afterSwap.dialogClosed, true, 'confirming the swap closes the dialog');
  fs.writeFileSync(path.join(acceptance, 'character-mouth.json'), JSON.stringify({ beforeSwap, swap, afterSwap }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'character-mouth.png'), (await win.webContents.capturePage()).toPNG());
  console.log('R06 character check:', JSON.stringify({ detail, expressions, before, typed, applied, undone, swap, afterSwap }));
  console.log('R06-C expression edit and mouth resource binding are real, undoable single edits');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
