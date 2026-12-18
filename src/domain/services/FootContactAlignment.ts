import { frameIndexForTimeMs } from '../timeline/frame-grid';
import { resolveCharacterActionForLayer } from '../character-part-animation';
import { resolveCharacterActionSourceSample } from '../character-action-source-time';
import { isCharacterActionInstanceCopyForLayer } from './CharacterActionCopyService';
import type { Project, Shot } from '../models';

type Scope = Pick<Project, 'characters'>;
function editableContact(project: Scope, shot: Shot, layerId: string, timeMs: number) {
  const layer = shot.layers.find(row => row.id === layerId);
  if (layer?.source.kind !== 'character') return undefined;
  const characterId = layer.source.characterId;
  const actor = project.characters.find(row => row.id === characterId);
  if (!actor) return undefined;
  const placements = shot.timelineEvents.flatMap(event => {
    if (event.type !== 'character-action' || event.layerId !== layerId || event.startMs > timeMs || event.endMs <= timeMs) return [];
    const action = resolveCharacterActionForLayer(actor, event.actionId, layerId);
    const sample = action && 'kind' in action ? resolveCharacterActionSourceSample(event, action, timeMs) : undefined;
    if (!sample || sample.released || !action || !('kind' in action)) return [];
    const partIds = action.tracks.filter(track => track.keys.some(key => key.timeMs === sample.sourceFrameTimeMs)).map(track => track.partId);
    const boneIds = (action.boneTracks ?? []).filter(track => track.keys.some(key => key.timeMs === sample.sourceFrameTimeMs)).map(track => track.boneId);
    return [{ eventId: event.id, actionId: action.id, sourceFrameIndex: sample.sourceFrameIndex,
      sourceFrameTimeMs: sample.sourceFrameTimeMs, loopIndex: sample.loopIndex,
      instanceEditable: isCharacterActionInstanceCopyForLayer(action, layerId),
      keyedPartIds: [...new Set(partIds)], keyedBoneIds: [...new Set(boneIds)] }];
  });
  return placements;
}

export function footContactObservation(project: Scope, shot: Shot, layerId: string, fromMs: number, throughMs: number) {
  return (shot.timelineMarkers ?? []).flatMap(marker => {
    const contact = marker.footContact;
    if (!contact || contact.layerId !== layerId || marker.timeMs < fromMs || marker.timeMs > throughMs) return [];
    const cues = (shot.effectCues ?? []).filter(cue => cue.driver.kind === 'marker' && cue.driver.id === marker.id);
    return [{ markerId: marker.id, timeMs: marker.timeMs, layerId, shotId: shot.id,
      side: contact.side, occurrence: contact.occurrence, phase: contact.phase, origin: contact.origin, source: contact.source,
      placements: editableContact(project, shot, layerId, marker.timeMs) ?? [],
      audio: shot.audioClips.filter(clip => cues.some(cue => cue.audioClipIds.includes(clip.id))).map(({ id, startMs }) => ({ id, timeMs: startMs })),
      camera: (shot.camera?.keys ?? []).filter(key => cues.some(cue => cue.cameraKeyTimes?.includes(key.timeMs))).map(key => key.timeMs) }];
  }).sort((a, b) => a.timeMs - b.timeMs || a.markerId.localeCompare(b.markerId));
}
export type FootContactObservation = ReturnType<typeof footContactObservation>[number];
type ContactTiming = Pick<FootContactObservation, 'side' | 'occurrence' | 'phase' | 'timeMs' | 'origin'>;
const identity = ({ side, occurrence, phase }: ContactTiming) => [side, occurrence, phase].join(':');

/** An unknown/conflicting contact cannot be an anchor; never stretch across a missing step or extrapolate tails. */
export function mapFootContactClock<T>(first: readonly ContactTiming[], candidate: readonly ContactTiming[],
  referenceTimes: readonly number[], output: (timeMs: number, referenceMs: number) => T | null) {
  const unique = (contacts: readonly ContactTiming[]) => {
    const count = new Map<string, number>();
    for (const row of contacts) count.set(identity(row), (count.get(identity(row)) ?? 0) + 1);
    return new Map(contacts.flatMap(row => count.get(identity(row)) === 1 && row.origin !== 'inferred'
      ? [[identity(row), row] as const] : []));
  };
  const leftUnique = unique(first), rightUnique = unique(candidate);
  const matches = first.map(left => leftUnique.has(identity(left)) ? rightUnique.get(identity(left)) : undefined);
  const alignedFrames = referenceTimes.map(timeMs => {
    const at = first.findIndex(left => left.timeMs === timeMs);
    if (at >= 0) return first[at + 1]?.timeMs !== timeMs && matches[at] ? output(matches[at]!.timeMs, timeMs) : null;
    const next = first.findIndex(left => left.timeMs > timeMs);
    const before = first[next - 1], after = first[next], rightBefore = matches[next - 1], rightAfter = matches[next];
    if (!before || !after || !rightBefore || !rightAfter || rightBefore.timeMs >= rightAfter.timeMs ||
        candidate.indexOf(rightBefore) + 1 !== candidate.indexOf(rightAfter)) return null;
    const ratio = (timeMs - before.timeMs) / (after.timeMs - before.timeMs);
    return output(rightBefore.timeMs + ratio * (rightAfter.timeMs - rightBefore.timeMs), timeMs);
  });
  return { alignedFrames, unmatchedReference: first.filter((_, i) => !matches[i]),
    unmatchedCandidate: candidate.filter(row => !matches.includes(row)) };
}

export function alignFootContacts(first: readonly ContactTiming[], candidate: readonly ContactTiming[],
  referenceTimes: readonly number[], candidateFrames: readonly number[], fps: number) {
  const frameSet = new Set(candidateFrames);
  return mapFootContactClock(first, candidate, referenceTimes, (candidateMs, referenceMs) => {
    const timeMs = Math.round(candidateMs);
    const frameIndex = frameIndexForTimeMs(timeMs, fps);
    return frameSet.has(frameIndex) ? { frameIndex, timeMs, deltaMs: timeMs - referenceMs } : null;
  });
}
