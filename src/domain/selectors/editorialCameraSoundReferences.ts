import { occurrenceId as audioOccurrenceId } from '../composition-audio-occurrences';
import type { Project } from '../models/project';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs, resolveExportFrameAuthoringTime,
  resolveTimelineFrameTime } from '../timeline/frame-grid';
import { editorialClock, editorialView, type EditorialSpan } from './editorialClock';
import { editorialSourceTime } from './editorialTiming';
import { selectExportAudioGroups } from './editorialMix';

export type CameraSoundReference = {
  id: string; label: string; atMs: number; sourceTimeMs: number; edge: 'start' | 'end';
};

export function cameraSoundReferenceKey(reference: CameraSoundReference) {
  return JSON.stringify([reference.id, reference.edge, reference.atMs]);
}

/** Scheduled entrances and dialogue exits, not detected beats or proof of audibility. */
export function editorialCameraSoundReferences(project: Project, sequenceId: string, occurrenceId: string) {
  const view = editorialView(project, sequenceId);
  const spans = editorialClock(view).spans;
  const span = spans.find(item => item.occurrence?.id === occurrenceId);
  if (!span || span.reverse || span.occurrence?.exchange?.gap) return [];
  const dialogueLabels = new Map<string, { label: string; first: boolean; last: boolean }>();
  for (const item of spans) {
    if (!item.occurrence) continue;
    for (const line of item.shot.dialogues) {
      if (!line.audioClipId) continue;
      const speaker = project.characters.find(character => character.id === line.characterId)?.name ?? '旁白';
      const clips = line.voiceSplice?.clips.map(clip => clip.id) ?? [line.audioClipId];
      clips.forEach((id, index) => dialogueLabels.set(audioOccurrenceId(item.occurrence!.id, [], id), {
        label: `${speaker}：${line.text.slice(0, 40)}`, first: index === 0, last: index === clips.length - 1,
      }));
    }
  }
  const refs: CameraSoundReference[] = [];
  for (const group of selectExportAudioGroups(view)) {
    // Envelope splits are implementation boundaries, not new voice entrances or exits.
    type Clip = typeof group.clips[number];
    const intervals = new Map<string, { first: Clip; last: Clip }>();
    for (const clip of group.clips) {
      const id = clip.mixSourceClipId ?? clip.id;
      const current = intervals.get(id);
      if (!current) intervals.set(id, { first: clip, last: clip });
      else {
        if (clip.startMs < current.first.startMs) current.first = clip;
        if (clip.endMs > current.last.endMs) current.last = clip;
      }
    }
    const append = (id: string, clip: Clip, edge: CameraSoundReference['edge']) => {
      const atMs = group.startMs + (edge === 'start' ? clip.startMs : clip.endMs);
      if (atMs <= span.startMs || atMs >= span.endMs || clip.volume <= 0 ||
        clip.gainEnvelope?.every(point => point.gain === 0)) return;
      const sourceTimeMs = span.sourceInMs + (atMs - span.startMs) * span.rate;
      const owner = dialogueLabels.get(id);
      if (owner && !(edge === 'start' ? owner.first : owner.last)) return;
      const label = owner?.label ?? clip.name;
      if (sourceTimeMs < span.sourceOutMs) refs.push({ id, edge,
        label: edge === 'end' ? label + ' · 录音出点' : label, atMs, sourceTimeMs });
    };
    for (const [id, interval] of intervals) {
      append(id, interval.first, 'start');
      if (interval.last.role === 'dialogue') append(id, interval.last, 'end');
    }
  }
  refs.sort((a, b) => a.atMs - b.atMs);
  const bounded = (edge: CameraSoundReference['edge']) => {
    const candidates = refs.filter(ref => ref.edge === edge);
    const seen = new Set<number>();
    const primary: CameraSoundReference[] = [], simultaneous: CameraSoundReference[] = [];
    for (const ref of candidates) {
      (seen.has(ref.atMs) ? simultaneous : primary).push(ref);
      seen.add(ref.atMs);
    }
    return [...primary, ...simultaneous].slice(0, 48);
  };
  return [...bounded('start'), ...bounded('end')].sort((a, b) => a.atMs - b.atMs);
}

/** Map visible editorial output frames to the formal native camera sampling clock. */
export function sceneCutOutputClock(span: EditorialSpan, fps: number) {
  const firstFrame = exportFrameIndexAtOrAfter(span.startMs, fps);
  const frameLimit = exportFrameIndexAtOrAfter(span.endMs, fps);
  const sourceAtOutput = (atMs: number) =>
    resolveExportFrameAuthoringTime(editorialSourceTime(span, atMs), span.shot.durationMs);
  const firstVisible = (keyTime: number) => {
    let left = firstFrame, right = frameLimit;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (sourceAtOutput(exportFrameTimeMs(middle, fps)) < keyTime) left = middle + 1;
      else right = middle;
    }
    return left;
  };
  return { firstFrame, frameLimit, sourceAtOutput, firstVisible };
}

/** Convert a relative output-frame intent to a legal persisted source camera key. */
export function cameraCutRelativeToSound(soundAtMs: number, fps: number, span: EditorialSpan,
  intent: 'hold' | 'sound-first' | 'picture-first',
  bounds?: { previousSourceTimeMs: number; nextSourceTimeMs: number }) {
  if (span.reverse || soundAtMs <= span.startMs || soundAtMs >= span.endMs) return;
  const anchor = frameIndexForTimeMs(soundAtMs, fps);
  const frame = anchor + (intent === 'sound-first' ? 2 : intent === 'picture-first' ? -2 : 0);
  const outputTime = exportFrameTimeMs(frame, fps);
  if (!bounds && (frame < 0 || outputTime <= span.startMs || outputTime >= span.endMs)) return;
  const { firstFrame, frameLimit, sourceAtOutput, firstVisible } = sceneCutOutputClock(span, fps);
  const source = sourceAtOutput(outputTime);
  const previousOutputTime = exportFrameTimeMs(frame - 1, fps);
  const previousSource = frame > 0 && previousOutputTime >= span.startMs
    ? sourceAtOutput(previousOutputTime) : -1;
  const nearest = resolveTimelineFrameTime(source, span.shot.durationMs, fps);
  const index = frameIndexForTimeMs(nearest, fps);
  const candidate = intent === 'sound-first' && (nearest < source || nearest <= previousSource) ? frameTimeMs(index + 1, fps)
    : intent === 'picture-first' && nearest > source ? frameTimeMs(index - 1, fps) : nearest;
  if (bounds) {
    const visible = (keyTime: number) => {
      if (keyTime <= bounds.previousSourceTimeMs || keyTime >= bounds.nextSourceTimeMs ||
        keyTime <= span.sourceInMs || keyTime >= span.sourceOutMs || keyTime > span.shot.durationMs) return false;
      const visibleFrame = firstVisible(keyTime);
      if (visibleFrame >= frameLimit || visibleFrame <= firstVisible(bounds.previousSourceTimeMs) ||
        sourceAtOutput(exportFrameTimeMs(visibleFrame, fps)) >= bounds.nextSourceTimeMs) return false;
      const visibleTime = exportFrameTimeMs(visibleFrame, fps);
      return intent === 'sound-first' ? visibleTime > soundAtMs
        : intent === 'picture-first' ? visibleTime < soundAtMs : visibleFrame === anchor;
    };
    if (visible(candidate)) return candidate;
    // Preserve the requested order with a smaller offset if the preferred
    // timing collides with a neighboring cut. Never cross that cut.
    const distance = intent === 'hold' ? 0 : 2;
    for (let step = 0; step <= distance; step++) {
      const retryFrame = frame + (intent === 'picture-first' ? step : -step);
      if (retryFrame < firstFrame || retryFrame >= frameLimit) continue;
      const retrySource = sourceAtOutput(exportFrameTimeMs(retryFrame, fps));
      const nearestKey = frameIndexForTimeMs(Math.min(retrySource, bounds.nextSourceTimeMs - 1), fps);
      const key = frameTimeMs(nearestKey, fps);
      const atOrBefore = key <= retrySource && key < bounds.nextSourceTimeMs ? key : frameTimeMs(nearestKey - 1, fps);
      if (visible(atOrBefore)) return atOrBefore;
    }
    return;
  }
  if (candidate <= span.sourceInMs || candidate >= span.sourceOutMs || candidate > span.shot.durationMs) return;

  // The round-trip source key can land between output samples (especially
  // on a retimed occurrence). Check what the actual output samples show.
  if (intent === 'picture-first' && (outputTime >= soundAtMs || source < candidate)) return;
  if (intent === 'sound-first') {
    if (outputTime <= soundAtMs || previousSource >= candidate) return;
    const lastInSpan = frameLimit - 1;
    if (lastInSpan < frame || sourceAtOutput(exportFrameTimeMs(lastInSpan, fps)) < candidate) return;
  }
  return candidate;
}
