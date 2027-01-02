import { AssetFolderRelinkService } from '../../src/main/services/AssetFolderRelinkService';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { renderFlaFrameSequence } from '../../src/main/ipc/register-fla-frame-sequence-ipc-handlers';
import { FlaFrameSequenceService } from '../../src/main/services/fla-frame-sequence-service';
import { createFlaSymbolBrowser, explainSymbolFailure } from '../../src/main/ipc/fla-symbol-browser';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createVerifiedSavedProject, type ArsenalProjectVerifier } from '../../src/main/ipc/arsenal-related-use';
import { CharacterService } from '../../src/domain/services/CharacterService';
import type { Project } from '../../src/domain/models/project';
import { createDesktopLibraryInspectionQueue } from '../../src/main/ipc/desktop-library-inspection-queue';
import { ArsenalForegroundActivity } from '../../src/main/services/ArsenalForegroundActivity';
import * as windowsVolume from '../../src/main/services/windows-volume';
import * as motionRanges from '../../src/main/services/fla-source-motion-range';
import * as selectedVersions from '../../src/main/services/selected-source-version';
import * as durableWrites from '../../src/main/services/fla-commit-primitives';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { searchDesktopLibrary, searchDesktopLibraryMotion } from '../../src/main/ipc/desktop-automation-library';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema, type ArsenalHandoffPresentationPins } from '../../src/shared/fla-library-api';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFlaInspectionJobs } from '../../src/main/ipc/desktop-automation-fla';
import { FlaPartPreviewService } from '../../src/main/services/FlaPartPreviewService';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import { FlaStaticSnapshotRenderSession } from '../../src/main/services/fla-static-snapshot-render-session';
import { FlaFrameSequenceCommitService, type FlaFrameSequenceAnimationContext } from '../../src/main/services/FlaFrameSequenceCommitService';
import { FlaGraphicInstanceCommitService } from '../../src/main/services/FlaGraphicInstanceCommitService';
import { executeDesktopFlaGraphic } from '../../src/renderer/shell/desktopAutomationFlaGraphic';
import { queryDesktopProject } from '../../src/renderer/shell/desktopAutomationQuery';
import { LayerService } from '../../src/domain/services/LayerService';
import { FlaStaticSnapshotCommitService } from '../../src/main/services/FlaStaticSnapshotCommitService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { HashService } from '../../src/main/services/HashService';
import { ShotService } from '../../src/domain/services/ShotService';
import { executeDesktopFlaSnapshot, executeDesktopFlaSequence } from '../../src/renderer/shell/desktopAutomationFlaRaster';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, type DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import type { FlaParserWindowManager } from '../../src/main/windows/fla-parser-window-manager';
import type { FlaInspectionIR, FlaWorkerStartRequest } from '../../src/shared/fla-import-api';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

it('reports the failed frame and effect without leaking raw parser paths or changing the selected mode', () => {
  const error = { code: 'RENDER_FAILED', message: 'private/path: unsupported frame filter interpolation: GlowFilter',
    completedFrameCount: 1 };
  expect(explainSymbolFailure(error)).toContain('第 2 帧');
  expect(explainSymbolFailure(error)).toContain('发光');
  expect(explainSymbolFailure(error)).not.toContain('private');
  expect(explainSymbolFailure({ code: 'SOURCE_CHANGED' })).toContain('重新搜索');
});

async function twoActors() {
  const template = await JSZip.loadAsync(await readFile('tests/fixtures/fla-object-motion/R06-CHARACTER.fla'));
  const tile = await template.file('LIBRARY/MotionTile.xml')!.async('string');
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="480" height="320" frameRate="30">' +
    '<symbols><Include href="甲/背面.xml"/><Include href="乙/背面.xml"/><Include href="道具/空闲.xml"/></symbols>' +
    '<timelines><DOMTimeline name="外景"><layers><DOMLayer name="演员"><frames>' +
    '<DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="甲/背面" symbolType="graphic"/></elements></DOMFrame>' +
    '<DOMFrame index="29"><elements><DOMSymbolInstance libraryItemName="乙/背面" symbolType="graphic"/></elements></DOMFrame>' +
    '</frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  zip.file('LIBRARY/甲/背面.xml', tile.replaceAll('MotionTile', '甲/背面'));
  zip.file('LIBRARY/乙/背面.xml', tile.replaceAll('MotionTile', '乙/背面').replace('00000123', '00000124'));
  zip.file('LIBRARY/道具/空闲.xml', tile.replaceAll('MotionTile', '道具/空闲').replace('00000123', '00000125'));
  return zip.generateAsync({ type: 'nodebuffer' });
}

it('connects real covers to a single source, keeps unrelated pictures separate and verifies thumbnail versions', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-cover-')));
  const index = createDesktopLibraryDirectoryIndex();
  const visual = createLibraryVisualSearch(dir, index, async (_, side) => Buffer.alloc(side * side * 4, 255));
  const png = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const thumbnail = { generate: vi.fn(async (_: string, output: string) => { await writeFile(output, png); }) };
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual, thumbnail });
  // These four files are created by the fixture. Keep the actual cover,
  // search, source-version and thumbnail paths, not a cold Windows helper
  // compiler/process startup, within the normal 5s test deadline.
  const localFiles = new Set(['甲.fla', '乙.fla', '甲.PNG', '甲-副本.png'].map(name => path.join(dir, name)));
  const availability = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async (file, signal) => {
    signal?.throwIfAborted();
    return localFiles.has(file) ? 'local' : 'unknown';
  });
  try {
    await writeFile(path.join(dir, '甲.fla'), await twoActors());
    await writeFile(path.join(dir, '乙.fla'), await twoActors());
    await writeFile(path.join(dir, '甲.PNG'), png);
    await writeFile(path.join(dir, '甲-副本.png'), png);
    expect(FlaLibraryOperationSchema.safeParse({ kind: 'visual', root: dir }).success).toBe(false);
    const read = async (operation: unknown) => FlaLibraryResultSchema.parse(
      await browser.read(dir + path.sep + '.', FlaLibraryOperationSchema.parse(operation)));
    const gallery = await read({ kind: 'visual' });
    if (gallery.kind !== 'pictures') throw Error('Expected pictures.');
    expect(gallery.items).toHaveLength(2);
    const cover = gallery.items.find(row => row.relativePath === '甲.PNG')!;
    expect(cover.related).toEqual(['甲.fla']);
    expect(gallery.items.find(row => row !== cover)!.related).toEqual([]);
    expect(JSON.stringify(gallery)).not.toContain(JSON.stringify(dir).slice(1, -1));
    const { relativePath, sourceVersion } = cover;
    const result = await read({ kind: 'visual', reference: { relativePath, sourceVersion,
      region: { x: 0, y: 0, width: 0.5, height: 1 } } });
    expect(result).toMatchObject({ kind: 'pictures', method: 'color-layout', scanned: 2 });
    expect(await read({ kind: 'visual', text: '甲' })).toMatchObject({ method: 'filename',
      items: expect.arrayContaining([expect.objectContaining({ related: ['甲.fla'] })]) });
    const page = await read({ kind: 'search', search: '', file: cover.related[0] });
    if (page.kind !== 'page') throw Error('Expected a page.');
    expect(page.items.map(x => x.relativePath)).toEqual(['甲.fla', '甲.fla']);
    expect(thumbnail.generate).not.toHaveBeenCalled();
    const thumb = { kind: 'thumbnail', relativePath, sourceVersion };
    const request = { ...thumb, preferBitmap: true };
    const source = await read(request);
    expect(source).toMatchObject({ kind: 'cover', mimeType: 'image/png', bytes: new Uint8Array(png) });
    expect(thumbnail.generate).not.toHaveBeenCalled();
    expect(await read(thumb)).toEqual({ kind: 'thumbnail', pngBase64: Buffer.from(png).toString('base64') });
    await writeFile(path.join(dir, '甲.PNG'), 'changed');
    await expect(read(thumb)).rejects.toThrow();
    await expect(read(request)).rejects.toThrow();
    await expect(read({ ...request, relativePath: '../甲.PNG' })).rejects.toThrow();
    await expect(read({ ...thumb, relativePath: '../甲.PNG' })).rejects.toThrow();
    expect(thumbnail.generate).toHaveBeenCalledTimes(1);
    expect(availability.mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining([
      path.join(dir, '甲.PNG'), path.join(dir, '甲-副本.png'),
    ]));
    expect(availability.mock.calls.every(([file]) => localFiles.has(file))).toBe(true);
  } finally {
    availability.mockRestore();
    browser.close();
    await visual.close();
    index.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('finds matching still and moving previews in both directions without decoding them during search', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arsenal-companions-'));
  const index = createDesktopLibraryDirectoryIndex();
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index);
  try {
    const { searchDesktopLibrary } = await import('../../src/main/ipc/desktop-automation-library');
    const signal = new AbortController().signal;
    await writeFile(path.join(root, '灯影.fla'), await twoActors());
    await mkdir(path.join(root, '同名'));
    const names = ['灯影.GIF', '灯影.JPG', '灯影.jpeg', '灯影.mp4', '灯影.png', '灯影.webp'];
    for (const name of [...names, '灯影-1.mp4', '同名/灯影.gif', '灯影.wav']) await writeFile(path.join(root, name), 'metadata only');
    const result = await searchDesktopLibrary({ name: 'library.search', scope: 'fla-stage', roots: [root], search: '乙 背面' }, signal, index);
    if (!result.ok) throw Error(result.message);
    expect(result.data.candidates).toMatchObject([{ companions: names.map(relativePath => ({
      relativePath, relation: 'same-stem', scope: 'file', nextCommand: { name: 'library.preview',
        params: { candidates: [{ relativePath, expectedSource: expect.any(String) }] } },
    })) }]);
    const reverse = await searchDesktopLibrary({ name: 'library.search', roots: [root], extensions: ['gif', 'jpg'] }, signal, index);
    if (!reverse.ok) throw Error(reverse.message);
    const items = reverse.data.candidates as { relativePath: string; related?: unknown[] }[];
    expect(items.find(row => row.relativePath === '灯影.JPG')?.related).toMatchObject([{ nextCommand: {
      name: 'library.search', params: { file: '灯影.fla', scope: 'fla-stage' },
    } }]);
    expect(items.find(row => row.relativePath === '同名/灯影.gif')?.related).toBeUndefined();
    const media = FlaLibraryResultSchema.parse(await browser.read(root, { kind: 'media', filter: 'video', search: '灯影' }));
    if (media.kind !== 'media') throw Error('Expected media.');
    expect(media.items.find(row => row.relativePath === '灯影.GIF')).toMatchObject({ related: ['灯影.fla'] });
    expect(media.items.find(row => row.relativePath === '灯影-1.mp4')).not.toHaveProperty('related');
    expect(JSON.stringify(media)).not.toContain(root);
  } finally { browser.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

function inspector(frameRate = 30) {
  return new FlaImportService({
    inspect: async ({ source }: FlaWorkerStartRequest): Promise<FlaInspectionIR> => ({
      source: { format: 'fla', basename: source.basename, byteLength: source.byteLength, sha256: source.sha256,
        parser: { package: 'lifeart/fla-viewer', entrypoint: 'FLAParser.parse', commit: '048000ccab67469980b8dedd1fc2b65a02d2b164' } },
      document: { width: 480, height: 320, frameRate, backgroundColor: '#fff' },
      media: [], timelines: [], compatibility: [], summary: { placedInstanceCount: 2, libraryOnlyMediaCount: 0 },
    }), cancel: vi.fn(),
  } as unknown as FlaParserWindowManager);
}

it('records the inspected frame against a companion version on the shared shelf and detaches without deleting either file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-material-preview-'));
  const source = await twoActors();
  const pngBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const service = inspector();
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } },
    rasterizer: { rasterize: async () => ({ pngBytes, width: 3, height: 3, pixelCount: 9 }),
      cancel: () => false, close: () => undefined },
  });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots);
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const generate = vi.fn(async (_input: string, output: string) => { await writeFile(output, pngBytes); });
  const browser = createFlaSymbolBrowser(() => jobs, () => ({ generate }), undefined,
    { thumbnail: { generate }, shelf });
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null,
    flaInspection: jobs, libraryShelf: shelf });
  try {
    await writeFile(path.join(dir, '灯影.fla'), source);
    await writeFile(path.join(dir, '灯影.png'), pngBytes);
    const found = await browser.read(dir, { kind: 'search', search: '乙 背面' });
    if (found?.kind !== 'page') throw Error('Expected page.');
    const { relativePath, sourceVersion, libraryItemName, companions } = found.items[0]!;
    const item = await browser.read(dir, { kind: 'inspect', relativePath, sourceVersion, libraryItemName });
    if (item?.kind !== 'preview') throw Error('Expected preview.');
    const companion = companions![0]!;
    const compare = { kind: 'companion', jobId: item.jobId, previewId: item.previewId, ...companion } as const;
    const paired = await browser.read(dir, compare);
    expect(paired).toMatchObject({ kind: 'companion', pngBase64: Buffer.from(pngBytes).toString('base64') });
    if (paired?.kind !== 'companion') throw Error('Expected companion.');
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const sourceFile = { relativePath, sourceVersion };
    expect((await run('library.shelf', { root: dir, action: { type: 'material-note', source: sourceFile, companion,
      jobId: item.jobId, previewId: item.previewId, companionDigest: paired.companionDigest, text: '元件与整图不同' } })).data).toMatchObject({
      kind: 'material-links', materials: [{ comparisons: [{ target: { libraryItemName, frameIndex: 0, frameCount: item.target.frameCount },
        text: '元件与整图不同' }] }],
    });
    expect(await browser.read(dir, { kind: 'shelf', action: { type: 'material-links', anchor: companion } }))
      .toMatchObject({ kind: 'material-links', materials: [{ relativePath, detached: false }] });
    await browser.read(dir, { kind: 'shelf', action: { type: 'material-detach', source: sourceFile, companion } });
    await expect(browser.read(dir, compare)).rejects.toThrow(/解除关联/u);
    expect(await browser.read(dir, { kind: 'thumbnail', ...companion }))
      .toMatchObject({ kind: 'thumbnail', pngBase64: Buffer.from(pngBytes).toString('base64') });
    expect(await readFile(path.join(dir, relativePath))).toEqual(source);
    expect(await readFile(path.join(dir, companion.relativePath))).toEqual(Buffer.from(pngBytes));
    expect(await browser.read(dir, { kind: 'prepare', jobId: item.jobId, previewId: item.previewId, mode: 'snapshot' }))
      .toMatchObject({ kind: 'ready', prepared: { target: item.target } });
  } finally {
    browser.close(); await close(); snapshots.close(); shelf.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('isolates an oversized stage only for library selection and preserves the original source receipt', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-library-only-'));
  const file = path.join(dir, 'large.fla');
  try {
    const zip = await JSZip.loadAsync(await twoActors());
    const document = await zip.file('DOMDocument.xml')!.async('string');
    zip.file('DOMDocument.xml', document.replace('<elements>', '<elements>' + ' '.repeat(32 * 1024 * 1024)));
    const source = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } });
    await writeFile(file, source);
    const service = inspector();
    expect(await service.inspectSource(file, randomUUID())).toMatchObject({ ok: false, error: { code: 'XML_LIMIT_EXCEEDED' } });
    const partial = await service.inspectSource(file, randomUUID(), undefined, 'library');
    expect(partial).toMatchObject({ ok: true, trace: { ingestMode: 'library-only', postNormalizationStrictResult: 'pass' } });
    if (!partial.ok) throw Error('Missing library.');
    const session = service.getSession(partial.sessionId)!;
    expect(session.originalSourceSha256).toBe(createHash('sha256').update(source).digest('hex'));
    const isolated = await JSZip.loadAsync(session.sourceBytes!);
    expect(isolated.file('LIBRARY/甲/背面.xml')).toBeTruthy();
    const header = await isolated.file('DOMDocument.xml')!.async('string');
    expect(header).toContain('frameRate="30"');
    expect(header).toContain('乙/背面.xml');
    expect(header).not.toContain('<timelines>');
    expect(await readFile(file)).toEqual(source);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('previews the second of two identically named scenes, follows the first visible frame and keeps its own labels', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-library-scenes-'));
  try {
    const archive = await JSZip.loadAsync(await twoActors());
    const document = await archive.file('DOMDocument.xml')!.async('string');
    const second = document.match(/<DOMTimeline [\s\S]*?<\/DOMTimeline>/u)![0]!
      .replace('index="0"', 'index="2" name="进场" labelType="name"').replace('index="29"', 'index="5" name="离场" labelType="name"');
    archive.file('DOMDocument.xml', document.replace('</timelines>', second + '</timelines>'));
    const file = path.join(root, '分场.fla');
    await writeFile(file, await archive.generateAsync({ type: 'nodebuffer' }));
    const service = inspector();
    const pngBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
    const sourceLookup = { getSource: (id: string) => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } };
    const rasterizer = { rasterize: async () => ({ pngBytes, width: 3, height: 3, pixelCount: 9 }),
      cancel: () => false, close: () => undefined };
    const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup, rasterizer });
    const sequenceService = new FlaFrameSequenceService({ rasterizer });
    const jobs = createDesktopFlaInspectionJobs(service, snapshots, undefined, {
      store: sequenceService, render: request => renderFlaFrameSequence({ sequenceService, sourceLookup }, request),
    });
    const started = jobs.start(file, undefined, { sourceTimelineIndex: 1, code: '12345678', libraryItemName: '第 2 场' });
    if (!started.ok) throw Error(started.message);
    const jobId = String(started.data.jobId);
    const completed = async (selectedFrameIndex: number) => vi.waitFor(() => {
      const status = jobs.symbolStatus(jobId);
      expect(status).toMatchObject({ ok: true, data: { status: 'completed', snapshot: { target: {
        kind: 'scene', sourceTimelineIndex: 1, selectedFrameIndex, frameCount: 6,
      } } } });
      if (!status.ok) throw Error(status.message);
      expect(status.data.actions).not.toHaveProperty('graphic');
      return String(status.data.previewId);
    });
    const previewId = await completed(2);
    expect(await jobs.symbolFrames(jobId, previewId, '离场')).toMatchObject({ ok: true, data: {
      sourceTimelineIndex: 1, frameCount: 6, authored: [{ sourceFrameIndex: 5, label: { type: 'name', text: '离场' } }],
    } });
    expect(jobs.changeSymbolFrame(jobId, previewId, 5)).toMatchObject({ ok: true });
    expect(await completed(5)).not.toBe(previewId);
    const fresh = jobs.symbolStatus(jobId);
    if (!fresh.ok) throw Error(fresh.message);
    const { target } = fresh.data.snapshot as { target: { renderTargetId: string } };
    const rendering = jobs.startSequence(jobId, { renderTargetId: target.renderTargetId, startFrameIndex: 0, endFrameIndex: 5 });
    if (!rendering.ok) throw Error(rendering.message);
    const sequenceId = String(rendering.data.sequenceId);
    await vi.waitFor(() => expect(jobs.sequenceStatus(jobId, sequenceId)).toMatchObject({
      ok: true, data: { status: 'completed', completedFrameCount: 6 },
    }));
    expect(jobs.sequenceManifest(jobId, sequenceId)?.range.renderTargetId).toBe(target.renderTargetId);
    expect(await jobs.symbolFrames(jobId, previewId)).toMatchObject({ ok: false });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('finds the named hand moving after F23 and returning to its start without stitching in a different hand', async () => {
  // Library search resolves its root before calling the permission probe.
  // Windows TEMP may spell the same directory with different casing or a short name.
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-returning-hand-')));
  const archive = await JSZip.loadAsync(await twoActors());
  const document = await archive.file('DOMDocument.xml')!.async('string');
  const key = (frame: number, duration: number, name: string, x: number) =>
    `<DOMFrame index="${frame}" duration="${duration}"><elements>` +
    `<DOMSymbolInstance name="${name}" libraryItemName="甲/背面" symbolType="graphic" loop="single frame">` +
    `<matrix><Matrix a="1" b="0" c="0" d="1" tx="${x}" ty="40"/></matrix></DOMSymbolInstance></elements></DOMFrame>`;
  const hand = (layer: string, middle: string) => `<DOMLayer name="${layer}"><frames>` +
    key(0, 24, 'right', 0) + key(24, 1, 'right', 0) + key(25, 1, middle, 10) +
    key(26, 10, 'right', 0) + '</frames></DOMLayer>';
  archive.file('DOMDocument.xml', document.replace(/<layers>[\s\S]*?<\/layers>/u,
    '<layers>' + hand('右手', 'right') + hand('换人', 'other') +
    '<DOMLayer name="身体"><frames>' + key(0, 36, 'body', 0) + '</frames></DOMLayer></layers>'));
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null, libraryShelf: shelf });
  try {
    await writeFile(path.join(dir, 'return.fla'), await archive.generateAsync({ type: 'nodebuffer' }));
    await shelf.setAgentAccess(dir, { level: 5 });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const result = (await run('library.motion', { roots: [dir], minPathLength: 20, maxDisplacement: 0 })).data;
    expect(result.candidates).toMatchObject([{ range: { sourceLayerName: '右手' },
      motion: { delta: { x: 0, y: 0 }, pathLength: 20, maxExcursion: 10, turns: [25], frameRate: 30 } }]);
    const boundary = key(0, 24, 'left', 0) + key(24, 2, 'left', 10) + key(26, 1, 'left', 0) + key(27, 9, 'other', 50);
    archive.file('DOMDocument.xml', document.replace(/<layers>[\s\S]*?<\/layers>/u,
      '<layers><DOMLayer name="左手"><frames>' + boundary + '</frames></DOMLayer></layers>'));
    await writeFile(path.join(dir, 'return.fla'), await archive.generateAsync({ type: 'nodebuffer' }));
    expect((await run('library.motion', { roots: [dir], minPathLength: 20, maxDisplacement: 0 })).data.candidates)
      .toMatchObject([{ range: { startFrameIndex: 23, endFrameIndex: 26 }, motion: { turns: [25], pathLength: 20 } }]);
    const layers = Array.from({ length: 13 }, (_, i) =>
      `<DOMLayer name="背景${i}"><frames>${key(0, 36, 'still', 0)}</frames></DOMLayer>`).join('');
    archive.file('DOMDocument.xml', document.replace(/<layers>[\s\S]*?<\/layers>/u,
      '<layers>' + layers + hand('右手', 'right') + '</layers>'));
    await writeFile(path.join(dir, 'return.fla'), await archive.generateAsync({ type: 'nodebuffer' }));
    let page = (await run('library.motion', { roots: [dir], minPathLength: 20, minTurns: 1 })).data;
    expect(page.candidates).toEqual([]);
    const first = page.continuations[0];
    const originalDiscover = motionRanges.discoverFlaSourceMotionRanges;
    const discover = vi.spyOn(motionRanges, 'discoverFlaSourceMotionRanges');
    const time = vi.spyOn(Date, 'now');
    try {
      discover.mockImplementationOnce(async (source, execution, cursor) =>
        originalDiscover(source, { ...execution, yieldToEventLoop: async () => {
          await execution.yieldToEventLoop();
          time.mockReturnValue(Date.now() + 9000);
        } }, cursor));
      const expired = (await run('library.motion', { roots: [dir] })).data;
      expect(expired).toMatchObject({ coverage: { budgetLimited: true },
        continuations: [{ name: 'library.motion', params: { resume: { relativePath: 'return.fla', element: 0 } } }] });
    } finally { time.mockRestore(); discover.mockRestore(); }
    for (let i = 0; i < 4 && page.continuations.length; i++) {
      const next = page.continuations[0];
      page = (await run(next.name, next.params)).data;
    }
    expect(page.candidates).toMatchObject([{ range: { sourceLayerName: '右手' }, motion: { turns: [25] } }]);
    const secondFile = path.join(dir, 'z.fla');
    await writeFile(secondFile, await twoActors());
    let revoked = false;
    const index = createDesktopLibraryDirectoryIndex();
    try {
      const response = await searchDesktopLibraryMotion({ name: 'library.motion', roots: [dir], minPathLength: 20 },
        new AbortController().signal, index, file => {
          if (file === secondFile) revoked = true;
          return !revoked || file === secondFile;
        });
      expect(revoked).toBe(true);
      expect(response).toMatchObject({ ok: true, data: { continuations: [] } });
    } finally { index.close(); }
    await writeFile(path.join(dir, 'return.fla'), await twoActors());
    expect((await run(first.name, first.params)).data).toMatchObject({ candidates: [], coverage: { sourcesUnknown: 1 } });
    const extra = (frame: number, x: number) => key(frame, 1, 'still', 0).replace('</elements>',
      key(frame, 1, 'late', x).split('<elements>')[1]!.split('</elements>')[0]!.replace('甲/背面', '乙/背面') + '</elements>');
    const cases = [
      ['临界折返', key(0, 23, 'right', 0) + key(23, 1, 'right', 10) + key(24, 12, 'right', 0)],
      ['末帧', key(0, 35, 'right', 0) + key(35, 1, 'right', 10)],
      ['同层追加', key(0, 2, 'still', 0) + extra(2, 0) + extra(3, 10) + extra(4, 0)],
      ['落点近', key(0, 1, 'arm', 0) + key(1, 1, 'arm', 10) + key(2, 3, 'arm', 15)],
      ['落点远', key(0, 1, 'arm', 0) + key(1, 1, 'arm', 10) + key(2, 3, 'arm', 25)],
    ];
    archive.file('DOMDocument.xml', document.replace(/<layers>[\s\S]*?<\/layers>/u, '<layers>' +
      cases.map(([name, frames]) => `<DOMLayer name="${name}"><frames>${frames}</frames></DOMLayer>`).join('') + '</layers>'));
    await writeFile(path.join(dir, 'return.fla'), await archive.generateAsync({ type: 'nodebuffer' }));
    const moving = (await run('library.motion', { roots: [dir], minPathLength: 10 })).data;
    expect(moving.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ motion: expect.objectContaining({ turns: [23], pathLength: 20 }) }),
      expect.objectContaining({ range: expect.objectContaining({ sourceLayerName: '末帧', endFrameIndex: 35 }) }),
      expect.objectContaining({ range: expect.objectContaining({ sourceLayerName: '同层追加', occurrenceSymbol: '乙/背面' }) }),
    ]));
    const landings = moving.candidates.filter((row: { range: { sourceLayerName: string } }) => row.range.sourceLayerName.startsWith('落点'));
    expect(landings).toMatchObject([15, 25].map(x => ({ motion: { replay: {
      poses: [{ frameIndex: 0, x: 0 }, { frameIndex: 2, x }, { frameIndex: 4, x }],
      neighbourhoods: [{ frameIndex: 2, startFrameIndex: 1, endFrameIndex: 3 }],
    } } })));
    archive.file('DOMDocument.xml', document.replace(/<layers>[\s\S]*?<\/layers>/u, '<layers><DOMLayer name="长动作"><frames>' +
      key(0, 80, 'long', 0) + '</frames></DOMLayer><DOMLayer name="折返保持"><frames>' +
      key(0, 22, 'held', 0) + key(22, 2, 'held', 10) + key(24, 12, 'held', 0) +
      '</frames></DOMLayer><DOMLayer name="逐帧保持"><frames>' + key(0, 22, 'held', 0) +
      key(22, 1, 'held', 10) + key(23, 1, 'held', 10) + key(24, 12, 'held', 0) + '</frames></DOMLayer></layers>'));
    await writeFile(path.join(dir, 'return.fla'), await archive.generateAsync({ type: 'nodebuffer' }));
    const all = (await run('library.motion', { roots: [dir] })).data.candidates;
    const tested = new Set(all.filter((c: { range: { sourceLayerName: string } }) => c.range.sourceLayerName === '长动作')
      .flatMap((c: { motion: { samples: { frameIndex: number }[] } }) => c.motion.samples.map(s => s.frameIndex)));
    expect.soft([...tested]).toEqual(Array.from({ length: 80 }, (_, index) => index));
    expect(all.filter((c: { motion: { pathLength: number } }) => c.motion.pathLength === 20)).toHaveLength(2);
  } finally { await close(); shelf.close(); await rm(dir, { recursive: true, force: true }); }
});

it.each([30, Number.MIN_VALUE])('measures exact selected FLA occurrence translation across one authored span on the native socket (%s fps)', async frameRate => {
  const dir = await mkdtemp(path.join(tmpdir(), 'arsenal-source-motion-'));
  const source = path.join(dir, 'movement.fla');
  const archive = await JSZip.loadAsync(await twoActors());
  const document = (await archive.file('DOMDocument.xml')!.async('string')).replace('frameRate="30"', 'frameRate="' + frameRate + '"');
  const occurrence = (x: number, y: number) => '<DOMSymbolInstance libraryItemName="甲/背面" symbolType="graphic" loop="single frame">' +
    '<matrix><Matrix a="1" b="0" c="0" d="1" tx="' + x + '" ty="' + y + '"/></matrix></DOMSymbolInstance>';
  const layer = (name: string, from: number, to: number) => '<DOMLayer name="' + name + '"><frames>' +
    '<DOMFrame index="0" duration="8" tweenType="motion" motionTweenSnap="true" keyMode="22017"><elements>' + occurrence(from, 40) +
    '</elements></DOMFrame><DOMFrame index="8" duration="1" keyMode="15872"><elements>' + occurrence(to, 40) +
    '</elements></DOMFrame></frames></DOMLayer>';
  archive.file('DOMDocument.xml', document.replace(/<layers>[\s\S]*?<\/layers>/u,
    '<layers>' + layer('向右', 20, 100) + layer('向左', 100, 20) +
    '<DOMLayer name="再出场"><frames>' + [0, 3, 6].map(frame =>
      '<DOMFrame index="' + frame + '" duration="3"><elements>' +
      (frame === 3 ? '' : occurrence(10, 60).replace('甲/背面', '乙/背面').replace(' libraryItemName',
        (frame === 6 ? ' blendMode="multiply"' : '') + ' name="same" libraryItemName')) +
      '</elements></DOMFrame>').join('') + '</frames></DOMLayer></layers>'));
  const raw = await archive.generateAsync({ type: 'nodebuffer' });
  await writeFile(source, raw);
  const service = inspector(frameRate);
  const sourceLookup = { getSource: (id: string) => {
    const session = service.getSession(id);
    return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
  } };
  const pngBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const rendered: string[] = [];
  const rasterizer = { rasterize: async ({ svg }: { svg: string }) => {
    rendered.push(svg);
    return { pngBytes, width: 3, height: 3, pixelCount: 9 };
  }, cancel: () => false, close: () => undefined };
  const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup, rasterizer });
  const sequences = new FlaFrameSequenceService({ rasterizer });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots, undefined, {
    store: sequences, render: (request, address) => renderFlaFrameSequence({ sequenceService: sequences, sourceLookup }, request, address),
  });
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null,
    flaInspection: jobs, libraryShelf: shelf });
  try {
    await shelf.setAgentAccess(dir, { level: 5 });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    if (frameRate === 30) {
      const found = (await run('library.motion', { roots: [dir], direction: 'right', minDisplacement: 60 })).data;
      expect(found.candidates).toHaveLength(1);
      const match = found.candidates[0];
      expect(match).toMatchObject({ sourceDigest: createHash('sha256').update(raw).digest('hex'),
        range: { startFrameIndex: 0, endFrameIndex: 7, sourceLayerName: '向右' },
        motion: { direction: 'right', startPose: 'unknown', endPose: 'unknown', sound: 'unknown', loop: 'unknown' } });
      expect((await run('library.motion', { roots: [dir], direction: 'left' })).data.candidates)
        .toMatchObject([{ range: { sourceLayerName: '向左' }, motion: { direction: 'left' } }]);
      const selected = (await run(match.nextCommand.name, match.nextCommand.params)).data;
      const selectedStatus = await vi.waitFor(async () => {
        const {data} = await run('library.inspect.status', { jobId: selected.jobId });
        expect(data).toMatchObject({ status: 'completed', actions: { sequence: { params: { range: { startFrameIndex: 0, endFrameIndex: 7 } } } } });
        return data;
      });
      const preciseParams = { jobId: selected.jobId, previewId: selectedStatus.previewId };
      const precise = (await run('library.inspect.frames', preciseParams)).data;
      expect(precise).toMatchObject({ range: { startFrameIndex: 0, endFrameIndex: 7, occurrenceSymbol: '甲/背面', sourceLayerName: '向右' },
        motion: { direction: 'right' }, nextCommand: selectedStatus.actions.sequence });
      const cut = (await run('library.inspect.frames', { ...preciseParams, motionCuts: [
        { label: '准备', startFrameIndex: 0, endFrameIndex: 2 }, { label: '伸手', startFrameIndex: 3, endFrameIndex: 6 },
      ] })).data;
      expect(cut.segments).toMatchObject([
        { label: '准备', motion: { pathLength: 20 }, nextCommand: { params: { frameIndex: 0, motionSelection: { endFrameIndex: 2 } } } },
        { label: '伸手', motion: { pathLength: 30 }, nextCommand: { params: { frameIndex: 3, expectedSource: match.sourceVersion,
          motionSelection: { digest: match.sourceDigest, sourceLayerName: '向右', startFrameIndex: 3, endFrameIndex: 6 } } } },
      ]);
      expect(cut.context).toMatchObject({ before: null, after: 8 });
      expect(cut.nextCommand).toBeUndefined();
      expect(cut.combinedNextCommand?.params.motionSelection).toMatchObject({
        digest: match.sourceDigest, startFrameIndex: 0, endFrameIndex: 6, sourceLayerName: '向右',
      });
      const gap = (await run('library.inspect.frames', { ...preciseParams, motionCuts: [
        { startFrameIndex: 0, endFrameIndex: 2 }, { startFrameIndex: 4, endFrameIndex: 7 },
      ] })).data;
      expect(gap.combinedNextCommand).toBeUndefined();
      expect(precise.motion.replay).toMatchObject({ keyframes: [0], poses: [
        { frameIndex: 0, x: 20 }, { frameIndex: 7, x: 90 },
      ], emotion: 'unknown', contact: 'unknown' });
      await expect(run('library.inspect.frames', { ...preciseParams, motionCuts: [
        { startFrameIndex: 0, endFrameIndex: 8 },
      ] })).rejects.toThrow();
      await expect(run('library.inspect.frames', { ...preciseParams, motionRange: { ...precise.range, sourceLayerName: '向左' } })).rejects.toThrow();
      await expect(run('library.inspect.frames', { ...preciseParams, motionRange: { ...precise.range, endFrameIndex: 6 } })).rejects.toThrow();
      const sequenceAction = precise.nextCommand;
      await expect(run(sequenceAction.name, { ...sequenceAction.params, range: { ...sequenceAction.params.range, endFrameIndex: 6 } })).rejects.toThrow();
      const {data: {sequenceId: selectedSequenceId}} = await run(sequenceAction.name, sequenceAction.params);
      await vi.waitFor(async () => expect((await run('fla.inspect.sequence.status', { jobId: selected.jobId, sequenceId: selectedSequenceId })).data)
        .toMatchObject({ status: 'completed', completedFrameCount: 8 }));
      expect(jobs.sequenceManifest(selected.jobId, selectedSequenceId)?.range).toMatchObject({ startFrameIndex: 0, endFrameIndex: 7 });
      const sessionId = jobs.sequenceManifest(selected.jobId, selectedSequenceId)!.sessionId;
      expect(await jobs.motionForSequence(sessionId, selectedSequenceId, () => true)).toMatchObject({
        layerName: '向右', symbol: '甲/背面', sourceTimelineIndex: 0,
      });
      expect(await jobs.motionForSequence(sessionId, selectedSequenceId, () => false)).toBeNull();
      const browser = createFlaSymbolBrowser(() => jobs, undefined, undefined, { shelf });
      try {
        const read = async (operation: unknown) => FlaLibraryResultSchema.parse(
          await browser.read(dir, FlaLibraryOperationSchema.parse(operation)));
        const preview = await read({ kind: 'inspect', relativePath: 'movement.fla',
          sourceVersion: match.sourceVersion, sourceTimelineIndex: 0 });
        if (preview.kind !== 'preview') throw Error('Missing scene');
        const ref = { jobId: preview.jobId, previewId: preview.previewId };
        const choices = await read({ ...ref, kind: 'motion-ranges' });
        if (choices.kind !== 'motion-ranges') throw Error('Missing motion choices');
        expect(choices.items.map(row => row.subject.sourceLayerName)).toEqual(['向右', '向左', '再出场', '再出场']);
        const clip = { startFrameIndex: 1, endFrameIndex: 6, subject: choices.items[0]!.subject };
        const inspectMotion = jobs.symbolFrames.bind(jobs);
        let enter!: () => void, release!: () => void;
        const began = new Promise<void>(resolve => { enter = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        const pending = vi.spyOn(jobs, 'symbolFrames').mockImplementationOnce(async (...args) => {
          enter();
          await gate;
          return inspectMotion(...args);
        });
        const started = vi.spyOn(jobs, 'startSequence');
        try {
          const play = browser.read(dir, { kind: 'rehearse', ...ref, clip });
          await began;
          await browser.read(dir, { kind: 'rehearsal-stop', ...ref });
          release();
          expect(await play.catch(() => 'error')).toBeNull();
          expect(started).not.toHaveBeenCalled();
        } finally { release(); pending.mockRestore(); started.mockRestore(); }
        const adopt = async (subject: typeof clip.subject) => {
          const adopted = await read({ ...ref, kind: 'prepare', mode: 'sequence', clip: { ...clip, subject } });
          if (adopted.kind !== 'ready' || adopted.prepared.mode !== 'sequence') throw Error('Missing sequence');
          const { manifest } = adopted.prepared;
          expect(manifest.range).toMatchObject({ startFrameIndex: 1, endFrameIndex: 6 });
          expect(await jobs.motionForSequence(manifest.sessionId, manifest.sequence.requestId, () => false))
            .toMatchObject({ layerName: subject.sourceLayerName, sourceTimelineIndex: 0, symbol: '甲/背面' });
          return manifest.sequence.requestId;
        };
        const fullId = await adopt(clip.subject);
        const fullFrames = rendered.slice(-6);
        const isolated = await read({ ...ref, kind: 'prepare', mode: 'sequence', clip: { ...clip, subjectOnly: true } });
        if (isolated.kind !== 'ready' || isolated.prepared.mode !== 'sequence') throw Error('Missing isolated sequence');
        const singleFrames = rendered.slice(-6);
        const solo = isolated.prepared.manifest;
        expect(solo.sequence.requestId).not.toBe(fullId);
        expect(await jobs.motionForSequence(solo.sessionId, solo.sequence.requestId, () => false))
          .toMatchObject({ isolated: true, layerName: '向右', sourceAddress: clip.subject.sourceAddress });
        expect(new Set(singleFrames).size).toBe(6);
        for (let i = 0; i < singleFrames.length; i++) {
          const count = (svg: string) => svg.match(/<path\b/gu)?.length ?? 0;
          expect(count(singleFrames[i]!)).toBeGreaterThan(0);
          expect(count(fullFrames[i]!)).toBeGreaterThan(count(singleFrames[i]!));
        }
        expect(await adopt(clip.subject)).not.toBe(solo.sequence.requestId);
        expect(rendered.slice(-6)).toEqual(fullFrames);
        expect(fullId).not.toBe(await adopt(choices.items[1]!.subject));
        await expect(adopt({ ...clip.subject, sourceLayerName: '不存在' })).rejects.toThrow();
        await expect(adopt({ ...clip.subject, sourceAddress: 'scene:0/layer-0-instance-other/0' })).rejects.toThrow();
        await expect(read({ ...ref, kind: 'prepare', mode: 'sequence', clip: {
          startFrameIndex: 6, endFrameIndex: 8, subject: choices.items[2]!.subject,
        } })).rejects.toThrow();
        expect((await read({ ...ref, kind: 'prepare', mode: 'sequence', clip: {
          startFrameIndex: 6, endFrameIndex: 8, subject: choices.items[3]!.subject,
        } })).kind).toBe('ready');
        await expect(read({ ...ref, kind: 'prepare', mode: 'sequence', clip: {
          startFrameIndex: 6, endFrameIndex: 8, subject: choices.items[3]!.subject, subjectOnly: true,
        } })).rejects.toThrow(/第 7 帧.*无法单独.*完整画面/);
      } finally { browser.close(); }
      await expect(run(match.nextCommand.name, { ...match.nextCommand.params, motionSelection: { ...match.nextCommand.params.motionSelection,
        digest: '0'.repeat(64) } })).rejects.toThrow();
      await shelf.setAgentAccess(dir, { level: 1 });
      expect((await run('library.motion', { roots: [dir], direction: 'right' })).data.candidates).toEqual([]);
      await expect(run(match.nextCommand.name, match.nextCommand.params)).rejects.toThrow();
      await expect(run('library.inspect.status', { jobId: selected.jobId })).rejects.toThrow();
      await expect(run('library.inspect.frames', { jobId: selected.jobId, previewId: selectedStatus.previewId })).rejects.toThrow();
      await expect(run(sequenceAction.name, sequenceAction.params)).rejects.toThrow();
      await expect(run('fla.inspect.sequence.status', { jobId: selected.jobId, sequenceId: selectedSequenceId })).rejects.toThrow();
      expect(await run('fla.inspect.sequence.cancel', { jobId: selected.jobId, sequenceId: selectedSequenceId })).toMatchObject({ok: true});
      await shelf.setAgentAccess(dir, { level: 5 });
    }
    const candidate = (await run('library.search', { roots: [dir], file: 'movement.fla', scope: 'fla-scenes' })).data.candidates[0];
    const { data: { jobId } } = await run(candidate.nextCommand.name, candidate.nextCommand.params);
    const previewId = await vi.waitFor(async () => {
      const { data } = await run('library.inspect.status', { jobId });
      expect(data.status).toBe('completed');
      return data.previewId;
    });
    const motionRange = { occurrenceSymbol: '甲/背面', startFrameIndex: 0, endFrameIndex: 6 };
    const inspect = async (extra: object) => (await run('library.inspect.frames', { jobId, previewId, motionRange: { ...motionRange, ...extra } })).data;
    expect(await inspect({})).toMatchObject({ motion: { status: 'unknown', reason: 'OCCURRENCE_NOT_UNIQUE' } });
    const measured = await inspect({ sourceLayerName: '向右' });
    if (frameRate === Number.MIN_VALUE) {
      expect(measured).toMatchObject({ motion: { status: 'unknown', reason: 'MOTION_UNSUPPORTED' } });
      expect(measured).not.toHaveProperty('nextCommand');
      return;
    }
    expect(measured).toMatchObject({ sourceDigest: createHash('sha256').update(raw).digest('hex'), sourceTimelineIndex: 0,
      motion: { status: 'measured', basis: 'source-origin-translation', direction: 'right', occurrence: { layerName: '向右', authoredSpanStart: 0 },
        delta: { x: 60, y: 0 }, pathLength: 60, elapsedMs: 200, speed: { mean: 300 },
        facing: 'unknown', footContact: 'unknown', loop: 'unknown', sound: 'unknown' },
      nextCommand: { name: 'fla.inspect.sequence', params: { jobId, range: { startFrameIndex: 0, endFrameIndex: 6 } } } });
    expect(measured.motion.samples.map((sample: { frameIndex: number }) => sample.frameIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(await inspect({ sourceLayerName: '向左' })).toMatchObject({ motion: { status: 'measured', direction: 'left', delta: { x: -60, y: 0 } } });
    expect(await inspect({ sourceLayerName: '向右', endFrameIndex: 8 })).toMatchObject({ motion: { status: 'unknown', reason: 'AUTHORED_OCCURRENCE_CHANGED' } });
    await expect(inspect({ endFrameIndex: 24 })).rejects.toThrow();
    const { data: { sequenceId } } = await run(measured.nextCommand.name, measured.nextCommand.params);
    await vi.waitFor(async () => expect((await run('fla.inspect.sequence.status', { jobId, sequenceId })).data)
      .toMatchObject({ status: 'completed', completedFrameCount: 7 }));
    await shelf.setAgentAccess(dir, { level: 1 });
    await expect(inspect({ sourceLayerName: '向右' })).rejects.toThrow();
    await shelf.setAgentAccess(dir, { level: 5 });
    const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
    try {
      probe.mockImplementationOnce(async () => { await shelf.setAgentPreview(dir, false); return 'local'; });
      await expect(inspect({ sourceLayerName: '向右' })).rejects.toThrow();
      await shelf.setAgentPreview(dir, true);
      probe.mockResolvedValueOnce('cloud-only');
      expect(await inspect({ sourceLayerName: '向右' })).toMatchObject({ motion: { status: 'unknown', reason: 'SOURCE_UNAVAILABLE' } });
    } finally { probe.mockRestore(); }
    await writeFile(source, raw.subarray(0, raw.length - 1));
    expect(await inspect({ sourceLayerName: '向右' })).toMatchObject({ motion: { status: 'unknown', reason: 'SOURCE_UNAVAILABLE_OR_CHANGED' } });
  } finally {
    await close(); shelf.close(); jobs.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

async function consumerQueueFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'arsenal-consumer-queue-'));
  const materials = path.join(dir, 'materials');
  await mkdir(materials);
  await writeFile(path.join(materials, 'actor.fla'), await twoActors());
  const pngBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  async function open() {
    const service = inspector();
    const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } }, rasterizer: { rasterize: async () => ({ pngBytes, width: 3, height: 3, pixelCount: 9 }),
      cancel: () => false, close: () => undefined } });
    const jobs = createDesktopFlaInspectionJobs(service, snapshots);
    const shelf = createArsenalShelf(dir, async value => Buffer.from(value, 'base64'));
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
      cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null,
      flaInspection: jobs, libraryShelf: shelf });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const queue = async (action: object) => (await run('library.inspect.queue', { action })).data;
    const status = async (batchId: string) => (await queue({ type: 'status', batchId })).batches[0];
    const search = (await run('library.search', { roots: [materials], file: 'actor.fla', scope: 'fla-stage', search: '乙 背面' })).data.candidates[0].nextCommand.params;
    const candidates = ['甲/背面', '乙/背面', '道具/空闲'].map(libraryItemName => ({ ...search, libraryItemName, frameIndex: 0 }));
    return { service, jobs, shelf, queue, status, candidates, close() { stop(); jobs.close(); shelf.close(); } };
  }
  return { open, dir, materials, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

it('keeps exact scene-board ranges and gaps on the same authorized cast rows across reopen', async () => {
  const fixture = await consumerQueueFixture();
  let session = await fixture.open();
  try {
    const batchId = randomUUID(), cues = [
      { role: '掌柜', beat: '接碗', tier: 'chain', direction: 'performance', sounds: ['碰桌'], gaps: ['缺收手'],
        range: { startFrameIndex: 0, endFrameIndex: 0 } },
      { role: '掌柜', beat: '侧身', tier: 'alternate', direction: 'explore' },
    ];
    const request = { type: 'submit', batchId, retain: true, candidates: session.candidates.slice(0, 2), cues };
    expect(await session.queue(request)).toMatchObject({ batch: { batchId } });
    await vi.waitFor(async () => expect(await session.status(batchId)).toMatchObject({ completed: 2 }), { timeout: 10_000 });
    session.close(); session = await fixture.open();
    await expect(session.queue({ ...request, cues: [...cues].reverse() })).rejects.toThrow(/identity changed/u);
    const browser = createFlaSymbolBrowser(() => session.jobs, undefined, undefined, { shelf: session.shelf });
    try {
      const read = async () => FlaLibraryResultSchema.parse(await browser.read(fixture.materials, { kind: 'inspection-handoff', batchId }));
      expect(await read()).toMatchObject({ rows: [
        { status: 'retained', card: { candidate: { libraryItemName: '甲/背面' } }, cue: cues[0] },
        { status: 'retained', card: { candidate: { libraryItemName: '乙/背面' } }, cue: cues[1] },
      ] });
      await session.shelf.setAgentPreview(fixture.materials, false);
      const denied = await read();
      expect(denied).toMatchObject({ rows: [{ status: 'unavailable' }, { status: 'unavailable' }] });
      expect(JSON.stringify(denied)).not.toMatch(/掌柜|收手|侧身|碰桌|背面/u);
    } finally { browser.close(); }
  } finally { session.close(); await fixture.cleanup(); }
}, 20_000);

it('blocks queue native dispatch after a late L2 downgrade and denies lexical aliases before probing or hashing', async () => {
  const fixture = await consumerQueueFixture();
  const session = await fixture.open();
  const inspect = vi.spyOn(session.service, 'inspectSource');
  const availability = windowsVolume.queryWindowsFileAvailability;
  const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
  try {
    const candidate = session.candidates[0];
    const first = randomUUID();
    let reads = 0;
    probe.mockImplementation(async (...args) => {
      if (++reads === 2) await session.shelf.setAgentAccess(fixture.materials, { level: 1 });
      return availability(...args);
    });
    await session.queue({ type: 'submit', batchId: first, retain: true, candidates: [candidate] });
    await vi.waitFor(async () => expect(await session.status(first)).toMatchObject({
      status: 'failed', items: [{ status: 'failed', reason: 'AGENT_PREVIEW_DISABLED' }],
    }), { timeout: 10_000 });
    expect(reads).toBe(2);
    expect(inspect).not.toHaveBeenCalled();
    expect(await session.shelf.run(fixture.materials, { type: 'list' }, 'director')).toMatchObject({ items: [] });
    await session.shelf.setAgentAccess(fixture.materials, { level: 5 });
    probe.mockImplementation(availability);
    const restricted = path.join(await realpath(fixture.dir), 'restricted');
    await mkdir(restricted);
    const alias = path.join(restricted, 'alias');
    await symlink(fixture.materials, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await session.shelf.setAgentAccess(restricted, { level: 1 });
    expect(session.shelf.canOperateLexical(path.join(alias, candidate.relativePath), 2)).toBe(false);
    expect(session.shelf.canOperateLexical(path.join(await realpath(fixture.materials), candidate.relativePath), 2)).toBe(true);
    const second = randomUUID();
    probe.mockClear();
    await session.queue({ type: 'submit', batchId: second, retain: true, candidates: [{ ...candidate, root: alias }] });
    await vi.waitFor(async () => expect(await session.status(second)).toMatchObject({
      status: 'failed', items: [{ status: 'failed', reason: 'AGENT_PREVIEW_DISABLED' }],
    }), { timeout: 10_000 });
    expect(probe).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    const third = randomUUID();
    await session.queue({ type: 'submit', batchId: third, retain: true, candidates: [candidate] });
    await vi.waitFor(async () => expect(await session.status(third)).toMatchObject({
      status: 'completed', items: [{ shelfId: expect.any(String), previewSha256: expect.any(String) }],
    }), { timeout: 10_000 });
    const retained = (await session.status(third)).items[0];
    await session.shelf.setAgentAccess(fixture.materials, { level: 1 });
    const redacted = (await session.status(third)).items[0];
    expect(redacted).toMatchObject({ libraryItemName: candidate.libraryItemName, status: 'completed' });
    expect(redacted).not.toHaveProperty('shelfId');
    expect(redacted).not.toHaveProperty('previewSha256');
    expect(JSON.stringify(redacted)).not.toContain(retained.shelfId);
    await session.shelf.setAgentAccess(fixture.materials, { level: 5 });
    expect((await session.status(third)).items[0]).toMatchObject({ shelfId: retained.shelfId, previewSha256: retained.previewSha256 });
  } finally { probe.mockRestore(); session.close(); await fixture.cleanup(); }
}, 20_000);

it.each(['move', 'cancel', 'resume', 'submit'] as const)('redacts the original %s receipt when preview access is revoked during durable save', async type => {
  const fixture = await consumerQueueFixture();
  const session = await fixture.open();
  const batchId = randomUUID();
  const submit = { type: 'submit', batchId, retain: true, candidates: session.candidates.slice(0, 2),
    budgets: [{ root: fixture.materials, limit: 1 }] };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let saving = false;
  const write = durableWrites.writeDurableJsonFile;
  const save = vi.spyOn(durableWrites, 'writeDurableJsonFile');
  let mutation: ReturnType<typeof session.queue> | undefined;
  try {
    await session.queue(submit);
    const before = await vi.waitFor(async () => {
      const batch = await session.status(batchId);
      expect(batch).toMatchObject({ status: 'budget-paused', completed: 1, items: [
        { status: 'completed', shelfId: expect.any(String), previewSha256: expect.any(String) }, { status: 'pending' },
      ] });
      return batch;
    }, { timeout: 10_000 });
    session.jobs.setQueueForegroundBlocked(true);
    const retained = before.items[0];
    save.mockImplementation(async (value, options) => write(value, {
      ...options, afterSync: async snapshot => {
        await options.afterSync?.(snapshot);
        if (path.basename(options.targetPath) === 'arsenal-inspection-queue-v1.json') {
          saving = true;
          await held;
        }
      },
    }));
    mutation = session.queue(type === 'submit' ? submit : type === 'move'
      ? { type, batchId, beforeId: null } : { type, batchId });
    await vi.waitFor(() => expect(saving).toBe(true));
    await session.shelf.setAgentPreview(fixture.materials, false);
    release();
    const { batch } = await mutation;
    expect(batch).toMatchObject({ completed: 1, items: [{ status: 'completed', reason: 'AGENT_PREVIEW_DISABLED' }, { status: 'pending' }] });
    expect(batch.budgets[0]).not.toHaveProperty('root');
    for (const field of ['relativePath', 'libraryItemName', 'sourceTimelineIndex', 'frameIndex', 'shelfId', 'previewSha256']) {
      expect(batch.items[0]).not.toHaveProperty(field);
    }
    expect(JSON.stringify(batch)).not.toContain(retained.shelfId);
    expect(JSON.stringify(batch)).not.toContain(retained.previewSha256);
    expect((await session.status(batchId)).items[0]).toEqual(batch.items[0]);
    await session.shelf.setAgentPreview(fixture.materials, true);
    expect((await session.status(batchId)).items[0]).toMatchObject({ shelfId: retained.shelfId, previewSha256: retained.previewSha256 });
  } finally {
    release(); await mutation?.catch(() => undefined); save.mockRestore(); session.close(); await fixture.cleanup();
  }
}, 20_000);

it('retires only orphaned explicit consumers, prioritizes the current shot under budget and never resurrects on restart', async () => {
  const fixture = await consumerQueueFixture();
  const [s1, s2, s3, batchId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  let session = await fixture.open();
  try {
    const inspect = vi.spyOn(session.service, 'inspectSource');
    session.jobs.setQueueForegroundBlocked(true);
    const submit = { type: 'submit', batchId, retain: true, candidates: session.candidates,
      consumerIdsByCandidate: [[s2, s3], [s1], [s3]], currentConsumerId: s1, budgets: [{ root: fixture.materials, limit: 1 }] };
    expect((await session.queue(submit)).batch).toMatchObject({ status: 'foreground-paused', consumerRevision: 0,
      items: [{ consumerCount: 2, current: false }, { consumerCount: 1, current: true }, { consumerCount: 1 }] });
    expect(inspect).not.toHaveBeenCalled();
    session.jobs.setQueueForegroundBlocked(false);
    await vi.waitFor(async () => expect(await session.status(batchId)).toMatchObject({ status: 'budget-paused', completed: 1,
      budgets: [{ admitted: 1 }], items: [{ status: 'pending' }, { status: 'completed' }, { status: 'pending' }] }), { timeout: 10_000 });
    const update = { type: 'update-consumers', batchId, expectedConsumerRevision: 0, removeConsumerIds: [s3] };
    expect((await session.queue(update)).batch).toMatchObject({ consumerRevision: 1, retired: 1, completed: 1, pending: 1,
      budgets: [{ admitted: 1 }], items: [{ status: 'pending', consumerCount: 1 }, { status: 'completed' }, { status: 'retired', needed: false }] });
    expect((await session.queue(update)).batch.consumerRevision).toBe(1);
    await expect(session.queue({ ...update, removeConsumerIds: [s2] })).rejects.toThrow('Consumer revision changed');
    await expect(session.queue({ type: 'update-consumers', batchId, expectedConsumerRevision: 1, currentConsumerId: s3 })).rejects.toThrow('no longer needed');
    expect((await session.queue({ type: 'update-consumers', batchId, expectedConsumerRevision: 1, currentConsumerId: s2 })).batch)
      .toMatchObject({ consumerRevision: 2, items: [{ current: true }, { current: false }, { current: false }] });
    await session.queue({ type: 'set-budget', batchId, root: fixture.materials, limit: 2 });
    await vi.waitFor(async () => expect(await session.status(batchId)).toMatchObject({ status: 'partial', completed: 2, retired: 1, pending: 0,
      budgets: [{ admitted: 2 }], items: [{ status: 'completed', consumerIds: [s2] }, { status: 'completed', consumerIds: [s1] }, { status: 'retired' }] }), { timeout: 10_000 });
    expect(inspect).toHaveBeenCalledTimes(2);
    session.close(); session = await fixture.open();
    const restoredInspect = vi.spyOn(session.service, 'inspectSource');
    expect((await session.queue(submit)).batch).toMatchObject({ consumerRevision: 2, retired: 1, completed: 2 });
    await session.queue({ type: 'resume', batchId });
    expect(await session.status(batchId)).toMatchObject({ status: 'partial', retired: 1, completed: 2, pending: 0 });
    expect(restoredInspect).not.toHaveBeenCalled();
  } finally { session.close(); await fixture.cleanup(); }
}, 20_000);

it.each([
  { mode: 'automatic', budget: 1, currentFirst: true },
  { mode: 'manually moved', budget: 1, currentFirst: false },
  { mode: 'budget exhausted', budget: 0, currentFirst: false },
])('dispatches the applicable batch first across queued shots ($mode)', async ({ mode, budget, currentFirst }) => {
  const fixture = await consumerQueueFixture();
  const session = await fixture.open();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const distant = randomUUID(), current = randomUUID();
    const A = randomUUID(), B = randomUUID();
    const original = session.service.inspectSource.bind(session.service);
    const inspect = vi.spyOn(session.service, 'inspectSource').mockImplementationOnce(async (...args) => {
      await held; return original(...args);
    });
    const submitA = { type: 'submit', batchId: A, retain: true, candidates: [session.candidates[0]],
      consumerIdsByCandidate: [[distant]], budgets: [{ root: fixture.materials, limit: 1 }] };
    const submitB = { type: 'submit', batchId: B, retain: true, candidates: [session.candidates[1]],
      consumerIdsByCandidate: [[current]], currentConsumerId: current, budgets: [{ root: fixture.materials, limit: budget }] };
    session.jobs.setQueueForegroundBlocked(true);
    if (mode === 'manually moved') {
      await session.queue(submitB);
      await session.queue(submitA);
      await session.queue({ type: 'move', batchId: A, beforeId: B });
    } else {
      await session.queue(submitA);
      await session.queue(submitB);
    }
    expect((await session.queue({ type: 'status' })).batches.map((batch: { batchId: string }) => batch.batchId)).toEqual([A, B]);
    expect(inspect).not.toHaveBeenCalled();
    const expected = currentFirst ? B : A;
    const other = currentFirst ? A : B;
    session.jobs.setQueueForegroundBlocked(false);
    await vi.waitFor(async () => {
      expect(inspect).toHaveBeenCalledOnce();
      expect(await session.status(expected)).toMatchObject({ items: [{ status: 'checking' }], budgets: [{ admitted: 1 }] });
      expect(await session.status(other)).toMatchObject({ items: [{ status: 'pending' }], budgets: [{ admitted: 0 }] });
    });
    session.jobs.setQueueForegroundBlocked(true);
    release();
    await vi.waitFor(async () => expect(await session.status(expected)).toMatchObject({ status: 'completed', completed: 1 }), { timeout: 10_000 });
    expect(await session.status(other)).toMatchObject({ pending: 1, budgets: [{ admitted: 0 }] });
    expect(inspect).toHaveBeenCalledOnce();
    await session.queue({ type: 'cancel', batchId: other });
    session.jobs.setQueueForegroundBlocked(false);
    expect(await session.status(other)).toMatchObject({ status: 'cancelled', pending: 1 });
    expect(inspect).toHaveBeenCalledOnce();
  } finally { release(); session.close(); await fixture.cleanup(); }
}, 20_000);

it('drains an orphaned active parser without retaining it and preserves an already-dispatched unknown retain', async () => {
  const fixture = await consumerQueueFixture();
  let session = await fixture.open();
  let release!: () => void, releaseKeep!: () => void, keepEntered = false, lostId: string | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  const heldKeep = new Promise<void>(resolve => { releaseKeep = resolve; });
  try {
    const [a, b, c, batchId, uncertainId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const inspectSource = session.service.inspectSource.bind(session.service);
    const inspect = vi.spyOn(session.service, 'inspectSource').mockImplementationOnce(async (...args) => { await held; return inspectSource(...args); });
    await session.queue({ type: 'submit', batchId, retain: true, candidates: session.candidates.slice(0, 2),
      consumerIdsByCandidate: [[a], [a,b]], currentConsumerId: a, budgets: [{ root: fixture.materials, limit: 2 }] });
    await vi.waitFor(async () => {
      expect(inspect).toHaveBeenCalledOnce();
      expect(await session.status(batchId)).toMatchObject({ items: [{ status: 'checking' }, { status: 'pending' }] });
    });
    expect((await session.queue({ type: 'update-consumers', batchId, expectedConsumerRevision: 0, removeConsumerIds: [a] })).batch)
      .toMatchObject({ items: [{ status: 'checking', needed: false }, { status: 'pending', consumerCount: 1 }] });
    release();
    await vi.waitFor(async () => expect(await session.status(batchId)).toMatchObject({ status: 'partial', completed: 1, retired: 1,
      budgets: [{ admitted: 2 }], items: [{ status: 'retired' }, { status: 'completed', consumerIds: [b] }] }), { timeout: 10_000 });
    expect(await session.shelf.run(fixture.materials, { type: 'list' }, 'director')).toMatchObject({ items: [{ candidate: { libraryItemName: '乙/背面' } }] });
    const browser = createFlaSymbolBrowser(() => session.jobs, undefined, undefined, { shelf: session.shelf });
    try { expect(await browser.read(fixture.materials, { kind: 'inspection-handoff', batchId })).toMatchObject({ rows: [
      { status: 'unavailable', reason: 'no-consumers' }, { status: 'retained', card: { candidate: { libraryItemName: '乙/背面' } } },
    ] }); } finally { browser.close(); }
    expect(inspect).toHaveBeenCalledTimes(2);
    const originalRun = session.shelf.run.bind(session.shelf);
    const keep = vi.spyOn(session.shelf, 'run').mockImplementation(async (...args) => {
      const result = await originalRun(...args);
      if (args[1].type === 'keep' && result.kind === 'shelf') {
        lostId = result.items[0]?.id; keepEntered = true;
        await heldKeep;
        throw Error('lost retain acknowledgement');
      }
      return result;
    });
    await session.queue({ type: 'submit', batchId: uncertainId, retain: true, candidates: [session.candidates[2]],
      consumerIdsByCandidate: [[c]], budgets: [{ root: fixture.materials, limit: 1 }] });
    await vi.waitFor(() => expect(keepEntered).toBe(true), { timeout: 10_000 });
    expect((await session.queue({ type: 'update-consumers', batchId: uncertainId, expectedConsumerRevision: 0, removeConsumerIds: [c] })).batch)
      .toMatchObject({ items: [{ status: 'checking', phase: 'retaining', needed: false }] });
    await session.shelf.setAgentPreview(fixture.materials, false);
    releaseKeep();
    await vi.waitFor(async () => expect(await session.status(uncertainId)).toMatchObject({ status: 'cancelled', retired: 1, pending: 0,
      budgets: [{ admitted: 1 }], items: [{ status: 'retired', phase: 'retaining', needed: false }] }), { timeout: 10_000 });
    await session.shelf.setAgentPreview(fixture.materials, true);
    expect(await session.status(uncertainId)).toMatchObject({ items: [{ reason: 'RETAIN_RESULT_UNKNOWN', continuation: 'retired-unknown' }] });
    await session.queue({ type: 'resume', batchId: uncertainId });
    expect(await session.status(uncertainId)).toMatchObject({ status: 'cancelled', retired: 1, pending: 0 });
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(keep.mock.calls.filter(args => args[1].type === 'keep')).toHaveLength(1);
    expect(await originalRun(fixture.materials, { type: 'list' }, 'director')).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: lostId })]) });
    session.close(); session = await fixture.open();
    const reopenedInspect = vi.spyOn(session.service, 'inspectSource');
    const reopenedKeep = vi.spyOn(session.shelf, 'run');
    await session.queue({ type: 'resume', batchId: uncertainId });
    expect(await session.status(uncertainId)).toMatchObject({ retired: 1, pending: 0, items: [{ reason: 'RETAIN_RESULT_UNKNOWN', continuation: 'retired-unknown' }] });
    expect(reopenedInspect).not.toHaveBeenCalled();
    expect(reopenedKeep).not.toHaveBeenCalled();
  } finally { release(); releaseKeep(); session.close(); await fixture.cleanup(); }
}, 20_000);

it('retires a failed candidate with no remaining consumers and preserves native failure evidence across restart', async () => {
  const fixture = await consumerQueueFixture();
  let session = await fixture.open();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const consumer = randomUUID(), firstId = randomUUID(), secondId = randomUUID();
    const inspect = vi.spyOn(session.service, 'inspectSource');
    const absent = { ...session.candidates[0], libraryItemName: '不存在的演员' };
    const action = (batchId: string) => ({ type: 'submit', batchId, retain: true, candidates: [absent],
      consumerIdsByCandidate: [[consumer]], budgets: [{ root: fixture.materials, limit: 1 }] });
    await session.queue(action(firstId));
    const failed = await vi.waitFor(async () => {
      const state = await session.status(firstId);
      expect(state).toMatchObject({ status: 'failed', failed: 1, pending: 0, items: [{ status: 'failed', reason: expect.any(String) }] });
      return state.items[0].reason;
    }, { timeout: 10_000 });
    const remove = (batchId: string) => ({ type: 'update-consumers', batchId, expectedConsumerRevision: 0, removeConsumerIds: [consumer] });
    expect((await session.queue(remove(firstId))).batch).toMatchObject({ status: 'cancelled', retired: 1, failed: 0,
      budgets: [{ admitted: 1 }], items: [{ status: 'retired', needed: false, reason: failed }] });
    const original = session.service.inspectSource.bind(session.service);
    inspect.mockImplementationOnce(async (...args) => { await held; return original(...args); });
    await session.queue(action(secondId));
    await vi.waitFor(async () => {
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(await session.status(secondId)).toMatchObject({ items: [{ status: 'checking' }] });
    }, { timeout: 10_000 });
    expect((await session.queue(remove(secondId))).batch).toMatchObject({ items: [{ status: 'checking', needed: false }] });
    release();
    await vi.waitFor(async () => expect(await session.status(secondId)).toMatchObject({ retired: 1, failed: 0, pending: 0,
      items: [{ status: 'retired', reason: failed }] }), { timeout: 10_000 });
    session.close(); session = await fixture.open();
    const reopened = vi.spyOn(session.service, 'inspectSource');
    for (const id of [firstId, secondId]) {
      await session.queue({ type: 'resume', batchId: id });
      expect(await session.status(id)).toMatchObject({ retired: 1, pending: 0, failed: 0, items: [{ status: 'retired', reason: failed }] });
    }
    expect(reopened).not.toHaveBeenCalled();
  } finally { release(); session.close(); await fixture.cleanup(); }
}, 20_000);

it('queues two native inspection batches, drains one item, reorders and resumes only unfinished retained cards', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-inspection-queue-'));
  const materials = path.join(dir, 'real'), alias = path.join(dir, 'alias');
  const bytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const open = async () => {
    const service = inspector();
    const snapshots = new FlaStaticSnapshotRenderSession({
      sourceLookup: { getSource: id => {
        const session = service.getSession(id);
        return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
      } },
      rasterizer: { rasterize: async () => ({ pngBytes: bytes, width: 3, height: 3, pixelCount: 9 }),
        cancel: () => false, close: () => undefined },
    });
    const jobs = createDesktopFlaInspectionJobs(service, snapshots);
    const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
      cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null,
      flaInspection: jobs, libraryShelf: shelf });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    return { service, jobs, shelf, close, run, descriptor: path.join(dir, descriptor) };
  };
  const foreground = new ArsenalForegroundActivity();
  let watcher: ReturnType<typeof spawn> | undefined;
  let session: Awaited<ReturnType<typeof open>> | undefined;
  let release!: () => void, releaseUrgent!: () => void, releaseRetain!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const blockedRetain = new Promise<void>(resolve => { releaseRetain = resolve; });
  const blockedUrgent = new Promise<void>(resolve => { releaseUrgent = resolve; });
  try {
    await mkdir(materials);
    await symlink(materials, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(path.join(materials, 'slow.fla'), await twoActors());
    await writeFile(path.join(materials, 'urgent.fla'), await twoActors());
    session = await open();
    const search = async (file: string) => (await session!.run('library.search', { roots: [materials], file,
      scope: 'fla-stage', search: '乙 背面' })).data.candidates[0].nextCommand.params;
    const slow = await search('slow.fla'), urgent = { ...await search('urgent.fla'), root: alias };
    const A = randomUUID(), B = randomUUID(), C = randomUUID(), D = randomUUID(), E = randomUUID();
    const queue = (action: object) => session!.run('library.inspect.queue', { action });
    const status = async (batchId: string) => (await queue({ type: 'status', batchId })).data.batches[0];
    const inspect = session.service.inspectSource.bind(session.service);
    const checking = vi.spyOn(session.service, 'inspectSource').mockImplementationOnce(inspect).mockImplementationOnce(async (...args) => {
      await blocked;
      return inspect(...args);
    }).mockImplementationOnce(async (...args) => {
      await blockedUrgent;
      return inspect(...args);
    });
    expect((await queue({ type: 'submit', batchId: A, retain: true, candidates: [
      slow, { ...slow, libraryItemName: '甲/背面' }, { ...slow, libraryItemName: '道具/空闲' },
    ] })).data.batch).toMatchObject({ completed: 0, pending: 3 });
    const first = await vi.waitFor(async () => {
      expect(checking).toHaveBeenCalledTimes(2);
      const result = await status(A);
      expect(result).toMatchObject({ completed: 1, pending: 2,
        items: [{ status: 'completed', shelfId: expect.any(String) }, { status: 'checking' }, { status: 'pending' }] });
      return result.items[0].shelfId;
    }, { timeout: 10_000 });
    expect((await session.run('library.shelf', { root: materials, action: { type: 'list' } })).data.items)
      .toContainEqual(expect.objectContaining({ id: first }));
    // Director intake uses the same actual queue and shelf, never re-searches
    // or starts another parser. Pending unpinned rows stay anonymous.
    const handoffBrowser = createFlaSymbolBrowser(() => session!.jobs, undefined, undefined, { shelf: session.shelf });
    try {
      const handoff = FlaLibraryResultSchema.parse(await handoffBrowser.read(materials, { kind: 'inspection-handoff', batchId: A }));
      expect(handoff).toMatchObject({ kind: 'inspection-handoff', batchId: A, rows: [
        { status: 'retained', card: { id: first }, sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) },
        { status: 'pending', candidate: { libraryItemName: '甲/背面' }, frameIndex: 0 },
        { status: 'unavailable', reason: 'source-unverified' },
      ] });
      expect(checking).toHaveBeenCalledTimes(2);
      if (handoff.kind !== 'inspection-handoff') throw Error('Missing handoff');
      const presentationPins = handoff.rows.flatMap(row => row.candidate && row.sourceDigest && row.frameIndex !== undefined
        ? [{ id: row.id, sourceVersion: row.candidate.sourceVersion, sourceDigest: row.sourceDigest,
          frameIndex: row.frameIndex, ...(row.card && { cardId: row.card.id }) }] : []);
      const hashes = vi.spyOn(HashService.prototype, 'hashFile');
      try {
        expect(await handoffBrowser.read(materials, { kind: 'inspection-handoff', batchId: A, presentationPins }))
          .toMatchObject({ presentationBasis: 'retained-receipt-metadata-only', rows: handoff.rows });
        // Rendering the existing showing set does not fingerprint any of its
        // files again. A mismatched old retained identity cannot survive.
        const stale = presentationPins.map((pin, i) => i ? pin : { ...pin, cardId: randomUUID() });
        expect(await handoffBrowser.read(materials, { kind: 'inspection-handoff', batchId: A, presentationPins: stale }))
          .toMatchObject({ rows: [{ status: 'unavailable', reason: 'retain-unverified' }, expect.anything(), expect.anything()] });
        expect(hashes).not.toHaveBeenCalled();
        expect(await handoffBrowser.read(materials, { kind: 'inspection-handoff', batchId: A, coverId: first }))
          .toMatchObject({ cover: { cardId: first, pngBase64: expect.any(String) } });
        expect(hashes).toHaveBeenCalledTimes(1);
      } finally { hashes.mockRestore(); }
      expect(await handoffBrowser.read(materials, { kind: 'inspection-handoff', batchId: A, coverId: randomUUID() }))
        .not.toHaveProperty('cover');
      const unrelated = await handoffBrowser.read(dir, { kind: 'inspection-handoff', batchId: A });
      expect(unrelated).toMatchObject({ kind: 'inspection-handoff', rows: [
        { status: 'unavailable' }, { status: 'unavailable' }, { status: 'unavailable' },
      ] });
      expect(JSON.stringify(unrelated)).not.toContain('甲/背面');
    } finally { handoffBrowser.close(); }

    await queue({ type: 'submit', batchId: B, retain: true, candidates: [urgent] });
    await queue({ type: 'move', batchId: B, beforeId: A });
    expect((await queue({ type: 'status' })).data.batches.map((batch: { batchId: string }) => batch.batchId)).toEqual([B, A]);
    // Bind the same Main foreground bridge as the installed application.
    // Separate playback and export preparation holds must not release each other.
    foreground.connect(blocked => session!.jobs.setQueueForegroundBlocked(blocked));
    foreground.setWindowOpen(true);
    const editor = { root: 'D:/foreground-project', projectId: randomUUID(), instanceId: 1 };
    foreground.setPlayback(editor, true);
    const releasePreparation = foreground.holdExportPreparation();
    release();
    const drained = await vi.waitFor(async () => {
      const result = await status(A);
      expect(result).toMatchObject({ status: 'foreground-paused', completed: 2, pending: 1 });
      return result;
    });
    expect(await status(B)).toMatchObject({ status: 'foreground-paused', completed: 0, pending: 1 });
    expect(checking).toHaveBeenCalledTimes(2);
    watcher = spawn(process.execPath, ['scripts/panda-live.cjs', '--session-file', session.descriptor, 'stream']);
    const lines = createInterface({ input: watcher.stdout! })[Symbol.asyncIterator]();
    const watchId = randomUUID();
    const readLine = async () => JSON.parse(String((await lines.next()).value));
    watcher.stdin!.write(JSON.stringify({ id: watchId, command: { name: 'watch', status: {
      name: 'library.inspect.queue', action: { type: 'status', batchId: B } }, intervalMs: 250, timeoutMs: 10_000 } }) + '\n');
    expect(await readLine()).toMatchObject({ id: watchId, result: { data: { watching: watchId } } });
    expect(await readLine()).toMatchObject({ id: watchId, event: 'receipt', state: 'progress',
      result: { data: { status: 'foreground-paused' } } });
    foreground.setPlayback(editor, false);
    expect(await status(B)).toMatchObject({ status: 'foreground-paused', completed: 0, pending: 1 });
    expect(checking).toHaveBeenCalledTimes(2);
    releasePreparation();
    // Both batches are still enabled: the actual next native parser must
    // belong to moved batch B, rather than slow A's remaining candidate.
    await vi.waitFor(() => expect(checking).toHaveBeenCalledTimes(3), { timeout: 10_000 });
    expect(checking.mock.calls.map(([file]) => path.basename(file))).toEqual(['slow.fla', 'slow.fla', 'urgent.fla']);
    expect(await status(A)).toMatchObject({ status: 'queued', completed: 2, pending: 1 });
    const cancelled = (await queue({ type: 'cancel', batchId: A })).data.batch;
    expect(cancelled).toMatchObject({ status: 'cancelled', completed: 2, pending: 1,
      notification: { status: 'cancelled', completed: 2, pending: 1 } });
    releaseUrgent();
    let event;
    do { event = await readLine(); } while (event.state === 'progress');
    expect(event).toMatchObject({ id: watchId, event: 'receipt', state: 'settled',
      result: { data: { status: 'completed', notification: { status: 'completed', completed: 1 } } } });
    watcher.stdin!.end();
    const urgentDone = await vi.waitFor(async () => {
      const result = await status(B);
      expect(result).toMatchObject({ status: 'completed', completed: 1, pending: 0,
        notification: { status: 'completed', completed: 1 } });
      return result;
    }, { timeout: 10_000 });
    expect(checking.mock.calls.map(([file]) => path.basename(file))).toEqual(['slow.fla', 'slow.fla', 'urgent.fla']);
    expect(await status(A)).toMatchObject({ status: 'cancelled', completed: 2, pending: 1 });
    const pinnedBrowser = createFlaSymbolBrowser(() => session!.jobs, undefined, undefined, { shelf: session.shelf });
    let retainedPins: ArsenalHandoffPresentationPins = [];
    try {
      const result = await pinnedBrowser.read(materials, { kind: 'inspection-handoff', batchId: B });
      if (result?.kind !== 'inspection-handoff' || !result.rows[0]?.candidate) throw Error('Missing exact retained row');
      const { relativePath, sourceVersion, libraryItemName } = result.rows[0].candidate;
      const retained = result.rows[0];
      if (!retained.sourceDigest || retained.frameIndex === undefined || !retained.card) throw Error('Missing retained pin');
      retainedPins = [{ id: retained.id, sourceVersion, sourceDigest: retained.sourceDigest,
        frameIndex: retained.frameIndex, cardId: retained.card.id }];
      await expect(pinnedBrowser.read(materials, { kind: 'inspect', relativePath, sourceVersion, libraryItemName,
        frameIndex: result.rows[0].frameIndex, expectedDigest: '0'.repeat(64) })).rejects.toThrow('来源已更新');
      expect(checking).toHaveBeenCalledTimes(3);
    } finally { pinnedBrowser.close(); }

    // The granted alias remains lexically outside the now-revoked canonical
    // directory. Status must not leak the historical preview or shelf card.
    await session.shelf.setAgentPreview(materials, false);
    expect(session.shelf.mayPreview(alias)).toBe(true);
    const rejectedHandoff = createFlaSymbolBrowser(() => session!.jobs, undefined, undefined, { shelf: session.shelf });
    try {
      const redacted = await rejectedHandoff.read(alias, { kind: 'inspection-handoff', batchId: B });
      expect(redacted).toMatchObject({ kind: 'inspection-handoff', rows: [{ status: 'unavailable', reason: 'restricted-or-outside' }] });
      expect(JSON.stringify(redacted)).not.toContain(urgentDone.items[0].shelfId);
      const light = await rejectedHandoff.read(alias, { kind: 'inspection-handoff', batchId: B, presentationPins: retainedPins });
      expect(light).toMatchObject({ presentationBasis: 'retained-receipt-metadata-only',
        rows: [{ status: 'unavailable', reason: 'restricted-or-outside' }] });
      expect(JSON.stringify(light)).not.toContain(urgentDone.items[0].shelfId);
      expect(await rejectedHandoff.read(alias, { kind: 'inspection-handoff', batchId: B, coverId: urgentDone.items[0].shelfId }))
        .not.toHaveProperty('cover');
    } finally { rejectedHandoff.close(); }

    const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
    try {
      const redacted = await status(B);
      expect(redacted).toMatchObject({ completed: 1, items: [{ reason: 'AGENT_PREVIEW_DISABLED' }] });
      expect(JSON.stringify(redacted)).not.toContain(urgentDone.items[0].shelfId);
      expect(JSON.stringify(redacted)).not.toContain(urgentDone.items[0].previewSha256);
      expect(redacted.items[0]).not.toHaveProperty('libraryItemName');
      expect(probe).not.toHaveBeenCalled();
    } finally { probe.mockRestore(); }
    await session.shelf.setAgentPreview(materials, true);
    foreground.stop();
    session.close(); session = await open();
    const freshChecking = vi.spyOn(session.service, 'inspectSource');
    expect(await status(A)).toMatchObject({ status: 'cancelled', completed: 2 });
    expect(await status(B)).toMatchObject({ status: 'completed', completed: 1, items: [{ shelfId: urgentDone.items[0].shelfId }] });
    expect(freshChecking).not.toHaveBeenCalled();
    await queue({ type: 'resume', batchId: A });
    await vi.waitFor(async () => expect(await status(A)).toMatchObject({ status: 'completed', completed: 3,
      items: [{ shelfId: first }, { shelfId: drained.items[1].shelfId }, { status: 'completed' }] }), { timeout: 10_000 });
    expect(freshChecking).toHaveBeenCalledTimes(1);

    // A native shelf keep has already committed; simulate the Main shutdown
    // before the queue could record that successful per-item receipt.
    const storeKeep = session.shelf.run.bind(session.shelf);
    let kept: string | undefined;
    const keep = vi.spyOn(session.shelf, 'run').mockImplementation(async (...args) => {
      const result = await storeKeep(...args);
      if (args[1].type === 'keep' && result.kind === 'shelf') {
        kept = result.items[0]?.id;
        await blockedRetain;
      }
      return result;
    });
    await queue({ type: 'submit', batchId: C, retain: true, candidates: [{ ...urgent, libraryItemName: '甲/背面' }] });
    await vi.waitFor(async () => {
      expect(kept).toBeDefined();
      expect(await status(C)).toMatchObject({ status: 'running', items: [{ phase: 'retaining', status: 'checking' }] });
    }, { timeout: 10_000 });
    expect((await queue({ type: 'cancel', batchId: C })).data.batch.status).toBe('cancelling');
    session.close(); releaseRetain(); keep.mockRestore(); session = await open();
    const afterCrash = vi.spyOn(session.service, 'inspectSource');
    expect(await status(C)).toMatchObject({ status: 'cancelled',
      notification: { status: 'cancelled', completed: 0, failed: 0, pending: 1, finishedAt: expect.any(Number) },
      items: [{ status: 'pending', continuation: 'resume-exact' }] });
    await queue({ type: 'resume', batchId: C });
    await vi.waitFor(async () => expect(await status(C)).toMatchObject({ status: 'completed',
      items: [{ shelfId: kept, continuation: 'retained' }] }), { timeout: 10_000 });
    expect(afterCrash).not.toHaveBeenCalled();

    // Actual retain commit followed by a lost receipt while Main stays alive:
    // reconcile the saved card rather than reporting a failed write.
    const realKeep = session.shelf.run.bind(session.shelf);
    let lostId: string | undefined, revokeOnKeep = false;
    const lost = vi.spyOn(session.shelf, 'run').mockImplementation(async (...args) => {
      const result = await realKeep(...args);
      if (args[1].type === 'keep' && result.kind === 'shelf') {
        lostId = result.items[0]?.id;
        if (revokeOnKeep) await session!.shelf.setAgentPreview(materials, false);
        throw Error('lost acknowledgement after shelf commit');
      }
      return result;
    });
    await queue({ type: 'submit', batchId: D, retain: true, candidates: [{ ...urgent, libraryItemName: '道具/空闲' }] });
    await vi.waitFor(async () => {
      expect(lostId).toBeDefined();
      expect(await status(D)).toMatchObject({ status: 'completed', completed: 1, failed: 0,
        items: [{ shelfId: lostId, continuation: 'retained' }] });
    }, { timeout: 10_000 });
    expect(afterCrash).toHaveBeenCalledTimes(1);
    // If that exact reconciliation itself is unavailable, retain uncertainty
    // durably. A permission denial is not proof the already saved card is absent.
    revokeOnKeep = true;
    lostId = undefined;
    await queue({ type: 'submit', batchId: E, retain: true, candidates: [urgent] });
    await vi.waitFor(async () => {
      expect(lostId).toBeDefined();
      expect(await status(E)).toMatchObject({ status: 'stopped', completed: 0, failed: 0,
        items: [{ status: 'pending', phase: 'retaining', continuation: 'resume-exact', reason: 'AGENT_PREVIEW_DISABLED' }] });
    }, { timeout: 10_000 });
    lost.mockRestore();
    expect(afterCrash).toHaveBeenCalledTimes(2);
    // Restore the grant and then revoke during the new exact native shelf
    // lookup. This second interruption must not erase the retain boundary.
    await session.shelf.setAgentPreview(materials, true);
    const realLookup = session.shelf.retainedInspection.bind(session.shelf);
    const unavailable = vi.spyOn(session.shelf, 'retainedInspection').mockImplementationOnce(async (...args) => {
      await session!.shelf.setAgentPreview(materials, false);
      return realLookup(...args);
    });
    await queue({ type: 'resume', batchId: E });
    await vi.waitFor(async () => expect(await status(E)).toMatchObject({ status: 'stopped', completed: 0, failed: 0,
      items: [{ status: 'pending', phase: 'retaining', continuation: 'resume-exact', reason: 'AGENT_PREVIEW_DISABLED' }] }),
    { timeout: 10_000 });
    expect(afterCrash).toHaveBeenCalledTimes(2);
    unavailable.mockRestore();
    await session.shelf.setAgentPreview(materials, true);
    expect(await status(E)).toMatchObject({ items: [{ reason: 'RETAIN_RESULT_UNKNOWN' }] });
    await queue({ type: 'resume', batchId: E });
    await vi.waitFor(async () => expect(await status(E)).toMatchObject({ status: 'completed',
      items: [{ shelfId: lostId, continuation: 'retained' }] }), { timeout: 10_000 });
    expect(afterCrash).toHaveBeenCalledTimes(2);
  } finally {
    foreground.stop(); release(); releaseUrgent(); releaseRetain(); watcher?.kill(); session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('keeps legacy inspection checkpoint details unavailable when canonical source was never pinned', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-queue-unpinned-'));
  const shelf = createArsenalShelf(dir);
  const id = randomUUID(), shelfId = randomUUID(), digest = 'a'.repeat(64);
  const jobs = {} as ReturnType<typeof createDesktopFlaInspectionJobs>;
  const queue = createDesktopLibraryInspectionQueue(dir, jobs, shelf);
  try {
    await writeFile(path.join(dir, 'arsenal-inspection-queue-v1.json'), JSON.stringify({ version: 1,
      batches: [{ id, mode: 'queued', items: [{ id: randomUUID(), state: 'completed', phase: 'retaining',
        candidate: { root: dir, relativePath: 'old.fla', expectedSource: 'v1', libraryItemName: 'old' },
        sourceVersion: 'v1:sha256:' + digest, previewSha256: digest, shelfId }],
      finishedAt: 1000 }] }));
    const result = await queue.command({ type: 'status', batchId: id });
    expect(result).toMatchObject({ ok: true, data: { batches: [{ completed: 1,
      items: [{ reason: 'SOURCE_IDENTITY_UNVERIFIED' }] }] } });
    expect(JSON.stringify(result)).not.toContain(shelfId);
    expect(JSON.stringify(result)).not.toContain(digest);
  } finally { queue.close(); shelf.close(); await rm(dir, { recursive: true, force: true }); }
});

it('retries a failed or evicted exact resume without releasing a live changed frame', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-board-resume-status-'));
  const service = inspector();
  const bytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const rasterize = vi.fn(async () => ({ pngBytes: bytes, width: 3, height: 3, pixelCount: 9 }))
    .mockRejectedValueOnce(Error('Temporary rasterizer failure'));
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } },
    rasterizer: { rasterize, cancel: () => false, close: () => undefined },
  });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots);
  const close = await startDesktopAutomation({
    ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
    userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0',
    getWindow: () => null, flaInspection: jobs,
  });
  try {
    const raw = await JSZip.loadAsync(await twoActors());
    const tile = await raw.file('LIBRARY/乙/背面.xml')!.async('string');
    raw.file('LIBRARY/乙/背面.xml', tile.replaceAll('<DOMFrame index="0"', '<DOMFrame index="0" duration="3"'));
    await writeFile(path.join(dir, 'actors.fla'), await raw.generateAsync({ type: 'nodebuffer' }));
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const search = await run('library.search', { roots: [dir], scope: 'fla-stage', search: '乙 背面' });
    const params = search.data.candidates[0].nextCommand.params;
    const resume = { id: randomUUID() };
    const start = () => run('library.inspect', { ...params, resume });
    const first = await start();
    const jobId = first.data.jobId;
    const waitFor = (status: string) => vi.waitFor(async () => {
      const current = await run('library.inspect.status', { jobId });
      expect(current.data).toMatchObject({ status });
      return current.data;
    });
    await waitFor('failed');
    // The first parser session stays alive: only its exact failed preview is retried.
    expect((await start()).data).toMatchObject({ jobId, status: 'running' });
    const completed = await waitFor('completed');
    snapshots.releasePreview(completed.previewId);
    expect((await start()).data).toMatchObject({ jobId, status: 'running' });
    const restored = await waitFor('completed');
    expect(restored.previewId).not.toBe(completed.previewId);
    const next = await run('library.inspect.frame', { jobId, previewId: restored.previewId, frameIndex: 1 });
    await expect(start()).rejects.toThrow('live candidate frame changed');
    const current = await waitFor('completed');
    expect(current).toMatchObject({ previewId: next.data.previewId, snapshot: { target: { selectedFrameIndex: 1 } } });
    expect(rasterize).toHaveBeenCalledTimes(4);

    // The display of the old board candidate can arrive immediately before a
    // newer user frame is chosen on that same native job. CLI cleanup must
    // not cancel the newly selected preview.
    const status = jobs.symbolStatus.bind(jobs);
    let changed: { jobId: string; previewId: string } | undefined;
    const duringPolling = vi.spyOn(jobs, 'symbolStatus').mockImplementation(id => {
      const result = status(id);
      if (!changed && id !== jobId && result.ok && result.data.status === 'completed') {
        const next = jobs.changeSymbolFrame(id, String(result.data.previewId), 1);
        if (next.ok) changed = { jobId: id, previewId: String(next.data.previewId) };
      }
      return result;
    });
    const base = ['scripts/panda-live.cjs', '--session-file', path.join(dir, descriptor), '--image-dir', dir, 'library.board'];
    const board = await promisify(execFile)(process.execPath, [...base, JSON.stringify({ progress: true, candidates: [params] })]);
    expect(JSON.parse(board.stdout).data.allSucceeded).toBe(true);
    duringPolling.mockRestore();
    expect(changed).toBeDefined();
    await vi.waitFor(async () => expect((await run('library.inspect.status', { jobId: changed!.jobId })).data)
      .toMatchObject({ status: 'completed', previewId: changed!.previewId, snapshot: { target: { selectedFrameIndex: 1 } } }));

    // An originally legal file request can generate a checkpoint larger
    // than the ordinary 64 KiB command limit. Resume must still parse it.
    const input = path.join(dir, 'large-legal-board.json');
    const large = { progress: true, candidates: [
      { ...params, libraryItemName: 'a'.repeat(22000) }, { ...params, libraryItemName: 'b'.repeat(22000) },
    ] };
    await writeFile(input, JSON.stringify(large));
    const runBoardFile = (file: string) => promisify(execFile)(process.execPath, [...base, '--params-file', file])
      .catch((error: { stdout: string }) => error);
    const largeResult = JSON.parse((await runBoardFile(input)).stdout).data;
    expect(largeResult.items).toMatchObject([{ status: 'failed' }, { status: 'failed' }]);
    expect((await readFile(largeResult.remainingPath)).byteLength).toBeGreaterThan(65536);
    const largeRetry = JSON.parse((await runBoardFile(largeResult.remainingPath)).stdout).data;
    expect(largeRetry.items).toMatchObject([{ status: 'failed' }, { status: 'failed' }]);
    expect(largeRetry.items.map((item: { nextCommand: { params: unknown } }) => item.nextCommand.params)).toEqual(large.candidates);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(['healthy', 'missing', 'changed', 'missing-pending'] as const)(
  'resumes the exact in-flight board candidate after the CLI exits without redoing the first card (%s)', async imageState => {
  const incomplete = imageState === 'healthy' || imageState === 'missing-pending';
  const missing = imageState === 'missing' || imageState === 'missing-pending';
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-board-resume-'));
  const service = inspector();
  const bytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const rendered = { pngBytes: bytes, width: 3, height: 3, pixelCount: 9 };
  const rasterize = vi.fn(async () => rendered);
  if (imageState === 'missing-pending') rasterize.mockResolvedValueOnce(rendered).mockResolvedValueOnce(rendered)
    .mockRejectedValueOnce(Error('Temporary third candidate raster failure'));
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } },
    rasterizer: { rasterize,
      cancel: () => false, close: () => undefined },
  });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots);
  const starts = vi.spyOn(jobs, 'start');
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  let window: BrowserWindow | null = null;
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => window,
    flaInspection: jobs, libraryShelf: shelf });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let child: ReturnType<typeof execFile> | undefined;
  try {
    await writeFile(path.join(dir, 'actors.fla'), await twoActors());
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const connection = path.join(dir, descriptor);
    const run = await desktopAutomationSocket(connection);
    const search = await run('library.search', { roots: [dir], scope: 'fla-stage', search: '乙 背面' });
    const first = search.data.candidates[0].nextCommand.params;
    const candidates = [first, { ...first, libraryItemName: '甲/背面' }, { ...first, libraryItemName: imageState === 'healthy' ? '<missing>' : '道具/空闲' }];
    const inspect = service.inspectSource.bind(service);
    const checking = vi.spyOn(service, 'inspectSource').mockImplementationOnce(inspect).mockImplementationOnce(async (...args) => {
      await blocked;
      return inspect(...args);
    });
    const base = ['scripts/panda-live.cjs', '--session-file', connection, '--image-dir', dir, 'library.board'];
    child = execFile(process.execPath, [...base, JSON.stringify({ candidates, progress: true, keep: true })], () => undefined);
    const original = await vi.waitFor(async () => {
      expect(checking).toHaveBeenCalledTimes(2);
      const entry = (await readdir(dir)).find(name => name.startsWith('panda-board-'))!;
      const folder = path.join(dir, entry);
      const pending = path.join(folder, 'remaining.json');
      const html = await readFile(path.join(folder, 'index.html'), 'utf8');
      expect(html).toContain('src="01.png"');
      const checkpointText = await readFile(pending, 'utf8');
      const remaining = JSON.parse(checkpointText);
      expect(remaining.candidates).toEqual(candidates.slice(1));
      expect(remaining.resume[0]).toMatchObject({ id: expect.any(String), sourceVersion: expect.stringMatching(/:sha256:[0-9a-f]{64}$/u) });
      return { pending, folder, html, checkpointText, resume: remaining.resume[0] };
    }, { timeout: 10_000 });
    const before = (await run('library.shelf', { root: dir, action: { type: 'list' } })).data.items[0];
    await shelf.run(dir, { type: 'edit', id: before.id, change: { decision: 'locked', approved: true, note: '原选片理由' } }, 'director');
    const stopped = new Promise(resolve => child!.once('exit', resolve));
    child.kill('SIGKILL');
    await stopped;
    child = undefined;
    // A local resume ID is not authority to redirect a preview or bypass a
    // permission change. The same pending source remains eligible afterwards.
    await expect(run('library.inspect', { ...candidates[0], resume: original.resume })).rejects.toThrow('resume selection changed');
    await shelf.setAgentPreview(dir, false);
    await expect(run('library.inspect', { ...candidates[1], resume: original.resume })).rejects.toThrow('AGENT_PREVIEW_DISABLED');
    await shelf.setAgentPreview(dir, true);
    const beforeResume = starts.mock.calls.length;
    // A crash after the checkpoint rename but before the HTML rename must
    // restore completed cards without inspecting them again.
    await writeFile(path.join(original.folder, 'index.html'), original.html.replace('src="01.png"', 'src="not-published.png"'));
    const savedImagePath = path.join(original.folder, '01.png');
    const changedImage = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 128) });
    if (missing) await rm(savedImagePath);
    if (imageState === 'changed') await writeFile(savedImagePath, changedImage);
    const resumed = promisify(execFile)(process.execPath, [...base, '--params-file', original.pending])
      .catch((error: { stdout: string }) => error);
    await vi.waitFor(() => expect(starts.mock.calls.length).toBeGreaterThan(beforeResume), { timeout: 10_000 });
    // Before a resumed native start can settle, the old path must already
    // be repair-only and its continuation must own the exact durable IDs.
    const repairCheckpoint = JSON.parse(await readFile(original.pending, 'utf8'));
    expect(repairCheckpoint).toMatchObject({ candidates: [], resume: [],
      checkpointItems: JSON.parse(original.checkpointText).checkpointItems,
      repairOnly: { remainingPath: expect.any(String) } });
    const supplement = JSON.parse(await readFile(repairCheckpoint.repairOnly.remainingPath, 'utf8'));
    expect(supplement.candidates).toEqual(candidates.slice(1));
    expect(supplement.resume[0]).toEqual(original.resume);
    release();
    const result = JSON.parse((await resumed).stdout).data;
    expect(result.items).toMatchObject([{ status: 'completed', nextCommand: { params: candidates[1] } },
      { status: incomplete ? 'failed' : 'completed', nextCommand: { params: candidates[2] } }]);
    if (imageState === 'healthy') expect(checking).toHaveBeenCalledTimes(3);
    const cards = (await run('library.shelf', { root: dir, action: { type: 'list' } })).data.items;
    expect(cards).toHaveLength(incomplete ? 2 : 3);
    expect(cards.find((item: { id: string }) => item.id === before.id)).toMatchObject({ decision: 'locked', approved: true, approvedBy: 'director', note: '原选片理由' });
    if (imageState === 'healthy') {
      expect(await readFile(path.join(original.folder, 'index.html'), 'utf8')).toBe(original.html);
      expect(await readFile(savedImagePath)).toEqual(Buffer.from(bytes));
      expect(result).not.toHaveProperty('priorBoard');
    } else {
      expect(result).toMatchObject({ allSucceeded: false, priorBoard: {
        boardPath: path.join(original.folder, 'index.html'), remainingPath: original.pending,
        repairRequired: [{ number: '01', reason: expect.any(String) }],
      } });
      if (incomplete) expect(result.remainingPath).toEqual(expect.any(String));
      else expect(result).not.toHaveProperty('remainingPath');
      const priorHtml = await readFile(path.join(original.folder, 'index.html'), 'utf8');
      expect(priorHtml).toContain('已保存图像待修');
      expect(priorHtml).not.toContain('src="01.png"');
      if (missing) await expect(readFile(savedImagePath)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(savedImagePath)).toEqual(Buffer.from(changedImage));
      const repair = JSON.parse(await readFile(result.priorBoard.remainingPath, 'utf8'));
      expect(repair).toMatchObject({ candidates: [], resume: [], repairOnly: { boardPath: result.boardPath },
        checkpointItems: JSON.parse(original.checkpointText).checkpointItems });
      if (incomplete) expect(repair.repairOnly.remainingPath).toBe(result.remainingPath);
      else {
        expect(repair.repairOnly.remainingPath).toBe(path.join(path.dirname(result.boardPath), 'remaining.json'));
        expect(JSON.parse(await readFile(repair.repairOnly.remainingPath, 'utf8'))).toMatchObject({
          supplemental: true, settled: true, candidates: [], resume: [],
          checkpointItems: [
            { number: '01', status: 'completed', imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
            { number: '02', status: 'completed', imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
          ],
        });
      }
      // The exact recovery path returned to the director, after B and C
      // succeeded and the native job was released, repairs A only.
      const nativeStarts = starts.mock.calls.length, parserStarts = checking.mock.calls.length;
      await writeFile(savedImagePath, bytes);
      const healed = await promisify(execFile)(process.execPath, [...base, '--params-file', result.priorBoard.remainingPath])
        .catch((error: { stdout: string }) => error);
      expect(JSON.parse(healed.stdout).data).toMatchObject({ repairOnly: true, allSucceeded: !incomplete,
        boardPath: path.join(original.folder, 'index.html'), continuation: { boardPath: result.boardPath,
          status: incomplete ? 'pending' : 'complete', ...(incomplete ? { remainingPath: result.remainingPath } : {}) } });
      expect(starts.mock.calls).toHaveLength(nativeStarts);
      expect(checking.mock.calls).toHaveLength(parserStarts);
      expect((await run('library.shelf', { root: dir, action: { type: 'list' } })).data.items).toEqual(cards);
      expect(await readFile(path.join(original.folder, 'index.html'), 'utf8')).toBe(original.html);
      if (incomplete) {
        expect(JSON.parse(healed.stdout).data.remainingPath).toBe(result.remainingPath);
        // The continued board's exact directory, not merely a reused name,
        // owns its still-failed candidate. Substituting a look-alike must
        // not produce a runnable continuation or a successful receipt.
        const directory = path.dirname(result.remainingPath), moved = directory + '-displaced';
        const content = await readFile(result.remainingPath);
        await rename(directory, moved);
        try {
          await mkdir(directory);
          await writeFile(result.remainingPath, content);
          const stale = await promisify(execFile)(process.execPath, [...base, '--params-file', result.priorBoard.remainingPath])
            .catch((error: { stdout: string }) => error);
          const unavailable = JSON.parse(stale.stdout).data;
          expect(unavailable).toMatchObject({ repairOnly: true, allSucceeded: false,
            continuation: { boardPath: result.boardPath, status: 'unavailable' } });
          expect(unavailable).not.toHaveProperty('remainingPath');
          expect(starts.mock.calls).toHaveLength(nativeStarts);
        } finally { await rm(directory, { recursive: true, force: true }); await rename(moved, directory); }
        const restored = await promisify(execFile)(process.execPath, [...base, '--params-file', result.priorBoard.remainingPath])
          .catch((error: { stdout: string }) => error);
        expect(JSON.parse(restored.stdout).data).toMatchObject({ allSucceeded: false, remainingPath: result.remainingPath,
          continuation: { status: 'pending' } });
        expect(starts.mock.calls).toHaveLength(nativeStarts);
        // The failed third candidate now succeeds via B's executable todo,
        // creating C. Reopening B and then A must follow that completed
        // locator chain without dispatching or losing the earlier link.
        const continued = await promisify(execFile)(process.execPath, [...base, '--params-file', result.remainingPath]);
        const finalBoard = JSON.parse(continued.stdout).data;
        expect(finalBoard).toMatchObject({ allSucceeded: true,
          items: [{ status: 'completed', nextCommand: { params: candidates[2] } }] });
        const afterContinuationStarts = starts.mock.calls.length;
        const reopenedB = await promisify(execFile)(process.execPath, [...base, '--params-file', result.remainingPath]);
        expect(JSON.parse(reopenedB.stdout).data).toMatchObject({ repairOnly: true, allSucceeded: true,
          continuation: { status: 'complete', boardPath: finalBoard.boardPath } });
        const reopenedA = await promisify(execFile)(process.execPath, [...base, '--params-file', result.priorBoard.remainingPath]);
        expect(JSON.parse(reopenedA.stdout).data).toMatchObject({ repairOnly: true, allSucceeded: true,
          continuation: { status: 'complete', boardPath: finalBoard.boardPath } });
        expect(starts.mock.calls).toHaveLength(afterContinuationStarts);
        const finalCards = (await run('library.shelf', { root: dir, action: { type: 'list' } })).data.items;
        expect(finalCards).toHaveLength(3);
        expect(finalCards.find((item: { id: string }) => item.id === before.id)).toMatchObject({ decision: 'locked', approved: true, approvedBy: 'director', note: '原选片理由' });
      }
      if (!incomplete) {
        // A formerly complete supplement can lose an old PNG later. Its
        // retained terminal receipt is still a hash-checked repair path,
        // not an unconditional success and never a native request.
        const finalImage = path.join(path.dirname(result.boardPath), '01.png');
        const originalBytes = await readFile(finalImage);
        if (missing) await rm(finalImage);
        else await writeFile(finalImage, changedImage);
        const broken = await promisify(execFile)(process.execPath, [...base, '--params-file', result.priorBoard.remainingPath])
          .catch((error: { stdout: string }) => error);
        expect(JSON.parse(broken.stdout).data).toMatchObject({ allSucceeded: false,
          remainingPath: repair.repairOnly.remainingPath,
          continuation: { boardPath: result.boardPath, remainingPath: repair.repairOnly.remainingPath, status: 'repair-required' } });
        const brokenSupplement = await promisify(execFile)(process.execPath, [...base, '--params-file', repair.repairOnly.remainingPath])
          .catch((error: { stdout: string }) => error);
        expect(JSON.parse(brokenSupplement.stdout).data).toMatchObject({ allSucceeded: false,
          repairRequired: [{ number: '01', reason: expect.any(String) }] });
        expect(await readFile(result.boardPath, 'utf8')).not.toContain('src="01.png"');
        await writeFile(finalImage, originalBytes);
        const restoredSupplement = await promisify(execFile)(process.execPath, [...base, '--params-file', repair.repairOnly.remainingPath]);
        expect(JSON.parse(restoredSupplement.stdout).data).toMatchObject({ allSucceeded: true });
        expect(await readFile(result.boardPath, 'utf8')).toContain('src="01.png"');
        const restoredPrior = await promisify(execFile)(process.execPath, [...base, '--params-file', result.priorBoard.remainingPath]);
        expect(JSON.parse(restoredPrior.stdout).data).toMatchObject({ allSucceeded: true, continuation: { status: 'complete' } });
        expect(starts.mock.calls).toHaveLength(nativeStarts);
        expect(checking.mock.calls).toHaveLength(parserStarts);
        expect((await run('library.shelf', { root: dir, action: { type: 'list' } })).data.items).toEqual(cards);
      }
      expect(JSON.parse(await readFile(original.pending, 'utf8'))).toMatchObject({ candidates: [], resume: [] });
    }
    if (imageState === 'healthy') expect(JSON.parse(await readFile(original.pending, 'utf8'))).toMatchObject({
      candidates: [], resume: [], checkpointItems: JSON.parse(original.checkpointText).checkpointItems,
      repairOnly: { boardPath: result.boardPath, remainingPath: result.remainingPath },
    });
    // Simulate the final publication window: no candidates remain, but the
    // previous page has not yet published the saved last card.
    const lastFolder = await mkdtemp(path.join(dir, 'panda-board-'));
    const lastPending = path.join(lastFolder, 'remaining.json');
    const savedCheckpoint = JSON.parse(original.checkpointText);
    const startsBeforeFinalRepair = checking.mock.calls.length;
    const finalImage = path.join(lastFolder, '01.png');
    if (imageState === 'healthy') await writeFile(finalImage, bytes);
    if (imageState === 'changed') await writeFile(finalImage, changedImage);
    await writeFile(lastPending, JSON.stringify({ progress: true, candidates: [], resume: [],
      checkpointItems: [savedCheckpoint.checkpointItems[0]] }));
    if (imageState !== 'healthy') {
      const damagedLast = await promisify(execFile)(process.execPath, [...base, '--params-file', lastPending])
        .catch((error: { stdout: string }) => error);
      expect(JSON.parse(damagedLast.stdout).data).toMatchObject({
        boardPath: path.join(lastFolder, 'index.html'), remainingPath: lastPending, allSucceeded: false,
        items: [{ number: '01', status: 'failed', repairRequired: true }],
      });
      expect(await readdir(lastFolder)).toContain('remaining.json');
      expect(await readFile(path.join(lastFolder, 'index.html'), 'utf8')).not.toContain('src="01.png"');
      // Only the exact retained image can restore that saved result. The
      // failed publication never silently reselects or re-inspects the actor.
      await writeFile(finalImage, bytes);
    }
    const last = await promisify(execFile)(process.execPath, [...base, '--params-file', lastPending]);
    expect(JSON.parse(last.stdout).data).toMatchObject({ boardPath: path.join(lastFolder, 'index.html'), allSucceeded: true });
    expect(await readFile(path.join(lastFolder, 'index.html'), 'utf8')).toContain('src="01.png"');
    expect(await readdir(lastFolder)).not.toContain('remaining.json');
    expect(checking.mock.calls).toHaveLength(startsBeforeFinalRepair);
    // Adopt one actual candidate, then lose the CLI receipt after the formal
    // save. Reopen the project and recover its exact, caller-reserved layer.
    const inspectCandidate = async () => {
      const started = await run('library.inspect', candidates[1]);
      const jobId = started.data.jobId;
      const preview = await vi.waitFor(async () => {
        const current = await run('library.inspect.status', { jobId });
        expect(current.data.status).toBe('completed');
        return current.data;
      });
      return { jobId, previewId: preview.previewId };
    };
    const projects = new ProjectService();
    const project = await projects.createAt(dir, '采用目标', { name: '采用目标' });
    const prepared = new ShotService().create(project.project, { name: '镜头', durationMs: 3000 });
    await projects.save(project.projectRoot, prepared);
    store.open(project.projectRoot, prepared);
    const shotId = prepared.shots[0]!.id, placementLayerId = randomUUID();
    const commit = new FlaStaticSnapshotCommitService({ projectService: projects, previewStore: snapshots,
      getCurrentProjectSnapshot: () => store.getSnapshot() });
    const info = await run('session.info', {});
    const session = () => ({ sessionId: info.data.sessionId, projectId: prepared.id, instanceId: store.getProjectInstanceId() });
    let lost!: (result: DesktopAutomationResult) => void;
    let fail!: (error: Error) => void;
    const completed = new Promise<DesktopAutomationResult>((resolve, reject) => { lost = resolve; fail = reject; });
    let dropReply = true, dispatched = 0;
    const senderFrame = { routingId: 2 };
    const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: async (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name !== 'fla.snapshot.import') throw Error('Unexpected command');
      dispatched++;
      const result = await executeDesktopFlaSnapshot(request, request.command,
        { staticSnapshotCommit: value => commit.commit(value) }, async () => undefined, () => true);
      if (dropReply) lost(result);
      else ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
    window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
    const params = async () => ({ ...(await inspectCandidate()), mode: 'snapshot', placementLayerId, shotId,
      session: session(), expectedRevision: store.getSnapshot()!.revision });
    const place = ['scripts/panda-live.cjs', '--session-file', connection, 'library.place'];
    child = execFile(process.execPath, [...place, JSON.stringify(await params())], (error, stdout, stderr) => {
      if (error && !child?.killed) fail(Error(stdout + stderr));
    });
    expect(await completed).toMatchObject({ ok: true, data: { layerId: placementLayerId, shotId } });
    const interruptedWrite = new Promise(resolve => child!.once('exit', resolve));
    child.kill('SIGKILL'); await interruptedWrite; child = undefined;
    const saved = await projects.open(project.projectRoot);
    const layer = saved.project.shots[0]!.layers.find(row => row.id === placementLayerId)!;
    expect(layer.source.kind).toBe('asset');
    if (layer.source.kind !== 'asset') throw Error('Missing chosen image.');
    const assetId = layer.source.assetId;
    const asset = saved.project.assets.find(row => row.id === assetId)!;
    expect(await readFile(path.join(project.projectRoot, asset.relativePath))).toEqual(Buffer.from(bytes));
    store.open(project.projectRoot, saved.project);
    dropReply = false;
    const retry = await promisify(execFile)(process.execPath, [...place, JSON.stringify({ ...await params(), recoverOnly: true })])
      .catch((error: { stdout: string }) => error);
    expect(JSON.parse(retry.stdout)).toMatchObject({ ok: true, data: { recovered: true, changed: false, layerId: placementLayerId, shotId } });
    expect(dispatched).toBe(2);
    expect((await projects.open(project.projectRoot)).project).toEqual(saved.project);
    await writeFile(path.join(dir, 'actors.fla'), 'changed edition');
    await expect(run('library.inspect', { ...candidates[1], resume: original.resume })).rejects.toThrow('SOURCE_CHANGED');
  } finally {
    release(); child?.kill('SIGKILL'); store.clear(); close(); shelf.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(['sequence', 'graphic'] as const)('recovers a lost library.place %s reply through a fresh preview after reopening the saved shot', async mode => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-place-recovery-'));
  const file = path.join(dir, 'one-actor.fla');
  // Use the real authored supported instance (one unambiguous occurrence).
  const archive = await JSZip.loadAsync(await readFile('tests/fixtures/fla-object-motion/R06-CHARACTER.fla'));
  const document = await archive.file('DOMDocument.xml')!.async('string');
  archive.file('DOMDocument.xml', document.replace(/<DOMLayer name="Other actor"[\s\S]*?<\/DOMLayer>/u, ''));
  const tile = await archive.file('LIBRARY/MotionTile.xml')!.async('string');
  archive.file('LIBRARY/MotionTile.xml', tile.replace(/<DOMFrame index="0"[^>]*>[\s\S]*?<\/DOMFrame>/gu,
    frame => frame + frame.replace('index="0"', 'index="1"')));
  await writeFile(file, await archive.generateAsync({ type: 'nodebuffer' }));
  const service = inspector();
  const sourceLookup = { getSource: (id: string) => {
    const session = service.getSession(id);
    return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
  } };
  const rasterizer = {
    rasterize: async ({ width = 3, height = 3 }: { width?: number; height?: number }) => ({
      pngBytes: encodeRgbaPng({ width, height, data: Buffer.alloc(4 * width * height, 255) }), width, height, pixelCount: width * height,
    }), cancel: () => false, close: () => undefined,
  };
  const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup, rasterizer });
  const frames = new FlaFrameSequenceService({ rasterizer });
  const parts = new FlaPartPreviewService({ flaImportService: service, renderSession: snapshots, rasterizer });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots, parts, {
    store: frames, render: request => renderFlaFrameSequence({ sequenceService: frames, sourceLookup }, request),
  });
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const projects = new ProjectService();
  const target = await projects.createAt(dir, 'destination', { name: 'destination' });
  const initial = new ShotService().create(target.project, { name: 'Shot', durationMs: 3000 });
  await projects.save(target.projectRoot, initial);
  store.open(target.projectRoot, initial);
  const shotId = initial.shots[0]!.id, placementLayerId = randomUUID();
  let activeTarget: string | undefined;
  let activeSnapshotTarget: FlaFrameSequenceAnimationContext['target'] | undefined;
  const sequence = new FlaFrameSequenceCommitService({ projectService: projects, sequenceStore: frames,
    getCurrentProjectSnapshot: () => store.getSnapshot(),
    getAnimationContext: async (id, targetId) => {
      const ir = service.getSession(id)?.ir;
      return ir && activeSnapshotTarget && activeTarget === targetId ? { source: ir.source, target: activeSnapshotTarget,
        sourceFps: ir.document.frameRate, documentCanvas: { width: ir.document.width, height: ir.document.height } } : null;
    } });
  const graphic = new FlaGraphicInstanceCommitService({ projectService: projects, partPreviewService: parts,
    getCurrentProjectSnapshot: () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() }) });
  let completed: DesktopAutomationResult | undefined, dropReply = true, dispatches = 0;
  const senderFrame = { routingId: 13 };
  const sender = { id: 13, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: async (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const command = request.command;
    let result: DesktopAutomationResult;
    if (command.name === 'query') result = queryDesktopProject(request.sessionId, command.target, command.snapshot);
    else if (command.name === 'fla.sequence.import') {
      dispatches++;
      result = await executeDesktopFlaSequence(request, command, { frameSequenceCommit: value => sequence.commit(value) }, async () => undefined, () => true);
    } else if (command.name === 'fla.graphic.import') {
      dispatches++;
      result = await executeDesktopFlaGraphic(request, command, { commitGraphicInstance: value => graphic.commit(value) }, async () => undefined, () => true);
    } else throw Error('Unexpected renderer command: ' + command.name);
    if (dropReply && command.name !== 'query') { completed = result; return; }
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    flaInspection: jobs, libraryShelf: shelf });
  let child: ReturnType<typeof execFile> | undefined;
  try {
    const connection = path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(connection);
    const findSelection = async () => {
      const search = await run('library.search', { roots: [dir], scope: 'fla-stage', search: 'MotionTile' });
      const chosen = search.data.candidates.find((candidate: { symbol: { libraryItemName: string } }) => candidate.symbol.libraryItemName === 'MotionTile');
      expect(chosen).toBeTruthy();
      const { data: { jobId } } = await run(chosen.nextCommand.name, chosen.nextCommand.params);
      const preview = await vi.waitFor(async () => {
        const result = await run('library.inspect.status', { jobId });
        expect(result.data).toMatchObject({ status: 'completed', actions: { [mode]: { name: expect.any(String) } } });
        return result.data;
      });
      activeSnapshotTarget = preview.snapshot.target;
      activeTarget = preview.snapshot.target.renderTargetId;
      return { jobId, previewId: preview.previewId };
    };
    const info = await run('session.info', {});
    const params = async () => ({ ...await findSelection(), mode, shotId, placementLayerId,
      session: { sessionId: info.data.sessionId, projectId: initial.id, instanceId: store.getProjectInstanceId() },
      expectedRevision: store.getSnapshot()!.revision });
    const args = ['scripts/panda-live.cjs', '--session-file', connection, 'library.place'];
    const first = await params();
    let earlyExit: string | undefined;
    child = execFile(process.execPath, [...args, JSON.stringify(first)], (error, stdout, stderr) => {
      if (!completed) earlyExit = JSON.stringify({ error: error?.message, stdout, stderr });
    });
    await vi.waitFor(() => {
      expect(earlyExit, earlyExit).toBeUndefined();
      expect(completed).toMatchObject({ ok: true, data: { layerId: placementLayerId } });
    }, { timeout: 10_000 });
    expect(store.history.getSnapshot().undoCount).toBe(1);
    const stopped = new Promise(resolve => child!.once('exit', resolve));
    child.kill('SIGKILL'); await stopped; child = undefined;
    const committed = (await projects.open(target.projectRoot)).project;
    expect(committed.shots[0]!.layers).toHaveLength(1);
    const edited = new LayerService().updateTransform(committed, shotId, placementLayerId,
      { x: 100, y: 150, scale: 1, opacity: 0.9, rotationDeg: 15, flipX: false });
    await projects.save(target.projectRoot, edited);
    const saved = (await projects.open(target.projectRoot)).project;
    store.open(target.projectRoot, saved);
    dropReply = false;
    const retry = await params();
    expect(retry.jobId).not.toBe(first.jobId);
    expect(retry.session.instanceId).not.toBe(first.session.instanceId);
    const reply = await promisify(execFile)(process.execPath, [...args, JSON.stringify({ ...retry, recoverOnly: true })]);
    expect(JSON.parse(reply.stdout)).toMatchObject({ ok: true, data: { layerId: placementLayerId, recovered: true, changed: false, shotId, mode } });
    expect(dispatches).toBe(2);
    expect(store.history.getSnapshot().undoCount).toBe(0);
    expect((await projects.open(target.projectRoot)).project).toEqual(saved);
    expect(store.getSnapshot()?.project.shots[0]!.layers[0]).toMatchObject({ id: placementLayerId, x: 100, y: 150, rotationDeg: 15 });
  } finally {
    child?.kill('SIGKILL'); close(); parts.close(); frames.close(); snapshots.close(); shelf.close(); store.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('retains native exact-frame editable parts evidence through the library inspection and shelf owner', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-variant-evidence-')));
  const file = path.join(dir, 'actor.fla');
  await writeFile(file, await twoActors());
  const service = inspector();
  const pngBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } },
    rasterizer: { rasterize: async () => ({ pngBytes, width: 3, height: 3, pixelCount: 9 }),
      cancel: () => false, close: () => undefined },
  });
  const parts = new FlaPartPreviewService({ flaImportService: service, renderSession: snapshots,
    rasterizer: { rasterize: async ({ width, height, pixelCount }) => ({
      pngBytes: encodeRgbaPng({ width, height, data: Buffer.alloc(4 * pixelCount, 255) }), width, height, pixelCount,
    }), cancel: () => false, close: () => undefined } });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots, parts);
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const browser = createFlaSymbolBrowser(() => jobs, undefined, undefined, { shelf });
  try {
    const found = await browser.read(dir, { kind: 'search', search: '乙 背面' });
    if (found?.kind !== 'page' || !found.items[0]) throw Error('No actual actor');
    const { relativePath, sourceVersion, libraryItemName } = found.items[0];
    const preview = await browser.read(dir, { kind: 'inspect', relativePath, sourceVersion, libraryItemName });
    if (preview?.kind !== 'preview') throw Error('No actual preview');
    const selector = { jobId: preview.jobId, previewId: preview.previewId };
    const keep = () => browser.read(dir, {kind:'shelf', action:{type:'keep',...selector}});
    const unverified = await keep();
    if (unverified?.kind !== 'shelf') throw Error('No retained card');
    expect(unverified.items[0]).not.toHaveProperty('partEvidence');
    const started = jobs.startParts(preview.jobId, preview.target.renderTargetId, 'parts', preview.target.selectedFrameIndex ?? 0);
    if (!started.ok) throw Error(started.message);
    await vi.waitFor(() => expect(jobs.partStatus(preview.jobId, String(started.data.previewId))).toMatchObject({
      ok:true, data:{status:'completed', capability:'EDITABLE_PARTS_READY', units:[expect.any(Object),expect.any(Object)]},
    }));
    const observed = await keep();
    expect(observed).toMatchObject({kind:'shelf',items:[{id:unverified.items[0]!.id,partEvidence:'editable-parts-observed'}]});
    expect(await shelf.run(dir, {type:'variant-groups', ids:[unverified.items[0]!.id], purpose:'edit'}, 'director'))
      .toMatchObject({variants:{groups:[{reason:'editable-parts-observed', preferredIds:[unverified.items[0]!.id]}]}});
  } finally { browser.close(); jobs.close(); parts.close(); snapshots.close(); shelf.close(); await rm(dir,{recursive:true,force:true}); }
});

it('carries the full library path from stage search through inspection to an individual preview without an editor', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-library-select-'));
  const source = path.join(dir, 'batch-id.fla');
  await writeFile(source, await twoActors());
  const service = inspector();
  const pngBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const paired = path.join(dir, 'batch-id.PNG');
  await writeFile(paired, pngBytes);
  await writeFile(path.join(dir, 'batch-id-1.png'), pngBytes);
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } },
    rasterizer: { rasterize: async () => ({ pngBytes, width: 3, height: 3, pixelCount: 9 }),
      cancel: () => false, close: () => undefined },
  });
  const parts = new FlaPartPreviewService({ flaImportService: service, renderSession: snapshots,
    rasterizer: { rasterize: async ({ width, height, pixelCount }) => ({
      pngBytes: encodeRgbaPng({ width, height, data: Buffer.alloc(4 * pixelCount, 255) }), width, height, pixelCount,
    }), cancel: () => false, close: () => undefined } });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots, parts);
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null,
    flaInspection: jobs, libraryShelf: shelf });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const result = await run('library.search', { roots: [dir], scope: 'fla-stage', search: '乙 背面' });
    expect(result.data.candidates).toMatchObject([{ symbol: { libraryItemName: '乙/背面', frame: 30 },
      nextCommand: { name: 'library.inspect' } }]);
    expect(result.data.candidates[0].companions).toMatchObject([{ relation: 'same-stem', scope: 'file', relativePath: 'batch-id.PNG',
      nextCommand: { name: 'library.preview', params: { candidates: [{ relativePath: 'batch-id.PNG', expectedSource: expect.any(String) }] } } }]);
    const next = result.data.candidates[0].nextCommand;
    const started = await run(next.name, next.params);
    expect(started.data).toMatchObject({ status: 'running', jobId: expect.any(String) });
    const jobId = started.data.jobId;
    await vi.waitFor(async () => {
      const ready = await run('library.inspect.status', { jobId });
      expect(ready.data).toMatchObject({ status: 'completed', jobId, previewId: expect.any(String),
        snapshot: { source: { basename: 'batch-id.fla' }, target: {
          kind: 'graphic-symbol', sourceLibraryItemName: '乙/背面', selectedFrameIndex: 0,
        } }, pngBase64: Buffer.from(pngBytes).toString('base64') });
    });
    const { data: preview } = await run('library.inspect.status', { jobId });
    expect(preview.actions.snapshot).toEqual({ name: 'fla.snapshot.import', params: {
      jobId, previewId: preview.previewId, inspectionSessionId: expect.any(String), snapshot: preview.snapshot,
    } });
    const frames = await run('library.inspect.frames', { jobId, previewId: preview.previewId });
    expect(frames.data).toMatchObject({ frameCount: preview.snapshot.target.frameCount, frameRate: 30,
      sourceLibraryItemName: '乙/背面', samples: [0], authored: [{ sourceFrameIndex: 0 }], nextOffset: null });
    expect((await run('library.inspect.frame', { jobId, previewId: preview.previewId, frameIndex: 0 })).data)
      .toMatchObject({ jobId, previewId: preview.previewId });
    await expect(run('library.inspect.frames', { jobId, previewId: randomUUID() })).rejects.toThrow();
    const split = preview.actions.parts;
    expect(split).toEqual({ name: 'fla.inspect.parts', params: {
      jobId, candidateId: preview.snapshot.target.renderTargetId, frameIndex: 0, purpose: 'parts',
    } });
    expect(split.params.candidateId).not.toBe(preview.actions.graphic.params.candidateId);
    await shelf.setAgentAccess(dir, { level: 2 });
    await expect(run(split.name, split.params)).rejects.toThrow('L3');
    expect((await run('library.inspect.status', { jobId })).data.status).toBe('completed');
    await shelf.setAgentAccess(dir, { level: 3 });
    const pieces = await run(split.name, split.params);
    await shelf.setAgentAccess(dir, { level: 5 });
    await vi.waitFor(async () => {
      const result = await run('fla.inspect.parts.status', { jobId, previewId: pieces.data.previewId });
      expect(result.data, result.data.error?.message).toMatchObject({ status: 'completed', target: {
        renderTargetId: preview.snapshot.target.renderTargetId, selectedFrameIndex: 0,
      } });
    });
    const prepare = preview.actions.graphic;
    expect(prepare.name).toBe('fla.inspect.parts');
    const prepared = await run(prepare.name, prepare.params);
    await vi.waitFor(async () => {
      const result = await run('fla.inspect.parts.status', { jobId, previewId: prepared.data.previewId });
      expect(result.data.status).toBe('completed');
      expect(result.data.nextCommand).toBeUndefined();
    });
    const invalidPreview = await promisify(execFile)(process.execPath,
      ['scripts/panda-live.cjs', '--session-file', path.join(dir, descriptor), 'library.place', JSON.stringify({
        mode: 'snapshot', jobId, previewId: randomUUID(), shotId: randomUUID(), expectedRevision: 0,
        session: { sessionId: randomUUID(), projectId: randomUUID(), instanceId: 1 },
      })]).catch((error: { stdout: string }) => error);
    expect(JSON.parse(invalidPreview.stdout)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(preview.actions.sequence).toBeUndefined();
    expect(await jobs.verifyLibrarySource(jobId)).toBe(true);
    await shelf.setAgentPreview(dir, false);
    await expect(run('library.inspect.status', { jobId })).rejects.toThrow('AGENT_PREVIEW_DISABLED');
    await expect(run('fla.inspect.parts.status', { jobId, previewId: pieces.data.previewId })).rejects.toThrow('AGENT_PREVIEW_DISABLED');
    await expect(run(next.name, next.params)).rejects.toThrow('AGENT_PREVIEW_DISABLED');
    const release = await run('library.inspect.cancel', { jobId });
    await shelf.setAgentPreview(dir, true);
    expect(release.data.status).toBe('cancelled');
    expect((await run('library.inspect.status', { jobId })).data.status).toBe('cancelled');
    for (const [overrides, code] of [
      [{ libraryItemName: '背面' }, 'SYMBOL_NOT_FOUND'],
      [{ frameIndex: 99 }, 'FRAME_OUT_OF_RANGE'],
    ] as const) {
      const other = await run(next.name, { ...next.params, ...overrides });
      await vi.waitFor(async () => {
        const failed = await run('library.inspect.status', { jobId: other.data.jobId });
        expect(failed.data).toMatchObject({ status: 'failed', error: { code } });
        expect(failed.data).not.toHaveProperty('pngBase64');
      });
    }
    await expect(run(next.name, { ...next.params, relativePath: '../batch-id.fla' })).rejects.toThrow('INVALID_RELATIVE_PATH');
    let inProgress: { html: string; remaining: string[] } | undefined;
    const inspect = service.inspectSource.bind(service);
    const checking = vi.spyOn(service, 'inspectSource').mockImplementationOnce(inspect).mockImplementationOnce(async (...args) => {
      const entry = (await readdir(dir)).find(name => name.startsWith('panda-board-'))!;
      const folder = path.join(dir, entry);
      inProgress = { html: await readFile(path.join(folder, 'index.html'), 'utf8'),
        remaining: JSON.parse(await readFile(path.join(folder, 'remaining.json'), 'utf8')).candidates
          .map((item: { libraryItemName: string }) => item.libraryItemName) };
      return inspect(...args);
    });
    const board = await promisify(execFile)(process.execPath, ['scripts/panda-live.cjs', '--session-file',
      path.join(dir, descriptor), '--image-dir', dir, 'library.board', JSON.stringify({
        keep: true, progress: true, candidates: [next.params, { ...next.params, libraryItemName: '<missing>' }, { ...next.params, libraryItemName: '甲/背面' }],
      })]).catch((error: { stdout: string; code: number }) => {
      expect(error.code).toBe(1);
      return error;
    });
    checking.mockRestore();
    const boardResult = JSON.parse(board.stdout).data;
    expect(inProgress?.html).toContain('src="01.png"');
    expect(inProgress?.html).not.toContain('src="03.png"');
    expect(inProgress?.remaining).toEqual(['<missing>', '甲/背面']);
    expect(JSON.parse(await readFile(boardResult.remainingPath, 'utf8'))).toMatchObject({
      keep: true, progress: true, candidates: [{ ...next.params, libraryItemName: '<missing>' }],
    });
    const retry = await promisify(execFile)(process.execPath, ['scripts/panda-live.cjs', '--session-file',
      path.join(dir, descriptor), '--image-dir', dir, 'library.board', '--params-file', boardResult.remainingPath])
      .catch((error: { stdout: string }) => error);
    expect(JSON.parse(retry.stdout).data.items).toMatchObject([{ status: 'failed',
      nextCommand: { params: { libraryItemName: '<missing>' } } }]);
    const finished = await promisify(execFile)(process.execPath, ['scripts/panda-live.cjs', '--session-file',
      path.join(dir, descriptor), '--image-dir', dir, 'library.board', JSON.stringify({ progress: true, candidates: [next.params] })]);
    const complete = JSON.parse(finished.stdout).data;
    expect(complete.allSucceeded).toBe(true);
    expect(complete).not.toHaveProperty('remainingPath');
    expect(await readdir(path.dirname(complete.boardPath))).not.toContain('remaining.json');
    expect(boardResult.allSucceeded).toBe(false);
    expect(boardResult.items).toMatchObject([
      { number: '01', status: 'completed', code: result.data.candidates[0].code, nextCommand: next },
      { number: '02', status: 'failed' },
      { number: '03', status: 'completed' },
    ]);
    expect(boardResult.items[0].code).toMatch(/^[A-F0-9]{8}$/u);
    expect(boardResult.items[0].code).not.toBe(boardResult.items[2].code);
    const handoff = await run('library.shelf', { root: dir, action: { type: 'list' } });
    expect(handoff.data.items).toMatchObject([
      { id: boardResult.items[2].shelfId, source: 'agent', candidate: { code: boardResult.items[2].code } },
      { id: boardResult.items[0].shelfId, source: 'agent', candidate: { code: boardResult.items[0].code } },
    ]);
    expect(boardResult.items[1].shelfId).toBeUndefined();
    await writeFile(path.join(dir, 'changed.fla'), 'another edition');
    const replacement = await run('library.shelf', { root: dir, action: {
      type: 'reconnect', id: boardResult.items[0].shelfId, relativePath: 'changed.fla',
    } }).catch((error: { stdout: string }) => JSON.parse(error.stdout));
    expect(replacement).toMatchObject({ ok: false, message: expect.stringContaining('内容') });
    expect(JSON.stringify(replacement)).not.toContain(dir);
    const byCode = await run('library.search', { roots: [dir], scope: 'fla-stage', search: '#' + boardResult.items[0].code });
    expect(byCode.data.candidates).toMatchObject([{ nextCommand: next }]);
    const destination = path.join(dir, 'relocated');
    await mkdir(destination);
    await writeFile(path.join(destination, 'batch-id.fla'), await readFile(source));
    const move = { type: 'relocate', destination, ids: [boardResult.items[0].shelfId] };
    expect((await run('library.shelf', { root: dir, action: move })).data).toMatchObject({ matched: 1, added: 0 });
    expect((await run('library.shelf', { root: dir, action: { ...move, apply: true } })).data).toMatchObject({ added: 1 });
    const moved = await run('library.shelf', { root: destination, action: { type: 'list' } });
    expect(moved.data.items).toMatchObject([{ candidate: { libraryItemName: '乙/背面' } }]);
    const file = path.join(destination, '选集.arsenal');
    const backup = { type: 'backup', file, apply: true };
    const packed = await run('library.shelf', { root: dir, action: backup });
    expect(packed.data).toMatchObject({ added: 2, bytes: expect.any(Number) });
    const restore = { type: 'restore', file };
    expect((await run('library.shelf', { root: destination, action: restore })).data).toMatchObject({ added: 0, existing: 1, matched: 1 });
    expect((await run('library.shelf', { root: destination, action: { ...restore, apply: true } })).data)
      .toMatchObject({ existing: 1, added: 1 });
    await rm(destination, { recursive: true, force: true });
    expect(await readFile(boardResult.items[0].imagePath)).toEqual(Buffer.from(pngBytes));
    const html = await readFile(boardResult.boardPath, 'utf8');
    expect(html).toContain('乙/背面');
    expect(html).not.toContain('<missing>');
    expect(html).not.toContain(dir);
    const strip = await promisify(execFile)(process.execPath, ['scripts/panda-live.cjs', '--session-file',
      path.join(dir, descriptor), '--image-dir', dir, 'library.board', JSON.stringify({
        candidate: next.params, sampleLimit: 5,
      })]);
    const still = JSON.parse(strip.stdout).data;
    expect(still).toMatchObject({ allSucceeded: true, motion: { frameCount: 1, sampleCount: 1, distinctImages: 1 },
      items: [{ selectedFrameIndex: 0, nextCommand: { params: { libraryItemName: '乙/背面', frameIndex: 0 } } }] });
    expect(await readFile(still.items[0].imagePath)).toEqual(Buffer.from(pngBytes));
    const generate = vi.fn(async (_input: string, output: string) => { await writeFile(output, pngBytes); });
    const coverIndex = createDesktopLibraryDirectoryIndex();
    const visualSearch = createLibraryVisualSearch(dir, coverIndex);
    const browser = createFlaSymbolBrowser(() => jobs, () => ({ generate }), coverIndex,
      { thumbnail: { generate }, visual: visualSearch, shelf });
    const card = handoff.data.items[0];
    const feedback = { type: 'edit', id: card.id, change: { decision: 'locked', note: '保留这个背面' } } as const;
    expect(await browser.read(dir, { kind: 'shelf', action: feedback })).toMatchObject({ items: [{ id: card.id, decision: 'locked' }] });
    expect((await run('library.shelf', { root: dir, action: { type: 'list' } })).data.items[0])
      .toMatchObject({ id: card.id, note: '保留这个背面' });
    const found = FlaLibraryResultSchema.parse(await browser.read(dir, { kind: 'search', search: '#' + preview.code }));
    if (found.kind !== 'page') throw Error('Expected search results.');
    expect(found.items).toMatchObject([{ code: preview.code, libraryItemName: '乙/背面' }]);
    expect(found.items[0]).not.toHaveProperty('sourcePath');
    const { relativePath, sourceVersion, libraryItemName } = found.items[0]!;
    const item = FlaLibraryResultSchema.parse(await browser.read(dir, { kind: 'inspect', relativePath, sourceVersion, libraryItemName }));
    if (item.kind !== 'preview') throw Error('Expected preview.');
    const relocationSearch = FlaLibraryOperationSchema.parse({ kind: 'search', search: '背面', preservePreview: true, includeLibrary: true });
    expect(await browser.read(dir, relocationSearch)).toMatchObject({ kind: 'page' });
    const companion = found.items[0]!.companions![0]!;
    expect(companion).toEqual({ relativePath: 'batch-id.PNG', sourceVersion: expect.any(String) });
    expect(generate).not.toHaveBeenCalled();
    expect(await browser.read(dir, { kind: 'visual' })).toMatchObject({ kind: 'pictures' });
    await visualSearch.close();
    coverIndex.close();
    const compare = { kind: 'companion', jobId: item.jobId, previewId: item.previewId, ...companion } as const;
    await expect(browser.read(dir, { ...compare, relativePath: 'batch-id-1.png' })).rejects.toThrow();
    const pairedResult = FlaLibraryResultSchema.parse(await browser.read(dir, compare));
    expect(pairedResult).toEqual({ kind: 'companion', pngBase64: Buffer.from(pngBytes).toString('base64'), companionDigest: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    await writeFile(paired, 'updated');
    await expect(browser.read(dir, compare)).rejects.toThrow();
    expect(generate).toHaveBeenCalledTimes(1);
    await expect(browser.read(dir, { kind: 'thumbnail', ...companion })).rejects.toThrow();
    const choose = { kind: 'prepare', jobId: item.jobId, previewId: item.previewId, mode: 'snapshot' } as const;
    await expect(browser.read(dir, { ...choose, previewId: randomUUID() })).rejects.toThrow();
    const preparedImage = FlaLibraryResultSchema.parse(await browser.read(dir, choose));
    expect(preparedImage).toMatchObject({ kind: 'ready', prepared: { mode: 'snapshot', target: item.target } });
    browser.close();
    await expect(browser.read(dir, choose)).rejects.toThrow();
    const firstResult = await run(next.name, { ...next.params, libraryItemName: '甲/背面' });
    const firstId = firstResult.data.jobId;
    const firstActor = await vi.waitFor(async () => {
      const first = await run('library.inspect.status', { jobId: firstId });
      expect(first.data.status).toBe('completed');
      return first.data;
    });
    const native = await run(firstActor.actions.graphic.name, firstActor.actions.graphic.params);
    await vi.waitFor(async () => {
      const result = await run('fla.inspect.parts.status', { jobId: firstId, previewId: native.data.previewId });
      expect(result.data.nextCommand).toMatchObject({ name: 'fla.graphic.import',
        params: { jobId: firstId, previewId: native.data.previewId, plan: { unitId: result.data.units[0].unitId } } });
    });
    // An expanded folder and its .xfl stub describe one project. A change
    // in LIBRARY must invalidate the preview even when DOMDocument is unchanged.
    const expanded = path.join(dir, '展开');
    await mkdir(expanded);
    const contents = await JSZip.loadAsync(await twoActors());
    for (const item of Object.values(contents.files)) {
      if (item.dir) continue;
      const file = path.join(expanded, item.name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, await item.async('nodebuffer'));
    }
    await writeFile(path.join(expanded, '角色.xfl'), 'PROXY-CS5');
    const findXfl = () => run('library.search', { roots: [dir], extensions: ['xfl'], scope: 'fla-stage', search: '乙 背面' });
    const xfl = (await findXfl()).data.candidates;
    expect(xfl).toMatchObject([{ extension: 'xfl', relativePath: '展开/DOMDocument.xml',
      symbol: { libraryItemName: '乙/背面', frame: 30 } }]);
    const localParts = FlaLibraryResultSchema.parse(await browser.read(dir, {
      kind: 'search', search: '空闲', includeLibrary: true,
    }));
    expect(localParts).toMatchObject({ kind: 'page', items: [
      { libraryItemName: '道具/空闲', location: 'unplaced' }, { libraryItemName: '道具/空闲', location: 'unplaced' },
    ] });
    browser.close();
    const deep = await run('library.search', { roots: [dir], scope: 'fla-library', search: '空闲' });
    expect(deep.data.candidates).toHaveLength(2);
    for (const hit of deep.data.candidates) {
      expect(hit.symbol).toMatchObject({ location: 'unplaced', libraryItemName: '道具/空闲' });
      const id = (await run(hit.nextCommand.name, hit.nextCommand.params)).data.jobId;
      await vi.waitFor(async () => {
        expect((await run('library.inspect.status', { jobId: id })).data).toMatchObject({
          status: 'completed', snapshot: { target: { sourceLibraryItemName: '道具/空闲' } },
        });
      });
      await run('library.inspect.cancel', { jobId: id });
    }
    // File-level actions must work with exactly the member/version selected by the library.
    const packageFile = '原稿.zip';
    const bundle = new JSZip().file('画稿/原件.fla', await twoActors());
    await writeFile(path.join(dir, packageFile), await bundle.generateAsync({ type: 'nodebuffer' }));
    const archive = (await run('library.search', { roots: [dir], file: packageFile, scope: 'fla-scenes' })).data.candidates[0];
    expect(await jobs.verifyLibrarySource(randomUUID())).toBe(false);
    for (const hit of [archive, xfl[0]]) {
      const { relativePath, archiveEntry, sourceVersion } = hit;
      const selected = (await run('library.preview', { mode: 'select', candidates: [{
        root: dir, relativePath, archiveEntry, expectedSource: sourceVersion,
      }] })).data.results[0];
      expect(selected.status).toBe('selected');
      const { name, params } = selected.nextCommand;
      expect(name).toBe('fla.inspect.start');
      await expect(run(name, { sourcePath: params.sourcePath })).rejects.toThrow();
      const opened = await run(name, params);
      const jobId = opened.data.jobId;
      await vi.waitFor(async () => expect((await run('fla.inspect.status', { jobId })).data.status).toBe('completed'));
      expect(await jobs.verifyLibrarySource(jobId)).toBe(true);
      if (archiveEntry) {
        await writeFile(path.join(dir, packageFile), 'changed');
        expect(await jobs.verifyLibrarySource(jobId)).toBe(false);
      }
      // Cancelling an already completed inspection leaves the retained result available.
      expect((await run('fla.inspect.cancel', { jobId })).data).toMatchObject({ accepted: false, status: 'completed' });
      expect(await jobs.verifyLibrarySource(jobId)).toBe(!archiveEntry);
    }
    const picked = xfl[0].nextCommand;
    const expandedId = (await run(picked.name, picked.params)).data.jobId;
    await vi.waitFor(async () => {
      const state = (await run('library.inspect.status', { jobId: expandedId })).data;
      expect(state).toMatchObject({ status: 'completed', code: xfl[0].code,
        snapshot: { target: { sourceLibraryItemName: '乙/背面' } } });
    });
    expect(await jobs.verifyLibrarySource(expandedId)).toBe(true);
    await writeFile(path.join(expanded, 'LIBRARY/乙/背面.xml'), '<DOMSymbolItem name="乙/背面"/>');
    expect(await jobs.verifyLibrarySource(expandedId)).toBe(false);
    await expect(run(picked.name, picked.params)).rejects.toThrow('SOURCE_CHANGED');
    expect((await findXfl()).data.candidates[0].sourceVersion).not.toBe(xfl[0].sourceVersion);
    await writeFile(source, 'changed');
    expect(await jobs.verifyLibrarySource(firstId)).toBe(false);
    await expect(run(next.name, next.params)).rejects.toThrow('SOURCE_CHANGED');

    // A sheet may contain dozens of unrelated expressions on frame 1.
    // The selected source occurs once, after all those other instances.
    const sheet = await JSZip.loadAsync(await twoActors());
    const document = await sheet.file('DOMDocument.xml')!.async('string');
    const extra = '<DOMSymbolInstance libraryItemName="道具/空闲" symbolType="graphic"/>';
    sheet.file('DOMDocument.xml', document.replace('<elements>', '<elements>' + extra.repeat(39)));
    await writeFile(path.join(dir, '表情.fla'), await sheet.generateAsync({ type: 'nodebuffer' }));
    const lookup = await run('library.search', { roots: [dir], file: '表情.fla', scope: 'fla-stage', search: '甲 背面' });
    const candidate = lookup.data.candidates[0].nextCommand;
    const sheetId = (await run(candidate.name, candidate.params)).data.jobId;
    const selected = await vi.waitFor(async () => {
      const response = await run('library.inspect.status', { jobId: sheetId });
      expect(response.data.status).toBe('completed');
      return response.data.actions.graphic;
    });
    const plan = (await run(selected.name, selected.params)).data;
    await vi.waitFor(async () => {
      const result = await run('fla.inspect.parts.status', { jobId: sheetId, previewId: plan.previewId });
      expect(result.data.status).toBe('completed');
      expect(result.data.units).toHaveLength(1);
      expect(result.data.nextCommand).toMatchObject({ name: 'fla.graphic.import',
        params: { plan: { unitId: result.data.units[0].unitId } } });
    });
  } finally {
    await close();
    parts.close();
    snapshots.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function rehearsalFixture(duration: number, verifyProject?: ArsenalProjectVerifier, thumbnail?: (png: string) => Promise<Buffer>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'arsenal-play-'));
  const zip = await JSZip.loadAsync(await twoActors());
  const tile = 'LIBRARY/甲/背面.xml';
  zip.file(tile, (await zip.file(tile)!.async('string')).replaceAll('<DOMFrame index="0"', '<DOMFrame duration="' + duration + '" index="0"'));
  await writeFile(path.join(dir, 'trial.fla'), await zip.generateAsync({ type: 'nodebuffer' }));
  const service = inspector();
  const sourceLookup = { getSource: (id: string) => {
    const session = service.getSession(id);
    return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
  } };
  const pngBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  let complete: (() => void) | undefined;
  let hold = false, fail = false;
  const rasterizer = { async rasterize() {
    if (hold) await new Promise<void>(resolve => { complete = resolve; });
    if (fail) throw Error('fixture render failed');
    return { pngBytes, width: 3, height: 3, pixelCount: 9 };
  }, cancel: () => { complete?.(); return true; }, close: () => undefined };
  const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup, rasterizer });
  const sequenceService = new FlaFrameSequenceService({ rasterizer });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots, undefined, {
    store: sequenceService, render: request => renderFlaFrameSequence({ sequenceService, sourceLookup }, request),
  });
  const start = vi.spyOn(jobs, 'startSequence');
  const shelf = createArsenalShelf(dir, thumbnail, undefined, verifyProject);
  const browser = createFlaSymbolBrowser(() => jobs, undefined, undefined, { shelf, shrink: bytes => Buffer.from(bytes).toString('base64') });
  return { dir, jobs, browser, shelf, start, pngBytes, fail: (value: boolean) => { fail = value; },
    pause: (value: boolean) => { hold = value; }, pending: () => !!complete,
    resume: () => { hold = false; complete?.(); complete = undefined; },
    async close() {
      complete?.();
      browser.close();
      jobs.close();
      shelf.close();
      await rm(dir, { recursive: true, force: true });
    } };
}

it('rehearses and adopts an explicit late range on a 300-frame source without silently shortening the whole animation', async () => {
  const { dir: root, jobs, browser, start, close } = await rehearsalFixture(300);
  try {
    const page = await browser.read(root, { kind: 'search', search: '甲' });
    if (page?.kind !== 'page' || !page.items[0]) throw Error('Missing candidate');
    const { relativePath, sourceVersion, libraryItemName } = page.items[0];
    const item = await browser.read(root, { kind: 'inspect', relativePath, sourceVersion, libraryItemName, frameIndex: 280 });
    if (item?.kind !== 'preview') throw Error('Missing still');
    expect(item.target.frameCount).toBe(300);
    expect(item.modes).toContain('sequence');
    const { jobId, previewId } = item;
    expect(jobs.symbolStatus(jobId)).toMatchObject({ ok: true, data: { actions: {
      sequenceSample: { name: 'fla.inspect.sequence', params: { jobId, range: {
        renderTargetId: item.target.renderTargetId, startFrameIndex: 280, endFrameIndex: 299,
      } } },
    } } });
    const pick = { jobId, previewId };
    const whole = { kind: 'prepare', mode: 'sequence', ...pick } as const;
    await expect(browser.read(root, whole)).rejects.toThrow(/选段|起止/u);
    const clip = { startFrameIndex: 295, endFrameIndex: 299 };
    expect(FlaLibraryOperationSchema.safeParse({ ...whole, clip: { ...clip, startFrameIndex: 0 } }).success).toBe(false);
    expect(FlaLibraryOperationSchema.safeParse({ ...whole, clip, mode: 'snapshot' }).success).toBe(false);
    await expect(browser.read(root, { ...whole, clip: { ...clip, endFrameIndex: 300 } })).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
    const trial = await browser.read(root, { kind: 'rehearse', ...pick, clip });
    if (trial?.kind !== 'rehearsal') throw Error('Missing rehearsal');
    expect(trial.frames.map(frame => frame.frameIndex)).toEqual([295, 296, 297, 298, 299]);
    expect(await browser.read(root, { ...whole, clip })).toMatchObject({ kind: 'ready', prepared: {
      manifest: { range: clip, sequence: { requestId: trial.sequenceId } },
    } });
    expect(start).toHaveBeenCalledTimes(1);
    expect(await browser.read(root, { ...whole, clip: { ...clip, startFrameIndex: 298 } })).toMatchObject({
      prepared: { manifest: { range: { startFrameIndex: 298 }, sequence: { requestId: expect.not.stringMatching(trial.sequenceId) } } },
    });
    expect(start).toHaveBeenCalledTimes(2);
  } finally { await close(); }
});

it('plays every confirmed frame, keeps a cancelled still and reuses the sequence on adoption', async () => {
  const { dir, browser, start, pngBytes, pause, pending: waiting, close } = await rehearsalFixture(3);
  try {
    const search = await browser.read(dir, { kind: 'search', search: '甲' });
    if (search?.kind !== 'page' || !search.items[0]) throw Error('Missing candidate');
    const { relativePath, libraryItemName, sourceVersion } = search.items[0];
    const item = await browser.read(dir, { kind: 'inspect', relativePath, libraryItemName, sourceVersion });
    if (item?.kind !== 'preview') throw Error('Missing still');
    expect(item.target.frameCount).toBe(3);
    expect(item.modes).toContain('sequence');
    const selection = { jobId: item.jobId, previewId: item.previewId };
    const play = { kind: 'rehearse', ...selection } as const;
    pause(true);
    const pending = browser.read(dir, play);
    await vi.waitFor(() => expect(waiting()).toBe(true));
    expect(await browser.read(dir, { kind: 'rehearsal-progress', ...selection })).toMatchObject({ total: 3, done: 0 });
    pause(false);
    await browser.read(dir, { kind: 'rehearsal-stop', ...selection });
    await expect(pending).resolves.toBeNull();
    expect(await browser.read(dir, { kind: 'shelf', action: { type: 'actor-trials',
      anchor: { relativePath, sourceVersion, libraryItemName } } })).toMatchObject({ items: [] });
    expect(await browser.read(dir, { kind: 'prepare', ...selection, mode: 'snapshot' })).toMatchObject({ kind: 'ready' });
    await expect(browser.read(dir, { ...play, previewId: randomUUID() })).rejects.toThrow();
    const run = FlaLibraryResultSchema.parse(await browser.read(dir, play));
    if (run.kind !== 'rehearsal') throw Error('Missing clip');
    expect(run.fps).toBe(30);
    expect(run.frames.map(f => f.frameIndex)).toEqual([0, 1, 2]);
    expect(run.frames.every(f => f.pngBase64 === Buffer.from(pngBytes).toString('base64'))).toBe(true);
    const adoption = await browser.read(dir, { kind: 'prepare', ...selection, mode: 'sequence' });
    expect(adoption).toMatchObject({ kind: 'ready', prepared: { manifest: { sequence: { requestId: run.sequenceId } } } });
    expect(start).toHaveBeenCalledTimes(2);
  } finally { await close(); }
});

it('binds one inspected actor explicitly to two distinct saved works, resolves native voice profiles and detaches only one mapping', async () => {
  const service = new ProjectService();
  let active: { root: string; project: Project; openInstanceId: number; revision: number; dirty: boolean } | undefined;
  const verifier = createVerifiedSavedProject(service, root => active?.root === root ? active : null);
  const { dir, browser, shelf, close } = await rehearsalFixture(3, verifier);
  try {
    async function setup(name: string, role: string, voice: string, color: string) {
      const folder = path.join(dir, name + '.pandastage');
      let project = (await service.create(folder, { name })).project;
      const projectRoot = await realpath(folder), assetId = randomUUID();
      await writeFile(path.join(projectRoot, 'assets', 'actor.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="' + color + '"/></svg>');
      project = { ...project, assets: [...project.assets, { id: assetId, name: '演员造型', kind: 'image', relativePath: 'assets/actor.svg',
        mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'character', keywords: [] }] };
      project = new CharacterService().create(project, { name: role, expressions: [{ name: '本作造型', assetId }] });
      project = { ...project, voiceProfiles: project.voiceProfiles.map(profile => ({ ...profile, name: voice })) };
      if (name === '甲作品') project = new CharacterService().create(project,
        { name: '另一个演员', expressions: [{ name: '另一个造型', assetId }] });
      await service.save(projectRoot, project, 1);
      const saved = (await service.openReadOnly(projectRoot)).project;
      return { root: projectRoot, project: saved, revision: 1, openInstanceId: 1, dirty: false,
        original: await readFile(path.join(projectRoot, 'project.json')), art: await readFile(path.join(projectRoot, 'assets', 'actor.svg')) };
    }
    const a = await setup('甲作品', '受伤角色', '甲剧声线', 'red');
    const b = await setup('乙作品', '原貌角色', '乙剧声线', 'blue');
    const page = await browser.read(dir, { kind: 'search', search: '甲', file: 'trial.fla' });
    if (page?.kind !== 'page' || !page.items[0]) throw Error('Missing source');
    const { relativePath, sourceVersion, libraryItemName, archiveEntry } = page.items[0];
    const anchor = { relativePath, sourceVersion, libraryItemName, archiveEntry };
    const preview = await browser.read(dir, { kind: 'inspect', ...anchor });
    if (preview?.kind !== 'preview') throw Error('Missing inspection');
    const selection = { jobId: preview.jobId, previewId: preview.previewId };
    const scope = () => ({ projectRoot: active!.root, projectId: active!.project.id, revision: active!.revision, openInstanceId: active!.openInstanceId });
    const read = async () => FlaLibraryResultSchema.parse(await browser.read(dir, { kind: 'shelf', action: { type: 'actor-work', anchor, scope: scope() } }));
    const bind = async (characterId: string) => browser.read(dir, { kind: 'shelf', action: { type: 'actor-work-bind', anchor, scope: scope(), characterId, ...selection } });
    active = a;
    expect(await read()).toMatchObject({ kind: 'actor-work', projectName: '甲作品', roles: [{ name: '受伤角色', voices: [{ name: '甲剧声线' }] }, { name: '另一个演员' }] });
    await expect(bind(b.project.characters[0]!.id)).rejects.toThrow();
    active = { ...a, project: { ...a.project, name: 'same-ID unsaved substitute' } };
    await expect(bind(a.project.characters[0]!.id)).rejects.toThrow();
    active = a;
    await expect(browser.read(dir, { kind: 'shelf', action: { type: 'actor-work-bind', anchor, scope: scope(),
      characterId: a.project.characters[0]!.id, jobId: selection.jobId, previewId: randomUUID() } })).rejects.toThrow();
    const hashFile = HashService.prototype.hashFile;
    const late = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, signal, expected) {
      const value = await hashFile.call(this, file, signal, expected);
      if (path.basename(file) === relativePath) active = { ...a, dirty: true };
      return value;
    });
    try { await expect(bind(a.project.characters[0]!.id)).rejects.toThrow(); }
    finally { late.mockRestore(); active = a; }
    expect(await read()).not.toHaveProperty('mapping');
    expect(await bind(a.project.characters[0]!.id)).toMatchObject({ mapping: { status: 'current', role: { name: '受伤角色' } } });
    active = b;
    expect(await read()).toMatchObject({ projectName: '乙作品', roles: [{ name: '原貌角色', voices: [{ name: '乙剧声线' }] }] });
    expect(await read()).not.toHaveProperty('mapping');
    await bind(b.project.characters[0]!.id);
    shelf.close();
    active = { ...b, openInstanceId: 2 };
    const reopened = await read();
    expect(reopened).toMatchObject({ mapping: { status: 'current', role: { name: '原貌角色', voices: [{ name: '乙剧声线' }] } } });
    if (reopened.kind !== 'actor-work' || !reopened.mapping) throw Error('Missing persisted mapping');
    await shelf.setAgentAccess(dir, { level: 4, projectId: a.project.id });
    await expect(shelf.run(dir, { type: 'actor-work', anchor, scope: scope() }, 'agent')).rejects.toThrow();
    await browser.read(dir, { kind: 'shelf', action: { type: 'actor-work-detach', anchor, scope: scope(), id: reopened.mapping.id } });
    expect(await read()).not.toHaveProperty('mapping');
    active = { ...a, openInstanceId: 3 };
    expect(await read()).toMatchObject({ mapping: { status: 'current', role: { name: '受伤角色', voices: [{ name: '甲剧声线' }] } } });
    expect(await shelf.run(dir, { type: 'actor-work', anchor, scope: scope() }, 'agent')).toMatchObject({ mapping: { status: 'current' } });
    const moved = await realpath(dir);
    const folder = path.join(moved, 'relocated');
    await mkdir(folder);
    const destination = path.join(folder, 'renamed.fla');
    await rename(path.join(dir, relativePath), destination);
    const relink = new AssetFolderRelinkService(service, () => active ?? null, undefined, shelf.actorBindings);
    const plan = await relink.plan(scope(), folder);
    if (!plan.ok || !plan.rows[0]?.actorSource || !plan.rows[0].candidates[0]) throw Error('No verified actor');
    const row = plan.rows[0]!;
    const choice = { assetId: row.assetId, candidateId: row.candidates[0]!.id };
    expect(await relink.apply({ ...scope(), token: plan.token, choices: [choice] })).toMatchObject({ rows: [{ status: 'restored' }] });
    const movedVersion = selectedVersions.selectedSourceVersion(await lstat(destination, { bigint: true }));
    const movedRead = () => shelf.run(folder, { type: 'actor-work', anchor: {
      ...anchor, relativePath: 'renamed.fla', sourceVersion: movedVersion }, scope: scope() }, 'director');
    expect(await movedRead()).toMatchObject({ mapping: { status: 'current', characterId: a.project.characters[0]!.id } });
    active = b;
    expect(await movedRead()).not.toHaveProperty('mapping');
    active = { ...a, openInstanceId: 3 };
    const changedFolder = path.join(moved, 'changed');
    await mkdir(changedFolder);
    const changedFile = path.join(changedFolder, path.basename(relativePath));
    await writeFile(changedFile, await twoActors());
    const changedAnchor = { ...anchor, relativePath: path.basename(relativePath),
      sourceVersion: selectedVersions.selectedSourceVersion(await lstat(changedFile, { bigint: true })) };
    const changedReport = await browser.read(changedFolder, { kind: 'shelf', action: { type: 'actor-work', anchor: changedAnchor, scope: scope() } });
    if (changedReport?.kind !== 'actor-work' || !changedReport.mapping) throw Error('Missing candidate prior mapping');
    expect(changedReport).toMatchObject({ relocatedMapping: true, mapping: { status: 'needs-recheck', characterId: a.project.characters[0]!.id } });
    const changedPreview = await browser.read(changedFolder, { kind: 'inspect', ...changedAnchor });
    if (changedPreview?.kind !== 'preview') throw Error('Missing changed archive preview');
    const changedUpdate = await browser.read(changedFolder, { kind: 'shelf', action: { type: 'actor-work-bind', anchor: changedAnchor,
      scope: scope(), characterId: a.project.characters[0]!.id, replaceMapping: changedReport.mapping.id,
      jobId: changedPreview.jobId, previewId: changedPreview.previewId } });
    if (changedUpdate?.kind !== 'actor-work' || !changedUpdate.mapping || !changedUpdate.undoMapping) throw Error('Missing changed archive reversal');
    expect(changedUpdate).not.toHaveProperty('relocatedMapping');
    expect(await browser.read(changedFolder, { kind: 'shelf', action: { type: 'actor-work-detach', anchor: changedAnchor,
      scope: scope(), id: changedUpdate.mapping.id, undoUpdate: changedUpdate.undoMapping } })).toMatchObject({
      relocatedMapping: true, mapping: { status: 'needs-recheck', id: changedReport.mapping.id } });
    // The director can also choose a different actor without consuming the old link.
    const separate = await browser.read(changedFolder, { kind: 'shelf', action: { type: 'actor-work-bind', anchor: changedAnchor,
      scope: scope(), characterId: a.project.characters[1]!.id, jobId: changedPreview.jobId, previewId: changedPreview.previewId } });
    if (separate?.kind !== 'actor-work' || !separate.mapping) throw Error('Missing separate mapping');
    expect(separate.mapping.id).not.toBe(changedReport.mapping.id);
    shelf.close();
    expect(await browser.read(changedFolder, { kind: 'shelf', action: { type: 'actor-work', anchor: changedAnchor,
      scope: scope() } })).toMatchObject({ mapping: { status: 'current', characterId: a.project.characters[1]!.id } });
    expect(await read()).toMatchObject({ mapping: { id: changedReport.mapping.id, characterId: a.project.characters[0]!.id } });
    await browser.read(changedFolder, { kind: 'shelf', action: { type: 'actor-work-detach', anchor: changedAnchor,
      scope: scope(), id: separate.mapping.id } });
    await writeFile(path.join(dir, relativePath), await twoActors());
    expect(await read()).toMatchObject({ mapping: { status: 'needs-recheck' } });
    // A changed source needs a new, selected preview; preserve the exact
    // previous mapping for one deliberate reversal.
    const version = selectedVersions.selectedSourceVersion(await lstat(path.join(dir, relativePath), { bigint: true }));
    const next = { ...anchor, sourceVersion: version };
    const before = await read();
    if (before.kind !== 'actor-work' || !before.mapping) throw Error('Missing original association');
    const change = { type: 'actor-work-bind' as const, anchor: next, scope: scope(), characterId: a.project.characters[0]!.id,
      replaceMapping: before.mapping.id };
    await expect(browser.read(dir, { kind: 'shelf', action: { ...change, ...selection } })).rejects.toThrow();
    const revised = await browser.read(dir, { kind: 'inspect', ...next });
    if (revised?.kind !== 'preview') throw Error('No new inspection');
    const swapped = await browser.read(dir, { kind: 'shelf', action: { ...change, jobId: revised.jobId, previewId: revised.previewId } });
    if (swapped?.kind !== 'actor-work' || !swapped.mapping || !swapped.undoMapping) throw Error('Missing reversal');
    expect(swapped.mapping.status).toBe('current');
    expect(swapped.mapping.sourceDigest).not.toBe(before.mapping.sourceDigest);
    const reversed = await browser.read(dir, { kind: 'shelf', action: { type: 'actor-work-detach', anchor: next,
      scope: scope(), id: swapped.mapping.id, undoUpdate: swapped.undoMapping } });
    expect(reversed).toMatchObject({ mapping: { sourceDigest: before.mapping.sourceDigest, status: 'needs-recheck' } });
    const replacement = await browser.read(dir, { kind: 'shelf', action: { ...change, jobId: revised.jobId, previewId: revised.previewId } });
    if (replacement?.kind !== 'actor-work' || !replacement.mapping || !replacement.undoMapping) throw Error('Missing second reversal');
    await utimes(path.join(dir, relativePath), new Date(), new Date(Date.now() + 10_000));
    const refreshPlan = await relink.plan(scope(), dir);
    if (!refreshPlan.ok) throw Error('Unable to refresh version');
    const refreshRow = refreshPlan.rows.find(row => row.actorSource && row.candidates.some(candidate => candidate.label === relativePath));
    const refreshCandidate = refreshRow?.candidates.find(candidate => candidate.label === relativePath);
    if (!refreshRow || !refreshCandidate) throw Error('Missing exact refresh');
    expect(await relink.apply({ ...scope(), token: refreshPlan.token, choices: [{ assetId: refreshRow.assetId, candidateId: refreshCandidate.id }] }))
      .toMatchObject({ rows: [{ status: 'restored' }] });
    const refreshedAnchor = { ...anchor, sourceVersion: selectedVersions.selectedSourceVersion(await lstat(path.join(dir, relativePath), { bigint: true })) };
    const refreshed = await browser.read(dir, { kind: 'shelf', action: { type: 'actor-work', anchor: refreshedAnchor, scope: scope() } });
    if (refreshed?.kind !== 'actor-work' || !refreshed.mapping) throw Error('Missing refreshed mapping');
    expect(refreshed.mapping.status).toBe('current');
    expect(refreshed).not.toHaveProperty('undoMapping');
    await expect(browser.read(dir, { kind: 'shelf', action: { type: 'actor-work-detach', anchor: refreshedAnchor,
      scope: scope(), id: refreshed.mapping.id, undoUpdate: replacement.undoMapping } })).rejects.toThrow();
    // A packaged FLA member is a single pinned archive container, unlike
    // expanded XFL. Explicit selection pins the member, not a filename guess.
    const packed = new JSZip().file('member.fla', await twoActors());
    await writeFile(path.join(dir, 'packed.zip'), await packed.generateAsync({ type: 'nodebuffer' }));
    const packedPage = await browser.read(dir, { kind: 'search', search: '甲', file: 'packed.zip' });
    if (packedPage?.kind !== 'page' || !packedPage.items[0]) throw Error('Missing packed source');
    const packedItem = packedPage.items[0];
    expect(packedItem.archiveEntry).toBe('member.fla');
    const packedAnchor = { relativePath: packedItem.relativePath, sourceVersion: packedItem.sourceVersion,
      libraryItemName: packedItem.libraryItemName, archiveEntry: packedItem.archiveEntry };
    const packedPreview = await browser.read(dir, { kind: 'inspect', ...packedAnchor });
    if (packedPreview?.kind !== 'preview') throw Error('Missing packed native preview');
    expect(await browser.read(dir, { kind: 'shelf', action: { type: 'actor-work-bind', anchor: packedAnchor,
      scope: scope(), characterId: a.project.characters[0]!.id, jobId: packedPreview.jobId, previewId: packedPreview.previewId } }))
      .toMatchObject({ supportsBinding: true, mapping: { status: 'current' } });
    // A real expanded XFL can be inspected with the existing loader, but
    // actor mapping cannot pretend that its independent members are one pin.
    const expanded = path.join(dir, 'expanded');
    const archive = await JSZip.loadAsync(await twoActors());
    for (const member of Object.values(archive.files)) {
      if (member.dir) continue;
      const file = path.join(expanded, member.name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, await member.async('nodebuffer'));
    }
    const xflPage = await browser.read(dir, { kind: 'search', search: '甲', file: 'expanded/DOMDocument.xml' });
    if (xflPage?.kind !== 'page' || !xflPage.items[0]) throw Error('Missing expanded source');
    const xflItem = xflPage.items[0];
    expect(xflItem.sourceVersion).toMatch(/^xfl:/u);
    const xflAnchor = { relativePath: xflItem.relativePath, sourceVersion: xflItem.sourceVersion,
      libraryItemName: xflItem.libraryItemName, archiveEntry: xflItem.archiveEntry };
    const xflPreview = await browser.read(dir, { kind: 'inspect', ...xflAnchor });
    if (xflPreview?.kind !== 'preview') throw Error('Missing native expanded preview');
    const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
    try {
      const xflQuery = { type: 'actor-work', anchor: xflAnchor, scope: scope() } as const;
      expect(await shelf.run(dir, xflQuery, 'director')).toMatchObject({ supportsBinding: false });
      await expect(browser.read(dir, { kind: 'shelf', action: { type: 'actor-work-bind', anchor: xflAnchor,
        scope: scope(), characterId: a.project.characters[0]!.id, jobId: xflPreview.jobId, previewId: xflPreview.previewId } })).rejects.toThrow(/XFL/u);
      expect(probe.mock.calls.some(([file]) => file === path.join(expanded, 'DOMDocument.xml') || file.startsWith(expanded + path.sep))).toBe(false);
      expect(await shelf.run(dir, xflQuery, 'director')).not.toHaveProperty('mapping');
    } finally { probe.mockRestore(); }
    for (const work of [a,b]) {
      expect(await readFile(path.join(work.root, 'project.json'))).toEqual(work.original);
      expect(await readFile(path.join(work.root, 'assets', 'actor.svg'))).toEqual(work.art);
    }
  } finally { await close(); }
});

it('reports separate discovery, parsing, retained recognition and native trial coverage by source window across reopen', async () => {
  const { dir, browser, shelf, jobs, close } = await rehearsalFixture(3, undefined, async png => Buffer.from(png, 'base64'));
  const availability = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async (file, signal) => {
    signal?.throwIfAborted();
    return ['cloud.fla', 'cloud.zip'].includes(path.basename(file)) ? 'cloud-only' : 'local';
  });
  const index = createDesktopLibraryDirectoryIndex(dir);
  let reopened: ReturnType<typeof createArsenalShelf> | undefined;
  let nextBrowser: ReturnType<typeof createFlaSymbolBrowser> | undefined;
  try {
    for (const file of ['seen.fla', 'unseen.fla', 'cloud.fla'])
      await writeFile(path.join(dir, file), await twoActors());
    await writeFile(path.join(dir, 'broken.fla'), Buffer.from('not a FLA'));
    const select = async (file: string) => {
      const page = await browser.read(dir, { kind: 'search', search: '甲', file });
      if (page?.kind !== 'page' || !page.items[0]) throw Error('Missing fixture source');
      const { relativePath, sourceVersion, libraryItemName } = page.items[0];
      const item = await browser.read(dir, { kind: 'inspect', relativePath, sourceVersion, libraryItemName });
      if (item?.kind !== 'preview') throw Error('Missing native preview');
      const selection = { jobId: item.jobId, previewId: item.previewId };
      const kept = await browser.read(dir, { kind: 'shelf', action: { type: 'keep', ...selection } });
      if (kept?.kind !== 'shelf') throw Error('Missing retained card');
      return { selection, card: kept.items[0]! };
    };
    const trial = await select('trial.fla');
    await browser.read(dir, { kind: 'shelf', action: { type: 'edit', id: trial.card.id,
      expected: { actor: null }, change: { actor: '甲' }, actorReason: '导演手工确认' } });
    expect(await browser.read(dir, { kind: 'rehearse', ...trial.selection, clip: { startFrameIndex: 0, endFrameIndex: 1 } }))
      .toMatchObject({ kind: 'rehearsal', receipt: 'recorded' });
    await select('seen.fla');
    const first = await browser.read(dir, { kind: 'search', search: '' });
    const expected = { unit: 'source-window', discovered: 5, parsed: 3, parseFailed: 1, partial: 0, unavailable: 1,
      visualObserved: 2, recognized: 1, actorTrialRecorded: 1, evidenceUnknown: 1, outsideWindow: 'none',
      evidenceBasis: 'retained-version-records', currentActorVerification: 'not-measured' };
    expect(FlaLibraryResultSchema.parse(first)).toMatchObject({ kind: 'page', coverage: expected });
    expect(await browser.read(dir, { kind: 'search', search: '', cursor: { fileOffset: 0, fileLimit: 1 } }))
      .toMatchObject({ coverage: { discovered: 1, outsideWindow: 'unknown' } });
    // Repeating a symbol page never increases the source window denominator.
    expect(await browser.read(dir, { kind: 'search', search: '', cursor: { fileOffset: 0, fileLimit: 5, offset: 1 } }))
      .toMatchObject({ coverage: expected, scanned: 0 });
    shelf.close();
    reopened = createArsenalShelf(dir);
    nextBrowser = createFlaSymbolBrowser(() => jobs, undefined, index, { shelf: reopened });
    expect(await nextBrowser.read(dir, { kind: 'search', search: '' })).toMatchObject({ coverage: expected });
    const scan = () => searchDesktopLibrary({ name: 'library.search', roots: [dir], scope: 'fla-stage', limit: 100 },
      new AbortController().signal, index, undefined, undefined, source => reopened!.sourceEvidence(source, 'agent'));
    expect(await scan()).toMatchObject({ ok: true, data: { coverage: expected } });
    await reopened.setAgentPreview(dir, false);
    expect(await scan()).toMatchObject({ ok: true, data: { coverage: { visualObserved: 0, recognized: 0, actorTrialRecorded: 0, evidenceUnknown: 5 } } });
    await reopened.setAgentPreview(dir, true);
    await writeFile(path.join(dir, 'trial.fla'), await twoActors());
    expect(await nextBrowser.read(dir, { kind: 'search', search: '' })).toMatchObject({
      coverage: { ...expected, visualObserved: 1, recognized: 0, actorTrialRecorded: 0 } });
    // A whole remote archive may have an unknown number of members;
    // reaching the end of the directory cannot establish complete discovery.
    await writeFile(path.join(dir, 'cloud.zip'), Buffer.from('placeholder'));
    expect(await nextBrowser.read(dir, { kind: 'search', search: '' })).toMatchObject({
      coverage: { discovered: 6, parsed: 3, unavailable: 2, outsideWindow: 'unknown' } });
  } finally { nextBrowser?.close(); reopened?.close(); index.close(); availability.mockRestore(); await close(); }
});

it('records native actor trial success and failure and preserves the old evidence without inheriting it', async () => {
  const { dir, browser, shelf, fail, close } = await rehearsalFixture(3);
  try {
    const search = await browser.read(dir, { kind: 'search', search: '甲' });
    if (search?.kind !== 'page' || !search.items[0]) throw Error('Missing candidate');
    const { relativePath, libraryItemName, sourceVersion, archiveEntry } = search.items[0];
    const anchor = { relativePath, libraryItemName, sourceVersion, archiveEntry };
    const item = await browser.read(dir, { kind: 'inspect', ...anchor });
    if (item?.kind !== 'preview') throw Error('Missing still');
    const selection = { jobId: item.jobId, previewId: item.previewId };
    const play = { kind: 'rehearse', ...selection } as const;
    const report = async (identity = anchor) => FlaLibraryResultSchema.parse(await browser.read(dir, {
      kind: 'shelf', action: { type: 'actor-trials', anchor: identity },
    }));
    expect(await report()).toMatchObject({ kind: 'actor-trials', items: [] });
    expect(await browser.read(dir, { ...play, clip: { startFrameIndex: 0, endFrameIndex: 1 } })).toMatchObject({
      kind: 'rehearsal', receipt: 'recorded' });
    fail(true);
    await expect(browser.read(dir, { ...play, clip: { startFrameIndex: 1, endFrameIndex: 2 } })).rejects.toThrow();
    const saved = await report();
    expect(saved).toMatchObject({ kind: 'actor-trials', items: [
      { outcome: 'render-failed', version: 'current', range: { startFrameIndex: 1, endFrameIndex: 2 } },
      { outcome: 'rendered', version: 'current', range: { startFrameIndex: 0, endFrameIndex: 1 }, fps: 30 },
    ] });
    if (saved.kind !== 'actor-trials') throw Error('Missing trial history');
    expect(await browser.read(dir, { kind: 'shelf', action: { type: 'actor-trial-feedback', anchor,
      id: saved.items[1]!.id, note: '需导演实际看片核对' } })).toMatchObject({ items: [
      expect.anything(), { feedback: [{ note: '需导演实际看片核对', enteredBy: 'director' }] },
    ] });
    shelf.close();
    const reopened = createArsenalShelf(dir);
    try { expect(await reopened.run(dir, { type: 'actor-trials', anchor }, 'director')).toMatchObject({ items: [
      { outcome: 'render-failed' }, { outcome: 'rendered', feedback: [{ note: '需导演实际看片核对' }] },
    ] }); } finally { reopened.close(); }
    await writeFile(path.join(dir, relativePath), await twoActors());
    const refreshed = await browser.read(dir, { kind: 'search', search: '甲' });
    if (refreshed?.kind !== 'page' || !refreshed.items[0]) throw Error('Missing new candidate');
    expect(await report({ ...anchor, sourceVersion: refreshed.items[0].sourceVersion })).toMatchObject({ items: [
      { version: 'needs-recheck', outcome: 'render-failed' }, { version: 'needs-recheck', outcome: 'rendered' },
    ] });
    await expect(shelf.run(dir, { type: 'actor-trial-feedback', anchor, id: saved.items[0]!.id, note: '未经复验' }, 'director')).rejects.toThrow();
    await rm(path.join(dir, relativePath));
    expect(await report()).toMatchObject({ items: [
      { version: 'needs-recheck', outcome: 'render-failed' }, { version: 'needs-recheck', outcome: 'rendered' },
    ] });
    await expect(shelf.run(dir, { type: 'actor-trial-feedback', anchor, id: saved.items[0]!.id, note: '来源缺失' }, 'director')).rejects.toThrow();
    // A missing source can expose only the permitted historical receipt;
    // a symlink must never be treated as merely absent.
    if (process.platform !== 'win32') {
      await writeFile(path.join(dir, 'other.fla'), await twoActors());
      await symlink(path.join(dir, 'other.fla'), path.join(dir, relativePath));
      await expect(report()).rejects.toThrow();
      await rm(path.join(dir, relativePath));
    }
    await shelf.setAgentPreview(dir, false);
    await expect(shelf.run(dir, { type: 'actor-trials', anchor }, 'agent')).rejects.toThrow();
  } finally { await close(); }
});

it('pins the original FLA for assistant handoff while preserving the repaired preview for adoption', async () => {
  const { dir, browser, close } = await rehearsalFixture(3);
  try {
    // A legacy export declares an extra 54 bytes for the ZIP directory.
    // The existing importer fixes only this length in its private copy.
    const file = path.join(dir, 'trial.fla');
    const bytes = await readFile(file);
    const normalized = createHash('sha256').update(bytes).digest('hex');
    bytes.writeUInt32LE(bytes.readUInt32LE(bytes.length - 10) + 54, bytes.length - 10);
    await writeFile(file, bytes);
    const expectedDigest = createHash('sha256').update(bytes).digest('hex');
    const search = await browser.read(dir, { kind: 'search', search: '甲' });
    if (search?.kind !== 'page' || !search.items[0]) throw Error('Missing recovered candidate');
    const { relativePath, libraryItemName, sourceVersion } = search.items[0];
    const inspect = { kind: 'inspect' as const, relativePath, libraryItemName, sourceVersion };
    await expect(browser.read(dir, { ...inspect, expectedDigest: normalized })).rejects.toThrow('来源已更新');
    const item = await browser.read(dir, { ...inspect, expectedDigest });
    if (item?.kind !== 'preview') throw Error('Missing recovered preview');
    const { jobId, previewId } = item;
    expect(await browser.read(dir, { kind: 'prepare', jobId, previewId, mode: 'snapshot' }))
      .toMatchObject({ kind: 'ready', prepared: { source: { sha256: normalized } } });
    expect(await readFile(file)).toEqual(bytes);
  } finally { await close(); }
}, 15_000);

it('withholds an exact handoff rehearsal when its grant is revoked during native frame rendering', async () => {
  const { dir, jobs, shelf, pause, pending, resume, close } = await rehearsalFixture(3);
  const browser = createFlaSymbolBrowser(() => jobs, undefined, undefined, { shelf, shrink: bytes => Buffer.from(bytes).toString('base64') });
  try {
    const search = await browser.read(dir, { kind: 'search', search: '甲' });
    if (search?.kind !== 'page' || !search.items[0]) throw Error('Missing exact source');
    const { relativePath, libraryItemName, sourceVersion } = search.items[0];
    const expectedDigest = createHash('sha256').update(await readFile(path.join(dir, relativePath))).digest('hex');
    const item = await browser.read(dir, { kind: 'inspect', relativePath, libraryItemName, sourceVersion, expectedDigest });
    if (item?.kind !== 'preview') throw Error('Missing exact preview');
    pause(true);
    const running = browser.read(dir, { kind: 'rehearse', jobId: item.jobId, previewId: item.previewId })
      .then(value => ({ value }), error => ({ error: String(error) }));
    await vi.waitFor(() => expect(pending()).toBe(true));
    await shelf.setAgentPreview(dir, false);
    resume();
    expect(await running).toEqual({ error: expect.stringContaining('SOURCE_CHANGED_OR_RESTRICTED') });
    await shelf.setAgentPreview(dir, true);
    expect(await shelf.run(dir, { type: 'actor-trials', anchor: { relativePath, sourceVersion, libraryItemName } }, 'director')).toMatchObject({ items: [] });
    // A stable-metadata in-place rewrite still must fail before a new native
    // frame operation can use the old cached inspection source.
    const file = path.join(dir, relativePath), bytes = await readFile(file), changed = Buffer.from(bytes);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    expect(createHash('sha256').update(changed).digest('hex')).not.toBe(expectedDigest);
    const metadata = vi.spyOn(selectedVersions, 'selectedSourceVersion').mockReturnValue(sourceVersion);
    const asyncPin = vi.spyOn(selectedVersions, 'matchesSelectedSource').mockResolvedValue(true);
    const syncPin = vi.spyOn(selectedVersions, 'matchesSelectedSourceSync').mockReturnValue(true);
    const changeFrame = vi.spyOn(jobs, 'changeSymbolFrame');
    try {
      await writeFile(file, changed);
      await expect(browser.read(dir, { kind: 'frame', jobId: item.jobId, previewId: item.previewId, frameIndex: 1 }))
        .rejects.toThrow('SOURCE_CHANGED_OR_RESTRICTED');
      expect(changeFrame).not.toHaveBeenCalled();
    } finally { metadata.mockRestore(); asyncPin.mockRestore(); syncPin.mockRestore(); changeFrame.mockRestore(); }
  } finally { resume(); browser.close(); await close(); }
}, 15_000);


it('lists and auditions loose media in the chosen folder without returning a root or desktop commands', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arsenal-loose-media-'));
  const index = createDesktopLibraryDirectoryIndex();
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index);
  try {
    const tone = await readFile('tests/fixtures/assets/熊猫 声音.wav');
    await writeFile(path.join(root, '手鼓.wav'), tone);
    await writeFile(path.join(root, '手鼓.mov'), 'downloading');
    await writeFile(path.join(root, '无关.png'), 'private');
    const search = await browser.read(root, FlaLibraryOperationSchema.parse({ kind: 'media', search: '手鼓' }));
    const page = FlaLibraryResultSchema.parse(search);
    expect(page).toMatchObject({ kind: 'media', items: [{ relativePath: '手鼓.mov', kind: 'video' },
      { relativePath: '手鼓.wav', kind: 'audio' }], next: null });
    if (page.kind !== 'media') throw Error('expected media');
    expect(JSON.stringify(page)).not.toContain(root);
    const { relativePath, sourceVersion } = page.items[1]!;
    const listen = { kind: 'media-preview' as const, relativePath, sourceVersion };
    const sound = FlaLibraryResultSchema.parse(await browser.read(root, listen));
    expect(sound).toMatchObject({ kind: 'media-preview', audioBase64: tone.toString('base64'), mimeType: 'audio/wav' });
    expect(sound).not.toHaveProperty('root');
    expect(sound).not.toHaveProperty('nextCommand');
    await writeFile(path.join(root, relativePath), 'changed');
    await expect(browser.read(root, listen)).rejects.toThrow(/变化|重新/);
  } finally { browser.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('reuses one guarded inspection for repeated board frames, keeps order and publishes before the slow frame', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-board-repeat-'));
  const source = path.join(dir, 'actors.fla');
  const service = inspector();
  const parses = vi.spyOn(service, 'inspectSource');
  const firstBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const secondBytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 128) });
  let visibleBeforeSlow: string | undefined;
  const rasterize = vi.fn(async () => ({ pngBytes: firstBytes, width: 3, height: 3, pixelCount: 9 }))
    .mockResolvedValueOnce({ pngBytes: firstBytes, width: 3, height: 3, pixelCount: 9 })
    .mockImplementationOnce(async () => {
      const board = (await readdir(dir)).find(name => name.startsWith('panda-board-'))!;
      visibleBeforeSlow = await readFile(path.join(dir, board, 'index.html'), 'utf8');
      return { pngBytes: secondBytes, width: 3, height: 3, pixelCount: 9 };
    });
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } },
    rasterizer: { rasterize, cancel: () => false, close: () => undefined },
  });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots);
  const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const close = await startDesktopAutomation({
    ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
    userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0',
    getWindow: () => null, flaInspection: jobs, libraryShelf: shelf,
  });
  try {
    const raw = await JSZip.loadAsync(await twoActors());
    const tile = await raw.file('LIBRARY/乙/背面.xml')!.async('string');
    raw.file('LIBRARY/乙/背面.xml', tile.replaceAll('<DOMFrame index="0"', '<DOMFrame index="0" duration="3"'));
    await writeFile(source, await raw.generateAsync({ type: 'nodebuffer' }));
    const descriptor = path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(descriptor);
    const search = await run('library.search', { roots: [dir], scope: 'fla-stage', search: '乙 背面' });
    const params = search.data.candidates[0].nextCommand.params;
    const base = ['scripts/panda-live.cjs', '--session-file', descriptor, '--image-dir', dir, 'library.board'];
    const input = { progress: true, keep: true, candidates: [params, params, { ...params, frameIndex: 1 },
      { ...params, frameIndex: 1 }, { ...params, frameIndex: 99 }] };
    // Reproduce a Windows reader temporarily holding the existing page even
    // on hosts where reading an open file normally permits atomic replacement.
    const probe = path.join(dir, 'board-reader-lock.cjs');
    const lockLog = path.join(dir, 'board-reader-lock.log');
    await writeFile(probe, `
      const fs = require('node:fs/promises');
      const rename = fs.rename;
      let blocked = 0;
      fs.rename = async (source, destination) => {
        if (destination.endsWith('index.html') &&
            (await fs.readFile(source, 'utf8')).includes('src="01.png"') &&
            (blocked < 3 || process.env.PANDA_TEST_PERSISTENT_BOARD_LOCK === '1')) {
          blocked++;
          await fs.appendFile(${JSON.stringify(lockLog)}, 'EPERM\\n');
          throw Object.assign(Error('Reader temporarily holds the previous page'), { code: 'EPERM' });
        }
        return rename(source, destination);
      };
    `);
    const startedAt = performance.now();
    const running = promisify(execFile)(process.execPath, ['--require', probe, ...base, JSON.stringify(input)]).catch((error: { stdout: string }) => error);
    const firstPublishedMs = await vi.waitFor(async () => {
      const folder = (await readdir(dir)).find(name => name.startsWith('panda-board-'));
      expect(folder).toBeTruthy();
      expect(await readFile(path.join(dir, folder!, 'index.html'), 'utf8')).toContain('src="01.png"');
      return Math.round(performance.now() - startedAt);
    }, { interval: 10, timeout: 10000 });
    const cli = await running;
    if (process.env.PANDA_A07_PROFILE === '1') console.info('A07 fixture first visible card ms:', firstPublishedMs, 'parses:', parses.mock.calls.length);
    const result = JSON.parse(cli.stdout).data;
    expect(result.items).toMatchObject([
      { number: '01', status: 'completed', selectedFrameIndex: 0 },
      { number: '02', status: 'completed', selectedFrameIndex: 0 },
      { number: '03', status: 'completed', selectedFrameIndex: 1 },
      { number: '04', status: 'completed', selectedFrameIndex: 1 },
      { number: '05', status: 'failed' },
    ]);
    expect(await readFile(lockLog, 'utf8')).toBe('EPERM\n'.repeat(3));
    expect(parses).toHaveBeenCalledTimes(1);
    expect(rasterize).toHaveBeenCalledTimes(2);
    expect(visibleBeforeSlow).toContain('src="01.png"');
    expect(visibleBeforeSlow).toContain('src="02.png"');
    expect(visibleBeforeSlow).not.toContain('src="03.png"');
    expect(result.items).toMatchObject([
      {}, { reusedInspection: true, reusedPreview: true }, { reusedInspection: true, reusedPreview: false },
      { reusedInspection: true, reusedPreview: true }, {},
    ]);
    expect(await readFile(result.items[0].imagePath)).toEqual(Buffer.from(firstBytes));
    expect(await readFile(result.items[1].imagePath)).toEqual(Buffer.from(firstBytes));
    expect(await readFile(result.items[2].imagePath)).toEqual(Buffer.from(secondBytes));
    expect(await readFile(result.items[3].imagePath)).toEqual(Buffer.from(secondBytes));
    expect(result.items[0].shelfId).toBe(result.items[1].shelfId);
    expect(result.items[2].shelfId).toBe(result.items[3].shelfId);
    expect(result.items[0].shelfId).not.toBe(result.items[2].shelfId);
    expect(JSON.parse(await readFile(result.remainingPath, 'utf8')).candidates).toEqual([input.candidates[4]]);

    // If the lock outlasts the retry budget, retain the previous complete
    // page and the already-published recovery receipt, not a half-written file.
    const lockedOutput = await mkdtemp(path.join(dir, 'held-output-'));
    const locked = await promisify(execFile)(process.execPath, ['--require', probe, 'scripts/panda-live.cjs',
      '--session-file', descriptor, '--image-dir', lockedOutput, 'library.board',
      JSON.stringify({ progress: true, candidates: [params] })], {
      env: { ...process.env, PANDA_TEST_PERSISTENT_BOARD_LOCK: '1' }, timeout: 10_000,
    }).catch((error: { stdout: string }) => error);
    expect(JSON.parse(locked.stdout)).toMatchObject({ ok: false, code: 'CLI_ERROR' });
    const lockedBoard = path.join(lockedOutput, (await readdir(lockedOutput)).find(name => name.startsWith('panda-board-'))!);
    const lockedHtml = await readFile(path.join(lockedBoard, 'index.html'), 'utf8');
    expect(lockedHtml).toContain('待预览');
    expect(lockedHtml).not.toContain('src="01.png"');
    expect(lockedHtml).toContain('</main></html>');
    expect(JSON.parse(await readFile(path.join(lockedBoard, 'remaining.json'), 'utf8'))).toMatchObject({
      candidates: [], checkpointItems: [{ number: '01', status: 'completed', imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) }],
    });
    expect(await readdir(lockedBoard)).not.toEqual(expect.arrayContaining([expect.stringMatching(/\.tmp$/u)]));

    // Revoke while the second frame is being rendered. Its bytes may be
    // prepared internally, but Main must not return them to the board CLI.
    rasterize.mockReset().mockResolvedValueOnce({ pngBytes: firstBytes, width: 3, height: 3, pixelCount: 9 })
      .mockImplementationOnce(async () => {
        await shelf.setAgentPreview(dir, false);
        return { pngBytes: secondBytes, width: 3, height: 3, pixelCount: 9 };
      });
    const revoked = await promisify(execFile)(process.execPath, [...base, JSON.stringify({ candidates: [params, { ...params, frameIndex: 1 }] })])
      .catch((error: { stdout: string }) => error);
    const denied = JSON.parse(revoked.stdout).data;
    expect(denied.items).toMatchObject([{ status: 'completed' }, { status: 'failed', reason: 'AGENT_PREVIEW_DISABLED' }]);
    expect(denied.items[1]).not.toHaveProperty('imagePath');
    await shelf.setAgentPreview(dir, true);

    // Same pathname, different source bytes. A reused parser cannot satisfy
    // a request pinned to the old metadata/digest.
    rasterize.mockReset().mockImplementationOnce(async () => {
      await writeFile(source, 'changed');
      return { pngBytes: firstBytes, width: 3, height: 3, pixelCount: 9 };
    });
    const changed = await promisify(execFile)(process.execPath, [...base, JSON.stringify({ progress: true, candidates: [params, params] })])
      .catch((error: { stdout: string }) => error);
    const stale = JSON.parse(changed.stdout).data;
    expect(stale.items[1]).toMatchObject({ status: 'failed' });
    expect(stale.items[1]).not.toHaveProperty('imagePath');
  } finally {
    close(); shelf.close(); await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('pins only the next independent board source while a native preview is still running', async () => {
  const { HashService } = await import('../../src/main/services/HashService');
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-board-overlap-')));
  const firstSource = path.join(dir, 'first.fla'), secondSource = path.join(dir, 'second.fla');
  const service = inspector();
  const parses = vi.spyOn(service, 'inspectSource');
  const bytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let firstComplete = false, attemptedSecondBeforeFirstComplete = false;
  const hash = HashService.prototype.hashFile;
  const hashes = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: InstanceType<typeof HashService>, file, ...args) {
    const result = await hash.call(this, file, ...args);
    if (file === secondSource && !firstComplete && parses.mock.calls.length === 1) {
      attemptedSecondBeforeFirstComplete = true;
      expect(parses).toHaveBeenCalledTimes(1);
      release();
    }
    return result;
  });
  const rasterize = vi.fn(async () => ({ pngBytes: bytes, width: 3, height: 3, pixelCount: 9 }))
    .mockImplementationOnce(async () => {
      await gate;
      firstComplete = true;
      return { pngBytes: bytes, width: 3, height: 3, pixelCount: 9 };
    });
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    } },
    rasterizer: { rasterize, cancel: () => false, close: () => undefined },
  });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots);
  const close = await startDesktopAutomation({
    ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
    userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0',
    getWindow: () => null, flaInspection: jobs,
  });
  try {
    const raw = await twoActors();
    await Promise.all([writeFile(firstSource, raw), writeFile(secondSource, raw)]);
    const descriptor = path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(descriptor);
    const search = await run('library.search', { roots: [dir], scope: 'fla-stage', search: '乙 背面' });
    const candidates = search.data.candidates.map((item: { nextCommand: { params: unknown } }) => item.nextCommand.params);
    const cli = await promisify(execFile)(process.execPath, ['scripts/panda-live.cjs', '--session-file', descriptor,
      '--image-dir', dir, 'library.board', JSON.stringify({ candidates, progress: true })], { timeout: 15000 });
    const board = JSON.parse(cli.stdout).data;
    expect(attemptedSecondBeforeFirstComplete).toBe(true);
    expect(parses).toHaveBeenCalledTimes(2);
    expect(board.items).toMatchObject([{ number: '01', status: 'completed' }, { number: '02', status: 'completed' }]);
  } finally {
    release(); hashes.mockRestore(); close(); await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(['release', 'revoke', 'replace'] as const)(
  'board retries only the native busy refusal with the same pinned candidate (%s)', async outcome => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-board-native-busy-')));
    const source = path.join(dir, 'actors.fla'), independentSource = path.join(dir, 'independent.fla');
    const service = inspector();
    const bytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
    const snapshots = new FlaStaticSnapshotRenderSession({
      sourceLookup: { getSource: id => {
        const session = service.getSession(id);
        return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
      } },
      rasterizer: { rasterize: async () => ({ pngBytes: bytes, width: 3, height: 3, pixelCount: 9 }),
        cancel: () => false, close: () => undefined },
    });
    const jobs = createDesktopFlaInspectionJobs(service, snapshots);
    const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
    const close = await startDesktopAutomation({
      ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
      userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0',
      getWindow: () => null, flaInspection: jobs, libraryShelf: shelf,
    });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const inspect = service.inspectSource.bind(service);
    const parses = vi.spyOn(service, 'inspectSource').mockImplementation(async (...args) => {
      if (args[0] === independentSource) await blocked;
      return inspect(...args);
    });
    const start = jobs.start.bind(jobs);
    let independentId: string | undefined;
    let firstBusy: { version?: string; id?: string } | undefined;
    let retried: { version?: string; id?: string } | undefined;
    let handling: Promise<void> | undefined;
    const starts = vi.spyOn(jobs, 'start').mockImplementation((...args) => {
      const result = start(...args);
      if (!result.ok && result.code === 'UNAVAILABLE' && result.message === 'Another desktop FLA inspection is running.' && independentId) {
        firstBusy ??= { version: args[1], id: args[3] };
        handling ??= (async () => {
          if (outcome === 'revoke') await shelf.setAgentPreview(dir, false);
          if (outcome === 'replace') await writeFile(source, 'changed edition');
          release();
        })();
      } else if (firstBusy && result.ok && args[3]) retried = { version: args[1], id: args[3] };
      return result;
    });
    const status = jobs.symbolStatus.bind(jobs);
    vi.spyOn(jobs, 'symbolStatus').mockImplementation(id => {
      const result = status(id);
      if (!independentId && result.ok && result.data.status === 'completed') {
        const independent = start(independentSource);
        if (independent.ok) independentId = String(independent.data.jobId);
      }
      return result;
    });
    try {
      const raw = await JSZip.loadAsync(await twoActors());
      const tile = await raw.file('LIBRARY/乙/背面.xml')!.async('string');
      raw.file('LIBRARY/乙/背面.xml', tile.replaceAll('<DOMFrame index="0"', '<DOMFrame index="0" duration="3"'));
      await writeFile(source, await raw.generateAsync({ type: 'nodebuffer' }));
      await writeFile(independentSource, await twoActors());
      const descriptor = path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
      const run = await desktopAutomationSocket(descriptor);
      const search = await run('library.search', { roots: [dir], file: 'actors.fla', scope: 'fla-stage', search: '乙 背面' });
      const params = search.data.candidates[0].nextCommand.params;
      const input = { progress: true, candidates: [params, { ...params, frameIndex: 1 }] };
      const result = await promisify(execFile)(process.execPath, ['scripts/panda-live.cjs', '--session-file', descriptor,
        '--image-dir', dir, 'library.board', JSON.stringify(input)], { timeout: 20000 })
        .catch((error: { stdout: string }) => error);
      const board = JSON.parse(result.stdout).data;
      await handling;
      expect(independentId).toBeTruthy();
      expect(firstBusy).toMatchObject({ version: expect.stringMatching(/:sha256:[0-9a-f]{64}$/u), id: expect.any(String) });
      expect(board.items[0]).toMatchObject({ number: '01', status: 'completed', selectedFrameIndex: 0 });
      expect(await readFile(board.items[0].imagePath)).toEqual(Buffer.from(bytes));
      expect(jobs.status(independentId!, 0, 1)).toMatchObject({ ok: true, data: { status: 'completed' } });
      if (outcome === 'release') {
        expect(retried).toEqual(firstBusy);
        expect(board.items[1]).toMatchObject({ number: '02', status: 'completed', selectedFrameIndex: 1, reusedInspection: true });
        expect(parses.mock.calls.map(([file]) => path.basename(file))).toEqual(['actors.fla', 'independent.fla']);
      } else {
        expect(retried).toBeUndefined();
        expect(board.items[1]).toMatchObject({ number: '02', status: 'failed',
          reason: outcome === 'revoke' ? 'AGENT_PREVIEW_DISABLED' : 'SOURCE_CHANGED' });
        expect(board.items[1]).not.toHaveProperty('imagePath');
        expect(JSON.parse(await readFile(board.remainingPath, 'utf8')).resume[0])
          .toMatchObject({ id: firstBusy!.id, sourceVersion: firstBusy!.version });
        expect(starts.mock.calls.filter(args => args[3] === firstBusy!.id)).toHaveLength(1);
      }
    } finally {
      release(); await handling; close(); shelf.close(); await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

it('estimates explicit scoped census candidates, pauses only over-budget roots, and resumes exact remaining cards across Main reopen', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-scoped-census-')));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b'), alias = path.join(dir, 'alias');
  const bytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const open = async () => {
    const service = inspector();
    const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup: { getSource: id => {
      const entry = service.getSession(id);
      return entry?.sourceBytes ? { bytes: entry.sourceBytes, ...entry.ir.source } : null;
    } }, rasterizer: { rasterize: async () => ({ pngBytes: bytes, width: 3, height: 3, pixelCount: 9 }), cancel: () => false, close: () => undefined } });
    const jobs = createDesktopFlaInspectionJobs(service, snapshots);
    const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
    const close = await startDesktopAutomation({ ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
      userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null, flaInspection: jobs, libraryShelf: shelf });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    return { service, shelf, close, run: await desktopAutomationSocket(path.join(dir, descriptor)) };
  };
  let session: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(a); await mkdir(b);
    await symlink(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const original = await twoActors();
    await writeFile(path.join(a, 'one.fla'), original);
    await writeFile(path.join(b, 'two.fla'), original);
    session = await open();
    const search = async (root: string, file: string) => (await session!.run('library.search', { roots: [root], file,
      scope: 'fla-stage', search: '乙 背面' })).data.candidates[0].nextCommand.params;
    const first = await search(a, 'one.fla'), second = await search(b, 'two.fla');
    const candidates = [first, { ...first, root: alias, libraryItemName: '甲/背面' }, second];
    const budget = [{ root: a, limit: 1 }, { root: b, limit: 1 }];
    const batchId = randomUUID();
    const queue = (action: object) => session!.run('library.inspect.queue', { action });
    const status = async () => (await queue({ type: 'status', batchId })).data.batches[0];
    const inspect = vi.spyOn(session.service, 'inspectSource');
    expect(await queue({ type: 'estimate', candidates })).toMatchObject({ data: { selected: 3, estimatedExternalFee: 0,
      estimatedDurationMs: null, sources: [{ root: a, selected: 2 }, { root: b, selected: 1 }] } });
    expect(inspect).not.toHaveBeenCalled();
    await expect(queue({ type: 'submit', batchId, retain: true, candidates, budgets: [...budget, { root: alias, limit: 1 }] })).rejects.toThrow(/one budget/u);
    const submit = { type: 'submit', batchId, retain: true, candidates, budgets: budget };
    expect(await queue(submit)).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await status()).toMatchObject({ status: 'budget-paused', completed: 2, pending: 1,
      budgets: [{ root: a, limit: 1, admitted: 1, waiting: 1 }, { root: b, limit: 1, admitted: 1, waiting: 0 }] }), { timeout: 10_000 });
    expect(inspect.mock.calls.map(([file]) => path.basename(file))).toEqual(['one.fla', 'two.fla']);
    const before = await status();
    session.close(); session = await open();
    const reopened = vi.spyOn(session.service, 'inspectSource');
    expect(await status()).toMatchObject({ status: 'stopped', completed: 2, pending: 1 });
    expect(await queue({ type: 'set-budget', batchId, root: alias, limit: 2 })).toMatchObject({ ok: true, data: { batch: { status: 'stopped' } } });
    expect(await queue({ type: 'set-budget', batchId, root: a, limit: 2 })).toMatchObject({ ok: true });
    expect(await queue(submit)).toMatchObject({ ok: true });
    expect(reopened).not.toHaveBeenCalled();
    await queue({ type: 'resume', batchId });
    await vi.waitFor(async () => expect(await status()).toMatchObject({ status: 'completed', completed: 3, pending: 0,
      budgets: [{ root: a, limit: 2, admitted: 2, waiting: 0 }, { root: b, limit: 1, admitted: 1, waiting: 0 }] }), { timeout: 10_000 });
    expect(reopened.mock.calls.map(([file]) => path.basename(file))).toEqual(['one.fla']);
    const after = await status();
    expect(after.items[0].shelfId).toBe(before.items[0].shelfId);
    expect(after.items[2].shelfId).toBe(before.items[2].shelfId);
    // A retargeted alias must not top up another selected group's budget.
    const crossId = randomUUID(), budgetAlias = path.join(dir, 'budget-alias');
    await symlink(a, budgetAlias, process.platform === 'win32' ? 'junction' : 'dir');
    await queue({ type: 'submit', batchId: crossId, retain: true,
      candidates: [{ ...first, root: alias }, second], budgets: [{ root: budgetAlias, limit: 0 }, { root: b, limit: 0 }] });
    await rm(alias); await rm(budgetAlias);
    await symlink(b, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(b, budgetAlias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const root of [alias, budgetAlias])
      await expect(queue({ type: 'set-budget', batchId: crossId, root, limit: 1 })).rejects.toThrow(/existing selected source/u);
    expect((await queue({ type: 'status', batchId: crossId })).data.batches[0]).toMatchObject({
      status: 'budget-paused', completed: 0, pending: 2,
      budgets: [{ limit: 0, admitted: 0 }, { limit: 0, admitted: 0 }] });
    expect(reopened).toHaveBeenCalledTimes(1);
    await rm(alias);
    await symlink(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await queue({ type: 'cancel', batchId: crossId });
    // The pinned source group must not follow an alias into a different
    // source after estimate/submit, even when that alias is topped up.
    const redirectedId = randomUUID();
    await queue({ type: 'submit', batchId: redirectedId, retain: true,
      candidates: [{ ...first, root: alias }], budgets: [{ root: alias, limit: 0 }] });
    await rm(alias);
    await symlink(b, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(queue({ type: 'set-budget', batchId: redirectedId, root: alias, limit: 1 })).rejects.toThrow(/existing selected source/u);
    await queue({ type: 'set-budget', batchId: redirectedId, root: a, limit: 1 });
    await vi.waitFor(async () => expect((await queue({ type: 'status', batchId: redirectedId })).data.batches[0]).toMatchObject({
      status: 'failed', items: [{ reason: 'SOURCE_CHANGED' }] }), { timeout: 10_000 });
    expect(reopened).toHaveBeenCalledTimes(1);
    await rm(alias);
    await symlink(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await queue({ type: 'resume', batchId: redirectedId });
    await vi.waitFor(async () => expect((await queue({ type: 'status', batchId: redirectedId })).data.batches[0]).toMatchObject({
      status: 'completed', budgets: [{ limit: 1, admitted: 1, waiting: 0 }] }), { timeout: 10_000 });
    expect(reopened).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(a, 'one.fla'))).toEqual(original);
    expect(await readFile(path.join(b, 'two.fla'))).toEqual(original);
  } finally { session?.close(); await rm(dir, { recursive: true, force: true }); }
});

it('discovers bounded survey by requirement without rendering, then resumes per-source quotas', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-scoped-census-')));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b'), alias = path.join(dir, 'alias');
  const bytes = encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) });
  const open = async () => {
    const service = inspector();
    const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup: { getSource: id => {
      const entry = service.getSession(id);
      return entry?.sourceBytes ? { bytes: entry.sourceBytes, ...entry.ir.source } : null;
    } }, rasterizer: { rasterize: async () => ({ pngBytes: bytes, width: 3, height: 3, pixelCount: 9 }), cancel: () => false, close: () => undefined } });
    const jobs = createDesktopFlaInspectionJobs(service, snapshots);
    const shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
    const close = await startDesktopAutomation({ ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
      userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null, flaInspection: jobs, libraryShelf: shelf });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    return { service, shelf, close, run: await desktopAutomationSocket(path.join(dir, descriptor)) };
  };
  let session: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(a); await mkdir(b);
    await symlink(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const original = await twoActors();
    await writeFile(path.join(a, 'one.fla'), original);
    await writeFile(path.join(a, 'outside.fla'), original);
    await writeFile(path.join(b, 'two.fla'), original);
    session = await open();
    const queue = (action: object) => session!.run('library.inspect.queue', { action });
    const survey = { sources: [{ root: a, fileLimit: 1, limit: 0 }, { root: b, fileLimit: 1, limit: 1 }],
      requirements: ['乙 背面', 'nonexistent'] };
    const batchId = randomUUID();
    const status = async () => (await queue({ type: 'status', batchId })).data.batches[0];
    const inspect = vi.spyOn(session.service, 'inspectSource');
    expect(await queue({ type: 'survey-estimate', survey })).toMatchObject({ data: { selected: 2, survey: {
      discovered: 2, outsideWindow: 'unknown', missing: 'unknown', estimatedDurationMs: null,
      requirements: [{ status: 'name-observed' }, { status: 'unknown' }],
      sources: [{ root: a, nextFileOffset: 1, outsideWindow: 'unknown' }, { root: b, outsideWindow: 'none' }],
    } } });
    expect(await queue({ type: 'survey-estimate', survey: { ...survey, requirements: ['乙 背面', '甲 背面'] } }))
      .toMatchObject({ data: { survey: { requirementCandidates: [
        { requirement: '乙 背面', candidate: { libraryItemName: '乙/背面', expectedSource: expect.any(String) } },
        { requirement: '甲 背面', candidate: { libraryItemName: '甲/背面', expectedSource: expect.any(String) } },
      ] } } });
    expect(inspect).not.toHaveBeenCalled();
    const submit = { type: 'survey-submit', survey, batchId, retain: true };
    expect(await queue(submit)).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await status()).toMatchObject({ status: 'budget-paused', completed: 1, pending: 1,
      budgets: [{ limit: 0, admitted: 0, waiting: 1 }, { limit: 1, admitted: 1, waiting: 0 }] }), { timeout: 10_000 });
    expect(inspect.mock.calls.map(([file]) => path.basename(file))).toEqual(['two.fla']);
    const before = await status();
    session.close(); session = await open();
    const reopened = vi.spyOn(session.service, 'inspectSource');
    expect(await queue(submit)).toMatchObject({ data: { batch: { status: 'stopped', completed: 1 } } });
    const changed = await JSZip.loadAsync(original);
    changed.file('survey-revision.txt', 'new revision');
    const revised = await changed.generateAsync({ type: 'nodebuffer' });
    await writeFile(path.join(a, 'one.fla'), revised);
    expect(await queue({ type: 'survey-refresh', batchId, retain: true })).toMatchObject({ data: { batch: {
      status: 'stopped', completed: 1, pending: 1,
      budgets: [{ limit: 0, admitted: 0 }, { limit: 1, admitted: 1 }],
    } } });
    expect(reopened).not.toHaveBeenCalled();
    await queue({ type: 'set-budget', batchId, root: a, limit: 1 });
    await queue({ type: 'resume', batchId });
    await vi.waitFor(async () => expect(await status()).toMatchObject({ status: 'completed', completed: 2, pending: 0,
      budgets: [{ limit: 1, admitted: 1, waiting: 0 }, { limit: 1, admitted: 1, waiting: 0 }] }), { timeout: 10_000 });
    expect(reopened).toHaveBeenCalledTimes(1);
    expect((await status()).items[1].shelfId).toBe(before.items[1].shelfId);
    expect(await queue({ type: 'survey-estimate', survey })).toMatchObject({ data: { survey: {
      measuredInspectionSamples: 2, estimatedDurationMs: expect.any(Number),
    } } });
    // Refresh a completed survey after the same symbol changes version
    // and a newly discovered representative enters its original window.
    const final = await status();
    await writeFile(path.join(b, 'two.fla'), revised);
    await writeFile(path.join(a, '000.fla'), original);
    const refresh = await queue({ type: 'survey-refresh', batchId, retain: true });
    expect(refresh).toMatchObject({ data: { batch: { status: 'completed', completed: 2,
      survey: { recheck: [
        { reason: 'new-candidate', candidate: { root: a, relativePath: '000.fla', expectedSource: expect.any(String), libraryItemName: '乙/背面' } },
        { reason: 'changed-version', previousItemId: final.items[1].id, candidate: { root: b, relativePath: 'two.fla', expectedSource: expect.any(String), libraryItemName: '乙/背面' } },
      ], requirementCandidates: [{ requirement: '乙 背面', candidate: { relativePath: '000.fla' } }] },
      budgets: [{ admitted: 1, limit: 1 }, { admitted: 1, limit: 1 }],
    } } });
    // Historical cards remain intact, actionable recheck candidates persist
    // across reopen, and no automatic inspection/debit happens.
    expect((await status()).items.map((item: { shelfId: string }) => item.shelfId)).toEqual(final.items.map((item: { shelfId: string }) => item.shelfId));
    expect(reopened).toHaveBeenCalledTimes(1);
    const rechecks = (await status()).survey.recheck.map((row: { candidate: object }) => row.candidate);
    session.close(); session = await open();
    const newest = vi.spyOn(session.service, 'inspectSource');
    expect((await status()).survey.recheck.map((row: { candidate: object }) => row.candidate)).toEqual(rechecks);
    const revisedBatch = randomUUID();
    await queue({ type: 'submit', batchId: revisedBatch, retain: true, candidates: rechecks,
      budgets: [{ root: a, limit: 1 }, { root: b, limit: 1 }] });
    await vi.waitFor(async () => expect((await queue({ type: 'status', batchId: revisedBatch })).data.batches[0]).toMatchObject({
      status: 'completed', completed: 2, budgets: [{ admitted: 1 }, { admitted: 1 }],
    }), { timeout: 10_000 });
    expect(newest.mock.calls.map(([file]) => path.basename(file))).toEqual(['000.fla', 'two.fla']);
    expect((await status()).survey.recheck).toEqual([]);
    await session.shelf.setAgentPreview(a, false);
    expect(await queue({ type: 'survey-estimate', survey })).toMatchObject({ data: { selected: 1, survey: {
      discovered: 'unknown', outsideWindow: 'unknown', missing: 'unknown', sources: [{ outsideWindow: 'unknown' }, { root: b }],
    } } });
    expect(reopened).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(a, 'one.fla'))).toEqual(revised);
    expect(await readFile(path.join(b, 'two.fla'))).toEqual(revised);
  } finally { session?.close(); await rm(dir, { recursive: true, force: true }); }
}, 30000);

it('projects only the current authorized survey name requirements onto the exact handoff', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-board-requirements-')));
  const root = path.join(dir, 'library'), sub = path.join(root, 'sub'), other = path.join(dir, 'other');
  const service = inspector(), jobs = createDesktopFlaInspectionJobs(service);
  const shelf = createArsenalShelf(dir), queue = createDesktopLibraryInspectionQueue(dir, jobs, shelf);
  try {
    await mkdir(sub, { recursive: true }); await mkdir(other);
    await writeFile(path.join(sub, 'source.fla'), await twoActors());
    const batchId = randomUUID(), signal = new AbortController().signal;
    expect(await queue.command({ type: 'survey-submit', batchId, retain: true, survey: {
      sources: [{ root, fileLimit: 1, limit: 0 }], requirements: ['乙 背面', '缺失名称'],
    } })).toMatchObject({ ok: true });
    const read = async (directory: string) => FlaLibraryResultSchema.parse(await queue.reviewHandoff(directory, batchId, signal));
    expect(await read(root)).toMatchObject({ kind: 'inspection-handoff', batchId,
      rows: [{ status: 'unavailable', reason: 'source-unverified' }],
      surveyRequirements: { evidenceBasis: 'name-window-observation', items: [
        { requirement: '乙 背面', status: 'name-observed' },
        { requirement: '缺失名称', status: 'not-found-in-name-scope' },
      ] },
    });
    // Requirements are attached to their exact batch and single opened
    // directory. They are not actor continuity measurements or public labels.
    const outside = await read(other);
    expect(outside).not.toHaveProperty('surveyRequirements');
    expect(JSON.stringify(outside)).not.toContain('乙 背面');
    const changed = await JSZip.loadAsync(await twoActors());
    changed.file('changed.txt', 'new source revision');
    await writeFile(path.join(sub, 'source.fla'), await changed.generateAsync({ type: 'nodebuffer' }));
    expect(await read(root)).toMatchObject({ surveyRequirements: { items: [
      { requirement: '乙 背面', status: 'unknown' },
      { requirement: '缺失名称', status: 'not-found-in-name-scope' },
    ] } });
    // A previously authorized descendant grant is a scope boundary too.
    await shelf.setAgentPreview(sub, false);
    const childRevoked = await read(root);
    const lightRevoked = FlaLibraryResultSchema.parse(await queue.reviewHandoff(root, batchId, signal, undefined, []));
    expect(lightRevoked).not.toHaveProperty('surveyRequirements');
    expect(JSON.stringify(lightRevoked)).not.toContain('乙 背面');
    expect(childRevoked).not.toHaveProperty('surveyRequirements');
    expect(JSON.stringify(childRevoked)).not.toContain('乙 背面');
    await shelf.setAgentPreview(root, false);
    const revoked = await read(root);
    expect(revoked).not.toHaveProperty('surveyRequirements');
    expect(JSON.stringify(revoked)).not.toContain('乙 背面');
  } finally { queue.close(); shelf.close(); await rm(dir, { recursive: true, force: true }); }
});

it('ranks confirmed frames of same-named unknown FLA symbols without covers, preserving exact source and permission', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-fla-visual-')));
  const library = path.join(dir, 'library'), restricted = path.join(dir, 'restricted');
  await mkdir(library); await mkdir(restricted);
  const image = (r: number, g: number, b: number) => encodeRgbaPng({ width: 8, height: 8,
    data: Buffer.from(Array.from({ length: 64 }, () => [r,g,b,255]).flat()) });
  await writeFile(path.join(dir, 'red.png'), image(255,0,0));
  const makeFla = async (color: string) => {
    const zip = await JSZip.loadAsync(await twoActors());
    const doc = await zip.file('DOMDocument.xml')!.async('string');
    zip.file('DOMDocument.xml', doc.replaceAll('乙/背面', '元件 23'));
    const item = await zip.file('LIBRARY/乙/背面.xml')!.async('string');
    zip.remove('LIBRARY/乙/背面.xml');
    zip.file('LIBRARY/元件 23.xml', item.replaceAll('乙/背面', '元件 23').replaceAll('#0066CC', color).replaceAll('#E28B52', color));
    return zip.generateAsync({ type: 'nodebuffer' });
  };
  const [red, blue, green] = await Promise.all([makeFla('#FF0000'), makeFla('#0000FF'), makeFla('#00FF00')]);
  await writeFile(path.join(library, 'one.fla'), blue); await writeFile(path.join(library, 'two.fla'), red);
  await writeFile(path.join(library, 'broken.fla'), green); await writeFile(path.join(restricted, 'hidden.fla'), red);
  const service = inspector();
  const { renderSvgPng } = await import('../../src/main/services/SafeImageConversionService');
  const { decodeRgbaPng } = await import('../../src/main/services/sprite-sheet-atlas');
  let heldRequestId: string | undefined, unblockRaster = () => {};
  const cancelRaster = vi.fn((id: string) => {
    if (id !== heldRequestId) return false;
    unblockRaster(); return true;
  });
  const rasterize = vi.fn(async ({ svg }: { svg: string; requestId: string }) => {
    if (/#00ff00/iu.test(svg)) throw Error('fixture native raster failure');
    const file = path.join(dir, 'frame.svg'), output = path.join(dir, 'frame.png');
    await writeFile(file, svg);
    const { width, height } = await renderSvgPng(file, output, 224);
    return { pngBytes: await readFile(output), width, height, pixelCount: width * height };
  });
  const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup: { getSource: id => {
    const entry = service.getSession(id);
    return entry?.sourceBytes ? { bytes: entry.sourceBytes, ...entry.ir.source } : null;
  } }, rasterizer: { rasterize, cancel: cancelRaster, close: () => undefined } });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots), shelf = createArsenalShelf(dir);
  const index = createDesktopLibraryDirectoryIndex(dir);
  const decode = async (file: string, side: number) => {
    const { width, height, data } = decodeRgbaPng(await readFile(file));
    const result = Buffer.alloc(side * side * 4);
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
      const i = (Math.floor(y * height / side) * width + Math.floor(x * width / side)) * 4, j = (y * side + x) * 4;
      for (let k = 0; k < 3; k++) result[j + k] = Math.round(data[i + 2 - k]! * data[i + 3]! / 255);
      result[j + 3] = data[i + 3]!;
    }
    return result;
  };
  const visual = createLibraryVisualSearch(dir, index, decode);
  const close = await startDesktopAutomation({ ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
    userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null, flaInspection: jobs, libraryShelf: shelf, libraryVisualSearch: visual });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const select = async (root: string, file: string) => (await run('library.search', { roots: [root], file, scope: 'fla-stage', search: '元件 23' })).data.candidates[0].nextCommand.params;
    const selected = await Promise.all([select(library, 'one.fla'), select(library, 'two.fla'), select(library, 'broken.fla'), select(restricted, 'hidden.fla')]);
    await shelf.setAgentPreview(restricted, false);
    const result = await run('library.visual', { roots: [library, restricted], flaCandidates: selected, method: 'color-layout',
      framing: 'full', references: [{ root: dir, relativePath: 'red.png' }] });
    expect(result.data).toMatchObject({ method: 'color-layout', candidates: [
      { relativePath: 'two.fla', libraryItemName: '元件 23', frameIndex: 0, sourceDigest: createHash('sha256').update(red).digest('hex') },
      { relativePath: 'one.fla', libraryItemName: '元件 23', frameIndex: 0, sourceDigest: createHash('sha256').update(blue).digest('hex') },
    ], unresolved: [ { candidate: { relativePath: 'broken.fla' } }, { candidate: { relativePath: 'hidden.fla' }, reason: 'AGENT_PREVIEW_OR_BUDGET_DISABLED' } ] });
    expect(result.data.candidates[0].score).toBeGreaterThan(result.data.candidates[1].score);
    expect(rasterize).toHaveBeenCalledTimes(3);
    expect(jobs.hasActiveInspection()).toBe(false);
    const next = result.data.candidates[0].nextCommand;
    const opened = await run(next.name, next.params);
    const preview = await vi.waitFor(async () => {
      const status = await run('library.inspect.status', { jobId: opened.data.jobId });
      expect(status.data.status).toBe('completed'); return status.data;
    }, { timeout: 10_000 });
    expect(createHash('sha256').update(Buffer.from(preview.pngBase64, 'base64')).digest('hex')).toBe(result.data.candidates[0].previewSha256);
    await run('library.inspect.cancel', { jobId: opened.data.jobId });
    const render = rasterize.getMockImplementation()!;
    const priorRasters = rasterize.mock.calls.length;
    let reachedRaster = () => {};
    const rasterEntered = new Promise<void>(resolve => { reachedRaster = resolve; });
    const held = new Promise<void>(resolve => { unblockRaster = resolve; });
    rasterize.mockImplementationOnce(async input => {
      const result = await render(input);
      heldRequestId = input.requestId; reachedRaster();
      await held;
      return result;
    });
    const startSpy = vi.spyOn(jobs, 'start');
    const revokedPromise = run('library.visual', { roots: [library], flaCandidates: selected.slice(0, 2), method: 'color-layout',
      framing: 'full', references: [{ root: dir, relativePath: 'red.png' }] });
    try {
      await rasterEntered;
      const started = startSpy.mock.results.at(-1)!.value as DesktopAutomationResult;
      const [sourcePath, sourceVersion, selection, resumeId] = startSpy.mock.calls.at(-1)!;
      if (!started.ok || !sourceVersion || !selection || !resumeId) throw Error('Expected exact visual owner');
      expect(jobs.cancelEphemeralSymbol(String(started.data.jobId), { sourcePath, sourceVersion, selection, resumeId: randomUUID() })).toMatchObject({
        data: { accepted: false, status: 'retained' } });
      expect(jobs.cancelEphemeralSymbol(String(started.data.jobId), { sourcePath, sourceVersion, resumeId, selection: { ...selection, frameIndex: 9 } })).toMatchObject({
        data: { accepted: false, status: 'retained' } });
      expect(cancelRaster).not.toHaveBeenCalledWith(heldRequestId);
      await shelf.setAgentPreview(library, false);
      const revoked = await revokedPromise;
      expect(revoked.data.candidates).toEqual([]);
      expect(revoked.data.unresolved).toHaveLength(2);
      expect(JSON.stringify(revoked.data.unresolved)).not.toContain('previewSha256');
      expect(rasterize).toHaveBeenCalledTimes(priorRasters + 1);
      expect(cancelRaster).toHaveBeenCalledWith(heldRequestId);
      await vi.waitFor(() => expect(jobs.hasActiveInspection()).toBe(false));
    } finally { unblockRaster(); }
    await shelf.setAgentPreview(library, true);
    const unsupported = await run('library.visual', { roots: [library], flaCandidates: [selected[0]], method: 'color-layout',
      references: [{ root: dir, relativePath: 'red.png', expectedSource: 'not-read', region: { x: 0, y: 0, width: 0.5, height: 0.5 },
        candidateRegion: { x: 0, y: 0, width: 0.5, height: 0.5 } }] });
    expect(unsupported.data).toMatchObject({ method: 'structure-only', candidates: [], unresolved: [{ reason: 'FLA_CANDIDATE_REGION_UNAVAILABLE' }] });
    expect(rasterize).toHaveBeenCalledTimes(priorRasters + 1);

    // Discover without passing any known symbol names. Two source pages
    // contain the same anonymous name, with different actual pixels.
    const discoveryRoot = path.join(dir, 'discovery'), blockedRoot = path.join(dir, 'blocked');
    await mkdir(discoveryRoot); await mkdir(blockedRoot);
    const nestedZip = await JSZip.loadAsync(red);
    const nestedDoc = await nestedZip.file('DOMDocument.xml')!.async('string');
    const nestedXml = await nestedZip.file('LIBRARY/道具/空闲.xml')!.async('string');
    nestedZip.file('DOMDocument.xml', nestedDoc.replace('</symbols>', '<Include href="匿名子件.xml"/></symbols>'));
    nestedZip.file('LIBRARY/匿名子件.xml', nestedXml.replaceAll('道具/空闲', '匿名子件').replace('00000125', '00000126'));
    const stageXml = await nestedZip.file('LIBRARY/甲/背面.xml')!.async('string');
    nestedZip.file('LIBRARY/甲/背面.xml', stageXml.replace('</elements>', '<DOMSymbolInstance libraryItemName="匿名子件" symbolType="graphic"/></elements>'));
    const nestedRed = await nestedZip.generateAsync({ type: 'nodebuffer' });
    const brokenPath = path.join(discoveryRoot, '00-broken.fla');
    const redPath = path.join(discoveryRoot, '01.fla'), bluePath = path.join(discoveryRoot, '02.fla');
    const blockedPath = path.join(blockedRoot, 'hidden.fla');
    await writeFile(brokenPath, 'invalid FLA'); await writeFile(redPath, nestedRed);
    await writeFile(bluePath, blue); await writeFile(blockedPath, red);
    await shelf.setAgentAccess(blockedRoot, { level: 1 });
    // Only files actually created above are deterministically local in this
    // fixture. Native FLA bytes/rendering, parser, identities and socket stay real.
    const local = new Set([brokenPath, redPath, bluePath, blockedPath, path.join(dir, 'red.png')]);
    const nativeProbe = windowsVolume.queryWindowsFileAvailability;
    const fixtureLocality: typeof nativeProbe = (file, signal) => {
      signal?.throwIfAborted();
      return local.has(file) ? Promise.resolve('local') : nativeProbe(file, signal);
    };
    const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(fixtureLocality);
    try {
      const discover = (flaDiscovery: Record<string, unknown>, limit?: number) => run('library.visual', {
        roots: [discoveryRoot, blockedRoot], flaDiscovery, fileLimit: 2, limit, framing: 'full',
        references: [{ root: dir, relativePath: 'red.png' }],
      });
      const bad = await discover({});
      expect(bad.data.discovery).toMatchObject({ discovered: 0, compared: 0, sourceCoverage: { parseFailed: 1 },
        outsideWindow: 'unknown', nextCursor: { fileOffset: 1 } });
      const first = await discover(bad.data.discovery.nextCursor);
      expect(first.data.discovery).toMatchObject({ discovered: 2, compared: 2, effective: 2, returned: 2, nextCursor: { fileOffset: 1, symbolOffset: 2 } });
      const top = await discover({ fileOffset: 1 }, 1);
      expect(top.data).toMatchObject({ visualCoverage: 2, candidates: [{ libraryItemName: first.data.candidates[0].libraryItemName, previewSha256: first.data.candidates[0].previewSha256 }],
        discovery: { discovered: 2, compared: 2, effective: 2, returned: 1, nextCursor: { fileOffset: 1, symbolOffset: 2 } } });
      const second = await discover(first.data.discovery.nextCursor);
      expect(second.data.discovery).toMatchObject({ discovered: 2, compared: 2, nextCursor: { fileOffset: 2 } });
      expect(second.data.candidates.map((row: { location: string }) => row.location).sort()).toEqual(['nested', 'unplaced']);
      const third = await discover(second.data.discovery.nextCursor);
      const fourth = await discover(third.data.discovery.nextCursor);
      expect(fourth.data.discovery.nextCursor).toBeNull();
      const anonymous = [first, second, third, fourth].flatMap(row => row.data.candidates)
        .filter(row => row.libraryItemName === '元件 23');
      expect(anonymous).toHaveLength(2);
      expect(anonymous[0]).toMatchObject({ relativePath: '01.fla', sourceDigest: createHash('sha256').update(nestedRed).digest('hex'), frameIndex: 0 });
      expect(anonymous[1]).toMatchObject({ relativePath: '02.fla', sourceDigest: createHash('sha256').update(blue).digest('hex'), frameIndex: 0 });
      expect(anonymous[0].score).toBeGreaterThan(anonymous[1].score);
      expect(locality.mock.calls.some(([file]) => file === blockedPath)).toBe(false);
      expect(JSON.stringify([bad.data, first.data, second.data, third.data, fourth.data])).not.toContain('hidden.fla');
      await expect(discover({ fileOffset: 1, symbolOffset: 1 })).rejects.toThrow();
      // No guessed visual scores when there is only a textual query and no
      // installed text model; allow structure-only continuation.
      const noVisual = await run('library.visual', { roots: [discoveryRoot], flaDiscovery: { fileOffset: 1 }, fileLimit: 2, text: '红衣' });
      expect(noVisual.data).toMatchObject({ method: 'structure-only', candidates: [], visualCoverage: 0,
        unresolved: [{ reason: 'FLA_VISUAL_REFERENCE_REQUIRED' }, { reason: 'FLA_VISUAL_REFERENCE_REQUIRED' }],
        discovery: { discovered: 2, compared: 0, nextCursor: { fileOffset: 1, symbolOffset: 2 } } });
      await shelf.setAgentAccess(discoveryRoot, { level: 5, visualRemaining: 1 });
      const budget = await discover({ fileOffset: 1 });
      expect(budget.data).toMatchObject({ candidates: [{ relativePath: '01.fla' }],
        unresolved: [{ reason: 'AGENT_PREVIEW_OR_BUDGET_DISABLED' }], discovery: { discovered: 2, compared: 1 } });
      await shelf.setAgentAccess(discoveryRoot, { level: 5, visualRemaining: null });
      const open = await run(anonymous[0].nextCommand.name, anonymous[0].nextCommand.params);
      const viewed = await vi.waitFor(async () => {
        const status = await run('library.inspect.status', { jobId: open.data.jobId });
        expect(status.data.status).toBe('completed'); return status.data;
      });
      expect(createHash('sha256').update(Buffer.from(viewed.pngBase64, 'base64')).digest('hex')).toBe(anonymous[0].previewSha256);
      await run('library.inspect.cancel', { jobId: open.data.jobId });

      // Change source permission/bytes at the final positive-reference check,
      // after both actual raster comparisons but before publication. The
      // display limit must never erase the comparison count or stale result.
      const afterTwoFrames = async (change: () => Promise<unknown>) => {
        const before = rasterize.mock.calls.length;
        let changed = false;
        locality.mockImplementation(async (file, signal) => {
          if (!changed && file === path.join(dir, 'red.png') && rasterize.mock.calls.length === before + 2) {
            changed = true;
            await change();
          }
          return fixtureLocality(file, signal);
        });
        try {
          const result = await discover({ fileOffset: 1 }, 1);
          expect(changed).toBe(true);
          expect(rasterize.mock.calls.length).toBe(before + 2);
          expect(result.data).toMatchObject({ candidates: [], visualCoverage: 0,
            limitations: expect.arrayContaining(['FLA_DISCOVERY_RESULT_CHANGED']),
            discovery: { compared: 2, effective: 0, returned: 0, nextCursor: { fileOffset: 1 } } });
          return result;
        } finally { locality.mockImplementation(fixtureLocality); }
      };
      const revoked = await afterTwoFrames(() => shelf.setAgentPreview(discoveryRoot, false));
      expect(revoked.data.unresolved).toEqual([]);
      expect(revoked.data.discovery.nextCursor).not.toHaveProperty('sourcePin');
      expect(JSON.stringify(revoked.data)).not.toContain('01.fla');
      await shelf.setAgentPreview(discoveryRoot, true);
      await afterTwoFrames(() => writeFile(redPath, blue));
      const changed = await discover(first.data.discovery.nextCursor);
      expect(changed.data).toMatchObject({ method: 'structure-only', candidates: [], limitations: ['FLA_DISCOVERY_CURSOR_CHANGED'],
        discovery: { cursorChanged: true, nextCursor: { fileOffset: 1 } } });
    } finally { locality.mockRestore(); }
  } finally { close(); index.close(); await rm(dir, { recursive: true, force: true }); }
}, 20_000);

it('keeps expanded XFL trial history read-only without probing bundle members and still records an exact ZIP member', async () => {
  const { dir, browser, jobs, shelf, close } = await rehearsalFixture(3);
  try {
    const root = await realpath(dir);
    const expanded = path.join(root, 'expanded');
    const archive = await JSZip.loadAsync(await readFile(path.join(root, 'trial.fla')));
    for (const member of Object.values(archive.files)) {
      if (member.dir) continue;
      const file = path.join(expanded, member.name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, await member.async('nodebuffer'));
    }
    const found = await browser.read(root, { kind: 'search', search: '甲', file: 'expanded/DOMDocument.xml' });
    if (found?.kind !== 'page' || !found.items[0]) throw Error('Missing expanded actor');
    const { relativePath, sourceVersion, libraryItemName, archiveEntry } = found.items[0];
    const anchor = { relativePath, sourceVersion, libraryItemName, archiveEntry };
    expect(sourceVersion).toMatch(/^xfl:/u);
    const preview = await browser.read(root, { kind: 'inspect', ...anchor });
    if (preview?.kind !== 'preview') throw Error('Missing native expanded preview');
    const selected = jobs.shelfSelection(preview.jobId, preview.previewId);
    if (!selected?.sourceDigest) throw Error('Missing actual inspected source digest');
    const range = { startFrameIndex: 0, endFrameIndex: 1 };
    const trial = await browser.read(root, { kind: 'rehearse', jobId: preview.jobId, previewId: preview.previewId, clip: range });
    // Explicit rehearsal itself remains legal; we cannot establish the
    // complete final version of its expanded multi-file source as a receipt.
    expect(trial).toMatchObject({ kind: 'rehearsal', receipt: 'unavailable' });
    if (trial?.kind !== 'rehearsal') throw Error('Missing actual expanded rehearsal');
    expect(await shelf.run(root, { type: 'actor-trials', anchor }, 'director')).toMatchObject({ items: [] });
    // Simulate a prior installed version's historic row using the actual
    // inspection digest and real rehearsal receipt, not inferred success.
    shelf.close();
    const { DatabaseSync } = await import('node:sqlite');
    const { ActorTrialRecordSchema } = await import('../../src/shared/fla-library-api');
    const record = ActorTrialRecordSchema.parse({ id: randomUUID(), source: { relativePath, libraryItemName, sourceVersion }, sourceDigest: selected.sourceDigest,
      jobId: preview.jobId, previewId: preview.previewId, sequenceId: trial.sequenceId, range, outcome: 'rendered',
      fps: trial.fps, feedback: [{ note: '此前导演实际记录', enteredBy: 'director', recordedAt: Date.now() }], recordedAt: Date.now() });
    const db = new DatabaseSync(path.join(root, 'arsenal-choices-v1.sqlite'));
    try {
      db.prepare('INSERT INTO actor_trials(id,root,source_key,record) VALUES(?,?,?,?)').run(record.id, root,
        JSON.stringify([relativePath, archiveEntry ?? null, libraryItemName]), JSON.stringify(record));
    } finally { db.close(); }
    const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
    const hash = vi.spyOn(HashService.prototype, 'hashFile');
    const report = () => shelf.run(root, { type: 'actor-trials', anchor }, 'director');
    const feedback = () => shelf.run(root, { type: 'actor-trial-feedback', anchor, id: record.id, note: '不能继承当前反馈' }, 'director');
    try {
      expect(await report()).toMatchObject({ items: [{ ...record, version: 'needs-recheck' }] });
      await expect(feedback()).rejects.toThrow();
      // A late independently mutable member does not trigger an implicit
      // bundle scan/read just to report the historical record.
      const member = path.join(expanded, 'LIBRARY', '甲', '背面.xml');
      const beforeMember = await readFile(member, 'utf8');
      const changedMember = beforeMember.replace('duration="3"', 'duration="4"');
      expect(changedMember).not.toBe(beforeMember);
      await writeFile(member, changedMember);
      expect(await report()).toMatchObject({ items: [{ ...record, version: 'needs-recheck' }] });
      await expect(feedback()).rejects.toThrow();
      expect(await shelf.recordActorTrial(root, selected, { jobId: preview.jobId, previewId: preview.previewId,
        sequenceId: trial.sequenceId, range, outcome: 'rendered', fps: trial.fps }, new AbortController().signal)).toBe(false);
      expect(probe.mock.calls.some(([file]) => file === expanded || file.startsWith(expanded + path.sep))).toBe(false);
      expect(hash.mock.calls.some(([file]) => file === expanded || file.startsWith(expanded + path.sep))).toBe(false);
      await rm(path.join(root, relativePath));
      expect(await report()).toMatchObject({ items: [{ ...record, version: 'needs-recheck' }] });
      if (process.platform !== 'win32') {
        await symlink(member, path.join(root, relativePath));
        await expect(report()).rejects.toThrow();
        await rm(path.join(root, relativePath));
      }
      await shelf.setAgentPreview(root, false);
      await expect(shelf.run(root, { type: 'actor-trials', anchor }, 'agent')).rejects.toThrow();
      await shelf.setAgentPreview(root, true);
    } finally { hash.mockRestore(); probe.mockRestore(); }

    const zip = new JSZip();
    zip.file('actor.fla', await readFile(path.join(root, 'trial.fla')));
    await writeFile(path.join(root, 'packed.zip'), await zip.generateAsync({ type: 'nodebuffer' }));
    const packed = await browser.read(root, { kind: 'search', search: '甲', file: 'packed.zip' });
    if (packed?.kind !== 'page' || !packed.items[0]) throw Error('Missing exact ZIP member');
    const item = packed.items[0];
    const packedAnchor = { relativePath: item.relativePath, sourceVersion: item.sourceVersion,
      archiveEntry: item.archiveEntry, libraryItemName: item.libraryItemName };
    expect(packedAnchor.sourceVersion).toMatch(/^zip:/u);
    const packedPreview = await browser.read(root, { kind: 'inspect', ...packedAnchor });
    if (packedPreview?.kind !== 'preview') throw Error('Missing native ZIP preview');
    expect(await browser.read(root, { kind: 'rehearse', jobId: packedPreview.jobId, previewId: packedPreview.previewId, clip: range }))
      .toMatchObject({ kind: 'rehearsal', receipt: 'recorded' });
    const packedReport = await shelf.run(root, { type: 'actor-trials', anchor: packedAnchor }, 'director');
    if (packedReport.kind !== 'actor-trials') throw Error('Missing ZIP receipt');
    expect(packedReport.items).toMatchObject([{ version: 'current', outcome: 'rendered' }]);
    expect(await shelf.run(root, { type: 'actor-trial-feedback', anchor: packedAnchor, id: packedReport.items[0]!.id,
      note: '确认当前 ZIP 试演记录' }, 'director')).toMatchObject({ items: [{ version: 'current', feedback: [{ note: '确认当前 ZIP 试演记录' }] }] });
  } finally { await close(); }
}, 20_000);

it('observes exact native ending and starting previews of ordered casting steps without inferring contact or missing frames', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-cast-joins-')));
  const library = path.join(dir, 'library'); await mkdir(library);
  const template = await JSZip.loadAsync(await readFile('tests/fixtures/fla-object-motion/R06-CHARACTER.fla'));
  const tile = await template.file('LIBRARY/MotionTile.xml')!.async('string');
  const steps = [
    ['转身', '#AA2200', '#0066CC'],
    ['伸手', '#0066CC', '#00AA33'],
    ['接物', '#AA2200', '#AA2200'],
    ['放回', '#AA2200', '#0066CC'],
  ] as const;
  const names = steps.map(([name]) => '演员 正面 ' + name);
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="480" height="320" frameRate="30">' +
    '<symbols>' + names.map(name => '<Include href="' + name + '.xml"/>').join('') + '</symbols>' +
    '<timelines><DOMTimeline name="外景"><layers><DOMLayer name="演员"><frames><DOMFrame index="0"><elements>' +
    names.map(name => '<DOMSymbolInstance libraryItemName="' + name + '" symbolType="graphic"/>').join('') +
    '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  for (const [index, [, first, last]] of steps.entries()) {
    zip.file('LIBRARY/' + names[index] + '.xml', tile.replaceAll('MotionTile', names[index]!)
      .replace('00000123', '0000012' + index)
      .replace(/<DOMFrame index="0"[\s\S]*?<\/DOMFrame>/gu, frame =>
        frame.replaceAll('#0066CC', first).replaceAll('#E28B52', first) +
        frame.replace('index="0"', 'index="1"').replaceAll('#0066CC', last).replaceAll('#E28B52', last)));
  }
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  await writeFile(path.join(library, 'scene.fla'), bytes);
  const sourceDigest = createHash('sha256').update(bytes).digest('hex');
  const service = inspector();
  const { renderSvgPng } = await import('../../src/main/services/SafeImageConversionService');
  const rasterize = vi.fn(async ({ svg }: { svg: string }) => {
    const file = path.join(dir, 'frame.svg'), output = path.join(dir, 'frame.png');
    await writeFile(file, svg);
    const { width, height } = await renderSvgPng(file, output, 224);
    return { pngBytes: await readFile(output), width, height, pixelCount: width * height };
  });
  const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup: { getSource: id => {
    const entry = service.getSession(id);
    return entry?.sourceBytes ? { bytes: entry.sourceBytes, ...entry.ir.source } : null;
  } }, rasterizer: { rasterize, cancel: () => false, close: () => undefined } });
  const jobs = createDesktopFlaInspectionJobs(service, snapshots);
  const shelf = createArsenalShelf(dir);
  const close = await startDesktopAutomation({ ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
    userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null, flaInspection: jobs, libraryShelf: shelf });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor), 15_000);
    const query = { roots: [library], observePerformanceJoins: true,
      roles: [{ id: 'sequence', performanceBeats: steps.map(([phrase]) => ({ phrase, orientation: 'front' })) }] };
    const result = await run('library.cast', query);
    expect(result).toMatchObject({ ok: true, data: { roles: [{ groups: [{
      continuity: 'unverified', performance: { nameConditions: 'complete', contactContinuity: 'unverified',
        segments: steps.map(([phrase]) => ({ phrase, missingFrames: null, repairFrames: null })),
        joins: [
          { from: 0, to: 1, status: 'preview-match', end: { frameIndex: 1, sourceDigest }, start: { frameIndex: 0, sourceDigest } },
          { from: 1, to: 2, status: 'preview-difference', end: { frameIndex: 1, sourceDigest }, start: { frameIndex: 0, sourceDigest } },
          { from: 2, to: 3, status: 'preview-match', end: { frameIndex: 1, sourceDigest }, start: { frameIndex: 0, sourceDigest } },
        ] } }] }] } });
    expect(jobs.hasActiveInspection()).toBe(false);
    const join = result.data.roles[0].groups[0].performance.joins[1];
    const next = join.end.nextCommand;
    const opened = await run(next.name, next.params);
    const preview = await vi.waitFor(async () => {
      const status = await run('library.inspect.status', { jobId: opened.data.jobId });
      expect(status.data.status).toBe('completed'); return status.data;
    }, { timeout: 10_000 });
    expect(createHash('sha256').update(Buffer.from(preview.pngBase64, 'base64')).digest('hex')).toBe(join.end.previewSha256);
    await run('library.inspect.cancel', { jobId: opened.data.jobId });
    // A later observation may narrow permission after the first pair has
    // settled. Do not publish an earlier pair or its exact preview receipts.
    const render = rasterize.getMockImplementation()!;
    let reads = 0;
    rasterize.mockImplementation(async input => {
      const result = await render(input);
      if (++reads === 4) await shelf.setAgentPreview(library, false);
      return result;
    });
    const revoked = await run('library.cast', query);
    expect(revoked.data.roles[0].groups[0].performance.joins.every((row: { status: string }) => row.status === 'unverified')).toBe(true);
    expect(JSON.stringify(revoked.data.roles[0].groups[0].performance.joins)).not.toContain('previewSha256');
    expect(reads).toBe(4);
    rasterize.mockImplementation(render);
    expect(jobs.hasActiveInspection()).toBe(false);
    const renders = rasterize.mock.calls.length;
    await shelf.setAgentPreview(library, false);
    const denied = await run('library.cast', query);
    expect(denied.data.roles[0].groups[0].performance.joins).toEqual(steps.slice(1).map((_, from) =>
      ({ from, to: from + 1, status: 'unverified', reason: 'AGENT_PREVIEW_DISABLED' })));
    expect(rasterize).toHaveBeenCalledTimes(renders);
    await shelf.setAgentPreview(library, true);
    await shelf.setAgentAccess(library, { level: 5, visualRemaining: 2 });
    const limited = await run('library.cast', query);
    expect(limited.data.roles[0].groups[0].performance.joins).toMatchObject(steps.slice(1).map((_, from) =>
      ({ from, to: from + 1, status: 'unverified', reason: 'AGENT_VISUAL_BUDGET' })));
    expect(rasterize).toHaveBeenCalledTimes(renders + 2);
    expect(await readFile(path.join(library, 'scene.fla'))).toEqual(bytes);
  } finally { close(); await rm(dir, { recursive: true, force: true }); }
}, 25_000);

it('picks the final held frame of the exact occurrence without crossing a replacement or a gap', async () => {
  const { prepareFlaStaticSnapshotDisplaySource } = await import('../../src/main/services/fla-static-snapshot-svg-builder');
  const archive = await JSZip.loadAsync(await twoActors());
  const doc = await archive.file('DOMDocument.xml')!.async('string');
  const actors = '<DOMSymbolInstance libraryItemName="乙/背面" symbolType="graphic"/>'.repeat(2);
  const frame = (index: number, duration: number, elements = actors) =>
    `<DOMFrame index="${index}" duration="${duration}"><elements>${elements}</elements></DOMFrame>`;
  archive.file('DOMDocument.xml', doc.replace(/<frames>.*?<\/frames>/u,
    '<frames>' + frame(0, 2) + frame(2, 3) + frame(5, 1) + frame(6, 1, '') + frame(7, 1) + frame(8, 2) + '</frames>'));
  const execution = { shouldContinue: () => true, yieldToEventLoop: async () => {} };
  const prepared = await prepareFlaStaticSnapshotDisplaySource(await archive.generateAsync({ type: 'nodebuffer' }), 'catalog', execution);
  if (!prepared.ok) throw Error('Expected a readable scene');
  const ranges = async (frameIndex: number) => {
    const scene = prepared.source.sceneTimelines[0]!;
    const context = prepared.source.buildSceneFrameContext(scene.xml, frameIndex, 'scene:0');
    const right = context.ok && context.value.layers[0]?.elements[1];
    if (!right || right.kind !== 'symbol' || !right.sourceAddress) throw Error('Expected the second actor');
    const result = await motionRanges.discoverFlaSourceMotionRanges(prepared.source, execution, undefined,
      { sourceTimelineIndex: 0 }, { frameIndex, address: right.sourceAddress });
    return result.rows.map(row => row.query);
  };
  const right = { sourceAddress: 'scene:0/layer-0-span-2/1', endFrameIndex: 4 };
  await expect(ranges(2)).resolves.toMatchObject([{ ...right, startFrameIndex: 2 }]);
  await expect(ranges(3)).resolves.toMatchObject([{ ...right, startFrameIndex: 3 }]);
  await expect(ranges(4)).resolves.toMatchObject([{ ...right, startFrameIndex: 3 }]);
  await expect(ranges(5)).resolves.toEqual([]);
  await expect(ranges(7)).resolves.toEqual([]);
  await expect(ranges(9)).resolves.toMatchObject([{ startFrameIndex: 8, endFrameIndex: 9 }]);
});

it('adopts an explicit duplicate occurrence at a later Scene frame, preserving its editable Graphic and refusing a shifted loop phase', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-later-graphic-')));
  const archive = await JSZip.loadAsync(await twoActors());
  const doc = await archive.file('DOMDocument.xml')!.async('string');
  const instance = (first: number, x: number) => '<DOMSymbolInstance libraryItemName="乙/背面" symbolType="graphic" loop="loop" firstFrame="' + first +
    '"><matrix><Matrix a="1" d="1" tx="' + x + '" ty="40"/></matrix></DOMSymbolInstance>';
  // Scene 0 has a direct 乙 and another nested in 甲: name matching
  // must not auto-pick the direct compatible sibling.
  archive.file('DOMDocument.xml', doc.replace('<DOMSymbolInstance libraryItemName="甲/背面" symbolType="graphic"/>',
    '<DOMSymbolInstance libraryItemName="甲/背面" symbolType="graphic"/>' + instance(0, 100))
    .replace('</timelines>', '<DOMTimeline name="后续镜头"><layers><DOMLayer name="演员"><frames>' +
    '<DOMFrame index="0" duration="2"><elements>' + instance(0, 10) + '</elements></DOMFrame>' +
    '<DOMFrame index="2"><elements>' + instance(1, 20) + instance(1, 150) + '</elements></DOMFrame>' +
    '</frames></DOMLayer></layers></DOMTimeline></timelines>'));
  const symbolPath = 'LIBRARY/乙/背面.xml';
  const child = (await archive.file(symbolPath)!.async('string')).replace(/<DOMFrame index="0"[^>]*>[\s\S]*?<\/DOMFrame>/gu,
    frame => frame + frame.replace('index="0"', 'index="1"').replaceAll('#0066CC', '#990000'));
  archive.file(symbolPath, child);
  const wrapperPath = 'LIBRARY/甲/背面.xml';
  archive.file(wrapperPath, (await archive.file(wrapperPath)!.async('string')).replace('<elements>',
    '<elements>' + instance(0, 5)));
  const original = await archive.generateAsync({ type: 'nodebuffer' });
  const file = path.join(dir, 'later.fla');
  await writeFile(file, original);
  const service = inspector();
  const { renderSvgPng } = await import('../../src/main/services/SafeImageConversionService');
  const rasterizer = {
    async rasterize({ svg, requestId, width, height }: {svg: string; requestId: string; width: number; height: number}) {
      const source = path.join(dir, requestId + '.svg'), output = path.join(dir, requestId + '.png');
      await writeFile(source, svg);
      try {
        const result = await renderSvgPng(source, output, Math.max(width, height));
        return { pngBytes: await readFile(output), ...result, pixelCount: result.width * result.height };
      } finally { await rm(source, { force: true }); await rm(output, { force: true }); }
    }, cancel: () => false, close: () => undefined,
  };
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: {getSource: id => {
      const session = service.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
    }}, rasterizer,
  });
  const parts = new FlaPartPreviewService({flaImportService: service, renderSession: snapshots, rasterizer});
  const jobs = createDesktopFlaInspectionJobs(service, snapshots, parts), shelf = createArsenalShelf(dir);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const projects = new ProjectService(), target = await projects.createAt(dir, 'destination', {name:'destination'});
  const initial = new ShotService().create(target.project, {name:'Shot', durationMs:3000}), shotId = initial.shots[0]!.id;
  await projects.save(target.projectRoot, initial);
  store.open(target.projectRoot, initial);
  const graphic = new FlaGraphicInstanceCommitService({projectService:projects, partPreviewService:parts,
    getCurrentProjectSnapshot: () => ({...store.getSnapshot()!, openInstanceId:store.getProjectInstanceId()})});
  const senderFrame = {routingId: 13};
  const sender = {id:13, mainFrame:senderFrame, isLoadingMainFrame:() => false, send: async (_channel:string, raw:unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw), command = request.command;
    let result: DesktopAutomationResult;
    if (command.name === 'query') result = queryDesktopProject(request.sessionId, command.target, command.snapshot);
    else if (command.name === 'fla.graphic.import') result = await executeDesktopFlaGraphic(request, command,
      {commitGraphicInstance: value => graphic.commit(value)}, async () => undefined, () => true);
    else throw Error('Unexpected renderer command: ' + command.name);
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, {sender,senderFrame}, {requestId:request.requestId,result});
  }};
  const close = await startDesktopAutomation({ipcMain:ipc as unknown as IpcMain, userData:dir,
    cliFile:path.resolve('scripts/panda-live.cjs'), appVersion:'0.1.0', getWindow:() => ({isDestroyed:() => false, webContents:sender}) as unknown as BrowserWindow,
    flaInspection:jobs, libraryShelf:shelf});
  try {
    const connection = path.join(dir,(await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(connection);
    const info = await run('session.info', {});
    const scenes = await run('library.search',{roots:[dir],file:'later.fla',scope:'fla-scenes'});
    const selection = scenes.data.candidates.find((row: {scene:{sourceTimelineIndex:number}}) => row.scene.sourceTimelineIndex === 1);
    expect(selection).toBeTruthy();
    const {data:{jobId}} = await run('library.inspect',{...selection.nextCommand.params,frameIndex:2});
    const preview = await vi.waitFor(async () => {
      const response = (await run('library.inspect.status',{jobId})).data;
      expect(response).toMatchObject({status:'completed',snapshot:{target:{kind:'scene',sourceTimelineIndex:1,selectedFrameIndex:2}}});
      return response;
    });
    expect(preview.actions.graphic.params).toMatchObject({frameIndex:2,candidateId:preview.snapshot.target.renderTargetId});
    const preparation = await run(preview.actions.graphic.name,preview.actions.graphic.params);
    const ready = await vi.waitFor(async () => {
      const response = (await run('fla.inspect.parts.status',{jobId,previewId:preparation.data.previewId})).data;
      expect(response).toMatchObject({status:'completed',capability:'GRAPHIC_INSTANCES_READY',selectionIssue:'EXPLICIT_OCCURRENCE_REQUIRED'});
      return response;
    });
    expect(ready.nextCommand).toBeUndefined();
    expect(ready.units).toHaveLength(2);
    expect(new Set(ready.units.map((unit: {sourceAddress:string}) => unit.sourceAddress)).size).toBe(2);
    expect(ready.units.map((unit: {sourceSymbolId:string}) => unit.sourceSymbolId)).toEqual(['乙/背面','乙/背面']);
    expect(ready.units[0].nextCommand.params.plan.unitId).not.toBe(ready.units[1].nextCommand.params.plan.unitId);
    const chosen = ready.units[1], startRevision = store.getSnapshot()!.revision;
    const imported = await run(chosen.nextCommand.name, {...chosen.nextCommand.params,shotId,startTimeMs:0,
      session:{sessionId:info.data.sessionId,projectId:initial.id,instanceId:store.getProjectInstanceId()},expectedRevision:startRevision});
    expect(imported.data).toMatchObject({layerId:expect.any(String),animationId:expect.any(String)});
    const saved = (await projects.open(target.projectRoot)).project;
    expect(saved.animations).toHaveLength(1);
    expect(saved.shots[0]!.layers).toHaveLength(1);
    const def = saved.animations[0]!;
    expect(def).toMatchObject({kind:'fla-graphic',source:{sourceLibraryItemName:'乙/背面'},frames:[expect.any(Object),expect.any(Object)],structure:{frames:expect.any(Array)}});
    const layer = saved.shots[0]!.layers[0]!;
    expect(layer).toMatchObject({id:imported.data.layerId,animationFirstFrame:1,source:{flaOccurrence:{sourceAddress:chosen.sourceAddress,occurrenceId:chosen.occurrenceId}}});
    expect(layer.source.kind).toBe('animation');
    expect(store.history.getSnapshot().undoCount).toBe(1);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project.shots[0]!.layers).toHaveLength(0);
    expect(store.redo()).toBe(true);
    const { LayerStore } = await import('../../src/renderer/stores/layerStore');
    const { isFlaGraphicNodeTransformable } = await import('../../src/domain/models/flaGraphicStructure');
    if (!('kind' in def) || def.kind !== 'fla-graphic' || !def.structure) throw Error('Expected native editable Definition');
    const node = def.structure.frames.find(frame => frame.ordinal === 1)?.layers.flatMap(row => row.nodes).find(isFlaGraphicNodeTransformable);
    if (!node || !isFlaGraphicNodeTransformable(node)) throw Error('Expected transformable node in imported authored frame 1');
    const layerStore = new LayerStore(store,{getCurrentShotId:() => shotId},new LayerService());
    const moved = {...node.localTransform,tx:node.localTransform.tx+13};
    layerStore.updateFlaGraphicInstanceTransform(layer.id,1,[node.id],moved);
    const overrides = () => store.getSnapshot()!.project.shots[0]!.layers[0]!.flaGraphicInstanceTransformOverrides;
    expect(overrides()).toEqual({'1':{[JSON.stringify([node.id])]:moved}});
    expect(store.undo()).toBe(true);
    expect(overrides()).toBeUndefined();
    expect(store.redo()).toBe(true);
    expect(overrides()).toEqual({'1':{[JSON.stringify([node.id])]:moved}});
    const edited = new LayerService().updateTransform(store.getSnapshot()!.project,shotId,layer.id,{x:99,y:81,scale:1,opacity:1,rotationDeg:0,flipX:false});
    await projects.save(target.projectRoot,edited);
    expect((await projects.open(target.projectRoot)).project.shots[0]!.layers[0]).toMatchObject({id:layer.id,x:99,y:81,animationFirstFrame:1,
      flaGraphicInstanceTransformOverrides:overrides()});
    expect((await projects.open(target.projectRoot)).project.animations).toEqual(saved.animations);
    const shifted = await run('library.inspect.frame',{jobId,previewId:preview.previewId,frameIndex:1});
    const inspected = await vi.waitFor(async () => {
      const response = (await run('library.inspect.status',{jobId})).data;
      expect(response).toMatchObject({status:'completed',previewId:shifted.data.previewId});
      return response;
    });
    const unsafe = await run(inspected.actions.graphic.name,inspected.actions.graphic.params);
    await vi.waitFor(async () => {
      const response = (await run('fla.inspect.parts.status',{jobId,previewId:unsafe.data.previewId})).data;
      expect(response).toMatchObject({status:'completed',capability:'WHOLE_IMAGE_ONLY',reason:expect.stringContaining('playback phase')});
      expect(response.nextCommand).toBeUndefined();
    });
    const byName = (await run('library.search',{roots:[dir],file:'later.fla',scope:'fla-library',search:'乙 背面'})).data.candidates[0];
    const nameJob = (await run(byName.nextCommand.name,byName.nextCommand.params)).data.jobId;
    const namePreview = await vi.waitFor(async () => {
      const response = (await run('library.inspect.status',{jobId:nameJob})).data;
      expect(response).toMatchObject({status:'completed',snapshot:{target:{sourceLibraryItemName:'乙/背面'}}});
      return response;
    });
    const ambiguous = await run(namePreview.actions.graphic.name,namePreview.actions.graphic.params);
    await vi.waitFor(async () => {
      const response = (await run('fla.inspect.parts.status',{jobId:nameJob,previewId:ambiguous.data.previewId})).data;
      expect(response).toMatchObject({status:'completed',capability:'WHOLE_IMAGE_ONLY',reason:expect.stringContaining('multiple visible occurrences')});
      expect(response.nextCommand).toBeUndefined();
    });
    // An explicitly selected unplaced definition still previews natively;
    // it must not be silently substituted by any same-looking Scene actor.
    const unplaced = (await run('library.search',{roots:[dir],file:'later.fla',scope:'fla-library',search:'空闲'})).data.candidates[0];
    expect(unplaced.symbol).toMatchObject({libraryItemName:'道具/空闲',location:'unplaced'});
    const unplacedJob = (await run(unplaced.nextCommand.name,unplaced.nextCommand.params)).data.jobId;
    const unplacedPreview = await vi.waitFor(async () => {
      const response = (await run('library.inspect.status',{jobId:unplacedJob})).data;
      expect(response).toMatchObject({status:'completed',snapshot:{target:{kind:'graphic-symbol',sourceLibraryItemName:'道具/空闲'}}});
      return response;
    });
    expect(unplacedPreview.actions.snapshot).toBeTruthy();
    // Taking the selected library definition is a separate operation. It
    // must keep its own editable tree, without a made-up Scene occurrence.
    const lookup = unplacedPreview.actions.parts;
    const ownPreview = await run(lookup.name, lookup.params);
    const standalone = await vi.waitFor(async () => {
      const response = (await run('fla.inspect.parts.status',{jobId:unplacedJob,previewId:ownPreview.data.previewId})).data;
      expect(response.status).toBe('completed');
      return response;
    });
    expect(standalone.definitionCommand?.name).toBe('fla.graphic.import');
    const take = standalone.definitionCommand;
    const standaloneImport = await run(take.name,{...take.params,shotId,startTimeMs:0,
      session:{sessionId:info.data.sessionId,projectId:initial.id,instanceId:store.getProjectInstanceId()},
      expectedRevision:store.getSnapshot()!.revision});
    expect(standaloneImport.data).toMatchObject({layerId:expect.any(String),animationId:expect.any(String)});
    const adopted = (await projects.open(target.projectRoot)).project;
    expect(adopted.animations.find(row => row.id === standaloneImport.data.animationId)).toMatchObject({
      kind:'fla-graphic',source:{sourceLibraryItemName:'道具/空闲'},structure:{frames:expect.any(Array)},
    });
    const newLayer = adopted.shots[0]!.layers.find(row => row.id === standaloneImport.data.layerId);
    expect(newLayer?.source).toMatchObject({kind:'animation',animationId:standaloneImport.data.animationId});
    expect(newLayer?.source).not.toHaveProperty('flaOccurrence');
    expect(newLayer).toMatchObject({x:960,y:540});
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project.shots[0]!.layers.some(row => row.id === newLayer?.id)).toBe(false);
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()!.project.shots[0]!.layers.at(-1)).toEqual(newLayer);
    const second = await run(take.name,{...take.params,shotId,startTimeMs:200,
      session:{sessionId:info.data.sessionId,projectId:initial.id,instanceId:store.getProjectInstanceId()},
      expectedRevision:store.getSnapshot()!.revision});
    expect(second.data).toMatchObject({animationId:standaloneImport.data.animationId,layerId:expect.any(String)});
    expect(second.data.layerId).not.toEqual(newLayer!.id);
    const repeated = (await projects.open(target.projectRoot)).project;
    expect(repeated.assets).toEqual(adopted.assets);
    expect(repeated.animations).toEqual(adopted.animations);
    expect(repeated.shots[0]!.layers.slice(0,-1)).toEqual(adopted.shots[0]!.layers);
    // A shared recolour is an edit to both placed layers. Taking the
    // original library drawing again must leave those edits alone.
    const placed = repeated.animations.find(row => row.id === second.data.animationId)!;
    if (!('kind' in placed) || placed.kind !== 'fla-graphic') throw Error('Missing placed Graphic');
    const paint = placed.structure?.frames[0]?.layers[0]?.nodes[0];
    if (paint?.type !== 'opaque' || paint.fallbackScope !== 'subtree') throw Error('Missing editable shape');
    const art = repeated.assets.find(row => row.id === paint.fallbackAssetId)!;
    layerStore.updateFlaGraphicShapeRegionFillColor({ layerId:newLayer!.id,frameOrdinal:0,nodePath:[paint.id],
      svgText:await readFile(path.join(target.projectRoot,art.relativePath),'utf8'),mode:'definition',color:'#E53844' });
    const recoloured = store.getSnapshot()!.project;
    expect(recoloured.animations.find(row => row.id === placed.id)).toHaveProperty('flaGraphicSharedShapeOverrides.0');
    const pristine = await run(take.name,{...take.params,shotId,startTimeMs:400,
      session:{sessionId:info.data.sessionId,projectId:initial.id,instanceId:store.getProjectInstanceId()},
      expectedRevision:store.getSnapshot()!.revision});
    expect(pristine.data).toMatchObject({animationId:expect.any(String),layerId:expect.any(String)});
    expect(pristine.data.animationId).not.toBe(placed.id);
    const fresh = (await projects.open(target.projectRoot)).project;
    expect(fresh.animations.find(row => row.id === pristine.data.animationId)).not.toHaveProperty('flaGraphicSharedShapeOverrides');
    expect(fresh.animations.slice(0,-1)).toEqual(recoloured.animations);
    const rejected = await run(unplacedPreview.actions.graphic.name,unplacedPreview.actions.graphic.params);
    await vi.waitFor(async () => {
      const response = (await run('fla.inspect.parts.status',{jobId:unplacedJob,previewId:rejected.data.previewId})).data;
      expect(response).toMatchObject({status:'completed',capability:'WHOLE_IMAGE_ONLY',reason:expect.stringContaining('not automatically substituted')});
      expect(response.nextCommand).toBeUndefined();
    });
    expect(await readFile(file)).toEqual(original);
    // The asset browser used to offer only pixels for these two native occurrences.
    const browser = createFlaSymbolBrowser(() => jobs);
    try {
      const selectGraphic = async (relativePath: string, frameIndex: number, timeline: { sourceTimelineIndex: number } | { libraryItemName: string }) => {
        const page = await browser.read(dir, { kind: 'search', file: relativePath, search: '', scenes: 'sourceTimelineIndex' in timeline });
        if (page?.kind !== 'page' || !page.items[0]) throw Error('Missing drawing');
        const preview = await browser.read(dir, { kind: 'inspect', relativePath, sourceVersion: page.items[0].sourceVersion, frameIndex, ...timeline });
        if (preview?.kind !== 'preview') throw Error('Missing preview');
        const request = { kind: 'prepare', mode: 'graphic', jobId: preview.jobId, previewId: preview.previewId } as const;
        const list = FlaLibraryResultSchema.parse(await browser.read(dir, request));
        expect(list).toMatchObject({ kind: 'occurrences', frameIndex, items: [{}, {}] });
        if (list.kind !== 'occurrences') throw Error('Expected a choice');
        expect(list.items[0]!.unitId).not.toBe(list.items[1]!.unitId);
        expect(list.items[0]!.x).toBeLessThan(list.items[1]!.x);
        const choose = (unitId: string) => browser.read(dir, FlaLibraryOperationSchema.parse({ ...request, unitId }));
        await expect(choose('part-999-missing0000')).rejects.toThrow();
        expect(await choose(list.items[1]!.unitId)).toMatchObject({ kind: 'ready', prepared: {
          mode: 'graphic', plan: { unitId: list.items[1]!.unitId },
        } });
      };
      const pair = await JSZip.loadAsync(await twoActors());
      pair.file('DOMDocument.xml', doc.replace('<DOMSymbolInstance libraryItemName="甲/背面" symbolType="graphic"/>',
        instance(0, 10) + instance(0, 150)));
      await writeFile(path.join(dir, 'pair.fla'), await pair.generateAsync({ type: 'nodebuffer' }));
      await selectGraphic('pair.fla', 0, { libraryItemName: '乙/背面' });
      await selectGraphic('later.fla', 2, { sourceTimelineIndex: 1 });
      const listing = await browser.read(dir, {kind:'search',file:'later.fla',search:'空闲',includeLibrary:true});
      if (listing?.kind !== 'page' || !listing.items[0]) throw Error('Missing library listing');
      const raw = await browser.read(dir, { kind:'inspect', relativePath:'later.fla',
        sourceVersion:listing.items[0].sourceVersion,libraryItemName:'道具/空闲' });
      if (raw?.kind !== 'preview') throw Error('Missing library definition');
      expect(raw.modes).toContain('definition');
      const definition = FlaLibraryOperationSchema.parse({kind:'prepare',mode:'definition',jobId:raw.jobId,previewId:raw.previewId});
      expect(FlaLibraryResultSchema.parse(await browser.read(dir, definition))).toMatchObject({
        kind:'ready',prepared:{mode:'definition',plan:{unitId:take.params.plan.unitId}},
      });
      // A crowded sheet exceeds the Part raster budget. The source
      // occurrence under a pixel is still addressable on its original frame.
      const sheet = await JSZip.loadAsync(original);
      sheet.file('DOMDocument.xml',(await sheet.file('DOMDocument.xml')!.async('string'))
        .replace('<DOMFrame index="2"><elements>' + instance(1,20), '<DOMFrame index="2" duration="3"><elements>' + instance(1,20))
        .replace(instance(1,20) + instance(1,150),instance(1,20).repeat(32) + instance(1,150)));
      await writeFile(path.join(dir,'sheet.fla'),await sheet.generateAsync({type:'nodebuffer'}));
      const scenes = await browser.read(dir,{kind:'search',file:'sheet.fla',search:'',scenes:true});
      if (scenes?.kind !== 'page' || !scenes.items[0]) throw Error('Missing crowded scene');
      const stage = await browser.read(dir,{kind:'inspect',relativePath:'sheet.fla',
        sourceVersion:scenes.items[0].sourceVersion,sourceTimelineIndex:1,frameIndex:2});
      if (stage?.kind !== 'preview') throw Error('Missing crowded frame');
      const drop = {kind:'prepare',mode:'graphic',jobId:stage.jobId,previewId:stage.previewId} as const;
      expect(FlaLibraryResultSchema.parse(await browser.read(dir,drop))).toMatchObject({kind:'pick-occurrence',frameIndex:2});
      const at = (x: number) => browser.read(dir,FlaLibraryOperationSchema.parse({...drop,pick:{x,y:52}}));
      await expect(at(360)).rejects.toThrow();
      const hit = FlaLibraryResultSchema.parse(await at(171));
      expect(hit).toMatchObject({kind:'occurrences',frameIndex:2,items:[{address:'scene:1/layer-0-frame-2/32',firstFrame:1}]});
      if (hit.kind !== 'occurrences') throw Error('Expected exact occurrence');
      const motion = { kind: 'motion-ranges', jobId: stage.jobId, previewId: stage.previewId, unitId: hit.items[0]!.unitId };
      const picked = FlaLibraryResultSchema.parse(await browser.read(dir, FlaLibraryOperationSchema.parse(motion)));
      expect(picked).toMatchObject({ kind: 'motion-ranges', items: [{
        subject: { occurrenceSymbol: '乙/背面', sourceAddress: 'scene:1/layer-0-span-2/32' }, startFrameIndex: 2, endFrameIndex: 4,
      }] });
      await expect(browser.read(dir, FlaLibraryOperationSchema.parse({ ...motion, unitId: 'part-000-000000000000' }))).rejects.toThrow();
      expect(await browser.read(dir,{...drop,unitId:hit.items[0]!.unitId})).toMatchObject({kind:'ready',prepared:{mode:'graphic'}});
    } finally { browser.close(); }
  } finally {
    close(); parts.close(); snapshots.close(); shelf.close(); store.clear();
    await rm(dir,{recursive:true,force:true});
  }
});
