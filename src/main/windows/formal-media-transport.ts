import { createHash } from 'node:crypto';
import {
  MAX_RETAINED_FORMAL_MEDIA_BYTES, MAX_RETAINED_FORMAL_MEDIA_ENTRIES,
  type ExportLoadFormalRequest, type HiddenExportLoadFormalRequest, type RetainedFormalMedia,
} from '../../shared/export-types';

type Entry = RetainedFormalMedia['assets'][number];
type Fingerprint = Entry & { sha256: string };
export type FormalMediaLineage = { jobId: string; projectId: string; entries: ReadonlyMap<string, Fingerprint> };

/** Holds only exact digests/identities, not another copy of any image. */
export function planFormalMediaTransport(request: ExportLoadFormalRequest, previous: FormalMediaLineage | undefined): {
  request: HiddenExportLoadFormalRequest; next?: FormalMediaLineage;
} {
  const projectId = request.project.id;
  const entries = new Map<string, Fingerprint>();
  let budget = MAX_RETAINED_FORMAL_MEDIA_BYTES;
  const ids = new Set(request.media.map(asset => asset.assetId));
  if (!projectId || ids.size !== request.media.length) return { request, next: undefined };
  for (const { assetId, mimeType, bytes } of request.media) {
    if (entries.size >= MAX_RETAINED_FORMAL_MEDIA_ENTRIES) break;
    if (bytes.byteLength > budget) continue;
    budget -= bytes.byteLength;
    entries.set(assetId, { assetId, mimeType, byteLength: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const next = { jobId: request.jobId, projectId, entries };
  if (!previous || previous.projectId !== projectId || previous.jobId === request.jobId) return { request, next };
  const inherited: Entry[] = [];
  for (const { assetId, mimeType, byteLength, sha256 } of entries.values()) {
    const old = previous.entries.get(assetId);
    if (old?.mimeType === mimeType && old.byteLength === byteLength && old.sha256 === sha256) {
      inherited.push({ assetId, mimeType, byteLength });
      ids.delete(assetId);
    }
  }
  if (!inherited.length) return { request, next };
  const outgoing: HiddenExportLoadFormalRequest = {
    ...request, media: request.media.filter(asset => ids.has(asset.assetId)),
    retainedMedia: { fromJobId: previous.jobId, projectId, assets: inherited },
  };
  return { request: outgoing, next };
}
