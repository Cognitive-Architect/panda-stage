import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { ProjectSchema } from '../../src/domain/models/project';
import type { EnsembleExchangeCapture } from '../../src/domain/models/ensembleExchange';
import { planPropHandoff } from '../../src/domain/services/PropHandoffService';
import { planPropRebound } from '../../src/domain/services/PropReboundService';
import { ShotService } from '../../src/domain/services/ShotService';
import { AudioClipService } from '../../src/domain/services/AudioClipService';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { handoffFixture } from './propHandoffFixture';

export function ensembleExchangeFixture() {
  const id = () => crypto.randomUUID();
  const base = handoffFixture(), ref = base.input;
  const shot = base.project.shots.find(row => row.id === base.shotId)!;
  const prop = shot.layers.find(row => row.id === ref.propId)!;
  const table = { layerId: id(), markId: id() }, plate = { layerId: id(), markId: id() }, reactionId = id();
  const oldSfx = id(), newSfx = id(), paperId = id();
  const tableImage = id(), plateImage = id(), reactionImage = id();
  if (prop.source.kind !== 'asset') throw new Error('fixture prop image missing');
  const propAssetId = prop.source.assetId;
  const propAsset = base.project.assets.find(row => row.id === propAssetId)!;
  let project = ProjectSchema.parse({ ...base.project, assets: [
    ...base.project.assets, { ...propAsset, id: paperId, name: '工资条', relativePath: 'assets/payroll.png' },
    { ...propAsset, id: tableImage, name: '桌面', relativePath: 'assets/table.png' },
    { ...propAsset, id: plateImage, name: '盘子', relativePath: 'assets/plate.png' },
    { ...propAsset, id: reactionImage, name: '反应', relativePath: 'assets/reaction.png' },
    ...[oldSfx, newSfx].map((assetId, index) => ({ id: assetId, name: index ? '纸落桌' : '鸡腿落桌', kind: 'audio',
      mimeType: 'audio/wav', relativePath: 'assets/clip' + index + '.wav', durationMs: 1500, sha256: '0'.repeat(64) })),
  ], shots: base.project.shots.map(row => row.id !== shot.id ? row : { ...row, layers: [...row.layers,
    { ...prop, id: table.layerId, source: { kind: 'asset', assetId: tableImage }, name: '桌面', x: prop.x + 130, y: prop.y + 100, zIndex: 20,
      contactMarks: [{ id: table.markId, kind: 'ground', name: '桌触线', start: { x: -20, y: 0 }, end: { x: 80, y: 0 } }] },
    { ...prop, id: plate.layerId, source: { kind: 'asset', assetId: plateImage }, name: '盘子', x: prop.x + 220, y: prop.y + 60, zIndex: 21,
      contactMarks: [{ id: plate.markId, kind: 'grip', name: '盘点', start: { x: 0, y: 0 } }] },
    { ...prop, id: reactionId, source: { kind: 'asset', assetId: reactionImage }, name: '反应', x: prop.x + 140, zIndex: 22, visible: false, contactMarks: undefined },
  ] }) });
  project = new ShotService().duplicate(project, base.shotId);
  const target = project.shots[project.shots.findIndex(row => row.id === base.shotId) + 1]!;
  const source = project.shots.find(row => row.id === base.shotId)!;
  const map = (layerId: string) => target.layers[source.layers.findIndex(row => row.id === layerId)]!;
  const nextProp = map(ref.propId), nextTable = map(table.layerId), nextPlate = map(plate.layerId);
  const targetFirst = map(ref.first.actorId), targetSecond = map(ref.second.actorId);
  const secondDef = id(), firstDef = id(), firstVoice = id(), secondVoice = id();
  const actorIds = new Set([ref.first.actorId, ref.second.actorId]);
  const scheme = project.characters.find(row => source.layers.some(layer => actorIds.has(layer.id) &&
    layer.source.kind === 'character' && layer.source.characterId === row.id))!;
  project = ProjectSchema.parse({ ...project, voiceProfiles: [...project.voiceProfiles,
    { id: firstVoice, name: '甲声', characterId: firstDef, locale: 'zh-CN' },
    { id: secondVoice, name: '乙声', characterId: secondDef, locale: 'zh-CN' },
  ], characters: [...project.characters,
    { ...scheme, id: firstDef, name: '换角甲', defaultVoiceProfileId: firstVoice }, { ...scheme, id: secondDef, name: '换角乙', defaultVoiceProfileId: secondVoice }],
    shots: project.shots.map(row => row.id !== target.id ? row : { ...row, layers: row.layers.map(layer => layer.id === nextProp.id
      ? { ...layer, name: '工资条', source: { kind: 'asset', assetId: paperId } }
      : layer.id === nextTable.id || layer.id === nextPlate.id
        ? { ...layer, x: layer.x + 45 }
        : layer.id === targetFirst.id || layer.id === targetSecond.id
          ? { ...layer, source: { ...(layer.source.kind === 'character' ? layer.source : {}), kind: 'character',
            characterId: layer.id === targetFirst.id ? firstDef : secondDef } }
          : layer) }) });
  const bodyId = id(), adaptedBodyId = id();
  if (scheme.mode !== 'adaptive-parts') throw new Error('expected adaptive cast');
  const bodyAction = (actionId: string) => ({
    id: actionId, name: '爭抢回肩', kind: 'layered' as const,
    tracks: [{ partId: scheme.parts[0]!.partId, property: 'transform.rotationDeg' as const,
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const }, { timeMs: 500, value: 1, interpolationToNext: 'linear' as const }],
    }],
  });
  project = ProjectSchema.parse({ ...project, characters: project.characters.map(row =>
    row.id === scheme.id ? { ...row, actions: [bodyAction(bodyId)] }
      : row.id === firstDef ? { ...row, actions: [bodyAction(adaptedBodyId)] } : row) });
  project = upsertCharacterActionEvent(project, base.shotId, ref.first.actorId, {
    actionId: bodyId, startMs: frameTimeMs(1), endMs: frameTimeMs(13),
  });
  const held = planPropHandoff(project, base.shotId, { ...ref, flightEndFrame: 11 }).project;
  const landingFrame = 26;
  const bounced = planPropRebound(held, { shotId: base.shotId, layerId: ref.propId, startFrame: 10,
    releaseDelayFrames: 0, landingFrame, table, plate, reaction: 'rebound', weight: 0.5, elasticity: 0.5, friction: 0.25,
    holdFrames: 2, keepHold: true, replaceInside: true,
  });
  if (bounced.status !== 'planned' || !bounced.contactFrame || !bounced.apexFrame) throw new Error('fixture bounce missing');
  const time = frameTimeMs(bounced.contactFrame), end = frameTimeMs(bounced.contactFrame + 2);
  const marked = setEffectMarker(bounced.project, base.shotId, { name: '已认可碰桌', timeMs: time });
  const clip = id(), event = id();
  const audio = new AudioClipService({ createId: () => clip }).create(marked.project, {
    shotId: base.shotId, assetId: oldSfx, role: 'sfx', startMs: time, endMs: end,
  });
  const cue = bindEffectCue({ ...audio, shots: audio.shots.map(row => row.id !== base.shotId ? row : { ...row, timelineEvents: [
    ...row.timelineEvents, { id: event, layerId: reactionId, type: 'visibility', visible: true, startMs: time, endMs: end },
  ] }) }, base.shotId, {
    driver: { kind: 'marker', id: marked.marker.id }, name: '源单次碰桌', sourceLayerId: ref.propId, anchorLayerId: table.layerId,
    eventIds: [event], layerIds: [], audioClipIds: [clip],
  });
  const sequenceId = id(), cutFrame = 23, staged = ProjectSchema.parse({ ...cue.project, editorialSequences: [{
    id: sequenceId, name: '源切镜参考', occurrences: [
      { id: id(), shotId: base.shotId, sourceInMs: 0, sourceOutMs: frameTimeMs(cutFrame) },
      { id: id(), shotId: base.shotId, sourceInMs: frameTimeMs(cutFrame), sourceOutMs: shot.durationMs },
    ],
  }] });
  const capture: EnsembleExchangeCapture = { ...{
    first: ref.first, second: ref.second, propId: ref.propId, table, plate, effectCueId: cue.cue.id,
    landingFrame, pauseFrame: bounced.apexFrame, pauseFrames: 2, cutFrame,
  } };
  return { project: staged, shotId: base.shotId, targetId: target.id, capture, sourceContact: bounced.contactFrame, adaptedBodyId,
    slotBindings: { first: targetFirst.id, second: targetSecond.id, prop: nextProp.id },
    config: { kind: 'full' as const, first: { handId: ref.first.handId, markId: nextProp.contactMarks![0]!.id },
      second: { handId: ref.second.handId, markId: nextProp.contactMarks![1]!.id },
      table: { layerId: nextTable.id, markId: nextTable.contactMarks![0]!.id }, plate: { layerId: nextPlate.id, markId: nextPlate.contactMarks![0]!.id },
      soundId: newSfx, reactionLayerId: map(reactionId).id, delayFirstFrames: 5, depthMode: 'preserve' as const },
  };
}
