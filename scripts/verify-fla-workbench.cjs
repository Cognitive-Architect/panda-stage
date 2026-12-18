// R06-D1 (#1501) focused Electron check: the asset workspace enters the real FLA
// review for a real fixture, keeps inspection read-only, and cancels cleanly.
// Run after `pnpm build`:
//   electron scripts/verify-fla-workbench.cjs
// For Graphic character creation, set PANDA_R06_FLA_CHARACTER_SOURCE to
// tests/fixtures/fla-object-motion/R06-CHARACTER.fla. It adapts the OM-2D
// fixture to two static stage occurrences and two independently editable parts.
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-d1');
const projectRoot = path.join(acceptance, 'fla.pandastage');
const profile = path.join(acceptance, 'profile');
const characterSource = process.env.PANDA_R06_FLA_CHARACTER_SOURCE;
const flaPath = characterSource ? path.resolve(characterSource) : path.join(root, 'tests/fixtures/fla-dynamic-mask/MASK.fla');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 FLA';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });

const originalShow = dialog.showOpenDialog;
const originalMessage = dialog.showMessageBox;
dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
dialog.showOpenDialog = async (first, second) => {
  const options = second ?? first ?? {};
  const wantsFla = (options.filters ?? []).some(filter => (filter.extensions ?? []).includes('fla'));
  return wantsFla ? { canceled: false, filePaths: [flaPath] } : { canceled: false, filePaths: [projectRoot] };
};
require(path.join(root, 'dist-electron/main/index.js'));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = fn => win.webContents.executeJavaScript(`(${fn})()`, true);

async function waitFor(fn, label, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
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

async function verifyGraphicCharacter() {
  const before = await state();
  const open = async () => {
    await js(() => document.querySelector('[data-testid="resource-activity-tabs"] button[data-activity="characters"]').click());
    await js(() => document.querySelector('[data-testid="resource-primary-action"]').click());
    await waitFor(() => Boolean(document.querySelector('[data-testid="character-create-fla-import"]')), 'character import entry');
    await js(() => document.querySelector('[data-testid="character-create-fla-import"]').click());
    await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-import-dialog"]')), 'character import dialog');
    await waitFor(() => {
      const target = document.querySelector('[data-testid="fla-character-import-target"][data-candidate-mode="graphic"]:enabled');
      if (!target) return Boolean(document.querySelector('[data-testid="fla-character-import-graphic-preview"]'));
      target.click();
      return true;
    }, 'real Graphic occurrence candidate').catch(async error => {
      const observed = await js(() => ({
        title: document.querySelector('[data-testid="fla-character-import-title"]')?.textContent,
        status: document.querySelector('[data-testid="fla-character-import-status"]')?.textContent,
        candidates: [...document.querySelectorAll('[data-testid="fla-character-import-target"]')].map(node => node.dataset.candidateMode),
      }));
      throw new Error(`${error.message}. Dialog: ${JSON.stringify(observed)}`, { cause: error });
    });
    await waitFor(() => document.querySelector('[data-testid="fla-character-import-graphic-preview"]')?.naturalWidth > 0, 'Graphic occurrence preview');
    const choice = await js(() => ({
      candidates: document.querySelectorAll('[data-testid="fla-character-import-target"][data-candidate-mode="graphic"]').length,
      selected: Boolean(document.querySelector('[data-testid="fla-character-import-target"][data-candidate-mode="graphic"][aria-pressed="true"]')),
    }));
    if (choice.candidates > 1) assert.equal(choice.selected, true, 'the explicitly selected Graphic owns the preview');
    await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-import-create"]:enabled')), 'Graphic create command');
  };
  await open();
  assert.deepEqual(await state(), before, 'browsing and previewing occurrences is read-only');
  await js(() => document.querySelector('[data-testid="fla-character-import-cancel"]').click());
  await waitFor(() => !document.querySelector('[data-testid="fla-character-import-dialog"]'), 'character import cancelled');
  assert.deepEqual(await state(), before, 'cancelling Graphic character import does not commit');
  await open();
  await js(() => document.querySelector('[data-testid="fla-character-import-create"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="adaptive-parts-assembly-workbench"]')), 'import hands off to adaptive assembly', 240).catch(async error => {
    const observed = await js(() => ({
      status: document.querySelector('[data-testid="fla-character-import-status"]')?.textContent,
      visible: [...document.querySelectorAll('[data-testid]')].filter(node =>
        /character-(float|detail)|adaptive-parts/.test(node.dataset.testid) && node.getClientRects().length).map(node => node.dataset.testid).slice(0, 18),
    }));
    fs.writeFileSync(path.join(acceptance, 'character-import-result.png'), (await win.webContents.capturePage()).toPNG());
    throw new Error(`${error.message}. Project: ${JSON.stringify(await state())}. Dialog: ${JSON.stringify(observed)}`, { cause: error });
  });
  const parts = await js(() => document.querySelectorAll('[data-testid="adaptive-parts-assembly-row"]').length);
  assert(parts >= 2, 'the created adaptive character has multiple editable parts');
  const after = await state();
  assert.equal(Number(after.revision), Number(before.revision) + 2, 'the Graphic and the adaptive character are each recorded');
  assert.equal(Number(after.undo), Number(before.undo) + 2);
  fs.writeFileSync(path.join(acceptance, 'character-import-result.png'), (await win.webContents.capturePage()).toPNG());
  console.log('Graphic occurrence preview, cancel, creation and adaptive assembly passed:', JSON.stringify({ parts, before, after }));
  if (path.basename(flaPath) === 'R06-CHARACTER.fla') await verifyCanvasArmDraft();
}

async function verifyCanvasArmDraft() {
  await js(() => document.querySelector('[data-testid="adaptive-parts-join-current-shot"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-arm-chain"]')), 'imported character arm controls');
  await js(() => {
    const controls = document.querySelector('[data-testid="character-arm-chain"]');
    controls.open = true;
    [...controls.querySelectorAll('button')].find(button => button.textContent === '在画布装配').click();
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-arm-assembly"]')), 'arm draft on the canvas');
  const chosenPart = await js(() => {
    const controls = document.querySelector('[data-testid="character-arm-chain"]');
    controls.querySelector('details').open = true;
    const part = controls.querySelector('fieldset select');
    part.value = [...part.options].find(option => option.value && !option.disabled).value;
    part.dispatchEvent(new Event('change', { bubbles: true }));
    return part.value;
  });
  assert(chosenPart, 'a part is picked before opening the dialog');
  const before = await state();
  const point = await js(() => {
    const bounds = document.querySelector('[data-testid="workbench-file-menu"]').getBoundingClientRect();
    return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
  });
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  await waitFor(() => [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === '新建项目…'), 'File menu');
  await js(() => [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === '新建项目…').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="new-project-dialog"]')), 'new project over arm draft');
  const escape = () => ['keyDown', 'keyUp'].forEach(type => win.webContents.sendInputEvent({ type, keyCode: 'Escape' }));
  escape();
  await waitFor(() => !document.querySelector('[data-testid="new-project-dialog"]'), 'new project cancelled');
  assert(await js(() => Boolean(document.querySelector('[data-testid="character-arm-assembly"]'))), 'the canvas arm draft stays open');
  assert.equal(await js(() => document.querySelector('[data-testid="character-arm-chain"] fieldset select').value), chosenPart);
  assert.deepEqual(await state(), before, 'the arm draft and dialog do not write the project');
  escape();
  await waitFor(() => !document.querySelector('[data-testid="character-arm-assembly"]'), 'plain Escape closes the arm draft');
  console.log('The canvas arm draft survives the new project dialog and still cancels with plain Escape');
}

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
  if (characterSource) {
    await verifyGraphicCharacter();
    return;
  }
  await js(() => { document.querySelector('[data-testid="resource-activity-tabs"] button[data-activity="assets"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="resource-asset-import-menu"]')), 'asset workspace');
  await delay(300);
  const before = await state();
  const assetsBefore = new Set(fs.readdirSync(path.join(projectRoot, 'assets')));

  await js(() => document.querySelector('[data-testid="resource-asset-import-menu"]').dispatchEvent(
    new window.PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }),
  ));
  await waitFor(() => Boolean(document.querySelector('[data-testid="resource-asset-import-fla"]')), 'FLA import menu item');
  await js(() => document.querySelector('[data-testid="resource-asset-import-fla"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-review-session"]')), 'FLA review');
  await waitFor(() => [...document.querySelectorAll('[data-testid^="fla-snapshot-candidate-"]')]
    .some(node => !node.dataset.testid.startsWith('fla-snapshot-candidate-group-')), 'FLA candidates');
  const review = await js(() => ({
    assetsTab: Boolean(document.querySelector('[data-testid="fla-review-assets-tab"]')),
    graphicTab: Boolean(document.querySelector('[data-testid="fla-review-graphic-tab"]')),
    search: Boolean(document.querySelector('[data-testid="fla-c03-search"]')),
    multiSelect: Boolean(document.querySelector('[data-testid="fla-c03-candidate-grid"] input[type="checkbox"]')),
    targetCount: document.querySelector('[data-testid="fla-c03-target-count"]')?.textContent
      ?? document.querySelector('[data-testid="fla-snapshot-target-count"]')?.textContent
      ?? null,
    candidates: [...document.querySelectorAll('[data-testid^="fla-snapshot-candidate-"]')]
      .filter(node => !node.dataset.testid.startsWith('fla-snapshot-candidate-group-')).length,
    summary: (document.querySelector('[data-testid="fla-snapshot-catalog-summary"]')?.textContent ?? '').trim(),
  }));
  assert.equal(review.assetsTab, true, 'the review opens on the asset tab');
  assert.equal(review.graphicTab, true, 'the Graphic tab stays available');
  assert.equal(review.search, true, 'the review keeps the catalog search');
  assert.equal(review.multiSelect, true, 'the review keeps batch/multi selection');
  assert(review.candidates > 0, 'the real fixture yields review candidates');

  const retainedSelection = await js(() => {
    const card = document.querySelector('[data-testid="fla-c03-candidate-grid"] [data-candidate-kind="snapshot"][data-selectable="true"]');
    const checkbox = card?.querySelector('input[type="checkbox"]');
    if (!checkbox || checkbox.disabled) return null;
    if (!checkbox.checked) checkbox.click();
    return card.dataset.candidateIdentity;
  });
  assert(retainedSelection, 'a real candidate can be checked before filtering');

  // Catalog search filters the real candidate list and restores it when cleared.
  const searched = await js(() => {
    const input = document.querySelector('[data-testid="fla-c03-search"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'zzz-no-such-symbol');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return true;
  });
  assert.equal(searched, true, 'the catalog search accepts text');
  await delay(600);
  const filtered = await js(() => ({
    candidates: [...document.querySelectorAll('[data-testid^="fla-snapshot-candidate-"]')]
      .filter(node => !node.dataset.testid.startsWith('fla-snapshot-candidate-group-')
        && node.getBoundingClientRect().height > 0).length,
    empty: Boolean(document.querySelector('[data-testid="fla-c03-empty-state"]')),
    searchValue: document.querySelector('[data-testid="fla-c03-search"]')?.value ?? null,
  }));
  assert.equal(filtered.candidates, 0, 'a nonsense query hides every visible candidate: ' + JSON.stringify(filtered));
  assert.equal(filtered.empty, true, 'the filtered-out catalog explains itself');
  assert.equal(filtered.searchValue, 'zzz-no-such-symbol', 'the catalog search keeps the typed query');
  await js(() => {
    const input = document.querySelector('[data-testid="fla-c03-search"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return true;
  });
  await delay(600);
  const restored = await js(() => [...document.querySelectorAll('[data-testid^="fla-snapshot-candidate-"]')]
    .filter(node => !node.dataset.testid.startsWith('fla-snapshot-candidate-group-')).length);
  assert.equal(restored, review.candidates, 'clearing the search restores the real candidate list');
  assert(await win.webContents.executeJavaScript(`[...document.querySelectorAll('[data-testid="fla-c03-candidate-grid"] [data-candidate-identity]')]
    .some(card => card.dataset.candidateIdentity === ${JSON.stringify(retainedSelection)} &&
      card.querySelector('input[type="checkbox"]')?.checked)`), 'selection survives a search with no results');

  await win.webContents.executeJavaScript(`[...document.querySelectorAll('[data-testid="fla-c03-candidate-grid"] [data-candidate-identity]')]
    .find(card => card.dataset.candidateIdentity === ${JSON.stringify(retainedSelection)})
    .querySelector('input[type="checkbox"]').click()`);

  const selected = await js(() => {
    const candidate = [...document.querySelectorAll('[data-testid^="fla-snapshot-candidate-"]')]
      .find(node => !node.dataset.testid.startsWith('fla-snapshot-candidate-group-'));
    if (!candidate) return null;
    candidate.click();
    return { testid: candidate.dataset.testid, tag: candidate.tagName, height: Math.round(candidate.getBoundingClientRect().height) };
  });
  assert(selected !== null, 'a candidate can be selected for review');
  await delay(1200);
  const preview = await js(() => ({
    status: (document.querySelector('[data-testid="fla-snapshot-preview-status"]')?.textContent ?? '').trim(),
    image: Boolean(document.querySelector('[data-testid="fla-snapshot-preview-image"]')),
    focused: (document.querySelector('[data-testid="fla-c03-focused-label"]')?.textContent ?? '').trim(),
  }));
  assert(preview.status.length > 0 || preview.image || preview.focused.length > 0,
    'selecting a candidate drives the shared preview');
  assert.deepEqual(await state(), before, 'reviewing an FLA does not write the project');

  const importEnabled = await js(() => {
    const button = document.querySelector('[data-testid="fla-single-import"]');
    return button ? !button.disabled : null;
  });
  assert.equal(importEnabled, true, 'the selected real candidate can be imported');
  await js(() => { document.querySelector('[data-testid="fla-single-import"]')?.click(); return true; });
  await waitFor(() => document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision === '1', 'FLA asset commit revision');
  const assetsAfter = new Set(fs.readdirSync(path.join(projectRoot, 'assets')));
  const newAssetFiles = [...assetsAfter].filter(name => !assetsBefore.has(name));
  assert(newAssetFiles.length > 0, 'the commit writes a new asset file into the project');
  const committed = await js(() => ({
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
    undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
    reviewOpen: Boolean(document.querySelector('[data-testid="fla-review-session"]')),
    imported: document.body.innerText.includes('已导入'),
  }));
  assert.equal(committed.dirty, 'saved', 'the FLA commit persists the project');
  assert.equal(committed.imported, true, 'the imported candidate reports a real result');
  assert.equal(committed.reviewOpen, true, 'the review stays open for further candidates');
  fs.writeFileSync(path.join(acceptance, 'fla-review.json'), JSON.stringify({ review, preview, before, committed, newAssetFiles }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'fla-review.png'), (await win.webContents.capturePage()).toPNG());

  // Batch selection is always available and does not itself import.
  const bulk = await js(() => {
    const selectSupported = document.querySelector('[data-testid="fla-c03-select-current-results"]');
    if (!(selectSupported instanceof window.HTMLButtonElement) || selectSupported.disabled) return false;
    selectSupported.click();
    return true;
  });
  assert.equal(bulk, true, 'the current eligible results can be selected directly');
  await waitFor(() => document.querySelector('[data-testid="fla-unified-import-selected-count"]') !== null, 'batch selection');
  assert.equal((await state()).revision, committed.revision, 'selecting results does not write the project');
  const selectedCount = await js(() => (document.querySelector('[data-testid="fla-unified-import-selected-count"]')?.textContent ?? '').trim());
  const batchStarted = await js(() => {
    const importButton = document.querySelector('[data-testid="fla-unified-import"]');
    if (!importButton || importButton.disabled) return false;
    importButton.click();
    return true;
  });
  assert.equal(batchStarted, true, 'multi-select exposes an enabled batch import: ' + selectedCount);
  // An unchecked result is resolved before its formal write. Multiple
  // successful snapshots can advance the Project before the batch settles.
  await waitFor(() => !document.querySelector('[data-testid="fla-c03-import-overlay"]') &&
    Boolean(document.querySelector('[data-testid="fla-unified-import-receipt"]')), 'FLA batch receipt');
  const assetsAfterBatch = new Set(fs.readdirSync(path.join(projectRoot, 'assets')));
  const batchAssetFiles = [...assetsAfterBatch].filter(name => !assetsAfter.has(name));
  assert(batchAssetFiles.length > 0, 'the batch commit writes further asset files');
  const batch = await js(() => ({
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    counts: (document.querySelector('[data-testid="fla-unified-import-counts"]')?.textContent ?? '').trim(),
    receipt: Boolean(document.querySelector('[data-testid="fla-unified-import-receipt"]')),
    importedSnapshots: document.querySelectorAll('[data-testid="fla-unified-import-items"] [data-kind="snapshot"][data-status="imported"]').length,
  }));
  assert.equal(batch.receipt, true, 'the batch import reports a receipt');
  assert.equal(batch.importedSnapshots, batchAssetFiles.length, 'each newly imported snapshot has a persisted file');
  assert.equal(Number(batch.revision), Number(committed.revision) + batch.importedSnapshots,
    'only successful snapshots advance the formal revision');
  fs.writeFileSync(path.join(acceptance, 'fla-batch.json'), JSON.stringify({ bulk, selectedCount, batch, batchAssetFiles }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'fla-batch.png'), (await win.webContents.capturePage()).toPNG());

  await js(() => { document.querySelector('[data-testid="fla-review-cancel"]')?.click(); return true; });
  await waitFor(() => !document.querySelector('[data-testid="fla-review-session"]'), 'review closed');
  assert.equal(await js(() => document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null), batch.revision,
    'closing the review keeps every committed asset');
  console.log('R06 FLA check:', JSON.stringify({ review, preview, before, committed, batch }));
  console.log('R06-D1 FLA review enters, previews, commits one asset and one batch, then closes cleanly');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  dialog.showMessageBox = originalMessage;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  dialog.showMessageBox = originalMessage;
  setTimeout(() => app.exit(1), 200);
});
