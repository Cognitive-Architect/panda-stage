import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ShotService } from '../../src/domain/services/ShotService';
import { readDeliveryIdentity } from '../../src/main/services/ExportPreparationService';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { deliveryMedia } from '../../src/main/services/delivery-media';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesDeliveryService } from '../../src/main/services/SeriesDeliveryService';
import { resolveMediaToolPaths } from '../../src/main/services/production-resources';
import type { QueueItem } from '../../src/shared/export-queue';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { SeriesArtifactInspectionSchema, SeriesDeliveryResponseSchema } from '../../src/shared/series-delivery-response';
import { resolveSavedSeriesScene } from '../../src/shared/series-saved-scene';

const exec = promisify(execFile);

it('keeps real local film and editable project verification separate for each frozen delivery', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-local-handback-'));
  const projects = new ProjectService();
  const store = new ExportQueueStore(path.join(directory, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  const exporter = { getJob: () => null, getActiveJobId: () => null, startFormalExport: vi.fn(),
    startPngSequenceExport: vi.fn(), interruptIdle: async () => undefined, cancelJob: () => false };
  let replaceAfterDecode: (() => Promise<void>) | undefined;
  const queue = new ExportQueue(store, exporter, undefined, undefined, undefined, undefined, async (input, window) => {
    const value = await tool.inspectDeliveryAudioWindow(input, window);
    await replaceAfterDecode?.();
    return value;
  });
  const require = createRequire(import.meta.url);
  const paths = resolveMediaToolPaths({ isPackaged: false, resourcesPath: directory,
    resolvePackageJson: name => require.resolve(`${name}/package.json`) });
  const tool = new FFmpegAdapter(paths);
  let liveDirty = false;
  try {
    const batchId = randomUUID();
    const fixtures = await Promise.all((['rough-cut', 'master', 'rough-cut', 'rough-cut'] as const).map(async (kind, i) => {
      const document = await projects.createAt(directory, '第 ' + (i + 1) + ' 集', { name: '同名分集' });
      const root = await realpath(document.projectRoot);
      let withShot = new ShotService().create(document.project, { name: '可编辑镜头', durationMs: 2000 });
      const legacyAudio = i === 1 || i === 2 ? path.join(root, 'assets/legacy.wav') : undefined;
      let sourceMediaFingerprint = createHash('sha256').update('[]').digest('hex');
      if (legacyAudio) {
        await exec(paths.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', legacyAudio]);
        const assetId = randomUUID();
        const sourceHash = createHash('sha256').update(await readFile(legacyAudio)).digest('hex');
        sourceMediaFingerprint = createHash('sha256').update(JSON.stringify([[assetId, sourceHash]])).digest('hex');
        withShot = { ...withShot, assets: [...withShot.assets, { id: assetId, kind: 'audio', name: 'legacy',
          relativePath: 'assets/legacy.wav', mimeType: 'audio/wav', durationMs: 2000, sha256: sourceHash }],
          shots: withShot.shots.map(shot => ({ ...shot, audioClips: [{ id: randomUUID(), name: 'legacy', role: 'sfx',
            assetId, startMs: 0, endMs: 2000, offsetMs: 0, volume: 1 }] })) };
      }
      const shot = withShot.shots.at(-1)!;
      const sequenceId = randomUUID(), first = randomUUID(), second = randomUUID();
      const saved = await projects.save(root, { ...withShot, activeEditorialSequenceId: sequenceId,
        editorialSequences: [{ id: sequenceId, name: '冻结剪法', occurrences: [
          { id: first, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 },
          { id: second, shotId: shot.id, sourceInMs: 1000, sourceOutMs: 2000 },
        ] }] });
      const projectFile = path.join(root, 'project.json');
      const outputPath = path.join(directory, 'Episode ' + i + '.mp4');
      await exec(paths.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x36:r=24',
        '-f', 'lavfi', '-i', 'sine=frequency=420:sample_rate=48000' + (i === 2 ? ':duration=0.8' : ''), '-t', '2', ...(kind === 'rough-cut' ? ['-af', "volume=0:enable='gte(t,0.8)'"] : []),
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', outputPath]);
      await exec(paths.ffmpegPath, ['-v', 'error', '-xerror', '-i', outputPath, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-']);
      const probe = await tool.probeVideo(outputPath);
      expect(probe).toMatchObject({ width: 64, height: 36, frameCount: 48, hasAudio: true, audioChannels: 2 });
      const now = new Date().toISOString();
      const row: QueueItem = {
        jobId: randomUUID(), signature: 'a'.repeat(64), projectId: saved.project.id, projectName: saved.project.name,
        revision: 0, capturedAt: now, dirty: false, outputPath, format: 'mp4', state: 'completed', attempts: 1,
        sourceIdentity: (await readDeliveryIdentity(outputPath))!,
        media: deliveryMedia(probe)!,
        series: { batchId, requestFingerprint: 'b'.repeat(64), projectRoot: root, sourceUpdatedAt: saved.project.updatedAt,
          sourceSignature: createHash('sha256').update(await readFile(projectFile)).digest('hex'), sequenceName: '冻结剪法', sequenceId,
          presetId: randomUUID(), presetName: '横版', output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 64, height: 36 }, productionOrder: i, priority: i,
          review: i === 1 ? { status: 'unverified', silentDialogues: 0, placeholderActors: 0,
            gaps: [], omittedGaps: 0, durationMs: 2000, audition: 'unverified' } : i === 0 ? {
            status: 'known-gaps', silentDialogues: 1, placeholderActors: 0, durationMs: 2000, omittedGaps: 0,
            gaps: [{ kind: 'voice', shotId: shot.id, shotName: shot.name, shotNumber: 1, label: '关键对白', occurrenceId: first }], audition: 'unverified',
          } : undefined,
          libraryVersions: [], mediaFingerprint: i === 3 ? 'c'.repeat(64) : sourceMediaFingerprint, approval: kind === 'master' ? { kind, approved: true } : { kind } },
      };
      await store.saveDeliveryProvenance({ version: 1, jobId: row.jobId, projectId: row.projectId, revision: row.revision,
        capturedAt: row.capturedAt, projectRoot: root, sequenceId, sequenceName: '冻结剪法', startMs: 0, endMs: 2000, fps: 24,
        audioEvidence: 'stream-present', picture: [first, second].map((occurrenceId, index) => ({ occurrenceId, shotId: shot.id,
          shotName: shot.name, index, startMs: index * 1000, endMs: (index + 1) * 1000,
          sourceInMs: index * 1000, sourceOutMs: (index + 1) * 1000, rate: 1, reverse: false, transitionMs: 0 })), sound: [] });
      return { root, projectFile, outputPath, row, project: saved.project, first, second, legacyAudio };
    }));
    await store.save({ version: 1, paused: false, resumeOnStartup: false, items: fixtures.map(item => item.row) });
    await queue.open();
    const service = new SeriesDeliveryService(projects, queue, () => liveDirty);
    const inspect = async (row: QueueItem) => SeriesDeliveryResponseSchema.parse({ ok: true,
      value: await service.command({ kind: 'inspect-artifact', jobId: row.jobId }) });
    const [draft, master, uncovered, stalePin] = fixtures as [typeof fixtures[number], typeof fixtures[number], typeof fixtures[number], typeof fixtures[number]];
    await queue.provenance({ kind: 'provenance', jobId: draft.row.jobId, timeMs: 0, expectedReviewRangeVersion: 0,
      reviewRangePatch: { kind: 'append', declarations: [
        { occurrenceId: draft.first, startFrame: 0, endFrame: 12, note: '保留待决甲', disposition: 'unresolved', pictureViewed: true,
          soundListened: false, subtitlesChecked: false, cutsChecked: false },
        { occurrenceId: draft.second, startFrame: 24, endFrame: 30, note: '保留待决乙', disposition: 'unresolved', pictureViewed: true,
          soundListened: false, subtitlesChecked: false, cutsChecked: false },
        { occurrenceId: draft.second, startFrame: 36, endFrame: 42, note: '同一出镜另一处待决', disposition: 'unresolved', pictureViewed: false,
          soundListened: false, subtitlesChecked: false, cutsChecked: false },
      ] } });
    expect(await inspect(draft.row)).toMatchObject({ value: { handback: { frozenCoverage: { status: 'frozen', coverage: {
      rangeTotal: 3, ranges: [{ declaration: { note: '保留待决甲' }, position: { occurrenceId: draft.first, frameIndex: 0 } },
        { declaration: { note: '保留待决乙' }, position: { occurrenceId: draft.second, frameIndex: 24, sourceTimeMs: 1000 } },
        { declaration: { note: '同一出镜另一处待决' }, position: { occurrenceId: draft.second, frameIndex: 36, sourceTimeMs: 1500 } }],
    } } } } });
    const targets = async () => SeriesArtifactInspectionSchema.parse(await service.command({
      kind: 'inspect-artifact', jobId: draft.row.jobId,
    })).handback?.reviewTargets;
    const reads = vi.spyOn(projects, 'openReadOnly');
    const located = await targets();
    expect(reads).toHaveBeenCalledWith(expect.any(String), await readFile(draft.projectFile));
    reads.mockRestore();
    expect(located?.map(item => item.rangeIndex)).toEqual([0, 1, 2]);
    const reopened = { ...await projects.openReadOnly(draft.root), dirty: false };
    expect(located?.map(({ scene }) => resolveSavedSeriesScene(reopened, scene)?.projectTimeMs)).toEqual([0, 1000, 1500]);
    const late = located![2]!.scene;
    expect(resolveSavedSeriesScene(reopened, { ...late, occurrenceId: draft.first })).toBeUndefined();
    expect(resolveSavedSeriesScene(reopened, { ...late, reviewPosition: { ...late.reviewPosition, sourceTimeMs: 0 } })).toBeUndefined();
    liveDirty = true;
    expect(await targets()).toBeUndefined();
    liveDirty = false;
    expect(await inspect(master.row)).toMatchObject({ value: { handback: { frozenCoverage: { status: 'frozen', coverage: { rangeTotal: 0 } } } } });
    await queue.provenance({ kind: 'provenance', jobId: master.row.jobId, timeMs: 0, expectedReviewRangeVersion: 0,
      reviewRangePatch: { kind: 'append', declarations: [
        { occurrenceId: master.first, startFrame: 0, endFrame: 12, note: '待确认', disposition: 'unresolved',
          pictureViewed: true, soundListened: false, subtitlesChecked: false, cutsChecked: false },
      ] } });
    const verifyMaster = queue.inspectSeriesArtifact.bind(queue);
    let masterChecks = 0;
    const lateDirty = vi.spyOn(queue, 'inspectSeriesArtifact').mockImplementation(async (...args) => {
      const result = await verifyMaster(...args);
      if (args[0] === master.row.jobId && ++masterChecks === 3) liveDirty = true;
      return result;
    });
    try {
      const checked = SeriesArtifactInspectionSchema.parse(await service.command({ kind: 'inspect-artifact', jobId: master.row.jobId }));
      expect(checked.handback).toMatchObject({ deliveryQualification: 'technical-verified',
        savedProject: { status: 'frozen-version', editorHasUnsavedChanges: true } });
      expect(checked.handback?.reviewTargets).toBeUndefined();
    } finally { lateDirty.mockRestore(); liveDirty = false; }

    expect(await inspect(draft.row)).toMatchObject({ ok: true, value: { verification: 'verified', handback: {
      savedProject: { status: 'frozen-version', editorHasUnsavedChanges: false }, disposition: 'rough-cut', deliveryQualification: 'missing-content-sample',
      file: 'original-verified', audioTrack: 'recorded-present', listening: 'unverified', unresolvedAnchors: 'not-certified',
    } } });
    const inspectWindow = async (row: QueueItem, startMs: number, endMs: number) => SeriesDeliveryResponseSchema.parse({ ok: true,
      value: await service.command({ kind: 'inspect-artifact', jobId: row.jobId, audioWindow: { startMs, endMs } }) });
    expect(await inspectWindow(draft.row, 0, 500)).toMatchObject({ value: { verification: 'verified',
      audioWindow: { status: 'signal', sampleRate: 48000, sampleCount: 24000, startMs: 0, endMs: 500 }, handback: { listening: 'unverified' } } });
    expect(await inspectWindow(draft.row, 1000, 2000)).toMatchObject({ value: { verification: 'verified',
      audioWindow: { status: 'below-threshold', sampleCount: 48000, startMs: 1000, endMs: 2000 } } });
    expect(await inspectWindow(master.row, 1000, 2000)).toMatchObject({ value: { verification: 'verified',
      audioWindow: { status: 'signal', sampleCount: 48000 } } });
    expect(await inspectWindow(uncovered.row, 1000, 2000)).toMatchObject({ value: { verification: 'verified',
      audioWindow: { status: 'unknown', reason: 'incomplete-coverage' } } });
    expect(await inspectWindow(master.row, 1900, 2100)).toMatchObject({ value: { audioWindow: { status: 'unknown', reason: 'outside-output' } } });
    const redelivery = { kind: 'redeliver-missing' as const, jobId: draft.row.jobId, batchId,
      newJobId: randomUUID(), outputPath: path.join(directory, 'Supplement.mp4'),
      expectedSourceSignature: draft.row.series!.sourceSignature };
    await expect(service.command(redelivery)).rejects.toThrow('缺失');
    const savedDraft = await readFile(draft.projectFile);
    const savedMaster = await readFile(master.projectFile);
    const masterFilm = await readFile(master.outputPath);
    const masterRedelivery = { ...redelivery, jobId: master.row.jobId, newJobId: randomUUID(),
      outputPath: path.join(directory, 'Master supplement.mp4'), expectedSourceSignature: master.row.series!.sourceSignature };
    await expect(service.command({ ...masterRedelivery, savedVersionOnly: true })).rejects.toThrow('缺失');
    expect(await readFile(master.outputPath)).toEqual(masterFilm);
    liveDirty = true;
    expect(await inspect(master.row)).toMatchObject({ value: { verification: 'verified', handback: {
      savedProject: { status: 'frozen-version', editorHasUnsavedChanges: true }, disposition: 'local-master', deliveryQualification: 'technical-verified',
    } } });
    const beforeFilm = await readFile(draft.outputPath);
    const readArtifact = queue.inspectSeriesArtifact.bind(queue);
    const duringFilmCheck = vi.spyOn(queue, 'inspectSeriesArtifact').mockImplementationOnce(async jobId => {
      await projects.save(draft.root, { ...draft.project, shots: draft.project.shots.map(shot => ({ ...shot, name: '另一端只改这一镜' })) });
      return readArtifact(jobId);
    });
    expect(await inspect(draft.row)).toMatchObject({ value: { verification: 'verified', handback: {
      savedProject: { status: 'different-version' }, file: 'original-verified',
    } } });
    duringFilmCheck.mockRestore();
    expect(await readFile(draft.outputPath)).toEqual(beforeFilm);
    await rename(draft.outputPath, draft.outputPath + '.retained');
    expect(await inspect(draft.row)).toMatchObject({ value: { verification: 'changed-or-unavailable', handback: {
      savedProject: { status: 'different-version' }, file: 'missing', audioTrack: 'unknown', frozenCoverage: { status: 'unknown' },
    } } });
    expect(await inspect(master.row)).toMatchObject({ value: { verification: 'verified', handback: { file: 'original-verified' } } });
    await writeFile(draft.outputPath, await readFile(master.outputPath));
    expect(await inspect(draft.row)).toMatchObject({ value: { verification: 'changed-or-unavailable', handback: { file: 'unverified' } } });
    await rename(master.projectFile, master.projectFile + '.retained');
    expect(await inspect(master.row)).toMatchObject({ value: { verification: 'verified', handback: {
      savedProject: { status: 'missing' }, file: 'original-verified', audioTrack: 'recorded-present',
    } } });
    await writeFile(master.projectFile, await readFile(draft.projectFile));
    expect(await inspect(master.row)).toMatchObject({ value: { verification: 'verified', handback: {
      savedProject: { status: 'wrong-project' }, file: 'original-verified',
    } } });
    replaceAfterDecode = async () => {
      await rename(master.outputPath, master.outputPath + '.retained');
      await writeFile(master.outputPath, beforeFilm);
    };
    expect(await inspectWindow(master.row, 1000, 2000)).toMatchObject({ value: { verification: 'changed-or-unavailable',
      audioWindow: { status: 'unknown', reason: 'not-verified' } } });
    expect(await readFile(master.outputPath + '.retained')).not.toEqual(beforeFilm);
    replaceAfterDecode = undefined;
    expect(await inspectWindow(master.row, 1000, 2000)).toMatchObject({ value: { verification: 'changed-or-unavailable',
      audioWindow: { status: 'unknown', reason: 'not-verified' } } });
    await rm(draft.outputPath);
    await writeFile(draft.projectFile, savedDraft);
    liveDirty = true;
    await expect(service.command(redelivery)).rejects.toThrow('未保存');
    liveDirty = false;
    await expect(service.command({ ...redelivery, outputPath: master.outputPath })).rejects.toThrow('目标');
    await queue.command({ kind: 'pause' });
    expect(await service.command(redelivery)).toMatchObject({ jobId: redelivery.newJobId,
      projectId: draft.row.projectId, series: { redeliveryOf: draft.row.jobId, sourceSignature: draft.row.series!.sourceSignature } });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: redelivery.newJobId }))
      .toMatchObject({ state: 'queued', snapshotId: expect.any(String) }));
    expect(await service.command(redelivery)).toMatchObject({ jobId: redelivery.newJobId });
    expect(await queue.command({ kind: 'status', jobId: draft.row.jobId })).toMatchObject({ state: 'completed', outputPath: draft.outputPath });
    expect(await inspect(uncovered.row)).toMatchObject({ value: { verification: 'verified' } });
    // The JSON bytes are still identical but the legacy asset was replaced outside the project.
    const legacy = uncovered.legacyAudio!;
    const unchangedJson = await readFile(uncovered.projectFile);
    await rename(uncovered.outputPath, uncovered.outputPath + '.retained');
    const originalAudio = await readFile(legacy);
    const retainedOriginalFilm = await readFile(uncovered.outputPath + '.retained');
    await rm(legacy);
    expect(await readFile(uncovered.projectFile)).toEqual(unchangedJson);
    const wrongMedia = { ...redelivery, jobId: uncovered.row.jobId, newJobId: randomUUID(),
      expectedSourceSignature: uncovered.row.series!.sourceSignature, outputPath: path.join(directory, 'Wrong-media.mp4') };
    expect(await service.command(wrongMedia)).toMatchObject({ jobId: wrongMedia.newJobId });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: wrongMedia.newJobId }))
      .toMatchObject({ state: 'attention', reason: 'REQUIRED_MEDIA_UNAVAILABLE' }));
    expect(await queue.command({ kind: 'status', jobId: wrongMedia.newJobId })).not.toHaveProperty('snapshotId');
    const failed = await queue.command({ kind: 'status', jobId: wrongMedia.newJobId });
    const recover = { kind: 'retry-item' as const, jobId: wrongMedia.newJobId, batchId };
    // Ordinary duplicate submissions are still read-only, not implicit retries.
    expect(await service.command(wrongMedia)).toEqual(failed);
    await expect(service.command({ ...wrongMedia, newJobId: randomUUID() })).rejects.toThrow('已有补交记录');
    await exec(paths.ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2', legacy]);
    expect(await service.command(recover)).toMatchObject({ jobId: wrongMedia.newJobId });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: wrongMedia.newJobId }))
      .toMatchObject({ state: 'attention', reason: 'REQUIRED_MEDIA_UNAVAILABLE',
        preparationFailures: [{ reason: 'REQUIRED_MEDIA_UNAVAILABLE' }] }));
    await writeFile(legacy, originalAudio);
    expect(await readFile(uncovered.projectFile)).toEqual(unchangedJson);
    // Neither the original delivery nor the new target can be overwritten.
    await writeFile(uncovered.outputPath, retainedOriginalFilm);
    await expect(service.command(recover)).rejects.toThrow('缺失');
    expect(await readFile(uncovered.outputPath)).toEqual(retainedOriginalFilm);
    await rm(uncovered.outputPath);
    await writeFile(wrongMedia.outputPath, retainedOriginalFilm);
    await expect(service.command(recover)).rejects.toThrow('目标');
    expect(await readFile(wrongMedia.outputPath)).toEqual(retainedOriginalFilm);
    await rm(wrongMedia.outputPath);
    expect(await service.command(recover)).toMatchObject({ jobId: wrongMedia.newJobId });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: wrongMedia.newJobId }))
      .toMatchObject({ state: 'queued', snapshotId: expect.any(String), attempts: 0,
        preparationFailures: [{ reason: 'REQUIRED_MEDIA_UNAVAILABLE' }, { reason: 'REQUIRED_MEDIA_UNAVAILABLE' }] }));
    const recovered = (await store.load()).items.find(item => item.jobId === wrongMedia.newJobId)!;
    const frozen = await store.acquire(recovered.snapshotId!, recovered.jobId);
    expect(frozen.candidate.mediaManifest).toEqual([expect.objectContaining({
      sha256: createHash('sha256').update(originalAudio).digest('hex'),
    })]);
    expect(recovered.series?.mediaFingerprint).toBe(uncovered.row.series!.mediaFingerprint);
    expect(recovered).not.toHaveProperty('reason');
    expect((await store.load()).items.filter(item => item.series?.redeliveryOf === uncovered.row.jobId)).toHaveLength(1);
    expect(await readFile(uncovered.outputPath + '.retained')).toEqual(retainedOriginalFilm);
    await expect(readFile(wrongMedia.outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(service.command(recover)).rejects.toThrow('只允许重试');
    // A stale archive pin also stops a successful native freeze before publication.
    await rename(stalePin.outputPath, stalePin.outputPath + '.retained');
    const mismatchedPin = { ...redelivery, jobId: stalePin.row.jobId, newJobId: randomUUID(),
      expectedSourceSignature: stalePin.row.series!.sourceSignature, outputPath: path.join(directory, 'Wrong-pin.mp4') };
    const release = vi.spyOn(store, 'release');
    expect(await service.command(mismatchedPin)).toMatchObject({ jobId: mismatchedPin.newJobId });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: mismatchedPin.newJobId }))
      .toMatchObject({ state: 'attention', reason: 'FROZEN_INPUT_UNAVAILABLE' }));
    expect(await queue.command({ kind: 'status', jobId: mismatchedPin.newJobId })).not.toHaveProperty('snapshotId');
    expect(release).toHaveBeenCalledWith(expect.any(String), mismatchedPin.newJobId);
    // The original formal master is now genuinely unavailable while its
    // project file was replaced. No old approval may be used on a new draft.
    await rm(master.outputPath);
    await expect(service.command({ ...masterRedelivery, savedVersionOnly: true })).rejects.toThrow('原保存版本');
    await writeFile(master.projectFile, savedMaster);
    liveDirty = true;
    await expect(service.command(masterRedelivery)).rejects.toThrow('未保存');
    expect(await service.command({ ...masterRedelivery, savedVersionOnly: true })).toMatchObject({
      jobId: masterRedelivery.newJobId, projectId: master.row.projectId,
      series: { approval: { kind: 'master', approved: true }, redeliveryOf: master.row.jobId,
        sourceSignature: master.row.series!.sourceSignature },
    });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: masterRedelivery.newJobId }))
      .toMatchObject({ state: 'queued', snapshotId: expect.any(String) }));
    const masterSupplement = (await store.load()).items.find(item => item.jobId === masterRedelivery.newJobId)!;
    const masterFrozen = await store.acquire(masterSupplement.snapshotId!, masterSupplement.jobId);
    expect(masterFrozen.candidate.mediaManifest).toEqual([expect.objectContaining({
      sha256: createHash('sha256').update(await readFile(master.legacyAudio!)).digest('hex'),
    })]);
    expect(masterSupplement.series?.mediaFingerprint).toBe(master.row.series!.mediaFingerprint);
    expect(await readFile(master.projectFile)).toEqual(savedMaster);
    expect(await readFile(master.outputPath + '.retained')).toEqual(masterFilm);
    expect(await inspect(master.row)).toMatchObject({ value: { handback: { file: 'missing',
      disposition: 'unspecified', deliveryQualification: 'technical-pending', listening: 'unverified', frozenCoverage: { status: 'unknown' } } } });
    expect(await queue.command({ kind: 'status', jobId: master.row.jobId })).toMatchObject({ state: 'completed', outputPath: master.outputPath });
    expect((await store.load()).items.filter(item => item.series?.redeliveryOf === master.row.jobId)).toHaveLength(1);
    expect(exporter.startFormalExport).not.toHaveBeenCalled();
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
  }
}, 30000);
