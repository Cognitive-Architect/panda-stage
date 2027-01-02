import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { promises as flaFiles, realpathSync } from 'node:fs';
import * as fileSystem from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { SelectedSourceChangedError, copyScopedSelectedSource } from '../../src/main/services/selected-source-version';
import { readFlaSourceBytes } from '../../src/main/services/fla-import-preflight-service';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { MediaInspectionService } from '../../src/main/services/MediaInspectionService';
import { EpisodeProductionService } from '../../src/main/services/EpisodeProductionService';
import type { EpisodeSheet } from '../../src/shared/episode-production';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), realpath: vi.fn(actual.realpath), copyFile: vi.fn(actual.copyFile), writeFile: vi.fn(actual.writeFile) };
});
vi.mock('electron', () => ({ BrowserWindow: class {} }));
const speech = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: speech.spawn,
}));

it('applies existing local shelf grants to the real whole-episode command and checks them again after speech', async () => {
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('local');
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-episode-access-'));
  const output = path.join(directory, 'output'), sources = path.join(directory, 'sources');
  await mkdir(output);
  await mkdir(sources);
  const sourceFile = path.join(sources, 'private.fla');
  await writeFile(sourceFile, 'not inspected');
  // The shelf stores canonical directory rules. Submit the same file via a
  // directory alias to cover Windows short paths/junctions without opening
  // the unconfirmed source leaf.
  const alias = path.join(directory, 'source-alias');
  await fileSystem.symlink(sources, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const file = path.join(alias, 'private.fla');
  const shelf = createArsenalShelf(directory);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const probe = vi.fn(), inspectSource = vi.fn();
  const service = new EpisodeProductionService({ audioProbe: { probeAudioFile: probe },
    flaImportService: { inspectSource } } as unknown as ConstructorParameters<typeof EpisodeProductionService>[0]);
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
    userData: directory, appVersion: 'test', cliFile: 'test', libraryShelf: shelf, episodeProduction: service });
  try {
    const descriptor = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, descriptor));
    const { data: { sessionId } } = await run('session.info');
    const sheet: EpisodeSheet = { version: 1, name: '授权检查', voice: '本地', faceLibraryPath: file,
      cast: [{ name: '演员', role: 'a', sourcePath: file, extraFaceLibraryPath: file, poses: { stand: '站' } }],
      media: { bg: file }, shots: [{ id: '1', title: '镜', text: '开饭了', speaker: 'a', voice: { rate: 1, pitch: 2 },
        pauseMs: 350, background: 'bg', actors: [{ role: 'a', pose: 'stand', x: 960, floor: 955, height: 800 }],
        camera: [{ at: 0, zoom: 1, x: 960, y: 540 }] }] };
    const operationId = randomUUID();
    const submit = () => run('episode.produce', { operationId, sessionId, action: { kind: 'submit', parentDirectory: output, sheet } });
    const status = () => run('episode.produce', { operationId, sessionId, action: { kind: 'status' } });
    const expectDenied = async (level: number) => {
      await vi.waitFor(async () => expect(await status()).toMatchObject({ data: {
        status: 'failed', phase: '权限暂停', message: 'AGENT_ACCESS_REQUIRED_L' + level } }));
      expect(JSON.stringify(await status())).not.toContain(directory);
      expect(await readdir(output)).toEqual([]);
      expect(inspectSource).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
    };

    await shelf.setAgentAccess(sources, { level: 3 });
    const initialGrant = vi.spyOn(realpathSync, 'native');
    try {
      await submit();
      await expectDenied(4);
      expect(initialGrant.mock.calls.some(args => path.basename(String(args[0])) === 'private.fla')).toBe(false);
    } finally { initialGrant.mockRestore(); }
    expect(speech.spawn).not.toHaveBeenCalled();

    // A different existing project's authorization does not authorize a new episode.
    await shelf.setAgentAccess(sources, { level: 4, projectId: randomUUID() });
    await submit();
    await expectDenied(4);
    expect(speech.spawn).not.toHaveBeenCalled();

    await shelf.setAgentAccess(sources, { level: 4 });
    await shelf.setAgentAccess(output, { level: 4 });
    await submit();
    await expectDenied(5);
    expect(speech.spawn).not.toHaveBeenCalled();

    // A legitimate local speech step can start; revocation during that step
    // still prevents subsequent private asset reads and publication.
    await shelf.setAgentAccess(output, { level: 5 });
    const child = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { end: vi.fn() }) });
    speech.spawn.mockReturnValue(child);
    await submit();
    await vi.waitFor(() => expect(speech.spawn).toHaveBeenCalledTimes(1));
    await shelf.setAgentAccess(sources, { level: 3 });
    child.emit('close', 0);
    await expectDenied(4);
    expect(speech.spawn).toHaveBeenCalledTimes(1);

    // Revoke the actual SQLite grant during the first bounded read of an
    // original. No later chunk or later source may be opened, irrespective
    // of how many candidates the normal retained-byte importer would group.
    await shelf.setAgentAccess(sources, { level: 4 });
    const fixtures = await Promise.all([0, 1].map(async n => {
      const local = path.join(sources, n + '.png');
      await writeFile(local, Buffer.alloc(2 * 1024 * 1024 + 5, n + 1));
      return local;
    }));
    const next = { ...sheet, name: '组内撤权', media: Object.fromEntries(fixtures.map((local, i) => ['bg' + i, local])) };
    const secondId = randomUUID();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let readCount = 0;
    const open = vi.mocked(fileSystem.open);
    const originalOpen = open.getMockImplementation()!;
    open.mockClear();
    open.mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (path.basename(String(args[0])) === '0.png' && args[1] === 'r') {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, 'read').mockImplementation((async (buffer: Buffer, offset: number, length: number, position: number) => {
          const result = await read(buffer, offset, length, position);
          readCount++;
          await gate;
          return result;
        }) as typeof handle.read);
      }
      return handle;
    });
    const nextChild = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { end: vi.fn() }) });
    speech.spawn.mockReturnValue(nextChild);
    try {
      await run('episode.produce', { operationId: secondId, sessionId, action: { kind: 'submit', parentDirectory: output, sheet: next } });
      await vi.waitFor(() => expect(nextChild.stdin.end).toHaveBeenCalled());
      nextChild.emit('close', 0);
      await vi.waitFor(() => expect(readCount).toBe(1));
      await shelf.setAgentAccess(sources, { level: 3 });
      release();
      await vi.waitFor(async () => expect(await run('episode.produce', { operationId: secondId, sessionId, action: { kind: 'status' } }))
        .toMatchObject({ data: { status: 'failed', phase: '权限暂停', message: 'AGENT_ACCESS_REQUIRED_L4' } }));
      expect(readCount).toBe(1);
      expect(open.mock.calls.some(args => path.basename(String(args[0])) === '1.png')).toBe(false);
      expect(await readdir(output)).toEqual([]);
    } finally {
      release();
      open.mockImplementation(originalOpen);
      open.mockClear();
    }

    // Verify a permitted original flows through the unchanged formal importer
    // using a retained spelling and the original bytes' digest.
    await shelf.setAgentAccess(sources, { level: 4 });
    const original = path.join(sources, 'selected.png');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/0AAAAASUVORK5CYII=', 'base64');
    await writeFile(original, png);
    const allowedSheet = { ...sheet, name: '获准素材', media: { bg: original } };
    const allowedId = randomUUID();
    const actualImport = AssetImportService.prototype.importCandidates;
    const imported: Array<{ source: string; name: string; digest: string | null }> = [];
    const importer = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementation(async function (this: AssetImportService, ...args) {
      const result = await actualImport.apply(this, args);
      result.results.forEach((row, i) => imported.push({ source: args[0].candidates[i]!.sourcePath, name: row.sourceName, digest: row.sha256 }));
      return result;
    });
    const allowedChild = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { end: vi.fn() }) });
    speech.spawn.mockReturnValue(allowedChild);
    // Defer casting beyond this test's scope; the real media import must still succeed.
    inspectSource.mockResolvedValue({ ok: false, error: { message: '测试仅验收素材接线。' } });
    try {
      await run('episode.produce', { operationId: allowedId, sessionId, action: { kind: 'submit', parentDirectory: output, sheet: allowedSheet } });
      await vi.waitFor(() => expect(allowedChild.stdin.end).toHaveBeenCalled());
      const payload = JSON.parse(Buffer.from(allowedChild.stdin.end.mock.calls[0]![0], 'base64').toString('utf8'));
      const wave = Buffer.alloc(124);
      wave.write('RIFF'); wave.writeUInt32LE(116, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
      wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(8000, 24);
      wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
      wave.write('data', 36); wave.writeUInt32LE(80, 40);
      await writeFile(path.join(payload.directory, '0.wav'), wave);
      allowedChild.emit('close', 0);
      await vi.waitFor(async () => expect(await run('episode.produce', { operationId: allowedId, sessionId, action: { kind: 'status' } }))
        .toMatchObject({ data: { status: 'failed', message: '演员装配未完成：a。未发布整集。', failedActors: ['a'] } }));
      const retained = imported.find(row => row.name === 'selected.png');
      expect(retained).toMatchObject({ digest: createHash('sha256').update(png).digest('hex') });
      expect(retained?.source).not.toBe(original);
      expect(path.basename(retained!.source)).toBe('selected.png');
      expect(await readdir(output)).toEqual([]);
    } finally { importer.mockRestore(); }

    // The whole-episode preflight must not ask the canonical grant owner to
    // resolve any original leaf before that exact file is confirmed local.
    const cloudSource = path.join(sources, 'cloud-only.png');
    await writeFile(cloudSource, png);
    const native = vi.spyOn(realpathSync, 'native');
    const cloudOpen = vi.mocked(fileSystem.open);
    cloudOpen.mockClear();
    const cloudChild = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { end: vi.fn() }) });
    speech.spawn.mockReturnValue(cloudChild);
    locality.mockImplementation(async file => path.basename(file) === 'cloud-only.png' ? 'cloud-only' : 'local');
    const cloudId = randomUUID();
    try {
      await run('episode.produce', { operationId: cloudId, sessionId, action: { kind: 'submit', parentDirectory: output,
        sheet: { ...sheet, name: '云端占位', media: { bg: cloudSource } } } });
      await vi.waitFor(() => expect(cloudChild.stdin.end).toHaveBeenCalled());
      cloudChild.emit('close', 0);
      await vi.waitFor(async () => expect(await run('episode.produce', { operationId: cloudId, sessionId, action: { kind: 'status' } }))
        .toMatchObject({ data: { status: 'failed' } }));
      expect(locality).toHaveBeenCalledWith(cloudSource);
      expect(native.mock.calls.some(args => path.basename(String(args[0])) === 'cloud-only.png')).toBe(false);
      expect(cloudOpen.mock.calls.some(args => path.basename(String(args[0])) === 'cloud-only.png' && args[1] === 'r')).toBe(false);
      expect(await readdir(output)).toEqual([]);
    } finally {
      native.mockRestore();
      locality.mockResolvedValue('local');
    }
  } finally {
    await stop();
    locality.mockRestore();
    shelf.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('preserves the selected filename of retained bytes and rejects a revoked final project commit', async () => {
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('local');
  // Production resolves the parent before calling publishEpisode. Keep the
  // same precondition on Windows, where tmpdir can use an 8.3 alias.
  const directory = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'panda-episode-commit-')));
  try {
    const { ProjectService } = await import('../../src/main/services/ProjectService');
    const { AtomicWriteCommitRejectedError, ProjectFileSystemService } = await import('../../src/main/services/ProjectFileSystemService');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/0AAAAASUVORK5CYII=', 'base64');
    const original = path.join(directory, 'selected.png');
    const target = path.join(directory, 'retained.png');
    await writeFile(original, png);
    const check = vi.fn();
    await copyScopedSelectedSource(original, target, check);
    const inspection = new MediaInspectionService();
    expect(await inspection.inspectForImport(target, 'image/png'))
      .toMatchObject({ extension: '.png', kind: 'image', width: 1, height: 1 });
    expect(check).toHaveBeenCalled();
    const service = new ProjectService();
    const staging = await service.createAt(directory, 'staging', { name: 'staging' });
    const project = { ...staging.project, name: 'final' };
    const denial = new Error('AGENT_ACCESS_REQUIRED_L5');
    let revoked = false;
    const guarded = new ProjectService({ fileSystem: new ProjectFileSystemService({ beforeAtomicReplace: () => { revoked = true; } }) });
    await expect(guarded.publishEpisode(directory, project, staging.projectRoot, '{}', () => { if (revoked) throw denial; }))
      .rejects.toMatchObject({ name: AtomicWriteCommitRejectedError.name, cause: denial });
    expect(await readdir(directory)).not.toContain('final.pandastage');
    expect(await readdir(directory)).toContain('staging.pandastage');
    revoked = false;
    await expect(guarded.publishEpisode(directory, project, staging.projectRoot, '{}', () => {},
      undefined, undefined, () => { if (revoked) throw denial; }))
      .rejects.toMatchObject({ name: AtomicWriteCommitRejectedError.name, cause: denial });
    expect(await readdir(directory)).not.toContain('final.pandastage');
  } finally {
    locality.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

it('prevents FLA reads after the existing availability await and refuses scoped expanded XFL', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-scope-fla-'));
  const source = path.join(directory, 'asset.fla');
  const xfl = path.join(directory, 'project.xfl');
  await writeFile(source, 'not parsed');
  await writeFile(xfl, 'PROXY-CS5');
  let revoked = false;
  const denied = new Error('AGENT_ACCESS_REQUIRED_L4');
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async () => {
    revoked = true;
    return 'local';
  });
  const open = vi.spyOn(flaFiles, 'open');
  try {
    const service = new FlaImportService({} as ConstructorParameters<typeof FlaImportService>[0]);
    const check = () => { if (revoked) throw denied; };
    await expect(service.inspectSource(source, randomUUID(), undefined, undefined, check))
      .rejects.toMatchObject({ name: 'Error', cause: denied });
    expect(open).not.toHaveBeenCalled();
    revoked = false;
    locality.mockResolvedValue('local');
    expect(await service.inspectSource(xfl, randomUUID(), undefined, undefined, check)).toMatchObject({
      ok: false, error: { code: 'UNSUPPORTED_FLA_CONTAINER' },
    });
    expect(open).not.toHaveBeenCalled();
    const allowed = await readFlaSourceBytes(source, undefined, undefined, check);
    expect(Buffer.from(allowed.bytes).toString()).toBe('not parsed');
    expect(open).toHaveBeenCalled();
  } finally {
    open.mockRestore();
    locality.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects a substituted opened file identity before reading any bytes', async () => {
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('local');
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-scope-pin-'));
  const source = path.join(directory, 'original.png');
  const substituted = path.join(directory, 'unrelated.png');
  const target = path.join(directory, 'retained.png');
  await writeFile(source, Buffer.alloc(1024, 1));
  await writeFile(substituted, Buffer.alloc(1024, 2));
  const open = vi.mocked(fileSystem.open);
  const originalOpen = open.getMockImplementation()!;
  const wrongHandle = await originalOpen(substituted, 'r');
  const read = vi.spyOn(wrongHandle, 'read');
  try {
    // Simulate the canonical pathname changing for the asynchronous open and
    // changing back before metadata/permission checks can observe the path.
    open.mockImplementation(async (...args) => path.basename(String(args[0])) === 'original.png'
      ? wrongHandle : originalOpen(...args));
    await expect(copyScopedSelectedSource(source, target, () => {})).rejects.toBeInstanceOf(SelectedSourceChangedError);
    expect(read).not.toHaveBeenCalled();
    expect(await readdir(directory)).not.toContain('retained.png');
    open.mockImplementation(originalOpen);
    await copyScopedSelectedSource(source, target, () => {});
    expect(await fileSystem.readFile(target)).toEqual(Buffer.alloc(1024, 1));
  } finally {
    open.mockImplementation(originalOpen);
    open.mockClear();
    locality.mockRestore();
    await wrongHandle.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

it('fails closed for cloud-only and unknown original media before an original open', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-scope-cloud-'));
  const source = path.join(directory, 'cloud.png'), target = path.join(directory, 'retained.png');
  await writeFile(source, 'cloud bytes must not be read');
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
  const open = vi.mocked(fileSystem.open);
  try {
    for (const state of ['cloud-only', 'unknown'] as const) {
      open.mockClear();
      vi.mocked(fileSystem.realpath).mockClear();
      locality.mockResolvedValue(state);
      await expect(copyScopedSelectedSource(source, target, () => {})).rejects.toBeInstanceOf(SelectedSourceChangedError);
      expect(open.mock.calls.some(args => String(args[0]) === source)).toBe(false);
      expect(vi.mocked(fileSystem.realpath).mock.calls.some(args => String(args[0]) === source)).toBe(false);
      expect(await readdir(directory)).not.toContain('retained.png');
    }
    expect(locality).toHaveBeenCalledWith(source);
  } finally {
    locality.mockRestore();
    open.mockClear();
    await rm(directory, { recursive: true, force: true });
  }
});

it('never opens denied reuse receipt or project leaves outside an otherwise permitted output', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-scope-reuse-'));
  const output = path.join(directory, 'output'), deniedRoot = path.join(directory, 'private');
  await mkdir(output); await mkdir(deniedRoot);
  const deniedFile = path.join(deniedRoot, 'sensitive.json');
  const secret = 'NEVER_RETURN_PRIVATE_RECEIPT_TEXT';
  await writeFile(deniedFile, secret);
  const shelf = createArsenalShelf(directory);
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('local');
  const open = vi.mocked(fileSystem.open);
  const realpath = vi.mocked(fileSystem.realpath);
  const originalRealpath = realpath.getMockImplementation()!;
  try {
    await shelf.setAgentAccess(deniedRoot, { level: 1 });
    const service = new EpisodeProductionService({} as ConstructorParameters<typeof EpisodeProductionService>[0]);
    const local = path.join(output, 'unused.fla');
    const sessionId = randomUUID();
    for (const leaf of ['episode-receipt.json', 'project.json'] as const) {
      const sheet: EpisodeSheet = { version: 1, name: leaf.replace('.json', ''), voice: '本地', faceLibraryPath: local,
        cast: [{ name: '演员', role: 'a', sourcePath: local, poses: { stand: '站' } }], media: { bg: local },
        shots: [{ id: '1', title: '镜', text: '开饭了', speaker: 'a', voice: { rate: 1, pitch: 2 }, pauseMs: 350,
          background: 'bg', actors: [], camera: [{ at: 0, zoom: 1, x: 960, y: 540 }] }] };
      const action = { kind: 'submit' as const, parentDirectory: output, sheet };
      const dest = path.join(output, sheet.name + '.pandastage');
      await mkdir(dest);
      const leafPath = path.join(dest, leaf);
      if (leaf === 'project.json') await writeFile(path.join(dest, 'episode-receipt.json'), JSON.stringify({
        hash: createHash('sha256').update(JSON.stringify(action)).digest('hex'), shots: [], actors: [],
      }));
      try { await fileSystem.symlink(deniedFile, leafPath, 'file'); }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        // Windows runner may lack file-symlink privileges. Keep a real leaf
        // and intercept only its canonical resolution to exercise the same deny.
        await writeFile(leafPath, 'placeholder');
        realpath.mockImplementation((async (...args: Parameters<typeof fileSystem.realpath>) =>
          path.basename(String(args[0])) === leaf ? deniedFile : originalRealpath(...args)) as typeof fileSystem.realpath);
      }
      open.mockClear();
      const operationId = randomUUID();
      const command = { name: 'episode.produce' as const, sessionId, operationId };
      const status = () => service.run({ ...command, action: { kind: 'status' } }, shelf);
      service.run({ ...command, action }, shelf);
      await vi.waitFor(() => expect(status()).toMatchObject({ status: 'failed', phase: '权限暂停', message: 'AGENT_ACCESS_REQUIRED_L4' }));
      expect(open.mock.calls.some(args => [leafPath, deniedFile].includes(String(args[0])))).toBe(false);
      expect(JSON.stringify(status())).not.toContain(secret);
      expect(JSON.stringify(status())).not.toContain(directory);
      realpath.mockImplementation(originalRealpath);
    }
    // A malformed directly authorized receipt must not echo parser snippets.
    const sheet: EpisodeSheet = { version: 1, name: 'malformed', voice: '本地', faceLibraryPath: local,
      cast: [{ name: '演员', role: 'a', sourcePath: local, poses: { stand: '站' } }], media: {},
      shots: [{ id: '1', title: '镜', text: '开饭了', speaker: 'a', voice: { rate: 1, pitch: 2 }, pauseMs: 350,
        background: 'bg', actors: [], camera: [{ at: 0, zoom: 1, x: 960, y: 540 }] }] };
    const dest = path.join(output, 'malformed.pandastage');
    await mkdir(dest);
    await writeFile(path.join(dest, 'episode-receipt.json'), secret);
    const command = { name: 'episode.produce' as const, sessionId, operationId: randomUUID() };
    service.run({ ...command, action: { kind: 'submit', parentDirectory: output, sheet } }, shelf);
    await vi.waitFor(() => expect(service.run({ ...command, action: { kind: 'status' } }, shelf))
      .toMatchObject({ status: 'failed', message: '原单回执格式无效。' }));
  } finally {
    realpath.mockImplementation(originalRealpath);
    locality.mockRestore();
    shelf.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('stops each subsequent new-project write when permission is revoked during creation or copying', async () => {
  // Production resolves the parent before calling publishEpisode. Keep the
  // same precondition on Windows, where tmpdir can use an 8.3 alias.
  const directory = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'panda-scope-publish-')));
  const { ProjectService } = await import('../../src/main/services/ProjectService');
  const { ProjectFileSystemService } = await import('../../src/main/services/ProjectFileSystemService');
  const { buildProject } = await import('../unit/domain/testProject');
  const staging = path.join(directory, 'staging');
  await mkdir(staging);
  const project = buildProject();
  await mkdir(path.join(staging, 'assets'));
  for (const asset of project.assets) asset.relativePath = 'assets/' + path.basename(asset.relativePath);
  for (const asset of project.assets) await writeFile(path.join(staging, asset.relativePath), asset.name);
  const denial = Error('AGENT_ACCESS_REQUIRED_L5');
  const copy = vi.mocked(fileSystem.open);
  const actualCopy = copy.getMockImplementation()!;
  const write = vi.mocked(fileSystem.writeFile);
  let revoked = false;
  try {
    const fileSystemOwner = new ProjectFileSystemService();
    const createTree = fileSystemOwner.createProjectTree.bind(fileSystemOwner);
    const create = vi.spyOn(fileSystemOwner, 'createProjectTree').mockImplementation(async (...args) => {
      await createTree(...args);
      revoked = true;
    });
    copy.mockClear(); write.mockClear();
    await expect(new ProjectService({ fileSystem: fileSystemOwner }).publishEpisode(directory,
      { ...project, name: 'tree' }, staging, '{}', () => { if (revoked) throw denial; })).rejects.toBe(denial);
    expect(copy).not.toHaveBeenCalled();
    expect(write.mock.calls.some(args => path.basename(String(args[0])) === 'episode-receipt.json')).toBe(false);
    expect(await readdir(directory)).not.toContain('tree.pandastage');
    create.mockRestore();

    revoked = false;
    copy.mockClear(); write.mockClear();
    copy.mockImplementation(async (...args) => {
      const handle = await actualCopy(...args);
      if (args[1] === 'wx') revoked = true;
      return handle;
    });
    await expect(new ProjectService().publishEpisode(directory,
      { ...project, name: 'first-copy' }, staging, '{}', () => { if (revoked) throw denial; })).rejects.toMatchObject({ cause: denial });
    expect(copy.mock.calls.filter(args => args[1] === 'wx')).toHaveLength(1);
    expect(write.mock.calls.some(args => path.basename(String(args[0])) === 'episode-receipt.json')).toBe(false);
    expect(await readdir(directory)).not.toContain('first-copy.pandastage');
    expect(await readdir(path.join(staging, 'assets'))).toHaveLength(project.assets.length);
  } finally {
    copy.mockImplementation(actualCopy);
    copy.mockClear(); write.mockClear();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['演员草稿', '可拍分镜草稿'])('only rolls back owned publication files in %s', async name => {
  const directory = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'panda-episode-owned-')));
  try {
    const { ProjectService } = await import('../../src/main/services/ProjectService');
    const { ProjectFileSystemService } = await import('../../src/main/services/ProjectFileSystemService');
    const staging = await new ProjectService().createAt(directory, 'private', { name: 'private' });
    const root = path.join(directory, name + '.pandastage');
    const fileSystem = new ProjectFileSystemService({ beforeAtomicReplace: async () => {
      await writeFile(path.join(root, 'local-note.txt'), '外来文件');
      await writeFile(path.join(root, 'episode-receipt.json'), '导演另改');
      throw Error('interrupted');
    } });
    await expect(new ProjectService({ fileSystem }).publishEpisode(directory, { ...staging.project, name },
      staging.projectRoot, name === '演员草稿' ? () => '{}' : '{}')).rejects.toThrow(name + '.pandastage');
    expect(await flaFiles.readFile(path.join(root, 'local-note.txt'), 'utf8')).toBe('外来文件');
    expect(await flaFiles.readFile(path.join(root, 'episode-receipt.json'), 'utf8')).toBe('导演另改');
    expect(await readdir(root)).not.toContain('project.json');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it.each([true, false])('cancels before sidecar finalization, keeping only externally rewritten bytes (edit=%s)', async edit => {
  const { existsSync, readdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { buildSourceGraphicFixture } = await import('../helpers/nativeGraphicProject');
  const { isFlaGraphicDefinition } = await import('../../src/domain');
  const { ProjectService } = await import('../../src/main/services/ProjectService');
  const parent = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cancel-sidecar-')));
  try {
    const { project } = await new ProjectService().createAt(parent, 'private', { name: '交付' });
    project.name = '交付';
    project.animations = buildSourceGraphicFixture().project.animations;
    const graphic = project.animations[0]!;
    if (!isFlaGraphicDefinition(graphic)) throw Error();
    const frame = graphic.frames[0]!;
    delete frame.assetId;
    delete frame.sha256;
    frame.drawMode = 'structure';
    const nodes = graphic.structure!.frames[0]!.layers[0]!.nodes;
    nodes.splice(2);
    for (const node of nodes) if (node.type === 'opaque') {
      node.authored = 'native';
      delete node.fallbackAssetId;
    }
    const root = path.join(parent, '交付.pandastage');
    const directory = path.join(root, 'structures');
    let leaf = '';
    let changed: Buffer | undefined;
    const publish = new ProjectService({ structureFiles: true }).publishEpisode(parent, project, parent, '{}', () => {
      if (!existsSync(directory)) return;
      leaf = readdirSync(directory).find(name => name.endsWith('.json')) ?? '';
      if (!leaf) return;
      const file = path.join(directory, leaf);
      changed = Buffer.alloc(readFileSync(file).length, 32);
      if (edit) writeFileSync(file, changed);
      throw Error('取消');
    });
    await expect(publish).rejects.toThrow(edit ? '交付.pandastage' : '取消');
    expect(leaf).toMatch(/\.json$/u);
    if (edit) {
      expect(await flaFiles.readFile(path.join(directory, leaf))).toEqual(changed);
      await expect(publish).rejects.toThrow('structures/' + leaf);
    } else expect(existsSync(root)).toBe(false);
  } finally { await rm(parent, { recursive: true, force: true }); }
});
