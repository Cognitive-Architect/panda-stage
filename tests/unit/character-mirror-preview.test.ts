import { expect, it } from 'vitest';
import { CharacterMotionService, CharacterService, LayerService, ProjectSchema, evaluateShotAtTime } from '../../src/domain';
import { previewCharacterMirror, retainCharacterMirrorCandidate } from '../../src/domain/services/CharacterMirrorPreview';
import { editShotTake, listShotTakes } from '../../src/domain/services/ShotTakeService';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './domain/testProject';

it('uses the actual two native frames and previews rigid artwork parity without changing its mirror position or the original actor', () => {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3);
  const base = new CharacterService().createAdaptiveParts(buildProject(), { name: 'Actor', parts });
  const { project, layer } = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, base.characters.at(-1)!.id, { x: 650, y: 450 });
  const [badge, sword, other] = parts;
  const moved = new CharacterMotionService().apply(project, { shotId: IDS.shot, layerId: layer.id, partId: badge!.partId, timeMs: 500, autoKey: true },
    { 'transform.offsetX': 35 });
  const initial = JSON.stringify(moved);
  const preview = previewCharacterMirror(moved, { shotId: IDS.shot, layerId: layer.id, times: [0, 500], protectedPartIds: [badge!.partId] });
  expect(preview.decisions).toEqual([{ partId: badge!.partId, status: 'trial' }]);
  for (const sample of preview.samples) {
    const b = sample.parts.find(row => row.partId === badge!.partId)!;
    expect(b.evidence!.parity).toBe(-b.flipped!.parity);
    expect(b.evidence!.parity).toBe(b.trial!.parity);
    expect(b.trial!.center.x).toBeCloseTo(b.flipped!.center.x, 6);
    expect(b.trial!.center.y).toBeCloseTo(b.flipped!.center.y, 6);
    for (const id of [sword!.partId, other!.partId]) {
      const row = sample.parts.find(row => row.partId === id)!;
      expect(row.trial).toEqual(row.flipped);
    }
  }
  expect(preview.samples[0]!.parts[0]!.evidence!.center).not.toEqual(preview.samples[1]!.parts[0]!.evidence!.center);
  expect(JSON.stringify(moved)).toBe(initial);
  // A normal authored reversal remains unchanged because the preview never writes.
  const ordinary = new LayerService().toggleFlipX(moved, IDS.shot, layer.id);
  expect(ordinary.shots).toEqual(preview.mirrored.shots);
  expect(ordinary.shots.find(s => s.id === IDS.shot)!.layers.find(row => row.id === layer.id)!.characterPartOverrides).toBeUndefined();
});

it('does not invent protection when a timed flip overrides the base flip at the second frame', () => {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2);
  const service = new LayerService();
  const base = new CharacterService().createAdaptiveParts(buildProject(), { name: 'Actor', parts });
  const { project, layer } = service.createFromAdaptiveCharacter(base, IDS.shot, base.characters.at(-1)!.id, { x: 650, y: 450 });
  const withCue = service.setFlipAtTime(project, IDS.shot, layer.id, 500, true);
  const plan = previewCharacterMirror(withCue, { shotId: IDS.shot, layerId: layer.id, times: [0, 500], protectedPartIds: [parts[0]!.partId] });
  expect(plan.decisions[0]?.status).toBe('manual');
  expect(plan.protectedPreview).toBe(plan.mirrored);
  expect(plan.samples[1]!.parts[0]!.flipped).toEqual(plan.samples[1]!.parts[0]!.evidence);
});

it('compares body-pose mirroring separately from the whole actor and preserves the selected unrelated asymmetric part', () => {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 4).map((row, i) =>
    ({ ...row, displayName: ['左手', '右手', '眼罩', '左脚'][i] }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), { name: 'Actor', parts });
  const { project, layer } = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, base.characters.at(-1)!.id, { x: 650, y: 450 });
  const poseId = crypto.randomUUID();
  const authored = ProjectSchema.parse({ ...project, characters: project.characters.map(row => row.id === base.characters.at(-1)!.id
    ? { ...row, bodyPoses: [{ id: poseId, name: '原向伸手', parts: [{ partId: parts[0]!.partId, properties: { 'transform.offsetX': 35 } }] }] } : row) });
  const saved = JSON.stringify(authored);
  const input = { shotId: IDS.shot, layerId: layer.id, times: [0, 500] as const,
    mode: { kind: 'body' as const, poseId }, protectedPartIds: [parts[2]!.partId] };
  const plan = previewCharacterMirror(authored, input);
  expect(plan.samples.map(row => row.timeMs)).toEqual([0, 250, 500]);
  const row = plan.samples[0]!.parts;
  const read = (i: number) => row.find(p => p.partId === parts[i]!.partId)!;
  expect(read(0).reference?.center.x).toBeCloseTo(read(0).evidence!.center.x + 35);
  expect(read(1).trial?.center.x).toBeCloseTo(read(1).evidence!.center.x - 35);
  for (const unaffected of [read(0), read(2)]) {
    expect(unaffected.trial?.assetId).toBe(unaffected.evidence?.assetId);
    expect(unaffected.trial?.parity).toBe(unaffected.evidence?.parity);
    expect(unaffected.trial?.center.x).toBeCloseTo(unaffected.evidence!.center.x, 6);
    expect(unaffected.trial?.center.y).toBeCloseTo(unaffected.evidence!.center.y, 6);
  }
  expect(plan.retentionBlockers).toEqual([]);
  expect(plan.samples[0]!.placement.trial.extent?.height).toBeGreaterThan(0);
  expect(plan.samples[0]!.placement.trial.feet).toMatchObject([{ partId: parts[3]!.partId, bottom: expect.any(Number) }]);
  expect(plan.samples[0]!.placement.trial.feet[0]!.bottom).toBeCloseTo(plan.samples[0]!.placement.original.feet[0]!.bottom!, 6);
  expect(JSON.stringify(authored)).toBe(saved);
  const unsafe = { ...input, protectedPartIds: [parts[1]!.partId] };
  expect(previewCharacterMirror(authored, unsafe).retentionBlockers).not.toHaveLength(0);
  expect(() => retainCharacterMirrorCandidate(authored, unsafe)).toThrow('保护部件');
  expect(() => retainCharacterMirrorCandidate(authored, { ...input, protectedPartIds: [parts[0]!.partId] })).toThrow('保护部件');
});

it('compares a bounded native universal action mirror with the same originally directed motion, and stops protected-hand adoption', () => {
  const fixture = buildBoneFixture(3);
  const root = crypto.randomUUID(), left = crypto.randomUUID(), right = crypto.randomUUID(), motionId = crypto.randomUUID();
  const rig = withBones(fixture.project, fixture.characterId, [
    { id: root, name: 'hips', parentBoneId: null, semanticSlot: 'hips', length: 20, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    { id: left, name: '左手', parentBoneId: root, semanticSlot: 'hand.L', partId: fixture.partIds[1], length: 20, restLocal: { x: 120, y: 0, rotationDeg: 0 } },
    { id: right, name: '右手', parentBoneId: root, semanticSlot: 'hand.R', partId: fixture.partIds[2], length: 20, restLocal: { x: 240, y: 0, rotationDeg: 0 } },
  ]);
  const project = ProjectSchema.parse({ ...rig, universalMotions: [{
    id: motionId, name: '单手动作', category: 'custom', durationMs: 1000,
    referenceSkeleton: [
      { slot: 'hips', parentSlot: null, length: 20, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { slot: 'hand.L', parentSlot: 'hips', length: 20, restLocal: { x: 120, y: 0, rotationDeg: 0 } },
    ],
    rootMotion: { hasTranslation: false, defaultMode: 'preserve' },
    channels: [{ slot: 'hand.L', property: 'transform.rotationDeg', keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 40, interpolationToNext: 'linear' },
    ] }],
  }] });
  const input = { shotId: fixture.shotId, layerId: fixture.layerId, times: [0, 1000] as const,
    mode: { kind: 'action' as const, motionId }, protectedPartIds: [fixture.partIds[0]!] };
  const read = (p: typeof project, timeMs: number, boneId: string) =>
    evaluateShotAtTime(p.shots[0]!, timeMs, p).layers.find(layer => layer.id === fixture.layerId)!.characterBonePose!
      .find(pose => pose.boneId === boneId)!.values.rotationDeg;
  const plan = previewCharacterMirror(project, input);
  expect(plan.samples.map(row => row.timeMs)).toEqual([0, 500, 1000]);
  expect(read(plan.referencePreview, 500, left)).toBeCloseTo(20);
  expect(read(plan.protectedPreview, 500, left)).toBeCloseTo(0);
  expect(read(plan.protectedPreview, 500, right)).toBeCloseTo(-20);
  expect(read(plan.protectedPreview, 1000, right)).toBeCloseTo(-40);
  expect(plan.retentionBlockers).toEqual([]);
  expect(plan.protectedPreview.characters).toEqual(project.characters);
  expect(plan.protectedPreview.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
  const unsafe = { ...input, protectedPartIds: [fixture.partIds[2]!] };
  expect(previewCharacterMirror(project, unsafe).retentionBlockers).not.toHaveLength(0);
  expect(() => retainCharacterMirrorCandidate(project, unsafe)).toThrow('保护部件');
  expect(() => retainCharacterMirrorCandidate(project, { ...input, protectedPartIds: [fixture.partIds[1]!] })).toThrow('保护部件');
  const heldProp = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== fixture.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : { ...layer, parentLayerId: fixture.layerId }),
  }) });
  const grip = previewCharacterMirror(heldProp, input);
  expect(grip.retentionBlockers).toContain('所选演员有挂接、支撑或握点责任，须用原有接触工具独立复核，不能自动采用镜像。');
  expect(() => retainCharacterMirrorCandidate(heldProp, input)).toThrow('握点责任');
  const retained = retainCharacterMirrorCandidate(project, input);
  expect(retained.shots).toEqual(project.shots);
  const takes = listShotTakes(retained, fixture.shotId)!;
  const switched = editShotTake(retained, fixture.shotId, { kind: 'switch', takeId: takes.find(row => !row.active)!.id });
  expect(read(switched, 500, right)).toBeCloseTo(-20);
});
