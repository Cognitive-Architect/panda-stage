import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, evaluateShotAtTime, projectShotDialogueVisual } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => store.clear());

it('previews three retakes and replays them as one undo, retaining the thought and tail beat', () => {
  const audio = [1000, 1000, 1000, 3200].map((durationMs, i) => ({
    id: randomUUID(), kind: 'audio', name: '录音' + i, mimeType: 'audio/wav', durationMs,
    relativePath: 'assets/' + i + '.wav', sha256: String(i).repeat(64),
  }));
  const base = buildProject();
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets, ...audio] });
  for (let i = 0; i < 3; i++) project = new ShotService().duplicate(project, IDS.shot);
  const service = new DialogueService();
  for (const [i, shot] of project.shots.slice(0, 3).entries()) {
    project = service.createManyTimedWithAudio(project, { shotId: shot.id, lines: [{
      characterId: IDS.character, text: '原词', audioAssetId: audio[0]!.id, startMs: 200, endMs: 1200,
    }] }).project;
    if (i === 0) project = service.update(project, { shotId: shot.id, autoSpeechDisabled: true,
      dialogueId: project.shots[0]!.dialogues[0]!.id });
  }
  const lines = project.shots.slice(0, 3).map((shot, i) => ({
    shotId: shot.id, dialogueId: shot.dialogues[0]!.id, expectedText: '原词',
    text: '新词' + i, expectedAssetId: audio[0]!.id, assetId: audio[i + 1]!.id, allowExtend: true,
  }));
  store.open('C:/tmp/retake.pandastage', project);
  const session = { sessionId: randomUUID(), instanceId: store.getProjectInstanceId(), projectId: project.id };
  const snapshot = () => store.getSnapshot()!;
  const run = (command: object) => executeDesktopAutomation({
    ...DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId: session.sessionId,
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: { session, expectedRevision: snapshot().revision, ...command } }),
    episodeAudioMs: new Map(audio.map(a => [a.id, a.durationMs])),
  }, () => false);
  const request = { name: 'episode.retake', mode: 'apply', lines };
  const before = snapshot();
  expect(run({ ...request, mode: 'plan' })).toMatchObject({ ok: true, data: { status: 'planned', durationDeltaMs: 2200 } });
  expect(run({ ...request, lines: lines.map((l, i) => i === 2 ? { ...l, allowExtend: false } : l) })).toMatchObject({ ok: false });
  expect(snapshot().revision).toBe(before.revision);
  expect(run(request)).toMatchObject({ ok: true, data: { status: 'applied', shifted: [{ offsetMs: 2200 }] } });
  const changed = snapshot().project;
  expect(changed.shots[0]!.dialogues[0]!.autoSpeechDisabled).toBe(true);
  expect(changed.shots[2]!.durationMs).toBe(5200);
  expect(changed.shots[3]).toEqual(project.shots[3]);
  expect(run(request)).toMatchObject({ ok: true, data: { status: 'reused' } });
  expect(snapshot().revision).toBe(before.revision + 1);
  expect(run({ name: 'undo' }).ok).toBe(true);
  expect(snapshot().project.shots).toEqual(before.project.shots);
  expect(run({ name: 'redo' }).ok).toBe(true);
  expect(snapshot().project.shots).toEqual(changed.shots);
});

it('plans and adopts one repeated appearance without changing its sibling or source; saves and reopens the native take', async () => {
  const { editorialClock } = await import('../../src/domain/selectors/editorialClock');
  const { saveAndReopenProject } = await import('../helpers/saveAndReopenProject');
  const audio = [1000, 1000].map((durationMs, i) => ({
    id: randomUUID(), kind: 'audio', name: '台词' + i, mimeType: 'audio/wav', durationMs,
    relativePath: 'assets/' + i + '.wav', sha256: String(i).repeat(64),
  }));
  const base = buildProject(), sequenceId = randomUUID(), first = randomUUID(), second = randomUUID();
  let project = new DialogueService().createManyTimedWithAudio(ProjectSchema.parse({ ...base, assets: [...base.assets, ...audio] }), {
    shotId: IDS.shot, lines: [{ characterId: IDS.character, text: '原词', audioAssetId: audio[0]!.id, startMs: 200, endMs: 1200 }],
  }).project;
  project = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '同镜两次', occurrences: [first, second].map(id => ({
      id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: project.shots[0]!.durationMs,
    })),
  }] });
  const line = { shotId: IDS.shot, dialogueId: project.shots[0]!.dialogues[0]!.id, expectedText: '原词',
    expectedAssetId: audio[0]!.id, text: '新词', assetId: audio[1]!.id };
  store.open('C:/tmp/retake-repeat.pandastage', project);
  const session = { sessionId: randomUUID(), instanceId: store.getProjectInstanceId(), projectId: project.id };
  const snapshot = () => store.getSnapshot()!;
  const run = (command: object) => executeDesktopAutomation({
    ...DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId: session.sessionId,
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: { session, expectedRevision: snapshot().revision, ...command } }),
    episodeAudioMs: new Map(audio.map(a => [a.id, a.durationMs])),
  }, () => false);
  const request = { name: 'episode.retake', mode: 'apply', lines: [line] };
  const before = snapshot();
  expect(run({ ...request, mode: 'plan' })).toMatchObject({ ok: false });
  const target = { kind: 'occurrence', sequenceId, occurrenceId: second, takeId: null };
  const selected = { ...request, lines: [{ ...line, target }] };
  expect(run({ ...selected, mode: 'plan' })).toMatchObject({ ok: true, data: { status: 'planned', lines: [{
    target, editorialPositionMs: { startMs: before.project.shots[0]!.durationMs + 200, endMs: before.project.shots[0]!.durationMs + 1200 },
    changes: expect.arrayContaining([{ kind: 'subtitle', id: line.dialogueId, label: '原词', disposition: 'changed',
      before: { startMs: 200, endMs: 1200 }, after: { startMs: 200, endMs: 1200 } }]),
  }] } });
  expect(run({ ...selected, lines: [{ ...line, target, expectedText: '错误旧词' }] })).toMatchObject({ ok: false });
  expect(snapshot()).toBe(before);
  expect(run(selected)).toMatchObject({ ok: true, data: { status: 'applied', durationDeltaMs: 0 } });
  const changed = snapshot().project, clock = editorialClock(changed);
  const takeId = clock.spans[1]!.occurrence!.takeId!;
  expect(takeId).toBeTruthy();
  expect(changed.shots).toEqual(before.project.shots);
  expect(clock.spans[0]!.shot).toEqual(before.project.shots[0]);
  expect(clock.spans[1]!.shot.dialogues[0]).toMatchObject({ text: '新词', startMs: 200, endMs: 1200 });
  expect(clock.spans[1]!.shot.audioClips[0]).toMatchObject({ assetId: audio[1]!.id, startMs: 200, endMs: 1200 });
  expect(run(selected)).toMatchObject({ ok: false });
  expect(run({ ...request, lines: [{ ...line, target: { ...target, takeId } }] })).toMatchObject({ ok: true, data: { status: 'reused' } });
  expect(snapshot().revision).toBe(before.revision + 1);
  expect(run({ name: 'undo' }).ok).toBe(true);
  expect(snapshot().project.editorialSequences).toEqual(before.project.editorialSequences);
  expect(run({ name: 'redo' }).ok).toBe(true);
  expect(snapshot().project.shotTakes).toEqual(changed.shotTakes);
  const reopened = await saveAndReopenProject(changed);
  expect(editorialClock(reopened).spans.map(span => span.shot.dialogues[0]!.text)).toEqual(['原词', '新词']);
  expect(run({ ...request, lines: [{ ...line, target: { kind: 'shared' } }] })).toMatchObject({ ok: false });
  expect(run({ name: 'undo' }).ok).toBe(true);
  expect(run({ ...request, lines: [{ ...line, target: { kind: 'shared' } }] })).toMatchObject({ ok: true });
  expect(editorialClock(snapshot().project).spans.map(span => span.shot.dialogues[0]!.text)).toEqual(['新词', '新词']);
});

it('plans and applies two equal-length recordings to one repeated appearance against its original Take', async () => {
  const { editorialClock } = await import('../../src/domain/selectors/editorialClock');
  const { saveAndReopenProject } = await import('../helpers/saveAndReopenProject');
  const audio = Array.from({ length: 4 }, (_, i) => ({
    id: randomUUID(), kind: 'audio', name: '录音' + i, mimeType: 'audio/wav', durationMs: 1000,
    relativePath: 'assets/' + i + '.wav', sha256: String(i).repeat(64),
  }));
  const base = buildProject(), sequenceId = randomUUID(), first = randomUUID(), second = randomUUID();
  const times = [200, 1400];
  let project = new DialogueService().createManyTimedWithAudio(ProjectSchema.parse({ ...base, assets: [...base.assets, ...audio] }), {
    shotId: IDS.shot, lines: times.map((startMs, i) => ({ characterId: IDS.character, text: '原词' + i,
      audioAssetId: audio[i]!.id, startMs, endMs: startMs + 1000 })),
  }).project;
  const durationMs = project.shots[0]!.durationMs;
  project = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '同镜两次', occurrences: [first, second].map(id => ({
      id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: durationMs,
    })),
  }] });
  const target = { kind: 'occurrence', sequenceId, occurrenceId: second, takeId: null };
  const lines = project.shots[0]!.dialogues.map((dialogue, i) => ({
    shotId: IDS.shot, dialogueId: dialogue.id, expectedText: '原词' + i, expectedAssetId: audio[i]!.id,
    text: '新词' + i, assetId: audio[i + 2]!.id, target,
  }));
  store.open('C:/tmp/retake-pair.pandastage', project);
  const session = { sessionId: randomUUID(), instanceId: store.getProjectInstanceId(), projectId: project.id };
  const snapshot = () => store.getSnapshot()!;
  const run = (command: object) => executeDesktopAutomation({
    ...DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId: session.sessionId,
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: { session, expectedRevision: snapshot().revision, ...command } }),
    episodeAudioMs: new Map(audio.map(a => [a.id, a.durationMs])),
  }, () => false);
  const before = snapshot();
  const request = { name: 'episode.retake', mode: 'apply', lines };
  expect(run({ ...request, mode: 'plan' })).toMatchObject({ ok: true, data: {
    status: 'planned', durationDeltaMs: 0, lines: lines.map((line, i) => ({
      dialogueId: line.dialogueId, target, editorialPositionMs: { startMs: durationMs + times[i]!, endMs: durationMs + times[i]! + 1000 },
      changes: expect.arrayContaining([{ kind: 'recording', id: line.dialogueId, label: line.expectedText, disposition: 'changed',
        before: { startMs: times[i]!, endMs: times[i]! + 1000 }, after: { startMs: times[i]!, endMs: times[i]! + 1000 } }]),
    })),
  } });
  expect(snapshot()).toBe(before);
  for (const invalid of [{ ...lines[1]!, expectedText: '过期旧词' },
    { ...lines[1]!, target: { ...target, takeId: randomUUID() } }]) {
    expect(run({ ...request, lines: [lines[0], invalid] })).toMatchObject({ ok: false });
    expect(snapshot()).toBe(before);
  }
  const applied = run(request);
  expect(applied).toMatchObject({ ok: true, data: { status: 'applied', durationDeltaMs: 0 } });
  const changed = snapshot().project, clock = editorialClock(changed);
  const takeId = clock.spans[1]!.occurrence!.takeId;
  expect(takeId).toBeTruthy();
  expect(applied).toMatchObject({ data: { lines: lines.map(line => ({ dialogueId: line.dialogueId,
    target: { ...target, takeId } })) } });
  expect(changed.shotTakes?.[0]?.takes).toHaveLength(2);
  const verify = (saved: typeof project) => {
    expect(saved.shots).toEqual(project.shots);
    const [original, revised] = editorialClock(saved).spans;
    expect(original?.shot).toEqual(project.shots[0]);
    expect(revised?.occurrence?.takeId).toBe(takeId);
    expect(revised?.shot.dialogues.map(line => [line.text, line.startMs, line.endMs])).toEqual([
      ['新词0', 200, 1200], ['新词1', 1400, 2400],
    ]);
    expect(revised?.shot.dialogues.map(line => revised.shot.audioClips.find(clip => clip.id === line.audioClipId)?.assetId))
      .toEqual([audio[2]!.id, audio[3]!.id]);
  };
  verify(changed);
  expect(snapshot().revision).toBe(before.revision + 1);
  expect(run(request)).toMatchObject({ ok: false });
  const currentLines = lines.map(line => ({ ...line, target: { ...target, takeId } }));
  expect(run({ ...request, lines: currentLines, expectedRevision: before.revision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run({ ...request, lines: currentLines })).toMatchObject({ ok: true, data: {
    status: 'reused', lines: currentLines.map(line => ({ dialogueId: line.dialogueId, target: line.target, status: 'reused' })),
  } });
  expect(snapshot().project).toBe(changed);
  expect(run({ name: 'undo' }).ok).toBe(true);
  expect(snapshot().project).toEqual(before.project);
  expect(run({ name: 'redo' }).ok).toBe(true);
  verify(snapshot().project);
  verify(await saveAndReopenProject(changed));
});

it('replaces the complete source grid at first binding and same-length retake, undo and reopen', async () => {
  const { analyzeMouthPosePcm } = await import('../../src/main/services/analyze-mouth-pose-pcm');
  const { prepareEpisodeAudio } = await import('../../src/renderer/shell/desktopAutomationEpisode');
  const { saveAndReopenProject } = await import('../helpers/saveAndReopenProject');
  const audio = [200, 400].map((onset, i) => ({
    id: randomUUID(), kind: 'audio', name: '录音' + onset, mimeType: 'audio/wav', durationMs: 1000,
    relativePath: 'assets/' + i + '.wav', sha256: String(i).repeat(64),
  }));
  const base = buildProject();
  base.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
  const project = new DialogueService().createManyTimed(ProjectSchema.parse({ ...base, assets: [...base.assets, ...audio] }),
    { shotId: IDS.shot, lines: [{ characterId: IDS.character, text: '原词', startMs: 0, endMs: 1000, durationMode: 'auto' }] }).project;
  const line = project.shots[0]!.dialogues[0]!;
  line.speechSteps = { kind: 'temporary' };
  const target = { shotId: IDS.shot, dialogueId: line.id };
  store.open('C:/tmp/stepped.pandastage', project);
  const session = { sessionId: randomUUID(), instanceId: store.getProjectInstanceId(), projectId: project.id };
  const snapshot = () => store.getSnapshot()!;
  const run = (command: object) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId: session.sessionId,
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: { session, expectedRevision: snapshot().revision, ...command } });
    if (request.command.name !== 'dialogue.edit' && request.command.name !== 'episode.retake' &&
      request.command.name !== 'dialogue.schedule.plan' && request.command.name !== 'dialogue.schedule.apply') throw Error();
    return prepareEpisodeAudio(request, request.command, () => true, (episodeAudioMs, recordingSteps) =>
      executeDesktopAutomation({ ...request, episodeAudioMs, recordingSteps }, () => false));
  };
  const analyzeMouthPoses = vi.fn(async ({ sha256 }: { sha256: string }) => {
    const pcm = Buffer.alloc(16000);
    const onset = sha256 === audio[0]!.sha256 ? 200 : 400;
    for (let i = onset * 8; i < 6400; i++) pcm.writeInt16LE(i % 2 ? 15000 : -15000, i * 2);
    return analyzeMouthPosePcm(pcm, 1000, undefined, 'energy');
  });
  vi.stubGlobal('window', { pandaStage: { assets: { analyzeMouthPoses,
    getAudioInfo: async () => ({ ok: true, byteLength: 1 }), readAudio: async () => ({ ok: true, bytes: new Uint8Array(1) }) } } });
  vi.stubGlobal('OfflineAudioContext', class { async decodeAudioData() { return { length: 48000, sampleRate: 48000 }; } });
  function openings(value: typeof project) {
    const shot = value.shots[0]!;
    return [40, 240, 440, 840].map(t => projectShotDialogueVisual(value, shot, evaluateShotAtTime(shot, t, value))
      .layers.find(l => l.id === IDS.layerChar)?.mouthOverrideAssetId);
  }
  const bind = { name: 'dialogue.edit', ...target, edit: { kind: 'voice.bind', source: { assetId: audio[0]!.id } } };
  const request = { name: 'episode.retake', mode: 'apply', lines: [{ ...target, expectedText: '原词', text: '新词',
    expectedAssetId: audio[0]!.id, assetId: audio[1]!.id }] };
  const first = [null, IDS.assetChar2, IDS.assetChar2, null], second = [null, null, IDS.assetChar2, null];
  try {
    const original = snapshot();
    expect(() => new DialogueService().bindAudio(original.project, { ...target, assetId: audio[0]!.id }))
      .toThrow(/口型/);
    analyzeMouthPoses.mockResolvedValueOnce([]);
    expect(await run(bind)).toMatchObject({ ok: false, message: expect.stringMatching(/口型/) });
    expect(snapshot()).toBe(original);
    const fit = { shotId: IDS.shot, recordingFit: 'existing-gaps', startMs: 0, rows: [{
      ordinal: 1, text: '原词', speakerName: '熊猫', speakerType: 'character', characterId: IDS.character,
      speakerLayerId: IDS.layerChar, existingDialogueId: line.id, manualAudioAssetId: audio[0]!.id,
    }] };
    analyzeMouthPoses.mockResolvedValueOnce([]);
    expect(await run({ ...fit, name: 'dialogue.schedule.plan' })).toMatchObject({
      ok: true, data: { canApply: false, rows: [{ status: 'needs-review' }] },
    });
    expect(await run({ ...fit, name: 'dialogue.schedule.plan' })).toMatchObject({ ok: true, data: { canApply: true } });
    expect(snapshot()).toBe(original);
    expect(await run({ ...fit, name: 'dialogue.schedule.apply' })).toMatchObject({ ok: true });
    expect(openings(snapshot().project)).toEqual(first);
    store.undo();
    expect(snapshot().project.shots).toEqual(project.shots);
    expect(await run(bind)).toMatchObject({ ok: true });
    expect(openings(snapshot().project)).toEqual(first);
    store.undo();
    expect(snapshot().project.shots).toEqual(project.shots);
    store.redo();
    expect(await run(request)).toMatchObject({ ok: true });
    expect(openings(snapshot().project)).toEqual(second);
    expect(snapshot().project.shots[0]!.dialogues[0]!.speechSteps).toMatchObject({ sha256: audio[1]!.sha256 });
    store.undo();
    expect(openings(snapshot().project)).toEqual(first);
    store.redo();
    expect(openings(await saveAndReopenProject(snapshot().project))).toEqual(second);
    store.editProject(value => {
      const locked = structuredClone(value);
      locked.shots[0]!.layers.find(l => l.id === IDS.layerChar)!.locked = true;
      return locked;
    }, '锁定演员');
    const locked = snapshot();
    const scheduled = await run({ name: 'dialogue.schedule.apply', shotId: IDS.shot, startMs: 0,
      rows: [{ ...fit.rows[0], manualAudioAssetId: audio[1]!.id, text: '新词', sourceStartMs: 120, sourceEndMs: 1000 }] });
    expect(scheduled).toMatchObject({ ok: false, message: expect.stringMatching(/锁定/) });
    expect(snapshot()).toBe(locked);
    for (const edit of [{ kind: 'voice.edit', startMs: 0, sourceStartMs: 120, sourceEndMs: 1000 },
      { kind: 'voice.unbind' }]) {
      expect(await run({ ...bind, edit })).toMatchObject({ ok: false, message: expect.stringMatching(/锁定/) });
      expect(snapshot()).toBe(locked);
    }
  } finally { vi.unstubAllGlobals(); }
});
