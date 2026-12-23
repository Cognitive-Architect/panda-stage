import { describe, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { applyScriptLineRevision, listScriptLineRevisionTargets, planScriptLineRevision } from '../../src/domain/scene/scriptLineRevision';
import { buildProject, IDS } from './domain/testProject';

function seed() {
  const script = Array.from({ length: 24 }, (_, i) => `镜头：第${i + 1}镜\n背景：背景\n出场：熊猫\n时长：5s\n对白：\n熊猫：同文。\n熊猫：下一句。${i < 12 ? '\n熊猫：最后一句。' : ''}${i === 1 ? '\n表演：\n4｜淡出｜偏移=+200ms｜时长=400ms' : ''}`).join('\n---\n');
  const plan = planScriptPerformance({ ...buildProject(), shots: [] }, script, { bindSpeakerInstances: true });
  if (!plan.candidateProject || plan.hasIssues) throw new Error('Fixture script failed: ' + JSON.stringify(plan.performances));
  const project = ProjectSchema.parse(captureGenesisScriptSource(plan));
  const source = project.genesisScriptSources![0]!;
  const shotId = source.shots[1]!.shotId;
  const dialogueId = source.shots[1]!.dialogues[0]!.dialogueId;
  return { project, source, shotId, dialogueId };
}

describe('single script sentence revision', () => {
  it('asks for an exact dialogue even for identical original text and preserves the current recording, anchors, other 59 lines, and source', () => {
    const { project, source, shotId, dialogueId } = seed();
    const service = new DialogueService();
    const recordingId = crypto.randomUUID();
    let edited = ProjectSchema.parse({ ...project, assets: [...project.assets, { id: recordingId, kind: 'audio', name: '原录音', relativePath: 'voice.wav', mimeType: 'audio/wav', durationMs: 1000 }] });
    edited = service.bindAudio(edited, { shotId, dialogueId, assetId: recordingId, sourceStartMs: 0, sourceEndMs: 300 });
    edited = service.update(edited, { shotId, dialogueId, text: '手工写过。' });
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(edited)));
    const targets = listScriptLineRevisionTargets(saved, source.id);
    expect(targets).toHaveLength(60);
    expect(targets.filter(x => x.originalText === '同文。')).toHaveLength(24);
    const plan = planScriptLineRevision(saved, { sourceId: source.id, shotId, dialogueId, text: '新稿。' });
    const shot = saved.shots.find(x => x.id === shotId)!;
    const selected = shot.dialogues.find(x => x.id === dialogueId)!;
    expect(plan.impact).toMatchObject({ shotId, dialogueId, originalText: '同文。', currentText: '手工写过。', nextText: '新稿。', timing: { startMs: selected.startMs, endMs: selected.endMs }, recording: [{ assetId: recordingId, name: '原录音' }], speakerName: '熊猫', manualTextChanged: true });
    expect(plan.impact.relatedEvents.length).toBeGreaterThan(0);
    expect(saved.shots.find(x => x.id === shotId)!.dialogues.find(x => x.id === dialogueId)!.text).toBe('手工写过。');
    const next = ProjectSchema.parse(applyScriptLineRevision(saved, plan));
    expect(next.genesisScriptSources).toEqual(saved.genesisScriptSources);
    expect(next.shots).toEqual(saved.shots.map(row => row.id === shotId ? { ...row, dialogues: row.dialogues.map(line => line.id === dialogueId ? { ...line, text: '新稿。' } : line) } : row));
    expect(() => applyScriptLineRevision(edited, plan)).toThrow(/重新预览/);
  });

  it('lists independent manual mouth spans and effective persistent cues on the chosen speaker only', () => {
    const { project, source, shotId } = seed();
    const dialogueId = source.shots[1]!.dialogues[1]!.dialogueId;
    const shot = project.shots.find(row => row.id === shotId)!;
    const line = shot.dialogues.find(row => row.id === dialogueId)!;
    const layerId = line.speakerLayerId!;
    const open = crypto.randomUUID(), rest = crypto.randomUUID();
    const priorId = crypto.randomUUID(), duringId = crypto.randomUUID(), outsideId = crypto.randomUUID(), olderId = crypto.randomUUID();
    const independentId = crypto.randomUUID(), outsidePoseId = crypto.randomUUID();
    const current = ProjectSchema.parse({ ...project, characters: project.characters.map(role => ({ ...role,
      mouthOpenAssetId: IDS.assetChar2, mouthPoseSet: { driveMode: 'mouth-poses', restPoseId: rest,
        poses: [{ id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
          { id: open, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } }],
        analyzerMapping: { rest, closed: rest, open, round: open, wide: open } } })),
      shots: project.shots.map(row => row.id === shotId ? { ...row, timelineEvents: [...row.timelineEvents,
        { id: olderId, type: 'mouth-cue', layerId, state: 'rest', startMs: 0, endMs: 0 },
        { id: priorId, type: 'mouth-cue', layerId, state: 'open', startMs: line.startMs - 100, endMs: line.startMs - 100 },
        { id: duringId, type: 'mouth-cue', layerId, state: 'rest', startMs: line.startMs + 100, endMs: line.startMs + 100 },
        { id: outsideId, type: 'mouth-cue', layerId, state: 'open', startMs: line.endMs + 100, endMs: line.endMs + 100 },
        { id: independentId, type: 'mouth-pose', layerId, poseId: open, origin: 'manual', startMs: line.startMs - 20, endMs: line.startMs + 50 },
        { id: outsidePoseId, type: 'mouth-pose', layerId, poseId: rest, origin: 'manual', startMs: line.endMs + 20, endMs: line.endMs + 50 },
      ] } : row),
    });
    const req = { sourceId: source.id, shotId, dialogueId, text: '改第二句。' };
    const plan = planScriptLineRevision(current, req);
    expect(plan.impact.mouth.manual).toEqual([]);
    expect(plan.impact.mouth.independentManual).toEqual([{ id: independentId, startMs: line.startMs - 20, endMs: line.startMs + 50 }]);
    expect(plan.impact.mouth.independentCues).toEqual([
      { id: priorId, state: 'open', authoredAtMs: line.startMs - 100, startMs: line.startMs, endMs: line.startMs + 100 },
      { id: duringId, state: 'rest', authoredAtMs: line.startMs + 100, startMs: line.startMs + 100, endMs: line.endMs },
    ]);
    const thought = new DialogueService().update(current, { shotId, dialogueId, autoSpeechDisabled: true });
    const thoughtPlan = planScriptLineRevision(thought, req);
    expect(thoughtPlan.impact.mouth.mode).toBe('none');
    expect(thoughtPlan.impact.mouth.independentManual).toHaveLength(1);
    expect(applyScriptLineRevision(thought, thoughtPlan).shots.find(row => row.id === shotId)!.timelineEvents)
      .toEqual(thought.shots.find(row => row.id === shotId)!.timelineEvents);
  });

  it('does not ever require mouth changes for thought-only and narrator lines, or match a lost line by text', () => {
    const { project, source, shotId, dialogueId } = seed();
    const service = new DialogueService();
    const thought = service.update(project, { shotId, dialogueId, autoSpeechDisabled: true });
    const req = { sourceId: source.id, shotId, dialogueId, text: '改稿。' };
    expect(planScriptLineRevision(thought, req).impact.mouth.mode).toBe('none');
    const narrator = service.update(project, { shotId, dialogueId, speakerType: 'narrator' });
    expect(planScriptLineRevision(narrator, req).impact.mouth.mode).toBe('none');
    expect(() => planScriptLineRevision(project, { ...req, shotId: source.shots[2]!.shotId })).toThrow(/对应/);
  });
});
