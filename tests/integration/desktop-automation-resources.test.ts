import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it } from 'vitest';
import { CharacterService } from '../../src/domain';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopAutomationResourceSource } from '../../src/main/ipc/desktop-automation-resource-source';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectResourceImportService } from '../../src/main/services/ProjectResourceImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopResourceCommand } from '../../src/renderer/shell/desktopAutomationResources';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { ProjectResourceImportChooseResponseSchema } from '../../src/shared/project-resource-import-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const exec = promisify(execFile);

it('selects, previews and imports cross-project assets without a dialog or source write; rotates the source token', async () => {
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
  const service = new ProjectResourceImportService({ projectService, getCurrentProjectSnapshot: read });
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
      if (cmd.name !== 'resource.source' && cmd.name !== 'resource.preview' && cmd.name !== 'resource.apply') throw new Error('Unexpected command');
      void executeDesktopResourceCommand(request, cmd, {
        selectResourceSource: async value => ProjectResourceImportChooseResponseSchema.parse(
          await handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT)!({ sender, senderFrame }, value)),
      }, {
        preview: async input => service.previewImport(input),
        apply: async input => ({ ok: true, status: 'completed', ...await service.importResources(input) }),
      }, async () => undefined, () => true).then(result => {
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      });
    },
  };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli, appVersion: '0.1.0',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    selectResourceSource: createDesktopAutomationResourceSource(service, read) });
  try {
    const name = (await readdir(directory)).find(file => file.startsWith('desktop-automation-'))!;
    const file = path.join(directory, name);
    const info = JSON.parse((await exec(process.execPath, [cli, '--session-file', file, 'session.info'])).stdout);
    const session = { sessionId: info.data.sessionId, projectId: target.project.id, instanceId: store.getProjectInstanceId() };
    const run = async (command: string, params: Record<string, unknown>) => JSON.parse((await exec(process.execPath,
      [cli, '--session-file', file, command, JSON.stringify({ session, ...params })])).stdout);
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
    const continued = await run('resource.preview', { sourceToken: applied.data.continuation.sourceToken,
      resources: [{ kind: next!.kind, id: next!.id }], expectedRevision: applied.data.revision });
    expect(continued).toMatchObject({ ok: true, data: { newFileCount: 1 } });
    expect(await readFile(source.projectFilePath)).toEqual(sourceBytes);
  } finally {
    close();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
