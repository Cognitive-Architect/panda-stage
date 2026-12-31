import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ShotService } from '../../src/domain/services/ShotService';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ExportQueue, exportQueueForegroundBlocked } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { resolveMediaToolPaths } from '../../src/main/services/production-resources';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesDeliveryService } from '../../src/main/services/SeriesDeliveryService';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { QueuePageSchema } from '../../src/shared/export-queue';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

function syntheticWave() {
  const rate = 8000;
  const bytes = Buffer.alloc(44 + rate * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < rate; i++) bytes.writeInt16LE(Math.round(2000 * Math.sin(2 * Math.PI * 370 * i / rate)), 44 + i * 2);
  return bytes;
}

it('retains the normal foreground, capture and shutdown queue holds', () => {
  const idle = { editorAvailable: false, episodeWorker: false, captureActive: false, quitting: false };
  expect(exportQueueForegroundBlocked(idle)).toBe(true);
  expect(exportQueueForegroundBlocked({ ...idle, editorAvailable: true })).toBe(false);
  expect(exportQueueForegroundBlocked({ ...idle, episodeWorker: true })).toBe(false);
  expect(exportQueueForegroundBlocked({ ...idle, episodeWorker: true, captureActive: true })).toBe(true);
  expect(exportQueueForegroundBlocked({ ...idle, episodeWorker: true, quitting: true })).toBe(true);
});

it('allows the explicit episode worker to publish a saved delivery through the original authenticated queue even without a main window', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-episode-worker-delivery-'));
  const projects = new ProjectService();
  const width = 64, height = 36;
  const pixels = Uint8Array.from({ length: width * height * 4 }, (_, i) => i % 4 === 3 ? 255 : 48);
  const pngBytes = Uint8Array.from(encodeRgbaPng({ width, height, data: pixels }));
  const render = vi.fn<FrameRenderer['renderFrame']>(async request => ({ ...request, width, height, pngBytes }));
  const renderer: FrameRenderer = { loadProbe: async () => { throw new Error('Expected formal export only'); },
    loadFormal: async ({ jobId }) => ({ jobId, acknowledged: true }), renderFrame: render, cancelJob: () => false };
  const require = createRequire(import.meta.url);
  const tools = resolveMediaToolPaths({ isPackaged: false, resourcesPath: directory,
    resolvePackageJson: name => require.resolve(name + '/package.json') });
  const adapter = new FFmpegAdapter(tools);
  const exporter = new ExportService(renderer, new FileSystemService(path.join(directory, 'work'), {
    inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
  }), adapter);
  const start = vi.spyOn(exporter, 'startFormalExport');
  const store = new ExportQueueStore(path.join(directory, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  const state = { editorAvailable: false, episodeWorker: true, captureActive: false, quitting: false };
  const queue = new ExportQueue(store, exporter, () => exportQueueForegroundBlocked(state));
  let close: (() => void) | undefined;
  try {
    await queue.open();
    const original = await projects.createAt(directory, 'saved-episode', { name: 'Saved episode' });
    const project = new ShotService().create(original.project, { name: 'Native shot', durationMs: 1000 });
    const bytes = syntheticWave(), assetId = randomUUID();
    const relativePath = 'assets/tone.wav';
    await writeFile(path.join(original.projectRoot, relativePath), bytes);
    const saved = await projects.save(original.projectRoot, { ...project, assets: [{ id: assetId, kind: 'audio', name: 'Test tone',
      relativePath, mimeType: 'audio/wav', durationMs: 1000, sha256: createHash('sha256').update(bytes).digest('hex') }],
      shots: project.shots.map(shot => ({ ...shot, audioClips: [{ id: randomUUID(), name: 'Test tone', assetId,
        role: 'sfx', startMs: 0, endMs: 1000, offsetMs: 0, volume: 1 }] })) });
    const sourcePath = path.join(saved.projectRoot, 'project.json');
    const sourceBytes = await readFile(sourcePath);
    const service = new SeriesDeliveryService(projects, queue, () => false);
    close = await startDesktopAutomation({ ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }) as unknown as IpcMain,
      getWindow: () => null, userData: directory, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: 'test',
      seriesDelivery: service, allowWindowlessSeriesDelivery: () => state.episodeWorker && !state.quitting, queueReady: Promise.resolve(), exportQueue: { worker: queue, snapshot: () => null } });
    const descriptor = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, descriptor));
    const info = (await run('session.info')).data;
    expect(info.editorReady).toBe(false);
    const request = async (action: object) => (await run('series.delivery', { sessionId: info.sessionId, action })).data;
    const capability = async () => (await run('capabilities', { prefix: 'series.delivery' })).data.commands[0];
    expect(await capability()).toMatchObject({ requiresEditor: false, requiresProject: false, availability: { status: 'conditional' } });
    await expect(run('query', { target: { kind: 'project' } })).rejects.toThrow('editor window is unavailable');
    await expect(run('series.delivery', { sessionId: randomUUID(), action: { kind: 'list-source', root: saved.projectRoot } }))
      .rejects.toThrow('current desktop session');
    state.episodeWorker = false;
    expect(await capability()).toMatchObject({ availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' } });
    await expect(request({ kind: 'list-source', root: saved.projectRoot })).rejects.toThrow('editor window is unavailable');
    state.episodeWorker = true;
    state.quitting = true;
    await expect(request({ kind: 'list-source', root: saved.projectRoot })).rejects.toThrow('editor window is unavailable');
    state.quitting = false;
    const source = await request({ kind: 'list-source', root: saved.projectRoot });
    expect(source).toMatchObject({ projectId: saved.project.id, sourceSignature: createHash('sha256').update(sourceBytes).digest('hex') });
    const batch = { batchId: randomUUID(), directory, pattern: '{preset}', sources: [{
      projectRoot: source.root, projectId: source.projectId, expectedUpdatedAt: source.updatedAt, expectedSourceSignature: source.sourceSignature,
      presets: [{ id: randomUUID(), label: 'headless', format: 'mp4', output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height } }],
    }] };
    const planned = await request({ kind: 'preview', batch });
    expect(planned.results[0]).toMatchObject({ durationMs: 1000, conflict: false });
    expect(start).not.toHaveBeenCalled();
    expect(QueuePageSchema.parse(await request({ kind: 'status', batchId: batch.batchId })).items).toHaveLength(0);
    await request({ kind: 'submit', batch });
    const status = async () => QueuePageSchema.parse(await request({ kind: 'status', batchId: batch.batchId })).items[0];
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: 'completed', attempts: 1 }), { timeout: 10_000 });
    const job = (await status())!;
    expect(job.series?.sourceSignature).toBe(source.sourceSignature);
    expect(start).toHaveBeenCalledOnce();
    expect(render).toHaveBeenCalled();
    expect(await adapter.probeVideo(job.outputPath)).toMatchObject({ frameCount: 24, hasAudio: true, width, height });
    const { stdout } = await promisify(execFile)(tools.ffmpegPath, ['-v', 'error', '-i', job.outputPath,
      '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { encoding: 'buffer' });
    expect(stdout.length).toBeGreaterThanOrEqual(8000 * 2);
    const rail = Array.from({ length: 1600 }, (_, i) => Math.abs(stdout.readInt16LE((i + 1000) * 2)));
    expect(Math.max(...rail)).toBeGreaterThan(100);
    expect((await run('job.status', { jobId: job.jobId })).data).toMatchObject({ jobId: job.jobId, jobType: 'queue', status: 'completed' });
    await request({ kind: 'submit', batch });
    expect(start).toHaveBeenCalledOnce();

    // A real foreground capture still owns the renderer, even in worker mode.
    state.captureActive = true;
    const cancelled = { ...batch, batchId: randomUUID(), pattern: 'cancelled-{preset}' };
    await request({ kind: 'submit', batch: cancelled });
    const cancelledStatus = async () => QueuePageSchema.parse(await request({ kind: 'status', batchId: cancelled.batchId })).items[0];
    await vi.waitFor(async () => expect(await cancelledStatus()).toMatchObject({ state: 'queued' }));
    const pending = (await cancelledStatus())!;
    await request({ kind: 'cancel-item', batchId: cancelled.batchId, jobId: pending.jobId });
    await vi.waitFor(async () => expect(await cancelledStatus()).toMatchObject({ state: 'cancelled' }));
    expect(start).toHaveBeenCalledOnce();
    expect((await readdir(directory)).some(name => name.startsWith('cancelled-') && name.endsWith('.mp4'))).toBe(false);
    expect(await readFile(sourcePath)).toEqual(sourceBytes);
    expect(await readFile(path.join(saved.projectRoot, relativePath))).toEqual(bytes);
  } finally { close?.(); queue.close(); await rm(directory, { recursive: true, force: true }); }
}, 20_000);
