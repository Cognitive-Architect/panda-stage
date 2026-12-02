// Run after pnpm build: pnpm exec electron scripts/verify-issue1554-docked-shots.cjs
// Real production Main/preload/EditorShell/Dockview. Native pointer/key input,
// real asset reads, formal Shot commands, History and saved project assertions.
// Only thumbnail error is deliberately fault-injected (canvas encoder failure).
/* global document, window, MutationObserver, HTMLCanvasElement, HTMLInputElement, DataTransfer, DragEvent, getComputedStyle */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');
const root = path.resolve(__dirname, '..');
const base = 'D:/PandaStage-Acceptance/issue1554-docked-shots';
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
  const host = await js(() => ({
    shell: document.querySelector('[data-testid="editor-layout"]').dataset.shellMode,
    docked: document.querySelector('[data-testid="resource-activity-dock"]').dataset.resourceDocked,
    presentation: document.querySelector('[data-testid="shot-manager"]').dataset.shotPresentation,
    width: document.querySelector('.left-workspace').getBoundingClientRect().width,
    duplicateHeadings: [...document.querySelectorAll('.shot-manager-heading, .shot-list-heading')].filter(node => node.getBoundingClientRect().height > 0).length,
  }));
  assert.equal(host.shell, 'desktop'); assert.equal(host.docked, 'true'); assert.equal(host.presentation, 'docked');
  assert.equal(host.duplicateHeadings, 0); assert(Math.abs(host.width - 260) < 10, JSON.stringify(host));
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
    const panel = document.querySelector('.left-workspace').getBoundingClientRect();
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
  await click(row(readyId) + ' .shot-list-item-main');
  assert.equal((await state()).selected, readyId);
  assert.equal((await state()).revision, before.revision);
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
  await command(readyId, 'rename');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]')), 'native edit dialog above clipping');
  assert(await js(() => document.activeElement?.getAttribute('aria-label') === '镜头名称'), 'rename input receives keyboard focus');
  const beforeCancel = await state();
  await input('[aria-label="镜头名称"]', 'Cancelled name');
  await key('Escape');
  assert(await js(() => !document.querySelector('.shot-quick-docked-editor[open]')));
  assert.deepEqual(await state(), beforeCancel, 'cancelled edit leaves Project revision and History unchanged');
  assert(await js(id => document.activeElement?.dataset.testid === 'shot-quick-more' &&
    document.activeElement.closest('.shot-list-item')?.dataset.shotId === id, readyId), 'cancelled edit restores the source row trigger focus');
  await command(readyId, 'rename');
  assert.equal(await js(() => document.querySelector('[aria-label="镜头名称"]').value),
    project.shots.find(shot => shot.id === readyId).name, 'reopened rename uses the formal name, not the cancelled draft');
  assert(await js(() => document.querySelector('[data-testid="shot-quick-rename-apply"]').disabled),
    'unchanged reopened name cannot submit');
  await input('[aria-label="镜头名称"]', 'Renamed real Shot');
  await click(test('shot-quick-rename-apply'));
  let saved = await save();
  assert.equal(saved.shots.find(s => s.id === readyId).name, 'Renamed real Shot');
  assert.equal((await state()).undo, before.undo + 1);
  await click('[aria-label="撤销"]');
  await wait(() => document.querySelector('.shot-list-item-selected strong').textContent !== 'Renamed real Shot', 'Undo actual rename');
  await click('[aria-label="重做"]');

  // #1554 follow-up: preserve exact millisecond input and reset cancelled drafts.
  await click(row(emptyId) + ' .shot-list-item-main');
  const beforePrecision = await state();
  assert.equal(beforePrecision.selected, emptyId);
  const durationInputSelector = '[aria-label="镜头时长（秒）"]';
  await command(emptyId, 'duration');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]')), 'precise duration editor');
  assert.equal(await js(selector => document.querySelector(selector).value, durationInputSelector),
    '3.347', 'opening the editor preserves the formal 3347ms value');
  assert(await js(selector => document.querySelector(selector).checkValidity(), durationInputSelector),
    'the exact millisecond value is a valid native number input');
  assert(await js(() => document.querySelector('[data-testid="shot-quick-duration-apply"]').disabled),
    'unchanged duration cannot submit');
  await key('Enter');
  assert.deepEqual(await state(), beforePrecision, 'unchanged Enter does not change Project or History');

  await input(durationInputSelector, '0.4');
  assert.equal(await js(selector => document.querySelector(selector).getAttribute('aria-invalid'), durationInputSelector),
    'true', 'invalid duration exposes its field error');
  await click(test('shot-quick-duration-cancel'));
  assert(await js(() => !document.querySelector('.shot-quick-docked-editor[open]')));
  assert.deepEqual(await state(), beforePrecision, 'duration cancellation does not mutate Project or History');
  await command(emptyId, 'duration');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]')), 'reopened duration editor');
  assert.equal(await js(selector => document.querySelector(selector).value, durationInputSelector),
    '3.347', 'reopened duration uses the formal value, not the cancelled draft');
  assert.equal(await js(selector => document.querySelector(selector).getAttribute('aria-invalid'), durationInputSelector),
    'false', 'reopening clears stale validation feedback');
  assert(await js(() => document.querySelector('[data-testid="shot-quick-duration-apply"]').disabled));
  await input(durationInputSelector, '3.348');
  assert(await js(selector => document.querySelector(selector).checkValidity(), durationInputSelector),
    'a one-millisecond change is valid');
  await click(test('shot-quick-duration-apply'));
  assert.equal((await state()).revision, beforePrecision.revision + 1);
  assert.equal((await state()).undo, beforePrecision.undo + 1);
  saved = await save();
  assert.equal(saved.shots.find(s => s.id === emptyId).durationMs, 3348,
    'formal save preserves the exact one-millisecond change');

  // S02 / #1556: every row owns a discoverable object entry, and operating on
  // a foreign row B never disturbs A's full editing context (layer selection,
  // camera selection, non-zero playhead, revision, and History).
  assert.equal(await js(() => document.querySelectorAll('.shot-list-item [data-testid="shot-quick-more"]').length),
    saved.shots.length, 'every docked row exposes its own more entry');
  await click(row(firstId) + ' .shot-list-item-main');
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

  // #1556 P2-01: formal business rejections (duplicate name & content-boundary
  // duration) stay visible inside the modal dialog without closing, preserve
  // draft/focus/target, do not duplicate into background status, and keep A intact.
  await openRowContextMenu(readyId);
  await delay(150);
  await click('.shot-quick-docked-menu[data-state="open"] [data-testid="shot-quick-rename"]');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]')), 'target-bound rename from the context menu');
  await input('[aria-label="镜头名称"]', '真实合成与故障反馈');
  await click(test('shot-quick-rename-apply'));
  assert(await js(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]'))),
    'duplicate name rejection keeps rename dialog open');
  const duplicateNameError = await js(() => document.querySelector('[data-testid="shot-quick-rename-error"]')?.textContent?.trim() ?? '');
  assert(duplicateNameError.length > 0, 'duplicate name rejection is visible inline in the dialog');
  assert.equal(await js(() => document.querySelector('.shot-manager-status')?.textContent?.trim() ?? ''), '',
    'dialog error is not duplicated into background status');
  assert.equal(await js(() => document.querySelector('[aria-label="镜头名称"]').value), '真实合成与故障反馈',
    'duplicate name rejection preserves the user draft');
  assert(await js(() => document.activeElement?.getAttribute('aria-label') === '镜头名称'),
    'duplicate name rejection preserves focus on the rename input');
  assert.deepEqual(await contextState(), beforeForeign, 'rejected rename does not mutate Project/History or A context');
  await key('Escape');
  assert(await js(() => !document.querySelector('.shot-quick-docked-editor[open]')));
  await command(readyId, 'rename');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]')), 'reopen rename after error');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-quick-rename-error"]')), null,
    'reopening after cancel clears rename session error');
  assert.equal(await js(() => document.querySelector('[aria-label="镜头名称"]').getAttribute('aria-invalid')), 'false');
  await input('[aria-label="镜头名称"]', 'Context renamed target B');
  await click(test('shot-quick-rename-apply'));
  saved = await save();
  assert.equal(saved.shots.find(s => s.id === readyId).name, 'Context renamed target B');
  await assertLayerContextPreserved('renaming B');
  assert.equal((await state()).undo, beforeForeign.undo + 1);

  // Content-boundary duration rejection on B (0.5s is valid >= 0.5s but shorter than B's dialogue/action).
  const beforeDurationError = await contextState();
  await command(readyId, 'duration');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]')), 'target B duration editor');
  await input(durationInputSelector, '0.5');
  await click(test('shot-quick-duration-apply'));
  assert(await js(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]'))),
    'content-boundary duration rejection keeps duration dialog open');
  const durationBoundaryError = await js(() => document.querySelector('[data-testid="shot-quick-duration-error"]')?.textContent?.trim() ?? '');
  assert(durationBoundaryError.length > 0, 'content-boundary duration rejection is visible inline in the dialog');
  assert.equal(await js(() => document.querySelector('.shot-manager-status')?.textContent?.trim() ?? ''), '',
    'duration dialog error is not duplicated into background status');
  assert.equal(await js(selector => document.querySelector(selector).value, durationInputSelector), '0.5',
    'content-boundary rejection preserves the duration draft');
  assert(await js(() => document.activeElement?.getAttribute('aria-label') === '镜头时长（秒）'),
    'content-boundary rejection preserves focus on the duration input');
  assert.deepEqual(await contextState(), beforeDurationError, 'rejected duration does not mutate Project/History or A context');
  await click(test('shot-quick-duration-cancel'));
  await command(readyId, 'duration');
  await wait(() => Boolean(document.querySelector('.shot-quick-docked-editor[open]')), 'reopen duration after error');
  assert.equal(await js(() => document.querySelector('[data-testid="shot-quick-duration-error"]')), null,
    'reopening clears duration session error');
  assert.equal(await js(selector => document.querySelector(selector).getAttribute('aria-invalid'), durationInputSelector), 'false');
  await input(durationInputSelector, '3.500');
  await click(test('shot-quick-duration-apply'));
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

  // Deleting a non-current Shot while A has camera override + non-zero playhead preserves A's context.
  await js(() => { window.shotDeleteConfirmation = []; window.confirm = message => { window.shotDeleteConfirmation.push(message); return false; }; });
  await command(missingId, 'delete');
  await assertCameraContextPreserved('cancelling delete of missingId');
  await js(() => { window.confirm = message => { window.shotDeleteConfirmation.push(message); return true; }; });
  await command(missingId, 'delete');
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
  await click(test('resource-primary-action'));
  await input('.shot-create-form input:not([type="number"])', 'Created through desktop');
  await click('.shot-create-form button[type="submit"]');
  saved = await save(); assert(saved.shots.some(s => s.name === 'Created through desktop'));
  await click(test('resource-shot-auto-scene'));
  await wait(() => Boolean(document.querySelector('.auto-scene-panel')), 'Auto Scene real component');
  await click(test('resource-primary-action'));

  // Deleting a non-current target keeps the current Shot and the real target name.
  await click(row(emptyId) + ' .shot-list-item-main');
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

  // Keep the existing drop-to-index algorithm: only verify current event wiring.
  const fromId = saved.shots.at(-1).id;
  await js((fromId, targetId) => {
    const transfer = new DataTransfer(); transfer.setData('application/x-panda-stage-shot', fromId);
    const from = document.querySelector(`.shot-list-item[data-shot-id="${fromId}"]`);
    const target = document.querySelector(`.shot-list-item[data-shot-id="${targetId}"]`);
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
  }, fromId, firstId);
  saved = await save(); assert.equal(saved.shots[0].id, fromId);
  await click(row(fromId) + ' .shot-list-item-main');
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

  // #1556 P2-02: zero-shot desktop/docked project still creates from saved
  // template and enters cross-project template import from the docked toolbar.
  for (const shot of [...saved.shots]) {
    await command(shot.id, 'delete');
  }
  await wait(() => document.querySelectorAll('.shot-list-item').length === 0 && Boolean(document.querySelector('.shot-list-empty')), 'zero-shot empty state');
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

  await wait(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved', 'final settled save');
  const evidence = { runRoot, host, defaultGeometry, narrowGeometry, loading, colors, focus, menuRect, wideRect,
    audioTargetItems, silentTargetItems, duplicateNameError, durationBoundaryError,
    beforeForeign, beforeCameraForeign,
    savedShots: saved.shots.map(s => ({ id: s.id, name: s.name, durationMs: s.durationMs })),
    templates: saved.shotTemplates.map(t => t.name), history: await state(),
    limits: 'Generated representative project with real bundled assets. Encoder error is an explicit injected failure; native DnD cursor feel and Owner UAT are not claimed.' };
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
