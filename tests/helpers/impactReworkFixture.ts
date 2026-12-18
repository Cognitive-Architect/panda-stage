import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import type { CharacterBone } from '../../src/domain/models/character';
import type { ImpactReworkEdit, ImpactReworkLocator, ImpactReworkProtection } from '../../src/domain/models/impactRework';
import { ProjectSchema } from '../../src/domain/models/project';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { ShotService } from '../../src/domain/services/ShotService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { buildBoneFixture, withBones, withClip } from './boneTreeFixtures';

const id = (n: number) => 'cd990000-0000-4000-8400-' + String(n).padStart(12, '0');
export const CUE = id(4), ARM = id(5), HAND = id(6), TABLE = id(7), CUP = id(8), MARK = id(9),
  HIT = id(10), PREVIOUS_SOUND = id(11), NEW_SOUND = id(12), CLIP = id(13), CUP_EVENT = id(14),
  SEQ = id(15), FIRST = id(16), SECOND = id(17), OPENING = id(18), NEXT = id(19);

export function impactReworkFixture() {
  const base = buildBoneFixture(3);
  const bones: CharacterBone[] = [
    { id: id(1), restLocal: { x: 500, y: 280, rotationDeg: 0 }, parentBoneId: null },
    { id: id(2), name: '肩', restLocal: { x: -60, y: 0, rotationDeg: 0 }, parentBoneId: id(1) },
    { id: ARM, name: '前臂', restLocal: { x: 70, y: 45, rotationDeg: 0 }, parentBoneId: id(2), minDeg: -120, maxDeg: 120 },
    { id: HAND, name: '右手', semanticSlot: 'hand.R', restLocal: { x: 85, y: -20, rotationDeg: 0 },
      parentBoneId: ARM, partId: base.partIds[2]!, length: 30 },
  ];
  const avatar = withClip(withBones(base.project, base.characterId, bones), base.shotId, base.layerId);
  const shot = avatar.shots.find(row => row.id === base.shotId)!;
  const prop = shot.layers.find(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId)!;
  const performer = evaluateShotAtTime(shot, 0, avatar).layers.find(row => row.id === base.layerId)!;
  const hand = performer.characterBonePose!.find(row => row.boneId === HAND)!.world;
  const center = createCharacterPartAnimationClip(avatar, base.shotId, base.layerId).adaptiveBasis.fixedCharacterCenter;
  const contact = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(performer, center), { x: hand.tx, y: hand.ty });
  const extended = new ShotService().create(new ShotService().create(avatar, { name: '锁定开门', durationMs: 35_000 }),
    { name: '后镜停顿', durationMs: 1000 });
  const [opening, next] = extended.shots.slice(-2);
  const project = ProjectSchema.parse({ ...extended,
    assets: [...avatar.assets, ...[PREVIOUS_SOUND, NEW_SOUND].map((id, i) => ({
      id, kind: 'audio', name: i ? '新撞击声' : '原撞击声', relativePath: 'assets/sound' + i + '.wav',
      mimeType: 'audio/wav', durationMs: 2000, sha256: (i ? '1' : '0').repeat(64),
    }))],
    shots: extended.shots.map(row => row.id !== shot.id ? row : { ...row, durationMs: 10_000,
      layers: [...row.layers, { ...prop, id: TABLE, name: '木桌', x: contact.x, y: contact.y + 2, zIndex: 12,
        scaleX: 1, scaleY: 1, rotationDeg: 0, contactMarks: [{ id: MARK, name: '桌面拍点', kind: 'ground',
          start: { x: -40, y: 0 }, end: { x: 40, y: 0 } }] },
      { ...prop, id: CUP, name: '桌上杯子', x: contact.x + 120, y: contact.y, zIndex: 13 }],
      timelineEvents: [...row.timelineEvents, { id: CUP_EVENT, type: 'visibility', layerId: CUP,
        startMs: frameTimeMs(120), endMs: frameTimeMs(122), visible: true }],
      timelineMarkers: [{ id: HIT, name: '实拍桌', timeMs: 5000 }],
      audioClips: [{ id: CLIP, assetId: PREVIOUS_SOUND, name: '拍桌声音', role: 'sfx', startMs: 5000, endMs: 5200, offsetMs: 100, volume: 1 }],
      effectCues: [{ id: CUE, name: '拍桌联动', driver: { kind: 'marker', id: HIT }, sourceLayerId: base.layerId,
        anchorLayerId: TABLE, lastDriverMs: 5000, layerIds: [], eventIds: [CUP_EVENT], audioClipIds: [CLIP] }],
    }),
    editorialSequences: [{ id: SEQ, name: '长于 43 秒的审片', occurrences: [
      { id: OPENING, shotId: opening!.id, sourceInMs: 0, sourceOutMs: 35_000 },
      { id: FIRST, shotId: shot.id, sourceInMs: 0, sourceOutMs: 5500 },
      { id: SECOND, shotId: shot.id, sourceInMs: 0, sourceOutMs: 8000, rate: 2 },
      { id: NEXT, shotId: next!.id, sourceInMs: 0, sourceOutMs: 1000 },
    ] }], activeEditorialSequenceId: SEQ,
  });
  const locator: ImpactReworkLocator = { projectId: project.id, sequenceId: SEQ, occurrenceId: SECOND, shotId: shot.id,
    sequenceTimeMs: 43_000, sourceTimeMs: 5000, startMs: 40_500, endMs: 44_500, sourceInMs: 0, sourceOutMs: 8000, rate: 2, reverse: false };
  const slap: Extract<ImpactReworkEdit, { kind: 'slap' }> = { kind: 'slap', actorLayerId: base.layerId, handBoneId: HAND,
    tableLayerId: TABLE, supportMarkId: MARK, markerId: HIT, cueId: CUE, cupLayerId: CUP, strength: 'medium', delayFrames: 0 };
  const sound: Extract<ImpactReworkEdit, {kind: 'sound'}> = { kind: 'sound', clipId: CLIP, expectedAssetId: PREVIOUS_SOUND, assetId: NEW_SOUND };
  const ranges: ImpactReworkProtection[] = [
    { label: '锁定开门', kind: 'both', startMs: 0, endMs: 2000 },
    { label: '两秒静默', kind: 'sound', startMs: 2000, endMs: 4000 },
  ];
  return { project, locator, slap, sound, ranges };
}
