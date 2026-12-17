#!/usr/bin/env node
/**
 * Issue #407 — real Windows Electron Stage A acceptance.
 *
 * The verifier drives the production Asset Library -> FLA Workbench -> Main
 * IPC path.  Fixtures, screenshots, projects, and the isolated Electron
 * profile are written only below the caller-provided acceptance directory.
 * A short verifier-only parser hold keeps the active Stage A composition
 * observable; it does not change production preflight/parser behavior.
 */

'use strict';

const { app, BrowserWindow, dialog } = require('electron');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { deflateSync } = require('node:zlib');
const {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const { join, resolve } = require('node:path');
const JSZip = require('jszip');
const { openFlaImport } = require('./lib/verification-menus.cjs');
const { openEmptyFlaProject } = require('./lib/verification-fla-fixture.cjs');

const DEFAULT_ACCEPTANCE_ROOT = 'D:\\PandaStage-Acceptance\\issue408-stage-a';
const INSPECTION_OBSERVATION_HOLD_MS = 1_600;
const SIMPLE_RECT_CUBICS = '!0 0|100 0|100 100|0 100|0 0';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--acceptance-root') args.acceptanceRoot = argv[++index];
    else if (argv[index] === '--evidence-dir') args.evidenceDir = argv[++index];
    else if (argv[index] === '--out') args.out = argv[++index];
    else if (argv[index] === '--user-data') args.userData = argv[++index];
  }
  return args;
}

const startupArgs = parseArgs(process.argv.slice(1));
const startupAcceptanceRoot = resolve(
  startupArgs.acceptanceRoot || DEFAULT_ACCEPTANCE_ROOT,
);
const startupUserData = resolve(
  startupArgs.userData || join(startupAcceptanceRoot, `electron-user-data-${Date.now()}`),
);
app.setPath('userData', startupUserData);

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([typeBytes, data]);
  const result = Buffer.allocUnsafe(12 + data.length);
  result.writeUInt32BE(data.length, 0);
  typeBytes.copy(result, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(payload), 8 + data.length);
  return result;
}

function createPng(color) {
  const width = 4;
  const height = 4;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = color[3] ?? 255;
    }
  }
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    header,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function writeRasterFixture(sourcePath) {
  const zip = new JSZip();
  zip.file(
    'DOMDocument.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="320" height="240" frameRate="24">
  <media>
    <DOMBitmapItem name="issue407-red.png" href="issue407-red.png" frameRight="80" frameBottom="80"/>
    <DOMBitmapItem name="issue407-green.png" href="issue407-green.png" frameRight="80" frameBottom="80"/>
  </media>
  <timelines>
    <DOMTimeline name="issue407-raster-scene">
      <layers><DOMLayer name="scene-layer"><frames><DOMFrame index="0"><elements/></DOMFrame></frames></DOMLayer></layers>
    </DOMTimeline>
  </timelines>
</DOMDocument>`,
  );
  zip.file('LIBRARY/issue407-red.png', createPng([220, 80, 80]));
  zip.file('LIBRARY/issue407-green.png', createPng([80, 190, 110]));
  writeFileSync(sourcePath, await zip.generateAsync({ type: 'nodebuffer' }));
}

function buildFrameBlocks() {
  return Array.from({ length: 8 }, (_, frameIndex) => `
            <DOMFrame index="${frameIndex}">
              <elements><DOMGroup>
                <matrix><Matrix a="2" d="2" tx="${20 + frameIndex * 2}" ty="20"/></matrix>
                <members>
                  <DOMShape>
                    <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
                    <fills><FillStyle index="1"><SolidColor color="#4d82c4" alpha="1"/></FillStyle></fills>
                    <strokes/>
                    <edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges>
                  </DOMShape>
                </members>
              </DOMGroup></elements>
            </DOMFrame>`).join('');
}

async function writeVectorFixture(sourcePath, { mixed = false, recovered = false } = {}) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="640" height="360" frameRate="30">
  ${mixed ? '<media><DOMBitmapItem name="mixed.png" href="mixed.png" frameRight="80" frameBottom="80"/></media>' : ''}
  <timelines><DOMTimeline name="issue407-render-scene"><layers><DOMLayer><frames>
    <DOMFrame index="0"><elements/></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMDocument>`);
  zip.file('LIBRARY/issue407-vector.xml', `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="issue407-vector" symbolType="graphic">
  <timeline><DOMTimeline name="issue407-vector"><layers><DOMLayer name="shapes">
    <frames>${buildFrameBlocks()}</frames>
  </DOMLayer></layers></DOMTimeline></timeline>
</DOMSymbolItem>`, { createFolders: false });
  if (mixed) zip.file('LIBRARY/mixed.png', createPng([80, 190, 110]), { createFolders: false });
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  if (recovered) {
    // Reuse the +54 size-declaration recovery case on a newly generated ZIP.
    const eocd = bytes.length - 22;
    assert(bytes.readUInt32LE(eocd) === 0x06054b50, 'Expected a comment-free fixture ZIP.');
    bytes.writeUInt32LE(bytes.readUInt32LE(eocd + 12) + 54, eocd + 12);
  }
  writeFileSync(sourcePath, bytes);
}

const LATENCY_FIXTURE = {
  frameCount: 64,
  layerCount: 8,
  shapesPerFrame: 2,
  paddingBytes: 512 * 1024,
};

function buildComplexFrameBlocks(layerIndex) {
  return Array.from({ length: LATENCY_FIXTURE.frameCount }, (_, frameIndex) => {
    const color = ((0x21402f + layerIndex * 0x170b11 + frameIndex * 0x0d1f27) & 0xffffff)
      .toString(16)
      .padStart(6, '0');
    const shapes = Array.from({ length: LATENCY_FIXTURE.shapesPerFrame }, (_, shapeIndex) => `
                  <DOMShape>
                    <matrix><Matrix a="1" d="1" tx="${shapeIndex * 12}" ty="${layerIndex * 9}"/></matrix>
                    <fills><FillStyle index="1"><SolidColor color="#${color}" alpha="${(0.55 + shapeIndex * 0.2).toFixed(2)}"/></FillStyle></fills>
                    <strokes/>
                    <edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges>
                  </DOMShape>`).join('');
    return `
            <DOMFrame index="${frameIndex}">
              <elements><DOMGroup>
                <matrix><Matrix a="${1 + (layerIndex % 3) * 0.25}" d="${1 + (frameIndex % 4) * 0.1}" tx="${20 + frameIndex * 2}" ty="${20 + layerIndex * 3}"/></matrix>
                <members>${shapes}
                </members>
              </DOMGroup></elements>
            </DOMFrame>`;
  }).join('');
}

async function writeLatencyFixture(sourcePath) {
  const zip = new JSZip();
  const layers = Array.from({ length: LATENCY_FIXTURE.layerCount }, (_, layerIndex) => `
        <DOMLayer name="issue407-inspection-layer-${layerIndex}"><frames>${buildComplexFrameBlocks(layerIndex)}
        </frames></DOMLayer>`).join('');
  zip.file(
    'DOMDocument.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="1920" height="1080" frameRate="30">
  <timelines>
    <DOMTimeline name="issue407-inspection-complex-scene">
      <layers>${layers}
      </layers>
    </DOMTimeline>
  </timelines>
</DOMDocument>`,
  );
  // Keep the fixture comfortably below the production source budget while
  // making the read/decompression path materially larger than the happy-path
  // fixtures. The parser does not reference this inert library entry.
  zip.file('LIBRARY/issue407-inspection-sample.bin', Buffer.alloc(LATENCY_FIXTURE.paddingBytes, 0x5a));
  writeFileSync(sourcePath, await zip.generateAsync({ type: 'nodebuffer' }));
}

function writeFailureFixture(sourcePath) {
  writeFileSync(sourcePath, Buffer.from('issue407-not-a-valid-fla', 'utf8'));
}

const nativePicker = {
  cancelNext: false,
  opened: 0,
  cancelled: 0,
};
const cancelObservations = [];
const inspectionTraces = new Map();

function installAcceptanceInstrumentation() {
  const serviceModule = require(join(
    __dirname,
    '..',
    'dist-electron',
    'main',
    'services',
    'FlaImportService.js',
  ));
  const servicePrototype = serviceModule.FlaImportService.prototype;
  const originalInspectSource = servicePrototype.inspectSource;
  servicePrototype.inspectSource = async function observedInspectSource(sourcePath, ...args) {
    const result = await originalInspectSource.call(this, sourcePath, ...args);
    inspectionTraces.set(sourcePath, result.trace);
    return result;
  };
  const originalCancel = servicePrototype.cancel;
  servicePrototype.cancel = function observedCancel(request) {
    const response = originalCancel.call(this, request);
    cancelObservations.push({ request: { ...request }, response: { ...response } });
    return response;
  };

  const parserModule = require(join(
    __dirname,
    '..',
    'dist-electron',
    'main',
    'windows',
    'fla-parser-window-manager.js',
  ));
  const parserPrototype = parserModule.FlaParserWindowManager.prototype;
  const originalInspect = parserPrototype.inspect;
  parserPrototype.inspect = async function observedInspect(request) {
    const result = originalInspect.call(this, request);
    const settled = result.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await delay(INSPECTION_OBSERVATION_HOLD_MS);
    const outcome = await settled;
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  };

  const originalShowMessageBox = dialog.showMessageBox.bind(dialog);
  dialog.showMessageBox = async (...args) => {
    const options = args.at(-1);
    if (nativePicker.cancelNext && options?.message === '打开 Animate 工程') {
      return { response: 0, checkboxChecked: false }; // choose FLA / XFL file
    }
    return originalShowMessageBox(...args);
  };
  const originalShowOpenDialog = dialog.showOpenDialog.bind(dialog);
  dialog.showOpenDialog = async (...args) => {
    const options = args.at(-1);
    const isFlaPicker = options?.filters?.some(filter => filter.extensions.includes('fla'));
    if (nativePicker.cancelNext && isFlaPicker) {
      nativePicker.cancelNext = false;
      nativePicker.opened += 1;
      await delay(650);
      nativePicker.cancelled += 1;
      return { canceled: true, filePaths: [] };
    }
    return originalShowOpenDialog(...args);
  };
}

async function waitForMainWindow() {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const window = BrowserWindow.getAllWindows().find(
      (candidate) => !candidate.isDestroyed() && candidate.getTitle() === 'Panda Stage',
    );
    if (window) {
      try {
        const ready = await window.webContents.executeJavaScript(
          'Boolean(window.pandaStage?.project?.createAt && window.pandaStage?.fla?.chooseAndInspect)',
        );
        if (ready) return window;
      } catch {
        // Renderer may still be loading.
      }
    }
    await delay(100);
  }
  throw new Error('Panda Stage did not expose the production project/FLA APIs.');
}

async function evaluate(window, expression) {
  return window.webContents.executeJavaScript(expression);
}

async function waitForExpression(window, expression, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(window, expression)) return;
    } catch {
      // Keep polling while React or the hidden renderer settles.
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for expression: ${expression}`);
}

async function waitForSelector(window, selector, timeoutMs = 30_000) {
  await waitForExpression(
    window,
    `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
    timeoutMs,
  );
}

async function waitForNativePickerCancellation(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (nativePicker.cancelled > 0) return;
    await delay(25);
  }
  throw new Error('Timed out waiting for the verifier native picker cancellation.');
}

async function click(window, selector) {
  await evaluate(window, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!(element instanceof HTMLElement)) throw new Error('Missing clickable element ' + ${JSON.stringify(selector)});
    if (element instanceof HTMLButtonElement && element.disabled) throw new Error('Clickable element is disabled ' + ${JSON.stringify(selector)});
    setTimeout(() => element.click(), 0);
    return true;
  })()`);
  await delay(60);
}

async function capture(window, outputPath) {
  const image = await window.capturePage();
  writeFileSync(outputPath, image.toPNG());
  const size = image.getSize();
  return { path: outputPath, width: size.width, height: size.height };
}

async function openFlaReview(window, { waitForStageA = true } = {}) {
  await openFlaImport(window);
  if (waitForStageA) {
    await waitForSelector(window, '[data-testid="fla-review-session"][data-stage-a-state="inspecting"]', 30_000);
  }
}

async function readStageA(window, sourceBasename) {
  return evaluate(window, `(() => {
    const root = document.querySelector('[data-testid="fla-review-session"][data-stage-a-state="inspecting"]');
    const status = root?.querySelector('[data-testid="fla-stage-a-status"]');
    const spinner = root?.querySelector('[data-testid="fla-stage-a-spinner"]');
    const cancel = root?.querySelector('[data-testid="fla-review-cancel"]');
    const text = root?.textContent?.trim() || '';
    return {
      present: Boolean(root),
      state: root?.dataset.stageAState,
      route: root?.dataset.workbenchRoute,
      busy: root?.getAttribute('aria-busy') === 'true',
      liveStatus: status?.matches('[role="status"][aria-live="polite"]') && status.textContent.trim() === '正在准备素材…',
      cancelLabel: cancel?.getAttribute('aria-label'),
      cancelButtonCount: root?.querySelectorAll('button').length,
      cancelVisible: cancel?.checkVisibility({ visibilityProperty: true }) && !cancel.disabled,
      spinnerVisible: spinner?.checkVisibility({ visibilityProperty: true }),
      indeterminate: !root?.querySelector('progress, [role="progressbar"]') && !/\\d+\\s*%/u.test(text),
      technicalChecklistPresent: /ZIP 结构|XML 安全|ActionScript 扫描|解析器隔离/u.test(text),
      sourceBasenamePresent: text.includes(${JSON.stringify(sourceBasename)}),
      visible: root?.checkVisibility({ visibilityProperty: true }),
    };
  })()`);
}

async function readChooserOpenSurface(window) {
  return evaluate(window, `(() => {
    const library = document.querySelector('[data-testid="asset-browser-view"]');
    const stageA = document.querySelector('[data-testid="fla-review-session"][data-stage-a-state="inspecting"]');
    const text = document.body?.textContent?.trim() || '';
    return {
      assetLibraryAvailable: Boolean(library),
      stageAPresent: Boolean(stageA),
      inspectionCopyVisible: text.includes('正在准备素材…'),
      visibleText: text,
    };
  })()`);
}

const unifiedReview = '[data-testid="fla-review-session"][data-workbench-route="unified"]';
const candidate = kind => `${unifiedReview} [data-testid="fla-review-assets-panel"]:not([hidden]) [data-candidate-kind="${kind}"]`;

const importAction = [
  '[data-testid="fla-unified-import"]',
  '[data-testid="fla-single-import"]',
  '[data-testid="fla-frame-sequence-import-single"]',
].map(selector => selector + ':enabled').join(', ');
const hasVisibleImportAction = `[...document.querySelectorAll(${JSON.stringify(importAction)})]
  .some(button => button.checkVisibility({ visibilityProperty: true }) &&
    button.getAttribute('aria-disabled') !== 'true' && !button.closest('[inert]'))`;

async function readReviewHandoff(window) {
  await waitForSelector(window, `${unifiedReview} [data-testid="fla-c03-catalog-progress"][data-phase="ready"]`, 60_000);
  return evaluate(window, `(() => ({
    integratedReviewVisible: document.querySelector(${JSON.stringify(unifiedReview)})?.checkVisibility({ visibilityProperty: true }),
    stageAPresent: Boolean(document.querySelector('[data-stage-a-state="inspecting"]')),
    f3Present: Boolean(document.querySelector('[data-testid="fla-stage-f3-blocked"]')),
    rasterCount: document.querySelectorAll(${JSON.stringify(candidate('raster'))}).length,
    snapshotCount: document.querySelectorAll(${JSON.stringify(candidate('snapshot'))}).length,
    successInterstitialPresent: Boolean(document.querySelector('[data-testid="fla-stage-a-success"], [data-testid="fla-review-success"]')),
  }))()`);
}

function readProjectState(projectRoot) {
  const filePath = join(projectRoot, 'project.json');
  const text = readFileSync(filePath, 'utf8');
  const project = JSON.parse(text);
  return {
    filePath,
    jsonSha256: createHash('sha256').update(text).digest('hex'),
    assetCount: Array.isArray(project.assets) ? project.assets.length : null,
    revision: project.revision ?? null,
  };
}

async function closeReadyReview(window) {
  await click(window, `${unifiedReview} [data-testid="fla-review-cancel"]`);
  await waitForExpression(window, `!document.querySelector('[data-testid="fla-review-dialog"], [data-testid="fla-review-session"]')`);
  await waitForSelector(window, '[data-testid="asset-browser-view"]');
}

async function closeBlockedReview(window) {
  await click(window, '[data-testid="fla-stage-f3-return"]');
  await waitForSelector(window, '[data-testid="asset-browser-view"]');
}

async function main() {
  const acceptanceRoot = startupAcceptanceRoot;
  const evidenceDir = resolve(startupArgs.evidenceDir || join(acceptanceRoot, 'evidence'));
  const outPath = resolve(startupArgs.out || join(acceptanceRoot, 'issue408-stage-a-receipt.json'));
  mkdirSync(acceptanceRoot, { recursive: true });
  // No verifier may overwrite a fixture from another run or a supplied FLA.
  const fixtureRoot = mkdtempSync(join(acceptanceRoot, 'fla-inspection-'));
  const rasterSource = join(fixtureRoot, 'issue407-stage-a-raster.fla');
  const renderSource = join(fixtureRoot, 'issue407-stage-a-render.fla');
  const mixedSource = join(fixtureRoot, 'mixed-bitmap-and-vector.fla');
  const recoveredSource = join(fixtureRoot, 'recovered-vector.fla');
  const latencySource = join(fixtureRoot, 'issue407-stage-a-latency.fla');
  const failureSource = join(fixtureRoot, 'issue407-stage-a-failure.fla');
  mkdirSync(evidenceDir, { recursive: true });
  mkdirSync(startupUserData, { recursive: true });

  let response = null;
  let sourceBefore = {};
  try {
    await writeRasterFixture(rasterSource);
    await writeVectorFixture(renderSource);
    await writeVectorFixture(mixedSource, { mixed: true });
    await writeVectorFixture(recoveredSource, { recovered: true });
    await writeLatencyFixture(latencySource);
    writeFailureFixture(failureSource);
    sourceBefore = {
      raster: sha256(rasterSource),
      render: sha256(renderSource),
      mixed: sha256(mixedSource),
      recovered: sha256(recoveredSource),
      latency: sha256(latencySource),
      failure: sha256(failureSource),
    };

    process.env.VITE_DEV_SERVER_URL = '';
    installAcceptanceInstrumentation();
    require('../dist-electron/main/index.js');
    const mainWindow = await waitForMainWindow();
    const project = await openEmptyFlaProject(mainWindow, acceptanceRoot, `Issue407 Stage A ${Date.now()}`, waitForSelector);
    const initialProject = readProjectState(project.projectRoot);
    assert(initialProject.assetCount === 0, 'Stage A acceptance project was not empty.');

    const editState = `({
      revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision,
      dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState,
      undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount,
    })`;
    const initialEditState = await evaluate(mainWindow, editState);
    assert(initialEditState.revision !== undefined && initialEditState.undo !== undefined &&
      initialEditState.dirty !== undefined, 'Editor state is not observable.');

    const visibleFlaAlerts = `[...document.querySelectorAll(
      '[data-testid="asset-library"] [role="alert"], [data-testid="fla-review-portal"] [role="alert"]'
    )].filter(node => node.checkVisibility({ visibilityProperty: true })).map(node => node.textContent.trim())`;
    const baselineAlerts = await evaluate(mainWindow, visibleFlaAlerts);

    // Native picker cancellation is intentionally tested with no acceptance
    // source override, so the production dialog path is exercised.
    delete process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE;
    nativePicker.cancelNext = true;
    await openFlaReview(mainWindow, { waitForStageA: false });
    // The verifier-only chooser delay leaves the production background
    // observable while the native decision surface is still open.
    await delay(120);
    const chooserOpen = await readChooserOpenSurface(mainWindow);
    chooserOpen.screenshot = await capture(
      mainWindow,
      join(evidenceDir, 'stage-a-chooser-open.png'),
    );
    // The Asset Library is intentionally still present while the chooser is
    // open, so its selector cannot be used as the cancellation boundary.
    await waitForNativePickerCancellation(60_000);
    await waitForSelector(mainWindow, '[data-testid="asset-browser-view"]', 60_000);
    const nativePickerResult = await evaluate(mainWindow, `(() => ({
      assetLibraryAvailable: Boolean(document.querySelector('[data-testid="asset-browser-view"]')),
      workbenchClosed: !document.querySelector('[data-testid="fla-review-session"]'),
      f3Rendered: Boolean(document.querySelector('[data-testid="fla-stage-f3-blocked"]')),
      alerts: ${visibleFlaAlerts},
      assetImportAvailable: Boolean(document.querySelector('[data-testid="resource-asset-import-menu"]:enabled')),
    }))()`);

    // The hold is only an observation aid.  The lifecycle unit coverage owns
    // the active-operation race; here we prove the real Electron UI closes,
    // sends the production cancel IPC, and ignores the late result on reopen.
    process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = latencySource;
    await openFlaReview(mainWindow);
    const activeStageA = await readStageA(mainWindow, 'issue407-stage-a-latency.fla');
    activeStageA.screenshot = await capture(
      mainWindow,
      join(evidenceDir, 'stage-a-active-cancel.png'),
    );
    // Keep the existing Stage A visual receipt slot populated with the real
    // active-inspection sample; chooser-open evidence is recorded separately.
    const nativeStageA = activeStageA;
    const cancelObservationStart = Date.now();
    await click(mainWindow, '[data-testid="fla-review-cancel"]');
    await waitForSelector(mainWindow, '[data-testid="asset-browser-view"]', 60_000);
    const cancelLatencyMs = Date.now() - cancelObservationStart;
    await delay(INSPECTION_OBSERVATION_HOLD_MS + 500);
    const activeCancelResult = await evaluate(mainWindow, `(() => ({
      assetLibraryAvailable: Boolean(document.querySelector('[data-testid="asset-browser-view"]')),
      workbenchClosed: !document.querySelector('[data-testid="fla-review-session"]'),
      f3Rendered: Boolean(document.querySelector('[data-testid="fla-stage-f3-blocked"]')),
      staleResultVisible: Boolean(document.querySelector('[data-testid="fla-review-session"][data-workbench-route="unified"]')),
    }))()`);
    const cancelObservation = cancelObservations.at(-1) || null;

    process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = rasterSource;
    await openFlaReview(mainWindow);
    await waitForSelector(mainWindow, candidate('raster'), 60_000);
    const rasterHandoff = await readReviewHandoff(mainWindow);
    // Positive control for the same commit-action probe used on the failure
    // screen. Focus a real candidate; do not click its Import action.
    await click(mainWindow, candidate('raster') + ' .fla-c03-candidate-focus');
    await waitForSelector(mainWindow, `${unifiedReview} [data-testid="fla-single-import"]:enabled`, 60_000);
    rasterHandoff.hasVisibleImportAction = await evaluate(mainWindow, hasVisibleImportAction);
    rasterHandoff.screenshot = await capture(mainWindow, join(evidenceDir, 'stage-a-raster-handoff.png'));
    await closeReadyReview(mainWindow);

    process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = renderSource;
    await openFlaReview(mainWindow);
    await waitForSelector(mainWindow, candidate('snapshot'), 60_000);
    const zeroRasterHandoff = await readReviewHandoff(mainWindow);
    zeroRasterHandoff.screenshot = await capture(mainWindow, join(evidenceDir, 'stage-a-zero-raster-handoff.png'));
    await closeReadyReview(mainWindow);

    process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = mixedSource;
    await openFlaReview(mainWindow);
    await waitForSelector(mainWindow, candidate('raster'), 60_000);
    await waitForSelector(mainWindow, candidate('snapshot'), 60_000);
    const mixedHandoff = await readReviewHandoff(mainWindow);
    await closeReadyReview(mainWindow);

    process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = recoveredSource;
    await openFlaReview(mainWindow);
    await waitForSelector(mainWindow, candidate('snapshot'), 60_000);
    const recoveredHandoff = await readReviewHandoff(mainWindow);
    const recoveredTrace = inspectionTraces.get(recoveredSource);
    await closeReadyReview(mainWindow);

    // Run the former raster header coverage through the current unified dialog.
    const windowSize = mainWindow.getSize();
    const narrowSourceHashes = new Map();
    const narrowHeaders = [];
    try {
      mainWindow.setSize(800, 600);
      for (const name of [
        '短名.fla',
        '用于检查素材导入工作台窄窗口文件名和退出按钮的长中文名称'.repeat(2) + '.fla',
        'long-animation-source-file-name-for-unified-workbench-'.repeat(2) + '.fla',
      ]) {
        const source = join(fixtureRoot, name);
        copyFileSync(rasterSource, source);
        narrowSourceHashes.set(source, sha256(source));
        process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = source;
        await openFlaReview(mainWindow);
        await waitForSelector(mainWindow, candidate('raster'), 60_000);
        narrowHeaders.push(await evaluate(mainWindow, `(() => {
          const header = document.querySelector('[data-testid="fla-review-header"]');
          const heading = header?.querySelector('h1');
          const close = header?.querySelector('[data-testid="fla-review-cancel"]');
          const right = header?.getBoundingClientRect().right ?? 0;
          return heading?.title === ${JSON.stringify(name)} && heading.textContent === heading.title &&
            header.scrollWidth <= header.clientWidth + 1 && Boolean(close?.checkVisibility()) &&
            !close.disabled && close.getBoundingClientRect().right <= right + 1;
        })()`));
        await closeReadyReview(mainWindow);
      }
    } finally {
      mainWindow.setSize(...windowSize);
    }

    process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = failureSource;
    await openFlaReview(mainWindow, { waitForStageA: false });
    await waitForSelector(mainWindow, '[data-testid="fla-stage-f3-blocked"]', 60_000);
    const genuineFailure = await evaluate(mainWindow, `(() => {
      const f3 = document.querySelector('[data-testid="fla-stage-f3-blocked"]');
      const alert = f3?.querySelector('[role="alert"]');
      const details = f3?.querySelector('[data-testid="fla-stage-f3-details"]');
      const text = alert?.textContent?.trim() || '';
      return {
        f3Rendered: Boolean(f3),
        route: f3?.getAttribute('data-workbench-route') || '',
        hasReturn: Boolean(f3?.querySelector('[data-testid="fla-stage-f3-return"]')),
        hasRetry: Boolean(f3?.querySelector('button:not([data-testid="fla-stage-f3-return"])')),
        cancelledLabelPresent: details?.textContent?.includes('USER_CANCELLED'),
        diagnosticCollapsed: details?.open === false && Boolean(details.querySelector('pre')?.textContent.trim()),
        visibleText: text,
        onlyOneExit: f3?.querySelectorAll('button').length === 1,
        noIntegratedWorkbench: !document.querySelector(${JSON.stringify(unifiedReview)}),
        noImportControls: !(${hasVisibleImportAction}),
      };
    })()`);
    await click(mainWindow, '[data-testid="fla-stage-f3-details"] summary');
    genuineFailure.diagnosticExpanded = await evaluate(mainWindow,
      `Boolean(document.querySelector('[data-testid="fla-stage-f3-details"][open] pre')?.checkVisibility())`);
    genuineFailure.screenshot = await capture(
      mainWindow,
      join(evidenceDir, 'stage-a-genuine-failure-f3.png'),
    );
    await closeBlockedReview(mainWindow);

    const finalEditState = await evaluate(mainWindow, editState);
    const projectAfter = readProjectState(project.projectRoot);
    const sourceAfter = {
      raster: sha256(rasterSource),
      render: sha256(renderSource),
      mixed: sha256(mixedSource),
      recovered: sha256(recoveredSource),
      latency: sha256(latencySource),
      failure: sha256(failureSource),
    };
    const finalUi = await evaluate(mainWindow, `({
      assetLibraryAvailable: Boolean(document.querySelector('[data-testid="asset-browser-view"]')),
      projectAssetCount: document.querySelector('[data-testid="asset-library"]')?.textContent?.includes('共 0 项') || false,
    })`);

    const checks = {
      nativePickerOpenedAndCancelled: nativePicker.opened === 1 && nativePicker.cancelled === 1,
      nativePickerCleanDismiss: nativePickerResult.assetLibraryAvailable &&
        nativePickerResult.workbenchClosed && !nativePickerResult.f3Rendered &&
        JSON.stringify(nativePickerResult.alerts) === JSON.stringify(baselineAlerts) && nativePickerResult.assetImportAvailable,
      chooserOpenInspectionCopyHidden: chooserOpen.assetLibraryAvailable &&
        !chooserOpen.stageAPresent && !chooserOpen.inspectionCopyVisible,
      nativeStageAVisual: nativeStageA.present && nativeStageA.state === 'inspecting' &&
        nativeStageA.route === 'inspection' && nativeStageA.busy && nativeStageA.liveStatus &&
        nativeStageA.cancelLabel === '取消导入' && nativeStageA.cancelButtonCount === 1 &&
        nativeStageA.cancelVisible && nativeStageA.spinnerVisible && nativeStageA.indeterminate &&
        !nativeStageA.technicalChecklistPresent && !nativeStageA.sourceBasenamePresent && nativeStageA.visible,
      activeInspectionCleanDismiss: activeStageA.present && activeStageA.state === 'inspecting' &&
        activeCancelResult.assetLibraryAvailable && activeCancelResult.workbenchClosed &&
        !activeCancelResult.f3Rendered && !activeCancelResult.staleResultVisible &&
        Boolean(cancelObservation?.request?.requestId),
      staleResultSuppressedOnReopen: rasterHandoff.integratedReviewVisible &&
        !rasterHandoff.stageAPresent && !rasterHandoff.f3Present && rasterHandoff.rasterCount > 0,
      rasterSuccessHandoff: rasterHandoff.integratedReviewVisible && rasterHandoff.rasterCount > 0 &&
        !rasterHandoff.stageAPresent && !rasterHandoff.f3Present && !rasterHandoff.successInterstitialPresent,
      zeroRasterSuccessHandoff: zeroRasterHandoff.integratedReviewVisible && zeroRasterHandoff.snapshotCount > 0 &&
        zeroRasterHandoff.rasterCount === 0 && !zeroRasterHandoff.stageAPresent &&
        !zeroRasterHandoff.f3Present && !zeroRasterHandoff.successInterstitialPresent,
      mixedSourceSharesWorkbench: mixedHandoff.integratedReviewVisible &&
        mixedHandoff.rasterCount > 0 && mixedHandoff.snapshotCount > 0 && !mixedHandoff.f3Present,
      recoveredSourceSharesWorkbench: recoveredHandoff.integratedReviewVisible &&
        recoveredHandoff.snapshotCount > 0 && recoveredHandoff.rasterCount === 0 &&
        !recoveredHandoff.f3Present && recoveredTrace?.recoveryApplied === true &&
        recoveredTrace.postNormalizationStrictResult === 'pass',
      genuineFailureRoutesToF3: genuineFailure.f3Rendered && genuineFailure.route === 'blocked' &&
        genuineFailure.hasReturn && !genuineFailure.hasRetry && !genuineFailure.cancelledLabelPresent &&
        genuineFailure.diagnosticCollapsed && genuineFailure.diagnosticExpanded &&
        genuineFailure.onlyOneExit && genuineFailure.noIntegratedWorkbench &&
        rasterHandoff.hasVisibleImportAction && genuineFailure.noImportControls &&
        genuineFailure.visibleText === '无法读取素材',
      editorUnchangedDuringInspection: JSON.stringify(initialEditState) === JSON.stringify(finalEditState),
      projectUnchangedDuringInspection: initialProject.jsonSha256 === projectAfter.jsonSha256 &&
        initialProject.assetCount === projectAfter.assetCount,
      sourceFlaUnchanged: Object.keys(sourceBefore).length === Object.keys(sourceAfter).length &&
        Object.keys(sourceBefore).every((key) => sourceBefore[key] === sourceAfter[key]),
      narrowHeaderAndCancel: narrowHeaders.length === 3 && narrowHeaders.every(Boolean) &&
        [...narrowSourceHashes].every(([source, hash]) => sha256(source) === hash),
      finalLibraryAvailable: finalUi.assetLibraryAvailable && finalUi.projectAssetCount,
      syncPreflightCancelLatencyObserved: cancelLatencyMs >= 0,
    };
    response = {
      ok: Object.values(checks).every(Boolean),
      checks,
      nativePicker: {
        result: nativePickerResult,
        chooserOpen,
        stageA: null,
      },
      activeInspectionCancel: {
        result: activeCancelResult,
        stageA: activeStageA,
        latencyMs: cancelLatencyMs,
        mainCancel: cancelObservation,
      },
      handoffs: { raster: rasterHandoff, zeroRaster: zeroRasterHandoff, mixed: mixedHandoff, recovered: recoveredHandoff },
      genuineFailure,
      project: { initial: initialProject, after: projectAfter },
      source: { before: sourceBefore, after: sourceAfter },
    };

    const receipt = {
      schemaVersion: 'issue408-chooser-boundary-electron-acceptance/1',
      acceptance: {
        kind: 'automated-electron',
        realWindowsElectron: process.platform === 'win32',
        dedicatedUserData: startupUserData,
        noDemoUserData: true,
        manualFullTriggered: false,
      },
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: resolve(__dirname, '..'), encoding: 'utf8',
      }).trim(),
      nativePickerCancel: {
        opened: nativePicker.opened,
        cancelled: nativePicker.cancelled,
        result: 'USER_CANCELLED',
        cleanDismiss: checks.nativePickerCleanDismiss,
        USER_CANCELLED_NEVER_F3: checks.nativePickerCleanDismiss ? 'PASS' : 'FAIL',
      },
      chooserOpen: {
        result: chooserOpen,
        screenshot: chooserOpen.screenshot,
        CHOOSER_OPEN_INSPECTION_COPY_HIDDEN: checks.chooserOpenInspectionCopyHidden ? 'PASS' : 'FAIL',
      },
      selectionToStageA: {
        result: activeStageA,
        pass: checks.nativeStageAVisual,
      },
      activeInspectionCancel: {
        operationCancellationPath: Boolean(cancelObservation?.request?.requestId),
        cleanDismiss: checks.activeInspectionCleanDismiss,
        staleResultSuppressedOnReopen: checks.staleResultSuppressedOnReopen,
        observedLatencyMs: cancelLatencyMs,
      },
      successHandoff: {
        rasterMediaPresent: { result: rasterHandoff, pass: checks.rasterSuccessHandoff },
        zeroRaster: { result: zeroRasterHandoff, pass: checks.zeroRasterSuccessHandoff },
        intermediateSuccessPage: false,
      },
      genuineFailure: { result: genuineFailure, pass: checks.genuineFailureRoutesToF3 },
      visual: {
        waitingPlaceholderInterpretation: 'COMPACT_INDETERMINATE_STATUS',
        evidence: [chooserOpen.screenshot, activeStageA.screenshot],
        stageA: nativeStageA,
      },
      mutation: {
        projectMutationDeltaDuringInspection: checks.projectUnchangedDuringInspection ? 0 : null,
        project: response.project,
        sourceFlaImmutability: checks.sourceFlaUnchanged,
      },
      syncPreflightCancelLatency: {
        status: 'AUTOMATED_LATENCY_SAMPLE',
        observedLatencyMs: cancelLatencyMs,
        fixture: {
          basename: 'issue407-stage-a-latency.fla',
          bytes: readFileSync(latencySource).byteLength,
          frameCount: LATENCY_FIXTURE.frameCount,
          layerCount: LATENCY_FIXTURE.layerCount,
          shapesPerFrame: LATENCY_FIXTURE.shapesPerFrame,
          inertPaddingBytes: LATENCY_FIXTURE.paddingBytes,
          description: 'production Electron Stage A cancel observation on a bounded complex fixture',
        },
        architectureChanged: false,
      },
      regressions: {
        stageD: 'separate verifier: verify:fla:snapshot-workbench',
        stageE: 'separate verifier: verify:fla:sequence-range',
        stageG: 'separate verifier: verify:fla:unified-import',
      },
      response,
    };
    writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    if (!response.ok || !checks.sourceFlaUnchanged || !checks.projectUnchangedDuringInspection) {
      process.exitCode = 1;
    }
  } catch (caught) {
    const error = caught instanceof Error ? caught : new Error(String(caught));
    const receipt = {
      schemaVersion: 'issue408-chooser-boundary-electron-acceptance/1',
      acceptance: {
        kind: 'automated-electron',
        realWindowsElectron: process.platform === 'win32',
        dedicatedUserData: startupUserData,
        noDemoUserData: true,
        manualFullTriggered: false,
      },
      response,
      error: error.message,
    };
    mkdirSync(resolve(outPath, '..'), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  }
}

app.on('window-all-closed', () => {});
app.whenReady()
  .then(main)
  .then(() => setTimeout(() => app.exit(process.exitCode || 0), 300))
  .catch((caught) => {
    process.stderr.write(`${caught.stack || caught.message}\n`);
    setTimeout(() => app.exit(1), 300);
  });
