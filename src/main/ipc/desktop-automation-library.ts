import { lstat, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { declaredMimeTypeForAssetPath } from '../../shared/asset-import-api';
import type { DesktopAutomationResult, DesktopLibraryCommand } from '../../shared/desktop-automation-api';
import { MAX_IMAGE_PIXELS } from '../services/AssetMetadataService';
import { MediaInspectionService } from '../services/MediaInspectionService';
import type { ThumbnailGenerator } from '../services/ThumbnailService';

type Search = Extract<DesktopLibraryCommand, { name: 'library.search' }>;
type Preview = Extract<DesktopLibraryCommand, { name: 'library.preview' }>;
type Diagnostic = { root: string; relativePath?: string; code: 'ROOT_UNAVAILABLE' | 'ENTRY_UNAVAILABLE' };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const fold = (value: string) => value.normalize('NFC').toLowerCase();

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
        stats = await lstat(sourcePath);
        if (!stats.isFile() || !isDescendant(root, await realpath(sourcePath))) throw new Error('Not a contained file.');
      } catch {
        report({ root, relativePath, code: 'ENTRY_UNAVAILABLE' });
        continue;
      }
      const candidate = { root, name, relativePath, sourcePath, kind, extension, bytes: stats.size, modifiedAtMs: stats.mtimeMs,
        preview: kind === 'image' ? 'on-demand' : kind === 'fla' ? 'inspect-first' : 'no-visual-preview' };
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
      const canonical = await realpath(directory);
      if (canonical !== root && !isDescendant(root, canonical)) throw new Error('Directory escapes root.');
      listing = await readdir(canonical, { withFileTypes: true });
    } catch {
      report({ root, relativePath: prefix, code: 'ENTRY_UNAVAILABLE' });
      return;
    }
    for (const entry of listing.sort((a, b) => compare(a.name, b.name))) {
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

export async function previewDesktopLibrary(command: Preview, generator: ThumbnailGenerator,
  signal: AbortSignal): Promise<DesktopAutomationResult> {
  const inspection = new MediaInspectionService();
  const results = [];
  const scratch = await mkdtemp(path.join(tmpdir(), 'panda-library-preview-'));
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
        if (!isDescendant(root, source) || !(await lstat(source)).isFile()) throw new Error('Source is not a contained file.');
        const { kind, mime } = identify(source);
        if (kind !== 'image' || !mime) {
          results.push({ ...candidate, status: 'unavailable', reason: kind === 'fla' ? 'FLA_INSPECTION_REQUIRED' : 'NO_IMAGE_PREVIEW' });
          continue;
        }
        const { width, height } = await inspection.inspect(source, mime);
        if (!width || !height || width * height > MAX_IMAGE_PIXELS) {
          results.push({ ...candidate, status: 'unavailable', reason: 'IMAGE_SIZE_UNSUPPORTED' });
          continue;
        }
        const output = path.join(scratch, `${results.length}.png`);
        await generator.generate(source, output, width, height, signal);
        const png = await readFile(output);
        results.push({ ...candidate, status: 'ready', width, height, mimeType: 'image/png', pngBase64: png.toString('base64') });
      } catch {
        signal.throwIfAborted();
        results.push({ ...candidate, status: 'unavailable', reason: 'SOURCE_OR_PREVIEW_UNAVAILABLE' });
      }
    }
    return { ok: true, data: { results } };
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}
