// Real Project Center lifecycle. Native dialog results select only isolated fixture paths.
// Relocation/identity, recovery and storage fault cases remain in the existing
// day14/recovery/close lifecycle integration suites and R06 recovery verifiers.
/* global document */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const base = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/project-center');
fs.mkdirSync(base, { recursive: true });
const runRoot = fs.mkdtempSync(path.join(base, 'run-'));
app.setPath('userData', path.join(runRoot, 'profile'));
process.env.VITE_DEV_SERVER_URL = '';
const demoRoot = path.join(__dirname, '../demo-project');
const fixture = path.join(runRoot, '示例 工程.pandastage');
fs.mkdirSync(fixture);
fs.cpSync(path.join(demoRoot, 'assets'), path.join(fixture, 'assets'), { recursive: true });
const projectFile = path.join(fixture, 'project.json');
const demo = JSON.parse(fs.readFileSync(path.join(demoRoot, 'project-v1.example.json'), 'utf8'));
const fixtureName = 'Project Center existing project';
const newName = '新项目 创建';
demo.name = fixtureName;
for (const asset of demo.assets) {
  asset.sha256 = createHash('sha256').update(fs.readFileSync(path.join(demoRoot, asset.relativePath))).digest('hex');
}
fs.writeFileSync(projectFile, JSON.stringify(demo));
const editLayerId = demo.shots[0].layers.find(layer => layer.id !== demo.shots[0].backgroundLayerId).id;
const lockButton = '[data-layer-id="' + editLayerId + '"] [aria-label="锁定图层"]';
const test = id => `[data-testid="${id}"]`;
let choose = runRoot;
let chooserCalls = 0;
dialog.showOpenDialog = async () => {
  chooserCalls++;
  return { canceled: !choose, filePaths: choose ? [choose] : [] };
};
require('../dist-electron/main/index.js');

let win;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);

async function wait(fn, context, ...args) {
  for (let i = 0; i < 150; i++) {
    const value = await js(fn, ...args);
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out: ' + context + ' · ' + await js(() => document.body.innerText.slice(-2000)));
}

async function click(selector, label) {
  const point = await wait((selector, label) => {
    const element = [...document.querySelectorAll(selector)].find(node =>
      !node.disabled && node.getAttribute('aria-disabled') !== 'true' &&
      (label == null || node.textContent.trim() === label) && node.getClientRects().length);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  }, label ?? selector, selector, label);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  for (const type of ['mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  }
}

const file = () => click(test('workbench-file-menu'));
const namedEditor = name => wait(name =>
  document.querySelector('.workbench-project-name')?.textContent.trim() === name &&
  Boolean(document.querySelector('[data-testid="workbench-dock"]')), name, name);
const center = () => wait(() => Boolean(document.querySelector('[data-testid="open-project"]')), 'Project Center');
const dirtyState = () => js(() => ({
  state: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState,
  undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount,
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision,
  layer: document.querySelector('[data-testid="right-inspector"]')?.dataset.selectedLayerId,
}));

async function run() {
  await app.whenReady();
  for (let i = 0; i < 100 && !win; i++) {
    win = BrowserWindow.getAllWindows()[0];
    if (!win) await delay(100);
  }
  assert(win, 'production window started');
  win.setSize(1440, 900);
  win.show();
  win.focus();
  await center();

  await click(test('new-project-button'));
  await wait(() => document.querySelector('[data-testid="new-project-dialog"]')?.contains(document.activeElement),
    'new project dialog owns focus');
  assert(await js(() => {
    const background = document.querySelector('[data-testid="open-project"]');
    background.focus();
    return document.querySelector('[data-testid="new-project-dialog"]').contains(document.activeElement);
  }), 'project chooser is not focusable while the dialog is open');
  await click(test('new-project-cancel'));
  await wait(() => document.activeElement?.dataset.testid === 'new-project-button', 'focus returns to opener');
  await click(test('new-project-button'));
  await click(test('new-project-choose-directory'));
  await wait(dir => document.querySelector('[data-testid="new-project-parent-directory"]')?.value === dir, 'target directory', runRoot);
  await click(test('new-project-name'));
  await win.webContents.insertText(newName);
  await wait(name => document.querySelector('[data-testid="new-project-name"]')?.value === name,
    'native new project name', newName);
  await click(test('new-project-confirm'));
  await namedEditor(newName);
  const created = JSON.parse(fs.readFileSync(path.join(runRoot, newName + '.pandastage', 'project.json'), 'utf8'));
  assert.equal(created.name, newName);
  assert.notEqual(created.id, demo.id);

  // Cancelling the chooser preserves the new project; accepting a different
  // folder switches the actual Main/Renderer session instead of rebuilding it in a stub.
  choose = null;
  const beforeCancel = chooserCalls;
  await file();
  await click('[role="menuitem"]', '打开项目…');
  for (let i = 0; i < 100 && chooserCalls === beforeCancel; i++) await delay(20);
  assert.equal(chooserCalls, beforeCancel + 1);
  await namedEditor(newName);
  choose = fixture;
  await file();
  await click('[role="menuitem"]', '打开项目…');
  await namedEditor(fixtureName);
  await click(lockButton);
  await wait(() => document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount === '1', 'one committed edit');
  const edit = await dirtyState();
  assert.equal(edit.state, 'dirty');

  await file();
  await click(test('quick-action-home'));
  await center();
  assert.match(await js(() => document.querySelector('[data-testid="project-center-save-state"]').textContent), /有未保存更改/u);
  await click(test('return-to-editor'));
  await namedEditor(fixtureName);
  assert.deepEqual(await dirtyState(), edit, 'return keeps the current session and History');

  await file();
  await click(test('quick-action-close'));
  await click(test('close-confirm-cancel'));
  await wait(() => !document.querySelector('[data-testid="close-confirm-dialog"]'), 'cancel close');
  assert.deepEqual(await dirtyState(), edit, 'cancelling close keeps the edit');
  await file();
  await click(test('quick-action-close'));
  await click(test('close-confirm-save'));
  await center();
  const persisted = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
  assert.equal(persisted.id, demo.id);
  assert.equal(persisted.shots[0].layers.find(layer => layer.id === editLayerId)?.locked, true);

  await click(test('open-project'));
  await namedEditor(fixtureName);
  const reopened = await dirtyState();
  assert.equal(reopened.state, 'saved');
  assert.equal(reopened.undo, '0', 'History is scoped to the closed session');
  assert(await js(id => Boolean(document.querySelector('[data-layer-id="' + id + '"] [aria-label="解锁图层"]')), editLayerId),
    'reopen consumes the saved layer state');
  console.log('Project Center create, chooser cancel/switch, dirty return, close/cancel, save/reopen passed.');
}

run().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
