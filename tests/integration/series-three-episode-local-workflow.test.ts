import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { resolveMediaToolPaths } from '../../src/main/services/production-resources';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesDeliveryService } from '../../src/main/services/SeriesDeliveryService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { QueuePageSchema } from '../../src/shared/export-queue';
import { SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';

function syntheticVoice() {
  const rate = 8000, samples = rate / 2;
  const wav = Buffer.alloc(44 + 2 * samples);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(2400 * Math.sin(i / 3)), i * 2 + 44);
  return wav;
}

it.each(['preparing', 'rendering'] as const)('hands two frozen local episodes over at %s while a third keeps its editable unvoiced cut', async phase => {
  const folder = await mkdtemp(path.join(tmpdir(), 'series-three-local-'));
  const projects = new ProjectService();
  const journal = path.join(folder, 'production'), store = new ExportQueueStore(path.join(folder, 'export-queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  let queue: ExportQueue | undefined;
  try {
    const source = await projects.createAt(folder, '系列样板', { name: '系列样板' });
    const audio = syntheticVoice();
    const assetId = randomUUID(), slotId = randomUUID(), relativePath = 'assets/fixture-voice.wav';
    await writeFile(path.join(source.projectRoot, relativePath), audio);
    const pilot = (await projects.save(source.projectRoot, { ...source.project, assets: [...source.project.assets, {
      id: assetId, kind: 'audio', mimeType: 'audio/wav', durationMs: 500, relativePath, name: '指定需用录音',
      sha256: createHash('sha256').update(audio).digest('hex'),
    }] })).project;
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
      slots: [{ id: slotId, label: '需要开场声音', kind: 'voice' as const, required: true, dialogueOrdinal: 1 }] };
    const template = await projects.saveAsTemplate({ projectRoot: source.projectRoot, project: pilot, revision: 0,
      parentDirectory: folder, templateName: '共同使用的系列样板', series });
    const batchId = randomUUID(), deliveryBatchId = randomUUID();
    const metric = { kind: 'model-call' } as const;
    const input = (['quality', 'deadline', 'balanced'] as const).map((productionPolicy, index) => ({
      name: ['待交粗剪', '急需交付', '缺开场录音'][index]!, productionPolicy,
      episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId, productionOrder: index + 1,
        storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const,
        ...(index < 2 ? { bindings: { [slotId]: assetId } } : {}) },
      input: { script: `镜头：第 ${index + 1} 集的门口\n时长：1s\n出场：张三\n对白：\n张三：独立的第 ${index + 1} 集开场。`, allowPartial: true },
    }));
    let production = new SeriesProductionService(journal, projects);
    await production.command({ kind: 'submit', value: { batchId, parentDirectory: folder, templateRoot: template.projectRoot, episodes: input,
      brief: { source: 'authorized-text', goal: '逐集保留原对白', freedom: 'faithful', mustKeep: ['未完成的对白留在工程'],
        deliverables: ['editable-cut', 'preview'], priority: { kind: 'rough-cuts' }, budget: {} },
      quotaPolicy: { limits: [{ metric, units: 6 }], episodes: [
        { episodeId: input[2]!.episode.episodeId, authorizationRef: 'local-partial-only', limits: [{ metric, units: 4 }] },
      ] },
    } });
    await production.settled(batchId);
    const written = SeriesBatchReceiptSchema.parse(await production.command({ kind: 'status', batchId }));
    const [first, urgent, incomplete] = written.episodes;
    if (!first?.projectRoot || !urgent?.projectRoot || !incomplete?.projectRoot || !incomplete.projectId) throw new Error('Expected three saved projects.');
    expect(written.episodes.map(row => [row.state, row.productionPolicy])).toEqual([
      ['completed', 'quality'], ['completed', 'deadline'], ['partial', 'balanced'],
    ]);
    const operation = { episodeId: incomplete.episodeId, operationId: randomUUID(), authorizationRef: 'local-partial-only', executorId: 'local-fixture' };
    await production.command({ kind: 'quota', batchId, operation: { ...operation, action: 'reserve', amounts: [{ metric, units: 2 }] } });
    await production.command({ kind: 'quota', batchId, operation: { ...operation, action: 'record-unknown', evidenceRef: 'no-provider-result-in-fixture' } });
    const missingProjectFile = path.join(incomplete.projectRoot, 'project.json');
    const originalMissing = await readFile(missingProjectFile);
    const originalJournal = await readFile(path.join(journal, batchId + '.json'));
    const require = createRequire(import.meta.url);
    const paths = resolveMediaToolPaths({ isPackaged: false, resourcesPath: folder, resolvePackageJson: name => require.resolve(`${name}/package.json`) });
    const media = new FFmpegAdapter(paths);
    const width = 64, height = 36;
    const pixels = Uint8Array.from({ length: width * height * 4 }, (_, i) => i % 4 === 3 ? 255 : 28 + (i % 4) * 10);
    const pngBytes = Uint8Array.from(encodeRgbaPng({ width, height, data: pixels }));
    let unblock!: () => void;
    const firstTurn = new Promise<void>(resolve => { unblock = resolve; });
    let entered = false, held = false;
    const hold = async (stage: typeof phase) => {
      if (stage !== phase || held) return;
      held = true; entered = true;
      await firstTurn;
    };
    const renderer: FrameRenderer = {
      prepareJob: () => hold('preparing'),
      loadProbe: async () => { throw new Error('Unexpected nonformal render'); },
      loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
      renderFrame: async request => {
        await hold('rendering');
        return { ...request, width, height, pngBytes };
      },
      cancelJob: () => { unblock(); return true; },
    };
    const exporter = new ExportService(renderer, new FileSystemService(path.join(folder, 'render'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    }), media);
    const started = vi.spyOn(exporter, 'startFormalExport');
    queue = new ExportQueue(store, exporter);
    await queue.open();
    await queue.command({ kind: 'pause' });
    let delivery = new SeriesDeliveryService(projects, queue);
    const available = [first, urgent] as const;
    const sources = await Promise.all(available.map(async episode => {
      const identity = await delivery.command({ kind: 'list-source', root: episode.projectRoot! });
      if (!('sourceSignature' in identity) || !identity.sourceSignature || !identity.root || !identity.projectId || !identity.updatedAt)
        throw new Error('No frozen source identity.');
      return { projectRoot: identity.root, projectId: identity.projectId, expectedUpdatedAt: identity.updatedAt,
        expectedSourceSignature: identity.sourceSignature,
        presets: [{ id: randomUUID(), label: '本机粗剪', format: 'mp4' as const, approval: { kind: 'rough-cut' as const },
          output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height } }] };
    }));
    const deliveryBatch = { batchId: deliveryBatchId, directory: folder, pattern: '{episode}-{sequence}-{preset}', startPaused: true, sources };
    const receipt = await delivery.command({ kind: 'submit', batch: deliveryBatch });
    expect(receipt).toMatchObject({ results: [{ projectId: first.projectId }, { projectId: urgent.projectId }] });
    const view = async () => QueuePageSchema.parse(await delivery.command({ kind: 'status', batchId: deliveryBatchId }));
    await vi.waitFor(async () => expect((await view()).counts).toEqual({ paused: 2 }), { timeout: 5_000 });
    const ordered = (await view()).items;
    expect(ordered.map(row => row.projectId)).toEqual([first.projectId, urgent.projectId]);
    for (const row of ordered) await queue.command({ kind: 'resume', jobId: row.jobId });
    const [normal, promoted] = ordered;
    if (!normal || !promoted) throw new Error('Expected two exact frozen jobs.');
    const review = available.map((episode, index) => ({ episodeId: episode.episodeId, deliveryBatchId,
      jobId: ordered[index]!.jobId, expectedSourceSignature: sources[index]!.expectedSourceSignature }));
    expect((await store.candidate(promoted.snapshotId!, promoted.jobId)).project.id).toBe(urgent.projectId);
    queue.close();
    queue = new ExportQueue(store, exporter);
    await queue.open();
    delivery = new SeriesDeliveryService(projects, queue);
    production = new SeriesProductionService(journal, projects, undefined, undefined, folder, async () => delivery);
    expect(await view()).toMatchObject({ paused: true, items: [
      { jobId: normal.jobId, attempts: 0 }, { jobId: promoted.jobId, attempts: 0 },
    ] });
    expect(started).not.toHaveBeenCalled();
    const takeover = () => production.command({ kind: 'takeover', batchId, episodeId: incomplete.episodeId,
      projectId: incomplete.projectId!, projectRoot: incomplete.projectRoot! });
    const pending = await takeover();
    expect(pending.takeover).toMatchObject({ originalOperationId: input[2]!.episode.operationId, next: 'review-local-gaps',
      saved: { state: 'matches-receipt' }, quota: { external: 'paused', totals: [{ used: 0, unknown: 2 }],
        operations: [{ episodeId: incomplete.episodeId, state: 'unknown' }] } });
    const before = await production.command({ kind: 'review-cuts', batchId, sceneEpisodeId: incomplete.episodeId, deliveries: review });
    expect(before.review).toMatchObject({ localProviderCalls: 0, deliveries: [{ state: 'not-started' }, { state: 'not-started' }] });
    const missingCut = before.review?.episodes.find(row => row.episodeId === incomplete.episodeId);
    expect(missingCut).toMatchObject({ state: 'partial',
      cut: { projectId: incomplete.projectId, kind: 'editable-rough-cut' },
      sceneCoverage: { audioReview: 'not-listened', scenes: [{ occurrences: [{ voice: 'pending', pendingLineIds: [expect.any(String)] }] }] },
      gaps: expect.arrayContaining([expect.objectContaining({ kind: 'voice', status: 'silent-draft' })]),
    });
    await queue.command({ kind: 'resume' });
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5_000 });
    expect((await view()).items.find(row => row.jobId === normal.jobId)).toMatchObject({ state: 'running', phase });
    // The incomplete episode remains available for local preparation and
    // evidence inspection while the scarce formal renderer is in use.
    const interleaved = await production.command({ kind: 'review-cuts', batchId, sceneEpisodeId: incomplete.episodeId });
    expect(interleaved.review?.episodes.find(row => row.episodeId === incomplete.episodeId))
      .toMatchObject({ state: 'partial', cut: { projectId: incomplete.projectId } });
    expect((await view()).items.find(row => row.jobId === normal.jobId)).toMatchObject({ state: 'running' });
    await delivery.command({ kind: 'urgent-item', batchId: deliveryBatchId, jobId: promoted.jobId, urgent: true });
    if (phase === 'preparing') {
      expect((await view()).items.find(row => row.jobId === normal.jobId)).toMatchObject({ state: 'running', phase: 'preparing' });
      unblock();
    }
    // Native cancellation may finish fast enough to start the priority job;
    // keep checking the original receipt, never infer completion from a draw.
    await vi.waitFor(async () => {
      const relinquished = (await view()).items.find(row => row.jobId === normal.jobId);
      expect(relinquished).toMatchObject({ state: 'queued', hasStarted: true, attempts: 0 });
      expect(relinquished).not.toHaveProperty('completedAt');
    }, { timeout: 5_000 });
    await expect(readFile(normal.outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await vi.waitFor(async () => expect((await view()).counts).toEqual({ completed: 2 }), { timeout: 25_000, interval: 100 });
    expect(started.mock.calls.map(([frozen]) => frozen.candidate.project.id)).toEqual([first.projectId, urgent.projectId, first.projectId]);
    expect(await delivery.command({ kind: 'submit', batch: deliveryBatch })).toMatchObject({
      results: [{ jobId: normal.jobId, existing: true }, { jobId: promoted.jobId, existing: true }],
    });
    expect((await production.command({ kind: 'review-cuts', batchId, deliveries: review })).review?.deliveries)
      .toMatchObject([{ state: 'completed', next: 'skip-completed' }, { state: 'completed', next: 'skip-completed' }]);
    for (const row of [normal, promoted]) {
      const inspected = await delivery.command({ kind: 'inspect-artifact', jobId: row.jobId });
      expect(inspected).toMatchObject({ verification: 'verified', handback: { file: 'original-verified',
        savedProject: { status: 'frozen-version' }, audioTrack: 'recorded-present', disposition: 'rough-cut', listening: 'unverified' } });
      expect(await media.probeVideo(row.outputPath)).toMatchObject({ width, height, hasAudio: true });
    }
    expect(await takeover()).toEqual(pending);
    expect(await readFile(missingProjectFile)).toEqual(originalMissing);
    expect(await readFile(path.join(journal, batchId + '.json'))).toEqual(originalJournal);
    expect(started).toHaveBeenCalledTimes(3);
  } finally {
    queue?.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
  }
}, 40_000);
