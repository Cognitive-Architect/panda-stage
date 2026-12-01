// R06-I (#1505) focused Electron check: a genuine autosave recovery candidate
// survives an application restart, is surfaced on reopen, and restore applies it.
// Run after `pnpm build`:
//   electron scripts/verify-r06-recovery.cjs
// The script seeds the candidate in a child Electron process (a real restart, not a
// renderer reload) and then verifies the recovery flow in its own process.
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-recovery');
const projectRoot = path.join(acceptance, 'recovery.pandastage');
const profile = path.join(acceptance, 'profile');
const phase = process.env.PANDA_R06_RECOVERY_PHASE ?? 'run';
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(acceptance, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

if (phase === 'run') {
  fs.rmSync(projectRoot, { recursive: true, force: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
  demo.name = 'R06 Recovery';
  demo.assets = demo.assets.map(asset => ({
    ...asset,
    sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
  }));
  fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
  fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });

  const seeded = spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PANDA_R06_RECOVERY_PHASE: 'seed' },
    stdio: 'inherit',
  });
  if (seeded.status !== 0) {
    console.error('Recovery seed phase failed with exit code', seeded.status);
    process.exit(1);
  }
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

async function verify() {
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

const work = phase === 'seed' ? seed() : verify();
work.then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
