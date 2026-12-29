import type { ImageAsset } from '../models/asset';
import type { Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { frameTimeMs } from '../timeline/frame-grid';
import { saveRecoloredSkin } from './CharacterSkinRecolorService';
import { upsertCharacterSkinEvent } from './CharacterSkinAndMigrationService';
import type { SupplementBrief } from '../../shared/part-supplement-api';

export function placeSupplement(project: Project, brief: SupplementBrief, image: ImageAsset, skinId: string) {
  const { shotId, target, first, last } = brief;
  assertShotEditable(project, shotId);
  if (target.kind !== 'part') throw new Error('请在角色出场选择手型或袖口。');
  const { layer, project: saved } = saveRecoloredSkin(project, {
    kind: 'skin-recolor', shotId, layerId: target.layerId, sourceSkinId: target.skinId,
    skinName: '补件 · F' + first + '–' + last,
    parts: [{ partId: target.partId, sourceAssetId: target.assetId, sourceSha256: target.sha256,
      operation: { kind: 'replace', assetId: image.id, sha256: image.sha256! } }],
  }, skinId, [image]);
  const shot = project.shots.find(item => item.id === shotId)!;
  const start = frameTimeMs(first, project.fps), end = frameTimeMs(last + 1, project.fps);
  let draft = upsertCharacterSkinEvent(saved, shotId, layer.id, start, skinId).project;
  if (end < shot.durationMs && !shot.timelineEvents.some(event =>
    event.type === 'character-skin' && event.layerId === layer.id && event.startMs === end)) {
    draft = upsertCharacterSkinEvent(draft, shotId, layer.id, end, target.skinId).project;
  }
  return { layer, project: draft };
}
