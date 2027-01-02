import { orderedEffectDefaults } from '../../src/domain/models/layerEffectStack';
import { sampleTemporalLayerEffects } from '../../src/domain/temporal-layer-effects';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { expect, it } from 'vitest';
import { DialogueService, LayerService, ProjectSchema, evaluateShotAtTime, evaluatedLayerWorldMatrix, projectShotDialogueVisual } from '../../src/domain';
import { actorOutput, actorSegment, ActorDeliveryBatchSchema, projectActorDelivery } from '../../src/shared/actor-delivery';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { selectExportAudioGroups } from '../../src/domain/selectors/editorialMix';
import { iterateScopedExportFrames, resolveExportScope } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

it('isolates exact native actor instance including selected bound voice, original motion clock, and visible clean stage', () => {
  const other = crypto.randomUUID(), audioA = crypto.randomUUID(), audioB = crypto.randomUUID();
  const base = buildProject(), shot = base.shots[0]!, selected = shot.layers.find(row => row.id === IDS.layerChar)!;
  const source = ProjectSchema.parse({ ...base, assets: [...base.assets, ...[audioA,audioB].map(id => ({
    kind: 'audio', id, name: id, relativePath: 'assets/'+id+'.wav', mimeType: 'audio/wav', durationMs: 1000,
  }))], shots: [{ ...shot, layers: [...shot.layers, { ...selected, id: other, name: '另一实例', zIndex: 6, x: 900 }] }] });
  const result = new DialogueService().createManyTimed(source, { shotId: shot.id, lines: [
    { text: '第一段', speakerType: 'character', characterId: IDS.character, speakerLayerId: selected.id, startMs: 100, endMs: 500, audioAssetId: audioA, offsetMs: 100, audioEndMs: 500 },
    { text: '别的实例', speakerType: 'character', characterId: IDS.character, speakerLayerId: other, startMs: 100, endMs: 500, audioAssetId: audioB, offsetMs: 0, audioEndMs: 500 },
    { text: '未绑定双实例', speakerType: 'character', characterId: IDS.character, startMs: 700, endMs: 900, durationMode: 'manual' },
    { text: '第二段', speakerType: 'character', characterId: IDS.character, speakerLayerId: selected.id, startMs: 1200, endMs: 1600, audioAssetId: audioB, offsetMs: 500, audioEndMs: 1600 },
  ] });
  const original = result.project, before = JSON.stringify(original);
  const batch = ActorDeliveryBatchSchema.parse({ shotId: shot.id, layerId: selected.id, audio: true, subtitle: true,
    ranges: [{ startMs: 0, endMs: 625 }, { startMs: 1000, endMs: 1750 }], crop: { x: 100, y: 200, width: 1000, height: 800 } });
  const first = projectActorDelivery(original, actorSegment(batch, 0)), second = projectActorDelivery(original, actorSegment(batch, 1));
  expect(first.project.shots[0]?.backgroundLayerId).toBeNull();
  expect(first.project.shots[0]?.layers.filter(row => row.visible).map(row => row.id)).toEqual([selected.id]);
  expect(first.project.shots[0]?.dialogues.map(row => row.text)).toEqual(['第一段', '第二段']);
  expect(first.project.shots[0]?.audioClips).toHaveLength(2);
  expect(first.scope).toMatchObject({ kind: 'range', startMs: 0, endMs: 625 });
  expect(second.scope).toMatchObject({ kind: 'range', startMs: 1000, endMs: 1750 });
  const clips = (p: typeof first) => selectExportAudioGroups(p.project, resolveExportScope(p.project, p.scope)).flatMap(group => group.clips);
  expect(clips(first).map(row => row.assetId)).toEqual([audioA]);
  expect(clips(second).map(row => row.assetId)).toEqual([audioB]);
  expect(first.placement).toEqual(batch.crop);
  const fractional = projectActorDelivery(original, { ...first.selection, range: { startMs: 41, endMs: 83 } });
  expect([...iterateScopedExportFrames(fractional.project, fractional.scope, 24, fractional.firstFrame)].map(row => row.shotLocalTimeMs)).toEqual([41]);
  const next = projectActorDelivery(original, { ...first.selection, range: { startMs: 41, endMs: 166 } });
  expect([...iterateScopedExportFrames(next.project, next.scope, 24, next.firstFrame)].map(row => row.shotLocalTimeMs)).toEqual([41, 83, 125]);

  expect(actorOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, original, first.selection)).toMatchObject({ width: 1000, height: 800, transparent: true, audio: true, fps: 24 });
  const silent = projectActorDelivery(original, { ...first.selection, audio: false, subtitle: false });
  expect(silent.project.shots[0]?.dialogues.every(row => row.subtitleHidden)).toBe(true);
  expect(silent.project.shots[0]?.audioClips).toEqual(first.project.shots[0]?.audioClips);
  for (const ms of [100, 450, 1200, 1590]) {
    const get = (project: typeof original) => evaluateShotAtTime(project.shots[0]!, ms, project).layers.find(row => row.id === selected.id);
    expect(get(first.project)).toEqual(get(original));
  }
  expect(JSON.stringify(original)).toBe(before);
  expect(ActorDeliveryBatchSchema.safeParse({ ...batch, ranges: [{ startMs: 0, endMs: 1200 }, { startMs: 1000, endMs: 1750 }] }).success).toBe(false);
  expect(() => projectActorDelivery(original, { ...first.selection, crop: { x: 1800, y: 0, width: 200, height: 100 } })).toThrow('裁切');
});


it('refuses active static or transitive timed attachment to another speaking actor head; unrelated earlier ranges remain available', () => {
  const data = characterPartAnimationFixture(), service = new LayerService();
  const child = service.createFromAdaptiveCharacter(data.project, IDS.shot, data.characterId, { x: 500, y: 600 });
  const source = ProjectSchema.parse({ ...child.project, characters: child.project.characters.map(character =>
    character.id === data.characterId && character.mode === 'adaptive-parts' ? { ...character,
      headMotionBinding: { partIds: [data.imagePartId] }, talkingHeadMotionIntensityPercent: 100 } : character) });
  const talking = new DialogueService().createManyTimed(source, { shotId: IDS.shot, lines: [{
    speakerType: 'character', characterId: data.characterId, speakerLayerId: data.layerId,
    text: '父角色有声运动', startMs: 0, endMs: 1000, durationMode: 'manual',
  }] }).project;
  const target = { kind: 'character-part' as const, partId: data.imagePartId };
  const staticRef = service.setParent(talking, IDS.shot, child.layer.id, data.layerId, 250, target);
  const movingProp = service.setParentKey(talking, IDS.shot, IDS.layerAsset, 250, data.layerId, { target });
  const chain = service.setParent(movingProp, IDS.shot, child.layer.id, IDS.layerAsset, 0);
  const world = (p: typeof chain, id: string) => {
    const shot = p.shots[0]!;
    return evaluatedLayerWorldMatrix(projectShotDialogueVisual(p, shot, evaluateShotAtTime(shot, 625, p)).layers.find(row => row.id === id)!);
  };
  const silent = ProjectSchema.parse({ ...chain, shots: chain.shots.map(shot => ({ ...shot, dialogues: [] })) });
  expect(world(chain, child.layer.id)).not.toEqual(world(silent, child.layer.id));
  const selection = { shotId: IDS.shot, layerId: child.layer.id, audio: true, subtitle: true, range: { startMs: 250, endMs: 750 } };
  expect(() => projectActorDelivery(staticRef, selection)).toThrow('动态部件');
  expect(() => projectActorDelivery(chain, selection)).toThrow('动态部件');
  expect(() => projectActorDelivery(chain, { ...selection, range: { startMs: 0, endMs: 250 } })).not.toThrow();
  const detached = service.setParentKey(chain, IDS.shot, child.layer.id, 750, null);
  const afterDetach = { ...selection, range: { startMs: 750, endMs: 1000 } };
  expect(() => projectActorDelivery(detached, afterDetach)).not.toThrow();
  const trail = ProjectSchema.parse({ ...detached, shots: detached.shots.map(shot => ({ ...shot, layers: shot.layers.map(row =>
    row.id === child.layer.id ? { ...row, effectStack: [{ id: crypto.randomUUID(), enabled: true, settings: orderedEffectDefaults.trail }] } : row) })) });
  const shot = trail.shots[0]!, current = projectShotDialogueVisual(trail, shot, evaluateShotAtTime(shot, 750, trail));
  const childLayer = shot.layers.find(row => row.id === child.layer.id)!;
  const samples = sampleTemporalLayerEffects(trail, shot, childLayer, current.layers.find(row => row.id === child.layer.id)!, 750);
  expect(samples.some(sample => sample.sourceMs >= 250 && sample.sourceMs < 750)).toBe(true);
  expect(() => projectActorDelivery(trail, afterDetach)).toThrow('动态部件');
  const disabledTrail = ProjectSchema.parse({ ...trail, shots: trail.shots.map(shot => ({ ...shot, layers: shot.layers.map(row =>
    row.id === child.layer.id ? { ...row, effectStack: row.effectStack?.map(effect => ({ ...effect, enabled: false })) } : row) })) });
  expect(() => projectActorDelivery(disabledTrail, afterDetach)).not.toThrow();

});

it('projects only attached images in their original order and rejects a partial handoff', () => {
  const data = characterPartAnimationFixture(), layer = new LayerService();
  const moving = layer.setParentKey(data.project, IDS.shot, IDS.layerAsset, 250, data.layerId,
    { target: { kind: 'character-part', partId: data.imagePartId } });
  const selected = { shotId: IDS.shot, layerId: data.layerId, audio: false, subtitle: false,
    attachedImages: true, range: { startMs: 250, endMs: 750 } };
  const result = projectActorDelivery(moving, selected);
  expect(result.propIds.has(IDS.layerAsset)).toBe(true);
  expect(result.project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)?.visible).toBe(true);
  expect(result.project.shots[0]!.layers.map(row => row.id)).toEqual(moving.shots[0]!.layers.map(row => row.id));
  expect(() => projectActorDelivery(moving, { ...selected, range: { startMs: 0, endMs: 500 } })).toThrow('换手');
  expect(projectActorDelivery(moving, { ...selected, attachedImages: false }).propIds.size).toBe(0);
  expect(actorOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, background: '#112233' }, moving, selected).background).toBeUndefined();
});
