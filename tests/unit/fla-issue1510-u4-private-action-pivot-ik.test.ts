import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  calibrateCharacterActionInstancePivot,
  characterArmTipOnStage,
  createCharacterPartAnimationClip,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  layerPivotStageVector,
  planCharacterArmIk,
  resolveCharacterArmAssemblyParts,
  resolveLayerVisualParts,
  saveCharacterArmChain,
  upsertCharacterActionEvent,
  type CharacterArmChain,
  type EvaluatedLayer,
  type Project,
} from '../../src/domain';
import { invertAffineMatrix, type AffineMatrix2D } from '../../src/shared/affine-matrix';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

/**
 * #1510 U4: the formal display already applies an instance-scoped action copy's
 * `partPivotOffsets` on top of the action basis. The arm IK handle kept reading
 * the uncalibrated `clip.adaptiveBasis!.parts`, so the drag handle and the write-back
 * disagreed with the rendered Part.
 *
 * Repro: forearm basis (100, 0), action rotation 90°, local tip (100, 0),
 * pivot calibration (40, 0). The old IK tip was (100, 100) while the formal
 * display tip was (140, 60) — a 56.57 px disagreement. The third Part only
 * shifts the captured fixed center so those Clip-space numbers are exact.
 */

const ACTION_ID = '71000000-0000-4000-8000-000000002010';
const COPY_ID = '71000000-0000-4000-8000-000000002011';
const EVENT_A = '71000000-0000-4000-8000-000000002012';
const EVENT_B = '71000000-0000-4000-8000-000000002013';
const PIVOT_OFFSET = { x: 40, y: 0 };
// The third Part spans the bounds below the chain so the captured fixed center
// is (640, 0): that makes the forearm repro exactly (100, 100) -> (140, 60).
const UPPER_ARM_REST = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;
const FOREARM_REST = { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 0 } as const;
const CENTER_SHIFTING_REST = { a: 1, b: 0, c: 0, d: 1, tx: 640, ty: -640 } as const;

interface PivotIkRig {
  /** Project before the instance copy + pivot calibration. */
  readonly sharedProject: Project;
  readonly project: Project;
  readonly characterId: string;
  readonly layerA: string;
  readonly layerB: string;
  readonly upperArmId: string;
  readonly foreArmId: string;
  readonly chain: CharacterArmChain;
  readonly address: { shotId: string; layerId: string; timeMs: number };
}

function applyPoint(matrix: AffineMatrix2D, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}

interface PivotIkRigOptions {
  readonly calibrate?: boolean;
  /**
   * Anchor the chain on the Part pivots (a physically meaningful arm) instead
   * of the Part-local origin. The solver plans from those joints, so only this
   * form supports a real drag/write-back.
   */
  readonly pivotJoints?: boolean;
}

function rig(options: PivotIkRigOptions = {}): PivotIkRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: index === 0
      ? UPPER_ARM_REST
      : index === 1
        ? FOREARM_REST
        : CENTER_SHIFTING_REST,
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), {
    name: '枢轴校准 IK 角色',
    parts,
  });
  const characterId = created.characters.at(-1)!.id;
  const upperArmId = parts[0]!.partId;
  const foreArmId = parts[1]!.partId;
  const first = new LayerService().createFromAdaptiveCharacter(
    created, IDS.shot, characterId, { x: 650, y: 450 },
  );
  const second = new LayerService().createFromAdaptiveCharacter(
    first.project, IDS.shot, characterId, { x: 1_400, y: 450 },
  );
  const sharedProject = upsertCharacterActionEvent(
    upsertCharacterActionEvent(
      ProjectSchema.parse({
        ...second.project,
        characters: second.project.characters.map((character) => character.id !== characterId
          ? character
          : {
            ...character,
            actions: [{
              id: ACTION_ID,
              name: '抬前臂',
              kind: 'layered' as const,
              tracks: [{
                partId: foreArmId,
                property: 'transform.rotationDeg' as const,
                keys: [0, 1_000].map((timeMs) => ({
                  timeMs,
                  value: 90,
                  interpolationToNext: 'linear' as const,
                })),
              }],
            }],
          }),
      }),
      IDS.shot,
      first.layer.id,
      { actionId: ACTION_ID, startMs: 0, endMs: 1_000 },
      () => EVENT_A,
    ),
    IDS.shot,
    second.layer.id,
    { actionId: ACTION_ID, startMs: 0, endMs: 1_000 },
    () => EVENT_B,
  );
  const address = { shotId: IDS.shot, layerId: first.layer.id, timeMs: 500 };
  // The Part pivot in Part-local coordinates (the 640x640 source bounds center).
  const pivot = { x: 320, y: 320 };
  const chain: CharacterArmChain = options.pivotJoints
    ? {
      segments: [
        { partId: upperArmId, joint: { ...pivot }, minDeg: -180, maxDeg: 180 },
        { partId: foreArmId, joint: { ...pivot }, minDeg: -180, maxDeg: 180 },
      ],
      tip: { x: pivot.x + 100, y: pivot.y },
    }
    : {
      segments: [
        { partId: upperArmId, joint: { x: 0, y: 0 }, minDeg: -180, maxDeg: 180 },
        { partId: foreArmId, joint: { x: 0, y: 0 }, minDeg: -180, maxDeg: 180 },
      ],
      tip: { x: 100, y: 0 },
    };
  const withChain = saveCharacterArmChain(sharedProject, address, chain);
  // Both variants use the designed local-edit surface: an instance copy. The
  // control only omits the pivot calibration.
  const copy = duplicateCharacterActionForInstance(withChain, {
    shotId: IDS.shot,
    layerId: first.layer.id,
    eventId: EVENT_A,
  }, () => COPY_ID);
  let project = copy.project;
  if (options.calibrate !== false) {
    project = calibrateCharacterActionInstancePivot(project, {
      shotId: IDS.shot,
      layerId: first.layer.id,
      eventId: EVENT_A,
    }, foreArmId, PIVOT_OFFSET);
  }
  return {
    sharedProject: withChain,
    project,
    characterId,
    layerA: first.layer.id,
    layerB: second.layer.id,
    upperArmId: upperArmId,
    foreArmId,
    chain,
    address,
  };
}

function evaluatedLayer(project: Project, layerId: string, timeMs: number): EvaluatedLayer {
  const shot = project.shots.find(({ id }) => id === IDS.shot)!;
  return evaluateShotAtTime(shot, timeMs, project).layers.find(({ id }) => id === layerId)!;
}

/** Layer pose matrix: Character Clip space -> Stage (no Clip fixed-center offset). */
function layerStageMatrix(layer: EvaluatedLayer): AffineMatrix2D {
  const horizontal = layerPivotStageVector(
    { x: 1, y: 0 }, layer.rotationDeg, layer.scaleX, layer.scaleY, layer.flipX,
  );
  const vertical = layerPivotStageVector(
    { x: 0, y: 1 }, layer.rotationDeg, layer.scaleX, layer.scaleY, layer.flipX,
  );
  return {
    a: horizontal.x,
    b: horizontal.y,
    c: vertical.x,
    d: vertical.y,
    tx: layer.x,
    ty: layer.y,
  };
}

/** Captured Clip basis is the one the formal display + IK both use. */
function capturedCenter(project: Project, layerId: string) {
  return createCharacterPartAnimationClip(project, IDS.shot, layerId).adaptiveBasis.fixedCharacterCenter;
}

function stageToClip(layer: EvaluatedLayer) {
  const inverse = invertAffineMatrix(layerStageMatrix(layer));
  if (!inverse) throw new Error('Expected an invertible layer transform.');
  return (stage: { x: number; y: number }) => applyPoint(inverse, stage);
}

function visualPartClipPoint(
  project: Project,
  layer: EvaluatedLayer,
  layerId: string,
  partId: string,
  point: { x: number; y: number },
): { x: number; y: number } {
  const shot = project.shots.find(({ id }) => id === IDS.shot)!;
  const part = resolveLayerVisualParts(project, shot, layer, 500).parts
    .find(({ partId: id }) => id === `${layerId}:${partId}`);
  if (!part?.imageTransform) throw new Error('Expected a rendered adaptive Part matrix.');
  return applyPoint(part.imageTransform, point);
}

describe('arm IK reads the calibrated action basis (#1510 U4)', () => {
  it('reports the formal display tip for a private action copy with a calibrated pivot', () => {
    const fixture = rig();
    const layer = evaluatedLayer(fixture.project, fixture.layerA, 500);
    const localToStage = layerStageMatrix(layer);
    const toClip = stageToClip(layer);

    // Formal display: the shared Stage/Preview/Export selector already applies
    // the private copy's pivot calibration.
    const displayClip = visualPartClipPoint(
      fixture.project, layer, fixture.layerA, fixture.foreArmId, fixture.chain.tip,
    );
    expect(displayClip.x, 'formal display tip X').toBeCloseTo(140, 6);
    expect(displayClip.y, 'formal display tip Y').toBeCloseTo(60, 6);
    // The old IK read exactly (100, 100) here; the calibration shifts the
    // display by (40, -40), i.e. the documented 56.57 px disagreement.
    expect(
      Math.hypot(displayClip.x - 100, displayClip.y - 100),
      'display / stale IK gap distance',
    ).toBeCloseTo(56.568542, 4);
    // The Canvas assembly path used by the IK handle resolves the same matrix.
    const assembly = resolveCharacterArmAssemblyParts(fixture.project, fixture.address, layer);
    const assemblyClip = toClip(assembly.get(fixture.foreArmId)!.toStage(fixture.chain.tip));
    expect(assemblyClip.x, 'assembly tip X').toBeCloseTo(140, 6);
    expect(assemblyClip.y, 'assembly tip Y').toBeCloseTo(60, 6);

    // The IK current tip must be that same display tip, not the uncalibrated one.
    const ikClip = toClip(characterArmTipOnStage(fixture.project, fixture.address));
    expect(ikClip.x, 'IK current tip X').toBeCloseTo(140, 6);
    expect(ikClip.y, 'IK current tip Y').toBeCloseTo(60, 6);
    // The stale uncalibrated numbers from the issue must never come back.
    expect(ikClip.x, 'stale uncalibrated IK tip X').not.toBeCloseTo(100, 3);
    expect(ikClip.y, 'stale uncalibrated IK tip Y').not.toBeCloseTo(100, 3);
    expect(
      Math.hypot(ikClip.x - displayClip.x, ikClip.y - displayClip.y),
      'IK/display disagreement distance',
    ).toBeLessThan(1e-6);
    const displayStage = applyPoint(localToStage, displayClip);
    expect(displayStage.x, 'display stage X').toBeCloseTo(
      characterArmTipOnStage(fixture.project, fixture.address).x, 6,
    );
  });

  it('lands the formal display on the drag target after the IK write-back', () => {
    const fixture = rig({ pivotJoints: true });
    const layer = evaluatedLayer(fixture.project, fixture.layerA, 500);
    const center = capturedCenter(fixture.project, fixture.layerA);
    const toClip = stageToClip(layer);
    const displayClip = visualPartClipPoint(
      fixture.project, layer, fixture.layerA, fixture.foreArmId, fixture.chain.tip,
    );
    // The IK handle starts on the displayed wrist (this is the U4 gap).
    const ikBefore = toClip(characterArmTipOnStage(fixture.project, fixture.address));
    expect(ikBefore.x, 'IK start X').toBeCloseTo(displayClip.x, 6);
    expect(ikBefore.y, 'IK start Y').toBeCloseTo(displayClip.y, 6);
    // Pull the displayed wrist 30 right / 20 up from its current display point.
    const goalClip = { x: displayClip.x + 30, y: displayClip.y - 20 };
    const goalStage = applyPoint(layerStageMatrix(layer), goalClip);

    const plan = planCharacterArmIk(fixture.project, fixture.address, goalStage);
    expect(plan.project).not.toBe(fixture.project);
    expect(Math.hypot(
      toClip(plan.tip).x - goalClip.x,
      toClip(plan.tip).y - goalClip.y,
    ), 'planned tip distance to the drag target').toBeLessThan(0.1);

    // The formal display of the written-back pose lands on the drag target.
    const plannedLayer = evaluatedLayer(plan.project, fixture.layerA, 500);
    const plannedCenter = capturedCenter(plan.project, fixture.layerA);
    const plannedAssembly = resolveCharacterArmAssemblyParts(
      plan.project, fixture.address, plannedLayer,
    );
    const plannedDisplay = plannedAssembly.get(fixture.foreArmId)!.toStage(fixture.chain.tip);
    expect(
      Math.hypot(plannedDisplay.x - goalStage.x, plannedDisplay.y - goalStage.y),
      'formal display distance to the drag target',
    ).toBeLessThan(0.5);
    // The write-back stays inside the private copy: the shared origin action and
    // the other Layer instance keep their exact display.
    const shotB = fixture.project.shots.find(({ id }) => id === IDS.shot)!;
    const beforeB = resolveLayerVisualParts(
      fixture.project, shotB, evaluatedLayer(fixture.project, fixture.layerB, 500), 500,
    ).parts;
    const shotBAfter = plan.project.shots.find(({ id }) => id === IDS.shot)!;
    const afterB = resolveLayerVisualParts(
      plan.project, shotBAfter, evaluatedLayer(plan.project, fixture.layerB, 500), 500,
    ).parts;
    expect(afterB).toEqual(beforeB);
    expect(plannedCenter).toEqual(center);
  });

  it('keeps the shared action protected and an uncalibrated chain unchanged', () => {
    const fixture = rig();
    expect(() => planCharacterArmIk(fixture.sharedProject, fixture.address, { x: 0, y: 0 }))
      .toThrow(/当前动作段控制该?骨链/);

    // Without pivot calibration the old contract is unchanged: IK tip = display.
    const plain = rig({ calibrate: false });
    const layer = evaluatedLayer(plain.project, plain.layerA, 500);
    const toClip = stageToClip(layer);
    const displayClip = visualPartClipPoint(
      plain.project, layer, plain.layerA, plain.foreArmId, plain.chain.tip,
    );
    const ikClip = toClip(characterArmTipOnStage(plain.project, plain.address));
    expect(ikClip.x, 'uncalibrated IK tip X').toBeCloseTo(displayClip.x, 6);
    expect(ikClip.y, 'uncalibrated IK tip Y').toBeCloseTo(displayClip.y, 6);
  });
});
