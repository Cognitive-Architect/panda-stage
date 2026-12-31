import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AssetImportFileSystemCleanupError,
  AssetImportFileSystemService,
} from '../../src/main/services/AssetImportFileSystemService';
import {
  AssetImportService,
  AssetImportServiceError,
  type AssetImportRevisionSnapshot,
} from '../../src/main/services/AssetImportService';
import { MediaInspectionService } from '../../src/main/services/MediaInspectionService';
import { HashService } from '../../src/main/services/HashService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FlaEmbeddedVideoService } from '../../src/main/services/FlaEmbeddedVideoService';
import { resolveVideoReferenceFrame } from '../../src/shared/fla-video-clock';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectService } from '../../src/main/services/ProjectService';

const fixtureDirectory = path.resolve('tests/fixtures/assets');
// Three 8x8 colour frames of 10, 120 and 40ms, with a loop extension.
const VARIABLE_DURATION_GIF = Buffer.from('R0lGODlhCAAIAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAAQAAACwAAAAACAAIAAAIDwABCBxIsKDBgwgTKkwYEAAh+QQBDAABACwAAAAACAAIAIEAgAAAAAAAAAAAAAAIDwABCBxIsKDBgwgTKkwYEAAh+QQBBAABACwAAAAACAAIAIEAAP8AAAAAAAAAAAAIDwABCBxIsKDBgwgTKkwYEAA7', 'base64');
const temporaryDirectories: string[] = [];
const IDS = Array.from(
  { length: 40 },
  (_, index) =>
    `16000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function hash(filePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex');
}

async function harness(): Promise<{
  parent: string;
  projectRoot: string;
  projectService: ProjectService;
  assetImportService: AssetImportService;
  created: Awaited<ReturnType<ProjectService['create']>>;
  nextId: () => string;
  getCurrentProjectSnapshot: () => AssetImportRevisionSnapshot;
  setCurrentProjectSnapshot: (
    snapshot: AssetImportRevisionSnapshot,
  ) => void;
}> {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-assets-'));
  temporaryDirectories.push(parent);
  const projectRoot = path.join(
    parent,
    '素材 项目 中文 🐼.pandastage',
  );
  let idIndex = 0;
  const nextId = () => IDS[idIndex++]!;
  let currentProjectSnapshot: AssetImportRevisionSnapshot;
  const projectService = new ProjectService({
    createId: nextId,
    now: () => new Date('2026-07-24T09:00:00.000Z'),
    onProjectSaved: (_root, project, revision) => {
      if (revision !== undefined) {
        currentProjectSnapshot = { project, revision };
      }
    },
  });
  const created = await projectService.create(projectRoot, {
    name: 'Day 16 素材项目',
  });
  currentProjectSnapshot = { project: created.project, revision: 0 };
  const getCurrentProjectSnapshot = () =>
    structuredClone(currentProjectSnapshot);
  const setCurrentProjectSnapshot = (
    snapshot: AssetImportRevisionSnapshot,
  ) => {
    currentProjectSnapshot = structuredClone(snapshot);
  };
  const assetImportService = new AssetImportService({
    projectService,
    getCurrentProjectSnapshot,
    createId: nextId,
    now: () => new Date('2026-07-24T09:10:00.000Z'),
  });
  return {
    parent,
    projectRoot,
    projectService,
    assetImportService,
    created,
    nextId,
    getCurrentProjectSnapshot,
    setCurrentProjectSnapshot,
  };
}

async function externalCopy(
  parent: string,
  fixtureName: string,
  targetName = fixtureName,
  subdirectory = '外部 素材 🐼',
): Promise<string> {
  const directory = path.join(parent, subdirectory);
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, targetName);
  await copyFile(path.join(fixtureDirectory, fixtureName), target);
  return target;
}

async function assetDirectoryEntries(projectRoot: string): Promise<string[]> {
  return (await readdir(path.join(projectRoot, 'assets'))).sort();
}

async function expectAssetsMatchProject(projectRoot: string): Promise<void> {
  const project = (await new ProjectService().open(projectRoot)).project;
  const recordedFiles = project.assets
    .map(({ relativePath }) => path.basename(relativePath))
    .sort();
  const entries = await assetDirectoryEntries(projectRoot);
  expect(entries.filter((name) => name.startsWith('.asset-import.'))).toEqual(
    [],
  );
  expect(entries.filter((name) => !name.startsWith('.'))).toEqual(
    recordedFiles,
  );
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('asset import integration', () => {
  it('imports an authorised animated GIF and reopens the exact variable-duration reference frame', async () => {
    const { parent, projectRoot, projectService, created, getCurrentProjectSnapshot, nextId } = await harness();
    const sourcePath = path.join(parent, '合法参考.gif');
    await writeFile(sourcePath, VARIABLE_DURATION_GIF);
    const sourceHash = await hash(sourcePath);
    const ffmpeg = new FFmpegAdapter(process.platform === 'win32' ? {
      ffmpegPath: path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
      ffprobePath: path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe'),
    } : {});
    const service = new AssetImportService({ projectService, getCurrentProjectSnapshot, createId: nextId, videoProbe: ffmpeg });
    const imported = await service.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: [{ sourcePath, declaredMimeType: 'image/gif' }] });
    expect(imported.results[0]).toMatchObject({ status: 'imported', asset: { kind: 'video', durationMs: 170 } });
    const asset = (await projectService.open(projectRoot)).project.assets[0]!;
    if (asset.kind !== 'video') throw new Error('Missing GIF reference');
    expect(asset.videoTiming.presentationTicks).toEqual([0, 1, 13]);
    expect(resolveVideoReferenceFrame(asset.videoTiming, { sourceTimeMs: 129 })).toMatchObject({ sampleIndex: 1, durationMs: 120 });
    expect(resolveVideoReferenceFrame(asset.videoTiming, { sourceTimeMs: 130 })).toMatchObject({ sampleIndex: 2, durationMs: 40 });
    expect(await hash(sourcePath)).toBe(sourceHash);
    expect(await hash(path.join(projectRoot, asset.relativePath))).toBe(sourceHash);
    const reader = new FlaEmbeddedVideoService({ ffmpegAdapter: ffmpeg });
    try {
      const second = await reader.readSampleFrame({ projectRoot, asset, sampleIndex: 1 });
      const third = await reader.readSampleFrame({ projectRoot, asset, sampleIndex: 2 });
      expect(second).toMatchObject({ ok: true, mimeType: 'image/png', sampleIndex: 1 });
      expect(third).toMatchObject({ ok: true, mimeType: 'image/png', sampleIndex: 2 });
      if (second.ok && third.ok) expect(second.bytes).not.toEqual(third.bytes);
    } finally {
      await reader.dispose();
    }
  }, 20_000);

  it('reimports a missing GIF copy and only reuses a readable, matching range in the same batch', async () => {
    const { parent, projectRoot, projectService, created, getCurrentProjectSnapshot, nextId } = await harness();
    const sourcePath = path.join(parent, 'replaceable-reference.gif');
    await writeFile(sourcePath, VARIABLE_DURATION_GIF);
    const ffmpeg = new FFmpegAdapter(process.platform === 'win32' ? {
      ffmpegPath: path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
      ffprobePath: path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe'),
    } : {});
    const service = new AssetImportService({ projectService, getCurrentProjectSnapshot, createId: nextId, videoProbe: ffmpeg });
    const sourceHash = await hash(sourcePath);
    const full = { sourcePath, declaredMimeType: 'image/gif' };
    const cut = { ...full, referenceRange: { startMs: 10, endMs: 140 } };
    const imported = await service.importCandidates({ projectRoot, project: created.project, baseRevision: 0, candidates: [full] });
    const missing = imported.results[0]!.asset!;
    await rm(path.join(projectRoot, missing.relativePath));

    const snapshot = getCurrentProjectSnapshot();
    const retry = await service.importCandidates({ projectRoot, project: snapshot.project,
      baseRevision: snapshot.revision, candidates: [full, cut, full, cut] });
    const [liveFull, liveCut, dupFull, dupCut] = retry.results;
    expect(retry.results.map(result => result.status)).toEqual(['imported', 'imported', 'duplicate', 'duplicate']);
    expect(liveFull?.asset?.id).not.toBe(missing.id);
    expect(liveCut?.asset?.id).not.toBe(liveFull?.asset?.id);
    expect(dupFull?.duplicateOfAssetId).toBe(liveFull?.asset?.id);
    expect(dupCut?.duplicateOfAssetId).toBe(liveCut?.asset?.id);
    expect(await hash(path.join(projectRoot, liveFull!.asset!.relativePath))).toBe(sourceHash);
    expect(await hash(path.join(projectRoot, liveCut!.asset!.relativePath))).toBe(sourceHash);
    expect(await hash(sourcePath)).toBe(sourceHash);

    await writeFile(path.join(projectRoot, liveCut!.asset!.relativePath), 'not the original bytes');
    const updated = getCurrentProjectSnapshot();
    const repaired = await service.importCandidates({ projectRoot, project: updated.project,
      baseRevision: updated.revision, candidates: [cut, full] });
    expect(repaired.results.map(result => result.status)).toEqual(['imported', 'duplicate']);
    expect(repaired.results[0]?.asset?.id).not.toBe(liveCut?.asset?.id);
    expect(repaired.results[1]?.duplicateOfAssetId).toBe(liveFull?.asset?.id);
    expect(await hash(path.join(projectRoot, repaired.results[0]!.asset!.relativePath))).toBe(sourceHash);
  }, 20_000);

  it('indexes and decodes only an authorised short window of a 41s, 30fps reference', async () => {
    const { parent, projectRoot, projectService, created, getCurrentProjectSnapshot, nextId } = await harness();
    const sourcePath = path.join(parent, 'long.mp4');
    const ffmpeg = new FFmpegAdapter(process.platform === 'win32' ? {
      ffmpegPath: path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
      ffprobePath: path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe'),
    } : {});
    await promisify(execFile)(ffmpeg.ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=16x16:rate=30:duration=41', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '60', '-threads', '1', sourcePath]);
    const service = new AssetImportService({ projectService, getCurrentProjectSnapshot, createId: nextId, videoProbe: ffmpeg });
    const referenceRange = { startMs: 40125, endMs: 40500 };
    const imported = await service.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: [{ sourcePath, declaredMimeType: 'video/mp4', referenceRange }] });
    expect(imported.results[0]).toMatchObject({ status: 'imported', asset: { kind: 'video', videoTiming: { referenceRange } } });
    await expect(ffmpeg.probeFlaNativeVideo(sourcePath)).rejects.toMatchObject({ code: 'PROBE_FAILED' });
    const asset = (await projectService.open(projectRoot)).project.assets[0]!;
    if (asset.kind !== 'video') throw new Error('Missing timed video reference');
    expect(asset.videoTiming.presentationTicks).toHaveLength(12);
    expect(asset.videoTiming.presentationTicks[0]! / asset.videoTiming.timeBase.denominator).toBeCloseTo(40.1, 5);
    expect(resolveVideoReferenceFrame(asset.videoTiming, { sourceTimeMs: 0 })).toMatchObject({ sourceTimeMs: 0, sourceElapsedMs: 40100 });
    const reader = new FlaEmbeddedVideoService({ ffmpegAdapter: ffmpeg });
    try {
      const first = await reader.readSampleFrame({ projectRoot, asset, sampleIndex: 0 });
      const last = await reader.readSampleFrame({ projectRoot, asset, sampleIndex: 11 });
      expect(first).toMatchObject({ ok: true, sampleIndex: 0 });
      expect(last).toMatchObject({ ok: true, sampleIndex: 11 });
    } finally {
      await reader.dispose();
    }
  }, 30_000);

  it('imports PNG, JPG, MP3, and WAV, saves relative records, and survives source deletion', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      assetImportService,
      created,
    } = await harness();
    const sources = await Promise.all([
      externalCopy(parent, '熊猫 图片.png'),
      externalCopy(parent, '熊猫 照片.jpg'),
      externalCopy(parent, '熊猫 声音.mp3'),
      externalCopy(parent, '熊猫 声音.wav'),
    ]);
    const mimeTypes = [
      'image/png',
      'image/jpeg',
      'audio/mpeg',
      'audio/wav',
    ];

    const operation = await assetImportService.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: sources.map((sourcePath, index) => ({
        sourcePath,
        declaredMimeType: mimeTypes[index]!,
      })),
    });

    expect(operation.results.map(({ status }) => status)).toEqual([
      'imported',
      'imported',
      'imported',
      'imported',
    ]);
    expect(operation.savedRevision).toBe(1);
    expect(operation.project.assets).toHaveLength(4);
    expect(
      operation.project.assets.every(
        (asset) =>
          asset.relativePath.startsWith('assets/') &&
          !path.isAbsolute(asset.relativePath) &&
          !asset.relativePath.includes('..'),
      ),
    ).toBe(true);
    expect(
      operation.project.assets
        .filter((asset) => asset.kind === 'audio')
        .every((asset) => asset.durationMs === undefined),
    ).toBe(true);

    await Promise.all(sources.map((source) => rm(source)));
    for (const asset of operation.project.assets) {
      await expect(
        readFile(path.join(projectRoot, asset.relativePath)),
      ).resolves.toBeInstanceOf(Buffer);
    }
    expect((await projectService.open(projectRoot)).project.assets).toEqual(
      operation.project.assets,
    );
  }, 15_000);

  it('reads canonical PCM durations past the probe budget and fills a missing duration on duplicate import', async () => {
    const { parent, projectRoot, assetImportService, created, setCurrentProjectSnapshot } = await harness();
    const candidates = await Promise.all([2205, 2206].map(async samples => {
      const sourcePath = path.join(parent, `音效-${samples}.wav`);
      const pcm = Buffer.alloc(44 + samples * 2);
      pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8); pcm.writeUInt32LE(16, 16);
      pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(22050, 24); pcm.writeUInt32LE(44100, 28);
      pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(samples * 2, 40);
      await writeFile(sourcePath, pcm);
      return { sourcePath, declaredMimeType: 'audio/wav' };
    }));
    const first = await assetImportService.importCandidates({ projectRoot, project: created.project, baseRevision: 0, candidates });
    expect(first.project.assets).toMatchObject([{ durationMs: 100 }, { durationMs: 100 }]);
    const old = structuredClone(first.project);
    const oldSound = old.assets[0]!;
    if (oldSound.kind !== 'audio') throw new Error('Expected sound');
    delete oldSound.durationMs;
    setCurrentProjectSnapshot({ project: old, revision: 2 });
    const repair = await assetImportService.importCandidates({ projectRoot, project: old, baseRevision: 2, candidates });
    expect(repair.projectChanged).toBe(true);
    expect(repair.results[0]).toMatchObject({ status: 'duplicate', asset: { id: oldSound.id, durationMs: 100 } });
    expect(repair.project.assets).toEqual(first.project.assets);
    expect(repair.project.shots).toEqual(old.shots);
    const again = await assetImportService.importCandidates({ projectRoot, project: repair.project, baseRevision: 3, candidates });
    expect(again.projectChanged).toBe(false);
    expect((await assetDirectoryEntries(projectRoot)).length).toBe(2);
  });

  it('persists measured audio duration when importing verified media without fabricating missing duration', async () => {
    const { parent, projectRoot, projectService, getCurrentProjectSnapshot, created, nextId } = await harness();
    const wav = await externalCopy(parent, '熊猫 声音.wav');
    const mp3 = await externalCopy(parent, '熊猫 声音.mp3');
    const bad = await externalCopy(parent, '损坏 音频.wav');
    const image = await externalCopy(parent, '熊猫 图片.png');
    const probed: { path: string; hash: string }[] = [];
    const assetImportService = new AssetImportService({
      projectService, getCurrentProjectSnapshot, createId: nextId, audioProbe: {
        probeAudioFile: async (copiedPath) => {
          probed.push({ path: copiedPath, hash: await hash(copiedPath) });
          if (path.extname(copiedPath) === '.mp3') throw new Error('probe unavailable');
          return { codecName: 'pcm_s16le', sampleRate: 44_100, channels: 1, durationSeconds: 0.2507, raw: null };
        },
      },
    });
    const operation = await assetImportService.importCandidates({
      projectRoot, project: created.project, baseRevision: 0,
      candidates: [
        { sourcePath: wav, declaredMimeType: 'audio/wav' },
        { sourcePath: mp3, declaredMimeType: 'audio/mpeg' },
        { sourcePath: bad, declaredMimeType: 'audio/wav' },
        { sourcePath: image, declaredMimeType: 'image/png' },
      ],
    });
    expect(operation.results.map(result => result.status)).toEqual(['imported', 'imported', 'rejected', 'imported']);
    expect(probed).toEqual([
      { path: path.join(projectRoot, 'assets', path.basename(wav)), hash: await hash(wav) },
      { path: path.join(projectRoot, 'assets', path.basename(mp3)), hash: await hash(mp3) },
    ]);
    expect(operation.results[0]?.asset).toMatchObject({ kind: 'audio', durationMs: 250 });
    expect(operation.results[1]?.asset).not.toHaveProperty('durationMs');
    expect((await projectService.open(projectRoot)).project.assets).toEqual(operation.project.assets);
    const duplicate = await assetImportService.importCandidates({
      projectRoot, project: operation.project, baseRevision: operation.savedRevision,
      candidates: [{ sourcePath: wav, declaredMimeType: 'audio/wav' }],
    });
    expect(duplicate.results[0]).toMatchObject({ status: 'duplicate', duplicateOfAssetId: operation.results[0]?.asset?.id });
    expect(duplicate.projectChanged).toBe(false);
    expect(probed).toHaveLength(2);
  });

  it('reuses hash duplicates without copying a second file or asset', async () => {
    const { parent, projectRoot, assetImportService, created } =
      await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const first = await assetImportService.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });

    expect(first.results.map(({ status }) => status)).toEqual([
      'imported',
      'duplicate',
    ]);
    expect(first.results[1]?.duplicateOfAssetId).toBe(
      first.results[0]?.asset?.id,
    );
    expect(first.project.assets).toHaveLength(1);
    expect(
      (await readdir(path.join(projectRoot, 'assets'))).filter(
        (name) => !name.endsWith('.tmp'),
      ),
    ).toHaveLength(1);

    const second = await assetImportService.importCandidates({
      projectRoot,
      project: first.project,
      baseRevision: first.savedRevision,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });
    expect(second.projectChanged).toBe(false);
    expect(second.results[0]?.status).toBe('duplicate');
    expect(second.project.assets).toHaveLength(1);
  });

  it('keeps same-name different-content assets with a deterministic hash suffix', async () => {
    const { parent, projectRoot, assetImportService, created } =
      await harness();
    const first = await externalCopy(
      parent,
      '熊猫 图片.png',
      '同名 图片.png',
      '来源 A',
    );
    const second = await externalCopy(
      parent,
      '另一张 图片.png',
      '同名 图片.png',
      '来源 B',
    );

    const operation = await assetImportService.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [first, second].map((sourcePath) => ({
        sourcePath,
        declaredMimeType: 'image/png',
      })),
    });

    const relativePaths = operation.project.assets.map(
      ({ relativePath }) => relativePath,
    );
    expect(relativePaths[0]).toBe('assets/同名 图片.png');
    expect(relativePaths[1]).toMatch(
      /^assets\/同名 图片-[0-9a-f]{8}\.png$/u,
    );
    expect(new Set(relativePaths).size).toBe(2);
    const copiedHashes = await Promise.all(
      relativePaths.map((relativePath) =>
        hash(path.join(projectRoot, relativePath)),
      ),
    );
    expect(copiedHashes).toHaveLength(2);
    expect(new Set(copiedHashes).size).toBe(2);
  });

  it('rejects unsupported, disguised, mismatched, and unreadable sources without saving', async () => {
    const { parent, projectRoot, assetImportService, created } =
      await harness();
    const unsupported = await externalCopy(parent, '不支持 素材.txt');
    const disguised = await externalCopy(parent, '伪装 图片.png');
    const validPng = await externalCopy(parent, '熊猫 图片.png');
    const missing = path.join(parent, '不存在.wav');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);

    const operation = await assetImportService.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: unsupported, declaredMimeType: 'text/plain' },
        { sourcePath: disguised, declaredMimeType: 'image/png' },
        { sourcePath: validPng, declaredMimeType: 'image/jpeg' },
        { sourcePath: missing, declaredMimeType: 'audio/wav' },
      ],
    });

    expect(operation.results.map(({ code }) => code)).toEqual([
      'ASSET_IMPORT_UNSUPPORTED_TYPE',
      'ASSET_IMPORT_INVALID_CONTENT',
      'ASSET_IMPORT_DECLARED_TYPE_MISMATCH',
      'ASSET_IMPORT_SOURCE_UNREADABLE',
    ]);
    expect(operation.results.every(({ status }) => status === 'rejected')).toBe(
      true,
    );
    expect(operation.projectChanged).toBe(false);
    expect(await hash(projectFile)).toBe(beforeHash);
    expect(await readdir(path.join(projectRoot, 'assets'))).toEqual([]);
  });

  it('leaves project JSON and assets unchanged when the copy fails', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const beforeHash = await hash(path.join(projectRoot, 'project.json'));
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        afterTemporarySync: () => {
          throw Object.assign(new Error('Injected copy fault.'), {
            code: 'EIO',
          });
        },
      }),
    });

    const operation = await service.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });

    expect(operation.results[0]).toMatchObject({
      status: 'failed',
      code: 'ASSET_IMPORT_COPY_FAILED',
    });
    expect(operation.project.assets).toEqual([]);
    expect(await hash(path.join(projectRoot, 'project.json'))).toBe(
      beforeHash,
    );
    expect(await readdir(path.join(projectRoot, 'assets'))).toEqual([]);
  });

  it('revalidates committed bytes and rolls back a corrupted copy', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        beforeFinalize: async ({ temporaryPath }) => {
          await writeFile(temporaryPath, 'corrupted after validation');
        },
      }),
    });

    const operation = await service.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });

    expect(operation.projectChanged).toBe(false);
    expect(operation.project.assets).toHaveLength(0);
    expect(operation.results[0]).toMatchObject({
      status: 'failed',
      code: 'ASSET_IMPORT_COPY_FAILED',
    });
    expect(await hash(projectFile)).toBe(beforeHash);
    expect(await readdir(path.join(projectRoot, 'assets'))).toEqual([]);
  });

  it('rolls back the new file and model when atomic project save fails', async () => {
    const {
      parent,
      projectRoot,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const failingProjectService = new ProjectService({
      fileSystem: new ProjectFileSystemService({
        afterTemporarySync: () => {
          throw Object.assign(new Error('Injected save fault.'), {
            code: 'EIO',
          });
        },
      }),
    });
    const service = new AssetImportService({
      projectService: failingProjectService,
      getCurrentProjectSnapshot,
      createId: nextId,
    });

    const operation = await service.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });

    expect(operation.results[0]).toMatchObject({
      status: 'failed',
      code: 'ASSET_IMPORT_SAVE_FAILED',
      asset: null,
    });
    expect(operation.results[1]).toMatchObject({
      inputIndex: 1, status: 'failed', code: 'ASSET_IMPORT_SAVE_FAILED', asset: null, duplicateOfAssetId: null,
    });
    expect(operation.project.assets).toEqual([]);
    expect(await hash(projectFile)).toBe(beforeHash);
    expect(await readdir(path.join(projectRoot, 'assets'))).toEqual([]);
  });

  it('returns the committed identities when a post-save notification throws after publication', async () => {
    const { parent, projectRoot, created, getCurrentProjectSnapshot, nextId } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const service = new AssetImportService({
      projectService: new ProjectService({
        onProjectSaved: () => { throw Error('Notification did not finish.'); },
        onPostSaveError: () => { throw Error('Notification failure could not be reported.'); },
      }),
      getCurrentProjectSnapshot, createId: nextId,
    });
    const operation = await service.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: Array.from({ length: 2 }, () => ({ sourcePath: source, declaredMimeType: 'image/png' })) });
    const saved = (await new ProjectService().openReadOnly(projectRoot)).project;
    expect(saved.assets).toHaveLength(1);
    expect(operation.projectChanged).toBe(true);
    expect(operation.savedRevision).toBe(1);
    expect(operation.results).toMatchObject([
      { inputIndex: 0, status: 'imported', asset: { id: saved.assets[0]!.id } },
      { inputIndex: 1, status: 'duplicate', duplicateOfAssetId: saved.assets[0]!.id },
    ]);
    expect(await hash(path.join(projectRoot, saved.assets[0]!.relativePath))).toBe(await hash(source));
    await expectAssetsMatchProject(projectRoot);
  });

  it('keeps input order when inspection finishes out of order and rejects a prepared source that changes', async () => {
    const { parent, projectRoot, projectService, created, getCurrentProjectSnapshot, nextId } = await harness();
    const first = await externalCopy(parent, '熊猫 图片.png', 'first.png');
    const second = await externalCopy(parent, '另一张 图片.png', 'second.png');
    const sound = await externalCopy(parent, '熊猫 声音.wav', 'third.wav');
    const firstHash = await hash(first);
    const soundHash = await hash(sound);
    const releaseFirst = deferred();
    const inspections = new MediaInspectionService();
    const inspect = inspections.inspect.bind(inspections);
    const completion: string[] = [];
    vi.spyOn(inspections, 'inspect').mockImplementation(async (file, mime) => {
      if (file === first) await releaseFirst.promise;
      const result = await inspect(file, mime);
      if ([first, second, sound].includes(file)) completion.push(file);
      if (file === second) releaseFirst.resolve();
      return result;
    });
    const service = new AssetImportService({ projectService, getCurrentProjectSnapshot, createId: nextId,
      inspectionService: inspections, faults: { afterFileRegistered: async () => {
        // All preparation in the bounded group has completed before the first
        // safe publication; a later input must not adopt newly substituted bytes.
        if (completion.length === 3) {
          await copyFile('tests/fixtures/assets/熊猫 图片.png', second);
          completion.push('substituted');
        }
      } } });
    const operation = await service.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: [
        { sourcePath: first, declaredMimeType: 'image/png' },
        { sourcePath: second, declaredMimeType: 'image/png' },
        { sourcePath: sound, declaredMimeType: 'audio/wav' },
      ] });
    expect(completion.indexOf(second)).toBeLessThan(completion.indexOf(first));
    expect(operation.results).toMatchObject([
      { inputIndex: 0, status: 'imported', asset: { kind: 'image', sha256: firstHash } },
      { inputIndex: 1, status: 'failed', code: 'ASSET_IMPORT_SOURCE_CHANGED', asset: null },
      { inputIndex: 2, status: 'imported', asset: { kind: 'audio', sha256: soundHash } },
    ]);
    expect((await projectService.open(projectRoot)).project.assets).toEqual(operation.project.assets);
    expect(operation.project.assets.map(asset => asset.sha256)).toEqual([firstHash, soundHash]);
    await expectAssetsMatchProject(projectRoot);
  });

  it.skipIf(process.platform === 'win32')('keeps distinct input identities when native parent traversal is not lexical path normalization', async () => {
    const { parent, projectRoot, projectService, assetImportService, created } = await harness();
    const root = path.join(parent, 'native-paths');
    const first = await externalCopy(parent, '熊猫 图片.png', 'same.png', 'native-paths');
    const second = await externalCopy(parent, '另一张 图片.png', 'same.png', 'native-paths/real');
    const nested = path.join(root, 'real', 'nested');
    await mkdir(nested);
    const alias = path.join(root, 'link');
    await symlink(nested, alias, 'dir');
    const traversed = alias + '/../same.png';
    expect(path.resolve(traversed)).toBe(path.resolve(first));
    expect(await hash(traversed)).toBe(await hash(second));
    const operation = await assetImportService.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: [first, traversed, traversed].map(sourcePath => ({ sourcePath, declaredMimeType: 'image/png' })) });
    expect(operation.results.map(row => row.inputIndex)).toEqual([0, 1, 2]);
    expect(operation.results[0]?.sourceId).not.toBe(operation.results[1]?.sourceId);
    expect(operation.results[1]?.sourceId).toBe(operation.results[2]?.sourceId);
    expect(operation.results[0]?.asset?.id).not.toBe(operation.results[1]?.asset?.id);
    expect(operation.results[2]?.duplicateOfAssetId).toBe(operation.results[1]?.asset?.id);
    expect((await projectService.openReadOnly(projectRoot)).project.assets).toHaveLength(2);
  });

  it('does not claim a duplicate from an earlier hash when current source bytes changed despite stable metadata', async () => {
    const { parent, projectRoot, projectService, assetImportService, created, getCurrentProjectSnapshot, nextId } = await harness();
    const old = await externalCopy(parent, '熊猫 图片.png', 'old.png');
    const candidate = await externalCopy(parent, '熊猫 图片.png', 'candidate.png');
    const alternate = await externalCopy(parent, '另一张 图片.png', 'alternate.png');
    expect((await readFile(candidate)).length).toBe((await readFile(alternate)).length);
    expect(await hash(candidate)).not.toBe(await hash(alternate));
    const seeded = await assetImportService.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: [{ sourcePath: old, declaredMimeType: 'image/png' }] });
    const fresh = await externalCopy(parent, '熊猫 声音.wav', 'fresh.wav');
    const hashes = new HashService();
    const readHash = hashes.hashFile.bind(hashes);
    const canonicalCandidate = await realpath(candidate);
    let laterRead = false;
    // Model a filesystem where replacement bytes can be read while metadata
    // still matches. The two real fixture digests are different but their byte
    // lengths are equal. Only the hash reader sees the changed bytes.
    vi.spyOn(hashes, 'hashFile').mockImplementation(async (...args) =>
      args[0] === canonicalCandidate && laterRead ? readHash(alternate) : readHash(...args));
    const service = new AssetImportService({ projectService, getCurrentProjectSnapshot, createId: nextId,
      hashService: hashes, faults: { afterFileRegistered: () => { laterRead = true; } } });
    const operation = await service.importCandidates({ projectRoot, project: seeded.project, baseRevision: seeded.savedRevision,
      candidates: [
        { sourcePath: fresh, declaredMimeType: 'audio/wav' },
        { sourcePath: candidate, declaredMimeType: 'image/png' },
      ] });
    expect(operation.results[0]).toMatchObject({ status: 'imported', asset: { kind: 'audio' } });
    expect(operation.results[1]).toMatchObject({ inputIndex: 1, status: 'failed', code: 'ASSET_IMPORT_SOURCE_CHANGED',
      asset: null, duplicateOfAssetId: null });
    expect((await projectService.openReadOnly(projectRoot)).project.assets.map(asset => asset.id)).toEqual([
      seeded.project.assets[0]!.id, operation.results[0]!.asset!.id,
    ]);
  });

  it('distinguishes a changed source during a new copy from copy corruption when metadata is unchanged', async () => {
    const { parent, projectRoot, projectService, created, getCurrentProjectSnapshot, nextId } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png', 'new.png');
    const alternate = await externalCopy(parent, '另一张 图片.png', 'alternate.png');
    const changedBytes = await readFile(alternate);
    expect(changedBytes.length).toBe((await readFile(source)).length);
    expect(await hash(source)).not.toBe(await hash(alternate));
    const hashes = new HashService();
    const readHash = hashes.hashFile.bind(hashes);
    const canonicalSource = await realpath(source);
    let copiedChangedBytes = false;
    // Model stable filesystem metadata across a same-size overwrite: the
    // initial read sees the old source, while the next copy and digest read
    // both see the other real PNG fixture. No synthetic digest is invented.
    vi.spyOn(hashes, 'hashFile').mockImplementation(async (...args) =>
      args[0] === canonicalSource && copiedChangedBytes ? readHash(alternate) : readHash(...args));
    const service = new AssetImportService({ projectService, getCurrentProjectSnapshot, createId: nextId,
      hashService: hashes,
      fileSystem: new AssetImportFileSystemService({ afterTemporarySync: async ({ temporaryPath }) => {
        await writeFile(temporaryPath, changedBytes);
        copiedChangedBytes = true;
      } }),
    });
    const operation = await service.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: [{ sourcePath: source, declaredMimeType: 'image/png' }] });
    expect(operation.results).toMatchObject([{ inputIndex: 0, status: 'failed', code: 'ASSET_IMPORT_SOURCE_CHANGED',
      asset: null, duplicateOfAssetId: null }]);
    expect(operation.projectChanged).toBe(false);
    await expectAssetsMatchProject(projectRoot);

    // Identical wrong copy bytes, but the original digest really stays
    // unchanged: report copy failure rather than asking for reselection.
    const corruptedCopy = new AssetImportService({ projectService, getCurrentProjectSnapshot, createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        afterTemporarySync: ({ temporaryPath }) => writeFile(temporaryPath, changedBytes),
      }),
    });
    const retry = await corruptedCopy.importCandidates({ projectRoot, project: created.project, baseRevision: 0,
      candidates: [{ sourcePath: source, declaredMimeType: 'image/png' }] });
    expect(retry.results).toMatchObject([{ inputIndex: 0, status: 'failed', code: 'ASSET_IMPORT_COPY_FAILED',
      asset: null, duplicateOfAssetId: null }]);
    expect(retry.projectChanged).toBe(false);
    await expectAssetsMatchProject(projectRoot);
  });

  it('rejects a queued same-revision import before copy, then preserves both assets after retry', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const sourceA = await externalCopy(
      parent,
      '熊猫 图片.png',
      '并发 A.png',
      '并发来源 A',
    );
    const sourceB = await externalCopy(
      parent,
      '另一张 图片.png',
      '并发 B.png',
      '并发来源 B',
    );
    const firstRegistered = deferred();
    const releaseFirst = deferred();
    let registeredCount = 0;
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      faults: {
        afterFileRegistered: async () => {
          registeredCount += 1;
          if (registeredCount === 1) {
            firstRegistered.resolve();
            await releaseFirst.promise;
          }
        },
      },
    });
    const initialRequest = {
      projectRoot,
      project: created.project,
      baseRevision: 0,
    };

    const first = service.importCandidates({
      ...initialRequest,
      candidates: [
        { sourcePath: sourceA, declaredMimeType: 'image/png' },
      ],
    });
    await firstRegistered.promise;
    const stale = service.importCandidates({
      ...initialRequest,
      candidates: [
        { sourcePath: sourceB, declaredMimeType: 'image/png' },
      ],
    });
    releaseFirst.resolve();

    await expect(first).resolves.toMatchObject({
      projectChanged: true,
      savedRevision: 1,
    });
    await expect(stale).rejects.toMatchObject({
      code: 'ASSET_IMPORT_STALE_REVISION',
      currentRevision: 1,
    });
    expect(registeredCount).toBe(1);

    const current = getCurrentProjectSnapshot();
    const retried = await service.importCandidates({
      projectRoot,
      project: current.project,
      baseRevision: current.revision,
      candidates: [
        { sourcePath: sourceB, declaredMimeType: 'image/png' },
      ],
    });

    expect(retried.savedRevision).toBe(2);
    expect(retried.project.assets).toHaveLength(2);
    expect(getCurrentProjectSnapshot().revision).toBe(2);
    await expectAssetsMatchProject(projectRoot);
  });

  it('deduplicates the retry after concurrent imports of identical content', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const sourceA = await externalCopy(
      parent,
      '熊猫 图片.png',
      '相同 A.png',
      '相同来源 A',
    );
    const sourceB = await externalCopy(
      parent,
      '熊猫 图片.png',
      '相同 B.png',
      '相同来源 B',
    );
    const firstRegistered = deferred();
    const releaseFirst = deferred();
    let registeredCount = 0;
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      faults: {
        afterFileRegistered: async () => {
          registeredCount += 1;
          if (registeredCount === 1) {
            firstRegistered.resolve();
            await releaseFirst.promise;
          }
        },
      },
    });
    const request = {
      projectRoot,
      project: created.project,
      baseRevision: 0,
    };

    const first = service.importCandidates({
      ...request,
      candidates: [
        { sourcePath: sourceA, declaredMimeType: 'image/png' },
      ],
    });
    await firstRegistered.promise;
    const stale = service.importCandidates({
      ...request,
      candidates: [
        { sourcePath: sourceB, declaredMimeType: 'image/png' },
      ],
    });
    releaseFirst.resolve();
    await first;
    await expect(stale).rejects.toMatchObject({
      code: 'ASSET_IMPORT_STALE_REVISION',
    });

    const current = getCurrentProjectSnapshot();
    const retry = await service.importCandidates({
      projectRoot,
      project: current.project,
      baseRevision: current.revision,
      candidates: [
        { sourcePath: sourceB, declaredMimeType: 'image/png' },
      ],
    });

    expect(retry.projectChanged).toBe(false);
    expect(retry.savedRevision).toBe(1);
    expect(retry.results[0]).toMatchObject({ status: 'duplicate' });
    expect((await projectService.open(projectRoot)).project.assets).toHaveLength(
      1,
    );
    expect(await assetDirectoryEntries(projectRoot)).toHaveLength(1);
    await expectAssetsMatchProject(projectRoot);
  });

  it('rejects an old snapshot before copy and never overwrites a newer edit', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
      setCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const editedProject = {
      ...created.project,
      name: '并发产生的新项目名称',
    };
    setCurrentProjectSnapshot({
      project: editedProject,
      revision: 1,
    });
    let copyAttempted = false;
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        beforeCopy: () => {
          copyAttempted = true;
        },
      }),
    });

    await expect(
      service.importCandidates({
        projectRoot,
        project: created.project,
        baseRevision: 0,
        candidates: [
          { sourcePath: source, declaredMimeType: 'image/png' },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'ASSET_IMPORT_STALE_REVISION',
      currentProject: { name: '并发产生的新项目名称' },
      currentRevision: 1,
    });
    expect(copyAttempted).toBe(false);
    expect(await hash(projectFile)).toBe(beforeHash);
    expect(await assetDirectoryEntries(projectRoot)).toEqual([]);

    const current = getCurrentProjectSnapshot();
    const retry = await service.importCandidates({
      projectRoot,
      project: current.project,
      baseRevision: current.revision,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });
    expect(retry.project.name).toBe('并发产生的新项目名称');
    expect(retry.savedRevision).toBe(2);
    await expectAssetsMatchProject(projectRoot);
  });

  it('rolls back copied files when the editor advances during an import', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
      setCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const concurrentEdit = {
      ...created.project,
      name: '导入进行中产生的新编辑',
    };
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      faults: {
        afterFileRegistered: () => {
          setCurrentProjectSnapshot({
            project: concurrentEdit,
            revision: 1,
          });
        },
      },
    });

    await expect(
      service.importCandidates({
        projectRoot,
        project: created.project,
        baseRevision: 0,
        candidates: [
          { sourcePath: source, declaredMimeType: 'image/png' },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'ASSET_IMPORT_STALE_REVISION',
      currentProject: { name: '导入进行中产生的新编辑' },
      currentRevision: 1,
    });
    expect(getCurrentProjectSnapshot()).toMatchObject({
      project: { name: '导入进行中产生的新编辑' },
      revision: 1,
    });
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
    expect(await assetDirectoryEntries(projectRoot)).toEqual([]);
  });

  it('imports a long Unicode file name with schema-safe display and disk names', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      assetImportService,
    } = await harness();
    const longStem = '长'.repeat(205);
    const source = await externalCopy(
      parent,
      '熊猫 图片.png',
      `${longStem}.png`,
      '长名',
    );

    const operation = await assetImportService.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });
    const asset = operation.project.assets[0]!;
    const targetName = path.basename(asset.relativePath);

    expect(asset.name.length).toBe(200);
    expect(targetName.length).toBeLessThanOrEqual(124);
    expect(path.basename(targetName)).toBe(targetName);
    expect((await projectService.open(projectRoot)).project.assets[0]).toEqual(
      asset,
    );
    await expectAssetsMatchProject(projectRoot);
  });

  it('rolls back a formal file when a fault occurs immediately after registration', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      faults: {
        afterFileRegistered: () => {
          throw new Error('Injected post-registration fault.');
        },
      },
    });

    const operation = await service.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });

    expect(operation.projectChanged).toBe(false);
    expect(operation.results[0]).toMatchObject({
      status: 'failed',
      code: 'ASSET_IMPORT_COPY_FAILED',
    });
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
    expect(await assetDirectoryEntries(projectRoot)).toEqual([]);
  });

  it('rolls back a copied file when AssetSchema construction fails', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: () => 'invalid-asset-id',
    });

    await expect(
      service.importCandidates({
        projectRoot,
        project: created.project,
        baseRevision: 0,
        candidates: [
          { sourcePath: source, declaredMimeType: 'image/png' },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'ASSET_IMPORT_OPERATION_FAILED',
    });
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
    expect(await assetDirectoryEntries(projectRoot)).toEqual([]);
  });

  it('rolls back every copied file when project construction fails', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const sources = await Promise.all([
      externalCopy(parent, '熊猫 图片.png', '事务 A.png', '事务源 A'),
      externalCopy(parent, '另一张 图片.png', '事务 B.png', '事务源 B'),
      externalCopy(parent, '熊猫 照片.jpg', '事务 C.jpg', '事务源 C'),
    ]);
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      faults: {
        beforeProjectBuild: () => {
          throw new Error('Injected project construction fault.');
        },
      },
    });

    await expect(
      service.importCandidates({
        projectRoot,
        project: created.project,
        baseRevision: 0,
        candidates: sources.map((sourcePath, index) => ({
          sourcePath,
          declaredMimeType:
            index === 2 ? 'image/jpeg' : 'image/png',
        })),
      }),
    ).rejects.toMatchObject({
      code: 'ASSET_IMPORT_OPERATION_FAILED',
    });
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
    expect(await assetDirectoryEntries(projectRoot)).toEqual([]);
  });

  it('reports rollback failure with the exact residual path and no temp file', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        beforeRollbackRemove: () => {
          throw new Error('Injected persistent rollback failure.');
        },
      }),
      faults: {
        afterFileRegistered: () => {
          throw new Error('Force rollback after formal placement.');
        },
      },
    });

    let failure: unknown;
    try {
      await service.importCandidates({
        projectRoot,
        project: created.project,
        baseRevision: 0,
        candidates: [
          { sourcePath: source, declaredMimeType: 'image/png' },
        ],
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AssetImportServiceError);
    expect(failure).toMatchObject({
      code: 'ASSET_IMPORT_ROLLBACK_FAILED',
      residualPaths: [path.join(projectRoot, 'assets', '熊猫 图片.png')],
    });
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
    const entries = await assetDirectoryEntries(projectRoot);
    expect(entries).toEqual(['熊猫 图片.png']);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('propagates both target and temporary residual paths from atomic copy cleanup', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        beforeCommitTemporaryRemove: () => {
          throw new Error('Injected first temporary removal failure.');
        },
        beforeCopyCleanupRemove: () => {
          throw new Error('Injected persistent internal cleanup failure.');
        },
      }),
    });

    let failure: unknown;
    try {
      await service.importCandidates({
        projectRoot,
        project: created.project,
        baseRevision: 0,
        candidates: [
          { sourcePath: source, declaredMimeType: 'image/png' },
        ],
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AssetImportServiceError);
    expect(failure).toMatchObject({
      code: 'ASSET_IMPORT_ROLLBACK_FAILED',
    });
    const normalized = failure as AssetImportServiceError;
    expect(normalized.cause).toBeInstanceOf(
      AssetImportFileSystemCleanupError,
    );
    expect((normalized.cause as Error).cause).toMatchObject({
      message: 'Injected first temporary removal failure.',
    });
    const entries = await assetDirectoryEntries(projectRoot);
    expect(entries).toHaveLength(2);
    expect(entries).toContain('熊猫 图片.png');
    expect(
      entries.some((name) => /^\.asset-import\..+\.tmp$/u.test(name)),
    ).toBe(true);
    expect(
      normalized.residualPaths.map((filePath) => path.basename(filePath)).sort(),
    ).toEqual(entries);
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
  });

  it('keeps ordinary copy failure semantics when internal cleanup succeeds', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        beforeCommitTemporaryRemove: () => {
          throw new Error(
            'Injected temporary removal failure with successful cleanup.',
          );
        },
      }),
    });

    const operation = await service.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: source, declaredMimeType: 'image/png' },
      ],
    });

    expect(operation.projectChanged).toBe(false);
    expect(operation.results[0]).toMatchObject({
      status: 'failed',
      code: 'ASSET_IMPORT_COPY_FAILED',
    });
    expect(await assetDirectoryEntries(projectRoot)).toEqual([]);
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
  });

  it('reports only the temporary path when target cleanup succeeds', async () => {
    const {
      parent,
      projectRoot,
      projectService,
      created,
      nextId,
      getCurrentProjectSnapshot,
    } = await harness();
    const source = await externalCopy(parent, '熊猫 图片.png');
    const projectFile = path.join(projectRoot, 'project.json');
    const beforeHash = await hash(projectFile);
    const service = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      fileSystem: new AssetImportFileSystemService({
        beforeCommitTemporaryRemove: () => {
          throw new Error('Injected first temporary removal failure.');
        },
        beforeCopyCleanupRemove: (_filePath, kind) => {
          if (kind === 'temporary') {
            throw new Error('Injected persistent temporary cleanup failure.');
          }
        },
      }),
    });

    let failure: unknown;
    try {
      await service.importCandidates({
        projectRoot,
        project: created.project,
        baseRevision: 0,
        candidates: [
          { sourcePath: source, declaredMimeType: 'image/png' },
        ],
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AssetImportServiceError);
    const normalized = failure as AssetImportServiceError;
    expect(normalized.code).toBe('ASSET_IMPORT_ROLLBACK_FAILED');
    expect(normalized.residualPaths).toHaveLength(1);
    expect(path.basename(normalized.residualPaths[0]!)).toMatch(
      /^\.asset-import\..+\.tmp$/u,
    );
    expect(await assetDirectoryEntries(projectRoot)).toEqual([
      path.basename(normalized.residualPaths[0]!),
    ]);
    expect(await hash(projectFile)).toBe(beforeHash);
    expect((await projectService.open(projectRoot)).project.assets).toEqual([]);
  });

  it('does not re-hash unrelated existing assets on disk when importing a new unique file', async () => {
    const { parent, projectRoot, projectService, created, getCurrentProjectSnapshot, nextId } = await harness();
    const first = await externalCopy(parent, '熊猫 图片.png', 'existing-1.png');
    const second = await externalCopy(parent, '熊猫 照片.jpg', 'existing-2.jpg');
    const baseService = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
    });
    const seeded = await baseService.importCandidates({
      projectRoot,
      project: created.project,
      baseRevision: 0,
      candidates: [
        { sourcePath: first, declaredMimeType: 'image/png' },
        { sourcePath: second, declaredMimeType: 'image/jpeg' },
      ],
    });
    expect(seeded.project.assets).toHaveLength(2);

    const hashedPaths: string[] = [];
    const baseHash = new HashService();
    const trackingHashService = {
      hashFile: async (
        filePath: string,
        signal?: AbortSignal,
        expected?: Parameters<HashService['hashFile']>[2],
      ) => {
        hashedPaths.push(path.resolve(filePath));
        return baseHash.hashFile(filePath, signal, expected);
      },
    } as unknown as HashService;

    const third = await externalCopy(parent, '熊猫 声音.mp3', 'brand-new.mp3');
    const trackedService = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot,
      createId: nextId,
      hashService: trackingHashService,
    });
    const snapshot = getCurrentProjectSnapshot();
    const imported = await trackedService.importCandidates({
      projectRoot,
      project: snapshot.project,
      baseRevision: snapshot.revision,
      candidates: [{ sourcePath: third, declaredMimeType: 'audio/mpeg' }],
    });
    expect(imported.results[0]?.status).toBe('imported');
    const existingPaths = seeded.project.assets.map((asset) =>
      path.resolve(projectRoot, asset.relativePath),
    );
    for (const existingPath of existingPaths) {
      expect(hashedPaths).not.toContain(existingPath);
    }
  });
});
