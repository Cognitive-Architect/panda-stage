import type { ExportLoadFormalRequest } from '../shared/export-types';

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

/** Retains only the current formal media generation. Main supplies the
 * complete frozen bytes on every load: project/asset identity alone is not
 * enough to keep a decoded resource after a handoff. */
export class FormalImageUrls {
  private projectId: string | undefined;
  private entries = new Map<string, Entry>();

  constructor(
    private readonly create = (bytes: Media['bytes'], mimeType: Media['mimeType']) =>
      URL.createObjectURL(new Blob([bytes], { type: mimeType })),
    private readonly revoke = (url: string) => URL.revokeObjectURL(url),
  ) {}

  replace(projectId: string, media: readonly Media[]): Readonly<Record<string, string>> {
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
    this.entries = next;
    this.projectId = projectId;
    return Object.fromEntries([...next].map(([assetId, entry]) => [assetId, entry.url]));
  }

  clear(): void {
    for (const entry of this.entries.values()) this.revoke(entry.url);
    this.entries.clear();
    this.projectId = undefined;
  }
}
