import { audioAuditionDistance, describeAudioAudition } from '../services/library-audio-comparison';
import { discoverLibraryVideoCues } from '../services/library-video-cues';
import { prepareFlaStaticSnapshotDisplaySource } from '../services/fla-static-snapshot-svg-builder';
import { discoverFlaSourceMotionRanges } from '../services/fla-source-motion-range';
import { lstat, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { hash } from 'node:crypto';
import path from 'node:path';
import { FLA_IMPORT_LIMITS } from '../../shared/fla-import-api';
import { LibraryMediaPreview, type LibraryHistoryCheck, type LibraryHistorySource, type LibraryScanCoverage, type FlaLibraryOperation, type FlaLibraryResult } from '../../shared/fla-library-api';
import { FLA_FRAME_SEQUENCE_LIMITS } from '../../shared/fla-frame-sequence-api';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import type { DesktopAutomationResult, DesktopLibraryCommand } from '../../shared/desktop-automation-api';
import { MAX_IMAGE_PIXELS, type AudioMetadataProbe } from '../services/AssetMetadataService';
import { MediaInspectionService } from '../services/MediaInspectionService';
import { MAX_SAFE_CONVERTED_IMAGE_DIM } from '../services/SafeImageConversionService';
import type { AnimatedImageReader } from '../services/animated-image-reader';
import { animatedImageKind, readGifPlayCount } from '../services/animated-image-header';
import { sanitizeAndValidateSvg } from '../services/SafeImageConversionService';
import { queryWindowsFileAvailability, type WindowsFileAvailability } from '../services/windows-volume';
import { HashService } from '../services/HashService';
import { matchesSelectedSource, matchesSelectedSourceSync, SelectedSourceChangedError, selectedSourceVersion, splitSelectedSourceVersion, withSelectedSourceDigest } from '../services/selected-source-version';
import { expandedXflVersion, readFlaSourceBytes } from '../services/fla-import-preflight-service';
import { readWaveMetadata } from '../../shared/wave-audio-metadata';
import { videoFrameIntervals, type FlaNativeVideoProbe } from '../services/fla-native-video-probe';
import type { FFmpegAdapter } from '../services/FFmpegAdapter';
import type { ReferenceMediaRange } from '../../shared/asset-import-api';
import type { ThumbnailGenerator } from '../services/ThumbnailService';
import { createDesktopLibraryDirectoryIndex, identifyLibrarySource, isLibraryDescendant } from './desktop-automation-library-index';
import { atlasActionPage, readSequencePage, siblingSequences, spriteGridPage } from './library-image-sequences';
import type { ImageSequencePage, ImageSequenceSummary } from '../../shared/library-image-sequence-api';
import { listZipFlas, outerZipVersion, type ZipFlaMember } from '../services/fla-library-zip';
import type { LibrarySymbol } from '../services/fla-library-symbols';
import { readFlaStageSymbols, StageDocumentTooLarge, stageSymbolMatcher, type StageSymbol, type StageScene } from '../services/fla-stage-symbols';
import type { FlaCastingEvidence } from './desktop-automation-fla';

export type LibraryVideoReader = Pick<FFmpegAdapter, 'probeReferenceVideo' | 'decodeFlaVideoFramesSequential'> &
  Partial<Pick<FFmpegAdapter, 'writeMotionPreview' | 'extractFlaVideoAudioTrack'>> & {
    readAnimatedImage?: AnimatedImageReader;
  };
type LibraryKind = NonNullable<ReturnType<typeof identifyLibrarySource>['kind']>;
type Search = Extract<DesktopLibraryCommand, { name: 'library.search' }>;
type LibraryPreview = Extract<DesktopLibraryCommand, { name: 'library.preview' }>;
type Preview = LibraryPreview & {
  candidates: Array<LibraryPreview['candidates'][number] & { expectedSource?: string; flaJobId?: string }> };
type FlaInspectionLookup = {
  castingEvidence(jobId: string, sourcePath: string, sourceVersion: string): FlaCastingEvidence | null;
};
type Diagnostic = { root: string; relativePath?: string; sourceVersion?: string; code: 'ROOT_UNAVAILABLE' | 'DOWNLOAD_PENDING' | 'CLOUD_SOURCE_PENDING' | 'SOURCE_AVAILABILITY_UNKNOWN' | 'ENTRY_UNAVAILABLE' | 'FLA_STAGE_UNAVAILABLE' | 'FLA_STAGE_TOO_LARGE' | 'FLA_LIBRARY_INCOMPLETE' | 'ZIP_UNAVAILABLE' | 'ZIP_INCOMPLETE' | 'ZIP_NESTED_UNSUPPORTED'; archiveEntry?: string; count?: number };
const fold = (value: string) => value.normalize('NFC').toLowerCase();
const inMemoryDirectoryIndex = createDesktopLibraryDirectoryIndex();
type DirectoryRows = Awaited<ReturnType<typeof inMemoryDirectoryIndex.read>>;
type SearchEntry = DirectoryRows[number] & (
  { directory: true; relativePath: string } |
  { directory: false; relativePath: string; searchable: string; extension: string; kind: LibraryKind; pairedPaths?: string[] }
);
const searchEntries = new WeakMap<DirectoryRows, readonly SearchEntry[]>();

const stem = (name: string) => fold(name.slice(0, -path.extname(name).length));
const isPairSource = (extension: string) => extension === 'fla' || extension === 'zip';
const previewTypes = new Set(['png', 'jpg', 'jpeg', 'webp', 'svg', 'apng', 'gif', 'mov', 'mp4', 'webm']);
export function isPairedPreview(source: string, preview: string) {
  return isPairSource(path.extname(source).slice(1).toLowerCase()) && previewTypes.has(path.extname(preview).slice(1).toLowerCase()) &&
    path.posix.dirname(source) === path.posix.dirname(preview) && stem(source) === stem(preview);
}

export function relatedSource(root: string, file: string) {
  return { relation: 'same-stem', scope: 'file', nextCommand: {
    name: 'library.search', params: { roots: [root], file, scope: 'fla-stage' },
  } };
}

// Directory names are only a hint. Do no image work until explicitly requested.
// Preserve competing names on case-sensitive volumes instead of picking the first.
async function listCompanions(root: string, paths: readonly string[], signal: AbortSignal) {
  const matches = [];
  for (const relativePath of paths) {
    signal.throwIfAborted();
    const source = path.join(root, relativePath);
    try {
      const file = await checkedFile(root, source, signal);
      if (!file || file.availability !== 'local') continue;
      const sourceVersion = selectedSourceVersion(file.stat);
      matches.push({ relativePath, sourceVersion, relation: 'same-stem', scope: 'file',
        nextCommand: { name: 'library.preview', params: { candidates: [{ root, relativePath, expectedSource: sourceVersion }] } } });
    } catch { /* The optional image may be offline while its FLA is usable. */ }
  }
  return matches;
}

function prepareSearchEntries(rows: DirectoryRows, prefix: string): readonly SearchEntry[] {
  const cached = searchEntries.get(rows);
  if (cached) return cached;
  const entries: SearchEntry[] = [];
  const sources = new Map<string, string[]>();
  const previews = new Map<string, string[]>();
  for (const { name, directory } of rows) {
    const relativePath = prefix ? `${prefix}/${name}` : name;
    if (directory) entries.push({ name, directory, relativePath });
    else {
      const { extension, kind } = identifyLibrarySource(name);
      if (isPairSource(extension) || previewTypes.has(extension)) {
        const pairedPaths = isPairSource(extension) ? sources : previews;
        const key = stem(name);
        const matches = pairedPaths.get(key) ?? [];
        matches.push(relativePath);
        pairedPaths.set(key, matches);
      }
      if (kind) entries.push({ name, directory, relativePath, searchable: fold(relativePath), extension, kind });
    }
  }
  for (const entry of entries) {
    if (entry.directory) continue;
    if (isPairSource(entry.extension)) entry.pairedPaths = previews.get(stem(entry.name));
    else if (previewTypes.has(entry.extension)) entry.pairedPaths = sources.get(stem(entry.name));
  }
  searchEntries.set(rows, entries);
  return entries;
}
// A short label for people, never a substitute for file version + full symbol name.
const shortLabel = (source: string, version: string, name: string) =>
  hash('sha256', JSON.stringify([source, version, name])).slice(0, 8).toUpperCase();

// File IDs survive a move within a volume. Some drives report zero for all
// files, in which case keep the path. Never use this hint for adoption.
function labelIdentity(source: string, version: string) {
  const fields = version.split(':');
  const offset = fields[0] === 'zip' ? 2 : 0;
  if (fields.length !== offset + 5) return { source, version };
  return { source: fields[offset + 1] === '0' ? source : '', version: fields.slice(0, -1).join(':') };
}

export function libraryTargetCode(source: string, version: string, name: string, sourceTimelineIndex?: number) {
  // A NUL cannot occur in an XML name, including a symbol named after a scene.
  return librarySymbolCode(source, version, sourceTimelineIndex === undefined ? name : '\0scene:' + sourceTimelineIndex);
}

export function librarySymbolCode(source: string, version: string, name: string) {
  const identity = labelIdentity(source, version);
  return shortLabel(identity.source, identity.version, name);
}
function listedCodes(source: string, version: string, rows: SymbolRow[], previous?: string) {
  const stable = labelIdentity(source, version);
  const alsoRaw = stable.source !== source || stable.version !== version;
  const values: string[] = [];
  for (const { libraryItemName: name } of rows) {
    values.push(shortLabel(stable.source, stable.version, name));
    if (alsoRaw) values.push(shortLabel(source, version, name));
    if (previous) values.push(shortLabel(source, previous, name));
  }
  return values.join('');
}

const MAX_AUDIO_PREVIEW_BYTES = 1024 * 1024;

const formalNext = (kind: LibraryKind, source: string, expectedSourceVersion: string, referenceRange?: ReferenceMediaRange) => kind === 'fla'
  ? { name: 'fla.inspect.start', params: { sourcePath: source, expectedSourceVersion } }
  : kind === 'psd' ? { name: 'character.autorig.import.psd', params: { sourcePath: source, expectedSourceVersion } }
    : { name: 'asset.import', params: { paths: [source], expectedSourceVersion, ...(referenceRange ? { referenceRange } : {}) } };

export async function openLibraryRoot(input: string): Promise<string> {
  if (!path.isAbsolute(input)) throw new Error('Expected a local absolute directory.');
  const root = await realpath(input);
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a directory.');
  return root;
}

// Metadata only. Keep failures as ordered entries, even if a caller has
// enough results and stops consuming a directory part-way through.
async function checkedFile(root: string, source: string, signal: AbortSignal) {
  try {
    const stat = await lstat(source, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || !isLibraryDescendant(root, source)) return null;
    const availability = await queryWindowsFileAvailability(source, signal);
    // Do not open a cloud-only file just to obtain the final handle path.
    // The directory index has already checked the contained, non-link parent.
    if (availability === 'local' && await realpath(source) !== source) return null;
    return { stat, availability };
  } catch { signal.throwIfAborted(); return null; }
}

function availabilityReason(availability: WindowsFileAvailability) {
  return availability === 'cloud-only' ? 'CLOUD_SOURCE_PENDING' as const
    : availability === 'unknown' ? 'SOURCE_AVAILABILITY_UNKNOWN' as const : undefined;
}

export type SymbolSource = { root: string; relativePath: string; sourcePath: string; sourceVersion: string; archiveEntry?: string };
export type SymbolRow = StageSymbol | LibrarySymbol;
export type LibrarySourceEvidence = { visualObserved: boolean; recognized: boolean; actorTrialRecorded: boolean };
type CoverageSource = { state: 'parsed' | 'partial' | 'parseFailed' | 'unavailable'; sources: SymbolSource[] };
type ReadSourceEvidence = (source: SymbolSource, deadline: number) => LibrarySourceEvidence | undefined;
export async function searchDesktopLibrary(
  command: Search,
  signal: AbortSignal,
  directoryIndex = inMemoryDirectoryIndex,
  visitSymbols?: (source: SymbolSource, rows: readonly SymbolRow[]) => void,
  profileFiles?: ReadonlySet<string>,
  readSourceEvidence?: ReadSourceEvidence,
  deferCoverage?: (read: () => LibraryScanCoverage) => void,
  mayRead?: (file: string) => boolean,
): Promise<DesktopAutomationResult> {
  const diagnostics: Diagnostic[] = [];
  let diagnosticCount = 0;
  const report = (item: Diagnostic) => {
    diagnosticCount++;
    if (diagnostics.length < 100) diagnostics.push(item);
    if (['ROOT_UNAVAILABLE', 'ENTRY_UNAVAILABLE', 'DOWNLOAD_PENDING', 'ZIP_UNAVAILABLE', 'ZIP_INCOMPLETE', 'ZIP_NESTED_UNSUPPORTED'].includes(item.code)) unknownScope = true;
  };
  if (command.queries && (new Set(command.queries.map(query => query.id)).size !== command.queries.length ||
    [command.search, command.extensions, command.offset, command.limit].some(value => value !== undefined))) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Use unique query IDs and put search options inside each query.' };
  }
  const refresh = command.refreshSubtree;
  if (refresh !== undefined && (command.roots.length !== 1 || command.file)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Refresh a directory within one library root without a file filter.' };
  }
  const deep = command.scope === 'fla-library';
  const sceneScope = command.scope === 'fla-scenes';
  const stage = deep || sceneScope || command.scope === 'fla-stage' || command.exactName === true;
  if (command.file && (!stage || command.roots.length !== 1)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Select one library root and a symbol scope for file.' };
  }
  if (!stage && (command.fileOffset !== undefined || command.fileLimit !== undefined)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'File windows require a symbol search scope.' };
  }
  // A long scan must return its partial matches before the desktop command timeout.
  const deadline = performance.now() + 8_000;
  const pathFilter = fold(command.pathFilter?.trim() ?? '');
  const fileOffset = command.fileOffset ?? 0;
  const scan = { fileOffset, filesScanned: 0, reusedFiles: 0, nextFileOffset: null as number | null };
  let fileIndex = 0;
  const covered = new Map<string, CoverageSource>();
  let unknownScope = false;
  const coverageKey = (sourcePath: string, archiveEntry?: string) =>
    JSON.stringify([sourcePath, archiveEntry ?? null]);
  const updateCoverage = (key: string, state: CoverageSource['state'], source?: SymbolSource) => {
    if (!stage) return;
    const previous = covered.get(key);
    const sources = previous?.sources ?? [];
    if (!source) sources.length = 0;
    else if (previous?.sources.some(row => row.sourceVersion !== source.sourceVersion)) sources.length = 0;
    if (source && !sources.some(row => row.root === source.root)) sources.push(source);
    covered.set(key, { state, sources });
  };
  const groups = (command.queries ?? [{ ...command, id: 'default' }]).map(query => ({
    code: /^#([a-f0-9]{8})$/iu.exec(query.search?.trim() ?? '')?.[1]?.toUpperCase(),
    id: query.id, query: fold(query.search ?? ''), exactQuery: (query.search ?? '').normalize('NFC').trim(), symbolMatches: stageSymbolMatcher(query.search ?? ''), offset: query.offset ?? 0,
    limit: query.limit ?? (command.queries ? 12 : 25), extensions: new Set<string>(query.extensions),
    candidates: [] as object[], skipped: 0, nextOffset: null as number | null,
  }));
  const seenRoots = new Set<string>();

  source: for (const requested of command.roots) {
    signal.throwIfAborted();
    if (mayRead && !mayRead(requested)) { unknownScope = true; continue; }
    let root: string;
    try {
      root = await openLibraryRoot(requested);
    } catch {
      report({ root: requested, code: 'ROOT_UNAVAILABLE' });
      continue;
    }
    if (mayRead && !mayRead(root)) { unknownScope = true; continue; }
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    for await (const { directory, relativePath, searchable, name, extension, kind, pairedPaths, member, metadata, sequence } of entries(root, root, '')) {
      if (pathFilter && !searchable.includes(pathFilter)) continue;
      const media = command.scope === 'media';
      if (media && kind !== 'video' && kind !== 'audio' && extension !== 'png' && extension !== 'webp') continue;
      const matchesFormat = (group: typeof groups[number]) => !group.extensions.size || group.extensions.has(extension) ||
        ((!!member || stage && extension === 'zip') && group.extensions.has('fla'));
      if (stage) {
        if (kind !== 'fla' || !groups.some(matchesFormat) || fileIndex++ < fileOffset) continue;
        if (scan.filesScanned === command.fileLimit || groups.every(group => group.nextOffset !== null) ||
            (scan.filesScanned > 0 && performance.now() >= deadline)) {
          scan.nextFileOffset = fileOffset + scan.filesScanned;
          break source;
        }
        scan.filesScanned++;
      }
      const eligible = groups.filter(group => group.nextOffset === null &&
        matchesFormat(group) && (stage || searchable.includes(group.query)));
      if (!eligible.length) continue;
      const sourcePath = path.join(directory, name);
      if (mayRead && !mayRead(sourcePath)) { unknownScope = true; continue; }
      const key = coverageKey(sourcePath, member?.archiveEntry);
      if (!covered.has(key)) updateCoverage(key, 'unavailable');
      let stats, sourceVersion, availability: WindowsFileAvailability;
      try {
        const checked = await (metadata ?? checkedFile(root, sourcePath, signal));
        if (!checked) throw new Error('Not a contained file.');
        ({ stat: stats, availability } = checked);
        if (mayRead && !mayRead(sourcePath)) { unknownScope = true; continue; }
        const unavailable = availabilityReason(availability);
        if (stage && unavailable) {
          // The internal names are still unknown. Even when the filename
          // does not match, this source could contain a matching symbol.
          updateCoverage(key, 'unavailable');
          report({ root, relativePath, code: unavailable, sourceVersion: selectedSourceVersion(stats) });
          continue;
        }
        if (member && outerZipVersion(member.sourceVersion) !== selectedSourceVersion(stats)) throw Error('Changed ZIP.');
        sourceVersion = member?.sourceVersion ??
          (extension === 'xfl' && !unavailable ? await expandedXflVersion(sourcePath, signal) : selectedSourceVersion(stats));
      } catch {
        updateCoverage(key, 'unavailable');
        report({ root, relativePath, code: 'ENTRY_UNAVAILABLE' });
        continue;
      }
      const animatedImage = availability === 'local' && media && (kind === 'image' || extension === 'apng')
        ? await animatedImageKind(sourcePath, extension, sourceVersion).catch(() => null) : null;
      if (availability === 'local' && media && (kind === 'image' || extension === 'apng') && !animatedImage) continue;
      // A picture with unknown animation stays discoverable in the picture view, not as a video.
      if (availability !== 'local' && media && (kind === 'image' || extension === 'apng')) continue;
      const archive = member ? { archiveEntry: member.archiveEntry } : {};
      const candidate = { root, name, relativePath, ...archive, sourcePath, kind, extension,
        ...(animatedImage ? { kind: 'video', animatedImage } : {}),
        bytes: member?.bytes ?? Number(stats.size), modifiedAtMs: Number(stats.mtimeNs) / 1e6,
        sourceVersion, ...(availability !== 'local' && { availability }),
        preview: availability !== 'local' ? 'unavailable' : kind === 'image' || kind === 'video' || kind === 'psd' ? 'on-demand' : kind === 'fla' ? 'inspect-first' : 'no-visual-preview',
        inspection: availability !== 'local' ? { status: 'unverified' } :
          kind === 'fla' ? { status: 'unverified', next: 'fla.inspect.start' } : { status: 'unverified', next: 'library.preview' },
        ...(availability === 'cloud-only' && { nextCommand: { name: 'library.preview', params: { mode: 'retrieve',
          candidates: [{ root, relativePath, expectedSource: sourceVersion }] } } }) };
      const evidenceSource: SymbolSource = { root, relativePath, sourcePath, sourceVersion, ...archive };
      let symbols: (StageSymbol | LibrarySymbol)[] | undefined;
      let legacyVersion: string | undefined;
      const scenes: StageScene[] | undefined = sceneScope ? [] : undefined;
      if (scenes) {
        try {
          const result = await readFlaStageSymbols(sourcePath, selectedSourceVersion(stats), signal, false, member?.sourceVersion, scenes);
          updateCoverage(key, result.incomplete ? 'partial' : 'parsed', evidenceSource);
        } catch (error) {
          signal.throwIfAborted();
          updateCoverage(key, 'parseFailed', evidenceSource);
          report({ root, relativePath, ...archive, code: error instanceof StageDocumentTooLarge ? 'FLA_STAGE_TOO_LARGE' : 'FLA_STAGE_UNAVAILABLE' });
          continue;
        }
      } else if (stage) {
        try {
          const entry = directoryIndex.symbols.entry(sourcePath, sourceVersion, deep, member?.archiveEntry);
          if (eligible.some(group => group.code)) {
            const previous = entry.legacyVersion();
            if (previous && previous !== sourceVersion && labelIdentity(sourcePath, previous).version === labelIdentity(sourcePath, sourceVersion).version) {
              legacyVersion = previous;
            }
          }
          const onlyCodes = !visitSymbols && eligible.every(group => group.code);
          const codes = onlyCodes ? entry.codes(legacyVersion) : undefined;
          if (codes !== undefined && !eligible.some(group => codes.includes(group.code!))) {
            scan.reusedFiles++;
            updateCoverage(key, 'parsed', evidenceSource);
            continue;
          }
          const filter = !command.exactName && !visitSymbols && eligible.every(group => group.query && !group.code);
          symbols = entry.read(filter ? names => eligible.some(group => group.symbolMatches.maybeIn(names)) : undefined);
          if (symbols) { scan.reusedFiles++; updateCoverage(key, 'parsed', evidenceSource); }
          else {
            const result = await readFlaStageSymbols(sourcePath, selectedSourceVersion(stats), signal, deep, member?.sourceVersion);
            if (result.incomplete) report({ root, relativePath, ...archive, code: 'FLA_LIBRARY_INCOMPLETE' });
            else entry.write(result.rows);
            symbols = result.rows;
            updateCoverage(key, result.incomplete ? 'partial' : 'parsed', evidenceSource);
          }
          if (onlyCodes && codes === undefined) {
            // Build once on the first short-label lookup. Regular name
            // searches and casting do not compute a hash per symbol.
            const list = listedCodes(sourcePath, sourceVersion, symbols, legacyVersion);
            entry.saveCodes(list, legacyVersion);
            if (!eligible.some(group => list.includes(group.code!))) continue;
          }
        } catch (error) {
          signal.throwIfAborted();
          updateCoverage(key, 'parseFailed', evidenceSource);
          report({ root, relativePath, ...archive, code: error instanceof StageDocumentTooLarge ? 'FLA_STAGE_TOO_LARGE' : 'FLA_STAGE_UNAVAILABLE' });
          continue;
        }
      }
      if (visitSymbols && symbols) {
        if (mayRead && !mayRead(sourcePath)) { unknownScope = true; continue; }
        visitSymbols(candidate, symbols);
        continue;
      }
      let companions: Awaited<ReturnType<typeof listCompanions>> | undefined;
      for (const group of eligible) {
        for (const target of scenes ?? symbols ?? [undefined]) {
          const scene = target && 'sourceTimelineIndex' in target ? target : undefined;
          const symbol = target && 'libraryItemName' in target ? target : undefined;
          if (scene && !(group.code
            ? libraryTargetCode(sourcePath, sourceVersion, scene.name, scene.sourceTimelineIndex) === group.code
            : searchable.includes(group.query) || group.symbolMatches({ libraryItemName: scene.name }))) continue;
          if (symbol && !(group.code
            ? librarySymbolCode(sourcePath, candidate.sourceVersion, symbol.libraryItemName) === group.code ||
              shortLabel(sourcePath, candidate.sourceVersion, symbol.libraryItemName) === group.code ||
              (legacyVersion && shortLabel(sourcePath, legacyVersion, symbol.libraryItemName) === group.code)
            : command.exactName ? (symbol.libraryItemName.normalize('NFC') === group.exactQuery ||
              (!group.exactQuery.includes('/') && (symbol.libraryItemName.split('/').at(-1) ?? '').normalize('NFC') === group.exactQuery))
              : group.symbolMatches(symbol))) continue;
          if (group.skipped < group.offset) group.skipped++;
          else if (group.candidates.length === group.limit) {
            group.nextOffset = group.offset + group.candidates.length;
            break;
          } else if (scene) {
            if (pairedPaths) companions ??= await listCompanions(root, pairedPaths, signal);
            group.candidates.push({ ...candidate, scene, ...(companions?.length ? { companions } : {}),
              code: libraryTargetCode(sourcePath, sourceVersion, scene.name, scene.sourceTimelineIndex),
              inspection: { status: 'unverified', next: 'library.inspect' },
              nextCommand: { name: 'library.inspect', params: { root, relativePath, ...archive,
                expectedSource: sourceVersion, sourceTimelineIndex: scene.sourceTimelineIndex } },
            });
          } else if (sequence) {
            group.candidates.push({ ...candidate, kind: 'sequence', sequence,
              ...(availability === 'local' && { preview: 'on-demand', nextCommand: { name: 'library.preview', params: { candidates: [
                { root, relativePath, expectedSource: sourceVersion, sequence: {} },
              ] } } }) });
          } else if (!symbol && kind !== 'fla' && pairedPaths) {
            group.candidates.push({ ...candidate, related: pairedPaths.slice(0, 8).map(file => relatedSource(root, file)) });
          } else if (!symbol) group.candidates.push(candidate);
          else {
            if (pairedPaths) companions ??= await listCompanions(root, pairedPaths, signal);
            group.candidates.push({ ...candidate, symbol,
              ...(command.exactName && { matchBasis: group.code ? 'short-code' :
                symbol.libraryItemName.normalize('NFC') === group.exactQuery ? 'exact-library-name' : 'exact-leaf-name' }),
              ...(companions?.length ? { companions } : {}),
              code: librarySymbolCode(sourcePath, candidate.sourceVersion, symbol.libraryItemName),
              inspection: { status: 'unverified', next: 'library.inspect' },
              nextCommand: { name: 'library.inspect', params: { root, relativePath, ...archive,
                expectedSource: candidate.sourceVersion, libraryItemName: symbol.libraryItemName } },
            });
          }
        }
      }
      if (!stage && groups.every(group => group.nextOffset !== null)) break source;
    }
  }
  signal.throwIfAborted();
  await directoryIndex.flush();
  signal.throwIfAborted();
  // Freeze the already walked window and its metadata identities. A caller
  // that still has awaited work (combined visual search or continuity query)
  // can defer the private evidence lookup until its final publication. No
  // second traversal/parse, and neither stale permission nor stale source
  // metadata can authorize the receipt lookup.
  function readCoverage(includeEvidence: boolean): LibraryScanCoverage {
    const coverage: LibraryScanCoverage = { unit: 'source-window', discovered: covered.size, parsed: 0, partial: 0,
      parseFailed: 0, unavailable: 0, visualObserved: 0, recognized: 0, actorTrialRecorded: 0, evidenceUnknown: 0,
      outsideWindow: fileOffset || scan.nextFileOffset !== null || unknownScope ? 'unknown' : 'none',
      evidenceBasis: 'retained-version-records', currentActorVerification: 'not-measured' };
    for (const row of covered.values()) {
      coverage[row.state]++;
      const evidence = row.sources.map(source =>
        includeEvidence && performance.now() < deadline ? readSourceEvidence?.(source, deadline) : undefined);
      if (!evidence.length || evidence.some(value => !value)) coverage.evidenceUnknown++;
      if (evidence.some(value => value?.visualObserved)) coverage.visualObserved++;
      if (evidence.some(value => value?.recognized)) coverage.recognized++;
      if (evidence.some(value => value?.actorTrialRecorded)) coverage.actorTrialRecorded++;
    }
    return coverage;
  }
  if (stage && deferCoverage) deferCoverage(() => readCoverage(true));
  const coverage = stage ? readCoverage(!deferCoverage) : undefined;
  const { candidates, nextOffset } = groups[0]!;
  const offerScenes = command.file && stage && !sceneScope && !command.queries && !command.search?.trim() &&
    !fileOffset && !command.offset && !candidates.length && scan.filesScanned && scan.nextFileOffset === null;
  return { ok: true, data: { ...(stage ? { scan, coverage } : {}),
    ...(offerScenes ? { nextCommand: { name: 'library.search', params: {
      roots: command.roots, file: command.file, scope: 'fla-scenes',
    } } } : {}), ...(command.queries ? { groups: groups.map(({ id, candidates, nextOffset }) =>
    ({ id, candidates, nextOffset })) } : { candidates, nextOffset }), diagnostics, diagnosticCount } };

  async function* entries(root: string, directory: string, prefix: string): AsyncGenerator<{
    directory: string; relativePath: string; searchable: string; name: string; extension: string; kind: LibraryKind; pairedPaths?: string[]; member?: ZipFlaMember;
    metadata?: ReturnType<typeof checkedFile>; sequence?: ImageSequenceSummary;
  }> {
    if (mayRead && !mayRead(directory)) { unknownScope = true; return; }
    let listing;
    const ancestor = refresh && refresh !== '.' && (!prefix || refresh.startsWith(prefix + '/'));
    try {
      listing = await directoryIndex.read(root, directory, refresh !== undefined, !refresh || ancestor ? undefined : (name, target) => {
        const { extension, kind } = identifyLibrarySource(target);
        const text = fold(prefix ? prefix + '/' + target : target);
        if (stage && kind !== 'fla' || pathFilter && !text.includes(pathFilter)) return;
        if (!groups.some(group => (stage || text.includes(group.query)) &&
          (!group.extensions.size || group.extensions.has(extension)))) return;
        report({ root, relativePath: prefix ? prefix + '/' + name : name, code: 'DOWNLOAD_PENDING' });
      });
    } catch {
      report({ root, relativePath: prefix, code: 'ENTRY_UNAVAILABLE' });
      return;
    }
    // Re-read the ancestors too: a newly synced folder can be missing from a parent hint.
    if (refresh && ancestor) {
      const child = refresh.slice(prefix ? prefix.length + 1 : 0).split('/', 1)[0]!;
      const next = prefix ? prefix + '/' + child : child;
      if (!listing.some(row => row.directory && row.name === child)) {
        report({ root, relativePath: next, code: 'ENTRY_UNAVAILABLE' });
        return;
      }
      yield* entries(root, path.join(directory, child), next);
      return;
    }
    const rows = prepareSearchEntries(listing, prefix);
    const sequences = command.scope === 'image-sequences' ? siblingSequences(rows) : undefined;
    const ahead = new Map<string, ReturnType<typeof checkedFile>>();
    const batch = !mayRead && stage && !pathFilter && !command.file && !profileFiles &&
      groups.some(group => !group.extensions.size || group.extensions.has('fla'));
    for (const [i, entry] of rows.entries()) {
      signal.throwIfAborted();
      if (mayRead && (!mayRead(path.join(directory, entry.name)) || entry.directory === false && entry.extension === 'xfl')) { unknownScope = true; continue; }
      if (profileFiles && (entry.directory
        ? !Array.from(profileFiles).some(name => name.startsWith(entry.relativePath + '/'))
        : !profileFiles.has(entry.relativePath))) continue;
      if (command.file && (entry.directory ? !command.file.startsWith(entry.relativePath + '/') :
        entry.relativePath !== command.file)) continue;
      if (entry.directory) {
        yield* entries(root, path.join(directory, entry.name), entry.relativePath);
      } else if (sequences) {
        const sequence = sequences.get(entry.name);
        if (!sequence) continue;
        const searchable = sequence.frames.map(frame => fold(prefix ? prefix + '/' + frame.name : frame.name)).join('\0');
        yield { directory, relativePath: entry.relativePath, name: entry.name, searchable, extension: entry.extension,
          kind: entry.kind, sequence: sequence.summary };
      } else if (entry.extension === 'zip') {
        if (!groups.some(group => group.extensions.has('zip') ||
          (stage && (!group.extensions.size || group.extensions.has('fla'))))) continue;
        const source = path.join(directory, entry.name);
        const { relativePath } = entry;
        try {
          const checked = await checkedFile(root, source, signal);
          if (!checked) throw Error('Invalid ZIP.');
          if (mayRead && !mayRead(source)) { unknownScope = true; continue; }
          if (checked.availability !== 'local') {
            // An unavailable outer ZIP could contain an FLA. Preserve it as
            // one potential source in the same staged scan/file window.
            // Its unenumerated member count must stay unknown even when the
            // ordinary file cursor reaches the end of the directory.
            if (stage) unknownScope = true;
            yield { directory, relativePath, name: entry.name, extension: entry.extension, kind: 'fla',
              searchable: entry.searchable, metadata: Promise.resolve(checked) };
            continue;
          }
          const { members, skipped, nestedArchiveCount } = await directoryIndex.readArchive(source, selectedSourceVersion(checked.stat), signal);
          if (skipped) report({ root, relativePath, code: 'ZIP_INCOMPLETE' });
          if (nestedArchiveCount) report({ root, relativePath, code: 'ZIP_NESTED_UNSUPPORTED', count: nestedArchiveCount });
          for (const member of members) {
            signal.throwIfAborted();
            yield { directory, relativePath, name: entry.name, extension: entry.extension, kind: 'fla', member,
              searchable: entry.searchable + '/' + fold(member.archiveEntry), pairedPaths: members.length === 1 ? entry.pairedPaths : undefined };
          }
        } catch {
          signal.throwIfAborted();
          report({ root, relativePath, code: 'ZIP_UNAVAILABLE' });
        }
      } else {
        // Read only regular FLA metadata ahead, inside this directory and
        // file window. XML, archives, and result order stay demand-driven.
        if (batch && entry.extension === 'fla' && !ahead.size && fileIndex >= fileOffset) {
          const count = Math.min(16, (command.fileLimit ?? Infinity) - scan.filesScanned);
          for (let k = i; k < rows.length && ahead.size < count; k++) {
            const next = rows[k]!;
            if (next.directory || next.extension === 'zip' || next.extension === 'xfl') break;
            if (next.extension === 'fla') ahead.set(next.name, checkedFile(root, path.join(directory, next.name), signal));
          }
        }
        const metadata = ahead.get(entry.name);
        ahead.delete(entry.name);
        yield { directory, relativePath: entry.relativePath, name: entry.name, metadata,
          searchable: entry.searchable, extension: entry.extension, kind: entry.kind, pairedPaths: entry.pairedPaths };
      }
    }
  }
}

/** Metadata-only containment: used for historical records which cannot
 * establish a current source proof. Do not probe leaf availability, resolve
 * its contents, or enumerate another member of a multi-file container. */
type ContainedMetadataFailure = { reason: 'INVALID_RELATIVE_PATH' | 'AGENT_PREVIEW_DISABLED' };
type ContainedMetadata = { reason?: never; root: string; source: string; before: BigIntStats };
export async function resolveLibraryContainedMetadata(candidate: Preview['candidates'][number],
  mayPreview?: (source: string) => boolean): Promise<ContainedMetadata | ContainedMetadataFailure> {
  const parts = candidate.relativePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:]/u.test(part) || part.includes('\0'))) {
    return { reason: 'INVALID_RELATIVE_PATH' } as const;
  }
  const root = await openLibraryRoot(candidate.root);
  let source = root;
  for (const part of parts.slice(0, -1)) {
    source = path.join(source, part);
    if ((await lstat(source)).isSymbolicLink() || !isLibraryDescendant(root, await realpath(source))) {
      throw new Error('Source is outside the selected root or traverses a link.');
    }
  }
  // Match the existing canonical parent behavior before checking the leaf.
  source = path.join(await realpath(source), parts.at(-1)!);
  if (mayPreview && !mayPreview(source)) return { reason: 'AGENT_PREVIEW_DISABLED' } as const;
  const before = await lstat(source, { bigint: true });
  if (!isLibraryDescendant(root, source) || !before.isFile() || before.isSymbolicLink()) throw new Error('Source is not a contained file.');
  return { root, source, before };
}

async function resolveLibraryFile(candidate: Preview['candidates'][number], signal: AbortSignal,
  mayPreview?: (source: string) => boolean) {
  const metadata = await resolveLibraryContainedMetadata(candidate, mayPreview);
  if (metadata.reason) return { reason: metadata.reason } as const;
  const { root, before } = metadata;
  let { source } = metadata;
  const availability = await queryWindowsFileAvailability(source, signal);
  if (availability === 'local') {
    source = await realpath(source);
    if (!isLibraryDescendant(root, source) || (mayPreview && !mayPreview(source))) return { reason: 'AGENT_PREVIEW_DISABLED' } as const;
  }
  return { source, before, availability };
}

/** History records only already-seen picture metadata. Revalidate through the
 * existing contained source and live availability gate; never decode a cover. */
export async function prepareLibraryHistoryCheck(root: string, sources: LibraryHistorySource[],
  signal: AbortSignal, mayPreview: (source: string) => boolean): Promise<() => LibraryHistoryCheck[]> {
  const pins: Array<string | undefined> = [];
  const rows: LibraryHistoryCheck[] = [];
  for (const source of sources) {
    signal.throwIfAborted();
    const lexical = path.resolve(root, source.relativePath);
    let status: LibraryHistoryCheck['status'] = 'unavailable';
    let pin: string | undefined;
    if (!mayPreview(lexical)) status = 'restricted';
    else if (/\.(png|jpe?g|webp|svg|gif|apng)$/iu.test(source.relativePath)) try {
      const file = await resolveLibraryFile({ root, ...source, expectedSource: source.sourceVersion }, signal, mayPreview);
      if (file.reason === 'AGENT_PREVIEW_DISABLED') status = 'restricted';
      else if (!file.reason) {
        pin = file.source;
        status = file.availability !== 'local' ? file.availability :
          selectedSourceVersion(file.before) === source.sourceVersion ? 'current' : 'changed';
      }
    } catch { signal.throwIfAborted(); }
    pins.push(pin);
    rows.push({ ...source, status });
  }
  // Call the returned synchronous gate in the publisher, after its last
  // await. The metadata/parent-path check never opens a cloud leaf.
  return () => {
    signal.throwIfAborted();
    return rows.map((row, i) => {
      const pin = pins[i], lexical = path.resolve(root, row.relativePath);
      if (!mayPreview(lexical) || (pin && !mayPreview(pin))) return { ...row, status: 'restricted' };
      if (row.status === 'current' && (!pin || !matchesSelectedSourceSync(lexical, row.sourceVersion, pin))) return { ...row, status: 'changed' };
      return row;
    });
  };
}

export async function resolveLibrarySource(candidate: Preview['candidates'][number], select: boolean | 'relocate', hashes: HashService, signal: AbortSignal,
  mayPreview?: (source: string) => boolean) {
  const file = await resolveLibraryFile(candidate, signal, mayPreview);
  if (file.reason) return file;
  const { source, before, availability } = file;
  const reason = availabilityReason(availability);
  if (reason) return { reason } as const;
  if (mayPreview && !mayPreview(source)) return { reason: 'AGENT_PREVIEW_DISABLED' } as const;
  const { kind: fileKind, mime, extension } = identifyLibrarySource(source);
  const animatedImage = (!candidate.sequence || candidate.sequence.sheet) && (fileKind === 'image' || extension === 'apng')
    ? await animatedImageKind(source, extension, selectedSourceVersion(before)) : null;
  const kind = animatedImage ? 'video' as const : fileKind;
  // A moved source has no trustworthy metadata version at its new location.
  // Resolve only an exact FLA path/member. The shelf still checks the content digest.
  const relocate = select === 'relocate';
  if (candidate.layerImages && kind !== 'psd') return { reason: 'EXPECTED_LAYERED_PSD' } as const;
  if (candidate.auditionRange && kind !== 'audio') return { reason: 'EXPECTED_AUDIO' } as const;
  if ((candidate.referenceRange || candidate.motion) && kind !== 'video') return { reason: 'EXPECTED_VIDEO_REFERENCE' } as const;
  if (relocate && kind !== 'fla') return { reason: 'UNSUPPORTED_SOURCE_KIND' } as const;
  let sourceVersion = extension === 'xfl' ? await expandedXflVersion(source, signal, true) : selectedSourceVersion(before);
  if (extension === 'zip') {
    if (!candidate.archiveEntry || (!relocate && (!candidate.expectedSource || outerZipVersion(candidate.expectedSource) !== sourceVersion))) {
      return { reason: 'SOURCE_CHANGED' } as const;
    }
    const { members } = await listZipFlas(source, sourceVersion, signal);
    const matches = members.filter(row => row.archiveEntry === candidate.archiveEntry && (relocate || row.sourceVersion === candidate.expectedSource));
    if (relocate && matches.length !== 1) return { reason: matches.length ? 'AMBIGUOUS_MEMBER' : 'MISSING_MEMBER' } as const;
    const member = matches[0];
    if (!member) return { reason: 'SOURCE_CHANGED' } as const;
    sourceVersion = member.sourceVersion;
  } else if (candidate.archiveEntry) return { reason: 'INVALID_RELATIVE_PATH' } as const;
  if (!kind || (select === true && !candidate.expectedSource)) {
    return { reason: kind ? 'EXPECTED_SOURCE_REQUIRED' : 'UNSUPPORTED_SOURCE_KIND' } as const;
  }
  if (candidate.expectedSource && candidate.expectedSource !== sourceVersion) {
    return { reason: 'SOURCE_CHANGED' } as const;
  }
  // Only an explicit selection fingerprints the chosen file; search and
  // ordinary previews never hash the library or all visible candidates.
  const selectedVersion = select
    ? withSelectedSourceDigest(sourceVersion, extension === 'xfl' || extension === 'zip'
      ? (await readFlaSourceBytes(source, signal, sourceVersion)).sha256
      : (await hashes.hashFile(source, signal, sourceVersion)).hex)
    : sourceVersion;
  return { source, sourceVersion, selectedVersion, kind, mime, before, animatedImage };
}

async function matchesLibraryVersion(source: string, version: string, signal: AbortSignal) {
  if (version.startsWith('xfl:')) return await expandedXflVersion(source, signal) === version && await realpath(source) === source;
  return matchesSelectedSource(source, version.startsWith('zip:') ? outerZipVersion(version) : version);
}

type Inspect = Extract<DesktopLibraryCommand, { name: 'library.inspect' }>;
export async function inspectDesktopLibrary(command: Inspect, signal: AbortSignal,
  start: (source: string, version: string, target: Pick<Inspect, 'sourceTimelineIndex' | 'frameIndex' | 'archiveEntry' | 'motionSelection'> & { code: string; libraryItemName: string }, resumeId?: string, reuse?: NonNullable<Inspect['resume']>['reuse']) => DesktopAutomationResult,
  mayPreview?: (source: string) => boolean,
): Promise<DesktopAutomationResult> {
  const resolved = await resolveLibrarySource(command, true, new HashService(), signal, mayPreview);
  signal.throwIfAborted();
  if (resolved.reason || resolved.kind !== 'fla') {
    return { ok: false, code: 'INVALID_REQUEST', message: resolved.reason ?? 'Expected an FLA candidate.' };
  }
  if (!await matchesLibraryVersion(resolved.source, resolved.sourceVersion, signal)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'SOURCE_CHANGED' };
  }
  signal.throwIfAborted();
  const { sourceTimelineIndex } = command;
  const libraryItemName = command.libraryItemName ?? '第 ' + (sourceTimelineIndex! + 1) + ' 场';
  if (mayPreview && !mayPreview(resolved.source)) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED' };
  if (command.motionSelection && splitSelectedSourceVersion(resolved.selectedVersion).digest !== command.motionSelection.digest ||
    command.resume?.sourceVersion && command.resume.sourceVersion !== resolved.selectedVersion) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'SOURCE_CHANGED' };
  }
  const target = { code: libraryTargetCode(resolved.source, resolved.sourceVersion, libraryItemName, sourceTimelineIndex),
    ...(sourceTimelineIndex !== undefined ? { sourceTimelineIndex } : {}), libraryItemName, frameIndex: command.frameIndex,
    ...(command.motionSelection && { motionSelection: command.motionSelection,
      motionOrigin: { root: command.root, relativePath: command.relativePath } }),
    ...(command.archiveEntry ? { archiveEntry: command.archiveEntry } : {}),
  };
  if (!command.resume) return start(resolved.source, resolved.selectedVersion, target);
  const result = start(resolved.source, resolved.selectedVersion, target, command.resume.id, command.resume.reuse);
  return result.ok ? { ...result, data: { ...result.data, resumeSourceVersion: resolved.selectedVersion } } : result;
}

// Keep the entire interval or fall back to the regular movie sample. A truncated
// loop would put the first frame back on screen before the last hold has ended.
async function previewFrameSequence(clip: FlaNativeVideoProbe, paths: readonly string[], signal: AbortSignal) {
  const { frames } = videoFrameIntervals(clip);
  if (frames.length < 2) return;
  const motionFrames = [];
  let bytes = 0;
  for (const { index, durationMs } of frames) {
    const file = paths[index]!;
    const image = await readFile(file, { signal });
    bytes += image.length;
    if (bytes > 1024 * 1024) return;
    const base64 = image.toString('base64');
    motionFrames.push(file.endsWith('.webp') ? { webpBase64: base64, durationMs } : { pngBase64: base64, durationMs });
  }
  return { motionFrames, motionDurationMs: Math.ceil(clip.durationSeconds * 1000 - 1e-8) };
}

// Use the same display timestamps and local-only decoder as formal import.
// Ordinary covers decode one picture. Explicit frame previews include all holds across the cut.
async function gifCover(file: string, version: string, read: AnimatedImageReader, signal: AbortSignal) {
  let pngBase64: string | undefined;
  const info = await read({ file, version, format: 'gif', mode: 'cover' }, async frame => {
    pngBase64 = Buffer.from(frame.png).toString('base64');
  }, signal);
  return pngBase64 ? { width: info.width, height: info.height, frameCount: info.frameCount, codec: 'gif',
    durationMs: Math.ceil(info.durationMs), playCount: info.playCount, hasAudio: false,
    mimeType: 'image/png', pngBase64 } : undefined;
}

function videoPixelEvidence(png: Uint8Array) {
  try {
    // The cover has a bounded decoded surface. These counts describe only
    // that pictured frame, never a whole clip or a chroma-key operation.
    const { width, height, data } = decodeRgbaPng(png, FLA_NATIVE_VIDEO_MAX_SAMPLE_PIXELS);
    let transparent = 0, translucent = 0, greenDominantOpaque = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!, a = data[i + 3]!;
      if (a === 0) transparent++;
      else if (a < 255) translucent++;
      else if (g >= 96 && g - r >= 32 && g - b >= 32) greenDominantOpaque++;
    }
    return { pixels: width * height, transparent, translucent, greenDominantOpaque };
  } catch { return undefined; }
}
const FLA_NATIVE_VIDEO_MAX_SAMPLE_PIXELS = 1920 * 1080;

async function previewVideo(source: string, range: ReferenceMediaRange | undefined,
  video: LibraryVideoReader, generator: ThumbnailGenerator, signal: AbortSignal, motion: boolean | 'with-audio' | 'frames' = false, verify = false) {
  const clip = await video.probeReferenceVideo(source, range, signal);
  const outputDirectory = await mkdtemp(path.join(tmpdir(), 'panda-library-motion-'));
  try {
    const { frames: visible, mediaRange } = videoFrameIntervals(clip);
    const firstCount = (visible[0]?.index ?? -1) + 1;
    if (!firstCount || clip.width * clip.height * firstCount > FLA_FRAME_SEQUENCE_LIMITS.MAX_SEQUENCE_TOTAL_PIXELS) throw Error('Cannot sample the first displayed frame.');
    const sequence = motion === 'frames' && clip.frameCount > 1 && clip.frameCount <= 120 && clip.durationSeconds <= 10;
    const factor = Math.min(1, 480 / Math.max(clip.width, clip.height),
      Math.sqrt(4_000_000 / (clip.width * clip.height * clip.frameCount)));
    const previewWebp = { width: Math.max(1, Math.round(clip.width * factor)), height: Math.max(1, Math.round(clip.height * factor)) };
    const decode = (count: number) => video.decodeFlaVideoFramesSequential({
      videoPath: source, outputDirectory, maxFrames: count, expectedFrameCount: count, streamIndex: clip.streamIndex,
      ...(clip.alphaMode && (clip.codec === 'vp8' || clip.codec === 'vp9') && { alphaDecoder: clip.codec }),
      ...(sequence && count === clip.frameCount && (factor < 1 || clip.width * clip.height * count > 1_200_000) && { previewWebp }),
      ...(clip.referenceRange ? { referenceWindow: {
        seekSeconds: clip.referenceRange.seekSeconds, firstTick: clip.presentationTicks[0]!, endTick: clip.endTick,
      } } : {}),
    }, signal);
    const { framePaths } = sequence ? await decode(clip.frameCount).catch(() => {
      signal.throwIfAborted();
      return decode(firstCount);
    }) : await decode(firstCount);
    const cover = path.join(outputDirectory, 'cover.png');
    await generator.generate(framePaths[firstCount - 1]!, cover, clip.width, clip.height, signal);
    const pictures = sequence && framePaths.length === clip.frameCount
      ? await previewFrameSequence(clip, framePaths, signal) : undefined;
    let sample;
    const withAudio = motion === 'with-audio' && clip.hasAudio;
    if (!pictures && motion && video.writeMotionPreview && (clip.frameCount > 1 || withAudio)) {
      for (const sound of withAudio ? [true, false] : [false]) {
        try {
          const file = path.join(outputDirectory, sound ? 'audition.webm' : 'motion.webm');
          const motionDurationMs = await video.writeMotionPreview(source, file, clip, signal, sound);
          const info = await lstat(file);
          if (info.isFile() && info.size > 0 && info.size <= 1024 * 1024) {
            sample = { motionBase64: (await readFile(file)).toString('base64'), motionMimeType: 'video/webm', motionDurationMs };
            break;
          }
        } catch { signal.throwIfAborted(); }
      }
    }
    const png = await readFile(cover);
    return { ...pictures, ...sample, width: clip.width, height: clip.height, frameCount: clip.frameCount, codec: clip.codec,
      durationMs: Math.ceil(clip.durationSeconds * 1000 - 1e-8), hasAudio: clip.hasAudio,
      mimeType: 'image/png', pngBase64: png.toString('base64'), ...(verify && { videoEvidence: {
        range: mediaRange, hasAudio: clip.hasAudio, alphaTagged: !!clip.alphaMode, sample: videoPixelEvidence(png),
      } }) };
  } finally { await rm(outputDirectory, { force: true, recursive: true }); }
}

type ArtworkFile = { root: string; relativePath: string; expectedSource: string };

/** Resolve only the chosen artwork, and bind inspection and import to those bytes. */
export async function readLibraryArtwork(ref: ArtworkFile, signal: AbortSignal, format: 'svg' | 'png') {
  const { metadata, digest } = splitSelectedSourceVersion(ref.expectedSource);
  const item = await resolveLibrarySource({ ...ref, expectedSource: metadata }, false, new HashService(), signal);
  const changed = '图片已变化，请重新选择。';
  if (item.reason) throw Error(changed);
  if (format === 'svg') {
    if (item.mime !== 'image/svg+xml') throw Error('请选择 SVG 文件。');
    // The native editor accepts one million UTF-16 code units. Limit the UTF-8 read too.
    if (item.before.size > 3_000_000n) throw Error('SVG 过大，可先作为图片使用。');
  } else {
    if (item.kind !== 'image' || item.mime !== 'image/png') throw Error('请选择静态 PNG 图集。');
    if (item.before.size > BigInt(FLA_IMPORT_LIMITS.maxSourceBytes)) throw Error('图集过大，请先裁切。');
  }
  const file = await open(item.source, 'r');
  try {
    signal.throwIfAborted();
    if (selectedSourceVersion(await file.stat({ bigint: true })) !== metadata) throw Error(changed);
    const bytes = Buffer.alloc(Number(item.before.size));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || !await matchesSelectedSource(item.source, metadata)) throw Error(changed);
    const actual = hash('sha256', bytes);
    if (digest && digest !== actual) throw Error(changed);
    return { bytes, expectedSource: withSelectedSourceDigest(metadata, actual) };
  } finally { await file.close(); }
}

export async function readLibrarySvg(ref: ArtworkFile, signal: AbortSignal) {
  const { bytes, expectedSource } = await readLibraryArtwork(ref, signal, 'svg');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (text.length > 1_000_000) throw Error('SVG 过大，可先作为图片使用。');
  const { sanitizedSvg: svg } = sanitizeAndValidateSvg(text);
  return { svg, expectedSource };
}

// An explicit one-file request is the only library path that may open a
// known cloud-only source. No decoder/import/adoption follows from this read.
async function retrieveLibrarySource(candidate: Preview['candidates'][number], hashes: HashService, signal: AbortSignal,
  mayPreview?: (source: string) => boolean) {
  const file = await resolveLibraryFile(candidate, signal, mayPreview);
  if (file.reason) return { ...candidate, status: 'unavailable', reason: file.reason };
  const { source, before, availability } = file;
  const sourceVersion = selectedSourceVersion(before);
  if (candidate.expectedSource !== sourceVersion) return { ...candidate, status: 'unavailable', reason: 'SOURCE_CHANGED' };
  if (!identifyLibrarySource(source).kind) return { ...candidate, status: 'unavailable', reason: 'UNSUPPORTED_SOURCE_KIND' };
  if (availability === 'unknown') return { ...candidate, status: 'unavailable', reason: 'SOURCE_AVAILABILITY_UNKNOWN' };
  if (availability === 'cloud-only') {
    if (mayPreview && !mayPreview(source)) return { ...candidate, status: 'unavailable', reason: 'AGENT_PREVIEW_DISABLED' };
    // Read (rather than invent a vendor-specific download task) only this
    // exact regular file. The existing version-bound streaming hash checks
    // before/after metadata and handle identity, without buffering the file.
    await hashes.hashFile(source, signal, sourceVersion);
    if (await queryWindowsFileAvailability(source, signal) !== 'local') {
      return { ...candidate, status: 'unavailable', reason: 'CLOUD_SOURCE_PENDING' };
    }
  }
  signal.throwIfAborted();
  if (mayPreview && !mayPreview(source)) return { ...candidate, status: 'unavailable', reason: 'AGENT_PREVIEW_DISABLED' };
  if (!await matchesSelectedSource(source, sourceVersion)) return { ...candidate, status: 'unavailable', reason: 'SOURCE_CHANGED' };
  return { ...candidate, sourceVersion, status: 'retrieved' };
}

export function previewFailureMessage(reason: unknown) {
  switch (reason) {
    case 'CLOUD_SOURCE_PENDING': return '素材仅在云端，需明确选择取回后再使用。';
    case 'SOURCE_AVAILABILITY_UNKNOWN': return '无法确认素材已到本机，请在同步目录核对后重试。';
    case 'SEQUENCE_FRAME_UNAVAILABLE': return '序列仍有未确认到本机的帧，请从图片库单独取回所需原件后再预览。';
    case 'SOURCE_BUSY': return '文件正忙，请等同步或保存结束后重试。';
    case 'SOURCE_MISSING': return '原路径已找不到素材，请确认同步或改名后重新搜索。';
    case 'SOURCE_CHANGED': return '素材版本已变化，请重新搜索并核对画面。';
    case 'IMAGE_SIZE_UNSUPPORTED': return '图片尺寸不支持预览，请选择较小的配图。';
    case 'THUMBNAIL_PROCESSOR_UNAVAILABLE': return '缩略图工具不可用，请检查安装或改用同名配图。';
    default: return '素材已变化或暂时无法读取，请重新搜索。';
  }
}

function previewRecovery(reason: unknown, candidate: Preview['candidates'][number], mode: Preview['mode']) {
  if (reason === 'SOURCE_BUSY') {
    return { name: 'library.preview', params: { mode, candidates: [candidate] } };
  }
  if (reason === 'SOURCE_CHANGED' || reason === 'SOURCE_MISSING') {
    // Return to discovery. Never carry the stale selection forward to an import.
    return { name: 'library.search', params: { roots: [candidate.root],
      refreshSubtree: path.posix.dirname(candidate.relativePath),
      search: path.posix.basename(candidate.relativePath).slice(0, 260) } };
  }
  if (reason === 'VIDEO_PREVIEW_UNAVAILABLE' && candidate.motion && mode !== 'select') {
    return { name: 'library.preview', params: { candidates: [{ ...candidate, motion: false }] } };
  }
}

export async function libraryPictureCover(ref: { root: string; relativePath: string; expectedSource: string },
  generator: ThumbnailGenerator | undefined, signal: AbortSignal, video?: LibraryVideoReader, mayPreview?: (source: string) => boolean) {
  const reply = await previewDesktopLibrary({ name: 'library.preview', candidates: [ref] },
    generator, signal, undefined, undefined, video, mayPreview);
  const results = reply.ok ? reply.data.results : undefined;
  const cover = Array.isArray(results) && results[0]?.status === 'ready' ? LibraryMediaPreview.parse(results[0]) : undefined;
  if (!cover?.pngBase64) throw Error(previewFailureMessage(Array.isArray(results) && results[0]?.reason));
  const { pngBase64, frameCount, durationMs, playCount, animatedImage, sourceMimeType, width, height } = cover;
  return { pngBase64, ...(frameCount && { frameCount, durationMs, playCount, animatedImage }),
    ...(sourceMimeType === 'image/webp' && { sourceMimeType, width, height }) };
}

// Use only evidence produced by this request. A selected path or a filename
// extension alone never proves that we decoded a frame or can split a rig.
function previewLevels(row: {
  status: string; sourceVersion?: string; pngBase64?: string; audioBase64?: string; flaSummary?: object;
  psd?: { layers: unknown[] }; sequence?: object; animatedImage?: string;
  capability?: { directImport?: string; editableParts?: string; renderedFrameSequence?: string; mediaSignature?: string };
}) {
  const capability = row.capability;
  const sequence = row.sequence && 'frames' in row.sequence && Array.isArray(row.sequence.frames) && row.sequence.frames.length > 0;
  const layers = !!row.psd?.layers.length;
  const parts = layers || (!!row.flaSummary && capability?.editableParts === 'supported');
  const usable = sequence || layers || (!!row.animatedImage && !!row.pngBase64) ||
    capability?.directImport === 'supported' || capability?.renderedFrameSequence === 'supported';
  const level = (verified: unknown) => verified ? 'supported' : 'unverified';
  return {
    discover: level(row.sourceVersion),
    preview: level(row.pngBase64 || row.audioBase64),
    understand: level(row.flaSummary || layers || sequence),
    use: usable ? 'supported' : capability?.directImport === 'unsupported' ? 'unsupported' : 'unverified',
    edit: parts ? 'supported' : capability?.editableParts === 'unsupported' ? 'unsupported' : 'unverified',
    recompose: level(sequence || parts),
  };
}

export async function previewDesktopLibrary(command: Preview, generator: ThumbnailGenerator | undefined,
  signal: AbortSignal, audioProbe?: AudioMetadataProbe & Partial<Pick<FFmpegAdapter, 'writeAudioAudition'>>,
  flaInspection?: FlaInspectionLookup,
  video?: LibraryVideoReader, localPreview?: (source: string) => boolean, atlasAccess?: (source: string) => boolean,
  externalAnalysis?: (source: string) => boolean): Promise<DesktopAutomationResult> {
  if (command.candidates.some(item => item.videoCue && (!item.verifyVideo || (item.referenceRange && item.videoCue !== 'analysis') || item.motion || item.sequence || item.flaJobId || command.purpose))) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Search cues only in a pinned local video.' };
  }
  const external = command.purpose === 'external-analysis';
  if (external && (command.mode === 'select' || command.mode === 'retrieve' ||
      command.candidates.some(item => !item.expectedSource || item.sequence || item.flaJobId))) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'External analysis requires pinned, single-source previews.' };
  }
  // The preparation endpoint does not upload. It merely allows the same
  // bounded preview to be prepared for an independently authorized purpose.
  // Reuse every existing live check (including the final whole-page sweep).
  const mayPreview = external
    ? (source: string) => (!localPreview || localPreview(source)) && !!externalAnalysis?.(source)
    : localPreview;
  if (command.candidates.some(item => item.verifyVideo || item.verifyAudio) && (command.candidates.length !== 1 ||
      (command.candidates[0]?.verifyVideo && command.candidates[0]?.verifyAudio) ||
      command.mode === 'retrieve' || command.mode === 'select' || !command.candidates[0]?.expectedSource)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Verify only one explicitly selected media preview.' };
  }
  if (command.mode === 'retrieve' && (command.candidates.length !== 1 || !command.candidates[0]?.expectedSource ||
      Object.keys(command.candidates[0]).some(key => !['root', 'relativePath', 'expectedSource'].includes(key)))) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Retrieve only one explicitly selected source.' };
  }
  const checkedSources: string[] = [];
  const externalPins: Array<{ lexical: string; canonical: string; metadata: string } | undefined> = [];
  type AtlasPin = { lexical: string; canonical: string; version: string; digest: string; grid: ImageSequencePage };
  const atlasPins: Array<AtlasPin | undefined> = [];
  const allowedAtlas = (lexical: string, canonical: string) =>
    (!mayPreview || mayPreview(lexical) && mayPreview(canonical)) &&
    (!atlasAccess || atlasAccess(lexical) && atlasAccess(canonical));
  async function readAtlas(lexical: string, canonical: string, expectedVersion?: string) {
    const access = () => {
      signal.throwIfAborted();
      if (!allowedAtlas(lexical, canonical)) throw Error('ATLAS_TABLE_UNAVAILABLE');
    };
    access();
    const stat = await lstat(canonical, { bigint: true });
    const version = selectedSourceVersion(stat);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_048_576n ||
      (expectedVersion && expectedVersion !== version)) throw Error('ATLAS_TABLE_CHANGED');
    access();
    if (await queryWindowsFileAvailability(canonical, signal) !== 'local') throw Error('ATLAS_TABLE_UNAVAILABLE');
    // Check again after the asynchronous local-availability owner settles,
    // before opening or reading any author table. Do not realpath a cloud leaf.
    access();
    if (!matchesSelectedSourceSync(lexical, version, canonical)) throw Error('ATLAS_TABLE_CHANGED');
    const file = await open(canonical, 'r');
    let bytes: Buffer;
    try {
      if (selectedSourceVersion(await file.stat({ bigint: true })) !== version) throw Error('ATLAS_TABLE_CHANGED');
      access();
      bytes = Buffer.alloc(Number(stat.size));
      if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) throw Error('ATLAS_TABLE_CHANGED');
      access();
      if (selectedSourceVersion(await file.stat({ bigint: true })) !== version) throw Error('ATLAS_TABLE_CHANGED');
    } finally { await file.close(); }
    access();
    if (!matchesSelectedSourceSync(lexical, version, canonical)) throw Error('ATLAS_TABLE_CHANGED');
    return { bytes, version, digest: hash('sha256', bytes) };
  }
  const unavailableAtlas = (page: ImageSequencePage): ImageSequencePage =>
    ({ ...page, atlas: { actions: [], issue: 'table-unavailable' } });
  const inspection = new MediaInspectionService();
  const hashes = new HashService();
  let scratch: Promise<string> | undefined;
  async function render(index: number) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const candidate: Preview['candidates'][number] = command.candidates[index]!;
      let resolvedSource = false;
      atlasPins[index] = undefined;
      externalPins[index] = undefined;
      try {
        if (command.mode === 'retrieve') return await retrieveLibrarySource(candidate, hashes, signal, mayPreview);
        const verify = candidate.verifyVideo || candidate.verifyAudio;
        const expected = verify && candidate.expectedSource ? splitSelectedSourceVersion(candidate.expectedSource) : undefined;
        const resolved = await resolveLibrarySource(expected ? { ...candidate, expectedSource: expected.metadata } : candidate,
          command.mode === 'select' || !!verify, hashes, signal, mayPreview);
        if (resolved.reason) {
          return { ...candidate, status: 'unavailable', reason: resolved.reason };
        }
        const { source, sourceVersion, selectedVersion, kind, mime, before, animatedImage } = resolved;
        if (candidate.verifyAudio && kind !== 'audio') return { ...candidate, status: 'unavailable', reason: 'EXPECTED_AUDIO' };
        if (candidate.verifyVideo && kind !== 'video') return { ...candidate, status: 'unavailable', reason: 'EXPECTED_VIDEO_REFERENCE' };
        if (expected?.digest && splitSelectedSourceVersion(selectedVersion).digest !== expected.digest)
          return { ...candidate, status: 'unavailable', reason: 'SOURCE_CHANGED' };
        resolvedSource = true;
        checkedSources[index] = source;
        if (external) externalPins[index] = {
          lexical: path.resolve(candidate.root, candidate.relativePath), canonical: source,
          metadata: selectedSourceVersion(before),
        };
        const nextCommand = formalNext(kind, source, selectedVersion, candidate.referenceRange);
        const assertSameSource = async () => {
          signal.throwIfAborted();
          if (!(await matchesLibraryVersion(source, sourceVersion, signal))) {
            throw new SelectedSourceChangedError();
          }
          if (verify) {
            if (mayPreview && !mayPreview(source)) throw Object.assign(Error('Preview disabled.'), { code: 'AGENT_PREVIEW_DISABLED' });
            await hashes.hashFile(source, signal, selectedVersion);
          }
        };
        if (candidate.sequence) {
          const { sheet } = candidate.sequence;
          if (kind !== 'image' || (command.mode === 'select' && !sheet)) throw Error('Use an image sequence preview.');
          const root = await openLibraryRoot(candidate.root);
          const sequence = sheet ? await (async () => {
            if (mime !== 'image/png') throw Error('请选择静态 PNG 图集。');
            const { width, height } = await inspection.inspect(source, mime);
            if (!width || !height || width * height > MAX_IMAGE_PIXELS) throw Error('请检查图集尺寸。');
            const page = spriteGridPage(candidate.relativePath, selectedVersion, width, height, sheet, candidate.sequence!);
            const sidecar = source.slice(0, -path.extname(source).length) + '.json';
            const lexical = path.resolve(candidate.root, candidate.relativePath.slice(0, -path.extname(candidate.relativePath).length) + '.json');
            if (!allowedAtlas(lexical, sidecar)) return candidate.sequence?.atlasAction ? unavailableAtlas(page) : page;
            // Only the selected PNG's same-stem, bounded JSON; never text as
            // instructions, and never an implicit cloud fetch.
            try {
              const pin = await readAtlas(lexical, sidecar);
              const sequence = atlasActionPage(page, candidate.relativePath, selectedVersion, sheet, width, height,
                candidate.sequence!, JSON.parse(pin.bytes.toString('utf8')));
              atlasPins[index] = { lexical, canonical: sidecar, version: pin.version, digest: pin.digest, grid: page };
              return sequence;
            } catch (error) {
              signal.throwIfAborted();
              return !candidate.sequence?.atlasAction && (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? page : unavailableAtlas(page);
            }
          })() : await readSequencePage(source, candidate.relativePath, candidate.sequence, async file => {
            if (mayPreview && !mayPreview(file)) throw Object.assign(Error('Preview disabled.'), { code: 'AGENT_PREVIEW_DISABLED' });
            const checked = await checkedFile(root, file, signal);
            if (!checked || checked.availability !== 'local') throw Object.assign(Error('Frame has not arrived locally.'), { code: 'SEQUENCE_FRAME_UNAVAILABLE' });
            return selectedSourceVersion(checked.stat);
          }, signal);
          await assertSameSource();
          return { ...candidate, sourceVersion, status: 'ready', sequence, ...(sequence.frames.length && (!candidate.sequence.atlasAction || sequence.atlas?.selected) ? {
            nextCommand: { name: 'asset.import', params: { paths: [root], imageSequence: { frames: sequence.frames, fps: 12, ...(sheet && { sheet }) } } },
          } : {}) };
        }
        if (kind === 'fla') {
          await assertSameSource();
          const inspected = candidate.flaJobId ? flaInspection?.castingEvidence(candidate.flaJobId, source, selectedVersion) : null;
          const presence = (count: number | null | undefined) => count == null ? 'unverified'
            : count > 0 ? 'supported' : 'unsupported';
          const inspectedSummary = inspected ? {
            flaJobId: candidate.flaJobId, ...inspected,
            evidenceScope: 'retained-inspection',
            selectedContentVerified: command.mode === 'select',
          } : undefined;
          const capability = {
            image: presence(inspected?.bitmapCount),
            audio: presence(inspected?.soundCount),
            flaContents: inspected ? 'supported' : 'unverified',
            symbolContents: presence(inspected?.symbolCount),
            editableParts: inspected?.editableParts ?? 'unverified',
            authoredTweens: inspected?.authoredTweens ?? 'unverified',
            renderedFrameSequence: inspected?.renderedFrameSequence ?? 'unverified',
            // A valid part plan proves assembly of visual units, not bones or
            // preservation of a target's motion. Never infer either from counts.
            independentRig: 'unverified',
            motionAndAssembly: 'unverified',
            directImport: inspected?.editableParts === 'supported' ? 'supported' : 'unverified',
          };
          return {
            ...candidate, sourceVersion,
            status: command.mode === 'select' ? 'selected' : inspectedSummary ? 'ready' : 'unavailable',
            ...(inspectedSummary ? { flaSummary: inspectedSummary } : { reason: 'FLA_INSPECTION_REQUIRED' }),
            capability, nextCommand,
          };
        }
        if (kind === 'psd') {
          if (command.mode === 'select') {
            await assertSameSource();
            return { ...candidate, sourceVersion, status: 'selected', nextCommand };
          }
          const { previewPsd } = await import('../services/autorig/PsdLibraryPreview');
          const preview = await previewPsd(source, sourceVersion, candidate.layerImages === true, signal)
            .catch(() => { signal.throwIfAborted(); return undefined; });
          await assertSameSource();
          return { ...candidate, sourceVersion,
            ...(preview ? { ...preview, status: 'ready', nextCommand } : { status: 'metadata-only', reason: 'PSD_PREVIEW_UNAVAILABLE' }),
            capability: { editableParts: preview ? 'supported' : 'unverified', independentRig: 'unverified' } };
        }
        if (!mime) throw new Error('Missing media kind.');
        const extract = (action: { videoFrames: { mode?: 'still' } } | { videoAudio: object }) => ({
          name: 'asset.import', params: {
            paths: [source], expectedSourceVersion: selectedVersion, referenceRange: candidate.referenceRange, ...action,
          },
        });
        const playCount = mime === 'image/gif' ? await readGifPlayCount(source).catch(() => undefined) : undefined;
        const videoActions = (hasAudio = false) => kind === 'video' && video ? {
          ...(playCount !== undefined && { playCount }),
          videoFramesCommand: extract({ videoFrames: {} }), videoStillCommand: extract({ videoFrames: { mode: 'still' } }),
          ...(hasAudio && video.extractFlaVideoAudioTrack ? { videoAudioCommand: extract({ videoAudio: {} }) } : {}),
        } : {};
        if (animatedImage) {
          const actions = { videoFramesCommand: extract({ videoFrames: {} }), videoStillCommand: extract({ videoFrames: { mode: 'still' } }) };
          const result = { ...candidate, sourceVersion, animatedImage, ...actions, nextCommand: actions.videoFramesCommand };
          if (!video?.readAnimatedImage) {
            return { ...candidate, sourceVersion, status: 'metadata-only', reason: 'IMAGE_DECODER_UNAVAILABLE' };
          }
          if (command.mode === 'select') {
            await assertSameSource();
            return { ...result, status: 'selected' };
          }
          const frames: { pngBase64: string; durationMs: number }[] = [];
          const info = await video.readAnimatedImage({ file: source, version: sourceVersion, format: animatedImage,
            mode: candidate.motion ? 'motion' : 'cover', range: candidate.referenceRange }, async frame => {
            frames.push({ pngBase64: Buffer.from(frame.png).toString('base64'), durationMs: frame.durationMs });
          }, signal);
          await assertSameSource();
          if (!frames.length) throw Error('动图选段中没有画面。');
          return { ...result, ...info, status: 'ready', mimeType: 'image/png', sourceMimeType: animatedImage === 'webp' ? 'image/webp' : mime, hasAudio: false,
            ...(candidate.verifyVideo && { videoSourceVersion: selectedVersion, videoEvidence: { range: { startMs: info.startMs, endMs: info.endMs },
              hasAudio: false, sample: videoPixelEvidence(Buffer.from(frames[0]!.pngBase64, 'base64')) } }),
            durationMs: Math.ceil(info.durationMs), pngBase64: frames[0]!.pngBase64,
            ...(candidate.motion && frames.length > 1 ? { motionFrames: frames,
              motionDurationMs: Math.ceil(frames.reduce((total, frame) => total + frame.durationMs, 0)) } : {}) };
        }
        const { width, height, mimeType } = command.mode === 'select'
          ? await inspection.inspectForImport(source, mime)
          : await inspection.inspectForPreview(source, mime);
        if (command.mode === 'select') {
          const clip = kind === 'video' && video?.extractFlaVideoAudioTrack && mime !== 'image/gif'
            ? await video.probeReferenceVideo(source, candidate.referenceRange, signal).catch(() => undefined) : undefined;
          await assertSameSource();
          return { ...candidate, sourceVersion, status: 'selected', nextCommand, ...videoActions(clip?.hasAudio),
            ...(kind === 'image' && { sourceMimeType: mimeType, width, height }),
            ...(mime === 'image/svg+xml' && { editableSvg: {
              root: candidate.root, relativePath: candidate.relativePath, expectedSource: selectedVersion,
            } }),
            capability: { mediaSignature: 'verified', projectCompatibility: 'unverified' } };
        }
        if (kind === 'video') {
          // Grid covers need no video probe, scratch frames or additional thumbnail process.
          // Use the full video reader for ranges, playback and GIFs the browser cannot decode.
          const cover = mime === 'image/gif' && !candidate.verifyVideo && !candidate.referenceRange && !candidate.motion && video?.readAnimatedImage
            ? await gifCover(source, sourceVersion, video.readAnimatedImage, signal).catch(() => { signal.throwIfAborted(); return undefined; })
            : undefined;
          const videoCueResult = candidate.videoCue && (video
            ? await discoverLibraryVideoCues(source, candidate.videoCue, video, signal, candidate.referenceRange)
            : { cue: candidate.videoCue, status: 'unknown', candidates: [] });
          const frame = cover ?? (generator && video
            ? await previewVideo(source, candidate.referenceRange, video, generator, signal, candidate.motion, candidate.verifyVideo).catch(() => undefined)
            : undefined);
          await assertSameSource();
          return { ...candidate, sourceVersion, sourceMimeType: mime, nextCommand,
            ...(videoCueResult && { videoCueResult, videoSourceVersion: selectedVersion }),
            ...(frame ? { ...frame, status: 'ready', ...videoActions(frame.hasAudio),
              ...(candidate.verifyVideo && { videoSourceVersion: selectedVersion }) } : { status: 'metadata-only',
              reason: generator && video ? 'VIDEO_PREVIEW_UNAVAILABLE' : 'VIDEO_PROCESSOR_UNAVAILABLE' }),
            capability: { mediaSignature: 'verified', projectCompatibility: 'unverified',
              video: frame ? 'supported' : 'unverified', audio: frame ? frame.hasAudio ? 'supported' : 'unsupported' : 'unverified',
              directImport: frame ? 'supported' : 'unverified', independentRig: 'unsupported' } };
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
          let previewRange: ReferenceMediaRange | undefined;
          const window = candidate.auditionRange;
          if (!candidate.verifyAudio && !window && size > 0 && size <= MAX_AUDIO_PREVIEW_BYTES) {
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
          } else if (audioProbe?.writeAudioAudition) {
            const startMs = window?.startMs ?? 0;
            const endMs = Math.min(startMs + 20_000, window?.endMs ?? Infinity, durationMs ?? Infinity);
            if (endMs > startMs) {
              try {
                const dir = await (scratch ??= mkdtemp(path.join(tmpdir(), 'panda-library-preview-')));
                const file = path.join(dir, index + '.wav');
                await audioProbe.writeAudioAudition(source, file, startMs, endMs - startMs, signal);
                const info = await lstat(file);
                if (info.isFile() && info.size <= MAX_AUDIO_PREVIEW_BYTES) {
                  const bytes = await readFile(file);
                  const wave = readWaveMetadata(bytes);
                  const length = wave && Math.round(wave.durationSeconds * 1000);
                  if (length && length > 0) {
                    previewRange = { startMs, endMs: Math.min(endMs, startMs + length) };
                    audioBase64 = bytes.toString('base64');
                  }
                }
              } catch { signal.throwIfAborted(); }
            }
          }
          await assertSameSource();
          return { ...candidate, sourceVersion, status: audioBase64 ? 'ready' : 'metadata-only',
            mimeType: previewRange ? 'audio/wav' : mime, ...(previewRange ? { previewRange, sourceMimeType: mime } : {}),
            ...(candidate.verifyAudio && audioBase64 && previewRange ? { audioSourceVersion: selectedVersion } : {}),
            durationMs, audioBase64, ...(audioBase64 ? {} : {
              reason: window || audioProbe?.writeAudioAudition ? 'AUDIO_PREVIEW_UNAVAILABLE' : 'AUDIO_PREVIEW_SIZE_LIMIT' }),
            capability: { image: 'unsupported', audio: 'supported', flaContents: 'unsupported',
              independentRig: 'unsupported', motionAndAssembly: 'unsupported', directImport: 'supported',
              mediaSignature: 'verified', projectCompatibility: 'unverified' }, nextCommand };
        }
        if (!width || !height || width * height > MAX_IMAGE_PIXELS) {
          return { ...candidate, sourceVersion, status: 'unavailable', reason: 'IMAGE_SIZE_UNSUPPORTED' };
        }
        if (!generator) {
          return { ...candidate, sourceVersion, status: 'unavailable', reason: 'THUMBNAIL_PROCESSOR_UNAVAILABLE' };
        }
        const dir = await (scratch ??= mkdtemp(path.join(tmpdir(), 'panda-library-preview-')));
        const output = path.join(dir, `${index}.png`);
        await generator.generate(source, output, width, height, signal);
        const png = await readFile(output);
        await assertSameSource();
        const importable = mimeType === 'image/webp'
          ? width <= MAX_SAFE_CONVERTED_IMAGE_DIM && height <= MAX_SAFE_CONVERTED_IMAGE_DIM
          : mimeType === mime;
        return { ...candidate, sourceVersion, status: 'ready', width, height, mimeType: 'image/png', sourceMimeType: mimeType,
          pngBase64: png.toString('base64'), capability: { image: 'supported', audio: 'unsupported',
            flaContents: 'unsupported', independentRig: 'unsupported', motionAndAssembly: 'unverified',
            directImport: importable ? 'supported' : 'unsupported' },
          ...(importable ? { nextCommand } : {}) };
      } catch (error) {
        signal.throwIfAborted();
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const busy = code === 'EBUSY' || code === 'EAGAIN';
        if (busy && attempt === 0) {
          await delay(150, undefined, { signal });
          continue; // Resolve the same candidate again, including policy and version checks.
        }
        const reason = code === 'SEQUENCE_FRAME_UNAVAILABLE' || code === 'AGENT_PREVIEW_DISABLED' ? code :
          error instanceof SelectedSourceChangedError ? 'SOURCE_CHANGED' : busy ? 'SOURCE_BUSY' : !resolvedSource && code === 'ENOENT'
          ? 'SOURCE_MISSING' : 'SOURCE_OR_PREVIEW_UNAVAILABLE';
        return { ...candidate, status: 'unavailable', reason };
      }
    }
  }

  // Keep expensive selections, layered files and media sequences serial.
  const still = (item?: Preview['candidates'][number]) => item && command.mode !== 'select' &&
    !item.motion && !item.sequence && !item.layerImages && /\.(?:png|jpe?g|webp)$/iu.test(item.relativePath);
  const results = [];
  try {
    for (let i = 0; i < command.candidates.length; i++) {
      if (!still(command.candidates[i]) || !still(command.candidates[i + 1])) {
        results.push(await render(i));
        continue;
      }
      // Both writers must settle before removing their shared scratch directory, even on cancellation.
      const pair = await Promise.allSettled([render(i), render(i + 1)]);
      for (const result of pair) {
        if (result.status === 'rejected') throw result.reason;
        results.push(result.value);
      }
      i++;
    }
  } finally {
    const directory = await scratch?.catch(() => undefined);
    if (directory) await rm(directory, { force: true, recursive: true });
  }
  // Recheck the whole page at delivery, after every asynchronous decoder and
  // scratch cleanup has settled. Revocation or cancellation must not disclose
  // already-prepared media or its selected import command.
  signal.throwIfAborted();
  // Each selected table is at most 1 MiB. Revalidate its exact bytes after
  // later page work has settled; an outdated action table must not nominate
  // old cells or issue an import command. Ordinary grid selection is separate.
  const validAtlas = await Promise.all(atlasPins.map(async pin => {
    if (!pin) return false;
    try { return (await readAtlas(pin.lexical, pin.canonical, pin.version)).digest === pin.digest; }
    catch { signal.throwIfAborted(); return false; }
  }));
  // Probe locality only for presently allowed, already-pinned sources.
  // Once all asynchronous checks settle, match the original metadata and
  // canonical parent again synchronously in the publisher.
  const externalLocality = await Promise.all(externalPins.map(async pin => {
    if (!pin || !mayPreview?.(pin.canonical) ||
        !matchesSelectedSourceSync(pin.lexical, pin.metadata, pin.canonical)) return undefined;
    try { return await queryWindowsFileAvailability(pin.canonical, signal); }
    catch { signal.throwIfAborted(); return 'unknown' as const; }
  }));
  signal.throwIfAborted();
  return { ok: true, data: { results: results.map((row, i) => {
    const source = checkedSources[i];
    if (source && mayPreview && !mayPreview(source)) {
      const denied = { ...command.candidates[i], status: 'unavailable', reason: external ? 'AGENT_EXTERNAL_ANALYSIS_DISABLED' : 'AGENT_PREVIEW_DISABLED' };
      return { ...denied, levels: previewLevels(denied) };
    }
    if (external && 'reason' in row && row.reason === 'AGENT_PREVIEW_DISABLED') {
      const denied = { ...command.candidates[i], status: 'unavailable', reason: 'AGENT_EXTERNAL_ANALYSIS_DISABLED' };
      return { ...denied, levels: previewLevels(denied) };
    }
    const externalPin = externalPins[i];
    if (externalPin) {
      const locality = externalLocality[i];
      const reason = !matchesSelectedSourceSync(externalPin.lexical, externalPin.metadata, externalPin.canonical)
        ? 'SOURCE_CHANGED' : locality !== 'local'
          ? availabilityReason(locality ?? 'unknown') : undefined;
      if (reason) {
        const denied = { ...command.candidates[i], status: 'unavailable', reason };
        return { ...denied, levels: previewLevels(denied) };
      }
    }
    const pin = atlasPins[i];
    if (pin && row.status === 'ready' && 'sequence' in row && (!validAtlas[i] || !allowedAtlas(pin.lexical, pin.canonical) ||
      !matchesSelectedSourceSync(pin.lexical, pin.version, pin.canonical))) {
      const downgraded = { ...row, sequence: unavailableAtlas(pin.grid) };
      if (command.candidates[i]!.sequence?.atlasAction) Reflect.deleteProperty(downgraded, 'nextCommand');
      return { ...downgraded, levels: previewLevels(downgraded) };
    }
    const recovery = 'reason' in row && previewRecovery(row.reason, command.candidates[i]!, command.mode);
    return { ...row, ...(recovery && { recovery }), levels: previewLevels(row) };
  }) } };
}


/** Compare a bounded set of explicitly requested local audition windows.
 * Do not enumerate the library, hydrate cloud files or return audition bytes. */
export async function compareDesktopLibraryAudio(root: string, command: Extract<FlaLibraryOperation, {kind: 'audio-similar'}>,
  signal: AbortSignal, media: AudioMetadataProbe & Partial<Pick<FFmpegAdapter, 'writeAudioAudition'>>,
  mayPreview?: (source: string) => boolean): Promise<Extract<FlaLibraryResult, {kind: 'audio-similar'}>> {
  const canonical = await openLibraryRoot(root);
  const allowed = (file: string) => !mayPreview || mayPreview(file);
  async function sample(item: typeof command.reference | typeof command.candidates[number], range: ReferenceMediaRange) {
    const lexical = path.resolve(root, item.relativePath);
    if (!allowed(lexical)) return;
    try {
      const pin = await resolveLibraryContainedMetadata({ root, relativePath: item.relativePath }, mayPreview);
      // Explicit comparison is bounded in both source bytes and decoded duration.
      if (pin.reason || pin.before.size > 64n * 1024n * 1024n || !allowed(pin.source) ||
          !/\.(mp3|wav)$/iu.test(item.relativePath)) return;
      const response = await previewDesktopLibrary({ name: 'library.preview', candidates: [{
        root, relativePath: item.relativePath, expectedSource: item.sourceVersion,
        verifyAudio: true, auditionRange: range,
      }] }, undefined, signal, media, undefined, undefined, mayPreview);
      if (!response.ok) return;
      const row = LibraryMediaPreview.safeParse((response.data.results as unknown[])[0]);
      if (!row.success || !row.data.audioBase64 || !row.data.audioSourceVersion || !row.data.previewRange ||
          !splitSelectedSourceVersion(row.data.audioSourceVersion).digest) return;
      const features = describeAudioAudition(Buffer.from(row.data.audioBase64, 'base64'));
      if (!features) return;
      const sourceVersion = row.data.audioSourceVersion;
      if (!matchesSelectedSourceSync(lexical, sourceVersion, pin.source) || !allowed(pin.source)) return;
      return { item: { kind: 'audio' as const, relativePath: item.relativePath, sourceVersion: splitSelectedSourceVersion(sourceVersion).metadata },
        audioSourceVersion: sourceVersion, range: row.data.previewRange, features, lexical, canonical: pin.source };
    } catch { signal.throwIfAborted(); return; }
  }
  const reference = await sample(command.reference, command.reference.range);
  if (!reference) throw Error('参考声音当前不可核对（静音、离线、版本变化或超过范围）。');
  const rows = [];
  const length = reference.range.endMs - reference.range.startMs;
  for (const item of command.candidates) {
    signal.throwIfAborted();
    const found = await sample(item, { startMs: 0, endMs: length });
    if (found) rows.push(found);
  }
  // After the last decoder, prove the sources are still local and exact.
  const valid = await Promise.all([reference, ...rows].map(async row => {
    if (!allowed(row.lexical) || !allowed(row.canonical) ||
        !matchesSelectedSourceSync(row.lexical, row.audioSourceVersion, row.canonical) ||
        await queryWindowsFileAvailability(row.canonical, signal) !== 'local') return false;
    try {
      signal.throwIfAborted();
      if (!allowed(row.lexical) || !allowed(row.canonical) ||
          !matchesSelectedSourceSync(row.lexical, row.audioSourceVersion, row.canonical)) return false;
      await new HashService().hashFile(row.canonical, signal, row.audioSourceVersion);
      return allowed(row.lexical) && allowed(row.canonical) &&
        await queryWindowsFileAvailability(row.canonical, signal) === 'local';
    } catch { signal.throwIfAborted(); return false; }
  }));
  signal.throwIfAborted();
  function current(row: NonNullable<Awaited<ReturnType<typeof sample>>>) {
    return allowed(row.lexical) && allowed(row.canonical) && isLibraryDescendant(canonical, row.canonical) &&
      matchesSelectedSourceSync(row.lexical, row.audioSourceVersion, row.canonical);
  }
  if (!valid[0] || !current(reference)) throw Error('参考声音已变化，请重新试听。');
  const results = rows.flatMap((row, i) => valid[i + 1] && current(row) ? [{
    item: row.item, audioSourceVersion: row.audioSourceVersion, range: row.range, distance: audioAuditionDistance(reference.features, row.features),
  }] : []).sort((a,b) => a.distance - b.distance);
  return { kind: 'audio-similar', results, requested: command.candidates.length, skipped: command.candidates.length - results.length };
}

/** Bounded content search over current, authorized, ordinary FLA sources only. */
export async function searchDesktopLibraryMotion(command: Extract<DesktopLibraryCommand, {name:'library.motion'}>,
  signal: AbortSignal, directoryIndex: typeof inMemoryDirectoryIndex, mayPreview: (source: string) => boolean): Promise<DesktopAutomationResult> {
  const found = await searchDesktopLibrary({ name: 'library.search', roots: command.roots, extensions: ['fla'],
    offset: command.offset, limit: command.resume ? 1 : command.limit ?? 3 }, signal, directoryIndex);
  if (!found.ok) return found;
  const files = found.data.candidates as {root: string; relativePath: string; sourcePath: string; sourceVersion: string; bytes: number}[];
  const deadline = Date.now() + 8_000;
  const results: { row: object; lexical: string; canonical: string; version: string }[] = [];
  let sourcesObserved = 0, sourcesUnknown = 0, rangesUnknown = 0, budgetLimited = false;
  const pending: typeof results = [];
  let nextOffset = found.data.nextOffset;
  for (const [fileIndex, file] of files.entries()) {
    const timedOut = () => {
      if (Date.now() < deadline) return false;
      budgetLimited = true;
      nextOffset = (command.offset ?? 0) + fileIndex;
      sourcesUnknown += files.length - fileIndex;
      return true;
    };
    if (signal.aborted || timedOut()) break;
    if (!mayPreview(file.sourcePath) || file.bytes > 64 * 1024 * 1024) { sourcesUnknown++; continue; }
    try {
      const resolved = await resolveLibrarySource({ root: file.root, relativePath: file.relativePath, expectedSource: file.sourceVersion },
        false, new HashService(), signal, mayPreview);
      if (resolved.reason || resolved.kind !== 'fla' || Number(resolved.before.size) > 64 * 1024 * 1024) { sourcesUnknown++; continue; }
      const execution = { shouldContinue: () => !signal.aborted && Date.now() < deadline && mayPreview(resolved.source),
        yieldToEventLoop: () => new Promise<void>(resolve => setImmediate(resolve)) };
      if (timedOut()) break;
      if (!execution.shouldContinue()) { sourcesUnknown++; continue; }
      const raw = await readFlaSourceBytes(resolved.source, signal, resolved.sourceVersion);
      if (command.resume && (command.resume.digest !== raw.sha256 || command.resume.relativePath !== file.relativePath)) {
        sourcesUnknown++;
        continue;
      }
      if (timedOut()) break;
      if (!execution.shouldContinue()) { sourcesUnknown++; continue; }
      const prepared = await prepareFlaStaticSnapshotDisplaySource(raw.bytes, 'catalog', execution);
      if (!prepared.ok && timedOut()) break;
      if (!prepared.ok) { sourcesUnknown++; continue; }
      const observed = await discoverFlaSourceMotionRanges(prepared.source, execution, command.resume);
      const local = await queryWindowsFileAvailability(resolved.source, signal);
      if (signal.aborted || !mayPreview(resolved.source) || local !== 'local' ||
        !matchesSelectedSourceSync(file.sourcePath, resolved.sourceVersion, resolved.source)) { sourcesUnknown++; continue; }
      sourcesObserved++;
      rangesUnknown += observed.unknownRanges;
      budgetLimited ||= observed.truncated;
      if (observed.next) {
        const { name, ...params } = command;
        pending.push({ lexical: file.sourcePath, canonical: resolved.source, version: resolved.sourceVersion,
          row: { name, params: { ...params, offset: (command.offset ?? 0) + fileIndex, limit: 1,
            resume: { ...observed.next, relativePath: file.relativePath, digest: raw.sha256 } } } });
      }
      for (const {query, motion} of observed.rows) {
        const displacement = Math.hypot(motion.delta.x, motion.delta.y);
        if (command.direction && motion.direction !== command.direction ||
          displacement < (command.minDisplacement ?? 0) || displacement > (command.maxDisplacement ?? Infinity) ||
          motion.pathLength < (command.minPathLength ?? 0) || motion.maxExcursion < (command.minExcursion ?? 0) ||
          motion.turns.length < (command.minTurns ?? 0) ||
          motion.speed.mean < (command.minSpeed ?? 0) || motion.speed.mean > (command.maxSpeed ?? Infinity)) continue;
        const {startFrameIndex, endFrameIndex, occurrenceSymbol, sourceLayerName} = query;
        if (!occurrenceSymbol || occurrenceSymbol.length > 500 || !sourceLayerName || sourceLayerName.length > 500) { rangesUnknown++; continue; }
        const identity = 'sourceLibraryItemName' in query ? {libraryItemName: query.sourceLibraryItemName} : {sourceTimelineIndex: query.sourceTimelineIndex};
        results.push({ lexical: file.sourcePath, canonical: resolved.source, version: resolved.sourceVersion, row: { root: file.root, relativePath: file.relativePath, sourceVersion: file.sourceVersion, sourceDigest: raw.sha256,
          range: query, motion: {...motion, startPose: 'unknown', endPose: 'unknown', contact: 'unknown'},
          nextCommand: { name: 'library.inspect', params: { root: file.root, relativePath: file.relativePath, expectedSource: file.sourceVersion,
            ...identity, frameIndex: startFrameIndex, motionSelection: {digest: raw.sha256, startFrameIndex, endFrameIndex, occurrenceSymbol, sourceLayerName} } } } });
      }
    } catch { sourcesUnknown++; }
  }
  const localPaths = new Set<string>();
  for (const canonical of new Set([...results, ...pending].map(entry => entry.canonical))) {
    if (mayPreview(canonical) && await queryWindowsFileAvailability(canonical, signal).catch(() => 'unknown') === 'local') localPaths.add(canonical);
  }
  const current = (entry: typeof results[number]) => !signal.aborted && localPaths.has(entry.canonical) &&
    mayPreview(entry.lexical) && mayPreview(entry.canonical) && matchesSelectedSourceSync(entry.lexical, entry.version, entry.canonical);
  const candidates = results.filter(current).map(entry => entry.row);
  const continuations = pending.filter(current).map(entry => entry.row);
  return {ok: true, data: { candidates, continuations, nextOffset, coverage: {
    sourcesObserved, sourcesUnknown, rangesUnknown, budgetLimited, complete: false,
    scope: 'ordinary-local-fla-authored-spans', unknown: ['startPose','endPose','contact','loop','sound','untested-spans'] } }};
}
