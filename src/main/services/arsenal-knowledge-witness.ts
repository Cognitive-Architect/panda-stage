import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const digest = z.hash('sha256');
const Record = z.strictObject({ root: z.string().min(1).max(32767), digest });
const Schema = z.strictObject({ owner: z.uuid(), databaseOwner: z.uuid().optional(), permissions: z.array(Record).max(10000), queueDigest: digest.optional() })
  .refine(row => new Set(row.permissions.map(record => record.root)).size === row.permissions.length);
type Snapshot = z.infer<typeof Schema>;
export type PermissionRecord = z.infer<typeof Record>;
export type StoreProof = { owner?: string; permissions: PermissionRecord[] };
export type KnowledgeGuard = ((scope?: 'queue' | 'queue-missing') => void) & {
  assertPermission?: (root: string, subtree?: boolean) => void;
  verifyPermissions?: (db: DatabaseSync) => void;
  invalidatePermissions?: (roots: string[]) => void;
  assertQueueWitness?: () => void;
  recordPermissions?: (db: DatabaseSync, roots: string[]) => () => void;
  recordQueue?: (bytes: Buffer) => () => void;
};

export function witnessDigest(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}
function permissionRecord(db: DatabaseSync, root: string): PermissionRecord {
  const read = (query: string) => db.prepare(query).get(root) ?? null;
  return { root, digest: witnessDigest(JSON.stringify([
    read('SELECT level,project FROM agent_access WHERE root=?'),
    read('SELECT root FROM agent_preview_blocks WHERE root=?'),
    read('SELECT remaining FROM agent_visual_budget WHERE root=?'),
    read('SELECT external_analysis FROM agent_source_preferences WHERE root=?'),
  ])) };
}
export function permissionRecords(db: DatabaseSync, additionally: readonly string[] = []) {
  const roots = db.prepare('SELECT root FROM agent_access UNION SELECT root FROM agent_preview_blocks UNION SELECT root FROM agent_visual_budget UNION SELECT root FROM agent_source_preferences').all();
  return [...new Set([...roots.map(row => String(row.root)), ...additionally])].sort().map(root => permissionRecord(db, root));
}
function related(a: string, b: string) {
  const relative = path.relative(a, b);
  return !relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// This original-profile witness contains only hashes of the existing business
// owners' authorization rows and exact queue bytes, never cards or notes.
export function createKnowledgeWitness(profile: string, check: () => void) {
  const file = path.join(profile, 'arsenal-knowledge-witness-v1.json');
  const limit = 2 * 1024 * 1024;
  const version = () => {
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info) return undefined;
    if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(limit)) throw Error('知识归属凭证不可用。');
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  };
  let state: Snapshot | undefined, bound: string | undefined;
  const mismatched = new Set<string>();
  let queueFailed = false;
  function assertCurrent() {
    check();
    if (state && version() !== bound) throw Error('知识归属凭证已变化，请找回原资料。');
  }
  function bind(owner?: string) {
    check();
    const before = version();
    if (!before) {
      if (owner) throw Error('知识归属凭证缺失，请找回原资料。');
      return;
    }
    const next = Schema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (owner && next.owner !== owner || version() !== before) throw Error('知识归属凭证归属不符。');
    state = next; bound = before;
  }
  function publish(next: Snapshot) {
    assertCurrent();
    const contents = Buffer.from(JSON.stringify(Schema.parse(next)));
    if (contents.length > limit) throw Error('知识归属凭证超出容量。');
    const temporary = file + '.' + randomUUID() + '.tmp';
    let fd: number | undefined;
    let failure: { error: unknown } | undefined;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, contents); fsyncSync(fd); closeSync(fd); fd = undefined;
      assertCurrent();
      if (version() !== bound) throw Error('知识归属凭证已变化。');
      renameSync(temporary, file);
      bound = version(); state = next;
      if (process.platform !== 'win32') {
        const directory = openSync(profile, 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    } catch (error) { failure = { error }; }
    // Cleanup must not hide an earlier publication failure.
    try { if (fd !== undefined) closeSync(fd); }
    catch (error) { failure ??= { error }; }
    try { unlinkSync(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure ??= { error }; }
    if (failure) throw failure.error;
  }
  function initialize(permissions: PermissionRecord[], queueDigest?: string, databaseOwner?: string) {
    if (state) return state.owner;
    if (version()) throw Error('已有知识归属凭证未绑定，请核对原资料。');
    const owner = randomUUID();
    publish({ owner, permissions, queueDigest, databaseOwner });
    return owner;
  }
  function verifyPermissions(actual: PermissionRecord[]) {
    assertCurrent();
    if (!state) return;
    mismatched.clear();
    const seen = new Map(actual.map(row => [row.root, row.digest]));
    for (const row of state.permissions) if (seen.get(row.root) !== row.digest) mismatched.add(row.root);
    const expected = new Set(state.permissions.map(row => row.root));
    for (const row of actual) if (!expected.has(row.root)) mismatched.add(row.root);
  }
  function assertPermission(root: string, subtree = false) {
    assertCurrent();
    if (!mismatched.size) return;
    const denied = (file: string) => [...mismatched].some(known => related(known, file) || subtree && related(file, known));
    const file = path.resolve(root);
    if (denied(file)) throw Error('此来源的授权记录已变化，请找回原资料。');
    // Only a known rollback mismatch incurs a metadata-only alias check.
    // Resolve the parent rather than opening a potentially offline media leaf.
    try {
      let current = file;
      const tail: string[] = [];
      while (!lstatSync(current, { throwIfNoEntry: false })) {
        tail.unshift(path.basename(current));
        const parent = path.dirname(current);
        if (parent === current) throw Error('来源位置无法核对。');
        current = parent;
      }
      const info = lstatSync(current);
      const canonical = info.isDirectory() || info.isSymbolicLink()
        ? realpathSync.native(current)
        : path.join(realpathSync.native(path.dirname(current)), path.basename(current));
      if (denied(path.join(canonical, ...tail))) throw Error('此来源的授权记录已变化，请找回原资料。');
    } catch { throw Error('此来源的授权记录待核对，请找回原资料。'); }
  }
  function update(next: Snapshot, onFailure: () => void) {
    const prior = state!;
    try { publish(next); }
    catch (error) { onFailure(); throw error; }
    return () => {
      try { publish(prior); }
      catch (error) { onFailure(); throw error; }
    };
  }
  function recordPermissions(db: DatabaseSync, roots: string[]) {
    if (!state) return () => undefined;
    roots.forEach(root => assertPermission(root, true));
    const next = new Map(state.permissions.map(row => [row.root, row]));
    roots.forEach(root => next.set(root, permissionRecord(db, root)));
    return update({ ...state, permissions: [...next.values()] }, () => roots.forEach(root => mismatched.add(root)));
  }
  function assertQueue() {
    assertCurrent();
    if (queueFailed) throw Error('知识队列归属凭证暂不可用。');
  }
  function verifyQueue(bytes: Buffer) {
    assertQueue();
    if (state && state.queueDigest !== witnessDigest(bytes)) throw Error('知识队列凭证版本不符，请找回原队列。');
  }
  function recordQueue(bytes: Buffer) {
    if (!state) return () => undefined;
    if (queueFailed) throw Error('知识队列归属凭证暂不可写。');
    return update({ ...state, queueDigest: witnessDigest(bytes) }, () => { queueFailed = true; });
  }
  return { bind, initialize, verifyPermissions,
    databaseOwner: () => state?.databaseOwner,
    bindDatabaseOwner: (owner?: string) => {
      if (!state || !owner) return;
      assertCurrent();
      if (state.databaseOwner && state.databaseOwner !== owner) throw Error('知识资料归属不符。');
      if (!state.databaseOwner) publish({ ...state, databaseOwner: owner });
    }, assertPermission, recordPermissions, verifyQueue, recordQueue, assertQueue,
    verifyNativePermissions: (db: DatabaseSync) => { if (state) verifyPermissions(permissionRecords(db, state.permissions.map(row => row.root))); },
    invalidatePermissions: (roots: string[]) => roots.forEach(root => mismatched.add(root)),
    hasQueueProof: () => state?.queueDigest !== undefined,
    roots: () => state?.permissions.map(row => row.root) ?? [], mismatch: () => mismatched.size > 0, owner: () => state?.owner };
}
