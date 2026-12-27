import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ArsenalCardSchema, type ArsenalCard, type ArsenalShelfAction, type FlaLibraryResult } from '../../shared/fla-library-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import { openLibraryRoot } from './desktop-automation-library';
import { isLibraryDescendant } from './desktop-automation-library-index';

type Selector = ReturnType<typeof createDesktopFlaInspectionJobs>['shelfSelection'];
type Response = Extract<FlaLibraryResult, { kind: 'shelf' | 'thumbnail' }>;
export type ArsenalShelf = ReturnType<typeof createArsenalShelf>;
const groups = {
  active: " AND json_extract(card, '$.decision') IN ('keep','locked')",
  excluded: " AND json_extract(card, '$.decision')='exclude'",
  approved: " AND json_extract(card, '$.approved')=1",
  favorites: " AND json_extract(card, '$.favorite')=1",
};

async function reduce(pngBase64: string) {
  const { nativeImage } = await import('electron');
  const image = nativeImage.createFromBuffer(Buffer.from(pngBase64, 'base64'));
  if (image.isEmpty()) throw Error('未取得这张图，请重选。');
  const { width, height } = image.getSize();
  if (Math.max(width, height) <= 384) return image.toPNG();
  return image.resize(width > height ? { width: 384 } : { height: 384 }).toPNG();
}

// Unlike the search indexes these records are user choices. Keep them in a
// separate, durable database. No directory is created alongside source files.
export function createArsenalShelf(userData: string, thumbnail = reduce) {
  let handle: DatabaseSync | undefined;
  function database() {
    if (handle) return handle;
    const file = path.join(userData, 'arsenal-choices-v1.sqlite');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    const sqlite = process.getBuiltinModule('node:sqlite');
    if (!sqlite || (stat && !stat.isFile())) throw Error('本机选集暂不可用。');
    const db = new sqlite.DatabaseSync(file);
    try {
      db.exec(`PRAGMA trusted_schema=OFF;
        CREATE TABLE IF NOT EXISTS choices (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, identity TEXT NOT NULL, card TEXT NOT NULL,
          image BLOB NOT NULL, UNIQUE(root,identity)
        ) STRICT;`);
      handle = db;
      return db;
    } catch (e) { db.close(); throw e; }
  }

  async function run(directory: string, action: ArsenalShelfAction, source: ArsenalCard['source'],
    select?: Selector): Promise<Response> {
    const root = await openLibraryRoot(directory);
    const db = database();
    if (action.type === 'list') {
      const offset = action.offset ?? 0;
      const group = action.group ? groups[action.group] : '';
      const rows = db.prepare('SELECT card FROM choices WHERE root=?' + group + ' ORDER BY rowid DESC LIMIT 49 OFFSET ?')
        .all(root, offset);
      return { kind: 'shelf', items: rows.slice(0, 48).map(r => ArsenalCardSchema.parse(JSON.parse(String(r.card)))),
        next: rows.length > 48 ? offset + 48 : null };
    }
    if (action.type === 'cover') {
      const row = db.prepare('SELECT image FROM choices WHERE root=? AND id=?').get(root, action.id);
      if (!(row?.image instanceof Uint8Array)) throw Error('未找到候选图。');
      return { kind: 'thumbnail', pngBase64: Buffer.from(row.image).toString('base64') };
    }
    if (action.type === 'edit') {
      const row = db.prepare('SELECT card FROM choices WHERE root=? AND id=?').get(root, action.id);
      if (!row) throw Error('候选已变化，请刷新选集。');
      const card = ArsenalCardSchema.parse({ ...JSON.parse(String(row.card)), ...action.change });
      db.prepare('UPDATE choices SET card=? WHERE root=? AND id=?').run(JSON.stringify(card), root, action.id);
      return { kind: 'shelf', items: [card], next: null };
    }
    const item = select?.(action.jobId, action.previewId);
    if (!item || !isLibraryDescendant(root, item.sourcePath)) throw Error('请先预览当前目录中的元件。');
    const relativePath = path.relative(root, item.sourcePath).split(path.sep).join('/');
    const { sourceVersion, archiveEntry, libraryItemName, code, frameIndex, frameCount } = item;
    const identity = JSON.stringify([relativePath, sourceVersion, archiveEntry, libraryItemName, frameIndex]);
    const lookup = db.prepare('SELECT card FROM choices WHERE root=? AND identity=?');
    let row = lookup.get(root, identity);
    if (!row) {
      const card = ArsenalCardSchema.parse({ id: randomUUID(), source, frameIndex, frameCount, decision: 'keep',
        favorite: false, approved: false, note: '', tags: [],
        candidate: { relativePath, sourceVersion, archiveEntry, libraryItemName, code } });
      const image = await thumbnail(item.pngBase64);
      db.prepare('INSERT INTO choices(id,root,identity,card,image) VALUES(?,?,?,?,?) ON CONFLICT(root,identity) DO NOTHING')
        .run(card.id, root, identity, JSON.stringify(card), image);
      row = lookup.get(root, identity);
    }
    const card = ArsenalCardSchema.parse(JSON.parse(String(row?.card)));
    // A repeated recommendation must not reverse the director's decision.
    if (source === 'director' && card.decision === 'none') {
      card.decision = 'keep';
      db.prepare('UPDATE choices SET card=? WHERE root=? AND id=?').run(JSON.stringify(card), root, card.id);
    }
    return { kind: 'shelf', items: [card], next: null };
  }
  return { run, close() { handle?.close(); handle = undefined; } };
}
