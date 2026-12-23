import { TIMELINE_FPS, frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { resolveCharacterActionForLayer } from '../character-part-animation';
import { characterActionSourceExtentMs, resolveCharacterActionSourceSample } from '../character-action-source-time';
import type { FootContact } from '../models/effectCue';
import { isCharacterActionInstanceCopyForLayer } from './CharacterActionCopyService';
import type { Project, Shot } from '../models';

type Scope = Pick<Project, 'characters' | 'assets'>;
function editableContact(project: Scope, shot: Shot, contact: FootContact, timeMs: number) {
  const { layerId, source } = contact;
  const layer = shot.layers.find(row => row.id === layerId);
  if (layer?.source.kind !== 'character') return [];
  const characterId = layer.source.characterId;
  const actor = project.characters.find(row => row.id === characterId);
  if (!actor) return [];
  // New gait markers explicitly identify their source. Older gait markers used
  // the owning action ID; a UUID alone is not proof (reference versions are opaque).
  const sourceAction = resolveCharacterActionForLayer(actor, source.version, layerId);
  const sourceBelongsToActor = Boolean(sourceAction && 'kind' in sourceAction && sourceAction.id === source.version) ||
    actor.actions?.some(action => isCharacterActionInstanceCopyForLayer(action, layerId) && action.originActionId === source.version);
  const gaitLanding = source.kind === 'gait-action' || (
    contact.phase === 'landing' && (contact.origin === 'inferred' || contact.origin === 'manual') &&
    source.fps === TIMELINE_FPS && sourceBelongsToActor && !project.assets.some(asset => asset.id === source.version)
  );
  if (gaitLanding && (contact.phase !== 'landing' || source.fps !== TIMELINE_FPS)) return [];
  const placements = shot.timelineEvents.flatMap(event => {
    if (event.type !== 'character-action' || event.layerId !== layerId || event.startMs > timeMs ||
      (gaitLanding ? event.endMs !== timeMs : event.endMs <= timeMs)) return [];
    const action = resolveCharacterActionForLayer(actor, event.actionId, layerId);
    if (!action || !('kind' in action)) return [];
    const instanceEditable = isCharacterActionInstanceCopyForLayer(action, layerId);
    if (gaitLanding && (event.actionId !== action.id ||
      (action.id !== source.version && !(instanceEditable && action.originActionId === source.version)))) return [];
    const sample = resolveCharacterActionSourceSample(event, action, timeMs);
    if (!sample || sample.released) return [];
    if (gaitLanding && (sample.mapping.loop || sample.mapping.reverse || !sample.holding ||
      sample.sourceFrameIndex !== source.frame || characterActionSourceExtentMs(action) !== frameTimeMs(source.frame))) return [];
    const partIds = action.tracks.filter(track => track.keys.some(key => key.timeMs === sample.sourceFrameTimeMs)).map(track => track.partId);
    const boneIds = (action.boneTracks ?? []).filter(track => track.keys.some(key => key.timeMs === sample.sourceFrameTimeMs)).map(track => track.boneId);
    return [{ eventId: event.id, actionId: action.id, sourceFrameIndex: sample.sourceFrameIndex,
      sourceFrameTimeMs: sample.sourceFrameTimeMs, loopIndex: sample.loopIndex,
      instanceEditable, ...(gaitLanding ? { atLandingEndpoint: true as const } : {}),
      keyedPartIds: [...new Set(partIds)], keyedBoneIds: [...new Set(boneIds)] }];
  });
  // Never guess between co-located edits carrying the same source identity.
  return gaitLanding && placements.length !== 1 ? [] : placements;
}

export type FootSupportState = 'left' | 'right' | 'double' | 'airborne' | 'unknown';
export const footSupportStateLabel: Record<FootSupportState, string> = {
  left: '左脚撑地',
  right: '右脚撑地',
  double: '双脚支撑',
  airborne: '无支撑（腾空）',
  unknown: '未标定',
};
export function formatFootSupportLabel(status: Pick<FootSupportFrameStatus, 'support' | 'intentionalAirborne'>): string {
  return status.intentionalAirborne
    ? `${footSupportStateLabel[status.support]} · 有意离地`
    : footSupportStateLabel[status.support];
}
export function canMarkIntentionalAirborneAtFrame(
  shot: Shot,
  layerId: string,
  candidate: { readonly markerId?: string; readonly side: 'left' | 'right'; readonly occurrence: number; readonly phase: FootContact['phase'] },
  frame: number,
  fps: number = TIMELINE_FPS,
): boolean {
  if (!isAirborneFootContactPhase(candidate.phase)) return false;
  const marker = {
    id: candidate.markerId || '__draft__',
    name: '__draft__',
    timeMs: frameTimeMs(frame, fps),
    footContact: {
      layerId,
      side: candidate.side,
      occurrence: candidate.occurrence,
      phase: candidate.phase,
      origin: 'manual' as const,
      source: { version: 'draft', frame, fps },
    },
  };
  const nextMarkers = candidate.markerId
    ? (shot.timelineMarkers ?? []).map(row => row.id === candidate.markerId ? marker : row)
    : [...(shot.timelineMarkers ?? []), marker];
  return summarizeFootSupportTimeline({ ...shot, timelineMarkers: nextMarkers }, layerId, fps).supportAtFrame(frame) === 'airborne';
}
export interface FootSupportIntentionalAirborneRange {
  readonly startFrame: number;
  readonly endFrame?: number;
  readonly side: 'left' | 'right';
}
export interface FootSupportFrameStatus {
  readonly frame: number;
  readonly support: FootSupportState;
  readonly intentionalAirborne: boolean;
}
export interface FootSupportSwitch {
  readonly fromSide: 'left' | 'right';
  readonly toSide: 'left' | 'right';
  readonly beforeFrame: number;
  readonly beforeSupport: FootSupportState;
  readonly midFrame: number;
  readonly midSupport: FootSupportState;
  readonly afterFrame?: number;
  readonly afterSupport?: FootSupportState;
}
export interface FootSupportTimelineSummary {
  readonly layerId: string;
  readonly intentionalAirborneFrames: readonly number[];
  readonly intentionalAirborneRanges: readonly FootSupportIntentionalAirborneRange[];
  readonly switches: readonly FootSupportSwitch[];
  readonly supportAtFrame: (frame: number) => FootSupportState;
  readonly describeAtFrame: (frame: number) => FootSupportFrameStatus;
}

const PHASE_ORDER = { support: 0, landing: 1, pause: 2, 'heel-lift': 3, 'lift-off': 4, passing: 5 } as const;
const PLANTED_FOOT_PHASES = new Set<FootContact['phase']>(['support', 'heel-lift', 'landing', 'pause']);

export function isAirborneFootContactPhase(phase: FootContact['phase']): boolean {
  return !PLANTED_FOOT_PHASES.has(phase);
}

/** Derive supporting foot intervals, A->B switch moments, and explicit air-off frames from footContact markers. */
export function summarizeFootSupportTimeline(shot: Shot, layerId: string, fps: number = TIMELINE_FPS): FootSupportTimelineSummary {
  const markers = (shot.timelineMarkers ?? [])
    .flatMap(marker => marker.footContact?.layerId === layerId ? [{
      frame: frameIndexForTimeMs(marker.timeMs, fps),
      side: marker.footContact.side,
      phase: marker.footContact.phase,
      gaitLanding: marker.footContact.source.kind === 'gait-action' && marker.footContact.phase === 'landing',
      intentionalAirborne: Boolean(marker.footContact.intentionalAirborne),
    }] : [])
    .sort((a, b) => a.frame - b.frame || PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase] || a.side.localeCompare(b.side));
  const left = { down: false, gaitFrame: -1 }, right = { down: false, gaitFrame: -1 };
  const timelineFrames: Array<{ frame: number; state: FootSupportState; airborneFlag: boolean; airborneSide?: 'left' | 'right' }> = [];
  for (let i = 0; i < markers.length;) {
    const frame = markers[i]!.frame;
    let airborneFlag = false;
    let airborneSide: 'left' | 'right' | undefined;
    while (i < markers.length && markers[i]!.frame === frame) {
      const m = markers[i]!;
      const target = m.side === 'left' ? left : right;
      const other = m.side === 'left' ? right : left;
      // Generated steps only mark landings. Transfer the previous inferred support,
      // never a separately marked plant or another landing on this same frame.
      if (m.gaitLanding && other.gaitFrame >= 0 && other.gaitFrame < frame) other.down = false;
      target.gaitFrame = m.gaitLanding ? frame : -1;
      target.down = !isAirborneFootContactPhase(m.phase);
      if (m.intentionalAirborne && isAirborneFootContactPhase(m.phase)) {
        airborneFlag = true;
        airborneSide = m.side;
      }
      i++;
    }
    const state: FootSupportState = left.down && right.down ? 'double'
      : left.down ? 'left' : right.down ? 'right' : 'airborne';
    timelineFrames.push({ frame, state, airborneFlag, airborneSide });
  }
  const intentionalAirborneFrames = timelineFrames
    .filter(row => row.airborneFlag && row.state === 'airborne')
    .map(row => row.frame);
  const intentionalAirborneRanges: FootSupportIntentionalAirborneRange[] = [];
  for (let i = 0; i < timelineFrames.length; i++) {
    const row = timelineFrames[i]!;
    if (!row.airborneFlag || row.state !== 'airborne' || !row.airborneSide) continue;
    const prevRange = intentionalAirborneRanges.at(-1);
    if (prevRange && prevRange.endFrame === undefined) continue;
    let endFrame: number | undefined;
    for (let j = i + 1; j < timelineFrames.length; j++) {
      if (timelineFrames[j]!.state !== 'airborne') {
        endFrame = Math.max(row.frame, timelineFrames[j]!.frame - 1);
        break;
      }
    }
    intentionalAirborneRanges.push({
      startFrame: row.frame,
      ...(endFrame !== undefined ? { endFrame } : {}),
      side: row.airborneSide,
    });
  }
  const supportAtFrame = (frame: number): FootSupportState => {
    let latest: FootSupportState = 'unknown';
    for (const row of timelineFrames) {
      if (row.frame > frame) break;
      latest = row.state;
    }
    return latest;
  };
  const describeAtFrame = (frame: number): FootSupportFrameStatus => {
    const support = supportAtFrame(frame);
    const intentionalAirborne = support === 'airborne' && intentionalAirborneRanges.some(
      range => frame >= range.startFrame && (range.endFrame === undefined || frame <= range.endFrame),
    );
    return { frame, support, intentionalAirborne };
  };
  const switches: FootSupportSwitch[] = [];
  let lastSide: { side: 'left' | 'right'; frame: number } | undefined;
  for (let i = 0; i < timelineFrames.length; i++) {
    const row = timelineFrames[i]!;
    if (row.state === 'left' || row.state === 'right') {
      if (lastSide && lastSide.side !== row.state) {
        const beforeFrame = timelineFrames[i - 1]?.frame ?? lastSide.frame;
        const afterFrame = timelineFrames[i + 1]?.frame;
        switches.push({
          fromSide: lastSide.side,
          toSide: row.state,
          beforeFrame,
          beforeSupport: supportAtFrame(beforeFrame),
          midFrame: row.frame,
          midSupport: row.state,
          ...(afterFrame !== undefined ? { afterFrame, afterSupport: supportAtFrame(afterFrame) } : {}),
        });
      }
      lastSide = { side: row.state, frame: row.frame };
    }
  }
  return { layerId, intentionalAirborneFrames, intentionalAirborneRanges, switches, supportAtFrame, describeAtFrame };
}

export function footContactObservation(project: Scope, shot: Shot, layerId: string, fromMs: number, throughMs: number) {
  return (shot.timelineMarkers ?? []).flatMap(marker => {
    const contact = marker.footContact;
    if (!contact || contact.layerId !== layerId || marker.timeMs < fromMs || marker.timeMs > throughMs) return [];
    const cues = (shot.effectCues ?? []).filter(cue => cue.driver.kind === 'marker' && cue.driver.id === marker.id);
    return [{ markerId: marker.id, timeMs: marker.timeMs, layerId, shotId: shot.id,
      side: contact.side, occurrence: contact.occurrence, phase: contact.phase, origin: contact.origin, source: contact.source,
      placements: editableContact(project, shot, contact, marker.timeMs),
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

// Alignment array positions are reference frames. The mapped candidate
// frame numbers may differ, but the actor and at least one anchor must agree.
export function hasSharedFollowAnchor(lanes: readonly {
  characterId?: string; alignedFrames?: readonly ({ frameIndex: number } | null)[];
}[]): boolean {
  const first = lanes[0];
  return lanes.length === 3 && !!first?.characterId && lanes.every(row => row.characterId === first.characterId) &&
    !!first.alignedFrames?.some((frame, index) => frame && lanes.every(row => row.alignedFrames?.[index]));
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
