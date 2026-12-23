import { projectAffinePoint } from '../../shared/affine-matrix';
import { resolveShotCoverageMasks } from '../coverage-mask';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import type { Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { resolveLayerVisualParts, transformPointByVisualPart } from '../selectors/visualParts';
import { frameTimeMs } from '../timeline/frame-grid';
import { readShotTake } from './RehearsalChanges';

export interface StageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedOpaqueBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionOcclusionCheckInput {
  shotId: string;
  occluderLayerId: string;
  /** Optional subject/character layer whose eyes are being checked; if provided, occluder behind subject is not flagged. */
  subjectLayerId?: string;
  eyeRegion: StageRect;
  firstFrame: number;
  lastFrame: number;
  compareTakeId?: string;
  /** Tight opaque bounding box (normalized 0..1) per assetId to exclude transparent margins. */
  opaqueBoundsByAssetId?: Readonly<Record<string, NormalizedOpaqueBounds>>;
  /** Deliberately ignored frames (e.g. intentional face cover). */
  ignoredFrames?: readonly number[];
}

export interface OcclusionFrameFinding {
  frame: number;
  timeMs: number;
  overlapRatio: number;
  centerDistancePx: number;
  adjacentFrames: [number, number];
}

export interface OcclusionRange {
  firstFrame: number;
  lastFrame: number;
  peakFrame: number;
  peakTimeMs: number;
  peakOverlapRatio: number;
}

export interface UnverifiedRange {
  firstFrame: number;
  lastFrame: number;
  reason: string;
}

export interface SingleVersionOcclusionReport {
  status: 'clear' | 'occluded' | 'unverified';
  checkDigest: string;
  mostObviousFrame: OcclusionFrameFinding | null;
  suspiciousFrames: OcclusionFrameFinding[];
  suspiciousRanges: OcclusionRange[];
  ignoredFrames: number[];
  unverifiedRanges: UnverifiedRange[];
  blocksWorkflow: false;
}

export interface RegionOcclusionCheckReport extends SingleVersionOcclusionReport {
  shotId: string;
  occluderLayerId: string;
  eyeRegion: StageRect;
  firstFrame: number;
  lastFrame: number;
  comparison?: SingleVersionOcclusionReport & { takeId: string; takeName: string };
}

function rectOverlapArea(a: StageRect, b: StageRect): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) : 0;
}

function isMoreObvious(candidate: OcclusionFrameFinding, current: OcclusionFrameFinding): boolean {
  if (candidate.overlapRatio !== current.overlapRatio) return candidate.overlapRatio > current.overlapRatio;
  return candidate.centerDistancePx < current.centerDistancePx;
}

function groupConsecutiveFrames(frames: readonly OcclusionFrameFinding[]): OcclusionRange[] {
  const ranges: { range: OcclusionRange; peak: OcclusionFrameFinding }[] = [];
  for (const item of frames) {
    const prev = ranges.at(-1);
    if (prev && item.frame === prev.range.lastFrame + 1) {
      prev.range.lastFrame = item.frame;
      if (isMoreObvious(item, prev.peak)) {
        prev.peak = item;
        prev.range.peakFrame = item.frame;
        prev.range.peakTimeMs = item.timeMs;
        prev.range.peakOverlapRatio = item.overlapRatio;
      }
    } else {
      ranges.push({
        peak: item,
        range: {
          firstFrame: item.frame,
          lastFrame: item.frame,
          peakFrame: item.frame,
          peakTimeMs: item.timeMs,
          peakOverlapRatio: item.overlapRatio,
        },
      });
    }
  }
  return ranges.map(entry => entry.range);
}

function groupUnverified(entries: readonly { frame: number; reason: string }[]): UnverifiedRange[] {
  const ranges: UnverifiedRange[] = [];
  for (const item of entries) {
    const prev = ranges.at(-1);
    if (prev && item.frame === prev.lastFrame + 1 && prev.reason === item.reason) {
      prev.lastFrame = item.frame;
    } else {
      ranges.push({ firstFrame: item.frame, lastFrame: item.frame, reason: item.reason });
    }
  }
  return ranges;
}

function evaluateShotOcclusion(
  project: Project,
  shot: Shot,
  input: RegionOcclusionCheckInput,
): SingleVersionOcclusionReport {
  const { occluderLayerId, subjectLayerId, eyeRegion, firstFrame, lastFrame } = input;
  const occluder = shot.layers.find(layer => layer.id === occluderLayerId);
  const subject = subjectLayerId ? shot.layers.find(layer => layer.id === subjectLayerId) : undefined;
  const masks = resolveShotCoverageMasks(shot);
  const checkDigest = stableReceiptJson({
    fps: project.fps,
    shotId: shot.id,
    durationMs: shot.durationMs,
    camera: shot.camera,
    layers: shot.layers,
    timelineEvents: shot.timelineEvents,
    eyeRegion,
    firstFrame,
    lastFrame,
    opaqueBoundsByAssetId: input.opaqueBoundsByAssetId,
    ignoredFrames: [...(input.ignoredFrames ?? [])].sort((a, b) => a - b),
  });

  const ignoredSet = new Set(input.ignoredFrames ?? []);
  const eyeArea = eyeRegion.width * eyeRegion.height;

  // Complex camera, masks, depth, or unsupported deformers cannot be reliably judged from flat layer bounds;
  // mark the entire window unverified and return to the real rendered frame rather than reporting passed.
  const globalUnverifiedReason = !occluder
    ? '找不到指定的遮挡图层，请回到真实画面核对。'
    : shot.camera
      ? '镜头存在复杂机位变换，暂以真实画面为准，未自动判定通过。'
      : shot.sharedSceneLink
        ? '共享布景镜头需回到真实画面复核。'
        : occluder.pinWarp || occluder.effectStack?.length || occluder.depth || masks.maskLayerIdByTarget.has(occluderLayerId)
          ? '遮挡物存在网格变形、特效栈、景深或遮罩裁剪，需回到真实画面复核。'
          : undefined;

  if (globalUnverifiedReason) {
    return {
      status: 'unverified',
      checkDigest,
      mostObviousFrame: null,
      suspiciousFrames: [],
      suspiciousRanges: [],
      ignoredFrames: [],
      unverifiedRanges: [{ firstFrame, lastFrame, reason: globalUnverifiedReason }],
      blocksWorkflow: false,
    };
  }

  const suspiciousFrames: OcclusionFrameFinding[] = [];
  const ignoredFrames: number[] = [];
  const unverifiedEntries: { frame: number; reason: string }[] = [];

  for (let frame = firstFrame; frame <= lastFrame; frame++) {
    const timeMs = frameTimeMs(frame, project.fps);
    if (timeMs >= shot.durationMs) {
      unverifiedEntries.push({ frame, reason: '画格超出镜头时长，无法可靠判断。' });
      continue;
    }
    const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === occluderLayerId);
    if (!evaluated) {
      unverifiedEntries.push({ frame, reason: '当前帧缺少遮挡图层求值结果。' });
      continue;
    }
    if (evaluated.parentSpaceUnavailable || evaluated.effectiveCameraSpace === 'screen') {
      unverifiedEntries.push({ frame, reason: '父子坐标或屏幕空间图层需回到真实画面复核。' });
      continue;
    }
    if (!evaluated.visible || evaluated.opacity <= 0) continue;
    if (subject && occluder && occluder.zIndex < subject.zIndex) continue;

    const visual = resolveLayerVisualParts(project, shot, evaluated, timeMs, undefined, { omitTemporalEffects: true });
    if (!visual.parts.length) {
      unverifiedEntries.push({ frame, reason: '当前帧缺少可见视觉部件，无法可靠判断。' });
      continue;
    }
    const matrix = resolveVisualWorldMatrix(evaluated, visual);
    const eyeCenterX = eyeRegion.x + eyeRegion.width / 2;
    const eyeCenterY = eyeRegion.y + eyeRegion.height / 2;
    let maxOverlapArea = 0;
    let bestCenterDistancePx = Number.POSITIVE_INFINITY;

    for (const part of visual.parts) {
      if (part.visible === false || (part.opacity ?? 1) <= 0 || part.localRect.width <= 0 || part.localRect.height <= 0) {
        continue;
      }
      const opaque = (part.assetId ? input.opaqueBoundsByAssetId?.[part.assetId] : undefined) ?? { x: 0, y: 0, width: 1, height: 1 };
      if (opaque.width <= 0 || opaque.height <= 0) continue;
      const lx0 = part.localRect.x + opaque.x * part.localRect.width;
      const ly0 = part.localRect.y + opaque.y * part.localRect.height;
      const lx1 = lx0 + opaque.width * part.localRect.width;
      const ly1 = ly0 + opaque.height * part.localRect.height;
      const corners = [
        { x: lx0, y: ly0 },
        { x: lx1, y: ly0 },
        { x: lx1, y: ly1 },
        { x: lx0, y: ly1 },
      ].map(pt => projectAffinePoint(matrix, transformPointByVisualPart(pt, part)));
      const minX = Math.min(...corners.map(c => c.x));
      const minY = Math.min(...corners.map(c => c.y));
      const maxX = Math.max(...corners.map(c => c.x));
      const maxY = Math.max(...corners.map(c => c.y));
      const worldRect: StageRect = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      const area = rectOverlapArea(worldRect, eyeRegion);
      const dist = Math.hypot((minX + maxX) / 2 - eyeCenterX, (minY + maxY) / 2 - eyeCenterY);
      if (area > maxOverlapArea || (area === maxOverlapArea && dist < bestCenterDistancePx)) {
        maxOverlapArea = area;
        bestCenterDistancePx = dist;
      }
    }

    const overlapRatio = eyeArea > 0 ? Math.min(1, maxOverlapArea / eyeArea) : 0;
    if (overlapRatio > 0) {
      if (ignoredSet.has(frame)) {
        ignoredFrames.push(frame);
      } else {
        suspiciousFrames.push({
          frame,
          timeMs,
          overlapRatio,
          centerDistancePx: bestCenterDistancePx,
          adjacentFrames: [Math.max(firstFrame, frame - 1), Math.min(lastFrame, frame + 1)],
        });
      }
    }
  }

  const suspiciousRanges = groupConsecutiveFrames(suspiciousFrames);
  const unverifiedRanges = groupUnverified(unverifiedEntries);
  const mostObviousFrame = suspiciousFrames.reduce<OcclusionFrameFinding | null>(
    (best, row) => !best || isMoreObvious(row, best) ? row : best,
    null,
  );
  const status = suspiciousFrames.length > 0
    ? 'occluded'
    : unverifiedRanges.length > 0
      ? 'unverified'
      : 'clear';

  return {
    status,
    checkDigest,
    mostObviousFrame,
    suspiciousFrames,
    suspiciousRanges,
    ignoredFrames,
    unverifiedRanges,
    blocksWorkflow: false,
  };
}

/** Read-only eye/face occlusion inspection between an authored eye region and an explicit occluder layer.
 * Never mutates the project and never blocks saving, previewing, or exporting. */
export function inspectRegionOcclusion(project: Project, input: RegionOcclusionCheckInput): RegionOcclusionCheckReport {
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot) throw new Error('找不到目标镜头。');
  if (!Number.isSafeInteger(input.firstFrame) || !Number.isSafeInteger(input.lastFrame) ||
      input.firstFrame < 0 || input.lastFrame < input.firstFrame) {
    throw new Error('请选择合法的检查帧区间。');
  }
  if (![input.eyeRegion.x, input.eyeRegion.y, input.eyeRegion.width, input.eyeRegion.height].every(Number.isFinite) ||
      input.eyeRegion.width <= 0 || input.eyeRegion.height <= 0) {
    throw new Error('请框选有效的眼部区域。');
  }

  const primary = evaluateShotOcclusion(project, shot, input);
  let comparison: RegionOcclusionCheckReport['comparison'];
  if (input.compareTakeId) {
    const set = project.shotTakes?.find(row => row.shotId === input.shotId);
    const take = set?.takes.find(row => row.id === input.compareTakeId);
    if (!set || !take) throw new Error('找不到要对比的候选演法。');
    const compareShot = take.id === set.activeId ? shot : ShotSchema.parse(readShotTake(shot, take.overrides));
    comparison = {
      ...evaluateShotOcclusion(project, compareShot, input),
      takeId: take.id,
      takeName: take.name,
    };
  }

  return {
    ...primary,
    shotId: input.shotId,
    occluderLayerId: input.occluderLayerId,
    eyeRegion: input.eyeRegion,
    firstFrame: input.firstFrame,
    lastFrame: input.lastFrame,
    ...(comparison ? { comparison } : {}),
  };
}
