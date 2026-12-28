import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { ThumbnailGenerator } from '../services/ThumbnailService';
import path from 'node:path';
import type { ArsenalShelf } from './arsenal-shelf';
import type { NativeImage } from 'electron';
import type { DesktopAutomationResult, DesktopLibraryCommand } from '../../shared/desktop-automation-api';
import { findVisibleImageBounds } from '../../shared/visible-image-bounds';
import { LIBRARY_FRAME_SIDE, prefersSubject, type LibraryVisualComparison, type LibraryAspect } from '../../shared/fla-library-api';
import { MAX_IMAGE_PIXELS } from '../services/AssetMetadataService';
import { HashService } from '../services/HashService';
import { MediaInspectionService } from '../services/MediaInspectionService';
import { matchesSelectedSource, matchesSelectedSourceSync } from '../services/selected-source-version';
import { outerZipVersion } from '../services/fla-library-zip';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { createLibraryEncoder, rankVisualMatch, VisualInferenceError, type VisualEncoder, type VisualTerm } from '../services/library-visual-encoder';
import type { ArsenalCacheFileGuard } from '../services/arsenal-cache-path';
import { createVisualCache } from '../services/library-visual-cache';
import { libraryPictureCover, type LibraryVideoReader, isPairedPreview, relatedSource, openLibraryRoot, resolveLibrarySource, searchDesktopLibrary } from './desktop-automation-library';
import type { createDesktopLibraryDirectoryIndex } from './desktop-automation-library-index';
import { sampleFlaForVisual, type FlaVisualJobs, type FlaVisualCandidate } from './desktop-library-fla-visual';

type Visual = Extract<DesktopLibraryCommand, { name: 'library.visual' }>;
type Reference = NonNullable<Visual['references']>[number];
type Framing = NonNullable<Visual['framing']>;
type DiscoveryCursor = NonNullable<Visual['flaDiscovery']>;
type SourcePin = NonNullable<DiscoveryCursor['sourcePin']>;
type DiscoveredSymbol = { nextCommand: { params: FlaVisualCandidate }; symbol: { libraryItemName: string; location?: 'stage' | 'nested' | 'unplaced' | 'unknown' } };
type Index = ReturnType<typeof createDesktopLibraryDirectoryIndex>;
type RankedImage = { root: string; relativePath: string; sourceVersion: string; score: number; similarities: number[]; comparisons: LibraryVisualComparison[] };
const extensions = ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif', 'apng'] as const;
const comparisonBasis = (aspect?: LibraryAspect): LibraryVisualComparison['basis'] => {
  switch (aspect) {
    case 'outfit': return 'local-color-appearance';
    case 'pose': return 'outline-or-appearance';
    case 'color': return 'palette';
    case 'style': return 'palette-texture-appearance';
    case 'composition': return 'spatial-color';
    case 'identity': return 'identity-luminance-hypothesis';
    case 'mood': return 'mood-visual-hypothesis';
    default: return 'whole-appearance';
  }
};
const fold = (s: string) => s.normalize('NFC').toLowerCase();

function trimSubject(image: NativeImage) {
  const { width, height } = image.getSize();
  const scale = Math.min(1, 512 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const pixels = image.resize({ width: w, height: h }).toBitmap();
  const area = findVisibleImageBounds(pixels, w, h, 32);
  if (!area || (area.width === 1 && area.height === 1)) return image;
  const x = Math.floor(area.x * width), y = Math.floor(area.y * height);
  return image.crop({ x, y, width: Math.min(width, Math.ceil((area.x + area.width) * width)) - x,
    height: Math.min(height, Math.ceil((area.y + area.height) * height)) - y });
}

async function readBitmap(source: string, side: number, framing: Framing, region?: Reference['region'], checkAccess?: () => void) {
  const { nativeImage } = await import('electron');
  checkAccess?.();
  const bytes = await readFile(source);
  checkAccess?.();
  let image = nativeImage.createFromBuffer(bytes);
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

export function createLibraryVisualSearch(userData: string, index: Index, decode = readBitmap,
  thumbnail?: ThumbnailGenerator, media?: LibraryVideoReader, cacheDirectory = userData, cacheMiB?: number, guard?: ArsenalCacheFileGuard, resources?: import('../services/arsenal-storage').ArsenalResourcePolicy) {
  const settings = { model: 'chinese-clip-vit-b-16', defaultFileLimit: 1000, softDeadlineMs: 8000,
    fallback: { text: 'filename', image: 'color-layout' } };
  const model = createLibraryEncoder(path.join(userData, 'models', settings.model));
  const basic = createLibraryEncoder();
  const cache = createVisualCache(cacheDirectory, cacheMiB, guard, resources?.canWrite);
  const inspect = new MediaInspectionService();
  const hashes = new HashService();

  async function feature(ref: Reference, encoder: VisualEncoder, framing: Framing, signal: AbortSignal,
    mayPreview?: (source: string) => boolean, pin?: (version: string, source: string) => void) {
    if (!/\.(png|jpe?g|webp|svg|gif|apng)$/iu.test(ref.relativePath)) throw Error('UNSUPPORTED_IMAGE');
    const item = await resolveLibrarySource(ref, false, hashes, signal, mayPreview);
    if (item.reason || (item.kind !== 'image' && item.kind !== 'video') || !item.mime) throw Error(item.reason ?? 'INVALID_IMAGE');
    const { source, sourceVersion } = item;
    const check = () => {
      signal.throwIfAborted();
      if (mayPreview && !mayPreview(source)) throw Error('AGENT_PREVIEW_DISABLED');
    };
    check();
    pin?.(sourceVersion, source);
    const method = encoder.modelVersion ? encoder.method + ':' + encoder.modelVersion + (encoder.executionProvider === 'dml' ? ':dml' : '') : encoder.method;
    const entry = cache.entry(source, sourceVersion, method, framing, ref.region);
    const stored = entry.read(encoder.method === 'color-layout' ? 768 : 512);
    if (stored) return { feature: stored, sourceVersion, reused: true };
    if (item.before.size > 64n * 1024n * 1024n) throw Error('IMAGE_TOO_LARGE');
    const image = item.kind === 'image' ? await inspect.inspectForPreview(source, item.mime) : undefined;
    if (image && (!image.width || !image.height || image.width * image.height > MAX_IMAGE_PIXELS)) throw Error('IMAGE_TOO_LARGE');
    check();
    let pixels: Buffer;
    if (!image || (thumbnail && (image.mimeType === 'image/webp' || image.mimeType === 'image/svg+xml'))) {
      const scratch = await mkdtemp(path.join(tmpdir(), 'panda-visual-'));
      try {
        const png = path.join(scratch, 'cover.png');
        check();
        if (image) await thumbnail!.generate(source, png, image.width!, image.height!, signal);
        else {
          const cover = await libraryPictureCover({ root: ref.root, relativePath: ref.relativePath,
            expectedSource: sourceVersion }, thumbnail, signal, media, mayPreview);
          check();
          await writeFile(png, Buffer.from(cover.pngBase64, 'base64'));
        }
        check();
        pixels = await decode(png, encoder.side, framing, ref.region, check);
      } finally { await rm(scratch, { recursive: true, force: true }); }
    } else pixels = await decode(source, encoder.side, framing, ref.region, check);
    check();
    const vector = await encoder.image(pixels);
    check();
    if (!await matchesSelectedSource(source, sourceVersion)) throw Error('SOURCE_CHANGED');
    check();
    entry.write(vector);
    return { feature: vector, sourceVersion, reused: false };
  }

  async function related(row: Pick<RankedImage, 'relativePath' | 'root'>) {
    const parent = path.posix.dirname(row.relativePath);
    const siblings = await index.read(row.root, path.join(row.root, parent)).catch(() => []);
    return siblings.flatMap(item => {
      const file = path.posix.join(parent, item.name);
      if (item.directory || !isPairedPreview(file, row.relativePath)) return [];
      return [relatedSource(row.root, file)];
    }).slice(0, 8);
  }

  async function search(command: Visual, signal: AbortSignal, pixels?: Uint8Array,
    frameAspect?: Reference['aspect'], access?: Pick<ArsenalShelf, 'mayPreview' | 'takeVisual'> & Partial<Pick<ArsenalShelf, 'canOperateLexical'>>, flaJobs?: FlaVisualJobs): Promise<DesktopAutomationResult> {
    const discovery = command.flaDiscovery;
    const mayPreview = access && discovery ? (file: string) => access.mayPreview(file) && (access.canOperateLexical?.(file, 2) ?? false) : access?.mayPreview;
    const started = performance.now(), deadline = started + settings.softDeadlineMs;
    signal.throwIfAborted();
    const policy = await resources?.refresh();
    signal.throwIfAborted();
    const fileLimit = Math.min(command.fileLimit ?? settings.defaultFileLimit, discovery ? 12 : command.flaCandidates?.length ?? Infinity,
      policy?.visualWorkload === 'light' ? policy.visualFileLimit : Infinity);
    const text = command.text, references = command.references ?? [];
    let explicitFla = command.flaCandidates;
    let discoveredRows: DiscoveredSymbol[] = [];
    let nextDiscovery: DiscoveryCursor | null = discovery ?? null;
    let discoveryCoverage: object | undefined;
    let cursorChanged = false;
    const locationFor = (candidateIndex: number) => discoveredRows[candidateIndex]?.symbol.location ?? 'unknown';
    const allowedDiscovered = (candidate: FlaVisualCandidate) => !mayPreview || mayPreview(path.join(candidate.root, candidate.relativePath));
    const safeDiscoveryCursor = (cursor: DiscoveryCursor | null) => cursor?.sourcePin && mayPreview &&
      !mayPreview(path.join(cursor.sourcePin.root, cursor.sourcePin.relativePath)) ? { fileOffset: cursor.fileOffset } : cursor;
    const discoveryReceipt = (compared: number, effective = compared, returned = effective) => ({
      discovery: { cursor: discovery, nextCursor: safeDiscoveryCursor(nextDiscovery), representation: 'first-frame-only',
        discovered: discoveredRows.filter(row => allowedDiscovered(row.nextCommand.params)).length,
        compared, effective, returned, sourceCoverage: discoveryCoverage,
        outsideWindow: 'unknown', cursorChanged },
    });
    const structureOnly = (reason: string) => ({ ok: true as const, data: { method: 'structure-only', candidates: [],
      unresolved: (explicitFla ?? []).flatMap((candidate, i) => discovery && !allowedDiscovered(candidate) ? [] :
        [{ candidate, reason, ...(discovery && { location: locationFor(i) }) }]), limitations: [reason], visualCoverage: 0,
      ...(discovery && discoveryReceipt(0)) } });
    if (policy?.visualFileLimit === 0) {
      const reason = policy.diskPressure === 'low' ? 'LOW_DISK_VISUAL_PAUSED' : 'VISUAL_WORKLOAD_PAUSED';
      if (explicitFla || discovery) return structureOnly(reason);
      if (!text) return { ok: false, code: 'UNAVAILABLE', message: reason };
      // Name lookup stays on the existing metadata-only path, no model or
      // image decode is started while resource-intensive work is paused.
      const result = await searchDesktopLibrary({ name: 'library.search', roots: command.roots, extensions: [...extensions],
        search: text, pathFilter: command.search, limit: command.limit, offset: command.fileOffset }, signal, index);
      if (!result.ok) return result;
      return { ok: true, data: { ...result.data, method: 'filename', limitations: [reason], visualCoverage: 0,
        nextCommand: { name: 'library.search', params: { roots: command.roots, scope: 'fla-stage', search: text } } } };
    }
    const aspects = references.map(r => r.aspect);
    if (pixels) aspects.push(frameAspect);
    const framing = command.framing ?? (aspects.every(prefersSubject) ? 'subject' : 'full');
    const layoutOnly = !text && aspects.length > 0 && aspects.every(a => a === 'color' || a === 'composition' || a === 'pose' || a === 'identity' || a === 'mood');
    // Discover one bounded source window using the actual deep catalog. Its
    // existing permission gate prevents opening denied directories/archives.
    // Separate source and symbol offsets avoid skipping a source's later rows.
    if (discovery) {
      if (references.some(ref => ref.candidateRegion)) return structureOnly('FLA_CANDIDATE_REGION_UNAVAILABLE');
      const fileOffset = discovery.fileOffset ?? 0, symbolOffset = discovery.symbolOffset ?? 0;
      const found = await searchDesktopLibrary({ name: 'library.search', roots: command.roots, scope: 'fla-library',
        extensions: ['fla'], search: '', pathFilter: command.search, fileOffset, fileLimit: 1,
        offset: symbolOffset, limit: fileLimit }, signal, index, undefined, undefined, undefined, undefined, mayPreview);
      if (!found.ok) return found;
      const page = found.data as { candidates: DiscoveredSymbol[]; nextOffset: number | null;
        scan: { nextFileOffset: number | null }; coverage: object };
      discoveredRows = page.candidates;
      const sourcePin = (candidate: SourcePin): SourcePin => ({
        root: candidate.root, relativePath: candidate.relativePath, archiveEntry: candidate.archiveEntry, expectedSource: candidate.expectedSource,
      });
      const first = discoveredRows[0]?.nextCommand.params;
      if (discovery.sourcePin && (!first || JSON.stringify(sourcePin(first)) !== JSON.stringify(sourcePin(discovery.sourcePin)))) {
        cursorChanged = true; discoveredRows = [];
        nextDiscovery = { fileOffset };
        return structureOnly('FLA_DISCOVERY_CURSOR_CHANGED');
      }
      explicitFla = discoveredRows.map(row => row.nextCommand.params);
      discoveryCoverage = page.coverage;
      nextDiscovery = page.nextOffset !== null && first
        ? { fileOffset, symbolOffset: page.nextOffset, sourcePin: sourcePin(first) }
        : page.scan.nextFileOffset !== null ? { fileOffset: page.scan.nextFileOffset } : null;
    }
    // Exact FLA frames use the same bounded local layout encoder. No silent
    // whole-library image scan or semantic claim when no frame is renderable.
    if (explicitFla && references.some(ref => ref.candidateRegion)) return structureOnly('FLA_CANDIDATE_REGION_UNAVAILABLE');
    if (explicitFla && !flaJobs?.hasSnapshotPreview) return structureOnly('FLA_INSPECTION_UNAVAILABLE');
    const useModel = !(explicitFla || command.method === 'color-layout' || layoutOnly);
    const preference = policy?.visualDevicePreference ?? 'cpu';
    const encoder = await (useModel ? model.acquire(!!text, preference) : basic.acquire(!!text));
    // A failed model invalidates the ranking, not the image. Re-run the same
    // bounded query with basic features. Admission is charged once per path and
    // every source already observed is pinned to its first-attempt version.
    const admitted = new Map<string, string | undefined>();
    const denied = new Set<string>(), unreadable = new Set<string>();
    const referencePins = new Map<number, string>();
    const referencePaths = new Map<number, string>();
    const candidatePaths = new Map<string, string>();
    const referencesAllowed = () => !mayPreview || [...referencePaths].every(([index, canonical]) =>
      mayPreview(canonical) && mayPreview(path.resolve(references[index]!.root, references[index]!.relativePath)));
    const deniedReference = { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED' } as const;
    const sourceAllowed = (requested: string, canonical: string) => !mayPreview || (mayPreview(requested) && mayPreview(canonical));
    // Reuse the live metadata-only availability owner. Checking availability
    // before any final leaf operation is essential for cloud placeholders.
    async function localPin(requested: string, canonical: string, version: string) {
      signal.throwIfAborted();
      if (!referencesAllowed() || !sourceAllowed(requested, canonical)) return false;
      const availability = await queryWindowsFileAvailability(requested, signal);
      signal.throwIfAborted();
      return availability === 'local' && referencesAllowed() && sourceAllowed(requested, canonical) &&
        matchesSelectedSourceSync(requested, version, canonical);
    }
    const fileOffset = command.fileOffset ?? 0;
    const directories = { restrictedDirectories: 0, unavailableDirectories: 0 };
    const visited: Array<{ root: string; relativePath: string }> = [];
    const sourceWalk = sources();
    async function* sources() {
      const query = fold(command.search?.trim() ?? '');
      const roots = new Set<string>();
      let skipped = 0;
      async function* images(root: string, prefix: string): AsyncGenerator<string> {
        signal.throwIfAborted();
        if (mayPreview && !mayPreview(path.join(root, prefix))) { directories.restrictedDirectories++; return; }
        const rows = await index.read(root, path.join(root, prefix)).catch(() => { directories.unavailableDirectories++; return []; });
        for (const item of rows) {
          const file = prefix ? prefix + '/' + item.name : item.name;
          if (item.directory) yield* images(root, file);
          else if (/\.(png|jpe?g|webp|svg|gif|apng)$/iu.test(file) && fold(file).includes(query)) yield file;
        }
      }
      for (const requested of command.roots) {
        const root = await openLibraryRoot(requested).catch(() => undefined);
        if (!root) { directories.unavailableDirectories++; continue; }
        if (roots.has(root)) continue;
        roots.add(root);
        for await (const relativePath of images(root, '')) {
          signal.throwIfAborted();
          if (skipped++ >= fileOffset) yield { root, relativePath };
        }
      }
    }
    async function* window() {
      // Keep the original ordered directory walk paused after the failed item.
      // Replay all visited paths, including denied ones, without consuming new
      // scope or stopping at a deadline until the original window is covered.
      for (const source of visited) yield { source, replay: true };
      while (true) {
        const next = await sourceWalk.next();
        if (next.done) return;
        yield { source: next.value, replay: false };
      }
    }
    let finalizeVisualProgress: (() => object) | undefined;
    let response: DesktopAutomationResult;
    let selected = encoder;
    let gpuFallback = useModel && preference === 'gpu-preferred' && encoder.executionProvider !== 'dml';
    const tryRanking = async (): Promise<DesktopAutomationResult> => {
      try { return await attempt(selected, false); }
      catch (error) {
        signal.throwIfAborted();
        if (error instanceof VisualInferenceError && selected.executionProvider === 'dml') {
          // Don't publish a mixed accelerator/CPU ranking. Replay the same
          // admitted paths and pinned references on CPU, without a second
          // permission charge or new source window.
          gpuFallback = true;
          const current = await resources?.refresh();
          signal.throwIfAborted();
          if (current?.visualFileLimit === 0) return { ok: false as const, code: 'UNAVAILABLE', message:
            current.diskPressure === 'low' ? 'LOW_DISK_VISUAL_PAUSED' : 'VISUAL_WORKLOAD_PAUSED' };
          selected = await model.acquire(!!text, preference, true);
          return attempt(selected, false);
        }
        throw error;
      }
    };
    try {
      response = await tryRanking();
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof VisualInferenceError) || error.kind !== 'image' || selected.method === 'color-layout') throw error;
      selected = await basic.acquire(false);
      response = await attempt(selected, true);
    } finally { await sourceWalk.return(undefined); }
    signal.throwIfAborted();
    if (!referencesAllowed()) return deniedReference;
    if (response.ok && !discovery && mayPreview && Array.isArray(response.data.candidates) && response.data.method !== 'filename') {
      response.data.candidates = response.data.candidates.filter(row => {
        const source = candidatePaths.get(path.join(row.root, row.relativePath));
        const allowed = !!source && mayPreview(source) && (!explicitFla || mayPreview(path.resolve(row.root, row.relativePath)));
        if (!allowed && explicitFla && Array.isArray(response.data.unresolved))
          response.data.unresolved.push({ candidate: explicitFla[row.candidateIndex], reason: 'AGENT_PREVIEW_DISABLED' });
        return allowed;
      });
    }
    if (response.ok && discovery && Array.isArray(response.data.candidates)) {
      const compared = response.data.candidates.length;
      for (const [i, canonical] of referencePaths) {
        const ref = references[i]!;
        if (!await localPin(path.resolve(ref.root, ref.relativePath), canonical, referencePins.get(i)!))
          return { ok: false, code: 'INVALID_REQUEST', message: 'Reference unavailable or changed.' };
      }
      // A prior frame can become stale while another is rasterized. Publish
      // only current metadata and permission; exact bytes remain in the
      // existing resume pin and are checked on opening the frame.
      const current = [];
      const checkedSources = new Map<string, boolean>();
      for (const row of response.data.candidates) {
        const requested = path.join(row.root, row.relativePath), canonical = candidatePaths.get(requested);
        const version = row.archiveEntry ? outerZipVersion(row.sourceVersion) : row.sourceVersion;
        if (!canonical) continue;
        const key = JSON.stringify([requested, canonical, version]);
        if (!checkedSources.has(key)) checkedSources.set(key, await localPin(requested, canonical, version));
        if (checkedSources.get(key)) current.push(row);
      }
      signal.throwIfAborted();
      if (!referencesAllowed()) return deniedReference;
      for (const [i, canonical] of referencePaths) {
        const ref = references[i]!, requested = path.resolve(ref.root, ref.relativePath);
        if (!sourceAllowed(requested, canonical) || !matchesSelectedSourceSync(requested, referencePins.get(i)!, canonical))
          return { ok: false, code: 'INVALID_REQUEST', message: 'Reference unavailable or changed.' };
      }
      const available = current.filter(row => {
        const requested = path.join(row.root, row.relativePath), canonical = candidatePaths.get(requested);
        return !!canonical && sourceAllowed(requested, canonical) &&
          matchesSelectedSourceSync(requested, row.archiveEntry ? outerZipVersion(row.sourceVersion) : row.sourceVersion, canonical);
      });
      // Compare all successfully observed rows before applying the display
      // limit. Otherwise a revoked/stale leader can hide a still-valid match.
      const returned = available.slice(0, command.limit ?? 12);
      response.data.candidates = returned;
      if (Array.isArray(response.data.unresolved)) response.data.unresolved = response.data.unresolved.filter(row => allowedDiscovered(row.candidate));
      const removed = compared - available.length;
      const resume = (response.data.scan as { nextFileOffset?: number | null } | undefined)?.nextFileOffset;
      if (removed) {
        if (Array.isArray(response.data.limitations)) response.data.limitations.push('FLA_DISCOVERY_RESULT_CHANGED');
        // A changed source may also have changed its symbol ordering. Restart
        // this live source window instead of skipping any newly unseen rows.
        nextDiscovery = { fileOffset: discovery.fileOffset ?? 0 };
      } else if (typeof resume === 'number' && explicitFla?.[resume]) {
        const { root, relativePath, archiveEntry, expectedSource } = explicitFla[resume]!;
        const symbolOffset = (discovery.symbolOffset ?? 0) + resume;
        if (allowedDiscovered(explicitFla[resume]!)) nextDiscovery = { fileOffset: discovery.fileOffset ?? 0,
          ...(symbolOffset > 0 && { symbolOffset, sourcePin: { root, relativePath, archiveEntry, expectedSource } }) };
        else nextDiscovery = { fileOffset: discovery.fileOffset ?? 0 };
      }
      response.data.visualCoverage = available.length;
      Object.assign(response.data, discoveryReceipt(compared, available.length, returned.length));
    }
    if (response.ok && Array.isArray(response.data.partSuggestions)) {
      // This separate shortlist can contain items outside the combined top N.
      // Apply the same final access gates; a revoked/changed suggestion is absent,
      // never replaced by an unobserved result or leaked through its receipt.
      for (const [index, canonical] of referencePaths) {
        if (!referencesAllowed()) return deniedReference;
        const ref = references[index]!;
        const local = await localPin(path.resolve(ref.root, ref.relativePath), canonical, referencePins.get(index)!);
        if (!referencesAllowed()) return deniedReference;
        if (!local) return { ok: false, code: 'INVALID_REQUEST', message: 'Reference unavailable or changed.' };
      }
      const checkedCandidates = new Map<string, boolean>();
      const pinCandidate = async (row: Pick<RankedImage, 'root' | 'relativePath' | 'sourceVersion'>) => {
        const requested = path.join(row.root, row.relativePath), canonical = candidatePaths.get(requested);
        if (!canonical || !referencesAllowed()) return false;
        if (!checkedCandidates.has(requested)) checkedCandidates.set(requested, await localPin(requested, canonical, row.sourceVersion));
        return checkedCandidates.get(requested)!;
      };
      for (const part of response.data.partSuggestions) {
        if (!referencesAllowed()) return deniedReference;
        if (part.candidate && !await pinCandidate(part.candidate)) part.candidate = null;
      }
      const availableCandidates = [];
      if (Array.isArray(response.data.candidates)) for (const row of response.data.candidates) {
        if (!referencesAllowed()) return deniedReference;
        if (await pinCandidate(row)) availableCandidates.push(row);
      }
      response.data.candidates = availableCandidates;
      signal.throwIfAborted();
      if (!referencesAllowed()) return deniedReference;
      // No awaits between the final metadata/canonical/permission checks and
      // publication. An earlier source may have changed while a later source
      // awaited its pin, even when every independent async check succeeded.
      for (const [index, canonical] of referencePaths) {
        const ref = references[index]!;
        if (!sourceAllowed(path.resolve(ref.root, ref.relativePath), canonical) ||
          !matchesSelectedSourceSync(path.resolve(ref.root, ref.relativePath), referencePins.get(index)!, canonical)) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'Reference changed.' };
        }
      }
      const stillCurrent = (row: Pick<RankedImage, 'root' | 'relativePath' | 'sourceVersion'>) => {
        const requested = path.join(row.root, row.relativePath);
        const canonical = candidatePaths.get(requested);
        return !!canonical && sourceAllowed(requested, canonical) &&
          matchesSelectedSourceSync(requested, row.sourceVersion, canonical);
      };
      for (const part of response.data.partSuggestions) {
        if (part.candidate && !stillCurrent(part.candidate)) part.candidate = null;
      }
      if (Array.isArray(response.data.candidates)) response.data.candidates = response.data.candidates.filter(stillCurrent);
      if (!referencesAllowed()) return deniedReference;
    }
    if (response.ok && finalizeVisualProgress) response.data.visualProgress = finalizeVisualProgress();
    if (response.ok && useModel) {
      // Cached features need not execute inference in this window. This is
      // the configured provider of the ranking, not GPU utilization evidence.
      response.data.execution = { requestedDevice: preference, configuredProvider: selected.executionProvider ?? null,
        physicalDeviceVerified: false, gpuFallback };
      response.data.elapsedMs = Math.round(performance.now() - started);
    }
    return response;

    async function rankExplicitFla(selected: FlaVisualCandidate[], encoder: VisualEncoder, terms: VisualTerm[], evidence: object[],
      details: Omit<LibraryVisualComparison, 'similarity'>[], limitations: string[]): Promise<DesktopAutomationResult> {
      const roots = new Set<string>();
      for (const root of command.roots) {
        const canonical = await openLibraryRoot(root).catch(() => undefined);
        if (canonical) roots.add(canonical);
      }
      const candidates = [], unresolved: { candidate: FlaVisualCandidate; reason: string }[] = [];
      const seen = new Set<string>();
      const scan = { fileOffset, budgetSkipped: 0, filesScanned: 0, reusedFiles: 0, unreadable: 0, nextFileOffset: null as number | null };
      for (let i = fileOffset; i < selected.length; i++) {
        signal.throwIfAborted();
        if (!referencesAllowed()) return deniedReference;
        const resource = await resources?.refresh();
        if (!referencesAllowed()) return deniedReference;
        if (resource?.visualFileLimit === 0 || scan.filesScanned >= fileLimit || performance.now() > deadline) {
          scan.nextFileOffset = i;
          break;
        }
        const candidate = selected[i]!;
        const root = await openLibraryRoot(candidate.root).catch(() => undefined);
        const parts = candidate.relativePath.split('/');
        if (!root || !roots.has(root) || parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part)) ||
            (command.search && !fold(candidate.relativePath).includes(fold(command.search.trim())))) {
          unresolved.push({ candidate, reason: 'OUTSIDE_SELECTED_SCOPE' }); continue;
        }
        const canonical = path.join(root, candidate.relativePath), original = path.resolve(candidate.root, candidate.relativePath);
        const allowed = (source: string) => referencesAllowed() && (!mayPreview || (mayPreview(source) && mayPreview(original)));
        const key = JSON.stringify([canonical, candidate.expectedSource, candidate.archiveEntry, candidate.libraryItemName, candidate.sourceTimelineIndex, candidate.frameIndex ?? 0]);
        if (seen.has(key)) { unresolved.push({ candidate, reason: 'DUPLICATE_SELECTION' }); continue; }
        seen.add(key);
        if (!referencesAllowed()) return deniedReference;
        if (!allowed(canonical) || (access && !access.takeVisual(canonical))) {
          scan.budgetSkipped++; unresolved.push({ candidate, reason: 'AGENT_PREVIEW_OR_BUDGET_DISABLED' }); continue;
        }
        scan.filesScanned++;
        try {
          const result = await sampleFlaForVisual(candidate, canonical, flaJobs!, signal, deadline, allowed);
          const check = () => {
            signal.throwIfAborted();
            if (!allowed(canonical)) throw Error('AGENT_PREVIEW_DISABLED');
          };
          check();
          const scratch = await mkdtemp(path.join(tmpdir(), 'panda-visual-fla-'));
          let vector: Float32Array;
          try {
            const file = path.join(scratch, 'frame.png');
            check();
            await writeFile(file, result.png);
            check();
            const bitmap = await decode(file, encoder.side, framing, undefined, check);
            check();
            vector = await encoder.image(bitmap);
          } finally { await rm(scratch, { recursive: true, force: true }); }
          check();
          const rank = rankVisualMatch(encoder.method, vector, terms);
          candidatePaths.set(path.join(candidate.root, candidate.relativePath), canonical);
          candidates.push({ ...candidate, sourceVersion: result.sourceVersion, sourceDigest: result.sourceDigest,
            frameIndex: result.frameIndex, frameCount: result.frameCount, previewSha256: createHash('sha256').update(result.png).digest('hex'),
            candidateIndex: i, relation: 'fla-frame-visual-similarity', ...rank,
            ...(discovery && { location: locationFor(i) }),
            comparisons: details.map((detail, index) => ({ ...detail, similarity: rank.similarities[index]! })),
            nextCommand: { name: 'library.inspect', params: { ...candidate, frameIndex: result.frameIndex,
              resume: { id: randomUUID(), sourceVersion: result.selectedVersion } } } });
        } catch (error) {
          signal.throwIfAborted();
          if (!referencesAllowed()) return deniedReference;
          scan.unreadable++;
          const reason = error instanceof Error ? error.message : '';
          unresolved.push({ candidate, reason: /^[A-Z][A-Z0-9_]{1,80}$/u.test(reason) ? reason : 'FLA_PREVIEW_UNAVAILABLE' });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      const ranked = discovery ? candidates : candidates.slice(0, command.limit ?? 12);
      return { ok: true, data: { candidates: ranked, unresolved, scan, method: encoder.method, framing, evidence,
        limitations: [...limitations, discovery ? 'DISCOVERED_FLA_FIRST_FRAMES_ONLY' : 'EXPLICIT_FLA_FRAMES_ONLY'], visualCoverage: candidates.length,
        budget: { fileLimit, remainingFiles: fileLimit - scan.filesScanned,
          stopReason: scan.nextFileOffset === null ? scan.budgetSkipped ? 'scope-limit' : 'complete' : scan.filesScanned >= fileLimit ? 'file-limit' : 'time-or-resource-limit' } } };
    }

    async function attempt(encoder: VisualEncoder, fallback: boolean): Promise<DesktopAutomationResult> {
      const needsLayout = (a: Reference['aspect']) => a && a !== 'appearance';
      const extra = encoder.method !== 'color-layout' && aspects.some(needsLayout) ? await basic.acquire(false) : undefined;
      const layoutFor = async (ref: Reference, version: string) => {
        if (!extra) return;
        return feature({ ...ref, expectedSource: version }, extra, framing, signal, mayPreview);
      };
      const terms: VisualTerm[] = [];
      const details: Omit<LibraryVisualComparison, 'similarity'>[] = [];
      const evidence: object[] = [], limitations: string[] = fallback ? ['IMAGE_MODEL_FAILED'] : [];
      if (text && encoder.text) {
        try {
          terms.push({ feature: await encoder.text(text), weight: 1 });
          evidence.push({ kind: 'text' });
          details.push({ kind: 'text', weight: 1, avoid: false, basis: 'text-model' });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof VisualInferenceError && encoder.executionProvider === 'dml') throw error;
          limitations.push('TEXT_MODEL_FAILED');
        }
      } else if (text) limitations.push('TEXT_MODEL_UNAVAILABLE');
      if (pixels) {
        signal.throwIfAborted();
        const layout = extra && needsLayout(frameAspect) ? await extra.image(frameBitmap(pixels, extra.side)) : undefined;
        terms.push({ feature: await encoder.image(frameBitmap(pixels, encoder.side)), weight: 1, aspect: frameAspect, layout });
        evidence.push({ kind: 'frame', aspect: frameAspect });
        details.push({ kind: 'frame', aspect: frameAspect, weight: 1, avoid: false, basis: comparisonBasis(frameAspect) });
      }
      if (!terms.length && !references.some(ref => !ref.avoid)) {
        if (explicitFla) return structureOnly('FLA_VISUAL_REFERENCE_REQUIRED');
        if (!text) return { ok: false, code: 'INVALID_REQUEST', message: 'A positive query is required.' };
        const result = await searchDesktopLibrary({ name: 'library.search', roots: command.roots,
          extensions: [...extensions], search: text, pathFilter: command.search,
          limit: command.limit, offset: command.fileOffset }, signal, index);
        if (!result.ok) return result;
        return { ok: true, data: { ...result.data, method: 'filename', limitations, visualCoverage: 0,
          nextCommand: { name: 'library.search', params: { roots: command.roots, scope: 'fla-stage', search: text } } } };
      }
      for (const [i, reference] of references.entries()) {
        if (!referencesAllowed()) return deniedReference;
        try {
          if (mayPreview && !mayPreview(path.resolve(await openLibraryRoot(reference.root), reference.relativePath))) {
            return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED' };
          }
          const result = await feature({ ...reference, expectedSource: referencePins.get(i) ?? reference.expectedSource },
            encoder, framing, signal, mayPreview, (version, source) => {
              const prior = referencePaths.get(i);
              if (prior && prior !== source) throw Error('SOURCE_CHANGED');
              referencePins.set(i, version); referencePaths.set(i, source);
            });
          const layout = needsLayout(reference.aspect) ? (await layoutFor(reference, result.sourceVersion))?.feature : undefined;
          if (!referencesAllowed()) return deniedReference;
          terms.push({ feature: result.feature, weight: reference.weight ?? 1, avoid: reference.avoid, aspect: reference.aspect, layout });
          evidence.push({ kind: 'reference', index: i, aspect: reference.aspect,
            avoid: reference.avoid ?? false, weight: reference.weight ?? 1, sourceVersion: result.sourceVersion,
            region: reference.region, candidateRegion: reference.candidateRegion });
          details.push({ kind: 'reference', referenceIndex: i, aspect: reference.aspect, weight: reference.weight ?? 1,
            avoid: reference.avoid ?? false, region: reference.region, candidateRegion: reference.candidateRegion, basis: comparisonBasis(reference.aspect) });
        } catch (error) {
          signal.throwIfAborted();
          if (!referencesAllowed()) return deniedReference;
          if (error instanceof VisualInferenceError) throw error;
          return { ok: false, code: 'INVALID_REQUEST', message: 'Reference ' + (i + 1) + ' is unavailable or changed.' };
        }
      }

      if (explicitFla) return rankExplicitFla(explicitFla, encoder, terms, evidence, details, limitations);

      const scan = { fileOffset, budgetSkipped: 0, filesScanned: 0, reusedFiles: 0, unreadable: 0,
        nextFileOffset: null as number | null };
      const best: RankedImage[] = [], limit = command.limit ?? 12;
      const compared = new Map<string, string>();
      const positiveSources = references.flatMap((ref, index) => ref.avoid ? [] : [referencePaths.get(index)!]);
      const partBest = new Map<number, { row: RankedImage; comparison: LibraryVisualComparison }>();
      const suggestParts = new Set(positiveSources).size > 1;
      for await (const { source, replay } of window()) {
        signal.throwIfAborted();
        if (!referencesAllowed()) return deniedReference;
        const { root, relativePath } = source;
        const file = path.join(root, relativePath);
        const wasAdmitted = admitted.has(file);
        // Finish the admitted window (including a model-failure replay) but
        // stop before charging or decoding an additional source.
        const now = await resources?.refresh();
        signal.throwIfAborted();
        if (!referencesAllowed()) return deniedReference;
        if (now?.visualFileLimit === 0) {
          // A partially replayed failed ranking cannot move its continuation
          // past sources it has not compared in the replacement feature space.
          if (replay) return { ok: false, code: 'UNAVAILABLE', message:
            now.diskPressure === 'low' ? 'LOW_DISK_VISUAL_PAUSED' : 'VISUAL_WORKLOAD_PAUSED' };
          limitations.push(now.diskPressure === 'low' ? 'LOW_DISK_VISUAL_PAUSED' : 'VISUAL_WORKLOAD_PAUSED');
          scan.nextFileOffset = fileOffset + visited.length;
          break;
        }
        if (!replay && (scan.filesScanned >= fileLimit || admitted.size >= fileLimit ||
          (visited.length > 0 && performance.now() > deadline))) {
          scan.nextFileOffset = fileOffset + visited.length;
          break;
        }
        if (!replay) visited.push(source);
        if (denied.has(file) || (mayPreview && !mayPreview(file)) || (!wasAdmitted && access && !access.takeVisual(file))) {
          denied.add(file);
          scan.budgetSkipped++;
          continue;
        }
        if (!wasAdmitted) admitted.set(file, undefined);
        scan.filesScanned++;
        if (unreadable.has(file)) { scan.unreadable++; continue; }
        try {
          const result = await feature({ root, relativePath, expectedSource: admitted.get(file) }, encoder, framing, signal, mayPreview,
            (version, canonical) => { admitted.set(file, version); candidatePaths.set(file, canonical); });
          const layout = extra ? await layoutFor({ root, relativePath }, result.sourceVersion) : undefined;
          if (!referencesAllowed()) return deniedReference;
          if (mayPreview && !mayPreview(candidatePaths.get(file)!)) continue;
          // An explicit comparison uses independent candidate crops. Each source is
          // admitted once; every crop shares its first observed source version.
          const targets: Array<{ feature: Float32Array; layout?: Float32Array } | undefined> = [];
          let cropsReused = true;
          for (const detail of details) {
            if (!detail.candidateRegion) { targets.push(undefined); continue; }
            if (!referencesAllowed()) return deniedReference;
            const ref = { root, relativePath, region: detail.candidateRegion, expectedSource: result.sourceVersion };
            const checkPin = (version: string, canonical: string) => {
              if (version !== result.sourceVersion || canonical !== candidatePaths.get(file)) throw Error('SOURCE_CHANGED');
            };
            const local = await feature(ref, encoder, framing, signal, mayPreview, checkPin);
            const localLayout = extra && needsLayout(detail.aspect)
              ? await feature(ref, extra, framing, signal, mayPreview, checkPin) : undefined;
            cropsReused &&= local.reused && (!localLayout || localLayout.reused);
            targets.push({ feature: local.feature, layout: localLayout?.feature });
          }
          if (!referencesAllowed()) return deniedReference;
          if (mayPreview && !mayPreview(candidatePaths.get(file)!)) continue;
          if (cropsReused && result.reused && (!layout || layout.reused)) scan.reusedFiles++;
          const rank = rankVisualMatch(encoder.method, result.feature, terms, layout?.feature, targets);
          compared.set(file, result.sourceVersion);
          const comparisons = details.map((detail, i) => ({ ...detail, similarity: rank.similarities[i]! }));
          const row = { root, relativePath, sourceVersion: result.sourceVersion, ...rank, comparisons };
          if (suggestParts) for (const comparison of comparisons) {
            const i = comparison.referenceIndex;
            if (i === undefined || comparison.avoid) continue;
            const current = partBest.get(i);
            if (!current || current.comparison.similarity < comparison.similarity) partBest.set(i, { row, comparison });
          }
          if (best.length === limit && rank.score <= best[best.length - 1]!.score) continue;
          best.push(row);
          best.sort((a, b) => b.score - a.score);
          if (best.length > limit) best.pop();
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof VisualInferenceError) throw error;
          unreadable.add(file);
          scan.unreadable++;
        }
      }
      const candidates = [];
      for (const row of best) {
        signal.throwIfAborted();
        if (!referencesAllowed()) return deniedReference;
        if (mayPreview && !mayPreview(candidatePaths.get(path.join(row.root, row.relativePath))!)) continue;
        candidates.push({ ...row, relation: 'visual-similarity', related: await related(row), nextCommand: {
          name: 'library.preview', params: { candidates: [
            { root: row.root, relativePath: row.relativePath, expectedSource: row.sourceVersion },
          ] },
        } });
      }
      const partSuggestions = [];
      if (suggestParts) for (const [i, reference] of references.entries()) {
        if (reference.avoid) continue;
        signal.throwIfAborted();
        if (!referencesAllowed()) return deniedReference;
        const part = partBest.get(i);
        let candidate = null;
        if (part) {
          const { row, comparison } = part, canonical = candidatePaths.get(path.join(row.root, row.relativePath));
          if (canonical && await localPin(path.join(row.root, row.relativePath), canonical, row.sourceVersion)) {
            candidate = { root: row.root, relativePath: row.relativePath, sourceVersion: row.sourceVersion, comparison,
              related: (await related(row)).map(value => value.nextCommand.params.file),
              nextCommand: { name: 'library.preview', params: { candidates: [{ root: row.root,
                relativePath: row.relativePath, expectedSource: row.sourceVersion }] } } };
          }
        }
        partSuggestions.push({ referenceIndex: i, reference: { root: reference.root, relativePath: reference.relativePath,
          sourceVersion: referencePins.get(i)!, aspect: reference.aspect, region: reference.region }, candidate });
      }
      await index.flush();
      signal.throwIfAborted();
      const budget = { fileLimit, remainingFiles: fileLimit - Math.max(admitted.size, scan.filesScanned),
        stopReason: scan.nextFileOffset === null ? (scan.budgetSkipped ? 'scope-limit' : 'complete')
          : limitations.some(reason => reason.endsWith('VISUAL_PAUSED') || reason === 'VISUAL_WORKLOAD_PAUSED') ? 'resource-paused'
            : admitted.size >= fileLimit || scan.filesScanned >= fileLimit ? 'file-limit' : 'time-limit' };
      const discovered = new Set(visited.map(({ root, relativePath }) => path.join(root, relativePath)));
      // These are completed comparisons, not the number of top-N results,
      // not a fresh media validation or a claim about identity. Count only
      // permitted pictures with the compared metadata still in place.
      finalizeVisualProgress = () => {
        let comparedCount = 0, verificationUnknown = 0, checked = 0;
        for (const [file, version] of compared) {
          signal.throwIfAborted();
          // Stay inside the existing search window budget. The unchecked
          // completed comparisons are unknown, not negative matches.
          if (++checked > 256 || performance.now() >= deadline) {
            verificationUnknown = compared.size - checked + 1;
            break;
          }
          const canonical = candidatePaths.get(file);
          if (canonical && sourceAllowed(file, canonical) && matchesSelectedSourceSync(file, version, canonical)) comparedCount++;
        }
        return { unit: 'picture-window', discovered: discovered.size, compared: comparedCount,
          semanticCompared: encoder.method === 'chinese-clip-vit-b-16' && details.some(detail => detail.kind === 'text') ? comparedCount : 0,
          notCompared: discovered.size - comparedCount - verificationUnknown, verificationUnknown,
          outsideWindow: fileOffset || scan.nextFileOffset !== null || directories.restrictedDirectories || directories.unavailableDirectories ? 'unknown' : 'none' };
      };
      return { ok: true, data: { candidates, scan: { ...scan, ...directories }, budget, evidence, method: encoder.method, framing, limitations,
        interpretation: { identity: 'not-established', temperament: 'not-assessed', pose: 'outline-proxy' },
        ...(suggestParts ? { partSuggestions, composition: 'suggestions-only', completeMatch: 'not-determined' } : {}),
        ...(encoder.modelVersion ? { modelVersion: encoder.modelVersion } : {}),
        ...(encoder.textModelVersion && evidence.some(row => 'kind' in row && row.kind === 'text')
          ? { textModelVersion: encoder.textModelVersion } : {}),
        elapsedMs: Math.round(performance.now() - started) } };
    }
  }

  async function browse(root: string, fileOffset: number | undefined, signal: AbortSignal) {
    return searchDesktopLibrary({ name: 'library.search', roots: [root], extensions: [...extensions],
      limit: 48, offset: fileOffset }, signal, index);
  }

  async function close() { cache.close(); await model.close(); }
  async function status() { const policy = await resources?.refresh(); return { ...settings, ...await model.status(policy?.visualDevicePreference), ...policy }; }
  return { search, browse, related, close, status };
}
