import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, open, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { lstatSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  evaluatedLayerWorldMatrix, frameIndexForTimeMs, frameTimeMs, isValidFrameTime, prepareShotCached, prepareShotCamera,
  resolveExportFrameAuthoringTime, type PreparedShot, type Project, type Shot,
} from '../../domain';
import { detectFrameObservationAnomalies, type ObservationAnomaly } from '../../domain/services/observationAnomalies';
import { evaluateExportShotAtTime } from '../../export-renderer/evaluateExportShotAtTime';
import type { DesktopAutomationResult, DesktopFrameObservationCommand } from '../../shared/desktop-automation-api';
import { ExportObservationRegionSchema, MAX_OBSERVATION_SAMPLES, observationRegionFits, type ExportObservationRegion } from '../../shared/desktop-frame-observation';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION, type ExportOutputConfiguration } from '../../shared/export-output-profile';
import type { ExportPreparationIssue } from '../../shared/export-preparation-types';
import { formatFrameFileName } from '../../shared/export-types';
import { ExportPreparationService } from '../services/ExportPreparationService';
import type { ExportService } from '../services/ExportService';
import {
  ObservationMediaCache,
  shotSharedDependencyDigest,
  writeRehearsalContactSheet,
  type ContactSheetCandidateInput,
} from './desktop-automation-rehearsal-observation';

type GetSnapshot = (root: string) => { project: Project; revision: number; dirty: boolean; openInstanceId?: number | null } | null;
type Snapshot = NonNullable<ReturnType<GetSnapshot>>;
type SavedObservation = { root: string; snapshot: Snapshot; sourceVersion: string };
type JobCommand = { name: 'job.status' | 'job.cancel'; jobId: string };
type RendererOwner = Pick<ExportService, 'getActiveJobId' | 'getJob' | 'cancelJob' | 'startPngSequenceExport'>
  & Partial<Pick<ExportService, 'startObservationBatch'>>;
const retentionMs = 15 * 60_000;
const maxReceipts = 12;
const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult => ({ ok: false, code, message });

type ObservationCommand = DesktopFrameObservationCommand;
type Samples = ObservationCommand['samples'];
type Marker = 'opening' | 'closing' | 'dialogue-start' | 'dialogue-end' | 'event-start' | 'event-end' | 'camera-key' | 'spacing';
type Milestone = { timeMs: number; reasons: Marker[] };
function observationTimes(samples: Exclude<Samples, { kind: 'milestones' }>, durationMs: number, fps: number): number[] {
  const count = samples.kind === 'sequence' ? samples.count
    : samples.kind === 'times' ? samples.timesMs.length : samples.frameIndexes.length;
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_OBSERVATION_SAMPLES) {
    throw new Error('Observation requires one to twelve samples.');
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

function evaluateSample(project: Project, shot: Shot, timeMs: number,
  cameraAt: ReturnType<typeof prepareShotCamera>, layerIds: ReadonlySet<string> | undefined,
  preparedShot?: PreparedShot) {
  const evaluated = evaluateExportShotAtTime(project, shot, timeMs, undefined, undefined, undefined, preparedShot);
  const cameraTimeMs = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid'
    ? resolveExportFrameAuthoringTime(evaluated.timeMs, shot.durationMs) : evaluated.timeMs;
  const camera = cameraAt(cameraTimeMs) ?? null;
  const anomalies: ObservationAnomaly[] = detectFrameObservationAnomalies(project, shot, evaluated, camera, layerIds);
  const projected = evaluated.layers.filter(layer => !layerIds || layerIds.has(layer.id));
  return {
    frameIndex: isValidFrameTime(timeMs, project.fps) ? frameIndexForTimeMs(timeMs, project.fps) : null,
    shotTimeMs: timeMs, evaluatedTimeMs: evaluated.timeMs,
    anomalies,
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

function readGeometry(project: Project, shot: Shot, times: readonly number[],
  options: { cameraMode?: 'static' | 'speaker-focus'; layerIds?: readonly string[] }) {
  const preparedShot = prepareShotCached(project, shot);
  const cameraAt = prepareShotCamera(project, shot, options.cameraMode ?? 'static');
  const selected = options.layerIds ? new Set(options.layerIds) : undefined;
  const samples = times.map(time => evaluateSample(project, shot, time, cameraAt, selected, preparedShot));
  const layerIds = new Set(samples.flatMap(sample => sample.state.layers.map(layer => layer.layerId)));
  return {
    source: 'formal-evaluation',
    pixelCapture: false,
    samples: samples.map(({ frameIndex, shotTimeMs, evaluatedTimeMs, anomalies }) => ({
      frameIndex, shotTimeMs, evaluatedTimeMs, ...(anomalies.length ? { anomalies } : {}),
    })),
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
type ObservedFrame = ReturnType<typeof evaluateSample> & { path: string; width: number; height: number; beatLabel?: string };
type PairedFrame = {
  shotTimeMs: number; beforePath: string | null; afterPath: string;
  stateChanges: { camera: boolean; sampledLayerIds: string[]; truncated: boolean };
};
export interface RehearsalCandidateObservationInput {
  readonly id: string;
  readonly version: number;
  readonly label: string;
  readonly parentIds: readonly string[];
  readonly changed: number;
  readonly paths: readonly unknown[][];
  readonly project: Project;
}
export interface RehearsalComparisonRequest {
  readonly jobId: string;
  readonly setId: string;
  readonly goal: string;
  readonly shotId: string;
  readonly projectRoot: string;
  readonly projectId: string;
  readonly instanceId: number;
  readonly revision: number;
  readonly baseRevision: number;
  readonly candidates: readonly RehearsalCandidateObservationInput[];
  readonly samples?: Samples;
  readonly perCandidateSamples?: readonly { readonly candidateId: string; readonly samples: Samples; readonly beatLabels?: readonly string[] }[];
  readonly output?: ObservationCommand['output'];
  readonly region?: ExportObservationRegion;
  readonly cameraMode?: 'static' | 'speaker-focus';
  readonly layerIds?: readonly string[];
  readonly delivery?: 'png' | 'geometry';
  readonly includeTrajectory?: boolean;
  readonly includeContactSheet?: boolean;
}
type RehearsalCandidateResult = {
  id: string; version: number; label: string; parentIds: readonly string[]; changed: number;
  beatLabels?: readonly string[];
  durationMs: number;
  frames?: ObservedFrame[];
  geometry?: ReturnType<typeof readGeometry>;
  diffFromFirst?: {
    changedLayerIds: string[]; cameraChanged: boolean; pixelDifferingFrames: number; pixelComparedFrames: number;
    pairs: { firstTimeMs: number; candidateTimeMs: number; beatLabel?: string }[];
    unpairedFirstTimesMs: number[]; unpairedCandidateTimesMs: number[];
  };
};
type Job = {
  id: string; kind: 'frame-observation' | 'rehearsal-comparison';
  signature: string; comparisonKey: string; projectId: string; instanceId: number; revision: number;
  shotId: string; count: number; milestones?: Milestone[]; status: 'running' | 'completed' | 'failed' | 'cancelled';
  saved?: SavedObservation; savedVersion?: string;
  cancelling: boolean; completion?: Promise<void>; nativeJobId?: string; activeAttemptId?: string; snapshotId?: string; issues?: ExportPreparationIssue[];
  outputPath?: string; frames?: ObservedFrame[];
  geometry?: ReturnType<typeof readGeometry>;
  comparison?: { jobId: string; snapshotId: string; revision: number; frames: PairedFrame[] };
  rehearsal?: {
    setId: string; goal: string; baseRevision: number; mode: 'same-time' | 'independent-beats';
    contactSheetPath?: string; manifestPath?: string;
    candidates: RehearsalCandidateResult[];
  };
  renderPath?: 'lightweight-warm' | 'formal-png-export' | 'geometry';
  mediaCache?: { hits: number; misses: number };
  sharedDependencyDigest?: string;
  elapsedMs?: number;
  renderSettings: ExportOutputConfiguration; region?: ExportObservationRegion; error?: string;
  owned?: OwnedFrames; ownedDirs?: OwnedFrames[]; parentFiles?: Map<string, BigIntStats>;
  parent?: string; parentIdentity?: BigIntStats; expiry?: ReturnType<typeof setTimeout>;
};

function sameFileIdentity(current: BigIntStats | null, original: BigIntStats): boolean {
  return Boolean(current?.isFile() && current.dev === original.dev && current.ino === original.ino &&
    current.ctimeNs === original.ctimeNs && current.mtimeNs === original.mtimeNs && current.size === original.size);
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
  if (job?.status !== 'completed' || !job.parent || !job.parentIdentity ||
      !sameDirectoryIdentity(localStat(job.parent), job.parentIdentity)) return () => null;
  const dirs = job.ownedDirs?.length ? job.ownedDirs : job.owned ? [job.owned] : [];
  const validDirs = new Map<string, OwnedFrames>();
  for (const owned of dirs) {
    if (path.dirname(owned.directory) === job.parent && sameDirectoryIdentity(localStat(owned.directory), owned.identity)) {
      validDirs.set(owned.directory, owned);
    }
  }
  const parentFiles = job.parentFiles;
  return file => {
    if (!file) return null;
    const dir = path.dirname(file);
    if (dir === job.parent && parentFiles) {
      const original = parentFiles.get(file);
      return original && sameFileIdentity(localStat(file), original) ? file : null;
    }
    const owned = validDirs.get(dir);
    if (!owned) return null;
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

function checkedFramePaths(job: Job) {
  const verify = verifiedFrameReader(job);
  return new Map(job.frames?.map(frame => [frame.path, verify(frame.path)]));
}

function observeOutputOwnership(job: Job, directories: readonly string[]) {
  const recorded = new Map<string, OwnedFrames>();
  return {
    openedDirectory(directory: string, identity: BigIntStats) {
      if (!directories.includes(directory) || path.dirname(directory) !== job.parent) {
        throw new Error('Observation attempted to adopt an unexpected directory.');
      }
      const owned = { directory, identity, files: new Map<string, BigIntStats>() };
      recorded.set(directory, owned);
      (job.ownedDirs ??= []).push(owned);
      if (directories.length === 1) job.owned = owned;
    },
    openedFrame(file: string, identity: BigIntStats) {
      const owned = recorded.get(path.dirname(file));
      if (!owned || !identity.isFile()) throw new Error('Observation frame does not belong to an allocated directory.');
      owned.files.set(file, identity);
    },
  };
}

async function collectFormalOutput(job: Job, directory: string, count: number): Promise<OwnedFrames> {
  if (!job.parent || !job.parentIdentity || path.dirname(directory) !== job.parent ||
      !sameDirectoryIdentity(await lstat(job.parent, { bigint: true }).catch(() => null), job.parentIdentity)) {
    throw new Error('The completed observation directory does not belong to this capture.');
  }
  const identity = await lstat(directory, { bigint: true });
  if (!identity.isDirectory()) throw new Error('A completed observation directory is unavailable.');
  const owned = { directory, identity, files: new Map<string, BigIntStats>() };
  (job.ownedDirs ??= []).push(owned);
  await Promise.all(Array.from({ length: count }, async (_, index) => {
    const file = path.join(directory, formatFrameFileName(index));
    const stat = await lstat(file, { bigint: true }).catch(() => null);
    if (stat?.isFile()) owned.files.set(file, stat);
  }));
  return owned;
}

/** App-managed temporary frames. Never follow or delete replacements in the returned folder. */
async function clearObservation(job: Job): Promise<void> {
  if (!job.parent || !job.parentIdentity ||
      !sameDirectoryIdentity(await lstat(job.parent, { bigint: true }).catch(() => null), job.parentIdentity)) return;
  const dirs = job.ownedDirs?.length ? job.ownedDirs : job.owned ? [job.owned] : [];
  for (const owned of dirs) {
    const dir = await lstat(owned.directory, { bigint: true }).catch(() => null);
    if (path.dirname(owned.directory) !== job.parent || !sameDirectoryIdentity(dir, owned.identity)) continue;
    for (const [file, original] of owned.files) {
      const current = await lstat(file, { bigint: true }).catch(() => null);
      if (path.dirname(file) === owned.directory && sameFileIdentity(current, original)) {
        await unlink(file).catch(() => undefined);
      }
    }
    await rmdir(owned.directory).catch(() => undefined);
  }
  if (job.parentFiles) {
    for (const [file, original] of job.parentFiles) {
      const current = await lstat(file, { bigint: true }).catch(() => null);
      if (path.dirname(file) === job.parent && sameFileIdentity(current, original)) {
        await unlink(file).catch(() => undefined);
      }
    }
  }
  if (job.parent) await rmdir(job.parent).catch(() => undefined);
}

/** A short CLI receipt around the existing trusted frozen export and formal hidden PNG pipeline. */
export function createDesktopFrameObservationJobs(exporter: RendererOwner, getSnapshot: GetSnapshot, tempDirectory = tmpdir()) {
  // Separate single-use output selection; ordinary GUI and explicit CLI export candidates are not invalidated.
  const preparation = new ExportPreparationService({
    getCurrentProjectSnapshot: root => {
      // A saved historical observation owns its immutable input only for this one
      // renderer job. Do not install it as the active editor Project.
      const snapshot = active?.saved && root === active.saved.root ? active.saved.snapshot : getSnapshot(root);
      return snapshot ? { ...snapshot, openInstanceId: snapshot.openInstanceId ?? null } : null;
    },
  });
  const jobs = new Map<string, Job>();
  const mediaCache = new ObservationMediaCache();
  let active: Job | undefined;
  const describe = (job: Job) => {
    const native = job.nativeJobId ? exporter.getJob(job.nativeJobId) : null;
    const verify = job.status === 'completed' ? verifiedFrameReader(job) : undefined;
    const paths = job.frames ? checkedFramePaths(job) : undefined;
    const frames = paths && job.frames?.map(frame => ({ ...frame, path: paths.get(frame.path) ?? null }));
    const comparison = job.comparison && paths ? retainedComparison(job, jobs.get(job.comparison.jobId), paths) : undefined;
    const rehearsal = job.rehearsal && job.status === 'completed' ? {
      setId: job.rehearsal.setId,
      goal: job.rehearsal.goal,
      baseRevision: job.rehearsal.baseRevision,
      mode: job.rehearsal.mode,
      ...(job.rehearsal.contactSheetPath && verify ? { contactSheetPath: verify(job.rehearsal.contactSheetPath) } : {}),
      ...(job.rehearsal.manifestPath && verify ? { manifestPath: verify(job.rehearsal.manifestPath) } : {}),
      candidates: job.rehearsal.candidates.map(candidate => ({
        ...candidate,
        ...(candidate.frames && verify ? {
          frames: candidate.frames.map(frame => ({ ...frame, path: verify(frame.path) })),
        } : {}),
      })),
    } : job.rehearsal ? {
      setId: job.rehearsal.setId, goal: job.rehearsal.goal, baseRevision: job.rehearsal.baseRevision, mode: job.rehearsal.mode,
    } : undefined;
    return {
      jobId: job.id, kind: job.kind, status: job.status,
      phase: job.status !== 'running' ? 'finished' : native?.phase === 'finished' ? 'committing' : native?.phase ?? 'preparing',
      cancelling: job.cancelling && job.status === 'running', projectId: job.projectId,
      ...(job.savedVersion ? { source: 'saved-project', sourceVersion: job.savedVersion }
        : { revision: job.revision, instanceId: job.instanceId }),
      shotId: job.shotId, snapshotId: job.snapshotId,
      nativeJobId: job.nativeJobId, totalFrames: job.count, completedFrames: native?.completedFrames ?? (job.status === 'completed' ? job.count : 0),
      ...(!job.geometry && job.renderPath !== 'geometry' && { renderSettings: job.renderSettings }),
      ...(job.renderPath ? { renderPath: job.renderPath } : {}),
      ...(job.mediaCache ? { mediaCache: job.mediaCache } : {}),
      ...(job.sharedDependencyDigest ? { sharedDependencyDigest: job.sharedDependencyDigest } : {}),
      ...(job.elapsedMs !== undefined ? { elapsedMs: job.elapsedMs } : {}),
      issues: job.issues, error: job.error,
      ...(job.region ? { captureRegion: { space: 'output-pixels', ...job.region } } : {}),
      ...(job.milestones ? { milestones: job.milestones } : {}),
      diagnostics: native?.diagnostics, deliveryWarnings: native?.deliveryWarnings,
      ...(job.status === 'completed' && {
        ...(job.rehearsal
          ? { delivery: job.renderPath === 'geometry' ? 'geometry' : 'png', rehearsal }
          : job.geometry
            ? { delivery: 'geometry', geometry: job.geometry }
            : { outputPath: frames?.some(frame => frame.path) ? job.outputPath : undefined, frames }),
        temporary: true, retentionMs, maxReceipts,
        ...(comparison && { comparison }),
      }),
    };
  };
  const retire = (job: Job) => {
    if (job.expiry) clearTimeout(job.expiry);
    jobs.delete(job.id);
    void clearObservation(job);
  };
  async function run(job: Job, projectRoot: string, snapshot: NonNullable<ReturnType<GetSnapshot>>,
    cmd: ObservationCommand, times: number[], prior?: Job) {
    let selectionId: string | undefined;
    let terminal: Job['status'] = 'failed';
    const started = performance.now();
    try {
      job.parent = await mkdtemp(path.join(await realpath(tempDirectory), 'panda-observe-'));
      job.parentIdentity = await lstat(job.parent, { bigint: true });
      if (job.cancelling) return;
      const outputPath = path.join(job.parent, 'frames');
      const cameraMode = cmd.cameraMode ?? 'static';
      let evaluatedProject = snapshot.project;
      let usedLightweight = false;

      if (cmd.mode === 'lightweight' && exporter.startObservationBatch) {
        const loaded = await mediaCache.loadShotImages(projectRoot, [snapshot.project], cmd.shotId).catch(() => null);
        if (job.cancelling) return;
        if (loaded?.supported) {
          usedLightweight = true;
          job.renderPath = 'lightweight-warm';
          job.mediaCache = { hits: loaded.hits, misses: loaded.misses };
          job.snapshotId = `obs:${job.id}`;
          const native = exporter.startObservationBatch({
            entries: [{ key: 'shot', project: snapshot.project, shotId: cmd.shotId, timesMs: times, outputDirectory: outputPath }],
            cameraMode,
            renderSettings: job.renderSettings,
            media: loaded.media,
            observationRegion: job.region,
            keepWarmMs: 30_000,
            ...observeOutputOwnership(job, [outputPath]),
          });
          job.nativeJobId = native.jobId;
          await native.completion;
        }
      }

      if (!usedLightweight) {
        job.renderPath = 'formal-png-export';
        const pngSequence = { shotId: cmd.shotId, transparent: job.renderSettings.transparent };
        const selected = await preparation.selectOutput({
          projectRoot, projectId: job.projectId, projectName: snapshot.project.name, openInstanceId: job.instanceId, pngSequence,
        }, outputPath);
        if (selected.status !== 'selected') {
          if (selected.status === 'blocked') job.issues = [selected.issue];
          else job.cancelling = true;
          return;
        }
        selectionId = selected.selectionId;
        if (job.cancelling) return;
        const prepared = await preparation.prepare({
          selectionId, attemptId: job.id, projectRoot, projectId: job.projectId, openInstanceId: job.instanceId,
          revision: job.revision, dirty: snapshot.dirty, project: snapshot.project, cameraMode,
          scope: { kind: 'shot', shotId: cmd.shotId }, output: job.renderSettings,
        });
        if (prepared.status !== 'PREPARATION_READY') {
          if (prepared.status === 'BLOCK') job.issues = prepared.issues;
          else job.cancelling = true;
          return;
        }
        job.snapshotId = prepared.candidate.snapshotId;
        if (job.cancelling) return;
        const frozen = await preparation.acquireCandidateForExport(job.snapshotId);
        if (job.cancelling) return;
        evaluatedProject = frozen.candidate.project;
        // ExportService owns hidden render exclusivity, PNG capture, and output publication.
        const native = exporter.startPngSequenceExport(frozen, () => preparation.assertOutputTargetUnchanged(job.snapshotId!), times, job.region);
        job.nativeJobId = native.jobId;
        const completed = await native.completion;
        if (completed.outputPath !== outputPath) {
          throw new Error('The completed observation directory does not belong to this capture.');
        }
      }

      if (!sameDirectoryIdentity(await lstat(job.parent, { bigint: true }).catch(() => null), job.parentIdentity)) {
        throw new Error('The completed observation directory does not belong to this capture.');
      }
      const owned = usedLightweight ? job.owned : await collectFormalOutput(job, outputPath, times.length);
      if (!owned || !sameDirectoryIdentity(localStat(outputPath), owned.identity)) {
        throw new Error('The completed observation directory is unavailable.');
      }
      job.owned = owned;
      const shot = evaluatedProject.shots.find(shot => shot.id === cmd.shotId)!;
      const preparedShot = prepareShotCached(evaluatedProject, shot);
      const layerIds = cmd.layerIds ? new Set(cmd.layerIds) : undefined;
      const { width, height } = job.region ?? job.renderSettings;
      const cameraAt = prepareShotCamera(evaluatedProject, shot, cameraMode);
      // Wait for every stat before evaluating metadata so failure cleanup can collect all verified files.
      const artifacts = await Promise.all(times.map(async (_, index) => {
        const file = path.join(outputPath, formatFrameFileName(index));
        const stat = await lstat(file, { bigint: true }).catch(() => null);
        const original = owned.files.get(file);
        return original?.size && sameFileIdentity(stat, original) ? file : null;
      }));
      job.frames = times.map((timeMs, index) => {
        const file = artifacts[index];
        if (!file) throw new Error('A completed observation frame is missing.');
        return { path: file, width, height, ...evaluateSample(evaluatedProject, shot, timeMs, cameraAt, layerIds, preparedShot) };
      });
      if (prior?.frames && prior.snapshotId && cmd.compareToJobId) {
        const pairs = job.frames.map((after, index): PairedFrame => {
          const before = prior.frames![index]!;
          const baseline = new Map(before.state.layers.map(layer => [layer.layerId, layer]));
          const observed = new Map(after.state.layers.map(layer => [layer.layerId, layer]));
          const layerIds = new Set([...baseline.keys(), ...observed.keys()]);
          const truncated = before.state.truncated || after.state.truncated;
          const sampledLayerIds = [...layerIds].filter(id => {
            const left = baseline.get(id), right = observed.get(id);
            return (!truncated || Boolean(left && right)) && JSON.stringify(left) !== JSON.stringify(right);
          });
          return { shotTimeMs: after.shotTimeMs, beforePath: before.path,
            afterPath: after.path, stateChanges: { camera: JSON.stringify(before.state.camera) !== JSON.stringify(after.state.camera),
              sampledLayerIds, truncated } };
        });
        job.comparison = { jobId: prior.id, snapshotId: prior.snapshotId, revision: prior.revision, frames: pairs };
      }
      job.outputPath = outputPath;
      job.elapsedMs = Math.round(performance.now() - started);
      terminal = 'completed';
    } catch (error) {
      job.error = error instanceof Error ? error.message : 'Formal frame observation did not complete.';
    } finally {
      if (terminal !== 'completed') {
        terminal = job.cancelling || (job.nativeJobId && exporter.getJob(job.nativeJobId)?.status === 'cancelled') ? 'cancelled' : 'failed';
        await clearObservation(job);
      }
      if (job.snapshotId && !job.snapshotId.startsWith('obs:')) await preparation.finalizeCandidateExport(job.snapshotId).catch(error => {
        job.error ??= error instanceof Error ? error.message : 'Observation snapshot cleanup failed.';
      });
      else if (selectionId) await preparation.discard(selectionId).catch(() => false);
      job.status = terminal;
      delete job.saved;
      if (active === job) active = undefined;
      job.expiry = setTimeout(() => retire(job), retentionMs);
      job.expiry.unref();
    }
  }

  function request(cmd: ObservationCommand, projectRoot: string, saved?: SavedObservation): DesktopAutomationResult {
    const signature = JSON.stringify([cmd, saved?.root, saved?.sourceVersion]);
    const existing = jobs.get(cmd.jobId);
    if (existing) return existing.signature === signature ? ok(describe(existing))
      : fail('INVALID_REQUEST', 'This jobId is already assigned to a different observation.');
    const geometryOnly = cmd.delivery === 'geometry';
    if (geometryOnly && (cmd.region || cmd.output || cmd.compareToJobId)) {
      return fail('INVALID_REQUEST', 'Geometry observation has no pixels, output settings, crop, or image comparison.');
    }
    if (!geometryOnly && (active || exporter.getActiveJobId())) {
      return fail('UNAVAILABLE', 'The formal renderer is busy. Try again when the active task has settled.');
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
      } else times = observationTimes(cmd.samples, shot.durationMs, snapshot.project.fps);
    } catch (error) { return fail('INVALID_REQUEST', (error as Error).message); }
    const output = cmd.output;
    const width = output?.width ?? 640, height = output?.height ?? 360;
    if (cmd.region && (!ExportObservationRegionSchema.safeParse(cmd.region).success || !observationRegionFits(cmd.region, width, height))) {
      return fail('INVALID_REQUEST', 'The observation region must fit within the composed output pixels.');
    }
    const renderSettings: ExportOutputConfiguration = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height,
      fit: output?.fit ?? 'fit', transparent: output?.transparent ?? false, audio: false };
    const region = cmd.region && [cmd.region.x, cmd.region.y, cmd.region.width, cmd.region.height];
    const comparisonKey = JSON.stringify([saved ? 'saved-project' : 'open-project', cmd.session.projectId, cmd.session.instanceId, cmd.shotId, times,
      cmd.cameraMode ?? 'static', renderSettings, region, cmd.layerIds ? [...cmd.layerIds].sort() : undefined]);
    const prior = cmd.compareToJobId ? jobs.get(cmd.compareToJobId) : undefined;
    if (cmd.compareToJobId && (prior?.status !== 'completed' || !prior.frames?.length || prior.comparisonKey !== comparisonKey)) {
      return fail('INVALID_REQUEST', 'Comparison requires a retained completed observation on the same Project, Shot, samples, and capture settings.');
    }
    while (jobs.size >= maxReceipts) {
      const oldest = [...jobs.values()].find(job => job !== prior && job.status !== 'running');
      if (!oldest) break;
      retire(oldest);
    }
    const sharedDependencyDigest = shotSharedDependencyDigest(snapshot.project, shot);
    const job: Job = {
      id: cmd.jobId, kind: 'frame-observation', signature, comparisonKey, projectId: cmd.session.projectId, instanceId: cmd.session.instanceId,
      revision: snapshot.revision, shotId: cmd.shotId, count: times.length, milestones, status: 'running', cancelling: false,
      sharedDependencyDigest,
      region: cmd.region, renderSettings, saved, savedVersion: saved?.sourceVersion,
    };
    if (geometryOnly) {
      try {
        job.renderPath = 'geometry';
        job.geometry = readGeometry(snapshot.project, shot, times, cmd);
      }
      catch { return fail('COMMAND_FAILED', 'Formal trajectory evaluation could not be completed.'); }
      job.status = 'completed';
      jobs.set(job.id, job);
      job.completion = Promise.resolve();
      job.expiry = setTimeout(() => retire(job), retentionMs);
      job.expiry.unref();
    } else {
      jobs.set(job.id, job);
      active = job;
      job.completion = run(job, projectRoot, snapshot, cmd, times, prior);
    }
    return ok(describe(job));
  }

  function resolveCandidateSamples(project: Project, shot: Shot, samples: Samples, layerIds?: readonly string[]) {
    if (samples.kind === 'milestones') {
      const limit = samples.limit ?? 6;
      if (!Number.isSafeInteger(limit) || limit < 2 || limit > MAX_OBSERVATION_SAMPLES) {
        throw new Error('Milestone limit must be two to twelve samples.');
      }
      return milestoneSamples(shot, project.fps, limit, layerIds).map(item => item.timeMs);
    }
    return observationTimes(samples, shot.durationMs, project.fps);
  }

  function computeRehearsalDiffs(results: RehearsalCandidateResult[], frameBytesByCandidate: readonly (readonly Buffer[])[],
    mode: 'same-time' | 'independent-beats') {
    const first = results[0];
    if (!first) return;
    const times = (candidate: RehearsalCandidateResult) =>
      (candidate.frames ?? candidate.geometry?.samples ?? []).map(sample => sample.shotTimeMs);
    const firstTimes = times(first);
    for (let i = 1; i < results.length; i += 1) {
      const current = results[i]!;
      const currentTimes = times(current);
      const changedLayerIds = new Set<string>();
      let cameraChanged = false, pixelDifferingFrames = 0, pixelComparedFrames = 0;
      const used = new Set<number>();
      const pairs = [], unpairedFirstTimesMs = [];
      for (const [a, firstTimeMs] of firstTimes.entries()) {
        const label = first.beatLabels?.[a];
        const b = currentTimes.findIndex((candidateTimeMs, index) => !used.has(index) && (mode === 'same-time'
          ? firstTimeMs === candidateTimeMs
          : (first.beatLabels?.length || current.beatLabels?.length)
            ? Boolean(label && label === current.beatLabels?.[index]) : a === index));
        if (b < 0) { unpairedFirstTimesMs.push(firstTimeMs); continue; }
        used.add(b);
        pairs.push({ firstTimeMs, candidateTimeMs: currentTimes[b]!, ...(label ? { beatLabel: label } : {}) });
        const left = first.frames?.[a], right = current.frames?.[b];
        if (left && right) {
          if (JSON.stringify(left.state.camera) !== JSON.stringify(right.state.camera)) cameraChanged = true;
          const mapA = new Map(left.state.layers.map(layer => [layer.layerId, layer]));
          const mapB = new Map(right.state.layers.map(layer => [layer.layerId, layer]));
          for (const id of new Set([...mapA.keys(), ...mapB.keys()])) {
            if (JSON.stringify(mapA.get(id)) !== JSON.stringify(mapB.get(id))) changedLayerIds.add(id);
          }
          const before = frameBytesByCandidate[0]?.[a], after = frameBytesByCandidate[i]?.[b];
          if (before?.length && after?.length) {
            pixelComparedFrames += 1;
            if (!before.equals(after)) pixelDifferingFrames += 1;
          }
        } else if (first.geometry && current.geometry) {
          if (JSON.stringify(first.geometry.camera[a]) !== JSON.stringify(current.geometry.camera[b])) cameraChanged = true;
          const sample = (geometry: NonNullable<RehearsalCandidateResult['geometry']>, index: number) => new Map(
            geometry.tracks.map(track => [track.layerId, {
              anchor: track.anchors[index], bones: track.bones.map(bone => [bone.boneId, bone.anchors[index]]),
            }]),
          );
          const mapA = sample(first.geometry, a), mapB = sample(current.geometry, b);
          for (const id of new Set([...mapA.keys(), ...mapB.keys()])) {
            if (JSON.stringify(mapA.get(id)) !== JSON.stringify(mapB.get(id))) changedLayerIds.add(id);
          }
        }
      }
      current.diffFromFirst = { changedLayerIds: [...changedLayerIds], cameraChanged, pixelDifferingFrames,
        pixelComparedFrames, pairs, unpairedFirstTimesMs, unpairedCandidateTimesMs: currentTimes.filter((_, n) => !used.has(n)) };
    }
  }

  async function runRehearsalComparison(
    job: Job,
    input: RehearsalComparisonRequest,
    plan: readonly {
      candidate: RehearsalCandidateObservationInput;
      shot: Shot;
      times: number[];
      beatLabels?: readonly string[];
    }[],
  ): Promise<void> {
    let terminal: Job['status'] = 'failed';
    const started = performance.now();
    const cameraMode = input.cameraMode ?? 'static';
    const layerIds = input.layerIds ? new Set(input.layerIds) : undefined;
    const includeTrajectory = input.includeTrajectory !== false;
    const includeContactSheet = input.includeContactSheet !== false;
    const mode = input.perCandidateSamples ? 'independent-beats' as const : 'same-time' as const;
    try {
      job.parent = await mkdtemp(path.join(await realpath(tempDirectory), 'panda-rehearsal-observe-'));
      job.parentIdentity = await lstat(job.parent, { bigint: true });
      if (job.cancelling) return;
      const ownedDirs: OwnedFrames[] = [];
      job.ownedDirs = ownedDirs;
      const candidateDirs = plan.map((entry, idx) =>
        path.join(job.parent!, `candidate-${String(idx + 1).padStart(2, '0')}-${entry.candidate.id.slice(0, 8)}`));

      let usedLightweight = false;
      if (exporter.startObservationBatch) {
        const loaded = await mediaCache.loadShotImages(
          input.projectRoot,
          plan.map(entry => entry.candidate.project),
          input.shotId,
        ).catch(() => null);
        if (job.cancelling) return;
        if (loaded?.supported) {
          usedLightweight = true;
          job.renderPath = 'lightweight-warm';
          job.mediaCache = { hits: loaded.hits, misses: loaded.misses };
          const native = exporter.startObservationBatch({
            entries: plan.map((entry, idx) => ({
              key: entry.candidate.id,
              project: entry.candidate.project,
              shotId: input.shotId,
              timesMs: entry.times,
              outputDirectory: candidateDirs[idx]!,
            })),
            cameraMode,
            renderSettings: job.renderSettings,
            media: loaded.media,
            observationRegion: job.region,
            keepWarmMs: 30_000,
            ...observeOutputOwnership(job, candidateDirs),
          });
          job.nativeJobId = native.jobId;
          await native.completion;
        }
      }

      if (!usedLightweight) {
        job.renderPath = 'formal-png-export';
        for (let idx = 0; idx < plan.length; idx += 1) {
          if (job.cancelling) return;
          const entry = plan[idx]!;
          const outDir = candidateDirs[idx]!;
          const snapshot: Snapshot = {
            project: entry.candidate.project, dirty: true, revision: input.revision, openInstanceId: input.instanceId,
          };
          job.saved = { root: input.projectRoot, snapshot, sourceVersion: `rehearsal:${entry.candidate.id}:${entry.candidate.version}` };
          const pngSequence = { shotId: input.shotId, transparent: job.renderSettings.transparent };
          const selected = await preparation.selectOutput({
            projectRoot: input.projectRoot, projectId: input.projectId, projectName: entry.candidate.project.name,
            openInstanceId: input.instanceId, pngSequence,
          }, outDir);
          if (selected.status !== 'selected') {
            if (selected.status === 'blocked') job.issues = [selected.issue];
            else job.cancelling = true;
            return;
          }
          let snapId: string | undefined;
          const attemptId = randomUUID();
          job.activeAttemptId = attemptId;
          try {
            if (job.cancelling) return;
            const prepared = await preparation.prepare({
              selectionId: selected.selectionId, attemptId, projectRoot: input.projectRoot,
              projectId: input.projectId, openInstanceId: input.instanceId, revision: input.revision, dirty: true,
              project: entry.candidate.project, cameraMode, scope: { kind: 'shot', shotId: input.shotId }, output: job.renderSettings,
            });
            if (prepared.status !== 'PREPARATION_READY') {
              if (prepared.status === 'BLOCK') job.issues = prepared.issues;
              else job.cancelling = true;
              return;
            }
            snapId = prepared.candidate.snapshotId;
            if (job.cancelling) return;
            const frozen = await preparation.acquireCandidateForExport(snapId);
            if (job.cancelling) return;
            job.activeAttemptId = undefined;
            const native = exporter.startPngSequenceExport(frozen, () => preparation.assertOutputTargetUnchanged(snapId!), entry.times, job.region);
            job.nativeJobId = native.jobId;
            const completed = await native.completion;
            job.nativeJobId = undefined;
            if (completed.outputPath !== outDir) throw new Error('The completed rehearsal observation directory does not match.');
            await collectFormalOutput(job, outDir, entry.times.length);
            if (job.cancelling) return;
          } finally {
            job.nativeJobId = undefined;
            if (job.activeAttemptId === attemptId) job.activeAttemptId = undefined;
            if (snapId) await preparation.finalizeCandidateExport(snapId).catch(() => undefined);
            else await preparation.discard(selected.selectionId).catch(() => false);
            delete job.saved;
          }
        }
      }

      if (!sameDirectoryIdentity(await lstat(job.parent, { bigint: true }).catch(() => null), job.parentIdentity)) {
        throw new Error('The completed rehearsal observation directory does not belong to this capture.');
      }

      const { width, height } = job.region ?? job.renderSettings;
      const results: RehearsalCandidateResult[] = [];
      const frameBytesByCandidate: Buffer[][] = [];

      for (let idx = 0; idx < plan.length; idx += 1) {
        const entry = plan[idx]!;
        const outDir = candidateDirs[idx]!;
        const owned = ownedDirs.find(entry => entry.directory === outDir);
        if (!owned || !sameDirectoryIdentity(localStat(outDir), owned.identity)) {
          throw new Error('A completed rehearsal observation directory is unavailable.');
        }
        const preparedShot = prepareShotCached(entry.candidate.project, entry.shot);
        const cameraAt = prepareShotCamera(entry.candidate.project, entry.shot, cameraMode);
        const bytesList: Buffer[] = [];
        const frames: ObservedFrame[] = [];
        for (let f = 0; f < entry.times.length; f += 1) {
          const timeMs = entry.times[f]!;
          const file = path.join(outDir, formatFrameFileName(f));
          const stat = await lstat(file, { bigint: true }).catch(() => null);
          const original = owned.files.get(file);
          if (!original || original.size <= 0n || !sameFileIdentity(stat, original)) {
            throw new Error('A completed rehearsal observation frame is missing.');
          }
          const bytes = await readFile(file).catch(() => Buffer.alloc(0));
          bytesList.push(bytes);
          const beatLabel = entry.beatLabels?.[f];
          frames.push({
            path: file, width, height,
            ...(beatLabel ? { beatLabel } : {}),
            ...evaluateSample(entry.candidate.project, entry.shot, timeMs, cameraAt, layerIds, preparedShot),
          });
        }
        frameBytesByCandidate.push(bytesList);
        results.push({
          id: entry.candidate.id,
          version: entry.candidate.version,
          label: entry.candidate.label,
          parentIds: entry.candidate.parentIds,
          changed: entry.candidate.changed,
          durationMs: entry.shot.durationMs,
          ...(entry.beatLabels ? { beatLabels: entry.beatLabels } : {}),
          frames,
          ...(includeTrajectory ? { geometry: readGeometry(entry.candidate.project, entry.shot, entry.times, { cameraMode, layerIds: input.layerIds }) } : {}),
        });
      }

      computeRehearsalDiffs(results, frameBytesByCandidate, mode);

      let contactSheetPath: string | undefined;
      let manifestPath: string | undefined;
      if (includeContactSheet) {
        const sheetInputs: ContactSheetCandidateInput[] = results.map(candidate => ({
          id: candidate.id,
          version: candidate.version,
          label: candidate.label,
          parentIds: candidate.parentIds,
          changed: candidate.changed,
          durationMs: candidate.durationMs,
          diffFromFirst: candidate.diffFromFirst,
          frames: (candidate.frames ?? []).map(frame => ({
            path: frame.path,
            shotTimeMs: frame.shotTimeMs,
            frameIndex: frame.frameIndex,
            beatLabel: frame.beatLabel,
            width: frame.width,
            height: frame.height,
            anomalies: frame.anomalies,
          })),
        }));
        const written = await writeRehearsalContactSheet(job.parent, {
          jobId: job.id, setId: input.setId, goal: input.goal, projectId: input.projectId,
          revision: input.revision, shotId: input.shotId, mode,
        }, sheetInputs);
        contactSheetPath = written.contactSheetPath;
        manifestPath = written.manifestPath;
        const parentFiles = new Map<string, BigIntStats>();
        const csStat = await lstat(contactSheetPath, { bigint: true });
        const mfStat = await lstat(manifestPath, { bigint: true });
        parentFiles.set(contactSheetPath, csStat);
        parentFiles.set(manifestPath, mfStat);
        job.parentFiles = parentFiles;
      }

      job.rehearsal = {
        setId: input.setId, goal: input.goal, baseRevision: input.baseRevision, mode,
        contactSheetPath, manifestPath, candidates: results,
      };
      job.outputPath = job.parent;
      job.elapsedMs = Math.round(performance.now() - started);
      terminal = 'completed';
    } catch (error) {
      job.error = error instanceof Error ? error.message : 'Rehearsal visual comparison did not complete.';
    } finally {
      if (terminal !== 'completed') {
        terminal = job.cancelling || (job.nativeJobId && exporter.getJob(job.nativeJobId)?.status === 'cancelled') ? 'cancelled' : 'failed';
        await clearObservation(job);
      }
      job.status = terminal;
      delete job.saved;
      if (active === job) active = undefined;
      job.expiry = setTimeout(() => retire(job), retentionMs);
      job.expiry.unref();
    }
  }

  function requestRehearsalComparison(input: RehearsalComparisonRequest): DesktopAutomationResult {
    const signature = JSON.stringify([
      'rehearsal-comparison', input.setId, input.shotId, input.revision,
      input.candidates.map(c => [c.id, c.version]),
      input.samples, input.perCandidateSamples, input.output, input.region,
      input.cameraMode, input.layerIds, input.delivery, input.includeTrajectory, input.includeContactSheet,
    ]);
    const existing = jobs.get(input.jobId);
    if (existing) {
      return existing.signature === signature ? ok(describe(existing))
        : fail('INVALID_REQUEST', 'This jobId is already assigned to a different observation.');
    }
    const geometryOnly = input.delivery === 'geometry';
    if (geometryOnly && (input.region || input.output)) {
      return fail('INVALID_REQUEST', 'Geometry observation has no pixels, output settings, or crop.');
    }
    if (!geometryOnly && (active || exporter.getActiveJobId())) {
      return fail('UNAVAILABLE', 'The formal renderer is busy. Try again when the active task has settled.');
    }
    const perMap = new Map(input.perCandidateSamples?.map(item => [item.candidateId, item]));
    const plan: Array<{ candidate: RehearsalCandidateObservationInput; shot: Shot; times: number[]; beatLabels?: readonly string[] }> = [];
    for (const candidate of input.candidates) {
      const shot = candidate.project.shots.find(item => item.id === input.shotId);
      if (!shot || input.layerIds?.some(id => !shot.layers.some(layer => layer.id === id))) {
        return fail('NOT_FOUND', `Shot or Layer not found in candidate ${candidate.label}.`);
      }
      const per = perMap.get(candidate.id);
      const spec = per?.samples ?? input.samples;
      if (!spec) return fail('INVALID_REQUEST', `Provide samples for candidate ${candidate.id}.`);
      let times: number[];
      try {
        if (!input.perCandidateSamples && spec.kind !== 'milestones' && plan.length) {
          times = plan[0]!.times;
          if (times.some(timeMs => timeMs >= shot.durationMs)) {
            return fail('INVALID_REQUEST', `Shared observation samples are outside candidate ${candidate.label}'s Shot duration.`);
          }
        } else {
          times = resolveCandidateSamples(candidate.project, shot, spec, input.layerIds);
        }
      } catch (error) {
        return fail('INVALID_REQUEST', (error as Error).message);
      }
      plan.push({ candidate, shot, times, beatLabels: per?.beatLabels });
    }
    // Shared milestones use one plan over the intersection of actual Shot
    // durations. Candidate-local timings stay independent only when requested.
    if (!input.perCandidateSamples && input.samples?.kind === 'milestones' && plan.length) {
      const shortest = plan.reduce((a, b) => a.shot.durationMs <= b.shot.durationMs ? a : b);
      const last = shortest.times.at(-1)!;
      const limit = input.samples.limit ?? 6;
      const interior = [...new Set(plan.flatMap(entry => entry.times))]
        .filter(time => time > 0 && time < last).sort((a, b) => a - b);
      const budget = Math.max(0, limit - 2);
      const picked = interior.length <= budget ? interior
        : Array.from({ length: budget }, (_, i) => interior[Math.floor((i + 0.5) * interior.length / budget)]!);
      const common = last === 0 ? [0] : [0, ...picked, last];
      for (const entry of plan) entry.times = common;
    }

    const output = input.output;
    const width = output?.width ?? 640, height = output?.height ?? 360;
    if (input.region && (!ExportObservationRegionSchema.safeParse(input.region).success || !observationRegionFits(input.region, width, height))) {
      return fail('INVALID_REQUEST', 'The observation region must fit within the composed output pixels.');
    }
    const renderSettings: ExportOutputConfiguration = {
      ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height,
      fit: output?.fit ?? 'fit', transparent: output?.transparent ?? false, audio: false,
    };
    while (jobs.size >= maxReceipts) {
      const oldest = [...jobs.values()].find(job => job.status !== 'running');
      if (!oldest) break;
      retire(oldest);
    }
    const totalCount = plan.reduce((sum, item) => sum + item.times.length, 0);
    const mode = input.perCandidateSamples ? 'independent-beats' as const : 'same-time' as const;
    const job: Job = {
      id: input.jobId, kind: 'rehearsal-comparison', signature,
      comparisonKey: JSON.stringify(['rehearsal-comparison', input.setId, input.shotId]),
      projectId: input.projectId, instanceId: input.instanceId, revision: input.revision,
      shotId: input.shotId, count: totalCount, status: 'running', cancelling: false,
      region: input.region, renderSettings,
      rehearsal: { setId: input.setId, goal: input.goal, baseRevision: input.baseRevision, mode, candidates: [] },
    };
    if (geometryOnly) {
      try {
        const results: RehearsalCandidateResult[] = plan.map(entry => ({
          id: entry.candidate.id,
          version: entry.candidate.version,
          label: entry.candidate.label,
          parentIds: entry.candidate.parentIds,
          changed: entry.candidate.changed,
          durationMs: entry.shot.durationMs,
          ...(entry.beatLabels ? { beatLabels: entry.beatLabels } : {}),
          geometry: readGeometry(entry.candidate.project, entry.shot, entry.times, { cameraMode: input.cameraMode, layerIds: input.layerIds }),
        }));
        computeRehearsalDiffs(results, [], mode);
        job.renderPath = 'geometry';
        job.rehearsal = { setId: input.setId, goal: input.goal, baseRevision: input.baseRevision, mode, candidates: results };
        job.status = 'completed';
        jobs.set(job.id, job);
        job.completion = Promise.resolve();
        job.expiry = setTimeout(() => retire(job), retentionMs);
        job.expiry.unref();
      } catch {
        return fail('COMMAND_FAILED', 'Formal trajectory comparison could not be completed.');
      }
    } else {
      jobs.set(job.id, job);
      active = job;
      job.completion = runRehearsalComparison(job, input, plan);
    }
    return ok(describe(job));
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

  async function readCapturedFrame(job: Job, file: string | null) {
    const limit = 1024 * 1024;
    const expected = file && job.owned?.files.get(file);
    if (!file || !expected || expected.size > BigInt(limit) || !verifiedFrameReader(job)(file)) return undefined;
    const handle = await open(file, 'r').catch(() => null);
    if (!handle) return undefined;
    try {
      if (!sameFileIdentity(await handle.stat({ bigint: true }), expected)) return undefined;
      const bytes = Buffer.alloc(Number(expected.size) + 1);
      const read = await handle.read(bytes, 0, bytes.length, 0);
      if (read.bytesRead !== Number(expected.size) || !sameFileIdentity(await handle.stat({ bigint: true }), expected) ||
        jobs.get(job.id) !== job || !verifiedFrameReader(job)(file)) return undefined;
      return bytes.subarray(0, read.bytesRead);
    } catch { return undefined; }
    finally { await handle.close().catch(() => undefined); }
  }

  return {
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
    has(jobId: string): boolean { return jobs.has(jobId); },
    /** Main-only lifecycle join; it does not change the CLI polling contract. */
    whenSettled(jobId: string): Promise<void> | undefined { return jobs.get(jobId)?.completion; },
    request,
    requestRehearsalComparison,
    /** Main only: caller has revalidated a specific saved series source and frame. */
    requestSaved(input: { jobId: string; root: string; sourceVersion: string; project: Project;
      shotId: string; timeMs: number }): DesktopAutomationResult {
      const { jobId, root, sourceVersion, project, shotId, timeMs } = input;
      const snapshot: Snapshot = { project, dirty: false, revision: 0, openInstanceId: 1 };
      return request({ name: 'observe.frames', jobId, shotId, expectedRevision: 0,
        session: { sessionId: project.id, projectId: project.id, instanceId: 1 },
        samples: { kind: 'times', timesMs: [timeMs] } }, root, { root, snapshot, sourceVersion });
    },
    inspect(cmd: JobCommand): DesktopAutomationResult {
      const job = jobs.get(cmd.jobId);
      if (!job) return fail('NOT_FOUND', 'No matching frame observation job.');
      if (cmd.name === 'job.status') return ok(describe(job));
      const accepted = job.status === 'running' && (job.nativeJobId ? exporter.cancelJob(job.nativeJobId) : !job.cancelling);
      if (accepted) {
        job.cancelling = true;
        if (!job.nativeJobId) preparation.cancel(job.activeAttemptId ?? job.id);
      }
      return ok({ ...describe(job), accepted });
    },
  };
}
