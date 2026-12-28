/**
 * V2-R1 Static Snapshot — commit path tests (R1-E).
 *
 * Exercises FlaStaticSnapshotCommitService with a real ProjectService (on a
 * temp project) and an in-memory fake preview store. Verifies the one-asset
 * commit, dedup, STALE_PREVIEW guard, SOURCE_MISMATCH guard, and rollback on a
 * post-save fault. The FLA source bytes are never touched here — the commit
 * consumes only the confirmed preview bytes supplied by the preview store.
 */

import { ShotService } from '../../src/domain/services/ShotService';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { AssetImportFileSystemService } from '../../src/main/services/AssetImportFileSystemService';
import { ProjectService } from '../../src/main/services/ProjectService';
import {
  FlaStaticSnapshotCommitService,
  type FlaStaticSnapshotCommitFaultInjector,
} from '../../src/main/services/FlaStaticSnapshotCommitService';
import type {
  FlaConfirmedSnapshotPreview,
  FlaStaticSnapshotRenderSession,
} from '../../src/main/services/fla-static-snapshot-render-session';
import {
  FlaRenderTargetSchema,
  FlaStaticSnapshotCommitRequestSchema,
  type FlaRenderTarget,
  type FlaStaticSnapshotCommitRequest,
} from '../../src/shared/fla-static-snapshot-api';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  typeBytes.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return output;
}

function createRgbaPng(width: number, height: number, fill = 0): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.alloc(height * (1 + width * 4), fill);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const TEMP_DIRS: string[] = [];
const SESSION_ID = '27000000-0000-4000-8000-0000000000c1';
const PREVIEW_ID = '27000000-0000-4000-8000-0000000000c2';
const SOURCE = { basename: 'scene.fla', sha256: 'b'.repeat(64) };

function makePng(width: number, height: number): { png: Uint8Array; sha256: string } {
  const buffer = createRgbaPng(width, height);
  return {
    png: new Uint8Array(buffer),
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}

function target(
  userLabel = 'Snapshot',
  overrides: Partial<FlaRenderTarget> = {},
): FlaRenderTarget {
  return FlaRenderTargetSchema.parse({
    renderTargetId: 'fla-render-target-0000000000000001',
    kind: 'graphic-symbol',
    userLabel,
    frameCount: 1,
    selectedFrameIndex: 0,
    compatibility: ['degraded'],
    ...overrides,
  });
}

function confirmedPreview(png: Uint8Array, sha256: string, tgt = target()): FlaConfirmedSnapshotPreview {
  return {
    requestId: PREVIEW_ID,
    sessionId: SESSION_ID,
    pngBytes: png,
    sha256,
    width: 8,
    height: 8,
    byteLength: png.length,
    target: tgt,
    source: { basename: SOURCE.basename, sha256: SOURCE.sha256 },
  };
}

function previewStore(confirmed: FlaConfirmedSnapshotPreview | null): Pick<
  FlaStaticSnapshotRenderSession,
  'getConfirmedPreview' | 'releasePreview' | 'isLatestAcceptedPreview'
> {
  return {
    getConfirmedPreview: (id) => (confirmed && id === confirmed.requestId ? confirmed : null),
    isLatestAcceptedPreview: (sid, id) =>
      Boolean(confirmed && sid === SESSION_ID && id === confirmed.requestId),
    releasePreview: () => undefined,
  };
}

interface Harness {
  projectRoot: string;
  projectService: ProjectService;
  service: FlaStaticSnapshotCommitService;
  createService: (
    options?: {
      fileSystem?: ConstructorParameters<typeof FlaStaticSnapshotCommitService>[0]['fileSystem'];
      faults?: FlaStaticSnapshotCommitFaultInjector;
      previewStore?: ReturnType<typeof previewStore>;
    },
  ) => FlaStaticSnapshotCommitService;
  current: { project: ReturnType<typeof ProjectSchema.parse>; revision: number };
  setCurrent: (project: ReturnType<typeof ProjectSchema.parse>, revision: number) => void;
}

async function harness(): Promise<Harness> {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-fla-snap-'));
  TEMP_DIRS.push(parent);
  const projectRoot = path.join(parent, 'FLA Snapshot Test.pandastage');
  let idIndex = 0;
  const nextId = () => `27000000-0000-4000-8000-${String(idIndex++ + 1).padStart(12, '0')}`;
  const current = { project: undefined as unknown as ReturnType<typeof ProjectSchema.parse>, revision: 0 };
  const projectService = new ProjectService({
    createId: nextId,
    now: () => new Date('2026-08-19T04:00:00.000Z'),
    onProjectSaved: (_root, project, revision) => {
      if (revision !== undefined) {
        current.project = project;
        current.revision = revision;
      }
    },
  });
  const created = await projectService.create(projectRoot, { name: 'FLA Snapshot Test' });
  current.project = created.project;
  current.revision = 0;
  const createService: Harness['createService'] = (options = {}) =>
    new FlaStaticSnapshotCommitService({
      projectService,
      getCurrentProjectSnapshot: (root) => (root === projectRoot ? current : null),
      previewStore: options.previewStore ?? previewStore(null),
      ...options,
    });
  return {
    projectRoot,
    projectService,
    service: createService(),
    createService,
    current,
    setCurrent: (project, revision) => {
      current.project = project;
      current.revision = revision;
    },
  };
}

function request(h: Harness, confirmed: FlaConfirmedSnapshotPreview): FlaStaticSnapshotCommitRequest {
  return FlaStaticSnapshotCommitRequestSchema.parse({
    format: 'fla-static-snapshot-commit',
    version: 1,
    projectRoot: h.projectRoot,
    project: h.current.project,
    baseRevision: h.current.revision,
    sessionId: SESSION_ID,
    confirmedPreviewRequestId: confirmed.requestId,
    source: { basename: confirmed.source.basename, sha256: confirmed.source.sha256 },
    target: confirmed.target,
    preview: {
      sha256: confirmed.sha256,
      width: confirmed.width,
      height: confirmed.height,
      byteLength: confirmed.byteLength,
    },
    confirmed: true,
  });
}

async function assetEntries(projectRoot: string): Promise<string[]> {
  return (await readdir(path.join(projectRoot, 'assets'))).sort();
}

async function projectFileSnapshot(root: string, relativePath = ''): Promise<string[]> {
  const absolutePath = path.join(root, relativePath);
  const entries = await readdir(absolutePath, { withFileTypes: true });
  const snapshots = await Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(relativePath, entry.name);
    if (entry.isDirectory()) {
      return [
        `directory:${entryPath}`,
        ...(await projectFileSnapshot(root, entryPath)),
      ];
    }
    if (entry.isFile()) {
      const bytes = await readFile(path.join(root, entryPath));
      return [`file:${entryPath}:${createHash('sha256').update(bytes).digest('hex')}`];
    }
    return [`other:${entryPath}`];
  }));
  return snapshots.flat().sort();
}

async function expectTargetMismatchRejectedWithoutMutation(
  h: Harness,
  confirmed: FlaConfirmedSnapshotPreview,
  mismatchedTarget: FlaRenderTarget,
): Promise<void> {
  const commitRequest = request(h, confirmed);
  commitRequest.target = mismatchedTarget;
  const beforeFiles = await projectFileSnapshot(h.projectRoot);
  const beforeProject = h.current.project;
  const beforeRevision = h.current.revision;
  const service = h.createService({ previewStore: previewStore(confirmed) });

  const response = await service.commit(commitRequest);

  expect(response.ok).toBe(false);
  if (response.ok) throw new Error('mismatched target must be rejected');
  expect(response.error.code).toBe('STALE_PREVIEW');
  expect(h.current.project).toBe(beforeProject);
  expect(h.current.revision).toBe(beforeRevision);
  expect(await projectFileSnapshot(h.projectRoot)).toEqual(beforeFiles);
}

afterEach(async () => {
  await Promise.all(TEMP_DIRS.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('FlaStaticSnapshotCommitService', () => {
  it('commits exactly one ordinary ImageAsset from a confirmed snapshot', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(
      png,
      sha256,
      target('Snapshot', {
        sourceLibraryItemName: 'library-symbol',
        sourceTimelineIndex: 0,
        sourceSymbolName: 'source-symbol',
      }),
    );
    const service = h.createService({ previewStore: previewStore(confirmed) });
    const response = await service.commit(request(h, confirmed));
    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error('commit should succeed');
    expect(response.status).toBe('completed');
    expect(response.result.status).toBe('imported');
    expect(response.projectChanged).toBe(true);
    expect(response.result.asset.kind).toBe('image');
    expect(response.result.asset.mimeType).toBe('image/png');
    expect(response.result.asset.sha256).toBe(sha256);
    expect(response.result.asset.relativePath).toBe(
      `assets/fla-snapshot-fla-render-target-0000000000000001-${sha256.slice(0, 12)}.png`,
    );
    expect(response.result.asset.name).toBe('scene · Snapshot · 第 1 帧');
    expect(response.result.asset.flaSnapshot).toEqual({
      sourceBasename: SOURCE.basename,
      sourceSha256: SOURCE.sha256,
      targetName: 'Snapshot',
      sourceLibraryItemName: 'library-symbol',
      renderTargetId: 'fla-render-target-0000000000000001',
      selectedFrameIndex: 0,
      previewSha256: sha256,
    });
    const files = await assetEntries(h.projectRoot);
    expect(files).toHaveLength(1);
  });

  it('persists the original file SHA when the confirmed source was normalized in memory', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = {
      ...confirmedPreview(png, sha256),
      source: {
        basename: SOURCE.basename,
        sha256: 'c'.repeat(64),
        originalSourceSha256: SOURCE.sha256,
      },
    } satisfies FlaConfirmedSnapshotPreview;
    const response = await h.createService({
      previewStore: previewStore(confirmed),
    }).commit(request(h, confirmed));

    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error('commit should succeed');
    expect(response.result.asset.flaSnapshot?.sourceSha256).toBe(SOURCE.sha256);
  });

  it('names a later scene still after its actual frame instead of repeating the cover frame', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256, target('第 2 场 · 第 1 帧', {
      kind: 'scene', sourceTimelineIndex: 1, frameCount: 20, selectedFrameIndex: 14,
    }));
    const response = await h.createService({ previewStore: previewStore(confirmed) }).commit(request(h, confirmed));
    if (!response.ok) throw Error(response.error.message);
    expect(response.result.asset.name).toBe('scene · 第 2 场 · 第 15 帧');
    expect(response.result.asset.flaSnapshot).toMatchObject({ targetName: '第 2 场', selectedFrameIndex: 14 });
  });

  it('preserves dotted composed target labels in the visible asset name', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(
      png,
      sha256,
      target('神女-cilisucai.com/神女-cilisucai.com809'),
    );
    const response = await h.createService({
      previewStore: previewStore(confirmed),
    }).commit(request(h, confirmed));
    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error('commit should succeed');
    expect(response.result.asset.name).toBe(
      'scene · 神女-cilisucai.com809 · 第 1 帧',
    );
  });

  it.each([[undefined, 0.5], [0.75, 0.75]])('fits a tall snapshot unless a scale is specified (%s)', async (initialScale, expected) => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Tower', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const { png, sha256 } = makePng(8, 2160);
    const confirmed = { ...confirmedPreview(png, sha256), height: 2160 };
    const service = h.createService({ previewStore: previewStore(confirmed) });
    const result = await service.commit({ ...request(h, confirmed), placement: { shotId, initialScale } });
    expect(result).toMatchObject({ ok: true, project: { shots: [{ layers: [{ scaleX: expected, scaleY: expected }] }] } });
  });

  it('recovers a static placement by its reserved layer ID after a lost receipt without placing twice', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Close-up', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const service = h.createService({ previewStore: previewStore(confirmed) });
    const requestedLayerId = '27000000-0000-4000-8000-0000000000f1';
    const placement = { shotId, requestedLayerId };
    // The renderer/agent lost the return value, then reopens the same project.
    await service.commit({ ...request(h, confirmed), placement });
    const reopened = await h.projectService.open(h.projectRoot);
    const shot = reopened.project.shots.find(row => row.id === shotId)!;
    const layer = shot.layers.find(row => row.id === requestedLayerId)!;
    expect(layer).toMatchObject({ id: requestedLayerId, source: { kind: 'asset' } });
    if (layer.source.kind !== 'asset') throw Error('Expected the exact image layer.');
    const assetId = layer.source.assetId;
    const asset = reopened.project.assets.find(row => row.id === assetId)!;
    expect(asset).toMatchObject({ sha256, flaSnapshot: { sourceSha256: SOURCE.sha256,
      renderTargetId: confirmed.target.renderTargetId, selectedFrameIndex: 0 } });
    expect(await readFile(path.join(h.projectRoot, asset.relativePath))).toEqual(Buffer.from(png));
    const duplicate = await h.createService({ previewStore: previewStore(confirmed) })
      .commit({ ...request(h, confirmed), placement });
    expect(duplicate).toMatchObject({ ok: true, projectChanged: false, placement: { shotId, layerId: requestedLayerId }, savedRevision: 1 });
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(reopened.project);
  });

  it('pins reserved source identity even if a different source already owns identical image bytes', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Close-up', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const { png, sha256 } = makePng(8, 8);
    const first = confirmedPreview(png, sha256);
    await h.createService({ previewStore: previewStore(first) }).commit(request(h, first));
    const second = { ...first, source: { ...first.source, sha256: 'd'.repeat(64) } };
    const service = h.createService({ previewStore: previewStore(second) });
    const placement = { shotId, requestedLayerId: '27000000-0000-4000-8000-0000000000f1' };
    expect(await service.commit({ ...request(h, second), placement })).toMatchObject({ ok: true, projectChanged: true });
    const saved = (await h.projectService.open(h.projectRoot)).project;
    expect(saved.assets).toHaveLength(1);
    const recover = { ...placement, recoverOnly: true };
    expect(await service.commit({ ...request(h, second), placement: recover })).toMatchObject({ ok: true, projectChanged: false });
    expect((await h.createService({ previewStore: previewStore(first) }).commit({ ...request(h, first), placement: recover })).ok).toBe(false);
    await writeFile(path.join(h.projectRoot, saved.assets[0]!.relativePath), 'changed');
    expect((await service.commit({ ...request(h, second), placement: recover })).ok).toBe(false);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
  });

  it('saves a selected image and its layer together, reusing the image across placements', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Close-up', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const service = h.createService({ previewStore: previewStore(confirmed) });
    const place = (id: string) => service.commit({ ...request(h, confirmed),
      placement: { shotId: id, position: { x: 125, y: 90 }, initialScale: 0.5 } });
    expect((await place(h.current.project.id)).ok).toBe(false);
    expect(await assetEntries(h.projectRoot)).toHaveLength(0);
    expect(h.current.revision).toBe(0);
    const first = await place(shotId);
    expect(first).toMatchObject({ ok: true, savedRevision: 1, placement: { shotId, layerId: expect.any(String) } });
    const next = await place(shotId);
    expect(next).toMatchObject({ ok: true, savedRevision: 2, result: { status: 'duplicate' } });
    if (!first.ok || !next.ok) throw Error('Expected completed placements.');
    const saved = (await h.projectService.open(h.projectRoot)).project;
    expect(saved.shots[0]?.layers).toEqual([
      expect.objectContaining({ id: first.placement?.layerId, x: 125, y: 90, scaleX: 0.5,
        source: { kind: 'asset', assetId: first.result.assetId } }),
      expect.objectContaining({ id: next.placement?.layerId }),
    ]);
    expect(saved.assets).toHaveLength(1);
    expect(await assetEntries(h.projectRoot)).toHaveLength(1);
  });

  it('dedupes when the same snapshot PNG is committed twice', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const service = h.createService({ previewStore: previewStore(confirmed) });
    const first = await service.commit(request(h, confirmed));
    expect(first.ok && first.result.status).toBe('imported');
    // The onProjectSaved callback advanced the snapshot; re-read current.
    const second = await service.commit(request(h, confirmed));
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('second commit should succeed');
    expect(second.result.status).toBe('duplicate');
    expect(second.projectChanged).toBe(false);
    expect(second.baseRevision).toBe(first.ok ? first.savedRevision : -1);
    expect(second.savedRevision).toBe(first.ok ? first.savedRevision : -1);
    expect(h.current.revision).toBe(first.ok ? first.savedRevision : -1);
    const files = await assetEntries(h.projectRoot);
    expect(files).toHaveLength(1);
  });

  it('rejects a non-latest confirmed preview (STALE_PREVIEW)', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    // Store treats PREVIEW_ID as latest; pin a different requestId.
    const service = h.createService({ previewStore: previewStore(confirmed) });
    const stale = request(h, confirmed);
    stale.confirmedPreviewRequestId = '27000000-0000-4000-8000-00000000dead';
    const response = await service.commit(stale);
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('stale preview must fail');
    expect(response.error.code).toBe('STALE_PREVIEW');
  });

  it('rejects a source identity mismatch (SOURCE_MISMATCH)', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const service = h.createService({ previewStore: previewStore(confirmed) });
    const mismatched = request(h, confirmed);
    mismatched.source = { basename: 'other.fla', sha256: 'c'.repeat(64) };
    const response = await service.commit(mismatched);
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('source mismatch must fail');
    expect(response.error.code).toBe('SOURCE_MISMATCH');
  });

  it.each([
    {
      field: 'render target id',
      change: (value: FlaRenderTarget) => ({
        ...value,
        renderTargetId: 'fla-render-target-0000000000000002',
      }),
    },
    {
      field: 'target kind',
      change: (value: FlaRenderTarget) => ({ ...value, kind: 'scene' as const }),
    },
    {
      field: 'display label',
      change: (value: FlaRenderTarget) => ({ ...value, userLabel: 'Other symbol' }),
    },
    {
      field: 'source library item',
      change: (value: FlaRenderTarget) => ({ ...value, sourceLibraryItemName: 'other-item' }),
    },
    {
      field: 'source timeline index',
      change: (value: FlaRenderTarget) => ({ ...value, sourceTimelineIndex: 2 }),
    },
    {
      field: 'source symbol name',
      change: (value: FlaRenderTarget) => ({ ...value, sourceSymbolName: 'other-symbol' }),
    },
    {
      field: 'frame count',
      change: (value: FlaRenderTarget) => ({ ...value, frameCount: 3 }),
    },
    {
      field: 'compatibility state',
      change: (value: FlaRenderTarget) => ({ ...value, compatibility: ['exact'] }),
    },
    {
      field: 'selected frame',
      change: (value: FlaRenderTarget) => ({ ...value, selectedFrameIndex: 1 }),
    },
  ])('rejects a changed $field before any project or file mutation', async ({ change }) => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(
      png,
      sha256,
      target('Snapshot', {
        frameCount: 2,
        selectedFrameIndex: 0,
        sourceLibraryItemName: 'library-symbol',
        sourceTimelineIndex: 1,
        sourceSymbolName: 'symbol-one',
      }),
    );

    await expectTargetMismatchRejectedWithoutMutation(
      h,
      confirmed,
      FlaRenderTargetSchema.parse(change(confirmed.target)),
    );
  });

  it('rolls back when a post-save fault is injected', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const service = h.createService({
      previewStore: previewStore(confirmed),
      faults: {
        beforeProjectSave: () => {
          throw new Error('injected save fault');
        },
      },
    });
    const response = await service.commit(request(h, confirmed));
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('faulted commit must fail');
    // Either the atomic save failed or rollback was triggered; no asset must persist.
    const files = await assetEntries(h.projectRoot);
    expect(files).toHaveLength(0);
  });

  it('surfaces ROLLBACK_FAILED with residualPaths when cleanup fails (R005)', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const fs = new AssetImportFileSystemService({
      beforeFlaCleanupRemove: () => {
        throw new Error('simulated locked file');
      },
    });
    const service = new FlaStaticSnapshotCommitService({
      projectService: h.projectService,
      getCurrentProjectSnapshot: () => h.current,
      previewStore: previewStore(confirmed),
      fileSystem: fs,
      faults: {
        beforeProjectSave: () => {
          throw new Error('injected save fault');
        },
      },
    });
    const response = await service.commit(request(h, confirmed));
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('expected failure');
    expect(response.error.code).toBe('ROLLBACK_FAILED');
    expect(response.error.residualPaths?.length).toBeGreaterThan(0);
  });

  it('rolls back the linked target when afterFlaFinalize throws (R006)', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const fs = new AssetImportFileSystemService({
      afterFlaFinalize: () => {
        throw new Error('injected post-finalize fault');
      },
    });
    const service = new FlaStaticSnapshotCommitService({
      projectService: h.projectService,
      getCurrentProjectSnapshot: () => h.current,
      previewStore: previewStore(confirmed),
      fileSystem: fs,
    });
    const response = await service.commit(request(h, confirmed));
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('expected failure');
    expect(response.error.code).toBe('ASSET_COMMIT_FAILED');
    expect(await assetEntries(h.projectRoot)).toHaveLength(0);
  });

  it('does not delete a pre-existing colliding file when link fails (R006)', async () => {
    const h = await harness();
    const { png, sha256 } = makePng(8, 8);
    const confirmed = confirmedPreview(png, sha256);
    const sentinel = 'pre-existing-asset-must-survive';
    let collidingPath = '';
    const fs = new AssetImportFileSystemService({
      beforeFlaFinalize: async (context) => {
        collidingPath = context.targetPath;
        await writeFile(context.targetPath, sentinel, 'utf8');
      },
    });
    const service = new FlaStaticSnapshotCommitService({
      projectService: h.projectService,
      getCurrentProjectSnapshot: () => h.current,
      previewStore: previewStore(confirmed),
      fileSystem: fs,
    });
    const response = await service.commit(request(h, confirmed));
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('expected failure');
    expect(response.error.code).toBe('ASSET_COMMIT_FAILED');
    expect(collidingPath).not.toBe('');
    await expect(readFile(collidingPath, 'utf8')).resolves.toBe(sentinel);
    const files = await assetEntries(h.projectRoot);
    expect(files).toEqual([path.basename(collidingPath)]);
  });
});
