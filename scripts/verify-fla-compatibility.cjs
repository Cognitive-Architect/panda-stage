/* Real-sample Electron probe for parser pin/runtime upgrades. The GUI review
 * workflow is covered separately by #396 and R06; this probe only uses the
 * same production Preload/Main contracts in an isolated acceptance Project. */
const { app, BrowserWindow, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const expectedMediaCount = 158;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const parserWindows = () => BrowserWindow.getAllWindows().filter(
  (window) => !window.isDestroyed() && window.getURL().includes('fla-parser.html'),
);

async function waitFor(read, message, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(20);
  }
  throw new Error(message);
}

function verifyAlpha(file) {
  const bitmap = nativeImage.createFromPath(file).toBitmap();
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] < 255) return true;
  }
  return false;
}

async function run() {
  const selected = process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE?.trim();
  assert(selected, 'Set PANDA_STAGE_FLA_ACCEPTANCE_SOURCE to the original 158-bitmap FLA sample.');
  const sample = fs.realpathSync(selected);
  assert(fs.statSync(sample).isFile() && path.extname(sample).toLowerCase() === '.fla', 'The acceptance source must be a .fla file.');

  const before = sha256(sample);
  const manifest = require('../docs/research/fla-corpus-manifest.json');
  const canonical = manifest.samples.find(({ sampleId }) => sampleId === 'fla-84682edcd49b8fcc');
  assert(canonical, 'the historical corpus manifest lost the canonical sample record');
  const canonicalSampleMatched = before === canonical.sha256.toLowerCase();
  const syntheticSmoke = process.argv.includes('--synthetic-smoke');
  assert(canonicalSampleMatched || syntheticSmoke, 'Source hash does not match the recorded original fixture. Use --synthetic-smoke only for a generated test fixture.');

  const outputRoot = path.resolve(process.env.PANDA_STAGE_FLA_ACCEPTANCE_ROOT ||
    path.join(__dirname, '../dist/verification/fla-compatibility'));
  fs.mkdirSync(outputRoot, { recursive: true });
  const runRoot = fs.mkdtempSync(path.join(outputRoot, 'run-'));
  const projectRoot = path.join(runRoot, 'Compatibility.pandastage');
  fs.mkdirSync(path.join(runRoot, 'profile'));
  app.setPath('userData', path.join(runRoot, 'profile'));
  process.env.VITE_DEV_SERVER_URL = '';
  process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = sample;

  let tracked = false;
  let call;
  try {
    require('../dist-electron/main/index.js');
    await app.whenReady();
    const main = await waitFor(async () => {
      const candidate = BrowserWindow.getAllWindows().find(
        (window) => !window.isDestroyed() && window.getTitle() === 'Panda Stage',
      );
      if (!candidate) return null;
      try {
        return await candidate.webContents.executeJavaScript('Boolean(window.pandaStage?.fla && window.pandaStage?.project)')
          ? candidate : null;
      } catch {
        return null;
      }
    }, 'Panda Stage did not expose the production bridge.');
    const evaluate = (code) => main.webContents.executeJavaScript(code);
    call = (method, arg) => evaluate(`window.pandaStage.${method}(${JSON.stringify(arg)})`);

    const created = await call('project.create', { projectRoot, metadata: { name: 'Compatibility' } });
    assert(created.ok, JSON.stringify(created.error));
    const project = created.value.project;
    assert.equal(project.assets.length, 0);
    const projectFile = path.join(projectRoot, 'project.json');
    const initialHash = sha256(projectFile);
    const track = await call('autosave.track', { projectRoot, project, revision: 0, dirty: false });
    assert(track.ok, JSON.stringify(track.error));
    tracked = true;

    // Observe an actual isolated worker before cancelling. No project or source
    // writes may cross this boundary; the real worker must be destroyed.
    const cancelledId = crypto.randomUUID();
    const cancelled = evaluate(`window.pandaStage.fla.chooseAndInspect(${JSON.stringify(cancelledId)}).then(
      response => ({ ok: response.ok, code: response.error?.code }),
      error => ({ ok: false, error: String(error) }),
    )`);
    await waitFor(() => parserWindows().length > 0, 'Cancellation did not observe a parser worker.', 10_000);
    assert.equal((await call('fla.cancel', cancelledId)).accepted, true);
    assert.deepEqual(await cancelled, { ok: false, code: 'USER_CANCELLED' });
    await waitFor(() => parserWindows().length === 0, 'Cancelled parser worker did not close.', 10_000);
    assert.equal(sha256(projectFile), initialHash);
    assert.deepEqual(fs.readdirSync(path.join(projectRoot, 'assets')), [], 'cancellation must not materialize Assets');

    const inspected = await evaluate(`(async () => {
      const result = await window.pandaStage.fla.chooseAndInspect(${JSON.stringify(crypto.randomUUID())});
      if (!result.ok) return result;
      return {
        ok: true, sessionId: result.sessionId, source: result.ir.source, summary: result.ir.summary,
        media: result.ir.media.map(({ id, sourceFormat }) => ({ id, sourceFormat })),
      };
    })()`);
    assert(inspected.ok, JSON.stringify(inspected.error));
    assert.equal(inspected.source.sha256, before, 'inspection must identify the exact source bytes');
    assert.equal(inspected.media.length, expectedMediaCount);
    assert.equal(inspected.summary.placedInstanceCount, 156);
    assert.equal(inspected.summary.libraryOnlyMediaCount, 2);
    const mediaById = new Map(inspected.media.map((media) => [media.id, media]));
    assert.equal(mediaById.size, expectedMediaCount);
    const png = inspected.media.find(({ sourceFormat }) => sourceFormat === 'png');
    const jpeg = inspected.media.find(({ sourceFormat }) => ['jpeg', 'jpg'].includes(sourceFormat));
    assert(png && jpeg, 'missing PNG or JPEG-origin representative');
    const previews = new Map();
    async function previewRaster(media) {
      if (previews.has(media.id)) return previews.get(media.id);
      const preview = await evaluate(`(async () => {
        const result = await window.pandaStage.fla.previewRaster(${JSON.stringify(inspected.sessionId)}, ${JSON.stringify(media.id)});
        if (!result.ok) return result;
        const { mimeType, bytes, alpha } = result.payload;
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
        return { ok: true, mimeType, signature: Array.from(bytes.subarray(0, 8)), byteLength: bytes.byteLength, alpha, sha256 };
      })()`);
      assert(preview.ok, JSON.stringify(preview.error));
      assert.equal(preview.mimeType, 'image/png');
      assert(preview.byteLength > pngSignature.length);
      assert.deepEqual(Buffer.from(preview.signature), pngSignature);
      previews.set(media.id, preview);
      return preview;
    }
    await previewRaster(png);
    await previewRaster(jpeg);
    let alphaId;
    for (const media of inspected.media) {
      if (['jpeg', 'jpg'].includes(media.sourceFormat)) continue;
      const preview = await previewRaster(media);
      if (preview.alpha.zeroAlphaPixels > 0 || preview.alpha.partialAlphaPixels > 0) {
        alphaId = media.id;
        break;
      }
    }
    assert(alphaId, 'the sample must expose a transparent raster before commit');
    await waitFor(() => parserWindows().length === 0, 'Parser worker did not close after inspection.', 10_000);
    assert.equal(sha256(projectFile), initialHash, 'inspection must not save or import');
    assert.deepEqual(fs.readdirSync(path.join(projectRoot, 'assets')), [], 'inspection must not materialize Assets');

    const commit = await call('fla.commitSelected', {
      format: 'fla-raster-commit', version: 1, projectRoot, project, baseRevision: 0,
      sessionId: inspected.sessionId, source: { basename: inspected.source.basename, sha256: before },
      selectedMediaIds: [...mediaById.keys()], selectedCount: expectedMediaCount, confirmed: true,
    });
    assert(commit.ok && commit.status === 'completed', JSON.stringify(commit.error ?? commit.status));
    assert.equal(commit.savedRevision, 1);
    assert.equal(commit.summary.selectedCount, expectedMediaCount);
    assert.equal(commit.summary.importedCount, expectedMediaCount);
    assert.equal(commit.results.length, expectedMediaCount);
    assert.deepEqual(new Set(commit.results.map(({ mediaId }) => mediaId)), new Set(mediaById.keys()));
    assert.equal(commit.project.assets.length, expectedMediaCount);
    assert(!fs.existsSync(path.join(projectRoot, 'recovery/.fla-asset-commit-journal.json')));

    const targetFiles = [];
    for (const { mediaId, asset, sourceFormat, width, height, sha256: committedHash, status } of commit.results) {
      const media = mediaById.get(mediaId);
      assert.equal(status, 'imported');
      assert.equal(sourceFormat, media.sourceFormat);
      assert.equal(asset.kind, 'image');
      assert.equal(asset.mimeType, 'image/png');
      assert.equal(asset.width, width);
      assert.equal(asset.height, height);
      const file = path.resolve(projectRoot, asset.relativePath);
      assert.equal(path.dirname(file), path.join(projectRoot, 'assets'));
      assert.equal(path.extname(file), '.png');
      const bytes = fs.readFileSync(file);
      assert.deepEqual(bytes.subarray(0, 8), pngSignature);
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), committedHash);
      assert.equal(asset.sha256, committedHash);
      targetFiles.push(path.basename(file));
      if (previews.has(mediaId)) assert.equal(committedHash, previews.get(mediaId).sha256, 'committed PNG differs from its preview');
      if (mediaId === alphaId) assert(verifyAlpha(file), 'the identified transparent PNG lost alpha');
    }
    assert.deepEqual(fs.readdirSync(path.join(projectRoot, 'assets')).sort(), targetFiles.sort(), 'only committed PNGs may be present');

    assert.equal((await call('fla.cancel', inspected.sessionId)).accepted, true, 'inspection session was not released');
    // Import itself saves the formal revision. End the tracked session and
    // open again via Main, not the in-memory import receipt.
    assert.equal((await call('autosave.stop', projectRoot)).ok, true);
    tracked = false;
    const reopened = await call('project.open', { projectRoot });
    assert(reopened.ok, JSON.stringify(reopened.error));
    assert.equal(reopened.value.project.id, project.id);
    assert.deepEqual(reopened.value.project.assets, commit.project.assets);
    assert.equal((await call('autosave.track', { projectRoot, project: reopened.value.project, revision: 0, dirty: false })).ok, true);
    tracked = true;
    for (const asset of reopened.value.project.assets) {
      const thumbnail = await call('assets.readThumbnail', { projectRoot, assetId: asset.id, sha256: asset.sha256 });
      assert(thumbnail.ok && thumbnail.status === 'ready', `thumbnail unavailable for ${asset.id}`);
    }
    assert.equal((await call('autosave.stop', projectRoot)).ok, true);
    tracked = false;
    assert.equal(sha256(sample), before, 'FLA source was modified');
    const receipt = {
      sampleScope: canonicalSampleMatched ? 'canonical-external-original' : 'synthetic-smoke',
      sourceSha256: before, parser: inspected.source.parser, counts: inspected.summary,
      savedRevision: commit.savedRevision, importedCount: commit.summary.importedCount,
      cancelledWithoutWrite: true, sourceUnchanged: true, reopenedThumbnails: expectedMediaCount,
      representatives: { png: png.id, alpha: alphaId, jpegOrigin: jpeg.id }, electron: process.versions.electron,
    };
    fs.writeFileSync(path.join(runRoot, 'compatibility.json'), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
    console.log(`FLA ${receipt.sampleScope} passed: ${expectedMediaCount} bitmaps, saved and reopened at one commit. Receipt: ${runRoot}`);
  } finally {
    if (tracked && call) await call('autosave.stop', projectRoot);
    assert.equal(sha256(sample), before, 'FLA source was modified');
  }
}

app.on('window-all-closed', () => {});
run().then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
