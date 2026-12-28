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

const handlers = vi.hoisted(() => new Map<string, IpcInvokeHandler>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcInvokeHandler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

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
  expect(main).toMatch(/startDesktopAutomation\(\{[\s\S]*?\n\s*seriesDelivery,/u);
});
