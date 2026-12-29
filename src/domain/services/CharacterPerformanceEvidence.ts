import { mixCharacterActionSegments } from '../character-action-mix';
import { resolveCharacterActionSourceMapping, resolveCharacterActionSourceSample } from '../character-action-source-time';
import { characterFaceAndMouthPartIds, resolveCharacterActionForLayer, resolveLayeredCharacterPartAction } from '../character-part-animation';
import { evaluatePreparedShotObjectAtTime } from '../evaluate-shot-at-time';
import type { AdaptivePartsCharacter, Character, CharacterAction, CharacterActionEvent, Layer, LayeredCharacterAction, Project, Shot } from '../models';
import { prepareShot } from '../prepared-shot';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, frameDurationMs, frameTimeMs } from '../timeline/frame-grid';
import type { AnimationProperty } from '../models/animationCore';

const offsetAxes: readonly AnimationProperty[] = ['transform.offsetX', 'transform.offsetY'];

const channel = (kind: 'part' | 'bone', id: string, property: AnimationProperty) =>
  JSON.stringify([kind, id, property]);

function authoredMix(character: AdaptivePartsCharacter, event: CharacterActionEvent, action: LayeredCharacterAction) {
  // Use the real mixer for masks, descendant expansion and native/projected offsets.
  return mixCharacterActionSegments({
    layerId: event.layerId, character, observe: true, segments: [{
      eventId: event.id, eventStartMs: event.startMs, priority: 0, weight: 1, blendMode: 'override',
      action, mask: event.mask, directionSign: event.directionSign, localTimeMs: 0,
    }],
  }).channelMix;
}

function channelOf({ target, property }: ReturnType<typeof authoredMix>[number]) {
  return target.kind === 'character-part' ? channel('part', target.partId, property) :
    target.kind === 'character-bone' ? channel('bone', target.boneId, property) : '';
}

function pivotOffset(action: LayeredCharacterAction | undefined, partId: string) {
  const offset = action?.partPivotOffsets?.find(entry => entry.partId === partId)?.offset;
  // Missing and explicit (0, 0) have identical calibration.
  return { x: offset?.x ?? 0, y: offset?.y ?? 0 };
}

function releaseBoundary(event: CharacterActionEvent, action: LayeredCharacterAction,
  start: number, end: number): number[] {
  if (event.sourceEndBehavior !== 'release') return [];
  let low = Math.max(start, event.startMs), high = Math.min(end, event.endMs) - 1;
  const released = (time: number) => resolveCharacterActionSourceSample(event, action, time)?.released === true;
  if (high <= low || !released(high) || released(low)) return [];
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (released(mid)) high = mid; else low = mid;
  }
  return [high];
}

/** Use the same expanded masks and projected axes as playback. Half-open
 * intervals let a following gesture start on the exact cut without a clash. */
export function motionChannelOverlaps(actor: AdaptivePartsCharacter, shot: Shot, layer: Layer,
  action: LayeredCharacterAction, startMs: number, endMs: number) {
  const rig = resolveEffectiveRig(actor, layer);
  const incoming = mixCharacterActionSegments({
    layerId: layer.id, character: rig, observe: true, segments: [{
      eventId: action.id, eventStartMs: startMs, priority: 0, weight: 1, blendMode: 'override',
      action, localTimeMs: 0,
    }],
  }).channelMix;
  const selected = new Set(incoming.map(channelOf).filter(Boolean));
  return shot.timelineEvents.flatMap(event => {
    if (event.type !== 'character-action' || event.layerId !== layer.id || event.startMs >= endMs ||
      event.endMs <= startMs || (event.weight ?? 1) === 0) return [];
    const source = resolveCharacterActionForLayer(rig, event.actionId, layer.id);
    if (!source || !('kind' in source)) return [];
    const from = Math.max(startMs, event.startMs);
    if (event.sourceEndBehavior === 'release' && resolveCharacterActionSourceSample(event, source, from)?.released) return [];
    const until = Math.min(endMs, event.endMs);
    const to = releaseBoundary(event, source, from, until)[0] ?? until;
    return authoredMix(rig, event, source).flatMap(row => {
      const { target, property } = row;
      if (!selected.has(channelOf(row)) ||
        (target.kind !== 'character-part' && target.kind !== 'character-bone')) return [];
      return [{ eventId: event.id, name: event.name ?? source.name, priority: event.priority ?? 0,
        kind: target.kind, targetId: target.kind === 'character-part' ? target.partId : target.boneId,
        property, startMs: from, endMs: to }];
    });
  });
}

/** Scope persisted approval evidence to channels the selected Action actually
 * writes, and only to overlaps contributing to those channels in the range. */
export function collectPerformanceActionMix(project: Project, actor: Character, shot: Shot, layer: Layer,
  selected: CharacterActionEvent, action: CharacterAction, range: { startMs: number; endMs: number }) {
  if (actor.mode !== 'adaptive-parts' || !('kind' in action)) return {};
  const overlaps = shot.timelineEvents.filter((event): event is CharacterActionEvent =>
    event.type === 'character-action' && event.id !== selected.id && event.layerId === layer.id &&
    (event.weight ?? 1) > 0 && event.startMs < range.endMs && event.endMs > range.startMs);
  if (!overlaps.length) return {};
  const rig = resolveEffectiveRig(actor, layer);
  const authoredSelection = authoredMix(rig, selected, action);
  const selectedChannels = new Set(authoredSelection.map(channelOf).filter(Boolean));
  const protectedParts = characterFaceAndMouthPartIds(rig);
  const selectedParts = [...new Set(authoredSelection.flatMap(({ target, property }) =>
    target.kind === 'character-part' && property.startsWith('transform.') && !protectedParts.has(target.partId)
      ? [target.partId] : []))].sort();
  const selectedPartIds = new Set(selectedParts);
  const candidates = overlaps.flatMap(event => {
    const source = resolveCharacterActionForLayer(rig, event.actionId, layer.id);
    if (!source || !('kind' in source)) return [];
    const authored = authoredMix(rig, event, source);
    const possible = [...new Set(authored.map(channelOf).filter(key => selectedChannels.has(key)))];
    // Even without calibration, an effective rotation/scale writer can suppress
    // a lower-priority action's contribution. A different Part cannot do so.
    const pivotRelevant = authored.some(({ target, property }) => target.kind === 'character-part'
      && selectedPartIds.has(target.partId)
      && (property === 'transform.rotationDeg' || property === 'transform.scaleX' || property === 'transform.scaleY'));
    return [{ event, source, possible, pivotRelevant, projectedBones: new Set(source.boneTracks?.flatMap(track =>
      offsetAxes.includes(track.property) && (track.offsetBasis || event.directionSign === -1) ? [track.boneId] : [])) }];
  });
  const participating = candidates.filter(({ possible }) => possible.length > 0);
  // Different properties can jointly move one Part: the formal mixer may
  // take rotation from the selection and pivot calibration from a scale track.
  const pivotCandidates = candidates.filter(({ pivotRelevant }) => pivotRelevant);
  const observePivots = pivotCandidates.length > 0 && selectedParts.some(partId =>
    [action, ...pivotCandidates.map(({ source }) => source)].some(source => {
      const { x, y } = pivotOffset(source, partId);
      return x !== 0 || y !== 0;
    }));
  if (!participating.length && !observePivots) return {};
  const authoredById = new Map(candidates.map(item => [item.event.id, item]));

  const prepared = prepareShot(project, shot);
  // At zero weight or after release the selected event may not drive its
  // authored pivot. Compare the same instant with the overlaps removed.
  const solo = observePivots && action.partPivotOffsets?.length ? prepareShot(project, {
    ...shot, timelineEvents: shot.timelineEvents.filter(event =>
      event.type !== 'character-action' || event.layerId !== layer.id || event.id === selected.id),
  }, prepared.lookups) : undefined;
  const contributing = new Map<string, Set<string>>();
  const pivotSamples = new Map<number, ReadonlyArray<{ partId: string; x: number; y: number }>>();
  const { startMs, endMs } = range;
  const at = (timeMs: number, scene = prepared) =>
    evaluatePreparedShotObjectAtTime(scene, layer.id, timeMs, { observeActionMix: true })?.layer.layeredCharacterAction;
  const sampleIntervals = (sources: readonly { event: CharacterActionEvent; source: LayeredCharacterAction }[],
    observe: (time: number) => void, needed: () => boolean, needsBoundaries = false, activeSources = sources) => {
    const events = [{ event: selected, source: action }, ...sources];
    const boundaries = [...new Set([startMs, endMs, ...events.flatMap(({ event, source }) =>
      [event.startMs, event.endMs, event.startMs + (event.fadeInMs ?? 0), event.endMs - (event.fadeOutMs ?? 0),
        ...releaseBoundary(event, source, startMs, endMs)].filter(time => time > startMs && time < endMs))])].sort((a, b) => a - b);
    for (let i = 0; i + 1 < boundaries.length && needed(); i++) {
      const start = boundaries[i]!, end = boundaries[i + 1]!;
      const active = activeSources.map(({ event }) => event).filter(event => event.startMs < end && event.endMs > start);
      if (!active.length && !needsBoundaries) continue;
      observe(start);
      if (!active.length) continue;
      const writers = [selected, ...active];
      const fadingIn = writers.some(event => event.fadeInMs && start < event.startMs + event.fadeInMs);
      const fadingOut = writers.some(event => event.fadeOutMs && end > event.endMs - event.fadeOutMs);
      if (!fadingIn && !fadingOut) continue;
      // Opposing fades can uncover and then cover a lower-priority writer
      // between two identical frame samples. Resolve only the crossing span
      // on the mixer's integer clock, including off-grid export times.
      if ((fadingIn && fadingOut) || end - start <= frameDurationMs()) {
        for (let time = start + 1; time < end && needed(); time++) observe(time);
        continue;
      }
      if (needed()) observe(Math.floor((start + end) / 2));
      if (needed()) observe(end - 1);
      for (let frame = exportFrameIndexAtOrAfter(start); needed() && exportFrameTimeMs(frame) < end; frame++) {
        const exportTime = exportFrameTimeMs(frame), authorTime = frameTimeMs(frame);
        if (exportTime > start) observe(exportTime);
        if (authorTime > start && authorTime < end && authorTime !== exportTime) observe(authorTime);
      }
    }
  };

  const observeChannels = (timeMs: number) => {
    const current = at(timeMs);
    for (const mix of current?.channelMix ?? []) {
      const { target, property, contributors } = mix;
      const writing = channelOf(mix);
      if (!selectedChannels.has(writing)) continue;
      for (const contributor of contributors) {
        if (contributor.eventId === selected.id) continue;
        const authoring = authoredById.get(contributor.eventId);
        const keys = contributing.get(contributor.eventId) ?? new Set<string>();
        keys.add(writing);
        // A projected/mirrored source axis may write onto a different observed
        // axis. A native unrelated offset axis should not be pinned.
        if (target.kind === 'character-bone' && offsetAxes.includes(property) && authoring?.projectedBones.has(target.boneId)) {
          for (const axis of offsetAxes) keys.add(channel('bone', target.boneId, axis));
        }
        contributing.set(contributor.eventId, keys);
      }
    }
  };
  const complete = () => participating.every(({ event, possible }) => possible.every(key => contributing.get(event.id)?.has(key)));
  if (participating.length) sampleIntervals(candidates, observeChannels, () => !complete(), false, participating);
  const samplePivot = (timeMs: number) => {
    const current = at(timeMs);
    const reference = solo && at(timeMs, solo);
    const parts = selectedParts.flatMap(partId => {
      const { x, y } = pivotOffset(current && resolveLayeredCharacterPartAction(current, partId), partId);
      const baseline = pivotOffset(reference && resolveLayeredCharacterPartAction(reference, partId), partId);
      return x !== baseline.x || y !== baseline.y ? [{ partId, x, y }] : [];
    });
    return { parts, key: JSON.stringify(parts) };
  };
  if (observePivots) sampleIntervals(pivotCandidates, timeMs => pivotSamples.set(timeMs, samplePivot(timeMs).parts), () => true, true);

  const actionMix = candidates.flatMap(({ event, source }) => {
    const keys = contributing.get(event.id);
    if (!keys?.size) return [];
    const tracks = source.tracks.filter(track => keys.has(channel('part', track.partId, track.property)));
    const boneTracks = source.boneTracks?.filter(track => keys.has(channel('bone', track.boneId, track.property)));
    const { name, ...timing } = event;
    void name;
    const clock = resolveCharacterActionSourceMapping(event, source);
    return [{ timing, actionId: source.id, tracks, boneTracks,
      ...(clock.supported ? { sourceClock: clock.mapping } : {}),
      headAnchorPartId: source.headAnchorPartId }];
  });
  // A fade probe discovers a transition, not its timestamp. Store the first
  // discrete time of the change, rather than the first probe landing after it.
  let previous = '[]';
  let previousTime = startMs - 1;
  const pivotMix = [...pivotSamples].sort(([left], [right]) => left - right).flatMap(([timeMs, parts]) => {
    const key = JSON.stringify(parts);
    let low = previousTime, high = timeMs;
    previousTime = timeMs;
    if (key === previous) return [];
    while (high - low > 1) {
      const mid = low + Math.floor((high - low) / 2);
      if (samplePivot(mid).key === key) high = mid; else low = mid;
    }
    previous = key;
    return [{ timeMs: high, parts }];
  });
  return { ...(actionMix.length ? { actionMix } : {}), ...(pivotMix.length ? { pivotMix } : {}) };
}
