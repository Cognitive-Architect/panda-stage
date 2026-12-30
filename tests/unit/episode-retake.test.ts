import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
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
