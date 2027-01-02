import { planRehearsalBeatWindow, rehearsalBeatLane, type BeatLane, type BeatWindowPlan } from '../../domain/services/RehearsalBeatObservation';
import { verifyEditorialMissMedia } from './desktop-automation-miss-media';
import { liveJobReceipt } from './desktop-automation-jobs';
import { readRigidOcclusionContour } from './desktop-automation-occlusion-contour';
import { matchingIntentionalOcclusion } from '../../domain/services/ReviewMarkService';
import { selectRankedQaTimes } from '../../domain/services/localQaPreflight';
import { storyboardOverview } from '../services/storyboard-overview';
import { DeltaVisualQaService, buildDeltaQaFrameKey, type CapturedQaFrame, type QaFrameTarget, type QaFrameVerdict } from '../services/DeltaVisualQaService';
import { captureStoryboardInputs, planStoryboardQa, storyboardInputFingerprint } from '../services/storyboard-qa';
import { applyConfirmedEyeIntent, readEditorialEyeReview, readRehearsalPerformanceReview } from './desktop-automation-performance-review';
import { mergeRasterWork } from '../../shared/export-production-check';
import { projectReceiptView, type ReceiptMode } from '../../shared/receipt-mode';
import { batchObservationStatusView } from './desktop-automation-observation-receipts';
import { assertEditorialReviewRange, editorialContinuityEvidence, editorialDeformationAudit, editorialReviewPosition, editorialTechniqueSamples, inspectEditorialRangeSupport, isolateEditorialOccurrenceShot, rehearsalEditorialObservation, type EditorialRangeSupport } from '../../shared/rehearsal-editorial-observation';
import { collectExportPreparationMedia, evaluateExportPreparationSupport } from '../../domain/export-preparation';
import { mapProjectTime } from '../../domain/selectors/projectTime';
import { exportFrameTimeMs } from '../../domain/timeline/frame-grid';
import { flatSilhouetteProjection, planFlatSilhouette, silhouetteUnavailableReason } from '../../domain/services/FlatSilhouetteObservation';
import { prepareRepeatFrame } from '../services/export-repeat-frame';
import { localFontSession } from '../services/export-visual-inputs';
import { ExportVisualCache, isFrozenStill, isStillImageBytes } from '../services/export-still-shot';
import { unchangedOffsetFrames, editorialCaptionReuseKey, editorialShotPoseProof, observationMotionProof, observationShotProof, flatMotionProof, type FlatShotProof } from './desktop-automation-flat-reuse';
import { measureSilhouetteAlpha, summarizeSilhouetteCoverage } from './desktop-automation-silhouette';
import { clipObservationPcmPrefix, measureObservationPcm16, readWaveMetadata } from '../../shared/wave-audio-metadata';
import { evaluateAutonomousRepairEligibility, MAX_AUTONOMOUS_REPAIR_ROUNDS } from '../../domain/services/autonomousRepairGate';
import type { FaceRepairScope } from '../../shared/rehearsal-repair-api';
import { faceRepairCaptureRange, faceRepairTargetsAt } from '../../domain/services/RehearsalFaceRepairPolicy';
import { compareFaceRepairFrames, verifyFaceRepairMedia } from '../services/FaceRepairMediaProof';
import type { RehearsalPlaybackSource, RehearsalPlaybackTail } from '../../shared/rehearsal-playback';
import { captureRehearsalPixelPairs, summarizeRehearsalPixelPairs } from './desktop-automation-picture-evidence';
import { auditNoteSourceKey, matchesAuditNoteSource, groupRehearsalAuditSources, readAuditAudioClock, readAuditJointPoints, readAuditSupportPoint, rehearsalAuditReport, type AuditAudioClock, type AuditSample, rehearsalAuditRanges } from '../../domain/services/rehearsalObservationAudit';
import { performancePictureFrames, type EditorialReviewClue, type RehearsalObservationAudit, type RehearsalPerformanceReview, type RehearsalSoundLevelEvidence } from '../../shared/rehearsal-observation-audit';
import { referenceContactPlayback } from '../../domain/services/ReferenceContactPlayback';
import type { AssetCanvasImageService } from '../services/AssetCanvasImageService';
import { alignFootContacts, footContactObservation, hasSharedFollowAnchor, type FootContactObservation } from '../../domain/services/FootContactAlignment';
import { editorialClock, editorialView } from '../../domain/selectors/editorialClock';
import { sequenceSubtitleCaptions } from '../../domain/services/EditorialPresentationService';
import { selectExportAudioGroups } from '../../domain/selectors/editorialMix';
import { detectFrameObservationAnomalies } from '../../domain/services/observationAnomalies';
import { comparisonHtml, continuousFootRegions, relativePlaybackSource, writeContinuousComparison } from './desktop-automation-continuous-observation';
import { writeRehearsalContactSheet } from './desktop-automation-rehearsal-observation';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync, writeFileSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ProjectSchema, evaluatedLayerWorldMatrix, frameIndexForTimeMs, frameTimeMs, isValidFrameTime, layerAttachmentWorldMatrix, prepareShotCamera,
  resolveExportFrameAuthoringTime, resolveLayerCameraTransform, type Asset, type AudioAsset, type Project, type Shot,
} from '../../domain';
import { projectComicListenerOccurrence } from '../../domain/services/ComicListenerOccurrenceService';
import { applyRehearsalChanges, rehearsalChanges } from '../../domain/services/RehearsalChanges';
import { screeningObservationScope } from '../../shared/screening-observation-coverage';
import type { ScreeningObservationEvidence, ScreeningObservationTerminalProof, ObserveRehearsalAction, RehearsalFollowMethod, RehearsalObservationVariant } from '../../shared/desktop-automation-rehearsal-api';
import { evaluateExportShotAtTime } from '../../export-renderer/evaluateExportShotAtTime';
import type { DesktopAutomationResult, DesktopFrameObservationCommand, DesktopRehearsalFrameReadCommand, DesktopRehearsalFrameSummaryCommand } from '../../shared/desktop-automation-api';
import { DEFAULT_OBSERVATION_OUTPUT_SIZE, ExportObservationRegionSchema, MAX_OBSERVATION_FRAME_CHUNK_BYTES, MAX_OBSERVATION_SAMPLES, MAX_OBSERVATION_SEQUENCE_FRAMES, MAX_SILHOUETTE_WINDOW_FRAMES, observationRegionFits, peakFocusForeground, type ExportObservationRegion, type ObservationReachProbe, type ReachFrameWindow } from '../../shared/desktop-frame-observation';
import { distanceOutsideAuthoredBox, summarizeAuthoredReach } from '../../domain/services/authoredReach';
import { resolveLayerBoneAttachmentLocalMatrix } from '../../domain/layer-attachment';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fitExportRectangle, type ExportOutputConfiguration } from '../../shared/export-output-profile';
import type { ExportPreparationIssue, ExportPreparationMediaManifestEntry } from '../../shared/export-preparation-types';
import { formatFrameFileName, resolveExportScope } from '../../shared/export-types';
import { assertFrozenOutputUnchanged, type FrozenExportInput, ExportPreparationService, MainProjectAssetReader, type ExportPreparationMediaReader } from '../services/ExportPreparationService';
import { resolveMissingProjectAssetWatchPath, resolveProjectAssetPath } from '../services/project-asset-path';
import { NodeExportPreparationFileStore } from '../services/ExportPreparationFileStore';
import type { ExportService, ForegroundRenderPriority } from '../services/ExportService';

type GetSnapshot = (root: string) => { project: Project; revision: number; dirty: boolean; openInstanceId?: number | null } | null;
type Snapshot = NonNullable<ReturnType<GetSnapshot>>;
type SnapshotIdentity = Omit<Snapshot, 'project'> & { project: Pick<Project, 'id'> };
type ObservationAuthorization = { key: string; isCurrent: () => Promise<boolean> };
type SavedObservation = { root: string; snapshot: Snapshot; sourceVersion: string; authorization?: ObservationAuthorization; protectedWindow?: boolean; approvedEndMs?: number; soundScope?: 'approved-range' | 'none' };
type JobCommand = { name: 'job.status'; jobId: string; receiptMode?: ReceiptMode } | { name: 'job.cancel'; jobId: string };
type RendererOwner = Pick<ExportService, 'getActiveJobId' | 'getJob' | 'cancelJob' | 'startPngSequenceExport'> &
  Partial<Pick<ExportService, 'renderObservationSoundtrack' | 'tryObservationFrame' | 'subscribe'>>;
const retentionMs = 15 * 60_000;
const maxReceipts = 12;
const SAVED_OBSERVATION_READ_BYTES = 1024 * 1024;
const maxPriorityOvertakes = 3;
// Admission, repeated reads and cancellation all describe the same observation.
// Add job controls only after the caller has projected the authorized view.
const ok = (data: Record<string, unknown>): DesktopAutomationResult => {
  const result = { ok: true as const, data };
  return data.jobId && data.status && typeof data.kind === 'string' && data.kind.endsWith('-observation')
    ? liveJobReceipt('observation', result) : result;
};
const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult => ({ ok: false, code, message });

/** Project the already-authorized ordinary observation receipt. Neither
 * abbreviated nor diagnostic view reads the Job's protected state directly. */
function observationStatusView(data: Record<string, unknown>, mode?: ReceiptMode) {
  if (data.kind === 'silhouette-observation' || data.kind === 'rehearsal-observation')
    return batchObservationStatusView(data, mode);
  const records = (value: unknown): Record<string, unknown>[] | undefined => Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && !Array.isArray(row)) : undefined;
  const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const pick = (source: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.flatMap(key =>
    source[key] === undefined ? [] : [[key, source[key]]]));
  const frames = records(data.frames);
  const geometry = record(data.geometry);
  const geometrySamples = records(geometry?.samples);
  const reach = record(geometry?.reach);
  const comparison = record(data.comparison);
  const unknownSamples = records(data.frameSamples);
  const issues = records(data.issues);
  const compact = () => ({
    ...pick(data, ['jobId', 'kind', 'status', 'phase', 'cancelling', 'waitingForRenderer', 'projectId', 'source', 'sourceVersion',
      'revision', 'instanceId', 'shotId', 'snapshotId', 'nativeJobId', 'totalFrames', 'completedFrames', 'delivery',
      'temporary', 'retentionMs', 'maxReceipts', 'measuredSamples']),
    ...(frames && { frames: frames.map(frame => ({
      ...pick(frame, ['frameIndex', 'shotTimeMs', 'evaluatedTimeMs', 'width', 'height']),
      available: typeof frame.path === 'string',
    })) }),
    ...(geometrySamples && { geometrySamples: geometrySamples.map(sample =>
      pick(sample, ['frameIndex', 'shotTimeMs', 'evaluatedTimeMs'])) }),
    ...(reach && { reach: { ...pick(reach, ['basis', 'coordinateSpace', 'visibility', 'completeConsecutiveFrames']),
      ...(record(reach.coverage) && { coverage: pick(record(reach.coverage)!, ['requestedSamples', 'measuredSamples']) }),
      observations: records(reach.observations)?.map(row => pick(row, ['frameIndex', 'shotTimeMs', 'protrusionPx'])) } }),
    ...(comparison && { comparison: { ...pick(comparison, ['jobId', 'revision', 'priorRetained']),
      frames: records(comparison.frames)?.map(row => ({
        ...pick(row, ['shotTimeMs']), beforeAvailable: typeof row.beforePath === 'string', afterAvailable: typeof row.afterPath === 'string',
        ...(record(row.stateChanges) && { stateChanges: pick(record(row.stateChanges)!, ['camera', 'sampledLayerIds', 'truncated']) }),
      })) } }),
    ...(unknownSamples && { frameSamples: unknownSamples.map(sample => pick(sample, ['frameIndex', 'shotTimeMs', 'status'])) }),
    ...(issues && { issueCodes: issues.map(row => row.code).filter(code => typeof code === 'string') }),
    ...(data.error !== undefined && { errorRecorded: true }),
    ...(data.reason !== undefined && { reasonRecorded: true }),
    nextAction: { name: 'job.status', jobId: data.jobId, receiptMode: 'standard' },
  });
  return projectReceiptView(data, mode, {
    brief: compact, diagnosticData: compact,
    evidenceSummary: () => ({
      frameReceipts: frames?.length ?? null,
      readableFrames: frames?.filter(frame => typeof frame.path === 'string').length ?? null,
      geometrySamples: geometrySamples?.length ?? null,
      unknownSamples: unknownSamples?.length ?? null,
      issueCount: issues?.length ?? null,
      comparison: data.comparison ? 'recorded' : 'not-reported',
    }),
    evidenceChecks: () => ({
      picture: frames?.length ? frames.every(frame => typeof frame.path === 'string') ? 'verified-readable'
        : frames.some(frame => typeof frame.path === 'string') ? 'partially-readable' : 'unavailable' : 'not-reported',
      geometry: geometrySamples ? 'formal-evaluation' : 'not-reported',
      diagnostics: data.diagnostics === undefined ? 'not-reported' : 'recorded',
      failureDetails: data.error === undefined ? 'not-reported' : 'recorded-in-standard',
      ownerQuality: 'not-certified',
    }),
  });
}

type ObservationCommand = DesktopFrameObservationCommand;
type Samples = ObservationCommand['samples'];
type Marker = 'opening' | 'closing' | 'dialogue-start' | 'dialogue-end' | 'event-start' | 'event-end' | 'camera-key' | 'spacing';
type Milestone = { timeMs: number; reasons: Marker[] };
function observationTimes(samples: Exclude<Samples, { kind: 'milestones' }>, durationMs: number, fps: number,
  limit = MAX_OBSERVATION_SAMPLES): number[] {
  if (samples.kind === 'silhouette-window') {
    const { startFrame, endFrame } = samples;
    if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 ||
        endFrame < startFrame || endFrame - startFrame >= MAX_SILHOUETTE_WINDOW_FRAMES ||
        frameTimeMs(endFrame, fps) >= durationMs) throw Error('Silhouette window must lie inside the selected Shot, up to sixteen frames.');
    return Array.from({ length: endFrame - startFrame + 1 }, (_, i) => frameTimeMs(startFrame + i, fps));
  }
  if (samples.kind === 'reach-window') {
    const { startFrame, endFrame, omitFrames = [] } = samples;
    if (endFrame < startFrame || endFrame - startFrame >= 24 || frameTimeMs(endFrame, fps) >= durationMs ||
        omitFrames.some(frame => frame < startFrame || frame > endFrame))
      throw Error('Reach window must lie within the selected Shot, up to 24 frames.');
    const skipped = new Set(omitFrames);
    return Array.from({ length: endFrame - startFrame + 1 }, (_, i) => startFrame + i)
      .filter(frame => !skipped.has(frame)).map(frame => frameTimeMs(frame, fps));
  }
  const count = samples.kind === 'sequence' ? samples.count
    : samples.kind === 'times' ? samples.timesMs.length : samples.frameIndexes.length;
  if (!Number.isSafeInteger(count) || count < 1 || count > limit) {
    throw new Error(limit === MAX_OBSERVATION_SAMPLES ? 'Observation requires one to twelve samples.'
      : 'Observation sequence exceeds its frame budget.');
  }
  const toTime = (frame: number) => frameTimeMs(frame, fps);
  const times = samples.kind === 'times' ? samples.timesMs : samples.kind === 'frames'
    ? samples.frameIndexes.map(toTime)
    : Array.from({ length: samples.count }, (_, i) => toTime(samples.startFrame + i * (samples.step ?? 1)));
  if (times.some(time => !Number.isSafeInteger(time) || time < 0 || time >= durationMs)) {
    throw new Error('Observation samples must lie inside the selected Shot [0, duration).');
  }
  return times;
}

function milestoneSamples(shot: Shot, fps: number, limit: number, layerIds?: readonly string[]): Milestone[] {
  let last = Math.max(0, Math.ceil(shot.durationMs * fps / 1000) - 1);
  while (last > 0 && frameTimeMs(last, fps) >= shot.durationMs) last--;
  const markers = new Map<number, Set<Marker>>();
  const scope = layerIds && new Set(layerIds);
  const mark = (timeMs: number, reason: Marker) => {
    if (timeMs < 0 || timeMs > shot.durationMs) return;
    const frame = Math.min(last, frameIndexForTimeMs(timeMs, fps));
    const reasons = markers.get(frame) ?? new Set<Marker>();
    reasons.add(reason);
    markers.set(frame, reasons);
  };
  mark(0, 'opening');
  mark(frameTimeMs(last, fps), 'closing');
  for (const row of shot.dialogues) {
    if (scope && (!row.speakerLayerId || !scope.has(row.speakerLayerId))) continue;
    mark(row.startMs, 'dialogue-start');
    mark(row.endMs, 'dialogue-end');
  }
  for (const row of shot.timelineEvents) {
    if (scope && !scope.has(row.layerId)) continue;
    mark(row.startMs, 'event-start');
    if (row.endMs !== row.startMs) mark(row.endMs, 'event-end');
  }
  for (const key of shot.camera?.keys ?? []) mark(key.timeMs, 'camera-key');
  const interior = [...markers.keys()].filter(frame => frame !== 0 && frame !== last).sort((a, b) => a - b);
  const selected = new Set([0, last]);
  const available = limit - selected.size;
  if (interior.length <= available) interior.forEach(frame => selected.add(frame));
  else for (let i = 0; i < available; i++) selected.add(interior[Math.floor((i + 0.5) * interior.length / available)]!);
  // If authored moments are sparse, add the midpoint of the largest gap
  // until the requested budget or the actual frame count is reached.
  while (selected.size < limit) {
    const ordered = [...selected].sort((a, b) => a - b);
    let start = 0, gap = 1;
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i]! - ordered[i - 1]! > gap) {
        start = ordered[i - 1]!;
        gap = ordered[i]! - start;
      }
    }
    if (gap <= 1) break;
    selected.add(start + Math.floor(gap / 2));
  }
  return [...selected].sort((a, b) => a - b).map(frame => ({
    timeMs: frameTimeMs(frame, fps), reasons: [...(markers.get(frame) ?? ['spacing'] as const)],
  }));
}

type FollowTargets = NonNullable<NonNullable<NonNullable<ObserveRehearsalAction['continuous']>['follow']>['targets']>;
type OffsetComparison = NonNullable<ReturnType<typeof unchangedOffsetFrames>>;
function evaluateSample(project: Project, shot: Shot, sample: number | ReturnType<OffsetComparison>,
  cameraAt: ReturnType<typeof prepareShotCamera>, layerIds: ReadonlySet<string> | undefined,
  follow?: { targets: FollowTargets; output: ExportOutputConfiguration }, fixedSupport?: RehearsalObservationAudit['fixedSupport'],
  reachProbe?: ObservationReachProbe, loopSeam?: RehearsalObservationAudit['loopSeam'],
  jointContinuity?: RehearsalObservationAudit['jointContinuity']) {
  const timeMs = typeof sample === 'number' ? sample : sample.timeMs;
  const evaluated = typeof sample === 'number' ? evaluateExportShotAtTime(project, shot, timeMs) : sample.evaluated;
  const cameraTimeMs = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid'
    ? resolveExportFrameAuthoringTime(evaluated.timeMs, shot.durationMs) : evaluated.timeMs;
  const camera = cameraAt(cameraTimeMs) ?? null;
  const anomalies = detectFrameObservationAnomalies(project, shot, evaluated, camera, layerIds);
  const projected = evaluated.layers.filter(layer => !layerIds || layerIds.has(layer.id));
  function projectAnchor(target: { layerId: string; boneId?: string }, visibleOnly: boolean) {
    const layer = evaluated.layers.find(row => row.id === target.layerId && !row.control && (!visibleOnly || row.visible));
    if (!layer) return;
    const plane = resolveLayerCameraTransform(layer, camera ?? undefined, project.width, project.height);
    if (!plane || layer.parentSpaceUnavailable || layer.parentAttachmentFallback) return;
    const owner = shot.layers.find(row => row.id === layer.id);
    if (!owner) return;
    try {
      const local = target.boneId ? resolveLayerBoneAttachmentLocalMatrix(project, owner, layer, target.boneId)
        : { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
      if (!local) return;
      const transform = layerAttachmentWorldMatrix(layer, local, layer.parentSpace);
      const angle = plane.rotation * Math.PI / 180;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      return (localX: number, localY: number) => {
        const x = transform.a * localX + transform.c * localY + transform.tx;
        const y = transform.b * localX + transform.d * localY + transform.ty;
        const dx = (x - plane.offsetX) * plane.scaleX, dy = (y - plane.offsetY) * plane.scaleY;
        const point = { x: plane.x + dx * cos - dy * sin, y: plane.y + dx * sin + dy * cos };
        return Number.isFinite(point.x) && Number.isFinite(point.y) ? point : undefined;
      };
    } catch {
      return; // Missing source basis does not invalidate unrelated measurements.
    }
  }
  let footPoints: { x: number; y: number }[] | undefined;
  if (follow) {
    const output = fitExportRectangle(project.width, project.height, follow.output.width, follow.output.height, follow.output.fit, follow.output.cropPosition);
    const points = follow.targets.map(target => {
      const point = projectAnchor(target, true)?.(target.offsetX ?? 0, target.offsetY ?? 0);
      return point && { x: output.x + point.x * output.width / project.width, y: output.y + point.y * output.height / project.height };
    });
    if (points.every(point => point !== undefined)) footPoints = points;
  }
  let reachPx: number | null = null;
  let reachScreen: { tip: { x: number; y: number }; torso: readonly { x: number; y: number }[] } | undefined;
  if (reachProbe) {
    const { tip, torsoBox: box } = reachProbe;
    const point = projectAnchor(tip, false)?.(tip.x, tip.y);
    const torsoPoint = projectAnchor(box, false);
    if (point && torsoPoint) {
      const topLeft = torsoPoint(box.x, box.y);
      const topRight = torsoPoint(box.x + box.width, box.y);
      const bottomRight = torsoPoint(box.x + box.width, box.y + box.height);
      const bottomLeft = torsoPoint(box.x, box.y + box.height);
      if (topLeft && topRight && bottomRight && bottomLeft) {
        reachPx = distanceOutsideAuthoredBox(point, [topLeft, topRight, bottomRight, bottomLeft]);
        if (reachPx !== null) reachScreen = { tip: point, torso: [topLeft, topRight, bottomRight, bottomLeft] };
      }
    }
  }
  const auditSupportPoint = fixedSupport && readAuditSupportPoint(project, shot, evaluated.layers, fixedSupport);
  const auditLoopPoint = loopSeam && readAuditSupportPoint(project, shot, evaluated.layers, loopSeam);
  return {
    ...(jointContinuity && { auditJointPoints: readAuditJointPoints(project, shot, evaluated.layers, jointContinuity) }),
    ...(auditLoopPoint && { auditLoopPoint }),
    ...(auditSupportPoint && { auditSupportPoint }),
    ...(footPoints && { footPoints }),
    ...(reachProbe && { reachPx, reachScreen }),
    frameIndex: isValidFrameTime(timeMs, project.fps) ? frameIndexForTimeMs(timeMs, project.fps) : null,
    shotTimeMs: timeMs, evaluatedTimeMs: evaluated.timeMs, anomalies,
    state: {
      camera,
      layerCount: projected.length, truncated: projected.length > 24,
      layers: projected.slice(0, 24).map(layer => {
        const { id: layerId, x, y, scaleX, scaleY, rotationDeg, opacity, visible, assetId, flipX, currentExpressionId, characterBonePose, control } = layer;
        return { layerId, x, y, scaleX, scaleY, rotationDeg, opacity, visible, assetId, flipX,
          expressionId: currentExpressionId ?? null, world: evaluatedLayerWorldMatrix(layer), control: control === true,
          cameraSpace: layer.effectiveCameraSpace ?? 'world',
          ...(characterBonePose && { boneCount: characterBonePose.length,
            bones: characterBonePose.slice(0, 32).map(({ boneId, values, world }) => ({ boneId, values, world })),
            bonesTruncated: characterBonePose.length > 32 }) };
      }),
    },
  };
}

function readGeometry(project: Project, shot: Shot, times: readonly number[], cmd: ObservationCommand) {
  const cameraAt = prepareShotCamera(project, shot, cmd.cameraMode ?? 'static');
  const selected = cmd.layerIds ? new Set(cmd.layerIds) : undefined;
  const samples = times.map(time => evaluateSample(project, shot, time, cameraAt, selected, undefined, undefined, cmd.reachProbe));
  return geometryFromSamples(project, samples, cmd.reachProbe, cmd.samples.kind === 'reach-window' ? cmd.samples : undefined, shot.durationMs);
}

/** A composite frame loan carries the original observation metadata as well
 * as PNG bytes. Require equal native observation geometry/anomaly evidence even
 * if the formal draw key is unchanged (e.g. an invisible control transform). */
function observationMotionKey(candidate: Parameters<typeof prepareRepeatFrame>[0], shot: Shot, proof: FlatShotProof) {
  const keyFor = prepareRepeatFrame(candidate, shot, imageDigestUrls(proof.assets), undefined,
    proof.key.startsWith('native-observation:adaptive:'));
  if (!keyFor || !proof.key.startsWith('native-observation:')) return keyFor;
  const camera = prepareShotCamera(candidate.project, shot, candidate.cameraMode);
  return (time: number) => {
    const key = keyFor(time);
    if (!key) return;
    const sample = evaluateSample(candidate.project, shot, time, camera, undefined);
    if (sample.state.truncated || sample.state.layers.some(layer => layer.bonesTruncated)) return;
    return createHash('sha256').update(JSON.stringify([key, sample])).digest('hex');
  };
}

function geometryFromSamples(project: Project, samples: ReturnType<typeof evaluateSample>[], reachProbe?: ObservationReachProbe, window?: ReachFrameWindow, durationMs?: number) {
  const layerIds = new Set(samples.flatMap(sample => sample.state.layers.map(layer => layer.layerId)));
  return {
    source: 'formal-evaluation',
    pixelCapture: false,
    ...(reachProbe && { reach: summarizeAuthoredReach(reachProbe, samples, project.fps, window, durationMs) }),
    samples: samples.map(({ frameIndex, shotTimeMs, evaluatedTimeMs, anomalies }) => ({ frameIndex, shotTimeMs, evaluatedTimeMs, ...(anomalies.length && { anomalies }) })),
    camera: samples.map(sample => sample.state.camera ?? {
      centerX: project.width / 2, centerY: project.height / 2, zoom: 1, rotationDeg: 0,
    }),
    layersTruncated: layerIds.size > 24 || samples.some(sample => sample.state.truncated),
    tracks: [...layerIds].slice(0, 24).map(layerId => {
      const layers = samples.map(sample => sample.state.layers.find(layer => layer.layerId === layerId));
      const boneIds = new Set(layers.flatMap(layer => layer?.bones?.map(bone => bone.boneId) ?? []));
      return {
        layerId,
        anchors: layers.map(layer => layer ? {
          x: layer.world.tx, y: layer.world.ty, space: layer.cameraSpace === 'screen' ? 'stage-screen' : 'stage-world',
          visible: layer.visible && !layer.control,
        } : null),
        // Bone origins reported by formal evaluation are in Character space, not screen pixels or tips.
        boneSpace: 'character',
        bonesTruncated: boneIds.size > 32 || layers.some(layer => layer?.bonesTruncated),
        bones: [...boneIds].slice(0, 32).map(boneId => ({
          boneId, anchors: layers.map(layer => {
            const bone = layer?.bones?.find(bone => bone.boneId === boneId);
            return bone ? { x: bone.world.tx, y: bone.world.ty } : null;
          }),
        })),
      };
    }),
  };
}

type OwnedFrames = { directory: string; identity: BigIntStats; files: Map<string, BigIntStats> };
type ObservedFrame = ReturnType<typeof evaluateSample> & { path: string; width: number; height: number;
  editorial?: { timeMs: number; shotId: string; occurrenceId?: string } };
type EditorialObservation = ReturnType<typeof rehearsalEditorialObservation>;
function hasEditorialSound({ audition, range }: EditorialObservation) {
  return selectExportAudioGroups(audition, range).some(group => group.clips.length);
}
class EditorialSoundtrackUnavailable extends Error {}
type PairedFrame = {
  shotTimeMs: number; beforePath: string | null; afterPath: string;
  stateChanges: { camera: boolean; sampledLayerIds: string[]; truncated: boolean };
};
type Job = {
  id: string; signature: string; comparisonKey: string; projectId: string; instanceId: number; revision: number;
  shotId: string; count: number; milestones?: Milestone[]; status: 'running' | 'completed' | 'failed' | 'cancelled';
  saved?: SavedObservation; savedVersion?: string; authorization?: ObservationAuthorization; protectedWindow?: boolean; soundScope?: SavedObservation['soundScope']; soundtrack?: { path: string; startMs: number; endMs: number };
  rehearsal?: { baseline: Snapshot; project: Project };
  flatRendererEpoch?: string;
  stillKey?: string; stillEpoch?: string; stillScope?: string; stillSource?: Job; stillBorrowed?: true;
  stillConsumers?: number; consumerCancelled?: true;
  recordMotionFrames?: true;
  foregroundFrames?: true;
  motionFrameKeys?: Map<number, string>;
  cancelling: boolean; waitingForRenderer?: AbortController; repair?: AbortController; completion?: Promise<void>; nativeJobId?: string; snapshotId?: string; issues?: ExportPreparationIssue[];
  ordinaryMedia?: FrozenObservationMedia;
  segment?: Job; segmentOffset?: number;
  timing?: { reusedFrames?: number; queuedMs?: number; elapsedMs?: number; prepareMs?: number; acquireMs?: number; pictureFreezeMs?: number; pictureCaptureMs?: number; pictureVerifyMs?: number; frozenInput?: 'built' | 'reused' };
  outputPath?: string; frames?: ObservedFrame[];
  qa?: Omit<ReturnType<typeof planStoryboardQa>, 'captureKeys' | 'targets'> & { repeatFetchCount: number };
  qaCaptureKeys?: string[];
  // Owned by this bounded capture only. Never promote a tile to original evidence.
  overviewTile?: { digest: string; pixels: import('../services/sprite-sheet-atlas').RgbaImage };
  originalCapture?: WeakRef<Job>;
  storyboard?: { picture: string; key: string; verdict?: QaFrameVerdict };
  beatLabels?: string[]; trajectory?: boolean; followTargets?: FollowTargets; allowPartialFrames?: boolean; silhouetteWindow?: true;
  silhouetteStageSize?: { width: number; height: number };
  samples?: ReturnType<typeof evaluateSample>[]; fixedSupport?: RehearsalObservationAudit['fixedSupport']; loopSeam?: RehearsalObservationAudit['loopSeam']; jointContinuity?: RehearsalObservationAudit['jointContinuity'];
  geometry?: ReturnType<typeof readGeometry>;
  unavailableSilhouette?: { times: number[]; fps: number; reason: string; includeProtrusion?: true; root: string; session: ObservationCommand['session'] };
  comparison?: { jobId: string; snapshotId: string; revision: number; frames: PairedFrame[] };
  renderSettings: ExportOutputConfiguration; region?: ExportObservationRegion; error?: string; owned?: OwnedFrames; parent?: string; parentIdentity?: BigIntStats; expiry?: ReturnType<typeof setTimeout>;
};

type Sample = ReturnType<typeof evaluateSample>;
function compareLayers(before: Pick<Sample, 'state'>, after: Pick<Sample, 'state'>) {
  const baseline = new Map(before.state.layers.map(layer => [layer.layerId, layer]));
  const observed = new Map(after.state.layers.map(layer => [layer.layerId, layer]));
  const layerIds = new Set([...baseline.keys(), ...observed.keys()]);
  const truncated = before.state.truncated || after.state.truncated;
  const sampledLayerIds = [...layerIds].filter(id => {
    const left = baseline.get(id), right = observed.get(id);
    return (!truncated || Boolean(left && right)) && JSON.stringify(left) !== JSON.stringify(right);
  });
  return { sampledLayerIds, truncated };
}

function mediaWarnings(job: Job) {
  const missing = job.issues?.filter(issue => issue.code === 'REQUIRED_MEDIA_UNAVAILABLE');
  return missing?.length ? { anomalies: missing.slice(0, 24).map(issue => ({
    code: 'missing-asset', severity: 'warning', layerIds: [], location: issue.location, message: issue.problem,
  })) } : {};
}

type UnpairedSample = { shotTimeMs: number; beatLabel?: string };
type Difference = {
  unmatchedFirst: UnpairedSample[]; unmatchedCandidate: UnpairedSample[]; truncated: boolean;
  pairs: { firstTimeMs: number; candidateTimeMs: number; beatLabel?: string }[];
  changedLayerIds: string[]; cameraChanged: boolean; comparedFiles?: number; differingFiles?: number;
};
type ObservationSourceFile = { requestedPath: string; path: string; stat: BigIntStats };
type StillSourcePin = Pick<ExportPreparationMediaManifestEntry, 'assetId' | 'sourceRelativePath' | 'mimeType' | 'sha256' | 'byteLength'>;
type StageFreezeLease = { snapshotId: string; epoch: string; scopeKey: string; manifest: readonly ExportPreparationMediaManifestEntry[]; bytes: number };
type StageFreeze = { candidateId: string; leases: Map<string, StageFreezeLease>; media: FrozenObservationMedia; budget: number;
  invalidate(reason: string): void };

type SoundtrackSourcePin = Pick<ExportPreparationMediaManifestEntry, 'assetId' | 'sourceRelativePath' | 'mimeType' | 'sha256' | 'byteLength'> & {
  verifiedFile?: ObservationSourceFile;
};
type Soundtrack = { owner: Job; path: string; identity?: string; sources: SoundtrackSourcePin[]; soundLevelEvidence?: RehearsalSoundLevelEvidence };
type PublishedPicture = { owner: Job; path: string; reference?: true };
type SoundtrackStage = {
  candidateId: string; stage: 'opening' | 'full'; outcome: 'mixed' | 'reused' | 'unavailable';
  sourceVerifyMs?: number; preparationMs?: number; audioWorkMs?: number; sourcePreparationMs?: number; mixMs?: number;
  pcmVerifyMs?: number; filePublishMs?: number;
};

type FlatSilhouette = {
  requestSignature: string;
  nativeWindow?: true;
  probe: NonNullable<ObservationCommand['silhouetteProbe']>;
  times: number[];
  fps: number;
  plan: NonNullable<ReturnType<typeof planFlatSilhouette>>;
  samples?: Map<number, ReturnType<typeof measureSilhouetteAlpha>>;
};

type Batch = {
  silhouette?: FlatSilhouette;
  followMethod?: RehearsalFollowMethod;
  methodTrial?: true;
  mode: 'same-time' | 'independent-beats' | 'continuous';
  fps?: number;
  editorialSequenceId?: string;
  projectTimeline?: true;
  editorialReview?: EditorialReviewClue;
  editorialSupport?: EditorialRangeSupport;
  playback?: { owner: Job; path: string; audible: ReadonlyMap<string, Soundtrack>; pictures: readonly PublishedPicture[] };
  frozenRequest?: string;
  sharedKey?: string;
  consumers?: Set<string>;
  progress?: {
    admittedAt: number;
    projectionBuilds: number;
    projectionReuses: number;
    queuedMs?: number; projectionMs?: number; pictureWorkMs?: number; publicationMs?: number; visualProofMs?: number;
    pictureFreezeMs?: number; pictureCaptureMs?: number; pictureVerifyMs?: number;
    pictureStages?: { candidateId: string; stage: 'target' | 'priority' | 'prefix' | 'intermediate' | 'remainder';
      requestedFrames: number; keyFramesChecked: number; proofMs?: number; freezeMs?: number; captureMs?: number; verifyMs?: number;
      frozenBuilds?: number; frozenReuses?: number }[];
    sourceSelectionMs?: number;
    soundtrackStages?: SoundtrackStage[];
    firstReadableFrameMs?: number;
    targetReadableMs?: number;
    openingPicturesReadableMs?: number;
    openingSoundReadyMs?: number;
    lanes?: { candidateId: string; targetPngReadableMs?: number;
      openingSoundReadyMs?: number; openingSound?: 'verified-waveform' | 'explicit-silent' | 'unavailable' }[];
    prioritiesReadableMs?: number;
    firstPlayableMs?: number;
    firstAudiblePlayableMs?: number;
    fullReadyMs?: number;
    reopenedAtMs?: number;
    settledMs?: number;
  };
  openedCompleted?: true;
  reusableRenderScope?: string;
  reusableVariants?: Map<string, string>;
  reusableNativeChanges?: Map<string, string>;
  cutFrameKeys?: Map<string, Map<number, string>>;
  cutPoseKeys?: Map<string, Map<number, string>>;
  flatScope?: string;
  flatLanes?: Map<string, FlatShotProof | null>;
  motionScope?: string;
  motionCandidateId?: string;
  borrowedFlatEpoch?: string;
  borrowedFramesInvalidated?: boolean;
  crossRevisionReuse?: { status: 'checking' | 'verified' | 'fresh' | 'invalidated';
    reason?: 'shot-or-source-frame-changed' | 'original-media-not-verified' | 'renderer-epoch-not-verified' };
  motionReuse?: { status: 'checking' | 'verified' | 'fresh' | 'invalidated';
    reason?: 'no-equivalent-frames' | 'original-media-not-verified' | 'renderer-epoch-not-verified' };
  borrowedJobs?: Set<Job>;
  invalidated?: true;
  snapshotDirty: boolean;
  continuousFrames?: number[];
  priorityFrames?: number[];
  foregroundTarget?: true;
  beatWindow?: BeatWindowPlan;
  beatLanes?: Map<string, BeatLane>;
  beatPrefixFailure?: 'frames-missing' | 'sound-unavailable' | 'publication-failed';
  beatUsesFullContext?: true;
  picturePairs?: Awaited<ReturnType<typeof captureRehearsalPixelPairs>>;
  pairRequest?: ObserveRehearsalAction;
  audit?: { rules: RehearsalObservationAudit; shotId: string };
  occlusionFullOutput?: true;
  alignment?: { referenceId: string; layerId: string };
  prefixPlayback?: { owner: Job; path: string; frames: number[]; soundtracks: Soundtrack[]; silentPath?: string;
    candidates: Parameters<typeof comparisonHtml>[2]; variants: Map<string, string>; targetLocal?: true };
  revokedTargetPreviews?: Set<string>;
  targetPreviewWakeups?: Map<string, Set<() => void>>;
  intermediatePlayback?: Promise<number>;
  progressiveAudio?: true;
  referenceFiles?: { owner: Job; files: Set<string> };
  reference?: { real: { frame: number; sourceTimeMs: number }[]; aligned: { frame: number; sourceTimeMs: number; deltaMs: number }[] };
  continuousRows?: Map<string, { characterId?: string; contacts?: FootContactObservation[]; jobs: Job[]; regions: (ExportObservationRegion | null)[];
    borrowedFrames?: Map<number, Job>; peerFrames?: Map<number, { frame: ObservedFrame; job: Job }>; soundtrack?: Soundtrack; prefixSoundtrack?: Soundtrack; intermediateSoundtrack?: Soundtrack;
    editorialPosition?: ReturnType<typeof editorialReviewPosition>;
    editorialDeformation?: ReturnType<typeof editorialDeformationAudit>;
    editorialMissMediaReady?: boolean;
    editorialContinuity?: ReturnType<typeof editorialContinuityEvidence>;
    editorialTechniqueSamples?: ReturnType<typeof editorialTechniqueSamples>;
    audioError?: string; prefixAudioError?: string; targetSoundReady?: true; auditAudio?: AuditAudioClock; finalShotFrame?: number; noteSources?: Set<string>; performanceReview?: RehearsalPerformanceReview }>;
  soundtrackCancellation?: AbortController;
  independentSoundtrackLeases?: Soundtrack[];

  sheet?: { owner: Job; contactSheetPath: string; manifestPath: string }; sheetError?: string;
  id: string; signature: string; revision: number; scope: { root: string; session: ObservationCommand['session']; setId: string; shotId: string };
  replacesJobId?: string; replacedByJobId?: string; status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  assessment: { id: string; version: number; label: string; job?: Job; error?: string; diffFromFirst?: Difference }[];
  cancelling: boolean; completion?: Promise<void>; expiry?: ReturnType<typeof setTimeout>;
  screeningSettlement?: 'settling' | 'durable' | 'outcome-unknown';
  screeningCancelledBeforeStart?: true;
  screeningProof?: { assets: readonly Asset[]; fps: number; settle?: SettleScreening };
  frozenMedia: FrozenObservationMedia; cancelPreparation?: (id: string) => void;
};

type ScreeningEvidenceScope = { root: string; session: ObservationCommand['session']; setId: string;
  shotId: string; revision: number; receiptId: string; frameIndexes: readonly number[]; continuous: boolean; observationScope?: string;
  candidateVersions: readonly { id: string; version: number }[];
  pin: readonly { assetId: string; sha256?: string }[] };
type ScreeningTerminal = Exclude<Batch['status'], 'running'>;
// Main supplies an already reserved durable claim. The callback can ask the
// native owner to read this terminal job's actual owned artifacts, even before
// we publish terminal status to the UI or resolve the lifecycle join.
export type ReadScreeningEvidence = (scope: ScreeningEvidenceScope) => Promise<ScreeningObservationTerminalProof | undefined>;
type SettleScreening = (read: ReadScreeningEvidence) => Promise<boolean>;

const OBSERVATION_IMAGE_BUDGET = 8 * 1024 * 1024;
// The round scheduler holds at most one validated changed Shot per lane.
const OBSERVATION_PROJECTION_BUDGET = 1024 * 1024;
/** An explicit batch is one observation snapshot. Approved source bytes are
 * frozen on first use and shared only until this batch settles. */
class FrozenObservationMedia implements ExportPreparationMediaReader {
  private readonly cache = new Map<string, Awaited<ReturnType<ExportPreparationMediaReader['read']>>>();
  private bytes = 0;
  hits = 0;
  private fingerprints?: Map<string, string>;
  private readonly sourceFiles = new Map<string, { digest: string; file: ObservationSourceFile; still?: boolean }>();
  private readonly borrowedStillSources = new Map<string, StillSourcePin>();
  private pendingReads = 0;
  private changedStillSource = false;

  // A new subscriber must not inherit an old frozen file after an external
  // edit, including a retargeted link. Uncertain inputs get their own batch.
  canAttach(): boolean {
    if (this.pendingReads || !this.fingerprints || this.changedStillSource) return false;
    for (const [key, digest] of this.fingerprints) {
      const proof = this.sourceFiles.get(key);
      if (!proof || proof.digest !== digest) return false;
      try {
        const current = realpathSync.native(proof.file.requestedPath);
        if (current !== proof.file.path || !sameFileIdentity(localStat(current), proof.file.stat)) return false;
      } catch { return false; }
    }
    return true;
  }
  private retry = false;

  constructor(private readonly source: ExportPreparationMediaReader, private readonly budgetBytes: number, continuous = false,
    private readonly trackStillFiles = false) {
    if (continuous) this.fingerprints = new Map();
  }

  matchFrozenSource(previous: FrozenObservationMedia) {
    this.fingerprints = new Map(previous.fingerprints);
    this.retry = true;
  }

  async verifyFrozenImages(root: string, project: Project, assets: readonly Asset[], previous: FrozenObservationMedia) {
    if (!assets.length || assets.length > 12 || assets.some(asset => asset.kind !== 'image')) return false;
    let remaining = this.budgetBytes;
    for (const asset of assets) {
      const mimeType = asset.mimeType;
      if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') return false;
      const key = this.key(root, asset);
      const digest = previous.fingerprints?.get(key);
      if (!digest) return false;
      // A settled comparison need not keep pixels resident. Its verified
      // static-image receipt can be rechecked against the live project path.
      // Never establish stillness from the filename or the digest alone.
      const pin = this.sourceFiles.get(key) ?? previous.sourceFiles.get(key);
      if (this.trackStillFiles && pin?.still && pin.digest === digest && asset.sha256 === digest &&
          (!this.fingerprints?.has(key) || this.fingerprints.get(key) === digest)) {
        const byteLength = Number(pin.file.stat.size);
        if (byteLength > remaining) return false;
        this.sourceFiles.set(key, pin);
        const state = await this.verifyStillSources(root, project, [{ assetId: asset.id,
          sourceRelativePath: asset.relativePath, mimeType, sha256: digest, byteLength }]);
        if (state === 'changed') this.changedStillSource = true;
        if (state !== 'verified') return false;
        this.fingerprints?.set(key, digest);
        remaining -= byteLength;
        this.hits++;
        continue;
      }
      if (await this.getByteLength(root, asset) > remaining) return false;
      const loaded = await this.read(root, project, asset);
      remaining -= loaded.bytes.byteLength;
      if (remaining < 0 || this.fingerprints?.get(key) !== digest ||
          loaded.mimeType !== mimeType || !isStillImageBytes(mimeType, loaded.bytes)) return false;
      if (this.trackStillFiles) {
        // A frozen resident read proves the old bytes, not the live source
        // path. The zero-capture warm path must use the same identity guard.
        const proof = await this.verifyStillSources(root, project, [{ assetId: asset.id,
          sourceRelativePath: asset.relativePath, mimeType, sha256: digest, byteLength: loaded.bytes.byteLength }]);
        if (proof === 'changed') this.changedStillSource = true;
        if (proof !== 'verified') return false;
      }
    }
    return true;
  }

  matchesScreeningPin(root: string, assets: readonly Asset[], pin: readonly { assetId: string; sha256?: string }[]) {
    if (!this.fingerprints || pin.length && !this.fingerprints.size) return false;
    const expected = new Map(assets.flatMap(asset => {
      const digest = pin.find(row => row.assetId === asset.id)?.sha256;
      return digest ? [[this.key(root, asset), digest] as const] : [];
    }));
    return [...this.fingerprints].every(([key, digest]) => expected.get(key) === digest);
  }

  capturedImages(root: string, project: Project) {
    const assets = project.assets.filter(asset => this.fingerprints?.has(this.key(root, asset)));
    return assets.length === this.fingerprints?.size && assets.every(asset => asset.kind === 'image') ? assets : [];
  }

  private key(root: string, asset: Asset) {
    return JSON.stringify([root, asset.id, asset.relativePath, asset.sha256, asset.mimeType]);
  }

  getByteLength(root: string, asset: Asset): Promise<number> {
    const cached = this.cache.get(this.key(root, asset));
    return cached ? Promise.resolve(cached.bytes.byteLength) : this.source.getByteLength(root, asset);
  }

  async read(root: string, project: Project, asset: Asset) {
    this.pendingReads++;
    try { return await this.readFrozen(root, project, asset); }
    finally { this.pendingReads--; }
  }

  private async readFrozen(root: string, project: Project, asset: Asset) {
    const key = this.key(root, asset);
    const cached = this.cache.get(key);
    if (cached) {
      this.hits++;
      return { ...cached, bytes: Uint8Array.from(cached.bytes) };
    }
    // Bind the cheap source identity to a real verified read. A changed
    // or unresolvable path is not evidence even if the frozen bytes are valid.
    const trackFile = asset.kind === 'audio' || (this.trackStillFiles && asset.kind === 'image');
    const before = trackFile && this.fingerprints ? await observationSourceFile(root, asset.relativePath) : undefined;
    const loaded = await this.source.read(root, project, asset);
    if (this.fingerprints) {
      const prior = this.fingerprints.get(key);
      const digest = createHash('sha256').update(loaded.bytes).digest('hex');
      if ((prior && prior !== digest) || (this.retry && !prior && !asset.sha256)) {
        throw new Error('The observation media cannot be verified against the original capture.');
      }
      this.fingerprints.set(key, digest);
      if (trackFile) {
        const after = before && await observationSourceFile(root, asset.relativePath);
        if (before && after && before.path === after.path && sameFileIdentity(after.stat, before.stat) &&
            after.stat.size === BigInt(loaded.bytes.byteLength)) {
          this.sourceFiles.set(key, { digest, file: after,
            still: asset.kind === 'image' && loaded.mimeType === asset.mimeType && isStillImageBytes(loaded.mimeType, loaded.bytes) });
        } else this.sourceFiles.delete(key);
      }
    }
    if (asset.kind === 'image' && this.bytes + loaded.bytes.byteLength <= this.budgetBytes) {
      this.cache.set(key, { ...loaded, bytes: Uint8Array.from(loaded.bytes) });
      this.bytes += loaded.bytes.byteLength;
    }
    return loaded;
  }

  /** Only the private, resident still-image loan uses this proof. Unchanged
   * file identities need no second source read; a changed identity must
   * reproduce the originally verified bytes, not just the declared filename. */
  async verifyStillSources(root: string, project: Project, manifest: readonly StillSourcePin[], knownBorrowed = false) {
    for (const entry of manifest) {
      const asset = project.assets.find(row => row.id === entry.assetId && row.kind === 'image' &&
        row.relativePath === entry.sourceRelativePath && row.sha256 === entry.sha256 && row.mimeType === entry.mimeType);
      const key = JSON.stringify([root, entry.assetId, entry.sourceRelativePath, entry.sha256, entry.mimeType]);
      const proof = this.sourceFiles.get(key);
      if ((!asset && !knownBorrowed) || !proof || proof.digest !== entry.sha256) return 'unavailable';
      const current = await observationSourceFile(root, entry.sourceRelativePath);
      if (!current || current.stat.size !== BigInt(entry.byteLength)) return 'changed';
      if (current.path === proof.file.path && sameFileIdentity(current.stat, proof.file.stat)) continue;
      // A candidate-only asset may not exist in the baseline catalogue.
      // Its prior proof can certify an unchanged file identity, but a
      // changed identity requires an exact validated declaration to read.
      if (!asset) return 'changed';
      try {
        const actual = await this.source.read(root, project, asset);
        const after = await observationSourceFile(root, asset.relativePath);
        if (!after || current.path !== after.path || !sameFileIdentity(after.stat, current.stat) ||
            actual.bytes.byteLength !== entry.byteLength || actual.mimeType !== entry.mimeType ||
            createHash('sha256').update(actual.bytes).digest('hex') !== entry.sha256) return 'changed';
        this.sourceFiles.set(key, { ...proof, file: after });
      } catch { return 'changed'; }
    }
    return 'verified';
  }

  rememberBorrowedStillSources(root: string, assets: Iterable<Asset>) {
    if (!this.trackStillFiles) return;
    for (const asset of assets) {
      const key = this.key(root, asset);
      const proof = this.sourceFiles.get(key);
      if (asset.kind === 'image' && (asset.mimeType === 'image/png' || asset.mimeType === 'image/jpeg') &&
          asset.sha256 && proof?.digest === asset.sha256) {
        this.borrowedStillSources.set(key, { assetId: asset.id, sourceRelativePath: asset.relativePath,
          mimeType: asset.mimeType, sha256: asset.sha256, byteLength: Number(proof.file.stat.size) });
      }
    }
  }

  async validateBorrowedStillSources(root: string, project: Project) {
    return !this.changedStillSource &&
      await this.verifyStillSources(root, project, [...this.borrowedStillSources.values()], true) === 'verified';
  }

  soundtrackSources(root: string, project: Project, manifest: readonly ExportPreparationMediaManifestEntry[]): SoundtrackSourcePin[] {
    return manifest.filter(row => row.kind === 'audio').map(({ assetId, sourceRelativePath, mimeType, sha256, byteLength }) => {
      const asset = project.assets.find(row => row.id === assetId && row.kind === 'audio');
      const proof = asset && this.sourceFiles.get(this.key(root, asset));
      return { assetId, sourceRelativePath, mimeType, sha256, byteLength,
        ...(proof?.digest === sha256 && { verifiedFile: proof.file }) };
    });
  }

  clear(keepStillReceipts = false, keepSourceReceipts = false) {
    this.cache.clear();
    if (!keepSourceReceipts && keepStillReceipts) {
      for (const [key, proof] of this.sourceFiles) if (!proof.still) this.sourceFiles.delete(key);
    } else if (!keepSourceReceipts) this.sourceFiles.clear();
    this.borrowedStillSources.clear();
    this.bytes = 0;
  }
}

function renderSettingsFor(output: ObservationCommand['output']): ExportOutputConfiguration {
  return { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: output?.width ?? DEFAULT_OBSERVATION_OUTPUT_SIZE.width, height: output?.height ?? DEFAULT_OBSERVATION_OUTPUT_SIZE.height,
    fit: output?.fit ?? 'fit', transparent: output?.transparent ?? false, audio: false };
}

const BATCH_OBSERVATION_PIXELS = 32 * 1024 * 1024 * MAX_OBSERVATION_SAMPLES;

/** Read-only native admission checks for the bounded screening subset, before
 * Main reserves a durable picture budget. No candidate projection/render. */
export function screeningObservationPreflight(action: ObserveRehearsalAction, project: Project, candidateCount: number) {
  const shot = project.shots.find(row => row.id === action.shotId);
  if (!shot) return 'The requested Shot is not in this Project revision.';
  let times: number[];
  if (action.samples?.kind === 'frames') {
    if (new Set(action.samples.frameIndexes).size !== action.samples.frameIndexes.length)
      return 'Observation frame indexes must be unique.';
    try { times = observationTimes(action.samples, shot.durationMs, project.fps); }
    catch (error) { return (error as Error).message; }
  } else if (action.continuous) {
    const { startFrame, endFrame } = action.continuous;
    const count = endFrame - startFrame + 1;
    if (count < 1 || count > 2 * MAX_OBSERVATION_SAMPLES) return 'Continuous frames must lie inside the baseline Shot.';
    times = Array.from({ length: count }, (_, i) => frameTimeMs(startFrame + i, project.fps));
    if (times.some(time => !Number.isSafeInteger(time) || time < 0 || time >= shot.durationMs))
      return 'Continuous frames must lie inside the baseline Shot.';
  } else return 'Select explicit Shot observation frames.';
  const output = renderSettingsFor(action.output);
  if (output.width * output.height * times.length * candidateCount > BATCH_OBSERVATION_PIXELS)
    return 'The batch exceeds the observation pixel budget; reduce output size or samples.';
  return undefined;
}

const imageDigestUrls = (assets: readonly Asset[]) =>
  Object.fromEntries(assets.map(({ id, sha256 }) => [id, sha256!]));

function sameSnapshot<T extends SnapshotIdentity>(current: T | null, original: Snapshot): current is T {
  return current?.project.id === original.project.id && current.openInstanceId === original.openInstanceId &&
    current.revision === original.revision && current.dirty === original.dirty;
}

function sameFileIdentity(current: BigIntStats | null, original: BigIntStats): boolean {
  return Boolean(current?.isFile() && current.dev === original.dev && current.ino === original.ino &&
    current.ctimeNs === original.ctimeNs && current.mtimeNs === original.mtimeNs && current.size === original.size);
}

/** The source path comes only from the trusted frozen asset manifest. */
async function observationSourceFile(root: string, relativePath: string): Promise<ObservationSourceFile | undefined> {
  try {
    const source = await resolveProjectAssetPath(root, relativePath);
    const stat = source ? localStat(source) : null;
    if (source && stat?.isFile()) return { requestedPath: path.resolve(root, relativePath), path: source, stat };
  } catch { /* unverified source */ }
}

async function storyboardBasis(root: string, project: Project, shot: Shot,
  cmd: Pick<ObservationCommand, 'output' | 'cameraMode' | 'region'>, jobId: string,
  sources: Map<string, ObservationSourceFile | undefined>) {
  const media = new Set<string>();
  const inputs = captureStoryboardInputs(project, shot, asset => media.add(asset.relativePath));
  for (const file of media) if (!sources.has(file)) sources.set(file, await observationSourceFile(root, file));
  const witnesses = [];
  let missing = false, unverified = false;
  for (const file of media) {
    const stat = sources.get(file)?.stat;
    if (stat) {
      witnesses.push([stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].map(String));
      continue;
    }
    const leaf = await resolveMissingProjectAssetWatchPath(root, file);
    const absent = leaf && await lstat(leaf).then(() => false, error => error?.code === 'ENOENT');
    if (!absent) unverified = true;
    missing = true;
    witnesses.push(['missing', file]);
  }
  // A director may protect this exact missing expression across thumbnail sizes.
  // A missing file never permits picture/verdict reuse, even with a stable exception.
  const scope = JSON.stringify([project.id, missing ? 'missing-source' : cmd.output, cmd.cameraMode ?? 'static', cmd.region,
    witnesses, unverified ? jobId : null]);
  return { scope, inputs, missing, unverified };
}

export async function faceRepairHasException(root: string, project: Project,
  focus: Pick<FaceRepairScope, 'shotId' | 'layerId'>, fingerprint?: string) {
  const shot = project.shots.find(row => row.id === focus.shotId);
  if (!shot) return true;
  const source = shot.layers.find(layer => layer.id === focus.layerId)?.source;
  const targets = (project.storyboardExceptions ?? []).flatMap(item => {
    if (item.scope === 'series' && item.seriesId !== project.seriesTemplate?.spec.seriesId) return [];
    if (item.scope === 'character' && (source?.kind !== 'character' || source.characterId !== item.characterId)) return [];
    return item.targets.filter(row => row.shotId === shot.id);
  });
  if (!targets.length) return false;
  if (!fingerprint) {
    // Recheck against the formal storyboard.repair observation, never a caller-supplied digest.
    const basis = await storyboardBasis(root, project, shot, {}, randomUUID(), new Map());
    if (basis.unverified) return true;
    fingerprint = storyboardInputFingerprint(project, basis.scope, basis.inputs);
  }
  return targets.some(row => row.inputFingerprint === fingerprint);
}

function sameDirectoryIdentity(current: BigIntStats | null, original: BigIntStats): boolean {
  return Boolean(current?.isDirectory() && current.dev === original.dev && current.ino === original.ino);
}

function localStat(file: string): BigIntStats | null {
  try { return lstatSync(file, { bigint: true }); }
  catch { return null; }
}

/** Recheck each directory once per delivery, then only its requested files. */
function verifiedFrameReader(job: Job | undefined): (file: string | null) => string | null {
  const owned = job?.status === 'completed' ? job.owned : undefined;
  if (!owned || !job?.parent || !job.parentIdentity || path.dirname(owned.directory) !== job.parent ||
      !sameDirectoryIdentity(localStat(job.parent), job.parentIdentity) ||
      !sameDirectoryIdentity(localStat(owned.directory), owned.identity)) return () => null;
  return file => {
    if (!file || path.dirname(file) !== owned.directory) return null;
    const original = owned.files.get(file);
    return original && sameFileIdentity(localStat(file), original) ? file : null;
  };
}

/** Only app-allocated local paths are examined, with at most twelve samples per side. */
function retainedComparison(job: Job, prior: Job | undefined, currentPaths: ReadonlyMap<string, string | null>) {
  const comparison = job.comparison;
  if (!comparison) return undefined;
  const { snapshotId, frames, ...summary } = comparison;
  const priorRetained = prior?.status === 'completed' && prior.snapshotId === snapshotId;
  const readBefore = verifiedFrameReader(priorRetained ? prior : undefined);
  return { ...summary, priorRetained, frames: frames.map(frame => ({
    ...frame, beforePath: readBefore(frame.beforePath), afterPath: currentPaths.get(frame.afterPath) ?? null,
  })) };
}

/** Scan exact published source paths using their existing file owners. A
 * warm viewer checks the whole proof on replay, then at most 64 unique paths
 * per lifetime poll. Short ranges are checked in one poll. */
function publishedPictureProof(initial: readonly PublishedPicture[]) {
  const pictures: PublishedPicture[] = [];
  const paths = new Set<string>();
  const add = (next: readonly PublishedPicture[]) => {
    for (const picture of next) if (!paths.has(picture.path)) {
      pictures.push(picture);
      paths.add(picture.path);
    }
  };
  add(initial);
  let cursor = 0, lost = false;
  const check = (start: number, count: number) => {
    if (lost) return false;
    const readers = new Map<Job, ReturnType<typeof verifiedFrameReader>>();
    for (let i = 0; i < count; i++) {
      const picture = pictures[(start + i) % pictures.length]!;
      let reader = readers.get(picture.owner);
      if (!reader) {
        reader = verifiedFrameReader(picture.owner);
        readers.set(picture.owner, reader);
      }
      if (!reader(picture.path)) { lost = true; return false; }
    }
    return true;
  };
  return {
    add,
    all: () => check(0, pictures.length),
    live: () => {
      if (!pictures.length) return true;
      const count = Math.min(64, pictures.length);
      const valid = check(cursor, count);
      cursor = (cursor + count) % pictures.length;
      return valid;
    },
  };
}

function checkedFramePaths(job: Job) {
  const verify = verifiedFrameReader(job);
  return new Map(job.frames?.map(frame => [frame.path, verify(frame.path)]));
}

/** App-managed temporary frames. Never follow or delete replacements in the returned folder. */
async function clearObservation(job: Job, partial?: ReadonlySet<string>, keepParent = false): Promise<void> {
  if (!job.parent || !job.parentIdentity ||
      !sameDirectoryIdentity(await lstat(job.parent, { bigint: true }).catch(() => null), job.parentIdentity)) return;
  const owned = job.owned;
  if (owned) {
    const dir = await lstat(owned.directory, { bigint: true }).catch(() => null);
    if (path.dirname(owned.directory) !== job.parent || !sameDirectoryIdentity(dir, owned.identity)) return;
    for (const [file, original] of owned.files) {
      if (partial && !partial.has(file)) continue;
      const current = await lstat(file, { bigint: true }).catch(() => null);
      if (path.dirname(file) === owned.directory && sameFileIdentity(current, original)) {
        await unlink(file).catch(() => undefined);
      }
    }
    if (partial) return;
    await rmdir(owned.directory).catch(() => undefined);
  }
  if (job.parent && !keepParent) await rmdir(job.parent).catch(() => undefined);
}

/** A short CLI receipt around the existing trusted frozen export and formal hidden PNG pipeline. */
export function createDesktopFrameObservationJobs(exporter: RendererOwner, getSnapshot: GetSnapshot, tempDirectory = tmpdir(),
  canLeaseRenderer = () => true, waitForRenderer?: (signal: AbortSignal, priority: ForegroundRenderPriority) => Promise<(() => void) | void>,
  beginBoundedRendererReuse?: () => (() => void) & { touch?(): void },
  readReferenceImage?: AssetCanvasImageService['readFromValidatedProject'],
  readVisualEpoch?: () => string | undefined,
  getIdentity: (root: string) => SnapshotIdentity | null = getSnapshot,
  onCaptureActivity?: (active: boolean) => void) {
  const mediaReader = new MainProjectAssetReader();
  const jobs = new Map<string, Job>();
  const batches = new Map<string, Batch>();
  // Public handles do not own native jobs or files. A shared batch survives
  // cancellation of its original handle just as it survives any later joiner.
  const consumers = new Map<string, { batch: Batch; signature: string; cancelled?: true }>();
  const accessibleBatch = (id: string) => {
    const consumer = consumers.get(id);
    return consumer ? consumer.cancelled ? undefined : consumer.batch : batches.get(id);
  };
  let active: Job | undefined;
  let activeBatch: Batch | undefined;
  type RenderRequest = Job | Batch;
  const waiting = new Map<RenderRequest, { start: () => Promise<void>; resolve: () => void }>();
  let rendering = false;
  let disposed = false;
  let priorityOvertakes = 0;
  let lendingForeground = false;

  const agentAwaited = (job: Job) => job.count === 1 || job.foregroundFrames === true;

  // Only classify actual hidden-renderer consumers here. Stage interactions
  // and geometry already use the visible editor/CPU, not this capture queue.
  function renderPriority(request: RenderRequest): number {
    if ('assessment' in request) {
      if (request.priorityFrames?.length) return 0; // explicit key frames
      return request.continuousFrames ? 2 : 3; // playback, batch analysis
    }
    return agentAwaited(request) ? 1 : 3; // Explicit small frame request vs analysis
  }

  // Existing render queue loans one finished native turn to the oldest
  // foreground request: a small frame request or a target-local comparison
  // (bounded by the normal observation budgets). It must return to the
  // preceding context at the next stage, never recursively lend a turn.
  async function serveWaitingForeground(batch?: Batch) {
    if (disposed || batch?.cancelling || activeBatch !== batch || active || lendingForeground) return;
    const selected = [...waiting.entries()].find(([owner]) => 'assessment' in owner
      ? owner.foregroundTarget : agentAwaited(owner));
    if (!selected) return;
    const [owner, entry] = selected;
    waiting.delete(owner);
    lendingForeground = true;
    activeBatch = undefined;
    try { await entry.start(); }
    catch (error) { console.error('Unexpected observation queue failure:', error); }
    finally {
      entry.resolve();
      lendingForeground = false;
      activeBatch = batch;
      if (disposed && batch) batch.cancelling = true;
    }
  }

  function drainRenderQueue() {
    if (rendering || disposed) return;
    const oldest = waiting.entries().next();
    if (oldest.done) { priorityOvertakes = 0; return; }
    let selected = oldest.value;
    // Only promote a batch at a safe dispatch boundary. Limit consecutive
    // promotions so repeated urgent requests cannot starve the oldest work.
    if (priorityOvertakes < maxPriorityOvertakes) {
      for (const entry of waiting) {
        if (renderPriority(entry[0]) < renderPriority(selected[0])) selected = entry;
      }
    }
    priorityOvertakes = selected[0] === oldest.value[0] ? 0 : priorityOvertakes + 1;
    const [owner, entry] = selected;
    waiting.delete(owner);
    rendering = true;
    onCaptureActivity?.(true);
    const execute = async () => {
      try { await entry.start(); }
      finally {
        rendering = false;
        entry.resolve();
        drainRenderQueue();
        if (!rendering) onCaptureActivity?.(false);
      }
    };
    void execute().catch(error => {
      console.error('Unexpected observation queue failure:', error);
    });
  }

  function enqueueRender(owner: RenderRequest, start: () => Promise<void>, position = -1): Promise<void> {
    return new Promise(resolve => {
      if (position >= 0 && position < waiting.size) {
        // A validated replacement inherits the old FIFO age. The next
        // dispatch still applies the same bounded priority rule.
        const entries = [...waiting];
        entries.splice(position, 0, [owner, { start, resolve }]);
        waiting.clear();
        for (const [request, entry] of entries) waiting.set(request, entry);
      } else waiting.set(owner, { start, resolve });
      drainRenderQueue();
    });
  }

  function cancelWaiting(owner: RenderRequest): boolean {
    const queued = waiting.get(owner);
    if (!queued) return false;
    waiting.delete(owner);
    owner.cancelling = true;
    if ('assessment' in owner) invalidateStaleContinuous(owner);
    if ('assessment' in owner && owner.screeningProof?.settle) {
      // Only removal from the native waiting map proves this request never
      // started. Keep the original owner alive until the reserved claim is
      // durably released by its original callback; do not synthesize PNGs.
      owner.screeningCancelledBeforeStart = true;
      owner.screeningSettlement = 'settling';
      const settle = owner.screeningProof.settle;
      void (async () => {
        try {
          owner.screeningSettlement = await settle(scope => readScreeningEvidence(owner, owner.id, scope, 'cancelled'))
            ? 'durable' : 'outcome-unknown';
        } catch { owner.screeningSettlement = 'outcome-unknown'; }
        owner.status = 'cancelled';
        if (owner.progress) owner.progress.settledMs = Math.round(performance.now() - owner.progress.admittedAt);
        owner.frozenMedia.clear();
        owner.expiry = setTimeout(() => retireBatch(owner), retentionMs);
        owner.expiry.unref();
        queued.resolve();
      })();
      return true;
    }
    owner.status = 'cancelled';
    if ('assessment' in owner) {
      if (owner.progress) owner.progress.settledMs = Math.round(performance.now() - owner.progress.admittedAt);
      owner.frozenMedia.clear();
      owner.expiry = setTimeout(() => retireBatch(owner), retentionMs);
    } else {
      delete owner.saved;
      owner.expiry = setTimeout(() => retire(owner), retentionMs);
    }
    owner.expiry.unref();
    queued.resolve();
    return true;
  }

  function makePreparation(residentBudget: number, reader?: ExportPreparationMediaReader,
    soundtrackScope?: { root: string; baseline: Snapshot; project: Project }, preserveEditorialRangeForObservation?: true) {
    return new ExportPreparationService({
      preserveEditorialRangeForObservation,
      fileStore: new NodeExportPreparationFileStore(undefined, residentBudget),
      mediaReader: reader ?? mediaReader,
      getCurrentProjectSnapshot: root => {
        const snapshot = active?.saved && root === active.saved.root ? active.saved.snapshot : getSnapshot(root);
        if (!snapshot) return null;
        if (soundtrackScope) {
          if (root !== soundtrackScope.root || !sameSnapshot(snapshot, soundtrackScope.baseline)) return null;
          return { ...snapshot, project: soundtrackScope.project, openInstanceId: snapshot.openInstanceId ?? null };
        }
        if (active?.rehearsal) {
          // The candidate is a read-only substitution for one detached
          // render, never the project's tracked/durable snapshot.
          if (!sameSnapshot(snapshot, active.rehearsal.baseline)) return null;
          return { ...snapshot, project: active.rehearsal.project, openInstanceId: snapshot.openInstanceId ?? null };
        }
        return { ...snapshot, openInstanceId: snapshot.openInstanceId ?? null };
      },
    });
  }
  // Independent of ordinary export selections. The batch splits the same
  // resident-image budget between shared source bytes and per-render staging.
  const preparation = makePreparation(OBSERVATION_IMAGE_BUDGET, {
    getByteLength: (root, asset) => mediaReader.getByteLength(root, asset),
    read: (root, project, asset) => (active?.ordinaryMedia ?? mediaReader).read(root, project, asset),
  });
  // Only the most recent ordinary capture can seed another observation. Never
  // share paths or publication rights with another job or a formal export.
  let recent: { owner: Job; key: string; dirty: boolean; project: WeakRef<Project>; direct: boolean; localShot: boolean; input?: FrozenExportInput;
    freeze: StageFreeze; png: ExportVisualCache; epoch: string; completedAt: number } | undefined;
  let prepared: { owner: Job; snapshot: Snapshot; compare: OffsetComparison; time: number; controller: AbortController;
    png: Promise<Uint8Array | undefined> } | undefined;
  function discardPreparedFrame() {
    const prior = prepared;
    prepared = undefined;
    prior?.controller.abort();
    return prior?.png.then(() => undefined);
  }
  function releaseRecent() {
    discardPreparedFrame();
    const prior = recent;
    recent = undefined;
    const lease = prior?.freeze.leases.get(prior.freeze.candidateId);
    if (lease) void preparation.finalizeCandidateExport(lease.snapshotId).catch(() => undefined);
  }
  const waitingForTurn = (owner: RenderRequest) => waiting.has(owner) || ('assessment' in owner
    ? activeBatch === owner && Boolean(active?.waitingForRenderer) : Boolean(owner.waitingForRenderer));
  const describe = (job: Job) => {
    if (job.unavailableSilhouette) {
      const { times, fps, includeProtrusion } = job.unavailableSilhouette;
      const frameSamples = times.map(shotTimeMs => ({ shotTimeMs, status: 'unknown' }));
      return {
        jobId: job.id, kind: 'silhouette-observation', status: 'unknown', revision: job.revision, temporary: true, retentionMs,
        reason: job.unavailableSilhouette.reason, measuredSamples: 0,
        ...(includeProtrusion && { protrusionBasis: 'native-pixel-centers', peakAmongMeasuredSamples: null }),
        frameSamples, coverage: summarizeSilhouetteCoverage(frameSamples, fps),
      };
    }
    const nativeId = job.segment?.nativeJobId ?? job.nativeJobId;
    const native = nativeId ? exporter.getJob(nativeId) : null;
    const paths = job.frames ? checkedFramePaths(job) : undefined;
    const frames = paths && job.frames?.map(frame => ({ ...frame, path: paths.get(frame.path) ?? null }));
    const comparison = job.comparison && paths ? retainedComparison(job, jobs.get(job.comparison.jobId), paths) : undefined;
    return {
      jobId: job.id, kind: 'frame-observation', status: job.status,
      phase: job.status !== 'running' ? 'finished' : waitingForTurn(job) ? 'queued' : native?.phase === 'finished' ? 'committing' : native?.phase ?? 'preparing',
      ...(waitingForTurn(job) ? { waitingForRenderer: true } : {}),
      cancelling: job.cancelling && job.status === 'running', projectId: job.projectId,
      ...(job.savedVersion ? { source: 'saved-project', sourceVersion: job.savedVersion }
        : { revision: job.revision, instanceId: job.instanceId }),
      shotId: job.shotId, snapshotId: job.snapshotId,
      nativeJobId: nativeId, totalFrames: job.count,
      completedFrames: job.status === 'completed' ? job.count : (job.segmentOffset ?? 0) + (native?.completedFrames ?? 0),
      ...(!job.geometry && { renderSettings: job.renderSettings }), issues: job.issues, error: job.error, ...mediaWarnings(job),
      ...(native?.exportStats?.captureWork?.raster && { rasterWork: mergeRasterWork([native.exportStats.captureWork]) }),
      ...(job.region ? { captureRegion: { space: 'output-pixels', ...job.region } } : {}),
      ...(job.milestones ? { milestones: job.milestones } : {}),
      diagnostics: native?.diagnostics, deliveryWarnings: native?.deliveryWarnings,
      ...(job.status === 'completed' && {
        ...(job.qa && { qa: job.qa }),
        ...(job.qa?.pendingCount === 0 ? { delivery: 'review-reuse' } :
          job.geometry ? { delivery: 'geometry', geometry: job.geometry } :
            { outputPath: frames?.some(frame => frame.path) ? job.outputPath : undefined, frames }),
        temporary: true, retentionMs, maxReceipts,
        ...(comparison && { comparison }),
      }),
    };
  };
  function invalidateStaleContinuous(batch: Batch) {
    if (batch.invalidated) return true;
    if (!batch.continuousRows || batch.status !== 'running') return false;
    const current = getIdentity(batch.scope.root);
    if (current?.project.id === batch.scope.session.projectId && current.openInstanceId === batch.scope.session.instanceId &&
        current.revision === batch.revision && current.dirty === batch.snapshotDirty) return false;
    batch.invalidated = true;
    batch.sheetError = 'The Project revision or open instance changed; request a fresh rehearsal observation.';
    return true;
  }
  function invalidateFlatReuse(batch: Batch) {
    if (batch.borrowedFramesInvalidated) return true;
    const epoch = batch.borrowedFlatEpoch;
    if (epoch && batch.status === 'running' && (readVisualEpoch?.() !== epoch ||
        [...batch.continuousRows!.values()].some(row => row.jobs.some(job => !batch.borrowedJobs?.has(job) &&
          job.status === 'completed' && job.flatRendererEpoch !== epoch)))) {
      const invalidated = { status: 'invalidated', reason: 'renderer-epoch-not-verified' } as const;
      if (batch.crossRevisionReuse) batch.crossRevisionReuse = invalidated;
      if (batch.motionReuse) batch.motionReuse = invalidated;
      batch.borrowedFramesInvalidated = true;
      return true;
    }
    return batch.crossRevisionReuse?.status === 'invalidated' || batch.motionReuse?.status === 'invalidated';
  }
  const retainedContinuousFrames = (batch: Batch, candidateId: string, onlyFrame?: number | ReadonlySet<number>) => {
    const includeFrame = (frame: number) => onlyFrame === undefined || (typeof onlyFrame === 'number' ? onlyFrame === frame : onlyFrame.has(frame));
    const invalidatedReuse = invalidateFlatReuse(batch);
    const row = invalidateStaleContinuous(batch) ? undefined : batch.continuousRows?.get(candidateId);
    const owned = row?.jobs.flatMap(job => {
      if (batch.borrowedJobs?.has(job) && invalidatedReuse) return [];
      const verify = verifiedFrameReader(job);
      return job.frames?.flatMap(frame => frame.frameIndex !== null && includeFrame(frame.frameIndex) &&
        (!batch.borrowedJobs?.has(job) || row.borrowedFrames?.get(frame.frameIndex) === job) && verify(frame.path)
        ? [[frame.frameIndex, { frame, job }] as const] : []) ?? [];
    }) ?? [];
    const peers = invalidatedReuse ? [] : [...row?.peerFrames ?? []].filter(([index, { frame, job }]) =>
      includeFrame(index) && verifiedFrameReader(job)(frame.path));
    return new Map([...peers, ...owned]);
  };
  const verifiedPlayback = (batch: Batch, retained: ReadonlyMap<string, ReturnType<typeof retainedContinuousFrames>>) => {
    const playback = batch.playback;
    if (!playback || invalidateStaleContinuous(batch) || invalidateFlatReuse(batch)) return;
    // A partial silent lane may have intentionally published null frames.
    // Validate only real published non-null sources, not nonexistent ones.
    const available = new Set([...retained.values()].flatMap(frames =>
      [...frames.values()].map(({ frame }) => frame.path)));
    if (playback.pictures.some(picture => picture.reference
      ? !verifiedFrameReader(picture.owner)(picture.path) : !available.has(picture.path))) return;
    // The immutable HTML already points at these WAVs. Never hand it out
    // again if the corresponding captured picture or sound lost its proof.
    for (const [laneId, sound] of playback.audible) {
      if (retained.get(laneId)?.size !== batch.continuousFrames?.length ||
          !verifiedFrameReader(sound.owner)(sound.path)) return;
    }
    return verifiedFrameReader(playback.owner)(playback.path);
  };
  const verifiedPrefix = (batch: Batch, retained: ReadonlyMap<string, ReturnType<typeof retainedContinuousFrames>>, materialize = true) => {
    const prefix = batch.prefixPlayback;
    if (!prefix || batch.cancelling || invalidateFlatReuse(batch) ||
        batch.assessment.some(row => prefix.frames.some(frame => !retained.get(row.id)?.has(frame)))) return;
    const verify = verifiedFrameReader(prefix.owner);
    const lost = new Set(prefix.soundtracks.filter(track => !verifiedFrameReader(track.owner)(track.path)).map(track => track.path));
    const defaultLaneId = batch.assessment[0]?.id;
    const defaultSound = defaultLaneId ? batch.continuousRows?.get(defaultLaneId)?.prefixSoundtrack : undefined;
    const defaultLaneAudible = Boolean(defaultSound && !lost.has(defaultSound.path) && verifiedFrameReader(defaultSound.owner)(defaultSound.path));
    if (!lost.size) return { file: verify(prefix.path), frames: prefix.frames, audioUnavailable: false, defaultLaneAudible };
    if (prefix.targetLocal) return; // A target-local joint A/V range requires all its frozen lane audio.
    const owned = prefix.owner.owned;
    // The first retained frame owns the directory. A different page may
    // still be usable even when the original HTML is no longer there.
    if (prefix.soundtracks.some(track => !lost.has(track.path)) && owned && verify(prefix.candidates[0]?.frames[0]?.path ?? null)) {
      // Standard status and open can create one immutable page on a new
      // partial loss. Alternate receipt views use retained variants or the
      // existing silent page instead, without writing another file.
      const mask = prefix.candidates.map(row => row.audioPath && lost.has(row.audioPath) ? '1' : '0').join('');
      let page = verify(prefix.variants.get(mask) ?? null);
      if (!page && materialize) {
        const candidates = prefix.candidates.map((row, index) => mask[index] === '1'
          ? { ...row, audioPath: undefined, audioError: '开头同期声失效，当前为静音预览。' } : row);
        const file = path.join(owned.directory, 'continuous-comparison-' + randomUUID() + '.html');
        try {
          const html = comparisonHtml(owned.directory, batch.fps!, candidates, undefined, { endFrame: batch.continuousFrames!.at(-1)! });
          const fd = openSync(file, 'wx');
          try { writeFileSync(fd, html); }
          finally {
            try { owned.files.set(file, fstatSync(fd, { bigint: true })); }
            finally { closeSync(fd); }
          }
          prefix.variants.set(mask, file);
          page = file;
        } catch { /* The prebuilt silent page is still safe. */ }
      }
      const file = page && verify(page);
      if (file) return { file, frames: prefix.frames, audioUnavailable: false, defaultLaneAudible };
    }
    return { file: verify(prefix.silentPath ?? null), frames: prefix.frames, audioUnavailable: true, defaultLaneAudible: false };
  };
  type RetainedContinuousFrames = ReturnType<typeof retainedContinuousFrames>;
  // One retention check for GUI status and the bounded Agent audit summary.
  // Exact candidate capture identity already belongs to the frozen lane.
  const retainedEditorialSeam = (batch: Batch, candidateId: string, available: RetainedContinuousFrames) => {
    const seam = batch.continuousRows?.get(candidateId)?.editorialContinuity;
    if (!seam || seam.status === 'unavailable') return seam;
    const valid = [seam.left, seam.right].every(sample => {
      if (!sample) return false;
      const retained = available.get(sample.frame)?.frame;
      return retained?.editorial && retained.editorial.shotId === sample.shotId &&
        retained.editorial.occurrenceId === sample.occurrenceId && retained.editorial.timeMs === sample.timeMs &&
        retained.shotTimeMs === sample.sourceTimeMs;
    });
    return valid ? seam : { status: 'unavailable' as const, evidence: seam.evidence, leftFrame: seam.leftFrame,
      rightFrame: seam.rightFrame, tolerancePx: seam.tolerancePx, reason: '两侧原生画格尚未完整保留。' };
  };
  const retainedEditorialTechnique = (batch: Batch, technique: NonNullable<ReturnType<typeof editorialReviewPosition>>['technique'], available: RetainedContinuousFrames) => {
    const value=technique?.deformation;
    if (!value) return technique;
    const valid=[[value.beforeFrame,value.beforeSourceMs],[value.afterFrame,value.afterSourceMs]].every(([frame,source])=>{
      const retained=available.get(frame!)?.frame;
      return retained?.editorial?.occurrenceId===batch.editorialReview?.occurrenceId && retained?.shotTimeMs===source;
    });
    if (valid) return technique;
    const {deformation: _removed,...rest}=technique!;
    void _removed;
    return {...rest,status:'unavailable' as const};
  };
  const retainedAuditPicture = (batch: Batch, retained: ReadonlyMap<string, RetainedContinuousFrames>) => {
    const rule = batch.audit?.rules.pictureComparison;
    if (!rule || !batch.picturePairs || !batch.continuousFrames) return;
    const a = retained.get(rule.referenceId), b = retained.get(rule.candidateId);
    return summarizeRehearsalPixelPairs(rule, batch.continuousFrames, batch.picturePairs,
      frame => Boolean(a?.has(frame) && b?.has(frame)));
  };
  const auditContinuousLane = (batch: Batch, id: string, available: RetainedContinuousFrames, soundtrack: boolean, retained: ReadonlyMap<string, RetainedContinuousFrames>) => {
    const continuous = batch.continuousRows?.get(id);
    if (!batch.audit || !batch.continuousFrames || continuous?.finalShotFrame === undefined) return;
    const samples: AuditSample[] = [...available].map(([frameIndex, { frame }]) => ({
      frameIndex, shotTimeMs: frame.editorial?.timeMs ?? frame.shotTimeMs, anomalies: batch.editorialSequenceId ? [] : frame.anomalies,
      layerIds: batch.editorialSequenceId ? [] : frame.state.layers.map(layer => layer.layerId),
      truncated: !!batch.editorialSequenceId || frame.state.truncated || frame.anomalies.length >= 24,
      support: frame.auditSupportPoint, loopPoint: frame.auditLoopPoint, jointPoints: (()=>{
        const native=continuous.editorialDeformation, point=native?.points.get(frameIndex);
        if (batch.editorialReview?.technique?.kind!=='intentional-deformation') return frame.auditJointPoints;
        return native&&point&&frame.editorial?.occurrenceId===batch.editorialReview?.occurrenceId&&
          frame.editorial?.shotId===batch.audit?.shotId&&frame.editorial?.timeMs===exportFrameTimeMs(frameIndex,batch.fps!)&&frame.shotTimeMs===point.sourceMs
          ? {[native.key]:point.point}:undefined;
      })(),
    }));
    const report = rehearsalAuditReport({
      shotId: batch.audit.shotId, requestedFrames: batch.continuousFrames, finalShotFrame: continuous.finalShotFrame,
      samples, rules: { ...batch.audit.rules, notes: batch.audit.rules.notes?.filter(note => note.candidateId === id) },
      audioClock: continuous.auditAudio, soundtrack, noteSources: continuous.noteSources,
      jointIntent:(rule,frame)=>continuous.editorialDeformation?.key===rule.layerId+':'+rule.boneId
        ? continuous.editorialDeformation.intentional.get(frame):undefined,
    });
    const lane = batch.assessment.find(row => row.id === id)!;
    const comparison = batch.audit.rules.pictureComparison;
    const reference = comparison?.candidateId === id && batch.assessment.find(row => row.id === comparison.referenceId);
    const performance = continuous.performanceReview;
    const eye = performance?.eye;
    const performanceReview = eye?.contourSamples ? { ...performance, eye: applyConfirmedEyeIntent({ ...eye,
      contourSamples: eye.contourSamples.filter(sample => available.has(sample.frame)) }, new Set(available.keys()), batch.fps!) } : performance;
    const level = soundtrack && !batch.invalidated && !batch.cancelling && !batch.editorialSequenceId && !batch.projectTimeline &&
      continuous.soundtrack?.soundLevelEvidence;
    const firstTime = frameTimeMs(batch.continuousFrames[0]!, batch.fps!);
    const lastTime = frameTimeMs(batch.continuousFrames.at(-1)!, batch.fps!);
    const soundLevelEvidence = level && level.startMs === firstTime && level.endMs > lastTime &&
      level.endMs <= frameTimeMs(batch.continuousFrames.at(-1)! + 1, batch.fps!) &&
      (!level.firstRail || available.has(level.firstRail.frame)) ? level : undefined;
    return { ...report, ...(soundLevelEvidence && { soundLevelEvidence }), ...(performanceReview && { performanceReview }), authoredNotes: report.authoredNotes.map(note => ({
      ...note, evidence: {
        candidateVersion: lane.version,
        picture: available.has(note.frame) ? 'retained-not-inspected' as const : 'missing' as const,
        // A verified WAV proves the whole lane's mix only, not that
        // a particular authored clip contributed audible samples.
        sound: soundtrack && available.has(note.frame) ? 'lane-retained-not-listened' as const : 'unavailable' as const,
        ...(note.source?.kind === 'audio-clip' && { sourceSound: 'unverified' as const }),
        ...(reference && { reference: {
          candidateId: reference.id, candidateVersion: reference.version,
          picture: retained.get(reference.id)?.has(note.frame) ? 'retained-not-inspected' as const : 'missing' as const,
          timeMs: retained.get(reference.id)?.get(note.frame)?.frame.shotTimeMs,
        } }),
      },
    })) };
  };
  const describeSilhouette = (batch: Batch, silhouette: FlatSilhouette, mediaFreshness: 'frozen-only' | 'verified-current' | 'unverified-current' = 'frozen-only') => {
    const { probe, times, samples } = silhouette;
    const current = getIdentity(batch.scope.root);
    const currentVersion = current?.project.id === batch.scope.session.projectId && current.openInstanceId === batch.scope.session.instanceId &&
      current.revision === batch.revision && current.dirty === batch.snapshotDirty;
    const stale = !currentVersion || mediaFreshness === 'unverified-current';
    const frameSamples = times.map(shotTimeMs => {
      let read = !stale ? samples?.get(shotTimeMs) : undefined;
      const retained = (job: Job | undefined) => {
        const frame = job?.frames?.find(row => row.shotTimeMs === shotTimeMs);
        return !!(job && frame && verifiedFrameReader(job)(frame.path));
      };
      const valid = read && batch.assessment.every(({ job }, index) =>
        silhouette.plan.lanes[index]?.role === 'full-tip' || retained(job));
      if (!valid || !read) return { shotTimeMs, status: 'unknown' as const };
      const full = read.visibilityBreakdown;
      const optional = silhouette.plan.lanes.findIndex(lane => lane.role === 'full-tip');
      if (full?.scope === 'full-contour-alpha' && optional >= 0 && !retained(batch.assessment[optional]?.job)) {
        // The native in-stage lanes are still retained. Withdraw only the
        // optional complete-grid proof, restoring the original denominator.
        const inStage = (fraction: number | null) => fraction === null || !full.inStageContourAlpha
          ? null : Math.min(1, Math.max(0, fraction * full.fullContourAlpha / full.inStageContourAlpha));
        read = { ...read, visibilityBreakdown: silhouette.plan.verifiedPartTimes ? undefined : {
          scope: 'in-stage-alpha-only', stageClipping: 'unknown', fullContourVisibleFraction: null,
          maskLossFraction: inStage(full.maskLossFraction), foregroundLossFraction: inStage(full.foregroundLossFraction),
          visibleFraction: read.visibleAlphaFraction,
        } };
      }
      // When a reference leaves the frame only its distance is unknown.
      // Preserve independent, verified visibility and its measured peak.
      const visibilityMeasured = probe.includeVisibilityBreakdown && read.visibilityBreakdown?.visibleFraction != null;
      if (!visibilityMeasured && read.outsideTorsoPixels === null)
        return { shotTimeMs, status: 'unknown' as const, ...read };
      return { shotTimeMs, status: 'measured' as const, ...read };
    });
    const measuredSamples = frameSamples.filter(frame => frame.status === 'measured').length;
    const status = batch.status === 'completed' || batch.status === 'partial'
      ? stale ? 'unknown' : measuredSamples === frameSamples.length ? 'completed' : measuredSamples ? 'partial'
        : frameSamples.some(sample => 'tipPixels' in sample) ? 'unknown' : 'failed'
      : batch.status;
    const peak = probe.includeProtrusion ? frameSamples.reduce<{ shotTimeMs: number; protrusionPx: number; farthestTipPixel: { x: number; y: number } | null } | null>(
      (current, sample) => sample.status === 'measured' && typeof sample.protrusionPx === 'number' &&
        (!current || sample.protrusionPx > current.protrusionPx || (sample.protrusionPx === current.protrusionPx && sample.shotTimeMs < current.shotTimeMs))
        ? { shotTimeMs: sample.shotTimeMs, protrusionPx: sample.protrusionPx, farthestTipPixel: sample.farthestTipPixel ?? null } : current, null) : undefined;
    // Compare only full-contour denominators. A missing optional raster can
    // still yield useful in-stage numbers but cannot win this comparison.
    const foreground = probe.includeVisibilityBreakdown ? frameSamples.reduce<{
      shotTimeMs: number; foregroundLossFraction: number;
    } | null>((best, sample) => {
      if (sample.status !== 'measured' || sample.visibilityBreakdown?.scope !== 'full-contour-alpha') return best;
      const { foregroundLossFraction } = sample.visibilityBreakdown;
      if (foregroundLossFraction == null || best && (best.foregroundLossFraction > foregroundLossFraction ||
        best.foregroundLossFraction === foregroundLossFraction && best.shotTimeMs <= sample.shotTimeMs)) return best;
      return { shotTimeMs: sample.shotTimeMs, foregroundLossFraction };
    }, null) : undefined;
    return { jobId: batch.id, kind: 'silhouette-observation', status, revision: batch.revision,
      ...(waitingForTurn(batch) && { queued: true, waitingForRenderer: true }), temporary: true, retentionMs, ...probe,
      basis: 'native-transparent-source-over', measuredSamples, frameSamples, mediaFreshness,
      contourGrid: 'in-stage-only', fullContourOutsideStage:
        frameSamples.some(sample => 'visibilityBreakdown' in sample && sample.visibilityBreakdown?.scope === 'full-contour-alpha')
          ? 'see-frame-breakdown' : 'unknown',
      ...(stale && { invalidation: currentVersion ? 'current-media-not-verified' : 'project-version-changed' }),
      coverage: summarizeSilhouetteCoverage(frameSamples, silhouette.fps),
      ...(probe.includeVisibilityBreakdown && { peakForegroundAmongMeasuredSamples: foreground }),
      ...(probe.focusRegion && { peakFocusAmongMeasuredSamples: peakFocusForeground(frameSamples) }),
      ...(silhouette.plan.hasTipMask && { tipVisibilityBasis: 'formal-coverage-mask' }),
      ...(silhouette.plan.wholeCharacter && { contourScope: 'composited-character-layer',
        visibilityBasis: 'external-layers-only' }),
      ...(!silhouette.plan.hasFront && !silhouette.plan.verifiedPartTimes && { foregroundBasis: 'no-drawable-layer' }),
      ...(silhouette.plan.verifiedPartTimes && { contourScope: 'isolated-native-character-parts-in-stage-grid',
        visibilityBasis: 'unknown', distanceScope: 'in-frame-pixel-centers-only' }),
      ...(probe.includeProtrusion ? { protrusionBasis: 'native-pixel-centers', peakAmongMeasuredSamples: peak } : {}) };
  };
  const describeBatch = (batch: Batch, audience: 'api' | 'gui' | 'player' = 'api', materializePrefix = true, suppressPrefix = false) => {
    const gui = audience === 'gui';
    const retained = new Map(batch.continuousRows && batch.assessment.map(row =>
      [row.id, retainedContinuousFrames(batch, row.id)] as const));
    const pictureRows = retainedAuditPicture(batch, retained);
    const prefix = suppressPrefix ? undefined : verifiedPrefix(batch, retained, materializePrefix);
    const playback = verifiedPlayback(batch, retained);
    const progress = batch.progress && (({ admittedAt: _, ...evidence }) => {
      void _;
      return { basis: 'main-admission-to-verified-artifacts' as const, ...evidence, observationId: batch.id,
        clientPresentation: 'not-observed-by-main' as const };
    })(batch.progress);
    const motionEpoch = batch.motionCandidateId && batch.status === 'completed' ? readVisualEpoch?.() : undefined;
    const priorityFramesReady = !batch.priorityFrames || (batch.assessment.length > 0 &&
      batch.assessment.every(row => batch.priorityFrames!.every(frame => retained.get(row.id)?.has(frame))));
    const beatPreview = batch.progress?.lanes && (() => {
      const plan = batch.beatWindow;
      if (batch.invalidated || batch.cancelling || batch.status === 'cancelled')
        return { status: 'unavailable', reason: batch.invalidated ? 'stale-observation' : 'cancelled' };
      if (!plan) return batch.status === 'running' ? { status: 'pending' } : { status: 'unavailable', reason: 'not-planned' };
      if (plan.status === 'unavailable') return plan;
      const lost = (!prefix?.file && batch.prefixPlayback) || (batch.beatUsesFullContext && batch.playback && !playback);
      const terminal = batch.status !== 'running';
      const allPictures = batch.assessment.every(row => {
        const frames = retained.get(row.id);
        return frames && (batch.beatUsesFullContext ? frames.size === batch.continuousFrames!.length
          : Array.from({ length: plan.endFrame - plan.startFrame + 1 }, (_, i) => i + plan.startFrame).every(frame => frames.has(frame)));
      });
      const fullSoundMissing = batch.beatUsesFullContext && terminal && batch.progress!.lanes!.some(row => row.openingSoundReadyMs === undefined);
      const reason = lost ? 'retained-evidence-lost' : batch.beatPrefixFailure ??
        (terminal && !allPictures ? 'frames-missing' : fullSoundMissing ? 'sound-unavailable' :
          terminal && !(batch.beatUsesFullContext ? playback : prefix?.file) ? 'publication-failed' : undefined);
      return { startFrame: plan.startFrame, endFrame: plan.endFrame,
        status: reason ? 'unavailable' : batch.beatUsesFullContext ? 'full-context' : prefix?.file ? 'available' : 'pending',
        ...(reason && { reason }),
        lanes: [...batch.beatLanes ?? []].map(([candidateId, evidence]) => ({ candidateId, ...evidence })),
      };
    })();
    const description = {
    jobId: batch.id, kind: 'rehearsal-observation', status: batch.status, revision: batch.revision,
    setId: batch.scope.setId, shotId: batch.scope.shotId,
    ...(batch.screeningSettlement && { screeningSettlement: batch.screeningSettlement }),
    ...(waitingForTurn(batch) && { queued: true, waitingForRenderer: true }),
    ...(batch.replacesJobId && { replacesJobId: batch.replacesJobId }),
    ...(batch.replacedByJobId && { replacedByJobId: batch.replacedByJobId }),
    ...(batch.methodTrial && { methodTrial: 'preview-only', benefit: 'not-measured' }),
    completedCandidates: batch.assessment.filter(row => batch.continuousRows
      ? retained.get(row.id)?.size === batch.continuousFrames?.length
      : row.job?.status === 'completed').length,
    reusedFrozenImageReads: batch.frozenMedia.hits, temporary: true, retentionMs,
    ...(batch.crossRevisionReuse && { unchangedShotReuse: batch.crossRevisionReuse }),
    ...(batch.motionReuse && { flatMotionReuse: batch.motionReuse }),
    mode: batch.mode, ...(progress && { progress }),
    ...(batch.continuousRows && { fps: batch.fps, frameIndexes: batch.continuousFrames,
      ...(batch.editorialSequenceId && { editorialSequenceId: batch.editorialSequenceId }),
      ...(batch.projectTimeline && { projectTimeline: true }),
      ...(batch.editorialReview && { editorialReview: batch.editorialReview }),
      ...(batch.editorialSupport?.blockedRanges.length && { editorialSupport: batch.editorialSupport }),
      playbackAvailable: Boolean(playback),
      ...(!gui && playback && { playbackPath: playback }),
      ...(prefix?.file && { prefixPlaybackFrames: prefix.frames, ...(!gui && { prefixPlaybackPath: prefix.file }) }),
      ...(prefix?.audioUnavailable && { prefixAudioUnavailable: true }) }),
    ...(beatPreview && { beatPreview }),
    ...(batch.sheet && !invalidateFlatReuse(batch) && { contactSheetPath: verifiedFrameReader(batch.sheet.owner)(batch.sheet.contactSheetPath),
      manifestPath: verifiedFrameReader(batch.sheet.owner)(batch.sheet.manifestPath) }),
    ...(batch.sheetError && { sheetError: gui && batch.invalidated ? '工程或打开实例已变化，请重新观察。' : gui ? '暂时无法生成同步播放，可以重新生成。' : batch.sheetError }),
    ...(batch.alignment && { alignment: batch.alignment }),
    ...(batch.reference && { reference: batch.reference }),
    candidates: batch.assessment.map(({ id, version, label, job, error, diffFromFirst }) => {
      const continuous = batch.continuousRows?.get(id);
      const nativeIds = new Set((continuous ? continuous.jobs : job ? [job] : [])
        .filter(row => !batch.borrowedJobs?.has(row) && row.nativeJobId).map(row => row.nativeJobId!));
      const rasterWork = mergeRasterWork([...nativeIds].flatMap(nativeId => {
        const captureWork = exporter.getJob(nativeId)?.exportStats?.captureWork;
        return captureWork ? [captureWork] : [];
      }));
      if (continuous) {
        const available = retained.get(id)!;
        const missing: { startFrame: number; endFrame: number }[] = [];
        const frames = batch.continuousFrames!.map((frameIndex, offset) => {
          const frame = available.get(frameIndex);
          if (!frame) {
            const prior = missing.at(-1);
            if (prior?.endFrame === frameIndex - 1) prior.endFrame = frameIndex;
            else missing.push({ startFrame: frameIndex, endFrame: frameIndex });
          }
          return { frameIndex, shotTimeMs: batch.editorialSequenceId || batch.projectTimeline ? null : frameTimeMs(frameIndex, batch.fps!), path: null,
            ...(frame && { path: frame.frame.path, shotTimeMs: frame.frame.shotTimeMs,
              width: frame.frame.width, height: frame.frame.height, ...(frame.frame.editorial && { editorial: frame.frame.editorial }) }),
            region: continuous.regions[offset] ?? null };
        });
        const reusedFrameCount = batch.cutFrameKeys && [...available.entries()].filter(([index, { job }]) =>
          continuous.peerFrames?.get(index)?.job === job || continuous.borrowedFrames?.get(index) === job).length;
        // Synchronize growing lanes only. The final page and the settled
        // receipt can play an intact lane even if another lost a late frame.
        const sharedReady = !batch.progressiveAudio || batch.status !== 'running' || audience === 'player' || batch.assessment.every(item =>
          retained.get(item.id)?.size === batch.continuousFrames!.length);
        const audioPath = sharedReady && !missing.length && continuous.soundtrack &&
          verifiedFrameReader(continuous.soundtrack.owner)(continuous.soundtrack.path);
        const audioError = continuous.audioError ?? (continuous.soundtrack && !audioPath && (sharedReady || batch.status !== 'running')
          ? missing.length ? '本版画格不齐，完整同期声不可试听。' : '本版同期声已失效，只能静音查看。'
          : undefined);
        const followFallbackFrames = batch.methodTrial && batch.status !== 'running'
          ? frames.filter(frame => frame.path && !frame.region).map(frame => frame.frameIndex) : undefined;
        const alignment = batch.alignment && continuous.contacts && (() => {
          const reference = batch.continuousRows?.get(batch.alignment.referenceId)?.contacts;
          if (!reference) return undefined;
          return { contacts: continuous.contacts, ...alignFootContacts(reference, continuous.contacts,
            batch.continuousFrames!.map(frame => frameTimeMs(frame, batch.fps!)), [...available.keys()].filter(frame => frame !== null), batch.fps!) };
        })();
        const continuity = retainedEditorialSeam(batch, id, available);
        const editorialEvidence = batch.editorialReview && {
          ...continuous.editorialPosition,
          ...(continuous.editorialPosition?.technique && {technique:retainedEditorialTechnique(batch,continuous.editorialPosition.technique,available)}),
          ...(continuity && {continuity}),
          ...(continuous.editorialTechniqueSamples && { techniqueSamples: continuous.editorialTechniqueSamples.map(sample =>
            available.has(sample.frame) ? (()=>{const technique=retainedEditorialTechnique(batch,sample.technique,available);
              return technique ? {...sample,technique,status:technique.status}:sample;})() : { frame: sample.frame, status: 'frame-missing' as const }) }),
          ...(batch.editorialReview.technique && !continuous.editorialPosition?.technique && {
            technique: { kind: batch.editorialReview.technique.kind, status: 'unavailable' as const },
          }),
          authored: continuous.editorialPosition?.authored ?? 'unavailable',
          picture: continuous.editorialPosition && !missing.length ? 'retained' : 'incomplete',
          sound: audioPath ? 'retained-not-listened' : audioError ? 'unavailable' : 'not-captured',
        };
        const audit = auditContinuousLane(batch, id, available, !!audioPath, retained);
        const verifiedMotionFrames = id === batch.motionCandidateId && motionEpoch
          ? [...available.values()].filter(({ frame, job }) =>
            job.flatRendererEpoch === motionEpoch && job.motionFrameKeys?.has(frame.shotTimeMs)).length : 0;
        return { id, version, label, ...(rasterWork && { rasterWork }), ...(reusedFrameCount !== undefined && {
          pictureFrames: { reused: reusedFrameCount, freshlyCaptured: available.size - reusedFrameCount },
        }), ...(verifiedMotionFrames > 0 && { verifiedMotionFrames }), ...(alignment && { alignment }), ...(audit && { audit: { ...audit, ...(pictureRows && id === pictureRows.candidateId && { pictureEvidence: pictureRows }) } }),
          ...(editorialEvidence && { editorialEvidence }),
          ...(!gui && { frames }), ...(followFallbackFrames && { followFallbackFrames }), missing, totalFrames: frames.length, completedFrames: available.size,
          ...(continuous.borrowedFrames && { reusedFrames: [...available].filter(([index, { job }]) =>
            continuous.borrowedFrames?.get(index) === job).length }),
          ...(!gui && audioPath && { audioPath }), ...(audioError && { audioError }),
          ...(error && { error: gui ? '本版未能取全，请查看缺帧范围。' : error }), status: batch.status === 'running' ? 'running'
            : !missing.length ? 'completed' : batch.cancelling ? 'cancelled' : available.size ? 'partial' : 'failed' };
      }
      if (!job) return { id, version, label, status: error ? 'failed' : batch.cancelling ? 'cancelled' : 'pending', ...(error && { error }) };
      // Candidate captures are private subjobs. Do not duplicate the full
      // evaluation state over the CLI; comparisons need exact pixel paths.
      const read = verifiedFrameReader(job);
      const frames = job.status === 'completed' && job.frames?.map(({ path, width, height, shotTimeMs, anomalies }, i) =>
        ({ path: read(path), width, height, shotTimeMs, beatLabel: job.beatLabels?.[i], ...(anomalies.length && { anomalies }) }));
      return { id, version, label, ...(rasterWork && { rasterWork }), status: job.status, totalFrames: job.count,
        completedFrames: exporter.getJob(job.nativeJobId ?? '')?.completedFrames ?? (job.status === 'completed' ? job.count : 0),
        ...(job.status === 'completed' && {
          ...(job.geometry && { geometry: job.geometry }),
          ...(job.beatLabels && { beatLabels: job.beatLabels }),
          ...(diffFromFirst && { diffFromFirst }),
          ...(frames && { retainedFrameCount: frames.filter(frame => Boolean(frame.path)).length, frames }),
        }),
        ...(job.error && { error: job.error }), ...(job.issues && { issues: job.issues }), ...mediaWarnings(job),
      };
    }),
    };
    const reusableFollowMethod = !batch.invalidated && batch.status === 'completed' && batch.followMethod &&
      batch.playback && verifiedFrameReader(batch.playback.owner)(batch.playback.path) &&
      hasSharedFollowAnchor(description.candidates.map(lane => ({
        characterId: batch.continuousRows?.get(lane.id)?.characterId,
        alignedFrames: 'alignment' in lane ? lane.alignment?.alignedFrames : undefined,
      }))) && description.candidates.every(lane => {
        const regions = batch.continuousRows?.get(lane.id)?.regions;
        return 'completedFrames' in lane && lane.completedFrames === batch.continuousFrames?.length &&
          regions?.length === batch.continuousFrames?.length && regions?.every(Boolean);
      }) ? batch.followMethod : undefined;
    const reviewGroups = batch.audit && batch.status !== 'running'
      ? groupRehearsalAuditSources(description.candidates.map(row => ({ id: row.id, label: row.label,
        audit: 'audit' in row ? row.audit : undefined })), batch.audit.rules) : undefined;
    return { ...description, ...(reusableFollowMethod && { reusableFollowMethod }), ...(batch.priorityFrames && { priorityFrames: batch.priorityFrames, priorityFramesReady }),
      ...(reviewGroups?.length && { reviewGroups }) };
  };

  const describeConsumer = (batch: Batch, id: string, gui = false, materializePrefix = true) => consumers.get(id)?.cancelled
    ? { jobId: id, kind: 'rehearsal-observation', status: 'cancelled', revision: batch.revision,
      mode: batch.mode, playbackAvailable: false, completedCandidates: 0, candidates: [],
      temporary: true, retentionMs }
    : { ...describeBatch(batch, gui ? 'gui' : 'api', materializePrefix, batch.revokedTargetPreviews?.has(id)), jobId: id };

  const liveConsumers = (batch: Batch) => batch.consumers
    ? [...batch.consumers].filter(id => !consumers.get(id)?.cancelled).length : 1;

  function cancelConsumer(batch: Batch, id: string) {
    const consumer = consumers.get(id);
    if (batch.status !== 'running' || batch.cancelling || batch.screeningSettlement === 'settling' || consumer?.cancelled) return false;
    if (consumer && batch.consumers!.size > 1) {
      consumer.cancelled = true;
      if (liveConsumers(batch)) return true;
    }
    if (!cancelWaiting(batch)) {
      batch.cancelling = true;
      if (activeBatch === batch) cancelCapture();
    }
    return true;
  }

  const comparisonUses = new Map<Job, number>();
  const comparisonExpired = new WeakSet<Job>();
  const retire = (job: Job) => {
    if (comparisonUses.has(job)) {
      comparisonExpired.add(job);
      return;
    }
    if (job.expiry) clearTimeout(job.expiry);
    jobs.delete(job.id);
    if (recent?.owner === job) releaseRecent();
    if (job.stillBorrowed && job.stillSource) releaseComparisonSource(job.stillSource);
    else void clearObservation(job);
  };
  const releaseComparisonSource = (source: Job) => {
    const count = comparisonUses.get(source) ?? 0;
    if (count > 1) comparisonUses.set(source, count - 1);
    else {
      comparisonUses.delete(source);
      if (comparisonExpired.has(source)) retire(source);
    }
  };
  const retainedJobs = new WeakMap<Job, number>();
  const retainedSoundtracks = new WeakMap<Soundtrack, number>();
  function releaseContinuousJob(job: Job) {
    const retainCount = retainedJobs.get(job) ?? 1;
    if (retainCount > 1) retainedJobs.set(job, retainCount - 1);
    else {
      retainedJobs.delete(job);
      void clearObservation(job);
    }
  }
  function releaseSoundtrack(sound: Soundtrack) {
    const count = retainedSoundtracks.get(sound) ?? 1;
    if (count > 1) retainedSoundtracks.set(sound, count - 1);
    else {
      retainedSoundtracks.delete(sound);
      void clearObservation(sound.owner, new Set([sound.path]));
    }
  }
  const retireBatch = (batch: Batch) => {
    if (batch.expiry) clearTimeout(batch.expiry);
    batches.delete(batch.id);
    batch.consumers?.forEach(id => consumers.delete(id));
    if (batch.prefixPlayback) {
      const { owner, path, silentPath, variants } = batch.prefixPlayback;
      const pages = new Set([path, ...variants.values()]);
      if (silentPath) pages.add(silentPath);
      void clearObservation(owner, pages);
    }
    if (batch.referenceFiles) {
      if (batch.playback?.owner === batch.referenceFiles.owner) batch.referenceFiles.files.add(batch.playback.path);
      void clearObservation(batch.referenceFiles.owner, batch.referenceFiles.files);
    } else if (batch.playback && batch.borrowedJobs?.has(batch.playback.owner)) {
      void clearObservation(batch.playback.owner, new Set([batch.playback.path]));
    }
    for (const row of batch.assessment) {
      if (batch.continuousRows) {
        const continuous = batch.continuousRows.get(row.id);
        const preview = continuous?.prefixSoundtrack;
        if (preview) releaseSoundtrack(preview);
        const sound = continuous?.soundtrack;
        if (sound) releaseSoundtrack(sound);
        for (const job of continuous?.jobs ?? []) releaseContinuousJob(job);
      } else if (row.job) void clearObservation(row.job);
    }
    for (const sound of batch.independentSoundtrackLeases ?? []) releaseContinuousJob(sound.owner);
  };
  const makeRoom = (needed = 1, prior?: Job, priorBatch?: Batch) => {
    const batchSlots = (batch: Batch) => batch.assessment.length + Math.max(0, liveConsumers(batch) - 1);
    const fixed = [...jobs.values()].filter(job => job === prior || job.status === 'running' || comparisonUses.has(job)).length
      + [...batches.values()].reduce((sum, batch) => sum +
        (batch === priorBatch || batch.status === 'running' ? batchSlots(batch) : 0), 0);
    if (fixed + needed > maxReceipts) return false;
    const used = () => jobs.size + [...batches.values()].reduce((sum, batch) => sum + batchSlots(batch), 0);
    // Evict cancelled aliases before retiring a take. Its original handle
    // stays reserved with the batch so lookup cannot revive a cancelled ID.
    const cancelled = [...consumers].filter(([id, row]) => row.cancelled && id !== row.batch.id);
    while (used() + cancelled.length + needed > maxReceipts) {
      const alias = cancelled.shift();
      if (alias) {
        alias[1].batch.consumers!.delete(alias[0]);
        consumers.delete(alias[0]);
        continue;
      }
      const oldestBatch = [...batches.values()].find(batch => batch !== priorBatch && batch.status !== 'running');
      const oldest = [...jobs.values()].find(job => job !== prior && job.status !== 'running' && !comparisonUses.has(job));
      if (oldestBatch) retireBatch(oldestBatch);
      else if (oldest) retire(oldest);
      else return false;
    }
    return true;
  };

  async function claimRenderer(job: Job, priority: ForegroundRenderPriority) {
    if (prepared) await discardPreparedFrame();
    // Claim even a free Main turn. Testing for availability alone would
    // let an idle preflight finish and claim the same hidden renderer.
    if (waitForRenderer) {
      const waiting = new AbortController();
      job.waitingForRenderer = waiting;
      const timeout = AbortSignal.timeout(30_000);
      try { return await waitForRenderer(AbortSignal.any([waiting.signal, timeout]), priority); }
      catch (error) {
        if (timeout.aborted && !job.cancelling) throw new Error('The formal renderer did not become available within 30 seconds. Request a new observation to retry.', { cause: error });
        throw error;
      } finally { delete job.waitingForRenderer; }
    }
  }

  // A just-observed offset edit often reaches Main before the editor finishes
  // answering its scope query. Spend at most one idle turn on one raster.
  // No job, receipt or destination exists until the normal request passes.
  async function prepareRecentFrame(root: string) {
    const cached = recent;
    const input = cached?.input;
    if (!cached || !input || input.candidate.projectRoot !== root) return;
    if (prepared) { await discardPreparedFrame(); return; }
    const { owner } = cached;
    if (disposed || rendering || waiting.size || !cached.localShot || !cached.direct ||
        owner.status !== 'completed' || owner.consumerCancelled || owner.region ||
        owner.renderSettings.width * owner.renderSettings.height * 4 > OBSERVATION_IMAGE_BUDGET ||
        !owner.frames || owner.frames.length < 2 || owner.frames.length > MAX_OBSERVATION_SAMPLES ||
        performance.now() - cached.completedAt > 1000 || !exporter.tryObservationFrame ||
        !canLeaseRenderer() || cached.epoch !== readVisualEpoch?.()) return;
    const snapshot = getSnapshot(root);
    if (!snapshot || snapshot.openInstanceId !== owner.instanceId || snapshot.project.id !== owner.projectId ||
        snapshot.revision !== owner.revision + 1) return;
    const compare = unchangedOffsetFrames(input.candidate.project, snapshot.project, owner.shotId);
    if (!compare || !cached.freeze.media.canAttach()) return;
    // Start the worker at the first miss. The actual request will check
    // every other pose while it paints, including any additional misses.
    const changed = owner.frames.find(frame => !compare(frame.shotTimeMs).unchanged);
    if (!changed) return;
    const time = changed.shotTimeMs;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(80)]);
    const png = (async () => {
      const release = await waitForRenderer?.(signal, 'batch-analysis');
      let finish: (() => void) | undefined;
      try {
        if (signal.aborted || cached !== recent || !canLeaseRenderer()) return;
        finish = beginBoundedRendererReuse?.();
        return await exporter.tryObservationFrame!(input, snapshot.project, time, signal);
      } finally { finish?.(); release?.(); }
    })().catch(() => undefined);
    prepared = { owner, snapshot, compare, time, controller, png };
    signal.addEventListener('abort', () => {
      if (prepared?.controller === controller) prepared = undefined;
    }, { once: true });
    await png;
  }

  async function reuseObservation(job: Job, root: string, snapshot: Snapshot, cmd: ObservationCommand,
    times: number[], prepareOutput: () => Promise<string>, key: string, epoch: string, partial: Map<number, Uint8Array>,
    priority: ForegroundRenderPriority, compare?: OffsetComparison) {
    const cached = recent;
    if (!cached || cached.key !== key || cached.owner.status !== 'completed' ||
        cached.owner.consumerCancelled || !cached.freeze.media.canAttach()) return false;
    const source = cached.owner;
    const frames = await Promise.all(times.map(async time => {
      if (compare && !compare(time).unchanged) return;
      const bytes = cached.png.get(String(time));
      if (bytes) return bytes;
      const frame = source.frames?.find(item => item.shotTimeMs === time);
      if (!frame) return;
      const read = await readCapturedFrame(source, frame.path);
      if (read) cached.png.retain(String(time), read);
      return read;
    }));
    if (cached !== recent || job.cancelling || readVisualEpoch?.() !== epoch) return false;
    let paintMs = 0;
    let paint: Promise<void> | undefined;
    const missing = frames.findIndex(bytes => !bytes);
    if (missing >= 0) {
      // Never splice a formal-stage raster into a direct batch.
      if (cached.direct || job.region) frames.forEach((bytes, i) => { if (bytes) partial.set(i, bytes); });
      if (!cached.input || !cached.localShot || !cached.direct || job.region || !exporter.tryObservationFrame ||
          !partial.size || partial.size !== times.length - 1) return false;
      paint = (async () => {
        if (prepared?.owner === source && sameSnapshot(prepared.snapshot, snapshot) &&
            prepared.snapshot.project === snapshot.project && prepared.time === times[missing]) {
          const prior = prepared;
          prepared = undefined;
          const started = performance.now();
          job.repair = prior.controller;
          frames[missing] = await prior.png;
          delete job.repair;
          paintMs = performance.now() - started;
          if (frames[missing] || job.cancelling) return;
        }
        const release = await claimRenderer(job, priority);
        let finish: (() => void) | undefined;
        try {
          if (job.cancelling || !canLeaseRenderer() || cached !== recent ||
              epoch !== readVisualEpoch?.() || !cached.freeze.media.canAttach()) return;
          finish = beginBoundedRendererReuse?.();
          const controller = job.repair = new AbortController();
          const paintStart = performance.now();
          frames[missing] = await exporter.tryObservationFrame!(cached.input!, snapshot.project, times[missing]!, controller.signal);
          paintMs += performance.now() - paintStart;
        } finally {
          delete job.repair;
          finish?.();
          release?.();
        }
      })();
    }
    const started = performance.now();
    const publish = async () => {
      const output = await prepareOutput();
      await mkdir(output);
      const identity = await lstat(output, { bigint: true });
      if (!identity.isDirectory() || !job.parent || !job.parentIdentity ||
          !sameDirectoryIdentity(localStat(job.parent), job.parentIdentity)) throw Error('Observation destination changed.');
      const owned: OwnedFrames = { directory: output, identity, files: new Map() };
      job.owned = owned;
      const shot = snapshot.project.shots.find(row => row.id === job.shotId)!;
      const camera = prepareShotCamera(snapshot.project, shot, cmd.cameraMode ?? 'static');
      const layers = cmd.layerIds && new Set(cmd.layerIds);
      const { width, height } = job.region ?? job.renderSettings;
      // Settle all exclusive writes before cleanup can touch the directory.
      const writes = await Promise.allSettled(frames.map(async (_, index) => {
        const shotTimeMs = times[index]!;
        const sample = evaluateSample(snapshot.project, shot, compare?.(shotTimeMs) ?? shotTimeMs, camera, layers);
        // Reserve the missing frame alongside its neighbours while the worker
        // encodes it. Even an empty reservation is owned and cleaned on fallback.
        if (job.cancelling) throw Error('Observation cancelled.');
        const file = path.join(output, formatFrameFileName(index));
        const handle = await open(file, 'wx');
        try {
          if (index === missing) await paint;
          if (job.cancelling) throw Error('Observation cancelled.');
          const bytes = frames[index];
          if (!bytes) return;
          await handle.writeFile(bytes);
        } finally {
          try { owned.files.set(file, await handle.stat({ bigint: true })); }
          finally { await handle.close(); }
        }
        return { path: file, width, height, ...sample };
      }));
      const published = writes.flatMap(write => {
        if (write.status === 'rejected') throw write.reason;
        return write.value ? [write.value] : [];
      });
      if (published.length !== times.length) return;
      if (job.cancelling || cached !== recent || !sameSnapshot(getIdentity(root), snapshot) ||
          getSnapshot(root)?.project !== snapshot.project || epoch !== readVisualEpoch?.() ||
          !cached.freeze.media.canAttach() || !sameDirectoryIdentity(localStat(output), identity) ||
          !sameDirectoryIdentity(localStat(job.parent), job.parentIdentity) ||
          published.some(frame => !sameFileIdentity(localStat(frame.path), owned.files.get(frame.path)!))) {
        throw Error('The observation source or destination changed during delivery.');
      }
      job.frames = published;
      job.outputPath = output;
      job.snapshotId = compare ? randomUUID() : source.snapshotId;
      if (compare && cached.input) {
        // Drop even unrequested rasters from the prior revision.
        cached.png = new ExportVisualCache(OBSERVATION_IMAGE_BUDGET);
        cached.input = { ...cached.input, candidate: { ...cached.input.candidate, project: snapshot.project,
          revision: job.revision, dirtyAtCapture: snapshot.dirty, snapshotId: job.snapshotId! } };
        cached.project = new WeakRef(snapshot.project);
        cached.dirty = snapshot.dirty;
        frames.forEach((bytes, index) => cached.png.retain(String(times[index]!), bytes!));
      } else if (missing >= 0) cached.png.retain(String(times[missing]!), frames[missing]!);
      if (prepared?.owner === source) discardPreparedFrame();
      cached.owner = job;
      cached.completedAt = performance.now();
    };
    // Drain both sides even on early filesystem failure or cancellation.
    const results = await Promise.allSettled([publish(), paint]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    if (missing >= 0 && !frames[missing]) {
      await clearObservation(job, undefined, true);
      delete job.owned;
      return false;
    }
    if (job.timing) {
      job.timing.reusedFrames = frames.length - Number(missing >= 0);
      job.timing.frozenInput = 'reused';
      job.timing.pictureCaptureMs = paintMs;
      job.timing.pictureVerifyMs = Math.max(0, performance.now() - started - paintMs);
    }
    return true;
  }

  // One public job, one verified input and one output directory. Each native
  // turn finishes completely before a waiting still can borrow the renderer.
  async function runSequence(job: Job, root: string, snapshot: Snapshot, cmd: ObservationCommand, times: number[]) {
    const frames: ObservedFrame[] = [];
    const epoch = readVisualEpoch?.();
    const freeze: StageFreeze = { candidateId: job.id, leases: new Map(), budget: OBSERVATION_IMAGE_BUDGET,
      media: new FrozenObservationMedia(mediaReader, 0, true, true),
      invalidate: error => { job.error = error; } };
    const assertCurrent = () => {
      if (disposed || job.cancelling) throw Error('Observation cancelled.');
      if (job.error || !sameSnapshot(getIdentity(root), snapshot) || getSnapshot(root)?.project !== snapshot.project ||
          epoch !== readVisualEpoch?.()) throw Error(job.error ?? 'The observation changed between segments.');
    };
    try {
      for (let start = 0; start < times.length; start += MAX_OBSERVATION_SAMPLES) {
        if (start) await serveWaitingForeground();
        assertCurrent();
        const slice = times.slice(start, start + MAX_OBSERVATION_SAMPLES);
        const part: Job = { id: randomUUID(), signature: job.signature, comparisonKey: job.comparisonKey,
          projectId: job.projectId, instanceId: job.instanceId, revision: job.revision, shotId: job.shotId,
          count: slice.length, region: job.region, renderSettings: job.renderSettings, status: 'running',
          cancelling: false, ordinaryMedia: freeze.media, timing: {} };
        active = job.segment = part;
        job.segmentOffset = start;
        try {
          await run(part, root, snapshot, cmd, slice, undefined, preparation, undefined, 'batch-analysis', freeze);
          if (part.status === 'cancelled') job.cancelling = true;
          assertCurrent();
          if (part.status !== 'completed' || !part.owned || part.frames?.length !== slice.length) {
            job.issues = part.issues;
            throw Error(part.error ?? part.issues?.[0]?.problem ?? 'Incomplete observation segment.');
          }
          if (job.timing) {
            for (const key of ['pictureFreezeMs', 'pictureCaptureMs', 'pictureVerifyMs'] as const) {
              job.timing[key] = (job.timing[key] ?? 0) + (part.timing?.[key] ?? 0);
            }
          }
          if (!job.owned) {
            job.parent = part.parent;
            job.parentIdentity = part.parentIdentity;
            job.owned = part.owned;
            job.snapshotId = part.snapshotId;
            frames.push(...part.frames);
          } else {
            const verify = verifiedFrameReader(part);
            const target = job.owned;
            for (const frame of part.frames) {
              if (job.cancelling || !verify(frame.path) || !sameDirectoryIdentity(localStat(target.directory), target.identity)) {
                throw Error('Observation segment changed during delivery.');
              }
              const file = path.join(target.directory, formatFrameFileName(frames.length));
              await copyFile(frame.path, file, constants.COPYFILE_EXCL);
              target.files.set(file, await lstat(file, { bigint: true }));
              if (!verify(frame.path)) throw Error('Observation frame changed during delivery.');
              frames.push({ ...frame, path: file });
            }
          }
        } finally {
          if (part.owned && part.owned !== job.owned) await clearObservation(part);
          delete job.segment;
          job.segmentOffset = frames.length;
        }
      }
      assertCurrent();
      job.frames = frames;
      job.outputPath = job.owned!.directory;
      job.status = 'completed';
    } catch (error) {
      await clearObservation(job);
      job.error = error instanceof Error ? error.message : 'Sequence observation failed.';
      job.status = job.cancelling || disposed ? 'cancelled' : 'failed';
    } finally {
      const lease = freeze.leases.get(job.id);
      if (lease) await preparation.finalizeCandidateExport(lease.snapshotId).catch(() => undefined);
      if (active === job) active = undefined;
      if (jobs.get(job.id) === job) {
        job.expiry = setTimeout(() => retire(job), retentionMs);
        job.expiry.unref();
      }
    }
  }

  async function run(job: Job, projectRoot: string, snapshot: Snapshot, cmd: ObservationCommand, times: number[],
    prior?: Job, workspace = preparation, editorial?: EditorialObservation,
    priority: ForegroundRenderPriority = agentAwaited(job)
      ? 'agent-awaited' : 'batch-analysis', stageFreeze?: StageFreeze) {
    let selectionId: string | undefined;
    let terminal: Job['status'] = 'failed';
    let keepFreeze: StageFreezeLease | undefined;
    let detached = false;
    const freezeStarted = performance.now();
    try {
      // The private destination can be opened while the worker rasterizes.
      const prepareOutput = async () => {
        if (!job.parent) {
          job.parent = await mkdtemp(path.join(await realpath(tempDirectory), 'panda-observe-'));
          job.parentIdentity = await lstat(job.parent, { bigint: true });
        }
        return path.join(job.parent, 'frames');
      };
      const partial = new Map<number, Uint8Array>();
      let direct = false;
      let localShot = false;
      let initialPng: ExportVisualCache | undefined;
      let resident: FrozenExportInput | undefined;
      let compare: OffsetComparison | undefined;
      const ordinaryEpoch = workspace === preparation && !job.saved && !job.rehearsal &&
        !editorial && !prior && !job.stillSource && !stageFreeze && !snapshot.project.activeEditorialSequenceId
        ? readVisualEpoch?.() : undefined;
      const ordinaryKey = ordinaryEpoch && JSON.stringify([projectRoot, cmd.session,
        job.shotId, job.renderSettings, cmd.cameraMode ?? 'static', job.region, ordinaryEpoch]);
      if (ordinaryEpoch && ordinaryKey) {
        // Only Main's immutable live snapshot, or a proven translation-only
        // edit on a newer revision, can borrow this private capture.
        if (recent && recent.key === ordinaryKey && recent.input && job.revision > recent.owner.revision) {
          const prior = prepared;
          compare = prior && prior.owner === recent.owner && sameSnapshot(prior.snapshot, snapshot) &&
            prior.snapshot.project === snapshot.project
            ? prior.compare
            : unchangedOffsetFrames(recent.input.candidate.project, snapshot.project, job.shotId);
        }
        if (recent && !compare && (recent.key !== ordinaryKey || recent.owner.revision !== job.revision ||
            recent.dirty !== snapshot.dirty || recent.project.deref() !== snapshot.project)) releaseRecent();
        if (await reuseObservation(job, projectRoot, snapshot, cmd, times, prepareOutput, ordinaryKey, ordinaryEpoch, partial, priority, compare)) {
          detached = true;
          if (!job.cancelling) terminal = 'completed';
          return;
        }
        if (job.cancelling) return;
        if (recent && (!recent.freeze.media.canAttach() || recent.owner.consumerCancelled || recent.owner.status !== 'completed' ||
            ordinaryEpoch !== readVisualEpoch?.())) releaseRecent();
        resident = recent?.input;
        if (!recent) partial.clear();
        // Every new render gets a private destination. Keep the retry lease
        // only when the verified stills cannot be carried directly.
        stageFreeze = recent?.freeze ?? {
          candidateId: job.id, leases: new Map(), budget: OBSERVATION_IMAGE_BUDGET,
          media: new FrozenObservationMedia(mediaReader, 0, true, true),
          invalidate: () => { recent = undefined; },
        };
        job.ordinaryMedia = stageFreeze.media;
      }
      const outputPath = await prepareOutput();
      if (job.cancelling || !job.parent || !job.parentIdentity) return;
      const pngSequence = { shotId: cmd.shotId, transparent: job.renderSettings.transparent };
      // The same candidate/range can span target, short-window and remainder
      // jobs. Keep its formal frozen input, not its old output authorization.
      // Each stage still acquires verified handles, an independent destination,
      // and the single existing renderer turn.
      let priorFreeze = stageFreeze?.leases.get(stageFreeze.candidateId);
      const freezeEpoch = stageFreeze && readVisualEpoch?.();
      const candidateId = stageFreeze?.candidateId;
      const scope = editorial?.scope ?? { kind: 'shot' as const, shotId: cmd.shotId };
      const scopeKey = JSON.stringify([scope, pngSequence, job.renderSettings, cmd.cameraMode ?? 'static']);
      if (priorFreeze && stageFreeze) {
        if (priorFreeze.epoch !== freezeEpoch) {
          stageFreeze.invalidate('The rendering context changed during the staged observation.');
          throw new Error('The rendering context changed; request a fresh observation.');
        }
        if (priorFreeze.scopeKey !== scopeKey || !(await workspace.getSnapshotRetryStatus(priorFreeze.snapshotId)).available) {
          // Do not let the fallback read the previous source bytes after an
          // actual external edit or a failed source proof.
          if (await stageFreeze.media.verifyStillSources(projectRoot, snapshot.project, priorFreeze.manifest) !== 'verified') {
            stageFreeze.invalidate('The frozen observation source changed during the staged observation.');
            throw new Error('The frozen observation source changed; request a fresh observation.');
          }
          stageFreeze.leases.delete(stageFreeze.candidateId);
          await workspace.finalizeCandidateExport(priorFreeze.snapshotId);
          priorFreeze = undefined;
        }
      }
      if (job.cancelling) return;
      const acquire = async (loan?: StageFreezeLease) => {
        if (resident) {
          // Only the bounded in-memory stills survive. The live project,
          // snapshot ID and private destination all belong to this capture.
          const candidate = await workspace.retargetFrozen({
            ...resident.candidate, project: snapshot.project, snapshotId: randomUUID(), jobId: randomUUID(),
            attemptId: job.id, revision: snapshot.revision, dirtyAtCapture: snapshot.dirty,
            capturedAt: new Date().toISOString(),
          }, outputPath);
          if (!sameSnapshot(getIdentity(projectRoot), snapshot) || getSnapshot(projectRoot)?.project !== snapshot.project) {
            throw Error('The observation source changed during preparation.');
          }
          job.snapshotId = candidate.snapshotId;
          detached = true; // No preparation-store entry for the detached input.
          return { candidate, media: resident.media };
        }
        const selected = await workspace.selectOutput({
          projectRoot, projectId: job.projectId, projectName: snapshot.project.name, openInstanceId: job.instanceId, pngSequence,
          ...(loan && { snapshotId: loan.snapshotId }),
        }, outputPath);
        if (selected.status !== 'selected') {
          if (selected.status === 'blocked') job.issues = [selected.issue];
          else job.cancelling = true;
          return;
        }
        selectionId = selected.selectionId;
        if (loan) job.snapshotId = loan.snapshotId;
        if (job.cancelling) return;
        if (!job.snapshotId) {
          const prepareStart = performance.now();
          const prepared = await workspace.prepare({
            selectionId, attemptId: job.id, projectRoot, projectId: job.projectId, openInstanceId: job.instanceId,
            revision: job.revision, dirty: snapshot.dirty, project: snapshot.project, cameraMode: cmd.cameraMode ?? 'static',
            scope, output: job.renderSettings,
          });
          if (job.timing) job.timing.prepareMs = performance.now() - prepareStart;
          if (prepared.status !== 'PREPARATION_READY') {
            if (prepared.status === 'BLOCK') {
              job.issues = prepared.issues;
              if (editorial) job.error = prepared.issues[0]?.problem;
            } else job.cancelling = true;
            return;
          }
          job.snapshotId = prepared.candidate.snapshotId;
        }
        if (job.cancelling) return;
        const acquireStart = performance.now();
        const candidate = await workspace.acquireCandidateForExport(job.snapshotId);
        if (job.timing) job.timing.acquireMs = performance.now() - acquireStart;
        return candidate;
      };
      const frozen = await acquire(priorFreeze).catch(async error => {
        // This is an optimization, not a new preparation gate. Rebuild from
        // the current candidate on an unavailable or incompatible freeze,
        // never on changed output authorization or a stale source.
        const baseline = job.rehearsal?.baseline ?? (ordinaryKey ? snapshot : undefined);
        if (!priorFreeze || !stageFreeze || job.cancelling || !baseline ||
            !sameSnapshot(getIdentity(projectRoot), baseline) ||
            !(error instanceof Error) || !['PROJECT_SNAPSHOT_CHANGED', 'EXPORT_SNAPSHOT_UNAVAILABLE',
              'FROZEN_MEDIA_UNAVAILABLE', 'FROZEN_MEDIA_CHANGED'].includes(error.message)) throw error;
        if (await stageFreeze.media.verifyStillSources(projectRoot, snapshot.project, priorFreeze.manifest) !== 'verified') {
          stageFreeze.invalidate('The frozen observation source changed during the staged observation.');
          throw error;
        }
        stageFreeze.leases.delete(stageFreeze.candidateId);
        await workspace.finalizeCandidateExport(priorFreeze.snapshotId);
        job.snapshotId = undefined;
        priorFreeze = undefined;
        return acquire();
      });
      if (!frozen || job.cancelling) return;
      if (!resident && stageFreeze && freezeEpoch && freezeEpoch === readVisualEpoch?.() && !frozen.candidate.stageSize &&
          frozen.media.every(isFrozenStill) && frozen.candidate.totalMediaBytes <= stageFreeze.budget -
            [...stageFreeze.leases.entries()].reduce((sum, [id, lease]) => sum + (id === candidateId ? 0 : lease.bytes), 0)) {
        const proof = await stageFreeze.media.verifyStillSources(projectRoot, snapshot.project, frozen.candidate.mediaManifest);
        if (proof === 'changed') {
          stageFreeze.invalidate('The frozen observation source changed during the staged observation.');
          throw new Error('The frozen observation source changed; request a fresh observation.');
        }
        if (proof === 'verified') {
          keepFreeze = { snapshotId: job.snapshotId!, epoch: freezeEpoch, scopeKey,
            manifest: frozen.candidate.mediaManifest, bytes: frozen.candidate.totalMediaBytes };
        }
      }
      if (priorFreeze && !keepFreeze) {
        stageFreeze?.invalidate('The frozen observation source or rendering context could not be verified.');
        throw new Error('The frozen observation source or rendering context changed; request a fresh observation.');
      }
      if (job.timing) {
        job.timing.pictureFreezeMs = Math.round(performance.now() - freezeStarted);
        job.timing.frozenInput = priorFreeze || resident ? 'reused' : 'built';
      }
      if (job.cancelling) return;
      // Each admitted still independently freezes its actual media. Only a request
      // admitted while its matching owner is pending may borrow a verified result.
      if (job.stillScope && job.stillEpoch && job.stillEpoch === readVisualEpoch?.() &&
          !frozen.candidate.stageSize && frozen.media.every(isFrozenStill)) {
        const candidate = frozen.candidate;
        job.stillKey = createHash('sha256').update(JSON.stringify([
          candidate.project, candidate.mediaManifest.map(entry => [entry.assetId, entry.kind, entry.sourceRelativePath,
            entry.mimeType, entry.sha256, entry.byteLength, entry.usages]), candidate.renderSettings, candidate.cameraMode,
          candidate.scope, candidate.supportProfile, candidate.pngSequence, candidate.dialogueSilence,
        ])).digest('hex');
        const source = job.stillSource;
        if (source?.status === 'completed' && source.stillKey === job.stillKey &&
            source.flatRendererEpoch === job.stillEpoch && source.frames?.length === 1 &&
            verifiedFrameReader(source)(source.frames[0]!.path)) {
          await clearObservation(job);
          if (!job.cancelling && job.stillEpoch === readVisualEpoch?.() &&
              verifiedFrameReader(source)(source.frames[0]!.path)) {
            job.parent = source.parent;
            job.parentIdentity = source.parentIdentity;
            job.owned = source.owned;
            job.outputPath = source.outputPath;
            job.frames = source.frames;
            job.stillBorrowed = true;
            terminal = 'completed';
            return;
          }
          // The temporary target was removed, so do not attempt a capture there.
          throw new Error('The shared still changed during delivery; request a fresh observation.');
        }
      }
      // Freeze at the requested revision while background rendering continues.
      // One batch gets a turn between completed frames (or at the encode
      // tail), never a second renderer or an in-flight capture.
      let releaseRenderer: (() => void) | void = undefined;
      let finishReview: (() => void) | undefined;
      let completed: Awaited<ReturnType<RendererOwner['startPngSequenceExport']>['completion']>;
      try {
        releaseRenderer = await claimRenderer(job, priority);
        if (job.cancelling) return;
        if (job.allowPartialFrames && job.rehearsal && !sameSnapshot(getIdentity(projectRoot), job.rehearsal.baseline)) {
          throw new Error('The Project identity changed while waiting for the renderer.');
        }
        if (!canLeaseRenderer()) throw new Error('The formal renderer is busy.');
        // Keep the formal hidden renderer warm across consecutive observation
        // and rehearsal turns rather than cold-booting Chromium each turn.
        finishReview = beginBoundedRendererReuse?.();
        // ExportService owns hidden render exclusivity, PNG capture, and output publication.
        const epoch = job.allowPartialFrames || job.stillKey ? readVisualEpoch?.() : undefined;
        // The private full-contour lane uses the existing formal Stage size
        // override with the exact output dimensions prepared for this lane.
        // No fit, camera change, snapshot mutation or reusable public raster.
        // Automatic follow keeps the complete panorama for reframing. Restrict
        // repaint eligibility to this private capture, never the shared freeze.
        const follow = job.followTargets?.length && !editorial && !job.region && !cmd.layerIds;
        // Retain only private bytes from a first, bounded direct batch. A
        // detached copy keeps a small PNG from pinning the whole worker buffer.
        if (ordinaryKey && !recent && times.length > 1 && times.length <= MAX_OBSERVATION_SAMPLES) {
          initialPng = new ExportVisualCache(OBSERVATION_IMAGE_BUDGET);
        }
        const capture = job.silhouetteStageSize ? { ...frozen,
          candidate: { ...frozen.candidate, stageSize: job.silhouetteStageSize } }
          : follow ? { ...frozen, followObservation: true as const }
          : ordinaryKey && ordinaryEpoch === readVisualEpoch?.()
            ? { ...frozen, observationBatch: {
              pngs: partial,
              onPng: initialPng && ((index: number, bytes: Uint8Array) => {
                if (bytes.byteLength <= OBSERVATION_IMAGE_BUDGET) initialPng?.retain(String(times[index]!), new Uint8Array(bytes));
              }),
              onDirectComplete: (local: boolean) => { direct = true; localShot = local; },
            } }
            : frozen;
        const checkOutput = resident ? () => assertFrozenOutputUnchanged(frozen.candidate)
          : () => workspace.assertOutputTargetUnchanged(job.snapshotId!);
        const native = job.silhouetteWindow
          ? exporter.startPngSequenceExport(capture, checkOutput, times, job.region, true)
          : exporter.startPngSequenceExport(capture, checkOutput, times, job.region);
        job.nativeJobId = native.jobId;
        const captureStarted = performance.now();
        completed = await native.completion;
        if (job.timing) job.timing.pictureCaptureMs = Math.round(performance.now() - captureStarted);
        if (epoch && epoch === readVisualEpoch?.()) job.flatRendererEpoch = epoch;
      } finally { finishReview?.(); releaseRenderer?.(); }
      const verifyStarted = performance.now();
      if (completed.outputPath !== outputPath ||
          !sameDirectoryIdentity(await lstat(job.parent, { bigint: true }).catch(() => null), job.parentIdentity)) {
        throw new Error('The completed observation directory does not belong to this capture.');
      }
      const directory = await lstat(outputPath, { bigint: true });
      if (!directory.isDirectory()) throw new Error('The completed observation directory is unavailable.');
      const owned: OwnedFrames = { directory: completed.outputPath, identity: directory, files: new Map() };
      job.owned = owned;
      const { width, height } = job.region ?? frozen.candidate.renderSettings;
      // Wait for every stat before evaluating metadata so failure cleanup can collect all verified files.
      const artifacts = await Promise.all(times.map(async (_, index) => {
        const file = path.join(completed.outputPath, formatFrameFileName(index));
        const stat = await lstat(file, { bigint: true }).catch(() => null);
        if (!stat?.isFile()) return null;
        owned.files.set(file, stat);
        return stat.size > 0n ? file : null;
      }));
      const captures = times.flatMap((shotTimeMs, index) => {
        const file = artifacts[index];
        if (!file && !job.allowPartialFrames) throw new Error('A completed observation frame is missing.');
        return file ? [{ path: file, width, height, shotTimeMs }] : [];
      });
      if (!captures.length) throw new Error('No completed observation frames are available.');
      if (captures.length < times.length) job.error = 'Some observation frames are missing.';
      if (job.cancelling) return;
      if (editorial) {
        job.frames = captures.map(({ shotTimeMs: timeMs, ...frame }) => {
          const position = mapProjectTime(frozen.candidate.project, timeMs), shot = position.shot;
          if (!shot) throw new Error('该画格没有可核实的出镜。');
          const camera = prepareShotCamera(frozen.candidate.project, shot, frozen.candidate.cameraMode);
          const frameIndex = Math.round(timeMs * frozen.candidate.project.fps / 1000);
          return { ...frame, ...evaluateSample(frozen.candidate.project, shot, position.shotLocalTimeMs, camera, undefined),
            frameIndex, editorial: { timeMs, shotId: shot.id, occurrenceId: position.occurrenceId } };
        });
      } else {
        const shot = frozen.candidate.project.shots.find(shot => shot.id === cmd.shotId)!;
        const layerIds = cmd.layerIds ? new Set(cmd.layerIds) : undefined;
        const cameraAt = prepareShotCamera(frozen.candidate.project, shot, frozen.candidate.cameraMode);
        if (job.recordMotionFrames && job.flatRendererEpoch && !frozen.candidate.stageSize && !job.region && !cmd.layerIds) {
          const proof = observationMotionProof(frozen.candidate.project, shot);
          const canRecord = proof && frozen.media.every(isFrozenStill) && proof.assets.every(asset =>
            frozen.candidate.mediaManifest.some(item => item.assetId === asset.id && item.sha256 === asset.sha256));
          if (canRecord) {
            try {
              const keyFor = observationMotionKey(frozen.candidate, shot, proof);
              job.motionFrameKeys = new Map(captures.flatMap(({ shotTimeMs }) => {
                const key = keyFor?.(shotTimeMs);
                return key ? [[shotTimeMs, key] as const] : [];
              }));
            } catch { /* A missing proof must never fail normal capture. */ }
          }
        }
        job.frames = captures.map(frame => ({ ...frame, ...evaluateSample(frozen.candidate.project, shot, frame.shotTimeMs, cameraAt, layerIds,
          job.followTargets ? { targets: job.followTargets, output: job.renderSettings } : undefined, job.fixedSupport, undefined, job.loopSeam, job.jointContinuity) }));
      }
      if (job.trajectory) job.geometry = geometryFromSamples(frozen.candidate.project, job.frames);
      if (job.frames && prior?.frames && prior.snapshotId && cmd.compareToJobId) {
        const pairs = job.frames.map((after, index): PairedFrame => {
          const before = prior.frames![index]!;
          const { sampledLayerIds, truncated } = compareLayers(before, after);
          return { shotTimeMs: after.shotTimeMs, beforePath: before.path,
            afterPath: after.path, stateChanges: { camera: JSON.stringify(before.state.camera) !== JSON.stringify(after.state.camera),
              sampledLayerIds, truncated } };
        });
        job.comparison = { jobId: prior.id, snapshotId: prior.snapshotId, revision: prior.revision, frames: pairs };
      }
      if (job.timing) job.timing.pictureVerifyMs = Math.round(performance.now() - verifyStarted);
      // A saved window may audition only inside its approved interval, including a clipped final frame.
      // Freeze the formal audio mix independently of the PNG-only snapshot; its
      // manifest must still match the saved project's declared bytes.
      if (job.protectedWindow && job.saved?.approvedEndMs !== undefined && job.saved.soundScope !== 'none' && exporter.renderObservationSoundtrack) {
        const project = editorialView(snapshot.project);
        const shot = project.shots.find(row => row.id === job.shotId)!;
        const startMs = times[0]!;
        const lastMs = times.at(-1)!;
        // Continuous playback uses one formal mix for the approved sample,
        // not independently trimmed/resampled audio at every picture seam.
        const whole = job.saved.soundScope === 'approved-range';
        const endMs = Math.min(whole ? job.saved.approvedEndMs
          : frameTimeMs(frameIndexForTimeMs(lastMs, project.fps) + 1, project.fps),
          job.saved.approvedEndMs, shot.durationMs);
        // If even PCM16 mono cannot fit the existing read ceiling, avoid
        // starting the full mix. Actual channels and header still obey the
        // same byte limit when delivered; bounded manual windows remain.
        const fits = !whole || (endMs - startMs) * 48 * 2 + 44 <= SAVED_OBSERVATION_READ_BYTES;
        if (lastMs < endMs && fits && await canDeliver(job)) {
          const shotScope = resolveExportScope(project, { kind: 'shot', shotId: shot.id });
          const scope = { kind: 'range' as const, startMs: shotScope.startMs + startMs, endMs: shotScope.startMs + endMs };
          if (selectExportAudioGroups(project, resolveExportScope(project, scope)).some(group => group.clips.length)) {
            const audioStore = makePreparation(OBSERVATION_IMAGE_BUDGET, undefined, { root: projectRoot, baseline: snapshot, project });
            let audioSelection: string | undefined;
            let audioSnapshot: string | undefined;
            try {
              const selected = await audioStore.selectOutput({ projectRoot, projectId: job.projectId, projectName: project.name,
                openInstanceId: job.instanceId }, path.join(outputPath, 'soundtrack-plan.mp4'));
              if (selected.status !== 'selected') throw new Error('Audio selection unavailable');
              audioSelection = selected.selectionId;
              const ready = await audioStore.prepare({ selectionId: audioSelection, attemptId: randomUUID(), projectRoot,
                projectId: job.projectId, openInstanceId: job.instanceId, revision: snapshot.revision, dirty: false,
                project, cameraMode: cmd.cameraMode ?? 'static', scope }, { audioBus: 'mix' });
              if (ready.status !== 'PREPARATION_READY') throw new Error('Audio preparation unavailable');
              audioSnapshot = ready.candidate.snapshotId;
              if (ready.candidate.mediaManifest.some(entry =>
                project.assets.find(asset => asset.id === entry.assetId)?.sha256 !== entry.sha256)) throw new Error('Audio source changed');
              const input = await audioStore.acquireCandidateForExport(audioSnapshot);
              const file = path.join(outputPath, 'soundtrack-' + randomUUID() + '.wav');
              if (!job.cancelling && await canDeliver(job) &&
                  await exporter.renderObservationSoundtrack(input, file, AbortSignal.timeout(30_000))) {
                const stat = await lstat(file, { bigint: true });
                if (stat.isFile() && job.owned && sameDirectoryIdentity(await lstat(outputPath, { bigint: true }), job.owned.identity)) {
                  job.owned.files.set(file, stat);
                  if (await canDeliver(job)) job.soundtrack = { path: file, startMs, endMs };
                }
              }
            } catch { /* A missing or unsupported soundtrack never implies that the picture is unavailable. */ }
            finally {
              if (audioSnapshot) await audioStore.finalizeCandidateExport(audioSnapshot).catch(() => undefined);
              else if (audioSelection) await audioStore.discard(audioSelection).catch(() => undefined);
            }
          }
        }
      }
      if (stageFreeze && keepFreeze) {
        if (keepFreeze.epoch !== readVisualEpoch?.() ||
            await stageFreeze.media.verifyStillSources(projectRoot, snapshot.project, keepFreeze.manifest) !== 'verified') {
          stageFreeze.invalidate('The frozen observation source or rendering context changed during capture.');
          // A normal job already captured its authorized frozen revision. A
          // later file change invalidates its next loan, not those pixels.
          if (!ordinaryKey || ((direct || job.region) && partial.size)) {
            throw new Error('The frozen observation source or rendering context changed; request a fresh observation.');
          }
          keepFreeze = undefined;
        }
      }
      if (job.cancelling) return;
      job.outputPath = completed.outputPath;
      if (resident || ((direct || job.region) && partial.size)) {
        if (ordinaryEpoch !== readVisualEpoch?.() || !job.ordinaryMedia?.canAttach() ||
            (resident && (!sameSnapshot(getIdentity(projectRoot), snapshot) || getSnapshot(projectRoot)?.project !== snapshot.project))) {
          throw Error('The inputs changed while completing a partial observation.');
        }
        if ((direct || job.region) && partial.size && job.timing) job.timing.reusedFrames = partial.size;
      }
      if (!disposed && ordinaryKey && ordinaryEpoch && stageFreeze && (resident || (keepFreeze && stageFreeze.media.canAttach()))) {
        const input = direct && !priorFreeze && !frozen.candidate.dialogueSilence &&
          frozen.candidate.cameraMode === 'static' && frozen.candidate.totalMediaBytes <= OBSERVATION_IMAGE_BUDGET &&
          isDeepStrictEqual(frozen.candidate.project, snapshot.project)
          ? { ...frozen, candidate: { ...frozen.candidate, project: snapshot.project } } : undefined;
        recent = { key: ordinaryKey, dirty: snapshot.dirty, project: new WeakRef(snapshot.project), owner: job,
          direct, localShot, freeze: stageFreeze, input, epoch: ordinaryEpoch, completedAt: performance.now(),
          png: !compare && recent?.key === ordinaryKey && ((direct && recent.direct) || job.region)
            ? recent.png : direct && initialPng ? initialPng : new ExportVisualCache(OBSERVATION_IMAGE_BUDGET) };
        if (direct && compare) {
          for (const [index, bytes] of partial) recent.png.retain(String(times[index]!), bytes);
        }
        if (input) keepFreeze = undefined; // Resident bytes replace the retry lease.
      }
      terminal = 'completed';
    } catch (error) {
      job.error = error instanceof Error ? error.message : 'Formal frame observation did not complete.';
    } finally {
      if (terminal !== 'completed') {
        terminal = job.cancelling || (job.nativeJobId && exporter.getJob(job.nativeJobId)?.status === 'cancelled') ? 'cancelled' : 'failed';
        await clearObservation(job);
      }
      if (disposed && job.ordinaryMedia) keepFreeze = undefined;
      delete job.ordinaryMedia;
      if (job.snapshotId && !detached) {
        try {
          if (stageFreeze && keepFreeze && terminal === 'completed' && keepFreeze.epoch === readVisualEpoch?.()) {
            await workspace.retainCandidateForRetry(job.snapshotId);
            stageFreeze.leases.set(stageFreeze.candidateId, keepFreeze);
          } else {
            stageFreeze?.leases.delete(stageFreeze.candidateId);
            await workspace.finalizeCandidateExport(job.snapshotId);
          }
        } catch (error) {
          stageFreeze?.leases.delete(stageFreeze.candidateId);
          job.error ??= error instanceof Error ? error.message : 'Observation snapshot cleanup failed.';
          await workspace.finalizeCandidateExport(job.snapshotId).catch(() => undefined);
        }
      } else if (selectionId) await workspace.discard(selectionId).catch(() => false);
      if (terminal === 'completed' && job.qa && job.qaCaptureKeys && job.frames?.length === job.qaCaptureKeys.length) {
        // Compare actual captures in retained receipts. A reviewed skip has no new pixels.
        const previous = new Set<string>();
        for (const other of jobs.values()) {
          if (other.status !== 'completed' || other.consumerCancelled || comparisonExpired.has(other) || !other.qaCaptureKeys ||
              other.frames?.length !== other.qaCaptureKeys.length || other.projectId !== job.projectId ||
              other.instanceId !== job.instanceId || other.shotId !== job.shotId) continue;
          for (const key of other.qaCaptureKeys) previous.add(key);
        }
        job.qa.repeatFetchCount = job.qaCaptureKeys.filter(key => previous.has(key)).length;
      }
      job.status = terminal;
      delete job.saved;
      delete job.rehearsal;
      if (active === job) active = undefined;
      if (jobs.get(job.id) === job) {
        job.expiry = setTimeout(() => retire(job), retentionMs);
        job.expiry.unref();
      }
    }
  }

  const describeProgress = (job: Job) => {
    if (job.consumerCancelled) return { jobId: job.id, kind: 'frame-observation', status: 'cancelled', cancelling: false };
    if (!job.authorization) return describe(job);
    // A protected observation can publish its identity and progress before
    // authorization, but not scene data, diagnostics or artifact locations.
    return { jobId: job.id, kind: 'frame-observation', status: job.status,
      cancelling: job.cancelling && job.status === 'running' };
  };
  const canDeliver = async (job: Job) =>
    (!job.authorization || await job.authorization.isCurrent().catch(() => false)) &&
    jobs.get(job.id) === job;

  /** One authorization and one live baseline. The ordinary observation owner retains all
   * files and handles, including those reused after an unrelated edit. */
  async function requestStoryboard(cmd: ObservationCommand, root: string, connected = () => true,
    reauthorize?: () => Promise<DesktopAutomationResult | undefined>,
    readFaceBudget?: (scope: FaceRepairScope) => Promise<{ consumed: number; stopped?: string }>): Promise<DesktopAutomationResult> {
    const started = performance.now();
    const baseline = getSnapshot(root);
    if (!baseline || baseline.openInstanceId !== cmd.session.instanceId || baseline.project.id !== cmd.session.projectId)
      return fail('STALE_SESSION', 'Open the requested storyboard project.');
    const epoch = readVisualEpoch?.();
    const current = () => connected() && !disposed && cmd.expectedRevision === baseline.revision &&
      sameSnapshot(getIdentity(root), baseline) && getSnapshot(root)?.project === baseline.project && epoch === readVisualEpoch?.();
    const conflict = () => fail('REVISION_CONFLICT', 'Storyboard inputs changed. Read the current session and restart the overview.');
    if (!current()) return conflict();
    const project = baseline.project;
    const rows = [{ shotId: cmd.shotId, frameIndex: cmd.samples.kind === 'frames' ? cmd.samples.frameIndexes[0] : undefined,
      qa: cmd.qa }, ...cmd.storyboard ?? []];
    const taskReader = MainProjectAssetReader.createTaskScoped({ projectRoot: root, projectId: project.id }, OBSERVATION_IMAGE_BUDGET / 2);
    const taskWorkspace = makePreparation(OBSERVATION_IMAGE_BUDGET / 2, taskReader);
    const delta = new DeltaVisualQaService();
    const owners = new Map<string, Job>();
    const held = new Set<Job>();
    const hold = (job: Job) => {
      held.add(job);
      comparisonUses.set(job, (comparisonUses.get(job) ?? 0) + 1);
      owners.set(job.shotId, job);
    };
    const sources = new Map<string, ObservationSourceFile | undefined>();
    const valid = (job: Job) => job.status === 'completed' && !job.consumerCancelled && !comparisonExpired.has(job) &&
      jobs.get(job.id) === job && job.frames?.length === 1 && !!verifiedFrameReader(job)(job.frames[0]!.path);
    const frameOf = (job: Job) => {
      const { path: thumbnailPath, width, height } = job.frames![0]!;
      return { thumbnailPath, width, height };
    };
    try {
      const slots: Array<{ target: QaFrameTarget; key: string;
        child: ObservationCommand; index: number; frameIndex: number; plan?: ReturnType<typeof planStoryboardQa>; unverified?: boolean;
        qa: ObservationCommand['qa']; reasons: string[] }> = [];
      for (const row of rows) {
        const index = project.shots.findIndex(shot => shot.id === row.shotId);
        const shot = project.shots[index];
        if (!shot) return fail('NOT_FOUND', 'A selected storyboard shot is absent.');
        const event = row.frameIndex === undefined ? selectRankedQaTimes(shot, 1)[0] : undefined;
        let frameIndex = row.frameIndex ?? frameIndexForTimeMs(event![0], project.fps);
        if (event && frameIndex > 0 && frameTimeMs(frameIndex, project.fps) >= shot.durationMs) frameIndex--;
        const samples = { kind: 'frames' as const, frameIndexes: [frameIndex] };
        const child = { ...cmd, shotId: row.shotId, jobId: randomUUID(), samples, storyboard: undefined, qa: undefined };
        const time = frameTimeMs(frameIndex, project.fps);
        if (!Number.isSafeInteger(time) || time >= shot.durationMs) {
          // An exact frame can disappear after retiming. Do not clamp it onto a
          // different image or poison the remaining slots in this observation.
          slots.push({ child, index, frameIndex, qa: undefined, reasons: [], key: '', target: {
            slotId: shot.id, shotId: shot.id, shotName: shot.name, shotTimeMs: time, visualFingerprint: child.jobId } });
          continue;
        }
        const { scope, inputs, missing, unverified } = await storyboardBasis(root, project, shot, cmd, child.jobId, sources);
        if (!current()) return conflict();
        const plan = planStoryboardQa(project, { ...child, qa: row.qa }, [time], scope, inputs, missing);
        const target = { ...plan.targets[0]!, slotId: row.shotId,
          visualFingerprint: createHash('sha256').update(JSON.stringify([plan.inputFingerprint, plan.targets[0]!.visualFingerprint,
            cmd.session, missing ? child.jobId : epoch ?? child.jobId])).digest('hex') };
        const key = buildDeltaQaFrameKey(target);
        const retained = [...jobs.values()].find(job => job.storyboard?.picture === target.visualFingerprint && valid(job));
        if (retained) {
          hold(retained);
          const review = row.qa?.review;
          const verdict = retained.storyboard?.key !== key ? undefined :
            review?.key === key ? { verdict: review.verdict, notes: review.notes } : retained.storyboard.verdict;
          delta.retain(target, frameOf(retained), verdict);
        }
        slots.push({ target, key, child, index, frameIndex, plan, unverified, qa: row.qa, reasons: event ? [...event[1]] : [] });
      }
      let overviewPngBase64: string | undefined;
      let overviewDecodes = 0;
      const failures = new Map<string, string>();
      const originals = new Map<string, { jobId: string; sha256: string }>();
      const localReviewSlots = new Set(rows.filter(row => row.qa?.verifyOriginal).map(row => row.shotId));
      const setupMs = performance.now() - started;
      const report = await delta.runBatch({
        localReviewSlots,
        reviewCaptured: async candidates => {
          for (const { target } of candidates) {
            const slot = slots.find(item => item.target.slotId === target.slotId)!;
            if (!current()) break;
            // The batch overview is never evidence for an edit. Retain the actual
            // original frame under the native owner for a direct visual check.
            let owner = owners.get(target.slotId);
            if (!owner || owner.frames?.[0]?.width !== project.width || owner.frames[0].height !== project.height || cmd.region) {
              const original = { ...slot.child, jobId: randomUUID(), region: undefined,
                output: { width: project.width, height: project.height, transparent: cmd.output?.transparent } };
              const thumbnail = owner;
              const prior = thumbnail?.originalCapture?.deref();
              if (prior && valid(prior)) owner = prior;
              else {
                const result = request(original, root, undefined, taskWorkspace);
                owner = result.ok ? jobs.get(original.jobId) : undefined;
                if (!owner) continue;
                await owner.completion;
                if (!valid(owner)) continue;
                if (thumbnail) thumbnail.originalCapture = new WeakRef(owner);
              }
              held.add(owner);
              comparisonUses.set(owner, (comparisonUses.get(owner) ?? 0) + 1);
            }
            const frame = owner.frames?.[0];
            if (!frame || frame.width !== project.width || frame.height !== project.height) continue;
            const size = owner.owned?.files.get(frame.path)?.size;
            if (!size || size > 32n * 1024n * 1024n) continue;
            const bytes = await readCapturedFrame(owner, frame.path, undefined, { offset: 0, length: Number(size) });
            if (bytes) originals.set(target.slotId, { jobId: owner.id, sha256: createHash('sha256').update(bytes).digest('hex') });
          }
          return new Map<string, QaFrameVerdict>(); // Evidence only; no fabricated verdict.
        },
        title: 'Storyboard', targets: slots.map(slot => slot.target),
        captureBatch: async targets => {
          const captured = new Map<string, CapturedQaFrame>();
          for (const { slotId } of targets) {
            if (!current()) break;
            const { child, plan } = slots.find(slot => slot.target.slotId === slotId)!;
            if (!plan) {
              failures.set(slotId, 'Requested frame outside the current Shot duration.');
              continue;
            }
            const result = request(child, root, undefined, taskWorkspace);
            const job = result.ok && jobs.get(child.jobId);
            if (job) {
              await job.completion;
              if (valid(job)) {
                hold(job);
                captured.set(slotId, frameOf(job));
                continue;
              }
            }
            failures.set(slotId, !result.ok ? result.message : job && job.error || 'Frame unavailable');
          }
          return captured;
        },
        publishOverview: async entries => {
          if (!current()) return;
          const digests = new Map<string, string>();
          overviewPngBase64 = await storyboardOverview(entries.map(({ slotId }, i) => ({
            shotNumber: slots[i]!.index + 1, frameIndex: slots[i]!.frameIndex,
            read: async () => {
              const owner = owners.get(slotId);
              if (!owner) return;
              const file = owner.frames![0]!.path, size = owner.owned?.files.get(file)?.size;
              if (!size || size > 32n * 1024n * 1024n) throw Error('Storyboard image exceeds the inline budget.');
              const bytes = await readCapturedFrame(owner, file, undefined, { offset: 0, length: Number(size) });
              if (!bytes) throw Error('Storyboard frame changed.');
              const digest = createHash('sha256').update(bytes).digest('hex');
              if (owner.overviewTile?.digest === digest) return owner.overviewTile.pixels;
              digests.set(slotId, digest);
              overviewDecodes++;
              return bytes;
            },
            retain: pixels => {
              const owner = owners.get(slotId), digest = digests.get(slotId);
              if (owner && digest) owner.overviewTile = { digest, pixels };
            },
          }))).catch(() => undefined); // Original files and the existing CLI compositor remain available.
        },
      });
      if (!current()) return conflict();
      // Missing media can preclude a thumbnail. Only the formal bounded
      // expression policy may propose an original; no write in observe.frames.
      const checks = new Map<string, object>();
      for (const { target, qa, plan, unverified } of slots) {
        const probe = qa?.faceProbe;
        if (!probe || !plan || !current()) continue;
        if (unverified) {
          checks.set(target.shotId, { status: 'pending', reason: 'source-or-protection-unverified' });
          continue;
        }
        const shot = project.shots.find(item => item.id === target.shotId)!;
        const candidates = faceRepairTargetsAt(project, shot.id, target.shotTimeMs);
        const candidate = candidates.length === 1 ? candidates[0] : undefined;
        const focus = candidate?.scope;
        if (!focus || focus.expressionEventId !== probe.expressionEventId || focus.originalSha256 !== probe.originalSha256) {
          checks.set(shot.id, { status: 'pending', reason: candidates.length > 1 ? 'ambiguous-fix' : 'no-deterministic-fix' });
          continue;
        }
        const occurrence = candidate?.choices[0];
        const scope = { ...focus, maxAttempts: MAX_AUTONOMOUS_REPAIR_ROUNDS, protectedRanges: probe.protectedRanges,
          ...(occurrence && { occurrence: { sequenceId: occurrence.sequenceId, occurrenceId: occurrence.occurrenceId } }) };
        try {
          if (!faceRepairCaptureRange(project, scope)) {
            checks.set(shot.id, { status: 'pending', reason: 'no-bound-comparison' });
            continue;
          }
          const budget = await readFaceBudget?.(scope);
          if (!budget || budget.stopped) {
            checks.set(shot.id, { status: 'pending', reason: budget?.stopped ?? 'budget-unverified' });
            continue;
          }
          const eligible = evaluateAutonomousRepairEligibility({
            issueId: probe.expressionEventId, authorized: probe.allowVerifiedRestore === true,
            candidateFixCount: Math.max(1, candidate?.choices.length ?? 0),
            isFinalized: project.shotFinals?.some(row => row.shotId === shot.id),
            isManualEdited: shot.preservePerformance, hasActiveCreativeException: plan.issues.some(issue => !!issue.exceptionId) ||
              await faceRepairHasException(root, project, scope, plan.inputFingerprint),
            consecutiveRoundsUsed: budget.consumed,
          });
          if (!eligible.allowed) {
            checks.set(shot.id, { status: 'pending', reason: eligible.reason });
            continue;
          }
          await verifyFaceRepairMedia(root, project, scope);
          checks.set(shot.id, { status: 'candidate', scope, round: eligible.nextRound, requires: ['paired-frames-and-sound'] });
        } catch { checks.set(shot.id, { status: 'pending', reason: 'source-or-protection-unverified' }); }
      }
      const denied = await reauthorize?.();
      if (denied) return denied;
      if (!current() || [...held].some(owner => !valid(owner)) || [...sources].some(([file, source]) => source &&
        // A thumbnail may finish from its verified snapshot. A repair or review still needs a live witness.
        (!taskReader.hasFrozenImage(file) || slots.some(slot => slot.qa)) &&
        (!sameFileIdentity(localStat(source.path), source.stat) || !sameFileIdentity(localStat(source.requestedPath), source.stat)))) return conflict();
      const shots = report.entries.map((entry, i) => {
        const { child, target, key, index, frameIndex, plan, qa, reasons } = slots[i]!;
        const owner = owners.get(entry.slotId);
        const reviewed = entry.status === 'reused' && owner?.storyboard?.key === key &&
          (entry.verdict || qa?.reviewedKeys?.includes(key));
        if (owner) owner.storyboard = { picture: target.visualFingerprint, key, verdict: entry.verdict };
        const frame = owner?.frames?.[0];
        const needsContext = frame && (entry.verdict && entry.verdict.verdict !== 'pass' ||
          plan?.issues.some(issue => !issue.exceptionId));
        // Only ordinary source-shot clocks map directly to a project clip. Never
        // guess which occurrence is intended in a retimed editorial sequence.
        const span = needsContext && !project.activeEditorialSequenceId
          ? resolveExportScope(project, { kind: 'shot', shotId: entry.shotId }) : undefined;
        const scope = { session: cmd.session, expectedRevision: cmd.expectedRevision, cameraMode: cmd.cameraMode };
        return { shotId: entry.shotId, name: entry.shotName, index, frameIndex, reasons, jobId: owner?.id ?? child.jobId,
          snapshotId: owner?.snapshotId, capturedRevision: owner?.revision, status: entry.status,
          message: failures.get(entry.slotId), outputPath: owner?.outputPath, frames: frame ? [frame] : [],
          qa: { keys: frame ? [key] : [], inputFingerprint: plan?.inputFingerprint, issues: plan?.issues ?? [],
            preflightMs: plan?.preflightMs, pendingCount: reviewed && !needsContext ? 0 : 1, verdict: entry.verdict,
            ...(qa?.verifyOriginal && { originalEvidence: originals.get(entry.slotId) ?? null }),
            ...(qa?.faceProbe && { faceCheck: checks.get(entry.slotId) ?? { status: 'pending' } }),
            ...(needsContext && { followUp: {
              frameIndex, shotTimeMs: entry.shotTimeMs, required: ['original-picture', 'adjacent-sequence', 'synchronized-audio'],
              original: { ...scope, name: 'observe.frames', jobId: randomUUID(), shotId: entry.shotId, samples: child.samples,
                output: { width: project.width, height: project.height, transparent: cmd.output?.transparent } },
              ...(span && { adjacentWithAudio: { ...scope, name: 'observe.clip', jobId: randomUUID(),
                range: { startMs: Math.max(span.startMs, span.startMs + entry.shotTimeMs - 500),
                  endMs: Math.min(span.endMs, span.startMs + entry.shotTimeMs + 500) } }, requiresOutputPath: true }),
              repair: checks.get(entry.slotId) ?? { status: 'pending', reason: 'not-authorized' },
              automaticEdit: false } }) } };
      });
      return ok({ kind: 'storyboard', session: cmd.session, revision: baseline.revision, shots, overviewPngBase64, overviewDecodes,
        capturedCount: report.capturedCount, pendingCount: report.pendingCount, reusedCount: report.reusedCount,
        repeatFetchCount: report.repeatFetchCount, aiObservationCount: report.aiObservationCount,
        overviewReadyMs: overviewPngBase64 ? Math.round(setupMs + report.overviewReadyMs) : null,
        fullReviewMs: localReviewSlots.size && originals.size === localReviewSlots.size ? Math.round(setupMs + report.fullReviewMs) : null });
    } catch (error) {
      return current() ? fail('INVALID_REQUEST', error instanceof Error ? error.message : 'Invalid storyboard.') : conflict();
    } finally {
      taskReader.dispose();
      for (const owner of held) releaseComparisonSource(owner);
    }
  }

  function request(cmd: ObservationCommand, projectRoot: string, saved?: SavedObservation, workspace = preparation): DesktopAutomationResult {
    const signature = JSON.stringify([cmd, saved?.root, saved?.sourceVersion, saved?.authorization?.key, saved?.approvedEndMs, saved?.soundScope]);
    const existing = jobs.get(cmd.jobId);
    if (consumers.has(cmd.jobId)) return fail('INVALID_REQUEST', 'This jobId belongs to another observation.');
    const batch = batches.get(cmd.jobId);
    if (batch) return batch.silhouette?.requestSignature === signature ? ok(describeSilhouette(batch, batch.silhouette))
      : fail('INVALID_REQUEST', 'This jobId belongs to another observation.');
    if (existing) return existing.signature === signature ? ok(describeProgress(existing))
      : fail('INVALID_REQUEST', 'This jobId is already assigned to a different observation.');
    const geometryOnly = cmd.delivery === 'geometry';
    if (cmd.qa && (saved || geometryOnly || cmd.silhouetteProbe || cmd.compareToJobId || cmd.samples.kind === 'sequence')) {
      return fail('INVALID_REQUEST', 'Storyboard checks require ordinary frames of the open project.');
    }
    if (cmd.samples.kind === 'silhouette-window' && !cmd.silhouetteProbe) return fail('INVALID_REQUEST', 'Silhouette window requires a native silhouette probe.');
    if ((cmd.samples.kind === 'reach-window' && (!geometryOnly || !cmd.reachProbe)) || (geometryOnly && (cmd.region || cmd.output || cmd.compareToJobId)) || (!geometryOnly && cmd.reachProbe)) {
      return fail('INVALID_REQUEST', 'Geometry observation has no pixels, output settings, crop, or image comparison.');
    }
    if (disposed || (!geometryOnly && !canLeaseRenderer() && !waitForRenderer)) {
      return fail('UNAVAILABLE', 'The formal renderer is unavailable in the current environment.');
    }
    const snapshot = saved?.snapshot ?? getSnapshot(projectRoot);
    if (!snapshot || snapshot.project.id !== cmd.session.projectId || snapshot.openInstanceId !== cmd.session.instanceId) {
      return fail('STALE_SESSION', 'The Main observation snapshot is not available for this Project.');
    }
    if (snapshot.revision !== cmd.expectedRevision) return fail('REVISION_CONFLICT', 'Read the synchronized Project revision before observing.');
    const shot = snapshot.project.shots.find(shot => shot.id === cmd.shotId);
    if (!shot || cmd.layerIds?.some(id => !shot.layers.some(layer => layer.id === id))) {
      return fail('NOT_FOUND', 'The requested Shot or Layer does not exist in this Project revision.');
    }
    let times: number[];
    let milestones: Milestone[] | undefined;
    try {
      if (cmd.samples.kind === 'milestones') {
        const limit = cmd.samples.limit ?? 6;
        if (!Number.isSafeInteger(limit) || limit < 2 || limit > MAX_OBSERVATION_SAMPLES) throw new Error('Milestone limit must be two to twelve samples.');
        milestones = milestoneSamples(shot, snapshot.project.fps, limit, cmd.layerIds);
        times = milestones.map(sample => sample.timeMs);
      } else {
        const longSequence = !saved && !geometryOnly && !cmd.silhouetteProbe && !cmd.compareToJobId &&
          cmd.samples.kind === 'sequence';
        times = observationTimes(cmd.samples, shot.durationMs, snapshot.project.fps,
          longSequence ? MAX_OBSERVATION_SEQUENCE_FRAMES : MAX_OBSERVATION_SAMPLES);
        const size = cmd.output ?? DEFAULT_OBSERVATION_OUTPUT_SIZE;
        if (longSequence && size.width * size.height * times.length > BATCH_OBSERVATION_PIXELS) {
          throw Error('Observation sequence exceeds the composed pixel budget.');
        }
      }
    } catch (error) { return fail('INVALID_REQUEST', (error as Error).message); }
    if (cmd.silhouetteProbe) {
      if (saved || times.length > (cmd.samples.kind === 'silhouette-window' ? MAX_SILHOUETTE_WINDOW_FRAMES : MAX_OBSERVATION_SAMPLES) || new Set(times).size !== times.length || snapshot.project.width * snapshot.project.height > 1920 * 1080 ||
          cmd.delivery || cmd.output || cmd.region || cmd.compareToJobId || cmd.reachProbe || cmd.cameraMode || cmd.layerIds) {
        return fail('INVALID_REQUEST', '轮廓观察使用当前工程的原生透明画面，最多十二个不同的时刻，或十六个连续原生帧。');
      }
      const { focusRegion } = cmd.silhouetteProbe;
      if (focusRegion && (!ExportObservationRegionSchema.safeParse(focusRegion).success ||
          !observationRegionFits(focusRegion, snapshot.project.width, snapshot.project.height))) {
        return fail('INVALID_REQUEST', '请把关注框放在画面内。');
      }
      const plan = planFlatSilhouette(snapshot.project, shot, cmd.silhouetteProbe, times);
      if (plan) {
        const labels = { tip: '指尖', torso: '躯干', front: '前景', 'clipped-tip': '遮罩后的指尖', 'full-tip': '完整指尖轮廓' };
        const lanes = plan.lanes.map(({ role }) => ({ id: randomUUID(), version: 1, label: labels[role], changes: [] }));
        return requestRehearsal({ kind: 'observe', setId: cmd.jobId, shotId: cmd.shotId, jobId: cmd.jobId,
          expectedRevision: cmd.expectedRevision, candidateIds: lanes.map(lane => lane.id), samples: { kind: 'times', timesMs: times },
          output: { width: snapshot.project.width, height: snapshot.project.height, transparent: true } }, cmd.session, projectRoot, lanes,
          { requestSignature: signature, ...(cmd.samples.kind === 'silhouette-window' && { nativeWindow: true as const }),
            probe: cmd.silhouetteProbe, times, fps: snapshot.project.fps, plan });
      }
      // Keep an unsupported probe queryable under the regular receipt limit and TTL.
    }
    const renderSettings = renderSettingsFor(cmd.output);
    if (cmd.region && (!ExportObservationRegionSchema.safeParse(cmd.region).success ||
      !observationRegionFits(cmd.region, renderSettings.width, renderSettings.height))) {
      return fail('INVALID_REQUEST', 'The observation region must fit within the composed output pixels.');
    }
    const region = cmd.region && [cmd.region.x, cmd.region.y, cmd.region.width, cmd.region.height];
    const captureScope = (samples?: number[]) => JSON.stringify([saved ? 'saved-project' : 'open-project',
      cmd.session.projectId, cmd.session.instanceId, cmd.shotId, samples,
      cmd.cameraMode ?? 'static', renderSettings, region, cmd.layerIds ? [...cmd.layerIds].sort() : undefined]);
    const comparisonKey = captureScope(times);
    const prior = cmd.compareToJobId ? jobs.get(cmd.compareToJobId) : undefined;
    if (cmd.compareToJobId && (prior?.status !== 'completed' || prior.consumerCancelled || comparisonExpired.has(prior) || !prior.frames?.length || prior.comparisonKey !== comparisonKey)) {
      return fail('INVALID_REQUEST', 'Comparison requires a retained completed observation on the same Project, Shot, samples, and capture settings.');
    }
    if (!makeRoom(1, prior)) return fail('UNAVAILABLE', 'The observation queue has reached its resource limit.');
    const job: Job = {
      id: cmd.jobId, signature, comparisonKey, projectId: cmd.session.projectId, instanceId: cmd.session.instanceId,
      revision: snapshot.revision, shotId: cmd.shotId, count: times.length, milestones, status: 'running', cancelling: false,
      ...(cmd.samples.kind === 'frames' && times.length <= 3 && { foregroundFrames: true }),
      region: cmd.region, renderSettings, saved, savedVersion: saved?.sourceVersion, authorization: saved?.authorization, protectedWindow: saved?.protectedWindow, soundScope: saved?.soundScope,
    };
    if (cmd.qa) {
      try {
        const { captureKeys, targets: _targets, ...qa } = planStoryboardQa(snapshot.project, cmd, times, captureScope());
        void _targets;
        job.qa = { ...qa, repeatFetchCount: 0 };
        job.qaCaptureKeys = captureKeys;
      } catch { return fail('COMMAND_FAILED', 'Storyboard preflight failed. Retry the requested frames without qa.'); }
      if (job.qa.pendingCount > 0 && job.qa.pendingCount < times.length) {
        times = times.filter(time => job.qa!.pendingTimesMs.includes(time));
        job.count = times.length;
        // A partial request cannot be compared with a prior full-frame capture.
        job.comparisonKey = JSON.stringify([comparisonKey, times]);
      }
    }
    if (job.qa?.pendingCount !== 0 && !saved && !geometryOnly && !cmd.silhouetteProbe && !prior && !milestones && times.length === 1 &&
        observationShotProof(snapshot.project, shot)) {
      const epoch = readVisualEpoch?.();
      if (epoch) {
        job.stillEpoch = epoch;
        job.stillScope = JSON.stringify([projectRoot, cmd.session.sessionId, snapshot.revision, snapshot.dirty, job.comparisonKey]);
        // An urgent still can arrive while another native lane owns the turn.
        // Keep the earliest compatible queued owner, not a chain of borrowers;
        // all consumers still independently freeze and verify actual bytes.
        const compatibleOwner = (owner: Job | undefined): owner is Job => Boolean(owner &&
          !owner.stillSource && owner.stillScope === job.stillScope && owner.stillEpoch === epoch &&
          owner.status === 'running' && !owner.cancelling);
        const source = compatibleOwner(active) ? active : [...waiting.keys()].find(
          (owner): owner is Job => !('assessment' in owner) && compatibleOwner(owner));
        if (source) {
          job.stillSource = source;
          source.stillConsumers = (source.stillConsumers ?? 0) + 1;
          comparisonUses.set(source, (comparisonUses.get(source) ?? 0) + 1);
        }
      }
    }
    if (job.qa?.pendingCount === 0 || geometryOnly || cmd.silhouetteProbe) {
      if (cmd.silhouetteProbe) job.unavailableSilhouette = { times, fps: snapshot.project.fps, reason: silhouetteUnavailableReason(shot, cmd.silhouetteProbe),
        includeProtrusion: cmd.silhouetteProbe.includeProtrusion, root: projectRoot, session: cmd.session };
      else if (geometryOnly) {
        try { job.geometry = readGeometry(snapshot.project, shot, times, cmd); }
        catch { return fail('COMMAND_FAILED', 'Formal trajectory evaluation could not be completed.'); }
      }
      job.status = 'completed';
      jobs.set(job.id, job);
      job.completion = Promise.resolve();
      job.expiry = setTimeout(() => retire(job), retentionMs);
      job.expiry.unref();
    } else {
      jobs.set(job.id, job);
      // Pin the exact base from admission through cancellation or settlement,
      // not just during the synchronous receipt capacity check.
      if (prior) comparisonUses.set(prior, (comparisonUses.get(prior) ?? 0) + 1);
      const admittedAt = performance.now();
      const completion = enqueueRender(job, async () => {
        if (!saved) job.timing = { queuedMs: performance.now() - admittedAt };
        if ((!saved && !sameSnapshot(getIdentity(projectRoot), snapshot)) ||
            (prior && jobs.get(prior.id) !== prior)) {
          job.status = 'failed';
          job.error = 'The observation source or referenced output changed while queued; request a fresh observation.';
          job.expiry = setTimeout(() => retire(job), retentionMs);
          job.expiry.unref();
          return;
        }
        active = job;
        if (cmd.samples.kind === 'sequence' && times.length > MAX_OBSERVATION_SAMPLES) {
          await runSequence(job, projectRoot, snapshot, cmd, times);
        } else await run(job, projectRoot, snapshot, cmd, times, prior, workspace);
      });
      job.completion = completion.finally(() => {
        if (job.timing) job.timing.elapsedMs = performance.now() - admittedAt;
        if (prior) releaseComparisonSource(prior);
        if (job.stillSource) {
          const source = job.stillSource;
          source.stillConsumers = (source.stillConsumers ?? 1) - 1;
          if (source.consumerCancelled && source.stillConsumers === 0 && source.status === 'running' && !cancelWaiting(source)) {
            source.cancelling = true;
            source.waitingForRenderer?.abort();
            source.repair?.abort();
            if (source.nativeJobId) exporter.cancelJob(source.nativeJobId);
            else preparation.cancel(source.id);
          }
          if (!job.stillBorrowed) {
            delete job.stillSource;
            releaseComparisonSource(source);
          }
        }
      });
    }
    return ok(describeProgress(job));
  }

  function requestRehearsal(action: ObserveRehearsalAction, session: ObservationCommand['session'],
    projectRoot: string, variants: readonly RehearsalObservationVariant[], silhouette?: FlatSilhouette,
    settleScreening?: SettleScreening): DesktopAutomationResult {
    if (jobs.has(action.jobId)) return fail('INVALID_REQUEST', 'This jobId belongs to another observation.');
    const signature = JSON.stringify([action, session, projectRoot]);
    const consumer = consumers.get(action.jobId);
    const existing = consumer?.batch ?? batches.get(action.jobId);
    if (existing) return (consumer?.signature ?? existing.signature) === signature
      ? ok(describeConsumer(existing, action.jobId))
      : fail('INVALID_REQUEST', 'This jobId is already assigned to a different rehearsal observation.');
    const geometryOnly = action.delivery === 'geometry';
    if (disposed || (!geometryOnly && !canLeaseRenderer() && !waitForRenderer)) {
      return fail('UNAVAILABLE', 'The formal renderer is unavailable in the current environment.');
    }
    const baseline = getSnapshot(projectRoot);
    if (!baseline || baseline.project.id !== session.projectId || baseline.openInstanceId !== session.instanceId) {
      return fail('STALE_SESSION', 'The Main observation snapshot is not available for this Project.');
    }
    if (baseline.revision !== action.expectedRevision) {
      return fail('REVISION_CONFLICT', 'Read the synchronized Project revision before observing candidates.');
    }
    const shot = baseline.project.shots.find(row => row.id === action.shotId);
    if (!shot) return fail('NOT_FOUND', 'The requested Shot is not in this Project revision.');
    if (variants.length !== action.candidateIds.length || variants.some((variant, i) => variant.id !== action.candidateIds[i] ||
        (action.continuous && variant.id === action.setId && variant.changes.length !== 0))) {
      return fail('COMMAND_FAILED', 'The Editor did not return the selected rehearsal candidates.');
    }
    if (action.candidateVersions?.some((row, i) => row.id !== variants[i]?.id || row.version !== variants[i]?.version)) {
      return fail('REVISION_CONFLICT', 'The selected candidate version changed before observation admission.');
    }
    const editorialSequenceId = action.continuous?.editorialSequenceId;
    const editorialOccurrenceId = action.continuous?.editorialOccurrenceId;
    const editorialReview = action.continuous?.editorialReview;
    const projectTimeline = action.continuous?.projectTimeline;
    const acrossShots = projectTimeline || !!editorialSequenceId;
    const sampleTime = acrossShots ? exportFrameTimeMs : frameTimeMs;
    let initialEditorialSupport: EditorialRangeSupport | undefined;
    if (acrossShots) {
      try {
        const { startFrame, endFrame } = action.continuous!;
        const { audition, range } = rehearsalEditorialObservation(baseline.project, editorialSequenceId, startFrame, endFrame);
        if (!range.shots.some(row => row.id === action.shotId)) throw new Error('起始镜头不在选定的出镜范围。');
        if (editorialOccurrenceId) {
          const sequence = audition.editorialSequences?.find(row => row.id === editorialSequenceId);
          const occurrence = sequence?.occurrences.find(row => row.id === editorialOccurrenceId && row.shotId === action.shotId);
          if (!occurrence || occurrence.exchange?.gap) {
            throw new Error('指定的出镜不存在或不属于当前镜头。');
          }
          if (occurrence.takeId && !audition.shotTakes?.some(set => set.shotId === action.shotId && set.takes.some(take => take.id === occurrence.takeId))) {
            throw new Error('指定出镜的演法已不存在。');
          }
          const clock = editorialClock(audition);
          const span = clock.spans.find(row => row.occurrence?.id === editorialOccurrenceId);
          const rangeStartMs = exportFrameTimeMs(startFrame, audition.fps);
          const rangeEndMs = Math.min(clock.durationMs, exportFrameTimeMs(endFrame + 1, audition.fps));
          if (!span || span.startMs >= rangeEndMs || span.endMs <= rangeStartMs) {
            throw new Error('指定的出镜不在当前选定的帧范围内。');
          }
        }
        if (editorialReview) assertEditorialReviewRange(audition, action.shotId, editorialReview, startFrame, endFrame);
        const support = inspectEditorialRangeSupport(audition, startFrame, endFrame, action.shotId, editorialOccurrenceId);
        if (support.blockedRanges.length) initialEditorialSupport = support;
      } catch (error) { return fail('INVALID_REQUEST', error instanceof Error ? error.message : '作品选段不可用。'); }
    }
    const renderSettings = acrossShots ? { ...renderSettingsFor(action.output), fps: baseline.project.fps }
      : renderSettingsFor(action.output);
    const methodTrial = action.continuous?.methodTrial;
    if (methodTrial && action.continuous) {
      const { method, target, tracks } = methodTrial;
      action = { ...action, continuous: { ...action.continuous,
        ...(target && { alignFootContactLayerId: target.layerId }),
        follow: {
          width: Math.max(2, Math.round(renderSettings.width * method.widthRatio)),
          height: Math.max(2, Math.round(renderSettings.height * method.heightRatio)),
          ...(target && { targets: [target] }), ...(tracks && { tracks }),
        },
      } };
    }
    const occluded = new Set(methodTrial?.occludedFrames);
    if (action.region && !observationRegionFits(action.region, renderSettings.width, renderSettings.height)) {
      return fail('INVALID_REQUEST', 'The observation region must fit within the composed output pixels.');
    }
    if (action.continuous?.audit?.notes?.some(note =>
      (note.region && !observationRegionFits(note.region, renderSettings.width, renderSettings.height)) ||
      (note.layerId && !shot.layers.some(layer => layer.id === note.layerId)))) {
      return fail('INVALID_REQUEST', '审片记录需要所选镜头内的对象和成像范围内的区域。');
    }
    const performanceAudit = action.continuous?.audit;
    const reviewLayers = [
      ...(performanceAudit?.eyeOcclusion ? [performanceAudit.eyeOcclusion.occluderLayerId, performanceAudit.eyeOcclusion.subjectLayerId] : []),
      ...(performanceAudit?.gripSlip ? [performanceAudit.gripSlip.handPoint.layerId, performanceAudit.gripSlip.propPoint.layerId] : []),
    ];
    if (action.layerIds && reviewLayers.some(id => !action.layerIds!.includes(id))) {
      return fail('INVALID_REQUEST', '眼部和握持审查对象必须属于所选渲染图层；请取消局部图层过滤或补齐对象。');
    }
    const overlap = action.continuous?.audit?.stagedOverlap;
    if (overlap?.layerIds.some(id => !shot.layers.some(layer => layer.id === id))) {
      return fail('INVALID_REQUEST', '有意相叠只接受当前镜头中明确指定的两个图层。');
    }
    const picture = action.continuous?.audit?.pictureComparison;
    if (picture && (!action.candidateIds.includes(picture.referenceId) || !action.candidateIds.includes(picture.candidateId) ||
      picture.region && !observationRegionFits(picture.region, renderSettings.width, renderSettings.height) ||
      picture.locationLayerId && !shot.layers.some(layer => layer.id === picture.locationLayerId))) {
      return fail('INVALID_REQUEST', '像素对照须选择已取样的两个版本，且区域和定位对象有效。');
    }
    const per = new Map(action.perCandidateSamples?.map(plan => [plan.candidateId, plan]));
    const resolveTimes = (samples: Samples, target: Shot) => samples.kind === 'milestones'
      ? milestoneSamples(target, baseline.project.fps, samples.limit ?? 6, action.layerIds).map(marker => marker.timeMs)
      : observationTimes(samples, target.durationMs, baseline.project.fps);
    let common: number[] | undefined;
    try { if (silhouette) common = silhouette.times; else if (action.samples) common = resolveTimes(action.samples, shot); }
    catch (error) { return fail('INVALID_REQUEST', (error as Error).message); }
    const followsCandidate = (id: string) => !!(methodTrial || action.continuous?.follow?.targets ||
      action.continuous?.follow?.tracks?.some(track => track.candidateId === id));
    const frameIndexes = action.continuous && Array.from({
      length: action.continuous.endFrame - action.continuous.startFrame + 1,
    }, (_, i) => action.continuous!.startFrame + i);
    if (!acrossShots && frameIndexes && (frameIndexes.length > 2 * MAX_OBSERVATION_SAMPLES || frameIndexes.some(frame => {
      const time = frameTimeMs(frame, baseline.project.fps);
      return !Number.isSafeInteger(time) || time >= shot.durationMs;
    }))) return fail('INVALID_REQUEST', 'Continuous frames must lie inside the baseline Shot.');
    if (frameIndexes) common = frameIndexes.map(frame => sampleTime(frame, baseline.project.fps));
    const delivery = action.region ?? renderSettings;
    let remainingPixels = BATCH_OBSERVATION_PIXELS;
    if (!geometryOnly && common && delivery.width * delivery.height * common.length * variants.length > remainingPixels) {
      return fail('INVALID_REQUEST', 'The batch exceeds the observation pixel budget; reduce output size or samples.');
    }
    const budget = OBSERVATION_IMAGE_BUDGET / 2;
    // Start with exact plain continuous work. Audit, tracking, recovery,
    // replacement and future options stay on their own authorized lineage.
    const continuous = action.continuous;
    const plain = frameIndexes && !geometryOnly && !silhouette && !action.screening && !!continuous &&
      Object.keys(continuous).every(field => ['projectTimeline', 'startFrame', 'endFrame', 'priorityFrames', 'previewInitialPlayback'].includes(field));
    const sharedKey = plain ? createHash('sha256').update(JSON.stringify([
      { ...action, jobId: undefined, output: renderSettings }, projectRoot, session, baseline.dirty, baseline.project.fps, variants, readVisualEpoch?.(),
    ])).digest('hex') : undefined;
    const inFlight = sharedKey && [...batches.values()].find(batch => batch.sharedKey === sharedKey &&
      batch.status === 'running' && !batch.cancelling && !invalidateStaleContinuous(batch) && batch.frozenMedia.canAttach());
    if (inFlight) {
      if (!makeRoom(1, undefined, inFlight)) return fail('UNAVAILABLE', 'The observation queue has reached its resource limit.');
      inFlight.consumers!.add(action.jobId);
      consumers.set(action.jobId, { batch: inFlight, signature });
      return ok(describeConsumer(inFlight, action.jobId));
    }
    const verifyCutReuse = Boolean(acrossShots && !editorialReview && !geometryOnly && !continuous?.retryOf);
    // Target-local proofs remain valid only while the verified source stays
    // current, even when every stage borrows a picture without native capture.
    const stagedCutProof = verifyCutReuse && continuous?.previewInitialPlayback === 'target';
    // The normal formal workspace retains at most two inactive candidates.
    // Other scopes, animated/video inputs and larger source sets retain the
    // ordinary independent preparation path.
    const stagedFreeze = verifyCutReuse && continuous?.previewInitialPlayback && !action.screening && variants.length <= 2 &&
      !continuous?.audit && !continuous?.follow && !action.region && !action.layerIds;
    const stagedMedia = stagedCutProof || Boolean(stagedFreeze);
    const retainPair = !!action.continuous?.audit?.pictureComparison || (!!editorialOccurrenceId && action.candidateVersions?.length === 2);
    const batch: Batch = { editorialSequenceId, editorialReview, ...(initialEditorialSupport && { editorialSupport: initialEditorialSupport }), mode: frameIndexes ? 'continuous' : common ? 'same-time' : 'independent-beats', id: action.jobId, signature, revision: baseline.revision, snapshotDirty: baseline.dirty, scope: { root: projectRoot, session, setId: action.setId, shotId: action.shotId }, status: 'running', cancelling: false,
      ...(retainPair && { pairRequest: action }),
      ...(action.screening && { screeningProof: { assets: baseline.project.assets, fps: baseline.project.fps, settle: settleScreening } }),
      projectTimeline, assessment: variants.map(({ id, version, label }) => ({ id, version, label })),
      silhouette, sharedKey, ...(methodTrial && { methodTrial: true }), frozenMedia: new FrozenObservationMedia(mediaReader, budget, Boolean(frameIndexes || silhouette || action.screening), stagedMedia || plain === true || retainPair),
    };
    if (action.continuous?.alignFootContactLayerId) {
      const layerId = action.continuous.alignFootContactLayerId;
      if (!shot.layers.some(layer => layer.id === layerId && layer.source.kind === 'character')) {
        return fail('INVALID_REQUEST', '请选择本镜头内标注落脚的角色。');
      }
      batch.alignment = { referenceId: variants[0]!.id, layerId };
    }
    const portableFollow = action.continuous?.follow;
    if (variants.length === 3 && variants[0]?.id === action.setId && batch.alignment && portableFollow?.targets?.length === 1 &&
        portableFollow.targets[0]?.layerId === batch.alignment.layerId &&
        portableFollow.width <= renderSettings.width && portableFollow.height <= renderSettings.height) {
      batch.followMethod = { version: 1, kind: 'three-view-foot-follow',
        widthRatio: portableFollow.width / renderSettings.width, heightRatio: portableFollow.height / renderSettings.height };
    }
    if (action.continuous?.audit) batch.audit = { rules: action.continuous.audit, shotId: shot.id };
    if (editorialReview?.technique?.kind==='intentional-deformation'&&editorialReview.layerId&&frameIndexes&&frameIndexes.length>1) {
      batch.audit={shotId:shot.id,rules:{jointContinuity:[{layerId:editorialReview.layerId,boneId:editorialReview.technique.rule.boneId,
        maxStepPx:editorialReview.technique.rule.maxStepPx,startFrame:frameIndexes[0]!,endFrame:frameIndexes.at(-1)!}]}};
    }
    if (batch.audit?.rules.eyeOcclusion && !action.region && !action.layerIds && !action.continuous?.follow &&
      renderSettings.width === baseline.project.width && renderSettings.height === baseline.project.height) batch.occlusionFullOutput = true;
    if (frameIndexes) {
      batch.fps = baseline.project.fps;
      batch.continuousFrames = frameIndexes;
      batch.priorityFrames = action.continuous?.priorityFrames;
      batch.continuousRows = new Map(variants.map(variant => [variant.id, { jobs: [], regions: [] }]));
    }
    let previousBatch: Batch | undefined;
    let sameWindow = false;
    const reuseUnchangedShot = continuous?.reuseUnchangedShot;
    const motion = continuous?.flatMotionReuse;
    // A retry is bound to the exact prior target receipt, not to its donor.
    // Its already borrowed frames carry the same native per-frame keys.
    const motionRetry = Boolean(motion && continuous?.retryOf);
    const motionSourceId = motionRetry ? motion?.candidateId : motion?.sourceCandidateId;
    const reuseMotion = Boolean(motionSourceId);
    const verifiedFlatReuse = reuseUnchangedShot || reuseMotion;
    if (verifyCutReuse) {
      batch.cutFrameKeys = new Map();
      batch.cutPoseKeys = new Map();
    }
    const admittedFlatEpoch = verifiedFlatReuse ? readVisualEpoch?.() : undefined;
    const reusable = new Map<string, { sourceId: string; frames: Map<number, Job> }>();
    function matchingFrames(source: Batch, sourceId: string, visualEpoch?: string,
      indexes?: ReadonlySet<number>) {
      const captured = retainedContinuousFrames(source, sourceId, indexes);
      return new Map((indexes ? [...indexes] : frameIndexes!).flatMap(frame => {
        const retained = captured.get(frame);
        // A verified cut can use a repeated occurrence even if the owning PNG
        // was drawn outside the new window. Other reuse modes need a direct owner.
        const eligible = verifyCutReuse || retained?.job.frames?.some(row => row.frameIndex === frame);
        return retained && eligible && (visualEpoch === undefined || retained.job.flatRendererEpoch === visualEpoch)
          ? [[frame, retained.job] as const] : [];
      }));
    }
    const sourceSelectionStarted = performance.now();
    if (action.continuous) {
      const previousId = action.continuous.retryOf ?? action.continuous.reuseOf;
      previousBatch = previousId ? accessibleBatch(previousId) : undefined;
      const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      if (!acrossShots && !silhouette && !batch.audit && !batch.alignment && !action.continuous.follow && (action.cameraMode ?? 'static') === 'static') {
        batch.flatScope = hash([session.sessionId, session.projectId, session.instanceId, projectRoot, action.shotId,
          renderSettings, action.layerIds]);
        batch.flatLanes = new Map();
      }
      batch.reusableRenderScope = hash([{ ...action, jobId: undefined, candidateIds: undefined,
        continuous: { ...action.continuous, startFrame: undefined, endFrame: undefined,
          retryOf: undefined, reuseOf: undefined, flatMotionReuse: undefined, priorityFrames: undefined,
          previewInitialPlayback: undefined, replaceQueuedJobId: undefined,
          // Only automatic targets affect capture. Crop dimensions and manual
          // anchors are reapplied to the original frames after reuse.
          follow: action.continuous.follow?.targets } },
        session, projectRoot, baseline.dirty, baseline.project.fps]);
      batch.reusableVariants = new Map(variants.map(variant => [variant.id, hash(variant)]));
      // Labels and candidate IDs are not image inputs. Only plain native
      // projections can borrow a renamed/equivalent lane; audits bind IDs.
      if (!batch.audit && !batch.alignment) {
        batch.reusableNativeChanges = new Map(variants.map(variant => [variant.id, hash([variant.changes, variant.comicListenerOccurrence ?? null])]));
      }
      batch.frozenRequest = hash([{ ...action, jobId: undefined,
        continuous: { ...action.continuous, retryOf: undefined, reuseOf: undefined, replaceQueuedJobId: undefined } }, session, projectRoot, variants]);
      if (action.continuous.retryOf && (!previousBatch || previousBatch.status === 'running' || previousBatch.replacedByJobId ||
          previousBatch.frozenRequest !== batch.frozenRequest)) {
        return fail('INVALID_REQUEST', '原观察已不可重取，或镜头、修订、候选及范围不一致。');
      }
      if (verifyCutReuse && !previousId) {
        // Ordinary repeat clicks and the CLI share the same bounded receipts.
        // Prefer donors covering every variant, then the most matching frames.
        // A quick look at the tail must not displace an intact longer comparison.
        const epoch = readVisualEpoch?.();
        if (epoch) {
          const candidates = [...batches.values()].reverse().filter(source =>
            source.status === 'completed' && source.reusableRenderScope === batch.reusableRenderScope);
          const matchCount = (source: Batch, variantId: string) =>
            source.reusableVariants?.get(variantId) === batch.reusableVariants!.get(variantId)
              ? matchingFrames(source, variantId, epoch).size : 0;
          const fullWindow = frameIndexes?.length ?? 0;
          let bestCoverage = 0, bestMatchesEveryVariant = false;
          for (const source of candidates) {
            const counts = variants.map(variant => matchCount(source, variant.id));
            const matchesEveryVariant = counts.every(count => count > 0);
            const coverage = counts.reduce((sum, count) => sum + count, 0);
            if (matchesEveryVariant !== bestMatchesEveryVariant ? matchesEveryVariant : coverage > bestCoverage) {
              previousBatch = source;
              bestCoverage = coverage;
              bestMatchesEveryVariant = matchesEveryVariant;
            }
            if (matchesEveryVariant && coverage === fullWindow * variants.length) break;
          }
        }
      }
      if (previousBatch) {
        sameWindow = previousBatch.continuousFrames?.[0] === frameIndexes?.[0] &&
          previousBatch.continuousFrames?.at(-1) === frameIndexes?.at(-1);
      }
      if (motion && (!batch.flatScope || action.layerIds || !action.candidateIds.includes(motion.candidateId) ||
          (motion.sourceCandidateId && motion.sourceCandidateId !== motion.candidateId &&
            action.candidateIds.includes(motion.sourceCandidateId)))) {
        return fail('INVALID_REQUEST', '动作画格复用要求无裁剪的单独动作候选和静态相机。');
      }
      if (reuseMotion && (!previousBatch || previousBatch.scope.setId !== action.setId ||
          previousBatch.motionCandidateId !== motionSourceId)) {
        return fail('INVALID_REQUEST', '原观察未登记同一排练组中的指定动作候选。');
      }
      if (action.continuous.reuseOf && (!previousBatch || previousBatch.status === 'running' ||
          (reuseUnchangedShot ? !batch.flatScope || previousBatch.flatScope !== batch.flatScope
            : previousBatch.reusableRenderScope !== batch.reusableRenderScope || (!sameWindow && batch.audit)))) {
        return fail('INVALID_REQUEST', '原观察已不可复用，或工程、镜头、成像条件及候选身份不匹配。');
      }
      if (reuseUnchangedShot) batch.crossRevisionReuse = { status: 'checking' };
      if (motion) batch.motionCandidateId = motion.candidateId;
      if (reuseMotion) batch.motionReuse = { status: 'checking' };
      if (previousBatch && !verifiedFlatReuse && (!verifyCutReuse || previousBatch.status === 'completed')) {
        // Reserve all original identities first. Do not make two new lanes
        // share one source job/owned soundtrack slot in this batch.
        const reserved = new Set(variants.map(variant => variant.id));
        for (const variant of variants) {
          const exact = !!action.continuous.retryOf ||
            previousBatch.reusableVariants?.get(variant.id) === batch.reusableVariants.get(variant.id);
          const evidence = batch.reusableNativeChanges?.get(variant.id);
          const sources = exact ? [variant.id] : evidence ? [...previousBatch.reusableNativeChanges ?? []]
            .flatMap(([id, key]) => key === evidence && !reserved.has(id) ? [id] : []) : [];
          for (const sourceId of sources) {
            const frames = matchingFrames(previousBatch, sourceId);
            if (frames.size) {
              reusable.set(variant.id, { sourceId, frames });
              reserved.add(sourceId);
              break;
            }
          }
        }
      }
      if (action.continuous.reuseOf && !verifyCutReuse && !verifiedFlatReuse && !reusable.size) {
        return fail('INVALID_REQUEST', '原观察没有可复用的重叠画格，或候选身份不匹配。');
      }
    }
    const sourceSelectionMs = stagedCutProof ? Math.round(performance.now() - sourceSelectionStarted) : undefined;
    // A private preview take is the same read-only candidate even across
    // separate target and tail captures. Keep its generated identity stable
    // within this batch; no persistent take is created.
    const previewTakeIdentities = new Map(variants.map(variant =>
      [variant.id, { takeId: randomUUID(), baseTakeId: randomUUID() }]));
    function projectVariant(variant: RehearsalObservationVariant, frozenBaseline: Snapshot) {
      // Keep only one projected Project resident, not a full clone per candidate.
      // The batch's validated frozen media is still reused across both passes.
      const changes = variant.changes.map(change => ({ ...change, before: change.before, after: change.after }));
      const projection = { allowSharedDefinitions: true, allowSharedScenes: true };
      let preview: Project;
      if (silhouette) {
        const lane = silhouette.plan.lanes[action.candidateIds.indexOf(variant.id)];
        if (!lane) throw new Error('The planned silhouette lane is unavailable.');
        preview = flatSilhouetteProjection(frozenBaseline.project, action.shotId, lane.layers, lane.parts, lane.offset);
      } else if (variant.comicListenerOccurrence) {
        const occurrence = variant.comicListenerOccurrence;
        if (editorialSequenceId !== occurrence.scope.sequenceId || editorialOccurrenceId !== occurrence.scope.occurrenceId)
          throw Error('出场观察与原候选授权不一致。');
        preview = projectComicListenerOccurrence(frozenBaseline.project, action.shotId, occurrence, changes);
      } else {
        const candidate = applyRehearsalChanges(frozenBaseline.project, changes, projection);
        if (candidate.conflicts.length) throw new Error('The rehearsal changes no longer apply to the baseline.');
        rehearsalChanges(frozenBaseline.project, candidate.project, frozenBaseline.project.shots.map(shot => shot.id), projection);
        const isolated = editorialSequenceId && editorialOccurrenceId
          ? isolateEditorialOccurrenceShot(frozenBaseline.project, candidate.project, editorialSequenceId, editorialOccurrenceId, action.shotId, changes, projection, previewTakeIdentities.get(variant.id)!)
          : candidate.project;
        preview = ProjectSchema.parse(isolated);
      }
      const editorial: EditorialObservation | undefined = acrossShots
        ? rehearsalEditorialObservation(preview, editorialSequenceId, action.continuous!.startFrame, action.continuous!.endFrame)
        : undefined;
      if (editorial) preview = editorial.audition;
      const target = preview.shots.find(shot => shot.id === action.shotId);
      if (!target || action.layerIds?.some(id => !target.layers.some(l => l.id === id))) throw new Error('Missing Shot or Layer.');
      const plan = per.get(variant.id);
      // The full requested geometry window, including intentionally omitted
      // endpoints, must fit this exact candidate; omissions are not permission
      // to report beyond its actual Shot boundary.
      const samplePlan = plan?.samples ?? action.samples;
      if (samplePlan?.kind === 'reach-window') resolveTimes(samplePlan, target);
      const times = common ?? (plan && resolveTimes(plan.samples, target));
      if (!times || (plan?.beatLabels && plan.beatLabels.length !== times.length)) throw new Error('Select one label per sample.');
      return { preview, target, plan, times, editorial };
    }
    batch.foregroundTarget = action.continuous?.previewInitialPlayback === 'target' ? true : undefined;
    const replaceQueuedId = action.continuous?.replaceQueuedJobId;
    const replaced = replaceQueuedId ? accessibleBatch(replaceQueuedId) : undefined;
    if (replaceQueuedId && (!replaced ||
        (liveConsumers(replaced) > 1 && !(batch.foregroundTarget && replaced.foregroundTarget)) || !waiting.has(replaced) ||
        !matchesObservationScope(replaced, projectRoot, session, action.expectedRevision) ||
        replaced.scope.setId !== action.setId || replaced.scope.shotId !== action.shotId ||
        replaced.audit || replaced.alignment || batch.audit || batch.alignment || previousBatch)) {
      return fail('INVALID_REQUEST', '只能替代同一镜头、版本和排练组中仍在等待的普通观察；原任务未更改。');
    }
    if (replaced) {
      try {
        // Check each exact projected target before withdrawing the old job.
        // Do not retain candidate Project copies or acquire the renderer here.
        for (const variant of variants) {
          const { target, times } = projectVariant(variant, baseline);
          if (!times.some(time => time < target.durationMs)) throw new Error('Candidate has no requested frame within the Shot.');
        }
      } catch (error) {
        return fail('INVALID_REQUEST', error instanceof Error ? error.message : 'The replacement could not be validated.');
      }
    }
    // Count both receipts before touching either. A rejected admission must
    // never discard the existing task, and its old ID remains queryable.
    if (!makeRoom(variants.length, undefined, previousBatch)) {
      return fail('UNAVAILABLE', 'The observation queue has reached its resource limit.');
    }
    function attachBorrowed(source: Batch, reuseAudio: boolean, matchFrozenSource = true,
      loans = reusable) {
      if (matchFrozenSource) batch.frozenMedia.matchFrozenSource(source.frozenMedia);
      batch.borrowedJobs ??= new Set();
      for (const [id, { sourceId, frames }] of loans) {
        const row = batch.continuousRows!.get(id)!;
        row.borrowedFrames ??= new Map();
        const retained = verifyCutReuse ? retainedContinuousFrames(source, sourceId, new Set(frames.keys())) : undefined;
        for (const [index, job] of frames) {
          if (retained) {
            const original = retained.get(index);
            if (!original || original.job !== job) continue;
            // Cross-occurrence alias retains the actual frame metadata and
            // its original PNG owner, not an arbitrary frame of the same job.
            if (!job.frames?.includes(original.frame)) {
              row.peerFrames ??= new Map();
              row.peerFrames.set(index, original);
            } else row.borrowedFrames.set(index, job);
          } else row.borrowedFrames.set(index, job);
          if (!row.jobs.includes(job)) {
            retainedJobs.set(job, (retainedJobs.get(job) ?? 1) + 1);
            row.jobs.push(job);
            batch.borrowedJobs.add(job);
          }
        }
        const sound = reuseAudio ? source.continuousRows?.get(sourceId)?.soundtrack : undefined;
        if (sameWindow && sound && row.jobs.includes(sound.owner) && verifiedFrameReader(sound.owner)(sound.path)) {
          retainedSoundtracks.set(sound, (retainedSoundtracks.get(sound) ?? 1) + 1);
          row.soundtrack = sound;
        }
      }
    }
    if (previousBatch && !verifiedFlatReuse && !verifyCutReuse) attachBorrowed(previousBatch, true);
    const sharedReplacement = replaced && liveConsumers(replaced) > 1;
    const replacementPosition = replaced && !sharedReplacement ? [...waiting.keys()].indexOf(replaced) : -1;
    // An obsolete exclusive queued context never starts. An obsolete shared
    // handle releases only itself; its other subscriber retains the old turn.
    if (replaced && sharedReplacement) cancelConsumer(replaced, replaceQueuedId!);
    else if (replaced && cancelWaiting(replaced)) {
      replaced.replacedByJobId = batch.id;
      batch.replacesJobId = replaceQueuedId;
    }
    if (frameIndexes || action.screening) batch.progress = { admittedAt: performance.now(), projectionBuilds: 0, projectionReuses: 0,
      ...(sourceSelectionMs !== undefined && { sourceSelectionMs }),
      ...(action.continuous?.beatAnchor && { lanes: variants.map(variant => ({ candidateId: variant.id })) }) };
    batches.set(batch.id, batch);
    if (sharedKey) {
      batch.consumers = new Set([batch.id]);
      consumers.set(batch.id, { batch, signature });
    }
    const targetLocalPlayback = action.continuous?.previewInitialPlayback === 'target';
    const beatAnchor = action.continuous?.beatAnchor;
    // A bounded joint lead-in ends around the target rather than at the
    // beginning of the context. Keep the full request and output clock intact.
    let targetOffset = targetLocalPlayback ? Math.max(0, Math.min(
      (frameIndexes?.length ?? 0) - MAX_OBSERVATION_SAMPLES,
      frameIndexes!.indexOf(action.continuous!.priorityFrames![0]!) - 6)) : 0;
    let openingFrames = frameIndexes?.slice(targetOffset, targetOffset + MAX_OBSERVATION_SAMPLES);

    batch.completion = geometryOnly ? runCandidates(baseline) : enqueueRender(batch, async () => {
      activeBatch = batch;
      await runCandidates(baseline);
    }, replacementPosition);

    async function runCandidates(frozenBaseline: Snapshot) {
      if (batch.progress) batch.progress.queuedMs = Math.round(performance.now() - batch.progress.admittedAt);
      const priority = new Set(batch.priorityFrames?.map(frame => sampleTime(frame, frozenBaseline.project.fps)));
      let prefixTimes = action.continuous?.previewInitialPlayback && !batch.alignment && !batch.audit &&
        common && common.length > MAX_OBSERVATION_SAMPLES ? new Set(common.slice(targetOffset, targetOffset + MAX_OBSERVATION_SAMPLES)) : undefined;
      // Split the remainder into two possible common rounds, keeping the same
      // captures and pixel budget. Following crops need later frame evidence.
      const intermediateCount = prefixTimes && !targetLocalPlayback && !action.continuous?.follow &&
        common!.length > MAX_OBSERVATION_SAMPLES + 1
        ? MAX_OBSERVATION_SAMPLES + Math.ceil((common!.length - MAX_OBSERVATION_SAMPLES) / 2) : 0;
      const intermediateTimes = new Set(common?.slice(MAX_OBSERVATION_SAMPLES, intermediateCount));
      let signalIntermediate: ((count: number) => void) | undefined;
      if (intermediateCount) batch.intermediatePlayback = new Promise(resolve => { signalIntermediate = resolve; });
      let useIntermediate = false;
      const silentLanes = new Set<string>();
      const progressiveLanes = new Set<string>();
      let intermediateAudioFailed = false;
      const fps = frozenBaseline.project.fps;
      const progressiveEligible = intermediateCount > 0 && (!acrossShots || verifyCutReuse) &&
        [MAX_OBSERVATION_SAMPLES, intermediateCount, frameIndexes!.length].every(count =>
          Number.isSafeInteger(count * 48000 / fps) &&
          sampleTime(frameIndexes![0]! + count, fps) - common![0]! === count * 1000 / fps);
      // Two lanes can share the exact same verified mix. Keep a single
      // bounded WAV for each published frontier, scoped to this observation.
      const slices = new Map<string, Soundtrack>();
      async function progressiveSlice(sound: Soundtrack, count: number) {
        const key = count + ':' + sound.path;
        const prior = slices.get(key);
        if (prior && verifiedFrameReader(sound.owner)(sound.path) && verifiedFrameReader(prior.owner)(prior.path)) return prior;
        const slice = await sliceSoundtrack(sound, count, fps, frameIndexes!.length);
        slices.set(key, slice);
        return slice;
      }

      const rows = (stage: 'target' | 'priority' | 'prefix' | 'intermediate' | 'remainder') =>
        variants.map((variant, index) => ({ variant, index, stage }));
      const schedule = [
        ...(stagedCutProof && priority.size ? rows('target') : []),
        ...(!stagedCutProof && priority.size ? rows('priority') : []),
        ...(beatAnchor ? [{ stage: 'plan-beat' } as const] : []),
        ...(prefixTimes ? [...rows('prefix'), { stage: 'publish' } as const] : []),
        ...(intermediateCount ? [...rows('intermediate'), { stage: 'publish-intermediate' } as const] : []),
        ...rows('remainder'),
      ];
      const admitted = new Set<string>();
      const projected = new Map<string, ReturnType<typeof projectVariant>>();
      let projectionBudget = OBSERVATION_PROJECTION_BUDGET;
      const progress = batch.progress;
      const elapsed = () => Math.round(performance.now() - progress!.admittedAt);
      const { shots: baseShots, ...baseCatalog } = frozenBaseline.project;
      function prepareVariant(variant: RehearsalObservationVariant) {
        const prior = projected.get(variant.id);
        if (prior) {
          if (progress) progress.projectionReuses++;
          return prior;
        }
        if (progress) progress.projectionBuilds++;
        const projectionStarted = performance.now();
        const prepared = projectVariant(variant, frozenBaseline);
        if (progress) progress.projectionMs = (progress.projectionMs ?? 0) + Math.round(performance.now() - projectionStarted);
        const { preview, target, plan, times } = prepared;
        if (variant.id === motion?.candidateId && batch.motionScope === undefined) {
          batch.motionScope = observationMotionProof(preview, target)?.key;
        }
        if (batch.flatLanes && !batch.flatLanes.has(variant.id)) {
          batch.flatLanes.set(variant.id, observationShotProof(preview, target) ?? null);
        }
        const cost = delivery.width * delivery.height * times.length;
        if (!admitted.has(variant.id)) {
          if (!geometryOnly && cost > remainingPixels) throw new Error('This candidate exceeds the observation pixel budget.');
          if (!geometryOnly) remainingPixels -= cost;
          admitted.add(variant.id);
        }
        if (frameIndexes && (priority.size || prefixTimes) && projectionBudget > 0 &&
            variant.changes.every(({ path }) => path[0] && 'field' in path[0] && path[0].field === 'shots' &&
              path[1] && 'id' in path[1] && path[1].id === action.shotId)) {
          const { shots: verifiedShots, ...verifiedCatalog } = preview;
          // The projection has already passed the formal Project schema.
          // Share unchanged validated branches; otherwise preserve the
          // ordinary per-stage path rather than retaining a full Project copy.
          if (verifiedShots.length === baseShots.length && isDeepStrictEqual(verifiedCatalog, baseCatalog) &&
              verifiedShots.every((row, i) => row.id === baseShots[i]?.id &&
                (row.id === target.id || isDeepStrictEqual(row, baseShots[i])))) {
            const original = baseShots.find(row => row.id === target.id)!;
            const frozenTarget = isDeepStrictEqual(target, original) ? original : target;
            const bytes = frozenTarget === original ? 0 : Buffer.byteLength(JSON.stringify(frozenTarget));
            if (bytes <= projectionBudget) {
              projectionBudget -= bytes;
              const stable = { preview: frozenTarget === original ? frozenBaseline.project : { ...frozenBaseline.project,
                shots: baseShots.map(row => row.id === target.id ? frozenTarget : row) }, target: frozenTarget, plan, times, editorial: prepared.editorial };
              projected.set(variant.id, stable);
              return stable;
            }
          }
        }
        return prepared;
      }

      function markFirstReadable(candidateId: string) {
        // Each finished picture stage is activity, even if all frames were borrowed.
        releaseRendererReuse?.touch?.();
        if (progress && progress.firstReadableFrameMs === undefined && !batch.cancelling && !invalidateStaleContinuous(batch) &&
            retainedContinuousFrames(batch, candidateId).size) progress.firstReadableFrameMs = elapsed();
      }

      function markPrioritiesReadable() {
        if (!progress || !batch.priorityFrames?.length || batch.cancelling || invalidateStaleContinuous(batch)) return;
        const target = batch.priorityFrames[0]!;
        const retained = batch.assessment.map(row => retainedContinuousFrames(batch, row.id));
        for (const lane of progress.lanes ?? []) {
          const index = batch.assessment.findIndex(row => row.id === lane.candidateId);
          if (retained[index]?.has(target)) lane.targetPngReadableMs ??= elapsed();
        }
        // First requested priority is the director's target, not the entire
        // target-plus-neighbor group. Record the first verified observation
        // at a stage boundary, never a guessed per-frame completion time.
        if (retained.length && retained.every(frames => frames.has(target))) progress.targetReadableMs ??= elapsed();
        if (retained.length && retained.every(frames => batch.priorityFrames!.every(frame => frames.has(frame))))
          progress.prioritiesReadableMs ??= elapsed();
      }

      // These are stage-boundary observations of actual verified artifacts,
      // not an estimate of the cost of an individual render or a display claim.
      function markBeatPicturesReadable() {
        if (!progress?.lanes || batch.beatWindow?.status !== 'planned' || batch.cancelling || invalidateStaleContinuous(batch)) return;
        if (batch.assessment.every(row => {
          const retained = retainedContinuousFrames(batch, row.id);
          return openingFrames!.every(frame => retained.has(frame));
        })) progress.openingPicturesReadableMs ??= elapsed();
      }
      function markBeatAudio(candidateId: string, state: NonNullable<NonNullable<NonNullable<Batch['progress']>['lanes']>[number]['openingSound']>) {
        if (!progress?.lanes || batch.beatWindow?.status !== 'planned' || batch.cancelling || invalidateStaleContinuous(batch)) return;
        const lane = progress.lanes.find(row => row.candidateId === candidateId);
        if (!lane || lane.openingSound !== undefined) return;
        lane.openingSound = state;
        if (state !== 'unavailable') lane.openingSoundReadyMs = elapsed();
        if (progress.openingPicturesReadableMs !== undefined && progress.lanes.every(row => row.openingSoundReadyMs !== undefined))
          progress.openingSoundReadyMs ??= elapsed();
      }
      async function borrowVerifiedFlatFrames(source: Batch) {
        if (!admittedFlatEpoch || readVisualEpoch?.() !== admittedFlatEpoch) {
          const result = { status: 'fresh', reason: 'renderer-epoch-not-verified' } as const;
          if (reuseMotion) batch.motionReuse = result;
          else batch.crossRevisionReuse = result;
          return;
        }
        const images = new Map<string, Asset>();
        const reserved = new Set<string>(motionSourceId ? [motionSourceId] : []);
        let wrongEpoch = false;
        let matchingMotionFrames = false;
        for (const variant of variants) {
          let prepared: ReturnType<typeof prepareVariant>;
          try { prepared = prepareVariant(variant); }
          catch { continue; /* Let the usual capture path report this candidate's failure. */ }
          if (reuseMotion && variant.id === motion?.candidateId) {
            const proof = observationMotionProof(prepared.preview, prepared.target);
            if (proof && proof.key === source.motionScope) {
              const frames = matchingFrames(source, motionSourceId!, admittedFlatEpoch);
              if (!frames.size && matchingFrames(source, motionSourceId!).size) wrongEpoch = true;
              const keyFor = observationMotionKey({ project: prepared.preview, cameraMode: 'static' }, prepared.target, proof);
              for (const [frame, job] of frames) {
                const time = frameTimeMs(frame, frozenBaseline.project.fps);
                const key = job.motionFrameKeys?.get(time);
                let matches = false;
                try { matches = Boolean(key) && keyFor?.(time) === key; } catch { /* Native capture. */ }
                if (!matches) frames.delete(frame);
              }
              if (frames.size) {
                reusable.set(variant.id, { sourceId: motionSourceId!, frames });
                for (const image of proof.assets) images.set(image.id, image);
                matchingMotionFrames = true;
              }
            }
            continue;
          }
          const proof = batch.flatLanes?.get(variant.id);
          if (!proof) continue;
          for (const [sourceId, prior] of source.flatLanes ?? []) {
            if (prior?.key !== proof.key || reserved.has(sourceId)) continue;
            const frames = matchingFrames(source, sourceId, admittedFlatEpoch);
            if (!frames.size && matchingFrames(source, sourceId).size) wrongEpoch = true;
            if (proof.key.startsWith('native-observation:adaptive:mesh:')) {
              const keyFor = observationMotionKey({ project: prepared.preview, cameraMode: 'static' }, prepared.target, proof);
              for (const [frame, job] of frames) {
                const time = frameTimeMs(frame, frozenBaseline.project.fps);
                const key = job.motionFrameKeys?.get(time);
                let matches = false;
                try { matches = Boolean(key) && keyFor?.(time) === key; } catch { /* Native capture. */ }
                if (!matches) frames.delete(frame);
              }
            }
            if (!frames.size) continue;
            reusable.set(variant.id, { sourceId, frames });
            reserved.add(sourceId);
            for (const image of proof.assets) images.set(image.id, image);
            break;
          }
        }
        if (!reusable.size) {
          if (reuseMotion) batch.motionReuse = { status: 'fresh',
            reason: wrongEpoch ? 'renderer-epoch-not-verified' : 'no-equivalent-frames' };
          else batch.crossRevisionReuse = { status: 'fresh', reason: wrongEpoch ? 'renderer-epoch-not-verified' : 'shot-or-source-frame-changed' };
          return;
        }
        const verified = await batch.frozenMedia.verifyFrozenImages(projectRoot, frozenBaseline.project, [...images.values()],
          source.frozenMedia).catch(() => false);
        // The prior take may have retired while the read was in flight, and the
        // current Project can have switched; neither may lend now.
        const epochStable = readVisualEpoch?.() === admittedFlatEpoch;
        if (!verified || !epochStable || batches.get(source.id) !== source || batch.cancelling || invalidateStaleContinuous(batch)) {
          const result = { status: 'fresh', reason: epochStable ? 'original-media-not-verified' : 'renderer-epoch-not-verified' } as const;
          if (reuseMotion) batch.motionReuse = result;
          else batch.crossRevisionReuse = result;
          reusable.clear();
          batch.frozenMedia = new FrozenObservationMedia(mediaReader, budget, true);
          return;
        }
        if (reuseMotion) batch.motionReuse = matchingMotionFrames ? { status: 'verified' }
          : { status: 'fresh', reason: 'no-equivalent-frames' };
        else batch.crossRevisionReuse = { status: 'verified' };
        batch.borrowedFlatEpoch = admittedFlatEpoch;
        attachBorrowed(source, false);
      }

      const checkedCutIndexes = new Map<string, Set<number>>();
      function cutFrameKeys(variant: RehearsalObservationVariant, editorial?: EditorialObservation,
        indices: Iterable<number> = frameIndexes!) {
        const keys = batch.cutFrameKeys!.get(variant.id) ?? new Map<number, string>();
        const poseKeys = batch.cutPoseKeys!.get(variant.id) ?? new Map<number, string>();
        const checked = checkedCutIndexes.get(variant.id) ?? new Set<number>();
        batch.cutFrameKeys!.set(variant.id, keys);
        batch.cutPoseKeys!.set(variant.id, poseKeys);
        checkedCutIndexes.set(variant.id, checked);
        if ((action.cameraMode ?? 'static') !== 'static') return keys;
        const { audition } = editorial ?? prepareVariant(variant).editorial!;
        const projection = { ...audition, activeEditorialSequenceId: undefined, editorialSequences: undefined, shotTakes: undefined };
        const sequence = editorialSequenceId ? audition.editorialSequences?.find(row => row.id === editorialSequenceId) : undefined;
        const dialogueShiftedOccurrences = new Set(sequence?.occurrences
          .filter(occurrence => occurrence.dialogueOffsetMs)
          .map(occurrence => occurrence.id) ?? []);
        // Try the existing ordinary still-image proof first; when a shot uses
        // composite characters, control parents, manual/hybrid cameras, dialogues,
        // or discrete expression/flip events, fall back to the stricter editorial
        // pose proof using the real Shot (including audioClips) and process-local fonts.
        const poses = new Map<Shot, ((time: number) => string | undefined) | undefined>();
        for (const index of indices) {
          if (checked.has(index)) continue;
          checked.add(index);
          const time = exportFrameTimeMs(index, audition.fps);
          const { shot, transition, occurrenceId, shotLocalTimeMs } = mapProjectTime(audition, time);
          if (!shot || transition) continue;
          // Encode undefined ("native"), [] ("override-empty"), and active
          // sequence captions distinctly so gaps reuse while differing subtitle
          // states never borrow from each other or leak native shot subtitles.
          const captionKey = editorialCaptionReuseKey(sequenceSubtitleCaptions(audition, time), localFontSession);
          const unchangedOccurrence = Boolean(editorialOccurrenceId && occurrenceId && occurrenceId !== editorialOccurrenceId);
          // An isolated edit only installs a temporary take on the selected
          // occurrence. All other appearances retain the same frozen inputs,
          // including complex characters that have no flat motion proof.
          if (unchangedOccurrence) {
            keys.set(index, JSON.stringify([occurrenceId, shot.id, shotLocalTimeMs, 'unchanged', captionKey]));
          }
          if (occurrenceId && dialogueShiftedOccurrences.has(occurrenceId)) continue;
          if (!poses.has(shot)) {
            try {
              const flatProof = flatMotionProof(projection, { ...shot, audioClips: [] });
              const candidate = flatProof
                ? { proof: flatProof, prefix: undefined, fontSession: undefined }
                : (() => {
                    const editorialProof = editorialShotPoseProof(projection, shot);
                    return editorialProof ? { proof: editorialProof, prefix: 'editorial' as const, fontSession: localFontSession } : undefined;
                  })();
              const pose = candidate && prepareRepeatFrame(
                { project: projection, cameraMode: 'static' }, shot, imageDigestUrls(candidate.proof.assets), candidate.fontSession);
              poses.set(shot, pose && candidate && (local => {
                const sample = pose(local);
                if (!sample) return undefined;
                return candidate.prefix
                  ? JSON.stringify([candidate.prefix, candidate.proof.key, sample])
                  : JSON.stringify([candidate.proof.key, sample]);
              }));
            } catch {
              // Isolate unsupported or malformed shots without aborting other valid frames.
              poses.set(shot, undefined);
            }
          }
          let key: string | undefined;
          try { key = poses.get(shot)?.(shotLocalTimeMs); } catch { poses.set(shot, undefined); }
          if (key) {
            poseKeys.set(index, JSON.stringify([shot.id, shotLocalTimeMs, key, captionKey]));
            if (!unchangedOccurrence) keys.set(index, JSON.stringify([occurrenceId, shot.id, shotLocalTimeMs, key, captionKey]));
          }
        }
        return keys;
      }

      async function confirmBorrowedStillSources() {
        if (!stagedMedia) return true;
        if (invalidateStaleContinuous(batch) || batch.cancelling) return false;
        if (await batch.frozenMedia.validateBorrowedStillSources(projectRoot, frozenBaseline.project)) {
          return !batch.cancelling && !invalidateStaleContinuous(batch) && !invalidateFlatReuse(batch);
        }
        batch.invalidated = true;
        batch.sheetError = 'The frozen observation source changed; request a fresh observation.';
        return false;
      }

      // Verify each resolved take independently. A missing image in one shot
      // must not invalidate a different shot, or either side of an unrelated cut.
      async function verifiedCutIndices(audition: Project, indices: Iterable<number>, source: Batch) {
        const checked = new Map<Shot, boolean>();
        const checkedAssets = new Map<string, boolean>();
        const shotAssets = new Map<Shot, Asset[]>();
        const borrowedAssets = new Set<Asset>();
        const valid = new Set<number>();
        for (const index of indices) {
          const { shot, transition } = mapProjectTime(audition, exportFrameTimeMs(index, audition.fps));
          if (!shot || batch.cancelling) continue;
          const shots = transition ? [shot, transition.outgoingShot] : [shot];
          for (const item of shots) {
            if (checked.has(item)) continue;
            checked.set(item, false);
            try {
              const assets = collectExportPreparationMedia({ ...audition, shots: [item] }, undefined, undefined, []);
              // Bound resident bytes as usual, but verify larger casts one asset at a time
              // and cache shared assets across repeated occurrences within this pass.
              let healthy = true;
              for (const { asset } of assets) {
                const assetKey = JSON.stringify([asset.id, asset.relativePath, asset.sha256, asset.mimeType]);
                let okAsset = checkedAssets.get(assetKey);
                if (okAsset === undefined) {
                  okAsset = await batch.frozenMedia.verifyFrozenImages(projectRoot, audition, [asset], source.frozenMedia);
                  checkedAssets.set(assetKey, okAsset);
                }
                if (!okAsset) {
                  healthy = false;
                  break;
                }
              }
              checked.set(item, healthy);
              if (healthy && stagedMedia) shotAssets.set(item, assets.map(entry => entry.asset));
            } catch { /* Re-render only the affected images. */ }
          }
          if (shots.every(item => checked.get(item))) {
            valid.add(index);
            if (stagedMedia) for (const item of shots) for (const asset of shotAssets.get(item) ?? []) borrowedAssets.add(asset);
          }
        }
        batch.frozenMedia.rememberBorrowedStillSources(projectRoot, borrowedAssets);
        return await confirmBorrowedStillSources() ? valid : new Set<number>();
      }

      const exactCutDonors = new Map([...reusable].map(([id, { sourceId }]) => [id, sourceId]));
      const cutDonors = new Map(exactCutDonors);
      async function borrowVerifiedCutFrames(source: Batch, stage?: {
        variant: RehearsalObservationVariant; editorial: EditorialObservation; indices: ReadonlySet<number>;
      }) {
        const epoch = readVisualEpoch?.();
        if (!epoch || !batches.has(source.id) || invalidateFlatReuse(batch)) return;
        const reserved = new Set(cutDonors.values());
        const loans = new Map<string, { sourceId: string; frames: Map<number, Job> }>();
        const indices = stage?.indices ?? new Set(frameIndexes!);
        for (const variant of stage ? [stage.variant] : variants) {
          try {
            const exact = exactCutDonors.get(variant.id);
            const existingDonor = cutDonors.get(variant.id);
            const keys = stage ? batch.cutFrameKeys!.get(variant.id)! : exact ? undefined : cutFrameKeys(variant);
            // Bind each donor lane to at most one recipient, preserving
            // exact variant identity before matching changed candidate poses.
            const sourceIds = existingDonor ? [existingDonor] : [...source.cutFrameKeys?.keys() ?? []]
              .filter(id => !reserved.has(id));
            for (const sourceId of sourceIds) {
              const prior = source.cutFrameKeys?.get(sourceId);
              const matches = new Set([...matchingFrames(source, sourceId, epoch, indices).keys()].filter(index =>
                exact === sourceId || keys?.has(index) && keys.get(index) === prior?.get(index)));
              if (!matches.size) continue;
              const editorial = stage?.editorial ?? prepareVariant(variant).editorial!;
              const valid = await verifiedCutIndices(editorial.audition, matches, source);
              if (readVisualEpoch?.() !== epoch || !batches.has(source.id) || batch.cancelling ||
                  invalidateStaleContinuous(batch) || invalidateFlatReuse(batch)) return;
              const frames = matchingFrames(source, sourceId, epoch, valid);
              if (frames.size) {
                cutDonors.set(variant.id, sourceId);
                loans.set(variant.id, { sourceId, frames });
                reserved.add(sourceId);
              }
              break;
            }
          } catch { /* Unproved picture follows the normal capture path. */ }
        }
        if (readVisualEpoch?.() !== epoch || !batches.has(source.id) || batch.cancelling ||
            invalidateStaleContinuous(batch) || invalidateFlatReuse(batch) || !loans.size) return;
        batch.borrowedFlatEpoch = epoch;
        // Sound is prepared for this exact range again, never inherited
        // merely because the picture matches.
        attachBorrowed(source, false, false, loans);
      }

      async function borrowCurrentCutFrames(variant: RehearsalObservationVariant, editorial: EditorialObservation, desired: number[]) {
        const epoch = readVisualEpoch?.();
        if (!epoch || invalidateFlatReuse(batch)) return;
        const row = batch.continuousRows!.get(variant.id)!;
        const keys = batch.cutFrameKeys?.get(variant.id);
        const poseKeys = batch.cutPoseKeys?.get(variant.id);
        if (!keys?.size && !poseKeys?.size) return;
        const target = new Set(desired.map(time => Math.round(time * editorial.audition.fps / 1000)));
        const current = retainedContinuousFrames(batch, variant.id);
        const missing = [...target].filter(index => !current.has(index));
        if (!missing.length) return;
        const matches = new Map<number, { frame: ObservedFrame; job: Job }>();
        // 1) Cross-lane exact-index match (includes unchanged occurrences on unsupported shots).
        for (const [sourceId, sourceKeys] of batch.cutFrameKeys!) {
          if (sourceId === variant.id) continue;
          const source = retainedContinuousFrames(batch, sourceId);
          for (const index of missing) {
            if (!keys?.has(index) || keys.get(index) !== sourceKeys.get(index) || matches.has(index)) continue;
            const retained = source.get(index);
            if (retained?.job.flatRendererEpoch === epoch) matches.set(index, retained);
          }
        }
        // 2) Same-lane and cross-lane formal pose match across repeated occurrences
        //    so duplicate Shot appearances share one PNG file and one decoder slot.
        if (poseKeys?.size) {
          const retainedByPose = new Map<string, { frame: ObservedFrame; job: Job }>();
          const indexSource = (sourceId: string, source: Map<number, { frame: ObservedFrame; job: Job }>) => {
            const srcPoseKeys = batch.cutPoseKeys?.get(sourceId);
            if (!srcPoseKeys?.size) return;
            for (const [srcIndex, retained] of source) {
              if (retained.job.flatRendererEpoch !== epoch) continue;
              const srcPose = srcPoseKeys.get(srcIndex);
              if (srcPose && !retainedByPose.has(srcPose)) retainedByPose.set(srcPose, retained);
            }
          };
          indexSource(variant.id, current);
          for (const sourceId of batch.cutPoseKeys!.keys()) {
            if (sourceId !== variant.id) indexSource(sourceId, retainedContinuousFrames(batch, sourceId));
          }
          for (const index of missing) {
            if (matches.has(index)) continue;
            const poseKey = poseKeys.get(index);
            const retained = poseKey ? retainedByPose.get(poseKey) : undefined;
            if (!retained) continue;
            const timeMs = exportFrameTimeMs(index, editorial.audition.fps);
            const mapped = mapProjectTime(editorial.audition, timeMs);
            if (!mapped.shot || mapped.transition) continue;
            matches.set(index, {
              job: retained.job,
              frame: {
                ...retained.frame,
                frameIndex: index,
                editorial: { timeMs, shotId: mapped.shot.id, ...(mapped.occurrenceId ? { occurrenceId: mapped.occurrenceId } : {}) },
              },
            });
          }
        }
        if (!matches.size) return;
        const valid = await verifiedCutIndices(editorial.audition, matches.keys(), batch);
        if (!valid.size) return;
        if (readVisualEpoch?.() !== epoch || batch.cancelling || invalidateStaleContinuous(batch) || invalidateFlatReuse(batch)) return;
        batch.borrowedFlatEpoch = epoch;
        row.peerFrames ??= new Map();
        // The originating row remains the single owner until batch retirement.
        for (const [index, retained] of matches) if (valid.has(index)) row.peerFrames.set(index, retained);
      }

      let releaseRendererReuse: ReturnType<NonNullable<typeof beginBoundedRendererReuse>> | undefined;
      let freezeWorkspace: ExportPreparationService | undefined;
      const freezeLeases = new Map<string, StageFreezeLease>();
      try {
        if (invalidateStaleContinuous(batch)) return;
        const pictureProofStarted = performance.now();
        if (verifiedFlatReuse && previousBatch) await borrowVerifiedFlatFrames(previousBatch);
        else if (verifyCutReuse && !stagedCutProof && previousBatch?.status === 'completed') await borrowVerifiedCutFrames(previousBatch);
        if (progress && !stagedCutProof) progress.visualProofMs = Math.round(performance.now() - pictureProofStarted);
        if (batch.cancelling || invalidateStaleContinuous(batch)) return;
        // A failed loan discards its tentative reader. Fresh captures and
        // subsequent loans must use the same final set of fingerprints.
        const workspace = makePreparation(budget, batch.frozenMedia, undefined, acrossShots || undefined);
        freezeWorkspace = workspace;
        batch.cancelPreparation = id => { workspace.cancel(id); };
        if (!geometryOnly) releaseRendererReuse = beginBoundedRendererReuse?.();
        if (batch.borrowedJobs?.size) batch.assessment.forEach(row => markFirstReadable(row.id));
        let ranStage = false;
        for (const entry of schedule) {
          if (batch.cancelling || invalidateStaleContinuous(batch)) break;
          // Preserve the real first priority group. Thereafter grant at most
          // one still before returning to another batch stage, so a stream of
          // short requests cannot indefinitely prevent the long batch's work.
          if (ranStage && entry.stage !== 'priority' && entry.stage !== 'target' && !geometryOnly) {
            await serveWaitingForeground(batch);
            if (batch.cancelling || invalidateStaleContinuous(batch)) break;
          }
          ranStage = true;
          if (entry.stage === 'plan-beat') {
            // The explicit target stills are already captured. Resolve the
            // selected native cue separately in each frozen lane, then choose
            // one shared range without altering the full request or its clock.
            const evidence = variants.map(variant => {
              try {
                const prepared = prepareVariant(variant);
                return rehearsalBeatLane(prepared.preview, prepared.target, beatAnchor!, Boolean(acrossShots), editorialOccurrenceId);
              } catch { return undefined; }
            });
            const planned = planRehearsalBeatWindow(frameIndexes!, fps, batch.priorityFrames![0]!, evidence,
              MAX_OBSERVATION_SAMPLES, 2 * MAX_OBSERVATION_SAMPLES, sampleTime);
            batch.beatWindow = planned;
            if (planned.status === 'planned') {
              batch.beatLanes = new Map(variants.map((variant, index) => [variant.id, evidence[index]!]));
              targetOffset = planned.startFrame - frameIndexes![0]!;
              openingFrames = frameIndexes!.slice(targetOffset, targetOffset + planned.endFrame - planned.startFrame + 1);
              if (openingFrames.length === frameIndexes!.length) {
                batch.beatUsesFullContext = true;
                prefixTimes = undefined;
              } else prefixTimes = new Set(common!.slice(targetOffset, targetOffset + openingFrames.length));
            } else prefixTimes = undefined;
            continue;
          }
          if (beatAnchor && !prefixTimes && (entry.stage === 'prefix' || entry.stage === 'publish')) continue;
          if (entry.stage === 'publish') {
            if (!await confirmBorrowedStillSources()) break;
            // Publish an immutable playable prefix while capture continues.
            if (sameSnapshot(getIdentity(projectRoot), frozenBaseline)) {
              try {
                await writePlayablePrefix(batch, confirmBorrowedStillSources);
                if (progress && !batch.cancelling && !invalidateStaleContinuous(batch) && batch.prefixPlayback) {
                  const verified = verifiedPrefix(batch, new Map(batch.assessment.map(row =>
                    [row.id, retainedContinuousFrames(batch, row.id)] as const)));
                  if (verified?.file) {
                    const at = elapsed();
                    progress.firstPlayableMs = at;
                    if (!verified.audioUnavailable && verified.defaultLaneAudible && progress.firstAudiblePlayableMs === undefined) {
                      progress.firstAudiblePlayableMs = at;
                    }
                  }
                }
              } catch { if (beatAnchor) batch.beatPrefixFailure = 'publication-failed'; /* Full playback is unaffected. */ }
              if (progressiveEligible && progressiveLanes.size > 0 && variants.every(variant => silentLanes.has(variant.id) || progressiveLanes.has(variant.id))) batch.progressiveAudio = true;
              useIntermediate = Boolean(batch.prefixPlayback) && (silentLanes.size === variants.length || batch.progressiveAudio === true);
              if (!useIntermediate) signalIntermediate?.(0);
            }
            continue;
          }
          if (entry.stage === 'publish-intermediate') {
            if (useIntermediate && !await confirmBorrowedStillSources()) break;
            if (useIntermediate) signalIntermediate?.(intermediateAudioFailed ? 0 : intermediateCount);
            continue;
          }
          const { variant, index, stage } = entry;
          if (stage === 'intermediate' && !useIntermediate) continue;
          const priorityOnly = stage === 'priority' || stage === 'target';
          const row = batch.assessment[index]!;
          try {
            if (!sameSnapshot(getIdentity(projectRoot), frozenBaseline)) {
              row.error = 'The Project revision changed before this candidate could freeze.';
              continue;
            }
            if (!priorityOnly && priority.size && !admitted.has(variant.id)) continue;
            const { preview, target, plan, times, editorial } = prepareVariant(variant);
            if (!stagedCutProof && batch.cutFrameKeys && !batch.cutFrameKeys.has(variant.id)) {
              try { cutFrameKeys(variant, editorial); } catch { /* No formal image proof for this lane. */ }
            }
            if (batch.continuousRows) {
              const continuous = batch.continuousRows.get(variant.id)!;
              if (editorialReview && editorial) {
                continuous.editorialPosition = editorialReviewPosition(editorial.audition, action.shotId, editorialReview);
                continuous.editorialDeformation = editorialDeformationAudit(editorial.audition,action.shotId,editorialReview,frameIndexes!);
                continuous.editorialContinuity = editorialContinuityEvidence(editorial.audition,editorialReview);
                continuous.editorialTechniqueSamples = editorialTechniqueSamples(editorial.audition, action.shotId, editorialReview, frameIndexes!);
                if (editorialReview.technique?.kind==='intentional-miss') {
                  // One exact managed-byte verification per frozen lane, including hidden prop/actor registrations.
                  continuous.editorialMissMediaReady ??= await verifyEditorialMissMedia(projectRoot,editorial.audition,action.shotId,editorialReview);
                  if (!continuous.editorialMissMediaReady) {
                    const position=continuous.editorialPosition;
                    if (position?.technique) continuous.editorialPosition={...position,authored:'unavailable',
                      technique:{...position.technique,status:'unavailable'}};
                    continuous.editorialTechniqueSamples=continuous.editorialTechniqueSamples?.map(sample=>sample.technique
                      ? {...sample,status:'unavailable',technique:{...sample.technique,status:'unavailable'}} : sample);
                  }
                }
              }
              if (editorial && !batch.editorialSupport?.blockedRanges.length) {
                const candidateSupport = inspectEditorialRangeSupport(editorial.audition, frameIndexes![0]!, frameIndexes!.at(-1)!, action.shotId, editorialOccurrenceId);
                if (candidateSupport.blockedRanges.length) batch.editorialSupport = candidateSupport;
              }
              if (stage === 'prefix' && intermediateCount) {
                // Even an opening with no WAV can have audio later. Ask the
                // same full-range mix planner, not the prefix artifact.
                try {
                  if (editorial ? !hasEditorialSound(editorial)
                    : !continuousSoundtrack(preview, target, times[0]!, frameIndexes!.at(-1)!)) silentLanes.add(variant.id);
                } catch { /* An unavailable mix plan is not proof of silence. */ }
              }
              if (!priorityOnly && batch.audit) {
                let finalFrame = Math.max(0, Math.ceil(target.durationMs * preview.fps / 1000) - 1);
                if (finalFrame > 0 && frameTimeMs(finalFrame, preview.fps) >= target.durationMs) finalFrame--;
                continuous.finalShotFrame = editorial ? batch.continuousFrames!.at(-1)! : finalFrame;
                continuous.noteSources = new Set(batch.audit.rules.notes?.flatMap(note => {
                  const time = frameTimeMs(note.frame, preview.fps);
                  return note.candidateId === variant.id && note.source && matchesAuditNoteSource(target, time, note.source, note.layerId)
                    ? [auditNoteSourceKey(note.frame, note.source, note.layerId)] : [];
                }) ?? []);
                const sound = batch.audit.rules.contactSound;
                if (sound) continuous.auditAudio = readAuditAudioClock(target, preview.fps, sound);
                if (!continuous.performanceReview && (batch.audit.rules.eyeOcclusion || batch.audit.rules.gripSlip)) {
                  const referenceVariant = variants.find(item => item.id === batch.audit!.rules.gripSlip?.referenceId && item.id !== variant.id);
                  const referenceRow = referenceVariant && batch.assessment.find(item => item.id === referenceVariant.id);
                  let reference: Parameters<typeof readRehearsalPerformanceReview>[6];
                  if (referenceVariant && referenceRow) {
                    try {
                      const prepared = projectVariant(referenceVariant, frozenBaseline);
                      reference = { id: referenceRow.id, version: referenceRow.version, project: prepared.preview, shot: prepared.target };
                    } catch { /* Failed projection must not block observation. */ }
                  }
                  continuous.performanceReview = editorial && editorialSequenceId && editorialOccurrenceId
                    ? await readEditorialEyeReview(projectRoot, batch.frozenMedia, batch.audit.rules,
                      { id: row.id, version: row.version, project: preview, shot: target }, batch.continuousFrames!, editorialSequenceId, editorialOccurrenceId, action.cameraMode ?? 'static', {
                        id: frozenBaseline.project.editorialSequences?.find(sequence => sequence.id === editorialSequenceId)?.occurrences
                          .find(occurrence => occurrence.id === editorialOccurrenceId)?.takeId ??
                          frozenBaseline.project.shotTakes?.find(set => set.shotId === action.shotId)?.activeId,
                      })
                    : await readRehearsalPerformanceReview(projectRoot, batch.frozenMedia, batch.audit.rules,
                    { id: row.id, version: row.version, project: preview, shot: target },
                    batch.continuousFrames![0]!, batch.continuousFrames!.at(-1)!, reference, action.cameraMode ?? 'static');
                }
              }
              if (!priorityOnly && batch.alignment) {
                const { layerId } = batch.alignment;
                const source = target.layers.find(layer => layer.id === layerId)?.source;
                continuous.characterId = source?.kind === 'character' ? source.characterId : undefined;
                continuous.contacts = footContactObservation(preview, target, layerId, times[0]!, times.at(-1)!);
              }
              // Preserve the caller's priority order without changing returned order.
              // A failed priority sample remains missing for explicit retry.
              // Do not silently spend the capture budget twice on the same sample.
              const targetTime = priority.values().next().value;
              const desired = priorityOnly ? [...priority].filter(time => times.includes(time) &&
                (!stagedCutProof || time === targetTime))
                : times.filter(time =>
                  // After both targets, take neighboring stills with the
                  // existing short-window capture, rather than paying for an
                  // additional full preparation per lane. If no prefix can
                  // play, keep these stills first in the background round.
                  (stagedCutProof ? time !== targetTime : !priority.has(time)) &&
                  (!prefixTimes || (prefixTimes.has(time) || stagedCutProof && priority.has(time)) === (stage === 'prefix')) &&
                  (!useIntermediate || stage === 'prefix' || intermediateTimes.has(time) === (stage === 'intermediate')));
              if (stagedCutProof && !priorityOnly) {
                const neighbors = [...priority].filter(time => desired.includes(time));
                desired.splice(0, desired.length, ...neighbors, ...desired.filter(time => !priority.has(time)));
              }
              const pictureStage: NonNullable<NonNullable<Batch['progress']>['pictureStages']>[number] | undefined =
                stagedCutProof && progress ? { candidateId: variant.id, stage, requestedFrames: desired.length, keyFramesChecked: 0 } : undefined;
              if (pictureStage) (progress!.pictureStages ??= []).push(pictureStage);
              if (editorial && batch.cutFrameKeys) {
                const proofStarted = performance.now();
                if (stagedCutProof) {
                  const indices = new Set(desired.map(time => Math.round(time * editorial.audition.fps / 1000)));
                  const priorCount = checkedCutIndexes.get(variant.id)?.size ?? 0;
                  try { cutFrameKeys(variant, editorial, indices); } catch { /* No formal proof for unavailable frames. */ }
                  if (pictureStage) pictureStage.keyFramesChecked = (checkedCutIndexes.get(variant.id)?.size ?? 0) - priorCount;
                  if (previousBatch?.status === 'completed') {
                    await borrowVerifiedCutFrames(previousBatch, { variant, editorial, indices });
                  }
                }
                await borrowCurrentCutFrames(variant, editorial, desired);
                if (pictureStage) {
                  pictureStage.proofMs = Math.round(performance.now() - proofStarted);
                  progress!.visualProofMs = (progress!.visualProofMs ?? 0) + pictureStage.proofMs;
                }
                markFirstReadable(variant.id);
                if (batch.cancelling || invalidateStaleContinuous(batch)) break;
              }
              const retainedFrameTimes = () => new Set(
                [...retainedContinuousFrames(batch, variant.id).values()].map(({ frame }) => frame.editorial?.timeMs ?? frame.shotTimeMs),
              );
              let knownTimes = retainedFrameTimes();
              const missing = desired.filter(time => !knownTimes.has(time));
              for (let index = 0; index < missing.length && !batch.cancelling; index += MAX_OBSERVATION_SAMPLES) {
                if (index > 0 && !priorityOnly) {
                  await serveWaitingForeground(batch);
                  if (batch.cancelling || invalidateStaleContinuous(batch)) break;
                }
                if (!sameSnapshot(getIdentity(projectRoot), frozenBaseline)) {
                  row.error = 'The Project revision changed before all frames could freeze.';
                  break;
                }
                const rawSegment = missing.slice(index, index + MAX_OBSERVATION_SAMPLES).filter(time => editorial || time < target.durationMs);
                if (!rawSegment.length) continue;
                // Re-check newly captured segments in this same lane so later repeated occurrences
                // reuse earlier occurrences rendered within the same batch.
                let segment = rawSegment;
                if (index > 0 && editorial && batch.cutPoseKeys?.get(variant.id)?.size) {
                  const proofStarted = performance.now();
                  await borrowCurrentCutFrames(variant, editorial, rawSegment);
                  if (pictureStage) {
                    const proofMs = Math.round(performance.now() - proofStarted);
                    pictureStage.proofMs = (pictureStage.proofMs ?? 0) + proofMs;
                    progress!.visualProofMs = (progress!.visualProofMs ?? 0) + proofMs;
                  }
                  knownTimes = retainedFrameTimes();
                  segment = rawSegment.filter(time => !knownTimes.has(time));
                }
                if (!segment.length) continue;
                const id = randomUUID();
                const cmd: ObservationCommand = { name: 'observe.frames', session, expectedRevision: action.expectedRevision,
                  jobId: id, shotId: action.shotId, samples: { kind: 'times', timesMs: segment }, output: action.output,
                  cameraMode: action.cameraMode, layerIds: action.layerIds };
                const job: Job = { id, signature: '', comparisonKey: '', projectId: session.projectId, instanceId: session.instanceId,
                  revision: batch.revision, shotId: action.shotId, count: segment.length, status: 'running', cancelling: false,
                  timing: {}, renderSettings, allowPartialFrames: true,
                  ...((motion?.candidateId === variant.id || batch.flatLanes?.get(variant.id)?.key.startsWith('native-observation:adaptive:mesh:')) && { recordMotionFrames: true }), followTargets: action.continuous?.follow?.targets,
                  fixedSupport: batch.audit?.rules.fixedSupport, loopSeam: batch.audit?.rules.loopSeam, jointContinuity: batch.audit?.rules.jointContinuity, rehearsal: { baseline: frozenBaseline, project: preview } };
                continuous.jobs.push(job);
                active = job;
                const pictureStarted = performance.now();
                job.completion = run(job, projectRoot, { ...frozenBaseline, project: preview }, cmd, segment, undefined, workspace, editorial, priorityOnly ? 'key-frame' : 'continuous',
                  stagedFreeze ? { candidateId: variant.id, leases: freezeLeases, media: batch.frozenMedia, budget,
                    invalidate: reason => { batch.invalidated = true; batch.sheetError = reason + ' Request a fresh observation.'; } } : undefined);
                await job.completion;
                if (progress) {
                  progress.pictureWorkMs = (progress.pictureWorkMs ?? 0) + Math.round(performance.now() - pictureStarted);
                  if (pictureStage && job.timing?.frozenInput) {
                    const key = job.timing.frozenInput === 'built' ? 'frozenBuilds' : 'frozenReuses';
                    pictureStage[key] = (pictureStage[key] ?? 0) + 1;
                  }
                  for (const key of ['pictureFreezeMs', 'pictureCaptureMs', 'pictureVerifyMs'] as const) {
                    const elapsed = job.timing?.[key];
                    if (elapsed !== undefined) {
                      progress[key] = (progress[key] ?? 0) + elapsed;
                      if (pictureStage) {
                        const stageKey = key === 'pictureFreezeMs' ? 'freezeMs' : key === 'pictureCaptureMs' ? 'captureMs' : 'verifyMs';
                        pictureStage[stageKey] = (pictureStage[stageKey] ?? 0) + elapsed;
                      }
                    }
                  }
                }
                markFirstReadable(variant.id);
                if (job.error) row.error = job.error;
              }
              if (batch.cancelling || invalidateStaleContinuous(batch)) break;
              if (stagedCutProof) markPrioritiesReadable();
              if (priorityOnly) continue;
              const beatStage = stage === 'prefix' || (batch.beatUsesFullContext && stage === 'remainder');
              if (beatStage) markBeatPicturesReadable();
              if (stage === 'intermediate') {
                if (batch.progressiveAudio && progressiveLanes.has(variant.id)) {
                  try {
                    const endFrame = frameIndexes![intermediateCount - 1]!;
                    if (editorial ? hasEditorialSound(rehearsalEditorialObservation(preview, editorialSequenceId, frameIndexes![0]!, endFrame))
                      : continuousSoundtrack(preview, target, times[0]!, endFrame)) {
                      continuous.intermediateSoundtrack = await progressiveSlice(continuous.soundtrack!, intermediateCount);
                    }
                  } catch { intermediateAudioFailed = true; }
                }
                continue;
              }
              const follow = action.continuous?.follow;
              if (follow) {
                const manual = new Map(follow.tracks?.find(track => track.candidateId === variant.id)?.frames.map(frame => [frame.frameIndex, frame.points]));
                const inferred = new Map([...retainedContinuousFrames(batch, variant.id)].map(([index, { frame }]) =>
                  [index, frame.footPoints]));
                continuous.regions = continuousFootRegions(renderSettings, follow,
                  frameIndexes!.map(frame => manual.get(frame) ?? (occluded.has(frame) ? undefined : inferred.get(frame))));
              }
              const audioOwners = continuous.jobs.filter(job => job.owned && job.status === 'completed');
              const owner = audioOwners.find(job => !batch.borrowedJobs?.has(job)) ?? audioOwners[0] ??
                continuous.peerFrames?.values().next().value?.job;
              const initial = stage === 'prefix';
              const audibleFrames = initial ? openingFrames! : frameIndexes!;
              if (beatStage && !initial && continuous.soundtrack &&
                  verifiedFrameReader(continuous.soundtrack.owner)(continuous.soundtrack.path) &&
                  retainedContinuousFrames(batch, variant.id).size === audibleFrames.length)
                markBeatAudio(variant.id, 'verified-waveform');
              if (owner && (initial || !continuous.soundtrack) && !batch.cancelling) {
                try {
                  // Bound audio on disk, not just with the player's RAF. A
                  // backgrounded window must not play into unrendered frames.
                  const audible = editorial && initial
                    ? rehearsalEditorialObservation(preview, editorialSequenceId, audibleFrames[0]!, audibleFrames.at(-1)!) : editorial;
                  const mix = audible
                    ? hasEditorialSound(audible) ? audible : undefined
                    : continuousSoundtrack(preview, target, initial ? times[targetOffset]! : times[0]!, audibleFrames.at(-1)!);
                  if (!mix && !(initial && progressiveEligible)) {
                    if (initial && targetLocalPlayback) {
                      if (batch.beatLanes?.get(variant.id)?.sound === 'scheduled') throw new Error('Selected beat soundtrack missing.');
                      continuous.targetSoundReady = true;
                    }
                    if (beatStage && batch.beatLanes?.get(variant.id)) markBeatAudio(variant.id,
                      batch.beatLanes.get(variant.id)!.sound === 'silent' ? 'explicit-silent' : 'unavailable');
                    continue;
                  }
                  const retained = retainedContinuousFrames(batch, variant.id);
                  if (audibleFrames.some(frame => !retained.has(frame))) {
                    const message = '本版画格不齐，完整同期声不可试听。';
                    if (initial) continuous.prefixAudioError = message;
                    else continuous.audioError = message;
                    if (beatStage) markBeatAudio(variant.id, 'unavailable');
                    continue;
                  }
                  if (initial && progressiveEligible && !silentLanes.has(variant.id) && (editorial
                    ? editorial.range.endMs - editorial.range.startMs === frameIndexes!.length * 1000 / fps &&
                      supportsObservationMix(editorial.audition, editorial.range)
                    : frameTimeMs(frameIndexes!.at(-1)! + 1, fps) <= target.durationMs)) {
                    try {
                      // Resolve retiming, cuts and repeated occurrences once on
                      // the sequence clock. Never substitute the source Shot.
                      const full = editorial ?? continuousSoundtrack(preview, target, times[0]!, frameIndexes!.at(-1)!);
                      if (full) {
                        const sound = await prepareContinuousSoundtrack(owner, frozenBaseline, preview, full, batch, false, variant.id,
                          editorial ? frameIndexes!.length : undefined);
                        if (!sound) throw new Error('No frozen full waveform.');
                        continuous.soundtrack = sound;
                        // Validate even a silent opening against the same frozen byte source.
                        const prefix = await progressiveSlice(continuous.soundtrack, MAX_OBSERVATION_SAMPLES);
                        if (mix) continuous.prefixSoundtrack = prefix;
                        progressiveLanes.add(variant.id);
                        continue;
                      }
                    } catch { /* Unsupported waveform; use the existing opening/full route. */ }
                  }
                  if (!mix) continue;
                  const soundtrack = await prepareContinuousSoundtrack(owner, frozenBaseline, preview, mix, batch, initial, variant.id,
                    editorial ? audibleFrames.length : undefined);
                  if (soundtrack) {
                    if (initial) continuous.prefixSoundtrack = soundtrack;
                    else continuous.soundtrack = soundtrack;
                  }
                  if (initial && targetLocalPlayback) {
                    if (!soundtrack || !verifiedFrameReader(soundtrack.owner)(soundtrack.path)) throw new Error('Frozen target soundtrack unavailable.');
                    if (!soundtrack.identity) {
                      const identity = soundtrack.owner.owned?.files.get(soundtrack.path);
                      const bytes = identity && identity.size <= 32n * 1024n * 1024n &&
                        await readCapturedFrame(soundtrack.owner, soundtrack.path, batch, { offset: 0, length: Number(identity.size) });
                      if (!bytes) throw new Error('Frozen target soundtrack unavailable.');
                      clipObservationPcmPrefix(bytes, audibleFrames.length, fps, audibleFrames.length);
                    }
                    continuous.targetSoundReady = true;
                    if (beatStage) markBeatAudio(variant.id, 'verified-waveform');
                  } else if (beatStage) markBeatAudio(variant.id,
                    soundtrack && verifiedFrameReader(soundtrack.owner)(soundtrack.path) ? 'verified-waveform' : 'unavailable');
                } catch (error) {
                  if (!batch.cancelling) {
                    const message = error instanceof EditorialSoundtrackUnavailable
                      ? error.message : '这个候选的同期声暂不可用。画格仍可对照。';
                    if (initial) continuous.prefixAudioError = message;
                    else continuous.audioError = message;
                    if (beatStage) markBeatAudio(variant.id, 'unavailable');
                  }
                }
              }
              continue;
            }
            if (times.some(time => time >= target.durationMs)) throw new Error('The common sample times are outside this candidate.');
            const id = randomUUID();
            const silhouetteStageSize = silhouette?.plan.lanes[action.candidateIds.indexOf(variant.id)]?.offset?.stageSize;
            const cmd: ObservationCommand = { name: 'observe.frames', session, expectedRevision: action.expectedRevision,
              jobId: id, shotId: action.shotId, samples: { kind: 'times', timesMs: times }, output: action.output,
              cameraMode: action.cameraMode, region: action.region, layerIds: action.layerIds };
            const job: Job = { id, signature: '', comparisonKey: '', projectId: session.projectId, instanceId: session.instanceId,
              revision: batch.revision, shotId: action.shotId, count: times.length, status: 'running', cancelling: false,
              region: action.region, silhouetteStageSize,
              renderSettings: silhouetteStageSize ? { ...renderSettings, ...silhouetteStageSize } : renderSettings,
              allowPartialFrames: Boolean(silhouette), ...(silhouette?.nativeWindow && { silhouetteWindow: true as const }), rehearsal: { baseline: frozenBaseline, project: preview } };
            job.beatLabels = plan?.beatLabels;
            job.trajectory = action.includeTrajectory;
            if (geometryOnly) {
              const camera = prepareShotCamera(preview, target, action.cameraMode ?? 'static');
              const selected = action.layerIds && new Set(action.layerIds);
              job.samples = times.map(t => evaluateSample(preview, target, t, camera, selected, undefined, undefined, action.reachProbe));
              const samplePlan = plan?.samples ?? action.samples;
              job.geometry = geometryFromSamples(preview, job.samples, action.reachProbe,
                samplePlan?.kind === 'reach-window' ? samplePlan : undefined, target.durationMs);
              delete job.rehearsal;
              job.status = 'completed';
              row.job = job;
              continue;
            }
            row.job = job;
            active = job;
            job.completion = run(job, projectRoot, { ...frozenBaseline, project: preview }, cmd, times, undefined, workspace, undefined, 'batch-analysis');
            await job.completion;
          } catch (error) {
            row.error = error instanceof Error ? error.message : 'The rehearsal candidate could not be rendered.';
          } finally {
            if (priorityOnly && (progress?.lanes || index === variants.length - 1)) markPrioritiesReadable();
          }
        }
        if (silhouette && !batch.cancelling && sameSnapshot(getIdentity(projectRoot), frozenBaseline)) {
          const samples = new Map<number, ReturnType<typeof measureSilhouetteAlpha>>();
          for (const time of silhouette.times) {
            const verified = silhouette.plan.verifiedPartTimes ?? silhouette.plan.verifiedLayerTimes;
            if (verified && !verified.has(time)) continue;
            if (batch.cancelling || !sameSnapshot(getIdentity(projectRoot), frozenBaseline)) break;
            try {
              const bytes = await Promise.all(batch.assessment.map(({ job }) => {
                const frame = job?.frames?.find(row => row.shotTimeMs === time);
                return job && frame ? readCapturedFrame(job, frame.path, batch) : undefined;
              }));
              const byRole = new Map(silhouette.plan.lanes.map(({ role }, index) => [role, bytes[index]] as const));
              const tip = byRole.get('tip'), torso = byRole.get('torso'), front = byRole.get('front'), clippedTip = byRole.get('clipped-tip');
              if (tip && (torso || !silhouette.probe.torsoLayerId) && (!silhouette.plan.hasFront || front) && (!silhouette.plan.hasTipMask || clippedTip) &&
                  !batch.cancelling && sameSnapshot(getIdentity(projectRoot), frozenBaseline)) {
                const measured = measureSilhouetteAlpha(renderSettings.width, renderSettings.height,
                  tip, torso, front, silhouette.probe.includeProtrusion, clippedTip,
                  silhouette.plan.fullContourOffset && {
                    offset: silhouette.plan.fullContourOffset, png: byRole.get('full-tip'), contributionKnown: !silhouette.plan.verifiedPartTimes,
                    wholeCharacter: silhouette.plan.wholeCharacter,
                  }, silhouette.probe.focusRegion);
                const visibilityKnown = !silhouette.plan.verifiedPartTimes;
                samples.set(time, visibilityKnown ? measured : { ...measured, visibleAlphaFraction: null,
                  visibilityBreakdown: measured.visibilityBreakdown?.scope === 'full-contour-alpha' ? measured.visibilityBreakdown : undefined });
              }
            } catch { /* No pixel receipt for a missing or invalid frame. */ }
          }
          if (!batch.cancelling && sameSnapshot(getIdentity(projectRoot), frozenBaseline)) silhouette.samples = samples;
        } else if (!batch.cancelling && !batch.continuousRows) await summarizeBatch(batch, action, variants, session.projectId);
        if (!batch.cancelling && batch.continuousRows && !invalidateStaleContinuous(batch)) {
          if (picture && frameIndexes) {
            const a = retainedContinuousFrames(batch, picture.referenceId);
            const b = retainedContinuousFrames(batch, picture.candidateId);
            batch.picturePairs = await captureRehearsalPixelPairs(picture, renderSettings, frameIndexes, async frame => {
              const left = a.get(frame), right = b.get(frame);
              const expectedTime = sampleTime(frame, batch.fps!);
              if (!left || !right) return;
              if (editorialOccurrenceId) {
                const l = left.frame.editorial, r = right.frame.editorial;
                if (l?.occurrenceId !== editorialOccurrenceId || r?.occurrenceId !== editorialOccurrenceId ||
                    l.timeMs !== expectedTime || r.timeMs !== expectedTime) return;
                const checked = (id: string) => batch.continuousRows?.get(id)?.performanceReview?.eye?.outputScope?.exclusiveFrames.includes(frame);
                if (!checked(picture.referenceId) || !checked(picture.candidateId)) return;
              } else if (left.frame.shotTimeMs !== expectedTime || right.frame.shotTimeMs !== expectedTime) return;
              const first = await readCapturedFrame(left.job, left.frame.path, batch);
              const second = await readCapturedFrame(right.job, right.frame.path, batch);
              if (first && second) return { frame, timeMs: expectedTime, a: first, b: second };
            }, () => batch.cancelling);
          }
          const contourRule = batch.audit?.rules.eyeOcclusion;
          if (contourRule && !action.region && !action.layerIds && !action.continuous?.follow && frameIndexes) {
            for (const variant of variants) {
              try {
                const eye: RehearsalPerformanceReview['eye'] = batch.continuousRows.get(variant.id)?.performanceReview?.eye;
                if (!eye) continue;
                const { preview, target, editorial } = prepareVariant(variant);
                if (renderSettings.width !== preview.width || renderSettings.height !== preview.height) continue;
                const selected = eye.peakPictureFrames?.map(item => item.frame) ?? batch.priorityFrames ?? frameIndexes.slice(0, 1);
                const samples: NonNullable<NonNullable<RehearsalPerformanceReview['eye']>['contourSamples']> = [];
                const confirmedFrames: number[] = [];
                const retained = retainedContinuousFrames(batch, variant.id);
                for (const frame of selected.slice(0, 3)) {
                  const capture = retained.get(frame);
                  if (!capture || batch.cancelling) continue;
                  const timeMs = sampleTime(frame, preview.fps);
                  const mapped = editorial && mapProjectTime(editorial.audition, timeMs);
                  if (mapped && (!eye.outputScope?.exclusiveFrames.includes(frame) || mapped.transition ||
                    mapped.occurrenceId !== editorialOccurrenceId || !mapped.shot ||
                    capture.frame.editorial?.occurrenceId !== mapped.occurrenceId || capture.frame.editorial?.timeMs !== timeMs)) continue;
                  const bytes = await readCapturedFrame(capture.job, capture.frame.path, batch);
                  if (!bytes || retainedContinuousFrames(batch, variant.id, frame).get(frame)?.frame !== capture.frame) continue;
                  const result = await readRigidOcclusionContour(projectRoot, batch.frozenMedia, preview,
                    mapped?.shot ?? target, mapped?.shotLocalTimeMs ?? timeMs, frame, contourRule, bytes, action.cameraMode ?? 'static');
                  if (result) {
                    samples.push({ ...result, timeMs, ...(mapped && {
                      nativeMarkClock: isValidFrameTime(mapped.shotLocalTimeMs, preview.fps) ? 'exact' : 'off-grid',
                    }) });
                    // Only the original lane is an editable current Take. A
                    // candidate's projection cannot inherit its acceptance.
                    const scope = eye.outputScope;
                    if (scope && mapped && variant.id === batch.scope.setId &&
                      matchingIntentionalOcclusion(frozenBaseline.project, { ...result, timeMs, sourceTimeMs: mapped.shotLocalTimeMs,
                        jobId: batch.id, projectId: frozenBaseline.project.id, shotId: batch.scope.shotId, revision: batch.revision,
                        sequenceId: scope.sequenceId, occurrenceId: scope.occurrenceId, takeId: scope.takeId,
                        candidateId: variant.id, candidateVersion: scope.candidateVersion, subjectLayerId: contourRule.subjectLayerId,
                        occluderLayerId: contourRule.occluderLayerId, regionKind: contourRule.regionKind })) confirmedFrames.push(frame);
                  }
                }
                if (samples.length && !batch.cancelling && !invalidateStaleContinuous(batch)) {
                  eye.contourSamples = samples;
                  if (confirmedFrames.length) eye.intentionalOcclusionFrames = confirmedFrames;
                }
              } catch { /* Actual retained images remain available even if contour cannot be verified. */ }
            }
          }
          const owner = [...batch.continuousRows.values()].flatMap(row => row.jobs).find(job => job.owned && job.status === 'completed');
          const owned = owner?.owned;
          if (owner && owned && !invalidateStaleContinuous(batch)) {
            const rows = describeBatch(batch, 'player').candidates;
            // Preserve the actual non-null page inputs before any async
            // reference image work. A deleted previously-published frame
            // cannot become an implicitly absent lane on warm replay.
            const published = new Map<string, PublishedPicture>();
            for (const row of rows) {
              const retained = retainedContinuousFrames(batch, row.id);
              if ('frames' in row && row.frames) for (const [index, frame] of row.frames.entries()) {
                if (!frame.path) continue;
                const capture = retained.get(batch.continuousFrames![index]!);
                if (!capture || capture.frame.path !== frame.path) throw new Error('Published observation picture changed.');
                published.set(frame.path, { owner: capture.job, path: frame.path });
              }
            }
            const reference = batch.alignment && common && referenceContactPlayback(frozenBaseline.project, shot!,
              batch.alignment.layerId, batch.continuousRows.get(batch.alignment.referenceId)?.contacts ?? [], common);
            const framePaths = new Map<string, string>();
            const frameKey = (frame: { assetKey: string; sha256: string }) => frame.assetKey + ':' + frame.sha256;
            let referenceLane;
            if (reference && readReferenceImage) {
              let remaining = OBSERVATION_IMAGE_BUDGET / 4;
              for (const frame of [...reference.real, ...reference.aligned]) {
                if (!frame || batch.cancelling || !remaining || framePaths.has(frameKey(frame))) continue;
                const result = await readReferenceImage(frozenBaseline.project, { projectRoot,
                  assetId: frame.assetKey, sha256: frame.sha256 }).catch(() => undefined);
                const extension = result?.ok ? ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
                  'image/gif': 'gif', 'image/svg+xml': 'svg' } as Readonly<Record<string, string>>)[result.mimeType] : undefined;
                if (!result?.ok || !extension || result.bytes.length > remaining || batch.cancelling) continue;
                remaining -= result.bytes.length;
                const file = path.join(owned.directory, `comparison-reference-${randomUUID()}.${extension}`);
                const handle = await open(file, 'wx');
                try { await handle.writeFile(result.bytes); }
                finally {
                  try { owned.files.set(file, await handle.stat({ bigint: true })); }
                  finally { await handle.close(); }
                }
                if (batch.borrowedJobs?.has(owner)) {
                  batch.referenceFiles ??= { owner, files: new Set() };
                  batch.referenceFiles.files.add(file);
                }
                framePaths.set(frameKey(frame), file);
                published.set(file, { owner, path: file, reference: true });
              }
              const delivery = (frame: NonNullable<typeof reference.real[number]> | null) => {
                const file = frame && framePaths.get(frameKey(frame));
                return frame && file ? { path: file, frameIndex: frame.sampleIndex, sourceTimeMs: frame.sourceTimeMs, deltaMs: frame.deltaMs } : null;
              };
              const real = reference.real.map(delivery), aligned = reference.aligned.map(delivery);
              if (real.some(Boolean) || aligned.some(Boolean)) {
                referenceLane = { real, aligned, region: reference.region };
                batch.reference = {
                  real: real.flatMap(row => row ? [{ frame: row.frameIndex, sourceTimeMs: row.sourceTimeMs }] : []),
                  aligned: aligned.flatMap(row => row ? [{ frame: row.frameIndex, sourceTimeMs: row.sourceTimeMs, deltaMs: row.deltaMs }] : []),
                };
              }
            }
            if (invalidateStaleContinuous(batch) || !await confirmBorrowedStillSources()) return;
            const publicationStarted = performance.now();
            const playbackPath = await writeContinuousComparison(owned.directory, batch.fps!, rows.map(row => ({
              follow: followsCandidate(row.id), label: row.label, alignment: 'alignment' in row ? row.alignment : undefined, audioPath: 'audioPath' in row ? row.audioPath : undefined,
              audioError: 'audioError' in row ? row.audioError : undefined, audit: 'audit' in row ? row.audit : undefined, frames: 'frames' in row && row.frames ? row.frames.map((frame, i) => ({
                frameIndex: batch.continuousFrames![i]!, path: frame.path, region: 'region' in frame ? frame.region : null,
              })) : [],
            })), (file, identity) => { owned.files.set(file, identity); },
              batch.borrowedJobs?.has(owner) ? batch.id : undefined, referenceLane, undefined, batch.editorialReview?.frame ?? (targetLocalPlayback ? batch.priorityFrames?.[0] : undefined),
              playbackDiagnostic(batch.continuousFrames![0]!));
            if (progress) progress.publicationMs = (progress.publicationMs ?? 0) + Math.round(performance.now() - publicationStarted);
            if (!await confirmBorrowedStillSources()) {
              await clearObservation(owner, new Set([playbackPath]));
              return;
            }
            if (!batch.cancelling && !invalidateFlatReuse(batch)) {
              const audible = new Map(rows.flatMap(row => {
                const soundtrack = batch.continuousRows!.get(row.id)?.soundtrack;
                return 'audioPath' in row && row.audioPath && soundtrack ? [[row.id, soundtrack] as const] : [];
              }));
              batch.playback = { owner, path: playbackPath, audible, pictures: [...published.values()] };
            }
          }
        }
      } catch (error) {
        batch.sheetError = error instanceof Error ? error.message : 'Could not prepare the comparison.';
      } finally {
        signalIntermediate?.(0);
        invalidateStaleContinuous(batch);
        for (const { snapshotId } of freezeLeases.values()) {
          await freezeWorkspace?.finalizeCandidateExport(snapshotId).catch(error => {
            batch.sheetError ??= error instanceof Error ? error.message : 'Observation snapshot cleanup failed.';
          });
        }
        freezeLeases.clear();
        await confirmBorrowedStillSources();
        batch.frozenMedia.clear(stagedMedia && !batch.invalidated && !batch.cancelling, !!batch.pairRequest);
        delete batch.cancelPreparation;
        const continuous = batch.continuousRows;
        const counts = batch.assessment.map(row => continuous
          ? retainedContinuousFrames(batch, row.id).size : Number(row.job?.status === 'completed'));
        const completed = counts.filter(count => count === (frameIndexes?.length ?? 1)).length;
        const hasResults = counts.some(count => count > 0);
        if (progress) {
          const playback = !batch.cancelling && !batch.invalidated && batch.playback &&
            verifiedFrameReader(batch.playback.owner)(batch.playback.path);
          // A partial comparison HTML may be useful to inspect missing lanes,
          // but is not a verified playable opening. Only the explicitly
          // verified prefix (above) or the complete matching lanes count.
          if (playback && completed === variants.length && !batch.sheetError) {
            const at = elapsed();
            progress.firstPlayableMs ??= at;
            const defaultLaneId = batch.assessment[0]?.id;
            const defaultSound = defaultLaneId ? batch.playback!.audible.get(defaultLaneId) : undefined;
            if (defaultSound && verifiedFrameReader(defaultSound.owner)(defaultSound.path) && progress.firstAudiblePlayableMs === undefined) {
              progress.firstAudiblePlayableMs = at;
            }
            progress.fullReadyMs = at;
          }
          progress.settledMs = elapsed();
        }
        const terminal: ScreeningTerminal = batch.cancelling ? 'cancelled'
          : silhouette ? silhouette.samples?.size === silhouette.times.length ? 'completed' : silhouette.samples?.size ? 'partial' : 'failed'
          : completed === variants.length && (!continuous || (batch.playback && !batch.sheetError)) ? 'completed' : hasResults ? 'partial' : 'failed';
        if (activeBatch === batch) activeBatch = undefined;
        if (action.screening && settleScreening) {
          // Capture is finished but its budget claim is not yet durable. Keep
          // native ownership until proof has been read and the journal synced.
          batch.screeningSettlement = 'settling';
          try {
            batch.screeningSettlement = await settleScreening(scope => readScreeningEvidence(batch, batch.id, scope, terminal))
              ? 'durable' : 'outcome-unknown';
          } catch { batch.screeningSettlement = 'outcome-unknown'; }
        }
        batch.status = terminal;
        batch.expiry = setTimeout(() => retireBatch(batch), retentionMs);
        batch.expiry.unref();
        releaseRendererReuse?.();
      }
    }

    function playbackDiagnostic(firstFrame: number) {
      if (!beatAnchor || !batch.progress) return undefined;
      const { admittedAt, ...evidence } = batch.progress;
      void admittedAt;
      return { jobId: batch.id, targetFrame: batch.priorityFrames?.[0],
        main: evidence, fallback: batch.beatWindow?.status === 'unavailable' ? batch.beatWindow.reason : batch.beatPrefixFailure ??
          (batch.beatUsesFullContext && batch.progress.lanes?.some(row => row.openingSoundReadyMs === undefined) ? 'sound-unavailable' : undefined),
        lanes: batch.assessment.map(row => {
          const lane = batch.beatLanes?.get(row.id);
          const startMs = sampleTime(firstFrame, batch.fps!);
          return { candidateId: row.id, ...(lane && { sound: lane.sound,
            onsetOffsetMs: lane.onsetMs - startMs, tailEndOffsetMs: lane.tailEndMs - startMs }) };
        }) };
    }

    async function writePlayablePrefix(currentBatch: Batch, confirmBorrowedStillSources: () => Promise<boolean>) {
      const requested = currentBatch.continuousFrames!;
      const lanes = currentBatch.assessment.map(row => ({
        id: row.id, label: row.label, captures: retainedContinuousFrames(currentBatch, row.id), row: currentBatch.continuousRows!.get(row.id)!,
      }));
      const frames = openingFrames!;
      if (lanes.some(lane => frames.some(frame => !lane.captures.has(frame)))) {
        if (beatAnchor) currentBatch.beatPrefixFailure = 'frames-missing';
        return;
      }
      if (targetLocalPlayback && lanes.some(lane => !lane.row.targetSoundReady || lane.row.prefixAudioError)) {
        if (beatAnchor) currentBatch.beatPrefixFailure = 'sound-unavailable';
        return;
      }
      const owner = lanes[0]?.captures.get(frames[0]!)?.job;
      if (!owner?.owned) { if (beatAnchor) currentBatch.beatPrefixFailure = 'publication-failed'; return; }
      const owned = owner.owned;
      const soundtracks = lanes.flatMap(lane => lane.row.prefixSoundtrack ? [lane.row.prefixSoundtrack] : []);
      const candidates = lanes.map(lane => ({
        follow: followsCandidate(lane.id), label: lane.label, audioPath: lane.row.prefixSoundtrack?.path,
        audioError: lane.row.prefixAudioError, frames: frames.map((frameIndex, i) => ({
          frameIndex, path: lane.captures.get(frameIndex)!.frame.path, region: lane.row.regions[targetOffset + i] ?? null,
        })),
      }));
      const register = (file: string, identity: BigIntStats) => { owned.files.set(file, identity); };
      const prefix = { endFrame: requested.at(-1)!, ...(targetLocalPlayback && { targetLocal: true as const }) };
      const publicationStarted = performance.now();
      const playbackPath = await writeContinuousComparison(owned.directory, currentBatch.fps!, candidates,
        register, currentBatch.id + '-start', undefined, prefix, undefined, playbackDiagnostic(frames[0]!));
      if (currentBatch.progress) currentBatch.progress.publicationMs = (currentBatch.progress.publicationMs ?? 0) + Math.round(performance.now() - publicationStarted);
      if (!await confirmBorrowedStillSources()) {
        await clearObservation(owner, new Set([playbackPath]));
        return;
      }
      const record: NonNullable<Batch['prefixPlayback']> = { owner, path: playbackPath, frames, soundtracks, candidates, variants: new Map(), ...(targetLocalPlayback && { targetLocal: true }) };
      currentBatch.prefixPlayback = record;
      if (soundtracks.length && !targetLocalPlayback) {
        // Keep a truly silent player ready without rewriting the original or
        // reading, remixing, or exposing an invalidated WAV on a later open.
        record.silentPath = await writeContinuousComparison(owned.directory, currentBatch.fps!,
          candidates.map(candidate => ({ ...candidate, audioPath: undefined, audioError: '开头同期声失效，当前为静音预览。' })),
          register, currentBatch.id + '-start-muted', undefined, { ...prefix, muted: true });
      }
    }

    async function sliceSoundtrack(sound: Soundtrack, count: number, fps: number, fullCount?: number): Promise<Soundtrack> {
      const { owner, path: source } = sound;
      const original = owner.owned?.files.get(source);
      if (!original || original.size > 32n * 1024n * 1024n || !verifiedFrameReader(owner)(source))
        throw new Error('Observation waveform was unavailable.');
      const bytes = await readCapturedFrame(owner, source, batch, { offset: 0, length: Number(original.size) });
      if (!bytes) throw new Error('Observation waveform changed.');
      const prefix = clipObservationPcmPrefix(bytes, count, fps, fullCount);
      const file = path.join(owner.owned!.directory, 'soundtrack-prefix-' + randomUUID() + '.wav');
      const output = await open(file, 'wx');
      try {
        await output.writeFile(prefix);
        owner.owned!.files.set(file, await output.stat({ bigint: true }));
      } finally { await output.close(); }
      if (!verifiedFrameReader(owner)(file)) throw new Error('Observation prefix changed.');
      return { owner, path: file, sources: sound.sources };
    }

    function supportsObservationMix(project: Project, range: ReturnType<typeof resolveExportScope>,
      groups = selectExportAudioGroups(project, range)) {
      return !evaluateExportPreparationSupport({ ...project, shots: range.shots },
        action.cameraMode ?? 'static', { imagesOnly: false, workbench: true, audioOnly: true, audioGroups: groups }).length;
    }

    async function prepareContinuousSoundtrack(owner: Job, baseline: Snapshot, project: Project,
      { audition, scope }: NonNullable<ReturnType<typeof continuousSoundtrack>>, currentBatch: Batch, initial: boolean, candidateId: string,
      frameCount?: number): Promise<Soundtrack | undefined> {
      if (!exporter.renderObservationSoundtrack || !owner.owned) throw new Error('No rehearsal soundtrack adapter.');
      const store = makePreparation(budget, currentBatch.frozenMedia, { root: projectRoot, baseline, project: audition });
      const controller = new AbortController();
      currentBatch.soundtrackCancellation = controller;
      const directory = owner.owned.directory;
      const attemptId = randomUUID();
      let selectionId: string | undefined;
      let snapshotId: string | undefined;
      const evidence: SoundtrackStage = { candidateId, stage: initial ? 'opening' : 'full', outcome: 'unavailable' };
      if (currentBatch.progress) (currentBatch.progress.soundtrackStages ??= []).push(evidence);
      // This is the same frozen, resolved mix selector used by formal export.
      // Retain exact ranges and every clip's resolved time/rate/gain/offset/mute
      // semantics; neither geometry nor a candidate/Job id proves sound.
      try {
        const planned = ProjectSchema.parse(audition);
        const range = resolveExportScope(planned, scope);
        const groups = selectExportAudioGroups(planned, range);
        const audioIds = [...new Set(groups.flatMap(group => group.clips.map(clip => clip.assetId)))];
        const assets = audioIds.map(id => planned.assets.find((asset): asset is AudioAsset => asset.kind === 'audio' && asset.id === id));
        // Re-check the same audio-only support rules on the resolved selection.
        // Actual bytes alone cannot authorize a clip with withdrawn duration
        // metadata, an invalid range, or unsupported audio format.
        const supportedAudio = frameCount && supportsObservationMix(planned, range, groups);
        const identity = supportedAudio && frameCount && Number.isSafeInteger(frameCount * 48000 / project.fps) &&
          (range.endMs - range.startMs) * 48 === frameCount * 48000 / project.fps && audioIds.length && assets.every(asset => asset?.kind === 'audio' && asset.sha256)
          ? createHash('sha256').update(JSON.stringify([project.fps, frameCount, range.startMs, range.endMs, groups,
              assets.map(asset => [asset!.id, asset!.relativePath, asset!.mimeType, asset!.sha256, asset!.durationMs])])).digest('hex') : undefined;
        if (!sameSnapshot(getIdentity(projectRoot), baseline)) throw new Error('The candidate revision changed.');
        if (identity) {
          const loan = [...batches.values()].filter(source => matchesObservationScope(source, projectRoot, session, source.revision) &&
            source.status !== 'cancelled' && !source.cancelling).flatMap(source =>
              [...source.continuousRows?.values() ?? []].flatMap(row => [row.prefixSoundtrack, row.soundtrack].flatMap(sound =>
                sound?.identity === identity && verifiedFrameReader(sound.owner)(sound.path) ? [{ source, sound }] : [])))
            .at(0);
          if (loan) {
            const donor = loan.sound;
            const verificationStarted = performance.now();
            try {
              // Do not infer byte validity from the declared hash. Use the
              // Main asset reader on each actual current source before sharing.
              let bytesRemaining = budget;
              for (const asset of assets) {
                controller.signal.throwIfAborted();
                const length = await currentBatch.frozenMedia.getByteLength(projectRoot, asset!);
                if (length > bytesRemaining) throw new Error('Observation audio proof exceeds the resident budget.');
                const loaded = await currentBatch.frozenMedia.read(projectRoot, planned, asset!);
                bytesRemaining -= loaded.bytes.byteLength;
                if (bytesRemaining < 0 || loaded.mimeType !== asset!.mimeType ||
                    asset!.sha256 !== createHash('sha256').update(loaded.bytes).digest('hex')) throw new Error('Observation audio source changed.');
              }
              controller.signal.throwIfAborted();
              if (!sameSnapshot(getIdentity(projectRoot), baseline) || batches.get(loan.source.id) !== loan.source ||
                  loan.source.cancelling || !verifiedFrameReader(donor.owner)(donor.path))
                throw new Error('The retained sound or candidate changed.');
              // Keep an independent lease even if none of the donor's pictures
              // were borrowed, and allow normal receipt eviction afterwards.
              retainedSoundtracks.set(donor, (retainedSoundtracks.get(donor) ?? 1) + 1);
              retainedJobs.set(donor.owner, (retainedJobs.get(donor.owner) ?? 1) + 1);
              (currentBatch.independentSoundtrackLeases ??= []).push(donor);
              evidence.outcome = 'reused';
              return donor;
            } catch { /* Re-enter formal media preparation, with its original checks. */ }
            finally { evidence.sourceVerifyMs = Math.round(performance.now() - verificationStarted); }
          }
        }
        controller.signal.throwIfAborted();
        const preparationStarted = performance.now();
        const selected = await store.selectOutput({ projectRoot, projectId: session.projectId, projectName: project.name,
          openInstanceId: session.instanceId }, path.join(directory, 'soundtrack-plan.mp4'));
        if (selected.status !== 'selected') throw new Error('Unable to prepare a soundtrack.');
        selectionId = selected.selectionId;
        controller.signal.throwIfAborted();
        const ready = await store.prepare({ selectionId, attemptId, projectRoot, projectId: session.projectId, openInstanceId: session.instanceId,
          revision: baseline.revision, dirty: baseline.dirty, project: audition, cameraMode: action.cameraMode ?? 'static',
          scope, output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fps: project.fps } }, frameCount ? { audioBus: 'mix' } : undefined);
        if (ready.status !== 'PREPARATION_READY') {
          if (currentBatch.editorialSequenceId && ready.status === 'BLOCK' &&
              ready.issues.some(issue => issue.code === 'REQUIRED_MEDIA_UNAVAILABLE')) {
            const range = resolveExportScope(audition, scope);
            const appearances = range.spans.filter(span => span.occurrence);
            const labels = appearances.slice(0, 4).map(span =>
              '第 ' + (span.index + 1) + ' 次出镜（' + span.shot.name + '）').join('、');
            throw new EditorialSoundtrackUnavailable('同期声来源未能核验；作品 ' + range.startMs + '–' + range.endMs +
              ' ms 不可试听。选段：' + labels + (appearances.length > 4 ? ' 等' : '') + '。画格仍可对照。');
          }
          throw new Error('Candidate audio could not be frozen.');
        }
        snapshotId = ready.candidate.snapshotId;
        controller.signal.throwIfAborted();
        const input = await store.acquireCandidateForExport(snapshotId);
        evidence.preparationMs = Math.round(performance.now() - preparationStarted);
        if (!sameSnapshot(getIdentity(projectRoot), baseline)) throw new Error('The candidate revision changed.');
        const file = path.join(directory, currentBatch.cutFrameKeys
          ? `soundtrack-${currentBatch.id}-${candidateId}-${initial ? 'start' : 'full'}.wav`
          : initial ? 'soundtrack-start-' + currentBatch.id + '.wav'
            : currentBatch.borrowedJobs?.has(owner) ? 'soundtrack-' + currentBatch.id + '.wav' : 'soundtrack.wav');
        const mixStarted = performance.now();
        const available = await exporter.renderObservationSoundtrack(input, file, controller.signal, (stage, elapsed) => {
          evidence[stage] = elapsed;
        });
        evidence.audioWorkMs = Math.round(performance.now() - mixStarted);
        if (!available) return;
        const fileStarted = performance.now();
        const stat = await lstat(file, { bigint: true });
        if (!stat.isFile() || !sameDirectoryIdentity(await lstat(directory, { bigint: true }), owner.owned.identity)) {
          throw new Error('Candidate audio does not belong to this observation.');
        }
        owner.owned.files.set(file, stat);
        evidence.filePublishMs = Math.round(performance.now() - fileStarted);
        let verifiedIdentity: string | undefined;
        if (identity && frameCount && stat.size <= 32n * 1024n * 1024n) {
          const pcmStarted = performance.now();
          try {
            const bytes = await readCapturedFrame(owner, file, currentBatch, { offset: 0, length: Number(stat.size) });
            if (!bytes) throw new Error('Frozen soundtrack changed.');
            clipObservationPcmPrefix(bytes, frameCount, project.fps, frameCount);
            const frozenRange = resolveExportScope(input.candidate.project, input.candidate.scope ?? scope);
            const actual = selectExportAudioGroups(input.candidate.project, frozenRange);
            if (isDeepStrictEqual(groups, actual) && range.startMs === frozenRange.startMs && range.endMs === frozenRange.endMs &&
                assets.every(asset => input.candidate.project.assets.find((item): item is AudioAsset => item.kind === 'audio' && item.id === asset!.id)?.durationMs === asset!.durationMs &&
                  input.candidate.mediaManifest.some(media => media.kind === 'audio' && media.assetId === asset!.id &&
                    media.sourceRelativePath === asset!.relativePath && media.sha256 === asset!.sha256 && media.mimeType === asset!.mimeType)))
              verifiedIdentity = identity;
          } finally { evidence.pcmVerifyMs = Math.round(performance.now() - pcmStarted); }
        }
        // Only inspect the whole retained native audit soundtrack. Missing or
        // non-exact audio remains unknown and never blocks the picture or playback.
        let soundLevelEvidence: RehearsalSoundLevelEvidence | undefined;
        if (currentBatch.audit && !initial && !currentBatch.editorialSequenceId && !currentBatch.projectTimeline &&
            !currentBatch.cancelling && stat.size <= 32n * 1024n * 1024n && currentBatch.continuousFrames?.length) {
          try {
            const frames = currentBatch.continuousFrames;
            const target = project.shots.find(shot => shot.id === currentBatch.audit!.shotId);
            const fps = currentBatch.fps!;
            const startMs = frameTimeMs(frames[0]!, fps);
            const endMs = Math.min(target?.durationMs ?? 0, frameTimeMs(frames.at(-1)! + 1, fps));
            if (!target || endMs <= startMs || frames.some((frame, index) => frame !== frames[0]! + index))
              throw new Error('No exact native audit window.');
            const shotScope = resolveExportScope(project, { kind: 'shot', shotId: target.id });
            if (range.startMs !== shotScope.startMs + startMs || range.endMs !== shotScope.startMs + endMs)
              throw new Error('The waveform does not match this native window.');
            const bytes = await readCapturedFrame(owner, file, currentBatch, { offset: 0, length: Number(stat.size) });
            if (!bytes || !sameSnapshot(getIdentity(projectRoot), baseline)) throw new Error('The waveform changed.');
            const { firstRailSampleFrame, ...measurement } = measureObservationPcm16(bytes, endMs - startMs);
            const firstRail = firstRailSampleFrame === undefined ? undefined : (() => {
              const sampleTimeMs = startMs + Math.floor(firstRailSampleFrame / 48);
              const frame = frames.filter(frame => frameTimeMs(frame, fps) <= sampleTimeMs).at(-1)!;
              return { sampleFrame: firstRailSampleFrame, sampleTimeMs, frame, timeMs: frameTimeMs(frame, fps) };
            })();
            soundLevelEvidence = { basis: 'retained-pcm16-lane', startMs, endMs, ...measurement, ...(firstRail && { firstRail }) };
          } catch { /* Partial or unsupported PCM is not measured. */ }
        }
        evidence.outcome = 'mixed';
        return { owner, path: file, identity: verifiedIdentity, ...(soundLevelEvidence && { soundLevelEvidence }), sources: currentBatch.frozenMedia.soundtrackSources(projectRoot, input.candidate.project, input.candidate.mediaManifest) };
      } finally {
        delete currentBatch.soundtrackCancellation;
        if (snapshotId) await store.finalizeCandidateExport(snapshotId);
        else if (selectionId) await store.discard(selectionId);
      }
    }

    return ok(silhouette ? describeSilhouette(batch, silhouette) : describeBatch(batch));
  }

  async function summarizeBatch(batch: Batch, action: ObserveRehearsalAction, variants: readonly RehearsalObservationVariant[], projectId: string) {
    const reference = batch.assessment[0]?.job;
    const first = reference?.frames ?? reference?.samples;
    if (reference?.status === 'completed' && first) {
      for (const row of batch.assessment.slice(1)) {
        const current = row.job;
        const samples = current?.frames ?? current?.samples;
        if (!samples || current?.status !== 'completed') continue;
        const used = new Set<number>(), changed = new Set<string>();
        const diff: Difference = { unmatchedFirst: [], unmatchedCandidate: [], truncated: false, pairs: [], changedLayerIds: [], cameraChanged: false,
          ...(current.frames && { comparedFiles: 0, differingFiles: 0 }) };
        for (const [i, left] of first.entries()) {
          if (batch.cancelling) return;
          const beat = reference.beatLabels?.[i];
          const j = samples.findIndex((frame, index) => !used.has(index) && (batch.mode === 'same-time'
            ? frame.shotTimeMs === left.shotTimeMs : reference.beatLabels || current.beatLabels
              ? !!beat && current.beatLabels?.[index] === beat : index === i));
          if (j < 0) {
            diff.unmatchedFirst.push({ shotTimeMs: left.shotTimeMs, beatLabel: beat });
            continue;
          }
          used.add(j);
          const right = samples[j]!;
          diff.pairs.push({ firstTimeMs: left.shotTimeMs, candidateTimeMs: right.shotTimeMs, beatLabel: beat });
          if (JSON.stringify(left.state.camera) !== JSON.stringify(right.state.camera)) diff.cameraChanged = true;
          const layers = compareLayers(left, right);
          diff.truncated ||= layers.truncated;
          for (const id of layers.sampledLayerIds) changed.add(id);
          if (reference.frames && current.frames) {
            const before = await readCapturedFrame(reference, reference.frames[i]!.path, batch);
            const after = await readCapturedFrame(current, current.frames[j]!.path, batch);
            if (before && after) {
              diff.comparedFiles!++;
              if (!before.equals(after)) diff.differingFiles!++;
            }
          }
        }
        samples.forEach((sample, index) => {
          if (!used.has(index)) diff.unmatchedCandidate.push({ shotTimeMs: sample.shotTimeMs, beatLabel: current.beatLabels?.[index] });
        });
        diff.changedLayerIds = [...changed];
        row.diffFromFirst = diff;
      }
    }
    if (batch.cancelling || !action.includeContactSheet) return;
    const owner = batch.assessment.find(row => row.job?.status === 'completed')?.job;
    const owned = owner?.owned;
    if (!owner || !owned || !verifiedFrameReader(owner)(owner.frames?.[0]?.path ?? null)) return;
    const partial = new Set<string>();
    try {
      const paths = await writeRehearsalContactSheet(owned.directory, {
        jobId: batch.id, setId: action.setId, goal: '排练对照', projectId, revision: batch.revision, shotId: action.shotId, mode: batch.mode === 'continuous' ? 'same-time' : batch.mode,
      }, batch.assessment.map(({ id, label, version, job, diffFromFirst, error }, index) => {
        const read = verifiedFrameReader(job);
        return { id, label, version, changed: variants[index]!.changes.length, error: error ?? job?.error, diffFromFirst,
          frames: job?.frames?.map(({ path, frameIndex, shotTimeMs, width, height, anomalies }, i) => ({
            path: read(path), frameIndex, shotTimeMs, width, height, anomalies, beatLabel: job.beatLabels?.[i],
          })) ?? [] };
      }), (file, identity) => { owned.files.set(file, identity); partial.add(file); });
      if (!batch.cancelling) batch.sheet = { owner, ...paths };
    } finally {
      if (!batch.sheet && partial.size) await clearObservation(owner, partial);
    }
  }

  function cancelCapture() {
    if (activeBatch) {
      activeBatch.cancelling = true;
      activeBatch.soundtrackCancellation?.abort();
    }
    if (!active) return;
    active.cancelling = true;
    active.waitingForRenderer?.abort();
    active.repair?.abort();
    if (active.nativeJobId) exporter.cancelJob(active.nativeJobId);
    else if (!activeBatch) preparation.cancel(active.id);
    else activeBatch.cancelPreparation?.(active.id);
  }

  function continuousSoundtrack(project: Project, target: Shot, startTimeMs: number, endFrame: number) {
    const shotScope = resolveExportScope(project, { kind: 'shot', shotId: target.id });
    const startMs = shotScope.startMs + startTimeMs;
    const endMs = shotScope.startMs + Math.min(target.durationMs, frameTimeMs(endFrame + 1, project.fps));
    if (endMs <= startMs) return;
    const scope = { kind: 'range' as const, startMs, endMs };
    const audition = editorialView(project);
    const range = resolveExportScope(audition, scope);
    if (selectExportAudioGroups(audition, range).some(group => group.clips.length)) return { audition, scope };
  }

  function matchesObservationScope(batch: Batch, root: string, session: ObservationCommand['session'], expectedRevision: number) {
    return batch.mode === 'continuous' && batch.scope.root === root && batch.revision === expectedRevision &&
      batch.scope.session.sessionId === session.sessionId && batch.scope.session.projectId === session.projectId &&
      batch.scope.session.instanceId === session.instanceId;
  }

  type ReviewScope = { projectId: string; instanceId: number; beforeRevision: number;
    afterRevision: number; shotIds: readonly string[] };
  function reviewJob(jobId: string, scope: ReviewScope) {
    const job = jobs.get(jobId);
    if (!job || job.savedVersion || job.status !== 'completed' || job.projectId !== scope.projectId || job.instanceId !== scope.instanceId ||
      job.revision !== scope.afterRevision || job.comparison?.revision !== scope.beforeRevision ||
      !scope.shotIds.includes(job.shotId)) return undefined;
    return job;
  }

  async function readCapturedFrame(job: Job, file: string | null, batch?: Batch,
    range?: { offset: number; length: number }) {
    const limit = (batch ? 8 : 1) * SAVED_OBSERVATION_READ_BYTES;
    const expected = file && job.owned?.files.get(file);
    if (!file || !expected || (!range && expected.size > BigInt(limit)) ||
        (range && (expected.size > BigInt(Number.MAX_SAFE_INTEGER) || range.offset >= Number(expected.size))) ||
        !verifiedFrameReader(job)(file)) return undefined;
    const handle = await open(file, 'r').catch(() => null);
    if (!handle) return undefined;
    try {
      if (!sameFileIdentity(await handle.stat({ bigint: true }), expected)) return undefined;
      const size = Number(expected.size);
      const offset = range?.offset ?? 0;
      const requested = range ? Math.min(range.length, size - offset) : size;
      const bytes = Buffer.alloc(range ? requested : requested + 1);
      const read = await handle.read(bytes, 0, bytes.length, offset);
      if (read.bytesRead !== requested || !sameFileIdentity(await handle.stat({ bigint: true }), expected) ||
        (batch ? batches.get(batch.id) !== batch : jobs.get(job.id) !== job) || !verifiedFrameReader(job)(file)) return undefined;
      return bytes.subarray(0, read.bytesRead);
    } catch { return undefined; }
    finally { await handle.close().catch(() => undefined); }
  }

  function inspect(cmd: JobCommand): DesktopAutomationResult {
    const batch = consumers.get(cmd.jobId)?.batch ?? batches.get(cmd.jobId);
    if (batch) {
      const describeResult = (materializePrefix = true) => batch.silhouette ? describeSilhouette(batch, batch.silhouette)
        : describeConsumer(batch, cmd.jobId, false, materializePrefix);
      if (cmd.name === 'job.status') return ok(observationStatusView(describeResult(!cmd.receiptMode || cmd.receiptMode === 'standard'), cmd.receiptMode));
      const accepted = cancelConsumer(batch, cmd.jobId);
      return ok({ ...describeResult(), accepted });
    }
    const job = jobs.get(cmd.jobId);
    if (!job) return fail('NOT_FOUND', 'No matching frame observation job.');
    if (cmd.name === 'job.status') return ok(observationStatusView(describeProgress(job), cmd.receiptMode));
    if (job.consumerCancelled) return ok({ ...describeProgress(job), accepted: false });
    if (job.status === 'running' && job.stillConsumers) {
      job.consumerCancelled = true;
      return ok({ ...describeProgress(job), accepted: true });
    }
    if (cancelWaiting(job)) return ok({ ...describeProgress(job), accepted: true });
    const accepted = job.status === 'running' && (job.nativeJobId ? exporter.cancelJob(job.nativeJobId) : !job.cancelling);
    if (accepted) {
      job.cancelling = true;
      if (job.segment) {
        job.segment.cancelling = true;
        job.segment.waitingForRenderer?.abort();
        job.segment.repair?.abort();
        if (job.segment.nativeJobId) exporter.cancelJob(job.segment.nativeJobId);
      }
      job.waitingForRenderer?.abort();
      job.repair?.abort();
      if (!job.nativeJobId) preparation.cancel(job.segment?.id ?? job.id);
    }
    return ok({ ...describeProgress(job), accepted });
  }

  function exactScreeningRequest(batch: Batch, jobId: string, scope: Omit<ScreeningEvidenceScope, 'pin'>) {
    if (!batch.screeningProof || accessibleBatch(jobId) !== batch || batch.id !== jobId ||
        batch.scope.root !== scope.root || !isDeepStrictEqual(batch.scope.session, scope.session) ||
        batch.scope.setId !== scope.setId || batch.scope.shotId !== scope.shotId || batch.revision !== scope.revision ||
        !isDeepStrictEqual(batch.assessment.map(({ id, version }) => ({ id, version })), scope.candidateVersions)) return false;
    const request = JSON.parse(batch.signature)[0] as ObserveRehearsalAction;
    const requestedFrames = request.samples?.kind === 'frames' ? request.samples.frameIndexes :
      request.continuous ? Array.from({ length: request.continuous.endFrame - request.continuous.startFrame + 1 },
        (_, index) => request.continuous!.startFrame + index) : [];
    return request.jobId === jobId && request.screening?.receiptId === scope.receiptId &&
      !!request.continuous === scope.continuous && (!scope.observationScope || screeningObservationScope(request) === scope.observationScope) &&
      isDeepStrictEqual(requestedFrames, scope.frameIndexes);
  }

  async function readScreeningEvidence(batch: Batch | undefined, jobId: string, scope: ScreeningEvidenceScope,
    terminal: Batch['status']): Promise<ScreeningObservationTerminalProof | undefined> {
    if (!batch?.screeningProof || !exactScreeningRequest(batch, jobId, scope) || terminal === 'running') return;
    if (batch.screeningCancelledBeforeStart && terminal === 'cancelled' && batches.get(jobId) === batch)
      return { cancelledBeforeStart: true };
    if (batch.progress?.settledMs === undefined ||
        !batch.frozenMedia.matchesScreeningPin(scope.root, batch.screeningProof.assets, scope.pin)) return;
    // These are historical facts about the original paid request, not current
    // presentation. Read its native owned files, never the current live grid.
    const times = new Set(scope.frameIndexes.map(index => frameTimeMs(index, batch.screeningProof!.fps)));
    const candidates: ScreeningObservationEvidence['candidates'] = [];
    for (const lane of batch.assessment) {
      const frames: ScreeningObservationEvidence['candidates'][number]['frames'] = [];
      const row = batch.continuousRows?.get(lane.id);
      if (row?.borrowedFrames?.size || row?.peerFrames?.size) return;
      const owned = row?.jobs ?? (lane.job ? [lane.job] : []);
      const seen = new Set<number>();
      for (const job of owned) for (const frame of job.frames ?? []) {
        if (!times.has(frame.shotTimeMs) || seen.has(frame.shotTimeMs)) return;
        const bytes = await readCapturedFrame(job, frame.path, batch);
        if (!bytes || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return;
        seen.add(frame.shotTimeMs);
        frames.push({ timeMs: frame.shotTimeMs, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
      if (terminal === 'completed' && seen.size !== times.size) return;
      const sound = row?.soundtrack;
      const wave = sound && await readCapturedFrame(sound.owner, sound.path, batch);
      const metadata = wave && readWaveMetadata(wave);
      if (sound && (!wave || !metadata || metadata.durationSeconds <= 0)) return;
      candidates.push({ id: lane.id, version: lane.version, frames,
        ...(wave && metadata && { sound: { status: 'retained-not-listened',
          durationMs: metadata.durationSeconds * 1000, sha256: createHash('sha256').update(wave).digest('hex') } }) });
    }
    if (!exactScreeningRequest(batch, jobId, scope)) return;
    return { elapsedMs: batch.progress.settledMs, status: terminal, candidates };
  }

  return {
    screeningEvidence(jobId: string, scope: ScreeningEvidenceScope) {
      const batch = accessibleBatch(jobId);
      return readScreeningEvidence(batch, jobId, scope, batch?.status ?? 'running');
    },
    /** A successful trusted reconciliation of this exact terminal owner
     * releases the native close warning. Failed/unknown retries do not. */
    async reconcileScreeningEvidence(jobId: string, claim: Omit<ScreeningEvidenceScope, 'pin'>): Promise<boolean> {
      const batch = accessibleBatch(jobId);
      if (!batch || batch.status === 'running' || batch.screeningSettlement === 'durable') return false;
      const settle = exactScreeningRequest(batch, jobId, claim) ? batch.screeningProof?.settle : undefined;
      if (!settle || !await settle(scope => readScreeningEvidence(batch, jobId, scope, batch.status)) ||
          accessibleBatch(jobId) !== batch) return false;
      batch.screeningSettlement = 'durable';
      return true;
    },
    summarizeRehearsalFrames(command: DesktopRehearsalFrameSummaryCommand, root: string): DesktopAutomationResult {
      const { jobId, session, expectedRevision, shotId, focusFrames = [] } = command;
      const budget = command.budget ?? { level: 'balanced' as const };
      const batch = accessibleBatch(jobId);
      if (!batch?.continuousFrames?.length || (batch.editorialSequenceId && !batch.audit?.rules.eyeOcclusion && !batch.editorialReview?.continuity && !(batch.editorialReview?.technique?.kind==='intentional-deformation' && batch.audit?.rules.jointContinuity)) || batch.projectTimeline || !matchesObservationScope(batch, root, session, expectedRevision) ||
          batch.scope.shotId !== shotId) {
        return fail('NOT_FOUND', '此排练观察已不属于当前镜头或工程版本。');
      }
      const snapshot = getSnapshot(root);
      if (!snapshot || snapshot.revision !== expectedRevision || snapshot.openInstanceId !== session.instanceId ||
          snapshot.project.id !== session.projectId) return fail('STALE_SESSION', '工程已变更，请重新观察。');
      const frames = batch.continuousFrames;
      if (focusFrames.some(frame => !frames.includes(frame))) return fail('INVALID_REQUEST', '关注帧必须在本次连续观察范围内。');
      const limit = budget.level === 'custom' ? budget.maxImages :
        { minimal: 4, economy: 6, balanced: 8, detailed: 24 }[budget.level];
      const lanes = batch.assessment.map(row => ({ id: row.id, version: row.version, label: row.label, frames: retainedContinuousFrames(batch, row.id) }));
      const retained = new Map(lanes.map(lane => [lane.id, lane.frames]));
      const picture = retainedAuditPicture(batch, retained);
      const editorialSeams = lanes.flatMap(lane => {
        const continuity = retainedEditorialSeam(batch, lane.id, lane.frames);
        if (!continuity) return [];
        return [{ candidateId: lane.id, candidateVersion: lane.version, continuity,
          endpoints: [continuity.leftFrame, continuity.rightFrame].map(frame => {
            const captured = lane.frames.get(frame)?.frame;
            return { frame, retained: !!captured, ...(captured?.editorial && {
              editorial: captured.editorial, sourceTimeMs: captured.shotTimeMs,
            }) };
          }) }];
      });
      const findingsPerLane = 6;
      const auditedLanes = batch.audit ? lanes.flatMap(lane => {
        const track = batch.continuousRows?.get(lane.id)?.soundtrack;
        const audit = auditContinuousLane(batch, lane.id, lane.frames,
          Boolean(lane.frames.size === frames.length && !batch.invalidated && track && verifiedFrameReader(track.owner)(track.path)), retained);
        if (!audit) return [];
        const findings = audit.findings.slice(0, findingsPerLane).map(finding => ({
          ...finding, retainedFrame: lane.frames.has(finding.frame),
        }));
        return [{ candidateId: lane.id, candidateVersion: lane.version, geometryIncomplete: audit.geometryIncomplete,
          geometryUnchecked: audit.geometryUnchecked, supportEvidence: audit.supportEvidence, loopSeamEvidence: audit.loopSeamEvidence, jointContinuityEvidence: audit.jointContinuityEvidence, supportUnchecked: audit.supportUnchecked, soundReview: audit.soundReview, soundClock: audit.soundClock, contactClockEvidence: audit.contactClockEvidence, soundLevelEvidence: audit.soundLevelEvidence,
          authoredNotes: audit.authoredNotes, performanceReview: audit.performanceReview, findings, omittedFindings: audit.omittedFindings + audit.findings.length - findings.length }];
      }) : [];

      type Reason = 'focus' | 'priority' | 'recorded-pixel-change' | 'audit-evidence' | 'evaluation-signal' | 'boundary' | 'sample';
      const order = new Map<number, Reason>();
      const nominate = (frame: number, reason: Reason) => { if (!order.has(frame)) order.set(frame, reason); };
      focusFrames.forEach(frame => nominate(frame, 'focus'));
      batch.priorityFrames?.forEach(frame => nominate(frame, 'priority'));
      picture?.changes.forEach(row => nominate(row.frame, 'recorded-pixel-change'));
      const auditOwners = new Map<number, Set<string>>();
      const nominateAudit = (candidateId: string, frame: number, includeMissing = false) => {
        if (!retained.has(candidateId) || !frames.includes(frame) || (!includeMissing && !retained.get(candidateId)?.has(frame))) return;
        const owners = auditOwners.get(frame) ?? new Set<string>();
        owners.add(candidateId);
        auditOwners.set(frame, owners);
        nominate(frame, 'audit-evidence');
      };
      for (const lane of editorialSeams) {
        // Nominate the exact two requested output endpoints, even when the
        // relation itself was not measurable. Missing images stay omitted.
        for (const endpoint of lane.endpoints) nominateAudit(lane.candidateId, endpoint.frame, true);
      }
      for (const lane of auditedLanes) {
        if (lane.performanceReview?.eye?.peak) {
          const eye = lane.performanceReview.eye;
          // Geometry nominates the exact retained comparison frames; missing
          // references remain omissions, not a positive occlusion verdict.
          for (const { frame } of eye.peakPictureFrames ?? [eye.peak!]) {
            nominateAudit(lane.candidateId, frame, true);
            nominateAudit(batch.scope.setId, frame, true);
          }
        }
        if (lane.performanceReview?.grip?.peak) {
          nominateAudit(lane.candidateId, lane.performanceReview.grip.peak.frame);
          nominateAudit(lane.performanceReview.grip.input.referenceId, lane.performanceReview.grip.peak.frame);
        }
        if (lane.supportEvidence?.peakChecked) nominateAudit(lane.candidateId, lane.supportEvidence.peakChecked.frame);
        if (lane.loopSeamEvidence?.result.status === 'checked') {
          nominateAudit(lane.candidateId, lane.loopSeamEvidence.startFrame);
          nominateAudit(lane.candidateId, lane.loopSeamEvidence.endFrame);
        }
        for (const row of lane.jointContinuityEvidence ?? []) {
          if (row.peak) {
            nominateAudit(lane.candidateId, row.peak.before.frame);
            nominateAudit(lane.candidateId, row.peak.after.frame);
          }
        }
        for (const finding of lane.findings) {
          nominateAudit(lane.candidateId, finding.frame);
          for (const run of finding.observedRuns ?? []) {
            nominateAudit(lane.candidateId, run.startFrame);
            if (run.peak) {
              if (finding.code === 'joint-step') nominateAudit(lane.candidateId, run.peak.frame - 1);
              nominateAudit(lane.candidateId, run.peak.frame);
            }
          }
        }
        if (lane.soundLevelEvidence?.firstRail) nominateAudit(lane.candidateId, lane.soundLevelEvidence.firstRail.frame);
        for (const note of lane.authoredNotes) nominateAudit(lane.candidateId, note.frame);
      }
      for (const frame of frames) {
        if (lanes.some(lane => lane.frames.get(frame)?.frame.anomalies.length)) nominate(frame, 'evaluation-signal');
      }
      nominate(frames[0]!, 'boundary');
      nominate(frames.at(-1)!, 'boundary');
      // Spread ordinary fill-ins across gaps rather than clustering the
      // remainder at the beginning. Skip unavailable samples as anchors.
      const usable = frames.filter(frame => lanes.some(lane => lane.frames.has(frame)));
      const seeded = usable.filter(frame => order.has(frame));
      const open = usable.filter(frame => !order.has(frame));
      while (open.length) {
        const distance = (frame: number) => Math.min(...seeded.map(base => Math.abs(base - frame)));
        let best = 0;
        for (let i = 1; i < open.length; i++) if (distance(open[i]!) > distance(open[best]!)) best = i;
        const [frame] = open.splice(best, 1);
        nominate(frame!, 'sample');
        seeded.push(frame!);
      }
      let remaining = limit;
      const picked = new Map<string, Set<number>>();
      type FrameReference = { candidateId: string; candidateVersion: number; label: string; width: number; height: number;
        read: Pick<DesktopRehearsalFrameReadCommand, 'name' | 'jobId' | 'shotId' | 'candidateId' | 'frameIndex'> };
      const groups: { frameIndex: number; reason: Reason; completeGroup: boolean; references: FrameReference[] }[] = [];
      for (const [frameIndex, reason] of order) {
        const owners = auditOwners.get(frameIndex);
        const available = lanes.filter(lane => lane.frames.has(frameIndex))
          .sort((a, b) => Number(!!owners?.has(b.id)) - Number(!!owners?.has(a.id)));
        const references = available.slice(0, remaining).map((lane): FrameReference => {
          const captured = lane.frames.get(frameIndex)!;
          const selected = picked.get(lane.id) ?? new Set<number>();
          selected.add(frameIndex);
          picked.set(lane.id, selected);
          return { candidateId: lane.id, candidateVersion: lane.version, label: lane.label, width: captured.frame.width, height: captured.frame.height,
            read: { name: 'rehearsal.frame.read', jobId, shotId, candidateId: lane.id, frameIndex } };
        });
        if (!references.length) continue;
        groups.push({ frameIndex, reason, completeGroup: references.length === lanes.length, references });
        remaining -= references.length;
        if (!remaining) break;
      }
      const focusIncomplete = focusFrames.filter(frame => !groups.some(row => row.frameIndex === frame && row.completeGroup));
      const auditReferencesOmitted = [...auditOwners].flatMap(([frame, owners]) =>
        [...owners].filter(id => !picked.get(id)?.has(frame)).map(candidateId => ({ candidateId,
          candidateVersion: lanes.find(lane => lane.id === candidateId)!.version, frame })));
      const data = { jobId, shotId, revision: batch.revision, status: batch.status, level: budget.level,
        imageBudget: limit, imageReferences: limit - remaining, imageBytesReturned: 0, renderedFrames: 0,
        scope: 'representative-references-not-full-review', requestedFrameCount: frames.length, focusIncomplete, groups,
        ...((batch.audit || editorialSeams.length) && { auditEvidence: { candidates: auditedLanes, picture,
          ...(editorialSeams.length && { editorialSeams }), referencesOmitted: auditReferencesOmitted } }),
        candidates: lanes.map(lane => ({
          id: lane.id, label: lane.label,
          available: rehearsalAuditRanges(frames.filter(frame => lane.frames.has(frame))),
          missing: rehearsalAuditRanges(frames.filter(frame => !lane.frames.has(frame))),
          availableNotSelected: rehearsalAuditRanges(frames.filter(frame => lane.frames.has(frame) && !picked.get(lane.id)?.has(frame))),
        })),
      };
      return ok(projectReceiptView(data, command.receiptMode, {
        brief: () => ({ ...data, groups: groups.map(group => ({ ...group,
          references: group.references.map(({ candidateId, candidateVersion, read }) => ({ candidateId, candidateVersion, read })) })),
          nextAction: { ...command, receiptMode: 'standard' } }),
        evidenceSummary: () => ({ candidateCount: lanes.length, fullGroupCount: groups.filter(group => group.completeGroup).length,
          selectedReferenceCount: data.imageReferences, omittedAuditReferenceCount: auditReferencesOmitted.length }),
        evidenceChecks: () => ({ audit: batch.audit || editorialSeams.length ? 'recorded' : 'not-requested',
          pictureComparison: picture ? 'recorded' : 'not-recorded', fullReview: 'not-claimed', renderedFrames: 0 }),
      }));
    },
    async reviewFaceRepair(expected: ObserveRehearsalAction, root: string, session: ObservationCommand['session']) {
      const { jobId, expectedRevision, continuous, output, candidateIds } = expected;
      const batch = accessibleBatch(jobId);
      const snapshot = getSnapshot(root);
      const target = snapshot?.project.shots.find(row => row.id === expected.shotId);
      if (!batch || batch.id !== jobId || batch.status !== 'completed' || batch.cancelling || batch.invalidated ||
          !snapshot || snapshot.revision !== expectedRevision || snapshot.openInstanceId !== session.instanceId ||
          snapshot.project.id !== session.projectId || !target || !continuous || !output || candidateIds?.length !== 2 ||
          !matchesObservationScope(batch, root, session, expectedRevision) || !isDeepStrictEqual(batch.pairRequest, expected) ||
          !isDeepStrictEqual(batch.assessment.map(({ id, version }) => ({ id, version })), expected.candidateVersions)) return;
      const rows = candidateIds.map(id => batch.continuousRows?.get(id));
      if (rows.some(row => !row || row.audioError)) return;
      const sound = continuous.editorialSequenceId ? hasEditorialSound(rehearsalEditorialObservation(snapshot.project,
        continuous.editorialSequenceId, continuous.startFrame, continuous.endFrame)) :
        continuousSoundtrack(snapshot.project, target, frameTimeMs(continuous.startFrame, snapshot.project.fps), continuous.endFrame);
      const waves = await Promise.all(rows.map(row => row?.soundtrack &&
        readCapturedFrame(row.soundtrack.owner, row.soundtrack.path, batch)));
      const soundVerified = sound ? !!waves[0] && !!waves[1] && waves[0].equals(waves[1]) &&
        (readWaveMetadata(waves[0])?.durationSeconds ?? 0) > 0 : rows.every(row => !row?.soundtrack);
      const captures = candidateIds.map(id => retainedContinuousFrames(batch, id));
      const evidence = await compareFaceRepairFrames({ startFrame: continuous.startFrame + 1, endFrame: continuous.endFrame - 1 },
        output, async frame => {
          const [before, after] = await Promise.all(captures.map(lane => {
            const entry = lane.get(frame);
            if (continuous.editorialOccurrenceId && (entry?.frame.editorial?.occurrenceId !== continuous.editorialOccurrenceId ||
                entry.frame.editorial.timeMs !== exportFrameTimeMs(frame, snapshot.project.fps))) return;
            return entry && readCapturedFrame(entry.job, entry.frame.path, batch);
          }));
          return { before, after };
        }, soundVerified);
      if (accessibleBatch(jobId) !== batch || !sameSnapshot(getIdentity(root), snapshot) || !batch.frozenMedia.canAttach()) return;
      return evidence;
    },
    async readOcclusionPicture(jobId: string, root: string, session: ObservationCommand['session'], expectedRevision: number,
      candidateId: string, candidateVersion: number, frameIndex: number, problem = false): Promise<DesktopAutomationResult> {
      const batch = accessibleBatch(jobId);
      if (!batch || batch.status === 'running' || !matchesObservationScope(batch, root, session, expectedRevision) ||
          candidateId !== batch.scope.setId || batch.assessment.find(row => row.id === candidateId)?.version !== candidateVersion) {
        return fail('NOT_FOUND', '仅接受当前工程、原版演法的已留档遮挡核对。');
      }
      const snapshot = getSnapshot(root);
      if (!snapshot || snapshot.revision !== expectedRevision || snapshot.openInstanceId !== session.instanceId ||
          snapshot.project.id !== session.projectId) return fail('STALE_SESSION', '工程已变更。');
      const eye = batch.continuousRows?.get(candidateId)?.performanceReview?.eye;
      const scope = eye?.outputScope, sample = eye?.contourSamples?.find(item => item.frame === frameIndex);
      const captured = retainedContinuousFrames(batch, candidateId, frameIndex).get(frameIndex);
      if (!scope || !captured || !eye || scope.candidateId !== candidateId || scope.candidateVersion !== candidateVersion ||
          !scope.exclusiveFrames.includes(frameIndex) || captured.frame.editorial?.occurrenceId !== scope.occurrenceId ||
          captured.frame.editorial.timeMs !== exportFrameTimeMs(frameIndex, snapshot.project.fps)) {
        return fail('NOT_FOUND', '该出镜的真实画格不可核对。');
      }
      if (sample?.nativeMarkClock === 'off-grid' || !isValidFrameTime(captured.frame.shotTimeMs, snapshot.project.fps))
        return fail('UNAVAILABLE', '此画格未与原生批注帧对齐，仍可查看留档，但不能关联批注。');
      const region = eye.input.eyeRegion;
      if (!sample && (!problem || eye.input.eyeRegionSpace === 'subject-head' || captured.frame.width !== snapshot.project.width ||
        captured.frame.height !== snapshot.project.height || !batch.occlusionFullOutput || ![region.x, region.y, region.width, region.height].every(Number.isSafeInteger) ||
        region.x < 0 || region.y < 0 || region.x + region.width > snapshot.project.width || region.y + region.height > snapshot.project.height)) {
        return fail('NOT_FOUND', '没有可关联的完整原生画格或像素区域。');
      }
      const bytes = await readCapturedFrame(captured.job, captured.frame.path, batch);
      const sha = bytes && createHash('sha256').update(bytes).digest('hex');
      if (!sha || sample && (sha !== sample.pngSha256 || sample.timeMs !== captured.frame.editorial.timeMs) ||
          !sameSnapshot(getIdentity(root), snapshot) || accessibleBatch(jobId) !== batch ||
          retainedContinuousFrames(batch, candidateId, frameIndex).get(frameIndex)?.frame !== captured.frame) {
        return fail('NOT_FOUND', '原始留档或工程版本已变化。');
      }
      // A genuine retained picture may still have no supported contour. It
      // can be marked as a problem, never accepted as a measured occlusion.
      const picture = sample ? { frame: sample.frame, timeMs: sample.timeMs, region: sample.region, pngSha256: sample.pngSha256,
        coveredPixels: sample.coveredPixels, exposedPixels: sample.exposedPixels, unknownPixels: sample.unknownPixels }
        : { frame: frameIndex, timeMs: captured.frame.editorial.timeMs, region, pngSha256: sha,
          coveredPixels: 0, exposedPixels: 0, unknownPixels: region.width * region.height };
      return ok({ jobId, projectId: session.projectId, shotId: batch.scope.shotId, sequenceId: scope.sequenceId, occurrenceId: scope.occurrenceId,
        ...(scope.takeId && { takeId: scope.takeId }), candidateId, candidateVersion, revision: expectedRevision,
        sourceTimeMs: captured.frame.shotTimeMs, subjectLayerId: eye.input.subjectLayerId, occluderLayerId: eye.input.occluderLayerId,
        ...(eye.input.regionKind && { regionKind: eye.input.regionKind }), ...picture });
    },
    async readRehearsalFrame(command: DesktopRehearsalFrameReadCommand,
      root: string): Promise<DesktopAutomationResult> {
      const { jobId, session, expectedRevision, candidateId, frameIndex, shotId, byteOffset = 0,
        byteLimit = MAX_OBSERVATION_FRAME_CHUNK_BYTES } = command;
      const batch = accessibleBatch(jobId);
      if (!batch || !matchesObservationScope(batch, root, session, expectedRevision) ||
          batch.scope.shotId !== shotId || !batch.continuousFrames?.includes(frameIndex)) {
        return fail('NOT_FOUND', '此排练观察不包含所选画格，或已不属于当前工程。');
      }
      const snapshot = getSnapshot(root);
      if (!snapshot || snapshot.revision !== expectedRevision || snapshot.openInstanceId !== session.instanceId ||
          snapshot.project.id !== session.projectId) return fail('STALE_SESSION', '工程已变更，请重新观察。');
      const captured = retainedContinuousFrames(batch, candidateId, frameIndex).get(frameIndex);
      const file = captured && captured.job.owned?.files.get(captured.frame.path);
      if (!captured || !file) return fail('NOT_FOUND', '这张画格尚未留档，或已不可读。');
      if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset >= Number(file.size) ||
          !Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > MAX_OBSERVATION_FRAME_CHUNK_BYTES) {
        return fail('INVALID_REQUEST', '画格读取范围无效。');
      }
      const bytes = await readCapturedFrame(captured.job, captured.frame.path, batch, { offset: byteOffset, length: byteLimit });
      if (!bytes || retainedContinuousFrames(batch, candidateId, frameIndex).get(frameIndex)?.frame !== captured.frame) {
        return fail('NOT_FOUND', '这张画格已不可读，请检查观察状态。');
      }
      if (!sameSnapshot(getIdentity(root), snapshot) || accessibleBatch(jobId) !== batch) {
        return fail('STALE_SESSION', '工程或观察已变更，请重新观察。');
      }
      const totalBytes = Number(file.size), next = byteOffset + bytes.length;
      return ok({ jobId, candidateId, shotId, revision: batch.revision, frameIndex, shotTimeMs: captured.frame.shotTimeMs,
        ...(captured.frame.editorial && { editorial: captured.frame.editorial }),
        width: captured.frame.width, height: captured.frame.height, mimeType: 'image/png',
        byteOffset, byteCount: bytes.length, totalBytes, nextOffset: next < totalBytes ? next : null,
        chunkBase64: bytes.toString('base64') });
    },
    reviewComparison(jobId: string, scope: ReviewScope) {
      const job = reviewJob(jobId, scope);
      if (!job?.comparison) return undefined;
      const comparison = retainedComparison(job, jobs.get(job.comparison.jobId), checkedFramePaths(job));
      if (!comparison) return undefined;
      const { frames } = comparison;
      const paired = frames.filter(frame => frame.beforePath && frame.afterPath).length;
      return { shotId: job.shotId, jobId, beforeJobId: comparison.jobId, frames,
        status: paired === frames.length ? 'available' : paired ? 'partial' : 'unavailable' };
    },
    async readReviewStill(jobId: string, scope: ReviewScope, shotTimeMs: number) {
      const job = reviewJob(jobId, scope);
      const comparison = job?.comparison;
      if (!job || !comparison) return undefined;
      const prior = jobs.get(comparison.jobId);
      const frame = comparison.frames.find(row => row.shotTimeMs === shotTimeMs);
      if (!prior || prior.snapshotId !== comparison.snapshotId || !frame) return undefined;
      const [before, after] = await Promise.all([
        readCapturedFrame(prior, frame.beforePath), readCapturedFrame(job, frame.afterPath),
      ]);
      return before && after ? { shotId: job.shotId, shotTimeMs, before, after } : undefined;
    },
    has(jobId: string): boolean { return jobs.has(jobId) || consumers.has(jobId) || batches.has(jobId); },
    hasActiveCapture(): boolean { return rendering; },
    prepareRecentFrame,
    discardPreparedFrame,
    cancelActiveCapture() {
      disposed = true;
      if (!active?.ordinaryMedia) releaseRecent();
      for (const owner of waiting.keys()) cancelWaiting(owner);
      cancelCapture();
    },
    /** Close joins only completed-capture terminal writes, not queued/rendering work.
     * A stalled disk operation must leave normal close recoverable. */
    async waitForScreeningSettlement(timeoutMs = 5_000): Promise<boolean> {
      const noUnresolved = () => ![...batches.values()].some(batch =>
        batch.screeningSettlement === 'settling' || batch.screeningSettlement === 'outcome-unknown');
      const settling = [...batches.values()].filter(batch => batch.screeningSettlement === 'settling');
      if (!settling.length) return noUnresolved();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          Promise.all(settling.map(batch => batch.completion)).then(noUnresolved),
          new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
        ]);
      } finally { clearTimeout(timer); }
    },
    /** Main-only lifecycle join; it does not change the CLI polling contract. */
    observationTiming(jobId: string) {
      const job = jobs.get(jobId);
      return job?.status === 'completed' && !job.savedVersion && !job.authorization ? job.timing : undefined;
    },
    subscribe: (listener: () => void) => exporter.subscribe?.(listener),
    whenSettled(jobId: string): Promise<void> | undefined { return jobs.get(jobId)?.completion ?? accessibleBatch(jobId)?.completion; },
    request, requestStoryboard,
    requestRehearsal,
    /** Main only: caller has revalidated a specific saved source and frame. */
    requestSaved(input: { jobId: string; root: string; sourceVersion: string; project: Project;
      shotId: string; timeMs: number; frameIndexes?: number[]; approvedEndMs?: number; soundScope?: 'approved-range' | 'none'; authorization?: ObservationAuthorization }): DesktopAutomationResult {
      const { jobId, root, sourceVersion, project, shotId, timeMs, frameIndexes, authorization, approvedEndMs, soundScope } = input;
      if (soundScope && (!frameIndexes || approvedEndMs === undefined)) return fail('INVALID_REQUEST', 'Historical soundtrack scope requires an approved frame window.');
      if (frameIndexes && (!authorization || !frameIndexes.length || frameIndexes.length > 6 || frameIndexes.some((frame, i) => frame !== frameIndexes[0]! + i)))
        return fail('INVALID_REQUEST', 'Protected frame windows must be contiguous and authorized.');
      const snapshot: Snapshot = { project, dirty: false, revision: 0, openInstanceId: 1 };
      return request({ name: 'observe.frames', jobId, shotId, expectedRevision: 0,
        session: { sessionId: project.id, projectId: project.id, instanceId: 1 },
        samples: frameIndexes ? { kind: 'frames', frameIndexes } : { kind: 'times', timesMs: [timeMs] } }, root, { root, snapshot, sourceVersion, authorization, protectedWindow: Boolean(frameIndexes), approvedEndMs, soundScope });
    },
    async readSavedFrameWindow(jobId: string) {
      const job = jobs.get(jobId);
      if (!job?.savedVersion || !job.authorization || !job.protectedWindow) return;
      await job.completion;
      if (job.status !== 'completed' || job.frames?.length !== job.count || !await canDeliver(job)) return;
      let remaining = SAVED_OBSERVATION_READ_BYTES;
      const frames = [];
      for (const frame of job.frames) {
        const bytes = await readCapturedFrame(job, frame.path);
        if (!bytes || bytes.length > remaining) return;
        remaining -= bytes.length;
        frames.push({ shotTimeMs: frame.shotTimeMs, png: 'data:image/png;base64,' + bytes.toString('base64') });
      }
      return await canDeliver(job) ? frames : undefined;
    },
    async readSavedSoundtrack(jobId: string) {
      const job = jobs.get(jobId);
      if (!job?.savedVersion || !job.authorization || !job.protectedWindow) return;
      await job.completion;
      const sound = job.soundtrack;
      if (!sound || job.status !== 'completed' || !await canDeliver(job)) return;
      const bytes = await readCapturedFrame(job, sound.path);
      const wave = bytes && readWaveMetadata(bytes);
      if (!bytes || !wave || Math.abs(wave.durationSeconds * 1000 - (sound.endMs - sound.startMs)) > 1 ||
          !await canDeliver(job)) return;
      if (job.soundScope === 'approved-range') {
        // Neither a rounded duration nor a truncated WAV proves one
        // contiguous 48kHz soundtrack across every picture window.
        const durationMs = sound.endMs - sound.startMs;
        try { clipObservationPcmPrefix(bytes, durationMs, 1000, durationMs); }
        catch { return; }
      }
      return { status: 'retained-not-listened' as const, startMs: sound.startMs, endMs: sound.endMs,
        wav: 'data:audio/wav;base64,' + bytes.toString('base64') };
    },
    async readSavedStill(jobId: string) {
      const job = jobs.get(jobId);
      if (!job?.savedVersion) return;
      await job.completion;
      if (job.status !== 'completed' || job.frames?.length !== 1) return;
      const bytes = await readCapturedFrame(job, job.frames[0]!.path);
      return bytes && await canDeliver(job) ? `data:image/png;base64,${bytes.toString('base64')}` : undefined;
    },
    async readPriorityFrame(jobId: string, root: string, session: ObservationCommand['session'], expectedRevision: number,
      frameIndex: number): Promise<DesktopAutomationResult> {
      const batch = accessibleBatch(jobId);
      const auditedFrame = batch?.continuousFrames?.includes(frameIndex) &&
        [...batch.continuousRows?.values() ?? []].some(row =>
          performancePictureFrames(row.performanceReview).includes(frameIndex));
      if (!batch || !(batch.priorityFrames?.includes(frameIndex) || auditedFrame) || !matchesObservationScope(batch, root, session, expectedRevision)) {
        return fail('NOT_FOUND', '此观察不包含所选优先画格，或已不属于当前工程。');
      }
      const baseline = getSnapshot(root);
      if (!baseline || baseline.revision !== expectedRevision || baseline.openInstanceId !== session.instanceId ||
          baseline.project.id !== session.projectId) return fail('STALE_SESSION', '工程已变更，请重新观察。');
      const verified = new Map<string, ObservedFrame>();
      const rows: { id: string; version: number; label: string; width: number; height: number; pngBase64: string }[] = [];
      const missingRows: { id: string; version: number; label: string; reason: 'missing' | 'unavailable' }[] = [];
      let remainingBytes = 12 * 1024 * 1024;
      let remainingPixels = 8 * 1024 * 1024;
      for (const row of batch.assessment) {
        const captured = retainedContinuousFrames(batch, row.id, frameIndex).get(frameIndex);
        const missing = (reason: 'missing' | 'unavailable') =>
          missingRows.push({ id: row.id, version: row.version, label: row.label, reason });
        if (!captured) { missing('missing'); continue; }
        const expected = captured.job.owned?.files.get(captured.frame.path);
        const pixels = captured.frame.width * captured.frame.height;
        if (!expected || expected.size > BigInt(remainingBytes) || pixels > remainingPixels) {
          missing('unavailable'); continue;
        }
        const bytes = await readCapturedFrame(captured.job, captured.frame.path, batch);
        if (!bytes) { missing('missing'); continue; }
        remainingPixels -= pixels;
        remainingBytes -= bytes.length;
        verified.set(row.id, captured.frame);
        rows.push({ id: row.id, version: row.version, label: row.label, width: captured.frame.width,
          height: captured.frame.height, pngBase64: bytes.toString('base64') });
      }
      if (!sameSnapshot(getIdentity(root), baseline) || accessibleBatch(jobId) !== batch) {
        return fail('STALE_SESSION', '工程或观察已变更，请重新观察。');
      }
      const retained = rows.filter(row => {
        if (retainedContinuousFrames(batch, row.id, frameIndex).get(frameIndex)?.frame === verified.get(row.id)) return true;
        missingRows.push({ id: row.id, version: row.version, label: row.label, reason: 'missing' });
        return false;
      });
      // Keep the original NOT_FOUND/UNAVAILABLE behaviour when not even one
      // exact frame can be returned; otherwise report each missing lane.
      if (!retained.length) return missingRows.some(row => row.reason === 'unavailable')
        ? fail('UNAVAILABLE', '画格过大，请降低预览规格后重试。')
        : fail('NOT_FOUND', '这组优先画格尚未齐全或已失效，请补取缺帧。');
      return ok({ jobId, frameIndex, rows: retained, ...(missingRows.length && { missingRows }) });
    },
    playbackTail(jobId: string, root: string, session: ObservationCommand['session'], expectedRevision: number,
      file: string): RehearsalPlaybackSource | undefined {
      const batch = accessibleBatch(jobId);
      const prefix = batch?.prefixPlayback;
      if (!batch || !matchesObservationScope(batch, root, session, expectedRevision)) return;
      const currentScope = () => {
        const current = getIdentity(root);
        return accessibleBatch(jobId) === batch && !batch.cancelling && !batch.invalidated &&
          current?.project.id === session.projectId && current.openInstanceId === session.instanceId &&
          current.revision === expectedRevision && current.dirty === batch.snapshotDirty;
      };
      // Explicit opens/replays validate the originals powering the delivered
      // WAVs, not merely the retained WAV's inode. The unchanged fast path
      // uses the stat from its real frozen read, so it does not re-read audio.
      const verifySoundSources = async (sounds: readonly Soundtrack[]) => {
        const current = getSnapshot(root);
        if (!current || !currentScope()) return false;
        const verified = new Map<string, ObservationSourceFile>();
        try {
          for (const sound of new Set(sounds)) for (const pin of sound.sources) {
            const asset = current.project.assets.find(row => row.id === pin.assetId && row.kind === 'audio');
            if (!asset || asset.relativePath !== pin.sourceRelativePath || asset.mimeType !== pin.mimeType ||
                (asset.sha256 && asset.sha256 !== pin.sha256)) return false;
            const key = JSON.stringify([pin.assetId, pin.sourceRelativePath, pin.mimeType, pin.sha256, pin.byteLength]);
            const prior = verified.get(key);
            const actual = await observationSourceFile(root, pin.sourceRelativePath);
            if (!actual || actual.stat.size !== BigInt(pin.byteLength) || !currentScope()) return false;
            const proof = prior ?? pin.verifiedFile;
            if (!proof || proof.path !== actual.path || !sameFileIdentity(actual.stat, proof.stat)) {
              const loaded = await mediaReader.read(root, current.project, asset);
              const after = await observationSourceFile(root, pin.sourceRelativePath);
              if (!after || after.path !== actual.path || !sameFileIdentity(after.stat, actual.stat) ||
                  loaded.mimeType !== pin.mimeType || loaded.bytes.byteLength !== pin.byteLength ||
                  createHash('sha256').update(loaded.bytes).digest('hex') !== pin.sha256) return false;
            }
            pin.verifiedFile = actual;
            verified.set(key, actual);
          }
          return currentScope();
        } catch { return false; }
      };
      const viewerKey = JSON.stringify([batch.id, jobId, session.sessionId, session.projectId, session.instanceId, expectedRevision, file]);
      const full = batch.playback;
      if (full && full.path === file) {
        // Full pages already include their complete verified audio/picture
        // range, so no tail is appended. Open/replay still use this same
        // native window transport, rather than a fresh external document.
        const pictures = publishedPictureProof(full.pictures);
        const liveAudio = () => currentScope() && !invalidateFlatReuse(batch) && verifiedFrameReader(full.owner)(file) &&
          [...full.audible.values()].every(track => verifiedFrameReader(track.owner)(track.path));
        const valid = () => Boolean(liveAudio() && pictures.all());
        const live = () => liveAudio() && pictures.live();
        const source: RehearsalPlaybackSource = async () => null;
        source.viewerKey = viewerKey;
        source.isCurrent = valid;
        source.verifyAudioSources = async () => valid() && await verifySoundSources([...full.audible.values()]);
        source.isLive = () => Boolean(live());
        return source;
      }
      if (!prefix) return;
      if (prefix.targetLocal) {
        if (file !== prefix.path) return;
        // Target ranges never append a tail, but the existing narrow Electron
        // player transport also carries terminal invalidation. Keep verifying
        // only this frozen range for the viewer lifetime, not the entire job.
        const range = new Set(prefix.frames);
        const valid = () => {
          const current = getIdentity(root);
          return accessibleBatch(jobId) === batch && !batch.revokedTargetPreviews?.has(jobId) &&
            current?.project.id === session.projectId && current.openInstanceId === session.instanceId &&
            current.revision === expectedRevision && current.dirty === batch.snapshotDirty &&
            !invalidateStaleContinuous(batch) && !batch.cancelling &&
            verifiedPrefix(batch, new Map(batch.assessment.map(row =>
              [row.id, retainedContinuousFrames(batch, row.id, range)] as const)), false)?.file === file;
        };
        const watch: RehearsalPlaybackSource = async (_publish, signal) => {
          while (!signal?.aborted && valid()) {
            await new Promise<void>(resolve => {
              const wakeups = batch.targetPreviewWakeups ??= new Map();
              const listeners = wakeups.get(jobId) ?? new Set<() => void>();
              wakeups.set(jobId, listeners);
              const complete = () => {
                clearTimeout(timer); signal?.removeEventListener('abort', complete);
                listeners.delete(complete); if (!listeners.size) wakeups.delete(jobId);
                resolve();
              };
              const timer = setTimeout(complete, 250);
              timer.unref();
              listeners.add(complete);
              signal?.addEventListener('abort', complete, { once: true });
            });
          }
          return null;
        };
        watch.viewerKey = viewerKey;
        watch.isCurrent = valid;
        watch.verifyAudioSources = async () => valid() && await verifySoundSources(prefix.soundtracks);
        return watch;
      }

      const lostMask = [...prefix.variants].find(([, page]) => page === file)?.[0];
      const silent = file === prefix.silentPath;
      if (file !== prefix.path && !silent && !lostMask) return;
      const initialPictures: PublishedPicture[] = [];
      const prefixRange = new Set(prefix.frames);
      for (const [index, row] of batch.assessment.entries()) {
        const retained = retainedContinuousFrames(batch, row.id, prefixRange);
        for (const frame of prefix.candidates[index]!.frames) {
          if (!frame.path) continue;
          const capture = retained.get(frame.frameIndex);
          if (!capture || capture.frame.path !== frame.path) return;
          initialPictures.push({ owner: capture.job, path: frame.path });
        }
      }
      const pictures = publishedPictureProof(initialPictures);
      let appendedThrough = prefix.frames.length;
      const publishedSounds = new Set(batch.assessment.flatMap((lane, index) => {
        const sound = batch.continuousRows?.get(lane.id)?.prefixSoundtrack;
        return !silent && lostMask?.[index] !== '1' && sound ? [sound] : [];
      }));
      const valid = () => currentScope() && verifiedPrefix(batch, new Map(batch.assessment.map(row =>
        [row.id, retainedContinuousFrames(batch, row.id, prefixRange)] as const)), false)?.file === file &&
        pictures.all() && liveAudio();
      const liveAudio = () => currentScope() && !invalidateFlatReuse(batch) && Boolean(verifiedFrameReader(prefix.owner)(file)) &&
        batch.assessment.every((lane, index) => {
          const row = batch.continuousRows?.get(lane.id);
          if (silent || lostMask?.[index] === '1') return true;
          const sounds = appendedThrough > prefix.frames.length ? [row?.prefixSoundtrack, row?.intermediateSoundtrack, row?.soundtrack] : [row?.prefixSoundtrack];
          return sounds.every(sound => !sound || Boolean(verifiedFrameReader(sound.owner)(sound.path)));
        });
      const live = () => liveAudio() && pictures.live();
      const needed = batch.continuousFrames!;
      const buildTail = (from: number, to: number, more?: true): { tail: RehearsalPlaybackTail; pictures: PublishedPicture[]; sounds: Soundtrack[] } | null => {
        const current = getSnapshot(root);
        if (accessibleBatch(jobId) !== batch || batch.cancelling || batch.invalidated ||
            current?.project.id !== session.projectId || current.openInstanceId !== session.instanceId ||
            current.revision !== expectedRevision || current.dirty !== batch.snapshotDirty ||
            !verifiedFrameReader(prefix.owner)(file)) return null;
        const frameNumbers = needed.slice(from, to);
        if (!frameNumbers.length) return null;
        const directory = path.dirname(file);
        const lanes: RehearsalPlaybackTail['lanes'] = [];
        const added: PublishedPicture[] = [];
        const sounds: Soundtrack[] = [];
        for (const item of batch.assessment) {
          const retained = retainedContinuousFrames(batch, item.id);
          // No holes or unowned files, including the already published range.
          if (needed.slice(0, to).some(frameIndex => !retained.has(frameIndex))) return null;
          const lane = batch.continuousRows!.get(item.id)!;
          const muted = silent || lostMask?.[lanes.length] === '1';
          const sound = !muted && (more ? lane.intermediateSoundtrack : lane.soundtrack);
          const audio = sound && verifiedFrameReader(sound.owner)(sound.path);
          if (sound && audio) sounds.push(sound);
          if (more && sound && !audio) return null;
          if (more && batch.progressiveAudio && lane.soundtrack && !verifiedFrameReader(lane.soundtrack.owner)(lane.soundtrack.path)) return null;
          lanes.push({
            frames: frameNumbers.map((frameIndex, index) => {
              const capture = retained.get(frameIndex)!;
              added.push({ owner: capture.job, path: capture.frame.path });
              return { frameIndex, src: relativePlaybackSource(directory, capture.frame.path), region: lane.regions[from + index] ?? null };
            }),
            audioSrc: audio ? relativePlaybackSource(directory, audio) : null,
            audioError: lane.audioError ?? (sound && !audio ? '补齐画格的同期声已失效；只能静音查看这版。' : undefined),
          });
        }
        return { tail: { afterFrame: needed[from - 1]!, lanes, ...(more && { more }),
          ...(batch.progressiveAudio && { progressiveAudio: true }) }, pictures: added, sounds };
      };
      const acceptTail = async (staged: NonNullable<ReturnType<typeof buildTail>>) => {
        if (!await verifySoundSources([...publishedSounds, ...staged.sounds])) return false;
        // A viewer may subscribe after the intermediate segment was ready.
        if (staged.tail.more) {
          const current = getSnapshot(root);
          if (!current || !await batch.frozenMedia.validateBorrowedStillSources(root, current.project)) return false;
        }
        if (!valid() ||
            !staged.pictures.every(picture => verifiedFrameReader(picture.owner)(picture.path)) ||
            !staged.sounds.every(sound => verifiedFrameReader(sound.owner)(sound.path))) return false;
        pictures.add(staged.pictures);
        staged.sounds.forEach(sound => publishedSounds.add(sound));
        return true;
      };
      const source: RehearsalPlaybackSource = async publishIntermediate => {
        let from = prefix.frames.length;
        const pending = publishIntermediate && batch.intermediatePlayback;
        if (pending) {
          const to = await pending;
          if (publishIntermediate && to > from && batch.status === 'running') {
            const tail = buildTail(from, to, true);
            if (tail && await acceptTail(tail)) { appendedThrough = to; publishIntermediate(tail.tail); from = to; }
          }
        }
        await batch.completion;
        const tail = batch.status === 'completed' ? buildTail(from, needed.length) : null;
        if (tail && await acceptTail(tail)) { appendedThrough = needed.length; return tail.tail; }
        return null;
      };
      source.viewerKey = viewerKey;
      source.isCurrent = valid;
      source.verifyAudioSources = async () => valid() && await verifySoundSources([...publishedSounds]);
      source.isLive = live;
      return source;
    },
    recordPlaybackOpened(jobId: string, root: string, session: ObservationCommand['session'], expectedRevision: number, openedPath?: string): void {
      const consumer = consumers.get(jobId);
      const batch = consumer?.batch ?? batches.get(jobId);
      if (!batch || consumer?.cancelled || !matchesObservationScope(batch, root, session, expectedRevision)) return;
      const retained = new Map(batch.assessment.map(row => [row.id, retainedContinuousFrames(batch, row.id)]));
      const verified = verifiedPlayback(batch, retained);
      if (!verified || (openedPath !== undefined && verified !== openedPath) || !batch.progress) return;
      if (batch.openedCompleted && batch.progress.reopenedAtMs === undefined) {
        batch.progress.reopenedAtMs = Math.round(performance.now() - batch.progress.admittedAt);
      }
      batch.openedCompleted = true;
    },
    controls(jobId: string, root: string, session: ObservationCommand['session'], expectedRevision: number, action: 'status' | 'cancel' | 'open' | 'open-target-preview' | 'invalidate-target-preview'): DesktopAutomationResult {
      const consumer = consumers.get(jobId);
      const batch = consumer?.batch ?? batches.get(jobId);
      if (batch && (action === 'status' || action === 'cancel') && batch.mode === 'same-time') {
        const request = JSON.parse(consumer?.signature ?? batch.signature)[0] as ObserveRehearsalAction;
        const current = getSnapshot(root);
        if (request.screening && request.jobId === jobId && request.samples?.kind === 'frames' &&
            batch.scope.root === root && batch.revision === expectedRevision && isDeepStrictEqual(batch.scope.session, session) &&
            current?.project.id === session.projectId && current.openInstanceId === session.instanceId && current.revision === expectedRevision) {
          if (action === 'cancel') cancelConsumer(batch, jobId);
          // Discrete authorized jobs have no playback document. Return only
          // exact version and actually retained frame counts, never paths.
          return ok({ jobId, revision: batch.revision, status: consumer?.cancelled ? 'cancelled' : batch.status,
            playbackAvailable: false, ...(batch.screeningSettlement && { screeningSettlement: batch.screeningSettlement }),
            candidates: batch.assessment.map(lane => {
              const job = lane.job;
              const verify = verifiedFrameReader(job);
              const count = job?.status === 'completed' ? job.frames?.filter(frame => Boolean(verify(frame.path))).length ?? 0 : 0;
              return { id: lane.id, version: lane.version, label: lane.label, completedFrames: count,
                retainedFrameCount: count, totalFrames: request.samples!.kind === 'frames' ? request.samples!.frameIndexes.length : 0,
                missing: [], ...(lane.error && { error: '取帧未完成' }) };
            }) });
        }
      }
      if (!batch || !matchesObservationScope(batch, root, session, expectedRevision)) {
        return fail('NOT_FOUND', '此排练观察不属于当前工程与版本。');
      }
      if (action === 'invalidate-target-preview') {
        (batch.revokedTargetPreviews ??= new Set()).add(jobId);
        for (const wake of batch.targetPreviewWakeups?.get(jobId) ?? []) wake();
        return ok(describeConsumer(batch, jobId, true));
      }
      if (action === 'open' || action === 'open-target-preview') {
        if (consumer?.cancelled) return fail('NOT_FOUND', '此观察已取消，请重新观察。');
        const retained = new Map(batch.assessment.map(row => [row.id, retainedContinuousFrames(batch, row.id)]));
        const playbackPath = verifiedPlayback(batch, retained);
        if (action === 'open' && playbackPath) return ok({ playbackPath });
        const prefix = batch.revokedTargetPreviews?.has(jobId) ||
          (action === 'open-target-preview' && !batch.prefixPlayback?.targetLocal)
          ? undefined : verifiedPrefix(batch, retained);
        return prefix?.file ? ok({ playbackPath: prefix.file, ...(prefix.audioUnavailable && { prefixAudioUnavailable: true }) })
          : fail('NOT_FOUND', prefix?.audioUnavailable ? '开头同期声已失效，静音预览不可用。' : '对照播放已不可用，请重新观察。');
      }
      if (action === 'cancel') cancelConsumer(batch, jobId);
      return ok(describeConsumer(batch, jobId, true));
    },
    hasSilhouetteScope(jobId: string, root: string, session: ObservationCommand['session'], revision: number): boolean {
      const batch = batches.get(jobId);
      if (batch?.silhouette) return batch.scope.root === root && batch.revision === revision && isDeepStrictEqual(batch.scope.session, session);
      const job = jobs.get(jobId);
      return !!job?.unavailableSilhouette && job.revision === revision && job.unavailableSilhouette.root === root &&
        isDeepStrictEqual(job.unavailableSilhouette.session, session);
    },
    async inspectAuthorized(cmd: JobCommand, verifyEditor?: (scope: {
      session: ObservationCommand['session']; revision: number; root: string; dirty: boolean;
    }) => Promise<boolean>): Promise<DesktopAutomationResult> {
      const batch = batches.get(cmd.jobId);
      if (cmd.name === 'job.status' && batch?.silhouette &&
          (batch.silhouette.nativeWindow || batch.silhouette.probe.includeVisibilityBreakdown) &&
          (batch.status === 'completed' || batch.status === 'partial')) {
        // Check the exact frozen managed image identities with the existing
        // bounded reader, then recheck the candidate identity after awaiting.
        const snapshot = getSnapshot(batch.scope.root);
        let current = false;
        if (snapshot?.project.id === batch.scope.session.projectId && snapshot.openInstanceId === batch.scope.session.instanceId &&
            snapshot.revision === batch.revision && snapshot.dirty === batch.snapshotDirty) {
          const verifier = new FrozenObservationMedia(mediaReader, OBSERVATION_IMAGE_BUDGET / 2, true);
          try {
            current = await verifier.verifyFrozenImages(batch.scope.root, snapshot.project,
              batch.frozenMedia.capturedImages(batch.scope.root, snapshot.project), batch.frozenMedia);
          } catch { /* Missing or replaced managed source invalidates current evidence. */ }
          finally { verifier.clear(); }
          if (current && verifyEditor) current = await verifyEditor({ session: batch.scope.session, revision: batch.revision,
            root: batch.scope.root, dirty: batch.snapshotDirty });
          current = current && sameSnapshot(getIdentity(batch.scope.root), snapshot) && batches.get(cmd.jobId) === batch;
        }
        if (batches.get(cmd.jobId) !== batch) return fail('NOT_FOUND', 'The silhouette observation is no longer retained.');
        return ok(observationStatusView(
          describeSilhouette(batch, batch.silhouette, current ? 'verified-current' : 'unverified-current'), cmd.receiptMode));
      }
      const job = jobs.get(cmd.jobId);
      if (cmd.name !== 'job.status' || !job?.authorization || job.status !== 'completed') return inspect(cmd);
      if (!await canDeliver(job)) return fail('REVISION_CONFLICT', '表演认可或保存来源已变化，请重新查找。');
      return ok(observationStatusView(job.protectedWindow ? describeProgress(job) : describe(job), cmd.receiptMode));
    },
    inspect,

  };
}
