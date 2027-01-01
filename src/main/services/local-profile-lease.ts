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
function editorLock(physicalRoot: string, dirtyOnly: boolean) {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) throw Error('本机暂时无法确认其他窗口的状态。');
  const key = new PathService().comparisonKey(physicalRoot);
  const directory = path.join(process.env.LOCALAPPDATA || tmpdir(), 'Panda Stage', 'editor-leases');
  const file = path.join(directory, createHash('sha256').update(key).digest('hex') + (dirtyOnly ? '.dirty.lock' : '.lock'));
  mkdirSync(directory, { recursive: true });
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.size !== 0)) throw Error('工程占用记录不可用。');
  return new sqlite.DatabaseSync(file);
}

export function claimEditorLease(physicalRoot: string, dirtyOnly = false): (() => void) | undefined {
  try {
    const db = editorLock(physicalRoot, dirtyOnly);
    try {
      db.exec('PRAGMA busy_timeout=50; BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1');
      return () => db.close();
    } catch { db.close(); }
  } catch { /* Keep the editor usable. The background probe yields on storage errors. */ }
}

export function hasEditorLease(physicalRoot: string, dirtyOnly: boolean): boolean {
  try {
    const db = editorLock(physicalRoot, dirtyOnly);
    try {
      db.exec('BEGIN EXCLUSIVE');
      return false;
    } finally { db.close(); }
  } catch { return true; }
}
