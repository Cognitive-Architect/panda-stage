import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../models/project';
import { isFlaGraphicDefinition } from '../models/animation';
import { ShotSchema, type Shot } from '../models/shot';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { evaluatePreparedShotObjectAtTime } from '../evaluate-shot-at-time';
import { prepareShot } from '../prepared-shot';
import { frameTimeMs } from '../timeline/frame-grid';
import { animatedContactPoints, type AnimatedContactPoint } from './AnimatedContactComparisonService';
import { resolveLayerContactMarkStagePoint } from './LayerContactMarkService';
import { readShotTake } from './RehearsalChanges';

type GripCheckPoint = AnimatedContactPoint | { layerId: string; markId: string };

export interface GripSlipCheckInput {
  shotId: string;
  handPoint: GripCheckPoint;
  propPoint: GripCheckPoint;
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
  baselineTimeMs?: number;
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
  baselineFrameOffset?: number;
  slipThresholdPx: number;
  status: 'clear' | 'slip-detected' | 'partial-unverifiable' | 'unverifiable';
  checkDigest: string;
  baselineTakeId: string;
  candidateTakeId: string;
  peakNeighborFrames: number[];
  worstSlipFrame: GripFrameSample | null;
  slipFrames: GripFrameSample[];
  samples: GripFrameSample[];
  verifiableRanges: FrameInterval[];
  unverifiableRanges: UnverifiableGripInterval[];
}

export function resolveGripSlipVersions(project: Project, shot: Shot, input: Pick<GripSlipCheckInput, 'baselineTakeId' | 'candidateTakeId'>) {
  const set = project.shotTakes?.find(row => row.shotId === shot.id);
  const find = (takeId: string | undefined) => {
    const id = takeId ?? set?.activeId;
    const take = set?.takes.find(row => row.id === id);
    if (!set || !take) throw new Error('请指定存在的不同演法，不能将当前画面与自身比较。');
    return { id: take.id, shot: take.id === set.activeId ? shot : ShotSchema.parse(readShotTake(shot, take.overrides)) };
  };
  const baseline = find(input.baselineTakeId);
  const candidate = find(input.candidateTakeId);
  if (baseline.id === candidate.id) throw new Error('请指定两份不同演法，不能将同一版本与自身比较。');
  return { baseline, candidate };
}

export function sampleGripPoint(project: Project, shot: Shot, point: GripCheckPoint, timeMs: number, prepared = prepareShot(project, shot)) {
  // Query the grip's actual parent and lock scope. Unrelated graphic
  // attachments (for example facial details) can contain thousands of paths.
  const layer = evaluatePreparedShotObjectAtTime(prepared, point.layerId, timeMs)?.layer;
  if (!layer) return { reason: '握点所在图层缺失。' } as const;
  if (!layer.visible || layer.opacity <= 0) return { reason: '握点所在图层当前帧不可见。' } as const;
  if ('markId' in point) {
    const source = shot.layers.find(row => row.id === point.layerId);
    const mark = source?.contactMarks?.find(row => row.id === point.markId && row.kind === 'grip');
    if (!source || !mark) return { reason: '此图层没有指定的握点。' } as const;
    const target = source.source;
    const asset = target.kind === 'asset' ? project.assets.find(row => row.id === target.assetId) : undefined;
    const actor = target.kind === 'character' ? project.characters.find(row => row.id === target.characterId) : undefined;
    const animation = target.kind === 'animation' && layer.animationFrame?.animationId === target.animationId
      ? project.animations.find(row => row.id === target.animationId) : undefined;
    const graphic = animation && isFlaGraphicDefinition(animation) ? animation : undefined;
    if ((!asset && !actor && !graphic) || layer.control || layer.coverageMask?.role === 'mask-layer' || layer.parentSpaceUnavailable ||
      layer.parentAttachmentFallback || layer.effectiveCameraSpace === 'screen' ||
      (mark.anchorBoneId && !layer.characterBonePose?.some(row => row.boneId === mark.anchorBoneId))) {
      return { reason: '握点依附的对象、场景位置或骨骼无法核对。' } as const;
    }
    const position = resolveLayerContactMarkStagePoint(source, layer, mark);
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return { reason: '握点坐标无法可靠核对。' } as const;
    // An explicit mark belongs to this instance and source frame. A native
    // graphic need not have baked media. Never infer a hand from its artwork.
    const identity = graphic
      ? [target, graphic.source, layer.animationFrame!.frameOrdinal, source.flaGraphicInstanceTransformOverrides]
      : asset?.id ?? actor?.id;
    const binding = stableReceiptJson([target.kind, identity, mark.anchorBoneId ?? null, mark.start]);
    return { position, binding, assetIdentity: { binding, sha256: asset?.sha256 ?? null } } as const;
  }
  const parts = animatedContactPoints(project, shot, point.layerId, timeMs);
  const match = parts.find(row => row.partId === point.partId);
  if (!match) return { reason: '标记握点缺失、部件不可见或当前部件无法可靠核对。' } as const;
  const position = match.point(point.x, point.y);
  if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return { reason: '握点坐标无法可靠核对。' } as const;
  const asset = project.assets.find(row => row.id === match.assetId);
  return { position, assetIdentity: { id: match.assetId, sha256: asset?.sha256 ?? null } } as const;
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
  const { baseline, candidate } = resolveGripSlipVersions(project, shot, input);
  return inspectGripSlipVersions({ ...baseline, project }, { ...candidate, project }, input);
}

/** Same native comparison engine for two independently frozen rehearsal lanes.
 * These IDs are the caller's actual frozen lane identities, not persisted Takes. */
export function inspectGripSlipVersions(
  baseline: { id: string; shot: Shot; project: Project },
  candidate: { id: string; shot: Shot; project: Project },
  input: GripSlipCheckInput,
  alignment?: { baselineFrameOffset: number },
): GripSlipCheckReport {
  const project = candidate.project;
  const baselineFrameOffset = alignment?.baselineFrameOffset ?? 0;
  if (!Number.isSafeInteger(baselineFrameOffset) || input.gripStartFrame + baselineFrameOffset < 0)
    throw Error('对齐后的原版握持帧须在有效时间域内。');
  if (baseline.id === candidate.id || baseline.project.id !== project.id || baseline.project.fps !== project.fps ||
      baseline.shot.id !== input.shotId || candidate.shot.id !== input.shotId) {
    throw new Error('两份独立版本须使用同一镜头及时间基准。');
  }
  if (!Number.isSafeInteger(input.gripStartFrame) || !Number.isSafeInteger(input.releaseFrame) ||
      input.gripStartFrame < 0 || input.releaseFrame <= input.gripStartFrame) {
    throw new Error('请指定合法的握住帧与松手帧（松手帧须晚于握住帧）。');
  }
  const slipThresholdPx = input.slipThresholdPx ?? 2;
  if (!Number.isFinite(slipThresholdPx) || slipThresholdPx < 0) {
    throw new Error('滑动阈值须为非负数值。');
  }
  for (const pt of [input.handPoint, input.propPoint]) {
    if (!('markId' in pt) && ![pt.x, pt.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
      throw new Error('握点坐标须位于 [0, 1] 范围内。');
    }
  }

  const baselineShot = baseline.shot, candidateShot = candidate.shot;
  if (input.occludedFrames?.some(frame => !Number.isSafeInteger(frame) || frame < 0)) {
    throw new Error('遮挡帧须为非负整数。');
  }

  const occludedSet = new Set(input.occludedFrames ?? []);
  const samples: GripFrameSample[] = [];
  const assetIdentities: unknown[] = [];
  const slipFrames: GripFrameSample[] = [];
  const verifiableFrameNumbers: number[] = [];
  const unverifiableEntries: { frame: number; reason: string }[] = [];

  // Find the first frame outside either version, without scanning arbitrary out-of-shot requests.
  const fits = (frame: number) => frameTimeMs(frame, project.fps) < candidateShot.durationMs &&
    frameTimeMs(frame + baselineFrameOffset, project.fps) < baselineShot.durationMs;
  let lo = input.gripStartFrame, hi = input.releaseFrame;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (fits(mid)) lo = mid + 1;
    else hi = mid;
  }
  const endFrame = lo;
  const prior = prepareShot(baseline.project, baselineShot);
  const next = prepareShot(project, candidateShot);
  // Strictly [gripStartFrame, releaseFrame): releaseFrame and later free-fall frames are excluded.
  for (let frame = input.gripStartFrame; frame < endFrame; frame++) {
    const timeMs = frameTimeMs(frame, project.fps);
    if (occludedSet.has(frame)) {
      unverifiableEntries.push({ frame, reason: '握点被遮挡，请回到真实画面查看。' });
      continue;
    }
    const baselineMs = frameTimeMs(frame + baselineFrameOffset, project.fps);
    const bh = sampleGripPoint(baseline.project, baselineShot, input.handPoint, baselineMs, prior);
    const bp = sampleGripPoint(baseline.project, baselineShot, input.propPoint, baselineMs, prior);
    const ch = sampleGripPoint(project, candidateShot, input.handPoint, timeMs, next);
    const cp = sampleGripPoint(project, candidateShot, input.propPoint, timeMs, next);
    if (!bh.position || !bp.position || !ch.position || !cp.position) {
      const reason = [bh, bp, ch, cp].flatMap((sample, i) => sample.reason
        ? [`${['基准手', '基准道具', '候选手', '候选道具'][i]}：${sample.reason}`] : []).join(' ');
      unverifiableEntries.push({ frame, reason });
      continue;
    }
    if (bh.binding !== ch.binding || bp.binding !== cp.binding) {
      unverifiableEntries.push({ frame, reason: '两版握点的位置或依附对象已变化，请重新确认。' });
      continue;
    }
    const baseHand = bh.position, baseProp = bp.position, candHand = ch.position, candProp = cp.position;

    const baseOffset = { dx: baseProp.x - baseHand.x, dy: baseProp.y - baseHand.y };
    const candOffset = { dx: candProp.x - candHand.x, dy: candProp.y - candHand.y };
    const addedSlipPx = Math.hypot(candOffset.dx - baseOffset.dx, candOffset.dy - baseOffset.dy);

    const sample: GripFrameSample = {
      frame,
      timeMs,
      ...(baselineFrameOffset !== 0 && { baselineTimeMs: baselineMs }),
      baseline: { hand: baseHand, prop: baseProp, offset: baseOffset },
      candidate: { hand: candHand, prop: candProp, offset: candOffset },
      addedSlipPx,
    };
    samples.push(sample);
    assetIdentities.push([bh.assetIdentity, bp.assetIdentity, ch.assetIdentity, cp.assetIdentity]);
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
  if (endFrame < input.releaseFrame) unverifiableRanges.push({
    firstFrame: endFrame, lastFrame: input.releaseFrame - 1, reason: '画格超出镜头时长，无法核对握点。',
  });
  const checkDigest = bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson({
    fps: project.fps, shotId: input.shotId, handPoint: input.handPoint, propPoint: input.propPoint,
    baselineTakeId: baseline.id, candidateTakeId: candidate.id,
    gripStartFrame: input.gripStartFrame, releaseFrame: input.releaseFrame, slipThresholdPx,
    ...(baselineFrameOffset !== 0 && { baselineFrameOffset }), samples, assetIdentities, unverifiableRanges,
  }))));
  const status = slipFrames.length > 0
    ? 'slip-detected'
    : unverifiableRanges.length > 0
      ? verifiableRanges.length === 0 ? 'unverifiable' : 'partial-unverifiable'
      : 'clear';

  return {
    shotId: input.shotId,
    gripStartFrame: input.gripStartFrame,
    releaseFrame: input.releaseFrame,
    ...(baselineFrameOffset !== 0 && { baselineFrameOffset }),
    slipThresholdPx,
    status,
    checkDigest,
    baselineTakeId: baseline.id,
    candidateTakeId: candidate.id,
    peakNeighborFrames: worstSlipFrame ? [worstSlipFrame.frame - 1, worstSlipFrame.frame, worstSlipFrame.frame + 1]
      .filter(frame => frame >= input.gripStartFrame && frame < endFrame) : [],
    worstSlipFrame,
    slipFrames,
    samples,
    verifiableRanges,
    unverifiableRanges,
  };
}
