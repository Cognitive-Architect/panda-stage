import { randomUUID } from 'node:crypto';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { FlaInspectionResponse } from '../../shared/fla-import-api';
import type { FlaImportService } from '../services/FlaImportService';

type Job = {
  id: string;
  startedAt: number;
  cancelled: boolean;
  settled: boolean;
  result?: ReturnType<typeof inspectionReceipt>;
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
export function createDesktopFlaInspectionJobs(service: Pick<FlaImportService, 'inspectSource' | 'cancel' | 'getSession'>) {
  const jobs = new Map<string, Job>();
  function release(job: Job) {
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
