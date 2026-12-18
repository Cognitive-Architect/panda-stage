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
  const candidates = overlaps.flatMap(event => {
    const source = resolveCharacterActionForLayer(rig, event.actionId, layer.id);
    if (!source || !('kind' in source)) return [];
    const possible = [...new Set(authoredMix(rig, event, source).map(channelOf).filter(key => selectedChannels.has(key)))];
    return [{ event, source, possible, projectedBones: new Set(source.boneTracks?.flatMap(track =>
      offsetAxes.includes(track.property) && (track.offsetBasis || event.directionSign === -1) ? [track.boneId] : [])) }];
  });
  const participating = candidates.filter(({ possible }) => possible.length > 0);
  // Different properties can jointly move one Part: the formal mixer may
  // take rotation from the selection and pivot calibration from a scale track.
  const baselinePivots = new Map(selectedParts.map(partId => [partId, pivotOffset(action, partId)]));
  const observePivots = candidates.length > 0 && selectedParts.some(partId =>
    [action, ...candidates.map(({ source }) => source)].some(source => {
      const { x, y } = pivotOffset(source, partId);
      return x !== 0 || y !== 0;
    }));
  if (!participating.length && !observePivots) return {};
  const authoredById = new Map(candidates.map(item => [item.event.id, item]));

  const prepared = prepareShot(project, shot);
  const contributing = new Map<string, Set<string>>();
  const pivotSamples = new Map<number, ReadonlyArray<{ partId: string; x: number; y: number }>>();
  const { startMs, endMs } = range;
  const events = [{ event: selected, source: action }, ...candidates];
  const boundaries = [...new Set([startMs, endMs, ...events.flatMap(({ event, source }) =>
    [event.startMs, event.endMs, event.startMs + (event.fadeInMs ?? 0), event.endMs - (event.fadeOutMs ?? 0),
      ...releaseBoundary(event, source, startMs, endMs)].filter(time => time > startMs && time < endMs))])].sort((a, b) => a - b);

  const observe = (timeMs: number) => {
    const current = evaluatePreparedShotObjectAtTime(prepared, layer.id, timeMs, { observeActionMix: true })?.layer.layeredCharacterAction;
    if (observePivots) {
      pivotSamples.set(timeMs, current ? selectedParts.flatMap(partId => {
        const { x, y } = pivotOffset(resolveLayeredCharacterPartAction(current, partId), partId);
        const baseline = baselinePivots.get(partId)!;
        return x !== baseline.x || y !== baseline.y ? [{ partId, x, y }] : [];
      }) : []);
    }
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
  const observed = observePivots ? candidates : participating;
  const needsObservation = () => observePivots || !complete();
  for (let i = 0; i + 1 < boundaries.length && needsObservation(); i++) {
    const start = boundaries[i]!, end = boundaries[i + 1]!;
    const overlapping = observed.map(({ event }) => event).filter(event => event.startMs < end && event.endMs > start);
    if (!overlapping.length && !observePivots) continue;
    observe(start);
    // Contributor weights are constant between ordinary boundaries. Variable
    // fade intervals additionally cover both playback clocks; a short interval
    // between display frames can be checked at every formal integer position.
    if (!needsObservation() || !overlapping.length || ![selected, ...overlapping].some(event =>
      (event.fadeInMs && start < event.startMs + event.fadeInMs) ||
      (event.fadeOutMs && end > event.endMs - event.fadeOutMs))) continue;
    if (end - start <= frameDurationMs()) {
      for (let time = start + 1; time < end && needsObservation(); time++) observe(time);
      continue;
    }
    observe(Math.floor((start + end) / 2));
    observe(end - 1);
    for (let frame = exportFrameIndexAtOrAfter(start); needsObservation() && exportFrameTimeMs(frame) < end; frame++) {
      const exportTime = exportFrameTimeMs(frame), authorTime = frameTimeMs(frame);
      if (exportTime > start) observe(exportTime);
      if (authorTime > start && authorTime < end && authorTime !== exportTime) observe(authorTime);
    }
  }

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
  // An unrelated event introducing a sample must not change the fingerprint.
  let previous = '[]';
  const pivotMix = [...pivotSamples].sort(([left], [right]) => left - right).flatMap(([timeMs, parts]) => {
    const key = JSON.stringify(parts);
    if (key === previous) return [];
    previous = key;
    return [{ timeMs, parts }];
  });
  return { ...(actionMix.length ? { actionMix } : {}), ...(pivotMix.length ? { pivotMix } : {}) };
}
