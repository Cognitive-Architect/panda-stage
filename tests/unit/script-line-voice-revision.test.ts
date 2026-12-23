import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance, applyMouthPoseDraft, setManualMouthPose } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { planScriptLineVoiceRevision } from '../../src/domain/scene/scriptLineVoiceRevision';
import { buildProject, IDS } from './domain/testProject';

const oldId = '10000000-0000-4000-8000-000000001001', shortId = '10000000-0000-4000-8000-000000001002', longId = '10000000-0000-4000-8000-000000001003';
const rest = '20000000-0000-4000-8000-000000001001', open = '20000000-0000-4000-8000-000000001002';
function fixture() {
  const base = buildProject();
  base.characters[0]!.mouthPoseSet = { driveMode: 'mouth-poses', restPoseId: rest,
    poses: [{ id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: open, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } }],
    analyzerMapping: { rest, closed: rest, open, round: open, wide: open } };
  base.assets.push(...[{ id: oldId, name: '原音', durationMs: 500 }, { id: shortId, name: '短录音', durationMs: 250 },
    { id: longId, name: '长录音', durationMs: 1900 }].map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'a'.repeat(64) })));
  const script = '镜头：开场\n背景：背景\n出场：熊猫\n时长：4s\n对白：\n熊猫：测试。\n熊猫：下一句。';
  const sourceProject = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] }, script, { bindSpeakerInstances: true })));
  const shot = sourceProject.shots[0]!, line = shot.dialogues[0]!, next = shot.dialogues[1]!;
  const service = new DialogueService();
  let project = service.setTiming(sourceProject, { shotId: shot.id, dialogueId: line.id, startMs: 0, endMs: 1000 });
  project = service.setTiming(project, { shotId: shot.id, dialogueId: next.id, startMs: 1300, endMs: 2000 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: line.id, assetId: oldId, sourceStartMs: 0, sourceEndMs: 500 });
  const manualId = crypto.randomUUID();
  project = setManualMouthPose(project, shot.id, line.speakerLayerId!, manualId, { dialogueId: line.id, poseId: open, startMs: 300, endMs: 750 });
  project = applyMouthPoseDraft(project, { shotId: shot.id, dialogueId: line.id, layerId: line.speakerLayerId!, startMs: 0, endMs: 500 },
    [{ category: 'open', startMs: 0, endMs: 500 }], () => crypto.randomUUID());
  return { project, shot, line, next, manualId, input: { sourceId: project.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: line.id, text: '新句。' } };
}
it('offers fixed timing with short recording leaving silence and resized timing without touching manual mouth keys or other lines', () => {
  const f = fixture();
  const plan = planScriptLineVoiceRevision(f.project, { ...f.input, assetId: shortId });
  const fixed = plan.choices.find(row => row.mode === 'keep')!, resized = plan.choices.find(row => row.mode === 'adjust')!;
  expect(fixed).toMatchObject({ blockers: [], dialogueTiming: { startMs: 0, endMs: 1000 }, recordingTiming: { startMs: 0, endMs: 250 }, remainingSilenceMs: 750 });
  expect(resized).toMatchObject({ blockers: [], dialogueTiming: { startMs: 0, endMs: 250 }, recordingTiming: { startMs: 0, endMs: 250 } });
  for (const choice of [fixed, resized]) {
    const before = f.project.shots[0]!, after = choice.project!.shots[0]!;
    expect(after.dialogues[0]).toMatchObject({ id: f.line.id, text: '新句。' });
    expect(after.dialogues[1]).toEqual(before.dialogues[1]);
    expect(after.audioClips[0]).toMatchObject({ assetId: shortId, startMs: 0, endMs: 250 });
    expect(after.timelineEvents.find(row => row.id === f.manualId)).toMatchObject({ startMs: 300, endMs: 750, origin: 'manual', poseId: open });
    expect(after.timelineEvents.some(row => row.type === 'mouth-pose' && row.origin === 'generated')).toBe(false);
    expect(choice.project!.assets).toEqual(f.project.assets);
    expect(choice.project!.genesisScriptSources).toEqual(f.project.genesisScriptSources);
  }
});
it('identifies the exact next dialogue and refuses both unapproved collision and silent truncation', () => {
  const f = fixture();
  const plan = planScriptLineVoiceRevision(f.project, { ...f.input, assetId: longId });
  expect(plan.choices[0]!.blockers).toContain('新录音超出保留时段，不会自动截断。');
  expect(plan.choices[1]!.conflicts).toMatchObject([{ dialogueId: f.next.id, text: '下一句。', startMs: 1300, endMs: 2000 }]);
  expect(plan.choices.every(row => row.project === null)).toBe(true);
});

it('keeps a thought-only line out of new automatic mouth analysis while preserving hand-edited performance', () => {
  const f = fixture();
  const thought = new DialogueService().update(f.project, { shotId: f.shot.id, dialogueId: f.line.id, autoSpeechDisabled: true });
  const plan = planScriptLineVoiceRevision(thought, { ...f.input, assetId: shortId });
  expect(plan.mouth).toBe('none');
  expect(plan.choices[0]!.project!.shots[0]!.dialogues[0]!.autoSpeechDisabled).toBe(true);
  expect(plan.choices[0]!.project!.shots[0]!.timelineEvents.some(row => row.type === 'mouth-pose' && row.origin === 'generated')).toBe(false);
  expect(plan.choices[0]!.project!.shots[0]!.timelineEvents.find(row => row.id === f.manualId)).toEqual(thought.shots[0]!.timelineEvents.find(row => row.id === f.manualId));
});
