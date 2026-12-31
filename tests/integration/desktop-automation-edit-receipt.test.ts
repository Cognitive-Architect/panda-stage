import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { executeDesktopAutomationEdit, readDesktopAutomationEditReceipt } from '../../src/renderer/shell/desktopAutomationEditReceipt';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DESKTOP_AUTOMATION_PROTOCOL, DESKTOP_AUTOMATION_TIMEOUT_MS, DesktopAutomationCommandSchema, DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { buildProjectWithAnimation, IDS } from '../unit/domain/testProject';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';

it('recovers a missing renderer ACK from the real atomic edit, without replaying or claiming a save', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-edit-reconcile-'));
  const project = buildProjectWithAnimation();
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2);
  editorProjectStore.open(path.join(dir, 'episode.pandastage'), project);
  const revision = editorProjectStore.getSnapshot()!.revision;
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  let dispatches = 0, recoveries = 0;
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    if (request.command.name === 'batch' && ++dispatches === 1) {
      // Commit against the real formal command/store and drop only the renderer ACK.
      expect(executeDesktopAutomationEdit(request, () => false)).toMatchObject({ ok: true });
      return;
    }
    if (request.command.name === 'production.reconcile') recoveries++;
    const result = request.command.name === 'production.reconcile' ? readDesktopAutomationEditReceipt(request)
      : executeDesktopAutomationEdit(request, () => false);
    setImmediate(() => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result }));
  } };
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: 'test',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  const realTimeout = setTimeout;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realTimeout(handler, ms === DESKTOP_AUTOMATION_TIMEOUT_MS ? 50 : ms, ...args)) as typeof setTimeout);
  try {
    const descriptor = (await readdir(dir)).find(file => file.startsWith('desktop-automation-'))!;
    const { port, credential } = JSON.parse(await readFile(path.join(dir, descriptor), 'utf8'));
    const session = { sessionId: descriptor.slice('desktop-automation-'.length, -'.json'.length),
      projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    async function send(command: object) {
      const socket = createConnection({ host: '127.0.0.1', port });
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      try {
        socket.write(JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, credential, stream: { id: randomUUID() }, command }) + '\n');
        return JSON.parse((await lines.next()).value).result;
      } finally { socket.destroy(); }
    }

    const operationId = randomUUID();
    const temporal = { name: 'layer.temporal.edit', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'flip.set', timeMs: 125, flipped: true } };
    const submit = { name: 'edit.submit', session, operationId, expectedRevision: revision,
      operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '新镜头' },
        { name: 'asset.edit', edit: { kind: 'animation', animationId: IDS.animation, changes: { name: 'C:/private/animated.fla' } } },
        { name: 'character.parts.create', title: '新分件', parts }, temporal] };
    // Reject at the socket before dispatch, with a useful location but no payload echo.
    const batch = { name: 'batch', session, expectedRevision: revision };
    expect(DesktopAutomationCommandSchema.safeParse({ ...batch, operations: Array(128).fill(submit.operations[0]) }).success).toBe(true);
    expect(await send({ ...batch, operations: Array(129).fill(submit.operations[0]) }))
      .toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('128') });
    const unsupported = await send({ ...batch, operations: [submit.operations[0],
      { name: 'mouth.cue', shotId: IDS.shot, layerId: IDS.layerChar,
        edit: { kind: 'set', timeMs: 125, state: 'open' } }] });
    expect(unsupported).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/第 2 步.*rehearsal/) });
    expect(unsupported.message).not.toContain(IDS.layerChar);
    const invalid = await send({ ...submit, operations: [submit.operations[0], { name: 'layer.keyframe',
      shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'upsert', timeMs: '我的台词',
        values: { 'transform.offsetX': 0 } } }] });
    expect(invalid).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/第 2 步.*edit.timeMs/) });
    expect(invalid.message).not.toContain('我的台词');
    expect(dispatches).toBe(0);
    const status = { name: 'production.status', session, operationId };
    const reconcile = { ...status, name: 'production.reconcile' };
    expect(await send(submit)).toMatchObject({ ok: true, data: { status: 'running', operationId } });
    await vi.waitFor(async () => expect(await send(status)).toMatchObject({
      ok: true, data: { status: 'unknown', result: { outcomeUnknown: true }, recoveryTarget: { kind: 'batch' } },
    }));
    const unknown = await send(status);
    expect(await send({ ...status, receiptMode: 'standard' })).toEqual(unknown);
    expect(await send({ ...status, receiptMode: 'detailed' })).toMatchObject({ data: { ...unknown.data,
      receiptMode: 'detailed', evidenceSummary: { unitCount: 0 } } });
    for (const receiptMode of ['brief', 'diagnostic']) {
      expect(await send({ ...status, receiptMode })).toMatchObject({ ok: true, data: {
        receiptMode, operationId, session, status: 'unknown', result: { ok: false, code: 'TIMEOUT', outcomeUnknown: true },
        recoveryTarget: { kind: 'batch', requestId: unknown.data.recoveryTarget.requestId },
        nextAction: { ...status, receiptMode: 'standard' },
      } });
    }
    expect(recoveries).toBe(0);
    expect(dispatches).toBe(1);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('新镜头');
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents)
      .toContainEqual(expect.objectContaining({ layerId: IDS.layerChar, type: 'flip', startMs: 125, flipped: true }));
    expect(await send({ ...reconcile, session: { ...session, instanceId: session.instanceId + 1 } }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await send(submit)).toMatchObject({ ok: true, data: { status: 'unknown' } });
    expect(await send({ ...submit, operations: [{ ...submit.operations[0], title: '另一镜头' }] }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const settled = await send(reconcile);
    expect(settled).toMatchObject({ ok: true, data: { status: 'completed', operationId, result: { ok: true, data: {
      command: 'batch', changed: true, dirty: true, revision: revision + 1,
    } } } });
    expect(await send(reconcile)).toEqual(settled);
    expect(await send(submit)).toEqual(settled);
    expect(await send({ ...status, receiptMode: 'standard' })).toEqual(settled);
    expect(await send({ ...status, receiptMode: 'detailed' })).toMatchObject({ data: { ...settled.data,
      receiptMode: 'detailed', evidenceSummary: { unitCount: 0 } } });
    const generatedCharacterId = editorProjectStore.getSnapshot()!.project.characters.at(-1)!.id;
    for (const receiptMode of ['brief', 'diagnostic']) {
      const compact = await send({ ...status, receiptMode });
      expect(compact).toMatchObject({ ok: true, data: {
        receiptMode, operationId, session, status: 'completed', result: { ok: true, data: {
          command: 'batch', changed: true, dirty: true, revision: revision + 1,
          steps: [{ command: 'shot.rename', shotId: IDS.shot },
            { command: 'asset.edit', kind: 'animation', animationId: IDS.animation },
            { command: 'character.parts.create', characterId: generatedCharacterId, partIds: parts.map(part => part.partId) },
            { command: 'layer.temporal.edit', shotId: IDS.shot, layerId: IDS.layerChar }],
        } }, nextAction: { ...status, receiptMode: 'standard' },
      } });
      expect(JSON.stringify(compact)).not.toContain('private');
    }
    expect(recoveries).toBe(1);
    expect(dispatches).toBe(1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    const stale = { ...submit, operationId: randomUUID() };
    await send(stale);
    expect(await send({ ...status, operationId: stale.operationId }))
      .toMatchObject({ ok: true, data: { status: 'failed', result: { ok: false, code: 'REVISION_CONFLICT' } } });
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    timer.mockRestore();
    stop();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
