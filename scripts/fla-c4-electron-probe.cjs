#!/usr/bin/env node
/**
 * One-source real Windows/Electron C4 routing probe.
 *
 * The probe uses the production inspection preload API and, only for a
 * successful zero-raster inspection, the production V2-R catalog API. It
 * records bounded metadata, then backs out without calling any commit API.
 */

'use strict';

const { app, BrowserWindow } = require('electron');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { openEmptyFlaProject } = require('./lib/verification-fla-fixture.cjs');
const { tmpdir } = require('node:os');
const { openFlaImport } = require('./lib/verification-menus.cjs');
const { unifiedReview, candidate, readUnifiedFlaHandoff } = require('./lib/verification-fla-handoff.cjs');
const { FlaImportService } = require('../dist-electron/main/services/FlaImportService.js');
const { HiddenWindowManager } = require('../dist-electron/main/windows/hidden-window-manager.js');
const { FlaStaticSnapshotRenderSession } = require('../dist-electron/main/services/fla-static-snapshot-render-session.js');

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--source') {
      args.source = argv[index + 1];
      index += 1;
    } else if (value === '--original-sha256') {
      args.originalSha256 = argv[index + 1];
      index += 1;
    } else if (value === '--user-data') {
      args.userData = argv[index + 1];
      index += 1;
    }
  }
  return args;
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForMainWindow() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const mainWindow = BrowserWindow.getAllWindows().find(
      (candidate) => !candidate.isDestroyed() && candidate.getTitle() === 'Panda Stage',
    );
    if (mainWindow) {
      try {
        const ready = await mainWindow.webContents.executeJavaScript(
          'Boolean(window.pandaStage?.fla?.chooseAndInspect && window.pandaStage?.fla?.staticSnapshotCatalog)',
        );
        if (ready) return mainWindow;
      } catch {
        // The main renderer may still be loading.
      }
    }
    await delay(100);
  }
  throw new Error('Panda Stage main window did not expose the C4 product APIs');
}

async function waitForExpression(window, expression, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await delay(50);
  }
  throw new Error('Unified FLA workbench did not reach: ' + expression);
}

const waitForSelector = (window, selector, timeout) =>
  waitForExpression(window, `Boolean(document.querySelector(${JSON.stringify(selector)}))`, timeout);

function observeProductionCalls() {
  const observation = { inspection: null, catalogs: [], releases: [], hiddenReady: false };
  const markReady = HiddenWindowManager.prototype.markReady;
  HiddenWindowManager.prototype.markReady = function (...args) {
    const result = markReady.apply(this, args);
    observation.hiddenReady = true;
    return result;
  };
  const inspect = FlaImportService.prototype.inspectSource;
  FlaImportService.prototype.inspectSource = async function (...args) {
    observation.inspection = await inspect.apply(this, args);
    return observation.inspection;
  };
  const catalog = FlaStaticSnapshotRenderSession.prototype.catalog;
  FlaStaticSnapshotRenderSession.prototype.catalog = async function (id, options) {
    const result = await catalog.call(this, id, options);
    if (options?.directoryFor?.search === '' && options.directoryFor.offset === 0) {
      observation.catalogs.push({ id, ok: result.ok, targetCount: result.directory?.total ?? null });
    }
    return result;
  };
  const cancel = FlaImportService.prototype.cancel;
  FlaImportService.prototype.cancel = function (request) {
    const result = cancel.call(this, request);
    observation.releases.push({ id: request.sessionId, accepted: result.accepted });
    return result;
  };
  return observation;
}

async function inspectAndRoute(userData, observation) {
  const window = await waitForMainWindow();
  const { projectRoot } = await openEmptyFlaProject(window, userData, 'C4 inspection ' + Date.now(), waitForSelector);
  const projectPath = join(projectRoot, 'project.json');
  const readEditor = () => window.webContents.executeJavaScript(`(() => {
    const stage = document.querySelector('[data-testid="project-canvas-stage"]');
    const history = document.querySelector('[data-testid="history-controls"]');
    const save = document.querySelector('[data-testid="quick-action-save"]');
    return stage && history && save ? { revision: stage.dataset.projectRevision, undo: history.dataset.undoCount, save: save.dataset.saveState } : null;
  })()`);
  const before = sha256(projectPath);
  const editorBefore = await readEditor();
  await openFlaImport(window);
  let workbench = await readUnifiedFlaHandoff(window, waitForSelector);
  const inspection = observation.inspection;
  if (!inspection?.ok) throw new Error('Unified workbench did not record a successful production inspection.');
  const catalog = observation.catalogs.find(item => item.id === inspection.sessionId && item.ok);
  if (catalog?.targetCount > 0 && workbench.snapshotCount + workbench.sequenceCount === 0) {
    const graphRows = [candidate('snapshot'), candidate('sequence')].join(', ');
    const more = `${unifiedReview} [data-testid="fla-c03-candidate-grid"] > .fla-c03-more-candidates button`;
    await window.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !document.querySelector(${JSON.stringify(graphRows)})) {
        const button = document.querySelector(${JSON.stringify(more)});
        if (!button || button.disabled) return;
        button.click();
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      }
    })()`);
    workbench = await readUnifiedFlaHandoff(window, waitForSelector);
  }
  await window.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(unifiedReview + ' [data-testid="fla-review-cancel"]')}).click()`);
  await waitForExpression(window, `!document.querySelector('[data-testid="fla-review-session"]')`);
  await waitForSelector(window, '[data-testid="asset-browser-view"]');
  return {
    ok: true,
    route: workbench.integratedReviewVisible ? 'unified' : 'blocked',
    workbench,
    trace: inspection.trace,
    mediaCount: inspection.ir.media.length,
    catalog: catalog ?? null,
    releaseAccepted: observation.releases.some(item => item.id === inspection.sessionId && item.accepted),
    projectMutation: before === sha256(projectPath) && editorBefore &&
      JSON.stringify(editorBefore) === JSON.stringify(await readEditor()) ? 'NONE' : 'CHANGED',
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(1));
  if (!args.source) throw new Error('--source is required');
  const sourcePath = resolve(args.source);
  if (!existsSync(sourcePath)) throw new Error(`FLA source is missing: ${sourcePath}`);
  const userData = args.userData ? resolve(args.userData) : mkdtempSync(join(tmpdir(), 'panda-c4-profile-'));
  mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
  process.env.VITE_DEV_SERVER_URL = '';
  process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = sourcePath;
  const observation = observeProductionCalls();
  require('../dist-electron/main/index.js');

  const sourceSha256Before = sha256(sourcePath);
  const response = await inspectAndRoute(userData, observation);
  // Do not tear down Main while it still awaits the normal hidden-window handshake.
  const readyDeadline = Date.now() + 30_000;
  while (!observation.hiddenReady && Date.now() < readyDeadline) await delay(50);
  if (!observation.hiddenReady) throw new Error('Export renderer startup handshake did not finish.');
  const sourceSha256After = sha256(sourcePath);
  const result = {
    originalSha256: String(args.originalSha256 || sourceSha256Before).toLowerCase(),
    sourceSha256Before,
    sourceSha256After,
    sourceHashInvariance: sourceSha256Before === sourceSha256After ? 'PASS' : 'FAIL',
    sourceBasename: sourcePath.split(/[\\/]/u).pop(),
    parserPath: 'real Electron Main -> C3 strict/recovery -> isolated parser -> C4 unified workbench and target directory',
    response,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.sourceHashInvariance !== 'PASS' || !response?.ok) process.exitCode = 1;
}

app.on('window-all-closed', () => {});
app.whenReady()
  .then(main)
  .then(() => setTimeout(() => app.exit(process.exitCode || 0), 300))
  .catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    setTimeout(() => app.exit(1), 300);
  });
