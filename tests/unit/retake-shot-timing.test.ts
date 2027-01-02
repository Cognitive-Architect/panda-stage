import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => store.clear());

function scene(firstMs = 600, secondMs = 1400, withCuts = false) {
  const audio = [1000, firstMs, secondMs].map((durationMs, i) => ({
    id: randomUUID(), kind: 'audio', name: '录音' + i, mimeType: 'audio/wav', durationMs,
    relativePath: 'assets/' + i + '.wav', sha256: String(i).repeat(64),
  }));
  const base = buildProject();
  const project = new DialogueService().createManyTimedWithAudio(ProjectSchema.parse({
    ...base, assets: [...base.assets, ...audio], shots: [{ ...base.shots[0], durationMs: 3600 }],
  }), { shotId: IDS.shot, lines: [500, 1900].map(startMs => ({
    startMs, endMs: startMs + 1000, characterId: IDS.character, text: '旧句', audioAssetId: audio[0]!.id,
  })) }).project;
  const target = project.shots[0]!;
  if (withCuts) {
    target.durationMs = 3000;
    project.shots = [{ ...base.shots[0]!, id: randomUUID(), durationMs: 2000 }, target,
      { ...base.shots[0]!, id: randomUUID(), durationMs: 2000 }];
  }
  const lines = target.dialogues.map((d, i) => ({
    shotId: IDS.shot, dialogueId: d.id, expectedText: '旧句', text: '新句' + i,
    expectedAssetId: audio[0]!.id, assetId: audio[i + 1]!.id,
  }));
  store.open('C:/tmp/rehearsal.pandastage', project);
  const session = { sessionId: randomUUID(), instanceId: store.getProjectInstanceId(), projectId: project.id };
  const snapshot = () => store.getSnapshot()!;
  const play = (mode: 'plan' | 'apply', options: object[] = [], audition = false, firstOnly = false) => executeDesktopAutomation({
    ...DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId: session.sessionId,
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: {
        session, expectedRevision: snapshot().revision, name: 'episode.retake', mode,
        ...(firstOnly && { selectedDialogueIds: [lines[0]!.dialogueId] }),
        ...(audition && { auditionDialogueId: lines[1]!.dialogueId }),
        lines: lines.map((line, i) => ({ ...line, ...options[i] })).reverse(),
      } }),
    episodeAudioMs: new Map(audio.map(a => [a.id, a.durationMs])),
  }, () => true);
  return { project, play, shot: () => snapshot().project.shots[0]! };
}

it('keeps 400ms, offers extension and tightens only on request, once for the whole scene', async () => {
  const { play, shot, project } = scene();
  expect(play('plan')).toMatchObject({ ok: true, data: { status: 'conflicts', conflicts: [{ kind: 'timing-conflict' }] } });
  expect(play('plan', [{}, { allowExtend: true }])).toMatchObject({ ok: true, data: { durationDeltaMs: 400 } });
  const selected = [{}, { pausePolicy: 'tighten' }];
  expect(play('plan', selected, true)).toMatchObject({ ok: true, data: { status: 'planned',
    audition: { window: { startMs: 0, endMs: 3400 } } } });
  expect(shot()).toEqual(project.shots[0]);
  expect(play('apply', selected)).toMatchObject({ ok: true, data: { durationDeltaMs: 0 } });
  expect(shot().dialogues.map(d => [d.startMs, d.endMs])).toEqual([[500, 1100], [1500, 2900]]);
  expect(shot().audioClips.map(c => [c.startMs, c.endMs])).toEqual([[500, 1100], [1500, 2900]]);
  const adopted = store.getSnapshot()!.project;
  expect(store.undo()).toBe(true);
  expect(shot()).toEqual(project.shots[0]);
  expect(store.redo()).toBe(true);
  expect((await saveAndReopenProject(adopted)).shots).toEqual(adopted.shots);
});

it('auditions both sides of the cut and respects a beat inside the requested pause', () => {
  const { play } = scene(600, 1400, true);
  const options = [{}, { pausePolicy: 'tighten' }];
  expect(play('plan', options, true)).toMatchObject({ ok: true, data: { audition: { window: { startMs: 1500, endMs: 5500 } } } });
  store.editProject(p => ({ ...p, shots: p.shots.map(s => s.id === IDS.shot
    ? { ...s, timelineMarkers: [{ id: randomUUID(), name: '笑点', timeMs: 1700 }] } : s) }), '保留节拍');
  expect(play('plan', options)).toMatchObject({ ok: true, data: { conflicts: [{ kind: 'timing-conflict' }] } });
});

it('does not spend the same 400ms pause twice or take unapproved tail time', () => {
  const { play, shot, project } = scene(1400, 1400);
  const options = [{ pausePolicy: 'borrow' }, { pausePolicy: 'tighten' }];
  expect(play('plan', options)).toMatchObject({ ok: true, data: { status: 'conflicts', conflicts: [{ kind: 'timing-conflict' }] } });
  expect(play('apply', options).ok).toBe(false);
  expect(shot()).toEqual(project.shots[0]);
  expect(play('apply', [options[0]!, { pausePolicy: 'borrow' }]).ok).toBe(true);
  expect(shot().dialogues.map(d => [d.startMs, d.endMs])).toEqual([[500, 1900], [1900, 3300]]);
});

it('keeps the original start and the new pause, and only speeds up within the pitch-preserving cap', () => {
  const { play, shot } = scene(600, 1050);
  expect(play('apply')).toMatchObject({ ok: true, data: { durationDeltaMs: 0 } });
  expect(shot().dialogues.map(d => [d.startMs, d.endMs])).toEqual([[500, 1100], [1900, 2900]]);
  expect(shot().audioClips[1]).toMatchObject({ playbackRate: 1.05, preservePitch: true });
});

it('keeps the viable pitch fit when another line conflicts or is left unselected', () => {
  const { play, shot } = scene(1040, 1200);
  const second = shot().audioClips[1];
  expect(play('plan')).toMatchObject({ ok: true, data: { conflicts: [{ kind: 'timing-conflict' }],
    auditionableDialogueIds: [shot().dialogues[0]!.id] } });
  expect(play('apply', [], false, true).ok).toBe(true);
  expect(shot().audioClips[0]).toMatchObject({ playbackRate: 1.04, preservePitch: true });
  expect(shot().audioClips[1]).toEqual(second);
});

it('honours clip-level speed opt-out and the actual voice start of a neighbour with independent subtitles', () => {
  const { play } = scene(1040, 1000);
  store.editProject(p => ({ ...p, shots: p.shots.map(s => ({ ...s, audioClips: s.audioClips.map((c, i) => i
    ? { ...c, startMs: 1500, endMs: 2500 } : { ...c, autoSpeedupDisabled: true }) })) }), '独立录音');
  expect(play('plan', [{ pausePolicy: 'borrow' }])).toMatchObject({ ok: true, data: {
    conflicts: [{ kind: 'timing-conflict' }] } });
});

it('collects independent subtitle and punchline conflicts without altering the shot', () => {
  const { play, shot } = scene(1040, 1040);
  store.editProject(p => ({ ...p, shots: p.shots.map(s => ({ ...s, dialogues: s.dialogues.map((d, i) =>
    i ? { ...d, isPunchline: true } : { ...d, subtitleWindow: { startMs: 500, endMs: 1350 } }) })) }), '节拍');
  const before = shot();
  expect(play('plan')).toMatchObject({ ok: true, data: { conflicts: [
    { kind: 'timing-conflict' }, { kind: 'subtitle-collision' },
  ] } });
  expect(shot()).toEqual(before);
});
