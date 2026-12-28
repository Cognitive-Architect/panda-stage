import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { LibraryInspectionCandidateSchema } from '../../shared/desktop-automation-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import { inspectDesktopLibrary } from './desktop-automation-library';
import { splitSelectedSourceVersion } from '../services/selected-source-version';

export type FlaVisualCandidate = z.infer<typeof LibraryInspectionCandidateSchema>;
export type FlaVisualJobs = ReturnType<typeof createDesktopFlaInspectionJobs>;

/** Only a real, confirmed native FLA frame is an input to visual ranking.
 * This request owns one temporary inspector selection, never a shelf entry,
 * and cannot release another caller's changed or retained candidate. */
export async function sampleFlaForVisual(candidate: FlaVisualCandidate, canonicalSource: string,
  jobs: FlaVisualJobs, signal: AbortSignal, deadline: number, allowed: (source: string) => boolean) {
  const resumeId = randomUUID();
  let jobId: string | undefined, previewId: string | undefined, selectedVersion: string | undefined;
  let originalSelection: Parameters<FlaVisualJobs['start']>[2];
  let sample: { png: Buffer; sourceVersion: string; selectedVersion: string; sourceDigest: string; frameIndex: number; frameCount: number } | undefined;
  let failure: unknown, ownershipChanged = false;
  const check = () => {
    signal.throwIfAborted();
    if (!allowed(canonicalSource)) throw Error('AGENT_PREVIEW_DISABLED');
    if (performance.now() > deadline) throw Error('VISUAL_TIME_LIMIT');
  };
  try {
    check();
    if (jobs.hasActiveInspection()) throw Error('INSPECTOR_BUSY');
    const started = await inspectDesktopLibrary({ name: 'library.inspect', ...candidate, resume: { id: resumeId } }, signal,
      (source, version, target, id) => {
        check();
        if (source !== canonicalSource) return { ok: false, code: 'INVALID_REQUEST', message: 'SOURCE_CHANGED' };
        selectedVersion = version;
        originalSelection = { ...target };
        return jobs.start(source, version, target, id);
      }, source => source === canonicalSource && allowed(source));
    if (!started.ok || typeof started.data.jobId !== 'string') throw Error(!started.ok && started.message === 'SOURCE_CHANGED' ? 'SOURCE_CHANGED' : 'FLA_INSPECTION_UNAVAILABLE');
    jobId = started.data.jobId;
    let status = jobs.symbolStatus(jobId);
    while (status.ok && status.data.status === 'running') {
      check();
      await new Promise<void>(resolve => setTimeout(resolve, 50));
      status = jobs.symbolStatus(jobId);
    }
    if (status.ok && typeof status.data.previewId === 'string') previewId = status.data.previewId;
    check();
    if (!status.ok || status.data.status !== 'completed' || !previewId || !selectedVersion) throw Error('FLA_PREVIEW_UNAVAILABLE');
    const selected = jobs.shelfSelection(jobId, previewId);
    const pin = splitSelectedSourceVersion(selectedVersion);
    if (!selected || selected.sourcePath !== canonicalSource || selected.sourceVersion !== pin.metadata || !pin.digest ||
        selected.sourceDigest !== pin.digest || selected.archiveEntry !== candidate.archiveEntry ||
        selected.sourceTimelineIndex !== candidate.sourceTimelineIndex ||
        selected.libraryItemName !== (candidate.libraryItemName ?? `第 ${candidate.sourceTimelineIndex! + 1} 场`) ||
        selected.frameIndex !== (candidate.frameIndex ?? 0) || !await jobs.verifyLibrarySource(jobId)) throw Error('SELECTION_CHANGED');
    check();
    sample = { png: Buffer.from(selected.pngBase64, 'base64'), sourceVersion: selected.sourceVersion, selectedVersion,
      sourceDigest: pin.digest, frameIndex: selected.frameIndex, frameCount: selected.frameCount };
  } catch (error) { failure = error; } finally {
    if (jobId && selectedVersion && originalSelection) {
      const stopped = jobs.cancelEphemeralSymbol(jobId, { resumeId, sourcePath: canonicalSource,
        sourceVersion: selectedVersion, selection: originalSelection, previewId });
      ownershipChanged = !stopped.ok || stopped.data.accepted !== true;
    }
  }
  if (ownershipChanged) throw Error('INSPECTION_OWNERSHIP_CHANGED');
  if (!sample) throw failure ?? Error('FLA_PREVIEW_UNAVAILABLE');
  return sample;
}
