import { expect, it } from 'vitest';
import { CharacterMotionService, CharacterService, LayerService } from '../../src/domain';
import { previewCharacterMirror } from '../../src/domain/services/CharacterMirrorPreview';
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
