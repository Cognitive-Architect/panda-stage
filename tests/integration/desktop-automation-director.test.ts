import { LayerService } from '../../src/domain/services/LayerService';
import { ShotService } from '../../src/domain/services/ShotService';
import { EventEmitter } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import type { BrowserWindow, IpcMain } from 'electron';
import { vi } from 'vitest';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { ProjectService } from '../../src/main/services/ProjectService';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { prepareDirectorReview, reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { buildProject } from '../unit/domain/testProject';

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
