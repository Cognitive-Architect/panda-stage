import type { Project, Shot } from '../models';
import { ProjectSchema } from '../models/project';
import type { CrowdCastEdit, CrowdPilot } from '../models/crowdReaction';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { upsertCharacterActionEvent } from '../services/CharacterActionEventService';
import { placeLayerWithOptions } from '../services/LayerPlacementService';
import type { LayerService } from '../services/LayerService';
import { assertRecolorSource } from '../services/PartSourceEvidenceService';
import { editShotTake, listShotTakes, preserveShotTakes } from '../services/ShotTakeService';
import { frameTimeMs } from '../timeline/frame-grid';
import { placeWorkshopPiece } from '../services/GraphicWorkshopPiece';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';

const words = (text: string) => Array.from(new Set(text.toLowerCase().split(/[、，,\s]+/).filter(Boolean)));
type Profile = CrowdPilot['profiles'][number];
type Seat = CrowdPilot['seats'][number];

export function crowdAttachments(project: Project, shot: Shot, characterId: string, timeMs: number) {
  const actors = shot.layers.filter(row => row.source.kind === 'character' && row.source.characterId === characterId);
  const posed = evaluateShotAtTime(shot, timeMs, project);
  return shot.layers.filter(row => row.parentAttachment && !row.parentKeys?.length && (row.source.kind === 'asset' ||
    row.source.kind === 'animation') && actors.some(actor => actor.id === row.parentLayerId) &&
    posed.layers.some(layer => layer.id === row.id && layer.visible && layer.opacity > 0));
}

function dossier(project: Project, profile: Profile, index: number) {
  const actor = project.characters.find(row => row.id === profile.characterId);
  if (!actor) throw Error('候选角色已移除，请重新挑选。');
  const art = actor.mode === 'adaptive-parts' ? actor.parts.map(part => part.assetId) :
    [actor.mode === 'composite' ? actor.bodyAssetId : actor.baseAssetId,
      actor.expressions.find(row => row.id === actor.defaultExpressionId)?.assetId];
  const sources = art.filter(Boolean).map(id => project.assets.find(asset => asset.id === id));
  const key = sources.length ? sources.map(asset => asset?.sha256 ?? asset?.id).join('/') : actor.id;
  return { actor, profile, sources, key, index, tags: [profile.style, profile.look, actor.name].join(' ').toLowerCase() };
}
function orderCandidates(candidates: ReturnType<typeof dossier>[], brief: string[], seat: Seat, used: string[]) {
  const role = words(seat.role ?? '');
  const matching = candidates.filter(row => !seat.characterId || seat.characterId === row.actor.id);
  const score = (row: typeof candidates[number]) => {
    const count = used.filter(key => key === row.key).length;
    return brief.filter(tag => row.tags.includes(tag)).length * 4 +
      role.filter(tag => row.tags.includes(tag)).length * 2 -
      (seat.near && count ? 5 : 0) - count / 100;
  };
  const best = matching.sort((a, b) => score(b) - score(a))[0];
  if (!best) throw Error('指定座位的人选不在本次名单。');
  return best;
}

function addMember(project: Project, shot: Shot, seat: Seat, selected: ReturnType<typeof dossier>,
  index: number, frame: number, service: LayerService) {
  const { profile, actor, sources } = selected;
  const available = (id: string) => {
    const image = project.assets.find(row => row.id === id);
    if (!image || image.kind !== 'image') throw Error('演员或道具用图已失效。');
    assertRecolorSource(project, image);
  };
  for (const source of sources) if (source) available(source.id);
  const position = { x: seat.x, y: seat.y };
  const created = placeLayerWithOptions(project, shot.id, { kind: 'character', characterId: actor.id },
    { position, initialScale: seat.scale }, available, service);
  const id = created.layer.id;
  let next = service.renameContentLayers(created.project, shot.id, new Map([[id, actor.name + ' · 客' + (index + 1)]]));
  if (profile.attachmentLayerIds?.length) {
    const timeMs = frameTimeMs(frame, project.fps);
    const choices = crowdAttachments(project, shot, actor.id, timeMs);
    const selected = new Set(profile.attachmentLayerIds);
    // Take the chosen face/prop as seen now, without replaying the donor's later visibility switches.
    const source = { ...project, shots: project.shots.map(row => row.id === shot.id ? {
      ...row, timelineEvents: row.timelineEvents.filter(event => event.type !== 'visibility' || !selected.has(event.layerId)),
    } : row) };
    for (const layerId of selected) {
      if (!choices.some(row => row.id === layerId)) throw Error('请重新选择当前可见的随身件。');
      const step = { id: layerId, piece: { shotId: shot.id, layerId, kind: 'assembly' as const } };
      next = placeWorkshopPiece(next, { shotId: shot.id, layerId: id }, step,
        { name: '试穿', timeMs, steps: [step] }, undefined, [], source, true).project;
    }
  }
  if (profile.propAssetId) {
    const prop = placeLayerWithOptions(next, shot.id, { kind: 'image', assetId: profile.propAssetId },
      { position: { x: position.x + 70 * seat.scale, y: position.y }, initialScale: seat.scale }, available, service);
    next = service.setParent(prop.project, shot.id, prop.layer.id, id, frameTimeMs(frame, project.fps));
  }
  if (profile.actionId) {
    const startMs = frameTimeMs(frame + index * 2, project.fps);
    const endMs = Math.min(shot.durationMs, frameTimeMs(frame + index * 2 + 12, project.fps));
    if (endMs <= startMs) throw Error('此处放不下错峰动作，请选较早一帧。');
    next = upsertCharacterActionEvent(next, shot.id, id, { actionId: profile.actionId, startMs, endMs, name: '群演错峰反应' });
  }
  return { project: next, id };
}

export function planCrowdCast(project: Project, shot: Shot, edit: CrowdCastEdit, timeMs: number, service: LayerService) {
  const { brief, profiles, seats } = edit;
  if (shot.sharedSceneLink) throw Error('请选择独立镜头。');
  const controller = shot.layers.find(row => row.id === edit.controllerId && row.source.kind === 'control');
  const old = controller?.crowdPilot;
  if ((edit.controllerId || edit.shuffle) && (!old || controller?.locked)) throw Error('请先采用一版小样，并核对控制层锁定。');
  const pinned = edit.pinned ?? old?.pinned ?? [];
  const members = old?.members.map(row => ({ ...row })) ?? [];
  const tags = words(brief);
  const candidates = profiles.map((row, index) => dossier(project, row, index));
  const used: string[] = [];
  const seen: string[] = [];
  const near: string[] = [];
  const assigned = new Set<number>();
  const note = (candidate: typeof candidates[number], seat: Seat) => {
    used.push(candidate.key);
    seen.push(candidate.tags);
    if (seat.near) near.push(candidate.key);
  };
  const available = members.filter(row => {
    const actor = shot.layers.find(layer => layer.id === row.id);
    if (!seats[row.seat] || !actor || actor.source.kind !== 'character' || actor.source.characterId !== profiles[row.profile]?.characterId)
      throw Error('小样座位或角色有变化，请重新排一版。');
    assigned.add(row.seat);
    note(candidates[row.profile]!, seats[row.seat]!);
    return !actor.locked && !pinned.includes(row.id) && !actor.shotMotion && !actor.parentKeys?.length &&
      !actor.endEffectorLocks?.length && resolveLayerParentBindingAtTime(actor, timeMs).parentLayerId === controller?.id &&
      !shot.layers.some(child => child.parentLayerId === actor.id && child.locked);
  });
  if (pinned.some(id => !members.some(row => row.id === id))) throw Error('请核对要保留的成员。');
  const takes = listShotTakes(project, shot.id) ?? [];
  let version = 1;
  while (takes.some(row => row.name === '群演小样 ' + version)) version++;
  const base = old ? project : editShotTake(project, shot.id, { kind: 'fork', name: '群演小样 ' + version });
  let next = base;
  if (edit.shuffle) {
    if (available.length < 2) throw Error('需至少两位可换座的未锁定成员。');
    const order = available.map(row => row.seat);
    for (const [index, row] of available.entries()) {
      row.seat = order[(index + 1) % order.length]!;
      const seat = seats[row.seat]!;
      const actor = shot.layers.find(layer => layer.id === row.id)!;
      next = service.updateTransform(next, shot.id, row.id, { x: seat.x, y: seat.y, scale: seat.scale,
        rotationDeg: actor.rotationDeg, opacity: actor.opacity, flipX: actor.flipX });
    }
  }
  const added: string[] = [];
  if (!edit.shuffle) {
    const free = seats.map((seat, index) => ({ seat, index })).filter(row => !assigned.has(row.index))
      .sort((a, b) => Number(b.seat.near) - Number(a.seat.near));
    for (const { seat, index } of old ? free : free.slice(0, 2)) {
      const selected = orderCandidates(candidates, tags, seat, used);
      const result = addMember(next, shot, seat, selected, index, edit.frame, service);
      added.push(result.id);
      members.push({ id: result.id, seat: index, profile: selected.index });
      next = result.project;
      note(selected, seat);
    }
  }
  let controllerId = controller?.id;
  if (!controllerId) {
    const created = service.createControllerAndBindLayers(next, shot.id, added, timeMs);
    controllerId = created.layer.id;
    next = service.renameContentLayers(created.project, shot.id, new Map([[controllerId, '群演小样 ' + version]]));
  } else if (added.length) next = service.batchSetParent(next, shot.id, added, controllerId, timeMs);
  const crowdPilot = { brief, profiles, seats, members, pinned };
  const staged = ProjectSchema.parse({ ...next, shots: next.shots.map(item => item.id !== shot.id ? item : {
    ...item, layers: item.layers.map(layer => layer.id === controllerId ? { ...layer, crowdPilot } : layer),
  }) });
  return { project: preserveShotTakes(base, staged), receipt: { kind: edit.kind, controllerId, members,
    repeated: used.length - new Set(used).size, repeatedNear: near.length - new Set(near).size,
    unmatched: tags.filter(tag => !seen.some(text => text.includes(tag))), timeMs } };
}
