import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../../src/domain';
import { cameraCutRelativeToSound, editorialCameraSoundReferences } from '../../../src/domain/selectors/editorialCameraSoundReferences';
import { editorialView } from '../../../src/domain/selectors/editorialClock';
import { selectExportAudioGroups } from '../../../src/domain/selectors/editorialMix';
import { loadSceneCutComparison, planSceneCuts, reanchorSceneCutToSound } from '../../../src/domain/services/EditorialCameraCutService';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { sceneCameraCutFixture } from '../../helpers/sceneCameraCutFixture';

it('uses a real scheduled clip in the chosen occurrence to move picture before/after it without rescheduling sound', () => {
  const { base, input } = sceneCameraCutFixture();
  const sequence = base.editorialSequences![0]!;
  const asset = base.assets.find(item => item.kind === 'audio')!;
  const mixed = ProjectSchema.parse({ ...base, editorialSequences: [{ ...sequence, audioMix: { ...sequence.audioMix,
    clips: [
      { id: randomUUID(), assetId: asset.id, name: '外段提示', bus: 'effects', startMs: 80, endMs: 400, offsetMs: 0, gain: 1 },
      { id: randomUUID(), assetId: asset.id, name: '本段敲击', bus: 'effects', startMs: 1800, endMs: 1900, offsetMs: 0, gain: 1 },
      { id: randomUUID(), assetId: asset.id, name: '静音提示', bus: 'effects', startMs: 1900, endMs: 1950, offsetMs: 0, gain: 0 },
    ],
  } }] });
  const refs = editorialCameraSoundReferences(mixed, input.sourceSequenceId, input.occurrenceId);
  expect(refs.some(ref => ref.label === '外段提示' || ref.label === '静音提示')).toBe(false);
  const sound = refs.find(ref => ref.label === '本段敲击')!;
  expect(sound).toMatchObject({ atMs: 1800, sourceTimeMs: 1200 });
  const before = cameraCutRelativeToSound(sound.sourceTimeMs, 24, 3600, 500, 3000, 'picture-first')!;
  const after = cameraCutRelativeToSound(sound.sourceTimeMs, 24, 3600, 500, 3000, 'sound-first')!;
  expect(before).toBeLessThan(sound.sourceTimeMs);
  expect(after).toBeGreaterThan(sound.sourceTimeMs);
  expect(cameraCutRelativeToSound(520, 24, 3600, 500, 3000, 'picture-first')).toBeUndefined();
  const recipes = structuredClone(input);
  recipes.variants[0].cuts = [{ sourceTimeMs: before, angle: 'reaction' }];
  recipes.variants[1].cuts = [{ sourceTimeMs: after, angle: 'reaction' }];
  const result = planSceneCuts(mixed, recipes);
  const schedule = (id: string) => selectExportAudioGroups(editorialView(result.project, id));
  expect(schedule(result.sequenceIds[0])).toEqual(schedule(input.sourceSequenceId));
  expect(schedule(result.sequenceIds[1])).toEqual(schedule(input.sourceSequenceId));
});


it('reanchors only the chosen saved picture cut and preserves actual scheduled sound after reopening', async () => {
  const { base, input, previousId } = sceneCameraCutFixture();
  const source = base.editorialSequences![0]!, asset = base.assets.find(item => item.kind === 'audio')!;
  const project = ProjectSchema.parse({ ...base, editorialSequences: [{ ...source, audioMix: { ...source.audioMix,
    clips: [{ id: randomUUID(), assetId: asset.id, name: '回调参照', bus: 'effects',
      startMs: 1800, endMs: 1950, offsetMs: 0, gain: 1 }],
  } }] });
  const planned = planSceneCuts(project, input);
  const original = await saveAndReopenProject(planned.project);
  const sequenceId = planned.sequenceIds[0], originalCut = input.variants[0].cuts[0]!;
  const request = { sequenceId, occurrenceId: input.occurrenceId, cutSourceTimeMs: originalCut.sourceTimeMs,
    soundAtMs: 1800, intent: 'sound-first' as const };
  const candidate = reanchorSceneCutToSound(original, request);
  expect(candidate.sourceTimeMs).toBe(1292);
  const comparison = (value: typeof project) => loadSceneCutComparison(value, sequenceId);
  const after = await saveAndReopenProject(candidate.project);
  expect(comparison(after).variants[0]!.cuts).toMatchObject([
    { angle: originalCut.angle, sourceTimeMs: 1292, atMs: 1892 }, input.variants[0].cuts[1],
  ]);
  expect(comparison(original).variants[0]!.cuts[0]).toMatchObject(originalCut);
  expect(comparison(after).variants.slice(1)).toEqual(comparison(original).variants.slice(1));
  const schedule = (value: typeof project, id: string) => selectExportAudioGroups(editorialView(value, id));
  expect(schedule(after, sequenceId)).toEqual(schedule(original, input.sourceSequenceId));
  expect(() => reanchorSceneCutToSound(original, { ...request, soundAtMs: 1799 })).toThrow('原声参照已变化');
  expect(() => reanchorSceneCutToSound(original, { ...request, occurrenceId: previousId })).toThrow('原声参照已变化');
});
