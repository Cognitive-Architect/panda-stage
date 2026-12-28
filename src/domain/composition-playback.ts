import { collectCompositionAudioOccurrences, linearInterval, occurrenceId, visitCompositionPlaybackWindows } from './composition-audio-occurrences';
import type { Dialogue } from './models/dialogue';
import type { Project } from './models/project';
import type { Shot } from './models/shot';
import { effectiveCompositionContent } from './services/CompositionParameterService';

function contributingLayers(shot: Shot, outputLayerId?: string) {
  const byId = new Map(shot.layers.map(layer => [layer.id, layer]));
  const shown = new Set(shot.timelineEvents.flatMap(event =>
    event.type === 'visibility' && event.visible && event.startMs < shot.durationMs ? [event.layerId] : []));
  const required = new Set(shot.layers.flatMap(layer =>
    (!outputLayerId || layer.id === outputLayerId) && (layer.visible || shown.has(layer.id)) ? [layer.id] : []));
  const masks = new Map<string, string[]>();
  for (const layer of shot.layers) {
    if (!layer.visible && !shown.has(layer.id)) continue;
    for (const target of layer.maskTargets ?? []) {
      const owners = masks.get(target);
      if (owners) owners.push(layer.id);
      else masks.set(target, [layer.id]);
    }
  }
  for (const id of required) {
    const layer = byId.get(id);
    if (!layer) continue;
    const adjustment = layer.adjustment?.scope;
    const references = [layer.parentLayerId, layer.animationTimeLink?.sourceLayerId, layer.particleEmitter?.anchor?.layerId,
      adjustment?.kind === 'mask' ? adjustment.maskLayerId : undefined,
      ...layer.parentKeys?.map(key => key.parentLayerId) ?? [], ...masks.get(id) ?? []];
    for (const ref of references) if (ref) required.add(ref);
  }
  return shot.layers.filter(layer => required.has(layer.id));
}

/** Optional isolation applies to outer layers; export reachability checks every nested occurrence. */
export function reachableCompositionShots(project: Project, roots: readonly Shot[], outputLayerId?: string, visibleOnly = false) {
  const definitions = new Map((project.compositions ?? []).map(item => [item.id, item]));
  const seen = new Set<Shot>();
  const layers = (shot: Shot, selected?: string) => visibleOnly ? contributingLayers(shot, selected)
    : shot.layers.filter(layer => !selected || selected === layer.id);
  const pending = roots.flatMap(shot => layers(shot, outputLayerId));
  const shots: Shot[] = [];
  for (let i = 0; i < pending.length; i++) {
    const layer = pending[i]!;
    if (layer.source.kind !== 'composition') continue;
    const definition = definitions.get(layer.source.compositionId);
    if (!definition) continue;
    const content = visibleOnly ? effectiveCompositionContent(project, definition, layer).content : definition.content;
    if (seen.has(content)) continue;
    seen.add(content);
    shots.push(content);
    pending.push(...layers(content));
  }
  return shots;
}

export const resolveCompositionAudioClips = collectCompositionAudioOccurrences;

const compositionDialogueCache = new WeakMap<Project, WeakMap<Shot, Dialogue[]>>();

export function resolveCompositionDialogues(project: Project, shot: Shot): Dialogue[] {
  if (!shot.layers?.some(layer => layer.source.kind === 'composition')) return shot.dialogues ?? [];
  let byShot = compositionDialogueCache.get(project);
  const cached = byShot?.get(shot);
  if (cached) return cached;
  const lines = [...shot.dialogues];
  visitCompositionPlaybackWindows(project, shot, ({ content, clock, start, end, path }) => {
    for (const line of content.dialogues) {
      const [first, last] = linearInterval(clock, line.startMs, line.endMs);
      const startMs = Math.round(Math.max(start, first));
      const endMs = Math.round(Math.min(end, last));
      if (endMs <= startMs) continue;
      const subtitle = line.subtitleWindow;
      const [captionFirst, captionLast] = subtitle ? linearInterval(clock, subtitle.startMs, subtitle.endMs) : [first, last];
      const subtitleWindow = { startMs: Math.round(Math.max(start, captionFirst)), endMs: Math.round(Math.min(end, captionLast)) };
      lines.push({ ...line, id: occurrenceId(shot.id, path, line.id), startMs, endMs,
        ...(line.audioClipId ? { audioClipId: occurrenceId(shot.id, path, line.audioClipId) } : {}),
        subtitleStyleId: line.subtitleStyleId ?? content.defaultSubtitleStyleId,
        ...(subtitleWindow.endMs > subtitleWindow.startMs ? { subtitleWindow } : { subtitleHidden: true, subtitleWindow: undefined }),
      });
    }
  });
  if (!byShot) {
    byShot = new WeakMap();
    compositionDialogueCache.set(project, byShot);
  }
  byShot.set(shot, lines);
  return lines;
}
