import { visualContract } from './export-visual-intermediate';
import type { DeliveryAudioWindowEvidence, SeriesArtifactInspection } from '../../shared/series-delivery-response';
import { DELIVERY_REVIEW_RANGE_CAPACITY, DELIVERY_REVIEW_RANGE_PAGE, type DeliveryProvenanceAction, type DeliveryProvenanceResult } from '../../shared/delivery-provenance';
import { equivalentDeliveryRanges, equivalentDeliveryScope, equivalentDecodedDeliveryScope, equivalentDeliveryFrameClocks, equivalentDeliveryAudioFrames, simpleDeliverySoundFrames, freezeDeliveryProvenance, sealedPerformanceRange, locateDeclaredDeliveryReview, locateDeclaredDeliveryRanges, locateDeliveryProvenance } from './delivery-provenance';
import type { DeliveryAudioWindow, SeriesRetarget } from '../../shared/series-delivery-api';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { claimLocalProfileLease } from './local-profile-lease';
import { z } from 'zod';
import { CopyNames, deliveryPicture, proofDeliveryOutput, type DeliveryCopy, type DeliveryFormat, type DeliveryOptions, type DeliveryPurpose } from '../../shared/export-delivery';
import { QueueSubmissionSchema, type QueueAction, type QueueIndex, type QueueItem, type QueueSubmission } from '../../shared/export-queue';
import { type DeliveryProcessor, derivativeExtension } from './delivery-processor';
import { DeliveryError } from './delivery-review';
import type { FFmpegAdapter } from './FFmpegAdapter';
import type { Derivative, Master } from '../../shared/export-review';
import { deliveryMedia } from './delivery-media';
import { readDeliveryIdentity, sameTargetIdentity, assertFrozenOutputUnchanged, type FrozenExportInput, type TrackedProjectSnapshot } from './ExportPreparationService';
import { QueuePreparationError, type ExportQueueStore } from './ExportQueueStore';
import type { ExportService } from './ExportService';
import { withPresentationViewport } from '../../shared/export-output-profile';
import { resolveExportScope } from '../../shared/export-types';
import { summarizeExportDeliveryTiming } from '../../shared/export-production-check';
import { editorialSequence } from '../../domain/selectors/editorialClock';

type Store = Pick<ExportQueueStore, 'load' | 'save' | 'batchReader' | 'freeze' | 'retain' | 'acquire' | 'release'>
  & Partial<Pick<ExportQueueStore, 'retarget' | 'candidate' | 'saveDeliveryProvenance' | 'readDeliveryProvenance' | 'removeDeliveryProvenance' | 'locateDeliveryRehearsal'>>;
type Exporter = Pick<ExportService, 'getJob' | 'getActiveJobId' | 'startFormalExport' | 'startPngSequenceExport' |
  'interruptIdle' | 'cancelJob'> & Partial<Pick<ExportService, 'renderSeriesAudio'>>;
type Batch = { media: ReturnType<Store['batchReader']>; pending: Promise<void>;
  dialogueSilence?: FrozenExportInput['candidate']['dialogueSilence'] };
type Current = { id: string; nativeId?: string; stop?: boolean; yielded?: boolean; work?: AbortController; publishing?: boolean };
const find = (index: QueueIndex, id: string) => index.items.find(i => i.jobId === id);
function needsVisualChoice(item: QueueItem) {
  return item.snapshotId && !item.series?.audioStem && !item.work && item.visualContract !== visualContract();
}

const finished = (item: QueueItem) => item.state === 'completed' || item.state === 'cancelled';

export async function claimQueueProfile(profile: string) {
  const release = await claimLocalProfileLease('queue', profile.toLowerCase());
  return () => { void release(); };
}

/** Only the explicitly launched episode worker may admit a saved delivery
 * without an editor. The ordinary startup/close and capture holds remain. */
export function exportQueueForegroundBlocked({ editorAvailable, episodeWorker, captureActive, quitting }: {
  editorAvailable: boolean; episodeWorker: boolean; captureActive: boolean; quitting: boolean;
}) {
  return quitting || captureActive || (!editorAvailable && !episodeWorker);
}

export class QueueCommandError extends Error {}

function failure(error: unknown) {
  if (error instanceof DeliveryError) return { reason: error.message, attention: true };
  if (error instanceof QueuePreparationError) return { reason: error.message, attention: true };
  for (let e = error; e instanceof Error; e = e.cause) {
    if (/OUTPUT_TARGET_CHANGED|output target already exists/u.test(e.message)) return { reason: 'OUTPUT_TARGET_CHANGED', attention: true };
    if (e.message === 'DELIVERY_LAYER_CHANGED' || /ACTOR_CROP_NONEMPTY/u.test(e.message)) return { reason: e.message === 'DELIVERY_LAYER_CHANGED' ? e.message : 'ACTOR_CROP_NONEMPTY', attention: true };
    if (/FROZEN_MEDIA_|QUEUE_.*MISMATCH/u.test(e.message)) return { reason: 'FROZEN_INPUT_UNAVAILABLE', attention: true };
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOSPC') return { reason: 'DISK_FULL', attention: true };
    if (code && ['EBUSY', 'EAGAIN', 'EMFILE', 'ETIMEDOUT'].includes(code)) return { reason: code, retry: true };
    if (e instanceof z.ZodError) return { reason: 'SNAPSHOT_INCOMPATIBLE', attention: true };
  }
  return { reason: 'EXPORT_FAILED' };
}

/** A single worker owns the formal renderer. Only small state changes are
 * serialized. Media preparation and encoding never hold the control lock. */
function mediaFingerprint(manifest: FrozenExportInput['candidate']['mediaManifest']) {
  return createHash('sha256').update(JSON.stringify(manifest.map(row => [row.assetId, row.sha256])
    .sort((a, b) => a[0]!.localeCompare(b[0]!)))).digest('hex');
}

// Urgency substitutes at the next slot already belonging to that batch. It
// does not move the ordinary queue or jump an unrelated item at its head.
function sameSeriesBatch(a: QueueItem, b: QueueItem) {
  return Boolean(a.series && b.series && a.series.batchId === b.series.batchId &&
    a.series.requestFingerprint === b.series.requestFingerprint);
}

function nextQueueItem(index: QueueIndex) {
  const waiting = index.items.filter(item => item.state === 'queued' || item.state === 'preparing');
  const head = waiting[0];
  if (!head) return undefined;
  const urgent = waiting.find(item => item.state === 'queued' && item.snapshotId && item.seriesUrgentNext &&
    sameSeriesBatch(head, item));
  if (urgent || head.state === 'queued') return urgent || head;
  // A missing/slow input may prepare independently of the media worker. Do
  // not idle the latter when an adjacent episode from the same batch is frozen.
  // Never cross an unrelated queue slot without an explicit urgency reservation.
  for (const candidate of waiting.slice(1)) {
    if (!sameSeriesBatch(head, candidate)) break;
    if (candidate.state === 'queued' && candidate.snapshotId) return candidate;
  }
  return undefined;
}

function canYieldTo(index: QueueIndex, active: QueueItem, urgent: QueueItem) {
  if (active.state !== 'running' || urgent.state !== 'queued' || !urgent.seriesUrgentNext ||
      !sameSeriesBatch(active, urgent)) return false;
  const candidateOrder = { ...index, items: index.items.map(item => item === active ? { ...item, state: 'queued' as const } : item) };
  return nextQueueItem(candidateOrder)?.jobId === urgent.jobId;
}

export class ExportQueue {
  canCollectStructures(projectId: string): boolean {
    return !this.stopped && !this.storageError && !this.freezing.size &&
      !this.index.items.some(item => item.projectId === projectId &&
        (!finished(item) || (item.snapshotId && !item.released)));
  }

  private index: QueueIndex = { version: 1, resumeOnStartup: false, paused: false, items: [] };
  private current?: Current;
  private readonly freezing = new Map<string, AbortController>();
  private pending = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private storageError = false;
  private audioInspectionBusy = false;

  constructor(private readonly store: Store, private readonly exporter: Exporter,
    private readonly foregroundBusy: () => boolean = () => false,
    private readonly onCompleted?: (output: string) => void,
    private readonly onPriority?: () => void,
    private readonly processDelivery?: DeliveryProcessor,
    private readonly inspectAudioWindow?: (input: string, window: DeliveryAudioWindow) => Promise<DeliveryAudioWindowEvidence>,
    private readonly readReviewMedia?: FFmpegAdapter['readDeliveryReviewMedia'],
    private readonly onForegroundActivity?: (active: boolean) => void) {}

  async open() {
    const index = await this.store.load();
    let changed = false;
    for (const item of index.items) {
      const unfinished = item.retargets?.find(row => row.state === 'applying');
      if (unfinished) {
        const restored = item.snapshotId && unfinished.sourceMode === 'frozen' && this.store.candidate
          ? await this.store.candidate(item.snapshotId, item.jobId).catch(() => undefined) : undefined;
        if (restored && path.normalize(restored.outputIntent.targetPath) === path.normalize(unfinished.requestedPath)) {
          unfinished.state = 'applied'; item.outputPath = restored.outputIntent.targetPath; item.state = 'queued'; delete item.reason;
        } else { unfinished.state = 'failed'; unfinished.message = 'RETARGET_INTERRUPTED'; item.state = 'attention'; item.reason = 'RETARGET_INTERRUPTED'; }
        changed = true;
      }
      if (item.state === 'running') {
        item.hasStarted = true;
        item.state = 'queued';
        item.reason = 'INTERRUPTED';
        changed = true;
      } else if (item.state === 'preparing') {
        item.state = 'attention';
        item.reason = 'SUBMIT_AGAIN';
        changed = true;
      }
      if (!finished(item) && needsVisualChoice(item)) {
        item.state = 'attention';
        item.reason = 'VISUAL_ENGINE_CHANGED';
        changed = true;
      }
    }
    if (!index.resumeOnStartup && index.items.some(item => item.state === 'queued')) {
      index.paused = true;
      changed = true;
    }
    if (changed) await this.store.save(index);
    this.index = index;
    for (const item of index.items) if (finished(item) && item.snapshotId) await this.release(item.jobId);
    this.wake();
  }

  private change<T>(fn: (draft: QueueIndex) => T, guard?: () => Promise<void>) {
    const next = this.pending.then(async () => {
      const draft = structuredClone(this.index);
      const result = fn(draft);
      await guard?.();
      try { await this.store.save(draft); }
      catch (error) { this.storageError = true; throw error; }
      if (guard) {
        try { await guard(); }
        catch (error) {
          // A changed external file must not publish a stale receipt. Keep
          // this rollback inside the same serialization boundary.
          try { await this.store.save(this.index); }
          catch (rollbackError) { this.storageError = true; throw rollbackError; }
          throw error;
        }
      }
      this.storageError = false;
      this.index = draft;
      return result;
    });
    this.pending = next.then(() => undefined, () => undefined);
    return next;
  }

  private receipt(item: QueueItem) {
    const active = this.current?.id === item.jobId && this.current.nativeId;
    const live = active && this.exporter.getJob(active);
    const { signature, sourceIdentity, work, deliveryRangeReview, visualContract, ...result } = item;
    void visualContract;
    void work;
    void deliveryRangeReview;
    void signature;
    return { ...result, ...(sourceIdentity && item.media && { canReview: true }),
      ...(item.state === 'running' && this.current?.id === item.jobId && this.current.publishing && { phase: 'committing' as const }),
      ...(live && item.state === 'running' && { phase: live.phase,
      totalFrames: live.totalFrames, completedFrames: live.completedFrames }) };
  }

  async inspectSeriesArtifact(jobId: string, window?: DeliveryAudioWindow): Promise<SeriesArtifactInspection> {
    await this.pending;
    const item = find(this.index, jobId);
    if (!item?.series) throw new QueueCommandError('UNKNOWN_JOB');
    const common = { jobId, state: item.state, outputPath: item.outputPath, series: item.series, ...(window && { attempts: item.attempts }) };
    const unknown = (reason: NonNullable<DeliveryAudioWindowEvidence['reason']>) => window
      ? { audioWindow: { ...window, thresholdDbfs: -50 as const, status: 'unknown' as const, reason } } : {};
    if (item.state !== 'completed') return { ...common, verification: 'not-completed', ...unknown('not-verified') };
    if (!item.sourceIdentity || (item.series.audioStem ? !item.stemMedia : !item.media))
      return { ...common, verification: 'no-media-evidence', ...unknown('not-verified') };
    const observed = await readDeliveryIdentity(item.outputPath).catch(() => null);
    if (!sameTargetIdentity(item.sourceIdentity, observed))
      return { ...common, verification: 'changed-or-unavailable', ...unknown('not-verified') };
    const verified = { ...common, verification: 'verified' as const, ...(item.series.audioStem ? { stemMedia: item.stemMedia } : { media: item.media }) };
    if (!window) return verified;
    // Only ordinary native film artifacts with a recorded duration. Stems
    // have a distinct clock/origin, so don't pretend a film window covers them.
    if (!item.media || item.series.audioStem) return { ...verified, ...unknown('unavailable') };
    if (window.endMs > item.media.durationMs) return { ...verified, ...unknown('outside-output') };
    if (!item.media.audio) return { ...verified, audioWindow: { ...window, thresholdDbfs: -50, status: 'no-track' } };
    if (!this.inspectAudioWindow || this.audioInspectionBusy) return { ...verified, ...unknown('unavailable') };
    this.audioInspectionBusy = true;
    let result: DeliveryAudioWindowEvidence | undefined;
    try { result = await this.inspectAudioWindow(item.sourceIdentity.canonicalPath, window); }
    catch { /* unavailable is not evidence of silence */ }
    finally { this.audioInspectionBusy = false; }
    await this.pending;
    const current = find(this.index, jobId);
    const after = await readDeliveryIdentity(item.outputPath).catch(() => null);
    if (!current || current.state !== item.state || current.outputPath !== item.outputPath ||
        current.attempts !== item.attempts || !sameTargetIdentity(item.sourceIdentity, current.sourceIdentity ?? null) ||
        !sameTargetIdentity(item.sourceIdentity, after))
      return { ...common, verification: 'changed-or-unavailable', ...unknown('not-verified') };
    return { ...verified, ...(result ? { audioWindow: result } : unknown('unavailable')) };
  }

  async derive(request: Derivative) {
    if (!this.processDelivery || this.stopped) throw new QueueCommandError('QUEUE_UNAVAILABLE');
    const { sourceJobId, jobId, target, outputPath } = request;
    const ext = derivativeExtension(target);
    if (ext ? !outputPath || !path.isAbsolute(outputPath) || path.extname(outputPath).toLowerCase() !== ext : outputPath !== undefined) {
      throw new QueueCommandError('INVALID_OUTPUT');
    }
    const signature = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const result = await this.change(index => {
      const existing = find(index, jobId);
      if (existing) {
        if (existing.signature !== signature) throw new QueueCommandError('JOB_ID_CONFLICT');
        return existing;
      }
      const master = (id: string): Master => {
        const source = find(index, id);
        if (source?.state !== 'completed' || !source.media || !source.sourceIdentity) throw new QueueCommandError('MASTER_REQUIRED');
        return { jobId: source.jobId, media: source.media, identity: source.sourceIdentity };
      };
      const source = master(sourceJobId);
      const previous = target.kind === 'compare' ? master(target.previousJobId) : undefined;
      const { projectId, projectName, revision, dirty } = find(index, sourceJobId)!;
      const entry: QueueItem = { jobId, signature, projectId, projectName, revision, dirty, sourceJobId, attempts: 0, hasStarted: false,
        capturedAt: new Date().toISOString(), state: 'queued', format: target.kind,
        work: { master: source, previous, target }, outputPath: outputPath ?? source.identity.canonicalPath };
      index.items.push(entry);
      return entry;
    });
    this.wake();
    return this.receipt(result);
  }

  private deliverySpec(candidate: FrozenExportInput['candidate']): NonNullable<QueueItem['deliverySpec']> {
    return { scope: candidate.scope ?? (candidate.pngSequence ? { kind: 'shot', shotId: candidate.pngSequence.shotId } : { kind: 'project' }),
      renderSettings: candidate.renderSettings,
      cameraMode: candidate.cameraMode, ...(candidate.presentationId && { presentationId: candidate.presentationId }),
      ...(candidate.pngSequence && { pngSequence: candidate.pngSequence }),
      ...(candidate.composition && { composition: candidate.composition }),
      ...(candidate.audioBus && { audioBus: candidate.audioBus }),
      ...(candidate.mutedRoles?.length && { mutedRoles: candidate.mutedRoles }),
      mediaFiles: candidate.mediaManifest.length };
  }

  // Jobs identify different frozen editions, not interchangeable file names.
  private assertSeparateOutput(index: QueueIndex, jobId: string, targetPath: string, purpose?: DeliveryPurpose) {
    // Explicit editions remain distinct; preserve the earlier deliberate
    // overwrite/retry contract for unlabelled native jobs.
    const key = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (index.items.some(row => (purpose || row.purpose) && row.jobId !== jobId && row.state !== 'cancelled' && key(row.outputPath) === key(targetPath)))
      throw new QueueCommandError('OUTPUT_TARGET_CHANGED');
  }

  async accept(source: FrozenExportInput, edition?: DeliveryOptions, copies?: DeliveryCopy[], portraitProfileId?: string, formats?: DeliveryFormat[], purpose?: DeliveryPurpose) {
    purpose ??= copies?.length ? 'delivery' : undefined;
    const mutedRoles = [...new Set([...source.candidate.mutedRoles ?? [], ...edition?.mutedRoles ?? []])];
    const input = edition ? { ...source, candidate: { ...source.candidate,
      project: deliveryPicture(source.candidate.project, edition), ...(mutedRoles.length ? { mutedRoles } : {}) } } : source;
    if (this.stopped) throw new QueueCommandError('QUEUE_STOPPED');
    const { snapshotId, attemptId: jobId, outputIntent, renderSettings, pngSequence, revision, capturedAt,
      project, dirtyAtCapture: dirty } = input.candidate;
    const format = pngSequence ? pngSequence.spriteSheet ? 'sprite-sheet' : 'png-sequence'
      : 'format' in renderSettings ? renderSettings.format : 'mp4';
    const additions: QueueSubmission[] = [];
    if (portraitProfileId) {
      if (outputIntent.targetIdentity || outputIntent.overwriteApproved) throw new QueueCommandError('OUTPUT_TARGET_CHANGED');
      const scope = input.candidate.scope;
      const portrait = scope?.kind === 'sequence' && editorialSequence(project, scope.sequenceId)?.presentations?.find(row => row.id === portraitProfileId);
      // Start from the raw shared cut, not from a dressed or length-shifted profile.
      // Only picture layout changes; no other source dependencies can be added.
      if (!portrait || edition || copies?.length || input.candidate.presentationId || pngSequence || format !== 'mp4' ||
          !('fit' in renderSettings) || renderSettings.width <= renderSettings.height || portrait.width >= portrait.height ||
          portrait.introShotId || portrait.outroShotId || portrait.watermark || portrait.grade ||
          portrait.centerX !== undefined || portrait.centerY !== undefined) throw new QueueCommandError('INVALID_FORMAT');
      const { width, height, fit, fps, audio, transparent, background, cropPosition, quality, videoBitrateKbps } = renderSettings;
      const { dir, name } = path.parse(outputIntent.targetPath);
      additions.push({ jobId: randomUUID(), outputPath: path.join(dir, name + '-竖版.mp4'),
        target: { format: 'mp4', scope: { ...scope, profileId: portrait.id }, output: withPresentationViewport({
          width, height, fit, fps, audio, transparent, background, cropPosition, quality, videoBitrateKbps }, portrait) },
        cameraMode: input.candidate.cameraMode, purpose });
    }
    if (formats?.length) {
      if (pngSequence || format !== 'mp4' || !('fit' in renderSettings) || input.candidate.presentationId ||
          input.candidate.composition || input.candidate.actorDelivery) throw new QueueCommandError('INVALID_FORMAT');
      const scope = input.candidate.scope ?? { kind: 'project' };
      const firstShot = resolveExportScope(project, scope).shots[0];
      if (!firstShot) throw new QueueCommandError('INVALID_FORMAT');
      const { width, height, fit, fps, background, cropPosition, quality } = renderSettings;
      const output = { width, height, fit, fps, background, cropPosition, quality, audio: false, transparent: false };
      const { dir, name } = path.parse(outputIntent.targetPath);
      for (const target of new Set(formats)) {
        const suffix = target === 'gif' ? '.gif' : '-PNG';
        additions.push({ jobId: randomUUID(), outputPath: path.join(dir, name + suffix),
          target: target === 'gif' ? { format: 'gif', scope, output: { ...output, fps: fps > 30 ? 30 : fps } } :
            { format: 'png-sequence', scope, options: { shotId: firstShot.id, transparent: false }, output },
          cameraMode: input.candidate.cameraMode, purpose });
      }
    }
    if (copies?.length) {
      if (pngSequence || !('fit' in renderSettings) || format !== 'mp4') throw new QueueCommandError('INVALID_FORMAT');
      const { width, height, fit, fps, audio, transparent, background, cropPosition, quality, videoBitrateKbps } = renderSettings;
      const { dir, name } = path.parse(outputIntent.targetPath);
      for (const cut of new Set(copies)) {
        const config = { width, height, fit, fps, audio, transparent, background, cropPosition, quality, videoBitrateKbps };
        const output = cut === 'proof' ? proofDeliveryOutput(config) : config;
        additions.push({ jobId: randomUUID(), outputPath: path.join(dir, name + '-' + CopyNames[cut] + '.mp4'),
          target: { format: 'mp4', scope: input.candidate.scope ?? { kind: 'project' },
            output },
          cameraMode: input.candidate.cameraMode, purpose: cut === 'proof' ? 'review' : purpose, edition: {
            ...(cut === 'clean' ? { hideSubtitles: true } : {}),
            mutedRoles: cut === 'unvoiced' ? [...new Set([...mutedRoles, 'dialogue' as const])] : mutedRoles,
          } });
      }
    }
    await this.store.retain(input);
    try {
      const item = await this.change(index => {
        if (find(index, jobId)) throw new QueueCommandError('JOB_ID_CONFLICT');
        this.assertSeparateOutput(index, jobId, outputIntent.targetPath, purpose);
        const entry: QueueItem = { jobId, snapshotId, projectId: project.id, projectName: project.name, dirty,
          signature: createHash('sha256').update(snapshotId).digest('hex'), revision, capturedAt, format,
          submittedAt: input.candidate.preparationTiming?.submittedAt ?? new Date().toISOString(),
          outputPath: outputIntent.targetPath, ...(purpose && { purpose }), deliverySpec: this.deliverySpec(input.candidate), attempts: 0, hasStarted: false, state: 'queued' };
        entry.visualContract = visualContract();
        index.items.push(entry);
        return entry;
      });
      this.wake();
      if (additions.length) {
        const result = await this.submitMany(input.candidate.projectRoot, { project, revision, dirty,
          openInstanceId: input.candidate.openInstanceId }, additions, input);
        if (result.deliveries.some(entry => !entry.ok)) throw new QueueCommandError('COPIES_INCOMPLETE');
      }
      return this.receipt(item);
    } catch (error) {
      if (find(this.index, jobId)?.snapshotId !== snapshotId) await this.store.release(snapshotId, jobId);
      throw error;
    }
  }

  async submitMany(root: string, snapshot: TrackedProjectSnapshot, requests: QueueSubmission[], source?: FrozenExportInput, silence?: FrozenExportInput['candidate']['dialogueSilence']) {
    const deliveries = [];
    const batch = { media: this.store.batchReader(source), pending: Promise.resolve(), dialogueSilence: source?.candidate.dialogueSilence ?? silence };
    for (const request of requests) {
      try {
        const data = await this.submit(root, snapshot, request, batch);
        deliveries.push({ ok: true as const, jobId: request.jobId, data });
      } catch (error) {
        deliveries.push({ ok: false as const, jobId: request.jobId,
          reason: error instanceof QueueCommandError ? error.message : 'QUEUE_STORAGE_UNAVAILABLE' });
      }
    }
    // Editor copies still read the original preflight. Finish freezing before releasing it.
    if (source) await batch.pending;
    return { deliveries };
  }

  /** Only the explicitly confirmed, same-source supplemental request may
   * freeze a known failed preparation again. Ordinary submission is idempotent. */
  async recoverRedelivery(root: string, snapshot: TrackedProjectSnapshot, request: QueueSubmission) {
    return this.submit(root, snapshot, request, undefined, true);
  }

  /** Capturing a snapshot does not reserve the renderer. A preparing receipt
   * is never proof of a durable, runnable task. */
  async submit(root: string, snapshot: TrackedProjectSnapshot, request: QueueSubmission,
    batch?: Batch, recover = false) {
    if (this.stopped) throw new QueueCommandError('QUEUE_STOPPED');
    const { jobId, target } = request;
    const signature = createHash('sha256').update(JSON.stringify([root, snapshot.project.id, snapshot.openInstanceId,
      snapshot.revision, QueueSubmissionSchema.parse(request)])).digest('hex');
    const controller = new AbortController();
    const { item, created } = await this.change(draft => {
      const previous = find(draft, jobId);
      if (previous) {
        if (previous.signature !== signature) throw new QueueCommandError('JOB_ID_CONFLICT');
        if (!recover) return { item: previous, created: false };
        if (!request.series?.redeliveryOf || previous.state !== 'attention' || previous.hasStarted !== false ||
            previous.snapshotId || previous.work || previous.sourceIdentity || previous.media || previous.completedAt ||
            previous.attempts !== 0 || previous.released ||
            !previous.reason || previous.reason === 'SUBMIT_AGAIN' || previous.retargets?.length ||
            this.freezing.has(jobId) || this.current?.id === jobId)
          throw new QueueCommandError('REDELIVERY_PREPARATION_NOT_RECOVERABLE');
      } else if (recover) throw new QueueCommandError('UNKNOWN_JOB');
      if (request.series && draft.items.some(item => item.series?.batchId === request.series!.batchId &&
        item.series.requestFingerprint !== request.series!.requestFingerprint))
        throw new QueueCommandError('JOB_ID_CONFLICT');
      if (request.series?.redeliveryOf) {
        const original = find(draft, request.series.redeliveryOf);
        if (!original?.series || original.state !== 'completed' || original.projectId !== snapshot.project.id ||
            original.series.batchId !== request.series.batchId || !original.series.mediaFingerprint ||
            original.series.mediaFingerprint !== request.series.mediaFingerprint ||
            original.series.sourceSignature !== request.series.sourceSignature ||
            draft.items.some(item => item.jobId !== jobId && (item.series?.redeliveryOf === original.jobId ||
              (process.platform === 'win32' ? path.resolve(item.outputPath).toLowerCase() === path.resolve(request.outputPath).toLowerCase()
                : path.resolve(item.outputPath) === path.resolve(request.outputPath)))))
          throw new QueueCommandError('JOB_ID_CONFLICT');
      }
      if (previous) {
        previous.preparationFailures = [...(previous.preparationFailures ?? []),
          { reason: previous.reason!, recoveredAt: new Date().toISOString() }];
        previous.state = 'preparing';
        delete previous.reason;
        return { item: previous, created: true };
      }
      this.assertSeparateOutput(draft, jobId, request.outputPath, request.purpose);
      const item: QueueItem = { jobId, signature, ...(request.purpose && { purpose: request.purpose }), state: 'preparing', attempts: 0, hasStarted: false,
        projectId: snapshot.project.id, projectName: snapshot.project.name, revision: snapshot.revision,
        dirty: snapshot.dirty, capturedAt: new Date().toISOString(), submittedAt: new Date().toISOString(), outputPath: request.outputPath, format: request.series?.audioStem ? 'wav' : target.format,
        ...(request.series ? { series: request.series } : {}), ...(request.actorDelivery ? { actorDelivery: request.actorDelivery, actorProjectRoot: root, actorOutput: request.target.output } : {}) };
      draft.items.push(item);
      return { item, created: true };
    });
    if (created) {
      this.freezing.set(jobId, controller);
      // Sequence copying inside one batch, without blocking the next command or renderer.
      const task = (batch?.pending ?? Promise.resolve()).then(() =>
        this.prepare(root, snapshot, request, controller, batch)).catch(() => { this.storageError = true; });
      if (batch) batch.pending = task;
    }
    return this.receipt(item);
  }

  private async prepare(root: string, snapshot: TrackedProjectSnapshot, request: QueueSubmission, controller: AbortController,
    batch?: Batch) {
    const id = request.jobId;
    try {
      controller.signal.throwIfAborted();
      const candidate = await this.store.freeze(root, snapshot, request, controller.signal, batch?.media, batch?.dialogueSilence);
      if (request.series?.redeliveryOf && mediaFingerprint(candidate.mediaManifest) !== request.series.mediaFingerprint) {
        await this.store.release(candidate.snapshotId, id);
        throw new Error('FROZEN_MEDIA_REDELIVERY_MISMATCH');
      }
      const retained = await this.change(index => {
        const item = find(index, id);
        if (!item || item.state === 'cancelled') return false;
        item.state = request.startPaused ? 'paused' : 'queued';
        if (!item.series?.audioStem) this.assertSeparateOutput(index, id, candidate.outputIntent.targetPath, item.purpose);
        item.snapshotId = candidate.snapshotId;
        item.deliverySpec = this.deliverySpec(candidate);
        if (!item.series?.audioStem) item.visualContract = visualContract();
        item.capturedAt = candidate.capturedAt;
        if (!item.series?.audioStem) item.outputPath = candidate.outputIntent.targetPath;
        if (item.series) item.series.mediaFingerprint = mediaFingerprint(candidate.mediaManifest);
        return true;
      }).catch(async error => {
        await this.store.release(candidate.snapshotId, id).catch(() => undefined);
        throw error;
      });
      if (!retained) await this.store.release(candidate.snapshotId, id);
    } catch (error) {
      if (controller.signal.aborted || this.stopped) return;
      const { reason } = failure(error);
      await this.change(index => {
        const item = find(index, id);
        if (!item || finished(item)) return;
        item.state = 'attention';
        item.reason = reason === 'EXPORT_FAILED' ? 'PREPARATION_FAILED' : reason;
        if (item.actorDelivery && error instanceof QueuePreparationError && error.issue) item.actorPreparationIssue = error.issue;
      });
    } finally {
      this.freezing.delete(id);
      this.wake();
    }
  }

  async retarget(request: SeriesRetarget, renewed?: { root: string; snapshot: TrackedProjectSnapshot; submission: QueueSubmission }) {
    if (this.stopped || !path.isAbsolute(request.outputPath)) throw new QueueCommandError('INVALID_OUTPUT');
    const { jobId, operationId } = request, fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const { item, start } = await this.change(index => {
      const item = find(index, jobId);
      if (!item || !item.series) throw new QueueCommandError('UNKNOWN_SERIES_JOB');
      const prior = item.retargets?.find(row => row.operationId === operationId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new QueueCommandError('RETARGET_ID_CONFLICT');
        return { item, start: false };
      }
      if (item.retargets?.some(row => row.state === 'applying') || this.freezing.has(jobId) || this.current?.id === jobId ||
        !['attention', 'failed', 'paused'].includes(item.state)) throw new QueueCommandError('NOT_READY_TO_RETARGET');
      if (index.items.some(other => other.jobId !== jobId && other.state !== 'cancelled' &&
        path.normalize(other.outputPath).toLocaleLowerCase() === path.normalize(request.outputPath).toLocaleLowerCase()))
        throw new QueueCommandError('OUTPUT_TARGET_ALREADY_QUEUED');
      if (request.mode === 'frozen' && (!item.snapshotId || !this.store.retarget))
        throw new QueueCommandError('FROZEN_INPUT_UNAVAILABLE_REPREPARE');
      if (request.mode === 'reprepare' && item.series.redeliveryOf) throw new QueueCommandError('FROZEN_INPUT_UNAVAILABLE');
      if (request.mode === 'reprepare' && !renewed) throw new QueueCommandError('EXPLICIT_SOURCE_VERSION_REQUIRED');
      if ((item.retargets?.length ?? 0) >= 32) throw new QueueCommandError('RETARGET_LIMIT');
      const log = { operationId, fingerprint, requestedPath: request.outputPath, sourceMode: request.mode, state: 'applying' as const,
        sourceUpdatedAt: renewed?.submission.series?.sourceUpdatedAt ?? item.series.sourceUpdatedAt };
      item.retargets = [...(item.retargets ?? []), log];
      item.state = 'attention';
      return { item, start: true };
    });
    if (!start) return this.receipt(item);
    let prepared: Awaited<ReturnType<ExportQueueStore['retarget']>> | undefined;
    try {
      prepared = renewed ? await this.store.freeze(renewed.root, renewed.snapshot, renewed.submission, new AbortController().signal) :
        await this.store.retarget!(item.snapshotId!, jobId, request.outputPath);
      const next = await this.change(index => {
        const current = find(index, jobId)!;
        const log = current.retargets!.find(row => row.operationId === operationId)!;
        if (current.state === 'cancelled') { log.state = 'failed'; log.message = 'CANCELLED'; return current; }
        log.state = 'applied';
        current.outputPath = prepared!.outputIntent.targetPath;
        current.snapshotId = prepared!.snapshotId;
        current.attempts = 0;
        current.revision = prepared!.revision;
        current.projectName = prepared!.projectName;
        current.capturedAt = prepared!.capturedAt;
        current.dirty = prepared!.dirtyAtCapture;
        current.deliverySpec = this.deliverySpec(prepared!);
        if (renewed && !current.series?.audioStem) current.visualContract = visualContract();
        if (renewed?.submission.series) current.series = { ...renewed.submission.series,
          mediaFingerprint: mediaFingerprint(prepared!.mediaManifest) };
        if (needsVisualChoice(current)) {
          current.state = 'attention';
          current.reason = 'VISUAL_ENGINE_CHANGED';
        } else {
          current.state = 'queued';
          delete current.reason;
        }
        return current;
      });
      if (next.state === 'cancelled') await this.store.release(prepared.snapshotId, jobId);
      if (item.snapshotId && item.snapshotId !== prepared.snapshotId) await this.store.release(item.snapshotId, jobId).catch(() => undefined);
      this.wake();
      return this.receipt(next);
    } catch (error) {
      if (renewed && prepared && prepared.snapshotId !== item.snapshotId) await this.store.release(prepared.snapshotId, jobId).catch(() => undefined);
      const why = failure(error).reason;
      const next = await this.change(index => {
        const current = find(index, jobId)!;
        const log = current.retargets!.find(row => row.operationId === operationId)!;
        log.state = 'failed'; log.message = error instanceof Error ? error.message.slice(0, 500) : why;
        if (current.state !== 'cancelled') { current.state = 'attention'; current.reason = why; }
        return current;
      });
      return this.receipt(next);
    }
  }

  private async samePublishedBytes(a: QueueItem, b: QueueItem): Promise<boolean> {
    if (!a.sourceIdentity || !b.sourceIdentity) return false;
    const current = async (item: QueueItem) =>
      sameTargetIdentity(item.sourceIdentity!, await readDeliveryIdentity(item.outputPath).catch(() => null));
    const digest = async (file: string) => {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest('hex');
    };
    try {
      if (!(await current(a)) || !(await current(b))) return false;
      const [first, second] = await Promise.all([digest(a.outputPath), digest(b.outputPath)]);
      return first === second && await current(a) && await current(b);
    } catch { return false; }
  }

  async performanceDeliveryEvidence(jobId: string, root: string, project: unknown,
    range: { shotId: string; startMs: number; endMs: number }) {
    await this.pending;
    const item = find(this.index, jobId);
    if (!item || item.state !== 'completed' || !item.sourceIdentity || !item.media || !this.store.readDeliveryProvenance) return undefined;
    const archive = await this.store.readDeliveryProvenance(jobId).catch(() => undefined);
    if (!archive || archive.projectRoot !== root || archive.projectId !== item.projectId ||
        archive.revision !== item.revision || archive.capturedAt !== item.capturedAt) return undefined;
    const proof = sealedPerformanceRange(archive, project, range, item.media.frames);
    if (!proof) return undefined;
    const observed = await readDeliveryIdentity(item.outputPath).catch(() => null);
    const current = find(this.index, jobId);
    if (!sameTargetIdentity(item.sourceIdentity, observed) || current?.state !== 'completed' ||
        !sameTargetIdentity(item.sourceIdentity, current.sourceIdentity ?? null)) return undefined;
    return proof;
  }

  async provenance({ jobId, timeMs, reviewPoints, reviewRanges, includeStoredReviewRanges, expectedReviewRangeVersion, reviewRangePatch, reviewRangeOffset, inheritReviewFromJobId }: DeliveryProvenanceAction): Promise<DeliveryProvenanceResult> {
    await this.pending;
    const item = find(this.index, jobId);
    if (!item) throw new QueueCommandError('UNKNOWN_JOB');
    if (item.state !== 'completed' || !item.sourceIdentity || !this.store.readDeliveryProvenance) {
      return { status: 'unknown', jobId, reason: 'NO_FROZEN_TRACE' };
    }
    const archive = await this.store.readDeliveryProvenance(jobId).catch(() => undefined);
    if (!archive || archive.projectId !== item.projectId || archive.revision !== item.revision || archive.capturedAt !== item.capturedAt) {
      return { status: 'unknown', jobId, reason: 'NO_FROZEN_TRACE' };
    }
    const result = locateDeliveryProvenance(archive, timeMs);
    if (result.status === 'frozen') result.picture = await Promise.all(result.picture.map(async ({ rehearsalDraftId, ...source }) => ({
      ...source,
      ...(rehearsalDraftId && await this.store.locateDeliveryRehearsal?.(archive, source.shotId, rehearsalDraftId)
        ? { rehearsalDraftId } : {}),
    })));
    if (result.status === 'frozen' && reviewPoints)
      result.reviewCoverage = locateDeclaredDeliveryReview(archive, reviewPoints, item.media);
    if (reviewRangePatch && (reviewRanges || expectedReviewRangeVersion === undefined))
      throw new QueueCommandError('INVALID_REVIEW_RANGE');
    if (inheritReviewFromJobId && (inheritReviewFromJobId === jobId || reviewRanges || reviewRangePatch || expectedReviewRangeVersion === undefined))
      throw new QueueCommandError('INVALID_REVIEW_RANGE');
    const stored = item.deliveryRangeReview?.declarations ?? [];
    let declarations = reviewRanges ?? stored;
    let inheritedSource: QueueItem | undefined;
    if (inheritReviewFromJobId && result.status === 'frozen') {
      const previous = find(this.index, inheritReviewFromJobId);
      const sourceArchive = previous && await this.store.readDeliveryProvenance(inheritReviewFromJobId).catch(() => undefined);
      const affected = archive.picture.map(({ occurrenceId, index }) => ({ occurrenceId, index }));
      result.reviewInheritance = { sourceJobId: inheritReviewFromJobId, status: 'source-unavailable', affected };
      if (previous?.state === 'completed' && previous.sourceIdentity && previous.deliveryRangeReview && sourceArchive &&
          sourceArchive.projectId === previous.projectId && sourceArchive.revision === previous.revision &&
          sourceArchive.capturedAt === previous.capturedAt) {
        result.reviewInheritance.status = 'not-equivalent';
        result.reviewInheritance.reason = 'scope-or-media-not-equivalent';
        // Only compare full file bytes on explicit inheritance, and only after
        // exact frozen scope, probe and file-size checks. No export hot-path hash.
        if (equivalentDeliveryScope(sourceArchive, archive) && JSON.stringify(previous.media) === JSON.stringify(item.media) &&
            previous.sourceIdentity.sizeBytes === item.sourceIdentity.sizeBytes &&
            await this.samePublishedBytes(previous, item)) {
          const known = new Set(stored.map(row => JSON.stringify(row)));
          declarations = [...stored, ...previous.deliveryRangeReview.declarations.filter(row => {
            const key = JSON.stringify(row);
            if (known.has(key)) return false;
            known.add(key); return true;
          })];
          inheritedSource = previous;
          result.reviewInheritance = { sourceJobId: inheritReviewFromJobId, status: 'inherited', affected: [] };
        }
        else if (this.readReviewMedia && previous.format === 'mp4' && item.format === 'mp4' && previous.media && item.media &&
            previous.media.width === item.media.width && previous.media.height === item.media.height &&
            previous.media.frames === item.media.frames && previous.media.fps === item.media.fps && previous.media.video === item.media.video &&
            equivalentDecodedDeliveryScope(sourceArchive, archive)) {
          // Explicit local review only. Compare actual decoded pixels and the
          // complete decoded audio stream; never use structural digests as proof.
          try {
            const current = async (candidate: QueueItem) => sameTargetIdentity(candidate.sourceIdentity!,
              await readDeliveryIdentity(candidate.outputPath).catch(() => null));
            if (await current(previous) && await current(item)) {
              const oldMedia = await this.readReviewMedia(previous.outputPath, previous.media);
              const newMedia = await this.readReviewMedia(item.outputPath, item.media);
              if (oldMedia.display === newMedia.display && await current(previous) && await current(item)) {
                const source = previous.deliveryRangeReview.declarations;
                const knownSound = archive.fps === item.media.fps && oldMedia.soundLayout !== null && oldMedia.soundLayout === newMedia.soundLayout;
                const frames = oldMedia.frames.length;
                const clock = equivalentDeliveryFrameClocks(sourceArchive, archive, frames);
                const oldCoverage = simpleDeliverySoundFrames(sourceArchive, frames);
                const newCoverage = simpleDeliverySoundFrames(archive, frames);
                const bound = (frame: number) => frame < 0 || frame >= frames || clock.binding[frame] === true;
                const soundFrames = knownSound ? equivalentDeliveryAudioFrames(oldMedia.pcm, newMedia.pcm, item.media.fps, frames)
                  .map((equal, frame) => equal && oldCoverage[frame] === true && newCoverage[frame] === true &&
                    bound(frame - 1) && bound(frame) && bound(frame + 1)) : [];
                const inherited = equivalentDeliveryRanges(source, oldMedia.frames, newMedia.frames, stored, DELIVERY_REVIEW_RANGE_CAPACITY,
                  soundFrames, Boolean(oldMedia.hasAudio || newMedia.hasAudio || previous.media.audio || item.media.audio), clock.picture);
                if (inherited?.length) {
                  declarations = [...stored, ...inherited];
                  inheritedSource = previous;
                  const coverage = locateDeclaredDeliveryRanges(archive, declarations, item.media);
                  result.reviewInheritance = { sourceJobId: inheritReviewFromJobId, status: 'partial-inherited',
                    affected: coverage.occurrences.filter(row => Object.values(row.unchecked).some(ranges => ranges.length))
                      .map(({ occurrenceId, index }) => ({ occurrenceId, index })) };
                }
              }
            }
          } catch {
            // Unknown proof: preserve existing review without inheriting it.
            result.reviewInheritance.reason = 'decoded-proof-unavailable';
          }
        }
      }
    }
    if (reviewRangePatch?.kind === 'append') declarations = [...stored, ...reviewRangePatch.declarations];
    if (reviewRangePatch?.kind === 'remove') {
      const removed = new Set(reviewRangePatch.indexes);
      if (removed.size !== reviewRangePatch.indexes.length || reviewRangePatch.indexes.some(index => index >= stored.length))
        throw new QueueCommandError('INVALID_REVIEW_RANGE');
      declarations = stored.filter((_, index) => !removed.has(index));
    }
    if (declarations.length > DELIVERY_REVIEW_RANGE_CAPACITY) throw new QueueCommandError('REVIEW_RANGE_CAPACITY');
    if (result.status === 'frozen' && (reviewRanges || includeStoredReviewRanges || reviewRangePatch || inheritReviewFromJobId))
      result.reviewRangeCoverage = locateDeclaredDeliveryRanges(archive, declarations, item.media, item.deliveryRangeReview?.version ?? 0);
    // Verify the current published file last; a slow local draft lookup must
    // not let the UI present old evidence for a replacement written meanwhile.
    const current = await readDeliveryIdentity(item.outputPath).catch(() => null);
    if (!sameTargetIdentity(item.sourceIdentity, current) || !sameTargetIdentity(item.sourceIdentity, find(this.index, jobId)?.sourceIdentity ?? null)) {
      return { status: 'unknown', jobId, reason: 'OUTPUT_CHANGED' };
    }
    if (expectedReviewRangeVersion !== undefined && (!inheritReviewFromJobId || inheritedSource)) {
      if ((!reviewRanges && !reviewRangePatch && !inheritedSource) || result.status !== 'frozen' || !result.reviewRangeCoverage || this.stopped)
        throw new QueueCommandError('INVALID_REVIEW_RANGE');
      const coverage = result.reviewRangeCoverage;
      if (coverage.ranges.some(row => row.status !== 'bound')) throw new QueueCommandError('INVALID_REVIEW_RANGE');
      // Every declaration mutation binds to the same published target.
      // Inheritance additionally binds the source receipt and its file.
      const guard = async () => {
        for (const candidate of inheritedSource ? [inheritedSource, item] : [item]) {
          const observed = await readDeliveryIdentity(candidate.outputPath).catch(() => null);
          if (!sameTargetIdentity(candidate.sourceIdentity!, observed))
            throw new QueueCommandError('STALE_REVIEW_RANGE');
        }
      };
      const version = await this.change(index => {
        const latest = find(index, jobId);
        if (!latest || latest.state !== 'completed' || latest.capturedAt !== item.capturedAt ||
          latest.revision !== item.revision || latest.attempts !== item.attempts ||
          !sameTargetIdentity(item.sourceIdentity!, latest.sourceIdentity ?? null) ||
          (latest.deliveryRangeReview?.version ?? 0) !== expectedReviewRangeVersion)
          throw new QueueCommandError('STALE_REVIEW_RANGE');
        if (inheritedSource) {
          const source = find(index, inheritedSource.jobId);
          if (!source || source.state !== 'completed' || source.capturedAt !== inheritedSource.capturedAt ||
              source.deliveryRangeReview?.version !== inheritedSource.deliveryRangeReview?.version ||
              !sameTargetIdentity(inheritedSource.sourceIdentity!, source.sourceIdentity ?? null))
            throw new QueueCommandError('STALE_REVIEW_RANGE');
        }
        latest.deliveryRangeReview = { version: expectedReviewRangeVersion + 1, declarations };
        return latest.deliveryRangeReview.version;
      }, guard);
      coverage.recordVersion = version;
      const after = await readDeliveryIdentity(item.outputPath).catch(() => null);
      if (!sameTargetIdentity(item.sourceIdentity, after) ||
        !sameTargetIdentity(item.sourceIdentity, find(this.index, jobId)?.sourceIdentity ?? null))
        return { status: 'unknown', jobId, reason: 'OUTPUT_CHANGED' };
    }
    if (result.status === 'frozen' && result.reviewRangeCoverage) {
      const coverage = result.reviewRangeCoverage;
      coverage.rangeOffset = Math.min(reviewRangeOffset ?? 0, Math.max(0, Math.floor((coverage.rangeTotal - 1) / DELIVERY_REVIEW_RANGE_PAGE) * DELIVERY_REVIEW_RANGE_PAGE));
      coverage.ranges = coverage.ranges.slice(coverage.rangeOffset, coverage.rangeOffset + DELIVERY_REVIEW_RANGE_PAGE);
    }
    return result;
  }

  /** A restored queue may own the same id as a live editor job. Look up without mutating either. */
  async lookup(jobId: string) {
    await this.pending;
    const item = find(this.index, jobId);
    return item && { ...this.receipt(item), queuePaused: this.index.paused, storageError: this.storageError };
  }

  async command(action: QueueAction) {
    await this.pending;
    const view = () => {
      if ('jobId' in action && action.jobId && action.kind !== 'dismiss') {
        const item = find(this.index, action.jobId);
        if (!item) throw new QueueCommandError('UNKNOWN_JOB');
        return this.receipt(item);
      }
      const filter = action.kind === 'list' && action.batchId ? this.index.items.filter(item => item.series?.batchId === action.batchId) : this.index.items;
      const items = [...filter.filter(item => !finished(item)), ...filter.filter(finished).reverse()];
      const offset = action.kind === 'list' ? action.offset ?? 0 : 0;
      const limit = action.kind === 'list' ? action.limit ?? 20 : 20;
      const counts: Record<string, number> = {};
      for (const item of items) counts[item.state] = (counts[item.state] ?? 0) + 1;
      return { paused: this.index.paused, resumeOnStartup: this.index.resumeOnStartup, storageError: this.storageError,
        counts, total: items.length, offset, items: items.slice(offset, offset + limit).map(item => this.receipt(item)) };
    };
    if (action.kind === 'list' || action.kind === 'status') return view();
    if (this.stopped) throw new QueueCommandError('QUEUE_STOPPED');
    await this.change(index => {
      if (action.kind === 'preferences') { index.resumeOnStartup = action.resumeOnStartup; return; }
      if (!action.jobId && (action.kind === 'pause' || action.kind === 'resume')) {
        index.paused = action.kind === 'pause';
        if (index.paused && this.current) {
          const item = find(index, this.current.id);
          if (item && item.state === 'running') { this.interrupt(item.jobId); item.state = 'queued'; }
        }
        return;
      }
      const item = find(index, action.jobId!);
      if (!item) throw new QueueCommandError('UNKNOWN_JOB');
      if (action.kind === 'dismiss') {
        if (!finished(item) || (item.snapshotId && !item.released)) throw new QueueCommandError('NOT_SETTLED');
        index.items.splice(index.items.indexOf(item), 1);
      } else if (action.kind === 'move') {
        if (action.before === item.jobId) return;
        if (!['paused', 'queued'].includes(item.state)) throw new QueueCommandError('NOT_WAITING');
        index.items.splice(index.items.indexOf(item), 1);
        const at = action.before ? index.items.findIndex(i => i.jobId === action.before) : index.items.length;
        if (at < 0) throw new QueueCommandError('UNKNOWN_JOB');
        index.items.splice(at, 0, item);
      } else if (action.kind === 'series-urgency') {
        if (item.series?.batchId !== action.batchId) throw new QueueCommandError('SERIES_BATCH_MISMATCH');
        if (item.state !== 'queued' || !item.snapshotId) throw new QueueCommandError('NOT_WAITING');
        if (action.urgent) {
          for (const peer of index.items) if (peer.series?.batchId === action.batchId) delete peer.seriesUrgentNext;
          item.seriesUrgentNext = true;
        } else delete item.seriesUrgentNext;
      } else if (action.kind === 'cancel') {
        if (finished(item)) return;
        this.interrupt(item.jobId);
        item.state = 'cancelled';
        delete item.seriesUrgentNext;
      } else if (action.kind === 'pause' && ['queued', 'running'].includes(item.state)) {
        this.interrupt(item.jobId);
        item.state = 'paused';
        delete item.seriesUrgentNext;
      } else if (action.kind === 'resume' && item.state === 'paused') {
        item.state = 'queued';
      } else if (action.kind === 'retry' && ['failed', 'attention'].includes(item.state)) {
        if (!item.snapshotId && !item.work) throw new QueueCommandError('SUBMIT_AGAIN');
        if (needsVisualChoice(item)) {
          if (!action.acceptVisualChange) throw new QueueCommandError('VISUAL_ENGINE_CHANGED');
          item.visualContract = visualContract();
        }
        item.attempts = 0;
        item.state = 'queued';
        delete item.reason;
      } else if (!finished(item)) throw new QueueCommandError('INVALID_STATE');
    });
    if (action.kind === 'series-urgency' && action.urgent) await this.yieldSeriesRender(action.jobId);
    if (action.kind === 'dismiss') await this.store.removeDeliveryProvenance?.(action.jobId).catch(() => undefined);
    if (action.kind === 'cancel' && this.current?.id !== action.jobId) await this.release(action.jobId);
    this.wake();
    return view();
  }

  private async yieldSeriesRender(urgentId: string, expected?: Current) {
    if (!this.current?.nativeId) return;
    // Persist the reservation before requesting cancellation. The native
    // exporter drains checkpoint writes and settles cleanup before the queue
    // releases its single worker. Do not interrupt encode/mux/publish tails.
    await this.change(index => {
      const current = this.current;
      if (!current?.nativeId || (expected && current !== expected) || current.stop || index.paused) return;
      const active = find(index, current.id), urgent = find(index, urgentId);
      if (!active || !urgent || !canYieldTo(index, active, urgent)) return;
      const native = this.exporter.getJob(current.nativeId);
      if (native?.status !== 'running' || native.phase !== 'rendering' || native.completedFrames >= native.totalFrames) return;
      try { this.interrupt(active.jobId); }
      catch (error) {
        if (error instanceof QueueCommandError && error.message === 'FINISHING') return;
        throw error;
      }
      current.yielded = true;
      active.state = 'queued';
      // The next native attempt validates the retained frame/segment cache;
      // this is not a completion receipt for an unfinished output.
      delete active.seriesUrgentNext;
    });
  }

  private interrupt(id: string) {
    this.freezing.get(id)?.abort();
    const current = this.current;
    if (!current || current.id !== id || current.stop) return;
    if (current.publishing) throw new QueueCommandError('FINISHING');
    current.work?.abort();
    if (current.nativeId && !this.exporter.cancelJob(current.nativeId)) throw new QueueCommandError('FINISHING');
    current.stop = true;
  }

  private async release(id: string) {
    const item = find(this.index, id);
    if (!item?.snapshotId || !finished(item) || item.released) return;
    const snapshotId = item.snapshotId;
    try { await this.store.release(snapshotId, id); }
    catch {
      await this.change(index => { const entry = find(index, id); if (entry) entry.reason = 'CLEANUP_PENDING'; });
      return;
    }
    await this.change(index => {
      const entry = find(index, id);
      if (entry) { entry.released = true; delete entry.reason; }
    });
  }

  private wake(delay = 0) {
    if (this.stopped || this.current || this.index.paused || this.storageError || this.timer ||
        !nextQueueItem(this.index)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.advance().catch(() => { this.storageError = true; });
    }, delay);
    this.timer.unref?.();
  }

  private async advance() {
    if (this.stopped || this.current || this.index.paused || this.storageError) return;
    if (this.foregroundBusy() || this.exporter.getActiveJobId()) { this.wake(500); return; }
    const item = nextQueueItem(this.index);
    if (!item) return;
    const id = item.jobId;
    const current: Current = { id };
    this.current = current;
    this.onForegroundActivity?.(true);
    let retry = false;
    try {
      const started = await this.change(index => {
        const entry = find(index, id);
        if (!entry || nextQueueItem(index)?.jobId !== id || index.paused) return false;
        entry.state = 'running';
        entry.hasStarted = true;
        delete entry.reason;
        return true;
      });
      if (!started || this.stopped || current.stop) return;
      if (item.work) {
        if (!this.processDelivery) throw new DeliveryError('QUEUE_UNAVAILABLE');
        current.work = new AbortController();
        const result = await this.processDelivery(id, item.work, item.outputPath, current.work.signal,
          () => { current.publishing = true; });
        if (current.stop || this.stopped) return;
        await this.change(index => {
          const entry = find(index, id)!;
          if (entry.state !== 'running') return;
          entry.state = 'completed';
          entry.attempts++;
          entry.completedAt = new Date().toISOString();
          entry.review = result.review;
          if (result.media) entry.media = result.media;
          if (!result.published) entry.outputPath = item.work!.master.identity.canonicalPath;
          delete entry.work;
        });
        return;
      }
      if (!item.snapshotId) throw new DeliveryError('SUBMIT_AGAIN');
      const input = await this.store.acquire(item.snapshotId, id);
      this.onPriority?.();
      await this.exporter.interruptIdle();
      await this.pending;
      if (current.stop || this.stopped) return;
      if (this.foregroundBusy() || this.exporter.getActiveJobId()) {
        await this.change(index => { const e = find(index, id)!; if (e.state === 'running') e.state = 'queued'; });
        return;
      }
      if (item.series?.audioStem) {
        if (!this.exporter.renderSeriesAudio) throw new DeliveryError('QUEUE_UNAVAILABLE');
        current.work = new AbortController();
        const result = await this.exporter.renderSeriesAudio(input, item.outputPath, item.series.audioStem.bus, current.work.signal,
          () => { current.publishing = true; });
        const identity = await readDeliveryIdentity(result.outputPath).catch(() => null);
        await this.change(index => {
          const entry = find(index, id)!;
          if (entry.state !== 'running') return;
          entry.state = 'completed';
          entry.attempts++;
          entry.outputPath = result.outputPath;
          delete entry.seriesUrgentNext;
          entry.stemMedia = result.media;
          if (identity) entry.sourceIdentity = identity;
          entry.completedAt = new Date().toISOString();
        });
        return;
      }
      const check = () => assertFrozenOutputUnchanged(input.candidate);
      // A reservation made while acquiring/preparing is checked at the
      // native ordered frame boundary. No reservation means no async work.
      const beforeFormalFrame = () => {
        if (current.stop || this.stopped || this.storageError || this.current !== current || this.index.paused) return;
        const active = find(this.index, current.id);
        const urgent = this.index.items.find(row => row.state === 'queued' && row.snapshotId &&
          row.seriesUrgentNext && sameSeriesBatch(item, row));
        if (!active || !urgent || !canYieldTo(this.index, active, urgent)) return;
        return this.yieldSeriesRender(urgent.jobId, current);
      };
      const handle = input.candidate.pngSequence ? this.exporter.startPngSequenceExport(input, check) :
        this.exporter.startFormalExport(input, check, item.series ? beforeFormalFrame : undefined);
      current.nativeId = handle.jobId;
      const result: { outputPath: string; probe?: import('../../shared/ffmpeg-types').VideoProbeResult } = await handle.completion;
      const { outputPath } = result;
      const identity = result.probe ? await readDeliveryIdentity(outputPath).catch(() => null) : null;
      const media = result.probe && deliveryMedia(result.probe);
      const record = this.exporter.getJob(handle.jobId);
      if (identity && media && this.store.saveDeliveryProvenance) {
        try {
          const archive = freezeDeliveryProvenance(id, input.candidate, result.probe?.hasAudio);
          if (archive) await this.store.saveDeliveryProvenance(archive);
        } catch { /* Do not fail a finished export when optional evidence is unavailable. */ }
      }
      await this.change(index => {
        const entry = find(index, id)!;
        entry.state = 'completed';
        entry.attempts++;
        entry.outputPath = outputPath;
        delete entry.seriesUrgentNext;
        if (media) entry.media = media;
        if (identity) entry.sourceIdentity = identity;
        entry.completedAt = new Date().toISOString();
        if (record) { entry.totalFrames = record.totalFrames; entry.completedFrames = record.completedFrames; }
        if (record?.exportStats) {
          const { renderedByShot, ...summary } = record.exportStats;
          const shotCounts = renderedByShot && Object.entries(renderedByShot);
          // These are accepted drawing counts, not output-frame totals. Keep
          // the frozen source names; an omitted map is not a measured zero.
          const shotDrawCounts = shotCounts && shotCounts.length <= 64 &&
            shotCounts.reduce((sum, [, count]) => sum + count, 0) === summary.renderedFrames ? shotCounts.map(([shotId, paintedFrames]) => {
            const shotName = input.candidate.project.shots.find(shot => shot.id === shotId)?.name;
            return { shotId, ...(shotName !== undefined && { shotName }), paintedFrames };
          }) : undefined;
          entry.stats = { ...summary, ...(shotDrawCounts && { shotDrawCounts }), ...(summary.deliveryTiming && {
            deliveryTiming: summarizeExportDeliveryTiming(summary.deliveryTiming.preparation, summary.deliveryTiming.publishedAt,
              entry.completedAt, entry.submittedAt ?? summary.deliveryTiming.submittedAt),
          }) };
        }
      });
      if (!input.candidate.pngSequence) this.onCompleted?.(outputPath);
    } catch (error) {
      if (current.yielded && !this.stopped && !this.storageError && current.nativeId &&
          this.exporter.getJob(current.nativeId)?.status === 'failed') {
        // Cancellation normally drains all staging. If cleanup did not
        // succeed, leave this job actionable instead of silently reusing it.
        await this.change(index => {
          const entry = find(index, id);
          if (entry?.state === 'queued') { entry.state = 'attention'; entry.reason = 'EXPORT_FAILED'; }
        });
      }
      if (current.stop || this.stopped || this.storageError) return;
      const { reason, attention, retry: temporary } = failure(error);
      await this.change(index => {
        const entry = find(index, id)!;
        if (entry.state !== 'running') return;
        delete entry.seriesUrgentNext;
        const native = current.nativeId && this.exporter.getJob(current.nativeId);
        if (native && native.status === 'cancelled') { entry.state = 'cancelled'; return; }
        entry.attempts++;
        entry.reason = reason;
        retry = Boolean(temporary && entry.attempts < 3);
        entry.state = retry ? 'queued' : attention ? 'attention' : 'failed';
        if (retry) index.items.push(...index.items.splice(index.items.indexOf(entry), 1));
      });
    } finally {
      await this.pending;
      try { await this.release(id); } finally { this.current = undefined; this.onForegroundActivity?.(false); }
      this.wake(retry ? 750 : 0);
    }
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const controller of this.freezing.values()) controller.abort();
    this.current?.work?.abort();
    if (this.current?.nativeId) this.exporter.cancelJob(this.current.nativeId);
  }
}
