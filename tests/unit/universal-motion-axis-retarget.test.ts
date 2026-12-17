import { describe, expect, it } from 'vitest';
import {
  applyUniversalMotionRetarget, captureUniversalMotion, createCharacterPartAnimationClip, evaluateAnimationTrackAtTime, evaluateShotAtTime, planUniversalMotionRetarget,
  ProjectSchema, replaceCharacterDefinitionInPlace, type Project,
} from '../../src/domain';
import { previewCharacterReplacementMotion } from '../../src/domain/services/CharacterSkinAndMigrationService';
import { applyEnsembleRecipe } from '../../src/domain/actions/ensemble-recipe';
import { planScriptPerformance } from '../../src/domain/scene/scriptPerformancePlanner';
import { directorPreviewProject } from '../../src/domain/scene/director-intent-report';
import { saveActionRecipe } from '../../src/domain/actions/action-recipe';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

const pelvis = 'df37e1c2-0000-4000-8000-000000000001';
const torso = 'df37e1c2-0000-4000-8000-000000000002';
const motionId = 'df37e1c2-0000-4000-8000-000000000003';
function rig(parentRotation = 0) {
  const fixture = buildBoneFixture(2);
  const withRig = withBones(fixture.project, fixture.characterId, [
    { id: pelvis, name: 'Pelvis', parentBoneId: null, semanticSlot: 'hips', length: 20,
      restLocal: { x: 0, y: 0, rotationDeg: parentRotation } },
    { id: torso, name: 'Torso', partId: fixture.partIds[1], parentBoneId: pelvis, semanticSlot: 'torso', length: 20,
      restLocal: { x: 20, y: 0, rotationDeg: 0 } },
  ]);
  const track = (property: 'transform.offsetX' | 'transform.offsetY', interpolationToNext: 'step' | 'linear') => ({
    slot: 'torso' as const, property, keys: [{ timeMs: 0, value: 0, interpolationToNext },
      { timeMs: 1000, value: 10, interpolationToNext: 'linear' as const }],
  });
  const project = ProjectSchema.parse({ ...withRig, universalMotions: [{
    id: motionId, name: '不同轴的递件动作', category: 'custom', durationMs: 1000,
    referenceSkeleton: [
      { slot: 'hips', parentSlot: null, length: 20, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { slot: 'torso', parentSlot: 'hips', length: 20, restLocal: { x: 20, y: 0, rotationDeg: 0 } },
    ],
    rootMotion: { hasTranslation: false, defaultMode: 'preserve' },
    channels: [track('transform.offsetX', 'step'), track('transform.offsetY', 'linear')],
  }] });
  const read = (p: Project) => evaluateShotAtTime(p.shots[0]!, 500, p).layers.find(layer => layer.id === fixture.layerId)!
    .characterBonePose!.find(pose => pose.boneId === torso)!.values;
  return { ...fixture, project, read };
}

describe('Expansion #1777 axis retargeting', () => {
  it.each([
    { name: 'independent one-axis actions, priority 0', angle: 45, length: 20, independent: true, priority: 0,
      observeBoth: true, masks: ['all', 'all'], first: [10.6066, -3.5355], back: [10, 5] },
    { name: 'independent one-axis actions, priority 2', angle: 45, length: 20, independent: true, priority: 2,
      observeBoth: true, masks: ['all', 'all'], first: [10.6066, -3.5355], back: [10, 5] },
    { name: 'complementary axes', angle: 45, length: 20, masks: ['x', 'y'], first: [10.6066, -3.5355], back: [10, 5] },
    { name: 'complementary priorities', angle: 45, length: 20, masks: ['x', 'y'], priority: 2, observeBoth: true, first: [10.6066, -3.5355], back: [10, 5] },
    { name: 'full and X-only at 90°', angle: 90, length: 20, masks: ['all', 'x'], amplifySecond: true, first: [5, -15], back: [15, 5] },
    { name: 'full and X-only at 45°', angle: 45, length: 20, masks: ['all', 'x'], amplifySecond: true, observeBoth: true, first: [14.1421, -7.0711], back: [15, 5] },
    { name: 'full mirror', angle: 90, length: 20, masks: ['all'], mirror: true, first: [5, 10], back: [-10, 5] },
    { name: 'both axes mirrored', angle: 90, length: 20, masks: ['xy'], mirror: true, first: [5, 10], back: [-10, 5] },
    { name: 'mirrored source with rotated parent', sourceAngle: 90, angle: 0, length: 20, masks: ['x'], mirror: true, first: [0, 5], back: [5, 0] },
    { name: 'full library reuses equivalent original on return', angle: 0, length: 20, masks: ['y'], roundTripCapacity: true, first: [0, 5], back: [0, 5] },
    { name: 'unequal track durations at capacity', angle: 45, length: 20, masks: ['all'], shortY: true,
      rotation: true, roundTripCapacity: true, first: [7.0711, 7.0711], back: [0, 10] },
    { name: 'equivalent single-axis placements', angle: 45, length: 20, masks: ['all', 'y'], single: true,
      first: [3.5355, 3.5355], back: [0, 5] },
    { name: 'uneven proportions at capacity', angle: 0, length: 23, masks: ['y'], roundTripCapacity: true, first: [0, 5.75], back: [0, 5] },
    { name: 'mirrored uneven proportions at capacity', angle: 0, length: 23, masks: ['all'], mirror: true,
      roundTripCapacity: true, first: [0, 5.75], back: [0, 5] },
    { name: 'complementary half weights', angle: 45, length: 20, masks: ['x', 'y'], weight: 0.5, first: [5.3033, -1.7678], back: [5, 2.5] },
    { name: 'explicit ratio', angle: 90, length: 40, masks: ['y'], explicit: true, first: [15, 0], back: [0, 15] },
    { name: 'automatic ratio', angle: 90, length: 40, masks: ['y'], first: [10, 0], back: [0, 5] },
    { name: 'mirrored X', angle: 90, length: 20, masks: ['x'], mirror: true, first: [0, 10], back: [-10, 0] },
    { name: 'mirrored Y', angle: 90, length: 20, masks: ['y'], mirror: true, first: [5, 0], back: [0, 5] },
    { name: 'unclamps the unedited rotation on return', angle: 0, length: 20, masks: ['y+r'], rotation: true, first: [0, 5], back: [0, 5] },
    { name: 'reuses the rotated full action for a mirrored placement at capacity', angle: 90, length: 40,
      masks: ['all'], mirror: true, full: true, first: [10, 0], back: [0, 5] },
    { name: 'reuses a full equivalent action at capacity', angle: 0, length: 40, masks: ['y'], full: true, first: [0, 10], back: [0, 5] },
  ])('keeps the masked placement through replacement: $name', spec => {
    const { project, characterId, layerId, shotId } = rig(spec.sourceAngle);
    const source = project.characters.find(row => row.id === characterId);
    if (source?.mode !== 'adaptive-parts') throw new Error('Missing source rig.');
    const [targetId, rootId, handId, voiceId] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [string, string, string, string];
    const voice = project.voiceProfiles.find(row => row.id === source.defaultVoiceProfileId)!;
    const motion = project.universalMotions![0]!;
    let prepared = ProjectSchema.parse({ ...project,
      characters: [...project.characters, { ...source, id: targetId, name: 'Test cast replacement', defaultVoiceProfileId: voiceId,
        parts: source.parts.map(part => ({ ...part, partId: crypto.randomUUID() })),
        bones: [{ ...source.bones![0]!, id: rootId, restLocal: { x: 0, y: 0, rotationDeg: spec.angle } },
          { ...source.bones![1]!, id: handId, parentBoneId: rootId, partId: undefined, length: spec.length,
            ...(spec.rotation ? { minDeg: -5, maxDeg: 5 } : {}) }],
      }], voiceProfiles: [...project.voiceProfiles, { ...voice, id: voiceId, characterId: targetId }],
      universalMotions: [{ ...motion, channels: [
        ...motion.channels.filter(track => !spec.full && !spec.roundTripCapacity && !spec.single || track.property === 'transform.offsetY').map(track =>
          track.property === 'transform.offsetX' ? { ...track, keys: track.keys.map(key =>
            ({ ...key, interpolationToNext: 'linear', value: key.value * 2 })) } : spec.shortY
            ? { ...track, keys: track.keys.map(key => ({ ...key, timeMs: key.timeMs / 2 })) } : track),
        ...(spec.rotation ? [{ slot: 'torso', property: 'transform.rotationDeg', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
        ] }] : []),
      ] }],
    });
    const makeRule = (boneId: string) => ({ sourceSlot: 'torso' as const, targetBoneId: boneId, mirror: false,
      translationScale: spec.explicit ? 3 : 1, translationScaleMode: spec.explicit ? 'explicit' as const : 'auto-proportion' as const, amplitudeScale: 1 });
    if (spec.full) {
      const plan = planUniversalMotionRetarget(prepared, motionId, targetId, { rules: [makeRule(handId)] });
      const actionId = crypto.randomUUID();
      const head = { id: actionId, name: 'Existing matching action', kind: 'layered', tracks: [], boneTracks: plan.boneTracks };
      prepared = ProjectSchema.parse({ ...prepared, characters: prepared.characters.map(row => row.id !== targetId ? row : {
        ...row, actions: [head, ...Array.from({ length: 63 }, (_, i) =>
          ({ ...head, id: crypto.randomUUID(), name: `Other ${i}` }))],
        universalMotionMappings: [{ universalMotionId: motionId, generatedActionId: actionId,
          rules: plan.rules, rootMotionMode: plan.rootMotionMode, allowExaggeration: false }],
      }) });
    }
    const yMotionId = crypto.randomUUID();
    if (spec.independent) {
      const original = prepared.universalMotions![0]!;
      prepared = ProjectSchema.parse({ ...prepared, universalMotions: [
        { ...original, channels: [original.channels[0]] },
        { ...original, id: yMotionId, name: 'Vertical only', channels: [original.channels[1]] },
      ] });
    }
    const placed = applyUniversalMotionRetarget(prepared, motionId, {
      shotId, layerId, startMs: 0, endMs: 1000, rules: [makeRule(torso)],
    }).project;
    const all = !spec.roundTripCapacity ? placed : ProjectSchema.parse({ ...placed, characters: placed.characters.map(row =>
      row.id !== characterId ? row : { ...row, actions: [...row.actions!, ...Array.from({ length: 63 }, (_, i) =>
        ({ ...row.actions![0]!, id: crypto.randomUUID(), name: `Filler ${i}` }))] }) });
    const event = all.shots[0]!.timelineEvents.find(row => row.type === 'character-action' && row.layerId === layerId)!;
    const pair = spec.independent ? applyUniversalMotionRetarget(all, yMotionId, {
      shotId, layerId, startMs: 0, endMs: 1000, rules: [makeRule(torso)],
    }) : undefined;
    const masked = pair ? ProjectSchema.parse({ ...pair.project, shots: pair.project.shots.map(shot => ({
      ...shot, timelineEvents: shot.timelineEvents.map(row => row.id === pair.eventId ? { ...row, priority: spec.priority } : row),
    })) }) : ProjectSchema.parse({ ...all, shots: all.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, timelineEvents: [...shot.timelineEvents.filter(row => row !== event),
        ...spec.masks.map((mask, i) => ({ ...event, ...(i ? { id: crypto.randomUUID() } : {}),
          directionSign: spec.mirror ? -1 : 1, priority: i ? spec.priority : undefined, weight: spec.weight,
          amplitudeScale: i && spec.amplifySecond ? 2 : undefined,
          ...(mask === 'all' ? {} : { mask: { properties: mask === 'x' ? ['transform.offsetX'] :
            mask === 'y' ? ['transform.offsetY'] : mask === 'xy' ? ['transform.offsetX', 'transform.offsetY'] :
              ['transform.offsetY', 'transform.rotationDeg'] } }),
        }))],
    }) });
    const first = replaceCharacterDefinitionInPlace(masked, { shotId, layerId, targetCharacterId: targetId }).project;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(first)));
    const sample = (p: Project, boneId: string) => evaluateShotAtTime(p.shots[0]!, 500, p)
      .layers.find(row => row.id === layerId)!.characterBonePose!.find(row => row.boneId === boneId)!.values;
    const targetValues = sample(reopened, handId);
    if (spec.single) expect(reopened.characters.find(row => row.id === targetId)?.actions).toHaveLength(1);
    if (spec.shortY) {
      const action = reopened.characters.find(row => row.id === targetId)?.actions?.[0];
      expect(action && 'kind' in action && action.boneTracks?.find(track => track.property === 'transform.offsetY')
        ?.keys.map(key => key.timeMs)).toEqual([0, 500]);
    }
    if (spec.mirror) {
      const original = sample(masked, torso);
      expect(original.offsetX).toBeCloseTo(spec.back[0]!);
      expect(original.offsetY).toBeCloseTo(spec.back[1]!);
    }
    expect(targetValues.offsetX).toBeCloseTo(spec.first[0]!);
    expect(targetValues.offsetY).toBeCloseTo(spec.first[1]!);
    if (spec.rotation) expect(targetValues.rotationDeg).toBeCloseTo(2.5);
    if (spec.observeBoth || spec.amplifySecond) {
      const pose = evaluateShotAtTime(reopened.shots[0]!, 500, reopened, { observeActionMix: true })
        .layers.find(row => row.id === layerId)!;
      const ids = reopened.shots[0]!.timelineEvents.filter(row => row.type === 'character-action' && row.layerId === layerId)
        .map(row => row.id).sort();
      const translated = pose.layeredCharacterAction?.channelMix?.filter(channel => channel.target.kind === 'character-bone' &&
        channel.target.boneId === handId && (channel.property === 'transform.offsetX' || channel.property === 'transform.offsetY')) ?? [];
      expect(translated).toHaveLength(2);
      for (const channel of translated) {
        if (spec.observeBoth || channel.property === 'transform.offsetY') {
          expect(channel.contributors.map(row => row.eventId).sort()).toEqual(ids);
        }
        if (spec.amplifySecond && spec.angle === 90 && channel.property === 'transform.offsetY') {
          for (const contribution of channel.contributors) expect(contribution.weight).toBeCloseTo(0.5);
        }
      }
    }
    if (spec.name === 'complementary axes') {
      const y = reopened.shots[0]!.timelineEvents.find(row => row.type === 'character-action' &&
        row.layerId === layerId && row.mask?.properties?.includes('transform.offsetY'));
      if (!y || y.type !== 'character-action') throw new Error('Missing Y placement.');
      const { motion: captured } = captureUniversalMotion(reopened, { sourceCharacterId: targetId, sourceActionId: y.actionId,
        name: 'Recaptured Y' });
      expect(evaluateAnimationTrackAtTime(captured.channels.find(row => row.property === 'transform.offsetX')!, 500)).toBeCloseTo(3.5355);
      expect(evaluateAnimationTrackAtTime(captured.channels.find(row => row.property === 'transform.offsetY')!, 500)).toBeCloseTo(3.5355);
    }
    if (spec.full) {
      const actions = reopened.characters.find(row => row.id === targetId)?.actions;
      expect(actions).toHaveLength(64);
      expect(reopened.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ id: event.id, actionId: actions?.[0]?.id }));
    }
    const back = replaceCharacterDefinitionInPlace(reopened, { shotId, layerId, targetCharacterId: characterId }).project;
    const sourceValues = sample(back, torso);
    expect(sourceValues.offsetX).toBeCloseTo(spec.back[0]!);
    expect(sourceValues.offsetY).toBeCloseTo(spec.back[1]!);
    if (spec.rotation) expect(sourceValues.rotationDeg).toBeCloseTo(10);
    if (spec.roundTripCapacity) {
      expect(back.characters.find(row => row.id === characterId)?.actions).toHaveLength(64);
      expect(back.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ id: event.id, actionId: placed.characters
        .find(row => row.id === characterId)?.actions?.[0]?.id }));
    }
  });

  it('uses the built-in Walk reference skeleton when replacing a selected stride axis', () => {
    const { project, characterId, layerId, shotId } = rig();
    const actor = project.characters.find(row => row.id === characterId);
    if (actor?.mode !== 'adaptive-parts') throw new Error('Missing source rig');
    const [targetId, rootId, torsoId, voiceId] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [string, string, string, string];
    const voice = project.voiceProfiles.find(row => row.id === actor.defaultVoiceProfileId)!;
    const source = withBones(project, characterId, actor.bones!.map(bone =>
      bone.id === pelvis ? { ...bone, length: 48 } : bone));
    const prepared = ProjectSchema.parse({ ...source, characters: [...source.characters, {
      ...actor, id: targetId, name: 'Tall Walk actor', defaultVoiceProfileId: voiceId,
      parts: actor.parts.map(part => ({ ...part, partId: crypto.randomUUID() })),
      bones: [{ ...actor.bones![0]!, id: rootId, length: 96 },
        { ...actor.bones![1]!, id: torsoId, partId: undefined, parentBoneId: rootId }],
    }], voiceProfiles: [...source.voiceProfiles, { ...voice, id: voiceId, characterId: targetId }] });
    const staged = applyUniversalMotionRetarget(prepared, 'builtin:walk', { shotId, layerId, startMs: 0, endMs: 1000 }).project;
    const selected = ProjectSchema.parse({ ...staged, shots: staged.shots.map(shot => ({ ...shot,
      timelineEvents: shot.timelineEvents.map(row => row.type === 'character-action' && row.layerId === layerId
        ? { ...row, mask: { properties: ['transform.offsetX'] } } : row),
    })) });
    const sample = (p: Project, boneId: string) => evaluateShotAtTime(p.shots[0]!, 500, p).layers
      .find(row => row.id === layerId)?.characterBonePose?.find(row => row.boneId === boneId)?.values.offsetX;
    expect(sample(selected, pelvis)).toBeCloseTo(75);
    const swapped = replaceCharacterDefinitionInPlace(selected, { shotId, layerId, targetCharacterId: targetId }).project;
    expect(sample(swapped, rootId)).toBeCloseTo(150);
    const returned = replaceCharacterDefinitionInPlace(swapped, { shotId, layerId, targetCharacterId: characterId }).project;
    expect(sample(returned, pelvis)).toBeCloseTo(75);
  });

  it('keeps independent per-axis easing through retarget, placement and reopening', () => {
    const { project, characterId, shotId, layerId, read } = rig();
    const plan = planUniversalMotionRetarget(project, motionId, characterId);
    const sampled = plan.boneTracks.map(track => [track.property, evaluateAnimationTrackAtTime(track, 500)]);
    expect(sampled).toEqual([['transform.offsetX', 0], ['transform.offsetY', 5]]);
    expect(plan.translationBakeSlots).toEqual([]);
    const output = applyUniversalMotionRetarget(project, motionId, { shotId, layerId, startMs: 0 });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(output.project)));
    expect(read(reopened)).toMatchObject({ offsetX: 0, offsetY: 5 });
  });

  it('applies a shared action to an ensemble actor with different proportions and no local action', () => {
    const { project, characterId, shotId, layerId, read } = rig();
    const character = project.characters.find(row => row.id === characterId);
    if (character?.mode !== 'adaptive-parts') throw new Error('Missing target rig.');
    const resized = withBones(project, characterId, character.bones!.map(bone => bone.id === torso ? { ...bone, length: 40 } : bone));
    const registered = saveActionRecipe(resized, { name: '递件', steps: [], ensemble: {
      roles: [{ id: 'sender', label: '递件演员', kind: 'actor' }, { id: 'prop', label: '包裹', kind: 'prop' }],
      markers: [{ id: 'hand-off', label: '交接', offsetMs: 0 }],
      steps: [{ id: crypto.randomUUID(), kind: 'action', slot: 'sender', preferredName: '不同轴的递件动作', offsetMs: 0,
        syncId: 'hand-off', durationMs: 1000 }],
    } });
    const plainActionCount = character.actions?.length ?? 0;
    const result = applyEnsembleRecipe(registered, { shotId, recipeId: registered.actionRecipes!.at(-1)!.id,
      startMs: 0, tempo: 1, strength: 1, spacing: 1, slotBindings: { sender: layerId } });
    expect(result.steps[0]).toMatchObject({ status: 'applied', timeMs: 0 });
    expect(registered.shots[0]?.timelineEvents).toEqual(project.shots[0]?.timelineEvents);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
    const actor = reopened.characters.find(row => row.id === characterId);
    expect(actor?.actions).toHaveLength(plainActionCount + 1);
    const plan = planUniversalMotionRetarget(resized, motionId, characterId);
    const expectedOffset = evaluateAnimationTrackAtTime(plan.boneTracks.find(row => row.property === 'transform.offsetY')!, 500);
    expect(expectedOffset).toBeCloseTo(10);
    expect(read(reopened).offsetY).toBeCloseTo(expectedOffset);
    const longer = ProjectSchema.parse({ ...registered, shots: registered.shots.map(row => ({ ...row, durationMs: 4000 })) });
    const rehearsals = [1.5, 1.5, 1].reduce((working, strength, index) => applyEnsembleRecipe(working, {
      shotId, recipeId: registered.actionRecipes!.at(-1)!.id, startMs: index * 1250, tempo: 1, strength,
      spacing: 1, slotBindings: { sender: layerId },
    }).project, longer);
    expect(rehearsals.characters.find(row => row.id === characterId)?.actions).toHaveLength(plainActionCount + 1);
    const performances = [500, 1750, 3000].map(timeMs => evaluateShotAtTime(rehearsals.shots[0]!, timeMs, rehearsals)
      .layers.find(row => row.id === layerId)?.characterBonePose?.find(pose => pose.boneId === torso)?.values.offsetY);
    expect(performances).toEqual([15, 15, 10]);
  });

  it('keeps the shared action valid when a second director take is reopened', () => {
    const { project, characterId } = rig();
    const propId = crypto.randomUUID();
    const registered = saveActionRecipe(ProjectSchema.parse({ ...project, assets: [...project.assets, {
      id: propId, kind: 'image', name: '道具盒子', width: 80, height: 80, relativePath: 'box.png', mimeType: 'image/png',
      sha256: 'b'.repeat(64), usage: 'uncategorized', keywords: [],
    }] }), { name: '递盒子', steps: [], ensemble: {
      roles: [{ id: 'sender', label: '演员', kind: 'actor' }, { id: 'prop', label: '盒子', kind: 'prop' }],
      markers: [{ id: 'motion', label: '递出', offsetMs: 0 }],
      steps: [{ id: crypto.randomUUID(), kind: 'action', slot: 'sender', preferredName: '不同轴的递件动作', offsetMs: 0,
        syncId: 'motion', durationMs: 1000 }],
    } });
    const script = [
      '镜头：递盒子', '时长：2000ms', '出场：骨树角色', '道具：道具盒子',
      '表演：镜头时间=0ms｜配方｜递盒子｜槽=sender:角色1｜槽=prop:道具1',
    ].join('\n');
    const plan = planScriptPerformance(registered, script, {
      direction: { styleId: 'restrained', alternateStyleId: 'exaggerated', keepTake: true },
    });
    expect(plan.performances.find(row => row.property === 'ensemble-recipe')).toMatchObject({ status: 'ready' });
    const id = plan.createdShotIds[0]!;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.candidateProject)));
    const alternate = directorPreviewProject(reopened, id, 'alternate')!;
    const actor = reopened.characters.find(row => row.id === characterId);
    expect(actor?.actions).toHaveLength(1);
    const offsets = [reopened, alternate].map(take => {
      const shot = take.shots.find(row => row.id === id)!;
      const event = shot.timelineEvents.find(row => row.type === 'character-action');
      expect(event?.actionId).toBe(actor?.actions?.[0]?.id);
      const posed = evaluateShotAtTime(shot, 500, take).layers.find(layer => layer.id === event?.layerId);
      return posed?.characterBonePose?.find(pose => pose.boneId === torso)?.values.offsetY;
    });
    expect(offsets[0]).toBeGreaterThan(0);
    expect(offsets[1]).toBeGreaterThan(offsets[0]!);
  });

  it('does not guess between duplicate slots and keeps a manual target after reopening', () => {
    const { project, characterId, shotId, layerId } = rig();
    const actor = project.characters.find(character => character.id === characterId)!;
    if (actor.mode !== 'adaptive-parts') throw new Error('Missing actor.');
    const duplicate = 'df37e1c2-0000-4000-8000-000000000004';
    const ambiguous = withBones(project, characterId, [
      ...actor.bones!, { ...actor.bones![1]!, id: duplicate, partId: undefined },
    ]);
    const plan = planUniversalMotionRetarget(ambiguous, motionId, characterId);
    expect(plan.ambiguousSlots).toEqual(['torso']);
    expect(plan.boneTracks).toEqual([]);
    const placed = applyUniversalMotionRetarget(ambiguous, motionId, { shotId, layerId, startMs: 0, rules: [{
      sourceSlot: 'torso', targetBoneId: duplicate, mirror: false, amplitudeScale: 1, translationScale: 1,
      translationScaleMode: 'auto-proportion',
    }] });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(placed.project)));
    const saved = planUniversalMotionRetarget(reopened, motionId, characterId);
    expect(saved.matchedSlots).toEqual(['torso']);
    expect(saved.boneTracks.every(track => track.boneId === duplicate)).toBe(true);
  });

  it.each([[0, 'direct'], [63, 'direct'], [64, 'direct'], [63, 'subtree'], [63, 'no descendants']] as const)(
    'preserves distinct placements and target mapping with %i stored actions (%s mask)', (poolSize, mode) => {
    const { project, characterId, shotId, layerId } = rig();
    const source = project.characters.find(item => item.id === characterId);
    if (source?.mode !== 'adaptive-parts') throw new Error('Missing source rig.');
    const targetId = crypto.randomUUID(), profileId = crypto.randomUUID();
    const aliases = new Map(source.parts.map(part => [part.partId, crypto.randomUUID()]));
    const boneIds = new Map(source.bones?.map(bone => [bone.id, crypto.randomUUID()]));
    const profile = project.voiceProfiles.find(row => row.id === source.defaultVoiceProfileId)!;
    const withTarget = ProjectSchema.parse({ ...project, characters: [...project.characters, {
      ...source, id: targetId, name: '不同的演员', defaultVoiceProfileId: profileId,
      parts: source.parts.map(part => ({ ...part, partId: aliases.get(part.partId) })),
      bones: source.bones?.map(bone => ({ ...bone, id: boneIds.get(bone.id),
        parentBoneId: bone.parentBoneId ? boneIds.get(bone.parentBoneId) : null,
        partId: bone.partId ? aliases.get(bone.partId) : undefined })),
    }], voiceProfiles: [...project.voiceProfiles, { ...profile, id: profileId, characterId: targetId }] });
    const manualBone = crypto.randomUUID();
    const target = withTarget.characters.find(row => row.id === targetId)!;
    if (target.mode !== 'adaptive-parts') throw new Error('Missing target rig.');
    const automaticBone = target.bones!.find(row => row.id === boneIds.get(torso))!;
    const branchRoot = crypto.randomUUID();
    const withManual = withBones(withTarget, targetId, [
      ...target.bones!.map(bone => mode === 'direct' || bone.parentBoneId ? bone : { ...bone, parentBoneId: branchRoot }),
      ...(mode === 'direct' ? [] : [{ id: branchRoot, parentBoneId: null, name: '目标总根', restLocal: { x: 0, y: 0, rotationDeg: 0 } }]),
      { ...automaticBone, id: manualBone, parentBoneId: mode === 'direct' ? automaticBone.parentBoneId : branchRoot,
        semanticSlot: undefined, partId: undefined, name: '备用对应骨' }]);
    const targetRule = { sourceSlot: 'torso' as const, targetBoneId: manualBone, mirror: false,
      amplitudeScale: 1, translationScale: 1, translationScaleMode: 'auto-proportion' as const };
    const presetActions = [1, ...(poolSize === 64 ? [0.5] : [])].map(amplitudeScale => {
      const plan = planUniversalMotionRetarget(withManual, motionId, targetId, { rules: [{ ...targetRule, amplitudeScale }] });
      const id = crypto.randomUUID();
      return {
        action: { id, name: `已保存接件 ${amplitudeScale}`, kind: 'layered' as const, tracks: [], boneTracks: plan.boneTracks },
        source: { universalMotionId: motionId, generatedActionId: id, rules: plan.rules,
          rootMotionMode: plan.rootMotionMode, allowExaggeration: false },
      };
    });
    const seeded = poolSize ? ProjectSchema.parse({ ...withManual, characters: withManual.characters.map(row => row.id !== targetId ? row : {
      ...row, actions: [...presetActions.map(item => item.action), ...Array.from({ length: poolSize - presetActions.length }, (_, index) =>
        ({ ...presetActions[0]!.action, id: crypto.randomUUID(), name: `其他动作 ${index}` }))],
      universalMotionMappings: [presetActions[0]!.source], universalMotionActionSources: presetActions.map(item => item.source),
    }) }) : withTarget;
    const first = applyUniversalMotionRetarget(seeded, motionId, { shotId, layerId, startMs: 0, endMs: 1000, weight: 0.8 }).project;
    const both = applyUniversalMotionRetarget(first, motionId, { shotId, layerId, startMs: 1000, endMs: 2000, weight: 0.6,
      rules: [{ sourceSlot: 'torso', targetBoneId: torso, mirror: false, amplitudeScale: 0.5, translationScale: 1,
        translationScaleMode: 'auto-proportion' }] }).project;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify({ ...both, shots: both.shots.map(shot => ({
      ...shot, timelineEvents: shot.timelineEvents.map(event => event.type === 'character-action' && event.layerId === layerId
        ? { ...event, mask: { boneIds: [mode === 'direct' ? torso : pelvis], includeBoneDescendants: mode !== 'no descendants' } } : event),
    })) })));
    const result = replaceCharacterDefinitionInPlace(reopened, { shotId, layerId, targetCharacterId: targetId }).project;
    const placed = result.shots[0]!.timelineEvents.filter(row => row.type === 'character-action');
    expect(placed.map(event => [event.startMs, event.endMs, event.weight])).toEqual([[0, 1000, 0.8], [1000, 2000, 0.6]]);
    const actor = result.characters.find(row => row.id === targetId);
    if (actor?.mode !== 'adaptive-parts') throw new Error('Missing target rig.');
    const finalTrackValues = placed.map(event => {
      const action = actor.actions?.find(row => row.id === event.actionId);
      if (!action || !('kind' in action)) throw new Error('Lost placed action.');
      const y = action.boneTracks?.find(row => row.boneId === (poolSize ? manualBone : boneIds.get(torso)) && row.property === 'transform.offsetY');
      return y && evaluateAnimationTrackAtTime(y, 500);
    });
    expect(finalTrackValues).toEqual([5, 2.5]);
    const mappedBone = poolSize ? manualBone : boneIds.get(torso);
    const root = boneIds.get(pelvis);
    const expectedMask = mode === 'subtree' ? [root, mappedBone] : mode === 'no descendants' ? [root] : [mappedBone];
    expect(placed.map(event => event.mask?.boneIds)).toEqual([expectedMask, expectedMask]);
    const savedMasked = ProjectSchema.parse(JSON.parse(JSON.stringify(result)));
    for (const [index, timeMs] of [500, 1500].entries()) {
      const active = evaluateShotAtTime(savedMasked.shots[0]!, timeMs, savedMasked, { observeActionMix: true })
        .layers.find(layer => layer.id === layerId)!;
      const contribution = expect.objectContaining({
        target: expect.objectContaining({ kind: 'character-bone', boneId: mappedBone }), property: 'transform.offsetY',
        contributors: [expect.objectContaining({ eventId: placed[index]!.id })],
      });
      if (mode === 'no descendants') expect(active.layeredCharacterAction?.channelMix ?? []).not.toContainEqual(contribution);
      else expect(active.layeredCharacterAction?.channelMix).toContainEqual(contribution);
    }
    expect(actor.universalMotionActionSources).toHaveLength(2);
    if (poolSize) {
      expect(actor.actions).toHaveLength(64);
      expect(placed[0]?.actionId).toBe(presetActions[0]?.action.id);
      expect(actor.universalMotionMappings).toEqual([presetActions[0]!.source]);
      const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(result)));
      expect(planUniversalMotionRetarget(saved, motionId, targetId).rules[0]?.targetBoneId).toBe(manualBone);
    }
  });

  it('does not include a different source branch through a structural descendant alias', () => {
    const { project, characterId, shotId, layerId } = rig();
    const left = crypto.randomUUID(), right = crypto.randomUUID(), recipientLeft = crypto.randomUUID();
    const source = project.characters.find(item => item.id === characterId)!;
    if (source.mode !== 'adaptive-parts') throw new Error('Missing source rig.');
    const hand = { length: 12, restLocal: { x: 12, y: 0, rotationDeg: 0 } };
    const withHands = withBones(project, characterId, [...source.bones!,
      { ...hand, id: left, name: '左手', semanticSlot: 'hand.L', parentBoneId: torso },
      { ...hand, id: right, name: '右手', semanticSlot: 'hand.R', parentBoneId: pelvis },
    ]);
    const targetId = crypto.randomUUID(), voiceId = crypto.randomUUID();
    const [newRoot, newTorso] = [crypto.randomUUID(), crypto.randomUUID()];
    const voice = project.voiceProfiles.find(row => row.id === source.defaultVoiceProfileId)!;
    const sourceAction = { id: crypto.randomUUID(), kind: 'layered' as const, tracks: [], name: '左上臂与右手',
      boneTracks: [] };
    const ready = ProjectSchema.parse({ ...withHands, characters: [...withHands.characters, {
      ...source, id: targetId, name: '替补', defaultVoiceProfileId: voiceId,
      parts: source.parts.map(part => ({ ...part, partId: crypto.randomUUID() })),
      bones: [{ ...source.bones![0]!, id: newRoot }, { ...source.bones![1]!, id: newTorso, parentBoneId: newRoot, partId: undefined },
        { ...hand, id: recipientLeft, name: '左手', semanticSlot: 'hand.L', parentBoneId: newRoot }],
    }], voiceProfiles: [...project.voiceProfiles, { ...voice, id: voiceId, characterId: targetId }],
    universalMotions: project.universalMotions?.map(motion => ({ ...motion,
      referenceSkeleton: [...motion.referenceSkeleton, { ...hand, slot: 'hand.R', parentSlot: 'hips' }],
      channels: [
        { ...motion.channels[0]!, property: 'transform.rotationDeg', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
        ] }, { ...motion.channels[1]!, slot: 'hand.R' },
      ],
    })) });
    const rule = { mirror: false, amplitudeScale: 1, translationScale: 1, translationScaleMode: 'auto-proportion' as const };
    const targetPlan = planUniversalMotionRetarget(ready, motionId, targetId, { rules: [
      { ...rule, sourceSlot: 'torso', targetBoneId: newTorso }, { ...rule, sourceSlot: 'hand.R', targetBoneId: recipientLeft },
    ] });
    const placed = applyUniversalMotionRetarget(ready, motionId, { shotId, layerId, startMs: 0, endMs: 1000 }).project;
    const masked = ProjectSchema.parse({ ...placed, characters: placed.characters.map(row => row.id !== targetId ? row : {
      ...row, actions: [{ ...sourceAction, boneTracks: targetPlan.boneTracks }],
      universalMotionMappings: [{ universalMotionId: motionId, generatedActionId: sourceAction.id, rules: targetPlan.rules,
        rootMotionMode: targetPlan.rootMotionMode, allowExaggeration: false }],
    }), shots: placed.shots.map(shot => ({ ...shot, timelineEvents: shot.timelineEvents.map(event =>
      event.type === 'character-action' && event.layerId === layerId ? { ...event, mask: { boneIds: [torso] } } : event),
    })) });
    const result = replaceCharacterDefinitionInPlace(masked, { shotId, layerId, targetCharacterId: targetId }).project;
    const frame = evaluateShotAtTime(result.shots[0]!, 500, result, { observeActionMix: true }).layers.find(row => row.id === layerId)!;
    expect(frame.characterBonePose?.find(row => row.boneId === newTorso)?.values.rotationDeg).toBeCloseTo(10);
    expect(frame.characterBonePose?.find(row => row.boneId === recipientLeft)?.values.offsetY).toBe(0);
    expect(frame.layeredCharacterAction?.channelMix).not.toContainEqual(expect.objectContaining({
      target: expect.objectContaining({ boneId: recipientLeft }),
    }));
  });

  it('keeps selected source axes through a rotated replacement without changing another placement', () => {
    const { project, characterId, shotId, layerId } = rig();
    const source = project.characters.find(item => item.id === characterId);
    if (source?.mode !== 'adaptive-parts') throw new Error('Missing source rig.');
    const [targetId, targetRoot, targetHand, voiceId] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [string, string, string, string];
    const voice = project.voiceProfiles.find(row => row.id === source.defaultVoiceProfileId)!;
    const ready = ProjectSchema.parse({ ...project, characters: [...project.characters, {
      ...source, id: targetId, name: '旋转目标父骨', defaultVoiceProfileId: voiceId,
      parts: source.parts.map(part => ({ ...part, partId: crypto.randomUUID() })),
      bones: [
        { ...source.bones![0]!, id: targetRoot, restLocal: { x: 0, y: 0, rotationDeg: 90 } },
        { ...source.bones![1]!, id: targetHand, parentBoneId: targetRoot, partId: undefined, semanticSlot: undefined },
      ],
    }], voiceProfiles: [...project.voiceProfiles, { ...voice, id: voiceId, characterId: targetId }],
    universalMotions: project.universalMotions?.map(motion => ({ ...motion, channels: motion.channels.map(channel => ({
      ...channel, keys: channel.keys.map(key => ({ ...key, interpolationToNext: 'linear',
        value: channel.property === 'transform.offsetX' ? key.value * 2 : key.value })),
    })) })) });
    const first = applyUniversalMotionRetarget(ready, motionId, { shotId, layerId, startMs: 0, endMs: 1000 }).project;
    const both = applyUniversalMotionRetarget(first, motionId, { shotId, layerId, startMs: 1000, endMs: 2000 }).project;
    const masked = ProjectSchema.parse({ ...both, shots: both.shots.map(shot => ({ ...shot, timelineEvents: shot.timelineEvents.map(event =>
      event.type === 'character-action' && event.startMs === 0 ? { ...event, mask: { boneIds: [pelvis],
        properties: ['transform.offsetY'] } } : event),
    })) });
    const replacement = replaceCharacterDefinitionInPlace(masked, { shotId, layerId, targetCharacterId: targetId,
      targetOverrides: { boneMap: { [pelvis]: targetRoot, [torso]: targetHand } },
    }).project;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(replacement)));
    const sample = (p: Project, time: number, boneId: string) => evaluateShotAtTime(p.shots[0]!, time, p)
      .layers.find(l => l.id === layerId)?.characterBonePose?.find(row => row.boneId === boneId)?.values;
    const chosen = sample(reopened, 500, targetHand)!;
    expect(chosen.offsetX).toBeCloseTo(5);
    expect(chosen.offsetY).toBeCloseTo(0);
    const full = sample(reopened, 1500, targetHand)!;
    expect(full.offsetX).toBeCloseTo(5);
    expect(full.offsetY).toBeCloseTo(-10);
    const returned = replaceCharacterDefinitionInPlace(reopened, { shotId, layerId, targetCharacterId: characterId,
      targetOverrides: { boneMap: { [targetRoot]: pelvis, [targetHand]: torso } },
    }).project;
    const roundTrip = sample(returned, 500, torso)!;
    expect(roundTrip.offsetX).toBeCloseTo(0);
    expect(roundTrip.offsetY).toBeCloseTo(5);
  });

  it('converts a native bone offset into the rotated and shorter target parent frame', () => {
    const { project, characterId, shotId, layerId } = rig();
    const source = project.characters.find(item => item.id === characterId);
    if (source?.mode !== 'adaptive-parts') throw new Error('Missing source rig.');
    const targetId = crypto.randomUUID(), profileId = crypto.randomUUID();
    const aliases = new Map(source.parts.map(part => [part.partId, crypto.randomUUID()]));
    const boneIds = new Map(source.bones?.map(bone => [bone.id, crypto.randomUUID()]));
    const profile = project.voiceProfiles.find(row => row.id === source.defaultVoiceProfileId)!;
    const authored = ProjectSchema.parse({ ...project, characters: [...project.characters, {
      ...source, id: targetId, name: '父骨旋转后的演员', defaultVoiceProfileId: profileId,
      parts: source.parts.map(part => ({ ...part, partId: aliases.get(part.partId) })),
      bones: source.bones?.map(bone => ({ ...bone, id: boneIds.get(bone.id),
        parentBoneId: bone.parentBoneId ? boneIds.get(bone.parentBoneId) : null,
        partId: bone.partId ? aliases.get(bone.partId) : undefined, length: 10,
        restLocal: { ...bone.restLocal, rotationDeg: bone.parentBoneId ? 0 : 90 } })),
    }], voiceProfiles: [...project.voiceProfiles, { ...profile, id: profileId, characterId: targetId }],
    shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id !== layerId ? layer : { ...layer,
      shotMotion: { ...createCharacterPartAnimationClip(project, shotId, layerId), tracks: [{ target: { kind: 'character-bone', layerId, boneId: torso }, property: 'transform.offsetX',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'step' }, { timeMs: 500, value: 10, interpolationToNext: 'linear' }] }] },
    }) })) });
    const result = replaceCharacterDefinitionInPlace(authored, { shotId, layerId, targetCharacterId: targetId });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
    const tracks = reopened.shots[0]!.layers.find(layer => layer.id === layerId)?.shotMotion?.tracks;
    expect(tracks).toMatchObject([{ target: { kind: 'character-bone', boneId: boneIds.get(torso) },
      property: 'transform.offsetY', keys: [{ interpolationToNext: 'step' }, { value: -5 }] }]);
    expect(result.parkedTrackCount).toBe(0);
  });

  it('keeps compatible rotation while omitting only mixed displacement axes unless baking is chosen', () => {
    const { project, characterId, shotId, layerId } = rig();
    const actor = project.characters.find(item => item.id === characterId);
    if (actor?.mode !== 'adaptive-parts') throw new Error('Missing actor');
    const targetId = crypto.randomUUID(), voice = crypto.randomUUID();
    const boneIds = new Map(actor.bones?.map(bone => [bone.id, crypto.randomUUID()]));
    const aliases = new Map(actor.parts.map(part => [part.partId, crypto.randomUUID()]));
    const profile = project.voiceProfiles.find(row => row.id === actor.defaultVoiceProfileId)!;
    const ready = ProjectSchema.parse({ ...project,
      characters: [...project.characters, { ...actor, id: targetId, name: '旋转后的目标骨架', defaultVoiceProfileId: voice,
        parts: actor.parts.map(part => ({ ...part, partId: aliases.get(part.partId) })),
        bones: actor.bones?.map(bone => ({ ...bone, id: boneIds.get(bone.id),
          parentBoneId: bone.parentBoneId ? boneIds.get(bone.parentBoneId) : null, partId: bone.partId ? aliases.get(bone.partId) : undefined,
          restLocal: { ...bone.restLocal, rotationDeg: bone.parentBoneId ? 0 : 45 } })) }],
      voiceProfiles: [...project.voiceProfiles, { ...profile, id: voice, characterId: targetId }],
      universalMotions: project.universalMotions?.map(motion => ({ ...motion, channels: [...motion.channels,
        { slot: 'torso', property: 'transform.rotationDeg', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
        ] },
      ] })) });
    const placed = applyUniversalMotionRetarget(ready, motionId, { shotId, layerId, startMs: 125, endMs: 1125 }).project;
    const input = { shotId, layerId, targetCharacterId: targetId };
    expect(previewCharacterReplacementMotion(placed, input)).toMatchObject([
      { kind: 'action', startMs: 125, endMs: 1125, canBake: true, baked: false },
    ]);
    const native = ProjectSchema.parse({ ...ready, shots: ready.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id !== layerId ? layer : { ...layer,
        shotMotion: { ...createCharacterPartAnimationClip(ready, shotId, layerId), tracks: [
          { target: { kind: 'character-bone', layerId, boneId: torso }, property: 'transform.offsetX',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'step' }, { timeMs: 1000, value: 10, interpolationToNext: 'linear' }] },
          { target: { kind: 'character-bone', layerId, boneId: torso }, property: 'transform.offsetY',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 10, interpolationToNext: 'linear' }] },
          { target: { kind: 'character-bone', layerId, boneId: torso }, property: 'transform.rotationDeg',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 20, interpolationToNext: 'linear' }] },
        ] },
      }),
    })) });
    expect(previewCharacterReplacementMotion(native, input)).toMatchObject([
      { kind: 'native', boneId: boneIds.get(torso), startMs: 0, endMs: 1000, canBake: true, baked: false },
    ]);
    const withoutBake = replaceCharacterDefinitionInPlace(native, input);
    expect(withoutBake.parkedTrackCount).toBe(2);
    expect(withoutBake.project.shots[0]!.layers.find(layer => layer.id === layerId)?.shotMotion?.tracks.map(track => track.property))
      .toEqual(['transform.rotationDeg']);
    const withBake = replaceCharacterDefinitionInPlace(native, { ...input, targetOverrides: { bakeMixedAxes: true } });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(withBake.project)));
    const sample = evaluateShotAtTime(reopened.shots[0]!, 500, reopened).layers.find(layer => layer.id === layerId)!;
    const translation = sample.animationValues?.filter(row => row.target.kind === 'character-bone' &&
      row.target.boneId === boneIds.get(torso) && row.property.startsWith('transform.offset')) ?? [];
    expect(translation).toHaveLength(2);
    for (const row of translation) expect(row.value).toBeCloseTo(5 / Math.sqrt(2), 5);
    function replace(bakeMixedAxes: boolean) {
      const result = replaceCharacterDefinitionInPlace(placed, { shotId, layerId, targetCharacterId: targetId, targetOverrides: { bakeMixedAxes } });
      expect(result.mixedAxisSegments).toMatchObject([{ startMs: 125, endMs: 1125, slots: ['torso'], baked: bakeMixedAxes }]);
      const event = result.project.shots[0]!.timelineEvents.find(row => row.type === 'character-action');
      if (!event || event.type !== 'character-action') throw new Error('The rest of the action should still play.');
      const action = result.project.characters.find(item => item.id === targetId)?.actions?.find(row => row.id === event.actionId);
      if (!action || !('kind' in action)) throw new Error('Missing converted action.');
      return action.boneTracks!;
    }
    expect(replace(false).map(row => row.property)).toEqual(['transform.rotationDeg']);
    const baked = replace(true);
    expect(baked.map(row => row.property)).toEqual(['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg']);
    expect(evaluateAnimationTrackAtTime(baked[0]!, 500)).toBeCloseTo(5 / Math.sqrt(2), 3);
  });

  it('flags combined easing after a rotation and preserves the explicit interval bake', () => {
    const { project, characterId, shotId, layerId, read } = rig(45);
    const plan = planUniversalMotionRetarget(project, motionId, characterId);
    expect(plan.translationBakeSlots).toEqual(['torso']);
    const output = applyUniversalMotionRetarget(project, motionId, { shotId, layerId, startMs: 0, endMs: 1000,
      bakeToKeyframes: true });
    const value = read(output.project);
    expect(value.offsetX).toBeCloseTo(5 / Math.sqrt(2), 3);
    expect(value.offsetY).toBeCloseTo(5 / Math.sqrt(2), 3);
    expect(output.project.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
  });
});
