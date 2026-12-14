import { FlaCharacterCreateService } from '../../src/main/services/FlaCharacterCreateService';
import { executeDesktopFlaParts, readDesktopFlaPartsImportStatus } from '../../src/renderer/shell/desktopAutomationFlaParts';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IpcMain } from 'electron';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFlaInspectionJobs } from '../../src/main/ipc/desktop-automation-fla';
import { FlaAssetCommitService } from '../../src/main/services/FlaAssetCommitService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetCanvasImageService } from '../../src/main/services/AssetCanvasImageService';
import { readDesktopAssetImage } from '../../src/renderer/shell/desktopAutomationAssetImage';
import { executeDesktopFlaRaster, executeDesktopFlaSnapshot } from '../../src/renderer/shell/desktopAutomationFlaRaster';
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
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
    userData: dir, cliFile: cli, appVersion: '0.1.0', flaInspection: createDesktopFlaInspectionJobs(service) });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (command: string, params: Record<string, unknown>) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor), command, JSON.stringify(params)])).stdout);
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
    const commit = new FlaAssetCommitService({ projectService, getSession: id => service.getSession(id),
      getCurrentProjectSnapshot: () => store.getSnapshot() });
    const info = await run('session.info', {});
    const done = await run('fla.inspect.status', { jobId, limit: 1 });
    const request = DesktopAutomationRendererRequestSchema.parse({
      requestId: jobId, sessionId: info.data.sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 4000,
      command: { name: 'fla.raster.import', session: { sessionId: info.data.sessionId, projectId: project.project.id,
        instanceId: store.getProjectInstanceId() }, expectedRevision: 0, mediaIds: [done.data.candidates[0].id],
        inspectionSessionId: done.data.sessionId, sourceLabel: done.data.sourceLabel, sourceSha256: done.data.sourceSha256 },
    });
    if (request.command.name !== 'fla.raster.import') throw new Error('Unexpected command');
    const result = await executeDesktopFlaRaster(request, request.command, {
      commitSelected: async input => ({ ok: true, status: 'completed', ...await commit.commit(input) }),
    }, async () => undefined, () => true);
    expect(result).toMatchObject({ ok: true, data: { changed: true, editorSynced: true, results: [{ status: 'imported' }] } });
    const reopened = await projectService.open(project.projectRoot);
    expect(reopened.project.assets).toEqual(store.getSnapshot()?.project.assets);
    expect(await readFile(path.join(project.projectRoot, reopened.project.assets[0]!.relativePath))).toEqual(png);
    expect(hydrate).toHaveBeenCalledTimes(1);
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
  const parts = new FlaPartPreviewService({
    flaImportService: fla, renderSession: snapshots,
    rasterizer: { rasterize: async ({ width, height, pixelCount }) => ({ pngBytes: encodeRgbaPng({ width, height,
      data: Buffer.alloc(4 * pixelCount, 255) }), width, height, pixelCount }),
      cancel: () => false, close: () => undefined },
  });
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null, userData: dir, cliFile: cli,
    appVersion: '0.1.0', flaInspection: createDesktopFlaInspectionJobs(fla, snapshots, parts) });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (command: string, params: Record<string, unknown>) => {
      const result = await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor), command, JSON.stringify(params)])
        .catch((error: { stdout: string }) => ({ stdout: error.stdout }));
      return JSON.parse(result.stdout);
    };
    const { data: { jobId } } = await run('fla.inspect.start', { sourcePath: file });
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
    const { data: { previewId } } = await run('fla.inspect.preview', { jobId, candidateId: scene.target.renderTargetId });
    const receipt = await vi.waitFor(async () => {
      const status = await run('fla.inspect.preview.status', { jobId, previewId });
      expect(status).toMatchObject({ ok: true, data: { status: 'completed', pngBase64: png.toString('base64') } });
      return status.data;
    });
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
    const graphicResult = await executeDesktopFlaGraphic(graphicRequest, graphicRequest.command,
      { commitGraphicInstance: value => graphics.commit(value) }, async () => undefined, () => true);
    expect(graphicResult).toMatchObject({ ok: true, data: { changed: true, animationId: expect.any(String), editorSynced: true } });
    const native = await projects.open(target.projectRoot);
    expect(native.project.animations).toContainEqual(expect.objectContaining({ id: graphicResult.ok && graphicResult.data.animationId }));
    const nativeParts = await run('fla.inspect.parts', { jobId, purpose: 'parts', candidateId: scene.target.renderTargetId, frameIndex: 0 });
    expect(nativeParts).toMatchObject({ ok: true, data: { status: 'running' } });
    const partsId = nativeParts.data.previewId;
    const partPlan = await vi.waitFor(async () => {
      const status = await run('fla.inspect.parts.status', { jobId, previewId: partsId });
      if (status.data?.status === 'failed') throw new Error(JSON.stringify(status.data.error));
      expect(status).toMatchObject({ ok: true, data: { status: 'completed', capability: 'EDITABLE_PARTS_READY' } });
      return status.data;
    });
    const create = new FlaCharacterCreateService({ projectService: projects, partPreviewService: parts,
      getCurrentProjectSnapshot: () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() }) });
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
