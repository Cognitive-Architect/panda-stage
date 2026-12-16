import { collectCompositionAudioOccurrences, linearInterval, occurrenceId, visitCompositionPlaybackWindows } from './composition-audio-occurrences';
import type { Dialogue } from './models/dialogue';
import type { Project } from './models/project';
import type { Shot } from './models/shot';

/** Optional layer isolation is only applied at the outermost selection. */
export function reachableCompositionShots(project: Project, roots: readonly Shot[], outputLayerId?: string, visibleRootsOnly = false) {
  const definitions = new Map((project.compositions ?? []).map(item => [item.id, item.content]));
  const seen = new Set<string>();
  const pending = roots.flatMap(shot => (shot.layers ?? []).flatMap(layer => layer.source.kind === 'composition' &&
    (!outputLayerId || outputLayerId === layer.id) && (!visibleRootsOnly || layer.visible) ? [layer.source.compositionId] : []));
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

export const resolveCompositionAudioClips = collectCompositionAudioOccurrences;

export function resolveCompositionDialogues(project: Project, shot: Shot): Dialogue[] {
  if (!shot.layers?.some(layer => layer.source.kind === 'composition')) return shot.dialogues ?? [];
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
  return lines;
}
