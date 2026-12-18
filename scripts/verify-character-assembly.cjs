// R06-B (#1497) focused Electron check: the composite assembly preview must fit the
// real Dockview stage panel and subtract only overlays that actually cover it.
// Run after `pnpm build`:
//   electron scripts/verify-character-assembly.cjs
/* global document, getComputedStyle, window */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-assembly');
const projectRoot = path.join(acceptance, 'assembly.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Assembly';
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
const js = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);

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

async function click(selector) {
  let point = null;
  for (let index = 0; index < 150 && !point; index += 1) {
    try {
      point = await js((sel) => {
        const element = [...document.querySelectorAll(sel)].find(node => node.getBoundingClientRect().height);
        if (!element) return false;
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const box = element.getBoundingClientRect();
        return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
      }, selector);
    } catch {
      // Ignore transient evaluation errors during navigation.
    }
    if (!point) await delay(100);
  }
  if (!point) throw new Error('Unclickable: ' + selector);
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  }
  await delay(220);
}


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
  await delay(500);

  await click('[data-testid="open-project"]');
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]')), 'editor');
  await click('[data-testid="resource-activity-tabs"] button[data-activity="characters"]');
  await click('[data-testid="resource-primary-action"]');
  await click('[data-testid="character-create-mode-switch"] input[value="composite"]');
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-create-name"]')), 'create form');
  await js(() => {
    const input = document.querySelector('[data-testid="character-create-name"]');
    input.focus();
    input.select();
  });
  await win.webContents.insertText('R06 Assembly Check');
  for (const [picker, assetId] of [
    ['body', '10000000-0000-4000-8000-000000000003'],
    ['face', '10000000-0000-4000-8000-000000000004'],
  ]) {
    await click(`[data-testid="character-create-${picker}-picker-selected"]`);
    await delay(700);
    const candidates = await js((sel) => [...document.querySelectorAll(sel + ' [data-asset-id]')].map(node => node.dataset.assetId),
      `[data-testid="character-create-${picker}-picker-candidates"]`);
    assert(candidates.includes(assetId), `${picker} candidates missing: ${JSON.stringify(candidates)}`);
    await click(`[data-testid="character-create-${picker}-picker-candidates"] [data-asset-id="${assetId}"]`);
  }
  await waitFor(() => document.querySelector('.editor-shell')?.dataset.characterAssemblyActive === 'true', 'assembly active');
  await delay(700);

  const observed = await js(() => {
    const preview = document.querySelector('[data-testid="character-assembly-preview"]');
    const stage = document.querySelector('.character-assembly-preview-stage');
    const matrix = stage ? getComputedStyle(stage).transform : '';
    const matched = /matrix\(([^)]+)\)/.exec(matrix ?? '');
    const parts = matched ? matched[1].split(',').map(Number) : [];
    const resources = document.querySelector(
      '.workbench-panel-slot:not([hidden]) [data-workbench-panel="assets"]',
    );
    const host = resources?.querySelector('[data-testid="resource-activity-dock"]');
    const resourcesVisible = [resources, host].every(node =>
      node?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      && node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0);
    const box = preview?.getBoundingClientRect();
    return {
      workbench: document.querySelector('[data-testid="character-assembly-workbench"]')?.getBoundingClientRect().toJSON() ?? null,
      stagePanel: document.querySelector('[data-workbench-panel="stage"]')?.getBoundingClientRect().toJSON() ?? null,
      preview: box ? box.toJSON() : null,
      previewClient: preview ? { width: preview.clientWidth, height: preview.clientHeight } : null,
      scale: parts[0] ?? null,
      fitMode: preview?.dataset.cameraFitMode ?? null,
      partCount: document.querySelectorAll('.character-assembly-part').length,
      bodyAssetId: document.querySelector('.character-assembly-part-body')?.getAttribute('data-asset-id') ?? null,
      faceAssetId: document.querySelector('.character-assembly-part-face')?.getAttribute('data-asset-id') ?? null,
      bottomWorkspace: Boolean(document.querySelector('[data-testid="bottom-workspace"]')),
      resources: resourcesVisible ? resources.getBoundingClientRect().toJSON() : null,
      resourceHost: resourcesVisible ? host.getBoundingClientRect().toJSON() : null,
      revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
      saveState: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
    };
  });

  fs.writeFileSync(path.join(acceptance, 'assembly-check.json'), JSON.stringify(observed, null, 2));
  fs.writeFileSync(path.join(acceptance, 'assembly-check.png'), (await win.webContents.capturePage()).toPNG());

  assert.equal(observed.bottomWorkspace, false, 'legacy bottom workspace must not exist in the R05 shell');
  assert(observed.previewClient && observed.previewClient.width > 400 && observed.previewClient.height > 200,
    'assembly preview keeps a usable stage size');
  assert(observed.workbench && observed.stagePanel, 'assembly workbench and stage panel exist');
  assert(Math.abs(observed.workbench.width - observed.stagePanel.width) <= 1 &&
    Math.abs(observed.workbench.x - observed.stagePanel.x) <= 1,
  'assembly workbench fills the Dockview stage panel without double-deducting space');
  const frameScale = Math.min(observed.previewClient.width / 1920, observed.previewClient.height / 1080);
  assert(Number.isFinite(observed.scale) && Math.abs(observed.scale - frameScale) < 1e-3,
    `frame fit follows the real preview viewport (${observed.scale} vs ${frameScale})`);
  assert(observed.resources && observed.resourceHost, 'the Dockview resource panel and its host must be visible in this assembly scene');
  const overlaps = (a, b) => Math.min(a.right, b.right) > Math.max(a.left, b.left)
    && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
  assert(!overlaps(observed.resources, observed.stagePanel) && !overlaps(observed.resourceHost, observed.stagePanel),
    'the visible Dockview resource panel and host do not cover the assembly stage');
  assert.equal(observed.partCount, 2, 'body and face parts render from the real demo images');
  assert.equal(observed.bodyAssetId, '10000000-0000-4000-8000-000000000003');
  assert.equal(observed.faceAssetId, '10000000-0000-4000-8000-000000000004');
  assert.equal(observed.revision, '0', 'entering the assembly draft does not write the Project');
  assert.equal(observed.saveState, 'saved');
  console.log('R06 assembly check:', JSON.stringify(observed));

  const showFineTune = () => js(() => {
    if (!document.querySelector('[data-testid="character-assembly-fine-tune-panel"]')) {
      [...document.querySelectorAll('button')].find(node =>
        node.textContent.trim() === '精调' && node.getClientRects().length)?.click();
    }
  });
  const faceOffset = () => js(() => Number(document.querySelector('[data-testid="character-assembly-offset-x"]')?.textContent ?? NaN));
  await showFineTune();
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-assembly-offset-x"]')), 'face placement controls');
  const originalOffset = await faceOffset();
  await js(() => document.querySelector('[data-testid="character-assembly-right-step"]').click());
  const editedOffset = await faceOffset();
  assert.notEqual(editedOffset, originalOffset, 'draft face placement was edited before folding');

  // Layout rebuild: fold and unfold the stage panel while the creation draft is
  // open. The draft session must survive and must not touch the Project.
  const fold = await js(() => {
    const button = document.querySelector('[aria-label="折叠画布"]');
    button?.click();
    return Boolean(button);
  });
  await delay(500);
  const foldState = await js(() => ({
    folded: document.querySelector('.editor-shell')?.dataset.stageFolded ?? null,
    workbench: Boolean(document.querySelector('[data-testid="character-assembly-workbench"]')),
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  }));
  const canvasControls = await js(() => [...document.querySelectorAll('[aria-label*="画布"]')].map(node => node.getAttribute('aria-label')));
  const unfold = await js(() => {
    const button = document.querySelector('[aria-label="展开画布"]')
      ?? document.querySelector('[aria-label="折叠画布"]');
    button?.click();
    return Boolean(button);
  });
  await delay(700);
  const afterLayout = await js(() => ({
    workbench: Boolean(document.querySelector('[data-testid="character-assembly-workbench"]')),
    workbenchHeight: Math.round(document.querySelector('[data-testid="character-assembly-workbench"]')?.getBoundingClientRect().height ?? 0),
    assemblyActive: document.querySelector('.editor-shell')?.dataset.characterAssemblyActive ?? null,
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    partCount: document.querySelectorAll('.character-assembly-part').length,
    bodyAssetId: document.querySelector('[data-testid="character-assembly-body-drag-target"]')?.getAttribute('data-asset-id') ?? null,
    faceAssetId: document.querySelector('[data-testid="character-assembly-face-drag-target"]')?.getAttribute('data-asset-id') ?? null,
  }));
  fs.writeFileSync(path.join(acceptance, 'assembly-layout.json'), JSON.stringify({ fold, foldState, canvasControls, unfold, afterLayout }, null, 2));
  assert.equal(fold, true, 'the stage panel can be folded during an open draft');
  assert.equal(unfold, true, 'the stage panel can be unfolded during an open draft');
  assert.equal(afterLayout.workbench, true, 'the assembly workbench survives the layout rebuild');
  assert(afterLayout.workbenchHeight > 200, 'the stage panel is expanded again after the rebuild: ' + afterLayout.workbenchHeight);
  assert.equal(afterLayout.assemblyActive, 'true', 'the assembly session survives the layout rebuild');
  assert.equal(afterLayout.revision, '0', 'the layout rebuild does not write the Project');
  assert.equal(afterLayout.partCount, 2, 'the draft keeps both parts across the layout rebuild');
  await showFineTune();
  assert.equal(await faceOffset(), editedOffset, 'the edited face placement survives the layout rebuild');

  console.log('R06 assembly layout:', JSON.stringify({ foldState, afterLayout }));

  // Commit the creation session through the character workspace command. The
  // open-draft guard asks a native confirm, so accept it inside the renderer.
  await js(() => { window.confirm = () => true; });
  const commitEntry = await js(() => {
    const button = [...document.querySelectorAll('button')].find(node =>
      node.textContent.replace(/\s+/gu, '').includes('创建角色') && node.getBoundingClientRect().height > 0);
    if (!button) {
      return { clicked: false, labels: [...document.querySelectorAll('button')]
        .filter(node => node.getBoundingClientRect().height > 0)
        .map(node => node.textContent.replace(/\s+/gu, '')).filter(Boolean).slice(0, 24) };
    }
    button.click();
    return { clicked: true, label: button.textContent.replace(/\s+/gu, '') };
  });
  await delay(1500);
  const committed = await js(() => ({
    assemblyActive: document.querySelector('.editor-shell')?.dataset.characterAssemblyActive ?? null,
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    saveState: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
    undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
    redo: document.querySelector('[data-testid="history-controls"]')?.dataset.redoCount ?? null,
    layers: document.querySelectorAll('[data-testid="timeline-layer-track"]').length,
    characterVisible: document.body.innerText.includes('R06 Assembly Check'),
  }));
  fs.writeFileSync(path.join(acceptance, 'assembly-commit.json'), JSON.stringify({ commitEntry, committed }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'assembly-commit.png'), (await win.webContents.capturePage()).toPNG());
  console.log('R06 assembly commit:', JSON.stringify({ commitEntry, committed }));
  assert.equal(commitEntry.clicked, true, 'the creation commit command is reachable: ' + JSON.stringify(commitEntry.labels ?? []));
  assert.equal(committed.saveState, 'dirty', 'the created character is an unsaved formal edit');
  assert.equal(Number(committed.revision), 1, 'creating a character is exactly one formal revision');
  assert.equal(committed.undo, '1', 'creating a character is exactly one History entry');
  assert.equal(committed.characterVisible, true, 'the created character appears in the workspace');

  // Edit the open draft without committing it, then leave: the discard guard must
  // run and the formal project must keep exactly the one committed revision.
  await showFineTune();
  await delay(600);
  const draft = await js(() => {
    const offsetBefore = document.querySelector('[data-testid="character-assembly-offset-x"]')?.textContent ?? null;
    const step = document.querySelector('[data-testid="character-assembly-right-step"]');
    step?.click();
    return {
      fineTuneOpen: Boolean(document.querySelector('[data-testid="character-assembly-fine-tune-panel"]')),
      step: Boolean(step),
      offsetBefore,
      panelTestids: [...document.querySelectorAll('[data-testid]')].map(node => node.dataset.testid).filter(id => /fine-tune|step|offset/.test(id)).slice(0, 20),
    };
  });
  await delay(400);
  draft.offsetAfter = await js(() => document.querySelector('[data-testid="character-assembly-offset-x"]')?.textContent ?? null);
  draft.revisionAfterDraft = await js(() => document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null);
  assert.equal(draft.fineTuneOpen, true, 'the assembly fine-tune panel opens for the open draft');
  assert.equal(draft.step, true, 'the draft can be nudged without committing');
  assert.notEqual(draft.offsetAfter, draft.offsetBefore, 'the draft nudge changes the draft placement only');
  assert.equal(draft.revisionAfterDraft, '1', 'draft-only edits do not create a formal revision');

  const leave = await js(() => {
    const button = [...document.querySelectorAll('button')].find(node =>
      (node.textContent.replace(/\s+/gu, '') === '返回角色列表'
        || (node.getAttribute('aria-label') ?? '').includes('返回角色列表'))
      && node.getBoundingClientRect().height > 0);
    button?.click();
    return { clicked: Boolean(button) };
  });
  await delay(200);
  const confirmClick = await js(() => {
    const confirm = document.querySelector('[data-testid="confirm-dialog-confirm"]');
    if (confirm) confirm.click();
    return Boolean(confirm);
  });
  await delay(1200);
  const afterLeave = await js(() => ({
    assemblyActive: document.querySelector('.editor-shell')?.dataset.characterAssemblyActive ?? null,
    workbench: Boolean(document.querySelector('[data-testid="character-assembly-workbench"]')),
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
    confirmCalls: document.querySelector('[data-testid="confirm-dialog"]') ? 1 : 0,
    characterVisible: document.body.innerText.includes('R06 Assembly Check'),
  }));
  afterLeave.confirmCalls = confirmClick ? 1 : 0;
  fs.writeFileSync(path.join(acceptance, 'assembly-leave.json'), JSON.stringify({ draft, leave, afterLeave }, null, 2));
  assert.equal(afterLeave.workbench, false, 'leaving the assembly unmounts the workbench');
  assert.equal(afterLeave.revision, '1', 'leaving the assembly does not add a formal revision');
  assert.equal(afterLeave.characterVisible, true, 'the committed character survives leaving the assembly');
  assert(afterLeave.confirmCalls >= 1, 'leaving an open draft asks the discard confirmation');

  console.log('R06-B assembly fit, stage ownership, draft isolation and single-edit creation passed');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(error => {
  console.error(error);
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
