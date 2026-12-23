import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { frameTimeMs } from '../timeline/frame-grid';
import { animatedContactPoints, type AnimatedContactPoint } from './AnimatedContactComparisonService';
import { readShotTake } from './RehearsalChanges';

export interface GripSlipCheckInput {
  shotId: string;
  handPoint: AnimatedContactPoint;
  propPoint: AnimatedContactPoint;
  /** First frame (inclusive) where the hand holds the prop. */
  gripStartFrame: number;
  /** Frame (exclusive) where the hand releases the prop; frames >= releaseFrame are never flagged. */
  releaseFrame: number;
  baselineTakeId?: string;
  candidateTakeId?: string;
  /** Tolerance in stage pixels above the baseline relative offset (default 2px). */
  slipThresholdPx?: number;
  /** Frames where the grip point is known to be visually occluded and should be marked unverifiable. */
  occludedFrames?: readonly number[];
}

export interface Point2D {
  x: number;
  y: number;
}

export interface GripFrameSample {
  frame: number;
  timeMs: number;
  baseline: { hand: Point2D; prop: Point2D; offset: { dx: number; dy: number } };
  candidate: { hand: Point2D; prop: Point2D; offset: { dx: number; dy: number } };
  addedSlipPx: number;
}

export interface FrameInterval {
  firstFrame: number;
  lastFrame: number;
}

export interface UnverifiableGripInterval extends FrameInterval {
  reason: string;
}

export interface GripSlipCheckReport {
  shotId: string;
  gripStartFrame: number;
  releaseFrame: number;
  slipThresholdPx: number;
  status: 'clear' | 'slip-detected' | 'partial-unverifiable' | 'unverifiable';
  checkDigest: string;
  worstSlipFrame: GripFrameSample | null;
  slipFrames: GripFrameSample[];
  samples: GripFrameSample[];
  verifiableRanges: FrameInterval[];
  unverifiableRanges: UnverifiableGripInterval[];
}

function resolveVersionShot(project: Project, shot: Shot, takeId?: string): Shot {
  if (!takeId) return shot;
  const set = project.shotTakes?.find(row => row.shotId === shot.id);
  const take = set?.takes.find(row => row.id === takeId);
  if (!set || !take) throw new Error(`找不到指定演法（${takeId}）。`);
  return take.id === set.activeId ? shot : ShotSchema.parse(readShotTake(shot, take.overrides));
}

function sampleGripPoint(project: Project, shot: Shot, point: AnimatedContactPoint, timeMs: number): Point2D | null {
  const parts = animatedContactPoints(project, shot, point.layerId, timeMs);
  const match = parts.find(row => row.partId === point.partId);
  return match ? match.point(point.x, point.y) : null;
}

function groupFrameIntervals(frames: readonly number[]): FrameInterval[] {
  const ranges: FrameInterval[] = [];
  for (const frame of frames) {
    const prev = ranges.at(-1);
    if (prev && frame === prev.lastFrame + 1) prev.lastFrame = frame;
    else ranges.push({ firstFrame: frame, lastFrame: frame });
  }
  return ranges;
}

function groupUnverifiable(entries: readonly { frame: number; reason: string }[]): UnverifiableGripInterval[] {
  const ranges: UnverifiableGripInterval[] = [];
  for (const item of entries) {
    const prev = ranges.at(-1);
    if (prev && item.frame === prev.lastFrame + 1 && prev.reason === item.reason) prev.lastFrame = item.frame;
    else ranges.push({ firstFrame: item.frame, lastFrame: item.frame, reason: item.reason });
  }
  return ranges;
}

/** Read-only grip slip check strictly over [gripStartFrame, releaseFrame).
 * Subtracts the baseline version's relative hand-to-prop offset so intentional constant offsets
 * are never flagged as new slip, and free-fall frames at/after releaseFrame are never checked.
 * Runs independently of eye-region occlusion checks and never blocks playback or editing. */
export function inspectGripSlip(project: Project, input: GripSlipCheckInput): GripSlipCheckReport {
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot) throw new Error('找不到目标镜头。');
  if (!Number.isSafeInteger(input.gripStartFrame) || !Number.isSafeInteger(input.releaseFrame) ||
      input.gripStartFrame < 0 || input.releaseFrame <= input.gripStartFrame) {
    throw new Error('请指定合法的握住帧与松手帧（松手帧须晚于握住帧）。');
  }
  const slipThresholdPx = input.slipThresholdPx ?? 2;
  if (!Number.isFinite(slipThresholdPx) || slipThresholdPx < 0) {
    throw new Error('滑动阈值须为非负数值。');
  }
  for (const pt of [input.handPoint, input.propPoint]) {
    if (![pt.x, pt.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
      throw new Error('握点坐标须位于 [0, 1] 范围内。');
    }
  }

  const baselineShot = resolveVersionShot(project, shot, input.baselineTakeId);
  const candidateShot = resolveVersionShot(project, shot, input.candidateTakeId);

  const checkDigest = bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson({
    fps: project.fps,
    shotId: shot.id,
    handPoint: input.handPoint,
    propPoint: input.propPoint,
    gripStartFrame: input.gripStartFrame,
    releaseFrame: input.releaseFrame,
    slipThresholdPx,
    occludedFrames: [...(input.occludedFrames ?? [])].sort((a, b) => a - b),
    baselineLayers: baselineShot.layers.filter(l => l.id === input.handPoint.layerId || l.id === input.propPoint.layerId),
    candidateLayers: candidateShot.layers.filter(l => l.id === input.handPoint.layerId || l.id === input.propPoint.layerId),
  }))));

  const occludedSet = new Set(input.occludedFrames ?? []);
  const samples: GripFrameSample[] = [];
  const slipFrames: GripFrameSample[] = [];
  const verifiableFrameNumbers: number[] = [];
  const unverifiableEntries: { frame: number; reason: string }[] = [];

  // Strictly [gripStartFrame, releaseFrame): releaseFrame and later free-fall frames are excluded.
  for (let frame = input.gripStartFrame; frame < input.releaseFrame; frame++) {
    const timeMs = frameTimeMs(frame, project.fps);
    if (timeMs >= baselineShot.durationMs || timeMs >= candidateShot.durationMs) {
      unverifiableEntries.push({ frame, reason: '画格超出镜头时长，无法核对握点。' });
      continue;
    }
    if (occludedSet.has(frame)) {
      unverifiableEntries.push({ frame, reason: '握点被遮挡，请回到真实画面查看。' });
      continue;
    }
    const baseHand = sampleGripPoint(project, baselineShot, input.handPoint, timeMs);
    const baseProp = sampleGripPoint(project, baselineShot, input.propPoint, timeMs);
    const candHand = sampleGripPoint(project, candidateShot, input.handPoint, timeMs);
    const candProp = sampleGripPoint(project, candidateShot, input.propPoint, timeMs);
    if (!baseHand || !baseProp || !candHand || !candProp) {
      unverifiableEntries.push({ frame, reason: '握点缺失、遮挡或当前帧不可见，请回到真实画面查看。' });
      continue;
    }

    const baseOffset = { dx: baseProp.x - baseHand.x, dy: baseProp.y - baseHand.y };
    const candOffset = { dx: candProp.x - candHand.x, dy: candProp.y - candHand.y };
    const addedSlipPx = Math.hypot(candOffset.dx - baseOffset.dx, candOffset.dy - baseOffset.dy);

    const sample: GripFrameSample = {
      frame,
      timeMs,
      baseline: { hand: baseHand, prop: baseProp, offset: baseOffset },
      candidate: { hand: candHand, prop: candProp, offset: candOffset },
      addedSlipPx,
    };
    samples.push(sample);
    verifiableFrameNumbers.push(frame);
    if (addedSlipPx > slipThresholdPx) {
      slipFrames.push(sample);
    }
  }

  const worstSlipFrame = slipFrames.reduce<GripFrameSample | null>(
    (best, row) => !best || row.addedSlipPx > best.addedSlipPx ? row : best,
    null,
  );
  const verifiableRanges = groupFrameIntervals(verifiableFrameNumbers);
  const unverifiableRanges = groupUnverifiable(unverifiableEntries);
  const status = slipFrames.length > 0
    ? 'slip-detected'
    : unverifiableRanges.length > 0
      ? verifiableRanges.length === 0 ? 'unverifiable' : 'partial-unverifiable'
      : 'clear';

  return {
    shotId: input.shotId,
    gripStartFrame: input.gripStartFrame,
    releaseFrame: input.releaseFrame,
    slipThresholdPx,
    status,
    checkDigest,
    worstSlipFrame,
    slipFrames,
    samples,
    verifiableRanges,
    unverifiableRanges,
  };
}
