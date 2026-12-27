import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { findMatchingFlaSnapshotAsset } from '../../src/domain/selectors/flaSnapshotReuse';
import { FlaPartPreviewService } from '../../src/main/services/FlaPartPreviewService';
import {
  buildRenderableTargetCatalog,
  prepareFlaStaticSnapshotDisplaySource,
} from '../../src/main/services/fla-static-snapshot-svg-builder';
import { createDesktopFlaInspectionJobs } from '../../src/main/ipc/desktop-automation-fla';
import { FlaStaticSnapshotCommitService } from '../../src/main/services/FlaStaticSnapshotCommitService';
import { FlaStaticSnapshotRenderSession } from '../../src/main/services/fla-static-snapshot-render-session';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import JSZip from 'jszip';
import {
  FlaStaticSnapshotPreviewRequestSchema,
  type FlaRenderTarget,
} from '../../src/shared/fla-static-snapshot-api';
import { buildProject } from './domain/testProject';

function fakeTarget(index: number): FlaRenderTarget {
  return {
    renderTargetId: `fla-render-target-${String(index).padStart(64, '0')}`,
    kind: 'graphic-symbol',
    userLabel: `Pose ${index}`,
    sourceLibraryItemName: `Pose ${index}`,
    frameCount: 1,
    selectedFrameIndex: 0,
    compatibility: ['exact'],
  };
}

function inspectionService(sessionId: string, sourceSha: string) {
  return {
    inspectSource: vi.fn(async () => ({
      ok: true as const,
      sessionId,
      ir: {
        source: { basename: 'actor.fla', sha256: sourceSha, sizeBytes: 100 },
        document: { width: 100, height: 100, fps: 24, frameCount: 1, backgroundColor: '#ffffff' },
        summary: { sceneCount: 1, symbolCount: 4, layerCount: 1, frameCount: 1, elementCount: 4, mediaCount: 0, soundCount: 0, videoCount: 0 },
        media: [],
        compatibility: [],
      },
      diagnostics: [],
    })),
    cancel: vi.fn(),
    getSession: vi.fn(() => ({ sessionId })),
  };
}

describe('Issue #1983 multi-pose FLA retention, single-item refresh, reuse lookup, and metrics', () => {
  it('reuses already-imported ImageAssets via persisted asset.flaSnapshot metadata', () => {
    const base = buildProject();
    const sha = 'a'.repeat(64);
    const target = fakeTarget(1);
    const existing = base.assets.find(a => a.kind === 'image')!;
    const project = ProjectSchema.parse({
      ...base,
      assets: base.assets.map(asset => asset.id !== existing.id ? asset : {
        ...existing,
        sha256: 'b'.repeat(64),
        flaSnapshot: {
          sourceBasename: 'actor.fla',
          sourceSha256: sha,
          targetName: target.userLabel,
          sourceLibraryItemName: target.sourceLibraryItemName,
          renderTargetId: target.renderTargetId,
          selectedFrameIndex: 0,
          previewSha256: 'b'.repeat(64),
        },
      }),
    });
    const pixels = 'b'.repeat(64);
    expect(findMatchingFlaSnapshotAsset(project, sha, target, pixels)?.id).toBe(existing.id);
    expect(findMatchingFlaSnapshotAsset(project, sha, target, 'd'.repeat(64))).toBeUndefined();
    expect(findMatchingFlaSnapshotAsset(project, sha, fakeTarget(2), pixels)).toBeUndefined();
    expect(findMatchingFlaSnapshotAsset(project, 'c'.repeat(64), target, pixels)).toBeUndefined();
  });

  it('does not evict a good part plan when another pose is cancelled or fails at capacity', async () => {
    const targets = Array.from({ length: 10 }, (_, index) => fakeTarget(index));
    const sessionId = randomUUID();
    const held = new Set<string>();
    const service = inspectionService(sessionId, 'a'.repeat(64));
    const snapshots = { catalog: async () => ({
      ok: true, directory: { items: targets.map(target => ({ target, isBlank: false, previewSupported: true })),
        total: targets.length, hasMore: false },
    }) };
    const parts = {
      preview: async ({ requestId, generation }: { requestId: string; generation: number }) => {
        if (generation === 10) return { ok: false, error: { code: 'RENDER_FAILED', message: 'broken pose' } };
        held.add(requestId);
        return { ok: true, status: 'PREVIEW_READY', capability: 'EDITABLE_PARTS_READY',
          planId: requestId, target: targets[generation - 1], poseIdentity: 'b'.repeat(64) };
      },
      getPlan: (id: string) => held.has(id) ? { planId: id } : null,
      getPreviewParts: (id: string) => held.has(id) ? [] : null,
      cancel: ({ requestId }: { requestId: string }) => ({ accepted: held.delete(requestId) }),
    };
    const jobs = createDesktopFlaInspectionJobs(service as unknown as Parameters<typeof createDesktopFlaInspectionJobs>[0],
      snapshots as unknown as Parameters<typeof createDesktopFlaInspectionJobs>[1],
      parts as unknown as Parameters<typeof createDesktopFlaInspectionJobs>[2]);
    const started = jobs.start('D:/fixture/actor.fla');
    if (!started.ok) throw new Error(started.message);
    const jobId = started.data.jobId as string;
    await vi.waitFor(() => expect(jobs.status(jobId, 0, 10)).toMatchObject({ data: { status: 'completed' } }));
    await jobs.catalog(jobId, false, { search: '', offset: 0 });
    const ids: string[] = [];
    for (const [index, target] of targets.entries()) {
      const queued = jobs.startParts(jobId, target.renderTargetId, 'parts');
      if (!queued.ok) throw new Error(queued.message);
      ids.push(queued.data.previewId as string);
      await Promise.resolve();
      if (index === 7) expect(jobs.cancelParts(jobId, ids[index]!)).toMatchObject({ data: { accepted: true } });
    }
    expect(held.size).toBe(8);
    expect(jobs.partStatus(jobId, ids[0]!)).toMatchObject({ ok: true, data: { status: 'completed' } });
    expect(jobs.partStatus(jobId, ids[9]!)).toMatchObject({ ok: true, data: { status: 'failed' } });
    jobs.close();
  });

  it('retains four distinct pose previews simultaneously and refreshes only the expired one', async () => {
    const targets = [1, 2, 3, 4].map(fakeTarget);
    const sessionId = randomUUID();
    const sourceSha = 'a'.repeat(64);
    const confirmed = new Map<string, { requestId: string; sessionId: string; target: FlaRenderTarget; sha256: string; pngBytes: Uint8Array; width: number; height: number; byteLength: number; source: { basename: string; sha256: string } }>();
    const previewCalls: string[] = [];
    const transportBuffers: Uint8Array[] = [];

    const service = inspectionService(sessionId, sourceSha);
    const snapshots = {
      catalog: vi.fn(async () => ({
        ok: true as const,
        directory: { items: targets.map(target => ({ target, isBlank: false, previewSupported: true })), total: targets.length, hasMore: false },
      })),
      preview: vi.fn(async ({ requestId, target }: { requestId: string; target: FlaRenderTarget }) => {
        previewCalls.push(target.renderTargetId);
        const bytes = new Uint8Array([1, 2, 3, previewCalls.length]);
        const sha256 = target.renderTargetId.slice(-64);
        confirmed.set(requestId, {
          requestId, sessionId, target, sha256, pngBytes: bytes, width: 10, height: 10, byteLength: bytes.byteLength,
          source: { basename: 'actor.fla', sha256: sourceSha },
        });
        const transport = bytes.slice();
        transportBuffers.push(transport);
        return {
          ok: true as const,
          requestId,
          targetRenderTargetId: target.renderTargetId,
          targetSelectedFrameIndex: 0,
          width: 10,
          height: 10,
          bytes: transport,
          sha256,
          wallClockMs: 5,
          isFirstPreviewForSession: previewCalls.length === 1,
          startedAt: new Date().toISOString(),
        };
      }),
      cancel: vi.fn(() => ({ accepted: true })),
      getConfirmedPreview: vi.fn((id: string) => confirmed.get(id) ?? null),
    };

    const jobs = createDesktopFlaInspectionJobs(
      service as unknown as Parameters<typeof createDesktopFlaInspectionJobs>[0],
      snapshots as unknown as Parameters<typeof createDesktopFlaInspectionJobs>[1],
    );

    const started = jobs.start('D:/fixture/actor.fla');
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const jobId = started.data.jobId as string;
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(jobs.status(jobId, 0, 10)).toMatchObject({ ok: true, data: { status: 'completed' } });

    const catalog = await jobs.catalog(jobId, false, { search: '', offset: 0 });
    expect(catalog.ok).toBe(true);

    const previewIds: string[] = [];
    for (const target of targets) {
      const queued = jobs.preview(jobId, target.renderTargetId, 0);
      expect(queued.ok).toBe(true);
      if (queued.ok) previewIds.push(queued.data.previewId as string);
    }
    await new Promise(resolve => setTimeout(resolve, 10));

    // Once the session has pinned the PNG, the transport's temporary buffer may be reused.
    transportBuffers[0]!.fill(0);
    expect(jobs.previewStatus(jobId, previewIds[0]!)).toMatchObject({
      ok: true, data: { pngBase64: Buffer.from([1, 2, 3, 1]).toString('base64') },
    });

    // All 4 distinct poses remain valid and commit-eligible simultaneously!
    for (const previewId of previewIds) {
      const status = jobs.previewStatus(jobId, previewId);
      expect(status).toMatchObject({ ok: true, data: { status: 'completed' } });
      expect(jobs.snapshotSession(jobId, previewId)).toBe(sessionId);
    }

    // Expire ONLY pose #2's retained image; refreshExpired re-renders ONLY pose #2.
    confirmed.delete(previewIds[1]!);
    expect(jobs.snapshotSession(jobId, previewIds[1]!)).toBeNull();
    expect(jobs.snapshotSession(jobId, previewIds[0]!)).toBe(sessionId);
    expect(jobs.snapshotSession(jobId, previewIds[2]!)).toBe(sessionId);
    expect(jobs.snapshotSession(jobId, previewIds[3]!)).toBe(sessionId);

    const pose2Status = jobs.previewStatus(jobId, previewIds[1]!);
    expect(pose2Status.ok).toBe(false);
    previewCalls.length = 0;
    const refreshedId = await jobs.refreshSnapshot({
      name: 'fla.snapshot.import',
      jobId,
      previewId: previewIds[1]!,
      inspectionSessionId: sessionId,
      refreshExpired: true,
      snapshot: {
        source: { basename: 'actor.fla', sha256: sourceSha },
        target: targets[1]!,
        preview: { byteLength: 4, width: 10, height: 10, sha256: targets[1]!.renderTargetId.slice(-64) },
      },
      session: { sessionId: randomUUID(), projectId: randomUUID(), instanceId: 1 },
      expectedRevision: 1,
    });
    expect(refreshedId).toBeDefined();
    expect(previewCalls).toEqual([targets[1]!.renderTargetId]);
    // Other 3 poses stay completely intact.
    expect(jobs.snapshotSession(jobId, previewIds[0]!)).toBe(sessionId);
    expect(jobs.snapshotSession(jobId, previewIds[2]!)).toBe(sessionId);
    expect(jobs.snapshotSession(jobId, previewIds[3]!)).toBe(sessionId);
    const refreshedStatus = jobs.previewStatus(jobId, refreshedId!);
    expect(refreshedStatus).toMatchObject({
      ok: true,
      data: {
        status: 'completed',
        metrics: { preparedCount: 4, refetchedCount: 1 },
      },
    });
  });

  it('commits an earlier retained pose through real FlaStaticSnapshotRenderSession + FlaStaticSnapshotCommitService and rejects replaced same-target previews', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-fla-multi-commit-'));
    try {
      const domXml = `<DOMDocument width="100" height="100" frameRate="24" currentTimeline="1" xmlns="http://ns.adobe.com/xfl/2008/">
        <media/>
        <symbols>
          <Include href="PoseA.xml"/>
          <Include href="PoseB.xml"/>
        </symbols>
        <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames><DOMFrame index="0" duration="1"><elements>
        <DOMSymbolInstance libraryItemName="PoseA" symbolType="graphic" loop="single frame"/>
        <DOMSymbolInstance libraryItemName="PoseB" symbolType="graphic" loop="single frame"/>
      </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines>
      </DOMDocument>`;
      const symXml = (name: string, color: string) => `<DOMSymbolItem name="${name}" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
        <timeline><DOMTimeline name="${name}"><layers><DOMLayer name="L1"><frames><DOMFrame index="0"><elements>
          <DOMShape><fills><FillStyle index="1"><SolidColor color="${color}"/></FillStyle></fills>
          <edges><Edge fillStyle1="1" edges="!0 0|400 0|400 400|0 400|0 0"/></edges></DOMShape>
        </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timeline>
      </DOMSymbolItem>`;
      const zip = new JSZip();
      zip.file('DOMDocument.xml', domXml);
      zip.file('LIBRARY/PoseA.xml', symXml('PoseA', '#ff0000'));
      zip.file('LIBRARY/PoseB.xml', symXml('PoseB', '#00ff00'));
      const flaBytes = await zip.generateAsync({ type: 'uint8array' });
      const sourceSha = 'd'.repeat(64);
      const sessionId = randomUUID();
      let pngBytes = Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) }));
      const source = { bytes: flaBytes, basename: 'poses.fla', sha256: sourceSha };
      const session = new FlaStaticSnapshotRenderSession({
        sourceLookup: { getSource: (id) => (id === sessionId ? source : null) },
        rasterizer: {
          rasterize: async () => ({ pngBytes, width: 2, height: 2, pixelCount: 4 }),
          cancel: () => true,
          close: () => undefined,
        },
      });
      const catalog = await session.catalog(sessionId);
      if (!catalog.ok) throw new Error(catalog.message);
      const targets = catalog.entries
        .map(entry => entry.target)
        .filter(target => target.kind === 'graphic-symbol');
      expect(targets.length).toBeGreaterThanOrEqual(2);
      const [poseA, poseB] = [targets[0]!, targets[1]!];

      const reqA = randomUUID(), reqB = randomUUID(), reqA2 = randomUUID();
      const rA = await session.preview(FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview', version: 1, requestId: reqA, sessionId, target: poseA,
      }));
      const rB = await session.preview(FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview', version: 1, requestId: reqB, sessionId, target: poseB,
      }));
      expect(rA.ok && rB.ok).toBe(true);
      expect(session.isConfirmedPreviewRetained(sessionId, reqA)).toBe(true);
      expect(session.isConfirmedPreviewRetained(sessionId, reqB)).toBe(true);

      // Re-rendering PoseA evicts reqA ONLY, leaving PoseB (reqB) retained and commit-eligible.
      const rA2 = await session.preview(FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview', version: 1, requestId: reqA2, sessionId, target: poseA,
      }));
      expect(rA2.ok).toBe(true);
      expect(session.isConfirmedPreviewRetained(sessionId, reqA)).toBe(false);
      expect(session.isConfirmedPreviewRetained(sessionId, reqA2)).toBe(true);
      expect(session.isConfirmedPreviewRetained(sessionId, reqB)).toBe(true);

      const current = { project: undefined as unknown as ReturnType<typeof ProjectSchema.parse>, revision: 0 };
      const projectService = new ProjectService({
        onProjectSaved: (_root, project, revision) => {
          if (revision !== undefined) {
            current.project = project;
            current.revision = revision;
          }
        },
      });
      const projectRoot = path.join(dir, 'story.pandastage');
      const created = await projectService.create(projectRoot, { name: 'Multi-pose test' });
      current.project = created.project;
      const commitService = new FlaStaticSnapshotCommitService({
        projectService,
        getCurrentProjectSnapshot: (root) => (root === projectRoot ? current : null),
        previewStore: session,
      });

      const stale = await commitService.commit({
        format: 'fla-static-snapshot-commit',
        version: 1,
        projectRoot,
        project: current.project,
        baseRevision: current.revision,
        sessionId,
        confirmedPreviewRequestId: reqA,
        source: { basename: 'poses.fla', sha256: sourceSha },
        target: poseA,
        preview: { byteLength: pngBytes.byteLength, width: 2, height: 2, sha256: rA.ok ? rA.sha256 : '' },
        confirmed: true,
      });
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.error.code).toBe('STALE_PREVIEW');

      // Committing earlier distinct PoseB (reqB) succeeds even though PoseA (reqA2) rendered last!
      const committedB = await commitService.commit({
        format: 'fla-static-snapshot-commit',
        version: 1,
        projectRoot,
        project: current.project,
        baseRevision: current.revision,
        sessionId,
        confirmedPreviewRequestId: reqB,
        source: { basename: 'poses.fla', sha256: sourceSha },
        target: poseB,
        preview: { byteLength: pngBytes.byteLength, width: 2, height: 2, sha256: rB.ok ? rB.sha256 : '' },
        confirmed: true,
      });
      expect(committedB.ok, JSON.stringify(committedB)).toBe(true);
      if (!committedB.ok) throw new Error(committedB.error.code);

      // The same symbol and source frame can render differently after a renderer update.
      pngBytes = Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(125) }));
      const requestId = randomUUID();
      const changed = await session.preview({
        format: 'fla-static-snapshot-preview', version: 1, requestId, sessionId, target: poseB,
      });
      if (!changed.ok) throw new Error(changed.error.code);
      const updated = await commitService.commit({
        format: 'fla-static-snapshot-commit', version: 1, projectRoot, project: current.project,
        baseRevision: current.revision, sessionId, confirmedPreviewRequestId: requestId,
        source: { basename: 'poses.fla', sha256: sourceSha }, target: poseB, confirmed: true,
        preview: { byteLength: pngBytes.byteLength, width: 2, height: 2, sha256: changed.sha256 },
      });
      if (!updated.ok) throw new Error(updated.error.code);
      expect(updated.result.asset.sha256).toBe(changed.sha256);
      expect(updated.result.assetId).not.toBe(committedB.result.assetId);
      expect(updated.project.assets).toContainEqual(committedB.result.asset);
      const jobs = createDesktopFlaInspectionJobs(
        inspectionService(sessionId, sourceSha) as unknown as Parameters<typeof createDesktopFlaInspectionJobs>[0], session,
      );
      const started = jobs.start('D:/fixture/poses.fla');
      if (!started.ok) throw new Error(started.message);
      const jobId = started.data.jobId as string;
      await vi.waitFor(() => expect(jobs.status(jobId, 0, 10)).toMatchObject({ data: { status: 'completed' } }));
      await jobs.catalog(jobId, false, { search: '', offset: 0 });
      const enqueue = (target: FlaRenderTarget) => {
        const queued = jobs.preview(jobId, target.renderTargetId);
        if (!queued.ok) throw new Error(queued.message);
        return queued.data.previewId as string;
      };
      const first = enqueue(poseA);
      const second = enqueue(poseB);
      await vi.waitFor(() => {
        expect(jobs.snapshotSession(jobId, first)).toBe(sessionId);
        expect(jobs.snapshotSession(jobId, second)).toBe(sessionId);
      });
      const pending = enqueue(poseA);
      const skipped = enqueue(poseB);
      expect(jobs.cancelPreview(jobId, skipped)).toMatchObject({ data: { accepted: true } });
      await vi.waitFor(() => expect(jobs.snapshotSession(jobId, pending)).toBe(sessionId));
      expect(jobs.previewStatus(jobId, skipped)).toMatchObject({ data: { status: 'cancelled' } });
      expect(session.isConfirmedPreviewRetained(sessionId, second)).toBe(true);
      jobs.close();
      session.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retains multiple FlaPartPreviewService pose plans, refetches only one invalidated part, and rejects stale refetch generations', async () => {
    const { FlaPartPreviewService } = await import('../../src/main/services/FlaPartPreviewService');
    const domXml = `<DOMDocument width="100" height="100" frameRate="24" currentTimeline="1" xmlns="http://ns.adobe.com/xfl/2008/">
      <media/>
      <symbols>
        <Include href="PoseA.xml"/>
        <Include href="PoseB.xml"/>
      </symbols>
      <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames><DOMFrame index="0" duration="1"><elements>
        <DOMSymbolInstance libraryItemName="PoseA" symbolType="graphic" loop="single frame"/>
        <DOMSymbolInstance libraryItemName="PoseB" symbolType="graphic" loop="single frame"/>
      </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines>
    </DOMDocument>`;
    const twoPartSymbol = (name: string, c1: string, c2: string) => `<DOMSymbolItem name="${name}" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
      <timeline><DOMTimeline name="${name}"><layers>
        <DOMLayer name="Back"><frames><DOMFrame index="0"><elements>
          <DOMShape><fills><FillStyle index="1"><SolidColor color="${c1}"/></FillStyle></fills>
          <edges><Edge fillStyle1="1" edges="!0 0|400 0|400 400|0 400|0 0"/></edges></DOMShape>
        </elements></DOMFrame></frames></DOMLayer>
        <DOMLayer name="Front"><frames><DOMFrame index="0"><elements>
          <DOMShape><fills><FillStyle index="1"><SolidColor color="${c2}"/></FillStyle></fills>
          <edges><Edge fillStyle1="1" edges="!200 200|600 200|600 600|200 600|200 200"/></edges></DOMShape>
        </elements></DOMFrame></frames></DOMLayer>
      </layers></DOMTimeline></timeline>
    </DOMSymbolItem>`;
    const zip = new JSZip();
    zip.file('DOMDocument.xml', domXml);
    zip.file('LIBRARY/PoseA.xml', twoPartSymbol('PoseA', '#ff0000', '#0000ff'));
    zip.file('LIBRARY/PoseB.xml', twoPartSymbol('PoseB', '#00ff00', '#ffff00'));
    const flaBytes = await zip.generateAsync({ type: 'uint8array' });
    const sessionId = randomUUID();
    const sourceSha = 'e'.repeat(64);
    const source = { bytes: flaBytes, basename: 'two-pose.fla', sha256: sourceSha };
    const inspection = {
      sessionId,
      sourceBytes: flaBytes,
      ir: {
        source: { basename: 'two-pose.fla', sha256: sourceSha, sizeBytes: flaBytes.byteLength },
        document: { width: 100, height: 100, fps: 24, frameCount: 1, backgroundColor: '#ffffff' },
        summary: { sceneCount: 1, symbolCount: 2, layerCount: 2, frameCount: 1, elementCount: 2, mediaCount: 0, soundCount: 0, videoCount: 0 },
        media: [],
        compatibility: [],
      },
      diagnostics: [],
    };
    const renderSession = new FlaStaticSnapshotRenderSession({
      sourceLookup: { getSource: (id) => (id === sessionId ? source : null) },
      rasterizer: {
        rasterize: async () => ({
          pngBytes: Uint8Array.from(encodeRgbaPng({ width: 100, height: 100, data: new Uint8Array(100 * 100 * 4).fill(200) })),
          width: 100,
          height: 100,
          pixelCount: 10_000,
        }),
        cancel: () => true,
        close: () => undefined,
      },
    });
    const catalog = await renderSession.catalog(sessionId);
    if (!catalog.ok) throw new Error(catalog.message);
    const symTargets = catalog.entries.map(e => e.target).filter(t => t.kind === 'graphic-symbol');
    expect(symTargets.length).toBeGreaterThanOrEqual(2);
    const [poseA, poseB] = [symTargets[0]!, symTargets[1]!];
    let rasterCalls = 0;
    const partService = new FlaPartPreviewService({
      flaImportService: { getSession: (id: string) => (id === sessionId ? inspection : null) } as unknown as ConstructorParameters<typeof FlaPartPreviewService>[0]['flaImportService'],
      renderSession,
      rasterizer: {
        rasterize: async (req) => {
          rasterCalls += 1;
          const bytes = Uint8Array.from(encodeRgbaPng({ width: req.width, height: req.height, data: new Uint8Array(req.width * req.height * 4).fill(rasterCalls % 250) }));
          return { pngBytes: bytes, width: req.width, height: req.height, pixelCount: req.width * req.height };
        },
        cancel: () => true,
        close: () => undefined,
      },
    });
    try {
      const rA = await partService.preview({
        format: 'fla-part-preview', version: 1, requestId: randomUUID(), sessionId, generation: 1,
        target: { renderTargetId: poseA.renderTargetId, selectedFrameIndex: 0 },
      });
      const rB = await partService.preview({
        format: 'fla-part-preview', version: 1, requestId: randomUUID(), sessionId, generation: 2,
        target: { renderTargetId: poseB.renderTargetId, selectedFrameIndex: 0 },
      });
      expect(rA.ok && rA.status === 'PREVIEW_READY' && rA.capability === 'EDITABLE_PARTS_READY', JSON.stringify(rA.ok && rA.status === 'PREVIEW_READY' ? { cap: rA.capability, reason: 'fallbackReason' in rA ? rA.fallbackReason : undefined } : rA)).toBe(true);
      expect(rB.ok && rB.status === 'PREVIEW_READY' && rB.capability === 'EDITABLE_PARTS_READY', JSON.stringify(rB.ok && rB.status === 'PREVIEW_READY' ? { cap: rB.capability, reason: 'fallbackReason' in rB ? rB.fallbackReason : undefined } : rB)).toBe(true);
      if (!rA.ok || rA.status !== 'PREVIEW_READY' || rA.capability !== 'EDITABLE_PARTS_READY') return;
      if (!rB.ok || rB.status !== 'PREVIEW_READY' || rB.capability !== 'EDITABLE_PARTS_READY') return;

      // Both plans stay valid simultaneously!
      expect(partService.getPlan(rA.planId, sessionId, 1)?.planId).toBe(rA.planId);
      expect(partService.getPlan(rB.planId, sessionId, 2)?.planId).toBe(rB.planId);
      expect(rA.partPreviews[0]!.pivot).toBeDefined();
      expect(rA.partPreviews[0]!.clipping).toEqual({ masked: false, maskCount: 0 });
      expect(rA.partPreviews[0]!.partStatus).toBe('ready');

      // Invalidate ONLY part 1 of PoseA and refetch it -> only 2 rasters (1 part + 1 reassembly), PoseB untouched!
      const targetUnitId = rA.partPreviews[1]!.unitId;
      expect(partService.invalidatePart(sessionId, rA.planId, targetUnitId, 'test invalid')).toBe(true);
      // C3 #2120: invalidated plan must not be committable until refetched, while PoseB remains installable.
      expect(partService.getPlan(rA.planId, sessionId, 1)).toBeNull();
      expect(partService.getPlan(rB.planId, sessionId, 2)?.planId).toBe(rB.planId);
      rasterCalls = 0;
      const refetched = await partService.refetchPart({
        format: 'fla-part-refetch', version: 1, requestId: randomUUID(), sessionId,
        planId: rA.planId, unitId: targetUnitId, generation: 2,
      });
      expect(refetched.ok).toBe(true);
      if (!refetched.ok) return;
      expect(partService.getPlan(rA.planId, sessionId, 1)?.planId).toBe(rA.planId);
      expect(refetched.rasterCount).toBe(2);
      expect(rasterCalls).toBe(2);
      expect(refetched.refetchedUnitIds).toEqual([targetUnitId]);
      expect(refetched.partPreview.partStatus).toBe('ready');
      // PoseB remains completely intact and installable!
      expect(partService.getPlan(rB.planId, sessionId, 2)?.planId).toBe(rB.planId);

      // Stale refetch generation must be rejected!
      const stale = await partService.refetchPart({
        format: 'fla-part-refetch', version: 1, requestId: randomUUID(), sessionId,
        planId: rA.planId, unitId: targetUnitId, generation: 1,
      });
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.error.code).toBe('STALE_GENERATION');
    } finally {
      partService.invalidateAll();
      renderSession.close();
    }
  });

  it('prepares and retains F0-F3 from the same Graphic symbol through real FlaPartPreviewService (R1 #2118)', async () => {
    const domXml = `<DOMDocument width="64" height="64" frameRate="24" currentTimeline="1" xmlns="http://ns.adobe.com/xfl/2008/">
      <media/>
      <symbols><Include href="ActorPose.xml"/></symbols>
      <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames><DOMFrame index="0" duration="1"><elements>
        <DOMSymbolInstance libraryItemName="ActorPose" symbolType="graphic" loop="single frame" firstFrame="0"/>
      </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines>
    </DOMDocument>`;
    const frameBlock = (index: number, colorA: string, colorB: string) => `<DOMFrame index="${index}" duration="1"><elements>
      <DOMShape><matrix><Matrix a="1" d="1" tx="${index * 4}" ty="0"/></matrix>
        <fills><FillStyle index="1"><SolidColor color="${colorA}"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" edges="!0 0|200 0|200 200|0 200|0 0"/></edges></DOMShape>
      <DOMShape><matrix><Matrix a="1" d="1" tx="${20 + index * 2}" ty="4"/></matrix>
        <fills><FillStyle index="1"><SolidColor color="${colorB}"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" edges="!0 0|160 0|160 160|0 160|0 0"/></edges></DOMShape>
    </elements></DOMFrame>`;
    const symXml = `<DOMSymbolItem name="ActorPose" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
      <timelines><DOMTimeline name="ActorPose"><layers><DOMLayer name="L1"><frames>
        ${frameBlock(0, '#ff0000', '#00ff00')}
        ${frameBlock(1, '#0000ff', '#ffff00')}
        ${frameBlock(2, '#ff00ff', '#00ffff')}
        ${frameBlock(3, '#884400', '#448800')}
      </frames></DOMLayer></layers></DOMTimeline></timelines>
    </DOMSymbolItem>`;
    const zip = new JSZip();
    zip.file('DOMDocument.xml', domXml);
    zip.file('LIBRARY/ActorPose.xml', symXml);
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const sessionId = randomUUID();
    const prepared = await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview');
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(prepared.message);
    const catalog = await buildRenderableTargetCatalog(bytes, undefined, { includeAuthoredStates: true });
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) throw new Error(catalog.message);
    const poseTargets = catalog.entries
      .map(entry => entry.target)
      .filter(target => target.kind === 'graphic-symbol' && target.sourceLibraryItemName === 'ActorPose')
      .sort((a, b) => (a.selectedFrameIndex ?? 0) - (b.selectedFrameIndex ?? 0));
    expect(poseTargets.map(target => target.selectedFrameIndex), JSON.stringify(catalog.entries.map(e => ({ k: e.target.kind, n: e.target.userLabel, f: e.target.selectedFrameIndex, r: e.catalogRole })))).toEqual([0, 1, 2, 3]);

    const service = new FlaPartPreviewService({
      flaImportService: {
        getSession: (id: string) => id === sessionId
          ? { sessionId, sourceBytes: bytes, originalSourceSha256: sha256, ir: { source: { basename: 'actor.fla', sha256 } } }
          : null,
      } as never,
      renderSession: {
        prepareDisplaySourceForPartPreview: async () => ({ ok: true, source: prepared.source }),
      } as never,
      rasterizer: {
        rasterize: async (input) => ({
          pngBytes: Uint8Array.from(encodeRgbaPng({
            width: input.width,
            height: input.height,
            data: new Uint8Array(input.width * input.height * 4).fill(255),
          })),
          width: input.width,
          height: input.height,
          pixelCount: input.pixelCount,
        }),
        cancel: () => true,
        close: () => undefined,
      },
      wallTimeMs: 10_000,
    });
    try {
      const planIds: string[] = [];
      for (let i = 0; i < poseTargets.length; i++) {
        const target = poseTargets[i]!;
        const resp = await service.preview({
          format: 'fla-part-preview',
          version: 1,
          requestId: randomUUID(),
          sessionId,
          generation: i + 1,
          target: { renderTargetId: target.renderTargetId, selectedFrameIndex: target.selectedFrameIndex ?? 0 },
        });
        expect(resp.ok, `Frame ${target.selectedFrameIndex} should prepare: ${JSON.stringify(resp)}`).toBe(true);
        if (!resp.ok || resp.status !== 'PREVIEW_READY') throw new Error('Expected PREVIEW_READY');
        planIds.push(resp.planId);
      }
      expect(new Set(planIds).size).toBe(4);
      for (let i = 0; i < 4; i++) {
        expect(service.getPlan(planIds[i]!, sessionId, i + 1)?.target.selectedFrameIndex).toBe(i);
      }

      // T3 #2120: requestId-only cancel drops only that single plan.
      const singleReqId = randomUUID();
      const singleResp = await service.preview({
        format: 'fla-part-preview', version: 1, requestId: singleReqId, sessionId, generation: 5,
        target: { renderTargetId: poseTargets[0]!.renderTargetId, selectedFrameIndex: 0 },
      });
      expect(singleResp.ok).toBe(true);
      if (!singleResp.ok || singleResp.status !== 'PREVIEW_READY') throw new Error('Expected a retained pose');
      const singleCancel = service.cancel({ format: 'fla-part-preview-cancel', version: 1, requestId: singleReqId });
      expect(singleCancel.accepted).toBe(true);
      expect(service.getPlan(singleResp.planId, sessionId, 5)).toBeNull();
      // Sibling F1-F3 remain completely intact!
      for (let i = 1; i < 4; i++) {
        expect(service.getPlan(planIds[i]!, sessionId, i + 1)).not.toBeNull();
      }
    } finally {
      service.close();
    }
  });

  it('cancels active in-flight preview AND sweeps all held plans on sessionId-only cancel (T3 #2120)', async () => {
    const domXml = `<DOMDocument width="64" height="64" frameRate="24" currentTimeline="1" xmlns="http://ns.adobe.com/xfl/2008/">
      <media/>
      <symbols><Include href="ActorPose.xml"/></symbols>
      <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames><DOMFrame index="0" duration="1"><elements>
        <DOMSymbolInstance libraryItemName="ActorPose" symbolType="graphic" loop="single frame" firstFrame="0"/>
      </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines>
    </DOMDocument>`;
    const frameBlock = (index: number, colorA: string, colorB: string) => `<DOMFrame index="${index}" duration="1"><elements>
      <DOMShape><matrix><Matrix a="1" d="1" tx="${index * 4}" ty="0"/></matrix>
        <fills><FillStyle index="1"><SolidColor color="${colorA}"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" edges="!0 0|200 0|200 200|0 200|0 0"/></edges></DOMShape>
      <DOMShape><matrix><Matrix a="1" d="1" tx="${20 + index * 2}" ty="4"/></matrix>
        <fills><FillStyle index="1"><SolidColor color="${colorB}"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" edges="!0 0|160 0|160 160|0 160|0 0"/></edges></DOMShape>
    </elements></DOMFrame>`;
    const symXml = `<DOMSymbolItem name="ActorPose" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
      <timelines><DOMTimeline name="ActorPose"><layers><DOMLayer name="L1"><frames>
        ${frameBlock(0, '#ff0000', '#00ff00')}
        ${frameBlock(1, '#0000ff', '#ffff00')}
        ${frameBlock(2, '#ff00ff', '#00ffff')}
        ${frameBlock(3, '#884400', '#448800')}
      </frames></DOMLayer></layers></DOMTimeline></timelines>
    </DOMSymbolItem>`;
    const zip = new JSZip();
    zip.file('DOMDocument.xml', domXml);
    zip.file('LIBRARY/ActorPose.xml', symXml);
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const sessionId = randomUUID();
    const prepared = await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview');
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(prepared.message);
    const catalog = await buildRenderableTargetCatalog(bytes, undefined, { includeAuthoredStates: true });
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) throw new Error(catalog.message);
    const poseTargets = catalog.entries
      .map(entry => entry.target)
      .filter(target => target.kind === 'graphic-symbol' && target.sourceLibraryItemName === 'ActorPose')
      .sort((a, b) => (a.selectedFrameIndex ?? 0) - (b.selectedFrameIndex ?? 0));

    let holdNext = false;
    let releaseSlow!: () => void;
    let notifySlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      notifySlowStarted = resolve;
    });
    const service2 = new FlaPartPreviewService({
      flaImportService: {
        getSession: (id: string) => id === sessionId
          ? { sessionId, sourceBytes: bytes, originalSourceSha256: sha256, ir: { source: { basename: 'actor.fla', sha256 } } }
          : null,
      } as never,
      renderSession: {
        prepareDisplaySourceForPartPreview: async () => ({ ok: true, source: prepared.source }),
      } as never,
      rasterizer: {
        rasterize: (input) => {
          if (holdNext) {
            holdNext = false;
            notifySlowStarted();
            return new Promise((resolve) => {
              releaseSlow = () => resolve({
                pngBytes: Uint8Array.from(encodeRgbaPng({
                  width: input.width, height: input.height, data: new Uint8Array(input.width * input.height * 4).fill(255),
                })),
                width: input.width, height: input.height, pixelCount: input.pixelCount,
              });
            });
          }
          return Promise.resolve({
            pngBytes: Uint8Array.from(encodeRgbaPng({
              width: input.width, height: input.height, data: new Uint8Array(input.width * input.height * 4).fill(255),
            })),
            width: input.width, height: input.height, pixelCount: input.pixelCount,
          });
        },
        cancel: () => true,
        close: () => undefined,
      },
      wallTimeMs: 10_000,
    });
    try {
      const heldIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const r = await service2.preview({
          format: 'fla-part-preview', version: 1, requestId: randomUUID(), sessionId, generation: i + 1,
          target: { renderTargetId: poseTargets[i]!.renderTargetId, selectedFrameIndex: i },
        });
        expect(r.ok).toBe(true);
        if (r.ok && r.status === 'PREVIEW_READY') heldIds.push(r.planId);
      }
      holdNext = true;
      const inFlight = service2.preview({
        format: 'fla-part-preview', version: 1, requestId: randomUUID(), sessionId, generation: 5,
        target: { renderTargetId: poseTargets[0]!.renderTargetId, selectedFrameIndex: 0 },
      });
      await slowStarted;
      const cancelAll = service2.cancel({ format: 'fla-part-preview-cancel', version: 1, sessionId });
      expect(cancelAll.accepted).toBe(true);
      releaseSlow?.();
      const fifth = await inFlight;
      expect(fifth.ok).toBe(false);
      // All 4 previously held plans MUST be wiped (0/4).
      for (let i = 0; i < 4; i++) {
        expect(service2.getPlan(heldIds[i]!, sessionId, i + 1)).toBeNull();
      }
    } finally {
      service2.close();
    }
  });
});
