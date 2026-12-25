import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it('executes three selected native director units, with scoped formal evidence and one review per revision', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-director-production-'));
  const projectRoot = path.join(dir, 'director.pandastage');
  await mkdir(projectRoot);
  const project = new DialogueService().create(new ShotService().create(buildProject(), { name: '不动', durationMs: 1000 }),
    { shotId: IDS.shot, speakerType: 'narrator', text: '原来如此', pointTimeMs: 250 });
  project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.depth = 0;
  editorProjectStore.open(projectRoot, project);
  const original = editorProjectStore.getSnapshot()!;
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  const untouched = project.shots[1];
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  const requests: string[] = [];
  let holdRevision = false;
  let signalLateDispatched: () => void = () => undefined;
  const lateDispatched = new Promise<void>(resolve => { signalLateDispatched = resolve; });
  let lateRevisionReply: { requestId: string; result: ReturnType<typeof executeDesktopAutomation> } | undefined;
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    requests.push(request.command.name);
    const result = executeDesktopAutomation(request, () => false);
    if (request.command.name === 'query' && result.ok) result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
      lifecycleAvailable: true, visualAvailable: true,
    };
    if (request.command.name === 'director.unit.apply' && request.command.revision.goal === '晚到回执' && holdRevision) {
      lateRevisionReply = { requestId: request.requestId, result };
      signalLateDispatched();
      return;
    }
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: path.resolve('scripts/panda-live.cjs'),
    userData: dir, appVersion: 'test', readLiveProjectSnapshot: root => root === projectRoot
      ? { ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()! } : null,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const descriptor = (await readdir(dir)).find(file => file.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const { data: identity } = await run('session.info');
    const session = { sessionId: identity.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId() };
    const operationId = randomUUID();
    const unit = (id: string, goal: string, target: object, value: string | number, alternative: string | number, dependsOn?: string[]) => ({
      id, dependsOn, revise: { goal, shotId: IDS.shot, target, select: 'picked',
        candidates: [{ id: 'alternative', value: alternative }, { id: 'picked', value }], budget: { maxCandidates: 2, maxPlanningMs: 5000 } },
    });
    const units = [
      unit('title', '镜头改称突然的响声', { kind: 'shot-title' }, '突然的响声', '诡异的响声'),
      unit('line', '台词更像惊讶', { kind: 'dialogue-text', dialogueId }, '什么声音？', '吓我一跳！'),
      unit('motion', '道具后退', { kind: 'root-key', layerId: IDS.layerAsset, timeMs: 500, property: 'transform.offsetX' }, 80, 30, ['title']),
    ];
    expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'director.unit.apply',
      session, expectedRevision: original.revision, revision: units[0]!.revise }).success).toBe(false);
    const submitted = { operationId, session, expectedRevision: original.revision, script: { units } };
    await run('production.submit', submitted);
    const status = await vi.waitFor(async () => {
      const result = await run('production.status', { operationId, session });
      expect(result.data.status).not.toBe('running');
      return result;
    });
    expect(status).toMatchObject({ ok: true, data: { status: 'completed', steps: units.map((entry, index) => ({
      id: entry.id, status: 'succeeded', revision: original.revision + index + 1, directorReviewId: expect.any(String),
      directorRevision: { shotId: IDS.shot, changed: true, reviewStatus: 'recorded' },
    })) } });
    expect(new Set(status.data.steps.map((step: { directorReviewId: string }) => step.directorReviewId)).size).toBe(3);
    const observed = await run('production.status', { operationId, session, unit: { id: 'motion' } });
    expect(observed).toMatchObject({ ok: true, data: { items: expect.arrayContaining([
      expect.objectContaining({ kind: 'director-revision', targetKind: 'root-key', layerId: IDS.layerAsset, timeMs: 500, before: expect.stringContaining('"x":500'),
        after: expect.stringContaining('"x":580'), selected: 'picked', verification: 'native-evaluation' }),
    ]) } });
    const final = editorProjectStore.getSnapshot()!;
    expect(final.project.shots[0]).toMatchObject({ name: '突然的响声', dialogues: [{ id: dialogueId, text: '什么声音？' }] });
    expect(final.project.shots[1]).toEqual(untouched);
    expect(final.project.assets).toEqual(original.project.assets);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
    await expect(run('production.submit', { ...submitted, durable: true, expectedRevision: final.revision,
      script: { units: [unit('repeat', '同号再次派发', { kind: 'shot-title' }, '不能覆盖', '备选')] } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    expect(await run('production.status', { operationId, session })).toEqual(status);
    expect(editorProjectStore.getSnapshot()).toBe(final);
    const story = await run('editorial.sequence', { session, action: { kind: 'story.search', expectedRevision: final.revision, text: '什么声音' } });
    const storyTarget = story.data.hits[0];
    const context = await run('director.review', { session, expectedRevision: final.revision,
      action: { kind: 'story-context', target: storyTarget, productionOperationId: operationId } });
    expect(context).toMatchObject({ ok: true, data: {
      target: { shotId: IDS.shot, eventId: dialogueId },
      projectSave: { revision: final.revision, dirty: true, status: 'unsaved' },
      production: { scope: 'current-session-only', total: 1, operations: [{ ok: true, data: { operationId, status: 'completed' } }] },
      drafts: { summaries: [], total: 0 },
      reviews: { reviews: expect.arrayContaining([expect.objectContaining({ reviewId: status.data.steps[1].directorReviewId, storyScope: 'source-only' })]) },
      manualConflicts: { status: 'not-evaluated' },
    } });
    expect(editorProjectStore.getSnapshot()).toBe(final);
    const reviewId = status.data.steps[1].directorReviewId;
    expect(await run('director.review', { session, expectedRevision: final.revision, action: { kind: 'detail', reviewId } }))
      .toMatchObject({ ok: true });

    expect(await run('director.review', { session, expectedRevision: final.revision,
      action: { kind: 'detail', reviewId: status.data.steps[2].directorReviewId } })).toMatchObject({
      ok: true, data: { locators: [expect.objectContaining({ shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500 })] },
    });

    const tooSmall = structuredClone(units[0]!);
    tooSmall.revise.budget.maxCandidates = 1;
    const rejected = randomUUID();
    const skipped = unit('skipped', '必须先改标题', { kind: 'shot-title' }, '不能写', '也不能写', ['title']);
    const independent = unit('independent', '已有正确标题不重写', { kind: 'shot-title' }, '突然的响声', '没选这个');
    await run('production.submit', { ...submitted, operationId: rejected, expectedRevision: final.revision,
      script: { units: [tooSmall, skipped, independent] } });
    const rejectedStatus = await vi.waitFor(async () => {
      const result = await run('production.status', { operationId: rejected, session });
      expect(result.data.status).toBe('partial');
      return result;
    });
    expect(rejectedStatus.data.steps).toMatchObject([{ id: 'title', status: 'failed', code: 'BUDGET_EXHAUSTED' },
      { id: 'skipped', status: 'blocked' },
      { id: 'independent', status: 'succeeded', revision: final.revision, directorRevision: { changed: false, reviewStatus: 'not-needed' } }]);
    expect(editorProjectStore.getSnapshot()).toBe(final);
    // The save owner changes only the acknowledged on-disk baseline here.
    editorProjectStore.markSaved(final.project, final.revision);
    const savedSnapshot = editorProjectStore.getSnapshot()!;
    expect(savedSnapshot.dirty).toBe(false);
    const undoCount = editorProjectStore.history.getSnapshot().undoCount;
    const savedContext = await run('director.review', { session, expectedRevision: final.revision,
      action: { kind: 'story-context', target: storyTarget, productionOperationId: operationId } });
    expect(savedContext).toMatchObject({ ok: true, data: { projectSave: { revision: final.revision, dirty: false, status: 'saved' },
      production: { operations: [{ ok: true, data: { operationId, status: 'completed', nextAction: { name: 'production.status', operationId },
        steps: [{ id: 'title', status: 'succeeded' }, { id: 'line', status: 'succeeded' }, { id: 'motion', status: 'succeeded' }] } }] },
    } });
    expect(editorProjectStore.getSnapshot()).toBe(savedSnapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);

    expect(requests.filter(name => name === 'director.unit.apply')).toHaveLength(5);

    const delayedOperation = randomUUID();
    const delayed = [
      unit('safe', '先保留已经生效的修改', { kind: 'shot-title' }, '暗室', '灯下'),
      unit('late', '晚到回执', { kind: 'dialogue-text', dialogueId }, '到底是谁？', '谁在那里？', ['safe']),
      unit('dependent', '等待明确回执', { kind: 'shot-title' }, '不能自动重播', '仍不能重播', ['late']),
    ];
    holdRevision = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await run('production.submit', { ...submitted, operationId: delayedOperation, expectedRevision: final.revision, script: { units: delayed } });
    await lateDispatched;
    expect(lateRevisionReply?.result).toMatchObject({ ok: true, data: { changed: true, revision: final.revision + 2 } });
    await vi.advanceTimersByTimeAsync(20_001);
    vi.useRealTimers();
    const unknown = await run('production.reconcile', { operationId: delayedOperation, session });
    expect(unknown).toMatchObject({ data: { status: 'unknown', recoveryTarget: { kind: 'director-revision',
      requestId: lateRevisionReply!.requestId, unitId: 'late' }, steps: [
      { id: 'safe', status: 'succeeded', revision: final.revision + 1 },
      { id: 'late', status: 'unknown', code: 'TIMEOUT' },
      { id: 'dependent', status: 'blocked' },
    ] } });
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame: { routingId: -1 } }, lateRevisionReply);
    expect((await run('production.reconcile', { operationId: delayedOperation, session })).data.status).toBe('unknown');
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, lateRevisionReply);
    const recovered = await run('production.reconcile', { operationId: delayedOperation, session });
    expect(recovered).toMatchObject({ data: { status: 'partial', steps: [
      { id: 'safe', status: 'succeeded' },
      { id: 'late', status: 'succeeded', directorReviewId: expect.any(String), revision: final.revision + 2 },
      { id: 'dependent', status: 'blocked' },
    ] } });
    expect(await run('production.reconcile', { operationId: delayedOperation, session })).toEqual(recovered);
    expect(requests.filter(name => name === 'director.unit.apply')).toHaveLength(7);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]).toMatchObject({ name: '暗室', dialogues: [{ id: dialogueId, text: '到底是谁？' }] });

    editorProjectStore.editProject(current => ProjectSchema.parse({ ...current,
      shots: current.shots.map(shot => shot.id === IDS.shot ? { ...shot,
        layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, maskTargets: [IDS.layerChar] } : layer),
      } : shot),
    }), 'Author a valid outgoing coverage dependency');
    const maskStart = editorProjectStore.getSnapshot()!;
    const maskHistory = editorProjectStore.history.getSnapshot().undoCount;
    const maskOperation = randomUUID();
    await run('production.submit', { ...submitted, operationId: maskOperation, expectedRevision: maskStart.revision,
      script: { units: [unit('mask', '不能悄悄移动遮罩', units[2]!.revise.target, 120, 130)] } });
    const maskReceipt = await vi.waitFor(async () => {
      const result = await run('production.status', { operationId: maskOperation, session });
      expect(result.data.status).not.toBe('running');
      return result;
    });
    expect(maskReceipt).toMatchObject({ data: { status: 'failed', steps: [
      { id: 'mask', status: 'failed', message: expect.stringContaining('Coverage mask') },
    ] } });
    expect(editorProjectStore.getSnapshot()).toBe(maskStart);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(maskHistory);

  } finally {
    vi.useRealTimers();
    close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
