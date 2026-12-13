// R06-G (#1503) focused Electron check: a two-shot project previews the whole
// sequence, reports the shot count and switches the shot label across the boundary.
// Run after `pnpm build`:
//   electron scripts/verify-r06-preview-multishot.cjs
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-preview-multishot');
const projectRoot = path.join(acceptance, 'preview.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.rmSync(projectRoot, { recursive: true, force: true });
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Multi Shot';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
const secondShot = JSON.parse(JSON.stringify(demo.shots[0]));
secondShot.id = '50000000-0000-4000-8000-000000000002';
secondShot.name = 'Second';
demo.shots.push(secondShot);
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });

const originalShow = dialog.showOpenDialog;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectRoot] });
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

const timecode = () => js(() => {
  const status = document.querySelector('[data-testid="product-preview-timecode"]');
  if (!status) return '';
  return [...status.childNodes].map(node => node instanceof window.HTMLInputElement ? node.value : node.textContent).join('').trim();
});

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
  const before = await state();
  const shots = await js(() => [...document.querySelectorAll('[data-testid="workbench-command-bar"] select option')].map(node => node.textContent.trim()));
  assert.equal(shots.length, 2, 'the workbench exposes both shots: ' + JSON.stringify(shots));

  const opened = await js(() => {
    const trigger = [...document.querySelectorAll('[data-testid="workbench-command-bar"] button')]
      .find(node => node.textContent.trim() === '视图');
    if (!trigger) return false;
    trigger.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.click();
    return true;
  });
  assert.equal(opened, true, 'the view menu is reachable');
  await waitFor(() => Boolean(document.querySelector('[data-testid="quick-action-preview"]')), 'preview menu item');
  await js(() => {
    const item = document.querySelector('[data-testid="quick-action-preview"]');
    item?.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    item?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-overlay"]')), 'product preview overlay');
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-play"]')), 'preview playback control');
  const shotRange = await timecode();
  assert(shotRange.startsWith('镜头 1 / 2'), 'the preview reports the project shot count: ' + shotRange);
  assert(shotRange.includes('0:03.00'), 'the shot range covers the current shot only: ' + shotRange);

  const switchedRange = await js(() => {
    const control = document.querySelector('[data-testid="product-preview-range"]');
    const option = control
      ? [...control.querySelectorAll('button')].find(node => node.textContent.trim() === '整个项目')
      : null;
    option?.click();
    return Boolean(option);
  });
  assert.equal(switchedRange, true, 'the preview exposes the whole-project range');
  await delay(700);
  const start = await timecode();
  assert(start.startsWith('镜头 1 / 2'), 'the project range keeps the shot position: ' + start);
  assert(start.includes('0:06.00'), 'the project range covers both shots: ' + start);

  const alreadyPlaying = await js(() => Boolean(document.querySelector('[data-testid="product-preview-pause"]')));
  if (!alreadyPlaying) {
    await js(() => {
      document.querySelector('[data-testid="product-preview-play"]')?.click();
      return true;
    });
  }
  let crossedNow = '';
  for (let index = 0; index < 40; index += 1) {
    crossedNow = await timecode();
    if (crossedNow.startsWith('镜头 2')) break;
    await delay(500);
  }
  assert(crossedNow.startsWith('镜头 2 / 2'), 'whole-project playback advances into the second shot: ' + crossedNow);
  assert(crossedNow.includes('0:06.00'), 'the project range keeps the full duration while crossing shots: ' + crossedNow);
  const crossed = crossedNow;
  assert.deepEqual(await state(), before, 'previewing a multi-shot project does not write the project');

  fs.writeFileSync(path.join(acceptance, 'preview-multishot.json'), JSON.stringify({ shots, shotRange, start, crossed, alreadyPlaying, before }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'preview-multishot.png'), (await win.webContents.capturePage()).toPNG());

  await js(() => { document.querySelector('[data-testid="product-preview-close"]')?.click(); return true; });
  await waitFor(() => !document.querySelector('[data-testid="product-preview-overlay"]'), 'preview closed');
  assert.deepEqual(await state(), before, 'closing the multi-shot preview leaves the project untouched');
  console.log('R06 multishot preview check:', JSON.stringify({ shots, shotRange, start, crossed, alreadyPlaying, before }));
  console.log('R06-G whole-project playback crosses into the second shot without project writes');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
