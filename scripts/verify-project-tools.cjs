// R06-F (#1499) focused Electron check: the desktop workbench exposes one tools
// entry with every existing creation tool, and ActionPresetPanel has exactly one
// owner while the legacy compatibility host is not mounted in landscape.
// Run after `pnpm build`:
//   electron scripts/verify-project-tools.cjs
/* global document, HTMLElement */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptanceParent = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-tools');
fs.mkdirSync(acceptanceParent, { recursive: true });
const acceptance = fs.mkdtempSync(path.join(acceptanceParent, 'project-tools-'));
const projectRoot = path.join(acceptance, 'tools.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const { LayerMotionService, LayerService, migrateProject, ProjectSchema } = require(path.join(root, 'dist-electron/domain/index.js'));
let demo = migrateProject(require(path.join(root, 'demo-project/project-v1.example.json')));
demo.name = 'R06 Tools';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });
const animationId = '91000000-0000-4000-8000-000000001509';
const frameId = '92000000-0000-4000-8000-000000001509';
const frame = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="#54cdf3"/></svg>';
const sha256 = createHash('sha256').update(frame).digest('hex');
const size = { width: 160, height: 120 };
const origin = { x: 0, y: 0 };
const durationMs = 1000 / 24;
const relativePath = 'assets/r06-tool-graphic.svg';
fs.writeFileSync(path.join(projectRoot, relativePath), frame);
demo = ProjectSchema.parse({
  ...demo,
  assets: [...demo.assets, { id: frameId, kind: 'image', name: 'Tool frame', relativePath, mimeType: 'image/svg+xml',
    ...size, sha256, usage: 'character', keywords: [], flaGraphicFrame: { definitionId: animationId, ordinal: 0 } }],
  animations: [...demo.animations, { id: animationId, name: 'Tool Graphic', kind: 'fla-graphic', durationMs,
    source: { basename: 'tool.fla', sha256, renderTargetId: 'tool', targetKind: 'graphic-symbol', targetName: 'tool',
      startFrameIndex: 0, endFrameIndex: 0, sourceFps: 24, canvas: size, anchor: origin, documentCanvas: { width: 1920, height: 1080 } },
    frames: [{ ordinal: 0, sourceFrameIndex: 0, assetId: frameId, sha256, sourceViewport: { ...origin, ...size },
      offset: origin, startMs: 0, durationMs, createdBySequenceImport: false }] }],
});
const shotId = demo.shots[0].id;
const placed = new LayerService().createFromAnimation(demo, shotId, { animationId, position: { x: 500, y: 350 }, startTimeMs: 0 });
const target = { shotId, layerId: placed.layer.id };
const motion = new LayerMotionService();
const keyed = motion.applyKeys(motion.applyKeys(placed.project, { ...target, timeMs: 0 }, { 'transform.offsetX': 0 }),
  { ...target, timeMs: 500 }, { 'transform.offsetX': 200 });
demo = motion.saveUserMotionPreset(keyed, { ...target, name: 'Tool motion', startMs: 0, endMs: 500 });
const unkeyed = new LayerService().createFromAnimation(demo, shotId, { animationId, position: { x: 900, y: 350 }, startTimeMs: 0 });
demo = unkeyed.project;
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));

const originalShow = dialog.showOpenDialog;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectRoot] });
require(path.join(root, 'dist-electron/main/index.js'));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);

async function waitFor(fn, label, ...args) {
  for (let index = 0; index < 150; index += 1) {
    try {
      const value = await js(fn, ...args);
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

const TOOL_VIEWS = {
  'grid-array': '[data-testid="grid-array-rows"]',
  'curve-motion': '[data-testid="curve-motion-p1-x"]',
  afterimage: '[data-testid="afterimage-count"]',
  'radial-burst': '[data-testid="radial-burst-panel"] input',
  'background-tiles': 'form[aria-label="背景铺排 / 循环"] select',
  'orbit-flight': 'form[aria-label="环绕飞行"] input',
  'converging-flight': 'form[aria-label="万剑归宗"] input',
  'diffusion-ghost': 'form[aria-label="扩散虚影"] input',
  'audio-motion': '[data-testid="audio-motion-controls"]',
};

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
  await js(id => document.querySelector('[data-testid="layer-list-row-' + id + '"] > button').click(), unkeyed.layer.id);
  const before = await state();

  const initial = await js(() => ({
    legacyCompatibility: Boolean(document.querySelector('[data-testid="legacy-compatibility-activity"]')),
    actionPresetPanels: document.querySelectorAll('[data-testid="action-preset-panel"]').length,
    toolsHome: Boolean(document.querySelector('[data-testid="project-tools-drawer"]')),
  }));
  assert.equal(initial.legacyCompatibility, false,
    'the landscape workbench does not mount the legacy compatibility host');
  assert.equal(initial.actionPresetPanels, 0, 'no tool panel is mounted before opening the tools entry');

  const click = selector => js(sel => {
    const button = document.querySelector(sel);
    if (!(button instanceof HTMLElement) || button.matches(':disabled')) throw new Error('Cannot activate ' + sel);
    button.click();
  }, selector);
  const clickButton = (selector, label) => js((sel, text) => {
    const button = [...document.querySelectorAll(sel)].find(node => node.textContent.trim() === text);
    if (!button || button.disabled) throw new Error('Cannot activate ' + text);
    button.click();
  }, selector, label);
  const openLauncher = async () => {
    const open = await js(() => Boolean(document.querySelector('[data-testid="project-tools-drawer"]')));
    if (!open) await click('[data-testid="right-activity-rail-tools"]');
    await waitFor(() => Boolean(document.querySelector('[data-testid="project-tools-drawer"]')?.getClientRects().length), 'tools launcher');
  };
  const openTool = async id => {
    await openLauncher();
    await click('[data-testid="project-tools-' + id + '"]');
    await waitFor(tool => document.querySelector('[data-testid="creative-tools-workspace"]')?.dataset.activeTool === tool,
      id + ' mounted in the single creative workspace', id);
    await waitFor(() => !document.querySelector('[data-testid="project-tools-drawer"]'), 'launcher closes on handoff');
  };
  const closeTool = async () => {
    await clickButton('[data-testid="creative-tools-workspace"] header button', '退出工具');
    await waitFor(() => !document.querySelector('[data-testid="creative-tools-workspace"]'), 'tool exits');
  };

  await openLauncher();
  const diagnostics = await waitFor(() => document.querySelector('[data-testid="desktop-automation-card"] [role="status"]')?.textContent,
    'desktop automation status');
  const tools = {};
  for (const [id, selector] of Object.entries(TOOL_VIEWS)) {
    await openTool(id);
    tools[id] = await waitFor(sel => Boolean(document.querySelector(sel)?.getClientRects().length), id + ' parameters', selector);
    assert.deepEqual(await state(), before, 'opening a tool does not write the project');
    await closeTool();
  }

  await openLauncher();
  await click('[data-testid="project-tools-action-presets"]');
  await waitFor(() => Boolean(document.querySelector('[data-testid="action-preset-panel"]')?.getClientRects().length), 'visible action library');
  const openCount = await js(() => document.querySelectorAll('[data-testid="action-preset-panel"]').length);
  assert.equal(openCount, 1, 'ActionPresetPanel has exactly one owner while open');
  fs.writeFileSync(path.join(acceptance, 'tools-open.png'), (await win.webContents.capturePage()).toPNG());
  await clickButton('[aria-label="动作资源"] button', '我的运动预设');
  await clickButton('[aria-label="可复用动作"] button', 'Tool motion');
  await clickButton('[data-testid="user-motion-preset"] button', '预览运动');
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-close"]')), 'preset draft preview');
  assert.deepEqual(await state(), before, 'the preset preview does not write the formal project');
  await js(() => document.querySelector('[data-testid="product-preview-close"]').click());
  await waitFor(() => !document.querySelector('[data-testid="product-preview-overlay"]'), 'preset preview closed');
  assert.deepEqual(await state(), before, 'closing the preset preview does not write the formal project');
  await clickButton('[data-testid="user-motion-preset"] button', '应用运动');
  const presetApplied = await state();
  assert.equal(Number(presetApplied.revision), Number(before.revision) + 1);
  assert.equal(Number(presetApplied.undo), Number(before.undo) + 1);
  const undo = () => js(() => document.querySelector('[aria-label="撤销"]').click());
  await undo();
  assert.equal((await state()).undo, before.undo, 'Undo removes the motion preset edit');

  await clickButton('[aria-label="素材分类"] button', '全部');
  await waitFor(() => !document.querySelector('[data-testid="action-preset-panel"]'), 'exiting the action library removes its panel');

  const after = await state();
  await openTool('grid-array');
  await waitFor(() => Boolean(document.querySelector('[data-testid="grid-array-submit"]:enabled')), 'array can apply');
  await clickButton('[data-testid="grid-array-panel"] button', '预览');
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-close"]')), 'array draft preview');
  assert.deepEqual(await state(), after, 'array preview is read-only');
  await click('[data-testid="product-preview-close"]');
  await waitFor(() => !document.querySelector('[data-testid="product-preview-overlay"]'), 'array preview closes');
  await click('[data-testid="grid-array-cancel"]');
  await waitFor(() => !document.querySelector('[data-testid="creative-tools-workspace"]'), 'array cancelled');
  assert.deepEqual(await state(), after, 'cancelling the array leaves the project alone');
  await openTool('grid-array');
  await click('[data-testid="grid-array-submit"]');
  const applied = await state();
  assert.equal(Number(applied.revision), Number(after.revision) + 1, 'the array is one project edit');
  assert.equal(Number(applied.undo), Number(after.undo) + 1, 'the array is one History entry');
  await undo();
  assert.equal((await state()).undo, after.undo, 'Undo removes the array edit');
  fs.writeFileSync(path.join(acceptance, 'tools-check.json'), JSON.stringify({ initial, tools, openCount, diagnostics, before, after }, null, 2));
  console.log('R06 tools check:', JSON.stringify({ initial, tools, openCount, diagnostics, before, after }));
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
