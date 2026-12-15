import { lstat, mkdtemp, rmdir, unlink } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  evaluatedLayerWorldMatrix, frameIndexForTimeMs, frameTimeMs, isValidFrameTime, prepareShotCamera,
  resolveExportFrameAuthoringTime, type Project, type Shot,
} from '../../domain';
import { evaluateExportShotAtTime } from '../../export-renderer/evaluateExportShotAtTime';
import type { DesktopAutomationResult, DesktopFrameObservationCommand } from '../../shared/desktop-automation-api';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION, type ExportOutputConfiguration } from '../../shared/export-output-profile';
import type { ExportPreparationIssue } from '../../shared/export-preparation-types';
import { formatFrameFileName } from '../../shared/export-types';
import { ExportPreparationService } from '../services/ExportPreparationService';
import type { ExportService } from '../services/ExportService';

type GetSnapshot = (root: string) => { project: Project; revision: number; dirty: boolean; openInstanceId?: number | null } | null;
type JobCommand = { name: 'job.status' | 'job.cancel'; jobId: string };
type RendererOwner = Pick<ExportService, 'getActiveJobId' | 'getJob' | 'cancelJob' | 'startPngSequenceExport'>;
const retentionMs = 15 * 60_000;
const maxReceipts = 12;
const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult => ({ ok: false, code, message });

type Samples = DesktopFrameObservationCommand['samples'];
type Marker = 'opening' | 'closing' | 'dialogue-start' | 'dialogue-end' | 'event-start' | 'event-end' | 'camera-key' | 'spacing';
type Milestone = { timeMs: number; reasons: Marker[] };
function observationTimes(samples: Exclude<Samples, { kind: 'milestones' }>, durationMs: number, fps: number): number[] {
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
  cameraAt: ReturnType<typeof prepareShotCamera>, layerIds: ReadonlySet<string> | undefined) {
  const evaluated = evaluateExportShotAtTime(project, shot, timeMs);
  const cameraTimeMs = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid'
    ? resolveExportFrameAuthoringTime(evaluated.timeMs, shot.durationMs) : evaluated.timeMs;
  const projected = evaluated.layers.filter(layer => !layerIds || layerIds.has(layer.id));
  return {
    frameIndex: isValidFrameTime(timeMs, project.fps) ? frameIndexForTimeMs(timeMs, project.fps) : null,
    shotTimeMs: timeMs, evaluatedTimeMs: evaluated.timeMs,
    state: {
      camera: cameraAt(cameraTimeMs) ?? null,
      layerCount: projected.length, truncated: projected.length > 24,
      layers: projected.slice(0, 24).map(layer => {
        const { id: layerId, x, y, scaleX, scaleY, rotationDeg, opacity, visible, assetId, flipX, currentExpressionId, characterBonePose, control } = layer;
        return { layerId, x, y, scaleX, scaleY, rotationDeg, opacity, visible, assetId, flipX,
          expressionId: currentExpressionId ?? null, world: evaluatedLayerWorldMatrix(layer), control: control === true,
          ...(characterBonePose && { boneCount: characterBonePose.length,
            bones: characterBonePose.slice(0, 32).map(({ boneId, values, world }) => ({ boneId, values, world })),
            bonesTruncated: characterBonePose.length > 32 }) };
      }),
    },
  };
}

type OwnedFrames = { directory: string; identity: BigIntStats; files: Map<string, BigIntStats> };
type Job = {
  id: string; signature: string; projectId: string; instanceId: number; revision: number;
  shotId: string; count: number; milestones?: Milestone[]; status: 'running' | 'completed' | 'failed' | 'cancelled';
  cancelling: boolean; completion?: Promise<void>; nativeJobId?: string; snapshotId?: string; issues?: ExportPreparationIssue[];
  outputPath?: string; frames?: Array<ReturnType<typeof evaluateSample> & { path: string; width: number; height: number }>;
  renderSettings: ExportOutputConfiguration; error?: string; owned?: OwnedFrames; parent?: string; expiry?: ReturnType<typeof setTimeout>;
};

/** App-managed temporary frames. Never follow or delete replacements in the returned folder. */
async function clearObservation(job: Job): Promise<void> {
  const owned = job.owned;
  if (owned) {
    const dir = await lstat(owned.directory, { bigint: true }).catch(() => null);
    if (!dir?.isDirectory() || dir.dev !== owned.identity.dev || dir.ino !== owned.identity.ino) return;
    for (const [file, original] of owned.files) {
      const current = await lstat(file, { bigint: true }).catch(() => null);
      if (current?.isFile() && current.dev === original.dev && current.ino === original.ino &&
        current.ctimeNs === original.ctimeNs && current.mtimeNs === original.mtimeNs && current.size === original.size) {
        await unlink(file).catch(() => undefined);
      }
    }
    await rmdir(owned.directory).catch(() => undefined);
  }
  if (job.parent) await rmdir(job.parent).catch(() => undefined);
}

/** A short CLI receipt around the existing trusted frozen export and formal hidden PNG pipeline. */
export function createDesktopFrameObservationJobs(exporter: RendererOwner, getSnapshot: GetSnapshot, tempDirectory = tmpdir()) {
  // Separate single-use output selection; ordinary GUI and explicit CLI export candidates are not invalidated.
  const preparation = new ExportPreparationService({
    getCurrentProjectSnapshot: root => {
      const snapshot = getSnapshot(root);
      return snapshot ? { ...snapshot, openInstanceId: snapshot.openInstanceId ?? null } : null;
    },
  });
  const jobs = new Map<string, Job>();
  let active: Job | undefined;
  const describe = (job: Job) => {
    const native = job.nativeJobId ? exporter.getJob(job.nativeJobId) : null;
    return {
      jobId: job.id, kind: 'frame-observation', status: job.status,
      phase: job.status !== 'running' ? 'finished' : native?.phase === 'finished' ? 'committing' : native?.phase ?? 'preparing',
      cancelling: job.cancelling && job.status === 'running', projectId: job.projectId, revision: job.revision,
      instanceId: job.instanceId, shotId: job.shotId, snapshotId: job.snapshotId,
      nativeJobId: job.nativeJobId, totalFrames: job.count, completedFrames: native?.completedFrames ?? (job.status === 'completed' ? job.count : 0),
      renderSettings: job.renderSettings, issues: job.issues, error: job.error,
      ...(job.milestones ? { milestones: job.milestones } : {}),
      diagnostics: native?.diagnostics, deliveryWarnings: native?.deliveryWarnings,
      ...(job.status === 'completed' && { outputPath: job.outputPath, frames: job.frames, temporary: true, retentionMs, maxReceipts }),
    };
  };
  const retire = (job: Job) => {
    if (job.expiry) clearTimeout(job.expiry);
    jobs.delete(job.id);
    void clearObservation(job);
  };
  async function run(job: Job, projectRoot: string, snapshot: NonNullable<ReturnType<GetSnapshot>>,
    cmd: DesktopFrameObservationCommand, times: number[]) {
    let selectionId: string | undefined;
    let terminal: Job['status'] = 'failed';
    try {
      job.parent = await mkdtemp(path.join(tempDirectory, 'panda-observe-'));
      if (job.cancelling) return;
      const outputPath = path.join(job.parent, 'frames');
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
        revision: job.revision, dirty: snapshot.dirty, project: snapshot.project, cameraMode: cmd.cameraMode ?? 'static',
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
      // ExportService owns hidden render exclusivity, PNG capture, and output publication.
      const native = exporter.startPngSequenceExport(frozen, () => preparation.assertOutputTargetUnchanged(job.snapshotId!), times);
      job.nativeJobId = native.jobId;
      const completed = await native.completion;
      const directory = await lstat(completed.outputPath, { bigint: true });
      if (!directory.isDirectory()) throw new Error('The completed observation directory is unavailable.');
      const owned: OwnedFrames = { directory: completed.outputPath, identity: directory, files: new Map() };
      job.owned = owned;
      const shot = frozen.candidate.project.shots.find(shot => shot.id === cmd.shotId)!;
      const layerIds = cmd.layerIds ? new Set(cmd.layerIds) : undefined;
      const { width, height } = frozen.candidate.renderSettings;
      const cameraAt = prepareShotCamera(frozen.candidate.project, shot, frozen.candidate.cameraMode);
      // Wait for every stat before evaluating metadata so failure cleanup can collect all verified files.
      const artifacts = await Promise.all(times.map(async (_, index) => {
        const file = path.join(completed.outputPath, formatFrameFileName(index));
        const stat = await lstat(file, { bigint: true }).catch(() => null);
        if (!stat?.isFile()) return null;
        owned.files.set(file, stat);
        return stat.size > 0n ? file : null;
      }));
      job.frames = times.map((timeMs, index) => {
        const file = artifacts[index];
        if (!file) throw new Error('A completed observation frame is missing.');
        return { path: file, width, height, ...evaluateSample(frozen.candidate.project, shot, timeMs, cameraAt, layerIds) };
      });
      job.outputPath = completed.outputPath;
      terminal = 'completed';
    } catch (error) {
      job.error = error instanceof Error ? error.message : 'Formal frame observation did not complete.';
    } finally {
      if (terminal !== 'completed') {
        terminal = job.cancelling || (job.nativeJobId && exporter.getJob(job.nativeJobId)?.status === 'cancelled') ? 'cancelled' : 'failed';
        await clearObservation(job);
      }
      if (job.snapshotId) await preparation.finalizeCandidateExport(job.snapshotId).catch(error => {
        job.error ??= error instanceof Error ? error.message : 'Observation snapshot cleanup failed.';
      });
      else if (selectionId) await preparation.discard(selectionId).catch(() => false);
      job.status = terminal;
      if (active === job) active = undefined;
      job.expiry = setTimeout(() => retire(job), retentionMs);
      job.expiry.unref();
    }
  }

  return {
    has(jobId: string): boolean { return jobs.has(jobId); },
    /** Main-only lifecycle join; it does not change the CLI polling contract. */
    whenSettled(jobId: string): Promise<void> | undefined { return jobs.get(jobId)?.completion; },
    request(cmd: DesktopFrameObservationCommand, projectRoot: string): DesktopAutomationResult {
      const signature = JSON.stringify(cmd);
      const existing = jobs.get(cmd.jobId);
      if (existing) return existing.signature === signature ? ok(describe(existing))
        : fail('INVALID_REQUEST', 'This jobId is already assigned to a different observation.');
      if (active || exporter.getActiveJobId()) return fail('UNAVAILABLE', 'The formal renderer is busy. Try again when the active task has settled.');
      const snapshot = getSnapshot(projectRoot);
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
          milestones = milestoneSamples(shot, snapshot.project.fps, cmd.samples.limit ?? 6, cmd.layerIds);
          times = milestones.map(sample => sample.timeMs);
        } else times = observationTimes(cmd.samples, shot.durationMs, snapshot.project.fps);
      } catch (error) { return fail('INVALID_REQUEST', (error as Error).message); }
      while (jobs.size >= maxReceipts) {
        const oldest = jobs.values().next().value;
        if (!oldest) break;
        retire(oldest);
      }
      const output = cmd.output;
      const job: Job = {
        id: cmd.jobId, signature, projectId: cmd.session.projectId, instanceId: cmd.session.instanceId,
        revision: snapshot.revision, shotId: cmd.shotId, count: times.length, milestones, status: 'running', cancelling: false,
        renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: output?.width ?? 640, height: output?.height ?? 360,
          fit: output?.fit ?? 'fit', transparent: output?.transparent ?? false, audio: false },
      };
      jobs.set(job.id, job);
      active = job;
      job.completion = run(job, projectRoot, snapshot, cmd, times);
      return ok(describe(job));
    },
    inspect(cmd: JobCommand): DesktopAutomationResult {
      const job = jobs.get(cmd.jobId);
      if (!job) return fail('NOT_FOUND', 'No matching frame observation job.');
      if (cmd.name === 'job.status') return ok(describe(job));
      const accepted = job.status === 'running' && (job.nativeJobId ? exporter.cancelJob(job.nativeJobId) : !job.cancelling);
      if (accepted) {
        job.cancelling = true;
        if (!job.nativeJobId) preparation.cancel(job.id);
      }
      return ok({ ...describe(job), accepted });
    },
  };
}
