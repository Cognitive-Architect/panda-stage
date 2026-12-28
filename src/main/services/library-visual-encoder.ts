import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LibraryAspect } from '../../shared/fla-library-api';
import { aspectSimilarity } from './library-visual-aspects';
import type { InferenceSession } from 'onnxruntime-node';

export type VisualMethod = 'chinese-clip-vit-b-16' | 'color-layout';
export type VisualTerm = { feature: Float32Array; weight: number; avoid?: boolean; aspect?: LibraryAspect; layout?: Float32Array };
export interface VisualEncoder {
  method: VisualMethod;
  side: number;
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

export function rankVisualMatch(method: VisualMethod, vector: Float32Array, terms: readonly VisualTerm[], layout?: Float32Array) {
  let score = 0, weight = 0;
  const similarities = terms.map(term => {
    const feature = term.feature;
    if (vector.length !== feature.length || !vector.length) throw Error('Incompatible visual features.');
    let sum = 0;
    if (method === 'color-layout') {
      for (let i = 0; i < vector.length; i++) sum += (feature[i]! - vector[i]!) ** 2;
      sum = 1 - Math.sqrt(sum / vector.length);
    } else {
      for (let i = 0; i < vector.length; i++) sum += feature[i]! * vector[i]!;
    }
    const source = term.layout ?? (method === 'color-layout' ? feature : undefined);
    const target = layout ?? (method === 'color-layout' ? vector : undefined);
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
export function createLibraryEncoder(directory?: string) {
  let image: InferenceSession | undefined, text: InferenceSession | undefined;
  let vocab: Map<string, number> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let loading: Promise<VisualEncoder> | undefined;
  async function close() {
    clearTimeout(timer);
    const sessions = [image, text];
    image = text = vocab = undefined;
    await Promise.allSettled(sessions.map(session => session?.release()));
  }

  const sizes = { 'visual.onnx': 344958414, 'vocab.txt': 109540, 'text.onnx': 408498740 };
  async function modelFile(name: keyof typeof sizes) {
    if (!directory) throw Error('No model directory.');
    const file = path.join(directory, name);
    const info = await lstat(file);
    if (!info.isFile() || info.size !== sizes[name]) throw Error('Incomplete optional model.');
    return file;
  }

  // Discovery must not load the model, allocate tensors or extend the idle timer.
  async function status() {
    const present = (name: keyof typeof sizes) => modelFile(name).then(() => true, () => false);
    const [visual, language, words] = await Promise.all([present('visual.onnx'), present('text.onnx'), present('vocab.txt')]);
    return {
      image: image ? 'loaded' : visual ? 'files-present' : 'unavailable',
      text: text && image ? 'loaded' : (image || visual) && language && words ? 'files-present' : 'unavailable',
    };
  }

  async function load(withText: boolean): Promise<VisualEncoder> {
    if (!directory) return basic;
    try {
      const file = image ? undefined : await modelFile('visual.onnx');
      const ort = await import('onnxruntime-node');
      const options = { executionProviders: ['cpu'], intraOpNumThreads: 3 };
      if (!image) image = await ort.InferenceSession.create(file!, options);
      if (withText && !text) {
        const words = await readFile(await modelFile('vocab.txt'), 'utf8');
        vocab = new Map(words.split(/\r?\n/u).map((word, i) => [word, i]));
        text = await ort.InferenceSession.create(await modelFile('text.onnx'), options);
      }
      const visual = image, language = text, words = vocab;
      const tensor = (data: BigInt64Array) => new ort.Tensor('int64', data, [1, 52]);
      return {
        method: 'chinese-clip-vit-b-16', side: 224,
        image: async bitmap => {
          const pixel_values = new ort.Tensor('float32', imageChannels(bitmap, true), [1, 3, 224, 224]);
          return embedding(await visual.run({ pixel_values }));
        },
        text: !language || !words ? undefined : async phrase => {
          const { ids, mask } = encodeClipWords(phrase, words);
          return embedding(await language.run({ input_ids: tensor(ids), attention_mask: tensor(mask),
            token_type_ids: tensor(new BigInt64Array(52)) }));
        },
      };
    } catch {
      if (withText && image) return load(false);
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
