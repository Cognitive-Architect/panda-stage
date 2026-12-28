/**
 * V2-R2 Frame Sequence — commit path tests (R2-G / R2-D end-to-end).
 *
 * Exercises FlaFrameSequenceCommitService with a real ProjectService
 * (on a temp project) and an in-memory fake sequence store. Verifies
 * the multi-asset commit, dedup, STALE_SEQUENCE guard, and rollback
 * on a post-save fault. The FLA source bytes are never touched here —
 * the commit consumes only the confirmed sequence bytes supplied by
 * the sequence store.
 *
 * R2-D end-to-end coverage: one test in this file drives a real
 * FlaFrameSequenceService to completion, then exercises the
 * R2-G commit path including the STALE_SEQUENCE guard.
 */

import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { ShotService } from '../../src/domain/services/ShotService';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtemp, readdir, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { AssetImportFileSystemService } from '../../src/main/services/AssetImportFileSystemService';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { HashService } from '../../src/main/services/HashService';
import { ProjectService } from '../../src/main/services/ProjectService';
import {
  FlaFrameSequenceCommitService,
  type FlaFrameSequenceCommitFaultInjector,
  type FlaFrameSequenceStore,
  type FlaFrameSequenceAnimationContext,
} from '../../src/main/services/FlaFrameSequenceCommitService';
import {
  FlaFrameSequenceService,
  type ConfirmedSequenceFrame,
} from '../../src/main/services/fla-frame-sequence-service';
import {
  FlaFrameSequenceCommitRequestSchema,
  type FlaFrameSequenceCommitRequest,
} from '../../src/shared/fla-frame-sequence-api';
import type {
  FlaStaticSnapshotRasterizeInput,
  FlaStaticSnapshotRasterizeOutput,
  FlaStaticSnapshotRasterizer,
} from '../../src/main/services/fla-static-snapshot-render-session';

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
const SESSION_ID = '28000000-0000-4000-8000-0000000000d1';
const SEQ_REQ = '28000000-0000-4000-8000-0000000000d2';
const SEQ_REQ_2 = '28000000-0000-4000-8000-0000000000d3';
const TARGET_ID = 'fla-render-target-0000000000000a01';
const SOURCE = { basename: 'attack.fla', sha256: 'a'.repeat(64) };
const ANIMATION_CONTEXT: FlaFrameSequenceAnimationContext = {
  source: SOURCE,
  originalSourceSha256: 'b'.repeat(64),
  sourceFps: 12,
  documentCanvas: { width: 1920, height: 1080 },
  target: { renderTargetId: TARGET_ID, kind: 'graphic-symbol', userLabel: 'Attack', sourceLibraryItemName: '动作/Attack', frameCount: 24 },
};

function makeFrame(
  frameIndex: number,
  fill = 0,
  width = 8,
  height = 8,
  sourceViewport = { x: 0, y: 0, width, height },
): ConfirmedSequenceFrame {
  const buffer = createRgbaPng(width, height, fill);
  return {
    frameIndex,
    sequenceOrdinal: frameIndex,
    sourceViewport,
    pngBytes: new Uint8Array(buffer),
    sha256: createHash('sha256').update(buffer).digest('hex'),
    width,
    height,
    pixelCount: width * height,
    byteLength: buffer.length,
    frameWallClockMs: 1,
    receivedAt: 0,
  };
}

function fakeSequenceStore(frames: ConfirmedSequenceFrame[]): FlaFrameSequenceStore {
  return {
    isLatestAcceptedSequence: (sid, id) => sid === SESSION_ID && id === SEQ_REQ,
    getConfirmedSequence: (id) => (id === SEQ_REQ ? frames : null),
    releaseSequence: () => undefined,
  };
}

interface Harness {
  projectRoot: string;
  projectService: ProjectService;
  createService: (options?: {
    sequenceStore?: FlaFrameSequenceStore;
    faults?: FlaFrameSequenceCommitFaultInjector;
    hashService?: HashService;
    getAnimationContext?: (
      sessionId: string,
      renderTargetId: string,
    ) => Promise<FlaFrameSequenceAnimationContext | null>;
  }) => FlaFrameSequenceCommitService;
  current: { project: ReturnType<typeof ProjectSchema.parse>; revision: number };
  setCurrent: (project: ReturnType<typeof ProjectSchema.parse>, revision: number) => void;
}

async function harness(): Promise<Harness> {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-fla-seq-'));
  TEMP_DIRS.push(parent);
  const projectRoot = path.join(parent, 'FLA Sequence Test.pandastage');
  let idIndex = 0;
  const nextId = () => `28000000-0000-4000-8000-${String(idIndex++ + 1).padStart(12, '0')}`;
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
  const created = await projectService.create(projectRoot, { name: 'FLA Sequence Test' });
  current.project = created.project;
  current.revision = 0;
  const createService: Harness['createService'] = (options = {}) =>
    new FlaFrameSequenceCommitService({
      projectService,
      getCurrentProjectSnapshot: (root) => (root === projectRoot ? current : null),
      getAnimationContext: options.getAnimationContext ?? (async (sessionId, renderTargetId) =>
        sessionId === SESSION_ID && renderTargetId === TARGET_ID
          ? ANIMATION_CONTEXT
          : null),
      sequenceStore: options.sequenceStore ?? fakeSequenceStore([]),
      ...(options.faults ? { faults: options.faults } : {}),
      ...(options.hashService ? { hashService: options.hashService } : {}),
    });
  return {
    projectRoot,
    projectService,
    createService,
    current,
    setCurrent: (project, revision) => {
      current.project = project;
      current.revision = revision;
    },
  };
}

function request(
  h: Harness,
  frames: ConfirmedSequenceFrame[],
  overrides?: {
    confirmedSequenceRequestId?: string;
    importAsAnimation?: boolean;
    animationName?: string;
  },
): FlaFrameSequenceCommitRequest {
  const start = frames[0]?.frameIndex ?? 0;
  const end = frames[frames.length - 1]?.frameIndex ?? 0;
  return FlaFrameSequenceCommitRequestSchema.parse({
    format: 'fla-frame-sequence-commit',
    version: 1,
    projectRoot: h.projectRoot,
    project: h.current.project,
    baseRevision: h.current.revision,
    sessionId: SESSION_ID,
    confirmedSequenceRequestId: overrides?.confirmedSequenceRequestId ?? SEQ_REQ,
    importAsAnimation: overrides?.importAsAnimation ?? false,
    ...(overrides?.animationName ? { animationName: overrides.animationName } : {}),
    source: SOURCE,
    range: { renderTargetId: TARGET_ID, startFrameIndex: start, endFrameIndex: end },
    sequence: {
      requestId: overrides?.confirmedSequenceRequestId ?? SEQ_REQ,
      sha256EachFrame: frames.map((f) => f.sha256),
      widthEachFrame: frames.map((f) => f.width),
      heightEachFrame: frames.map((f) => f.height),
      byteLengthEachFrame: frames.map((f) => f.byteLength),
      targetRenderTargetIdEachFrame: frames.map(() => TARGET_ID),
    },
    confirmed: true,
  });
}

async function assetEntries(projectRoot: string): Promise<string[]> {
  return (await readdir(path.join(projectRoot, 'assets'))).sort();
}

afterEach(async () => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('R2-G frame sequence commit: happy path', () => {
  it('fits the union of all frame bounds at one scale on the first placement', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Pan', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0), makeFrame(1, 0, 8, 8, { x: 3832, y: 0, width: 8, height: 8 })];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const response = await service.commit({ ...request(h, frames, { importAsAnimation: true }), placement: { shotId } });
    expect(response).toMatchObject({ ok: true, project: { shots: [{ layers: [{ scaleX: 0.5, scaleY: 0.5 }] }] } });
  });

  it('applies the audition box to the union, even when individual frames are tiny', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Pan', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0), makeFrame(1, 0, 8, 8, { x: 3832, y: 0, width: 8, height: 8 })];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const response = await service.commit({ ...request(h, frames, { importAsAnimation: true }), placement: { shotId, position: { x: 275, y: 413 }, fit: { width: 768, height: 400 } } });
    expect(response).toMatchObject({ ok: true, project: { shots: [{ layers: [{ x: 275, y: 413, scaleX: 0.2, scaleY: 0.2 }] }] } });
  });

  it('saves the verified animation directly to a shot and leaves no frames on rejected placement', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Arrival', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0, 0, 8, 8), makeFrame(1, 0, 9, 8)];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const input = request(h, frames, { importAsAnimation: true });
    expect((await service.commit({ ...input, placement: { shotId, startTimeMs: 4000 } })).ok).toBe(false);
    expect(await assetEntries(h.projectRoot)).toHaveLength(0);
    expect(h.current.revision).toBe(0);
    const response = await service.commit({ ...input, placement: { shotId, startTimeMs: 500 } });
    expect(response).toMatchObject({ ok: true, savedRevision: 1, placement: { shotId, layerId: expect.any(String) } });
    if (!response.ok) throw Error('Expected completed placement.');
    const saved = (await h.projectService.open(h.projectRoot)).project;
    expect(saved.shots[0]?.layers).toMatchObject([{ id: response.placement?.layerId, startTimeMs: 500,
      source: { kind: 'animation', animationId: saved.animations[0]!.id } }]);
    expect(saved.animations[0]!.frames).toHaveLength(2);
  });

  it('recovers the exact reserved animation placement without another definition or revision', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Arrival', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0), makeFrame(1)];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const requestedLayerId = '27000000-0000-4000-8000-0000000000f1';
    const placement = { shotId, requestedLayerId, startTimeMs: 500 };
    const first = await service.commit({ ...request(h, frames, { importAsAnimation: true }), placement });
    expect(first).toMatchObject({ ok: true, savedRevision: 1, placement: { shotId, layerId: requestedLayerId } });
    const saved = (await h.projectService.open(h.projectRoot)).project;
    const retry = await service.commit({ ...request(h, frames, { importAsAnimation: true }), placement: { ...placement, recoverOnly: true } });
    expect(retry).toMatchObject({ ok: true, projectChanged: false, savedRevision: 1, placement: { shotId, layerId: requestedLayerId } });
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
    const absent = await service.commit({ ...request(h, frames, { importAsAnimation: true }),
      placement: { ...placement, requestedLayerId: '27000000-0000-4000-8000-0000000000f2', recoverOnly: true } });
    expect(absent.ok).toBe(false);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
  });

  it.each(['cloud-only', 'unknown'] as const)('does not hash a saved sequence dependency whose availability is %s', async availability => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Arrival', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0, 1), makeFrame(1, 2)];
    const placement = { shotId, requestedLayerId: '27000000-0000-4000-8000-0000000000f1' };
    expect((await h.createService({ sequenceStore: fakeSequenceStore(frames) })
      .commit({ ...request(h, frames, { importAsAnimation: true }), placement })).ok).toBe(true);
    const saved = (await h.projectService.open(h.projectRoot)).project;
    const hash = new HashService(), checked = vi.spyOn(hash, 'hashFile');
    const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue(availability);
    try {
      const result = await h.createService({ sequenceStore: fakeSequenceStore(frames), hashService: hash })
        .commit({ ...request(h, frames, { importAsAnimation: true }), placement: { ...placement, recoverOnly: true } });
      expect(result.ok).toBe(false);
      expect(checked).not.toHaveBeenCalled();
      expect(locality).toHaveBeenCalledWith(path.join(h.projectRoot, saved.assets[0]!.relativePath));
      expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
    } finally { locality.mockRestore(); }
  });

  it('rechecks availability of previously hashed dependencies before reporting a recovered placement', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Arrival', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0, 1), makeFrame(1, 2)];
    const placement = { shotId, requestedLayerId: '27000000-0000-4000-8000-0000000000f1' };
    expect((await h.createService({ sequenceStore: fakeSequenceStore(frames) })
      .commit({ ...request(h, frames, { importAsAnimation: true }), placement })).ok).toBe(true);
    const saved = (await h.projectService.open(h.projectRoot)).project;
    const hash = new HashService(), original = hash.hashFile.bind(hash);
    let evicted = false;
    const first = path.basename(saved.assets[0]!.relativePath);
    const checked = vi.spyOn(hash, 'hashFile').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (path.basename(args[0]) !== first) evicted = true;
      return result;
    });
    const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file =>
      evicted && path.basename(file) === first ? 'cloud-only' : 'local');
    try {
      const result = await h.createService({ sequenceStore: fakeSequenceStore(frames), hashService: hash })
        .commit({ ...request(h, frames, { importAsAnimation: true }), placement: { ...placement, recoverOnly: true } });
      expect(result.ok).toBe(false);
      expect(checked).toHaveBeenCalledTimes(2);
      expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
    } finally { locality.mockRestore(); }
  });

  it('cannot recover after an earlier saved frame is changed while checking a later one', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Arrival', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0, 1), makeFrame(1, 2)];
    const placement = { shotId, requestedLayerId: '27000000-0000-4000-8000-0000000000f1' };
    const first = await h.createService({ sequenceStore: fakeSequenceStore(frames) })
      .commit({ ...request(h, frames, { importAsAnimation: true }), placement });
    expect(first.ok).toBe(true);
    const saved = (await h.projectService.open(h.projectRoot)).project;
    expect(saved.assets).toHaveLength(2);
    const firstPath = path.join(h.projectRoot, saved.assets[0]!.relativePath);
    const secondPath = path.join(h.projectRoot, saved.assets[1]!.relativePath);
    const hash = new HashService(), original = hash.hashFile.bind(hash);
    const checked = vi.spyOn(hash, 'hashFile').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (path.basename(args[0]) === path.basename(secondPath)) await writeFile(firstPath, 'changed earlier frame');
      return result;
    });
    const retry = await h.createService({ sequenceStore: fakeSequenceStore(frames), hashService: hash })
      .commit({ ...request(h, frames, { importAsAnimation: true }), placement: { ...placement, recoverOnly: true } });
    expect(retry.ok).toBe(false);
    expect(checked).toHaveBeenCalledTimes(2);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
  });

  // Creating symlinks on Windows may require developer mode.
  it.skipIf(process.platform === 'win32')('does not read a reserved sequence frame replaced by an out-of-project symbolic link', async () => {
    const h = await harness();
    h.setCurrent(new ShotService().create(h.current.project, { name: 'Arrival', durationMs: 3000 }), 0);
    const shotId = h.current.project.shots[0]!.id;
    const frames = [makeFrame(0, 1), makeFrame(1, 2)];
    const placement = { shotId, requestedLayerId: '27000000-0000-4000-8000-0000000000f1' };
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    expect((await service.commit({ ...request(h, frames, { importAsAnimation: true }), placement })).ok).toBe(true);
    const saved = (await h.projectService.open(h.projectRoot)).project;
    const outside = path.join(path.dirname(h.projectRoot), 'outside.png');
    const assetPath = path.join(h.projectRoot, saved.assets[0]!.relativePath);
    await writeFile(outside, await readFile(assetPath));
    await rm(assetPath);
    await symlink(outside, assetPath);
    const hash = new HashService(), checked = vi.spyOn(hash, 'hashFile');
    const result = await h.createService({ sequenceStore: fakeSequenceStore(frames), hashService: hash })
      .commit({ ...request(h, frames, { importAsAnimation: true }), placement: { ...placement, recoverOnly: true } });
    expect(result.ok).toBe(false);
    expect(checked).not.toHaveBeenCalled();
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
  });

  it('inserts an explicit timeline sequence at the captured frame without changing an inactive Take', async () => {
    const h = await harness();
    const seeded = new ShotService().create(h.current.project, { name: 'Arrival', durationMs: 3000 });
    const shotId = seeded.shots[0]!.id;
    const fork = editShotTake(seeded, shotId, { kind: 'fork', name: '另版' });
    h.setCurrent(fork, 0);
    const inactiveId = fork.shotTakes![0]!.takes.find(row => row.id !== fork.shotTakes![0]!.activeId)!.id;
    const frames = [makeFrame(0,0,8,8), makeFrame(1,0,8,8)];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const input = request(h, frames, { importAsAnimation: true });
    expect((await service.commit({ ...input, placement: { shotId, startTimeMs: 3000, timelineInsert: true } })).ok).toBe(false);
    expect(await assetEntries(h.projectRoot)).toHaveLength(0);
    const placed = await service.commit({ ...input, placement: { shotId, startTimeMs: 500, timelineInsert: true } });
    if (!placed.ok) throw Error(placed.error.message);
    expect(placed.project.shots[0]!.layers).toMatchObject([{ startTimeMs: 500 }]);
    expect(editShotTake(placed.project, shotId, { kind: 'switch', takeId: inactiveId }).shots[0]).toEqual(seeded.shots[0]);
  });

  it('imports 3 frames and one formal animation in one revision', async () => {
    const h = await harness();
    const frames = [makeFrame(0, 0, 8, 8), makeFrame(1, 0, 9, 8), makeFrame(2, 0, 8, 9)];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const r = await service.commit(request(h, frames, {
      importAsAnimation: true,
      animationName: 'Walk cycle',
    }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.projectChanged).toBe(true);
      expect(r.savedRevision).toBe(1);
      expect(r.result.items).toHaveLength(3);
      expect(r.result.summary.requestedFrameCount).toBe(3);
      expect(r.result.summary.importedCount).toBe(3);
      expect(r.result.summary.duplicateCount).toBe(0);
      expect(r.result.summary.netNewImageAssetCount).toBe(3);
      expect(r.result.items.map((i) => i.frameIndex)).toEqual([0, 1, 2]);
      expect(r.result.items.every((i) => i.status === 'imported')).toBe(true);
      // R2-F: items are ordered by frameIndex ascending.
      expect(r.result.items[0]?.frameIndex).toBe(0);
      expect(r.result.items[1]?.frameIndex).toBe(1);
      expect(r.result.items[2]?.frameIndex).toBe(2);
      expect(r.project.animations).toHaveLength(1);
      expect(r.project.animations[0]?.source.sha256).toBe(
        ANIMATION_CONTEXT.originalSourceSha256,
      );
      expect(r.project.animations[0]?.source.sourceFps).toBe(12);
      expect(r.project.animations[0]?.source.targetName).toBe('Attack');
      expect(r.project.animations[0]?.source.sourceLibraryItemName).toBe('动作/Attack');
      expect(r.project.animations[0]?.name).toBe('Walk cycle');
      expect(r.project.animations[0]?.durationMs).toBe(250);
      expect(r.project.animations[0]?.frames.map((frame) => frame.sourceFrameIndex))
        .toEqual([0, 1, 2]);
      expect(r.project.animations[0]?.frames.every((frame) => frame.createdBySequenceImport))
        .toBe(true);
    }
    const entries = await assetEntries(h.projectRoot);
    expect(entries).toHaveLength(3);
    // File names reflect the source stem + render target + frame index.
    for (const e of entries) {
      expect(e).toMatch(/^attack-.*-frame\d{4}\.png$/u);
    }
  });

  it('dedups: 2 of 3 frames are reused, 1 is new', async () => {
    const h = await harness();
    // Commit a single-frame sequence first to seed an existing ImageAsset.
    const firstFrame = makeFrame(0, 0, 8, 8);
    const firstService = h.createService({ sequenceStore: fakeSequenceStore([firstFrame]) });
    const r1 = await firstService.commit(request(h, [firstFrame]));
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.result.summary.importedCount).toBe(1);
    }
    // Now commit a 3-frame sequence where the first frame reuses
    // the previously-imported asset (same sha256, same width/height),
    // and the next two frames are genuinely new (different widths).
    const frame0 = makeFrame(0, 0, 8, 8);  // same bytes as firstFrame
    const frame1 = makeFrame(1, 0, 9, 8);
    const frame2 = makeFrame(2, 0, 8, 9);
    const secondService = h.createService({ sequenceStore: fakeSequenceStore([frame0, frame1, frame2]) });
    const r2 = await secondService.commit(request(h, [frame0, frame1, frame2]));
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.result.summary.importedCount).toBe(2);
      expect(r2.result.summary.duplicateCount).toBe(1);
      expect(r2.result.summary.netNewImageAssetCount).toBe(2);
      expect(r2.result.items[0]?.status).toBe('duplicate');
      expect(r2.result.items[1]?.status).toBe('imported');
      expect(r2.result.items[2]?.status).toBe('imported');
    }
    const entries = await assetEntries(h.projectRoot);
    expect(entries).toHaveLength(3);
  });

  it('commits a 60-frame scene as a regular animation and reopens its full range', async () => {
    const h = await harness();
    const start = 300;
    const frames = Array.from({ length: 60 }, (_, ordinal) => ({
      ...makeFrame(start + ordinal, 0, 8 + ordinal, 8, { x: ordinal, y: -10, width: 8 + ordinal, height: 8 }),
      sequenceOrdinal: ordinal,
    }));
    const service = h.createService({
      sequenceStore: fakeSequenceStore(frames),
      getAnimationContext: async () => ({
        ...ANIMATION_CONTEXT,
        sourceFps: 24,
        target: { ...ANIMATION_CONTEXT.target, kind: 'scene', userLabel: '主场景 · 第 1 帧', frameCount: 400 },
      }),
    });
    const result = await service.commit(request(h, frames, { importAsAnimation: true }));
    if (!result.ok) throw new Error(result.error.message);
    expect(result).toMatchObject({ ok: true, savedRevision: 1 });
    const { project } = await h.projectService.open(h.projectRoot);
    const animation = project.animations[0];
    expect(animation).not.toHaveProperty('kind');
    expect(animation).toMatchObject({
      name: 'attack · 主场景 · 第 301–360 帧', durationMs: 2500,
      source: {
        targetName: '主场景', targetKind: 'scene', startFrameIndex: 300, endFrameIndex: 359, sourceFps: 24,
        canvas: { width: 126, height: 8 }, anchor: { x: 0, y: -10 },
      },
    });
    expect(animation?.frames.map((frame) => frame.sourceFrameIndex)).toEqual(frames.map((frame) => frame.frameIndex));
    expect(animation?.frames.at(-1)).toMatchObject({
      ordinal: 59, sourceFrameIndex: 359, offset: { x: 59, y: 0 }, sha256: frames[59]!.sha256,
    });
    expect(await assetEntries(h.projectRoot)).toHaveLength(60);
  });

  it('deduplicates repeated frames inside the same sequence while preserving timing entries', async () => {
    const h = await harness();
    const frames = [makeFrame(0, 0, 8, 8), makeFrame(1, 0, 8, 8)];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const response = await service.commit(request(h, frames, { importAsAnimation: true }));

    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.result.summary.importedCount).toBe(1);
      expect(response.result.summary.duplicateCount).toBe(1);
      expect(response.project.assets.filter((asset) => asset.kind === 'image'))
        .toHaveLength(1);
      expect(response.project.animations[0]?.frames.map((frame) => frame.assetId))
        .toEqual([response.project.animations[0]?.frames[0]?.assetId,
          response.project.animations[0]?.frames[0]?.assetId]);
      expect(response.project.animations[0]?.frames.map((frame) => frame.createdBySequenceImport))
        .toEqual([true, false]);
      expect(response.project.animations[0]?.frames.map((frame) => frame.startMs))
        .toEqual([0, 1_000 / 12]);
    }
    expect(await assetEntries(h.projectRoot)).toHaveLength(1);
  });

  it('stores the renderer-provided per-frame viewport on one common animation canvas', async () => {
    const h = await harness();
    const frames = [
      makeFrame(0, 1, 8, 8, { x: -12, y: 4, width: 8, height: 8 }),
      makeFrame(1, 2, 8, 8, { x: -4, y: 0, width: 8, height: 8 }),
    ];
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const response = await service.commit(
      request(h, frames, { importAsAnimation: true }),
    );

    expect(response.ok).toBe(true);
    if (response.ok) {
      const animation = response.project.animations[0]!;
      expect(animation.source.anchor).toEqual({ x: -12, y: 0 });
      expect(animation.source.canvas).toEqual({ width: 16, height: 12 });
      expect(animation.frames.map((frame) => frame.offset)).toEqual([
        { x: 0, y: 4 },
        { x: 8, y: 0 },
      ]);
      expect(animation.frames.map((frame) => frame.sourceViewport)).toEqual([
        { x: -12, y: 4, width: 8, height: 8 },
        { x: -4, y: 0, width: 8, height: 8 },
      ]);
    }
  });

  it('rejects animation mode without verified FPS or trusted frame viewports before file writes', async () => {
    const noFpsHarness = await harness();
    const frame = makeFrame(0);
    const noFps = noFpsHarness.createService({
      sequenceStore: fakeSequenceStore([frame]),
      getAnimationContext: async () => ({
        ...ANIMATION_CONTEXT,
        sourceFps: 0,
      }),
    });
    const noFpsResponse = await noFps.commit(
      request(noFpsHarness, [frame], { importAsAnimation: true }),
    );
    expect(noFpsResponse.ok).toBe(false);
    if (!noFpsResponse.ok) expect(noFpsResponse.error.code).toBe('SOURCE_MISMATCH');
    expect(await assetEntries(noFpsHarness.projectRoot)).toHaveLength(0);

    const noViewportHarness = await harness();
    const noViewportFrame = { ...makeFrame(0) };
    delete noViewportFrame.sourceViewport;
    const noViewport = noViewportHarness.createService({
      sequenceStore: fakeSequenceStore([noViewportFrame]),
    });
    const noViewportResponse = await noViewport.commit(
      request(noViewportHarness, [noViewportFrame], { importAsAnimation: true }),
    );
    expect(noViewportResponse.ok).toBe(false);
    if (!noViewportResponse.ok) expect(noViewportResponse.error.code).toBe('TARGET_UNSUPPORTED');
    expect(await assetEntries(noViewportHarness.projectRoot)).toHaveLength(0);
  });

  it('keeps ordinary PNG sequence import available when source FPS is unknown', async () => {
    const h = await harness();
    const frame = makeFrame(0);
    delete frame.sourceViewport;
    const service = h.createService({
      sequenceStore: fakeSequenceStore([frame]),
      getAnimationContext: async () => ({
        ...ANIMATION_CONTEXT,
        sourceFps: 0,
      }),
    });

    const response = await service.commit(request(h, [frame]));

    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.project.animations).toEqual([]);
      expect(response.project.assets.filter((asset) => asset.kind === 'image'))
        .toHaveLength(1);
    }
    expect(await assetEntries(h.projectRoot)).toHaveLength(1);
  });

  it('creates and saves an animation when every frame PNG is already present', async () => {
    const h = await harness();
    const frame = makeFrame(0, 0, 8, 8);
    const firstService = h.createService({ sequenceStore: fakeSequenceStore([frame]) });
    const first = await firstService.commit(request(h, [frame], { importAsAnimation: true }));
    expect(first.ok).toBe(true);

    const duplicateService = h.createService({ sequenceStore: fakeSequenceStore([frame]) });
    const duplicate = await duplicateService.commit(request(h, [frame], { importAsAnimation: true }));

    expect(duplicate.ok).toBe(true);
    if (duplicate.ok) {
      expect(duplicate.projectChanged).toBe(true);
      expect(duplicate.savedRevision).toBe(2);
      expect(duplicate.result.summary.importedCount).toBe(0);
      expect(duplicate.result.summary.duplicateCount).toBe(1);
      expect(duplicate.project.animations).toHaveLength(2);
    }
    expect(await assetEntries(h.projectRoot)).toHaveLength(1);
  });
});

describe('R2-G frame sequence commit: R2-D stale guard', () => {
  it('STALE_SEQUENCE when confirmedSequenceRequestId is not the latest', async () => {
    const h = await harness();
    const store: FlaFrameSequenceStore = {
      isLatestAcceptedSequence: () => false,
      getConfirmedSequence: () => [makeFrame(0, 0x10)],
      releaseSequence: () => undefined,
    };
    const service = h.createService({ sequenceStore: store });
    const r = await service.commit(request(h, [makeFrame(0, 0x10)]));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('STALE_SEQUENCE');
      expect(r.error.message).toContain('no longer the latest');
    }
  });

  // The unused-variable on `service` below is intentional: the
  // service variable in the previous test was kept for symmetry
  // with the next ones. ESLint no-unused-vars is disabled at the
  // top of this describe block.

  it('STALE_SEQUENCE when confirmed bytes have been released', async () => {
    const h = await harness();
    const store: FlaFrameSequenceStore = {
      isLatestAcceptedSequence: () => true,
      getConfirmedSequence: () => null,
      releaseSequence: () => undefined,
    };
    const service = h.createService({ sequenceStore: store });
    const r = await service.commit(request(h, [makeFrame(0, 0x10)]));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('STALE_SEQUENCE');
      expect(r.error.message).toContain('expired');
    }
  });

  it('STALE_SEQUENCE when per-frame sha256 echo does not match confirmed bytes', async () => {
    const h = await harness();
    const realFrame = makeFrame(0, 0x10);
    const store = fakeSequenceStore([realFrame]);
    const service = h.createService({ sequenceStore: store });
    // Build a request whose echoed sha256 differs from the
    // confirmed bytes. We bypass request() to avoid the schema
    // enforcing the same sha256 each side.
    const real = request(h, [realFrame]);
    const forged = {
      ...real,
      sequence: {
        ...real.sequence,
        sha256EachFrame: ['b'.repeat(64)],
      },
    };
    const r = await service.commit(forged);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('STALE_SEQUENCE');
    }
  });

  it('STALE_PROJECT_REVISION when baseRevision does not match the live Project', async () => {
    const h = await harness();
    const frames = [makeFrame(0, 0x10)];
    const real = request(h, frames);
    const forged = { ...real, baseRevision: real.baseRevision + 5 };
    const service = h.createService({ sequenceStore: fakeSequenceStore(frames) });
    const r = await service.commit(forged);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('STALE_PROJECT_REVISION');
    }
  });

  it('COMMIT_BUSY when the same sessionId is committing twice', async () => {
    const h = await harness();
    const frames = [makeFrame(0, 0, 8, 8)];
    const store = fakeSequenceStore(frames);
    // Hold the first commit open by gating the save on a
    // never-resolving promise. The second commit, on the same
    // service and sessionId, must observe the activeSessions
    // set and reject with COMMIT_BUSY before any state mutation.
    let resolveSave: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { resolveSave = resolve; });
    const service = h.createService({
      sequenceStore: store,
      faults: {
        beforeProjectSave: () => gate,
      },
    });
    const first = service.commit(request(h, frames));
    // Give the first commit a microtask to enter the activeSessions set.
    await Promise.resolve();
    await Promise.resolve();
    const second = await service.commit(request(h, frames));
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('COMMIT_BUSY');
    }
    if (resolveSave) resolveSave();
    await first;
  });
});

describe('R2-G frame sequence commit: rollback', () => {
  it('rollback when beforeProjectSave throws: no half-written Project', async () => {
    const h = await harness();
    const frames = [makeFrame(0, 0x10), makeFrame(1, 0x20)];
    const store = fakeSequenceStore(frames);
    const service = h.createService({
      sequenceStore: store,
      faults: {
        beforeProjectSave: () => {
          throw new Error('disk full');
        },
      },
    });
    const r = await service.commit(request(h, frames));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('ASSET_COMMIT_FAILED');
    }
    // No asset files left on disk after rollback.
    const entries = await assetEntries(h.projectRoot);
    expect(entries).toEqual([]);
    // Project revision is still 0 (no save happened).
    expect(h.current.revision).toBe(0);
  });

  it('surfaces ROLLBACK_FAILED with residualPaths when cleanup fails (R005)', async () => {
    const h = await harness();
    const frames = [makeFrame(0, 1), makeFrame(1, 2)];
    const store = fakeSequenceStore(frames);
    const fs = new AssetImportFileSystemService({
      beforeFlaCleanupRemove: () => {
        throw new Error('simulated locked file');
      },
    });
    const service = new FlaFrameSequenceCommitService({
      projectService: h.projectService,
      getCurrentProjectSnapshot: () => h.current,
      getAnimationContext: async () => ANIMATION_CONTEXT,
      sequenceStore: store,
      fileSystem: fs,
      faults: {
        beforeProjectSave: () => {
          throw new Error('disk full');
        },
      },
    });
    const r = await service.commit(request(h, frames));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('ROLLBACK_FAILED');
      expect(r.error.residualPaths?.length).toBeGreaterThan(0);
    }
  });
});

describe('R2-G frame sequence commit: R2-D end-to-end via R2-C service', () => {
  it('drives a real R2-C sequence to completion, then commits; a follow-up commit of a superseded sequence is rejected with STALE_SEQUENCE', async () => {
    const h = await harness();
    // 1) Drive a real R2-C sequence. Use a rasterizer that auto-
    //    resolves and returns valid PNG bytes for each frame.
    const rasterizer: FlaStaticSnapshotRasterizer = {
      rasterize: async (input: FlaStaticSnapshotRasterizeInput): Promise<FlaStaticSnapshotRasterizeOutput> => {
        // input is consumed only for its identity in the test (we
        // do not look at the SVG). Mark it read so the linter is
        // happy without disabling the rule.
        void input;
        const buffer = createRgbaPng(8, 8, 0);
        return {
          pngBytes: new Uint8Array(buffer),
          width: 8,
          height: 8,
          pixelCount: 64,
        };
      },
      cancel: () => true,
      close: () => undefined,
    };
    const sequenceService = new FlaFrameSequenceService({ rasterizer });
    const range = { renderTargetId: TARGET_ID, startFrameIndex: 0, endFrameIndex: 1 };
    const r1 = await sequenceService.renderSequence(
      SESSION_ID,
      range,
      [
        { frameIndex: 0, svg: '<svg/>', sourceViewport: { x: 0, y: 0, width: 8, height: 8 } },
        { frameIndex: 1, svg: '<svg/>', sourceViewport: { x: 0, y: 0, width: 8, height: 8 } },
      ],
      { sequenceRequestId: SEQ_REQ },
    );
    expect(r1.ok).toBe(true);
    expect(sequenceService.isLatestAcceptedSequence(SESSION_ID, SEQ_REQ)).toBe(true);
    const confirmed1 = sequenceService.getConfirmedSequence(SEQ_REQ);
    expect(confirmed1).toHaveLength(2);

    // 2) Wire the R2-G commit service to consume the R2-C store
    //    directly. We capture the released requestId so the test
    //    can verify releaseSequence is called on success.
    const released: string[] = [];
    const commitService = new FlaFrameSequenceCommitService({
      projectService: h.projectService,
      getCurrentProjectSnapshot: (root) => (root === h.projectRoot ? h.current : null),
      getAnimationContext: async (sessionId, renderTargetId) =>
        sessionId === SESSION_ID && renderTargetId === TARGET_ID
          ? ANIMATION_CONTEXT
          : null,
      sequenceStore: {
        isLatestAcceptedSequence: (sid, id) => sequenceService.isLatestAcceptedSequence(sid, id),
        getConfirmedSequence: (id) => sequenceService.getConfirmedSequence(id),
        releaseSequence: (id) => {
          released.push(id);
          sequenceService.releaseSequence(id);
        },
      },
    });

    // 3) Build the R2 commit request from the confirmed sequence
    //    echoes (the UI / IPC layer normally constructs this).
    const confirmedReq = request(h, confirmed1!, { importAsAnimation: true });
    const r2 = await commitService.commit(confirmedReq);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.result.summary.importedCount).toBe(1);
      expect(r2.result.summary.duplicateCount).toBe(1);
      expect(r2.result.items).toHaveLength(2);
    }
    expect(released).toEqual([SEQ_REQ]);

    // 4) After commit, the R2-C store has been released; any
    //    follow-up commit for the same requestId is rejected.
    const r3 = await commitService.commit(confirmedReq);
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.error.code).toBe('STALE_SEQUENCE');
    }

    // 5) A new sequence supersedes the previous one. The old
    //    requestId's confirmed bytes have been dropped; the new
    //    requestId is now the latest.
    const r4 = await sequenceService.renderSequence(
      SESSION_ID,
      range,
      [
        { frameIndex: 0, svg: '<svg/>', sourceViewport: { x: 0, y: 0, width: 8, height: 8 } },
        { frameIndex: 1, svg: '<svg/>', sourceViewport: { x: 0, y: 0, width: 8, height: 8 } },
      ],
      { sequenceRequestId: SEQ_REQ_2 },
    );
    expect(r4.ok).toBe(true);
    expect(sequenceService.isLatestAcceptedSequence(SESSION_ID, SEQ_REQ)).toBe(false);
    expect(sequenceService.isLatestAcceptedSequence(SESSION_ID, SEQ_REQ_2)).toBe(true);
    expect(sequenceService.getConfirmedSequence(SEQ_REQ)).toBeNull();
    const confirmed2 = sequenceService.getConfirmedSequence(SEQ_REQ_2);
    expect(confirmed2).toHaveLength(2);
  });
});
