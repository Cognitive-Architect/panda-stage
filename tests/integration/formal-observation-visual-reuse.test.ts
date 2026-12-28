import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportPreparationService, type TrackedProjectSnapshot } from '../../src/main/services/ExportPreparationService';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { ExportVisualCache } from '../../src/main/services/export-still-shot';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject, IDS } from '../unit/domain/testProject';

it('reuses an owned sampled PNG in a separate formal output only when frozen raster inputs agree', async () => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-shared-observation-')));
  const root = path.join(temp, 'production.pandastage'), other = path.join(temp, 'other.pandastage');
  const base = buildProject();
  const image = (width: number, height: number, red: number) => encodeRgbaPng({
    width, height, data: Uint8Array.from({ length: width * height * 4 }, (_, i) => [red, 70, 40, 255][i % 4]!),
  });
  const makeSnapshot = async (projectRoot: string, red: number, revision: number, instanceId: number, projectId = base.id) => {
    const bytes = image(16, 16, red);
    const asset = base.assets.find(asset => asset.id === IDS.assetBg)!;
    const relativePath = 'assets/bg.png';
    const location = path.join(projectRoot, relativePath);
    await mkdir(path.dirname(location), { recursive: true });
    await writeFile(location, bytes);
    const project = ProjectSchema.parse({ ...base, id: projectId,
      assets: base.assets.map(row => row.id === asset.id ? { ...row, relativePath, mimeType: 'image/png',
        width: 16, height: 16, sha256: createHash('sha256').update(bytes).digest('hex') } : row),
      shots: base.shots.map(shot => ({ ...shot, durationMs: 500, dialogues: [], timelineEvents: [], audioClips: [],
        layers: shot.layers.filter(layer => layer.id === shot.backgroundLayerId) })),
    });
    return { project, dirty: false, revision, openInstanceId: instanceId };
  };
  const snapshots = new Map<string, TrackedProjectSnapshot>();
  const getSnapshot = (projectRoot: string) => snapshots.get(projectRoot) ?? null;
  const captures: Uint8Array[] = [];
  let loaded: ExportLoadFormalRequest;
  let renderPath: string | undefined = 'fixture-composed-png';
  const renderer: FrameRenderer = {
    get visualCacheIdentity() { return renderPath; },
    loadProbe: async () => { throw new Error('Expected formal renderer load only.'); },
    loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      const settings = loaded.renderSettings;
      if (!settings || !('width' in settings) || !('height' in settings)) throw new Error('Expected formal PNG output dimensions.');
      const { width, height } = settings;
      const pixels = decodeRgbaPng(loaded.media[0]!.bytes);
      const pngBytes = new Uint8Array(image(width, height, pixels.data[0]!));
      captures.push(pngBytes);
      return { ...request, width, height, pngBytes };
    },
    cancelJob: () => true,
  };
  const fileSystem = new FileSystemService(temp);
  const cache = new ExportVisualCache();
  const observer = createDesktopFrameObservationJobs(new ExportService(renderer, fileSystem, undefined, undefined, undefined, cache), getSnapshot, temp);
  const exporter = new ExportService(renderer, fileSystem, undefined, undefined, undefined, cache);
  const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: getSnapshot });

  async function exportSequence(projectRoot: string, label: string, width = 16, stageSize?: { width: number; height: number }) {
    const snapshot = snapshots.get(projectRoot)!;
    const scope = { kind: 'shot' as const, shotId: IDS.shot };
    const output = path.join(temp, label);
    const selected = await preparation.selectOutput({ projectRoot, projectId: snapshot.project.id,
      projectName: snapshot.project.name, openInstanceId: snapshot.openInstanceId!, pngSequence: { shotId: scope.shotId, transparent: false } }, output);
    if (selected.status !== 'selected') throw new Error(JSON.stringify(selected));
    const prepared = await preparation.prepare({ selectionId: selected.selectionId, projectRoot, projectId: snapshot.project.id,
      attemptId: randomUUID(), project: snapshot.project, revision: snapshot.revision, dirty: snapshot.dirty, openInstanceId: snapshot.openInstanceId!,
      scope, cameraMode: 'static', output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height: width, audio: false } });
    if (prepared.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(prepared));
    const { snapshotId } = prepared.candidate;
    try {
      const frozen = await preparation.acquireCandidateForExport(snapshotId);
      if (stageSize) frozen.candidate = { ...frozen.candidate, stageSize };
      const handle = exporter.startPngSequenceExport(frozen, () => preparation.assertOutputTargetUnchanged(snapshotId));
      await handle.completion;
      const stats = exporter.getJob(handle.jobId)?.exportStats;
      if (label === 'same-output') expect(stats).toMatchObject({ renderedFrames: 0, visualReuseFrames: 12,
        rasterDecisions: { 'matching-raster': 1, 'same-job-held': 11 } });
      if (label === 'smaller-output' || label === 'replaced-output') expect(stats).toMatchObject({
        renderedFrames: 1, visualReuseFrames: 11, rasterDecisions: { [label === 'smaller-output' ? 'dimensions' : 'source']: 1, 'same-job-held': 11 },
      });
      if (label.endsWith('-second')) expect(stats).toMatchObject({
        renderedFrames: 1, visualReuseFrames: 11, rasterDecisions: {
          [label === 'placeholder-second' ? 'placeholder' : 'scope-unverified']: 1, 'same-job-held': 11,
        },
      });
      const names = Array.from({ length: 12 }, (_, i) => 'frame_' + String(i).padStart(6, '0') + '.png');
      expect((await readdir(output)).sort()).toEqual(names);
      return Promise.all(names.map(name => readFile(path.join(output, name))));
    } finally { await preparation.finalizeCandidateExport(snapshotId); }
  }
  try {
    const original = await makeSnapshot(root, 30, 1, 4);
    snapshots.set(root, original);
    const observation = { name: 'observe.frames' as const, jobId: randomUUID(), shotId: IDS.shot, expectedRevision: original.revision,
      session: { sessionId: randomUUID(), projectId: original.project.id, instanceId: original.openInstanceId },
      samples: { kind: 'times' as const, timesMs: [42] }, output: { width: 16, height: 16 } };
    expect(observer.request(observation, root)).toMatchObject({ ok: true });
    await observer.whenSettled(observation.jobId);
    const received = observer.inspect({ name: 'job.status', jobId: observation.jobId });
    if (received.ok && received.data.status !== 'completed') throw new Error(JSON.stringify(received.data));
    expect(received).toMatchObject({ ok: true, data: { status: 'completed' } });
    if (!received.ok) throw new Error(received.message);
    const observedPath = path.join(String(received.data.outputPath), 'frame_000000.png');
    const observed = await readFile(observedPath);
    expect(captures).toHaveLength(1);

    const delivered = await exportSequence(root, 'same-output');
    expect(captures).toHaveLength(1); // No additional renderer capture; all twelve PNGs are separately published.
    expect(delivered).toEqual(Array(12).fill(observed));
    expect(await readFile(observedPath)).toEqual(observed);

    const smaller = await exportSequence(root, 'smaller-output', 8);
    expect(captures).toHaveLength(2);
    expect(decodeRgbaPng(smaller[0]!)).toMatchObject({ width: 8, height: 8 });

    snapshots.set(root, await makeSnapshot(root, 200, 2, 4));
    const replaced = await exportSequence(root, 'replaced-output');
    expect(captures).toHaveLength(3);
    expect(decodeRgbaPng(replaced[0]!).data[0]).toBe(200);
    expect(await readFile(observedPath)).toEqual(observed);

    snapshots.set(root, await makeSnapshot(root, 30, 1, 5)); // Exact original source bytes, now a different open instance.
    await exportSequence(root, 'reopened-output');
    expect(captures).toHaveLength(4);

    // Even coinciding project / instance IDs and bytes in a different root do not borrow.
    const copy = await makeSnapshot(other, 30, 1, 4);
    snapshots.set(other, copy);
    await exportSequence(other, 'different-root-output');
    expect(captures).toHaveLength(5);

    // A guide painted on the observation copy is never a formal raster.
    snapshots.set(root, await makeSnapshot(root, 30, 1, 4));
    const marked = decodeRgbaPng(observed);
    marked.data.fill(255, 16 * 4 * 8, 16 * 4 * 9);
    await writeFile(observedPath, encodeRgbaPng(marked));
    expect(await readFile(observedPath)).not.toEqual(observed);
    expect(await exportSequence(root, 'with-guide')).toEqual(Array(12).fill(observed));

    // Each shifted stage has its own composition. Twelve holds can borrow
    // the first capture, but neither the ordinary output nor a previous stage.
    const before = captures.length;
    for (const width of [32, 48]) {
      const stageSize = { width, height: 24 };
      const shifted = await exportSequence(root, 'shifted-' + width, 16, stageSize);
      expect(loaded!.stageSize).toEqual(stageSize);
      expect(loaded!.renderSettings).toMatchObject({ width: 16, height: 16 });
      expect(shifted).toEqual(Array(12).fill(shifted[0]));
    }
    expect(captures.length - before).toBe(2);
    const temporary = await makeSnapshot(root, 30, 2, 4);
    temporary.project.shots[0]!.layers[0]!.visualPlaceholder = true;
    snapshots.set(root, temporary);
    await exportSequence(root, 'placeholder-first');
    await exportSequence(root, 'placeholder-second');

    renderPath = undefined;
    snapshots.set(root, await makeSnapshot(root, 30, 3, 4));
    await exportSequence(root, 'unknown-first');
    await exportSequence(root, 'unknown-second');
  } finally { observer.cancelActiveCapture(); await rm(temp, { recursive: true, force: true }); }
});

it('withholds observation leases during cache clearing, then grants the next non-aborted lease', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'panda-shared-observation-clear-'));
  const storage = new ExportVisualIntermediate(path.join(temp, 'cache'), 'fixture');
  let allowClear!: () => void;
  const held = new Promise<void>(resolve => { allowClear = resolve; });
  let inspectStarted!: () => void;
  const inspecting = new Promise<void>(resolve => { inspectStarted = resolve; });
  vi.spyOn(storage, 'inspectPixels').mockImplementation(async () => {
    inspectStarted();
    await held;
    return 0;
  });
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('No frames are drawn in this lease test.'); },
    renderFrame: async () => { throw new Error('No frames are drawn in this lease test.'); },
    cancelJob: () => true,
  };
  const exporter = new ExportService(renderer, new FileSystemService(temp), undefined, storage);
  const reclaim = vi.spyOn(storage, 'reclaimPublishedPixels').mockResolvedValue(1234);
  const clearing = exporter.manageExportCache({ kind: 'clear', scope: 'all', confirm: true }, temp, randomUUID());
  const first = new AbortController();
  const next = new AbortController();
  try {
    await inspecting;
    expect(await exporter.reclaimIdlePixels(() => true)).toBe(0);
    const cancelled = exporter.acquireForegroundRenderer(first.signal);
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    first.abort();
    await rejected;
    let granted = false;
    const waiting = exporter.acquireForegroundRenderer(next.signal).then(release => {
      granted = true;
      return release;
    });
    void waiting.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    expect(granted).toBe(false);
    allowClear();
    await clearing;
    const release = await waiting;
    expect(granted).toBe(true);
    expect(await exporter.reclaimIdlePixels(() => true)).toBe(0);
    release();
    expect(await exporter.reclaimIdlePixels(() => false)).toBe(0);
    expect(reclaim).not.toHaveBeenCalled();
    expect(await exporter.reclaimIdlePixels(() => true)).toBe(1234);
    expect(reclaim).toHaveBeenCalledTimes(1);
  } finally {
    first.abort(); next.abort(); allowClear();
    await clearing;
    await rm(temp, { recursive: true, force: true });
  }
});
