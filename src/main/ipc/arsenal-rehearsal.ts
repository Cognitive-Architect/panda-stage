import { setImmediate as yieldToEditor } from 'node:timers/promises';
import type { ArsenalRehearsal } from '../../shared/fla-library-api';
import { buildAnimationGeometry } from '../services/FlaFrameSequenceCommitService';
import type { ConfirmedSequenceFrame } from '../services/fla-frame-sequence-service';

export type Shrink = (bytes: Uint8Array, edge: number, crop?: Electron.Rectangle) => string;

export async function makeRehearsal(sequenceId: string, source: { frames: ConfirmedSequenceFrame[]; fps: number },
  shrink: Shrink, signal: AbortSignal): Promise<ArsenalRehearsal> {
  const geometry = buildAnimationGeometry(source.frames);
  if (!geometry || !(source.fps > 0)) throw Error('缺少动作范围或帧率，可继续查看静帧。');
  // Keep the decoded trial near 64 MiB or less. The commit still uses the full-size originals.
  const edge = Math.min(640, Math.floor(Math.sqrt(16 * 1024 * 1024 / source.frames.length)));
  const frames: ArsenalRehearsal['frames'] = [];
  const images = new Map<string, string>();
  for (const [index, frame] of source.frames.entries()) {
    signal.throwIfAborted();
    const { offset, sourceViewport } = geometry.frames[index]!;
    const pngBase64 = images.get(frame.sha256) ?? shrink(frame.pngBytes, edge);
    images.set(frame.sha256, pngBase64);
    frames.push({ frameIndex: frame.frameIndex, ...offset, width: sourceViewport.width, height: sourceViewport.height, pngBase64 });
    await yieldToEditor();
  }
  return { kind: 'rehearsal', sequenceId, fps: source.fps, canvas: geometry.canvas, frames };
}
