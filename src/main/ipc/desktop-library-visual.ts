import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { NativeImage } from 'electron';
import type { DesktopAutomationResult, DesktopLibraryCommand } from '../../shared/desktop-automation-api';
import { LIBRARY_FRAME_SIDE } from '../../shared/fla-library-api';
import { MAX_IMAGE_PIXELS } from '../services/AssetMetadataService';
import { HashService } from '../services/HashService';
import { MediaInspectionService } from '../services/MediaInspectionService';
import { matchesSelectedSource } from '../services/selected-source-version';
import { createLibraryEncoder, rankVisualMatch, type VisualEncoder, type VisualTerm } from '../services/library-visual-encoder';
import { createVisualCache } from '../services/library-visual-cache';
import { isPairedPng, openLibraryRoot, resolveLibrarySource, searchDesktopLibrary } from './desktop-automation-library';
import type { createDesktopLibraryDirectoryIndex } from './desktop-automation-library-index';

type Visual = Extract<DesktopLibraryCommand, { name: 'library.visual' }>;
type Reference = NonNullable<Visual['references']>[number];
type Framing = NonNullable<Visual['framing']>;
type Index = ReturnType<typeof createDesktopLibraryDirectoryIndex>;
type RankedImage = { root: string; relativePath: string; sourceVersion: string; score: number; similarities: number[] };
const extensions = ['png', 'jpg', 'jpeg'] as const;
const fold = (s: string) => s.normalize('NFC').toLowerCase();

function trimSubject(image: NativeImage) {
  const { width, height } = image.getSize();
  const scale = Math.min(1, 512 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const pixels = image.resize({ width: w, height: h }).toBitmap();
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let i = 0; i < w * h; i++) {
    if (pixels[i * 4 + 3]! < 32) continue;
    const x = i % w, y = Math.floor(i / w);
    x0 = Math.min(x, x0); x1 = Math.max(x, x1);
    y0 = Math.min(y, y0); y1 = Math.max(y, y1);
  }
  if (x1 < x0 || y1 < y0 || (x0 === 0 && y0 === 0 && x1 === w - 1 && y1 === h - 1)) return image;
  const x = Math.floor(x0 * width / w), y = Math.floor(y0 * height / h);
  return image.crop({ x, y, width: Math.ceil((x1 + 1) * width / w) - x, height: Math.ceil((y1 + 1) * height / h) - y });
}

async function readBitmap(source: string, side: number, framing: Framing, region?: Reference['region']) {
  const { nativeImage } = await import('electron');
  let image = nativeImage.createFromBuffer(await readFile(source));
  if (image.isEmpty()) throw Error('IMAGE_UNREADABLE');
  if (region) {
    const { width, height } = image.getSize();
    const x = Math.floor(width * region.x), y = Math.floor(height * region.y);
    image = image.crop({ x, y, width: Math.ceil(width * (region.x + region.width)) - x,
      height: Math.ceil(height * (region.y + region.height)) - y });
  } else if (framing === 'subject') image = trimSubject(image);
  const bitmap = image.resize({ width: side, height: side, quality: 'best' }).toBitmap();
  if (bitmap.length !== side * side * 4) throw Error('IMAGE_UNREADABLE');
  return bitmap;
}

// Match nativeImage's premultiplied BGRA. The optional 16x16 encoder needs box-filtered pixels.
function frameBitmap(rgba: Uint8Array, side: number) {
  const step = LIBRARY_FRAME_SIDE / side;
  const result = new Uint8ClampedArray(side * side * 4);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let dy = 0; dy < step; dy++) for (let dx = 0; dx < step; dx++) {
      const i = ((y * step + dy) * LIBRARY_FRAME_SIDE + x * step + dx) * 4;
      const alpha = rgba[i + 3]!;
      r += rgba[i]! * alpha;
      g += rgba[i + 1]! * alpha;
      b += rgba[i + 2]! * alpha;
      a += alpha;
    }
    const j = (y * side + x) * 4, divisor = step * step * 255;
    result[j] = b / divisor;
    result[j + 1] = g / divisor;
    result[j + 2] = r / divisor;
    result[j + 3] = a / (step * step);
  }
  return new Uint8Array(result.buffer);
}

export function createLibraryVisualSearch(userData: string, index: Index, decode = readBitmap) {
  const model = createLibraryEncoder(path.join(userData, 'models', 'chinese-clip-vit-b-16'));
  const basic = createLibraryEncoder();
  const cache = createVisualCache(userData);
  const inspect = new MediaInspectionService();
  const hashes = new HashService();

  async function feature(ref: Reference, encoder: VisualEncoder, framing: Framing, signal: AbortSignal) {
    if (!/\.(png|jpe?g)$/iu.test(ref.relativePath)) throw Error('UNSUPPORTED_IMAGE');
    const item = await resolveLibrarySource(ref, false, hashes, signal);
    if (item.reason || item.kind !== 'image' || !item.mime) throw Error(item.reason ?? 'INVALID_IMAGE');
    const { source, sourceVersion } = item;
    signal.throwIfAborted();
    const entry = cache.entry(source, sourceVersion, encoder.method, framing, ref.region);
    const stored = entry.read(encoder.method === 'color-layout' ? 768 : 512);
    if (stored) return { feature: stored, sourceVersion, reused: true };
    if (item.before.size > 64n * 1024n * 1024n) throw Error('IMAGE_TOO_LARGE');
    const { width, height } = await inspect.inspect(source, item.mime);
    if (!width || !height || width * height > MAX_IMAGE_PIXELS) throw Error('IMAGE_TOO_LARGE');
    signal.throwIfAborted();
    const pixels = await decode(source, encoder.side, framing, ref.region);
    signal.throwIfAborted();
    const vector = await encoder.image(pixels);
    signal.throwIfAborted();
    if (!await matchesSelectedSource(source, sourceVersion)) throw Error('SOURCE_CHANGED');
    entry.write(vector);
    return { feature: vector, sourceVersion, reused: false };
  }

  async function related(row: Pick<RankedImage, 'relativePath' | 'root'>) {
    const parent = path.posix.dirname(row.relativePath);
    const siblings = await index.read(row.root, path.join(row.root, parent)).catch(() => []);
    return siblings.flatMap(item => {
      const file = path.posix.join(parent, item.name);
      if (item.directory || !isPairedPng(file, row.relativePath)) return [];
      return [{ relation: 'same-stem', scope: 'file', nextCommand: {
        name: 'library.search', params: { roots: [row.root], file, scope: 'fla-stage' },
      } }];
    }).slice(0, 8);
  }

  async function search(command: Visual, signal: AbortSignal, pixels?: Uint8Array): Promise<DesktopAutomationResult> {
    const started = performance.now(), deadline = started + 8_000;
    signal.throwIfAborted();
    const encoder = await (command.method === 'color-layout' ? basic : model).acquire(!!command.text);
    const text = command.text, references = command.references ?? [];
    const terms: VisualTerm[] = [];
    const framing = command.framing ?? (text && !pixels && !references.length ? 'subject' : 'full');
    const evidence: object[] = [], limitations: string[] = [];
    if (text && encoder.text) {
      try {
        terms.push({ feature: await encoder.text(text), weight: 1 });
        evidence.push({ kind: 'text' });
      } catch { limitations.push('TEXT_MODEL_FAILED'); }
    } else if (text) limitations.push('TEXT_MODEL_UNAVAILABLE');
    if (pixels) {
      signal.throwIfAborted();
      terms.push({ feature: await encoder.image(frameBitmap(pixels, encoder.side)), weight: 1 });
      evidence.push({ kind: 'frame' });
    }
    if (!terms.length && !references.some(ref => !ref.avoid)) {
      if (!text) return { ok: false, code: 'INVALID_REQUEST', message: 'A positive query is required.' };
      const result = await searchDesktopLibrary({ name: 'library.search', roots: command.roots,
        extensions: [...extensions], search: text, limit: command.limit, offset: command.fileOffset }, signal, index);
      if (!result.ok) return result;
      return { ok: true, data: { ...result.data, method: 'filename', limitations, visualCoverage: 0,
        nextCommand: { name: 'library.search', params: { roots: command.roots, scope: 'fla-stage', search: text } } } };
    }
    for (const [i, reference] of references.entries()) {
      try {
        const result = await feature(reference, encoder, framing, signal);
        terms.push({ feature: result.feature, weight: reference.weight ?? 1, avoid: reference.avoid });
        evidence.push({ kind: 'reference', index: i, aspect: reference.aspect,
          avoid: reference.avoid ?? false, weight: reference.weight ?? 1, sourceVersion: result.sourceVersion });
      } catch {
        signal.throwIfAborted();
        return { ok: false, code: 'INVALID_REQUEST', message: 'Reference ' + (i + 1) + ' is unavailable or changed.' };
      }
    }

    const fileOffset = command.fileOffset ?? 0;
    const scan = { fileOffset, filesScanned: 0, reusedFiles: 0, unreadable: 0, unavailableDirectories: 0,
      nextFileOffset: null as number | null };
    const best: RankedImage[] = [], limit = command.limit ?? 12;
    const query = fold(command.search?.trim() ?? '');
    const roots = new Set<string>();
    let skipped = 0;
    async function* images(root: string, prefix: string): AsyncGenerator<string> {
      signal.throwIfAborted();
      const rows = await index.read(root, path.join(root, prefix)).catch(() => { scan.unavailableDirectories++; return []; });
      for (const item of rows) {
        const file = prefix ? prefix + '/' + item.name : item.name;
        if (item.directory) yield* images(root, file);
        else if (/\.(png|jpe?g)$/iu.test(file) && fold(file).includes(query)) yield file;
      }
    }
    sources: for (const requested of command.roots) {
      const root = await openLibraryRoot(requested).catch(() => undefined);
      if (!root) { scan.unavailableDirectories++; continue; }
      if (roots.has(root)) continue;
      roots.add(root);
      for await (const relativePath of images(root, '')) {
        signal.throwIfAborted();
        if (skipped++ < fileOffset) continue;
        if (scan.filesScanned >= (command.fileLimit ?? 1000) || (scan.filesScanned > 0 && performance.now() > deadline)) {
          scan.nextFileOffset = fileOffset + scan.filesScanned;
          break sources;
        }
        scan.filesScanned++;
        try {
          const result = await feature({ root, relativePath }, encoder, framing, signal);
          if (result.reused) scan.reusedFiles++;
          const rank = rankVisualMatch(encoder.method, result.feature, terms);
          if (best.length === limit && rank.score <= best[best.length - 1]!.score) continue;
          best.push({ root, relativePath, sourceVersion: result.sourceVersion, ...rank });
          best.sort((a, b) => b.score - a.score);
          if (best.length > limit) best.pop();
        } catch {
          signal.throwIfAborted();
          scan.unreadable++;
        }
      }
    }
    const candidates = [];
    for (const row of best) {
      signal.throwIfAborted();
      candidates.push({ ...row, relation: 'visual-similarity', related: await related(row), nextCommand: {
        name: 'library.preview', params: { candidates: [
          { root: row.root, relativePath: row.relativePath, expectedSource: row.sourceVersion },
        ] },
      } });
    }
    await index.flush();
    signal.throwIfAborted();
    return { ok: true, data: { candidates, scan, evidence, method: encoder.method, framing, limitations,
      elapsedMs: Math.round(performance.now() - started) } };
  }

  async function browse(root: string, fileOffset: number | undefined, signal: AbortSignal) {
    return searchDesktopLibrary({ name: 'library.search', roots: [root], extensions: [...extensions],
      limit: 48, offset: fileOffset }, signal, index);
  }

  async function close() { cache.close(); await model.close(); }
  return { search, browse, related, close };
}
