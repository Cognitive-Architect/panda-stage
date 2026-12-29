import { mkdir, mkdtemp, realpath, lstat, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { hash, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: IpcMainInvokeEvent, raw: unknown) => unknown) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
  },
}));

import * as libraryOperations from '../../src/main/ipc/resource-library-access';
import { buildProject } from './domain/testProject';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { registerProjectResourceImportIpcHandlers } from '../../src/main/ipc/register-project-resource-import-ipc-handlers';
import { ArsenalResultLocationUnavailable } from '../../src/main/services/arsenal-durable-placements';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';
import type { ProjectResourceImportService } from '../../src/main/services/ProjectResourceImportService';

describe('registerProjectResourceImportIpcHandlers security', () => {
  beforeEach(() => {
    handlers.clear();
  });


  it('picks cache paths natively and requires confirmation before scheduling cleanup', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'arsenal-cache-grant-'));
    const sender = { id: 42 };
    const service = {} as ProjectResourceImportService;
    const storage = await createArsenalStorage(folder);
    const confirmClear = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const chooseCache = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(folder);
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      projectResourceImportService: service, selectSourceProjectDirectory: vi.fn(),
      arsenalCache: { storage, confirmClear, chooseDirectory: chooseCache },
      resourceLibrary: {
        library: { list: vi.fn().mockResolvedValue([]), rememberDirectory: vi.fn().mockResolvedValue(undefined) } as never,
        resources: service, readSnapshot: vi.fn(), chooseDirectory: vi.fn().mockResolvedValueOnce('/first').mockResolvedValue('/second'),
      },
    });
    try {
      const event = { sender } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      const { libraryToken } = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      const request = { kind: 'arsenal-cache', libraryToken };
      await expect(handle(event, { ...request, action: 'choose', directory: '/arbitrary' })).rejects.toThrow();
      await expect(handle(event, { ...request, action: 'choose' })).resolves.toMatchObject({ status: 'cancelled' });
      await expect(handle(event, { ...request, action: 'clear' })).resolves.toMatchObject({ status: 'cancelled' });
      expect(storage.status().clearPending).toBe(false);
      await expect(handle(event, { ...request, action: 'clear' })).resolves.toMatchObject({ status: 'arsenal-cache', clearPending: true, restartRequired: true });
      await expect(handle(event, { ...request, action: 'configure', budgetMiB: 32 })).resolves.toMatchObject({ status: 'arsenal-cache', budgetMiB: 32 });
      await expect(handle(event, { ...request, action: 'configure', visualWorkload: 'paused' })).resolves.toMatchObject({
        status: 'arsenal-cache', visualWorkload: 'paused', visualFileLimit: 0, visualDevice: 'cpu',
      });
      await expect(handle(event, { ...request, action: 'configure', visualWorkload: 'gpu' })).rejects.toThrow();
      await expect(handle(event, { ...request, action: 'configure', visualDevicePreference: 'gpu-preferred' })).resolves.toMatchObject({
        status: 'arsenal-cache', visualDevicePreference: 'gpu-preferred', visualDevice: 'unknown', visualWorkload: 'paused', visualFileLimit: 0,
      });
      await expect(handle(event, { ...request, action: 'configure', visualDevicePreference: 'cuda' })).rejects.toThrow();
      await expect(handle(event, { ...request, action: 'choose' })).resolves.toMatchObject({ status: 'arsenal-cache', cacheDirectory: expect.stringContaining('panda-arsenal-cache-') });
      await handle(event, { kind: 'choose' });
      await expect(handle(event, { ...request, action: 'clear' })).resolves.toMatchObject({ status: 'error' });
      expect(confirmClear).toHaveBeenCalledTimes(2);
      const current = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      await expect(handle(event, { kind: 'arsenal-cache', libraryToken: current.libraryToken, action: 'cancel-clear' })).resolves.toMatchObject({ status: 'arsenal-cache', clearPending: false });
    } finally { dispose(); await rm(folder, { recursive: true, force: true }); }
  });

  it('schedules knowledge and per-source results only through native location grants', async () => {
    const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-durable-grant-')));
    const sender = { id: 42 };
    const service = {} as ProjectResourceImportService;
    const storage = await createArsenalStorage(folder);
    const source = path.join(folder, 'source'), target = path.join(folder, 'target');
    await Promise.all([source, target].map(directory => mkdir(directory)));
    const choose = vi.fn().mockResolvedValue(target);
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      projectResourceImportService: service, selectSourceProjectDirectory: vi.fn(),
      arsenalCache: { storage, confirmClear: vi.fn(), chooseDirectory: choose },
      resourceLibrary: {
        library: { list: vi.fn().mockRejectedValue(new ArsenalResultLocationUnavailable()), rememberDirectory: vi.fn().mockResolvedValue(undefined) } as never,
        resources: service, readSnapshot: vi.fn(), chooseDirectory: vi.fn().mockResolvedValue(source),
      },
    });
    try {
      const event = { sender } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      const opened = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      expect(opened).toMatchObject({ status: 'catalog', resultsUnavailable: true, entries: [] });
      const { libraryToken } = opened;
      const request = { kind: 'arsenal-cache', libraryToken };
      await expect(handle(event, { ...request, action: 'choose-knowledge', directory: target })).rejects.toThrow();
      await expect(handle(event, { ...request, action: 'choose-knowledge' })).resolves.toMatchObject({
        status: 'arsenal-cache', knowledgeDirectory: folder, knowledgePending: target, resultDirectory: source,
      });
      expect(choose).toHaveBeenLastCalledWith(expect.anything(), 'knowledge');
      await expect(handle(event, { ...request, action: 'choose-results' })).resolves.toMatchObject({
        status: 'arsenal-cache', knowledgePending: target, resultPending: target,
      });
      expect(choose).toHaveBeenLastCalledWith(expect.anything(), 'results');
      await expect(handle(event, { ...request, action: 'cancel-results' })).resolves.toMatchObject({
        status: 'arsenal-cache', knowledgePending: target, resultPending: undefined,
      });
      expect(choose).toHaveBeenCalledTimes(2);
    } finally { dispose(); await rm(folder, { recursive: true, force: true }); }
  });

  it.each(['initialize', 'recover'] as const)('allows explicit legacy queue %s only with a current picker and native confirmation', async mode => {
    const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-queue-grant-')));
    const sender = { id: 42 };
    const service = {} as ProjectResourceImportService;
    const other = path.join(folder, 'other'); await mkdir(other);
    const storage = await createArsenalStorage(folder);
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const initialize = vi.spyOn(storage, mode === 'initialize' ? 'initializeKnowledgeQueue' : 'recoverKnowledgeQueue').mockResolvedValue(undefined);
    const flag = mode === 'initialize' ? 'knowledgeQueueInitializationAvailable' : 'knowledgeQueueRecoveryAvailable';
    const getStatus = storage.status.bind(storage);
    const status = vi.spyOn(storage, 'status').mockImplementation(root => ({ ...getStatus(root), [flag]: false }));
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      projectResourceImportService: service, selectSourceProjectDirectory: vi.fn(),
      arsenalCache: { storage, confirmClear: vi.fn(), chooseDirectory: vi.fn(), ...(mode === 'initialize' ? { confirmInitializeKnowledgeQueue: confirm } : { confirmRecoverKnowledgeQueue: confirm }) },
      resourceLibrary: {
        library: { list: vi.fn().mockResolvedValue([]), rememberDirectory: vi.fn().mockResolvedValue(undefined) } as never,
        resources: service, readSnapshot: vi.fn(), chooseDirectory: vi.fn().mockResolvedValueOnce(folder).mockResolvedValueOnce(other),
      },
    });
    try {
      const event = { sender } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      const { libraryToken } = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      const request = { kind: 'arsenal-cache', libraryToken, action: mode + '-knowledge-queue' };
      await expect(handle(event, request)).resolves.toMatchObject({ status: 'cancelled' });
      expect(confirm).not.toHaveBeenCalled();
      status.mockImplementation(root => ({ ...getStatus(root), [flag]: true }));
      await expect(handle(event, request)).resolves.toMatchObject({ status: 'cancelled' });
      expect(initialize).not.toHaveBeenCalled();
      await expect(handle(event, request)).resolves.toMatchObject({ status: 'arsenal-cache' });
      expect(initialize).toHaveBeenCalledTimes(1);
      await handle(event, { kind: 'choose' });
      await expect(handle(event, request)).resolves.toMatchObject({ status: 'error' });
      expect(initialize).toHaveBeenCalledTimes(1);
    } finally { dispose(); await rm(folder, { recursive: true, force: true }); }
  });

  it('imports only versioned media inside the current picker grant using the project import path', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'arsenal-grant-'));
    const sender = { id: 42 };
    const service = {} as ProjectResourceImportService;
    const importAssets = vi.fn().mockResolvedValue({ ok: true, status: 'cancelled' });
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      projectResourceImportService: service, selectSourceProjectDirectory: vi.fn(), importAssets,
      resourceLibrary: {
        library: { list: vi.fn().mockResolvedValue([]), rememberDirectory: vi.fn().mockResolvedValue(undefined) } as never,
        resources: service, readSnapshot: vi.fn(), chooseDirectory: vi.fn().mockResolvedValueOnce(folder).mockResolvedValueOnce('/second'),
      },
    });
    try {
      const file = path.join(folder, '镜头.mov');
      await writeFile(file, '0000ftypmedia');
      const sourceVersion = selectedSourceVersion(await lstat(file, { bigint: true }));
      const event = { sender } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      const { libraryToken } = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      const scope = { projectRoot: '/project', projectId: randomUUID(), openInstanceId: 8, baseRevision: 2 };
      const referenceRange = { startMs: 500, endMs: 900 };
      const request = { kind: 'media-import', libraryToken, scope, relativePath: '镜头.mov', sourceVersion, referenceRange };
      await expect(handle(event, { ...request, paths: ['/elsewhere'] })).rejects.toThrow();
      await expect(handle(event, { ...request, relativePath: '../镜头.mov' })).resolves.toMatchObject({ status: 'error' });
      await expect(handle(event, { ...request, sourceVersion: 'stale' })).resolves.toMatchObject({ status: 'error' });
      await expect(handle(event, { ...request, sourceVersion: sourceVersion + ':sha256:' + 'b'.repeat(64) })).resolves.toMatchObject({ status: 'error' });
      expect(importAssets).not.toHaveBeenCalled();
      const verified = sourceVersion + ':sha256:' + hash('sha256', '0000ftypmedia');
      await expect(handle(event, { ...request, sourceVersion: verified })).resolves.toMatchObject({ status: 'media-import' });
      expect(importAssets).toHaveBeenCalledWith(scope.projectRoot, expect.objectContaining({
        paths: [await realpath(file)], referenceRange, expectedRevision: 2,
        expectedSourceVersion: expect.stringContaining(sourceVersion + ':sha256:'),
        session: { projectId: scope.projectId, instanceId: 8 },
      }));
      const frame = path.join(folder, '风车_08.png');
      await writeFile(frame, 'frame');
      const imageSequence = { frames: [{ relativePath: '风车_08.png', number: 8,
        sourceVersion: selectedSourceVersion(await lstat(frame, { bigint: true })) }], fps: 12 };
      const sequence = { kind: 'sequence-import', libraryToken, scope, imageSequence };
      await expect(handle(event, { ...sequence, paths: ['/elsewhere'] })).rejects.toThrow();
      await expect(handle(event, sequence)).resolves.toMatchObject({ status: 'media-import' });
      expect(importAssets).toHaveBeenLastCalledWith(scope.projectRoot, expect.objectContaining({
        name: 'asset.import', paths: [folder], imageSequence, expectedRevision: scope.baseRevision,
        session: { projectId: scope.projectId, instanceId: scope.openInstanceId },
      }));
      const psd = path.join(folder, '行人.psd');
      await writeFile(psd, 'selected psd');
      const choice = { libraryToken, relativePath: '行人.psd',
        sourceVersion: selectedSourceVersion(await lstat(psd, { bigint: true })) };
      await expect(dispose.resolvePsd(sender.id + 1, choice)).rejects.toThrow('目录');
      await expect(dispose.resolvePsd(sender.id, { ...choice, relativePath: '../行人.psd' })).rejects.toThrow();
      await expect(dispose.resolvePsd(sender.id, { ...choice, relativePath: request.relativePath, sourceVersion })).rejects.toThrow();
      await expect(dispose.resolvePsd(sender.id, choice)).resolves.toEqual({
        sourcePath: await realpath(psd), expectedSourceVersion: expect.stringContaining(choice.sourceVersion + ':sha256:'),
      });
      await expect(handle(event, { ...request, ...choice, referenceRange: undefined })).resolves.toMatchObject({ status: 'error' });
      await handle(event, { kind: 'choose' });
      await expect(dispose.resolvePsd(sender.id, choice)).rejects.toThrow('目录');
      await expect(handle(event, request)).resolves.toMatchObject({ status: 'error' });
      await expect(handle(event, { ...request, sourceVersion: verified, videoFrames: { withAudio: true } }))
        .resolves.toMatchObject({ status: 'error' });
      await expect(handle(event, sequence)).resolves.toMatchObject({ status: 'error' });
      expect(importAssets).toHaveBeenCalledTimes(2);
    } finally { dispose(); await rm(folder, { recursive: true, force: true }); }
  });

  it('exports only to a native selection, requires preview before write, and invalidates the plan on directory switch', async () => {
    const sender = { id: 42 };
    const service = {} as ProjectResourceImportService;
    const chooseDirectory = vi.fn().mockResolvedValueOnce('/first').mockResolvedValueOnce('/second').mockResolvedValueOnce('/third');
    const chooseFile = vi.fn().mockResolvedValue('/private/picks.arsenal');
    const transfer = vi.fn().mockResolvedValue({ total: 1, matched: 1, added: 0, existing: 0, missing: 0, changed: 0,
      conflicts: 0, unverified: 0, filters: 0, issues: [], next: null, bytes: 1024, samples: [], detached: 0, damaged: 0, sourceVersion: 'sha256:' + 'a'.repeat(64), destinationVersion: 'b'.repeat(64) });
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      projectResourceImportService: service, selectSourceProjectDirectory: vi.fn(),
      shelfTools: { chooseFile, transfer },
      resourceLibrary: {
        library: { list: vi.fn().mockResolvedValue([]), rememberDirectory: vi.fn().mockResolvedValue(undefined) } as never,
        resources: service, readSnapshot: vi.fn(), chooseDirectory,
      },
    });
    try {
      const event = { sender } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      const { libraryToken } = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      const request = { kind: 'shelf-transfer', libraryToken, mode: 'backup' };
      await expect(handle(event, { ...request, file: '/ungranted' })).rejects.toThrow();
      await expect(handle(event, { ...request, apply: true })).resolves.toMatchObject({ status: 'error' });
      expect(transfer).not.toHaveBeenCalled();
      const response = await handle(event, request) as { plan: string };
      expect(response).toMatchObject({ status: 'shelf-transfer', label: 'picks.arsenal', report: { matched: 1 } });
      expect(JSON.stringify(response)).not.toContain('/private');
      expect(transfer.mock.calls[0]![1]).toMatchObject({ type: 'backup', file: '/private/picks.arsenal' });
      expect(transfer.mock.calls[0]![1].apply).toBeFalsy();
      const confirmed = { ...request, plan: response.plan, apply: true };
      await expect(handle(event, { ...confirmed, mode: 'restore' })).resolves.toMatchObject({ status: 'error' });
      await expect(handle(event, { ...confirmed, includeKnowledge: true })).resolves.toMatchObject({ status: 'error' });
      const selectedId = 'f1000000-0000-4000-8000-000000000002';
      await expect(handle(event, { ...confirmed, ids: [selectedId] })).resolves.toMatchObject({ status: 'error' });
      expect(transfer).toHaveBeenCalledTimes(1);
      const chosen = await handle(event, { ...request, plan: response.plan, ids: [selectedId] }) as { plan: string };
      await expect(handle(event, { ...confirmed, plan: chosen.plan })).resolves.toMatchObject({ status: 'error' });
      await expect(handle(event, { ...confirmed, plan: chosen.plan, ids: [selectedId] })).resolves.toMatchObject({ status: 'shelf-transfer' });
      expect(transfer.mock.calls[2]![1]).toMatchObject({ type: 'backup', apply: true, ids: [selectedId],
        expectedSourceVersion: 'sha256:' + 'a'.repeat(64) });
      expect(chooseFile).toHaveBeenCalledTimes(1);
      await expect(handle(event, confirmed)).resolves.toMatchObject({ status: 'error' });
      const next = await handle(event, { ...request, mode: 'restore' }) as { plan: string };
      const { libraryToken: nextToken } = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      await expect(handle(event, { ...confirmed, mode: 'restore', plan: next.plan })).resolves.toMatchObject({ status: 'error' });
      expect(transfer).toHaveBeenCalledTimes(4);
      const move = { kind: 'shelf-transfer', libraryToken: nextToken, mode: 'relocate' };
      const moved = await handle(event, move) as { plan: string };
      expect(moved).toMatchObject({ status: 'shelf-transfer' });
      const moveApply = { ...move, plan: moved.plan, apply: true };
      transfer.mockRejectedValueOnce(Error('interrupted'));
      await expect(handle(event, moveApply)).resolves.toMatchObject({ status: 'error' });
      expect(transfer.mock.calls[5]![1]).toMatchObject({ type: 'relocate', destination: '/third', apply: true,
        expectedSourceVersion: 'sha256:' + 'a'.repeat(64), expectedDestinationVersion: 'b'.repeat(64) });
      await expect(handle(event, moveApply)).resolves.toMatchObject({ status: 'error' });
      expect(transfer).toHaveBeenCalledTimes(6);
      await expect(handle(event, { ...move, plan: moved.plan })).resolves.toMatchObject({ status: 'shelf-transfer' });
      await expect(handle(event, moveApply)).resolves.toMatchObject({ status: 'shelf-transfer' });
      expect(transfer).toHaveBeenCalledTimes(8);
    } finally { dispose(); }
  });

  it('resumes only an existing local shelf if the remembered drive is offline', async () => {
    const sender = { id: 42 };
    const service = {} as ProjectResourceImportService;
    const read = vi.fn().mockResolvedValueOnce({ kind: 'shelf', items: [], next: null, offline: true })
      .mockRejectedValueOnce(Error('Unknown root'));
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      projectResourceImportService: service, selectSourceProjectDirectory: vi.fn(),
      resourceLibrary: { library: {
        list: vi.fn().mockRejectedValue(Object.assign(Error('No drive'), { code: 'ENOENT' })),
        knownDirectory: vi.fn().mockResolvedValue('/last/snow'),
      } as never, resources: service, readSnapshot: vi.fn(), chooseDirectory: vi.fn() },
      flaSymbols: { read, close: vi.fn() },
    });
    try {
      const event = { sender } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      await expect(handle(event, { kind: 'resume' })).resolves.toMatchObject({
        status: 'catalog', directoryName: 'snow', entries: [], offline: true,
      });
      expect(read).toHaveBeenCalledWith('/last/snow', { kind: 'shelf', action: { type: 'list' } });
      await expect(handle(event, { kind: 'resume' })).resolves.toMatchObject({ status: 'error' });
    } finally { dispose(); }
  });

  it('binds symbol discovery to the granted catalog and discards replies from the prior directory', async () => {
    const sender = { id: 42 };
    const trustedWindow = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
    const service = {} as ProjectResourceImportService;
    const chooseDirectory = vi.fn().mockResolvedValueOnce('/first').mockResolvedValueOnce('/next');
    const page = { kind: 'page' as const, items: [], scanned: 1, skipped: 0, next: null };
    let finish!: (value: typeof page) => void;
    const read = vi.fn(() => new Promise<typeof page>(resolve => { finish = resolve; }));
    const close = vi.fn();
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => trustedWindow, projectResourceImportService: service,
      selectSourceProjectDirectory: vi.fn(),
      resourceLibrary: {
        library: { list: vi.fn().mockResolvedValue([]), rememberDirectory: vi.fn().mockResolvedValue(undefined) } as never,
        resources: service, readSnapshot: vi.fn(), chooseDirectory,
      },
      flaSymbols: { read, close },
    });
    try {
      const event = { sender } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      const { libraryToken } = await handle(event, { kind: 'choose' }) as { libraryToken: string };
      const operation = { kind: 'search', search: '背面' };
      const request = { kind: 'fla-symbols', libraryToken, operation };
      await expect(handle(event, { ...request, operation: { ...operation, root: '/ungranted' } })).rejects.toThrow();
      const pending = handle(event, request);
      expect(read).toHaveBeenCalledWith('/first', operation);
      await handle(event, { kind: 'choose' });
      expect(close).toHaveBeenCalled();
      finish(page);
      await expect(pending).resolves.toMatchObject({ status: 'cancelled' });
      await expect(handle(event, request)).resolves.toMatchObject({ status: 'error' });
      expect(read).toHaveBeenCalledTimes(1);
    } finally { dispose(); }
  });

  it('uses a native directory grant and does not accept raw renderer paths', async () => {
    const trustedWindow = { isDestroyed: () => false, webContents: { id: 42 } } as unknown as BrowserWindow;
    const service = {} as ProjectResourceImportService;
    const browse = vi.fn().mockResolvedValue([]);
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => trustedWindow,
      projectResourceImportService: service,
      selectSourceProjectDirectory: vi.fn(),
      resourceLibrary: {
        library: { list: browse, rememberDirectory: vi.fn().mockResolvedValue(undefined), knownDirectory: vi.fn().mockResolvedValue(null) } as never, resources: service, readSnapshot: vi.fn(),
        chooseDirectory: vi.fn().mockResolvedValue('/native-selected-assets'),
      },
    });
    try {
      const trusted = { sender: { id: 42 } } as unknown as IpcMainInvokeEvent;
      const untrusted = { sender: { id: 999 } } as unknown as IpcMainInvokeEvent;
      const handle = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      await expect(handle(untrusted, { kind: 'choose' })).rejects.toThrow(/untrusted sender/i);
      await expect(handle(trusted, { kind: 'choose', directory: '/renderer-picked' })).rejects.toThrow();
      await expect(handle(trusted, { kind: 'browse', libraryToken: randomUUID() })).resolves.toMatchObject({ status: 'error' });
      expect(browse).not.toHaveBeenCalled();
      const catalog = await handle(trusted, { kind: 'choose' }) as { libraryToken: string };
      await expect(handle(trusted, { kind: 'browse', libraryToken: catalog.libraryToken, filters: { favoriteOnly: true } }))
        .resolves.toMatchObject({ status: 'catalog' });
      expect(browse).toHaveBeenLastCalledWith('/native-selected-assets', { favoriteOnly: true });
    } finally { dispose(); }
  });

  it('discards a saved-frame reply after the native library selection changes', async () => {
    const window = { isDestroyed: () => false, webContents: { id: 42 } } as unknown as BrowserWindow;
    const service = {} as ProjectResourceImportService;
    const choose = vi.fn().mockResolvedValueOnce('/library-one').mockResolvedValueOnce('/library-two');
    let finish!: (result: { museFrame: string }) => void;
    const pending = new Promise<{ museFrame: string }>(resolve => { finish = resolve; });
    const operation = vi.spyOn(libraryOperations, 'runLibraryOperation').mockImplementationOnce(async () => pending);
    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => window, projectResourceImportService: service, selectSourceProjectDirectory: vi.fn(),
      resourceLibrary: { library: { list: vi.fn().mockResolvedValue([]), rememberDirectory: vi.fn().mockResolvedValue(undefined) } as never,
        resources: service, readSnapshot: vi.fn(), chooseDirectory: choose },
    });
    try {
      const event = { sender: { id: 42 } } as unknown as IpcMainInvokeEvent;
      const handler = handlers.get(IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE)!;
      const old = await handler(event, { kind: 'choose' }) as { libraryToken: string };
      const preview = handler(event, { kind: 'muse-open-library-use', libraryToken: old.libraryToken,
        searchId: randomUUID(), rowKey: 'row', useIndex: 0, scope: { project: buildProject(), projectRoot: '/project', openInstanceId: 2, baseRevision: 3 } });
      const current = await handler(event, { kind: 'choose' }) as { libraryToken: string };
      expect(current.libraryToken).not.toBe(old.libraryToken);
      finish({ museFrame: 'data:image/png;base64,AAAA' });
      await expect(preview).resolves.toMatchObject({ status: 'error', message: expect.stringContaining('资源库窗口已变化') });
    } finally { operation.mockRestore(); dispose(); }
  });

  it('rejects untrusted senders and invalid Zod payloads on all channels', async () => {
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: { id: 42 },
    } as unknown as BrowserWindow;

    const fakeService = {
      selectSourceProject: vi.fn(),
      previewImport: vi.fn(),
      importResources: vi.fn(),
    } as unknown as ProjectResourceImportService;

    const dispose = registerProjectResourceImportIpcHandlers({
      getMainWindow: () => fakeWindow,
      projectResourceImportService: fakeService,
      selectSourceProjectDirectory: vi.fn().mockResolvedValue(null),
    });

    try {
      const untrustedEvent = { sender: { id: 999 } } as unknown as IpcMainInvokeEvent;
      const trustedEvent = { sender: { id: 42 } } as unknown as IpcMainInvokeEvent;

      // Untrusted sender must be rejected on choose, preview, and apply
      const chooseHandler = handlers.get(IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_CHOOSE)!;
      const previewHandler = handlers.get(IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_PREVIEW)!;
      const applyHandler = handlers.get(IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_APPLY)!;

      await expect(chooseHandler(untrustedEvent, {})).rejects.toThrow(/untrusted sender/i);
      expect(() => previewHandler(untrustedEvent, {})).toThrow(/untrusted sender/i);
      await expect(applyHandler(untrustedEvent, {})).rejects.toThrow(/untrusted sender/i);
      const visual = handlers.get(IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_VISUAL)!;
      await expect(visual(untrustedEvent, {})).rejects.toThrow(/untrusted sender/i);
      await expect(visual(trustedEvent, { path: '/not-an-authorized-resource' })).rejects.toThrow();
      const appearanceRead = handlers.get(IPC_CHANNELS.EXTERNAL_APPEARANCE_READ)!;
      const appearancePlan = handlers.get(IPC_CHANNELS.EXTERNAL_APPEARANCE_PLAN)!;
      const appearanceApply = handlers.get(IPC_CHANNELS.EXTERNAL_APPEARANCE_APPLY)!;
      await expect(appearanceRead(untrustedEvent, {})).rejects.toThrow(/untrusted sender/i);
      expect(() => appearancePlan(untrustedEvent, {})).toThrow(/untrusted sender/i);
      await expect(appearanceApply(untrustedEvent, {})).rejects.toThrow(/untrusted sender/i);
      await expect(appearanceRead(trustedEvent, {})).rejects.toThrow();
      expect(() => appearancePlan(trustedEvent, {})).toThrow();
      await expect(appearanceApply(trustedEvent, {})).rejects.toThrow();

      // Trusted sender with invalid Zod payload must be rejected
      await expect(
        chooseHandler(trustedEvent, { projectRoot: '' }),
      ).rejects.toThrow();
      expect(() =>
        previewHandler(trustedEvent, {
          projectRoot: 'D:\\target',
          sourceToken: randomUUID(),
          resources: [],
        }),
      ).toThrow();
      await expect(
        applyHandler(trustedEvent, {
          projectRoot: 'D:\\target',
          sourceToken: 'not-a-uuid',
          resources: [],
        }),
      ).rejects.toThrow();
    } finally {
      dispose();
    }

    expect(handlers.size).toBe(0);
  });
});
