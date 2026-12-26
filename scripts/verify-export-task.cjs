// R06-H (#1504) focused Electron check: the export settings dialog drives the real
// export task, cancels a live Job, retries, probes the result and protects source bytes.
// Run on Windows with a local NTFS acceptance root after `pnpm build`:
//   electron scripts/verify-export-task.cjs
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptanceRoot = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-export');
fs.mkdirSync(acceptanceRoot, { recursive: true });
const acceptance = fs.mkdtempSync(path.join(acceptanceRoot, 'run-'));
const projectRoot = path.join(acceptance, 'export.pandastage');
const projectFile = path.join(projectRoot, 'project.json');
const cancelledFile = path.join(acceptance, 'Cancelled export.mp4');
const profile = path.join(acceptance, 'profile');
const exportFile = path.join(acceptance, 'R06 export.mp4');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Export';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
fs.writeFileSync(projectFile, JSON.stringify(demo, null, 2));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });

const fingerprint = () => [projectFile, ...demo.assets.map(asset => path.join(projectRoot, asset.relativePath))]
  .map(file => createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
const { resolveMediaToolPaths } = require('../dist-electron/main/services/production-resources.js');
const { ffprobePath } = resolveMediaToolPaths({ isPackaged: false, resourcesPath: process.resourcesPath });

function probeOutput(file) {
  const { streams } = JSON.parse(execFileSync(ffprobePath, [
    '-v', 'error', '-count_frames', '-show_entries',
    'stream=codec_type,codec_name,width,height,nb_read_frames', '-of', 'json', file,
  ], { encoding: 'utf8', timeout: 30_000 }));
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.filter(stream => stream.codec_type === 'audio');
  assert.equal(video?.codec_name, 'h264');
  assert.equal(video?.width, 1920);
  assert.equal(video?.height, 1080);
  assert.equal(Number(video?.nb_read_frames), 72);
  assert.deepEqual(audio.map(stream => stream.codec_name), ['aac']);
  return { video, audio };
}

const originalShow = dialog.showOpenDialog;
const originalSave = dialog.showSaveDialog;
const originalMessage = dialog.showMessageBox;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectRoot] });
dialog.showSaveDialog = async () => ({ canceled: false, filePath: cancelledFile });
require(path.join(root, 'dist-electron/main/index.js'));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = fn => win.webContents.executeJavaScript(`(${fn})()`, true);

async function waitFor(fn, label, attempts = 150, previous) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const value = await js(fn);
      if (value && value !== previous) return value;
    } catch {
      // A renderer navigation may replace the execution context between polls.
    }
    await delay(100);
  }
  throw new Error('Wait expired: ' + label);
}

async function clickTaskAction(label) {
  return win.webContents.executeJavaScript(`(() => {
    const button = [...document.querySelectorAll('[data-testid="export-task-surface"] button')]
      .find(node => !node.disabled && node.textContent.trim() === ${JSON.stringify(label)});
    button?.click();
    return Boolean(button);
  })()`, true);
}

// The initial export and every retry of current content reopen the workbench.
async function chooseOutput() {
  await waitFor(() => {
    const button = [...document.querySelectorAll('[data-testid="export-options-dialog"] button')]
      .find(node => !node.disabled && node.textContent.trim() === '选择输出位置');
    button?.click();
    return Boolean(button);
  }, 'choose a real output from the export settings');
}

async function waitForTerminal(previous) {
  return waitFor(() => {
    const status = document.querySelector('[data-testid="export-task-surface"]')?.dataset.taskStatus;
    return ['completed', 'failed', 'cancelled'].includes(status) && status;
  }, 'formal export reaches a terminal state', 600, previous);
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
  const projectBefore = fingerprint();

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
  await chooseOutput();
  const cancelAttempt = await waitFor(() => {
    const task = document.querySelector('[data-testid="export-task-surface"]');
    const status = task?.dataset.taskStatus;
    if (['completed', 'failed', 'cancelled'].includes(status)) {
      return { clicked: false, status, details: task.innerText };
    }
    if (status !== 'running') return false;
    const cancel = [...task.querySelectorAll('button')]
      .find(node => !node.disabled && node.textContent.trim() === '取消导出');
    cancel?.click();
    return cancel && { clicked: true };
  }, 'cancel a running formal export');
  assert(cancelAttempt.clicked, 'formal Job ended before cancellation: ' + JSON.stringify(cancelAttempt));
  const cancelledStatus = await waitForTerminal();
  assert.equal(cancelledStatus, 'cancelled');
  assert.equal(fs.existsSync(cancelledFile), false, 'cancelled Job must not publish an MP4');
  assert.deepEqual(fingerprint(), projectBefore, 'cancelling leaves source project and assets intact');
  assert.deepEqual(await state(), before, 'cancelling does not write project or history');

  dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile });
  assert(await clickTaskAction('按当前内容重新导出'), 'cancelled task offers retry');
  await chooseOutput();
  const taskStatus = await waitForTerminal('cancelled');
  assert.equal(taskStatus, 'completed', 'the real export task completes: ' +
    (await js(() => document.querySelector('[data-testid="export-task-surface"]')?.innerText ?? 'No export task')));
  assert(fs.statSync(exportFile).size > 64, 'the export writes a real MP4');
  const receipt = await js(() => ({
    text: (document.querySelector('[data-testid="export-task-surface"]')?.innerText ?? '').slice(0, 300),
    output: document.querySelector('[data-testid="export-sequence-output"]')?.getAttribute('title') ?? null,
  }));
  assert((receipt.text.length > 0) || Boolean(receipt.output), 'the export reports a receipt');
  assert.deepEqual(await state(), before, 'exporting does not write the project or history');

  const media = probeOutput(exportFile);
  const existingBytes = fs.readFileSync(exportFile);
  let confirmations = 0;
  dialog.showMessageBox = async (_window, options) => {
    assert.equal(options.title, '替换已有作品？');
    assert.equal(options.detail, exportFile);
    assert.equal(options.cancelId, 0);
    assert.equal(options.defaultId, 0);
    if (++confirmations === 1) return { response: options.cancelId };
    // The second attempt races a change to this fixture, never a user file.
    const stat = fs.statSync(exportFile);
    fs.utimesSync(exportFile, stat.atime, new Date(stat.mtimeMs - 3000));
    return { response: 1 };
  };
  assert(await clickTaskAction('再次导出'), 'completed receipt offers re-export');
  await chooseOutput();
  assert.equal(await waitForTerminal(), 'completed', 'declining replacement restores the prior receipt');
  assert.equal(confirmations, 1);
  assert.deepEqual(fs.readFileSync(exportFile), existingBytes, 'declining leaves existing output untouched');
  assert(await clickTaskAction('再次导出'), 'can retry after declining replacement');
  await chooseOutput();
  const conflictStatus = await waitForTerminal('completed');
  assert.equal(confirmations, 2);
  assert.equal(conflictStatus, 'failed', 'approval must not replace an MP4 changed during confirmation');
  assert((await js(() => document.querySelector('.export-task-issues')?.textContent ?? ''))
    .includes('选择输出位置后，目标文件已出现、消失或发生变化。'), 'failure must be the overwrite protection');
  assert.deepEqual(fs.readFileSync(exportFile), existingBytes, 'existing output is not overwritten');

  const exportFile2 = path.join(acceptance, 'R06 export 2.mp4');
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile2 });
  assert(await clickTaskAction('按当前内容重新导出'), 'failed task offers retry');
  await chooseOutput();
  const secondStatus = await waitForTerminal('failed');
  assert.equal(secondStatus, 'completed', 'recovery to a new output completes');
  const secondMedia = probeOutput(exportFile2);
  assert.deepEqual(fingerprint(), projectBefore, 'formal export, conflict and retry do not modify source files');
  assert.deepEqual(await state(), before, 'the re-export does not write the project or history');
  const persisted = await js(() => ({
    title: document.querySelector('[data-testid="export-task-title"]')?.textContent ?? null,
    fileName: document.querySelector('.export-task-file-name')?.textContent ?? null,
  }));

  fs.writeFileSync(path.join(acceptance, 'export-task.json'), JSON.stringify({ settings, taskStatus, receipt, persisted, cancelledStatus, conflictStatus, secondStatus, media, secondMedia, size: fs.statSync(exportFile).size, secondSize: fs.statSync(exportFile2).size, before }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'export-task.png'), (await win.webContents.capturePage()).toPNG());
  console.log('R06 export check:', JSON.stringify({ settings: settings.text, taskStatus, receipt, persisted, cancelledStatus, conflictStatus, secondStatus, media, secondMedia, size: fs.statSync(exportFile).size, secondSize: fs.statSync(exportFile2).size, before }));
  console.log('R06-H formal export, cancellation, retry, media and overwrite protection passed');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  dialog.showSaveDialog = originalSave;
  dialog.showMessageBox = originalMessage;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  dialog.showSaveDialog = originalSave;
  dialog.showMessageBox = originalMessage;
  setTimeout(() => app.exit(1), 200);
});
