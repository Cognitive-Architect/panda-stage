// Focused Electron verification of the Timeline/stage and authenticated desktop entry.
/* global document, HTMLInputElement, PointerEvent */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { app, BrowserWindow, Menu } = require('electron');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'panda-foot-contact-'));
const projectRoot = path.join(scratch, 'foot.pandastage');
const profile = path.join(scratch, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
app.setPath('userData', profile);
const { migrateProject } = require('../dist-electron/domain/index.js');
const project = migrateProject(require('../demo-project/project-v1.example.json'));
project.assets = project.assets.map(asset => ({ ...asset, sha256: createHash('sha256')
  .update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex') }));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });
const file = path.join(projectRoot, 'project.json');
fs.writeFileSync(file, JSON.stringify(project));
const { id: shotId, layers } = project.shots[0];
const layerId = layers.find(layer => layer.source.kind === 'character').id;
app.whenReady().then(() => Menu.setApplicationMenu(null));
require('../dist-electron/main/index.js');

const cli = async (name, args = {}) => {
  const { stdout } = await promisify(execFile)('node', [path.join(__dirname, 'panda-live.cjs'),
    '--session-dir', profile, name, JSON.stringify(args)], { timeout: 10000 });
  const result = JSON.parse(stdout);
  assert(result.ok, `${name}: ${JSON.stringify(result)}`);
  return result.data;
};
const pause = () => new Promise(resolve => setTimeout(resolve, 80));
let win;
async function wait(read, label) {
  for (let tries = 0; tries < 120; tries++) {
    try { const value = await read(); if (value) return value; } catch { /* startup navigation */ }
    await pause();
  }
  throw new Error(`Wait expired: ${label}`);
}
const js = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
const click = selector => js(s => { const button = document.querySelector(s); if (!button) return false; button.click(); return true; }, selector);
const button = label => js(text => {
  const target = [...document.querySelectorAll('button')].find(item => item.textContent.trim() === text);
  if (!target || target.disabled) return false;
  target.click(); return true;
}, label);
const marker = () => cli('state').then(({ session }) => cli('effects.inspect', { session, shotId }));
const lifecycle = ({ session, project: { revision } }) => ({ sessionId: session.sessionId,
  expected: { projectId: session.projectId, instanceId: session.instanceId, revision } });
async function run() {
  await app.whenReady();
  win = await wait(() => BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.getTitle() === 'Panda Stage'), 'main window');
  const sessions = await wait(async () => {
    const result = await cli('sessions');
    return result.sessions.length === 1 && win.webContents.getURL() &&
      !win.webContents.isLoadingMainFrame() && result.sessions;
  }, 'authenticated desktop session');
  process.stdout.write('Desktop session ready; opening disposable fixture\n');
  await cli('project.open', { sessionId: sessions[0].sessionId, expected: null, projectRoot });
  await wait(() => js(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]'))), 'editor ready');
  process.stdout.write('Editor ready; setting range and picking points\n');
  const { session } = await cli('state');
  await cli('navigate', { session, shotId, layerId, timeMs: 833 });
  assert(await click('[data-testid="timeline-loop-in"]'));
  await cli('navigate', { session, shotId, layerId, timeMs: 1583 });
  assert(await click('[data-testid="timeline-loop-out"]'));
  await wait(() => button('落脚标定'), 'timeline marker editor');
  for (const [label, offset] of [['点鞋跟', 0.35], ['点前掌', 0.38]]) {
    assert(await button(label));
    await wait(() => js(() => !!document.querySelector('.canvas-stage-pick-hint')), 'stage picker ready');
    await js(x => {
      const stage = document.querySelector('[data-testid="project-canvas-stage"]');
      const r = stage.getBoundingClientRect();
      stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: r.left + r.width * x,
        clientY: r.top + r.height * 0.6 }));
    }, offset);
    await wait(() => js(text => [...document.querySelectorAll('button')].some(item => item.textContent === text),
      label.replace('点', '重选')), label);
  }
  assert(await button('保存标定'));
  const ui = (await marker()).markers[0];
  assert.equal(ui.timeMs, 1583);
  assert.equal(ui.footContact.side, 'left');
  assert(ui.footContact.heel.x < ui.footContact.forefoot.x);
  process.stdout.write('Canvas points saved; checking that a phase edit cannot move the marker\n');
  assert(await js(() => {
    const phase = document.querySelector('select[aria-label="动作阶段"]');
    if (!phase) return false;
    phase.value = 'support';
    phase.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }));
  await cli('navigate', { session, shotId, layerId, timeMs: 1250 });
  await wait(() => js(() => [...document.querySelectorAll('button')].some(item => item.textContent.trim() === '回 F38')), 'return to the draft frame');
  assert.equal(await button('保存标定'), false);
  assert.deepEqual((await marker()).markers[0], ui);
  assert(await button('回 F38'));
  await wait(() => button('保存标定'), 'save the original frame');
  const phaseEdit = (await marker()).markers[0];
  assert.equal(phaseEdit.timeMs, ui.timeMs);
  assert.equal(phaseEdit.footContact.phase, 'support');
  for (const point of ['heel', 'forefoot']) assert.deepEqual(phaseEdit.footContact[point], ui.footContact[point]);
  process.stdout.write('Frame and both points preserved; testing desktop correction and reopen\n');
  const current = await cli('state');
  await cli('effects.marker.foot-contact', { session, expectedRevision: current.project.revision, shotId,
    edit: { ...phaseEdit.footContact, frame: 38, range: { first: 20, last: 38 }, side: 'right', markerId: ui.id,
      phase: 'lift-off', intentionalAirborne: true } });
  assert(await js(id => {
    const selection = document.querySelector('select[aria-label="落脚标记"]');
    if (!selection) return false;
    selection.value = id;
    selection.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, ui.id));
  await wait(() => button('点位留空'), 'retouch the marked lift-off');
  await wait(() => button('保存标定'), 'save lift-off without points');
  const retouched = (await marker()).markers.find(row => row.id === ui.id);
  assert.equal(retouched.footContact.heel, undefined);
  assert.equal(retouched.footContact.intentionalAirborne, true);
  await cli('navigate', { session, shotId, layerId, timeMs: 833 });
  assert(await js(() => {
    const selection = document.querySelector('select[aria-label="落脚标记"]');
    if (!selection) return false;
    selection.value = '';
    selection.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }));
  assert(await js(() => {
    const side = document.querySelector('select[aria-label="左右脚"]');
    if (!side) return false;
    side.value = 'right';
    side.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }));
  assert(await js(() => {
    const occurrence = document.querySelector('input[aria-label="动作次数"]');
    if (!occurrence || occurrence.disabled) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(occurrence, '2');
    occurrence.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }));
  await wait(() => button('保存标定'), 'save a new foot contact after changing side and occurrence');
  await cli('project.save', lifecycle(await cli('state')));
  await cli('project.close', lifecycle(await cli('state')));
  const closed = await cli('sessions');
  await cli('project.open', { sessionId: closed.sessions[0]?.sessionId ?? session.sessionId, expected: null, projectRoot });
  const restored = await wait(async () => {
    const { markers } = await marker();
    return markers.length === 2 && markers;
  }, 'both markers on reopened project');
  const reopened = restored.find(row => row.id === ui.id);
  assert(reopened);
  assert.equal(reopened.id, ui.id);
  assert.equal(reopened.footContact.side, 'right');
  assert.equal(reopened.footContact.intentionalAirborne, true);
  assert.deepEqual(reopened.footContact.source, ui.footContact.source);
  const newContact = restored.find(row => row.id !== ui.id);
  assert.equal(newContact.timeMs, 833);
  assert.equal(newContact.footContact.side, 'right');
  assert.equal(newContact.footContact.occurrence, 2);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.shots[0].timelineEvents, project.shots[0].timelineEvents);
  process.stdout.write('PASS Timeline canvas points, authenticated correction, save/reopen and untouched action keys\n');
}
const watchdog = setTimeout(() => { console.error('Foot-contact desktop check timed out.'); app.exit(1); }, 65_000);
run().then(() => { clearTimeout(watchdog); app.exit(0); }, error => {
  clearTimeout(watchdog); console.error(error); app.exit(1);
});
