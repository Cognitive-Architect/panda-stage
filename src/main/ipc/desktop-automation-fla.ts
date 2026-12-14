import { randomUUID } from 'node:crypto';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { FlaInspectionResponse } from '../../shared/fla-import-api';
import type { FlaRenderTarget, FlaRenderableTargetCatalogOptions, FlaStaticSnapshotPreviewResponse } from '../../shared/fla-static-snapshot-api';
import type { FlaStaticSnapshotRenderSession } from '../services/fla-static-snapshot-render-session';
import type { FlaImportService } from '../services/FlaImportService';

type Job = {
  id: string;
  startedAt: number;
  cancelled: boolean;
  settled: boolean;
  result?: ReturnType<typeof inspectionReceipt>;
  targets?: Map<string, FlaRenderTarget>;
  preview?: { id: string; target: FlaRenderTarget; response?: FlaStaticSnapshotPreviewResponse; cancelled?: boolean };

};

const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const missing = (): DesktopAutomationResult => ({ ok: false, code: 'NOT_FOUND', message: 'FLA inspection is no longer available.' });
const MAX_RETAINED_RECEIPTS = 4;

function inspectionReceipt(result: FlaInspectionResponse) {
  if (!result.ok) return result;
  const { ir, sessionId, diagnostics, trace } = result;
  const raster = ir.media.map(({ id, name, width, height }) => ({ id, name, width, height, kind: 'raster' }));
  const sounds = (ir.sounds ?? []).map(({ id, name, format }) => ({ id, name, format, kind: 'sound' }));
  return { ok: true as const, sessionId, candidates: [...raster, ...sounds],
    details: { sourceLabel: ir.source.basename, sourceSha256: ir.source.sha256,
      document: ir.document, summary: ir.summary, ...(ir.structure ? { structure: ir.structure } : {}),
      ...(trace ? { ingestMode: trace.ingestMode } : {}),
      diagnostics: diagnostics ?? [], compatibility: ir.compatibility.slice(0, 25), compatibilityCount: ir.compatibility.length } };
}

/** Only receipts are owned here. The existing FLA inspector owns parsing and session lifetime. */
export function createDesktopFlaInspectionJobs(service: Pick<FlaImportService, 'inspectSource' | 'cancel' | 'getSession'>,
  snapshots?: Pick<FlaStaticSnapshotRenderSession, 'catalog' | 'preview' | 'cancel' | 'getConfirmedPreview'>) {
  const jobs = new Map<string, Job>();
  function live(id: string) {
    const job = jobs.get(id);
    const result = job?.result;
    return job && !job.cancelled && result?.ok && service.getSession(result.sessionId) ? { job, result } : null;
  }
  function release(job: Job) {
    if (job.preview && !job.preview.response) snapshots?.cancel({
      format: 'fla-static-snapshot-cancel', version: 1, requestId: job.preview.id,
    });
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
  return {
    start(sourcePath: string): DesktopAutomationResult {
      if ([...jobs.values()].some(job => !job.settled)) {
        return { ok: false, code: 'UNAVAILABLE', message: 'Another desktop FLA inspection is running.' };
      }
      prune();
      const job: Job = { id: randomUUID(), startedAt: Date.now(), cancelled: false, settled: false };
      jobs.set(job.id, job);
      void Promise.resolve().then(() => job.cancelled ? undefined : service.inspectSource(sourcePath, job.id)).then(
        result => {
          job.settled = true;
          if (job.cancelled) {
            if (result?.ok) service.cancel({ sessionId: result.sessionId });
          } else if (result) job.result = inspectionReceipt(result);
        },
        () => {
          job.settled = true;
          if (!job.cancelled) job.result = { ok: false, error: { code: 'PARSER_CRASH', message: 'FLA inspection did not complete.' } };
        },
      );
      return ok({ jobId: job.id, status: 'running', startedAt: job.startedAt });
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
    hasSnapshotPreview: Boolean(snapshots),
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
    preview(id: string, candidateId: string, frameIndex?: number): DesktopAutomationResult {
      const current = live(id);
      if (!current) return missing();
      if (!snapshots) return { ok: false, code: 'UNAVAILABLE', message: 'The formal FLA snapshot renderer is unavailable.' };
      const { job, result } = current;
      const candidate = job.targets?.get(candidateId);
      if (!candidate) return { ok: false, code: 'NOT_FOUND', message: 'Read the FLA catalog page again before previewing this candidate.' };
      const selectedFrameIndex = frameIndex ?? candidate.selectedFrameIndex ?? 0;
      if (selectedFrameIndex >= candidate.frameCount) return { ok: false, code: 'INVALID_REQUEST', message: 'The frame is outside the selected source target.' };
      const previewId = randomUUID();
      const target = { ...candidate, selectedFrameIndex };
      const preview: NonNullable<Job['preview']> = { id: previewId, target };
      job.preview = preview;
      void snapshots.preview({ format: 'fla-static-snapshot-preview', version: 1, requestId: previewId,
        sessionId: result.sessionId, target }).then(response => { preview.response = response; },
        () => { preview.response = { ok: false, error: { requestId: previewId, code: 'RENDER_FAILED', message: 'The formal preview failed.' } }; });
      return ok({ jobId: id, previewId, status: 'running' });
    },
    previewStatus(id: string, previewId: string): DesktopAutomationResult {
      const current = live(id);
      const preview = current?.job.preview;
      if (!current || !preview || preview.id !== previewId) return missing();
      if (preview.cancelled) return ok({ jobId: id, previewId, status: 'cancelled' });
      if (!preview.response) return ok({ jobId: id, previewId, status: 'running' });
      if (!preview.response.ok) return ok({ jobId: id, previewId, status: 'failed', error: preview.response.error });
      const { bytes, width, height, sha256, maskWarning, ikPoseWarning, projectionWarning } = preview.response;
      // The formal renderer owns the retained image. Do not offer stale data for commit.
      if (!snapshots?.getConfirmedPreview(previewId)) return missing();
      const { sourceLabel, sourceSha256 } = current.result.details;
      return ok({ jobId: id, previewId, status: 'completed',
        snapshot: { source: { basename: sourceLabel, sha256: sourceSha256 }, target: preview.target,
          preview: { byteLength: bytes.byteLength, width, height, sha256 } },
        mimeType: 'image/png', pngBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
        ...(maskWarning ? { maskWarning } : {}), ...(ikPoseWarning ? { ikPoseWarning } : {}),
        ...(projectionWarning ? { projectionWarning } : {}) });
    },
    cancelPreview(id: string, previewId: string): DesktopAutomationResult {
      const preview = live(id)?.job.preview;
      if (!preview || preview.id !== previewId) return missing();
      if (preview.cancelled) return ok({ jobId: id, previewId, status: 'cancelled', accepted: true });
      if (preview.response) return ok({ jobId: id, previewId, status: preview.response.ok ? 'completed' : 'failed', accepted: false });
      const cancelled = snapshots?.cancel({ format: 'fla-static-snapshot-cancel', version: 1, requestId: previewId });
      preview.cancelled = cancelled?.accepted;
      return ok({ jobId: id, previewId, status: preview.cancelled ? 'cancelled' : 'running', accepted: Boolean(preview.cancelled) });
    },
    snapshotSession(id: string, previewId: string): string | null {
      const current = live(id);
      const preview = current?.job.preview;
      return current && !preview?.cancelled && preview?.id === previewId && preview.response?.ok &&
        snapshots?.getConfirmedPreview(previewId) ? current.result.sessionId : null;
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
