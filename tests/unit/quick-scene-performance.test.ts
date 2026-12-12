import { expect, it } from 'vitest';
import { planScriptPerformance, ProjectSchema } from '../../src/domain';
import { buildProject } from './domain/testProject';

it('creates genuine pending dialogue and independent events, without estimating a silent duration', () => {
  const project = buildProject();
  const script = '镜头：第一次排练\n出场：熊猫\n时长：3000ms\n对白：\n熊猫：你来了。\n表演：\n1｜抖动\n镜头时间=500ms｜淡入｜目标=角色1｜时长=400ms\n镜头时间=1000ms｜运镜｜推近｜时长=500ms';
  const plan = planScriptPerformance(project, script, { overrides: { pendingUnvoiced: true }, bindSpeakerInstances: true });
  const output = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.candidateProject)));
  const scene = output.shots.at(-1)!;
  expect(scene.dialogues).toEqual([expect.objectContaining({
    id: plan.dialogues[0]?.dialogueId, text: '你来了。', startMs: 0, endMs: 0, speakerLayerId: scene.layers[0]?.id,
  })]);
  expect(scene.audioClips).toHaveLength(0);
  expect(scene.timelineEvents[0]).toMatchObject({ layerId: scene.layers[0]?.id, startMs: 500, endMs: 900 });
  expect(scene.camera?.keys.some(key => key.timeMs === 1500)).toBe(true);
  expect(plan.performances.map(row => row.status)).toEqual(['issue', 'ready', 'ready']);
  expect(plan.performances[0]?.issueCode).toBe('DIALOGUE_UNRESOLVED');
  expect(scene.dialogueAnchors ?? []).toHaveLength(0);

  const timed = planScriptPerformance(project, script, {
    previousDialogueRows: plan.dialogueDraftRows,
    overrides: { pendingUnvoiced: true, dialogueDurationByDraftRowId: { [plan.dialogues[0]!.draftRowId]: 700 } },
  });
  expect(timed.dialogues[0]).toMatchObject({ startMs: 0, endMs: 700, status: 'scheduled' });
  expect(timed.performances[0]).toMatchObject({ startMs: 0, status: 'ready' });
});
