import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { MainProjectAssetReader } from '../../src/main/services/ExportPreparationService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { resolveLayerVisualParts } from '../../src/domain/selectors/visualParts';
import { buildProject, IDS } from '../unit/domain/testProject';

function tinyPng(red: number, green: number) {
  const pixel = [red, green, 0, 255];
  return encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array([...pixel, ...pixel, ...pixel, ...pixel]) });
}

it.each(['flat', 'parent-control', 'adaptive'] as const)('reuses only verified %s Shot or edited-motion frames and rejects a changed renderer or image', async mode => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-observe-plain-revision-'));
  const assetFile = path.join(root, 'assets/prop.png');
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 8 };
  let stop: (() => void) | undefined;
  let loaded: ExportLoadFormalRequest;
  let visualEpoch = 'fixture-packaged-route-a';
  let holdNextFrame: (() => Promise<void>) | undefined;
  let renders = 0;
  let activeLayerId: string = IDS.layerAsset;
  const wrist = randomUUID();
  const sourcePng = mode === 'adaptive' ? encodeRgbaPng({ width: 640, height: 640,
    data: Uint8Array.from({ length: 640 * 640 * 4 }, (_, i) => [20, 0, 0, 255][i % 4]!) }) : tinyPng(20, 0);
  const pendingJobs = new Set<string>();
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Only formal frames satisfy this fixture.'); },
    loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      const hold = holdNextFrame;
      if (hold) { holdNextFrame = undefined; await hold(); }
      renders++;
      const draft = ProjectSchema.parse(loaded.project);
      const evaluated = evaluateExportShotAtTime(draft, draft.shots[0]!, request.shotLocalTimeMs!);
      const layer = evaluated.layers.find(layer => layer.id === activeLayerId)!;
      // Fixture pixels are deliberately derived from the actual native Part
      // projection, not the reuse key. The renderer adapter is not Chromium.
      const visual = mode === 'adaptive' ? resolveLayerVisualParts(draft, draft.shots[0]!, layer, evaluated.timeMs) : undefined;
      const matrix = visual?.parts.at(-1)?.imageTransform;
      const x = Math.round(layer.x + (matrix ? matrix.b * 79 + matrix.tx * 0.07 : 0));
      const red = decodeRgbaPng(Buffer.from(loaded.media[0]!.bytes)).data[0]!;
      return { ...request, width: 2, height: 2, pngBytes: new Uint8Array(tinyPng(red, x % 255)) };
    },
    cancelJob: () => true,
  };
  const exporter = new ExportService(renderer, new FileSystemService(root));
  const observation = createDesktopFrameObservationJobs(exporter, requested => {
    const current = editorProjectStore.getSnapshot();
    return requested === root && current ? { project: current.project, revision: current.revision, dirty: true,
      openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, root, undefined, undefined, undefined, undefined, () => visualEpoch);
  try {
    await mkdir(path.dirname(assetFile), { recursive: true });
    await writeFile(assetFile, sourcePng);
    let base = buildProject();
    if (mode === 'adaptive') {
      const f = buildBoneFixture(2);
      activeLayerId = f.layerId;
      base = withBones(f.project, f.characterId, [{ id: wrist, name: 'wrist', parentBoneId: null,
        partId: f.partIds[1]!, restLocal: { x: 120, y: 0, rotationDeg: 0 } }]);
    }
    const target = { ...base.shots[0]!, durationMs: 3000, backgroundLayerId: null, timelineEvents: [],
      dialogues: [], audioClips: [], layers: [{ ...base.shots[0]!.layers.find(row => row.id === activeLayerId)! }] };
    if (mode === 'parent-control') {
      const controlId = randomUUID();
      const layer = target.layers[0]!;
      target.layers = [{ ...layer, parentLayerId: controlId }, {
        id: controlId, name: 'Parent control', source: { kind: 'control' }, anchor: 'center', locked: false,
        x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, flipX: false, zIndex: 2,
      }];
    }
    const otherId = randomUUID();
    const project = ProjectSchema.parse({ ...base, animations: [], characters: mode === 'adaptive' ? base.characters : [], voiceProfiles: mode === 'adaptive' ? base.voiceProfiles : [], assets: [...(mode === 'adaptive' ? base.assets.filter(asset => asset.id !== IDS.assetChar) : []), {
      ...base.assets.find(asset => asset.id === (mode === 'adaptive' ? IDS.assetChar : IDS.assetBg))!, relativePath: 'assets/prop.png', width: mode === 'adaptive' ? 640 : 2, height: mode === 'adaptive' ? 640 : 2,
      sha256: createHash('sha256').update(sourcePng).digest('hex'),
    }], shots: [target, { ...target, id: otherId, layers: [], name: '后镜' }] });
    editorProjectStore.open(root, project);
    const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: root, cliFile: 'test',
      appVersion: 'test', frameObservation: observation,
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const descriptor = path.join(root, (await readdir(root)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(descriptor);
    const motionAt = (timeMs: number, value: number) => mode === 'adaptive'
      ? { name: 'character.bone.keyframe', shotId: target.id, layerId: activeLayerId, boneId: wrist,
          edit: { kind: 'upsert', timeMs, values: { 'transform.rotationDeg': value } } }
      : { name: 'layer.keyframe', shotId: target.id, layerId: activeLayerId,
          edit: { kind: 'upsert', timeMs, values: { 'transform.offsetX': value } } };
    async function plan() {
      const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
      const arranged = (await run('rehearsal', { session, action: { kind: 'start', expectedRevision: revision,
        shotIds: [target.id], goal: '普通图片四版', variants: [15, 30, 45].map(x => ({ label: 'X' + x, operations: [motionAt(500, x)] })),
      } })).data;
      const jobId = randomUUID();
      pendingJobs.add(jobId);
      return { session, action: { kind: 'observe', jobId, setId: arranged.setId, shotId: target.id,
        expectedRevision: revision, candidateIds: [arranged.setId, ...arranged.candidates.map((row: { id: string }) => row.id)],
        output: { width: 2, height: 2 }, continuous: { startFrame: 0, endFrame: 14, priorityFrames: [12] } } };
    }
    const completed = async (jobId: string) => {
      await observation.whenSettled(jobId);
      return (await run('job.status', { jobId })).data;
    };
    const source = await plan();
    const originalCandidate = source.action.candidateIds[1]!;
    const heldId = randomUUID();
    const motionWindow = { ...source.action.continuous, endFrame: 23 };
    pendingJobs.add(heldId);
    await run('rehearsal', { ...source, action: { ...source.action, jobId: heldId,
      candidateIds: mode === 'adaptive' ? source.action.candidateIds : [originalCandidate], continuous: { ...motionWindow, flatMotionReuse: { candidateId: originalCandidate } } } });
    const held = await completed(heldId);
    expect(held, JSON.stringify(held.candidates)).toMatchObject({ status: 'completed' });
    const heldIndex = mode === 'adaptive' ? 1 : 0;
    expect(held.candidates[heldIndex]).toMatchObject({ completedFrames: 24, verifiedMotionFrames: 24 });
    const derived = (await run('rehearsal', { ...source, action: {
      kind: 'derive', setId: source.action.setId, candidateId: originalCandidate,
      variant: { label: '仅编辑后部运动', operations: [motionAt(750, 81)] },
    } })).data.candidate.id;
    const motionId = randomUUID();
    pendingJobs.add(motionId);
    const beforeMotion = renders;
    const motionAction = { ...source.action, jobId: motionId, candidateIds: mode === 'adaptive' ? [derived, ...source.action.candidateIds.filter((id: string) => id !== originalCandidate)] : [derived],
      continuous: { ...motionWindow, reuseOf: heldId, flatMotionReuse: { candidateId: derived,
        sourceCandidateId: originalCandidate } } };
    await run('rehearsal', { ...source, action: motionAction });
    const motion = await completed(motionId);
    expect(motion).toMatchObject({ status: 'completed', flatMotionReuse: { status: 'verified' } });
    const motionFrames: { path: string }[] = motion.candidates[0].frames;
    const borrowed: number = motion.candidates[0].reusedFrames;
    expect(borrowed).toBe(13);
    expect(motionFrames.filter((frame, i) => frame.path === held.candidates[heldIndex].frames[i].path)).toHaveLength(borrowed);
    expect(renders - beforeMotion).toBe(24 - borrowed);
    if (mode === 'adaptive') expect(motion.candidates.slice(1)).toEqual(Array(3).fill(expect.objectContaining({ reusedFrames: 24 })));

    // Reference the ordinary production capture of all 24 frames without reuse.
    const freshMotionId = randomUUID();
    pendingJobs.add(freshMotionId);
    const beforeFresh = renders;
    await run('rehearsal', { ...source, action: { ...motionAction, jobId: freshMotionId, continuous: motionWindow } });
    const freshMotion = await completed(freshMotionId);
    expect(renders - beforeFresh).toBe(mode === 'adaptive' ? 96 : 24);
    for (const [index, frame] of motionFrames.entries()) {
      expect(await readFile(frame.path)).toEqual(await readFile(freshMotion.candidates[0].frames[index].path));
    }

    if (mode === 'adaptive') {
      // All four native candidate results match the independent cold route.
      for (const [i, row] of motion.candidates.entries()) {
        for (const [f, frame] of row.frames.entries()) {
          expect(await readFile(frame.path)).toEqual(await readFile(freshMotion.candidates[i].frames[f].path));
        }
      }
      return;
    }
    const lostIndex = motionFrames.findIndex((frame, i) => frame.path === held.candidates[heldIndex].frames[i].path);
    expect(lostIndex).toBeGreaterThanOrEqual(0);
    await unlink(motionFrames[lostIndex]!.path);
    const priorAfterLoss = await completed(motionId);
    expect(priorAfterLoss.candidates[0].missing).toEqual([{ startFrame: lostIndex, endFrame: lostIndex }]);
    const retryId = randomUUID();
    pendingJobs.add(retryId);
    const beforeRetry = renders;
    await expect(run('rehearsal', { ...source, action: { ...motionAction, jobId: randomUUID(),
      continuous: { ...motionAction.continuous, endFrame: 22, reuseOf: undefined, retryOf: motionId } } })).rejects.toThrow(/不一致/);
    await run('rehearsal', { ...source, action: { ...motionAction, jobId: retryId,
      continuous: { ...motionAction.continuous, reuseOf: undefined, retryOf: motionId } } });
    const repaired = await completed(retryId);
    expect(repaired).toMatchObject({ status: 'completed', flatMotionReuse: { status: 'verified' },
      candidates: [{ completedFrames: 24, reusedFrames: 23 }] });
    expect(renders - beforeRetry).toBe(1);
    for (const [i, frame] of repaired.candidates[0].frames.entries()) {
      expect(await readFile(frame.path)).toEqual(await readFile(freshMotion.candidates[0].frames[i].path));
      if (i !== lostIndex) expect(frame.path).toBe(motionFrames[i]!.path);
    }

    const changedMotionRouteId = randomUUID();
    pendingJobs.add(changedMotionRouteId);
    visualEpoch = 'fixture-packaged-route-after-motion';
    const beforeChangedMotionRoute = renders;
    await run('rehearsal', { ...source, action: { ...motionAction, jobId: changedMotionRouteId,
      continuous: { ...motionAction.continuous, reuseOf: undefined, retryOf: retryId } } });
    const changedMotionRoute = await completed(changedMotionRouteId);
    expect(changedMotionRoute).toMatchObject({ status: 'completed',
      flatMotionReuse: { status: 'fresh', reason: 'renderer-epoch-not-verified' } });
    expect(changedMotionRoute.candidates[0]).not.toHaveProperty('reusedFrames');
    expect((await completed(heldId)).candidates[0]).not.toHaveProperty('verifiedMotionFrames');
    expect(renders - beforeChangedMotionRoute).toBe(24);

    await run('rehearsal', source);
    const starting = await completed(source.action.jobId);
    expect(starting).toMatchObject({ status: 'completed',
      candidates: Array(4).fill(expect.objectContaining({ completedFrames: 15 })) });
    const originalDraws = renders;
    expect(originalDraws).toBeGreaterThan(0);
    editorProjectStore.editProject(current => ({ ...current, updatedAt: new Date().toISOString(),
      shots: current.shots.map(shot => shot.id === otherId ? { ...shot, name: '独立后镜编辑' } : shot) }), '编辑无关后镜');
    const current = await plan();
    expect(current.action.setId).not.toBe(source.action.setId);
    const cross = { ...current.action, continuous: { ...current.action.continuous,
      reuseOf: source.action.jobId, reuseUnchangedShot: true } };
    await expect(run('rehearsal', { ...current, action: {
      ...cross, jobId: randomUUID(), output: { width: 4, height: 2 },
    } })).rejects.toThrow(/不匹配/);
    await run('rehearsal', { ...current, action: cross });
    const reused = await completed(cross.jobId);
    expect(reused).toMatchObject({ status: 'completed', unchangedShotReuse: { status: 'verified' },
      candidates: Array(4).fill(expect.objectContaining({ reusedFrames: 15, completedFrames: 15 })) });
    expect(reused.candidates.map((row: { frames: { path: string }[] }) => row.frames.map(frame => frame.path)))
      .toEqual(starting.candidates.map((row: { frames: { path: string }[] }) => row.frames.map(frame => frame.path)));
    expect(renders).toBe(originalDraws);

    visualEpoch = 'fixture-packaged-route-b';
    const changedRenderer = { ...cross, jobId: randomUUID(), continuous: { ...cross.continuous, reuseOf: cross.jobId } };
    pendingJobs.add(changedRenderer.jobId);
    await run('rehearsal', { ...current, action: changedRenderer });
    const newRoute = await completed(changedRenderer.jobId);
    expect(newRoute).toMatchObject({ status: 'completed', unchangedShotReuse: { status: 'fresh', reason: 'renderer-epoch-not-verified' } });
    expect(newRoute.candidates[0]).not.toHaveProperty('reusedFrames');
    const afterRouteChange = renders;
    expect(afterRouteChange).toBeGreaterThan(originalDraws);

    // A same-path byte replacement without the Project's verified hash is not usable.
    const updatedPng = tinyPng(80, 0);
    await writeFile(assetFile, updatedPng);
    const changedImage = { ...cross, jobId: randomUUID(), continuous: { ...cross.continuous, reuseOf: changedRenderer.jobId } };
    pendingJobs.add(changedImage.jobId);
    await run('rehearsal', { ...current, action: changedImage });
    const invalidImage = await completed(changedImage.jobId);
    expect(invalidImage).toMatchObject({ status: 'failed', unchangedShotReuse: { status: 'fresh', reason: 'original-media-not-verified' },
      candidates: Array(4).fill(expect.objectContaining({ completedFrames: 0, missing: [{ startFrame: 0, endFrame: 14 }] })) });
    expect(invalidImage.candidates[0]).not.toHaveProperty('reusedFrames');
    expect(renders).toBe(afterRouteChange);
    editorProjectStore.editProject(model => ({ ...model, assets: model.assets.map(asset => asset.id !== IDS.assetBg ? asset : {
      ...asset, sha256: createHash('sha256').update(updatedPng).digest('hex'),
    }) }), '登记已核验的新素材');
    const imagePlan = await plan();
    const newImage = { ...imagePlan.action, continuous: { ...imagePlan.action.continuous,
      reuseOf: changedRenderer.jobId, reuseUnchangedShot: true } };
    await run('rehearsal', { ...imagePlan, action: newImage });
    const image = await completed(newImage.jobId);
    expect(image).toMatchObject({ status: 'completed', unchangedShotReuse: { status: 'fresh', reason: 'shot-or-source-frame-changed' } });
    expect(image.candidates[0]).not.toHaveProperty('reusedFrames');
    expect(decodeRgbaPng(await readFile(image.candidates[0].frames[0].path)).data[0]).toBe(80);
    const afterNewImage = renders;
    expect(afterNewImage).toBeGreaterThan(afterRouteChange);
    editorProjectStore.editProject(model => ({ ...model, shots: model.shots.map(shot => shot.id !== target.id ? shot : {
      ...shot, layers: shot.layers.map(layer => ({ ...layer, x: layer.x + 31 })),
    }) }), '编辑当前镜头');
    const revised = await plan();
    const changedShot = { ...revised.action, continuous: { ...revised.action.continuous,
      reuseOf: newImage.jobId, reuseUnchangedShot: true } };
    await run('rehearsal', { ...revised, action: changedShot });
    const moved = await completed(changedShot.jobId);
    expect(moved).toMatchObject({ status: 'completed', unchangedShotReuse: { status: 'fresh', reason: 'shot-or-source-frame-changed' } });
    expect(moved.candidates[0]).not.toHaveProperty('reusedFrames');
    expect(decodeRgbaPng(await readFile(moved.candidates[0].frames[0].path)).data[1])
      .not.toBe(decodeRgbaPng(await readFile(image.candidates[0].frames[0].path)).data[1]);
    const afterShotEdit = renders;
    expect(afterShotEdit).toBeGreaterThan(afterNewImage);
    const saved = editorProjectStore.getSnapshot()!.project;
    editorProjectStore.open(root, saved);
    const reopened = await plan();
    await expect(run('rehearsal', { ...reopened, action: { ...reopened.action,
      continuous: { ...reopened.action.continuous, reuseOf: changedShot.jobId, reuseUnchangedShot: true },
    } })).rejects.toThrow(/不匹配/);
    expect(renders).toBe(afterShotEdit);

    const observeOne = async (group: typeof reopened, reuseOf?: string) => {
      const jobId = randomUUID();
      pendingJobs.add(jobId);
      await run('rehearsal', { session: group.session, action: {
        ...group.action, jobId, candidateIds: [group.action.setId],
        continuous: { startFrame: 0, endFrame: 2, ...(reuseOf && { reuseOf, reuseUnchangedShot: true }) },
      } });
      return completed(jobId);
    };
    const initial = await observeOne(reopened);
    const read = vi.spyOn(MainProjectAssetReader.prototype, 'read').mockRejectedValueOnce(new Error('Temporary read failure'));
    try {
      const redrawn = await observeOne(reopened, initial.jobId);
      expect(redrawn).toMatchObject({ status: 'completed', unchangedShotReuse: { status: 'fresh', reason: 'original-media-not-verified' } });
      const count = renders;
      const next = await observeOne(reopened, redrawn.jobId);
      expect(next).toMatchObject({ status: 'completed', unchangedShotReuse: { status: 'verified' },
        candidates: [{ reusedFrames: 3 }] });
      expect(renders).toBe(count);
    } finally { read.mockRestore(); }

    // A 2x2, two-frame red/green APNG is still imported with the ordinary PNG MIME type.
    const animation = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAACAAAAAgAAAAAAAAAAAAEABQAA4wibPQAAABRJREFUeJxj/M/A8J+BgYGBiQEKAB8XAgJPlM6+AAAAGmZjVEwAAAABAAAAAgAAAAIAAAAAAAAAAAABAAUAAHh7cekAAAAYZmRBVAAAAAJ4nGNk+M/wn4GBgYGJAQoAHhgCAjJqffAAAAAASUVORK5CYII=', 'base64');
    await writeFile(assetFile, animation);
    editorProjectStore.editProject(model => ({ ...model, assets: model.assets.map(asset => asset.id !== IDS.assetBg ? asset : {
      ...asset, sha256: createHash('sha256').update(animation).digest('hex'),
    }) }), '换成动态 PNG');
    const animated = await plan();
    const original = await observeOne(animated);
    expect(original.status).toBe('completed');
    const retry = await observeOne(animated, original.jobId);
    expect(retry).toMatchObject({ status: 'completed', unchangedShotReuse: { status: 'fresh', reason: 'original-media-not-verified' } });
    expect(retry.candidates[0]).not.toHaveProperty('reusedFrames');

    if (mode === 'flat') {
      // A short already-published prefix may be borrowed while the remaining
      // frames are still drawing. A renderer epoch change must invalidate
      // that open viewer immediately from its lifetime check alone.
      await writeFile(assetFile, sourcePng);
      editorProjectStore.editProject(model => ({ ...model, assets: model.assets.map(asset => asset.id !== IDS.assetBg ? asset : {
        ...asset, sha256: createHash('sha256').update(sourcePng).digest('hex'),
      }) }), '恢复静态核验素材');
      const group = await plan();
      const donorId = randomUUID(), growthId = randomUUID();
      pendingJobs.add(donorId); pendingJobs.add(growthId);
      const selected = group.action.candidateIds[1]!;
      const single = { ...group.action, candidateIds: [selected] };
      await run('rehearsal', { session: group.session, action: { ...single, jobId: donorId,
        continuous: { startFrame: 0, endFrame: 23, flatMotionReuse: { candidateId: selected } } } });
      expect((await completed(donorId)).status).toBe('completed');
      const changed = (await run('rehearsal', { session: group.session, action: {
        kind: 'derive', setId: single.setId, candidateId: selected,
        variant: { label: '仅编辑后部运动', operations: [motionAt(750, 81)] },
      } })).data.candidate.id;
      let reached!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { reached = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      holdNextFrame = () => { reached(); return gate; };
      try {
        expect((await run('rehearsal', { session: group.session, action: { ...single, jobId: growthId, candidateIds: [changed],
          continuous: { startFrame: 0, endFrame: 23, reuseOf: donorId,
            flatMotionReuse: { candidateId: changed, sourceCandidateId: selected }, previewInitialPlayback: true } } })).ok).toBe(true);
        await Promise.race([entered, observation.whenSettled(growthId)]);
        const prefix = (await run('job.status', { jobId: growthId })).data;
        expect(prefix).toMatchObject({ status: 'running', flatMotionReuse: { status: 'verified' },
          prefixPlaybackFrames: Array.from({ length: 12 }, (_, i) => i) });
        const viewer = observation.playbackTail(growthId, root, group.session, single.expectedRevision, prefix.prefixPlaybackPath)!;
        expect(viewer.isLive?.()).toBe(true);
        visualEpoch = 'fixture-new-route-while-viewer-open';
        expect(viewer.isLive?.()).toBe(false);
      } finally { release(); }
      await observation.whenSettled(growthId);
    }
  } finally {
    stop?.();
    observation.cancelActiveCapture();
    await Promise.allSettled([...pendingJobs].map(jobId => observation.whenSettled(jobId)));
    editorProjectStore.clear();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 20_000);
