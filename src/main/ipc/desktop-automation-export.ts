import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { lstat, open } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import { MAX_OBSERVATION_FRAME_CHUNK_BYTES } from '../../shared/desktop-frame-observation';
import { productionExportSourceDigest, type DesktopExportRecovery } from './desktop-automation-production-recovery';
import { type PortableProductionProgress, publishPortableProjectSeal, readPortableProjectSealChunk, sealPortableProject } from '../services/portable-project-seal';
import type { Project } from '../../domain';
import type { ProductionCheck } from '../../shared/export-production-check';
import type { ExportCacheAction } from '../../shared/export-cache';
import type { DesktopAutomationResult, DesktopExportCommand, DesktopVideoResultReadCommand } from '../../shared/desktop-automation-api';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../shared/export-output-profile';
import type { ExportPreparationCandidate, ExportPreparationIssue } from '../../shared/export-preparation-types';
import { resolveExportScope, type ExportStartFormalRequest, type ExportStartResponse } from '../../shared/export-types';
import type { ExportPreparationService } from '../services/ExportPreparationService';
import type { ProjectService } from '../services/ProjectService';
import type { ExportReuseEstimate, ExportService, FullProbeExportResult } from '../services/ExportService';

type PrepareCommand = Extract<DesktopExportCommand, { name: 'export.prepare' | 'observe.clip' }>;
type Receipt = Extract<DesktopAutomationResult, { ok: true }>['data'];
type FrozenReceipt = Pick<ExportPreparationCandidate, 'snapshotId' | 'scope' | 'renderSettings' | 'pngSequence' | 'composition'> & { plannedDurationMs?: number };
type Job = {
  id: string;
  projectRoot: string;
  sessionId: string;
  projectId: string;
  instanceId: number;
  revision: number;
  signature: string;
  productionSourceDigest?: string;
  phase: 'preparing' | 'prepared' | 'starting' | 'running' | 'copying' | 'completed' | 'failed' | 'cancelled';
  candidate?: FrozenReceipt;
  estimate?: ExportReuseEstimate;
  preflight?: ProductionCheck;
  estimating?: AbortController;
  nativeJobId?: string;
  startRequested?: boolean;
  cancelling?: boolean;
  issues?: ExportPreparationIssue[];
  error?: string;
  copySettlement?: Promise<void>;
  prepareSettlement?: Promise<void>;
  launchSettlement?: Promise<void>;
  ticket?: ReturnType<DesktopExportRecovery['ticket']>;
  admission?: Promise<void>;
  checkpoint?: Promise<void>;
  checkpointFailed?: boolean;
  launching?: AbortController;
  nativeCopy?: { projectId: string; projectRoot: string; assetCount: number };
  media?: Omit<FullProbeExportResult['probe'], 'raw'>;
  cleanupPending?: boolean;
  package?: { totalBytes: number; sha256: string; file: string };
  diagnostic?: { bytes: Buffer; sha256: string; nativeJobId?: string };
};
const ok = (data: Receipt): DesktopAutomationResult => ({ ok: true, data });
const missing = (): DesktopAutomationResult => ({ ok: false, code: 'NOT_FOUND', message: 'No matching CLI export job.' });

/** Thin local receipts over the shared formal preflight and export owner. No second renderer or file writer. */
export function createDesktopExportJobs(
  preparation: Pick<ExportPreparationService, 'selectOutput' | 'prepare' | 'cancel' | 'discard' | 'peekSnapshotRetryStatus'>,
  exporter: Pick<ExportService, 'getActiveJobId' | 'getJob' | 'cancelJob' | 'getCompletedOutputPath'>
    & Partial<Pick<ExportService, 'waitForJob' | 'estimateReuse' | 'manageExportCache' | 'setDrawingMode' | 'subscribe'>>,
  startFormalExport: (request: ExportStartFormalRequest, onMedia: (metadata: FullProbeExportResult['probe']) => void, signal: AbortSignal) => Promise<ExportStartResponse>,
  getSnapshot: (root: string, usage?: 'compare') => { project: Project; revision: number; dirty: boolean; openInstanceId?: number | null } | null,
  projectService?: Pick<ProjectService, 'saveAsCopy'>,
) {
  const jobs = new Map<string, Job>();
  const listeners = new Set<() => void>();
  function changed() { for (const listener of listeners) listener(); }
  const publishedVideo = (job: Job) => {
    const native = job.nativeJobId ? exporter.getJob(job.nativeJobId) : null;
    const identity = native?.status === 'completed' ? native.publishedFileIdentity : undefined;
    const format = job.candidate?.renderSettings && 'format' in job.candidate.renderSettings
      ? job.candidate.renderSettings.format : undefined;
    const mimeType = format === 'mp4' ? 'video/mp4' : format === 'webm' ? 'video/webm' : undefined;
    const file = native && exporter.getCompletedOutputPath(native.jobId);
    const size = identity ? Number(identity.split(':')[2]) : 0;
    if (!native || !identity || !mimeType || !file || !job.media || job.candidate?.pngSequence ||
        !Number.isSafeInteger(size) || size <= 0) return;
    return { nativeJobId: native.jobId, identity, file, size, mimeType };
  };
  /** Seal only terminal, structured evidence; never include arbitrary messages,
   * native logs, output/working paths, or raw probe data. A retry invalidates
   * the old attempt reference before dispatch; a read cannot create a seal. */
  const sealDiagnostic = (job: Job, native: ReturnType<typeof exporter.getJob>, status: string) => {
    if (job.cleanupPending || !['completed', 'failed', 'cancelled'].includes(status)) return;
    if (!job.diagnostic) {
      const bytes = Buffer.from(JSON.stringify({
        version: 1, sealId: randomUUID(), jobId: job.id, projectId: job.projectId, revision: job.revision,
        nativeJobId: native?.jobId, status,
        ...(native && { phase: native.phase, completedFrames: native.completedFrames,
          totalFrames: native.totalFrames, durationMs: native.durationMs, incomplete: native.incomplete === true }),
        evidence: {
          mediaProbe: Boolean(job.media), publishedVideo: Boolean(publishedVideo(job)),
          preparationIssueCount: job.issues?.length ?? null,
          errorRecorded: Boolean(job.error || native?.error), originalErrorRecorded: Boolean(native?.originalError),
          cleanupErrorRecorded: Boolean(native?.cleanupError),
          diagnosticCount: native?.diagnostics?.length ?? null,
          deliveryWarningCount: native?.deliveryWarnings?.length ?? null,
        },
        ...(native?.exportStats && { work: {
          elapsedMs: native.exportStats.elapsedMs, renderedFrames: native.exportStats.renderedFrames,
          visualReuseFrames: native.exportStats.visualReuseFrames, encodedReuseFrames: native.exportStats.encodedReuseFrames,
          encoderInputFrames: native.exportStats.encoderInputFrames, route: native.exportStats.route,
        } }),
      }), 'utf8');
      job.diagnostic = { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), nativeJobId: native?.jobId };
    }
    const seal = job.diagnostic;
    return { kind: 'diagnostic' as const, jobId: job.id, nativeJobId: seal.nativeJobId,
      expectedRevision: job.revision, sha256: seal.sha256, totalBytes: seal.bytes.length, mimeType: 'application/json' };
  };
  const describe = (job: Job) => {
    const native = job.nativeJobId ? exporter.getJob(job.nativeJobId) : null;
    const candidate = job.candidate;
    const current = native?.status === 'cancelling' ? 'running' : native?.status
      ?? (job.phase === 'prepared' ? 'pending' : job.phase === 'preparing' || job.phase === 'starting' || job.phase === 'copying' ? 'running' : job.phase);
    const retry = candidate && (current === 'pending' || current === 'failed')
      ? preparation.peekSnapshotRetryStatus(candidate.snapshotId) : undefined;
    const expired = current === 'pending' && !retry?.available;
    const recovery = job.startRequested === undefined && !candidate ? undefined
      : expired || current === 'cancelled' || (current === 'failed' && (!retry?.available || job.error === 'PROJECT_SNAPSHOT_CHANGED'))
        ? 'Check the Project and output target, then run export.prepare with a new jobId.'
        : current === 'failed' ? 'Check the failure, then use export.start with retry: true if safe.'
        : current === 'pending' && job.error ? 'Wait for the active export to settle, then use export.start with this jobId.'
        : undefined;
    const published = publishedVideo(job);
    // Expiry is an availability projection of a prepared snapshot, not a
    // settled CLI job. Its cleanup may still be running, and a subsequent
    // cancellation may be the authoritative terminal outcome.
    const diagnosticRef = sealDiagnostic(job, native, current);
    return {
      jobId: job.id, status: expired ? 'failed' : current, phase: expired ? 'expired' : native?.phase ?? job.phase,
      cancelling: job.cancelling === true || native?.status === 'cancelling',
      ...(retry && { snapshotAvailable: retry.available, expiresAt: retry.expiresAt }),
      ...(job.startRequested !== undefined && { startRequested: job.startRequested }),
      ...(job.checkpointFailed && { checkpointFailed: true }),
      ...(recovery && { recovery }),
      projectId: job.projectId, instanceId: job.instanceId, revision: job.revision,
      ...(job.estimate && { reuseEstimate: job.estimate }),
      ...(job.preflight && { preflight: job.preflight }),
      ...(candidate && { snapshotId: candidate.snapshotId, scope: candidate.scope ?? { kind: 'project' },
        renderSettings: candidate.renderSettings, plannedDurationMs: candidate.plannedDurationMs,
        ...(candidate.pngSequence && { pngSequence: candidate.pngSequence }),
        ...(candidate.composition && { composition: candidate.composition, formatCapabilities: {
          audio: !candidate.pngSequence && 'audioCodec' in candidate.renderSettings && candidate.renderSettings.audioCodec !== null
            && (!('audio' in candidate.renderSettings) || candidate.renderSettings.audio),
          transparency: Boolean(candidate.pngSequence?.transparent) || ('transparent' in candidate.renderSettings && candidate.renderSettings.transparent),
        } }) }),
      ...(job.nativeCopy && { copy: job.nativeCopy }),
      ...(job.issues && { issues: job.issues }), ...(job.error && { error: job.error }),
      ...(job.nativeJobId && { nativeJobId: job.nativeJobId }),
      ...(diagnosticRef && { diagnosticRef }),
      ...(job.package && job.phase === 'completed' && { packagePath: job.package.file, packageRef: { kind: 'project-package', jobId: job.id,
        expectedRevision: job.revision, sha256: job.package.sha256, totalBytes: job.package.totalBytes, mimeType: 'application/json' } }),
      ...(published && { resultRef: { jobId: job.id, nativeJobId: published.nativeJobId,
        expectedRevision: job.revision, totalBytes: published.size, mimeType: published.mimeType } }),
      ...(native?.drawing && { drawing: native.drawing }),
      ...(native && { completedFrames: native.completedFrames, totalFrames: native.totalFrames,
        durationMs: native.durationMs, error: native.error, originalError: native.originalError, cleanupError: native.cleanupError,
        diagnostics: native.diagnostics, deliveryWarnings: native.deliveryWarnings, recoveryPath: native.recoveryPath,
        incomplete: native.incomplete,
        ...(native.status === 'completed' && { outputPath: exporter.getCompletedOutputPath(native.jobId) ?? native.outputPath ?? native.outputDirectory,
          ...(native.exportStats && { exportStats: native.exportStats }),
          ...(job.media && { media: job.media }) }) }),
    };
  };

  const busy = () => Boolean(exporter.getActiveJobId()) || [...jobs.values()].some(({ phase }) =>
    phase === 'preparing' || phase === 'starting');

  async function recordSettlement(job: Job) {
    if (!job.ticket) return;
    const nativeId = job.nativeJobId;
    try {
      if (nativeId) await exporter.waitForJob?.(nativeId);
      if (job.nativeJobId !== nativeId) return;
      const native = nativeId ? exporter.getJob(nativeId) : undefined;
      const status = native?.status ?? job.phase;
      if (status !== 'cancelled' && status !== 'completed' && status !== 'failed') return;
      await job.ticket.settle({ status, nativeJobId: nativeId, completedFrames: native?.completedFrames, totalFrames: native?.totalFrames,
        ...(status === 'completed' && native && { file: exporter.getCompletedOutputPath(native.jobId) ?? native.outputPath,
          publishedFileIdentity: native.publishedFileIdentity }) });
      if (job.checkpointFailed) {
        delete job.checkpointFailed;
        changed();
      }
    } catch {
      // The admission remains unresolved on disk. A write error must not turn a published file into a failed export.
      job.checkpointFailed = true;
      changed();
    }
  }

  async function discard(job: Job, candidate: FrozenReceipt): Promise<void> {
    job.cleanupPending = true;
    try { await preparation.discard(undefined, candidate.snapshotId); }
    catch { job.error = 'Could not release the formal export snapshot; consult the desktop export diagnostics.'; }
    finally {
      job.candidate = undefined;
      job.cleanupPending = false;
    }
  }

  function launch(job: Job, retry = false): DesktopAutomationResult {
    const receipt = describe(job);
    const candidate = job.candidate;
    if (!candidate || !receipt.snapshotAvailable || (job.phase !== 'prepared' && !(retry && receipt.status === 'failed'))) {
      return ok(receipt);
    }
    if (busy()) {
      if (job.phase === 'prepared') job.error = 'Another formal export is active.';
      return { ok: false, code: 'UNAVAILABLE', message: 'Another formal export is active. Wait, then repeat export.start with this jobId.' };
    }
    job.phase = 'starting';
    job.error = undefined;
    job.nativeJobId = undefined;
    job.diagnostic = undefined;
    job.media = undefined;
    const launching = job.launching = new AbortController();
    const dispatch = () => startFormalExport({ snapshotId: candidate.snapshotId, reuseSnapshot: false }, media => {
      job.media = { codecName: media.codecName, pixelFormat: media.pixelFormat,
        width: media.width, height: media.height, fps: media.fps, frameCount: media.frameCount, durationSeconds: media.durationSeconds,
        hasAudio: media.hasAudio, audioCodecName: media.audioCodecName, audioSampleRate: media.audioSampleRate,
        audioChannels: media.audioChannels, audioStartSeconds: media.audioStartSeconds, audioDurationSeconds: media.audioDurationSeconds,
        formatDurationSeconds: media.formatDurationSeconds };
    }, launching.signal);
    const dispatchResult = retry && job.ticket ? job.ticket.restart().then(() => {
      launching.signal.throwIfAborted();
      return dispatch();
    }) : dispatch();
    job.launchSettlement = dispatchResult.then((started) => {
      job.nativeJobId = started.jobId;
      job.phase = 'running';
      if (job.cancelling && !exporter.cancelJob(started.jobId)) job.cancelling = false;
    }, async (error: unknown) => {
      if (launching.signal.aborted) {
        job.phase = 'cancelled';
        job.cancelling = false;
        await discard(job, candidate);
        return;
      }
      job.phase = 'failed';
      job.cancelling = false;
      job.error = error instanceof Error ? error.message : 'Formal export could not start.';
    }).finally(() => {
      delete job.launching;
      if (job.ticket) job.checkpoint = recordSettlement(job);
      changed();
    });
    return ok(describe(job));
  }

  async function prepare(job: Job, root: string, snapshot: NonNullable<ReturnType<typeof getSnapshot>>, cmd: PrepareCommand): Promise<void> {
    const { project, dirty } = snapshot;
    const { instanceId: openInstanceId, projectId, revision } = job;
    const target = cmd.name === 'export.prepare' ? cmd.target : {
      format: 'mp4' as const, scope: { kind: 'range' as const, ...cmd.range },
      output: cmd.output ?? { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 640, height: 360, quality: 'compact' as const },
    };
    const images = 'options' in target;
    const composition = 'composition' in target ? target.composition : undefined;
    const pngSequence = images ? { ...target.options,
      ...(target.format === 'sprite-sheet' ? { spriteSheet: true as const } : {}) } : undefined;
    let selectionId: string | undefined;
    try {
      const selection = await preparation.selectOutput({
        projectRoot: root, projectId, projectName: project.name, openInstanceId,
        ...(images ? { pngSequence } : { videoFormat: target.format }),
      }, cmd.outputPath, !images && target.overwrite ? async () => true : undefined, true);
      if (selection.status !== 'selected') {
        job.phase = job.cancelling || selection.status === 'cancelled' ? 'cancelled' : 'failed';
        if (selection.status === 'blocked') job.issues = [selection.issue];
        return;
      }
      selectionId = selection.selectionId;
      if (job.cancelling) {
        await preparation.discard(selectionId);
        job.phase = 'cancelled';
        return;
      }
      const prepared = await preparation.prepare({
        selectionId, attemptId: job.id, projectRoot: root, projectId, openInstanceId,
        project, dirty, revision, cameraMode: cmd.cameraMode ?? 'static',
        ...(images ? ('scope' in target ? { scope: target.scope } : {}) : { scope: target.scope, ...(target.gifLoop !== undefined && { gifLoop: target.gifLoop }) }),
        output: target.output ?? (composition ? undefined : DEFAULT_EXPORT_OUTPUT_CONFIGURATION),
        ...(composition ? { composition } : {}),
        ...(cmd.name === 'export.prepare' && cmd.checkProduction && { checkProduction: true }),
      });
      if (prepared.status !== 'CANCELLED' && prepared.preflight) {
        const { reuse, ...preflight } = prepared.preflight;
        job.preflight = preflight;
        job.estimate = reuse;
      }
      if (prepared.status !== 'PREPARATION_READY') {
        job.phase = prepared.status === 'CANCELLED' || job.cancelling ? 'cancelled' : 'failed';
        if (prepared.status === 'BLOCK') job.issues = prepared.issues;
        return;
      }
      if (!job.cancelling && !job.estimate && cmd.name === 'export.prepare' && cmd.estimateReuse) {
        job.estimating = new AbortController();
        try {
          job.estimate = await exporter.estimateReuse?.(prepared.candidate, job.estimating.signal) ??
            { status: 'unavailable', reason: 'estimator-unavailable' };
        } catch {
          job.estimate = { status: 'unavailable', reason: 'estimate-failed' };
        } finally { delete job.estimating; }
      }
      if (job.cancelling) {
        await discard(job, prepared.candidate);
        job.phase = 'cancelled';
        return;
      }
      const { snapshotId, scope, renderSettings, pngSequence: sequence, project: frozenProject } = prepared.candidate;
      job.candidate = { snapshotId, scope, renderSettings, pngSequence: sequence, composition: prepared.candidate.composition,
        ...(!sequence && { plannedDurationMs: resolveExportScope(frozenProject, scope ?? { kind: 'project' }).durationMs }) };
      job.phase = 'prepared';
      if (cmd.name === 'observe.clip' || job.startRequested) {
        if (job.startRequested) job.startRequested = false;
        launch(job);
      }
    } catch (error) {
      if (selectionId) await preparation.discard(selectionId).catch(() => false);
      job.phase = job.cancelling ? 'cancelled' : 'failed';
      job.error = error instanceof Error ? error.message : 'Formal export preflight failed.';
    } finally {
      if (job.startRequested) job.startRequested = false;
      if (job.phase === 'cancelled') job.cancelling = false;
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      const unsubscribe = exporter.subscribe?.(listener);
      return () => { listeners.delete(listener); unsubscribe?.(); };
    },
    has: (jobId: string) => jobs.has(jobId),
    hasOutstandingExport: () => busy() || [...jobs.values()].some(job => job.phase === 'copying' || job.phase === 'prepared'),
    async cache(action: ExportCacheAction, root: string, projectId: string): Promise<DesktopAutomationResult> {
      if (action.kind !== 'inspect' && busy()) return { ok: false, code: 'UNAVAILABLE', message: 'Another formal export is active.' };
      try {
        const data = await exporter.manageExportCache?.(action, root, projectId);
        if (data) return { ok: true, data };
      } catch { /* Do not expose local cache paths in automation errors. */ }
      return { ok: false, code: 'UNAVAILABLE', message: 'Export cache unavailable or busy.' };
    },
    whenCopySettled: (jobId: string) => jobs.get(jobId)?.copySettlement,
    productionExportSource: (jobId: string) => {
      const job = jobs.get(jobId);
      if (!job?.productionSourceDigest || !job.candidate) return;
      return { projectId: job.projectId, instanceId: job.instanceId, revision: job.revision, sourceDigest: job.productionSourceDigest };
    },
    productionExportIdentity: (jobId: string) => {
      const job = jobs.get(jobId);
      const native = job?.nativeJobId ? exporter.getJob(job.nativeJobId) : undefined;
      const identity = native?.status === 'completed' ? native.publishedFileIdentity?.split(':') : undefined;
      if (!identity || identity.length !== 5) return;
      const [device, inode, size, mtime, ctime] = identity;
      return { size: size!, mtime: mtime!, ctime: ctime!, inode: inode!, device: device! };
    },
    async readPublishedVideo(command: DesktopVideoResultReadCommand, root: string): Promise<DesktopAutomationResult> {
      const { jobId, nativeJobId, session, expectedRevision, kind = 'video', sha256, byteOffset = 0,
        byteLimit = MAX_OBSERVATION_FRAME_CHUNK_BYTES } = command;
      const job = jobs.get(jobId);
      const rootKey = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
      const matchesSnapshot = () => {
        const current = getSnapshot(root, 'compare');
        return current?.project.id === session.projectId && current.openInstanceId === session.instanceId &&
          current.revision === expectedRevision;
      };
      if (!job) return { ok: false, code: 'NOT_FOUND',
        message: 'The original result job is unavailable or expired. Inspect its original saved delivery receipt; do not repeat the export automatically.' };
      if (job.sessionId !== session.sessionId || job.projectId !== session.projectId ||
          job.instanceId !== session.instanceId || job.revision !== expectedRevision ||
          rootKey(job.projectRoot) !== rootKey(root) || !matchesSnapshot()) return { ok: false, code: 'STALE_SESSION',
        message: 'The original result is not bound to the current Project version. Query the original job in its original scope; do not repeat the export.' };
      const validRange = (size: number) => Number.isSafeInteger(byteOffset) && byteOffset >= 0 && byteOffset < size &&
        Number.isSafeInteger(byteLimit) && byteLimit >= 1 && byteLimit <= MAX_OBSERVATION_FRAME_CHUNK_BYTES;
      if (kind !== 'video') {
        if (kind === 'project-package' && (!job.package || job.phase !== 'completed')) return { ok: false, code: 'UNAVAILABLE',
          message: 'No sealed project package reader is available. A project directory is not a package result.' };
        if (kind === 'project-package') {
          const packageRef = job.package!;
          if (nativeJobId !== undefined || packageRef.sha256 !== sha256) return { ok: false, code: 'NOT_FOUND',
            message: 'No matching immutable sealed result. Read its original job.status reference.' };
          if (!validRange(packageRef.totalBytes)) return { ok: false, code: 'INVALID_REQUEST',
            message: 'Read a valid byte range from the original result reference.' };
          try {
            const chunk = await readPortableProjectSealChunk(packageRef.file, packageRef.sha256, byteOffset, byteLimit);
            if (!matchesSnapshot() || jobs.get(jobId) !== job || job.package !== packageRef) return { ok: false,
              code: 'STALE_SESSION', message: 'The original result is no longer bound to the current Project version.' };
            return ok({ ...chunk, jobId, nativeJobId });
          } catch {
            return { ok: false, code: 'NOT_FOUND',
              message: 'The original sealed package changed or is unavailable; no copy was repeated.' };
          }
        }
        const seal = job.diagnostic;
        if (!seal || seal.nativeJobId !== nativeJobId || seal.sha256 !== sha256) return { ok: false, code: 'NOT_FOUND',
          message: 'No matching immutable sealed result. Read its original job.status reference.' };
        if (!validRange(seal.bytes.length))
          return { ok: false, code: 'INVALID_REQUEST', message: 'Read a valid byte range from the original result reference.' };
        const bytes = seal.bytes.subarray(byteOffset, byteOffset + byteLimit);
        const next = byteOffset + bytes.length;
        return ok({ kind, jobId, nativeJobId, revision: expectedRevision, sha256, mimeType: 'application/json',
          byteOffset, byteCount: bytes.length, totalBytes: seal.bytes.length,
          nextOffset: next < seal.bytes.length ? next : null, chunkBase64: bytes.toString('base64') });
      }
      const published = publishedVideo(job);
      if (!published || published.nativeJobId !== nativeJobId) return { ok: false, code: 'NOT_FOUND',
        message: 'No readable original completed video matches this reference. Check job.status before requesting a fresh reference.' };
      if (!validRange(published.size)) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'Read a valid byte range from the original result reference.' };
      }
      const identity = (stat: BigIntStats): string | undefined =>
        stat.isFile() && stat.nlink === 1n
          ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : undefined;
      const unavailable = (): DesktopAutomationResult => ({ ok: false, code: 'NOT_FOUND',
        message: 'The original published file changed or cannot be read. Inspect the original job and output; no write was repeated.' });
      try {
        if (identity(await lstat(published.file, { bigint: true })) !== published.identity) return unavailable();
        const handle = await open(published.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let bytes: Buffer;
        try {
          if (identity(await handle.stat({ bigint: true })) !== published.identity) return unavailable();
          bytes = Buffer.alloc(Math.min(byteLimit, published.size - byteOffset));
          const read = await handle.read(bytes, 0, bytes.length, byteOffset);
          if (read.bytesRead !== bytes.length || identity(await handle.stat({ bigint: true })) !== published.identity) return unavailable();
        } finally {
          await handle.close();
        }
        if (identity(await lstat(published.file, { bigint: true })) !== published.identity) return unavailable();
        if (!matchesSnapshot() || jobs.get(jobId) !== job || publishedVideo(job)?.identity !== published.identity ||
            job.nativeJobId !== nativeJobId) return { ok: false, code: 'STALE_SESSION',
          message: 'The Project or original result changed during this read. Query the original job again.' };
        const next = byteOffset + bytes.length;
        return ok({ jobId, nativeJobId, revision: expectedRevision, mimeType: published.mimeType,
          byteOffset, byteCount: bytes.length, totalBytes: published.size,
          nextOffset: next < published.size ? next : null, chunkBase64: bytes.toString('base64') });
      } catch {
        return unavailable();
      }
    },
    whenPrepared: (jobId: string) => jobs.get(jobId)?.prepareSettlement,
    async whenExportSettled(jobId: string) {
      const job = jobs.get(jobId);
      if (!job) return;
      await job.prepareSettlement;
      await job.launchSettlement;
      if (job.checkpoint) await job.checkpoint;
      else if (job.nativeJobId) await exporter.waitForJob?.(job.nativeJobId);
    },
    /** Retrieve the exact sealed-copy job without replay or arbitrary job reads. */
    inspectPortableCopyJob(command: Extract<DesktopExportCommand, { name: 'project.save-as' }>): DesktopAutomationResult {
      const job = jobs.get(command.jobId);
      if (!command.sealPackage || !job || job.signature !== JSON.stringify(command)) return missing();
      return ok(describe(job));
    },
    inspect(command: Extract<DesktopExportCommand, { name: 'job.status' | 'job.cancel' }>): DesktopAutomationResult {
      const job = jobs.get(command.jobId);
      if (!job) return missing();
      if (command.name === 'job.status') return ok(describe(job));
      let accepted = false;
      if (job.nativeJobId) accepted = exporter.cancelJob(job.nativeJobId);
      else if (job.phase === 'preparing' || job.phase === 'starting') {
        job.cancelling = true;
        if (job.startRequested) job.startRequested = false;
        job.estimating?.abort();
        job.launching?.abort();
        preparation.cancel(job.id);
        accepted = true;
      } else if (job.phase === 'prepared' && job.candidate) {
        const candidate = job.candidate;
        job.phase = 'cancelled';
        if (job.ticket) job.checkpoint = recordSettlement(job);
        void discard(job, candidate);
        accepted = true;
      }
      if (accepted) changed();
      return ok({ ...describe(job), accepted });
    },
    async requestTracked(command: PrepareCommand, projectRoot: string, store: DesktopExportRecovery): Promise<DesktopAutomationResult> {
      if (!jobs.has(command.jobId)) {
        const previous = await store.lookup(command.jobId, { command, root: projectRoot });
        if (previous && !jobs.has(command.jobId)) return previous;
      }
      const result = this.request(command, projectRoot, false, undefined, undefined, store.ticket(command, projectRoot));
      if (!result.ok) return result;
      try {
        await jobs.get(command.jobId)?.admission;
        return result;
      } catch {
        return { ok: false, code: 'UNAVAILABLE', message: 'Could not reserve this export. Check job.status before retrying.' };
      }
    },
    request(command: Exclude<DesktopExportCommand, { name: 'job.status' | 'job.cancel' }>, projectRoot: string,
      captureProductionExport = false, canSealPackage?: () => boolean,
      captureProgress?: () => Promise<PortableProductionProgress>, ticket?: Job['ticket']): DesktopAutomationResult {
      const existing = jobs.get(command.jobId);
      if (command.name === 'project.save-as' && ((command.recoveryCopy && !command.splitManifest) || (command.sourceOperationId && (!command.sealPackage || !captureProgress)) || ((command.splitManifest || command.handoffNoteIds !== undefined) && !command.sealPackage)))
        return { ok: false, code: 'INVALID_REQUEST', message: 'Select a stopped source operation, split manifest or specific handoff notes only when sealing a saved copy.' };
      if (command.name === 'export.start' || command.name === 'export.mode') {
        if (!existing || existing.sessionId !== command.session.sessionId || existing.projectId !== command.session.projectId ||
          path.relative(existing.projectRoot, projectRoot) !== '' ||
          existing.instanceId !== command.session.instanceId) return missing();
        if (command.name === 'export.mode') {
          const accepted = !!existing.nativeJobId && !!exporter.setDrawingMode?.(existing.nativeJobId, command.mode);
          return ok({ ...describe(existing), accepted });
        }
        if (existing.phase === 'preparing') {
          if (existing.startRequested === false && !existing.cancelling) {
            existing.startRequested = true;
            changed();
          }
          return ok(describe(existing));
        }
        return launch(existing, command.retry);
      }
      const requestedPath = command.name === 'project.save-as' ? command.parentDirectory : command.outputPath;
      if (!path.isAbsolute(requestedPath)) return { ok: false, code: 'INVALID_REQUEST', message: 'Use an absolute path on this desktop.' };
      if (existing) return existing.signature === JSON.stringify(command)
        ? ok(describe(existing))
        : { ok: false, code: 'INVALID_REQUEST', message: 'This jobId is already assigned to a different request.' };
      if (command.name !== 'project.save-as' && busy()) return { ok: false, code: 'UNAVAILABLE', message: 'Another formal export is active.' };
      // Preparation validates into a separate Project. Only Save As takes ownership.
      const snapshot = command.name === 'project.save-as' ? getSnapshot(projectRoot) : getSnapshot(projectRoot, 'compare');
      if (!snapshot || snapshot.project.id !== command.session.projectId || snapshot.openInstanceId !== command.session.instanceId) {
        return { ok: false, code: 'STALE_SESSION', message: 'The Main export snapshot is not available for the active Project.' };
      }
      if (snapshot.revision !== command.expectedRevision) {
        return { ok: false, code: 'REVISION_CONFLICT', message: 'The editor revision has not synchronized or changed; query before retrying.' };
      }
      if (command.name === 'project.save-as' && command.sealPackage && (!canSealPackage?.() || snapshot.dirty || busy() ||
          [...jobs.values()].some(row => row.phase === 'copying')))
        return { ok: false, code: 'UNAVAILABLE', message: 'Seal only a saved, idle Project copy.' };
      const target = command.name === 'export.prepare' ? command.target : undefined;
      if ((target?.format === 'png-sequence' && target.options.spriteSheet) ||
        (target?.format === 'sprite-sheet' && !target.options.transparent)) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'Select a consistent image format; sprite sheets require transparent frames.' };
      }
      const job: Job = { id: command.jobId, projectRoot, sessionId: command.session.sessionId, projectId: command.session.projectId, instanceId: command.session.instanceId,
        revision: snapshot.revision, phase: 'preparing', signature: JSON.stringify(command),
        ...(command.name === 'export.prepare' && { startRequested: false }),
        ...(captureProductionExport && command.name === 'export.prepare' && { productionSourceDigest: productionExportSourceDigest(snapshot.project) }) };
      jobs.set(job.id, job);
      for (const [id, older] of jobs) {
        if (jobs.size <= 32) break;
        const { status } = describe(older);
        if (status === 'failed' || status === 'cancelled' || status === 'completed' || status === 'pending') {
          jobs.delete(id);
          if (older.candidate && status !== 'completed') void discard(older, older.candidate);
        }
      }
      if (command.name === 'project.save-as') {
        if (!projectService) {
          jobs.delete(job.id);
          return { ok: false, code: 'UNAVAILABLE', message: 'Native Project copy is unavailable.' };
        }
        job.phase = 'copying';
        const assertOpenInstance = () => {
          const current = getSnapshot(projectRoot);
          if (current?.project.id !== job.projectId || current.openInstanceId !== job.instanceId || current.revision !== job.revision || (command.sealPackage && (current.dirty || busy() || !canSealPackage?.()))) {
            throw new Error('PROJECT_SNAPSHOT_CHANGED');
          }
        };
        job.copySettlement = projectService.saveAsCopy({ projectRoot, parentDirectory: command.parentDirectory, projectName: command.projectName,
          project: snapshot.project, revision: snapshot.revision, openInstanceId: job.instanceId,
          ...(command.handoffNoteIds !== undefined && { handoffNoteIds: command.handoffNoteIds }) }, assertOpenInstance, command.sealPackage ? async (root, project) => {
            const progress = command.sourceOperationId ? await captureProgress!() : undefined;
            if (progress && (progress.operationId !== command.sourceOperationId || progress.originProjectId !== job.projectId ||
                progress.sourceRevision !== job.revision)) throw Error('PRODUCTION_CHECKPOINT_CHANGED');
            const seal = await sealPortableProject(root, project, projectRoot, snapshot.project, job.revision, progress, command.splitManifest, command.recoveryCopy);
            const file = await publishPortableProjectSeal(root, seal);
            job.package = { sha256: seal.sha256, totalBytes: seal.bytes.length, file };
          } : undefined).then((copy) => {
          job.nativeCopy = { projectId: copy.project.id, projectRoot: copy.projectRoot, assetCount: copy.project.assets.length };
          job.phase = 'completed';
        }, (error: unknown) => {
          job.package = undefined;
          job.error = error instanceof Error ? error.message : 'Native Project copy failed.';
          job.phase = 'failed';
        }).finally(changed);
      } else if (ticket) {
        job.ticket = ticket;
        job.admission = ticket.reserve();
        job.prepareSettlement = job.admission.then(async () => {
          if (job.cancelling) {
            job.phase = 'cancelled';
            job.cancelling = false;
          } else await prepare(job, projectRoot, snapshot, command);
          if (!job.launchSettlement && (job.phase === 'failed' || job.phase === 'cancelled'))
            job.checkpoint = recordSettlement(job);
        }, () => { if (jobs.get(job.id) === job) jobs.delete(job.id); }).finally(changed);
      } else job.prepareSettlement = prepare(job, projectRoot, snapshot, command).finally(changed);
      return ok(describe(job));
    },
  };
}
