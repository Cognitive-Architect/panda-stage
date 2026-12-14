import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFlaInspectionJobs } from '../../src/main/ipc/desktop-automation-fla';
import { registerFlaImportIpcHandlers } from '../../src/main/ipc/register-fla-import-ipc-handlers';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { FlaAssetCommitService } from '../../src/main/services/FlaAssetCommitService';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import { FlaSoundService } from '../../src/main/services/FlaSoundService';
import { ProjectService } from '../../src/main/services/ProjectService';
import type { FlaParserWindowManager } from '../../src/main/windows/fla-parser-window-manager';
import { executeDesktopFlaSound } from '../../src/renderer/shell/desktopAutomationFlaRaster';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { FLA_PARSER_COMMIT, FLA_PARSER_ENTRYPOINT, FLA_PARSER_PACKAGE, type FlaInspectionIR, type FlaWorkerStartRequest } from '../../src/shared/fla-import-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { flaInvoke } from '../../src/shared/ipc/invoke/fla';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, value: unknown) => unknown>());
vi.mock('electron', async () => {
  const { EventEmitter: Events } = await import('node:events');
  return { BrowserWindow: class {}, ipcMain: Object.assign(new Events(), {
    handle: (channel: string, handler: (event: unknown, value: unknown) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  }) };
});
const exec = promisify(execFile);

it('commits only a sound from a live FLA catalog via CLI, decodes through the existing import and safely reuses duplicates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cli-fla-sound-'));
  const projectService = new ProjectService();
  const rawPcm = Buffer.alloc(8820);
  rawPcm.writeInt16LE(1234, 0);
  const archive = new JSZip();
  archive.file('DOMDocument.xml', '<DOMDocument/>');
  archive.file('bin/声效.dat', rawPcm);
  const archiveBytes = await archive.generateAsync({ type: 'nodebuffer' });
  const file = path.join(dir, '音效 样本.fla');
  await writeFile(file, archiveBytes);
  const inspect = vi.fn(async ({ source }: FlaWorkerStartRequest): Promise<FlaInspectionIR> => ({
    source: { format: 'fla', basename: source.basename, byteLength: source.byteLength, sha256: source.sha256,
      parser: { package: FLA_PARSER_PACKAGE, entrypoint: FLA_PARSER_ENTRYPOINT, commit: FLA_PARSER_COMMIT } },
    document: { width: 100, height: 100, frameRate: 24, backgroundColor: '#fff' },
    media: [], sounds: [
      { id: 'embedded', name: '声效.wav', href: '声效.wav', dataHref: '声效.dat', format: '44kHz 16bit Mono', sampleCount: 4410 },
      { id: 'missing', name: '目录里有.wav', href: '缺失.wav' },
    ],
    timelines: [], compatibility: [], summary: { placedInstanceCount: 0, libraryOnlyMediaCount: 0 },
  }));
  const fla = new FlaImportService({ inspect, cancel: vi.fn() } as unknown as FlaParserWindowManager);
  const target = await projectService.createAt(dir, '声音目标', { name: '声音目标' });
  store.open(target.projectRoot, target.project);
  const readSnapshot = () => store.getSnapshot();
  const importAssets = new AssetImportService({ projectService, getCurrentProjectSnapshot: readSnapshot });
  const probe = vi.fn(async (filePath: string) => {
    const wav = await readFile(filePath);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(44100);
    expect(wav.subarray(44)).toEqual(rawPcm);
    return { codecName: 'pcm_s16le', durationSeconds: 0.1, sampleRate: 44100, channels: 1, raw: {} };
  });
  const sound = new FlaSoundService((sessionId, soundId) => fla.getSoundSource(sessionId, soundId), probe, importAssets);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 55 };
  const sender = { id: 13, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name !== 'fla.sound.import') throw new Error('Unexpected command');
      void executeDesktopFlaSound(request, request.command, {
        importSound: async value => flaInvoke.importSound.response.parse(
          await handlers.get(flaInvoke.importSound.channel)!({ sender, senderFrame }, value),
        ),
      }, async () => undefined, () => true).then(result => {
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      });
    },
  };
  const getWindow = () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow;
  const dispose = registerFlaImportIpcHandlers({ getMainWindow: getWindow, flaImportService: fla, flaSoundService: sound,
    flaAssetCommitService: new FlaAssetCommitService({ projectService, getSession: id => fla.getSession(id),
      getCurrentProjectSnapshot: readSnapshot }), selectFlaSource: async () => null });
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow,
    userData: dir, cliFile: cli, appVersion: '0.1.0', flaInspection: createDesktopFlaInspectionJobs(fla) });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (name: string, params: Record<string, unknown>, fail = false) => {
      const args = [cli, '--session-file', path.join(dir, descriptor), name, JSON.stringify(params)];
      if (!fail) return JSON.parse((await exec(process.execPath, args)).stdout);
      return exec(process.execPath, args).then(() => { throw new Error('Expected CLI failure'); },
        (error: { code: number; stdout: string }) => {
          expect(error.code).toBe(1);
          return JSON.parse(error.stdout);
        });
    };
    const started = await run('fla.inspect.start', { sourcePath: file });
    const { jobId } = started.data;
    const done = await vi.waitFor(async () => {
      const result = await run('fla.inspect.status', { jobId });
      expect(result).toMatchObject({ ok: true, data: { status: 'completed',
        candidates: [{ id: 'embedded', kind: 'sound' }, { id: 'missing', kind: 'sound' }] } });
      return result.data;
    });
    const session = { sessionId: descriptor.slice('desktop-automation-'.length, -'.json'.length), projectId: target.project.id,
      instanceId: store.getProjectInstanceId() };
    const command = { session, inspectionSessionId: done.sessionId, soundId: done.candidates[0].id, expectedRevision: 0 };
    const unknown = await run('fla.sound.import', { ...command, soundId: 'not-a-candidate' }, true);
    expect(unknown).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const unsupported = await run('fla.sound.import', { ...command, soundId: done.candidates[1].id }, true);
    expect(unsupported).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('sound data is missing') });
    expect(probe).not.toHaveBeenCalled();
    expect((await projectService.open(target.projectRoot)).project.assets).toHaveLength(0);
    expect(store.getSnapshot()?.revision).toBe(0);

    const imported = await run('fla.sound.import', command);
    expect(imported).toMatchObject({ ok: true, data: { changed: true, revision: 1, savedRevision: 1, dirty: false,
      editorSynced: true, allSucceeded: true, results: [{ soundId: 'embedded', status: 'imported', assetId: expect.any(String) }] } });
    const reopened = await projectService.open(target.projectRoot);
    expect(reopened.project.assets).toEqual(store.getSnapshot()?.project.assets);
    const [asset] = reopened.project.assets;
    expect(asset).toMatchObject({ kind: 'audio', mimeType: 'audio/wav', id: imported.data.results[0].assetId });
    expect((await readFile(path.join(target.projectRoot, asset!.relativePath))).subarray(44)).toEqual(rawPcm);
    const stale = await run('fla.sound.import', command, true);
    expect(stale).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(probe).toHaveBeenCalledTimes(1);
    const duplicate = await run('fla.sound.import', { ...command, expectedRevision: 1 });
    expect(duplicate).toMatchObject({ ok: true, data: { changed: false, revision: 1, savedRevision: 1, allSucceeded: true,
      results: [{ status: 'duplicate', assetId: asset!.id }] } });
    expect(store.getSnapshot()?.project.assets).toHaveLength(1);
    expect(await readFile(file)).toEqual(archiveBytes);
    expect(inspect).toHaveBeenCalledTimes(1);
  } finally {
    close();
    dispose();
    store.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
