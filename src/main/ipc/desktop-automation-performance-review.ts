import { createHash } from 'node:crypto';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import { inspectRegionOcclusion, type NormalizedOpaqueBounds } from '../../domain/services/RegionOcclusionCheckService';
import { mapProjectTime } from '../../domain/selectors/projectTime';
import { exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs } from '../../domain/timeline/frame-grid';
import { inspectGripSlipVersions } from '../../domain/services/GripSlipCheckService';
import { findVisibleImageBounds } from '../../shared/visible-image-bounds';
import type { RehearsalObservationAudit, RehearsalPerformanceReview } from '../../shared/rehearsal-observation-audit';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import { isStillImageBytes } from '../services/export-still-shot';
import type { ExportPreparationMediaReader } from '../services/ExportPreparationService';

type FrozenLane = { id: string; version: number; project: Project; shot: Shot };

/** Adapter of the two formal checks, not a separate image or grip algorithm.
 * Read only assets from the existing batch's frozen media reader. Other image
 * formats, substituted sources and complex composites remain explicitly unknown. */
export async function readRehearsalPerformanceReview(
  root: string, media: ExportPreparationMediaReader,
  rules: RehearsalObservationAudit, lane: FrozenLane, firstFrame: number, lastFrame: number,
  reference: FrozenLane | undefined, cameraMode: 'static' | 'speaker-focus',
): Promise<RehearsalPerformanceReview> {
  const result: RehearsalPerformanceReview = {};
  if (rules.eyeOcclusion) {
    const input = rules.eyeOcclusion;
    const bounds: Record<string, NormalizedOpaqueBounds> = {};
    const unavailable = new Set<string>();
    const source = lane.shot.layers.find(layer => layer.id === input.occluderLayerId)?.source;
    if (source?.kind === 'asset') {
      const asset = lane.project.assets.find(row => row.id === source.assetId);
      try {
        if (asset?.kind !== 'image' || asset.mimeType !== 'image/png' || !asset.sha256 ||
            asset.width * asset.height > 4_194_304 || await media.getByteLength(root, asset) > 8 * 1024 * 1024) {
          throw new Error('Unsupported source proof.');
        }
        const { bytes, mimeType } = await media.read(root, lane.project, asset);
        if (bytes.length < 33 || bytes.length > 8 * 1024 * 1024 || mimeType !== asset.mimeType ||
            createHash('sha256').update(bytes).digest('hex') !== asset.sha256 || !isStillImageBytes(mimeType, bytes)) throw new Error('Source changed or is not a still image.');
        // Limit dimensions before decoding. Only explicit alpha channels are
        // supported here; RGB/tRNS and palette encodings are not proof of opacity.
        const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (header.getUint32(16) !== asset.width || header.getUint32(20) !== asset.height ||
            ![4, 6].includes(bytes[25]!)) throw new Error('Unsupported PNG alpha.');
        const image = decodeRgbaPng(bytes, 4_194_304);
        if (image.width !== asset.width || image.height !== asset.height) throw new Error('Decoded dimensions changed.');
        bounds[asset.id] = findVisibleImageBounds(image.data, image.width, image.height, 1) ??
          { x: 0, y: 0, width: 0, height: 0 };
      } catch { unavailable.add(source.assetId); }
    }
    try {
      const report = inspectRegionOcclusion(lane.project, { ...input, shotId: lane.shot.id,
        firstFrame, lastFrame, opaqueBoundsByAssetId: bounds }, unavailable, cameraMode);
      const peak = report.mostObviousFrame;
      const checkedRanges: { firstFrame: number; lastFrame: number }[] = [];
      for (let frame = firstFrame; frame <= lastFrame; frame++) {
        if (report.unverifiedRanges.some(range => frame >= range.firstFrame && frame <= range.lastFrame)) continue;
        const previous = checkedRanges.at(-1);
        if (previous?.lastFrame === frame - 1) previous.lastFrame = frame;
        else checkedRanges.push({ firstFrame: frame, lastFrame: frame });
      }
      result.eye = { input, firstFrame, lastFrame, status: report.status, evidence: report.evidence,
        checkDigest: report.checkDigest, suspiciousRanges: report.suspiciousRanges,
        ignoredFrames: report.ignoredFrames, checkedRanges, unverifiedRanges: report.unverifiedRanges,
        ...(peak && { peak: { frame: peak.frame, timeMs: peak.timeMs, overlapRatio: peak.overlapRatio, adjacentFrames: peak.adjacentFrames },
          peakPictureFrames: [...new Set([peak.frame, ...peak.adjacentFrames])].map(frame => ({ frame, timeMs: frameTimeMs(frame, lane.project.fps) })) }) };
    } catch {
      result.eye = { input, firstFrame, lastFrame, status: 'unverified', evidence: 'geometric-suspicion',
        suspiciousRanges: [], ignoredFrames: [], checkedRanges: [], unverifiedRanges: [{ firstFrame, lastFrame, reason: '无法可靠求值所选遮挡区域。' }] };
    }
  }
  const input = rules.gripSlip;
  if (input && lane.id !== input.referenceId) {
    const evidence = 'stage-world-grip-offset' as const;
    if (reference?.id === input.referenceId) {
      try {
        const report = inspectGripSlipVersions(reference, lane, { ...input, shotId: lane.shot.id });
        const peak = report.worstSlipFrame;
        const sample = ({ frame, timeMs, addedSlipPx }: NonNullable<typeof peak>) => ({ frame, timeMs, addedSlipPx });
        result.grip = { input, referenceVersion: reference.version, evidence, status: report.status,
          checkDigest: report.checkDigest, peakNeighborFrames: report.peakNeighborFrames,
          ...(peak && { peak: sample(peak) }), slipFrames: report.slipFrames.map(sample),
          verifiableRanges: report.verifiableRanges, unverifiableRanges: report.unverifiableRanges };
      } catch {
        result.grip = { input, referenceVersion: reference.version, evidence, status: 'unverifiable',
          peakNeighborFrames: [], slipFrames: [], verifiableRanges: [], unverifiableRanges: [{
            firstFrame: input.gripStartFrame, lastFrame: input.releaseFrame - 1, reason: '无法核对两份冻结版本的同一握点。',
          }] };
      }
    } else {
      result.grip = { input, evidence, status: 'unverifiable', peakNeighborFrames: [], slipFrames: [], verifiableRanges: [],
        unverifiableRanges: [{ firstFrame: input.gripStartFrame, lastFrame: input.releaseFrame - 1, reason: '参考版本无法冻结。' }] };
    }
  }
  return result;
}

/** Output-frame mapping is verified separately per frozen lane. Blended, adjacent,
 * gap or off-grid source samples are never judged from a rounded authoring frame. */
export async function readEditorialEyeReview(root: string, media: ExportPreparationMediaReader,
  rules: RehearsalObservationAudit, lane: FrozenLane, frames: readonly number[],
  sequenceId: string, occurrenceId: string, cameraMode: 'static' | 'speaker-focus',
  sourceTake?: { id?: string }): Promise<RehearsalPerformanceReview> {
  const input = rules.eyeOcclusion!;
  const occurrence = lane.project.editorialSequences?.find(row => row.id === sequenceId)?.occurrences.find(row => row.id === occurrenceId);
  const takeId = sourceTake ? sourceTake.id : occurrence?.takeId ?? lane.project.shotTakes?.find(set => set.shotId === lane.shot.id)?.activeId;
  const result: NonNullable<RehearsalPerformanceReview['eye']> = {
    input, firstFrame: frames[0]!, lastFrame: frames.at(-1)!, status: 'unverified', evidence: 'geometric-suspicion',
    outputScope: { sequenceId, occurrenceId, candidateId: lane.id, candidateVersion: lane.version, exclusiveFrames: [],
      ...(takeId && { takeId }) },
    suspiciousRanges: [], ignoredFrames: [], checkedRanges: [], unverifiedRanges: [],
  };
  for (const frame of frames) {
    const timeMs = exportFrameTimeMs(frame, lane.project.fps);
    const mapped = mapProjectTime(lane.project, timeMs);
    const sourceFrame = frameIndexForTimeMs(mapped.shotLocalTimeMs, lane.project.fps);
    if (!occurrence || occurrence.exchange?.gap || mapped.occurrenceId !== occurrenceId || mapped.transition ||
      !mapped.shot || mapped.shot.id !== lane.shot.id) {
      result.unverifiedRanges.push({ firstFrame: frame, lastFrame: frame, reason: '此作品帧不是指定出镜的独立、原生帧。' });
      continue;
    }
    result.outputScope!.exclusiveFrames.push(frame);
    if (frameTimeMs(sourceFrame, lane.project.fps) !== mapped.shotLocalTimeMs) {
      result.unverifiedRanges.push({ firstFrame: frame, lastFrame: frame, reason: '此作品帧不在源镜原生帧钟；只保留实际画格。' });
      continue;
    }
    const read = await readRehearsalPerformanceReview(root, media, { eyeOcclusion: { ...input,
      ignoredFrames: input.ignoredFrames?.includes(frame) ? [sourceFrame] : [] } },
      { ...lane, shot: mapped.shot, project: { ...lane.project, shots: lane.project.shots.map(shot => shot.id === mapped.shot!.id ? mapped.shot! : shot) } },
      sourceFrame, sourceFrame, undefined, cameraMode);
    const eye = read.eye!;
    if (eye.unverifiedRanges.length) result.unverifiedRanges.push({ firstFrame: frame, lastFrame: frame, reason: eye.unverifiedRanges[0]!.reason });
    else result.checkedRanges.push({ firstFrame: frame, lastFrame: frame });
    if (eye.ignoredFrames.length) result.ignoredFrames.push(frame);
    if (eye.peak) {
      result.suspiciousRanges.push({ firstFrame: frame, lastFrame: frame, peakFrame: frame, peakTimeMs: timeMs, peakOverlapRatio: eye.peak.overlapRatio });
      if (!result.peak || eye.peak.overlapRatio > result.peak.overlapRatio) {
        result.peak = { frame, timeMs, overlapRatio: eye.peak.overlapRatio,
          adjacentFrames: [Math.max(frames[0]!, frame - 1), Math.min(frames.at(-1)!, frame + 1)] };
      }
    }
  }
  if (result.peak) {
    result.peakPictureFrames = [...new Set([result.peak.frame, ...result.peak.adjacentFrames])].map(frame => ({ frame, timeMs: exportFrameTimeMs(frame, lane.project.fps) }));
  }
  result.status = result.suspiciousRanges.length ? 'occluded' : result.unverifiedRanges.length ? 'unverified' : 'clear';
  return { eye: result };
}

/** Only output-clock inspections produce individual suspicious ranges. A
 * confirmed native mark suppresses that one alert, not other geometry,
 * picture measurements or missing-frame evidence. Keep raw ranges until the
 * retained frame is still available at receipt time. */
export function applyConfirmedEyeIntent(eye: NonNullable<RehearsalPerformanceReview['eye']>, available: ReadonlySet<number>, fps: number) {
  const intentionalOcclusionFrames = (eye.intentionalOcclusionFrames ?? []).filter(frame => available.has(frame));
  if (!eye.outputScope || !intentionalOcclusionFrames.length) return { ...eye, intentionalOcclusionFrames: undefined };
  const suspiciousRanges = eye.suspiciousRanges.filter(row => !(row.firstFrame === row.lastFrame && intentionalOcclusionFrames.includes(row.firstFrame)));
  const remaining = suspiciousRanges.reduce<typeof suspiciousRanges[number] | undefined>((best, row) =>
    !best || row.peakOverlapRatio > best.peakOverlapRatio ? row : best, undefined);
  const peak = remaining ? { frame: remaining.peakFrame, timeMs: remaining.peakTimeMs, overlapRatio: remaining.peakOverlapRatio,
    adjacentFrames: [Math.max(eye.firstFrame, remaining.peakFrame - 1), Math.min(eye.lastFrame, remaining.peakFrame + 1)] as [number, number] } : undefined;
  return { ...eye, intentionalOcclusionFrames, suspiciousRanges, peak,
    ...(peak && { peakPictureFrames: [...new Set([peak.frame, ...peak.adjacentFrames])].map(frame => ({ frame, timeMs: exportFrameTimeMs(frame, fps) })) }),
    status: remaining ? 'occluded' as const : eye.unverifiedRanges.length ? 'unverified' as const : 'clear' as const };
}
