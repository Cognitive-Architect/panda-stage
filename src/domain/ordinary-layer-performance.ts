import type { Project } from './models/project';
import { targetTracks } from './animation-track-ops';
import { frameTimeMs } from './timeline/frame-grid';

interface OrdinaryLayerPopShake {
  startFrame: number;
  waitFrames: number;
  entranceFrames: number;
  settleFrames: number;
  shakeFrames: number;
  betweenShakesFrames: number;
  holdFrames: number;
  exitFrames: number;
  entryOffsetX: number;
  overshootOffsetX: number;
  firstShake: number;
  secondShake: number;
  exitOffsetX: number;
}

/** Generate editable native X keys in an unoccupied tail; never replace authored motion. */
export function planOrdinaryLayerPopShake(project: Project, shotId: string, layerId: string, input: OrdinaryLayerPopShake) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const source = layer?.source;
  if (!shot || !layer || shot.backgroundLayerId === layerId || layer.locked || source?.kind !== 'asset' ||
    !project.assets.some(asset => asset.id === source.assetId && asset.kind === 'image')) {
    throw new Error('Select an editable foreground image for this performance.');
  }
  const start = input.startFrame;
  const entrance = start + input.waitFrames;
  const peak = entrance + input.entranceFrames;
  const firstStart = peak + input.settleFrames;
  const firstEnd = firstStart + input.shakeFrames;
  const secondStart = firstEnd + input.betweenShakesFrames;
  const secondEnd = secondStart + input.shakeFrames;
  const exitStart = secondEnd + input.holdFrames;
  const end = exitStart + input.exitFrames;
  if (frameTimeMs(end) >= shot.durationMs) throw new Error('The performance must end on a frame inside the Shot.');

  const property = 'transform.offsetX' as const;
  const track = targetTracks(layer.shotMotion?.tracks ?? [], { kind: 'layer', layerId }).find(row => row.property === property);
  const earlier = track?.keys.at(-1);
  if (earlier && earlier.timeMs >= frameTimeMs(start)) {
    throw new Error('The image already has horizontal keys at or after the start frame. Choose a free tail or explicitly revise the authored keys.');
  }
  // Keep the exact pre-window pose even between frames. A preceding user key
  // may already provide that hold; do not rewrite its outgoing interpolation.
  let guardTimeMs = start > 0 && input.entryOffsetX !== 0 ? frameTimeMs(start - 1) : null;
  if (guardTimeMs !== null && earlier && earlier.timeMs >= guardTimeMs) {
    if (earlier.interpolationToNext !== 'step' || earlier.curveToNext) {
      throw new Error('The preceding horizontal key does not hold its value. Start one frame later to preserve the authored curve.');
    }
    guardTimeMs = null;
  }
  const baseline = earlier?.value ?? 0;
  const positive = Math.floor(input.shakeFrames / 3);
  const negative = Math.floor(input.shakeFrames * 2 / 3);
  const points = [
    ...(guardTimeMs === null ? [] : [[start - 1, 0] as const]),
    [start, input.entryOffsetX], [entrance, input.entryOffsetX], [peak, input.overshootOffsetX],
    [firstStart, 0], [firstStart + positive, input.firstShake], [firstStart + negative, -input.firstShake], [firstEnd, 0],
    [secondStart, 0], [secondStart + positive, input.secondShake], [secondStart + negative, -input.secondShake], [secondEnd, 0],
    [exitStart, 0], [end, input.exitOffsetX],
  ] as const;
  return {
    holdBeforeStart: guardTimeMs === null ? null : { timeMs: guardTimeMs, property },
    keys: points.map(([frame, offset]) => ({ timeMs: frameTimeMs(frame), values: { [property]: baseline + offset } })),
    phases: { wait: [start, entrance], entrance: [entrance, peak], settle: [peak, firstStart],
      firstShake: [firstStart, firstEnd], secondShake: [secondStart, secondEnd], hold: [secondEnd, exitStart], exit: [exitStart, end] },
  };
}
