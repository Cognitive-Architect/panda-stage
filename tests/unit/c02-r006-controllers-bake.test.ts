import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  applyBatchKeyframeValueEdit,
  bakeControllerRangeToKeyframes,
  createControllerFromBodyPoses,
  createCharacterPartAnimationClip,
  evaluateShotAtTime,
  setLayerControllerKey,
  upsertCharacterController,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { legacyCharacterBakeExpressions } from '../../src/domain/services/CharacterControllerService';
import { bakeLayerMotionRange, editLayerMotionBake } from '../../src/domain/services/ProceduralMotionBakeService';
import { IDS } from './domain/testProject';

const BONE_ARM_ID = '40000000-0000-4000-8000-000000000001';
const POSE_DOWN = '40000000-0000-4000-8000-000000000011';
const POSE_UP = '40000000-0000-4000-8000-000000000012';
const CTRL_B = '40000000-0000-4000-8000-000000000022';

it('reopens, restores one character bake, then regenerates from the changed live controller without touching another range', () => {
  const { project, shotId, layerId, characterId, part0 } = makeControllerProject();
  const [plain, smile, manualId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const withFaces = ProjectSchema.parse({ ...project, characters: project.characters.map(row => row.id === characterId ? {
    ...row, expressions: [{ id: plain, name: 'Rest', assetId: IDS.assetChar }, { id: smile, name: 'Smile', assetId: IDS.assetChar2 }],
    faceBinding: { targetPartId: part0, replacePartIds: [], anchorRect: { x: 0, y: 0, width: 60, height: 60 },
      placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false } }, defaultExpressionId: plain,
  } : row), shots: project.shots.map(shot => ({ ...shot, timelineEvents: [...shot.timelineEvents,
    { id: manualId, type: 'expression', layerId, startMs: 2750, endMs: 2900, expressionId: smile },
  ] })) });
  const configured = upsertCharacterController(withFaces, characterId, {
    id: CTRL_B, name: 'Pose and face', dimension: '1d', priority: 0, xRange: { min: 0, max: 1, defaultValue: 0 }, samples: [
      { id: crypto.randomUUID(), x: 0, parts: { [part0]: { rotationDeg: 0 } }, expressionId: plain },
      { id: crypto.randomUUID(), x: 1, parts: { [part0]: { rotationDeg: 90 } }, expressionId: smile },
    ],
  });
  const ctl = (p: typeof project, timeMs: number, value: number) => setLayerControllerKey(p, shotId, layerId, CTRL_B, 'x', timeMs, value);
  const live = ctl(ctl(configured, 0, 0), 3000, 1);
  const bake = (p: typeof project, startMs: number, endMs: number) =>
    bakeLayerMotionRange(p, { shotId, layerId, startMs, endMs, proceduralIds: [], characterControllerIds: [CTRL_B] });
  const formal = (p: typeof project, t: number) => {
    const row = evaluateShotAtTime(p.shots[0]!, t, p).layers.find(l => l.id === layerId)!;
    return { rot: row.animationValues?.find(value => value.target.kind === 'character-part' && value.target.partId === part0 &&
      value.property === 'transform.rotationDeg')?.value, expressionId: row.currentExpressionId };
  };
  const other = bake(live, 500, 833);
  const authored = bake(other.project, 1000, 2000);
  expect(authored.ranges[0]).toMatchObject({ controllerId: CTRL_B, startMs: 1000, endMs: 2000 });
  const reopen = ProjectSchema.parse(JSON.parse(JSON.stringify(authored.project)));
  expect(reopen.shots[0]!.timelineEvents.some(event => event.type === 'expression' && event.localControllerBakeId === CTRL_B)).toBe(true);
  const changed = ctl(reopen, 3000, 0.25);
  const liveChanged = ctl(live, 3000, 0.25);
  expect(formal(changed, 1500).rot).toBe(45);
  expect(formal(changed, 2500)).toEqual(formal(liveChanged, 2500));
  const restored = editLayerMotionBake(changed, { shotId, layerId, controllerId: CTRL_B, startMs: 1000 });
  expect(formal(restored, 1500)).toEqual(formal(liveChanged, 1500));
  expect(formal(restored, 667)).toEqual(formal(changed, 667));
  expect(restored.shots[0]!.timelineEvents.some(event => event.id === manualId)).toBe(true);
  expect(restored.shots[0]!.layers.find(row => row.id === layerId)?.controllerUnboundRanges).toEqual([
    { controllerId: CTRL_B, startMs: 500, endMs: 833 },
  ]);
  const insideManual = crypto.randomUUID();
  const armOnly = crypto.randomUUID();
  const withArm = upsertCharacterController(changed, characterId, {
    id: armOnly, name: 'Only the arm', dimension: '1d', priority: 1, xRange: { min: 0, max: 1, defaultValue: 0 }, samples: [
      { id: crypto.randomUUID(), x: 0, bones: { [BONE_ARM_ID]: { rotationDeg: 0 } } },
      { id: crypto.randomUUID(), x: 1, bones: { [BONE_ARM_ID]: { rotationDeg: 15 } } },
    ],
  });
  const legacy = ProjectSchema.parse({ ...withArm, shots: withArm.shots.map(item => item.id !== shotId ? item : {
    ...item, layers: item.layers.map(row => row.id === layerId ? { ...row, controllerUnboundRanges: [
      ...row.controllerUnboundRanges ?? [], { controllerId: armOnly, startMs: 1000, endMs: 2000 },
    ] } : row),
    timelineEvents: [...item.timelineEvents.map(event =>
      event.type === 'expression' && event.localControllerBakeId === CTRL_B && event.startMs >= 1000
        ? { ...event, localControllerBakeId: undefined } : event),
    { id: insideManual, type: 'expression', layerId, startMs: 1200, endMs: 1350, expressionId: plain }],
  }) });
  const legacyShot = legacy.shots.find(row => row.id === shotId)!;
  const legacyLayer = legacyShot.layers.find(row => row.id === layerId)!;
  const candidates = legacyCharacterBakeExpressions(legacy, legacyShot, legacyLayer, CTRL_B, 1000);
  expect(candidates.map(event => event.id)).toContain(insideManual);
  expect(candidates.map(event => event.id)).not.toContain(manualId);
  expect(legacyCharacterBakeExpressions(legacy, legacyShot, legacyLayer, armOnly, 1000)).toEqual([]);
  const request = { shotId, layerId, controllerId: CTRL_B, startMs: 1000 };
  expect(() => editLayerMotionBake(legacy, request)).toThrow(/旧.*表情/);
  expect(() => editLayerMotionBake(legacy, { ...request, legacyExpressionIds: [manualId] })).toThrow();
  const speech = editLayerMotionBake(legacy, { ...request, legacyExpressionIds: candidates
    .filter(event => event.id !== insideManual).map(event => event.id) });
  expect(speech.shots.find(row => row.id === shotId)?.timelineEvents.some(event => event.id === insideManual)).toBe(true);
  expect(formal(speech, 2500)).toEqual(formal(liveChanged, 2500));

  const bodyOnly = upsertCharacterController(legacy, characterId, {
    id: CTRL_B, name: 'Pose and face', dimension: '1d', priority: 0, xRange: { min: 0, max: 1, defaultValue: 0 }, samples: [
      { id: crypto.randomUUID(), x: 0, parts: { [part0]: { rotationDeg: 0 } } },
      { id: crypto.randomUUID(), x: 1, parts: { [part0]: { rotationDeg: 90 } } },
    ],
  });
  const changedShot = bodyOnly.shots.find(row => row.id === shotId)!;
  const changedLayer = changedShot.layers.find(row => row.id === layerId)!;
  expect(legacyCharacterBakeExpressions(bodyOnly, changedShot, changedLayer, CTRL_B, 1000).map(event => event.id))
    .toEqual(candidates.map(event => event.id));
  const picked = editLayerMotionBake(bodyOnly, { ...request, legacyExpressionIds: candidates
    .filter(event => event.id !== insideManual).map(event => event.id) });
  expect(picked.shots.find(row => row.id === shotId)?.timelineEvents.some(event => event.id === insideManual)).toBe(true);

  const terminalSmile = crypto.randomUUID();
  const earlierFace = crypto.randomUUID();
  const withEarlierFace = upsertCharacterController(bodyOnly, characterId, {
    id: earlierFace, name: 'Earlier face', dimension: '1d', priority: 3, xRange: { min: 0, max: 1, defaultValue: 0 },
    samples: [{ id: crypto.randomUUID(), x: 0, expressionId: plain }, { id: crypto.randomUUID(), x: 1, expressionId: smile }],
  });
  const terminal = ProjectSchema.parse({ ...withEarlierFace, shots: withEarlierFace.shots.map(row => row.id !== shotId ? row : {
    ...row, layers: row.layers.map(l => l.id !== layerId ? l : { ...l, controllerUnboundRanges: [
      ...l.controllerUnboundRanges ?? [], { controllerId: earlierFace, startMs: 500, endMs: 833 },
    ] }), timelineEvents: [...row.timelineEvents, {
      id: terminalSmile, type: 'expression', layerId, expressionId: smile, startMs: 2000, endMs: 2001,
    }],
  }) });
  const terminalShot = terminal.shots.find(row => row.id === shotId)!;
  const terminalLayer = terminalShot.layers.find(row => row.id === layerId)!;
  const terminalCandidates = legacyCharacterBakeExpressions(terminal, terminalShot, terminalLayer, CTRL_B, 1000);
  expect(terminalCandidates.map(row => row.id)).toContain(terminalSmile);
  const removed = editLayerMotionBake(terminal, { ...request, legacyExpressionIds: terminalCandidates.map(row => row.id) });
  expect(removed.shots.find(row => row.id === shotId)?.timelineEvents.some(event => event.id === terminalSmile)).toBe(false);
  expect(removed.shots.find(row => row.id === shotId)?.layers.find(row => row.id === layerId)?.controllerUnboundRanges)
    .toContainEqual({ controllerId: earlierFace, startMs: 500, endMs: 833 });

  const markedId = crypto.randomUUID();
  const overlapping = ProjectSchema.parse({ ...withEarlierFace, shots: terminal.shots.map(row => row.id !== shotId ? row : {
    ...row, layers: row.layers.map(l => l.id !== layerId ? l : { ...l, controllerUnboundRanges:
      l.controllerUnboundRanges!.map(range => range.controllerId === earlierFace ? { ...range, startMs: 1000, endMs: 2000 } : range),
    }), timelineEvents: [...row.timelineEvents, {
      id: markedId, type: 'expression', layerId, expressionId: plain, startMs: 1000, endMs: 2000,
      localControllerBakeId: earlierFace,
    }],
  }) });
  for (const first of [CTRL_B, earlierFace]) {
    let stage = overlapping;
    for (const controllerId of [first, first === CTRL_B ? earlierFace : CTRL_B]) {
      const shot = stage.shots.find(row => row.id === shotId)!;
      const layer = shot.layers.find(row => row.id === layerId)!;
      const selected = legacyCharacterBakeExpressions(stage, shot, layer, controllerId, 1000);
      if (controllerId === CTRL_B) expect(selected.map(row => row.id)).toContain(terminalSmile);
      else expect(selected).toEqual([]);
      stage = editLayerMotionBake(stage, { ...request, controllerId,
        legacyExpressionIds: selected.filter(row => row.id !== insideManual).map(row => row.id) });
    }
    const events = stage.shots.find(row => row.id === shotId)!.timelineEvents;
    expect(events.some(event => event.id === terminalSmile || event.id === markedId)).toBe(false);
    expect(events.some(event => event.id === insideManual)).toBe(true);
  }

  const regenerated = bake(restored, 1000, 2000).project;
  expect(formal(regenerated, 1500)).toEqual(formal(liveChanged, 1500));
  // Replacing the exact same bake samples the live value, not its old keys.
  const rebaked = bake(ctl(regenerated, 3000, 0.5), 1000, 2000).project;
  expect(formal(rebaked, 1500)).toEqual(formal(ctl(live, 3000, 0.5), 1500));
});

function makeControllerProject() {
  const fixture = buildBoneFixture();
  const withBone = withBones(fixture.project, fixture.characterId, [
    {
      id: BONE_ARM_ID,
      name: 'right-arm',
      parentBoneId: null,
      restLocal: { x: 0, y: 0, rotationDeg: 0 },
    },
  ]);
  const part0 = fixture.partIds[0]!;
  const project = ProjectSchema.parse({
    ...withBone,
    characters: withBone.characters.map((ch) =>
      ch.id !== fixture.characterId || ch.mode !== 'adaptive-parts'
        ? ch
        : {
            ...ch,
            bodyPoses: [
              {
                id: POSE_DOWN,
                name: 'Down',
                parts: [{ partId: part0, properties: { 'transform.rotationDeg': 0 } }],
                bones: [{ boneId: BONE_ARM_ID, pose: { offsetX: 0, offsetY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 } }],
              },
              {
                id: POSE_UP,
                name: 'Up',
                parts: [{ partId: part0, properties: { 'transform.rotationDeg': 90 } }],
                bones: [{ boneId: BONE_ARM_ID, pose: { offsetX: 0, offsetY: 0, rotationDeg: 60, scaleX: 1, scaleY: 1 } }],
              },
            ],
          },
    ),
    shots: withBone.shots.map((s) => ({ ...s, durationMs: 3000 })),
  });
  return { project, shotId: project.shots[0]!.id, layerId: fixture.layerId, characterId: fixture.characterId, part0 };
}

describe('R006: Local Bake formal evaluation, out-of-range live controller continuity & multi-controller safety', () => {
  it('U14/U15: baking [1000ms, 2000ms] preserves live controller driving OUTSIDE [1000ms, 2000ms], allows manual refinement INSIDE, leaves other controllers untouched, and undoes in 1 step', () => {
    const { project: base, shotId, layerId, characterId, part0 } = makeControllerProject();

    // Create Controller A (part0 rotation 0..90, bone rotation 0..60)
    const created = createControllerFromBodyPoses(base, characterId, {
      name: '抬手控制器',
      dimension: '1d',
      poseBindings: [
        { bodyPoseId: POSE_DOWN, x: 0 },
        { bodyPoseId: POSE_UP, x: 1 },
      ],
    });
    const ctrlA = created.controller.id;

    // Add an independent Controller B driving part0 offsetX (0..100)
    let proj = upsertCharacterController(created.project, characterId, {
      id: CTRL_B,
      name: '横移控制器',
      dimension: '1d',
      xRange: { min: 0, max: 1, defaultValue: 0 },
      priority: 1,
      samples: [
        {
          id: '40000000-0000-4000-8000-000000000031',
          x: 0,
          parts: { [part0]: { offsetX: 0 } },
        },
        {
          id: '40000000-0000-4000-8000-000000000032',
          x: 1,
          parts: { [part0]: { offsetX: 100 } },
        },
      ],
    });

    // Keyframe Controller A linearly from 0 -> 1 over [0, 3000ms] and Controller B at 0.5
    proj = setLayerControllerKey(proj, shotId, layerId, ctrlA, 'x', 0, 0);
    proj = setLayerControllerKey(proj, shotId, layerId, ctrlA, 'x', 3000, 1);
    proj = setLayerControllerKey(proj, shotId, layerId, CTRL_B, 'x', 0, 0.5);

    const store = new EditorProjectStore();
    store.open('D:/tmp/r006.pandastage', proj);

    // Verify formal evaluation at t=500ms, t=1500ms, t=2500ms BEFORE Bake
    const getPartRot = (p: typeof proj, t: number) => {
      const ev = evaluateShotAtTime(p.shots[0]!, t, p).layers.find((l) => l.id === layerId)!;
      return ev.animationValues?.find(
        (v) => v.target.kind === 'character-part' && v.target.partId === part0 && v.property === 'transform.rotationDeg',
      )?.value;
    };
    const getPartOffsetX = (p: typeof proj, t: number) => {
      const ev = evaluateShotAtTime(p.shots[0]!, t, p).layers.find((l) => l.id === layerId)!;
      return ev.animationValues?.find(
        (v) => v.target.kind === 'character-part' && v.target.partId === part0 && v.property === 'transform.offsetX',
      )?.value;
    };

    expect(getPartRot(proj, 500)).toBeCloseTo(15, 1);
    expect(getPartRot(proj, 1500)).toBeCloseTo(45, 1);
    expect(getPartRot(proj, 2500)).toBeCloseTo(75, 1);
    expect(getPartOffsetX(proj, 1500)).toBeCloseTo(50, 1);

    // Local Bake Controller A ONLY on [1000ms, 2000ms] in ONE History commit!
    const baked = bakeControllerRangeToKeyframes(
      store.getSnapshot()!.project,
      shotId,
      layerId,
      ctrlA,
      1000,
      2000,
    );
    store.updateProject(baked.project, '局部展开控制器 [1000, 2000]');
    expect(baked.bakedKeyCount).toBeGreaterThan(0);

    // 1. Inside [1000, 2000] AND outside [1000, 2000] immediately match pre-bake evaluation!
    const afterBake = store.getSnapshot()!.project;
    expect(getPartRot(afterBake, 500)).toBeCloseTo(15, 1);
    expect(getPartRot(afterBake, 1500)).toBeCloseTo(45, 1);
    expect(getPartRot(afterBake, 2500)).toBeCloseTo(75, 1);
    // Controller B was NOT unbound or overwritten!
    expect(getPartOffsetX(afterBake, 1500)).toBeCloseTo(50, 1);

    // 2. CRITICAL R006 TEST: Modify Controller A's live key at t=3000ms from 1 -> 0.5 AFTER baking [1000, 2000]!
    //    t=2500ms (OUTSIDE baked range) MUST STILL follow live Controller A!
    //    While t=1500ms (INSIDE baked range) keeps its baked 45° value!
    const tweakedCtrl = setLayerControllerKey(afterBake, shotId, layerId, ctrlA, 'x', 3000, 0.5);
    expect(getPartRot(tweakedCtrl, 2500)).toBeCloseTo(37.5, 1); // 0.5 * (2500/3000) * 90 = 37.5°!
    expect(getPartRot(tweakedCtrl, 1500)).toBeCloseTo(45, 1); // Baked range stays untouched!

    // 3. Manually refine baked key at t=1000ms (+15°) -> reflected inside baked range while outside still tracks controller!
    const refined = applyBatchKeyframeValueEdit(
      tweakedCtrl,
      [
        {
          domain: 'shot',
          shotId,
          layerId,
          target: { kind: 'character-part', layerId, partId: part0 },
          property: 'transform.rotationDeg',
          timeMs: 1000,
        },
      ],
      'relative',
      15,
    );
    expect(getPartRot(refined.project, 1000)).toBeCloseTo(45, 1); // 30 + 15 = 45°
    expect(getPartRot(refined.project, 2500)).toBeCloseTo(37.5, 1); // Outside still live!

    // 4. Single Undo cleanly reverts the entire Bake on EditorProjectStore!
    expect(store.undo()).toBe(true);
    const undoneLayer = store.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === layerId)!;
    expect(undoneLayer.controllerUnboundRanges ?? []).toHaveLength(0);
  });
});

it('R014 never infers local ownership from a manual channel with all nonzero keys inside the Bake range', () => {
  const { project, shotId, layerId, characterId, part0 } = makeControllerProject();
  const created = createControllerFromBodyPoses(project, characterId, { name: '局部驱动', dimension: '1d',
    poseBindings: [{ bodyPoseId: POSE_DOWN, x: 0 }, { bodyPoseId: POSE_UP, x: 1 }] });
  const ctrl = created.controller.id;
  const configured = setLayerControllerKey(setLayerControllerKey(created.project, shotId, layerId, ctrl, 'x', 0, 0),
    shotId, layerId, ctrl, 'x', 3000, 1);
  const target = { kind: 'character-part' as const, layerId, partId: part0 };
  const manual = { target, property: 'transform.rotationDeg', keys: [
    { timeMs: 0, value: 6, interpolationToNext: 'linear' },
    { timeMs: 1500, value: 12, interpolationToNext: 'linear' },
  ] };
  const clip = createCharacterPartAnimationClip(configured, shotId, layerId);
  const withManual = ProjectSchema.parse({ ...configured, shots: configured.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === layerId ? { ...layer, shotMotion: { ...clip, tracks: [manual] } } : layer),
  })) });
  const baked = bakeControllerRangeToKeyframes(withManual, shotId, layerId, ctrl, 1000, 2000).project;
  const read = (p: typeof baked, time: number) => evaluateShotAtTime(p.shots[0]!, time, p).layers.find(layer => layer.id === layerId)!
    .animationValues?.find(value => value.target.kind === 'character-part' && value.target.partId === part0 &&
      value.property === 'transform.rotationDeg')?.value;
  expect(read(baked, 500)).toBe(read(withManual, 500));
  expect(read(baked, 2500)).toBe(12);
  const track = baked.shots[0]!.layers.find(layer => layer.id === layerId)!.shotMotion!.tracks.find(t => t.target.kind === 'character-part');
  expect(track).toEqual(manual);
});
