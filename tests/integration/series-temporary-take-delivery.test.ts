import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { ShotService } from '../../src/domain/services/ShotService';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { readFrozenMediaBytes, type FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { resolveMediaToolPaths } from '../../src/main/services/production-resources';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesDeliveryService } from '../../src/main/services/SeriesDeliveryService';
import type { z } from 'zod';
import type { SeriesDeliverySourceSchema } from '../../src/shared/series-delivery-api';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { resolveExportScope } from '../../src/shared/export-types';
import { resolveSavedSeriesScene } from '../../src/shared/series-saved-scene';
import { SeriesArtifactInspectionSchema } from '../../src/shared/series-delivery-response';
import { QueuePageSchema, QueueReceiptSchema } from '../../src/shared/export-queue';

const run = promisify(execFile);
const sampleRate = 8000;

function pcmWave(tone: number) {
  const bytes = Buffer.alloc(44 + sampleRate * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < sampleRate; i++) bytes.writeInt16LE(Math.round(2000 * Math.sin(2 * Math.PI * tone * i / sampleRate)), 44 + i * 2);
  return bytes;
}

function measureTone(pcm: Buffer, occurrence: number, tone: number) {
  const offset = occurrence * sampleRate;
  const from = offset + 1600, to = offset + 4800;
  let real = 0, imaginary = 0;
  for (let i = from; i < to; i++) {
    const value = pcm.readInt16LE(i * 2);
    const phase = 2 * Math.PI * tone * (i - from) / sampleRate;
    real += value * Math.cos(phase);
    imaginary += value * Math.sin(phase);
  }
  return Math.hypot(real, imaginary) / (to - from);
}

it('decodes the alternate source only in the chosen temporary occurrence and keeps the ordinary saved show', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-temporary-delivery-'));
  const projects = new ProjectService();
  const store = new ExportQueueStore(path.join(directory, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  const width = 64, height = 36;
  const pixels = Uint8Array.from({ length: width * height * 4 }, (_, index) => index % 4 === 3 ? 255 : 48);
  const pngBytes = Uint8Array.from(encodeRgbaPng({ width, height, data: pixels }));
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Expected a formal renderer.'); },
    loadFormal: async ({ jobId }) => ({ jobId, acknowledged: true }),
    renderFrame: async request => ({ ...request, width, height, pngBytes }),
    cancelJob: () => true,
  };
  const require = createRequire(import.meta.url);
  const paths = resolveMediaToolPaths({ isPackaged: false, resourcesPath: directory,
    resolvePackageJson: name => require.resolve(name + '/package.json') });
  const adapter = new FFmpegAdapter(paths);
  const exporter = new ExportService(renderer, new FileSystemService(path.join(directory, 'work'), {
    inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
  }), adapter);
  const start = vi.spyOn(exporter, 'startFormalExport');
  let queue = new ExportQueue(store, exporter);
  let liveDirty = false;
  try {
    const pilot = await projects.createAt(directory, '试映样板来源', { name: '试映样板来源' });
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [] };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: pilot.project, revision: 0,
      templateName: '试映系列样板', parentDirectory: directory, series });
    const episodeId = randomUUID();
    const seed = await projects.createAt(directory, '结尾试映', { name: '结尾试映' }, template.projectRoot, {
      episodeId, operationId: randomUUID(), templateVersionId: series.versionId, productionOrder: 1, storyStart: 0, storyEnd: 1, resourceMode: 'frozen',
    });
    const withShot = new ShotService().create(seed.project, { name: '同源两次出镜', durationMs: 1000 });
    const base = withShot.shots.at(-1)!;
    const assets = await Promise.all([200, 370].map(async tone => {
      const bytes = pcmWave(tone);
      const relativePath = 'assets/tone-' + tone + '.wav';
      await writeFile(path.join(seed.projectRoot, relativePath), bytes);
      return { id: randomUUID(), name: 'tone-' + tone, kind: 'audio' as const, mimeType: 'audio/wav',
        relativePath, durationMs: 1000, sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const clip = { id: randomUUID(), name: '原声', role: 'sfx' as const, assetId: assets[0]!.id,
      startMs: 0, endMs: 900, offsetMs: 0, volume: 1 };
    const source = { ...base, audioClips: [clip] };
    const alternate = { ...source, audioClips: [{ ...clip, assetId: assets[1]!.id }] };
    const [sequenceId, occurrenceId, pinnedSibling, otherOccurrence, currentTake, sampleTake] = Array.from({ length: 6 }, () => randomUUID()) as
      [string, string, string, string, string, string];
    const saved = await projects.save(seed.projectRoot, { ...withShot, assets, shots: [source],
      editorialSequences: [{ id: sequenceId, name: '前后同镜', range: { startMs: 1000, endMs: 2000 }, occurrences: [
        { id: occurrenceId, shotId: source.id, sourceInMs: 0, sourceOutMs: 1000 },
        { id: pinnedSibling, shotId: source.id, sourceInMs: 0, sourceOutMs: 1000, takeId: currentTake },
        { id: otherOccurrence, shotId: source.id, sourceInMs: 0, sourceOutMs: 1000 },
      ] }], activeEditorialSequenceId: sequenceId,
      shotTakes: [{ shotId: source.id, activeId: currentTake, takes: [
        { id: currentTake, name: '正式当前演法', overrides: [] },
        { id: sampleTake, name: '候选新音效', overrides: shotTakeOverrides(source, alternate) },
      ] }],
    });
    const projectFile = path.join(saved.projectRoot, 'project.json'), original = await readFile(projectFile);
    await queue.open();
    const service = new SeriesDeliveryService(projects, queue, () => liveDirty);
    const normalSource: z.infer<typeof SeriesDeliverySourceSchema> = { projectRoot: saved.projectRoot, projectId: saved.project.id, expectedUpdatedAt: saved.project.updatedAt, sequenceId,
      expectedSourceSignature: createHash('sha256').update(original).digest('hex'), presets: [
        { id: randomUUID(), label: '试听', format: 'mp4' as const, output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height } },
      ] };
    const sample = { ...normalSource, temporaryTake: { occurrenceId, takeId: sampleTake, reason: '结尾仍未决定' } };
    const batch = { batchId: randomUUID(), directory, pattern: '{episode}-{sequence}-{preset}', sources: [sample], startPaused: true };
    const preview = (overrides: Partial<typeof sample>) => service.command({ kind: 'preview', batch: { ...batch, sources: [{ ...sample, ...overrides }] } });
    expect(await service.command({ kind: 'list-source', root: saved.projectRoot })).toMatchObject({ sequences: [{
      id: sequenceId, temporaryTakes: [
        { occurrenceId, shotId: source.id, shotName: source.name, occurrenceNumber: 1, takeId: sampleTake, takeName: '候选新音效' },
        { occurrenceId: otherOccurrence, shotId: source.id, shotName: source.name, occurrenceNumber: 3, takeId: sampleTake, takeName: '候选新音效' },
      ],
    }] });
    expect(await preview({ expectedSourceSignature: 'f'.repeat(64) })).toMatchObject({ results: [{ error: expect.stringContaining('版本已变化') }] });
    expect(await preview({ expectedSourceSignature: undefined })).toMatchObject({ results: [{ error: expect.stringContaining('保存源版本') }] });
    expect(await preview({ selectedRange: true })).toMatchObject({ results: [{ error: expect.stringContaining('不在试映输出范围') }] });
    expect(await preview({ temporaryTake: { ...sample.temporaryTake, occurrenceId: pinnedSibling } })).toMatchObject({ results: [{ error: expect.stringContaining('已有选版') }] });
    expect(await preview({ temporaryTake: { ...sample.temporaryTake, takeId: currentTake } })).toMatchObject({ results: [{ error: expect.stringContaining('非现用候选') }] });
    expect(await preview({ presets: [{ ...sample.presets[0]!, approval: { kind: 'master', approved: true } }] }))
      .toMatchObject({ results: [{ error: expect.stringContaining('不可作为母版') }] });
    expect(await preview({ presets: [{ ...sample.presets[0]!, output: { ...sample.presets[0]!.output, audio: false } }] }))
      .toMatchObject({ results: [{ error: expect.stringContaining('有声格式') }] });
    const planned = await preview({});
    expect(planned).toMatchObject({ results: [{ outputPath: expect.stringContaining('未决试映.mp4'), series: {
      approval: { kind: 'rough-cut' }, temporaryTake: { ...sample.temporaryTake, status: 'unresolved' },
    } }] });
    const otherBatch = { ...batch, batchId: randomUUID(),
      sources: [{ ...sample, temporaryTake: { ...sample.temporaryTake, occurrenceId: otherOccurrence } }] };
    expect(QueuePageSchema.parse(await service.command({ kind: 'status', batchId: batch.batchId })).items).toHaveLength(0);
    const originalBatch = { ...batch, batchId: randomUUID(), sources: [normalSource] };
    for (const next of [batch, originalBatch, otherBatch]) await service.command({ kind: 'submit', batch: next });
    await vi.waitFor(async () => {
      for (const next of [batch, originalBatch, otherBatch]) expect(QueuePageSchema.parse(await service.command({ kind: 'status',
        batchId: next.batchId })).items[0]).toMatchObject({ state: 'paused', snapshotId: expect.any(String) });
    });
    queue.close();
    queue = new ExportQueue(store, exporter);
    await queue.open();
    const reopened = new SeriesDeliveryService(projects, queue, () => liveDirty);
    const [sampleJob, originalJob, otherJob] = await Promise.all([batch, originalBatch, otherBatch].map(async item =>
      QueuePageSchema.parse(await reopened.command({ kind: 'status', batchId: item.batchId })).items[0]!));
    if (!sampleJob || !originalJob || !otherJob) throw new Error('Expected all three reopened queue receipts.');
    expect(sampleJob.outputPath).not.toBe(otherJob.outputPath);
    const [sampled, normal, secondSample] = await Promise.all([sampleJob!, originalJob!, otherJob!]
      .map(row => store.acquire(row.snapshotId!, row.jobId)));
    const shotAudio = ({ candidate }: FrozenExportInput) => {
      if (!candidate.scope) throw new Error('Expected frozen delivery scope.');
      return resolveExportScope(candidate.project, candidate.scope).spans.map(span => span.shot.audioClips[0]!.assetId);
    };
    expect(shotAudio(sampled!)).toEqual([assets[1]!.id, assets[0]!.id, assets[0]!.id]);
    expect(shotAudio(normal!)).toEqual([assets[0]!.id, assets[0]!.id, assets[0]!.id]);
    expect(shotAudio(secondSample!)).toEqual([assets[0]!.id, assets[0]!.id, assets[1]!.id]);
    expect(sampled!.candidate.mediaManifest).toContainEqual(expect.objectContaining({ assetId: assets[1]!.id, sha256: assets[1]!.sha256 }));
    expect(normal!.candidate.mediaManifest.some(item => item.assetId === assets[1]!.id)).toBe(false);
    const sound = sampled!.media.find(item => item.assetId === assets[1]!.id);
    expect(sound?.kind).toBe('audio');
    if (!sound) throw new Error('Expected captured WAV bytes.');
    expect(Buffer.from(await readFrozenMediaBytes(sound))).toEqual(pcmWave(370));
    expect(await readFile(projectFile)).toEqual(original);
    expect((await readdir(directory)).some(entry => entry.endsWith('.mp4'))).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(await reopened.inspectOriginalForEpisode({ episodeId: randomUUID(), deliveryBatchId: batch.batchId, jobId: sampleJob!.jobId },
      { projectRoot: saved.projectRoot, projectId: saved.project.id })).toMatchObject({ reason: 'temporary-sample', originalFileVerified: false });
    await expect(reopened.command({ kind: 'retarget', request: { jobId: sampleJob!.jobId, operationId: randomUUID(),
      outputPath: path.join(directory, '正式成片.mp4'), mode: 'frozen' } })).rejects.toThrow('未决试映');
    await expect(reopened.command({ kind: 'retarget', request: { jobId: sampleJob!.jobId, operationId: randomUUID(),
      outputPath: path.join(directory, '另存-未决试映.webm'), mode: 'frozen' } })).rejects.toThrow('原格式');
    await expect(reopened.command({ kind: 'retarget', request: { jobId: sampleJob!.jobId, operationId: randomUUID(),
      outputPath: path.join(directory, '重做.mp4'), mode: 'reprepare', expectedSavedAt: saved.project.updatedAt } })).rejects.toThrow('沿用原冻结稿');
    await queue.command({ kind: 'pause' });
    expect(await reopened.command({ kind: 'retarget', request: { jobId: originalJob!.jobId, operationId: randomUUID(),
      outputPath: path.join(directory, '普通改目标.mp4'), mode: 'frozen' } })).toMatchObject({ outputPath: expect.stringContaining('普通改目标.mp4') });
    expect(await reopened.command({ kind: 'retarget', request: { jobId: sampleJob!.jobId, operationId: randomUUID(),
      outputPath: path.join(directory, '另存-未决试映.mp4'), mode: 'frozen' } })).toMatchObject({
      outputPath: expect.stringContaining('另存-未决试映.mp4'), series: { temporaryTake: { takeId: sampleTake } },
    });
    expect(start).not.toHaveBeenCalled();

    // A completed container with an audio flag does not prove we picked the
    // right occurrence. Decode both actual AAC outputs and test each window.
    const job = async (jobId: string) => QueueReceiptSchema.parse(await queue.command({ kind: 'status', jobId }));
    // Retarget has already queued these two jobs behind the global pause;
    // the third audition is still individually paused and should not run.
    for (const item of [sampleJob, originalJob])
      expect(await job(item.jobId)).toMatchObject({ state: 'queued', attempts: 0 });
    await queue.command({ kind: 'resume' });
    await vi.waitFor(async () => {
      for (const item of [sampleJob, originalJob])
        expect(await job(item.jobId)).toMatchObject({ state: 'completed', attempts: 1, released: true });
    }, { timeout: 10_000 });
    expect(start.mock.calls.map(([input]) => input.candidate.attemptId)).toEqual([sampleJob.jobId, originalJob.jobId]);
    expect(await job(otherJob.jobId)).toMatchObject({ state: 'paused', attempts: 0 });
    const decode = async (file: string) => {
      expect(await adapter.probeVideo(file)).toMatchObject({ hasAudio: true, audioCodecName: 'aac', frameCount: 72 });
      const { stdout } = await run(paths.ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:a:0',
        '-f', 's16le', '-ac', '1', '-ar', String(sampleRate), '-'], { encoding: 'buffer', timeout: 5000 });
      expect(stdout.byteLength).toBeGreaterThanOrEqual(3 * sampleRate * 2);
      return stdout;
    };
    const deliveredSample = await job(sampleJob.jobId), deliveredNormal = await job(originalJob.jobId);
    expect(deliveredSample).toMatchObject({ outputPath: expect.stringContaining('另存-未决试映.mp4'), series: {
      approval: { kind: 'rough-cut' }, temporaryTake: { occurrenceId, takeId: sampleTake, status: 'unresolved' },
    } });
    expect(deliveredNormal).toMatchObject({ outputPath: expect.stringContaining('普通改目标.mp4') });
    expect(deliveredNormal.series).not.toHaveProperty('temporaryTake');
    const [samplePcm, ordinaryPcm] = await Promise.all([decode(deliveredSample.outputPath), decode(deliveredNormal.outputPath)]);
    for (let occurrence = 0; occurrence < 3; occurrence++) {
      const normalVoice = measureTone(ordinaryPcm, occurrence, 200);
      expect(normalVoice).toBeGreaterThan(300);
      expect(measureTone(ordinaryPcm, occurrence, 370)).toBeLessThan(normalVoice / 10);
      if (occurrence === 0) {
        const alternativeVoice = measureTone(samplePcm, occurrence, 370);
        expect(alternativeVoice).toBeGreaterThan(300);
        expect(measureTone(samplePcm, occurrence, 200)).toBeLessThan(alternativeVoice / 10);
      } else {
        const siblingVoice = measureTone(samplePcm, occurrence, 200);
        expect(Math.abs(siblingVoice - normalVoice)).toBeLessThan(normalVoice / 10);
        expect(measureTone(samplePcm, occurrence, 370)).toBeLessThan(siblingVoice / 10);
      }
    }
    for (const item of [sampleJob, originalJob]) {
      expect(await reopened.command({ kind: 'inspect-artifact', jobId: item.jobId })).toMatchObject({
        verification: 'verified', handback: { file: 'retargeted-verified',
          savedProject: { status: 'frozen-version' }, audioTrack: 'recorded-present', listening: 'unverified' },
      });
    }
    const inspect = async (jobId: string) => SeriesArtifactInspectionSchema.parse(await reopened.command({ kind: 'inspect-artifact', jobId }));
    const delivered = await inspect(sampleJob.jobId);
    expect(delivered.handback?.temporaryDecision).toMatchObject({
      sampleTakeId: sampleTake, sampleTakeName: '候选新音效', reason: '结尾仍未决定',
      originalAppearance: { episodeId, projectId: saved.project.id, occurrenceId, sequenceId, shotId: source.id,
        takeId: currentTake, startMs: 0, endMs: 1000, sourceInMs: 0, sourceOutMs: 1000 },
    });
    const anchor = delivered.handback!.temporaryDecision!.originalAppearance;
    expect(anchor.takeId).not.toBe(sampleTake);
    const fromDisk = await projects.openReadOnly(saved.projectRoot);
    expect(resolveSavedSeriesScene({ project: fromDisk.project, projectRoot: anchor.projectRoot, dirty: false }, anchor))
      .toMatchObject({ projectTimeMs: 0 });
    // Even the other paused audition for the same saved source is not a
    // verified output, and the normal film carries no temporary decision.
    expect((await inspect(otherJob.jobId)).handback?.temporaryDecision).toBeUndefined();
    expect((await inspect(originalJob.jobId)).handback?.temporaryDecision).toBeUndefined();
    liveDirty = true;
    expect((await inspect(sampleJob.jobId)).handback).toMatchObject({ savedProject: { status: 'frozen-version', editorHasUnsavedChanges: true } });
    expect((await inspect(sampleJob.jobId)).handback?.temporaryDecision).toBeUndefined();
    liveDirty = false;
    expect((await inspect(sampleJob.jobId)).handback?.temporaryDecision?.originalAppearance).toEqual(anchor);
    const file = deliveredSample.outputPath;
    const beforeFilm = await readFile(file);
    // Saving an explicit new selection changes the source hash. The old
    // preview is still independently readable, but not a current locator.
    const selected = { ...fromDisk.project, editorialSequences: fromDisk.project.editorialSequences!.map(row => ({
      ...row, occurrences: row.occurrences.map(item => item.id !== occurrenceId ? item : { ...item, takeId: sampleTake }),
    })) };
    await projects.save(saved.projectRoot, selected);
    const historical = await inspect(sampleJob.jobId);
    expect(historical.handback).toMatchObject({ file: 'retargeted-verified', savedProject: { status: 'different-version' } });
    expect(historical.handback?.temporaryDecision).toBeUndefined();
    expect(resolveSavedSeriesScene({ project: (await projects.openReadOnly(saved.projectRoot)).project,
      projectRoot: anchor.projectRoot, dirty: false }, anchor)).toBeUndefined();
    expect(await readFile(file)).toEqual(beforeFilm);
    // Restore exact original saved bytes for the fixture's final immutability assertion.
    await writeFile(projectFile, original);
    expect((await inspect(sampleJob.jobId)).handback?.temporaryDecision?.originalAppearance).toEqual(anchor);
    await writeFile(projectFile, JSON.stringify({ ...JSON.parse(original.toString()), id: randomUUID() }));
    expect((await inspect(sampleJob.jobId)).handback!.savedProject.status).toBe('wrong-project');
    expect((await inspect(sampleJob.jobId)).handback?.temporaryDecision).toBeUndefined();
    await writeFile(projectFile, original);
    await rename(projectFile, projectFile + '.retained');
    expect((await inspect(sampleJob.jobId)).handback!.savedProject.status).toBe('missing');
    expect((await inspect(sampleJob.jobId)).handback?.temporaryDecision).toBeUndefined();
    await rename(projectFile + '.retained', projectFile);
    const readArtifact = queue.inspectSeriesArtifact.bind(queue);
    let checks = 0;
    const sourceRace = vi.spyOn(queue, 'inspectSeriesArtifact').mockImplementation(async (...args) => {
      if (++checks === 2) await writeFile(projectFile, JSON.stringify({ ...JSON.parse(original.toString()), name: '核对期间保存的不同版本' }));
      return readArtifact(...args);
    });
    expect((await inspect(sampleJob.jobId)).handback).toMatchObject({ savedProject: { status: 'changed-during-check' } });
    sourceRace.mockRestore();
    await writeFile(projectFile, original);
    expect((await inspect(sampleJob.jobId)).handback?.temporaryDecision?.originalAppearance).toEqual(anchor);
    const openReadOnly = projects.openReadOnly.bind(projects);
    const fileRace = vi.spyOn(projects, 'openReadOnly').mockImplementationOnce(async (...args) => {
      await rename(file, file + '.retained');
      return openReadOnly(...args);
    });
    await expect(inspect(sampleJob.jobId)).rejects.toThrow('范围核验期间成片已变化，请重新核对这一份。');
    fileRace.mockRestore();
    expect((await inspect(sampleJob.jobId)).handback).toMatchObject({ file: 'missing', savedProject: { status: 'frozen-version' } });
    expect((await inspect(sampleJob.jobId)).handback?.temporaryDecision).toBeUndefined();
    expect((await inspect(originalJob.jobId)).handback?.file).toBe('retargeted-verified');
    expect(await readFile(file + '.retained')).toEqual(beforeFilm);
    expect(await readFile(projectFile)).toEqual(original);
    for (const [index, tone] of [200, 370].entries())
      expect(await readFile(path.join(saved.projectRoot, assets[index]!.relativePath))).toEqual(pcmWave(tone));
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
  }
}, 18_000);
