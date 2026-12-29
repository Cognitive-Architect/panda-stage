import { readFileSync } from 'node:fs';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import { migrateProject } from '../../src/domain';
import example from '../../demo-project/project-v1.example.json';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import type { IpcInvokeHandler } from '../../src/main/ipc/registration';
import { registerExportPreparationIpcHandlers } from '../../src/main/ipc/register-export-preparation-ipc-handlers';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { IdleRenderService } from '../../src/main/services/IdleRenderService';
import { ArsenalForegroundActivity } from '../../src/main/services/ArsenalForegroundActivity';

const handlers = vi.hoisted(() => new Map<string, IpcInvokeHandler>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcInvokeHandler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

it('rejects a malformed nested project before consuming a destination selection', async () => {
  const id = 5;
  const service = new ExportPreparationService({ getCurrentProjectSnapshot: () => null });
  const prepare = vi.spyOn(service, 'prepare');
  const remove = registerExportPreparationIpcHandlers({
    service, getMainWindow: () => ({ isDestroyed: () => false, webContents: { id } }) as unknown as BrowserWindow,
    selectOutputPath: async () => null,
  });
  try {
    const invoke = handlers.get(IPC_CHANNELS.EXPORT_PREPARATION_START)!;
    const event = { sender: { id } } as IpcMainInvokeEvent;
    await expect(invoke(event, {
      selectionId: '00000000-0000-4000-8000-000000000001',
      attemptId: '00000000-0000-4000-8000-000000000002',
      projectRoot: 'C:/demo.pandastage', projectId: migrateProject(example as never).id,
      openInstanceId: 7, revision: 3, dirty: false, cameraMode: 'static', project: {},
    })).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
  } finally { remove(); await service.dispose(); }
});

it('waits for queue recovery and rejects a window replaced before recovery finished', async () => {
  let finish!: () => void;
  const queueReady = new Promise<void>(resolve => { finish = resolve; });
  let id = 5;
  const service = new ExportPreparationService({ getCurrentProjectSnapshot: () => null });
  const remove = registerExportPreparationIpcHandlers({
    service, getMainWindow: () => ({ isDestroyed: () => false, webContents: { id } }) as unknown as BrowserWindow,
    selectOutputPath: async () => null, queueReady,
  });
  try {
    const invoke = handlers.get(IPC_CHANNELS.EXPORT_QUEUE_CONTROL)!;
    const event = { sender: { id } } as IpcMainInvokeEvent;
    const action = { kind: 'list' };
    await expect(invoke({ sender: { id: 9 } } as IpcMainInvokeEvent, action)).rejects.toThrow(/untrusted/u);
    await expect(invoke(event, { kind: 'invalid' })).rejects.toThrow();
    const pending = invoke(event, action);
    id = 6;
    finish();
    await expect(pending).rejects.toThrow(/untrusted/u);
    await expect(invoke({ sender: { id } } as IpcMainInvokeEvent, action))
      .resolves.toEqual({ ok: false, problem: 'QUEUE_UNAVAILABLE' });
  } finally { remove(); await service.dispose(); }
});

it('controls the same idle job from both clients and rejects stale, untrusted or unconfirmed cache clears', async () => {
  const project = migrateProject(example);
  const context = { projectRoot: 'D:/movies', projectId: project.id, openInstanceId: 5, revision: 3 };
  const target = { root: context.projectRoot, projectId: project.id, instanceId: 5, revision: 3 };
  const getCurrentProjectSnapshot = (root: string) => root === context.projectRoot
    ? { project, openInstanceId: 5, revision: 3, dirty: false } : null;
  const idle = new IdleRenderService(vi.fn(), () => false);
  const exporter = { manageExportCache: vi.fn(), setDrawingMode: vi.fn(() => true) };
  const service = new ExportPreparationService({ getCurrentProjectSnapshot });
  const remove = registerExportPreparationIpcHandlers({
    service, getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 5 } }) as unknown as BrowserWindow,
    resources: { getCurrentProjectSnapshot, idle, exporter }, selectOutputPath: async () => null,
  });
  try {
    const invoke = handlers.get(IPC_CHANNELS.EXPORT_RESOURCE_CONTROL)!;
    const event = { sender: { id: 5 } } as IpcMainInvokeEvent;
    const draw = { operation: 'drawing', jobId: crypto.randomUUID(), mode: 'balanced' };
    await expect(invoke({ sender: { id: 7 } } as IpcMainInvokeEvent, draw)).rejects.toThrow();
    await expect(invoke(event, { ...draw, mode: 'bad' })).rejects.toThrow();
    expect(exporter.setDrawingMode).not.toHaveBeenCalled();
    await expect(invoke(event, draw)).resolves.toEqual({ kind: 'drawing', accepted: true });
    expect(exporter.setDrawingMode).toHaveBeenCalledWith(draw.jobId, 'balanced');
    const clear = { operation: 'cache', context, action: { kind: 'clear', scope: 'all', confirm: true } };
    await expect(invoke({ sender: { id: 7 } } as IpcMainInvokeEvent, clear)).rejects.toThrow();
    await expect(invoke(event, { ...clear, action: { ...clear.action, confirm: false } })).rejects.toThrow();
    for (const stale of [{ openInstanceId: 6 }, { revision: 2 }, { projectRoot: 'D:/another' }]) {
      await expect(invoke(event, { ...clear, context: { ...context, ...stale } })).resolves.toEqual({ kind: 'error', problem: 'STALE' });
    }
    expect(exporter.manageExportCache).not.toHaveBeenCalled();
    const request = { operation: 'idle', context };
    await expect(invoke(event, { ...request, action: { kind: 'schedule', scope: { kind: 'project' } } }))
      .resolves.toMatchObject({ kind: 'idle', data: { phase: 'waiting' } });
    const foreground = { operation: 'foreground', context: {
      projectRoot: context.projectRoot, projectId: context.projectId, openInstanceId: context.openInstanceId,
    }, active: true };
    await expect(invoke({ sender: { id: 7 } } as IpcMainInvokeEvent, foreground)).rejects.toThrow();
    await expect(invoke(event, { ...foreground, active: 'yes' })).rejects.toThrow();
    await expect(invoke(event, { ...foreground, context: { ...foreground.context, openInstanceId: 6 } }))
      .resolves.toEqual({ kind: 'error', problem: 'STALE' });
    await expect(invoke(event, foreground)).resolves.toEqual({ kind: 'foreground', accepted: true });
    await expect(invoke(event, { ...foreground, active: false })).resolves.toEqual({ kind: 'foreground', accepted: true });
    expect(idle.command(target, { kind: 'pause' }).phase).toBe('paused');
    await expect(invoke(event, { ...request, action: { kind: 'status' } })).resolves.toMatchObject({ data: { phase: 'paused' } });
    idle.clearing('D:/another', project.id, false);
    expect(idle.command(target, { kind: 'status' }).phase).toBe('paused');
    idle.clearing(target.root, project.id, false);
    expect(idle.command(target, { kind: 'status' }).phase).toBe('inactive');
    await expect(invoke(event, clear)).resolves.toEqual({ kind: 'error', problem: 'BUSY' });
    expect(exporter.manageExportCache).toHaveBeenCalledWith(clear.action, target.root, project.id);
  } finally { remove(); idle.stop(); await service.dispose(); }
});


it('shares one dirty-aware series delivery service between the desktop workbench and automation', () => {
  const main = readFileSync('src/main/index.ts', 'utf8');
  expect(main.match(/new SeriesDeliveryService\(/gu)).toHaveLength(1);
  expect(main).toMatch(/seriesDelivery = new SeriesDeliveryService\(projectService, queue, root =>\s*autosaveService\?\.getProjectSnapshotIdentity\(root\)\?\.dirty === true\)/u);
  expect(main).toMatch(/registerExportPreparationIpcHandlers\(\{\s*getSeriesDelivery: \(\) => seriesDelivery,/u);
  expect(main).toMatch(/startDesktopAutomation\(\{[\s\S]*?\n\s*queueReady,\s*get seriesDelivery\(\) \{ return seriesDelivery; \},/u);
});

it('forwards trusted playback holds to the Arsenal queue even when idle rendering is unsupported', async () => {
  const project = migrateProject(example);
  const context = { projectRoot: 'D:/movies', projectId: project.id, openInstanceId: 5 };
  const getCurrentProjectSnapshot = (root: string) => root === context.projectRoot
    ? { project, openInstanceId: 5, revision: 3, dirty: false } : null;
  const gate = new ArsenalForegroundActivity();
  const setBlocked = vi.fn();
  gate.connect(setBlocked);
  vi.useFakeTimers();
  gate.setWindowOpen(true);
  vi.advanceTimersByTime(4000);
  const service = new ExportPreparationService({ getCurrentProjectSnapshot });
  const setForeground = vi.fn(gate.setPlayback.bind(gate));
  const remove = registerExportPreparationIpcHandlers({
    service, getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 5 } }) as unknown as BrowserWindow,
    arsenalForeground: { getCurrentProjectSnapshot, setForeground }, selectOutputPath: async () => null,
  });
  try {
    const invoke = handlers.get(IPC_CHANNELS.EXPORT_RESOURCE_CONTROL)!;
    const event = { sender: { id: 5 } } as IpcMainInvokeEvent;
    const request = { operation: 'foreground', context, active: true };
    await expect(invoke({ sender: { id: 7 } } as IpcMainInvokeEvent, request)).rejects.toThrow();
    await expect(invoke(event, { ...request, context: { ...context, openInstanceId: 6 } }))
      .resolves.toEqual({ kind: 'error', problem: 'STALE' });
    expect(setForeground).not.toHaveBeenCalled();
    expect(setBlocked.mock.calls).toEqual([[true], [false]]);
    await expect(invoke(event, request)).resolves.toEqual({ kind: 'foreground', accepted: true });
    vi.advanceTimersByTime(60_000);
    expect(setBlocked.mock.calls.at(-1)).toEqual([true]); // silent playback cannot be treated as idle
    await expect(invoke(event, { ...request, active: false })).resolves.toEqual({ kind: 'foreground', accepted: true });
    expect(setBlocked.mock.calls.at(-1)).toEqual([false]);
    await expect(invoke(event, { operation: 'idle', context: { ...context, revision: 3 }, action: { kind: 'status' } }))
      .resolves.toEqual({ kind: 'error', problem: 'UNAVAILABLE' });
  } finally { remove(); gate.stop(); vi.useRealTimers(); await service.dispose(); }
});

it('B54 wires the actual shared Main continuity owner to the late-opened production queue for both clients', () => {
  const main = readFileSync('src/main/index.ts', 'utf8');
  const owner = main.indexOf('const seriesContinuity = createDesktopAutomationSeries({');
  const queue = main.indexOf('productionQueue = queue;');
  expect(owner).toBeGreaterThan(0);
  expect(queue).toBeGreaterThan(owner);
  const creation = main.slice(owner, main.indexOf('let desktopExportJobs:', owner));
  expect(creation).toContain('performanceDeliveryEvidence: async (...args) => { await queueReady; return productionQueue?.performanceDeliveryEvidence(...args); }');
  expect(main).toMatch(/registerProjectIpcHandlers\(\{\s*seriesContinuity,/u);
  expect(main).toMatch(/startDesktopAutomation\(\{[\s\S]*?seriesProduction,\s*seriesContinuity,\s*queueReady,\s*get seriesDelivery\(\) \{ return seriesDelivery; \},/u);
  expect(main).toMatch(/get exportQueue\(\) \{\s*return productionQueue \? \{ worker: productionQueue,/u);
});
