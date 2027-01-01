import { setImmediate } from 'node:timers/promises';
import { MOUTH_POSE_SAMPLE_RATE, type MouthPoseAnalysisResponse, type MouthPoseAnalysisRequest } from '../../shared/mouth-pose-analysis-api';

type Segment = NonNullable<MouthPoseAnalysisResponse>[number];
const FRAME_MS = 40;
const silenceThreshold = (peak: number) => Math.max(0.003, peak * 0.045);

/** Same time grid and rest threshold as mouth analysis. Measure stereo
 * power, not L+R, so opposite-polarity channels don't erase speech. */
export function dialogueEnergy(clip: import('./audio-incremental-mix').DecodedStereoClip, durationMs: number) {
  const window = clip.sampleRate * FRAME_MS / 1000 * 2;
  const levels: { timeMs: number; level: number }[] = [];
  let peak = 0;
  for (let t = 0, start = 0; t < durationMs; t += FRAME_MS, start += window) {
    const end = Math.min(start + window, clip.stereo.length);
    let sum = 0;
    for (let i = start; i < end; ++i) sum += clip.stereo[i]! ** 2;
    const level = Math.sqrt(sum / Math.max(1, end - start));
    if (!Number.isFinite(level)) return [];
    peak = Math.max(level, peak);
    levels.push({ timeMs: t, level });
  }
  const silence = silenceThreshold(peak);
  for (const sample of levels) sample.level = sample.level <= silence ? 0 : sample.level / peak;
  return levels;
}
const FRAME_SAMPLES = MOUTH_POSE_SAMPLE_RATE * FRAME_MS / 1_000;
const F1 = [260, 340, 420, 500, 580, 660, 740, 820];
const F2 = [900, 1_100, 1_300, 1_500, 1_700, 1_900, 2_100, 2_300, 2_500];
const coefficients = new Map([...F1, ...F2].map((hz) => [hz, 2 * Math.cos(2 * Math.PI * hz / MOUTH_POSE_SAMPLE_RATE)]));
const window = Float32Array.from({ length: FRAME_SAMPLES }, (_, i) =>
  0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FRAME_SAMPLES - 1)));

function formant(samples: Float32Array, frequencies: readonly number[]) {
  let power = 0;
  let frequency = frequencies[0]!;
  for (const hz of frequencies) {
    const coefficient = coefficients.get(hz)!;
    let previous = 0;
    let beforePrevious = 0;
    for (const sample of samples) {
      const next = sample + coefficient * previous - beforePrevious;
      beforePrevious = previous;
      previous = next;
    }
    const energy = previous ** 2 + beforePrevious ** 2 - coefficient * previous * beforePrevious;
    if (energy > power) {
      power = energy;
      frequency = hz;
    }
  }
  return { frequency, power };
}

/** Acoustic draft inspired by AniCraft's bounded energy + formant approach. */
export async function analyzeMouthPosePcm(
  pcm: Buffer, durationMs: number, signal?: AbortSignal, mode: MouthPoseAnalysisRequest['mode'] = 'acoustic',
): Promise<NonNullable<MouthPoseAnalysisResponse>> {
  signal?.throwIfAborted();
  const frameCount = Math.ceil(durationMs / FRAME_MS);
  const count = Math.min(Math.floor(pcm.length / 2), frameCount * FRAME_SAMPLES);
  const levels = new Float32Array(frameCount);
  let peak = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0;
    for (let i = frame * FRAME_SAMPLES; i < Math.min(count, (frame + 1) * FRAME_SAMPLES); i += 1) {
      sum += (pcm.readInt16LE(i * 2) / 32768) ** 2;
    }
    levels[frame] = Math.sqrt(sum / FRAME_SAMPLES);
    peak = Math.max(peak, levels[frame]!);
  }
  const silence = silenceThreshold(peak);
  const scratch = new Float32Array(FRAME_SAMPLES);
  const states: Segment['category'][] = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    // Keep one peak and smoothing pass across the whole clip, yielding during formant analysis.
    if (frame && frame % 64 === 0) await setImmediate(undefined, { signal });
    if (levels[frame]! <= silence) {
      states.push('rest');
      continue;
    }
    if (mode === 'open-close') { states.push('open'); continue; }
    if (mode === 'energy') {
      states.push(levels[frame]! < peak * 0.23 ? 'closed' : levels[frame]! >= peak * 0.68 ? 'wide' : 'open');
      continue;
    }
    for (let i = 0; i < FRAME_SAMPLES; i += 1) {
      const sample = frame * FRAME_SAMPLES + i;
      scratch[i] = sample < count ? pcm.readInt16LE(sample * 2) * window[i]! / 32768 : 0;
    }
    const low = formant(scratch, F1);
    const high = formant(scratch, F2);
    if (levels[frame]! < peak * 0.23 && low.frequency <= 340 && high.power < low.power * 0.42) {
      states.push('closed');
    } else if (high.frequency >= 1_700 && high.power > low.power * 0.04) {
      states.push('wide');
    } else if (low.frequency < 520 && (high.frequency <= 1_300 || high.power < low.power * 1e-8)) {
      // Below -80 dB relative to F1, a pure tone's apparent F2 is resampling noise.
      states.push('round');
    } else {
      states.push('open');
    }
  }
  // Bridge single-frame transitions within voiced speech. Keep detected rests.
  const smoothed = states.map((state, i) => {
    const before = states[i - 1];
    const after = states[i + 1];
    return state !== 'rest' && before && before === after && before !== 'rest' ? before : state;
  });
  const segments: Segment[] = [];
  for (const [i, category] of smoothed.entries()) {
    const endMs = Math.min(durationMs, (i + 1) * FRAME_MS);
    const last = segments.at(-1);
    if (last?.category === category) last.endMs = endMs;
    else segments.push({ startMs: i * FRAME_MS, endMs, category });
  }
  return segments;
}
