import path from 'node:path';
import type { FFmpegAdapter } from './FFmpegAdapter';

type WebmAdapter = Pick<FFmpegAdapter, 'encodePngStream' | 'inspectIndependentWebm' | 'joinIndependentWebmSegments'>;
type ClosedSegmentAdapter = Pick<FFmpegAdapter, 'encodeIndependentMp4Segment' | 'inspectIndependentMp4' | 'joinIndependentMp4Segments'>;

export function sameWebmFrames(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((row, index) => row === right[index]);
}

/** Use the existing closed segment writer, private checkpoint and concat
 * ordering, but require VP9-specific decoded color/alpha proof for every part
 * and the assembled track. No MP4 session decoder shortcut applies to WebM. */
export function independentWebmAdapter(native: WebmAdapter,
  layout: readonly { name: string; from: number; cacheKey: string }[], output: string) {
  const verified = new Map<string, string[]>();
  let joinedFrames: string[] | undefined;
  const adapter: ClosedSegmentAdapter = {
    encodeIndependentMp4Segment: ({ outputPath, fps, frameCount, quality, videoBitrateKbps }, bytes, signal) =>
      native.encodePngStream({ outputPath, fps, frameCount, quality, videoBitrateKbps, webmAlpha: true }, bytes, signal),
    inspectIndependentMp4: async (file, expected, signal) => {
      const proof = await native.inspectIndependentWebm(file, expected, signal);
      if (path.resolve(file) !== path.resolve(output)) {
        verified.set(path.basename(file), proof.frames);
      } else {
        const byIdentity = new Map<string, string[]>();
        const ordered: string[] = [];
        for (const chunk of [...layout].sort((a, b) => a.from - b.from)) {
          // A same-job hard link has no new decoder run; its exact prior
          // identity was independently verified before the link was made.
          const frames = verified.get(chunk.name) ?? byIdentity.get(chunk.cacheKey);
          if (!frames) throw Error('Missing independent WebM segment proof.');
          ordered.push(...frames);
          byIdentity.set(chunk.cacheKey, frames);
        }
        if (!sameWebmFrames(ordered, proof.frames)) throw Error('Joined WebM changed decoded color or alpha.');
        joinedFrames = proof.frames;
      }
      return proof.signature;
    },
    joinIndependentMp4Segments: (request, signal) => native.joinIndependentWebmSegments(request, signal),
  };
  return { adapter, joinedFrames: () => joinedFrames };
}
