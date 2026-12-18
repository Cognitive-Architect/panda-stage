import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService, CharacterMotionService, LayerService, ProjectSchema,
  characterBonePoseValues, characterMotionValues, evaluateShotAtTime, planCharacterBodyPose,
  resolveLayerVisualParts, saveCharacterBodyPose, saveCharacterBodyPoseAsAction, upsertCharacterActionEvent,
  duplicateCharacterActionForInstance, duplicateCharacterBodyPoseMirrored, renameCharacterBodyPose, type Project,
} from '../../src/domain';
import { adaptiveCharacterOf, buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

const motion = new CharacterMotionService();
const P = {
  x: 'transform.offsetX', y: 'transform.offsetY', angle: 'transform.rotationDeg',
  sx: 'transform.scaleX', sy: 'transform.scaleY',
} as const;

function fixture() {
  const base = buildBoneFixture(2);
  const b = new LayerService().createFromAdaptiveCharacter(base.project, base.shotId, base.characterId, { x: 850, y: 450 });
  return { ...base, project: b.project, layerB: b.layer.id, partId: base.partIds[0]! };
}

function layerOf(project: Project, layerId: string, timeMs = 500) {
  const shot = project.shots[0]!;
  const layer = evaluateShotAtTime(shot, timeMs, project).layers.find(({ id }) => id === layerId)!;
  return { layer, shot };
}

function matrix(project: Project, layerId: string, partId: string, timeMs = 500) {
  const { layer, shot } = layerOf(project, layerId, timeMs);
  const visual = resolveLayerVisualParts(project, shot, layer, timeMs).parts.find(part => part.partId === `${layerId}:${partId}`);
  return visual!.imageTransform!;
}

function equalMatrix(actual: ReturnType<typeof matrix>, expected: ReturnType<typeof matrix>) {
  expect(Object.values(actual)).toHaveLength(6);
  for (const field of Object.keys(actual) as Array<keyof typeof actual>) {
    expect(actual[field]).toBeCloseTo(expected[field], 9);
  }
}

describe('#1642 Body Pose effective Part and Bone application', () => {
  it('renames in place and saves a separate mirror without changing the performance', () => {
    const f = fixture();
    const left = randomUUID(), right = randomUUID(), orphan = randomUUID();
    const rig = withBones(f.project, f.characterId, [
      { id: left, parentBoneId: null, semanticSlot: 'hand.L', restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { id: right, parentBoneId: left, semanticSlot: 'hand.R', restLocal: { x: 12, y: 0, rotationDeg: 0 } },
      { id: orphan, parentBoneId: left, semanticSlot: 'foot.L', restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    ]);
    const address = { shotId: f.shotId, layerId: f.layerId, timeMs: 500 };
    const moved = new CharacterBoneService().applyBonePose(rig, { ...address, boneId: left }, { [P.angle]: 20 });
    const poseId = randomUUID();
    const saved = saveCharacterBodyPose(moved, { ...address, boneIds: [left, orphan] }, 'Left', [], () => poseId);
    const original = adaptiveCharacterOf(saved, f.characterId).bodyPoses![0]!;
    const renamed = renameCharacterBodyPose(saved, address, poseId, ' Reach ');
    expect(adaptiveCharacterOf(renamed, f.characterId).bodyPoses).toEqual([{ ...original, name: 'Reach' }]);
    expect(renameCharacterBodyPose(renamed, address, poseId, 'Reach')).toBe(renamed);
    expect(() => duplicateCharacterBodyPoseMirrored(renamed, address, poseId, 'reach')).toThrow();
    const copy = duplicateCharacterBodyPoseMirrored(renamed, address, poseId, 'Right');
    expect(copy.omittedCount).toBe(1);
    expect(copy.poseId).not.toBe(poseId);
    expect(copy.project.shots).toEqual(saved.shots);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(copy.project)));
    const [first, second] = adaptiveCharacterOf(reopened, f.characterId).bodyPoses!;
    expect(first).toEqual({ ...original, name: 'Reach' });
    expect(second).toMatchObject({ id: copy.poseId, name: 'Right', bones: [{ boneId: right, pose: { rotationDeg: -20 } }] });
    const reapplied = planCharacterBodyPose(reopened, address, copy.poseId);
    expect(reapplied.targetBoneIds).toEqual([right]);
    expect(planCharacterBodyPose(reopened, address, poseId, { partIds: [], boneIds: [] }).project).toBe(reopened);
  });

  it('stores the counterpart Part name with its mirrored identity', () => {
    const f = fixture(), [left, right] = f.partIds;
    const named = ProjectSchema.parse({ ...f.project, characters: f.project.characters.map(row => row.id !== f.characterId || row.mode !== 'adaptive-parts' ? row : {
      ...row, parts: row.parts.map(part => part.partId === left ? { ...part, displayName: '左手' }
        : part.partId === right ? { ...part, displayName: '右手' } : part),
    }) });
    const address = { shotId: f.shotId, layerId: f.layerId, timeMs: 500 };
    const poseId = randomUUID();
    const saved = saveCharacterBodyPose(named, address, '举左手', [left!], () => poseId);
    const mirror = duplicateCharacterBodyPoseMirrored(saved, address, poseId, '举右手');
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(mirror.project)));
    expect(adaptiveCharacterOf(reopened, f.characterId).bodyPoses?.map(pose =>
      pose.parts.map(part => [part.partId, part.partName]))).toEqual([[[left, '左手']], [[right, '右手']]]);
  });

  it('mirrors only the selected wrist onto the opposite private source and rejects a stale owner', () => {
    const f = fixture();
    const root = randomUUID(), left = randomUUID(), right = randomUUID();
    const rig = withBones(f.project, f.characterId, [
      { id: root, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { id: left, parentBoneId: root, semanticSlot: 'hand.L', partId: f.partIds[0], restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { id: right, parentBoneId: root, semanticSlot: 'hand.R', partId: f.partIds[1], restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    ]);
    const address = { shotId: f.shotId, layerId: f.layerId, timeMs: 500 };
    const keyed = new CharacterBoneService().applyBonePose(rig, { ...address, boneId: left }, { [P.x]: 10, [P.y]: 20, [P.angle]: 12 });
    const poseId = randomUUID(), actionId = randomUUID(), eventId = randomUUID(), copyId = randomUUID();
    const saved = saveCharacterBodyPose(keyed, { ...address, boneIds: [left, root] }, 'Wrist', [], () => poseId);
    const action = saveCharacterBodyPoseAsAction(saved, address,
      { kind: 'pose', poseId, durationMs: 1000 }, 'Wrist action', () => actionId);
    const placed = upsertCharacterActionEvent(action, f.shotId, f.layerId, { actionId, startMs: 0, endMs: 1000 }, () => eventId);
    const copy = duplicateCharacterActionForInstance(placed, { shotId: f.shotId, layerId: f.layerId, eventId }, () => copyId).project;
    const placement = { mirrorX: true, boneIds: [left], privateAction: { eventId, expectedActionId: copyId } };
    const result = planCharacterBodyPose(copy, address, poseId, placement).project;
    expect(result.shots).toEqual(copy.shots);
    const actor = adaptiveCharacterOf(result, f.characterId);
    expect(actor.actions?.find(row => row.id === actionId)).toEqual(adaptiveCharacterOf(placed, f.characterId).actions?.[0]);
    const edited = actor.actions?.find(row => row.id === copyId);
    if (!edited || !('kind' in edited)) throw new Error('Missing copy');
    const rightValues = edited.boneTracks!.filter(row => row.boneId === right).map(row =>
      [row.property, row.keys.find(key => key.timeMs === 500)?.value]);
    expect(Object.fromEntries(rightValues)).toMatchObject({ [P.x]: -10, [P.y]: 20, [P.angle]: -12 });
    expect(edited.boneTracks?.filter(row => row.boneId === root)).toEqual(
      (adaptiveCharacterOf(copy, f.characterId).actions?.find(row => row.id === copyId) as typeof edited).boneTracks?.filter(row => row.boneId === root));
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result)));
    expect(layerOf(reopened, f.layerId).layer.characterBonePose?.find(bone => bone.boneId === right)?.values)
      .toMatchObject({ offsetX: -10, offsetY: 20 });
    const priorRight = planCharacterBodyPose(copy, address, poseId, placement).project;
    const selective = planCharacterBodyPose(priorRight, address, poseId, { ...placement, properties: [P.x] }).project;
    const actionSelective = saveCharacterBodyPoseAsAction(saved, address, {
      kind: 'pose', poseId, durationMs: 1000, placement: { mirrorX: true, boneIds: [left], properties: [P.x] },
    }, 'Only horizontal');
    const latest = adaptiveCharacterOf(actionSelective, f.characterId).actions?.at(-1);
    expect(latest && 'kind' in latest && latest.boneTracks?.map(track => track.property)).toEqual([P.x]);
    expect(adaptiveCharacterOf(selective, f.characterId).actions).toEqual(adaptiveCharacterOf(priorRight, f.characterId).actions);
    const rightAuthored = new CharacterBoneService().applyBonePose(saved, { ...address, boneId: right }, { [P.x]: 0, [P.y]: 35, [P.angle]: 8 });
    const rightOnlyX = planCharacterBodyPose(rightAuthored, address, poseId, { mirrorX: true, boneIds: [left], properties: [P.x] }).project;
    expect(layerOf(rightOnlyX, f.layerId).layer.characterBonePose?.find(bone => bone.boneId === right)?.values)
      .toMatchObject({ offsetX: -10, offsetY: 35, rotationDeg: 8 });
    expect(() => planCharacterBodyPose(copy, address, poseId, { ...placement, privateAction: { eventId, expectedActionId: actionId } }))
      .toThrow(/已变化/);
  });

  it('keeps native curves when saving a range and only samples a composite on explicit bake', () => {
    const f = fixture();
    const address = { shotId: f.shotId, layerId: f.layerId, timeMs: 500 };
    const keyed = motion.apply(f.project, { ...address, autoKey: true, partId: f.partId }, { [P.x]: 30 });
    const authored = ProjectSchema.parse({ ...keyed, shots: keyed.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
      layer.id !== f.layerId ? layer : { ...layer, shotMotion: { ...layer.shotMotion!,
        tracks: layer.shotMotion!.tracks.map(track => ({ ...track, keys: track.keys.map((key, i) =>
          i === 0 ? { ...key, interpolationToNext: 'ease-in' } : key) })) } }) })) });
    const range = { startMs: 0, endMs: 500, partIds: [f.partId], boneIds: [] };
    const native = saveCharacterBodyPoseAsAction(authored, address, { kind: 'range', ...range }, 'Native');
    const baked = saveCharacterBodyPoseAsAction(native, address, { kind: 'bake', ...range }, 'Baked');
    expect(baked.shots).toEqual(authored.shots);
    const [editable, rasterized] = adaptiveCharacterOf(baked, f.characterId).actions!;
    if (!editable || !('kind' in editable) || !rasterized || !('kind' in rasterized)) throw new Error('Missing actions');
    expect(editable.tracks.find(track => track.property === P.x)?.keys[0]?.interpolationToNext).toBe('ease-in');
    expect(rasterized.tracks.find(track => track.property === P.x)?.keys).toHaveLength(13);
    expect(rasterized.tracks.find(track => track.property === P.x)?.keys.at(-1)?.value).toBeCloseTo(30);
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(baked)))).toEqual(baked);
  });

  it('retains compact capture evidence, pinned phase frames and the dense alternative', () => {
    const f = fixture();
    const address = { shotId: f.shotId, layerId: f.layerId, timeMs: 500 };
    const keyed = motion.apply(f.project, { ...address, autoKey: true, partId: f.partId }, { [P.x]: 30 });
    const range = { kind: 'bake' as const, startMs: 0, endMs: 500, partIds: [f.partId], boneIds: [] };
    const reference = { id: randomUUID(), name: 'Approved reference', kind: 'video' as const,
      relativePath: 'assets/reference.gif', mimeType: 'image/gif', width: 16, height: 16, sha256: 'a'.repeat(64),
      videoTiming: { codec: 'gif' as const, timeBase: { numerator: 1, denominator: 1000 }, startTick: 10,
        endTick: 1020, presentationTicks: [10, 120, 250, 450, 600], hasAudio: false } };
    const withReference = ProjectSchema.parse({ ...keyed, assets: [...keyed.assets, reference] });
    const compact = saveCharacterBodyPoseAsAction(withReference, address, {
      ...range, compact: true, retainedSourceTimesMs: [250],
      reference: { kind: 'video', assetId: reference.id, startMs: 100 },
    }, 'Compact');
    const dense = saveCharacterBodyPoseAsAction(compact, address, range, 'Dense');
    expect(dense.shots).toEqual(keyed.shots);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(dense)));
    const [first, second] = adaptiveCharacterOf(reopened, f.characterId).actions!;
    if (!first || !second || !('kind' in first) || !('kind' in second)) throw new Error('Missing actions');
    expect(first.captureSource).toEqual({ mode: 'bake', projectId: f.project.id,
      shotId: f.shotId, layerId: f.layerId, startFrame: 0, endFrame: 12,
      media: { selection: { kind: 'video', assetId: reference.id, startMs: 100 }, sourceHashes: [reference.sha256], firstFrame: 0, lastFrame: 4 } });
    expect(first.tracks.find(track => track.property === P.x)?.keys.filter(key => [0, 250, 500].includes(key.timeMs))
      .map(({ timeMs }) => timeMs)).toEqual([0, 250, 500]);
    expect(second.tracks.find(track => track.property === P.x)?.keys).toHaveLength(13);
  });

  it('reopens the exact final still when the authoring clock persists rounded milliseconds', () => {
    const f = fixture();
    const address = { shotId: f.shotId, layerId: f.layerId, timeMs: 83 };
    const keyed = motion.apply(f.project, { ...address, autoKey: true, partId: f.partId }, { [P.x]: 30 });
    const stills = ['a', 'b', 'c', 'd'].map((digit) => ({
      id: randomUUID(), name: digit, kind: 'image', relativePath: `assets/${digit}.png`,
      mimeType: 'image/png', width: 16, height: 16, usage: 'uncategorized', keywords: [], sha256: digit.repeat(64),
    }));
    const withReference = ProjectSchema.parse({ ...keyed, assets: [...keyed.assets, ...stills] });
    const range = { kind: 'range' as const, startMs: 0, endMs: 83, partIds: [f.partId], boneIds: [] };
    const capture = saveCharacterBodyPoseAsAction(withReference, address, {
      ...range, reference: { kind: 'stills', assetIds: stills.slice(0, 3).map(asset => asset.id),
        fps: 24, startMs: 0, sampleIndex: 0 },
    }, 'Three stills');
    const offsetCapture = saveCharacterBodyPoseAsAction(capture, address, {
      ...range, reference: { kind: 'stills', assetIds: stills.map(asset => asset.id),
        fps: 24, startMs: 1000 / 24, sampleIndex: 1 },
    }, 'Offset stills');
    const actions = adaptiveCharacterOf(ProjectSchema.parse(JSON.parse(JSON.stringify(offsetCapture))), f.characterId).actions;
    expect(actions?.map(action => 'captureSource' in action ? action.captureSource?.media : null)).toEqual([
      expect.objectContaining({ firstFrame: 0, lastFrame: 2 }),
      expect.objectContaining({ firstFrame: 1, lastFrame: 3 }),
    ]);
  });

  it('keeps the exact final video frame when advancing from a nonzero selected sample', () => {
    const f = fixture();
    const address = { shotId: f.shotId, layerId: f.layerId, timeMs: 42 };
    const keyed = motion.apply(f.project, { ...address, autoKey: true, partId: f.partId }, { [P.x]: 30 });
    const video = { id: randomUUID(), name: 'CFR reference', kind: 'video',
      relativePath: 'assets/reference.mp4', mimeType: 'video/mp4', width: 16, height: 16,
      sha256: 'a'.repeat(64), videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 24 },
        startTick: 20, endTick: 27, presentationTicks: [20, 21, 22, 23, 24, 25, 26], hasAudio: false } };
    const project = ProjectSchema.parse({ ...keyed, assets: [...keyed.assets, video] });
    const captured = saveCharacterBodyPoseAsAction(project, address, {
      kind: 'range', startMs: 0, endMs: 42, partIds: [f.partId], boneIds: [],
      reference: { kind: 'video', assetId: video.id, startMs: 4000 / 24, sampleIndex: 4 },
    }, 'One frame');
    const action = adaptiveCharacterOf(ProjectSchema.parse(JSON.parse(JSON.stringify(captured))), f.characterId).actions?.[0];
    expect(action).toMatchObject({ captureSource: { media: { firstFrame: 4, lastFrame: 5 } } });
  });

  it('captures the displayed Part pose and does not double it or write on a same-frame reapply', () => {
    const f = fixture();
    const address = { shotId: f.shotId, layerId: f.layerId, partId: f.partId, timeMs: 500, editScope: 'instance' as const };
    const a = motion.apply(f.project, { ...address, autoKey: false }, {
      [P.x]: 30, [P.y]: -10, [P.angle]: 26, [P.sx]: 1.5, [P.sy]: 0.75,
    });
    const poseId = randomUUID();
    const saved = saveCharacterBodyPose(a, address, 'Effective Part', [f.partId], () => poseId);
    expect(adaptiveCharacterOf(saved, f.characterId).bodyPoses?.[0]?.parts[0]?.referencePivot).toBeDefined();
    expect(planCharacterBodyPose(saved, { ...address, autoKey: true }, poseId).project).toBe(saved);
    expect(planCharacterBodyPose(saved, { ...address, autoKey: false }, poseId).project).toBe(saved);
  });

  it('destinations with a different base or existing keys reach the same pose without changing the other owner', () => {
    const f = fixture();
    const a = { shotId: f.shotId, layerId: f.layerId, partId: f.partId, timeMs: 500, editScope: 'instance' as const };
    const b = { ...a, layerId: f.layerB };
    const editedA = motion.apply(f.project, { ...a, autoKey: false }, {
      [P.x]: 34, [P.y]: 12, [P.angle]: 26, [P.sx]: 1.6, [P.sy]: 0.7,
    });
    const poseId = randomUUID();
    const saved = saveCharacterBodyPose(editedA, a, 'Transfer', [f.partId], () => poseId);
    const expected = matrix(saved, f.layerId, f.partId);
    const bWithBase = motion.apply(saved, { ...b, autoKey: false }, { [P.x]: -18, [P.y]: 8, [P.sx]: 1.25, [P.sy]: 1.25 });
    const keyed = planCharacterBodyPose(bWithBase, { ...b, autoKey: true }, poseId);
    expect(keyed.unrepresentablePartIds).toEqual([]);
    equalMatrix(matrix(keyed.project, f.layerB, f.partId), expected);
    expect(characterMotionValues(keyed.project, { ...b, autoKey: false })).toEqual(characterMotionValues(bWithBase, { ...b, autoKey: false }));
    expect(characterMotionValues(keyed.project, { ...b, autoKey: true })[P.x]).toBeCloseTo(52);
    equalMatrix(matrix(keyed.project, f.layerId, f.partId), expected);
    expect(keyed.project.characters).toEqual(saved.characters);

    const keyedB = motion.apply(saved, { ...b, timeMs: 0, autoKey: true }, {
      [P.x]: 11, [P.y]: 8, [P.angle]: -14, [P.sx]: 0.8, [P.sy]: 0.8,
    });
    const before = keyedB.shots[0]!.layers.find(({ id }) => id === b.layerId)!.shotMotion;
    const rebased = planCharacterBodyPose(keyedB, { ...b, autoKey: false }, poseId);
    expect(rebased.unrepresentablePartIds).toEqual([]);
    equalMatrix(matrix(rebased.project, f.layerB, f.partId), expected);
    expect(rebased.project.shots[0]!.layers.find(({ id }) => id === b.layerId)!.shotMotion).toEqual(before);
    equalMatrix(matrix(rebased.project, f.layerId, f.partId), expected);
    expect(rebased.project.characters).toEqual(saved.characters);
  });

  it('skips an unrepresentable rotated nonuniform destination without writing an approximation', () => {
    const f = fixture();
    const a = { shotId: f.shotId, layerId: f.layerId, partId: f.partId, timeMs: 500, editScope: 'instance' as const };
    const b = { ...a, layerId: f.layerB };
    const poseId = randomUUID();
    const saved = saveCharacterBodyPose(f.project, a, 'Neutral', [f.partId], () => poseId);
    const changes = { [P.angle]: 31, [P.sx]: 2, [P.sy]: 1 };
    const bWithBase = motion.apply(saved, { ...b, autoKey: false }, changes);
    const keyed = planCharacterBodyPose(bWithBase, { ...b, autoKey: true }, poseId);
    expect(keyed.unrepresentablePartIds).toEqual([f.partId]);
    expect(keyed.project).toBe(bWithBase);
    const bWithKeys = motion.apply(saved, { ...b, autoKey: true }, changes);
    const rebased = planCharacterBodyPose(bWithKeys, { ...b, autoKey: false }, poseId);
    expect(rebased.unrepresentablePartIds).toEqual([f.partId]);
    expect(rebased.project).toBe(bWithKeys);
  });

  it('solves a base beneath an active action’s calibrated pivot without editing its source', () => {
    const f = fixture();
    const a = { shotId: f.shotId, layerId: f.layerId, partId: f.partId, timeMs: 500, editScope: 'instance' as const };
    const b = { ...a, layerId: f.layerB };
    const actionId = randomUUID();
    const character = adaptiveCharacterOf(f.project, f.characterId);
    character.actions = [{
      id: actionId, name: 'Calibrated reach', kind: 'layered',
      partPivotOffsets: [{ partId: f.partId, offset: { x: 31, y: -14 } }],
      tracks: [{ partId: f.partId, property: P.angle, keys: [
        { timeMs: 0, value: -15, interpolationToNext: 'linear' },
        { timeMs: 1000, value: -15, interpolationToNext: 'linear' },
      ] }],
    }];
    const source = motion.apply(ProjectSchema.parse(f.project), { ...a, autoKey: false }, {
      [P.x]: 38, [P.y]: -10, [P.angle]: 30, [P.sx]: 1.7, [P.sy]: 0.65,
    });
    const poseId = randomUUID();
    const saved = saveCharacterBodyPose(source, a, 'Calibrated transfer', [f.partId], () => poseId);
    const playing = upsertCharacterActionEvent(saved, f.shotId, f.layerB, { actionId, startMs: 0, endMs: 1000 });
    const applied = planCharacterBodyPose(playing, { ...b, autoKey: false }, poseId);
    expect(applied.unrepresentablePartIds).toEqual([]);
    equalMatrix(matrix(applied.project, f.layerB, f.partId), matrix(saved, f.layerId, f.partId));
    expect(applied.project.characters).toEqual(playing.characters);
    expect(applied.project.shots[0]!.timelineEvents).toEqual(playing.shots[0]!.timelineEvents);
    expect(applied.project.shots[0]!.layers.find(({ id }) => id === f.layerB)?.shotMotion).toBeUndefined();
  });

  it('retains the relative meaning of old presets without a reference pivot', () => {
    const f = fixture();
    const b = { shotId: f.shotId, layerId: f.layerB, partId: f.partId, timeMs: 500, editScope: 'instance' as const };
    const poseId = randomUUID();
    adaptiveCharacterOf(f.project, f.characterId).bodyPoses = [{
      id: poseId, name: 'Legacy relative', parts: [{ partId: f.partId, properties: { [P.x]: 12 } }],
    }];
    const base = motion.apply(ProjectSchema.parse(f.project), { ...b, autoKey: false }, { [P.x]: 25 });
    const planned = planCharacterBodyPose(base, { ...b, autoKey: true }, poseId);
    const moved = matrix(planned.project, f.layerB, f.partId);
    const still = matrix(base, f.layerB, f.partId);
    expect(characterMotionValues(planned.project, { ...b, autoKey: true })[P.x]).toBe(12);
    expect(moved.tx - still.tx).toBeCloseTo(12);
    expect(adaptiveCharacterOf(planned.project, f.characterId).bodyPoses?.[0]?.parts[0]?.referencePivot).toBeUndefined();
  });

  it('subtracts the existing Bone keys when applying a saved effective Bone pose base-only', () => {
    const f = fixture();
    const boneId = randomUUID();
    const bones = new CharacterBoneService();
    const a = { shotId: f.shotId, layerId: f.layerId, timeMs: 500, boneId };
    const b = { ...a, layerId: f.layerB };
    const rigged = withBones(f.project, f.characterId, [{ id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } }]);
    const authored = bones.applyBonePose(rigged, { ...a, autoKey: false }, {
      [P.x]: 24, [P.y]: 10, [P.angle]: 31, [P.sx]: 1.5, [P.sy]: 0.8,
    });
    const poseId = randomUUID();
    const saved = saveCharacterBodyPose(authored, { ...a, boneIds: [boneId] }, 'Effective Bone', [], () => poseId);
    const keyedB = bones.applyBonePose(saved, b, {
      [P.x]: 8, [P.y]: -2, [P.angle]: 11, [P.sx]: 2, [P.sy]: 0.5,
    });
    const planned = planCharacterBodyPose(keyedB, { ...b, autoKey: false }, poseId).project;
    expect(characterBonePoseValues(planned, { ...b, autoKey: false })).toMatchObject({
      [P.x]: 16, [P.y]: 12, [P.angle]: 20, [P.sx]: 0.75, [P.sy]: 1.6,
    });
    expect(characterBonePoseValues(planned, b)).toEqual(characterBonePoseValues(keyedB, b));
    expect(layerOf(planned, f.layerB).layer.characterBonePose).toEqual(layerOf(authored, f.layerId).layer.characterBonePose);
  });
});
