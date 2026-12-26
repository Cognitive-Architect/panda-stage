import { releaseExportBuffer } from '../shared/release-export-buffer';
import type { ExportLoadFormalRequest, RetainedFormalMedia } from '../shared/export-types';

type Media = ExportLoadFormalRequest['media'][number];
type Entry = { media: Media; url: string };

function sameImage(a: Media, b: Media): boolean {
  if (a.mimeType !== b.mimeType || a.bytes.length !== b.bytes.length) return false;
  if (a.bytes === b.bytes) return true;
  const left = new DataView(a.bytes.buffer, a.bytes.byteOffset, a.bytes.byteLength);
  const right = new DataView(b.bytes.buffer, b.bytes.byteOffset, b.bytes.byteLength);
  let i = 0;
  for (; i + 4 <= left.byteLength; i += 4) if (left.getUint32(i) !== right.getUint32(i)) return false;
  for (; i < left.byteLength; i++) if (left.getUint8(i) !== right.getUint8(i)) return false;
  return true;
}

/** Retains one formal media generation. Only the previous acknowledged
 * Job/Project can supply an omitted image, and only as explicitly named. */
export class FormalImageUrls {
  private projectId: string | undefined;
  private jobId: string | undefined;
  private acknowledgedJobId: string | undefined;
  private entries = new Map<string, Entry>();

  constructor(
    private readonly create = (bytes: Media['bytes'], mimeType: Media['mimeType']) =>
      URL.createObjectURL(new Blob([bytes], { type: mimeType })),
    private readonly revoke = (url: string) => URL.revokeObjectURL(url),
  ) {}

  expand(projectId: string, media: Media[], retained?: RetainedFormalMedia): Media[] | null {
    if (!retained) return media;
    if (this.projectId !== projectId || retained.projectId !== projectId ||
      this.acknowledgedJobId !== retained.fromJobId) return null;
    const full = [...media];
    const ids = new Set(media.map(item => item.assetId));
    for (const item of retained.assets) {
      const old = this.entries.get(item.assetId)?.media;
      if (!old || ids.has(item.assetId) || old.mimeType !== item.mimeType || old.bytes.byteLength !== item.byteLength) return null;
      ids.add(item.assetId);
      full.push(old);
    }
    return full;
  }

  acknowledge(jobId: string): void {
    if (this.jobId === jobId) this.acknowledgedJobId = jobId;
  }

  replace(projectId: string, media: readonly Media[], jobId?: string, releaseSources = false): Readonly<Record<string, string>> {
    const previous = this.entries;
    const sameProject = this.projectId === projectId;
    const next = new Map<string, Entry>();
    const newlyCreated: string[] = [];
    try {
      for (const item of new Map(media.map(item => [item.assetId, item])).values()) {
        const old = sameProject ? previous.get(item.assetId) : undefined;
        if (old && sameImage(old.media, item)) next.set(item.assetId, { media: item, url: old.url });
        else {
          const url = this.create(item.bytes, item.mimeType);
          newlyCreated.push(url);
          next.set(item.assetId, { media: item, url });
        }
      }
    } catch (error) {
      newlyCreated.forEach(url => this.revoke(url));
      throw error;
    }
    for (const [id, entry] of previous) {
      if (entry.url !== next.get(id)?.url) this.revoke(entry.url);
    }
    // Blob has snapshotted the bytes. Only the sender knows whether a
    // future job may reuse this generation, so retention is the default.
    if (releaseSources) {
      for (const { bytes } of media) releaseExportBuffer(bytes);
    }
    this.entries = next;
    this.projectId = projectId;
    this.jobId = jobId;
    this.acknowledgedJobId = undefined;
    return Object.fromEntries([...next].map(([assetId, entry]) => [assetId, entry.url]));
  }

  clear(): void {
    for (const entry of this.entries.values()) this.revoke(entry.url);
    this.entries.clear();
    this.projectId = undefined;
    this.jobId = undefined;
    this.acknowledgedJobId = undefined;
  }
}
