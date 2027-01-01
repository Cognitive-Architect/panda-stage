import { expect, it } from 'vitest';
import { previewSpeechConversion } from '../../src/domain/scene/episodePerformance';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { voiceProfileHash } from '../../src/domain/selectors/dialogueVoiceProfile';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { ProjectSchema, evaluateShotAtTime, projectShotDialogueVisual } from '../../src/domain';
import { planMixedEpisodeSheet } from '../../src/domain/scene/mixedEpisodeCompile';
import { evaluateManualCamera } from '../../src/domain/shot-camera';
import { EpisodeCompileMixedSheetSchema } from '../../src/shared/episode-compile-sheet';
import { buildProject, IDS } from './domain/testProject';

const audioId = 'b1000000-0000-4000-8000-000000000001';
const thoughtProfileId = 'b1000000-0000-4000-8000-000000000002';
function compile(protectProp = false, conflictingSpeech = false) {
  const base = buildProject();
  const prop = { ...base.assets.find(asset => asset.id === IDS.assetBg)!, id: crypto.randomUUID(), name: '杯子', relativePath: 'cup.png' };
  const project = ProjectSchema.parse({ ...base, shots: [],
    characters: base.characters.map(c => ({ ...c, mouthOpenAssetId: IDS.assetChar2 })),
    voiceProfiles: [...base.voiceProfiles, { ...base.voiceProfiles[0]!, id: thoughtProfileId,
      name: '心声', thoughtDefault: true, pitch: .25 }],
    assets: [...base.assets, prop, { id: audioId, kind: 'audio', name: '原声', sha256: 'b'.repeat(64),
      relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1200 }] });
  const sheet = EpisodeCompileMixedSheetSchema.parse({ version: 2, source: { key: 'stage', version: '1' },
    operation: 'create', productionMode: 'draft', authorizationRefs: [], deliveryChecks: [],
    shots: [{ camera: 'push' }, { camera: 'still' }, { mode: 'continuous', camera: 'slow-push' },
      { mode: 'thought' }, undefined].map((performance, index) => ({
      key: 'shot' + index, fidelity: 'storyboard-dialogue',
      script: '镜头：样例' + index + '\n时长：3000ms\n出场：熊猫' + (protectProp ? '\n道具：杯子' : '') + '\n对白：\n熊猫：快看。',
      scene: { cast: { 0: { characterId: IDS.character } },
        ...(protectProp && { props: { 0: { kind: 'image', assetId: prop.id } } }) },
      ...(protectProp && { requirements: [
        { key: 'locked', kind: 'lock', detail: '道具固定', required: true, edit: { layer: { prop: 0 }, locked: true } },
        { key: 'preserve', kind: 'exception', detail: '保留道具', required: true, edit: { preserveLayer: { prop: 0 } } },
      ].slice(index === 2 ? 1 : 0, index === 2 ? 2 : 1) }),
      ...(conflictingSpeech && index === 3 && { requirements: [
        { key: 'speaks', kind: 'speech', detail: '明确开口说话', required: true, edit: { line: { ordinal: 4 } } },
      ] }),
      performance,
    })) });
  const levels = Array.from({ length: 30 }, (_, i) => ({ timeMs: i * 40, level: i < 5 ? 0 : i < 12 ? .3 : 1 }));
  const plan = planMixedEpisodeSheet(project, sheet, { 1: audioId, 2: audioId, 3: audioId, 4: audioId, 5: null },
    { 1: levels, 2: levels, 3: levels, 4: levels });
  if (conflictingSpeech) {
    expect(plan.receipt).toMatchObject({ complete: false, catalogSummary: { blockedShotKeys: ['shot3'] } });
    expect(plan.receipt.shots[3]).toMatchObject({ held: true, requirements: [{ status: 'held' }] });
    expect(plan.creation!.project.shots[3]!.dialogues[0]!.voiceContext).toBeUndefined();
    expect(plan.creation!.project.shots[0]!.camera?.keys).toHaveLength(2);
    expect(JSON.stringify(plan.receipt)).toContain('整镜心声要求与明确说话要求冲突');
    return project;
  }
  expect(plan.creation, JSON.stringify(plan.receipt)).toBeDefined();
  return ProjectSchema.parse(plan.creation!.project);
}

it('creates editable held push, static, continuous, thought and temporary dialogue performances', () => {
  const project = compile();
  const [push, still, flight, thought, draft] = project.shots;
  expect(push!.camera?.keys.at(-1)?.timeMs).toBe(750);
  expect(evaluateManualCamera(push!, 750)).toEqual(evaluateManualCamera(push!, 2300));
  expect(still!.camera?.mode).toBe('static');
  expect(evaluateManualCamera(flight!, 2300).zoom).toBeGreaterThan(evaluateManualCamera(flight!, 750).zoom);
  expect(flight!.dialogues[0]?.speechSteps).toBeUndefined();
  expect(thought!.dialogues[0]).toMatchObject({ voiceContext: 'thought', voiceProfileInherits: true,
    voiceProfileId: thoughtProfileId, autoSpeechDisabled: true, voiceContextSuppressedSpeech: true,
    recordedVoiceProfileHash: voiceProfileHash(project.voiceProfiles.find(p => p.id === IDS.voiceProfile)!) });
  const { voiceProfileInherits: _inherits, ...explicit } = push!.dialogues[0]!;
  void _inherits;
  const selected = new DialogueService().applyVoiceSelection(project,
    { ...explicit, autoSpeechDisabled: true }, { voiceContext: 'thought' });
  expect(selected.voiceProfileId).toBe(IDS.voiceProfile);
  expect(selected.voiceProfileInherits).toBeUndefined();
  expect(selected.voiceContextSuppressedSpeech).toBeUndefined();
  expect(new DialogueService().applyVoiceSelection(project, selected, { voiceContext: 'speech' }).autoSpeechDisabled).toBe(true);
  expect(draft!.dialogues[0]?.speechSteps).toEqual({ kind: 'temporary' });
  function at(shot: typeof project.shots[number], offset: number) {
    const time = shot.dialogues[0]!.startMs + offset;
    return projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, time, project))
      .layers.find(layer => layer.id === shot.dialogues[0]!.speakerLayerId)!;
  }
  expect(at(push!, 40).mouthOverrideAssetId).toBeNull();
  expect(at(push!, 240).mouthOverrideAssetId).toBe(IDS.assetChar2);
  expect(at(push!, 520).mouthOverrideAssetId).toBe(IDS.assetChar2);
  expect(at(thought!, 40).mouthOverrideAssetId).toBeNull();
  expect(at(draft!, 40).mouthOverrideAssetId).toBe(IDS.assetChar2);
  expect(at(draft!, 240).mouthOverrideAssetId).toBeNull();
});

it('previews explicit ordinary shots only; keeps original editable takes after reopen and one Undo', async () => {
  const project = compile();
  delete project.genesisScriptSources;
  for (const shot of project.shots) for (const line of shot.dialogues) delete line.speechSteps;
  const [push, still, flight, thought, draft] = project.shots;
  delete draft!.dialogues[0]!.audioDurationMode;
  const store = new EditorProjectStore();
  store.open('C:/preview.pandastage', project);
  const before = store.getSnapshot()!;
  const candidate = await previewSpeechConversion(before.project, project.shots.map(s => s.id), false, async () =>
    [{ category: 'open', startMs: 0, endMs: 1200 }]);
  expect(store.getSnapshot()).toBe(before);
  expect(candidate.changed, JSON.stringify(candidate.skipped)).toEqual([still!.id, draft!.id]);
  expect(candidate.skipped.map(s => s.id)).toEqual([push!.id, flight!.id, thought!.id]);
  const converted = candidate.project.shots.find(s => s.id === draft!.id)!;
  const at = (delta: number) => {
    const t = converted.dialogues[0]!.startMs + delta;
    return projectShotDialogueVisual(candidate.project, converted, evaluateShotAtTime(converted, t, candidate.project))
      .layers.find(layer => layer.id === converted.dialogues[0]!.speakerLayerId)!;
  };
  expect(at(40).mouthOverrideAssetId).toBe(IDS.assetChar2);
  expect(at(240).mouthOverrideAssetId).toBeNull();
  store.updateProject(candidate.project, '批选对白');
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(store.getSnapshot()!.project)));
  for (const id of candidate.changed) {
    const original = reopened.shotTakes!.find(set => set.shotId === id)!.takes.find(t => t.name === '原版')!;
    const switched = editShotTake(reopened, id, { kind: 'switch', takeId: original.id });
    expect(switched.shots.find(s => s.id === id)).toEqual(project.shots.find(s => s.id === id));
  }
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project.shotTakes).toBeUndefined();
  expect(store.getSnapshot()!.project.shots).toEqual(before.project.shots);
});

it('does not analyze, fork or alter manually directed, locked, approved, exceptional or excluded shots', async () => {
  const project = compile();
  delete project.genesisScriptSources;
  for (const shot of project.shots) {
    delete shot.camera;
    for (const line of shot.dialogues) delete line.speechSteps;
  }
  const [locked, manual, exception, excluded, approved] = project.shots;
  locked!.layers[0]!.locked = true;
  manual!.dialogues[0]!.speechArrangement = 'refined';
  expect(exception!.preservePerformance).toBe(true);
  delete excluded!.dialogues[0]!.voiceContext;
  const stamp = 'b'.repeat(64);
  project.shotFinals = [{ shotId: approved!.id, shot: stamp, assets: stamp, dialogue: stamp, scene: stamp, cast: stamp }];
  const trial = await previewSpeechConversion(project, project.shots.filter(s => s !== excluded).map(s => s.id),
    true, async () => { throw Error('unexpected read'); });
  expect(trial.project).toBe(project);
  expect(trial.changed).toEqual([]);
  expect(trial.skipped.map(s => s.id)).toEqual([locked!.id, manual!.id, exception!.id, approved!.id]);
});

it('does not let unrelated preserved prop requirements erase explicit thought and slow push', () => {
  const project = compile(true);
  expect(project.shots[3]!.dialogues[0]!.voiceContext).toBe('thought');
  expect(project.shots[2]!.camera?.keys.at(-1)?.timeMs).toBeGreaterThan(750);
  const draft = project.shots[4]!;
  const line = draft.dialogues[0]!;
  expect(line.endMs).toBeGreaterThan(line.startMs + 240);
  expect(line.speechSteps).toEqual({ kind: 'temporary' });
  const at = (delta: number) => {
    const t = line.startMs + delta;
    return projectShotDialogueVisual(project, draft, evaluateShotAtTime(draft, t, project))
      .layers.find(layer => layer.id === line.speakerLayerId)!;
  };
  expect(at(40).mouthOverrideAssetId).toBe(IDS.assetChar2);
  expect(at(240).mouthOverrideAssetId).toBeNull();
});

it('protects explicitly authored controller values, even without controller tracks', async () => {
  const project = compile();
  delete project.genesisScriptSources;
  const draft = project.shots[4]!;
  const actor = draft.layers.find(layer => layer.id === draft.dialogues[0]!.speakerLayerId)!;
  delete draft.dialogues[0]!.speechSteps;
  actor.controllerValues = { [crypto.randomUUID()]: { x: .2 } };
  expect(actor.controllerTracks).toBeUndefined();
  const trial = await previewSpeechConversion(project, [draft.id], false, async () => {
    throw Error('unexpected read');
  });
  expect(trial.project).toBe(project);
  expect(trial.skipped).toHaveLength(1);
  expect(trial.changed).toEqual([]);
});

it('rejects conflicting explicit speech and overall thought mode without silently replacing either', () => {
  compile(false, true);
});
