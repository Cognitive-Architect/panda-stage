// R06-F (#1499) focused Electron check: the desktop workbench exposes one tools
// entry with every existing creation tool, and ActionPresetPanel has exactly one
// owner while the legacy compatibility host is not mounted in landscape.
// Run after `pnpm build`:
//   electron scripts/verify-r06-tools.cjs
/* global document */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-tools');
const projectRoot = path.join(acceptance, 'tools.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Tools';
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
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
  undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
}));

const TOOL_IDS = [
  'project-tools-action-presets',
  'project-tools-grid-array',
  'project-tools-curve-motion',
  'project-tools-afterimage',
  'project-tools-radial-burst',
  'project-tools-background-tiles',
  'project-tools-orbit-flight',
  'project-tools-converging-flight',
];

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

  const initial = await js(() => ({
    legacyCompatibility: Boolean(document.querySelector('[data-testid="legacy-compatibility-activity"]')),
    actionPresetPanels: document.querySelectorAll('[data-testid="action-preset-panel"]').length,
    toolsHome: Boolean(document.querySelector('[data-testid="project-tools-home"]')),
  }));
  assert.equal(initial.legacyCompatibility, false,
    'the landscape workbench does not mount the legacy compatibility host');
  assert.equal(initial.actionPresetPanels, 0, 'no tool panel is mounted before opening the tools entry');

  await js(() => { document.querySelector('[data-testid="right-activity-rail-tools"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-tools-home"]')), 'tools home');
  const tools = await js(() => Object.fromEntries([
    'project-tools-action-presets', 'project-tools-grid-array', 'project-tools-curve-motion',
    'project-tools-afterimage', 'project-tools-radial-burst', 'project-tools-background-tiles',
    'project-tools-orbit-flight', 'project-tools-converging-flight',
  ].map(id => [id, Boolean(document.querySelector('[data-testid="' + id + '"]'))])));
  for (const id of TOOL_IDS) {
    assert.equal(tools[id], true, 'tools entry exposes ' + id);
  }

  await js(() => { document.querySelector('[data-testid="project-tools-action-presets"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="action-preset-panel"]')), 'action preset panel');
  const openCount = await js(() => document.querySelectorAll('[data-testid="action-preset-panel"]').length);
  assert.equal(openCount, 1, 'ActionPresetPanel has exactly one owner while open');
  fs.writeFileSync(path.join(acceptance, 'tools-open.png'), (await win.webContents.capturePage()).toPNG());

  await js(() => { document.querySelector('[data-testid="project-tools-back"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-tools-home"]')), 'tools home again');
  assert.equal(await js(() => document.querySelectorAll('[data-testid="action-preset-panel"]').length), 0,
    'leaving the preset tool unmounts its panel');

  const after = await state();
  assert.deepEqual(after, before, 'browsing the tools entry does not write the project, dirty state or history');
  fs.writeFileSync(path.join(acceptance, 'tools-check.json'), JSON.stringify({ initial, tools, openCount, before, after }, null, 2));
  console.log('R06 tools check:', JSON.stringify({ initial, tools, openCount, before, after }));
  console.log('R06-F single tools entry, full tool set and single ActionPreset owner passed');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
