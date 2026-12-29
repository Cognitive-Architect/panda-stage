import { discoverFlaSourceMotionRanges, summarizeFlaSourceMotion } from '../services/fla-source-motion-range';
import { prepareFlaStaticSnapshotDisplaySource } from '../services/fla-static-snapshot-svg-builder';
import type { FlaMotionCursor } from '../../shared/fla-static-snapshot-api';
import { AnimationMotionOccurrenceSchema, type AnimationMotionOccurrence } from '../../domain/models/animation';
import { randomUUID } from 'node:crypto';
import type { ArsenalHandoffPresentationPins, ArsenalInspectionHandoff } from '../../shared/fla-library-api';
import { isDeepStrictEqual } from 'node:util';
import { readFlaSourceBytes } from '../services/fla-import-preflight-service';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import { findVisibleImageBounds } from '../../shared/visible-image-bounds';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync, splitSelectedSourceVersion } from '../services/selected-source-version';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { FlaFrameSequenceRangeSchema, type FlaFrameSequenceRange, type FlaFrameSequenceRequest, type FlaFrameSequenceResponse } from '../../shared/fla-frame-sequence-api';
import type { FlaFrameSequenceService } from '../services/fla-frame-sequence-service';
import type { DesktopFlaSequenceManifest, DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { FlaEmbeddedVideoService } from '../services/FlaEmbeddedVideoService';
import type { FlaVideoPreviewRequest, FlaVideoPreviewResponse } from '../../shared/fla-video-api';
import type { FlaInspectionResponse } from '../../shared/fla-import-api';
import type { FlaRenderTarget, FlaRenderableTargetCatalogOptions, FlaStaticSnapshotPreviewResponse, FlaSymbolVisibility, FlaSourceMotionRange } from '../../shared/fla-static-snapshot-api';
import type { FlaStaticSnapshotRenderSession } from '../services/fla-static-snapshot-render-session';
import type { FlaCharacterCreateRequest } from '../../shared/fla-character-create-api';
import { FLA_DEFINITION_UNIT_ID, type FlaGraphicInstanceCommitRequest } from '../../shared/fla-graphic-instance-api';
import { FLA_PART_PREVIEW_LIMITS, type FlaPartPreviewRequest, type FlaPartPreviewResponse } from '../../shared/fla-part-preview-api';
import type { FlaPartPreviewService } from '../services/FlaPartPreviewService';
import type { FlaImportService } from '../services/FlaImportService';

type SequenceJob = {
  directorMotion?: { range: FlaSourceMotionRange; guarded: boolean; isolatedAddress?: string };
  id: string;
  range: FlaFrameSequenceRange;
  completedFrameCount: number;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  error?: Extract<FlaFrameSequenceResponse, { ok: false }>['error'];
};
type CastingCapability = 'supported' | 'unverified' | 'unsupported';
export interface FlaCastingEvidence {
  symbolCount: number | null;
  bitmapCount: number;
  soundCount: number | null;
  videoCount: number | null;
  authoredTweens: CastingCapability;
  editableParts: CastingCapability;
  renderedFrameSequence: CastingCapability;
  partTarget?: { renderTargetId: string; selectedFrameIndex: number };
  sequenceRange?: FlaFrameSequenceRange;
  sourceSha256: string;
}
type SequenceServices = {
  store: Pick<FlaFrameSequenceService, 'cancel' | 'subscribe' | 'isLatestAcceptedSequence' | 'getConfirmedSequence' | 'releaseSequence'>;
  render: (request: FlaFrameSequenceRequest, isolatedAddress?: string) => Promise<FlaFrameSequenceResponse>;
};

type SnapshotImport = Extract<DesktopAutomationRendererRequest['command'], { name: 'fla.snapshot.import' }>;
type ShownSnapshot = { snapshot: SnapshotImport['snapshot']; symbolVisibility?: FlaSymbolVisibility };
type SnapshotPreview = {
  symbolVisibility?: FlaSymbolVisibility;
  id: string;
  target: FlaRenderTarget;
  started?: boolean;
  cancelled?: boolean;
  response?: Pick<Extract<FlaStaticSnapshotPreviewResponse, { ok: true }>,
    'ok' | 'sha256' | 'maskWarning' | 'ikPoseWarning' | 'projectionWarning' | 'symbolChoices'>
    | Extract<FlaStaticSnapshotPreviewResponse, { ok: false }>;
};
type EditableParts = Extract<FlaPartPreviewResponse, { capability: 'EDITABLE_PARTS_READY' }>;
type WholePose = Extract<FlaPartPreviewResponse, { capability: 'WHOLE_IMAGE_ONLY' }>;
type PartPreview = {
  id: string;
  generation: number;
  refetchGeneration: number;
  purpose: 'parts' | 'graphic-instance';
  target: NonNullable<FlaCastingEvidence['partTarget']>;
  response?: Exclude<FlaPartPreviewResponse, EditableParts | WholePose | { status: 'CHOICES_READY' }>
    | Pick<EditableParts, 'ok' | 'status' | 'capability' | 'planId' | 'poseIdentity' | 'target'>
    | Pick<WholePose, 'ok' | 'status' | 'capability' | 'reason' | 'canPickPart' | 'stage' | 'planId' | 'poseIdentity'>;
  cancelled?: boolean;
  failed?: boolean;
};
// Every part shares the pose canvas. Measure its actual paint only when requested.
// A refetched part owns new bytes, so it cannot inherit stale geometry.
type PartBounds = { x: number; y: number; width: number; height: number } | null;
const measuredParts = new WeakMap<Uint8Array, PartBounds>();
function visiblePartBounds({ bytes, width, height }: { bytes: Uint8Array; width: number; height: number }) {
  const prior = measuredParts.get(bytes);
  if (prior !== undefined) return prior;
  try {
    const png = decodeRgbaPng(bytes, width * height);
    if (png.width !== width || png.height !== height) return undefined;
    const bounds = findVisibleImageBounds(png.data, width, height, 1);
    const pixels = bounds && {
      x: Math.round(bounds.x * width), y: Math.round(bounds.y * height),
      width: Math.round(bounds.width * width), height: Math.round(bounds.height * height),
    };
    measuredParts.set(bytes, pixels);
    return pixels;
  } catch {
    // Unknown geometry must not be reported as an empty part or prevent placement.
    return undefined;
  }
}
const partImage = (bytes: Uint8Array) => ({
  mimeType: 'image/png', pngBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
});
type SymbolSelection = { code: string; libraryItemName: string; archiveEntry?: string; frameIndex?: number; sourceTimelineIndex?: number;
  motionOrigin?: { root: string; relativePath: string };
  motionSelection?: FlaSourceMotionRange & { digest: string; sourceLayerName: string } };

function motionTarget({ sourceTimelineIndex, libraryItemName }: SymbolSelection) {
  return sourceTimelineIndex === undefined ? { sourceLibraryItemName: libraryItemName } : { sourceTimelineIndex };
}
function matchesSelection(target: FlaRenderTarget, selection: SymbolSelection) {
  return selection.sourceTimelineIndex === undefined
    ? target.kind === 'graphic-symbol' && target.sourceLibraryItemName === selection.libraryItemName
    : target.kind === 'scene' && target.sourceTimelineIndex === selection.sourceTimelineIndex;
}

type Job = {
  symbol?: SymbolSelection & { sceneId?: string; previewId?: string; error?: { code: string; message: string } };
  id: string;
  startedAt: number;
  sourcePath: string;
  expectedSourceVersion?: string;
  resume?: { id: string; selection: SymbolSelection };
  cancelled: boolean;
  settled: boolean;
  result?: ReturnType<typeof inspectionReceipt>;
  parts?: Map<string, PartPreview>;
  partGeneration?: number;
  sequence?: SequenceJob;
  video?: { id: string; status: 'running' | 'cancelled' | 'completed' | 'failed'; response?: FlaVideoPreviewResponse };
  targets?: Map<string, FlaRenderTarget>;
  previewTail?: Promise<void>;
  previews?: Map<string, SnapshotPreview>;
  shown?: Map<string, ShownSnapshot>;
  metrics?: {
    operationCount: number;
    preparedCount: number;
    refetchedCount: number;
    reusedCount: number;
    completedTargets: Set<string>;
    refetchedTargets: string[];
    firstPreviewRequestedAt?: number;
    firstReadyMs?: number;
    fourPoseReadyMs?: number;
  };
};

const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const missing = (): DesktopAutomationResult => ({ ok: false, code: 'NOT_FOUND', message: 'FLA inspection is no longer available.' });
const MAX_RETAINED_RECEIPTS = 4;

function inspectionReceipt(result: FlaInspectionResponse) {
  if (!result.ok) return result;
  const { ir, sessionId, diagnostics, trace } = result;
  const raster = ir.media.map(({ id, name, width, height }) => ({ id, name, width, height, kind: 'raster' }));
  const sounds = (ir.sounds ?? []).map(({ id, name, format }) => ({ id, name, format, kind: 'sound' }));
  const videos = (ir.videos ?? []).map(({ name, width, height, fps, duration }) => ({ id: name, name, width, height, fps, duration, kind: 'video' }));
  return { ok: true as const, sessionId, candidates: [...raster, ...sounds, ...videos],
    originalSourceSha256: trace?.originalSourceSha256 ?? ir.source.sha256,
    details: { sourceLabel: ir.source.basename, sourceSha256: ir.source.sha256,
      document: ir.document, summary: ir.summary, ...(ir.structure ? { structure: ir.structure } : {}),
      ...(trace ? { ingestMode: trace.ingestMode } : {}),
      diagnostics: diagnostics ?? [], compatibility: ir.compatibility.slice(0, 25), compatibilityCount: ir.compatibility.length } };
}

/** Only receipts are owned here. The existing FLA inspector owns parsing and session lifetime. */
export function createDesktopFlaInspectionJobs(service: Pick<FlaImportService, 'inspectSource' | 'cancel' | 'getSession'>,
  snapshots?: Pick<FlaStaticSnapshotRenderSession, 'catalog' | 'preview' | 'cancel' | 'getConfirmedPreview'>,
  parts?: Pick<FlaPartPreviewService, 'preview' | 'cancel' | 'getPlan' | 'getPreviewParts' | 'refetchPart'>,
  sequences?: SequenceServices,
  videos?: Pick<FlaEmbeddedVideoService, 'previewFromFlaSession' | 'cancelVideoPreview'>) {
  const jobs = new Map<string, Job>();
  let queueForegroundBlocked = false;
  let queueGate: ((blocked: boolean) => void) | undefined;
  let queueReview: ((directory: string, batchId: string, signal: AbortSignal, coverId?: string, presentationPins?: ArsenalHandoffPresentationPins) => Promise<ArsenalInspectionHandoff>) | undefined;
  const MAX_RETAINED_PREVIEWS = 8;
  const ensureMetrics = (job: Job) => job.metrics ??= {
    operationCount: 0,
    preparedCount: 0,
    refetchedCount: 0,
    reusedCount: 0,
    completedTargets: new Set<string>(),
    refetchedTargets: [],
  };
  const publicMetrics = (job: Job) => {
    const metrics = ensureMetrics(job);
    return {
      operationCount: metrics.operationCount,
      preparedCount: metrics.preparedCount,
      refetchedCount: metrics.refetchedCount,
      reusedCount: metrics.reusedCount,
      completedTargetCount: metrics.completedTargets.size,
      refetchedTargets: [...metrics.refetchedTargets],
      ...(metrics.firstReadyMs !== undefined ? { firstReadyMs: metrics.firstReadyMs } : {}),
      ...(metrics.fourPoseReadyMs !== undefined ? { fourPoseReadyMs: metrics.fourPoseReadyMs } : {}),
    };
  };
  const targetKey = (target: FlaRenderTarget) => `${target.renderTargetId}:${target.selectedFrameIndex ?? 0}`;
  const findPreview = (job: Job | undefined, previewId: string) => job?.previews?.get(previewId);
  function rememberShown(job: Job, previewId: string, receipt: ShownSnapshot) {
    const shown = job.shown ??= new Map<string, ShownSnapshot>();
    shown.set(previewId, receipt);
    if (shown.size > 64) shown.delete(shown.keys().next().value!);
  }
  function renderSnapshot(job: Job, sessionId: string, target: FlaRenderTarget, symbolVisibility?: FlaSymbolVisibility, refetch = false) {
    const previews = job.previews ??= new Map<string, SnapshotPreview>();
    while (previews.size >= MAX_RETAINED_PREVIEWS) {
      const oldestNonOk = [...previews.entries()].find(([, entry]) => entry.cancelled || (entry.response && !entry.response.ok));
      const oldestSettled = oldestNonOk ?? [...previews.entries()].find(([, entry]) => entry.response || entry.cancelled);
      if (!oldestSettled) return null;
      previews.delete(oldestSettled[0]);
    }
    const id = randomUUID();
    const preview: SnapshotPreview = { id, target, symbolVisibility };
    previews.set(id, preview);
    const metrics = ensureMetrics(job);
    metrics.operationCount += 1;
    metrics.firstPreviewRequestedAt ??= Date.now();
    if (refetch) {
      metrics.refetchedCount += 1;
      metrics.refetchedTargets.push(targetKey(target));
    } else {
      metrics.preparedCount += 1;
    }
    // Interactive previews supersede older requests in the render session. Desktop
    // batches must finish one pose before handing the next one to that same session.
    const render = async () => {
      if (preview.cancelled || live(job.id)?.job !== job || previews.get(id) !== preview) return;
      preview.started = true;
      const response = await snapshots!.preview({ format: 'fla-static-snapshot-preview', version: 1, requestId: id,
        sessionId, target, symbolVisibility });
      if (preview.cancelled || job.cancelled || previews.get(id) !== preview) return;
      if (!response.ok) {
        preview.response = response;
        return;
      }
      // Only the render session owns PNGs and their eviction budget.
      const { sha256, maskWarning, ikPoseWarning, projectionWarning, symbolChoices } = response;
      preview.response = { ok: true, sha256, maskWarning, ikPoseWarning, projectionWarning, symbolChoices };
      if (metrics.firstReadyMs === undefined && metrics.firstPreviewRequestedAt !== undefined) {
        metrics.firstReadyMs = Date.now() - metrics.firstPreviewRequestedAt;
      }
      metrics.completedTargets.add(targetKey(target));
      if (metrics.fourPoseReadyMs === undefined && metrics.completedTargets.size >= 4 && metrics.firstPreviewRequestedAt !== undefined) {
        metrics.fourPoseReadyMs = Date.now() - metrics.firstPreviewRequestedAt;
      }
      for (const [otherId, entry] of previews) {
        if (otherId !== id && entry.response && entry.target.renderTargetId === target.renderTargetId &&
            (entry.target.selectedFrameIndex ?? 0) === (target.selectedFrameIndex ?? 0)) {
          previews.delete(otherId);
        }
      }
    };
    const done = (job.previewTail ?? Promise.resolve()).then(render).catch(() => {
      if (preview.cancelled || job.cancelled) return;
      preview.response = { ok: false, error: { requestId: id, code: 'RENDER_FAILED', message: 'The formal preview failed.' } };
    });
    job.previewTail = done;
    return { preview, done };
  }
  function hasOtherSymbolWork(job: Job, selection: NonNullable<Job['symbol']>) {
    return [...(job.previews?.keys() ?? [])].some(id => id !== selection.previewId) ||
      [...(job.shown?.values() ?? [])].some(({ snapshot }) => !matchesSelection(snapshot.target, selection) ||
        (snapshot.target.selectedFrameIndex ?? 0) !== (selection.frameIndex ?? 0)) ||
      Boolean(job.parts?.size || job.sequence || job.video);
  }
  function live(id: string) {
    const job = jobs.get(id);
    const result = job?.result;
    return job && !job.cancelled && result?.ok && service.getSession(result.sessionId) ? { job, result } : null;
  }
  function release(job: Job) {
    if (job.video?.status === 'running' && job.result?.ok) videos?.cancelVideoPreview(job.result.sessionId, job.video.id);
    if (job.sequence && job.result?.ok) {
      if (job.sequence.status === 'running') sequences?.store.cancel(job.result.sessionId, job.sequence.id);
      sequences?.store.releaseSequence(job.sequence.id);
    }
    for (const preview of job.parts?.values() ?? []) {
      parts?.cancel({ format: 'fla-part-preview-cancel', version: 1, requestId: preview.id });
    }
    job.parts?.clear();
    for (const preview of job.previews?.values() ?? []) {
      if (preview.started && !preview.response && !preview.cancelled) snapshots?.cancel({
        format: 'fla-static-snapshot-cancel', version: 1, requestId: preview.id,
      });
    }
    job.previews?.clear();
    job.previewTail = undefined;
    job.shown?.clear();
    if (job.result?.ok) service.cancel({ sessionId: job.result.sessionId });
    else if (!job.result && !job.cancelled) service.cancel({ requestId: job.id });
  }
  function prune(): void {
    for (const job of jobs.values()) {
      if (jobs.size < MAX_RETAINED_RECEIPTS) break;
      if (job.settled) {
        release(job);
        jobs.delete(job.id);
      }
    }
  }
  async function renderSymbol(job: Job, sessionId: string, selection: NonNullable<Job['symbol']>) {
    const fail = (code: string, message: string) => { selection.error = { code, message }; };
    let target: FlaRenderTarget | undefined;
    const isScene = selection.sourceTimelineIndex !== undefined;
    if (!isScene && parts && snapshots && job.result?.ok && job.result.details.ingestMode !== 'library-only') {
      // The formal Graphic workflow needs the root scene, never an arbitrary
      // symbol timeline. Failure to find that scene must not block a still.
      const first = await snapshots.catalog(sessionId, { includeAuthoredStates: false, directoryFor: { search: '', offset: 0 } });
      const scene = first.ok && first.directory?.items.find(item => item.target.kind === 'scene')?.target;
      if (scene) {
        selection.sceneId = scene.renderTargetId;
        (job.targets ??= new Map()).set(scene.renderTargetId, scene);
      }
    }
    let offset = 0;
    // A directory query is a substring search. Never substitute a neighbouring
    // symbol, an authored pose, or a whole scene for the selected library entry.
    while (live(job.id) && snapshots) {
      const page = await snapshots.catalog(sessionId, {
        includeAuthoredStates: false, directoryFor: { search: isScene ? '' : selection.libraryItemName, offset },
      });
      if (!page.ok) return fail(page.code, page.message);
      for (const item of page.directory?.items ?? []) {
        if (!matchesSelection(item.target, selection)) continue;
        if (target) return fail('AMBIGUOUS_SYMBOL', 'More than one target has this full library name.');
        target = item.target;
      }
      if ((isScene && target) || !page.directory?.hasMore || !page.directory.items.length) break;
      offset += page.directory.items.length;
    }
    if (!live(job.id)) return;
    if (isScene && !target) return fail('SCENE_NOT_FOUND', 'The selected scene is unavailable.');
    if (!target) return fail('SYMBOL_NOT_FOUND', 'No individual render target matches the full library name.');
    const selectedFrameIndex = selection.frameIndex ?? (isScene ? target.selectedFrameIndex ?? 0 : 0);
    if (selectedFrameIndex >= target.frameCount) return fail('FRAME_OUT_OF_RANGE', 'The frame is outside the selected timeline.');
    (job.targets ??= new Map()).set(target.renderTargetId, target);
    const rendered = renderSnapshot(job, sessionId, { ...target, selectedFrameIndex });
    if (!rendered) return fail('RENDER_FAILED', 'The renderer is busy.');
    selection.previewId = rendered.preview.id;
    await rendered.done;
  }
  return {
    setQueueForegroundBlocked(blocked: boolean) {
      queueForegroundBlocked = blocked;
      queueGate?.(blocked);
    },
    attachInspectionQueue(gate: (blocked: boolean) => void, review?: typeof queueReview) {
      queueGate = gate; queueReview = review;
      gate(queueForegroundBlocked);
      return () => { if (queueGate === gate) { queueGate = undefined; queueReview = undefined; } };
    },
    reviewInspectionHandoff(directory: string, batchId: string, signal: AbortSignal, coverId?: string, presentationPins?: ArsenalHandoffPresentationPins) {
      if (!queueReview) throw Error('助手精查批次不可用。');
      return queueReview(directory, batchId, signal, coverId, presentationPins);
    },
    hasActiveInspection() { return [...jobs.values()].some(job => !job.settled); },
    sourceForSession(sessionId: string) {
      for (const job of jobs.values()) if (job.result?.ok && job.result.sessionId === sessionId) return job.sourcePath;
      return undefined;
    },
    sourceForJob(id: string) { return jobs.get(id)?.sourcePath; },
    originalDigestForPreview(id: string, previewDigest: string) {
      // Compatibility recovery can change the parser's private copy. Keep
      // its digest on the preview and compare the handoff to the input file.
      const result = live(id)?.result;
      return result?.details.sourceSha256 === previewDigest ? result.originalSourceSha256 : undefined;
    },
    isMotionSelectionJob(id: string) { return !!jobs.get(id)?.symbol?.motionSelection; },
    // Never take an authoring address from renderer input. Recheck the live
    // source and the exact interval when an inspected motion is committed.
    async motionForSequence(sessionId: string, sequenceId: string, mayPreview: (source: string) => boolean):
      Promise<AnimationMotionOccurrence | null | undefined> {
      for (const job of jobs.values()) {
        if (!job.result?.ok || job.result.sessionId !== sessionId || !job.symbol) continue;
        const direct = job.sequence?.directorMotion;
        if (!job.symbol.motionSelection && !direct) continue;
        const { previewId, sourceTimelineIndex } = job.symbol;
        const sequence = job.sequence;
        if (!previewId || sequence?.id !== sequenceId || sequence.status !== 'completed') return null;
        const allowed = direct && !direct.guarded ? () => true : mayPreview;
        const result = await this.symbolFrames(job.id, previewId, '', 0, 5, direct?.range, allowed);
        if (!result.ok || job.sequence !== sequence || !allowed(job.sourcePath)) return null;
        const motion = result.data.motion as ReturnType<typeof summarizeFlaSourceMotion>;
        if (motion?.status !== 'measured') return null;
        if (direct?.isolatedAddress && motion.occurrence.sourceAddress !== direct.isolatedAddress) return null;
        return AnimationMotionOccurrenceSchema.parse({ ...motion.occurrence,
          ...(direct?.isolatedAddress && { isolated: true }),
          ...(sourceTimelineIndex !== undefined && { sourceTimelineIndex }) });
      }
      return undefined;
    },
    start(sourcePath: string, expectedSourceVersion?: string, symbol?: SymbolSelection, resumeId?: string, reuse?: { jobId: string; resumeId: string; previewId: string }): DesktopAutomationResult {
      const prior = resumeId && [...jobs.values()].find(job => job.resume?.id === resumeId);
      if (prior) {
        if (!symbol || prior.sourcePath !== sourcePath || prior.expectedSourceVersion !== expectedSourceVersion ||
            !isDeepStrictEqual(prior.resume?.selection, symbol)) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'The resume selection changed. Inspect a new candidate.' };
        }
        const current = live(prior.id);
        if (!prior.cancelled && prior.symbol?.frameIndex !== symbol.frameIndex) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'The live candidate frame changed. Inspect a new candidate.' };
        }
        if (!prior.cancelled && !prior.settled) {
          return ok({ jobId: prior.id, status: 'running', startedAt: prior.startedAt });
        }
        if (current && prior.symbol) {
          const selection = prior.symbol;
          const previewId = selection.previewId;
          const preview = previewId ? findPreview(prior, previewId) : undefined;
          const confirmed = previewId ? snapshots?.getConfirmedPreview(previewId) : undefined;
          if (!selection.error && preview && !preview.cancelled && !preview.response) {
            return ok({ jobId: prior.id, status: 'running', startedAt: prior.startedAt });
          }
          if (!selection.error && preview?.response?.ok && !preview.cancelled &&
              confirmed?.sessionId === current.result.sessionId) {
            return ok({ jobId: prior.id, status: 'completed', startedAt: prior.startedAt });
          }
          // A live session may own other legitimate choices. Never release it
          // or take over its preview queue in order to resume a board.
          if (hasOtherSymbolWork(prior, selection)) {
            return { ok: false, code: 'INVALID_REQUEST', message: 'The live candidate has other retained work. Inspect a new candidate.' };
          }
          if ([...jobs.values()].some(job => !job.settled)) {
            return { ok: false, code: 'UNAVAILABLE', message: 'Another desktop FLA inspection is running.' };
          }
          // Only retry this exact failed/expired preview, keeping the live
          // inspection and any previously displayed identity receipts.
          selection.error = undefined;
          selection.previewId = undefined;
          if (previewId) prior.previews?.delete(previewId);
          prior.settled = false;
          void renderSymbol(prior, current.result.sessionId, selection).catch(() => {
            selection.error = { code: 'RENDER_FAILED', message: 'Unable to prepare the selected symbol.' };
          }).finally(() => { prior.settled = true; });
          return ok({ jobId: prior.id, status: 'running', startedAt: prior.startedAt });
        }
        // Only an exact settled inspection with no live session can be replaced.
        if (prior.settled) { release(prior); jobs.delete(prior.id); }
      }
      if ([...jobs.values()].some(job => !job.settled)) {
        return { ok: false, code: 'UNAVAILABLE', message: 'Another desktop FLA inspection is running.' };
      }
      // Only a completed, exclusively board-owned preview may transfer its
      // existing parser session to a new board request. Source resolution and
      // digest/permission checks have already run for this new request.
      const reusable = reuse && resumeId && symbol && live(reuse.jobId);
      if (reusable && reuse && resumeId && symbol) {
        const { job: previous, result } = reusable;
        const old = previous.symbol;
        const selected = previous.shown?.get(reuse.previewId);
        const prepared = findPreview(previous, reuse.previewId);
        const confirmed = snapshots?.getConfirmedPreview(reuse.previewId);
        if (old && !old.error && prepared?.response?.ok && !prepared.cancelled && previous.settled && previous.resume?.id === reuse.resumeId &&
            previous.sourcePath === sourcePath && previous.expectedSourceVersion === expectedSourceVersion &&
            old.previewId === reuse.previewId && previous.resume.selection.frameIndex === old.frameIndex &&
            isDeepStrictEqual({ ...previous.resume.selection, frameIndex: undefined }, { ...symbol, frameIndex: undefined }) &&
            selected && matchesSelection(selected.snapshot.target, symbol) &&
            confirmed?.sessionId === result.sessionId && !hasOtherSymbolWork(previous, old)) {
          const frameIndex = symbol.frameIndex ?? 0;
          if (frameIndex >= selected.snapshot.target.frameCount) {
            return { ok: false, code: 'INVALID_REQUEST', message: 'The frame is outside the selected source target.' };
          }
          const nextSelection = { ...symbol, sceneId: old.sceneId, previewId: old.previewId };
          const reusedPreview = selected.snapshot.target.selectedFrameIndex === frameIndex;
          if (!reusedPreview) {
            const rendered = renderSnapshot(previous, result.sessionId, { ...selected.snapshot.target, selectedFrameIndex: frameIndex });
            if (!rendered) return { ok: false, code: 'UNAVAILABLE', message: 'Too many FLA previews are currently running.' };
            previous.previews?.delete(reuse.previewId);
            previous.shown?.delete(reuse.previewId);
            nextSelection.previewId = rendered.preview.id;
            previous.settled = false;
            void rendered.done.finally(() => { previous.settled = true; });
          }
          previous.symbol = nextSelection;
          previous.resume = { id: resumeId, selection: { ...symbol } };
          return ok({ jobId: previous.id, status: reusedPreview ? 'completed' : 'running',
            startedAt: previous.startedAt, reusedInspection: true, reusedPreview });
        }
      }
      prune();
      const job: Job = { id: randomUUID(), startedAt: Date.now(), sourcePath, expectedSourceVersion,
        ...(resumeId && symbol ? { resume: { id: resumeId, selection: { ...symbol } } } : {}),
        cancelled: false, settled: false, symbol };
      jobs.set(job.id, job);
      void Promise.resolve().then(() => job.cancelled ? undefined : service.inspectSource(sourcePath, job.id,
        expectedSourceVersion, symbol && symbol.sourceTimelineIndex === undefined ? 'library' : undefined)).then(
        result => {
          if (job.cancelled) {
            if (result?.ok) service.cancel({ sessionId: result.sessionId });
          } else if (result) {
            job.result = inspectionReceipt(result);
            if (result.ok && job.symbol) {
              const selection = job.symbol;
              void renderSymbol(job, result.sessionId, selection).catch(() => {
                selection.error = { code: 'RENDER_FAILED', message: 'Unable to prepare the selected symbol.' };
              }).finally(() => { job.settled = true; });
              return;
            }
          }
          job.settled = true;
        },
        () => {
          job.settled = true;
          if (!job.cancelled) job.result = { ok: false, error: { code: 'PARSER_CRASH', message: 'FLA inspection did not complete.' } };
        },
      );
      return ok({ jobId: job.id, status: 'running', startedAt: job.startedAt });
    },
    async verifyLibrarySource(id: string): Promise<boolean> {
      const job = live(id)?.job;
      if (!job) return false;
      if (!job.expectedSourceVersion) return !job.symbol;
      // Only on adoption, compare the selected file to the digest pinned at
      // inspection. A same-size replacement can preserve Windows timestamps.
      try {
        if (job.expectedSourceVersion.startsWith('xfl:') || job.expectedSourceVersion.startsWith('zip:')) {
          await readFlaSourceBytes(job.sourcePath, undefined, job.expectedSourceVersion);
        } else await new HashService().hashFile(job.sourcePath, undefined, job.expectedSourceVersion);
        return live(id)?.job === job;
      } catch { return false; }
    },
    symbolStatus(id: string): DesktopAutomationResult {
      const job = jobs.get(id);
      if (!job?.symbol) return missing();
      if (job.cancelled || !job.result?.ok) return this.status(id, 0, 1);
      if (!live(id)) return missing();
      const { previewId, error } = job.symbol;
      if (error) return ok({ jobId: id, status: 'failed', error });
      if (!previewId) return ok({ jobId: id, status: 'running', phase: 'catalog' });
      const result = this.previewStatus(id, previewId);
      const shown = job.shown?.get(previewId);
      if (!result.ok || result.data?.status !== 'completed' || !shown) return result;
      const { snapshot } = shown;
      const range = FlaFrameSequenceRangeSchema.safeParse({ renderTargetId: snapshot.target.renderTargetId,
        startFrameIndex: job.symbol.motionSelection?.startFrameIndex ?? 0, endFrameIndex: job.symbol.motionSelection?.endFrameIndex ?? snapshot.target.frameCount - 1 });
      const validBound = !job.symbol.motionSelection || job.symbol.motionSelection.endFrameIndex < snapshot.target.frameCount;
      const startFrameIndex = snapshot.target.selectedFrameIndex ?? 0;
      const actions = {
        snapshot: { name: 'fla.snapshot.import', params: { jobId: id, previewId, inspectionSessionId: job.result.sessionId, snapshot } },
        ...(sequences && validBound && range.success ? { sequence: { name: 'fla.inspect.sequence', params: { jobId: id, range: range.data } } } : {}),
        ...(sequences && !job.symbol.motionSelection && !range.success ? { sequenceSample: { name: 'fla.inspect.sequence', params: { jobId: id, range: {
          renderTargetId: snapshot.target.renderTargetId, startFrameIndex,
          endFrameIndex: Math.min(startFrameIndex + 59, snapshot.target.frameCount - 1),
        } } } } : {}),
        // Character parts come from the selected pose. The scene instead
        // contains separate poses, and sometimes other actors on the same sheet.
        ...(parts && job.targets?.has(snapshot.target.renderTargetId) ? { parts: { name: 'fla.inspect.parts',
          params: { jobId: id, candidateId: snapshot.target.renderTargetId,
            frameIndex: snapshot.target.selectedFrameIndex, purpose: 'parts' } } } : {}),
        ...(parts && snapshot.target.kind === 'scene' ? { graphic: { name: 'fla.inspect.parts',
          params: { jobId: id, candidateId: snapshot.target.renderTargetId,
            frameIndex: snapshot.target.selectedFrameIndex, purpose: 'graphic-instance' } } }
          : job.symbol.sceneId ? { graphic: { name: 'fla.inspect.parts',
            params: { jobId: id, candidateId: job.symbol.sceneId, purpose: 'graphic-instance' } } } : {}),
      };
      return ok({ ...result.data, code: job.symbol.code, actions });
    },
    shelfSelection(id: string, previewId: string) {
      const current = live(id);
      const job = current?.job;
      const symbol = job?.symbol;
      if (!job?.expectedSourceVersion || !symbol || symbol.previewId !== previewId) return;
      const shown = job.shown?.get(previewId)?.snapshot;
      if (!shown || !matchesSelection(shown.target, symbol)) return;
      const result = this.previewStatus(id, previewId);
      if (!result.ok || result.data.status !== 'completed' || typeof result.data.pngBase64 !== 'string') return;
      const { metadata, digest } = splitSelectedSourceVersion(job.expectedSourceVersion);
      const candidates = [...(job.parts?.values() ?? [])].filter(entry =>
        entry.purpose === 'parts' && !entry.cancelled && !entry.failed &&
        entry.target.renderTargetId === shown.target.renderTargetId &&
        entry.target.selectedFrameIndex === (shown.target.selectedFrameIndex ?? 0));
      const latest = candidates.sort((a, b) => b.generation - a.generation)[0];
      const observed = latest?.response;
      let partEvidence: 'editable-parts-observed' | 'whole-image-observed' | undefined;
      if (digest && observed?.ok && latest) {
        if (observed.capability === 'WHOLE_IMAGE_ONLY') partEvidence = 'whole-image-observed';
        else if (observed.capability === 'EDITABLE_PARTS_READY') {
          const units = parts?.getPreviewParts(observed.planId, current!.result.sessionId, latest.generation);
          if (units && units.length > 1 && units.every(unit => !unit.partStatus || unit.partStatus === 'ready'))
            partEvidence = 'editable-parts-observed';
        }
      }
      return { sourcePath: job.sourcePath, sourceVersion: metadata, ...(digest ? { sourceDigest: digest } : {}),
        libraryItemName: symbol.libraryItemName, code: symbol.code, archiveEntry: symbol.archiveEntry,
        ...(symbol.sourceTimelineIndex !== undefined ? { sourceTimelineIndex: symbol.sourceTimelineIndex } : {}),
        frameIndex: shown.target.selectedFrameIndex ?? 0, frameCount: shown.target.frameCount, ...(partEvidence ? { partEvidence } : {}),
        originalSize: { width: shown.preview.width, height: shown.preview.height }, pngBase64: result.data.pngBase64 };
    },
    async symbolFrames(id: string, previewId: string, search = '', offset = 0, sampleLimit = 5, motionRange?: FlaSourceMotionRange,
      mayPreview?: (source: string) => boolean,
      cuts?: { label?: string; startFrameIndex: number; endFrameIndex: number }[]): Promise<DesktopAutomationResult> {
      const current = live(id);
      const selected = current?.job.symbol;
      const shown = current?.job.shown?.get(previewId);
      if (!snapshots || !current || !selected || selected.previewId !== previewId || !shown) return missing();
      const { frameCount, renderTargetId } = shown.snapshot.target;
      if (!matchesSelection(shown.snapshot.target, selected)) return missing();
      const identity = motionTarget(selected);
      if (cuts && (!selected.motionSelection || !selected.motionOrigin))
        return { ok: false, code: 'INVALID_REQUEST', message: 'Select an exact motion candidate before cutting.' };
      if (selected.motionSelection) {
        const { startFrameIndex, endFrameIndex, occurrenceSymbol, sourceLayerName } = selected.motionSelection;
        const bound = { startFrameIndex, endFrameIndex, occurrenceSymbol, sourceLayerName };
        if (motionRange && (motionRange.startFrameIndex !== bound.startFrameIndex || motionRange.endFrameIndex !== bound.endFrameIndex ||
          motionRange.occurrenceSymbol !== bound.occurrenceSymbol || motionRange.sourceLayerName !== bound.sourceLayerName))
          return { ok: false, code: 'INVALID_REQUEST', message: 'Select a new motion candidate to change its occurrence or source interval.' };
        motionRange = bound;
      }
      if (motionRange) {
        const { sourcePath, expectedSourceVersion } = current.job;
        const valid = () => !!mayPreview?.(sourcePath) && live(id)?.job === current.job && current.job.symbol === selected && selected.previewId === previewId;
        const pin = expectedSourceVersion && splitSelectedSourceVersion(expectedSourceVersion);
        const unknownMotion = (reason: string) => ok({ jobId: id, previewId, ...identity, renderTargetId, frameCount,
          motion: { status: 'unknown', reason }, range: motionRange });
        if (!valid()) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED_OR_CONTEXT_CHANGED' };
        // The initial supported source is an ordinary FLA file. Never hydrate
        // a cloud placeholder or claim a current hash from a saved old job.
        if (!pin || !pin.digest || !/\.fla$/iu.test(sourcePath)) return unknownMotion('SOURCE_IDENTITY_UNVERIFIED');
        if (motionRange.endFrameIndex >= frameCount) return unknownMotion('RANGE_UNAVAILABLE');
        const initialAvailability = await queryWindowsFileAvailability(sourcePath);
        if (!valid()) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED_OR_CONTEXT_CHANGED' };
        if (initialAvailability !== 'local') return unknownMotion('SOURCE_UNAVAILABLE');
        const observed = await snapshots.catalog(current.result.sessionId, { motionRangeFor: { ...motionRange, ...identity } });
        if (!valid()) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED_OR_CONTEXT_CHANGED' };
        if (!observed.ok || !observed.motionRangeEvidence) return unknownMotion('FRAME_UNSUPPORTED');
        if (observed.motionRangeEvidence.status === 'unknown') return unknownMotion(observed.motionRangeEvidence.reason);
        const availability = await queryWindowsFileAvailability(sourcePath);
        if (!valid()) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED_OR_CONTEXT_CHANGED' };
        if (availability !== 'local') return unknownMotion('SOURCE_UNAVAILABLE_OR_CHANGED');
        const unchanged = await this.verifyLibrarySource(id);
        if (!valid()) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED_OR_CONTEXT_CHANGED' };
        const finalAvailability = await queryWindowsFileAvailability(sourcePath);
        if (!valid()) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED_OR_CONTEXT_CHANGED' };
        if (!unchanged || finalAvailability !== 'local' || !matchesSelectedSourceSync(sourcePath, pin.metadata, sourcePath))
          return unknownMotion('SOURCE_UNAVAILABLE_OR_CHANGED');
        const frameRate = current.result.details.document.frameRate;
        if (!(frameRate > 0) || !Number.isFinite(frameRate)) return unknownMotion('FRAME_RATE_UNKNOWN');
        const motion = summarizeFlaSourceMotion(observed.motionRangeEvidence, frameRate);
        if (!motion) return unknownMotion('MOTION_UNSUPPORTED');
        const first = motion.samples[0]!, last = motion.samples.at(-1)!;
        const context = { before: first.frameIndex > 0 ? first.frameIndex - 1 : null,
          after: last.frameIndex + 1 < frameCount ? last.frameIndex + 1 : null };
        if (cuts && selected.motionSelection && selected.motionOrigin) {
          if (cuts.some(cut => cut.startFrameIndex < first.frameIndex || cut.endFrameIndex > last.frameIndex))
            return { ok: false, code: 'INVALID_REQUEST', message: 'Inspect the extended interval before cutting.' };
          const target = selected.sourceTimelineIndex === undefined ? { libraryItemName: selected.libraryItemName }
            : { sourceTimelineIndex: selected.sourceTimelineIndex };
          const segments = cuts.map(({ label, startFrameIndex, endFrameIndex }) => {
            const samples = motion.samples.slice(startFrameIndex - first.frameIndex, endFrameIndex - first.frameIndex + 1);
            return { label, motion: summarizeFlaSourceMotion({ status: 'measured', occurrence: motion.occurrence, samples }, frameRate),
              nextCommand: { name: 'library.inspect', params: { ...selected.motionOrigin, ...target, expectedSource: pin.metadata,
                frameIndex: startFrameIndex, motionSelection: { ...selected.motionSelection, startFrameIndex, endFrameIndex } } } };
          });
          const adjacent = cuts.length > 1 && cuts.every((cut, i) => !i || cut.startFrameIndex === cuts[i - 1]!.endFrameIndex + 1);
          const begin = segments[0]!.nextCommand;
          const combinedNextCommand = adjacent ? { name: begin.name, params: { ...begin.params,
            motionSelection: { ...begin.params.motionSelection, endFrameIndex: cuts.at(-1)!.endFrameIndex } } } : undefined;
          return ok({ jobId: id, previewId, ...identity, frameCount, frameRate, context, segments, sourceDigest: pin.digest,
            ...(combinedNextCommand && { combinedNextCommand }) });
        }
        const range = FlaFrameSequenceRangeSchema.safeParse({ renderTargetId, startFrameIndex: first.frameIndex, endFrameIndex: last.frameIndex });
        return ok({ jobId: id, previewId, ...identity, renderTargetId, frameCount, frameRate,
          sourceDigest: pin.digest, sourceVersion: pin.metadata, range: motionRange, motion, context,
          ...(range.success && sequences && { nextCommand: { name: 'fla.inspect.sequence', params: { jobId: id, range: range.data } } }) });
      }
      const response = await snapshots.catalog(current.result.sessionId, {
        frameSuggestionsFor: { ...identity, search, offset },
      });
      if (!live(id) || selected.previewId !== previewId) return missing();
      if (!response.ok) return { ok: false, code: 'COMMAND_FAILED', message: response.message };
      const authored = response.frameSuggestions?.items ?? [];
      const end = frameCount - 1;
      const slots = Math.min(sampleLimit, frameCount);
      const samples = new Set<number>([0, end]);
      for (const entry of authored) {
        if (samples.size === slots) break;
        if (entry.label && entry.sourceFrameIndex <= end) samples.add(entry.sourceFrameIndex);
      }
      // Fill the largest gaps first, including when keyframes live only in children.
      while (samples.size < slots) {
        const positions = [...samples].sort((a, b) => a - b);
        let start = 0, gap = 0;
        for (let i = 1; i < positions.length; i++) {
          const width = positions[i]! - positions[i - 1]!;
          if (width > gap) { gap = width; start = positions[i - 1]!; }
        }
        if (gap < 2) break;
        samples.add(start + Math.round(gap / 2));
      }
      const frameRate = current.result.details.document.frameRate;
      return ok({ jobId: id, previewId, ...identity, renderTargetId, frameCount, frameRate,
        ...(frameRate > 0 ? { durationMs: Math.round(frameCount * 1000 / frameRate) } : {}),
        authored, nextOffset: response.frameSuggestions?.hasMore ? offset + authored.length : null,
        samples: [...samples].sort((a, b) => a - b) });
    },
    changeSymbolFrame(id: string, previewId: string, frameIndex: number): DesktopAutomationResult {
      const current = live(id);
      const symbol = current?.job.symbol;
      const shown = current?.job.shown?.get(previewId);
      if (!symbol || previewId !== symbol.previewId || !shown) return missing();
      if (shown.snapshot.target.selectedFrameIndex === frameIndex) return ok({ jobId: id, previewId });
      const next = this.preview(id, shown.snapshot.target.renderTargetId, frameIndex);
      if (next.ok && typeof next.data.previewId === 'string') {
        symbol.previewId = next.data.previewId;
        symbol.frameIndex = frameIndex;
      }
      return next;
    },
    /** Internal visual-query ownership only. Unlike an ordinary board, this
     * caller never publishes a live job or allows adoption. It carries the
     * exact start target and private resume ID, so it may stop its own active
     * parse/raster when permission expires, without releasing other work. */
    cancelEphemeralSymbol(id: string, owner: { resumeId: string; sourcePath: string; sourceVersion: string;
      selection: SymbolSelection; previewId?: string }): DesktopAutomationResult {
      const job = jobs.get(id), current = job?.symbol;
      if (!job || !current) return missing();
      const { code, libraryItemName, archiveEntry, sourceTimelineIndex, frameIndex } = current;
      const same = owner.selection;
      if (job.resume?.id !== owner.resumeId || job.sourcePath !== owner.sourcePath || job.expectedSourceVersion !== owner.sourceVersion ||
          !isDeepStrictEqual(job.resume.selection, same) || code !== same.code || libraryItemName !== same.libraryItemName ||
          archiveEntry !== same.archiveEntry || sourceTimelineIndex !== same.sourceTimelineIndex || frameIndex !== same.frameIndex ||
          (owner.previewId !== undefined && current.previewId !== owner.previewId) || hasOtherSymbolWork(job, current))
        return ok({ jobId: id, status: 'retained', accepted: false });
      if (!job.cancelled) release(job);
      job.cancelled = true;
      return ok({ jobId: id, status: 'cancelled', accepted: true });
    },
    cancelSymbol(id: string, board?: { resumeId: string; sourceVersion: string; previewId?: string }): DesktopAutomationResult {
      const job = jobs.get(id);
      if (!job?.symbol) return missing();
      // Board cleanup is not an explicit user cancellation. Its original
      // candidate must still own this exact settled preview, and a later
      // actor/part/sequence/preview selection must never be released.
      if (board && !job.cancelled && (!job.settled || job.resume?.id !== board.resumeId ||
          job.expectedSourceVersion !== board.sourceVersion || job.resume.selection.frameIndex !== job.symbol.frameIndex ||
          job.symbol.previewId !== board.previewId || hasOtherSymbolWork(job, job.symbol))) {
        return ok({ jobId: id, status: 'retained', accepted: false });
      }
      if (!job.cancelled) release(job);
      job.cancelled = true;
      return ok({ jobId: id, status: 'cancelled', accepted: true });
    },
    status(id: string, offset: number, limit: number): DesktopAutomationResult {
      const job = jobs.get(id);
      if (!job) return missing();
      if (job.cancelled) return ok({ jobId: id, status: 'cancelled' });
      if (!job.result) return ok({ jobId: id, status: 'running', startedAt: job.startedAt });
      if (!job.result.ok) return ok({ jobId: id, status: 'failed', error: job.result.error, diagnostics: job.result.diagnostics ?? [] });
      if (!service.getSession(job.result.sessionId)) {
        jobs.delete(id);
        return missing();
      }
      const { sessionId, candidates, details } = job.result;
      return ok({ jobId: id, status: 'completed', sessionId, ...details,
        total: candidates.length, offset, nextOffset: offset + limit < candidates.length ? offset + limit : null,
        candidates: candidates.slice(offset, offset + limit) });
    },
    castingEvidence(id: string, sourcePath: string, sourceVersion: string): FlaCastingEvidence | null {
      const current = live(id);
      if (!current || current.job.sourcePath !== sourcePath || !current.job.expectedSourceVersion) return null;
      const inspectedIdentity = splitSelectedSourceVersion(current.job.expectedSourceVersion);
      const displayedIdentity = splitSelectedSourceVersion(sourceVersion);
      if (inspectedIdentity.metadata !== displayedIdentity.metadata) return null;
      const session = service.getSession(current.result.sessionId);
      if (!session) return null;
      const { ir } = session;
      const sourceSha256 = session.originalSourceSha256 ?? ir.source.sha256;
      if (displayedIdentity.digest && displayedIdentity.digest !== sourceSha256) return null;
      let editableParts: CastingCapability = 'unverified';
      let partTarget: FlaCastingEvidence['partTarget'];
      for (const preview of [...(current.job.parts?.values() ?? [])].reverse()) {
        const response = preview.response;
        if (preview.purpose !== 'parts' || preview.cancelled || !response?.ok) continue;
        if (response.capability === 'WHOLE_IMAGE_ONLY' && !partTarget) {
          editableParts = 'unsupported';
          partTarget = preview.target;
        } else if (response.capability === 'EDITABLE_PARTS_READY' &&
            parts?.getPlan(response.planId, current.result.sessionId, preview.generation)) {
          editableParts = 'supported';
          partTarget = preview.target;
          break;
        }
      }
      const sequence = current.job.sequence;
      const provenSequence = sequence?.status === 'completed' && sequence.completedFrameCount >= 2 &&
        sequences?.store.isLatestAcceptedSequence(current.result.sessionId, sequence.id) &&
        Boolean(sequences.store.getConfirmedSequence(sequence.id));
      const authoredTweens: CastingCapability = ir.structure === undefined ? 'unverified'
        : ir.structure.tweenCount > 0 ? 'supported' : 'unsupported';
      return { symbolCount: ir.structure?.symbolCount ?? null, bitmapCount: ir.media.length,
        soundCount: ir.sounds?.length ?? null, videoCount: ir.videos?.length ?? null, authoredTweens, editableParts,
        renderedFrameSequence: provenSequence ? 'supported' : 'unverified',
        ...(partTarget ? { partTarget } : {}), ...(provenSequence ? { sequenceRange: sequence.range } : {}),
        sourceSha256 };
    },
    hasSnapshotPreview: Boolean(snapshots),
    hasVideo: Boolean(videos),
    videoSession(id: string, videoName: string): string | null {
      const current = live(id);
      return current?.result.candidates.some(candidate => candidate.kind === 'video' && candidate.name === videoName)
        ? current.result.sessionId : null;
    },
    startVideo(id: string, videoName: string, mode: FlaVideoPreviewRequest['mode']): DesktopAutomationResult {
      const current = live(id);
      if (!current || !current.result.candidates.some(candidate => candidate.kind === 'video' && candidate.name === videoName)) return missing();
      if (!videos) return { ok: false, code: 'UNAVAILABLE', message: 'The formal FLA video preview is unavailable.' };
      const { job, result } = current;
      if (job.video?.status === 'running') return { ok: false, code: 'UNAVAILABLE', message: 'Cancel or finish the current video preview first.' };
      const preview: NonNullable<Job['video']> = { id: randomUUID(), status: 'running' };
      job.video = preview;
      void videos.previewFromFlaSession({ sessionId: result.sessionId, requestId: preview.id, videoName, mode }).then(response => {
        if (preview.status !== 'running') return;
        preview.status = response.ok ? 'completed' : 'failed';
        preview.response = response;
      }, () => { if (preview.status === 'running') preview.status = 'failed'; });
      return ok({ jobId: id, previewId: preview.id, status: 'running' });
    },
    videoStatus(id: string, previewId: string): DesktopAutomationResult {
      const preview = live(id)?.job.video;
      if (!preview || preview.id !== previewId) return missing();
      const response = preview.response;
      return ok({ jobId: id, previewId, status: preview.status,
        ...(response?.ok ? { mimeType: response.mimeType, bytesBase64: Buffer.from(response.bytes.buffer, response.bytes.byteOffset, response.bytes.byteLength).toString('base64') }
          : preview.status === 'failed' ? { message: response?.message ?? 'The formal video preview failed.' } : {}),
      });
    },
    cancelVideo(id: string, previewId: string): DesktopAutomationResult {
      const current = live(id);
      const preview = current?.job.video;
      if (!current || !preview || preview.id !== previewId) return missing();
      if (preview.status === 'running' && videos?.cancelVideoPreview(current.result.sessionId, previewId)) preview.status = 'cancelled';
      return ok({ jobId: id, previewId, status: preview.status, accepted: preview.status === 'cancelled' });
    },
    hasFrameSequence: Boolean(sequences && snapshots),
    async motionChoices(id: string, previewId: string, signal: AbortSignal, cursor?: FlaMotionCursor,
      picked?: { address: string; frameIndex: number }) {
      const current = live(id);
      const symbol = current?.job.symbol;
      if (!current || !symbol || symbol.previewId !== previewId) return;
      const bytes = service.getSession(current.result.sessionId)?.sourceBytes;
      if (!bytes || !/\.fla$/iu.test(current.job.sourcePath) || symbol.archiveEntry) return;
      const execution = { shouldContinue: () => !signal.aborted && live(id)?.job === current.job && symbol.previewId === previewId,
        yieldToEventLoop: () => new Promise<void>(resolve => setImmediate(resolve)) };
      const prepared = await prepareFlaStaticSnapshotDisplaySource(bytes, 'catalog', execution);
      if (!prepared.ok || !execution.shouldContinue()) return;
      const target = motionTarget(symbol);
      const page = await discoverFlaSourceMotionRanges(prepared.source, execution, cursor, target, picked);
      if (!execution.shouldContinue() || !await this.verifyLibrarySource(id) || !execution.shouldContinue()) return;
      return { kind: 'motion-ranges' as const, next: page.next, items: page.rows.flatMap(({ query, motion }) => {
        const { occurrenceSymbol, sourceLayerName, startFrameIndex, endFrameIndex } = query;
        return sourceLayerName && occurrenceSymbol.length <= 500 && sourceLayerName.length <= 500
          ? [{ subject: { occurrenceSymbol, sourceLayerName, sourceAddress: motion.occurrence.sourceAddress,
            windowStart: startFrameIndex, windowEnd: endFrameIndex }, startFrameIndex, endFrameIndex,
            pathLength: motion.pathLength, turns: motion.turns, keyframes: motion.replay.keyframes }] : [];
      }).sort((a, b) => b.pathLength - a.pathLength) };
    },
    startSequence(id: string, range: FlaFrameSequenceRange, directorMotion?: SequenceJob['directorMotion']): DesktopAutomationResult {
      const current = live(id);
      if (!current) return missing();
      if (!sequences || !snapshots) return { ok: false, code: 'UNAVAILABLE', message: 'The formal FLA frame sequence renderer is unavailable.' };
      const { job, result } = current;
      const target = job.targets?.get(range.renderTargetId);
      if (!target) return { ok: false, code: 'NOT_FOUND', message: 'Read the FLA catalog page again before selecting the source range.' };
      if (job.symbol?.motionSelection && (!matchesSelection(target, job.symbol) ||
        range.startFrameIndex !== job.symbol.motionSelection.startFrameIndex || range.endFrameIndex !== job.symbol.motionSelection.endFrameIndex))
        return { ok: false, code: 'INVALID_REQUEST', message: 'Select a new motion candidate to change its source interval.' };
      if (range.endFrameIndex >= target.frameCount) return { ok: false, code: 'INVALID_REQUEST', message: 'The range exceeds the source frame count.' };
      if (job.sequence?.status === 'running') return { ok: false, code: 'UNAVAILABLE', message: 'Cancel or finish the current frame sequence first.' };
      if (job.sequence) sequences.store.releaseSequence(job.sequence.id);
      const sequence: SequenceJob = { id: randomUUID(), range, completedFrameCount: 0, status: 'running', directorMotion };
      job.sequence = sequence;
      const stopListening = sequences.store.subscribe(progress => {
        if (progress.sessionId === result.sessionId && progress.requestId === sequence.id) {
          sequence.completedFrameCount = progress.completedFrameCount;
        }
      });
      void sequences.render({ format: 'fla-frame-sequence-render', version: 1,
        requestId: sequence.id, sessionId: result.sessionId, range }, directorMotion?.isolatedAddress).then(response => {
        if (sequence.status !== 'running') return;
        if (response.ok) {
          sequence.completedFrameCount = response.items.length;
          sequence.status = 'completed';
        } else {
          sequence.error = response.error;
          sequence.status = response.error.code === 'SEQUENCE_CANCELLED' ? 'cancelled' : 'failed';
        }
      }, () => {
        if (sequence.status === 'running') {
          sequence.status = 'failed';
          sequence.error = { code: 'RENDER_FAILED', message: 'The formal frame sequence could not render.',
            requestId: sequence.id, completedFrameCount: sequence.completedFrameCount };
        }
      }).finally(stopListening);
      return ok({ jobId: id, sequenceId: sequence.id, status: 'running', range });
    },
    sequenceStatus(id: string, sequenceId: string): DesktopAutomationResult {
      const current = live(id);
      const sequence = current?.job.sequence;
      if (!current || !sequence || sequence.id !== sequenceId) return missing();
      if (sequence.status === 'completed' && (!sequences?.store.isLatestAcceptedSequence(current.result.sessionId, sequenceId) ||
          !sequences.store.getConfirmedSequence(sequenceId))) return missing();
      const symbol = current.job.symbol;
      const shown = symbol?.previewId && current.job.shown?.get(symbol.previewId);
      const selected = shown && shown.snapshot.target.renderTargetId === sequence.range.renderTargetId;
      return ok({ jobId: id, sequenceId, status: sequence.status, range: sequence.range,
        ...(selected && sequence.status === 'completed' ? { nextCommand: {
          name: 'fla.sequence.import', params: { jobId: id, sequenceId, mode: 'animation' },
        } } : {}),
        completedFrameCount: sequence.completedFrameCount, totalFrameCount: sequence.range.endFrameIndex - sequence.range.startFrameIndex + 1,
        ...(sequence.error ? { error: sequence.error } : {}) });
    },
    cancelSequence(id: string, sequenceId: string): DesktopAutomationResult {
      const current = live(id);
      const sequence = current?.job.sequence;
      if (!current || !sequence || sequence.id !== sequenceId) return missing();
      if (sequence.status === 'running' && sequences?.store.cancel(current.result.sessionId, sequenceId)) sequence.status = 'cancelled';
      return ok({ jobId: id, sequenceId, status: sequence.status, accepted: sequence.status === 'cancelled' });
    },
    rehearsalSource(id: string, sequenceId: string) {
      const current = live(id);
      const job = current?.job.sequence;
      if (!current || job?.id !== sequenceId || job.status !== 'completed' ||
          !sequences?.store.isLatestAcceptedSequence(current.result.sessionId, sequenceId)) return null;
      const frames = sequences.store.getConfirmedSequence(sequenceId);
      return frames && { frames, fps: current.result.details.document.frameRate };
    },
    sequenceManifest(id: string, sequenceId: string): DesktopFlaSequenceManifest | null {
      const current = live(id);
      const sequence = current?.job.sequence;
      if (!current || sequence?.id !== sequenceId || sequence.status !== 'completed' ||
          !sequences?.store.isLatestAcceptedSequence(current.result.sessionId, sequenceId)) return null;
      const frames = sequences.store.getConfirmedSequence(sequenceId);
      if (!frames || frames.length !== sequence.range.endFrameIndex - sequence.range.startFrameIndex + 1 ||
          frames.some((frame, index) => frame.frameIndex !== sequence.range.startFrameIndex + index)) return null;
      const { sourceLabel, sourceSha256 } = current.result.details;
      return { sessionId: current.result.sessionId, source: { basename: sourceLabel, sha256: sourceSha256 },
        range: sequence.range, sequence: { requestId: sequenceId,
          sha256EachFrame: frames.map(frame => frame.sha256),
          widthEachFrame: frames.map(frame => frame.width),
          heightEachFrame: frames.map(frame => frame.height),
          byteLengthEachFrame: frames.map(frame => frame.byteLength),
          targetRenderTargetIdEachFrame: frames.map(() => sequence.range.renderTargetId),
        } };
    },
    hasPartPreview: Boolean(parts && snapshots),
    async catalog(id: string, includeAuthoredStates: boolean, directory: FlaRenderableTargetCatalogOptions['directoryFor']): Promise<DesktopAutomationResult> {
      const current = live(id);
      if (!current) return missing();
      if (!snapshots) return { ok: false, code: 'UNAVAILABLE', message: 'The formal FLA snapshot renderer is unavailable.' };
      const { job, result } = current;
      const page = await snapshots.catalog(result.sessionId, { includeAuthoredStates, directoryFor: directory ?? { search: '', offset: 0 } });
      if (!live(id)) return missing();
      if (!page.ok) return page.code === 'SESSION_NOT_FOUND' ? missing() : { ok: false, code: 'COMMAND_FAILED', message: page.message };
      const items = page.directory?.items ?? [];
      const retained = job.targets ??= new Map();
      for (const { target } of items) {
        retained.delete(target.renderTargetId);
        retained.set(target.renderTargetId, target);
      }
      for (const key of retained.keys()) {
        if (retained.size <= 256) break;
        retained.delete(key);
      }
      return ok({ jobId: id, sessionId: result.sessionId, candidates: items.map(item => ({ ...item, status: 'unverified' })),
        total: page.directory?.total ?? 0, nextOffset: page.directory?.hasMore ? (directory?.offset ?? 0) + items.length : null });
    },
    preview(id: string, candidateId: string, frameIndex?: number, symbolVisibility?: FlaSymbolVisibility): DesktopAutomationResult {
      const current = live(id);
      if (!current) return missing();
      if (!snapshots) return { ok: false, code: 'UNAVAILABLE', message: 'The formal FLA snapshot renderer is unavailable.' };
      const { job, result } = current;
      const candidate = job.targets?.get(candidateId);
      if (!candidate) return { ok: false, code: 'NOT_FOUND', message: 'Read the FLA catalog page again before previewing this candidate.' };
      const selectedFrameIndex = frameIndex ?? candidate.selectedFrameIndex ?? 0;
      if (selectedFrameIndex >= candidate.frameCount) return { ok: false, code: 'INVALID_REQUEST', message: 'The frame is outside the selected source target.' };
      const target = { ...candidate, selectedFrameIndex };
      const rendered = renderSnapshot(job, result.sessionId, target, symbolVisibility);
      if (!rendered) return { ok: false, code: 'UNAVAILABLE', message: 'Too many FLA previews are currently running.' };
      return ok({ jobId: id, previewId: rendered.preview.id, status: 'running' });
    },
    previewStatus(id: string, previewId: string): DesktopAutomationResult {
      const current = live(id);
      const preview = findPreview(current?.job, previewId);
      if (!current || !preview) return missing();
      if (preview.cancelled) return ok({ jobId: id, previewId, status: 'cancelled' });
      if (!preview.response) return ok({ jobId: id, previewId, status: 'running' });
      if (!preview.response.ok) return ok({ jobId: id, previewId, status: 'failed', error: preview.response.error });
      const { maskWarning, ikPoseWarning, projectionWarning, symbolChoices } = preview.response;
      // The formal renderer owns the retained image. Do not offer stale data for commit.
      const confirmed = snapshots?.getConfirmedPreview(previewId);
      if (!confirmed || confirmed.sessionId !== current.result.sessionId) {
        const m = publicMetrics(current.job);
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `预览已过期（${preview.target.userLabel} F${preview.target.selectedFrameIndex ?? 0}，已完成 ${m.completedTargetCount}，已补取 ${m.refetchedCount}），可单独补取。`,
        };
      }
      const { pngBytes: bytes, width, height, sha256 } = confirmed;
      const { sourceLabel, sourceSha256 } = current.result.details;
      const snapshot = { source: { basename: sourceLabel, sha256: sourceSha256 }, target: preview.target,
        preview: { byteLength: bytes.byteLength, width, height, sha256 } };
      // Keep small receipts for delivered previews, never an extra PNG.
      rememberShown(current.job, previewId, { snapshot, symbolVisibility: preview.symbolVisibility });
      return ok({ jobId: id, previewId, status: 'completed',
        snapshot,
        ...(symbolChoices ? { symbolChoices } : {}),
        metrics: publicMetrics(current.job),
        mimeType: 'image/png', pngBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
        ...(maskWarning ? { maskWarning } : {}), ...(ikPoseWarning ? { ikPoseWarning } : {}),
        ...(projectionWarning ? { projectionWarning } : {}) });
    },
    cancelPreview(id: string, previewId: string): DesktopAutomationResult {
      const current = live(id);
      const preview = findPreview(current?.job, previewId);
      if (!preview) return missing();
      if (preview.cancelled) return ok({ jobId: id, previewId, status: 'cancelled', accepted: true });
      if (preview.response) return ok({ jobId: id, previewId, status: preview.response.ok ? 'completed' : 'failed', accepted: false });
      preview.cancelled = !preview.started || snapshots?.cancel({
        format: 'fla-static-snapshot-cancel', version: 1, requestId: previewId,
      }).accepted;
      return ok({ jobId: id, previewId, status: preview.cancelled ? 'cancelled' : 'running', accepted: Boolean(preview.cancelled) });
    },
    snapshotSession(id: string, previewId: string): string | null {
      const current = live(id);
      const preview = findPreview(current?.job, previewId);
      return current && !preview?.cancelled && preview?.response?.ok &&
        snapshots?.getConfirmedPreview(previewId) ? current.result.sessionId : null;
    },
    async refreshSnapshot(command: SnapshotImport) {
      const { jobId, previewId, inspectionSessionId, snapshot } = command;
      const current = live(jobId);
      if (!command.refreshExpired || !snapshots || !current || current.result.sessionId !== inspectionSessionId) return;
      const { job } = current;
      const shown = job.shown?.get(previewId);
      if (!shown || !isDeepStrictEqual(shown.snapshot, snapshot)) return;
      const existing = findPreview(job, previewId);
      if (existing && !existing.cancelled && existing.response?.ok && snapshots.getConfirmedPreview(previewId)) {
        ensureMetrics(job).reusedCount += 1;
        return previewId;
      }
      const selectedFrame = snapshot.target.selectedFrameIndex ?? 0;
      const sameTargetInFlight = [...(job.previews?.values() ?? [])].some(entry =>
        !entry.response && !entry.cancelled &&
        entry.target.renderTargetId === snapshot.target.renderTargetId &&
        (entry.target.selectedFrameIndex ?? 0) === selectedFrame);
      if (sameTargetInFlight) return;
      const rendered = renderSnapshot(job, inspectionSessionId, snapshot.target, shown.symbolVisibility, true);
      if (!rendered) return;
      const { preview, done } = rendered;
      await done;
      if (findPreview(live(jobId)?.job, preview.id) !== preview || preview.cancelled || !preview.response?.ok ||
          preview.response.sha256 !== snapshot.preview.sha256 || !snapshots.getConfirmedPreview(preview.id)) return;
      rememberShown(job, preview.id, shown);
      // Commit still checks the full identity, pinned pixels and Project revision.
      return preview.id;
    },
    startParts(id: string, candidateId: string, purpose: 'parts' | 'graphic-instance', frameIndex?: number,
      pick?: FlaPartPreviewRequest['pick']): DesktopAutomationResult {
      const current = live(id);
      if (!current) return missing();
      if (!parts) return { ok: false, code: 'UNAVAILABLE', message: 'The formal FLA Part preview is unavailable.' };
      const { job, result } = current;
      const target = job.targets?.get(candidateId);
      if (!target) return { ok: false, code: 'NOT_FOUND', message: 'Read the FLA catalog page again first.' };
      const selectedFrameIndex = frameIndex ?? (purpose === 'graphic-instance' && candidateId === job.symbol?.sceneId ? 0 : target.selectedFrameIndex ?? 0);
      if (selectedFrameIndex >= target.frameCount || (purpose === 'graphic-instance' && target.kind !== 'scene')) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'Choose an exact Scene frame for source-addressed Graphic occurrences.' };
      }
      const idPreview = randomUUID();
      const generation = job.partGeneration = (job.partGeneration ?? 0) + 1;
      const preview: PartPreview = { id: idPreview, generation, refetchGeneration: 0, purpose,
        target: { renderTargetId: candidateId, selectedFrameIndex } };
      const retained = job.parts ??= new Map<string, PartPreview>();
      for (const prior of retained.values()) {
        if (prior.target.renderTargetId === candidateId && prior.target.selectedFrameIndex === selectedFrameIndex) {
          parts.cancel({ format: 'fla-part-preview-cancel', version: 1, requestId: prior.id });
          retained.delete(prior.id);
        }
      }
      // Only the service evicts a sibling, after it holds a replacement. Allow one pending
      // receipt alongside the retained plans. Keep invalidated parts available for repair.
      if (retained.size >= FLA_PART_PREVIEW_LIMITS.maxHeldPlans) {
        for (const prior of retained.values()) {
          const receipt = prior.response;
          if (!receipt?.ok || receipt.capability === 'WHOLE_IMAGE_ONLY' ||
              !(receipt.capability === 'EDITABLE_PARTS_READY'
                ? parts.getPreviewParts(receipt.planId, result.sessionId, prior.generation)
                : parts.getPlan(receipt.planId, result.sessionId, prior.generation))) retained.delete(prior.id);
        }
      }
      retained.set(idPreview, preview);
      const shown = job.symbol?.previewId ? job.shown?.get(job.symbol.previewId)?.snapshot.target : undefined;
      const selectedSymbol = purpose === 'graphic-instance'
        ? candidateId === job.symbol?.sceneId && selectedFrameIndex === 0 ? job.symbol.libraryItemName : undefined
        : candidateId === shown?.renderTargetId && selectedFrameIndex === shown.selectedFrameIndex
          ? shown.sourceLibraryItemName ?? undefined : undefined;
      void parts.preview({
        format: 'fla-part-preview', version: 1, requestId: idPreview, sessionId: result.sessionId, generation,
        ...(purpose === 'graphic-instance' ? { purpose } : {}),
        ...(pick ? { pick } : {}),
        target: { renderTargetId: candidateId, selectedFrameIndex },
      }, selectedSymbol).then(response => {
        if (retained.get(idPreview) !== preview || preview.cancelled) return;
        if (response.ok && response.status === 'CHOICES_READY') { preview.failed = true; return; }
        // The service owns the editable PNGs, including any subsequent single-part refresh.
        if (response.ok && response.capability === 'EDITABLE_PARTS_READY') {
          const { ok, status, capability, planId, poseIdentity, target } = response;
          preview.response = { ok, status, capability, planId, poseIdentity, target };
        } else if (response.ok && response.capability === 'WHOLE_IMAGE_ONLY') {
          const { ok, status, capability, reason, canPickPart, stage, planId, poseIdentity } = response;
          preview.response = { ok, status, capability, reason, canPickPart, stage, planId, poseIdentity };
        } else preview.response = response;
      },
        () => { preview.failed = true; });
      return ok({ jobId: id, previewId: idPreview, status: 'running' });
    },
    partStatus(id: string, previewId: string, unitId?: string, includeVisibleBounds = false,
      chooser?: { thumbnail?: (bytes: Uint8Array, edge: number, crop?: NonNullable<PartBounds>) => string }): DesktopAutomationResult {
      const current = live(id);
      const preview = current?.job.parts?.get(previewId);
      if (!current || !preview || preview.id !== previewId) return missing();
      if (preview.cancelled) return ok({ jobId: id, previewId, status: 'cancelled' });
      if (preview.failed) return ok({ jobId: id, previewId, status: 'failed', error: { code: 'RENDER_FAILED', message: 'Part preview failed.' } });
      const response = preview.response;
      if (!response) return ok({ jobId: id, previewId, status: 'running' });
      if (!response.ok) return ok({ jobId: id, previewId, status: 'failed', error: response.error });
      const identity = { sessionId: current.result.sessionId, planId: response.planId, generation: preview.generation, poseIdentity: response.poseIdentity };
      const plan = parts?.getPlan(response.planId, current.result.sessionId, preview.generation);
      const symbol = current.job.symbol;
      const shown = symbol?.previewId ? current.job.shown?.get(symbol.previewId) : undefined;
      const root = preview.purpose === 'parts' && shown && plan?.target?.kind === 'graphic-symbol' &&
        plan.target.renderTargetId === shown.snapshot.target.renderTargetId &&
        plan.target.selectedFrameIndex === shown.snapshot.target.selectedFrameIndex
        ? { definitionCommand: { name: 'fla.graphic.import', params: { jobId: id, previewId,
          plan: { ...identity, unitId: FLA_DEFINITION_UNIT_ID } } } } : {};
      if (response.capability === 'WHOLE_IMAGE_ONLY') return ok({
        jobId: id, previewId, status: 'completed', capability: response.capability, reason: response.reason,
        ...root,
        ...(response.canPickPart ? { canPickPart: true, width: response.stage.width, height: response.stage.height } : {}),
      });
      const units = response.capability === 'EDITABLE_PARTS_READY'
        ? parts?.getPreviewParts(response.planId, current.result.sessionId, preview.generation)
        : plan && response.partPreviews;
      if (!units) return missing();
      const unit = unitId ? units.find(part => part.unitId === unitId) : undefined;
      if (unitId && !unit) return { ok: false, code: 'NOT_FOUND', message: 'The unit is not in the retained Part preview.' };
      const matching = shown && preview.purpose === 'graphic-instance' && preview.target.renderTargetId === symbol?.sceneId &&
        preview.target.selectedFrameIndex === 0
        ? plan?.units.filter(item => item.sourceKind === 'graphic-symbol-occurrence' &&
          item.sourceSymbolId === shown.snapshot.target.sourceLibraryItemName && item.occurrencePath.length === 1)
        : undefined;
      const selected = matching?.length === 1 ? matching[0] : undefined;
      const canPlace = selected && selected.sourceAddress && selected.selectedEffectiveChildFrameIndex === shown?.snapshot.target.selectedFrameIndex &&
        units.some(item => item.unitId === selected.unitId && item.sourceAddress === selected.sourceAddress && item.graphicInstanceImportable);
      const explicitScene = preview.purpose === 'graphic-instance' && !matching;
      // Only the window choosing an occurrence needs pictures. Reuse this exact
      // plan, including its compatibility filter and authored playback phase.
      if (chooser && plan && (explicitScene || (matching && matching.length > 1))) {
        const choices = new Map((matching ?? plan.units).map(item => [item.unitId, item]));
        const items = units.flatMap(part => {
          const item = choices.get(part.unitId);
          if (!item || !part.graphicInstanceImportable || !item.sourceSymbolId || !item.sourceAddress) return [];
          let pngBase64: string | undefined;
          try {
            pngBase64 = chooser.thumbnail?.(part.image.bytes, 192, visiblePartBounds(part.image) ?? undefined);
          } catch { /* A failed thumbnail leaves the layer and coordinates selectable. */ }
          return [{ unitId: part.unitId, name: item.sourceSymbolId, address: item.sourceAddress,
            layer: part.layerName, x: part.pivot?.x ?? item.worldTransform.tx, y: part.pivot?.y ?? item.worldTransform.ty,
            firstFrame: item.selectedEffectiveChildFrameIndex ?? 0, ...(pngBase64 && { pngBase64 }) }];
        });
        if (items.length) return ok({ status: 'completed', plan: identity, occurrences: {
          kind: 'occurrences', frameIndex: preview.target.selectedFrameIndex, items,
        } });
      }
      return ok({ jobId: id, previewId, status: 'completed', capability: response.capability,
        plan: identity, ...root,
        ...(explicitScene ? { selectionIssue: 'EXPLICIT_OCCURRENCE_REQUIRED' } : {}),
        ...(canPlace ? { nextCommand: { name: 'fla.graphic.import',
          params: { jobId: id, previewId, plan: { ...identity, unitId: selected.unitId } } } } : {}),
        ...(matching && !canPlace ? { selectionIssue: matching.length > 1 ? 'AMBIGUOUS_OCCURRENCE'
          : selected ? 'OCCURRENCE_NOT_COMPATIBLE' : 'NO_MATCHING_OCCURRENCE' } : {}),
        ...(plan && response.capability === 'EDITABLE_PARTS_READY' ? { confirmation: {
          confirmed: true, capability: response.capability, sessionId: current.result.sessionId, planId: response.planId,
          requestId: previewId, generation: preview.generation, poseIdentity: response.poseIdentity,
          target: { renderTargetId: response.target.renderTargetId, selectedFrameIndex: response.target.selectedFrameIndex },
        } } : {}),
        target: response.target, units: units.map(({ image, ...part }) => ({
          ...part, width: image.width, height: image.height,
          ...(explicitScene && part.graphicInstanceImportable === true ? { nextCommand: { name: 'fla.graphic.import',
            params: { jobId: id, previewId, plan: { ...identity, unitId: part.unitId } } } } : {}),
          ...(includeVisibleBounds && (part.partStatus === 'ready' || !part.partStatus)
            ? { visibleBounds: visiblePartBounds(image) } : {}),
        })),
        ...(unit && unit.partStatus !== 'invalidated' ? { image: { unitId: unit.unitId, ...partImage(unit.image.bytes) } } : {}) });
    },
    async refetchPart(id: string, previewId: string, unitId: string): Promise<DesktopAutomationResult> {
      const current = live(id);
      const preview = current?.job.parts?.get(previewId);
      const response = preview?.response;
      if (!current || !parts || !preview || preview.cancelled || !response?.ok ||
          response.capability !== 'EDITABLE_PARTS_READY' || !parts.getPreviewParts(response.planId,
            current.result.sessionId, preview.generation)?.some(unit => unit.unitId === unitId)) return missing();
      const generation = ++preview.refetchGeneration;
      const result = await parts.refetchPart({ format: 'fla-part-refetch', version: 1, requestId: randomUUID(),
        sessionId: current.result.sessionId, planId: response.planId, generation, unitId });
      if (live(id)?.job.parts?.get(previewId) !== preview || preview.cancelled || preview.refetchGeneration !== generation) return missing();
      if (!result.ok) return { ok: false, code: 'COMMAND_FAILED', message: result.error.message };
      return ok({ jobId: id, previewId, unitId, status: 'completed', rasterCount: result.rasterCount,
        refetchedUnitIds: result.refetchedUnitIds, image: { unitId, ...partImage(result.partPreview.image.bytes) },
        ...(result.reassembledPreview ? { reassembled: partImage(result.reassembledPreview.bytes) } : {}) });
    },
    cancelParts(id: string, previewId: string): DesktopAutomationResult {
      const preview = live(id)?.job.parts?.get(previewId);
      if (!preview || preview.id !== previewId) return missing();
      if (!preview.cancelled && parts?.cancel({ format: 'fla-part-preview-cancel', version: 1, requestId: previewId }).accepted) {
        preview.cancelled = true;
        delete preview.response;
      }
      return ok({ jobId: id, previewId, accepted: Boolean(preview.cancelled) });
    },
    ownsCharacterParts(id: string, previewId: string, confirmation: FlaCharacterCreateRequest['confirmation']): boolean {
      const current = live(id);
      const holder = current?.job.parts?.get(previewId);
      const response = holder?.response;
      if (!current || holder?.id !== previewId || holder.cancelled || !response?.ok ||
        response.capability !== 'EDITABLE_PARTS_READY' || confirmation.capability !== response.capability) return false;
      return confirmation.requestId === previewId && confirmation.sessionId === current.result.sessionId &&
        confirmation.generation === holder.generation && response.planId === confirmation.planId &&
        response.poseIdentity === confirmation.poseIdentity && response.target.renderTargetId === confirmation.target.renderTargetId &&
        response.target.selectedFrameIndex === confirmation.target.selectedFrameIndex &&
        Boolean(parts?.getPlan(confirmation.planId, confirmation.sessionId, confirmation.generation));
    },
    ownsGraphic(id: string, previewId: string, plan: FlaGraphicInstanceCommitRequest['plan']): boolean {
      const current = live(id);
      const holder = current?.job.parts?.get(previewId);
      const response = holder?.response;
      if (!current || holder?.id !== previewId || holder.cancelled || !response?.ok ||
          response.status !== 'PREVIEW_READY' || response.planId !== plan.planId || holder.generation !== plan.generation ||
          current.result.sessionId !== plan.sessionId || response.poseIdentity !== plan.poseIdentity) return false;
      const retained = parts?.getPlan(plan.planId, plan.sessionId, plan.generation);
      if (!retained) return false;
      if (plan.unitId === FLA_DEFINITION_UNIT_ID) {
        const symbol = current.job.symbol;
        const shown = symbol?.previewId ? current.job.shown?.get(symbol.previewId)?.snapshot.target : undefined;
        return holder.purpose === 'parts' && retained.target.kind === 'graphic-symbol' &&
          retained.target.renderTargetId === shown?.renderTargetId && retained.target.selectedFrameIndex === shown.selectedFrameIndex;
      }
      const units = response.capability === 'EDITABLE_PARTS_READY'
        ? parts?.getPreviewParts(response.planId, plan.sessionId, holder.generation)
        : response.capability === 'GRAPHIC_INSTANCES_READY' ? response.partPreviews : undefined;
      return !!units?.some(unit => unit.unitId === plan.unitId && unit.graphicInstanceImportable === true);
    },
    hasSound(sessionId: string, soundId: string): boolean {
      return [...jobs.values()].some(({ cancelled, result }) => !cancelled && result?.ok &&
        result.sessionId === sessionId && result.candidates.some(candidate => candidate.kind === 'sound' && candidate.id === soundId)) &&
        Boolean(service.getSession(sessionId));
    },
    cancel(id: string): DesktopAutomationResult {
      const job = jobs.get(id);
      if (!job) return missing();
      if (job.cancelled) return ok({ jobId: id, accepted: true, status: 'cancelled' });
      if (job.result) return ok({ jobId: id, accepted: false, status: job.result.ok ? 'completed' : 'failed' });
      release(job);
      job.cancelled = true;
      return ok({ jobId: id, accepted: true, status: 'cancelled' });
    },
    close(): void {
      for (const job of jobs.values()) {
        release(job);
        job.cancelled = true;
      }
      jobs.clear();
    },
  };
}
