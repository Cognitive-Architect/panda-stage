import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectService } from '../../src/main/services/ProjectService';
import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMain } from 'electron';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { ProjectSchema, type Project } from '../../src/domain';
import { DirectorReceiptSchema, locateStyleOccurrence } from '../../src/shared/desktop-automation-director-api';
import { prepareDirectorReview, reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { applyDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { saveDirectorStyle } from '../../src/domain/scene/director-style-pass';
import { buildProject, IDS } from '../unit/domain/testProject';

it.each([false, true])('blind compares a single native camera setting using authored rule=%s, then adopts or undoes it without changing the script', (authored) => {
  const fixture = buildProject();
  const shot = fixture.shots[0]!;
  const assetId = randomUUID(), clipId = randomUUID();
  const key = (timeMs: number) => ({ timeMs, centerX: 960, centerY: 540, zoom: 1,
    rotationDeg: 0, interpolationToNext: 'linear' as const });
  const savedRule = { id: 'local-restraint', name: '作者保存的克制镜头', pace: 1, spacing: 1, cameraZoom: 1.2, reactionMs: 150, intensity: 0.6, tailMs: 200, composition: 'wide' };
  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const project = ProjectSchema.parse({ ...fixture, directorStyles: [savedRule],
    editorialSequences: [{ id: sequenceId, name: '风格实验', occurrences: [
      { id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 },
    ] }],
    assets: [...fixture.assets, { id: assetId, kind: 'audio', name: '固定声音', relativePath: 'assets/fixed.wav',
      mimeType: 'audio/wav', durationMs: 1000 }],
    shots: [{ ...shot, camera: { mode: 'manual', keys: [key(0), key(500), key(1000)] },
      audioClips: [{ id: clipId, assetId, name: '固定声音', role: 'sfx', startMs: 0, endMs: 1000, offsetMs: 0, volume: 1 }],
    }, ...fixture.shots.slice(1)],
  });
  editor.open('shared-camera.pandastage', project);
  try {
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId() };
    const original = editor.getSnapshot()!;
    let preview: Project | undefined;
    const run = (action: object, context: Record<string, unknown> = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      ...context, appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), value => { preview = value; return true; });
    const revision = original.revision;
    const start = { kind: 'style-camera-start', expectedRevision: revision, shotId: shot.id, timeMs: 500, inheritedZoom: 1.2, exceptionZoom: 1.45, ...(authored && { inheritedStyleId: savedRule.id }) };
    expect(run({ ...start, timeMs: 750 })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedZoom: 1 })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedStyleId: 'absurd' })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedStyleId: 'unknown' })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedStyleId: savedRule.id, inheritedZoom: 1.22 })).toMatchObject({ ok: false });
    const begun = run(start);
    if (!begun.ok) throw Error(begun.message);
    const setId = begun.data.setId;
    const candidates = begun.data.candidates as { id: string; label: string; changed: number }[];
    expect(candidates.map(item => item.label)).toEqual(['盲看 1', '盲看 2', '盲看 3']);
    expect(candidates.every(item => item.changed === 0)).toBe(true);
    expect(run({ kind: 'intent-reveal', setId, expectedRevision: revision })).toMatchObject({ ok: false });
    expect(run({ kind: 'compare', setId, candidateIds: candidates.map(item => item.id) })).toMatchObject({ ok: false });
    expect(run({ kind: 'intent-note', setId, candidateId: candidates[0]!.id, expectedRevision: revision, saw: '未看', unclear: '未看' })).toMatchObject({ ok: false });
    const zooms: number[] = [];
    for (const { id: candidateId } of candidates) {
      expect(run({ kind: 'preview', setId, candidateId, shotId: shot.id })).toMatchObject({
        ok: true, data: { silent: false, subtitlesHidden: false, artisticApproval: false },
      });
      const viewed = preview!.shots[0]!;
      zooms.push(viewed.camera!.keys[1]!.zoom);
      expect({ ...viewed, camera: original.project.shots[0]!.camera }).toEqual(original.project.shots[0]);
      expect(run({ kind: 'intent-note', setId, candidateId, expectedRevision: revision, saw: '看到了道具', unclear: '下一句才懂' }))
        .toMatchObject({ ok: true });
    }
    expect(zooms.sort((a, b) => a - b)).toEqual([1, 1.2, 1.45]);
    expect(editor.getSnapshot()).toBe(original);
    const revealed = run({ kind: 'intent-reveal', setId, expectedRevision: revision });
    if (!revealed.ok) throw Error(revealed.message);
    const choice = (revealed.data.candidates as typeof candidates).find(item => item.label.startsWith('继承'))!;
    expect(choice.label).toBe(authored ? '继承 · 已保存规则：作者保存的克制镜头' : '继承 · 本次指定倍率');
    expect(run({ kind: 'retain', setId, candidateId: choice.id, expectedRevision: revision })).toMatchObject({ ok: false });
    expect(run({ kind: 'confirm', setId, candidateId: choice.id, expectedRevision: revision })).toMatchObject({ ok: false });
    const prepared = run({ kind: 'confirm', setId, candidateId: choice.id, expectedRevision: revision, directorNote: '先看见道具，再听说法' },
      { prepareRehearsalConfirmation: true });
    if (!prepared.ok) throw Error(prepared.message);
    expect(prepared.data).toMatchObject({ status: 'confirmation-draft-ready',
      retainedDraft: { repairReadOnly: true, retainedForConfirmation: true,
        goal: authored ? '机位风格盲比 · 已保存规则 local-restraint / 倍率 1.2 · 500 ms' : '机位风格盲比' } });
    const reopened = run({ kind: 'resume', draftId: choice.id, expectedRevision: revision }, { rehearsalDraft: prepared.data.retainedDraft });
    if (!reopened.ok) throw Error(reopened.message);
    const resumedCandidate = reopened.data.candidate as { id: string };
    expect(run({ kind: 'confirm', setId: reopened.data.setId, candidateId: resumedCandidate.id, expectedRevision: revision }))
      .toMatchObject({ ok: false });
    const confirm = { kind: 'confirm', setId, candidateId: choice.id, expectedRevision: revision, directorNote: '先看见道具，再听说法' };
    expect(run({ ...confirm, reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId: randomUUID() } }))
      .toMatchObject({ ok: true, data: { status: 'adoption-blocked' } });
    expect(editor.getSnapshot()).toBe(original);
    const confirmation = run({ ...confirm, reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId } });
    expect(confirmation).toMatchObject({ ok: true, data: { changed: true, directorReceipt: { styleChoice: {
        shotId: shot.id, startMs: 500, endMs: 500, occurrence: {
          sequenceId, occurrenceId, takeId: null, nativeTakeId: null, sourceInMs: 0, sourceOutMs: 1000,
        },
      } } } });
    const adopted = editor.getSnapshot()!.project;
    if (!confirmation.ok) throw Error(confirmation.message);
    const receipt = DirectorReceiptSchema.parse(confirmation.data.directorReceipt);
    expect(reverseDirectorReview(adopted, receipt)).toMatchObject({ conflicts: [], project: { shots: [{ camera: original.project.shots[0]!.camera }, ...adopted.shots.slice(1)] } });
    const repeated = ProjectSchema.parse({ ...adopted, editorialSequences: adopted.editorialSequences!.map(sequence => ({
      ...sequence, occurrences: [...sequence.occurrences, { ...sequence.occurrences[0]!, id: randomUUID() }],
    })) });
    expect(reverseDirectorReview(repeated, receipt, undefined, undefined, true)).toMatchObject({
      project: repeated, conflicts: expect.any(Array), keptConflicts: [],
    });
    expect(reverseDirectorReview(repeated, receipt).conflicts).not.toHaveLength(0);
    const revisionAction = { kind: 'reverse', reviewId: receipt.id, operationId: randomUUID() };
    const reversal = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'director.review', session,
        expectedRevision: editor.getSnapshot()!.revision, action: revisionAction }), directorReceipt: receipt,
    }), () => false);
    expect(reversal).toMatchObject({ ok: true, data: { status: 'reversed', directorRevisionReceipt: {
      styleRevisionScope: { occurrence: receipt.styleChoice!.occurrence },
    } } });
    if (!reversal.ok) throw Error(reversal.message);
    const reverseReceipt = DirectorReceiptSchema.parse(reversal.data.directorRevisionReceipt);
    expect(reverseDirectorReview(editor.getSnapshot()!.project, reverseReceipt).conflicts).toHaveLength(0);
    expect(editor.undo()).toBe(true);
    expect(adopted.shots[0]!.camera?.keys).toEqual([key(0), { ...key(500), zoom: 1.2 }, key(1000)]);
    expect({ ...adopted.shots[0], camera: original.project.shots[0]!.camera }).toEqual(original.project.shots[0]);
    expect(adopted.directorStyles).toEqual(original.project.directorStyles);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(original.project);
    if (authored) {
      const currentRevision = editor.getSnapshot()!.revision;
      const again = run({ ...start, expectedRevision: currentRevision });
      if (!again.ok) throw Error(again.message);
      editor.editProject(current => saveDirectorStyle(current, { ...savedRule, composition: 'wide', cameraZoom: 1.25 }), '修改保存规则');
      expect(run({ kind: 'intent-reveal', setId: again.data.setId, expectedRevision: currentRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(run({ ...start, expectedRevision: editor.getSnapshot()!.revision })).toMatchObject({ ok: false });
    }
  } finally {
    editor.clear();
  }
});

it('atomically switches the exact saved camera segment, restores its original free basis and protects later author edits', () => {
  const fixture = buildProject(), shot = fixture.shots[0]!;
  const key = (timeMs: number) => ({ timeMs, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const });
  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const project = ProjectSchema.parse({ ...fixture,
    editorialSequences: [{ id: sequenceId, name: '切换', occurrences: [{ id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 }] }],
    shots: [{ ...shot, camera: { mode: 'manual', keys: [key(0), key(500), key(1000)] } }, ...fixture.shots.slice(1)],
  });
  editor.open('camera-switch.pandastage', project);
  try {
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId() };
    let preview: Project | undefined;
    const revision = () => editor.getSnapshot()!.revision;
    const run = (action: object, context: Record<string, unknown> = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      ...context, appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), value => { preview = value; return true; });
    const begin = (timeMs: number, inheritedZoom: number, exceptionZoom: number, prior?: unknown) => {
      const receipt = prior === undefined ? undefined : DirectorReceiptSchema.parse(prior);
      return run({ kind: 'style-camera-start', expectedRevision: revision(), shotId: shot.id, timeMs, inheritedZoom, exceptionZoom,
        ...(receipt && { replaceReviewId: receipt.id }) }, receipt ? { directorReceipt: receipt } : {});
    };
    const choose = (begun: ReturnType<typeof begin>, label: string) => {
      if (!begun.ok) throw Error(begun.message);
      const setId = begun.data.setId;
      const candidates = begun.data.candidates as { id: string; label: string }[];
      const before = editor.getSnapshot();
      const zooms: number[][] = [];
      for (const { id: candidateId } of candidates) {
        expect(run({ kind: 'preview', setId, candidateId, shotId: shot.id })).toMatchObject({ ok: true });
        zooms.push(preview!.shots[0]!.camera!.keys.map(key => key.zoom));
        expect(run({ kind: 'intent-note', setId, candidateId, expectedRevision: revision(), saw: '已看', unclear: '无' })).toMatchObject({ ok: true });
      }
      expect(editor.getSnapshot()).toBe(before);
      const revealed = run({ kind: 'intent-reveal', setId, expectedRevision: revision() });
      if (!revealed.ok) throw Error(revealed.message);
      const candidateId = (revealed.data.candidates as typeof candidates).find(row => row.label.startsWith(label))!.id;
      const confirmed = run({ kind: 'confirm', setId, candidateId, expectedRevision: revision(), directorNote: '局部风格',
        reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId } });
      if (!confirmed.ok) throw Error(confirmed.message);
      expect(confirmed.data).toMatchObject({ changed: true });
      return { receipt: DirectorReceiptSchema.parse(confirmed.data.directorReceipt), zooms };
    };
    const first = choose(begin(0, 1.2, 1.4), '继承');
    const second = choose(begin(500, 1.25, 1.5), '继承');
    const beforeSwitch = editor.getSnapshot()!.project;
    const switched = choose(begin(0, 1.3, 1.6, first.receipt), '继承');
    expect(switched.zooms.map(row => row[0]).sort()).toEqual([1, 1.3, 1.6]);
    expect(switched.receipt.styleChoice?.cameraSwitch).toEqual({ previousReviewId: first.receipt.id, freeZoom: 1 });
    expect(editor.getSnapshot()!.project.shots[0]!.camera!.keys.map(key => key.zoom)).toEqual([1.3, 1.25, 1]);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(beforeSwitch);
    expect(editor.redo()).toBe(true);
    const next = choose(begin(0, 1.5, 1.7, switched.receipt), '自由');
    expect(next.receipt.styleChoice?.cameraSwitch?.freeZoom).toBe(1);
    expect(editor.getSnapshot()!.project.shots[0]!.camera!.keys.map(key => key.zoom)).toEqual([1, 1.25, 1]);
    editor.editProject(value => ProjectSchema.parse({ ...value, shots: value.shots.map(row => row.id !== shot.id ? row : {
      ...row, camera: { ...row.camera!, keys: row.camera!.keys.map(key => key.timeMs !== 500 ? key : { ...key, zoom: 1.8 }) },
    }) }), '手修另一段');
    const edited = editor.getSnapshot();
    expect(begin(500, 1.35, 1.6, second.receipt)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.getSnapshot()).toBe(edited);
    expect(begin(0, 1.35, 1.6, second.receipt)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(editor.getSnapshot()).toBe(edited);
    expect(editor.getSnapshot()!.project.directorStyles).toEqual(project.directorStyles);
    expect({ ...editor.getSnapshot()!.project.shots[0], camera: shot.camera }).toEqual({ ...project.shots[0], camera: shot.camera });
  } finally { editor.clear(); }
});

it('resolves the old style by exact durable Main receipt after reopen and records one formal switch', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-camera-switch-'));
  const root = path.join(dir, 'camera.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '机位风格' });
  const fixture = buildProject(), source = fixture.shots[0]!;
  const key = (timeMs: number, zoom = 1) => ({ timeMs, centerX: 960, centerY: 540, zoom,
    rotationDeg: 0, interpolationToNext: 'linear' as const });
  const rawShot = { ...source, defaultSubtitleStyleId: created.project.subtitleStyles[0]?.id, backgroundLayerId: null, layers: [], dialogues: [], timelineEvents: [], audioClips: [],
    camera: { mode: 'manual' as const, keys: [key(0), key(500), key(1000)] } };
  const original = ProjectSchema.parse({ ...created.project, shots: [rawShot] });
  const adopted = ProjectSchema.parse({ ...original, shots: [{ ...rawShot, camera: { ...rawShot.camera, keys: [key(0), key(500, 1.2), key(1000)] } }] });
  const saved = await projects.save(root, adopted);
  const before = prepareDirectorReview(original, adopted, [source.id], '旧风格');
  const prior = DirectorReceiptSchema.parse({ ...before, styleChoice: { mode: 'style-camera', source: '旧风格', label: '继承',
    candidateId: randomUUID(), candidateVersion: 1, shotId: source.id, startMs: 500, endMs: 500 } });
  await createDirectorReviewStore(dir).save(adopted.id, root, prior);
  editor.open(root, saved.project);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  let seenPrior = false;
  let preview: Project | undefined;
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    if (request.command.name === 'rehearsal' && request.command.action.kind === 'style-camera-start')
      seenPrior = request.directorReceipt?.id === prior.id;
    const result = executeDesktopAutomation(request, project => { preview = project; return true; });
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    queueMicrotask(() => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result }));
  } };
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: path.resolve('scripts/panda-live.cjs'),
    userData: dir, appVersion: 'camera-style-switch-test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    readLiveProjectSnapshot: target => target === root ? { ...editor.getSnapshot()!, openInstanceId: editor.getProjectInstanceId()!, dirty: false } : null });
  try {
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const session = { sessionId: file.slice('desktop-automation-'.length, -'.json'.length), projectId: adopted.id, instanceId: editor.getProjectInstanceId()! };
    const send = (action: object) => ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1](
      { sender, senderFrame }, { name: 'rehearsal', session, action });
    const start = { kind: 'style-camera-start', expectedRevision: editor.getSnapshot()!.revision, shotId: source.id,
      timeMs: 500, inheritedZoom: 1.3, exceptionZoom: 1.6, replaceReviewId: prior.id };
    expect(await send({ ...start, replaceReviewId: randomUUID() })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const begun = await send(start);
    if (!begun.ok) throw Error(begun.message);
    expect(seenPrior).toBe(true);
    const setId = begun.data.setId;
    const zooms: number[] = [];
    for (const { id: candidateId } of begun.data.candidates as { id: string }[]) {
      expect(await send({ kind: 'preview', setId, candidateId, shotId: source.id })).toMatchObject({ ok: true });
      zooms.push(preview!.shots[0]!.camera!.keys[1]!.zoom);
      expect(await send({ kind: 'intent-note', setId, candidateId, expectedRevision: start.expectedRevision, saw: '看过', unclear: '无' })).toMatchObject({ ok: true });
    }
    expect(zooms.sort()).toEqual([1, 1.3, 1.6]);
    const revealed = await send({ kind: 'intent-reveal', setId, expectedRevision: start.expectedRevision });
    if (!revealed.ok) throw Error(revealed.message);
    const candidateId = (revealed.data.candidates as { id: string; label: string }[]).find(row => row.label.startsWith('继承'))!.id;
    const confirmed = await send({ kind: 'confirm', setId, candidateId, expectedRevision: start.expectedRevision, directorNote: '换另一种' });
    expect(confirmed).toMatchObject({ ok: true, data: { status: 'confirmed', changed: true, directorReviewStatus: 'recorded' } });
    const record = await createDirectorReviewStore(dir).get(adopted.id, root, confirmed.data.directorReviewId);
    expect(record?.styleChoice?.cameraSwitch).toEqual({ previousReviewId: prior.id, freeZoom: 1 });
    expect(editor.getSnapshot()!.project.shots[0]!.camera!.keys[1]!.zoom).toBe(1.3);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.camera!.keys[1]!.zoom).toBe(1.2);
  } finally { stop(); editor.clear(); await rm(dir, { recursive: true, force: true }); }
});

it.each([{ repeated: false, splice: false }, { repeated: true, splice: false }, { repeated: false, splice: true }])('blind compares one reaction sound ($repeated repeated, $splice splice) without changing camera or dialogue', async ({ repeated, splice }) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-style-sound-'));
  const root = path.join(folder, 'dining.pandastage'), projects = new ProjectService();
  try {
    const created = await projects.create(root, { name: '不突然特写' });
    const fixture = buildProject(), shot = fixture.shots[0]!;
    const voiceId = randomUUID(), sfxId = randomUUID(), voiceAsset = randomUUID(), soundAsset = randomUUID(), lineId = randomUUID();
    const wave = Buffer.alloc(44 + 16000);
    wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(16000, 40); wave.writeInt16LE(1234, 44);
    const hash = createHash('sha256').update(wave).digest('hex');
    await writeFile(path.join(root, 'assets/voice.wav'), wave);
    await writeFile(path.join(root, 'assets/swallow.wav'), wave);
    const png = await readFile('tests/fixtures/assets/熊猫 图片.png');
    const images = await Promise.all(fixture.assets.map(async asset => {
      const relativePath = 'assets/' + asset.relativePath;
      await writeFile(path.join(root, relativePath), png);
      return { ...asset, relativePath, sha256: createHash('sha256').update(png).digest('hex') };
    }));
    const rule = { id: 'restraint-reaction', name: '克制的迟到反应', pace: 1, spacing: 1, cameraZoom: 1, reactionMs: 150, intensity: 0.6, tailMs: 200, composition: 'wide' };
    const sound = { id: sfxId, assetId: soundAsset, name: '咽口水', role: 'sfx', startMs: 1200, endMs: 1300, offsetMs: 20, volume: 0.75 };
    const camera = { mode: 'manual', keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' }] };
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    let project = ProjectSchema.parse({ ...fixture, id: created.project.id, directorStyles: [rule],
      activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '反应声回看', occurrences: [
        { id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1600 },
        ...(repeated ? [{ id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1600 }] : []),
      ] }],
      assets: [...images, { id: voiceAsset, kind: 'audio', name: '录音', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: hash },
        { id: soundAsset, kind: 'audio', name: '反应声', relativePath: 'assets/swallow.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: hash }],
      shots: [{ ...shot, camera, dialogues: [{ id: lineId, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, text: '你先吃', startMs: 0, endMs: 1000, audioClipId: voiceId }],
        audioClips: [{ id: voiceId, assetId: voiceAsset, name: '原声', role: 'dialogue', startMs: 0, endMs: 800, offsetMs: 0, volume: 1 }, sound] }],
    });
    if (splice) project = applyDialogueVoiceSplice(project, { shotId: shot.id, dialogueId: lineId,
      label: '真实尾段替录', selected: { startMs: 500, endMs: 800 },
      replacement: { assetId: soundAsset, startMs: 100, endMs: 400 } }, 'fixed');
    const originalVoiceParts = project.shots[0]!.dialogues[0]!.voiceSplice?.clips ?? project.shots[0]!.audioClips.filter(clip => clip.role === 'dialogue');
    expect(originalVoiceParts).toHaveLength(splice ? 2 : 1);
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const original = editor.getSnapshot()!, session = { sessionId: randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId() };
    let preview: Project | undefined;
    const run = (action: object, context: Record<string, unknown> = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      ...context, appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), value => { preview = value; return true; });
    const start = { kind: 'style-sound-start', expectedRevision: original.revision, shotId: shot.id, dialogueId: lineId, clipId: sfxId,
      segment: { startMs: 800, endMs: 1600 }, inheritedStyleId: rule.id, inheritedReactionMs: 150, exceptionDelayMs: 500 };
    expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'rehearsal', session, action: start }).success).toBe(true);
    expect(run({ ...start, inheritedReactionMs: 151 })).toMatchObject({ ok: false });
    expect(run({ ...start, segment: { startMs: 1100, endMs: 1600 } })).toMatchObject({ ok: false });
    expect(run({ ...start, clipId: voiceId })).toMatchObject({ ok: false });
    const started = run(start);
    if (!started.ok) throw Error(started.message);
    const { setId } = started.data, candidates = started.data.candidates as { id: string; label: string }[];
    expect(candidates.map(row => row.label)).toEqual(['盲看 1', '盲看 2', '盲看 3']);
    expect(run({ kind: 'intent-reveal', setId, expectedRevision: original.revision })).toMatchObject({ ok: false });
    const starts: number[] = [];
    for (const { id } of candidates) {
      expect(run({ kind: 'preview', setId, candidateId: id, shotId: shot.id })).toMatchObject({ ok: true, data: { silent: false, artisticApproval: false } });
      const viewed = preview!.shots[0]!, moved = viewed.audioClips.find(clip => clip.id === sfxId)!;
      starts.push(moved.startMs);
      expect({ ...moved, startMs: sound.startMs, endMs: sound.endMs }).toEqual(sound);
      expect({ ...viewed, audioClips: original.project.shots[0]!.audioClips }).toEqual(original.project.shots[0]);
      expect(run({ kind: 'intent-note', setId, candidateId: id, expectedRevision: original.revision, saw: '先听到咽口水', unclear: '是不是饿了' })).toMatchObject({ ok: true });
    }
    expect(starts.sort((a,b) => a-b)).toEqual([950, 1200, 1300]); // anchor is recording end=800, not subtitle end=1000
    const reveal = run({ kind: 'intent-reveal', setId, expectedRevision: original.revision });
    if (!reveal.ok) throw Error(reveal.message);
    const selected = (reveal.data.candidates as typeof candidates).find(row => row.label.startsWith('继承'))!;
    expect(run({ kind: 'confirm', setId, candidateId: selected.id, expectedRevision: original.revision })).toMatchObject({ ok: false });
    const sourceWide = { kind: 'confirm', setId, candidateId: selected.id, expectedRevision: original.revision, directorNote: '保留宽机位，用局部反应声' };
    const reviewOccurrence = { shotId: shot.id, sequenceId, occurrenceId };
    expect(locateStyleOccurrence(original.project, { shotId: shot.id, ...start.segment }, reviewOccurrence)).toMatchObject({ sequenceId, occurrenceId });
    const scoped = { ...sourceWide, reviewOccurrence };
    if (repeated) {
      expect(run(scoped)).toMatchObject({ ok: true, data: { status: 'adoption-blocked' } });
      expect(run(sourceWide)).toMatchObject({ ok: true, data: { status: 'adoption-blocked' } });
      expect(editor.getSnapshot()).toEqual(original);
    }
    const confirm = repeated ? { ...sourceWide, styleSourceWide: true } : scoped;
    const prepared = run(confirm, { prepareRehearsalConfirmation: true });
    expect(prepared).toMatchObject({ ok: true, data: { status: 'confirmation-draft-ready', retainedDraft: { repairReadOnly: true,
      styleReaction: { shotId: shot.id, dialogueId: lineId, clipId: sfxId, sourceExitMs: 800, segment: start.segment, inheritedStyleId: rule.id, inheritedReactionMs: 150, exceptionDelayMs: 500 } } } });
    const applied = run(confirm);
    expect(applied).toMatchObject({ ok: true, data: { changed: true, directorReceipt: { styleChoice: {
      soundLocation: { clipId: sfxId, assetId: soundAsset, anchorDialogueId: lineId, anchorVoiceClipId: voiceId,
        startMs: 950, endMs: 1050, offsetMs: 20, anchorVoiceParts: originalVoiceParts.map(part => ({
          clipId: part.id, assetId: part.assetId, name: part.name, startMs: part.startMs, endMs: part.endMs, offsetMs: part.offsetMs,
        })) },
      ...(!repeated && { occurrence: { sequenceId, occurrenceId } }),
    } } } });
    const adopted = editor.getSnapshot()!.project;
    expect(adopted.shots[0]!.audioClips.find(clip => clip.id === sfxId)).toMatchObject({ startMs: 950, endMs: 1050 });
    expect(adopted.directorStyles).toEqual(original.project.directorStyles);
    if (!applied.ok) throw Error(applied.message);
    const review = DirectorReceiptSchema.parse(applied.data.directorReceipt);
    if (repeated) expect(review.styleChoice?.occurrence).toBeUndefined();
    // Select the exact durable prior receipt. A repeated source must not be
    // treated as one private appearance. The free reading is the original
    // timing, not the previous style's adopted timing.
    const switchStart = { ...start, expectedRevision: editor.getSnapshot()!.revision, replaceReviewId: review.id, exceptionDelayMs: 450 };
    const switched = run(switchStart, { directorReceipt: review });
    if (repeated) expect(switched).toMatchObject({ ok: false });
    else {
      if (!switched.ok) throw Error(switched.message);
      const switchSet = switched.data.setId;
      const readings = switched.data.candidates as typeof candidates;
      const switchTimes: number[] = [];
      for (const row of readings) {
        expect(run({ kind: 'preview', setId: switchSet, candidateId: row.id, shotId: shot.id })).toMatchObject({ ok: true });
        switchTimes.push(preview!.shots[0]!.audioClips.find(clip => clip.id === sfxId)!.startMs);
        expect(run({ kind: 'intent-note', setId: switchSet, candidateId: row.id, expectedRevision: switchStart.expectedRevision, saw: '反应声音不同', unclear: '节拍' })).toMatchObject({ ok: true });
      }
      expect(switchTimes.sort((a,b) => a-b)).toEqual([950, 1200, 1250]);
      const shown = run({ kind: 'intent-reveal', setId: switchSet, expectedRevision: switchStart.expectedRevision });
      if (!shown.ok) throw Error(shown.message);
      const free = (shown.data.candidates as typeof candidates).find(row => row.label.startsWith('自由'))!;
      const changed = run({ ...scoped, setId: switchSet, candidateId: free.id, expectedRevision: switchStart.expectedRevision });
      expect(changed).toMatchObject({ ok: true, data: { changed: true, directorReceipt: { styleChoice: {
        soundSwitch: { previousReviewId: review.id, freeStartMs: 1200 },
        soundLocation: { startMs: 1200, endMs: 1300 },
      } } } });
      const normalized = editor.getSnapshot()!.project;
      expect({ ...normalized, updatedAt: original.project.updatedAt }).toEqual(original.project);
      expect(editor.undo()).toBe(true);
      expect(editor.getSnapshot()!.project).toEqual(adopted);
      editor.editProject(value => ProjectSchema.parse({ ...value, shots: value.shots.map(row => row.id !== shot.id ? row : {
        ...row, audioClips: row.audioClips.map(item => item.id !== sfxId ? item : { ...item, startMs: 960, endMs: 1060 }),
      }) }), '后手修反应声');
      const edited = editor.getSnapshot();
      expect(run({ ...switchStart, expectedRevision: edited!.revision }, { directorReceipt: review })).toMatchObject({ ok: false });
      expect(editor.getSnapshot()).toBe(edited);
      expect(editor.undo()).toBe(true);
      expect(editor.getSnapshot()!.project).toEqual(adopted);
    }
    const later = ProjectSchema.parse({ ...adopted, shots: adopted.shots.map(item =>
      item.id === shot.id ? { ...item, name: '后来保留的手修名称' } : item) });
    const reversed = reverseDirectorReview(later, review);
    expect(reversed.conflicts).toEqual([]);
    expect(reversed.project.shots[0]!.name).toBe('后来保留的手修名称');
    expect(reversed.project.shots[0]!.audioClips.find(clip => clip.id === sfxId)).toEqual(sound);
    expect(reversed.project.shots[0]!.audioClips.filter(clip => clip.role === 'dialogue')).toEqual(originalVoiceParts);
    const saved = await projects.save(root, adopted);
    expect((await projects.openReadOnly(root)).project).toEqual(saved.project);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(original.project);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});

it('blind compares native local gaze timing, preserves exact original and supports one undo', async () => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const { evaluateShotAtTime } = await import('../../src/domain/evaluate-shot-at-time');
  const { frameTimeMs } = await import('../../src/domain/timeline/frame-grid');
  const f = buildBoneFixture();
  const [eye, head] = f.partIds;
  if (!eye || !head) throw Error('fixture parts missing');
  const savedRule = { id: 'look-restraint', name: '克制目光', pace: 1, spacing: 1, cameraZoom: 1, reactionMs: 150,
    intensity: 0.6, tailMs: 200, composition: 'wide' };
  const project = ProjectSchema.parse({ ...f.project, directorStyles: [savedRule], shots: f.project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] },
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
  })) });
  editor.open('local-gaze.pandastage', project);
  try {
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId() };
    const original = editor.getSnapshot()!;
    let preview: Project | undefined;
    const run = (action: object, context: Record<string, unknown> = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      ...context, appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), value => { preview = value; return true; });
    const start = { kind: 'style-gaze-start', expectedRevision: original.revision, shotId: f.shotId, layerId: f.layerId,
      targetLayerId: IDS.layerAsset, originPartId: head, headPartIds: [head], eyePartIds: [eye],
      cueFrame: 3, segment: { startMs: 0, endMs: frameTimeMs(28) }, holdFrames: 5, headTravel: 5, eyeTravel: 10,
      inheritedStyleId: savedRule.id, inheritedReactionMs: 150, exceptionDelayMs: 500 };
    expect(run({ ...start, inheritedReactionMs: 151 })).toMatchObject({ ok: false });
    expect(run({ ...start, segment: { startMs: 0, endMs: frameTimeMs(8) } })).toMatchObject({ ok: false });
    const begun = run(start);
    if (!begun.ok) throw Error(begun.message);
    const { setId } = begun.data;
    const candidates = begun.data.candidates as { id: string; label: string }[];
    expect(candidates.map(row => row.label)).toEqual(['盲看 1', '盲看 2', '盲看 3']);
    const x = (p: Project, frame: number) => evaluateShotAtTime(p.shots[0]!, frameTimeMs(frame), p).layers
      .find(row => row.id === f.layerId)?.animationValues?.find(v => v.target.kind === 'character-part' && v.target.partId === head && v.property === 'transform.offsetX')?.value ?? 0;
    const readings: [boolean, boolean][] = [];
    for (const { id } of candidates) {
      expect(run({ kind: 'preview', setId, candidateId: id, shotId: f.shotId })).toMatchObject({ ok: true, data: { silent: false } });
      const watched = preview!;
      const baseline = original.project.shots[0]!, actual = watched.shots[0]!;
      expect({ ...actual, layers: baseline.layers }).toEqual(baseline);
      expect(actual.layers.filter(row => row.id !== f.layerId)).toEqual(baseline.layers.filter(row => row.id !== f.layerId));
      expect(watched.characters).toEqual(original.project.characters);
      expect(x(watched, 3)).toBe(0);
      expect(x(watched, 24)).toBe(0);
      readings.push([x(watched, 7) > 0, x(watched, 15) > 0]);
      expect(run({ kind: 'intent-note', setId, candidateId: id, expectedRevision: original.revision, saw: '看道具', unclear: '意图待导演判断' })).toMatchObject({ ok: true });
    }
    expect(readings).toEqual(expect.arrayContaining([[false, false], [true, false], [false, true]]));
    expect(editor.getSnapshot()).toBe(original);
    const reveal = run({ kind: 'intent-reveal', setId, expectedRevision: original.revision });
    if (!reveal.ok) throw Error(reveal.message);
    const choice = (reveal.data.candidates as typeof candidates).find(row => row.label.startsWith('继承'))!;
    const confirm = { kind: 'confirm', setId, candidateId: choice.id, expectedRevision: original.revision, directorNote: '不突然特写，只借目光反应节拍' };
    const prepared = run(confirm, { prepareRehearsalConfirmation: true });
    expect(prepared).toMatchObject({ ok: true, data: { retainedDraft: { repairReadOnly: true, styleGaze: { shotId: f.shotId, layerId: f.layerId, inheritedStyleId: savedRule.id } } } });
    expect(run(confirm)).toMatchObject({ ok: true, data: { changed: true } });
    const adopted = editor.getSnapshot()!.project;
    expect(x(adopted, 7)).toBeGreaterThan(0);
    expect(x(ProjectSchema.parse(JSON.parse(JSON.stringify(adopted))), 7)).toBeGreaterThan(0);
    expect(adopted.directorStyles).toEqual(original.project.directorStyles);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(original.project);
  } finally { editor.clear(); }
});

it('requires explicit shot camera for style gaze when legacy static and automatic framing differ', async () => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const { DialogueService } = await import('../../src/domain');
  const { frameTimeMs } = await import('../../src/domain/timeline/frame-grid');
  const { planGazeFollow } = await import('../../src/domain/services/GazeFollowService');
  const f = buildBoneFixture(), [eye, head] = f.partIds;
  if (!eye || !head) throw Error('fixture parts missing');
  const legacy = ProjectSchema.parse({ ...f.project, directorStyles: [{ id: 'look', name: '目光', pace: 1, spacing: 1, cameraZoom: 1, reactionMs: 150,
    intensity: 0.6, tailMs: 200, composition: 'wide' }], shots: f.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === f.layerId ? { ...layer, x: 200 } : layer.id === IDS.layerAsset ?
      { ...layer, x: 1800, scaleX: 0.1, scaleY: 0.1, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
  })) });
  const talking = new DialogueService().createManyTimed(legacy, { shotId: f.shotId, lines: [{ characterId: f.characterId, speakerLayerId: f.layerId,
    text: '说话人', startMs: frameTimeMs(8), endMs: 1000 }] }).project;
  const geometry = { layerId: f.layerId, targetLayerId: IDS.layerAsset, originPartId: head, eyePartIds: [eye], headPartIds: [head],
    headStartFrame: 6, endFrame: 14, leadFrames: 2, eyeTravel: 10, headTravel: 5, unavailable: 'hold' as const };
  expect(planGazeFollow(talking, f.shotId, { ...geometry, cameraMode: 'static' }).unavailableFrames).toEqual([]);
  expect(planGazeFollow(talking, f.shotId, { ...geometry, cameraMode: 'speaker-focus' }).unavailableFrames).toContain(12);
  editor.open('legacy-gaze.pandastage', talking);
  try {
    const session = { sessionId: randomUUID(), projectId: talking.id, instanceId: editor.getProjectInstanceId() };
    const before = editor.getSnapshot()!;
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), () => true);
    const start = { kind: 'style-gaze-start', expectedRevision: before.revision, shotId: f.shotId, layerId: f.layerId,
      targetLayerId: IDS.layerAsset, originPartId: head, headPartIds: [head], eyePartIds: [eye], cueFrame: 2,
      segment: { startMs: 0, endMs: frameTimeMs(30) }, holdFrames: 8, headTravel: 5, eyeTravel: 10,
      inheritedStyleId: 'look', inheritedReactionMs: 150, exceptionDelayMs: 500 };
    expect(run(start)).toMatchObject({ ok: false, message: expect.stringContaining('明确保存机位模式') });
    expect(editor.getSnapshot()).toBe(before);
    editor.editProject(project => ({ ...project, shots: project.shots.map(shot => ({ ...shot, camera: { mode: 'speaker-focus', keys: [] } })) }), '明确自动机位');
    const focus = editor.getSnapshot()!;
    expect(run({ ...start, expectedRevision: focus.revision })).toMatchObject({ ok: false, message: expect.stringContaining('不可定位') });
    expect(editor.getSnapshot()).toBe(focus);
    editor.editProject(project => ({ ...project, shots: project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] } })) }), '明确全景');
    const wide = editor.getSnapshot()!;
    expect(run({ ...start, expectedRevision: wide.revision })).toMatchObject({ ok: true, data: { blind: true } });
    expect(editor.getSnapshot()).toBe(wide);
  } finally { editor.clear(); }
});
