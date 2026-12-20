import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import type { CharacterBone } from '../../src/domain/models/character';
import { ProjectSchema } from '../../src/domain/models/project';
import type { PropHandoff } from '../../src/domain/models/propHandoff';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { CharacterBoneService } from '../../src/domain/services/CharacterBoneService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { LayerService } from '../../src/domain/services/LayerService';
import { buildBoneFixture, withBones, withClip } from './boneTreeFixtures';

export function handoffFixture(options?: { withSupportPart: true }) {
  const id = () => crypto.randomUUID();
  const base = buildBoneFixture(options?.withSupportPart ? 4 : 3);
  const root = id(), shoulder = id(), arm = id(), hand = id();
  const marks = [id(), id()];
  const supportBone = options?.withSupportPart ? id() : undefined;
  const thigh = id(), shin = id();
  const bones: CharacterBone[] = [
    { id: root, restLocal: { x: 500, y: 280, rotationDeg: 0 }, parentBoneId: null },
    { id: shoulder, name: '肩', restLocal: { x: -60, y: 0, rotationDeg: 0 }, parentBoneId: root,
      ...(supportBone ? { partId: base.partIds[1]! } : {}) },
    { id: arm, name: '前臂', restLocal: { x: 70, y: 45, rotationDeg: 0 }, parentBoneId: shoulder, minDeg: -120, maxDeg: 120 },
    { id: hand, name: '右手', semanticSlot: 'hand.R', restLocal: { x: 85, y: -20, rotationDeg: 0 },
      parentBoneId: arm, partId: base.partIds[2]!, length: 30 },
    ...(supportBone ? [
      { id: thigh, parentBoneId: root, restLocal: { x: 12, y: 30, rotationDeg: 0 } },
      { id: shin, parentBoneId: thigh, restLocal: { x: 14, y: 60, rotationDeg: 0 } },
      { id: supportBone, parentBoneId: shin, semanticSlot: 'foot.L' as const,
        restLocal: { x: -6, y: 75, rotationDeg: 0 }, partId: base.partIds[3]! },
    ] : []),
  ];
  const avatar = withClip(withBones(base.project, base.characterId, bones), base.shotId, base.layerId);
  const placed = new LayerService().createFromAdaptiveCharacter(avatar, base.shotId, base.characterId, { x: 656, y: 450 });
  const shot = placed.project.shots.find(row => row.id === base.shotId)!;
  const prop = shot.layers.find(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId)!;
  const performer = evaluateShotAtTime(shot, 0, avatar).layers.find(row => row.id === base.layerId)!;
  const leaf = performer.characterBonePose!.find(row => row.boneId === hand)!.world;
  const center = createCharacterPartAnimationClip(avatar, base.shotId, base.layerId).adaptiveBasis.fixedCharacterCenter;
  const gripPosition = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(performer, center), { x: leaf.tx, y: leaf.ty });
  const chickenId = id();
  const assetId = prop.source.kind === 'asset' ? prop.source.assetId : undefined;
  const asset = placed.project.assets.find(row => row.id === assetId)!;
  const project = ProjectSchema.parse({ ...placed.project, assets: [...placed.project.assets, { ...asset, id: chickenId, name: '鸡腿' }], shots: placed.project.shots.map(row => row.id !== shot.id ? row : {
    ...row, layers: row.layers.map(layer => layer.id !== prop.id ? layer : { ...layer,
      source: { kind: 'asset', assetId: chickenId }, x: gripPosition.x, y: gripPosition.y, scaleX: 1, scaleY: 1, rotationDeg: 0,
      contactMarks: marks.map((markId, i) => ({ id: markId, name: i ? '第二握点' : '第一握点', kind: 'grip', start: { x: 3 + i * 7, y: 3 } })),
    }),
  }) });
  const input: PropHandoff = {
    propId: prop.id, first: { actorId: base.layerId, handId: hand, markId: marks[0]!, graspFrame: 1, releaseFrame: 7 },
    second: { actorId: placed.layer.id, handId: hand, markId: marks[1]!, graspFrame: 2, releaseFrame: 10 },
    leadSwitchFrame: 4, flightEndFrame: 14, releasePush: { x: 8, y: -3 },
  };
  const boneService = new CharacterBoneService();
  const manual = [
    { layerId: input.first.actorId, timeMs: frameTimeMs(12), value: 4 },
    { layerId: input.second.actorId, timeMs: frameTimeMs(13), value: -4 },
  ].reduce((current, fix) => boneService.applyBonePose(current,
    { shotId: shot.id, layerId: fix.layerId, boneId: arm, timeMs: fix.timeMs, autoKey: true },
    { 'transform.rotationDeg': fix.value }), project);
  return { project: manual, shotId: shot.id, input, supportBone, sleevePart: base.partIds[1]!, handPart: base.partIds[2]! };
}
