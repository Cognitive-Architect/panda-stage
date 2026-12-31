import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { randomUUID } from 'node:crypto';
import { rememberDesktopProductionMediaReceipt, readDesktopProductionMediaReceipt } from '../../src/renderer/shell/desktopAutomationMediaReceipt';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAssetImport } from '../../src/renderer/shell/desktopAutomationAssetImport';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { AssetImportResponseSchema } from '../../src/shared/asset-import-api';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const exec = promisify(execFile);

it('imports real local assets once by authenticated CLI, returns item outcomes and refreshes the same editor Project', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-animator-assets-'));
  const projectService = new ProjectService();
  const document = await projectService.createAt(directory, '真实素材', { name: '真实素材' });
  store.open(document.projectRoot, document.project);
  const readSnapshot = (root: string) => {
    const current = store.getSnapshot();
    return current?.projectRoot === root ? { ...current, openInstanceId: store.getProjectInstanceId() } : null;
  };
  const importer = new AssetImportService({ projectService, getCurrentProjectSnapshot: readSnapshot });
  const importAssets = vi.fn(createDesktopAutomationAssetImporter(importer, readSnapshot));
  const handlers = new Map<string, (event: unknown, value: unknown) => unknown>();
  const ipc = Object.assign(new EventEmitter(), {
    handle: (channel: string, handler: (event: unknown, value: unknown) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  });
  const senderFrame = { routingId: 34 };
  let claimedGrant = false;
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name !== 'asset.import') throw new Error('Unexpected command');
      const importHandler = handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT)!;
      const grant = async (value: unknown) => AssetImportResponseSchema.parse(await importHandler({ sender, senderFrame }, value));
      void executeDesktopAssetImport(request, request.command, {
        importAssets: async value => {
          const result = await grant(value);
          await expect(grant(value)).rejects.toThrow('No active desktop asset import request');
          claimedGrant = true;
          return result;
        },
      }, async () => undefined, () => true).then(result => {
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      });
    },
  };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli,
    appVersion: '0.1.0', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    importAssets });
  try {
    const [name] = (await readdir(directory)).filter(file => file.startsWith('desktop-automation-'));
    const file = path.join(directory, name!);
    const info = JSON.parse((await exec(process.execPath, [cli, '--session-file', file, 'session.info'])).stdout);
    const session = { sessionId: info.data.sessionId, projectId: document.project.id, instanceId: store.getProjectInstanceId() };
    const image = path.resolve('tests/fixtures/assets/熊猫 图片.png');
    const sound = path.resolve('tests/fixtures/assets/熊猫 声音.wav');
    const other = path.join(directory, 'private-source', path.basename(image));
    await mkdir(path.dirname(other));
    await copyFile('tests/fixtures/assets/另一张 图片.png', other);
    const rejected = path.resolve('tests/fixtures/assets/不支持 素材.txt');
    const run = (paths: string[], expectedRevision: number) =>
      exec(process.execPath, [cli, '--session-file', file, 'asset.import', JSON.stringify({ session, expectedRevision, paths })]);
    // Partial success keeps known-good files and exits nonzero for machine callers.
    const result = await run([image, sound, image, rejected, other, path.join(directory, 'missing.png')], 0).then(
      () => { throw new Error('Mixed import should use a nonzero exit code'); },
      (error: { code: number; stdout: string }) => { expect(error.code).toBe(1); return JSON.parse(error.stdout); },
    );
    expect(result).toMatchObject({ ok: true, data: { changed: true, editorSynced: true, revision: 1, allSucceeded: false, results: [
      { inputIndex: 0, sourceId: expect.any(String), status: 'imported', reused: false, assetKind: 'image', assetId: expect.any(String), editorSynced: true },
      { inputIndex: 1, status: 'imported', reused: false, assetKind: 'audio', assetId: expect.any(String), editorSynced: true },
      { inputIndex: 2, status: 'duplicate', reused: true, assetKind: 'image', assetId: expect.any(String), duplicateOfAssetId: expect.any(String), editorSynced: true },
      { inputIndex: 3, status: 'rejected', assetId: null, assetKind: null, editorSynced: null },
      { inputIndex: 4, status: 'imported', assetKind: 'image', assetId: expect.any(String), editorSynced: true },
      { inputIndex: 5, status: 'rejected', assetId: null, assetKind: null, editorSynced: null },
    ] } });
    expect(result.data.results[2].assetId).toBe(result.data.results[0].assetId);
    expect(result.data.results[2].duplicateOfAssetId).toBe(result.data.results[0].assetId);
    expect(result.data.results[2].sourceId).toBe(result.data.results[0].sourceId);
    expect(result.data.results[4].sourceName).toBe(result.data.results[0].sourceName);
    expect(result.data.results[4].sourceId).not.toBe(result.data.results[0].sourceId);
    expect(result.data.results[4].assetId).not.toBe(result.data.results[0].assetId);
    expect(JSON.stringify(result)).not.toContain(directory);
    expect(importAssets).toHaveBeenCalledTimes(1);
    expect(claimedGrant).toBe(true);
    expect(store.getSnapshot()?.project.assets.map(asset => asset.kind)).toEqual(['image', 'audio', 'image']);
    expect((await projectService.open(document.projectRoot)).project.assets).toEqual(store.getSnapshot()?.project.assets);
    await expect(run([image], 0)).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(importAssets).toHaveBeenCalledTimes(1);
    const duplicate = JSON.parse((await run([image], 1)).stdout);
    expect(duplicate).toMatchObject({ ok: true, data: { changed: false, revision: 1, allSucceeded: true,
      results: [{ inputIndex: 0, status: 'duplicate', reused: true, assetId: result.data.results[0].assetId,
        duplicateOfAssetId: result.data.results[0].assetId, assetKind: 'image', editorSynced: true }] } });
    const frames = [sound, other].map((source, index) => ({ id: 'repeat-' + index, timings: true,
      command: { name: 'asset.import', session, expectedRevision: 1, paths: [source] } }));
    const lines = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [cli, '--session-file', file, 'stream'], (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
    });
    const receipts = lines.trim().split('\n').map(line => JSON.parse(line));
    expect(receipts).toMatchObject([
      { id: 'repeat-0', result: { ok: true, data: { changed: false, results: [
        { inputIndex: 0, assetKind: 'audio', assetId: result.data.results[1].assetId, status: 'duplicate', editorSynced: true },
      ] } } },
      { id: 'repeat-1', timing: { reusedConnection: true }, result: { ok: true, data: { changed: false, results: [
        { inputIndex: 0, assetKind: 'image', assetId: result.data.results[4].assetId, status: 'duplicate', editorSynced: true },
      ] } } },
    ]);
    expect((await projectService.open(document.projectRoot)).project.assets).toHaveLength(3);
  } finally {
    close();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports the saved identity but not editor synchronization after an editor switch', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-import-editor-switch-'));
  const projectService = new ProjectService();
  try {
    const first = await projectService.createAt(directory, 'First', { name: 'First' });
    const second = await projectService.createAt(directory, 'Second', { name: 'Second' });
    store.open(first.projectRoot, first.project);
    const readSnapshot = () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() });
    const importer = createDesktopAutomationAssetImporter(
      new AssetImportService({ projectService, getCurrentProjectSnapshot: readSnapshot }), readSnapshot);
    const sessionId = randomUUID();
    const instanceId = store.getProjectInstanceId();
    if (instanceId === null) throw new Error('The opened Project has no editor instance.');
    const command = { name: 'asset.import' as const,
      session: { sessionId, projectId: first.project.id, instanceId },
      expectedRevision: 0, paths: [path.resolve('tests/fixtures/assets/熊猫 图片.png')] };
    const request = { requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: '0.1.0', command };
    const result = await executeDesktopAssetImport(request, command, {
      importAssets: async () => {
        const saved = await importer(first.projectRoot, command);
        store.open(second.projectRoot, second.project);
        return saved;
      },
    }, async () => undefined, () => true);
    const asset = (await projectService.openReadOnly(first.projectRoot)).project.assets[0]!;
    expect(result).toMatchObject({ ok: true, data: { changed: true, savedRevision: 1, revision: null,
      editorSynced: false, allSucceeded: false, results: [
        { inputIndex: 0, assetId: asset.id, assetKind: 'image', status: 'imported', editorSynced: false },
      ] } });
    expect(store.getSnapshot()!.project).toEqual(second.project);
  } finally { store.clear(); await rm(directory, { recursive: true, force: true }); }
});

it('settles the original recorded media import after the strict editor acknowledgement was lost', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-media-settlement-'));
  const projectService = new ProjectService();
  const doc = await projectService.createAt(directory, '真实素材', { name: '真实素材' });
  store.open(doc.projectRoot, doc.project);
  const snapshot = (root: string) => {
    const current = store.getSnapshot();
    return current?.projectRoot === root ? { ...current, openInstanceId: store.getProjectInstanceId() } : null;
  };
  const importAssets = vi.fn(createDesktopAutomationAssetImporter(
    new AssetImportService({ projectService, getCurrentProjectSnapshot: snapshot }), snapshot));
  const handlers = new Map<string, (event: unknown, value: unknown) => unknown>();
  const ipc = Object.assign(new EventEmitter(), {
    handle: (channel: string, handler: (event: unknown, value: unknown) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  });
  const senderFrame = { routingId: 19 };
  const sender = { id: 22, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const reply = (result: import('../../src/shared/desktop-automation-api').DesktopAutomationResult) =>
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    if (request.command.name === 'production.reconcile') {
      reply(readDesktopProductionMediaReceipt(request) ?? { ok: true, data: {} }); return;
    }
    if (request.command.name === 'asset.import') {
      const handler = handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT)!;
      void executeDesktopAssetImport(request, request.command, {
        importAssets: async input => AssetImportResponseSchema.parse(await handler({ sender, senderFrame }, input)),
      }, async () => undefined, () => true).then(result => {
        rememberDesktopProductionMediaReceipt(request, result);
        reply({ ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'Original editor response lost.' });
      });
      return;
    }
    reply({ ok: true, data: { session: { sessionId: request.sessionId, projectId: doc.project.id, instanceId: store.getProjectInstanceId() },
      project: { root: doc.projectRoot }, revision: store.getSnapshot()?.revision,
      desktopAvailability: { hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true } } });
  } };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli,
    appVersion: '0.1.0', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow, importAssets });
  try {
    const descriptor = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, descriptor));
    const session = { sessionId: (await run('session.info', {})).data.sessionId, projectId: doc.project.id, instanceId: store.getProjectInstanceId() };
    const generation = (await run('production.archive', { session })).data.generation;
    const receipt = { session, operationId: randomUUID(), generation };
    const unit = { id: 'picture', importMedia: { path: path.resolve('tests/fixtures/assets/熊猫 图片.png') } };
    const args = { ...receipt, expectedRevision: 0, script: { units: [unit] } };
    await run('production.submit', args);
    await vi.waitFor(async () => expect(await run('production.status', receipt)).toMatchObject({
      data: { status: 'unknown', recoveryTarget: { unitId: 'picture', kind: 'asset.import', revision: 0 } },
    }));
    const recovered = await run('production.reconcile', receipt);
    const saved = (await projectService.openReadOnly(doc.projectRoot)).project;
    expect(recovered).toMatchObject({ data: { status: 'completed', steps: [{ status: 'succeeded', revision: 1,
      importedMedia: { assetId: saved.assets[0]!.id, kind: 'image' } }] } });
    expect(await run('production.reconcile', receipt)).toEqual(recovered);
    expect(await run('production.submit', args)).toEqual(recovered);
    expect(importAssets).toHaveBeenCalledTimes(1);
    expect(saved.assets).toHaveLength(1);
    expect(store.history.getSnapshot().undoCount).toBe(1);
    expect(await run('production.archive', { session, expectedGeneration: generation })).toMatchObject({ data: { archivedCount: 1 } });
  } finally { close(); store.clear(); await rm(directory, { recursive: true, force: true }); }
});

it('rolls back the staged file when the same Project is reopened at the same revision before save', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-animator-stale-assets-'));
  try {
    const projectService = new ProjectService();
    const doc = await projectService.createAt(directory, '素材回滚', { name: '素材回滚' });
    let openInstanceId = 1;
    const readSnapshot = () => ({ projectRoot: doc.projectRoot, project: doc.project, revision: 0, openInstanceId });
    const importer = new AssetImportService({ projectService, getCurrentProjectSnapshot: readSnapshot,
      faults: { beforeProjectBuild: () => { openInstanceId = 2; } } });
    const run = createDesktopAutomationAssetImporter(importer, readSnapshot);
    const result = await run(doc.projectRoot, { name: 'asset.import',
      session: { sessionId: doc.project.id, projectId: doc.project.id, instanceId: 1 },
      expectedRevision: 0, paths: [path.resolve('tests/fixtures/assets/熊猫 图片.png')] });
    expect(result).toMatchObject({ ok: false, error: { code: 'ASSET_IMPORT_STALE_REVISION' } });
    expect((await projectService.open(doc.projectRoot)).project.assets).toHaveLength(0);
    expect(await readdir(path.join(doc.projectRoot, 'assets'))).toHaveLength(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('refuses a casting file substituted after selection and imports only after reselection', async () => {
  const { copyFile, realpath } = await import('node:fs/promises');
  const { previewDesktopLibrary, searchDesktopLibrary } = await import('../../src/main/ipc/desktop-automation-library');
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-casting-selection-'));
  try {
    const root = await realpath(directory);
    const file = path.join(root, '演员.png');
    const signal = new AbortController().signal;
    await copyFile('tests/fixtures/assets/熊猫 图片.png', file);
    const projects = new ProjectService();
    const doc = await projects.createAt(root, '角色', { name: '角色' });
    const readSnapshot = () => ({ projectRoot: doc.projectRoot, project: doc.project, revision: 0, openInstanceId: 1 });
    const run = createDesktopAutomationAssetImporter(new AssetImportService({
      projectService: projects, getCurrentProjectSnapshot: readSnapshot,
    }), readSnapshot);
    const select = async () => {
      const found = await searchDesktopLibrary({ name: 'library.search', roots: [root], search: '演员' }, signal);
      expect(found).toMatchObject({ ok: true, data: { candidates: [{ relativePath: '演员.png' }] } });
      if (!found.ok) throw new Error(found.message);
      const [candidate] = found.data.candidates as Array<{ relativePath: string; sourceVersion: string }>;
      const selected = await previewDesktopLibrary({ name: 'library.preview', mode: 'select', candidates: [
        { root, relativePath: candidate!.relativePath, expectedSource: candidate!.sourceVersion },
      ] }, undefined, signal);
      expect(selected).toMatchObject({ ok: true, data: { results: [{ status: 'selected' }] } });
      if (!selected.ok) throw new Error(selected.message);
      return (selected.data.results as Array<{ nextCommand: {
        params: { paths: string[]; expectedSourceVersion: string };
      } }>)[0]!.nextCommand.params;
    };
    const orig = await select();
    await copyFile('tests/fixtures/assets/另一张 图片.png', file);
    const command = { name: 'asset.import' as const, expectedRevision: 0,
      session: { sessionId: doc.project.id, projectId: doc.project.id, instanceId: 1 } };
    expect(await run(doc.projectRoot, { ...command, ...orig })).toMatchObject({ ok: true, projectChanged: false,
      results: [{ status: 'failed', code: 'ASSET_IMPORT_SOURCE_CHANGED' }] });
    expect((await projects.openReadOnly(doc.projectRoot)).project.assets).toEqual([]);
    expect(await readdir(path.join(doc.projectRoot, 'assets'))).toEqual([]);
    const [current] = (await searchDesktopLibrary({ name: 'library.search', roots: [root], search: '演员' }, signal)
      .then(result => {
        if (!result.ok) throw new Error(result.message);
        return result.data.candidates as Array<{ sourceVersion: string }>;
      }));
    const approvedDigest = orig.expectedSourceVersion.split(':sha256:')[1];
    expect(approvedDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(await run(doc.projectRoot, { ...command, ...orig,
      expectedSourceVersion: current!.sourceVersion + ':sha256:' + approvedDigest,
    })).toMatchObject({ ok: true, projectChanged: false,
      results: [{ status: 'failed', code: 'ASSET_IMPORT_SOURCE_CHANGED' }] });
    expect(await readdir(path.join(doc.projectRoot, 'assets'))).toEqual([]);

    const { HashService } = await import('../../src/main/services/HashService');
    const hashes = new HashService();
    const hashFile = hashes.hashFile.bind(hashes);
    vi.spyOn(hashes, 'hashFile').mockImplementation(async (...args) => {
      const captured = await hashFile(...args);
      if (args[2]) await copyFile('tests/fixtures/assets/熊猫 图片.png', file);
      return captured;
    });
    const race = createDesktopAutomationAssetImporter(new AssetImportService({
      projectService: projects, getCurrentProjectSnapshot: readSnapshot, hashService: hashes,
    }), readSnapshot);
    expect(await race(doc.projectRoot, { ...command, ...(await select()) })).toMatchObject({ ok: true,
      projectChanged: false, results: [{ status: 'failed', code: 'ASSET_IMPORT_SOURCE_CHANGED' }] });
    expect(await readdir(path.join(doc.projectRoot, 'assets'))).toEqual([]);
    expect(await run(doc.projectRoot, { ...command, ...(await select()) })).toMatchObject({ ok: true, projectChanged: true,
      results: [{ status: 'imported' }] });
    expect((await projects.openReadOnly(doc.projectRoot)).project.assets).toHaveLength(1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
