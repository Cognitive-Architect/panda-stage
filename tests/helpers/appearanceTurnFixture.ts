import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import type { AppearanceTurnInput } from '../../src/domain/models/appearanceTurn';
import type { CharacterBone } from '../../src/domain/models/character';
import { ProjectSchema } from '../../src/domain/models/project';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { LayerService } from '../../src/domain/services/LayerService';
import { buildBoneFixture, withBones, withClip } from './boneTreeFixtures';
import { IDS } from '../unit/domain/testProject';

export function appearanceTurnFixture() {
  const id = () => crypto.randomUUID();
  const base = buildBoneFixture(4);
  const root = id(), head = id(), shoulder = id(), hand = id(), knee = id(), foot = id();
  const ground = id(), surface = id(), grip = id(), target = id(), side = id();
  const bones: CharacterBone[] = [
    { id: root, restLocal: { x: 250, y: 240, rotationDeg: 0 }, parentBoneId: null },
    { id: head, semanticSlot: 'head', restLocal: { x: 5, y: -90, rotationDeg: 0 }, parentBoneId: root, partId: base.partIds[0] },
    { id: shoulder, restLocal: { x: 20, y: -20, rotationDeg: 0 }, parentBoneId: root },
    { id: hand, semanticSlot: 'hand.R', restLocal: { x: 90, y: 20, rotationDeg: 0 }, parentBoneId: shoulder, partId: base.partIds[2] },
    { id: knee, restLocal: { x: 0, y: 90, rotationDeg: 0 }, parentBoneId: root },
    { id: foot, semanticSlot: 'foot.L', restLocal: { x: 10, y: 110, rotationDeg: 0 }, parentBoneId: knee, partId: base.partIds[3] },
  ];
  const rigged = withClip(withBones(base.project, base.characterId, bones), base.shotId, base.layerId);
  const shot = rigged.shots.find(row => row.id === base.shotId)!;
  const prop = shot.layers.find(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId)!;
  const pose = evaluateShotAtTime(shot, 0, rigged).layers.find(row => row.id === base.layerId)!;
  const center = createCharacterPartAnimationClip(rigged, base.shotId, base.layerId).adaptiveBasis.fixedCharacterCenter;
  const coords = (boneId: string) => {
    const world = pose.characterBonePose!.find(row => row.boneId === boneId)!.world;
    return pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(pose, center), { x: world.tx, y: world.ty });
  };
  const floorPosition = coords(foot), gripPosition = coords(hand), headPosition = coords(head);
  const depth = pose.effectiveDepth ?? 0;
  const fitted = ProjectSchema.parse({ ...rigged,
    characters: rigged.characters.map(row => row.id !== base.characterId ? row : { ...row, skins: [{
      id: side, name: '侧脸', partImages: { [base.partIds[0]!]: { kind: 'image', assetId: IDS.assetChar2,
        imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      } },
    }] }),
    shots: rigged.shots.map(row => row.id !== base.shotId ? row : { ...row, layers: [
      ...row.layers.map(layer => layer.id !== prop.id ? layer : { ...layer, name: '手持鸡腿',
        x: gripPosition.x, y: gripPosition.y, depth, scaleX: 1, scaleY: 1, rotationDeg: 0,
        contactMarks: [{ id: grip, name: '握柄', kind: 'grip', start: { x: 0, y: 0 } }],
      }),
      { ...prop, id: ground, name: '地面', depth, x: floorPosition.x, y: floorPosition.y, rotationDeg: 0, scaleX: 1, scaleY: 1, zIndex: 10,
        contactMarks: [{ id: surface, name: '地线', kind: 'ground', start: { x: -15, y: 0 }, end: { x: 15, y: 0 } }],
      },
      { ...prop, id: target, name: '视线目标', depth, x: headPosition.x + 250, y: headPosition.y, zIndex: 11 },
    ] }),
  });
  const project = new LayerService().setParentKey(fitted, base.shotId, prop.id, 0, base.layerId, {
    target: { kind: 'character-part', partId: base.partIds[2]! }, depthMode: 'preserve',
  });
  const input: AppearanceTurnInput = {
    layerId: base.layerId, skinId: side, switchFrame: 7, endFrame: 13,
    supports: [{ boneId: foot, layerId: ground, markId: surface }],
    grip: { handBoneId: hand, propLayerId: prop.id, markId: grip },
    look: { headBoneId: head, targetLayerId: target, frontAxisDeg: 0, turnedAxisDeg: 0 },
  };
  return { project, input, shotId: base.shotId };
}
