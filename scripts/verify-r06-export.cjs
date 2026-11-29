// R06-H (#1504) focused Electron check: the export settings dialog drives the real
// export task, reports a completed receipt and writes the MP4 without Project edits.
// Run after `pnpm build`:
//   electron scripts/verify-r06-export.cjs
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-export');
const projectRoot = path.join(acceptance, 'export.pandastage');
const profile = path.join(acceptance, 'profile');
const exportFile = path.join(acceptance, 'R06 export.mp4');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
fs.rmSync(exportFile, { force: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Export';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });

const originalShow = dialog.showOpenDialog;
const originalSave = dialog.showSaveDialog;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectRoot] });
dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile });
require(path.join(root, 'dist-electron/main/index.js'));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = fn => win.webContents.executeJavaScript(`(${fn})()`, true);

async function waitFor(fn, label, attempts = 150) {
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
      .find(node => node.textContent.trim() === '文件');
    if (!trigger) return false;
    trigger.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.click();
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="quick-action-export-settings"]')), 'export settings menu item');
  await js(() => {
    const item = document.querySelector('[data-testid="quick-action-export-settings"]');
    item?.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    item?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="export-options-dialog"]')), 'export options dialog');
  const settings = await js(() => ({
    dialog: Boolean(document.querySelector('[data-testid="export-options-dialog"]')),
    text: (document.querySelector('[data-testid="export-options-dialog"]')?.innerText ?? '').slice(0, 300),
  }));
  assert.equal(settings.dialog, true, 'the export settings dialog opens from the command bar');
  fs.writeFileSync(path.join(acceptance, 'export-settings.png'), (await win.webContents.capturePage()).toPNG());
  const submitted = await js(() => {
    const button = [...document.querySelectorAll('[data-testid="export-options-dialog"] button')]
      .find(node => node.textContent.trim() === '选择输出位置');
    button?.click();
    return Boolean(button);
  });
  assert.equal(submitted, true, 'the export dialog submits the real output request');
  let taskStatus = null;
  for (let index = 0; index < 600; index += 1) {
    taskStatus = await js(() => document.querySelector('[data-testid="export-task-surface"]')?.dataset.taskStatus ?? null);
    if (['completed', 'failed', 'cancelled'].includes(taskStatus)) break;
    await delay(100);
  }
  assert.equal(taskStatus, 'completed', 'the real export task completes: ' +
    (await js(() => document.querySelector('[data-testid="export-task-surface"]')?.innerText ?? 'No export task')));
  assert(fs.statSync(exportFile).size > 64, 'the export writes a real MP4');
  const receipt = await js(() => ({
    text: (document.querySelector('[data-testid="export-task-surface"]')?.innerText ?? '').slice(0, 300),
    output: document.querySelector('[data-testid="export-sequence-output"]')?.getAttribute('title') ?? null,
  }));
  assert((receipt.text.length > 0) || Boolean(receipt.output), 'the export reports a receipt');
  assert.deepEqual(await state(), before, 'exporting does not write the project or history');

  // Re-export path: the completed receipt offers "再次导出", which reopens the
  // settings dialog with the previous choices and runs another real task.
  const exportFile2 = path.join(acceptance, 'R06 export 2.mp4');
  fs.rmSync(exportFile2, { force: true });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile2 });
  const reexportStarted = await js(() => {
    const button = [...document.querySelectorAll('[data-testid="export-task-surface"] button')]
      .find(node => node.textContent.trim() === '再次导出');
    button?.click();
    return Boolean(button);
  });
  assert.equal(reexportStarted, true, 'the completed receipt offers a re-export action');
  let secondStatus = null;
  for (let index = 0; index < 600; index += 1) {
    secondStatus = await js(() => document.querySelector('[data-testid="export-task-surface"]')?.dataset.taskStatus ?? null);
    if (['completed', 'failed', 'cancelled'].includes(secondStatus)) break;
    await delay(100);
  }
  assert.equal(secondStatus, 'completed', 'the re-export task completes: ' +
    (await js(() => document.querySelector('[data-testid="export-task-surface"]')?.innerText ?? '')).slice(0, 160));
  assert(fs.statSync(exportFile2).size > 64, 'the re-export writes a second real MP4');
  assert.deepEqual(await state(), before, 'the re-export does not write the project or history');
  const persisted = await js(() => ({
    title: document.querySelector('[data-testid="export-task-title"]')?.textContent ?? null,
    fileName: document.querySelector('.export-task-file-name')?.textContent ?? null,
  }));

  fs.writeFileSync(path.join(acceptance, 'export-task.json'), JSON.stringify({ settings, taskStatus, receipt, persisted, secondStatus, size: fs.statSync(exportFile).size, secondSize: fs.statSync(exportFile2).size, before }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'export-task.png'), (await win.webContents.capturePage()).toPNG());
  console.log('R06 export check:', JSON.stringify({ settings: settings.text, taskStatus, receipt, persisted, secondStatus, size: fs.statSync(exportFile).size, secondSize: fs.statSync(exportFile2).size, before }));
  console.log('R06-H export settings, real task, receipt and re-export passed');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  dialog.showSaveDialog = originalSave;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  dialog.showSaveDialog = originalSave;
  setTimeout(() => app.exit(1), 200);
});
