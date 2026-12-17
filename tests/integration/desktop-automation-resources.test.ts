import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it } from 'vitest';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { runLibraryOperation } from '../../src/main/ipc/resource-library-access';
import { LocalResourceLibraryService } from '../../src/main/services/LocalResourceLibraryService';
import { CharacterService } from '../../src/domain';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopAutomationResourceSource } from '../../src/main/ipc/desktop-automation-resource-source';
import { AssetImportFileSystemService } from '../../src/main/services/AssetImportFileSystemService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectResourceImportService, ProjectResourceImportServiceError } from '../../src/main/services/ProjectResourceImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopResourceCommand } from '../../src/renderer/shell/desktopAutomationResources';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { ProjectResourceImportApplyResponseSchema, ProjectResourceImportChooseResponseSchema } from '../../src/shared/project-resource-import-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const exec = promisify(execFile);

it('imports cross-project assets through the real CLI and preserves distinct failure and recovery receipts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-animator-resources-'));
  const projectService = new ProjectService();
  const source = await projectService.createAt(directory, '来源 素材', { name: '来源 素材' });
  const target = await projectService.createAt(directory, '目标 素材', { name: '目标 素材' });
  const local = new AssetImportService({ projectService, getCurrentProjectSnapshot: () => ({ project: source.project, revision: 0 }) });
  const imported = await local.importCandidates({ projectRoot: source.projectRoot, baseRevision: 0, project: source.project, candidates: [
    { sourcePath: path.resolve('tests/fixtures/assets/熊猫 图片.png'), declaredMimeType: 'image/png' },
    { sourcePath: path.resolve('tests/fixtures/assets/另一张 图片.png'), declaredMimeType: 'image/png' },
  ] });
  expect(imported.project.assets).toHaveLength(2);
  const [image] = imported.project.assets;
  const prepared = new CharacterService().create({ ...imported.project, assets: imported.project.assets.map(asset =>
    asset.kind === 'image' ? { ...asset, usage: 'prop' as const } : asset) }, {
    name: '跨工程角色', expressions: [{ name: '默认', assetId: image!.id }],
  });
  await projectService.save(source.projectRoot, prepared, 2);
  const sourceBytes = await readFile(source.projectFilePath);
  const read = (root: string) => {
    const snapshot = store.getSnapshot();
    return snapshot?.projectRoot === root ? { ...snapshot, openInstanceId: store.getProjectInstanceId() } : null;
  };
  let fault: 'none' | 'rollback' | 'lost-receipt' = 'none';
  const fileSystem = new AssetImportFileSystemService({
    beforeFinalize: () => { if (fault === 'rollback') throw new Error('injected finalization error'); },
    beforeCopyCleanupRemove: () => { if (fault === 'rollback') throw new Error('injected cleanup error'); },
  });
  const service = new ProjectResourceImportService({ projectService, getCurrentProjectSnapshot: read, fileSystem });
  store.open(target.projectRoot, target.project);
  const handlers = new Map<string, (event: unknown, value: unknown) => unknown>();
  const ipc = Object.assign(new EventEmitter(), {
    handle: (channel: string, handler: (event: unknown, value: unknown) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  });
  const senderFrame = { routingId: 55 };
  const sender = { id: 13, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const cmd = request.command;
      if (cmd.name === 'query') {
        const queried = executeDesktopAutomation(request, () => false);
        const result = queried.ok ? { ok: true, data: { ...queried.data, desktopAvailability: {
          hasProject: true, dirty: Boolean(store.getSnapshot()?.dirty), paused: false, busy: false,
          navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
        } } } : queried;
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
        return;
      }
      if (cmd.name !== 'resource.source' && cmd.name !== 'resource.preview' && cmd.name !== 'resource.apply') throw new Error('Unexpected command');
      void executeDesktopResourceCommand(request, cmd, {
        selectResourceSource: async value => ProjectResourceImportChooseResponseSchema.parse(
          await handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT)!({ sender, senderFrame }, value)),
      }, {
        preview: async input => service.previewImport(input),
        apply: async input => {
          try {
            const receipt = await service.importResources(input);
            if (fault === 'lost-receipt') throw new Error('receipt lost after the actual save');
            return ProjectResourceImportApplyResponseSchema.parse({ ok: true, status: 'completed', ...receipt });
          } catch (error) {
            if (!(error instanceof ProjectResourceImportServiceError)) throw error;
            return ProjectResourceImportApplyResponseSchema.parse({ ok: false, error: {
              projectRoot: error.projectRoot, code: error.code, message: error.message,
              ...(error.residualPaths.length ? { residualPaths: error.residualPaths } : {}),
            } });
          }
        },
      }, async () => undefined, () => true).then(result => {
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      });
    },
  };
  const cli = path.resolve('scripts/panda-live.cjs');
  const library = new LocalResourceLibraryService(projectService);
  const folder = path.join(directory, 'library');
  await mkdir(folder);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli, appVersion: '0.1.0',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    selectResourceSource: createDesktopAutomationResourceSource(service, read),
    resourceLibrary: async (root, command) => {
      const tracked = read(root)!;
      return { ok: true, data: await runLibraryOperation({ library, resources: service, readSnapshot: read },
        command.libraryDirectory, command.operation, {
          projectRoot: tracked.projectRoot, project: tracked.project, baseRevision: tracked.revision, openInstanceId: command.session.instanceId,
        }) };
    },
  });
  try {
    const name = (await readdir(directory)).find(file => file.startsWith('desktop-automation-'))!;
    const file = path.join(directory, name);
    const info = JSON.parse((await exec(process.execPath, [cli, '--session-file', file, 'session.info'])).stdout);
    const session = { sessionId: info.data.sessionId, projectId: target.project.id, instanceId: store.getProjectInstanceId() };
    const run = async (command: string, params: Record<string, unknown>) => JSON.parse((await exec(process.execPath,
      [cli, '--session-file', file, command, JSON.stringify({ session, ...params })])).stdout);
    const publication = await library.publishCharacter({
      libraryDirectory: folder, sourceProjectRoot: source.projectRoot, characterId: prepared.characters[0]!.id,
    });
    expect(await run('resource.library', { libraryDirectory: folder, operation: { kind: 'browse' }, expectedRevision: 0 }))
      .toMatchObject({ ok: true, data: { entries: [{ id: publication.entry.id }] } });
    const librarySource = await run('resource.library', {
      libraryDirectory: folder, operation: { kind: 'select', entryId: publication.entry.id }, expectedRevision: 0,
    });
    expect(librarySource).toMatchObject({ ok: true, data: { selection: {
      ok: true, status: 'selected', items: expect.arrayContaining([expect.objectContaining({ kind: 'character', id: publication.entry.definitionId })]),
    } } });
    expect(await run('resource.preview', { sourceToken: librarySource.data.selection.sourceToken,
      resources: [{ kind: 'character', id: publication.entry.definitionId }], expectedRevision: 0 }))
      .toMatchObject({ ok: true, data: { changed: false, newFileCount: 1 } });
    expect(store.getSnapshot()?.revision).toBe(0);
    const chosen = await run('resource.source', { sourceRoot: source.projectRoot, expectedRevision: 0 });
    expect(chosen).toMatchObject({ ok: true, data: { sourceProjectName: '来源 素材', changed: false, items: [{ kind: 'character', dependencyAssetCount: 1 }, { kind: 'image' }, { kind: 'image' }] } });
    const [first, , next] = chosen.data.items as { kind: 'character' | 'image'; id: string }[];
    const select = { sourceToken: chosen.data.sourceToken, resources: [{ kind: first!.kind, id: first!.id }] };
    const preview = await run('resource.preview', { ...select, expectedRevision: 0 });
    expect(preview).toMatchObject({ ok: true, data: { changed: false, newFileCount: 1 } });
    expect(store.getSnapshot()?.project.assets).toHaveLength(0);
    const applied = await run('resource.apply', { ...select, expectedRevision: 0 });
    expect(applied).toMatchObject({ ok: true, data: { changed: true, importedAssetIds: [expect.any(String)], importedCharacterIds: [expect.any(String)], continuation: { sourceToken: expect.any(String) } } });
    expect(applied.data.continuation.sourceToken).not.toBe(select.sourceToken);
    expect((await projectService.open(target.projectRoot)).project.assets.map(a => a.id)).toEqual(applied.data.importedAssetIds);
    expect(store.getSnapshot()?.revision).toBe(applied.data.revision);
    expect(store.getSnapshot()?.project.characters.map(c => c.id)).toEqual(applied.data.importedCharacterIds);
    await expect(run('resource.preview', { ...select, expectedRevision: applied.data.revision })).rejects.toMatchObject({ code: 1 });
    const targetRevision = applied.data.revision;
    const secondSelection = { resources: [{ kind: next!.kind, id: next!.id }], expectedRevision: targetRevision };
    const continued = { ...secondSelection, sourceToken: applied.data.continuation.sourceToken };
    expect(await run('resource.preview', continued)).toMatchObject({ ok: true, data: { newFileCount: 1 } });

    const failedApply = (params: Record<string, unknown>) => run('resource.apply', params).then(
      () => { throw new Error('Expected the CLI to exit with failure'); },
      (error: { code: number; stdout: string }) => {
        expect(error.code).toBe(1);
        return JSON.parse(error.stdout);
      },
    );
    // A rejected formal selection is not ambiguous and adds no recovery fields.
    const ordinary = await failedApply({ ...secondSelection, sourceToken: select.sourceToken });
    expect(ordinary).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(ordinary).not.toHaveProperty('recovery');
    expect(ordinary).not.toHaveProperty('outcomeUnknown');

    fault = 'rollback';
    const rolledBack = await failedApply(continued);
    expect(rolledBack).toMatchObject({ ok: false, code: 'COMMAND_FAILED', recovery: { reason: 'rollback',
      residualPaths: [expect.any(String)] } });
    expect(rolledBack).not.toHaveProperty('outcomeUnknown');
    const [residue] = rolledBack.recovery.residualPaths as string[];
    expect(path.basename(residue!)).toMatch(/^\.asset-import\./u);
    expect((await readFile(residue!)).byteLength).toBeGreaterThan(0);
    expect(store.getSnapshot()?.revision).toBe(targetRevision);
    expect((await projectService.open(target.projectRoot)).project.assets).toHaveLength(1);

    // The dirty rollback quarantines this open instance, including newly selected
    // requests. Deliberately lose a response if any write slips past the guard.
    const blockedSource = await run('resource.source', { sourceRoot: source.projectRoot, expectedRevision: targetRevision });
    fault = 'lost-receipt';
    const blocked = await failedApply({ ...secondSelection, sourceToken: blockedSource.data.sourceToken });
    expect(blocked).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('重开') });
    expect(blocked).not.toHaveProperty('outcomeUnknown');
    const reopened = await projectService.openReadOnly(target.projectRoot);
    expect(reopened.project.assets).toHaveLength(1);
    store.open(target.projectRoot, reopened.project);
    session.instanceId = store.getProjectInstanceId();
    const reopenedRevision = store.getSnapshot()!.revision;

    // A separately validated request in the reopened session actually lands
    // on disk. Dropping its response must produce the distinct unknown receipt.
    const refreshed = await run('resource.source', { sourceRoot: source.projectRoot, expectedRevision: reopenedRevision });
    const unknown = await failedApply({ ...secondSelection, expectedRevision: reopenedRevision, sourceToken: refreshed.data.sourceToken });
    expect(unknown).toMatchObject({ ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true, recovery: { reason: 'unknown' } });
    expect(unknown.recovery).not.toHaveProperty('residualPaths');
    expect(store.getSnapshot()?.revision).toBe(reopenedRevision);
    expect((await projectService.open(target.projectRoot)).project.assets).toHaveLength(2);
    expect((await readFile(residue!)).byteLength).toBeGreaterThan(0);
    expect(await readFile(source.projectFilePath)).toEqual(sourceBytes);
  } finally {
    close();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
