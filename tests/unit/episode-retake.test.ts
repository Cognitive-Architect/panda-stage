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
