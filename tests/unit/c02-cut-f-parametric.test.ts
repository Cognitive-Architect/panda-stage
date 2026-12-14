import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  applyBatchKeyframeValueEdit,
  bakeControllerRangeToKeyframes,
  createControllerFromBodyPoses,
  evaluateShotAtTime,
  listCompatibleBuiltinControllers,
  setLayerControllerKey,
  setLayerControllerValue,
  upsertCharacterController,
} from '../../src/domain';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { buildProject } from './domain/testProject';

const BONE_ARM_ID = '00000000-0000-4000-8000-000000000f01';
const POSE_DOWN_ID = '00000000-0000-4000-8000-000000000f11';
const POSE_UP_ID = '00000000-0000-4000-8000-000000000f12';
const LAYER_CHAR_2 = '00000000-0000-4000-8000-000000000f21';
const CTRL_2D_ID = '00000000-0000-4000-8000-000000000f31';

function buildCutFProject() {
  const fixture = buildBoneFixture();
  const withBone = withBones(fixture.project, fixture.characterId, [
    {
      id: BONE_ARM_ID,
      name: 'right-arm',
      parentBoneId: null,
      restLocal: { x: 0, y: 0, rotationDeg: 0 },
    },
  ]);

  const charLayer = withBone.shots[0]!.layers.find((l) => l.id === fixture.layerId)!;
  const part0 = fixture.partIds[0]!;

  const withPosesAndTwoInstances = ProjectSchema.parse({
    ...withBone,
    characters: withBone.characters.map((character) =>
      character.id !== fixture.characterId || character.mode !== 'adaptive-parts'
        ? character
        : {
            ...character,
            bodyPoses: [
              {
                id: POSE_DOWN_ID,
                name: 'Arm Down',
                parts: [
                  {
                    partId: part0,
                    properties: {
                      'transform.offsetX': 0,
                      'transform.offsetY': 0,
                      'transform.rotationDeg': 0,
                    },
                  },
                ],
                bones: [{ boneId: BONE_ARM_ID, pose: { offsetX: 0, offsetY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 } }],
              },
              {
                id: POSE_UP_ID,
                name: 'Arm Up',
                parts: [
                  {
                    partId: part0,
                    properties: {
                      'transform.offsetX': 20,
                      'transform.offsetY': -40,
                      'transform.rotationDeg': -60,
                    },
                  },
                ],
                bones: [{ boneId: BONE_ARM_ID, pose: { offsetX: 0, offsetY: 0, rotationDeg: -90, scaleX: 1, scaleY: 1 } }],
              },
            ],
          },
    ),
    shots: [
      {
        ...withBone.shots[0]!,
        durationMs: 4000,
        layers: [
          ...withBone.shots[0]!.layers,
          {
            ...charLayer,
            id: LAYER_CHAR_2,
            name: 'Second Character Instance',
            x: 1300,
            zIndex: 10,
          },
        ],
      },
    ],
  });

  return {
    project: withPosesAndTwoInstances,
    shotId: withBone.shots[0]!.id,
    characterId: fixture.characterId,
    layer1Id: fixture.layerId,
    layer2Id: LAYER_CHAR_2,
    part0,
  };
}

describe('C02 Cut F: Parametric Creation — 1D/2D Controllers, Keyframes & Bake (U13–U15, Q57–Q66)', () => {
  it('U13/Q57–Q62: creates 1D controller from existing bodyPoses, interpolates intermediate pose via evaluateShotAtTime, and filters incompatible characters', () => {
    const { project: base, shotId, characterId, layer1Id, part0 } = buildCutFProject();

    // Q62: Single-image character gets NO fake built-in head/arm controllers!
    const singleImgProj = buildProject();
    expect(listCompatibleBuiltinControllers(singleImgProj.characters[0]!)).toEqual([]);

    // Adaptive-parts character with right-arm bone gets compatible 'arm-raise' suggestion
    const adaptiveChar = base.characters.find((c) => c.id === characterId)!;
    expect(
      listCompatibleBuiltinControllers(adaptiveChar).some((s) => s.builtinKind === 'arm-raise'),
    ).toBe(true);

    // U13: Create 1D arm-raise controller from body poses (0 = down, 1 = up)
    const created = createControllerFromBodyPoses(base, characterId, {
      name: '抬手控制',
      dimension: '1d',
      poseBindings: [
        { bodyPoseId: POSE_DOWN_ID, x: 0 },
        { bodyPoseId: POSE_UP_ID, x: 1 },
      ],
      builtinKind: 'arm-raise',
    });

    // Set instance control value to midpoint x = 0.5
    const atHalf = setLayerControllerValue(
      created.project,
      shotId,
      layer1Id,
      created.controller.id,
      { x: 0.5 },
    );

    // Formal single evaluator computes exact midpoint pose for both part and bone!
    const evaluated = evaluateShotAtTime(atHalf.shots[0]!, 0, atHalf);
    const evalLayer = evaluated.layers.find((l) => l.id === layer1Id)!;
    const partRot = evalLayer.animationValues?.find(
      (v) =>
        v.target.kind === 'character-part' &&
        v.target.partId === part0 &&
        v.property === 'transform.rotationDeg',
    );
    const boneRot = evalLayer.animationValues?.find(
      (v) =>
        v.target.kind === 'character-bone' &&
        v.target.boneId === BONE_ARM_ID &&
        v.property === 'transform.rotationDeg',
    );
    expect(partRot?.value).toBeCloseTo(-30, 5); // halfway between 0 and -60
    expect(boneRot?.value).toBeCloseTo(-45, 5); // halfway between 0 and -90
    expect(evalLayer.characterBonePose?.some((b) => b.boneId === BONE_ARM_ID)).toBe(true);
  });

  it('U14/Q59–Q61: keyframes 1D/2D controllers independently across two instances with bilinear 2D interpolation', () => {
    const { project: base, shotId, characterId, layer1Id, layer2Id, part0 } = buildCutFProject();

    // Create a 2D head/body controller with 4 grid corners: (-1,-1), (1,-1), (-1,1), (1,1)
    let project = upsertCharacterController(base, characterId, {
      id: CTRL_2D_ID,
      name: '2D 朝向控制',
      dimension: '2d',
      xRange: { min: -1, max: 1, defaultValue: 0 },
      yRange: { min: -1, max: 1, defaultValue: 0 },
      priority: 0,
      samples: [
        { id: '00000000-0000-4000-8000-000000000f41', x: -1, y: -1, parts: { [part0]: { offsetX: -40, offsetY: -20 } } },
        { id: '00000000-0000-4000-8000-000000000f42', x: 1, y: -1, parts: { [part0]: { offsetX: 40, offsetY: -20 } } },
        { id: '00000000-0000-4000-8000-000000000f43', x: -1, y: 1, parts: { [part0]: { offsetX: -40, offsetY: 20 } } },
        { id: '00000000-0000-4000-8000-000000000f44', x: 1, y: 1, parts: { [part0]: { offsetX: 40, offsetY: 20 } } },
      ],
    });

    // Instance 1 animates x from -1 at 0ms -> +1 at 1000ms (with y = 0.5)
    project = setLayerControllerKey(project, shotId, layer1Id, CTRL_2D_ID, 'x', 0, -1);
    project = setLayerControllerKey(project, shotId, layer1Id, CTRL_2D_ID, 'x', 1000, 1);
    project = setLayerControllerKey(project, shotId, layer1Id, CTRL_2D_ID, 'y', 0, 0.5);

    // Instance 2 uses independent static value (x = -0.5, y = -1)
    project = setLayerControllerValue(project, shotId, layer2Id, CTRL_2D_ID, { x: -0.5, y: -1 });

    // Evaluate at t=500ms: Instance 1 should be at (x=0, y=0.5) => offsetX=0, offsetY=10
    // Instance 2 should be at (x=-0.5, y=-1) => offsetX=-20, offsetY=-20!
    const eval500 = evaluateShotAtTime(project.shots[0]!, 500, project);
    const l1 = eval500.layers.find((l) => l.id === layer1Id)!;
    const l2 = eval500.layers.find((l) => l.id === layer2Id)!;

    expect(l1.animationValues?.find((v) => v.property === 'transform.offsetX')?.value).toBeCloseTo(0, 4);
    expect(l1.animationValues?.find((v) => v.property === 'transform.offsetY')?.value).toBeCloseTo(10, 4);
    expect(l2.animationValues?.find((v) => v.property === 'transform.offsetX')?.value).toBeCloseTo(-20, 4);
    expect(l2.animationValues?.find((v) => v.property === 'transform.offsetY')?.value).toBeCloseTo(-20, 4);
  });

  it('U15/Q64–Q65: bakes controller range into editable keyframes, unbinds range, and allows manual refinement without controller overwrite', () => {
    const { project: base, shotId, characterId, layer1Id } = buildCutFProject();

    const created = createControllerFromBodyPoses(base, characterId, {
      name: '抬手控制',
      dimension: '1d',
      poseBindings: [
        { bodyPoseId: POSE_DOWN_ID, x: 0 },
        { bodyPoseId: POSE_UP_ID, x: 1 },
      ],
    });
    let project = setLayerControllerKey(created.project, shotId, layer1Id, created.controller.id, 'x', 0, 0);
    project = setLayerControllerKey(project, shotId, layer1Id, created.controller.id, 'x', 1000, 1);

    // Bake [0, 1000] into ordinary editable tracks and unbind controller in [0, 1000]
    const baked = bakeControllerRangeToKeyframes(
      project,
      shotId,
      layer1Id,
      created.controller.id,
      0,
      1000,
    );
    expect(baked.bakedTrackCount).toBeGreaterThan(0);
    expect(baked.project.shots[0]!.layers.find((l) => l.id === layer1Id)!.controllerUnboundRanges).toHaveLength(1);

    // At t=500ms, baked ordinary keyframes still evaluate to exact -45 deg on the bone!
    const evalBaked = evaluateShotAtTime(baked.project.shots[0]!, 500, baked.project);
    const bakedBoneRot = evalBaked.layers
      .find((l) => l.id === layer1Id)!
      .animationValues?.find(
        (v) =>
          v.target.kind === 'character-bone' &&
          v.target.boneId === BONE_ARM_ID &&
          v.property === 'transform.rotationDeg',
      );
    expect(bakedBoneRot?.value).toBeCloseTo(-45, 2);

    // Now manually refine the baked 1000ms bone keyframe from -90 -> -120 via normal keyframe edit!
    const refined = applyBatchKeyframeValueEdit(
      baked.project,
      [
        {
          shotId,
          layerId: layer1Id,
          target: { kind: 'character-bone', layerId: layer1Id, boneId: BONE_ARM_ID },
          property: 'transform.rotationDeg',
          timeMs: 1000,
        },
      ],
      'absolute',
      -120,
    ).project;

    // Even if controller track still exists, the unbound range & manual priority keep -120 intact!
    const evalRefined = evaluateShotAtTime(refined.shots[0]!, 1000, refined);
    const refinedBoneRot = evalRefined.layers
      .find((l) => l.id === layer1Id)!
      .animationValues?.find(
        (v) =>
          v.target.kind === 'character-bone' &&
          v.target.boneId === BONE_ARM_ID &&
          v.property === 'transform.rotationDeg',
      );
    expect(refinedBoneRot?.value).toBeCloseTo(-120, 4);
  });
});
