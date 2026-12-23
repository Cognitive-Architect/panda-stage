import { ProjectSchema, LayerService } from '../../src/domain';
import { AudioClipService } from '../../src/domain/services/AudioClipService';
import { buildBoneFixture } from './boneTreeFixtures';

export function crowdReactionFixture(count = 6) {
  const base = buildBoneFixture(1), actionId = crypto.randomUUID(), soundAsset = crypto.randomUUID();
  let project = ProjectSchema.parse({ ...base.project, assets: [...base.project.assets, { id: soundAsset, kind: 'audio', name: '群声', mimeType: 'audio/wav', relativePath: 'crowd.wav', durationMs: 1000, sha256: 'a'.repeat(64) }],
    characters: base.project.characters.map(row => row.id === base.characterId ? { ...row, actions: [{ id: actionId, name: '转头', kind: 'layered', tracks: [{ partId: base.partIds[0], property: 'transform.rotationDeg', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 250, value: 40, interpolationToNext: 'linear' }] }] }] } : row),
    shots: base.project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === base.layerId ? { ...layer, x: 120, y: 320, scaleX: 0.1, scaleY: 0.1 } : layer) })) });
  const layers = new LayerService(), ids = [base.layerId];
  for (let i = 1; i < count; i++) {
    const created = layers.createFromAdaptiveCharacter(project, base.shotId, base.characterId, { x: 120 + i * 30, y: 320 });
    ids.push(created.layer.id);
    project = ProjectSchema.parse({ ...created.project, shots: created.project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === created.layer.id
      ? { ...layer, scaleX: 0.1, scaleY: 0.1, name: `群演${i + 1}` } : layer) })) });
  }
  project = new AudioClipService().create(project, { shotId: base.shotId, assetId: soundAsset, role: 'sfx', startMs: 0, name: '独立群声' });
  return { ...base, project, ids, actionId, clipId: project.shots[0]!.audioClips[0]!.id };
}
