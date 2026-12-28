import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { previewDesktopLibrary, searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { queryWindowsFileAvailability } from '../../src/main/services/windows-volume';

// The first ATTR call can compile and start the Windows helper on a fresh
// runner. Start it on our real preview fixture before timing library queries.
beforeAll(async () => {
  if (process.platform !== 'win32') return;
  const start = performance.now();
  const state = await queryWindowsFileAvailability(path.resolve('tests/fixtures/assets/熊猫 图片.png'));
  console.log('Library fixture availability', state, Math.round(performance.now() - start), 'ms');
});

const directories: string[] = [];
const signal = () => new AbortController().signal;
const thumbnail = { generate: vi.fn(async (source: string, output: string) => writeFile(output, await readFile(source))) };
afterEach(async () => { await Promise.all(directories.splice(0).map(folder => rm(folder, { recursive: true, force: true }))); });
async function openLibrary() {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-cast-'));
  directories.push(directory);
  const root = path.join(directory, '素材');
  await mkdir(root);
  return { directory, root: await realpath(root) };
}
async function search(root: string, query: string) {
  const result = await searchDesktopLibrary({ name: 'library.search', roots: [root], search: query }, signal());
  if (!result.ok) throw new Error(result.message);
  return result.data.candidates as Array<{ relativePath: string; sourceVersion: string }>;
}

it('keeps short Chinese queries and per-source identities correct after changes in visited subdirectories', async () => {
  const { directory, root } = await openLibrary();
  const nested = path.join(root, '演员');
  await mkdir(nested);
  await writeFile(path.join(root, '猫.fla'), 'asset');
  await writeFile(path.join(nested, '猫.fla'), 'second asset');
  const original = await search(root, '猫');
  expect(original).toHaveLength(2);
  expect(original[0]!.sourceVersion).not.toBe(original[1]!.sourceVersion);
  expect(await search(root, '猫')).toEqual(original);

  await rename(path.join(nested, '猫.fla'), path.join(nested, '猫 新.fla'));
  await unlink(path.join(root, '猫.fla'));
  const outside = path.join(directory, 'other');
  await mkdir(outside);
  await writeFile(path.join(outside, '猫.fla'), 'outside');
  await symlink(outside, path.join(root, '外部链接'), 'junction');
  expect(await search(root, '猫')).toEqual([expect.objectContaining({ relativePath: '演员/猫 新.fla' })]);
  expect(await search(outside, '猫')).toHaveLength(1);
  expect(await search(root, '猫')).toHaveLength(1);
});

it('provides real bounded audio, formal selection, and does not substitute a modified source', async () => {
  const { root } = await openLibrary();
  const audio = await readFile('tests/fixtures/assets/熊猫 声音.wav');
  const art = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const audioPath = path.join(root, '声.wav');
  const artPath = path.join(root, '角色.png');
  const flaPath = path.join(root, '角色.fla');
  await Promise.all([writeFile(audioPath, audio), writeFile(artPath, art), writeFile(flaPath, 'not inspected yet')]);
  const entries = await search(root, '');
  const candidate = (relativePath: string) => ({
    root, relativePath, expectedSource: entries.find(entry => entry.relativePath === relativePath)!.sourceVersion,
  });
  const [fla, image, sound] = ['角色.fla', '角色.png', '声.wav'].map(candidate);
  const probeAudioFile = vi.fn(async () => ({ durationSeconds: 1.25, sampleRate: 48_000, channels: 1, codecName: 'pcm_s16le', raw: null }));
  const previews = await previewDesktopLibrary({
    name: 'library.preview', candidates: [fla!, image!, sound!],
  }, thumbnail, signal(), { probeAudioFile });
  expect(previews).toMatchObject({ ok: true, data: { results: [
    { status: 'unavailable', reason: 'FLA_INSPECTION_REQUIRED', capability: { flaContents: 'unverified' },
      nextCommand: { name: 'fla.inspect.start', params: { sourcePath: flaPath } } },
    { status: 'ready', capability: { image: 'supported', independentRig: 'unsupported' } },
    { status: 'ready', mimeType: 'audio/wav', durationMs: 1250, audioBase64: audio.toString('base64') },
  ] } });
  expect(probeAudioFile).toHaveBeenCalledWith(audioPath, expect.any(AbortSignal));

  await writeFile(audioPath, 'changed');
  const selection = await previewDesktopLibrary({
    name: 'library.preview', mode: 'select', candidates: [sound!, image!, fla!,
      { root, relativePath: '角色.png' }],
  }, thumbnail, signal());
  expect(selection).toMatchObject({ ok: true, data: { results: [
    { status: 'unavailable', reason: 'SOURCE_CHANGED' },
    { status: 'selected', nextCommand: { name: 'asset.import', params: { paths: [artPath] } } },
    { status: 'selected', nextCommand: { name: 'fla.inspect.start', params: { sourcePath: flaPath } } },
    { status: 'unavailable', reason: 'EXPECTED_SOURCE_REQUIRED' },
  ] } });
  expect(await readFile(artPath)).toEqual(art);
  expect(await readFile(audioPath, 'utf8')).toBe('changed');
});

it('passes selected FLA identity into the existing bounded inspector read', async () => {
  const { readFlaSourceBytes } = await import('../../src/main/services/fla-import-preflight-service');
  const { root } = await openLibrary();
  const source = path.join(root, '猫.fla');
  const original = await readFile('tests/fixtures/fla-object-motion/OM-2D.fla');
  await writeFile(source, original);
  const [found] = await search(root, '猫');
  const selected = await previewDesktopLibrary({
    name: 'library.preview', mode: 'select',
    candidates: [{ root, relativePath: '猫.fla', expectedSource: found!.sourceVersion }],
  }, undefined, signal());
  expect(selected).toMatchObject({ ok: true, data: { results: [{ nextCommand: {
    name: 'fla.inspect.start', params: { sourcePath: source, expectedSourceVersion: expect.stringContaining(':sha256:') },
  } }] } });
  if (!selected.ok) throw new Error(selected.message);
  const [choice] = selected.data.results as Array<{ nextCommand: { params: { expectedSourceVersion: string } } }>;
  const token = choice!.nextCommand.params.expectedSourceVersion;
  const owned = await readFlaSourceBytes(source, signal(), token);
  expect(Buffer.from(owned.bytes)).toEqual(original);
  await writeFile(source, await readFile('tests/fixtures/fla-object-motion/R06-CHARACTER.fla'));
  await expect(readFlaSourceBytes(source, signal(), token)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
  // Supply passing metadata with the original bytes' identity to exercise the
  // same-metadata overwrite path deterministically on every filesystem.
  const [current] = await search(root, '猫');
  const originalDigest = token.split(':sha256:')[1];
  await expect(readFlaSourceBytes(source, signal(), current!.sourceVersion + ':sha256:' + originalDigest))
    .rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
  expect(Buffer.from(owned.bytes)).toEqual(original);
});
