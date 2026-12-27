import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ArsenalCardSchema, type ArsenalCard, type ArsenalFilter } from '../../shared/fla-library-api';
import { openLibraryRoot } from './desktop-automation-library';

// Only fixed user-facing diagnostics may cross the command boundary.
export class ShelfNotice extends Error {}

// Actor membership is shared by frames, never by similar-looking names or by a replacement file.
export function actorKey(source: Pick<ArsenalCard['candidate'], 'relativePath' | 'sourceVersion' | 'archiveEntry' | 'sourceTimelineIndex'>, name: string) {
  return JSON.stringify([source.relativePath, source.archiveEntry ?? null, source.sourceVersion, source.sourceTimelineIndex ?? name]);
}
export const symbolExpression = `json_array(json_extract(card,'$.candidate.relativePath'),
  json_extract(card,'$.candidate.archiveEntry'),json_extract(card,'$.candidate.sourceVersion'),
  coalesce(json_extract(card,'$.candidate.sourceTimelineIndex'),json_extract(card,'$.candidate.libraryItemName')))`;
export const sameSymbol = `root=? AND ${symbolExpression}=?`;

// Old cards used metadata alone. New cards keep the inspection digest inside
// the private database key, never in a renderer-provided field or thumbnail.
export function keyFor(candidate: ArsenalCard['candidate'], index: number, digest?: string) {
  const { relativePath, sourceVersion, archiveEntry, libraryItemName } = candidate;
  return JSON.stringify([relativePath, digest ? 'sha256:' + digest : sourceVersion, archiveEntry, candidate.sourceTimelineIndex ?? libraryItemName, index]);
}

export function savedDigest(card: ArsenalCard, identity: string) {
  const digest = /^sha256:([0-9a-f]{64})$/u.exec(String(JSON.parse(identity)[1]))?.[1];
  return digest && keyFor(card.candidate, card.frameIndex, digest) === identity ? digest : undefined;
}

export type ShelfRecord = { card: ArsenalCard; digest?: string; cover(): Uint8Array | undefined };
export type ShelfRecords = { items: ShelfRecord[]; filters: Pick<ArsenalFilter, 'group' | 'query'>[] };

// Snapshot user decisions only. Read a cover just before inserting or exporting
// that row, checking it hasn't changed while another file was being checked.
export async function savedShelf(db: DatabaseSync, directory: string, ids?: string[]): Promise<ShelfRecords> {
  if (!path.isAbsolute(directory)) throw new ShelfNotice('请选择完整的素材目录。');
  const root = await openLibraryRoot(directory).catch(() => path.resolve(directory));
  const image = db.prepare('SELECT image FROM choices WHERE root=? AND id=? AND card=? AND identity=?');
  const rows = db.prepare('SELECT id,card,identity FROM choices WHERE root=?' +
    (ids ? ' AND id IN (SELECT value FROM json_each(?))' : '') + ' ORDER BY rowid').all(root, ...(ids ? [JSON.stringify(ids)] : []));
  const filters = ids ? [] : db.prepare('SELECT category,query FROM saved_filters WHERE root=? ORDER BY rowid').all(root)
    .map(r => ({ group: r.category as ArsenalFilter['group'], query: String(r.query) }));
  if (!rows.length && !filters.length) throw new ShelfNotice('原目录没有可迁移的选集。');
  return { filters, items: rows.map(r => {
    const card = ArsenalCardSchema.parse(JSON.parse(String(r.card)));
    return { card, digest: savedDigest(card, String(r.identity)), cover() {
      const bytes = image.get(root, r.id!, r.card!, r.identity!)?.image;
      return bytes instanceof Uint8Array ? bytes : undefined;
    } };
  }) };
}
