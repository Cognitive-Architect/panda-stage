import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { findMatchingFlaSnapshotAsset } from '../../src/domain/selectors/flaSnapshotReuse';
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
        <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames><DOMFrame index="0" duration="1"><elements/></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines>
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
});
