// R06-G (#1503) focused Electron check: a missing audio source degrades the
// product preview with a real warning while the picture keeps playing.
// Run after `pnpm build`:
//   electron scripts/verify-r06-preview-audio.cjs
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-preview-audio');
const projectRoot = path.join(acceptance, 'preview.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.rmSync(projectRoot, { recursive: true, force: true });
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Preview Audio';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
demo.assets = demo.assets.map(asset => asset.kind === 'audio'
  ? { ...asset, relativePath: 'assets/missing-dialogue.wav' }
  : asset);
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });
fs.rmSync(path.join(projectRoot, 'assets', 'opening-dialogue.wav'), { force: true });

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

const timecode = () => js(() => (document.querySelector('[data-testid="product-preview-timecode"]')?.textContent ?? '').trim());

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

  await js(() => {
    const trigger = [...document.querySelectorAll('[data-testid="workbench-command-bar"] button')]
      .find(node => node.textContent.trim() === '视图');
    if (!trigger) return false;
    trigger.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.click();
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="quick-action-preview"]')), 'preview menu item');
  await js(() => {
    const item = document.querySelector('[data-testid="quick-action-preview"]');
    item?.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    item?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-overlay"]')), 'product preview overlay');
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-play"]')), 'preview playback control');

  const wasPlaying = await js(() => Boolean(document.querySelector('[data-testid="product-preview-pause"]')));
  if (!wasPlaying) {
    await js(() => { document.querySelector('[data-testid="product-preview-play"]')?.click(); return true; });
  }
  const warning = await waitFor(
    () => document.querySelector('[data-testid="product-preview-audio-warning"]')?.textContent?.trim() || null,
    'preview audio warning',
  );
  assert(/音频|无法预览/.test(warning), 'the preview explains the missing audio: ' + warning);
  await delay(600);
  const progress = await timecode();
  assert(!progress.includes('0:00.00 /'), 'the picture keeps playing while audio degrades: ' + progress);
  assert.deepEqual(await state(), before, 'a degraded audio preview does not write the project');

  fs.writeFileSync(path.join(acceptance, 'preview-audio.json'), JSON.stringify({ warning, progress, before }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'preview-audio.png'), (await win.webContents.capturePage()).toPNG());
  await js(() => { document.querySelector('[data-testid="product-preview-close"]')?.click(); return true; });
  await waitFor(() => !document.querySelector('[data-testid="product-preview-overlay"]'), 'preview closed');
  assert.deepEqual(await state(), before, 'closing the degraded preview leaves the project untouched');
  console.log('R06 preview audio check:', JSON.stringify({ warning, progress, before }));
  console.log('R06-G missing preview audio degrades with a real warning and keeps playing');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
