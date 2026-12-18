// R06-G (#1503) focused Electron check: the standalone product preview owns
// playback while open, exposes play/pause/seek/close, and never writes the Project.
// Run after `pnpm build`:
//   electron scripts/verify-preview-controls.cjs
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');
const { openProductPreview } = require('./lib/verification-menus.cjs');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-preview');
const projectRoot = path.join(acceptance, 'preview.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Preview';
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

  await openProductPreview(win);
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-overlay"]')), 'product preview overlay');
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-play-pause"]:enabled')), 'preview playback control is ready');
  assert.equal(await js(() => document.querySelector('[data-testid="product-preview-overlay"]')?.dataset.previewPlaying), 'false', 'independent preview starts paused');
  const overlay = await js(() => ({
    overlay: Boolean(document.querySelector('[data-testid="product-preview-overlay"]')),
    scrubber: Boolean(document.querySelector('[data-testid="product-preview-scrubber"]')),
    timecode: (document.querySelector('[data-testid="product-preview-timecode"]')?.textContent ?? '').trim(),
    close: Boolean(document.querySelector('[data-testid="product-preview-close"]')),
    editorBlocked: Boolean(document.querySelector('[data-testid="project-canvas-stage"]')?.closest('[inert]')),
  }));
  assert.equal(overlay.scrubber, true, 'the preview exposes a seek control');
  assert.equal(overlay.close, true, 'the preview exposes a close control');

  const startTime = await timecode();
  await js(() => { document.querySelector('[data-testid="product-preview-play-pause"]')?.click(); return true; });
  await waitFor(() => Number(document.querySelector('[data-testid="product-preview-overlay"]')?.dataset.previewProjectTime) > 50, 'preview clock advances');
  const playingTime = await timecode();
  assert.notEqual(playingTime, startTime, 'play advances the preview timecode');
  const pauseVisible = await js(() => Boolean(document.querySelector('[data-testid="product-preview-pause"]')));
  if (pauseVisible) {
    await js(() => { document.querySelector('[data-testid="product-preview-pause"]')?.click(); return true; });
  } else {
    await js(() => { document.querySelector('[data-testid="product-preview-play-pause"]')?.click(); return true; });
  }
  await delay(400);
  const pausedTime = await timecode();
  await delay(500);
  assert.equal(await timecode(), pausedTime, 'pause holds the preview timecode');

  await js(() => {
    const scrubber = document.querySelector('[data-testid="product-preview-scrubber"]');
    if (!scrubber) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(scrubber, String(Number(scrubber.max) / 2));
    scrubber.dispatchEvent(new window.Event('input', { bubbles: true }));
    scrubber.dispatchEvent(new window.Event('change', { bubbles: true }));
    return true;
  });
  await delay(500);
  const seekTime = await timecode();
  assert.notEqual(seekTime, pausedTime, 'the seek control moves the preview position');
  assert.deepEqual(await state(), before, 'watching the product preview does not write the project');

  // Start before the boundary and observe the running clock reach the end by itself.
  const target = await js(() => {
    const scrubber = document.querySelector('[data-testid="product-preview-scrubber"]');
    const nearEnd = Math.max(0, Number(scrubber.max) - 600);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(scrubber, String(nearEnd));
    scrubber.dispatchEvent(new window.Event('input', { bubbles: true }));
    scrubber.dispatchEvent(new window.Event('change', { bubbles: true }));
    return nearEnd;
  });
  await waitFor(() => document.querySelector('[data-testid="product-preview-overlay"]')?.dataset.previewPlaying === 'false', 'seek remains paused');
  await js(() => document.querySelector('[data-testid="product-preview-play-pause"]').click());
  await waitFor(() => document.querySelector('[data-testid="product-preview-overlay"]')?.dataset.previewPlaying === 'true', 'near-end playback starts');
  const endState = await waitFor(() => {
    const overlay = document.querySelector('[data-testid="product-preview-overlay"]');
    const scrubber = document.querySelector('[data-testid="product-preview-scrubber"]');
    return overlay?.dataset.previewPlaying === 'false' &&
      Boolean(document.querySelector('[data-testid="product-preview-replay"]:enabled')) && scrubber &&
      Math.abs(Number(scrubber.max) - Number(scrubber.value)) <= 1 &&
      { finalMs: Number(scrubber.value) };
  }, 'preview naturally stops on the last frame');
  assert(endState.finalMs > target, 'playback must actually progress after the seek');
  await js(() => document.querySelector('[data-testid="product-preview-replay"]').click());
  const replayMs = await waitFor(() => {
    const overlay = document.querySelector('[data-testid="product-preview-overlay"]');
    const value = Number(document.querySelector('[data-testid="product-preview-scrubber"]')?.value);
    return overlay?.dataset.previewPlaying === 'true' && value > 0 && value < 500 && value;
  }, 'replay advances from the start');
  assert.deepEqual(await state(), before, 'reaching the end and replaying do not write the project');

  fs.writeFileSync(path.join(acceptance, 'preview.json'), JSON.stringify({ overlay, before, timeline: [startTime, playingTime, pausedTime, seekTime], endState, replayMs }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'preview.png'), (await win.webContents.capturePage()).toPNG());

  await js(() => { document.querySelector('[data-testid="product-preview-close"]')?.click(); return true; });
  await waitFor(() => !document.querySelector('[data-testid="product-preview-overlay"]'), 'preview closed');
  assert.deepEqual(await state(), before, 'closing the preview leaves the project untouched');
  console.log('R06 preview check:', JSON.stringify({ overlay, before, timeline: [startTime, playingTime, pausedTime, seekTime], endState }));
  console.log('R06-G product preview plays, pauses, seeks, parks at the end and closes without project writes');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
