import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectSessionController } from '../../src/renderer/features/recovery/ProjectSessionController';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { TrackResponseSchema } from '../../src/shared/recovery-api';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateProject } from '../../src/domain';
import exampleProject from '../../demo-project/project-v1.example.json';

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

import { registerRecoveryIpcHandlers } from '../../src/main/ipc/register-recovery-ipc-handlers';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { ProjectOperationCoordinator } from '../../src/main/services/ProjectOperationCoordinator';
import {
  HistoricalAssetError,
  ProjectServiceError,
  ProjectService,
} from '../../src/main/services/ProjectService';
import { RecoveryFileSystemService } from '../../src/main/services/RecoveryFileSystemService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const project = migrateProject(exampleProject);
const projectRoot = 'D:\\projects\\recovery.pandastage';

function mainWindow(senderId = 42): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { id: senderId },
  } as unknown as BrowserWindow;
}

function event(senderId = 42): IpcMainInvokeEvent {
  return { sender: { id: senderId } } as IpcMainInvokeEvent;
}

function dependencies(): {
  projectService: ProjectService;
  recoveryService: RecoveryService;
  autosaveService: AutosaveService;
} {
  return {
    projectService: {
      openReadOnly: vi.fn().mockResolvedValue({ project }),
      open: vi.fn().mockResolvedValue({
        projectRoot,
        projectFilePath: `${projectRoot}\\project.json`,
        project,
        migrated: false,
        sourceVersion: 1,
      }),
    } as unknown as ProjectService,
    recoveryService: {
      detectLatest: vi.fn().mockResolvedValue(null),
      restore: vi.fn(),
      ignore: vi.fn(),
      discardCandidateWithReceipt: vi.fn().mockResolvedValue({ removedArtifactBytes: 123, storageStatus: 'shared-at-removal' }),
    } as unknown as RecoveryService,
    autosaveService: {
      track: vi.fn(),
      update: vi.fn(),
      updateShots: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
    } as unknown as AutosaveService,
  };
}

describe('recovery IPC handlers', () => {
  beforeEach(() => {
    electronMocks.handlers.clear();
    electronMocks.handle.mockClear();
    electronMocks.removeHandler.mockClear();
  });

  it('registers and removes only the recovery/autosave allowlist', () => {
    const remove = registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...dependencies(),
    });
    expect([...electronMocks.handlers.keys()]).toEqual([
      IPC_CHANNELS.AUTOSAVE_TRACK,
      IPC_CHANNELS.AUTOSAVE_UPDATE,
      IPC_CHANNELS.AUTOSAVE_UPDATE_SHOTS,
      IPC_CHANNELS.AUTOSAVE_STOP,
      IPC_CHANNELS.RECOVERY_HISTORICAL_NOTES,
      IPC_CHANNELS.RECOVERY_COPY_PROTECTED,
      IPC_CHANNELS.RECOVERY_DETECT,
      IPC_CHANNELS.RECOVERY_RESTORE,
      IPC_CHANNELS.RECOVERY_IGNORE,
      IPC_CHANNELS.RECOVERY_DISCARD,
    ]);

    remove();
    expect(electronMocks.handlers.size).toBe(0);
  });

  it('reads historical notes only through trusted, exact read-only recovery and excludes active snapshots', async () => {
    const services = dependencies();
    const request = { projectRoot, projectId: project.id, savedAtMs: 123,
      recoveryFilePath: projectRoot + '/recovery/test.json', snapshotSha256: 'a'.repeat(64) };
    const read = vi.fn().mockResolvedValue([]);
    const active = vi.fn().mockReturnValue(new Set());
    services.projectService.openReadOnly = vi.fn().mockResolvedValue({ project });
    services.recoveryService.readHistoricalNotes = read;
    services.autosaveService.getSessionWrittenRecoveryFileNames = active;
    registerRecoveryIpcHandlers({ getMainWindow: () => mainWindow(), coordinator: new ProjectOperationCoordinator(), ...services });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_HISTORICAL_NOTES)!;
    await expect(handler(event(43), request)).rejects.toThrow();
    await expect(handler(event(), { ...request, snapshotSha256: 'bad' })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    await expect(handler(event(), request)).resolves.toEqual({ ok: true, notes: [] });
    expect(read).toHaveBeenCalledExactlyOnceWith(request, project);
    active.mockReturnValue(new Set(['test.json']));
    await expect(handler(event(), request)).resolves.toMatchObject({ ok: false, error: { code: 'RECOVERY_CONTEXT_CHANGED' } });
    expect(read).toHaveBeenCalledTimes(1);
    expect(services.projectService.open).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', 'copy', '找不到可用的旧素材'],
    ['changed', 'copy', '文件内容不同'],
    ['changed', 'inspect', '文件内容不同'],
    ['missing', 'inspect', '找不到可用的旧素材'],
    ['unverified', 'copy', '无法确认原文件'],
  ] as const)('identifies the historical file without leaking the project root (%s, %s)', async (reason, action, hint) => {
    const services = dependencies();
    const failure = new HistoricalAssetError(reason, 'assets/72破门.wav');
    const copy = vi.fn().mockRejectedValue(failure);
    services.projectService.copyProtectedRecovery = copy;
    registerRecoveryIpcHandlers({ getMainWindow: () => mainWindow(), ...services });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_COPY_PROTECTED)!;
    const request = {
      projectRoot, projectId: project.id, savedAtMs: 123, recoveryFilePath: projectRoot + '/recovery/test.json',
      snapshotSha256: 'a'.repeat(64), operationId: 'f1000000-0000-4000-8000-000000000002',
      parentDirectory: 'D:/copies', projectName: '旧稿', action,
    };
    const result = await handler(event(), request) as { error: { message: string } };
    expect(result).toMatchObject({
      ok: false, error: { code: 'RECOVERY_READ_FAILED', details: failure.message, message: expect.stringContaining(hint) },
    });
    expect(result.error.message).toContain('72破门.wav');
    expect(result.error.message).not.toContain(projectRoot);
    expect(result.error.message.includes('原副本')).toBe(action === 'inspect');
    expect(copy).toHaveBeenCalledExactlyOnceWith(request, expect.any(Function));
  });

  it('runtime-validates dirty state before tracking autosave', async () => {
    const services = dependencies();
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...services,
    });
    const handler = electronMocks.handlers.get(
      IPC_CHANNELS.AUTOSAVE_TRACK,
    )!;

    await expect(
      handler(event(), {
        projectRoot,
        project,
        dirty: 'yes',
        revision: 1,
      }),
    ).rejects.toThrow();
    expect(services.autosaveService.track).not.toHaveBeenCalled();
  });

  it('keeps incremental autosave on the same trusted renderer boundary', () => {
    const services = dependencies();
    vi.mocked(services.autosaveService.updateShots).mockReturnValue('f1000000-0000-4000-8000-000000000002');
    registerRecoveryIpcHandlers({ getMainWindow: () => mainWindow(42), ...services });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.AUTOSAVE_UPDATE_SHOTS)!;
    const request = {
      projectRoot, projectId: project.id, openInstanceId: 4, dirty: true,
      baseToken: 'f1000000-0000-4000-8000-000000000001', baseRevision: 2, revision: 3,
      updatedAt: project.updatedAt, replacements: [{ index: 0, shot: project.shots[0] }],
    };
    expect(() => handler(event(7), request)).toThrow('untrusted sender');
    expect(() => handler(event(), { ...request, baseRevision: -1 })).toThrow();
    expect(services.autosaveService.updateShots).not.toHaveBeenCalled();
    expect(handler(event(), request)).toEqual({
      ok: true, updateToken: 'f1000000-0000-4000-8000-000000000002',
    });
    expect(services.autosaveService.updateShots).toHaveBeenCalledOnce();
  });

  it('rejects an untrusted renderer before recovery detection', async () => {
    const services = dependencies();
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(42),
      ...services,
    });
    const handler = electronMocks.handlers.get(
      IPC_CHANNELS.RECOVERY_DETECT,
    )!;

    await expect(
      handler(event(7), { projectRoot }),
    ).rejects.toThrow('untrusted sender');
    expect(services.projectService.open).not.toHaveBeenCalled();
  });

  it('rejects tracking a project whose identity does not match the disk target', async () => {
    const services = dependencies();
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...services,
    });
    const handler = electronMocks.handlers.get(
      IPC_CHANNELS.AUTOSAVE_TRACK,
    )!;
    const otherProject = {
      ...project,
      id: '99000000-0000-4000-8000-000000000001',
    };

    await expect(
      handler(event(), {
        projectRoot,
        project: otherProject,
        dirty: true,
        revision: 1,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'RECOVERY_PROJECT_MISMATCH',
        projectRoot,
      },
    });
    expect(services.autosaveService.track).not.toHaveBeenCalled();
  });

  it('ignores a recovery selection without calling restore or reading the recovery file (#1610)', async () => {
    const services = dependencies();
    const recoveryFilePath = `${projectRoot}\\recovery\\${project.id}.4102444800000.recovery.json`;
    services.autosaveService.getProjectSnapshot = vi.fn().mockReturnValue({
      projectRoot,
      project,
      dirty: false,
      revision: 0,
    });
    services.recoveryService.ignore = vi.fn().mockResolvedValue(undefined);
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...services,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_IGNORE)!;

    await expect(
      handler(event(), { projectRoot, recoveryFilePath }),
    ).resolves.toEqual({ ok: true, retained: true });
    expect(services.recoveryService.restore).not.toHaveBeenCalled();
    expect(services.recoveryService.ignore).toHaveBeenCalledWith(
      projectRoot,
      recoveryFilePath,
      project.id,
    );
  });

  it('separates formal project.json failures from recovery file errors (#1610)', async () => {
    const services = dependencies();
    const recoveryFilePath = `${projectRoot}\\recovery\\${project.id}.4102444800000.recovery.json`;
    services.projectService.openReadOnly = vi.fn().mockRejectedValue(
      new ProjectServiceError(
        'INVALID_JSON',
        projectRoot,
        `Cannot open project at ${projectRoot}: project.json contains invalid JSON.`,
      ),
    );
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...services,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_RESTORE)!;

    await expect(
      handler(event(), { projectRoot, recoveryFilePath }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'RECOVERY_FORMAL_PROJECT_FAILED',
        projectRoot,
        details: expect.stringContaining('INVALID_JSON'),
      },
    });
    expect(services.recoveryService.restore).not.toHaveBeenCalled();
  });

  it('records detected pre-existing candidates and excludes current-session autosaves inside the shared coordinator (#1610 R04)', async () => {
    const services = dependencies();
    const coordinator = new ProjectOperationCoordinator();
    const candidate = {
      projectRoot,
      recoveryFilePath: `${projectRoot}\\recovery\\${project.id}.4102444800000.recovery.json`,
      projectId: project.id,
      savedAtMs: 4_102_444_800_000,
      project,
    };
    const sessionWritten = new Set<string>();
    const knownPending = new Set<string>();
    services.autosaveService.getSessionWrittenRecoveryFileNames = vi
      .fn()
      .mockImplementation(() => new Set(sessionWritten));
    services.autosaveService.getKnownPendingHistoricalFileNames = vi
      .fn()
      .mockImplementation(() => new Set(knownPending));
    services.autosaveService.recordKnownPendingHistoricalFile = vi.fn();
    services.recoveryService.detectLatest = vi.fn().mockResolvedValue(candidate);
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      coordinator,
      ...services,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_DETECT)!;

    // Hold the per-project coordinator with an in-flight autosave write producing C.
    let releaseAutosave!: () => void;
    const autosaveHold = coordinator.runExclusive(
      projectRoot,
      () =>
        new Promise<void>((resolve) => {
          releaseAutosave = () => {
            sessionWritten.add(`${project.id}.4102444830000.recovery.json`);
            resolve();
          };
        }),
    );

    const detectPromise = handler(event(), { projectRoot });
    await Promise.resolve();
    await Promise.resolve();
    // Detect must not read sessionWritten before the in-flight autosave finishes.
    expect(services.recoveryService.detectLatest).not.toHaveBeenCalled();

    releaseAutosave();
    await autosaveHold;

    await expect(detectPromise).resolves.toEqual({
      ok: true,
      candidate,
    });
    expect(services.recoveryService.detectLatest).toHaveBeenCalledWith(
      projectRoot,
      project,
      { excludeFileNames: new Set([`${project.id}.4102444830000.recovery.json`]), onUnreadableOnly: expect.any(Function) },
    );
    expect(
      services.autosaveService.recordKnownPendingHistoricalFile,
    ).toHaveBeenCalledWith(projectRoot, candidate.recoveryFilePath);
  });

  it('discards only the explicitly authorized historical recovery file and marks it settled (#1610 R03)', async () => {
    const services = dependencies();
    const recoveryFilePath = path.join(projectRoot, 'recovery', project.id + '.4102444800000.recovery.json');
    services.autosaveService.getProjectSnapshot = vi.fn().mockReturnValue({
      projectRoot,
      project,
      dirty: false,
      revision: 0,
    });
    services.autosaveService.markRecoverySettled = vi.fn();
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...services,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_DISCARD)!;

    await expect(
      handler(event(7), { projectRoot, recoveryFilePath }),
    ).rejects.toThrow('untrusted sender');
    await expect(
      handler(event(), { projectRoot, recoveryFilePath }),
    ).resolves.toEqual({ ok: true, discarded: true, removedArtifactBytes: 123, storageStatus: 'shared-at-removal' });
    expect(services.recoveryService.discardCandidateWithReceipt).toHaveBeenCalledWith(
      projectRoot,
      recoveryFilePath,
      project.id,
    );
    expect(services.autosaveService.markRecoverySettled).toHaveBeenCalledWith(
      projectRoot,
      new Set([`${project.id}.4102444800000.recovery.json`]),
    );
  });

  it('issues and returns a Main-side adoptionToken on successful RECOVERY_RESTORE (#1611 R10)', async () => {
    const services = dependencies();
    const recoveryFilePath = `${projectRoot}\\recovery\\${project.id}.4102444800000.recovery.json`;
    const candidate = {
      projectRoot,
      recoveryFilePath,
      projectId: project.id,
      savedAtMs: 4_102_444_800_000,
      project,
    };
    const token = '11111111-2222-4333-8444-555555555555';
    services.recoveryService.restore = vi.fn().mockResolvedValue(candidate);
    services.autosaveService.issueRestoreAdoptionToken = vi
      .fn()
      .mockReturnValue(token);
    registerRecoveryIpcHandlers({
      getMainWindow: () => mainWindow(),
      ...services,
    });
    const handler = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_RESTORE)!;

    await expect(
      handler(event(), { projectRoot, recoveryFilePath }),
    ).resolves.toEqual({
      ok: true,
      candidate,
      adoptionToken: token,
    });
    expect(
      services.autosaveService.issueRestoreAdoptionToken,
    ).toHaveBeenCalledWith(projectRoot, candidate);
  });
});

it('opens, registers and detects recovery from one formal read and rejects a replaced file', async () => {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'open-editor-'));
  const root = path.join(parent, 'Opening.pandastage');
  const fileSystem = new ProjectFileSystemService();
  const projectService = new ProjectService({ fileSystem });
  const recoveryService = new RecoveryService();
  const autosaveService = new AutosaveService({ recoveryService });
  const remove = registerRecoveryIpcHandlers({ getMainWindow: () => mainWindow(), projectService, recoveryService, autosaveService });
  const track = electronMocks.handlers.get(IPC_CHANNELS.AUTOSAVE_TRACK)!;
  const store = new EditorProjectStore();
  let drop = true;
  const session = new ProjectSessionController({
    open: async folder => ({ ok: true, value: projectService.offerOpened(await projectService.open(folder)) }),
    trackOpened: async request => {
      const response = TrackResponseSchema.parse(await track(event(), request));
      if (drop && response.ok && response.opened) {
        drop = false;
        throw Error('lost reply');
      }
      return response;
    },
    stop: async folder => { await autosaveService.stop(folder); return { ok: true }; },
    track: vi.fn(), confirmSwitch: vi.fn(), detect: vi.fn(), openRecent: vi.fn(),
  }, store);
  try {
    await projectService.create(root, { name: 'Original' });
    const reads = vi.spyOn(fileSystem, 'readProjectFile');
    await expect(session.switchProject(root)).rejects.toThrow('lost reply');
    expect(autosaveService.getProjectSnapshotIdentity(root)).toBeNull();
    reads.mockClear();
    const opened = await session.switchProject(root);
    expect(opened.initialAck?.openInstanceId).toBe(2);
    await track(event(), { projectRoot: root, openInstanceId: 2, projectId: store.getSnapshot()!.project.id,
      openToken: 'a0000000-0000-4000-8000-000000000001', cancel: true });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(opened.initialAck).toMatchObject({ openInstanceId: store.getProjectInstanceId() });
    expect(autosaveService.getProjectSnapshotIdentity(root)).toMatchObject({ revision: 0, openInstanceId: store.getProjectInstanceId() });
    await session.closeProject();
    const original = await projectService.open(root);
    expect(() => projectService.offerOpened({ ...original, projectFilePath: '' })).toThrow();
    const before = projectService.offerOpened(original);
    expect(before.project).toBe(original.project);
    const clone = { ...original, project: structuredClone(original.project) };
    expect(projectService.offerOpened(clone).openToken).toBeUndefined();
    await writeFile(before.projectFilePath, JSON.stringify({ ...before.project, name: 'External edit' }));
    expect(await track(event(), { projectRoot: root, openInstanceId: 2, projectId: before.project.id, openToken: before.openToken })).toMatchObject({ ok: false });
    expect(autosaveService.getProjectSnapshotIdentity(root)).toBeNull();
  } finally {
    remove();
    await autosaveService.stop(root);
    await rm(parent, { recursive: true, force: true });
  }
});

it.each([false, true])('keeps trial A private after read-only redetection of replacement B (modern=%s)', async modern => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'recover-owner-'));
  const root = path.join(parent, 'Trial.pandastage');
  const files = new RecoveryFileSystemService({}, path.join(parent, 'private'));
  const projectService = new ProjectService({ structureFiles: true, onTrialOpen: (source, version) => files.trackTrial(source, version) });
  const recoveryService = new RecoveryService({ fileSystem: files, nowMs: () => Date.now() + 5000 });
  const autosaveService = new AutosaveService({ recoveryService });
  const remove = registerRecoveryIpcHandlers({ getMainWindow: () => mainWindow(), projectService, recoveryService, autosaveService });
  try {
    const initial = await new ProjectService().create(root, { name: 'A' });
    const trial = await projectService.open(root);
    const owner = files.recoveryDirectory(root);
    const request = { projectRoot: root, project: trial.project, dirty: false, revision: 0, openInstanceId: 5 };
    autosaveService.track(request);
    const changed = { ...trial.project, name: 'B' };
    await writeFile(initial.projectFilePath, JSON.stringify(modern
      ? { ...changed, structureFiles: { version: 1, dependencies: [] } } : changed));
    const detect = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_DETECT)!;
    expect(await detect(event(), { projectRoot: root })).toMatchObject({ ok: false, error: { code: 'RECOVERY_CONTEXT_CHANGED' } });
    await expect(projectService.open(root)).rejects.toThrow('试改');
    await autosaveService.stop(root);
    const replacement = await projectService.open(root);
    expect(files.recoveryDirectory(root)).not.toBe(owner);
    autosaveService.track(request); // failed switch rolls back the exact stopped instance
    autosaveService.update({ ...request, project: { ...trial.project, name: 'A draft' }, dirty: true, revision: 1 });
    await autosaveService.tick(root);
    expect(files.recoveryDirectory(root)).toBe(owner);
    expect((await recoveryService.detectLatest(root, trial.project))?.project.name).toBe('A draft');
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
    await autosaveService.stop(root);
    await projectService.open(root);
    expect(await recoveryService.detectLatest(root, replacement.project)).toBeNull();
  } finally {
    remove();
    await autosaveService.stop(root);
    await rm(parent, { recursive: true, force: true });
  }
});

it('skips bad snapshots and only opens a confirmed recent recovery as unsaved when the formal JSON is broken', async () => {
  const parent = await (await import('node:fs/promises')).realpath(await mkdtemp(path.join(os.tmpdir(), 'open-damaged-')));
  const root = path.join(parent, 'Trial.pandastage');
  const projectService = new ProjectService({ structureFiles: true });
  const recoveryService = new RecoveryService({ nowMs: () => Date.now() + 5000 });
  const autosaveService = new AutosaveService({ recoveryService });
  const knownProjectId = vi.fn(async () => '');
  const remove = registerRecoveryIpcHandlers({ getMainWindow: () => mainWindow(), projectService, recoveryService, autosaveService, knownProjectId });
  const detect = electronMocks.handlers.get(IPC_CHANNELS.RECOVERY_DETECT)!;
  const track = electronMocks.handlers.get(IPC_CHANNELS.AUTOSAVE_TRACK)!;
  const store = new EditorProjectStore();
  const confirmDamaged = vi.fn(async () => true);
  const session = new ProjectSessionController({
    open: async folder => folder === root
      ? { ok: false, error: { code: 'INVALID_JSON', message: 'invalid', projectRoot: folder } }
      : { ok: true, value: projectService.offerOpened(await projectService.open(folder)) },
    trackOpened: async request => {
      if (request.resume) {
        expect(await track(event(), { ...request, openToken: crypto.randomUUID() })).toMatchObject({ ok: false });
        expect(autosaveService.getProjectSnapshotIdentity(root)).toBeNull();
        if (process.platform === 'win32') request = { ...request, projectRoot: request.projectRoot.toUpperCase() };
      }
      return TrackResponseSchema.parse(await track(event(), request));
    },
    stop: async folder => { await autosaveService.stop(folder); return { ok: true }; },
    track: async request => TrackResponseSchema.parse(await track(event(), request)),
    confirmSwitch: async () => ({ outcome: 'cancelled' }), confirmDamaged,
    openRecent: async folder => ({ ok: false, error: { code: 'RECENT_PROJECT_CONFIG_INVALID', message: 'invalid', projectRoot: folder } }),
    detect: async folder => (await import('../../src/shared/recovery-api')).RecoveryDetectResponseSchema.parse(await detect(event(), { projectRoot: folder })),
  }, store);
  try {
    const initial = await projectService.create(root, { name: 'A' });
    const draft = { ...initial.project, name: 'Draft' };
    const candidate = await recoveryService.writeRecovery(root, draft);
    const broken = path.join(root, 'recovery', draft.id + '.' + (candidate.savedAtMs + 1) + '.recovery.json');
    await writeFile(broken, '{');
    expect(await detect(event(), { projectRoot: root })).toMatchObject({ ok: true, candidate: { skippedUnreadable: 1, project: draft } });
    const { rename } = await import('node:fs/promises');
    // Keep both originals and simulate unavailable older recovery.
    await rename(candidate.recoveryFilePath, candidate.recoveryFilePath + '.hold');
    expect(await detect(event(), { projectRoot: root })).toEqual({ ok: true, candidate: null, unreadableOnly: 1 });
    const normalStore = new EditorProjectStore();
    const normalSession = new ProjectSessionController({
      open: async folder => ({ ok: true, value: projectService.offerOpened(await projectService.open(folder)) }),
      trackOpened: async request => TrackResponseSchema.parse(await track(event(), request)),
      stop: async folder => { await autosaveService.stop(folder); return { ok: true }; },
      track: vi.fn(), confirmSwitch: vi.fn(), openRecent: vi.fn(),
      detect: async folder => (await import('../../src/shared/recovery-api')).RecoveryDetectResponseSchema.parse(await detect(event(), { projectRoot: folder })),
    }, normalStore);
    expect(await normalSession.switchProject(root)).toMatchObject({ recoveryCandidate: null, unreadableOnly: 1 });
    expect(normalStore.getSnapshot()).toMatchObject({ dirty: false, project: initial.project });

    await rename(candidate.recoveryFilePath + '.hold', candidate.recoveryFilePath);
    expect(await normalSession.redetectRecovery()).toMatchObject({ ok: true, candidate: { skippedUnreadable: 1 } });
    expect(normalSession.getSnapshot().unreadableOnly).toBeUndefined();
    await normalSession.closeProject();
    await writeFile(initial.projectFilePath, '{broken');
    await expect(session.switchProject(root)).rejects.toThrow('invalid');
    expect(confirmDamaged).not.toHaveBeenCalled();
    knownProjectId.mockResolvedValue(draft.id);
    confirmDamaged.mockResolvedValueOnce(false);
    await expect(session.switchProject(root)).rejects.toThrow('已保留');
    expect(store.getSnapshot()).toBeNull();
    const other = await projectService.create(path.join(parent, 'Other.pandastage'), { name: 'Other' });
    await session.switchProject(other.projectRoot);
    store.editProject(before => ({ ...before, name: 'Other edits' }));
    autosaveService.update({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId()! });
    const original = store.getSnapshot();
    confirmDamaged.mockResolvedValueOnce(false);
    await expect(session.switchRecentProject(root, other.project.id)).rejects.toThrow('invalid');
    await expect(session.switchRecentProject(root, draft.id)).rejects.toThrow('已保留');
    await expect(session.switchRecentProject(root, draft.id)).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });
    expect(store.getSnapshot()).toBe(original);
    expect(autosaveService.getProjectSnapshot(other.projectRoot)).toMatchObject({ dirty: true, project: { name: 'Other edits' } });
    expect(autosaveService.getProjectSnapshotIdentity(root)).toBeNull();
    await session.closeProject();
    expect((await session.switchRecentProject(root, draft.id)).recoveryOnly).toBe(true);
    expect(store.getSnapshot()).toMatchObject({ dirty: true, project: draft });
    expect(store.getSavedProjectSnapshot()).toBeNull();
    expect(autosaveService.getSavedProjectForRoot(root)).toBeNull();
    const { readFile } = await import('node:fs/promises');
    const owner = store.getProjectInstanceId();
    await expect(session.closeProject(() => {
      if (!autosaveService.getProjectSnapshotIdentity(root)) {
        store.editProject(before => ({ ...before, name: 'Edited draft' }));
      }
    })).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });
    expect(autosaveService.getProjectSnapshot(root)).toMatchObject({
      openInstanceId: owner, project: { name: 'Edited draft' }, dirty: true,
    });
    expect(autosaveService.getSavedProjectForRoot(root)).toBeNull();
    const alias = process.platform === 'win32' ? root.toUpperCase() : root;
    await autosaveService.tick(alias);
    const [written] = autosaveService.getSessionWrittenRecoveryFileNames(alias);
    const envelope = JSON.parse(await readFile(path.join(root, 'recovery', written!), 'utf8'));
    expect(envelope.project.name).toBe('Edited draft');
    expect(envelope).not.toHaveProperty('baseFormalSha256');
    await session.closeProject();
    expect(await new RecoveryService().detectDamaged(root, draft.id)).toMatchObject({ project: { name: 'Edited draft' } });
    expect(await readFile(broken, 'utf8')).toBe('{');
    expect(await readFile(initial.projectFilePath, 'utf8')).toBe('{broken');
  } finally {
    remove();
    await autosaveService.stop(root);
    await rm(parent, { recursive: true, force: true });
  }
});
