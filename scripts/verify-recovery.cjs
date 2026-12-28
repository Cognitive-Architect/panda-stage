// Verifies autosave recovery through a fresh Electron process for each scenario.
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const scenario = process.argv.find(arg => ['restore', 'ignore', 'error'].includes(arg));
assert(scenario, 'Pass a recovery scenario: restore, ignore, or error.');
const isSeed = process.argv.includes('--recovery-seed');
const parent = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/recovery');
const acceptance = isSeed ? process.env.PANDA_RECOVERY_WORKSPACE : (() => {
  fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, scenario + '-'));
})();
assert(acceptance && path.isAbsolute(acceptance), 'The seed needs its parent-created workspace.');
const projectRoot = path.join(acceptance, 'recovery.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

if (!isSeed) {
  fs.mkdirSync(projectRoot);
  const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
  demo.name = 'Recovery ' + scenario;
  demo.assets = demo.assets.map(asset => ({
    ...asset,
    sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
  }));
  fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
  fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });

  const launcherFlags = ['ozone-platform', 'no-sandbox', 'disable-gpu'].flatMap(name => {
    if (!app.commandLine.hasSwitch(name)) return [];
    const value = app.commandLine.getSwitchValue(name);
    return [value ? `--${name}=${value}` : `--${name}`];
  });
  const seeded = spawnSync(process.execPath, [...launcherFlags, __filename, scenario, '--recovery-seed'], {
    env: { ...process.env, PANDA_RECOVERY_WORKSPACE: acceptance },
    stdio: 'inherit',
  });
  if (seeded.error) throw seeded.error;
  assert.equal(seeded.status, 0, 'The recovery seed process must exit successfully.');
}

// Inject the missing-file fault only once the request reaches the real restore handler.
// Removing the file before the click lets background re-detection dismiss the banner.
let removeOnRestore;
if (scenario === 'error' && !isSeed) {
  const { ipcMain } = require('electron');
  const { IPC_CHANNELS } = require('../dist-electron/shared/ipc/channels.js');
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => {
    if (channel !== IPC_CHANNELS.RECOVERY_RESTORE) return handle(channel, listener);
    return handle(channel, (event, request) => {
      if (removeOnRestore) {
        assert.equal(request.recoveryFilePath, removeOnRestore);
        fs.unlinkSync(removeOnRestore);
        removeOnRestore = undefined;
      }
      return listener(event, request);
    });
  };
}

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

const recoveryFiles = () => {
  const directory = path.join(projectRoot, 'recovery');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.recovery.json'));
};

const state = () => js(() => ({
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
  undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
  hiddenLayers: document.querySelectorAll('[aria-label="显示图层"]').length,
}));

async function openProjectFromLauncher() {
  await waitFor(() => Boolean(document.querySelector('[data-testid="open-project"]')), 'launcher');
  await js(() => { document.querySelector('[data-testid="open-project"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]')), 'editor');
  await delay(500);
}

async function bootWindow() {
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
}

async function seed() {
  const editedStateFile = path.join(acceptance, 'recovery-seed.json');
  await bootWindow();
  await openProjectFromLauncher();
  const edited = await js(() => {
    const button = [...document.querySelectorAll('[aria-label="隐藏图层"]')].find(node => !node.disabled);
    button?.click();
    return Boolean(button);
  });
  assert.equal(edited, true, 'a real layer edit marks the project dirty');
  await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'dirty', 'dirty project');
  const afterEdit = await state();
  let files = [];
  for (let index = 0; index < 90; index += 1) {
    files = recoveryFiles();
    if (files.length > 0) break;
    await delay(1000);
  }
  assert(files.length > 0, 'autosave writes a real recovery candidate');
  fs.writeFileSync(editedStateFile, JSON.stringify({ afterEdit, files }, null, 2));
  console.log('R06 recovery seed:', JSON.stringify({ afterEdit, files }));
  app.exit(0);
}

async function openCandidate() {
  const seedState = JSON.parse(fs.readFileSync(path.join(acceptance, 'recovery-seed.json'), 'utf8'));
  await bootWindow();
  await openProjectFromLauncher();
  await waitFor(() => Boolean(document.querySelector('[data-testid="recovery-candidate-banner"]')), 'recovery banner on reopen');
  const banner = await js(() => ({
    text: (document.querySelector('[data-testid="recovery-candidate-banner"]')?.innerText ?? '').replace(/\s+/gu, ' ').trim(),
    restore: [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .filter(node => node.textContent.trim() === '恢复').length,
    ignore: [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .filter(node => node.textContent.trim() === '忽略').length,
    details: Boolean(document.querySelector('[data-testid="recovery-details-toggle"]')),
  }));
  assert.equal(banner.restore, 1, 'the banner exposes one restore action');
  assert.equal(banner.ignore, 1, 'the banner exposes one ignore action');
  assert.equal(banner.details, true, 'the banner exposes recovery details');
  fs.writeFileSync(path.join(acceptance, 'recovery-banner.png'), (await win.webContents.capturePage()).toPNG());

  return { seedState, banner };
}

async function verifyRestore() {
  const { seedState, banner } = await openCandidate();
  win.setSize(930, 700);
  await waitFor(() => window.innerWidth <= 930, 'narrow desktop viewport');
  const narrow = await js(() => {
    const banner = document.querySelector('[data-testid="recovery-candidate-banner"]');
    const toggle = banner.querySelector('[data-testid="recovery-details-toggle"]');
    toggle.click();
    const panel = toggle.nextElementSibling;
    const bounds = banner.getBoundingClientRect();
    const detailsBounds = panel.getBoundingClientRect();
    const restore = banner.querySelector('[data-task4-core="recovery-restore"]');
    return {
      background: window.getComputedStyle(banner).backgroundColor,
      actionHeight: restore.getBoundingClientRect().height,
      visibleDetails: detailsBounds.width > 0 && detailsBounds.left >= 0 && detailsBounds.right <= window.innerWidth,
      visibleBanner: bounds.left >= 0 && bounds.right <= window.innerWidth,
    };
  });
  assert.equal(narrow.background, 'rgb(26, 29, 34)');
  assert(narrow.actionHeight >= 28 && narrow.actionHeight < 40, 'the recovery action uses desktop density');
  assert(narrow.visibleBanner && narrow.visibleDetails, 'the narrow desktop shows the banner and expanded details');
  fs.writeFileSync(path.join(acceptance, 'recovery-banner-narrow.png'), (await win.webContents.capturePage()).toPNG());

  await js(() => {
    const button = [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .find(node => node.textContent.trim() === '恢复');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => !document.querySelector('[data-testid="recovery-candidate-banner"]'), 'banner dismissed after restore');
  try {
    await waitFor(() => document.querySelectorAll('[aria-label="显示图层"]').length >= 1, 'recovered hidden layer');
  } catch (error) {
    fs.writeFileSync(path.join(acceptance, 'restore-state.json'), JSON.stringify({
      state: await state(), seed: seedState.afterEdit,
      text: await js(() => document.body.innerText.slice(0, 800)),
    }, null, 2));
    throw error;
  }
  const restored = await state();
  assert(fs.existsSync(path.join(projectRoot, 'project.json')), 'restore keeps the formal project readable');
  fs.writeFileSync(path.join(acceptance, 'recovery-restored.png'), (await win.webContents.capturePage()).toPNG());
  console.log('R06 recovery check:', JSON.stringify({ seed: seedState.afterEdit, banner, restored }));
  console.log('R06-I autosave recovery candidate, restore action and recovered state passed');
}

async function verifyIgnore() {
  const { seedState, banner } = await openCandidate();
  const candidateFilesBefore = recoveryFiles();
  await js(() => {
    const button = [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .find(node => node.textContent.trim() === '忽略');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => !document.querySelector('[data-testid="recovery-candidate-banner"]'), 'banner dismissed after ignore');
  await delay(600);
  const ignored = await state();
  assert.equal(ignored.hiddenLayers, 0, 'ignoring keeps the formal project without the recovered edit');
  assert.equal(ignored.revision, '0', 'ignoring does not create a project revision');
  assert.equal(ignored.dirty, 'saved', 'ignoring leaves the saved formal project untouched');
  const candidateFilesAfter = recoveryFiles();
  fs.writeFileSync(path.join(acceptance, 'recovery-ignored.png'), (await win.webContents.capturePage()).toPNG());
  console.log('R06 recovery ignore check:', JSON.stringify({
    seed: seedState.afterEdit, banner, ignored, candidateFilesBefore, candidateFilesAfter,
  }));
  console.log('R06-I recovery ignore keeps the formal project and dismisses the candidate');
}

async function verifyError() {
  const { seedState, banner } = await openCandidate();
  const candidateFilesBefore = recoveryFiles();
  assert.equal(candidateFilesBefore.length, 1, 'one pending recovery candidate A exists on reopen');
  const candidateAName = candidateFilesBefore[0];
  const candidateAPath = path.join(projectRoot, 'recovery', candidateAName);
  const candidateABackup = fs.readFileSync(candidateAPath, 'utf8');

  // 1. Real natural autosave rotation + R02 dirty conflict guard + undo-to-baseline must protect pending Candidate A (#1610).
  const editedDuringPending = await js(() => {
    const button = [...document.querySelectorAll('[aria-label="隐藏图层"]')].find(node => !node.disabled);
    button?.click();
    return Boolean(button);
  });
  assert.equal(editedDuringPending, true, 'can edit while recovery banner is pending');
  await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'dirty', 'dirty after pending edit');

  // R02: Clicking Restore while current editor has unsaved edits must show explicit conflict confirmation without overwriting B or clearing undo history.
  const dirtyBeforeConflict = await state();
  await js(() => {
    const button = [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .find(node => node.textContent.trim() === '恢复');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="recovery-dirty-conflict"]')), 'dirty restore conflict prompt');
  const dirtyDuringConflict = await state();
  assert.equal(dirtyDuringConflict.revision, dirtyBeforeConflict.revision, 'dirty conflict does not mutate revision');
  assert.equal(dirtyDuringConflict.undo, dirtyBeforeConflict.undo, 'dirty conflict preserves undo history');
  assert.equal(dirtyDuringConflict.hiddenLayers, dirtyBeforeConflict.hiddenLayers, 'dirty conflict does not overwrite current edits');
  await js(() => {
    document.querySelector('[data-testid="recovery-conflict-cancel"]')?.click();
    return true;
  });
  await waitFor(() => !document.querySelector('[data-testid="recovery-dirty-conflict"]'), 'dirty conflict cancelled');
  const dirtyAfterCancel = await state();
  assert.equal(dirtyAfterCancel.undo, dirtyBeforeConflict.undo, 'cancelling conflict keeps undo history');
  assert(fs.existsSync(candidateAPath), 'cancelling conflict keeps Candidate A on disk');

  let filesAfterRotation = [];
  for (let index = 0; index < 45; index += 1) {
    filesAfterRotation = recoveryFiles();
    if (filesAfterRotation.length >= 2) break;
    await delay(1000);
  }
  assert(filesAfterRotation.includes(candidateAName),
    'real autosave rotation protects pending Candidate A instead of deleting it: ' + JSON.stringify(filesAfterRotation));
  assert.equal(filesAfterRotation.length, 2,
    'autosave writes session snapshot B alongside protected Candidate A: ' + JSON.stringify(filesAfterRotation));

  // Undo back to formal baseline: session snapshot B cleans up, protected Candidate A stays.
  await js(() => {
    document.querySelector('[aria-label="撤销"]')?.click();
    return true;
  });
  await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved', 'clean after undo');
  await delay(600);
  const filesAfterUndo = recoveryFiles();
  assert(filesAfterUndo.includes(candidateAName),
    'undo to formal baseline preserves pending Candidate A: ' + JSON.stringify(filesAfterUndo));

  // 2. Corrupt JSON classification + technical details separation + skip bad / detect valid A2 via re-detect.
  const stateBeforeCorruptRestore = await state();
  fs.writeFileSync(candidateAPath, '{"schemaVersion":1,', 'utf8');
  await js(() => {
    const button = [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .find(node => node.textContent.trim() === '恢复');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="recovery-error-message"]')), 'corrupt JSON recovery error');
  const corruptCheck = await js(() => ({
    code: document.querySelector('[data-testid="recovery-candidate-banner"]')?.dataset.recoveryError ?? null,
    message: document.querySelector('[data-testid="recovery-error-message"]')?.textContent?.trim() ?? null,
    details: document.querySelector('[data-testid="recovery-error-details"]')?.textContent?.trim() ?? null,
    redetectVisible: Boolean(document.querySelector('[data-testid="recovery-redetect"]')),
    closeVisible: Boolean(document.querySelector('[data-testid="recovery-banner-close"]')),
    restoreDisabled: Boolean(document.querySelector('[data-task4-core="recovery-restore"]')?.disabled),
  }));
  const failedCorruptState = await state();
  assert.equal(corruptCheck.code, 'RECOVERY_INVALID', 'corrupt JSON maps to RECOVERY_INVALID');
  assert(/JSON.*损坏|损坏/u.test(corruptCheck.message ?? ''), 'corrupt JSON shows human-readable Chinese message: ' + corruptCheck.message);
  assert(Boolean(corruptCheck.details), 'technical details are preserved inside recovery details');
  assert.equal(corruptCheck.redetectVisible, true, 're-detect button is available after failure');
  assert.equal(corruptCheck.closeVisible, true, 'close button is available on recovery banner');
  assert.equal(corruptCheck.restoreDisabled, false, 'busy state is released after restore failure');
  assert.equal(failedCorruptState.revision, stateBeforeCorruptRestore.revision, 'failed corrupt restore does not bump revision');
  assert.equal(failedCorruptState.dirty, 'saved', 'failed corrupt restore leaves formal project clean');
  assert.equal(failedCorruptState.hiddenLayers, 0, 'failed corrupt restore does not mutate layers');

  // Seed a newer valid Candidate A2 alongside corrupt Candidate A -> re-detect skips bad A and surfaces A2 without auto-restoring.
  const parsedA = JSON.parse(candidateABackup);
  const candidateA2SavedAt = parsedA.savedAtMs + 60_000;
  const candidateA2Name = `${parsedA.projectId}.${candidateA2SavedAt}.recovery.json`;
  const candidateA2Path = path.join(projectRoot, 'recovery', candidateA2Name);
  fs.writeFileSync(
    candidateA2Path,
    JSON.stringify({ ...parsedA, savedAtMs: candidateA2SavedAt }, null, 2),
    'utf8',
  );
  await js(() => {
    document.querySelector('[data-testid="recovery-redetect"]')?.click();
    return true;
  });
  await waitFor(
    () => !document.querySelector('[data-testid="recovery-error-message"]') &&
      Boolean(document.querySelector('[data-testid="recovery-banner-notice"]')),
    're-detect surfaces newer valid candidate A2',
  );
  const stateAfterRedetect = await state();
  assert.equal(stateAfterRedetect.hiddenLayers, 0, 're-detect does not auto-overwrite current editor state');
  assert.equal(stateAfterRedetect.dirty, 'saved', 're-detect does not dirty formal project');

  // 3. Missing file classification (RECOVERY_NOT_FOUND, NOT Invalid JSON) + ignore succeeds after failure + dismissable status.
  removeOnRestore = candidateA2Path;
  const textBefore = await js(() => document.body.innerText.slice(0, 1200));
  const clickedRestore = await js(() => {
    const button = [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .find(node => node.textContent.trim() === '恢复');
    button?.click();
    return Boolean(button);
  });
  assert(clickedRestore, 'the missing-file test clicks Restore');
  await waitFor(() => Boolean(document.querySelector('[data-testid="recovery-error-message"]')), 'missing file recovery error');
  assert.equal(removeOnRestore, undefined, 'the restore request consumed the missing-file fault');
  const missingCheck = await js(() => ({
    code: document.querySelector('[data-testid="recovery-candidate-banner"]')?.dataset.recoveryError ?? null,
    message: document.querySelector('[data-testid="recovery-error-message"]')?.textContent?.trim() ?? null,
  }));
  const failed = await state();
  const textAfter = await js(() => document.body.innerText.slice(0, 1200));
  assert.equal(missingCheck.code, 'RECOVERY_NOT_FOUND', 'missing file maps to RECOVERY_NOT_FOUND instead of Invalid JSON');
  assert(/未找到该恢复快照/u.test(missingCheck.message ?? ''), 'missing file shows clear missing-file message: ' + missingCheck.message);
  assert(!/not valid JSON|JSON 内容已损坏/u.test(missingCheck.message ?? ''), 'missing file must not claim invalid JSON');
  assert.equal(failed.revision, stateAfterRedetect.revision, 'a failed restore does not create a project revision');
  assert.equal(failed.dirty, 'saved', 'a failed restore leaves the saved project untouched');
  assert.equal(failed.hiddenLayers, 0, 'a failed restore does not load the missing candidate');
  assert.notEqual(textAfter, textBefore, 'a failed restore surfaces real feedback instead of staying silent');
  fs.writeFileSync(path.join(acceptance, 'recovery-error.png'), (await win.webContents.capturePage()).toPNG());

  // Ignore succeeds after failure without reading the missing file and closes the banner.
  await js(() => {
    const button = [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .find(node => node.textContent.trim() === '忽略');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => !document.querySelector('[data-testid="recovery-candidate-banner"]'), 'banner closes on ignore after failure');
  const stateAfterIgnore = await state();
  assert.equal(stateAfterIgnore.revision, failed.revision, 'ignoring after failure does not bump revision');
  assert.equal(stateAfterIgnore.dirty, 'saved', 'ignoring after failure does not dirty project');
  assert(fs.existsSync(candidateAPath), 'ignoring never deletes existing recovery files on disk');

  // 3b. Verify Project Center same-project reopen + re-detect empty + dismissible status X button.
  const candidateA3SavedAt = parsedA.savedAtMs + 120_000;
  const candidateA3Name = `${parsedA.projectId}.${candidateA3SavedAt}.recovery.json`;
  const candidateA3Path = path.join(projectRoot, 'recovery', candidateA3Name);
  fs.writeFileSync(
    candidateA3Path,
    JSON.stringify({ ...parsedA, savedAtMs: candidateA3SavedAt }, null, 2),
    'utf8',
  );
  const fileMenuPoint = await js(() => {
    const bounds = document.querySelector('[data-testid="workbench-file-menu"]').getBoundingClientRect();
    return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
  });
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, ...fileMenuPoint, button: 'left', clickCount: 1 });
  }
  await waitFor(() => Boolean(document.querySelector('[data-testid="quick-action-home"]')), 'file menu home item');
  await js(() => {
    document.querySelector('[data-testid="quick-action-home"]')?.click();
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="open-project"]')), 'project center screen');
  await js(() => {
    document.querySelector('[data-testid="open-project"]')?.click();
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="recovery-candidate-banner"]')), 'banner on same-project reopen');
  fs.rmSync(candidateA3Path, { force: true });
  await js(() => {
    const button = [...document.querySelectorAll('[data-testid="recovery-candidate-banner"] button')]
      .find(node => node.textContent.trim() === '恢复');
    button?.click();
    return Boolean(button);
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="recovery-redetect"]')), 'redetect after A3 missing');
  await js(() => {
    document.querySelector('[data-testid="recovery-redetect"]')?.click();
    return true;
  });
  await waitFor(
    () => !document.querySelector('[data-testid="recovery-candidate-banner"]') &&
      Boolean(document.querySelector('[data-testid="dismiss-editor-status"]')),
    'redetect clears stale banner and shows dismissible status',
  );
  await js(() => {
    document.querySelector('[data-testid="dismiss-editor-status"]')?.click();
    return true;
  });
  await waitFor(() => !document.querySelector('[data-testid="editor-action-status"]'), 'status dismissed via X button');

  // 4. Continue creating & formal save succeeds cleanly after recovery failure and dismissal.
  const canKeepEditing = await js(() => {
    const button = [...document.querySelectorAll('[aria-label="隐藏图层"]')].find(node => !node.disabled);
    button?.click();
    return Boolean(button);
  });
  assert.equal(canKeepEditing, true, 'user can continue editing after dismissing failed recovery');
  await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'dirty', 'dirty after continued editing');
  await js(() => {
    document.querySelector('[data-testid="quick-action-save"]')?.click();
    return true;
  });
  await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved', 'formal save succeeds after continued editing');
  const persisted = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
  const persistedHiddenCount = persisted.shots[0].layers.filter(layer => layer.visible === false).length;
  assert.equal(persistedHiddenCount, 1, 'formal save writes the continued edit to project.json');
  console.log('R06 recovery error check:', JSON.stringify({
    seed: seedState.afterEdit,
    banner,
    candidateFilesBefore,
    filesAfterRotation,
    filesAfterUndo,
    corruptCheck,
    missingCheck,
    failed,
    persistedHiddenCount,
  }));
  console.log('R06-I recovery error classification, rotation protection, post-failure ignore/re-detect, and continued editing verified');
}

const work = isSeed ? seed() : ({ restore: verifyRestore, ignore: verifyIgnore, error: verifyError })[scenario]();
work.then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
