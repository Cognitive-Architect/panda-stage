import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { dialogueAnchorTargetTimes } from '../models/dialogueAnchor';
import { layerPoseMatrix } from '../layer-parent-space';
import type { RehearsalSelector } from './RehearsalChanges';

const spatial = new Set(['x', 'y', 'scaleX', 'scaleY', 'rotationDeg', 'flipX', 'anchor', 'depth', 'depthKeys',
  'parentLayerId', 'parentAttachment', 'parentSpaceOffset', 'parentKeys', 'cameraSpace', 'shotMotion']);
const field = (part: RehearsalSelector | undefined) => part && 'field' in part ? part.field : undefined;
const id = (part: RehearsalSelector | undefined) => part && 'id' in part ? part.id : undefined;
const time = (part: RehearsalSelector) => 'timeMs' in part ? part.timeMs : undefined;

function parentContext(shot: Shot, layer: Layer) {
  // Dependencies here describe the coordinate system, never names, colors, or unrelated layers.
  const pending = [layer.id];
  const seen = new Set<string>();
  const rows = [];
  while (pending.length > 0) {
    const layerId = pending.pop()!;
    if (seen.has(layerId)) continue;
    seen.add(layerId);
    const item = shot.layers.find(row => row.id === layerId);
    if (!item) { rows.push({ layerId, missing: true }); continue; }
    const { parentLayerId, parentAttachment, parentSpaceOffset, cameraSpace, parentKeys, source, animationTimeLink } = item;
    const sourceIdentity = source.kind === 'character' ? { kind: source.kind, characterId: source.characterId } : source;
    // The edited Layer does not supply its own parent basis. Ancestor pose does:
    // the formal resolver multiplies it into the child's parent space.
    const basis = layerId === layer.id ? undefined : {
      base: layerPoseMatrix(item),
      motion: (item.shotMotion?.tracks ?? []).filter(track => track.target.kind === 'layer' && track.property.startsWith('transform.'))
        .map(({ property, keys }) => ({ property, keys })).sort((a, b) => a.property.localeCompare(b.property)),
    };
    rows.push({ layerId, parentLayerId, parentAttachment, parentSpaceOffset, cameraSpace, parentKeys, sourceIdentity, animationTimeLink, basis });
    if (parentLayerId) pending.push(parentLayerId);
    for (const row of parentKeys ?? []) if (row.parentLayerId) pending.push(row.parentLayerId);
  }
  return rows.sort((a, b) => a.layerId.localeCompare(b.layerId));
}

function anchorContext(shot: Shot, collection: string | undefined, memberId: string | undefined, frame: number | undefined) {
  return (shot.dialogueAnchors ?? []).flatMap(anchor => {
    const target = anchor.target;
    if (!(collection === 'dialogues' && anchor.dialogueId === memberId ||
      collection === 'dialogueAnchors' && (memberId === undefined || memberId === anchor.id) ||
      collection === 'timelineEvents' && target.kind === 'event' && (memberId === undefined || memberId === target.eventId) ||
      collection === 'layers' && target.kind === 'motion' && target.layerId === memberId ||
      collection === 'camera' && target.kind === 'camera')) return [];
    const times = dialogueAnchorTargetTimes(shot, anchor, true);
    if (frame !== undefined && !times.includes(frame)) return [];
    const dialogue = shot.dialogues.find(row => row.id === anchor.dialogueId);
    return [{ anchor, times, dialogueEdgeTime: anchor.edge === 'start' ? dialogue?.startMs : dialogue?.endMs }];
  }).sort((a, b) => a.anchor.id.localeCompare(b.anchor.id));
}

export function rehearsalSemanticContext(project: Project, path: readonly RehearsalSelector[]): string | undefined {
  const shot = project.shots.find(row => row.id === id(path[1]));
  if (!shot) return undefined;
  const collection = field(path[2]);
  const memberId = id(path[3]);
  const property = field(path[4]);
  if (collection === 'dialogues' && property === 'speechArrangement') {
    const line = shot.dialogues.find(row => row.id === memberId);
    const speaker = line && resolveDialogueSpeakerLayer(shot, line);
    // An automatic arrangement is tied to the exact speaking instance and
    // its eligibility, not just the stored enum. A later manual performance,
    // switch-off, lock or speaker rebind must invalidate the whole rehearsal.
    // Ordinary text, timing and authored cues are not overwritten by the
    // arrangement operation and remain independently rebasable.
    return JSON.stringify({ speechArrangement: line ? {
      characterId: line.characterId, speakerLayerId: line.speakerLayerId,
      resolvedSpeaker: speaker ? { id: speaker.id, locked: speaker.locked } : null,
      explicitPerformance: line.speechPerformance, automaticDisabled: isAutomaticSpeechDisabled(line),
    } : null, finalized: Boolean(project.shotFinals?.some(row => row.shotId === shot.id)) });
  }
  const layer = collection === 'layers' && shot.layers.find(row => row.id === memberId);
  const usesCoordinates = layer && property !== undefined && spatial.has(property);
  const affectsLayerAnchors = layer && property === 'shotMotion';
  const anchors = affectsLayerAnchors || collection === 'camera' || collection === 'dialogueAnchors' ||
    collection === 'dialogues' && (property === undefined || property === 'startMs' || property === 'endMs') ||
    collection === 'timelineEvents' && (property === undefined || property === 'startMs' || property === 'endMs' || property === 'layerId');
  const layerOwnerChange = collection === 'layers' && memberId !== undefined && property === undefined;
  const eventTiming = collection === 'timelineEvents' && (property === undefined || property === 'startMs' || property === 'endMs' || property === 'layerId');
  const audioTiming = collection === 'audioClips' && (property === undefined ||
    ['assetId', 'startMs', 'endMs', 'offsetMs', 'sourceDurationMs'].includes(property));
  const markerContact = collection === 'timelineMarkers' && shot.timelineMarkers?.find(row => row.id === memberId)?.footContact;
  const contactOwner = markerContact && shot.layers.find(item => item.id === markerContact.layerId);
  const contactBindings = (collection === 'timelineMarkers' || audioTiming) ? (shot.effectCues ?? []).flatMap(cue => {
    if (!(collection === 'timelineMarkers' && cue.driver.kind === 'marker' &&
      (memberId === undefined || cue.driver.id === memberId) ||
      audioTiming && cue.audioClipIds.some(clipId => memberId === undefined || clipId === memberId))) return [];
    // Clock positions are authored diff fields, not interpretation. Guard the
    // identity and lock of the actual relationship against later hand edits.
    return [{ id: cue.id, driver: cue.driver, audioClipIds: cue.audioClipIds, locks: cue.lockedAudioClipIds,
      layerIds: cue.layerIds, eventIds: cue.eventIds, dialogueIds: cue.dialogueIds }];
  }).sort((left, right) => left.id.localeCompare(right.id)) : [];
  if (!usesCoordinates && !anchors && !layerOwnerChange && !audioTiming && !markerContact && !contactBindings.length) return undefined;
  const cue = audioTiming && memberId ? shot.audioClips.find(clip => clip.id === memberId) : undefined;
  const boundAudio = audioTiming ? shot.dialogues.flatMap(dialogue =>
    dialogue.audioClipId && (memberId === undefined || dialogue.audioClipId === memberId) ?
      [{ id: dialogue.id, audioClipId: dialogue.audioClipId, startMs: dialogue.startMs, endMs: dialogue.endMs }] : [],
  ).sort((a, b) => a.id.localeCompare(b.id)) : undefined;
  const dependentLayers = layerOwnerChange || eventTiming ? shot.layers.flatMap(item => {
    const related = [];
    if (layerOwnerChange && item.id !== memberId) {
      if (item.parentLayerId === memberId) related.push(['parent', item.parentAttachment, item.parentSpaceOffset]);
      const keys = item.parentKeys?.filter(key => key.parentLayerId === memberId);
      if (keys?.length) related.push(['parentKeys', keys]);
      if (item.maskTargets?.includes(memberId)) related.push(['mask']);
    }
    const link = item.animationTimeLink;
    if (link && (layerOwnerChange && link.sourceLayerId === memberId ||
      eventTiming && (memberId === undefined || link.eventId === memberId))) related.push(['timeLink', link]);
    return related.length ? [{ id: item.id, related }] : [];
  }).sort((a, b) => a.id.localeCompare(b.id)) : undefined;
  return JSON.stringify({
    ...(usesCoordinates ? { parents: parentContext(shot, layer) } : {}),
    ...(anchors ? { anchors: anchorContext(shot, collection, memberId, path.map(time).find(value => value !== undefined)) } : {}),
    ...(dependentLayers ? { dependentLayers } : {}),
    ...(boundAudio ? { cue: cue && { assetId: cue.assetId, role: cue.role }, boundAudio } : {}),
    ...(markerContact ? { contactOwner: contactOwner && { id: contactOwner.id, source: contactOwner.source, locked: contactOwner.locked } } : {}),
    ...(contactBindings.length ? { contactBindings } : {}),
  });
}
