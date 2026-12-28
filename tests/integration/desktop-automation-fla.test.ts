import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { randomUUID } from 'node:crypto';
import { ShotService } from '../../src/domain/services/ShotService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FlaEmbeddedVideoService } from '../../src/main/services/FlaEmbeddedVideoService';
import { executeDesktopFlaVideo } from '../../src/renderer/shell/desktopAutomationFlaVideo';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { FLA_PART_PREVIEW_LIMITS } from '../../src/shared/fla-part-preview-api';
import { renderFlaFrameSequence } from '../../src/main/ipc/register-fla-frame-sequence-ipc-handlers';
import { FlaFrameSequenceService } from '../../src/main/services/fla-frame-sequence-service';
import { FlaFrameSequenceCommitService } from '../../src/main/services/FlaFrameSequenceCommitService';
import { FlaCharacterCreateService } from '../../src/main/services/FlaCharacterCreateService';
import { executeDesktopFlaParts, readDesktopFlaPartsImportStatus } from '../../src/renderer/shell/desktopAutomationFlaParts';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFlaInspectionJobs } from '../../src/main/ipc/desktop-automation-fla';
import { FlaAssetCommitService } from '../../src/main/services/FlaAssetCommitService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { AssetCanvasImageService } from '../../src/main/services/AssetCanvasImageService';
import { readDesktopAssetImage } from '../../src/renderer/shell/desktopAutomationAssetImage';
import { executeDesktopFlaRaster, executeDesktopFlaSnapshot, executeDesktopFlaSequence } from '../../src/renderer/shell/desktopAutomationFlaRaster';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import { FlaPartPreviewService } from '../../src/main/services/FlaPartPreviewService';
import { FlaGraphicInstanceCommitService } from '../../src/main/services/FlaGraphicInstanceCommitService';
import { executeDesktopFlaGraphic } from '../../src/renderer/shell/desktopAutomationFlaGraphic';
import { FlaStaticSnapshotRenderSession } from '../../src/main/services/fla-static-snapshot-render-session';
import { FlaStaticSnapshotCommitService } from '../../src/main/services/FlaStaticSnapshotCommitService';
import type { FlaParserWindowManager } from '../../src/main/windows/fla-parser-window-manager';
import type { FlaInspectionIR, FlaWorkerStartRequest, FlaWorkerHydrateRequest } from '../../src/shared/fla-import-api';

vi.mock('electron', () => ({ BrowserWindow: class {} }));
const exec = promisify(execFile);

it('opens a local FLA through the formal preflight, exposes a bounded job and pages metadata without source bytes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cli-fla-'));
  const file = path.join(dir, '样本 素材.fla');
  const archive = new JSZip();
  archive.file('DOMDocument.xml', '<DOMDocument/>');
  const source = await archive.generateAsync({ type: 'nodebuffer' });
  await writeFile(file, source);
  const inspect = vi.fn(async (request: FlaWorkerStartRequest): Promise<FlaInspectionIR> => ({
    source: { format: 'fla', basename: request.source.basename, byteLength: request.source.byteLength, sha256: request.source.sha256,
      parser: { package: 'lifeart/fla-viewer', entrypoint: 'FLAParser.parse', commit: '048000ccab67469980b8dedd1fc2b65a02d2b164' } },
    document: { width: 100, height: 100, frameRate: 24, backgroundColor: '#fff' },
    media: [{ id: 'fla-media-image-test', name: '合法位图', sourceReference: 'example', bitmapDataReference: null,
      sourceFormat: 'png', width: 1, height: 1 }],
    sounds: [{ id: 'sound-test', name: '合法音频', href: 'sound.wav' }],
    timelines: [], compatibility: [], summary: { placedInstanceCount: 0, libraryOnlyMediaCount: 1 },
  }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const hydrate = vi.fn(async ({ bitmap }: FlaWorkerHydrateRequest) => ({ ...bitmap, width: 1, height: 1, payload: {
    mimeType: 'image/png' as const, width: 1, height: 1, bytes: Uint8Array.from(png),
    alpha: { kind: 'opaque' as const, zeroAlphaPixels: 0, partialAlphaPixels: 0 },
  } }));
  const manager = { inspect, hydrate, cancel: vi.fn() } as unknown as FlaParserWindowManager;
  const service = new FlaImportService(manager);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const cli = path.resolve('scripts/panda-live.cjs');
  let commit: FlaAssetCommitService | undefined;
  const senderFrame = { routingId: 7 };
  const sender = { id: 8, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const respond = (result: import('../../src/shared/desktop-automation-api').DesktopAutomationResult) =>
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    if (request.command.name === 'fla.raster.import' && commit) {
      void executeDesktopFlaRaster(request, request.command, {
        commitSelected: async input => ({ ok: true, status: 'completed', ...await commit!.commit(input) }),
      }, async () => undefined, () => true).then(result => {
        respond({ ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'Original acknowledgement lost.' });
        respond(result); // original authenticated sender, after the broker discarded its pending request
      });
      return;
    }
    const snapshot = store.getSnapshot()!;
    respond({ ok: true, data: { session: { sessionId: request.sessionId, projectId: snapshot.project.id,
      instanceId: store.getProjectInstanceId() }, project: { root: snapshot.projectRoot }, revision: snapshot.revision,
      desktopAvailability: { hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true } } });
  } };
  const libraryShelf = createArsenalShelf(dir);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, libraryShelf,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    userData: dir, cliFile: cli, appVersion: '0.1.0', flaInspection: createDesktopFlaInspectionJobs(service) });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const started = await run('fla.inspect.start', { sourcePath: file });
    expect(started).toMatchObject({ ok: true, data: { status: 'running', jobId: expect.any(String) } });
    const jobId = started.data.jobId;
    await vi.waitFor(async () => {
      const result = await run('fla.inspect.status', { jobId, limit: 1 });
      expect(result).toMatchObject({ ok: true, data: { status: 'completed', total: 2, nextOffset: 1, ingestMode: 'strict',
        candidates: [{ id: 'fla-media-image-test', kind: 'raster', width: 1 }] } });
      expect(result.data).not.toHaveProperty('ir');
      expect(JSON.stringify(result)).not.toContain('sourceReference');
    });
    expect(await run('fla.inspect.cancel', { jobId })).toMatchObject({ ok: true, data: { accepted: false, status: 'completed' } });
    const next = await run('fla.inspect.status', { jobId, offset: 1, limit: 1 });
    expect(next).toMatchObject({ ok: true, data: { nextOffset: null, candidates: [{ id: 'sound-test', kind: 'sound' }] } });
    expect(await readFile(file)).toEqual(source);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(hydrate).not.toHaveBeenCalled();
    const projectService = new ProjectService();
    const project = await projectService.createAt(dir, '位图目标', { name: '位图目标' });
    store.open(project.projectRoot, project.project);
    const before = store.getSnapshot()!;
    commit = new FlaAssetCommitService({ projectService, getSession: id => service.getSession(id),
      getCurrentProjectSnapshot: () => store.getSnapshot() });
    const info = await run('session.info', {});
    const done = await run('fla.inspect.status', { jobId, limit: 1 });
    const session = { sessionId: info.data.sessionId, projectId: project.project.id, instanceId: store.getProjectInstanceId() };
    const receipt = { session, operationId: randomUUID() };
    await libraryShelf.setAgentAccess(dir, { level: 3 });
    await expect(run('asset.import', { session, expectedRevision: before.revision, paths: [file] })).rejects.toThrow('L4');
    await libraryShelf.setAgentAccess(dir, { level: 5 });
    const params = { ...receipt, expectedRevision: before.revision, script: { units: [{ id: 'fla-bitmap',
      importFlaRaster: { inspectionSessionId: done.data.sessionId, sourceLabel: done.data.sourceLabel,
        sourceSha256: done.data.sourceSha256, mediaIds: [done.data.candidates[0].id] },
    }] } };
    const restricted = { ...receipt, operationId: randomUUID() };
    await libraryShelf.setAgentAccess(dir, { level: 4, projectId: randomUUID() });
    await run('production.submit', { ...params, ...restricted });
    await vi.waitFor(async () => expect(await run('production.status', restricted)).toMatchObject({
      data: { status: 'failed' },
    }));
    expect(store.getSnapshot()!.revision).toBe(before.revision);
    await libraryShelf.setAgentAccess(dir, { level: 4, projectId: session.projectId });
    await run('production.submit', params);
    await vi.waitFor(async () => expect(await run('production.status', receipt)).toMatchObject({ ok: true,
      data: { status: 'unknown', recoveryTarget: { kind: 'fla.raster.import', unitId: 'fla-bitmap' } } }));
    expect(await run('production.reconcile', receipt)).toMatchObject({ ok: true,
      data: { status: 'completed', steps: [{ id: 'fla-bitmap', status: 'succeeded', detailCount: 1 }] } });
    expect(await run('production.status', { ...receipt, unit: { id: 'fla-bitmap' } })).toMatchObject({ ok: true, data: {
      items: [{ kind: 'fla-raster', status: 'imported', mediaId: done.data.candidates[0].id, assetId: expect.any(String) }],
    } });
    expect(await run('production.submit', params)).toMatchObject({ ok: true, data: { status: 'completed' } });
    expect(store.history.getSnapshot().undoCount).toBe(1);
    const reopened = await projectService.open(project.projectRoot);
    expect(reopened.project.assets).toEqual(store.getSnapshot()?.project.assets);
    expect(await readFile(path.join(project.projectRoot, reopened.project.assets[0]!.relativePath))).toEqual(png);
    expect(hydrate).toHaveBeenCalledTimes(1);
    expect(await readFile(file)).toEqual(source);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project.assets).toEqual(before.project.assets);
  } finally {
    close();
    store.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it('cancels only the owned live inspection, retaining a cancelled receipt while the worker settles', async () => {
  let resolve!: (value: { ok: false; error: { code: 'USER_CANCELLED'; message: string } }) => void;
  const cancel = vi.fn(() => ({ accepted: true }));
  const jobs = createDesktopFlaInspectionJobs({
    inspectSource: async () => new Promise(done => { resolve = done; }),
    getSession: () => null,
    cancel,
  });
  try {
    const started = jobs.start('/local/example.fla');
    if (!started.ok) throw new Error(started.message);
    const jobId = started.data.jobId as string;
    await Promise.resolve();
    expect(jobs.cancel('different-id')).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(cancel).not.toHaveBeenCalled();
    expect(jobs.cancel(jobId)).toMatchObject({ ok: true, data: { accepted: true, status: 'cancelled' } });
    expect(cancel).toHaveBeenCalledWith({ requestId: jobId });
    expect(jobs.cancel(jobId)).toMatchObject({ ok: true, data: { accepted: true, status: 'cancelled' } });
    expect(jobs.start('/local/second.fla')).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    resolve({ ok: false, error: { code: 'USER_CANCELLED', message: 'cancelled' } });
    await vi.waitFor(() => expect(jobs.start('/local/second.fla')).toMatchObject({ ok: true }));
    expect(jobs.status(jobId, 0, 25)).toMatchObject({ ok: true, data: { status: 'cancelled' } });
    expect(jobs.cancel(jobId)).toMatchObject({ ok: true, data: { accepted: true, status: 'cancelled' } });
    expect(cancel).toHaveBeenCalledTimes(1);
  } finally {
    jobs.close();
  }
});

it('does not recast an already failed FLA inspection as cancelled', async () => {
  const cancel = vi.fn(() => ({ accepted: true }));
  const jobs = createDesktopFlaInspectionJobs({
    inspectSource: async () => ({ ok: false, error: { code: 'PARSER_CRASH', message: 'worker failed' } }),
    getSession: () => null,
    cancel,
  });
  try {
    const started = jobs.start('/local/example.fla');
    if (!started.ok) throw new Error(started.message);
    const jobId = started.data.jobId as string;
    await vi.waitFor(() => expect(jobs.status(jobId, 0, 25)).toMatchObject({ ok: true,
      data: { status: 'failed', error: { code: 'PARSER_CRASH' } } }));
    expect(jobs.cancel(jobId)).toMatchObject({ ok: true, data: { accepted: false, status: 'failed' } });
    expect(cancel).not.toHaveBeenCalled();
  } finally {
    jobs.close();
  }
});

it('discovers the real FLA render target, polls its preview and commits only the retained frame', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cli-snapshot-'));
  const file = path.join(dir, '复用 源.fla');
  const source = await readFile('tests/fixtures/fla-object-motion/R06-CHARACTER.fla');
  const png = await readFile('tests/fixtures/assets/熊猫 图片.png');
  await writeFile(file, source);
  const manager = {
    inspect: async (request: FlaWorkerStartRequest): Promise<FlaInspectionIR> => ({
      source: { format: 'fla', basename: request.source.basename, byteLength: request.source.byteLength, sha256: request.source.sha256,
        parser: { package: 'lifeart/fla-viewer', entrypoint: 'FLAParser.parse', commit: '048000ccab67469980b8dedd1fc2b65a02d2b164' } },
      document: { width: 640, height: 480, frameRate: 24, backgroundColor: '#fff' },
      media: [], timelines: [], compatibility: [], summary: { placedInstanceCount: 1, libraryOnlyMediaCount: 0 },
    }), cancel: vi.fn(),
  } as unknown as FlaParserWindowManager;
  const fla = new FlaImportService(manager);
  const rasterize = vi.fn(async () => ({ pngBytes: Uint8Array.from(png), width: 16, height: 12, pixelCount: 192 }));
  const snapshots = new FlaStaticSnapshotRenderSession({
    sourceLookup: { getSource: id => {
      const session = fla.getSession(id);
      return session?.sourceBytes ? { bytes: session.sourceBytes, basename: session.ir.source.basename, sha256: session.ir.source.sha256 } : null;
    } },
    rasterizer: { rasterize, cancel: () => false, close: () => undefined },
  });
  let samplePartPixels: Uint8Array | undefined;
  const parts = new FlaPartPreviewService({
    flaImportService: fla, renderSession: snapshots,
    rasterizer: { rasterize: async ({ width, height, pixelCount }) => ({ pngBytes: encodeRgbaPng({ width, height,
      data: samplePartPixels?.length === 4 * pixelCount ? samplePartPixels : Buffer.alloc(4 * pixelCount, 255) }), width, height, pixelCount }),
      cancel: () => false, close: () => undefined },
  });
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const cli = path.resolve('scripts/panda-live.cjs');
  const jobs = createDesktopFlaInspectionJobs(fla, snapshots, parts);
  let window: BrowserWindow | null = null;
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => window, userData: dir, cliFile: cli,
    appVersion: '0.1.0', flaInspection: jobs });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (command: string, params: Record<string, unknown>) => {
      const result = await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor), command, JSON.stringify(params)])
        .catch((error: { stdout: string }) => ({ stdout: error.stdout }));
      return JSON.parse(result.stdout);
    };
    const search = await run('library.search', { roots: [dir], extensions: ['fla'] });
    const expectedSource = search.data.candidates[0].sourceVersion;
    const card = { root: dir, relativePath: path.basename(file), expectedSource };
    const selected = await run('library.preview', { mode: 'select', candidates: [card] });
    const { data: { jobId } } = await run('fla.inspect.start', selected.data.results[0].nextCommand.params);
    const done = await vi.waitFor(async () => {
      const status = await run('fla.inspect.status', { jobId });
      expect(status).toMatchObject({ ok: true, data: { status: 'completed' } });
      return status.data;
    });
    const { data: directory } = await run('fla.inspect.catalog', { jobId, includeAuthoredStates: false });
    const scene = directory.candidates.find((entry: { catalogRole: string }) => entry.catalogRole === 'scene');
    expect(scene).toMatchObject({ catalogRole: 'scene', status: 'unverified', target: { kind: 'scene' } });
    expect(rasterize).not.toHaveBeenCalled();
    expect(await run('fla.inspect.preview', { jobId, candidateId: 'fla-render-target-0000000000000000' }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const render = async (symbolVisibility: { hiddenId?: string }) => {
      const started = await run('fla.inspect.preview', { jobId, candidateId: scene.target.renderTargetId, symbolVisibility });
      expect(started.ok).toBe(true);
      return vi.waitFor(async () => {
        const status = await run('fla.inspect.preview.status', { jobId, previewId: started.data.previewId });
        expect(status).toMatchObject({ ok: true, data: { status: 'completed', pngBase64: png.toString('base64') } });
        return status.data;
      });
    };
    const original = await render({});
    expect(original.symbolChoices.items).toHaveLength(2);
    rasterize.mockClear();
    const receipt = await render({ hiddenId: original.symbolChoices.items[1].id });
    const { previewId } = receipt;
    expect(rasterize).toHaveBeenCalledWith(expect.objectContaining({ svg: expect.stringContaining('<g opacity="0"') }));
    expect(rasterize).toHaveBeenCalledTimes(1);
    const projects = new ProjectService();
    const target = await projects.createAt(dir, '快照目标', { name: '快照目标' });
    store.open(target.projectRoot, target.project);
    const commit = new FlaStaticSnapshotCommitService({ projectService: projects, previewStore: snapshots,
      getCurrentProjectSnapshot: () => store.getSnapshot() });
    const { data: { sessionId } } = await run('session.info', {});
    const request = DesktopAutomationRendererRequestSchema.parse({
      requestId: previewId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 4000,
      command: { name: 'fla.snapshot.import', session: { sessionId, projectId: target.project.id,
        instanceId: store.getProjectInstanceId() }, expectedRevision: 0, jobId, previewId, inspectionSessionId: done.sessionId,
        snapshot: receipt.snapshot },
    });
    if (request.command.name !== 'fla.snapshot.import') throw new Error('Unexpected command');
    const result = await executeDesktopFlaSnapshot(request, request.command, { staticSnapshotCommit: value => commit.commit(value) },
      async () => undefined, () => true);
    expect(result).toMatchObject({ ok: true, data: { changed: true, status: 'imported', editorSynced: true } });
    const reopened = await projects.open(target.projectRoot);
    const asset = reopened.project.assets[0]!;
    expect(result).toMatchObject({ ok: true, data: { assetId: asset.id } });
    expect(await readFile(path.join(target.projectRoot, asset.relativePath))).toEqual(png);
    const beforeRead = store.getSnapshot();
    const imageService = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => store.getSnapshot() });
    const imageRequest = DesktopAutomationRendererRequestSchema.parse({ ...request,
      command: { name: 'asset.image.read', session: request.command.session, assetId: asset.id } });
    if (imageRequest.command.name !== 'asset.image.read') throw new Error('Unexpected command');
    expect(await readDesktopAssetImage(imageRequest, imageRequest.command, { readCanvasImage: value => imageService.read(value) }))
      .toMatchObject({ ok: true, data: { assetId: asset.id, width: 16, height: 12, bytesBase64: png.toString('base64') } });
    expect(store.getSnapshot()).toBe(beforeRead);
    // The PNG was released on import. Only the previously displayed metadata
    // can authorize a fresh render, and a changed raster must not be accepted.
    expect(jobs.snapshotSession(jobId, previewId)).toBeNull();
    const retry = { ...request.command, refreshExpired: true, expectedRevision: beforeRead!.revision };
    expect(await jobs.refreshSnapshot({ ...retry, previewId: randomUUID() })).toBeUndefined();
    expect(await jobs.refreshSnapshot({ ...retry, inspectionSessionId: randomUUID() })).toBeUndefined();
    expect(await jobs.refreshSnapshot({ ...retry, snapshot: { ...retry.snapshot,
      target: { ...retry.snapshot.target, userLabel: 'Changed' } } })).toBeUndefined();
    expect(await jobs.refreshSnapshot(request.command)).toBeUndefined();
    expect(rasterize).toHaveBeenCalledTimes(1);
    rasterize.mockResolvedValueOnce({ pngBytes: Uint8Array.from(encodeRgbaPng({ width: 16, height: 12,
      data: Buffer.alloc(16 * 12 * 4, 255) })), width: 16, height: 12, pixelCount: 192 });
    expect(await jobs.refreshSnapshot(retry)).toBeUndefined();
    const fresh = await jobs.refreshSnapshot(retry);
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(previewId);
    expect(jobs.snapshotSession(jobId, fresh!)).toBe(done.sessionId);
    expect(await jobs.refreshSnapshot({ ...retry, previewId: fresh! })).toBe(fresh);
    expect(rasterize).toHaveBeenCalledTimes(3);
    expect(rasterize).toHaveBeenLastCalledWith(expect.objectContaining({ svg: expect.stringContaining('<g opacity="0"') }));
    expect(snapshots.getConfirmedPreviewCount(done.sessionId)).toBe(1);
    const refreshed = DesktopAutomationRendererRequestSchema.parse({ ...request, command: { ...retry, previewId: fresh } });
    if (refreshed.command.name !== 'fla.snapshot.import') throw new Error('Unexpected command');
    const reuse = await executeDesktopFlaSnapshot(refreshed, refreshed.command, { staticSnapshotCommit: value => commit.commit(value) },
      async () => undefined, () => true);
    expect(reuse).toMatchObject({ ok: true, data: { assetId: asset.id, changed: false } });
    const partStart = await run('fla.inspect.parts', { jobId, purpose: 'graphic-instance', candidateId: scene.target.renderTargetId });
    expect(partStart).toMatchObject({ ok: true, data: { status: 'running' } });
    const { previewId: partId } = partStart.data;
    const plan = await vi.waitFor(async () => {
      const status = await run('fla.inspect.parts.status', { jobId, previewId: partId });
      if (status.data?.status === 'failed') throw new Error(JSON.stringify(status.data.error));
      expect(status).toMatchObject({ ok: true, data: { status: 'completed', capability: 'GRAPHIC_INSTANCES_READY' } });
      return status.data;
    });
    const unitId = plan.units[0].unitId;
    const graphicRequest = DesktopAutomationRendererRequestSchema.parse({ ...request,
      command: { name: 'fla.graphic.import', session: request.command.session, expectedRevision: beforeRead!.revision,
        jobId, previewId: partId, plan: { ...plan.plan, unitId } } });
    if (graphicRequest.command.name !== 'fla.graphic.import') throw new Error('Unexpected command');
    const graphics = new FlaGraphicInstanceCommitService({ projectService: projects, partPreviewService: parts,
      getCurrentProjectSnapshot: () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() }) });
    let graphicBudget = 0;
    const senderFrame = { routingId: 2 };
    const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: async (_channel: string, raw: unknown) => {
      const received = DesktopAutomationRendererRequestSchema.parse(raw);
      if (received.command.name !== 'fla.graphic.import') throw new Error('Unexpected command');
      graphicBudget = received.deadlineMs - Date.now();
      const result = await executeDesktopFlaGraphic(received, received.command,
        { commitGraphicInstance: value => graphics.commit(value) }, async () => undefined, () => true);
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: received.requestId, result });
    } };
    window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
    const { name, ...params } = graphicRequest.command;
    const graphicResult = await run(name, params);
    window = null;
    expect(graphicResult).toMatchObject({ ok: true, data: { changed: true, animationId: expect.any(String), editorSynced: true } });
    expect(graphicBudget).toBeGreaterThan(FLA_PART_PREVIEW_LIMITS.maxBatchWallTimeMs);
    const native = await projects.open(target.projectRoot);
    expect(native.project.animations).toContainEqual(expect.objectContaining({ id: graphicResult.ok && graphicResult.data.animationId }));
    // Identical canvas sizes can hide a tiny shoe or a completely transparent layer.
    samplePartPixels = new Uint8Array(4 * 480 * 320);
    samplePartPixels[(318 * 480 + 477) * 4 + 3] = 255;
    samplePartPixels[(319 * 480 + 479) * 4 + 3] = 255;
    const nativeParts = await run('fla.inspect.parts', { jobId, purpose: 'parts', candidateId: scene.target.renderTargetId, frameIndex: 0 });
    expect(nativeParts).toMatchObject({ ok: true, data: { status: 'running' } });
    const partsId = nativeParts.data.previewId;
    const partPlan = await vi.waitFor(async () => {
      const status = await run('fla.inspect.parts.status', { jobId, previewId: partsId });
      if (status.data?.status === 'failed') throw new Error(JSON.stringify(status.data.error));
      expect(status).toMatchObject({ ok: true, data: { status: 'completed', capability: 'EDITABLE_PARTS_READY' } });
      return status.data;
    });
    expect(partPlan.units[0]).not.toHaveProperty('visibleBounds');
    const measured = await run('fla.inspect.parts.status', { jobId, previewId: partsId, includeVisibleBounds: true });
    expect(measured.data.units[0]).toMatchObject({ width: 480, height: 320, visibleBounds: { x: 477, y: 318, width: 3, height: 2 } });
    expect(measured.data).not.toHaveProperty('image');
    samplePartPixels.fill(0);
    const verified = await run('library.preview', { candidates: [{ ...card, flaJobId: jobId }] });
    expect(verified).toMatchObject({ ok: true, data: { results: [{
      levels: { discover: 'supported', preview: 'unverified', understand: 'supported',
        use: 'supported', edit: 'supported', recompose: 'supported' },
      status: 'ready', flaSummary: { selectedContentVerified: false,
        partTarget: { renderTargetId: scene.target.renderTargetId, selectedFrameIndex: 0 } },
      capability: { flaContents: 'supported', image: 'unsupported', audio: 'unverified',
        editableParts: 'supported', independentRig: 'unverified', motionAndAssembly: 'unverified', directImport: 'supported' },
    }] } });
    await writeFile(path.join(dir, '另选档.fla'), source);
    expect(await run('library.preview', { candidates: [{ root: dir, relativePath: '另选档.fla', flaJobId: jobId }] }))
      .toMatchObject({ ok: true, data: { results: [{ status: 'unavailable', reason: 'FLA_INSPECTION_REQUIRED',
        capability: { flaContents: 'unverified', editableParts: 'unverified' } }] } });
    const create = new FlaCharacterCreateService({ projectService: projects, partPreviewService: parts,
      getCurrentProjectSnapshot: () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() }) });
    const sibling = directory.candidates.find((entry: { target: { kind: string } }) => entry.target.kind === 'graphic-symbol');
    const siblingStart = await run('fla.inspect.parts', { jobId, purpose: 'parts', candidateId: sibling.target.renderTargetId });
    const siblingKey = { jobId, previewId: siblingStart.data.previewId };
    const siblingStatus = await vi.waitFor(async () => {
      const response = await run('fla.inspect.parts.status', siblingKey);
      expect(response).toMatchObject({ ok: true, data: { status: 'completed' } });
      return response.data;
    });
    expect(await run('library.preview', { candidates: [{ ...card, flaJobId: jobId }] })).toMatchObject({
      data: { results: [{ capability: { editableParts: 'supported' } }] },
    });
    const olderPose = { jobId, previewId: partsId, unitId: partPlan.units[0].unitId };
    expect(await run('fla.inspect.parts.status', olderPose)).toMatchObject({
      ok: true, data: { confirmation: partPlan.confirmation, image: { unitId: olderPose.unitId } },
    });
    expect(parts.invalidatePart(done.sessionId, partPlan.plan.planId, olderPose.unitId)).toBe(true);
    expect(jobs.ownsCharacterParts(jobId, partsId, partPlan.confirmation)).toBe(false);
    expect(await run('fla.inspect.parts.status', olderPose)).toMatchObject({
      ok: true, data: { units: [expect.objectContaining({ partStatus: 'invalidated' }), expect.any(Object)] },
    });
    const invalidated = await run('fla.inspect.parts.status', { ...olderPose, includeVisibleBounds: true });
    expect(invalidated.data.units[0]).not.toHaveProperty('visibleBounds');
    expect(await run('fla.inspect.parts.refetch', { ...olderPose, unitId: 'part-000000000000' })).toMatchObject({ ok: false });
    const repaired = await run('fla.inspect.parts.refetch', olderPose);
    expect(repaired).toMatchObject({ ok: true, data: { status: 'completed', rasterCount: 2,
      refetchedUnitIds: [olderPose.unitId], image: { mimeType: 'image/png' } } });
    expect(jobs.ownsCharacterParts(jobId, partsId, partPlan.confirmation)).toBe(true);
    const measuredAgain = await run('fla.inspect.parts.status', { ...olderPose, includeVisibleBounds: true });
    expect(measuredAgain.data.units[0]).toHaveProperty('visibleBounds', null);
    expect(measuredAgain.data.units[1].visibleBounds).toEqual(measured.data.units[1].visibleBounds);
    expect((await run('fla.inspect.parts.status', siblingKey)).data).toEqual(siblingStatus);
    await run('fla.inspect.parts.cancel', siblingKey);
    expect((await run('fla.inspect.parts.status', olderPose)).data.confirmation).toEqual(partPlan.confirmation);
    const api = { createCharacterFromParts: async (value: Parameters<FlaCharacterCreateService['commit']>[0]) =>
      ({ ok: true as const, status: 'COMMITTED' as const, result: await create.commit(value) }), getCharacterCreateStatus: create.getStatus.bind(create) };
    const partsRequest = DesktopAutomationRendererRequestSchema.parse({ ...request, deadlineMs: Date.now() + 4000,
      command: { name: 'fla.parts.import', session: request.command.session, expectedRevision: store.getSnapshot()!.revision,
        jobId, previewId: partsId, title: 'FLA 原生角色', operationId: partsId, confirmation: partPlan.confirmation } });
    if (partsRequest.command.name !== 'fla.parts.import') throw new Error('Unexpected command');
    const partsResult = await executeDesktopFlaParts(partsRequest, partsRequest.command, api, async () => undefined, () => true);
    expect(partsResult).toMatchObject({ ok: true, data: { status: 'COMMITTED', editorSynced: true, characterId: expect.any(String) } });
    const statusRequest = DesktopAutomationRendererRequestSchema.parse({ ...partsRequest,
      command: { name: 'fla.parts.import.status', session: request.command.session, operationId: partsId } });
    if (statusRequest.command.name !== 'fla.parts.import.status') throw new Error('Unexpected command');
    expect(await readDesktopFlaPartsImportStatus(statusRequest, statusRequest.command, api))
      .toMatchObject({ ok: true, data: { status: 'COMMITTED', editorSynced: true } });
    const withCharacter = await projects.open(target.projectRoot);
    expect(withCharacter.project.characters).toContainEqual(expect.objectContaining({ mode: 'adaptive-parts', name: 'FLA 原生角色' }));
    expect(await readFile(file)).toEqual(source);
  } finally {
    close();
    parts.close();
    snapshots.close();
    store.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);

it('prepares a catalog-owned FLA range, cancels without writing, then imports a playable animation through the real CLI', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cli-sequence-'));
  const file = path.join(dir, '两帧 原稿.fla');
  const archive = await JSZip.loadAsync(await readFile('tests/fixtures/fla-object-motion/R06-CHARACTER.fla'));
  const xml = await archive.file('DOMDocument.xml')!.async('string');
  archive.file('DOMDocument.xml', xml.replace(/<DOMFrame index="0"[^>]*>[\s\S]*?<\/DOMFrame>/gu,
    frame => frame + frame.replace('index="0"', 'index="1"')));
  const source = await archive.generateAsync({ type: 'nodebuffer' });
  await writeFile(file, source);
  const manager = {
    inspect: async (request: FlaWorkerStartRequest): Promise<FlaInspectionIR> => ({
      source: { format: 'fla', basename: request.source.basename, byteLength: request.source.byteLength, sha256: request.source.sha256,
        parser: { package: 'lifeart/fla-viewer', entrypoint: 'FLAParser.parse', commit: '048000ccab67469980b8dedd1fc2b65a02d2b164' } },
      document: { width: 640, height: 480, frameRate: 24, backgroundColor: '#fff' },
      media: [], timelines: [], compatibility: [], summary: { placedInstanceCount: 1, libraryOnlyMediaCount: 0 },
    }), cancel: vi.fn(),
  } as unknown as FlaParserWindowManager;
  const fla = new FlaImportService(manager);
  const sourceLookup = { getSource: (id: string) => {
    const session = fla.getSession(id);
    return session?.sourceBytes ? { bytes: session.sourceBytes, ...session.ir.source } : null;
  } };
  let finishCancelled: (() => void) | undefined;
  let holdFirst = true;
  const rasterize = vi.fn(async () => {
    if (holdFirst) {
      holdFirst = false;
      await new Promise<void>(resolve => { finishCancelled = resolve; });
    }
    return { pngBytes: encodeRgbaPng({ width: 3, height: 3, data: Buffer.alloc(36, 255) }),
      width: 3, height: 3, pixelCount: 9 };
  });
  const rasterizer = { rasterize, cancel: () => { finishCancelled?.(); return true; }, close: () => undefined };
  const snapshots = new FlaStaticSnapshotRenderSession({ sourceLookup, rasterizer });
  const sequenceService = new FlaFrameSequenceService({ rasterizer });
  const jobs = createDesktopFlaInspectionJobs(fla, snapshots, undefined, {
    store: sequenceService, render: request => renderFlaFrameSequence({ sequenceService, sourceLookup }, request),
  });
  const projects = new ProjectService();
  const target = await projects.createAt(dir, '逐帧目标', { name: '逐帧目标' });
  store.open(target.projectRoot, target.project);
  const before = store.getSnapshot();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const cli = path.resolve('scripts/panda-live.cjs');
  let dispatchImport: ((value: unknown) => Promise<void>) | undefined;
  const senderFrame = { routingId: 9 };
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => { void dispatchImport?.(raw); } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli, appVersion: '0.1.0',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow, flaInspection: jobs });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (command: string, params: Record<string, unknown>) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor), command, JSON.stringify(params)])
        .catch((error: { stdout: string }) => ({ stdout: error.stdout }))).stdout);
    const { data: { jobId } } = await run('fla.inspect.start', { sourcePath: file });
    await vi.waitFor(async () => expect(await run('fla.inspect.status', { jobId }))
      .toMatchObject({ ok: true, data: { status: 'completed' } }));
    const { data: { candidates } } = await run('fla.inspect.catalog', { jobId, includeAuthoredStates: false });
    const scene = candidates.find((entry: { catalogRole: string }) => entry.catalogRole === 'scene').target;
    expect(scene.frameCount).toBeGreaterThanOrEqual(2);
    const range = { renderTargetId: scene.renderTargetId, startFrameIndex: 0, endFrameIndex: 1 };
    expect(await run('fla.inspect.sequence', { jobId, range: { ...range, endFrameIndex: scene.frameCount } }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await run('fla.inspect.sequence', { jobId, range: { ...range, renderTargetId: 'fla-render-target-0000000000000000' } }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const cancelled = (await run('fla.inspect.sequence', { jobId, range })).data.sequenceId;
    await vi.waitFor(() => expect(rasterize).toHaveBeenCalledOnce());
    expect(await run('fla.inspect.sequence.cancel', { jobId, sequenceId: cancelled }))
      .toMatchObject({ ok: true, data: { status: 'cancelled', accepted: true } });
    const { data: { sessionId } } = await run('session.info', {});
    const session = { sessionId, projectId: target.project.id, instanceId: store.getProjectInstanceId() };
    const params = { session, jobId, expectedRevision: 0, mode: 'animation', animationName: '两帧动作' };
    expect(await run('fla.sequence.import', { ...params, sequenceId: cancelled })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const { data: { sequenceId } } = await run('fla.inspect.sequence', { jobId, range });
    await vi.waitFor(async () => {
      const status = await run('fla.inspect.sequence.status', { jobId, sequenceId });
      expect(status).toMatchObject({ ok: true, data: { status: 'completed', completedFrameCount: 2 } });
      expect(status.data).not.toHaveProperty('sequence');
      expect(status.data).not.toHaveProperty('frames');
    });
    expect(store.getSnapshot()).toBe(before);
    const commit = new FlaFrameSequenceCommitService({
      projectService: projects, sequenceStore: sequenceService, getCurrentProjectSnapshot: () => store.getSnapshot(),
      getAnimationContext: async (id, renderTargetId) => {
        const data = fla.getSession(id)?.ir;
        return data && renderTargetId === scene.renderTargetId ? { source: data.source, target: scene,
          sourceFps: data.document.frameRate, documentCanvas: { width: data.document.width, height: data.document.height } } : null;
      },
    });
    const doCommit = vi.fn(commit.commit.bind(commit));
    let sequenceBudget = 0;
    dispatchImport = async raw => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name !== 'fla.sequence.import') throw new Error('Unexpected command');
      sequenceBudget = request.deadlineMs - Date.now();
      const result = await executeDesktopFlaSequence(request, request.command, { frameSequenceCommit: doCommit },
        async () => undefined, () => true);
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    };
    expect(await run('fla.sequence.import', { ...params, sequenceId, sequence: {} }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await run('fla.sequence.import', { ...params, sequenceId, expectedRevision: 1 }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(doCommit).not.toHaveBeenCalled();
    const result = await run('fla.sequence.import', { ...params, sequenceId });
    expect(sequenceBudget).toBeGreaterThan(FLA_PART_PREVIEW_LIMITS.maxBatchWallTimeMs);
    expect(result).toMatchObject({ ok: true, data: { editorSynced: true, savedRevision: 1, animationId: expect.any(String),
      frames: [{ frameIndex: 0, assetId: expect.any(String) }, { frameIndex: 1, assetId: expect.any(String) }] } });
    const reopened = await projects.open(target.projectRoot);
    expect(reopened.project.animations).toContainEqual(expect.objectContaining({
      id: result.data.animationId, name: '两帧动作', frames: [expect.anything(), expect.anything()],
    }));
    expect(store.getSnapshot()?.project.animations).toEqual(reopened.project.animations);
    expect(await run('fla.sequence.import', { ...params, sequenceId, expectedRevision: 1 })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(doCommit).toHaveBeenCalledOnce();
    expect(await readFile(file)).toEqual(source);
  } finally {
    close();
    sequenceService.close();
    snapshots.close();
    store.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);

it('previews a real embedded MP4 and finishes a pollable video import once, preserving the original FLA', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cli-video-'));
  const ffmpegPath = process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg';
  const ffprobePath = process.platform === 'win32' ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe';
  const ffmpeg = new FFmpegAdapter({ ffmpegPath, ffprobePath });
  const mp4Path = path.join(dir, 'clip.mp4');
  const file = path.join(dir, '内嵌短片.fla');
  const videoName = '灯光小样';
  await exec(ffmpegPath, ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=32x32:rate=12:duration=0.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1', mp4Path]);
  const clip = await readFile(mp4Path);
  const archive = new JSZip();
  archive.file('DOMDocument.xml', `<DOMDocument width="640" height="360" frameRate="24" xmlns="http://ns.adobe.com/xfl/2008/">
    <media><DOMVideoItem name="${videoName}" videoType="H264" fps="12" width="32" height="32" videoDataHRef="clip.dat"/></media>
    <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="Layer 1"><frames>
      <DOMFrame index="0" duration="6"><elements/></DOMFrame>
    </frames></DOMLayer></layers></DOMTimeline></timelines>
  </DOMDocument>`);
  archive.file('bin/clip.dat', Buffer.concat([Buffer.from([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4]), clip]));
  const source = await archive.generateAsync({ type: 'nodebuffer' });
  await writeFile(file, source);
  const manager = {
    inspect: async (request: FlaWorkerStartRequest): Promise<FlaInspectionIR> => ({
      source: { format: 'fla', basename: request.source.basename, byteLength: request.source.byteLength, sha256: request.source.sha256,
        parser: { package: 'lifeart/fla-viewer', entrypoint: 'FLAParser.parse', commit: '048000ccab67469980b8dedd1fc2b65a02d2b164' } },
      document: { width: 640, height: 360, frameRate: 24, backgroundColor: '#fff' },
      media: [], videos: [{ name: videoName, href: 'clip.dat', width: 32, height: 32, fps: 12 }],
      timelines: [], compatibility: [], summary: { placedInstanceCount: 0, libraryOnlyMediaCount: 0 },
    }), cancel: vi.fn(),
  } as unknown as FlaParserWindowManager;
  const fla = new FlaImportService(manager);
  const projects = new ProjectService();
  const target = await projects.createAt(dir, '视频目标', { name: '视频目标' });
  const emptyProject = new ShotService().create(target.project, { name: '目标镜头', durationMs: 1500 });
  await projects.save(target.projectRoot, emptyProject);
  const importer = new AssetImportService({ projectService: projects, videoProbe: ffmpeg,
    getCurrentProjectSnapshot: () => ({ project: emptyProject, revision: 0 }) });
  const reference = await importer.importCandidates({ projectRoot: target.projectRoot, project: emptyProject, baseRevision: 0,
    candidates: [{ sourcePath: mp4Path, declaredMimeType: 'video/mp4', referenceRange: { startMs: 150, endMs: 300 } }] });
  const referenceAsset = reference.results[0]?.asset;
  expect(referenceAsset).toMatchObject({ kind: 'video', videoTiming: { referenceRange: { startMs: 150, endMs: 300 } } });
  const project = reference.project;
  const shotId = project.shots.at(-1)!.id;
  store.open(target.projectRoot, project);
  const before = store.getSnapshot();
  const videos = new FlaEmbeddedVideoService({ flaImportService: fla, projectService: projects, ffmpegAdapter: ffmpeg,
    getCurrentProjectSnapshot: () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() }),
  });
  const importVideo = vi.fn(videos.importFromFlaSessionRequest.bind(videos));
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 9 };
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name !== 'fla.video.import') throw new Error('Unexpected editor command');
      const command = request.command;
      void gate.then(async () => {
        const result = await executeDesktopFlaVideo(request, command, { importVideo }, async () => undefined, () => true);
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      });
    } };
  const jobs = createDesktopFlaInspectionJobs(fla, undefined, undefined, undefined, videos);
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli, appVersion: '0.1.0',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow, flaInspection: jobs });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (command: string, params: Record<string, unknown>) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor), command, JSON.stringify(params)])
        .catch((error: { stdout: string }) => ({ stdout: error.stdout }))).stdout);
    const { data: { jobId } } = await run('fla.inspect.start', { sourcePath: file });
    await vi.waitFor(async () => expect(await run('fla.inspect.status', { jobId })).toMatchObject({
      ok: true, data: { status: 'completed', candidates: [{ kind: 'video', name: videoName, width: 32, height: 32 }] },
    }));
    const { data: { previewId } } = await run('fla.inspect.video', { jobId, videoName });
    await vi.waitFor(async () => {
      const preview = await run('fla.inspect.video.status', { jobId, previewId });
      expect(preview).toMatchObject({ ok: true, data: { status: 'completed', mimeType: 'image/png', bytesBase64: expect.any(String) } });
      expect(Buffer.from(preview.data.bytesBase64, 'base64').subarray(1, 4).toString()).toBe('PNG');
    }, { timeout: 4000 });
    expect(store.getSnapshot()).toBe(before);
    const { data: { sessionId } } = await run('session.info', {});
    const operationId = randomUUID();
    const params = { jobId, operationId, shotId, expectedRevision: 0, videoName, startTimeMs: 200, includeAudio: false,
      session: { sessionId, projectId: project.id, instanceId: store.getProjectInstanceId() } };
    expect(await run('fla.video.import', { ...params, videoName: '未匹配' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await run('fla.video.import', params)).toMatchObject({ ok: true, data: { operationId, status: 'running' } });
    expect(await run('fla.video.import', params)).toMatchObject({ ok: true, data: { status: 'running' } });
    expect(await run('fla.video.import', { ...params, startTimeMs: 250 })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await run('fla.video.import.status', { operationId })).toMatchObject({ ok: true, data: { status: 'running' } });
    release();
    const result = await vi.waitFor(async () => {
      const status = await run('fla.video.import.status', { operationId });
      expect(status).toMatchObject({ ok: true, data: { status: 'completed',
        result: { ok: true, data: { savedRevision: 1, editorSynced: true, videoAssetId: expect.any(String), layerId: expect.any(String) } } } });
      return status.data.result.data;
    }, { timeout: 4000 });
    expect(importVideo).toHaveBeenCalledOnce();
    const reopened = await projects.open(target.projectRoot);
    const asset = reopened.project.assets.find(item => item.id === result.videoAssetId);
    expect(asset).toMatchObject({ kind: 'video', width: 32, height: 32 });
    expect(asset?.id).not.toBe(referenceAsset?.id);
    expect(asset?.sha256).toBe(referenceAsset?.sha256);
    if (asset?.kind !== 'video') throw new Error('Missing embedded video');
    expect(asset.videoTiming.referenceRange).toBeUndefined();
    expect(asset.videoTiming.presentationTicks).toHaveLength(6);

    expect(reopened.project.shots.find(shot => shot.id === shotId)?.layers).toContainEqual(
      expect.objectContaining({ id: result.layerId, startTimeMs: 200, source: { kind: 'video', assetId: result.videoAssetId } }),
    );
    expect(await readFile(path.join(target.projectRoot, asset!.relativePath))).toEqual(clip);
    expect(await readFile(file)).toEqual(source);
    expect(store.getSnapshot()?.project).toEqual(reopened.project);
  } finally {
    release();
    close();
    await videos.dispose();
    store.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
