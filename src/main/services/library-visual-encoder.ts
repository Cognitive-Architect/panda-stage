import { hash } from 'node:crypto';
import { lstat, open, readFile } from 'node:fs/promises';
import { z } from 'zod';
import path from 'node:path';
import type { ArsenalVisualDevicePreference } from '../../shared/resource-library-api';
import type { LibraryAspect } from '../../shared/fla-library-api';
import { aspectSimilarity } from './library-visual-aspects';
import type { InferenceSession } from 'onnxruntime-node';
import { selectedSourceVersion } from './selected-source-version';
import { queryWindowsFileAvailability } from './windows-volume';

export class VisualInferenceError extends Error {
  constructor(readonly kind: 'image' | 'text', cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Chinese-CLIP inference failed.', { cause });
    this.name = 'VisualInferenceError';
  }
}

export type VisualMethod = 'chinese-clip-vit-b-16' | 'color-layout';
export type VisualTerm = { feature: Float32Array; weight: number; avoid?: boolean; aspect?: LibraryAspect; layout?: Float32Array };
export interface VisualEncoder {
  method: VisualMethod;
  side: number;
  // File identity, not a claim that the installed bytes have been authenticated.
  modelVersion?: string;
  textModelVersion?: string;
  // Configured session provider, not a claim that every operation ran on it.
  executionProvider?: 'cpu' | 'dml';
  image: (bitmap: Uint8Array) => Promise<Float32Array>;
  text?: (phrase: string) => Promise<Float32Array>;
}

// Chinese-CLIP ViT-B/16 uses BERT WordPiece, 50 content pieces and two boundary tokens.
export function encodeClipWords(phrase: string, vocab: ReadonlyMap<string, number>) {
  const pieces: number[] = [vocab.get('[CLS]')!];
  const clean = phrase.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '')
    .replace(/[\t\r\n]/gu, ' ').replace(/\p{C}/gu, '')
    .replace(/[\p{Script=Han}\p{P}\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e]/gu, ' $& ');
  for (const token of clean.split(/\s+/u).filter(Boolean)) {
    const letters = Array.from(token);
    const word: number[] = [];
    let start = 0;
    while (letters.length <= 100 && start < letters.length) {
      let end = letters.length;
      for (; end > start; end--) {
        const piece = (start ? '##' : '') + letters.slice(start, end).join('');
        const index = vocab.get(piece);
        if (index !== undefined) { word.push(index); break; }
      }
      if (end === start) break;
      start = end;
    }
    if (start === letters.length) pieces.push(...word);
    else pieces.push(vocab.get('[UNK]')!);
    if (pieces.length >= 51) break;
  }
  pieces.length = Math.min(pieces.length, 51);
  pieces.push(vocab.get('[SEP]')!);
  const ids = new BigInt64Array(52), mask = new BigInt64Array(52);
  pieces.forEach((id, i) => { ids[i] = BigInt(id); mask[i] = 1n; });
  return { ids, mask };
}

const mean = [0.48145466, 0.4578275, 0.40821073];
const std = [0.26862954, 0.26130258, 0.27577711];

// Electron's premultiplied BGRA bitmap on Windows. Composite onto white before normalization.
export function imageChannels(bitmap: Uint8Array, clip: boolean) {
  const size = bitmap.length / 4;
  const result = new Float32Array(size * 3);
  for (let i = 0; i < size; i++) {
    const white = 255 - bitmap[i * 4 + 3]!;
    for (let k = 0; k < 3; k++) {
      const v = Math.min(255, white + bitmap[4 * i + 2 - k]!) / 255;
      result[k * size + i] = clip ? (v - mean[k]!) / std[k]! : v;
    }
  }
  return result;
}

export function rankVisualMatch(method: VisualMethod, vector: Float32Array, terms: readonly VisualTerm[], layout?: Float32Array,
  targets?: ReadonlyArray<{ feature: Float32Array; layout?: Float32Array } | undefined>) {
  let score = 0, weight = 0;
  const similarities = terms.map((term, index) => {
    const targetVector = targets?.[index]?.feature ?? vector;
    const feature = term.feature;
    if (targetVector.length !== feature.length || !targetVector.length) throw Error('Incompatible visual features.');
    let sum = 0;
    if (method === 'color-layout') {
      for (let i = 0; i < targetVector.length; i++) sum += (feature[i]! - targetVector[i]!) ** 2;
      sum = 1 - Math.sqrt(sum / targetVector.length);
    } else {
      for (let i = 0; i < targetVector.length; i++) sum += feature[i]! * targetVector[i]!;
    }
    const source = term.layout ?? (method === 'color-layout' ? feature : undefined);
    const target = (targets?.[index] ? targets[index]!.layout : layout) ?? (method === 'color-layout' ? targetVector : undefined);
    if (term.aspect && term.aspect !== 'appearance' && source && target) {
      sum = aspectSimilarity(term.aspect, sum, source, target);
    }
    const similarity = Math.max(-1, Math.min(1, sum));
    score += similarity * term.weight * (term.avoid ? -1 : 1);
    weight += term.weight;
    return similarity;
  });
  return { score: weight ? score / weight : 0, similarities };
}

const basic: VisualEncoder = {
  method: 'color-layout', side: 16, image: async bitmap => imageChannels(bitmap, false),
};

function embedding(result: InferenceSession.ReturnType) {
  const data = result.embedding?.data;
  if (!(data instanceof Float32Array) || data.length !== 512) throw Error('Invalid Chinese-CLIP output.');
  const norm = Math.hypot(...data);
  if (!Number.isFinite(norm) || norm === 0) throw Error('Empty Chinese-CLIP output.');
  return data.map(n => n / norm);
}

// The application never fetches models. Installation is a separate, explicit local choice.
// The directory is provided by Main, never by an IPC request or by an asset manifest.
const modelRevision = '18ab3f78a52163f81ecdb700f2d26eb3a01b3b7b';
const sizes = { 'visual.onnx': 344958414, 'vocab.txt': 109540, 'text.onnx': 408498740 };
const packageName = 'arsenal-vision-package.json';
const packageLimit = 16 * 1024;
const packageEntry = (max: number) => z.strictObject({ bytes: z.number().int().positive().max(max), sha256: z.string().regex(/^[0-9a-f]{64}$/u) });
const packageSchema = z.strictObject({
  format: z.literal('panda-stage-chinese-clip-onnx-v1'),
  revision: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u),
  files: z.strictObject({
    'visual.onnx': packageEntry(2 * 1024 ** 3),
    'text.onnx': packageEntry(2 * 1024 ** 3),
    'vocab.txt': packageEntry(16 * 1024 ** 2),
  }),
});
type Package = { state: 'legacy' | 'declared' | 'invalid' | 'unavailable'; revision?: string; token?: string; sizes?: typeof sizes };
const legacyPackage: Package = { state: 'legacy', revision: modelRevision, token: modelRevision, sizes };
const invalidPackage: Package = { state: 'invalid' };
const unavailablePackage: Package = { state: 'unavailable' };

// An explicitly selected offline package declares the same tensor/tokenizer
// contract. This receipt is not proof that its ONNX sessions can execute;
// actual load/inference status remains separate. The installer hashes bytes.
async function readPackage(directory: string): Promise<Package> {
  const file = path.join(directory, packageName);
  let before;
  try { before = await lstat(file, { bigint: true }); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? legacyPackage : unavailablePackage; }
  if (!before.isFile() || before.size <= 0n || before.size > BigInt(packageLimit)) return invalidPackage;
  try {
    // Capability/status checks must not download an offline manifest.
    if (await queryWindowsFileAvailability(file) !== 'local') return unavailablePackage;
    const current = await lstat(file, { bigint: true });
    if (!current.isFile() || selectedSourceVersion(current) !== selectedSourceVersion(before)) return invalidPackage;
    const handle = await open(file, 'r');
    try {
      const same = (actual: typeof before) => actual.isFile() && selectedSourceVersion(actual) === selectedSourceVersion(before);
      if (!same(await handle.stat({ bigint: true }))) return invalidPackage;
      const bytes = Buffer.alloc(packageLimit + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== Number(before.size) || !same(await handle.stat({ bigint: true }))) return invalidPackage;
      const manifest = packageSchema.parse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/u, '')));
      if (!same(await lstat(file, { bigint: true }))) return invalidPackage;
      return { state: 'declared', revision: manifest.revision,
        token: hash('sha256', JSON.stringify(manifest)),
        sizes: { 'visual.onnx': manifest.files['visual.onnx'].bytes,
          'text.onnx': manifest.files['text.onnx'].bytes, 'vocab.txt': manifest.files['vocab.txt'].bytes } };
    } finally { await handle.close(); }
  } catch { return invalidPackage; }
}
type ModelFile = { path?: string; bytes: number; version?: string };
type InferenceKind = 'image' | 'text';
type InferenceEvidence = { version: string; result: 'passed' | 'failed' };

export function createLibraryEncoder(directory?: string) {
  let image: InferenceSession | undefined, text: InferenceSession | undefined;
  let imageVersion: string | undefined, textVersion: string | undefined;
  let vocab: Map<string, number> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let loading: Promise<VisualEncoder> | undefined;
  let provider: 'cpu' | 'dml' | undefined;
  let loadedPreference: ArsenalVisualDevicePreference | undefined;
  let evidencePreference: ArsenalVisualDevicePreference | undefined;
  let evidenceProvider: 'cpu' | 'dml' | undefined;
  const running = new Set<Promise<InferenceSession.ReturnType>>();
  const inference: Partial<Record<InferenceKind, InferenceEvidence>> = {};
  const loads: Partial<Record<InferenceKind, InferenceEvidence>> = {};

  async function release(sessions: readonly (InferenceSession | undefined)[]) {
    await Promise.allSettled(running);
    await Promise.allSettled(sessions.map(session => session?.release()));
  }
  async function unload() {
    clearTimeout(timer);
    const sessions = [image, text];
    image = text = vocab = imageVersion = textVersion = provider = loadedPreference = undefined;
    await release(sessions);
  }
  async function close() {
    while (loading) await loading;
    await unload();
  }

  // Metadata is observed on demand (no model download, tensor allocation or
  // whole-weight hashing for capability discovery). The explicit installer
  // separately verifies the SHA256 of the supported package.
  async function modelFile(name: keyof typeof sizes, declaration: Package): Promise<ModelFile> {
    if (!directory) return { bytes: 0 };
    const file = path.join(directory, name);
    try {
      const info = await lstat(file, { bigint: true });
      if (!info.isFile()) return { bytes: 0 };
      return { path: file, bytes: Number(info.size),
        ...(declaration.sizes && info.size === BigInt(declaration.sizes[name]) ? {
          version: hash('sha256', JSON.stringify([declaration.token, name, selectedSourceVersion(info)])),
        } : {}) };
    } catch { return { bytes: 0 }; }
  }

  async function installed() {
    const declared = directory ? await readPackage(directory) : legacyPackage;
    let [visual, language, words] = await Promise.all([modelFile('visual.onnx', declared), modelFile('text.onnx', declared), modelFile('vocab.txt', declared)]);
    const final = directory ? await readPackage(directory) : legacyPackage;
    const declaration = final.state === declared.state && final.token === declared.token ? declared : invalidPackage;
    const complete = !!visual.version && !!language.version && !!words.version;
    const packageState = declaration.state === 'declared' && !complete ? 'incomplete' : declaration.state;
    if (packageState === 'invalid' || packageState === 'incomplete' || packageState === 'unavailable') {
      // Never combine explicit package parts with a legacy or other export.
      visual = { ...visual, version: undefined };
      language = { ...language, version: undefined };
      words = { ...words, version: undefined };
    }
    const textVersion = visual.version && language.version && words.version
      ? hash('sha256', JSON.stringify([visual.version, language.version, words.version])) : undefined;
    return { visual, language, words, textVersion, declaration, packageState };
  }

  // Discovery must not load the model, allocate tensors or extend the idle timer.
  async function status(preference: ArsenalVisualDevicePreference = 'cpu') {
    const { visual, language, words, textVersion: installedText, declaration, packageState } = await installed();
    const imageLoaded = !!image && imageVersion === visual.version;
    const textLoaded = imageLoaded && !!text && textVersion === installedText;
    const evidence = (kind: InferenceKind, version: string | undefined) =>
      evidencePreference === preference && version && inference[kind]?.version === version ? inference[kind]!.result : 'not-tested';
    return {
      image: imageLoaded ? 'loaded' : visual.version ? 'files-present' : 'unavailable',
      text: textLoaded ? 'loaded' : installedText ? 'files-present' : 'unavailable',
      supportedRevision: modelRevision, packageRevision: declaration.revision ?? null, packageState, versionKind: 'file-metadata', device: preference === 'cpu' && provider !== 'dml' ? 'cpu' : 'unknown', runtimeMemoryBytes: null,
      requestedDevice: preference, executionProvider: imageLoaded ? provider ?? null : null,
      // ORT's Node binding exposes backend support/configuration, not physical-device
      // or per-node placement. DML can legitimately delegate operations to CPU.
      physicalDeviceVerified: false,
      diskBytes: visual.bytes + language.bytes + words.bytes,
      files: Object.entries({ 'visual.onnx': visual, 'text.onnx': language, 'vocab.txt': words }).map(([name, entry]) => ({
        name, bytes: entry.bytes, expectedBytes: declaration.sizes?.[name as keyof typeof sizes] ?? null,
        state: entry.version ? 'complete-size' : entry.path ? 'incomplete' : 'unavailable',
      })),
      imageVersion: visual.version, textVersion: installedText,
      inference: { image: evidence('image', visual.version), text: evidence('text', installedText) },
      load: {
        image: evidencePreference === preference && visual.version && loads.image?.version === visual.version ? loads.image!.result : 'not-tested',
        text: evidencePreference === preference && installedText && loads.text?.version === installedText ? loads.text!.result : 'not-tested',
      },
    };
  }

  async function infer(kind: InferenceKind, session: InferenceSession, version: string, feeds: InferenceSession.FeedsType) {
    const current = () => (kind === 'image' ? image : text) === session &&
      (kind === 'image' ? imageVersion : textVersion) === version;
    if (!current()) throw new VisualInferenceError(kind, Error('Model changed; search again.'));
    const work = Promise.resolve().then(() => session.run(feeds));
    running.add(work);
    try {
      const result = embedding(await work);
      if (!current()) throw Error('Model changed; search again.');
      inference[kind] = { version, result: 'passed' };
      return result;
    } catch (error) {
      if (current()) inference[kind] = { version, result: 'failed' };
      throw new VisualInferenceError(kind, error);
    } finally { running.delete(work); }
  }

  async function load(withText: boolean, preference: ArsenalVisualDevicePreference, forceCpu = false): Promise<VisualEncoder> {
    if (!directory) return basic;
    const files = await installed();
    if (image && (imageVersion !== files.visual.version || loadedPreference !== preference || (forceCpu && provider !== 'cpu'))) {
      await unload();
      // The public file identity stays stable but previous inference evidence
      // cannot be attributed to a newly selected execution provider.
      delete inference.image; delete inference.text; delete loads.image; delete loads.text;
    }
    else if (text && textVersion !== files.textVersion) {
      const old = text;
      text = vocab = textVersion = undefined;
      await release([old]);
    }
    if (!files.visual.version) return basic;
    try {
      const ort = await import('onnxruntime-node');
      // DirectML is a supported Windows EP in the bundled Node runtime. Do
      // not request optional/uninstalled EPs or fetch drivers/weights. A
      // backend listing alone says nothing about actual GPU hardware.
      const chosen = provider ?? (!forceCpu && preference === 'gpu-preferred' &&
        ort.listSupportedBackends().some(backend => backend.name === 'dml' && backend.bundled) ? 'dml' : 'cpu');
      // Keep evidence from an idle, unloaded generation only when the next
      // request uses the same preference and provider.
      if (evidencePreference !== preference || evidenceProvider !== chosen) {
        delete inference.image; delete inference.text; delete loads.image; delete loads.text;
        evidencePreference = preference; evidenceProvider = chosen;
      }
      const options: InferenceSession.SessionOptions = chosen === 'dml'
        ? { executionProviders: ['dml', 'cpu'], executionMode: 'sequential', enableMemPattern: false, intraOpNumThreads: 3 }
        : { executionProviders: ['cpu'], intraOpNumThreads: 3 };
      if (!image) {
        if (files.declaration.state === 'declared' && await queryWindowsFileAvailability(files.visual.path!) !== 'local')
          throw Error('The selected visual model is not available locally.');
        const session = await ort.InferenceSession.create(files.visual.path!, options);
        if ((await installed()).visual.version !== files.visual.version) {
          await release([session]);
          return basic;
        }
        image = session;
        provider = chosen; loadedPreference = preference;
        imageVersion = files.visual.version;
        loads.image = { version: imageVersion, result: 'passed' };
      }
      if (withText && !text && files.textVersion) {
        try {
          if (files.declaration.state === 'declared' && await queryWindowsFileAvailability(files.words.path!) !== 'local')
            throw Error('The selected vocabulary is not available locally.');
          const words = await readFile(files.words.path!, 'utf8');
          const dictionary = new Map(words.split(/\r?\n/u).map((word, i) => [word, i]));
          if (dictionary.get('[PAD]') !== 0 || !['[UNK]', '[CLS]', '[SEP]'].every(token => dictionary.has(token)))
            throw Error('Incompatible Chinese-CLIP vocabulary.');
          if (files.declaration.state === 'declared' && await queryWindowsFileAvailability(files.language.path!) !== 'local')
            throw Error('The selected text model is not available locally.');
          const session = await ort.InferenceSession.create(files.language.path!, options);
          if ((await installed()).textVersion !== files.textVersion) await release([session]);
          else {
            vocab = dictionary;
            text = session;
            textVersion = files.textVersion;
            loads.text = { version: textVersion, result: 'passed' };
          }
        } catch (error) {
          if (chosen === 'dml') throw error;
          loads.text = { version: files.textVersion, result: 'failed' };
        }
      }
      // A replacement between the image and text loads cannot publish a
      // mismatched pair. Keep one generation for the whole query.
      const final = await installed();
      if (final.visual.version !== imageVersion) {
        await unload();
        return basic;
      }
      if (text && final.textVersion !== textVersion) {
        const old = text;
        text = vocab = textVersion = undefined;
        await release([old]);
      }
      const visual = image, language = text, words = vocab;
      const visualVersion = imageVersion!, languageVersion = textVersion;
      const tensor = (data: BigInt64Array) => new ort.Tensor('int64', data, [1, 52]);
      return {
        method: 'chinese-clip-vit-b-16', side: 224, modelVersion: visualVersion, textModelVersion: languageVersion, executionProvider: chosen,
        image: async bitmap => {
          try {
            const pixel_values = new ort.Tensor('float32', imageChannels(bitmap, true), [1, 3, 224, 224]);
            return await infer('image', visual, visualVersion, { pixel_values });
          } catch (error) {
            if (error instanceof VisualInferenceError) throw error;
            if (image === visual && imageVersion === visualVersion) inference.image = { version: visualVersion, result: 'failed' };
            throw new VisualInferenceError('image', error);
          }
        },
        text: !language || !words || !languageVersion ? undefined : async phrase => {
          try {
            const { ids, mask } = encodeClipWords(phrase, words);
            return await infer('text', language, languageVersion, { input_ids: tensor(ids), attention_mask: tensor(mask),
              token_type_ids: tensor(new BigInt64Array(52)) });
          } catch (error) {
            if (error instanceof VisualInferenceError) throw error;
            if (text === language && textVersion === languageVersion) inference.text = { version: languageVersion, result: 'failed' };
            throw new VisualInferenceError('text', error);
          }
        },
      };
    } catch {
      if (!forceCpu && preference === 'gpu-preferred') {
        await unload();
        delete inference.image; delete inference.text; delete loads.image; delete loads.text;
        // Reload both towers on CPU rather than mixing provider-dependent
        // scores or dropping text after a DML failure.
        return load(withText, preference, true);
      }
      evidencePreference = preference; evidenceProvider = 'cpu';
      loads.image = { version: files.visual.version, result: 'failed' };
      return basic;
    }
  }

  async function acquire(withText: boolean, preference: ArsenalVisualDevicePreference = 'cpu', forceCpu = false): Promise<VisualEncoder> {
    clearTimeout(timer);
    while (loading) await loading;
    loading = load(withText, preference, forceCpu);
    try { return await loading; }
    finally {
      loading = undefined;
      clearTimeout(timer);
      if (image) timer = setTimeout(() => void close(), 120_000).unref();
    }
  }
  return { acquire, close, status };
}
