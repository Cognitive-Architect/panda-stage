import type { Layer, Project, Shot } from './models';

function reuseUnchangedArray<T>(previous: T[], next: T[]): T[] {
  return previous.length === next.length && next.every((value, index) => value === previous[index])
    ? previous : next;
}

function preservesMotionOwnership(previous: Layer, parsed: Layer): boolean {
  // Shot's cross-field normalization can strip a key's dialogue owner when
  // another field changes. Ask the parsed result, rather than reconstructing
  // dialogue/retained-key rules or sharing the raw Layer behind its back.
  const input = previous.shotMotion?.tracks;
  const canonical = parsed.shotMotion?.tracks;
  if (previous === parsed || !input || !canonical) return input === canonical;
  return input.length === canonical.length && input.every((track, i) => {
    const keys = canonical[i]?.keys;
    return keys?.length === track.keys.length &&
      track.keys.every((key, j) => key.dialogueAnchorId === keys[j]?.dialogueAnchorId);
  });
}

// Full Project validation still owns cross-object constraints. Recover only
// exact references already accepted by the previous transaction, after parsing.
export function shareValidatedShotInputs(previous: Project, proposed: Project, parsed: Project): Project['shots'] {
  if (proposed.shots === previous.shots) return previous.shots;
  const oldShots = new Map(previous.shots.map(shot => [shot.id, shot]));
  const shots = parsed.shots.map((shot, i) => {
    const candidate = proposed.shots[i];
    const prior = oldShots.get(shot.id);
    if (!prior || candidate?.id !== shot.id) return shot;
    if (prior === candidate) return prior;
    return shareValidatedShot(prior, candidate, shot);
  });
  return reuseUnchangedArray(previous.shots, shots);
}

export function shareValidatedShot(prior: Shot, candidate: Shot, shot: Shot): Shot {
  const oldLayers = new Set(prior.layers);
  const layers = shot.layers.map((layer, j) => {
    const input = candidate.layers[j];
    return input && layer.id === input.id && oldLayers.has(input) && preservesMotionOwnership(input, layer)
      ? input : layer;
  });
  let timelineEvents = prior.timelineEvents;
  if (candidate.timelineEvents !== prior.timelineEvents) {
    const oldEvents = new Set(prior.timelineEvents);
    timelineEvents = reuseUnchangedArray(prior.timelineEvents, shot.timelineEvents.map((event, j) => {
      const input = candidate.timelineEvents?.[j];
      return input && event.id === input.id && oldEvents.has(input) ? input : event;
    }));
  }
  return { ...shot, layers: reuseUnchangedArray(prior.layers, layers), timelineEvents };
}
