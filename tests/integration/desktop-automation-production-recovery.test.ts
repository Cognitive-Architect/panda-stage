import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it } from 'vitest';
import { DialogueService } from '../../src/domain';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { productionCopyProof, productionRestartState, recoveryAliasesExist,
  verifyProductionRecoveryProof } from '../../src/main/ipc/desktop-automation-production-recovery';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it('reopens only the proved outcomes and resumes a pending independent unit without replaying an uncertain write', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-restart-'));
  const projects = new ProjectService();
  const roots = await Promise.all(['original', 'different'].map(name => projects.create(path.join(dir, name + '.pandastage'), { name })));
  const [original, second] = roots;
  const root = original!.projectRoot;
  const project = new DialogueService().create({ ...buildProject(), id: original!.project.id }, {
    shotId: IDS.shot, speakerType: 'narrator', text: '原配音', pointTimeMs: 250,
  });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  await projects.save(root, project);
  // Same-ID Project copy is not a match. The formal root must also agree.
  await writeFile(path.join(second!.projectRoot, 'project.json'), JSON.stringify(project));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  let lostAck!: () => void;
  const originalAckLost = new Promise<void>(resolve => { lostAck = resolve; });
  const sent: Array<{ goal: string; requestId: string }> = [];
  let withhold = true;
  const openWire = async () => {
    const ipc = new EventEmitter() as EventEmitter & Pick<IpcMain, 'handle' | 'removeHandler'>;
    ipc.handle = () => undefined;
    ipc.removeHandler = () => undefined;
    const senderFrame = { routingId: 3 };
    const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (request.command.name === 'query' && result.ok) result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true,
      };
      if (request.command.name === 'director.unit.apply') {
        const { goal } = request.command.revision;
        sent.push({ goal, requestId: request.requestId });
        const snapshot = editorProjectStore.getSnapshot()!;
        // Persist through the real native project writer, then optionally
        // simulate the authenticated response vanishing on desktop shutdown.
        void projects.save(root, snapshot.project).then(() => {
          if (goal === 'lost' && withhold) { lostAck(); return; }
          ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
        });
        return;
      }
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
    const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: path.resolve('scripts/panda-live.cjs'),
      userData: dir, appVersion: 'test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const descriptor = (await readdir(dir)).find(file => file.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const { data } = await run('session.info');
    const session = () => ({ sessionId: data.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId() });
    return { close, run, session };
  };
  const unit = (id: string, target: object, value: string, dependsOn?: string[]) => ({
    id, dependsOn, revise: { goal: id, shotId: IDS.shot, target, select: 'first',
      candidates: [{ id: 'first', value }, { id: 'other', value: '备选' }], budget: { maxCandidates: 2, maxPlanningMs: 5000 } },
  });
  const operationId = randomUUID();
  const script = { units: [
    unit('settled', { kind: 'shot-title' }, '已保存'),
    unit('lost', { kind: 'dialogue-text', dialogueId }, '未知回执已经写入', ['settled']),
    unit('dependent', { kind: 'shot-title' }, '不能执行', ['lost']),
    unit('independent', { kind: 'dialogue-text', dialogueId }, '不会再派发此条', ['settled']),
  ] };
  // The genuinely independent unit edits a second dialogue, preserving the
  // original unknown unit and the owner's later Project changes.
  const laterDialogue = new DialogueService().create(editorProjectStore.getSnapshot()!.project, {
    shotId: IDS.shot, speakerType: 'narrator', text: '待续作', pointTimeMs: 800,
  });
  const withIndependentDialogue = new DialogueService().create(laterDialogue, {
    shotId: IDS.shot, speakerType: 'narrator', text: '独立待续作', pointTimeMs: 1400,
  });
  const takeAProject = editShotTake(withIndependentDialogue, IDS.shot, { kind: 'fork', name: 'A' }, randomUUID);
  await projects.save(root, takeAProject);
  const takeAId = takeAProject.shotTakes![0]!.activeId;
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const laterId = laterDialogue.shots[0]!.dialogues.find(line => line.id !== dialogueId)!.id;
  const independentId = withIndependentDialogue.shots[0]!.dialogues.find(line => line.id !== dialogueId && line.id !== laterId)!.id;
  script.units[2] = unit('dependent', { kind: 'dialogue-text', dialogueId: independentId }, '不能执行', ['lost']);
  script.units[3] = unit('changed', { kind: 'dialogue-text', dialogueId: laterId }, '旧候选不得覆盖人工修改', ['settled']);
  script.units.push(unit('changed-dependent', { kind: 'dialogue-text', dialogueId: independentId }, '不能依附冲突继续', ['changed']),
    unit('independent', { kind: 'dialogue-text', dialogueId: independentId }, '继续独立部分', ['settled']),
    unit('second-title', { kind: 'shot-title' }, '二校', ['settled']),
    unit('unrelated-title', { kind: 'shot-title' }, '没声明依赖不可用一校作基准'));

  let wire = await openWire();
  try {
    const payload = { operationId, session: wire.session(), expectedRevision: 0, durable: true, script };
    expect(await wire.run('production.submit', payload)).toMatchObject({ ok: true });
    await originalAckLost;
    // Sender disconnected after submission; the same live identity can still
    // query its detached work using a fresh socket.
    expect(await wire.run('production.status', { operationId, session: wire.session() }))
      .toMatchObject({ data: { status: 'running' } });
    wire.close();
    const current = (await projects.openReadOnly(root)).project;
    await projects.save(root, { ...current, name: '重启前人工修订', shots: current.shots.map(shot => ({ ...shot,
      dialogues: shot.dialogues.map(line => line.id === laterId ? { ...line, text: '断线后人工修改' } : line),
    })) });
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    withhold = false;
    wire = await openWire();
    const session = wire.session();
    const prior = { operationId, session };
    const savedA = (await projects.openReadOnly(root)).project;
    const savedB = editShotTake(savedA, IDS.shot, { kind: 'fork', name: 'B' }, randomUUID);
    await projects.save(root, savedB); // Same text, different actual native owner after reopening.
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    expect(await wire.run('production.reconcile', { operationId, session: wire.session() })).toMatchObject({ data: {
      eligible: ['second-title'], units: expect.arrayContaining([
        expect.objectContaining({ id: 'independent', state: 'unknown', conflict: 'target-changed' }),
      ]),
    } });
    const switchedBack = editShotTake(savedB, IDS.shot, { kind: 'switch', takeId: takeAId }, randomUUID);
    await projects.save(root, { ...switchedBack, shots: switchedBack.shots.map(shot => ({ ...shot, name: '手改镜头名' })) });
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    expect(await wire.run('production.reconcile', { operationId, session: wire.session() })).toMatchObject({ data: {
      eligible: [], units: expect.arrayContaining([
        expect.objectContaining({ id: 'second-title', state: 'unknown', conflict: 'target-changed' }),
      ]),
    } });
    await projects.save(root, switchedBack);
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    Object.assign(session, wire.session());
    expect(await wire.run('production.reconcile', prior)).toMatchObject({ data: {
      status: 'unknown', eligible: ['independent', 'second-title'], units: [
        { id: 'settled', state: 'verified' },
        { id: 'lost', state: 'unknown', original: { requestId: sent[1]!.requestId } },
        { id: 'dependent', state: 'pending' },
        { id: 'changed', state: 'unknown', conflict: 'target-changed' },
        { id: 'changed-dependent', state: 'pending' },
        { id: 'independent', state: 'pending' },
        { id: 'second-title', state: 'pending' },
        { id: 'unrelated-title', state: 'unknown', conflict: 'target-changed' },
      ],
    } });
    await expect(wire.run('production.submit', { ...payload, ...prior, durable: undefined }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    await expect(wire.run('production.resume', { ...prior, expectedRevision: 99 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(await wire.run('production.resume', { ...prior, expectedRevision: 0 })).toMatchObject({ ok: true });
    await expect.poll(async () => (await wire.run('production.status', prior)).data.status).toBe('partial');
    expect(sent.map(item => item.goal)).toEqual(['settled', 'lost', 'independent', 'second-title']);
    const reopened = (await projects.openReadOnly(root)).project;
    wire.close();
    editorProjectStore.clear();
    editorProjectStore.open(root, reopened);
    wire = await openWire();
    Object.assign(session, wire.session());
    expect(await wire.run('production.reconcile', prior)).toMatchObject({ data: {
      units: expect.arrayContaining([
        expect.objectContaining({ id: 'settled', state: 'verified' }),
        expect.objectContaining({ id: 'second-title', state: 'verified' }),
      ]),
    } });
    expect(reopened.name).toBe('重启前人工修订');
    expect(reopened.shots[0]!.name).toBe('二校');
    expect(reopened.shots[0]!.dialogues).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: dialogueId, text: '未知回执已经写入' }),
      expect.objectContaining({ id: laterId, text: '断线后人工修改' }),
      expect.objectContaining({ id: independentId, text: '继续独立部分' }),
    ]));
    expect(await wire.run('production.cancel', prior)).toMatchObject({ data: { status: 'cancelled', eligible: [] } });
    wire.close();
    editorProjectStore.clear();
    editorProjectStore.open(root, reopened);
    wire = await openWire();
    const cancelled = { operationId, session: wire.session() };
    expect(await wire.run('production.reconcile', cancelled)).toMatchObject({ data: { status: 'cancelled', eligible: [] } });
    await expect(wire.run('production.resume', { ...cancelled, expectedRevision: 0 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(sent).toHaveLength(4);
    editorProjectStore.open(second!.projectRoot, (await projects.openReadOnly(second!.projectRoot)).project);
    await expect(wire.run('production.reconcile', { operationId, session: wire.session() }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });
  } finally {
    wire.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('does not seed a changed delivery copy or changed native alias, and keeps partial receipts partial', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-output-proof-'));
  const projects = new ProjectService();
  try {
    const doc = await projects.create(path.join(dir, 'copy.pandastage'), { name: '交付副本' });
    const saved = { ...buildProject(), id: doc.project.id };
    await projects.save(doc.projectRoot, saved);
    const proof = await productionCopyProof(doc.projectRoot, saved.id, randomUUID());
    const noDirector = async () => { throw Error('Unexpected Director lookup'); };
    expect(await verifyProductionRecoveryProof(proof, saved, noDirector)).toBe(true);
    await projects.save(doc.projectRoot, { ...saved, name: '改过但仍同一 UUID' });
    expect(await verifyProductionRecoveryProof(proof, saved, noDirector)).toBe(false);

    const layer = saved.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
    if (layer.source.kind !== 'asset') throw Error('Expected the fixture image source.');
    const step = { id: 'prop', status: 'succeeded' as const,
      slotAliases: { prop: { shotId: IDS.shot, layerId: IDS.layerAsset,
        binding: { kind: 'image' as const, assetId: layer.source.assetId } } } };
    expect(recoveryAliasesExist(step, saved)).toBe(true);
    expect(recoveryAliasesExist(step, { ...saved, shots: saved.shots.map(shot => ({ ...shot, layers: shot.layers.map(row =>
      row.id === layer.id ? { ...row, source: { kind: 'asset', assetId: randomUUID() } } : row) })) })).toBe(false);
    expect(productionRestartState('stopped', [{ state: 'verified', step }], 0)).toBe('completed');
    expect(productionRestartState('stopped', [{ state: 'verified', step: { ...step, status: 'partial' } }], 0)).toBe('partial');
    expect(productionRestartState('stopped', [{ state: 'verified', step: { ...step, status: 'partial' } },
      { state: 'pending' }], 0)).toBe('partial');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
