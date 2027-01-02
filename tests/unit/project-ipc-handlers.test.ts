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

import { registerProjectIpcHandlers } from '../../src/main/ipc/register-project-ipc-handlers';
import {
  ProjectServiceError,
  type ProjectService,
} from '../../src/main/services/ProjectService';
import { PROJECT_SCHEMA_VERSION, ProjectSchema, migrateProject } from '../../src/domain';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { projectInvoke } from '../../src/shared/ipc/invoke/project';
import exampleProject from '../../demo-project/project-v1.example.json';

function mainWindow(senderId = 42): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { id: senderId },
  } as unknown as BrowserWindow;
}

function event(senderId = 42): IpcMainInvokeEvent {
  return { sender: { id: senderId } } as IpcMainInvokeEvent;
}

function projectService(): ProjectService {
  return {
    create: vi.fn(),
    createAt: vi.fn(),
    saveAsTemplate: vi.fn(),
    saveAsCopy: vi.fn(),
    upgradeProject: vi.fn(),
    assertOpenInstance: vi.fn(),
    inspectTemplate: vi.fn(),
    open: vi.fn(),
    save: vi.fn(),
    saveTracked: vi.fn(),
  } as unknown as ProjectService;
}

describe('project IPC handlers', () => {
  beforeEach(() => {
    electronMocks.handlers.clear();
    electronMocks.handle.mockClear();
    electronMocks.removeHandler.mockClear();
  });

  it('registers only the allowlisted project operations', () => {
    const remove = registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: projectService(),
    });

    expect([...electronMocks.handlers.keys()]).toEqual([
      IPC_CHANNELS.PROJECT_CANCEL_UPGRADE,
      IPC_CHANNELS.PROJECT_CHOOSE_DIRECTORY,
      IPC_CHANNELS.PROJECT_OPEN_FOLDER,
      IPC_CHANNELS.PROJECT_CONFIRM_SWITCH,
      IPC_CHANNELS.PROJECT_CREATE,
      IPC_CHANNELS.PROJECT_CREATE_AT,
      IPC_CHANNELS.PROJECT_SAVE_TEMPLATE,
      IPC_CHANNELS.PROJECT_SAVE_COPY,
      IPC_CHANNELS.PROJECT_SERIES_PERFORMANCE,
      IPC_CHANNELS.PROJECT_SERIES_PRODUCTION,
      IPC_CHANNELS.PROJECT_INSPECT_TEMPLATE,
      IPC_CHANNELS.PROJECT_OPEN,
      IPC_CHANNELS.PROJECT_SAVE,
    ]);

    remove();
    expect(electronMocks.handlers.size).toBe(0);
  });

  it('passes authenticated scoped upgrade cancellation into the native commit guard', async () => {
    const service = projectService();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(service.upgradeProject).mockImplementation(async (_request, guard) => {
      await pending;
      guard!();
      throw Error('unexpected publication');
    });
    const published = vi.fn();
    registerProjectIpcHandlers({ getMainWindow: () => mainWindow(), projectService: service, onUpgradePublished: published });
    const save = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE_COPY)!;
    const cancel = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_CANCEL_UPGRADE)!;
    const id = '60000000-0000-4000-8000-000000000001';
    const response = save(event(), { projectRoot: 'D:/projects/Episode.pandastage', project: migrateProject(exampleProject),
      revision: 4, openInstanceId: 7, parentDirectory: 'D:/projects', projectName: 'Upgrade',
      upgradeOperationId: id, upgradeSourceVersion: 'a'.repeat(64) });
    await expect(cancel(event(41), { operationId: id })).rejects.toThrow('untrusted sender');
    await expect(cancel(event(), { operationId: '60000000-0000-4000-8000-000000000002' })).resolves.toEqual({ accepted: false });
    await expect(cancel(event(), { operationId: id })).resolves.toEqual({ accepted: true });
    finish();
    await expect(response).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('已取消保存新版') } });
    expect(published).not.toHaveBeenCalled();
    await expect(cancel(event(), { operationId: id })).resolves.toEqual({ accepted: false });
  });

  it('reports the published path even if updating the upgrade continuation fails', async () => {
    const service = projectService();
    const project = migrateProject(exampleProject);
    const projectRoot = 'D:/projects/Upgrade.pandastage';
    vi.mocked(service.upgradeProject).mockResolvedValue({ reused: false, document: {
      projectRoot, projectFilePath: projectRoot + '/project.json', project, migrated: false, sourceVersion: PROJECT_SCHEMA_VERSION,
    } });
    const onRecentProjectError = vi.fn();
    registerProjectIpcHandlers({ getMainWindow: () => mainWindow(), projectService: service, onRecentProjectError,
      onUpgradePublished: async () => { throw Error('launcher unavailable'); } });
    await expect(electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE_COPY)!(event(), {
      projectRoot: 'D:/projects/Episode.pandastage', project, revision: 4, openInstanceId: 7,
      parentDirectory: 'D:/projects', projectName: 'Upgrade', upgradeSourceVersion: 'a'.repeat(64),
      upgradeOperationId: '60000000-0000-4000-8000-000000000001',
    })).resolves.toMatchObject({ ok: true, value: { projectRoot, upgradeRecentFailed: true } });
    expect(onRecentProjectError).toHaveBeenCalledOnce();
  });

  it('registers every project channel through its shared invoke contract', () => {
    // Main no longer keeps its own channel/schema association: the module
    // registers the descriptor's channel, so a channel added here without a
    // contract cannot slip through.
    const contractChannels = new Set<string>(
      Object.values(projectInvoke).map((contract) => contract.channel),
    );
    const remove = registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: projectService(),
    });

    for (const channel of electronMocks.handlers.keys()) {
      expect(contractChannels.has(channel), channel).toBe(true);
    }

    remove();
  });

  it('routes the exact revision proof and full legacy snapshot through the same trusted save channel', async () => {
    const service = projectService();
    const project = migrateProject(exampleProject);
    const projectRoot = 'D:/Projects/Tracked.pandastage';
    const document = { project, projectRoot, projectFilePath: `${projectRoot}/project.json`, migrated: false, sourceVersion: PROJECT_SCHEMA_VERSION };
    vi.mocked(service.save).mockResolvedValue(document);
    vi.mocked(service.saveTracked).mockResolvedValue(document);
    registerProjectIpcHandlers({ getMainWindow: () => mainWindow(), projectService: service });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE)!;
    const proof = {
      projectRoot, projectId: project.id, revision: 4, openInstanceId: 7,
      updateToken: '60000000-0000-4000-8000-000000000001',
    };
    await expect(handler(event(41), proof)).rejects.toThrow('untrusted sender');
    await expect(handler(event(), { ...proof, updateToken: 'invalid' })).rejects.toThrow();
    await expect(handler(event(), { ...proof, project })).rejects.toThrow();
    expect(service.saveTracked).not.toHaveBeenCalled();
    await expect(handler(event(), proof)).resolves.toEqual({ ok: true, value: document });
    expect(service.saveTracked).toHaveBeenCalledWith(proof);
    const compact = { ...proof, receiptOnly: true };
    const rotatedToken = '60000000-0000-4000-8000-000000000002';
    vi.mocked(service.saveTracked).mockResolvedValueOnce({
      ...document,
      fileVersion: '1/2/3/4/5',
      nextUpdateToken: rotatedToken,
    } as typeof document);
    const response = await handler(event(), compact);
    expect(response).toEqual({
      ok: true,
      receipt: {
        projectRoot,
        projectFilePath: `${projectRoot}/project.json`,
        migrated: false,
        sourceVersion: PROJECT_SCHEMA_VERSION,
        fileVersion: '1/2/3/4/5',
      },
      proof: { ...compact, nextUpdateToken: rotatedToken },
    });
    expect(response).not.toHaveProperty('receipt.project');
    expect(response).not.toHaveProperty('value');
    expect(service.save).not.toHaveBeenCalled();
    await expect(handler(event(), { projectRoot, project, revision: 4 })).resolves.toEqual({ ok: true, value: document });
    expect(service.save).toHaveBeenCalledWith(projectRoot, project, 4);
  });

  it('validates template saves and leaves the active project context alone', async () => {
    const service = projectService();
    const project = migrateProject(exampleProject);
    const projectRoot = 'D:/projects/Series.pandastage-template';
    const document = { projectRoot, projectFilePath: projectRoot + '/project.json', project, migrated: false, sourceVersion: PROJECT_SCHEMA_VERSION };
    vi.spyOn(service, 'saveAsTemplate').mockResolvedValue(document);
    const onProjectAccessed = vi.fn();
    const onProjectContextChanged = vi.fn();
    registerProjectIpcHandlers({ getMainWindow: () => mainWindow(), projectService: service,
      onProjectAccessed, onProjectContextChanged });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE_TEMPLATE)!;
    const request = { projectRoot: 'D:/projects/Episode.pandastage', project, revision: 4,
      parentDirectory: 'D:/projects', templateName: 'Series' };
    await expect(handler(event(41), request)).rejects.toThrow('untrusted sender');
    await expect(handler(event(), { ...request, templateName: '../Series' })).rejects.toThrow();
    expect(service.saveAsTemplate).not.toHaveBeenCalled();
    await expect(handler(event(), request)).resolves.toEqual({ ok: true, value: document });
    expect(service.saveAsTemplate).toHaveBeenCalledWith(request);
    expect(onProjectAccessed).not.toHaveBeenCalled();
    expect(onProjectContextChanged).not.toHaveBeenCalled();
  });

  it('saves an independent copy through the validated request without switching the active project', async () => {
    const service = projectService();
    const project = migrateProject(exampleProject);
    const document = {
      projectRoot: 'D:/projects/Copy.pandastage',
      projectFilePath: 'D:/projects/Copy.pandastage/project.json',
      project: { ...project, id: 'c0000000-0000-4000-8000-000000000001', name: 'Copy' },
      migrated: false,
      sourceVersion: PROJECT_SCHEMA_VERSION,
    };
    vi.spyOn(service, 'saveAsCopy').mockResolvedValue(document);
    const onProjectAccessed = vi.fn();
    const onProjectContextChanged = vi.fn();
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
      onProjectAccessed,
      onProjectContextChanged,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE_COPY)!;
    const request = {
      projectRoot: 'D:/projects/Episode.pandastage',
      project,
      revision: 4,
      openInstanceId: 7,
      parentDirectory: 'D:/projects',
      projectName: 'Copy',
    };
    await expect(handler(event(41), request)).rejects.toThrow('untrusted sender');
    await expect(handler(event(), { ...request, projectName: '../Copy' })).rejects.toThrow();
    await expect(handler(event(), { ...request, projectRoot: '' })).rejects.toThrow();
    expect(service.saveAsCopy).not.toHaveBeenCalled();
    await expect(handler(event(), request)).resolves.toEqual({ ok: true, value: document });
    expect(service.saveAsCopy).toHaveBeenCalledWith(request, expect.any(Function));
    const guard = vi.mocked(service.saveAsCopy).mock.calls[0]![1];
    guard();
    expect(service.assertOpenInstance).toHaveBeenCalledWith(request.projectRoot, {
      projectId: project.id,
      project,
      openInstanceId: 7,
      revision: 4,
    });
    expect(onProjectAccessed).not.toHaveBeenCalled();
    expect(onProjectContextChanged).not.toHaveBeenCalled();
  });

  it('reads a template summary without touching recent records or the active project', async () => {
    const service = projectService();
    const summary = {
      templateRoot: 'D:/projects/Series.pandastage-template',
      name: 'Series',
      shotCount: 2,
      assetCount: 5,
      characterCount: 1,
    };
    vi.spyOn(service, 'inspectTemplate').mockResolvedValue(summary);
    const onProjectAccessed = vi.fn();
    const onProjectContextChanged = vi.fn();
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
      onProjectAccessed,
      onProjectContextChanged,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_INSPECT_TEMPLATE)!;
    const request = { templateRoot: summary.templateRoot };
    await expect(handler(event(41), request)).rejects.toThrow('untrusted sender');
    await expect(handler(event(), { ...request, templateRoot: '' })).rejects.toThrow();
    expect(service.inspectTemplate).not.toHaveBeenCalled();
    await expect(handler(event(), request)).resolves.toEqual({ ok: true, value: summary });
    expect(service.inspectTemplate).toHaveBeenCalledWith(request.templateRoot);
    expect(onProjectAccessed).not.toHaveBeenCalled();
    expect(onProjectContextChanged).not.toHaveBeenCalled();
  });

  it('opens only the validated current project folder through the main process', async () => {
    const service = projectService();
    const openProjectFolder = vi.fn().mockResolvedValue('');
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
      openProjectFolder,
    });
    const handler = electronMocks.handlers.get(
      IPC_CHANNELS.PROJECT_OPEN_FOLDER,
    )!;

    await expect(
      handler(event(), { projectRoot: 'D:\\projects\\folder.pandastage' }),
    ).resolves.toEqual({ ok: true });
    expect(openProjectFolder).toHaveBeenCalledWith(
      'D:\\projects\\folder.pandastage',
    );

    openProjectFolder.mockResolvedValueOnce('The folder could not be opened.');
    await expect(
      handler(event(), { projectRoot: 'D:\\projects\\folder.pandastage' }),
    ).resolves.toEqual({
      ok: false,
      error: 'The folder could not be opened.',
    });
  });

  it('forwards only the parent directory, name, and metadata to createAt', async () => {
    const service = projectService();
    const project = migrateProject(exampleProject);
    const document = {
      projectRoot: 'D:\\projects\\新项目.pandastage',
      projectFilePath: 'D:\\projects\\新项目.pandastage\\project.json',
      project,
      migrated: false,
      sourceVersion: PROJECT_SCHEMA_VERSION,
    };
    vi.spyOn(service, 'createAt').mockResolvedValue(document);
    const onProjectAccessed = vi.fn();
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
      onProjectAccessed,
    });
    const handler = electronMocks.handlers.get(
      IPC_CHANNELS.PROJECT_CREATE_AT,
    )!;

    await expect(
      handler(event(), {
        parentDirectory: 'D:\\projects',
        projectName: '新项目',
        metadata: { name: '新项目' },
      }),
    ).resolves.toEqual({ ok: true, value: document });
    expect(service.createAt).toHaveBeenCalledWith(
      'D:\\projects',
      '新项目',
      { name: '新项目' },
      undefined,
      undefined,
    );
    expect(service.create).not.toHaveBeenCalled();
    expect(onProjectAccessed).toHaveBeenCalledWith(document);
  });

  it('rejects a createAt request that smuggles a project root or traversal', async () => {
    const service = projectService();
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
    });
    const handler = electronMocks.handlers.get(
      IPC_CHANNELS.PROJECT_CREATE_AT,
    )!;

    await expect(
      handler(event(), {
        parentDirectory: 'D:\\projects',
        projectName: '新项目',
        metadata: { name: '新项目' },
        projectRoot: 'D:\\elsewhere\\evil.pandastage',
      }),
    ).rejects.toThrow();
    await expect(
      handler(event(), {
        parentDirectory: 'D:\\projects',
        projectName: '..\\..\\evil',
        metadata: { name: 'evil' },
      }),
    ).rejects.toThrow();
    expect(service.createAt).not.toHaveBeenCalled();
  });

  it('maps a duplicate project directory to PROJECT_ALREADY_EXISTS', async () => {
    const service = projectService();
    const projectRoot = 'D:\\projects\\重名.pandastage';
    vi.spyOn(service, 'createAt').mockRejectedValue(
      new ProjectServiceError(
        'PROJECT_ALREADY_EXISTS',
        projectRoot,
        `Cannot create project at ${projectRoot}: the target directory already exists.`,
      ),
    );
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.PROJECT_CREATE_AT)!(event(), {
        parentDirectory: 'D:\\projects',
        projectName: '重名',
        metadata: { name: '重名' },
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'PROJECT_ALREADY_EXISTS', projectRoot },
    });
  });

  it('rejects malformed input before calling ProjectService', async () => {
    const service = projectService();
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE)!;

    await expect(
      handler(event(), {
        projectRoot: 'demo.pandastage',
        project: { schemaVersion: 999 },
      }),
    ).rejects.toThrow();
    expect(service.save).not.toHaveBeenCalled();
  });

  it('returns selected and cancelled native project directories without opening them', async () => {
    const service = projectService();
    const selectProjectDirectory = vi
      .fn()
      .mockResolvedValueOnce('D:\\projects\\picked.pandastage')
      .mockResolvedValueOnce(null);
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
      selectProjectDirectory,
    });
    const handler = electronMocks.handlers.get(
      IPC_CHANNELS.PROJECT_CHOOSE_DIRECTORY,
    )!;

    await expect(handler(event(), {})).resolves.toEqual({
      ok: true,
      status: 'selected',
      projectRoot: 'D:\\projects\\picked.pandastage',
    });
    await expect(handler(event(), {})).resolves.toEqual({
      ok: true,
      status: 'cancelled',
    });
    expect(service.open).not.toHaveBeenCalled();
  });

  it('validates and forwards the exact dirty snapshot to the shared switch guard', async () => {
    const service = projectService();
    const confirmProjectSwitch = vi.fn().mockResolvedValue('discarded');
    const project = migrateProject(exampleProject);
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
      confirmProjectSwitch,
    });
    const request = {
      projectRoot: 'D:\\projects\\dirty.pandastage',
      project,
      dirty: true as const,
      revision: 8,
    };

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.PROJECT_CONFIRM_SWITCH)!(
        event(),
        request,
      ),
    ).resolves.toEqual({ outcome: 'discarded' });
    expect(confirmProjectSwitch).toHaveBeenCalledWith(request);
  });

  it('rejects an untrusted renderer before parsing input', async () => {
    const service = projectService();
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(42),
      projectService: service,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_OPEN)!;

    await expect(
      handler(event(7), { projectRoot: 'demo.pandastage' }),
    ).rejects.toThrow('untrusted sender');
    expect(service.open).not.toHaveBeenCalled();
  });

  it('returns a distinct failure response for a project identity mismatch', async () => {
    const service = projectService();
    const projectRoot = 'D:\\projects\\target.pandastage';
    const project = migrateProject(exampleProject);
    vi.spyOn(service, 'save').mockRejectedValue(
      new ProjectServiceError(
        'PROJECT_ID_MISMATCH',
        projectRoot,
        `Cannot save project at ${projectRoot}: project identity mismatch.`,
      ),
    );
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE)!;

    await expect(
      handler(event(), { projectRoot, project, revision: 7 }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'PROJECT_ID_MISMATCH',
        projectRoot,
      },
    });
    expect(service.save).toHaveBeenCalledWith(projectRoot, project, 7);
  });

  it('returns the authoritative project and revision for a stale save', async () => {
    const service = projectService();
    const projectRoot = 'D:\\projects\\target.pandastage';
    const project = migrateProject(exampleProject);
    const currentProject = ProjectSchema.parse({
      ...project,
      name: 'Revision 6',
    });
    vi.spyOn(service, 'save').mockRejectedValue(
      new ProjectServiceError(
        'PROJECT_SAVE_STALE_REVISION',
        projectRoot,
        'Revision 5 is stale.',
        { currentProject, currentRevision: 6 },
      ),
    );
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.PROJECT_SAVE)!(
        event(),
        { projectRoot, project, revision: 5 },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'PROJECT_SAVE_STALE_REVISION',
        currentProject: { name: 'Revision 6' },
        currentRevision: 6,
      },
    });
  });

  it('records a successful open without failing the open when recent config is unavailable', async () => {
    const service = projectService();
    const project = migrateProject(exampleProject);
    const document = {
      projectRoot: 'D:\\projects\\demo.pandastage',
      projectFilePath: 'D:\\projects\\demo.pandastage\\project.json',
      project,
      migrated: false,
      sourceVersion: PROJECT_SCHEMA_VERSION,
    };
    vi.spyOn(service, 'open').mockResolvedValue(document);
    const onProjectAccessed = vi
      .fn()
      .mockRejectedValue(new Error('Injected recent config failure.'));
    const onRecentProjectError = vi.fn();
    registerProjectIpcHandlers({
      getMainWindow: () => mainWindow(),
      projectService: service,
      onProjectAccessed,
      onRecentProjectError,
    });

    await expect(
      electronMocks.handlers.get(IPC_CHANNELS.PROJECT_OPEN)!(
        event(),
        { projectRoot: document.projectRoot },
      ),
    ).resolves.toEqual({ ok: true, value: document });
    expect(onProjectAccessed).toHaveBeenCalledWith(document);
    expect(onRecentProjectError).toHaveBeenCalledOnce();
  });
});
