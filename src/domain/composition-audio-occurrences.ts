import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { compositionClockBounds } from './composition-source-time';
import type { AudioClip } from './models/audio';
import type { CompositionPlayback } from './models/compositionPlayback';
import type { Project } from './models/project';
import type { Shot } from './models/shot';
import { effectiveCompositionContent } from './services/CompositionParameterService';

export interface CompositionAudioOccurrence extends AudioClip {
  readonly instancePath?: ReadonlyArray<{ readonly layerId: string; readonly pass: number }>;
  readonly playbackRate?: number;
  readonly reverse?: true;
  readonly sourceEndMs?: number;
}

export type AffineClock = { readonly rate: number; readonly intercept: number };
type Segment = AffineClock & { readonly start: number; readonly end: number; readonly pass: number };

function* visiblePasses(durationMs: number, fps: number, parentStart: number, parentEnd: number, timing?: CompositionPlayback): Generator<Segment> {
  const range = compositionClockBounds(durationMs, fps, timing);
  if (!range || parentEnd <= parentStart) return;
  const start = timing?.startMs ?? 0;
  const magnitude = timing?.rate ?? 1;
  const window = range.span / magnitude;
  const available = timing?.loop ? timing.passes ?? Infinity : 1;
  const first = Math.max(0, Math.floor((parentStart - start) / window));
  const last = Math.min(available, Math.ceil((parentEnd - start) / window));
  for (let pass = first; pass < last; pass++) {
    const parentOrigin = start + pass * window;
    const visibleStart = Math.max(parentStart, parentOrigin);
    const visibleEnd = Math.min(parentEnd, parentOrigin + window);
    if (visibleEnd <= visibleStart) continue;
    const rate = timing?.reverse ? -magnitude : magnitude;
    yield { start: visibleStart, end: visibleEnd, rate, pass,
      intercept: (rate < 0 ? range.end : range.start) - rate * parentOrigin };
  }
}

export function linearInterval(clock: AffineClock, start: number, end: number) {
  const first = (start - clock.intercept) / clock.rate, last = (end - clock.intercept) / clock.rate;
  return [Math.min(first, last), Math.max(first, last)] as const;
}

export function occurrenceId(rootId: string, path: NonNullable<CompositionAudioOccurrence['instancePath']>, clipId: string) {
  const input = [rootId, ...path.flatMap(step => [step.layerId, step.pass]), clipId].join(':');
  const hex = bytesToHex(sha256(input));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface CompositionPlaybackWindow {
  content: Shot;
  clock: AffineClock;
  start: number;
  end: number;
  path: NonNullable<CompositionAudioOccurrence['instancePath']>;
  volume: number;
}

export function visitCompositionPlaybackWindows(project: Project, root: Shot, visit: (window: CompositionPlaybackWindow) => void) {
  if (!root.layers?.some(layer => layer.source.kind === 'composition')) return;
  const definitions = new Map((project.compositions ?? []).map(item => [item.id, item]));
  const walk = (shot: Shot, clock: AffineClock, rootStart: number, rootEnd: number,
    path: NonNullable<CompositionAudioOccurrence['instancePath']>, inheritedVolume: number, ancestors: ReadonlySet<string>) => {
    // A negative ancestor clock reverses the parent interval but not its bounds.
    const x = clock.rate * rootStart + clock.intercept, y = clock.rate * rootEnd + clock.intercept;
    const parentStart = Math.min(x, y), parentEnd = Math.max(x, y);
    for (const layer of shot.layers) {
      if (layer.source.kind !== 'composition' || !layer.visible) continue;
      const definition = definitions.get(layer.source.compositionId);
      if (!definition || ancestors.has(definition.id)) continue;
      const volume = Math.min(2, inheritedVolume * (layer.compositionVolume ?? 1));
      const { content } = effectiveCompositionContent(project, definition, layer);
      for (const segment of visiblePasses(content.durationMs, project.fps, parentStart, parentEnd, layer.compositionTiming)) {
        const [inRoot, outRoot] = linearInterval(clock, segment.start, segment.end);
        const start = Math.max(rootStart, inRoot), end = Math.min(rootEnd, outRoot);
        if (end <= start) continue;
        const clockInChild = { rate: segment.rate * clock.rate, intercept: segment.rate * clock.intercept + segment.intercept };
        if (!Number.isFinite(clockInChild.rate) || !Number.isFinite(clockInChild.intercept) || !clockInChild.rate) continue;
        const location = [...path, { layerId: layer.id, pass: segment.pass }];
        visit({ content, clock: clockInChild, start, end, path: location, volume });
        walk(content, clockInChild, start, end, location, volume, new Set([...ancestors, definition.id]));
      }
    }
  };
  walk(root, { rate: 1, intercept: 0 }, 0, root.durationMs, [], 1, new Set());
}

const compositionAudioOccurrenceCache = new WeakMap<
  Project,
  WeakMap<Shot, readonly CompositionAudioOccurrence[]>
>();

/** Build one audible half-open interval per concrete occurrence, not per definition.
 * Ancestor clocks compose continuously; rounding is deferred to the root output boundary. */
export function collectCompositionAudioOccurrences(project: Project, root: Shot): readonly CompositionAudioOccurrence[] {
  if (!root.layers?.some(layer => layer.source.kind === 'composition') && !root.audioClips?.some(clip => clip.muted)) return root.audioClips ?? [];
  let byShot = compositionAudioOccurrenceCache.get(project);
  const cached = byShot?.get(root);
  if (cached) return cached;
  const assetDurations = new Map(project.assets.filter(item => item.kind === 'audio').map(item => [item.id, item.durationMs]));
  const clips: CompositionAudioOccurrence[] = (root.audioClips ?? []).map(clip => clip.muted ? { ...clip, volume: 0 } : clip);
  visitCompositionPlaybackWindows(project, root, ({ content, clock, start, end, path, volume }) => {
    if (volume === 0) return;
    for (const clip of content.audioClips) {
      const bySource = assetDurations.get(clip.assetId);
      const { playbackRate: clipRate = 1, ...source } = clip;
      const localLast = Math.min(clip.endMs, bySource === undefined ? Infinity : clip.startMs + (bySource - clip.offsetMs) / clipRate);
      if (localLast <= clip.startMs) continue;
      const [incoming, outgoing] = linearInterval(clock, clip.startMs, localLast);
      const exactStart = Math.max(start, incoming), exactEnd = Math.min(end, outgoing);
      if (exactEnd <= exactStart) continue;
      const startMs = Math.round(exactStart), endMs = Math.round(exactEnd);
      if (endMs <= startMs) continue;
      const atFirst = exactStart * clock.rate + clock.intercept;
      const atLast = exactEnd * clock.rate + clock.intercept;
      const offsetMs = Math.max(clip.offsetMs, Math.round((Math.min(atFirst, atLast) - clip.startMs) * clipRate + clip.offsetMs));
      const sourceEndMs = Math.min(bySource ?? Infinity, Math.round((Math.max(atFirst, atLast) - clip.startMs) * clipRate + clip.offsetMs));
      if (sourceEndMs <= offsetMs) continue;
      const playbackRate = Math.abs(clock.rate) * clipRate;
      const reverse = clock.rate < 0;
      clips.push({ ...source, id: occurrenceId(root.id, path, clip.id), startMs, endMs, offsetMs,
        instancePath: path, volume: clip.muted ? 0 : Math.min(2, clip.volume * volume),
        ...(reverse || playbackRate !== 1 ? { playbackRate, sourceEndMs, ...(reverse ? { reverse: true as const } : {}) } : {}),
      });
    }
  });
  clips.sort((a, b) => a.startMs - b.startMs);
  if (!byShot) {
    byShot = new WeakMap();
    compositionAudioOccurrenceCache.set(project, byShot);
  }
  byShot.set(root, clips);
  return clips;
}

/** Trim in parent time, retaining the correct end of the source for a reversed interval. */
export function trimCompositionAudioOccurrence(clip: CompositionAudioOccurrence, startMs: number, endMs: number): CompositionAudioOccurrence {
  const rate = clip.playbackRate ?? 1;
  const sourceEnd = clip.sourceEndMs ?? clip.offsetMs + Math.round((clip.endMs - clip.startMs) * rate);
  const from = Math.max(0, startMs - clip.startMs), to = Math.min(clip.endMs - clip.startMs, endMs - clip.startMs);
  const lower = clip.reverse ? sourceEnd - to * rate : clip.offsetMs + from * rate;
  const upper = clip.reverse ? sourceEnd - from * rate : clip.offsetMs + to * rate;
  return { ...clip, startMs, endMs, offsetMs: Math.max(clip.offsetMs, Math.round(lower)),
    ...(clip.playbackRate ? { sourceEndMs: Math.min(sourceEnd, Math.round(upper)) } : {}),
  };
}
