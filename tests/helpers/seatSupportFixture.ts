import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import type { CharacterBone } from '../../src/domain/models/character';
import { ProjectSchema } from '../../src/domain/models/project';
import type { SeatSupportInput } from '../../src/domain/models/seatSupport';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { buildBoneFixture, withBones, withClip } from './boneTreeFixtures';

const id = (n: number) => 'cf990000-0000-4000-8100-' + String(n).padStart(12, '0');
export const SEAT = id(1), FLOOR = id(2), HIP = id(3), BACK = id(4), CHAIR_SEAT = id(5), CHAIR_BACK = id(6), FOOT_REST = id(7);
export const FOOT = id(11);

export function seatSupportFixture() {
  const base = buildBoneFixture(4);
  const bones: CharacterBone[] = [
    { id: id(8), parentBoneId: null, restLocal: { x: 500, y: 200, rotationDeg: 0 } },
    { id: id(9), parentBoneId: id(8), restLocal: { x: -60, y: 80, rotationDeg: 0 } },
    { id: id(10), parentBoneId: id(9), restLocal: { x: 35, y: 100, rotationDeg: 0 } },
    { id: FOOT, parentBoneId: id(10), restLocal: { x: -35, y: 100, rotationDeg: 0 }, partId: base.partIds[3]! },
  ];
  const rigged = withClip(withBones(base.project, base.characterId, bones), base.shotId, base.layerId);
  const shot = rigged.shots.find(row => row.id === base.shotId)!;
  const performer = shot.layers.find(row => row.id === base.layerId)!;
  const prop = shot.layers.find(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId)!;
  const actorLayer = { ...performer, x: 400, y: 500, scaleX: 1, scaleY: 1, rotationDeg: 0, flipX: false, depth: 0,
    contactMarks: [
      { id: HIP, name: '臀', kind: 'grip' as const, start: { x: 0, y: 0 } },
      { id: BACK, name: '背', kind: 'grip' as const, start: { x: -20, y: -60 } },
    ] };
  const stage = ProjectSchema.parse({ ...rigged, shots: [{ ...shot, layers: shot.layers.map(row => row.id === base.layerId ? actorLayer : row) }] });
  const pose = evaluateShotAtTime(stage.shots[0]!, 0, stage).layers.find(row => row.id === base.layerId)!;
  const ankle = pose.characterBonePose!.find(row => row.boneId === FOOT)!.world;
  const actorStage = characterEndEffectorLayerStageMatrix(pose, createCharacterPartAnimationClip(stage, base.shotId, base.layerId).adaptiveBasis.fixedCharacterCenter);
  const foot = pointThroughContactMatrix(actorStage, { x: ankle.tx, y: ankle.ty });
  const project = ProjectSchema.parse({ ...stage, shots: [{ ...stage.shots[0]!, layers: [...stage.shots[0]!.layers,
    { ...prop, id: SEAT, name: '带轮办公椅', x: 401, y: 500, zIndex: 10, contactMarks: [
      { id: CHAIR_SEAT, name: '座面', kind: 'seat', start: { x: -50, y: 0 }, end: { x: 50, y: 0 } },
      { id: CHAIR_BACK, name: '靠背', kind: 'ground', start: { x: -20, y: -90 }, end: { x: -20, y: -30 } },
    ], shotMotion: { tracks: [{ target: { kind: 'layer', layerId: SEAT }, property: 'transform.offsetX', keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: frameTimeMs(5), value: 0, interpolationToNext: 'linear' },
      { timeMs: frameTimeMs(12), value: 14, interpolationToNext: 'linear' },
      { timeMs: frameTimeMs(17), value: 160, interpolationToNext: 'linear' },
    ] }] } },
    { ...prop, id: FLOOR, name: '地面', x: foot.x, y: foot.y, zIndex: 11, contactMarks: [
      { id: FOOT_REST, name: '脚底地面', kind: 'grip', start: { x: 0, y: 0 } },
    ] },
  ] }] });
  const input: SeatSupportInput = { shotId: base.shotId, layerId: base.layerId, seatLayerId: SEAT,
    hipMarkId: HIP, backMarkId: BACK, seatMarkId: CHAIR_SEAT, chairBackMarkId: CHAIR_BACK,
    approachFrame: 2, sitFrame: 5, releaseFrame: 13, recoveryFrame: 23, reaction: 'hover', reactionDelayFrames: 2,
  };
  return { project, input, foot };
}
