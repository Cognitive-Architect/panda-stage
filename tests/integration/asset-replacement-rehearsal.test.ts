import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, ShotService, resolveLayerVisualParts } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it('observes exact native replacement of two selected references, an unchanged control, and reverses after reopening', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-replacement-rehearsal-'));
  const root = path.join(dir, 'story.pandastage');
  const projects = new ProjectService();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 2 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  let loaded: ExportLoadFormalRequest;
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('formal observation required'); },
    loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      const draft = ProjectSchema.parse(loaded.project);
      const shot = draft.shots.find(row => row.id === request.shotId)!;
      const evaluated = evaluateExportShotAtTime(draft, shot, request.shotLocalTimeMs!);
      const visible = evaluated.layers.find(row => row.visible);
      const drawn = visible && resolveLayerVisualParts(draft, shot, visible, request.shotLocalTimeMs!).parts[0];
      if (!drawn?.assetId) throw Error('expected evaluated image layer');
      const actual = loaded.media.find(row => row.assetId === drawn.assetId)!.bytes;
      // Native verified file bytes reach the formal renderer adapter. This
      // single opaque 2x2 fixture copies them, not a Konva/Electron test.
      const picture = decodeRgbaPng(actual);
      return { ...request, width: picture.width, height: picture.height, pngBytes: Uint8Array.from(encodeRgbaPng(picture)) };
    }, cancelJob: () => true,
  };
  const service = new ExportService(renderer, new FileSystemService(dir));
  const readCurrent = (candidateRoot: string) => {
    const current = editor.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editor.getProjectInstanceId() } : null;
  };
  const observation = createDesktopFrameObservationJobs({ getActiveJobId: service.getActiveJobId.bind(service), getJob: service.getJob.bind(service),
    cancelJob: service.cancelJob.bind(service), startPngSequenceExport: service.startPngSequenceExport.bind(service),
  }, readCurrent, dir);
  let close: () => void = () => undefined;
  try {
    const initial = await projects.create(root, { name: '换源试演' });
    let draft = initial.project;
    for (const title of ['引用一', '引用二', '未选择']) draft = new ShotService().create(draft, { name: title, durationMs: 1000 });
    const png = (red: number) => encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(Array.from({ length: 4 }, () => [red, 0, 0, 255]).flat()) });
    const old = png(40), next = png(170);
    const asset = (name: string, bytes: Uint8Array) => ({ id: randomUUID(), kind: 'image' as const, name, relativePath: `assets/${name}.png`,
      width: 2, height: 2, mimeType: 'image/png' as const, usage: 'prop' as const, keywords: [], sha256: createHash('sha256').update(bytes).digest('hex') });
    const source = asset('old', old), replacement = asset('new', next);
    await writeFile(path.join(root, source.relativePath), old);
    await writeFile(path.join(root, replacement.relativePath), next);
    const shots = draft.shots.map(shot => ({ ...shot, backgroundLayerId: null,
      layers: [{ id: randomUUID(), name: '引用', source: { kind: 'asset' as const, assetId: source.id },
        x: 1, y: 1, scaleX: 1, scaleY: 1, rotationDeg: 0, depth: 0, opacity: 1, visible: true, locked: false, anchor: 'center' as const, zIndex: 0, flipX: false }],
    }));
    const project = ProjectSchema.parse({ ...draft, assets: [source, replacement], shots });
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
      frameObservation: observation, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, file));
    const state = async () => (await run('query', { target: { kind: 'project' } })).data;
    const first = await state();
    const gui = ipc.handle.mock.calls.find(([name]) => name === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
    const send = async (action: object, fromGui = false) => {
      const { session } = await state();
      return fromGui ? gui({ sender, senderFrame }, { name: 'rehearsal', session, action }) : run('rehearsal', { session, action });
    };
    const targets = shots.slice(0, 2).map(shot => ({ kind: 'layer', shotId: shot.id, layerId: shot.layers[0]!.id }));
    const args = { expectedRevision: first.revision, sourceAssetId: source.id, replacementAssetId: replacement.id,
      scope: { kind: 'selected', targets }, controlShotIds: [shots[2]!.id] };
    const plan = await send({ kind: 'asset-replacement-plan', expectedRevision: first.revision, sourceAssetId: source.id,
      replacementAssetId: replacement.id, scope: { kind: 'project' } }, true);
    expect(plan).toMatchObject({ ok: true, data: { originalReferenceCount: 3, canApply: true } });
    const started = (await send({ kind: 'asset-replacement-start', ...args }, true)).data;
    expect(started).toMatchObject({ affectedShotIds: shots.slice(0, 2).map(shot => shot.id), shotIds: shots.map(shot => shot.id),
      candidates: [{ changed: 0 }, { changed: expect.any(Number) }] });
    const candidateVersions = started.candidates.map(({ id, version }: { id: string; version: number }) => ({ id, version }));
    for (const [index, shot] of shots.entries()) {
      const jobId = randomUUID();
      const action = { kind: 'observe', setId: started.setId, shotId: shot.id, jobId, expectedRevision: first.revision,
        candidateIds: candidateVersions.map((row: { id: string }) => row.id), candidateVersions,
        samples: { kind: 'frames', frameIndexes: [0] }, output: { width: 2, height: 2, transparent: true } };
      await send(action, index === 1);
      await observation.whenSettled(jobId);
      const completed = (await run('job.status', { jobId })).data;
      expect(completed, JSON.stringify(completed)).toMatchObject({ status: 'completed', completedCandidates: 2, revision: first.revision });
      const frames = await Promise.all(completed.candidates.map(async (row: { frames: { path: string }[] }) => decodeRgbaPng(await readFile(row.frames[0]!.path)).data[0]));
      expect(frames).toEqual(index === 2 ? [40, 40] : [40, 170]);
    }
    // A later missing/replaced file must not inherit earlier successful
    // observation bytes or report the stale candidate as a valid image.
    const changedFileJobId = randomUUID();
    await writeFile(path.join(root, replacement.relativePath), old);
    await send({ kind: 'observe', setId: started.setId, shotId: shots[0]!.id, jobId: changedFileJobId,
      expectedRevision: first.revision, candidateIds: candidateVersions.map((row: { id: string }) => row.id), candidateVersions,
      samples: { kind: 'frames', frameIndexes: [0] }, output: { width: 2, height: 2, transparent: true } });
    await observation.whenSettled(changedFileJobId);
    expect((await run('job.status', { jobId: changedFileJobId })).data).toMatchObject({
      completedCandidates: 1, candidates: [{ status: 'completed' }, { status: 'failed' }],
    });
    await writeFile(path.join(root, replacement.relativePath), next);
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await send({ kind: 'release', setId: started.setId });
    expect(editor.getSnapshot()).toBe(before);
    const startedAgain = (await send({ kind: 'asset-replacement-start', ...args })).data;
    const accept = { kind: 'confirm', setId: startedAgain.setId, candidateId: startedAgain.candidates[1].id, expectedRevision: first.revision };
    await writeFile(path.join(root, replacement.relativePath), old);
    await expect(send(accept)).rejects.toThrow(/画稿/);
    expect(editor.getSnapshot()).toBe(before);
    await writeFile(path.join(root, replacement.relativePath), next);
    const confirmed = await send(accept, true);
    expect(confirmed).toMatchObject({ ok: true, data: { status: 'confirmed', changed: true, directorReviewStatus: 'recorded' } });
    const updated = editor.getSnapshot()!.project;
    expect(updated.assets).toEqual(before.project.assets);
    expect(updated.shots[2]).toEqual(before.project.shots[2]);
    expect(updated.shots.slice(0, 2).map(shot => shot.layers[0]!.source)).toEqual([
      { kind: 'asset', assetId: replacement.id }, { kind: 'asset', assetId: replacement.id },
    ]);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(before.project);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    editor.editProject(current => ({ ...current, shots: current.shots.map((shot, index) => index === 2 ? { ...shot, name: '后来手修独立镜' } : shot) }), '导演手修');
    const reopened = await state();
    const reviewId = confirmed.data.directorReviewId;
    const reverse = await run('director.review', { session: reopened.session, expectedRevision: reopened.revision,
      action: { kind: 'reverse', reviewId, operationId: randomUUID(), groups: shots.slice(0, 2).map(shot => ({ shotId: shot.id, kind: 'content' })) } });
    expect(reverse.data).toMatchObject({ status: 'reversed', changed: true });
    expect(editor.getSnapshot()!.project.shots.slice(0, 2)).toEqual(before.project.shots.slice(0, 2));
    expect(editor.getSnapshot()!.project.shots[2]).toEqual({ ...before.project.shots[2], name: '后来手修独立镜' });

    // A shared-definition reference has no Shot-local diff, but both its
    // native visuals and durable reverse must retain the exact version pins.
    const fixture = buildProject();
    const actor = fixture.characters[0]!;
    const shared = ProjectSchema.parse({ ...before.project, characters: [{ ...actor, baseAssetId: source.id,
      expressions: actor.expressions?.map(row => ({ ...row, assetId: source.id })) }], voiceProfiles: fixture.voiceProfiles,
      shots: before.project.shots.map((shot, index) => index < 2 ? { ...shot,
        layers: shot.layers.map(layer => ({ ...layer, source: { kind: 'character', characterId: actor.id, expressionId: IDS.expressionNormal } })) } : shot) });
    await projects.save(root, shared);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const sharedBefore = editor.getSnapshot()!;
    const sharedRevision = (await state()).revision;
    const sharedGroup = (await send({ kind: 'asset-replacement-start', expectedRevision: sharedRevision, sourceAssetId: source.id,
      replacementAssetId: replacement.id, scope: { kind: 'selected', targets: [{ kind: 'character-expression', characterId: actor.id,
        expressionId: IDS.expressionNormal }] }, controlShotIds: [shots[2]!.id] })).data;
    expect(sharedGroup).toMatchObject({ affectedShotIds: shots.slice(0, 2).map(shot => shot.id), candidates: [{ changed: 0 },
      { sharedImpact: { hasSharedChanges: true, affectedShotIds: shots.slice(0, 2).map(shot => shot.id) } }] });
    for (const [index, shot] of shots.entries()) {
      const jobId = randomUUID();
      await send({ kind: 'observe', setId: sharedGroup.setId, shotId: shot.id, jobId, expectedRevision: sharedRevision,
        candidateIds: sharedGroup.candidates.map((row: { id: string }) => row.id), samples: { kind: 'frames', frameIndexes: [0] },
        output: { width: 2, height: 2, transparent: true } });
      await observation.whenSettled(jobId);
      const status = (await run('job.status', { jobId })).data;
      expect(status, JSON.stringify(status)).toMatchObject({ status: 'completed', completedCandidates: 2 });
      expect(await Promise.all(status.candidates.map(async (row: { frames: { path: string }[] }) =>
        decodeRgbaPng(await readFile(row.frames[0]!.path)).data[0]))).toEqual(index === 2 ? [40, 40] : [40, 170]);
    }
    const sharedAccept = { kind: 'confirm', setId: sharedGroup.setId, candidateId: sharedGroup.candidates[1].id, expectedRevision: sharedRevision };
    expect(await send(sharedAccept, true)).toMatchObject({ ok: true, data: { status: 'authorization-required' } });
    expect(editor.getSnapshot()).toBe(sharedBefore);
    const sharedConfirmed = await send({ ...sharedAccept, authorizeSharedImpact: true }, true);
    expect(sharedConfirmed).toMatchObject({ ok: true, data: { status: 'confirmed', directorReviewStatus: 'recorded', changed: true } });
    expect(editor.getSnapshot()!.project.shots).toEqual(sharedBefore.project.shots);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const sharedReopened = await state();
    const sharedReverse = { session: sharedReopened.session, expectedRevision: sharedReopened.revision,
      action: { kind: 'reverse', reviewId: sharedConfirmed.data.directorReviewId, operationId: randomUUID(), groups: [{ shotId: shots[0]!.id, kind: 'shared' }] } };
    await writeFile(path.join(root, source.relativePath), next);
    await expect(run('director.review', sharedReverse)).rejects.toThrow('将恢复的画稿缺失或内容已变');
    await writeFile(path.join(root, source.relativePath), old);
    expect((await run('director.review', sharedReverse)).data).toMatchObject({ status: 'reversed', changed: true });
    expect(editor.getSnapshot()!.project.characters).toEqual(sharedBefore.project.characters);
  } finally { close(); editor.clear(); await rm(dir, { recursive: true, force: true }); }
}, 60_000);
