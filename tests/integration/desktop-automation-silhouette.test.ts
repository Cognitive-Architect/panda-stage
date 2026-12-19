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
    const observedLayers: string[][] = [];
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Must use formal capture.'); },
      loadFormal: async request => {
        loaded = request;
        return { jobId: request.jobId, acknowledged: true };
      },
      renderFrame: async request => {
        // The companion Chromium test verifies the real StageRenderer's PNGs.
        // This narrow adapter tests Main lease, prepared ownership, and receipts.
        const captured = loaded!.project;
        const layerIds = evaluateExportShotAtTime(captured, captured.shots[0]!, request.shotLocalTimeMs!).layers.filter(layer => layer.visible).map(layer => layer.id);
        observedLayers.push(layerIds);
        if (observedLayers.length === 1) await held;
        const data = new Uint8Array(captured.width * captured.height * 4);
        const x = layerIds.includes(torso.id) ? 0 : (request.shotLocalTimeMs ?? 0) < 1 ? 1 : 2;
        if (!layerIds.includes(tip.id) || request.shotLocalTimeMs !== 83) data[4 * x + 3] = 255;
        return { ...request, width: captured.width, height: captured.height,
          pngBytes: Uint8Array.from(encodeRgbaPng({ width: captured.width, height: captured.height, data })) };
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
    const emptyId = randomUUID();
    observations.request({ ...cmd, jobId: emptyId, expectedRevision: 4, samples: { kind: 'times', timesMs: [0, 83] } }, root);
    await observations.whenSettled(emptyId);
    expect(observations.inspect({ name: 'job.status', jobId: emptyId })).toMatchObject({ ok: true, data: {
      status: 'partial', measuredSamples: 1, peakAmongMeasuredSamples: { shotTimeMs: 0 },
      frameSamples: [{ status: 'measured' }, { status: 'unknown', tipPixels: 0, torsoPixels: 1, outsideTorsoPixels: null }],
    } });
    observations.cancelActiveCapture();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
