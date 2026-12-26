import { ProjectSchema, type Layer } from '../../src/domain';
import { buildProject, IDS } from '../unit/domain/testProject';

export function facePlacementFixture() {
  const raw = buildProject(), source = raw.shots[0]!, actor = source.layers.find(l => l.id === IDS.layerChar)!;
  const id = () => crypto.randomUUID();
  const faceId = id(), faceActor = id(), normal = id(), grin = id(), voice = id();
  const expression = (layerId: string, time: number) => ({
    id: id(), type: 'expression', layerId, expressionId: grin, startMs: time, endMs: time,
  });
  const face: Layer = { ...actor, name: '神女表情', id: faceId,
    source: { kind: 'character', characterId: faceActor, expressionId: normal },
    x: 490, y: 578, scaleX: 0.4, scaleY: 0.4, zIndex: 3, parentLayerId: actor.id,
    parentSpaceOffset: { a: 2, b: 0, c: 0, d: 2, tx: -1000, ty: -1200 } };
  const next: Layer = { ...actor, id: id(), x: 700, y: 450, scaleX: 1, scaleY: 1, flipX: true, rotationDeg: 25, zIndex: 0 };
  const cover = { ...source.layers.find(l => l.id === IDS.layerAsset)!, id: id(), zIndex: 1 };
  const third: Layer = { ...actor, id: id(), x: 900, y: 204, zIndex: 0 };
  const tuned = { ...face, id: id(), x: 520, zIndex: 1, parentLayerId: third.id };
  const project = ProjectSchema.parse({ ...raw, characters: [...raw.characters, {
    ...raw.characters[0], id: faceActor, name: '表情', defaultExpressionId: normal, defaultVoiceProfileId: voice,
    expressions: [{ id: normal, name: '普通', assetId: IDS.assetChar }, { id: grin, name: '假笑', assetId: IDS.assetChar2 }],
  }], voiceProfiles: [...raw.voiceProfiles, { ...raw.voiceProfiles[0], id: voice, characterId: faceActor }],
  shots: [
    { ...source, layers: [...source.layers, face], timelineEvents: [expression(faceId, 500)] },
    { ...source, name: '镜头二', id: id(), backgroundLayerId: null, layers: [next, cover], timelineEvents: [
      { type: 'move', id: id(), layerId: next.id, startMs: 0, endMs: 1000, from: { x: 700, y: 450 }, to: { x: 890, y: 540 }, easing: 'linear' }] },
    { ...source, name: '镜头三', id: id(), backgroundLayerId: null, layers: [third, tuned], timelineEvents: [expression(tuned.id, 750)] },
  ] });
  return { project, shotId: source.id, layerId: faceId, faceActor,
    add: { shotId: project.shots[1]!.id, bodyLayerId: next.id },
    adjust: { shotId: project.shots[2]!.id, bodyLayerId: third.id, faceLayerId: tuned.id } };
}
