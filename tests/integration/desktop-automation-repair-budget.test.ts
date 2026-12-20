import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { characterEndEffectorLayerStageMatrix, evaluateShotAtTime, ProjectSchema } from '../../src/domain';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { multiplyAffineMatrices } from '../../src/shared/affine-matrix';
import type { RepairScope } from '../../src/shared/rehearsal-repair-api';
import { adaptiveCharacterOf, buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

it('keeps one same-root heel suspicion capped across actual desktop socket restarts, with unknown and known attempts distinct', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-repair-durable-'));
  const projectPath = path.join(dir, 'original.pandastage');
  const projects = new ProjectService();
  let stop: (() => void) | undefined;
  let loseReply = false;
  try {
    const { project: created } = await projects.create(projectPath, { name: '脚部试修样片' });
    const fixture = buildLegPairFixture();
    const actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
    const actionId = randomUUID();
    const withDefinition = ProjectSchema.parse({ ...fixture.project, id: created.id, name: created.name,
      characters: fixture.project.characters.map(row => row.id === actor.id ? { ...actor, actions: [{
        id: actionId, kind: 'layered', name: '原动作', tracks: [], boneTracks: [{
          boneId: LEG_PAIR_BONE_IDS.leftShin, property: 'transform.rotationDeg',
          keys: [{ timeMs: 0, value: 18, interpolationToNext: 'linear' }, { timeMs: frameTimeMs(35), value: 24, interpolationToNext: 'linear' }],
        }],
      }] } : row),
    });
    const base = upsertCharacterActionEvent(withDefinition, fixture.shotId, fixture.layerId,
      { actionId, startMs: 0, endMs: frameTimeMs(35) });
    const shot = base.shots.find(row => row.id === fixture.shotId)!;
    const source = shot.timelineEvents.find(row => row.type === 'character-action' && row.actionId === actionId)!;
    const layer = evaluateShotAtTime(shot, frameTimeMs(5), base).layers.find(row => row.id === fixture.layerId)!;
    const bone = layer.characterBonePose!.find(row => row.boneId === LEG_PAIR_BONE_IDS.leftFoot)!;
    const matrix = multiplyAffineMatrices(characterEndEffectorLayerStageMatrix(layer, fixture.clipCenter), bone.world);
    const marks = [1, 2].flatMap(occurrence => {
      const common = { layerId: fixture.layerId, occurrence, side: 'left' as const, origin: 'manual' as const };
      return [{ id: randomUUID(), name: '抬跟 ' + occurrence, timeMs: frameTimeMs(5), footContact: {
        ...common, source: { version: 'controlled fixture', frame: 5, fps: 24 }, phase: 'heel-lift' as const,
        heel: { x: matrix.tx - 10 * matrix.a, y: matrix.ty - 10 * matrix.b },
        forefoot: { x: matrix.tx + 32 * matrix.a, y: matrix.ty + 32 * matrix.b },
      } }, { id: randomUUID(), name: '落地 ' + occurrence, timeMs: frameTimeMs(15), footContact: {
        ...common, source: { version: 'controlled fixture', frame: 15, fps: 24 }, phase: 'landing' as const,
      } }];
    });
    const authored = ProjectSchema.parse({ ...base, shots: base.shots.map(row => row === shot ? { ...row, timelineMarkers: marks } : row) });
    await projects.save(projectPath, authored);
    const projectFile = path.join(projectPath, 'project.json');
    const originalBytes = await readFile(projectFile);
    const copy = path.join(dir, 'same-id-copy.pandastage');
    await cp(projectPath, copy, { recursive: true });
    const scope: RepairScope = { shotId: shot.id, layerId: fixture.layerId, markerId: marks[0]!.id, sourceEventId: source.id,
      footBoneId: LEG_PAIR_BONE_IDS.leftFoot, range: { startFrame: 5, endFrame: 15 }, tier: 'continuous',
      maxAttempts: 8, maxElapsedMs: 20_000, maxCostMinor: 0, durableLocalBudget: true };
    const attempt = { cause: 'ground', heelLiftDeg: 10, delayFrames: 0 };
    const connect = async () => {
      stop?.();
      editor.clear();
      editor.open(projectPath, (await projects.openReadOnly(projectPath)).project);
      const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
      const senderFrame = { routingId: 2 };
      const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
        const request = DesktopAutomationRendererRequestSchema.parse(raw);
        const result = loseReply && request.command.name === 'rehearsal' && request.command.action.kind === 'repair-derive'
          ? { ok: false as const, code: 'TIMEOUT' as const, outcomeUnknown: true as const, message: 'controlled lost result' }
          : executeDesktopAutomation(request, () => false);
        if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
          hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
          lifecycleAvailable: true, visualAvailable: true,
        };
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      } };
      stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'test', userData: dir, appVersion: 'test',
        getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
      const socket = await desktopAutomationSocket(path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!));
      const { data } = await socket('query', { target: { kind: 'project' } });
      const session = data.session;
      const expectedRevision = data.revision;
      return { session, expectedRevision, socket, call: (action: object) =>
        socket('rehearsal', { session, action: { expectedRevision, ...action } }).then(result => result.data) };
    };

    const first = await connect();
    const start = (api: Awaited<ReturnType<typeof connect>>, selection: RepairScope = scope) => api.call({ kind: 'repair-start', scope: selection });
    const derive = (api: Awaited<ReturnType<typeof connect>>, setId: string) => api.call({ kind: 'repair-derive', setId, attempt });
    const manual = await start(first, { ...scope, tier: 'trial', durableLocalBudget: undefined, maxAttempts: 3 });
    expect(await derive(first, manual.setId)).toMatchObject({ status: 'repair-candidate', attempts: 1 });
    const tracked = await start(first);
    expect(tracked).toMatchObject({ durableBudget: { consumed: 0, known: 0, limit: 3 } });
    await expect(first.call({ kind: 'repair-batch', items: [{ setId: tracked.setId, attempt }] })).rejects.toThrow('不通过批量');
    const rawRequest = DesktopAutomationRendererRequestSchema.parse({ sessionId: first.session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session: first.session,
        action: { kind: 'repair-derive', setId: tracked.setId, expectedRevision: first.expectedRevision, attempt } } });
    expect(executeDesktopAutomation(rawRequest, () => false)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await derive(first, tracked.setId)).toMatchObject({ status: 'repair-candidate', durableBudget: { consumed: 1, known: 1 } });

    const second = await connect();
    const reopened = await start(second);
    expect(reopened).toMatchObject({ durableBudget: { consumed: 1, known: 1, limit: 3 } });
    expect(reopened.setId).not.toBe(tracked.setId);
    await expect(second.socket('rehearsal', { session: first.session, action: { kind: 'repair-derive',
      setId: tracked.setId, attempt, expectedRevision: first.expectedRevision } })).rejects.toThrow();
    loseReply = true;
    await expect(derive(second, reopened.setId)).rejects.toThrow('controlled lost result');
    loseReply = false;

    const third = await connect();
    const remaining = await start(third);
    expect(remaining).toMatchObject({ durableBudget: { consumed: 2, known: 1, limit: 3 } });
    const last = await Promise.all([derive(third, remaining.setId), derive(third, remaining.setId)]);
    expect(last.map(row => row.status).sort()).toEqual(['repair-candidate', 'repair-stopped']);
    expect(await start(third)).toMatchObject({ durableBudget: { consumed: 3, known: 2, limit: 3 } });
    const oldCaller = await start(third, { ...scope, durableLocalBudget: undefined });
    expect(oldCaller).toMatchObject({ durableBudget: { consumed: 3, known: 2, limit: 3 } });
    expect(await derive(third, oldCaller.setId)).toMatchObject({ status: 'repair-stopped', reason: 'attempt-cap' });
    await expect(third.call({ kind: 'repair-batch', items: [{ setId: oldCaller.setId, attempt }] })).rejects.toThrow('不通过批量');
    const other = await start(third, { ...scope, markerId: marks[2]!.id });
    expect(other).toMatchObject({ durableBudget: { consumed: 0, known: 0, limit: 3 } });
    expect(await derive(third, other.setId)).toMatchObject({ durableBudget: { consumed: 1, known: 1 } });
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    editor.open(copy, (await projects.openReadOnly(copy)).project);
    const { data: current } = await third.socket('query', { target: { kind: 'project' } });
    await expect(third.socket('rehearsal', { session: current.session, action: { kind: 'repair-derive',
      setId: remaining.setId, attempt, expectedRevision: current.revision } })).rejects.toThrow('重新明确授权');
    expect(await readFile(projectFile)).toEqual(originalBytes);
  } finally {
    stop?.();
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);
