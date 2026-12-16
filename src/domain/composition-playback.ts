import { effectiveCompositionContent } from './services/CompositionParameterService';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Dialogue } from './models/dialogue';
import type { AudioClip } from './models/audio';
import type { Project } from './models/project';
import type { Shot } from './models/shot';

/** Optional layer isolation is only applied at the outermost selection. */
export function reachableCompositionShots(project: Project, roots: readonly Shot[], outputLayerId?: string) {
  const definitions = new Map((project.compositions ?? []).map(item => [item.id, item.content]));
  const seen = new Set<string>();
  const pending = roots.flatMap(shot => shot.layers.flatMap(layer => layer.source.kind === 'composition' &&
    (!outputLayerId || outputLayerId === layer.id) ? [layer.source.compositionId] : []));
  const shots: Shot[] = [];
  for (let i = 0; i < pending.length; i++) {
    const id = pending[i]!;
    if (seen.has(id)) continue;
    seen.add(id);
    const content = definitions.get(id);
    if (!content) continue;
    shots.push(content);
    for (const layer of content.layers) if (layer.source.kind === 'composition') pending.push(layer.source.compositionId);
  }
  return shots;
}

// A runtime-only UUID derived from the full occurrence path and clip identity.
function occurrenceUuid(path: string) {
  const hex = bytesToHex(sha256(path));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function walkOrdinaryOccurrences(project: Project, origin: Shot, visit: (shot: Shot, path: string, endMs: number) => void) {
  const definitions = new Map((project.compositions ?? []).map(item => [item.id, item]));
  const visited = new Set<string>();
  const walk = (source: Shot, path: string, visibleEnd: number) => {
    for (const layer of source.layers) {
      if (layer.source.kind !== 'composition' || !layer.visible) continue;
      const composition = layer.source.compositionId;
      if (visited.has(composition)) continue;
      const definition = definitions.get(composition);
      if (!definition) continue;
      const { content } = effectiveCompositionContent(project, definition, layer);
      const occurrence = path + ':' + layer.id;
      const end = Math.min(visibleEnd, content.durationMs);
      visit(content, occurrence, end);
      visited.add(composition);
      walk(content, occurrence, end);
      visited.delete(composition);
    }
  };
  walk(origin, origin.id, origin.durationMs);
}

/** G01 ordinary-rate occurrences. The source's visible duration is a half-open window. */
export function resolveCompositionAudioClips(project: Project, shot: Shot): readonly AudioClip[] {
  if (!shot.layers.some(layer => layer.source.kind === 'composition')) return shot.audioClips;
  const derived: AudioClip[] = [...shot.audioClips];
  walkOrdinaryOccurrences(project, shot, (content, occurrence, end) => {
    for (const clip of content.audioClips) {
      if (clip.startMs >= end) continue;
      const endMs = Math.min(clip.endMs, end);
      if (endMs > clip.startMs) derived.push({ ...clip, id: occurrenceUuid(occurrence + ':' + clip.id), endMs });
    }
  });
  return derived;
}

export function resolveCompositionDialogues(project: Project, shot: Shot): Dialogue[] {
  if (!shot.layers.some(layer => layer.source.kind === 'composition')) return shot.dialogues;
  const lines = [...shot.dialogues];
  walkOrdinaryOccurrences(project, shot, (content, occurrence, end) => {
    for (const line of content.dialogues) {
      if (line.startMs >= end) continue;
      const endMs = Math.min(line.endMs, end);
      if (endMs <= line.startMs) continue;
      const subtitleWindow = line.subtitleWindow;
      lines.push({ ...line, id: occurrenceUuid(occurrence + ':' + line.id), endMs,
        subtitleStyleId: line.subtitleStyleId ?? content.defaultSubtitleStyleId,
        ...(subtitleWindow && subtitleWindow.startMs < end
          ? { subtitleWindow: { ...subtitleWindow, endMs: Math.min(subtitleWindow.endMs, end) } }
          : subtitleWindow ? { subtitleHidden: true } : {}),
      });
    }
  });
  return lines;
}
