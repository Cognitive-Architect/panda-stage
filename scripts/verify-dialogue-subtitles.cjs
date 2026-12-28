// R06-E (#1498) focused Electron check: the desktop subtitle workspace still
// creates single and batch pending subtitles through the real business path.
// Run after `pnpm build`:
//   electron scripts/verify-dialogue-subtitles.cjs
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-subtitles');
const projectRoot = path.join(acceptance, 'subtitles.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Subtitles';
// The shipping demo already has a timed line. Start the isolated authoring
// fixture with an empty subtitle workspace and no linked dialogue audio.
demo.shots[0].dialogues = [];
demo.shots[0].audioClips = demo.shots[0].audioClips.filter(clip => clip.role !== 'dialogue');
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
  pending: document.querySelectorAll('[data-testid="dialogue-untimed-select"]').length,
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
  dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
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
  await js(() => { document.querySelector('[data-testid="right-activity-rail-subtitles"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="dialogue-sheet"]')), 'subtitle workspace');
  await delay(400);

  const empty = await js(() => ({
    empty: Boolean(document.querySelector('[data-testid="timeline-subtitle-empty"]')),
    action: Boolean(document.querySelector('[data-testid="subtitle-workspace-empty-action"]')),
    text: (document.querySelector('[data-testid="dialogue-sheet"]')?.innerText ?? '').slice(0, 120),
  }));
  assert.equal(empty.empty, true, 'the subtitle workspace starts from its empty state');
  assert.equal(empty.action, true, 'the empty state offers the create action');

  await js(() => { document.querySelector('[data-testid="subtitle-workspace-empty-action"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="dialogue-add-text"]')), 'single authoring');
  assert.equal(await js(() => document.querySelector('[data-testid="dialogue-add"]')?.disabled), true,
    'the single entry cannot be submitted before a speaker and text exist');

  const speaker = await js(() => {
    const picker = document.querySelector('[data-testid="dialogue-add-speaker"]');
    const option = picker ? [...picker.querySelectorAll('button')].find(node => node.textContent.includes('Panda')) : null;
    option?.click();
    return option ? option.textContent.trim() : null;
  });
  assert.equal(speaker, 'Panda', 'the real project character can be bound as the speaker');
  await delay(300);
  await js(() => {
    const area = document.querySelector('[data-testid="dialogue-add-text"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(area, 'R06 单条字幕');
    area.dispatchEvent(new window.Event('input', { bubbles: true }));
    return true;
  });
  await delay(300);
  assert.equal(await js(() => document.querySelector('[data-testid="dialogue-add"]')?.disabled), false,
    'a bound speaker plus text enables the single create action');
  await js(() => { document.querySelector('[data-testid="dialogue-add"]')?.click(); return true; });
  await delay(800);
  const afterSingle = await state();
  assert.equal(afterSingle.pending, 1, 'the single subtitle lands in the pending tray');
  assert.equal(afterSingle.revision, '1', 'creating one subtitle is one formal revision');
  assert.equal(afterSingle.undo, '1', 'creating one subtitle is one History entry');
  assert.equal(afterSingle.dirty, 'dirty');
  fs.writeFileSync(path.join(acceptance, 'subtitles-single.json'), JSON.stringify({ empty, speaker, afterSingle }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'subtitles-single.png'), (await win.webContents.capturePage()).toPNG());

  await js(() => {
    const button = [...document.querySelectorAll('button')].find(node => node.textContent.trim() === '新建字幕');
    button?.click();
    return Boolean(button);
  });
  await delay(600);
  await js(() => { document.querySelector('[data-testid="dialogue-authoring-tab-batch"]')?.click(); return true; });
  await delay(400);
  await js(() => {
    const area = document.querySelector('[data-testid="dialogue-batch-input"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(area, 'Panda：批量一' + String.fromCharCode(10) + '旁白：批量二');
    area.dispatchEvent(new window.Event('input', { bubbles: true }));
    return true;
  });
  await waitFor(() => document.querySelectorAll('[data-testid="dialogue-batch-line"]').length === 2, 'batch preview lines');
  const batch = await js(() => ({
    lines: document.querySelectorAll('[data-testid="dialogue-batch-line"]').length,
    preview: (document.querySelector('[data-testid="dialogue-batch-preview"]')?.innerText ?? '').replace(/\s+/gu, ' ').trim(),
    commitDisabled: document.querySelector('[data-testid="dialogue-batch-commit"]')?.disabled ?? null,
  }));
  assert.equal(batch.lines, 2, 'both pasted lines are recognized');
  assert.equal(batch.commitDisabled, false, 'recognized lines enable the batch commit');
  assert(batch.preview.includes('Panda') && batch.preview.includes('旁白'),
    'the batch preview resolves the character and the narrator');
  await js(() => { document.querySelector('[data-testid="dialogue-batch-commit"]')?.click(); return true; });
  await delay(900);
  const afterBatch = await state();
  assert.equal(afterBatch.pending, 3, 'the batch adds both subtitles to the pending tray');
  assert.equal(afterBatch.revision, '2', 'the batch commit is exactly one formal revision');
  assert.equal(afterBatch.undo, '2', 'the batch commit is exactly one History entry');
  fs.writeFileSync(path.join(acceptance, 'subtitles-batch.json'), JSON.stringify({ batch, afterBatch }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'subtitles-batch.png'), (await win.webContents.capturePage()).toPNG());
  console.log('R06 subtitle check:', JSON.stringify({ empty, speaker, afterSingle, batch, afterBatch }));
  console.log('R06-E single and batch subtitle authoring committed through the real business path');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
