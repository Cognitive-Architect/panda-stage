import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { occurrenceId as audioOccurrenceId } from '../../src/domain/composition-audio-occurrences';
import { editorialMixClips } from '../../src/domain/selectors/editorialMix';
import { applyDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject } from '../unit/domain/testProject';

function tone(sample: number, tail = sample) {
  const wave = Buffer.alloc(44 + 3200);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  const midpoint = 44 + 1600;
  for (let i = 44; i < wave.length; i += 2) wave.writeInt16LE(i < midpoint ? sample : tail, i);
  return wave;
}

it.each([
  { scenario: 'checks without history or retention, and never accepts missing required live recording even with a retained copy', mixed: false },
  { scenario: 'keeps valid pickup notes on both drafts when another note names the wrong appearance', mixed: true },
  { scenario: 'accepts the corrected pickup alongside the retained note on the same take', mixed: true, correct: true },
])('$scenario', async ({ mixed: mixedNotes, correct }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-required-adoption-'));
  const root = path.join(directory, 'series.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '两镜排练' });
  const source = buildProject();
  const first = source.shots[0]!, secondId = randomUUID();
  const [voiceId, sfxId, voiceClipId, sfxClipId, lineId] = Array.from({ length: 5 }, () => randomUUID());
  const voice = tone(4000), sfx = tone(-3000, 0);
  const sequenceId = randomUUID(), voiceOccurrenceId = randomUUID(), otherOccurrenceId = randomUUID();
  const deferred = [{ kind: 'decoration', shotId: first.id, startMs: 100, endMs: 140,
    location: { sequenceId, occurrenceId: voiceOccurrenceId },
    label: '留待补拍的速度线', reason: '不改必要闪躲及同期声，先交粗剪' }];
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const native = { ...first, backgroundLayerId: null, layers: [], dialogues: [], audioClips: [] };
  const sound = (id: string, name: string, bytes: Uint8Array) => ({
    kind: 'audio', id, name, mimeType: 'audio/wav', relativePath: 'assets/' + name + '.wav',
    durationMs: 200, sha256: hash(bytes),
  });
  const project = ProjectSchema.parse({ ...source, id: created.project.id, characters: [], voiceProfiles: [],
    assets: [sound(voiceId!, 'voice', voice), sound(sfxId!, 'crow', sfx)],
    editorialSequences: [{ id: sequenceId, name: '正式剪法', occurrences: [
      { id: voiceOccurrenceId, shotId: first.id, sourceInMs: 0, sourceOutMs: 300 },
      { id: otherOccurrenceId, shotId: secondId, sourceInMs: 0, sourceOutMs: 300 },
    ] }],
    activeEditorialSequenceId: sequenceId,
    shots: [
      { ...native, name: '出脚', dialogues: [{ id: lineId, speakerType: 'narrator', text: '看招', startMs: 100, endMs: 200,
        audioClipId: voiceClipId, subtitleStyleId: first.defaultSubtitleStyleId }],
      audioClips: [{ id: voiceClipId, assetId: voiceId, name: '对白', role: 'dialogue', startMs: 100, endMs: 200, offsetMs: 0, volume: 1 }] },
      { ...native, id: secondId, name: '闪开',
        audioClips: [{ id: sfxClipId, assetId: sfxId, name: '乌鸦叫', role: 'sfx', startMs: 200, endMs: 300, offsetMs: 0, volume: 1 }] },
    ],
  });
  const voiceFile = path.join(root, 'assets/voice.wav'), sfxFile = path.join(root, 'assets/crow.wav');
  await mkdir(path.dirname(voiceFile), { recursive: true });
  await writeFile(voiceFile, voice);
  await writeFile(sfxFile, sfx);
  await projects.save(root, project);
  const document = path.join(root, 'project.json'), original = await readFile(document);
  editorProjectStore.open(root, project);
  const before = editorProjectStore.getSnapshot();

  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  let holdFinalConfirmation: ((complete: () => void) => void) | undefined;
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const complete = () => {
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    };
    if (request.command.name === 'rehearsal' && request.command.action.kind === 'confirm' &&
        !request.prepareRehearsalConfirmation && holdFinalConfirmation) {
      const hold = holdFinalConfirmation;
      holdFinalConfirmation = undefined;
      hold(complete);
    } else complete();
  } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const file = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, file));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const rehearsal = async (action: object) => (await run('rehearsal', { session, action })).data;
    const staged = await rehearsal({ kind: 'start', goal: '整段踢空', expectedRevision: revision, shotIds: [first.id, secondId],
      variants: [{ label: '正式试演', operations: [{ name: 'shot.rename', shotId: first.id, title: '前镜修订' },
        { name: 'shot.rename', shotId: secondId, title: '后镜修订' }] }] });
    const candidateId = staged.candidates[0].id;
    const required = [{ kind: 'dialogue', shotId: first.id, id: lineId }, { kind: 'sound', shotId: secondId, id: sfxClipId }];
    const confirm = { kind: 'confirm', setId: staged.setId, candidateId, expectedRevision: revision };
    if (mixedNotes) {
      const retain = () => rehearsal({ ...confirm, kind: 'retain' });
      const early = await retain();
      const wrong = { ...deferred[0]!, label: '错位装饰', startMs: 151, endMs: 173,
        location: { sequenceId, occurrenceId: otherOccurrenceId } };
      expect(await rehearsal({ ...confirm, adoption: { mode: 'produce', required, deferred: [...deferred, wrong] } }))
        .toMatchObject({ status: 'adoption-blocked', invalidDeferredBeat: wrong });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      const late = await retain();
      expect(early.draftId).not.toBe(late.draftId);
      const expected = correct ? [...deferred, { ...wrong, location: deferred[0]!.location }] : deferred;
      if (correct) {
        expect(await rehearsal({ ...confirm, adoption: { mode: 'produce', required, deferred: expected } }))
          .toMatchObject({ status: 'confirmed', changed: true, deferredRehearsalBeats: expected });
      }
      for (const { draftId } of [early, late]) {
        editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
        const { session, revision: expectedRevision } = (await run('query', { target: { kind: 'project' } })).data;
        const send = async (action: object) => (await run('rehearsal', { session, action: { expectedRevision, ...action } })).data;
        const resumed = await send({ kind: 'resume', draftId });
        const adopted = await send({ kind: 'confirm', setId: resumed.setId, candidateId: resumed.candidate.id });
        expect(adopted).toMatchObject({ status: 'confirmed', changed: true, deferredRehearsalBeats: expected });
        const detail = (await run('director.review', { session, expectedRevision: adopted.revision,
          action: { kind: 'detail', reviewId: adopted.directorReviewId } })).data;
        expect(detail.receipt.deferredRehearsalBeats).toEqual(expected);
      }
      return;
    }
    const dry = await rehearsal({ ...confirm, adoption: { mode: 'check', required, deferred } });
    expect(dry).toMatchObject({ status: 'adoption-checked', changed: false, wouldChange: true,
      requirements: [{ required: required[0], startMs: 100, endMs: 200 }, { required: required[1], startMs: 200, endMs: 300 }],
      deferredRehearsalBeats: deferred });
    const missingAct = { kind: 'action', shotId: secondId, id: randomUUID() };
    expect(await rehearsal({ ...confirm, adoption: { mode: 'check', required: [...required, missingAct], deferred } }))
      .toMatchObject({ status: 'adoption-blocked', requirements: expect.arrayContaining([expect.objectContaining({
        required: missingAct, error: expect.stringContaining('必要动作'),
      })]) });
    const wrongNote = { ...deferred[0]!, location: { sequenceId, occurrenceId: otherOccurrenceId } };
    expect(await rehearsal({ ...confirm, adoption: { mode: 'produce', required, deferred: [wrongNote] } }))
      .toMatchObject({ status: 'adoption-blocked', invalidDeferredBeat: wrongNote });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(await readFile(document)).toEqual(original);
    await expect(readdir(path.join(directory, 'rehearsal-drafts'))).rejects.toMatchObject({ code: 'ENOENT' });

    const retained = await rehearsal({ kind: 'retain', setId: staged.setId, candidateId, expectedRevision: revision });
    expect(retained).toMatchObject({ status: 'retained', pinnedAudioCount: 2 });
    await writeFile(sfxFile, tone(777));
    const produced = { ...confirm, acceptPartialMedia: true, adoption: { mode: 'produce', required, deferred } };
    expect(await rehearsal(produced)).toMatchObject({ status: 'adoption-blocked',
      requirements: [{ required: required[0] }, { required: required[1], error: expect.stringContaining('当前版本') }] });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    await writeFile(sfxFile, sfx);
    for (const adoption of [undefined, { mode: 'produce', required }]) {
      const planId = randomUUID();
      const step = (edit: object) => ({ kind: 'start-sequence', expectedRevision: revision, planId, shotIds: [first.id, secondId],
        goal: '同编号替换', variant: { label: '导演检查的版本', operations: [
          { name: 'audio.edit', shotId: secondId, clipId: sfxClipId, edit },
        ] } });
      await rehearsal(step({ kind: 'rename', title: '原有音色' }));
      const ready = async () => await vi.waitFor(async () => {
        const status = await rehearsal({ kind: 'sequence-status', setId: planId });
        expect(status).toMatchObject({ status: 'ready', candidate: { id: expect.any(String), version: 1 } });
        expect(status.candidate.id).not.toBe(planId);
        return status.candidate.id as string;
      });
      const candidateId = await ready();
      const demand = { kind: 'confirm', expectedRevision: revision, setId: planId, candidateId, ...(adoption && { adoption }) };
      let finish: (() => void) | undefined;
      holdFinalConfirmation = complete => { finish = complete; };
      const pending = rehearsal(demand).then(data => ({ data }), (error: unknown) => ({ error }));
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      try {
        expect(await rehearsal({ kind: 'release', setId: planId })).toMatchObject({ status: 'released' });
        await rehearsal(step({ kind: 'replace-source', assetId: voiceId }));
        expect(await ready()).not.toBe(candidateId);
      } finally { finish?.(); }
      expect(await pending).toMatchObject({ error: { stdout: expect.stringContaining('REVISION_CONFLICT') } });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(await readFile(document)).toEqual(original);
      await rehearsal({ kind: 'release', setId: planId });
    }
    const gui = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
    const adopted = await gui({ sender, senderFrame }, { name: 'rehearsal', session, action: produced });
    expect(adopted).toMatchObject({ ok: true, data: { status: 'confirmed', changed: true, revision: revision + 1,
      directorReviewStatus: 'recorded', deferredRehearsalBeats: deferred } });
    const detail = (await run('director.review', { session, expectedRevision: revision + 1,
      action: { kind: 'detail', reviewId: adopted.data.directorReviewId } })).data;
    expect(detail.receipt.deferredRehearsalBeats).toEqual(deferred);
    const reviewId = adopted.data.directorReviewId;
    const list = (await run('director.review', { session, expectedRevision: revision + 1,
      action: { kind: 'list' } })).data;
    expect(list.reviews.find((row: { reviewId: string }) => row.reviewId === reviewId)).toMatchObject({
      deferredShotIds: [...new Set(deferred.map(note => note.shotId))],
    });
    const receivedBrief = await gui({ sender, senderFrame }, { name: 'director.review', session, expectedRevision: revision + 1,
      action: { kind: 'detail', reviewId, receiptMode: 'brief' } });
    expect(receivedBrief).toMatchObject({ ok: true, data: { receiptMode: 'brief',
      summary: { reviewId, deferredRehearsalBeats: deferred } } });
    expect(receivedBrief.data).not.toHaveProperty('receipt');
    expect(await gui({ sender, senderFrame }, { name: 'director.review', session, expectedRevision: revision + 1,
      action: { kind: 'detail', reviewId, includeRetainedStill: true } }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const names = () => editorProjectStore.getSnapshot()?.project.shots.map(shot => shot.name);
    expect(names()).toEqual(['前镜修订', '后镜修订']);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(await rehearsal({ ...produced, expectedRevision: revision + 1 })).toMatchObject({ status: 'confirmed', changed: false });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(names()).toEqual(['出脚', '闪开']);
    expect(editorProjectStore.redo()).toBe(true);
    expect(names()).toEqual(['前镜修订', '后镜修订']);

    // Reopen a formally authored partial dub: the first and third parts use the
    // original, while the middle must prove a second distinct live file.
    const replacementId = randomUUID(), replacementFile = path.join(root, 'assets/new-dub.wav');
    const replacement = tone(900);
    await writeFile(replacementFile, replacement);
    const dubSource = ProjectSchema.parse({ ...project, assets: [...project.assets, sound(replacementId, 'new-dub', replacement)] });
    const splice = (endMs: number) => applyDialogueVoiceSplice(dubSource, {
      shotId: first.id, dialogueId: lineId!, label: '局部替录',
      selected: { startMs: 130, endMs: 160 }, replacement: { assetId: replacementId, startMs: 0, endMs },
    }, 'fixed');
    const startDub = async (model: ReturnType<typeof splice>) => {
      await projects.save(root, model);
      editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
      const beforeDub = editorProjectStore.getSnapshot();
      const { session: localSession, revision: localRevision } = (await run('query', { target: { kind: 'project' } })).data;
      const runDub = async (action: object) => (await run('rehearsal', { session: localSession, action })).data;
      const preview = await runDub({ kind: 'start', goal: '核对必要对白的三段实际录音', expectedRevision: localRevision,
        shotIds: [first.id], variants: [{ label: '正式试演', operations: [{ name: 'shot.rename', shotId: first.id, title: '替录试演' }] }] });
      return { beforeDub, confirmDub: (mode: 'check' | 'produce') => runDub({
        kind: 'confirm', setId: preview.setId, candidateId: preview.candidates[0].id,
        expectedRevision: localRevision, adoption: { mode, required: [required[0]] },
        ...(mode === 'produce' && { acceptPartialMedia: true }),
      }) };
    };

    const shortened = await startDub(splice(15));
    expect(await shortened.confirmDub('produce')).toMatchObject({ status: 'adoption-blocked',
      requirements: [{ required: required[0], error: expect.stringContaining('未连续覆盖') }] });
    expect(editorProjectStore.getSnapshot()).toBe(shortened.beforeDub);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    const continuous = splice(30);
    const dub = await startDub(continuous);
    const exactDisk = await readFile(document);
    expect(await dub.confirmDub('check')).toMatchObject({ status: 'adoption-checked', changed: false,
      requirements: [{ required: required[0], startMs: 100, endMs: 200 }] });
    expect(editorProjectStore.getSnapshot()).toBe(dub.beforeDub);
    const replacementClipId = continuous.shots[0]!.dialogues[0]!.voiceSplice!.replacementClipId;
    await writeFile(replacementFile, tone(101));
    const blockedDub = await dub.confirmDub('produce');
    expect(blockedDub).toMatchObject({ status: 'adoption-blocked', retainedDraftId: expect.any(String),
      requirements: [{ required: required[0], missingClipIds: [replacementClipId], error: expect.stringContaining('当前版本') }] });
    expect(editorProjectStore.getSnapshot()).toBe(dub.beforeDub);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await readFile(document)).toEqual(exactDisk);

    // Existing confirmation drafts contained only proof and deferred notes, and
    // successful cue rows had no explicit editorial appearance.
    const draftsDir = path.join(directory, 'rehearsal-drafts');
    const [draftProjectKey] = await readdir(draftsDir);
    const record = path.join(draftsDir, draftProjectKey!, blockedDub.retainedDraftId + '.json');
    const old = JSON.parse(await readFile(record, 'utf8')) as {
      adoptionGate: { required?: unknown; proof: { appearance?: unknown }[] };
    };
    delete old.adoptionGate.required;
    for (const row of old.adoptionGate.proof) delete row.appearance;
    // Build a historical-format fixture without altering the evidence that was
    // present in that format (including all splice segment source intervals).
    await writeFile(record, JSON.stringify(old));

    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const beforeResume = editorProjectStore.getSnapshot();
    const { session: reopenedSession, revision: reopenedRevision } = (await run('query', { target: { kind: 'project' } })).data;
    const resumed = (await run('rehearsal', { session: reopenedSession, action: {
      kind: 'resume', draftId: blockedDub.retainedDraftId, expectedRevision: reopenedRevision,
    } })).data;
    expect(resumed).toMatchObject({ status: 'resumed', candidate: { id: expect.any(String) } });
    const ordinary = { kind: 'confirm', setId: resumed.setId, candidateId: resumed.candidate.id,
      expectedRevision: reopenedRevision, acceptPartialMedia: true };
    const reopenConfirm = async (options: object = {}) => (await run('rehearsal', { session: reopenedSession,
      action: { ...ordinary, ...options } })).data;
    expect(await reopenConfirm()).toMatchObject({ status: 'adoption-blocked',
      requirements: [{ required: required[0], missingClipIds: [replacementClipId], error: expect.stringContaining('当前版本') }] });
    expect(await reopenConfirm({ adoption: { mode: 'produce', required: [required[1]] } }))
      .toMatchObject({ status: 'adoption-blocked', message: expect.stringContaining('已固定') });
    expect(editorProjectStore.getSnapshot()).toBe(beforeResume);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await readFile(document)).toEqual(exactDisk);

    await writeFile(replacementFile, replacement);
    const accepted = await gui({ sender, senderFrame }, { name: 'rehearsal', session: reopenedSession, action: ordinary });
    expect(accepted).toMatchObject({ ok: true, data: { status: 'confirmed', changed: true, directorReviewStatus: 'recorded' } });
    expect(await reopenConfirm({ expectedRevision: reopenedRevision + 1 })).toMatchObject({ status: 'confirmed', changed: false });
    expect(names()?.[0]).toBe('替录试演');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    // Both occurrences reference the same Shot. The full repeat is audible; it
    // cannot stand in for the separately trimmed or muted earlier appearance.
    const repeatedId = randomUUID();
    const sequence = project.editorialSequences![0]!;
    const [firstAppearance, secondAppearance] = sequence.occurrences;
    const namedCue = { ...required[1], location: { sequenceId, occurrenceId: otherOccurrenceId } };
    const repeatCue = { ...required[1], location: { sequenceId, occurrenceId: repeatedId } };
    const testCut = async (sourceOutMs: number, mute = false, repeated = true) => {
      const appearances = ProjectSchema.parse({ ...project, editorialSequences: [{ ...sequence, occurrences: [
        firstAppearance, { ...secondAppearance, sourceOutMs }, ...(repeated ? [{ ...secondAppearance, id: repeatedId }] : []),
      ], ...(mute && { audioMix: { mutedNativeClipIds: [audioOccurrenceId(otherOccurrenceId, [], sfxClipId!)] } }) }] });
      editorProjectStore.open(root, appearances);
      const beforeCut = editorProjectStore.getSnapshot();
      const { session: localSession, revision: localRevision } = (await run('query', { target: { kind: 'project' } })).data;
      const cutCommand = async (action: object) => (await run('rehearsal', { session: localSession, action })).data;
      const cutCandidate = await cutCommand({ kind: 'start', goal: '核对确切出镜的乌鸦叫', expectedRevision: localRevision,
        shotIds: [secondId], variants: [{ label: '正式试演', operations: [{ name: 'shot.rename', shotId: secondId, title: '动作试演' }] }] });
      const check = (required: object[], mode: 'check' | 'produce' = 'check', deferred?: object[]) => cutCommand({
        kind: 'confirm', setId: cutCandidate.setId, candidateId: cutCandidate.candidates[0].id, expectedRevision: localRevision,
        adoption: { mode, required, deferred }, ...(mode === 'produce' && { acceptPartialMedia: true }),
      });
      return { appearances, beforeCut, check, cutCommand, cutCandidate, localRevision };
    };
    const loneCut = await testCut(150, false, false);
    expect(await loneCut.check([required[1]!])).toMatchObject({ status: 'adoption-blocked',
      requirements: [{ required: required[1], error: expect.stringContaining('可听区间') }] });
    expect(editorProjectStore.getSnapshot()).toBe(loneCut.beforeCut);
    const retainLone = () => loneCut.cutCommand({ kind: 'retain', setId: loneCut.cutCandidate.setId,
      candidateId: loneCut.cutCandidate.candidates[0].id, expectedRevision: loneCut.localRevision });
    const earlyTrimmed = await retainLone();
    const invalidDecoration = [{ kind: 'decoration', shotId: secondId, startMs: 10, endMs: 30,
      label: '稍后补挂画', reason: '独立的待补备注', location: { sequenceId, occurrenceId: repeatedId } }];
    expect(await loneCut.check([required[1]!], 'produce', invalidDecoration)).toMatchObject({
      status: 'adoption-blocked', invalidDeferredBeat: invalidDecoration[0],
    });
    const lateTrimmed = await retainLone();
    expect(earlyTrimmed).toMatchObject({ status: 'retained', draftId: expect.any(String) });
    expect(lateTrimmed).toMatchObject({ status: 'retained', draftId: expect.any(String) });
    expect(lateTrimmed.draftId).not.toBe(earlyTrimmed.draftId);
    await projects.save(root, loneCut.appearances);
    const beforeReopen = await readFile(document);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const trimmedSnapshot = editorProjectStore.getSnapshot();
    const { session: trimmedSession, revision: trimmedRevision } = (await run('query', { target: { kind: 'project' } })).data;
    const trimmedRehearsal = async (action: object) => (await run('rehearsal', { session: trimmedSession, action })).data;
    for (const storedCut of [earlyTrimmed, lateTrimmed]) {
      const resumedCut = await trimmedRehearsal({ kind: 'resume', draftId: storedCut.draftId, expectedRevision: trimmedRevision });
      expect(resumedCut).toMatchObject({ status: 'resumed' });
      expect(await trimmedRehearsal({ kind: 'confirm', setId: resumedCut.setId, candidateId: resumedCut.candidate.id,
        expectedRevision: trimmedRevision, acceptPartialMedia: true })).toMatchObject({ status: 'adoption-blocked',
        requirements: [{ required: required[1], error: expect.stringContaining('可听区间') }] });
    }
    expect(editorProjectStore.getSnapshot()).toBe(trimmedSnapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await readFile(document)).toEqual(beforeReopen);
    const retainedFiles = () => readdir(path.join(draftsDir, draftProjectKey!));
    const pendingFor = (candidateId: string) => retainedFiles().then(files =>
      files.filter(name => name.startsWith('adoption-') && name.endsWith(candidateId + '.json')));
    expect(await pendingFor(loneCut.cutCandidate.candidates[0].id)).toHaveLength(1);
    await trimmedRehearsal({ kind: 'discard-draft', draftId: earlyTrimmed.draftId, expectedRevision: trimmedRevision });
    expect(await pendingFor(loneCut.cutCandidate.candidates[0].id)).toHaveLength(1);
    await trimmedRehearsal({ kind: 'discard-draft', draftId: lateTrimmed.draftId, expectedRevision: trimmedRevision });
    expect(await pendingFor(loneCut.cutCandidate.candidates[0].id)).toHaveLength(0);
    for (const [cutAt, mute] of [[150, false], [250, false], [300, true]] as const) {
      const cut = await testCut(cutAt, mute);
      expect(editorialMixClips(cut.appearances)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: audioOccurrenceId(repeatedId, [], sfxClipId!) }),
      ]));
      expect(await cut.check([namedCue])).toMatchObject({ status: 'adoption-blocked',
        requirements: [{ required: namedCue, error: expect.stringContaining('可听区间') }] });
      expect(await cut.check([required[1]!])).toMatchObject({ status: 'adoption-blocked',
        requirements: [{ error: expect.stringContaining('确切出镜') }] });
      expect(await cut.check([repeatCue])).toMatchObject({ status: 'adoption-checked', changed: false });
      expect(await cut.check([namedCue], 'produce')).toMatchObject({ status: 'adoption-blocked' });
      expect(await pendingFor(cut.cutCandidate.candidates[0].id)).toHaveLength(0);
      expect(editorProjectStore.getSnapshot()).toBe(cut.beforeCut);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    }
    const completeCut = await testCut(300);
    expect(await completeCut.check([namedCue, repeatCue])).toMatchObject({ status: 'adoption-checked', changed: false });
    // Declaring a sound as optional remains a note; production checks only the required cues.
    const optionalCut = await testCut(150);
    const laterCue = [{ kind: 'secondary-sound', shotId: secondId, startMs: 10, endMs: 100,
      label: '原镜次要音效', reason: '先留剪法，次要声音稍后再补', location: namedCue.location }];
    expect(await optionalCut.check([repeatCue], 'produce', laterCue)).toMatchObject({ status: 'confirmed', changed: true,
      deferredRehearsalBeats: laterCue });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    const guardedCut = await testCut(300, false, false);
    await projects.save(root, guardedCut.appearances);
    // Keep a plain copy before naming the specific recording required by production.
    const early = await guardedCut.cutCommand({ kind: 'retain', setId: guardedCut.cutCandidate.setId,
      candidateId: guardedCut.cutCandidate.candidates[0].id, expectedRevision: guardedCut.localRevision });
    expect(early).toMatchObject({ status: 'retained', draftId: expect.any(String) });
    await writeFile(sfxFile, tone(802));
    const blocked = await guardedCut.check([namedCue], 'produce');
    expect(blocked).toMatchObject({ status: 'adoption-blocked', retainedDraftId: guardedCut.cutCandidate.candidates[0].id,
      requirements: [{ required: namedCue, error: expect.stringContaining('当前版本') }] });
    const confirmAfterReopen = async (draftId: string, model = guardedCut.appearances) => {
      await projects.save(root, model);
      const saved = await readFile(document);
      editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
      const before = editorProjectStore.getSnapshot();
      const { session, revision: expectedRevision } = (await run('query', { target: { kind: 'project' } })).data;
      const send = async (action: object) => (await run('rehearsal', { session, action })).data;
      const resumed = await send({ kind: 'resume', draftId, expectedRevision });
      expect(resumed).toMatchObject({ status: 'resumed' });
      const result = await send({ kind: 'confirm', setId: resumed.setId, candidateId: resumed.candidate.id,
        expectedRevision, acceptPartialMedia: true });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(await readFile(document)).toEqual(saved);
      return result;
    };
    expect(await confirmAfterReopen(early.draftId)).toMatchObject({ status: 'adoption-blocked',
      requirements: [{ required: namedCue, error: expect.stringContaining('当前版本') }] });

    // The file is restored but the native clip now draws from its silent half.
    await writeFile(sfxFile, sfx);
    const silence = ProjectSchema.parse({ ...guardedCut.appearances, shots: guardedCut.appearances.shots.map(shot => shot.id !== secondId ? shot : {
      ...shot, audioClips: shot.audioClips.map(clip => clip.id !== sfxClipId ? clip : { ...clip, offsetMs: 100 }),
    }) });
    expect(editorialMixClips(silence)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: audioOccurrenceId(otherOccurrenceId, [], sfxClipId!), offsetMs: 100 }),
    ]));
    expect(await confirmAfterReopen(blocked.retainedDraftId, silence)).toMatchObject({ status: 'adoption-blocked',
      message: expect.stringContaining('录音版本已变化') });

    // In a mixed blocked request, the verified crow cue must keep its exact
    // source range even though this cut cannot yet use the required dialogue.
    const mixedCut = ProjectSchema.parse({ ...project, editorialSequences: [{ ...sequence, occurrences: [
      { ...firstAppearance, sourceOutMs: 150 }, secondAppearance,
    ] }] });
    const openMixed = async (model = mixedCut) => {
      await projects.save(root, model);
      const saved = await readFile(document);
      editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
      const snapshot = editorProjectStore.getSnapshot();
      const { session, revision: expectedRevision } = (await run('query', { target: { kind: 'project' } })).data;
      const send = async (action: object) => (await run('rehearsal', { session, action })).data;
      return { snapshot, saved, send, expectedRevision };
    };
    // An invalid optional position cannot erase mandatory requirements or
    // the already identified native source interval, even when both required
    // cues are structurally valid and the crow file is currently missing.
    const intact = await openMixed(project);
    const intactCandidate = await intact.send({ kind: 'start', goal: '修正装饰位置前仍保留必要声音',
      expectedRevision: intact.expectedRevision, shotIds: [first.id, secondId], variants: [{
        label: '两镜定稿', operations: [{ name: 'shot.rename', shotId: first.id, title: '前镜定稿' },
          { name: 'shot.rename', shotId: secondId, title: '后镜定稿' }],
      }] });
    const intactIdentity = { setId: intactCandidate.setId, candidateId: intactCandidate.candidates[0].id,
      expectedRevision: intact.expectedRevision };
    expect(await intact.send({ ...intactIdentity, kind: 'confirm', adoption: { mode: 'check', required } }))
      .toMatchObject({ status: 'adoption-checked', changed: false });
    const intactEarly = await intact.send({ ...intactIdentity, kind: 'retain' });
    await rm(sfxFile);
    expect(await intact.send({ ...intactIdentity, kind: 'confirm', acceptPartialMedia: true,
      adoption: { mode: 'produce', required, deferred: [wrongNote] } }))
      .toMatchObject({ status: 'adoption-blocked', invalidDeferredBeat: wrongNote });
    const intactLate = await intact.send({ ...intactIdentity, kind: 'retain' });
    expect(intactEarly).toMatchObject({ status: 'retained' });
    expect(intactLate).toMatchObject({ status: 'retained' });
    const confirmIntact = async (model: typeof project, draftId: string) => {
      const reopened = await openMixed(model);
      const draft = await reopened.send({ kind: 'resume', draftId, expectedRevision: reopened.expectedRevision });
      expect(draft).toMatchObject({ status: 'resumed' });
      const outcome = await reopened.send({ kind: 'confirm', setId: draft.setId, candidateId: draft.candidate.id,
        expectedRevision: reopened.expectedRevision, acceptPartialMedia: true });
      return { reopened, outcome };
    };
    const expectNoAdoption = async ({ reopened }: Awaited<ReturnType<typeof confirmIntact>>) => {
      expect(editorProjectStore.getSnapshot()).toBe(reopened.snapshot);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(await readFile(document)).toEqual(reopened.saved);
    };
    for (const draft of [intactEarly, intactLate]) {
      const attempt = await confirmIntact(project, draft.draftId);
      expect(attempt.outcome).toMatchObject({ status: 'adoption-blocked',
        requirements: [{ required: required[0] }, { required: required[1], error: expect.stringContaining('当前版本') }] });
      await expectNoAdoption(attempt);
    }
    await writeFile(sfxFile, sfx);
    for (const draft of [intactEarly, intactLate]) {
      const attempt = await confirmIntact(silence, draft.draftId);
      expect(attempt.outcome).toMatchObject({ status: 'adoption-blocked', message: expect.stringContaining('录音版本已变化') });
      await expectNoAdoption(attempt);
    }
    const resolvedIntact = await confirmIntact(project, intactEarly.draftId);
    expect(resolvedIntact.outcome).toMatchObject({ status: 'confirmed', changed: true });
    expect(resolvedIntact.outcome).not.toHaveProperty('deferredRehearsalBeats');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    const mixed = await openMixed();
    const mixedCandidate = await mixed.send({ kind: 'start', goal: '一起核对同期声与乌鸦叫', expectedRevision: mixed.expectedRevision,
      shotIds: [first.id, secondId], variants: [{ label: '后镜定稿', operations: [{ name: 'shot.rename', shotId: secondId, title: '后镜录音已核对' }] }] });
    const mixedIdentity = { setId: mixedCandidate.setId, candidateId: mixedCandidate.candidates[0].id, expectedRevision: mixed.expectedRevision };
    const mixedBlocked = await mixed.send({ ...mixedIdentity, kind: 'confirm', adoption: { mode: 'produce', required } });
    expect(mixedBlocked).toMatchObject({ status: 'adoption-blocked', requirements: [
      { required: required[0], error: expect.stringContaining('可听区间') },
      { required: required[1], audio: { clipId: sfxClipId, sourceStartMs: 0, sourceEndMs: 100 } },
    ] });
    const mixedRetained = await mixed.send({ ...mixedIdentity, kind: 'retain' });
    expect(mixedRetained).toMatchObject({ status: 'retained' });
    const checkMixed = async (model: typeof project) => {
      const reopened = await openMixed(model);
      const take = await reopened.send({ kind: 'resume', draftId: mixedRetained.draftId, expectedRevision: reopened.expectedRevision });
      expect(take).toMatchObject({ status: 'resumed' });
      const result = await reopened.send({ kind: 'confirm', setId: take.setId, candidateId: take.candidate.id,
        expectedRevision: reopened.expectedRevision, acceptPartialMedia: true });
      return { result, reopened };
    };
    const wrongRangeWithRestoredDialogue = ProjectSchema.parse({ ...silence, editorialSequences: project.editorialSequences });
    const wrong = await checkMixed(wrongRangeWithRestoredDialogue);
    expect(wrong.result).toMatchObject({ status: 'adoption-blocked', message: expect.stringContaining('录音版本已变化') });
    expect(editorProjectStore.getSnapshot()).toBe(wrong.reopened.snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await readFile(document)).toEqual(wrong.reopened.saved);
    const repaired = await checkMixed(project);
    expect(repaired.result).toMatchObject({ status: 'confirmed', changed: true });
    expect(editorProjectStore.getSnapshot()?.project.shots.find(row => row.id === secondId)?.name).toBe('后镜录音已核对');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    close();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
