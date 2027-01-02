import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { cacheOwner, ExportCacheBudget, planCacheWrites, segmentJoinGroups } from '../../src/main/services/export-cache-budget';
import { openEditionCheckpoint } from '../../src/main/services/export-edition-checkpoint';
import { EncodedExportCheckpoint } from '../../src/main/services/export-encoded-checkpoint';
import { ExportVisualCache } from '../../src/main/services/export-still-shot';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it('shares a custom ceiling and accounts for voice-only projects before their first export', async () => {
  const { dir, root } = await fixture();
  const production = new ProductionCacheManager({ rootDir: path.join(dir, 'derived'), allowTempDirForTests: true });
  const cache = new ExportCacheBudget(root, production);
  const policy = { profile: 'custom' as const, segmentMiB: 32, memoryMiB: 8, budgetMiB: 1024 };
  await cache.manage({ kind: 'configure', policy }, 'A');
  // Segments, two tracks, frame checkpoints, one 4K visual snapshot and metadata.
  expect(production.budgetBytes).toBe((1024 - 32 - 2 * 128 - 64 - 32 - 8) * 1024 ** 2);
  for (const owner of ['A', 'B']) {
    await production.put({ key: 'voice:' + owner, projectId: owner, category: 'tts-audio', authorizationScope: owner,
      deliverySpecHash: 'wav', dependencyHash: 'voice', pipelineVersion: '1', extension: 'wav' }, Buffer.alloc(96));
  }
  expect(await cache.manage({ kind: 'inspect' }, 'A')).toMatchObject({ productionBytes: 192, projectBytes: 96 });
  expect(await cache.manage({ kind: 'clear', scope: 'project', confirm: true }, 'A')).toMatchObject({
    productionBytes: 96, projectBytes: 0, removedBytes: 96, failed: 0,
  });
  expect(await cache.manage({ kind: 'inspect' }, 'B')).toMatchObject({ productionBytes: 96, projectBytes: 96 });
});

it('reports occupied cache objects, clears other entries and forgets only missing buckets', async () => {
  const { dir, root } = await fixture();
  const rootDir = path.join(dir, 'derived');
  const production = new ProductionCacheManager({ rootDir, allowTempDirForTests: true });
  const cache = new ExportCacheBudget(root, production);
  const put = (key: string) => production.put({ key, projectId: 'A', category: 'tts-audio',
    authorizationScope: 'local', deliverySpecHash: 'wav', dependencyHash: key, pipelineVersion: '1' }, Buffer.alloc(4));
  const occupied = path.join(rootDir, (await put('occupied')).relativePath);
  const absent = path.dirname(path.join(rootDir, (await put('absent')).relativePath));
  const normal = path.join(rootDir, (await put('normal')).relativePath);
  await rm(occupied);
  await mkdir(occupied);
  await rm(absent, { recursive: true });
  const clear = { kind: 'clear' as const, scope: 'all' as const, confirm: true as const };
  expect(await cache.manage(clear, 'A')).toMatchObject({
    failed: 1, productionBytes: 4, projectBytes: 4, removedBytes: 4,
  });
  await expect(stat(normal)).rejects.toMatchObject({ code: 'ENOENT' });
  const reopened = new ProductionCacheManager({ rootDir, allowTempDirForTests: true });
  expect(await reopened.usage('A')).toEqual({ projectBytes: 4, productionBytes: 4 });
  // Reserve the entire budget without allocating a large fixture.
  production.shareExportBudget(async () => ({ policy: { profile: 'compact' }, reservedBytes: 2048 * 1024 ** 2 }));
  expect(await cache.manage({ kind: 'configure', policy: { profile: 'compact' } }, 'A')).toMatchObject({
    failed: 1, productionBytes: 4,
  });
  await rm(occupied, { recursive: true });
  expect(await cache.manage(clear, 'A')).toMatchObject({ failed: 0, productionBytes: 0, removedBytes: 0 });
});

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cache-budget-'));
  roots.push(dir);
  const root = path.join(dir, 'cache');
  const source = path.join(dir, 'finished.mp4');
  await writeFile(source, 'film');
  const retain = async (slot: number | 'track', owner?: string) => {
    const folder = slot === 'track' ? path.join(root, 'frames') : path.join(root, 'segments', String(slot));
    await mkdir(folder, { recursive: true });
    const checkpoint = new EncodedExportCheckpoint(folder, 'key' + slot, undefined, owner);
    await checkpoint.retain(source, new AbortController().signal);
    expect(await checkpoint.available()).toBe(true);
    return checkpoint;
  };
  return { dir, root, source, retain, cache: new ExportCacheBudget(root) };
}

it('only batches long joins that leave room for a temporary track, the output and the existing reserve', () => {
  const sizes = Array<number | undefined>(90).fill(1024 * 1024);
  const free = (256 + 180) * 1024 * 1024;
  expect(segmentJoinGroups(sizes, 8, free)).toBe(4);
  expect(segmentJoinGroups(sizes, 2, free)).toBe(2);
  expect(segmentJoinGroups(sizes, 1, free)).toBe(1);
  expect(segmentJoinGroups(sizes.slice(0, 15), 4, free)).toBe(1);
  expect(segmentJoinGroups(sizes, 4, free - 1)).toBe(1);
  expect(segmentJoinGroups(sizes, 4, undefined)).toBe(1);
  sizes[3] = undefined;
  expect(segmentJoinGroups(sizes, 4, free)).toBe(1);
});

it('lets a short cut borrow only spare space and gives it back before evicting any image', () => {
  const cache = new ExportVisualCache(8);
  const pixels = new Uint8Array(4);
  cache.retain('a', pixels);
  expect(cache.rememberEdition(new Uint8Array(5))).toBe(false);
  expect(cache.rememberEdition(new Uint8Array(4))).toBe(true);
  cache.retain('b', pixels);
  expect(cache.get('a')).toBe(pixels);
  expect(cache.get('b')).toBe(pixels);
  expect(cache.previousEdition).toBeUndefined();
  cache.clear();
  expect(cache.rememberEdition(new Uint8Array(8))).toBe(true);
  cache.clear();
  expect(cache.previousEdition).toBeUndefined();
});

it('does not evict retained pixels for a single-use drawing with the same byte size', () => {
  const cache = new ExportVisualCache(8);
  const first = new Uint8Array(8).fill(1);
  const second = new Uint8Array(8).fill(2);
  cache.retain('a', first);
  cache.retain('local:once:b', second);
  expect(cache.get('a')).toBe(first);
  expect(cache.get('local:once:b')).toBeUndefined();
  expect(cache.has('local:once:b')).toBe(false);
  cache.retain('c', second);
  expect(cache.get('a')).toBeUndefined();
  expect(cache.get('c')).toBe(second);
});

it('rejects corrupted session bytes without replacing any existing delivery', async () => {
  const { dir, source, retain } = await fixture();
  const slot = await retain('track');
  const expected = slot.verifiedDigest!;
  const signal = new AbortController().signal;
  const output = path.join(dir, 'new.mp4');
  expect(await slot.restoreBytes(output, Buffer.from('fake'), expected, signal)).toBe(false);
  await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await slot.restoreBytes(source, Buffer.from('fake'), expected, signal)).toBe(false);
  expect(await readFile(source, 'utf8')).toBe('film');
  expect(await slot.restoreBytes(output, Buffer.from('film'), expected, signal)).toBe(true);
  expect(await readFile(output, 'utf8')).toBe('film');
});

it('only reuses a protected picture proof with the same owner, bytes, tool and published packet clock', async () => {
  const { dir, root, retain, cache } = await fixture();
  const owner = cacheOwner('C:/movie', '1');
  const first = await retain('track', owner);
  const folder = path.join(root, 'frames');
  const marker = path.join(folder, 'silent.json');
  const rows = ['packet|0|0|1000|1203|K__|CRC32:f98d8a78', 'stream|h264|avc1|1/24000|CRC32:22222222'];
  const signal = new AbortController().signal;
  const tokens = new Map<string, string>();
  const protection = {
    isEncryptionAvailable: () => true,
    encryptStringAsync: async (hash: string) => {
      const token = randomUUID();
      tokens.set(token, hash);
      return Buffer.from(token);
    },
    decryptStringAsync: async (bytes: Buffer) => {
      const result = tokens.get(bytes.toString());
      if (!result) throw new Error('Invalid proof');
      return { result, shouldReEncrypt: false };
    },
  };
  const check = async (tool = 'ffprobe', packets = rows, by = owner, available = true) => {
    const reopened = new EncodedExportCheckpoint(folder, 'keytrack', undefined, by);
    expect(await reopened.restore(path.join(dir, randomUUID()), signal)).toBe(true);
    return reopened.matchesPublishedPicture({ ...protection, isEncryptionAvailable: () => available }, tool, async () => packets);
  };
  expect(await check()).toBe(false);
  await first.rememberPublishedPicture({ ...protection, encryptStringAsync: async () => Buffer.alloc(512) }, 'ffprobe', rows);
  expect(await check()).toBe(false);
  await first.rememberPublishedPicture(protection, 'ffprobe', rows);
  expect(await check()).toBe(true);
  expect(await check('updated')).toBe(false);
  expect(await check('ffprobe', [rows[0]!.replace('|1000|', '|1001|'), rows[1]!])).toBe(false);
  expect(await check('ffprobe', rows, cacheOwner('C:/movie', '2'))).toBe(false);
  expect(await check('ffprobe', rows, owner, false)).toBe(false);
  const previous = JSON.parse(await readFile(marker, 'utf8'));
  await writeFile(marker, JSON.stringify({ ...previous, proof: Buffer.from('forged').toString('base64') }));
  expect(await check()).toBe(false);
  // Same filename and size and an updated digest in the mutable marker.
  await writeFile(path.join(folder, 'silent.track'), 'fake');
  await writeFile(marker, JSON.stringify({ ...previous, digest: createHash('sha256').update('fake').digest('hex') }));
  expect(await check()).toBe(false);
  await cache.manage({ kind: 'clear', scope: 'all', confirm: true }, owner);
  await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('restricts clear to the selected cache records and retains unknown names and the original file', async () => {
  const { root, cache, source, retain } = await fixture();
  const owner = cacheOwner('C:/film', 'one');
  const first = await retain(0, owner);
  const shared = await retain(1);
  const second = await retain(2, cacheOwner('D:/copy', 'one'));
  const track = await retain('track', owner);
  const note = path.join(root, 'segments', '0', 'keep.txt');
  await writeFile(note, 'untouched');
  expect(await cache.manage({ kind: 'inspect' }, owner)).toMatchObject({ encodedBytes: 16, projectBytes: 8,
    projectSegments: 1, segments: 3, failed: 0 });
  expect(await cache.manage({ kind: 'clear', scope: 'project', confirm: true }, owner)).toMatchObject({
    encodedBytes: 8, projectBytes: 0, segments: 2, removedBytes: 8, failed: 0 });
  expect(await Promise.all([first, second, shared, track].map(c => c.available()))).toEqual([false, true, true, false]);
  expect(await cache.manage({ kind: 'clear', scope: 'all', confirm: true }, owner)).toMatchObject({
    encodedBytes: 0, removedBytes: 8, failed: 0 });
  expect(await readFile(note, 'utf8')).toBe('untouched');
  expect(await readFile(source, 'utf8')).toBe('film');
});

it('keeps a recent high-numbered slot after shrinking and persists a zero segment allowance', async () => {
  const { root, cache, retain } = await fixture();
  const old = await retain(0);
  const recent = await retain(312);
  const past = new Date(Date.now() - 60_000);
  await utimes(path.join(root, 'segments', '0', 'silent.json'), past, past);
  const policy = { profile: 'custom' as const, segmentMiB: 2, memoryMiB: 8 };
  expect(await cache.manage({ kind: 'configure', policy }, 'test')).toMatchObject({ segments: 1, removedBytes: 4 });
  expect(await old.available()).toBe(false);
  expect(await recent.available()).toBe(true);
  const reopened = new ExportCacheBudget(root);
  expect(await reopened.plan()).toMatchObject({ slotLimit: 1, memoryBytes: 8 * 1024 * 1024 });
  await reopened.manage({ kind: 'configure', policy: { ...policy, segmentMiB: 0 } }, 'test');
  expect(await new ExportCacheBudget(root).plan()).toMatchObject({ slotLimit: 0 });
  expect(await recent.available()).toBe(false);
});

it('keeps a chapter-sized edition without spending the low-space reserve', async () => {
  const { source, root, cache } = await fixture();
  const owner = cacheOwner('C:/film', 'chapter');
  const folder = path.join(root, 'edition');
  await mkdir(folder, { recursive: true });
  // 160.875 s at the standard 720p delivery preset on the original episode.
  const bytes = 89_211_009;
  await truncate(source, bytes);
  const entry = new EncodedExportCheckpoint(folder, 'chapter-mix', undefined, owner);
  expect(await entry.retain(source, new AbortController().signal, true)).toBe(true);
  expect(await cache.manage({ kind: 'inspect' }, owner)).toMatchObject({ projectBytes: bytes });
  const plan = planCacheWrites({ profile: 'balanced' }, 512 * 1024 * 1024);
  expect(plan).toMatchObject({ writable: true, trackWriteBytes: 76 * 1024 * 1024, writes: 0 });
  const small = planCacheWrites({ profile: 'balanced' }, 456 * 1024 * 1024);
  expect(await entry.retain(source, new AbortController().signal, true, small.trackWriteBytes)).toBe(false);
  expect(await entry.available()).toBe(true);
});

it('retains a large edition only once and keeps the restored file independent of cleanup', async () => {
  const { source, root, dir } = await fixture();
  await mkdir(root);
  const cache = new ProductionCacheManager({ rootDir: path.join(dir, 'production'), allowTempDirForTests: true });
  const edition = await openEditionCheckpoint(root, 'picture', 'mix', cacheOwner(root, 'p'), true, undefined, cache);
  const signal = new AbortController().signal;
  await truncate(source, 32 * 1024 ** 2 + 1);
  await edition!.retain(source, signal);
  expect(edition!.verifiedDigest).toBeTruthy();
  expect(cache.getMetrics().totalBytes).toBe(0);
  const result = path.join(dir, 'final.mp4');
  expect(await edition!.restore(result, signal)).toBe(true);
  await rm(root, { recursive: true });
  expect((await stat(result)).size).toBe(32 * 1024 ** 2 + 1);
});

it('keeps published files independent of private cache bytes in both directions', async () => {
  const { dir, source, root } = await fixture();
  await mkdir(root);
  const entry = new EncodedExportCheckpoint(root, 'delivered');
  const { signal } = new AbortController();
  const old = new Date('2020-01-01T00:00:00Z');
  await utimes(source, old, old);
  await entry.retain(source, signal, true);
  await writeFile(source, 'edited original');
  const copy = path.join(dir, 'copy.mp4');
  expect(await entry.restore(copy, signal, true)).toBe(true);
  expect(await readFile(copy, 'utf8')).toBe('film');
  expect((await stat(copy)).mtimeMs).toBeGreaterThan(old.getTime());
  await writeFile(copy, 'edited copy');
  const last = path.join(dir, 'last.mp4');
  expect(await entry.restore(last, signal, true)).toBe(true);
  expect(await readFile(last, 'utf8')).toBe('film');
  expect(await entry.restore(copy, signal, true)).toBe(false);
  expect(await readFile(copy, 'utf8')).toBe('edited copy');
});

it('keeps an older approved segment before ordinary ones after a verified hit, still honoring explicit cleanup', async () => {
  const { root, retain, dir, cache } = await fixture();
  const owner = cacheOwner(root, 'test');
  const old = await retain(0, owner);
  const folder = path.join(root, 'segments', '0');
  const approved = new EncodedExportCheckpoint(folder, 'key0', undefined, owner, true);
  expect(await approved.restore(path.join(dir, 'warm.mp4'), new AbortController().signal)).toBe(true);
  const recent = await retain(1, owner);
  const past = new Date(Date.now() - 60_000);
  await utimes(path.join(folder, 'silent.json'), past, past);
  const policy = { profile: 'custom' as const, segmentMiB: 2, memoryMiB: 8 };
  expect(await cache.manage({ kind: 'configure', policy }, owner)).toMatchObject({ segments: 1, removedBytes: 4 });
  expect(await old.available()).toBe(true);
  expect(await recent.available()).toBe(false);
  expect(await cache.manage({ kind: 'clear', scope: 'project', confirm: true }, owner))
    .toMatchObject({ segments: 0, removedBytes: 4 });
  expect(await old.available()).toBe(false);
});

it('leaves redirected slots alone and does not accept an unconfirmed clear, a path or a partial slot', async () => {
  const { dir, root, cache } = await fixture();
  const other = path.join(dir, 'elsewhere');
  await mkdir(other);
  await mkdir(path.join(root, 'segments'), { recursive: true });
  await symlink(other, path.join(root, 'segments', '0'), 'junction');
  const source = path.join(dir, 'finished.mp4');
  const outside = new EncodedExportCheckpoint(other, 'unrelated');
  await outside.retain(source, new AbortController().signal);
  expect(await cache.manage({ kind: 'clear', scope: 'all', confirm: true }, 'test')).toMatchObject({ removedBytes: 0 });
  expect(await outside.available()).toBe(true);
  const command = { name: 'export.cache', session: { sessionId: randomUUID(), instanceId: 1, projectId: randomUUID() } };
  for (const action of [{ kind: 'clear', scope: 'all' }, { kind: 'inspect', path: other },
    { kind: 'configure', policy: { profile: 'custom', memoryMiB: 30, segmentMiB: 3 } }]) {
    expect(DesktopAutomationSocketCommandSchema.safeParse({ ...command, action }).success).toBe(false);
  }
  expect(DesktopAutomationSocketCommandSchema.safeParse({ ...command, action: { kind: 'inspect' } }).success).toBe(true);
});

it('keeps cache reads and per-job memory bounded even when disk writes no longer fit', () => {
  expect(planCacheWrites({ profile: 'balanced' }, 128 * 1024 * 1024)).toMatchObject({
    writable: false, writes: 0, slotLimit: 192 });
  const held = new ExportVisualCache(4);
  held.retain('first', new Uint8Array(2));
  held.retain('second', new Uint8Array(2));
  held.get('first');
  held.retain('third', new Uint8Array(2));
  held.retain('oversize', new Uint8Array(6));
  expect(held.get('first')).toBeDefined();
  expect(held.get('second')).toBeUndefined();
  expect(held.get('oversize')).toBeUndefined();
  const disabled = new ExportVisualCache(0);
  disabled.retain('value', new Uint8Array(1));
  expect(disabled.get('value')).toBeUndefined();
});
