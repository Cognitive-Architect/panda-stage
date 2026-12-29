import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adaptivePartsFixture, adaptivePartsSourceRootTransform } from '../helpers/adaptivePartsFixtures';
import {
  FlaGraphicStructureSchema,
  CharacterService,
  LayerService,
  ProjectSchema,
  ShotService,
  decomposeSvgToEditableShapeRegions,
  reconstructFlaGraphicStructure,
  sameAuthoredStructure,
  type FlaGraphicStructure,
  type Project,
} from '../../src/domain';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { FlaGraphicInstanceCommitService } from '../../src/main/services/FlaGraphicInstanceCommitService';
import { HashService } from '../../src/main/services/HashService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type {
  FlaGraphicBatchBitmap,
  FlaGraphicDefinitionFrameBatch,
  FlaPartPreviewService,
} from '../../src/main/services/FlaPartPreviewService';

const temporaryRoots: string[] = [];
const OPEN_INSTANCE_ID = 42;
const OCCURRENCE_ID = 'occ-0123456789abcdef01234567';
const SECOND_OCCURRENCE_ID = 'occ-abcdef0123456789abcdef01';
const THIRD_OCCURRENCE_ID = 'occ-00112233445566778899aabb';
const SECOND_UNIT_ID = 'part-1123456789abcdef';
const THIRD_UNIT_ID = 'part-2123456789abcdef';

function frameBatch(overrides: {
  occurrenceId?: string;
  sourceAddress?: string;
  drawOrder?: number;
  firstFrame?: string;
  lastFrame?: string | null;
} = {}): FlaGraphicDefinitionFrameBatch {
  const frames = [0, 1].map((ordinal) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><path d="M0 0h12v12H0z" fill="${ordinal ? '#2555aa' : '#f03a55'}"/></svg>`;
    const bytes = Buffer.from(svg, 'utf8');
    return {
      ordinal,
      sourceFrameIndex: ordinal,
      svg,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.byteLength,
      width: 12,
      height: 12,
      sourceViewport: { x: ordinal * 2, y: 0, width: 12, height: 12 },
    };
  });
  return {
    plan: {} as FlaGraphicDefinitionFrameBatch['plan'],
    unit: {
      occurrenceId: overrides.occurrenceId ?? OCCURRENCE_ID,
      sourceAddress: overrides.sourceAddress ?? 'DOMDocument.xml/timeline[0]/layer[0]/frame[0]/instance[0]',
      adapterIdentity: 'Walk',
      drawOrder: overrides.drawOrder ?? 3,
      sourceFrame: {
        firstFrame: overrides.firstFrame ?? '1',
        playbackMode: 'loop',
        lastFrame: overrides.lastFrame ?? null,
      },
      worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 4, ty: 2 },
    } as unknown as FlaGraphicDefinitionFrameBatch['unit'],
    source: { basename: 'walk.fla', rawSha256: 'a'.repeat(64), normalizedSha256: 'b'.repeat(64) },
    target: {
      renderTargetId: 'fla-render-target-graphic-0001',
      name: 'Walk',
      sourceLibraryItemName: '角色/Walk',
      frameCount: frames.length,
      sourceFps: 12,
      stageWidth: 1_920,
      stageHeight: 1_080,
      documentWidth: 1_920,
      documentHeight: 1_080,
    },
    frames,
    groupEditPreview: {
      version: 1,
      source: {
        sha256: 'b'.repeat(64),
        outerOccurrenceId: overrides.occurrenceId ?? OCCURRENCE_ID,
        outerSourceAddress: overrides.sourceAddress ?? 'DOMDocument.xml/timeline[0]/layer[0]/frame[0]/instance[0]',
        graphicSymbolName: 'Walk',
      },
      frameIndex: 0,
      frameOrigin: { x: 0, y: 0 },
      frameCanvas: { width: 12, height: 12 },
      group: {
        groupId: 'group-1',
        sourceAddress: 'LIBRARY/Walk/layer[0]/frame[0]/group[0]',
        worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        canvasTransform: { a: 1, b: 0, c: 0, d: 1, tx: -6, ty: -6 },
      },
      background: null,
      foreground: null,
      children: [{
        sourceAddress: 'LIBRARY/Walk/layer[0]/frame[0]/group[0]/member[0]',
        parentGroupSourceAddress: 'LIBRARY/Walk/layer[0]/frame[0]/group[0]',
        kind: 'shape',
        sourceIdentity: 'shape-a',
        localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        artwork: {
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><path d="M0 0h12v12H0z" fill="#f03a55"/></svg>',
          viewBox: { x: 0, y: 0, width: 12, height: 12 },
        },
      }],
    },
  };
}

interface Harness {
  projectRoot: string;
  projectService: ProjectService;
  current: { project: Project; revision: number; openInstanceId: number };
  service: FlaGraphicInstanceCommitService;
  batchStructure: { current: FlaGraphicStructure | undefined };
  batchBitmaps: { current: readonly FlaGraphicBatchBitmap[] | undefined };
  batchFallbacks: { current: FlaGraphicDefinitionFrameBatch['fallbacks'] };
  partPreviewService: FlaPartPreviewService;
}

async function harness(
  hashService?: HashService,
  sourceLastFrame: string | null = null,
  sourceFirstFrame = '1',
): Promise<Harness> {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-fla-graphic-'));
  temporaryRoots.push(parent);
  const projectRoot = path.join(parent, 'FLA Graphic Test.pandastage');
  let idIndex = 0;
  const createProjectId = () => `28000000-0000-4000-8000-${String(++idIndex).padStart(12, '0')}`;
  const current = { project: undefined as unknown as Project, revision: 0, openInstanceId: OPEN_INSTANCE_ID };
  const projectService = new ProjectService({
    createId: createProjectId,
    now: () => new Date('2026-08-19T04:00:00.000Z'),
    onProjectSaved: (root, project, revision) => {
      if (root === projectRoot && revision !== undefined) {
        current.project = project;
        current.revision = revision;
      }
    },
  });
  const created = await projectService.create(projectRoot, { name: 'FLA Graphic Test' });
  const project = ProjectSchema.parse({
    ...created.project,
    shots: [{
      id: randomUUID(),
      name: 'Graphic import shot',
      durationMs: 10_000,
      defaultSubtitleStyleId: created.project.subtitleStyles[0]!.id,
      dialogues: [],
      audioClips: [],
      timelineEvents: [],
      layers: [],
      backgroundLayerId: null,
    }],
  });
  await projectService.save(projectRoot, project, 0);
  current.project = project;
  current.revision = 0;
  const batchStructure: { current: FlaGraphicStructure | undefined } = { current: undefined };
  const batchBitmaps: { current: readonly FlaGraphicBatchBitmap[] | undefined } = { current: undefined };
  const batchFallbacks: Harness['batchFallbacks'] = { current: undefined };
  const withStructure = (batch: FlaGraphicDefinitionFrameBatch): FlaGraphicDefinitionFrameBatch => ({
    ...batch,
    ...(batchStructure.current ? { structure: batchStructure.current } : {}),
    ...(batchBitmaps.current ? { bitmaps: batchBitmaps.current } : {}),
    ...(batchFallbacks.current ? { fallbacks: batchFallbacks.current } : {}),
  });
  const partPreviewService = {
    getPlan: vi.fn(() => ({ capability: 'GRAPHIC_INSTANCES_READY', poseIdentity: 'c'.repeat(64) })),
    buildGraphicDefinitionFrameBatch: vi.fn(async (identity: { unitId: string }) => ({
      ok: true as const,
      batch: withStructure(identity.unitId === SECOND_UNIT_ID
        ? frameBatch({
            occurrenceId: SECOND_OCCURRENCE_ID,
            sourceAddress: 'DOMDocument.xml/timeline[0]/layer[0]/frame[0]/instance[1]',
            drawOrder: 1,
          })
        : identity.unitId === THIRD_UNIT_ID
          ? frameBatch({
              occurrenceId: THIRD_OCCURRENCE_ID,
              sourceAddress: 'DOMDocument.xml/timeline[0]/layer[0]/frame[0]/instance[2]',
              drawOrder: 2,
            })
          : frameBatch({ firstFrame: sourceFirstFrame, lastFrame: sourceLastFrame })),
    })),
  } as unknown as FlaPartPreviewService;
  const service = new FlaGraphicInstanceCommitService({
    projectService,
    partPreviewService,
    getCurrentProjectSnapshot: (root) => root === projectRoot ? current : null,
    onProjectRollback: (_root, previous) => {
      current.project = previous.project;
      current.revision = previous.revision;
    },
    ...(hashService ? { hashService } : {}),
  });
  return { projectRoot, projectService, current, service, batchStructure, batchBitmaps, batchFallbacks, partPreviewService };
}

function commitRequest(h: Harness, baseRevision: number, unitId = 'part-0123456789abcdef') {
  const shot = h.current.project.shots[0]!;
  return {
    format: 'fla-graphic-instance-commit',
    version: 1,
    requestId: randomUUID(),
    projectRoot: h.projectRoot,
    projectId: h.current.project.id,
    baseRevision,
    openInstanceId: OPEN_INSTANCE_ID,
    ...(shot ? { shotId: shot.id } : {}),
    startTimeMs: 0,
    plan: {
      sessionId: '28000000-0000-4000-8000-000000000101',
      planId: '28000000-0000-4000-8000-000000000102',
      generation: 1,
      poseIdentity: 'c'.repeat(64),
      unitId,
    },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('FLA Graphic instance commit', () => {
  it('blocks a rollback-failed session even with a new generation, before any further writes (#1107)', async () => {
    const hash = new HashService();
    const h = await harness({
      hashBytes: (bytes: Uint8Array) => hash.hashBytes(bytes),
      hashFile: async () => ({ algorithm: 'sha256', hex: 'f'.repeat(64), bytes: 0 }),
    } as HashService);
    const write = ProjectFileSystemService.prototype.writeProjectFileAtomically;
    const writes = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically')
      .mockImplementationOnce(write).mockRejectedValueOnce(new Error('rollback disk failure'));
    const request = commitRequest(h, 0);
    const result = await h.service.commit(request);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected incomplete rollback');
    expect(result.error.code).toBe('ROLLBACK_FAILED');
    const renders = vi.mocked(h.partPreviewService.buildGraphicDefinitionFrameBatch).mock.calls.length;
    const repeated = await h.service.commit({ ...request, plan: { ...request.plan, generation: 2 } });
    expect(repeated.ok).toBe(false);
    if (repeated.ok) throw new Error('Recovery-failed session must not commit again');
    expect(repeated.error.code).toBe('ROLLBACK_FAILED');
    expect(writes).toHaveBeenCalledTimes(2);
    expect(h.partPreviewService.buildGraphicDefinitionFrameBatch).toHaveBeenCalledTimes(renders);
  });
  it.each([
    { dirty: false, hasShot: false },
    { dirty: true, hasShot: false },
    { dirty: false, hasShot: true },
    { dirty: true, hasShot: true },
  ])('imports and reopens dirty=$dirty hasShot=$hasShot without a separate save (#1105)', async ({ dirty, hasShot }) => {
    const h = await harness();
    if (!hasShot) {
      h.current.project = ProjectSchema.parse({ ...h.current.project, shots: [] });
      await h.projectService.save(h.projectRoot, h.current.project, 0);
    }
    if (dirty) {
      h.current.project = ProjectSchema.parse({ ...h.current.project, name: 'Unsaved project title' });
      h.current.revision += 1;
    }
    const saves = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically');
    const result = await h.service.commit(commitRequest(h, h.current.revision));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    expect(saves).toHaveBeenCalledTimes(1);
    expect(result.project.animations).toHaveLength(1);
    expect(result.project.assets.filter((a) => a.kind === 'image' && a.flaGraphicFrame)).toHaveLength(2);
    expect(result.layerId === null).toBe(!hasShot);
    expect(result.project.shots.flatMap((s) => s.layers)).toHaveLength(hasShot ? 1 : 0);
    expect(result.project.name).toBe(dirty ? 'Unsaved project title' : 'FLA Graphic Test');
    const reopened = await h.projectService.open(h.projectRoot);
    expect(reopened.project).toEqual(result.project);
    // Definition-only reuse does not add files or require a Shot on the next click.
    if (!hasShot) {
      const files = await readdir(path.join(h.projectRoot, 'assets'));
      const repeated = await h.service.commit(commitRequest(h, result.savedRevision));
      expect(repeated.ok && repeated.projectChanged).toBe(false);
      expect(repeated.ok && repeated.layerId).toBe(null);
      expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual(files);
    }
  });

  it('rejects a stale editor revision, then uses the latest snapshot with the same preview plan', async () => {
    const h = await harness();
    const request = commitRequest(h, 0);
    h.current.project = ProjectSchema.parse({ ...h.current.project, name: 'Newer edit' });
    h.current.revision = 1;
    const stale = await h.service.commit(request);
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error('Expected stale revision rejection');
    expect(stale.error.code).toBe('STALE_PROJECT_REVISION');
    const result = await h.service.commit({ ...request, baseRevision: 1 });
    expect(result.ok && result.project.name).toBe('Newer edit');
    expect((await h.projectService.open(h.projectRoot)).project.name).toBe('Newer edit');
  });

  it('keeps dirty work and rolls back staged resources on save failure, then retries the same plan', async () => {
    const h = await harness();
    h.current.project = ProjectSchema.parse({ ...h.current.project, name: 'Keep unsaved work', shots: [] });
    h.current.revision = 1;
    const dirtyProject = structuredClone(h.current.project);
    const disk = (await h.projectService.open(h.projectRoot)).project;
    const files = await readdir(path.join(h.projectRoot, 'assets'));
    vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically').mockRejectedValueOnce(new Error('disk full'));
    const result = await h.service.commit(commitRequest(h, 1));
    expect(result.ok).toBe(false);
    expect(h.current.project).toEqual(dirtyProject);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(disk);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual(files);
    const retried = await h.service.commit(commitRequest(h, 1));
    expect(retried.ok && retried.project.name).toBe('Keep unsaved work');
    expect(retried.ok && retried.layerId).toBe(null);
  });

  it('preserves unsaved edits and supports retry after a post-save validation rollback', async () => {
    const hash = new HashService();
    const hashFile = vi.fn().mockResolvedValueOnce({ algorithm: 'sha256', hex: 'f'.repeat(64), bytes: 0 })
      .mockImplementation((filePath: string) => hash.hashFile(filePath));
    const h = await harness({ hashBytes: (bytes: Uint8Array) => hash.hashBytes(bytes), hashFile } as unknown as HashService);
    h.current.project = ProjectSchema.parse({ ...h.current.project, name: 'Unsaved after rollback', shots: [] });
    h.current.revision = 1;
    const dirty = structuredClone(h.current.project);
    const disk = (await h.projectService.open(h.projectRoot)).project;
    const files = await readdir(path.join(h.projectRoot, 'assets'));
    const result = await h.service.commit(commitRequest(h, 1));
    expect(result.ok).toBe(false);
    expect(h.current.project).toEqual(dirty);
    expect(h.current.revision).toBe(1);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(disk);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual(files);
    const retry = await h.service.commit(commitRequest(h, 1));
    expect(retry.ok && retry.project.name).toBe('Unsaved after rollback');
  });

  it('refuses a different open instance or invalid plan without writing resources', async () => {
    const h = await harness();
    const request = commitRequest(h, 0);
    const files = await readdir(path.join(h.projectRoot, 'assets'));
    h.current.openInstanceId += 1;
    const wrongSession = await h.service.commit(request);
    expect(wrongSession.ok).toBe(false);
    if (wrongSession.ok) throw new Error('Expected session rejection');
    expect(wrongSession.error.code).toBe('STALE_PROJECT_REVISION');
    h.current.openInstanceId = OPEN_INSTANCE_ID;
    vi.spyOn(h.partPreviewService, 'buildGraphicDefinitionFrameBatch').mockResolvedValueOnce({
      ok: false, code: 'STALE_PLAN', message: 'Source or preview plan changed. Prepare preview again.',
    });
    const stalePlan = await h.service.commit(request);
    expect(stalePlan.ok).toBe(false);
    if (stalePlan.ok) throw new Error('Expected plan rejection');
    expect(stalePlan.error.code).toBe('STALE_PLAN');
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual(files);
  });

  it('rolls back resources if the source/plan expires at the atomic save boundary', async () => {
    const h = await harness();
    const baseline = (await h.projectService.open(h.projectRoot)).project;
    const files = await readdir(path.join(h.projectRoot, 'assets'));
    vi.spyOn(h.partPreviewService, 'getPlan')
      .mockReturnValueOnce({ capability: 'GRAPHIC_INSTANCES_READY', poseIdentity: 'c'.repeat(64) } as ReturnType<FlaPartPreviewService['getPlan']>)
      .mockReturnValue(null);
    const result = await h.service.commit(commitRequest(h, 0));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected expired plan rejection');
    expect(result.error.code).toBe('STALE_PLAN');
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(baseline);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual(files);
  });

  it('saves one editable reusable Definition and layer, then reuses the same occurrence', async () => {
    const h = await harness();
    const first = await h.service.commit(commitRequest(h, 0));

    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.projectChanged).toBe(true);
    expect(first.groupEditPreview?.children).toHaveLength(1);
    expect(first.savedRevision).toBe(1);
    expect(first.project.animations).toHaveLength(1);
    expect(first.project.animations[0]).not.toHaveProperty('groupEditPreview');
    expect(first.project).not.toHaveProperty('groupEditPreview');
    expect(first.project.animations[0]).toMatchObject({ kind: 'fla-graphic', source: { targetName: 'Walk', sourceLibraryItemName: '角色/Walk' } });
    expect(first.project.animations[0]?.frames.every((frame) => !frame.createdBySequenceImport)).toBe(true);
    expect(first.project.shots[0]?.layers.at(-1)).toMatchObject({
      source: {
        kind: 'animation',
        animationId: first.animationId,
        flaOccurrence: { occurrenceId: OCCURRENCE_ID, drawOrder: 3 },
      },
      animationFirstFrame: 1,
      animationPlayback: { mode: 'loop', endBehavior: 'hold' },
    });
    expect(first.project.assets.filter((asset) => asset.kind === 'image' && asset.flaGraphicFrame)).toHaveLength(2);
    const reopened = await h.projectService.open(h.projectRoot);
    expect(reopened.project).toEqual(first.project);
    const transformed = new LayerService().updateTransform(
      reopened.project,
      reopened.project.shots[0]!.id,
      first.layerId!,
      { x: 1_000, y: 600, scale: 1.25, rotationDeg: 15, opacity: 0.9, flipX: false },
    );
    expect(transformed.shots[0]!.layers.at(-1)).toMatchObject({
      x: 1_000,
      y: 600,
      scaleX: 1.25,
      scaleY: 1.25,
      rotationDeg: 15,
      source: { flaOccurrence: { occurrenceId: OCCURRENCE_ID, drawOrder: 3 } },
    });

    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.error.message);
    expect(second.projectChanged).toBe(true);
    expect(second.project.shots[0]!.layers.find((layer) => layer.id === first.layerId)?.zIndex).toBe(0);
    expect(second.project.shots[0]!.layers.find((layer) => layer.id === second.layerId)?.zIndex).toBe(1);
    expect(second.project.shots[0]!.layers.find((layer) => layer.id === first.layerId)?.source)
      .toMatchObject({ kind: 'animation', flaOccurrence: { occurrenceId: OCCURRENCE_ID, drawOrder: 3 } });
    expect(second.project.shots[0]!.layers.find((layer) => layer.id === second.layerId)?.source)
      .toMatchObject({ kind: 'animation', flaOccurrence: { occurrenceId: SECOND_OCCURRENCE_ID, drawOrder: 1 } });
    expect(second.project.animations).toHaveLength(1);
    expect(second.project.shots[0]!.layers).toHaveLength(first.project.shots[0]!.layers.length + 1);

    const third = await h.service.commit(commitRequest(h, 2, SECOND_UNIT_ID));
    expect(third.ok).toBe(true);
    if (!third.ok) throw new Error(third.error.message);
    expect(third.projectChanged).toBe(false);
    expect(third.layerId).toBe(second.layerId);
    expect(third.project.animations).toHaveLength(1);
    expect(third.project.shots[0]!.layers).toHaveLength(second.project.shots[0]!.layers.length);
  });

  it('resolves the exact reserved Graphic placement after losing its receipt', async () => {
    const h = await harness();
    const requestedLayerId = randomUUID();
    const first = await h.service.commit({ ...commitRequest(h, 0), placement: { requestedLayerId } });
    expect(first).toMatchObject({ ok: true, projectChanged: true, layerId: requestedLayerId });
    const saved = (await h.projectService.open(h.projectRoot)).project;
    const recovered = await h.service.commit({ ...commitRequest(h, 1), placement: { requestedLayerId, recoverOnly: true } });
    expect(recovered).toMatchObject({ ok: true, projectChanged: false, layerId: requestedLayerId, savedRevision: 1 });
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
    const wrong = await h.service.commit({ ...commitRequest(h, 1, SECOND_UNIT_ID), placement: { requestedLayerId, recoverOnly: true } });
    expect(wrong.ok).toBe(false);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
  });

  it('does not certify a Graphic if an earlier dependency changes while hashing a later one', async () => {
    const hash = new HashService(), original = hash.hashFile.bind(hash);
    const h = await harness(hash);
    const requestedLayerId = randomUUID();
    expect((await h.service.commit({ ...commitRequest(h, 0), placement: { requestedLayerId } })).ok).toBe(true);
    const saved = (await h.projectService.open(h.projectRoot)).project;
    let firstPath: string | undefined;
    const checked = vi.spyOn(hash, 'hashFile').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!firstPath) firstPath = args[0];
      else if (firstPath !== args[0]) await writeFile(firstPath, 'changed earlier dependency');
      return result;
    });
    expect((await h.service.commit({ ...commitRequest(h, 1), placement: { requestedLayerId, recoverOnly: true } })).ok).toBe(false);
    expect(checked).toHaveBeenCalledTimes(2);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(saved);
  });

  it('inserts the same definition at a distinct explicitly previewed timeline time, while ordinary reimport still reuses the occurrence', async () => {
    const h = await harness();
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw Error(first.error.message);
    const second = await h.service.commit({ ...commitRequest(h, 1), startTimeMs: 500, insertNewInstance: true });
    if (!second.ok) throw Error(second.error.message);
    expect(second.animationId).toBe(first.animationId);
    expect(second.layerId).not.toBe(first.layerId);
    expect(second.savedRevision).toBe(2);
    expect(second.project.shots[0]!.layers).toHaveLength(2);
    expect(second.project.shots[0]!.layers.find(row => row.id === second.layerId)).toMatchObject({ startTimeMs: 500 });
    expect(second.project.shots[0]!.layers.find(row => row.id === first.layerId)).toEqual(first.project.shots[0]!.layers[0]);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(second.project);
  });

  it('does not upgrade a shared legacy definition on explicit insertion and preserves inactive Takes and finalized Shots', async () => {
    const h = await harness();
    const initial = await h.service.commit(commitRequest(h, 0));
    if (!initial.ok) throw Error(initial.error.message);
    const shotId = initial.project.shots[0]!.id;
    const fork = editShotTake(initial.project, shotId, { kind: 'fork', name: '另版' });
    await h.projectService.save(h.projectRoot, fork, 2);
    const inactiveId = fork.shotTakes![0]!.takes.find(row => row.id !== fork.shotTakes![0]!.activeId)!.id;
    h.batchStructure.current = sampleStructure();
    const inserted = await h.service.commit({ ...commitRequest(h, 2), startTimeMs: 500, insertNewInstance: true });
    if (!inserted.ok) throw Error(inserted.error.message);
    expect(inserted.animationId).not.toBe(initial.animationId);
    expect(inserted.project.animations.find(row => row.id === initial.animationId)).toEqual(initial.project.animations[0]);
    const inactive = editShotTake(inserted.project, shotId, { kind: 'switch', takeId: inactiveId });
    expect(inactive.shots[0]).toEqual(initial.project.shots[0]);
    const finalized = editShotApproval(inserted.project, shotId, 'finalize');
    await h.projectService.save(h.projectRoot, finalized, 4);
    const assets = await readdir(path.join(h.projectRoot, 'assets'));
    const denied = await h.service.commit({ ...commitRequest(h, 4), startTimeMs: 750, insertNewInstance: true });
    expect(denied.ok).toBe(false);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(finalized);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual(assets);
  });

  it('atomically places the Graphic into one actor Part or its exact attachment key without creating a standalone layer', async () => {
    const h = await harness();
    const initial = await h.service.commit(commitRequest(h, 0));
    if (!initial.ok) throw Error(initial.error.message);
    const frameAsset = initial.project.assets.find(row => row.kind === 'image')!;
    const part = adaptivePartsFixture(frameAsset.id)[0]!;
    if (frameAsset.kind !== 'image') throw Error('fixture');
    const seeded = new CharacterService().createAdaptiveParts(initial.project, {
      name: '演员', sourceRootTransform: adaptivePartsSourceRootTransform(),
      parts: [{ ...part, imageMapping: { sourceWidth: frameAsset.width, sourceHeight: frameAsset.height,
        crop: { x: 0, y: 0, width: frameAsset.width, height: frameAsset.height }, exportScale: 1 } }],
    });
    const actor = seeded.characters.at(-1)!, shotId = seeded.shots[0]!.id;
    const placed = new LayerService().createFromAdaptiveCharacter(seeded, shotId, actor.id, { x: 200, y: 300 });
    await h.projectService.save(h.projectRoot, placed.project, 2);
    const before = h.current.project;
    const replacement = { layerId: placed.layer.id, partId: part.partId, autoKey: false };
    vi.mocked(h.partPreviewService.buildGraphicDefinitionFrameBatch).mockResolvedValueOnce({
      ok: true, batch: { ...frameBatch(), requiresFullFrame: true },
    });
    const withheld = await h.service.commit({ ...commitRequest(h, 2), partReplacement: replacement });
    expect(withheld).toMatchObject({ ok: false, error: {
      code: 'UNSUPPORTED_SOURCE', message: expect.stringMatching(/换件.*分层.*保留/),
    } });
    expect(h.current.project).toEqual(before);
    expect(h.current.revision).toBe(2);
    const batch = { ...frameBatch(), structure: sampleStructure() };
    h.batchStructure.current = batch.structure;
    vi.mocked(h.partPreviewService.buildGraphicDefinitionFrameBatch).mockResolvedValueOnce({
      ok: true, batch: { ...batch, source: { ...batch.source, rawSha256: 'd'.repeat(64), normalizedSha256: 'e'.repeat(64) } },
    });
    const applied = await h.service.commit({ ...commitRequest(h, 2), partReplacement: replacement });
    if (!applied.ok) throw Error(applied.error.message);
    expect(applied.savedRevision).toBe(3);
    expect(applied.animationId).not.toBe(initial.animationId);
    expect(applied.project.animations).toHaveLength(2);
    expect(applied.project.characters).toEqual(before.characters);
    expect(applied.project.shots[0]!.layers).toHaveLength(before.shots[0]!.layers.length);
    expect(applied.project.shots[0]!.layers.find(row => row.id === placed.layer.id)?.characterPartOverrides?.[part.partId])
      .toMatchObject({ visual: { source: { kind: 'fla-graphic', animationId: applied.animationId } } });
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(applied.project);
    const keyed = await h.service.commit({ ...commitRequest(h, 3), startTimeMs: 500,
      partReplacement: { ...replacement, autoKey: true } });
    if (!keyed.ok) throw Error(keyed.error.message);
    expect(keyed.savedRevision).toBe(4);
    expect(keyed.project.shots[0]!.layers).toEqual(applied.project.shots[0]!.layers);
    expect(keyed.project.shots[0]!.timelineEvents).toMatchObject([{ type: 'character-part-attachment', layerId: placed.layer.id,
      partId: part.partId, startMs: 500 }]);
    const assets = await readdir(path.join(h.projectRoot, 'assets'));
    vi.mocked(h.partPreviewService.buildGraphicDefinitionFrameBatch).mockResolvedValueOnce({
      ok: true, batch: { ...batch, source: { ...batch.source, rawSha256: 'f'.repeat(64), normalizedSha256: '1'.repeat(64) } },
    });
    const invalid = await h.service.commit({ ...commitRequest(h, 4), partReplacement: { ...replacement, partId: randomUUID() } });
    expect(invalid.ok).toBe(false);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(keyed.project);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual(assets);
  });

  it('places a Graphic at a trial location once and does not move an already edited occurrence on reuse', async () => {
    const h = await harness();
    const placement = { position: { x: 428, y: 643 }, initialScale: 0.63 };
    const first = await h.service.commit({ ...commitRequest(h, 0), placement });
    if (!first.ok) throw new Error(first.error.message);
    const expected = { id: first.layerId, x: 428, y: 643, scaleX: 0.63, scaleY: 0.63 };
    expect(first.project.shots[0]!.layers.at(-1)).toMatchObject(expected);
    const reused = await h.service.commit({ ...commitRequest(h, 1), placement: { position: { x: 100, y: 100 } } });
    expect(reused).toMatchObject({ ok: true, projectChanged: false, layerId: first.layerId });
    const reopened = await h.projectService.open(h.projectRoot);
    expect(reopened.project.shots[0]!.layers.at(-1)).toMatchObject(expected);
  });

  it('places a tiny Graphic at the layer limit when the default trial box would scale it too far', async () => {
    const h = await harness();
    const placed = await h.service.commit({ ...commitRequest(h, 0), placement: {
      position: { x: 960, y: 540 }, fit: { width: 1248, height: 702 },
    } });
    if (!placed.ok) throw new Error(placed.error.message);
    const reopened = await h.projectService.open(h.projectRoot);
    expect(reopened.project.shots[0]!.layers.at(-1)).toMatchObject({ x: 960, y: 540, scaleX: 20, scaleY: 20 });
  });

  it('fits a trial box to the actual Graphic canvas before saving', async () => {
    const h = await harness();
    const first = await h.service.commit({ ...commitRequest(h, 0), placement: {
      position: { x: 612, y: 428 }, fit: { width: 64, height: 32 },
    } });
    if (!first.ok) throw new Error(first.error.message);
    const definition = first.project.animations[0]!;
    const layer = first.project.shots[0]!.layers.at(-1)!;
    const canvas = definition.source.canvas;
    expect(layer).toMatchObject({ x: 612, y: 428 });
    expect(layer.scaleX).toBeCloseTo(Math.min(64 / canvas.width, 32 / canvas.height));
    expect(layer.scaleY).toBe(layer.scaleX);
  });

  it('preserves manually reordered and interleaved existing layers when another occurrence is imported', async () => {
    const h = await harness();
    const layerService = new LayerService();
    const first = await h.service.commit(commitRequest(h, 0));
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error.message);
    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.error.message);

    const shot = second.project.shots[0]!;
    const interleaved = layerService.createFromAnimation(second.project, shot.id, {
      animationId: first.animationId,
      position: { x: 20, y: 20 },
      startTimeMs: 0,
      firstFrameIndex: 1,
      playback: { mode: 'loop', endBehavior: 'hold' },
    });
    const plainLayerId = interleaved.layer.id;
    const manuallyReordered = layerService.reorder(
      interleaved.project,
      shot.id,
      second.layerId!,
      'back',
    );
    await h.projectService.save(h.projectRoot, manuallyReordered, 2);
    const orderBefore = h.current.project.shots[0]!.layers
      .slice()
      .sort((left, right) => left.zIndex - right.zIndex)
      .map((layer) => layer.id);
    expect(orderBefore).toEqual([second.layerId, first.layerId, plainLayerId]);

    const third = await h.service.commit(commitRequest(h, 2, THIRD_UNIT_ID));
    expect(third.ok).toBe(true);
    if (!third.ok) throw new Error(third.error.message);
    const afterLayers = third.project.shots[0]!.layers;
    const orderAfter = afterLayers
      .filter((layer) => layer.id !== third.layerId)
      .slice()
      .sort((left, right) => left.zIndex - right.zIndex)
      .map((layer) => layer.id);
    expect(orderAfter).toEqual(orderBefore);
    expect(afterLayers.find((layer) => layer.id === third.layerId)?.source)
      .toMatchObject({ kind: 'animation', flaOccurrence: { occurrenceId: THIRD_OCCURRENCE_ID, drawOrder: 2 } });
    expect(third.project.animations).toHaveLength(1);
  });

  it('rejects an explicitly truncated lastFrame at the Main commit boundary', async () => {
    const h = await harness(undefined, '0', '0');

    const result = await h.service.commit(commitRequest(h, 0));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('A truncated Graphic range must not be persisted.');
    expect(result.error.code).toBe('TRANSFORM_UNSUPPORTED');
    expect(h.current.revision).toBe(0);
    expect(h.current.project.animations).toHaveLength(0);
    expect(h.current.project.shots[0]!.layers).toHaveLength(0);
  });

  it('rolls the Project back before deleting newly generated frames after a post-save failure', async () => {
    const baseHashService = new HashService();
    const rejectingHashService = {
      hashBytes: (bytes: Uint8Array) => baseHashService.hashBytes(bytes),
      hashFile: async () => ({ algorithm: 'sha256' as const, hex: 'f'.repeat(64), bytes: 0 }),
    } as HashService;
    const h = await harness(rejectingHashService);
    const baselineProject = structuredClone(h.current.project);
    const baselineFiles = new Set(await readdir(path.join(h.projectRoot, 'assets')));

    const result = await h.service.commit(commitRequest(h, 0));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected post-save verification to fail');
    expect(result.error.code).toBe('ASSET_COMMIT_FAILED');
    expect(h.current.project).toEqual(baselineProject);
    expect(h.current.revision).toBe(0);
    const saved = await h.projectService.open(h.projectRoot);
    expect(saved.project).toEqual(baselineProject);
    expect((await readdir(path.join(h.projectRoot, 'assets'))).sort()).toEqual([...baselineFiles].sort());
  });
});

const M = (tx: number, ty: number, scale = 1) => ({ a: scale, b: 0, c: 0, d: scale, tx, ty });

function sampleStructure(extraShapeId = 'shape-a'): FlaGraphicStructure {
  return FlaGraphicStructureSchema.parse({
    version: 1,
    frames: [{
      ordinal: 0,
      layers: [{
        name: 'Body',
        nodes: [{
          type: 'group', id: 'g-outer', sourceAddress: 'LIBRARY/Walk/layer[0]/frame[0]/group[0]',
          drawOrder: 0, groupId: 'outer', localTransform: M(10, 5, 2),
          children: [
            {
              type: 'symbol', id: 'sym-1', sourceAddress: 'LIBRARY/Walk/layer[0]/frame[0]/group[0]/symbol[0]',
              drawOrder: 0, symbolRef: 'Arm', localTransform: M(3, 0), opacity: 0.5,
              children: [{
                type: 'bitmap', id: 'bmp-1', drawOrder: 0, bitmapRef: 'arm.png', localTransform: M(1, 1),
                clipPaths: [{ shapes: [{ shapeId: 'mask-1', worldTransform: M(0, 0) }] }],
              }],
            },
            {
              type: 'symbol', id: 'sym-2', drawOrder: 1, symbolRef: 'Arm', localTransform: M(-3, 0), children: [],
            },
            {
              type: 'opaque', id: 'shape-node', drawOrder: 2, opaqueKind: 'shape',
              sourceRef: extraShapeId, localTransform: M(0, 0),
              fallbackScope: 'frame-crop',
              fallbackViewBox: { x: 0, y: 0, width: 50, height: 50 },
            },
          ],
        }],
      }],
    }],
  });
}

describe('FLA Graphic structured Definition (E1)', () => {
  it('saves the authored tree with the Definition, reloads it, and recomposes parent-local matrices', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure();
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);
    const reopened = await h.projectService.open(h.projectRoot);
    const definition = reopened.project.animations[0]!;
    expect(definition).toMatchObject({ kind: 'fla-graphic' });
    if (!('structure' in definition) || !definition.structure) throw new Error('structure was not persisted');
    expect(definition.structure).toMatchObject({
      version: 1,
      frames: [{
        ordinal: 0,
        layers: [{
          name: 'Body',
          nodes: [{
            type: 'group',
            id: 'g-outer',
            children: [
              { type: 'symbol', id: 'sym-1', symbolRef: 'Arm' },
              { type: 'symbol', id: 'sym-2', symbolRef: 'Arm' },
              {
                type: 'opaque',
                id: 'shape-node',
                opaqueKind: 'shape',
                fallbackAssetId: definition.frames[0]!.assetId,
              },
            ],
          }],
        }],
      }],
    });
    const edited = new LayerService().updateFlaGraphicInstanceTransform(
      reopened.project,
      reopened.project.shots[0]!.id,
      first.layerId!,
      0,
      ['g-outer', 'sym-1', 'bmp-1'],
      { a: 1, b: 0, c: 0, d: 1, tx: 17, ty: -9 },
    );
    expect(edited.animations[0]).toEqual(reopened.project.animations[0]);
    await h.projectService.save(h.projectRoot, edited, first.savedRevision);
    const reopenedEdit = await h.projectService.open(h.projectRoot);
    expect(reopenedEdit.project.shots[0]!.layers.find(
      (layer) => layer.id === first.layerId,
    )?.flaGraphicInstanceTransformOverrides).toEqual({
      '0': {
        '["g-outer","sym-1","bmp-1"]': { a: 1, b: 0, c: 0, d: 1, tx: 17, ty: -9 },
      },
    });
    const flat = reconstructFlaGraphicStructure(definition.structure);
    expect(flat.map((entry) => `${entry.parentId ?? '-'}>${entry.node.id}:${entry.node.type}`)).toEqual([
      '->g-outer:group', 'g-outer>sym-1:symbol', 'sym-1>bmp-1:bitmap',
      'g-outer>sym-2:symbol', 'g-outer>shape-node:opaque',
    ]);
    // Both Arm instances share one Symbol reference.
    expect(flat.filter((entry) => entry.node.type === 'symbol' && entry.node.symbolRef === 'Arm')).toHaveLength(2);
    // outer scale 2 at (10,5); sym-1 local x=3 -> world x = 10 + 2*3 = 16; no double transform.
    expect(flat.find((entry) => entry.node.id === 'sym-1')!.worldTransform).toMatchObject({ a: 2, tx: 16, ty: 5 });
    expect(flat.find((entry) => entry.node.id === 'bmp-1')!.worldTransform).toMatchObject({ a: 2, tx: 18, ty: 7 });
  });

  it('upgrades an SVG-only Definition in place instead of dropping the structure, without a second Layer', async () => {
    const h = await harness();
    const svgOnly = await h.service.commit(commitRequest(h, 0));
    if (!svgOnly.ok) throw new Error(svgOnly.error.message);
    expect(svgOnly.project.animations[0]).not.toHaveProperty('structure');
    const assetCount = svgOnly.project.assets.length;

    h.batchStructure.current = sampleStructure();
    const upgraded = await h.service.commit(commitRequest(h, 1));
    if (!upgraded.ok) throw new Error(upgraded.error.message);
    expect(upgraded.projectChanged).toBe(true);
    expect(upgraded.layerId).toBe(svgOnly.layerId);
    expect(upgraded.animationId).toBe(svgOnly.animationId);
    expect(upgraded.project.animations).toHaveLength(1);
    expect(upgraded.project.assets).toHaveLength(assetCount);
    expect(upgraded.project.shots[0]!.layers).toHaveLength(svgOnly.project.shots[0]!.layers.length);
    expect(upgraded.project.animations[0]).toMatchObject({ structure: { version: 1 } });
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(upgraded.project);
  });

  it('does not merge Definitions whose structures differ even when pictures are identical', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure('shape-a');
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);
    h.batchStructure.current = sampleStructure('shape-b');
    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    if (!second.ok) throw new Error(second.error.message);
    expect(second.animationId).not.toBe(first.animationId);
    expect(second.project.animations).toHaveLength(2);
    expect(second.project.animations.every((animation) => 'structure' in animation && animation.structure)).toBe(true);
  });

  it('keeps legacy SVG-only Definitions valid and rejects a duplicated node id', () => {
    const structure = sampleStructure();
    const duplicated = structuredClone(structure);
    const group = duplicated.frames[0]!.layers[0]!.nodes[0]!;
    if (group.type !== 'group') throw new Error('unexpected sample');
    group.children[1]!.id = 'sym-1';
    expect(FlaGraphicStructureSchema.safeParse(duplicated).success).toBe(false);
    expect(FlaGraphicStructureSchema.safeParse(structure).success).toBe(true);
  });

  it('persists bitmap media into project assets and binds assetId onto structure.bitmap nodes', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure();
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const sha256 = createHash('sha256').update(pngBytes).digest('hex');
    h.batchBitmaps.current = [{
      libraryItemName: 'arm.png',
      width: 1,
      height: 1,
      pngBytes,
      sha256,
    }];

    const result = await h.service.commit(commitRequest(h, 0));
    if (!result.ok) throw new Error(result.error.message);

    const reopened = await h.projectService.open(h.projectRoot);
    const bitmapAsset = reopened.project.assets.find((asset) => asset.kind === 'image' && asset.mimeType === 'image/png');
    expect(bitmapAsset).toBeDefined();
    expect(bitmapAsset?.sha256).toBe(sha256);

    const definition = reopened.project.animations[0]!;
    if (!('structure' in definition) || !definition.structure) throw new Error('structure missing');
    const flat = reconstructFlaGraphicStructure(definition.structure);
    const bitmapNode = flat.find((entry) => entry.node.type === 'bitmap');
    expect(bitmapNode).toBeDefined();
    if (bitmapNode && bitmapNode.node.type === 'bitmap') {
      expect(bitmapNode.node.assetId).toBe(bitmapAsset!.id);
      expect(bitmapNode.node.bitmapRef).toBe('arm.png');
    }

    const diskFiles = await readdir(path.join(h.projectRoot, 'assets'));
    expect(diskFiles.some((f) => f.endsWith('.png'))).toBe(true);
  });

  it('reuses existing project ImageAsset for duplicate bitmaps across instances without creating duplicate files', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure();
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const sha256 = createHash('sha256').update(pngBytes).digest('hex');
    h.batchBitmaps.current = [{
      libraryItemName: 'arm.png',
      width: 1,
      height: 1,
      pngBytes,
      sha256,
    }];

    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);
    const initialPngCount = first.project.assets.filter((a) => a.kind === 'image' && a.mimeType === 'image/png').length;
    expect(initialPngCount).toBe(1);

    // Commit second instance with same bitmap media
    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    if (!second.ok) throw new Error(second.error.message);
    const secondPngCount = second.project.assets.filter((a) => a.kind === 'image' && a.mimeType === 'image/png').length;
    expect(secondPngCount).toBe(1); // Reused without duplicating!
  });

  it('reuses existing Structured Definition on second occurrence even when first Definition has bound storage IDs', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure();
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);
    expect(first.project.animations).toHaveLength(1);
    const firstDef = first.project.animations[0]!;
    if (!('structure' in firstDef) || !firstDef.structure) throw new Error('structure missing');

    // In firstDef.structure, shape-node has fallbackAssetId bound.
    const firstFlat = reconstructFlaGraphicStructure(firstDef.structure);
    const shapeNode = firstFlat.find((e) => e.node.type === 'opaque' && e.node.id === 'shape-node');
    expect(shapeNode).toBeDefined();
    if (shapeNode && shapeNode.node.type === 'opaque') {
      expect(shapeNode.node.fallbackAssetId).toBeDefined();
    }

    // Now commit second occurrence with the original authored sampleStructure() (which has NO fallbackAssetId).
    // Because canonical equality ignores storage-bound fallbackAssetId, it must recognize them as the same Definition!
    h.batchStructure.current = sampleStructure();
    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    if (!second.ok) throw new Error(second.error.message);

    expect(second.animationId).toBe(first.animationId);
    expect(second.project.animations).toHaveLength(1);
    expect(second.project.shots[0]!.layers).toHaveLength(2); // Two layers referencing the same animationId!
  });

  it('places a full-frame Graphic without reusing a legacy structured Definition with identical SVGs', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure();
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);

    const batch: FlaGraphicDefinitionFrameBatch = {
      ...frameBatch({
        occurrenceId: SECOND_OCCURRENCE_ID,
        sourceAddress: 'DOMDocument.xml/timeline[0]/layer[0]/frame[0]/instance[1]',
      }),
      requiresFullFrame: true,
    };
    vi.mocked(h.partPreviewService.buildGraphicDefinitionFrameBatch)
      .mockResolvedValueOnce({ ok: true, batch }).mockResolvedValueOnce({ ok: true, batch });
    const prompted = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    expect(prompted).toMatchObject({ ok: false, error: { code: 'FULL_FRAME_REQUIRED' } });
    expect(h.current.revision).toBe(1);
    expect(h.current.project).toEqual(first.project);
    const second = await h.service.commit({ ...commitRequest(h, 1, SECOND_UNIT_ID), acceptFullFrame: true });
    if (!second.ok) throw new Error(second.error.message);

    expect(second.animationId).not.toBe(first.animationId);
    const reopened = await h.projectService.open(h.projectRoot);
    expect(reopened.project.animations.find(({ id }) => id === first.animationId)).toHaveProperty('structure');
    expect(reopened.project.animations.find(({ id }) => id === second.animationId)).not.toHaveProperty('structure');
    expect(reopened.project.shots[0]!.layers.map(({ source }) => source)).toEqual(expect.arrayContaining([
      expect.objectContaining({ animationId: first.animationId }),
      expect.objectContaining({ animationId: second.animationId }),
    ]));
  });

  it('preserves real structure differences (playbackMode, localTransform) and does not merge definitions', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure();
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);

    // Create a genuinely different authored structure (different playbackMode on sym-1)
    const diffStructure = sampleStructure();
    const sym1 = diffStructure.frames[0]!.layers[0]!.nodes[0]!;
    if (sym1.type !== 'group') throw new Error('unexpected');
    const childSym = sym1.children[0]!;
    if (childSym.type !== 'symbol') throw new Error('unexpected');
    childSym.playbackMode = 'single-frame';
    childSym.firstFrame = '5';

    h.batchStructure.current = diffStructure;
    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    if (!second.ok) throw new Error(second.error.message);

    expect(second.animationId).not.toBe(first.animationId);
    expect(second.project.animations).toHaveLength(2);
  });

  it('ignores storage-bound IDs in sameAuthoredStructure while checking authored semantics', () => {
    const base = sampleStructure();
    const withStorageIds = structuredClone(base);
    const shape = withStorageIds.frames[0]!.layers[0]!.nodes[0]!;
    if (shape.type !== 'group') throw new Error('unexpected');
    const opaqueChild = shape.children[2]!;
    if (opaqueChild.type !== 'opaque') throw new Error('unexpected');
    opaqueChild.fallbackAssetId = 'bound-asset-uuid-12345';

    const sym1 = shape.children[0]!;
    if (sym1.type !== 'symbol') throw new Error('unexpected');
    const bitmapChild = sym1.children![0]!;
    if (bitmapChild.type !== 'bitmap') throw new Error('unexpected');
    bitmapChild.assetId = 'bitmap-asset-uuid-67890';

    expect(sameAuthoredStructure(base, withStorageIds)).toBe(true);

    // A change in localTransform must NOT be equal
    const changedTransform = structuredClone(base);
    const group1 = changedTransform.frames[0]!.layers[0]!.nodes[0]!;
    if (group1.type !== 'group') throw new Error('unexpected');
    const symNode = group1.children[0]!;
    symNode.localTransform = { a: 99, b: 0, c: 0, d: 99, tx: 0, ty: 0 };
    expect(sameAuthoredStructure(base, changedTransform)).toBe(false);

    // A change in symbol playback must NOT be equal
    const changedPlayback = structuredClone(base);
    const group2 = changedPlayback.frames[0]!.layers[0]!.nodes[0]!;
    if (group2.type !== 'group') throw new Error('unexpected');
    const symPlayback = group2.children[0]!;
    if (symPlayback.type !== 'symbol') throw new Error('unexpected');
    symPlayback.playbackMode = 'loop';
    expect(sameAuthoredStructure(base, changedPlayback)).toBe(false);
  });

  it.each([false, true])('refreshes Shape colors on reimport and reuses the Definition (existing paths: %s)', async (hasPaths) => {
    const h = await harness();
    const before = sampleStructure();
    const shapeNode = (structure: FlaGraphicStructure) => {
      const group = structure.frames[0]?.layers[0]?.nodes[0];
      const shape = group?.type === 'group' ? group.children[2] : undefined;
      if (shape?.type !== 'opaque') throw new Error('Missing fixture Shape');
      return shape;
    };
    shapeNode(before).fallbackScope = 'subtree';
    const coveragePathData = ['M0 0L50 0L50 50Z'];
    if (hasPaths) shapeNode(before).coveragePathData = coveragePathData;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50" viewBox="0 0 50 50"><path d="M0 0L50 0L50 50Z"/></svg>';
    h.batchFallbacks.current = [{
      sourceRef: 'shape-a', svg, sha256: createHash('sha256').update(svg).digest('hex'),
      byteLength: Buffer.byteLength(svg), width: 50, height: 50,
    }];
    h.batchStructure.current = before;
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);
    const after = structuredClone(before);
    shapeNode(after).coveragePathData = coveragePathData;
    shapeNode(after).coverageZeroAlphaColors = ['#112233'];
    expect(sameAuthoredStructure(before, after)).toBe(false);

    h.batchStructure.current = after;
    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    if (!second.ok) throw new Error(second.error.message);
    expect(second.animationId).toBe(first.animationId);
    const saved = (await h.projectService.open(h.projectRoot)).project.animations[0];
    if (!saved || !('kind' in saved) || saved.kind !== 'fla-graphic' || !saved.structure) {
      throw new Error('Missing upgraded Definition');
    }
    expect(shapeNode(saved.structure)).toMatchObject({
      coveragePathData, coverageZeroAlphaColors: ['#112233'], fallbackAssetId: expect.any(String),
    });

    const third = await h.service.commit(commitRequest(h, 2, THIRD_UNIT_ID));
    if (!third.ok) throw new Error(third.error.message);
    expect(third.animationId).toBe(first.animationId);
    expect(third.project.animations).toHaveLength(1);
  });

  it.each(['instance', 'definition'] as const)('keeps extracted %s edits across shots when reimport refreshes a sibling Shape', async (mode) => {
    const h = await harness();
    const shapes = [
      ['circle', 'M25 0Q50 0 50 25Q50 50 25 50Q0 50 0 25Q0 0 25 0Z'],
      ['rect', 'M0 0L50 0L50 50L0 50Z'],
    ] as const;
    const nodes = shapes.map(([id], drawOrder) => ({
      id, sourceRef: id, drawOrder, type: 'opaque' as const, opaqueKind: 'shape' as const, localTransform: M(60 * drawOrder, 0),
      fallbackScope: 'subtree' as const, fallbackViewBox: { x: 0, y: 0, width: 50, height: 50 },
    }));
    h.batchStructure.current = { version: 1, frames: [{ ordinal: 0, layers: [{ name: 'Shapes', nodes }] }] };
    h.batchFallbacks.current = shapes.map(([sourceRef, d]) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50" viewBox="0 0 50 50"><path fill="#112233" d="${d}"/></svg>`;
      return { sourceRef, svg, sha256: createHash('sha256').update(svg).digest('hex'), byteLength: Buffer.byteLength(svg), width: 50, height: 50 };
    });
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);
    const shotId = first.project.shots[0]!.id, service = new LayerService();
    const svgText = h.batchFallbacks.current[0]!.svg;
    const regionRef = decomposeSvgToEditableShapeRegions(svgText).regions[0]!.regionRef;
    const extracted = service.extractFlaGraphicShapeRegion(first.project, {
      shotId, layerId: first.layerId!, frameOrdinal: 0, nodePath: ['circle'], mode, regionRef, svgText,
    });
    const move = (project: Project, index: number, tx: number) => {
      const shot = project.shots[index]!;
      return service.updateFlaGraphicInstanceTransform(project, shot.id, shot.layers[0]!.id, 0, extracted.extractedNodePath, M(tx, 0));
    };
    const key = JSON.stringify(extracted.extractedNodePath);
    const edits = (project: Project) => project.shots.map(shot => shot.layers[0]!.flaGraphicInstanceTransformOverrides?.[0]);
    const twoShots = new ShotService().duplicate(extracted.project, shotId);
    const moved = move(move(twoShots, 0, 350), 1, 410);
    edits(moved)[0]!['["removed"]'] = M(900, 0);
    await h.projectService.save(h.projectRoot, moved, 0);
    const editor = new EditorProjectStore();
    editor.open(h.projectRoot, moved);

    h.batchStructure.current.frames[0]!.layers[0]!.nodes[1] = { ...nodes[1]!, coveragePathData: [shapes[1][1]] };
    const updated = await h.service.commit(commitRequest(h, 0));
    if (!updated.ok) throw new Error(updated.error.message);
    expect(updated.animationId).toBe(first.animationId);
    expect(updated.projectChanged).toBe(true);
    const reopened = (await h.projectService.open(h.projectRoot)).project;
    expect(edits(reopened)).toEqual([{ [key]: M(350, 0) }, { [key]: M(410, 0) }]);
    expect(edits(move(reopened, 0, 400))[0]?.[key]?.tx).toBe(400);

    const lease = editor.acquireProjectOperationLease({ projectRoot: h.projectRoot, projectId: moved.id,
      revision: 0, openInstanceId: editor.getProjectInstanceId()! });
    editor.acceptSavedProjectCommand(lease, updated.project, updated.savedRevision, '重导');
    editor.releaseProjectOperationLease(lease);
    expect(editor.undo()).toBe(true);
    const undone = editor.getSnapshot()!.project;
    expect(edits(undone)).toEqual(edits(moved));
    expect(edits(move(undone, 0, 400))[0]?.[key]?.tx).toBe(400);
  });

  it('reuses structured Definition across userLabel/renderTargetId and rendered-frame SHA changes when authored semantics match (#1082 F3)', async () => {
    const h = await harness();
    h.batchStructure.current = sampleStructure();
    const first = await h.service.commit(commitRequest(h, 0));
    if (!first.ok) throw new Error(first.error.message);
    expect(first.project.animations).toHaveLength(1);

    // Override partPreviewService to simulate a changed userLabel -> different renderTargetId
    // AND a changed SVG renderer output -> different frame.sha256, while source + targetName + structure match.
    const spy = vi.spyOn(
      (h.service as unknown as { partPreviewService: FlaPartPreviewService }).partPreviewService,
      'buildGraphicDefinitionFrameBatch',
    );
    spy.mockImplementationOnce(async () => {
      const base = frameBatch({
        occurrenceId: SECOND_OCCURRENCE_ID,
        sourceAddress: 'DOMDocument.xml/timeline[0]/layer[0]/frame[0]/instance[1]',
        drawOrder: 1,
      });
      return {
        ok: true as const,
        batch: {
          ...base,
          target: {
            ...base.target,
            renderTargetId: 'fla-target-renamed-userlabel',
          },
          frames: base.frames.map((frame, index) => {
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><rect width="12" height="12" fill="${index ? '#112233' : '#445566'}"/></svg>`;
            const bytes = Buffer.from(svg, 'utf8');
            return {
              ...frame,
              byteLength: bytes.byteLength,
              sha256: createHash('sha256').update(bytes).digest('hex'),
              svg,
            };
          }),
          structure: sampleStructure(),
        },
      };
    });

    const second = await h.service.commit(commitRequest(h, 1, SECOND_UNIT_ID));
    if (!second.ok) throw new Error(second.error.message);

    expect(second.animationId).toBe(first.animationId);
    expect(second.project.animations).toHaveLength(1);
    expect(second.project.shots[0]!.layers).toHaveLength(2);
  });
});
