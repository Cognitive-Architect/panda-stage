import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { deliveryMedia } from '../../src/main/services/delivery-media';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { rehearsalChanges } from '../../src/domain/services/RehearsalChanges';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { ShotService } from '../../src/domain/services/ShotService';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import type { ExportService } from '../../src/main/services/ExportService';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { ProjectService } from '../../src/main/services/ProjectService';
import { equivalentDeliveryAudioFrames, equivalentDeliveryRanges, equivalentDeliveryScope, simpleDeliverySoundFrames, freezeDeliveryProvenance, locateDeclaredDeliveryRanges, locateDeclaredDeliveryReview, locateDeliveryProvenance } from '../../src/main/services/delivery-provenance';
import { buildProject, buildProjectWithAnimation, IDS } from '../unit/domain/testProject';
import { DeliveryProvenanceArchiveSchema, DeliveryProvenanceResultSchema, type DeliveryProvenanceAction } from '../../src/shared/delivery-provenance';
import { QueueReceiptSchema } from '../../src/shared/export-queue';
import { RehearsalDraftSchema } from '../../src/shared/desktop-automation-rehearsal-api';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

function pcmWav(seconds = 3) {
  const wav = Buffer.alloc(44 + 16000 * 2 * seconds);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

// The encoder boundary is represented by a published file and a probe.
// Preparation, reference resolution, queue storage, reopen and socket are real.
function exporter(hasAudio = true, frames = 60): ConstructorParameters<typeof ExportQueue>[1] {
  const start = (({ candidate }: FrozenExportInput) => ({
    jobId: randomUUID(),
    completion: writeFile(candidate.outputIntent.targetPath, 'publisher boundary fixture').then(() => ({
      outputPath: candidate.outputIntent.targetPath, probe: {
        codecName: 'h264', pixelFormat: 'yuv420p', width: 1920, height: 1080, fps: 24, frameCount: frames,
        durationSeconds: frames / 24, hasAudio, audioCodecName: null, audioSampleRate: hasAudio ? 48000 : null,
        audioChannels: hasAudio ? 2 : null, audioDurationSeconds: hasAudio ? 1.2 : null, audioStartSeconds: hasAudio ? .2 : null, videoStartSeconds: 0, formatDurationSeconds: 2.5, raw: null,
      },
    })),
  })) as ExportService['startFormalExport'];
  return { getJob: () => null, getActiveJobId: () => null, startFormalExport: start,
    startPngSequenceExport: vi.fn(), interruptIdle: async () => undefined, cancelJob: () => false };
}

it('reads archived repeated-shot transition and exact tape from a released, reopened delivery over the trusted socket', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-delivery-provenance-'));
  const root = path.join(folder, 'source.pandastage');
  const projectService = new ProjectService();
  const drafts = createRehearsalDraftStore(folder);
  const makeStore = () => new ExportQueueStore(path.join(folder, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null }, drafts);
  let queue = new ExportQueue(makeStore(), exporter());
  let close: Awaited<ReturnType<typeof startDesktopAutomation>> | undefined;
  try {
    const created = await projectService.create(root, { name: '旧交付源' });
    const withShot = new ShotService().create(created.project, { name: '重复出现', durationMs: 3000 });
    const base = withShot.shots.at(-1)!;
    const [wavId, clipId, seqId, first, repeat, mixId, draftId, changingTake, pinnedTake] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
    const wav = pcmWav();
    const relativePath = 'assets/line.wav';
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), wav);
    const project = ProjectSchema.parse({
      ...withShot, assets: [{ id: wavId, kind: 'audio', name: '未修改音源', relativePath, mimeType: 'audio/wav', durationMs: 3000,
        sha256: createHash('sha256').update(wav).digest('hex') }],
      shots: [{ ...base, audioClips: [{ id: clipId, assetId: wavId, name: '原话', role: 'dialogue',
        startMs: 0, endMs: 2800, offsetMs: 100, volume: 1 }] }],
      shotTakes: [{ shotId: base.id, activeId: changingTake, takes: [
        { id: changingTake, name: '临时当前演法', overrides: [] }, { id: pinnedTake, name: '指定的演法', overrides: [] },
      ] }],
      editorialSequences: [{ id: seqId, name: '旧剪辑', occurrences: [
        { id: first, shotId: base.id, sourceInMs: 0, sourceOutMs: 1500, selectionReason: '这次始终先露面', rehearsalDraft: { draftId, takeId: changingTake } },
        { id: repeat, shotId: base.id, takeId: pinnedTake, sourceInMs: 500, sourceOutMs: 2500, rate: 2, reverse: true,
          transitionIn: { kind: 'dissolve', durationMs: 500 }, selectionReason: '第二次露面故意迟一拍', selectionReasonTakeId: pinnedTake, rehearsalDraft: { draftId, takeId: pinnedTake } },
      ], range: { startMs: 250, endMs: 1900 }, audioMix: { clips: [{ id: mixId, name: '序列音效', assetId: wavId,
        bus: 'effects', startMs: 1100, endMs: 1300, offsetMs: 60, gain: 0.5 }] } }],
      activeEditorialSequenceId: seqId,
    });
    const saved = await projectService.save(root, project, 7);
    const revised = ProjectSchema.parse({ ...saved.project, shots: saved.project.shots.map(shot => ({
      ...shot, audioClips: shot.audioClips.map(clip => ({ ...clip, volume: 0.5 })),
    })) });
    await drafts.retain(saved.project.id, root, RehearsalDraftSchema.parse({ version: 1, id: draftId, projectId: saved.project.id,
      projectSchemaVersion: saved.project.schemaVersion, source: { candidateId: randomUUID(), candidateVersion: 1 },
      goal: '另一版声音', label: '第二次露面', shotIds: [base.id], changes: rehearsalChanges(saved.project, revised, [base.id]) }));

    await queue.open();
    const jobId = randomUUID(), outputPath = path.join(folder, 'old.mp4');
    const silentJobId = randomUUID();
    const equivalentJobId = randomUUID();
    await queue.submit(root, { project: saved.project, revision: 7, dirty: false, openInstanceId: 12 }, {
      jobId, outputPath, target: { format: 'mp4', scope: { kind: 'sequence', sequenceId: seqId, selectedRange: true } },
    });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId })).toMatchObject({ state: 'completed', released: true }),
      { timeout: 10_000, interval: 25 });
    await queue.submit(root, { project: saved.project, revision: 7, dirty: false, openInstanceId: 12 }, {
      jobId: equivalentJobId, outputPath: path.join(folder, 'same.mp4'),
      target: { format: 'mp4', scope: { kind: 'sequence', sequenceId: seqId, selectedRange: true } },
    });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: equivalentJobId })).toMatchObject({ state: 'completed', released: true }),
      { timeout: 10_000, interval: 25 });
    queue.close();
    queue = new ExportQueue(makeStore(), exporter(false, 24));
    await queue.open();
    // Dynamic first occurrence points at this new active take in the next
    // export, but its explanation remains occurrence-only, with no draft link.
    const nextTake = ProjectSchema.parse({ ...saved.project,
      shotTakes: saved.project.shotTakes?.map(set => ({ ...set, activeId: pinnedTake })) });
    await queue.submit(root, { project: nextTake, revision: 8, dirty: false, openInstanceId: 12 }, {
      jobId: silentJobId, outputPath: path.join(folder, 'silent.mp4'),
      target: { format: 'mp4', scope: { kind: 'sequence', sequenceId: seqId, selectedRange: true } },
    });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId: silentJobId })).toMatchObject({ state: 'completed', released: true }),
      { timeout: 10_000, interval: 25 });
    queue.close();

    await projectService.save(root, { ...saved.project, shots: [{ ...saved.project.shots[0]!, name: '后来改名' }],
      editorialSequences: [{ ...saved.project.editorialSequences![0]!, name: '新剪辑' }] }, 8);
    queue = new ExportQueue(makeStore(), exporter());
    await queue.open();
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    editorProjectStore.open(root, (await projectService.openReadOnly(root)).project);
    const senderFrame = { routingId: 2 };
    const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: folder, cliFile: 'panda-live.cjs', appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      exportQueue: { worker: queue, snapshot: () => null } });
    const descriptor = (await readdir(folder)).find(name => name.startsWith('desktop-automation-'))!;
    const send = await desktopAutomationSocket(path.join(folder, descriptor));
    const session = await send('session.info');
    if (!session.ok) throw new Error(session.message);
    const sessionId = session.data.sessionId as string;
    const query = async (timeMs: number, targetId = jobId, reviewPoints?: DeliveryProvenanceAction['reviewPoints']) => {
      const result = await send('export.queue', { sessionId, action: { kind: 'provenance', jobId: targetId, timeMs, reviewPoints } });
      if (!result.ok) throw new Error(result.message);
      return DeliveryProvenanceResultSchema.parse(result.data);
    };
    const overlap = await query(958);
    expect(overlap).toMatchObject({ status: 'frozen', sequenceName: '旧剪辑', revision: 7,
      outputFrameMs: 958, sequenceTimeMs: 1208, audioEvidence: 'stream-present', transition: { kind: 'dissolve', progress: 0.416 },
      picture: [
        { occurrenceId: first, role: 'outgoing', sourceTimeMs: 1208, shotName: '重复出现', takeId: changingTake, reasonScope: 'occurrence' },
        { occurrenceId: repeat, role: 'incoming', sourceTimeMs: 2083, reverse: true, rate: 2,
          selectionReason: '第二次露面故意迟一拍', reasonScope: 'take', rehearsalDraftId: draftId },
      ],
      sound: expect.arrayContaining([
        expect.objectContaining({ assetId: wavId, sourceTimeMs: 1308, origin: { kind: 'occurrence', shotId: base.id, occurrenceId: first, clipId, takeId: changingTake, index: 0, shotName: '重复出现', takeName: '临时当前演法',
          selectionReason: '这次始终先露面', reasonScope: 'occurrence' } }),
        expect.objectContaining({ assetId: wavId, sourceTimeMs: 2184, origin: { kind: 'occurrence', shotId: base.id, occurrenceId: repeat, clipId, takeId: pinnedTake, index: 1, shotName: '重复出现', takeName: '指定的演法',
          selectionReason: '第二次露面故意迟一拍', reasonScope: 'take' } }),
        expect.objectContaining({ assetId: wavId, sourceTimeMs: 168, origin: { kind: 'sequence', clipId: mixId } }),
      ]),
    });
    if (overlap.status !== 'frozen') throw new Error('Expected valid trace.');
    expect(overlap.picture[0]).not.toHaveProperty('rehearsalDraftId');
    const notes: NonNullable<DeliveryProvenanceAction['reviewPoints']> = [
      { timeMs: 958, occurrenceId: repeat, note: '接续故意留白', disposition: 'intentional', pictureViewed: true, soundListened: true },
      { timeMs: 958, occurrenceId: first, note: '仍需核对出场', disposition: 'unresolved', pictureViewed: false, soundListened: false },
      { timeMs: 1300, occurrenceId: first, note: '不是同一次出镜', disposition: 'unresolved', pictureViewed: true, soundListened: true },
      { timeMs: 1650, occurrenceId: repeat, note: '范围之外', disposition: 'unresolved', pictureViewed: true, soundListened: false },
    ];
    const coverage = await query(958, jobId, notes);
    const archive = (await makeStore().readDeliveryProvenance(jobId))!;
    const media = QueueReceiptSchema.parse(await queue.command({ kind: 'status', jobId })).media!;
    // A genuine stream can have a missing codec title. Older archives may
    // instead lack stream proof even when duration metadata is available.
    expect(media.audio).toBeNull();
    expect(locateDeclaredDeliveryReview({ ...archive, audioEvidence: 'unverified' }, [notes[0]!], media))
      .toMatchObject({ points: [{ status: 'bound', soundListened: true, sound: 'audio-extent-unverified' }] });
    expect(locateDeclaredDeliveryReview(archive, [notes[0]!], { ...media, audioLengthDeltaMs: undefined }))
      .toMatchObject({ points: [{ status: 'bound', soundListened: true, sound: 'audio-extent-unverified' }] });
    expect(coverage).toMatchObject({ status: 'frozen', revision: 7, reviewCoverage: { mode: 'director-declared', wholeFilm: 'not-certified',
      points: [
        { status: 'bound', picture: 'declared-viewed', sound: 'declared-listened',
          position: { occurrenceId: repeat, takeId: pinnedTake, role: 'incoming', sourceTimeMs: 2083 } },
        { status: 'bound', picture: 'unverified', sound: 'unverified', position: { occurrenceId: first, role: 'outgoing' } },
        { status: 'wrong-occurrence', picture: 'unverified', sound: 'unverified' },
        { status: 'outside-frozen-range', picture: 'unverified', sound: 'unverified' },
      ] } });
    expect(await query(958, jobId, [
      { ...notes[0]!, timeMs: 100, occurrenceId: first },
      { ...notes[0]!, timeMs: 1400 },
    ])).toMatchObject({ reviewCoverage: { points: [
      { status: 'bound', soundListened: true, sound: 'before-stream' },
      { status: 'bound', soundListened: true, sound: 'after-stream' },
    ] } });
    expect(await query(958, silentJobId, [notes[0]!, { ...notes[0]!, timeMs: 1300 }])).toMatchObject({
      reviewCoverage: { points: [
        { status: 'bound', picture: 'declared-viewed', sound: 'stream-absent' },
        { status: 'outside-recorded-media', picture: 'unverified', sound: 'unverified' },
      ] },
    });
    // Range declarations bind exact output-frame intervals and leave both occurrences' unchecked complements.
    const ranges = [{ occurrenceId: repeat, startFrame: 23, endFrame: 36, note: '转场后核验',
      disposition: 'intentional' as const, pictureViewed: true, soundListened: true, subtitlesChecked: false, cutsChecked: true }];
    const rangeReply = await send('export.queue', { sessionId, action: { kind: 'provenance', jobId, timeMs: 958,
      reviewRanges: ranges } });
    expect(rangeReply).toMatchObject({ ok: true, data: { reviewRangeCoverage: {
      wholeFilm: 'not-certified', expectedFrames: 40, recordedFrames: 60,
      occurrences: expect.arrayContaining([
        expect.objectContaining({ occurrenceId: first, unchecked: expect.objectContaining({ picture: [{ startFrame: 0, endFrame: 30 }] }) }),
        expect.objectContaining({ occurrenceId: repeat, unchecked: expect.objectContaining({
          picture: [{ startFrame: 18, endFrame: 23 }, { startFrame: 36, endFrame: 40 }],
          subtitles: [{ startFrame: 18, endFrame: 40 }],
          sound: [{ startFrame: 18, endFrame: 40 }],
        }) }),
      ]), ranges: [expect.objectContaining({ status: 'bound', position: expect.objectContaining({ occurrenceId: repeat, frameIndex: 23 }),
        sound: 'outside-audio-extent' })] } } });
    const recorded = await queue.provenance({ kind: 'provenance', jobId, timeMs: 958,
      reviewRanges: ranges, expectedReviewRangeVersion: 0 });
    expect(recorded).toMatchObject({ reviewRangeCoverage: { recordVersion: 1 } });
    await expect(queue.provenance({ kind: 'provenance', jobId, timeMs: 958,
      reviewRanges: [], expectedReviewRangeVersion: 0 })).rejects.toThrow('STALE_REVIEW_RANGE');
    const inherit = (target: string) => queue.provenance({ kind: 'provenance', jobId: target, timeMs: 0,
      inheritReviewFromJobId: jobId, expectedReviewRangeVersion: 0 });
    expect(DeliveryProvenanceResultSchema.parse(await inherit(equivalentJobId)))
      .toMatchObject({ reviewInheritance: { status: 'inherited', affected: [] }, reviewRangeCoverage: { recordVersion: 1, ranges: [{ declaration: ranges[0] }] } });
    expect(await inherit(silentJobId)).toMatchObject({ reviewInheritance: { status: 'not-equivalent', affected: [{ occurrenceId: first }, { occurrenceId: repeat }] },
      reviewRangeCoverage: { rangeTotal: 0, recordVersion: 0 } });
    const reopenedReviewQueue = new ExportQueue(makeStore(), exporter());
    await reopenedReviewQueue.open();
    expect(await reopenedReviewQueue.provenance({ kind: 'provenance', jobId, timeMs: 958, includeStoredReviewRanges: true }))
      .toMatchObject({ reviewRangeCoverage: { recordVersion: 1, ranges: [{ declaration: ranges[0] }] } });
    reopenedReviewQueue.close();
    const { session: projectSession, revision } = (await send('query', { target: { kind: 'project' } })).data;
    const resume = await send('rehearsal', { session: projectSession, action: { kind: 'resume',
      draftId: overlap.picture[1]?.rehearsalDraftId, expectedRevision: revision } });
    expect(resume).toMatchObject({ ok: true, data: { status: 'resumed', draftId, candidate: { changed: 1 } } });
    expect(editorProjectStore.getSnapshot()).toMatchObject({ revision,
      project: { shots: [{ name: '后来改名', audioClips: [{ volume: 1 }] }] } });
    const silent = await query(958, silentJobId);
    expect(silent).toMatchObject({ status: 'frozen', audioEvidence: 'stream-absent', sound: [],
      picture: [{ occurrenceId: first, takeId: pinnedTake, reasonScope: 'occurrence', selectionReason: '这次始终先露面' },
        { occurrenceId: repeat, takeId: pinnedTake, reasonScope: 'take' }] });
    if (silent.status !== 'frozen') throw new Error('Expected valid trace.');
    expect(silent.picture[0]).not.toHaveProperty('rehearsalDraftId');
    expect(await query(1300)).toMatchObject({ status: 'frozen', picture: [{ occurrenceId: repeat, role: 'single' }] });
    expect(await query(1650)).toEqual({ status: 'unknown', jobId, reason: 'TIME_OUTSIDE' });
    await drafts.discard(saved.project.id, root, draftId);
    const later = await query(958);
    if (later.status !== 'frozen') throw new Error('Expected still valid evidence');
    expect(later.picture[1]).not.toHaveProperty('rehearsalDraftId');
    expect(later.picture[1]).toHaveProperty('selectionReason', '第二次露面故意迟一拍');
    // The published source may be replaced while the durable CAS is waiting
    // for storage. The inherited declarations must never survive that race.
    await queue.provenance({ kind: 'provenance', jobId: equivalentJobId, timeMs: 0,
      reviewRanges: [], expectedReviewRangeVersion: 1 });
    const save = ExportQueueStore.prototype.save;
    const race = vi.spyOn(ExportQueueStore.prototype, 'save').mockImplementationOnce(async function (this: ExportQueueStore, index) {
      await save.call(this, index);
      await rename(outputPath, path.join(folder, 'replaced-original.mp4'));
      await writeFile(outputPath, 'other file');
    });
    try {
      await expect(queue.provenance({ kind: 'provenance', jobId: equivalentJobId, timeMs: 0,
        inheritReviewFromJobId: jobId, expectedReviewRangeVersion: 2 })).rejects.toThrow('STALE_REVIEW_RANGE');
    } finally { race.mockRestore(); }
    expect(await queue.provenance({ kind: 'provenance', jobId: equivalentJobId, timeMs: 0, includeStoredReviewRanges: true }))
      .toMatchObject({ reviewRangeCoverage: { recordVersion: 2, rangeTotal: 0 } });
    const reopenedRaceQueue = new ExportQueue(makeStore(), exporter());
    await reopenedRaceQueue.open();
    expect(await reopenedRaceQueue.provenance({ kind: 'provenance', jobId: equivalentJobId, timeMs: 0, includeStoredReviewRanges: true }))
      .toMatchObject({ reviewRangeCoverage: { recordVersion: 2, rangeTotal: 0 } });
    reopenedRaceQueue.close();
    // Direct append/remove use the same durable queue transaction. A target
    // replacement during save must roll back the exact previous declarations.
    const declaration = { ...ranges[0]!, occurrenceId: first, startFrame: 0, endFrame: 1 };
    const directCases = [
      { target: equivalentJobId, file: path.join(folder, 'same.mp4'), version: 2, prior: [],
        patch: { kind: 'append' as const, declarations: [declaration] } },
      { target: silentJobId, file: path.join(folder, 'silent.mp4'), version: 1, prior: [declaration],
        patch: { kind: 'remove' as const, indexes: [0] } },
    ];
    await queue.provenance({ kind: 'provenance', jobId: silentJobId, timeMs: 0,
      reviewRangePatch: { kind: 'append', declarations: [declaration] }, expectedReviewRangeVersion: 0 });
    for (const direct of directCases) {
      let entered!: () => void, proceed!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { proceed = resolve; });
      const gated = vi.spyOn(ExportQueueStore.prototype, 'save').mockImplementationOnce(async function (this: ExportQueueStore, index) {
        await save.call(this, index); entered(); await gate;
      });
      const mutation = queue.provenance({ kind: 'provenance', jobId: direct.target, timeMs: 0,
        reviewRangePatch: direct.patch, expectedReviewRangeVersion: direct.version }).then(value => ({ value }), error => ({ error }));
      await started;
      try {
        await rename(direct.file, direct.file + '.original');
        await writeFile(direct.file, 'replacement delivery');
      } finally { proceed(); }
      const outcome = await mutation;
      gated.mockRestore();
      expect((await makeStore().load()).items.find(row => row.jobId === direct.target)?.deliveryRangeReview)
        .toEqual({ version: direct.version, declarations: direct.prior });
      expect(outcome).toMatchObject({ error: expect.objectContaining({ message: 'STALE_REVIEW_RANGE' }) });
      const reopened = new ExportQueue(makeStore(), exporter());
      await reopened.open();
      expect(await reopened.provenance({ kind: 'provenance', jobId: direct.target, timeMs: 0, includeStoredReviewRanges: true }))
        .toEqual({ status: 'unknown', jobId: direct.target, reason: 'OUTPUT_CHANGED' });
      reopened.close();
    }
    expect(await query(958, jobId, notes)).toEqual({ status: 'unknown', jobId, reason: 'OUTPUT_CHANGED' });
    expect(await queue.provenance({ kind: 'provenance', jobId, timeMs: 958, includeStoredReviewRanges: true }))
      .toEqual({ status: 'unknown', jobId, reason: 'OUTPUT_CHANGED' });
    await queue.command({ kind: 'dismiss', jobId });
    expect(await makeStore().readDeliveryProvenance(jobId)).toBeUndefined();
  } finally {
    if (close) await close();
    editorProjectStore.clear();
    queue.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 20_000);

it('freezes off-picture provenance for two repeats of the same late dialogue across cuts', () => {
  const sequenceId = randomUUID(), shotId = randomUUID(), assetId = randomUUID(), clipId = randomUUID();
  const appearances = [randomUUID(), randomUUID(), randomUUID()];
  const seed = buildProject();
  const project = ProjectSchema.parse({ ...seed, activeEditorialSequenceId: sequenceId,
    assets: [...seed.assets, { id: assetId, kind: 'audio', name: '同一录音',
      relativePath: 'assets/late.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: 'a'.repeat(64) }],
    shots: [{ ...seed.shots[0]!, id: shotId, durationMs: 1000, name: '重复镜头', dialogues: [], timelineEvents: [],
      audioClips: [{ id: clipId, assetId, name: '延迟配音', role: 'dialogue', startMs: 800, endMs: 1000, offsetMs: 100, volume: 1 }] }],
    editorialSequences: [{ id: sequenceId, name: '冻结时的版本', occurrences: appearances.map((id, index) => ({
      id, shotId, sourceInMs: 0, sourceOutMs: 1000, dialogueOffsetMs: index < 2 ? 300 : 0,
      selectionReason: '这段配音来自第 ' + (index + 1) + ' 次出镜',
    })) }],
  });
  const candidate = { project, projectId: project.id, projectRoot: '/fixture', capturedAt: '2026-01-01T00:00:00.000Z', revision: 7,
    scope: { kind: 'range', startMs: 1000, endMs: 2500 },
    renderSettings: { fps: 24 }, mediaManifest: [{ assetId, sha256: 'a'.repeat(64) }],
  } as unknown as FrozenExportInput['candidate'];
  const archive = freezeDeliveryProvenance(randomUUID(), candidate, true)!;
  // The first audio origin is not in the archived picture range at all.
  expect(archive.picture.map(row => row.occurrenceId)).toEqual(appearances.slice(1));
  for (const index of [0, 1]) {
    const result = locateDeliveryProvenance(archive, index * 1000 + 180);
    expect(result).toMatchObject({ status: 'frozen', picture: [{ occurrenceId: appearances[index + 1], index: index + 1 }],
      sound: [{ assetId, sourceTimeMs: 180, origin: { kind: 'occurrence', occurrenceId: appearances[index], index, clipId,
        shotName: '重复镜头', selectionReason: `这段配音来自第 ${index + 1} 次出镜`, reasonScope: 'occurrence' } }] });
  }
});

it('does not turn a real short audio track into all-film sound coverage', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-delivery-media-range-'));
  try {
    const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const wav = path.join(folder, 'fixture.wav'), film = path.join(folder, 'short-tail.mp4');
    await writeFile(wav, pcmWav());
    await promisify(execFile)(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=24:d=1',
      '-t', '0.5', '-i', wav, '-c:v', 'libx264', '-c:a', 'aac', film]);
    const probe = await new FFmpegAdapter({ ffmpegPath, ffprobePath }).probeVideo(film);
    expect(probe).toMatchObject({ frameCount: 24, hasAudio: true });
    const media = deliveryMedia(probe)!;
    const seed = buildProject(), sequenceId = randomUUID(), occurrence = randomUUID(), shotId = seed.shots[0]!.id;
    const project = ProjectSchema.parse({ ...seed, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '短片', occurrences: [{ id: occurrence, shotId, sourceInMs: 0, sourceOutMs: 1000 }] }] });
    const archive = freezeDeliveryProvenance(randomUUID(), { project, projectId: project.id, projectRoot: folder,
      capturedAt: '2026-01-01T00:00:00.000Z', revision: 1, renderSettings: { fps: 24 }, mediaManifest: [],
    } as unknown as FrozenExportInput['candidate'], true)!;
    const result = locateDeclaredDeliveryRanges(archive, [{ occurrenceId: occurrence, startFrame: 0, endFrame: 24,
      note: '实际成片', disposition: 'unresolved', pictureViewed: true, soundListened: true,
      subtitlesChecked: true, cutsChecked: true }], media);
    expect(result).toMatchObject({ wholeFilm: 'not-certified', expectedFrames: 24, recordedFrames: 24,
      ranges: [{ status: 'bound', sound: 'outside-audio-extent' }],
      occurrences: [{ media: { sound: 'probed' }, unchecked: { picture: [], sound: [{ startFrame: 0, endFrame: 24 }] } }] });
    expect(result.occurrences[0]!.media.soundUnavailable.at(-1)!.endFrame).toBe(24);
    expect(result.occurrences[0]!.media.soundUnavailable.at(-1)!.startFrame).toBeLessThan(18);
  } finally { await rm(folder, { recursive: true, force: true }); }
}, 20_000);

it('records 65 distinct occurrences in bounded additions without losing earlier coverage after reopening', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-delivery-many-ranges-'));
  const root = path.join(folder, 'source.pandastage');
  const service = new ProjectService();
  const makeStore = () => new ExportQueueStore(path.join(folder, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  let queue = new ExportQueue(makeStore(), exporter(false, 65 * 24));
  try {
    const created = await service.create(root, { name: '长片' });
    const seed = new ShotService().create(created.project, { name: '同一镜头', durationMs: 1000 });
    const shot = seed.shots.at(-1)!, sequenceId = randomUUID(), jobId = randomUUID();
    const occurrences = Array.from({ length: 65 }, () => ({ id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 }));
    const project = ProjectSchema.parse({ ...seed, shots: [shot], activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '65次出镜', occurrences }] });
    const saved = await service.save(root, project, 1);
    await queue.open();
    await queue.submit(root, { project: saved.project, revision: 1, dirty: false, openInstanceId: 1 }, {
      jobId, outputPath: path.join(folder, 'many.mp4'), target: { format: 'mp4', scope: { kind: 'sequence', sequenceId } },
    });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId })).toMatchObject({ state: 'completed', released: true }),
      { timeout: 10_000, interval: 25 });
    const declarations = occurrences.map((row, index) => ({ occurrenceId: row.id, startFrame: index * 24, endFrame: (index + 1) * 24,
      note: '核对画面', disposition: 'unresolved' as const, pictureViewed: true, soundListened: false, subtitlesChecked: true, cutsChecked: true }));
    const first = await queue.provenance({ kind: 'provenance', jobId, timeMs: 0,
      reviewRangePatch: { kind: 'append', declarations: declarations.slice(0, 64) }, expectedReviewRangeVersion: 0 });
    expect(first).toMatchObject({ reviewRangeCoverage: { rangeTotal: 64, recordVersion: 1 } });
    await queue.provenance({ kind: 'provenance', jobId, timeMs: 0,
      reviewRangePatch: { kind: 'append', declarations: declarations.slice(64) }, expectedReviewRangeVersion: 1 });
    queue.close();
    queue = new ExportQueue(makeStore(), exporter(false));
    await queue.open();
    const last = await queue.provenance({ kind: 'provenance', jobId, timeMs: 0,
      includeStoredReviewRanges: true, reviewRangeOffset: 64 });
    expect(last).toMatchObject({ reviewRangeCoverage: { rangeTotal: 65, rangeOffset: 64, recordVersion: 2,
      ranges: [{ declaration: declarations[64] }], occurrences: occurrences.map(row => ({
        occurrenceId: row.id, unchecked: { picture: [], subtitles: [], cuts: [] },
      })) } });
    const remove = await queue.provenance({ kind: 'provenance', jobId, timeMs: 0,
      reviewRangePatch: { kind: 'remove', indexes: [64] }, expectedReviewRangeVersion: 2, reviewRangeOffset: 64 });
    expect(remove).toMatchObject({ reviewRangeCoverage: { rangeTotal: 64, rangeOffset: 0, recordVersion: 3,
      occurrences: expect.arrayContaining([expect.objectContaining({ occurrenceId: occurrences[64]!.id,
        unchecked: expect.objectContaining({ picture: [{ startFrame: 1536, endFrame: 1560 }] }) })]) } });
  } finally { queue.close(); await rm(folder, { recursive: true, force: true }); }
}, 20_000);

it.each([2, 5])('inherits only decoded equal half-open review intervals after a one-frame MP4 change (%ss)', async seconds => {
  const durationMs = seconds * 1000, shotMs = durationMs / 2, shotFrames = shotMs * 24 / 1000;
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-delivery-local-review-'));
  const root = path.join(folder, 'source.pandastage');
  const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
    ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
  const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
    ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
  const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
  const oldId = randomUUID(), newId = randomUUID(), audioId = randomUUID(), unknownId = randomUUID(), shortId = randomUUID();
  const wav = path.join(folder, 'audio.wav'), audioMaster = path.join(folder, 'same-audio.m4a'), otherAudio = path.join(folder, 'other-audio.m4a'), shortAudio = path.join(folder, 'short-audio.m4a');
  const start: ExportService['startFormalExport'] = ({ candidate }, assertOutputTargetUnchanged) => {
    const jobId = randomUUID();
    return { jobId, completion: (async () => {
      const started = performance.now();
      const before = process.memoryUsage();
      const outputPath = candidate.outputIntent.targetPath;
      await assertOutputTargetUnchanged();
      await promisify(execFile)(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=24:d=' + seconds,
        '-i', outputPath.endsWith('changed-audio.mp4') ? otherAudio : outputPath.endsWith('short-audio.mp4') ? shortAudio : audioMaster, ...(outputPath.endsWith('new.mp4') ? ['-vf', "drawbox=x=0:y=0:w=16:h=16:color=white:t=fill:enable='eq(n,10)'"] : []),
        '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-t', String(seconds), outputPath]);
      const probe = await adapter.probeVideo(outputPath);
      if (probe.frameCount === null) throw Error('Fixture did not produce a probeable frame count');
      const elapsedMs = performance.now() - started;
      const after = process.memoryUsage();
      return { jobId, status: 'completed' as const, phase: 'finished' as const,
        outputDirectory: null, projectDirectory: candidate.projectRoot, outputPath, probe,
        durationMs: Math.round(probe.durationSeconds * 1000), totalFrames: probe.frameCount,
        completedFrames: probe.frameCount, error: null, elapsedMs,
        // The fixture bypasses renderer/frame writes; only FFmpeg produces media.
        render: { peakPendingWrites: 0, totalBytes: 0, elapsedMs: 0, memory: {
          heapUsedStart: before.heapUsed, heapUsedEnd: after.heapUsed, heapUsedPeak: Math.max(before.heapUsed, after.heapUsed),
          rssStart: before.rss, rssEnd: after.rss, rssPeak: Math.max(before.rss, after.rss),
        } },
      };
    })() };
  };
  const store = new ExportQueueStore(path.join(folder, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  const queue = new ExportQueue(store, { ...exporter(), startFormalExport: start }, undefined, undefined, undefined, undefined, undefined,
    adapter.readDeliveryReviewMedia.bind(adapter));
  try {
    const diagnostic = pcmWav(seconds + 1);
    for (let i = 44; i < (seconds === 2 ? diagnostic.length : 44 + durationMs * 32); i += 2) {
      const ms = (i - 44) / 32;
      if (seconds === 2 || ms < 500 || ms >= durationMs - 500) diagnostic.writeInt16LE((i * 271 % 2048) - 1024, i);
    }
    await writeFile(wav, diagnostic);
    // Reuse identical encoded audio in the two picture variants; this tests
    // decoded sample equality, not AAC encoder scheduling reproducibility.
    for (const [file, filters] of [[audioMaster, []], [otherAudio, ['-af', 'volume=0.5']]] as const) {
      await promisify(execFile)(ffmpegPath, ['-v', 'error', '-i', wav, ...filters, '-c:a', 'aac', '-t', String(seconds), file]);
    }
    await promisify(execFile)(ffmpegPath, ['-v', 'error', '-i', wav, '-c:a', 'aac', '-t', '1', shortAudio]);
    const service = new ProjectService();
    const created = await service.create(root, { name: '局部复查' });
    const seed = new ShotService().create(created.project, { name: '重复镜头', durationMs: shotMs });
    const shot = seed.shots.at(-1)!, sequenceId = randomUUID(), first = randomUUID(), repeat = randomUUID();
    const assetId = randomUUID(), clipId = randomUUID(), relativePath = 'assets/review.wav';
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), diagnostic);
    const project = ProjectSchema.parse({ ...seed, shots: [shot], assets: [{ id: assetId, kind: 'audio', name: '验收录音', relativePath, mimeType: 'audio/wav', durationMs: (seconds + 1) * 1000,
      sha256: createHash('sha256').update(diagnostic).digest('hex') }], activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '两次出镜', audioMix: { clips: [{ id: clipId, assetId, name: '验收录音', bus: 'effects', startMs: 0, endMs: seconds === 2 ? durationMs : 500, offsetMs: 0, gain: 1 },
        ...(seconds === 5 ? [{ id: randomUUID(), assetId, name: '第二次撞击', bus: 'effects' as const, startMs: durationMs - 500, endMs: durationMs, offsetMs: durationMs - 500, gain: 1 }] : [])] }, occurrences: [
        { id: first, shotId: shot.id, sourceInMs: 0, sourceOutMs: shotMs },
        { id: repeat, shotId: shot.id, sourceInMs: 0, sourceOutMs: shotMs },
      ] }] });
    const saved = await service.save(root, project, 1);
    await queue.open();
    let edited = saved;
    for (const [jobId, name] of [[oldId, 'old.mp4'], [newId, 'new.mp4'], [audioId, 'changed-audio.mp4'], [shortId, 'short-audio.mp4'], [unknownId, 'unknown-audio.mp4']] as const) {
      if (jobId === newId) edited = await service.save(root, ProjectSchema.parse({ ...saved.project, shots: [{ ...saved.project.shots[0]!,
        camera: { mode: 'manual', keys: [{ timeMs: 417, centerX: 300, centerY: 300, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' }] } }] }), 2);
      if (jobId === audioId) edited = await service.save(root, ProjectSchema.parse({ ...edited.project, editorialSequences: edited.project.editorialSequences!.map(row => ({ ...row, audioMix: { clips: row.audioMix!.clips!.map(clip => ({ ...clip, gain: 0.5 })) } })) }), 3);
      if (jobId === shortId) edited = await service.save(root, ProjectSchema.parse({ ...edited.project, editorialSequences: edited.project.editorialSequences!.map(row => ({ ...row, audioMix: { clips: row.audioMix!.clips!.filter(clip => clip.startMs < 1000).map(clip => ({ ...clip, gain: 1, endMs: Math.min(clip.endMs, 1000) })) } })) }), 4);
      if (jobId === unknownId) edited = await service.save(root, ProjectSchema.parse({ ...edited.project, editorialSequences: edited.project.editorialSequences!.map(row => ({ ...row, audioMix: undefined })) }), 5);
      const version = jobId === oldId ? saved : edited;
      const revision = jobId === oldId ? 1 : jobId === newId ? 2 : jobId === audioId ? 3 : jobId === shortId ? 4 : 5;
      await queue.submit(root, { project: version.project, revision, dirty: false, openInstanceId: 1 }, {
        jobId, outputPath: path.join(folder, name), target: { format: 'mp4', scope: { kind: 'sequence', sequenceId } },
      });
      await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId })).toMatchObject({ state: 'completed', released: true }),
        { timeout: 10_000, interval: 25 });
    }
    const oldPath = path.join(folder, 'old.mp4'), newPath = path.join(folder, 'new.mp4');
    const oldMedia = deliveryMedia(await adapter.probeVideo(oldPath))!;
    const newMedia = deliveryMedia(await adapter.probeVideo(newPath))!;
    expect(newMedia).toEqual(oldMedia);
    const oldProof = await adapter.readDeliveryReviewMedia(oldPath, oldMedia);
    const newProof = await adapter.readDeliveryReviewMedia(newPath, newMedia);
    expect(newProof.sound).toBe(oldProof.sound);
    expect(newProof.frames.flatMap((hash, frame) => hash === oldProof.frames[frame] ? [] : [frame])).toEqual([10]);
    const declarations = [first, repeat].map((occurrenceId, i) => ({
      occurrenceId, startFrame: i * shotFrames, endFrame: (i + 1) * shotFrames, note: '人工声明', disposition: 'unresolved' as const,
      pictureViewed: true, soundListened: true, subtitlesChecked: true, cutsChecked: true,
    }));
    await queue.provenance({ kind: 'provenance', jobId: oldId, timeMs: 0, reviewRangePatch: { kind: 'append', declarations }, expectedReviewRangeVersion: 0 });
    const result = DeliveryProvenanceResultSchema.parse(await queue.provenance({ kind: 'provenance', jobId: newId, timeMs: 0,
      inheritReviewFromJobId: oldId, expectedReviewRangeVersion: 0 }));
    expect(result).toMatchObject({ reviewInheritance: { status: 'partial-inherited', affected: [{ occurrenceId: first, index: 0 }] },
      reviewRangeCoverage: { wholeFilm: 'not-certified', recordVersion: 1,
        occurrences: [{ occurrenceId: first, unchecked: { picture: [{ startFrame: 9, endFrame: 12 }], subtitles: [{ startFrame: 9, endFrame: 12 }], cuts: [{ startFrame: 9, endFrame: 12 }], sound: [] } },
          { occurrenceId: repeat, unchecked: { picture: [], subtitles: [], cuts: [], sound: [] } }] } });
    if (seconds === 5) {
      const changed = await queue.provenance({ kind: 'provenance', jobId: audioId, timeMs: 0, inheritReviewFromJobId: oldId, expectedReviewRangeVersion: 0 });
      expect(changed.status).toBe('frozen');
      if (changed.status !== 'frozen') throw Error('missing frozen delivery');
      expect(changed.reviewInheritance?.status).toBe('partial-inherited');
      const coverage = changed.reviewRangeCoverage!.occurrences;
      // Both real impulses changed in amplitude; the verified quiet middle
      // must retain listening/cut declarations rather than invalidate all.
      for (const [row, edge, quiet] of [[coverage[0]!, 2, 36], [coverage[1]!, 118, 84]] as const) {
        expect(row.unchecked.picture).toEqual([]);
        for (const channel of ['sound', 'cuts'] as const) {
          const gaps = row.unchecked[channel];
          expect(gaps.some(range => range.startFrame <= edge && edge < range.endFrame)).toBe(true);
          expect(gaps.some(range => range.startFrame <= quiet && quiet < range.endFrame)).toBe(false);
        }
      }
      // The same five-second output with a real frozen overlap. Uniform decoded
      // pictures make a changed transition invisible to pixel hashes alone:
      // only the actual clock/transition dependency can protect that cut.
      const withTransition = ProjectSchema.parse({ ...saved.project,
        shots: saved.project.shots.map(shot => ({ ...shot, durationMs: 2750 })),
        editorialSequences: saved.project.editorialSequences!.map(sequence => ({ ...sequence,
          occurrences: sequence.occurrences.map((row, index) => ({ ...row, sourceOutMs: 2750,
            ...(index === 1 ? { transitionIn: { kind: 'dissolve', durationMs: 500 } } : {}) })),
        })) });
      const oldBlend = randomUUID(), newBlendSound = randomUUID(), changedBlend = randomUUID();
      for (const [jobId, name, revision] of [[oldBlend, 'transition-old.mp4', 6],
        [newBlendSound, 'transition-changed-audio.mp4', 7], [changedBlend, 'transition-changed.mp4', 8]] as const) {
        const version = await service.save(root, ProjectSchema.parse({ ...withTransition,
          editorialSequences: withTransition.editorialSequences!.map(sequence => ({ ...sequence,
            ...(jobId === newBlendSound ? { audioMix: { clips: sequence.audioMix!.clips!.map(clip => ({ ...clip, gain: 0.5 })) } } : {}),
            occurrences: sequence.occurrences.map((row, i) => jobId === changedBlend && i === 1
              ? { ...row, transitionIn: { kind: 'wipe', durationMs: 500, direction: 'right' } } : row),
          })) }), revision);
        await queue.submit(root, { project: version.project, revision, dirty: false, openInstanceId: 1 }, {
          jobId, outputPath: path.join(folder, name), target: { format: 'mp4', scope: { kind: 'sequence', sequenceId } },
        });
        await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId })).toMatchObject({ state: 'completed', released: true }),
          { timeout: 10_000, interval: 25 });
      }
      const blendDeclarations = declarations.map((row, i) => ({ ...row, startFrame: i === 0 ? 0 : 54, endFrame: i === 0 ? 66 : 120 }));
      await queue.provenance({ kind: 'provenance', jobId: oldBlend, timeMs: 0,
        reviewRangePatch: { kind: 'append', declarations: blendDeclarations }, expectedReviewRangeVersion: 0 });
      const blendResult = await queue.provenance({ kind: 'provenance', jobId: newBlendSound, timeMs: 0,
        inheritReviewFromJobId: oldBlend, expectedReviewRangeVersion: 0 });
      expect(blendResult).toMatchObject({ reviewInheritance: { status: 'partial-inherited' }, reviewRangeCoverage: {
        wholeFilm: 'not-certified', occurrences: [{ occurrenceId: first, unchecked: { picture: [], subtitles: [] } },
          { occurrenceId: repeat, unchecked: { picture: [], subtitles: [] } }],
      } });
      const cutResult = await queue.provenance({ kind: 'provenance', jobId: changedBlend, timeMs: 0,
        inheritReviewFromJobId: oldBlend, expectedReviewRangeVersion: 0 });
      expect(cutResult).toMatchObject({ reviewInheritance: { status: 'partial-inherited' }, reviewRangeCoverage: {
        wholeFilm: 'not-certified', occurrences: [
          { occurrenceId: first, unchecked: { picture: [{ startFrame: 53, endFrame: 66 }], subtitles: [{ startFrame: 53, endFrame: 66 }],
            cuts: [{ startFrame: 53, endFrame: 66 }], sound: [] } },
          { occurrenceId: repeat, unchecked: { picture: [{ startFrame: 54, endFrame: 67 }], subtitles: [{ startFrame: 54, endFrame: 67 }],
            cuts: [{ startFrame: 54, endFrame: 67 }], sound: [] } },
        ],
      } });
      // A 1 ms cut move that is invisible even to exact sampled source times:
      // F24 is still the first appearance; from F25 onward the extra 1 ms trim
      // offsets the shifted cut. The actual half-open edge must still be reviewed.
      const oldCut = randomUUID(), newCut = randomUUID();
      for (const [jobId, name, revision] of [[oldCut, 'subframe-old.mp4', 9], [newCut, 'subframe-edited.mp4', 10]] as const) {
        const changed = jobId === newCut;
        const version = await service.save(root, ProjectSchema.parse({ ...saved.project,
          shots: saved.project.shots.map(shot => ({ ...shot, durationMs: 4000 })),
          editorialSequences: saved.project.editorialSequences!.map(sequence => ({ ...sequence,
            occurrences: sequence.occurrences.map((row, index) => index === 0
              ? { ...row, sourceOutMs: changed ? 1002 : 1001 }
              : { ...row, sourceInMs: changed ? 1 : 0, sourceOutMs: 3999 }),
          })) }), revision);
        await queue.submit(root, { project: version.project, revision, dirty: false, openInstanceId: 1 }, {
          jobId, outputPath: path.join(folder, name), target: { format: 'mp4', scope: { kind: 'sequence', sequenceId } },
        });
        await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId })).toMatchObject({ state: 'completed', released: true }),
          { timeout: 10_000, interval: 25 });
      }
      await queue.provenance({ kind: 'provenance', jobId: oldCut, timeMs: 0,
        reviewRangePatch: { kind: 'append', declarations: declarations.map((row, i) => ({ ...row,
          startFrame: i === 0 ? 0 : 25, endFrame: i === 0 ? 25 : 120 })) }, expectedReviewRangeVersion: 0 });
      expect(await queue.provenance({ kind: 'provenance', jobId: newCut, timeMs: 0,
        inheritReviewFromJobId: oldCut, expectedReviewRangeVersion: 0 })).toMatchObject({ reviewInheritance: { status: 'partial-inherited' }, reviewRangeCoverage: {
        wholeFilm: 'not-certified', occurrences: [
          { occurrenceId: first, unchecked: { picture: [{ startFrame: 23, endFrame: 25 }], subtitles: [{ startFrame: 23, endFrame: 25 }],
            cuts: [{ startFrame: 23, endFrame: 25 }], sound: [] } },
          { occurrenceId: repeat, unchecked: { picture: [{ startFrame: 25, endFrame: 26 }], subtitles: [{ startFrame: 25, endFrame: 26 }],
            cuts: [{ startFrame: 25, endFrame: 26 }], sound: [] } },
        ],
      } });
    }
    for (const jobId of [...(seconds === 2 ? [audioId] : []), shortId, unknownId]) {
      expect(await queue.provenance({ kind: 'provenance', jobId, timeMs: 0, inheritReviewFromJobId: oldId,
        expectedReviewRangeVersion: 0 }), jobId).toMatchObject({ reviewInheritance: { status: 'partial-inherited' },
        reviewRangeCoverage: { wholeFilm: 'not-certified', recordVersion: 1, occurrences: [
          { occurrenceId: first, unchecked: { picture: [], subtitles: [], sound: [{ startFrame: 0, endFrame: shotFrames }], cuts: [{ startFrame: 0, endFrame: shotFrames }] } },
          { occurrenceId: repeat, unchecked: { picture: [], subtitles: [], sound: [{ startFrame: shotFrames, endFrame: shotFrames * 2 }], cuts: [{ startFrame: shotFrames, endFrame: shotFrames * 2 }] } },
        ] } });
    }
  } finally { queue.close(); await rm(folder, { recursive: true, force: true }); }
}, 40_000);

it('bounds fragmented inheritance with existing declarations and duplicate historical ranges', () => {
  const row = { occurrenceId: randomUUID(), startFrame: 0, endFrame: 12, note: '旧版人工记录',
    disposition: 'unresolved' as const, pictureViewed: true, soundListened: true, subtitlesChecked: true, cutsChecked: true };
  const before = Array.from({ length: 12 }, () => 'same');
  const after = before.map((value, index) => index === 3 || index === 8 ? 'changed' : value);
  const existing = { ...row, startFrame: 0, endFrame: 2 };
  expect(equivalentDeliveryRanges([row], before, after, [existing], 2)).toBeUndefined();
  expect(equivalentDeliveryRanges([row, row], before, after, [existing], 3)).toEqual([
    { ...row, startFrame: 5, endFrame: 7 }, { ...row, startFrame: 10, endFrame: 12 },
  ]);
  expect(existing).toEqual({ ...row, startFrame: 0, endFrame: 2 });
});

it('retains only fully equal PCM packets covering a frame and its neighbors', () => {
  const before = { sampleRate: 48000, packets: Array.from({ length: 8 }, (_, i) => ({ pts: i * 2000, count: 2000, hash: 'same' })) };
  const after = { ...before, packets: before.packets.map((row, i) => i === 3 ? { ...row, hash: 'changed' } : row) };
  expect(equivalentDeliveryAudioFrames(before, after, 24, 8)).toEqual([true, true, false, false, false, true, true, true]);
  expect(equivalentDeliveryAudioFrames(before, { ...after, packets: after.packets.slice(0, 7) }, 24, 8).slice(-2)).toEqual([false, false]);
});

it('keeps authored quiet and ordinary sources while excluding only unproven audio windows and neighbors', () => {
  const clip = { startMs: 0, endMs: 500, rate: 1, reverse: false, offsetMs: 0, origin: { kind: 'sequence' } };
  const tail = { ...clip, startMs: 4500, endMs: 5000 };
  const archive = { audioEvidence: 'stream-present', startMs: 0, endMs: 5000, fps: 24, sound: [clip, tail] } as unknown as import('../../src/shared/delivery-provenance').DeliveryProvenanceArchive;
  expect(simpleDeliverySoundFrames(archive, 120)).toEqual(Array(120).fill(true));
  for (const sound of [[], [{ ...clip, startMs: -1 }], [{ ...tail, endMs: 5001 }]])
    expect(simpleDeliverySoundFrames({ ...archive, sound: sound as typeof archive.sound }, 120)).toEqual(Array(120).fill(false));
  for (const bad of [
    { ...clip, rate: 2 }, { ...clip, reverse: true }, { ...clip, origin: { kind: 'unknown' } },
    { ...clip, gainEnvelope: [{ timeMs: 0, gain: 1 }] }, { ...clip, sourceEndMs: 10 },
  ]) {
    expect(simpleDeliverySoundFrames({ ...archive, sound: [bad, tail] as typeof archive.sound }, 120))
      .toEqual([...Array(13).fill(false), ...Array(107).fill(true)]);
  }
  expect(simpleDeliverySoundFrames({ ...archive, sound: [clip, clip, tail] as typeof archive.sound }, 120))
    .toEqual([...Array(13).fill(false), ...Array(107).fill(true)]);
});


it('freezes distinct exact direct-layer library origins for repeated names without claiming frame pixel identity', () => {
  const seed = buildProjectWithAnimation();
  const first = seed.assets.find(asset => asset.id === IDS.assetBg)!;
  const second = seed.assets.find(asset => asset.id === IDS.assetChar)!;
  if (first.kind !== 'image' || second.kind !== 'image') throw Error('Expected images');
  const snapshot = { sourceBasename: 'same.fla', sourceLibraryItemName: '酒楼/灯', targetName: '灯',
    sourceSha256: 'a'.repeat(64), selectedFrameIndex: 3, renderTargetId: 'lamp', previewSha256: 'c'.repeat(64) };
  first.flaSnapshot = snapshot;
  second.flaSnapshot = { ...snapshot, sourceSha256: 'b'.repeat(64), selectedFrameIndex: 8 };
  const original = seed.shots[0]!, id2 = randomUUID(), sequenceId = randomUUID(), a = randomUUID(), b = randomUUID();
  const background = original.layers.find(row => row.id === IDS.layerBg)!;
  const otherLayerId = randomUUID();
  const animationLayer = original.layers.find(row => row.id === IDS.layerAsset)!;
  const shot1 = { ...original, durationMs: 1000, layers: [{ ...background, source: { kind: 'asset', assetId: first.id } },
    { ...animationLayer, startTimeMs: 0, animationPlayback: { mode: 'once', endBehavior: 'hold' }, source: { kind: 'animation', animationId: IDS.animation } }],
    dialogues: [], timelineEvents: [], audioClips: [] };
  const shot2 = { ...original, id: id2, durationMs: 1000, layers: [{ ...background, id: otherLayerId, source: { kind: 'asset', assetId: second.id } }],
    backgroundLayerId: otherLayerId, dialogues: [], timelineEvents: [], audioClips: [] };
  const project = ProjectSchema.parse({ ...seed, shots: [shot1, shot2], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '同名不同来源', occurrences: [
      { id: a, shotId: original.id, sourceInMs: 0, sourceOutMs: 1000 }, { id: b, shotId: id2, sourceInMs: 0, sourceOutMs: 1000 },
    ] }] });
  const candidate = { project, projectId: project.id, projectRoot: '/fixture', capturedAt: '2026-01-01T00:00:00.000Z', revision: 7,
    renderSettings: { fps: 24 }, mediaManifest: [], } as unknown as FrozenExportInput['candidate'];
  const archive = freezeDeliveryProvenance(randomUUID(), candidate, false)!;
  const restored = DeliveryProvenanceArchiveSchema.parse(JSON.parse(JSON.stringify(archive)));
  expect(restored.librarySources?.rows).toHaveLength(3);
  const legacyAnimation = restored.librarySources!.rows.find(row => row.reference.kind === 'animation')!.reference;
  expect(legacyAnimation).not.toHaveProperty('symbolName');
  project.animations[0]!.source.sourceLibraryItemName = '甲/灯';
  const withExact = freezeDeliveryProvenance(randomUUID(), candidate, false)!;
  expect(withExact.librarySources!.rows.find(row => row.reference.kind === 'animation')?.reference).toMatchObject({ symbolName: '甲/灯', displayName: 'test animation' });
  const old = DeliveryProvenanceArchiveSchema.parse({ ...restored, librarySources: undefined });
  expect(equivalentDeliveryScope(restored, old)).toBe(true);
  // Old completed jobs keep their original unknown status for this detail.
  const oldResult = locateDeliveryProvenance(old, 0);
  expect(oldResult.status === 'frozen' && oldResult.picture[0]?.librarySources).toBeUndefined();
  for (const [index, occurrenceId, sha, frame] of [[0, a, 'a', 3], [1, b, 'b', 8]] as const) {
    const result = DeliveryProvenanceResultSchema.parse(locateDeliveryProvenance(restored, index * 1000 + 100));
    expect(result).toMatchObject({ status: 'frozen', picture: [{ occurrenceId,
      librarySources: [{ kind: 'still', symbolName: '酒楼/灯', sourceSha256: sha.repeat(64), selectedFrameIndex: frame },
        ...(index === 0 ? [{ kind: 'animation', displayName: 'test animation', renderTargetId: 'test-render-target', sourceSha256: 'b'.repeat(64), startFrameIndex: 0, endFrameIndex: 20 }] : [])],
      omittedLibrarySources: 0 }] });
  }
});

it('B54 verifies a sealed complete-project delivery only for the exact saved, unambiguous editable range', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-finished-performance-'));
  const root = path.join(folder, 'source.pandastage');
  const service = new ProjectService();
  const store = () => new ExportQueueStore(path.join(folder, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  let queue = new ExportQueue(store(), exporter(false, 24));
  try {
    const created = await service.create(root, { name: '成片源' });
    const seed = new ShotService().create(created.project, { name: '单次', durationMs: 1000 });
    const shot = seed.shots.at(-1)!, sequenceId = randomUUID(), occurrenceId = randomUUID(), jobId = randomUUID();
    const project = ProjectSchema.parse({ ...seed, shots: [shot], activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '成片', occurrences: [{ id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 }] }] });
    const saved = await service.save(root, project, 1);
    await queue.open();
    const outputPath = path.join(folder, 'finished.mp4');
    await queue.submit(root, { project: saved.project, revision: 1, dirty: false, openInstanceId: 1 }, {
      jobId, outputPath, target: { format: 'mp4', scope: { kind: 'project' } },
    });
    await vi.waitFor(async () => expect(await queue.command({ kind: 'status', jobId })).toMatchObject({ state: 'completed', released: true }),
      { timeout: 10_000, interval: 25 });
    queue.close(); queue = new ExportQueue(store(), exporter(false, 24)); await queue.open();
    const range = { shotId: shot.id, startMs: 250, endMs: 750 };
    const evidence = await queue.performanceDeliveryEvidence(jobId, root, saved.project, range);
    expect(evidence).toMatchObject({ jobId, occurrenceId, startFrame: 6, endFrame: 18, projectSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(await queue.performanceDeliveryEvidence(jobId, root, { ...saved.project, name: '更新' }, range)).toBeUndefined();
    expect(await queue.performanceDeliveryEvidence(jobId, root, saved.project, { ...range, endMs: 2000 })).toBeUndefined();
    await writeFile(outputPath, 'replacement file with different bytes');
    expect(await queue.performanceDeliveryEvidence(jobId, root, saved.project, range)).toBeUndefined();
  } finally { queue.close(); await rm(folder, { recursive: true, force: true }); }
});
