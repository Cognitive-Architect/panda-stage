import type { Dirent } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { declaredMimeTypeForAssetPath } from '../../shared/asset-import-api';
import type { DesktopAutomationResult, DesktopLibraryCommand } from '../../shared/desktop-automation-api';
import { MAX_IMAGE_PIXELS, type AudioMetadataProbe } from '../services/AssetMetadataService';
import { MediaInspectionService } from '../services/MediaInspectionService';
import { HashService } from '../services/HashService';
import { matchesSelectedSource, selectedSourceVersion, withSelectedSourceDigest } from '../services/selected-source-version';
import type { ThumbnailGenerator } from '../services/ThumbnailService';

type Search = Extract<DesktopLibraryCommand, { name: 'library.search' }>;
type LibraryPreview = Extract<DesktopLibraryCommand, { name: 'library.preview' }>;
type Preview = LibraryPreview & { mode?: 'preview' | 'select';
  candidates: Array<LibraryPreview['candidates'][number] & { expectedSource?: string; flaJobId?: string }> };
type FlaInspectionLookup = {
  status(jobId: string, offset?: number, limit?: number): DesktopAutomationResult;
  hasPartPreview?: boolean;
  hasSnapshotPreview?: boolean;
  hasVideo?: boolean;
};
type Diagnostic = { root: string; relativePath?: string; code: 'ROOT_UNAVAILABLE' | 'ENTRY_UNAVAILABLE' };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const fold = (value: string) => value.normalize('NFC').toLowerCase();

// Index visited directory listings, not media bytes or whole libraries. The next
// access revalidates each traversed directory and each returned candidate.
const directoryIndex = new Map<string, { version: string; entries: Dirent[] }>();
const MAX_INDEX_DIRECTORIES = 256;
const MAX_INDEX_DIRECTORY_ENTRIES = 2_000;
const MAX_AUDIO_PREVIEW_BYTES = 1024 * 1024;

async function indexedEntries(root: string, directory: string): Promise<Dirent[]> {
  const before = await lstat(directory, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('Not a directory.');
  const canonical = await realpath(directory);
  if (canonical !== directory || (canonical !== root && !isDescendant(root, canonical))) {
    throw new Error('Directory escapes root or traverses a link.');
  }
  const key = JSON.stringify([root, directory]);
  const version = selectedSourceVersion(before);
  const cached = directoryIndex.get(key);
  directoryIndex.delete(key);
  if (cached?.version === version) {
    directoryIndex.set(key, cached);
    return cached.entries;
  }
  const entries = (await readdir(canonical, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name));
  if (entries.length <= MAX_INDEX_DIRECTORY_ENTRIES &&
      selectedSourceVersion(await lstat(directory, { bigint: true })) === version) {
    directoryIndex.set(key, { version, entries });
    while (directoryIndex.size > MAX_INDEX_DIRECTORIES) {
      const oldest = directoryIndex.keys().next().value;
      if (oldest !== undefined) directoryIndex.delete(oldest);
    }
  }
  return entries;
}

const formalNext = (kind: 'image' | 'audio' | 'fla', source: string, expectedSourceVersion: string) => kind === 'fla'
  ? { name: 'fla.inspect.start', params: { sourcePath: source, expectedSourceVersion } }
  : { name: 'asset.import', params: { paths: [source], expectedSourceVersion } };

function identify(name: string) {
  const extension = path.extname(name).slice(1).toLowerCase();
  const mime = declaredMimeTypeForAssetPath(name);
  const kind: 'fla' | 'image' | 'audio' | null = extension === 'fla' ? 'fla' : mime?.startsWith('image/') ? 'image' : mime?.startsWith('audio/') ? 'audio' : null;
  return { extension, kind, mime };
}

function isDescendant(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function openRoot(input: string): Promise<string> {
  if (!path.isAbsolute(input)) throw new Error('Expected a local absolute directory.');
  const root = await realpath(input);
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a directory.');
  return root;
}

export async function searchDesktopLibrary(command: Search, signal: AbortSignal): Promise<DesktopAutomationResult> {
  const diagnostics: Diagnostic[] = [];
  let diagnosticCount = 0;
  const report = (item: Diagnostic) => {
    diagnosticCount++;
    if (diagnostics.length < 100) diagnostics.push(item);
  };
  if (command.queries && (new Set(command.queries.map(query => query.id)).size !== command.queries.length ||
    [command.search, command.extensions, command.offset, command.limit].some(value => value !== undefined))) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Use unique query IDs and put search options inside each query.' };
  }
  const groups = (command.queries ?? [{ ...command, id: 'default' }]).map(query => ({
    id: query.id, query: fold(query.search ?? ''), offset: query.offset ?? 0,
    limit: query.limit ?? (command.queries ? 12 : 25), extensions: new Set<string>(query.extensions),
    candidates: [] as object[], skipped: 0, nextOffset: null as number | null,
  }));
  const seenRoots = new Set<string>();

  source: for (const requested of command.roots) {
    signal.throwIfAborted();
    let root: string;
    try {
      root = await openRoot(requested);
    } catch {
      report({ root: requested, code: 'ROOT_UNAVAILABLE' });
      continue;
    }
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    for await (const { directory, relativePath, name, extension, kind } of entries(root, root, '')) {
      const searchable = fold(relativePath);
      const eligible = groups.filter(group => group.nextOffset === null &&
        (!group.extensions.size || group.extensions.has(extension)) && searchable.includes(group.query));
      if (!eligible.length) continue;
      const sourcePath = path.join(directory, name);
      let stats;
      try {
        stats = await lstat(sourcePath, { bigint: true });
        if (!stats.isFile() || await realpath(sourcePath) !== sourcePath || !isDescendant(root, sourcePath)) throw new Error('Not a contained file.');
      } catch {
        report({ root, relativePath, code: 'ENTRY_UNAVAILABLE' });
        continue;
      }
      const candidate = { root, name, relativePath, sourcePath, kind, extension, bytes: Number(stats.size), modifiedAtMs: Number(stats.mtimeNs) / 1e6,
        sourceVersion: selectedSourceVersion(stats),
        preview: kind === 'image' ? 'on-demand' : kind === 'fla' ? 'inspect-first' : 'no-visual-preview',
        inspection: kind === 'fla' ? { status: 'unverified', next: 'fla.inspect.start' } :
          { status: 'unverified', next: 'library.preview' } };
      for (const group of eligible) {
        if (group.skipped < group.offset) group.skipped++;
        else if (group.candidates.length === group.limit) group.nextOffset = group.offset + group.candidates.length;
        else group.candidates.push(candidate);
      }
      if (groups.every(group => group.nextOffset !== null)) break source;
    }
  }
  const { candidates, nextOffset } = groups[0]!;
  return { ok: true, data: { ...(command.queries ? { groups: groups.map(({ id, candidates, nextOffset }) =>
    ({ id, candidates, nextOffset })) } : { candidates, nextOffset }), diagnostics, diagnosticCount } };

  async function* entries(root: string, directory: string, prefix: string): AsyncGenerator<{
    directory: string; relativePath: string; name: string; extension: string; kind: 'fla' | 'image' | 'audio';
  }> {
    let listing;
    try {
      listing = await indexedEntries(root, directory);
    } catch {
      report({ root, relativePath: prefix, code: 'ENTRY_UNAVAILABLE' });
      return;
    }
    for (const entry of listing) {
      signal.throwIfAborted();
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        yield* entries(root, path.join(directory, entry.name), relativePath);
      } else if (entry.isFile()) {
        const { extension, kind } = identify(entry.name);
        if (kind) {
          yield { directory, relativePath, name: entry.name, extension, kind };
        }
      }
    }
  }
}

export async function previewDesktopLibrary(command: Preview, generator: ThumbnailGenerator | undefined,
  signal: AbortSignal, audioProbe?: AudioMetadataProbe, flaInspection?: FlaInspectionLookup): Promise<DesktopAutomationResult> {
  const inspection = new MediaInspectionService();
  const hashes = new HashService();
  const results = [];
  let scratch: string | undefined;
  try {
    for (const candidate of command.candidates) {
      signal.throwIfAborted();
      try {
        const parts = candidate.relativePath.split('/');
        if (parts.some(part => !part || part === '.' || part === '..' || /[\\:]/u.test(part) || part.includes('\0'))) {
          results.push({ ...candidate, status: 'unavailable', reason: 'INVALID_RELATIVE_PATH' });
          continue;
        }
        const root = await openRoot(candidate.root);
        let source = root;
        for (const part of parts) {
          source = path.join(source, part);
          if ((await lstat(source)).isSymbolicLink() || !isDescendant(root, await realpath(source))) {
            throw new Error('Source is outside the selected root or traverses a link.');
          }
        }
        source = await realpath(source);
        const before = await lstat(source, { bigint: true });
        if (!isDescendant(root, source) || !before.isFile()) throw new Error('Source is not a contained file.');
        const { kind, mime } = identify(source);
        const sourceVersion = selectedSourceVersion(before);
        if (!kind || (command.mode === 'select' && !candidate.expectedSource)) {
          results.push({ ...candidate, status: 'unavailable',
            reason: kind ? 'EXPECTED_SOURCE_REQUIRED' : 'UNSUPPORTED_SOURCE_KIND' });
          continue;
        }
        if (candidate.expectedSource && candidate.expectedSource !== sourceVersion) {
          results.push({ ...candidate, status: 'unavailable', reason: 'SOURCE_CHANGED' });
          continue;
        }
        // Only an explicit selection fingerprints the chosen file; search and
        // ordinary previews never hash the library or all visible candidates.
        const selectedVersion = command.mode === 'select'
          ? withSelectedSourceDigest(sourceVersion, (await hashes.hashFile(source, signal, sourceVersion)).hex)
          : sourceVersion;
        const nextCommand = formalNext(kind, source, selectedVersion);
        const assertSameSource = async () => {
          signal.throwIfAborted();
          if (!(await matchesSelectedSource(source, sourceVersion))) {
            throw new Error('Source changed while it was inspected.');
          }
        };
        if (kind === 'fla') {
          await assertSameSource();
          let inspectedSummary: Record<string, unknown> | undefined;
          let capability: Record<string, string> = {
            image: 'unsupported',
            audio: 'unverified',
            flaContents: 'unverified',
            independentRig: 'unverified',
            motionAndAssembly: 'unverified',
            directImport: 'supported',
          };
          if (candidate.flaJobId && flaInspection) {
            const inspected = flaInspection.status(candidate.flaJobId, 0, 12);
            if (inspected.ok && inspected.data.status === 'completed') {
              const summary = inspected.data.summary as Record<string, unknown> | undefined;
              const symbolCount = Number(summary?.symbolCount ?? 0);
              const bitmapCount = Number(summary?.bitmapCount ?? 0);
              const soundCount = Number(summary?.soundCount ?? 0);
              const videoCount = Number(summary?.videoCount ?? 0);
              inspectedSummary = {
                flaJobId: candidate.flaJobId,
                symbolCount, bitmapCount, soundCount, videoCount,
              };
              capability = {
                image: bitmapCount > 0 ? 'supported' : 'unsupported',
                audio: soundCount > 0 ? 'supported' : 'unsupported',
                flaContents: 'supported',
                independentRig: symbolCount > 0 && flaInspection.hasPartPreview ? 'supported' : symbolCount > 0 ? 'unverified' : 'unsupported',
                motionAndAssembly: symbolCount > 0 ? 'supported' : 'unverified',
                directImport: 'supported',
              };
            }
          }
          results.push({
            ...candidate, sourceVersion,
            status: command.mode === 'select' ? 'selected' : inspectedSummary ? 'ready' : 'unavailable',
            ...(inspectedSummary ? { flaSummary: inspectedSummary } : { reason: 'FLA_INSPECTION_REQUIRED' }),
            capability, nextCommand,
          });
          continue;
        }
        if (!mime) throw new Error('Missing media kind.');
        const { width, height } = await inspection.inspect(source, mime);
        if (command.mode === 'select') {
          await assertSameSource();
          results.push({ ...candidate, sourceVersion, status: 'selected', nextCommand,
            capability: { mediaSignature: 'verified', projectCompatibility: 'unverified' } });
          continue;
        }
        if (kind === 'audio') {
          let durationMs: number | undefined;
          if (audioProbe) {
            try {
              const probe = await audioProbe.probeAudioFile(source, signal);
              const duration = Math.round(probe.durationSeconds * 1000);
              if (Number.isSafeInteger(duration) && duration > 0) durationMs = duration;
            } catch { signal.throwIfAborted(); }
          }
          const size = Number(before.size);
          let audioBase64: string | undefined;
          if (size > 0 && size <= MAX_AUDIO_PREVIEW_BYTES) {
            const file = await open(source, 'r');
            try {
              if (selectedSourceVersion(await file.stat({ bigint: true })) !== sourceVersion) {
                throw new Error('Audio source changed before read.');
              }
              const bytes = Buffer.alloc(size);
              const { bytesRead } = await file.read(bytes, 0, size, 0);
              if (bytesRead !== size || selectedSourceVersion(await file.stat({ bigint: true })) !== sourceVersion) {
                throw new Error('Audio source changed during read.');
              }
              audioBase64 = bytes.toString('base64');
            } finally { await file.close(); }
          }
          await assertSameSource();
          results.push({ ...candidate, sourceVersion, status: audioBase64 ? 'ready' : 'metadata-only', mimeType: mime,
            durationMs, audioBase64, ...(audioBase64 ? {} : { reason: 'AUDIO_PREVIEW_SIZE_LIMIT' }),
            capability: { image: 'unsupported', audio: 'supported', flaContents: 'unsupported',
              independentRig: 'unsupported', motionAndAssembly: 'unsupported', directImport: 'supported',
              mediaSignature: 'verified', projectCompatibility: 'unverified' }, nextCommand });
          continue;
        }
        if (!width || !height || width * height > MAX_IMAGE_PIXELS) {
          results.push({ ...candidate, status: 'unavailable', reason: 'IMAGE_SIZE_UNSUPPORTED' });
          continue;
        }
        if (!generator) {
          results.push({ ...candidate, status: 'unavailable', reason: 'THUMBNAIL_PROCESSOR_UNAVAILABLE' });
          continue;
        }
        scratch ??= await mkdtemp(path.join(tmpdir(), 'panda-library-preview-'));
        const output = path.join(scratch, `${results.length}.png`);
        await generator.generate(source, output, width, height, signal);
        const png = await readFile(output);
        await assertSameSource();
        results.push({ ...candidate, sourceVersion, status: 'ready', width, height, mimeType: 'image/png',
          pngBase64: png.toString('base64'), capability: { image: 'supported', audio: 'unsupported',
            flaContents: 'unsupported', independentRig: 'unsupported', motionAndAssembly: 'unverified',
            directImport: 'supported' }, nextCommand });
      } catch {
        signal.throwIfAborted();
        results.push({ ...candidate, status: 'unavailable', reason: 'SOURCE_OR_PREVIEW_UNAVAILABLE' });
      }
    }
    return { ok: true, data: { results } };
  } finally {
    if (scratch) await rm(scratch, { force: true, recursive: true });
  }
}
