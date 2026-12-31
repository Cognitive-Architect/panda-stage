import { mkdtemp, readFile, rm, writeFile, readdir, stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { HashService } from '../../src/main/services/HashService';
import { AssetImportService, type AssetImportRevisionSnapshot } from '../../src/main/services/AssetImportService';
import { MediaInspectionService } from '../../src/main/services/MediaInspectionService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { FFmpegThumbnailGenerator } from '../../src/main/services/ThumbnailService';
import { resolveMediaToolPaths } from '../../src/main/services/production-resources';
import { animatedImageKind } from '../../src/main/services/animated-image-header';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { convertImageToDerivedPng } from '../../src/main/services/SafeImageConversionService';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';

// Locally encoded 64x48 solid red lossless WebP and two-frame 64x48 animation.
const still = Buffer.from('UklGRiIAAABXRUJQVlA4TBUAAAAvP8ALAAcQ9Y/+B4CE8H+9GNH/1A8A', 'base64');
const motion = Buffer.from('UklGRp4BAABXRUJQVlA4WAoAAAACAAAAPwAALwAAQU5JTQYAAAD/////AgBBTk1GCAEAAAAAAAAAAD8AAC8AAPQBAAJWUDhM7wAAAC8/wAsAmQssRPQ/eDPwAz/g/Y8TcMBtJMmRVGPBqe+/9p69+hYsGz7Pafb0Lo5BJEmNhowE5CIXCeHDsGkbSZDD4MqD/YyezpfPYGICSEpCfCECOCpEfPkjroBoYAuIS0J1o+1JazdaB5ptnB5nC6fPWc/pddZy+p11nJ5nleG9s1nm9B5iRcMv/wa4Coa/D3Flvfr3Qa6M778htLgxzow34P0c4YxID4g+EnDbtADLjKPOETetsCdkPncaMtV+8cnXA48fhQ9/BQlJgCUMCEpcicUSChLzYCAl8oMZnRrV3fowGrr1YDT1JQiulVEKAEFOTUZiAAAAAAAAEgAAPwAABgAA9AEAAFZQOExKAAAALz+AAQC5CkT0P3YR0f+A0kiSonFHCBMu4RIC6Hs00kwbKZXwG/hXBxsOIBOGWAOv/um8GkTuJxmH0VnocOUwvKB1CjYsFxGB7wc=', 'base64');

it('previews and imports the same static WebP under both names, preserving originals and rejecting invalid/animated/cross-type siblings', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'flashcut-webp-')));
  const projectRoot = path.join(dir, 'derived.pandastage');
  const signal = new AbortController().signal;
  const sources = {
    'actor.webp': still, 'actor.png': still,
    'broken.png': still.subarray(0, 16), 'unknown.png': Buffer.from('not a media file'),
    'wrong.wav': still, 'moving.png': motion, 'moving.webp': motion,
    // A plausible WebP header but a truncated RIFF chunk. Conversion must not take a partial image.
    'truncated.png': still.subarray(0, 30),
  };
  try {
    for (const [name, bytes] of Object.entries(sources)) await writeFile(path.join(dir, name), bytes);
    const generator = new FFmpegThumbnailGenerator(resolveMediaToolPaths({ isPackaged: false, resourcesPath: '' }).ffmpegPath);
    const preview = await previewDesktopLibrary({ name: 'library.preview', candidates: ['actor.webp', 'actor.png'].map(relativePath => ({ root: dir, relativePath })) }, generator, signal);
    if (!preview.ok) throw Error(preview.message);
    expect(preview.data.results).toMatchObject([
      { status: 'ready', width: 64, height: 48, sourceMimeType: 'image/webp', capability: { directImport: 'supported' }, nextCommand: { name: 'asset.import' } },
      { status: 'ready', width: 64, height: 48, sourceMimeType: 'image/webp', capability: { directImport: 'supported' }, nextCommand: { name: 'asset.import' } },
    ]);
    const selected = await previewDesktopLibrary({ name: 'library.preview', mode: 'select',
      candidates: (preview.data.results as { relativePath: string; sourceVersion: string }[]).map(({ relativePath, sourceVersion }) => ({ root: dir, relativePath, expectedSource: sourceVersion })) }, generator, signal);
    if (!selected.ok) throw Error(selected.message);
    expect(selected.data.results).toMatchObject(Array.from({ length: 2 }, () => ({ status: 'selected', sourceMimeType: 'image/webp', width: 64, height: 48,
      nextCommand: { name: 'asset.import', params: { expectedSourceVersion: expect.stringMatching(/:sha256:[0-9a-f]{64}$/u) } } })));

    const browser = createFlaSymbolBrowser(() => undefined, () => generator);
    try {
      for (const row of preview.data.results as { relativePath: string; sourceVersion: string }[]) {
        const cover = FlaLibraryResultSchema.parse(await browser.read(dir, FlaLibraryOperationSchema.parse({
          kind: 'thumbnail', relativePath: row.relativePath, sourceVersion: row.sourceVersion, large: true,
        })));
        expect(cover).toMatchObject({ kind: 'thumbnail', sourceMimeType: 'image/webp', width: 64, height: 48 });
      }
    } finally { browser.close(); }
    const video = await previewDesktopLibrary({ name: 'library.preview', candidates: [{ root: dir, relativePath: 'moving.png' }] }, generator, signal);
    if (!video.ok) throw Error(video.message);
    expect(video.data.results).toMatchObject([{ status: 'metadata-only', reason: 'IMAGE_DECODER_UNAVAILABLE' }]);
    expect(video.data).not.toHaveProperty('results.0.nextCommand');
    const wrongPinOutput = path.join(dir, 'not-an-import.png');
    await expect(convertImageToDerivedPng(path.join(dir, 'actor.png'), 'webp', wrongPinOutput, '0'.repeat(64))).rejects.toThrow('selected source changed');
    await expect(stat(wrongPinOutput)).rejects.toMatchObject({ code: 'ENOENT' });

    let snapshot: AssetImportRevisionSnapshot;
    const projects = new ProjectService({ onProjectSaved: (_root, project, revision) => {
      if (revision !== undefined) snapshot = { project, revision };
    } });
    const { project } = await projects.create(projectRoot, { name: 'WebP test' });
    snapshot = { project, revision: 0 };
    const service = new AssetImportService({ projectService: projects, getCurrentProjectSnapshot: () => snapshot });
    const pins = (selected.data.results as { nextCommand: { params: { expectedSourceVersion: string } } }[]).map(x => x.nextCommand.params.expectedSourceVersion);
    const candidates = Object.keys(sources).map((name, i) => ({
      sourcePath: path.join(dir, name),
      declaredMimeType: name.endsWith('.webp') ? 'image/webp' : name.endsWith('.wav') ? 'audio/wav' : 'image/png',
      ...(i < 2 && { expectedSourceVersion: pins[i] }),
    }));
    const result = await service.importCandidates({ projectRoot, project, baseRevision: 0, candidates });
    expect(result.results.map(row => row.status)).toEqual(['imported', 'duplicate', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
    expect(result.results[1]?.duplicateOfAssetId).toBe(result.results[0]?.asset?.id);
    expect(result.results.slice(2).map(row => row.code)).toEqual([
      'ASSET_IMPORT_INVALID_CONTENT', 'ASSET_IMPORT_INVALID_CONTENT', 'ASSET_IMPORT_INVALID_CONTENT',
      'ASSET_IMPORT_UNSUPPORTED_TYPE', 'ASSET_IMPORT_UNSUPPORTED_TYPE', 'ASSET_IMPORT_INVALID_CONTENT',
    ]);
    const saved = (await projects.open(projectRoot)).project;
    expect(saved.assets).toMatchObject([{ kind: 'image', mimeType: 'image/png', width: 64, height: 48,
      derivedSource: { origin: 'format-conversion', originalFormat: 'webp', originalBasename: 'actor.webp' } }]);
    expect(await readdir(path.join(projectRoot, 'assets'))).toHaveLength(1);
    const converted = path.join(projectRoot, saved.assets[0]!.relativePath);
    expect(await new MediaInspectionService().inspect(converted, 'image/png')).toMatchObject({ width: 64, height: 48 });
    await expect(new MediaInspectionService().inspect(path.join(dir, 'actor.png'), 'image/png')).rejects.toMatchObject({ code: 'ASSET_IMPORT_INVALID_CONTENT' });
    for (const name of ['moving.png', 'moving.webp']) {
      const file = path.join(dir, name);
      expect(await animatedImageKind(file, path.extname(file).slice(1), selectedSourceVersion(await stat(file, { bigint: true })))).toBe('webp');
    }
    for (const [name, bytes] of Object.entries(sources)) expect(await readFile(path.join(dir, name))).toEqual(bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('reports a changed source rather than publishing bytes that differ from the prepared WebP digest', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'flashcut-webp-source-')));
  try {
    const source = path.join(dir, 'actor.png');
    await writeFile(source, still);
    const projectRoot = path.join(dir, 'changed.pandastage');
    const projects = new ProjectService();
    const { project } = await projects.create(projectRoot, { name: 'Changed WebP' });
    const hashes = new HashService();
    const actualHash = hashes.hashFile.bind(hashes);
    // Model replacement bytes visible to the conversion reader but not a
    // metadata change. A later hash-only recheck still sees the old digest.
    const earlierBytes = Buffer.from(still);
    earlierBytes[earlierBytes.length - 2] = earlierBytes[earlierBytes.length - 2]! ^ 1;
    vi.spyOn(hashes, 'hashFile').mockImplementation(async (...args) =>
      args[0] === source ? hashes.hashBytes(earlierBytes) : actualHash(...args));
    const service = new AssetImportService({ projectService: projects, hashService: hashes,
      getCurrentProjectSnapshot: () => ({ project, revision: 0 }) });
    const result = await service.importCandidates({ projectRoot, project, baseRevision: 0,
      candidates: [{ sourcePath: source, declaredMimeType: 'image/png' }] });
    expect(result.results).toMatchObject([{ inputIndex: 0, status: 'failed', code: 'ASSET_IMPORT_SOURCE_CHANGED', asset: null }]);
    expect((await projects.open(projectRoot)).project.assets).toEqual([]);
    expect(await readdir(path.join(projectRoot, 'assets'))).toEqual([]);
    expect(await readFile(source)).toEqual(still);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
