import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, lstat, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { HashService } from '../../src/main/services/HashService';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';

const hook = vi.hoisted(() => ({
  root: '', anchorChecks: 0, finalProbe: false, synchronous: [] as string[], nativeAfterFinal: [] as string[],
  finalCandidates: [] as string[],
}));
vi.mock('../../src/main/services/windows-volume', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/services/windows-volume')>();
  return { ...actual, queryWindowsFileAvailability: async (file: string, signal?: AbortSignal) => {
    if (!hook.root || path.dirname(file) !== hook.root) return actual.queryWindowsFileAvailability(file, signal);
    if (path.basename(file) === 'actor.fla') { hook.anchorChecks++; return 'local'; }
    if (hook.anchorChecks < 2) return 'local';
    hook.finalProbe = true; hook.finalCandidates.push(path.basename(file));
    return path.basename(file) === 'actor.png' ? 'cloud-only' : path.basename(file) === 'actor.mp4' ? 'unknown' : 'local';
  } };
});
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrapped = Object.assign((file: string) => {
    if (hook.root && path.dirname(file) === hook.root) hook.synchronous.push(path.basename(file));
    return actual.realpathSync(file);
  }, { native: (file: string) => {
    if (hook.finalProbe && hook.root && path.dirname(file) === hook.root) hook.nativeAfterFinal.push(path.basename(file));
    return actual.realpathSync.native(file);
  } });
  return { ...actual, realpathSync: wrapped };
});

it('omits late cloud and unknown paired references without synchronously resolving their leaves', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-material-final-')));
  const root = path.join(profile, 'originals'); await mkdir(root);
  const shelf = createArsenalShelf(profile);
  try {
    for (const file of ['actor.fla', 'actor.png', 'actor.mp4', 'actor.txt']) await writeFile(path.join(root, file), file);
    const anchor = { relativePath: 'actor.fla', sourceVersion: selectedSourceVersion(await lstat(path.join(root,'actor.fla'), { bigint: true })) };
    await shelf.setAgentAccess(root, { level: 2 });
    hook.root = root;
    const result = await shelf.run(root, { type: 'material-links', anchor }, 'agent');
    expect(result).toMatchObject({ kind: 'material-links', materials: [expect.objectContaining({ relativePath: 'actor.txt', kind: 'description' })] });
    expect(hook.finalCandidates.sort()).toEqual(['actor.mp4','actor.png','actor.txt']);
    expect(hook.synchronous).toEqual([]);
    expect(hook.nativeAfterFinal).toEqual([]);
  } finally { hook.root = ''; hook.finalProbe = false; shelf.close(); await rm(profile, { recursive: true, force: true }); }
});

it('does not persist a related-suggestion rejection if the source changes while the target final digest settles', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-reject-final-')));
  const root = path.join(profile, 'originals'); await mkdir(root);
  const sourcePath = path.join(root, 'source.png'), targetPath = path.join(root, 'target.png');
  const shelf = createArsenalShelf(profile);
  try {
    await writeFile(sourcePath, 'source bytes'); await writeFile(targetPath, 'target bytes');
    const identity = async (relativePath: string) => ({ relativePath, sourceVersion: selectedSourceVersion(await lstat(path.join(root, relativePath), { bigint: true })) });
    const anchor = await identity('source.png'), target = await identity('target.png');
    await shelf.run(root, { type: 'material-related-add', anchor, target, origin: { kind: 'suggestion', reason: '待核对' } }, 'director');
    const list = await shelf.run(root, { type: 'material-related', anchor }, 'director');
    if (list.kind !== 'material-related') throw Error('Missing association');
    const id = list.items[0]!.id;
    const hash = HashService.prototype.hashFile;
    let sourceChecks = 0;
    let settle!: () => void;
    const sourceFinal = new Promise<void>(resolve => { settle = resolve; });
    const late = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, signal, expected) {
      const result = await hash.call(this, file, signal, expected);
      if (file === sourcePath && ++sourceChecks === 2) settle();
      if (file === targetPath) { await sourceFinal; await writeFile(sourcePath, 'different and longer source bytes'); }
      return result;
    });
    try {
      await expect(shelf.run(root, { type: 'material-related-reject', anchor, id, rejected: true }, 'director')).rejects.toThrow();
      expect(sourceChecks).toBe(2);
    } finally { late.mockRestore(); }
    const sqlite = process.getBuiltinModule('node:sqlite')!;
    const db = new sqlite.DatabaseSync(path.join(profile, 'arsenal-choices-v1.sqlite'));
    try { expect(db.prepare('SELECT rejected FROM material_related WHERE id=?').get(id)).toEqual({ rejected: 0 }); }
    finally { db.close(); }
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});

it.each(['material-detach', 'material-author-record'] as const)('does not write stale %s after the selected source changes during final proof', async action => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-write-final-')));
  const root = path.join(profile, 'originals'); await mkdir(root);
  const sourcePath = path.join(root, 'actor.fla'), targetPath = path.join(root, 'actor.txt');
  const text = '角色：武士';
  const shelf = createArsenalShelf(profile);
  try {
    await writeFile(sourcePath, 'source bytes'); await writeFile(targetPath, text);
    const identity = async (relativePath: string) => ({ relativePath, sourceVersion: selectedSourceVersion(await lstat(path.join(root, relativePath), { bigint: true })) });
    const source = await identity('actor.fla'), companion = await identity('actor.txt');
    const hash = HashService.prototype.hashFile;
    let sourceChecks = 0;
    const late = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, signal, expected) {
      const result = await hash.call(this, file, signal, expected);
      if (file === sourcePath && ++sourceChecks === 2) await writeFile(sourcePath, 'new source bytes after final digest');
      return result;
    });
    try {
      const request = action === 'material-detach' ? { type: action, source, companion } :
        { type: action, anchor: source, document: companion, documentDigest: createHash('sha256').update(text).digest('hex'),
          field: 'classification' as const, value: '武士' };
      await expect(shelf.run(root, request, 'director')).rejects.toThrow();
      expect(sourceChecks).toBe(2);
    } finally { late.mockRestore(); }
    const sqlite = process.getBuiltinModule('node:sqlite')!;
    const db = new sqlite.DatabaseSync(path.join(profile, 'arsenal-choices-v1.sqlite'));
    try {
      expect(db.prepare('SELECT count(*) AS n FROM material_links').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT count(*) AS n FROM material_author_notes').get()).toEqual({ n: 0 });
    } finally { db.close(); }
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});
