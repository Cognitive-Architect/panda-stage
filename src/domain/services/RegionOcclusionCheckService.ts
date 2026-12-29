import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { CameraView } from '../camera-projection';
import { invertAffineMatrix, multiplyAffineMatrices, projectAffinePoint } from '../../shared/affine-matrix';
import { resolveShotCoverageMasks } from '../coverage-mask';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import type { Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { resolveLayerVisualParts, transformPointByVisualPart, transformPointByVisualHeadGroup } from '../selectors/visualParts';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { compareCameraDrawingLayers, prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { konvaTransformToMatrix } from './StagePickService';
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
  /** Display pixels, or the subject's authored head-local coordinates. */
  eyeRegionSpace?: 'display' | 'subject-head';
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
  evidence: 'geometric-suspicion';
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

type Point = { x: number; y: number };
function rectCorners(rect: StageRect): Point[] {
  return [{ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y },
    { x: rect.x + rect.width, y: rect.y + rect.height }, { x: rect.x, y: rect.y + rect.height }];
}
function signedArea(points: Point[]): number {
  return points.reduce((area, a, i) => {
    const b = points[(i + 1) % points.length]!;
    return area + a.x * b.y - a.y * b.x;
  }, 0) / 2;
}
/** Clip convex projected part bounds against the projected eye quad, not its AABB. */
function overlapArea(subject: Point[], clip: Point[]): number {
  const sign = Math.sign(signedArea(clip));
  if (!sign) return 0;
  let polygon = subject;
  for (let i = 0; i < clip.length; i++) {
    const a = clip[i]!, b = clip[(i + 1) % clip.length]!;
    const side = (p: Point) => sign * ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));
    const output: Point[] = [];
    for (let j = 0; j < polygon.length; j++) {
      const p = polygon[j]!, q = polygon[(j + 1) % polygon.length]!;
      const sp = side(p), sq = side(q);
      if (sp >= 0) output.push(p);
      if ((sp >= 0) !== (sq >= 0)) {
        const t = sp / (sp - sq);
        output.push({ x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) });
      }
    }
    polygon = output;
  }
  return Math.abs(signedArea(polygon));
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

interface TrialView {
  camera?: CameraView;
  alpha?: Readonly<Record<string, Pick<ImageData, 'width' | 'height' | 'data'>>>;
}

/** Reject only fully transparent patches. A non-empty alpha sample is
 * still a geometric warning, not proof of what the viewer actually sees. */
function hasInk(pixels: Pick<ImageData, 'width' | 'height' | 'data'>, bounds: NormalizedOpaqueBounds,
  corners: Point[], region: Point[]) {
  const p = corners[0]!, right = corners[1]!, down = corners[3]!;
  const inverse = invertAffineMatrix({
    a: right.x - p.x, b: right.y - p.y, c: down.x - p.x, d: down.y - p.y, tx: p.x, ty: p.y,
  });
  if (!inverse) return true;
  const local = region.map(point => projectAffinePoint(inverse, point));
  const xs = local.map(v => (bounds.x + bounds.width * v.x) * pixels.width);
  const ys = local.map(v => (bounds.y + bounds.height * v.y) * pixels.height);
  const rightEdge = Math.min(pixels.width, Math.ceil(Math.max(...xs)));
  const bottom = Math.min(pixels.height, Math.ceil(Math.max(...ys)));
  const left = Math.max(0, Math.floor(Math.min(...xs)));
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < bottom; y++)
    for (let x = left; x < rightEdge; x++)
      if (pixels.data[(y * pixels.width + x) * 4 + 3]) return true;
  return false;
}

function evaluateShotOcclusion(
  project: Project,
  shot: Shot,
  input: RegionOcclusionCheckInput,
  unavailableAssets: ReadonlySet<string> | undefined,
  legacyCameraMode: 'static' | 'speaker-focus',
  view?: TrialView,
): SingleVersionOcclusionReport {
  const { occluderLayerId, subjectLayerId, eyeRegion, firstFrame, lastFrame } = input;
  const occluder = shot.layers.find(layer => layer.id === occluderLayerId);
  const subject = subjectLayerId ? shot.layers.find(layer => layer.id === subjectLayerId) : undefined;
  const masks = resolveShotCoverageMasks(shot);
  const checkDigest = bytesToHex(sha256(stableReceiptJson({
    legacyCameraMode, fps: project.fps, width: project.width, height: project.height,
    occluderLayerId, subjectLayerId, eyeRegionSpace: input.eyeRegionSpace,
    assets: project.assets, characters: project.characters, animations: project.animations,
    shotId: shot.id,
    durationMs: shot.durationMs,
    camera: shot.camera,
    ...(view && { fixedCamera: view.camera, sampledAlpha: Object.keys(view.alpha ?? {}) }),
    layers: shot.layers,
    timelineEvents: shot.timelineEvents,
    eyeRegion,
    firstFrame,
    lastFrame,
    opaqueBoundsByAssetId: input.opaqueBoundsByAssetId, unavailableAssets: unavailableAssets && [...unavailableAssets].sort(),
    ignoredFrames: [...(input.ignoredFrames ?? [])].sort((a, b) => a - b),
  })));

  const ignoredSet = new Set(input.ignoredFrames ?? []);
  const cameraAt = prepareShotCamera(project, shot, legacyCameraMode);

  // Complex camera, masks, depth, or unsupported deformers cannot be reliably judged from flat layer bounds;
  // mark the entire window unverified and return to the real rendered frame rather than reporting passed.
  const globalUnverifiedReason = !occluder
    ? '找不到指定的遮挡图层，请回到真实画面核对。'
    : subjectLayerId && !subject
      ? '找不到指定的角色图层。'
      : shot.sharedSceneLink
        ? '共享布景镜头需回到真实画面复核。'
        : occluder.pinWarp || occluder.effectStack?.length || occluder.visualEffects || occluder.particleEmitter || masks.maskLayerIdByTarget.has(occluderLayerId) || (subject && (subject.pinWarp || subject.effectStack?.length || masks.maskLayerIdByTarget.has(subject.id)))
          ? '遮挡物存在网格变形、特效栈、景深或遮罩裁剪，需回到真实画面复核。'
          : input.eyeRegionSpace === 'subject-head' && !subject ? '头部局部区域需要指定角色。' : undefined;

  if (globalUnverifiedReason) {
    return {
      status: 'unverified', evidence: 'geometric-suspicion',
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

  const legalLast = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1, project.fps), project.fps);
  const scanLast = Math.min(lastFrame, legalLast, firstFrame + 9999);
  for (let frame = firstFrame; frame <= scanLast; frame++) {
    const timeMs = frameTimeMs(frame, project.fps);
    if (timeMs >= shot.durationMs) {
      unverifiedEntries.push({ frame, reason: '画格超出镜头时长，无法可靠判断。' });
      continue;
    }
    const layers = evaluateShotAtTime(shot, timeMs, project).layers;
    const evaluated = layers.find(row => row.id === occluderLayerId);
    const evaluatedSubject = subjectLayerId ? layers.find(row => row.id === subjectLayerId) : undefined;
    if (!evaluated) {
      unverifiedEntries.push({ frame, reason: '当前帧缺少遮挡图层求值结果。' });
      continue;
    }
    if (evaluated.parentSpaceUnavailable || evaluated.parentAttachmentFallback || evaluatedSubject?.parentSpaceUnavailable || evaluatedSubject?.parentAttachmentFallback) {
      unverifiedEntries.push({ frame, reason: '父子坐标或屏幕空间图层需回到真实画面复核。' });
      continue;
    }
    if (!evaluated.visible || evaluated.opacity <= 0) continue;
    if (evaluatedSubject && (!evaluatedSubject.visible || evaluatedSubject.opacity <= 0 ||
        compareCameraDrawingLayers(evaluated, evaluatedSubject) < 0)) continue;
    if (subject && !evaluatedSubject) {
      unverifiedEntries.push({ frame, reason: '当前帧缺少角色求值结果。' });
      continue;
    }
    const camera = view?.camera ?? cameraAt(timeMs);
    const projection = resolveLayerCameraTransform(evaluated, camera, project.width, project.height);
    if (!projection) continue;
    if (evaluated.adjustments?.length) {
      unverifiedEntries.push({ frame, reason: '当前帧存在调整图层效果，请复核真实画面。' });
      continue;
    }
    let eyes = rectCorners(eyeRegion);
    if (input.eyeRegionSpace === 'subject-head' && evaluatedSubject) {
      const target = resolveLayerVisualParts(project, shot, evaluatedSubject, timeMs, undefined, { omitTemporalEffects: true });
      const targetProjection = resolveLayerCameraTransform(evaluatedSubject, camera, project.width, project.height);
      if (!targetProjection || !target.headGroup) {
        unverifiedEntries.push({ frame, reason: '角色头部坐标或机位不可用。' });
        continue;
      }
      const targetMatrix = multiplyAffineMatrices(konvaTransformToMatrix(targetProjection), resolveVisualWorldMatrix(evaluatedSubject, target));
      eyes = eyes.map(pt => projectAffinePoint(targetMatrix, transformPointByVisualHeadGroup(pt, target.headGroup!)));
    }
    const eyeArea = Math.abs(signedArea(eyes));

    const visual = resolveLayerVisualParts(project, shot, evaluated, timeMs, undefined, { omitTemporalEffects: true });
    if (!visual.parts.length) {
      unverifiedEntries.push({ frame, reason: '当前帧缺少可见视觉部件，无法可靠判断。' });
      continue;
    }
    const matrix = multiplyAffineMatrices(konvaTransformToMatrix(projection), resolveVisualWorldMatrix(evaluated, visual));
    const eyeCenterX = eyes.reduce((sum, p) => sum + p.x / 4, 0);
    const eyeCenterY = eyes.reduce((sum, p) => sum + p.y / 4, 0);
    let maxOverlapArea = 0;
    let bestCenterDistancePx = Number.POSITIVE_INFINITY;

    for (const part of visual.parts) {
      if (part.visible === false || (part.opacity ?? 1) <= 0 || part.localRect.width <= 0 || part.localRect.height <= 0) {
        continue;
      }
      if (part.flaGraphic || part.bitmapSkin || part.vectorSkin || part.nestedGroup || part.particleBatch || part.compositionClips?.length) {
        unverifiedEntries.push({ frame, reason: '视觉部件存在复杂变形或裁剪，需复核。' });
        continue;
      }
      if (unavailableAssets && (!part.assetId || unavailableAssets.has(part.assetId) ||
          !input.opaqueBoundsByAssetId?.[part.assetId])) {
        unverifiedEntries.push({ frame, reason: '素材透明边界不可验证，需检查真实画面。' });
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
      ].map(pt => {
        const local = transformPointByVisualPart(pt, part);
        return projectAffinePoint(matrix, visual.headGroup?.partIds.includes(part.partId)
          ? transformPointByVisualHeadGroup(local, visual.headGroup) : local);
      });
      const minX = Math.min(...corners.map(c => c.x));
      const minY = Math.min(...corners.map(c => c.y));
      const maxX = Math.max(...corners.map(c => c.x));
      const maxY = Math.max(...corners.map(c => c.y));
      const area = overlapArea(corners, eyes);
      const pixels = part.assetId && view?.alpha?.[part.assetId];
      if (area && pixels && !hasInk(pixels, opaque, corners, eyes)) continue;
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
          adjacentFrames: [Math.max(firstFrame, frame - 1), Math.min(scanLast, frame + 1)],
        });
      }
    }
  }

  const suspiciousRanges = groupConsecutiveFrames(suspiciousFrames);
  const unverifiedRanges = groupUnverified([...new Map(unverifiedEntries.map(entry => [entry.frame, entry])).values()]);
  if (scanLast < Math.min(lastFrame, legalLast)) unverifiedRanges.push({ firstFrame: scanLast + 1, lastFrame: Math.min(lastFrame, legalLast), reason: '检查区间超过单次画格预算，请分段检查。' });
  if (lastFrame > legalLast) unverifiedRanges.push({ firstFrame: Math.max(firstFrame, legalLast + 1), lastFrame, reason: '画格超出镜头时长，无法可靠判断。' });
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
    status, evidence: 'geometric-suspicion',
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
export function inspectRegionOcclusion(project: Project, input: RegionOcclusionCheckInput, unavailableAssets?: ReadonlySet<string>, legacyCameraMode: 'static' | 'speaker-focus' = 'static', view?: TrialView): RegionOcclusionCheckReport {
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

  const primary = evaluateShotOcclusion(project, shot, input, unavailableAssets, legacyCameraMode, view);
  let comparison: RegionOcclusionCheckReport['comparison'];
  if (input.compareTakeId) {
    const set = project.shotTakes?.find(row => row.shotId === input.shotId);
    const take = set?.takes.find(row => row.id === input.compareTakeId);
    if (!set || !take) throw new Error('找不到要对比的候选演法。');
    const compareShot = take.id === set.activeId ? shot : ShotSchema.parse(readShotTake(shot, take.overrides));
    comparison = {
      ...evaluateShotOcclusion(project, compareShot, input, unavailableAssets, legacyCameraMode, view),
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
