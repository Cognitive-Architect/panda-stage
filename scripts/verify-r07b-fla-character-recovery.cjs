#!/usr/bin/env node
// R07-B (#1512) focused Electron check: a real FLA character creation whose
// Main commit succeeded but whose IPC reply was lost stays visible and locked,
// then resolves through the Project Center recovery panel after a renderer
// restart without creating a second Character.
//
// Run through the phase runner (build once first):
//   pnpm build
//   node scripts/run-r07b-fla-character-recovery.cjs
// The runner creates one fresh owned acceptance directory and runs the
// break, followup and resolve phases with a shared run id.
//
// The harness runs the real Main application. It wraps `ipcMain.handle` before
// loading `dist-electron/main/index.js`, so the only fault is injected at the
// existing create/status IPC boundary: the create handler commits and then the
// reply is dropped, and the first status query also fails. No project data,
// journal record or IPC success response is faked.
/* global document, window */
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain } = require('electron');

const root = path.resolve(__dirname, '..');

process.on('uncaughtException', error => {
  console.error(error);
  app.exit(1);
});
const {
  assertRunDirectory,
  assertRunId,
  createRunDirectory,
} = require('./lib/r07b-acceptance-dir.cjs');
const RUN_BASE = path.resolve(process.env.PANDA_R07B_ACCEPTANCE_BASE ?? 'D:/PandaStage-Acceptance');
const RUN_ID = process.env.PANDA_R07B_RUN_ID?.trim() ?? '';
assertRunId(RUN_ID);
const phase = (process.argv.find(arg => arg.startsWith('--phase=')) ?? '--phase=break').slice('--phase='.length);
if (phase !== 'break' && phase !== 'followup' && phase !== 'resolve') {
  throw new Error('--phase must be break, followup or resolve');
}
// A run owns a brand-new directory created by the break phase. The verifier
// never recursively deletes an existing path: resolve/followup only accept the
// directory whose owner marker matches this run id.
const acceptance = phase === 'break'
  ? createRunDirectory(RUN_BASE, RUN_ID)
  : assertRunDirectory(RUN_BASE, RUN_ID);
const projectRoot = path.join(acceptance, 'recovery.pandastage');
const profile = path.join(acceptance, phase === 'followup' ? 'profile-followup' : 'profile');
const sourceCopyPath = path.join(acceptance, 'source.fla');
const SAMPLE_SOURCE = 'D:\\PandaStage-Acceptance\\issue-893-r1c-20261030-0d4aecbc\\source-readonly.fla';
const EXPECTED_SOURCE_SHA = '0d4aecbc159990ce54b9d0d8c31ea0f3354cd7ed86df77bac19a562dfc761fa2';
const DEFAULT_SOURCE = path.join(root, 'tests/fixtures/fla-dynamic-mask/MASK.fla');
const SOURCE_OVERRIDE = process.env.PANDA_R07B_FLA_SOURCE?.trim();
const FLA_SOURCE = SOURCE_OVERRIDE ? path.resolve(SOURCE_OVERRIDE) : DEFAULT_SOURCE;

const CREATE_CHANNEL = 'fla:character-create';
const STATUS_CHANNEL = 'fla:character-create-status';
const STORAGE_KEY = 'panda-stage:fla-character-create:pending:v1';

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function prepareAcceptance() {
  if (!fs.existsSync(FLA_SOURCE)) {
    throw new Error('FLA source is missing: ' + FLA_SOURCE);
  }
  const sourceBytes = fs.readFileSync(FLA_SOURCE);
  if (FLA_SOURCE === SAMPLE_SOURCE) {
    assert.equal(sha256(sourceBytes), EXPECTED_SOURCE_SHA, 'Sample A no longer matches the authorized SHA-256');
  }
  fs.writeFileSync(sourceCopyPath, sourceBytes);
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });

  const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
  demo.name = 'R07-B FLA recovery';
  demo.assets = demo.assets.map(asset => ({
    ...asset,
    sha256: sha256(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))),
  }));
  fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(demo, null, 2));
  fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });
}

if (phase === 'break') {
  prepareAcceptance();
} else {
  if (!fs.existsSync(sourceCopyPath) || !fs.existsSync(projectRoot)) {
    throw new Error('The followup/resolve phase requires the break phase artifacts.');
  }
  if (phase === 'resolve' && !fs.existsSync(path.join(acceptance, 'phase1.json'))) {
    throw new Error('The resolve phase requires phase1.json from the break phase.');
  }
  fs.mkdirSync(profile, { recursive: true });
}
process.env.VITE_DEV_SERVER_URL = '';
process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = sourceCopyPath;
app.setPath('userData', profile);

const originalShowMessageBox = dialog.showMessageBox;
const originalShowOpenDialog = dialog.showOpenDialog;
dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
dialog.showOpenDialog = async (first, second) => {
  const options = second ?? first ?? {};
  const wantsDirectory = (options.properties ?? []).includes('openDirectory');
  return wantsDirectory
    ? { canceled: false, filePaths: [projectRoot] }
    : { canceled: false, filePaths: [sourceCopyPath] };
};

// Fault seam at the real IPC boundary. `armed` drops one committed create
// reply; the next status query is also dropped so the renderer cannot
// self-heal before the visible recovery surface is exercised.
const fault = {
  armed: false,
  loseNextStatus: false,
  operationId: null,
  commits: 0,
  statusRequests: [],
  createResponses: [],
  statusResponses: [],
};
const realHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => {
  if (channel === CREATE_CHANNEL) {
    return realHandle(channel, async (event, raw) => {
      const response = await listener(event, raw);
      fault.createResponses.push(response?.ok
        ? { ok: true, status: response.status, hasProject: Object.prototype.hasOwnProperty.call(response.result ?? {}, 'project') }
        : { ok: false, status: response?.status, error: response?.error });
      if (response?.ok) fault.commits += 1;
      if (fault.armed && response?.ok) {
        fault.armed = false;
        fault.operationId = response.result.operationId;
        fault.loseNextStatus = true;
        throw new Error('Controlled R07-B response loss after Main committed the Character.');
      }
      return response;
    });
  }
  if (channel === STATUS_CHANNEL) {
    return realHandle(channel, async (event, raw) => {
      fault.statusRequests.push(structuredClone(raw));
      if (fault.loseNextStatus) {
        fault.loseNextStatus = false;
        throw new Error('Controlled R07-B first status query loss.');
      }
      const response = await listener(event, raw);
      fault.statusResponses.push(response?.ok
        ? { ok: true, status: response.status, hasProject: Object.prototype.hasOwnProperty.call(response.result ?? {}, 'project') }
        : { ok: false, status: response?.status, error: response?.error });
      return response;
    });
  }
  return realHandle(channel, listener);
};

require(path.join(root, 'dist-electron/main/index.js'));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = (fn, ...args) => win.webContents.executeJavaScript(
  `(${fn})(${args.map(value => JSON.stringify(value)).join(',')})`,
  true,
);

async function waitFor(fn, label, attempts = 240, ...args) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const value = await js(fn, ...args);
      if (value) return value;
    } catch {
      // A renderer navigation may swap the execution context between polls.
    }
    await delay(100);
  }
  throw new Error('Wait expired: ' + label);
}

const editorState = () => js(() => ({
  page: document.querySelector('[data-testid="editor-layout"]') ? 'editor' : 'other',
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  homeDisabled: Boolean(document.querySelector('[data-testid="quick-action-home"]')?.disabled),
  characters: Number(document.querySelector('.character-list-heading span')?.textContent ?? -1),
}));

function diskState() {
  const project = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
  return {
    revision: project.revision ?? null,
    characters: project.characters.length,
    characterIds: project.characters.map(character => character.id),
    characterNames: project.characters.map(character => character.name),
    voiceProfiles: project.voiceProfiles.length,
    assets: project.assets.length,
    assetIds: project.assets.map(asset => asset.id),
    shots: project.shots.length,
  };
}

async function openProject() {
  await js(() => { document.querySelector('[data-testid="open-project"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]')), 'editor after opening the project');
  await delay(600);
}

async function openCharacterImport() {
  await js(() => document.querySelector('[data-testid="resource-activity-tabs"] button[data-activity="characters"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="resource-primary-action"]')), 'character create entry');
  await js(() => document.querySelector('[data-testid="resource-primary-action"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-create-fla-import"]')), 'FLA character import entry');
  await js(() => document.querySelector('[data-testid="character-create-fla-import"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-import-dialog"]')), 'character import dialog');
  // Select the first enabled motion/part candidate when the fixture offers one.
  await waitFor(() => {
    const targets = [...document.querySelectorAll('[data-testid="fla-character-import-target"]')];
    if (targets.length === 0) return true;
    if (targets.some(node => node.getAttribute('aria-pressed') === 'true')) return true;
    const target = targets.find(node => !node.disabled);
    if (!target) return false;
    target.click();
    return true;
  }, 'candidate selection');
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-import-preview"]')), 'FLA character preview');
  // The parts aside is collapsible; an enabled create command plus no selected
  // Graphic occurrence proves this is the prepared editable-parts path, not
  // the Graphic-instance path that never writes a pending credential.
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-import-create"]:enabled')), 'editable part batch');
  await waitFor(() => {
    const input = document.querySelector('[data-testid="fla-character-import-name"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'R07B 恢复角色');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return true;
  }, 'character name');
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-import-create"]:enabled')), 'create command enabled');
}

async function run() {
  await app.whenReady();
  for (let index = 0; index < 120 && !win; index += 1) {
    win = BrowserWindow.getAllWindows()[0];
    if (!win) await delay();
  }
  assert(win, 'the real Main did not create a BrowserWindow');
  win.setSize(1440, 900);
  win.show();
  win.focus();
  await delay(2600);
  if (phase === 'followup') {
    return runFollowup();
  }
  if (phase === 'resolve') {
    return runResolve();
  }

  const baseline = diskState();
  assert.equal(baseline.characters, 1, 'the isolated Project starts with one existing Character');
  assert.equal(baseline.voiceProfiles, 1);
  assert.equal(baseline.assets, 4);

  await openProject();
  const editorBefore = await editorState();
  assert.equal(editorBefore.page, 'editor');
  assert.equal(Number(editorBefore.revision), 0, 'the opened Project starts at revision 0');

  await openCharacterImport();
  fault.armed = true;
  await js(() => {
    const buttons = [...document.querySelectorAll('[data-testid="fla-character-import-create"]')];
    const button = buttons.find(node => node.getBoundingClientRect().height > 0 && !node.disabled);
    button?.click();
    return Boolean(button);
  });
  for (let index = 0; index < 600 && fault.operationId === null && fault.createResponses.length === 0; index += 1) {
    await delay(100);
  }
  console.log('R07-B create diagnostics:', JSON.stringify({
    creates: fault.createResponses,
    operationId: fault.operationId,
    statuses: fault.statusResponses,
  }));

  // 1) Main committed, reply lost, first status query failed: the renderer must
  // keep a verified pending credential and refuse to move on.
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-import-recovery-receipt"]')), 'in-dialog recovery receipt');
  await waitFor(() => document.querySelectorAll('[data-testid="fla-character-import-create"]')[0]?.textContent?.includes('查询保存结果') ?? false, 'query affordance');
  assert.equal(fault.operationId !== null, true, 'the fault seam observed a real committed create response: ' + JSON.stringify({
    creates: fault.createResponses,
    statuses: fault.statusResponses,
    flow: await js(() => ({
      phase: document.querySelector('[data-testid="fla-character-import-dialog"]')?.dataset.importPhase ?? null,
      status: document.querySelector('[data-testid="fla-character-import-status"]')?.textContent ?? null,
    })),
  }));
  assert.equal(fault.createResponses.length, 1, 'the flow submitted the Character exactly once');
  const pending = await js(() => {
    const raw = window.localStorage.getItem('panda-stage:fla-character-create:pending:v1');
    return raw ? JSON.parse(raw) : null;
  });
  assert(pending, 'a pending credential was persisted before the commit');
  assert.equal(pending.operationId, fault.operationId, 'the persisted credential uses the real committed operationId');
  for (const field of ['projectRoot', 'projectId', 'openInstanceId', 'baseRevision', 'planId', 'poseIdentity']) {
    assert(pending[field] !== undefined && pending[field] !== null, `the persisted credential keeps ${field}`);
  }
  assert.equal(pending.projectRoot, projectRoot);
  assert.equal(pending.baseRevision, 0);
  assert.match(pending.poseIdentity, /^[a-f0-9]{64}$/u);
  assert.match(pending.planId, /^[0-9a-f-]{36}$/u);
  const receiptText = await js(() => document.querySelector('[data-testid="fla-character-import-recovery-receipt"] code')?.textContent);
  assert.equal(receiptText, fault.operationId, 'the visible receipt shows the same operationId');
  const locked = await js(() => ({
    cancelMissing: !document.querySelector('[data-testid="fla-character-import-cancel"]'),
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  }));
  assert.equal(locked.cancelMissing, true, 'the import dialog cannot be dismissed with an unresolved receipt');
  assert.equal(Number(locked.revision), 0, 'the renderer did not adopt an unconfirmed snapshot');
  for (const type of ['keyDown', 'keyUp']) {
    win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
  }
  await delay(400);
  assert.equal(
    await js(() => Boolean(document.querySelector('[data-testid="fla-character-import-dialog"]'))),
    true,
    'Escape cannot leave an unresolved FLA Character transaction',
  );
  const afterLoss = diskState();
  assert.equal(afterLoss.characters, 2, 'Main committed exactly one new Character');
  assert.equal(afterLoss.voiceProfiles, 2, 'Main committed exactly one default VoiceProfile');

  // 2) Renderer restart: the Project Center recovery panel shows the same
  // operationId. Because the renderer snapshot is still behind the committed
  // revision, the panel may only offer the verified safe-close route while it
  // keeps the credential; a fresh process resolves it.
  fs.writeFileSync(path.join(acceptance, 'phase1.json'), JSON.stringify({
    operationId: fault.operationId,
    pending,
    baseline,
    afterLoss,
  }, null, 2));
  win.webContents.reload();
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-center-screen"]')), 'Project Center after reload');
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-create-recovery"]')), 'Project Center recovery panel');
  const panelOperationId = await js(() => document.querySelector('[data-testid="fla-character-create-recovery"] code')?.textContent);
  assert.equal(panelOperationId, fault.operationId, 'the Project Center panel shows the persisted operationId');
  const requestsBeforeQuery = fault.statusRequests.length;
  await js(() => document.querySelector('[data-testid="fla-character-create-recovery-query"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-create-recovery-safe-exit"]')), 'verified safe-exit route');
  const statusQuery = fault.statusRequests[requestsBeforeQuery];
  assert(statusQuery, 'the panel queried the real status route');
  assert.equal(statusQuery.operationId, pending.operationId, 'the query uses the persisted operationId');
  assert.equal(statusQuery.projectRoot, pending.projectRoot);
  assert.equal(statusQuery.projectId, pending.projectId);
  assert.equal(
    await js(() => window.localStorage.getItem('panda-stage:fla-character-create:pending:v1') !== null),
    true,
    'a committed result with a stale renderer snapshot keeps the credential',
  );
  await js(() => document.querySelector('[data-testid="fla-character-create-recovery-safe-exit"]').click());
  await waitFor(() => (document.querySelector('[data-testid="fla-character-create-recovery"]')?.textContent ?? '').includes('已允许安全关闭'), 'safe-exit armed');
  console.log('R07-B break phase: real commit, lost reply, locked receipt and verified safe-close passed');
  console.log('R07-B break phase complete; run the resolve phase in a fresh process.');
  app.quit();
}

async function runFollowup() {
  await win.loadFile(path.join(root, 'dist/renderer/index.html'), {
    query: { flaF103Acceptance: '1' },
  });
  await waitFor(() => Boolean(window.__pandaStageFlaF103Acceptance), 'acceptance bridge');
  const before = diskState();
  await js(rootPath =>
    window.__pandaStageFlaF103Acceptance.openProject(rootPath), projectRoot);
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]')), 'follow-up editor');
  const edited = await js(() => window.__pandaStageFlaF103Acceptance.editUnsavedFixture());
  assert.equal(edited.dirty, true, 'the follow-up edit is unsaved');
  await js(() => window.__pandaStageFlaF103Acceptance.save());
  await waitFor(() => {
    const state = window.__pandaStageFlaF103Acceptance.inspect();
    return state && state.dirty === false;
  }, 'follow-up save persisted', 200);
  const after = diskState();
  assert.notEqual(
    after.characterNames[0],
    before.characterNames[0],
    'a real subsequent save changed the persisted Project',
  );
  assert.equal(after.characters, before.characters, 'the follow-up save did not change the Character count');
  fs.writeFileSync(
    path.join(acceptance, 'followup.json'),
    JSON.stringify({ before, after }, null, 2),
    'utf8',
  );
  console.log('R07-B follow-up phase: a real subsequent save changed the Project after the commit');
  app.quit();
}

async function runResolve() {
  const phase1 = JSON.parse(fs.readFileSync(path.join(acceptance, 'phase1.json'), 'utf8'));
  const pending = phase1.pending;
  const baseline = phase1.baseline;
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-center-screen"]')), 'fresh Project Center');
  assert.equal(
    await js(() => Boolean(document.querySelector('[data-testid="editor-layout"]'))),
    false,
    'the fresh process starts with no open Project',
  );
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-create-recovery"]')), 'Project Center recovery panel after restart');
  const panelOperationId = await js(() => document.querySelector('[data-testid="fla-character-create-recovery"] code')?.textContent);
  assert.equal(panelOperationId, phase1.operationId, 'the restarted panel keeps the committed operationId');
  const requestsBeforeQuery = fault.statusRequests.length;
  await js(() => document.querySelector('[data-testid="fla-character-create-recovery-query"]').click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]')), 'recovery reopens the Project', 300);
  await delay(600);
  const statusQuery = fault.statusRequests[requestsBeforeQuery];
  const statusResponse = fault.statusResponses[requestsBeforeQuery];
  assert(statusQuery, 'the recovery panel queried the real status route');
  assert.equal(statusQuery.operationId, pending.operationId, 'the recovery query uses the persisted operationId');
  assert.equal(statusQuery.projectRoot, pending.projectRoot);
  assert.equal(statusQuery.projectId, pending.projectId);
  assert(statusResponse, 'the real status route returned a response');
  assert.equal(
    statusResponse.hasProject,
    false,
    'Main returned an identity-only COMMITTED receipt after the legal follow-up save',
  );
  const followup = JSON.parse(
    fs.readFileSync(path.join(acceptance, 'followup.json'), 'utf8'),
  );
  assert.equal(
    followup.after.characterNames[0] !== followup.before.characterNames[0],
    true,
    'the follow-up save really changed the Project before recovery',
  );
  const cleared = await js(() => window.localStorage.getItem('panda-stage:fla-character-create:pending:v1'));
  assert.equal(cleared, null, 'a verified COMMITTED result clears the pending credential: ' + JSON.stringify(await js(() => ({
    revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
    panel: document.querySelector('[data-testid="fla-character-create-recovery"]')?.textContent?.slice(0, 300) ?? null,
    page: document.querySelector('[data-testid="editor-layout"]') ? 'editor' : 'project-center',
    status: [...document.querySelectorAll('[role="status"]')].map(node => node.textContent).join(' | ').slice(0, 300),
  }))));
  const reopened = await editorState();
  // A fresh open starts its own revision counter at 0; the committed
  // `savedRevision` from the real Main journal is asserted below.
  assert.equal(reopened.page, 'editor');
  await js(() => document.querySelector('[data-testid="resource-activity-tabs"] button[data-activity="characters"]')?.click());
  await waitFor(() => Boolean(document.querySelector('[data-testid="character-list-view"]')), 'character list after recovery');
  const charactersAfterRecovery = await js(() => Number(document.querySelector('.character-list-heading span')?.textContent ?? -1));
  assert.equal(charactersAfterRecovery, 2, 'the reopened Character list shows exactly two Characters');
  const afterRecovery = diskState();
  assert.deepEqual(afterRecovery.characterIds.slice(0, 1), baseline.characterIds, 'the pre-existing Character is preserved');
  assert.equal(afterRecovery.characters, 2, 'the committed result is not duplicated');
  assert.equal(afterRecovery.voiceProfiles, 2);
  assert.equal(
    baseline.assetIds.every(id => afterRecovery.assetIds.includes(id)),
    true,
    'every pre-existing Project asset is preserved',
  );
  assert(afterRecovery.assets >= baseline.assets, 'the created Character only adds its own part assets');
  assert.equal(afterRecovery.shots, 1, 'recovery did not change the Project Shots');
  assert.equal(
    afterRecovery.characterNames[0],
    followup.after.characterNames[0],
    'recovery preserves the legal follow-up edit instead of restoring the commit snapshot',
  );

  const idempotent = await js(async (operationId, rootPath, projectId) => window.pandaStage.fla.getCharacterCreateStatus({
    format: 'panda-fla-character-create-status',
    version: 1,
    operationId,
    projectRoot: rootPath,
    projectId,
  }), phase1.operationId, projectRoot, pending.projectId);
  assert.equal(idempotent.ok, true);
  assert.equal(idempotent.status, 'COMMITTED');
  assert.equal(idempotent.result.savedRevision, 1, 'Main saved exactly one revision from baseRevision 0');
  assert.equal(idempotent.result.characterId, afterRecovery.characterIds[1]);
  assert.equal(diskState().characters, 2, 'the idempotent status read never appends a Character');

  // 4) A stale credential with no Main journal entry resolves as NOT_FOUND and
  // clears itself without touching the Project.
  const fakeOperationId = crypto.randomUUID();
  await js((key, credential) => window.localStorage.setItem(key, JSON.stringify(credential)), STORAGE_KEY, {
    version: 1,
    operationId: fakeOperationId,
    projectRoot,
    projectId: pending.projectId,
    openInstanceId: pending.openInstanceId,
    baseRevision: 1,
    planId: crypto.randomUUID(),
    poseIdentity: 'a'.repeat(64),
  });
  win.webContents.reload();
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-center-screen"]')), 'Project Center after NOT_FOUND seed');
  await waitFor(() => Boolean(document.querySelector('[data-testid="fla-character-create-recovery"]')), 'NOT_FOUND recovery panel');
  await js(() => document.querySelector('[data-testid="fla-character-create-recovery-query"]').click());
  await waitFor(() => !document.querySelector('[data-testid="fla-character-create-recovery"]'), 'NOT_FOUND clears the panel', 200);
  const notFoundCleared = await js(() => window.localStorage.getItem('panda-stage:fla-character-create:pending:v1'));
  assert.equal(notFoundCleared, null, 'a NOT_FOUND receipt is terminal and clears the credential');
  assert.equal(diskState().characters, 2, 'NOT_FOUND recovery does not create or remove Characters');

  const result = {
    scenario: 'R07-B committed-but-lost FLA character transaction',
    operationId: phase1.operationId,
    panelOperationId,
    baseline,
    afterLoss: phase1.afterLoss,
    afterRecovery: diskState(),
    statusQueries: fault.statusRequests.length,
    pass: true,
  };
  console.log(JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(acceptance, 'result.json'), JSON.stringify(result, null, 2));
  console.log('R07-B resolve phase: restart query, single committed revision, preserved content and NOT_FOUND cleanup passed');
}

run().then(() => {
  dialog.showMessageBox = originalShowMessageBox;
  dialog.showOpenDialog = originalShowOpenDialog;
  win?.destroy();
  app.quit();
}).catch(error => {
  try {
    fs.writeFileSync(path.join(acceptance, 'failure.log'), String(error && error.stack || error));
    if (win && !win.isDestroyed()) {
      fs.writeFileSync(path.join(acceptance, 'failure.png'), win.webContents.capturePage().toPNG());
    }
  } catch {
    // best effort evidence only
  }
  console.error(error);
  win?.destroy();
  app.exit(1);
});
