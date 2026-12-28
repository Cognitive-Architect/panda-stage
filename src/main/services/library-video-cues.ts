import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { z } from 'zod';
import type { LibraryVideoCueResultSchema } from '../../shared/fla-library-api';
import type { FFmpegAdapter } from './FFmpegAdapter';
import { videoFrameIntervals } from './fla-native-video-probe';
import { decodeRgbaPng } from './sprite-sheet-atlas';

type CueResult = z.infer<typeof LibraryVideoCueResultSchema>;

/** Display-order evidence, not actor identity, camera tracking, or semantic classification. */
export async function discoverLibraryVideoCues(source: string, cue: CueResult['cue'], video: Pick<FFmpegAdapter, 'probeReferenceVideo' | 'decodeFlaVideoFramesSequential'>, signal: AbortSignal): Promise<CueResult> {
  const unknown: CueResult = { cue, status: 'unknown', candidates: [] };
  let directory: string | undefined;
  try {
    const clip = await video.probeReferenceVideo(source, undefined, signal);
    const { frames, mediaRange } = videoFrameIntervals(clip);
    if (frames.length < 2) return unknown;
    const factor = Math.min(1, 96 / Math.max(clip.width, clip.height));
    const width = Math.max(1, Math.round(clip.width * factor)), height = Math.max(1, Math.round(clip.height * factor));
    directory = await mkdtemp(path.join(tmpdir(), 'panda-video-cues-'));
    const { framePaths } = await video.decodeFlaVideoFramesSequential({
      videoPath: source, outputDirectory: directory, maxFrames: clip.frameCount,
      expectedFrameCount: clip.frameCount, streamIndex: clip.streamIndex, analysisPng: { width, height },
      ...(clip.alphaMode && (clip.codec === 'vp8' || clip.codec === 'vp9') && { alphaDecoder: clip.codec }),
    }, signal);
    const candidates: CueResult['candidates'] = [];
    let previous: Uint8Array | undefined;
    for (const frame of frames) {
      signal.throwIfAborted();
      const { data } = decodeRgbaPng(await readFile(framePaths[frame.index]!, { signal }), width * height);
      if (previous) {
        let changed = 0;
        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3]! / 255, b = previous[i + 3]! / 255;
          if (Math.max(Math.abs(a - b) * 255,
            Math.abs(data[i]! * a - previous[i]! * b),
            Math.abs(data[i + 1]! * a - previous[i + 1]! * b),
            Math.abs(data[i + 2]! * a - previous[i + 2]! * b)) >= 40) changed++;
        }
        const changedFraction = changed / (data.length / 4);
        if (cue === 'movement' ? changedFraction >= 0.015 && changedFraction < 0.45 : changedFraction >= 0.45) {
          const center = mediaRange.startMs + frame.startMs;
          const range = { startMs: Math.max(Math.ceil(mediaRange.startMs), Math.floor(center - 750)),
            endMs: Math.min(Math.floor(mediaRange.endMs), Math.ceil(center + Math.max(750, frame.durationMs))) };
          if (range.endMs > range.startMs) candidates.push({ range, changedFraction });
        }
      }
      previous = data;
    }
    const selected: typeof candidates = [];
    for (const candidate of candidates.sort((a, b) => b.changedFraction - a.changedFraction)) {
      if (selected.some(item => item.range.startMs < candidate.range.endMs && candidate.range.startMs < item.range.endMs)) continue;
      selected.push(candidate);
      if (selected.length === 12) break;
    }
    return { cue, status: selected.length ? 'observed' : 'no-observed-cue', candidates: selected.sort((a, b) => a.range.startMs - b.range.startMs) };
  } catch {
    signal.throwIfAborted();
    return unknown;
  } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
}
