import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  ProjectSchema,
  characterBoneMotionMappingWarnings,
  evaluateShotAtTime,
  evaluateCharacterBonePose,
  planMappedCharacterBoneMotion,
  planMappedCharacterMotion,
  suggestCharacterBoneMotionMapping,
  type CharacterBoneMotionMappingRule,
  type CharacterMotionMappingRule,
  type AnimationProperty,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { evaluateAnimationTrackAtTime } from '../../src/domain/evaluate-animation-core';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import {
  ACTION, SOURCE_ARM, SOURCE_FORE, SOURCE_ROOT, TARGET_ARM, TARGET_FORE, TARGET_MIRROR_ARM,
  TARGET_ROOT, adaptive, retargetRig, type RetargetRig,
} from '../helpers/characterBoneRetargetFixtures';
import { IDS } from './domain/testProject';

function targetBoneTrack(
  project: Project,
  targetId: string,
  actionId: string,
  boneId: string,
  property: string,
) {
  return adaptive(project, targetId).actions!
    .find((candidate): candidate is LayeredCharacterAction =>
      'kind' in candidate && candidate.id === actionId)!
    .boneTracks!.find((track) => track.boneId === boneId && track.property === property);
}

function targetBoneRotation(project: Project, layerId: string, boneId: string, timeMs: number): number {
  const evaluated = evaluateShotAtTime(project.shots[0]!, timeMs, project)
    .layers.find((layer) => layer.id === layerId)!;
  const pose = evaluated.characterBonePose?.find((entry) => entry.boneId === boneId);
  if (!pose) return Number.NaN;
  return Math.atan2(pose.delta.b, pose.delta.a) * 180 / Math.PI;
}

function rule(overrides: Partial<CharacterBoneMotionMappingRule> = {}): CharacterBoneMotionMappingRule {
  return {
    sourceBoneId: SOURCE_ARM,
    targetBoneId: TARGET_ARM,
    mirror: false,
    translationScale: 1,
    translationScaleMode: 'auto-proportion',
    properties: ['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg', 'transform.scaleX', 'transform.scaleY'],
    ...overrides,
  };
}

describe('cross-skeleton Bone retarget (#1535)', () => {
  it('suggests the semantic Bone pairing and records why each pair exists', () => {
    const rig = retargetRig();
    const suggestion = suggestCharacterBoneMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.sourceAction, adaptive(rig.project, rig.targetId),
    );
    expect(suggestion.rules).toHaveLength(2);
    expect(suggestion.rules[0]).toMatchObject({
      sourceBoneId: SOURCE_ARM,
      targetBoneId: TARGET_ARM,
      semanticRole: 'upperArm.L',
      translationScaleMode: 'auto-proportion',
    });
    expect(suggestion.rules[1]).toMatchObject({
      sourceBoneId: SOURCE_FORE,
      targetBoneId: TARGET_FORE,
      semanticRole: 'lowerArm.L',
    });
    expect(suggestion.ambiguousSlots).toEqual([]);
    // Mirroring pairs the opposite side without touching the source.
    const mirrored = suggestCharacterBoneMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.sourceAction, adaptive(rig.project, rig.targetId),
      { mirror: true },
    );
    expect(mirrored.rules[0]).toMatchObject({ targetBoneId: TARGET_MIRROR_ARM, mirror: true });
    // The target has no right forearm, so that pair stays unselected.
    expect(mirrored.rules[1]?.targetBoneId).toBeUndefined();
  });

  it('transfers the relative rotation and converts the translation through both rest parents', () => {
    const rig = retargetRig();
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule(), rule({ sourceBoneId: SOURCE_FORE, targetBoneId: TARGET_FORE })],
      },
      () => '79000000-0000-4000-8000-0000000000f1',
    );
    expect(planned.missingSourceBoneIds).toEqual([]);
    // The forearm pair keeps its own relative rotation on the longer target.
    expect(targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_FORE, 'transform.rotationDeg')!
      .keys.map((key) => key.value + 0)).toEqual([0, 30]);
    const rotation = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_ARM, 'transform.rotationDeg')!;
    expect(rotation.keys.map((key) => key.value + 0)).toEqual([0, 60]);
    // Source parent rests at +90°, so a +10 X offset travels along world +Y; the
    // target parent rests at 0° and the target Bone is twice as long.
    const offsetX = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_ARM, 'transform.offsetX')!;
    const offsetY = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_ARM, 'transform.offsetY')!;
    expect(offsetX.keys.at(-1)!.value).toBeCloseTo(0, 6);
    expect(offsetY.keys.at(-1)!.value).toBeCloseTo(20, 6);
    // The retargeted action plays through the formal FK on the target Layer.
    expect(targetBoneRotation(planned.project, rig.targetLayerId, TARGET_ARM, 500)).toBeCloseTo(30, 3);
    // The source definition and its action are untouched.
    expect(adaptive(planned.project, rig.sourceId).actions![0]).toEqual(rig.sourceAction);
  });

  it('mirrors the rotation sign and keeps the mirrored side addressable', () => {
    const rig = retargetRig();
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule({ targetBoneId: TARGET_MIRROR_ARM, mirror: true })],
      },
      () => '79000000-0000-4000-8000-0000000000f2',
    );
    const rotation = targetBoneTrack(
      planned.project, rig.targetId, planned.actionId, TARGET_MIRROR_ARM, 'transform.rotationDeg',
    )!;
    expect(rotation.keys.map((key) => key.value + 0)).toEqual([0, -60]);
    expect(targetBoneRotation(planned.project, rig.targetLayerId, TARGET_MIRROR_ARM, 500))
      .toBeCloseTo(-30, 3);
  });

  it('reports missing, duplicated and mistyped Bones without blocking the valid pairs', () => {
    const rig = retargetRig();
    const source = adaptive(rig.project, rig.sourceId);
    const target = adaptive(rig.project, rig.targetId);
    // An unmapped Bone is not a warning; it is reported as a skipped source.
    expect(characterBoneMotionMappingWarnings(source, target, [
      rule({ targetBoneId: undefined }),
    ])).toEqual([]);
    // A target Bone that no longer exists is reported.
    const missing = characterBoneMotionMappingWarnings(source, target, [
      rule({ targetBoneId: '79000000-0000-4000-8000-00000000dead' }),
    ]);
    expect(missing).toHaveLength(1);
    expect(missing[0]!.reason).toContain('目标角色已没有该骨骼');
    // Duplicate target and cross-semantic pairing are reported.
    const withDuplicate = characterBoneMotionMappingWarnings(source, target, [
      rule(),
      rule({ sourceBoneId: TARGET_ROOT, targetBoneId: TARGET_ARM }),
    ]);
    expect(withDuplicate.length).toBeGreaterThan(0);
    // An unmapped Bone keeps the target pose and is reported as missing while
    // the mapped pair still lands.
    const partial = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule(), rule({ sourceBoneId: SOURCE_FORE, targetBoneId: undefined })],
      },
      () => '79000000-0000-4000-8000-0000000000f3',
    );
    expect(partial.missingSourceBoneIds).toEqual([SOURCE_FORE]);
    expect(targetBoneTrack(partial.project, rig.targetId, partial.actionId, TARGET_ARM, 'transform.rotationDeg'))
      .toBeDefined();
    // A plan with no target at all is refused before writing anything.
    expect(() => planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule({ targetBoneId: undefined })],
      },
    )).toThrow(/至少一根骨骼/);
  });

  it('reuses a saved mapping and keeps the target action editable afterwards', () => {
    const rig = retargetRig();
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      { sourceCharacterId: rig.sourceId, sourceActionId: ACTION, boneRules: [rule()] },
      () => '79000000-0000-4000-8000-0000000000f4',
    );
    // The mapping is persisted on the target with its Bone rules.
    const saved = adaptive(planned.project, rig.targetId).motionMappings!;
    expect(saved).toHaveLength(1);
    expect(saved[0]!.boneRules?.[0]).toMatchObject({ sourceBoneId: SOURCE_ARM, targetBoneId: TARGET_ARM });
    // Re-planning with the saved rules reuses the same action (#1539 R05).
    const again = planMappedCharacterBoneMotion(
      planned.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: saved[0]!.sourceCharacterId,
        sourceActionId: saved[0]!.sourceActionId,
        boneRules: saved[0]!.boneRules!,
      },
      () => '79000000-0000-4000-8000-0000000000f5',
    );
    expect(again.actionId).toBe(planned.actionId);
    expect(adaptive(again.project, rig.targetId).actions!.length)
      .toBe(adaptive(planned.project, rig.targetId).actions!.length);
    // The generated action is an ordinary editable layered action.
    const generated = adaptive(again.project, rig.targetId).actions!
      .find((candidate): candidate is LayeredCharacterAction =>
        'kind' in candidate && candidate.id === again.actionId)!;
    expect(generated.boneTracks!.every((track) => track.keys[0]!.timeMs === 0)).toBe(true);
    // A JSON round trip keeps everything.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(again.project)));
    expect(targetBoneRotation(reopened, rig.targetLayerId, TARGET_ARM, 500)).toBeCloseTo(30, 3);
  });

  it('keeps a part-only saved mapping valid without bone rules', () => {
    const rig = retargetRig();
    const partOnly = adaptive(rig.project, rig.targetId).motionMappings ?? [];
    expect(partOnly).toEqual([]);
    const parsed = ProjectSchema.parse({
      ...rig.project,
      characters: rig.project.characters.map((entry) => entry.id !== rig.targetId ? entry : {
        ...entry,
        motionMappings: [{
          sourceCharacterId: rig.sourceId,
          sourceActionId: ACTION,
          generatedActionId: '79000000-0000-4000-8000-0000000000f6',
          rules: [{
            sourcePartId: '79000000-0000-4000-8000-000000000021',
            mirror: false,
            translationScale: 1,
            pivotOffset: { x: 0, y: 0 },
            properties: ['transform.rotationDeg'],
          }],
        }],
      }),
    });
    const saved = adaptive(parsed, rig.targetId).motionMappings![0]!;
    expect(saved.boneRules).toBeUndefined();
    expect(saved.rules).toHaveLength(1);
  });
});

describe('formal Bone retarget transactions (#1539 R04–R07)', () => {
  const TARGET_DUPLICATE_ARM = '79000000-0000-4000-8000-000000000014';

  function rotateRoot(project: Project, characterId: string, rootId: string, deg: number): Project {
    return ProjectSchema.parse({
      ...project,
      characters: project.characters.map((entry) => entry.id !== characterId ? entry : {
        ...entry,
        bones: (entry.mode === 'adaptive-parts' ? entry.bones ?? [] : []).map((bone) =>
          bone.id === rootId ? { ...bone, restLocal: { ...bone.restLocal, rotationDeg: deg } } : bone),
      } as typeof entry),
    });
  }

  function withRotatedRoots(rig: RetargetRig, sourceRootDeg: number, targetRootDeg: number): Project {
    const source = rotateRoot(rig.project, rig.sourceId, SOURCE_ROOT, sourceRootDeg);
    return rotateRoot(source, rig.targetId, TARGET_ROOT, targetRootDeg);
  }

  /** The same rig with one Part track on the source action (a mixed action). */
  function withMixedPartTrack(rig: RetargetRig): {
    rig: RetargetRig;
    partRules: CharacterMotionMappingRule[];
  } {
    const sourcePartId = adaptive(rig.project, rig.sourceId).parts[0]!.partId;
    const targetPartId = adaptive(rig.project, rig.targetId).parts[0]!.partId;
    const sourceAction: LayeredCharacterAction = {
      ...rig.sourceAction,
      tracks: [{
        partId: sourcePartId,
        property: 'transform.rotationDeg',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: timeMs === 0 ? 0 : 25, interpolationToNext: 'linear' as const,
        })),
      }],
    };
    const project = ProjectSchema.parse({
      ...rig.project,
      characters: rig.project.characters.map((entry) => entry.id !== rig.sourceId ? entry : {
        ...entry, actions: [sourceAction],
      }),
    });
    return {
      rig: { ...rig, project, sourceAction },
      partRules: [{
        sourcePartId,
        targetPartId,
        mirror: false,
        translationScale: 1,
        pivotOffset: { x: 0, y: 0 },
        properties: ['transform.rotationDeg'],
      }],
    };
  }

  it.each(['part-first', 'bone-first'] as const)('preserves both halves through %s saves, updates and reopen (#1541 R02)', (order) => {
    const { rig, partRules } = withMixedPartTrack(retargetRig());
    const input = { sourceCharacterId: rig.sourceId, sourceActionId: ACTION };
    const boneRules = [rule()];
    const part = (project: Project, scale = 1) => planMappedCharacterMotion(project, IDS.shot, rig.targetLayerId, 0,
      { ...input, rules: partRules.map(entry => ({ ...entry, translationScale: scale })) }).project;
    const bone = (project: Project) => planMappedCharacterBoneMotion(project, IDS.shot, rig.targetLayerId, 0, 1,
      { ...input, boneRules }).project;
    let next = order === 'part-first' ? bone(part(rig.project)) : part(bone(rig.project));
    for (const save of [part, bone, part, bone]) {
      next = ProjectSchema.parse(JSON.parse(JSON.stringify(save(next))));
      const target = adaptive(next, rig.targetId);
      expect(target.motionMappings).toHaveLength(1);
      const mapping = target.motionMappings![0]!;
      expect(mapping.rules).toEqual(partRules);
      expect(mapping.boneRules).toEqual(boneRules);
      const generated = target.actions!.find(action => action.id === mapping.generatedActionId) as LayeredCharacterAction;
      expect(generated.tracks).toHaveLength(1);
      expect(generated.boneTracks).toHaveLength(3);
      expect(new Set(generated.boneTracks!.map(track => `${track.boneId}:${track.property}`)).size).toBe(3);
    }
    const count = adaptive(next, rig.targetId).actions!.length;
    expect(adaptive(part(next), rig.targetId).actions).toHaveLength(count);
    expect(adaptive(bone(next), rig.targetId).actions).toHaveLength(count);
    expect(adaptive(next, rig.sourceId)).toEqual(adaptive(rig.project, rig.sourceId));
    // Updating Part motion preserves the Bone half while creating the revised action.
    const changed = part(next, 2);
    const target = adaptive(changed, rig.targetId);
    const generated = target.actions!.find(action => action.id === target.motionMappings![0]!.generatedActionId) as LayeredCharacterAction;
    expect(generated.boneTracks).toHaveLength(3);
  });

  it.each([[true, true], [false, false], [true, false], [false, true]])(
    'uses FK parent frames and selected source components (source=%s, target=%s, #1541 R03/R07)', (sourceInherits, targetInherits) => {
    const rig = retargetRig();
    const sourceAction = { ...rig.sourceAction, boneTracks: rig.sourceAction.boneTracks!.map(track => ({
      ...track, keys: track.keys.map(key => ({ ...key,
        value: key.timeMs === 0 ? 0 : track.property === 'transform.offsetY' ? 7 : key.value,
      })),
    })) };
    const project = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(character =>
      character.mode !== 'adaptive-parts' ? character : { ...character,
        ...(character.id === rig.sourceId ? { actions: [sourceAction] } : {}),
        bones: character.bones?.map(bone => bone.id === SOURCE_ARM || bone.id === TARGET_ARM
          ? { ...bone, inheritRotation: bone.id === SOURCE_ARM ? sourceInherits : targetInherits } : bone.id === TARGET_ROOT
            ? { ...bone, restLocal: { ...bone.restLocal, rotationDeg: -30 } } : bone),
      }) });
    for (const properties of [ ['transform.offsetX'], ['transform.offsetY'], ['transform.offsetX', 'transform.offsetY'] ] as AnimationProperty[][]) {
      for (const mirror of [false, true]) {
        const mapped = planMappedCharacterBoneMotion(project, IDS.shot, rig.targetLayerId, 0, 1, {
          sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
          boneRules: [rule({ properties, mirror, translationScaleMode: 'explicit', translationScale: 3 })],
        });
        const x = properties.includes('transform.offsetX') ? 5 : 0;
        const y = properties.includes('transform.offsetY') ? 3.5 : 0;
        const fk = (characterId: string, boneId: string, dx: number, dy: number) => {
          const pose = evaluateCharacterBonePose({ character: adaptive(project, characterId), values: [
            { target: { kind: 'character-bone', layerId: rig.targetLayerId, boneId }, property: 'transform.offsetX', value: dx },
            { target: { kind: 'character-bone', layerId: rig.targetLayerId, boneId }, property: 'transform.offsetY', value: dy },
          ] }).get(boneId)!;
          return { x: pose.world.tx - pose.restWorld.tx, y: pose.world.ty - pose.restWorld.ty };
        };
        const expected = fk(rig.sourceId, SOURCE_ARM, x, y);
        const expectedAxes = properties.length === 2 || targetInherits
          ? ['transform.offsetX', 'transform.offsetY']
          : sourceInherits
            ? [properties[0] === 'transform.offsetX' ? 'transform.offsetY' : 'transform.offsetX']
            : properties;
        const offsets = ['transform.offsetX', 'transform.offsetY'].map(property =>
          targetBoneTrack(mapped.project, rig.targetId, mapped.actionId, TARGET_ARM, property));
        expect(offsets.flatMap(track => track ? [track.property] : [])).toEqual(expectedAxes);
        const offset = (property: string) => (offsets.find(track => track?.property === property)?.keys.at(-1)?.value ?? 0) / 2;
        const actual = fk(rig.targetId, TARGET_ARM, offset('transform.offsetX'), offset('transform.offsetY'));
        expect(actual.x).toBeCloseTo(expected.x * 3 * (mirror ? -1 : 1), 6);
        expect(actual.y).toBeCloseTo(expected.y * 3, 6);
        // The generated action also evaluates in the formal Shot path.
        const evaluated = evaluateShotAtTime(mapped.project.shots[0]!, 500, mapped.project).layers.find(layer => layer.id === rig.targetLayerId)!;
        const formal = evaluated.characterBonePose!.find(pose => pose.boneId === TARGET_ARM)!;
        expect(formal.world.tx - formal.restWorld.tx).toBeCloseTo(actual.x, 6);
        expect(formal.world.ty - formal.restWorld.ty).toBeCloseTo(actual.y, 6);
      }
    }
  });

  it.each(['aligned', 'mixed', 'shared-cubic', 'single', 'swapped'] as const)(
    'preserves formal displacement at source frames with %s axes (#1569 F02)', scenario => {
      const rig = retargetRig();
      const x = 'transform.offsetX';
      const y = 'transform.offsetY';
      const sourceAngle = scenario === 'aligned' ? 0 : scenario === 'swapped' ? 90 : 35;
      const mirror = scenario !== 'aligned';
      const scale = mirror ? 2 : 1;
      const sourceAction: LayeredCharacterAction = { ...rig.sourceAction, boneTracks: [
        { boneId: SOURCE_ARM, property: x, keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'step' },
          { timeMs: 1000, value: 10, interpolationToNext: 'linear' },
          { timeMs: 1500, value: 18, interpolationToNext: 'linear' },
        ] },
        { boneId: SOURCE_ARM, property: y, keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear',
            ...(mirror ? { curveToNext: { bezier: { x1: 0.4, y1: 0, x2: 0.8, y2: 0.3 } } } : {}) },
          { timeMs: mirror ? 750 : 1000, value: 10,
            interpolationToNext: scenario === 'mixed' ? 'ease-in-out' : 'ease-out' },
          { timeMs: 1500, value: 20, interpolationToNext: 'linear' },
        ] },
      ] };
      const rotated = withRotatedRoots(rig, sourceAngle, 0);
      const project = ProjectSchema.parse({ ...rotated, characters: rotated.characters.map(character =>
        character.id === rig.sourceId ? { ...character, actions: [sourceAction] } : character) });
      const properties: AnimationProperty[] = scenario === 'single' || scenario === 'swapped' ? [y] : [x, y];
      const mapped = planMappedCharacterBoneMotion(project, IDS.shot, rig.targetLayerId, 0, 1, {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule({ properties, mirror, translationScaleMode: 'explicit', translationScale: scale })],
      });
      expect(mapped.endMs).toBe(1500);
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(mapped.project)));
      const xTrack = targetBoneTrack(reopened, rig.targetId, mapped.actionId, TARGET_ARM, x);
      const yTrack = targetBoneTrack(reopened, rig.targetId, mapped.actionId, TARGET_ARM, y);
      const shape = (keys: NonNullable<typeof xTrack>['keys']) => keys.map(
        ({ timeMs, interpolationToNext, curveToNext }) => ({ timeMs, interpolationToNext, curveToNext }),
      );
      if (scenario === 'aligned') {
        expect(xTrack?.keys).toEqual(sourceAction.boneTracks![0]!.keys);
        expect(yTrack?.keys).toEqual(sourceAction.boneTracks![1]!.keys);
      } else if (scenario === 'single' || scenario === 'swapped') {
        expect(shape(xTrack!.keys)).toEqual(shape(sourceAction.boneTracks![1]!.keys));
        if (scenario === 'single') expect(shape(yTrack!.keys)).toEqual(shape(xTrack!.keys));
        else expect(yTrack).toBeUndefined();
      } else {
        // The first interval only has Y motion. Keep its custom curve intact.
        expect(xTrack?.keys[0]?.curveToNext).toEqual(sourceAction.boneTracks![1]!.keys[0]!.curveToNext);
        expect(xTrack?.keys[1]?.timeMs).toBe(750);
        expect(yTrack?.keys.filter(key => key.timeMs > 1000 && key.timeMs < 1500))
          .toHaveLength(scenario === 'mixed' ? 11 : 0);
        if (scenario === 'shared-cubic') {
          expect(yTrack?.keys.find(key => key.timeMs === 1000)?.curveToNext?.bezier).toBeDefined();
        }
      }
      const sampleTimes = Array.from({ length: 36 }, (_, frame) => frameTimeMs(frame));
      if (scenario === 'aligned') sampleTimes.push(999, 1001);
      for (const timeMs of sampleTimes) {
        const expected = evaluateCharacterBonePose({ character: adaptive(project, rig.sourceId),
          values: sourceAction.boneTracks!.filter(track => properties.includes(track.property)).map(track => ({
            target: { kind: 'character-bone', layerId: rig.targetLayerId, boneId: SOURCE_ARM },
            property: track.property, value: evaluateAnimationTrackAtTime(track, timeMs),
          })),
        }).get(SOURCE_ARM)!;
        const actual = evaluateShotAtTime(reopened.shots[0]!, timeMs, reopened).layers
          .find(layer => layer.id === rig.targetLayerId)!.characterBonePose!.find(pose => pose.boneId === TARGET_ARM)!;
        expect(actual.world.tx - actual.restWorld.tx).toBeCloseTo(
          (expected.world.tx - expected.restWorld.tx) * scale * (mirror ? -1 : 1), 5);
        expect(actual.world.ty - actual.restWorld.ty).toBeCloseTo(
          (expected.world.ty - expected.restWorld.ty) * scale, 5);
        if (scenario === 'aligned' && timeMs === 500) {
          expect(actual.values.offsetX).toBe(0);
          expect(actual.values.offsetY).toBe(5);
        }
      }
      expect(adaptive(reopened, rig.sourceId)).toEqual(adaptive(project, rig.sourceId));
    },
  );

  it('sizes the formal event from the mapped content and clamps it to the Shot', () => {
    const rig = retargetRig();
    const shotDuration = rig.project.shots.find(({ id }) => id === IDS.shot)!.durationMs;
    // A 1 ms request is only the insertion point; the action is 1000 ms long.
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 500, 501,
      { sourceCharacterId: rig.sourceId, sourceActionId: ACTION, boneRules: [rule()] },
      () => '79000000-0000-4000-8000-0000000000f6',
    );
    expect(planned.startMs).toBe(500);
    expect(planned.endMs).toBe(1500);
    const event = planned.project.shots.find(({ id }) => id === IDS.shot)!.timelineEvents
      .find((candidate) => candidate.type === 'character-action' && candidate.layerId === rig.targetLayerId)!;
    expect([event.startMs, event.endMs]).toEqual([500, 1500]);
    // The preview samples the middle of the real segment and really plays.
    const previewTime = Math.floor((planned.startMs + planned.endMs) / 2);
    expect(Math.abs(targetBoneRotation(planned.project, rig.targetLayerId, TARGET_ARM, previewTime)))
      .toBeGreaterThan(5);

    // A tail insertion is trimmed by the Shot instead of failing the write.
    const tailStart = shotDuration - 200;
    const tail = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, tailStart, tailStart + 1,
      { sourceCharacterId: rig.sourceId, sourceActionId: ACTION, boneRules: [rule()] },
      () => '79000000-0000-4000-8000-0000000000f7',
    );
    expect(tail.endMs).toBe(shotDuration);
    expect(tail.endMs - tail.startMs).toBeLessThan(1000);
  });

  it('stores a pure-Bone mapping without faking a Part identity and keeps a mixed one whole', () => {
    const rig = retargetRig();
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      { sourceCharacterId: rig.sourceId, sourceActionId: ACTION, boneRules: [rule()] },
      () => '79000000-0000-4000-8000-0000000000f8',
    );
    const saved = adaptive(planned.project, rig.targetId).motionMappings![0]!;
    // No Bone id is ever written as `sourcePartId`.
    expect(saved.rules).toEqual([]);
    expect(saved.boneRules?.[0]).toMatchObject({ sourceBoneId: SOURCE_ARM, targetBoneId: TARGET_ARM });
    expect(planned.warnings.some((warning) => warning.reason.includes('部件轨道'))).toBe(false);

    // A mixed action: save the Part half first, then the Bone half, and confirm
    // both rule kinds and both track kinds survive.
    const { rig: mixed, partRules } = withMixedPartTrack(rig);
    const partPlan = planMappedCharacterMotion(
      mixed.project, IDS.shot, mixed.targetLayerId, 0,
      { sourceCharacterId: mixed.sourceId, sourceActionId: ACTION, rules: partRules },
      () => '79000000-0000-4000-8000-0000000000f9',
    );
    const bonePlan = planMappedCharacterBoneMotion(
      partPlan.project, IDS.shot, mixed.targetLayerId, 0, 1000,
      { sourceCharacterId: mixed.sourceId, sourceActionId: ACTION, boneRules: [rule()] },
      () => '79000000-0000-4000-8000-0000000000fa',
    );
    const mixedSaved = adaptive(bonePlan.project, mixed.targetId).motionMappings!
      .find((entry) => entry.sourceActionId === ACTION)!;
    expect(mixedSaved.rules.length).toBeGreaterThan(0);
    expect(mixedSaved.boneRules).toHaveLength(1);
    const generated = adaptive(bonePlan.project, mixed.targetId).actions!
      .find((candidate): candidate is LayeredCharacterAction =>
        'kind' in candidate && candidate.id === bonePlan.actionId)!;
    expect(generated.tracks.length).toBeGreaterThan(0);
    expect(generated.boneTracks?.length).toBeGreaterThan(0);
    // Re-saving the Bone half keeps the same Part rules instead of dropping them.
    const resaved = planMappedCharacterBoneMotion(
      bonePlan.project, IDS.shot, mixed.targetLayerId, 0, 1000,
      { sourceCharacterId: mixed.sourceId, sourceActionId: ACTION, boneRules: [rule({ mirror: true })] },
      () => '79000000-0000-4000-8000-0000000000fb',
    );
    const resavedMapping = adaptive(resaved.project, mixed.targetId).motionMappings!
      .find((entry) => entry.sourceActionId === ACTION)!;
    expect(resavedMapping.rules).toEqual(mixedSaved.rules);
  });

  it('mirrors a displacement in Character space before entering the target parent', () => {
    const rig = retargetRig();
    // Source parent axis-aligned, target parent rotated 90°: the only correct
    // result is the Character-space mirror expressed in the rotated parent.
    const project = withRotatedRoots(rig, 0, 90);
    const planned = planMappedCharacterBoneMotion(
      project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule({ targetBoneId: TARGET_MIRROR_ARM, mirror: true })],
      },
      () => '79000000-0000-4000-8000-0000000000fc',
    );
    const offsetX = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_MIRROR_ARM, 'transform.offsetX');
    const offsetY = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_MIRROR_ARM, 'transform.offsetY');
    // Source +10 along X is mirrored to -10 in Character space and scaled by the
    // auto proportion (target Bone is twice as long); the target parent rotates
    // +90°, so the result is +20 along its own Y.
    expect(offsetX!.keys.at(-1)!.value).toBeCloseTo(0, 6);
    expect(offsetY!.keys.at(-1)!.value).toBeCloseTo(20, 6);
    // Negating X after the conversion would have produced the opposite sign.
    expect(offsetY!.keys.at(-1)!.value).toBeGreaterThan(0);
  });

  it('leaves duplicated semantic Bone slots unpaired for manual confirmation', () => {
    const rig = retargetRig();
    let project = new CharacterBoneService({ createId: () => TARGET_DUPLICATE_ARM }).createBone(
      rig.project, rig.targetId, {
        parentBoneId: TARGET_ROOT, name: 'upperArm.L', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 100,
      },
    );
    const suggestion = suggestCharacterBoneMotionMapping(
      adaptive(project, rig.sourceId), rig.sourceAction, adaptive(project, rig.targetId),
    );
    const arm = suggestion.rules.find((entry) => entry.sourceBoneId === SOURCE_ARM)!;
    // A duplicated target slot is not claimed by array order.
    expect(arm.targetBoneId).toBeUndefined();
    expect(suggestion.ambiguousSlots).toContain('upperArm.L');
    // An unambiguous pair still completes.
    expect(suggestion.rules.find((entry) => entry.sourceBoneId === SOURCE_FORE)?.targetBoneId)
      .toBe(TARGET_FORE);

    // A duplicated SOURCE slot is the same class of ambiguity.
    project = new CharacterBoneService({ createId: () => '79000000-0000-4000-8000-000000000015' }).createBone(
      project, rig.sourceId, {
        parentBoneId: SOURCE_ROOT, name: 'upperArm.L', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 50,
      },
    );
    const duplicatedSource = suggestCharacterBoneMotionMapping(
      adaptive(project, rig.sourceId),
      {
        ...rig.sourceAction,
        boneTracks: [
          ...(rig.sourceAction.boneTracks ?? []),
          {
            boneId: '79000000-0000-4000-8000-000000000015',
            property: 'transform.rotationDeg' as const,
            keys: [0, 1000].map((timeMs) => ({
              timeMs, value: timeMs === 0 ? 0 : 20, interpolationToNext: 'linear' as const,
            })),
          },
        ],
      },
      adaptive(project, rig.targetId),
    );
    expect(duplicatedSource.rules.every((entry) =>
      entry.semanticRole !== 'upperArm.L' || entry.targetBoneId === undefined)).toBe(true);
    expect(duplicatedSource.ambiguousSlots).toContain('upperArm.L');
  });
});
