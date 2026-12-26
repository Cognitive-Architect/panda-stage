import { mkdtemp, mkdir, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { DesktopFrameObservationCommandSchema } from '../../src/shared/desktop-automation-api';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { buildProject, IDS } from '../unit/domain/testProject';

it('admits flat silhouette evidence on the formal frozen capture queue and never reports coverage for an unsupported scene', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'panda-flat-silhouette-'));
  const root = path.join(temp, 'project.pandastage');
  try {
    const base = buildProject();
    const tip = { ...base.shots[0]!.layers[1]!, zIndex: 2 };
    const torso = { ...tip, id: randomUUID(), zIndex: 1, x: 80 };
    const front = { ...tip, id: randomUUID(), zIndex: 3, x: 150 };
    const matte = { ...tip, id: randomUUID(), zIndex: 4, x: 300, maskTargets: [tip.id] };
    const asset = path.join(root, 'assets', 'picture.png');
    await mkdir(path.dirname(asset), { recursive: true });
    const image = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(40, 55, 70, 255) });
    await writeFile(asset, image);
    const project = ProjectSchema.parse({ ...base, characters: [], voiceProfiles: [],
      assets: [{ ...base.assets[0], relativePath: 'assets/picture.png', sha256: createHash('sha256').update(image).digest('hex'), width: 1, height: 1 }], shots: [{
        ...base.shots[0], backgroundLayerId: null, layers: [tip, torso, front], timelineEvents: [tip, torso, front].map(layer => ({
          id: randomUUID(), type: 'move', layerId: layer.id, startMs: 0, endMs: 42,
          from: { x: layer.x, y: layer.y }, to: { x: layer.x + 1, y: layer.y }, easing: 'linear',
        })), dialogues: [], audioClips: [],
      }] });
    const persisted = JSON.stringify(project);
    let snapshot = { project, revision: 2, dirty: false, openInstanceId: 1 };
    let loaded: ExportLoadFormalRequest | undefined;
    let fullContourCaptureParent: string | undefined;
    const seenCaptureParents = new Set<string>();
    const observedLayers: string[][] = [];
    const parts = [randomUUID(), randomUUID()];
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Must use formal capture.'); },
      loadFormal: async request => {
        loaded = request;
        for (const name of await readdir(temp)) if (name.startsWith('panda-observe-') && !seenCaptureParents.has(name)) {
          seenCaptureParents.add(name);
          if (request.project.shots[0]!.camera?.mode === 'manual') fullContourCaptureParent = name;
        }
        return { jobId: request.jobId, acknowledged: true };
      },
      renderFrame: async request => {
        // The companion Chromium test verifies the real StageRenderer's PNGs.
        // This narrow adapter tests Main lease, prepared ownership, and receipts.
        const captured = loaded!.project;
        const layerIds = evaluateExportShotAtTime(captured, captured.shots[0]!, request.shotLocalTimeMs!).layers.filter(layer => layer.visible).map(layer => layer.id);
        observedLayers.push(layerIds);
        if (observedLayers.length === 1) await held;
        const { width, height } = loaded!.stageSize ?? captured;
        const data = new Uint8Array(width * height * 4);
        const actor = captured.shots[0]!.layers.find(layer => layer.source.kind === 'character');
        const x = layerIds.includes(torso.id) || actor?.characterPartOverrides?.[parts[1]!]?.visible === false ? 0 :
          (request.shotLocalTimeMs ?? 0) < 1 ? 1 : 2;
        const camera = captured.shots[0]!.camera;
        if (camera?.mode === 'manual') {
          const key = camera.keys[0]!;
          const shiftedX = x + captured.width / 2 - key.centerX;
          const shiftedY = captured.height / 2 - key.centerY;
          data[4 * (shiftedY * captured.width + shiftedX) + 3] = 255;
          // Complete lane contains a second pixel beyond the original left edge.
          data[4 * (shiftedY * captured.width) + 3] = 255;
        } else if (layerIds.length && !layerIds.includes(matte.id) &&
            !(layerIds.includes(torso.id) && captured.shots[0]!.layers.find(row => row.id === torso.id)!.y < 0) &&
            (!layerIds.includes(tip.id) || request.shotLocalTimeMs !== 83)) data[4 * x + 3] = 255;
        if (loaded!.stageSize) {
          expect(loaded!.renderSettings).toMatchObject({ width, height });
          expect(camera).toBeUndefined();
          data[4 * (width * captured.height + x) + 3] = 255;
        }
        return { ...request, width, height,
          pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data })) };
      },
      cancelJob: () => true,
    };
    const observations = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(temp)), args => args === root ? snapshot : null, temp);
    const cmd = DesktopFrameObservationCommandSchema.parse({ name: 'observe.frames', session: { sessionId: randomUUID(), projectId: project.id, instanceId: 1 },
      jobId: randomUUID(), expectedRevision: 2, shotId: IDS.shot, samples: { kind: 'times', timesMs: [0, 42] },
      silhouetteProbe: { tipLayerId: tip.id, torsoLayerId: torso.id, includeProtrusion: true } });
    expect(observations.request(cmd, root)).toMatchObject({ ok: true, data: { status: 'running', measuredSamples: 0 } });
    const nextId = randomUUID();
    expect(observations.request({ ...cmd, jobId: nextId }, root)).toMatchObject({
      ok: true, data: { jobId: nextId, status: 'running', queued: true, measuredSamples: 0 },
    });
    expect(observations.inspect({ name: 'job.status', jobId: nextId })).toMatchObject({ ok: true, data: { queued: true } });
    expect(observations.inspect({ name: 'job.cancel', jobId: nextId })).toMatchObject({ ok: true, data: { accepted: true, status: 'cancelled' } });
    resume();
    await observations.whenSettled(cmd.jobId);
    expect(observations.request(cmd, root)).toMatchObject({ ok: true, data: { status: 'completed', measuredSamples: 2,
      protrusionBasis: 'native-pixel-centers',
      peakAmongMeasuredSamples: { shotTimeMs: 42, protrusionPx: 2, farthestTipPixel: { x: 2, y: 0 } },
      coverage: { requestedSamples: 2, unknownTimesMs: [], measuredIntervals: [{ startMs: 0, endMs: 42, durationMs: 42, samples: 2 }],
        protrudingIntervals: [{ startMs: 0, endMs: 42 }], fullyOccludedIntervals: [{ startMs: 0, endMs: 42 }] },
      frameSamples: [0, 42].map((shotTimeMs, i) => ({ shotTimeMs, status: 'measured', tipPixels: 1, torsoPixels: 1,
        outsideTorsoPixels: 1, visibleAlphaFraction: 0, protrusionPx: i + 1, farthestTipPixel: { x: i + 1, y: 0 } })) } });
    expect(observedLayers).toEqual([[tip.id], [tip.id], [torso.id], [torso.id], [front.id], [front.id]]);
    const captured = (await readdir(temp)).find(name => name.startsWith('panda-observe-'))!;
    await unlink(path.join(temp, captured, 'frames', 'frame_000001.png'));
    expect(observations.inspect({ name: 'job.status', jobId: cmd.jobId })).toMatchObject({
      ok: true, data: { status: 'partial', measuredSamples: 1, peakAmongMeasuredSamples: { shotTimeMs: 0, protrusionPx: 1 },
        frameSamples: [{ shotTimeMs: 0, status: 'measured' }, { shotTimeMs: 42, status: 'unknown' }] },
    });
    await unlink(path.join(temp, captured, 'frames', 'frame_000000.png'));
    expect(observations.inspect({ name: 'job.status', jobId: cmd.jobId })).toMatchObject({
      ok: true, data: { status: 'failed', measuredSamples: 0, peakAmongMeasuredSamples: null },
    });
    expect(JSON.stringify(project)).toBe(persisted);
    // Distinct sample requests cannot reuse an admitted task identity.
    expect(observations.request({ ...cmd, samples: { kind: 'times', timesMs: [42] } }, root)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const frontBackground = { ...project, shots: [{ ...project.shots[0]!, backgroundLayerId: front.id }] };
    snapshot = { ...snapshot, revision: 3, project: frontBackground };
    const unsupported = { ...cmd, jobId: randomUUID(), expectedRevision: 3 };
    const receipt = observations.request(unsupported, root);
    expect(receipt).toMatchObject({
      ok: true, data: { status: 'unknown', measuredSamples: 0 },
    });
    expect(observations.has(unsupported.jobId)).toBe(true);
    expect(observations.inspect({ name: 'job.status', jobId: unsupported.jobId })).toEqual(receipt);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: unsupported.jobId, receiptMode: 'diagnostic' }))
      .toMatchObject({ ok: true, data: { receiptMode: 'diagnostic', status: 'unknown', measuredSamples: 0,
        coverage: { requestedSamples: 2, unknownTimesMs: [0, 42], measuredIntervals: [] },
        frameSamples: [{ shotTimeMs: 0, status: 'unknown' }, { shotTimeMs: 42, status: 'unknown' }],
        evidenceSummary: { silhouetteSamples: 2, measuredSamples: 0, unknownSamples: 2 },
        reasonRecorded: true, nextAction: { name: 'job.status', jobId: unsupported.jobId, receiptMode: 'standard' },
      } });
    expect(observations.request(unsupported, root)).toEqual(receipt);
    expect(observations.request({ ...unsupported, samples: { kind: 'times', timesMs: [42] } }, root))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    snapshot = { ...snapshot, revision: 3, project: base };
    expect(observations.request({ ...cmd, jobId: randomUUID(), expectedRevision: 3 }, root)).toMatchObject({
      ok: true, data: { status: 'unknown', measuredSamples: 0, peakAmongMeasuredSamples: null,
        frameSamples: [{ shotTimeMs: 0, status: 'unknown' }, { shotTimeMs: 42, status: 'unknown' }] },
    });
    expect(observedLayers).toHaveLength(6);
    snapshot = { ...snapshot, revision: 4, project };
    const focusRegion = { x: 0, y: 0, width: 2, height: 2 };
    const focusCmd = { ...cmd, expectedRevision: 4, jobId: randomUUID(), silhouetteProbe: { tipLayerId: tip.id, focusRegion,
      includeVisibilityBreakdown: true as const } };
    expect(observations.request({ ...focusCmd, jobId: randomUUID(),
      silhouetteProbe: { ...focusCmd.silhouetteProbe, focusRegion: { ...focusRegion, x: project.width - 1 } } }, root))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const beforeFocus = observedLayers.length;
    expect(observations.request(DesktopFrameObservationCommandSchema.parse(focusCmd), root)).toMatchObject({ ok: true });
    await observations.whenSettled(focusCmd.jobId);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: focusCmd.jobId })).toMatchObject({
      ok: true, data: { focusRegion, measuredSamples: 2, mediaFreshness: 'verified-current',
        peakFocusAmongMeasuredSamples: { shotTimeMs: 0, foregroundLossFraction: 1 },
        frameSamples: [{ focusVisibility: { targetAlpha: 255, foregroundLossFraction: 1, visibleFraction: 0 } },
          { focusVisibility: { targetAlpha: 0, foregroundLossFraction: null, visibleFraction: null } }] } });
    // An edit can already have returned to the CLI while the autosave snapshot is still the old one.
    const oldReceipt = await observations.inspectAuthorized({ name: 'job.status', jobId: focusCmd.jobId },
      async ({ session, revision, root: observedRoot, dirty }) => {
        expect({ session, revision, observedRoot, dirty }).toEqual({ session: cmd.session, revision: 4, observedRoot: root, dirty: false });
        return false;
      });
    expect(oldReceipt).toMatchObject({ ok: true, data: { mediaFreshness: 'unverified-current', measuredSamples: 0,
      peakFocusAmongMeasuredSamples: null, frameSamples: [{ status: 'unknown' }, { status: 'unknown' }] } });
    expect(observedLayers.slice(beforeFocus)).toEqual([[tip.id], [tip.id], [front.id], [front.id]]);
    const emptyId = randomUUID();
    observations.request({ ...cmd, jobId: emptyId, expectedRevision: 4,
      samples: { kind: 'sequence', startFrame: 0, count: 4 } }, root);
    await observations.whenSettled(emptyId);
    expect(observations.inspect({ name: 'job.status', jobId: emptyId })).toMatchObject({ ok: true, data: {
      status: 'partial', measuredSamples: 3, peakAmongMeasuredSamples: { shotTimeMs: 42 },
      frameSamples: [{ status: 'measured' }, { status: 'measured' },
        { status: 'unknown', tipPixels: 0, torsoPixels: 1, outsideTorsoPixels: null }, { status: 'measured' }],
      coverage: { unknownTimesMs: [83], protrudingIntervals: [
        { startMs: 0, endMs: 42, durationMs: 42, samples: 2 }, { startMs: 125, endMs: 125, durationMs: 0, samples: 1 },
      ], fullyOccludedIntervals: [{ startMs: 0, endMs: 42 }, { startMs: 125, endMs: 125 }] },
    } });
    const masked = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0]!,
      layers: [tip, torso, front, matte],
    }] });
    snapshot = { ...snapshot, project: masked, revision: 5 };
    const maskedId = randomUUID();
    observations.request({ ...cmd, jobId: maskedId, expectedRevision: 5,
      samples: { kind: 'times', timesMs: [0] } }, root);
    await observations.whenSettled(maskedId);
    expect(observedLayers.slice(-4)).toEqual([[tip.id], [torso.id], [front.id], [tip.id, matte.id]]);
    expect(observations.inspect({ name: 'job.status', jobId: maskedId })).toMatchObject({ ok: true, data: {
      status: 'completed', tipVisibilityBasis: 'formal-coverage-mask',
      frameSamples: [{ status: 'measured', protrusionPx: 1, visibleAlphaFraction: 0 }],
    } });
    const noFront = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0]!,
      layers: [tip, torso, { ...front, visible: false }],
    }] });
    snapshot = { ...snapshot, project: noFront, revision: 6 };
    const openId = randomUUID();
    observations.request({ ...cmd, jobId: openId, expectedRevision: 6,
      samples: { kind: 'times', timesMs: [0] } }, root);
    await observations.whenSettled(openId);
    expect(observedLayers.slice(-2)).toEqual([[tip.id], [torso.id]]);
    expect(observations.inspect({ name: 'job.status', jobId: openId })).toMatchObject({ ok: true, data: {
      status: 'completed', foregroundBasis: 'no-drawable-layer',
      frameSamples: [{ status: 'measured', visibleAlphaFraction: 1 }],
    } });
    const actor = base.shots[0]!.layers[2]!;
    const rigProject = ProjectSchema.parse({ ...project, voiceProfiles: base.voiceProfiles, characters: [{
      id: IDS.character, mode: 'adaptive-parts', name: 'Parts', defaultVoiceProfileId: IDS.voiceProfile,
      defaultScale: 1, defaultFlipX: false,
      parts: parts.map((partId, index) => ({ partId, source: { kind: 'source-instance', sourceId: partId, sourcePoseFrame: 0, effectiveFrame: 0 },
        assetId: project.assets[0]!.id, imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index, ty: 0 },
        staticAdjustment: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0 }, drawOrder: index, visible: true })),
    }], shots: [{ ...project.shots[0], layers: [{ ...actor, source: { kind: 'character', characterId: IDS.character } }], timelineEvents: [] }] });
    snapshot = { ...snapshot, project: rigProject, revision: 7 };
    const rigId = randomUUID();
    const rigProbe = { tipLayerId: actor.id, torsoLayerId: actor.id, tipPartId: parts[1]!, torsoPartIds: [parts[0]!], includeProtrusion: true as const };
    expect(observations.request({ ...cmd, jobId: rigId, expectedRevision: 7, silhouetteProbe: rigProbe }, root)).toMatchObject({ ok: true });
    await observations.whenSettled(rigId);
    expect(observations.inspect({ name: 'job.status', jobId: rigId })).toMatchObject({ ok: true, data: {
      status: 'completed', measuredSamples: 2, contourScope: 'isolated-native-character-parts-in-stage-grid', visibilityBasis: 'unknown',
      frameSamples: [{ protrusionPx: 1, visibleAlphaFraction: null }, { protrusionPx: 2, visibleAlphaFraction: null }],
    } });
    const breakdownId = randomUUID();
    snapshot = { ...snapshot, project: noFront, revision: 8 };
    const single = { tipLayerId: tip.id, includeVisibilityBreakdown: true };
    const singleCmd = { ...cmd, jobId: randomUUID(), expectedRevision: 8, silhouetteProbe: single,
      samples: { kind: 'times', timesMs: [0] } };
    expect(DesktopFrameObservationCommandSchema.safeParse({ ...singleCmd, silhouetteProbe: { ...single, includeProtrusion: true } }).success).toBe(false);
    observations.request(DesktopFrameObservationCommandSchema.parse(singleCmd), root);
    await observations.whenSettled(singleCmd.jobId);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: singleCmd.jobId })).toMatchObject({
      ok: true, data: { status: 'completed', mediaFreshness: 'verified-current', measuredSamples: 1,
        foregroundBasis: 'no-drawable-layer', frameSamples: [{ outsideTorsoPixels: null, visibilityBreakdown: {
          foregroundLossFraction: 0, fullContourVisibleFraction: 1 } }] } });
    observations.request({ ...cmd, jobId: breakdownId, expectedRevision: 8, silhouetteProbe: { ...cmd.silhouetteProbe!,
      includeVisibilityBreakdown: true }, samples: { kind: 'times', timesMs: [0] } }, root);
    await observations.whenSettled(breakdownId);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: breakdownId })).toMatchObject({ ok: true,
      data: { mediaFreshness: 'verified-current', peakForegroundAmongMeasuredSamples: { shotTimeMs: 0, foregroundLossFraction: 0 },
        frameSamples: [{ status: 'measured', visibilityBreakdown: {
        scope: 'full-contour-alpha', stageClipping: 'measured', fullContourVisibleFraction: 1,
        foregroundLossFraction: 0, outOfStageLossFraction: 0, fullContourAlpha: 255, inStageContourAlpha: 255,
        selfClipLossFraction: 0, selfOcclusionLossFraction: 0, visibleFraction: 1 } }] } });
    // A complete contour needs a recentered optional raster. Its eviction
    // must not erase valid in-stage geometry, alpha or contiguous coverage.
    const below = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0]!,
      timelineEvents: project.shots[0]!.timelineEvents.map(event => event.layerId === tip.id ? { ...event,
        from: { x: 400, y: project.height }, to: { x: 401, y: project.height } } : event),
      layers: [{ ...tip, x: 400, y: project.height }, torso, front],
    }] });
    const belowId = randomUUID();
    snapshot = { ...snapshot, project: below, revision: 9 };
    observations.request({ ...cmd, jobId: belowId, expectedRevision: 9, silhouetteProbe: { ...cmd.silhouetteProbe!,
      includeVisibilityBreakdown: true }, samples: { kind: 'silhouette-window', startFrame: 0, endFrame: 1 } }, root);
    await observations.whenSettled(belowId);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: belowId })).toMatchObject({ ok: true,
      data: { mediaFreshness: 'verified-current', measuredSamples: 2, peakForegroundAmongMeasuredSamples: {
        shotTimeMs: 0, foregroundLossFraction: 0.5 }, frameSamples: [0, 42].map(shotTimeMs => ({
          shotTimeMs, visibilityBreakdown: { scope: 'full-contour-alpha', fullContourAlpha: 510,
            outOfStageLossFraction: 0.5, foregroundLossFraction: 0.5, fullContourVisibleFraction: 0 } })) } });
    expect(loaded?.stageSize?.height).toBeGreaterThan(project.height);
    expect(loaded?.stageSize?.width).toBeLessThan(project.width);
    const offstage = ProjectSchema.parse({ ...noFront, shots: [{ ...noFront.shots[0]!,
      timelineEvents: [], layers: noFront.shots[0]!.layers.map(layer => layer.id === tip.id ? { ...layer, x: 0 } : layer),
    }] });
    snapshot = { ...snapshot, project: offstage, revision: 10 };
    const offstageId = randomUUID();
    observations.request({ ...cmd, jobId: offstageId, expectedRevision: 10, silhouetteProbe: { ...cmd.silhouetteProbe!,
      includeVisibilityBreakdown: true }, samples: { kind: 'times', timesMs: [0] } }, root);
    await observations.whenSettled(offstageId);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: offstageId })).toMatchObject({ ok: true,
      data: { mediaFreshness: 'verified-current', fullContourOutsideStage: 'see-frame-breakdown', measuredSamples: 1,
        frameSamples: [{ status: 'measured', visibleAlphaFraction: 1, visibilityBreakdown: {
          scope: 'full-contour-alpha', fullContourAlpha: 510, inStageContourAlpha: 255,
          outOfStageLossFraction: 0.5, fullContourVisibleFraction: 0.5 } }] } });
    expect(fullContourCaptureParent).toBeDefined();
    await unlink(path.join(temp, fullContourCaptureParent!, 'frames', 'frame_000000.png'));
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: offstageId })).toMatchObject({ ok: true,
      data: { mediaFreshness: 'verified-current', fullContourOutsideStage: 'unknown', status: 'completed', measuredSamples: 1,
        peakForegroundAmongMeasuredSamples: null,
        coverage: { requestedSamples: 1, unknownTimesMs: [], measuredIntervals: [{ samples: 1 }] },
        frameSamples: [{ status: 'measured', visibleAlphaFraction: 1, protrusionPx: 1, visibilityBreakdown: {
          scope: 'in-stage-alpha-only', stageClipping: 'unknown', fullContourVisibleFraction: null,
          maskLossFraction: 0, foregroundLossFraction: 0, visibleFraction: 1 } }] } });
    await writeFile(asset, encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(0, 0, 0, 128) }));
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: offstageId })).toMatchObject({ ok: true,
      data: { mediaFreshness: 'unverified-current', measuredSamples: 0, frameSamples: [{ status: 'unknown' }] } });
    snapshot = { ...snapshot, revision: 11 };
    expect(observations.inspect({ name: 'job.status', jobId: offstageId })).toMatchObject({ ok: true,
      data: { measuredSamples: 0, frameSamples: [{ status: 'unknown' }] } });
    await writeFile(asset, image);
    const noReference = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0]!, timelineEvents: [],
      layers: [tip, { ...torso, y: -100 }, front] }] });
    snapshot = { ...snapshot, project: noReference, revision: 12 };
    const combined = randomUUID();
    observations.request({ ...cmd, jobId: combined, expectedRevision: 12, silhouetteProbe: { ...cmd.silhouetteProbe!,
      includeVisibilityBreakdown: true }, samples: { kind: 'times', timesMs: [0] } }, root);
    await observations.whenSettled(combined);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: combined })).toMatchObject({
      ok: true, data: { mediaFreshness: 'verified-current', peakAmongMeasuredSamples: null,
        peakForegroundAmongMeasuredSamples: { shotTimeMs: 0, foregroundLossFraction: 1 },
        frameSamples: [{ outsideTorsoPixels: null, protrusionPx: null, visibilityBreakdown: { foregroundLossFraction: 1 } }] } });
    observations.cancelActiveCapture();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it('retains a native F114–128 Part window, exposes lost F120 and measures a fresh complete window', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'panda-part-window-'));
  const root = path.join(temp, 'project.pandastage');
  try {
    const base = buildProject();
    const actor = base.shots[0]!.layers[2]!;
    const parts = [randomUUID(), randomUUID()];
    const asset = path.join(root, 'assets', 'picture.png');
    await mkdir(path.dirname(asset), { recursive: true });
    const image = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(40, 55, 70, 255) });
    await writeFile(asset, image);
    const project = ProjectSchema.parse({ ...base,
      assets: [{ ...base.assets[0], relativePath: 'assets/picture.png', sha256: createHash('sha256').update(image).digest('hex'), width: 1, height: 1 }],
      characters: [{
        id: IDS.character, mode: 'adaptive-parts', name: 'Parts', defaultVoiceProfileId: IDS.voiceProfile,
        defaultScale: 1, defaultFlipX: false,
        parts: parts.map((partId, index) => ({ partId, source: { kind: 'source-instance', sourceId: partId, sourcePoseFrame: 0, effectiveFrame: 0 },
          assetId: base.assets[0]!.id, imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 },
          restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index, ty: 0 },
          staticAdjustment: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0 }, drawOrder: index, visible: true })),
      }], shots: [{ ...base.shots[0]!, backgroundLayerId: null, durationMs: 6000, camera: { mode: 'manual', keys: [{
          timeMs: 0, centerX: 500, centerY: 350, zoom: 1.2, rotationDeg: 12, interpolationToNext: 'linear',
        }] },
        layers: [{ ...actor, source: { kind: 'character', characterId: IDS.character } }], timelineEvents: [], dialogues: [], audioClips: [] }] });
    const snapshot = { project, revision: 2, dirty: false, openInstanceId: 1 };
    let loaded: ExportLoadFormalRequest | undefined;
    let captureCount = 0;
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Must use formal capture.'); },
      loadFormal: async request => {
        expect(request.project.shots[0]!.camera).toEqual(project.shots[0]!.camera);
        loaded = request;
        return { jobId: request.jobId, acknowledged: true };
      },
      renderFrame: async request => {
        captureCount++;
        // Controlled raster adapter: inspect actual private Part projection;
        // Windows native mesh rendering and original-material UAT are separate.
        const captured = loaded!.project;
        const owner = captured.shots[0]!.layers[0]!;
        const hidden = parts.filter(id => owner.characterPartOverrides?.[id]?.visible === false);
        expect(hidden).toHaveLength(1);
        const x = hidden[0] === parts[1] ? 0 : 2;
        const data = new Uint8Array(captured.width * captured.height * 4);
        data[4 * x + 3] = 255;
        return { ...request, width: captured.width, height: captured.height,
          pngBytes: Uint8Array.from(encodeRgbaPng({ width: captured.width, height: captured.height, data })) };
      },
      cancelJob: () => true,
    };
    const observations = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(temp)), args => args === root ? snapshot : null, temp);
    const window = DesktopFrameObservationCommandSchema.parse({ name: 'observe.frames',
      session: { sessionId: randomUUID(), projectId: project.id, instanceId: 1 }, expectedRevision: 2,
      shotId: IDS.shot, jobId: randomUUID(), samples: { kind: 'silhouette-window', startFrame: 114, endFrame: 128 },
      silhouetteProbe: { tipLayerId: actor.id, torsoLayerId: actor.id, tipPartId: parts[1]!, torsoPartIds: [parts[0]!], includeProtrusion: true } });
    expect(DesktopFrameObservationCommandSchema.safeParse({ ...window, silhouetteProbe: undefined }).success).toBe(false);
    expect(DesktopFrameObservationCommandSchema.safeParse({ ...window,
      samples: { kind: 'sequence', startFrame: 114, count: 15 } }).success).toBe(false);
    expect(DesktopFrameObservationCommandSchema.safeParse({ ...window,
      samples: { kind: 'silhouette-window', startFrame: 114, endFrame: 130 } }).success).toBe(false);
    expect(observations.request(window, root)).toMatchObject({ ok: true, data: { status: 'running' } });
    expect(observations.hasSilhouetteScope(window.jobId, root, window.session, 2)).toBe(true);
    expect(observations.hasSilhouetteScope(window.jobId, root, { ...window.session, sessionId: randomUUID() }, 2)).toBe(false);
    expect(observations.hasSilhouetteScope(window.jobId, root, window.session, 3)).toBe(false);
    expect(observations.hasSilhouetteScope(window.jobId, temp, window.session, 2)).toBe(false);
    await observations.whenSettled(window.jobId);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: window.jobId })).toMatchObject({ ok: true, data: {
      status: 'completed', revision: 2, measuredSamples: 15, mediaFreshness: 'verified-current',
      contourScope: 'isolated-native-character-parts-in-stage-grid', visibilityBasis: 'unknown',
      peakAmongMeasuredSamples: { shotTimeMs: 4750, protrusionPx: 2 },
      coverage: { requestedSamples: 15, unknownTimesMs: [],
        measuredIntervals: [{ startMs: 4750, endMs: 5333, samples: 15 }] },
      frameSamples: expect.arrayContaining([expect.objectContaining({ shotTimeMs: 5000, status: 'measured', protrusionPx: 2,
        visibleAlphaFraction: null })]),
    } });
    const nativeCount = captureCount;
    const nativeStatus = { name: 'job.status' as const, jobId: window.jobId };
    const standard = await observations.inspectAuthorized(nativeStatus);
    expect(await observations.inspectAuthorized({ ...nativeStatus, receiptMode: 'standard' })).toEqual(standard);
    const brief = await observations.inspectAuthorized({ ...nativeStatus, receiptMode: 'brief' });
    expect(brief).toMatchObject({ ok: true, data: { receiptMode: 'brief', status: 'completed', measuredSamples: 15,
      mediaFreshness: 'verified-current', visibilityBasis: 'unknown', contourGrid: 'in-stage-only',
      frameSamples: expect.arrayContaining([expect.objectContaining({
        shotTimeMs: 5000, status: 'measured', protrusionPx: 2, visibleAlphaFraction: null,
      })]), coverage: { requestedSamples: 15, unknownTimesMs: [] }, nextAction: { ...nativeStatus, receiptMode: 'standard' },
    } });
    const diagnostic = await observations.inspectAuthorized({ ...nativeStatus, receiptMode: 'diagnostic' });
    expect(diagnostic).toMatchObject({ ok: true, data: { receiptMode: 'diagnostic', measuredSamples: 15,
      evidenceSummary: { silhouetteSamples: 15, measuredSamples: 15, unknownSamples: 0 },
      evidenceChecks: { silhouette: 'verified-current', ownerQuality: 'not-certified' },
    } });
    // Synchronous callers never acquire fresh-source proof through a mode.
    expect(observations.inspect({ ...nativeStatus, receiptMode: 'diagnostic' })).toMatchObject({
      ok: true, data: { mediaFreshness: 'frozen-only', evidenceChecks: { silhouette: 'frozen-only' } },
    });
    expect(captureCount).toBe(nativeCount);
    expect(JSON.stringify(diagnostic)).not.toContain('panda-observe-');
    const capturedWindow = (await readdir(temp)).find(name => name.startsWith('panda-observe-'))!;
    await unlink(path.join(temp, capturedWindow, 'frames', 'frame_000006.png'));
    expect(observations.inspect({ name: 'job.status', jobId: window.jobId })).toMatchObject({ ok: true, data: {
      status: 'partial', measuredSamples: 14,
      coverage: { requestedSamples: 15, unknownTimesMs: [5000],
        measuredIntervals: [{ startMs: 4750, endMs: 4958, samples: 6 }, { startMs: 5042, endMs: 5333, samples: 8 }] },
    } });
    expect(await observations.inspectAuthorized({ ...nativeStatus, receiptMode: 'diagnostic' })).toMatchObject({ ok: true, data: {
      status: 'partial', measuredSamples: 14, mediaFreshness: 'verified-current',
      coverage: { unknownTimesMs: [5000] }, frameSamples: expect.arrayContaining([{ shotTimeMs: 5000, status: 'unknown' }]),
      evidenceSummary: { silhouetteSamples: 15, measuredSamples: 14, unknownSamples: 1 },
    } });
    expect(captureCount).toBe(nativeCount);
    const refill = { ...window, jobId: randomUUID() };
    expect(observations.request(refill, root)).toMatchObject({ ok: true, data: { status: 'running' } });
    await observations.whenSettled(refill.jobId);
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: refill.jobId })).toMatchObject({ ok: true, data: {
      status: 'completed', measuredSamples: 15, mediaFreshness: 'verified-current',
      coverage: { requestedSamples: 15, unknownTimesMs: [] },
    } });
    await writeFile(asset, encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(0, 0, 0, 128) }));
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: refill.jobId })).toMatchObject({ ok: true, data: {
      status: 'unknown', measuredSamples: 0, mediaFreshness: 'unverified-current',
      coverage: { requestedSamples: 15, unknownTimesMs: expect.arrayContaining([5000]) },
    } });
    expect(await observations.inspectAuthorized({ name: 'job.status', jobId: refill.jobId, receiptMode: 'brief' }))
      .toMatchObject({ ok: true, data: { receiptMode: 'brief', status: 'unknown', measuredSamples: 0,
        mediaFreshness: 'unverified-current', peakAmongMeasuredSamples: null, coverage: { requestedSamples: 15,
          unknownTimesMs: expect.arrayContaining([5000]) } } });
    observations.cancelActiveCapture();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 20_000); // New full-window and repair captures write sixty native 1080p lane PNGs.
