import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../../src/domain/models/project';
import { editorialClock } from '../../../src/domain/selectors/editorialClock';
import { impactShotDigest, planImpactRework, resolveImpactOccurrence } from '../../../src/domain/services/ImpactReworkService';
import { CLIP, CUP_EVENT, FIRST, impactReworkFixture, NEW_SOUND, NEXT, OPENING, PREVIOUS_SOUND, SECOND, TABLE } from '../../helpers/impactReworkFixture';

describe('local delivered-appearance impact repair', () => {
  it('maps delivery 43s to the 2× repeated appearance, and swaps only that instance’s impact sound', () => {
    const { project, locator, sound, ranges } = impactReworkFixture();
    const target = resolveImpactOccurrence(project, locator);
    expect(target.span.occurrence?.id).toBe(SECOND);
    const plan = planImpactRework(project, locator, sound, ranges);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const before = editorialClock(project).spans, after = editorialClock(reopened).spans;
    expect(reopened.shots).toEqual(project.shots);
    expect(after.filter(row => row.occurrence?.id !== SECOND)).toEqual(before.filter(row => row.occurrence?.id !== SECOND));
    const audio = (span: typeof after[number]) => span.shot.audioClips.find(clip => clip.id === CLIP);
    expect(audio(after.find(row => row.occurrence?.id === FIRST)!)).toMatchObject({ assetId: PREVIOUS_SOUND });
    const original = before.find(row => row.occurrence?.id === SECOND)!;
    const repaired = after.find(row => row.occurrence?.id === SECOND)!;
    expect(audio(repaired)).toEqual({ ...audio(original), assetId: NEW_SOUND });
    expect(repaired.shot.layers).toEqual(original.shot.layers);
    expect(repaired.shot.timelineEvents).toEqual(original.shot.timelineEvents);
    expect(plan.reviewOccurrenceIds).toEqual([FIRST, SECOND, NEXT]);
    expect(after[0]!.occurrence?.id).toBe(OPENING);
    expect(() => planImpactRework(reopened, locator, sound, ranges)).toThrow('不再一致');
  });

  it('uses actual hand variants, keeps the old shot, and rolls cup and contact sound once only', () => {
    const { project, locator, slap, sound, ranges } = impactReworkFixture();
    const audio = planImpactRework(project, locator, sound, ranges);
    const light = planImpactRework(audio.project, audio.locator, { ...slap, strength: 'soft' }, ranges);
    const middle = planImpactRework(audio.project, audio.locator, slap, ranges);
    const heavy = planImpactRework(audio.project, audio.locator, { ...slap, strength: 'strong', delayFrames: 1 }, ranges);
    expect(light.observation!.anticipationLift).toBeLessThan(middle.observation!.anticipationLift);
    expect(middle.observation!.anticipationLift).toBeLessThan(heavy.observation!.anticipationLift);
    expect(heavy.observation!.handResidual).toBeLessThan(1);
    expect(heavy.project.shots).toEqual(project.shots);
    const selected = resolveImpactOccurrence(heavy.project, heavy.locator).span.shot;
    expect(selected.audioClips.find(clip => clip.id === CLIP)).toMatchObject({ assetId: NEW_SOUND, startMs: 5042, endMs: 5242 });
    expect(selected.timelineEvents.find(row => row.id === CUP_EVENT)).toMatchObject({ startMs: 5042, endMs: 5125 });
    expect(selected.layers.find(row => row.id === slap.actorLayerId)?.endEffectorLocks?.some(lock => lock.boneId === slap.handBoneId)).toBe(true);
    expect(() => planImpactRework(project, locator, { ...slap, cupLayerId: undefined, delayFrames: 1 }, ranges)).toThrow('未授权');
    expect(() => planImpactRework(project, locator, sound, [{ label: '不得打破的静默', kind: 'sound', startMs: 42_999, endMs: 44_000 }])).toThrow('保护段');
  });
  it('rejects current drift under identical shot/occurrence IDs and does not audition a muted old cue', () => {
    const { project, locator, sound } = impactReworkFixture();
    const frozen = { ...locator, contentSha256: impactShotDigest(resolveImpactOccurrence(project, locator).span.shot) };
    const muted = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== locator.shotId ? shot : {
      ...shot, audioClips: shot.audioClips.map(clip => ({ ...clip, muted: true })),
    }) });
    expect(() => planImpactRework(muted, frozen, sound)).toThrow('当前演法已不同');
    expect(() => planImpactRework(muted, locator, sound)).toThrow('独立撞击声');
  });

  it('checks actual hand contact after a delayed cue moves the authored table keys', () => {
    const { project, locator, slap } = impactReworkFixture();
    const launchId = crypto.randomUUID();
    const moving = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== locator.shotId ? shot : {
      ...shot, layers: shot.layers.map(layer => layer.id !== TABLE ? layer : { ...layer,
        shotMotion: { tracks: [{ target: { kind: 'layer', layerId: TABLE }, property: 'transform.offsetY', keys: [
          { timeMs: 0, value: 60, interpolationToNext: 'linear' }, { timeMs: 5000, value: 60, interpolationToNext: 'linear' }, { timeMs: 5042, value: 0, interpolationToNext: 'linear' },
        ] }] },
      }), timelineEvents: [...shot.timelineEvents, { id: launchId, type: 'visibility', layerId: TABLE, startMs: 4958, endMs: 5125, visible: true }],
      effectCues: shot.effectCues?.map(cue => ({ ...cue, layerIds: [TABLE], eventIds: [...cue.eventIds, launchId] })),
    }) });
    expect(() => planImpactRework(moving, locator, { ...slap, delayFrames: 1 })).toThrow('联动位移后手未接触');
  });

});
