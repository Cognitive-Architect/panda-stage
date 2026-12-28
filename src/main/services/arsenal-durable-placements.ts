import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { BigIntStats } from 'node:fs';
import { z } from 'zod';
import { queryWindowsFileAvailability } from './windows-volume';

const Place = z.strictObject({ directory: z.string().min(1).max(32767), identity: z.string().regex(/^\d+:\d+$/), owner: z.uuid().optional() });
const Owned = Place.extend({ owner: z.uuid() });
const Move = z.strictObject({ active: Owned.optional(), pending: Place.optional(), from: Place.optional(),
  attempt: Owned.optional(), failure: z.string().max(256).optional() });
export const ArsenalDurablePlacements = z.strictObject({
  knowledge: Move.optional(),
  results: z.array(z.strictObject({ source: z.string().min(1).max(32767), sourceIdentity: z.string(), placement: Move })).max(1000),
}).refine(value => new Set(value.results.map(row => row.source)).size === value.results.length);
type Places = z.infer<typeof ArsenalDurablePlacements>;
type Place = z.infer<typeof Place>;
type Owned = z.infer<typeof Owned>;
type Move = z.infer<typeof Move>;
const marker = '.panda-arsenal-data.json';
const knowledgeDatabase = 'arsenal-choices-v1.sqlite';
const knowledgeQueue = 'arsenal-inspection-queue-v1.json';
const knowledgeJournals = ['-journal', '-wal', '-shm'].map(suffix => knowledgeDatabase + suffix);
const knowledgeLeaves = [knowledgeDatabase, knowledgeQueue, ...knowledgeJournals];
type CopyGuard = { prepare(): Promise<void>; verify(): void };
async function requireLocal(file: string) {
  if (await queryWindowsFileAvailability(file) !== 'local') throw Error('待迁资料尚未确认到件。');
}
export type ArsenalPlacementKind = 'knowledge' | 'results';
export class ArsenalResultLocationUnavailable extends Error {
  constructor() { super('制作成果位置不可用，请在备份与迁移中核对位置。'); }
}

function identity(directory: string) {
  const info = lstatSync(directory, { bigint: true });
  if (!info.isDirectory() || realpathSync(directory) !== directory) throw Error('资料位置已变化或不可用。');
  return [info.dev, info.ino].join(':');
}
function place(directory: string): Place { return { directory, identity: identity(directory) }; }
function assertPlaceMetadata(value: Place, markerVersion?: string) {
  try {
    if (identity(value.directory) === value.identity) {
      if (!value.owner) return;
      // The marker is read only after an asynchronous locality observation
      // during binding, never from a synchronous status or final commit check.
      if (markerVersion && path.basename(value.directory).startsWith('.panda-arsenal-data-') &&
          fileVersion(path.join(value.directory, marker), false) === markerVersion) return;
    }
  } catch { /* Do not fall back to a stale copy. */ }
  throw Error('资料位置已变化或不可用。');
}
async function bindMarker(value: Place) {
  assertPlaceMetadata({ directory: value.directory, identity: value.identity });
  if (!value.owner) return undefined;
  if (!path.basename(value.directory).startsWith('.panda-arsenal-data-')) throw Error('Invalid owned location.');
  const file = path.join(value.directory, marker);
  await requireLocal(file);
  const version = fileVersion(file);
  if (!version) throw Error('Missing location marker.');
  await requireLocal(file);
  if (fileVersion(file, false) !== version) throw Error('Location marker changed.');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (info.size > 128n || !info.isFile() || info.nlink !== 1n || statVersion(info) !== version)
      throw Error('Location marker changed.');
    const buffer = Buffer.alloc(129);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read !== Number(info.size) || buffer.subarray(0, read).toString('utf8') !== value.owner ||
        statVersion(fstatSync(fd, { bigint: true })) !== version) throw Error('Location marker changed.');
  } finally { closeSync(fd); }
  assertPlaceMetadata(value, version);
  return version;
}
function within(root: string, child: string) {
  const relative = path.relative(root, child);
  return !relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}
function statVersion(info: BigIntStats) { return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'); }
function fileVersion(file: string, canonical = true) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1n || canonical && realpathSync(file) !== file) throw Error('不能迁移重定向或共享链接的资料。');
  return statVersion(info);
}
async function createOwned(parent: Place): Promise<Owned> {
  assertPlaceMetadata(parent);
  const location = place(await realpath(await mkdtemp(path.join(parent.directory, '.panda-arsenal-data-'))));
  assertPlaceMetadata(parent); assertPlaceMetadata(location);
  const owner = randomUUID();
  const file = await open(path.join(location.directory, marker), 'wx', 0o600);
  try { await file.writeFile(owner, 'utf8'); await file.sync(); } finally { await file.close(); }
  const owned = { ...location, owner };
  assertPlaceMetadata(location);
  return owned;
}
async function syncDirectory(directory: string) {
  if (process.platform === 'win32') return; // Windows directory handles do not support fsync through Node.
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function copyRegular(source: string, target: string, check: () => void) {
  check();
  await requireLocal(source);
  const version = fileVersion(source);
  if (!version) throw Error('待迁资料不存在。');
  const parent = place(path.dirname(target));
  await requireLocal(source);
  if (fileVersion(source) !== version) throw Error('资料在复制前改变。');
  const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let output: Awaited<ReturnType<typeof open>> | undefined;
  let targetVersion: string | undefined;
  try {
    const read = await input.stat({ bigint: true });
    if (!read.isFile() || read.nlink !== 1n || statVersion(read) !== version || fileVersion(source, false) !== version)
      throw Error('资料在复制前改变。');
    check(); assertPlaceMetadata(parent);
    output = await open(target, 'wx', 0o600);
    check(); assertPlaceMetadata(parent);
    if (fileVersion(target) !== statVersion(await output.stat({ bigint: true }))) throw Error('目标文件改变。');
    const buffer = Buffer.alloc(256 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      let written = 0;
      while (written < bytesRead) {
        const result = await output.write(buffer, written, bytesRead - written, position + written);
        if (!result.bytesWritten) throw Error('资料复制中断。');
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await output.sync();
    if (statVersion(await input.stat({ bigint: true })) !== version || BigInt(position) !== read.size)
      throw Error('资料在复制期间改变。');
    assertPlaceMetadata(parent);
    targetVersion = statVersion(await output.stat({ bigint: true }));
    if (fileVersion(target) !== targetVersion) throw Error('目标文件改变。');
  } finally { await output?.close(); await input.close(); }
  if (fileVersion(source, false) !== version) throw Error('资料在复制期间改变。');
  check();
  const verify = () => {
    check(); assertPlaceMetadata(parent);
    if (!targetVersion || fileVersion(source, false) !== version || fileVersion(target, false) !== targetVersion) throw Error('资料在搬迁结束前改变。');
  };
  verify();
  return { prepare: async () => { await requireLocal(source); await requireLocal(target); }, verify };
}
async function copyResults(source: string, target: string, check: () => void) {
  const root = path.join(source, '.panda-resources');
  if (!lstatSync(root, { throwIfNoEntry: false })) return { prepare: async () => undefined, verify: () => {
    check();
    if (lstatSync(root, { throwIfNoEntry: false })) throw Error('成果在复制期间创建。');
  } };
  const witnesses: Array<() => void> = [];
  const availabilityChecks: Array<() => Promise<void>> = [];
  async function copyDirectory(from: string, to: string): Promise<void> {
    check();
    await requireLocal(from);
    const original = identity(from);
    const names = (await readdir(from)).sort();
    await mkdir(to);
    const destinationIdentity = place(to);
    for (const name of names) {
      const file = path.join(from, name), destination = path.join(to, name);
      if (identity(from) !== original) throw Error('成果目录在复制期间改变。');
      if (lstatSync(file).isDirectory()) await copyDirectory(file, destination);
      else {
        const proof = await copyRegular(file, destination, check);
        witnesses.push(proof.verify); availabilityChecks.push(proof.prepare);
      }
    }
    await syncDirectory(to);
    availabilityChecks.push(async () => { await requireLocal(from); await requireLocal(to); });
    witnesses.push(() => {
      assertPlaceMetadata(destinationIdentity);
      if (identity(from) !== original || JSON.stringify(readdirSync(from).sort()) !== JSON.stringify(names) ||
          JSON.stringify(readdirSync(to).sort()) !== JSON.stringify(names))
        throw Error('成果目录在复制期间改变。');
    });
  }
  await copyDirectory(root, path.join(target, '.panda-resources'));
  return { prepare: async () => { for (const probe of availabilityChecks) await probe(); },
    verify: () => { check(); for (const verify of witnesses) verify(); } };
}
async function copyKnowledge(source: string, target: string, check: () => void, previouslyMoved: boolean) {
  // A live SQLite writer or unrecovered transaction must not fork knowledge.
  // At a normal restart the existing shelf has closed/checkpointed its WAL.
  const files = [knowledgeDatabase, knowledgeQueue];
  const journals = knowledgeJournals.map(name => path.join(source, name));
  const assertNoJournal = () => {
    if (journals.some(file => lstatSync(file, { throwIfNoEntry: false })))
      throw Error('选集仍有未结算的写入。请先正常退出，再重启迁移。');
  };
  assertNoJournal();
  const witnesses: Array<{ file: string; version?: string }> = [];
  const proofs: CopyGuard[] = [];
  for (const name of files) {
    const file = path.join(source, name);
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      // Only the original profile may have never used this owner. Publish an
      // explicit empty leaf in that case; a moved owner must never silently
      // turn missing receipts or permissions into a new database/queue.
      if (previouslyMoved) throw missingKnowledgeLeaf(name);
      witnesses.push({ file });
      const destination = path.join(target, name);
      check();
      const output = await open(destination, 'wx', 0o600);
      let version: string;
      try {
        if (name === knowledgeQueue) await output.writeFile('{"version":1,"batches":[]}');
        check(); await output.sync();
        version = statVersion(await output.stat({ bigint: true }));
      } finally { await output.close(); }
      if (name === knowledgeDatabase) {
        // Initialize through the same native shelf schema before publishing a
        // genuinely new moved owner. A later zero-byte leaf is then always
        // suspicious, never an intentional empty permission database.
        const { createArsenalShelf } = await import('../ipc/arsenal-shelf');
        await requireLocal(destination);
        check();
        if (fileVersion(destination) !== version) throw Error('初始知识资料已变化。');
        const shelf = createArsenalShelf(target, undefined, undefined, undefined, check);
        try { shelf.openDatabase(); } finally { shelf.close(); }
        requireKnowledgeLeaf(place(target), knowledgeDatabase);
        if (knowledgeJournals.some(journal => lstatSync(path.join(target, journal), { throwIfNoEntry: false })))
          throw Error('初始知识资料仍有未结算的写入。');
        const initialized = fileVersion(destination);
        if (!initialized) throw missingKnowledgeLeaf(name);
        version = initialized;
      }
      const verify = () => {
        check();
        if (fileVersion(destination, false) !== version || name === knowledgeDatabase &&
            knowledgeJournals.some(journal => lstatSync(path.join(target, journal), { throwIfNoEntry: false }))) throw Error('初始知识资料已变化。');
      };
      verify();
      proofs.push({ prepare: async () => { await requireLocal(destination); }, verify });
      continue;
    }
    await requireLocal(file);
    requireKnowledgeLeaf(place(source), name);
    const version = fileVersion(file);
    if (!version) throw Error('待迁知识已变化。');
    witnesses.push({ file, version });
    proofs.push(await copyRegular(file, path.join(target, name), check));
  }
  return { prepare: async () => { for (const proof of proofs) await proof.prepare(); }, verify: () => {
    check(); assertNoJournal();
    for (const proof of proofs) proof.verify();
    for (const { file, version } of witnesses) {
      if (version ? fileVersion(file, false) !== version : !!lstatSync(file, { throwIfNoEntry: false })) throw Error('知识在复制期间改变。');
    }
  } };
}

/** Moving the store permits it to live in a sync folder. SQLite may read the
 * database and its journals in native code; the inspection queue reads JSON.
 * Probe the exact extant leaves before either owner is constructed, never
 * discover availability by opening a cloud placeholder. */
function missingKnowledgeLeaf(name: string) {
  return Error('知识位置中的 ' + name + ' 缺失，请找回原资料后重启。');
}
function requireKnowledgeLeaf(value: Place, name: string) {
  const info = lstatSync(path.join(value.directory, name), { bigint: true, throwIfNoEntry: false });
  if (!info) throw missingKnowledgeLeaf(name);
  if (!info.isFile() || info.nlink !== 1n || name === knowledgeDatabase && info.size === 0n)
    throw Error('知识位置中的 ' + name + ' 不完整，请找回原资料后重启。');
}
async function inspectMovedKnowledge(value: Place, check: () => void, names = knowledgeLeaves) {
  check();
  const witnesses: Array<{ file: string; version?: string }> = [];
  for (const name of names) {
    const file = path.join(value.directory, name);
    const version = fileVersion(file, false);
    if (version) {
      if (await queryWindowsFileAvailability(file) !== 'local')
        throw Error('知识位置中的 ' + name + ' 尚未确认本地可用，请取回原资料后重启。');
      if (fileVersion(file) !== version) throw Error('本机知识资料已变化，请核对后重启。');
    }
    witnesses.push({ file, version });
  }
  const verify = () => {
    check();
    for (const { file, version } of witnesses)
      if (fileVersion(file, false) !== version) throw Error('本机知识资料已变化，请核对后重启。');
  };
  verify();
  return verify;
}

/** Location choices are installed before the native owners open their data.
 * Never activate a partial copy or silently fall back to an outdated snapshot. */
/** Same checked result pointer for the desktop owner and standalone read-only clients. */
function resolveResultDirectory(source: string, saved: Places | undefined, assertCurrent: () => void,
  assertPlace: (value: Place) => void) {
  try {
    assertCurrent();
    const stored = saved?.results.find(row => row.source === source);
    if (!stored?.placement.active) return source;
    assertPlace({ directory: source, identity: stored.sourceIdentity });
    assertPlace(stored.placement.active);
    return stored.placement.active.directory;
  } catch { throw new ArsenalResultLocationUnavailable(); }
}

/** Bind only the already-authoritative result location. Never activate a
 * pending relocation, open the knowledge database, or clean cache files. */
export async function bindReadOnlyArsenalResultDirectory(saved: Places | undefined, source: string, assertCurrent: () => void) {
  const active = saved?.results.find(row => row.source === source)?.placement.active;
  try {
    const markerVersion = active && await bindMarker(active);
    const resolve = (value: string) => {
      if (value !== source) throw new ArsenalResultLocationUnavailable();
      return resolveResultDirectory(source, saved, assertCurrent, place =>
        assertPlaceMetadata(place, place.owner ? markerVersion : undefined));
    };
    resolve(source);
    return resolve;
  } catch { throw new ArsenalResultLocationUnavailable(); }
}

export async function openArsenalDurablePlacements(profile: string, saved: Places | undefined,
  persist: (next: Places, guard?: CopyGuard) => Promise<void>, configReadable = true, assertCurrent: () => void = () => undefined) {
  let state: Places = saved ?? { results: [] };
  // A failed settings write cannot make a staged copy authoritative. Keep the
  // current process's receipt separately so a full profile disk remains visible.
  const transientFailures = new Map<string, Move>();
  const markers = new Map<string, string>();
  const markerKey = (value: Place) => JSON.stringify([value.directory, value.identity, value.owner]);
  const assertPlace = (value: Place) => assertPlaceMetadata(value, markers.get(markerKey(value)));
  async function bind(value: Place) {
    if (!value.owner || markers.has(markerKey(value))) { assertPlace(value); return; }
    const version = await bindMarker(value);
    if (!version) throw Error('位置所有权凭证不可用。');
    markers.set(markerKey(value), version);
    assertPlace(value);
  }
  async function verifyLocalMarker(value: Place) {
    if (value.owner) {
      try { await requireLocal(path.join(value.directory, marker)); }
      catch (error) { markers.delete(markerKey(value)); throw error; }
    }
    assertPlace(value);
  }
  const failureKey = (kind: ArsenalPlacementKind, source?: string) => kind === 'knowledge' ? kind : source!;
  const get = (kind: ArsenalPlacementKind, source?: string): Move | undefined =>
    kind === 'knowledge' ? state.knowledge : state.results.find(row => row.source === source)?.placement;
  const replace = (kind: ArsenalPlacementKind, source: string | undefined, placement: Move): Places =>
    kind === 'knowledge' ? { ...state, knowledge: placement }
      : { ...state, results: [...state.results.filter(row => row.source !== source), { source: source!, sourceIdentity: state.results.find(row => row.source === source)?.sourceIdentity ?? identity(source!), placement }] };
  async function save(next: Places, guard?: CopyGuard) { await persist(ArsenalDurablePlacements.parse(next), guard); state = next; }
  async function recordFailure(kind: ArsenalPlacementKind, source: string | undefined, receipt: Move) {
    transientFailures.set(failureKey(kind, source), receipt);
    try { await save(replace(kind, source, receipt)); transientFailures.delete(failureKey(kind, source)); }
    catch { /* Keep the receipt, but never update the active placement. */ }
  }
  function activePlace(kind: ArsenalPlacementKind, source?: string) {
    const current = get(kind, source)?.active;
    if (current) { assertPlace(current); return current; }
    return place(kind === 'knowledge' ? profile : source!);
  }
  async function activate(kind: ArsenalPlacementKind, source?: string) {
    const migration = get(kind, source);
    const pending = migration?.pending;
    if (!configReadable || !pending || migration.failure) return;
    if (migration.attempt) {
      // The last process stopped before committing the new location.
      await recordFailure(kind, source, { ...migration, failure: '上次搬迁中断，保留原位置。请重新选择目标后再试。' });
      return;
    }
    let attempt: Owned | undefined;
    try {
      assertCurrent();
      const from = migration.from ?? migration.active ?? place(kind === 'knowledge' ? profile : source!);
      const stored = state.results.find(row => row.source === source);
      if (kind === 'results' && stored) assertPlace({ directory: stored.source, identity: stored.sourceIdentity });
      await bind(from);
      await bind(pending);
      if (kind === 'results' && (within(path.join(from.directory, '.panda-resources'), pending.directory) || within(source!, pending.directory)))
        throw Error('不能将成果移入自己的资源包。');
      // Each attempt copies to a fresh, private child. After interruption the
      // prior active location remains authoritative; partial copies are not reused.
      attempt = await createOwned(pending);
      await save(replace(kind, source, { ...migration, attempt }));
      const target = attempt;
      await bind(target);
      const check = () => {
        assertCurrent(); assertPlace(from); assertPlace(pending); assertPlace(target);
        if (stored) assertPlace({ directory: stored.source, identity: stored.sourceIdentity });
      };
      const guard = kind === 'knowledge' ? await copyKnowledge(from.directory, target.directory, check, !!from.owner)
        : await copyResults(from.directory, target.directory, check);
      await syncDirectory(target.directory);
      await syncDirectory(pending.directory);
      await save(replace(kind, source, { active: target }), {
        prepare: async () => {
          await guard.prepare();
          await verifyLocalMarker(from);
          await verifyLocalMarker(pending);
          await verifyLocalMarker(target);
        },
        verify: guard.verify,
      });
    } catch {
      await recordFailure(kind, source, { ...migration, ...(attempt && { attempt }),
        failure: '资料搬迁未完成（位置、写入或来源校验失败），原位置仍为正式位置。请核对目标后再试。' });
    }
  }
  await activate('knowledge');
  for (const { source } of state.results) await activate('results', source);
  // Bind live pointers once, even when no move is pending. Unavailable
  // markers stay unavailable rather than reopening a previous copy.
  if (configReadable) {
    const live = [state.knowledge?.active, ...state.results.map(row => row.placement.active)];
    for (const value of live) if (value) await bind(value).catch(() => undefined);
  }
  const knowledgeDirectory = state.knowledge?.active?.directory ?? profile;
  // Capture the active identity for the lifetime of its native owners.
  const knowledgePlace = state.knowledge?.active ?? place(profile);
  let knowledgeDataFailure: string | undefined, queueDataFailure: string | undefined;
  function checkKnowledgeLeaves(scope?: 'queue' | 'queue-missing') {
    if (!state.knowledge?.active) return;
    try { requireKnowledgeLeaf(knowledgePlace, knowledgeDatabase); }
    catch (error) {
      knowledgeDataFailure = error instanceof Error ? error.message.slice(0, 256) : '本机知识资料无法核对，请核对后重启。';
      throw error;
    }
    if (scope === 'queue' || scope === 'queue-missing') {
      if (scope === 'queue-missing') queueDataFailure = missingKnowledgeLeaf(knowledgeQueue).message;
      if (queueDataFailure) throw Error(queueDataFailure);
      try { requireKnowledgeLeaf(knowledgePlace, knowledgeQueue); }
      catch (error) {
        queueDataFailure = error instanceof Error ? error.message.slice(0, 256) : '本机知识队列无法核对，请核对后重启。';
        throw error;
      }
    }
  }
  if (configReadable && state.knowledge?.active) {
    try {
      checkKnowledgeLeaves();
      // A missing inspection receipt does not invalidate the still-intact
      // permission owner; it only pauses the queue until its original returns.
      await inspectMovedKnowledge(knowledgePlace, () => { assertCurrent(); assertPlace(knowledgePlace); }, [knowledgeDatabase, ...knowledgeJournals]);
    } catch (error) {
      knowledgeDataFailure = error instanceof Error ? error.message.slice(0, 256) : '本机知识资料无法核对，请核对后重启。';
    }
    if (!knowledgeDataFailure) try {
      checkKnowledgeLeaves('queue');
      await inspectMovedKnowledge(knowledgePlace, () => { assertCurrent(); assertPlace(knowledgePlace); }, [knowledgeQueue]);
    } catch (error) {
      queueDataFailure = error instanceof Error ? error.message.slice(0, 256) : '本机知识队列无法核对，请核对后重启。';
    }
  }
  function assertKnowledgeDirectory(scope?: 'queue' | 'queue-missing') {
    if (!configReadable) throw Error('资料位置设置无法读取，暂不打开选集以免使用旧副本。');
    assertCurrent();
    assertPlace(knowledgePlace);
    if (knowledgeDataFailure) throw Error(knowledgeDataFailure);
    checkKnowledgeLeaves(scope);
  }
  // The installed shelf normally opens SQLite lazily, including from sync
  // access checks. For a moved store eagerly bind that exact native owner,
  // after a fresh database/journal witness, before exposing any operations.
  async function bindKnowledgeDatabase(openDatabase: () => void) {
    if (!state.knowledge?.active || knowledgeDataFailure || !configReadable) return;
    try {
      const verify = await inspectMovedKnowledge(knowledgePlace, assertKnowledgeDirectory, [knowledgeDatabase, ...knowledgeJournals]);
      verify(); openDatabase(); // No async continuation between witness and native open.
    } catch (error) {
      knowledgeDataFailure = error instanceof Error ? error.message.slice(0, 256) : '本机知识资料无法打开，请核对后重启。';
    }
  }
  // The queue retains its own lazy, bounded JSON loader. Its exact leaf is
  // freshly checked at the real read, not merely when the app starts.
  async function readKnowledgeQueue(file: string) {
    assertKnowledgeDirectory('queue');
    if (file !== path.join(knowledgeDirectory, knowledgeQueue)) throw Error('知识队列位置已变化。');
    if (!state.knowledge?.active) return readFile(file);
    try {
      const verify = await inspectMovedKnowledge(knowledgePlace, () => assertKnowledgeDirectory('queue'), [knowledgeQueue]);
      verify();
      const bytes = await readFile(file);
      verify();
      return bytes;
    } catch (error) {
      // A disappearance even after the final locality probe is a queue-specific
      // missing receipt, not a fresh first read and not a lost permission owner.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') queueDataFailure = missingKnowledgeLeaf(knowledgeQueue).message;
      if (queueDataFailure) throw new Error(queueDataFailure, { cause: error });
      queueDataFailure = error instanceof Error ? error.message.slice(0, 256) : '本机知识队列无法打开，请核对后重启。';
      // An evicted/removed existing leaf must not masquerade as a new empty queue.
      throw new Error(queueDataFailure, { cause: error });
    }
  }
  function resultDirectory(source: string) {
    if (!configReadable) throw new ArsenalResultLocationUnavailable();
    return resolveResultDirectory(source, state, assertCurrent, assertPlace);
  }
  async function change(kind: ArsenalPlacementKind, source: string | undefined, directory?: string) {
    if (!configReadable) throw Error('资料位置设置无法读取，暂不覆盖原设置。');
    assertCurrent();
    if (kind === 'results') {
      if (!source) throw Error('请先选择素材目录。');
      source = await realpath(source);
      const stored = state.results.find(row => row.source === source);
      if (stored) assertPlace({ directory: source, identity: stored.sourceIdentity });
    }
    const previous = get(kind, source);
    if (directory === undefined) {
      await save(replace(kind, source, { active: previous?.active }));
      transientFailures.delete(failureKey(kind, source));
      return;
    }
    if (!path.isAbsolute(directory)) throw Error('请选择本地资料存放目录。');
    const parent = place(await realpath(directory));
    assertPlace(parent);
    if (kind === 'results' && (within(path.join(activePlace(kind, source).directory, '.panda-resources'), parent.directory) ||
        within(source!, parent.directory)))
      throw Error('请选择原件目录外的成果位置。');
    // Destination parent is pinned; a new child is created only at restart.
    await save(replace(kind, source, { active: previous?.active, pending: parent, from: activePlace(kind, source) }));
    transientFailures.delete(failureKey(kind, source));
  }
  function canonicalSource(source?: string) {
    try { return source && realpathSync(source); } catch { return source; }
  }
  function status(source?: string) {
    source = canonicalSource(source);
    const knowledge = transientFailures.get('knowledge') ?? state.knowledge;
    const result = source ? transientFailures.get(source) ?? get('results', source) : undefined;
    let current = configReadable;
    let currentFailure = '资料位置设置不可用，暂不使用旧副本。';
    try { assertCurrent(); } catch (error) {
      current = false;
      if (error instanceof Error) currentFailure = error.message.slice(0, 256);
    }
    const available = (kind: ArsenalPlacementKind, root?: string) => {
      try { if (kind === 'results' && root) { identity(root); resultDirectory(root); } else activePlace(kind, root); return true; } catch { return false; }
    };
    if (current && available('knowledge')) try { checkKnowledgeLeaves('queue'); } catch { /* Report the missing leaf receipt. */ }
    return { knowledgeDirectory, knowledgePending: knowledge?.pending?.directory,
      knowledgeUnavailable: !current || !!knowledgeDataFailure || !!queueDataFailure || !available('knowledge') || !!knowledge?.failure || !!knowledge?.attempt,
      knowledgeFailure: !current ? currentFailure : [knowledge?.failure, knowledgeDataFailure, queueDataFailure].filter(Boolean).join(' ') || undefined, knowledgeResidual: knowledge?.attempt?.directory,
      resultDirectory: source ? result?.active?.directory ?? source : undefined,
      resultPending: result?.pending?.directory,
      resultUnavailable: source ? !available('results', source) || !!result?.failure || !!result?.attempt : undefined,
      resultFailure: !current ? currentFailure : result?.failure, resultResidual: result?.attempt?.directory };
  }
  return { knowledgeDirectory, assertKnowledgeDirectory, bindKnowledgeDatabase, readKnowledgeQueue, resultDirectory, change, status,
    restartRequired: (source?: string) => !!state.knowledge?.pending || !!(source && get('results', canonicalSource(source))?.pending) };
}
