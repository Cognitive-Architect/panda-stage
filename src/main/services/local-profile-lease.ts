import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PathService } from './PathService';

/**
 * Local OS ownership only; no commands or data pass through this address.
 * The kernel releases the address if the owner exits, including a crash.
 */
export async function claimLocalProfileLease(namespace: 'queue' | 'series-batch' | 'arsenal-owner' | 'project-save', key: string) {
  const name = 'panda-stage-' + namespace + '-' + createHash('sha256').update(key).digest('hex');
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name;
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => { server.unref(); resolve(); });
  });
  return () => new Promise<void>(resolve => { server.close(() => resolve()); });
}

// Empty anchors shared by all app profiles. Readers only hold OS locks.
// A background writer must prove it can get the corresponding exclusive
// lock. SQLite releases the locks on process exit, including a crash.
function editorAnchors(physicalRoot: string, dirtyOnly: boolean) {
  const key = new PathService().comparisonKey(physicalRoot);
  const file = createHash('sha256').update(key).digest('hex') + (dirtyOnly ? '.dirty.lock' : '.lock');
  return [
    path.join(process.env.LOCALAPPDATA || tmpdir(), 'Panda Stage', 'editor-leases', file),
    path.join(tmpdir(), 'panda-stage-editor-fallback', file),
  ];
}

function editorLock(file: string) {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) throw Error('本机暂时无法确认其他窗口的状态。');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.size !== 0)) throw Error('工程占用记录不可用。');
  if (!existing) mkdirSync(path.dirname(file), { recursive: true });
  return new sqlite.DatabaseSync(file);
}

export function claimEditorLease(physicalRoot: string, dirtyOnly = false): (() => void) | undefined {
  for (const file of editorAnchors(physicalRoot, dirtyOnly)) {
    try {
      const db = editorLock(file);
      try {
        db.exec('PRAGMA busy_timeout=50; BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1');
        return () => db.close();
      } catch { db.close(); }
    } catch { /* Keep editing and try the alternate location. */ }
  }
}

export function hasEditorLease(physicalRoot: string, dirtyOnly: boolean): boolean {
  try {
    for (const [index, file] of editorAnchors(physicalRoot, dirtyOnly).entries()) {
      // An open editor can still hold the fallback after storage recovers.
      if (index && !lstatSync(file, { throwIfNoEntry: false })) continue;
      const db = editorLock(file);
      try { db.exec('BEGIN EXCLUSIVE'); }
      finally { db.close(); }
    }
    return false;
  } catch { return true; }
}
