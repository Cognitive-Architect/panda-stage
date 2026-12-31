import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { cacheOwner, ExportCacheBudget } from '../../src/main/services/export-cache-budget';
import { openEditionCheckpoint, soundtrackKey } from '../../src/main/services/export-edition-checkpoint';

it('binds an ordered mix to verified media, clocks, gain and encoder, ignoring temporary paths', () => {
  const clip = { clipId: randomUUID(), assetId: randomUUID(), sourcePath: 'A', role: 'bgm' as const,
    startMs: 1500, endMs: 4000, sourceOffsetMs: 1000, volume: 1 };
  const manifest = [{ assetId: clip.assetId, kind: 'audio' as const, sha256: '1'.repeat(64) }];
  const plan = { durationMs: 5000, clips: [clip] };
  const key = soundtrackKey(plan, manifest, 'ffmpeg');
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(soundtrackKey(plan, [], 'ffmpeg')).toBeUndefined();
  expect(soundtrackKey(plan, manifest, 'new codec')).not.toBe(key);
  expect(soundtrackKey(plan, [{ ...manifest[0]!, sha256: '2'.repeat(64) }], 'ffmpeg')).not.toBe(key);
  expect(soundtrackKey({ ...plan, preserveSilentTail: true }, manifest, 'ffmpeg')).not.toBe(key);
  expect(soundtrackKey({ ...plan, clips: [{ ...clip, sourcePath: 'B' }] }, manifest, 'ffmpeg')).toBe(key);
  for (const patch of [{ volume: 0 }, { sourceOffsetMs: 1200 }, { startMs: 2000 }, { endMs: 3600 }]) {
    expect(soundtrackKey({ ...plan, clips: [{ ...clip, ...patch }] }, manifest, 'ffmpeg')).not.toBe(key);
  }
  const voice = { ...clip, role: 'dialogue' as const };
  expect(soundtrackKey({ ...plan, clips: [clip, voice] }, manifest, 'ffmpeg'))
    .not.toBe(soundtrackKey({ ...plan, clips: [voice, clip] }, manifest, 'ffmpeg'));

  // Saved mp4-mix-2 receipt for this plan. Its first mono voice could collapse stereo music.
  const mono = { ...voice, clipId: randomUUID(), assetId: randomUUID(), sourcePath: 'voice.mp3' };
  const sources = [...manifest, { ...manifest[0]!, assetId: mono.assetId, sha256: '2'.repeat(64) }];
  const voiceFirst = soundtrackKey({ ...plan, clips: [mono, clip] }, sources, 'ffmpeg');
  expect(voiceFirst).toBeDefined();
  expect(voiceFirst).not.toBe('e918be4b259b4b44a8fa4bd81686c8d8bc27516fac6a1a14c2cf626cef0ceae3');
});

it('still checks the short tail beyond a large read when restoring a movie', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-edition-tail-'));
  try {
    const source = path.join(dir, 'source.mp4');
    const movie = Buffer.alloc(1024 * 1024 + 17);
    await writeFile(source, movie);
    const entry = (await openEditionCheckpoint(dir, 'picture', 'voice', cacheOwner(dir, 'pilot'), true))!;
    const { signal } = new AbortController();
    await entry.retain(source, signal);
    expect(await entry.restore(path.join(dir, 'good.mp4'), signal)).toBe(true);
    movie[movie.length - 1] = 1;
    await writeFile(path.join(dir, 'edition', 'silent.track'), movie);
    expect(await entry.restore(path.join(dir, 'bad.mp4'), signal)).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('separates exact deliveries from reusable audio and evicts only private mixed bytes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-edition-'));
  try {
    const owner = cacheOwner(dir, 'pilot');
    const source = path.join(dir, 'live.mp4');
    const output = path.join(dir, 'output.mp4');
    const staged = path.join(dir, 'sound.mp4');
    const { signal } = new AbortController();
    const open = (picture: string, sound: string) => openEditionCheckpoint(dir, picture, sound, owner, true);
    await writeFile(source, 'audiovisual');
    const master = (await open('original', 'voice'))!;
    await master.retain(source, signal);
    await writeFile(source, 'changed by user');
    expect(await master.restore(output, signal)).toBe(true);
    expect(await readFile(output, 'utf8')).toBe('audiovisual');
    expect(await (await open('original', 'music'))!.restoreSoundtrack(staged, signal)).toBe(false);
    const retake = (await open('retake', 'voice'))!;
    expect(await retake.restore(staged, signal)).toBe(false);
    expect(await retake.restoreSoundtrack(staged, signal)).toBe(true);
    expect(await readFile(staged, 'utf8')).toBe('audiovisual');
    const cache = new ExportCacheBudget(dir);
    expect(await cache.manage({ kind: 'inspect' }, owner)).toMatchObject({ projectBytes: 11 });
    const privateCopy = path.join(dir, 'edition', 'silent.track');
    await writeFile(privateCopy, 'bad payload');
    expect(await master.restore(path.join(dir, 'second.mp4'), signal)).toBe(false);
    expect(await cache.manage({ kind: 'clear', scope: 'project', confirm: true }, owner)).toMatchObject({ removedBytes: 11 });
    expect(await readFile(source, 'utf8')).toBe('changed by user');
    expect(await readFile(output, 'utf8')).toBe('audiovisual');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('keeps the previous edition until the independent picture and new mix pass their final probe', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-edition-check-'));
  try {
    const source = path.join(dir, 'original.mp4');
    const owner = cacheOwner(dir, 'pilot');
    const prior = (await openEditionCheckpoint(dir, 'frame', 'old', owner, true))!;
    const next = (await openEditionCheckpoint(dir, 'frame', 'new', owner, true))!;
    const { signal } = new AbortController();
    await writeFile(source, 'verified');
    await prior.retain(source, signal);
    await writeFile(source, 'rejected');
    await next.retain(source, signal, Promise.resolve(false));
    expect(next.verifiedDigest).toBeUndefined();
    const oldMovie = path.join(dir, 'old.mp4');
    expect(await prior.restore(oldMovie, signal)).toBe(true);
    expect(await readFile(oldMovie, 'utf8')).toBe('verified');
    await writeFile(source, 'accepted');
    await next.retain(source, signal, Promise.resolve(true));
    expect(await next.restore(path.join(dir, 'new.mp4'), signal)).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
