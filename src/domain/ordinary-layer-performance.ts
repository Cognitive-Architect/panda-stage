import { z } from 'zod';
import type { Project } from './models/project';
import { AnimationKeySchema } from './models/animationKeys';
import { stableReceiptJson } from './scene/stable-receipt-json';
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

const property = 'transform.offsetX' as const;

export const SecondShakeReceiptSchema = z.strictObject({
  version: z.literal(1), repeat: z.literal(2),
  projectId: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), assetId: z.uuid(),
  startFrame: z.int().nonnegative(), shakeFrames: z.int().min(3).max(1000),
  keys: z.tuple([AnimationKeySchema, AnimationKeySchema, AnimationKeySchema, AnimationKeySchema]),
});
type SecondShakeReceipt = z.infer<typeof SecondShakeReceiptSchema>;

function ordinaryImage(project: Project, shotId: string, layerId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const source = layer?.source;
  if (!shot || !layer || shot.backgroundLayerId === layerId || layer.locked || source?.kind !== 'asset' ||
    !project.assets.some(asset => asset.id === source.assetId && asset.kind === 'image')) {
    throw new Error('Select an editable foreground image for this performance.');
  }
  const track = targetTracks(layer.shotMotion?.tracks ?? [], { kind: 'layer', layerId }).find(row => row.property === property);
  return { shot, track, assetId: source.assetId };
}

function shakeFramesAt(startFrame: number, duration: number) {
  return [startFrame, startFrame + Math.floor(duration / 3), startFrame + Math.floor(duration * 2 / 3), startFrame + duration] as const;
}

/** Generate editable native X keys in an unoccupied tail; never replace authored motion. */
export function planOrdinaryLayerPopShake(project: Project, shotId: string, layerId: string, input: OrdinaryLayerPopShake) {
  const { shot, track } = ordinaryImage(project, shotId, layerId);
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
  const [, firstPositive, firstNegative] = shakeFramesAt(firstStart, input.shakeFrames);
  const [, secondPositive, secondNegative] = shakeFramesAt(secondStart, input.shakeFrames);
  const points = [
    ...(guardTimeMs === null ? [] : [[start - 1, 0] as const]),
    [start, input.entryOffsetX], [entrance, input.entryOffsetX], [peak, input.overshootOffsetX],
    [firstStart, 0], [firstPositive, input.firstShake], [firstNegative, -input.firstShake], [firstEnd, 0],
    [secondStart, 0], [secondPositive, input.secondShake], [secondNegative, -input.secondShake], [secondEnd, 0],
    [exitStart, 0], [end, input.exitOffsetX],
  ] as const;
  return {
    holdBeforeStart: guardTimeMs === null ? null : { timeMs: guardTimeMs, property },
    keys: points.map(([frame, offset]) => ({ timeMs: frameTimeMs(frame), values: { [property]: baseline + offset } })),
    phases: { wait: [start, entrance], entrance: [entrance, peak], settle: [peak, firstStart],
      firstShake: [firstStart, firstEnd], secondShake: [secondStart, secondEnd], hold: [secondEnd, exitStart], exit: [exitStart, end] },
  };
}

/** Returned from the native keys after authoring, and usable after a save and reopen. */
export function captureSecondShake(project: Project, shotId: string, layerId: string, startFrame: number, shakeFrames: number) {
  const { track, assetId } = ordinaryImage(project, shotId, layerId);
  const start = frameTimeMs(startFrame), end = frameTimeMs(startFrame + shakeFrames);
  return SecondShakeReceiptSchema.parse({
    version: 1, repeat: 2, projectId: project.id, shotId, layerId, assetId, startFrame, shakeFrames,
    keys: track?.keys.filter(key => key.timeMs >= start && key.timeMs <= end),
  });
}

/** Refuse the entire revision if a key, curve, anchor or in-window insertion was hand-edited. */
export function planSecondShakeRevision(project: Project, shotId: string, layerId: string, receipt: SecondShakeReceipt, amplitude: number) {
  const { shot, assetId, track } = ordinaryImage(project, shotId, layerId);
  if (receipt.projectId !== project.id || receipt.shotId !== shotId || receipt.layerId !== layerId || receipt.assetId !== assetId) {
    throw new Error('The second-shake receipt is for a different image, layer or Shot.');
  }
  const [start, positive, negative, end] = shakeFramesAt(receipt.startFrame, receipt.shakeFrames)
    .map(frame => frameTimeMs(frame)) as [number, number, number, number];
  const actual = track?.keys.filter(key => key.timeMs >= start && key.timeMs <= end);
  const baseline = receipt.keys[0].value;
  if (end >= shot.durationMs || receipt.keys.some((key, index) =>
    key.timeMs !== [start, positive, negative, end][index] || key.dialogueAnchorId || key.curveToNext ||
    key.interpolationToNext !== 'linear') || receipt.keys[3].value !== baseline ||
    receipt.keys[1].value < baseline || receipt.keys[2].value > baseline ||
    stableReceiptJson(actual) !== stableReceiptJson(receipt.keys)) {
    throw new Error('The second shake was moved or edited; its authored keys were not replaced.');
  }
  const values = [baseline + amplitude, baseline - amplitude];
  if (!values.every(Number.isFinite)) throw new Error('The revised shake offsets are outside the supported numeric range.');
  return [receipt.keys[1], receipt.keys[2]].map(({ timeMs, value }, index) => ({
    timeMs, expectedValues: { [property]: value }, values: { [property]: values[index]! },
  }));
}
