import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, realpath, rm, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLibraryEncoder, encodeClipWords, imageChannels, rankVisualMatch } from '../../src/main/services/library-visual-encoder';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';

it('preserves Chinese, WordPiece continuations, accents, unknown words and the end token in a 52-slot clip prompt', () => {
  const vocab = new Map(['[PAD]', '[UNK]', '[CLS]', '[SEP]', '背', '面', 'ang', '##el', '！'].map((s, i) => [s, i]));
  const short = encodeClipWords('背面 ÁNGEL！zz', vocab);
  expect([...short.ids.slice(0, 9)]).toEqual([2n, 4n, 5n, 6n, 7n, 8n, 1n, 3n, 0n]);
  expect(short.mask.length).toBe(52);
  expect([...short.mask.slice(6, 10)]).toEqual([1n, 1n, 0n, 0n]);
  const long = encodeClipWords('背面'.repeat(100), vocab);
  expect([...long.ids.slice(-3)]).toEqual([4n, 5n, 3n]);
});

it('converts premultiplied BGRA to planar RGB on white without tinting transparent areas', () => {
  const pixels = Uint8Array.from([0, 0, 255, 255, 128, 0, 0, 128, 0, 0, 0, 0]);
  const plain = imageChannels(pixels, false);
  expect([...plain].map(n => Math.round(n * 255))).toEqual([255, 127, 255, 0, 127, 255, 0, 255, 255]);
  const clip = imageChannels(pixels, true);
  expect(clip[0]).toBeCloseTo((1 - 0.48145466) / 0.26862954);
  expect(clip[3]).toBeCloseTo(-0.4578275 / 0.26130258);
});

it('keeps negative examples separate and explains the contribution of each query', () => {
  const red = Float32Array.of(1, 0);
  const blue = Float32Array.of(0, 1);
  const terms = [{ feature: red, weight: 1 }, { feature: blue, weight: 1, avoid: true }];
  const compare = (vector: Float32Array) => rankVisualMatch('chinese-clip-vit-b-16', vector, terms);
  expect(compare(red).similarities).toEqual([1, 0]);
  expect(compare(red).score).toBeGreaterThan(compare(blue).score);
  expect(rankVisualMatch('color-layout', red, terms).score).toBeGreaterThan(rankVisualMatch('color-layout', blue, terms).score);
});

it('keeps identity detail and subjective mood visual cues distinct from outfit/pose scores', () => {
  const vector = (a: number, b: number, flip: boolean) => {
    const result = new Float32Array(768);
    for (let i = 0; i < 256; i++) {
      const right = (i % 16 >= 8) !== flip;
      for (let channel = 0; channel < 3; channel++) result[channel * 256 + i] = right ? a : b;
    }
    return result;
  };
  const reference = vector(.2, .8, false), same = vector(.2, .8, false), different = vector(.2, .8, true);
  const compare = (candidate: Float32Array, aspect: 'identity' | 'mood' | 'color') =>
    rankVisualMatch('color-layout', candidate, [{ feature: reference, weight: 1, aspect }]).score;
  expect(compare(same, 'identity')).toBeCloseTo(1);
  expect(compare(different, 'identity')).toBeLessThan(.5);
  expect(compare(different, 'color')).toBeCloseTo(1);
  expect(compare(different, 'mood')).toBeGreaterThan(compare(different, 'identity'));
  expect(compare(different, 'mood')).toBeLessThan(compare(different, 'color'));
});

it('works locally without the optional model and needs no network to encode an image', async () => {
  const encoder = createLibraryEncoder();
  const basic = await encoder.acquire(true);
  expect(basic.method).toBe('color-layout');
  expect(basic.text).toBeUndefined();
  expect(basic.side).toBe(16);
  expect((await basic.image(new Uint8Array(16 * 16 * 4))).length).toBe(768);
  await encoder.close();
});

it('compares the chosen aspect independently for references with the same colors or pose', () => {
  const tile = (vertical: boolean, red: boolean, flip = false) => {
    const vector = new Float32Array(768);
    for (let i = 0; i < 256; i++) {
      const right = (vertical ? i % 16 : Math.floor(i / 16)) >= 8;
      if (right === flip) vector[i + (red ? 0 : 512)] = 1;
      else vector[i + 256] = 1;
    }
    return vector;
  };
  const original = tile(true, true), moved = tile(false, true), recolored = tile(true, false);
  const compare = (candidate: Float32Array) => rankVisualMatch('color-layout', candidate,
    (['color', 'pose', 'composition', 'outfit', 'style'] as const).map(aspect => ({
      feature: original, weight: 1, aspect,
    }))).similarities;
  const colors = compare(moved), pose = compare(recolored);
  expect(colors[0]).toBeCloseTo(1);
  expect(colors[0]).toBeGreaterThan(pose[0]!);
  expect(pose[1]).toBeGreaterThan(colors[1]!);
  expect(compare(tile(true, true, true))[2]).toBeLessThan(1);
  expect(colors[3]).toBeGreaterThan(pose[3]!);
  expect(colors[4]).toBeGreaterThan(pose[4]!);
  expect(compare(original).every(n => n > 0.999)).toBe(true);
});


// A test that exceeds its deadline may still be settling asynchronously.
// Scope model sessions and their one-shot failures to the actual fixture
// directory, so a late inference cannot consume the next test's mock.
type FixtureCreate = (file: string, ...args: unknown[]) => Promise<unknown>;
const modelFixtures = vi.hoisted(() => new Map<string, ReturnType<typeof vi.fn<FixtureCreate>>>());
const supportedBackends = vi.hoisted(() => vi.fn(() => [{ name: 'cpu', bundled: true }]));
const actualModelSizeFixtures = vi.hoisted(() => new Set<string>());
const modelManifestOpens = vi.hoisted(() => new Map<string, number>());
const modelVocabularyReads = vi.hoisted(() => new Map<string, number>());
vi.mock('onnxruntime-node', () => ({
  InferenceSession: { create: (file: string, ...args: unknown[]) => {
    const create = modelFixtures.get(path.dirname(file));
    if (!create) throw Error('No model fixture for this directory');
    return create(file, ...args);
  } },
  Tensor: class {},
  listSupportedBackends: supportedBackends,
}));
function fakeModelRuntime(directory: string) {
  const create = vi.fn<FixtureCreate>(), run = vi.fn(), release = vi.fn();
  modelFixtures.set(directory, create);
  return { create, run, release, dispose: () => modelFixtures.delete(directory) };
}
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  // Small deterministic files stand in for the optional large ONNX weights;
  // preserve real file identity and change timestamps from the filesystem.
  const sizes: Record<string, number> = { 'visual.onnx': 344958414, 'text.onnx': 408498740, 'vocab.txt': 109540 };
  return { ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = args[0];
      if (typeof file === 'string' && modelManifestOpens.has(file))
        modelManifestOpens.set(file, modelManifestOpens.get(file)! + 1);
      return fs.open(...args);
    },
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const file = args[0];
      if (typeof file === 'string' && modelVocabularyReads.has(file))
        modelVocabularyReads.set(file, modelVocabularyReads.get(file)! + 1);
      return fs.readFile(...args);
    },
    lstat: async (file: string, options?: { bigint?: boolean }) => {
    const stat = options?.bigint ? await fs.lstat(file, { bigint: true }) : await fs.lstat(file);
    const size = sizes[file.split(/[\\/]/u).at(-1)!];
    if (size && !actualModelSizeFixtures.has(path.dirname(file)) && stat.isFile() && Number(stat.size) > 0) Object.assign(stat, { size: options?.bigint ? BigInt(size) : size });
    return stat;
  } };
});

it('distinguishes optional model files, loaded sessions and inference; invalidates a replaced or removed model', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-model-version-'));
  const models = path.join(profile, 'models');
  const fakeOrt = fakeModelRuntime(models);
  const encoder = createLibraryEncoder(models);
  const pixels = new Uint8Array(224 * 224 * 4);
  try {
    fakeOrt.create.mockReset().mockImplementation(async () => ({ run: fakeOrt.run, release: fakeOrt.release }));
    fakeOrt.release.mockReset().mockResolvedValue(undefined);
    fakeOrt.run.mockReset().mockResolvedValue({ embedding: { data: new Float32Array(512).fill(1) } });
    await mkdir(models);
    expect(await encoder.status()).toMatchObject({ image: 'unavailable', text: 'unavailable', diskBytes: 0,
      device: 'cpu', runtimeMemoryBytes: null, inference: { image: 'not-tested', text: 'not-tested' } });
    await writeFile(path.join(models, 'visual.onnx'), 'v1');
    await writeFile(path.join(models, 'text.onnx'), '');
    expect(await encoder.status()).toMatchObject({ image: 'files-present', text: 'unavailable',
      inference: { image: 'not-tested', text: 'not-tested' }, diskBytes: 344958414 });
    expect(fakeOrt.create).not.toHaveBeenCalled();
    const first = await encoder.acquire(true);
    expect(first.method).toBe('chinese-clip-vit-b-16');
    expect(first.text).toBeUndefined();
    expect(await encoder.status()).toMatchObject({ image: 'loaded', text: 'unavailable',
      inference: { image: 'not-tested', text: 'not-tested' } });
    await first.image(pixels);
    expect(await encoder.status()).toMatchObject({ inference: { image: 'passed' }, imageVersion: first.modelVersion });

    await writeFile(path.join(models, 'text.onnx'), 'text');
    await writeFile(path.join(models, 'vocab.txt'), '[PAD]\n[UNK]\n[CLS]\n[SEP]');
    const both = await encoder.acquire(true);
    expect(both.modelVersion).toBe(first.modelVersion);
    expect(fakeOrt.create).toHaveBeenCalledTimes(2);
    expect(await encoder.status()).toMatchObject({ text: 'loaded', inference: { text: 'not-tested' } });
    fakeOrt.run.mockRejectedValueOnce(Error('inference unavailable'));
    await expect(both.text!('甲')).rejects.toThrow('inference unavailable');
    expect(await encoder.status()).toMatchObject({ inference: { text: 'failed' } });
    await both.text!('乙');
    expect(await encoder.status()).toMatchObject({ inference: { text: 'passed' } });

    await rename(path.join(models, 'visual.onnx'), path.join(models, 'old.onnx'));
    await writeFile(path.join(models, 'visual.onnx'), 'v2');
    expect(await encoder.status()).toMatchObject({ image: 'files-present', text: 'files-present',
      inference: { image: 'not-tested', text: 'not-tested' } });
    const second = await encoder.acquire(true);
    expect(second.modelVersion).toBeTruthy();
    expect(second.modelVersion).not.toBe(first.modelVersion);
    expect(fakeOrt.release).toHaveBeenCalledTimes(2);
    expect(fakeOrt.create).toHaveBeenCalledTimes(4);
    await expect(first.image(pixels)).rejects.toThrow('Model changed');

    await rm(path.join(models, 'visual.onnx'));
    expect(await encoder.status()).toMatchObject({ image: 'unavailable', text: 'unavailable' });
    const fallback = await encoder.acquire(true);
    expect(fallback.method).toBe('color-layout');
    expect((await fallback.image(new Uint8Array(16 * 16 * 4))).length).toBe(768);
    expect(fakeOrt.release).toHaveBeenCalledTimes(4);
  } finally {
    try { await encoder.close(); await rm(profile, { recursive: true, force: true }); }
    finally { fakeOrt.dispose(); }
  }
});


it('keeps a late model inference isolated from a separate fixture failure', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-model-isolation-'));
  const a = path.join(profile, 'a'), b = path.join(profile, 'b');
  const firstRuntime = fakeModelRuntime(a), secondRuntime = fakeModelRuntime(b);
  const first = createLibraryEncoder(a), second = createLibraryEncoder(b);
  const embedding = { embedding: { data: new Float32Array(512).fill(1) } };
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { entered = resolve; });
  let work: Promise<Float32Array> | undefined;
  try {
    for (const runtime of [firstRuntime, secondRuntime]) {
      runtime.create.mockImplementation(async () => ({ run: runtime.run, release: runtime.release }));
      runtime.release.mockResolvedValue(undefined);
    }
    firstRuntime.run.mockImplementationOnce(async () => { entered(); await gate; return embedding; });
    secondRuntime.run.mockRejectedValueOnce(Error('second fixture failure'));
    await Promise.all([mkdir(a), mkdir(b)]);
    await Promise.all([a, b].map(dir => writeFile(path.join(dir, 'visual.onnx'), 'local weights')));
    const [aModel, bModel] = await Promise.all([first.acquire(false), second.acquire(false)]);
    const pixels = new Uint8Array(224 * 224 * 4);
    work = aModel.image(pixels);
    await pending;
    await expect(bModel.image(pixels)).rejects.toThrow('second fixture failure');
    release();
    expect(await work).toHaveLength(512);
    expect(firstRuntime.run).toHaveBeenCalledOnce();
    expect(secondRuntime.run).toHaveBeenCalledOnce();
    expect(await first.status()).toMatchObject({ inference: { image: 'passed' } });
    expect(await second.status()).toMatchObject({ inference: { image: 'failed' } });
  } finally {
    release();
    try { await work?.catch(() => undefined); await Promise.all([first.close(), second.close()]); await rm(profile, { recursive: true, force: true }); }
    finally { firstRuntime.dispose(); secondRuntime.dispose(); }
  }
});

// These visual-model fixtures create the local PNG files themselves and
// already substitute the optional ONNX runtime. Keep the real file, version,
// budget and fallback contracts without depending on the Windows ATTR
// helper's cold startup; windows-volume.test.ts covers the native boundary.
const localityFixtures = vi.hoisted(() => new Map<string, (file: string, signal?: AbortSignal) => Promise<'local' | 'unknown' | 'cloud-only'>>());
vi.mock('../../src/main/services/windows-volume', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/services/windows-volume')>();
  return { ...actual, queryWindowsFileAvailability: (file: string, signal?: AbortSignal) => {
    const fixture = localityFixtures.get(path.dirname(file));
    return fixture ? fixture(file, signal) : actual.queryWindowsFileAvailability(file, signal);
  } };
});
function localFixtureProbe(root: string) {
  const probe = vi.fn(async (file: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return path.extname(file) === '.png' ? 'local' as const : 'unknown' as const;
  });
  localityFixtures.set(root, probe);
  return Object.assign(probe, { dispose: () => localityFixtures.delete(root) });
}

it('does not load the installed optional model for pure identity or mood visual hypotheses', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-layout-dimensions-')));
  const models = path.join(profile, 'models', 'chinese-clip-vit-b-16'), root = path.join(profile, 'library');
  const fakeOrt = fakeModelRuntime(models), availability = localFixtureProbe(root);
  const index = createDesktopLibraryDirectoryIndex(profile);
  const engine = createLibraryVisualSearch(profile, index, async (_file, side) => Buffer.alloc(side * side * 4, 255));
  try {
    await Promise.all([mkdir(models, { recursive: true }), mkdir(root)]);
    await writeFile(path.join(models, 'visual.onnx'), 'installed');
    await copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(root, 'actor.png'));
    for (const aspect of ['identity', 'mood'] as const) {
      const query = { name: 'library.visual' as const, roots: [root], references: [{ root, relativePath: 'actor.png', aspect }] };
      expect(await engine.search(query, new AbortController().signal)).toMatchObject({ ok: true, data: { method: 'color-layout' } });
    }
    expect(fakeOrt.create).not.toHaveBeenCalled();
    expect(await engine.status()).toMatchObject({ image: 'files-present' });
  } finally {
    try { await engine.close(); index.close(); await rm(profile, { recursive: true, force: true }); }
    finally { availability.dispose(); fakeOrt.dispose(); }
  }
});

it('reuses visual features only for the active model version and keeps basic search usable after uninstall', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-model-features-')));
  const models = path.join(profile, 'models', 'chinese-clip-vit-b-16');
  const fakeOrt = fakeModelRuntime(models);
  const root = path.join(profile, 'library');
  const availability = localFixtureProbe(root);
  const index = createDesktopLibraryDirectoryIndex(profile);
  const decode = vi.fn(async (_source: string, side: number) => Buffer.alloc(side * side * 4, 255));
  const engine = createLibraryVisualSearch(profile, index, decode);
  const query = { name: 'library.visual' as const, roots: [root], references: [{ root, relativePath: 'actor.png' }] };
  const signal = new AbortController().signal;
  try {
    fakeOrt.create.mockReset().mockImplementation(async () => ({ run: fakeOrt.run, release: fakeOrt.release }));
    fakeOrt.release.mockReset().mockResolvedValue(undefined);
    fakeOrt.run.mockReset().mockResolvedValue({ embedding: { data: new Float32Array(512).fill(1) } });
    await Promise.all([mkdir(models, { recursive: true }), mkdir(root)]);
    await copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(root, 'actor.png'));
    await writeFile(path.join(models, 'visual.onnx'), 'v1');
    const first = await engine.search(query, signal);
    expect(first).toMatchObject({ ok: true, data: { method: 'chinese-clip-vit-b-16', modelVersion: expect.any(String) } });
    expect(decode).toHaveBeenCalledTimes(1);
    expect(availability.mock.calls.map(([file]) => file)).toContain(path.join(root, 'actor.png'));
    expect(await engine.search(query, signal)).toMatchObject({ data: { scan: { reusedFiles: 1 } } });
    expect(decode).toHaveBeenCalledTimes(1);
    await rename(path.join(models, 'visual.onnx'), path.join(models, 'old.onnx'));
    await writeFile(path.join(models, 'visual.onnx'), 'v2');
    const changed = await engine.search(query, signal);
    expect(changed).toMatchObject({ ok: true, data: { method: 'chinese-clip-vit-b-16' } });
    if (!first.ok || !changed.ok) throw Error('Visual queries failed.');
    expect(changed.data.modelVersion).not.toBe(first.data.modelVersion);
    expect(decode).toHaveBeenCalledTimes(2);
    await rm(path.join(models, 'visual.onnx'));
    expect(await engine.search(query, signal)).toMatchObject({ ok: true, data: { method: 'color-layout' } });
    expect(decode).toHaveBeenCalledTimes(3);
    expect(await engine.search({ ...query, references: undefined, text: 'actor' }, signal))
      .toMatchObject({ ok: true, data: { method: 'filename', candidates: [{ relativePath: 'actor.png' }] } });
  } finally {
    try { await engine.close(); index.close(); await rm(profile, { recursive: true, force: true }); }
    finally { availability.dispose(); fakeOrt.dispose(); }
  }
});

it.each(['reference', 'frame', 'candidate', 'text-only'] as const)(
  'falls back as one query on failed %s inference without charging twice', async kind => {
    const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-model-failure-')));
    const models = path.join(profile, 'models', 'chinese-clip-vit-b-16');
    const fakeOrt = fakeModelRuntime(models);
    const root = path.join(profile, 'library');
    const availability = localFixtureProbe(root);
    const index = createDesktopLibraryDirectoryIndex(profile);
    const decode = vi.fn(async (source: string, side: number) => Buffer.alloc(side * side * 4, source.endsWith('actor.png') ? 255 : 128));
    const engine = createLibraryVisualSearch(profile, index, decode);
    const query = { name: 'library.visual' as const, roots: [root], fileLimit: 2,
      ...(kind === 'text-only' ? { text: 'actor' } : kind === 'frame' ? {} :
        { references: [{ root, relativePath: 'actor.png' }] }) };
    const takeVisual = vi.fn().mockReturnValue(true);
    const access = { mayPreview: vi.fn().mockReturnValue(true), takeVisual };
    try {
      fakeOrt.create.mockReset().mockImplementation(async () => ({ run: fakeOrt.run, release: fakeOrt.release }));
      fakeOrt.release.mockReset().mockResolvedValue(undefined);
      const embedding = { embedding: { data: new Float32Array(512).fill(1) } };
      fakeOrt.run.mockReset().mockResolvedValue(embedding);
      if (kind === 'candidate' || kind === 'text-only') fakeOrt.run.mockResolvedValueOnce(embedding);
      fakeOrt.run.mockRejectedValueOnce(Error('runtime inference failed'));
      await Promise.all([mkdir(models, { recursive: true }), mkdir(root)]);
      await Promise.all(['actor.png', 'other.png'].map(name => copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(root, name))));
      await writeFile(path.join(models, 'visual.onnx'), 'v1');
      await writeFile(path.join(models, 'text.onnx'), 'text');
      await writeFile(path.join(models, 'vocab.txt'), '[PAD]\n[UNK]\n[CLS]\n[SEP]');
      const result = await engine.search(query, new AbortController().signal,
        kind === 'frame' ? new Uint8Array(224 * 224 * 4).fill(255) : undefined, undefined, access);
      expect(result).toMatchObject({ ok: true, data: { method: kind === 'text-only' ? 'filename' : 'color-layout',
        limitations: expect.arrayContaining(['IMAGE_MODEL_FAILED']) } });
      if (kind === 'text-only') {
        expect(result).toMatchObject({ data: { visualCoverage: 0, candidates: [{ relativePath: 'actor.png' }] } });
        expect(takeVisual).toHaveBeenCalledTimes(1);
      } else {
        expect(result).toMatchObject({ data: { scan: { filesScanned: 2, unreadable: 0 }, candidates: [
          { relativePath: 'actor.png', score: 1 }, { relativePath: 'other.png' },
        ] } });
        expect(takeVisual.mock.calls).toEqual([[path.join(root, 'actor.png')], [path.join(root, 'other.png')]]);
      }
      expect(availability.mock.calls.map(([file]) => file)).toContain(path.join(root, 'actor.png'));
      expect(await engine.status()).toMatchObject({ image: 'loaded', load: { image: 'passed' }, inference: { image: 'failed' } });
    } finally {
      try { await engine.close(); index.close(); await rm(profile, { recursive: true, force: true }); }
      finally { availability.dispose(); fakeOrt.dispose(); }
    }
  });

it('discloses failed model loading separately from untouched and inference evidence', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-model-load-failure-'));
  const fakeOrt = fakeModelRuntime(root);
  const encoder = createLibraryEncoder(root);
  try {
    fakeOrt.create.mockReset().mockRejectedValue(Error('bad model weights'));
    await writeFile(path.join(root, 'visual.onnx'), 'v1');
    expect(await encoder.status()).toMatchObject({ image: 'files-present', load: { image: 'not-tested' } });
    expect((await encoder.acquire(false)).method).toBe('color-layout');
    expect(await encoder.status()).toMatchObject({ image: 'files-present', load: { image: 'failed' },
      inference: { image: 'not-tested' } });
  } finally {
    try { await encoder.close(); await rm(root, { recursive: true, force: true }); }
    finally { fakeOrt.dispose(); }
  }
});

it.each(['reference-changed', 'candidate-revoked', 'cancelled'] as const)(
  'fallback honors %s across the failed model attempt', async kind => {
    const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-model-failure-pin-')));
    const models = path.join(profile, 'models', 'chinese-clip-vit-b-16');
    const fakeOrt = fakeModelRuntime(models);
    const root = path.join(profile, 'library');
    const availability = localFixtureProbe(root);
    const index = createDesktopLibraryDirectoryIndex(profile);
    const decode = vi.fn(async (_source: string, side: number) => Buffer.alloc(side * side * 4, 255));
    const engine = createLibraryVisualSearch(profile, index, decode);
    const controller = new AbortController();
    const actor = path.join(root, 'actor.png'), other = path.join(root, 'other.png');
    let revoked = false;
    const access = { mayPreview: vi.fn((file: string) => !(revoked && file === other)), takeVisual: vi.fn().mockReturnValue(true) };
    try {
      fakeOrt.create.mockReset().mockImplementation(async () => ({ run: fakeOrt.run, release: fakeOrt.release }));
      fakeOrt.release.mockReset().mockResolvedValue(undefined);
      fakeOrt.run.mockReset();
      if (kind === 'candidate-revoked') fakeOrt.run.mockResolvedValueOnce({ embedding: { data: new Float32Array(512).fill(1) } });
      fakeOrt.run.mockImplementationOnce(async () => {
        if (kind === 'reference-changed') await writeFile(actor, 'changed');
        if (kind === 'candidate-revoked') revoked = true;
        if (kind === 'cancelled') controller.abort();
        throw Error('model failed');
      });
      await Promise.all([mkdir(models, { recursive: true }), mkdir(root)]);
      await Promise.all([actor, other].map(file => copyFile('tests/fixtures/fla-object-motion/animate-5.png', file)));
      await writeFile(path.join(models, 'visual.onnx'), 'v1');
      const result = engine.search({ name: 'library.visual', roots: [root], references: [{ root, relativePath: 'actor.png' }] },
        controller.signal, undefined, undefined, access);
      if (kind === 'cancelled') {
        await expect(result).rejects.toThrow();
        expect(decode).toHaveBeenCalledTimes(1);
        expect(access.takeVisual).not.toHaveBeenCalled();
      } else if (kind === 'reference-changed') {
        expect(await result).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
        expect(decode).toHaveBeenCalledTimes(1);
        expect(access.takeVisual).not.toHaveBeenCalled();
      } else {
        expect(await result).toMatchObject({ ok: true, data: { method: 'color-layout',
          candidates: [{ relativePath: 'actor.png' }], scan: { filesScanned: 1, budgetSkipped: 1 } } });
        expect(access.takeVisual.mock.calls).toEqual([[actor], [other]]);
      }
    } finally {
      try { await engine.close(); index.close(); await rm(profile, { recursive: true, force: true }); }
      finally { availability.dispose(); fakeOrt.dispose(); }
    }
  });

it.each(['deadline', 'file-limit'] as const)('replays admitted A, denied B and failing C past the %s before paging to D', async stop => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-model-failure-window-')));
  const models = path.join(profile, 'models', 'chinese-clip-vit-b-16');
  const fakeOrt = fakeModelRuntime(models);
  const root = path.join(profile, 'library');
  const availability = localFixtureProbe(root);
  const index = createDesktopLibraryDirectoryIndex(profile);
  const engine = createLibraryVisualSearch(profile, index, async (_source, side) => Buffer.alloc(side * side * 4, 255));
  const paths = ['a.png', 'b.png', 'c.png', 'd.png'].map(name => path.join(root, name));
  const takeVisual = vi.fn((file: string) => file !== paths[1]);
  const access = { takeVisual, mayPreview: vi.fn().mockReturnValue(true) };
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    fakeOrt.create.mockReset().mockImplementation(async () => ({ run: fakeOrt.run, release: fakeOrt.release }));
    fakeOrt.release.mockReset().mockResolvedValue(undefined);
    fakeOrt.run.mockReset().mockResolvedValueOnce({ embedding: { data: new Float32Array(512).fill(1) } })
      .mockImplementationOnce(async () => {
        if (stop === 'deadline') now = 9000;
        throw Error('C inference failed');
      });
    await Promise.all([mkdir(models, { recursive: true }), mkdir(root)]);
    await Promise.all(paths.map(file => copyFile('tests/fixtures/fla-object-motion/animate-5.png', file)));
    await writeFile(path.join(models, 'visual.onnx'), 'v1');
    const query = { name: 'library.visual' as const, roots: [root],
      fileLimit: stop === 'deadline' ? 4 : 2, references: [{ root, relativePath: 'a.png' }] };
    const signal = new AbortController().signal;
    expect(await engine.search(query, signal, undefined, undefined, access)).toMatchObject({ ok: true, data: {
      method: 'color-layout', scan: { filesScanned: 2, budgetSkipped: 1, nextFileOffset: 3, unreadable: 0 },
      budget: { stopReason: stop === 'deadline' ? 'time-limit' : 'file-limit' },
      candidates: [{ relativePath: 'a.png' }, { relativePath: 'c.png' }],
    } });
    expect(takeVisual.mock.calls).toEqual(paths.slice(0, 3).map(file => [file]));
    now = 0;
    expect(await engine.search({ ...query, method: 'color-layout', fileOffset: 3 }, signal, undefined, undefined, access))
      .toMatchObject({ ok: true, data: { candidates: [{ relativePath: 'd.png' }], scan: { nextFileOffset: null } } });
    expect(takeVisual.mock.calls).toEqual(paths.map(file => [file]));
  } finally {
    try { await engine.close(); index.close(); await rm(profile, { recursive: true, force: true }); }
    finally { clock.mockRestore(); availability.dispose(); fakeOrt.dispose(); }
  }
});

it('carries the actual basic method and typed fallback reason through the native picture API', async () => {
  const { createFlaSymbolBrowser } = await import('../../src/main/ipc/fla-symbol-browser');
  const { FlaLibraryResultSchema } = await import('../../src/shared/fla-library-api');
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-model-failure-native-')));
  const models = path.join(profile, 'models', 'chinese-clip-vit-b-16');
  const fakeOrt = fakeModelRuntime(models);
  const root = path.join(profile, 'library');
  const availability = localFixtureProbe(root);
  const index = createDesktopLibraryDirectoryIndex(profile);
  const visual = createLibraryVisualSearch(profile, index, async (_source, side) => Buffer.alloc(side * side * 4, 255));
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual });
  try {
    fakeOrt.create.mockReset().mockImplementation(async () => ({ run: fakeOrt.run, release: fakeOrt.release }));
    fakeOrt.release.mockReset().mockResolvedValue(undefined);
    fakeOrt.run.mockReset().mockRejectedValue(Error('runtime inference failed'));
    await Promise.all([mkdir(models, { recursive: true }), mkdir(root)]);
    await copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(root, 'actor.png'));
    await writeFile(path.join(models, 'visual.onnx'), 'v1');
    const page = FlaLibraryResultSchema.parse(await browser.read(root, {
      kind: 'visual', aspect: 'outfit', pixels: new Uint8Array(224 * 224 * 4).fill(255),
    }));
    expect(page).toMatchObject({ kind: 'pictures', method: 'color-layout', limitations: ['IMAGE_MODEL_FAILED'],
      items: [{ relativePath: 'actor.png' }] });
  } finally {
    try { browser.close(); await visual.close(); index.close(); await rm(profile, { recursive: true, force: true }); }
    finally { availability.dispose(); fakeOrt.dispose(); }
  }
});

it('switches an explicit compatible offline package as a unit and does not reuse a prior package score identity', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-model-package-'));
  const models = path.join(profile, 'models');
  const fakeOrt = fakeModelRuntime(models);
  const encoder = createLibraryEncoder(models);
  const manifestFile = path.join(models, 'arsenal-vision-package.json');
  const contents = { 'visual.onnx': 'visual export', 'text.onnx': 'text export', 'vocab.txt': '[PAD]\n[UNK]\n[CLS]\n[SEP]' };
  actualModelSizeFixtures.add(models);
  modelManifestOpens.set(manifestFile, 0);
  const vocabularyFile = path.join(models, 'vocab.txt');
  modelVocabularyReads.set(vocabularyFile, 0);
  let unavailable: string | undefined;
  const locality = vi.fn(async (file: string) => file === unavailable ? 'cloud-only' as const : 'local' as const);
  localityFixtures.set(models, locality);
  const packageManifest = (revision: string) => ({
    format: 'panda-stage-chinese-clip-onnx-v1', revision,
    files: Object.fromEntries(Object.entries(contents).map(([name, value]) => [name, {
      bytes: Buffer.byteLength(value), sha256: createHash('sha256').update(value).digest('hex'),
    }])),
  });
  try {
    await mkdir(models);
    await Promise.all(Object.entries(contents).map(([name, value]) => writeFile(path.join(models, name), value)));
    await writeFile(manifestFile, JSON.stringify(packageManifest('local-v1')));
    fakeOrt.create.mockImplementation(async () => ({ run: fakeOrt.run, release: fakeOrt.release }));
    fakeOrt.release.mockResolvedValue(undefined);
    fakeOrt.run.mockResolvedValue({ embedding: { data: new Float32Array(512).fill(1) } });
    unavailable = manifestFile;
    expect(await encoder.status()).toMatchObject({ packageState: 'unavailable', image: 'unavailable' });
    expect((await encoder.acquire(true)).method).toBe('color-layout');
    expect(modelManifestOpens.get(manifestFile)).toBe(0);
    expect(fakeOrt.create).not.toHaveBeenCalled();
    unavailable = path.join(models, 'visual.onnx');
    expect((await encoder.acquire(true)).method).toBe('color-layout');
    expect(fakeOrt.create).not.toHaveBeenCalled();
    unavailable = path.join(models, 'vocab.txt');
    const imageOnly = await encoder.acquire(true);
    expect(imageOnly.method).toBe('chinese-clip-vit-b-16');
    expect(imageOnly.text).toBeUndefined();
    expect(modelVocabularyReads.get(vocabularyFile)).toBe(0);
    expect(fakeOrt.create).toHaveBeenCalledTimes(1);
    unavailable = path.join(models, 'text.onnx');
    expect((await encoder.acquire(true)).text).toBeUndefined();
    expect(fakeOrt.create).toHaveBeenCalledTimes(1);
    unavailable = undefined;
    await encoder.close();
    expect(await encoder.status()).toMatchObject({ packageRevision: 'local-v1', packageState: 'declared', image: 'files-present', text: 'files-present' });
    const first = await encoder.acquire(true);
    await first.image(new Uint8Array(224 * 224 * 4));
    await first.text!('甲');
    expect(await encoder.status()).toMatchObject({ inference: { image: 'passed', text: 'passed' } });

    // A new package is a different feature space even when the weight file
    // metadata has not changed (e.g. a revised local export/version contract).
    await writeFile(manifestFile, JSON.stringify(packageManifest('local-v2')));
    expect(await encoder.status()).toMatchObject({ packageRevision: 'local-v2', image: 'files-present',
      inference: { image: 'not-tested', text: 'not-tested' } });
    const second = await encoder.acquire(true);
    expect(second.modelVersion).not.toBe(first.modelVersion);
    expect(second.textModelVersion).not.toBe(first.textModelVersion);
    await expect(first.image(new Uint8Array(224 * 224 * 4))).rejects.toThrow('Model changed');
    await expect(first.text!('甲')).rejects.toThrow('Model changed');

    // A partial explicit package must not borrow a legacy/default file or
    // expose a loaded image from another revision.
    await rm(path.join(models, 'text.onnx'));
    expect(await encoder.status()).toMatchObject({ packageRevision: 'local-v2', packageState: 'incomplete', image: 'unavailable', text: 'unavailable' });
    expect((await encoder.acquire(true)).method).toBe('color-layout');
    await writeFile(path.join(models, 'text.onnx'), contents['text.onnx']);
    await writeFile(manifestFile, JSON.stringify(packageManifest('local-v3')));
    fakeOrt.create.mockImplementation(async file => {
      if (file.endsWith('text.onnx')) await writeFile(manifestFile, JSON.stringify(packageManifest('local-v4')));
      return { run: fakeOrt.run, release: fakeOrt.release };
    });
    // A package changing between creation of the image and text sessions must
    // not publish either session under the new version's identity.
    expect((await encoder.acquire(true)).method).toBe('color-layout');
    expect(await encoder.status()).toMatchObject({ packageRevision: 'local-v4', image: 'files-present', text: 'files-present' });
    await writeFile(manifestFile, JSON.stringify({ ...packageManifest('bad'), extras: ['../../private'] }));
    expect(await encoder.status()).toMatchObject({ packageState: 'invalid', image: 'unavailable' });
    expect((await encoder.acquire(true)).method).toBe('color-layout');
  } finally {
    try { await encoder.close(); await rm(profile, { recursive: true, force: true }); }
    finally { actualModelSizeFixtures.delete(models); modelManifestOpens.delete(manifestFile); modelVocabularyReads.delete(vocabularyFile); localityFixtures.delete(models); fakeOrt.dispose(); }
  }
});


it('configures only a bundled DirectML backend, invalidates sessions on device switch and falls back on load failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-model-device-'));
  const runtime = fakeModelRuntime(root);
  const encoder = createLibraryEncoder(root);
  const pixels = new Uint8Array(224 * 224 * 4);
  try {
    await writeFile(path.join(root, 'visual.onnx'), 'local weights');
    runtime.create.mockImplementation(async () => ({ run: runtime.run, release: runtime.release }));
    runtime.release.mockResolvedValue(undefined);
    runtime.run.mockResolvedValue({ embedding: { data: new Float32Array(512).fill(1) } });
    supportedBackends.mockReturnValue([{ name: 'cpu', bundled: true }, { name: 'dml', bundled: false }]);
    const unavailable = await encoder.acquire(false, 'gpu-preferred');
    expect(unavailable.executionProvider).toBe('cpu');
    expect(runtime.create.mock.calls[0]?.[1]).toMatchObject({ executionProviders: ['cpu'] });
    await encoder.close();
    supportedBackends.mockReturnValue([{ name: 'cpu', bundled: true }, { name: 'dml', bundled: true }]);
    runtime.create.mockRejectedValueOnce(Error('DirectML device initialization failed'));
    const fallback = await encoder.acquire(false, 'gpu-preferred');
    expect(fallback.executionProvider).toBe('cpu');
    expect(runtime.create.mock.calls.slice(1).map(call => call[1])).toMatchObject([
      { executionProviders: ['dml', 'cpu'], executionMode: 'sequential', enableMemPattern: false },
      { executionProviders: ['cpu'] },
    ]);
    await encoder.close();
    const selected = await encoder.acquire(false, 'gpu-preferred');
    expect(selected.executionProvider).toBe('dml');
    await selected.image(pixels);
    expect(await encoder.status('gpu-preferred')).toMatchObject({ device: 'unknown', executionProvider: 'dml',
      physicalDeviceVerified: false, runtimeMemoryBytes: null, inference: { image: 'passed' } });
    expect(await encoder.status('cpu')).toMatchObject({ inference: { image: 'not-tested' } });
    await encoder.close();
    const cpu = await encoder.acquire(false, 'cpu');
    expect(cpu.executionProvider).toBe('cpu');
    expect(cpu.modelVersion).toBe(selected.modelVersion);
    await expect(selected.image(pixels)).rejects.toThrow('Model changed');
    expect(await encoder.status()).toMatchObject({ executionProvider: 'cpu', inference: { image: 'not-tested' } });
  } finally {
    try { await encoder.close(); await rm(root, { recursive: true, force: true }); }
    finally { supportedBackends.mockReset(); runtime.dispose(); }
  }
});

it('isolates CPU and DirectML cached features and replays a failed GPU text/crop query once on CPU', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-device-ranking-')));
  const models = path.join(profile, 'models', 'chinese-clip-vit-b-16'), root = path.join(profile, 'library');
  const runtime = fakeModelRuntime(models), availability = localFixtureProbe(root);
  const index = createDesktopLibraryDirectoryIndex(profile);
  let preference: 'cpu' | 'gpu-preferred' = 'cpu', failGpu = false;
  const decode = vi.fn(async (_file: string, side: number) => Buffer.alloc(side * side * 4, 255));
  const policy = { refresh: async () => ({ diskPressure: 'normal' as const, diskAvailableBytes: 2 * 1024 ** 3,
    visualFileLimit: 1000, visualWorkload: 'normal' as const, visualDevicePreference: preference }), canWrite: () => true };
  const engine = createLibraryVisualSearch(profile, index, decode, undefined, undefined, profile, undefined, undefined, policy);
  const takeVisual = vi.fn().mockReturnValue(true);
  const access = { mayPreview: () => true, takeVisual };
  const signal = new AbortController().signal;
  try {
    await Promise.all([mkdir(models, { recursive: true }), mkdir(root)]);
    await Promise.all(['actor.png', 'other.png'].map(name => copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(root, name))));
    await writeFile(path.join(models, 'visual.onnx'), 'v1');
    await writeFile(path.join(models, 'text.onnx'), 'text');
    await writeFile(path.join(models, 'vocab.txt'), '[PAD]\n[UNK]\n[CLS]\n[SEP]');
    supportedBackends.mockReturnValue([{ name: 'cpu', bundled: true }, { name: 'dml', bundled: true }]);
    let gpuRuns = 0;
    runtime.create.mockImplementation(async (_file, options) => ({
      run: async () => {
        const dml = (options as { executionProviders: string[] }).executionProviders.includes('dml');
        if (dml && failGpu && ++gpuRuns === 3) throw Error('GPU lost');
        return { embedding: { data: new Float32Array(512).fill(1) } };
      },
      release: runtime.release,
    }));
    const query = { name: 'library.visual' as const, roots: [root], text: '甲',
      references: [{ root, relativePath: 'actor.png' }] };
    expect(await engine.search(query, signal, undefined, undefined, access)).toMatchObject({ ok: true, data: {
      execution: { requestedDevice: 'cpu', configuredProvider: 'cpu', physicalDeviceVerified: false, gpuFallback: false },
      scan: { filesScanned: 2, reusedFiles: 1 },
    } });
    const initialDecode = decode.mock.calls.length;
    preference = 'gpu-preferred';
    const accelerated = await engine.search(query, signal);
    expect(accelerated).toMatchObject({ ok: true, data: { execution: { configuredProvider: 'dml',
      physicalDeviceVerified: false, gpuFallback: false }, elapsedMs: expect.any(Number) } });
    expect(decode.mock.calls.length).toBeGreaterThan(initialDecode);
    const warmDecode = decode.mock.calls.length;
    expect(await engine.search(query, signal)).toMatchObject({ data: { scan: { reusedFiles: 2 } } });
    expect(decode.mock.calls.length).toBe(warmDecode);
    const { createFlaSymbolBrowser } = await import('../../src/main/ipc/fla-symbol-browser');
    const { FlaLibraryResultSchema } = await import('../../src/shared/fla-library-api');
    const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual: engine });
    try {
      expect(FlaLibraryResultSchema.parse(await browser.read(root, { kind: 'visual', text: '甲' })))
        .toMatchObject({ kind: 'pictures', method: 'chinese-clip-vit-b-16',
          execution: { configuredProvider: 'dml', physicalDeviceVerified: false }, elapsedMs: expect.any(Number), reusedFiles: 0 });
      expect(FlaLibraryResultSchema.parse(await browser.read(root, { kind: 'visual', text: '甲' })))
        .toMatchObject({ kind: 'pictures', execution: { configuredProvider: 'dml' }, reusedFiles: 2 });
    } finally { browser.close(); }
    failGpu = true;
    takeVisual.mockClear();
    const crop = { x: .1, y: .1, width: .5, height: .5 };
    expect(await engine.search({ ...query, references: [{ ...query.references[0]!, region: crop, candidateRegion: crop }] },
      signal, undefined, undefined, access)).toMatchObject({ ok: true, data: {
      execution: { requestedDevice: 'gpu-preferred', configuredProvider: 'cpu', gpuFallback: true, physicalDeviceVerified: false },
      method: 'chinese-clip-vit-b-16', evidence: expect.arrayContaining([{ kind: 'text' }]), scan: { filesScanned: 2 },
    } });
    expect(takeVisual).toHaveBeenCalledTimes(2);
  } finally {
    try { await engine.close(); index.close(); await rm(profile, { recursive: true, force: true }); }
    finally { supportedBackends.mockReset(); availability.dispose(); runtime.dispose(); }
  }
});
