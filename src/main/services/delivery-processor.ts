import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { ReviewTarget, ReviewWork } from '../../shared/export-review';
import { readDeliveryIdentity, sameTargetIdentity } from './ExportPreparationService';
import { DeliveryError } from './delivery-review';
import type { FileSystemService } from './FileSystemService';
import type { FFmpegAdapter } from './FFmpegAdapter';
import { deliveryMedia } from './delivery-media';

export const derivativeExtension = (target: ReviewTarget) =>
  target.kind === 'still' ? '.png' : target.kind === 'audio' ? '.wav' : target.kind === 'compare' ? '.mp4' : '';

export async function verifyReviewSources(work: ReviewWork) {
  for (const master of [work.master, work.previous]) {
    if (!master) continue;
    const observed = await readDeliveryIdentity(master.identity.canonicalPath).catch(() => null);
    if (!sameTargetIdentity(master.identity, observed)) throw new DeliveryError('SOURCE_FILE_CHANGED');
  }
}

type FileAccess = Pick<FileSystemService, 'prepareFormalOutput' | 'commitFormalOutputNoReplace' |
  'cleanupFinalOutputStaging' | 'createFinalOutputStagingPath'>;

/** Only the encrypted queue can identify inputs. Sibling outputs use the
 * regular staging path and final no-replace publication. */
export function deliveryProcessor(files: FileAccess, adapter: Pick<FFmpegAdapter, 'processDelivery' | 'probeVideo'>) {
  return async (jobId: string, work: ReviewWork, output: string, signal: AbortSignal, publishing: () => void) => {
    const ext = derivativeExtension(work.target);
    await verifyReviewSources(work);
    signal.throwIfAborted();
    if (!ext) {
      const review = await adapter.processDelivery(work, '', signal);
      await verifyReviewSources(work);
      signal.throwIfAborted();
      return { review };
    }
    if (!path.isAbsolute(output) || path.extname(output).toLowerCase() !== ext) throw new DeliveryError('INVALID_OUTPUT');
    const target = await files.prepareFormalOutput(output, false);
    const staging = files.createFinalOutputStagingPath(jobId, target).replace(/\.mp4$/iu, ext);
    let committed = false;
    try {
      const review = await adapter.processDelivery(work, staging, signal);
      await verifyReviewSources(work);
      signal.throwIfAborted();
      if (review.excerpts?.length === 0) return { review };
      const file = await lstat(staging);
      if (!file.isFile() || file.isSymbolicLink() || !file.size) throw new DeliveryError('MEDIA_PROCESSING_FAILED');
      const media = work.target.kind === 'compare' ? deliveryMedia(await adapter.probeVideo(staging, signal)) : undefined;
      signal.throwIfAborted();
      publishing();
      await files.commitFormalOutputNoReplace(staging, target);
      committed = true;
      return { review, media, published: true };
    } finally {
      if (!committed) await files.cleanupFinalOutputStaging(staging);
    }
  };
}
export type DeliveryProcessor = ReturnType<typeof deliveryProcessor>;
