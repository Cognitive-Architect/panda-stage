#!/usr/bin/env node
/**
 * Issue #405 — unified FLA import and transaction acceptance.
 *
 * This verifier uses the same production Electron + Renderer + Main IPC path
 * as the existing FLA acceptance scripts. It creates bounded synthetic FLA
 * fixtures only under the caller's acceptance directory; no fixture bytes are
 * written to the repository. A small test-only delay wraps the existing Main
 * commit methods so the real G1 frozen state can be observed deterministically.
 * The wrapped methods still execute the unmodified production transaction and
 * their bounded response summaries are recorded for response-vs-receipt checks.
 */

'use strict';

const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { deflateSync } = require('node:zlib');
const {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} = require('node:fs');
const { join, resolve } = require('node:path');
const JSZip = require('jszip');
const { openFlaImport } = require('./lib/verification-menus.cjs');
const { openEmptyFlaProject } = require('./lib/verification-fla-fixture.cjs');
const { FLA_FRAME_SEQUENCE_LIMITS } = require('../dist-electron/shared/fla-frame-sequence-api.js');
const MAX_SEQUENCE_FRAMES = 24;

const DEFAULT_ACCEPTANCE_ROOT = 'D:\\PandaStage-Acceptance\\issue405-stage-g';
const COMMIT_DELAY_MS = 750;
const SIMPLE_RECT_CUBICS = '!0 0|100 0|100 100|0 100|0 0';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--acceptance-root') args.acceptanceRoot = argv[++index];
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
    <DOMBitmapItem name="stage-g-red.png" href="stage-g-red.png" frameRight="80" frameBottom="80"/>
    <DOMBitmapItem name="stage-g-green.png" href="stage-g-green.png" frameRight="80" frameBottom="80"/>
    <DOMBitmapItem name="stage-g-blue.png" href="stage-g-blue.png" frameRight="80" frameBottom="80"/>
  </media>
  <timelines>
    <DOMTimeline name="stage-g-raster-scene">
      <layers><DOMLayer name="scene-layer"><frames><DOMFrame index="0"><elements/></DOMFrame></frames></DOMLayer></layers>
    </DOMTimeline>
  </timelines>
</DOMDocument>`,
  );
  zip.file('LIBRARY/stage-g-red.png', createPng([220, 80, 80]));
  zip.file('LIBRARY/stage-g-green.png', createPng([80, 190, 110]));
  zip.file('LIBRARY/stage-g-blue.png', createPng([80, 120, 220]));
  writeFileSync(sourcePath, await zip.generateAsync({ type: 'nodebuffer' }));
}

function buildFrameBlocks(color, offset, frameCount) {
  return Array.from({ length: frameCount }, (_, frameIndex) => `
            <DOMFrame index="${frameIndex}">
              <elements><DOMGroup>
                <matrix><Matrix a="2" d="2" tx="${offset + frameIndex * 2}" ty="20"/></matrix>
                <members>
                  <DOMShape>
                    <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
                    <fills>
                      <FillStyle index="1"><SolidColor color="${frameCount >= MAX_SEQUENCE_FRAMES ? `#${((0x183c2a + frameIndex * 0x1f1f1f) & 0xffffff).toString(16).padStart(6, '0')}` : color}" alpha="1"/></FillStyle>
                    </fills>
                    <strokes/>
                    <edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges>
                  </DOMShape>
                </members>
              </DOMGroup></elements>
            </DOMFrame>`).join('');
}

async function writeRenderFixture(sourcePath) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="640" height="360" frameRate="30">
  <timelines><DOMTimeline name="stage-g-scene"><layers><DOMLayer><frames>
    <DOMFrame index="0"><elements/></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMDocument>`);
  zip.file('LIBRARY/stage-g-shapes.xml', `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="stage-g-shapes" symbolType="graphic">
  <timeline><DOMTimeline name="stage-g-shapes"><layers><DOMLayer name="shapes">
    <frames>${buildFrameBlocks('#4d82c4', 30, 30)}</frames>
  </DOMLayer></layers></DOMTimeline></timeline>
</DOMSymbolItem>`);
  writeFileSync(sourcePath, await zip.generateAsync({ type: 'nodebuffer' }));
}

// Expire a real accepted candidate just before its normal Main commit to
// exercise the existing stale guard, without fabricating a commit response.
const expireNext = { snapshot: false, sequence: false };
const commitObservations = {
  raster: [],
  snapshot: [],
  sequence: [],
};

function boundedCommitObservation(kind, value) {
  if (kind === 'raster') {
    return {
      ok: true,
      status: 'completed',
      baseRevision: value.baseRevision,
      savedRevision: value.savedRevision,
      projectChanged: value.projectChanged,
      summary: value.summary,
    };
  }
  if (value?.ok === true) {
    return {
      ok: true,
      status: value.status,
      baseRevision: value.baseRevision,
      savedRevision: value.savedRevision,
      projectChanged: value.projectChanged,
      result: kind === 'snapshot'
        ? {
          status: value.result.status,
          targetFileName: value.result.targetFileName,
          renamed: value.result.renamed,
          duplicateOfAssetId: value.result.duplicateOfAssetId,
        }
        : {
          summary: value.result.summary,
        },
    };
  }
  return {
    ok: false,
    error: value?.error
      ? { code: value.error.code, message: value.error.message }
      : { code: 'ASSET_COMMIT_FAILED', message: 'Commit threw before returning a response.' },
  };
}

function instrumentCommitService(relativePath, exportName, kind) {
  const Service = require(join(__dirname, '..', 'dist-electron', 'main', 'services', relativePath))[exportName];
  const original = Service.prototype.commit;
  Service.prototype.commit = async function instrumentedCommit(...args) {
    if (expireNext[kind]) {
      expireNext[kind] = false;
      if (kind === 'snapshot') this.previewStore.releasePreview(args[0].confirmedPreviewRequestId);
      if (kind === 'sequence') this.sequenceStore.releaseSequence(args[0].confirmedSequenceRequestId);
    }
    await delay(COMMIT_DELAY_MS);
    try {
      const value = await original.apply(this, args);
      commitObservations[kind].push(boundedCommitObservation(kind, value));
      return value;
    } catch (error) {
      commitObservations[kind].push({
        ok: false,
        error: {
          code: error?.code || 'ASSET_COMMIT_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    }
  };
}

instrumentCommitService('FlaAssetCommitService.js', 'FlaAssetCommitService', 'raster');
instrumentCommitService('FlaStaticSnapshotCommitService.js', 'FlaStaticSnapshotCommitService', 'snapshot');
instrumentCommitService('FlaFrameSequenceCommitService.js', 'FlaFrameSequenceCommitService', 'sequence');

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

async function waitForSelector(window, selector, timeoutMs = 120_000) {
  await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const selector = ${JSON.stringify(selector)};
    const timeoutMs = ${timeoutMs};
    if (document.querySelector(selector)) { resolve(true); return; }
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) return;
      observer.disconnect();
      clearTimeout(timeout);
      resolve(true);
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error('Timed out waiting for ' + selector));
    }, timeoutMs);
  })`);
}

async function waitForExpression(window, expression, timeoutMs = 30_000) {
  await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const deadline = Date.now() + ${timeoutMs};
    const check = () => {
      try {
        if (${expression}) { resolve(true); return; }
      } catch {
        // Keep polling while React or the hidden renderer settles.
      }
      if (Date.now() >= deadline) {
        reject(new Error('Timed out waiting for expression: ' + ${JSON.stringify(expression)}));
        return;
      }
      setTimeout(check, 100);
    };
    check();
  })`);
}

async function evaluate(window, expression) {
  return window.webContents.executeJavaScript(expression);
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

async function setInput(window, selector, value) {
  await evaluate(window, `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!(input instanceof HTMLInputElement)) throw new Error('Missing input ' + ${JSON.stringify(selector)});
    input.focus();
    input.select();
    return true;
  })()`);
  let inserted = false;
  try {
    await window.webContents.insertText(String(value));
    inserted = true;
  } catch {
    // Fallback below for older Electron builds.
  }
  if (!inserted) {
    await evaluate(window, `(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!(input instanceof HTMLInputElement)) throw new Error('Missing input ' + ${JSON.stringify(selector)});
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!setter) throw new Error('Input value setter is unavailable');
      setter.call(input, ${JSON.stringify(String(value))});
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(String(value))} }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.blur();
      return true;
    })()`);
  }
  await delay(100);
}

const unified = '[data-testid="fla-review-session"][data-workbench-route="unified"]';
const ui = (id) => `${unified} [data-testid="${id}"]`;
const candidate = (kind) => `${ui('fla-c03-candidate-grid')} [data-candidate-kind="${kind}"]`;

async function openFlaReview(window, kind) {
  await openFlaImport(window);
  await waitForSelector(window, `${ui('fla-c03-catalog-progress')}[data-phase="ready"]`);
  await waitForSelector(window, candidate(kind));
}

async function returnToLibrary(window) {
  await click(window, ui('fla-review-cancel'));
  await waitForExpression(window,
    `!document.querySelector(${JSON.stringify(unified)}) &&
      document.querySelector('[data-testid="asset-browser-view"]')?.checkVisibility({ visibilityProperty: true })`);
}

function readDisk(projectRoot) {
  const json = readFileSync(join(projectRoot, 'project.json'), 'utf8');
  const project = JSON.parse(json);
  const files = readdirSync(join(projectRoot, 'assets')).sort();
  return { json, files, project };
}

async function commitFromReview(window, action, kind, counts, { stale = false, frames } = {}) {
  const [selected, added, reused] = counts;
  const observations = commitObservations[kind];
  const index = observations.length;
  if (stale) expireNext[kind] = true;
  await waitForSelector(window, action + ':enabled');
  // Do not insert the click helper's delay before observing the busy state.
  await evaluate(window, `document.querySelector(${JSON.stringify(action + ':enabled')}).click()`);
  const overlay = ui('fla-c03-import-overlay');
  await waitForSelector(window, overlay);
  const busy = await evaluate(window, `(() => {
    const overlay = document.querySelector(${JSON.stringify(overlay)});
    const workbench = document.querySelector(${JSON.stringify(ui('fla-c03-workbench'))});
    const cancel = document.querySelector(${JSON.stringify(ui('fla-review-cancel'))});
    return {
      inert: workbench?.inert,
      locked: cancel?.disabled,
      status: overlay?.querySelectorAll('[data-testid="fla-stage-g-importing-status"]').length,
      fakeProgress: Boolean(overlay?.querySelector('progress, [role="progressbar"]')),
      stopButtons: overlay?.querySelectorAll('button').length,
    };
  })()`);
  assert.deepEqual(busy, { inert: true, locked: true, status: 1, fakeProgress: false, stopButtons: 0 },
    kind + ': the current transaction is locked; no fake progress or cancellation');
  const receiptSelector = ui('fla-unified-import-receipt');
  await waitForSelector(window, receiptSelector);
  const receipt = await evaluate(window, `(() => {
    const node = document.querySelector(${JSON.stringify(receiptSelector)});
    return {
      text: (node.querySelector('summary') ?? node).textContent.trim(),
      counts: node.querySelector('[data-testid="fla-unified-import-counts"]')?.textContent.trim(),
      items: [...node.querySelectorAll('[data-testid="fla-unified-import-items"] li')].map(item => [item.dataset.kind, item.dataset.status]),
      diagnosticsCollapsed: node.querySelector('[data-testid="fla-unified-import-diagnostics"]')?.open === false,
      guidance: node.querySelector('[data-testid="fla-unified-import-review-guidance"]')?.textContent.trim(),
    };
  })()`);
  assert.equal(observations.length, index + 1, kind + ': exactly one real Main commit');
  const response = observations[index];
  if (stale) {
    assert.equal(response?.ok, false);
    assert.equal(response.error.code, kind === 'snapshot' ? 'STALE_PREVIEW' : 'STALE_SEQUENCE');
    assert.deepEqual(receipt.items, [[kind, 'failed']]);
    assert(receipt.guidance?.includes('请先检查素材库'), 'failure does not offer a blind retry');
    assert(receipt.diagnosticsCollapsed, 'technical details do not dominate the failure surface');
    assert(!/STALE_PREVIEW|STALE_SEQUENCE/u.test(receipt.text));
  } else {
    assert.equal(response?.ok, true, JSON.stringify(response));
    if (kind === 'snapshot') {
      assert.equal(response.result.status, added ? 'imported' : 'duplicate');
    } else {
      const summary = kind === 'raster' ? response.summary : response.result.summary;
      assert.equal(summary.importedCount, added);
      assert.equal(summary.duplicateCount, reused);
      assert.equal(kind === 'raster' ? summary.selectedCount : summary.requestedFrameCount, frames ?? selected);
    }
    if (selected === 1 && frames === undefined) {
      assert.equal(receipt.text, added ? '已导入素材库' : '素材已在素材库');
    } else if (receipt.counts) {
      assert.match(receipt.counts, new RegExp(`共处理 ${selected} 项；新建素材 ${added} 项、复用素材 ${reused} 项`));
    } else {
      // A successful single sequence can show the transient one-item receipt;
      // frame totals remain asserted against Main and the exact disk result.
      assert.equal(selected, 1);
      assert.equal(receipt.text, added ? '已导入素材库' : '素材已在素材库');
    }
    if (receipt.items.length) {
      assert.equal(receipt.items.length, selected);
      assert(receipt.items.every(([itemKind, status]) => itemKind === kind &&
        (status === 'imported' || status === 'duplicate')));
    }
  }
  return { busy, receipt, response };
}

async function clickSourceFramePreview(window) {
  // Discovery now includes the intentionally blank one-frame main scene.
  // This workflow specifically verifies positioning inside the multi-frame Graphic.
  const card = candidate('snapshot') + '[data-source-frame-count]:not([data-source-frame-count="1"])[data-selectable="true"] .fla-c03-candidate-focus';
  await waitForSelector(window, card);
  await click(window, card);
  const details = ui('fla-c03-preview-auxiliary') + ' details.fla-c03-source-frames';
  await waitForSelector(window, details);
  const open = await evaluate(window, `document.querySelector(${JSON.stringify(details)}).open`);
  if (!open) await click(window, details + ' > summary');
  const sourceInput = details + ' input[aria-label="源帧号"]';
  await waitForSelector(window, sourceInput);
  await setInput(window, sourceInput, '1');
  const button = await evaluate(window, `(() => {
    const controls = document.querySelector(${JSON.stringify(details + ' .fla-c03-source-frame-pages')});
    const button = [...controls.querySelectorAll('button')].find(node => node.textContent.trim() === '预览此帧');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  assert(button, 'formal source frame preview is enabled');
  await waitForExpression(window, `(() => {
    const img = document.querySelector(${JSON.stringify(ui('fla-snapshot-preview-image'))});
    return img?.checkVisibility({ visibilityProperty: true }) && img.complete && img.naturalWidth > 0;
  })()`);
}

async function renderSequence(window, frameCount) {
  await click(window, candidate('sequence') + ' .fla-c03-candidate-focus');
  await waitForSelector(window, ui('fla-frame-sequence-range'));
  // The controls show 1-based human frame numbers; the range stores 0-based indices.
  await setInput(window, ui('fla-frame-sequence-end'), String(frameCount));
  await waitForSelector(window, `${ui('fla-frame-sequence-range')}[data-range-start="0"][data-range-end="${frameCount - 1}"]`);
  await waitForSelector(window, ui('fla-frame-sequence-render') + ':enabled');
  await click(window, ui('fla-frame-sequence-render'));
  await waitForSelector(window, ui(`fla-frame-sequence-filmstrip-item-${frameCount - 1}`), 180_000);
  await waitForSelector(window, ui('fla-frame-sequence-format-images') + ':enabled');
  await click(window, ui('fla-frame-sequence-format-images'));
}

async function runFlow(window, acceptanceRoot, sourcePath, kind) {
  const projectName = `Issue405 ${kind} ${Date.now()}`;
  const { projectRoot } = await openEmptyFlaProject(window, acceptanceRoot, projectName, waitForSelector);
  assert.equal(readDisk(projectRoot).project.assets.length, 0);
  process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = sourcePath;
  const commits = [];

  const run = async (counts, options = {}) => {
    const before = readDisk(projectRoot);
    await openFlaReview(window, kind);
    let action = ui('fla-single-import');
    if (kind === 'raster') {
      const cards = candidate('raster');
      assert.equal(await evaluate(window, `document.querySelectorAll(${JSON.stringify(cards)}).length`), 3);
      if (counts[0] === 1) {
        await click(window, cards + ' .fla-c03-candidate-focus');
      } else {
        const boxes = cards + ' input[type="checkbox"]';
        // Select all three known raster inputs, not catalog entries of other kinds.
        await evaluate(window, `document.querySelectorAll(${JSON.stringify(boxes)}).forEach(box => {
          if (!box.checked && !box.disabled) box.click();
        })`);
        await waitForExpression(window, `document.querySelectorAll(${JSON.stringify(boxes + ':checked')}).length === 3`);
        action = ui('fla-unified-import');
      }
    } else if (kind === 'snapshot') {
      await clickSourceFramePreview(window);
    } else {
      await renderSequence(window, options.frames);
      action = ui('fla-frame-sequence-import-single');
    }
    commits.push(await commitFromReview(window, action, kind, counts, options));
    const after = readDisk(projectRoot);
    assert.equal(after.project.assets.length, before.project.assets.length + counts[1]);
    assert.equal(after.files.length, before.files.length + counts[1]);
    const { response } = commits.at(-1);
    if (!options.stale) {
      assert.equal(response.savedRevision, response.baseRevision + Number(counts[1] > 0));
      if (kind === 'snapshot') {
        const file = after.project.assets.find(asset => asset.relativePath === 'assets/' + response.result.targetFileName);
        assert(file && !response.result.renamed, 'Main snapshot receipt names the persisted file without a rename');
        if (counts[1] === 0) assert.equal(response.result.duplicateOfAssetId, file.id);
      } else {
        const summary = kind === 'raster' ? response.summary : response.result.summary;
        assert.equal(summary.renamedCount, 0, 'the fixture does not require renamed assets');
      }
    }
    if (counts[1] === 0) {
      assert.equal(after.json, before.json, 'duplicate/stale import does not rewrite Project');
      assert.deepEqual(after.files, before.files, 'duplicate/stale import does not write files');
    }
    await returnToLibrary(window);
  };
  if (kind === 'raster') {
    await run([1, 1, 0]);
    await run([3, 2, 1]);
    await run([3, 0, 3]);
  } else if (kind === 'snapshot') {
    await run([1, 1, 0]);
    await run([1, 0, 1]);
    await run([1, 0, 0], { stale: true });
    await run([1, 0, 1]); // reopen and generate a valid candidate again
  } else {
    await run([1, 4, 0], { frames: 4 });
    await run([1, 20, 4], { frames: MAX_SEQUENCE_FRAMES });
    await run([1, 0, 0], { frames: MAX_SEQUENCE_FRAMES, stale: true });
  }
  const final = readDisk(projectRoot);
  assert.equal(final.project.assets.length, { raster: 3, snapshot: 1, sequence: 24 }[kind]);
  for (const asset of final.project.assets) {
    assert.equal(asset.kind, 'image');
    assert.equal(sha256(join(projectRoot, asset.relativePath)), asset.sha256, 'persisted asset references the real bytes');
  }
  return { projectRoot, commits, assetCount: final.project.assets.length };
}

async function main() {
  assert(FLA_FRAME_SEQUENCE_LIMITS.MAX_SEQUENCE_FRAMES >= MAX_SEQUENCE_FRAMES, 'the original 24-frame sample remains supported');
  const acceptanceRoot = startupAcceptanceRoot;
  const outPath = resolve(startupArgs.out || join(acceptanceRoot, 'issue405-stage-g-receipt.json'));
  const rasterSource = join(acceptanceRoot, 'issue405-stage-g-raster.fla');
  const renderSource = join(acceptanceRoot, 'issue405-stage-g-render.fla');
  mkdirSync(startupUserData, { recursive: true });
  mkdirSync(resolve(outPath, '..'), { recursive: true });
  const receipt = {
    schemaVersion: 'issue405-unified-fla-electron-acceptance/2',
    platform: process.platform,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: resolve(__dirname, '..'), encoding: 'utf8' }).trim(),
    passed: false,
  };
  try {
    await writeRasterFixture(rasterSource);
    await writeRenderFixture(renderSource);
    const sourceBefore = [sha256(rasterSource), sha256(renderSource)];
    process.env.VITE_DEV_SERVER_URL = '';
    require('../dist-electron/main/index.js');
    const window = await waitForMainWindow();
    receipt.raster = await runFlow(window, acceptanceRoot, rasterSource, 'raster');
    receipt.snapshot = await runFlow(window, acceptanceRoot, renderSource, 'snapshot');
    receipt.sequence = await runFlow(window, acceptanceRoot, renderSource, 'sequence');
    const sourceAfter = [sha256(rasterSource), sha256(renderSource)];
    assert.deepEqual(sourceAfter, sourceBefore, 'source FLA bytes are unchanged');
    receipt.source = { before: sourceBefore, after: sourceAfter };
    receipt.passed = true;
  } catch (error) {
    receipt.error = error.stack || String(error);
    process.stderr.write(receipt.error + '\n');
    process.exitCode = 1;
  } finally {
    writeFileSync(outPath, JSON.stringify(receipt, null, 2) + '\n');
    process.stdout.write(JSON.stringify(receipt) + '\n');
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
