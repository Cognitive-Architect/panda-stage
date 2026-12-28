import { hash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LibraryAspect } from '../../shared/fla-library-api';
import { aspectSimilarity } from './library-visual-aspects';
import type { InferenceSession } from 'onnxruntime-node';
import { selectedSourceVersion } from './selected-source-version';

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
type ModelFile = { path?: string; bytes: number; version?: string };
type InferenceKind = 'image' | 'text';
type InferenceEvidence = { version: string; result: 'passed' | 'failed' };

export function createLibraryEncoder(directory?: string) {
  let image: InferenceSession | undefined, text: InferenceSession | undefined;
  let imageVersion: string | undefined, textVersion: string | undefined;
  let vocab: Map<string, number> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let loading: Promise<VisualEncoder> | undefined;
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
    image = text = vocab = imageVersion = textVersion = undefined;
    await release(sessions);
  }
  async function close() {
    while (loading) await loading;
    await unload();
  }

  // Metadata is observed on demand (no model download, tensor allocation or
  // whole-weight hashing for capability discovery). The explicit installer
  // separately verifies the SHA256 of the supported package.
  async function modelFile(name: keyof typeof sizes): Promise<ModelFile> {
    if (!directory) return { bytes: 0 };
    const file = path.join(directory, name);
    try {
      const info = await lstat(file, { bigint: true });
      if (!info.isFile()) return { bytes: 0 };
      return { path: file, bytes: Number(info.size),
        ...(info.size === BigInt(sizes[name]) ? {
          version: hash('sha256', JSON.stringify([modelRevision, name, selectedSourceVersion(info)])),
        } : {}) };
    } catch { return { bytes: 0 }; }
  }

  async function installed() {
    const [visual, language, words] = await Promise.all([modelFile('visual.onnx'), modelFile('text.onnx'), modelFile('vocab.txt')]);
    const textVersion = visual.version && language.version && words.version
      ? hash('sha256', JSON.stringify([visual.version, language.version, words.version])) : undefined;
    return { visual, language, words, textVersion };
  }

  // Discovery must not load the model, allocate tensors or extend the idle timer.
  async function status() {
    const { visual, language, words, textVersion: installedText } = await installed();
    const imageLoaded = !!image && imageVersion === visual.version;
    const textLoaded = imageLoaded && !!text && textVersion === installedText;
    const evidence = (kind: InferenceKind, version: string | undefined) =>
      version && inference[kind]?.version === version ? inference[kind]!.result : 'not-tested';
    return {
      image: imageLoaded ? 'loaded' : visual.version ? 'files-present' : 'unavailable',
      text: textLoaded ? 'loaded' : installedText ? 'files-present' : 'unavailable',
      supportedRevision: modelRevision, versionKind: 'file-metadata', device: 'cpu', runtimeMemoryBytes: null,
      diskBytes: visual.bytes + language.bytes + words.bytes,
      files: Object.entries({ 'visual.onnx': visual, 'text.onnx': language, 'vocab.txt': words }).map(([name, entry]) => ({
        name, bytes: entry.bytes, expectedBytes: sizes[name as keyof typeof sizes],
        state: entry.version ? 'complete-size' : entry.path ? 'incomplete' : 'unavailable',
      })),
      imageVersion: visual.version, textVersion: installedText,
      inference: { image: evidence('image', visual.version), text: evidence('text', installedText) },
      load: {
        image: visual.version && loads.image?.version === visual.version ? loads.image!.result : 'not-tested',
        text: installedText && loads.text?.version === installedText ? loads.text!.result : 'not-tested',
      },
    };
  }

  async function infer(kind: InferenceKind, session: InferenceSession, version: string, feeds: InferenceSession.FeedsType) {
    const current = () => (kind === 'image' ? image : text) === session;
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

  async function load(withText: boolean): Promise<VisualEncoder> {
    if (!directory) return basic;
    const files = await installed();
    if (image && imageVersion !== files.visual.version) await unload();
    else if (text && textVersion !== files.textVersion) {
      const old = text;
      text = vocab = textVersion = undefined;
      await release([old]);
    }
    if (!files.visual.version) return basic;
    try {
      const ort = await import('onnxruntime-node');
      const options = { executionProviders: ['cpu'], intraOpNumThreads: 3 };
      if (!image) {
        const session = await ort.InferenceSession.create(files.visual.path!, options);
        if ((await modelFile('visual.onnx')).version !== files.visual.version) {
          await release([session]);
          return basic;
        }
        image = session;
        imageVersion = files.visual.version;
        loads.image = { version: imageVersion, result: 'passed' };
      }
      if (withText && !text && files.textVersion) {
        try {
          const words = await readFile(files.words.path!, 'utf8');
          const dictionary = new Map(words.split(/\r?\n/u).map((word, i) => [word, i]));
          const session = await ort.InferenceSession.create(files.language.path!, options);
          if ((await installed()).textVersion !== files.textVersion) await release([session]);
          else {
            vocab = dictionary;
            text = session;
            textVersion = files.textVersion;
            loads.text = { version: textVersion, result: 'passed' };
          }
        } catch { loads.text = { version: files.textVersion, result: 'failed' }; }
      }
      const visual = image, language = text, words = vocab;
      const visualVersion = imageVersion!, languageVersion = textVersion;
      const tensor = (data: BigInt64Array) => new ort.Tensor('int64', data, [1, 52]);
      return {
        method: 'chinese-clip-vit-b-16', side: 224, modelVersion: visualVersion, textModelVersion: languageVersion,
        image: async bitmap => {
          try {
            const pixel_values = new ort.Tensor('float32', imageChannels(bitmap, true), [1, 3, 224, 224]);
            return await infer('image', visual, visualVersion, { pixel_values });
          } catch (error) {
            if (error instanceof VisualInferenceError) throw error;
            inference.image = { version: visualVersion, result: 'failed' };
            throw new VisualInferenceError('image', error);
          }
        },
        text: !language || !words || !languageVersion ? undefined : async phrase => {
          const { ids, mask } = encodeClipWords(phrase, words);
          return infer('text', language, languageVersion, { input_ids: tensor(ids), attention_mask: tensor(mask),
            token_type_ids: tensor(new BigInt64Array(52)) });
        },
      };
    } catch {
      loads.image = { version: files.visual.version, result: 'failed' };
      return basic;
    }
  }

  async function acquire(withText: boolean): Promise<VisualEncoder> {
    clearTimeout(timer);
    while (loading) await loading;
    loading = load(withText);
    try { return await loading; }
    finally {
      loading = undefined;
      clearTimeout(timer);
      if (image) timer = setTimeout(() => void close(), 120_000).unref();
    }
  }
  return { acquire, close, status };
}
