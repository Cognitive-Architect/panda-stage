import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import * as profileLease from '../../src/main/services/local-profile-lease';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createDesktopLibraryInspectionQueue } from '../../src/main/ipc/desktop-library-inspection-queue';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';
import { ArsenalDurablePlacements, openArsenalDurablePlacements } from '../../src/main/services/arsenal-durable-placements';
import type { z } from 'zod';

const hooks = vi.hoisted(() => ({ opens: [] as string[], synchronousOpens: [] as string[], reads: [] as string[], tamperClose: undefined as ((file: string) => boolean) | undefined, lostStat: undefined as string | undefined, tamperRead: undefined as string | undefined }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: (...args: Parameters<typeof actual.openSync>) => {
    hooks.synchronousOpens.push(String(args[0]));
    return actual.openSync(...args);
  } };
});
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, stat: ((...args: Parameters<typeof actual.stat>) => {
    if (hooks.lostStat === String(args[0])) {
      hooks.lostStat = undefined;
      return Promise.reject(Object.assign(new Error('fixture: temporarily absent'), { code: 'ENOENT' }));
    }
    return actual.stat(...args);
  }) as typeof actual.stat, readFile: (async (...args: Parameters<typeof actual.readFile>) => {
    hooks.reads.push(String(args[0]));
    const bytes = await actual.readFile(...args);
    if (hooks.tamperRead === String(args[0])) {
      hooks.tamperRead = undefined;
      await actual.writeFile(String(args[0]), '{"version":1,"batches":[]}');
    }
    return bytes;
  }) as typeof actual.readFile, open: async (...args: Parameters<typeof actual.open>) => {
    const file = String(args[0]);
    hooks.opens.push(file);
    const handle = await actual.open(...args);
    if (hooks.tamperClose?.(file)) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await actual.writeFile(file, 'tampered after closing');
      };
    }
    return handle;
  } };
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); hooks.opens.length = 0; hooks.synchronousOpens.length = 0; hooks.reads.length = 0; hooks.tamperClose = undefined; hooks.lostStat = undefined; hooks.tamperRead = undefined;
  while (roots.length) await rm(roots.pop()!, { force: true, recursive: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-durable-guard-')));
  roots.push(root);
  const profile = path.join(root, 'profile'), source = path.join(root, 'source'), target = path.join(root, 'target');
  await Promise.all([profile, source, target].map(directory => mkdir(directory)));
  const knowledge = path.join(profile, 'arsenal-choices-v1.sqlite');
  await writeFile(knowledge, 'original knowledge');
  return { profile, source, target, knowledge, settings: path.join(profile, 'arsenal-cache-settings-v1.json') };
}

it('rejects a target file tampered with while its validated output descriptor closes', async () => {
  const { profile, target, knowledge } = await fixture();
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', undefined, target);
  hooks.tamperClose = file => file.includes('.panda-arsenal-data-') && file.endsWith('arsenal-choices-v1.sqlite');
  const reopened = await createArsenalStorage(profile);
  const status = reopened.status();
  expect(status).toMatchObject({ knowledgeDirectory: profile, knowledgeUnavailable: true,
    knowledgeFailure: expect.stringContaining('未完成'), knowledgeResidual: expect.any(String) });
  expect(await readFile(knowledge, 'utf8')).toBe('original knowledge');
  expect(await readFile(path.join(status.knowledgeResidual!, 'arsenal-choices-v1.sqlite'), 'utf8')).toBe('tampered after closing');
  expect(() => reopened.assertKnowledgeDirectory()).not.toThrow();
});

it('checks all result witnesses after the last asynchronous locality observation before publication', async () => {
  const { profile, source, target } = await fixture();
  const results = path.join(source, '.panda-resources');
  await mkdir(path.join(results, 'z'), { recursive: true });
  const early = path.join(results, 'a.txt'), late = path.join(results, 'z', 'z.txt');
  await writeFile(early, 'first'); await writeFile(late, 'last');
  const storage = await createArsenalStorage(profile);
  await storage.changeDurable('results', source, target);
  let lateCalls = 0;
  vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file => {
    // The third source probe is the final locality witness, after a.txt was
    // copied and its earlier final probe completed. The late change must not
    // be hidden by async directory checks or the final settings save.
    if (file === late && ++lateCalls === 3) writeFileSync(early, 'changed late');
    return 'local';
  });
  const reopened = await createArsenalStorage(profile);
  expect(lateCalls).toBe(3);
  expect(reopened.status(source)).toMatchObject({ resultDirectory: source, resultUnavailable: true,
    resultFailure: expect.stringContaining('未完成'), resultResidual: expect.any(String) });
  expect(reopened.resultDirectory(source)).toBe(source);
  expect(await readFile(early, 'utf8')).toBe('changed late');
});

it.each(['cloud-only', 'unknown'] as const)('does not open a %s source leaf for a durable copy', async availability => {
  const { profile, target, knowledge } = await fixture();
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', undefined, target);
  hooks.opens.length = 0;
  vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file => file === knowledge ? availability : 'local');
  const reopened = await createArsenalStorage(profile);
  expect(hooks.opens).not.toContain(knowledge);
  expect(reopened.status()).toMatchObject({ knowledgeDirectory: profile, knowledgeUnavailable: true, knowledgeResidual: expect.any(String) });
  expect(await readFile(knowledge, 'utf8')).toBe('original knowledge');
});

it('does not publish a copied leaf which is no longer local at final availability verification', async () => {
  const { profile, target, knowledge } = await fixture();
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', undefined, target);
  let sourceCalls = 0;
  vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file =>
    file === knowledge && ++sourceCalls === 4 ? 'cloud-only' : 'local');
  const reopened = await createArsenalStorage(profile);
  // The fourth probe rejected publication; the fifth independently verifies
  // the still-authoritative original before exposing its owner.
  expect(sourceCalls).toBe(5);
  expect(reopened.status()).toMatchObject({ knowledgeDirectory: profile, knowledgeUnavailable: true, knowledgeResidual: expect.any(String) });
  expect(await readFile(knowledge, 'utf8')).toBe('original knowledge');
});

it.each(['attempt', 'publish'] as const)('retains an in-memory unfinished-copy receipt if %s and failure persistence are rejected', async phase => {
  const { profile, target, knowledge } = await fixture();
  type Places = z.infer<typeof ArsenalDurablePlacements>;
  let saved: Places | undefined;
  const initial = await openArsenalDurablePlacements(profile, undefined, async next => { saved = next; });
  await initial.change('knowledge', undefined, target);
  const reopened = await openArsenalDurablePlacements(profile, saved, async (next, guard) => {
    if (guard) { await guard.prepare(); guard.verify(); throw Error('ENOSPC'); }
    if (phase === 'attempt' && next.knowledge?.attempt) throw Error('ENOSPC');
    if (next.knowledge?.failure) throw Error('ENOSPC');
    saved = next;
  });
  expect(saved?.knowledge?.active).toBeUndefined();
  const status = reopened.status();
  expect(status).toMatchObject({ knowledgeDirectory: profile, knowledgeUnavailable: true, knowledgePending: target,
    knowledgeFailure: expect.stringContaining('未完成'), knowledgeResidual: expect.any(String) });
  expect(await readFile(knowledge, 'utf8')).toBe('original knowledge');
  if (phase === 'publish') expect(await readFile(path.join(status.knowledgeResidual!, 'arsenal-choices-v1.sqlite'), 'utf8')).toBe('original knowledge');
  else await expect(readFile(path.join(status.knowledgeResidual!, 'arsenal-choices-v1.sqlite'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(() => reopened.assertKnowledgeDirectory()).not.toThrow();
});

it('rejects a separate stale storage instance after another instance commits the moved location', async () => {
  const { profile, source, target, settings } = await fixture();
  const stale = await createArsenalStorage(profile);
  const scheduler = await createArsenalStorage(profile);
  await scheduler.changeDurable('knowledge', undefined, target);
  const current = await createArsenalStorage(profile);
  expect(path.dirname(current.knowledgeDirectory)).toBe(target);
  expect(() => current.assertKnowledgeDirectory()).not.toThrow();
  const authoritative = await readFile(settings, 'utf8');
  await expect(stale.change({ cacheMiB: 32 })).rejects.toThrow('另一实例');
  await expect(stale.changeDurable('results', source, target)).rejects.toThrow('另一实例');
  expect(() => stale.assertKnowledgeDirectory()).toThrow('另一实例');
  expect(() => stale.resultDirectory(source)).toThrow('不可用');
  expect(stale.status(source)).toMatchObject({ knowledgeUnavailable: true, resultUnavailable: true });
  await expect(scheduler.change({ cacheMiB: 32 })).rejects.toThrow('另一实例');
  expect(await readFile(settings, 'utf8')).toBe(authoritative);
  expect((await createArsenalStorage(profile)).knowledgeDirectory).toBe(current.knowledgeDirectory);
});


it('keeps the installed native ownership lease across shelf/result operations and refuses a second startup migration', async () => {
  const { profile, source, target, settings } = await fixture();
  let held = false;
  const lease = vi.spyOn(profileLease, 'claimLocalProfileLease').mockImplementation(async () => {
    if (held) throw Error('already occupied');
    held = true;
    return async () => { held = false; };
  });
  const owner = await createArsenalStorage(profile, undefined, true);
  expect(lease).toHaveBeenLastCalledWith('arsenal-owner', profile.toLowerCase());
  try {
    await owner.changeDurable('knowledge', undefined, target);
    const settingsBefore = await readFile(settings, 'utf8');
    const competing = await createArsenalStorage(profile, undefined, true);
    expect(competing.status(source)).toMatchObject({ knowledgeDirectory: profile, knowledgeUnavailable: true, resultUnavailable: true });
    await expect(competing.changeDurable('knowledge', undefined)).rejects.toThrow();
    expect(() => competing.assertKnowledgeDirectory()).toThrow();
    expect(() => owner.assertKnowledgeDirectory()).not.toThrow();
    expect(await readFile(settings, 'utf8')).toBe(settingsBefore);
    await competing.close();
  } finally { await owner.close(); }
  const successor = await createArsenalStorage(profile, undefined, true);
  try {
    expect(path.dirname(successor.knowledgeDirectory)).toBe(target);
    expect(() => successor.assertKnowledgeDirectory()).not.toThrow();
  } finally { await successor.close(); }
});


it.each([
  { kind: 'knowledge', availability: 'cloud-only' },
  { kind: 'knowledge', availability: 'unknown' },
  { kind: 'results', availability: 'cloud-only' },
  { kind: 'results', availability: 'unknown' },
] as const)('does not read a $availability ownership marker when moving $kind a second time', async ({ kind, availability }) => {
  const { profile, source, target } = await fixture();
  const second = path.join(path.dirname(target), 'second');
  await mkdir(second);
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable(kind, source, target);
  const moved = await createArsenalStorage(profile);
  const active = kind === 'knowledge' ? moved.knowledgeDirectory : moved.resultDirectory(source);
  expect(path.dirname(active)).toBe(target);
  const marker = path.join(active, '.panda-arsenal-data.json');
  hooks.synchronousOpens.length = 0;
  moved.status(source);
  if (kind === 'knowledge') moved.assertKnowledgeDirectory(); else moved.resultDirectory(source);
  // The synchronous owner and UI status paths reuse the verified metadata pin.
  expect(hooks.synchronousOpens).not.toContain(marker);
  await moved.changeDurable(kind, source, second);
  hooks.synchronousOpens.length = 0; hooks.opens.length = 0;
  const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file => file === marker ? availability : 'local');
  const reopened = await createArsenalStorage(profile);
  const status = reopened.status(source);
  expect(probe).toHaveBeenCalledWith(marker);
  if (kind === 'knowledge') {
    expect(status).toMatchObject({ knowledgeDirectory: active, knowledgePending: second, knowledgeUnavailable: true });
    expect(() => reopened.assertKnowledgeDirectory()).toThrow();
  } else {
    expect(status).toMatchObject({ resultDirectory: active, resultPending: second, resultUnavailable: true });
    expect(() => reopened.resultDirectory(source)).toThrow();
  }
  expect(hooks.synchronousOpens).not.toContain(marker);
  expect(hooks.opens).not.toContain(marker);
});

it('rechecks marker locality after all copy probes and never reopens the marker in final verification', async () => {
  const { profile, source, target } = await fixture();
  const second = path.join(path.dirname(target), 'second');
  await mkdir(second);
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const active = moved.knowledgeDirectory, marker = path.join(active, '.panda-arsenal-data.json');
  await moved.changeDurable('knowledge', source, second);
  hooks.synchronousOpens.length = 0;
  let calls = 0;
  vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file =>
    file === marker && ++calls >= 3 ? 'cloud-only' : 'local');
  const reopened = await createArsenalStorage(profile);
  expect(calls).toBeGreaterThanOrEqual(3);
  expect(reopened.status(source)).toMatchObject({ knowledgeDirectory: active, knowledgeUnavailable: true,
    knowledgeFailure: expect.stringContaining('未完成'), knowledgeResidual: expect.any(String) });
  expect(hooks.synchronousOpens.filter(file => file === marker)).toHaveLength(1);
  expect(() => reopened.assertKnowledgeDirectory()).toThrow();
  expect(await readFile(path.join(active, 'arsenal-choices-v1.sqlite'), 'utf8')).toBe('original knowledge');
});


it.each([
  { name: 'arsenal-choices-v1.sqlite', availability: 'cloud-only' },
  { name: 'arsenal-inspection-queue-v1.json', availability: 'unknown' },
  { name: 'arsenal-choices-v1.sqlite-wal', availability: 'cloud-only' },
  { name: 'arsenal-choices-v1.sqlite-shm', availability: 'unknown' },
  { name: 'arsenal-choices-v1.sqlite-journal', availability: 'cloud-only' },
] as const)('fails closed with local ownership marker and $availability moved knowledge leaf $name', async ({ name, availability }) => {
  const { profile, source, target, knowledge } = await fixture();
  const isQueue = name === 'arsenal-inspection-queue-v1.json';
  if (isQueue) {
    await rm(knowledge);
    const owner = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
    try { await owner.setAgentAccess(source, { level: 1 }); } finally { owner.close(); }
  }
  await writeFile(path.join(profile, 'arsenal-inspection-queue-v1.json'), '{"version":1,"batches":[]}');
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const active = moved.knowledgeDirectory;
  expect(path.dirname(active)).toBe(target);
  const leaf = path.join(active, name);
  if (name.endsWith('-wal') || name.endsWith('-shm') || name.endsWith('-journal'))
    await writeFile(leaf, 'unsettled remote journal');
  hooks.opens.length = 0; hooks.reads.length = 0;
  const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file => file === leaf ? availability : 'local');
  const reopened = await createArsenalStorage(profile);
  expect(probe).toHaveBeenCalledWith(leaf);
  expect(reopened.status(source)).toMatchObject({ knowledgeDirectory: active, knowledgeUnavailable: true,
    knowledgeFailure: expect.stringContaining(name) });
  if (isQueue) {
    expect(() => reopened.assertKnowledgeDirectory()).not.toThrow();
    expect(() => reopened.assertKnowledgeDirectory('queue')).toThrow('尚未确认本地可用');
  } else expect(() => reopened.assertKnowledgeDirectory()).toThrow('尚未确认本地可用');
  const sqlite = vi.spyOn(process, 'getBuiltinModule');
  const shelf = createArsenalShelf(active, async value => Buffer.from(value, 'base64'), undefined, undefined, reopened.assertKnowledgeDirectory);
  const queue = createDesktopLibraryInspectionQueue(active, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], shelf, reopened.assertKnowledgeDirectory);
  try {
    if (isQueue) expect(await shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    else {
      await expect(shelf.run(source, { type: 'list' }, 'director')).rejects.toThrow('尚未确认本地可用');
      expect(sqlite.mock.calls.filter(([module]) => module === 'node:sqlite')).toHaveLength(0);
    }
    expect(await queue.command({ type: 'status' })).toMatchObject({ ok: false });
    expect(hooks.opens).not.toContain(leaf);
    expect(hooks.reads).not.toContain(path.join(active, 'arsenal-inspection-queue-v1.json'));
    if (isQueue) expect((await readFile(knowledge)).subarray(0, 16).toString()).toBe('SQLite format 3\0');
    else expect(await readFile(knowledge, 'utf8')).toBe('original knowledge');
  } finally { queue.close(); shelf.close(); sqlite.mockRestore(); }
});

it.each(['arsenal-choices-v1.sqlite', 'arsenal-choices-v1.sqlite-wal'])('refuses native shelf bind when %s becomes cloud-only after startup', async name => {
  const { profile, source, target } = await fixture();
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const active = moved.knowledgeDirectory, file = path.join(active, name);
  expect(moved.status(source)).toMatchObject({ knowledgeUnavailable: false });
  if (name.endsWith('-wal')) await writeFile(file, 'newly evicted journal');
  vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async leaf => leaf === file ? 'cloud-only' : 'local');
  const sqlite = vi.spyOn(process, 'getBuiltinModule');
  const shelf = createArsenalShelf(active, async value => Buffer.from(value, 'base64'), undefined, undefined, moved.assertKnowledgeDirectory);
  try {
    const bind = vi.fn(shelf.openDatabase);
    await moved.bindKnowledgeDatabase(bind);
    expect(bind).not.toHaveBeenCalled();
    expect(moved.status(source)).toMatchObject({ knowledgeDirectory: active, knowledgeUnavailable: true,
      knowledgeFailure: expect.stringContaining(name) });
    await expect(shelf.run(source, { type: 'list' }, 'director')).rejects.toThrow('尚未确认本地可用');
    expect(sqlite.mock.calls.filter(([module]) => module === 'node:sqlite')).toHaveLength(0);
  } finally { shelf.close(); sqlite.mockRestore(); }
});

it('opens the installed moved SQLite owner during binding and never lazily opens a second handle', async () => {
  const { profile, source, target, knowledge } = await fixture();
  await rm(knowledge);
  const old = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try { await old.run(source, { type: 'list' }, 'director'); } finally { old.close(); }
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const active = moved.knowledgeDirectory, file = path.join(active, 'arsenal-choices-v1.sqlite');
  const sqlite = vi.spyOn(process, 'getBuiltinModule');
  const shelf = createArsenalShelf(active, async value => Buffer.from(value, 'base64'), undefined, undefined, moved.assertKnowledgeDirectory);
  try {
    await moved.bindKnowledgeDatabase(shelf.openDatabase);
    expect(sqlite.mock.calls.filter(([module]) => module === 'node:sqlite')).toHaveLength(1);
    expect(moved.status(source)).toMatchObject({ knowledgeUnavailable: false });
    vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async leaf => leaf === file ? 'unknown' : 'local');
    expect(await shelf.run(source, { type: 'list' }, 'director')).toMatchObject({ kind: 'shelf', items: [] });
    expect(sqlite.mock.calls.filter(([module]) => module === 'node:sqlite')).toHaveLength(1);
  } finally { shelf.close(); sqlite.mockRestore(); }
});

it('refuses the native inspection queue first read if its moved file is evicted after startup', async () => {
  const { profile, source, target } = await fixture();
  const name = 'arsenal-inspection-queue-v1.json';
  await writeFile(path.join(profile, name), '{"version":1,"batches":[]}');
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const active = moved.knowledgeDirectory, file = path.join(active, name);
  expect(moved.status(source)).toMatchObject({ knowledgeUnavailable: false });
  vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async leaf => leaf === file ? 'unknown' : 'local');
  hooks.reads.length = 0;
  const shelf = createArsenalShelf(active, async value => Buffer.from(value, 'base64'), undefined, undefined, moved.assertKnowledgeDirectory);
  const queue = createDesktopLibraryInspectionQueue(active, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],
    shelf, moved.assertKnowledgeDirectory, moved.readKnowledgeQueue);
  try {
    expect(await queue.command({ type: 'status' })).toMatchObject({ ok: false });
    expect(hooks.reads).not.toContain(file);
    expect(moved.status(source)).toMatchObject({ knowledgeDirectory: active, knowledgeUnavailable: true,
      knowledgeFailure: expect.stringContaining(name) });
  } finally { queue.close(); shelf.close(); }
});

it('S1 preserves migrated access restrictions instead of creating an empty permission database', async () => {
  const { profile, source, target, knowledge } = await fixture();
  await rm(knowledge);
  const other = path.join(path.dirname(source), 'other');
  await mkdir(other);
  const old = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try {
    await old.setAgentAccess(source, { level: 1 });
    await old.setAgentPreview(source, false);
    expect(await old.run(other, { type: 'access' }, 'agent')).toMatchObject({ agentPreview: 'allowed', agentAccess: { level: 5 } });
  } finally { old.close(); }
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const active = moved.knowledgeDirectory, file = path.join(active, 'arsenal-choices-v1.sqlite');
  expect(path.dirname(active)).toBe(target);
  const query = async (storage: typeof moved, root: string) => {
    const shelf = createArsenalShelf(storage.knowledgeDirectory, async value => Buffer.from(value, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
    try { await storage.bindKnowledgeDatabase(shelf.openDatabase); return await shelf.run(root, { type: 'access' }, 'agent'); }
    finally { shelf.close(); }
  };
  const expected = { agentPreview: 'blocked', agentAccess: { level: 1 } };
  expect(await query(moved, source)).toMatchObject(expected);
  const backup = file + '.missing';
  const unrelated = path.join(path.dirname(profile), 'unrelated-profile');
  await mkdir(unrelated);
  const unrelatedShelf = createArsenalShelf(unrelated, async value => Buffer.from(value, 'base64'));
  unrelatedShelf.openDatabase(); unrelatedShelf.close();
  const unrelatedDb = path.join(unrelated, 'arsenal-choices-v1.sqlite');
  const originalBytes = await readFile(file);
  await writeFile(file, await readFile(unrelatedDb)); // same inode, different native DB owner
  const wrongOwner = await createArsenalStorage(profile);
  expect(wrongOwner.status(source)).toMatchObject({ knowledgeUnavailable: true, knowledgeFailure: expect.stringContaining('归属不符') });
  await expect(query(wrongOwner, source)).rejects.toThrow();
  await writeFile(file, originalBytes);
  expect(await query(await createArsenalStorage(profile), source)).toMatchObject(expected);
  await rename(file, backup);
  await copyFile(unrelatedDb, file); // same name, independently created empty native DB
  await expect(query(await createArsenalStorage(profile), source)).rejects.toThrow();
  await rm(file);
  const reopened = await createArsenalStorage(profile);
  expect(reopened.status(source)).toMatchObject({ knowledgeUnavailable: true, knowledgeFailure: expect.stringContaining('arsenal-choices-v1.sqlite') });
  await expect(query(reopened, source)).rejects.toThrow();
  const blocked = createArsenalShelf(reopened.knowledgeDirectory, async value => Buffer.from(value, 'base64'), undefined, undefined, reopened.assertKnowledgeDirectory);
  try { expect(blocked.mayPreview(source)).toBe(false); expect(blocked.canOperateLexical(source, 2)).toBe(false); }
  finally { blocked.close(); }
  expect(reopened.resultDirectory(other)).toBe(other);
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await rename(backup, file);
  const restored = await createArsenalStorage(profile);
  expect(await query(restored, source)).toMatchObject(expected);
  expect(await query(restored, other)).toMatchObject({ agentPreview: 'allowed', agentAccess: { level: 5 } });
  // A zero-byte truncation is not a permitted first-use database either.
  await rename(file, backup);
  await writeFile(file, '');
  const truncated = await createArsenalStorage(profile);
  expect(truncated.status(source)).toMatchObject({ knowledgeUnavailable: true, knowledgeFailure: expect.stringContaining('不完整') });
  await expect(query(truncated, source)).rejects.toThrow();
  expect((await readFile(file)).length).toBe(0);
  await writeFile(file, 'corrupt nonempty database');
  const corrupt = await createArsenalStorage(profile);
  await expect(query(corrupt, source)).rejects.toThrow();
  expect(corrupt.status(source)).toMatchObject({ knowledgeUnavailable: true });
  await rm(file);
  await rename(backup, file);
  expect(await query(await createArsenalStorage(profile), source)).toMatchObject(expected);
});

it('S2 never turns a missing migrated retaining receipt into a new batch, and recovers exact work when restored', async () => {
  const { profile, source, target, knowledge } = await fixture();
  await rm(knowledge);
  const permissionOwner = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try { await permissionOwner.setAgentAccess(source, { level: 1 }); } finally { permissionOwner.close(); }
  const name = 'arsenal-inspection-queue-v1.json';
  const id = crypto.randomUUID(), digest = 'a'.repeat(64);
  const item = { id: crypto.randomUUID(), state: 'pending', phase: 'retaining',
    candidate: { root: source, relativePath: 'old.fla', expectedSource: 'v1', libraryItemName: 'old' },
    sourceVersion: 'v1:sha256:' + digest, previewSha256: digest, continuation: 'resume-exact' };
  await writeFile(path.join(profile, name), JSON.stringify({ version: 1, batches: [{ id, mode: 'stopped', items: [item] }] }));
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile), active = moved.knowledgeDirectory;
  const openQueue = (storage: typeof moved) => {
    const dir = storage.knowledgeDirectory;
    const shelf = createArsenalShelf(dir, async value => Buffer.from(value, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
    const queue = createDesktopLibraryInspectionQueue(dir, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],
      shelf, storage.assertKnowledgeDirectory, storage.readKnowledgeQueue);
    queue.setForegroundBlocked(true);
    return { queue, shelf, close() { queue.close(); shelf.close(); } };
  };
  let owner = openQueue(moved);
  const retry = { type: 'submit', batchId: id, retain: true, candidates: [item.candidate] } as const;
  const file = path.join(active, name), backup = file + '.missing';
  try {
    expect(await owner.queue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [expect.any(Object)] } });
    const originalBytes = await readFile(file);
    await writeFile(file, '{"version":1,"batches":[]}');
    expect(await owner.queue.command({ type: 'status' })).toMatchObject({ ok: false });
    const replaced = await createArsenalStorage(profile), wrong = openQueue(replaced);
    try {
      expect(await wrong.queue.command({ ...retry, candidates: [...retry.candidates] })).toMatchObject({ ok: false });
      expect(replaced.status(source).knowledgeQueueInitializationAvailable).toBe(false);
      await expect(replaced.initializeKnowledgeQueue()).rejects.toThrow();
      await expect(replaced.recoverKnowledgeQueue()).rejects.toThrow();
      expect(await wrong.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    } finally { wrong.close(); }
    await writeFile(file, originalBytes);
    await rename(file, backup);
    expect(await owner.queue.command({ type: 'status' })).toMatchObject({ ok: false });
    expect(await owner.queue.command({ ...retry, candidates: [...retry.candidates] })).toMatchObject({ ok: false });
  } finally { owner.close(); }
  const after = await createArsenalStorage(profile);
  owner = openQueue(after);
  try {
    expect(await owner.queue.command({ type: 'status' })).toMatchObject({ ok: false });
    expect(await owner.queue.command({ ...retry, candidates: [...retry.candidates] })).toMatchObject({ ok: false });
    expect(after.status(source)).toMatchObject({ knowledgeUnavailable: true, knowledgeFailure: expect.stringContaining(name) });
    expect(await owner.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { owner.close(); }
  await rename(backup, file);
  owner = openQueue(await createArsenalStorage(profile));
  try {
    const result = await owner.queue.command({ ...retry, candidates: [...retry.candidates] });
    expect(result).toMatchObject({ ok: true, data: { batch: expect.any(Object) } });
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved.batches).toEqual([{ id, mode: 'stopped', items: [item] }]);
  } finally { owner.close(); }
  // A transient ENOENT from the bounded reader cannot become an empty queue
  // even if the migrated receipt is present again at the next sync check.
  owner = openQueue(await createArsenalStorage(profile));
  try {
    hooks.lostStat = file;
    expect(await owner.queue.command({ type: 'status' })).toMatchObject({ ok: false });
    expect(await owner.queue.command({ ...retry, candidates: [...retry.candidates] })).toMatchObject({ ok: false });
    expect(JSON.parse(await readFile(file, 'utf8')).batches).toEqual([{ id, mode: 'stopped', items: [item] }]);
  } finally { owner.close(); }
  // Reject replaced queue bytes across the asynchronous actual read as well.
  owner = openQueue(await createArsenalStorage(profile));
  try {
    hooks.tamperRead = file;
    expect(await owner.queue.command({ type: 'status' })).toMatchObject({ ok: false });
    expect(await owner.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    expect(await owner.queue.command({ ...retry, candidates: [...retry.candidates] })).toMatchObject({ ok: false });
  } finally { owner.close(); }
});


it('S1/S2 allow truly fresh owners to open and make their first writes before or after an initial move', async () => {
  const { profile, source, target, knowledge } = await fixture();
  await rm(knowledge);
  const initial = await createArsenalStorage(profile);
  const open = (storage: typeof initial) => {
    const shelf = createArsenalShelf(storage.knowledgeDirectory, async value => Buffer.from(value, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
    const queue = createDesktopLibraryInspectionQueue(storage.knowledgeDirectory, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],
      shelf, storage.assertKnowledgeDirectory, storage.readKnowledgeQueue);
    queue.setForegroundBlocked(true);
    return { shelf, queue, close() { queue.close(); shelf.close(); } };
  };
  const fresh = open(initial);
  try {
    expect(await fresh.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentPreview: 'allowed', agentAccess: { level: 5 } });
    expect(await fresh.queue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [] } });
  } finally { fresh.close(); }
  // Move a separate untouched profile so both owners really have never existed.
  const untouched = path.join(path.dirname(profile), 'untouched');
  await mkdir(untouched);
  const pristine = await createArsenalStorage(untouched);
  await expect(readFile(path.join(untouched, 'arsenal-choices-v1.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(path.join(untouched, 'arsenal-inspection-queue-v1.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await pristine.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(untouched);
  const owner = open(moved);
  try {
    expect(path.dirname(moved.knowledgeDirectory)).toBe(target);
    expect((await readFile(path.join(moved.knowledgeDirectory, 'arsenal-choices-v1.sqlite'))).subarray(0, 16).toString()).toBe('SQLite format 3\0');
    await moved.bindKnowledgeDatabase(owner.shelf.openDatabase);
    expect(moved.status(source)).toMatchObject({ knowledgeUnavailable: false });
    expect(await owner.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentPreview: 'allowed', agentAccess: { level: 5 } });
    expect(await owner.queue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [] } });
    await owner.shelf.setAgentAccess(source, { level: 1 });
    const submit = { type: 'submit', batchId: crypto.randomUUID(), retain: true,
      candidates: [{ root: source, relativePath: 'new.fla', expectedSource: 'v1', libraryItemName: 'new' }] } as const;
    expect(await owner.queue.command({ ...submit, candidates: [...submit.candidates] })).toMatchObject({ ok: true });
  } finally { owner.close(); }
  const reopened = await createArsenalStorage(untouched), next = open(reopened);
  try {
    expect(await next.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    expect(await next.queue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [expect.any(Object)] } });
  } finally { next.close(); }
});


it.each(['database', 'queue'] as const)('S1/S2 pin the existing %s before the first migration and recover the original', async missing => {
  const { profile, source, target, knowledge } = await fixture();
  await rm(knowledge);
  const permissionOwner = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try { await permissionOwner.setAgentAccess(source, { level: 1 }); await permissionOwner.setAgentPreview(source, false); }
  finally { permissionOwner.close(); }
  const queueName = 'arsenal-inspection-queue-v1.json', queueFile = path.join(profile, queueName);
  const id = crypto.randomUUID(), digest = 'a'.repeat(64);
  const candidate = { root: source, relativePath: 'old.fla', expectedSource: 'v1', libraryItemName: 'old' };
  const item = { id: crypto.randomUUID(), state: 'pending', phase: 'retaining', candidate,
    sourceVersion: 'v1:sha256:' + digest, previewSha256: digest, continuation: 'resume-exact' };
  await writeFile(queueFile, JSON.stringify({ version: 1, batches: [{ id, mode: 'stopped', items: [item] }] }));
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const lost = missing === 'database' ? knowledge : queueFile;
  await rename(lost, lost + '.missing');
  const reopened = await createArsenalStorage(profile);
  expect(reopened.status(source)).toMatchObject({ knowledgeDirectory: profile, knowledgeUnavailable: true });
  expect(reopened.status().knowledgeQueueInitializationAvailable).toBe(false);
  const open = (storage: typeof reopened) => {
    const dir = storage.knowledgeDirectory;
    const shelf = createArsenalShelf(dir, async value => Buffer.from(value, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
    const queue = createDesktopLibraryInspectionQueue(dir, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], shelf,
      storage.assertKnowledgeDirectory, storage.readKnowledgeQueue, undefined, storage.queueOwner);
    queue.setForegroundBlocked(true);
    return { shelf, queue, close() { queue.close(); shelf.close(); } };
  };
  const owner = open(reopened);
  try {
    await reopened.bindKnowledgeDatabase(owner.shelf.openDatabase);
    if (missing === 'database') {
      expect(owner.shelf.mayPreview(source)).toBe(false);
      expect(owner.shelf.canOperateLexical(source, 2)).toBe(false);
    } else expect(await owner.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentPreview: 'blocked', agentAccess: { level: 1 } });
    expect(await owner.queue.command({ type: 'submit', batchId: id, retain: true, candidates: [candidate] })).toMatchObject({ ok: false });
    await expect(readFile(lost)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(reopened.initializeKnowledgeQueue()).rejects.toThrow();
  } finally { owner.close(); }
  await rename(lost + '.missing', lost);
  const restored = await createArsenalStorage(profile), recovered = open(restored);
  try {
    await restored.bindKnowledgeDatabase(recovered.shelf.openDatabase);
    expect(await recovered.shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentPreview: 'blocked', agentAccess: { level: 1 } });
    const result = await recovered.queue.command({ type: 'status' });
    expect(result).toMatchObject({ ok: true, data: { batches: [{ batchId: id, items: [{ id: item.id, continuation: 'resume-exact' }] }] } });
    expect(JSON.parse(await readFile(queueFile, 'utf8')).batches).toEqual([{ id, mode: 'stopped', items: [item] }]);
    await restored.changeDurable('knowledge', source, target);
  } finally { recovered.close(); }
  const moved = await createArsenalStorage(profile);
  expect(path.dirname(moved.knowledgeDirectory)).toBe(target);
});

it('S2 explicitly initializes a legacy migrated never-used queue without weakening its permission owner', async () => {
  const { profile, source, target, knowledge, settings } = await fixture();
  await rm(knowledge);
  const old = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try { await old.setAgentAccess(source, { level: 1 }); } finally { old.close(); }
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const active = moved.knowledgeDirectory, file = path.join(active, 'arsenal-inspection-queue-v1.json');
  // Project the original migration format: it copied only extant leaves and
  // recorded the owned directory, not leaf identities. This is an actual DB,
  // not a mock; prior SQLite schema had no owner table.
  await rm(file);
  const oldSettings = JSON.parse(await readFile(settings, 'utf8'));
  delete oldSettings.durable.knowledge.knowledgeWitness;
  await rm(path.join(profile, 'arsenal-knowledge-witness-v1.json'));
  await writeFile(settings, JSON.stringify(oldSettings));
  const legacy = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(active, 'arsenal-choices-v1.sqlite'));
  legacy.exec('DROP TABLE arsenal_store_identity'); legacy.close();
  const upgraded = await createArsenalStorage(profile);
  const shelf = createArsenalShelf(active, async value => Buffer.from(value, 'base64'), undefined, undefined, upgraded.assertKnowledgeDirectory);
  const queue = createDesktopLibraryInspectionQueue(active, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], shelf,
    upgraded.assertKnowledgeDirectory, upgraded.readKnowledgeQueue, undefined, upgraded.queueOwner);
  queue.setForegroundBlocked(true);
  try {
    await upgraded.bindKnowledgeDatabase(shelf.openDatabase);
    expect(upgraded.status().knowledgeQueueInitializationAvailable).toBe(true);
    expect(await shelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    expect(await queue.command({ type: 'status' })).toMatchObject({ ok: false });
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await upgraded.initializeKnowledgeQueue(); // Director explicitly confirmed no prior use.
    expect(upgraded.status().knowledgeUnavailable).toBe(false);
    expect(await queue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [] } });
    const id = crypto.randomUUID(), candidate = { root: source, relativePath: 'new.fla', expectedSource: 'v1', libraryItemName: 'new' };
    expect(await queue.command({ type: 'submit', batchId: id, retain: true, candidates: [candidate] })).toMatchObject({ ok: true });
    await expect(upgraded.initializeKnowledgeQueue()).rejects.toThrow();
  } finally { queue.close(); shelf.close(); }
  const restored = await createArsenalStorage(profile);
  expect(restored.status().knowledgeQueueInitializationAvailable).toBe(false);
  const nextShelf = createArsenalShelf(active, async value => Buffer.from(value, 'base64'), undefined, undefined, restored.assertKnowledgeDirectory);
  const nextQueue = createDesktopLibraryInspectionQueue(active, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], nextShelf,
    restored.assertKnowledgeDirectory, restored.readKnowledgeQueue, undefined, restored.queueOwner);
  try {
    await restored.bindKnowledgeDatabase(nextShelf.openDatabase);
    expect(await nextShelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    expect(await nextQueue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [expect.any(Object)] } });
  } finally { nextQueue.close(); nextShelf.close(); }
});

it('S2 preserves a first submission made after the migration is scheduled', async () => {
  const { profile, source, target, knowledge } = await fixture();
  await rm(knowledge);
  const storage = await createArsenalStorage(profile);
  const shelf = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
  const queue = createDesktopLibraryInspectionQueue(profile, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], shelf,
    storage.assertKnowledgeDirectory, storage.readKnowledgeQueue, undefined, storage.queueOwner);
  queue.setForegroundBlocked(true);
  const batchId = crypto.randomUUID();
  try {
    await storage.bindKnowledgeDatabase(shelf.openDatabase);
    expect(await queue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [] } });
    await shelf.setAgentAccess(source, { level: 1 });
    await storage.changeDurable('knowledge', source, target);
    expect(await queue.command({ type: 'submit', batchId, retain: true,
      candidates: [{ root: source, relativePath: 'new.fla', expectedSource: 'v1', libraryItemName: 'new' }] })).toMatchObject({ ok: true });
  } finally { queue.close(); shelf.close(); }
  const moved = await createArsenalStorage(profile);
  expect(path.dirname(moved.knowledgeDirectory)).toBe(target);
  const nextShelf = createArsenalShelf(moved.knowledgeDirectory, async value => Buffer.from(value, 'base64'), undefined, undefined, moved.assertKnowledgeDirectory);
  const nextQueue = createDesktopLibraryInspectionQueue(moved.knowledgeDirectory, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], nextShelf,
    moved.assertKnowledgeDirectory, moved.readKnowledgeQueue, undefined, moved.queueOwner);
  try {
    await moved.bindKnowledgeDatabase(nextShelf.openDatabase);
    expect(await nextShelf.run(source, { type: 'access' }, 'agent')).toMatchObject({ agentAccess: { level: 1 } });
    expect(await nextQueue.command({ type: 'status' })).toMatchObject({ ok: true, data: { batches: [{ batchId, pending: 1 }] } });
  } finally { nextQueue.close(); nextShelf.close(); }
});
it('review: a stale same-owner database may not erase a known source restriction', async () => {
  const { profile, source, target, knowledge } = await fixture();
  await rm(knowledge);
  const shelf = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  shelf.openDatabase();
  shelf.close();
  const older = await readFile(knowledge);
  await shelf.setAgentAccess(source, {level:1});
  await shelf.setAgentPreview(source,false);
  shelf.close();
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge',source,target);
  const moved = await createArsenalStorage(profile);
  expect(path.dirname(moved.knowledgeDirectory)).toBe(target);
  const file = path.join(moved.knowledgeDirectory,'arsenal-choices-v1.sqlite');
  const current = await readFile(file);
  const other = path.join(path.dirname(source), 'other'); await mkdir(other);
  await writeFile(file,older);
  const reopened=await createArsenalStorage(profile);
  const next = createArsenalShelf(reopened.knowledgeDirectory, async value=>Buffer.from(value,'base64'), undefined, undefined, reopened.assertKnowledgeDirectory);
  try {
    await reopened.bindKnowledgeDatabase(next.openDatabase);
    expect(reopened.status().knowledgeUnavailable).toBe(true);
    expect(next.mayPreview(source)).toBe(false);
    expect(next.canOperateLexical(source,2)).toBe(false);
    const alias = path.join(path.dirname(source), 'alias-source');
    await symlink(source, alias, 'junction');
    expect(next.mayPreviewPath(alias, false, true)).toBe(false);
    expect(next.mayPreview(alias)).toBe(false);
    expect(next.canOperateLexical(alias,2)).toBe(false);
    expect(next.takeVisual(alias)).toBe(false);
    await expect(next.run(source,{type:'access'},'agent')).rejects.toThrow('授权记录');
    expect(await next.run(other,{type:'access'},'agent')).toMatchObject({agentAccess:{level:5},agentPreview:'allowed'});
    await next.setAgentAccess(other,{level:2}); // unrelated new manual choice is independently valid
    expect(next.mayPreview(source)).toBe(false);
  } finally {next.close()}
  // Restore the exact old authorized records; the new unrelated manual
  // choice is deliberately not overwritten in the witness by the rollback.
  await writeFile(file,current);
  const restored = await createArsenalStorage(profile);
  const repaired = createArsenalShelf(restored.knowledgeDirectory, async value => Buffer.from(value,'base64'), undefined, undefined, restored.assertKnowledgeDirectory);
  try {
    await restored.bindKnowledgeDatabase(repaired.openDatabase);
    expect(await repaired.run(source,{type:'access'},'agent')).toMatchObject({agentAccess:{level:1},agentPreview:'blocked'});
    expect(repaired.canOperateLexical(other,3)).toBe(false);
  } finally { repaired.close(); }
});

it('review: an earlier same-owner empty queue may not erase an admitted batch', async () => {
  const {profile,source,target,knowledge}=await fixture();
  await rm(knowledge);
  const initial=await createArsenalStorage(profile);
  const shelf=createArsenalShelf(profile,async value=>Buffer.from(value,'base64'),undefined,undefined,initial.assertKnowledgeDirectory);
  const queue=createDesktopLibraryInspectionQueue(profile,{} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],shelf,initial.assertKnowledgeDirectory,initial.readKnowledgeQueue,undefined,initial.queueOwner);
  queue.setForegroundBlocked(true);
  const batchId=crypto.randomUUID();
  const name='arsenal-inspection-queue-v1.json';
  let earlier: Buffer;
  try {
    await initial.bindKnowledgeDatabase(shelf.openDatabase);
    await initial.changeDurable('knowledge',source,target);
    earlier=await readFile(path.join(profile,name));
    expect(await queue.command({type:'submit',batchId,retain:true,candidates:[{root:source,relativePath:'old.fla',expectedSource:'v1',libraryItemName:'old'}]})).toMatchObject({ok:true});
  } finally {queue.close();shelf.close()}
  const moved = await createArsenalStorage(profile);
  expect(path.dirname(moved.knowledgeDirectory)).toBe(target);
  const file = path.join(moved.knowledgeDirectory,name), current = await readFile(file);
  await writeFile(file,earlier!);
  const reopened=await createArsenalStorage(profile);
  const nextShelf=createArsenalShelf(reopened.knowledgeDirectory,async value=>Buffer.from(value,'base64'),undefined,undefined,reopened.assertKnowledgeDirectory);
  const nextQueue=createDesktopLibraryInspectionQueue(reopened.knowledgeDirectory,{} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],nextShelf,reopened.assertKnowledgeDirectory,reopened.readKnowledgeQueue,undefined,reopened.queueOwner);
  nextQueue.setForegroundBlocked(true);
  try {
    await reopened.bindKnowledgeDatabase(nextShelf.openDatabase);
    const result=await nextQueue.command({type:'status'});
    expect(result).toMatchObject({ok:false});
    expect(await nextQueue.command({type:'submit',batchId,retain:true,candidates:[{root:source,relativePath:'old.fla',expectedSource:'v1',libraryItemName:'old'}]})).toMatchObject({ok:false});
  } finally {nextQueue.close();nextShelf.close()}
  await writeFile(file,current);
  const restored = await createArsenalStorage(profile);
  const restoredShelf = createArsenalShelf(restored.knowledgeDirectory,async value=>Buffer.from(value,'base64'),undefined,undefined,restored.assertKnowledgeDirectory);
  const restoredQueue = createDesktopLibraryInspectionQueue(restored.knowledgeDirectory,{} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],restoredShelf,restored.assertKnowledgeDirectory,restored.readKnowledgeQueue,undefined,restored.queueOwner);
  restoredQueue.setForegroundBlocked(true);
  try {
    expect(await restoredQueue.command({type:'status'})).toMatchObject({ok:true,data:{batches:[{batchId,pending:1}]}});
  } finally {restoredQueue.close();restoredShelf.close()}
});


it('recovers an interrupted first witness publication without forgetting the original queue and permission owner', async () => {
  const { profile, source, target, knowledge, settings } = await fixture();
  await rm(knowledge);
  const original = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try { await original.setAgentAccess(source, { level: 1 }); await original.setAgentPreview(source, false); } finally { original.close(); }
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const queueFile = path.join(profile, 'arsenal-inspection-queue-v1.json');
  // The fsynced witness was published, but the settings pointer was not.
  await rm(settings);
  await rename(queueFile, queueFile + '.original');
  const orphan = await createArsenalStorage(profile);
  expect(orphan.knowledgeDirectory).toBe(profile);
  expect(orphan.status().knowledgeQueueInitializationAvailable).toBe(false);
  await expect(orphan.initializeKnowledgeQueue()).rejects.toThrow();
  const shelf = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'), undefined, undefined, orphan.assertKnowledgeDirectory);
  const queue = createDesktopLibraryInspectionQueue(profile, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], shelf, orphan.assertKnowledgeDirectory, orphan.readKnowledgeQueue);
  try {
    await orphan.bindKnowledgeDatabase(shelf.openDatabase);
    expect(await shelf.run(source, { type:'access' }, 'agent')).toMatchObject({ agentAccess:{level:1}, agentPreview:'blocked' });
    expect(await queue.command({type:'status'})).toMatchObject({ok:false});
  } finally { queue.close(); shelf.close(); }
  await rename(queueFile + '.original', queueFile);
  const restored = await createArsenalStorage(profile);
  const nextShelf = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'), undefined, undefined, restored.assertKnowledgeDirectory);
  const nextQueue = createDesktopLibraryInspectionQueue(profile, {} as Parameters<typeof createDesktopLibraryInspectionQueue>[1], nextShelf, restored.assertKnowledgeDirectory, restored.readKnowledgeQueue);
  try {
    await restored.bindKnowledgeDatabase(nextShelf.openDatabase);
    expect(await nextShelf.run(source, {type:'access'}, 'agent')).toMatchObject({agentAccess:{level:1},agentPreview:'blocked'});
    expect(await nextQueue.command({type:'status'})).toMatchObject({ok:true,data:{batches:[]}});
  } finally { nextQueue.close(); nextShelf.close(); }
});

it('does not forget an uncertain original database by cancelling a legacy uncompleted migration', async () => {
  const { profile, source, target, knowledge, settings } = await fixture();
  await rm(knowledge);
  const shelf = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try { await shelf.setAgentAccess(source, {level:1}); } finally { shelf.close(); }
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const legacy = JSON.parse(await readFile(settings,'utf8'));
  delete legacy.durable.knowledge.knowledgeWitness;
  await writeFile(settings,JSON.stringify(legacy));
  await rm(path.join(profile,'arsenal-knowledge-witness-v1.json'));
  await rename(knowledge,knowledge+'.original');
  const unavailable = await createArsenalStorage(profile);
  expect(unavailable.status().knowledgeUnavailable).toBe(true);
  await unavailable.changeDurable('knowledge', source); // cancel pending copy only
  const reopened = await createArsenalStorage(profile);
  expect(reopened.status().knowledgeUnavailable).toBe(true);
  const blocked = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'), undefined, undefined, reopened.assertKnowledgeDirectory);
  try { expect(blocked.canOperateLexical(source,2)).toBe(false); }
  finally { blocked.close(); }
  await expect(readFile(knowledge)).rejects.toMatchObject({code:'ENOENT'});
});


it('explicitly verifies a recovered legacy queue and resumes its exact old pending batch without replay', async () => {
  const { profile, source, target, knowledge, settings } = await fixture();
  await rm(knowledge);
  const prior = createArsenalShelf(profile, async value => Buffer.from(value, 'base64'));
  try { await prior.setAgentAccess(source, { level: 1 }); } finally { prior.close(); }
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge', source, target);
  const moved = await createArsenalStorage(profile);
  const file = path.join(moved.knowledgeDirectory, 'arsenal-inspection-queue-v1.json');
  // The earlier migration format never recorded whether inspection was used.
  const legacySettings = JSON.parse(await readFile(settings,'utf8'));
  delete legacySettings.durable.knowledge.knowledgeWitness;
  await writeFile(settings,JSON.stringify(legacySettings));
  await rm(path.join(profile,'arsenal-knowledge-witness-v1.json'));
  await rm(file);
  const upgraded = await createArsenalStorage(profile);
  expect(upgraded.status().knowledgeQueueInitializationAvailable).toBe(true);
  const oldShelf = createArsenalShelf(moved.knowledgeDirectory, async value => Buffer.from(value,'base64'), undefined, undefined, upgraded.assertKnowledgeDirectory);
  try { await upgraded.bindKnowledgeDatabase(oldShelf.openDatabase); } finally { oldShelf.close(); }
  const batchId = crypto.randomUUID(), id = crypto.randomUUID(), digest = 'a'.repeat(64);
  const candidate = { root: source, relativePath: 'old.fla', expectedSource: 'v1', libraryItemName: 'old' };
  const item = { id, state:'pending', phase:'retaining', candidate, sourceVersion:'v1:sha256:'+digest, previewSha256:digest, continuation:'resume-exact' };
  const original = JSON.stringify({ version:1, batches:[{id:batchId,mode:'stopped',items:[item]}] });
  // Returning the file alone is not consent to adopt a previously unknown
  // owner. The director must confirm this is the genuine recovered queue.
  await writeFile(file, '{"version":1,"batches":[{}]}');
  let found = await createArsenalStorage(profile);
  expect(found.status().knowledgeQueueRecoveryAvailable).toBe(true);
  const badShelf = createArsenalShelf(found.knowledgeDirectory, async value=>Buffer.from(value,'base64'), undefined, undefined, found.assertKnowledgeDirectory);
  try {
    await found.bindKnowledgeDatabase(badShelf.openDatabase);
    await expect(found.recoverKnowledgeQueue()).rejects.toThrow();
    // A different file arriving between discovery and confirmation is not the
    // file the director confirmed. Re-discover it on the next startup.
    await writeFile(file, original);
    await expect(found.recoverKnowledgeQueue()).rejects.toThrow('已变化');
  } finally { badShelf.close(); }
  found = await createArsenalStorage(profile);
  expect(found.status()).toMatchObject({knowledgeQueueRecoveryAvailable:true,knowledgeQueueInitializationAvailable:false});
  const shelf = createArsenalShelf(found.knowledgeDirectory, async value=>Buffer.from(value,'base64'), undefined, undefined, found.assertKnowledgeDirectory);
  const queue = createDesktopLibraryInspectionQueue(found.knowledgeDirectory,{} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],shelf,found.assertKnowledgeDirectory,found.readKnowledgeQueue,undefined,found.queueOwner);
  queue.setForegroundBlocked(true);
  try {
    await found.bindKnowledgeDatabase(shelf.openDatabase);
    expect(await shelf.run(source,{type:'access'},'agent')).toMatchObject({agentAccess:{level:1}});
    expect(await queue.command({type:'status'})).toMatchObject({ok:false});
    await expect(found.initializeKnowledgeQueue()).rejects.toThrow();
    await found.recoverKnowledgeQueue(); // native director confirmation in IPC
    expect(found.status().knowledgeUnavailable).toBe(false);
    expect(await queue.command({type:'status'})).toMatchObject({ok:true,data:{batches:[{batchId,items:[{id,continuation:'resume-exact'}]}]}});
    expect(await queue.command({type:'submit',batchId,retain:true,candidates:[candidate]})).toMatchObject({ok:true,data:{batch:{batchId,items:[{id,continuation:'resume-exact'}]}}});
    expect(JSON.parse(await readFile(file,'utf8')).batches).toEqual([{id:batchId,mode:'stopped',items:[item]}]);
    await expect(found.recoverKnowledgeQueue()).rejects.toThrow();
  } finally { queue.close(); shelf.close(); }
  const reopened = await createArsenalStorage(profile);
  expect(reopened.status()).toMatchObject({knowledgeUnavailable:false,knowledgeQueueRecoveryAvailable:false});
});

it('does not fabricate an empty queue when a legacy pending move is cancelled and re-requested', async () => {
  const { profile, source, target, knowledge, settings } = await fixture();
  await rm(knowledge);
  const prior = createArsenalShelf(profile, async value => Buffer.from(value,'base64'));
  try { await prior.setAgentAccess(source,{level:1}); } finally { prior.close(); }
  const initial = await createArsenalStorage(profile);
  await initial.changeDurable('knowledge',source,target);
  const legacy = JSON.parse(await readFile(settings,'utf8'));
  delete legacy.durable.knowledge.knowledgeWitness;
  await writeFile(settings,JSON.stringify(legacy));
  await rm(path.join(profile,'arsenal-knowledge-witness-v1.json'));
  const queueFile = path.join(profile,'arsenal-inspection-queue-v1.json');
  await rm(queueFile);
  const unknown = await createArsenalStorage(profile);
  await unknown.changeDurable('knowledge',source);
  const cancelled = await createArsenalStorage(profile);
  expect(cancelled.status().knowledgeQueueInitializationAvailable).toBe(true);
  await expect(cancelled.changeDurable('knowledge',source,target)).rejects.toThrow();
  await expect(readFile(queueFile)).rejects.toMatchObject({code:'ENOENT'});
  const shelf = createArsenalShelf(profile,async value=>Buffer.from(value,'base64'),undefined,undefined,cancelled.assertKnowledgeDirectory);
  try {
    await cancelled.bindKnowledgeDatabase(shelf.openDatabase);
    expect(await shelf.run(source,{type:'access'},'agent')).toMatchObject({agentAccess:{level:1}});
    await cancelled.initializeKnowledgeQueue(); // deliberate first use, not a migration side effect
    await cancelled.changeDurable('knowledge',source,target);
  } finally { shelf.close(); }
  expect(path.dirname((await createArsenalStorage(profile)).knowledgeDirectory)).toBe(target);
});
