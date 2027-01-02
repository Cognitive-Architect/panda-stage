import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...arguments_: unknown[]) => unknown>(),
  handle: vi.fn(
    (channel: string, handler: (...arguments_: unknown[]) => unknown) => {
      electronMocks.handlers.set(channel, handler);
    },
  ),
  removeHandler: vi.fn((channel: string) => {
    electronMocks.handlers.delete(channel);
  }),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: electronMocks.handle,
    removeHandler: electronMocks.removeHandler,
  },
}));

import { PROJECT_SCHEMA_VERSION, migrateProject } from '../../src/domain';
import { registerRecentProjectsIpcHandlers } from '../../src/main/ipc/register-recent-projects-ipc-handlers';
import { ProjectService } from '../../src/main/services/ProjectService';
import type { RecentProjectsService } from '../../src/main/services/RecentProjectsService';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import exampleProject from '../../demo-project/project-v1.example.json';

const project = migrateProject(exampleProject);
const oldRoot = 'D:\\missing.pandastage';
const movedRoot = 'D:\\moved.pandastage';
const document = {
  projectRoot: movedRoot,
  projectFilePath: `${movedRoot}\\project.json`,
  project,
  migrated: false,
  sourceVersion: PROJECT_SCHEMA_VERSION,
};
const entries = [
  {
    projectId: project.id,
    projectName: project.name,
    projectRoot: movedRoot,
    lastOpenedAt: '2026-07-24T00:00:00.000Z',
    status: 'available' as const,
  },
];

function mainWindow(senderId = 42): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { id: senderId },
  } as unknown as BrowserWindow;
}

function event(senderId = 42): IpcMainInvokeEvent {
  return { sender: { id: senderId } } as IpcMainInvokeEvent;
}

function services() {
  return {
    projectService: {
      open: vi.fn().mockResolvedValue(document),
      openReadOnly: vi.fn().mockResolvedValue(document),
    } as unknown as ProjectService,
    recentProjectsService: {
      list: vi.fn().mockResolvedValue(entries),
      remove: vi.fn().mockResolvedValue([]),
      record: vi.fn().mockResolvedValue(entries),
      relocate: vi.fn().mockResolvedValue(entries),
    } as unknown as RecentProjectsService,
  };
}

describe('recent projects IPC handlers', () => {
  beforeEach(() => {
    electronMocks.handlers.clear();
    electronMocks.handle.mockClear();
    electronMocks.removeHandler.mockClear();
  });

  it('registers and removes only the recent-project allowlist', () => {
    const dependencies = services();
    const remove = registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies,
      selectProjectDirectory: vi.fn(),
    });

    expect([...electronMocks.handlers.keys()]).toEqual([
      IPC_CHANNELS.RECENT_PROJECTS_LIST,
      IPC_CHANNELS.RECENT_PROJECTS_OPEN,
      IPC_CHANNELS.RECENT_PROJECTS_REMOVE,
      IPC_CHANNELS.RECENT_PROJECTS_RELOCATE,
      IPC_CHANNELS.RECENT_PROJECTS_CLEANUP,
    ]);
    remove();
    expect(electronMocks.handlers.size).toBe(0);
  });

  it('lists and explicitly removes records through strict requests', async () => {
    const dependencies = services();
    registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies,
      selectProjectDirectory: vi.fn(),
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_LIST)!(
        event(),
        {},
      ),
    ).resolves.toEqual({ ok: true, entries });
    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_REMOVE)!(
        event(),
        { projectRoot: oldRoot },
      ),
    ).resolves.toEqual({ ok: true, entries: [] });
    expect(dependencies.recentProjectsService.remove).toHaveBeenCalledWith(
      oldRoot,
    );
  });

  it('rechecks identity in Main and rejects a TOCTOU replacement without recording it', async () => {
    const dependencies = services();
    const replaced = {
      ...document,
      project: {
        ...document.project,
        id: 'd0000000-0000-4000-8000-000000000002',
      },
    };
    dependencies.projectService.open = vi.fn().mockResolvedValue(replaced);
    registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies,
      selectProjectDirectory: vi.fn(),
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_OPEN)!(
        event(),
        {
          projectRoot: movedRoot,
          expectedProjectId: project.id,
        },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'RECENT_PROJECT_MISMATCH' },
    });
    expect(dependencies.recentProjectsService.record).not.toHaveBeenCalled();
  });

  it('checks the actual backup media without registering a recent open', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createHash, randomUUID } = await import('node:crypto');
    const root = await mkdtemp(join(tmpdir(), 'protected-copy-'));
    try {
      const projectService = new ProjectService();
      const { projectRoot, project } = await projectService.create(join(root, 'Copy.pandastage'), { name: 'Copy' });
      const relativePath = 'assets/one.png';
      const sha256 = createHash('sha256').update('original').digest('hex');
      const asset = { id: randomUUID(), kind: 'image' as const, name: 'one', mimeType: 'image/png' as const,
        width: 1, height: 1, relativePath, sha256, usage: 'uncategorized' as const, keywords: [] };
      const file = join(projectRoot, relativePath);
      await writeFile(file, 'original');
      await projectService.save(projectRoot, { ...project, assets: [asset] }, 1);
      const dependencies = services();
      registerRecentProjectsIpcHandlers({ ...dependencies, projectService,
        getMainWindow: () => mainWindow(), selectProjectDirectory: vi.fn() });
      const verify = () => electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_OPEN)!(event(), {
        projectRoot, expectedProjectId: project.id, mode: 'verify-copy',
      });
      await expect(verify()).resolves.toMatchObject({ ok: true });
      const legacy = await projectService.saveAsCopy({ projectRoot, parentDirectory: root,
        projectName: 'Legacy Backup', project: { ...project, assets: [{ ...asset, sha256: undefined }] },
        protectMedia: true, revision: 1, openInstanceId: 1 }, () => {});
      expect(legacy.project.assets[0]!.sha256).toBe(sha256);
      await expect(projectService.openProtectedCopy(legacy.projectRoot, legacy.project.id)).resolves.toBeDefined();
      await writeFile(file, 'replaced');
      await expect(verify()).resolves.toMatchObject({ ok: false });
      await rm(file);
      await expect(verify()).resolves.toMatchObject({ ok: false });
      expect(dependencies.recentProjectsService.record).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('opens a matching recent project and updates last-opened metadata', async () => {
    const dependencies = services();
    registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies,
      selectProjectDirectory: vi.fn(),
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_OPEN)!(
        event(),
        {
          projectRoot: movedRoot,
          expectedProjectId: project.id,
        },
      ),
    ).resolves.toEqual({ ok: true, document });
    expect(dependencies.recentProjectsService.record).toHaveBeenCalledWith(
      document,
    );
  });

  it.each([true, false])('read-only lookups check exact project identity without opening hooks or recent writes (%s)', async match => {
    const dependencies = services();
    registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies,
      selectProjectDirectory: vi.fn(),
    });
    const response = await electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_OPEN)!(event(), {
      projectRoot: movedRoot, expectedProjectId: match ? project.id : 'd0000000-0000-4000-8000-000000000002',
      mode: 'read-only',
    });
    expect(response).toMatchObject(match ? { ok: true, document } : { ok: false, error: { code: 'RECENT_PROJECT_MISMATCH' } });
    expect(dependencies.projectService.openReadOnly).toHaveBeenCalledExactlyOnceWith(movedRoot);
    expect(dependencies.projectService.open).not.toHaveBeenCalled();
    expect(dependencies.recentProjectsService.record).not.toHaveBeenCalled();
  });

  it('leaves the record unchanged when relocation selection is cancelled', async () => {
    const dependencies = services();
    registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies,
      selectProjectDirectory: vi.fn().mockResolvedValue(null),
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_RELOCATE)!(
        event(),
        { projectRoot: oldRoot },
      ),
    ).resolves.toEqual({ ok: true, status: 'cancelled' });
    expect(dependencies.projectService.open).not.toHaveBeenCalled();
    expect(dependencies.recentProjectsService.relocate).not.toHaveBeenCalled();
  });

  it('opens the selected root and relocates only after identity validation', async () => {
    const dependencies = services();
    registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies,
      selectProjectDirectory: vi.fn().mockResolvedValue(movedRoot),
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_RELOCATE)!(
        event(),
        { projectRoot: oldRoot },
      ),
    ).resolves.toEqual({
      ok: true,
      status: 'relocated',
      document,
      entries,
    });
    expect(dependencies.projectService.open).toHaveBeenCalledWith(movedRoot);
    expect(dependencies.recentProjectsService.relocate).toHaveBeenCalledWith(
      oldRoot,
      document,
    );
  });

  it('rejects an untrusted renderer before opening a native picker', async () => {
    const dependencies = services();
    const selectProjectDirectory = vi.fn();
    registerRecentProjectsIpcHandlers({
      getMainWindow: () => mainWindow(42),
      ...dependencies,
      selectProjectDirectory,
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_RELOCATE)!(
        event(7),
        { projectRoot: oldRoot },
      ),
    ).rejects.toThrow('untrusted sender');
    expect(selectProjectDirectory).not.toHaveBeenCalled();
  });
});

it('cannot replace the newer opened token when an abandoned volume answers late', async () => {
  const dependencies = services();
  const hook = vi.fn();
  const service = new ProjectService({ onProjectOpened: hook });
  const fs = Reflect.get(service, 'fileSystem');
  vi.spyOn(fs, 'projectFileVersion').mockResolvedValue('version');
  vi.spyOn(fs, 'matchesProjectVersion').mockReturnValue(true);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(service, 'openReadOnly').mockImplementation(async (root, _bytes, _upgrade, capture) => {
    if (root === oldRoot) await wait;
    capture?.(JSON.stringify(project));
    return { ...document, projectRoot: root };
  });
  const remove = registerRecentProjectsIpcHandlers({
    ...dependencies, projectService: service, getMainWindow: () => mainWindow(), selectProjectDirectory: vi.fn(),
  });
  const open = electronMocks.handlers.get(IPC_CHANNELS.RECENT_PROJECTS_OPEN)!;
  const first = open(event(), { projectRoot: oldRoot, expectedProjectId: project.id, read: { id: crypto.randomUUID() } });
  const second = await open(event(), { projectRoot: movedRoot, expectedProjectId: project.id,
    read: { id: crypto.randomUUID() } }) as { document: { openToken: string } };
  release();
  await expect(first).resolves.toMatchObject({ ok: false });
  expect(hook).toHaveBeenCalledTimes(1);
  expect(dependencies.recentProjectsService.record).toHaveBeenCalledTimes(1);
  expect(service.claimOpened({ openToken: second.document.openToken, projectRoot: movedRoot,
    projectId: project.id, openInstanceId: 1 }).project).toBe(project);
  remove();
});
