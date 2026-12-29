import { LayerService } from './LayerService';
import type { SupplementArtwork } from '../models/supplement';
import type { ImageAsset } from '../models/asset';
import { ProjectSchema, type Project } from '../models/project';
import type { SupplementPlacement } from '../models/supplement';
import type { CharacterPartInstanceVisual } from '../models/layer';
import { resolveCharacterPartAttachmentAtTime } from '../character-part-instance';
import { CharacterPartAttachmentEventService } from './CharacterPartAttachmentEventService';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { recordPartSourceEvidence } from './PartSourceEvidenceService';
import { assertShotEditable } from '../models/shotFinal';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { saveRecoloredSkin } from './CharacterSkinRecolorService';
import { upsertCharacterSkinEvent } from './CharacterSkinAndMigrationService';
import type { SupplementBrief } from '../../shared/part-supplement-api';

type Part = Extract<SupplementBrief['target'], { kind: 'part' }>;

type Placement = { target: Part; image: ImageAsset; instance?: CharacterPartInstanceVisual };
type Switch = SupplementPlacement['switches'][number]['after'];

export function placeSupplement(project: Project, shotId: string, first: number, last: number,
  placements: Placement[], skinId: string) {
  assertShotEditable(project, shotId);
  const shot = project.shots.find(item => item.id === shotId)!;
  const start = frameTimeMs(first, project.fps), end = frameTimeMs(last + 1, project.fps);
  const keys = new CharacterPartAttachmentEventService();
  let draft = project;
  for (const { target, image, instance } of placements) {
    if (!instance) continue;
    const { layerId, partId } = target;
    const source = instance.source;
    if (source.kind !== 'image' || source.assetId !== target.assetId)
      throw new Error('出场换件已变化，请重新核对。');
    // The raster has exactly the active bitmap's pixel coordinates. Re-fitting
    // its bounds here would move an already registered wrist.
    const point = { shotId, layerId, partId };
    const previous = resolveCharacterPartAttachmentAtTime(shot.timelineEvents, layerId, partId, end);
    draft = keys.upsert(draft, { ...point, timeMs: start }, { kind: 'source',
      visual: { ...instance, source: { ...source, assetId: image.id } } });
    if (end < shot.durationMs && previous?.startMs !== end)
      draft = keys.upsert(draft, { ...point, timeMs: end }, previous?.attachment ?? { kind: 'inherit' });
  }
  const skins = placements.filter(row => !row.instance);
  return skins.length ? placeSkin(draft, shotId, first, last, skins, skinId) : draft;
}

function placeSkin(project: Project, shotId: string, first: number, last: number, placements: Placement[], skinId: string) {
  const target = placements[0]!.target;
  const { layer, project: saved } = saveRecoloredSkin(project, {
    kind: 'skin-recolor', shotId, layerId: target.layerId, sourceSkinId: target.skinId,
    skinName: '补件 · F' + first + '–' + last,
    parts: placements.map(({ target: slot, image }) => ({ partId: slot.partId, sourceAssetId: slot.assetId, sourceSha256: slot.sha256,
      operation: { kind: 'replace', assetId: image.id, sha256: image.sha256! } })),
  }, skinId, placements.map(row => row.image));
  const shot = project.shots.find(item => item.id === shotId)!;
  const start = frameTimeMs(first, project.fps), end = frameTimeMs(last + 1, project.fps);
  let draft = upsertCharacterSkinEvent(saved, shotId, layer.id, start, skinId).project;
  if (end < shot.durationMs && !shot.timelineEvents.some(event =>
    event.type === 'character-skin' && event.layerId === layer.id && event.startMs === end)) {
    draft = upsertCharacterSkinEvent(draft, shotId, layer.id, end, target.skinId).project;
  }
  return draft;
}

function events(project: Project, shotId: string, layerId: string) {
  return project.shots.find(shot => shot.id === shotId)?.timelineEvents.filter((event): event is Switch =>
    (event.type === 'character-skin' || event.type === 'character-part-attachment') && event.layerId === layerId) ?? [];
}

export function attachSupplementReceipt(original: Project, draft: Project, receipt: Omit<SupplementPlacement, 'switches'>) {
  const before = events(original, receipt.shotId, receipt.layerId);
  const switches = events(draft, receipt.shotId, receipt.layerId).flatMap(after => {
    const prior = before.find(event => event.id === after.id);
    return stableReceiptJson(prior) === stableReceiptJson(after) ? [] : [{ before: prior, after }];
  });
  if (!switches.length) throw new Error('试装没有改变指定时段。');
  let project = draft;
  for (const slot of receipt.slots) {
    if (original.assets.some(asset => asset.id === slot.assetId)) continue;
    project = recordPartSourceEvidence(project, slot.assetId, slot.sha256,
      { use: 'project-use', decision: 'allowed', basis: '本次补件试装已核对来源和工程使用许可' });
  }
  return ProjectSchema.parse({ ...project, supplementPlacements: [...project.supplementPlacements ?? [], { ...receipt, switches }] });
}

/** Native import allocates its own asset IDs. Remap only the staged images,
 * keeping the reviewed event IDs and every untouched formal object intact. */
export function materializeSupplement(base: Project, draft: Project, id: string, mapped: Map<string, ImageAsset>) {
  const artwork = draft.supplementArtwork?.find(row => row.id === id);
  if (artwork) {
    const image = mapped.get(artwork.assetId);
    if (!image || image.sha256 !== artwork.sha256) throw new Error('道具或地面补片未完整保存。');
    return ProjectSchema.parse({ ...base, shots:draft.shots.map(shot => shot.id !== artwork.shotId ? shot : { ...shot,
      layers:shot.layers.map(layer => layer.id === artwork.layerId && layer.source.kind === 'asset'
        ? { ...layer,source:{ ...layer.source,assetId:image.id } } : layer) }),
      partSourceEvidence:draft.partSourceEvidence?.map(row => row.assetId === artwork.assetId ? { ...row,assetId:image.id } : row),
      supplementArtwork:draft.supplementArtwork?.map(row => row.id === id ? { ...row,assetId:image.id } : row),
    });
  }
  const receipt = draft.supplementPlacements?.find(row => row.id === id);
  if (!receipt) throw new Error('缺少补件采用记录。');
  const slots = receipt.slots.map(slot => {
    const image = mapped.get(slot.assetId) ?? base.assets.find(asset => asset.id === slot.assetId && asset.kind === 'image');
    if (!image || image.sha256 !== slot.sha256) throw new Error('补件未完整保存。');
    return { ...slot, assetId: image.id };
  });
  const characters = draft.characters.map(character => {
    if (character.id !== receipt.characterId || character.mode !== 'adaptive-parts') return character;
    return { ...character, skins: character.skins?.map(skin => {
      if (!slots.some(slot => slot.skinId === skin.id)) return skin;
      return { ...skin, partImages: Object.fromEntries(Object.entries(skin.partImages ?? {}).map(([partId, visual]) => {
        const image = mapped.get(visual.assetId);
        return [partId, image ? { ...visual, assetId: image.id } : visual];
      })) };
    }) };
  });
  const switches = receipt.switches.map(change => {
    const { after } = change;
    if (after.type !== 'character-part-attachment' || after.attachment.kind !== 'source') return change;
    const { visual } = after.attachment, { source } = visual;
    if (source.kind !== 'image') return change;
    const image = mapped.get(source.assetId);
    if (!image) return change;
    return { ...change, after: { ...after, attachment: { ...after.attachment,
      visual: { ...visual, source: { ...source, assetId: image.id } } } } };
  });
  const shots = draft.shots.map(shot => shot.id !== receipt.shotId ? shot : { ...shot,
    timelineEvents: shot.timelineEvents.map(event => switches.find(row => row.after.id === event.id)?.after ?? event) });
  return ProjectSchema.parse({ ...base, characters, shots,
    partSourceEvidence: draft.partSourceEvidence?.map(note => {
      const asset = mapped.get(note.assetId);
      return asset ? { ...note, assetId: asset.id } : note;
    }),
    supplementPlacements: draft.supplementPlacements?.map(row => row.id === id ? { ...row, slots, switches } : row),
  });
}

function withdrawArtwork(project: Project, receipt: SupplementArtwork) {
  const { shotId,layerId } = receipt;
  assertShotEditable(project,shotId);
  const shot=project.shots.find(row => row.id===shotId);
  const layer=shot?.layers.find(row => row.id===layerId);
  if (!shot || !layer || layer.source.kind!=='asset' || layer.source.assetId!==receipt.assetId ||
      project.assets.find(row => row.id===receipt.assetId)?.sha256!==receipt.sha256 ||
      layer.shotMotion?.tracks.length || shot.timelineEvents.some(event => event.layerId===layerId && !receipt.visibilityEvents.includes(event.id)))
    throw new Error('这件道具或补片已有修改，请先保留手修版本。');
  const next=new LayerService().deleteLayer(project,shotId,layerId);
  const unchanged=(current:typeof shot) => ({ ...current,
    layers:current.layers.filter(item => item.id!==layerId).map(item=>({...item,zIndex:0})).sort((a,b)=>a.id.localeCompare(b.id)),
    timelineEvents:current.timelineEvents.filter(event=>event.layerId!==layerId) });
  if (stableReceiptJson(unchanged(shot)) !== stableReceiptJson(unchanged(next.shots.find(row=>row.id===shotId)!)))
    throw new Error('其他图层或对白仍借用这里，请先调整关联。');
  return { layer,project:ProjectSchema.parse({ ...next,
    supplementArtwork:project.supplementArtwork?.map(row => row.id===receipt.id ? {...row,withdrawn:true} : row) }) };
}

export function withdrawSupplement(project: Project, shotId: string, placementId: string) {
  const artwork = project.supplementArtwork?.find(row => row.id === placementId && row.shotId === shotId && !row.withdrawn);
  if (artwork) return withdrawArtwork(project,artwork);
  const receipt = project.supplementPlacements?.find(row => row.id === placementId && row.shotId === shotId && !row.withdrawn);
  if (!receipt) throw new Error('找不到这次已采用的补件。');
  assertShotEditable(project, shotId);
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === receipt.layerId);
  const character = project.characters.find(row => row.id === receipt.characterId);
  if (!shot || !layer || layer.locked || layer.source.kind !== 'character' ||
      layer.source.characterId !== receipt.characterId || character?.mode !== 'adaptive-parts')
    throw new Error('原出场已锁定或移除，未撤回。');
  const current = events(project, shotId, layer.id);
  // Removing the return key could extend a newer hand edit past this phase.
  for (const event of current) {
    if (event.type !== 'character-part-attachment' ||
        !receipt.slots.some(slot => slot.skinId === null && slot.partId === event.partId) ||
        receipt.switches.some(change => change.after.id === event.id)) continue;
    if (receipt.sources.some(({ applied }) => applied.target.kind === 'part' && applied.target.partId === event.partId &&
        event.startMs >= frameTimeMs(applied.first, project.fps) && event.startMs <= frameTimeMs(applied.last, project.fps)))
      throw new Error('补件区间内已有新的换件键。已保留手修，可另试原件。');
  }
  for (const { after, before } of receipt.switches) {
    if (after.layerId !== layer.id || (before && (before.id !== after.id || before.layerId !== layer.id || before.startMs !== after.startMs ||
        before.type !== after.type || before.type === 'character-part-attachment' &&
        (after.type !== before.type || before.partId !== after.partId))) ||
        stableReceiptJson(current.find(item => item.id === after.id)) !== stableReceiptJson(after))
      throw new Error('F' + frameIndexForTimeMs(after.startMs, project.fps) + ' 已调整造型切换。已保留手修，可另试原件。');
  }
  for (const slot of receipt.slots) {
    const intact = slot.skinId === null
      ? receipt.switches.some(({ after }) => after.type === 'character-part-attachment' && after.partId === slot.partId &&
        after.attachment.kind === 'source' && after.attachment.visual.source.kind === 'image' &&
        after.attachment.visual.source.assetId === slot.assetId)
      : !layer.characterAppearance?.partImages?.[slot.partId] &&
        character.skins?.find(row => row.id === slot.skinId)?.partImages?.[slot.partId]?.assetId === slot.assetId;
    if (!intact || project.assets.find(row => row.id === slot.assetId)?.sha256 !== slot.sha256)
      throw new Error('同一部位已有手修，已保留当前版本。请改选其他部位或另试原件。');
  }
  const timelineEvents = shot.timelineEvents.flatMap(event => {
    const change = receipt.switches.find(row => row.after.id === event.id);
    return change ? change.before ? [change.before] : [] : [event];
  });
  return { layer, project: ProjectSchema.parse({ ...project,
    shots: project.shots.map(row => row.id === shotId ? { ...row, timelineEvents } : row),
    supplementPlacements: project.supplementPlacements?.map(row => row.id === placementId ? { ...row, withdrawn: true } : row),
  }) };
}
