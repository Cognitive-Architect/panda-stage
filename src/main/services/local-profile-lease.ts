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

// One empty local file per physical project, shared even by separate app
// profiles. SQLite holds shared OS locks for editors and releases them on
// process exit. Never unlink an anchor while another process may hold it.
function editorAnchor(physicalRoot: string): string {
  const key = new PathService().comparisonKey(physicalRoot);
  const directory = path.join(process.env.LOCALAPPDATA || tmpdir(), 'Panda Stage', 'editor-leases');
  return path.join(directory, createHash('sha256').update(key).digest('hex') + '.lock');
}

export function claimEditorLease(physicalRoot: string): () => void {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) return () => {}; // No lock support: background writes yield below.
  const file = editorAnchor(physicalRoot);
  mkdirSync(path.dirname(file), { recursive: true });
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.size !== 0)) throw Error('工程占用记录不可用。');
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=50; BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1');
    return () => db.close();
  } catch (error) {
    db.close();
    throw error;
  }
}

export function hasEditorLease(physicalRoot: string): boolean {
  try {
    const sqlite = process.getBuiltinModule('node:sqlite');
    if (!sqlite) return true;
    const file = editorAnchor(physicalRoot);
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (!existing) return false;
    if (!existing.isFile() || existing.size !== 0) return true;
    const db = new sqlite.DatabaseSync(file);
    try {
      db.exec('BEGIN EXCLUSIVE');
      return false;
    } finally { db.close(); }
  } catch { return true; }
}
