import type { AudioClip } from './models/audio';

export function audioClipDurationMs(
  clip: Pick<AudioClip, 'startMs' | 'endMs'>,
): number {
  return clip.endMs - clip.startMs;
}

export function audioClipShiftBounds(clip: Pick<AudioClip, 'startMs' | 'endMs'>, shotDurationMs: number) {
  return { minDeltaMs: -clip.startMs, maxDeltaMs: shotDurationMs - clip.endMs };
}

/** Apply one already bounded group delta, preserving the source trim and fades. */
export function shiftAudioClips(clips: readonly AudioClip[], ids: ReadonlySet<string>, deltaMs: number): AudioClip[] {
  return clips.map(clip => ids.has(clip.id)
    ? { ...clip, startMs: clip.startMs + deltaMs, endMs: clip.endMs + deltaMs } : clip);
}

export function isAudioClipActiveAtTime(
  clip: Pick<AudioClip, 'startMs' | 'endMs'>,
  timeMs: number,
): boolean {
  return Number.isFinite(timeMs) && clip.startMs <= timeMs && timeMs < clip.endMs;
}

export function audioClipSourceTimeMs(
  clip: Pick<AudioClip, 'startMs' | 'offsetMs'>,
  timeMs: number,
): number {
  return clip.offsetMs + timeMs - clip.startMs;
}

/** Linear amplitude, not HTMLMediaElement.volume (which cannot exceed 1). */
export function audioClipGain(volume: number): number {
  if (!Number.isFinite(volume) || volume < 0 || volume > 2) {
    throw new Error('Audio gain must be a finite number within 0..2.');
  }
  return volume;
}

/** Source ranges are half-open. Only explicitly opted-in dialogue timing may round a 1 ms tail down. */
export function resolveRecordingSourceRange(
  startMs: number, requestedEndMs: number, durationMs: number, allowOneMsTailTrim = false,
) {
  const trimTail = allowOneMsTailTrim && requestedEndMs === durationMs + 1;
  const endMs = trimTail ? durationMs : requestedEndMs;
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
      startMs < 0 || endMs <= startMs || endMs > durationMs) return undefined;
  return { startMs, endMs, ...(trimTail && { sourceTailTrimmedMs: 1 as const }) };
}

export const recordingTailTrimNotice = '录音尾端超出 1 ms，已按实际录音终点截齐。';
