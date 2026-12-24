import type { CharacterPart, CharacterBone } from '../../src/domain/models/character';
import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { ProjectSchema } from '../../src/domain/models/project';
import type { CharacterReachInput } from '../../src/domain/models/characterReach';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { CharacterEndEffectorLockService } from '../../src/domain/services/CharacterEndEffectorLockService';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { seatSupportFixture, FOOT } from './seatSupportFixture';

const id = (n: number) => 'd17a0000-0000-4000-8000-' + String(n).padStart(12, '0');
export const REACH_UPPER = id(1), REACH_LOWER = id(2), REACH_HAND = id(3), GRIP_LAYER = id(4), GRIP_MARK = id(5);
export function characterReachFixture(delta: { x: number; y: number }) {
  const fixture = seatSupportFixture();
  const { shotId, layerId } = fixture.input;
  const performer = fixture.project.shots[0]!.layers.find(row => row.id === layerId)!;
  if (performer.source.kind !== 'character') throw Error('fixture');
  const actor = fixture.project.characters.find(row => row.id === (performer.source.kind === 'character' && performer.source.characterId));
  if (actor?.mode !== 'adaptive-parts') throw Error('fixture');
  const root = actor.bones!.find(row => row.parentBoneId === null)!;
  const sourceActionId = id(6), sourceEventId = id(7);
  let project = ProjectSchema.parse({ ...fixture.project, characters: fixture.project.characters.map(row => row.id === actor.id ? {
    ...actor, bones: [...actor.bones!,
      { id: REACH_UPPER, parentBoneId: root.id, semanticSlot: 'upperArm.R', restLocal: { x: 0, y: 0, rotationDeg: 0 }, minDeg: -180, maxDeg: 180 },
      { id: REACH_LOWER, parentBoneId: REACH_UPPER, semanticSlot: 'lowerArm.R', restLocal: { x: 100, y: 0, rotationDeg: 0 }, minDeg: -180, maxDeg: 180 },
      { id: REACH_HAND, parentBoneId: REACH_LOWER, semanticSlot: 'hand.R', restLocal: { x: 100, y: 0, rotationDeg: 0 }, partId: actor.parts[1]!.partId },
    ], actions: [{ id: sourceActionId, kind: 'layered', name: '原动作', tracks: [], boneTracks: [{ boneId: root.id, property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 2000, value: 0, interpolationToNext: 'linear' }] }] }],
  } : row), shots: fixture.project.shots.map(shot => ({ ...shot, layers: shot.layers.map(row => row.id === layerId ? { ...row, shotMotion: undefined } : row) })) });
  const clip = createCharacterPartAnimationClip(project, shotId, layerId);
  project = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(row => row.id === layerId ? { ...row, shotMotion: clip } : row) })) });
  project = upsertCharacterActionEvent(project, shotId, layerId, { actionId: sourceActionId, startMs: 0, endMs: 2000 }, () => sourceEventId);
  const sample = (base: typeof project, frame: number, boneId = REACH_HAND) => {
    const pose = evaluateShotAtTime(base.shots.find(row => row.id === shotId)!, frameTimeMs(frame, base.fps), base).layers.find(row => row.id === layerId)!;
    const bone = pose.characterBonePose!.find(row => row.boneId === boneId)!;
    return pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(pose, clip.adaptiveBasis.fixedCharacterCenter), { x: bone.world.tx, y: bone.world.ty });
  };
  const hand = sample(project, 6), foot = sample(project, 6, FOOT);
  const prop = project.shots[0]!.layers.find(row => row.source.kind === 'asset' && row.id !== project.shots[0]!.backgroundLayerId)!;
  project = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: [...shot.layers, {
    ...prop, id: GRIP_LAYER, name: '帐篷', depth: 0, x: hand.x + delta.x, y: hand.y + delta.y, scaleX: 1, scaleY: 1,
    rotationDeg: 0, zIndex: 50, shotMotion: undefined, contactMarks: [{ id: GRIP_MARK, kind: 'grip', name: '握点', start: { x: 0, y: 0 } }],
  }] })) });
  project = new CharacterEndEffectorLockService().addLock(project, { shotId, layerId }, { boneId: FOOT, space: 'stage', target: foot });
  // Seat fixture's foot role is now explicitly confirmed for the rehearsal.
  project = ProjectSchema.parse({ ...project, characters: project.characters.map(row => row.id === actor.id && row.mode === 'adaptive-parts'
    ? { ...row, bones: row.bones!.map(bone => bone.id === FOOT ? { ...bone, semanticSlot: 'foot.L' } : bone) } : row) });
  const input: CharacterReachInput = { shotId, layerId, handBoneId: REACH_HAND, sourceEventId, targetLayerId: GRIP_LAYER, gripMarkId: GRIP_MARK,
    approachFrame: 2, contactFrame: 6, recoveryFrame: 10, posture: 'standing' };
  return { project, input, sample, hand, foot, seat: fixture.input };
}

export function walkingReachFixture() {
  const far = characterReachFixture({ x: 30, y: 0 });
  const shot = far.project.shots[0]!;
  const layer = shot.layers.find(row => row.id === far.input.layerId)!;
  if (layer.source.kind !== 'character') throw Error('fixture');
  const actorId = layer.source.characterId;
  const actor = far.project.characters.find(row => row.id === actorId)!;
  if (actor.mode !== 'adaptive-parts') throw Error('fixture');
  const root = actor.bones!.find(bone => bone.parentBoneId === null)!;
  const image = far.project.assets.find(row => row.kind === 'image')!;
  if (image.kind !== 'image') throw Error('fixture');
  const id = (n: number) => 'bd060000-0000-4000-8000-' + String(n).padStart(12, '0');
  const legAssets = [70, 20].map((height, i) => ({ ...image, id: id(i + 1), name: 'Leg ' + height,
    relativePath: 'assets/reach-leg-' + height + '.png', width: 24, height }));
  const parts: CharacterPart[] = Array.from({ length: 6 }, (_, i) => {
    const segment = i % 3;
    return { partId: id(10 + i), assetId: legAssets[segment === 2 ? 1 : 0]!.id,
      source: { kind: 'manual', sourceId: 'bound-leg:' + i }, drawOrder: actor.parts.length + i, visible: true,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 24, height: segment === 2 ? 20 : 70 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: root.restLocal.x + (i < 3 ? -22 : 23), ty: root.restLocal.y + [0,59,119][segment]! } };
  });
  const bones: CharacterBone[] = parts.map((part, i) => {
    const segment = i % 3;
    return { id: id(20 + i), parentBoneId: segment === 0 ? root.id : id(19 + i), partId: part.partId,
      semanticSlot: (['upperLeg','lowerLeg','foot'][segment] + (i < 3 ? '.L' : '.R')) as CharacterBone['semanticSlot'],
      restLocal: { x: segment === 0 ? (i < 3 ? -22 : 23) : 0, y: segment === 0 ? 0 : 59, rotationDeg: 0 } };
  });
  const project = ProjectSchema.parse({ ...far.project, assets: [...far.project.assets, ...legAssets],
    characters: far.project.characters.map(row => row.id === actorId ? { ...actor,
      parts: [...actor.parts, ...parts], bones: [...actor.bones!.map(bone => bone.id === FOOT ? { ...bone, semanticSlot: undefined } : bone), ...bones],
      actions: actor.actions?.map(action => 'kind' in action ? { ...action, boneTracks: [{ ...action.boneTracks![0]!, boneId: REACH_UPPER }] } : action),
    } : row),
    shots: far.project.shots.map(s => ({ ...s, layers: s.layers.map(row => row.id === layer.id ? { ...row, shotMotion: undefined, endEffectorLocks: undefined } : row) })) });
  const input = { ...far.input, approachFrame: 14, contactFrame: 18, recoveryFrame: 22,
    walkApproach: { startFrame: 0, endFrame: 40, distance: 30 } };
  return { project, input, layerId: layer.id };
}
