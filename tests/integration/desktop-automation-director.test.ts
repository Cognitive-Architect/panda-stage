import { formatProjectSaveFeedback, saveCurrentProject } from '../../src/renderer/features/recovery/saveCurrentProject';
import { ProjectSchema } from '../../src/domain/models/project';
import { applyDesktopLayerKeyframe } from '../../src/renderer/shell/desktopAutomationLayerKeyframe';
import { LayerService } from '../../src/domain/services/LayerService';
import { ShotService } from '../../src/domain/services/ShotService';
import { EventEmitter } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import type { BrowserWindow, IpcMain } from 'electron';
import { vi } from 'vitest';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { ProjectService } from '../../src/main/services/ProjectService';
import { confirmSavedPerformanceIssues, UnsavedCloseController } from '../../src/main/services/UnsavedCloseController';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { copyFile, cp, mkdtemp, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { savedPerformances } from '../../src/main/services/saved-performances';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { prepareDirectorReview, reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { buildProject, IDS } from '../unit/domain/testProject';

it('records only a committed save, and a full history disk cannot invalidate the saved project', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-history-save-'));
  try {
    const failures: unknown[] = [];
    const observed: number[] = [];
    const project = buildProject();
    const projects = new ProjectService({ onProjectSaved: (_root, next, _revision, context) => {
      if (context?.previous && savedPerformances(context.previous, next, 10).length) {
        observed.push(context.previous.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x);
        throw new Error('not enough space to save history');
      }
    }, onPostSaveError: error => failures.push(error) });
    const root = path.join(folder, 'landing.pandastage');
    await mkdir(root);
    await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
    const bag = project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
    await projects.save(root, project);
    bag.x += 37;
    await projects.save(root, project);
    expect((await projects.open(root)).project.shots[0]!.layers.find(row => row.id === bag.id)?.x).toBe(537);
    expect(observed).toEqual([500]);
    expect(failures).toHaveLength(1);
    await expect(projects.save(root, { ...project, id: randomUUID() })).rejects.toThrow();
    expect(observed).toEqual([500]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('keeps recent saved motion by shot across reopen, separate from rehearsals and from copies', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-performance-'));
  try {
    const root = path.join(folder, '手调.pandastage');
    const sibling = path.join(folder, '副本.pandastage');
    await mkdir(root);
    await mkdir(sibling);
    const before = buildProject();
    const next = structuredClone(before);
    next.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.x += 33;
    const writer = createDirectorReviewStore(folder);
    for (const time of [1300, 2100, 1700]) {
      await writer.save(before.id, root, savedPerformances(before, next, time)[0]!);
    }
    const reader = createDirectorReviewStore(folder);
    const list = (cursor?: string) => reader.list(before.id, root, cursor, 2, IDS.shot);
    const page = await list();
    expect(page.reviews.map(item => item.status === 'recorded' && item.savedPerformance?.savedAt)).toEqual([2100, 1700]);
    expect((await list(page.nextReviewId!)).reviews).toMatchObject([{ savedPerformance: { savedAt: 1300 } }]);
    const id = page.reviews[0]!.reviewId;
    expect((await reader.get(before.id, root, id)).savedPerformance?.layerId).toEqual(IDS.layerAsset);
    expect((await reader.list(before.id, root)).reviews).toEqual([]);
    expect((await reader.list(before.id, root, undefined, 2, randomUUID())).reviews).toEqual([]);
    await expect(reader.get(before.id, sibling, id)).rejects.toThrow();
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('reads a durable review after reopening and reverses only its unchanged fields through native Undo', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-director-'));
  try {
    const root = path.join(folder, 'original.pandastage');
    const copy = path.join(folder, 'duplicate.pandastage');
    await mkdir(root);
    await mkdir(copy);
    const project = buildProject();
    const shot = project.shots[0]!;
    const changed = { ...project, shots: project.shots.map(item => item === shot ? { ...shot, name: '导演修改' } : item) };
    const review = prepareDirectorReview(project, changed, [shot.id], '只撤回镜头改名');
    const writer = createDirectorReviewStore(folder);
    await writer.save(project.id, root, review);
    const reopenedReader = createDirectorReviewStore(folder);
    await expect(reopenedReader.get(project.id, copy, review.id)).rejects.toThrow();
    expect(await reopenedReader.list(project.id, copy)).toEqual({ reviews: [], nextReviewId: null });
    await expect(reopenedReader.get(randomUUID(), root, review.id)).rejects.toThrow();
    const stored = await reopenedReader.get(project.id, root, review.id);
    const later = { ...changed, name: 'Owner 精修后的项目名' };
    const editor = new EditorProjectStore();
    editor.open(root, later);
    const reverse = reverseDirectorReview(editor.getSnapshot()!.project, stored);
    expect(reverse.conflicts).toEqual([]);
    expect(reverse.project.name).toBe(later.name);
    expect(reverse.project.shots[0]!.name).toBe(shot.name);
    editor.editProject(() => reverse.project, '撤回指定修改');
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.name).toBe('导演修改');
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.name).toBe(shot.name);
    const handEdited = { ...later, shots: later.shots.map(item => item.id === shot.id ? { ...item, name: 'Owner 局部重写' } : item) };
    expect(reverseDirectorReview(handEdited, stored)).toMatchObject({ conflicts: [expect.any(Array)], project: handEdited });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it('uses an authenticated receipt to reverse one of three units after a native Project save and reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-director-wire-'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const comparisonJobId = randomUUID();
  const beforePath = path.join(dir, 'before.png');
  const afterPath = path.join(dir, 'after.png');
  await copyFile('tests/fixtures/assets/熊猫 图片.png', beforePath);
  await copyFile('tests/fixtures/assets/另一张 图片.png', afterPath);
  const beforeBytes = await readFile(beforePath);
  const afterBytes = await readFile(afterPath);
  let observationShotId: string;
  const readReviewStill = vi.fn(async (jobId: string, _scope: unknown, shotTimeMs: number) => jobId === comparisonJobId && shotTimeMs === 500
    ? { shotId: observationShotId, shotTimeMs, before: beforeBytes, after: afterBytes } : undefined);
  const senderFrame = { routingId: 3 };
  let droppedClient: Socket | undefined;
  let blockRestoreSave: { operationId: string; file: string } | undefined;
  const sender = { id: 10, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      if (request.command.name === 'director.review' && request.command.action.kind === 'reverse' &&
          !request.command.action.preview && result.ok && result.data.changed) droppedClient?.destroy();
      if (request.command.name === 'director.review' && request.command.action.kind === 'restore' &&
        request.command.action.operationId === blockRestoreSave?.operationId && blockRestoreSave && result.ok && result.data.changed) {
        // Block receipt persistence after the renderer edit, not Main's entry check.
        mkdirSync(blockRestoreSave.file);
      }
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
    frameObservation: { readReviewStill, readSavedStill: async () => undefined, reviewComparison: () => undefined, requestSaved: vi.fn(), has: () => false, request: vi.fn(), inspect: vi.fn(), whenSettled: () => undefined },
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const root = path.join(dir, 'story.pandastage');
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '原始工程' });
    const shots = new ShotService();
    // The retained candidate now verifies the project-scoped bytes of every image it uses.
    const asset = { ...buildProject().assets[0]!, relativePath: 'assets/director-plate.png',
      width: 16, height: 12, sha256: createHash('sha256').update(beforeBytes).digest('hex') };
    await writeFile(path.join(root, asset.relativePath), beforeBytes);
    const bareProject = [1, 2, 3].reduce((current, i) => shots.create(current, { name: '原镜 ' + i, durationMs: 1000 }), created.project);
    const { project: withLayer, layer } = new LayerService().createFromAsset(
      { ...bareProject, assets: [asset] },
      bareProject.shots[2]!.id,
      { version: 2, type: 'asset-image', assetId: asset.id, position: { x: 25, y: 25 } },
    );
    const project = { ...withLayer, shots: withLayer.shots.map((item, index) => index !== 2 ? item : {
      ...item, layers: item.layers.map(existing => existing.id !== layer.id ? existing : {
        ...existing, shotMotion: { tracks: [{ target: { kind: 'layer' as const, layerId: layer.id },
          property: 'transform.offsetX' as const, keys: [{ timeMs: 0, value: 25, interpolationToNext: 'linear' as const }, { timeMs: 500, value: 120, interpolationToNext: 'linear' as const }] }] },
      }),
    }) };
    const third = project.shots[2]!;
    observationShotId = third.id;
    const trackValue = () => editorProjectStore.getSnapshot()!.project.shots[2]!.layers
      .find(item => item.id === layer.id)?.shotMotion?.tracks[0]?.keys.find(key => key.timeMs === 500)?.value;
    await projects.save(root, project);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const file = path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(file);
    const getState = async () => (await run('query', { target: { kind: 'project' } })).data;
    async function commitUnit(i: number) {
      const state = await getState();
      const shot = project.shots[i]!;
      const start = (await run('rehearsal', { session: state.session, action: { kind: 'start', goal: '导演意见 ' + i,
        expectedRevision: state.revision, shotIds: [shot.id], variants: [{ label: '返工', operations: [
          { name: 'shot.rename', title: '修改 ' + i, shotId: shot.id },
          ...(i === 2 ? [{ name: 'layer.keyframe', shotId: shot.id, layerId: layer.id,
            edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 400 } } }] : []),
        ] }] } })).data;
      return (await run('rehearsal', { session: state.session, action: { kind: 'confirm', setId: start.setId,
        candidateId: start.candidates[0].id, expectedRevision: state.revision, directorNote: '意见 ' + i } })).data;
    }
    const firstUnit = await commitUnit(0);
    const secondUnit = await commitUnit(1);
    const chosen = await commitUnit(2);
    expect(chosen).toMatchObject({ status: 'confirmed', changed: true, missingImageIds: [], directorReviewStatus: 'recorded', directorReviewId: expect.any(String) });
    expect(chosen).not.toHaveProperty('directorReceipt');
    expect(trackValue()).toBe(400);
    const committed = await getState();
    const retain = (shotTimeMs: number) => run('director.review', { session: committed.session, expectedRevision: committed.revision,
      action: { kind: 'retain-still', reviewId: chosen.directorReviewId, comparisonJobId, shotTimeMs } });
    await expect(retain(540)).rejects.toThrow('Two verified frames');
    expect((await retain(500)).data).toMatchObject({ status: 'retained', shotId: third.id, shotTimeMs: 500 });
    expect(readReviewStill).toHaveBeenCalledWith(comparisonJobId, {
      projectId: project.id, instanceId: committed.session.instanceId,
      beforeRevision: chosen.revision - 1, afterRevision: chosen.revision, shotIds: [third.id],
    }, 500);
    await unlink(beforePath);
    await unlink(afterPath);
    editorProjectStore.editProject(value => ({ ...value, name: '保留后续手修' }), 'Owner 精修');
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const state = await getState();
    const list = async (afterReviewId?: string) => (await run('director.review', { session: state.session, expectedRevision: state.revision,
      action: { kind: 'list', limit: 2, ...(afterReviewId ? { afterReviewId } : {}) } })).data;
    const left = await list();
    expect(left.reviews).toHaveLength(2);
    expect(left.nextReviewId).toBe(left.reviews[1].reviewId);
    const right = await list(left.nextReviewId);
    expect(right.nextReviewId).toBeNull();
    expect([...left.reviews, ...right.reviews]).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'recorded', reviewId: firstUnit.directorReviewId, title: '意见 0' }),
      expect.objectContaining({ status: 'recorded', reviewId: secondUnit.directorReviewId, title: '意见 1' }),
      expect.objectContaining({ status: 'recorded', reviewId: chosen.directorReviewId, title: '意见 2' }),
    ]));
    const details = (await run('director.review', { session: state.session, expectedRevision: state.revision,
      action: { kind: 'detail', reviewId: chosen.directorReviewId } })).data;
    expect(details).toMatchObject({ receipt: { shotIds: [third.id], title: '意见 2',
      capture: { sessionId: state.session.sessionId, beforeRevision: expect.any(Number), afterRevision: chosen.revision },
    }, observationStatus: 'not-retained' });
    const inspectDetail = (receiptMode: 'brief' | 'standard' | 'detailed' | 'diagnostic', comparisonId?: string) =>
      run('director.review', { session: state.session, expectedRevision: state.revision,
        action: { kind: 'detail', reviewId: chosen.directorReviewId, receiptMode,
          ...(comparisonId && { comparisonJobId: comparisonId }) },
      }).then(reply => reply.data);
    const brief = await inspectDetail('brief');
    expect(brief).toEqual({
      receiptMode: 'brief',
      summary: { reviewId: chosen.directorReviewId, title: '意见 2',
        shotIds: [third.id], changeCount: details.receipt.changes.length },
      nextAction: { kind: 'detail', reviewId: chosen.directorReviewId },
    });
    expect(JSON.stringify(brief).length).toBeLessThan(JSON.stringify(details).length);
    expect(await inspectDetail('standard')).toEqual(details);
    const detailed = await inspectDetail('detailed');
    expect(detailed).toMatchObject({
      receipt: details.receipt, locators: details.locators, receiptMode: 'detailed',
      summary: { reviewId: chosen.directorReviewId, changeCount: expect.any(Number) },
      changeCounts: { byShot: [{ shotId: third.id, changeCount: details.receipt.changes.length }], shared: [] },
    });
    const diagnostics = await inspectDetail('diagnostic', randomUUID());
    expect(diagnostics).toMatchObject({ receiptMode: 'diagnostic', changeCounts: detailed.changeCounts,
      observationStatus: 'unavailable',
      evidenceChecks: { capture: 'recorded-current-session', comparison: 'unavailable-or-out-of-scope', retainedStill: 'not-requested' } });
    await expect(inspectDetail('brief', comparisonJobId)).rejects.toThrow(/invalid parameters/i);
    const mark = details.locators.find((locator: { layerId?: string; timeMs?: number }) => locator.layerId === layer.id && locator.timeMs === 500);
    expect(mark).toMatchObject({ shotId: third.id, layerId: layer.id, timeMs: 500, tracks: expect.any(Array) });
    const { name: name_, ...navigation } = mark.navigation;
    expect(name_).toBe('navigate');
    const jump = (await run('navigate', navigation)).data;
    expect(jump).toMatchObject({ shotId: third.id, layerId: layer.id, timeMs: 500, revision: state.revision, changed: false });
    const withoutComparison = (await run('director.review', { session: state.session, expectedRevision: state.revision,
      action: { kind: 'detail', reviewId: chosen.directorReviewId, comparisonJobId: randomUUID() } })).data;
    expect(withoutComparison).toMatchObject({ observationStatus: 'unavailable' });
    const durableStill = (await run('director.review', { session: state.session, expectedRevision: state.revision,
      action: { kind: 'detail', reviewId: chosen.directorReviewId, includeRetainedStill: true } })).data;
    expect(durableStill).toMatchObject({ observationStatus: 'retained-still', retainedStill: {
      shotId: third.id, shotTimeMs: 500, beforePng: beforeBytes.toString('base64'), afterPng: afterBytes.toString('base64'),
      evidence: { comparisonJobId, receiptDigest: expect.stringMatching(/^[0-9a-f]{64}$/u) },
    } });
    const reviewRoot = path.join(dir, 'director-review');
    const retainedFile = path.join(reviewRoot, (await readdir(reviewRoot))[0]!, chosen.directorReviewId + '.json.still');
    const substituted = JSON.parse(await readFile(retainedFile, 'utf8'));
    const inspectStill = () => run('director.review', { session: state.session, expectedRevision: state.revision,
      action: { kind: 'detail', reviewId: chosen.directorReviewId, includeRetainedStill: true, receiptMode: 'diagnostic' },
    }).then(reply => reply.data);
    expect(await inspectStill()).toMatchObject({ evidenceChecks: { retainedStill: 'verified' } });
    const legacy = { ...substituted };
    delete legacy.evidence;
    await writeFile(retainedFile, JSON.stringify(legacy));
    expect(await inspectStill()).toMatchObject({
      evidenceChecks: { retainedStill: 'legacy-unbound' }, observationStatus: 'retained-still',
    });
    substituted.beforePng = afterBytes.toString('base64');
    await writeFile(retainedFile, JSON.stringify(substituted));
    const missingStill = (await run('director.review', { session: state.session, expectedRevision: state.revision,
      action: { kind: 'detail', reviewId: chosen.directorReviewId, includeRetainedStill: true } })).data;
    expect(missingStill).toMatchObject({ observationStatus: 'unavailable' });
    expect(missingStill).not.toHaveProperty('retainedStill');
    expect(trackValue()).toBe(400);
    const operationId = randomUUID();
    const reversal = { session: state.session, expectedRevision: state.revision,
      action: { kind: 'reverse', reviewId: chosen.directorReviewId, operationId } };
    const unreadable = path.join(reviewRoot, (await readdir(reviewRoot))[0]!, operationId + '.json');
    await writeFile(unreadable, '{');
    await expect(run('director.review', reversal)).rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(trackValue()).toBe(400);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(state.revision);
    await unlink(unreadable);
    const lookup = { ...reversal, action: { ...reversal.action, receiptOnly: true } };
    // The first request may never have reached Main. Even at the new revision
    // a receipt-only lookup must not perform the previously previewed edit.
    editorProjectStore.editProject(value => ({ ...value, name: '回执补查前的独立手修' }), 'Owner 再改');
    const currentRevision = (await getState()).revision;
    expect(currentRevision).toBe(state.revision + 1);
    await expect(run('director.review', { ...lookup, expectedRevision: currentRevision })).rejects
      .toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });
    expect(editorProjectStore.getSnapshot()!.revision).toBe(currentRevision);
    expect(trackValue()).toBe(400);
    const wire = JSON.parse(await readFile(file, 'utf8'));
    let received = '';
    await new Promise<void>((resolve, reject) => {
      droppedClient = createConnection({ host: '127.0.0.1', port: wire.port });
      droppedClient.setTimeout(3000, () => droppedClient?.destroy(new Error('Desktop test request timed out')));
      droppedClient.on('data', data => { received += data; });
      droppedClient.once('error', reject);
      droppedClient.once('close', () => resolve());
      droppedClient.once('connect', () => droppedClient?.write(JSON.stringify({
        protocol: wire.protocol, credential: wire.credential, command: {
          name: 'director.review', ...reversal, expectedRevision: currentRevision,
        },
      }) + '\n'));
    });
    expect(received).toBe('');
    droppedClient = undefined;
    expect(editorProjectStore.getSnapshot()!.revision).toBe(currentRevision + 1);
    const arrivedAgain = (await run('director.review', lookup)).data;
    expect(arrivedAgain).toMatchObject({ status: 'reversed', directorReviewId: operationId, directorReviewStatus: 'recorded',
      restoreAction: { kind: 'restore', reviewId: operationId } });
    expect(arrivedAgain.restoreAction).not.toHaveProperty('operationId');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(currentRevision + 1);
    const current = editorProjectStore.getSnapshot()!.project;
    expect(current.shots.map(shot => shot.name)).toEqual(['修改 0', '修改 1', '原镜 3']);
    expect(current.name).toBe('回执补查前的独立手修');
    expect(trackValue()).toBe(120);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[2]!.name).toBe('修改 2');
    expect(trackValue()).toBe(400);
    expect(editorProjectStore.redo()).toBe(true);
    expect(trackValue()).toBe(120);
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const reopened = await getState();
    const restoreId = randomUUID();
    const blockedFile = path.join(path.dirname(unreadable), restoreId + '.json');
    blockRestoreSave = { operationId: restoreId, file: blockedFile };
    const restore = { session: reopened.session, expectedRevision: reopened.revision,
      action: { kind: 'restore', reviewId: operationId, operationId: restoreId } };
    const pendingRestore = (await run('director.review', restore)).data;
    expect(pendingRestore).toMatchObject({ status: 'restored', changed: true, directorReviewStatus: 'pending', operationId: restoreId,
      checkReceiptAction: { ...restore.action, receiptOnly: true } });
    expect(pendingRestore).not.toHaveProperty('restoreAction');
    const restoredRevision = editorProjectStore.getSnapshot()!.revision;
    expect(restoredRevision).toBe(reopened.revision + 1);
    expect(trackValue()).toBe(400);
    await rm(blockedFile, { recursive: true });
    blockRestoreSave = undefined;
    const recoveredRestore = (await run('director.review', { ...restore, action: pendingRestore.checkReceiptAction })).data;
    expect(recoveredRestore)
      .toMatchObject({ status: 'restored', changed: false, recovered: true, directorReviewStatus: 'recorded', directorReviewId: restoreId });
    expect(recoveredRestore).not.toHaveProperty('restoreAction');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(restoredRevision);
    expect(trackValue()).toBe(400);
    expect(editorProjectStore.getSnapshot()!.project.name).toBe('回执补查前的独立手修');
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
}, 10_000);

it('finds the exact confirmed rehearsal after the client drops and distinguishes it from a saved result after restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-confirm-recover-'));
  const root = path.join(dir, 'original.pandastage');
  const copy = path.join(dir, 'same-id-copy.pandastage');
  const projects = new ProjectService();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  let droppedClient: Socket | undefined;
  let deferredAck: (() => void) | undefined;
  let stop: (() => void) | undefined;
  let confirmations = 0;
  const sender = { id: 10, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      const acknowledge = () => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame },
        { requestId: request.requestId, result });
      if (request.command.name === 'rehearsal' && request.command.action.kind === 'confirm' &&
          result.ok && result.data.status === 'confirmed' && result.data.changed) {
        confirmations++;
        deferredAck = acknowledge;
        droppedClient?.destroy();
      } else acknowledge();
    } };
  const start = async () => {
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir,
      appVersion: 'test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const descriptor = path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
    return { descriptor, run: await desktopAutomationSocket(descriptor) };
  };
  try {
    const { project } = await projects.create(root, { name: '确认回访' });
    const shotProject = new ShotService().create(project, { name: '原镜头', durationMs: 1000 });
    const shotId = shotProject.shots[0]!.id;
    const control = new LayerService().createControl(shotProject, shotId);
    const sequenceId = randomUUID(), firstOccurrence = randomUUID(), secondOccurrence = randomUUID();
    const key = (value: number) => ({ name: 'layer.keyframe' as const, shotId, layerId: control.layer.id,
      edit: { kind: 'upsert' as const, timeMs: 500, values: { 'transform.offsetX': value } } });
    const authored = ProjectSchema.parse({ ...applyDesktopLayerKeyframe(control.project, key(10)).project,
      activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '重复出镜',
        occurrences: [firstOccurrence, secondOccurrence].map(id => ({ id, shotId, sourceInMs: 0, sourceOutMs: 1000 })) }] });
    await projects.save(root, authored);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const startup = await start();
    const { descriptor } = startup;
    let run = startup.run;
    const state = async () => (await run('query', { target: { kind: 'project' } })).data;
    const before = await state();
    const rehearsal = (await run('rehearsal', { session: before.session, action: {
      kind: 'start', goal: '只改镜头名', shotIds: [shotId], expectedRevision: before.revision, variants: [
        { label: '可恢复的选项', operations: [{ name: 'shot.rename', shotId, title: '新镜头' }, key(40)] },
      ],
    } })).data;
    const selection = { setId: rehearsal.setId, candidateId: rehearsal.candidates[0].id,
      candidateVersion: rehearsal.candidates[0].version };
    const { port, protocol, credential } = JSON.parse(await readFile(descriptor, 'utf8'));
    let stdout = '';
    await new Promise<void>((resolve, reject) => {
      droppedClient = createConnection({ host: '127.0.0.1', port });
      droppedClient.setTimeout(3000, () => droppedClient?.destroy(new Error('Timed out waiting to drop the receipt connection')));
      droppedClient.on('data', bytes => { stdout += bytes; });
      droppedClient.once('error', reject);
      droppedClient.once('close', () => resolve());
      droppedClient.once('connect', () => droppedClient?.write(JSON.stringify({
        protocol, credential, command: { name: 'rehearsal', session: before.session, action: {
          kind: 'confirm', setId: selection.setId, candidateId: selection.candidateId, expectedRevision: before.revision,
          directorNote: '只选这版的镜头名',
          reviewOccurrence: { shotId, sequenceId, occurrenceId: secondOccurrence },
          observeAfter: { shotId, jobId: randomUUID(), samples: { kind: 'frames', frameIndexes: [99999] } },
        } },
      }) + '\n'));
    });
    expect(stdout).toBe('');
    expect(deferredAck).toBeTypeOf('function');
    expect(confirmations).toBe(1);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe('新镜头');
    const lookup = async (wanted = selection) => {
      const current = await state();
      return (await run('director.review', { session: current.session, expectedRevision: current.revision,
        action: { kind: 'confirmation', selection: wanted },
      })).data;
    };
    expect(await lookup()).toMatchObject({ status: 'not-proven', matches: [], nextReviewId: null });
    deferredAck?.();
    let reviewId = '';
    await vi.waitFor(async () => {
      const result = await lookup();
      expect(result).toMatchObject({ status: 'recorded', selection, matches: [
        { reviewId: expect.any(String), savedTargets: 'not-verified', title: '只选这版的镜头名' },
      ] });
      reviewId = result.matches[0].reviewId;
    });
    expect(await lookup({ ...selection, candidateVersion: selection.candidateVersion + 1 }))
      .toMatchObject({ status: 'not-proven', matches: [] });
    expect(confirmations).toBe(1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    stop?.();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    ({ run } = await start());
    const reopened = await state();
    expect(reopened.session.sessionId).not.toBe(before.session.sessionId);
    expect(await lookup()).toMatchObject({ status: 'recorded', matches: [{ reviewId, savedTargets: 'match' }] });
    const detail = (await run('director.review', { session: reopened.session, expectedRevision: reopened.revision,
      action: { kind: 'detail', reviewId } })).data;
    expect(detail.locators).toContainEqual(expect.objectContaining({ reviewLocations: [
      expect.objectContaining({ occurrenceId: secondOccurrence, sequenceId, frame: 36 }),
    ] }));
    expect(confirmations).toBe(1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    await cp(root, copy, { recursive: true });
    editorProjectStore.open(copy, (await projects.openReadOnly(copy)).project);
    expect((await state()).session.projectId).toBe(reopened.session.projectId);
    expect(await lookup()).toMatchObject({ status: 'not-proven', matches: [] });
  } finally {
    droppedClient?.destroy();
    stop?.();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps committed history failures scoped, retries the missing action only, and exposes unreadable rows without hiding good records', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-history-failure-'));
  try {
    const root = path.join(folder, 'original.pandastage');
    const copy = path.join(folder, 'copy.pandastage');
    await mkdir(root); await mkdir(copy);
    const before = buildProject();
    const next = structuredClone(before);
    next.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 33;
    const writer = createDirectorReviewStore(folder);
    expect(await writer.recordSavedPerformances(path.join(folder, 'not-a-project'), before, next, 999))
      .toEqual([{ shotId: IDS.shot, pending: 0, omitted: 1 }]);
    let saveTime = 1000;
    let enteredHistory!: () => void, releaseHistory!: () => void;
    const historyEntered = new Promise<void>(resolve => { enteredHistory = resolve; });
    const historyReleased = new Promise<void>(resolve => { releaseHistory = resolve; });
    const projects = new ProjectService({ onProjectSaved: async (target, saved, _revision, context) => {
      if (saveTime === 2000) { enteredHistory(); await historyReleased; }
      return context?.previous && writer.recordSavedPerformances(target, context.previous, saved, saveTime);
    } });
    await writeFile(path.join(root, 'project.json'), JSON.stringify(before));
    expect((await projects.save(root, next)).savedPerformanceIssues).toBeUndefined();
    const base = path.join(folder, 'director-review', (await readdir(path.join(folder, 'director-review')))[0]!);
    const oldFile = path.join(base, (await readdir(base))[0]!);
    const later = structuredClone(next);
    later.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 25;
    // Block only the new history write while the project itself can still save.
    const moved = `${base}-backup`;
    const { rename } = await import('node:fs/promises');
    await rename(base, moved); await writeFile(base, 'blocked');
    saveTime = 2000;
    // Delay only the post-commit history write: revision 1 is already on disk
    // while the editor can still continue editing revision 2.
    const renderer = new EditorProjectStore();
    renderer.open(root, next);
    renderer.updateProject(later);
    const saving = saveCurrentProject({ save: async request => ({ ok: true,
      value: await projects.save(request.projectRoot, request.project, request.revision) }) }, renderer);
    await historyEntered;
    const newest = structuredClone(later);
    newest.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.y += 17;
    renderer.updateProject(newest);
    releaseHistory();
    const saved = await saving;
    expect(saved).toMatchObject({ ok: true, savedRevision: 1, acknowledgement: 'stale',
      value: { savedPerformanceIssues: [{ shotId: IDS.shot, pending: 1, omitted: 0 }] } });
    if (!saved.ok) throw new Error('Expected committed disk save and failed history write.');
    const feedback = formatProjectSaveFeedback(saved, renderer.getSnapshot());
    expect(feedback).toContain('已保存修订 1');
    expect(feedback).toContain('修订 2 仍有未保存更改');
    expect(feedback).toContain(later.shots[0]!.name + '（1 项待补存）');
    expect(renderer.getSnapshot()).toMatchObject({ dirty: true, revision: 2, project: newest });
    expect(renderer.getSavedProjectSnapshot()?.project).toEqual(saved.value.project);
    expect((await projects.open(root)).project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x).toBe(558);
    expect((await writer.list(before.id, copy, undefined, 20, IDS.shot)).historyIssues).toEqual([]);
    expect(await writer.list(before.id, root, undefined, 20, IDS.shot)).toMatchObject({
      reviews: [], historyReadUnavailable: true, historyIssues: [{ shotId: IDS.shot, pending: 1, omitted: 0 }],
    });
    await unlink(base); await rename(moved, base);
    // The next formal save succeeds without any newly failed history, but the
    // old receipt must still be offered by the actual native close helper.
    saveTime = 3000;
    const subsequent = await projects.save(root, newest);
    expect(subsequent.savedPerformanceIssues).toBeUndefined();
    const prompt = vi.fn(async () => ({ response: 0 }));
    const retry = vi.fn((shotId: string) => writer.retrySavedPerformances(before.id, root, shotId));
    await cp(root, copy, { recursive: true });
    const copied = await projects.open(copy);
    expect(copied.project.id).toBe(before.id);
    const retryCopy = vi.fn((shotId: string) => writer.retrySavedPerformances(before.id, copy, shotId));
    await confirmSavedPerformanceIssues(copied, prompt, retryCopy,
      () => writer.readSavedPerformanceIssues(before.id, copy));
    expect(prompt).not.toHaveBeenCalled();
    expect(retryCopy).not.toHaveBeenCalled();
    await confirmSavedPerformanceIssues(subsequent, prompt, retry,
      () => writer.readSavedPerformanceIssues(before.id, root));
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      buttons: ['重试补存', '继续', '取消'], detail: expect.stringContaining(later.shots[0]!.name + '（1 项）'),
    }));
    expect(retry).toHaveBeenCalledExactlyOnceWith(IDS.shot);
    expect(await writer.readSavedPerformanceIssues(before.id, root)).toEqual([]);
    const savedPage = await writer.list(before.id, root, undefined, 20, IDS.shot);
    expect(savedPage.reviews.map(item => item.status === 'recorded' && item.savedPerformance?.savedAt)).toEqual([3000, 2000, 1000]);
    await writeFile(oldFile, 'broken record');
    const reopened = createDirectorReviewStore(folder);
    const page = await reopened.list(before.id, root, undefined, 20, IDS.shot);
    expect(page.reviews.map(item => item.status)).toEqual(['recorded', 'recorded', 'unavailable']);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('warns on clean exit with an offline original directory and retries the original physical owner exactly once', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-history-offline-'));
  try {
    const root = path.join(folder, 'original.pandastage'), absent = path.join(folder, 'offline.pandastage');
    const copy = path.join(folder, 'copy.pandastage'), alias = path.join(folder, 'editor-alias');
    const { rename, symlink } = await import('node:fs/promises');
    await mkdir(root);
    await symlink(root, alias, 'junction');
    const before = buildProject(), next = structuredClone(before);
    next.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 33;
    const writer = createDirectorReviewStore(folder);
    const projects = new ProjectService({ onProjectSaved: (target, saved, _revision, context) =>
      context?.previous && writer.recordSavedPerformances(target, context.previous, saved, 1000, alias) });
    await writeFile(path.join(root, 'project.json'), JSON.stringify(before));
    // Prevent just the history write, not project.json.
    await writeFile(path.join(folder, 'director-review'), 'blocked');
    expect((await projects.save(root, next)).savedPerformanceIssues).toEqual([{ shotId: IDS.shot, pending: 1, omitted: 0 }]);
    await unlink(path.join(folder, 'director-review'));
    const saved = await projects.save(root, next);
    expect(saved.savedPerformanceIssues).toBeUndefined();
    await cp(root, copy, { recursive: true });
    await rename(root, absent);
    const pending = [{ shotId: IDS.shot, pending: 1, omitted: 0, directoryUnavailable: true }];
    expect(await writer.readSavedPerformanceIssues(before.id, root)).toEqual(pending);
    expect(await writer.readSavedPerformanceIssues(before.id, alias)).toEqual(pending);
    expect(await writer.readSavedPerformanceIssues(before.id, copy)).toEqual([]);
    const prompt = vi.fn(async () => ({ response: 1 }));
    const retry = vi.fn((shotId: string) => writer.retrySavedPerformances(before.id, alias, shotId));
    const controller = new UnsavedCloseController({ getDirtyProject: () => null, prompt: vi.fn(), save: vi.fn(), discard: vi.fn(),
      reportDiscardFailure: vi.fn(), reportSaveFailure: vi.fn(),
      confirmHistoryBeforeExit: () => confirmSavedPerformanceIssues({ ...saved, projectRoot: alias }, prompt, retry,
        () => writer.readSavedPerformanceIssues(before.id, alias), false) });
    expect(await controller.requestClose()).toBe('allow-close');
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      buttons: ['重试补存', '继续', '取消'], detail: expect.stringContaining('目录暂时无法核对'),
    }));
    expect(retry).not.toHaveBeenCalled();
    expect(await writer.retrySavedPerformances(before.id, copy, IDS.shot)).toEqual([]);
    // A same-ID physical replacement at the old path must not absorb a pending delta.
    await rename(copy, root);
    expect(await writer.retrySavedPerformances(before.id, root, IDS.shot)).toEqual(pending);
    expect(await writer.retrySavedPerformances(before.id, alias, IDS.shot)).toEqual(pending);
    expect(await readdir(root)).toEqual(['project.json']);
    await rename(root, copy);
    await rename(absent, root);
    expect(await writer.readSavedPerformanceIssues(before.id, root)).toEqual([{ shotId: IDS.shot, pending: 1, omitted: 0 }]);
    prompt.mockClear(); prompt.mockResolvedValue({ response: 0 });
    expect(await controller.requestClose()).toBe('allow-close');
    expect(retry).toHaveBeenCalledExactlyOnceWith(IDS.shot);
    expect(await writer.retrySavedPerformances(before.id, root, IDS.shot)).toEqual([]);
    expect((await writer.list(before.id, root, undefined, 20, IDS.shot)).reviews).toHaveLength(1);
    expect((await writer.list(before.id, copy, undefined, 20, IDS.shot)).reviews).toHaveLength(0);
    expect((await projects.openReadOnly(root)).project).toEqual(next);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('recovers each verified physical owner independently after both same-ID directories accumulate pending history', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-history-two-pending-'));
  try {
    const root = path.join(folder, 'original.pandastage');
    const original = path.join(folder, 'offline-original.pandastage');
    const copy = path.join(folder, 'copy.pandastage');
    const { rename } = await import('node:fs/promises');
    await mkdir(root);
    const before = buildProject(), savedA = structuredClone(before), savedB = structuredClone(before);
    savedA.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 33;
    savedB.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 72;
    const writer = createDirectorReviewStore(folder);
    let savedAt = 1000;
    const projects = new ProjectService({ onProjectSaved: (target, saved, _revision, context) =>
      context?.previous && writer.recordSavedPerformances(target, context.previous, saved, savedAt) });
    await writeFile(path.join(root, 'project.json'), JSON.stringify(before));
    await cp(root, copy, { recursive: true });
    const blockedHistory = path.join(folder, 'director-review');
    // Both successful project saves fail only their history writes.
    await writeFile(blockedHistory, 'blocked');
    const pending = [{ shotId: IDS.shot, pending: 1, omitted: 0 }];
    expect((await projects.save(root, savedA)).savedPerformanceIssues).toEqual(pending);
    await rename(root, original);
    await rename(copy, root);
    savedAt = 2000;
    expect((await projects.save(root, savedB)).savedPerformanceIssues).toEqual(pending);
    await unlink(blockedHistory);

    // With neither owner available, never guess between retained entries.
    await rename(root, copy);
    await expect(writer.readSavedPerformanceIssues(before.id, root)).rejects.toThrow('cannot be verified');
    await expect(writer.retrySavedPerformances(before.id, root, IDS.shot)).rejects.toThrow('cannot be verified');
    await expect(readdir(blockedHistory)).rejects.toMatchObject({ code: 'ENOENT' });
    await rename(copy, root);

    const recorded = async () => {
      // A fresh read has no retained failures; inspect the durable receipt(s)
      // independently of the in-session pending-owner lookup.
      const reader = createDirectorReviewStore(folder);
      const page = await reader.list(before.id, root, undefined, 20, IDS.shot);
      return Promise.all(page.reviews.map(row => reader.get(before.id, root, row.reviewId)));
    };
    const unavailable = [{ ...pending[0], directoryUnavailable: true }];
    expect(await writer.readSavedPerformanceIssues(before.id, root)).toEqual(unavailable);
    // Retrying B from the native close history prompt settles only B. The
    // second prompt must still warn about A before closing the editor.
    const prompt = vi.fn()
      .mockResolvedValueOnce({ response: 0 })
      .mockResolvedValueOnce({ response: 1 });
    const retry = vi.fn((shotId: string) => writer.retrySavedPerformances(before.id, root, shotId));
    await confirmSavedPerformanceIssues({ project: savedB, projectRoot: root }, prompt, retry,
      () => writer.readSavedPerformanceIssues(before.id, root), false);
    expect(retry).toHaveBeenCalledExactlyOnceWith(IDS.shot);
    expect(await retry.mock.results[0]!.value).toEqual(unavailable);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt).toHaveBeenNthCalledWith(2, expect.objectContaining({
      detail: expect.stringContaining('目录暂时无法核对'),
    }));
    const [receiptB] = await recorded();
    expect(receiptB).toMatchObject({ savedPerformance: { savedAt: 2000 }, changes: [
      expect.objectContaining({ before: 500, after: 572 }),
    ] });
    expect(await recorded()).toHaveLength(1);
    expect((await projects.openReadOnly(root)).project).toEqual(savedB);
    // B is settled, but the other owner's pending receipt remains visible as
    // unavailable at the replacement path. Repeat cannot write it into B.
    expect(await writer.readSavedPerformanceIssues(before.id, root)).toEqual(unavailable);
    expect(await writer.retrySavedPerformances(before.id, root, IDS.shot)).toEqual(unavailable);
    expect(await recorded()).toHaveLength(1);

    await rename(root, copy);
    await rename(original, root);
    expect(await writer.readSavedPerformanceIssues(before.id, root)).toEqual(pending);
    expect(await writer.retrySavedPerformances(before.id, root, IDS.shot)).toEqual([]);
    expect(await writer.retrySavedPerformances(before.id, root, IDS.shot)).toEqual([]);
    const receipts = await recorded();
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toEqual(receiptB);
    expect(receipts[1]).toMatchObject({ savedPerformance: { savedAt: 1000 }, changes: [
      expect.objectContaining({ before: 500, after: 533 }),
    ] });
    expect((await projects.openReadOnly(root)).project).toEqual(savedA);
    expect((await projects.openReadOnly(copy)).project).toEqual(savedB);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('warns about the unmatched pending owner even when the verified directory has its own permanent omissions', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-history-pending-omitted-'));
  try {
    const root = path.join(folder, 'original.pandastage');
    const original = path.join(folder, 'offline-original.pandastage');
    const copy = path.join(folder, 'copy.pandastage');
    const { rename } = await import('node:fs/promises');
    await mkdir(root);
    const before = buildProject(), savedA = structuredClone(before), savedB = structuredClone(before);
    savedA.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 33;
    savedB.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 72;
    // One ordinary motion, one genuinely oversized expression history delta.
    savedB.shots[0]!.timelineEvents.push(...Array.from({ length: 513 }, () => ({
      id: randomUUID(), type: 'expression' as const, expressionId: IDS.expressionAngry,
      layerId: IDS.layerChar, startMs: 542, endMs: 542,
    })));
    const writer = createDirectorReviewStore(folder);
    let savedAt = 1000;
    const projects = new ProjectService({ onProjectSaved: (target, saved, _revision, context) =>
      context?.previous && writer.recordSavedPerformances(target, context.previous, saved, savedAt) });
    await writeFile(path.join(root, 'project.json'), JSON.stringify(before));
    await cp(root, copy, { recursive: true });
    const blockedHistory = path.join(folder, 'director-review');
    await writeFile(blockedHistory, 'blocked');
    expect((await projects.save(root, savedA)).savedPerformanceIssues).toEqual([{ shotId: IDS.shot, pending: 1, omitted: 0 }]);
    await rename(root, original); await rename(copy, root);
    savedAt = 2000;
    expect((await projects.save(root, savedB)).savedPerformanceIssues).toEqual([{ shotId: IDS.shot, pending: 1, omitted: 1 }]);
    await unlink(blockedHistory);

    const unavailableOmission = [{ shotId: IDS.shot, pending: 0, omitted: 1, directoryUnavailable: true }];
    const read = () => writer.readSavedPerformanceIssues(before.id, root);
    expect(await read()).toEqual([{ shotId: IDS.shot, pending: 1, omitted: 1, directoryUnavailable: true }]);
    const retry = vi.fn((shotId: string) => writer.retrySavedPerformances(before.id, root, shotId));
    const prompt = vi.fn().mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 });
    await confirmSavedPerformanceIssues({ project: savedB, projectRoot: root }, prompt, retry, read, false);
    expect(retry).toHaveBeenCalledExactlyOnceWith(IDS.shot);
    // Do not label A's pending record as a B record or provide its shot to
    // the retry loop. Preserve B's omission and disclose the unavailable owner.
    expect(await retry.mock.results[0]!.value).toEqual(unavailableOmission);
    expect(prompt).toHaveBeenNthCalledWith(2, expect.objectContaining({
      detail: expect.stringContaining('目录暂时无法核对'),
    }));
    expect(await read()).toEqual(unavailableOmission);

    // With only B's omission and A still offline, a new close still warns
    // about the unresolved directory; A cannot silently disappear.
    prompt.mockClear(); retry.mockClear();
    prompt.mockResolvedValue({ response: 2 });
    await confirmSavedPerformanceIssues({ project: savedB, projectRoot: root }, prompt, retry, read, false);
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      detail: expect.stringContaining('目录暂时无法核对'),
    }));
    expect(retry).not.toHaveBeenCalled();
    const reader = createDirectorReviewStore(folder);
    const records = async () => (await reader.list(before.id, root, undefined, 20, IDS.shot)).reviews;
    expect(await records()).toMatchObject([{ savedPerformance: { savedAt: 2000 } }]);

    // Restore A while the warning is still open. "Retry check" must
    // resolve the current owner again, even though reading B succeeded.
    prompt.mockClear();
    prompt.mockImplementationOnce(async options => {
      expect(options.buttons[0]).toBe('重试检查');
      await rename(root, copy); await rename(original, root);
      expect(await read()).toEqual([{ shotId: IDS.shot, pending: 1, omitted: 0 }]);
      return { response: 0 };
    }).mockResolvedValueOnce({ response: 1 });
    expect(await confirmSavedPerformanceIssues({ project: savedB, projectRoot: root }, prompt, retry, read, false)).toBe(false);
    expect(retry).toHaveBeenCalledExactlyOnceWith(IDS.shot);
    expect(await read()).toEqual(unavailableOmission);
    expect(await writer.retrySavedPerformances(before.id, root, IDS.shot)).toEqual(unavailableOmission);
    expect(await writer.retrySavedPerformances(before.id, root, IDS.shot)).toEqual(unavailableOmission);
    expect(await records()).toMatchObject([{ savedPerformance: { savedAt: 2000 } }, { savedPerformance: { savedAt: 1000 } }]);
    expect((await projects.openReadOnly(root)).project).toEqual(savedA);
    expect((await projects.openReadOnly(copy)).project).toEqual(savedB);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
