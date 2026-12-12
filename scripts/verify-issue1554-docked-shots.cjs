// Run after pnpm build: pnpm exec electron scripts/verify-issue1554-docked-shots.cjs
// Real production Main/preload/EditorShell/Dockview. Native pointer/key input,
// real asset reads, formal Shot commands, History and saved project assertions.
// Only thumbnail error is deliberately fault-injected (canvas encoder failure).
/* global document, window, MutationObserver, HTMLCanvasElement, HTMLInputElement, DataTransfer, DragEvent, KeyboardEvent, getComputedStyle */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');
const root = path.resolve(__dirname, '..');
const base = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/issue1554-docked-shots');
fs.mkdirSync(base, { recursive: true });
const runRoot = fs.mkdtempSync(path.join(base, 'run-'));
const projectRoot = path.join(runRoot, 'shots.pandastage');
const sourceRoot = path.join(runRoot, 'source.pandastage');
fs.mkdirSync(projectRoot);
fs.mkdirSync(sourceRoot);
process.env.VITE_DEV_SERVER_URL = '';
app.setPath('userData', path.join(runRoot, 'profile'));
const { migrateProject, ShotService, CharacterService, LayerService, ProjectSchema } = require('../dist-electron/domain');
const service = new ShotService();
const characterService = new CharacterService();
const layerService = new LayerService();
let project = migrateProject(require('../demo-project/project-v1.example.json'));
project.name = 'S01-FIX actual desktop shots';
project.assets = project.assets.map(asset => ({ ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
const firstId = project.shots[0].id;
const firstCharLayerId = project.shots[0].layers[1].id;
const cameraOverrideId = randomUUID();
const partId = randomUUID();
const sharedActionId = randomUUID();
const privateActionId = randomUUID();
project.shots[0].name = '真实合成与故障反馈';
// Shot A has a real hybrid camera override at non-zero frame-grid time (500ms = 12f @ 24fps) and no BGM/private action.
project.shots[0].camera = {
  mode: 'hybrid',
  keys: [
    { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
    { timeMs: 500, centerX: 980, centerY: 530, zoom: 1.1, rotationDeg: 0, interpolationToNext: 'linear' },
  ],
  overrides: [
    { id: cameraOverrideId, startMs: 500, endMs: 1500, blendInMs: 100, blendOutMs: 100 },
  ],
};
project = service.duplicate(project, firstId);
const readyId = project.shots[1].id;
project.shots[1].name = '这是非常长的镜头名称，窄栏必须省略且可获取完整名称';
project.shots[1].layers[1].x += 1; // distinct genuine thumbnail fingerprint
// Shot B has non-dialogue BGM AND an instance-scoped private action (opposite of A).
project.shots[1].audioClips.push({ ...project.shots[1].audioClips[0], id: randomUUID(), name: 'BGM', role: 'bgm' });
project = characterService.createAdaptiveParts(project, {
  name: 'Layered Panda',
  parts: [
    {
      partId,
      assetId: project.characters[0].baseAssetId,
      source: { kind: 'manual', sourceId: 'body' },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      imageMapping: {
        sourceWidth: 640,
        sourceHeight: 640,
        crop: { x: 0, y: 0, width: 640, height: 640 },
        exportScale: 1,
      },
      drawOrder: 0,
      visible: true,
      displayName: 'Body',
    },
  ],
});
const layeredCharId = project.characters.at(-1).id;
const placedLayered = layerService.createFromAdaptiveCharacter(project, readyId, layeredCharId, { x: 650, y: 450 });
project = placedLayered.project;
const readyLayeredId = placedLayered.layer.id;
project.characters = project.characters.map(character => character.id !== layeredCharId ? character : {
  ...character,
  actions: [
    {
      id: sharedActionId,
      name: '点头',
      kind: 'layered',
      tracks: [
        {
          partId,
          property: 'transform.rotationDeg',
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' },
            { timeMs: 500, value: 12, interpolationToNext: 'linear' },
          ],
        },
      ],
    },
    {
      id: privateActionId,
      name: '点头 副本',
      kind: 'layered',
      originActionId: sharedActionId,
      instanceScope: { layerId: readyLayeredId },
      tracks: [
        {
          partId,
          property: 'transform.rotationDeg',
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' },
            { timeMs: 500, value: 24, interpolationToNext: 'linear' },
          ],
        },
      ],
    },
  ],
});
project.shots.find(s => s.id === readyId).timelineEvents.push({
  id: randomUUID(),
  type: 'character-action',
  layerId: readyLayeredId,
  actionId: privateActionId,
  startMs: 500,
  endMs: 1500,
});
project = service.create(project, { name: '空镜头', durationMs: 3347 });
const emptyId = project.shots.at(-1).id;
project = service.duplicate(project, readyId);
const missingId = project.shots[2].id;
project.shots[2].name = '缺失画面';
const missingAsset = { ...project.assets.find(asset => asset.kind === 'image'), id: randomUUID(), name: 'Missing', relativePath: 'assets/missing.png' };
project.assets.push(missingAsset);
project.shots[2].layers[0].source = { kind: 'asset', assetId: missingAsset.id };
project = ProjectSchema.parse(project);
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(project));
const source = service.saveShotTemplate(project, readyId, { name: '跨工程模板', includeNonDialogueAudio: false });
fs.cpSync(path.join(projectRoot, 'assets'), path.join(sourceRoot, 'assets'), { recursive: true });
fs.writeFileSync(path.join(sourceRoot, 'project.json'), JSON.stringify(source));
let chosenRoot = projectRoot;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosenRoot] });
require('../dist-electron/main/index.js');
let win;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = async (fn, ...args) => {
  try {
    return await win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
  } catch (error) {
    throw new Error(`Renderer script failed (${fn.toString().slice(0, 160)}): ${error.message}`, { cause: error });
  }
};
async function wait(fn, label, ...args) {
  for (let i = 0; i < 200; i++) {
    const result = await js(fn, ...args);
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out: ' + label);
}
async function click(selector) {
  const point = await js(selector => {
    const element = document.querySelector(selector);
    if (!element || element.disabled) return null;
    element.scrollIntoView({ block: 'nearest' });
    const r = element.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, selector);
  assert(point, 'Reachable control ' + selector);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  win.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
  await delay(120);
}
async function key(keyCode) {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
  if (keyCode === 'Enter') {
    win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
  } else if (keyCode === 'Space') {
    win.webContents.sendInputEvent({ type: 'char', keyCode: ' ' });
  }
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  await delay(100);
}
async function input(selector, value) {
  await js((selector, value) => {
    const element = document.querySelector(selector);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }, selector, value);
  await delay(80);
}
const test = id => `[data-testid="${id}"]`;
const row = id => `.shot-list-item[data-shot-id="${id}"]`;
const state = () => js(() => ({
  revision: Number(document.querySelector('[data-testid="editor-layout"]').dataset.projectRevision),
  undo: Number(document.querySelector('[data-testid="history-controls"]').dataset.undoCount),
  selected: document.querySelector('.shot-list-item-selected')?.dataset.shotId ?? null,
}));
const contextState = () => js(() => ({
  revision: Number(document.querySelector('[data-testid="editor-layout"]').dataset.projectRevision),
  undo: Number(document.querySelector('[data-testid="history-controls"]').dataset.undoCount),
  selected: document.querySelector('.shot-list-item-selected')?.dataset.shotId ?? null,
  selectedLayerId: document.querySelector('.workbench-layer-row[data-selected="true"]')?.dataset.layerId ?? null,
  selectedCameraOverrideId: document.querySelector('[data-testid="shot-camera-override"][data-selected="true"]')?.dataset.overrideId ?? null,
  playheadMs: Number(document.querySelector('[data-testid="timeline-timecode"]')?.dataset.currentTime ?? 0),
}));
async function save() {
  await click(test('quick-action-save'));
  await wait(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved', 'formal save');
  return JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
}
async function openRowMenu(shotId) {
  await click(row(shotId) + ' [data-testid="shot-quick-more"]');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-menu[data-state="open"]')), 'row more menu ' + shotId);
}
// S02: every command is addressed by the real target row, never by "the
// globally selected row", so A/B isolation is observable in the result.
async function command(shotId, name) {
  await openRowMenu(shotId);
  // Let the real portal settle before a synthetic pointer aims at an item.
  await delay(150);
  await click(`.shot-quick-docked-menu[data-state="open"] [data-testid="shot-quick-${name}"]`);
  await delay(120);
}
async function openRowContextMenu(shotId) {
  const point = await js(id => {
    const r = document.querySelector(`.shot-list-item[data-shot-id="${id}"]`).getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, shotId);
  win.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'right', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', ...point, button: 'right', clickCount: 1 });
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-menu[data-state="open"]')), 'row context menu ' + shotId);
}
function menuItems() {
  return js(() => [...document.querySelectorAll('.shot-quick-docked-menu[data-state="open"] [data-testid^="shot-quick-"]')]
    .map(node => node.dataset.testid));
}
async function geometry() {
  return js(() => [...document.querySelectorAll('.shot-list-item')].map(row => {
    const box = element => {
      const r = element.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right };
    };
    const thumb = row.querySelector('[data-shot-thumbnail]');
    return { id: row.dataset.shotId, row: box(row), main: box(row.querySelector('.shot-list-item-main')),
      thumb: box(thumb), name: box(row.querySelector('strong')), duration: box(row.querySelector('.shot-list-item-duration')),
      slot: box(row.querySelector('.shot-list-item-actions-slot')), status: thumb.dataset.thumbnailStatus };
  }));
}
async function run() {
  await app.whenReady();
  for (let i = 0; i < 100 && !win; i++) { win = BrowserWindow.getAllWindows()[0]; if (!win) await delay(100); }
  assert(win);
  await wait(() => Boolean(document.querySelector('[data-testid="open-project"]')), 'launcher');
  win.setSize(1440, 900); win.show(); win.focus();
  await click(test('open-project'));
  await wait(() => Boolean(document.querySelector('[data-testid="workbench-dock"]')), 'desktop workbench');
  await js(() => {
    // A real renderer failure, not a substituted thumbnail result or fake IPC.
    const original = HTMLCanvasElement.prototype.toDataURL;
    let pending = true;
    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      if (pending && this.width === 256 && this.height === 144) {
        pending = false; throw new Error('S01-FIX deliberate encoder failure');
      }
      return original.apply(this, args);
    };
    window.shotLoadingEvidence = [];
    new MutationObserver(() => {
      for (const thumb of document.querySelectorAll('.shot-list-item [data-thumbnail-status="loading"]')) {
        const r = thumb.getBoundingClientRect();
        if (r.width) window.shotLoadingEvidence.push({ id: thumb.dataset.thumbnailShotId, width: r.width, height: r.height });
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
  });
  await click('[data-testid="resource-activity-tabs"] [data-activity="shots"]');
  await wait(() => document.querySelectorAll('.shot-list-item').length === 4 &&
    !document.querySelector('.shot-list-item [data-thumbnail-status="loading"]'), 'thumbnail terminal states');
  const host = await js(() => {
    const dock = document.querySelector('[data-testid="workbench-dock"]');
    const assets = dock.querySelector('[data-workbench-panel="assets"]');
    const shots = assets?.querySelector('[data-testid="shot-manager"]');
    return {
      hasVisibleShots: Boolean(shots?.getBoundingClientRect().height),
      width: assets?.getBoundingClientRect().width,
      duplicateHeadings: [...assets.querySelectorAll('.shot-manager-heading, .shot-list-heading')]
        .filter(node => node.getBoundingClientRect().height > 0).length,
    };
  });
  assert(host.hasVisibleShots, 'the real shot list lives in the visible Dockview asset panel');
  assert.equal(host.duplicateHeadings, 0);
  assert(Math.abs(host.width - 260) < 10, JSON.stringify(host));
  const defaultGeometry = await geometry();
  const statuses = new Set(defaultGeometry.map(r => r.status));
  for (const status of ['ready', 'empty', 'missing', 'error']) assert(statuses.has(status), JSON.stringify(defaultGeometry));
  const loading = await js(() => window.shotLoadingEvidence);
  assert(loading.length > 0, 'observed real loading before the thumbnail request settled');
  for (const r of defaultGeometry) {
    assert(r.name.width >= 75, 'readable default name: ' + JSON.stringify(r));
    assert.equal(r.thumb.width, 40); assert(Math.abs(r.thumb.height - 22.5) < 0.1);
  }
  for (const r of loading) { assert.equal(r.width, 40); assert(Math.abs(r.height - 22.5) < 0.1); }
  assert(await js(() => document.querySelector('[data-thumbnail-status="error"]').title.includes('encoder failure')));
  assert(await js(() => [...document.querySelectorAll('.shot-thumbnail-placeholder')].every(node => !/^\d\d$/u.test(node.textContent.trim()))));
  assert(await js(() => { const img = document.querySelector('[data-thumbnail-status="ready"] img'); return img.complete && img.naturalWidth > 0 && getComputedStyle(img).objectFit === 'contain'; }));

  // S02: the object menu is reachable and unclipped at the default dock width.
  await click(row(readyId) + ' [data-testid="shot-quick-more"]');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-menu[data-state="open"]')), 'default width object menu');
  const wideRect = await js(() => {
    const r = document.querySelector('.shot-quick-docked-menu').getBoundingClientRect();
    return { x: r.x, right: r.right, bottom: r.bottom, windowWidth: window.innerWidth, windowHeight: window.innerHeight };
  });
  assert(wideRect.x >= 0 && wideRect.right <= wideRect.windowWidth && wideRect.bottom <= wideRect.windowHeight,
    'default width portal is not clipped: ' + JSON.stringify(wideRect));
  await key('Escape');

  // Narrow the real Dockview group by dragging its actual sash in a wide window.
  const sash = await js(() => {
    const panel = document.querySelector('[data-workbench-panel="assets"]').getBoundingClientRect();
    return [...document.querySelectorAll('.dv-sash')].map(node => node.getBoundingClientRect())
      .filter(r => r.height > 100 && Math.abs(r.x - panel.right) < 10)
      .map(r => ({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 30) }))[0];
  });
  assert(sash, 'actual resource group sash');
  win.webContents.sendInputEvent({ type: 'mouseMove', ...sash });
  win.webContents.sendInputEvent({ type: 'mouseDown', ...sash, button: 'left', clickCount: 1 });
  for (let step = 1; step <= 8; step++) {
    win.webContents.sendInputEvent({ type: 'mouseMove', x: sash.x - step * 5, y: sash.y, button: 'left', modifiers: ['leftButtonDown'] });
    await delay(20);
  }
  win.webContents.sendInputEvent({ type: 'mouseUp', x: sash.x - 40, y: sash.y, button: 'left', clickCount: 1 });
  await delay(250);
  const narrowGeometry = await geometry();
  assert(narrowGeometry[0].row.width < defaultGeometry[0].row.width - 25, 'panel resized independently of window');
  for (const r of narrowGeometry) {
    assert(r.name.width >= 40, 'readable narrow name: ' + JSON.stringify(r));
    assert(r.duration.right <= r.slot.x + 0.1); assert(r.slot.right <= r.row.right + 0.1);
  }

  const before = await state();
  const unselectedGeometry = await geometry();
  const colors = await js(id => {
    const main = document.querySelector(`.shot-list-item[data-shot-id="${id}"] .shot-list-item-main`);
    const style = getComputedStyle(main);
    return { normal: style.backgroundColor, primary: style.color };
  }, readyId);
  const hoverPoint = await js(id => {
    const r = document.querySelector(`.shot-list-item[data-shot-id="${id}"] .shot-list-item-main`).getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, readyId);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...hoverPoint });
  await delay(80);
  assert.deepEqual(await geometry(), unselectedGeometry, 'hover does not change core geometry');
  colors.hover = await js(id => getComputedStyle(document.querySelector(`.shot-list-item[data-shot-id="${id}"] .shot-list-item-main`)).backgroundColor, readyId);
  const selectRow = async (shotId) => {
    await click(row(shotId) + ' .shot-list-item-order');
    await wait(id => document.querySelector('.shot-list-item-selected')?.dataset.shotId === id, 'select row ' + shotId, shotId);
  };
  await selectRow(readyId);
  assert.equal((await state()).selected, readyId);
  assert.equal((await state()).revision, before.revision);
  // S03: no nested interactive buttons/inputs inside buttons in docked rows.
  assert.equal(await js(() => document.querySelectorAll('.shot-list-item button button, .shot-list-item button input').length), 0,
    'docked rows never nest buttons or inputs inside a button');
  // S03: lossless duration display keeps 3347ms distinct as 3.347s (never 3.3s).
  assert.equal(await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"] [data-testid="shot-inline-duration-trigger"]`).textContent.trim(), emptyId),
    '3.347s', '3347ms renders losslessly as 3.347s');
  const baseline = await geometry();
  assert.deepEqual(baseline, unselectedGeometry, 'selection does not change core geometry');
  colors.selected = await js(id => getComputedStyle(document.querySelector(`.shot-list-item[data-shot-id="${id}"] .shot-list-item-main`)).backgroundColor, readyId);
  assert.equal(colors.hover, 'rgb(44, 51, 61)');
  assert.equal(colors.selected, 'rgb(35, 52, 62)');
  assert.equal(colors.primary, 'rgb(227, 231, 237)');
  await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"]`).dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: new DataTransfer() })), readyId);
  assert(await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"]`).dataset.shotDragging === 'true', readyId));
  assert.deepEqual(await geometry(), baseline, 'existing dragging feedback does not change core geometry');
  await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"]`).dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: new DataTransfer() })), readyId);
  await key('Tab');
  await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"] .shot-list-item-main`).focus(), readyId);
  const focus = await js(id => {
    const style = getComputedStyle(document.querySelector(`.shot-list-item[data-shot-id="${id}"] .shot-list-item-main`));
    return { color: style.outlineColor, width: style.outlineWidth };
  }, readyId);
  assert.equal(focus.color, 'rgb(84, 205, 243)'); assert.equal(focus.width, '2px');
  assert.deepEqual(await geometry(), baseline, 'keyboard focus does not change core geometry');
  await click(row(readyId) + ' [data-testid="shot-quick-more"]');
  const menuRect = await js(() => {
    const r = document.querySelector('.shot-quick-docked-menu').getBoundingClientRect();
    return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, windowHeight: window.innerHeight, windowWidth: window.innerWidth };
  });
  assert(menuRect.x >= 0 && menuRect.bottom <= menuRect.windowHeight && menuRect.right <= menuRect.windowWidth);
  assert.deepEqual(await geometry(), baseline, 'focus/menu-open do not change core geometry');
  await key('Escape');
  assert(await js(id => document.activeElement?.dataset.testid === 'shot-quick-more' &&
    document.activeElement.closest('.shot-list-item')?.dataset.shotId === id, readyId), 'focus returns to the row trigger');

  // S03 / #1558: verify narrow (~220px) dock editing geometry & zero horizontal overflow
  // for inline rename, inline duration, and inline create.
  const measureInlineEditBox = (inputSel, applySel, cancelSel) => js((inputSel, applySel, cancelSel) => {
    const panel = document.querySelector('[data-workbench-panel="assets"]').getBoundingClientRect();
    const list = document.querySelector('[data-testid="shot-list-view"]');
    const inputEl = document.querySelector(inputSel);
    const applyEl = document.querySelector(applySel);
    const cancelEl = document.querySelector(cancelSel);
    const ir = inputEl.getBoundingClientRect();
    const ar = applyEl.getBoundingClientRect();
    const cr = cancelEl.getBoundingClientRect();
    return {
      panelWidth: panel.width,
      inputWidth: ir.width,
      applyRight: ar.right,
      cancelRight: cr.right,
      panelRight: panel.right,
      overflowX: list.scrollWidth - list.clientWidth,
    };
  }, inputSel, applySel, cancelSel);

  // S03: in-place rename (no modal dialog), narrow width geometry, blur preserves draft,
  // IME Enter/Esc ignored, cancel restores formal name.
  await command(readyId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'in-place rename editor');
  assert.equal(await js(() => document.querySelectorAll('dialog[open]').length), 0, 'docked rename is in-place, not a modal dialog');
  assert(await js(() => document.activeElement?.dataset.testid === 'shot-inline-rename-input'), 'rename input receives keyboard focus without menu stealing it');
  const narrowRenameEdit = await measureInlineEditBox(
    '[data-testid="shot-inline-rename-input"]',
    '[data-testid="shot-inline-rename-apply"]',
    '[data-testid="shot-inline-rename-cancel"]',
  );
  assert(narrowRenameEdit.inputWidth >= 100, 'narrow rename input has usable width: ' + JSON.stringify(narrowRenameEdit));
  assert(narrowRenameEdit.cancelRight <= narrowRenameEdit.panelRight + 1, 'narrow rename controls stay within panel: ' + JSON.stringify(narrowRenameEdit));
  assert(narrowRenameEdit.overflowX <= 1, 'narrow rename creates no horizontal overflow: ' + JSON.stringify(narrowRenameEdit));
  const beforeCancel = await state();
  await input('[data-testid="shot-inline-rename-input"]', 'Cancelled name');
  // Normal blur must neither commit nor discard the valid draft.
  await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]').blur());
  await delay(80);
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Cancelled name',
    'normal blur preserves the inline rename draft without committing');
  assert.deepEqual(await state(), beforeCancel, 'blur does not mutate Project or History');
  // IME composing Enter & Escape must not submit or cancel.
  await js(() => {
    const el = document.querySelector('[data-testid="shot-inline-rename-input"]');
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    const e229 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(e229, 'keyCode', { value: 229 });
    el.dispatchEvent(e229);
  });
  await delay(60);
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Cancelled name',
    'IME composing Enter/Escape does not commit or cancel');
  await key('Escape');
  assert(await js(() => !document.querySelector('[data-testid="shot-inline-rename-input"]')));
  assert.deepEqual(await state(), beforeCancel, 'cancelled edit leaves Project revision and History unchanged');
  assert(await js(id => document.activeElement?.dataset.shotRowFocusable === 'true' &&
    document.activeElement.closest('.shot-list-item')?.dataset.shotId === id, readyId), 'cancelled edit restores focus to its source row');
  await command(readyId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'reopened inline rename');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]').value),
    project.shots.find(shot => shot.id === readyId).name, 'reopened rename uses the formal name, not the cancelled draft');
  // Net-zero Enter closes cleanly without mutating Project or History.
  await key('Enter');
  assert(await js(() => !document.querySelector('[data-testid="shot-inline-rename-input"]')));
  assert.deepEqual(await state(), beforeCancel, 'net-zero rename Enter does not mutate Project or History');
  await command(readyId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'inline rename commit');
  await input('[data-testid="shot-inline-rename-input"]', 'Renamed real Shot');
  await click(test('shot-inline-rename-apply'));
  let saved = await save();
  assert.equal(saved.shots.find(s => s.id === readyId).name, 'Renamed real Shot');
  assert.equal((await state()).undo, before.undo + 1);
  // #1559 P2-01: untouched open rename editor must NOT be misclassified as dirty after Undo/Redo;
  // it refreshes to the latest formal value and allows switching to another target.
  await command(readyId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'open untouched rename before Undo');
  await click('[aria-label="撤销"]');
  await wait(expected => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value === expected,
    'untouched rename refreshes after Undo', project.shots.find(s => s.id === readyId).name);
  await command(emptyId, 'rename');
  await wait(id => document.querySelector('.shot-list-item[data-shot-editing="rename"]')?.dataset.shotId === id,
    'untouched rename after Undo allows switching target to C', emptyId);
  await key('Escape');
  await wait(() => !document.querySelector('[data-testid="shot-inline-rename-input"]'), 'close C rename');
  await click('[aria-label="重做"]');
  await wait(() => document.querySelector('.shot-list-item-selected strong').textContent === 'Renamed real Shot', 'Redo actual rename');

  // S03 / Q25: exact millisecond in-place duration editing & strict decimal rejections.
  await selectRow(emptyId);
  const beforePrecision = await state();
  assert.equal(beforePrecision.selected, emptyId);
  const durationInputSelector = '[data-testid="shot-inline-duration-input"]';
  await command(emptyId, 'duration');
  await wait(selector => Boolean(document.querySelector(selector)), 'in-place precise duration editor', durationInputSelector);
  assert.equal(await js(selector => document.querySelector(selector).value, durationInputSelector),
    '3.347', 'opening the editor preserves the formal 3347ms value');
  // Net-zero Enter closes without changing Project or History.
  await key('Enter');
  assert(await js(selector => !document.querySelector(selector), durationInputSelector));
  assert.deepEqual(await state(), beforePrecision, 'unchanged Enter does not change Project or History');

  // Reopen via direct click on the duration trigger and test strict Q25 rejections + narrow geometry.
  await click(row(emptyId) + ' [data-testid="shot-inline-duration-trigger"]');
  await wait(selector => Boolean(document.querySelector(selector)), 'direct click opens inline duration editor', durationInputSelector);
  const narrowDurationEdit = await measureInlineEditBox(
    durationInputSelector,
    '[data-testid="shot-inline-duration-apply"]',
    '[data-testid="shot-inline-duration-cancel"]',
  );
  assert(narrowDurationEdit.inputWidth >= 80, 'narrow duration input has usable width: ' + JSON.stringify(narrowDurationEdit));
  assert(narrowDurationEdit.cancelRight <= narrowDurationEdit.panelRight + 1, 'narrow duration controls stay within panel: ' + JSON.stringify(narrowDurationEdit));
  assert(narrowDurationEdit.overflowX <= 1, 'narrow duration creates no horizontal overflow: ' + JSON.stringify(narrowDurationEdit));
  for (const invalidVal of ['0.499', '3.3474', '1e3']) {
    await input(durationInputSelector, invalidVal);
    await click(test('shot-inline-duration-apply'));
    assert(await js(selector => Boolean(document.querySelector(selector)), durationInputSelector),
      'invalid duration ' + invalidVal + ' stays open');
    assert.equal(await js(selector => document.querySelector(selector).getAttribute('aria-invalid'), durationInputSelector),
      'true', 'invalid duration ' + invalidVal + ' exposes field error');
    assert.deepEqual(await state(), beforePrecision, 'invalid duration ' + invalidVal + ' does not mutate Project or History');
  }
  await click(test('shot-inline-duration-cancel'));
  assert(await js(selector => !document.querySelector(selector), durationInputSelector));
  assert.deepEqual(await state(), beforePrecision, 'duration cancellation does not mutate Project or History');
  await click(row(emptyId) + ' [data-testid="shot-inline-duration-trigger"]');
  await wait(selector => Boolean(document.querySelector(selector)), 'reopened duration editor', durationInputSelector);
  assert.equal(await js(selector => document.querySelector(selector).value, durationInputSelector),
    '3.347', 'reopened duration uses the formal value, not the cancelled draft');
  assert.equal(await js(selector => document.querySelector(selector).getAttribute('aria-invalid'), durationInputSelector),
    'false', 'reopening clears stale validation feedback');
  await input(durationInputSelector, '3.348');
  await click(test('shot-inline-duration-apply'));
  assert.equal((await state()).revision, beforePrecision.revision + 1);
  assert.equal((await state()).undo, beforePrecision.undo + 1);
  saved = await save();
  assert.equal(saved.shots.find(s => s.id === emptyId).durationMs, 3348,
    'formal save preserves the exact one-millisecond change');
  assert.equal(await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"] [data-testid="shot-inline-duration-trigger"]`).textContent.trim(), emptyId),
    '3.348s', 'updated 3348ms renders losslessly as 3.348s');
  // #1559 P2-01: untouched open duration editor refreshes after Undo and allows switching target.
  await click(row(emptyId) + ' [data-testid="shot-inline-duration-trigger"]');
  await wait(selector => Boolean(document.querySelector(selector)), 'open untouched duration before Undo', durationInputSelector);
  await click('[aria-label="撤销"]');
  await wait(selector => document.querySelector(selector)?.value === '3.347', 'untouched duration refreshes to 3.347 after Undo', durationInputSelector);
  await click(row(readyId) + ' [data-testid="shot-inline-duration-trigger"]');
  await wait(id => document.querySelector('.shot-list-item[data-shot-editing="duration"]')?.dataset.shotId === id,
    'untouched duration after Undo allows switching target to B', readyId);
  await key('Escape');
  await wait(selector => !document.querySelector(selector), 'close B duration', durationInputSelector);
  await click('[aria-label="重做"]');
  await wait(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"] [data-testid="shot-inline-duration-trigger"]`)?.textContent.trim() === '3.348s',
    'Redo duration back to 3.348s', emptyId);

  // S02/S03: every row owns a discoverable object entry, and operating on
  // a foreign row B (via menu, double-click name, or click duration) never
  // disturbs A's full editing context (layer selection, camera selection, non-zero playhead).
  assert.equal(await js(() => document.querySelectorAll('.shot-list-item [data-testid="shot-quick-more"]').length),
    saved.shots.length, 'every docked row exposes its own more entry');
  await selectRow(firstId);
  await click(`[data-testid="layer-list-row-${firstCharLayerId}"] .workbench-layer-name`);
  await wait(id => document.querySelector('.workbench-layer-row[data-selected="true"]')?.dataset.layerId === id, 'A layer selected', firstCharLayerId);
  // Seek playhead to a non-zero time on A by clicking the real timeline ruler.
  const rulerPoint = await js(() => {
    const spacer = document.querySelector('.timeline-ruler-label-spacer')?.getBoundingClientRect();
    const ruler = document.querySelector('[data-testid="timeline-ruler"]')?.getBoundingClientRect();
    if (!ruler) return null;
    const minX = spacer ? spacer.right + 120 : ruler.x + 120;
    return { x: Math.round(Math.min(window.innerWidth - 40, minX)), y: Math.round(ruler.y + ruler.height / 2) };
  });
  assert(rulerPoint, 'reachable timeline ruler');
  win.webContents.sendInputEvent({ type: 'mouseMove', ...rulerPoint });
  win.webContents.sendInputEvent({ type: 'mouseDown', ...rulerPoint, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', ...rulerPoint, button: 'left', clickCount: 1 });
  await delay(120);
  await wait(() => Number(document.querySelector('[data-testid="timeline-timecode"]')?.dataset.currentTime ?? 0) > 0, 'A non-zero playhead');
  const beforeForeign = await contextState();
  assert.equal(beforeForeign.selected, firstId);
  assert.equal(beforeForeign.selectedLayerId, firstCharLayerId);
  assert(beforeForeign.playheadMs > 0, 'A has a real non-zero playhead: ' + JSON.stringify(beforeForeign));
  const assertLayerContextPreserved = async (stepLabel) => {
    const current = await contextState();
    assert.equal(current.selected, firstId, stepLabel + ': A shot preserved');
    assert.equal(current.selectedLayerId, firstCharLayerId, stepLabel + ': A layer selection preserved');
    assert.equal(current.playheadMs, beforeForeign.playheadMs, stepLabel + ': A playhead preserved');
  };
  const foreignGeometry = await geometry();
  await openRowContextMenu(readyId);
  assert.deepEqual(await geometry(), foreignGeometry, 'a foreign context menu changes no core geometry');
  assert.deepEqual(await contextState(), beforeForeign, 'right-clicking another row neither activates nor mutates it');
  const audioTargetItems = await menuItems();
  assert(!audioTargetItems.includes('shot-quick-create-from-template'),
    '#1556: row menu no longer carries the duplicate high-level create-from-template entry');
  assert(audioTargetItems.includes('shot-quick-duplicate-structure-with-audio'),
    'audio retention is offered for a target that has non-dialogue audio');
  await key('Escape');
  assert(await js(id => document.activeElement?.dataset.testid === 'shot-quick-more' &&
    document.activeElement.closest('.shot-list-item')?.dataset.shotId === id, readyId),
    'context menu returns focus to its own row trigger');
  assert.deepEqual(await contextState(), beforeForeign, 'closing the foreign menu leaves A full context untouched');
  await openRowMenu(emptyId);
  const silentTargetItems = await menuItems();
  assert(!silentTargetItems.includes('shot-quick-duplicate-structure-with-audio'),
    'audio retention is not offered for a target without non-dialogue audio');
  assert.deepEqual(silentTargetItems, audioTargetItems.filter(id => id !== 'shot-quick-duplicate-structure-with-audio'),
    'both entries share one applicable command set');
  await key('Escape');
  assert.deepEqual(await contextState(), beforeForeign, 'opening/closing more menu leaves A full context untouched');

  // S03 / #1558 P2-02: single-clicking B's name and waiting >160ms (260ms) never
  // late-selects B; slow (>160ms) double-click opens B rename without ever selecting B.
  const bNamePoint = await js(id => {
    const r = document.querySelector(`.shot-list-item[data-shot-id="${id}"] [data-testid="shot-inline-name-trigger"]`).getBoundingClientRect();
    return { x: Math.round(r.x + Math.min(20, r.width / 2)), y: Math.round(r.y + r.height / 2) };
  }, readyId);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...bNamePoint });
  win.webContents.sendInputEvent({ type: 'mouseDown', ...bNamePoint, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', ...bNamePoint, button: 'left', clickCount: 1 });
  await delay(260);
  assert.deepEqual(await contextState(), beforeForeign, 'single-clicking B name + waiting 260ms never late-selects B');
  // Slow (>160ms) valid double-click sequence: click 1, wait 200ms, click 2 (dblclick).
  win.webContents.sendInputEvent({ type: 'mouseDown', ...bNamePoint, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', ...bNamePoint, button: 'left', clickCount: 1 });
  await delay(200);
  win.webContents.sendInputEvent({ type: 'mouseDown', ...bNamePoint, button: 'left', clickCount: 2 });
  win.webContents.sendInputEvent({ type: 'mouseUp', ...bNamePoint, button: 'left', clickCount: 2 });
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'slow double-click B name opens inline rename');
  assert.deepEqual(await contextState(), beforeForeign, 'slow double-clicking B name never selects B or disturbs A context');

  // #1558 P2-01 & P3-01: while B has an uncommitted rename draft:
  // 1. Requesting B duration or C rename does NOT overwrite B's draft; it re-focuses B's draft.
  // 2. Opening & Esc-closing C's more menu and context menu returns focus to C's trigger (NOT suppressed by B's draft!).
  // 3. Entering Auto Scene and returning preserves B's rename draft intact!
  await input('[data-testid="shot-inline-rename-input"]', 'Protected B draft');
  await click(row(readyId) + ' [data-testid="shot-inline-duration-trigger"]');
  await delay(100);
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Protected B draft',
    'clicking B duration while B rename is dirty keeps B rename draft');
  assert(await js(() => document.activeElement?.dataset.testid === 'shot-inline-rename-input'),
    'dirty B rename draft is re-focused when another edit entry is requested');
  // Open C (emptyId) more menu -> Esc -> focus returns to C's trigger!
  await openRowMenu(emptyId);
  await key('Escape');
  assert(await js(id => document.activeElement?.dataset.testid === 'shot-quick-more' &&
    document.activeElement.closest('.shot-list-item')?.dataset.shotId === id, emptyId),
    '#1558 P3-01: Esc-closing C more menu returns focus to C trigger even while B has an open draft');
  // Open C context menu -> Esc -> focus returns to C's trigger!
  await openRowContextMenu(emptyId);
  await key('Escape');
  assert(await js(id => document.activeElement?.dataset.testid === 'shot-quick-more' &&
    document.activeElement.closest('.shot-list-item')?.dataset.shotId === id, emptyId),
    '#1558 P3-01: Esc-closing C context menu returns focus to C trigger even while B has an open draft');
  // Choose C rename from C's menu while B rename draft is dirty -> B's draft is preserved & focused!
  await command(emptyId, 'rename');
  await delay(100);
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Protected B draft',
    'requesting C rename from menu does not overwrite dirty B draft');
  // Enter Auto Scene and return -> B's rename draft survives view switch!
  await click(test('resource-shot-auto-scene'));
  await wait(() => Boolean(document.querySelector('.auto-scene-panel')), 'enter Auto Scene while B draft open');
  await click(test('resource-primary-action'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'return from Auto Scene restores B draft');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Protected B draft',
    '#1558 P2-01: B inline rename draft survives Auto Scene round-trip');
  assert.deepEqual(await contextState(), beforeForeign, 'draft survival round-trip leaves A full context & Project unchanged');

  // #1559 P3-02: real Dockview resource panel close/hide & reopen preserves B draft without stealing focus or mutating Project.
  await click(test('workbench-window-menu'));
  await wait(() => Boolean(document.querySelector('[data-panel="assets"]')), 'window menu open to hide resource panel');
  await click('[data-panel="assets"]');
  await wait(() => !document.querySelector('.workbench-dock [data-testid="shot-list-view"]'), 'resource panel closed/parked');
  assert.equal((await state()).revision, beforeForeign.revision, 'hiding resource panel does not mutate Project');
  await click(test('workbench-window-menu'));
  await wait(() => Boolean(document.querySelector('[data-panel="assets"]')), 'window menu open to reopen resource panel');
  await click('[data-panel="assets"]');
  await wait(() => Boolean(document.querySelector('.workbench-dock [data-testid="shot-list-view"]')), 'resource panel restored');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Protected B draft',
    '#1559 P3-02: B inline rename draft survives Dockview panel hide/reopen');
  assert.notEqual(await js(() => document.activeElement?.dataset.testid), 'shot-inline-rename-input',
    '#1559 P3-02: restoring panel does not unexpectedly steal focus to the edit input');
  assert.deepEqual(await contextState(), beforeForeign, 'panel hide/reopen preserves A full context & Project');

  // #1559/#1560: real playback entering 'playing' preserves B draft, blocks draft commit,
  // clears any active drag preview, and rejects starting/dropping a drag while playing.
  await js((sourceId, targetId) => {
    const transfer = new DataTransfer();
    const from = document.querySelector(`.shot-list-item[data-shot-id="${sourceId}"]`);
    const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
    const r = target.getBoundingClientRect();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: r.top + r.height * 0.25 }));
  }, emptyId, firstId);
  await wait(id => Boolean(document.querySelector(`.shot-list-item[data-shot-id="${id}"][data-shot-drop-edge="before"]`)), 'drag preview active before playback', firstId);
  await click(test('quick-action-play'));
  await wait(() => document.querySelector('[data-testid="quick-action-play"]')?.dataset.playbackStatus === 'playing', 'playback actually entered playing');
  assert.equal(await js(() => document.querySelector('[data-shot-drop-edge]')), null,
    '#1560: entering playing immediately clears active drag insertion preview');
  assert.equal(await js(() => document.querySelector('[data-shot-dragging="true"]')), null,
    '#1560: entering playing immediately clears active dragging state');
  // Attempting to commit the open S03 draft or start a new drag while playing must not mutate Project.
  await click(test('shot-inline-rename-apply'));
  await delay(80);
  await js((sourceId, targetId) => {
    const transfer = new DataTransfer();
    const from = document.querySelector(`.shot-list-item[data-shot-id="${sourceId}"]`);
    const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
    const r = target.getBoundingClientRect();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: r.top + r.height * 0.25 }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: r.top + r.height * 0.25 }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
  }, emptyId, firstId);
  await delay(80);
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Protected B draft',
    '#1559/#1560: B inline rename draft remains intact during actual playing');
  assert.equal((await state()).revision, beforeForeign.revision, '#1560: draft apply & drag attempt during playing do not mutate Project');
  await click(test('quick-action-play'));
  await wait(() => document.querySelector('[data-testid="quick-action-play"]')?.dataset.playbackStatus === 'idle', 'playback stopped');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Protected B draft',
    '#1559 P3-02: B inline rename draft survives playback stop');
  assert.equal((await state()).revision, beforeForeign.revision, 'playback toggle does not commit draft');
  assert.equal((await state()).undo, beforeForeign.undo, 'playback toggle does not add History');
  // Restore A playhead back to beforeForeign for subsequent checks (playback moved playhead).
  await click(test('shot-inline-rename-cancel'));
  await wait(() => !document.querySelector('[data-testid="shot-inline-rename-input"]'), 'close B protected rename');
  // Re-establish non-zero playhead on A after playback stop for the Tab/Enter/Space & foreign checks.
  win.webContents.sendInputEvent({ type: 'mouseMove', ...rulerPoint });
  win.webContents.sendInputEvent({ type: 'mouseDown', ...rulerPoint, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', ...rulerPoint, button: 'left', clickCount: 1 });
  await delay(120);
  await wait(() => Number(document.querySelector('[data-testid="timeline-timecode"]')?.dataset.currentTime ?? 0) > 0, 'A playhead restored after playback');
  const afterPlaybackContext = await contextState();
  // The deliberate native ruler interaction above can select the active camera
  // override at its time. Snapshot that selection before testing B's keyboard
  // controls; B must preserve it exactly, whether it is selected or not.
  assert.deepEqual(afterPlaybackContext, {
    ...beforeForeign,
    playheadMs: afterPlaybackContext.playheadMs,
    selectedCameraOverrideId: afterPlaybackContext.selectedCameraOverrideId,
  }, 'restoring the playhead keeps A, its layer and formal Project/History');
  beforeForeign.playheadMs = afterPlaybackContext.playheadMs;
  beforeForeign.selectedCameraOverrideId = afterPlaybackContext.selectedCameraOverrideId;

  // #1558 P2-03: Tabbing to B's duration button and pressing Enter/Space opens B's duration editor,
  // NEVER activates B or resets A's layer/playhead!
  await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"] [data-shot-row-focusable="true"]`).focus(), readyId);
  await key('Tab');
  assert(await js(id => document.activeElement?.dataset.testid === 'shot-inline-duration-trigger' &&
    document.activeElement.closest('.shot-list-item')?.dataset.shotId === id, readyId),
    'Tab from B row focuses B duration button');
  await key('Enter');
  await wait(selector => Boolean(document.querySelector(selector)), 'Enter on B duration button opens B inline duration editor', durationInputSelector);
  assert.deepEqual(await contextState(), beforeForeign, '#1558 P2-03: Enter on B duration button opens B duration editor without selecting B');
  await key('Escape');
  await wait(selector => !document.querySelector(selector), 'close B duration editor after Enter test', durationInputSelector);
  await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"] [data-shot-row-focusable="true"]`).focus(), readyId);
  await key('Tab');
  await key('Space');
  await wait(selector => Boolean(document.querySelector(selector)), 'Space on B duration button opens B inline duration editor', durationInputSelector);
  assert.deepEqual(await contextState(), beforeForeign, '#1558 P2-03: Space on B duration button opens B duration editor without selecting B');
  await key('Escape');
  await wait(selector => !document.querySelector(selector), 'close B duration editor after Space test', durationInputSelector);

  // Local keyboard on A's row: ArrowDown moves focus to B without selecting B; F2 opens B's rename;
  // Delete on focused row triggers shot delete (NOT canvas layer delete!).
  await js(id => document.querySelector(`.shot-list-item[data-shot-id="${id}"] [data-shot-row-focusable="true"]`).focus(), firstId);
  await key('Down');
  assert(await js(id => document.activeElement?.closest('.shot-list-item')?.dataset.shotId === id, readyId),
    'ArrowDown moves keyboard focus to B without activating B');
  assert.deepEqual(await contextState(), beforeForeign, 'ArrowDown keeps A selected with layer & playhead intact');
  await key('F2');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'F2 opens inline rename on focused row B');
  assert.deepEqual(await contextState(), beforeForeign, 'F2 rename on B preserves A context');
  await key('Escape');
  await wait(() => !document.querySelector('[data-testid="shot-inline-rename-input"]'), 'Escape closes F2 rename');
  // Delete on focused shot row B while A's canvas layer is selected must NOT delete A's layer.
  await js(() => { window.shotDeleteConfirmation = []; window.confirm = message => { window.shotDeleteConfirmation.push(message); return false; }; });
  await key('Delete');
  assert(await js(() => window.shotDeleteConfirmation.length === 1), 'Delete on focused shot row triggers shot delete confirmation');
  assert.deepEqual(await contextState(), beforeForeign, 'Delete on shot row does NOT delete selected canvas layer on A');

  // #1556/#1557 P2-01: formal business rejections (duplicate name & content-boundary
  // duration) stay visible inline inside the target row without closing, preserve
  // draft/focus/target, do not duplicate into background status, and keep A intact.
  await openRowContextMenu(readyId);
  await delay(150);
  await click('.shot-quick-docked-menu[data-state="open"] [data-testid="shot-quick-rename"]');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'target-bound inline rename from context menu');
  await input('[data-testid="shot-inline-rename-input"]', '真实合成与故障反馈');
  await click(test('shot-inline-rename-apply'));
  assert(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]'))),
    'duplicate name rejection keeps inline rename open');
  const duplicateNameError = await js(() => document.querySelector('[data-testid="shot-inline-rename-error"]')?.textContent?.trim() ?? '');
  assert(duplicateNameError.length > 0, 'duplicate name rejection is visible inline in the row');
  assert.equal(await js(() => document.querySelector('.shot-manager-status')?.textContent?.trim() ?? ''), '',
    'inline rename error is not duplicated into background status');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]').value), '真实合成与故障反馈',
    'duplicate name rejection preserves the user draft');
  assert(await js(() => document.activeElement?.dataset.testid === 'shot-inline-rename-input'),
    'duplicate name rejection preserves focus on the rename input');
  assert.deepEqual(await contextState(), beforeForeign, 'rejected rename does not mutate Project/History or A context');
  await key('Escape');
  assert(await js(() => !document.querySelector('[data-testid="shot-inline-rename-input"]')));
  await command(readyId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'reopen inline rename after error');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-error"]')), null,
    'reopening after cancel clears rename session error');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]').getAttribute('aria-invalid')), 'false');
  await input('[data-testid="shot-inline-rename-input"]', 'Context renamed target B');
  await click(test('shot-inline-rename-apply'));
  saved = await save();
  assert.equal(saved.shots.find(s => s.id === readyId).name, 'Context renamed target B');
  await assertLayerContextPreserved('renaming B');
  assert.equal((await state()).undo, beforeForeign.undo + 1);

  // Content-boundary duration rejection on B opened by clicking B's duration trigger directly.
  const beforeDurationError = await contextState();
  await click(row(readyId) + ' [data-testid="shot-inline-duration-trigger"]');
  await wait(selector => Boolean(document.querySelector(selector)), 'target B inline duration editor', durationInputSelector);
  assert.deepEqual(await contextState(), beforeDurationError, 'clicking B duration trigger never activates B');
  await input(durationInputSelector, '0.5');
  await click(test('shot-inline-duration-apply'));
  assert(await js(selector => Boolean(document.querySelector(selector)), durationInputSelector),
    'content-boundary duration rejection keeps inline duration open');
  const durationBoundaryError = await js(() => document.querySelector('[data-testid="shot-inline-duration-error"]')?.textContent?.trim() ?? '');
  assert(durationBoundaryError.length > 0, 'content-boundary duration rejection is visible inline in the row');
  assert.equal(await js(() => document.querySelector('.shot-manager-status')?.textContent?.trim() ?? ''), '',
    'inline duration error is not duplicated into background status');
  assert.equal(await js(selector => document.querySelector(selector).value, durationInputSelector), '0.5',
    'content-boundary rejection preserves the duration draft');
  assert(await js(() => document.activeElement?.dataset.testid === 'shot-inline-duration-input'),
    'content-boundary rejection preserves focus on the duration input');
  assert.deepEqual(await contextState(), beforeDurationError, 'rejected duration does not mutate Project/History or A context');
  await click(test('shot-inline-duration-cancel'));
  await command(readyId, 'duration');
  await wait(selector => Boolean(document.querySelector(selector)), 'reopen inline duration after error', durationInputSelector);
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-duration-error"]')), null,
    'reopening clears duration session error');
  assert.equal(await js(selector => document.querySelector(selector).getAttribute('aria-invalid'), durationInputSelector), 'false');
  await input(durationInputSelector, '3.500');
  await click(test('shot-inline-duration-apply'));
  saved = await save();
  assert.equal(saved.shots.find(s => s.id === readyId).durationMs, 3500);
  await assertLayerContextPreserved('updating B duration');

  // Switch A to real camera override selection + non-zero playhead (400ms), then
  // verify B copy, template save, cancel, and non-current delete preserve A's camera context.
  await js(id => {
    const bar = document.querySelector(`[data-testid="shot-camera-override"][data-override-id="${id}"]`);
    if (!bar) throw new Error('Camera override bar not found on A');
    bar.click();
  }, cameraOverrideId);
  await wait(id => document.querySelector('[data-testid="shot-camera-override"][data-selected="true"]')?.dataset.overrideId === id,
    'A camera override selected', cameraOverrideId);
  const beforeCameraForeign = await contextState();
  assert.equal(beforeCameraForeign.selected, firstId);
  assert.equal(beforeCameraForeign.selectedCameraOverrideId, cameraOverrideId);
  assert.equal(beforeCameraForeign.playheadMs, 500);
  const assertCameraContextPreserved = async (stepLabel) => {
    const current = await contextState();
    assert.equal(current.selected, firstId, stepLabel + ': A shot preserved');
    assert.equal(current.selectedCameraOverrideId, cameraOverrideId, stepLabel + ': A camera override preserved');
    assert.equal(current.playheadMs, 500, stepLabel + ': A non-zero camera playhead preserved');
  };

  // The docked copy is inserted after its source and keeps the current Shot & camera context.
  const idsBeforeCopy = new Set(saved.shots.map(shot => shot.id));
  await command(readyId, 'duplicate');
  saved = await save();
  const fullCopy = saved.shots.filter(shot => !idsBeforeCopy.has(shot.id));
  assert.equal(fullCopy.length, 1);
  assert.equal(saved.shots.findIndex(shot => shot.id === fullCopy[0].id),
    saved.shots.findIndex(shot => shot.id === readyId) + 1, 'the copy is inserted directly after its source');
  await assertCameraContextPreserved('full copy of B');
  assert.equal(fullCopy[0].dialogues.length, project.shots[1].dialogues.length, 'a full copy keeps its real dialogue content');

  const idsBeforeStructure = new Set(saved.shots.map(shot => shot.id));
  await command(readyId, 'duplicate-structure');
  saved = await save();
  const structureCopy = saved.shots.filter(shot => !idsBeforeStructure.has(shot.id));
  assert.equal(structureCopy.length, 1);
  assert.equal(saved.shots.findIndex(shot => shot.id === structureCopy[0].id),
    saved.shots.findIndex(shot => shot.id === readyId) + 1);
  assert.equal(structureCopy[0].dialogues.length, 0);
  assert.equal(structureCopy[0].audioClips.length, 0);
  await assertCameraContextPreserved('structure copy of B');

  const idsBeforeAudioCopy = new Set(saved.shots.map(shot => shot.id));
  await command(readyId, 'duplicate-structure-with-audio');
  saved = await save();
  const audioCopy = saved.shots.filter(shot => !idsBeforeAudioCopy.has(shot.id));
  assert.equal(audioCopy.length, 1);
  assert(audioCopy[0].audioClips.length > 0 && audioCopy[0].audioClips.every(clip => clip.role !== 'dialogue'));
  assert.equal(audioCopy[0].dialogues.length, 0);
  await assertCameraContextPreserved('structure-with-audio copy of B');

  // #1556 P2-03: A has no private action & no BGM, while B has BOTH.
  // Saving a template from B must show B's private-action warning, B's keep-audio checkbox,
  // B's default name, and save B's snapshot without touching A.
  await command(readyId, 'save-template');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-template-dialog"]')), 'template save dialog for B');
  assert(await js(() => document.querySelector('[data-testid="shot-template-dialog"] [role="status"]')?.textContent?.includes('共享动作')),
    'template save dialog shows B private-action warning even though A has no private actions');
  assert(await js(() => Boolean(document.querySelector('[data-testid="shot-template-keep-audio"]'))),
    'template save dialog shows B non-dialogue audio option even though A has none');
  assert(await js(() => document.querySelector('[data-testid="shot-template-name-input"]').value.startsWith('Context renamed target B')),
    'template save default name comes from target B');
  await click(test('shot-template-keep-audio'));
  await click(test('shot-template-save-submit'));
  saved = await save();
  assert.equal(saved.shotTemplates.length, 1);
  assert(saved.shotTemplates[0].name.startsWith('Context renamed target B'));
  assert.equal(saved.shotTemplates[0].snapshot.durationMs, 3500);
  assert.equal(saved.shotTemplates[0].includeNonDialogueAudio, true);
  assert(saved.shotTemplates[0].snapshot.timelineEvents.some(event => event.type === 'character-action' && event.actionId === sharedActionId),
    'saved template from B downgrades B private action to its shared origin');
  await assertCameraContextPreserved('saving template from B');

  // Template saving from emptyId (no private actions, no BGM) reflects emptyId, not A or B.
  await command(emptyId, 'save-template');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-template-dialog"]')), 'template save dialog for emptyId');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-template-dialog"] [role="status"]')), null,
    'emptyId template dialog has no private-action warning');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-template-keep-audio"]')), null,
    'emptyId template dialog has no non-dialogue audio checkbox');
  await click(test('shot-template-save-submit'));
  saved = await save();
  assert.equal(saved.shotTemplates.length, 2);
  assert(saved.shotTemplates[1].name.startsWith('空镜头'), 'the template name defaults from the target Shot');
  assert.equal(saved.shotTemplates[1].snapshot.durationMs, 3348, 'the template snapshot carries the target Shot data');
  await assertCameraContextPreserved('saving template from emptyId');

  // #1559 P3-02: deleting an editing target clears its draft and Undo never resurrects the stale draft.
  await command(missingId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'open rename draft on missingId before delete');
  await input('[data-testid="shot-inline-rename-input"]', 'Stale missingId draft');
  // Deleting a non-current Shot while A has camera override + non-zero playhead preserves A's context.
  await js(() => { window.shotDeleteConfirmation = []; window.confirm = message => { window.shotDeleteConfirmation.push(message); return false; }; });
  await command(missingId, 'delete');
  await assertCameraContextPreserved('cancelling delete of missingId');
  await js(() => { window.confirm = message => { window.shotDeleteConfirmation.push(message); return true; }; });
  await command(missingId, 'delete');
  await wait(() => !document.querySelector('[data-testid="shot-inline-rename-input"]'), 'deleting target clears its inline edit draft');
  await click('[aria-label="撤销"]');
  await wait(id => Boolean(document.querySelector(`.shot-list-item[data-shot-id="${id}"]`)), 'Undo restores missingId', missingId);
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')), null,
    '#1559 P3-02: Undo restoring deleted target never resurrects stale draft');
  await click('[aria-label="重做"]');
  await wait(id => !document.querySelector(`.shot-list-item[data-shot-id="${id}"]`), 'Redo removes missingId again', missingId);
  saved = await save();
  assert(!saved.shots.some(shot => shot.id === missingId));
  await assertCameraContextPreserved('deleting non-current missingId');

  // #1556 P2-02: create from template and cross-project template import use the
  // high-level docked toolbar entry (not row menus).
  const shotsBeforeTemplateCreate = saved.shots.length;
  await click(test('resource-shot-from-template'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-template-dialog"]')), 'toolbar template create dialog');
  await click(test('shot-template-create-submit'));
  saved = await save();
  assert.equal(saved.shots.length, shotsBeforeTemplateCreate + 1);
  chosenRoot = sourceRoot;
  await click(test('resource-shot-from-template'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-template-dialog"]')), 'toolbar template cross-project dialog');
  await click(test('shot-template-import-cross-project'));
  await wait(() => Boolean(document.querySelector('[data-testid="project-resource-import-dialog"]')), 'real cross-project template chooser');
  // Reuse the actual import-dialog workflow, including its real dependency preview.
  await js(() => {
    const item = [...document.querySelectorAll('.project-resource-import-item')].find(node => node.textContent.includes('跨工程模板'));
    const checkbox = item?.querySelector('input[type="checkbox"]');
    if (!checkbox) throw new Error('Source Shot template must be available in the real chooser');
    if (!checkbox.checked) checkbox.click();
  });
  await wait(() => { const button = document.querySelector('[data-testid="project-resource-import-confirm"]'); return button && !button.disabled; }, 'real import preview');
  await click(test('project-resource-import-confirm'));
  await wait(() => !document.querySelector('[data-testid="project-resource-import-dialog"]'), 'formal template import complete');
  // Cross-project import already settles persistence via its Main-owned lease.
  // It instantiates the template as a Shot, not as another local template.
  saved = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
  assert.equal(saved.shotTemplates.length, 2);
  assert.equal(saved.shots.length, shotsBeforeTemplateCreate + 2);
  assert(saved.shots.some(shot => shot.name === '跨工程模板 镜头' && shot.layers.length > 0));
  assert(await js(() => document.querySelector('[data-testid="quick-action-save"]').dataset.saveState === 'saved'));
  // S03: top-of-list inline creation keeps existing rows visible, presets update draft only,
  // re-clicking create focuses existing draft, activity switch preserves draft, and commit appends + activates.
  const beforeInlineCreate = await state();
  const countBeforeInlineCreate = saved.shots.length;
  await click(test('resource-primary-action'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]')), 'top-of-list inline create row');
  assert.equal(await js(() => document.querySelectorAll('.shot-list-item').length), countBeforeInlineCreate,
    'inline create keeps the existing shot list visible underneath');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-create-duration"]').value), '3',
    'inline create defaults to 3s');
  // Clicking presets only updates the draft, never writes.
  await click(test('shot-inline-create-preset-5'));
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-create-duration"]').value), '5');
  assert.deepEqual(await state(), beforeInlineCreate, 'clicking a preset does not create a shot');
  await input('[data-testid="shot-inline-create-name"]', 'Created through desktop');
  // Re-clicking create focuses the existing draft instead of overwriting it.
  await click(test('resource-primary-action'));
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-create-name"]').value), 'Created through desktop',
    're-triggering create preserves the existing draft');
  // Switching resource activity AND entering Auto Scene preserve the valid inline create draft.
  const narrowCreateBox = await measureInlineEditBox(
    '[data-testid="shot-inline-create-name"]',
    '[data-testid="shot-inline-create-submit"]',
    '[data-testid="shot-inline-create-cancel"]',
  );
  assert(narrowCreateBox.inputWidth >= 85, 'narrow inline create name input has usable width: ' + JSON.stringify(narrowCreateBox));
  assert(narrowCreateBox.cancelRight <= narrowCreateBox.panelRight + 1, 'narrow inline create controls stay within panel: ' + JSON.stringify(narrowCreateBox));
  assert(narrowCreateBox.overflowX <= 1, 'narrow inline create produces no horizontal overflow: ' + JSON.stringify(narrowCreateBox));
  // #1562 F005: confirm/cancel icon buttons are square (~28x28px), presets & row duration triggers are compact (~24px), never 44px tall rectangles.
  const f005CreateMetrics = await js(() => {
    const box = sel => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { width: Math.round(r.width), height: Math.round(r.height) };
    };
    return {
      input: box('[data-testid="shot-inline-create-name"]'),
      confirm: box('[data-testid="shot-inline-create-submit"]'),
      cancel: box('[data-testid="shot-inline-create-cancel"]'),
      preset: box('[data-testid="shot-inline-create-preset-5"]'),
      rowDuration: box('.shot-list-item [data-testid="shot-inline-duration-trigger"]'),
    };
  });
  assert(f005CreateMetrics.confirm.width === 28 && f005CreateMetrics.confirm.height === 28,
    '#1562 F005: inline create confirm button is 28x28 square: ' + JSON.stringify(f005CreateMetrics));
  assert(f005CreateMetrics.cancel.width === 28 && f005CreateMetrics.cancel.height === 28,
    '#1562 F005: inline create cancel button is 28x28 square: ' + JSON.stringify(f005CreateMetrics));
  assert(f005CreateMetrics.input.height === 28,
    '#1562 F005: inline create input height matches 28px icon buttons: ' + JSON.stringify(f005CreateMetrics));
  assert(f005CreateMetrics.preset.height <= 26,
    '#1562 F005: duration preset pill is compact (<=26px): ' + JSON.stringify(f005CreateMetrics));
  assert(f005CreateMetrics.rowDuration.height <= 26,
    '#1562 F005: row duration button is compact (<=26px): ' + JSON.stringify(f005CreateMetrics));
  fs.writeFileSync(path.join(runRoot, 'f005-inline-create.png'), (await win.webContents.capturePage()).toPNG());
  await click('[data-testid="resource-activity-tabs"] [data-activity="assets"]');
  await delay(100);
  await click('[data-testid="resource-activity-tabs"] [data-activity="shots"]');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-create-name"]')?.value), 'Created through desktop',
    'activity switch preserves the valid inline create draft');
  await click(test('resource-shot-auto-scene'));
  await wait(() => Boolean(document.querySelector('.auto-scene-panel')), 'enter Auto Scene while create draft open');
  await click(test('resource-primary-action'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]')), 'return from Auto Scene restores inline create draft');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-create-name"]')?.value), 'Created through desktop',
    '#1558 P2-01: inline create draft survives Auto Scene round-trip');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-create-duration"]')?.value), '5',
    '#1558 P2-01: inline create duration preset survives Auto Scene round-trip');
  // Strict precision rejection on inline create (no silent rounding).
  await input('[data-testid="shot-inline-create-duration"]', '2.3456');
  await click(test('shot-inline-create-submit'));
  assert(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-create-error"]'))),
    'inline create rejects >3 decimal digits');
  assert.deepEqual(await state(), beforeInlineCreate, 'invalid inline create does not mutate Project');
  // Commit valid 5s duration -> appends to end and activates new shot.
  await click(test('shot-inline-create-preset-5'));
  await click(test('shot-inline-create-submit'));
  await wait(() => !document.querySelector('[data-testid="shot-inline-create-row"]'), 'inline create closes on commit');
  saved = await save();
  assert.equal(saved.shots.at(-1).name, 'Created through desktop', 'inline create appends the new shot to the end');
  assert.equal(saved.shots.at(-1).durationMs, 5000);
  assert.equal((await state()).selected, saved.shots.at(-1).id, 'inline create activates the newly created shot');
  await click(test('resource-shot-auto-scene'));
  await wait(() => Boolean(document.querySelector('.auto-scene-panel')), 'Auto Scene real component');
  await click(test('resource-primary-action'));

  // Deleting a non-current target keeps the current Shot and the real target name.
  await selectRow(emptyId);
  await js(() => { window.shotDeleteConfirmation = []; window.confirm = message => { window.shotDeleteConfirmation.push(message); return false; }; });
  const beforeForeignDelete = await state();
  await command(readyId, 'delete');
  assert.deepEqual(await state(), beforeForeignDelete, 'cancelling a foreign delete is a no-op');
  assert(await js(() => window.shotDeleteConfirmation[0].includes('Context renamed target B')),
    'the confirmation names the actual target Shot');
  await js(() => { window.confirm = message => { window.shotDeleteConfirmation.push(message); return true; }; });
  await command(readyId, 'delete');
  saved = await save();
  assert(!saved.shots.some(shot => shot.id === readyId));
  assert.equal((await state()).selected, emptyId, 'deleting a non-current Shot keeps the editing Shot');

  // S04 / #1560: production insertion-style drag-and-drop reorder verification.
  const shotIdsOrder = () => js(() => [...document.querySelectorAll('.shot-list-item')].map(el => el.dataset.shotId));
  const shotOrderBadges = () => js(() => [...document.querySelectorAll('.shot-list-item .shot-list-item-order')].map(el => el.textContent.trim()));
  const startDragOver = async (sourceId, targetId, edge) => {
    await js((sourceId, targetId, edge) => {
      const transfer = new DataTransfer();
      window.__shotDragTransfer = transfer;
      const from = document.querySelector(`.shot-list-item[data-shot-id="${sourceId}"]`);
      const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
      const r = target.getBoundingClientRect();
      const clientY = edge === 'before' ? r.top + r.height * 0.25 : r.top + r.height * 0.75;
      from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY }));
    }, sourceId, targetId, edge);
    await delay(50);
    return js((sourceId, targetId, edge) => {
      const from = document.querySelector(`.shot-list-item[data-shot-id="${sourceId}"]`);
      const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
      return {
        sourceDragging: from?.dataset.shotDragging ?? null,
        targetEdge: target?.dataset.shotDropEdge ?? null,
        pseudoHeight: target
          ? (edge === 'before'
              ? getComputedStyle(target, '::before').height
              : getComputedStyle(target, '::after').height)
          : null,
      };
    }, sourceId, targetId, edge);
  };
  const finishDragDrop = (sourceId, targetId, edge, doDrop = true) => js((sourceId, targetId, edge, doDrop) => {
    const transfer = window.__shotDragTransfer ?? new DataTransfer();
    const from = document.querySelector(`.shot-list-item[data-shot-id="${sourceId}"]`);
    const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
    if (doDrop && target) {
      const r = target.getBoundingClientRect();
      const clientY = edge === 'before' ? r.top + r.height * 0.25 : r.top + r.height * 0.75;
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY }));
    }
    if (from) {
      from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
    }
    delete window.__shotDragTransfer;
  }, sourceId, targetId, edge, doDrop);

  const initialOrder = await shotIdsOrder();
  assert(initialOrder.length >= 4, 'S04 reorder requires at least 4 shots: ' + JSON.stringify(initialOrder));
  const [s0, s1, s2, ...restShots] = initialOrder;
  const sLast = initialOrder.at(-1);
  assert.equal((await state()).selected, emptyId, 'current shot before S04 reorder is emptyId');

  // Open an S03 inline create draft on top of list to prove valid drafts survive reordering.
  await click(test('resource-primary-action'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]')), 'open create draft during S04 reorder');
  await input('[data-testid="shot-inline-create-name"]', 'Draft kept across reorder');
  const beforeReorder = await state();
  const geometryBeforeDrag = await geometry();

  // 1) Insertion line visibility & zero geometry shift on valid hover, cleared on dragleave & dragend.
  const hoverBefore = await startDragOver(sLast, s0, 'before');
  assert.equal(hoverBefore.sourceDragging, 'true', 'dragged row receives dragging state');
  assert.equal(hoverBefore.targetEdge, 'before', 'upper half of target row shows before insertion line');
  assert.equal(hoverBefore.pseudoHeight, '2px', 'before insertion line renders 2px overlay bar');
  assert.deepEqual(await geometry(), geometryBeforeDrag, 'insertion line never shifts row geometry');
  // Move across midpoint to lower half -> updates immediately to 'after'.
  await js((targetId) => {
    const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
    const r = target.getBoundingClientRect();
    target.dispatchEvent(new DragEvent('dragover', {
      bubbles: true, cancelable: true, dataTransfer: window.__shotDragTransfer, clientY: r.top + r.height * 0.75,
    }));
  }, s0);
  await delay(50);
  const hoverAfter = await js((targetId) => {
    const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
    return {
      targetEdge: target.dataset.shotDropEdge ?? null,
      pseudoHeight: getComputedStyle(target, '::after').height,
    };
  }, s0);
  assert.equal(hoverAfter.targetEdge, 'after', 'lower half of target row shows after insertion line');
  assert.equal(hoverAfter.pseudoHeight, '2px', 'after insertion line renders 2px overlay bar');
  assert.deepEqual(await geometry(), geometryBeforeDrag, 'after insertion line never shifts row geometry');
  // dragleave outside <ol> clears insertion line; dragend without drop is a no-op.
  await js(() => {
    const list = document.querySelector('.shot-list ol');
    list.dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: document.body }));
  });
  await delay(60);
  assert.equal(await js(() => document.querySelector('[data-shot-drop-edge]')), null, 'dragleave outside list clears insertion line');
  await finishDragDrop(sLast, s0, 'before', false);
  await delay(60);
  assert.deepEqual(await state(), beforeReorder, 'dragend without drop never mutates Project/History');

  // 2) Escape cancellation during drag clears preview and blocks subsequent drop.
  await startDragOver(sLast, s0, 'before');
  await key('Escape');
  assert.equal(await js(() => document.querySelector('[data-shot-drop-edge]')), null, 'Escape clears insertion line');
  assert.equal(await js(() => document.querySelector('[data-shot-dragging="true"]')), null, 'Escape clears dragging state');
  await finishDragDrop(sLast, s0, 'before', true);
  await delay(60);
  assert.deepEqual(await state(), beforeReorder, 'drop after Escape cancel is rejected as no-op');

  // 3) Same-row & adjacent net-zero drops show no insertion line and never write.
  const selfHover = await startDragOver(s0, s0, 'before');
  assert.equal(selfHover.targetEdge, null, 'same-row hover shows no insertion line');
  await finishDragDrop(s0, s0, 'before', true);
  assert.deepEqual(await state(), beforeReorder, 'same-row drop is net-zero');

  const adjDownNoOp = await startDragOver(s0, s1, 'before');
  assert.equal(adjDownNoOp.targetEdge, null, 'adjacent down-before net-zero shows no insertion line');
  await finishDragDrop(s0, s1, 'before', true);
  assert.deepEqual(await state(), beforeReorder, 'adjacent down-before drop is net-zero');

  const adjUpNoOp = await startDragOver(s1, s0, 'after');
  assert.equal(adjUpNoOp.targetEdge, null, 'adjacent up-after net-zero shows no insertion line');
  await finishDragDrop(s1, s0, 'after', true);
  assert.deepEqual(await state(), beforeReorder, 'adjacent up-after drop is net-zero');

  // 4) External drop (no internal dragstart) & drag from disallowed editing control are ignored.
  await js((sourceId, targetId) => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', 'external-payload');
    const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
    const r = target.getBoundingClientRect();
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: r.top + r.height * 0.25 }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: r.top + r.height * 0.25 }));
    // Drag started on duration button must be prevented.
    const durationBtn = document.querySelector(`.shot-list-item[data-shot-id="${sourceId}"] [data-testid="shot-inline-duration-trigger"]`);
    const dragEvt = new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() });
    durationBtn.dispatchEvent(dragEvt);
    if (!dragEvt.defaultPrevented) throw new Error('dragstart from duration button was not prevented');
  }, sLast, s0);
  await delay(60);
  assert.deepEqual(await state(), beforeReorder, 'external drop and disallowed control drag are inert');

  // 5) Move last -> before first (upward to start): single formal move, single History, order badges updated, S03 draft & selection preserved.
  await startDragOver(sLast, s0, 'before');
  await finishDragDrop(sLast, s0, 'before', true);
  await wait(id => document.querySelector('.shot-list-item')?.dataset.shotId === id, 'last shot moved to first', sLast);
  const afterUpToStart = await state();
  assert.equal(afterUpToStart.revision, beforeReorder.revision + 1, 'valid reorder bumps revision once');
  assert.equal(afterUpToStart.undo, beforeReorder.undo + 1, 'valid reorder creates one History entry');
  assert.equal(afterUpToStart.selected, emptyId, 'reordering never changes current selected Shot');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-create-name"]')?.value), 'Draft kept across reorder',
    'reordering preserves open S03 inline create draft');
  assert.deepEqual(await shotOrderBadges(), initialOrder.map((_, idx) => String(idx + 1).padStart(2, '0')),
    'order badges reflect new formal order');

  // 6) Move first (sLast) -> after s2 (downward): verify exact order, Undo/Redo, and save persistence.
  await startDragOver(sLast, s2, 'after');
  await finishDragDrop(sLast, s2, 'after', true);
  const expectedAfterDown = [s0, s1, s2, sLast, ...restShots.filter(id => id !== sLast)];
  await wait(expected => JSON.stringify([...document.querySelectorAll('.shot-list-item')].map(el => el.dataset.shotId)) === expected,
    'downward after reorder settled', JSON.stringify(expectedAfterDown));
  assert.equal((await state()).undo, beforeReorder.undo + 2, 'downward reorder adds one History entry');

  // Order invalidation mid-drag (Undo changes shot order while dragging -> stale drop rejected).
  await startDragOver(s0, s2, 'after');
  await click('[aria-label="撤销"]');
  const expectedAfterUndo1 = [sLast, s0, s1, s2, ...restShots.filter(id => id !== sLast)];
  await wait(expected => JSON.stringify([...document.querySelectorAll('.shot-list-item')].map(el => el.dataset.shotId)) === expected,
    'Undo restored previous shot order', JSON.stringify(expectedAfterUndo1));
  assert.equal(await js(() => document.querySelector('[data-shot-drop-edge]')), null,
    'order mutation mid-drag clears insertion preview');
  const stateAfterUndo1 = await state();
  await finishDragDrop(s0, s2, 'after', true);
  await delay(60);
  assert.deepEqual(await state(), stateAfterUndo1, 'stale drop after mid-drag order change is rejected');
  // Redo reapplies exact downward order, then Undo back to [sLast, ...] so sLast is at index 0 for subsequent S02 delete test.
  await click('[aria-label="重做"]');
  await wait(expected => JSON.stringify([...document.querySelectorAll('.shot-list-item')].map(el => el.dataset.shotId)) === expected,
    'Redo reapplied downward shot order', JSON.stringify(expectedAfterDown));
  await click('[aria-label="撤销"]');
  await wait(expected => JSON.stringify([...document.querySelectorAll('.shot-list-item')].map(el => el.dataset.shotId)) === expected,
    'Undo back to sLast at index 0', JSON.stringify(expectedAfterUndo1));

  // Cancel the temporary create draft before saving & running #1561 real-mouse CDP checks.
  await click(test('shot-inline-create-cancel'));
  saved = await save();
  assert.equal(saved.shots[0].id, sLast, 'saved project.json persists reordered first shot');

  // #1561 real Chromium/CDP mouse drag-and-drop regression:
  // Uses genuine Input.dispatchMouseEvent + Input.setInterceptDrags + Input.dispatchDragEvent
  // so Chromium itself performs drag initiation, hit-testing, and native edge auto-scrolling.
  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  let interceptedDrag = null;
  const onDebuggerMessage = (_event, method, params) => {
    if (method === 'Input.dragIntercepted') interceptedDrag = params.data;
  };
  dbg.on('message', onDebuggerMessage);
  let realMouseEvidence;
  let longScrollMetrics;
  try {
    await dbg.sendCommand('Input.setInterceptDrags', { enabled: true });

    const cdpStartDrag = async (fromPt, moveDeltaY = 24) => {
      interceptedDrag = null;
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromPt.x, y: fromPt.y });
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: fromPt.x, y: fromPt.y, button: 'left', buttons: 1, clickCount: 1 });
      for (let step = 1; step <= 6; step += 1) {
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: fromPt.x,
          y: Math.round(fromPt.y + (moveDeltaY * step) / 6),
          button: 'left',
          buttons: 1,
        });
        await delay(25);
        if (interceptedDrag) break;
      }
      return interceptedDrag;
    };

    const cdpDragAndDrop = async (fromPt, toPt, options = {}) => {
      const dragData = await cdpStartDrag(fromPt, toPt.y >= fromPt.y ? 24 : -24);
      if (!dragData) {
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toPt.x, y: toPt.y, button: 'left', buttons: 0, clickCount: 1 });
        await delay(80);
        return { started: false, dropEdge: null, dropId: null };
      }
      await dbg.sendCommand('Input.dispatchDragEvent', { type: 'dragEnter', x: toPt.x, y: toPt.y, data: dragData });
      await dbg.sendCommand('Input.dispatchDragEvent', { type: 'dragOver', x: toPt.x, y: toPt.y, data: dragData });
      await delay(60);
      const mid = await js(() => ({
        dropEdge: document.querySelector('[data-shot-drop-edge]')?.dataset.shotDropEdge ?? null,
        dropId: document.querySelector('[data-shot-drop-edge]')?.dataset.shotId ?? null,
      }));
      if (options.cancel) {
        await dbg.sendCommand('Input.dispatchDragEvent', { type: 'dragCancel', x: toPt.x, y: toPt.y, data: dragData });
      } else {
        await dbg.sendCommand('Input.dispatchDragEvent', { type: 'drop', x: toPt.x, y: toPt.y, data: dragData });
      }
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toPt.x, y: toPt.y, button: 'left', buttons: 0, clickCount: 1 });
      await delay(90);
      return { started: true, ...mid };
    };

    // P2-01: real mouse drags starting on duration button, more button, and inline edit controls must NOT start row reorder.
    const beforeRealMouse = await state();
    const orderBeforeRealMouse = await shotIdsOrder();
    const p2Points = await js(() => {
      const items = [...document.querySelectorAll('.shot-list-item')];
      const center = el => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      };
      const row2 = items[2].getBoundingClientRect();
      return {
        durationBtn: center(items[0].querySelector('[data-testid="shot-inline-duration-trigger"]')),
        moreBtn: center(items[0].querySelector('[data-testid="shot-quick-more"]')),
        orderHandle: center(items[0].querySelector('.shot-list-item-order')),
        targetRow2Bottom: { x: Math.round(row2.x + row2.width / 2), y: Math.round(row2.y + row2.height * 0.75) },
      };
    });
    const durDrag = await cdpDragAndDrop(p2Points.durationBtn, p2Points.targetRow2Bottom);
    assert.equal(durDrag.started, false, '#1561 P2-01: real mouse drag from duration button never starts row reorder');
    assert.deepEqual(await shotIdsOrder(), orderBeforeRealMouse, '#1561 P2-01: duration button drag leaves order untouched');
    assert.deepEqual(await state(), beforeRealMouse, '#1561 P2-01: duration button drag leaves revision/History/selection untouched');
    // Close duration editor if the pointer release clicked inside or left it open.
    if (await js(() => Boolean(document.querySelector('[data-testid="shot-inline-duration-cancel"]')))) {
      await click(test('shot-inline-duration-cancel'));
    }

    // Hover row 0 so more button is pointer-events: auto, then attempt real mouse drag from more button.
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p2Points.moreBtn.x, y: p2Points.moreBtn.y });
    await delay(40);
    const moreDrag = await cdpDragAndDrop(p2Points.moreBtn, p2Points.targetRow2Bottom);
    assert.equal(moreDrag.started, false, '#1561 P2-01: real mouse drag from more button never starts row reorder');
    assert.deepEqual(await shotIdsOrder(), orderBeforeRealMouse, '#1561 P2-01: more button drag leaves order untouched');
    assert.deepEqual(await state(), beforeRealMouse, '#1561 P2-01: more button drag leaves revision/History/selection untouched');
    if (await js(() => Boolean(document.querySelector('.shot-quick-docked-menu[data-state="open"]')))) {
      await key('Escape');
    }

    // Open inline rename on row 0 and verify dragging from the input or apply button does not start row reorder.
    await command(orderBeforeRealMouse[0], 'rename');
    await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'open rename for P2-01 drag check');
    await input('[data-testid="shot-inline-rename-input"]', 'Edit draft protected');
    const f005RenameMetrics = await js(() => {
      const box = sel => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { width: Math.round(r.width), height: Math.round(r.height) };
      };
      return {
        input: box('[data-testid="shot-inline-rename-input"]'),
        apply: box('[data-testid="shot-inline-rename-apply"]'),
        cancel: box('[data-testid="shot-inline-rename-cancel"]'),
      };
    });
    assert(f005RenameMetrics.apply.width === 28 && f005RenameMetrics.apply.height === 28 &&
      f005RenameMetrics.cancel.width === 28 && f005RenameMetrics.cancel.height === 28 &&
      f005RenameMetrics.input.height === 28,
      '#1562 F005: inline rename confirm/cancel buttons are 28x28 aligned with input: ' + JSON.stringify(f005RenameMetrics));
    fs.writeFileSync(path.join(runRoot, 'f005-inline-rename.png'), (await win.webContents.capturePage()).toPNG());
    const editPts = await js(() => {
      const center = sel => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      };
      return {
        input: center('[data-testid="shot-inline-rename-input"]'),
        apply: center('[data-testid="shot-inline-rename-apply"]'),
      };
    });
    const inputDrag = await cdpDragAndDrop(editPts.input, p2Points.targetRow2Bottom);
    assert.equal(inputDrag.started, false, '#1561 P2-01: dragging from inline rename input never starts row reorder');
    const applyDrag = await cdpDragAndDrop(editPts.apply, p2Points.targetRow2Bottom);
    assert.equal(applyDrag.started, false, '#1561 P2-01: dragging from inline rename apply button never starts row reorder');
    assert.equal(await js(() => document.querySelector('[data-testid="shot-inline-rename-input"]')?.value), 'Edit draft protected',
      '#1561 P2-01: inline edit draft stays intact after blocked drags');
    await click(test('shot-inline-rename-cancel'));
    await wait(() => !document.querySelector('[data-testid="shot-inline-rename-input"]'), 'close rename after P2-01 check');

    // P3-01: real mouse drag onto the exact 2px inter-row gap (where the visible insertion line renders)
    // MUST show the insertion line and commit ONCE with exact order and zero double-commit!
    const gapPts = await js(() => {
      const items = [...document.querySelectorAll('.shot-list-item')];
      const r0 = items[0].getBoundingClientRect();
      const r1 = items[1].getBoundingClientRect();
      const r2 = items[2].getBoundingClientRect();
      const r3 = items[3].getBoundingClientRect();
      const rLast = items.at(-1).getBoundingClientRect();
      const order0 = items[0].querySelector('.shot-list-item-order').getBoundingClientRect();
      return {
        from0: { x: Math.round(order0.x + order0.width / 2), y: Math.round(order0.y + order0.height / 2) },
        adjNoOpGap: { x: Math.round(r0.x + r0.width / 2), y: Math.round((r0.bottom + r1.top) / 2) },
        gapBetween2And3: { x: Math.round(r2.x + r2.width / 2), y: Math.round((r2.bottom + r3.top) / 2) },
        topEdgeLine: { x: Math.round(r0.x + r0.width / 2), y: Math.round(r0.top - 2) },
        bottomEdgeLine: { x: Math.round(rLast.x + rLast.width / 2), y: Math.round(rLast.bottom + 2) },
        outsideList: { x: Math.round(rLast.x + rLast.width / 2), y: Math.round(rLast.bottom + 40) },
      };
    });
    // Adjacent net-zero 2px gap (row 0 onto gap between row 0 and row 1): no insertion line, zero mutation.
    const noOpGapDrag = await cdpDragAndDrop(gapPts.from0, gapPts.adjNoOpGap);
    assert.equal(noOpGapDrag.started, true, '#1561 P2-01: legitimate row drag still starts immediately after blocked control drags');
    assert.equal(noOpGapDrag.dropEdge, null, '#1561 P3-01: adjacent net-zero 2px gap shows no insertion line');
    assert.deepEqual(await state(), beforeRealMouse, '#1561 P3-01: adjacent net-zero 2px gap drop writes nothing');

    // Out-of-bounds drop outside list: clears insertion line, zero mutation.
    const outsideDrag = await cdpDragAndDrop(gapPts.from0, gapPts.outsideList);
    assert.equal(outsideDrag.dropEdge, null, '#1561 P3-01: pointer outside droppable list clears insertion line');
    assert.deepEqual(await state(), beforeRealMouse, '#1561 P3-01: out-of-bounds drop writes nothing');

    // Exact 2px gap between row 2 and row 3: shows insertion line AND commits ONCE!
    const gapDrag = await cdpDragAndDrop(gapPts.from0, gapPts.gapBetween2And3);
    assert(gapDrag.started && gapDrag.dropEdge !== null, '#1561 P3-01: exact 2px inter-row gap displays visible insertion line: ' + JSON.stringify(gapDrag));
    const expectedAfterGap = [orderBeforeRealMouse[1], orderBeforeRealMouse[2], orderBeforeRealMouse[0], ...orderBeforeRealMouse.slice(3)];
    assert.deepEqual(await shotIdsOrder(), expectedAfterGap, '#1561 P3-01: dropping right on the 2px gap commits exact order');
    const afterGapState = await state();
    assert.equal(afterGapState.revision, beforeRealMouse.revision + 1, '#1561 P3-01: gap drop commits exactly once (no li+ol double-commit)');
    assert.equal(afterGapState.undo, beforeRealMouse.undo + 1, '#1561 P3-01: gap drop records exactly one History entry');

    // Drag row 2 (which is now orderBeforeRealMouse[0]) back onto first row's top edge line (r0.top - 2)!
    const fromMoved0 = await js(() => {
      const order2 = document.querySelectorAll('.shot-list-item')[2].querySelector('.shot-list-item-order').getBoundingClientRect();
      return { x: Math.round(order2.x + order2.width / 2), y: Math.round(order2.y + order2.height / 2) };
    });
    const topEdgeDrag = await cdpDragAndDrop(fromMoved0, gapPts.topEdgeLine);
    assert.equal(topEdgeDrag.dropEdge, 'before', '#1561 P3-01: first-row top insertion line resolves to before');
    assert.deepEqual(await shotIdsOrder(), orderBeforeRealMouse, '#1561 P3-01: dropping on first-row top insertion line moves back to index 0');
    assert.equal((await state()).undo, beforeRealMouse.undo + 2, '#1561 P3-01: top-edge drop records one History entry');
    // Undo both real-mouse moves cleanly back to saved baseline.
    await click('[aria-label="撤销"]');
    await click('[aria-label="撤销"]');
    assert.deepEqual(await shotIdsOrder(), orderBeforeRealMouse, '#1561 P3-01: Undo restores exact baseline order');

    // 7) Long-list native edge auto-scroll during REAL mouse drag:
    // Duplicate until the real scroll container overflows, then drag the first row to the bottom edge
    // of the scroll container and verify Chromium natively scrolls scrollTop > 0 and drops onto a
    // previously off-screen target, then stops scrolling after drop/cancel.
    const findShotScroller = () => js(() => {
      let el = document.querySelector('.shot-list');
      while (el && el !== document.body) {
        const style = getComputedStyle(el);
        if (
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          el.scrollHeight > el.clientHeight + 120
        ) {
          const r = el.getBoundingClientRect();
          return {
            className: el.className,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            scrollTop: el.scrollTop,
            rect: { top: r.top, bottom: r.bottom, left: r.left, width: r.width },
          };
        }
        el = el.parentElement;
      }
      return null;
    });
    let longListAdded = 0;
    while (longListAdded < 14) {
      if (await findShotScroller()) break;
      await command(sLast, 'duplicate');
      longListAdded += 1;
    }
    const scrollerBefore = await findShotScroller();
    assert(scrollerBefore && scrollerBefore.scrollHeight > scrollerBefore.clientHeight + 120,
      'S04 long-list actually overflows: ' + JSON.stringify(scrollerBefore));
    const longOrderBefore = await shotIdsOrder();
    const topItemId = longOrderBefore[0];
    // Reset scrollTop to 0 and start a real mouse drag on row 0.
    const topStartPt = await js(() => {
      const scroller = document.querySelector('.resource-activity-body');
      scroller.scrollTop = 0;
      const r = document.querySelector('.shot-list-item .shot-list-item-order').getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    const edgeBottomPt = {
      x: Math.round(scrollerBefore.rect.left + scrollerBefore.rect.width / 2),
      y: Math.round(scrollerBefore.rect.bottom - 8),
    };
    const longDragData = await cdpStartDrag(topStartPt, 24);
    assert(longDragData, '#1561: long-list real mouse drag started');
    await dbg.sendCommand('Input.dispatchDragEvent', { type: 'dragEnter', x: edgeBottomPt.x, y: edgeBottomPt.y, data: longDragData });
    // Hover at the bottom edge of the scroll container without manually mutating scrollTop.
    for (let tick = 0; tick < 18; tick += 1) {
      await dbg.sendCommand('Input.dispatchDragEvent', { type: 'dragOver', x: edgeBottomPt.x, y: edgeBottomPt.y, data: longDragData });
      await delay(50);
    }
    const afterEdgeScroll = await findShotScroller();
    assert(afterEdgeScroll.scrollTop > 20,
      '#1561: native Chromium edge auto-scroll advanced scrollTop during real drag: ' + JSON.stringify(afterEdgeScroll));
    // Drop onto whatever previously off-screen row is now under the bottom edge!
    await dbg.sendCommand('Input.dispatchDragEvent', { type: 'drop', x: edgeBottomPt.x, y: edgeBottomPt.y, data: longDragData });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: edgeBottomPt.x, y: edgeBottomPt.y, button: 'left', buttons: 0, clickCount: 1 });
    await delay(120);
    const scrollAfterDrop = (await findShotScroller()).scrollTop;
    await delay(200);
    const scrollAfterSettle = (await findShotScroller()).scrollTop;
    assert.equal(scrollAfterSettle, scrollAfterDrop, '#1561: native edge auto-scroll stops cleanly after drop');
    const longOrderAfter = await shotIdsOrder();
    assert(longOrderAfter.indexOf(topItemId) > 2,
      '#1561: edge-scrolled drop moved top shot down onto a previously off-screen target: index=' + longOrderAfter.indexOf(topItemId));
    longScrollMetrics = {
      className: afterEdgeScroll.className,
      scrollHeight: afterEdgeScroll.scrollHeight,
      clientHeight: afterEdgeScroll.clientHeight,
      scrollTop: afterEdgeScroll.scrollTop,
      movedToIndex: longOrderAfter.indexOf(topItemId),
    };
    realMouseEvidence = {
      inputPath: 'Electron webContents.debugger CDP Input.dispatchMouseEvent + Input.setInterceptDrags + Input.dispatchDragEvent',
      durationButtonBlocked: !durDrag.started,
      moreButtonBlocked: !moreDrag.started,
      inlineEditBlocked: !inputDrag.started && !applyDrag.started,
      gap2pxDropCommittedOnce: true,
      topEdgeDropCommittedOnce: true,
      nativeEdgeAutoScrollPx: afterEdgeScroll.scrollTop,
    };

    // Undo the long-list reorder + temporary duplicates cleanly.
    for (let u = 0; u < longListAdded + 1; u += 1) {
      await click('[aria-label="撤销"]');
    }
    await wait(expected => JSON.stringify([...document.querySelectorAll('.shot-list-item')].map(el => el.dataset.shotId)) === expected,
      'Undo restored pre-long-list order', JSON.stringify(expectedAfterUndo1));
  } finally {
    dbg.removeListener('message', onDebuggerMessage);
    await dbg.sendCommand('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
    if (dbg.isAttached()) dbg.detach();
  }
  // After Undoing all temporary long-list duplicates + reorder, we are back at the saved state.
  if (await js(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState !== 'saved')) {
    saved = await save();
  } else {
    saved = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
  }
  const fromId = sLast;
  assert.equal(saved.shots[0].id, fromId);
  await selectRow(fromId);
  await js(() => { window.shotDeleteConfirmation = []; window.confirm = message => { window.shotDeleteConfirmation.push(message); return false; }; });
  const beforeDelete = await state();
  await openRowMenu(fromId);
  // A real Dockview sash sits above the portal layer unless the menu clears it.
  assert(await js(() => {
    const item = document.querySelector('.shot-quick-docked-menu[data-state="open"] [data-testid="shot-quick-delete"]');
    const box = item.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return Boolean(hit && (hit === item || item.contains(hit)));
  }), 'workbench chrome never covers a portalled menu item');
  await key('Escape');
  await command(fromId, 'delete');
  assert.deepEqual(await state(), beforeDelete, 'cancel deletion is a no-op');
  assert(await js(() => window.shotDeleteConfirmation[0].includes('Created through desktop')));
  await js(() => { window.confirm = message => { window.shotDeleteConfirmation.push(message); return true; }; });
  await command(fromId, 'delete'); saved = await save(); assert(!saved.shots.some(s => s.id === fromId));
  // Deleting the current first Shot falls back to the next Shot.
  assert.equal((await state()).selected, saved.shots[0].id, 'deleting the current first Shot falls back to the next one');

  // #1556/#1557: zero-shot desktop/docked project supports inline creation at top,
  // template creation, and cross-project template import from the docked toolbar.
  for (const shot of [...saved.shots]) {
    await command(shot.id, 'delete');
  }
  await wait(() => document.querySelectorAll('.shot-list-item').length === 0 && Boolean(document.querySelector('.shot-list-empty')), 'zero-shot empty state');
  const f004EmptyMetrics = await js(() => {
    const el = document.querySelector('[data-testid="shot-list-empty"]');
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      text: el.textContent.trim(),
      childElementCount: el.childElementCount,
      textAlign: style.textAlign,
      height: Math.round(rect.height),
      overflowX: Math.round(el.scrollWidth - el.clientWidth),
    };
  });
  assert.equal(f004EmptyMetrics.text, '暂无镜头，点击 + 新建', '#1562 F004: docked empty state uses concise single-line copy');
  assert.equal(f004EmptyMetrics.childElementCount, 0, '#1562 F004: docked empty state has no extra heading/card children');
  assert.equal(f004EmptyMetrics.textAlign, 'center', '#1562 F004: docked empty state is horizontally centered');
  assert(f004EmptyMetrics.overflowX <= 1, '#1562 F004: docked empty state has no horizontal overflow: ' + JSON.stringify(f004EmptyMetrics));
  fs.writeFileSync(path.join(runRoot, 'f004-empty-state.png'), (await win.webContents.capturePage()).toPNG());
  saved = await save();
  assert.equal(saved.shots.length, 0);
  // Zero-shot inline creation at top of list:
  await click(test('resource-primary-action'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]')), 'zero-shot inline create row');
  await input('[data-testid="shot-inline-create-name"]', '零镜头原位新建');
  await click(test('shot-inline-create-preset-1'));
  await click(test('shot-inline-create-submit'));
  saved = await save();
  assert.equal(saved.shots.length, 1, 'inline created a shot in a zero-shot project');
  assert.equal(saved.shots[0].name, '零镜头原位新建');
  assert.equal(saved.shots[0].durationMs, 1000);
  await command(saved.shots[0].id, 'delete');
  await wait(() => document.querySelectorAll('.shot-list-item').length === 0 && Boolean(document.querySelector('.shot-list-empty')), 'returned to zero-shot for template create');
  saved = await save();
  assert.equal(saved.shots.length, 0);
  await click(test('resource-shot-from-template'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-template-dialog"]')), 'zero-shot template create dialog');
  await click(test('shot-template-create-submit'));
  saved = await save();
  assert.equal(saved.shots.length, 1, 'created a shot from saved template in a zero-shot project');
  // Delete back to zero shots and verify cross-project template import from zero shots.
  await command(saved.shots[0].id, 'delete');
  await wait(() => document.querySelectorAll('.shot-list-item').length === 0 && Boolean(document.querySelector('.shot-list-empty')), 'returned to zero-shot empty state');
  saved = await save();
  assert.equal(saved.shots.length, 0);
  chosenRoot = sourceRoot;
  await click(test('resource-shot-from-template'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-template-dialog"]')), 'zero-shot cross-project template dialog');
  await click(test('shot-template-import-cross-project'));
  await wait(() => Boolean(document.querySelector('[data-testid="project-resource-import-dialog"]')), 'zero-shot cross-project import chooser');
  await js(() => {
    const item = [...document.querySelectorAll('.project-resource-import-item')].find(node => node.textContent.includes('跨工程模板'));
    const checkbox = item?.querySelector('input[type="checkbox"]');
    if (!checkbox) throw new Error('Source Shot template must be available in zero-shot chooser');
    if (!checkbox.checked) checkbox.click();
  });
  await wait(() => { const button = document.querySelector('[data-testid="project-resource-import-confirm"]'); return button && !button.disabled; }, 'zero-shot real import preview');
  await click(test('project-resource-import-confirm'));
  await wait(() => !document.querySelector('[data-testid="project-resource-import-dialog"]'), 'zero-shot formal template import complete');
  saved = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
  assert.equal(saved.shots.length, 1, 'imported a shot from cross-project template in a zero-shot project');
  assert.equal(saved.shots[0].name, '跨工程模板 镜头');

  // #1559 P3-02: switching project / reopening same path mints a new projectInstanceId and clears open drafts.
  const remainingShotId = saved.shots[0].id;
  await click(test('resource-primary-action'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]')), 'open create draft before project switch');
  await input('[data-testid="shot-inline-create-name"]', 'Stale create draft');
  await command(remainingShotId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'open rename draft before project switch');
  await input('[data-testid="shot-inline-rename-input"]', 'Stale rename draft');
  const openProjectViaFileMenu = async (targetRoot) => {
    chosenRoot = targetRoot;
    await click(test('workbench-file-menu'));
    await wait(() => [...document.querySelectorAll('[role="menuitem"]')].some(n => n.textContent.includes('打开项目')), 'file menu open');
    const openItemPoint = await js(() => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find(n => n.textContent.includes('打开项目'));
      if (!item) return null;
      const r = item.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    assert(openItemPoint, 'reachable File -> Open Project menu item');
    win.webContents.sendInputEvent({ type: 'mouseMove', ...openItemPoint });
    win.webContents.sendInputEvent({ type: 'mouseDown', ...openItemPoint, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', ...openItemPoint, button: 'left', clickCount: 1 });
  };
  await openProjectViaFileMenu(sourceRoot);
  await wait(() => Number(document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision) === 0,
    'switched to sourceRoot with fresh revision 0');
  await click('[data-testid="resource-activity-tabs"] [data-activity="shots"]');
  await wait(() => document.querySelectorAll('.shot-list-item').length >= 1, 'sourceRoot shots visible');
  assert.equal(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]'))), false,
    '#1559 P3-02: switching project clears stale inline create draft');
  assert.equal(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]'))), false,
    '#1559 P3-02: switching project clears stale inline rename draft');
  // Reopen the original projectRoot (same path & same shot ID, new projectInstanceId): drafts never resurrect.
  await openProjectViaFileMenu(projectRoot);
  await wait(() => document.querySelector('[data-testid="resource-activity-tabs"] [data-activity="shots"]')?.getAttribute('aria-pressed') === 'false',
    'resource dock remounted after reopening projectRoot');
  await click('[data-testid="resource-activity-tabs"] [data-activity="shots"]');
  await wait(id => Boolean(document.querySelector(`.shot-list-item[data-shot-id="${id}"]`)), 'same-path reopen shows same shot ID', remainingShotId);
  assert.equal(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]'))), false,
    '#1559 P3-02: same-path reopen never resurrects stale inline create draft');
  assert.equal(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]'))), false,
    '#1559 P3-02: same-path reopen never resurrects stale inline rename draft even with identical shot ID');

  // #1560 evidence boundary: direct close + reopen of the exact same projectRoot (without switching to another project).
  await click(test('resource-primary-action'));
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]')), 'open create draft before direct close+reopen');
  await input('[data-testid="shot-inline-create-name"]', 'Direct close stale create');
  await command(remainingShotId, 'rename');
  await wait(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]')), 'open rename draft before direct close+reopen');
  await input('[data-testid="shot-inline-rename-input"]', 'Direct close stale rename');
  await click(test('workbench-file-menu'));
  await wait(() => Boolean(document.querySelector('[data-testid="quick-action-close"]')), 'file menu open for direct close');
  await click(test('quick-action-close'));
  await wait(() => Boolean(document.querySelector('[data-testid="open-project"]')), 'returned to launcher after direct close');
  chosenRoot = projectRoot;
  await click(test('open-project'));
  await wait(() => Boolean(document.querySelector('[data-testid="workbench-dock"]')), 'directly reopened same projectRoot');
  await click('[data-testid="resource-activity-tabs"] [data-activity="shots"]');
  await wait(id => Boolean(document.querySelector(`.shot-list-item[data-shot-id="${id}"]`)), 'direct same-path reopen shows same shot ID', remainingShotId);
  assert.equal(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-create-row"]'))), false,
    '#1560: direct close+reopen of same path never resurrects inline create draft');
  assert.equal(await js(() => Boolean(document.querySelector('[data-testid="shot-inline-rename-input"]'))), false,
    '#1560: direct close+reopen of same path never resurrects inline rename draft');

  await wait(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved', 'final settled save');
  const evidence = { runRoot, host, defaultGeometry, narrowGeometry, loading, colors, focus, menuRect, wideRect,
    audioTargetItems, silentTargetItems, duplicateNameError, durationBoundaryError,
    beforeForeign, beforeCameraForeign, longScrollMetrics, realMouseEvidence,
    f004EmptyMetrics, f005CreateMetrics,
    savedShots: saved.shots.map(s => ({ id: s.id, name: s.name, durationMs: s.durationMs })),
    templates: saved.shotTemplates.map(t => t.name), history: await state(),
    limits: 'Generated representative project with real bundled assets. Encoder error is an explicit injected failure; real Chromium CDP mouse drag & native edge auto-scroll verified, while physical OS cursor feel and Owner UAT remain separate.' };
  fs.writeFileSync(path.join(runRoot, 'results.json'), JSON.stringify(evidence, null, 2));
  fs.writeFileSync(path.join(runRoot, 'desktop-shots.png'), (await win.webContents.capturePage()).toPNG());
  console.log('PASS #1554/#1555/#1556 desktop/docked shots: ' + path.join(runRoot, 'results.json'));
  assert(emptyId && missingId);
}
run().then(() => app.exit(0)).catch(async error => {
  console.error(error);
  if (win) {
    fs.writeFileSync(path.join(runRoot, 'failure.png'), (await win.webContents.capturePage()).toPNG());
    fs.writeFileSync(path.join(runRoot, 'failure.txt'), await js(() => document.body.innerText));
    fs.writeFileSync(path.join(runRoot, 'failure-state.json'), JSON.stringify(await js(() => ({
      status: document.querySelector('.shot-manager-status')?.textContent ?? null,
      confirmation: window.shotDeleteConfirmation ?? null,
      menuOpen: Boolean(document.querySelector('.shot-quick-docked-menu')),
      selected: document.querySelector('.shot-list-item-selected')?.dataset.shotId ?? null,
      rows: [...document.querySelectorAll('.shot-list-item')].map(row => row.dataset.shotId),
      active: document.activeElement?.dataset.testid ?? document.activeElement?.tagName ?? null,
    })), null, 2));
  }
  console.error('Evidence: ' + runRoot);
  app.exit(1);
});
